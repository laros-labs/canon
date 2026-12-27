/**
 * Emission routines for general TypeScript adapter factory codegen (`<area>.adapter.canon.ts`).
 */

import type { AreaEnv } from '../../../core/env.ts';
import type { IrAction, IrQuery, IrStateField } from '../../../core/ir/types.ts';
import type { SemType } from '../../../core/types.ts';
import {
  buildAdapterStateTranslatorExpr,
  buildAdapterWireValueExpr,
  createAdapterWireTranslatorCtx,
} from './adapter-factory-wire.ts';
import { tsObjPropKey, tsTypePropKey } from './app-rewrite.ts';

export interface AdapterEntityPlan {
  readonly name: string;
  readonly pascal: string;
  readonly physicalFields: readonly { readonly name: string; readonly type: SemType }[];
  readonly ghostFields: readonly { readonly name: string; readonly type: SemType }[];
  readonly allFields: readonly { readonly name: string; readonly type: SemType; readonly isGhost: boolean }[];
}

export interface AdapterEnumCodecPlan {
  readonly key: string;
  readonly tsName: string;
  readonly canonMembers: readonly string[];
  readonly wireMembers: readonly string[];
  readonly renamed: boolean;
}

export interface AdapterAreaPlan {
  readonly area: AreaEnv;
  readonly pascal: string;
  readonly atoms: readonly string[];
  readonly entities: readonly AdapterEntityPlan[];
  readonly physicalStateFields: readonly IrStateField[];
  readonly ghostStateFields: readonly IrStateField[];
  readonly hasGhostFields: boolean;
  readonly actions: readonly IrAction[];
  readonly queries: readonly IrQuery[];
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly meta: import('../../../core/app-codec.ts').AppCodecMeta;
  readonly cfg?: {
    readonly int?: 'bigint' | 'number';
    readonly bigint_types?: readonly string[];
    readonly bigint_areas?: readonly string[];
  };
  readonly enumCodecs: readonly AdapterEnumCodecPlan[];
  readonly referencedTypes: readonly { readonly tsName: string; readonly key: string; readonly sem: SemType }[];
}

export const ADAPTER_PREAMBLE_TEXT = `export type EntityHandle<Kind extends string = string> = \`\${Kind}#\${number}\`;
export type AdapterOption<T> = { readonly tag: "none" } | { readonly tag: "some"; readonly value: T };
export type AdapterResult<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly value: E };
export interface InitHandles { bind(handle: EntityHandle, realId: string): void; toReal(handle: EntityHandle): string; toSpec<K extends string>(kind: K, realId: string): EntityHandle<K> | undefined; }
export interface StepHandles { toReal(handle: EntityHandle): string; toSpec<K extends string>(kind: K, realId: string): EntityHandle<K> | undefined; created<K extends string>(kind: K, realId: string): EntityHandle<K>; chose<T>(varName: string, realValue: T): void; }
export type QueryHandles = Pick<StepHandles, "toReal" | "toSpec">;
export interface AdapterCapabilities { readonly concurrency: boolean; readonly hydrate: boolean; readonly query: boolean; }
export interface ReplayRunResult<ActionOutcome = unknown, Projected = unknown> { readonly outcomes: readonly ActionOutcome[]; readonly projection: Projected; }
export interface ReplayTwiceResult<ActionOutcome = unknown, Projected = unknown> { readonly matches: boolean; readonly first: ReplayRunResult<ActionOutcome, Projected>; readonly second: ReplayRunResult<ActionOutcome, Projected>; }`;

const RUNTIME_HELPERS_TEXT = `function _canonKey(value: unknown): string {
  if (typeof value === "bigint") return \`bigint:\${value.toString()}\`;
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return \`[\${value.map(_canonKey).join(",")}]\`;
  if (value instanceof Set) return \`Set([\${[...value].map(_canonKey).sort().join(",")}])\`;
  if (value instanceof Map) return \`Map({\${[...value.entries()].map(([k, v]) => \`\${_canonKey(k)}=>\${_canonKey(v)}\`).sort().join(",")}})\`;
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return \`{\${Object.keys(rec).sort().map(k => \`\${JSON.stringify(k)}:\${_canonKey(rec[k])}\`).join(",")}}\`;
  }
  return String(value);
}
function _createLocalHandleTable(): InitHandles & StepHandles & QueryHandles {
  const specToReal = new Map<string, string>();
  const realToSpec = new Map<string, EntityHandle>();
  const cursors = new Map<string, number>();
  const bind = (handle: EntityHandle, realId: string): void => {
    const kind = handle.split("#")[0] ?? handle;
    specToReal.set(handle, realId);
    realToSpec.set(\`\${kind}\\0\${realId}\`, handle);
  };
  return {
    bind,
    toReal: h => specToReal.get(h) ?? h,
    toSpec: <K extends string>(kind: K, realId: string) => realToSpec.get(\`\${kind}\\0\${realId}\`) as EntityHandle<K> | undefined,
    created<K extends string>(kind: K, realId: string): EntityHandle<K> {
      const next = cursors.get(kind) ?? 1;
      cursors.set(kind, next + 1);
      const h = \`\${kind}#\${next}\` as EntityHandle<K>;
      bind(h, realId);
      return h;
    },
    chose() {},
  };
}`;

