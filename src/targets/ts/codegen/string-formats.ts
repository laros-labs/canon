export const TS_CHECK_STRING_FORMAT_LINES: readonly string[] = [
  'function checkStringFormat(s: string, fmt: string): boolean {',
  "  if (fmt === 'iana_timezone') {",
  '    if (!/^[A-Za-z_][A-Za-z0-9_+\\-/]*$/.test(s)) return false;',
  "    try { new Intl.DateTimeFormat('en-US', { timeZone: s }); return true; } catch { return false; }",
  '  }',
  "  if (fmt === 'iso_date') {",
  '    const m = /^(\\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$/.exec(s);',
  '    if (m === null) return false;',
  '    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);',
  '    const dt = new Date(Date.UTC(y, mo - 1, d));',
  '    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;',
  '  }',
  "  if (fmt === 'uuid') return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s);",
  "  if (fmt === 'email') return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$/.test(s);",
  "  if (fmt === 'slug') return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s);",
  '  return true;',
  '}',
];

export const TS_CHECK_STRING_FORMAT_HELPER = {
  name: 'checkStringFormat',
  deps: [] as readonly string[],
  lines: TS_CHECK_STRING_FORMAT_LINES,
};
