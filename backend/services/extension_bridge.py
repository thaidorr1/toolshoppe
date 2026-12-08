"""Async task queue bridge between FastAPI backend and the Chrome Extension (Manifest V3)."""

from __future__ import annotations

import asyncio
import time
import uuid
from typing import Any

HEARTBEAT_TTL_SECONDS = 15.0
POLL_TIMEOUT_SECONDS = 10.0
TASK_TIMEOUT_SECONDS = 30.0
PUBLISH_TIMEOUT_SECONDS = 240.0


class ExtensionBridgeOfflineError(RuntimeError):
    """Raised when the Chrome Extension bridge has not pinged recently."""


class ExtensionBridge:
    """In-memory long-polling queue pairing FastAPI search & video-publish requests with Chrome Extension."""

    def __init__(self) -> None:
        self.last_heartbeat: float | None = None
        self.last_publish_heartbeat: float | None = None
        self._queue: asyncio.Queue[dict[str, Any]] | None = None
        self._queue_loop: asyncio.AbstractEventLoop | None = None
        self._pending: dict[str, asyncio.Future[Any]] = {}

        self._publish_queue: asyncio.Queue[dict[str, Any]] | None = None
        self._publish_queue_loop: asyncio.AbstractEventLoop | None = None
        self._publish_pending: dict[str, asyncio.Future[Any]] = {}

    def _get_queue(self) -> asyncio.Queue[dict[str, Any]]:
        loop = asyncio.get_running_loop()
        if self._queue is None or self._queue_loop is not loop:
            self._queue = asyncio.Queue()
            self._queue_loop = loop
        return self._queue

    def _get_publish_queue(self) -> asyncio.Queue[dict[str, Any]]:
        loop = asyncio.get_running_loop()
        if self._publish_queue is None or self._publish_queue_loop is not loop:
            self._publish_queue = asyncio.Queue()
            self._publish_queue_loop = loop
        return self._publish_queue

    def touch_heartbeat(self) -> None:
        self.last_heartbeat = time.monotonic()

    def touch_publish_heartbeat(self) -> None:
        now = time.monotonic()
        self.last_publish_heartbeat = now
        self.last_heartbeat = now

    def is_connected(self) -> bool:
        if self.last_heartbeat is None:
            return False
        return (time.monotonic() - self.last_heartbeat) <= HEARTBEAT_TTL_SECONDS

    def is_publish_connected(self) -> bool:
        if self.last_publish_heartbeat is None:
            return False
        return (time.monotonic() - self.last_publish_heartbeat) <= HEARTBEAT_TTL_SECONDS

    def get_status(self) -> dict[str, Any]:
        if self.last_heartbeat is None:
            return {
                "connected": False,
                "publish_connected": False,
                "last_seen_seconds": None,
            }
        elapsed = round(max(0.0, time.monotonic() - self.last_heartbeat), 1)
        pub_connected = self.is_publish_connected()
        return {
            "connected": elapsed <= HEARTBEAT_TTL_SECONDS,
            "publish_connected": pub_connected,
            "last_seen_seconds": elapsed,
        }

    async def poll_next_task(self, timeout: float = POLL_TIMEOUT_SECONDS) -> dict[str, Any] | None:
        """Long-poll for the next queued search task (up to `timeout` seconds)."""
        self.touch_heartbeat()
        queue = self._get_queue()
        try:
            task = await asyncio.wait_for(queue.get(), timeout=timeout)
            self.touch_heartbeat()
            return task
        except asyncio.TimeoutError:
            self.touch_heartbeat()
            return None

    async def poll_next_publish_task(
        self, timeout: float = POLL_TIMEOUT_SECONDS
    ) -> dict[str, Any] | None:
        """Long-poll for the next queued video publish task (up to `timeout` seconds)."""
        self.touch_publish_heartbeat()
        queue = self._get_publish_queue()
        try:
            task = await asyncio.wait_for(queue.get(), timeout=timeout)
            self.touch_publish_heartbeat()
            return task
        except asyncio.TimeoutError:
            self.touch_publish_heartbeat()
            return None

    def submit_result(
        self,
        task_id: str,
        results: Any = None,
        error: str | None = None,
    ) -> bool:
        """Resolve the waiting Future for `task_id` with results or an error from the Extension."""
        self.touch_heartbeat()
        fut = self._pending.pop(task_id, None)
        if fut is None or fut.done():
            return False
        if error:
            fut.set_exception(RuntimeError(str(error)))
        else:
            fut.set_result(results)
        return True

    def submit_publish_result(
        self,
        task_id: str,
        *,
        status: str = "published",
        post_url: str | None = None,
        error: str | None = None,
        details: Any = None,
    ) -> bool:
        """Resolve the waiting publish Future for `task_id`."""
        self.touch_publish_heartbeat()
        fut = self._publish_pending.pop(task_id, None)
        if fut is None or fut.done():
            return False
        if error:
            fut.set_exception(RuntimeError(str(error)))
        else:
            fut.set_result(
                {
                    "status": status,
                    "post_url": post_url or "",
                    "details": details,
                }
            )
        return True

    async def request_publish(
        self,
        *,
        job_id: str,
        platform: str,
        video_url: str,
        caption: str,
        pinned_comment: str = "",
        affiliate_link: str = "",
        product_info: dict[str, Any] | None = None,
        manual_confirm: bool = False,
        timeout: float = PUBLISH_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        """Enqueue a video publish command for the Chrome Extension and await its result."""
        if not self.is_publish_connected() and not self.is_connected():
            raise ExtensionBridgeOfflineError(
                "Chưa kết nối Chrome Extension cầu nối (v1.2+). "
                "Vui lòng mở Chrome đã cài Extension và đảm bảo đã cấu hình Server URL + Secret."
            )

        loop = asyncio.get_running_loop()
        queue = self._get_publish_queue()
        task_id = uuid.uuid4().hex
        fut: asyncio.Future[Any] = loop.create_future()
        self._publish_pending[task_id] = fut

        await queue.put(
            {
                "task_id": task_id,
                "command": "publish_video",
                "job_id": job_id,
                "platform": platform,
                "video_url": video_url,
                "caption": caption,
                "pinned_comment": pinned_comment,
                "affiliate_link": affiliate_link,
                "product_info": product_info or {},
                "manual_confirm": bool(manual_confirm),
            }
        )

        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError as exc:
            raise TimeoutError(
                f"Chrome Extension không phản hồi đăng video lên {platform} sau {int(timeout)} giây."
            ) from exc
        finally:
            self._publish_pending.pop(task_id, None)

    async def request_search(
        self,
        keywords: list[str],
        limit: int = 20,
        timeout: float = TASK_TIMEOUT_SECONDS,
    ) -> Any:
        """Enqueue a keyword search for the Chrome Extension and await its JSON response."""
        if not self.is_connected():
            raise ExtensionBridgeOfflineError(
                "Chưa kết nối Chrome Extension cầu nối. Vui lòng mở 1 tab "
                "https://affiliate.shopee.vn/offer/product_offer trên trình duyệt Chrome đã cài Extension."
            )

        loop = asyncio.get_running_loop()
        queue = self._get_queue()
        task_id = uuid.uuid4().hex
        fut: asyncio.Future[Any] = loop.create_future()
        self._pending[task_id] = fut

        await queue.put(
            {
                "task_id": task_id,
                "keywords": list(keywords),
                "limit": int(limit),
            }
        )

        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError as exc:
            raise TimeoutError(
                "Chrome Extension cầu nối không phản hồi sau 30 giây. "
                "Hãy đảm bảo tab https://affiliate.shopee.vn/offer/product_offer đang mở và đã đăng nhập."
            ) from exc
        finally:
            self._pending.pop(task_id, None)


extension_bridge = ExtensionBridge()
