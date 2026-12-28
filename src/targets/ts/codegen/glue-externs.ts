/**
 * TypeScript codegen emitter for Canon 1.0 `extern fn` contracts:
 * emits named signature types (`Enum`, `Subset`, `Record`, `Union`), exact `Decimal`
 * and type-aware `Set` equality helpers, pure helper functions used by contracts,
 * `<Area>Externs` dictionary interface, and executable pre/post contract guard wrapper
 * with recursive `Bytes` defensive copying (`G02`) and zero host provider imports.
 */

import type { CodecOptions } from '../../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { buildExternParamGuardSteps, type PureHelperDef } from '../../../core/glue/contract-expr-emit.ts';
import { formatExternTargetType, type ContractSpecPlan, type ExternTypeTable } from '../../../core/glue/contracts.ts';
import { emitExternAwareRuleLines, type ExternDependentRule } from '../../../core/glue/extern-rule-emit.ts';
import {
  buildExternEnumMemberResolver,
  buildTsDecimalAndSetHelpers,
  collectExternReferencedNamedTypes,
  planExternNamedTypeImports,
  resolveExternTsCodecTable,
  type CollectedNamedTypes,
} from '../../../core/glue/extern-types.ts';
import type { SemType } from '../../../core/types.ts';

const DEFAULT_TS_TYPE_TABLE: ExternTypeTable = resolveExternTsCodecTable();

function toPascal(snake: string): string {
  return snake
    .split('_')
    .filter(s => s.length > 0)
    .map(s => s[0]!.toUpperCase() + s.slice(1))
    .join('');
}

function toCamel(snake: string): string {
  const p = toPascal(snake);
  return p.length > 0 ? p[0]!.toLowerCase() + p.slice(1) : p;
}

/** Emits standalone TypeScript declarations for a collected set of named types. */
export function emitTsNamedTypeDefs(named: CollectedNamedTypes, typeTable: ExternTypeTable = DEFAULT_TS_TYPE_TABLE): readonly string[] {
  const fmt = (t: SemType): string => formatExternTargetType(t, typeTable);
  const out: string[] = [];
  for (const e of named.enums) {
    const members = e.members.map(m => JSON.stringify(m)).join(' | ');
    out.push(`export type ${e.name} = ${members || 'never'};`);
  }
  for (const s of named.subsets) {
    const members = s.members.map(m => JSON.stringify(m)).join(' | ');
    out.push(`export type ${s.name} = ${members || 'never'};`);
  }
  for (const r of named.records) {
    if (r.name === undefined) continue;
    const fields = [...r.fields.entries()].map(([k, ft]) => `  readonly ${k}: ${fmt(ft)};`);
    out.push(`export interface ${r.name} {`, ...fields, '}');
  }
  for (const u of named.unions) {
    const parts: string[] = [];
    for (const [vName, args] of u.variants.entries()) {
      const namedF = u.namedVariants?.get(vName);
      if (namedF !== undefined && namedF.length > 0) {
        parts.push(`{ readonly tag: ${JSON.stringify(vName)}; ${namedF.map(f => `readonly ${f.name}: ${fmt(f.type)}`).join('; ')} }`);
      } else if (args.length === 0) {
        parts.push(`{ readonly tag: ${JSON.stringify(vName)} }`);
      } else if (args.length === 1) {
        parts.push(`{ readonly tag: ${JSON.stringify(vName)}; readonly value: ${fmt(args[0]!)} }`);
      } else {
        parts.push(`{ readonly tag: ${JSON.stringify(vName)}; readonly values: readonly [${args.map(fmt).join(', ')}] }`);
      }
    }
    out.push(`export type ${u.name} = ${parts.join(' | ') || 'never'};`);
  }
  if (out.length > 0) out.push('');
  return out;
}

function emitTsNamedTypes(
  plans: readonly ContractSpecPlan[],
  rules: readonly ExternDependentRule[],
  typeTable: ExternTypeTable,
  area?: AreaEnv,
  importTypesFrom?: string,
): readonly string[] {
  const extraTypes: SemType[] = [];
  for (const r of rules) {
    for (const p of r.params) extraTypes.push(p.type);
    extraTypes.push(r.returnType);
  }
  const collected = collectExternReferencedNamedTypes(plans, extraTypes);
  const { importedNames, standalone } = planExternNamedTypeImports(collected, area, importTypesFrom);
  const out: string[] = [];
  if (importedNames.length > 0 && importTypesFrom !== undefined) {
    out.push(`import type { ${importedNames.join(', ')} } from ${JSON.stringify(importTypesFrom)};`);
    out.push(`export type { ${importedNames.join(', ')} };`);
    out.push('');
  }
  out.push(...emitTsNamedTypeDefs(standalone, typeTable));
  return out;
}

