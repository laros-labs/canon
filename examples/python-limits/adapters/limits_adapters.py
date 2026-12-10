from __future__ import annotations

import math
import os
from unittest.mock import patch

from limits import RateLimitItemPerSecond
from limits.aio.storage import MemoryStorage as AsyncMemoryStorage
from limits.aio.strategies import FixedWindowRateLimiter as AsyncFixedWindowRateLimiter
from limits.storage import MemoryStorage, storage_from_string
from limits.strategies import (
    FixedWindowRateLimiter,
    MovingWindowRateLimiter,
    SlidingWindowCounterRateLimiter,
)


class _ClockMemoryAdapterBase:
    """Base SpecAdapter wrapping an upstream `limits` strategy with a deterministic clock."""

    LIMIT: int = 5
    STRATEGY_CLS = FixedWindowRateLimiter
    ASYNC_MODE: bool = False

    def _init_driver(self):
        uri = os.environ.get("CANON_LIMITS_STORAGE_URI", "").strip()
        storage = AsyncMemoryStorage() if self.ASYNC_MODE else (storage_from_string(uri) if uri else MemoryStorage())
        # Cancel background 10ms expiry timer so driver lifetime doesn't race wall clock.
        if getattr(storage, "timer", None) is not None:
            storage.timer.cancel()
        clock = [1000.0]
        limiter = self.STRATEGY_CLS(storage)
        item = RateLimitItemPerSecond(self.LIMIT, 1)
        return {
            "storage": storage,
            "limiter": limiter,
            "item": item,
            "clock": clock,
            "now_ms": 1000000,
        }

    def init(self, _atoms, _handles):
        return self._init_driver()

    def teardown(self, drv):
        timer = getattr(drv["storage"], "timer", None)
        if timer is not None:
            timer.cancel()

    def _run_at_clock(self, drv, fn):
        clock_val = drv["clock"][0]
        with (
            patch("time.time", return_value=clock_val),
            patch("limits.strategies.time.time", return_value=clock_val),
            patch("limits.storage.memory.time.time", return_value=clock_val),
            patch("limits.aio.strategies.time.time", return_value=clock_val),
            patch("limits.aio.storage.memory.time.time", return_value=clock_val),
        ):
            return fn()

    async def _run_at_clock_async(self, drv, fn):
        clock_val = drv["clock"][0]
        with (
            patch("time.time", return_value=clock_val),
            patch("limits.strategies.time.time", return_value=clock_val),
            patch("limits.storage.memory.time.time", return_value=clock_val),
            patch("limits.aio.strategies.time.time", return_value=clock_val),
            patch("limits.aio.storage.memory.time.time", return_value=clock_val),
        ):
            return await fn()


class FixedWindowMemoryAdapter(_ClockMemoryAdapterBase):
    LIMIT = 5
    STRATEGY_CLS = FixedWindowRateLimiter

    def init(self, atoms, handles):
        drv = super().init(atoms, handles)
        drv["now_ms"] = 0
        drv["clock"][0] = 1000.0
        return drv

    def step(self, drv, call, _handles):
        act = call["action"]
        args = call["args"]
        limiter: FixedWindowRateLimiter = drv["limiter"]
        item = drv["item"]

        if act == "hit":
            res = self._run_at_clock(drv, lambda: limiter.hit(item, "client-1", cost=args["cost"]))
            return {"action": "hit", "result": bool(res)}
        if act == "check_test":
            res = self._run_at_clock(drv, lambda: limiter.test(item, "client-1", cost=args["cost"]))
            return {"action": "check_test", "result": bool(res)}
        if act == "stats":
            ws = self._run_at_clock(drv, lambda: limiter.get_window_stats(item, "client-1"))
            return {
                "action": "stats",
                "result": {
                    "remaining": int(ws.remaining),
                    "reset_in_ms": int(round((ws.reset_time - drv["clock"][0]) * 1000)),
                },
            }
        if act == "advance_clock":
            drv["now_ms"] += args["dt_ms"]
            drv["clock"][0] = 1000.0 + drv["now_ms"] / 1000.0
            return {"action": "advance_clock", "result": None}
        if act == "advance_1s":
            drv["now_ms"] += 1000
            drv["clock"][0] = 1000.0 + drv["now_ms"] / 1000.0
            return {"action": "advance_1s", "result": None}
        if act == "clear_limit":
            self._run_at_clock(drv, lambda: limiter.clear(item, "client-1"))
            return {"action": "clear_limit", "result": None}
        raise ValueError(f"Unknown action {act}")


