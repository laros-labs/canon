/**
 * Built-in String format validators and curated generator sample pools.
 *
 * Pure module: zero Node/Bun/TypeScript imports.
 */

import type { StringAlphabet } from './types-core.ts';

export type StringFormat = 'iana_timezone' | 'iso_date' | 'uuid' | 'email' | 'slug' | 'https_url';

export const VALID_STRING_FORMATS: ReadonlySet<string> = new Set([
  'iana_timezone',
  'iso_date',
  'uuid',
  'email',
  'slug',
  'https_url',
]);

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
  https_url: [
    'https://api.example.com/v1/chat/completions',
    'https://example.org:8443/messages',
    'https://[::1]:443/embeddings',
  ],
};

const TZ_SHAPE_RE = /^[A-Za-z_][A-Za-z0-9_+\-/]*$/;
const ISO_DATE_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const IPV6_GROUP_RE = /^[0-9A-Fa-f]{1,4}$/;
const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const PORT_RE = /^[1-9][0-9]{0,4}$/;
const DIGITS_ONLY_RE = /^[0-9]+$/;

function isValidIpv4Literal(host: string): boolean {
  const parts = host.split('.');
  return parts.length === 4 && parts.every(o => IPV4_OCTET_RE.test(o) && Number(o) <= 255);
}

function isValidIpv6Literal(inner: string): boolean {
  const halves = inner.split('::');
  if (halves.length > 2) return false;
  const compressed = halves.length === 2;
  const left = halves[0] === '' ? [] : halves[0]!.split(':');
  const right = compressed && halves[1] !== '' ? halves[1]!.split(':') : [];
  const all = [...left, ...right];
  let groups = 0;
  for (let i = 0; i < all.length; i++) {
    const g = all[i]!;
    if (g.includes('.')) {
      if (i !== all.length - 1 || !isValidIpv4Literal(g)) return false;
      groups += 2;
    } else {
      if (!IPV6_GROUP_RE.test(g)) return false;
      groups += 1;
    }
  }
  return compressed ? groups <= 7 : groups === 8;
}

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return true;
  }
  return /\s/.test(value);
}

/** Strict pure `https://` URL validator (domain, IPv4, or bracketed IPv6; optional `:port` in `1..65535`). */
export function isValidHttpsUrl(value: string): boolean {
  if (!value.startsWith('https://') || hasWhitespaceOrControl(value)) return false;
  const rest = value.slice(8);
  const sepIdx = rest.search(/[/?#]/);
  const authority = sepIdx === -1 ? rest : rest.slice(0, sepIdx);
  if (authority.length === 0 || authority.includes('@')) return false;
  let portStr: string | undefined;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close <= 1) return false;
    const inner = authority.slice(1, close);
    if (!isValidIpv6Literal(inner)) return false;
    const tail = authority.slice(close + 1);
    if (tail.length > 0) {
      if (!tail.startsWith(':')) return false;
      portStr = tail.slice(1);
    }
  } else {
    const colon = authority.indexOf(':');
    if (colon !== -1 && authority.indexOf(':', colon + 1) !== -1) return false;
    const host = colon === -1 ? authority : authority.slice(0, colon);
    portStr = colon === -1 ? undefined : authority.slice(colon + 1);
    if (host.length === 0) return false;
    const labels = host.split('.');
    if (!labels.every(l => DOMAIN_LABEL_RE.test(l))) return false;
    if (labels.every(l => DIGITS_ONLY_RE.test(l)) && !isValidIpv4Literal(host)) return false;
  }
  if (portStr !== undefined) {
    if (!PORT_RE.test(portStr)) return false;
    const p = Number(portStr);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
  }
  return true;
}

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
    case 'https_url':
      return isValidHttpsUrl(value);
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
