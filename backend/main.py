"""FastAPI application entrypoint for Shopee High-Commission Finder."""

from __future__ import annotations

import asyncio
import hmac
import io
import logging
import re
import time
import traceback
import zipfile
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from pydantic import BaseModel, Field

from backend.config import settings
from backend.services.ai_extractor import MissingGeminiAPIKeyError, extract_keywords
from backend.services.extension_bridge import extension_bridge, sanitize_bridge_token
from backend.services.shopee_client import (
    ShopeeNotLoggedInError,
    sanitize_session_id,
    shopee_client,
)

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"
logger = logging.getLogger(__name__)

CACHE_TTL_SECONDS = 5 * 60.0  # 5 minutes In-Memory TTL Cache
RATE_LIMIT_SECONDS = 4.0  # Minimum 4 seconds between non-cached live searches per IP/session
_KEYWORD_CACHE: dict[tuple[str, str, bool], tuple[float, list[dict[str, Any]]]] = {}
_EXTRACTION_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_SEARCH_RESULT_CACHE: dict[tuple[str, bool, bool, str, bool], tuple[float, dict[str, Any]]] = {}
_LAST_LIVE_SEARCH_AT: dict[str, float] = {}

app = FastAPI(
    title="Shopee High-Commission Finder",
    description="Tìm kiếm sản phẩm hoa hồng cao trên Shopee Affiliate bằng ảnh, URL hoặc tên sản phẩm và xuất Excel đa link.",
    version="4.0.0",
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


class ExportCartExcelRequest(BaseModel):
    products: list[dict[str, Any]] = Field(default_factory=list)
    links_per_product: int = Field(default=5, ge=1, le=50)
    link_mode: str = "top_shops"  # top_shops | multi_subid
    download_format: str = "single_xlsx"  # single_xlsx | zip_per_product
    sub_id: str = ""


def _get_session_id(request: Request) -> str:
    return sanitize_session_id(request.headers.get("X-Session-ID"))


def _get_bridge_token(request: Request, explicit_token: str | None = None) -> str:
    """Resolve isolated multi-user Bridge Session Token from X-Bridge-Token header (or query), fallback 'default'."""
    raw = (
        explicit_token
        or request.headers.get("X-Bridge-Token")
        or request.query_params.get("token")
        or ""
    )
    return sanitize_bridge_token(raw)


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
    sort_by: str = "default",
    mall_only: bool = False,
) -> dict[str, Any] | None:
    key = (
        keyword_norm,
        bool(ai_expand),
        bool(strict_match),
        str(sort_by or "default").strip().lower(),
        bool(mall_only),
    )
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
    sort_by: str = "default",
    mall_only: bool = False,
) -> None:
    if not keyword_norm or not payload.get("products"):
        return
    key = (
        keyword_norm,
        bool(ai_expand),
        bool(strict_match),
        str(sort_by or "default").strip().lower(),
        bool(mall_only),
    )
    _SEARCH_RESULT_CACHE[key] = (
        time.monotonic() + CACHE_TTL_SECONDS,
        payload,
    )


def _normalize_cache_key(text: str) -> str:
    return " ".join(text.strip().lower().split())


def _get_cached_keyword(
    keyword: str,
    sort_by: str = "default",
    mall_only: bool = False,
) -> list[dict[str, Any]] | None:
    key = (_normalize_cache_key(keyword), str(sort_by or "default").strip().lower(), bool(mall_only))
    entry = _KEYWORD_CACHE.get(key)
    if not entry:
        return None
    expires_at, items = entry
    if time.monotonic() >= expires_at:
        _KEYWORD_CACHE.pop(key, None)
        return None
    return items


