/**
 * Canonical `mixin` declaration and `entity ...Mixin` spread checker.
 *
 * Enforces `classifyEntityMixinSpread` (`E420`, `E331`, `E332`, `E333`) and
 * flattens spread fields into host entities before `index`/`unique`/`acyclic`.
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { EntityField, TypeExpr } from '../ast.ts';
import { classifyEntityMixinSpread } from '../canon_core.rules.canon.ts';
import type { EntityMixinVerdict, SpreadHostKind, SpreadSourceKind } from '../canon_core.types.canon.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type MixinInfo, type ProgramEnv } from '../env-state.ts';
import type { SemEntityField, SemType } from '../types.ts';

function emitMixinVerdict(
  diags: Diagnostic[],
  area: AreaEnv,
  span: EntityField['span'],
  verdict: EntityMixinVerdict,
  msg: string,
): void {
  switch (verdict) {
    case 'mixin_reject_e420':
      addDiag(diags, 'E420', fileForSpan(area, span), span, msg, { area: area.areaName });
      return;
    case 'mixin_reject_e331':
      addDiag(diags, 'E331', fileForSpan(area, span), span, msg, { area: area.areaName });
      return;
    case 'mixin_reject_e332':
      addDiag(diags, 'E332', fileForSpan(area, span), span, msg, { area: area.areaName });
      return;
    case 'mixin_reject_e333':
      addDiag(diags, 'E333', fileForSpan(area, span), span, msg, { area: area.areaName });
      return;
    case 'mixin_ok':
      return;
  }
}

export interface SharedMixinCycleState {
  readonly activeRecords: Set<string>;
  readonly activeMixins: Set<string>;
  readonly resolvedMixins: Set<string>;
}

function isMixinStateful(info: MixinInfo): boolean {
  for (const f of info.fields.values()) {
    if (f.mutability === 'var' || f.isGhost) return true;
  }
  return false;
}

function hasStatefulDeclField(info: MixinInfo): boolean {
  return info.decl.fields.some(f => f.mutability === 'var' || f.isGhost === true);
}

/** Looks up a `MixinInfo` by `TypeExpr` across local, qualified, or same-name imported areas. */
export function lookupNamedMixin(
  target: TypeExpr,
  area: AreaEnv,
  program: ProgramEnv,
): { readonly targetArea: AreaEnv; readonly info: MixinInfo } | null {
  if (target.kind !== 'named') return null;
  if (target.ref.area !== undefined) {
    const targetArea = program.areas.get(target.ref.area.name);
    const info = targetArea?.mixins?.get(target.ref.name.name);
    return targetArea !== undefined && info !== undefined ? { targetArea, info } : null;
  }
  const local = area.mixins?.get(target.ref.name.name);
  if (local !== undefined) return { targetArea: area, info: local };
  const imported = area.importedMixins?.get(target.ref.name.name);
  if (imported !== undefined) {
    const impArea = program.areas.get(imported.area);
    if (impArea !== undefined) return { targetArea: impArea, info: imported };
  }
  for (const impAreaName of area.importsOnly ?? []) {
    const impArea = program.areas.get(impAreaName);
    const info = impArea?.mixins?.get(target.ref.name.name);
    if (impArea !== undefined && info !== undefined) return { targetArea: impArea, info };
  }
  return null;
}

function lookupSpreadTarget(
  target: TypeExpr,
  area: AreaEnv,
  program: ProgramEnv,
): { readonly kind: 'mixin'; readonly info: MixinInfo } | { readonly kind: 'record'; readonly fields: ReadonlyMap<string, SemType> } | null {
  if (target.kind !== 'named') return null;
  const mix = lookupNamedMixin(target, area, program);
  if (mix !== null) return { kind: 'mixin', info: mix.info };
  const targetArea = target.ref.area !== undefined ? program.areas.get(target.ref.area.name) : area;
  const recEntry = targetArea?.types.get(target.ref.name.name);
  if (recEntry?.semType.kind === 'record') return { kind: 'record', fields: recEntry.semType.fields };
  return null;
}

