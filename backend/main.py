"""FastAPI application entrypoint for Shopee High-Commission Finder."""

from __future__ import annotations

import asyncio
import hmac
import io
import re
import time
import traceback
import uuid
import zipfile
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from pydantic import BaseModel, Field

from backend.config import settings
from backend.services.ai_extractor import MissingGeminiAPIKeyError, extract_keywords
from backend.services.auto_publisher import auto_publisher
from backend.services.extension_bridge import extension_bridge
from backend.services.shopee_client import (
    ShopeeNotLoggedInError,
    sanitize_session_id,
    shopee_client,
)
from backend.services.video_generator import (
    ALLOWED_VOICES,
    DEFAULT_VOICE,
    discover_product_media,
    ensure_video_tmp_dir,
)

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"

CACHE_TTL_SECONDS = 20 * 60.0  # 20 minutes
RATE_LIMIT_SECONDS = 4.0  # Minimum 4 seconds between non-cached live searches per IP/session
_KEYWORD_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_EXTRACTION_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_SEARCH_RESULT_CACHE: dict[tuple[str, bool, bool], tuple[float, dict[str, Any]]] = {}
_LAST_LIVE_SEARCH_AT: dict[str, float] = {}

app = FastAPI(
    title="Shopee High-Commission Finder",
    description="Tìm kiếm sản phẩm hoa hồng cao trên Shopee Affiliate bằng ảnh, URL hoặc tên sản phẩm (curl_cffi + Cookie).",
    version="3.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class ShortLinkRequest(BaseModel):
    origin_url: str
    sub_id: str | None = None


class SessionCookiesRequest(BaseModel):
    cookies: str = Field(..., min_length=5)


class BridgeResultRequest(BaseModel):
    task_id: str = Field(..., min_length=1)
    results: Any = None
    error: str | None = None


class ExportExcelRequest(BaseModel):
    category_name: str = ""
    group_name: str = ""
    products: list[dict[str, Any]] = Field(default_factory=list)
    limit: int | None = None
    top_n: int | None = None
    sort_by: str = "commission_rate_desc"
    export_mode: str = "both"
    sub_id: str = ""


class BridgePublishResultRequest(BaseModel):
    task_id: str = Field(..., min_length=1)
    status: str = "published"
    post_url: str | None = None
    error: str | None = None
    details: Any = None


class BatchGenerateVideosRequest(BaseModel):
    products: list[dict[str, Any]] = Field(default_factory=list)
    sub_id: str = ""
    voice: str = DEFAULT_VOICE
    platforms: list[str] = Field(default_factory=lambda: ["tiktok"])
    publish_mode: str = "auto"  # auto | zip_only
    delay_min_minutes: float = 3.0
    delay_max_minutes: float = 5.0
    manual_confirm: bool = False
    tiktok_access_token: str = ""
    tiktok_post_mode: str = "DIRECT_POST"
    target_duration_seconds: float = 30.0
    include_bgm: bool = True
    prefer_review_videos: bool = True
    content_angle: str = "auto_rotate"
    sibling_products: list[dict[str, Any]] = Field(default_factory=list)
    user_clip_ids: list[str] = Field(default_factory=list)
    auto_start_publish: bool = False


class DiscoverMediaRequest(BaseModel):
    products: list[dict[str, Any]] = Field(default_factory=list)
    sibling_products: list[dict[str, Any]] = Field(default_factory=list)
    max_shops: int = 5


class UpdatePublishJobRequest(BaseModel):
    caption: str | None = None
    pinned_comment: str | None = None
    voiceover_script: str | None = None
    platforms: list[str] | None = None
    schedule_time: str | None = None
    delay_minutes: float | None = None
    manual_confirm: bool | None = None
    tiktok_post_mode: str | None = None


class StartBatchPublishRequest(BaseModel):
    job_ids: list[str] | None = None
    delay_min_minutes: float | None = None
    delay_max_minutes: float | None = None


class DownloadVideosZipRequest(BaseModel):
    job_ids: list[str] = Field(default_factory=list)


@app.on_event("startup")
async def _on_startup() -> None:
    auto_publisher.start_background_maintenance()


def _get_session_id(request: Request) -> str:
    return sanitize_session_id(request.headers.get("X-Session-ID"))


def _get_client_ip(request: Request) -> str:
    forwarded = (request.headers.get("X-Forwarded-For") or "").strip()
    if forwarded:
        return forwarded.split(",")[0].strip()
    if request.client and request.client.host:
        return str(request.client.host)
    return "unknown"


def _verify_bridge_secret(request: Request) -> None:
    """Require X-Bridge-Secret header to match BRIDGE_SECRET env var when configured."""
    expected = settings.BRIDGE_SECRET.strip()
    if not expected:
        return
    provided = (request.headers.get("X-Bridge-Secret") or "").strip()
    if not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(
            status_code=403,
            detail="X-Bridge-Secret không hợp lệ hoặc bị thiếu.",
        )


def _check_live_search_rate_limit(request: Request, session_id: str) -> None:
    """Enforce at least 4 seconds between non-cached live searches per IP/session."""
    rl_key = f"{_get_client_ip(request)}|{session_id}"
    now = time.monotonic()
    last_ts = _LAST_LIVE_SEARCH_AT.get(rl_key)
    if last_ts is not None:
        elapsed = now - last_ts
        if elapsed < RATE_LIMIT_SECONDS:
            wait_sec = round(RATE_LIMIT_SECONDS - elapsed, 1)
            raise HTTPException(
                status_code=429,
                detail=f"Bạn đang thao tác quá nhanh. Vui lòng chờ {wait_sec} giây trước khi tìm từ khóa mới.",
            )
    _LAST_LIVE_SEARCH_AT[rl_key] = now


def _get_cached_search_result(
    keyword_norm: str,
    ai_expand: bool,
    strict_match: bool = True,
) -> dict[str, Any] | None:
    key = (keyword_norm, bool(ai_expand), bool(strict_match))
    entry = _SEARCH_RESULT_CACHE.get(key)
    if not entry:
        return None
    expires_at, payload = entry
    if time.monotonic() >= expires_at:
        _SEARCH_RESULT_CACHE.pop(key, None)
        return None
    return payload


def _set_cached_search_result(
    keyword_norm: str,
    ai_expand: bool,
    strict_match: bool,
    payload: dict[str, Any],
) -> None:
    if not keyword_norm or not payload.get("products"):
        return
    _SEARCH_RESULT_CACHE[(keyword_norm, bool(ai_expand), bool(strict_match))] = (
        time.monotonic() + CACHE_TTL_SECONDS,
        payload,
    )


def _normalize_cache_key(text: str) -> str:
    return " ".join(text.strip().lower().split())


def _get_cached_keyword(keyword: str) -> list[dict[str, Any]] | None:
    key = _normalize_cache_key(keyword)
    entry = _KEYWORD_CACHE.get(key)
    if not entry:
        return None
    expires_at, items = entry
    if time.monotonic() >= expires_at:
        _KEYWORD_CACHE.pop(key, None)
        return None
    return items


def _set_cached_keyword(keyword: str, items: list[dict[str, Any]]) -> None:
    if not items:
        return
    key = _normalize_cache_key(keyword)
    _KEYWORD_CACHE[key] = (time.monotonic() + CACHE_TTL_SECONDS, items)


def _get_cached_extraction(cache_key: str) -> dict[str, Any] | None:
    entry = _EXTRACTION_CACHE.get(cache_key)
    if not entry:
        return None
    expires_at, payload = entry
    if time.monotonic() >= expires_at:
        _EXTRACTION_CACHE.pop(cache_key, None)
        return None
    return payload


def _set_cached_extraction(cache_key: str, payload: dict[str, Any]) -> None:
    _EXTRACTION_CACHE[cache_key] = (time.monotonic() + CACHE_TTL_SECONDS, payload)


@app.get("/api/health")
async def health_check(request: Request) -> dict[str, Any]:
    """Return backend health status, Cookie readiness, and Chrome Extension bridge status."""
    session_id = _get_session_id(request)
    session_info = shopee_client.get_session_status(session_id)
    bridge_status = extension_bridge.get_status()
    return {
        "status": "ok",
        "mock_mode": settings.MOCK_MODE,
        "use_open_api": settings.use_open_api,
        "bridge_connected": bool(bridge_status.get("connected")),
        "bridge_publish_connected": bool(bridge_status.get("publish_connected")),
        "tiktok_api_configured": bool(settings.TIKTOK_ACCESS_TOKEN.strip()),
        "available_voices": ALLOWED_VOICES,
        "session_id": session_info.get("session_id"),
        "has_own_cookie": bool(session_info.get("has_own_cookie")),
        "has_host_cookie": bool(session_info.get("has_host_cookie")),
        "ready_for_search": bool(bridge_status.get("connected")) or settings.use_open_api or settings.MOCK_MODE,
        "cookie_status": session_info.get("cookie_status", "missing_cookie"),
        "shopee_logged_in": bool(session_info.get("has_own_cookie")),
        "active_sessions": session_info.get("active_sessions", 0),
        "gemini_configured": bool(settings.GEMINI_API_KEY.strip()),
    }


@app.get("/api/bridge/poll")
async def bridge_poll(request: Request) -> dict[str, Any]:
    """Long-poll endpoint called by the Chrome Extension to fetch queued search tasks."""
    _verify_bridge_secret(request)
    task = await extension_bridge.poll_next_task(timeout=10.0)
    return {"task": task}


@app.post("/api/bridge/result")
async def bridge_result(payload: BridgeResultRequest, request: Request) -> dict[str, Any]:
    """Receive search JSON results or errors back from the Chrome Extension."""
    _verify_bridge_secret(request)
    matched = extension_bridge.submit_result(
        task_id=payload.task_id,
        results=payload.results,
        error=payload.error,
    )
    return {"status": "ok", "matched": matched}


@app.get("/api/bridge/status")
async def bridge_status() -> dict[str, Any]:
    """Return current Chrome Extension connection status."""
    return extension_bridge.get_status()


@app.get("/api/bridge/publish_poll")
async def bridge_publish_poll(request: Request) -> dict[str, Any]:
    """Long-poll endpoint called by Chrome Extension to fetch queued video publish tasks."""
    _verify_bridge_secret(request)
    task = await extension_bridge.poll_next_publish_task(timeout=10.0)
    return {"task": task}


@app.post("/api/bridge/publish_result")
async def bridge_publish_result(
    payload: BridgePublishResultRequest,
    request: Request,
) -> dict[str, Any]:
    """Receive video upload/publish results or errors back from the Chrome Extension."""
    _verify_bridge_secret(request)
    matched = extension_bridge.submit_publish_result(
        task_id=payload.task_id,
        status=payload.status,
        post_url=payload.post_url,
        error=payload.error,
        details=payload.details,
    )
    return {"status": "ok", "matched": matched}


@app.post("/api/session/cookies")
async def import_session_cookies(
    payload: SessionCookiesRequest,
    request: Request,
) -> dict[str, Any]:
    """Validate and persist Shopee Affiliate Cookie for the caller's session_id."""
    session_id = _get_session_id(request)
    try:
        result = await shopee_client.import_cookies(
            cookie_input=payload.cookies,
            session_id=session_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=500,
            detail=f"Không thể kiểm tra & lưu Cookie: {exc}",
        ) from exc

    return {
        "status": "ok",
        "session_id": result.get("session_id", session_id),
        "shopee_logged_in": bool(result.get("logged_in", False)),
        "cookies_imported": int(result.get("cookies_imported", 0)),
        "message": result.get("message", ""),
    }


@app.post("/api/search")
async def search_high_commission(
    request: Request,
    image: UploadFile | None = File(None),
    url: str | None = Form(None),
    product_name: str | None = Form(None),
    expand_keywords: bool = Form(True),
    strict_match: bool = Form(True),
    force_refresh: bool = Form(False),
) -> dict[str, Any]:
    """Extract Shopee search keywords from image/URL/text and find highest-commission offers."""
    session_id = _get_session_id(request)
    started_at = time.monotonic()
    image_bytes: bytes | None = None
    mime_type: str | None = None

    if image is not None and image.filename:
        image_bytes = await image.read()
        mime_type = image.content_type or "image/jpeg"

    cleaned_url = (url or "").strip() or None
    cleaned_name = (product_name or "").strip() or None

    if not image_bytes and not cleaned_url and not cleaned_name:
        raise HTTPException(
            status_code=400,
            detail="Vui lòng cung cấp ít nhất một đầu vào: ảnh sản phẩm, link sản phẩm (URL), hoặc tên sản phẩm.",
        )

    search_cache_norm: str | None = None
    extract_cache_key: str | None = None
    if not image_bytes:
        raw_ref = cleaned_url or cleaned_name or ""
        search_cache_norm = _normalize_cache_key(raw_ref)
        extract_cache_key = f"{'url' if cleaned_url else 'text'}|{'1' if expand_keywords else '0'}|{search_cache_norm}"
        if not force_refresh and search_cache_norm:
            cached_full = _get_cached_search_result(search_cache_norm, expand_keywords, strict_match)
            if cached_full is not None:
                return {
                    **cached_full,
                    "from_cache": True,
                    "elapsed_ms": int((time.monotonic() - started_at) * 1000),
                }

    extracted: dict[str, Any] | None = None
    if extract_cache_key and not force_refresh:
        extracted = _get_cached_extraction(extract_cache_key)

    if extracted is None:
        try:
            extracted = await extract_keywords(
                image_bytes=image_bytes,
                mime_type=mime_type,
                url=cleaned_url,
                product_name=cleaned_name,
                expand=expand_keywords,
            )
            if extract_cache_key:
                _set_cached_extraction(extract_cache_key, extracted)
        except MissingGeminiAPIKeyError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(
                status_code=500,
                detail=f"Lỗi khi trích xuất từ khóa bằng AI: {exc}",
            ) from exc

    raw_keywords = [
        extracted.get("main_keyword", ""),
        *(extracted.get("alternative_keywords") or []),
    ]
    used_keywords: list[str] = []
    seen: set[str] = set()
    for kw in raw_keywords:
        cleaned = str(kw).strip()
        if cleaned and cleaned.lower() not in seen:
            seen.add(cleaned.lower())
            used_keywords.append(cleaned)
        if len(used_keywords) >= 3:
            break

    cached_batches: list[list[dict[str, Any]]] = []
    missing_keywords: list[str] = []
    cache_hits = 0

    for kw in used_keywords:
        if not force_refresh:
            cached = _get_cached_keyword(kw)
            if cached is not None:
                cached_batches.append(cached)
                cache_hits += 1
                continue
        missing_keywords.append(kw)

    fetched_batches: list[list[dict[str, Any]]] = []
    if missing_keywords:
        _check_live_search_rate_limit(request, session_id)
        try:
            grouped = await shopee_client.search_keywords_grouped(
                missing_keywords,
                limit_per_keyword=50,
                session_id=session_id,
            )
            for kw in missing_keywords:
                items = grouped.get(kw, [])
                _set_cached_keyword(kw, items)
                fetched_batches.append(items)
        except ShopeeNotLoggedInError as exc:
            raise HTTPException(
                status_code=401,
                detail=str(exc),
            ) from exc
        except Exception as exc:
            print(traceback.format_exc(), flush=True)
            raise HTTPException(
                status_code=502,
                detail=f"{type(exc).__name__}: {str(exc) or repr(exc)}",
            ) from exc

    products = shopee_client.merge_and_rank_products(
        cached_batches + fetched_batches,
        reference_keywords=used_keywords,
        strict_match=strict_match,
    )
    elapsed_ms = int((time.monotonic() - started_at) * 1000)

    response_payload = {
        "mock_mode": settings.MOCK_MODE,
        "from_cache": bool(used_keywords) and cache_hits == len(used_keywords),
        "cache_hits": cache_hits,
        "elapsed_ms": elapsed_ms,
        "strict_match": strict_match,
        "extracted_info": {
            "product_name": extracted.get("product_name", ""),
            "main_keyword": extracted.get("main_keyword", ""),
            "alternative_keywords": extracted.get("alternative_keywords", []),
            "used_keywords": used_keywords,
            "source": extracted.get("source", ""),
            "image_url": extracted.get("image_url"),
            "final_url": extracted.get("final_url"),
        },
        "total_found": len(products),
        "products": products,
    }
    if search_cache_norm and products:
        _set_cached_search_result(search_cache_norm, expand_keywords, strict_match, response_payload)
    return response_payload


@app.post("/api/short-link")
async def create_short_link(payload: ShortLinkRequest, request: Request) -> dict[str, Any]:
    """Generate an Affiliate short link with an optional SubID using caller's own Cookie."""
    if not payload.origin_url.strip():
        raise HTTPException(status_code=400, detail="origin_url không được để trống.")

    session_id = _get_session_id(request)
    sub_ids = [payload.sub_id.strip()] if payload.sub_id and payload.sub_id.strip() else None

    try:
        short_link = await shopee_client.generate_short_link(
            origin_url=payload.origin_url,
            sub_ids=sub_ids,
            session_id=session_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ShopeeNotLoggedInError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Lỗi khi tạo link rút gọn Affiliate: {exc}",
        ) from exc

    return {
        "short_link": short_link,
        "mock_mode": settings.MOCK_MODE,
    }


from openpyxl.utils import get_column_letter


def _sort_products_for_excel(products: list[dict[str, Any]], sort_by: str) -> list[dict[str, Any]]:
    mode = (sort_by or "commission_rate_desc").strip().lower()
    if mode in ("current_order", "default"):
        return list(products)

    def _rate(item: dict[str, Any]) -> float:
        return float(item.get("commissionRate") or item.get("commission_rate") or 0.0)

    def _est(item: dict[str, Any]) -> float:
        return float(
            item.get("estimated_commission")
            or item.get("commission")
            or item.get("commission_amount")
            or 0.0
        )

    def _price(item: dict[str, Any]) -> float:
        return float(item.get("priceMin") or item.get("price") or 0.0)

    def _sales(item: dict[str, Any]) -> int:
        return int(item.get("sales") or 0)

    if mode == "commission_rate_asc":
        return sorted(products, key=lambda x: (_rate(x), _est(x), _sales(x)))
    if mode == "estimated_commission_desc":
        return sorted(products, key=lambda x: (_est(x), _rate(x), _sales(x)), reverse=True)
    if mode == "price_asc":
        return sorted(products, key=lambda x: (_price(x), -_rate(x)))
    if mode == "price_desc":
        return sorted(products, key=lambda x: (_price(x), _rate(x)), reverse=True)
    if mode == "sales_desc":
        return sorted(products, key=lambda x: (_sales(x), _rate(x)), reverse=True)
    # Default: commission_rate_desc
    return sorted(products, key=lambda x: (_rate(x), _est(x), _sales(x)), reverse=True)


def _build_top6_excel_bytes(
    group_name: str,
    top_products: list[dict[str, Any]],
    shortlinks: list[str],
    export_mode: str = "both",
    sort_by: str = "commission_rate_desc",
) -> bytes:
    """Create openpyxl .xlsx workbook: either 2 sheets ('Tong_Hop' + 'Chi_Tiet') or 'Chi_Tiet' only."""
    wb = Workbook()

    # Shared styles
    header_fill = PatternFill(start_color="EE4D2D", end_color="EE4D2D", fill_type="solid")
    header_font = Font(name="Calibri", size=11, bold=True, color="FFFFFF")
    bold_font = Font(name="Calibri", size=11, bold=True, color="1E293B")
    regular_font = Font(name="Calibri", size=11, color="1E293B")
    link_font = Font(name="Calibri", size=11, color="0369A1", underline="single")
    thin_side = Side(border_style="thin", color="CBD5E1")
    cell_border = Border(left=thin_side, right=thin_side, top=thin_side, bottom=thin_side)

    mode = (export_mode or "both").strip().lower()
    total_links = max(1, len(shortlinks))

    if mode != "detail_only":
        # Sheet 1: Tong_Hop (1 single summary row with N dynamic columns Link 1 .. Link N)
        ws1 = wb.active
        ws1.title = "Tong_Hop"
        first_link_label = "Link 1 (Cao nhất)" if sort_by in ("commission_rate_desc", "estimated_commission_desc") else "Link 1"
        summary_headers = ["Tên sản phẩm"] + [
            first_link_label if idx == 1 else f"Link {idx}"
            for idx in range(1, total_links + 1)
        ]
        ws1.append(summary_headers)
        for col_idx in range(1, len(summary_headers) + 1):
            cell = ws1.cell(row=1, column=col_idx)
            cell.fill = header_fill
            cell.font = header_font
            cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
            cell.border = cell_border
        ws1.row_dimensions[1].height = 28

        clean_group = group_name.strip() or "Sản phẩm Shopee"
        ws1.cell(row=2, column=1, value=clean_group)
        name_cell = ws1.cell(row=2, column=1)
        name_cell.font = bold_font
        name_cell.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
        name_cell.border = cell_border

        for link_idx in range(total_links):
            col_idx = link_idx + 2
            url_val = shortlinks[link_idx] if link_idx < len(shortlinks) else ""
            c = ws1.cell(row=2, column=col_idx, value=url_val)
            c.border = cell_border
            c.alignment = Alignment(horizontal="left", vertical="center", wrap_text=False)
            if url_val.startswith("http://") or url_val.startswith("https://"):
                c.hyperlink = url_val
                c.font = link_font
            else:
                c.font = regular_font

        ws1.row_dimensions[2].height = 26
        ws1.column_dimensions["A"].width = 26
        for col_idx in range(2, total_links + 2):
            ws1.column_dimensions[get_column_letter(col_idx)].width = 38

        ws2 = wb.create_sheet(title="Chi_Tiet")
    else:
        ws2 = wb.active
        ws2.title = "Chi_Tiet"

    # Sheet Chi_Tiet: detailed table for all N selected products
    detail_headers = [
        "Top",
        "Tên sản phẩm",
        "% Hoa hồng",
        "Hoa hồng / đơn",
        "Giá bán",
        "Lượt bán",
        "Link ngắn",
    ]
    ws2.append(detail_headers)
    for col_idx in range(1, len(detail_headers) + 1):
        cell = ws2.cell(row=1, column=col_idx)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = cell_border
    ws2.row_dimensions[1].height = 26

    for idx, item in enumerate(top_products, start=1):
        short_url = shortlinks[idx - 1] if idx - 1 < len(shortlinks) else _to_clean_shopee_product_url(item)
        rate_val = float(item.get("commissionRate") or item.get("commission_rate") or 0.0)
        est_val = int(round(float(item.get("estimated_commission") or item.get("commission") or item.get("commission_amount") or 0)))
        price_val = int(round(float(item.get("priceMin") or item.get("price") or 0)))
        sales_val = int(item.get("sales") or 0)

        row_values = [
            f"Top {idx}",
            str(item.get("productName", "")),
            f"{rate_val}%",
            est_val,
            price_val,
            sales_val,
            short_url,
        ]
        ws2.append(row_values)
        row_num = idx + 1
        ws2.row_dimensions[row_num].height = 24
        for col_idx in range(1, len(row_values) + 1):
            c = ws2.cell(row=row_num, column=col_idx)
            c.border = cell_border
            if col_idx == 7 and (short_url.startswith("http://") or short_url.startswith("https://")):
                c.hyperlink = short_url
                c.font = link_font
                c.alignment = Alignment(horizontal="left", vertical="center", wrap_text=False)
            else:
                c.font = regular_font
                if col_idx in (1, 3):
                    c.alignment = Alignment(horizontal="center", vertical="center")
                elif col_idx in (4, 5):
                    c.alignment = Alignment(horizontal="right", vertical="center")
                    c.number_format = '#,##0"đ"'
                elif col_idx == 6:
                    c.alignment = Alignment(horizontal="right", vertical="center")
                    c.number_format = "#,##0"
                else:
                    c.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)

    col_widths = {
        "A": 9,
        "B": 48,
        "C": 14,
        "D": 18,
        "E": 16,
        "F": 12,
        "G": 40,
    }
    for col_letter, width in col_widths.items():
        ws2.column_dimensions[col_letter].width = width

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf.getvalue()