export const TS_DEEP_COPY_BYTES_LINES: readonly string[] = [
  'function _deepCopyBytesVal(v: unknown): unknown {',
  '  if (v instanceof Uint8Array) return new Uint8Array(v);',
  '  if (Array.isArray(v)) return v.map(_deepCopyBytesVal);',
  '  if (v instanceof Set) return new Set([...v].map(_deepCopyBytesVal));',
  '  if (v instanceof Map) return new Map([...v.entries()].map(([k, val]) => [_deepCopyBytesVal(k), _deepCopyBytesVal(val)]));',
  '  if (v !== null && typeof v === "object") {',
  '    const out: Record<string, unknown> = {};',
  '    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = _deepCopyBytesVal(val);',
  '    return out;',
  '  }',
  '  return v;',
  '}',
  'function _deepCopyBytes<T>(v: T): T { return _deepCopyBytesVal(v) as T; }',
];

export const TS_CANON_EQ_LINES: readonly string[] = [
  'function _canonEq(a: unknown, b: unknown): boolean {',
  '  if (Object.is(a, b)) return true;',
  '  if (a instanceof Uint8Array && b instanceof Uint8Array) {',
  '    if (a.byteLength !== b.byteLength) return false;',
  '    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;',
  '    return true;',
  '  }',
  '  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => _canonEq(v, b[i]));',
  '  if (a instanceof Set && b instanceof Set) {',
  '    if (a.size !== b.size) return false;',
  '    const bs = [...b];',
  '    for (const x of a) if (!bs.some(y => _canonEq(x, y))) return false;',
  '    return true;',
  '  }',
  '  if (a instanceof Map && b instanceof Map) {',
  '    if (a.size !== b.size) return false;',
  '    const be = [...b.entries()];',
  '    for (const [ka, va] of a.entries()) if (!be.some(([kb, vb]) => _canonEq(ka, kb) && _canonEq(va, vb))) return false;',
  '    return true;',
  '  }',
  '  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {',
  '    const ka = Object.keys(a as Record<string, unknown>);',
  '    const kb = Object.keys(b as Record<string, unknown>);',
  '    return ka.length === kb.length && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && _canonEq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));',
  '  }',
  '  return false;',
  '}',
];