function classifySource(
  target: TypeExpr,
  area: AreaEnv,
  program: ProgramEnv,
): { readonly sourceKind: SpreadSourceKind; readonly resolved: ReturnType<typeof lookupSpreadTarget> } {
  const resolved = lookupSpreadTarget(target, area, program);
  if (resolved === null) return { sourceKind: 'spread_src_other', resolved: null };
  if (resolved.kind === 'record') return { sourceKind: 'spread_src_record', resolved };
  return {
    sourceKind: isMixinStateful(resolved.info) ? 'spread_src_mixin_stateful' : 'spread_src_mixin_pure',
    resolved,
  };
}

/** Validates a single `mixin` declaration and flattens nested spreads, sharing cycle state with record resolution. */
export function resolveSingleMixin(
  info: MixinInfo,
  area: AreaEnv,
  program: ProgramEnv,
  resolveFieldType: (te: TypeExpr, diags: Diagnostic[]) => SemType,
  diags: Diagnostic[],
  cycleState: SharedMixinCycleState,
): void {
  const mKey = `${area.areaName}::${info.name}`;
  if (cycleState.resolvedMixins.has(mKey) || cycleState.activeMixins.has(mKey)) return;
  cycleState.activeMixins.add(mKey);
  const out = new Map<string, SemEntityField>();

  // Validate own fields first (primary key forbidden in mixin -> E420)
  for (const f of info.decl.fields) {
    if (f.isKey) {
      const v = classifyEntityMixinSpread(true, 'spread_src_mixin_pure', 'spread_host_mixin', false, false);
      emitMixinVerdict(diags, area, f.span, v, `Mixin "${info.name}" cannot declare primary key field "${f.name.name}".`);
      continue;
    }
    if (out.has(f.name.name)) {
      const v = classifyEntityMixinSpread(false, 'spread_src_mixin_pure', 'spread_host_mixin', false, true);
      emitMixinVerdict(diags, area, f.span, v, `Duplicate field "${f.name.name}" in mixin "${info.name}".`);
      continue;
    }
    out.set(f.name.name, {
      ...(f.isGhost ? { isGhost: true } : {}),
      mutability: f.mutability,
      type: resolveFieldType(f.type, diags),
      ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
    });
  }

  // Flatten spreads
  for (const mix of info.decl.mixins ?? []) {
    const { sourceKind, resolved } = classifySource(mix.target, area, program);
    if (resolved === null) {
      const v = classifyEntityMixinSpread(false, 'spread_src_other', 'spread_host_mixin', false, false);
      emitMixinVerdict(diags, area, mix.span, v, `Spread target in mixin "${info.name}" must be a mixin or record.`);
      continue;
    }
    if (resolved.kind === 'mixin') {
      const key = `${resolved.info.area}::${resolved.info.name}`;
      if (cycleState.activeMixins.has(key)) {
        const v = classifyEntityMixinSpread(false, sourceKind, 'spread_host_mixin', true, false);
        emitMixinVerdict(diags, area, mix.span, v, `Cyclic mixin spread involving "${info.name}" and "${resolved.info.name}".`);
        continue;
      }
      const resolvedArea = program.areas.get(resolved.info.area);
      if (resolvedArea !== undefined) {
        resolveSingleMixin(resolved.info, resolvedArea, program, resolveFieldType, diags, cycleState);
      }
      for (const [fn, ft] of resolved.info.fields) {
        if (out.has(fn)) {
          const v = classifyEntityMixinSpread(false, sourceKind, 'spread_host_mixin', false, true);
          emitMixinVerdict(diags, area, mix.span, v, `Field "${fn}" from mixin "${resolved.info.name}" collides in mixin "${info.name}".`);
          continue;
        }
        out.set(fn, ft);
      }
    } else {
      const recKey = `${resolved.fields.size >= 0 ? (mix.target.kind === 'named' ? (mix.target.ref.area?.name ?? area.areaName) : area.areaName) : area.areaName}::${mix.target.kind === 'named' ? mix.target.ref.name.name : ''}`;
      if (cycleState.activeRecords.has(recKey)) {
        const v = classifyEntityMixinSpread(false, sourceKind, 'spread_host_mixin', true, false);
        emitMixinVerdict(diags, area, mix.span, v, `Cyclic spread involving mixin "${info.name}" and record "${recKey}".`);
        continue;
      }
      for (const [fn, ft] of resolved.fields) {
        if (out.has(fn)) {
          const v = classifyEntityMixinSpread(false, sourceKind, 'spread_host_mixin', false, true);
          emitMixinVerdict(diags, area, mix.span, v, `Field "${fn}" from record spread collides in mixin "${info.name}".`);
          continue;
        }
        out.set(fn, { mutability: 'static', type: ft });
      }
    }
  }

  info.fields.clear();
  for (const [k, v] of out) info.fields.set(k, v);
  cycleState.activeMixins.delete(mKey);
  cycleState.resolvedMixins.add(mKey);
}

