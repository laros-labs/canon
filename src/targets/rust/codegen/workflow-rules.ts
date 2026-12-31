/**
 * Rule resolution/inlining, state snapshot structs, and canonical `runtime-decimal.ts`
 * reuse for Rust Edition 2024 workflow codegen (`workflow-emit.ts`).
 *
 * Reuses Wave 1's `emitRustRuleBody` (`rules-cases.ts`), `isCopyRsType` / `rsParamType`
 * / `buildRustRuleFnByKey` (`types-traits.ts`), and `emitRustRuntimeBlocks` (`runtime-v09.ts`).
 */

import {
  resolveWorkflowRulePlan,
  type AreaEnv,
  type IrRule,
  type ProgramEnv,
  type SemType,
  type WorkflowDepsPlan,
  type WorkflowStateFieldRef,
} from '../../../core/emitter-sdk.ts';
import type { ParamInfo } from '../../../core/env.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import { callableKey, typeKey } from '../../../core/ir/name-tables.ts';
import { escapeRustIdent, rsAreaFileStem, rsBuildVariantMap, rsPascalName, rsSnakeName, rsStrLit, type RsCompileContext } from './context.ts';
import { ruleParamUsed } from './rules.ts';
import { emitRustRuleBody } from './rules-cases.ts';
import { emitRustRuntimeBlocks } from './runtime-v09.ts';
import { findRecursiveTypes } from './types-scc.ts';
import { classifyRsParamMode, rsParamType, type RsParamMode } from './types-traits.ts';
import { syncRsRuntimeFlags, type RustWfCtx, type RustWfRuleCallTarget } from './workflow-expr.ts';

export interface RustWorkflowRuleResolveOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly importTypesFrom?: string;
  readonly resolveCrossAreaModPath?: (ownerArea: string) => string | undefined;
  readonly isExportedFromArea?: (ownerArea: string, ruleFnName: string) => boolean;
}

export interface ResolvedRustWorkflowRules {
  readonly ruleCalls: Map<string, RustWfRuleCallTarget>;
  readonly inlineRules: {
    readonly irRule: IrRule;
    readonly ident: string;
    readonly stateFields: Map<string, WorkflowStateFieldRef>;
    readonly needsState: boolean;
  }[];
  readonly stateByRuleKey: Map<string, Map<string, WorkflowStateFieldRef>>;
  readonly areaRuleStateFields: Map<string, Map<string, WorkflowStateFieldRef>>;
}

/** Emits canonical `CanonDecimal` + `CanonRoundingMode` + `WideI256` from `runtime-decimal.ts`. */
export function emitStandaloneDecimalRuntime(lines: string[], needTimestamp: boolean, needDuration: boolean, needInterval: boolean, needWireValue: boolean): void {
  const req = new Set<string>(['CanonDecimal', 'CanonRoundingMode']);
  if (needTimestamp) req.add('CanonTimestamp');
  if (needDuration) req.add('CanonDuration');
  if (needInterval) req.add('CanonInterval');
  if (needWireValue) req.add('WireValue');
  emitRustRuntimeBlocks(lines, req, false);
}

