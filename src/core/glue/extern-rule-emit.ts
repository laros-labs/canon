/**
 * Pure shared planner & emitter for generated app rules that transitively depend on `extern fn`s.
 * Injects `<Area>Externs` parameter and routes every extern call through the guarded wrapper
 * (`createGuarded<Area>Externs` / `create_guarded_<area>_externs` / `Guarded<Area>Externs`).
 *
 * Supports `record_lit`, `with`, `list_lit`, `set_lit`, `tuple_lit`, `map_of`, `let`,
 * `match`, `grid` bodies, constructors (`some`/`none`/`ok`/`err`), Decimal/Set ops, and
 * cross-area imported extern calls. Fails loudly with `E824` instead of silently skipping.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Expr, RuleDecl, WhenClause } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getAreaRequiredExterns } from '../checker/extern-check.ts';
import { snakeToCamel, snakeToPascal } from '../naming.ts';
import type { SemType } from '../types.ts';
import { emitContractPredicateExpr, type ContractTargetDialect } from './contract-expr-emit.ts';
import { emitPatternCond } from './contract-match-emit.ts';
import { formatExternTargetType, type ContractSpecPlan, type ExternTypeTable } from './contracts.ts';
import { tsEqShapeLiteral, inferSimpleExprType } from './extern-types.ts';

export interface ExternDependentRule {
  readonly decl: RuleDecl;
  readonly name: string;
  readonly params: readonly { readonly name: string; readonly type: SemType }[];
  readonly returnType: SemType;
  readonly requiredExterns: readonly string[];
  readonly hasCrossAreaExtern?: boolean;
}

/** Collects rules in `area` whose transitive dependencies include at least one `extern fn` (local or cross-area). */
export function collectExternDependentRules(
  area: AreaEnv,
  program: ProgramEnv,
  plans: readonly ContractSpecPlan[],
): readonly ExternDependentRule[] {
  const reqMap = getAreaRequiredExterns(area);
  const localExternNames = new Set(plans.map(p => p.ownerName));
  const out: ExternDependentRule[] = [];
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'RuleDecl') continue;
    const reqs = reqMap.get(decl.name.name);
    if (reqs === undefined || reqs.length === 0) continue;
    const entry = area.callables.get(decl.name.name);
    if (entry === undefined || entry.kind !== 'rule') continue;
    const hasLocal = reqs.some(k => k.startsWith(`${area.areaName}::`) && localExternNames.has(k.slice(area.areaName.length + 2)));
    const hasCross = reqs.some(k => !k.startsWith(`${area.areaName}::`) && k.includes('::'));
    if (!hasLocal && !hasCross) continue;
    out.push({
      decl,
      name: decl.name.name,
      params: entry.params.map(p => ({ name: p.name, type: p.type })),
      returnType: entry.returnType,
      requiredExterns: reqs,
      ...(hasCross ? { hasCrossAreaExtern: true } : {}),
    });
  }
  void program;
  return out;
}

const toPascal = snakeToPascal;
const toCamel = snakeToCamel;

interface RuleEmitCtx {
  readonly dialect: ContractTargetDialect;
  readonly externNames: ReadonlySet<string>;
  readonly crossExterns: ReadonlyMap<string, { readonly area: string; readonly name: string }>;
  readonly helperRuleNames: ReadonlySet<string>;
  readonly typeEnv: ReadonlyMap<string, SemType>;
  readonly expectedRecordName?: string;
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly resultErrKey?: 'value' | 'error';
  readonly intMode?: 'bigint' | 'number';
  readonly optionMode?: 'null' | 'undefined' | 'omit' | 'nullish';
  readonly bytesEncoding?: 'raw' | 'hex' | 'base64' | 'base64url';
  readonly resolveBytesEncoding?: (t: SemType) => 'raw' | 'hex' | 'base64' | 'base64url';
  readonly resolveEnumMember?: (enumName: string, member: string) => string;
  readonly resolveFieldName?: (name: string, ownerType?: SemType) => string;
  readonly unionTagKey?: 'kind' | 'tag';
}

