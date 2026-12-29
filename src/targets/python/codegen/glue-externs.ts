/**
 * Python 3.12+ codegen emitter for Canon 1.0 `extern fn` contracts:
 * emits named signature types (`Literal` enums/subsets, `Any` unions/records),
 * pure helper functions used by contracts, `<Area>Externs` typing `Protocol`,
 * and executable pre/post contract guard wrapper with recursive `bytes(...)`
 * defensive copying (`G02`) and zero host provider imports.
 */

import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { createGlueCodecContext } from '../../../core/glue/glue-codec-context.ts';
import { buildExternParamGuardSteps, type PureHelperDef } from '../../../core/glue/contract-expr-emit.ts';
import { formatExternTargetType, type ContractSpecPlan, type ExternTypeTable } from '../../../core/glue/contracts.ts';
import { emitExternAwareRuleLines, type ExternDependentRule } from '../../../core/glue/extern-rule-emit.ts';
import { buildPyDecimalHelpers, collectExternReferencedNamedTypes } from '../../../core/glue/extern-types.ts';
import type { SemType } from '../../../core/types.ts';

const PY_TYPE_TABLE: ExternTypeTable = {
  bool: 'bool',
  int: 'int',
  decimal: 'Decimal',
  string: 'str',
  bytes: 'bytes',
  unit: 'None',
  fallback: 'Any',
  option: inner => `${inner} | None`,
  list: inner => `list[${inner}]`,
  set: inner => `frozenset[${inner}]`,
  result: () => 'dict[str, Any]',
  map: (k, v) => `dict[${k}, ${v}]`,
  tuple: elems => (elems.length > 0 ? `tuple[${elems.join(', ')}]` : 'tuple[()]'),
  record: () => 'dict[str, Any]',
  union: name => name,
  enum: name => name,
};

const pyTypeFor = (t: SemType): string => formatExternTargetType(t, PY_TYPE_TABLE);

import { snakeToPascal } from '../../../core/naming.ts';
const toPascal = snakeToPascal;

function emitPyNamedTypes(plans: readonly ContractSpecPlan[], rules: readonly ExternDependentRule[]): readonly string[] {
  const extraTypes: SemType[] = [];
  for (const r of rules) {
    for (const p of r.params) extraTypes.push(p.type);
    extraTypes.push(r.returnType);
  }
  const named = collectExternReferencedNamedTypes(plans, extraTypes);
  const out: string[] = [];
  for (const e of named.enums) {
    const members = e.members.map(m => JSON.stringify(m)).join(', ');
    out.push(`${e.name} = Literal[${members}]`);
  }
  for (const s of named.subsets) {
    const members = s.members.map(m => JSON.stringify(m)).join(', ');
    out.push(`${s.name} = Literal[${members}]`);
  }
  for (const u of named.unions) {
    out.push(`${u.name} = dict[str, Any]`);
  }
  if (out.length > 0) out.push('');
  return out;
}

/** Shared Python guard-step emitter reused by both `extern fn` and `port` `op` wrappers. */
export function emitPyGuardStepLines(
  lines: string[],
  g: ReturnType<typeof buildExternParamGuardSteps>,
  raiseExpr: (msg: string) => string,
): void {
  for (const s of g.steps) {
    if (s.snapshotExpr !== undefined) lines.push(`        ${s.callArg} = ${s.snapshotExpr}`);
    for (const chk of s.checks) {
      lines.push(`        if not (${chk.cond}):`);
      lines.push(`            ${raiseExpr(chk.msg)}`);
    }
  }
  for (const chk of g.requiresChecks) {
    lines.push(`        if not (${chk.cond}):`);
    lines.push(`            ${raiseExpr(chk.msg)}`);
  }
}

