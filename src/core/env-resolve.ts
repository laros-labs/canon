import type { Expr, FieldInit, TypeExpr, TypeRef } from './ast.ts';
import type { Diagnostic, DiagnosticCode, Span } from './diagnostics.ts';
import {
  BUILTIN_TYPE_NAMES, formatSemType, type SemType, type StringAlphabet,
} from './types.ts';
import {
  addDiag, checkAreaImportAllowed, lookupType,
  type AreaEnv, type ProgramEnv, type TypeDeclEntry,
} from './env-state.ts';

const VALID_ALPHABETS: ReadonlySet<string> = new Set([
  'ascii_printable', 'utf8', 'digits', 'hex',
]);

function areaDiag(
  diags: Diagnostic[],
  area: AreaEnv,
  code: DiagnosticCode,
  span: Span,
  message: string,
): void {
  addDiag(diags, code, area.file, span, message, { area: area.areaName });
}

function uniqueBoundKey(
  seenKeys: Set<string>,
  b: FieldInit,
  ownerLabel: string,
  area: AreaEnv,
  diags: Diagnostic[],
): string | null {
  const key = b.name.name;
  if (seenKeys.has(key)) {
    areaDiag(diags, area, 'E205', b.span, `Duplicate ${ownerLabel} bound "${key}".`);
    return null;
  }
  seenKeys.add(key);
  return key;
}