function emitCasesBody(whens: readonly WhenClause[], otherwise: import('../ast.ts').Outcome | undefined, ctx: RuleEmitCtx): string | null {
  let chain: string | null = null;
  if (otherwise !== undefined && otherwise.kind === 'expr') {
    chain = emitExternAwareExprWithCtx(otherwise.expr, ctx);
    if (chain === null) return null;
  }
  for (let i = whens.length - 1; i >= 0; i--) {
    const w = whens[i]!;
    if (w.outcome.kind !== 'expr') return null;
    const cond = emitExternAwareExprWithCtx(w.condition, ctx);
    const outExpr = emitExternAwareExprWithCtx(w.outcome.expr, ctx);
    if (cond === null || outExpr === null) return null;
    if (chain === null) {
      chain = outExpr;
    } else {
      chain =
        ctx.dialect === 'ts'
          ? `((${cond}) ? (${outExpr}) : (${chain}))`
          : ctx.dialect === 'python'
            ? `((${outExpr}) if (${cond}) else (${chain}))`
            : `if ${cond} { ${outExpr} } else { ${chain} }`;
    }
  }
  return chain;
}

function emitExternAwareExprWithCtx(expr: Expr, ctx: RuleEmitCtx): string | null {
  const { dialect, externNames, crossExterns, helperRuleNames, typeEnv, area, program } = ctx;
  const rec = (e: Expr, extraEnv?: ReadonlyMap<string, SemType>): string | null =>
    emitExternAwareExprWithCtx(e, extraEnv !== undefined ? { ...ctx, typeEnv: extraEnv } : ctx);

  if (expr.kind === 'if') {
    const c = rec(expr.cond);
    const t = rec(expr.thenExpr);
    const el = rec(expr.elseExpr);
    if (c === null || t === null || el === null) return null;
    if (dialect === 'ts') return `((${c}) ? (${t}) : (${el}))`;
    if (dialect === 'python') return `((${t}) if (${c}) else (${el}))`;
    return `if ${c} { ${t} } else { ${el} }`;
  }
  if (expr.kind === 'binary') {
    const l = rec(expr.left);
    const r = rec(expr.right);
    if (l === null || r === null) return null;
    if (expr.op === 'and') return `(${l} ${dialect === 'python' ? 'and' : '&&'} ${r})`;
    if (expr.op === 'or') return `(${l} ${dialect === 'python' ? 'or' : '||'} ${r})`;
    if (expr.op === 'implies') return `((${dialect === 'python' ? 'not ' : '!'}(${l})) ${dialect === 'python' ? 'or' : '||'} (${r}))`;
    if (expr.op === '==' || expr.op === '!=') {
      if (dialect === 'ts') {
        const lt = inferSimpleExprType(expr.left, typeEnv, area, program);
        const rt = inferSimpleExprType(expr.right, typeEnv, area, program);
        const shape = tsEqShapeLiteral(lt ?? rt, undefined, ctx.resolveFieldName);
        const eq = shape !== null ? `_canonEqTyped(${l}, ${r}, ${shape})` : `_canonEq(${l}, ${r})`;
        return expr.op === '==' ? eq : `(!${eq})`;
      }
      return `(${l} ${expr.op} ${r})`;
    }
    if (expr.op === 'div') return dialect === 'python' ? `(${l} // ${r})` : `(${l} / ${r})`;
    if (
      expr.op === '+' ||
      expr.op === '-' ||
      expr.op === '*' ||
      expr.op === 'mod' ||
      expr.op === '<' ||
      expr.op === '<=' ||
      expr.op === '>' ||
      expr.op === '>='
    ) {
      const op = expr.op === 'mod' ? '%' : expr.op;
      return `(${l} ${op} ${r})`;
    }
    return null;
  }
  if (expr.kind === 'unary') {
    const op = rec(expr.operand);
    if (op === null) return null;
    if (expr.op === 'not') return dialect === 'python' ? `(not (${op}))` : `(!(${op}))`;
    return `(-(${op}))`;
  }
  const emitFields = (
    inits: readonly { readonly name: { readonly name: string }; readonly value: Expr }[],
    ownerType?: SemType,
  ): string[] | null => {
    const out: string[] = [];
    for (const f of inits) {
      const v = rec(f.value);
      if (v === null) return null;
      const wf = dialect === 'ts' && ctx.resolveFieldName !== undefined ? ctx.resolveFieldName(f.name.name, ownerType) : f.name.name;
      out.push(dialect === 'python' ? `${JSON.stringify(f.name.name)}: ${v}` : `${wf}: ${v}`);
    }
    return out;
  };
  if (expr.kind === 'record_lit') {
    const ownerT = inferSimpleExprType(expr, typeEnv, area, program);
    const fields = emitFields(expr.fields, ownerT);
    if (fields === null) return null;
    if (dialect === 'rust') {
      const typeName = expr.typeRef?.name.name ?? ctx.expectedRecordName;
      if (typeName !== undefined) return `${typeName} { ${fields.join(', ')} }`;
      return null;
    }
    return `({ ${fields.join(', ')} })`;
  }
  if (expr.kind === 'with') {
    const base = rec(expr.target);
    const ownerT = inferSimpleExprType(expr.target, typeEnv, area, program);
    const fields = emitFields(expr.fields, ownerT);
    if (base === null || fields === null) return null;
    if (dialect === 'ts') return `({ ...(${base}), ${fields.join(', ')} })`;
    if (dialect === 'python') return `{ **(${base}), ${fields.join(', ')} }`;
    return null;
  }
  if (expr.kind === 'list_lit') {
    const elems = expr.elements.map(el => rec(el));
    if (elems.some(x => x === null)) return null;
    return dialect === 'rust' ? `vec![${elems.join(', ')}]` : `[${elems.join(', ')}]`;
  }
  if (expr.kind === 'set_lit') {
    const elems = expr.elements.map(el => rec(el));
    if (elems.some(x => x === null)) return null;
    if (dialect === 'ts') return `[${elems.join(', ')}]`;
    if (dialect === 'python') return `frozenset([${elems.join(', ')}])`;
    return `vec![${elems.join(', ')}]`;
  }
  if (expr.kind === 'tuple_lit') {
    const elems = expr.elements.map(el => rec(el));
    if (elems.some(x => x === null)) return null;
    if (dialect === 'ts') return `[${elems.join(', ')}] as const`;
    return `(${elems.join(', ')}${elems.length === 1 ? ',' : ''})`;
  }
  if (expr.kind === 'map_of') {
    const entries: string[] = [];
    for (const e of expr.entries) {
      const k = rec(e.key);
      const v = rec(e.value);
      if (k === null || v === null) return null;
      if (dialect === 'ts') entries.push(`[${k}, ${v}]`);
      else if (dialect === 'python') entries.push(`${k}: ${v}`);
      else entries.push(`(${k}, ${v})`);
    }
    if (dialect === 'ts') return `new Map([${entries.join(', ')}])`;
    if (dialect === 'python') return `{${entries.join(', ')}}`;
    return `std::collections::BTreeMap::from([${entries.join(', ')}])`;
  }
  if (expr.kind === 'let') {
    const val = rec(expr.value);
    const valT = inferSimpleExprType(expr.value, typeEnv, area, program);
    const innerEnv = new Map(typeEnv);
    if (valT !== undefined) innerEnv.set(expr.name.name, valT);
    const body = rec(expr.body, innerEnv);
    if (val === null || body === null) return null;
    if (dialect === 'ts') return `(((${expr.name.name}) => (${body}))(${val}))`;
    if (dialect === 'python') return `((lambda ${expr.name.name}: (${body}))(${val}))`;
    return `{ let ${expr.name.name} = ${val}; ${body} }`;
  }
  if (expr.kind === 'match') {
    const scrut = rec(expr.scrutinee);
    if (scrut === null) return null;
    if (dialect === 'rust') {
      const arms: string[] = [];
      for (const arm of expr.arms) {
        const body = rec(arm.expr);
        if (body === null) return null;
        if (arm.pattern.kind === 'wildcard') arms.push(`_ => ${body}`);
        else if (arm.pattern.kind === 'binder') arms.push(`${arm.pattern.name.name} => ${body}`);
        else if (arm.pattern.kind === 'bool') arms.push(`${arm.pattern.value} => ${body}`);
        else return null;
      }
      return `match ${scrut} { ${arms.join(', ')} }`;
    }
    const scrutVar = '_m';
    let chain: string | null = null;
    for (let i = expr.arms.length - 1; i >= 0; i--) {
      const arm = expr.arms[i]!;
      const pRes = emitPatternCond(arm.pattern, scrutVar, dialect, {
        ...(ctx.resultErrKey !== undefined ? { resultErrKey: ctx.resultErrKey } : {}),
        ...(ctx.area !== undefined ? { area: ctx.area } : {}),
        ...(ctx.resolveEnumMember !== undefined ? { resolveEnumMember: ctx.resolveEnumMember } : {}),
        ...(ctx.unionTagKey !== undefined ? { unionTagKey: ctx.unionTagKey } : {}),
        scrutType: inferSimpleExprType(expr.scrutinee, typeEnv, area, program),
      });
      if (pRes === null) return null;
      let armBody = rec(arm.expr);
      if (armBody === null) return null;
      if (pRes.bindings.length > 0) {
        const params = pRes.bindings.map(([b]) => b).join(', ');
        const args = pRes.bindings.map(([, ex]) => ex).join(', ');
        armBody = dialect === 'ts' ? `(((${params}) => (${armBody}))(${args}))` : `((lambda ${params}: (${armBody}))(${args}))`;
      }
      if (chain === null) {
        chain = armBody;
      } else {
        chain = dialect === 'ts' ? `((${pRes.cond}) ? (${armBody}) : (${chain}))` : `((${armBody}) if (${pRes.cond}) else (${chain}))`;
      }
    }
    if (chain === null) return null;
    return dialect === 'ts' ? `(((${scrutVar}) => (${chain}))(${scrut}))` : `((lambda ${scrutVar}: (${chain}))(${scrut}))`;
  }
  if (expr.kind === 'call' && expr.callee.kind === 'ref') {
    const segs = expr.callee.name.segments;
    const rawName = segs[segs.length - 1]!.name;
    const qualName = segs.map(s => s.name).join('::');
    const args = expr.args.map(a => rec(a));
    if (args.some(a => a === null)) return null;
    if (rawName === 'some' && args.length === 1) {
      return dialect === 'rust' ? `Some(${args[0]!})` : args[0]!;
    }
    if (rawName === 'ok' && args.length === 1) {
      if (dialect === 'ts') return `{ ok: true, value: ${args[0]!} }`;
      if (dialect === 'python') return `{"ok": True, "value": ${args[0]!}}`;
      return `Ok(${args[0]!})`;
    }
    if (rawName === 'err' && args.length === 1) {
      const errKey = ctx.resultErrKey ?? 'error';
      if (dialect === 'ts') return `{ ok: false, ${errKey}: ${args[0]!} }`;
      if (dialect === 'python') return `{"ok": False, "error": ${args[0]!}}`;
      return `Err(${args[0]!})`;
    }
    if (externNames.has(rawName)) {
      const fnId = dialect === 'ts' ? toCamel(rawName) : rawName;
      return dialect === 'rust' ? `_g.${fnId}(${args.join(', ')})?` : `_g.${fnId}(${args.join(', ')})`;
    }
    const cross = crossExterns.get(qualName) ?? crossExterns.get(rawName);
    if (cross !== undefined) {
      const fnId = dialect === 'ts' ? toCamel(cross.name) : cross.name;
      return dialect === 'rust' ? `_g_${cross.area}.${fnId}(${args.join(', ')})?` : `_g_${cross.area}.${fnId}(${args.join(', ')})`;
    }
    if (helperRuleNames.has(rawName)) {
      const fnId = dialect === 'ts' ? toCamel(rawName) : rawName;
      const withExt = [...args, '_g'];
      return dialect === 'rust' ? `${fnId}(${withExt.join(', ')})?` : `${fnId}(${withExt.join(', ')})`;
    }
    return emitContractPredicateExpr(expr, dialect, undefined, undefined, {
      typeEnv,
      area,
      program,
      ...(ctx.resultErrKey !== undefined ? { resultErrKey: ctx.resultErrKey } : {}),
      ...(ctx.intMode !== undefined ? { intMode: ctx.intMode } : {}),
      ...(ctx.optionMode !== undefined ? { optionMode: ctx.optionMode } : {}),
      ...(ctx.bytesEncoding !== undefined ? { bytesEncoding: ctx.bytesEncoding } : {}),
      ...(ctx.resolveBytesEncoding !== undefined ? { resolveBytesEncoding: ctx.resolveBytesEncoding } : {}),
      ...(ctx.resolveEnumMember !== undefined ? { resolveEnumMember: ctx.resolveEnumMember } : {}),
      ...(ctx.resolveFieldName !== undefined ? { resolveFieldName: ctx.resolveFieldName } : {}),
      ...(ctx.unionTagKey !== undefined ? { unionTagKey: ctx.unionTagKey } : {}),
    });
  }
  if (expr.kind === 'paren') {
    const inner = rec(expr.inner);
    return inner !== null ? `(${inner})` : null;
  }
  return emitContractPredicateExpr(expr, dialect, undefined, undefined, {
    typeEnv,
    area,
    program,
    ...(ctx.resultErrKey !== undefined ? { resultErrKey: ctx.resultErrKey } : {}),
    ...(ctx.intMode !== undefined ? { intMode: ctx.intMode } : {}),
    ...(ctx.optionMode !== undefined ? { optionMode: ctx.optionMode } : {}),
    ...(ctx.bytesEncoding !== undefined ? { bytesEncoding: ctx.bytesEncoding } : {}),
    ...(ctx.resolveBytesEncoding !== undefined ? { resolveBytesEncoding: ctx.resolveBytesEncoding } : {}),
    ...(ctx.resolveEnumMember !== undefined ? { resolveEnumMember: ctx.resolveEnumMember } : {}),
    ...(ctx.resolveFieldName !== undefined ? { resolveFieldName: ctx.resolveFieldName } : {}),
    ...(ctx.unionTagKey !== undefined ? { unionTagKey: ctx.unionTagKey } : {}),
  });
}

