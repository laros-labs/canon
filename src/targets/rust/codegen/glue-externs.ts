/**
 * Rust (Edition 2024, std-only) codegen emitter for Canon 1.0 `extern fn` contracts:
 * emits named signature types (`Enum`, `Subset`, `Record`, `Union`), exact `i128`
 * `Decimal` helpers, pure helper functions used by contracts, runtime-independent
 * `pub trait <Area>Externs`, and executable `Guarded<Area>Externs` returning
 * `Result<Ret, CanonExternContractError>` (`E506`) with recursive `Bytes` copying.
 */

import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { buildExternParamGuardSteps, type PureHelperDef } from '../../../core/glue/contract-expr-emit.ts';
import { formatExternTargetType, type ContractSpecPlan, type ExternTypeTable } from '../../../core/glue/contracts.ts';
import { emitExternAwareRuleLines, type ExternDependentRule } from '../../../core/glue/extern-rule-emit.ts';
import { buildRsDecimalHelpers, collectExternReferencedNamedTypes, type CollectedNamedTypes } from '../../../core/glue/extern-types.ts';
import type { SemType } from '../../../core/types.ts';

const RS_TYPE_TABLE: ExternTypeTable = {
  bool: 'bool',
  int: 'i64',
  decimal: 'String',
  string: 'String',
  bytes: 'Vec<u8>',
  unit: '()',
  fallback: 'String',
  option: inner => `Option<${inner}>`,
  list: inner => `Vec<${inner}>`,
  set: inner => `Vec<${inner}>`,
  result: (ok, err) => `Result<${ok}, ${err}>`,
  map: (k, v) => `std::collections::BTreeMap<${k}, ${v}>`,
  tuple: elems => `(${elems.join(', ')}${elems.length === 1 ? ',' : ''})`,
  record: name => name ?? 'String',
  union: name => name,
  enum: name => name,
};

const rsTypeFor = (t: SemType): string => formatExternTargetType(t, RS_TYPE_TABLE);

function toPascal(snake: string): string {
  return snake
    .split(/[_-]/)
    .filter(s => s.length > 0)
    .map(s => s[0]!.toUpperCase() + s.slice(1))
    .join('');
}

/** Emits standalone Rust Edition 2024 declarations for a collected set of named types. */
export function emitRsNamedTypeDefs(named: CollectedNamedTypes): readonly string[] {
  const out: string[] = [];
  for (const e of named.enums) {
    out.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]');
    out.push(`pub enum ${e.name} {`, ...e.members.map(m => `    ${toPascal(m)},`), '}', '');
  }
  for (const s of named.subsets) {
    out.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]');
    out.push(`pub enum ${s.name} {`, ...s.members.map(m => `    ${toPascal(m)},`), '}', '');
  }
  for (const r of named.records) {
    if (r.name === undefined) continue;
    out.push('#[derive(Debug, Clone, PartialEq, Eq)]');
    out.push(`pub struct ${r.name} {`, ...[...r.fields.entries()].map(([k, ft]) => `    pub ${k}: ${rsTypeFor(ft)},`), '}', '');
  }
  for (const u of named.unions) {
    out.push('#[derive(Debug, Clone, PartialEq, Eq)]');
    out.push(`pub enum ${u.name} {`);
    for (const [vName, args] of u.variants.entries()) {
      const namedF = u.namedVariants?.get(vName);
      if (namedF !== undefined && namedF.length > 0) {
        out.push(`    ${toPascal(vName)} { ${namedF.map(f => `${f.name}: ${rsTypeFor(f.type)}`).join(', ')} },`);
      } else if (args.length === 0) {
        out.push(`    ${toPascal(vName)},`);
      } else {
        out.push(`    ${toPascal(vName)}(${args.map(rsTypeFor).join(', ')}),`);
      }
    }
    out.push('}', '');
  }
  return out;
}

function emitRsNamedTypes(plans: readonly ContractSpecPlan[], rules: readonly ExternDependentRule[]): readonly string[] {
  const extraTypes: SemType[] = [];
  for (const r of rules) {
    for (const p of r.params) extraTypes.push(p.type);
    extraTypes.push(r.returnType);
  }
  return emitRsNamedTypeDefs(collectExternReferencedNamedTypes(plans, extraTypes));
}

