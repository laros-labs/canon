/**
 * Rust Edition 2024 workflow type system and expression lowering delegating
 * directly to Wave 1's `emitRustExpr`, `emitOwnedRustExpr`, `compileRustPatAlts`,
 * and `isCopyRsType` so workflows share identical semantics and clean output.
 */

import { callableKey } from '../../../core/ir/name-tables.ts';
import { unwrapType, type IrExpr, type IrPat, type SemType } from '../../../core/emitter-sdk.ts';
import { escapeRustIdent, rsPascalName, rsSnakeName, type RsCompileContext } from './context.ts';
import { emitRustExpr } from './expr.ts';
import { emitOwnedRustExpr, emitBorrowedArgForMode, stripOuterParens } from './expr-ownership.ts';
import { compileRustPatAlts } from './patterns.ts';
import { anonRecordKey } from './types-anon.ts';
import { isCopyRsType, type RsParamMode } from './types-traits.ts';

export interface RustWfRecordDef {
  readonly name: string;
  readonly ownerKey?: string;
  readonly fields: readonly { readonly name: string; readonly type: SemType }[];
}

export interface RustWfEnumDef {
  readonly name: string;
  readonly members: readonly string[];
}

export interface RustWfUnionDef {
  readonly name: string;
  readonly ownerKey?: string;
  readonly variants: readonly {
    readonly name: string;
    readonly args: readonly SemType[];
    readonly namedFields?: readonly { readonly name: string; readonly type: SemType }[];
  }[];
}

export interface RustWfRuleCallTarget {
  readonly ident: string;
  readonly needsState: boolean;
  readonly stateKeys: readonly string[];
  readonly paramModes?: readonly RsParamMode[];
}

export interface RustWfCtx {
  readonly wfPascal: string;
  readonly vars: ReadonlyMap<string, string>;
  readonly varTypes: ReadonlyMap<string, SemType>;
  readonly rsCtx: RsCompileContext;
  readonly importTypesFrom?: string;
  readonly resolveCrossAreaModPath?: (ownerArea: string) => string | undefined;
  readonly defaultArea?: string;
  readonly stateFields?: ReadonlyMap<string, string>;
  readonly stateVarRoot?: string;
  readonly areaStateExprs?: ReadonlyMap<string, string>;
  readonly ruleCalls?: ReadonlyMap<string, RustWfRuleCallTarget>;
  readonly recordByKey: Map<string, RustWfRecordDef>;
  readonly records: RustWfRecordDef[];
  readonly enumByKey: Map<string, RustWfEnumDef>;
  readonly enums: RustWfEnumDef[];
  readonly unionByKey: Map<string, RustWfUnionDef>;
  readonly unions: RustWfUnionDef[];
  usesDecimal: boolean;
  usesRoundingMode: boolean;
  usesTimestamp: boolean;
  usesDuration: boolean;
  usesInterval: boolean;
  usesWireValue: boolean;
  nextRecId: number;
}

