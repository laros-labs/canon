# Reproducing the `limits` Bugs with Canon

This directory contains the complete runnable `.canon` specs, Python `SpecAdapter`s, and 4 regression witnesses for the [case study](../../docs/case-studies/python-limits.md), tested against `limits==5.8.0`.

## Quickstart

```sh
python3 -m pip install -r requirements.txt
canon check --config canon.toml
canon test --config canon.toml --area fixed_window
canon test --config canon.toml --area moving_window
canon test --config canon.toml --area sliding_window
canon test --config canon.toml --replay-witnesses witnesses
```

### Tested vs Source-Inferred Coverage
- **Executed directly in CI (`limits==5.8.0`)**: `MemoryStorage` (sync) across `FixedWindow`, `MovingWindow`, and `SlidingWindowCounter` in `canon.toml`, plus `limits.aio.storage.MemoryStorage` (async) via `FixedWindowAsyncMemoryAdapter` in `adapters/limits_adapters.py`.
- **Source inspection (`limits/strategies.py`, `limits/aio/strategies.py`)**: Bug 1 (`FixedWindowRateLimiter.hit(cost > 1)`) calls `self.storage.incr(..., amount=cost)` before validating capacity, affecting all sync/async storage backends; external backends can be run directly via `CANON_LIMITS_STORAGE_URI` (e.g. Redis).

```sh
CANON_LIMITS_STORAGE_URI="redis://localhost:6379" canon test --config canon.toml --area fixed_window --adapter memory
```