/** Emits a host-import-free Python `<Area>Externs` Protocol and guarded wrapper. */
export function emitPythonExternsModule(
  areaName: string,
  plans: readonly ContractSpecPlan[],
  externRules: readonly ExternDependentRule[] = [],
  options?: { readonly area?: AreaEnv; readonly program?: ProgramEnv; readonly codec?: CodecOptions },
): string {
  const cls = `${toPascal(areaName)}Externs`;
  const codecCtx =
    options?.area !== undefined && options?.codec !== undefined
      ? createGlueCodecContext({ area: options.area, codec: options.codec })
      : undefined;
  const guardOpts = {
    resultErrKey: 'error' as const,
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
  const guardPlans = plans.map(plan => ({ plan, guard: buildExternParamGuardSteps(plan, 'python', guardOpts) }));
  const helpers = new Map<string, PureHelperDef>();
  let needsDecimal = false;
  for (const { guard } of guardPlans) {
    if (guard.unsupportedPredicates.length > 0) {
      throw new Error(`E824: Cannot lower contract guard(s) for Python: ${guard.unsupportedPredicates.join(', ')}`);
    }
    if (guard.usesDecimal) needsDecimal = true;
    for (const h of guard.helperDefs) helpers.set(h.fnName, h);
  }
  const namedTypeLines = emitPyNamedTypes(plans, externRules);
  const ruleLines = emitExternAwareRuleLines({
    areaName,
    rules: externRules,
    plans,
    dialect: 'python',
    typeTable: PY_TYPE_TABLE,
    ...(options?.area !== undefined ? { area: options.area } : {}),
    ...(options?.program !== undefined ? { program: options.program } : {}),
  });
  if (ruleLines.some(l => l.includes('_canon_dec_'))) needsDecimal = true;

  const lines: string[] = [
    `# Generated by Canon — ${areaName} extern fn contracts (do not edit).`,
    '# Zero host provider imports; inject implementation via Protocol.',
    'from __future__ import annotations',
    'from decimal import Decimal',
    'from typing import Any, Literal, Protocol',
    '',
    'class CanonExternContractError(RuntimeError):',
    '    code = "E506"',
    '',
    'def _deep_copy_bytes(v: Any) -> Any:',
    '    if isinstance(v, (bytes, bytearray, memoryview)):',
    '        return bytes(v)',
    '    if isinstance(v, list):',
    '        return [_deep_copy_bytes(x) for x in v]',
    '    if isinstance(v, tuple):',
    '        return tuple(_deep_copy_bytes(x) for x in v)',
    '    if isinstance(v, frozenset):',
    '        return frozenset(_deep_copy_bytes(x) for x in v)',
    '    if isinstance(v, dict):',
    '        return {_deep_copy_bytes(k): _deep_copy_bytes(val) for k, val in v.items()}',
    '    return v',
    '',
    ...(needsDecimal ? [...buildPyDecimalHelpers(), ''] : []),
    ...namedTypeLines,
  ];
  for (const h of helpers.values()) {
    const ps = h.params.map(p => `${p.name}: ${pyTypeFor(p.type)}`).join(', ');
    lines.push(`def ${h.fnName}(${ps}) -> ${pyTypeFor(h.returnType)}:`, `    return ${h.bodyExpr}`, '');
  }

  lines.push(`class ${cls}(Protocol):`);
  if (plans.length === 0) {
    lines.push('    pass', '');
  } else {
    for (const plan of plans) {
      const tp = plan.typeParams.length > 0 ? `[${plan.typeParams.join(', ')}]` : '';
      const params = ['self', ...plan.params.map(p => `${p.name}: ${pyTypeFor(p.type)}`)].join(', ');
      const asyncPrefix = plan.isAsync ? 'async ' : '';
      lines.push(`    ${asyncPrefix}def ${plan.ownerName}${tp}(${params}) -> ${pyTypeFor(plan.returnType)}: ...`);
    }
    lines.push('');
  }

  lines.push(`class _Guarded${cls}:`);
  lines.push(`    def __init__(self, raw: ${cls}) -> None:`);
  lines.push('        self._raw = raw');
  lines.push('');
  for (const { plan, guard: g } of guardPlans) {
    const tp = plan.typeParams.length > 0 ? `[${plan.typeParams.join(', ')}]` : '';
    const params = ['self', ...plan.params.map(p => `${p.name}: ${pyTypeFor(p.type)}`)].join(', ');
    const asyncPrefix = plan.isAsync ? 'async ' : '';
    const awaitPrefix = plan.isAsync ? 'await ' : '';
    lines.push(`    ${asyncPrefix}def ${plan.ownerName}${tp}(${params}) -> ${pyTypeFor(plan.returnType)}:`);
    emitPyGuardStepLines(lines, g, msg => `raise CanonExternContractError(${JSON.stringify(msg)})`);
    lines.push(`        _res = ${awaitPrefix}self._raw.${plan.ownerName}(${g.callArgs.join(', ')})`);
    if (plan.returnType.kind === 'result') {
      lines.push('        if not isinstance(_res, dict) or not isinstance(_res.get("ok"), bool):');
      lines.push(
        `            raise CanonExternContractError(${JSON.stringify(`E506: extern fn ${plan.qualifiedName} returned invalid Result shape.`)})`,
      );
    }
    for (const chk of [...g.returnChecks, ...g.ensuresChecks]) {
      lines.push(`        if not (${chk.cond}):`);
      lines.push(`            raise CanonExternContractError(${JSON.stringify(chk.msg)})`);
    }
    lines.push(g.returnSnapshotExpr !== undefined ? `        return ${g.returnSnapshotExpr}` : '        return _res');
    lines.push('');
  }

  lines.push(`def create_guarded_${areaName}_externs(raw: ${cls}) -> ${cls}:`);
  lines.push(`    if isinstance(raw, _Guarded${cls}):`);
  lines.push('        return raw');
  lines.push(`    return _Guarded${cls}(raw)`);
  lines.push('');
  lines.push(...ruleLines);
  return lines.join('\n');
}
