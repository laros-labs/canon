import type { TypeExpr, TypeRef } from './ast.ts';
import type { Diagnostic, DiagnosticCode, Span } from './diagnostics.ts';
import { BUILTIN_TYPE_NAMES, formatSemType, type SemType } from './types.ts';
import {
  addDiag,
  checkAreaImportAllowed,
  checkCrossPackageAreaRef,
  checkCrossPackageTypeRef,
  fileForSpan,
  isCrossPackageRef,
  lookupType,
  type AreaEnv,
  type ProgramEnv,
  type TypeDeclEntry,
} from './env-state.ts';
import { instantiateGenericType } from './resolver/generics.ts';
import { resolveBuiltinType } from './env-resolve-builtins.ts';

export { extractConstInt } from './env-resolve-builtins.ts';

function areaDiag(diags: Diagnostic[], area: AreaEnv, code: DiagnosticCode, span: Span, message: string): void {
  addDiag(diags, code, fileForSpan(area, span), span, message, { area: area.areaName });
}

export function resolveTypeExpr(
  area: AreaEnv,
  program: ProgramEnv,
  te: TypeExpr,
  diags: Diagnostic[],
  seenAliasSet?: Set<string>,
): SemType {
  const wrapOptional = (t: SemType, optional: boolean): SemType => (optional && t.kind !== 'error' ? { kind: 'option', elem: t } : t);

  if (te.kind === 'tuple') {
    const elems = te.elems.map(e => resolveTypeExpr(area, program, e, diags, seenAliasSet));
    return wrapOptional({ kind: 'tuple', elems }, te.optional);
  }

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
    const ordered = parentType.members.filter(m => seen.has(m));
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
      area,
      program,
      name,
      te.typeArgs,
      te.bounds,
      te.span,
      diags,
      resolveTypeExpr,
      seenAliasSet,
      te.decimalParams,
    );
    return wrapOptional(resolved, te.optional);
  }

  if (te.ref.area === undefined && te.typeArgs.length === 0 && area.activeTypeParams?.has(name)) {
    if (te.bounds !== undefined && te.bounds.length > 0) {
      areaDiag(diags, area, 'E205', te.span, `Type parameter "${name}" does not support refinement bounds.`);
    }
    return wrapOptional({ kind: 'type_param', name }, te.optional);
  }

  if (te.bounds !== undefined && te.bounds.length > 0) {
    areaDiag(diags, area, 'E205', te.span, `Type "${name}" does not support refinement bounds.`);
  }

  const targetEntry = lookupTypeEntry(area, program, te.ref, diags);
  if (targetEntry === undefined) return { kind: 'error' };
  const resolvedBase = resolveEntrySemType(targetEntry, area, program, diags, seenAliasSet);
  if (te.typeArgs.length > 0) {
    if (targetEntry.typeParams === undefined || targetEntry.typeParams.length === 0) {
      const code = targetEntry.semType.kind === 'opaque' ? 'E204' : 'E205';
      areaDiag(diags, area, code, te.span, `Type "${name}" does not take type arguments.`);
      return wrapOptional(resolvedBase, te.optional);
    }
    const resolvedArgs = te.typeArgs.map(arg => resolveTypeExpr(area, program, arg, diags, seenAliasSet));
    return wrapOptional(instantiateGenericType(targetEntry, resolvedArgs, area, program, te.span, diags), te.optional);
  }
  if (targetEntry.typeParams !== undefined && targetEntry.typeParams.length > 0) {
    const code = targetEntry.semType.kind === 'opaque' ? 'E204' : 'E205';
    areaDiag(diags, area, code, te.span, `Generic type "${name}" requires ${targetEntry.typeParams.length} type argument(s).`);
  }
  return wrapOptional(resolvedBase, te.optional);
}

function lookupTypeEntry(area: AreaEnv, program: ProgramEnv, ref: TypeRef, diags: Diagnostic[]): TypeDeclEntry | undefined {
  if (ref.area !== undefined) {
    const targetArea = program.areas.get(ref.area.name);
    if (targetArea === undefined) {
      areaDiag(
        diags,
        area,
        'E201',
        ref.area.span,
        `Unknown area "${ref.area.name}" in type reference "${ref.area.name}::${ref.name.name}".`,
      );
      return undefined;
    }
    const importErr = checkAreaImportAllowed(area, ref.area.name);
    if (importErr !== null) areaDiag(diags, area, 'E504', ref.span, importErr);
    if (isCrossPackageRef(area, targetArea)) {
      const areaErr = checkCrossPackageAreaRef(area, targetArea, false);
      if (areaErr !== null) {
        areaDiag(diags, area, areaErr.code, ref.area.span, areaErr.message);
        return undefined;
      }
    }
    const found = targetArea.types.get(ref.name.name);
    if (found === undefined) {
      areaDiag(diags, area, 'E201', ref.span, `Unknown type "${ref.name.name}" in area "${ref.area.name}".`);
      return undefined;
    }
    const depTypeErr = checkCrossPackageTypeRef(area, targetArea, found, `${ref.area.name}::${ref.name.name}`);
    if (depTypeErr !== null) {
      areaDiag(diags, area, depTypeErr.code, ref.span, depTypeErr.message);
      return undefined;
    }
    return found;
  }
  const found = lookupType(area, ref.name.name);
  if (found === undefined) {
    areaDiag(diags, area, 'E201', ref.span, `Unknown type "${ref.name.name}".`);
  }
  return found;
}

function resolveEntrySemType(
  entry: TypeDeclEntry,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  seenAliasSet?: Set<string>,
): SemType {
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

export function resolveNamedTypeRef(
  area: AreaEnv,
  program: ProgramEnv,
  ref: TypeRef,
  diags: Diagnostic[],
  seenAliasSet?: Set<string>,
): SemType {
  if (ref.area === undefined && area.activeTypeParams?.has(ref.name.name)) {
    return { kind: 'type_param', name: ref.name.name };
  }
  const entry = lookupTypeEntry(area, program, ref, diags);
  if (entry === undefined) return { kind: 'error' };
  return resolveEntrySemType(entry, area, program, diags, seenAliasSet);
}