/** Recursively encodes full `SemType` structure so distinct anonymous records never collide. */
export function recordShapeKey(rec: Extract<SemType, { kind: 'record' }>): string {
  const entries = [...rec.fields.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return entries.map(([k, v]) => `${k}:${semTypeKey(v, new Set())}`).join(',');
}

function semTypeKey(t: SemType, seen: Set<SemType>): string {
  if (seen.has(t)) return 'rec';
  seen.add(t);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool': case 'int': case 'string': case 'bytes': case 'unit':
    case 'atom': case 'entity': case 'never': case 'error':
      return u.kind;
    case 'decimal': return `decimal(${u.precision},${u.scale})`;
    case 'option': return `opt<${semTypeKey(u.elem, seen)}>`;
    case 'list': return `list<${semTypeKey(u.elem, seen)}>`;
    case 'set': return `set<${semTypeKey(u.elem, seen)}>`;
    case 'map': return `map<${semTypeKey(u.key, seen)},${semTypeKey(u.value, seen)}>`;
    case 'result': return `res<${semTypeKey(u.ok, seen)},${semTypeKey(u.err, seen)}>`;
    case 'tuple': return `tup<${u.elems.map(e => semTypeKey(e, seen)).join(';')}>`;
    case 'enum': case 'subset': case 'lattice': case 'union':
      return `${u.kind}:${u.area}::${u.name}`;
    case 'record': {
      if (u.name !== undefined) return `rec:${u.area ?? ''}::${u.name}`;
      const fs = [...u.fields.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      return `{${fs.map(([k, v]) => `${k}:${semTypeKey(v, seen)}`).join(',')}}`;
    }
    default: return u.kind;
  }
}

export function rsWfType(t: SemType, ctx: RustWfCtx): string {
  const qual = (area: string | undefined, name: string): string => {
    if (ctx.importTypesFrom !== undefined && area !== undefined && area !== '' && area !== ctx.defaultArea) {
      const mod = ctx.resolveCrossAreaModPath?.(area);
      if (mod !== undefined) return `${mod}::${name}`;
    }
    return name;
  };
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool': return 'bool';
    case 'int': return 'i64';
    case 'refined': return u.base === 'int' ? 'i64' : 'String';
    case 'refined_alias':
      if (ctx.importTypesFrom !== undefined && u.name) return qual(u.area, rsPascalName(u.name));
      return rsWfType(u.base, ctx);
    case 'decimal':
      ctx.usesDecimal = true;
      return 'CanonDecimal';
    case 'timestamp':
      ctx.usesTimestamp = true;
      return 'CanonTimestamp';
    case 'duration':
      ctx.usesDuration = true;
      return 'CanonDuration';
    case 'interval':
      ctx.usesInterval = true;
      return `CanonInterval<${rsWfType(u.elem, ctx)}>`;
    case 'opaque':
      if (ctx.importTypesFrom !== undefined && u.name) {
        return qual(u.area, u.name.includes('__') ? u.name : rsPascalName(u.name));
      }
      ctx.usesWireValue = true;
      return 'WireValue';
    case 'string': case 'atom': case 'entity': return 'String';
    case 'bytes': return 'Vec<u8>';
    case 'unit': return '()';
    case 'option': return `Option<${rsWfType(u.elem, ctx)}>`;
    case 'list': return `Vec<${rsWfType(u.elem, ctx)}>`;
    case 'set': return `BTreeSet<${rsWfType(u.elem, ctx)}>`;
    case 'map': return `BTreeMap<${rsWfType(u.key, ctx)}, ${rsWfType(u.value, ctx)}>`;
    case 'result': return `Result<${rsWfType(u.ok, ctx)}, ${rsWfType(u.err, ctx)}>`;
    case 'tuple': {
      if (u.elems.length === 0) return '()';
      const parts = u.elems.map(e => rsWfType(e, ctx));
      return u.elems.length === 1 ? `(${parts[0]},)` : `(${parts.join(', ')})`;
    }
    case 'enum': case 'subset': case 'lattice': {
      const name = rsPascalName(u.name);
      if (ctx.importTypesFrom === undefined) {
        const key = `${u.kind}:${u.area ?? ''}::${u.name}`;
        if (!ctx.enumByKey.has(key)) {
          const def: RustWfEnumDef = { name, members: u.members };
          ctx.enumByKey.set(key, def);
          ctx.enums.push(def);
        }
      }
      return qual(u.area, name);
    }
    case 'union': {
      const name = rsPascalName(u.name);
      if (ctx.importTypesFrom === undefined) {
        const key = `union:${u.area ?? ''}::${u.name}`;
        if (!ctx.unionByKey.has(key)) {
          const variants = [...u.variants.entries()].map(([vn, args]) => ({
            name: vn,
            args,
            ...(u.namedVariants?.get(vn) ? { namedFields: u.namedVariants.get(vn)! } : {}),
          }));
          const ownerKey = `${u.area ?? ctx.defaultArea ?? ''}::${u.name}`;
          const def: RustWfUnionDef = { name, ownerKey, variants };
          ctx.unionByKey.set(key, def);
          for (const v of variants) {
            for (const a of v.args) rsWfType(a, ctx);
            if (v.namedFields) for (const nf of v.namedFields) rsWfType(nf.type, ctx);
          }
          ctx.unions.push(def);
        }
      }
      return qual(u.area, name);
    }
    case 'record': {
      if (u.name !== undefined && ctx.importTypesFrom !== undefined) {
        return qual(u.area, rsPascalName(u.name));
      }
      const key = u.name !== undefined ? `named:${u.area ?? ''}::${u.name}` : `anon:${anonRecordKey(u)}`;
      let def = ctx.recordByKey.get(key);
      if (!def) {
        ctx.nextRecId += 1;
        const name = u.name !== undefined ? rsPascalName(u.name) : `${ctx.wfPascal}Record${ctx.nextRecId}`;
        const fields = [...u.fields.entries()].map(([fn, ft]) => ({ name: fn, type: ft }));
        const ownerKey = u.name !== undefined ? `${u.area ?? ctx.defaultArea ?? ''}::${u.name}` : undefined;
        def = { name, ...(ownerKey !== undefined ? { ownerKey } : {}), fields };
        ctx.recordByKey.set(key, def);
        for (const f of fields) rsWfType(f.type, ctx);
        ctx.records.push(def);
        (ctx.rsCtx.rsNameByKey as Map<string, string>).set(
          u.name !== undefined ? `${u.area ?? ''}::${u.name}` : `anon::${def.name}`,
          def.name,
        );
      }
      return def.name;
    }
    default: return 'String';
  }
}