def _is_shopee_shortlink(url: str) -> bool:
    lowered = (url or "").strip().lower()
    return lowered.startswith("https://s.shopee.vn/") or lowered.startswith("http://s.shopee.vn/")


def _to_clean_shopee_product_url(item: dict[str, Any]) -> str:
    """Normalize any Shopee URL to the shortest clean form: https://shopee.vn/product/{shopId}/{itemId}."""
    shop_id = str(item.get("shopId") or item.get("shop_id") or "").strip()
    item_id = str(item.get("itemId") or item.get("item_id") or "").strip()
    if shop_id.isdigit() and item_id.isdigit():
        return f"https://shopee.vn/product/{shop_id}/{item_id}"

    for field_name in ("originUrl", "offerLink", "productLink"):
        raw_link = str(item.get(field_name) or "").strip()
        if not raw_link:
            continue
        if _is_shopee_shortlink(raw_link):
            return raw_link
        m_prod = re.search(r"/product/(\d+)/(\d+)", raw_link)
        if m_prod:
            return f"https://shopee.vn/product/{m_prod.group(1)}/{m_prod.group(2)}"
        m_dash = re.search(r"-i\.(\d+)\.(\d+)", raw_link)
        if m_dash:
            return f"https://shopee.vn/product/{m_dash.group(1)}/{m_dash.group(2)}"

    raw_fallback = str(item.get("originUrl") or item.get("offerLink") or "").strip()
    return raw_fallback.split("?")[0] if raw_fallback else ""


