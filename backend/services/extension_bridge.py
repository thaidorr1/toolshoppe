"""Multi-user isolated async task queue bridge between FastAPI backend and Chrome Extension (Manifest V3)."""

from __future__ import annotations

import asyncio
from collections import deque
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

HEARTBEAT_TTL_SECONDS = 25.0
POLL_TIMEOUT_SECONDS = 12.0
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
    tasks: deque[dict[str, Any]] = field(default_factory=deque)
    notify_event: asyncio.Event | None = None
    event_loop: asyncio.AbstractEventLoop | None = None
    pending: dict[str, asyncio.Future[Any]] = field(default_factory=dict)

    def get_event(self) -> asyncio.Event:
        loop = asyncio.get_running_loop()
        if self.notify_event is None or self.event_loop is not loop:
            self.notify_event = asyncio.Event()
            self.event_loop = loop
            if self.tasks:
                self.notify_event.set()
        return self.notify_event

    def enqueue_task(self, task: dict[str, Any]) -> None:
        self.tasks.append(task)
        self.get_event().set()

    def pop_task_nowait(self) -> dict[str, Any] | None:
        if not self.tasks:
            return None
        task = self.tasks.popleft()
        ev = self.get_event()
        if not self.tasks:
            ev.clear()
        return task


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
        """Instant-wakeup long-poll using per-session asyncio.Event (< 50ms latency when a task arrives)."""
        _, ch = self._get_channel(token)
        ch.last_heartbeat = time.monotonic()

        immediate = ch.pop_task_nowait()
        if immediate is not None:
            return immediate

        wait_budget = max(0.5, min(25.0, float(timeout or POLL_TIMEOUT_SECONDS)))
        deadline = time.monotonic() + wait_budget

        while True:
            ev = ch.get_event()
            ev.clear()
            # Re-check after clear() to prevent any lost wakeup race
            ready = ch.pop_task_nowait()
            if ready is not None:
                ch.last_heartbeat = time.monotonic()
                return ready

            remaining = deadline - time.monotonic()
            if remaining <= 0:
                ch.last_heartbeat = time.monotonic()
                return None

            try:
                await asyncio.wait_for(ev.wait(), timeout=remaining)
            except asyncio.TimeoutError:
                ch.last_heartbeat = time.monotonic()
                return None

            ready = ch.pop_task_nowait()
            if ready is not None:
                ch.last_heartbeat = time.monotonic()
                return ready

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
        limit: int = 50,
        timeout: float = TASK_TIMEOUT_SECONDS,
        token: str | None = None,
    ) -> Any:
        """Enqueue a keyword search for this user's Chrome Extension and wake its long-poll immediately."""
        key, ch = self._get_channel(token)
        if not self.is_connected(key):
            raise ExtensionBridgeOfflineError(
                f"Chưa kết nối Chrome Extension cho mã phiên '{key}'. "
                "Vui lòng dán Mã phiên riêng vào popup chữ S trên Chrome và mở 1 tab "
                "https://affiliate.shopee.vn/offer/product_offer đã đăng nhập."
            )

        loop = asyncio.get_running_loop()
        task_id = uuid.uuid4().hex
        fut: asyncio.Future[Any] = loop.create_future()
        ch.pending[task_id] = fut

        ch.enqueue_task(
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
        """Enqueue a batch short-link conversion task and wake the Extension long-poll immediately."""
        key, ch = self._get_channel(token)
        if not self.is_connected(key):
            raise ExtensionBridgeOfflineError(
                f"Chưa kết nối Chrome Extension cho mã phiên '{key}' để tạo link rút gọn s.shopee.vn."
            )

        loop = asyncio.get_running_loop()
        task_id = uuid.uuid4().hex
        fut: asyncio.Future[Any] = loop.create_future()
        ch.pending[task_id] = fut

        ch.enqueue_task(
            {
                "task_id": task_id,
                "command": "generate_shortlinks",
                "urls": list(urls),
                "sub_id": str(sub_id or "").strip(),
            }
        )

        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError as exc:
            raise TimeoutError(
                "Chrome Extension cầu nối không phản hồi tạo link rút gọn sau 45 giây."
            ) from exc
        finally:
            ch.pending.pop(task_id, None)


extension_bridge = ExtensionBridge()