/** Builds a Wave 1 `RsCompileContext` populated with area/program types, variants, and rule mappings. */
export function makeWorkflowRsContext(opts: {
  readonly areaName: string;
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly importTypesFrom?: string;
  readonly ruleFnByKey?: ReadonlyMap<string, string>;
  readonly ruleBorrowedParams?: ReadonlyMap<string, readonly RsParamMode[]>;
  readonly isReaderByKey?: ReadonlyMap<string, boolean>;
  readonly usedRuntimeHelpers?: Set<string>;
}): RsCompileContext {
  const area = opts.area ?? ({
    areaName: opts.areaName,
    types: new Map(),
    importedTypes: new Map(),
    callables: new Map(),
    importedCallables: new Map(),
    spec: { decls: [] },
    transitiveReadsAreas: new Set(),
  } as unknown as AreaEnv);
  const program = opts.program ?? ({
    areas: new Map([[opts.areaName, area]]),
    areaOrder: [area],
  } as unknown as ProgramEnv);

  const rsNameByKey = new Map<string, string>();
  const variantNameByKey = new Map<string, ReadonlyMap<string, string>>();
  for (const a of program.areaOrder) {
    for (const te of a.types.values()) {
      const k = typeKey(a.areaName, te.name);
      rsNameByKey.set(k, rsPascalName(te.name));
      const t = te.semType;
      if (t.kind === 'enum' || t.kind === 'lattice') {
        variantNameByKey.set(k, rsBuildVariantMap([...t.members], t.kind === 'enum' ? t.intValues : undefined));
      } else if (t.kind === 'union') {
        variantNameByKey.set(k, rsBuildVariantMap([...t.variants.keys()]));
      }
    }
  }
  const allOrderedTypes = [];
  for (const a of program.areaOrder) {
    if (!a.types || a.types.size === 0) continue;
    for (const te of a.types.values()) {
      const k = typeKey(a.areaName, te.name);
      allOrderedTypes.push({ key: k, semType: te.semType, areaName: a.areaName, origName: te.name, tsName: rsPascalName(te.name), exported: true, isAlias: te.semType.kind === 'refined_alias' });
    }
  }
  const { recursiveTypes, recursiveEdgeKeys } =
    allOrderedTypes.length > 0
      ? findRecursiveTypes(allOrderedTypes)
      : { recursiveTypes: new Set<string>(), recursiveEdgeKeys: new Set<string>() };
  const stem = rsAreaFileStem(opts.areaName);
  return {
    program,
    area,
    areaName: opts.areaName,
    rustModName: stem,
    config: {},
    codec: { int: 'number' },
    activeFeatures: new Set(['app']),
    runtimeModPath: opts.importTypesFrom?.startsWith('super::') ? 'super::_runtime' : '',
    areaImportPaths: new Map(),
    pubOnlyActive: false,
    hasGhostEntity: false,
    hasGhostState: false,
    requiresGhostWitnesses: false,
    usedRuntimeHelpers: opts.usedRuntimeHelpers ?? new Set(),
    escapedIdents: new Map(),
    rsNameByKey,
    variantNameByKey,
    ruleFnByKey: opts.ruleFnByKey ?? new Map(),
    ...(opts.ruleBorrowedParams !== undefined ? { ruleBorrowedParams: opts.ruleBorrowedParams } : {}),
    isReaderByKey: opts.isReaderByKey ?? new Map(),
    recursiveTypes,
    recursiveEdgeKeys,
    vars: new Map(),
    varTypes: new Map(),
    tmpCounter: { value: 0 },
    stripGhost: true,
    areaPrefix: stem,
    intType: 'i64',
    usedNames: new Set(),
    borrowedParams: new Map(),
  };
}

function groupBy<T>(items: Iterable<T>, keyFn: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = keyFn(item);
    const list = out.get(k) ?? [];
    list.push(item);
    out.set(k, list);
  }
  return out;
}

function ruleAliasIdent(area: string, name: string): string {
  return escapeRustIdent(`_wf_rule_${rsSnakeName(area)}_${rsSnakeName(name)}`);
}

/**
 * Resolves workflow rule calls: reuses `super::<stem>::<rule>` for exported non-reader
 * rules in family codegen mode, and inlines only private/`state_reader`/standalone rules.
 */