export function extractConstInt(expr: Expr): number | null {
  if (expr.kind === 'int') {
    const n = Number(expr.value);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (expr.kind === 'unary' && expr.op === '-' && expr.operand.kind === 'int') {
    const n = -Number(expr.operand.value);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (expr.kind === 'paren') return extractConstInt(expr.inner);
  return null;
}

export function resolveTypeExpr(
  area: AreaEnv,
  program: ProgramEnv,
  te: TypeExpr,
  diags: Diagnostic[],
  seenAliasSet?: Set<string>,
): SemType {
  const wrapOptional = (t: SemType, optional: boolean): SemType =>
    optional && t.kind !== 'error' ? { kind: 'option', elem: t } : t;

  if (te.kind === 'inline_record') {
    const fields = new Map<string, SemType>();
    for (const f of te.fields) {
      if (fields.has(f.name.name)) {
        areaDiag(diags, area, 'E202', f.name.span, `Duplicate field "${f.name.name}" in inline record type.`);
        continue;
      }
      fields.set(f.name.name, resolveTypeExpr(area, program, f.type, diags, seenAliasSet));
    }
    return wrapOptional({ kind: 'record', fields }, te.optional);
  }

  if (te.kind === 'inline_subset') {
    const parentType = resolveNamedTypeRef(area, program, te.enumRef, diags);
    if (parentType.kind === 'error') return { kind: 'error' };
    if (parentType.kind !== 'enum') {
      areaDiag(diags, area, 'E205', te.enumRef.span, `Inline subset requires an enum type, got ${formatSemType(parentType)}.`);
      return { kind: 'error' };
    }
    const parentSet = new Set(parentType.members);
    const seen = new Set<string>();
    for (const m of te.members) {
      if (!parentSet.has(m.name)) {
        areaDiag(diags, area, 'E222', m.span, `Unknown enum member "${m.name}" for enum "${parentType.name}".`);
      } else if (seen.has(m.name)) {
        areaDiag(diags, area, 'E222', m.span, `Duplicate member "${m.name}" in inline subset.`);
      } else {
        seen.add(m.name);
      }
    }
    const ordered = parentType.members.filter((m) => seen.has(m));
    return {
      kind: 'subset',
      area: parentType.area,
      name: `(${ordered.join(', ')})`,
      parentEnum: { area: parentType.area, name: parentType.name },
      members: ordered,
      parentMembers: parentType.members,
      isInline: true,
    };
  }

  const name = te.ref.name.name;
  if (name === '__error__') return { kind: 'error' };

  if (te.ref.area === undefined && BUILTIN_TYPE_NAMES.has(name)) {
    const resolved = resolveBuiltinType(
      area, program, name, te.typeArgs, te.bounds, te.span, diags, seenAliasSet,
    );
    return wrapOptional(resolved, te.optional);
  }

  if (te.typeArgs.length > 0) {
    areaDiag(diags, area, 'E205', te.span, `Type "${name}" does not take type arguments.`);
  }
  if (te.bounds !== undefined && te.bounds.length > 0) {
    areaDiag(diags, area, 'E205', te.span, `Type "${name}" does not support refinement bounds.`);
  }

  const base = resolveNamedTypeRef(area, program, te.ref, diags, seenAliasSet);
  return wrapOptional(base, te.optional);
}

function parseLenRange(
  area: AreaEnv,
  b: FieldInit,
  ownerLabel: string,
  diags: Diagnostic[],
): { min: number; max: number } | null {
  if (b.value.kind === 'binary' && b.value.op === '..') {
    const lo = extractConstInt(b.value.left);
    const hi = extractConstInt(b.value.right);
    if (lo === null || hi === null || lo < 0 || lo > hi) {
      areaDiag(
        diags, area, 'E205', b.value.span,
        `${ownerLabel} "len" range must be non-negative integer bounds low..high with low <= high.`,
      );
      return null;
    }
    return { min: lo, max: hi };
  }
  const n = extractConstInt(b.value);
  if (n === null || n < 0) {
    areaDiag(
      diags, area, 'E205', b.value.span,
      `${ownerLabel} "len" bound must be a non-negative integer or range lo..hi.`,
    );
    return null;
  }
  return { min: n, max: n };
}

function resolveIntBounds(
  area: AreaEnv,
  bounds: readonly FieldInit[],
  span: Span,
  diags: Diagnostic[],
): SemType {
  let min: number | undefined;
  let max: number | undefined;
  const seenKeys = new Set<string>();
  for (const b of bounds) {
    const key = uniqueBoundKey(seenKeys, b, 'Int', area, diags);
    if (key === null) continue;
    if (key === 'min' || key === 'max') {
      const val = extractConstInt(b.value);
      if (val === null) {
        areaDiag(diags, area, 'E205', b.value.span, `Int "${key}" bound must be an integer literal.`);
      } else if (key === 'min') {
        min = val;
      } else {
        max = val;
      }
    } else if (key === 'range' && b.value.kind === 'binary' && b.value.op === '..') {
      const lo = extractConstInt(b.value.left);
      const hi = extractConstInt(b.value.right);
      if (lo === null || hi === null) {
        areaDiag(diags, area, 'E205', b.value.span, 'Int "range" bounds must be integer literals.');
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

function resolveStringBounds(
  area: AreaEnv,
  bounds: readonly FieldInit[],
  diags: Diagnostic[],
): SemType {
  let minLen = 0;
  let maxLen = Number.MAX_SAFE_INTEGER;
  let alphabet: StringAlphabet | undefined;
  const seenKeys = new Set<string>();
  for (const b of bounds) {
    const key = uniqueBoundKey(seenKeys, b, 'String', area, diags);
    if (key === null) continue;
    if (key === 'len') {
      const parsed = parseLenRange(area, b, 'String', diags);
      if (parsed !== null) {
        minLen = parsed.min;
        maxLen = parsed.max;
      }
    } else if (key === 'alphabet') {
      if (
        b.value.kind === 'ref' &&
        b.value.name.segments.length === 1 &&
        VALID_ALPHABETS.has(b.value.name.segments[0]!.name)
      ) {
        alphabet = b.value.name.segments[0]!.name as StringAlphabet;
      } else {
        areaDiag(
          diags, area, 'E205', b.value.span,
          'Invalid String alphabet; expected one of ascii_printable, utf8, digits, or hex.',
        );
      }
    } else {
      areaDiag(diags, area, 'E205', b.span, `Unknown String bound "${key}"; expected "len" or "alphabet".`);
    }
  }
  return {
    kind: 'refined',
    base: 'string',
    min: minLen,
    max: maxLen,
    ...(alphabet !== undefined ? { alphabet } : {}),
  };
}

function resolveBuiltinType(
  area: AreaEnv,
  program: ProgramEnv,
  name: string,
  typeArgs: readonly TypeExpr[],
  bounds: readonly FieldInit[] | undefined,
  span: Span,
  diags: Diagnostic[],
  seenAliasSet?: Set<string>,
): SemType {
  const checkNoBounds = () => {
    if (bounds !== undefined && bounds.length > 0) {
      areaDiag(diags, area, 'E205', span, `Type "${name}" does not support bounds.`);
    }
  };
  const checkArgCount = (expected: number): boolean => {
    if (typeArgs.length === expected) return true;
    areaDiag(
      diags, area, 'E205', span,
      `Built-in type "${name}" expects ${expected} type argument(s), got ${typeArgs.length}.`,
    );
    return false;
  };
  const resolveArg = (i: number) =>
    resolveTypeExpr(area, program, typeArgs[i]!, diags, seenAliasSet);

  switch (name) {
    case 'Unit':
    case 'Bool':
    case 'AnyResult': {
      checkArgCount(0);
      checkNoBounds();
      const kind = name === 'Unit' ? 'unit' : name === 'Bool' ? 'bool' : 'any_result';
      return { kind };
    }
    case 'Option':
      checkNoBounds();
      return checkArgCount(1) ? { kind: 'option', elem: resolveArg(0) } : { kind: 'error' };
    case 'Result':
      checkNoBounds();
      return checkArgCount(2)
        ? { kind: 'result', ok: resolveArg(0), err: resolveArg(1) }
        : { kind: 'error' };
    case 'Set':
      checkNoBounds();
      return checkArgCount(1) ? { kind: 'set', elem: resolveArg(0) } : { kind: 'error' };
    case 'List': {
      if (!checkArgCount(1)) return { kind: 'error' };
      const elem = resolveArg(0);
      if (bounds === undefined || bounds.length === 0) return { kind: 'list', elem };
      let lenBounds: { readonly min: number; readonly max: number } | undefined;
      const seenKeys = new Set<string>();
      for (const b of bounds) {
        const key = uniqueBoundKey(seenKeys, b, 'List', area, diags);
        if (key === null) continue;
        if (key === 'len') {
          const parsed = parseLenRange(area, b, 'List', diags);
          if (parsed !== null) lenBounds = parsed;
        } else {
          areaDiag(diags, area, 'E205', b.span, `Unknown List bound "${key}"; expected "len".`);
        }
      }
      return lenBounds !== undefined ? { kind: 'list', elem, lenBounds } : { kind: 'list', elem };
    }
    case 'Map':
      checkNoBounds();
      return checkArgCount(2)
        ? { kind: 'map', key: resolveArg(0), value: resolveArg(1) }
        : { kind: 'error' };
    case 'Int':
      checkArgCount(0);
      return bounds === undefined || bounds.length === 0
        ? { kind: 'int' }
        : resolveIntBounds(area, bounds, span, diags);
    case 'String':
      checkArgCount(0);
      return bounds === undefined || bounds.length === 0
        ? { kind: 'string' }
        : resolveStringBounds(area, bounds, diags);
    default:
      return { kind: 'error' };
  }
}

export function resolveNamedTypeRef(
  area: AreaEnv,
  program: ProgramEnv,
  ref: TypeRef,
  diags: Diagnostic[],
  seenAliasSet?: Set<string>,
): SemType {
  let entry: TypeDeclEntry | undefined;
  if (ref.area !== undefined) {
    const targetArea = program.areas.get(ref.area.name);
    if (targetArea === undefined) {
      areaDiag(
        diags, area, 'E201', ref.area.span,
        `Unknown area "${ref.area.name}" in type reference "${ref.area.name}::${ref.name.name}".`,
      );
      return { kind: 'error' };
    }
    const importErr = checkAreaImportAllowed(area, ref.area.name);
    if (importErr !== null) areaDiag(diags, area, 'E504', ref.span, importErr);
    entry = targetArea.types.get(ref.name.name);
    if (entry === undefined) {
      areaDiag(diags, area, 'E201', ref.span, `Unknown type "${ref.name.name}" in area "${ref.area.name}".`);
      return { kind: 'error' };
    }
  } else {
    entry = lookupType(area, ref.name.name);
    if (entry === undefined) {
      areaDiag(diags, area, 'E201', ref.span, `Unknown type "${ref.name.name}".`);
      return { kind: 'error' };
    }
  }

  if (entry.isAlias && entry.decl.kind === 'TypeDecl' && entry.decl.def.kind === 'alias') {
    const key = `${entry.area}::${entry.name}`;
    const visited = seenAliasSet ?? new Set<string>();
    if (visited.has(key)) return { kind: 'error' };
    if (entry.semType.kind === 'error') {
      visited.add(key);
      const ownerArea = program.areas.get(entry.area) ?? area;
      const base = resolveTypeExpr(ownerArea, program, entry.decl.def.base, diags, visited);
      visited.delete(key);
      entry.semType =
        entry.aliasWhere !== undefined && base.kind !== 'error'
          ? { kind: 'refined_alias', area: entry.area, name: entry.name, base, where: entry.aliasWhere }
          : base;
    }
  }

  return entry.semType;
}
