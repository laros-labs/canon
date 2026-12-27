/**
 * Pure Core structural record mixin resolver (`...MixIn`) for records and named union variants (T8).
 *
 * Consumes `checkRecordMixin` from `canon_core.rules.canon.ts` to enforce:
 * - `E331`: mixin target must be a record
 * - `E332`: mixin graph must be acyclic
 * - `E333`: mixed-in field names must not collide with prior mixin or local fields
 */

import type { Expr, RecordDecl, TypeExpr } from '../ast.ts';
import { checkRecordMixin } from '../canon_core.rules.canon.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import {
  formatSemType,
  getRecordWhereClauses,
  setRecordWhereClauses,
  unwrapType,
  type NamedVariantField,
  type RecordWhereClause,
  type SemType,
} from '../types.ts';
import {
  checkRecordSpreadTarget,
  lookupNamedMixin,
  resolveSingleMixin,
  type SharedMixinCycleState,
} from '../checker/mixins-check.ts';
import { withTypeParams } from './generics.ts';
import { emitRecordDeclDiag, resolveRecordRestField } from './record-rest.ts';

export interface MixinRefNode {
  readonly target: TypeExpr;
  readonly span: Span;
}

export interface MixinResolutionState extends SharedMixinCycleState {
  readonly resolvedRecords: Set<string>;
}

export function createMixinResolutionState(): MixinResolutionState {
  return { resolvedRecords: new Set(), activeRecords: new Set(), activeMixins: new Set(), resolvedMixins: new Set() };
}

function recordKey(areaName: string, recordName: string): string {
  return `${areaName}::${recordName}`;
}

function conjoinWhere(prev: Expr | undefined, next: Expr | undefined, fallbackSpan: Span): Expr | undefined {
  if (next === undefined) return prev;
  if (prev === undefined) return next;
  return { kind: 'binary', op: 'and', left: prev, right: next, span: fallbackSpan };
}

function lookupNamedTargetDecl(
  area: AreaEnv,
  program: ProgramEnv,
  target: TypeExpr,
): { targetArea: AreaEnv; name: string; semType: SemType; decl?: RecordDecl } | undefined {
  if (target.kind !== 'named') return undefined;
  const ref = target.ref;
  if (ref.area !== undefined) {
    const targetArea = program.areas.get(ref.area.name);
    const entry = targetArea?.types.get(ref.name.name);
    if (targetArea === undefined || entry === undefined) return undefined;
    return { targetArea, name: ref.name.name, semType: entry.semType, ...(entry.decl.kind === 'RecordDecl' ? { decl: entry.decl } : {}) };
  }
  const localEntry = area.types.get(ref.name.name);
  if (localEntry !== undefined) {
    return {
      targetArea: area,
      name: ref.name.name,
      semType: localEntry.semType,
      ...(localEntry.decl.kind === 'RecordDecl' ? { decl: localEntry.decl } : {}),
    };
  }
  const imported = area.importedTypes.get(ref.name.name);
  if (imported !== undefined) {
    const targetArea = program.areas.get(imported.area);
    const entry = targetArea?.types.get(imported.name);
    if (targetArea !== undefined && entry !== undefined) {
      return { targetArea, name: imported.name, semType: entry.semType, ...(entry.decl.kind === 'RecordDecl' ? { decl: entry.decl } : {}) };
    }
  }
  return undefined;
}

interface ResolvedMixinTarget {
  readonly record: Extract<SemType, { kind: 'record' }>;
  readonly whereClauses: readonly RecordWhereClause[];
  readonly hasRefinedAlias: boolean;
}