const UNSUPPORTED_WF_KINDS = new Set(['hole', 'unchanged_all', 'closure', 'terminal', 'join_over']);

function assertWorkflowExprSupported(expr: IrExpr, ctx: RustWfCtx): void {
  if (UNSUPPORTED_WF_KINDS.has(expr.kind)) {
    throw new Error(`Unsupported workflow expression kind "${expr.kind}" in Rust workflow codegen.`);
  }
  switch (expr.kind) {
    case 'paren': assertWorkflowExprSupported(expr.inner, ctx); return;
    case 'labeled': assertWorkflowExprSupported(expr.expr, ctx); return;
    case 'field': case 'tuple_proj': assertWorkflowExprSupported(expr.target, ctx); return;
    case 'unary': assertWorkflowExprSupported(expr.operand, ctx); return;
    case 'binary': assertWorkflowExprSupported(expr.left, ctx); assertWorkflowExprSupported(expr.right, ctx); return;
    case 'if': assertWorkflowExprSupported(expr.cond, ctx); assertWorkflowExprSupported(expr.thenExpr, ctx); assertWorkflowExprSupported(expr.elseExpr, ctx); return;
    case 'let': assertWorkflowExprSupported(expr.value, ctx); assertWorkflowExprSupported(expr.body, ctx); return;
    case 'quantified': assertWorkflowExprSupported(expr.iter, ctx); assertWorkflowExprSupported(expr.body, ctx); return;
    case 'record_lit':
      rsWfType(expr.type, ctx);
      for (const f of expr.fields) assertWorkflowExprSupported(f.value, ctx);
      return;
    case 'record_update':
      rsWfType(expr.type, ctx);
      assertWorkflowExprSupported(expr.target, ctx);
      for (const f of expr.fields) assertWorkflowExprSupported(f.value, ctx);
      return;
    case 'list_lit': case 'set_lit': case 'tuple_lit':
      for (const el of expr.elements) assertWorkflowExprSupported(el, ctx);
      return;
    case 'map_of':
      for (const en of expr.entries) { assertWorkflowExprSupported(en.key, ctx); assertWorkflowExprSupported(en.value, ctx); }
      if (expr.comp) {
        assertWorkflowExprSupported(expr.comp.iter, ctx);
        assertWorkflowExprSupported(expr.comp.key, ctx);
        assertWorkflowExprSupported(expr.comp.value, ctx);
        if (expr.comp.where) assertWorkflowExprSupported(expr.comp.where, ctx);
      }
      return;
    case 'list_comp': case 'set_comp':
      assertWorkflowExprSupported(expr.iter, ctx);
      assertWorkflowExprSupported(expr.expr, ctx);
      if (expr.where) assertWorkflowExprSupported(expr.where, ctx);
      return;
    case 'match':
      assertWorkflowExprSupported(expr.scrutinee, ctx);
      for (const a of expr.arms) assertWorkflowExprSupported(a.expr, ctx);
      return;
    case 'combinator':
      assertWorkflowExprSupported(expr.list, ctx);
      if (expr.init) assertWorkflowExprSupported(expr.init, ctx);
      assertWorkflowExprSupported(expr.body, ctx);
      if (expr.sortKeys) for (const sk of expr.sortKeys) assertWorkflowExprSupported(sk.expr, ctx);
      return;
    case 'builtin':
      for (const a of expr.args) assertWorkflowExprSupported(a, ctx);
      return;
    case 'call':
      for (const a of expr.args) assertWorkflowExprSupported(a, ctx);
      return;
    case 'state_field': {
      const k = `${expr.area}::${expr.field}`;
      if (!ctx.stateFields?.has(k)) {
        throw new Error(`Unresolved workflow state_field read "${k}" in Rust workflow codegen.`);
      }
      return;
    }
    default:
      // Register referenced named/anon types for standalone emission.
      rsWfType(expr.type, ctx);
  }
}