/** Validates all `mixin` declarations in `area` and flattens nested mixin spreads. */
export function resolveAreaMixins(
  area: AreaEnv,
  program: ProgramEnv,
  resolveFieldType: (te: TypeExpr, diags: Diagnostic[]) => SemType,
  diags: Diagnostic[],
  cycleState?: SharedMixinCycleState,
): void {
  const mixins = area.mixins;
  if (mixins === undefined || mixins.size === 0) return;
  const state: SharedMixinCycleState = cycleState ?? {
    activeRecords: new Set(),
    activeMixins: new Set(),
    resolvedMixins: new Set(),
  };
  for (const info of mixins.values()) {
    resolveSingleMixin(info, area, program, resolveFieldType, diags, state);
  }
}

/** Validates a spread target inside a plain `record` (forbids stateful mixins via `E331`). */
export function checkRecordSpreadTarget(
  target: TypeExpr,
  hostName: string,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): ReadonlyMap<string, SemType> | null {
  const { resolved } = classifySource(target, area, program);
  if (resolved === null) {
    const v = classifyEntityMixinSpread(false, 'spread_src_other', 'spread_host_record', false, false);
    emitMixinVerdict(diags, area, target.span, v, `Spread target in record "${hostName}" must be a record or pure mixin.`);
    return null;
  }
  if (resolved.kind === 'mixin') {
    const srcKind: SpreadSourceKind =
      isMixinStateful(resolved.info) || hasStatefulDeclField(resolved.info) ? 'spread_src_mixin_stateful' : 'spread_src_mixin_pure';
    const v = classifyEntityMixinSpread(false, srcKind, 'spread_host_record', false, false);
    if (v !== 'mixin_ok') {
      emitMixinVerdict(diags, area, target.span, v, `Stateful mixin "${resolved.info.name}" cannot be spread into record "${hostName}".`);
      return null;
    }
    const out = new Map<string, SemType>();
    for (const [fn, ft] of resolved.info.fields) out.set(fn, ft.type);
    return out;
  }
  return resolved.fields;
}

/** Flattens `...Mixin` and `...PureRecord` spreads into an `entity`'s field map before index/unique/acyclic checks. */
export function applyEntityMixinSpreads(
  entityName: string,
  mixins: readonly { readonly target: TypeExpr; readonly span: EntityField['span'] }[] | undefined,
  fields: Map<string, SemEntityField>,
  area: AreaEnv,
  program: ProgramEnv,
  host: SpreadHostKind,
  diags: Diagnostic[],
): void {
  if (mixins === undefined || mixins.length === 0) return;
  for (const mix of mixins) {
    const { sourceKind, resolved } = classifySource(mix.target, area, program);
    if (resolved === null) {
      const v = classifyEntityMixinSpread(false, 'spread_src_other', host, false, false);
      emitMixinVerdict(diags, area, mix.span, v, `Spread target in entity "${entityName}" must be a mixin or record.`);
      continue;
    }
    if (resolved.kind === 'mixin') {
      for (const [fn, ft] of resolved.info.fields) {
        if (fields.has(fn)) {
          const v = classifyEntityMixinSpread(false, sourceKind, host, false, true);
          emitMixinVerdict(diags, area, mix.span, v, `Field "${fn}" from mixin "${resolved.info.name}" collides in entity "${entityName}".`);
          continue;
        }
        fields.set(fn, ft);
      }
    } else {
      for (const [fn, ft] of resolved.fields) {
        if (fields.has(fn)) {
          const v = classifyEntityMixinSpread(false, sourceKind, host, false, true);
          emitMixinVerdict(diags, area, mix.span, v, `Field "${fn}" from record spread collides in entity "${entityName}".`);
          continue;
        }
        fields.set(fn, { mutability: 'static', type: ft });
      }
    }
  }
}