function resolveMixinTarget(
  area: AreaEnv,
  program: ProgramEnv,
  mix: MixinRefNode,
  ownerLabel: string,
  state: MixinResolutionState,
  diags: Diagnostic[],
): ResolvedMixinTarget | undefined {
  const mixinInfo = lookupNamedMixin(mix.target, area, program);
  if (mixinInfo !== null) {
    const mKey = `${mixinInfo.targetArea.areaName}::${mixinInfo.info.name}`;
    if (state.activeMixins.has(mKey)) {
      emitRecordDeclDiag(diags, area, 'E332', mix.span, `Cyclic mixin spread involving "${mixinInfo.info.name}" in ${ownerLabel}.`);
      return undefined;
    }
    if (mixinInfo.targetArea === area && !state.resolvedMixins.has(mKey)) {
      resolveSingleMixin(mixinInfo.info, area, program, (te, ds) => resolveTypeExpr(area, program, te, ds), diags, state);
    }
    const flatFields = checkRecordSpreadTarget(mix.target, ownerLabel, area, program, diags);
    if (flatFields === null) return undefined;
    return {
      record: { kind: 'record', area: mixinInfo.targetArea.areaName, name: mixinInfo.info.name, fields: flatFields },
      whereClauses: [],
      hasRefinedAlias: false,
    };
  }

  const namedInfo = lookupNamedTargetDecl(area, program, mix.target);
  if (namedInfo !== undefined) {
    const u = unwrapType(namedInfo.semType);
    const isRecord = u.kind === 'record';
    const key = recordKey(namedInfo.targetArea.areaName, namedInfo.name);
    const createsCycle = isRecord && state.activeRecords.has(key);
    const verdict = checkRecordMixin(isRecord, createsCycle, false);
    if (verdict === 'mixin_reject_non_record') {
      emitRecordDeclDiag(
        diags,
        area,
        'E331',
        mix.span,
        `Mixin target "${namedInfo.name}" in ${ownerLabel} must be a record, got ${formatSemType(namedInfo.semType)}.`,
      );
      return undefined;
    }
    if (verdict === 'mixin_reject_cycle') {
      emitRecordDeclDiag(diags, area, 'E332', mix.span, `Cyclic record mixin involving "${namedInfo.name}" in ${ownerLabel}.`);
      return undefined;
    }
    if (namedInfo.targetArea === area && namedInfo.decl !== undefined && !state.resolvedRecords.has(key)) {
      resolveRecordDeclWithMixins(namedInfo.targetArea, program, namedInfo.decl, state, diags);
    }
  }

  const rawResolved = resolveTypeExpr(area, program, mix.target, diags);
  const aliasClauses: RecordWhereClause[] = [];
  let cur: SemType = rawResolved;
  while (cur.kind === 'refined_alias') {
    aliasClauses.push({ expr: cur.where, ownerArea: cur.area });
    cur = cur.base;
  }
  aliasClauses.reverse();

  if (cur.kind === 'error') return undefined;
  if (cur.kind !== 'record') {
    checkRecordMixin(false, false, false);
    addDiag(
      diags,
      'E331',
      fileForSpan(area, mix.span),
      mix.span,
      `Mixin target in ${ownerLabel} must be a record, got ${formatSemType(cur)}.`,
      { area: area.areaName },
    );
    return undefined;
  }

  const existingClauses = getRecordWhereClauses(cur);
  const targetClauses: RecordWhereClause[] =
    existingClauses !== undefined && existingClauses.length > 0
      ? [...existingClauses]
      : cur.where !== undefined
        ? [{ expr: cur.where, ownerArea: cur.area ?? area.areaName }]
        : [];
  targetClauses.push(...aliasClauses);

  return { record: cur, whereClauses: targetClauses, hasRefinedAlias: aliasClauses.length > 0 };
}

