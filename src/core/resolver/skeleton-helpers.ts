import type { IdentNode } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import {
  addDiag,
  fileForSpan,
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
      addDiag(diags, 'E203', fileForSpan(area, tp.span), tp.span, `Type parameter "${tp.name}" on ${ownerLabel} shadows built-in type.`, { area: area.areaName });
    }
    if (seen.has(tp.name)) {
      addDiag(diags, 'E202', fileForSpan(area, tp.span), tp.span, `Duplicate type parameter "${tp.name}" on ${ownerLabel}.`, { area: area.areaName });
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
      addDiag(diags, 'E202', fileForSpan(area, t.span), t.span, `Duplicate tag "@${t.name}" on ${ownerLabel}.`, { area: area.areaName });
      continue;
    }
    seen.add(t.name);
    out.push(t.name);
  }
  return out;
}

/** Creates area type and callable registration helpers with built-in/duplicate checks. */
export function createSkeletonRegistrars(area: AreaEnv, diags: Diagnostic[]) {
  const registerEntry = <T extends { readonly span: TypeDeclEntry['span'] }>(
    table: Map<string, T>,
    reservedBuiltins: ReadonlySet<string>,
    shadowPrefix: string,
    shadowTarget: string,
    dupLabel: string,
    name: string,
    entry: T,
  ): boolean => {
    if (reservedBuiltins.has(name)) {
      addDiag(
        diags,
        'E203',
        fileForSpan(area, entry.span),
        entry.span,
        `${shadowPrefix} "${name}" shadows built-in ${shadowTarget} "${name}".`,
        { area: area.areaName },
      );
    }
    if (table.has(name)) {
      addDiag(
        diags,
        'E202',
        fileForSpan(area, entry.span),
        entry.span,
        `Duplicate ${dupLabel} "${name}" in area "${area.areaName}".`,
        { area: area.areaName },
      );
      return false;
    }
    table.set(name, entry);
    return true;
  };

  return {
    addType: (name: string, entry: TypeDeclEntry) =>
      registerEntry(area.types, BUILTIN_TYPE_NAMES, 'Declaration', 'type', 'type declaration', name, entry),
    addCallable: (name: string, entry: CallableEntry) =>
      registerEntry(area.callables, BUILTIN_FUNCTION_NAMES, 'Callable', 'function', 'callable declaration', name, entry),
  };
}
