/**
 * Single canonical Python 3.12+ ISO-8601 duration and timestamp helper source.
 *
 * Shared by both pure `app` contracts (`runtime-v09.ts`, `app-codec.ts`) and
 * Pydantic v2 wire schemas (`pydantic-v09-helpers.ts`) with zero duplicate regexes or parsers.
 */

export const PY_ISO_DURATION_PATTERN =
  '^(-)?P(?:(\\d+)D)?(?:T(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)(?:\\.(\\d{1,3}))?S)?)?$';

export const PY_ISO_DUR_RX = JSON.stringify(PY_ISO_DURATION_PATTERN);

export const PY_SHARED_TEMPORAL_HELPER_PROVENANCE = 'src/targets/python/shared/temporal.ts';

export const PY_ISO_TIMESTAMP_PATTERN =
  '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)$';

export const PY_SHARED_TEMPORAL_HELPER_SRC = `import re as _canon_re
from datetime import datetime as _canon_dt, timedelta as _canon_td, timezone as _canon_tz

_CANON_ISO_DUR_RE = _canon_re.compile(r'${PY_ISO_DURATION_PATTERN}')
_CANON_ISO_TS_RE = _canon_re.compile(r'${PY_ISO_TIMESTAMP_PATTERN}')
_CANON_EPOCH_DT = _canon_dt(1970, 1, 1, tzinfo=_canon_tz.utc)

def _canon_parse_iso_dt(raw: Any) -> _canon_dt:
    if isinstance(raw, _canon_dt):
        if raw.tzinfo is None or raw.utcoffset() is None:
            raise ValueError('Timestamp must include explicit UTC or timezone offset (Z or ±HH:MM).')
        try:
            return raw.astimezone(_canon_tz.utc)
        except (OverflowError, OSError, ValueError) as exc:
            raise ValueError(f'Timestamp out of representable UTC range: {exc}') from exc
    if not isinstance(raw, str):
        raise ValueError(f'Expected ISO-8601 timestamp str, got {type(raw).__name__}.')
    if _CANON_ISO_TS_RE.fullmatch(raw) is None:
        raise ValueError(f'Invalid ISO-8601 timestamp: {raw!r} (expected YYYY-MM-DDTHH:MM:SS[.frac](Z|±HH:MM)).')
    s = raw[:-1] + '+00:00' if raw.endswith('Z') else raw
    try:
        parsed = _canon_dt.fromisoformat(s)
        if parsed.tzinfo is None or parsed.utcoffset() is None:
            raise ValueError('Timestamp must include explicit UTC or timezone offset (Z or ±HH:MM).')
        return parsed.astimezone(_canon_tz.utc)
    except (OverflowError, OSError, ValueError) as exc:
        raise ValueError(f'Invalid or out-of-range ISO-8601 timestamp {raw!r}: {exc}') from exc

def _canon_from_epoch_ms(ms: int) -> _canon_dt:
    try:
        sec, rem = divmod(int(ms), 1000)
        return _CANON_EPOCH_DT + _canon_td(seconds=sec, milliseconds=rem)
    except (OverflowError, OSError, ValueError) as exc:
        raise ValueError(f'Timestamp epoch ms out of representable range: {ms!r}') from exc

def _canon_format_iso_dt(val: _canon_dt | int) -> str:
    try:
        if isinstance(val, _canon_dt):
            utc = val.astimezone(_canon_tz.utc) if val.tzinfo is not None else val.replace(tzinfo=_canon_tz.utc)
        else:
            utc = _canon_from_epoch_ms(val)
        return utc.isoformat().replace('+00:00', 'Z')
    except (OverflowError, OSError, ValueError) as exc:
        raise ValueError(f'Timestamp out of representable UTC range: {exc}') from exc

def _canon_to_epoch_ms(val: _canon_dt | int) -> int:
    if isinstance(val, _canon_dt):
        try:
            utc = val.astimezone(_canon_tz.utc) if val.tzinfo is not None else val.replace(tzinfo=_canon_tz.utc)
        except (OverflowError, OSError, ValueError) as exc:
            raise ValueError(f'Timestamp out of representable UTC range: {exc}') from exc
        delta = utc - _CANON_EPOCH_DT
        return (delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000
    return int(val)

def _canon_parse_iso_duration_ms(raw: Any) -> int:
    if isinstance(raw, bool) or not isinstance(raw, str):
        raise ValueError(f'Expected ISO-8601 duration str, got {type(raw).__name__}.')
    m = _CANON_ISO_DUR_RE.fullmatch(raw)
    if m is None:
        raise ValueError(f'Invalid ISO duration: {raw!r}')
    sign, d, h, mn, sec, frac = m.groups()
    if d is None and h is None and mn is None and sec is None:
        raise ValueError(f'Invalid ISO duration: {raw!r}')
    if 'T' in raw and h is None and mn is None and sec is None:
        raise ValueError(f'Invalid ISO duration: {raw!r}')
    ms = int(d or '0') * 86400000 + int(h or '0') * 3600000 + int(mn or '0') * 60000 + int(sec or '0') * 1000
    if frac is not None:
        ms += int(frac.ljust(3, '0'))
    return -ms if sign == '-' else ms

def _canon_format_iso_duration_ms(ms: int) -> str:
    if isinstance(ms, bool) or not isinstance(ms, int):
        raise ValueError(f'Expected integer duration ms, got {type(ms).__name__}.')
    neg = ms < 0
    mag = -ms if neg else ms
    sec, rem = divmod(mag, 1000)
    body = f'PT{sec}S' if rem == 0 else f"PT{sec}.{f'{rem:03d}'.rstrip('0')}S"
    return f'-{body}' if neg else body

def _d_dur_iso_with(raw: Any, path: str, errs: list[Any], err_cls: type[Any]) -> str:
    try:
        _canon_parse_iso_duration_ms(raw)
        return raw
    except ValueError as _e:
        errs.append(err_cls(path, str(_e)))
        return 'PT0S'
`;
