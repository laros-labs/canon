# Python Rate Limits

A Canon spec and synthetic clock exposed four disagreements in Python's limits rate-limiting library.

## Test setup

The Python adapter ran the fixed window, moving window, and sliding window counter strategies from `limits` revision `0492c4fb`. The specs use invented keys, quota values, and millisecond clock inputs. The following excerpt shows the fixed-window contract for five requests per window.

```canon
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
```

The adapter runs each call against the library. Canon compares the result with the oracle and shrinks failing sequences to shorter witnesses. In the fixed-window run, a rejected `hit(cost: 6)` followed by `check_test(cost: 2)` produced `E506`. The oracle returned true for the second call, and the implementation returned false.

## Observed disagreements

| Strategy | Synthetic input | Expected and observed behavior |
| --- | --- | --- |
| Fixed window | Request cost 6 with quota 5, then try cost 2. | The rejection should preserve quota. The limiter increments usage before it checks the quota and denies the subsequent probe. The increment occurs in the shared strategy code. |
| Moving window | Make a request and advance the clock 1,100 ms past its start in a 1,000 ms window. | A fully replenished window should have a reset time at or after the current time. Stale entries can leave a reset time in the past. |
| Moving window | Fill a window and advance exactly 1,000 ms. | The dry-run and acquisition paths should agree at expiry. One path excludes the boundary entry while the other still counts it. |
| Sliding window counter | Fill quota at the start of a bucket. | An exhausted counter should report a future reset. The reset calculation wraps an exact multiple of the expiry to zero and reports the current time. |

## Reproduce the fixed-window finding

Install the tested library revision into a Python virtual environment.

```bash
python3 -m venv .venv
.venv/bin/python -m pip install "limits @ git+https://github.com/alisaifee/limits.git@0492c4fb"
```

Run this probe with the virtual environment's Python. It uses a fresh in-memory store and a synthetic key.

```python
from limits import RateLimitItemPerMinute
from limits.storage import MemoryStorage
from limits.strategies import FixedWindowRateLimiter

limiter = FixedWindowRateLimiter(MemoryStorage())
quota = RateLimitItemPerMinute(5)

assert limiter.hit(quota, "parcel-1", cost=6) is False
assert limiter.test(quota, "parcel-1", cost=2) is False
```

The second assertion confirms the observed result. The Canon spec expects the dry-run check to return true because the rejected request should leave the quota intact.

See [Testing and Adapters](../TESTING_AND_ADAPTERS.md) for how Canon compares results and replays witnesses.