export function syncRsRuntimeFlags(ctx: RustWfCtx, rsCtx: RsCompileContext): void {
  for (const h of rsCtx.usedRuntimeHelpers) {
    if (rsCtx !== ctx.rsCtx) ctx.rsCtx.usedRuntimeHelpers.add(h);
    if (h === 'CanonDecimal') ctx.usesDecimal = true;
    if (h === 'CanonRoundingMode') ctx.usesRoundingMode = true;
    if (h === 'CanonTimestamp') ctx.usesTimestamp = true;
    if (h === 'CanonDuration') ctx.usesDuration = true;
    if (h === 'CanonInterval') ctx.usesInterval = true;
    if (h === 'WireValue') ctx.usesWireValue = true;
  }
}

function syncNamedTypesIntoRsCtx(expr: IrExpr, ctx: RustWfCtx): void {
  rsWfType(expr.type, ctx);
  const rsMap = ctx.rsCtx.rsNameByKey as Map<string, string>;
  const anonMap = (ctx.rsCtx.anonRecords as Map<string, { key: string; name: string; fields: readonly { name: string; type: SemType }[] }> | undefined) ?? new Map();
  let addedAnon = false;
  for (const [k, def] of ctx.recordByKey) {
    if (k.startsWith('named:')) {
      const raw = k.slice('named:'.length);
      rsMap.set(raw, def.name);
    } else if (k.startsWith('anon:')) {
      const shape = k.slice('anon:'.length);
      anonMap.set(shape, { key: shape, name: def.name, fields: def.fields });
      addedAnon = true;
    }
  }
  if (addedAnon) (ctx.rsCtx as { anonRecords?: unknown }).anonRecords = anonMap;
}

function buildActiveRsCtx(ctx: RustWfCtx): RsCompileContext {
  const ruleFnByKey = new Map(ctx.rsCtx.ruleFnByKey);
  const ruleBorrowedParams = new Map(ctx.rsCtx.ruleBorrowedParams ?? []);
  const isReaderByKey = new Map(ctx.rsCtx.isReaderByKey);
  for (const [k, rc] of ctx.ruleCalls ?? []) {
    ruleFnByKey.set(k, rc.ident);
    if (rc.paramModes !== undefined) ruleBorrowedParams.set(k, rc.paramModes);
    isReaderByKey.set(k, rc.needsState);
  }
  const singleArea = ctx.defaultArea ?? ctx.rsCtx.areaName;
  const stateVar =
    ctx.areaStateExprs?.get(singleArea) ??
    (ctx.stateVarRoot !== undefined ? `${ctx.stateVarRoot}.${escapeRustIdent(rsSnakeName(singleArea))}` : 'state');
  return {
    ...ctx.rsCtx,
    areaName: singleArea,
    vars: new Map(ctx.vars),
    varTypes: new Map(ctx.varTypes),
    ruleFnByKey,
    ruleBorrowedParams,
    isReaderByKey,
    stateVar,
    stateIsRef: false,
  };
}

