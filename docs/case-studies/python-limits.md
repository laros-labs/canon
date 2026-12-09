# Case Study: Finding 4 Bugs in Python's `limits` With a 60-Line Spec

**Canon**, by [Laros Systems](https://laros.systems) — differential testing [`alisaifee/limits`](https://github.com/alisaifee/limits) (`limits==5.8.0`, upstream commit `0492c4fb`, the rate-limiting library behind `Flask-Limiter` and `slowapi`) with `@laros/canon/targets/python`.

Writing short behavioural specs for its three strategies (`FixedWindow`, `MovingWindow`, `SlidingWindowCounter`) and running `canon test` against unmodified `limits==5.8.0` uncovered **4 distinct bugs**. In CI and the checked-in harness, all 4 findings are directly executed against sync `MemoryStorage` (`MovingWindow`, `SlidingWindowCounter`) and both sync and async `MemoryStorage` (`FixedWindow`); source inspection of `limits/strategies.py:156-163` and `limits/aio/strategies.py:159-166` shows the `FixedWindow.hit(cost > 1)` bug calls `storage.incr()` unconditionally across Redis, Memcached, and MongoDB as well (verifiable live by setting `CANON_LIMITS_STORAGE_URI`).

Checking upstream's hand-written pytest suite also revealed *why* the cross-backend `FixedWindow` bug slipped through: `test_fixed_window_multiple_cost` literally stopped one assertion too early.

---

## How Canon Tested It

> **Runnable reproduction (pinned to `limits==5.8.0`):** All three specs, sync/async Python `SpecAdapter`s, `requirements.txt`, and committed regression witnesses for Bugs 1–4 are checked into [`examples/python-limits/`](../../examples/python-limits) (`canon check --config examples/python-limits/canon.toml`, `canon test --config examples/python-limits/canon.toml --area fixed_window|moving_window|sliding_window`, and `canon test --config examples/python-limits/canon.toml --replay-witnesses examples/python-limits/witnesses`).

Each strategy was modeled from its docstrings and `doc/source/strategies.rst` as an integer-millisecond `.canon` spec paired with a thin Python `SpecAdapter` wrapping untouched `limits` over a deterministic clock.

Excerpt from `specs/fixed_window.canon` (limit `5` per `1000ms`):

```canon
-- specs/fixed_window.canon (adapted cleanly for standalone verification)
canon 0.8

area fixed_window

type Cost = Int where self >= 1 and self <= 7

record StatsCheck {
  remaining: Int
  reset_in_nonneg: Bool
}

state {
  now_ms: Int = 0
  used: Int = 0
  has_window: Bool = false
  window_end_ms: Int = 0
}

rule is_active() -> Bool
  because "A fixed window is active only before its end timestamp."
  = state.has_window and state.now_ms < state.window_end_ms

rule active_used() -> Int
  because "Used count resets to zero once the window expires."
  = if is_active() then state.used else 0

action hit(cost: Cost) -> Bool
  because "Deducts cost from fixed window only if remaining quota allows it."
{
  let cur = active_used()
  let allowed = cur + cost <= 5
  let active_now = is_active()
  state.has_window := if allowed and not active_now then true else state.has_window
  state.window_end_ms := if allowed and not active_now then state.now_ms + 1000 else state.window_end_ms
  state.used := if allowed then cur + cost else state.used
  return allowed
}

action check_test(cost: Cost) -> Bool
  because "Dry-run test must match whether hit(cost) would succeed without mutating state."
{
  return active_used() + cost <= 5
}

action stats() -> StatsCheck
  because "Remaining quota matches oracle usage and reset time is not in the past."
{
  return { remaining: max(0, 5 - active_used()), reset_in_nonneg: true }
}

action clear_limit()
  because "Clears active window usage."
{
  state.used := 0
  state.has_window := false
  state.window_end_ms := 0
}
```

### Actual `canon test` Output (Shrunk Counterexamples)

```text
specs/fixed_window.canon:4:3: error E506: Run 2 step 2: Adapter 'memory' outcome mismatch on 'check_test':
  expected {'action': 'check_test', 'result': True}, got {'action': 'check_test', 'result': False}.
  (witness=[{'action': 'hit', 'args': {'cost': 6}}, {'action': 'check_test', 'args': {'cost': 2}}])

specs/moving_window.canon:4:3: error E506: Run 0 step 10: Adapter 'memory' outcome mismatch on 'hit':
  expected {'action': 'hit', 'result': True}, got {'action': 'hit', 'result': False}.
  (witness=[{'action': 'hit', 'args': {'cost': 2}}, {'action': 'advance_1s', 'args': {}}, {'action': 'hit', 'args': {'cost': 4}}])

specs/moving_window.canon:4:3: error E506: Run 5 step 10: Adapter 'memory' outcome mismatch on 'stats':
  expected {'action': 'stats', 'result': {'remaining': 4, 'reset_in_nonneg': True}},
  got {'action': 'stats', 'result': {'remaining': 4, 'reset_in_nonneg': False}}.
  (witness=[{'action': 'hit', 'args': {'cost': 2}}, {'action': 'advance_clock', 'args': {'dt_ms': 1723}}, {'action': 'stats', 'args': {}}])

specs/sliding_window.canon:4:3: error E506: Run 3 step 4: Adapter 'memory' outcome mismatch on 'stats_invariant':
  expected {'action': 'stats_invariant', 'result': {'reset_consistent': True, 'nonneg_remaining': True}},
  got {'action': 'stats_invariant', 'result': {'reset_consistent': False, 'nonneg_remaining': True}}.
  (witness=[{'action': 'hit', 'args': {'cost': 5}}, {'action': 'stats_invariant', 'args': {}}])
```

Every trace was shrunk automatically from multi-step randomized fuzzing down to 2–3 calls.

---

## Bug 1: `FixedWindowRateLimiter.hit(cost > 1)` Burns Quota on Rejected Requests (All Backends)

In upstream `tests/test_strategy.py:56-64`:

```python
limit = RateLimitItemPerMinute(10, 2)
assert not limiter.hit(limit, "k1", cost=11)
assert limiter.hit(limit, "k2", cost=5)
assert limiter.get_window_stats(limit, "k2").remaining == 5
assert not limiter.test(limit, "k2", cost=6)
assert not limiter.hit(limit, "k2", cost=6)
```

Compare that with `MovingWindow` in the same file (`tests/test_strategy.py:304-307`), which asserted `assert limiter.hit(limit, "k2")` after a rejected `cost=2` hit when 1 unit remained. On `FixedWindow`, `test_fixed_window_multiple_cost` stopped one line early without checking `"k1"` or `"k2"` afterward.

**Root cause:** `limits/strategies.py:156-163` (`limits/aio/strategies.py:159-166`) calls `self.storage.incr(..., amount=cost)` unconditionally before checking `<= item.amount`, affecting **all** sync and async backends (Memory, Redis, Memcached, MongoDB).

```python
from limits import RateLimitItemPerMinute
from limits.storage import MemoryStorage
from limits.strategies import FixedWindowRateLimiter

limiter = FixedWindowRateLimiter(MemoryStorage())
limit = RateLimitItemPerMinute(5)

assert limiter.hit(limit, "user-1", cost=6) is False   # rejected (cost > limit)
assert limiter.test(limit, "user-1", cost=1) is False  # BUG: quota already burned
assert limiter.hit(limit, "user-1", cost=1) is False   # BUG: normal 1-cost request denied
assert limiter.get_window_stats(limit, "user-1").remaining == 0  # expected 5
```

---

## Bug 2: `MovingWindowRateLimiter.get_window_stats()` Returns `reset_time` in the Past After Expiry

In `limits/storage/memory.py:77-81`, `MemoryStorage` uses a one-shot `threading.Timer(0.01, self.__expire_events)`. Once a window expires during an idle read-only period, `self.events[key]` retains expired entries. When `get_moving_window` (`limits/storage/memory.py:182-186` and `limits/aio/storage/memory.py:196-200`) computes `oldest = bisect_left(...) == 0`, `return events[oldest - 1].atime, oldest` indexes `events[-1]`, adding `expiry` to an expired timestamp.

```python
import time
from limits import RateLimitItemPerSecond
from limits.storage import MemoryStorage
from limits.strategies import MovingWindowRateLimiter

limiter = MovingWindowRateLimiter(MemoryStorage())
limit = RateLimitItemPerSecond(2)

limiter.hit(limit, "user-2")
time.sleep(1.10)  # allow 10ms one-shot timer to finish, then exceed 1s window

now = time.time()
stats = limiter.get_window_stats(limit, "user-2")
assert stats.remaining == 2
assert stats.reset_time < now  # BUG: e.g. ~ -0.100s (reset_time in the past)
```

---

## Bug 3: `MovingWindowRateLimiter` Disagrees With Itself at Exact `reset_time` (`test() == True`, `hit() == False`)

`acquire_entry` (`limits/storage/memory.py:159`, `limits/aio/storage/memory.py:170`) checks `entry.atime >= timestamp - expiry` (`>=`), while `get_moving_window` (`memory.py:183`, `aio/storage/memory.py:197`) uses `bisect_left` against `-(timestamp - expiry)` (strict `>`). At `timestamp == reset_time`, `get_window_stats().remaining` and `limiter.test()` both report full quota available, while `limiter.hit()` returns `False`.

```python
import unittest.mock
from limits import RateLimitItemPerSecond
from limits.storage import MemoryStorage
from limits.strategies import MovingWindowRateLimiter

t = [1000.0]
storage = MemoryStorage()
storage.timer.cancel()
limiter = MovingWindowRateLimiter(storage)
limit = RateLimitItemPerSecond(4)

with (
    unittest.mock.patch("limits.strategies.time.time", lambda: t[0]),
    unittest.mock.patch("limits.storage.memory.time.time", lambda: t[0]),
):
    assert limiter.hit(limit, "u3", cost=4) is True
    t[0] = limiter.get_window_stats(limit, "u3").reset_time  # 1001.0
    assert limiter.get_window_stats(limit, "u3").remaining == 4  # full capacity reported
    assert limiter.test(limit, "u3", cost=4) is True              # dry-run reports OK
    assert limiter.hit(limit, "u3", cost=4) is False              # BUG: rejected!
```

---

## Bug 4: `SlidingWindowCounterRateLimiter.get_window_stats()` Reports `reset_time == now` at Bucket Start

In `_get_sliding_window_info` (`limits/storage/memory.py:242`), when `now % expiry == 0`, `current_ttl == 2 * expiry`. `SlidingWindowCounterRateLimiter.get_window_stats()` (`limits/strategies.py:298`, `limits/aio/strategies.py:317`) computes `current_reset_in = current_expires_in % expiry`, wrapping `(2 * expiry) % expiry` to `0.0` and reporting `WindowStats(reset_time=now, remaining=0)` even though requests remain blocked for the full window.

```python
import unittest.mock
from limits import RateLimitItemPerSecond
from limits.storage import MemoryStorage
from limits.strategies import SlidingWindowCounterRateLimiter

t = [1000.0]
storage = MemoryStorage()
storage.timer.cancel()
limiter = SlidingWindowCounterRateLimiter(storage)
limit = RateLimitItemPerSecond(5)

with (
    unittest.mock.patch("limits.strategies.time.time", lambda: t[0]),
    unittest.mock.patch("limits.storage.memory.time.time", lambda: t[0]),
):
    assert limiter.hit(limit, "u4", cost=5) is True
    ws = limiter.get_window_stats(limit, "u4")
    assert ws.remaining == 0
    assert ws.reset_time == 1000.0  # BUG: 0.000s until reset while depleted!
    assert limiter.hit(limit, "u4") is False
```