/** Resolves a `RecordDecl` including recursive `...MixIn` flattening, `where` conjunction, local fields, and `..rest`. */
export function resolveRecordDeclWithMixins(
  area: AreaEnv,
  program: ProgramEnv,
  decl: RecordDecl,
  state: MixinResolutionState,
  diags: Diagnostic[],
): void {
  const key = recordKey(area.areaName, decl.name.name);
  if (state.resolvedRecords.has(key) || state.activeRecords.has(key)) return;
  const entry = area.types.get(decl.name.name);
  if (entry === undefined || entry.semType.kind !== 'record') return;

  state.activeRecords.add(key);
  try {
    const recordSemType = entry.semType;
    const fields = recordSemType.fields as Map<string, SemType>;
    const localFields = new Map<string, { type: SemType; span: Span }>();
    const mixedInFields = new Map<string, SemType>();
    const whereClauses: RecordWhereClause[] = [];
    let combinedWhere: Expr | undefined;
    let propagatedRest: Extract<SemType, { kind: 'record' }>['restField'] | undefined;

    withTypeParams(area, decl.typeParams, () => {
      // Populate local field skeletons first so recursive generic mixins (`rec record Node<T> { ...LinkMixin<T>, val: T }`) see local fields.
      for (const f of decl.fields) {
        if (localFields.has(f.name.name)) {
          addDiag(
            diags,
            'E202',
            fileForSpan(area, f.name.span),
            f.name.span,
            `Duplicate field "${f.name.name}" in record "${decl.name.name}".`,
            { area: area.areaName },
          );
          continue;
        }
        const fType = resolveTypeExpr(area, program, f.type, diags);
        localFields.set(f.name.name, { type: fType, span: f.name.span });
        fields.set(f.name.name, fType);
      }

      for (const mix of decl.mixins ?? []) {
        const resolved = resolveMixinTarget(area, program, mix, `record "${decl.name.name}"`, state, diags);
        if (resolved === undefined) continue;
        const target = resolved.record;
        if (target.restField !== undefined) {
          if (propagatedRest !== undefined) {
            addDiag(
              diags,
              'E331',
              fileForSpan(area, mix.span),
              mix.span,
              `Record "${decl.name.name}" cannot inherit more than one ".." rest field (already inherited "..${propagatedRest.name}").`,
              { area: area.areaName },
            );
            continue;
          }
          propagatedRest = target.restField;
        }
        for (const [fName, fType] of target.fields) {
          if (mixedInFields.has(fName)) {
            if (checkRecordMixin(true, false, true) === 'mixin_reject_duplicate_field') {
              addDiag(
                diags,
                'E333',
                fileForSpan(area, mix.span),
                mix.span,
                `Mixed-in field "${fName}" duplicates an existing field in record "${decl.name.name}".`,
                { area: area.areaName },
              );
            }
            continue;
          }
          const localDup = localFields.get(fName);
          if (localDup !== undefined) {
            if (checkRecordMixin(true, false, true) === 'mixin_reject_duplicate_field') {
              addDiag(
                diags,
                'E333',
                fileForSpan(area, localDup.span),
                localDup.span,
                `Field "${fName}" in record "${decl.name.name}" duplicates a mixed-in field.`,
                { area: area.areaName },
              );
            }
            mixedInFields.set(fName, fType);
            continue;
          }
          mixedInFields.set(fName, fType);
        }
        for (const clause of resolved.whereClauses) {
          whereClauses.push(clause);
          combinedWhere = conjoinWhere(combinedWhere, clause.expr, decl.where?.span ?? mix.span);
        }
      }

      // Rebuild fields in canonical order: mixed-in fields first, then non-colliding local fields.
      fields.clear();
      for (const [fName, fType] of mixedInFields) fields.set(fName, fType);
      for (const [fName, info] of localFields) {
        if (!fields.has(fName)) fields.set(fName, info.type);
      }

      if (decl.restField !== undefined) {
        if (propagatedRest !== undefined) {
          addDiag(
            diags,
            'E331',
            fileForSpan(area, decl.restField.span),
            decl.restField.span,
            `Record "${decl.name.name}" cannot declare a ".." rest field when a mixin already provides "..${propagatedRest.name}".`,
            { area: area.areaName },
          );
        } else {
          resolveRecordRestField(area, program, decl.name.name, recordSemType, fields, decl.restField, diags);
        }
      } else if (propagatedRest !== undefined) {
        (recordSemType as { restField?: typeof propagatedRest }).restField = propagatedRest;
      }
    });

    if (decl.where !== undefined) {
      whereClauses.push({ expr: decl.where, ownerArea: area.areaName });
      combinedWhere = conjoinWhere(combinedWhere, decl.where, decl.where.span);
    }
    if (whereClauses.length > 0) {
      setRecordWhereClauses(recordSemType, whereClauses);
    }
    if (combinedWhere !== undefined) {
      (recordSemType as { where?: Expr }).where = combinedWhere;
    }
    state.resolvedRecords.add(key);
  } finally {
    state.activeRecords.delete(key);
  }
}

/** Expands `...MixIn` spreads into a named union variant's field list before checking local fields. */
export function expandNamedVariantMixins(
  area: AreaEnv,
  program: ProgramEnv,
  mixins: readonly MixinRefNode[],
  ownerLabel: string,
  state: MixinResolutionState,
  seenFields: Set<string>,
  mixedInFields: Set<string>,
  outFields: NamedVariantField[],
  diags: Diagnostic[],
): void {
  for (const mix of mixins) {
    const resolved = resolveMixinTarget(area, program, mix, ownerLabel, state, diags);
    if (resolved === undefined) continue;
    const target = resolved.record;
    if (target.where !== undefined || target.restField !== undefined || resolved.whereClauses.length > 0 || resolved.hasRefinedAlias) {
      addDiag(
        diags,
        'E331',
        fileForSpan(area, mix.span),
        mix.span,
        `Mixin target in ${ownerLabel} cannot carry a "where" invariant or ".." rest field.`,
        { area: area.areaName },
      );
      continue;
    }
    for (const [fName, fType] of target.fields) {
      const dup = seenFields.has(fName);
      if (checkRecordMixin(true, false, dup) === 'mixin_reject_duplicate_field') {
        addDiag(
          diags,
          'E333',
          fileForSpan(area, mix.span),
          mix.span,
          `Mixed-in field "${fName}" duplicates an existing field in ${ownerLabel}.`,
          { area: area.areaName },
        );
        continue;
      }
      seenFields.add(fName);
      mixedInFields.add(fName);
      outFields.push({ name: fName, type: fType });
    }
  }
}