@app.post("/api/export-excel")
async def export_top6_excel(payload: ExportExcelRequest, request: Request) -> StreamingResponse:
    """Sort & slice products per user options, resolve short links (s.shopee.vn or clean URL), and export .xlsx."""
    session_id = _get_session_id(request)
    if not payload.products:
        raise HTTPException(status_code=400, detail="Danh sách sản phẩm trống, không thể xuất Excel.")

    group_name = (payload.group_name or payload.category_name or "").strip() or "Sản phẩm Shopee"
    sort_by = (payload.sort_by or "commission_rate_desc").strip()
    export_mode = (payload.export_mode or "both").strip().lower()

    sorted_products = _sort_products_for_excel(payload.products, sort_by)

    raw_limit = payload.limit if payload.limit is not None else payload.top_n
    if raw_limit is None or int(raw_limit) <= 0:
        selected_products = sorted_products
    else:
        selected_products = sorted_products[: max(1, min(int(raw_limit), len(sorted_products)))]

    # Start with clean shortest product URLs as guaranteed fallback
    clean_urls = [_to_clean_shopee_product_url(item) for item in selected_products]
    resolved_links = list(clean_urls)

    session_info = shopee_client.get_session_status(session_id)
    can_shorten = (
        bool(session_info.get("has_own_cookie"))
        or settings.use_open_api
        or settings.MOCK_MODE
    )

    if can_shorten:
        urls_to_convert: list[str] = []
        convert_indices: list[int] = []
        for idx, item in enumerate(selected_products):
            raw_link = str(item.get("offerLink") or "").strip()
            if _is_shopee_shortlink(raw_link):
                resolved_links[idx] = raw_link
            elif clean_urls[idx]:
                urls_to_convert.append(clean_urls[idx])
                convert_indices.append(idx)

        if urls_to_convert:
            try:
                converted = await shopee_client.generate_short_links(
                    urls_to_convert,
                    sub_id=(payload.sub_id or "").strip(),
                    session_id=session_id,
                )
                for pos, short_url in zip(convert_indices, converted):
                    if _is_shopee_shortlink(short_url):
                        resolved_links[pos] = short_url
            except Exception as exc:
                # Never block export: gracefully fall back to clean short product URLs
                print(
                    f"[SHOPEE_DEBUG] export_excel shortlink fallback to clean URLs (session={session_id}): {exc}",
                    flush=True,
                )

    xlsx_bytes = _build_top6_excel_bytes(
        group_name=group_name,
        top_products=selected_products,
        shortlinks=resolved_links,
        export_mode=export_mode,
        sort_by=sort_by,
    )

    safe_slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", group_name)[:40].strip("_") or "shopee_links"
    filename = f"shopee_{safe_slug}_top{len(selected_products)}.xlsx"

    return StreamingResponse(
        io.BytesIO(xlsx_bytes),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.post("/api/videos/batch-generate")
async def batch_generate_videos(
    payload: BatchGenerateVideosRequest,
    request: Request,
) -> dict[str, Any]:
    """Queue batch Affiliate video generation (Gemini copy + Edge-TTS + Pillow + FFmpeg)."""
    if not payload.products:
        raise HTTPException(status_code=400, detail="Vui lòng chọn ít nhất 1 sản phẩm để tạo video.")
    if len(payload.products) > 30:
        raise HTTPException(status_code=400, detail="Mỗi đợt tạo tối đa 30 video để đảm bảo ổn định.")

    session_id = _get_session_id(request)
    jobs = await auto_publisher.create_batch_jobs(
        products=payload.products,
        session_id=session_id,
        sub_id=payload.sub_id,
        voice=payload.voice,
        platforms=payload.platforms,
        publish_mode=payload.publish_mode,
        delay_min_minutes=payload.delay_min_minutes,
        delay_max_minutes=payload.delay_max_minutes,
        manual_confirm=payload.manual_confirm,
        tiktok_access_token=payload.tiktok_access_token,
        tiktok_post_mode=payload.tiktok_post_mode,
        target_duration_seconds=payload.target_duration_seconds,
        include_bgm=payload.include_bgm,
        prefer_review_videos=payload.prefer_review_videos,
        content_angle=payload.content_angle,
        sibling_products=payload.sibling_products,
        user_clip_ids=payload.user_clip_ids,
        auto_start_publish=payload.auto_start_publish,
    )
    return {"status": "ok", "count": len(jobs), "jobs": jobs}


@app.post("/api/videos/discover-media")
async def discover_videos_media(
    payload: DiscoverMediaRequest,
    request: Request,
) -> dict[str, Any]:
    """Cross-shop discovery: inspect real review clips, segments, buyer comments & photos for Video Studio cart."""
    session_id = _get_session_id(request)
    items = (payload.products or [])[:20]
    siblings = payload.sibling_products or []
    max_shops = max(1, min(8, int(payload.max_shops or 5)))

    async def _one(prod: dict[str, Any]) -> dict[str, Any]:
        info = await discover_product_media(
            prod,
            session_id=session_id,
            sibling_products=siblings,
            max_shops=max_shops,
        )
        return {
            "itemId": str(prod.get("itemId") or prod.get("item_id") or ""),
            "shopId": str(prod.get("shopId") or prod.get("shop_id") or ""),
            "total_videos": info["total_videos"],
            "total_images": info["total_images"],
            "estimated_real_segments": info.get("estimated_real_segments", info["total_videos"] * 2),
            "shops_scanned": info.get("shops_scanned", 1),
            "review_videos_count": len(info["review_videos"]),
            "review_images_count": len(info["review_images"]),
            "review_comments_count": len(info.get("review_comments") or []),
        }

    results = await asyncio.gather(*(_one(p) for p in items))
    return {"status": "ok", "media": results}


@app.post("/api/videos/upload-clip")
async def upload_user_review_clip(file: UploadFile = File(...)) -> dict[str, Any]:
    """Allow KOLs to upload their own real product review .mp4 clip (max 25MB) for AI editing."""
    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="File video tải lên rỗng.")
    if len(raw_bytes) > 25 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="Mỗi clip tải lên tối đa 25MB để đảm bảo tốc độ dựng.")

    clip_id = f"uclip_{uuid.uuid4().hex[:12]}"
    out_path = ensure_video_tmp_dir() / f"{clip_id}.mp4"
    out_path.write_bytes(raw_bytes)
    return {
        "status": "ok",
        "clip_id": clip_id,
        "filename": file.filename or f"{clip_id}.mp4",
        "size_bytes": len(raw_bytes),
    }


