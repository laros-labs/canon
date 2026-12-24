/**
 * Single canonical TypeScript ISO-8601 duration and timestamp helper source
 * shared by both pure `app` and `zod` emitters (zero duplicate parsers/regexes).
 */

export const TS_ISO_DURATION_RE = /^-?P(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d{1,3})?S)?)?$/;

export const TS_PARSE_ISO_DURATION_FN_NAME = '_canonParseIsoDurationMs';
export const TS_FORMAT_ISO_DURATION_FN_NAME = '_canonFormatIsoDurationMs';
export const TS_IS_ISO_TIMESTAMP_FN_NAME = '_canonIsValidIsoTimestamp';

export const TS_PARSE_ISO_DURATION_HELPER_LINES: readonly string[] = [
  'function _canonParseIsoDurationMs(s: string): bigint | null {',
  '  const m = /^(-)?P(?:(\\d+)D)?(?:T(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)(?:\\.(\\d{1,3}))?S)?)?$/.exec(s);',
  '  if (!m) return null;',
  '  const [, sign, d, h, min, sec, frac] = m;',
  '  if (!d && !h && !min && !sec) return null;',
  '  if (s.includes("T") && !h && !min && !sec) return null;',
  '  let ms = BigInt(d ?? "0") * 86400000n + BigInt(h ?? "0") * 3600000n + BigInt(min ?? "0") * 60000n + BigInt(sec ?? "0") * 1000n;',
  '  if (frac) ms += BigInt(frac.padEnd(3, "0"));',
  '  return sign === "-" ? -ms : ms;',
  '}',
];

export const TS_FORMAT_ISO_DURATION_HELPER_LINES: readonly string[] = [
  'function _canonFormatIsoDurationMs(ms: bigint): string {',
  '  const neg = ms < 0n;',
  '  const a = neg ? -ms : ms;',
  '  const s = a / 1000n;',
  '  const f = a % 1000n;',
  '  const frac = f === 0n ? "" : "." + f.toString().padStart(3, "0").replace(/0+$/, "");',
  '  return `${neg ? "-" : ""}PT${s}${frac}S`;',
  '}',
];

export const TS_IS_ISO_TIMESTAMP_HELPER_LINES: readonly string[] = [
  'function _canonIsValidIsoTimestamp(s: string): boolean {',
  '  const m = /^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(?:\\.\\d+)?(Z|[+-](\\d{2}):(\\d{2}))$/.exec(s);',
  '  if (!m) return false;',
  '  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);',
  '  const h = Number(m[4]), mi = Number(m[5]), sec = Number(m[6]);',
  '  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return false;',
  '  if (m[8] !== undefined && (Number(m[8]) > 23 || Number(m[9]) > 59)) return false;',
  '  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);',
  '  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]!;',
  '  return d >= 1 && d <= dim;',
  '}',
];

export const TS_SHARED_TEMPORAL_HELPER_LINES: readonly string[] = [
  ...TS_PARSE_ISO_DURATION_HELPER_LINES,
  '',
  ...TS_FORMAT_ISO_DURATION_HELPER_LINES,
  '',
  ...TS_IS_ISO_TIMESTAMP_HELPER_LINES,
];

export const TS_SHARED_TEMPORAL_HELPER_SRC: string = TS_SHARED_TEMPORAL_HELPER_LINES.join('\n');

export interface SharedTemporalHelperBlock {
  readonly name: string;
  readonly lines: readonly string[];
}

/** Returns tree-shakable helper blocks for `app` inline and shared runtime emission. */
export function buildSharedTemporalHelperBlocks(): readonly SharedTemporalHelperBlock[] {
  return [
    { name: TS_PARSE_ISO_DURATION_FN_NAME, lines: TS_PARSE_ISO_DURATION_HELPER_LINES },
    { name: TS_FORMAT_ISO_DURATION_FN_NAME, lines: TS_FORMAT_ISO_DURATION_HELPER_LINES },
    { name: TS_IS_ISO_TIMESTAMP_FN_NAME, lines: TS_IS_ISO_TIMESTAMP_HELPER_LINES },
  ];
}