def _set_cached_keyword(
    keyword: str,
    items: list[dict[str, Any]],
    sort_by: str = "default",
    mall_only: bool = False,
) -> None:
    if not items:
        return
    key = (_normalize_cache_key(keyword), str(sort_by or "default").strip().lower(), bool(mall_only))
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
    """Return backend health status, Cookie readiness, and isolated Chrome Extension bridge status."""
    session_id = _get_session_id(request)
    bridge_token = _get_bridge_token(request)
    session_info = shopee_client.get_session_status(session_id)
    bridge_status = extension_bridge.get_status(token=bridge_token)
    return {
        "status": "ok",
        "mock_mode": settings.MOCK_MODE,
        "use_open_api": settings.use_open_api,
        "bridge_connected": bool(bridge_status.get("connected")),
        "bridge_token": bridge_status.get("token", bridge_token),
        "bridge_last_seen_seconds": bridge_status.get("last_seen_seconds"),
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
async def bridge_poll(request: Request, wait: float = 12.0) -> dict[str, Any]:
    """Instant-wakeup long-poll endpoint called by the Chrome Extension (default wait=12s)."""
    _verify_bridge_secret(request)
    bridge_token = _get_bridge_token(request)
    wait_sec = max(1.0, min(25.0, float(wait or 12.0)))
    task = await extension_bridge.poll_next_task(token=bridge_token, timeout=wait_sec)
    return {"task": task, "token": bridge_token}


@app.post("/api/bridge/result")
async def bridge_result(payload: BridgeResultRequest, request: Request) -> dict[str, Any]:
    """Receive JSON results or errors back from the Chrome Extension for its Session Token."""
    _verify_bridge_secret(request)
    bridge_token = _get_bridge_token(request)
    matched = extension_bridge.submit_result(
        task_id=payload.task_id,
        results=payload.results,
        error=payload.error,
        token=bridge_token,
    )
    return {"status": "ok", "matched": matched, "token": bridge_token}


@app.get("/api/bridge/status")
async def bridge_status(request: Request) -> dict[str, Any]:
    """Return current Chrome Extension connection status for the caller's Session Token."""
    bridge_token = _get_bridge_token(request)
    return extension_bridge.get_status(token=bridge_token)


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
    sort_by: str = Form("default"),
    mall_only: bool = Form(False),
    force_refresh: bool = Form(False),
) -> dict[str, Any]:
    """Extract Shopee search keywords from image/URL/text and find highest-commission offers."""
    session_id = _get_session_id(request)
    bridge_token = _get_bridge_token(request)
    started_at = time.monotonic()
    image_bytes: bytes | None = None
    mime_type: str | None = None
    norm_sort_by = (sort_by or "default").strip().lower()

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
            cached_full = _get_cached_search_result(
                search_cache_norm,
                expand_keywords,
                strict_match,
                sort_by=norm_sort_by,
                mall_only=mall_only,
            )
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
            cached = _get_cached_keyword(kw, sort_by=norm_sort_by, mall_only=mall_only)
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
                bridge_token=bridge_token,
                sort_by=norm_sort_by,
                mall_only=mall_only,
                force_refresh=force_refresh,
            )
            for kw in missing_keywords:
                items = grouped.get(kw, [])
                _set_cached_keyword(kw, items, sort_by=norm_sort_by, mall_only=mall_only)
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
    if mall_only:
        products = [p for p in products if "mall" in str(p.get("shopType") or "").lower()]
    if norm_sort_by != "default":
        products = _sort_products_for_excel(products, norm_sort_by)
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
        _set_cached_search_result(
            search_cache_norm,
            expand_keywords,
            strict_match,
            response_payload,
            sort_by=norm_sort_by,
            mall_only=mall_only,
        )
    return response_payload


