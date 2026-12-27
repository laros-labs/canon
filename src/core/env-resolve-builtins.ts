import type { Expr, FieldInit, TypeExpr } from './ast.ts';
import type { Diagnostic, DiagnosticCode, Span } from './diagnostics.ts';
import {
  isValidEcma262Pattern,
  isValidStringFormat,
  matchesAlphabet,
  matchesPattern,
  matchesStringFormat,
  resolveStringSamplePool,
  VALID_STRING_FORMATS,
  type StringFormat,
} from './string-formats.ts';
import { isOrdScalarType, resolveDecimalTypeExpr } from './checker/decimal-check.ts';
import { resolveConstIntValue } from './checker/const-eval.ts';
import { ROUNDING_MODE_TYPE, type SemType, type StringAlphabet } from './types.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from './env-state.ts';

const VALID_ALPHABETS: ReadonlySet<string> = new Set(['ascii_printable', 'utf8', 'digits', 'hex']);

function areaDiag(diags: Diagnostic[], area: AreaEnv, code: DiagnosticCode, span: Span, message: string): void {
  addDiag(diags, code, fileForSpan(area, span), span, message, { area: area.areaName });
}

function uniqueBoundKey(seenKeys: Set<string>, b: FieldInit, ownerLabel: string, area: AreaEnv, diags: Diagnostic[]): string | null {
  const key = b.name.name;
  if (seenKeys.has(key)) {
    areaDiag(diags, area, 'E205', b.span, `Duplicate ${ownerLabel} bound "${key}".`);
    return null;
  }
  seenKeys.add(key);
  return key;
}