@app.get("/api/videos/{job_id}.mp4")
async def serve_generated_video(job_id: str) -> FileResponse:
    """Serve a generated 1080x1920 Affiliate MP4 video for preview or Chrome Extension download."""
    if not re.fullmatch(r"[a-zA-Z0-9_-]{4,64}", job_id):
        raise HTTPException(status_code=400, detail="job_id không hợp lệ.")
    video_file = (ensure_video_tmp_dir() / f"{job_id}.mp4").resolve()
    if not video_file.exists() or not video_file.is_file():
        raise HTTPException(
            status_code=404,
            detail="Không tìm thấy file video (có thể chưa dựng xong hoặc đã tự động dọn dẹp sau 2 giờ).",
        )
    return FileResponse(
        path=str(video_file),
        media_type="video/mp4",
        filename=f"{job_id}.mp4",
    )


@app.post("/api/videos/download-zip")
async def download_videos_zip(payload: DownloadVideosZipRequest) -> StreamingResponse:
    """Bundle generated MP4 videos + captions/pinned comments text file into a single .zip."""
    all_jobs = auto_publisher.list_jobs()
    requested = set(payload.job_ids or [])
    selected = [
        j for j in all_jobs
        if (not requested or j["job_id"] in requested)
        and j.get("video_path")
        and Path(j["video_path"]).exists()
    ]
    if not selected:
        raise HTTPException(
            status_code=400,
            detail="Không có video nào sẵn sàng để đóng gói tải về (.zip).",
        )

    buf = io.BytesIO()
    manifest_lines: list[str] = []
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_STORED) as zf:
        for idx, job in enumerate(selected, start=1):
            vid_path = Path(job["video_path"])
            prod_name = str((job.get("product_info") or {}).get("productName") or job["job_id"])
            slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", prod_name)[:36].strip("_") or job["job_id"]
            arc_name = f"{idx:02d}_{slug}_{job['job_id']}.mp4"
            zf.write(vid_path, arcname=arc_name)

            manifest_lines.extend(
                [
                    f"=== {idx:02d}. {prod_name} ===",
                    f"File Video: {arc_name}",
                    f"Link Affiliate: {job.get('affiliate_link', '')}",
                    f"Caption + Hashtag:\n{job.get('caption', '')}",
                    f"Bình luận ghim:\n{job.get('pinned_comment', '')}",
                    f"Kịch bản Voiceover:\n{job.get('voiceover_script', '')}",
                    "-" * 50,
                    "",
                ]
            )
        zf.writestr("noi_dung_caption_binh_luan_ghim.txt", "\n".join(manifest_lines).encode("utf-8"))

    buf.seek(0)
    filename = f"shopee_affiliate_videos_{len(selected)}.zip"
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/publish/jobs")
async def list_publish_jobs() -> dict[str, Any]:
    """Return all video generation & publish jobs with live progress."""
    return {
        "jobs": auto_publisher.list_jobs(),
        "bridge_status": extension_bridge.get_status(),
    }


