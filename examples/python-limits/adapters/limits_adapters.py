import contextlib
import os
import unittest.mock
from limits import RateLimitItemPerSecond
from limits.aio.storage import MemoryStorage as AsyncMemoryStorage
from limits.aio.strategies import FixedWindowRateLimiter as AsyncFixedWindowRateLimiter
from limits.storage import MemoryStorage, storage_from_string
from limits.strategies import (
    FixedWindowRateLimiter,
    MovingWindowRateLimiter,
    SlidingWindowCounterRateLimiter,
)

BASE_EPOCH = 1000.0
KEY = "canon-user"


def _make_storage():
    uri = os.environ.get("CANON_LIMITS_STORAGE_URI", "").strip()
    st = storage_from_string(uri) if uri else MemoryStorage()
    timer = getattr(st, "timer", None)
    if timer is not None:
        timer.cancel()
    return st


class _LimitsDriver:
    def __init__(self, strategy_cls, limit_amt: int, async_mode: bool = False):
        self.now_ms = 0
        self.async_mode = async_mode
        self.storage = AsyncMemoryStorage() if async_mode else _make_storage()
        self.limiter = strategy_cls(self.storage)
        self.limit = RateLimitItemPerSecond(limit_amt)
        self.stack = contextlib.ExitStack()
        self.stack.enter_context(unittest.mock.patch("limits.strategies.time.time", self.now_sec))
        self.stack.enter_context(unittest.mock.patch("limits.storage.memory.time.time", self.now_sec))
        self.stack.enter_context(unittest.mock.patch("limits.aio.strategies.time.time", self.now_sec))
        self.stack.enter_context(unittest.mock.patch("limits.aio.storage.memory.time.time", self.now_sec))

    def now_sec(self) -> float:
        return BASE_EPOCH + (self.now_ms / 1000.0)

    def close(self) -> None:
        timer = getattr(self.storage, "timer", None)
        if timer is not None:
            timer.cancel()
        self.stack.close()


class FixedWindowMemoryAdapter:
    name = "memory"

    def init(self, _atoms, _handles):
        return _LimitsDriver(FixedWindowRateLimiter, 5)

    def step(self, drv: _LimitsDriver, call, _handles):
        act, args = call["action"], call["args"]
        if act == "hit":
            res = drv.limiter.hit(drv.limit, KEY, cost=args["cost"])
            return {"action": "hit", "result": res}
        if act == "check_test":
            res = drv.limiter.test(drv.limit, KEY, cost=args["cost"])
            return {"action": "check_test", "result": res}
        if act == "stats":
            ws = drv.limiter.get_window_stats(drv.limit, KEY)
            return {"action": "stats", "result": {"remaining": int(ws.remaining), "reset_in_nonneg": ws.reset_time >= drv.now_sec()}}
        if act == "clear_limit":
            drv.limiter.clear(drv.limit, KEY)
            return {"action": "clear_limit", "result": None}
        raise ValueError(f"Unknown action: {act}")

    def teardown(self, drv: _LimitsDriver) -> None:
        drv.close()


class FixedWindowAsyncMemoryAdapter:
    name = "async_memory"

    async def init(self, _atoms, _handles):
        return _LimitsDriver(AsyncFixedWindowRateLimiter, 5, async_mode=True)

    async def step(self, drv: _LimitsDriver, call, _handles):
        act, args = call["action"], call["args"]
        if act == "hit":
            res = await drv.limiter.hit(drv.limit, KEY, cost=args["cost"])
            return {"action": "hit", "result": res}
        if act == "check_test":
            res = await drv.limiter.test(drv.limit, KEY, cost=args["cost"])
            return {"action": "check_test", "result": res}
        if act == "stats":
            ws = await drv.limiter.get_window_stats(drv.limit, KEY)
            return {"action": "stats", "result": {"remaining": int(ws.remaining), "reset_in_nonneg": ws.reset_time >= drv.now_sec()}}
        if act == "clear_limit":
            await drv.limiter.clear(drv.limit, KEY)
            return {"action": "clear_limit", "result": None}
        raise ValueError(f"Unknown action: {act}")

    async def teardown(self, drv: _LimitsDriver) -> None:
        drv.close()


class MovingWindowMemoryAdapter:
    name = "memory"

    def init(self, _atoms, _handles):
        return _LimitsDriver(MovingWindowRateLimiter, 4)

    def step(self, drv: _LimitsDriver, call, _handles):
        act, args = call["action"], call["args"]
        if act == "hit":
            res = drv.limiter.hit(drv.limit, KEY, cost=args["cost"])
            return {"action": "hit", "result": res}
        if act == "check_test":
            res = drv.limiter.test(drv.limit, KEY, cost=args["cost"])
            return {"action": "check_test", "result": res}
        if act == "advance_1s":
            drv.now_ms += 1000
            return {"action": "advance_1s", "result": None}
        if act == "advance_clock":
            drv.now_ms += args["dt_ms"]
            return {"action": "advance_clock", "result": None}
        if act == "stats":
            ws = drv.limiter.get_window_stats(drv.limit, KEY)
            return {"action": "stats", "result": {"remaining": int(ws.remaining), "reset_in_nonneg": ws.reset_time >= drv.now_sec()}}
        if act == "clear_limit":
            drv.limiter.clear(drv.limit, KEY)
            return {"action": "clear_limit", "result": None}
        raise ValueError(f"Unknown action: {act}")

    def teardown(self, drv: _LimitsDriver) -> None:
        drv.close()


class SlidingWindowMemoryAdapter:
    name = "memory"

    def init(self, _atoms, _handles):
        return _LimitsDriver(SlidingWindowCounterRateLimiter, 5)

    def step(self, drv: _LimitsDriver, call, _handles):
        act, args = call["action"], call["args"]
        if act == "hit":
            res = drv.limiter.hit(drv.limit, KEY, cost=args["cost"])
            return {"action": "hit", "result": res}
        if act == "advance_clock":
            drv.now_ms += args["dt_ms"]
            return {"action": "advance_clock", "result": None}
        if act == "stats_invariant":
            ws = drv.limiter.get_window_stats(drv.limit, KEY)
            rem = int(ws.remaining)
            return {
                "action": "stats_invariant",
                "result": {
                    "reset_consistent": (rem > 0) or (ws.reset_time > drv.now_sec()),
                    "nonneg_remaining": rem >= 0,
                },
            }
        if act == "clear_limit":
            drv.limiter.clear(drv.limit, KEY)
            return {"action": "clear_limit", "result": None}
        raise ValueError(f"Unknown action: {act}")

    def teardown(self, drv: _LimitsDriver) -> None:
        drv.close()
