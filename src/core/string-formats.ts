/**
 * Built-in String format validators and curated generator sample pools.
 *
 * Pure module: zero Node/Bun/TypeScript imports.
 */

import type { StringAlphabet } from './types-core.ts';

export type StringFormat = 'iana_timezone' | 'iso_date' | 'uuid' | 'email' | 'slug';

export const VALID_STRING_FORMATS: ReadonlySet<string> = new Set(['iana_timezone', 'iso_date', 'uuid', 'email', 'slug']);

export function isValidStringFormat(value: string): value is StringFormat {
  return VALID_STRING_FORMATS.has(value);
}

export const STRING_FORMAT_SAMPLES: Readonly<Record<StringFormat, readonly string[]>> = {
  iana_timezone: [
    'UTC',
    'America/New_York',
    'America/Los_Angeles',
    'America/Chicago',
    'Europe/London',
    'Europe/Madrid',
    'Europe/Berlin',
    'Asia/Tokyo',
    'Asia/Singapore',
    'Australia/Sydney',
  ],
  iso_date: ['2025-01-01', '2025-06-15', '2025-12-31', '2026-03-20'],
  uuid: [
    '00000000-0000-4000-8000-000000000000',
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    '550e8400-e29b-41d4-a716-446655440000',
  ],
  email: ['alice@example.com', 'bob@example.org', 'ops@laros.test', 'user+tag@sub.example.com'],
  slug: ['default', 'alpha', 'beta-1', 'my-item'],
};

const TZ_SHAPE_RE = /^[A-Za-z_][A-Za-z0-9_+\-/]*$/;
const ISO_DATE_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function matchesAlphabet(value: string, alphabet: StringAlphabet): boolean {
  switch (alphabet) {
    case 'digits':
      return /^[0-9]*$/.test(value);
    case 'hex':
      return /^[0-9a-fA-F]*$/.test(value);
    case 'ascii_printable':
      return /^[\x20-\x7e]*$/.test(value);
    case 'utf8':
      return true;
  }
}

export function matchesStringFormat(value: string, format: StringFormat): boolean {
  switch (format) {
    case 'iana_timezone': {
      if (!TZ_SHAPE_RE.test(value)) return false;
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }
    case 'iso_date': {
      const m = ISO_DATE_RE.exec(value);
      if (m === null) return false;
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      const dt = new Date(Date.UTC(y, mo - 1, d));
      return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
    }
    case 'uuid':
      return UUID_RE.test(value);
    case 'email':
      return EMAIL_RE.test(value);
    case 'slug':
      return SLUG_RE.test(value);
  }
}

const PATTERN_REGEX_CACHE = new Map<string, RegExp>();

/** Returns `true` when `pattern` compiles as a valid ECMA-262 unicode regex (`new RegExp(pattern, 'u')`). */
export function isValidEcma262Pattern(pattern: string): boolean {
  if (PATTERN_REGEX_CACHE.has(pattern)) return true;
  try {
    PATTERN_REGEX_CACHE.set(pattern, new RegExp(pattern, 'u'));
    return true;
  } catch {
    return false;
  }
}

/** Tests `value` against a custom ECMA-262 unicode regex `pattern` (cached). */
export function matchesPattern(value: string, pattern: string): boolean {
  let re = PATTERN_REGEX_CACHE.get(pattern);
  if (re === undefined) {
    re = new RegExp(pattern, 'u');
    PATTERN_REGEX_CACHE.set(pattern, re);
  }
  return re.test(value);
}

export interface StringRefinementLike {
  readonly min: number;
  readonly max: number;
  readonly alphabet?: StringAlphabet;
  readonly format?: StringFormat;
  readonly pattern?: string;
  readonly sample?: readonly string[];
}

export function resolveStringSamplePool(t: StringRefinementLike): readonly string[] | undefined {
  const basePool = t.sample !== undefined ? t.sample : t.format !== undefined ? STRING_FORMAT_SAMPLES[t.format] : undefined;
  if (basePool === undefined) return undefined;
  return basePool.filter(s => {
    const len = [...s].length;
    if (len < t.min || len > t.max) return false;
    if (t.alphabet !== undefined && !matchesAlphabet(s, t.alphabet)) return false;
    if (t.format !== undefined && !matchesStringFormat(s, t.format)) return false;
    if (t.pattern !== undefined && !matchesPattern(s, t.pattern)) return false;
    return true;
  });
}