/** Compiles an `IrPat` via Wave 1's `compileRustPatAlts` (handles `in_subset`, `set`, `any_of`). */
export function emitRsWfPat(pat: IrPat, ctx: RustWfCtx): string {
  const rsCtx = buildActiveRsCtx(ctx);
  const alts = compileRustPatAlts(pat, rsCtx);
  return alts.map(a => a.pattern).join(' | ');
}

function collectPatBinderTypes(pat: IrPat, out: Map<string, SemType>): void {
  switch (pat.kind) {
    case 'binder':
      out.set(escapeRustIdent(pat.name), pat.type);
      out.set(pat.name, pat.type);
      return;
    case 'some':
    case 'ok':
    case 'err':
    case 'paren':
      collectPatBinderTypes(pat.inner, out);
      return;
    case 'tuple':
      for (const el of pat.elements) collectPatBinderTypes(el, out);
      return;
    case 'variant':
      for (const a of pat.args) collectPatBinderTypes(a, out);
      return;
    case 'record':
      for (const fp of pat.fieldPats) collectPatBinderTypes(fp.pattern, out);
      return;
    case 'any_of':
      for (const it of pat.items) collectPatBinderTypes(it, out);
      return;
    default:
      return;
  }
}

export interface CompiledWfMatchArm {
  readonly patternText: string;
  readonly guard?: string;
  readonly irrefutable: boolean;
  readonly unboxStmts: readonly string[];
  readonly usedBindings: readonly { readonly raw: string; readonly rust: string; readonly type?: SemType }[];
}

/** Compiles a `wf_match` arm pattern directly via Wave 1 `compileRustPatAlts` with `isBinderUsed`. */
export function compileRsWfMatchArmAlts(
  pat: IrPat,
  ctx: RustWfCtx,
  isBinderUsed: (rawName: string) => boolean,
): readonly CompiledWfMatchArm[] {
  const binderTypes = new Map<string, SemType>();
  collectPatBinderTypes(pat, binderTypes);
  rsWfType(pat.type, ctx);
  const rsCtx = buildActiveRsCtx(ctx);
  const rsMap = rsCtx.rsNameByKey as Map<string, string>;
  for (const [k, def] of ctx.recordByKey) {
    if (k.startsWith('named:')) rsMap.set(k.slice('named:'.length), def.name);
  }
  const alts = compileRustPatAlts(pat, rsCtx, isBinderUsed);
  return alts.map(compiled => {
    const usedBindings: { readonly raw: string; readonly rust: string; readonly type?: SemType }[] = [];
    for (let bi = 0; bi < compiled.bindings.length; bi++) {
      const rustB = compiled.bindings[bi]!;
      const rawB = compiled.rawBindings?.[bi] ?? (rustB.startsWith('r#') ? rustB.slice(2) : rustB);
      const bType = binderTypes.get(rawB) ?? binderTypes.get(rustB);
      usedBindings.push({ raw: rawB, rust: rustB, ...(bType !== undefined ? { type: bType } : {}) });
    }
    const unboxStmts = (compiled.unboxBindings ?? []).map(ub => `let ${ub.name} = (*${ub.tmp}).clone();`);
    return {
      patternText: compiled.pattern,
      ...(compiled.guard !== undefined ? { guard: compiled.guard } : {}),
      irrefutable: compiled.irrefutable === true,
      unboxStmts,
      usedBindings,
    };
  });
}

/** Compiles an `IrPat` into full `CompiledRustPat` alternatives for statement-level `wf_match`. */
export function compileRsWfPatAlts(pat: IrPat, ctx: RustWfCtx) {
  rsWfType(pat.type, ctx);
  const rsCtx = buildActiveRsCtx(ctx);
  const rsMap = rsCtx.rsNameByKey as Map<string, string>;
  for (const [k, def] of ctx.recordByKey) {
    if (k.startsWith('named:')) rsMap.set(k.slice('named:'.length), def.name);
  }
  return compileRustPatAlts(pat, rsCtx);
}