export function extractConstInt(
  expr: Expr,
  constInts?: ReadonlyMap<string, number>,
  area?: AreaEnv,
  program?: ProgramEnv,
): number | null {
  if (expr.kind === 'int') {
    const n = Number(expr.value);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (expr.kind === 'ref') {
    if (expr.name.segments.length === 1) {
      const name = expr.name.segments[0]!.name;
      const v = constInts?.get(name) ?? (area !== undefined && program !== undefined ? resolveConstIntValue(area, program, name) : undefined);
      return v !== undefined && Number.isSafeInteger(v) ? v : null;
    }
    if (expr.name.segments.length === 2 && program !== undefined) {
      const depArea = program.areas.get(expr.name.segments[0]!.name);
      if (depArea !== undefined) {
        const cInfo = depArea.consts?.get(expr.name.segments[1]!.name);
        if (cInfo?.isPub) {
          const v = resolveConstIntValue(depArea, program, cInfo.name);
          return v !== undefined && Number.isSafeInteger(v) ? v : null;
        }
      }
    }
  }
  if (expr.kind === 'unary' && expr.op === '-') {
    let inner = expr.operand;
    while (inner.kind === 'paren') inner = inner.inner;
    const pos = extractConstInt(inner, constInts, area, program);
    return pos !== null && Number.isSafeInteger(-pos) ? -pos : null;
  }
  if (expr.kind === 'paren') return extractConstInt(expr.inner, constInts, area, program);
  return null;
}

function parseLenRange(
  area: AreaEnv,
  b: FieldInit,
  ownerLabel: string,
  diags: Diagnostic[],
  program?: ProgramEnv,
): { min: number; max: number } | null {
  if (b.value.kind === 'binary' && b.value.op === '..') {
    const lo = extractConstInt(b.value.left, area.constInts, area, program);
    const hi = extractConstInt(b.value.right, area.constInts, area, program);
    if (lo === null || hi === null || lo < 0 || lo > hi) {
      areaDiag(
        diags,
        area,
        'E205',
        b.value.span,
        `${ownerLabel} "len" range must be non-negative integer bounds low..high with low <= high.`,
      );
      return null;
    }
    return { min: lo, max: hi };
  }
  const n = extractConstInt(b.value, area.constInts, area, program);
  if (n === null || n < 0) {
    areaDiag(diags, area, 'E205', b.value.span, `${ownerLabel} "len" bound must be a non-negative integer or range lo..hi.`);
    return null;
  }
  return { min: n, max: n };
}

function parseCollectionLenBounds(
  area: AreaEnv,
  bounds: readonly FieldInit[] | undefined,
  ownerLabel: 'List' | 'Map' | 'Bytes',
  diags: Diagnostic[],
  program?: ProgramEnv,
): { readonly min: number; readonly max: number } | undefined {
  if (bounds === undefined || bounds.length === 0) return undefined;
  let lenBounds: { readonly min: number; readonly max: number } | undefined;
  const seenKeys = new Set<string>();
  for (const b of bounds) {
    const key = uniqueBoundKey(seenKeys, b, ownerLabel, area, diags);
    if (key === null) continue;
    if (key === 'len') {
      const parsed = parseLenRange(area, b, ownerLabel, diags, program);
      if (parsed !== null) lenBounds = parsed;
    } else {
      areaDiag(diags, area, 'E205', b.span, `Unknown ${ownerLabel} bound "${key}"; expected "len".`);
    }
  }
  return lenBounds;
}

function resolveIntBounds(area: AreaEnv, program: ProgramEnv, bounds: readonly FieldInit[], span: Span, diags: Diagnostic[]): SemType {
  let min: number | undefined;
  let max: number | undefined;
  const seenKeys = new Set<string>();
  for (const b of bounds) {
    const key = uniqueBoundKey(seenKeys, b, 'Int', area, diags);
    if (key === null) continue;
    if (key === 'min' || key === 'max') {
      const val = extractConstInt(b.value, area.constInts, area, program);
      if (val === null) {
        areaDiag(diags, area, 'E205', b.value.span, `Int "${key}" bound must be an integer literal or Int const.`);
      } else if (key === 'min') {
        min = val;
      } else {
        max = val;
      }
    } else if (key === 'range' && b.value.kind === 'binary' && b.value.op === '..') {
      const lo = extractConstInt(b.value.left, area.constInts, area, program);
      const hi = extractConstInt(b.value.right, area.constInts, area, program);
      if (lo === null || hi === null) {
        areaDiag(diags, area, 'E205', b.value.span, 'Int "range" bounds must be integer literals or Int consts.');
      } else {
        min = lo;
        max = hi;
      }
    } else {
      areaDiag(diags, area, 'E205', b.span, `Unknown Int bound "${key}"; expected "min", "max", or "range".`);
    }
  }
  const effMin = min ?? Number.MIN_SAFE_INTEGER;
  const effMax = max ?? Number.MAX_SAFE_INTEGER;
  if (effMin > effMax) {
    areaDiag(diags, area, 'E205', span, `Invalid Int bounds: min (${effMin}) cannot exceed max (${effMax}).`);
  }
  return { kind: 'refined', base: 'int', min: effMin, max: effMax };
}

function resolveStringBounds(area: AreaEnv, program: ProgramEnv, bounds: readonly FieldInit[], span: Span, diags: Diagnostic[]): SemType {
  let minLen = 0;
  let maxLen = Number.MAX_SAFE_INTEGER;
  let alphabet: StringAlphabet | undefined;
  let format: StringFormat | undefined;
  let pattern: string | undefined;
  let sample: string[] | undefined;
  let sampleSpan: Span | undefined;
  const seenKeys = new Set<string>();
  for (const b of bounds) {
    const key = uniqueBoundKey(seenKeys, b, 'String', area, diags);
    if (key === null) continue;
    if (key === 'len') {
      const parsed = parseLenRange(area, b, 'String', diags, program);
      if (parsed !== null) {
        minLen = parsed.min;
        maxLen = parsed.max;
      }
    } else if (key === 'alphabet') {
      if (b.value.kind === 'ref' && b.value.name.segments.length === 1 && VALID_ALPHABETS.has(b.value.name.segments[0]!.name)) {
        alphabet = b.value.name.segments[0]!.name as StringAlphabet;
      } else {
        areaDiag(diags, area, 'E205', b.value.span, 'Invalid String alphabet; expected one of ascii_printable, utf8, digits, or hex.');
      }
    } else if (key === 'format') {
      if (b.value.kind === 'ref' && b.value.name.segments.length === 1 && isValidStringFormat(b.value.name.segments[0]!.name)) {
        format = b.value.name.segments[0]!.name;
      } else {
        areaDiag(diags, area, 'E205', b.value.span, `Invalid String format; expected one of ${[...VALID_STRING_FORMATS].join(', ')}.`);
      }
    } else if (key === 'pattern') {
      if (b.value.kind !== 'string') {
        areaDiag(diags, area, 'E205', b.value.span, 'String "pattern" bound must be a string literal.');
      } else if (!isValidEcma262Pattern(b.value.value)) {
        areaDiag(diags, area, 'E205', b.value.span, `Invalid String pattern regex ${JSON.stringify(b.value.value)}.`);
      } else {
        pattern = b.value.value;
      }
    } else if (key === 'sample') {
      sampleSpan = b.value.span;
      if (b.value.kind !== 'list_lit' || b.value.elements.length === 0) {
        areaDiag(diags, area, 'E205', b.value.span, 'String "sample" bound must be a non-empty list of string literals.');
      } else {
        const vals: string[] = [];
        let ok = true;
        for (const el of b.value.elements) {
          if (el.kind !== 'string') {
            areaDiag(diags, area, 'E205', el.span, 'String "sample" entries must be string literals.');
            ok = false;
          } else {
            vals.push(el.value);
          }
        }
        if (ok) sample = [...new Set(vals)];
      }
    } else {
      areaDiag(diags, area, 'E205', b.span, `Unknown String bound "${key}"; expected "len", "alphabet", "format", "pattern", or "sample".`);
    }
  }
  if (sample !== undefined) {
    for (const s of sample) {
      const len = [...s].length;
      if (len < minLen || len > maxLen) {
        areaDiag(
          diags,
          area,
          'E205',
          sampleSpan ?? span,
          `String sample ${JSON.stringify(s)} length ${len} is outside ${minLen}..${maxLen}.`,
        );
      }
      if (alphabet !== undefined && !matchesAlphabet(s, alphabet)) {
        areaDiag(diags, area, 'E205', sampleSpan ?? span, `String sample ${JSON.stringify(s)} fails alphabet "${alphabet}".`);
      }
      if (format !== undefined && !matchesStringFormat(s, format)) {
        areaDiag(diags, area, 'E205', sampleSpan ?? span, `String sample ${JSON.stringify(s)} fails format "${format}".`);
      }
      if (pattern !== undefined && !matchesPattern(s, pattern)) {
        areaDiag(diags, area, 'E205', sampleSpan ?? span, `String sample ${JSON.stringify(s)} fails pattern ${JSON.stringify(pattern)}.`);
      }
    }
  } else if (format !== undefined) {
    const pool = resolveStringSamplePool({ min: minLen, max: maxLen, alphabet, format, pattern });
    if (pool !== undefined && pool.length === 0) {
      areaDiag(
        diags,
        area,
        'E205',
        span,
        `String format "${format}" has no default samples matching len ${minLen}..${maxLen}${alphabet ? ` and alphabet "${alphabet}"` : ''}${pattern !== undefined ? ` and pattern ${JSON.stringify(pattern)}` : ''}; specify "sample".`,
      );
    }
  }
  return {
    kind: 'refined',
    base: 'string',
    min: minLen,
    max: maxLen,
    ...(alphabet !== undefined ? { alphabet } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
    ...(sample !== undefined ? { sample } : {}),
  };
}

export function resolveBuiltinType(
  area: AreaEnv,
  program: ProgramEnv,
  name: string,
  typeArgs: readonly TypeExpr[],
  bounds: readonly FieldInit[] | undefined,
  span: Span,
  diags: Diagnostic[],
  resolveNested: (area: AreaEnv, program: ProgramEnv, te: TypeExpr, diags: Diagnostic[], seen?: Set<string>) => SemType,
  seenAliasSet?: Set<string>,
  decimalParams?: readonly Expr[],
): SemType {
  const checkNoBounds = () => {
    if (bounds !== undefined && bounds.length > 0) {
      areaDiag(diags, area, 'E205', span, `Type "${name}" does not support bounds.`);
    }
  };
  const checkArgCount = (expected: number): boolean => {
    if (typeArgs.length === expected) return true;
    areaDiag(diags, area, 'E205', span, `Built-in type "${name}" expects ${expected} type argument(s), got ${typeArgs.length}.`);
    return false;
  };
  const resolveArg = (i: number) => resolveNested(area, program, typeArgs[i]!, diags, seenAliasSet);

  switch (name) {
    case 'Unit':
    case 'Bool':
    case 'Timestamp':
    case 'Duration':
    case 'AnyResult': {
      checkArgCount(0);
      checkNoBounds();
      const kind =
        name === 'Unit'
          ? 'unit'
          : name === 'Bool'
            ? 'bool'
            : name === 'Timestamp'
              ? 'timestamp'
              : name === 'Duration'
                ? 'duration'
                : 'any_result';
      return { kind };
    }
    case 'Option':
      checkNoBounds();
      return checkArgCount(1) ? { kind: 'option', elem: resolveArg(0) } : { kind: 'error' };
    case 'Result':
      checkNoBounds();
      return checkArgCount(2) ? { kind: 'result', ok: resolveArg(0), err: resolveArg(1) } : { kind: 'error' };
    case 'Set':
      checkNoBounds();
      return checkArgCount(1) ? { kind: 'set', elem: resolveArg(0) } : { kind: 'error' };
    case 'Bytes': {
      checkArgCount(0);
      const lenBounds = parseCollectionLenBounds(area, bounds, 'Bytes', diags, program);
      return lenBounds !== undefined ? { kind: 'bytes', lenBounds } : { kind: 'bytes' };
    }
    case 'List': {
      if (!checkArgCount(1)) return { kind: 'error' };
      const elem = resolveArg(0);
      const lenBounds = parseCollectionLenBounds(area, bounds, 'List', diags, program);
      return lenBounds !== undefined ? { kind: 'list', elem, lenBounds } : { kind: 'list', elem };
    }
    case 'Map': {
      if (!checkArgCount(2)) return { kind: 'error' };
      const key = resolveArg(0);
      const value = resolveArg(1);
      const lenBounds = parseCollectionLenBounds(area, bounds, 'Map', diags, program);
      return lenBounds !== undefined ? { kind: 'map', key, value, lenBounds } : { kind: 'map', key, value };
    }
    case 'RoundingMode':
      checkArgCount(0);
      checkNoBounds();
      return ROUNDING_MODE_TYPE;
    case 'Decimal':
      checkArgCount(0);
      checkNoBounds();
      return resolveDecimalTypeExpr(area, decimalParams, span, diags);
    case 'Interval': {
      checkNoBounds();
      if (!checkArgCount(1)) return { kind: 'error' };
      const elem = resolveArg(0);
      if (elem.kind !== 'error' && elem.kind !== 'type_param' && !isOrdScalarType(elem)) {
        areaDiag(diags, area, 'E325', span, `Interval element type must satisfy Ord.`);
        return { kind: 'error' };
      }
      return { kind: 'interval', elem };
    }
    case 'Int':
      checkArgCount(0);
      return bounds === undefined || bounds.length === 0 ? { kind: 'int' } : resolveIntBounds(area, program, bounds, span, diags);
    case 'String':
      checkArgCount(0);
      return bounds === undefined || bounds.length === 0 ? { kind: 'string' } : resolveStringBounds(area, program, bounds, span, diags);
    default:
      return { kind: 'error' };
  }
}
