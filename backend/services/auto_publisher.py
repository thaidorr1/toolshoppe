"""Batch Affiliate video job orchestrator and multi-channel auto-publisher."""

from __future__ import annotations

import asyncio
import logging
import random
import re
import time
import uuid
from collections import deque
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal

import httpx
from pydantic import BaseModel, Field

from backend.config import settings
from backend.services.extension_bridge import extension_bridge
from backend.services.shopee_client import shopee_client
from backend.services.video_generator import (
    CONTENT_ANGLES,
    DEFAULT_TARGET_DURATION,
    DEFAULT_VOICE,
    clamp_target_duration,
    cleanup_old_videos,
    ensure_video_tmp_dir,
    generate_affiliate_video,
)

logger = logging.getLogger(__name__)

VALID_PLATFORMS = ("tiktok", "shopee_video", "facebook_reels")
TIKTOK_API_BASE = "https://open.tiktokapis.com"
TIKTOK_MAX_REQUESTS_PER_MINUTE = 6
TIKTOK_MAX_429_RETRIES = 4


class PlatformPublishResult(BaseModel):
    platform: str
    status: str = "pending"  # pending | processing | published | waiting_manual_confirm | failed
    post_url: str = ""
    error_message: str = ""
    method: str = "extension_bridge"  # extension_bridge | tiktok_api_v2


class PublishJob(BaseModel):
    job_id: str
    product_info: dict[str, Any] = Field(default_factory=dict)
    video_url: str = ""
    video_path: str = ""
    voiceover_script: str = ""
    caption: str = ""
    pinned_comment: str = ""
    affiliate_link: str = ""
    sub_id: str = ""
    voice: str = DEFAULT_VOICE
    platforms: list[str] = Field(default_factory=lambda: ["tiktok"])
    schedule_time: str | None = None
    delay_minutes: float = 4.0
    delay_min_minutes: float = 3.0
    delay_max_minutes: float = 5.0
    status: Literal[
        "queued",
        "generating",
        "ready",
        "processing",
        "published",
        "failed",
    ] = "queued"
    post_url: str = ""
    platform_results: dict[str, PlatformPublishResult] = Field(default_factory=dict)
    error_message: str = ""
    manual_confirm: bool = False
    publish_mode: Literal["auto", "zip_only"] = "auto"
    tiktok_post_mode: Literal["DIRECT_POST", "MEDIA_UPLOAD"] = "DIRECT_POST"
    target_duration_seconds: float = DEFAULT_TARGET_DURATION
    include_bgm: bool = True
    prefer_review_videos: bool = True
    content_angle: str = "auto_rotate"
    user_clip_ids: list[str] = Field(default_factory=list)
    scene_count: int = 0
    real_video_scenes: int = 0
    shops_scanned: int = 1
    gallery_count: int = 0
    duration_seconds: float = 0.0
    file_size_bytes: int = 0
    created_at: str = ""
    updated_at: str = ""