export type AdapterTypeFormatter = (
  t: SemType,
  plan: AdapterAreaPlan,
  ownerArea?: string,
  useLocalAliases?: boolean,
  seenAlias?: string,
) => string;

function formatArgs(
  params: readonly { readonly name: string; readonly type: SemType }[],
  plan: AdapterAreaPlan,
  typeToTS: AdapterTypeFormatter,
): string {
  return params.map(p => `readonly ${p.name}: ${typeToTS(p.type, plan)}`).join('; ');
}

function formatOutcomeType(
  c: { readonly returnType: SemType; readonly errorType: SemType },
  plan: AdapterAreaPlan,
  typeToTS: AdapterTypeFormatter,
): string {
  const retTs = typeToTS(c.returnType, plan);
  return c.errorType.kind !== 'never' ? `AdapterResult<${retTs}, ${typeToTS(c.errorType, plan)}>` : retTs;
}

export function emitAdapterTypesAndHooks(lines: string[], plan: AdapterAreaPlan, typeToTS: AdapterTypeFormatter): void {
  for (const rt of plan.referencedTypes)
    lines.push(`export type ${rt.tsName} = ${typeToTS(rt.sem, plan, plan.area.areaName, true, rt.key)};`);
  const renamedEnums = plan.enumCodecs.filter(e => e.renamed);
  if (renamedEnums.length > 0) {
    lines.push(`export const ${plan.pascal}WireCodec = {`);
    for (const ec of renamedEnums) {
      const toW = ec.canonMembers.map((cm, i) => `${tsObjPropKey(cm)}: ${JSON.stringify(ec.wireMembers[i]!)}`).join(', ');
      const toC = ec.wireMembers.map((wm, i) => `${tsObjPropKey(wm)}: ${JSON.stringify(ec.canonMembers[i]!)}`).join(', ');
      lines.push(
        `  ${ec.tsName}: { toWire: Object.freeze({ ${toW} }) as Readonly<Record<string, string>>, toDomain: Object.freeze({ ${toC} }) as Readonly<Record<string, string>> },`,
      );
    }
    lines.push('} as const;');
  }
  for (const e of plan.entities) {
    lines.push(
      `export interface ${e.pascal}PhysicalRow { ${e.physicalFields.map(f => `readonly ${f.name}: ${typeToTS(f.type, plan)}`).join('; ')} }`,
    );
    if (e.ghostFields.length > 0) {
      lines.push(
        `export interface ${e.pascal}GhostFields { ${e.ghostFields.map(gf => `readonly ${gf.name}: ${typeToTS(gf.type, plan)}`).join('; ')} }`,
      );
      lines.push(`export type ${e.pascal}OracleRow = ${e.pascal}PhysicalRow & ${e.pascal}GhostFields;`);
    } else {
      lines.push(`export type ${e.pascal}OracleRow = ${e.pascal}PhysicalRow;`);
    }
  }
  lines.push(
    `export interface ${plan.pascal}Atoms { ${plan.atoms.map(a => `readonly ${a}: readonly EntityHandle<${JSON.stringify(a)}>[]`).join('; ')} }`,
  );
  lines.push(
    plan.physicalStateFields.length > 0
      ? `export interface ${plan.pascal}PhysicalState { ${plan.physicalStateFields.map(sf => `readonly ${sf.name}: ${typeToTS(sf.type, plan)}`).join('; ')} }`
      : `export type ${plan.pascal}PhysicalState = Record<string, never>;`,
  );
  if (plan.ghostStateFields.length > 0) {
    lines.push(
      `export interface ${plan.pascal}StateGhostFields { ${plan.ghostStateFields.map(gf => `readonly ${gf.name}: ${typeToTS(gf.type, plan)}`).join('; ')} }`,
    );
    lines.push(
      plan.physicalStateFields.length > 0
        ? `export type ${plan.pascal}StateRow = ${plan.pascal}PhysicalState & ${plan.pascal}StateGhostFields;`
        : `export type ${plan.pascal}StateRow = ${plan.pascal}StateGhostFields;`,
    );
  } else {
    lines.push(`export type ${plan.pascal}StateRow = ${plan.pascal}PhysicalState;`);
  }
  const rawEnts = plan.entities
    .map(e => `readonly ${e.name}: ReadonlyMap<EntityHandle<${JSON.stringify(e.name)}>, ${e.pascal}PhysicalRow>`)
    .join('; ');
  const projEnts = plan.entities
    .map(e => `readonly ${e.name}: ReadonlyMap<EntityHandle<${JSON.stringify(e.name)}>, ${e.pascal}OracleRow>`)
    .join('; ');
  lines.push(
    `export interface ${plan.pascal}RawProjection { readonly entities: { ${rawEnts} }; readonly state: ${plan.pascal}PhysicalState; }`,
  );
  lines.push(
    `export interface ${plan.pascal}ProjectedState { readonly entities: { ${projEnts} }; readonly state: ${plan.pascal}StateRow; }`,
  );
  lines.push(
    `export interface ${plan.pascal}OracleState extends ${plan.pascal}ProjectedState { readonly atoms: ${plan.pascal}Atoms; readonly imported?: Readonly<Record<string, unknown>>; }`,
  );
  if (plan.actions.length === 0) {
    lines.push(`export type ${plan.pascal}ActionCall = never;`, `export type ${plan.pascal}ActionOutcome = never;`);
  } else {
    lines.push(
      `export type ${plan.pascal}ActionCall =\n${plan.actions.map(a => `  | { readonly action: ${JSON.stringify(a.name)}; readonly args: { ${formatArgs(a.params, plan, typeToTS)} } }`).join('\n')};`,
    );
    lines.push(
      `export type ${plan.pascal}ActionOutcome =\n${plan.actions.map(a => `  | { readonly action: ${JSON.stringify(a.name)}; readonly result: ${formatOutcomeType(a, plan, typeToTS)} }`).join('\n')};`,
    );
  }
  if (plan.queries.length > 0) {
    lines.push(
      `export type ${plan.pascal}QueryCall =\n${plan.queries.map(q => `  | { readonly query: ${JSON.stringify(q.name)}; readonly args: { ${formatArgs(q.params, plan, typeToTS)} } }`).join('\n')};`,
    );
    lines.push(
      `export type ${plan.pascal}QueryOutcome =\n${plan.queries.map(q => `  | { readonly query: ${JSON.stringify(q.name)}; readonly result: ${formatOutcomeType(q, plan, typeToTS)} }`).join('\n')};`,
    );
  }
  if (plan.hasGhostFields) {
    lines.push(`export interface ${plan.pascal}GhostWitnesses<Driver = unknown, RawAudit = unknown> {`);
    for (const e of plan.entities) {
      if (e.ghostFields.length > 0) {
        lines.push(
          `  read${e.pascal}Ghost(row: ${e.pascal}PhysicalRow, handle: EntityHandle<${JSON.stringify(e.name)}>, audit?: RawAudit, driver?: Driver, handles?: QueryHandles): ${e.pascal}GhostFields | Promise<${e.pascal}GhostFields>;`,
        );
      }
    }
    if (plan.ghostStateFields.length > 0) {
      lines.push(
        plan.physicalStateFields.length > 0
          ? `  readStateGhost(state: ${plan.pascal}PhysicalState, audit?: RawAudit, driver?: Driver, handles?: QueryHandles): ${plan.pascal}StateGhostFields | Promise<${plan.pascal}StateGhostFields>;`
          : `  readStateGhost(audit?: RawAudit, driver?: Driver, handles?: QueryHandles): ${plan.pascal}StateGhostFields | Promise<${plan.pascal}StateGhostFields>;`,
      );
    }
    lines.push('}');
  }
  const projectReturn = plan.hasGhostFields ? `${plan.pascal}RawProjection` : `${plan.pascal}ProjectedState`;
  lines.push(`export interface ${plan.pascal}AdapterHooks<Driver, RawAudit = unknown> {`);
  lines.push(
    `  readonly name?: string;`,
    `  init(worldSeed?: number, atoms?: ${plan.pascal}Atoms, handles?: InitHandles, imported?: Readonly<Record<string, unknown>>): Driver | Promise<Driver>;`,
    `  hydrate?(driver: Driver, state: ${plan.pascal}OracleState, handles: InitHandles): void | Promise<void>;`,
  );
  lines.push(
    `  readonly actions: { ${plan.actions.map(a => `readonly ${tsTypePropKey(a.name)}: (driver: Driver, args: { ${formatArgs(a.params, plan, typeToTS)} }, handles: StepHandles) => ${formatOutcomeType(a, plan, typeToTS)} | Promise<${formatOutcomeType(a, plan, typeToTS)}>`).join('; ')} };`,
  );
  if (plan.queries.length > 0) {
    lines.push(
      `  readonly queries?: { ${plan.queries.map(q => `readonly ${tsTypePropKey(q.name)}: (driver: Driver, args: { ${formatArgs(q.params, plan, typeToTS)} }, handles: QueryHandles) => ${formatOutcomeType(q, plan, typeToTS)} | Promise<${formatOutcomeType(q, plan, typeToTS)}>`).join('; ')} };`,
    );
  }
  lines.push(`  project(driver: Driver, handles: QueryHandles, audit?: RawAudit): ${projectReturn} | Promise<${projectReturn}>;`);
  lines.push(
    `  teardown?(driver: Driver): void | Promise<void>;`,
    `  readonly capabilities?: Partial<AdapterCapabilities>;`,
    `  readonly supportsEnvActions?: boolean;`,
  );
  if (plan.hasGhostFields) lines.push(`  readonly ghostWitnesses: ${plan.pascal}GhostWitnesses<Driver, RawAudit>;`);
  lines.push('}');
}