/** Emits a host-import-free TypeScript `<Area>Externs` interface and guarded wrapper. */
export function emitTsExternsModule(
  areaName: string,
  plans: readonly ContractSpecPlan[],
  externRules: readonly ExternDependentRule[] = [],
  options?: {
    readonly area?: AreaEnv;
    readonly program?: ProgramEnv;
    readonly codec?: CodecOptions;
    readonly importTypesFrom?: string;
    readonly enumStripPrefix?: boolean;
    readonly enumPrefixes?: Readonly<Record<string, string>>;
  },
): string {
  const iface = `${toPascal(areaName)}Externs`;
  const typeTable = resolveExternTsCodecTable(options?.codec);
  const tsTypeFor = (t: SemType): string => formatExternTargetType(t, typeTable);
  const intMode: 'bigint' | 'number' = options?.codec?.int === 'number' ? 'number' : 'bigint';
  const optionMode: 'null' | 'undefined' = options?.codec?.option === 'undefined' ? 'undefined' : 'null';
  const resolveEnumMember = buildExternEnumMemberResolver(options?.area, {
    ...(options?.enumStripPrefix !== undefined ? { enumStripPrefix: options.enumStripPrefix } : {}),
    ...(options?.enumPrefixes !== undefined ? { enumPrefixes: options.enumPrefixes } : {}),
  });
  const guardOpts = {
    ...options,
    resultErrKey: 'value' as const,
    intMode,
    optionMode,
    ...(resolveEnumMember !== undefined ? { resolveEnumMember } : {}),
  };
  const guardPlans = plans.map(plan => ({ plan, guard: buildExternParamGuardSteps(plan, 'ts', guardOpts) }));
  const ruleLines = emitExternAwareRuleLines({
    areaName,
    rules: externRules,
    plans,
    dialect: 'ts',
    typeTable,
    resultErrKey: 'value',
    intMode,
    optionMode,
    ...(resolveEnumMember !== undefined ? { resolveEnumMember } : {}),
    ...(options?.area !== undefined ? { area: options.area } : {}),
    ...(options?.program !== undefined ? { program: options.program } : {}),
  });
  const helpers = new Map<string, PureHelperDef>();
  let needsDecOrSet = false;
  for (const { guard } of guardPlans) {
    if (guard.unsupportedPredicates.length > 0) {
      throw new Error(`E824: Cannot lower contract guard(s) for TypeScript: ${guard.unsupportedPredicates.join(', ')}`);
    }
    if (guard.usesDecimal || guard.usesTypedEq) needsDecOrSet = true;
    for (const h of guard.helperDefs) helpers.set(h.fnName, h);
  }
  if (ruleLines.some(l => l.includes('_dec') || l.includes('_canonEqTyped') || l.includes('_canonSetEq'))) {
    needsDecOrSet = true;
  }

  const lines: string[] = [
    `// Generated by Canon — ${areaName} extern fn contracts (do not edit).`,
    `// Zero host provider imports; inject implementation via ${iface}.`,
    '',
    'export class CanonExternContractError extends Error {',
    '  readonly code = "E506" as const;',
    '  constructor(message: string) { super(message); this.name = "CanonExternContractError"; }',
    '}',
    '',
    ...TS_DEEP_COPY_BYTES_LINES,
    ...TS_CANON_EQ_LINES,
  ];
  if (needsDecOrSet) {
    lines.push(...buildTsDecimalAndSetHelpers());
  }
  lines.push('');
  lines.push(...emitTsNamedTypes(plans, externRules, typeTable, options?.area, options?.importTypesFrom));
  for (const h of helpers.values()) {
    const ps = h.params.map(p => `${p.name}: ${tsTypeFor(p.type)}`).join(', ');
    lines.push(`function ${h.fnName}(${ps}): ${tsTypeFor(h.returnType)} { return ${h.bodyExpr}; }`);
  }
  if (helpers.size > 0) lines.push('');

  lines.push(`export interface ${iface} {`);
  for (const plan of plans) {
    const fnName = toCamel(plan.ownerName);
    const tp = plan.typeParams.length > 0 ? `<${plan.typeParams.join(', ')}>` : '';
    const params = plan.params.map(p => `${p.name}: ${tsTypeFor(p.type)}`).join(', ');
    lines.push(`  readonly ${fnName}: ${tp}(${params}) => ${tsTypeFor(plan.returnType)};`);
  }
  lines.push('}', '');

  lines.push(`const _guarded${iface} = new WeakSet<object>();`);
  lines.push(`export function createGuarded${iface}(raw: ${iface}): ${iface} {`);
  lines.push(`  if (_guarded${iface}.has(raw as unknown as object)) return raw;`);
  lines.push(`  const _wrapped: ${iface} = {`);
  for (const { plan, guard: g } of guardPlans) {
    const fnName = toCamel(plan.ownerName);
    const tp = plan.typeParams.length > 0 ? `<${plan.typeParams.join(', ')}>` : '';
    const params = plan.params.map(p => `${p.name}: ${tsTypeFor(p.type)}`).join(', ');
    lines.push(`    ${fnName}${tp}(${params}) {`);
    for (const s of g.steps) {
      if (s.snapshotExpr !== undefined) lines.push(`      const ${s.callArg} = ${s.snapshotExpr};`);
      for (const chk of s.checks) {
        lines.push(`      if (!(${chk.cond})) throw new CanonExternContractError(${JSON.stringify(chk.msg)});`);
      }
    }
    for (const chk of g.requiresChecks) {
      lines.push(`      if (!(${chk.cond})) throw new CanonExternContractError(${JSON.stringify(chk.msg)});`);
    }
    lines.push(`      const _res = raw.${fnName}(${g.callArgs.join(', ')});`);
    if (plan.returnType.kind === 'result') {
      lines.push('      if (_res === null || typeof _res !== "object" || typeof (_res as { ok?: unknown }).ok !== "boolean") {');
      lines.push(
        `        throw new CanonExternContractError(${JSON.stringify(`E506: extern fn ${plan.qualifiedName} returned invalid Result shape.`)});`,
      );
      lines.push('      }');
    }
    for (const chk of [...g.returnChecks, ...g.ensuresChecks]) {
      lines.push(`      if (!(${chk.cond})) throw new CanonExternContractError(${JSON.stringify(chk.msg)});`);
    }
    lines.push(g.returnSnapshotExpr !== undefined ? `      return ${g.returnSnapshotExpr};` : '      return _res;');
    lines.push('    },');
  }
  lines.push('  };');
  lines.push(`  _guarded${iface}.add(_wrapped as unknown as object);`);
  lines.push('  return _wrapped;');
  lines.push('}', '');
  lines.push(...ruleLines);
  return lines.join('\n');
}