@app.get("/api/publish/jobs/{job_id}")
async def get_publish_job(job_id: str) -> dict[str, Any]:
    job_data = auto_publisher.get_job_serialized(job_id)
    if job_data is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy tác vụ video.")
    return {"job": job_data}


@app.post("/api/publish/jobs/cleanup")
async def cleanup_publish_jobs() -> dict[str, Any]:
    """Remove failed or expired video jobs and clean temporary files older than 2 hours."""
    removed = auto_publisher.cleanup_failed_or_expired_jobs()
    return {
        "status": "ok",
        "removed": removed,
        "jobs": auto_publisher.list_jobs(),
    }


@app.patch("/api/publish/jobs/{job_id}")
async def update_publish_job(job_id: str, payload: UpdatePublishJobRequest) -> dict[str, Any]:
    """Edit caption, pinned comment, platforms, schedule, or manual confirm before publishing."""
    updated = auto_publisher.update_job(job_id, payload.model_dump(exclude_none=True))
    if updated is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy tác vụ video.")
    return {"status": "ok", "job": updated.model_dump()}


@app.delete("/api/publish/jobs/{job_id}")
async def delete_publish_job(job_id: str) -> dict[str, Any]:
    deleted = auto_publisher.delete_job(job_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Không tìm thấy tác vụ video.")
    return {"status": "ok"}


@app.post("/api/publish/start")
async def start_batch_publish(payload: StartBatchPublishRequest) -> dict[str, Any]:
    """Start sequential multi-channel publishing with safe randomized delays."""
    result = await auto_publisher.start_batch_publish(
        job_ids=payload.job_ids,
        delay_min_minutes=payload.delay_min_minutes,
        delay_max_minutes=payload.delay_max_minutes,
    )
    return {"status": "ok", **result}


@app.post("/api/publish/jobs/{job_id}/publish-now")
async def publish_job_now(job_id: str) -> dict[str, Any]:
    """Immediately publish a single ready video job across its selected platforms."""
    job = auto_publisher.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy tác vụ video.")
    try:
        updated = await auto_publisher.publish_single_job(job_id)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"status": "ok", "job": updated}


if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")