class FixedWindowAsyncMemoryAdapter(_ClockMemoryAdapterBase):
    name = "async_memory"
    LIMIT = 5
    STRATEGY_CLS = AsyncFixedWindowRateLimiter
    ASYNC_MODE = True

    async def init(self, _atoms, _handles):
        drv = self._init_driver()
        drv["now_ms"] = 0
        drv["clock"][0] = 1000.0
        return drv

    async def step(self, drv, call, _handles):
        act = call["action"]
        args = call["args"]
        limiter: AsyncFixedWindowRateLimiter = drv["limiter"]
        item = drv["item"]

        if act == "hit":
            res = await self._run_at_clock_async(drv, lambda: limiter.hit(item, "client-1", cost=args["cost"]))
            return {"action": "hit", "result": bool(res)}
        if act == "check_test":
            res = await self._run_at_clock_async(drv, lambda: limiter.test(item, "client-1", cost=args["cost"]))
            return {"action": "check_test", "result": bool(res)}
        if act == "stats":
            ws = await self._run_at_clock_async(drv, lambda: limiter.get_window_stats(item, "client-1"))
            return {
                "action": "stats",
                "result": {
                    "remaining": int(ws.remaining),
                    "reset_in_ms": int(round((ws.reset_time - drv["clock"][0]) * 1000)),
                },
            }
        if act == "advance_clock":
            drv["now_ms"] += args["dt_ms"]
            drv["clock"][0] = 1000.0 + drv["now_ms"] / 1000.0
            return {"action": "advance_clock", "result": None}
        if act == "advance_1s":
            drv["now_ms"] += 1000
            drv["clock"][0] = 1000.0 + drv["now_ms"] / 1000.0
            return {"action": "advance_1s", "result": None}
        if act == "clear_limit":
            await self._run_at_clock_async(drv, lambda: limiter.clear(item, "client-1"))
            return {"action": "clear_limit", "result": None}
        raise ValueError(f"Unknown action {act}")

    async def teardown(self, drv):
        super().teardown(drv)


class MovingWindowMemoryAdapter(_ClockMemoryAdapterBase):
    LIMIT = 4
    STRATEGY_CLS = MovingWindowRateLimiter

    def init(self, atoms, handles):
        drv = super().init(atoms, handles)
        drv["now_ms"] = 0
        drv["clock"][0] = 1000.0
        return drv

    def step(self, drv, call, _handles):
        act = call["action"]
        args = call["args"]
        limiter: MovingWindowRateLimiter = drv["limiter"]
        item = drv["item"]

        if act == "hit":
            res = self._run_at_clock(drv, lambda: limiter.hit(item, "client-1", cost=args["cost"]))
            return {"action": "hit", "result": bool(res)}
        if act == "check_test":
            res = self._run_at_clock(drv, lambda: limiter.test(item, "client-1", cost=args["cost"]))
            return {"action": "check_test", "result": bool(res)}
        if act == "stats":
            ws = self._run_at_clock(drv, lambda: limiter.get_window_stats(item, "client-1"))
            return {
                "action": "stats",
                "result": {
                    "remaining": int(ws.remaining),
                    "reset_in_ms": int(round((ws.reset_time - drv["clock"][0]) * 1000)),
                },
            }
        if act == "advance_clock":
            drv["now_ms"] += args["dt_ms"]
            drv["clock"][0] = 1000.0 + drv["now_ms"] / 1000.0
            return {"action": "advance_clock", "result": None}
        if act == "clear_limit":
            self._run_at_clock(drv, lambda: limiter.clear(item, "client-1"))
            return {"action": "clear_limit", "result": None}
        raise ValueError(f"Unknown action {act}")


class SlidingWindowMemoryAdapter(_ClockMemoryAdapterBase):
    LIMIT = 5
    STRATEGY_CLS = SlidingWindowCounterRateLimiter

    def init(self, atoms, handles):
        drv = super().init(atoms, handles)
        drv["now_ms"] = 1000
        drv["clock"][0] = 1001.0
        return drv

    def step(self, drv, call, _handles):
        act = call["action"]
        args = call["args"]
        limiter: SlidingWindowCounterRateLimiter = drv["limiter"]
        item = drv["item"]

        if act == "hit":
            res = self._run_at_clock(drv, lambda: limiter.hit(item, "client-1", cost=args["cost"]))
            return {"action": "hit", "result": bool(res)}
        if act == "check_test":
            res = self._run_at_clock(drv, lambda: limiter.test(item, "client-1", cost=args["cost"]))
            return {"action": "check_test", "result": bool(res)}
        if act == "stats":
            ws = self._run_at_clock(drv, lambda: limiter.get_window_stats(item, "client-1"))
            return {
                "action": "stats",
                "result": {
                    "remaining": int(ws.remaining),
                    "reset_in_ms": int(round((ws.reset_time - drv["clock"][0]) * 1000)),
                },
            }
        if act == "advance_clock":
            drv["now_ms"] += args["dt_ms"]
            drv["clock"][0] = 1000.0 + drv["now_ms"] / 1000.0
            return {"action": "advance_clock", "result": None}
        if act == "jump_to_bucket_start":
            next_b = (drv["now_ms"] // 1000) + 1
            drv["now_ms"] = next_b * 1000
            drv["clock"][0] = 1000.0 + drv["now_ms"] / 1000.0
            return {"action": "jump_to_bucket_start", "result": None}
        if act == "clear_limit":
            self._run_at_clock(drv, lambda: limiter.clear(item, "client-1"))
            return {"action": "clear_limit", "result": None}
        raise ValueError(f"Unknown action {act}")