/** Emits a runtime-independent std-only Rust `<Area>Externs` trait and guarded wrapper. */
export function emitRustExternsModule(
  areaName: string,
  plans: readonly ContractSpecPlan[],
  externRules: readonly ExternDependentRule[] = [],
  options?: { readonly area?: AreaEnv; readonly program?: ProgramEnv },
): string {
  const tr = `${toPascal(areaName)}Externs`;
  const guardPlans = plans.map(plan => ({ plan, guard: buildExternParamGuardSteps(plan, 'rust', options) }));
  const helpers = new Map<string, PureHelperDef>();
  let needsDecimal = false;
  for (const { guard } of guardPlans) {
    if (guard.unsupportedPredicates.length > 0) {
      throw new Error(`E824: Cannot lower contract guard(s) for Rust: ${guard.unsupportedPredicates.join(', ')}`);
    }
    if (guard.usesDecimal) needsDecimal = true;
    for (const h of guard.helperDefs) helpers.set(h.fnName, h);
  }
  const ruleLines = emitExternAwareRuleLines({
    areaName,
    rules: externRules,
    plans,
    dialect: 'rust',
    typeTable: RS_TYPE_TABLE,
    ...(options?.area !== undefined ? { area: options.area } : {}),
    ...(options?.program !== undefined ? { program: options.program } : {}),
  });
  if (ruleLines.some(l => l.includes('_canon_dec_'))) needsDecimal = true;

  const lines: string[] = [
    `// Generated by Canon — ${areaName} extern fn contracts (Edition 2024, std-only).`,
    `// Zero host provider imports; inject implementation via ${tr}.`,
    '',
    '#[derive(Debug, Clone, PartialEq, Eq)]',
    'pub struct CanonExternContractError {',
    "    pub code: &'static str,",
    '    pub message: String,',
    '}',
    '',
  ];
  if (needsDecimal) {
    lines.push(...buildRsDecimalHelpers(), '');
  }
  lines.push(...emitRsNamedTypes(plans, externRules));
  for (const h of helpers.values()) {
    const ps = h.params.map(p => `${p.name}: ${rsTypeFor(p.type)}`).join(', ');
    lines.push(`#[allow(dead_code, unused_parens)]`, `fn ${h.fnName}(${ps}) -> ${rsTypeFor(h.returnType)} { ${h.bodyExpr} }`, '');
  }
  const rsGenericParams = (plan: ContractSpecPlan, guard: ReturnType<typeof buildExternParamGuardSteps>): string => {
    if (plan.typeParams.length === 0) return '';
    const allChecks = [...guard.requiresChecks, ...guard.ensuresChecks].map(c => c.cond).join(' ');
    const needsEq = allChecks.includes('==') || allChecks.includes('!=');
    const bounds = needsEq ? 'Clone + PartialEq' : 'Clone';
    return `<${plan.typeParams.map(tp => `${tp}: ${bounds}`).join(', ')}>`;
  };
  lines.push(`pub trait ${tr} {`);
  for (const { plan, guard } of guardPlans) {
    const tp = rsGenericParams(plan, guard);
    const params = ['&self', ...plan.params.map(p => `${p.name}: ${rsTypeFor(p.type)}`)].join(', ');
    lines.push(`    fn ${plan.ownerName}${tp}(${params}) -> ${rsTypeFor(plan.returnType)};`);
  }
  lines.push('}', '');
  lines.push(`pub struct Guarded${tr}<_Impl: ${tr}> {`);
  lines.push('    raw: _Impl,');
  lines.push('}', '');
  lines.push(`#[allow(unused_parens)]`, `impl<_Impl: ${tr}> Guarded${tr}<_Impl> {`);
  lines.push('    pub fn new(raw: _Impl) -> Self { Self { raw } }');
  for (const { plan, guard: g } of guardPlans) {
    const tp = rsGenericParams(plan, g);
    const params = ['&self', ...plan.params.map(p => `${p.name}: ${rsTypeFor(p.type)}`)].join(', ');
    const ret = rsTypeFor(plan.returnType);
    lines.push(`    pub fn ${plan.ownerName}${tp}(${params}) -> Result<${ret}, CanonExternContractError> {`);
    const rsErr = (m: string) => `return Err(CanonExternContractError { code: "E506", message: ${JSON.stringify(m)}.to_string() });`;
    for (const s of g.steps) {
      if (s.snapshotExpr !== undefined) lines.push(`        let ${s.callArg} = ${s.snapshotExpr};`);
      for (const chk of s.checks) lines.push(`        if !(${chk.cond}) { ${rsErr(chk.msg)} }`);
    }
    for (const chk of g.requiresChecks) lines.push(`        if !(${chk.cond}) { ${rsErr(chk.msg)} }`);
    const callArgs =
      g.ensuresChecks.length > 0
        ? g.callArgs.map((arg, i) => {
            const pt = plan.params[i]?.type;
            if (
              pt === undefined ||
              pt.kind === 'bool' ||
              pt.kind === 'int' ||
              pt.kind === 'unit' ||
              pt.kind === 'enum' ||
              pt.kind === 'subset' ||
              (pt.kind === 'refined' && pt.base === 'int')
            ) {
              return arg;
            }
            return `${arg}.clone()`;
          })
        : g.callArgs;
    lines.push(`        let _res = self.raw.${plan.ownerName}(${callArgs.join(', ')});`);
    for (const chk of [...g.returnChecks, ...g.ensuresChecks]) lines.push(`        if !(${chk.cond}) { ${rsErr(chk.msg)} }`);
    lines.push(g.returnSnapshotExpr !== undefined ? `        Ok(${g.returnSnapshotExpr})` : '        Ok(_res)');
    lines.push('    }');
  }
  lines.push('}', '');
  lines.push(...ruleLines);
  return lines.join('\n');
}