@app.post("/api/short-link")
async def create_short_link(payload: ShortLinkRequest, request: Request) -> dict[str, Any]:
    """Generate an Affiliate short link with an optional SubID using caller's own Cookie."""
    if not payload.origin_url.strip():
        raise HTTPException(status_code=400, detail="origin_url không được để trống.")

    session_id = _get_session_id(request)
    bridge_token = _get_bridge_token(request)
    sub_ids = [payload.sub_id.strip()] if payload.sub_id and payload.sub_id.strip() else None

    try:
        short_link = await shopee_client.generate_short_link(
            origin_url=payload.origin_url,
            sub_ids=sub_ids,
            session_id=session_id,
            bridge_token=bridge_token,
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
    return sorted(products, key=lambda x: (_rate(x), _est(x), _sales(x)), reverse=True)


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


def _build_top6_excel_bytes(
    group_name: str,
    top_products: list[dict[str, Any]],
    shortlinks: list[str],
    export_mode: str = "both",
    sort_by: str = "commission_rate_desc",
) -> bytes:
    """Create openpyxl .xlsx workbook: either 2 sheets ('Tong_Hop' + 'Chi_Tiet') or 'Chi_Tiet' only."""
    wb = Workbook()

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
                    c.number_format = '#,##0 ₫'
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


def _build_grouped_cart_excel_bytes(
    groups: list[dict[str, Any]],
    sheet_title: str = "Danh_Sach_Affiliate",
) -> bytes:
    """Build a single-sheet openpyxl workbook with sequential product group banners and child link rows."""
    wb = Workbook()
    ws = wb.active
    ws.title = sheet_title[:31]

    headers = [
        "STT",
        "Tên Shop",
        "Loại Shop",
        "Tên sản phẩm tại Shop",
        "Giá bán (VNĐ)",
        "% Hoa hồng Shopee",
        "% Hoa hồng Xtra",
        "Tổng % Hoa hồng",
        "Hoa hồng ước tính/đơn (VNĐ)",
        "Lượt bán",
        "Link Affiliate Rút Gọn (s.shopee.vn)",
        "Link Gốc Sản Phẩm",
    ]
    num_cols = len(headers)

    header_fill = PatternFill(start_color="EE4D2D", end_color="EE4D2D", fill_type="solid")
    header_font = Font(name="Calibri", size=11, bold=True, color="FFFFFF")

    banner_fills = (
        PatternFill(start_color="FED7AA", end_color="FED7AA", fill_type="solid"),  # Warm light orange
        PatternFill(start_color="BAE6FD", end_color="BAE6FD", fill_type="solid"),  # Soft sky blue
    )
    banner_fonts = (
        Font(name="Calibri", size=12, bold=True, color="7C2D12"),
        Font(name="Calibri", size=12, bold=True, color="0C4A6E"),
    )

    regular_font = Font(name="Calibri", size=11, color="1E293B")
    total_rate_font = Font(name="Calibri", size=11, bold=True, color="C2410C")
    total_rate_fill = PatternFill(start_color="FFF7ED", end_color="FFF7ED", fill_type="solid")
    est_comm_font = Font(name="Calibri", size=11, bold=True, color="047857")
    link_font = Font(name="Calibri", size=11, color="0369A1", underline="single")
    warn_font = Font(name="Calibri", size=10, italic=True, color="B45309")
    zebra_fill = PatternFill(start_color="F8FAFC", end_color="F8FAFC", fill_type="solid")

    thin_side = Side(border_style="thin", color="CBD5E1")
    med_orange = Side(border_style="medium", color="EA580C")
    cell_border = Border(left=thin_side, right=thin_side, top=thin_side, bottom=thin_side)
    banner_border = Border(left=med_orange, right=thin_side, top=thin_side, bottom=thin_side)

    # Row 1: Column Headers
    ws.append(headers)
    ws.row_dimensions[1].height = 30
    for col_idx in range(1, num_cols + 1):
        c = ws.cell(row=1, column=col_idx)
        c.fill = header_fill
        c.font = header_font
        c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        c.border = cell_border

    ws.freeze_panes = "A2"

    # Track max text lengths for auto column width
    max_widths = [len(h) + 3 for h in headers]
    current_row = 2

    for group_idx, group in enumerate(groups, start=1):
        origin_name = str(group.get("origin_name") or f"Sản phẩm {group_idx}").strip()
        rows: list[dict[str, Any]] = group.get("rows") or []
        banner_text = f"SẢN PHẨM {group_idx}: {origin_name} — Tìm thấy {len(rows)} link hoa hồng cao"

        # Group Banner Row (write value BEFORE merge so all Excel viewers render crisp dark bold text)
        b_fill = banner_fills[(group_idx - 1) % len(banner_fills)]
        b_font = banner_fonts[(group_idx - 1) % len(banner_fonts)]
        ws.row_dimensions[current_row].height = 30
        ws.cell(row=current_row, column=1, value=banner_text)
        ws.merge_cells(start_row=current_row, start_column=1, end_row=current_row, end_column=num_cols)
        for col_idx in range(1, num_cols + 1):
            bc = ws.cell(row=current_row, column=col_idx)
            bc.fill = b_fill
            bc.font = b_font
            bc.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
            bc.border = banner_border
        current_row += 1

        # Child link rows
        for item_idx, row_item in enumerate(rows, start=1):
            shop_name = str(row_item.get("shopName") or "Shopee Seller").strip()
            shop_type = str(row_item.get("shopType") or "Shop thường").strip()
            prod_name = str(row_item.get("productName") or origin_name).strip()
            sub_label = str(row_item.get("_sub_id_label") or "").strip()
            if sub_label:
                shop_name = f"{shop_name} [{sub_label}]"

            price_val = int(round(float(row_item.get("priceMin") or row_item.get("price") or 0)))
            shopee_rate = round(float(row_item.get("shopeeCommissionRate") or 0.0), 2)
            xtra_rate = round(float(row_item.get("sellerCommissionRate") or 0.0), 2)
            total_rate = round(float(row_item.get("commissionRate") or (shopee_rate + xtra_rate)), 2)
            est_comm = int(
                round(
                    float(
                        row_item.get("estimated_commission")
                        or row_item.get("commission")
                        or (price_val * total_rate / 100.0)
                    )
                )
            )
            sales_val = int(row_item.get("sales") or 0)
            aff_link = str(row_item.get("_aff_short_link") or "").strip()
            aff_err = str(row_item.get("_aff_short_error") or "").strip()
            origin_url = str(row_item.get("_origin_url") or _to_clean_shopee_product_url(row_item)).strip()
            has_valid_shortlink = _is_shopee_shortlink(aff_link)
            if has_valid_shortlink:
                col_k_value = aff_link
            elif aff_err:
                col_k_value = f"⚠️ Chưa rút gọn được ({aff_err})"
            else:
                col_k_value = "⚠️ Chưa rút gọn được (Bật Extension Bridge hoặc nạp Cookie)"

            row_vals = [
                item_idx,
                shop_name,
                shop_type,
                prod_name,
                price_val,
                f"{shopee_rate}%",
                f"{xtra_rate}%",
                f"{total_rate}%",
                est_comm,
                sales_val,
                col_k_value,
                origin_url,
            ]

            ws.row_dimensions[current_row].height = 24
            is_even = item_idx % 2 == 0
            for col_idx, val in enumerate(row_vals, start=1):
                c = ws.cell(row=current_row, column=col_idx, value=val)
                c.border = cell_border
                if is_even and col_idx != 8:
                    c.fill = zebra_fill

                if col_idx == 1:
                    c.font = regular_font
                    c.alignment = Alignment(horizontal="center", vertical="center")
                elif col_idx in (2, 4):
                    c.font = regular_font
                    c.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
                elif col_idx in (3, 6, 7):
                    c.font = regular_font
                    c.alignment = Alignment(horizontal="center", vertical="center")
                elif col_idx == 8:
                    c.font = total_rate_font
                    c.fill = total_rate_fill
                    c.alignment = Alignment(horizontal="center", vertical="center")
                elif col_idx == 5:
                    c.font = regular_font
                    c.alignment = Alignment(horizontal="right", vertical="center")
                    c.number_format = "#,##0 ₫"
                elif col_idx == 9:
                    c.font = est_comm_font
                    c.alignment = Alignment(horizontal="right", vertical="center")
                    c.number_format = "#,##0 ₫"
                elif col_idx == 10:
                    c.font = regular_font
                    c.alignment = Alignment(horizontal="right", vertical="center")
                    c.number_format = "#,##0"
                elif col_idx == 11:
                    url_str = str(val or "").strip()
                    c.alignment = Alignment(horizontal="left", vertical="center", wrap_text=False)
                    if has_valid_shortlink:
                        c.hyperlink = url_str
                        c.font = link_font
                    else:
                        c.font = warn_font
                elif col_idx == 12:
                    url_str = str(val or "").strip()
                    c.alignment = Alignment(horizontal="left", vertical="center", wrap_text=False)
                    if url_str.startswith(("http://", "https://")):
                        c.hyperlink = url_str
                        c.font = link_font
                    else:
                        c.font = regular_font

                text_len = len(str(val or ""))
                if text_len + 3 > max_widths[col_idx - 1]:
                    max_widths[col_idx - 1] = text_len + 3

            current_row += 1

        # 1 blank separator row between product groups
        if group_idx < len(groups):
            ws.row_dimensions[current_row].height = 14
            current_row += 1

    # Auto-fit column widths with clean min/max bounds
    bounds = [
        (7, 9),    # A: STT
        (18, 30),  # B: Tên Shop
        (13, 18),  # C: Loại Shop
        (36, 52),  # D: Tên sản phẩm tại Shop
        (15, 20),  # E: Giá bán (VNĐ)
        (14, 18),  # F: % Hoa hồng Shopee
        (14, 18),  # G: % Hoa hồng Xtra
        (16, 20),  # H: Tổng % Hoa hồng
        (20, 26),  # I: Hoa hồng ước tính/đơn (VNĐ)
        (12, 16),  # J: Lượt bán
        (34, 46),  # K: Link Affiliate Rút Gọn
        (36, 48),  # L: Link Gốc Sản Phẩm
    ]
    for col_idx, (min_w, max_w) in enumerate(bounds, start=1):
        target_w = max(min_w, min(max_w, max_widths[col_idx - 1]))
        ws.column_dimensions[get_column_letter(col_idx)].width = target_w

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf.getvalue()


@app.post("/api/export-excel")
async def export_top6_excel(payload: ExportExcelRequest, request: Request) -> StreamingResponse:
    """Sort & slice products per user options, resolve short links (s.shopee.vn or clean URL), and export .xlsx."""
    session_id = _get_session_id(request)
    bridge_token = _get_bridge_token(request)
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

    clean_urls = [_to_clean_shopee_product_url(item) for item in selected_products]
    resolved_links = list(clean_urls)

    session_info = shopee_client.get_session_status(session_id)
    can_shorten = (
        bool(session_info.get("has_own_cookie"))
        or bool(session_info.get("has_host_cookie"))
        or extension_bridge.is_connected(bridge_token)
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
            logger.info(
                "[ExportExcel] Routing shortlinks to session_token=%s, count=%d, bridge_online=%s",
                bridge_token,
                len(urls_to_convert),
                extension_bridge.is_connected(bridge_token),
            )
            print(
                f"[ExportExcel] Routing shortlinks to session_token={bridge_token}, count={len(urls_to_convert)}, "
                f"bridge_online={extension_bridge.is_connected(bridge_token)}",
                flush=True,
            )
            try:
                converted = await shopee_client.convert_to_affiliate_links(
                    urls_to_convert,
                    sub_id=(payload.sub_id or "").strip(),
                    session_id=session_id,
                    retries=1,
                    bridge_token=bridge_token,
                )
                for pos, short_url in zip(convert_indices, converted):
                    if _is_shopee_shortlink(short_url):
                        resolved_links[pos] = short_url
            except Exception as exc:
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


@app.post("/api/export-cart-excel")
async def export_cart_excel(payload: ExportCartExcelRequest, request: Request) -> StreamingResponse:
    """Export grouped multi-link Excel (.xlsx 1 sheet or .zip of per-product .xlsx files) from Cart."""
    session_id = _get_session_id(request)
    bridge_token = _get_bridge_token(request)
    if not payload.products:
        raise HTTPException(status_code=400, detail="Giỏ sản phẩm đang trống, không thể xuất Excel.")

    links_per_product = max(1, min(50, int(payload.links_per_product or 5)))
    link_mode = (payload.link_mode or "top_shops").strip().lower()
    if link_mode not in ("top_shops", "multi_subid"):
        link_mode = "top_shops"
    download_format = (payload.download_format or "single_xlsx").strip().lower()
    if download_format not in ("single_xlsx", "zip_per_product"):
        download_format = "single_xlsx"
    base_sub_id = (payload.sub_id or "").strip()

    session_info = shopee_client.get_session_status(session_id)
    can_shorten = (
        bool(session_info.get("has_own_cookie"))
        or bool(session_info.get("has_host_cookie"))
        or extension_bridge.is_connected(bridge_token)
        or settings.use_open_api
        or settings.MOCK_MODE
    )

    groups: list[dict[str, Any]] = []

    if link_mode == "multi_subid":
        # Build all group rows first, then resolve shortlinks concurrently (Semaphore(4)) grouped by sub_tag
        sub_tag_tasks: list[tuple[str, str, dict[str, Any]]] = []
        for prod_idx, prod in enumerate(payload.products, start=1):
            origin_name = str(prod.get("productName") or f"Sản phẩm {prod_idx}").strip()
            origin_url = _to_clean_shopee_product_url(prod)
            group_rows: list[dict[str, Any]] = []
            for link_idx in range(1, links_per_product + 1):
                sub_tag = f"{base_sub_id}_{link_idx}" if base_sub_id else f"sp{prod_idx}_link{link_idx}"
                row_copy = dict(prod)
                row_copy["_origin_url"] = origin_url
                row_copy["_aff_short_link"] = ""
                row_copy["_sub_id_label"] = f"SubID: {sub_tag}"
                group_rows.append(row_copy)
                if can_shorten and origin_url:
                    sub_tag_tasks.append((sub_tag, origin_url, row_copy))
            groups.append({"origin_name": origin_name, "rows": group_rows})

        if sub_tag_tasks:
            sem_sub = asyncio.Semaphore(4)

            async def _resolve_sub_tag(sub_tag: str, orig_url: str, row_ref: dict[str, Any]) -> None:
                async with sem_sub:
                    converted = await shopee_client.convert_to_affiliate_links(
                        [orig_url],
                        sub_id=sub_tag,
                        session_id=session_id,
                        retries=1,
                        bridge_token=bridge_token,
                    )
                    if converted and _is_shopee_shortlink(converted[0]):
                        row_ref["_aff_short_link"] = converted[0]
                    else:
                        err_map = getattr(shopee_client, "last_shortlink_errors", {}) or {}
                        row_ref["_aff_short_error"] = err_map.get(orig_url, "")

            await asyncio.gather(*(_resolve_sub_tag(st, u, r) for st, u, r in sub_tag_tasks))
    else:
        # Mode: top_shops — 1) Find top N shops for ALL cart products in parallel (Semaphore(4))
        sem_shops = asyncio.Semaphore(4)

        async def _find_shops_for_prod(prod_item: dict[str, Any]) -> list[dict[str, Any]]:
            async with sem_shops:
                return await shopee_client.find_top_commission_shops_for_product(
                    prod_item,
                    top_n=links_per_product,
                    session_id=session_id,
                    bridge_token=bridge_token,
                )

        all_top_shops: list[list[dict[str, Any]]] = await asyncio.gather(
            *(_find_shops_for_prod(prod) for prod in payload.products)
        )

        # 2) Build group rows and collect ALL URLs across ALL blocks into ONE single deduplicated batch
        unique_urls_to_convert: list[str] = []
        seen_convert_urls: set[str] = set()
        pending_row_refs: list[tuple[dict[str, Any], str]] = []

        for prod_idx, (prod, top_shops) in enumerate(zip(payload.products, all_top_shops), start=1):
            origin_name = str(prod.get("productName") or f"Sản phẩm {prod_idx}").strip()
            group_rows = []
            for s_item in top_shops:
                clean_url = _to_clean_shopee_product_url(s_item)
                raw_offer = str(s_item.get("offerLink") or "").strip()
                row_copy = dict(s_item)
                row_copy["_origin_url"] = clean_url
                if not base_sub_id and _is_shopee_shortlink(raw_offer):
                    row_copy["_aff_short_link"] = raw_offer
                else:
                    row_copy["_aff_short_link"] = ""
                    if can_shorten and clean_url:
                        pending_row_refs.append((row_copy, clean_url))
                        if clean_url not in seen_convert_urls:
                            seen_convert_urls.add(clean_url)
                            unique_urls_to_convert.append(clean_url)
                group_rows.append(row_copy)
            groups.append({"origin_name": origin_name, "rows": group_rows})

        # 3) Call convert_to_affiliate_links ONCE for the entire cart (Extension batches 10 links/request)
        if unique_urls_to_convert:
            logger.info(
                "[ExportCartExcel] Single-pass shortlinks to session_token=%s, unique_count=%d, bridge_online=%s",
                bridge_token,
                len(unique_urls_to_convert),
                extension_bridge.is_connected(bridge_token),
            )
            print(
                f"[ExportCartExcel] Single-pass shortlinks to session_token={bridge_token}, "
                f"unique_count={len(unique_urls_to_convert)}, bridge_online={extension_bridge.is_connected(bridge_token)}",
                flush=True,
            )
            converted_all = await shopee_client.convert_to_affiliate_links(
                unique_urls_to_convert,
                sub_id=base_sub_id,
                session_id=session_id,
                retries=1,
                bridge_token=bridge_token,
            )
            url_to_shortlink = {
                orig_u: sl
                for orig_u, sl in zip(unique_urls_to_convert, converted_all)
                if _is_shopee_shortlink(sl)
            }
            err_map = getattr(shopee_client, "last_shortlink_errors", {}) or {}
            for row_ref, clean_url in pending_row_refs:
                resolved_sl = url_to_shortlink.get(clean_url, "")
                if resolved_sl:
                    row_ref["_aff_short_link"] = resolved_sl
                else:
                    row_ref["_aff_short_error"] = err_map.get(clean_url, "")

    if download_format == "zip_per_product":
        zip_buf = io.BytesIO()
        with zipfile.ZipFile(zip_buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
            for idx, grp in enumerate(groups, start=1):
                xlsx_one = _build_grouped_cart_excel_bytes(
                    [grp],
                    sheet_title=f"SP_{idx}",
                )
                slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", grp["origin_name"])[:38].strip("_") or f"san_pham_{idx}"
                zf.writestr(f"{idx:02d}_{slug}.xlsx", xlsx_one)
        zip_buf.seek(0)
        zip_filename = f"shopee_gio_hang_{len(groups)}sp_{links_per_product}link.zip"
        return StreamingResponse(
            zip_buf,
            media_type="application/zip",
            headers={"Content-Disposition": f'attachment; filename="{zip_filename}"'},
        )

    xlsx_bytes = _build_grouped_cart_excel_bytes(groups, sheet_title="Gio_Hang_Affiliate")
    xlsx_filename = f"shopee_gio_hang_{len(groups)}sp_{links_per_product}link.xlsx"
    return StreamingResponse(
        io.BytesIO(xlsx_bytes),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{xlsx_filename}"'},
    )


if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")
