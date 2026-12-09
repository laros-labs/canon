from __future__ import annotations

import math
from unittest.mock import patch

from limits import RateLimitItemPerSecond
from limits.storage import MemoryStorage
from limits.strategies import (
    FixedWindowRateLimiter,
    MovingWindowRateLimiter,
    SlidingWindowCounterRateLimiter,
)


class _ClockMemoryAdapterBase:
    """Base SpecAdapter wrapping an upstream `limits` strategy with a deterministic clock."""

    LIMIT: int = 5
    STRATEGY_CLS = FixedWindowRateLimiter

    def init(self, _atoms, _handles):
        storage = MemoryStorage()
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
        ):
            return fn()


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
                    "reset_in_nonneg": bool(ws.reset_time >= drv["clock"][0] - 1e-9),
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
                    "reset_in_nonneg": bool(ws.reset_time >= drv["clock"][0] - 1e-9),
                },
            }
        if act == "advance_clock":
            drv["now_ms"] += args["dt_ms"]
            drv["clock"][0] = 1000.0 + drv["now_ms"] / 1000.0
            return {"action": "advance_clock", "result": None}
        if act == "advance_1s":
            drv["now_ms"] += 1100
            drv["clock"][0] = 1000.0 + drv["now_ms"] / 1000.0
            return {"action": "advance_1s", "result": None}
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
        if act == "stats_invariant":
            ws = self._run_at_clock(drv, lambda: limiter.get_window_stats(item, "client-1"))
            now = drv["clock"][0]
            # If limit is exhausted (remaining == 0), reset_time MUST be strictly in the future
            # unless the limiter is buggy at a bucket boundary / zero-remaining computation.
            reset_ok = (ws.remaining > 0) or (ws.reset_time > now + 1e-9)
            return {
                "action": "stats_invariant",
                "result": {
                    "reset_consistent": bool(reset_ok),
                    "nonneg_remaining": bool(ws.remaining >= 0 and math.isfinite(ws.reset_time)),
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
