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
  '  return s.length > 0 && !Number.isNaN(Date.parse(s));',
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
