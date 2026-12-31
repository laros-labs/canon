/**
 * Rust (Edition 2024, std-only) codegen emitter for Canon 1.0 `extern fn` contracts:
 * emits named signature types (`Enum`, `Subset`, `Record`, `Union`), exact `i128`
 * `Decimal` helpers, pure helper functions used by contracts, runtime-independent
 * `pub trait <Area>Externs`, and executable `Guarded<Area>Externs` returning
 * `Result<Ret, CanonExternContractError>` (`E506`) with recursive `Bytes` copying.
 */

import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { createGlueCodecContext } from '../../../core/glue/glue-codec-context.ts';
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
  opaque: name => name,
};

const rsTypeFor = (t: SemType): string => formatExternTargetType(t, RS_TYPE_TABLE);

import { snakeToPascal } from '../../../core/naming.ts';
const toPascal = snakeToPascal;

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
  for (const op of named.opaques ?? []) {
    if (op.name.includes('_')) out.push('#[allow(non_camel_case_types)]');
    out.push(`pub type ${op.name} = String;`, '');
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
  options?: { readonly area?: AreaEnv; readonly program?: ProgramEnv; readonly codec?: CodecOptions },
): string {
  const tr = `${toPascal(areaName)}Externs`;
  const codecCtx =
    options?.area !== undefined && options?.codec !== undefined
      ? createGlueCodecContext({ area: options.area, codec: options.codec })
      : undefined;
  const guardOpts = {
    ...(options?.area !== undefined ? { area: options.area } : {}),
    ...(options?.program !== undefined ? { program: options.program } : {}),
    ...(codecCtx !== undefined
      ? {
          intMode: codecCtx.intMode,
          optionMode: codecCtx.optionMode,
          bytesEncoding: 'raw' as const,
          unionTagKey: codecCtx.unionTagKey,
          resultErrKey: codecCtx.resultErrKey,
          resolveFieldName: codecCtx.resolveFieldName,
          ...(codecCtx.resolveEnumMember !== undefined ? { resolveEnumMember: codecCtx.resolveEnumMember } : {}),
        }
      : {}),
  };
  const guardPlans = plans.map(plan => ({ plan, guard: buildExternParamGuardSteps(plan, 'rust', guardOpts) }));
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
  if (plans.some(p => p.isAsync)) {
    lines.push(
      'pub fn canon_block_on<F: core::future::Future>(fut: F) -> F::Output {',
      '    use std::sync::Arc;',
      '    use std::task::{Context, Poll, Wake, Waker};',
      '    use std::thread::Thread;',
      '    struct ThreadWaker(Thread);',
      '    impl Wake for ThreadWaker {',
      '        fn wake(self: Arc<Self>) { self.0.unpark(); }',
      '        fn wake_by_ref(self: &Arc<Self>) { self.0.unpark(); }',
      '    }',
      '    let waker = Waker::from(Arc::new(ThreadWaker(std::thread::current())));',
      '    let mut cx = Context::from_waker(&waker);',
      '    let mut fut = core::pin::pin!(fut);',
      '    loop {',
      '        match fut.as_mut().poll(&mut cx) {',
      '            Poll::Ready(v) => return v,',
      '            Poll::Pending => std::thread::park(),',
      '        }',
      '    }',
      '}',
      '',
    );
  }
  lines.push(...emitRsNamedTypes(plans, externRules));
  for (const h of helpers.values()) {
    const ps = h.params.map(p => `${p.name}: ${rsTypeFor(p.type)}`).join(', ');
    lines.push(`#[allow(dead_code, unused_parens)]`, `fn ${h.fnName}(${ps}) -> ${rsTypeFor(h.returnType)} { ${h.bodyExpr} }`, '');
  }
  const collectTypeParams = (t: SemType, out: Set<string>, inMapKey: boolean, seen = new Set<SemType>()): void => {
    if (seen.has(t)) return;
    seen.add(t);
    switch (t.kind) {
      case 'type_param':
        if (inMapKey) out.add(t.name);
        return;
      case 'map':
        if (inMapKey) {
          collectTypeParams(t.key, out, true, seen);
          collectTypeParams(t.value, out, true, seen);
        } else {
          // Fresh `seen` set so shared SemType nodes visited outside a map key are still traversed as keys.
          collectTypeParams(t.key, out, true, new Set());
          collectTypeParams(t.value, out, false, seen);
        }
        return;
      case 'option':
      case 'list':
      case 'set':
        collectTypeParams(t.elem, out, inMapKey, seen);
        return;
      case 'result':
        collectTypeParams(t.ok, out, inMapKey, seen);
        collectTypeParams(t.err, out, inMapKey, seen);
        return;
      case 'tuple':
        for (const el of t.elems) collectTypeParams(el, out, inMapKey, seen);
        return;
      case 'record':
        for (const ft of t.fields.values()) collectTypeParams(ft, out, inMapKey, seen);
        return;
      case 'union':
        for (const args of t.variants.values()) for (const a of args) collectTypeParams(a, out, inMapKey, seen);
        if (t.namedVariants !== undefined) {
          for (const fs of t.namedVariants.values()) for (const f of fs) collectTypeParams(f.type, out, inMapKey, seen);
        }
        return;
      case 'refined_alias':
        collectTypeParams(t.base, out, inMapKey, seen);
        return;
      default:
        return;
    }
  };
  const rsGenericParams = (plan: ContractSpecPlan, guard: ReturnType<typeof buildExternParamGuardSteps>): string => {
    if (plan.typeParams.length === 0) return '';
    const ordParams = new Set<string>();
    for (const p of plan.params) collectTypeParams(p.type, ordParams, false);
    collectTypeParams(plan.returnType, ordParams, false);
    const allChecks = [...guard.requiresChecks, ...guard.ensuresChecks].map(c => c.cond).join(' ');
    const needsEq = allChecks.includes('==') || allChecks.includes('!=');
    return `<${plan.typeParams
      .map(tp => {
        const bounds = ['Clone'];
        if (plan.isAsync) bounds.push('Send');
        if (ordParams.has(tp)) bounds.push('Ord');
        if (needsEq) bounds.push('PartialEq');
        return `${tp}: ${bounds.join(' + ')}`;
      })
      .join(', ')}>`;
  };
  lines.push(`pub trait ${tr} {`);
  for (const { plan, guard } of guardPlans) {
    const tp = rsGenericParams(plan, guard);
    const params = ['&self', ...plan.params.map(p => `${p.name}: ${rsTypeFor(p.type)}`)].join(', ');
    if (plan.isAsync) {
      lines.push(`    fn ${plan.ownerName}${tp}(${params}) -> impl core::future::Future<Output = ${rsTypeFor(plan.returnType)}> + Send;`);
    } else {
      lines.push(`    fn ${plan.ownerName}${tp}(${params}) -> ${rsTypeFor(plan.returnType)};`);
    }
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
    const asyncKw = plan.isAsync ? 'async ' : '';
    const awaitSuffix = plan.isAsync ? '.await' : '';
    lines.push(`    pub ${asyncKw}fn ${plan.ownerName}${tp}(${params}) -> Result<${ret}, CanonExternContractError> {`);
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
    lines.push(`        let _res = self.raw.${plan.ownerName}(${callArgs.join(', ')})${awaitSuffix};`);
    for (const chk of [...g.returnChecks, ...g.ensuresChecks]) lines.push(`        if !(${chk.cond}) { ${rsErr(chk.msg)} }`);
    lines.push(g.returnSnapshotExpr !== undefined ? `        Ok(${g.returnSnapshotExpr})` : '        Ok(_res)');
    lines.push('    }');
  }
  lines.push('}', '');
  lines.push(...ruleLines);
  return lines.join('\n');
}