export function emitFactoryAndReplay(lines: string[], plan: AdapterAreaPlan): void {
  const qCall = plan.queries.length > 0 ? `${plan.pascal}QueryCall` : 'never';
  const qOut = plan.queries.length > 0 ? `${plan.pascal}QueryOutcome` : 'never';
  const wCtx = createAdapterWireTranslatorCtx(plan);
  const hasRenamedEnums = wCtx.enumKeyByTypeKey.size > 0;
  const formatActionArgs = (a: IrAction): string => {
    if (!hasRenamedEnums) return 'call.args';
    const updates = a.params
      .map(p => {
        const expr = buildAdapterWireValueExpr(`call.args.${p.name}`, p.type, 'toWire', wCtx);
        return expr === `call.args.${p.name}` ? null : `${tsObjPropKey(p.name)}: ${expr}`;
      })
      .filter((x): x is string => x !== null);
    return updates.length > 0 ? `{ ...call.args, ${updates.join(', ')} }` : 'call.args';
  };
  const formatCallableResult = (expr: string, c: { readonly returnType: SemType; readonly errorType: SemType }): string => {
    if (!hasRenamedEnums) return expr;
    const sem: SemType = c.errorType.kind !== 'never' ? { kind: 'result', ok: c.returnType, err: c.errorType } : c.returnType;
    return buildAdapterWireValueExpr(expr, sem, 'toDomain', wCtx);
  };
  const hydrateStateExpr = hasRenamedEnums ? buildAdapterStateTranslatorExpr('state', 'toWire', wCtx, true) : 'state';
  const projectStateExpr = hasRenamedEnums ? buildAdapterStateTranslatorExpr('_assembled', 'toDomain', wCtx, true) : '_assembled';
  const formatQueryArgs = (q: IrQuery): string => {
    if (!hasRenamedEnums) return 'call.args';
    const updates = q.params
      .map(p => {
        const expr = buildAdapterWireValueExpr(`call.args.${p.name}`, p.type, 'toWire', wCtx);
        return expr === `call.args.${p.name}` ? null : `${tsObjPropKey(p.name)}: ${expr}`;
      })
      .filter((x): x is string => x !== null);
    return updates.length > 0 ? `{ ...call.args, ${updates.join(', ')} }` : 'call.args';
  };
  const dispatchBodyLines: string[] = [];
  if (plan.actions.length === 0) {
    dispatchBodyLines.push(
      `  const dispatch = async (driver: Driver, call: ${plan.pascal}ActionCall, handles: StepHandles): Promise<${plan.pascal}ActionOutcome> => { void driver; void handles; return call; };`,
    );
  } else {
    const cases = plan.actions
      .map(a => {
        const argsExpr = formatActionArgs(a);
        const callExpr = `await hooks.actions[${JSON.stringify(a.name)}](driver, ${argsExpr}, handles)`;
        const resExpr = formatCallableResult(callExpr, a);
        return `      case ${JSON.stringify(a.name)}: return { action: ${JSON.stringify(a.name)}, result: ${resExpr} };`;
      })
      .join('\n');
    dispatchBodyLines.push(
      `  const dispatch = async (driver: Driver, call: ${plan.pascal}ActionCall, handles: StepHandles): Promise<${plan.pascal}ActionOutcome> => {\n    switch (call.action) {\n${cases}\n    }\n  };`,
    );
  }
  const qCases =
    plan.queries.length > 0
      ? plan.queries
          .map(q => {
            const argsExpr = formatQueryArgs(q);
            const callExpr = `await hooks.queries![${JSON.stringify(q.name)}](driver, ${argsExpr}, handles)`;
            const resExpr = formatCallableResult(callExpr, q);
            return `          case ${JSON.stringify(q.name)}: return { query: ${JSON.stringify(q.name)}, result: ${resExpr} };`;
          })
          .join('\n')
      : '';
  lines.push(`export interface ${plan.pascal}SpecAdapter<Driver, RawAudit = unknown> {`);
  lines.push(`  readonly name: string; readonly supportsEnvActions?: boolean; readonly capabilities: AdapterCapabilities;`);
  lines.push(
    `  init(atoms: ${plan.pascal}Atoms, handles: InitHandles, imported?: Readonly<Record<string, unknown>>, worldSeed?: number): Promise<Driver>;`,
  );
  lines.push(`  step(driver: Driver, call: ${plan.pascal}ActionCall, handles: StepHandles): Promise<${plan.pascal}ActionOutcome>;`);
  lines.push(`  apply(driver: Driver, call: ${plan.pascal}ActionCall, handles: StepHandles): Promise<${plan.pascal}ActionOutcome>;`);
  if (plan.queries.length > 0) lines.push(`  query?(driver: Driver, call: ${qCall}, handles: QueryHandles): Promise<${qOut}>;`);
  lines.push(`  project(driver: Driver, handles: QueryHandles, audit?: RawAudit): Promise<${plan.pascal}ProjectedState>;`);
  lines.push(
    `  hydrate?(state: ${plan.pascal}OracleState, handles: InitHandles): Promise<Driver>; teardown?(driver: Driver): Promise<void>;`,
  );
  lines.push('}', RUNTIME_HELPERS_TEXT);
  if (wCtx.helperLines.length > 0) lines.push(...wCtx.helperLines);
  lines.push(
    `export function create${plan.pascal}SpecAdapter<Driver, RawAudit = unknown>(hooks: ${plan.pascal}AdapterHooks<Driver, RawAudit>): ${plan.pascal}SpecAdapter<Driver, RawAudit> {`,
  );
  lines.push(
    `  const capabilities: AdapterCapabilities = { concurrency: hooks.capabilities?.concurrency ?? false, hydrate: hooks.capabilities?.hydrate ?? (hooks.hydrate !== undefined), query: hooks.capabilities?.query ?? (${plan.queries.length > 0 ? 'hooks.queries !== undefined' : 'false'}) };`,
  );
  lines.push(...dispatchBodyLines);
  lines.push(`  const _bindAtoms = (atoms: object, handles: InitHandles): void => {
    for (const list of Object.values(atoms)) if (Array.isArray(list)) for (const h of list) {
      if (typeof h !== "string") continue;
      const kind = h.split("#")[0] ?? h;
      let alreadyBound = false;
      try {
        const real = handles.toReal(h as EntityHandle);
        if (typeof real === "string" && real.length > 0 && handles.toSpec(kind, real) === h) alreadyBound = true;
      } catch {
        alreadyBound = false;
      }
      if (!alreadyBound) handles.bind(h as EntityHandle, h);
    }
  };`);
  lines.push(
    `  return {\n    name: hooks.name ?? ${JSON.stringify(`${plan.area.areaName}-adapter`)},\n    ...(hooks.supportsEnvActions !== undefined ? { supportsEnvActions: hooks.supportsEnvActions } : {}),\n    capabilities,\n    async init(atoms, handles, imported, worldSeed) {`,
  );
  lines.push(
    `      const driver = await hooks.init(worldSeed, atoms, handles, imported);\n      _bindAtoms(atoms, handles);\n      return driver;\n    },\n    step: dispatch,\n    apply: dispatch,`,
  );
  if (plan.queries.length > 0) {
    lines.push(
      `    ...(hooks.queries !== undefined ? { async query(driver: Driver, call: ${qCall}, handles: QueryHandles): Promise<${qOut}> { switch (call.query) {\n${qCases}\n        } } } : {}),`,
    );
  }
  if (plan.hasGhostFields) {
    lines.push(`    async project(driver, handles, audit) {\n      const raw = await hooks.project(driver, handles, audit);`);
    for (const e of plan.entities) {
      lines.push(`      const ent_${e.name} = new Map<EntityHandle<${JSON.stringify(e.name)}>, ${e.pascal}OracleRow>();`);
      lines.push(
        e.ghostFields.length > 0
          ? `      for (const [h, row] of raw.entities.${e.name}) ent_${e.name}.set(h, { ...row, ...(await hooks.ghostWitnesses.read${e.pascal}Ghost(row, h, audit, driver, handles)) });`
          : `      for (const [h, row] of raw.entities.${e.name}) ent_${e.name}.set(h, { ...row });`,
      );
    }
    const stExpr =
      plan.ghostStateFields.length > 0
        ? plan.physicalStateFields.length > 0
          ? `{ ...raw.state, ...(await hooks.ghostWitnesses.readStateGhost(raw.state, audit, driver, handles)) }`
          : `await hooks.ghostWitnesses.readStateGhost(audit, driver, handles)`
        : `raw.state`;
    if (projectStateExpr !== '_assembled') {
      lines.push(
        `      const _assembled = { entities: { ${plan.entities.map(e => `${e.name}: ent_${e.name}`).join(', ')} }, state: ${stExpr} };`,
        `      return ${projectStateExpr};\n    },`,
      );
    } else {
      lines.push(
        `      return { entities: { ${plan.entities.map(e => `${e.name}: ent_${e.name}`).join(', ')} }, state: ${stExpr} };\n    },`,
      );
    }
  } else if (projectStateExpr !== '_assembled') {
    lines.push(
      `    async project(driver, handles, audit) { const _assembled = await hooks.project(driver, handles, audit); return ${projectStateExpr}; },`,
    );
  } else {
    lines.push(`    async project(driver, handles, audit) { return await hooks.project(driver, handles, audit); },`);
  }
  lines.push(
    `    ...(hooks.hydrate !== undefined ? { async hydrate(state: ${plan.pascal}OracleState, handles: InitHandles): Promise<Driver> { const driver = await hooks.init(undefined, state.atoms, handles, state.imported); _bindAtoms(state.atoms, handles); await hooks.hydrate!(driver, ${hydrateStateExpr}, handles); return driver; } } : {}),`,
  );
  lines.push(
    `    ...(hooks.teardown !== undefined ? { async teardown(driver: Driver): Promise<void> { await hooks.teardown!(driver); } } : {}),`,
  );
  lines.push(`  };\n}`);
  lines.push(`export async function replayTraceTwice<Driver, ActionCall, ActionOutcome, Projected = unknown, Atoms = Record<string, readonly EntityHandle[]>>(
  adapter: { init(atoms: Atoms, handles: InitHandles, imported?: Readonly<Record<string, unknown>>, worldSeed?: number): Promise<Driver>; apply(driver: Driver, call: ActionCall, handles: StepHandles): Promise<ActionOutcome>; project(driver: Driver, handles: QueryHandles): Promise<Projected>; teardown?(driver: Driver): Promise<void>; },
  steps: readonly ActionCall[],
  initSeed?: number,
  atoms?: Atoms,
): Promise<ReplayTwiceResult<ActionOutcome, Projected>> {
  const runOnce = async (): Promise<ReplayRunResult<ActionOutcome, Projected>> => {
    const handles = _createLocalHandleTable();
    const driver = await adapter.init((atoms ?? {}) as Atoms, handles, undefined, initSeed);
    try {
      const outcomes: ActionOutcome[] = [];
      for (const step of steps) outcomes.push(await adapter.apply(driver, step, handles));
      return { outcomes, projection: await adapter.project(driver, handles) };
    } finally {
      if (adapter.teardown !== undefined) await adapter.teardown(driver);
    }
  };
  const first = await runOnce();
  const second = await runOnce();
  return { matches: _canonKey(first) === _canonKey(second), first, second };
}`);
}
