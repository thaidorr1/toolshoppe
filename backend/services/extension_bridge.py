"""Multi-user isolated async task queue bridge between FastAPI backend and Chrome Extension (Manifest V3)."""

from __future__ import annotations

import asyncio
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

HEARTBEAT_TTL_SECONDS = 15.0
POLL_TIMEOUT_SECONDS = 10.0
TASK_TIMEOUT_SECONDS = 30.0
SHORTLINK_TIMEOUT_SECONDS = 45.0
DEFAULT_BRIDGE_TOKEN = "default"


def sanitize_bridge_token(raw_token: str | None) -> str:
    """Normalize a user Session Token (X-Bridge-Token); falls back to 'default' when empty."""
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "", str(raw_token or "").strip())[:64]
    return cleaned or DEFAULT_BRIDGE_TOKEN


class ExtensionBridgeOfflineError(RuntimeError):
    """Raised when the caller's Chrome Extension bridge session has not pinged recently."""


@dataclass
class _ChannelState:
    last_heartbeat: float | None = None
    queue: asyncio.Queue[dict[str, Any]] | None = None
    queue_loop: asyncio.AbstractEventLoop | None = None
    pending: dict[str, asyncio.Future[Any]] = field(default_factory=dict)

    def get_queue(self) -> asyncio.Queue[dict[str, Any]]:
        loop = asyncio.get_running_loop()
        if self.queue is None or self.queue_loop is not loop:
            self.queue = asyncio.Queue()
            self.queue_loop = loop
        return self.queue


class ExtensionBridge:
    """Per-session isolated long-polling queue pairing FastAPI requests with each user's Chrome Extension."""

    def __init__(self) -> None:
        self._channels: dict[str, _ChannelState] = {}

    def _get_channel(self, token: str | None = None) -> tuple[str, _ChannelState]:
        key = sanitize_bridge_token(token)
        ch = self._channels.get(key)
        if ch is None:
            ch = _ChannelState()
            self._channels[key] = ch
        return key, ch

    def touch_heartbeat(self, token: str | None = None) -> None:
        _, ch = self._get_channel(token)
        ch.last_heartbeat = time.monotonic()

    def is_connected(self, token: str | None = None) -> bool:
        key = sanitize_bridge_token(token)
        ch = self._channels.get(key)
        if ch is None or ch.last_heartbeat is None:
            return False
        return (time.monotonic() - ch.last_heartbeat) <= HEARTBEAT_TTL_SECONDS

    def get_status(self, token: str | None = None) -> dict[str, Any]:
        key = sanitize_bridge_token(token)
        ch = self._channels.get(key)
        if ch is None or ch.last_heartbeat is None:
            return {
                "connected": False,
                "last_seen_seconds": None,
                "token": key,
            }
        elapsed = round(max(0.0, time.monotonic() - ch.last_heartbeat), 1)
        return {
            "connected": elapsed <= HEARTBEAT_TTL_SECONDS,
            "last_seen_seconds": elapsed,
            "token": key,
        }

    async def poll_next_task(
        self,
        token: str | None = None,
        timeout: float = POLL_TIMEOUT_SECONDS,
    ) -> dict[str, Any] | None:
        """Long-poll for the next queued task belonging strictly to `token`."""
        _, ch = self._get_channel(token)
        ch.last_heartbeat = time.monotonic()
        queue = ch.get_queue()
        try:
            task = await asyncio.wait_for(queue.get(), timeout=timeout)
            ch.last_heartbeat = time.monotonic()
            return task
        except asyncio.TimeoutError:
            ch.last_heartbeat = time.monotonic()
            return None

    def submit_result(
        self,
        task_id: str,
        results: Any = None,
        error: str | None = None,
        token: str | None = None,
    ) -> bool:
        """Resolve the waiting Future for `task_id` inside the matching user's channel."""
        _, ch = self._get_channel(token)
        ch.last_heartbeat = time.monotonic()
        fut = ch.pending.pop(task_id, None)
        if fut is None:
            # Backward-compatible fallback: check other channels only if task_id was created there
            for other in self._channels.values():
                if task_id in other.pending:
                    fut = other.pending.pop(task_id, None)
                    break
        if fut is None or fut.done():
            return False
        if error:
            fut.set_exception(RuntimeError(str(error)))
        else:
            fut.set_result(results)
        return True

    async def request_search(
        self,
        keywords: list[str],
        limit: int = 20,
        timeout: float = TASK_TIMEOUT_SECONDS,
        token: str | None = None,
    ) -> Any:
        """Enqueue a keyword search for this user's Chrome Extension and await its JSON response."""
        key, ch = self._get_channel(token)
        if not self.is_connected(key):
            raise ExtensionBridgeOfflineError(
                f"Chưa kết nối Chrome Extension cho mã phiên '{key}'. "
                "Vui lòng dán Mã phiên riêng vào popup chữ S trên Chrome và mở 1 tab "
                "https://affiliate.shopee.vn/offer/product_offer đã đăng nhập."
            )

        loop = asyncio.get_running_loop()
        queue = ch.get_queue()
        task_id = uuid.uuid4().hex
        fut: asyncio.Future[Any] = loop.create_future()
        ch.pending[task_id] = fut

        await queue.put(
            {
                "task_id": task_id,
                "command": "search",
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
            ch.pending.pop(task_id, None)

    async def request_shortlinks(
        self,
        urls: list[str],
        sub_id: str = "",
        timeout: float = SHORTLINK_TIMEOUT_SECONDS,
        token: str | None = None,
    ) -> list[str]:
        """Enqueue a batch short-link conversion task for this user's Chrome Extension."""
        key, ch = self._get_channel(token)
        if not self.is_connected(key):
            raise ExtensionBridgeOfflineError(
                f"Chưa kết nối Chrome Extension cho mã phiên '{key}' để tạo link rút gọn s.shopee.vn."
            )

        loop = asyncio.get_running_loop()
        queue = ch.get_queue()
        task_id = uuid.uuid4().hex
        fut: asyncio.Future[Any] = loop.create_future()
        ch.pending[task_id] = fut

        await queue.put(
            {
                "task_id": task_id,
                "command": "generate_shortlinks",
                "urls": list(urls),
                "sub_id": str(sub_id or "").strip(),
            }
        )

        try:
            res = await asyncio.wait_for(fut, timeout=timeout)
            return list(res) if isinstance(res, list) else []
        except asyncio.TimeoutError as exc:
            raise TimeoutError(
                "Chrome Extension cầu nối không phản hồi tạo link rút gọn sau 45 giây."
            ) from exc
        finally:
            ch.pending.pop(task_id, None)


extension_bridge = ExtensionBridge()