/** Emits a Rust Edition 2024 expression via Wave 1's `emitRustExpr` / `emitOwnedRustExpr`. */
export function emitRsWfExpr(expr: IrExpr, ctx: RustWfCtx, owned = true): string {
  assertWorkflowExprSupported(expr, ctx);
  syncNamedTypesIntoRsCtx(expr, ctx);

  // Direct intercept for `state_field` (multi-area snapshot path) and `record_lit`/`record_update` anon structs.
  if (expr.kind === 'state_field') {
    const sfKey = `${expr.area}::${expr.field}`;
    const mapped = ctx.stateFields!.get(sfKey)!;
    return owned && !isCopyRsType(expr.type, ctx.rsCtx) ? `${mapped}.clone()` : mapped;
  }
  if (expr.kind === 'call' && (expr.target.kind === 'rule' || expr.target.kind === 'grid' || expr.target.kind === 'query')) {
    const ownerArea = expr.target.area ?? ctx.defaultArea ?? ctx.rsCtx.areaName;
    const key = callableKey(ownerArea, expr.target.name);
    const resolvedRule = ctx.ruleCalls?.get(key);
    if (resolvedRule !== undefined) {
      const rsCtx = buildActiveRsCtx(ctx);
      const args = expr.args.map((a, idx) => {
        const mode = resolvedRule.paramModes?.[idx];
        return stripOuterParens(
          mode ? emitBorrowedArgForMode(a, mode, emitRustExpr, rsCtx) : emitOwnedRustExpr(a, emitRustExpr, rsCtx),
        );
      });
      if (resolvedRule.needsState) {
        const areaStateExpr = ctx.areaStateExprs?.get(ownerArea) ?? `${ctx.stateVarRoot ?? 'state'}.${escapeRustIdent(rsSnakeName(ownerArea))}`;
        args.unshift(`&${areaStateExpr}`);
      }
      syncRsRuntimeFlags(ctx, rsCtx);
      return `${resolvedRule.ident}(${args.join(', ')})`;
    }
  }
  if (expr.kind === 'record_lit') {
    const tName = rsWfType(expr.type, ctx);
    const rsCtx = buildActiveRsCtx(ctx);
    const inits = expr.fields.map(f => `${escapeRustIdent(rsSnakeName(f.name))}: ${stripOuterParens(emitOwnedRustExpr(f.value, emitRustExpr, rsCtx))}`);
    syncRsRuntimeFlags(ctx, rsCtx);
    return `${tName} { ${inits.join(', ')} }`;
  }
  if (expr.kind === 'record_update') {
    const tName = rsWfType(expr.type, ctx);
    const rsCtx = buildActiveRsCtx(ctx);
    const base = stripOuterParens(emitOwnedRustExpr(expr.target, emitRustExpr, rsCtx));
    const inits = expr.fields.map(f => `${escapeRustIdent(rsSnakeName(f.name))}: ${stripOuterParens(emitOwnedRustExpr(f.value, emitRustExpr, rsCtx))}`);
    syncRsRuntimeFlags(ctx, rsCtx);
    return `${tName} { ${inits.join(', ')}, ..${base} }`;
  }

  if (expr.kind === 'binary' && (expr.op === '==' || expr.op === '!=') && (expr.left.kind === 'unit' || expr.right.kind === 'unit')) {
    const rsCtx = buildActiveRsCtx(ctx);
    const l = emitRustExpr(expr.left, rsCtx);
    const r = emitRustExpr(expr.right, rsCtx);
    syncRsRuntimeFlags(ctx, rsCtx);
    return `${l} ${expr.op} ${r}`;
  }
  const rsCtx = buildActiveRsCtx(ctx);
  const code = owned
    ? emitOwnedRustExpr(expr, emitRustExpr, rsCtx)
    : emitRustExpr(expr, rsCtx);
  syncRsRuntimeFlags(ctx, rsCtx);
  return code;
}