export function resolveRustWorkflowRules(
  areaName: string,
  allDeps: readonly WorkflowDepsPlan[],
  options: RustWorkflowRuleResolveOptions,
): ResolvedRustWorkflowRules {
  const ruleCalls = new Map<string, RustWfRuleCallTarget>();
  const importedKeys = new Set<string>();
  const rsCtx = makeWorkflowRsContext({
    areaName,
    ...(options.area !== undefined ? { area: options.area } : {}),
    ...(options.program !== undefined ? { program: options.program } : {}),
    ...(options.importTypesFrom !== undefined ? { importTypesFrom: options.importTypesFrom } : {}),
  });

  // Pass 1: reuse already-emitted `super::<stem>::<rule>` pure rules when available.
  if (options.importTypesFrom !== undefined && options.program !== undefined) {
    for (const wfDeps of allDeps) {
      for (const ref of wfDeps.rules.values()) {
        if (ref.isStateReader) continue;
        const ownerArea = ref.area || areaName;
        const key = `${ownerArea}::${ref.name}`;
        if (importedKeys.has(key)) continue;
        const modPath =
          ownerArea === areaName ? options.importTypesFrom : options.resolveCrossAreaModPath?.(ownerArea);
        if (modPath === undefined) continue;
        const fnName = escapeRustIdent(rsSnakeName(ref.name).replace(/^r#/, ''));
        const ownerEnv = options.program.areas.get(ownerArea);
        const isReader =
          ownerEnv !== undefined
            ? getOrLowerArea(ownerEnv, options.program).rules.find(r => r.name === ref.name)?.purity === 'state_reader'
            : false;
        if (isReader) continue;
        if (options.isExportedFromArea !== undefined && !options.isExportedFromArea(ownerArea, fnName)) continue;
        const paramModes = ref.argTypes.map(t => classifyRsParamMode(t, rsCtx));
        importedKeys.add(key);
        ruleCalls.set(key, {
          ident: `${modPath}::${fnName}`,
          needsState: false,
          stateKeys: [],
          paramModes,
        });
      }
    }
  }

  // Pass 2: inline remaining rules (private, `state_reader`, cross-area unexported, or standalone).
  const remainingDeps: WorkflowDepsPlan[] = allDeps.map(d => ({
    ...d,
    rules: new Map([...d.rules.entries()].filter(([k]) => !importedKeys.has(k))),
  }));
  const plan = resolveWorkflowRulePlan(areaName, remainingDeps, {
    ...(options.area !== undefined ? { area: options.area } : {}),
    ...(options.program !== undefined ? { program: options.program } : {}),
    targetLabel: 'Rust workflow codegen',
    formatAliasIdent: ruleAliasIdent,
    formatExportName: name => escapeRustIdent(rsSnakeName(name).replace(/^r#/, '')),
    throwOnMissing: true,
  });

  // Merge imported rule call targets and compute exact parameter modes for inlined rules.
  for (const [k, v] of plan.ruleCalls) {
    if (importedKeys.has(k)) continue;
    const inlineMeta = plan.inlineRules.find(ir => `${ir.irRule.area}::${ir.irRule.name}` === k);
    const paramModes = inlineMeta ? inlineMeta.irRule.params.map(p => classifyRsParamMode(p.type, rsCtx)) : undefined;
    ruleCalls.set(k, { ...v, ...(paramModes !== undefined ? { paramModes } : {}) });
  }

  const areaRuleStateFields = new Map<string, Map<string, WorkflowStateFieldRef>>();
  for (const ir of plan.inlineRules) {
    if (!ir.needsState) continue;
    const bucket = areaRuleStateFields.get(ir.irRule.area) ?? new Map<string, WorkflowStateFieldRef>();
    for (const [sk, sf] of ir.stateFields) bucket.set(sk, sf);
    areaRuleStateFields.set(ir.irRule.area, bucket);
  }
  return { ruleCalls, inlineRules: plan.inlineRules, stateByRuleKey: plan.stateByRuleKey, areaRuleStateFields };
}

export function buildRsStateFieldExprMap(
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  root = 'state',
): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of stateFields.values()) {
    out.set(f.key, `${root}.${escapeRustIdent(rsSnakeName(f.area))}.${escapeRustIdent(rsSnakeName(f.field))}`);
  }
  return out;
}

/** Emits `<Prefix><Area>State` and `<Prefix>StateSnapshot` structs for workflow state reads. */
export function emitRsStateSnapshotStructs(
  prefix: string,
  stateFields: ReadonlyMap<string, WorkflowStateFieldRef>,
  rsType: (t: SemType) => string,
  areaStructOverride?: ReadonlyMap<string, string>,
): { readonly structName: string; readonly areaStructs: Map<string, string>; readonly lines: string[] } {
  const lines: string[] = [];
  const snapFields: string[] = [];
  const areaStructs = new Map<string, string>();
  for (const [area, items] of groupBy(stateFields.values(), f => f.area)) {
    const overrideName = areaStructOverride?.get(area);
    const areaStruct = overrideName ?? `${prefix}${rsPascalName(area)}State`;
    areaStructs.set(area, areaStruct);
    if (overrideName === undefined) {
      lines.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub struct ${areaStruct} {`);
      for (const f of items) lines.push(`    pub ${escapeRustIdent(rsSnakeName(f.field))}: ${rsType(f.type)},`);
      lines.push('}', '');
    }
    snapFields.push(`    pub ${escapeRustIdent(rsSnakeName(area))}: ${areaStruct},`);
  }
  const structName = `${prefix}StateSnapshot`;
  lines.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub struct ${structName} {`, ...snapFields, '}', '');
  return { structName, areaStructs, lines };
}

/** Emits a module-private Rust function reusing Wave 1's `emitRustRuleBody` (`skips`, guards, `in_subset`, exhaustive `match`). */
export function emitInlinedRsRule(
  irRule: IrRule,
  ident: string,
  needsState: boolean,
  areaStateStruct: string | undefined,
  ctx: RustWfCtx,
  rsType: (t: SemType) => string,
): string {
  const vars = new Map<string, string>();
  const varTypes = new Map<string, SemType>();
  const borrowedParams = new Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>();
  const params: string[] = [];
  const rsParams: ParamInfo[] = [];

  if (needsState && areaStateStruct !== undefined) {
    params.push(`_state: &${areaStateStruct}`);
  }
  for (let pi = 0; pi < irRule.params.length; pi++) {
    const p = irRule.params[pi]!;
    const rawIdent = escapeRustIdent(rsSnakeName(p.name));
    const bare = rawIdent.startsWith('r#') ? rawIdent.slice(2) : rawIdent;
    const isUsed = ruleParamUsed(irRule, pi, p.name);
    const pn = isUsed ? rawIdent : bare.startsWith('_') ? bare : `_${bare}`;
    const mode = classifyRsParamMode(p.type, ctx.rsCtx);
    const pTy = rsParamType(p.type, ctx.rsCtx);
    params.push(`${pn}: ${pTy}`);
    vars.set(p.name, pn);
    varTypes.set(p.name, p.type);
    if (mode !== 'val') borrowedParams.set(pn, mode);
    rsParams.push(p);
  }

  const ruleFnByKey = new Map(ctx.rsCtx.ruleFnByKey);
  const ruleBorrowedParams = new Map(ctx.rsCtx.ruleBorrowedParams ?? []);
  const isReaderByKey = new Map(ctx.rsCtx.isReaderByKey);
  for (const [k, rc] of ctx.ruleCalls ?? []) {
    ruleFnByKey.set(k, rc.ident);
    if (rc.paramModes !== undefined) ruleBorrowedParams.set(k, rc.paramModes);
    isReaderByKey.set(k, rc.needsState);
  }

  const ruleCtx: RsCompileContext = {
    ...ctx.rsCtx,
    areaName: irRule.area,
    vars,
    varTypes,
    borrowedParams,
    ruleFnByKey,
    ruleBorrowedParams,
    isReaderByKey,
    stateVar: '_state',
    stateIsRef: true,
    tmpCounter: { value: 0 },
  };
  const retTy = rsType(irRule.returnType);
  const syncFlags = (rCtx: RsCompileContext): void => syncRsRuntimeFlags(ctx, rCtx);
  if (irRule.isRec === true && irRule.maxDepth !== undefined) {
    const bare = ident.startsWith('r#') ? ident.slice(2) : ident;
    const helperIdent = `_rec_${bare}`;
    const sccKeys = new Set((irRule.recScc ?? [irRule.name]).map(m => callableKey(irRule.area, m)));
    const recRuleFnByKey = new Map(ruleFnByKey);
    const areaRules = ctx.rsCtx.program?.areas.get(irRule.area);
    if (areaRules !== undefined && ctx.rsCtx.program !== undefined) {
      for (const m of irRule.recScc ?? [irRule.name]) {
        const mk = callableKey(irRule.area, m);
        if (mk === callableKey(irRule.area, irRule.name)) recRuleFnByKey.set(mk, bare);
      }
    }
    const recCtx: RsCompileContext = { ...ruleCtx, ruleFnByKey: recRuleFnByKey, activeRecScc: sccKeys };
    const bodyLines: string[] = [
      '    if __canon_rec_rem < 0 {',
      `        panic!(${rsStrLit(`rec rule "${irRule.name}" exceeded depth ${irRule.maxDepth}`)});`,
      '    }',
    ];
    emitRustRuleBody(bodyLines, irRule, rsParams, recCtx);
    syncFlags(recCtx);
    const fwdArgs: string[] = [];
    if (needsState && areaStateStruct !== undefined) fwdArgs.push('_state');
    for (const p of irRule.params) {
      const rId = escapeRustIdent(rsSnakeName(p.name));
      fwdArgs.push(rId);
    }
    fwdArgs.push(`${irRule.maxDepth}i32`);
    const wrapParams: string[] = [];
    if (needsState && areaStateStruct !== undefined) wrapParams.push(`_state: &${areaStateStruct}`);
    for (const p of irRule.params) wrapParams.push(`${escapeRustIdent(rsSnakeName(p.name))}: ${rsParamType(p.type, ctx.rsCtx)}`);
    const helperSig = params.length > 0 ? `${params.join(', ')}, __canon_rec_rem: i32` : '__canon_rec_rem: i32';
    return [
      `fn ${ident}(${wrapParams.join(', ')}) -> ${retTy} {`,
      `    ${helperIdent}(${fwdArgs.join(', ')})`,
      '}',
      ...(helperIdent.includes('__') ? ['#[allow(non_snake_case)]'] : []),
      `fn ${helperIdent}(${helperSig}) -> ${retTy} {`,
      ...bodyLines,
      '}',
    ].join('\n');
  }
  const bodyLines: string[] = [];
  emitRustRuleBody(bodyLines, irRule, rsParams, ruleCtx);
  syncFlags(ruleCtx);
  return [`fn ${ident}(${params.join(', ')}) -> ${retTy} {`, ...bodyLines, '}'].join('\n');
}
