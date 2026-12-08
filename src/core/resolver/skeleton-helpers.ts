import type { IdentNode } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import {
  addDiag,
  type AreaEnv,
  type CallableEntry,
  type TypeDeclEntry,
} from '../env.ts';
import {
  BUILTIN_FUNCTION_NAMES,
  BUILTIN_TYPE_NAMES,
} from '../types.ts';

/** Extracts unique type parameter names and reports shadowing or duplicates. */
export function extractTypeParams(
  area: AreaEnv,
  rawParams: readonly IdentNode[] | undefined,
  ownerLabel: string,
  diags: Diagnostic[],
): readonly string[] | undefined {
  if (rawParams === undefined || rawParams.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tp of rawParams) {
    if (BUILTIN_TYPE_NAMES.has(tp.name)) {
      addDiag(diags, 'E203', area.file, tp.span, `Type parameter "${tp.name}" on ${ownerLabel} shadows built-in type.`, { area: area.areaName });
    }
    if (seen.has(tp.name)) {
      addDiag(diags, 'E202', area.file, tp.span, `Duplicate type parameter "${tp.name}" on ${ownerLabel}.`, { area: area.areaName });
      continue;
    }
    seen.add(tp.name);
    out.push(tp.name);
  }
  return out;
}

/** Deduplicates declaration tags and emits `E202` on repeated tags. */
export function collectUniqueTags(
  area: AreaEnv,
  rawTags: readonly IdentNode[],
  ownerLabel: string,
  diags: Diagnostic[],
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of rawTags) {
    if (seen.has(t.name)) {
      addDiag(diags, 'E202', area.file, t.span, `Duplicate tag "@${t.name}" on ${ownerLabel}.`, { area: area.areaName });
      continue;
    }
    seen.add(t.name);
    out.push(t.name);
  }
  return out;
}

/** Creates area type and callable registration helpers with built-in/duplicate checks. */
export function createSkeletonRegistrars(area: AreaEnv, diags: Diagnostic[]) {
  const addType = (name: string, entry: TypeDeclEntry) => {
    if (BUILTIN_TYPE_NAMES.has(name)) {
      addDiag(
        diags,
        'E203',
        area.file,
        entry.span,
        `Declaration "${name}" shadows built-in type "${name}".`,
        { area: area.areaName },
      );
    }
    if (area.types.has(name)) {
      addDiag(
        diags,
        'E202',
        area.file,
        entry.span,
        `Duplicate type declaration "${name}" in area "${area.areaName}".`,
        { area: area.areaName },
      );
      return false;
    }
    area.types.set(name, entry);
    return true;
  };

  const addCallable = (name: string, entry: CallableEntry) => {
    if (BUILTIN_FUNCTION_NAMES.has(name)) {
      addDiag(
        diags,
        'E203',
        area.file,
        entry.span,
        `Callable "${name}" shadows built-in function "${name}".`,
        { area: area.areaName },
      );
    }
    if (area.callables.has(name)) {
      addDiag(
        diags,
        'E202',
        area.file,
        entry.span,
        `Duplicate callable declaration "${name}" in area "${area.areaName}".`,
        { area: area.areaName },
      );
      return false;
    }
    area.callables.set(name, entry);
    return true;
  };

  return { addType, addCallable };
}