class TikTokContentPostingClient:
    """Official TikTok Content Posting API v2 client with 6 req/min rate limit & 429 retry."""

    def __init__(self) -> None:
        self._request_timestamps: deque[float] = deque()
        self._lock = asyncio.Lock()

    async def _acquire_rate_slot(self) -> None:
        async with self._lock:
            now = time.monotonic()
            while self._request_timestamps and (now - self._request_timestamps[0]) >= 60.0:
                self._request_timestamps.popleft()
            if len(self._request_timestamps) >= TIKTOK_MAX_REQUESTS_PER_MINUTE:
                wait_for = 60.5 - (now - self._request_timestamps[0])
                if wait_for > 0:
                    logger.info("TikTok API rate limit (6/min) reached; sleeping %.1fs", wait_for)
                    await asyncio.sleep(wait_for)
                now = time.monotonic()
                while self._request_timestamps and (now - self._request_timestamps[0]) >= 60.0:
                    self._request_timestamps.popleft()
            self._request_timestamps.append(time.monotonic())

    async def _post_json_with_retry(
        self,
        client: httpx.AsyncClient,
        url: str,
        headers: dict[str, str],
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        last_error = ""
        for attempt in range(TIKTOK_MAX_429_RETRIES):
            await self._acquire_rate_slot()
            resp = await client.post(url, headers=headers, json=payload)
            body: dict[str, Any] = {}
            try:
                body = resp.json()
            except Exception:
                body = {}
            err_code = str((body.get("error") or {}).get("code") or "").lower()
            if resp.status_code == 429 or err_code == "rate_limit_exceeded":
                retry_after = resp.headers.get("Retry-After")
                wait_sec = float(retry_after) if retry_after and retry_after.isdigit() else (10.0 * (attempt + 1))
                logger.warning(
                    "TikTok API 429 rate_limit_exceeded (attempt %d/%d), retrying in %.1fs...",
                    attempt + 1,
                    TIKTOK_MAX_429_RETRIES,
                    wait_sec,
                )
                last_error = f"429 rate_limit_exceeded (attempt {attempt + 1})"
                await asyncio.sleep(wait_sec)
                continue

            if resp.status_code >= 400:
                msg = (body.get("error") or {}).get("message") or resp.text[:300]
                raise RuntimeError(f"TikTok API HTTP {resp.status_code}: {msg}")

            if err_code and err_code != "ok":
                msg = (body.get("error") or {}).get("message") or err_code
                raise RuntimeError(f"TikTok API lỗi ({err_code}): {msg}")

            return body

        raise RuntimeError(f"TikTok API vượt quá giới hạn tần suất sau {TIKTOK_MAX_429_RETRIES} lần thử: {last_error}")

    async def publish_video(
        self,
        *,
        access_token: str,
        video_path: Path,
        caption: str,
        mode: str = "DIRECT_POST",
    ) -> dict[str, Any]:
        if not video_path.exists():
            raise FileNotFoundError(f"Không tìm thấy file video: {video_path}")

        video_bytes = video_path.read_bytes()
        video_size = len(video_bytes)
        if video_size <= 0:
            raise ValueError("File video rỗng, không thể đăng lên TikTok.")

        normalized_mode = (mode or "DIRECT_POST").strip().upper()
        headers = {
            "Authorization": f"Bearer {access_token.strip()}",
            "Content-Type": "application/json; charset=UTF-8",
        }

        if normalized_mode == "MEDIA_UPLOAD":
            init_url = f"{TIKTOK_API_BASE}/v2/post/publish/inbox/video/init/"
            init_payload: dict[str, Any] = {
                "source_info": {
                    "source": "FILE_UPLOAD",
                    "video_size": video_size,
                    "chunk_size": video_size,
                    "total_chunk_count": 1,
                }
            }
        else:
            init_url = f"{TIKTOK_API_BASE}/v2/post/publish/video/init/"
            init_payload = {
                "post_info": {
                    "title": caption[:2200],
                    "privacy_level": "PUBLIC_TO_EVERYONE",
                    "disable_duet": False,
                    "disable_comment": False,
                    "disable_stitch": False,
                },
                "source_info": {
                    "source": "FILE_UPLOAD",
                    "video_size": video_size,
                    "chunk_size": video_size,
                    "total_chunk_count": 1,
                },
            }

        async with httpx.AsyncClient(timeout=120.0) as client:
            init_res = await self._post_json_with_retry(client, init_url, headers, init_payload)
            data = init_res.get("data") or {}
            upload_url = str(data.get("upload_url") or "").strip()
            publish_id = str(data.get("publish_id") or "").strip()
            if not upload_url:
                raise RuntimeError(f"TikTok API không trả về upload_url: {init_res}")

            upload_headers = {
                "Content-Type": "video/mp4",
                "Content-Length": str(video_size),
                "Content-Range": f"bytes 0-{video_size - 1}/{video_size}",
            }
            put_resp = await client.put(upload_url, headers=upload_headers, content=video_bytes)
            if put_resp.status_code not in (200, 201, 204):
                raise RuntimeError(
                    f"TikTok tải file video thất bại (HTTP {put_resp.status_code}): {put_resp.text[:300]}"
                )

        return {
            "status": "published",
            "publish_id": publish_id,
            "mode": normalized_mode,
            "post_url": (
                "https://www.tiktok.com/tiktokstudio/content"
                if normalized_mode == "DIRECT_POST"
                else "https://www.tiktok.com/messages"
            ),
        }


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _clean_shopee_url(product: dict[str, Any]) -> str:
    shop_id = str(product.get("shopId") or product.get("shop_id") or "").strip()
    item_id = str(product.get("itemId") or product.get("item_id") or "").strip()
    if shop_id.isdigit() and item_id.isdigit():
        return f"https://shopee.vn/product/{shop_id}/{item_id}"
    for key in ("offerLink", "originUrl", "productLink"):
        raw = str(product.get(key) or "").strip()
        if raw.startswith("http://") or raw.startswith("https://"):
            m_prod = re.search(r"/product/(\d+)/(\d+)", raw)
            if m_prod:
                return f"https://shopee.vn/product/{m_prod.group(1)}/{m_prod.group(2)}"
            return raw.split("?")[0]
    return ""


async def _resolve_affiliate_link(
    product: dict[str, Any],
    sub_id: str,
    session_id: str,
) -> str:
    raw_offer = str(product.get("offerLink") or "").strip()
    clean_url = _clean_shopee_url(product)
    if raw_offer.lower().startswith(("https://s.shopee.vn/", "http://s.shopee.vn/")) and not sub_id:
        return raw_offer

    target_url = clean_url or raw_offer
    if not target_url:
        return ""

    session_info = shopee_client.get_session_status(session_id)
    can_shorten = (
        bool(session_info.get("has_own_cookie"))
        or settings.use_open_api
        or settings.MOCK_MODE
    )
    if can_shorten:
        try:
            sub_ids = [sub_id.strip()] if sub_id and sub_id.strip() else None
            short_url = await shopee_client.generate_short_link(
                origin_url=target_url,
                sub_ids=sub_ids,
                session_id=session_id,
            )
            if short_url and short_url.startswith("http"):
                return short_url
        except Exception as exc:
            logger.warning("Short link generation fallback to clean URL: %s", exc)

    return raw_offer if raw_offer.lower().startswith(("https://s.shopee.vn/", "http://s.shopee.vn/")) else target_url


class AutoPublisherService:
    """Orchestrates batch video rendering, job tracking, safe-delay scheduling, and publishing."""

    def __init__(self) -> None:
        self._jobs: dict[str, PublishJob] = {}
        self._job_order: list[str] = []
        self._tiktok_tokens: dict[str, str] = {}
        self._render_semaphore = asyncio.Semaphore(1)  # Serialize ffmpeg on Render Free Tier
        self._publish_lock = asyncio.Lock()
        self._scheduler_task: asyncio.Task[Any] | None = None
        self._cleanup_task: asyncio.Task[Any] | None = None
        self._tiktok_client = TikTokContentPostingClient()

    def start_background_maintenance(self) -> None:
        """Start periodic cleanup of videos older than 2 hours."""
        ensure_video_tmp_dir()
        cleanup_old_videos()
        if self._cleanup_task is None or self._cleanup_task.done():
            self._cleanup_task = asyncio.create_task(self._periodic_cleanup_loop())

    async def _periodic_cleanup_loop(self) -> None:
        while True:
            try:
                await asyncio.sleep(900)  # Every 15 minutes
                cleanup_old_videos()
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("Video cleanup loop error: %s", exc)

    def _serialize_job(self, job: PublishJob) -> dict[str, Any]:
        """Serialize PublishJob with live disk existence, file size, content angle label, and 2h expiry countdown."""
        data = job.model_dump()
        retention = int(settings.VIDEO_RETENTION_SECONDS or 7200)
        video_exists = False
        file_size = int(job.file_size_bytes or 0)
        expires_at_iso: str | None = None
        remaining_seconds = 0

        if job.video_path:
            vp = Path(job.video_path)
            if vp.is_file():
                try:
                    stat = vp.stat()
                    video_exists = True
                    file_size = stat.st_size
                    exp_ts = stat.st_mtime + retention
                    expires_at_iso = datetime.fromtimestamp(exp_ts, tz=timezone.utc).isoformat()
                    remaining_seconds = max(0, int(round(exp_ts - time.time())))
                except OSError:
                    video_exists = False

        angle_info = CONTENT_ANGLES.get(job.content_angle) or {}
        data["video_exists"] = video_exists
        data["file_size_bytes"] = file_size
        data["expires_at"] = expires_at_iso
        data["remaining_seconds"] = remaining_seconds
        data["content_angle_label"] = angle_info.get("label") or job.content_angle
        return data

    def list_jobs(self) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for jid in reversed(self._job_order):
            job = self._jobs.get(jid)
            if job is not None:
                result.append(self._serialize_job(job))
        return result

    def get_job(self, job_id: str) -> PublishJob | None:
        return self._jobs.get(job_id)

    def get_job_serialized(self, job_id: str) -> dict[str, Any] | None:
        job = self._jobs.get(job_id)
        return self._serialize_job(job) if job is not None else None

    def cleanup_failed_or_expired_jobs(self) -> int:
        """Remove failed jobs and jobs whose temporary .mp4 file has expired or no longer exists."""
        cleanup_old_videos()
        to_remove: list[str] = []
        for jid, job in list(self._jobs.items()):
            if job.status == "failed":
                to_remove.append(jid)
                continue
            if job.status in ("ready", "published"):
                vp = Path(job.video_path) if job.video_path else None
                if vp is None or not vp.is_file():
                    to_remove.append(jid)
        for jid in to_remove:
            self.delete_job(jid)
        return len(to_remove)

    def update_job(self, job_id: str, updates: dict[str, Any]) -> PublishJob | None:
        job = self._jobs.get(job_id)
        if job is None:
            return None
        allowed = {
            "caption",
            "pinned_comment",
            "voiceover_script",
            "platforms",
            "schedule_time",
            "delay_minutes",
            "manual_confirm",
            "tiktok_post_mode",
        }
        for key, value in updates.items():
            if key not in allowed or value is None:
                continue
            if key == "platforms":
                cleaned_platforms = [p for p in value if p in VALID_PLATFORMS]
                if cleaned_platforms:
                    job.platforms = cleaned_platforms
                    job.platform_results = {
                        p: job.platform_results.get(p, PlatformPublishResult(platform=p))
                        for p in cleaned_platforms
                    }
            else:
                setattr(job, key, value)
        job.updated_at = _now_iso()
        return job

    def delete_job(self, job_id: str) -> bool:
        job = self._jobs.pop(job_id, None)
        self._tiktok_tokens.pop(job_id, None)
        if job is None:
            return False
        if job_id in self._job_order:
            self._job_order.remove(job_id)
        if job.video_path:
            Path(job.video_path).unlink(missing_ok=True)
        return True

    async def create_batch_jobs(
        self,
        *,
        products: list[dict[str, Any]],
        session_id: str,
        sub_id: str = "",
        voice: str = DEFAULT_VOICE,
        platforms: list[str] | None = None,
        publish_mode: str = "auto",
        delay_min_minutes: float = 3.0,
        delay_max_minutes: float = 5.0,
        manual_confirm: bool = False,
        tiktok_access_token: str = "",
        tiktok_post_mode: str = "DIRECT_POST",
        target_duration_seconds: float = DEFAULT_TARGET_DURATION,
        include_bgm: bool = True,
        prefer_review_videos: bool = True,
        content_angle: str = "auto_rotate",
        sibling_products: list[dict[str, Any]] | None = None,
        user_clip_ids: list[str] | None = None,
        auto_start_publish: bool = False,
    ) -> list[dict[str, Any]]:
        selected_platforms = [p for p in (platforms or ["tiktok"]) if p in VALID_PLATFORMS]
        if not selected_platforms:
            selected_platforms = ["tiktok"]

        d_min = max(0.0, float(delay_min_minutes))
        d_max = max(d_min, float(d_max_minutes := delay_max_minutes))
        safe_duration = clamp_target_duration(target_duration_seconds)
        mode: Literal["auto", "zip_only"] = "zip_only" if publish_mode == "zip_only" else "auto"
        tt_mode: Literal["DIRECT_POST", "MEDIA_UPLOAD"] = (
            "MEDIA_UPLOAD" if str(tiktok_post_mode).upper() == "MEDIA_UPLOAD" else "DIRECT_POST"
        )

        created_jobs: list[PublishJob] = []
        now_dt = datetime.now(timezone.utc)
        cumulative_delay = 0.0

        for idx, prod in enumerate(products):
            job_id = f"vid_{uuid.uuid4().hex[:10]}"
            delay_val = 0.0 if idx == 0 else round(random.uniform(d_min, d_max), 2)
            cumulative_delay += delay_val
            sched_dt = now_dt + timedelta(minutes=cumulative_delay)

            job = PublishJob(
                job_id=job_id,
                product_info=dict(prod),
                sub_id=sub_id.strip(),
                voice=voice,
                platforms=list(selected_platforms),
                schedule_time=sched_dt.isoformat() if mode == "auto" else None,
                delay_minutes=delay_val,
                delay_min_minutes=d_min,
                delay_max_minutes=d_max,
                status="queued",
                platform_results={
                    p: PlatformPublishResult(platform=p) for p in selected_platforms
                },
                manual_confirm=bool(manual_confirm),
                publish_mode=mode,
                tiktok_post_mode=tt_mode,
                target_duration_seconds=safe_duration,
                include_bgm=bool(include_bgm),
                prefer_review_videos=bool(prefer_review_videos),
                content_angle=str(content_angle or "auto_rotate"),
                user_clip_ids=[c for c in (user_clip_ids or []) if re.fullmatch(r"uclip_[a-zA-Z0-9_-]{6,32}", str(c))],
                created_at=_now_iso(),
                updated_at=_now_iso(),
            )
            self._jobs[job_id] = job
            self._job_order.append(job_id)
            if tiktok_access_token and tiktok_access_token.strip():
                self._tiktok_tokens[job_id] = tiktok_access_token.strip()
            created_jobs.append(job)

        # Spawn background generation pipeline
        asyncio.create_task(
            self._run_batch_generation(
                job_ids=[j.job_id for j in created_jobs],
                session_id=session_id,
                sibling_products=list(sibling_products or []),
                auto_start_publish=auto_start_publish and mode == "auto",
            )
        )

        return [j.model_dump() for j in created_jobs]

    async def _run_batch_generation(
        self,
        *,
        job_ids: list[str],
        session_id: str,
        sibling_products: list[dict[str, Any]] | None = None,
        auto_start_publish: bool,
    ) -> None:
        for batch_idx, jid in enumerate(job_ids):
            job = self._jobs.get(jid)
            if job is None:
                continue
            async with self._render_semaphore:
                job.status = "generating"
                job.error_message = ""
                job.updated_at = _now_iso()
                try:
                    aff_link = await _resolve_affiliate_link(
                        job.product_info,
                        job.sub_id,
                        session_id,
                    )
                    tmp_dir = ensure_video_tmp_dir()
                    resolved_user_clips = [
                        str((tmp_dir / f"{cid}.mp4").resolve())
                        for cid in (job.user_clip_ids or [])
                        if (tmp_dir / f"{cid}.mp4").exists()
                    ]
                    rendered = await generate_affiliate_video(
                        job_id=job.job_id,
                        product=job.product_info,
                        affiliate_link=aff_link,
                        voice=job.voice,
                        target_duration_seconds=job.target_duration_seconds,
                        include_bgm=job.include_bgm,
                        prefer_review_videos=job.prefer_review_videos,
                        content_angle=job.content_angle,
                        rotation_index=batch_idx,
                        platforms=job.platforms,
                        sibling_products=sibling_products,
                        user_clip_paths=resolved_user_clips,
                        session_id=session_id,
                    )
                    job.video_path = rendered["video_path"]
                    job.video_url = rendered["video_url"]
                    job.voiceover_script = rendered["voiceover_script"]
                    job.caption = rendered["caption"]
                    job.pinned_comment = rendered["pinned_comment"]
                    job.affiliate_link = rendered["affiliate_link"]
                    job.duration_seconds = float(rendered.get("duration_seconds") or 0.0)
                    job.scene_count = int(rendered.get("scene_count") or 0)
                    job.real_video_scenes = int(rendered.get("real_video_scenes") or 0)
                    job.shops_scanned = int(rendered.get("shops_scanned") or 1)
                    job.content_angle = str(rendered.get("content_angle") or job.content_angle)
                    job.gallery_count = int(rendered.get("gallery_count") or 0)
                    job.file_size_bytes = int(rendered.get("file_size_bytes") or 0)
                    job.status = "ready"
                    job.updated_at = _now_iso()
                except Exception as exc:
                    logger.exception("Video generation failed for %s: %s", jid, exc)
                    job.status = "failed"
                    job.error_message = f"Lỗi dựng video: {exc}"
                    job.updated_at = _now_iso()

        if auto_start_publish:
            await self.start_batch_publish(job_ids=job_ids)

    async def publish_single_job(self, job_id: str) -> dict[str, Any]:
        """Publish a single ready job across all its target platforms."""
        job = self._jobs.get(job_id)
        if job is None:
            raise KeyError(f"Không tìm thấy tác vụ {job_id}")
        if not job.video_path or not Path(job.video_path).exists():
            raise RuntimeError("File video chưa sẵn sàng hoặc đã bị dọn dẹp sau 2 giờ.")

        job.status = "processing"
        job.error_message = ""
        job.updated_at = _now_iso()

        errors: list[str] = []
        published_urls: list[str] = []
        tiktok_token = (self._tiktok_tokens.get(job_id) or settings.TIKTOK_ACCESS_TOKEN or "").strip()

        for platform in job.platforms:
            res_entry = job.platform_results.setdefault(
                platform, PlatformPublishResult(platform=platform)
            )
            res_entry.status = "processing"
            res_entry.error_message = ""
            job.updated_at = _now_iso()

            try:
                if platform == "tiktok" and tiktok_token:
                    res_entry.method = "tiktok_api_v2"
                    api_res = await self._tiktok_client.publish_video(
                        access_token=tiktok_token,
                        video_path=Path(job.video_path),
                        caption=job.caption,
                        mode=job.tiktok_post_mode or settings.TIKTOK_POST_MODE,
                    )
                    res_entry.status = "published"
                    res_entry.post_url = str(api_res.get("post_url") or "")
                    if res_entry.post_url:
                        published_urls.append(res_entry.post_url)
                else:
                    res_entry.method = "extension_bridge"
                    bridge_res = await extension_bridge.request_publish(
                        job_id=job.job_id,
                        platform=platform,
                        video_url=job.video_url,
                        caption=job.caption,
                        pinned_comment=job.pinned_comment,
                        affiliate_link=job.affiliate_link,
                        product_info=job.product_info,
                        manual_confirm=job.manual_confirm,
                    )
                    res_entry.status = str(bridge_res.get("status") or "published")
                    res_entry.post_url = str(bridge_res.get("post_url") or "")
                    if res_entry.post_url:
                        published_urls.append(res_entry.post_url)
            except Exception as exc:
                res_entry.status = "failed"
                res_entry.error_message = str(exc)
                errors.append(f"{platform}: {exc}")

            job.updated_at = _now_iso()

        if errors and len(errors) == len(job.platforms):
            job.status = "failed"
            job.error_message = " | ".join(errors)
        else:
            job.status = "published"
            job.post_url = published_urls[0] if published_urls else ""
            if errors:
                job.error_message = "Một số kênh lỗi: " + " | ".join(errors)

        job.updated_at = _now_iso()
        return job.model_dump()

    async def start_batch_publish(
        self,
        *,
        job_ids: list[str] | None = None,
        delay_min_minutes: float | None = None,
        delay_max_minutes: float | None = None,
    ) -> dict[str, Any]:
        """Schedule and run publishing sequentially with randomized safe delays between videos."""
        if job_ids:
            targets = [
                self._jobs[jid]
                for jid in job_ids
                if jid in self._jobs and self._jobs[jid].status in ("ready", "failed")
            ]
        else:
            targets = [
                self._jobs[jid]
                for jid in self._job_order
                if jid in self._jobs and self._jobs[jid].status == "ready"
            ]

        if not targets:
            return {"started": 0, "message": "Không có video nào ở trạng thái sẵn sàng để đăng."}

        now_dt = datetime.now(timezone.utc)
        cumulative_delay = 0.0
        target_ids: list[str] = []
        for idx, job in enumerate(targets):
            d_min = delay_min_minutes if delay_min_minutes is not None else job.delay_min_minutes
            d_max = delay_max_minutes if delay_max_minutes is not None else job.delay_max_minutes
            d_min = max(0.0, float(d_min))
            d_max = max(d_min, float(d_max))
            delay_val = 0.0 if idx == 0 else round(random.uniform(d_min, d_max), 2)
            cumulative_delay += delay_val
            job.delay_minutes = delay_val
            job.delay_min_minutes = d_min
            job.delay_max_minutes = d_max
            job.schedule_time = (now_dt + timedelta(minutes=cumulative_delay)).isoformat()
            job.updated_at = _now_iso()
            target_ids.append(job.job_id)

        asyncio.create_task(self._run_publish_queue(target_ids))
        return {
            "started": len(target_ids),
            "job_ids": target_ids,
            "message": f"Đã đưa {len(target_ids)} video vào hàng đợi đăng tự động với giãn cách an toàn.",
        }

    async def _run_publish_queue(self, job_ids: list[str]) -> None:
        async with self._publish_lock:
            for idx, jid in enumerate(job_ids):
                job = self._jobs.get(jid)
                if job is None or job.status not in ("ready", "failed"):
                    continue

                if idx > 0 and job.delay_minutes > 0:
                    wait_seconds = max(1.0, job.delay_minutes * 60.0)
                    logger.info(
                        "Safe anti-ban delay: waiting %.1fs before publishing %s",
                        wait_seconds,
                        jid,
                    )
                    await asyncio.sleep(wait_seconds)

                # Re-check existence after sleep
                if jid not in self._jobs:
                    continue
                try:
                    await self.publish_single_job(jid)
                except Exception as exc:
                    logger.exception("Error publishing job %s: %s", jid, exc)
                    if jid in self._jobs:
                        self._jobs[jid].status = "failed"
                        self._jobs[jid].error_message = str(exc)
                        self._jobs[jid].updated_at = _now_iso()


auto_publisher = AutoPublisherService()
