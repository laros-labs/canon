# Python Rate Limits

Differential testing against [`alisaifee/limits`](https://github.com/alisaifee/limits) (`0492c4fb`) with `@laros/canon/targets/python` uncovered four distinct disagreements across `FixedWindow`, `MovingWindow`, and `SlidingWindowCounter`.

## How Canon tested it

Each strategy was modeled from its docstrings and `doc/source/strategies.rst` as an integer-millisecond `.canon` spec paired with a thin Python `SpecAdapter` wrapping untouched `limits` over a synthetic clock and invented quota inputs. Checking upstream's hand-written pytest suite also revealed *why* the cross-backend `FixedWindow` bug slipped through: `test_fixed_window_multiple_cost` stopped one assertion too early.

Here is the standalone excerpt of the fixed-window contract (quota `5` per `1000ms`, matching `examples/python-limits/specs/fixed_window.canon`):

```canon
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

### Actual `canon test` output (shrunk counterexamples)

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

## Bug 1: `FixedWindowRateLimiter.hit(cost > 1)` burns quota on rejected requests (all backends)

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

## Bug 2: `MovingWindowRateLimiter.get_window_stats()` returns `reset_time` in the past after expiry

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

## Bug 3: `MovingWindowRateLimiter` disagrees with itself at exact `reset_time`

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

## Bug 4: `SlidingWindowCounterRateLimiter.get_window_stats()` reports `reset_time == now` at bucket start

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

---

## Run the harness

You can run `npx @laros/canon check` directly on the standalone `fixed_window` snippet above and execute the four standalone Python scripts for Bugs 1 to 4 with only `limits` installed. To run the full three-strategy `canon test` suite from a Canon checkout containing the [Python limits harness](../../examples/python-limits/canon.toml), use Node.js 22 or later and Python 3.12 or later:

```bash
cd examples/python-limits
python3 -m venv .venv
.venv/bin/python -m pip install "limits @ git+https://github.com/alisaifee/limits.git@0492c4fb" hypothesis
npx @laros/canon test
```

The checked-in moving-window harness advances 1,100 ms to test past expiry. Set the increment in both the [moving-window spec](../../examples/python-limits/specs/moving_window.canon) and [its adapter](../../examples/python-limits/adapters/limits_adapters.py) to 1,000 ms to probe exact expiry.

See [Testing and Adapters](../TESTING_AND_ADAPTERS.md) for how Canon compares results and replays witnesses.