/** Lowers a rule body expression with extern calls dispatched via `_g` and helper calls forwarding `_g`. */
export function emitExternAwareRuleExpr(
  expr: Expr,
  dialect: ContractTargetDialect,
  externNames: ReadonlySet<string>,
  helperRuleNames: ReadonlySet<string>,
  crossExterns: ReadonlyMap<string, { readonly area: string; readonly name: string }> = new Map(),
  typeEnv: ReadonlyMap<string, SemType> = new Map(),
  area?: AreaEnv,
  program?: ProgramEnv,
): string | null {
  return emitExternAwareExprWithCtx(expr, {
    dialect,
    externNames,
    crossExterns,
    helperRuleNames,
    typeEnv,
    ...(area !== undefined ? { area } : {}),
    ...(program !== undefined ? { program } : {}),
  });
}

/** Emits target-specific rule wrappers with injected `<Area>Externs` parameter (fails loudly with `E824` if unlowerable). */
export function emitExternAwareRuleLines(params: {
  readonly areaName: string;
  readonly rules: readonly ExternDependentRule[];
  readonly plans: readonly ContractSpecPlan[];
  readonly dialect: ContractTargetDialect;
  readonly typeTable: ExternTypeTable;
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly resultErrKey?: 'value' | 'error';
  readonly intMode?: 'bigint' | 'number';
  readonly optionMode?: 'null' | 'undefined' | 'omit' | 'nullish';
  readonly bytesEncoding?: 'raw' | 'hex' | 'base64' | 'base64url';
  readonly resolveBytesEncoding?: (t: SemType) => 'raw' | 'hex' | 'base64' | 'base64url';
  readonly resolveEnumMember?: (enumName: string, member: string) => string;
  readonly resolveFieldName?: (name: string, ownerType?: SemType) => string;
  readonly unionTagKey?: 'kind' | 'tag';
}): readonly string[] {
  const {
    areaName,
    rules,
    plans,
    dialect,
    typeTable,
    area,
    program,
    resultErrKey,
    intMode,
    optionMode,
    bytesEncoding,
    resolveBytesEncoding,
    resolveEnumMember,
    resolveFieldName,
    unionTagKey,
  } = params;
  if (rules.length === 0) return [];
  const externNames = new Set(plans.map(p => p.ownerName));
  const helperNames = new Set(rules.map(r => r.name));
  const iface = `${toPascal(areaName)}Externs`;
  const lines: string[] = [];

  const asyncQualified = new Set(plans.filter(p => p.isAsync === true).map(p => p.qualifiedName));
  if (program !== undefined) {
    for (const [otherName, otherArea] of program.areas) {
      for (const d of otherArea.spec.decls) {
        if (d.kind === 'ExternFnDecl' && d.isAsync === true) {
          asyncQualified.add(`${otherName}::${d.name.name}`);
        }
      }
    }
  }
  for (const r of rules) {
    for (const req of r.requiredExterns) {
      if (asyncQualified.has(req)) {
        throw new Error(`E824: Cannot lower async extern "${req}" into synchronous rule "${areaName}::${r.name}".`);
      }
    }
    const crossExterns = new Map<string, { readonly area: string; readonly name: string }>();
    const crossAreas = new Set<string>();
    for (const req of r.requiredExterns) {
      const [ra, rn] = req.split('::');
      if (ra !== undefined && rn !== undefined && ra !== areaName) {
        crossExterns.set(req, { area: ra, name: rn });
        crossExterns.set(rn, { area: ra, name: rn });
        crossAreas.add(ra);
      }
    }
    const typeEnv = new Map<string, SemType>();
    for (const p of r.params) typeEnv.set(p.name, p.type);
    const ctx: RuleEmitCtx = {
      dialect,
      externNames,
      crossExterns,
      helperRuleNames: helperNames,
      typeEnv,
      ...(r.returnType.kind === 'record' && r.returnType.name !== undefined ? { expectedRecordName: r.returnType.name } : {}),
      ...(area !== undefined ? { area } : {}),
      ...(program !== undefined ? { program } : {}),
      ...(resultErrKey !== undefined ? { resultErrKey } : {}),
      ...(intMode !== undefined ? { intMode } : {}),
      ...(optionMode !== undefined ? { optionMode } : {}),
      ...(bytesEncoding !== undefined ? { bytesEncoding } : {}),
      ...(resolveBytesEncoding !== undefined ? { resolveBytesEncoding } : {}),
      ...(resolveEnumMember !== undefined ? { resolveEnumMember } : {}),
      ...(resolveFieldName !== undefined ? { resolveFieldName } : {}),
      ...(unionTagKey !== undefined ? { unionTagKey } : {}),
    };

    let body: string | null = null;
    if (r.decl.body.kind === 'expr') {
      body = emitExternAwareExprWithCtx(r.decl.body.expr, ctx);
    } else if (r.decl.body.kind === 'cases') {
      body = emitCasesBody(r.decl.body.whens, r.decl.body.otherwise, ctx);
    }
    if (body === null) {
      throw new Error(
        `E824: Cannot lower extern-dependent rule "${areaName}::${r.name}" for ${dialect} (refusing to silently drop wrapper).`,
      );
    }

    const ret = formatExternTargetType(r.returnType, typeTable);
    const sortedCrossAreas = [...crossAreas].sort();
    if (dialect === 'ts') {
      const ps = r.params.map(p => `${p.name}: ${formatExternTargetType(p.type, typeTable)}`);
      ps.push(`externs: ${iface}`);
      for (const ca of sortedCrossAreas) ps.push(`_g_${ca}: ${toPascal(ca)}Externs`);
      lines.push(`export function ${toCamel(r.name)}(${ps.join(', ')}): ${ret} {`);
      lines.push(`  const _g = createGuarded${iface}(externs);`);
      lines.push(`  return ${body};`);
      lines.push('}', '');
    } else if (dialect === 'python') {
      const ps = r.params.map(p => `${p.name}: ${formatExternTargetType(p.type, typeTable)}`);
      ps.push(`externs: ${iface}`);
      for (const ca of sortedCrossAreas) ps.push(`_g_${ca}: ${toPascal(ca)}Externs`);
      lines.push(`def ${r.name}(${ps.join(', ')}) -> ${ret}:`);
      lines.push(`    _g = create_guarded_${areaName}_externs(externs)`);
      lines.push(`    return ${body}`);
      lines.push('');
    } else {
      const ps = r.params.map(p => `${p.name}: ${formatExternTargetType(p.type, typeTable)}`);
      const tParams = [`T: ${iface}`, ...sortedCrossAreas.map((ca, i) => `C${i}: ${toPascal(ca)}Externs`)];
      const crossRefArgs = sortedCrossAreas.map((ca, i) => `_g_${ca}: &Guarded${toPascal(ca)}Externs<C${i}>`);
      const crossValArgs = sortedCrossAreas.map((ca, i) => `_g_${ca}: C${i}`);
      const crossPass = sortedCrossAreas.map(ca => `&_g_${ca}`);
      lines.push(
        `fn _${r.name}_impl<${tParams.join(', ')}>(${[...ps, `_g: &Guarded${iface}<T>`, ...crossRefArgs].join(', ')}) -> Result<${ret}, CanonExternContractError> {`,
      );
      const patchedImpl = body.replace(/\b([a-z_][a-z0-9_]*)\(([^)]*), _g\)\?/g, (m, fn: string, a: string) =>
        helperNames.has(fn) ? `_${fn}_impl(${a}, _g)?` : m,
      );
      lines.push(`    Ok(${patchedImpl})`);
      lines.push('}');
      lines.push(
        `pub fn ${r.name}<${tParams.join(', ')}>(${[...ps, `externs: T`, ...crossValArgs].join(', ')}) -> Result<${ret}, CanonExternContractError> {`,
      );
      lines.push(`    let _g = Guarded${iface}::new(externs);`);
      for (const ca of sortedCrossAreas) {
        lines.push(`    let _g_${ca} = Guarded${toPascal(ca)}Externs::new(_g_${ca});`);
      }
      lines.push(`    _${r.name}_impl(${[...r.params.map(p => p.name), '&_g', ...crossPass].join(', ')})`);
      lines.push('}', '');
    }
  }
  return lines;
}
