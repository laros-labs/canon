import type {
  ActionDecl,
  Decl,
  EffectStmt,
  Expr,
  LawDecl,
  Pattern,
  QualifiedName,
  SinglePattern,
} from './ast.ts';
import {
  extractConstInt,
  lookupCallable,
  lookupType,
  resolveConstructor,
  resolveNamedTypeRef,
  resolveTypeExpr,
  type AreaEnv,
  type CallableEntry,
  type ProgramEnv,
  type StateFieldEntry,
} from './env.ts';
import type { CanonEmitter } from './emitter.ts';
import {
  containsEntityType,
  formatSemType,
  unwrapType,
  type SemType,
  type StringAlphabet,
} from './types.ts';

interface CompileContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly ctxVar: string;
  readonly vars: Map<string, string>;
  readonly varTypes: Map<string, SemType>;
  readonly nextCtxVar?: string;
  readonly memVar?: string;
  readonly selfType?: SemType;
  readonly temporalSlots: Map<Expr, number>;
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly ruleFnByKey: ReadonlyMap<string, string>;
  readonly isReaderByKey: ReadonlyMap<string, boolean>;
  readonly tmpCounter: { value: number };
}

interface TemporalEntry {
  readonly slot: number;
  readonly op: 'once' | 'historically';
  readonly arg: Expr;
}

const RESERVED_EXPORT_NAMES = new Set([
  'EntityHandle',
  'CanonResult',
  'CanonOption',
  'canonSome',
  'canonNone',
  'ok',
  'err',
  'SpecRefinementError',
  'SpecDuplicateWriteError',
  'SpecDanglingReferenceError',
  'compareCodePoints',
  'compareHandles',
  'canonCompare',
  'canonEq',
  'canonSort',
  'canonSortEntries',
  'serializeCanonJson',
  'AreaOracleState',
  'ProjectedAreaState',
  'ActionCall',
  'ActionOutcome',
  'StepResult',
  'LawFailure',
  'createInitialState',
  'canRunAction',
  'stepAction',
  'initLawMemory',
  'advanceLawMemory',
  'checkInitialLaws',
  'checkStepLaws',
  'diagnoseLaw',
  'arbitraries',
  'arbActionCall',
  'EvalCtx',
  'CANON_OPTION_BRAND',
  'HANDLE_RE',
  'statesEqual',
  'checkRefinement',
  'divInt',
  'modInt',
  'mapGet',
  'mapGetOpt',
  'mapPut',
  'mapRemove',
  'setUnion',
  'setInter',
  'setDiff',
  'setSubset',
  'setStrictSubset',
  'setSuperset',
  'setStrictSuperset',
  'minVal',
  'maxVal',
  'minOf',
  'maxOf',
  'fc',
  'eval',
  'arguments',
  'Record',
  'Readonly',
  'Partial',
  'Required',
  'Pick',
  'Omit',
  'Map',
  'Set',
  'ReadonlyArray',
  'ReadonlyMap',
  'ReadonlySet',
  'Array',
  'Object',
  'Error',
  'Promise',
  'Date',
  'RegExp',
  'Math',
  'JSON',
  'BigInt',
  'String',
  'Number',
  'Boolean',
  'Symbol',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'implements',
  'interface',
  'let',
  'package',
  'private',
  'protected',
  'public',
  'static',
  'yield',
  'await',
  'unknown',
  'never',
  'bigint',
  'string',
  'boolean',
  'number',
  'undefined',
  'Extract',
  'Exclude',
  'NonNullable',
  'ReturnType',
  'Parameters',
  'InstanceType',
  'ConstructorParameters',
  'Awaited',
]);

function typeKey(areaName: string, typeName: string): string {
  return `${areaName}::${typeName}`;
}

function callableKey(areaName: string, fnName: string): string {
  return `${areaName}::${fnName}`;
}

function sanitizeIdent(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, '_');
}

function vName(name: string): string {
  return `v_${sanitizeIdent(name)}`;
}

function cloneCompileCtx(
  ctx: CompileContext,
  overrides?: Partial<{
    ctxVar: string;
    vars: Map<string, string>;
    varTypes: Map<string, SemType>;
    memVar: string;
    selfType: SemType | undefined;
  }>,
): CompileContext {
  return {
    area: ctx.area,
    program: ctx.program,
    ctxVar: overrides?.ctxVar ?? ctx.ctxVar,
    vars: overrides?.vars ?? new Map(ctx.vars),
    varTypes: overrides?.varTypes ?? new Map(ctx.varTypes),
    nextCtxVar: ctx.nextCtxVar,
    memVar: overrides?.memVar ?? ctx.memVar,
    selfType: overrides !== undefined && 'selfType' in overrides ? overrides.selfType : ctx.selfType,
    temporalSlots: ctx.temporalSlots,
    tsNameByKey: ctx.tsNameByKey,
    ruleFnByKey: ctx.ruleFnByKey,
    isReaderByKey: ctx.isReaderByKey,
    tmpCounter: ctx.tmpCounter,
  };
}

function needsBoxedOption(elem: SemType): boolean {
  const u = unwrapType(elem);
  return u.kind === 'option' || u.kind === 'unit';
}

function optionDepth(t: SemType): number {
  const u = unwrapType(t);
  if (u.kind === 'error' || u.kind === 'never') return 0;
  if (u.kind === 'option') return 1 + optionDepth(u.elem);
  return 100;
}

function resolveTypeNameTS(t: SemType, ctx: CompileContext): string {
  switch (t.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return 'boolean';
    case 'int':
      return 'bigint';
    case 'string':
      return 'string';
    case 'never':
      return 'never';
    case 'error':
    case 'any_result':
      return 'unknown';
    case 'state':
      return 'AreaOracleState';
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'record':
    case 'union': {
      if (t.name !== undefined) {
        return ctx.tsNameByKey.get(typeKey(t.area ?? ctx.area.areaName, t.name)) ?? sanitizeIdent(t.name);
      }
      if (t.kind === 'record') {
        const fields = [...t.fields.entries()]
          .map(([k, vt]) => `readonly ${k}: ${resolveTypeNameTS(vt, ctx)}`)
          .join('; ');
        return `{ ${fields} }`;
      }
      return 'unknown';
    }
    case 'atom':
    case 'entity':
      return `EntityHandle<'${t.name}'>`;
    case 'refined':
      return resolveTypeNameTS({ kind: t.base }, ctx);
    case 'refined_alias':
      return ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? resolveTypeNameTS(t.base, ctx);
    case 'option':
      return needsBoxedOption(t.elem)
        ? `CanonOption<${resolveTypeNameTS(t.elem, ctx)}>`
        : `${resolveTypeNameTS(t.elem, ctx)} | null`;
    case 'result':
      return `CanonResult<${resolveTypeNameTS(t.ok, ctx)}, ${resolveTypeNameTS(t.err, ctx)}>`;
    case 'list':
    case 'set':
      return `readonly (${resolveTypeNameTS(t.elem, ctx)})[]`;
    case 'map':
      return `readonly (readonly [${resolveTypeNameTS(t.key, ctx)}, ${resolveTypeNameTS(t.value, ctx)}])[]`;
  }
}

function resolveTypeCtorOrLookup(
  area: AreaEnv,
  program: ProgramEnv,
  qname: QualifiedName,
  hint?: SemType,
): SemType {
  const res = resolveConstructor(area, program, qname, hint);
  const resolved = res.entry;
  if (resolved === undefined) return { kind: 'error' };
  if (resolved.kind === 'union_variant') return resolved.unionType;
  return resolved.type;
}

function inferExprType(expr: Expr, ctx: CompileContext, hint?: SemType): SemType {
  switch (expr.kind) {
    case 'int':
      return { kind: 'int' };
    case 'string':
      return { kind: 'string' };
    case 'bool':
      return { kind: 'bool' };
    case 'unit':
      return { kind: 'unit' };
    case 'none':
      return hint !== undefined && unwrapType(hint).kind === 'option'
        ? hint
        : { kind: 'option', elem: { kind: 'never' } };
    case 'self':
      return ctx.selfType ?? { kind: 'error' };
    case 'unchanged_all':
      return { kind: 'bool' };
    case 'state_field':
      return ctx.area.stateFields.get(expr.field.name)?.type ?? { kind: 'error' };
    case 'ref': {
      if (expr.name.segments.length === 1) {
        const local = ctx.varTypes.get(expr.name.segments[0]!.name);
        if (local !== undefined) return local;
        const typeDef = lookupType(ctx.area, expr.name.segments[0]!.name);
        if (typeDef !== undefined && (typeDef.semType.kind === 'subset' || typeDef.semType.kind === 'enum')) {
          return typeDef.semType;
        }
      }
      return resolveTypeCtorOrLookup(ctx.area, ctx.program, expr.name, hint);
    }
    case 'paren':
      return inferExprType(expr.inner, ctx, hint);
    case 'labeled':
      return inferExprType(expr.expr, ctx, hint);
    case 'unary':
      return expr.op === 'not' ? { kind: 'bool' } : { kind: 'int' };
    case 'binary': {
      switch (expr.op) {
        case 'and':
        case 'or':
        case 'implies':
        case '==':
        case '!=':
        case '<':
        case '<=':
        case '>':
        case '>=':
        case 'in':
        case 'not in':
          return { kind: 'bool' };
        case '+':
        case '-':
        case '*':
        case 'div':
        case 'mod':
          return { kind: 'int' };
        case 'union':
        case 'inter':
        case 'diff': {
          const lt = inferExprType(expr.left, ctx, hint);
          if (lt.kind === 'set' && lt.elem.kind !== 'never') return lt;
          return inferExprType(expr.right, ctx, hint);
        }
        default:
          return { kind: 'error' };
      }
    }
    case 'field': {
      const tt = unwrapType(inferExprType(expr.target, ctx));
      if (tt.kind === 'entity') return tt.fields.get(expr.field.name)?.type ?? { kind: 'error' };
      if (tt.kind === 'atom' || tt.kind === 'record') {
        return tt.fields.get(expr.field.name) ?? { kind: 'error' };
      }
      return { kind: 'error' };
    }
    case 'record_lit': {
      if (expr.typeRef !== undefined) {
        return resolveNamedTypeRef(ctx.area, ctx.program, expr.typeRef, []);
      }
      if (hint !== undefined && unwrapType(hint).kind === 'record') return hint;
      const fields = new Map<string, SemType>();
      for (const f of expr.fields) {
        fields.set(f.name.name, inferExprType(f.value, ctx));
      }
      return { kind: 'record', area: ctx.area.areaName, fields };
    }
    case 'with':
      return inferExprType(expr.target, ctx, hint);
    case 'set_lit': {
      const u = hint !== undefined ? unwrapType(hint) : undefined;
      if (expr.elements.length > 0) {
        const elT = inferExprType(
          expr.elements[0]!,
          ctx,
          u?.kind === 'set' ? u.elem : undefined,
        );
        if (elT.kind !== 'error' && elT.kind !== 'never') return { kind: 'set', elem: elT };
      }
      return u?.kind === 'set' ? { kind: 'set', elem: u.elem } : { kind: 'set', elem: { kind: 'never' } };
    }
    case 'list_lit': {
      const u = hint !== undefined ? unwrapType(hint) : undefined;
      if (expr.elements.length > 0) {
        const elT = inferExprType(
          expr.elements[0]!,
          ctx,
          u?.kind === 'list' ? u.elem : undefined,
        );
        if (elT.kind !== 'error' && elT.kind !== 'never') return { kind: 'list', elem: elT };
      }
      return u?.kind === 'list' ? { kind: 'list', elem: u.elem } : { kind: 'list', elem: { kind: 'never' } };
    }
    case 'map_of': {
      const u = hint !== undefined ? unwrapType(hint) : undefined;
      if (expr.entries.length > 0) {
        return {
          kind: 'map',
          key: inferExprType(expr.entries[0]!.key, ctx, u?.kind === 'map' ? u.key : undefined),
          value: inferExprType(expr.entries[0]!.value, ctx, u?.kind === 'map' ? u.value : undefined),
        };
      }
      return u?.kind === 'map'
        ? { kind: 'map', key: u.key, value: u.value }
        : { kind: 'map', key: { kind: 'never' }, value: { kind: 'never' } };
    }
    case 'list_comp': {
      const itT = unwrapType(inferExprType(expr.iter, ctx));
      const itemT = itT.kind === 'list' || itT.kind === 'set' ? itT.elem : { kind: 'error' as const };
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item.name, itemT);
      const subCtx = cloneCompileCtx(ctx, { varTypes: subTypes });
      return { kind: 'list', elem: inferExprType(expr.expr, subCtx) };
    }
    case 'quantified':
      return { kind: 'bool' };
    case 'if': {
      const t = inferExprType(expr.thenExpr, ctx, hint);
      return t.kind !== 'error' && t.kind !== 'never' ? t : inferExprType(expr.elseExpr, ctx, hint);
    }
    case 'let': {
      const vt =
        expr.type !== undefined
          ? resolveTypeExpr(ctx.area, ctx.program, expr.type, [])
          : inferExprType(expr.value, ctx);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.name.name, vt);
      return inferExprType(expr.body, cloneCompileCtx(ctx, { varTypes: subTypes }), hint);
    }
    case 'match': {
      const scrT = inferExprType(expr.scrutinee, ctx);
      for (const arm of expr.arms) {
        const subTypes = new Map(ctx.varTypes);
        bindPatternTypes(arm.pattern, scrT, subTypes, ctx.area, ctx.program);
        const at = inferExprType(arm.expr, cloneCompileCtx(ctx, { varTypes: subTypes }), hint);
        if (at.kind !== 'error' && at.kind !== 'never') return at;
      }
      return hint ?? { kind: 'error' };
    }
    case 'builtin':
      return inferBuiltinType(expr.name, expr.args, ctx, hint);
    case 'call': {
      if (expr.callee.kind === 'ref') {
        const qn = expr.callee.name;
        const cl = lookupCallable(ctx.area, ctx.program, qn).entry;
        if (cl !== undefined) {
          return cl.kind === 'action' ? cl.returnType : cl.returnType;
        }
        const ctor = resolveTypeCtorOrLookup(ctx.area, ctx.program, qn, hint);
        if (ctor.kind !== 'error') return ctor;
        if (qn.segments.length === 1) {
          return inferBuiltinType(qn.segments[0]!.name, expr.args, ctx, hint);
        }
      }
      return hint ?? { kind: 'error' };
    }
  }
}

function inferBuiltinType(
  name: string,
  args: readonly Expr[],
  ctx: CompileContext,
  hint?: SemType,
): SemType {
  const u = hint !== undefined ? unwrapType(hint) : undefined;
  switch (name) {
    case 'some': {
      const et = args[0] !== undefined ? inferExprType(args[0], ctx, u?.kind === 'option' ? u.elem : undefined) : { kind: 'never' as const };
      return { kind: 'option', elem: et };
    }
    case 'ok':
      return {
        kind: 'result',
        ok: args[0] !== undefined ? inferExprType(args[0], ctx, u?.kind === 'result' ? u.ok : undefined) : { kind: 'never' },
        err: u?.kind === 'result' ? u.err : { kind: 'never' },
      };
    case 'err':
      return {
        kind: 'result',
        ok: u?.kind === 'result' ? u.ok : { kind: 'never' },
        err: args[0] !== undefined ? inferExprType(args[0], ctx, u?.kind === 'result' ? u.err : undefined) : { kind: 'never' },
      };
    case 'is_ok':
    case 'is_err':
    case 'is_empty':
    case 'contains':
    case 'live':
    case 'once':
    case 'historically':
    case 'unchanged':
      return { kind: 'bool' };
    case 'size':
    case 'len':
      return { kind: 'int' };
    case 'bottom':
    case 'top':
      if (args[0]?.kind === 'ref') {
        const segs = args[0].name.segments;
        const ref =
          segs.length === 2
            ? { area: segs[0]!, name: segs[1]!, span: args[0].name.span }
            : { name: segs[0]!, span: args[0].name.span };
        return resolveNamedTypeRef(ctx.area, ctx.program, ref, []);
      }
      return hint ?? { kind: 'error' };
    case 'min':
    case 'max':
      return args[0] !== undefined ? inferExprType(args[0], ctx, hint) : hint ?? { kind: 'error' };
    case 'min_of':
    case 'max_of': {
      const col = args[0] !== undefined ? unwrapType(inferExprType(args[0], ctx)) : undefined;
      if (col !== undefined && (col.kind === 'set' || col.kind === 'list')) return col.elem;
      return args[1] !== undefined ? inferExprType(args[1], ctx, hint) : hint ?? { kind: 'error' };
    }
    case 'concat':
      return args[0] !== undefined ? inferExprType(args[0], ctx, hint) : { kind: 'list', elem: { kind: 'never' } };
    case 'get': {
      const mt = args[0] !== undefined ? unwrapType(inferExprType(args[0], ctx)) : undefined;
      return mt?.kind === 'map' ? { kind: 'option', elem: mt.value } : { kind: 'option', elem: { kind: 'error' } };
    }
    case 'put':
    case 'remove':
      return args[0] !== undefined ? inferExprType(args[0], ctx, hint) : { kind: 'map', key: { kind: 'never' }, value: { kind: 'never' } };
    case 'keys': {
      const mt = args[0] !== undefined ? unwrapType(inferExprType(args[0], ctx)) : undefined;
      return mt?.kind === 'map' ? { kind: 'set', elem: mt.key } : { kind: 'set', elem: { kind: 'never' } };
    }
    case 'unwrap_or': {
      const ot = args[0] !== undefined ? unwrapType(inferExprType(args[0], ctx)) : undefined;
      if (ot?.kind === 'option' && ot.elem.kind !== 'never' && ot.elem.kind !== 'error') {
        if (optionDepth(ot.elem) >= 100) return ot.elem;
        const fbT = args[1] !== undefined ? inferExprType(args[1], ctx, hint) : hint;
        if (fbT !== undefined && optionDepth(fbT) > optionDepth(ot.elem)) return fbT;
        return ot.elem;
      }
      return args[1] !== undefined ? inferExprType(args[1], ctx, hint) : (hint ?? { kind: 'error' });
    }
    case 'map_empty':
      return hint ?? { kind: 'map', key: { kind: 'never' }, value: { kind: 'never' } };
    case 'instances': {
      if (args[0]?.kind === 'ref') {
        const nm = args[0].name.segments[args[0].name.segments.length - 1]!.name;
        const td = lookupType(ctx.area, nm);
        if (td !== undefined) return { kind: 'set', elem: td.semType };
      }
      return { kind: 'set', elem: { kind: 'error' } };
    }
    case 'next':
    case 'at':
      return args[args.length - 1] !== undefined ? inferExprType(args[args.length - 1]!, ctx, hint) : { kind: 'error' };
    default:
      return hint ?? { kind: 'error' };
  }
}

function bindPatternTypes(
  pat: Pattern,
  scrType: SemType,
  out: Map<string, SemType>,
  area: AreaEnv,
  program: ProgramEnv,
): void {
  if (pat.kind === 'any_of') {
    if (pat.items[0] !== undefined) {
      bindSinglePatternTypes(pat.items[0], scrType, out, area, program);
    }
    return;
  }
  bindSinglePatternTypes(pat, scrType, out, area, program);
}

function bindSinglePatternTypes(
  pat: SinglePattern,
  scrType: SemType,
  out: Map<string, SemType>,
  area: AreaEnv,
  program: ProgramEnv,
): void {
  const u = unwrapType(scrType);
  switch (pat.kind) {
    case 'paren':
      bindPatternTypes(pat.inner, scrType, out, area, program);
      break;
    case 'some':
      if (u.kind === 'option') bindPatternTypes(pat.inner, u.elem, out, area, program);
      break;
    case 'ok':
      if (u.kind === 'result') bindPatternTypes(pat.inner, u.ok, out, area, program);
      break;
    case 'err':
      if (u.kind === 'result') bindPatternTypes(pat.inner, u.err, out, area, program);
      break;
    case 'binder':
      if (pat.subset !== undefined) {
        out.set(pat.name.name, resolveNamedTypeRef(area, program, pat.subset, []));
      } else {
        out.set(pat.name.name, scrType);
      }
      break;
    case 'record': {
      const recT = unwrapType(resolveNamedTypeRef(area, program, pat.typeRef, []));
      const fields = recT.kind === 'record' ? recT.fields : u.kind === 'record' ? u.fields : undefined;
      if (fields !== undefined) {
        for (const fp of pat.fields) {
          const ft = fields.get(fp.name.name);
          if (ft !== undefined) bindSinglePatternTypes(fp.pattern, ft, out, area, program);
        }
      }
      break;
    }
    case 'variant': {
      const vName = pat.name.segments[pat.name.segments.length - 1]!.name;
      if (u.kind === 'union') {
        const argTs = u.variants.get(vName);
        if (argTs !== undefined) {
          for (let i = 0; i < pat.args.length && i < argTs.length; i++) {
            bindSinglePatternTypes(pat.args[i]!, argTs[i]!, out, area, program);
          }
        }
      }
      break;
    }
    default:
      break;
  }
}

function compareFnExprForType(t: SemType, ctx: CompileContext, depth = 0): string {
  if (depth > 6) return 'canonCompare';
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'lattice') {
    const tsName = ctx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
    return `((x: ${tsName}, y: ${tsName}) => ORDINAL_${tsName}[x] - ORDINAL_${tsName}[y])`;
  }
  if (u.kind === 'union') {
    const tsName = ctx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
    const armChecks: string[] = [];
    for (const [vn, argTs] of u.variants) {
      if (argTs.length === 0) continue;
      const cmpParts = argTs.map(
        (at, i) => `const c${i} = (${compareFnExprForType(at, ctx, depth + 1)})((x as { readonly args: readonly unknown[] }).args[${i}] as never, (y as { readonly args: readonly unknown[] }).args[${i}] as never); if (c${i} !== 0) return c${i};`,
      );
      armChecks.push(`if (x.kind === ${JSON.stringify(vn)}) { ${cmpParts.join(' ')} return 0; }`);
    }
    return `((x: ${tsName}, y: ${tsName}): number => { const ko = ORDINAL_${tsName}[x.kind] - ORDINAL_${tsName}[y.kind]; if (ko !== 0) return ko; ${armChecks.join(' ')} return 0; })`;
  }
  if (u.kind === 'subset') {
    const parentKey = typeKey(u.parentEnum.area, u.parentEnum.name);
    const parentName = ctx.tsNameByKey.get(parentKey) ?? sanitizeIdent(u.parentEnum.name);
    return `((x: ${parentName}, y: ${parentName}) => ORDINAL_${parentName}[x] - ORDINAL_${parentName}[y])`;
  }
  if (u.kind === 'string') {
    return 'compareCodePoints';
  }
  if (u.kind === 'atom' || u.kind === 'entity') {
    return 'compareHandles';
  }
  if (u.kind === 'record') {
    const tsName = resolveTypeNameTS(u, ctx);
    const steps: string[] = [];
    for (const [fn, ft] of u.fields) {
      const fCmp = compareFnExprForType(ft, ctx, depth + 1);
      steps.push(`{ const c = (${fCmp})(x.${fn}, y.${fn}); if (c !== 0) return c; }`);
    }
    return `((x: ${tsName}, y: ${tsName}): number => { ${steps.join(' ')} return 0; })`;
  }
  if (u.kind === 'option') {
    const tsName = resolveTypeNameTS(u, ctx);
    const elemCmp = compareFnExprForType(u.elem, ctx, depth + 1);
    if (needsBoxedOption(u.elem)) {
      return `((x: ${tsName}, y: ${tsName}): number => { if (x.tag !== y.tag) return x.tag === 'none' ? -1 : 1; if (x.tag === 'none') return 0; return (${elemCmp})((x as { readonly value: never }).value, (y as { readonly value: never }).value); })`;
    }
    return `((x: ${tsName}, y: ${tsName}): number => { if (x === null && y === null) return 0; if (x === null) return -1; if (y === null) return 1; return (${elemCmp})(x as never, y as never); })`;
  }
  if (u.kind === 'result') {
    const tsName = resolveTypeNameTS(u, ctx);
    const okCmp = compareFnExprForType(u.ok, ctx, depth + 1);
    const errCmp = compareFnExprForType(u.err, ctx, depth + 1);
    return `((x: ${tsName}, y: ${tsName}): number => { if (x.ok !== y.ok) return (x.ok ? 1 : 0) - (y.ok ? 1 : 0); return x.ok ? (${okCmp})(x.value as never, y.value as never) : (${errCmp})(x.value as never, y.value as never); })`;
  }
  if (u.kind === 'list' || u.kind === 'set') {
    const tsName = resolveTypeNameTS(u, ctx);
    const elCmp = compareFnExprForType(u.elem, ctx, depth + 1);
    return `((x: ${tsName}, y: ${tsName}): number => { const n = Math.min(x.length, y.length); for (let i = 0; i < n; i++) { const c = (${elCmp})(x[i]!, y[i]!); if (c !== 0) return c; } return x.length - y.length; })`;
  }
  if (u.kind === 'map') {
    const tsName = resolveTypeNameTS(u, ctx);
    const kCmp = compareFnExprForType(u.key, ctx, depth + 1);
    const vCmp = compareFnExprForType(u.value, ctx, depth + 1);
    return `((x: ${tsName}, y: ${tsName}): number => { const n = Math.min(x.length, y.length); for (let i = 0; i < n; i++) { const kc = (${kCmp})(x[i]![0], y[i]![0]); if (kc !== 0) return kc; const vc = (${vCmp})(x[i]![1], y[i]![1]); if (vc !== 0) return vc; } return x.length - y.length; })`;
  }
  return 'canonCompare';
}

function compileConstructorRef(
  qname: QualifiedName,
  ctx: CompileContext,
  hint?: SemType,
): string | null {
  const resolved = resolveConstructor(ctx.area, ctx.program, qname, hint).entry;
  if (resolved === undefined) return null;
  if (resolved.kind === 'enum_member' || resolved.kind === 'lattice_rung') {
    return `${JSON.stringify(resolved.name)} as const`;
  }
  return `{ kind: ${JSON.stringify(resolved.name)} as const }`;
}

function compilePatternCheck(
  pat: Pattern,
  scrExpr: string,
  scrType: SemType,
  ctx: CompileContext,
): {
  readonly cond: string;
  readonly bindings: readonly { readonly name: string; readonly expr: string; readonly type: SemType }[];
} {
  if (pat.kind === 'any_of') {
    const subResults = pat.items.map((item) => compileSinglePatternCheck(item, scrExpr, scrType, ctx));
    const binderNames = subResults[0]?.bindings.map((b) => b.name) ?? [];
    if (binderNames.length === 0) {
      return {
        cond: `(${subResults.map((r) => r.cond).join(' || ')})`,
        bindings: [],
      };
    }
    // Extract matched bindings via inline ternary cascade
    const cond = `(${subResults.map((r) => r.cond).join(' || ')})`;
    const bindings = binderNames.map((bn, idx) => {
      let exprCode = subResults[subResults.length - 1]!.bindings.find((b) => b.name === bn)!.expr;
      for (let i = subResults.length - 2; i >= 0; i--) {
        const b = subResults[i]!.bindings.find((entry) => entry.name === bn)!;
        exprCode = `(${subResults[i]!.cond} ? ${b.expr} : ${exprCode})`;
      }
      const bType = subResults[0]!.bindings[idx]!.type;
      return { name: bn, expr: exprCode, type: bType };
    });
    return { cond, bindings };
  }
  return compileSinglePatternCheck(pat, scrExpr, scrType, ctx);
}

function compileSinglePatternCheck(
  pat: SinglePattern,
  scrExpr: string,
  scrType: SemType,
  ctx: CompileContext,
): {
  readonly cond: string;
  readonly bindings: readonly { readonly name: string; readonly expr: string; readonly type: SemType }[];
} {
  const u = unwrapType(scrType);
  switch (pat.kind) {
    case 'wildcard':
      return { cond: 'true', bindings: [] };
    case 'bool':
      return { cond: `(${scrExpr} === ${pat.value})`, bindings: [] };
    case 'none':
      return {
        cond:
          u.kind === 'option' && needsBoxedOption(u.elem)
            ? `(${scrExpr}.tag === 'none')`
            : `(${scrExpr} === null)`,
        bindings: [],
      };
    case 'paren':
      return compilePatternCheck(pat.inner, scrExpr, scrType, ctx);
    case 'in_subset': {
      const subT = unwrapType(resolveNamedTypeRef(ctx.area, ctx.program, pat.subset, []));
      if (subT.kind === 'subset' || subT.kind === 'enum') {
        const subName = ctx.tsNameByKey.get(typeKey(subT.area, subT.name)) ?? sanitizeIdent(subT.name);
        return { cond: `is_${subName}(${scrExpr})`, bindings: [] };
      }
      return { cond: 'false', bindings: [] };
    }
    case 'binder': {
      if (pat.subset !== undefined) {
        const subT = resolveNamedTypeRef(ctx.area, ctx.program, pat.subset, []);
        const subU = unwrapType(subT);
        if (subU.kind === 'subset' || subU.kind === 'enum') {
          const subName = ctx.tsNameByKey.get(typeKey(subU.area, subU.name)) ?? sanitizeIdent(subU.name);
          return {
            cond: `is_${subName}(${scrExpr})`,
            bindings: [{ name: pat.name.name, expr: `(${scrExpr} as ${subName})`, type: subT }],
          };
        }
      }
      return {
        cond: 'true',
        bindings: [{ name: pat.name.name, expr: scrExpr, type: scrType }],
      };
    }
    case 'some': {
      const innerT = u.kind === 'option' ? u.elem : { kind: 'error' as const };
      if (u.kind === 'option' && needsBoxedOption(u.elem)) {
        const inner = compilePatternCheck(pat.inner, `${scrExpr}.value`, innerT, ctx);
        return {
          cond: `(${scrExpr}.tag === 'some' && ${inner.cond})`,
          bindings: inner.bindings,
        };
      }
      const inner = compilePatternCheck(pat.inner, `${scrExpr}`, innerT, ctx);
      return {
        cond: `(${scrExpr} !== null && ${inner.cond})`,
        bindings: inner.bindings,
      };
    }
    case 'ok': {
      const innerT = u.kind === 'result' ? u.ok : { kind: 'error' as const };
      const inner = compilePatternCheck(pat.inner, `${scrExpr}.value`, innerT, ctx);
      return {
        cond: `(${scrExpr}.ok && ${inner.cond})`,
        bindings: inner.bindings,
      };
    }
    case 'err': {
      const innerT = u.kind === 'result' ? u.err : { kind: 'error' as const };
      const inner = compilePatternCheck(pat.inner, `${scrExpr}.value`, innerT, ctx);
      return {
        cond: `(!${scrExpr}.ok && ${inner.cond})`,
        bindings: inner.bindings,
      };
    }
    case 'set': {
      if (pat.items.length === 0) {
        return { cond: `(${scrExpr}.length === 0)`, bindings: [] };
      }
      const elemT = u.kind === 'set' ? u.elem : { kind: 'error' as const };
      const cmp = compareFnExprForType(elemT, ctx);
      const members = pat.items.map((i) => `${JSON.stringify(i.name)} as const`);
      return {
        cond: `canonEq(${scrExpr}, canonSort([${members.join(', ')}], ${cmp}))`,
        bindings: [],
      };
    }
    case 'record': {
      const recT = unwrapType(resolveNamedTypeRef(ctx.area, ctx.program, pat.typeRef, []));
      const fields = recT.kind === 'record' ? recT.fields : u.kind === 'record' ? u.fields : undefined;
      const conds: string[] = [];
      const bindings: { name: string; expr: string; type: SemType }[] = [];
      for (const fp of pat.fields) {
        const ft = fields?.get(fp.name.name) ?? { kind: 'error' as const };
        const sub = compileSinglePatternCheck(fp.pattern, `${scrExpr}.${fp.name.name}`, ft, ctx);
        if (sub.cond !== 'true') conds.push(sub.cond);
        bindings.push(...sub.bindings);
      }
      return {
        cond: conds.length === 0 ? 'true' : `(${conds.join(' && ')})`,
        bindings,
      };
    }
    case 'variant': {
      const vNameStr = pat.name.segments[pat.name.segments.length - 1]!.name;
      if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
        return { cond: `(${scrExpr} === ${JSON.stringify(vNameStr)})`, bindings: [] };
      }
      if (u.kind === 'union') {
        const argTs = u.variants.get(vNameStr) ?? [];
        const conds: string[] = [`${scrExpr}.kind === ${JSON.stringify(vNameStr)}`];
        const bindings: { name: string; expr: string; type: SemType }[] = [];
        for (let i = 0; i < pat.args.length; i++) {
          const at = argTs[i] ?? { kind: 'error' as const };
          const argExpr = `(${scrExpr} as Extract<${resolveTypeNameTS(u, ctx)}, { kind: ${JSON.stringify(vNameStr)} }>).args[${i}]`;
          const sub = compileSinglePatternCheck(pat.args[i]!, argExpr, at, ctx);
          if (sub.cond !== 'true') conds.push(sub.cond);
          bindings.push(...sub.bindings);
        }
        return { cond: `(${conds.join(' && ')})`, bindings };
      }
      // Fallback if union type unknown
      if (pat.args.length === 0) {
        return {
          cond: `(typeof ${scrExpr} === 'string' ? ${scrExpr} === ${JSON.stringify(vNameStr)} : (${scrExpr} as { kind: string }).kind === ${JSON.stringify(vNameStr)})`,
          bindings: [],
        };
      }
      return { cond: 'false', bindings: [] };
    }
  }
}

function nextTmp(ctx: CompileContext, prefix = '_t'): string {
  return `${prefix}${++ctx.tmpCounter.value}`;
}

function compileExpr(expr: Expr, ctx: CompileContext, hint?: SemType): string {
  switch (expr.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return expr.value ? 'true' : 'false';
    case 'int':
      return `${expr.value}n`;
    case 'string':
      return JSON.stringify(expr.value);
    case 'none': {
      const hintU = hint !== undefined ? unwrapType(hint) : undefined;
      if (hintU?.kind === 'option' && needsBoxedOption(hintU.elem)) {
        return `(canonNone() as ${resolveTypeNameTS(hint!, ctx)})`;
      }
      return hint !== undefined ? `(null as ${resolveTypeNameTS(hint, ctx)})` : 'null';
    }
    case 'self':
      return ctx.vars.get('self') ?? 'v_self';
    case 'state_field':
      return `${ctx.ctxVar}.state.state.${expr.field.name}`;
    case 'unchanged_all': {
      const nextCtx = ctx.nextCtxVar ?? ctx.ctxVar;
      return `statesEqual(${ctx.ctxVar}.state, ${nextCtx}.state)`;
    }
    case 'paren':
      return `(${compileExpr(expr.inner, ctx, hint)})`;
    case 'labeled':
      return compileExpr(expr.expr, ctx, hint);

    case 'ref': {
      if (expr.name.segments.length === 1) {
        const name = expr.name.segments[0]!.name;
        const bound = ctx.vars.get(name);
        if (bound !== undefined) return bound;
      }
      const ctor = compileConstructorRef(expr.name, ctx, hint);
      if (ctor !== null) return ctor;
      return vName(expr.name.segments[expr.name.segments.length - 1]!.name);
    }

    case 'field': {
      const tt = unwrapType(inferExprType(expr.target, ctx));
      const targetCode = compileExpr(expr.target, ctx);
      if (tt.kind === 'entity') {
        return `readEntityField(${ctx.ctxVar}, ${JSON.stringify(tt.name)}, ${targetCode}).${expr.field.name}`;
      }
      if (tt.kind === 'atom') {
        return `(${ctx.ctxVar}.state.atomFields.${tt.name}.get(${targetCode})!).${expr.field.name}`;
      }
      return `${targetCode}.${expr.field.name}`;
    }

    case 'record_lit': {
      let recT: Extract<SemType, { kind: 'record' }> | undefined;
      if (expr.typeRef !== undefined) {
        const u = unwrapType(resolveNamedTypeRef(ctx.area, ctx.program, expr.typeRef, []));
        if (u.kind === 'record') recT = u;
      } else if (hint !== undefined) {
        const u = unwrapType(hint);
        if (u.kind === 'record') recT = u;
      }
      const orderedFields =
        recT !== undefined
          ? [...recT.fields.keys()]
              .map((fn) => expr.fields.find((f) => f.name.name === fn))
              .filter((f): f is NonNullable<typeof f> => f !== undefined)
          : expr.fields;
      const props = orderedFields.map((f) => {
        const ft = recT?.fields.get(f.name.name);
        return `${f.name.name}: ${compileExpr(f.value, ctx, ft)}`;
      });
      return `{ ${props.join(', ')} }`;
    }

    case 'with': {
      const recT = unwrapType(inferExprType(expr.target, ctx, hint));
      const recFields = recT.kind === 'record' ? recT.fields : undefined;
      const baseCode = compileExpr(expr.target, ctx, hint);
      const updates = expr.fields.map(
        (f) => `${f.name.name}: ${compileExpr(f.value, ctx, recFields?.get(f.name.name))}`,
      );
      return `{ ...${baseCode}, ${updates.join(', ')} }`;
    }

    case 'set_lit': {
      const u = hint !== undefined ? unwrapType(hint) : undefined;
      const elemT =
        u?.kind === 'set'
          ? u.elem
          : expr.elements[0] !== undefined
            ? inferExprType(expr.elements[0], ctx)
            : { kind: 'never' as const };
      if (expr.elements.length === 0) {
        const elTs = elemT.kind !== 'error' && elemT.kind !== 'never' ? resolveTypeNameTS(elemT, ctx) : 'never';
        return `([] as readonly (${elTs})[])`;
      }
      const els = expr.elements.map((e) => compileExpr(e, ctx, elemT)).join(', ');
      return `canonSort([${els}], ${compareFnExprForType(elemT, ctx)})`;
    }

    case 'list_lit': {
      const u = hint !== undefined ? unwrapType(hint) : undefined;
      const elemT =
        u?.kind === 'list'
          ? u.elem
          : expr.elements[0] !== undefined
            ? inferExprType(expr.elements[0], ctx)
            : { kind: 'never' as const };
      if (expr.elements.length === 0) {
        const elTs = elemT.kind !== 'error' && elemT.kind !== 'never' ? resolveTypeNameTS(elemT, ctx) : 'never';
        return `([] as readonly (${elTs})[])`;
      }
      return `[${expr.elements.map((e) => compileExpr(e, ctx, elemT)).join(', ')}]`;
    }

    case 'map_of': {
      const u = hint !== undefined ? unwrapType(hint) : undefined;
      const keyT =
        u?.kind === 'map'
          ? u.key
          : expr.entries[0] !== undefined
            ? inferExprType(expr.entries[0].key, ctx)
            : { kind: 'never' as const };
      const valT =
        u?.kind === 'map'
          ? u.value
          : expr.entries[0] !== undefined
            ? inferExprType(expr.entries[0].value, ctx)
            : { kind: 'never' as const };
      if (expr.entries.length === 0) {
        return `([] as readonly (readonly [${resolveTypeNameTS(keyT, ctx)}, ${resolveTypeNameTS(valT, ctx)}])[])`;
      }
      const entries = expr.entries
        .map((e) => `[${compileExpr(e.key, ctx, keyT)}, ${compileExpr(e.value, ctx, valT)}] as const`)
        .join(', ');
      return `canonSortEntries([${entries}], ${compareFnExprForType(keyT, ctx)})`;
    }

    case 'list_comp': {
      const iterT = unwrapType(inferExprType(expr.iter, ctx));
      const itemT = iterT.kind === 'list' || iterT.kind === 'set' ? iterT.elem : { kind: 'error' as const };
      const itemVar = vName(expr.item.name);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item.name, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item.name, itemT);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const iterCode = compileExpr(expr.iter, ctx);
      const bodyCode = compileExpr(expr.expr, subCtx);
      const resT = resolveTypeNameTS(inferExprType(expr.expr, subCtx), ctx);
      if (expr.where !== undefined) {
        const whereCode = compileExpr(expr.where, subCtx, { kind: 'bool' });
        return `(() => { const _out: (${resT})[] = []; for (const ${itemVar} of ${iterCode}) { if (${whereCode}) { _out.push(${bodyCode}); } } return _out; })()`;
      }
      return `${iterCode}.map((${itemVar}) => ${bodyCode})`;
    }

    case 'unary': {
      const inner = compileExpr(expr.operand, ctx);
      return expr.op === 'not' ? `(!(${inner}))` : `(-(${inner}))`;
    }

    case 'binary':
      return compileBinaryExpr(expr, ctx, hint);

    case 'quantified': {
      const iterT = unwrapType(inferExprType(expr.iter, ctx));
      const itemT = iterT.kind === 'list' || iterT.kind === 'set' ? iterT.elem : { kind: 'error' as const };
      const itemVar = vName(expr.item.name);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.item.name, itemVar);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.item.name, itemT);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const iterCode = compileExpr(expr.iter, ctx);
      const bodyCode = compileExpr(expr.body, subCtx, { kind: 'bool' });
      const fn = expr.quantifier === 'all' ? 'every' : 'some';
      return `${iterCode}.${fn}((${itemVar}) => ${bodyCode})`;
    }

    case 'if': {
      const armHint = hint ?? inferExprType(expr, ctx);
      const c = compileExpr(expr.cond, ctx, { kind: 'bool' });
      const t = compileExpr(expr.thenExpr, ctx, armHint);
      const e = compileExpr(expr.elseExpr, ctx, armHint);
      return `((${c}) ? (${t}) : (${e}))`;
    }

    case 'let': {
      const annT =
        expr.type !== undefined
          ? resolveTypeExpr(ctx.area, ctx.program, expr.type, [])
          : undefined;
      const valT = annT ?? inferExprType(expr.value, ctx);
      const valCode = compileExpr(expr.value, ctx, valT);
      const vn = vName(expr.name.name);
      const rf =
        annT !== undefined
          ? compileRuntimeRefinementCheck(vn, annT, `let ${expr.name.name}`, ctx)
          : null;
      const subVars = new Map(ctx.vars);
      subVars.set(expr.name.name, vn);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.name.name, valT);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const bodyCode = compileExpr(expr.body, subCtx, hint);
      const rfStmt = rf !== null ? ` ${rf}` : '';
      return `(() => { const ${vn} = ${valCode};${rfStmt} return ${bodyCode}; })()`;
    }

    case 'match': {
      const scrT = inferExprType(expr.scrutinee, ctx);
      const scrVar = nextTmp(ctx, '_m');
      const scrCode = compileExpr(expr.scrutinee, ctx, scrT);
      const branches: string[] = [];
      for (const arm of expr.arms) {
        const matched = compilePatternCheck(arm.pattern, scrVar, scrT, ctx);
        const subVars = new Map(ctx.vars);
        const subTypes = new Map(ctx.varTypes);
        const lets: string[] = [];
        for (const b of matched.bindings) {
          const vn = vName(b.name);
          subVars.set(b.name, vn);
          subTypes.set(b.name, b.type);
          lets.push(`const ${vn} = ${b.expr};`);
        }
        const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
        const rhsCode = compileExpr(arm.expr, subCtx, hint);
        branches.push(`if (${matched.cond}) { ${lets.join(' ')} return ${rhsCode}; }`);
      }
      branches.push(`throw new Error('Non-exhaustive match in oracle');`);
      return `(() => { const ${scrVar} = ${scrCode}; ${branches.join(' ')} })()`;
    }

    case 'builtin':
      return compileBuiltinCall(expr.name, expr.args, ctx, hint);

    case 'call': {
      if (expr.callee.kind !== 'ref') {
        throw new Error('Non-ref callee cannot be compiled.');
      }
      const qn = expr.callee.name;
      const cl = lookupCallable(ctx.area, ctx.program, qn).entry;
      if (cl !== undefined) {
        if (cl.kind === 'binds_fn') {
          return `((() => { throw new Error('External binds fn "${cl.name}" requires TypeScript bindings'); })() as ${resolveTypeNameTS(cl.returnType, ctx)})`;
        }
        if (cl.kind === 'rule' || cl.kind === 'grid') {
          const fnKey = callableKey(cl.area, cl.name);
          const fnName = ctx.ruleFnByKey.get(fnKey) ?? `fn_${sanitizeIdent(cl.name)}`;
          const isReader = ctx.isReaderByKey.get(fnKey) ?? cl.purity === 'state_reader';
          const argCodes = expr.args.map((a, i) => compileExpr(a, ctx, cl.params[i]?.type));
          const fullArgs = isReader ? [ctx.ctxVar, ...argCodes] : argCodes;
          return `${fnName}(${fullArgs.join(', ')})`;
        }
      }
      const segs = qn.segments;
      const targetName = segs[segs.length - 1]!.name;
      const ctorType = resolveTypeCtorOrLookup(ctx.area, ctx.program, qn, hint);
      const cu = unwrapType(ctorType);
      if (cu.kind === 'union') {
        const argTs = cu.variants.get(targetName) ?? [];
        const argCodes = expr.args.map((a, i) => compileExpr(a, ctx, argTs[i]));
        if (argCodes.length === 0) {
          return `{ kind: ${JSON.stringify(targetName)} as const }`;
        }
        return `{ kind: ${JSON.stringify(targetName)} as const, args: [${argCodes.join(', ')}] as const }`;
      }
      if (segs.length === 1) {
        return compileBuiltinCall(targetName, expr.args, ctx, hint);
      }
      return `(() => { throw new Error('Unresolved call ${targetName}'); })()`;
    }
  }
}

function compileBinaryExpr(
  expr: Extract<Expr, { kind: 'binary' }>,
  ctx: CompileContext,
  _hint?: SemType,
): string {
  switch (expr.op) {
    case 'and':
      return `((${compileExpr(expr.left, ctx, { kind: 'bool' })}) && (${compileExpr(expr.right, ctx, { kind: 'bool' })}))`;
    case 'or':
      return `((${compileExpr(expr.left, ctx, { kind: 'bool' })}) || (${compileExpr(expr.right, ctx, { kind: 'bool' })}))`;
    case 'implies':
      return `(!(${compileExpr(expr.left, ctx, { kind: 'bool' })}) || (${compileExpr(expr.right, ctx, { kind: 'bool' })}))`;
    case '==':
    case '!=': {
      const lt = inferExprType(expr.left, ctx);
      const rt = inferExprType(expr.right, ctx);
      const hint =
        optionDepth(lt) >= optionDepth(rt) && lt.kind !== 'error' && lt.kind !== 'never'
          ? lt
          : rt.kind !== 'error' && rt.kind !== 'never'
            ? rt
            : undefined;
      const l = compileExpr(expr.left, ctx, hint);
      const r = compileExpr(expr.right, ctx, hint);
      return expr.op === '==' ? `canonEq(${l}, ${r})` : `(!canonEq(${l}, ${r}))`;
    }
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const lt = unwrapType(inferExprType(expr.left, ctx));
      const rt = unwrapType(inferExprType(expr.right, ctx));
      const t = lt.kind !== 'error' && lt.kind !== 'never' ? lt : rt;
      const l = compileExpr(expr.left, ctx, t);
      const r = compileExpr(expr.right, ctx, t);
      if (t.kind === 'set') {
        const helper =
          expr.op === '<='
            ? 'setSubset'
            : expr.op === '<'
              ? 'setStrictSubset'
              : expr.op === '>='
                ? 'setSuperset'
                : 'setStrictSuperset';
        return `${helper}(${l}, ${r})`;
      }
      if (t.kind === 'lattice') {
        const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
        return `(ORDINAL_${tsName}[${l}] ${expr.op} ORDINAL_${tsName}[${r}])`;
      }
      return `((${l}) ${expr.op} (${r}))`;
    }
    case '+':
    case '-':
    case '*':
      return `((${compileExpr(expr.left, ctx, { kind: 'int' })}) ${expr.op} (${compileExpr(expr.right, ctx, { kind: 'int' })}))`;
    case 'div':
      return `divInt(${compileExpr(expr.left, ctx, { kind: 'int' })}, ${compileExpr(expr.right, ctx, { kind: 'int' })})`;
    case 'mod':
      return `modInt(${compileExpr(expr.left, ctx, { kind: 'int' })}, ${compileExpr(expr.right, ctx, { kind: 'int' })})`;
    case 'in':
    case 'not in': {
      if (expr.right.kind === 'ref' && expr.right.name.segments.length <= 2) {
        const ref =
          expr.right.name.segments.length === 2
            ? {
                area: expr.right.name.segments[0]!,
                name: expr.right.name.segments[1]!,
                span: expr.right.name.span,
              }
            : { name: expr.right.name.segments[0]!, span: expr.right.name.span };
        const tEntry = lookupType(ctx.area, expr.right.name.segments[expr.right.name.segments.length - 1]!.name);
        const resolved = tEntry !== undefined ? unwrapType(resolveNamedTypeRef(ctx.area, ctx.program, ref, [])) : undefined;
        if (resolved !== undefined && (resolved.kind === 'subset' || resolved.kind === 'enum')) {
          const tsName = ctx.tsNameByKey.get(typeKey(resolved.area, resolved.name)) ?? sanitizeIdent(resolved.name);
          const l = compileExpr(expr.left, ctx, resolved);
          return expr.op === 'in' ? `is_${tsName}(${l})` : `!is_${tsName}(${l})`;
        }
      }
      const rt = unwrapType(inferExprType(expr.right, ctx));
      const keyHint = rt.kind === 'set' || rt.kind === 'list' ? rt.elem : rt.kind === 'map' ? rt.key : undefined;
      const l = compileExpr(expr.left, ctx, keyHint);
      const r = compileExpr(expr.right, ctx, rt);
      const check =
        rt.kind === 'map'
          ? `${r}.some(([ek]) => canonEq(ek, ${l}))`
          : `${r}.some((el) => canonEq(el, ${l}))`;
      return expr.op === 'in' ? check : `(!(${check}))`;
    }
    case 'union':
    case 'inter':
    case 'diff': {
      const lt = unwrapType(inferExprType(expr.left, ctx));
      const rt = unwrapType(inferExprType(expr.right, ctx));
      const setT = lt.kind === 'set' && lt.elem.kind !== 'never' ? lt : rt;
      const elemT = setT.kind === 'set' ? setT.elem : ({ kind: 'never' } as const);
      const l = compileExpr(expr.left, ctx, setT);
      const r = compileExpr(expr.right, ctx, setT);
      const cmp = compareFnExprForType(elemT, ctx);
      const helper =
        expr.op === 'union' ? 'setUnion' : expr.op === 'inter' ? 'setInter' : 'setDiff';
      return `${helper}(${l}, ${r}, ${cmp})`;
    }
    case '..':
      return `([] as readonly bigint[])`;
  }
}

function compileBuiltinCall(
  name: string,
  args: readonly Expr[],
  ctx: CompileContext,
  hint?: SemType,
): string {
  const hintU = hint !== undefined ? unwrapType(hint) : undefined;
  switch (name) {
    case 'some': {
      const elemHint = hintU?.kind === 'option' ? hintU.elem : inferExprType(args[0]!, ctx);
      const elemCode = compileExpr(args[0]!, ctx, elemHint);
      const boxed =
        (hintU?.kind === 'option' && needsBoxedOption(hintU.elem)) || needsBoxedOption(elemHint);
      return boxed ? `canonSome(${elemCode})` : elemCode;
    }
    case 'ok':
      return `ok(${compileExpr(args[0]!, ctx, hintU?.kind === 'result' ? hintU.ok : undefined)})`;
    case 'err':
      return `err(${compileExpr(args[0]!, ctx, hintU?.kind === 'result' ? hintU.err : undefined)})`;
    case 'is_ok':
      return `(${compileExpr(args[0]!, ctx)}).ok`;
    case 'is_err':
      return `(!(${compileExpr(args[0]!, ctx)}).ok)`;
    case 'bottom':
    case 'top': {
      const ref = args[0]!;
      if (ref.kind === 'ref') {
        const segs = ref.name.segments;
        const r =
          segs.length === 2
            ? { area: segs[0]!, name: segs[1]!, span: ref.name.span }
            : { name: segs[0]!, span: ref.name.span };
        const lt = unwrapType(resolveNamedTypeRef(ctx.area, ctx.program, r, []));
        if (lt.kind === 'lattice' && lt.members.length > 0) {
          const m = name === 'bottom' ? lt.members[0]! : lt.members[lt.members.length - 1]!;
          return `${JSON.stringify(m)} as const`;
        }
      }
      return 'undefined';
    }
    case 'min':
    case 'max': {
      const lt = inferExprType(args[0]!, ctx, hint);
      const cmp = compareFnExprForType(lt, ctx);
      const a = compileExpr(args[0]!, ctx, lt);
      const b = compileExpr(args[1]!, ctx, lt);
      return name === 'min' ? `minVal(${a}, ${b}, ${cmp})` : `maxVal(${a}, ${b}, ${cmp})`;
    }
    case 'min_of':
    case 'max_of': {
      const colT = unwrapType(inferExprType(args[0]!, ctx));
      const elemT = colT.kind === 'set' || colT.kind === 'list' ? colT.elem : hint ?? { kind: 'error' as const };
      const cmp = compareFnExprForType(elemT, ctx);
      const col = compileExpr(args[0]!, ctx);
      const def = compileExpr(args[1]!, ctx, elemT);
      return name === 'min_of' ? `minOf(${col}, ${def}, ${cmp})` : `maxOf(${col}, ${def}, ${cmp})`;
    }
    case 'size':
      return `BigInt((${compileExpr(args[0]!, ctx)}).length)`;
    case 'is_empty':
      return `((${compileExpr(args[0]!, ctx)}).length === 0)`;
    case 'len': {
      const at = unwrapType(inferExprType(args[0]!, ctx));
      const arg = compileExpr(args[0]!, ctx);
      return at.kind === 'string' ? `BigInt([...(${arg})].length)` : `BigInt((${arg}).length)`;
    }
    case 'contains':
      return `(${compileExpr(args[0]!, ctx, { kind: 'string' })}).includes(${compileExpr(args[1]!, ctx, { kind: 'string' })})`;
    case 'concat':
      return `[...(${compileExpr(args[0]!, ctx, hint)}), ...(${compileExpr(args[1]!, ctx, hint)})]`;
    case 'get': {
      const mt = unwrapType(inferExprType(args[0]!, ctx));
      const keyT = mt.kind === 'map' ? mt.key : undefined;
      const valT = mt.kind === 'map' ? mt.value : undefined;
      const helper = valT !== undefined && needsBoxedOption(valT) ? 'mapGetOpt' : 'mapGet';
      return `${helper}(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx, keyT)})`;
    }
    case 'put': {
      const mt = unwrapType(inferExprType(args[0]!, ctx, hint));
      const keyT = mt.kind === 'map' ? mt.key : { kind: 'error' as const };
      const valT = mt.kind === 'map' ? mt.value : undefined;
      return `mapPut(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx, keyT)}, ${compileExpr(args[2]!, ctx, valT)}, ${compareFnExprForType(keyT, ctx)})`;
    }
    case 'remove': {
      const mt = unwrapType(inferExprType(args[0]!, ctx, hint));
      const keyT = mt.kind === 'map' ? mt.key : undefined;
      return `mapRemove(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx, keyT)})`;
    }
    case 'keys': {
      const mt = unwrapType(inferExprType(args[0]!, ctx));
      const keyT = mt.kind === 'map' ? mt.key : { kind: 'error' as const };
      return `canonSort(${compileExpr(args[0]!, ctx)}.map(([k]) => k), ${compareFnExprForType(keyT, ctx)})`;
    }
    case 'unwrap_or': {
      const ot = unwrapType(inferExprType(args[0]!, ctx));
      const fbT = args[1] !== undefined ? inferExprType(args[1], ctx, hint) : hint;
      const fallbackElemT = hint ?? fbT;
      const elemT =
        ot.kind === 'option' &&
        ot.elem.kind !== 'never' &&
        ot.elem.kind !== 'error' &&
        (fallbackElemT === undefined || optionDepth(ot.elem) >= optionDepth(fallbackElemT))
          ? ot.elem
          : fallbackElemT;
      const boxed = elemT !== undefined && needsBoxedOption(elemT);
      const optCode = compileExpr(
        args[0]!,
        ctx,
        elemT !== undefined ? { kind: 'option', elem: elemT } : undefined,
      );
      const fbCode = compileExpr(args[1]!, ctx, elemT);
      return boxed
        ? `(((_o) => (_o.tag === 'some' ? _o.value : ${fbCode}))(${optCode}))`
        : `(((_o) => (_o !== null ? _o : ${fbCode}))(${optCode}))`;
    }
    case 'map_empty':
      return hint !== undefined
        ? `([] as ${resolveTypeNameTS(hint, ctx)})`
        : '([] as readonly (readonly [never, never])[])';
    case 'live': {
      const argT = unwrapType(inferExprType(args[0]!, ctx));
      const arg = compileExpr(args[0]!, ctx);
      if (argT.kind === 'entity') {
        return `${ctx.ctxVar}.state.entities.${argT.name}.has(${arg})`;
      }
      return 'false';
    }
    case 'instances': {
      const target = args[0]!;
      if (target.kind === 'ref') {
        const nameStr = target.name.segments[target.name.segments.length - 1]!.name;
        const td = lookupType(ctx.area, nameStr);
        const u = td !== undefined ? unwrapType(td.semType) : undefined;
        if (u?.kind === 'entity') {
          return `canonSort([...${ctx.ctxVar}.state.entities.${u.name}.keys()], compareHandles)`;
        }
        if (u?.kind === 'atom') {
          return `${ctx.ctxVar}.state.atoms.${u.name}`;
        }
      }
      return '([] as readonly never[])';
    }
    case 'next': {
      const nextVar = ctx.nextCtxVar ?? ctx.ctxVar;
      return compileExpr(args[0]!, cloneCompileCtx(ctx, { ctxVar: nextVar }), hint);
    }
    case 'at': {
      const stateExpr = args[0]!;
      if (stateExpr.kind === 'ref' && stateExpr.name.segments.length === 1) {
        const sVar = ctx.vars.get(stateExpr.name.segments[0]!.name) ?? ctx.ctxVar;
        return compileExpr(args[1]!, cloneCompileCtx(ctx, { ctxVar: sVar }), hint);
      }
      return compileExpr(args[1]!, ctx, hint);
    }
    case 'once':
    case 'historically': {
      const slot = ctx.temporalSlots.get(args[0]!);
      if (slot !== undefined) {
        const memVar = ctx.memVar ?? '_mem';
        return `(${memVar}[${slot}] ?? false)`;
      }
      return compileExpr(args[0]!, ctx, { kind: 'bool' });
    }
    case 'unchanged': {
      const nextVar = ctx.nextCtxVar ?? ctx.ctxVar;
      const checks: string[] = [];
      for (const a of args) {
        if (a.kind === 'state_field') {
          const fn = a.field.name;
          checks.push(`canonEq(${ctx.ctxVar}.state.state.${fn}, ${nextVar}.state.state.${fn})`);
        } else if (a.kind === 'ref' && a.name.segments.length === 1) {
          const nm = a.name.segments[0]!.name;
          const td = ctx.area.types.get(nm);
          if (td !== undefined && unwrapType(td.semType).kind === 'entity') {
            checks.push(`entityPoolEqual(${ctx.ctxVar}.state.entities.${nm}, ${nextVar}.state.entities.${nm})`);
            continue;
          }
          const at = unwrapType(inferExprType(a, ctx));
          if (at.kind === 'entity') {
            const code = compileExpr(a, ctx);
            checks.push(
              `(canonEq(${ctx.ctxVar}.state.entities.${at.name}.get(${code}) ?? null, ${nextVar}.state.entities.${at.name}.get(${code}) ?? null))`,
            );
          }
        }
      }
      return checks.length === 0 ? 'true' : `(${checks.join(' && ')})`;
    }
    default:
      return 'undefined';
  }
}

function collectTemporalNodes(
  expr: Expr,
  entries: TemporalEntry[],
  argSlotMap: Map<Expr, number>,
): void {
  switch (expr.kind) {
    case 'paren':
    case 'labeled':
      collectTemporalNodes(expr.kind === 'paren' ? expr.inner : expr.expr, entries, argSlotMap);
      return;
    case 'unary':
      collectTemporalNodes(expr.operand, entries, argSlotMap);
      return;
    case 'binary':
      collectTemporalNodes(expr.left, entries, argSlotMap);
      collectTemporalNodes(expr.right, entries, argSlotMap);
      return;
    case 'field':
      collectTemporalNodes(expr.target, entries, argSlotMap);
      return;
    case 'with':
      collectTemporalNodes(expr.target, entries, argSlotMap);
      for (const f of expr.fields) collectTemporalNodes(f.value, entries, argSlotMap);
      return;
    case 'record_lit':
      for (const f of expr.fields) collectTemporalNodes(f.value, entries, argSlotMap);
      return;
    case 'set_lit':
    case 'list_lit':
      for (const el of expr.elements) collectTemporalNodes(el, entries, argSlotMap);
      return;
    case 'map_of':
      for (const e of expr.entries) {
        collectTemporalNodes(e.key, entries, argSlotMap);
        collectTemporalNodes(e.value, entries, argSlotMap);
      }
      return;
    case 'list_comp':
      collectTemporalNodes(expr.expr, entries, argSlotMap);
      collectTemporalNodes(expr.iter, entries, argSlotMap);
      if (expr.where !== undefined) collectTemporalNodes(expr.where, entries, argSlotMap);
      return;
    case 'quantified':
      collectTemporalNodes(expr.iter, entries, argSlotMap);
      collectTemporalNodes(expr.body, entries, argSlotMap);
      return;
    case 'if':
      collectTemporalNodes(expr.cond, entries, argSlotMap);
      collectTemporalNodes(expr.thenExpr, entries, argSlotMap);
      collectTemporalNodes(expr.elseExpr, entries, argSlotMap);
      return;
    case 'let':
      collectTemporalNodes(expr.value, entries, argSlotMap);
      collectTemporalNodes(expr.body, entries, argSlotMap);
      return;
    case 'match':
      collectTemporalNodes(expr.scrutinee, entries, argSlotMap);
      for (const a of expr.arms) collectTemporalNodes(a.expr, entries, argSlotMap);
      return;
    case 'builtin':
    case 'call': {
      const name =
        expr.kind === 'builtin'
          ? expr.name
          : expr.callee.kind === 'ref' && expr.callee.name.segments.length === 1
            ? expr.callee.name.segments[0]!.name
            : '';
      if ((name === 'once' || name === 'historically') && expr.args.length === 1) {
        const arg = expr.args[0]!;
        collectTemporalNodes(arg, entries, argSlotMap);
        const slot = entries.length;
        entries.push({ slot, op: name, arg });
        argSlotMap.set(arg, slot);
        return;
      }
      for (const a of expr.args) collectTemporalNodes(a, entries, argSlotMap);
      return;
    }
    default:
      return;
  }
}

/**
 * Generates recursive `@label` diagnosis function expression per DESIGN.md §8.1.
 * Evaluates only on a falsified law branch.
 */
function compileDiagnoseExpr(expr: Expr, ctx: CompileContext): string {
  switch (expr.kind) {
    case 'paren':
      return compileDiagnoseExpr(expr.inner, ctx);
    case 'labeled': {
      const sub = compileDiagnoseExpr(expr.expr, ctx);
      const lbl = JSON.stringify(expr.label.name);
      const fallback = sub === 'null' ? lbl : `((${sub}) ?? ${lbl})`;
      return `(() => { if (${compileExpr(expr.expr, ctx, { kind: 'bool' })}) return null; return ${fallback}; })()`;
    }
    case 'binary': {
      if (expr.op === 'and') {
        const leftCond = compileExpr(expr.left, ctx, { kind: 'bool' });
        const leftDiag = compileDiagnoseExpr(expr.left, ctx);
        const rightCond = compileExpr(expr.right, ctx, { kind: 'bool' });
        const rightDiag = compileDiagnoseExpr(expr.right, ctx);
        if (leftDiag === 'null' && rightDiag === 'null') return 'null';
        return `(() => { if (!(${leftCond})) return ${leftDiag}; if (!(${rightCond})) return ${rightDiag}; return null; })()`;
      }
      if (expr.op === 'implies') {
        const antCond = compileExpr(expr.left, ctx, { kind: 'bool' });
        const consDiag = compileDiagnoseExpr(expr.right, ctx);
        if (consDiag === 'null') return 'null';
        return `((${antCond}) ? (${consDiag}) : null)`;
      }
      if (expr.op === 'or') {
        const leftCond = compileExpr(expr.left, ctx, { kind: 'bool' });
        const rightCond = compileExpr(expr.right, ctx, { kind: 'bool' });
        const leftDiag = compileDiagnoseExpr(expr.left, ctx);
        const rightDiag = compileDiagnoseExpr(expr.right, ctx);
        if (leftDiag === 'null' && rightDiag === 'null') return 'null';
        const merged =
          leftDiag === 'null'
            ? rightDiag
            : rightDiag === 'null'
              ? leftDiag
              : `((${leftDiag}) ?? (${rightDiag}))`;
        return `(() => { if (!(${leftCond}) && !(${rightCond})) return ${merged}; return null; })()`;
      }
      return 'null';
    }
    case 'unary':
      // Per §8.1: `not A` stops and returns `null`.
      return 'null';
    case 'quantified': {
      if (expr.quantifier === 'all') {
        const iterT = unwrapType(inferExprType(expr.iter, ctx));
        const itemT = iterT.kind === 'list' || iterT.kind === 'set' ? iterT.elem : { kind: 'error' as const };
        const itemVar = vName(expr.item.name);
        const subVars = new Map(ctx.vars);
        subVars.set(expr.item.name, itemVar);
        const subTypes = new Map(ctx.varTypes);
        subTypes.set(expr.item.name, itemT);
        const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
        const iterCode = compileExpr(expr.iter, ctx);
        const sortedIter = `canonSort(${iterCode}, ${compareFnExprForType(itemT, ctx)})`;
        const bodyCond = compileExpr(expr.body, subCtx, { kind: 'bool' });
        const bodyDiag = compileDiagnoseExpr(expr.body, subCtx);
        if (bodyDiag === 'null') return 'null';
        return `(() => { for (const ${itemVar} of ${sortedIter}) { if (!(${bodyCond})) return ${bodyDiag}; } return null; })()`;
      }
      return 'null';
    }
    case 'if': {
      const c = compileExpr(expr.cond, ctx, { kind: 'bool' });
      const td = compileDiagnoseExpr(expr.thenExpr, ctx);
      const ed = compileDiagnoseExpr(expr.elseExpr, ctx);
      if (td === 'null' && ed === 'null') return 'null';
      return `((${c}) ? (${td}) : (${ed}))`;
    }
    case 'let': {
      const valT =
        expr.type !== undefined
          ? resolveTypeExpr(ctx.area, ctx.program, expr.type, [])
          : inferExprType(expr.value, ctx);
      const valCode = compileExpr(expr.value, ctx, valT);
      const vn = vName(expr.name.name);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.name.name, vn);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.name.name, valT);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      return `(() => { const ${vn} = ${valCode}; return ${compileDiagnoseExpr(expr.body, subCtx)}; })()`;
    }
    default:
      return 'null';
  }
}

function extractLinearIntBounds(whereExpr: Expr | undefined, area: AreaEnv, program: ProgramEnv): {
  min: bigint;
  max: bigint;
  nonLinear: Expr[];
} {
  const DEFAULT_MIN = -1_000_000n;
  const DEFAULT_MAX = 1_000_000n;
  if (whereExpr === undefined) {
    return { min: DEFAULT_MIN, max: DEFAULT_MAX, nonLinear: [] };
  }
  const conjuncts: Expr[] = [];
  const flattenAnd = (e: Expr): void => {
    if (e.kind === 'paren') {
      flattenAnd(e.inner);
      return;
    }
    if (e.kind === 'binary' && e.op === 'and') {
      flattenAnd(e.left);
      flattenAnd(e.right);
      return;
    }
    conjuncts.push(e);
  };
  flattenAnd(whereExpr);

  let lb: bigint | undefined;
  let ub: bigint | undefined;
  const nonLinear: Expr[] = [];

  const isSelf = (e: Expr): boolean =>
    e.kind === 'self' || (e.kind === 'paren' && isSelf(e.inner));

  for (const c of conjuncts) {
    if (c.kind === 'binary' && (c.op === '<=' || c.op === '<' || c.op === '>=' || c.op === '>' || c.op === '==')) {
      if (isSelf(c.left)) {
        const k = extractConstInt(c.right);
        if (k !== null) {
          const bk = BigInt(k);
          if (c.op === '>=') lb = lb === undefined || bk > lb ? bk : lb;
          else if (c.op === '>') lb = lb === undefined || bk + 1n > lb ? bk + 1n : lb;
          else if (c.op === '<=') ub = ub === undefined || bk < ub ? bk : ub;
          else if (c.op === '<') ub = ub === undefined || bk - 1n < ub ? bk - 1n : ub;
          else {
            lb = lb === undefined || bk > lb ? bk : lb;
            ub = ub === undefined || bk < ub ? bk : ub;
          }
          continue;
        }
      } else if (isSelf(c.right)) {
        const k = extractConstInt(c.left);
        if (k !== null) {
          const bk = BigInt(k);
          if (c.op === '<=') lb = lb === undefined || bk > lb ? bk : lb;
          else if (c.op === '<') lb = lb === undefined || bk + 1n > lb ? bk + 1n : lb;
          else if (c.op === '>=') ub = ub === undefined || bk < ub ? bk : ub;
          else if (c.op === '>') ub = ub === undefined || bk - 1n < ub ? bk - 1n : ub;
          else {
            lb = lb === undefined || bk > lb ? bk : lb;
            ub = ub === undefined || bk < ub ? bk : ub;
          }
          continue;
        }
      }
    }
    nonLinear.push(c);
  }
  void area;
  void program;

  let min = lb ?? DEFAULT_MIN;
  let max = ub ?? DEFAULT_MAX;
  if (lb !== undefined && ub === undefined && min > max) {
    max = min + 1_000_000n;
  }
  if (ub !== undefined && lb === undefined && min > max) {
    min = max - 1_000_000n;
  }
  return { min, max, nonLinear };
}

function stringUnitArb(alphabet: StringAlphabet): string {
  switch (alphabet) {
    case 'utf8':
      return "'grapheme-composite'";
    case 'ascii_printable':
      return "'grapheme-ascii'";
    case 'digits':
      return `fc.constantFrom(...'0123456789'.split(''))`;
    case 'hex':
      return `fc.constantFrom(...'0123456789abcdef'.split(''))`;
  }
}

function entityAtomGuards(
  t: SemType,
  stateVar: string,
  mandatoryOnly = false,
): string[] {
  const reqEntities = new Set<string>();
  const reqAtoms = new Set<string>();
  if (mandatoryOnly) {
    collectMandatoryEntityOrAtomParams(t, reqEntities, reqAtoms);
  } else {
    collectReferencedEntityOrAtomParams(t, reqEntities, reqAtoms);
  }
  const guards: string[] = [];
  for (const e of reqEntities) guards.push(`${stateVar}.entities.${e}.size > 0`);
  for (const a of reqAtoms) guards.push(`${stateVar}.atoms.${a}.length > 0`);
  return guards;
}

function compileTypeArbitrary(
  t: SemType,
  ctx: CompileContext,
  stateVarForEntities?: string,
): string {
  const sVar = stateVarForEntities ?? 's0';
  const baseArb = (() => {
    switch (t.kind) {
      case 'unit':
        return 'fc.constant(undefined)';
      case 'bool':
        return 'fc.boolean()';
      case 'enum':
      case 'lattice':
      case 'subset': {
        const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
        return `fc.constantFrom(...MEMBERS_${tsName})`;
      }
      case 'atom': {
        const tsName = resolveTypeNameTS(t, ctx);
        return `(${sVar}.atoms.${t.name}.length > 0 ? fc.constantFrom(...${sVar}.atoms.${t.name}) : fc.constant(undefined as unknown as ${tsName}).map((): ${tsName} => { throw new Error('Empty atom pool ${t.name}'); }))`;
      }
      case 'entity': {
        const tsName = resolveTypeNameTS(t, ctx);
        return `(${sVar}.entities.${t.name}.size > 0 ? fc.constantFrom(...Array.from(${sVar}.entities.${t.name}.keys())) : fc.constant(undefined as unknown as ${tsName}).map((): ${tsName} => { throw new Error('Empty entity pool ${t.name}'); }))`;
      }
      case 'int':
        return 'fc.bigInt({ min: -1_000_000n, max: 1_000_000n })';
      case 'string':
        return `fc.string({ minLength: 0, maxLength: 64, unit: 'grapheme-composite' })`;
      case 'refined': {
        if (t.base === 'int') {
          return `fc.bigInt({ min: ${t.min}n, max: ${t.max}n })`;
        }
        const minLength = Math.max(0, t.min);
        const maxLength = Math.max(minLength, t.max);
        const unit = stringUnitArb(t.alphabet ?? 'utf8');
        return `fc.string({ minLength: ${minLength}, maxLength: ${maxLength}, unit: ${unit} })`;
      }
      case 'refined_alias': {
        const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
        if (unwrapType(t.base).kind === 'int') {
          const { min, max, nonLinear } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
          if (min > max) {
            return "fc.constant(0n).map((): bigint => { throw new Error('Unsatisfiable Int refinement domain'); })";
          }
          let code = `fc.bigInt({ min: ${min}n, max: ${max}n })`;
          for (const nl of nonLinear) {
            const subVars = new Map<string, string>([['self', 'v_self']]);
            const pred = compileExpr(nl, cloneCompileCtx(ctx, { vars: subVars, selfType: t.base }), { kind: 'bool' });
            code += `.filter((v_self) => ${pred})`;
          }
          return code;
        }
        const base = compileTypeArbitrary(t.base, ctx, stateVarForEntities);
        return `${base}.filter(wf_${tsName})`;
      }
      case 'option': {
        const boxed = needsBoxedOption(t.elem);
        const fullArb = boxed
          ? `fc.oneof(fc.constant(canonNone()), ${compileTypeArbitrary(t.elem, ctx, stateVarForEntities)}.map(canonSome))`
          : `fc.option(${compileTypeArbitrary(t.elem, ctx, stateVarForEntities)}, { nil: null })`;
        const guards = entityAtomGuards(t.elem, sVar);
        if (guards.length > 0) {
          const emptyFallback = boxed
            ? `canonNone<${resolveTypeNameTS(t.elem, ctx)}>()`
            : `(null as ${resolveTypeNameTS(t, ctx)})`;
          return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant(${emptyFallback}))`;
        }
        return fullArb;
      }
      case 'result': {
        const okTs = resolveTypeNameTS(t.ok, ctx);
        const errTs = resolveTypeNameTS(t.err, ctx);
        const okBranch = `${compileTypeArbitrary(t.ok, ctx, stateVarForEntities)}.map((v) => ok<${okTs}, ${errTs}>(v))`;
        const errBranch = `${compileTypeArbitrary(t.err, ctx, stateVarForEntities)}.map((e) => err<${errTs}, ${okTs}>(e))`;
        const okGuards = entityAtomGuards(t.ok, sVar, true);
        const errGuards = entityAtomGuards(t.err, sVar, true);
        if (okGuards.length > 0 || errGuards.length > 0) {
          const okCond = okGuards.length > 0 ? okGuards.join(' && ') : 'true';
          const errCond = errGuards.length > 0 ? errGuards.join(' && ') : 'true';
          return `(() => { const _bs: fc.Arbitrary<CanonResult<${okTs}, ${errTs}>>[] = []; if (${okCond}) _bs.push(${okBranch}); if (${errCond}) _bs.push(${errBranch}); return _bs.length > 0 ? fc.oneof(..._bs) : fc.oneof(${okBranch}, ${errBranch}); })()`;
        }
        return `fc.oneof(${okBranch}, ${errBranch})`;
      }
      case 'list': {
        const minLength = t.lenBounds?.min ?? 0;
        const maxLength = t.lenBounds?.max ?? Math.max(12, minLength);
        const fullArb = `fc.array(${compileTypeArbitrary(t.elem, ctx, stateVarForEntities)}, { minLength: ${minLength}, maxLength: ${maxLength} })`;
        if (minLength === 0) {
          const guards = entityAtomGuards(t.elem, sVar);
          if (guards.length > 0) {
            return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant([] as (${resolveTypeNameTS(t.elem, ctx)})[]))`;
          }
        }
        return fullArb;
      }
      case 'set': {
        const cmp = compareFnExprForType(t.elem, ctx);
        const fullArb = `fc.uniqueArray(${compileTypeArbitrary(t.elem, ctx, stateVarForEntities)}, { comparator: canonEq }).map((xs) => canonSort(xs, ${cmp}))`;
        const guards = entityAtomGuards(t.elem, sVar);
        if (guards.length > 0) {
          return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant([] as ${resolveTypeNameTS(t, ctx)}))`;
        }
        return fullArb;
      }
      case 'map': {
        const cmp = compareFnExprForType(t.key, ctx);
        const fullArb = `fc.uniqueArray(fc.tuple(${compileTypeArbitrary(t.key, ctx, stateVarForEntities)}, ${compileTypeArbitrary(t.value, ctx, stateVarForEntities)}), { selector: ([k]) => k, comparator: canonEq }).map((xs) => canonSortEntries(xs, ${cmp}))`;
        const guards = [...new Set([...entityAtomGuards(t.key, sVar), ...entityAtomGuards(t.value, sVar)])];
        if (guards.length > 0) {
          return `((${guards.join(' && ')}) ? ${fullArb} : fc.constant([] as ${resolveTypeNameTS(t, ctx)}))`;
        }
        return fullArb;
      }
      case 'record': {
        const entries = [...t.fields.entries()]
          .map(([fn, ft]) => `${fn}: ${compileTypeArbitrary(ft, ctx, stateVarForEntities)}`)
          .join(', ');
        return `fc.record({ ${entries} })`;
      }
      case 'union': {
        const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
        const branches: { readonly expr: string; readonly guards: readonly string[] }[] = [];
        for (const [vNameStr, argTs] of t.variants) {
          const expr =
            argTs.length === 0
              ? `fc.constant({ kind: ${JSON.stringify(vNameStr)} as const } as ${tsName})`
              : `fc.tuple(${argTs.map((at) => compileTypeArbitrary(at, ctx, stateVarForEntities)).join(', ')}).map((args) => ({ kind: ${JSON.stringify(vNameStr)} as const, args } as ${tsName}))`;
          const vGuards = [...new Set(argTs.flatMap((at) => entityAtomGuards(at, sVar, true)))];
          branches.push({ expr, guards: vGuards });
        }
        if (branches.some((b) => b.guards.length > 0)) {
          const pushLines = branches
            .map((b) =>
              b.guards.length > 0
                ? `if (${b.guards.join(' && ')}) _bs.push(${b.expr});`
                : `_bs.push(${b.expr});`,
            )
            .join(' ');
          return `(() => { const _bs: fc.Arbitrary<${tsName}>[] = []; ${pushLines} return _bs.length > 0 ? fc.oneof(..._bs) : fc.oneof(${branches.map((b) => b.expr).join(', ')}); })()`;
        }
        return `fc.oneof(${branches.map((b) => b.expr).join(', ')})`;
      }
      default:
        return 'fc.constant(undefined as unknown as never)';
    }
  })();
  return baseArb;
}

function collectReferencedEntityOrAtomParams(
  t: SemType,
  outEntities: Set<string>,
  outAtoms: Set<string>,
  visited = new Set<SemType>(),
): void {
  if (visited.has(t)) return;
  visited.add(t);
  switch (t.kind) {
    case 'entity':
      outEntities.add(t.name);
      return;
    case 'atom':
      outAtoms.add(t.name);
      return;
    case 'refined':
      return;
    case 'refined_alias':
      collectReferencedEntityOrAtomParams(t.base, outEntities, outAtoms, visited);
      return;
    case 'option':
    case 'list':
    case 'set':
      collectReferencedEntityOrAtomParams(t.elem, outEntities, outAtoms, visited);
      return;
    case 'result':
      collectReferencedEntityOrAtomParams(t.ok, outEntities, outAtoms, visited);
      collectReferencedEntityOrAtomParams(t.err, outEntities, outAtoms, visited);
      return;
    case 'map':
      collectReferencedEntityOrAtomParams(t.key, outEntities, outAtoms, visited);
      collectReferencedEntityOrAtomParams(t.value, outEntities, outAtoms, visited);
      return;
    case 'record':
      for (const ft of t.fields.values()) collectReferencedEntityOrAtomParams(ft, outEntities, outAtoms, visited);
      return;
    case 'union':
      for (const args of t.variants.values()) {
        for (const at of args) collectReferencedEntityOrAtomParams(at, outEntities, outAtoms, visited);
      }
      return;
    default:
      return;
  }
}

function collectMandatoryEntityOrAtomParams(
  t: SemType,
  outEntities: Set<string>,
  outAtoms: Set<string>,
  visited = new Set<SemType>(),
): void {
  if (visited.has(t)) return;
  visited.add(t);
  switch (t.kind) {
    case 'entity':
      outEntities.add(t.name);
      return;
    case 'atom':
      outAtoms.add(t.name);
      return;
    case 'refined_alias':
      collectMandatoryEntityOrAtomParams(t.base, outEntities, outAtoms, visited);
      return;
    case 'option':
    case 'set':
    case 'map':
      return;
    case 'list':
      if ((t.lenBounds?.min ?? 0) > 0) {
        collectMandatoryEntityOrAtomParams(t.elem, outEntities, outAtoms, visited);
      }
      return;
    case 'record':
      for (const ft of t.fields.values()) {
        collectMandatoryEntityOrAtomParams(ft, outEntities, outAtoms, visited);
      }
      return;
    case 'result': {
      const okEnt = new Set<string>();
      const okAtom = new Set<string>();
      collectMandatoryEntityOrAtomParams(t.ok, okEnt, okAtom, new Set(visited));
      const errEnt = new Set<string>();
      const errAtom = new Set<string>();
      collectMandatoryEntityOrAtomParams(t.err, errEnt, errAtom, new Set(visited));
      for (const e of okEnt) if (errEnt.has(e)) outEntities.add(e);
      for (const a of okAtom) if (errAtom.has(a)) outAtoms.add(a);
      return;
    }
    case 'union': {
      let first = true;
      let interEnt = new Set<string>();
      let interAtom = new Set<string>();
      for (const args of t.variants.values()) {
        const vEnt = new Set<string>();
        const vAtom = new Set<string>();
        for (const at of args) {
          collectMandatoryEntityOrAtomParams(at, vEnt, vAtom, new Set(visited));
        }
        if (first) {
          interEnt = vEnt;
          interAtom = vAtom;
          first = false;
        } else {
          interEnt = new Set([...interEnt].filter((e) => vEnt.has(e)));
          interAtom = new Set([...interAtom].filter((a) => vAtom.has(a)));
        }
      }
      for (const e of interEnt) outEntities.add(e);
      for (const a of interAtom) outAtoms.add(a);
      return;
    }
    default:
      return;
  }
}

export function generateOracleCode(area: AreaEnv, program: ProgramEnv): string {
  // Build non-colliding TS names for all types & rules in scope.
  const tsNameByKey = new Map<string, string>();
  const usedTypeNames = new Set<string>(RESERVED_EXPORT_NAMES);
  const orderedTypes: {
    readonly key: string;
    readonly tsName: string;
    readonly areaName: string;
    readonly origName: string;
    readonly semType: SemType;
    readonly decl: Decl | { readonly kind: 'enum_sub'; readonly parentEnum: string; readonly name: string };
    readonly isAlias?: boolean;
    readonly aliasWhere?: Expr;
    readonly exported: boolean;
  }[] = [];

  for (const [name, tEntry] of area.types) {
    const k = typeKey(tEntry.area, name);
    if (!tsNameByKey.has(k)) {
      let tsName = sanitizeIdent(name);
      while (usedTypeNames.has(tsName)) tsName = `Spec_${tsName}`;
      usedTypeNames.add(tsName);
      tsNameByKey.set(k, tsName);
      orderedTypes.push({
        key: k,
        tsName,
        areaName: tEntry.area,
        origName: name,
        semType: tEntry.semType,
        decl: tEntry.decl,
        isAlias: tEntry.isAlias,
        aliasWhere: tEntry.aliasWhere,
        exported: true,
      });
    }
  }
  for (const [, tEntry] of area.importedTypes) {
    const k = typeKey(tEntry.area, tEntry.name);
    if (!tsNameByKey.has(k)) {
      let tsName = `${sanitizeIdent(tEntry.area)}__${sanitizeIdent(tEntry.name)}`;
      while (usedTypeNames.has(tsName)) tsName = `Spec_${tsName}`;
      usedTypeNames.add(tsName);
      tsNameByKey.set(k, tsName);
      orderedTypes.push({
        key: k,
        tsName,
        areaName: tEntry.area,
        origName: tEntry.name,
        semType: tEntry.semType,
        decl: tEntry.decl,
        isAlias: tEntry.isAlias,
        aliasWhere: tEntry.aliasWhere,
        exported: false,
      });
    }
  }

  const ruleFnByKey = new Map<string, string>();
  const isReaderByKey = new Map<string, boolean>();
  const rulesToEmit: { readonly entry: Extract<CallableEntry, { kind: 'rule' | 'grid' }>; readonly fnName: string; readonly exportedName: string | null }[] = [];
  const usedFnNames = new Set<string>(RESERVED_EXPORT_NAMES);

  const registerRule = (entry: Extract<CallableEntry, { kind: 'rule' | 'grid' }>, isLocal: boolean): void => {
    const k = callableKey(entry.area, entry.name);
    if (ruleFnByKey.has(k)) return;
    const baseFn = isLocal ? `fn_${sanitizeIdent(entry.name)}` : `fn_${sanitizeIdent(entry.area)}__${sanitizeIdent(entry.name)}`;
    let fnName = baseFn;
    while (usedFnNames.has(fnName)) fnName = `_${fnName}`;
    usedFnNames.add(fnName);
    ruleFnByKey.set(k, fnName);
    isReaderByKey.set(k, entry.purity === 'state_reader');
    let exportedName: string | null = null;
    if (isLocal) {
      let exp = sanitizeIdent(entry.name);
      while (usedFnNames.has(exp)) exp = `Spec_${exp}`;
      usedFnNames.add(exp);
      exportedName = exp;
    }
    rulesToEmit.push({ entry, fnName, exportedName });
  };

  for (const c of area.callables.values()) {
    if (c.kind === 'rule' || c.kind === 'grid') registerRule(c, true);
  }
  for (const c of area.importedCallables.values()) {
    if (c.kind === 'rule' || c.kind === 'grid') registerRule(c, false);
  }

  // Collect temporal slots across all [reachable] laws in `area`
  const temporalEntries: TemporalEntry[] = [];
  const temporalSlots = new Map<Expr, number>();
  const reachableLaws: LawDecl[] = [];
  for (const decl of area.spec.decls) {
    if (decl.kind === 'LawDecl' && decl.mode === 'reachable') {
      reachableLaws.push(decl);
      if (decl.where !== undefined) collectTemporalNodes(decl.where, temporalEntries, temporalSlots);
      collectTemporalNodes(decl.body, temporalEntries, temporalSlots);
    }
  }

  const baseCtx: CompileContext = {
    area,
    program,
    ctxVar: 'ctx',
    vars: new Map(),
    varTypes: new Map(),
    memVar: 'mem',
    temporalSlots,
    tsNameByKey,
    ruleFnByKey,
    isReaderByKey,
    tmpCounter: { value: 0 },
  };

  const lines: string[] = [];
  lines.push('// Generated by Canon Phase 4 TS Oracle Codegen — do not edit by hand.');
  lines.push(`// Area: ${area.areaName}`);
  lines.push("import * as fc from 'fast-check';");
  lines.push('');

  // Preamble
  lines.push(`export type EntityHandle<Kind extends string = string> = \`\${Kind}#\${number}\`;`);
  lines.push('');
  lines.push('export type CanonResult<T, E> =');
  lines.push('  | { readonly ok: true; readonly value: T }');
  lines.push('  | { readonly ok: false; readonly value: E };');
  lines.push('');
  lines.push('export const ok = <T, E = never>(value: T): CanonResult<T, E> => ({ ok: true, value });');
  lines.push('export const err = <E, T = never>(value: E): CanonResult<T, E> => ({ ok: false, value });');
  lines.push('');
  lines.push("const CANON_OPTION_BRAND = Symbol('CanonOption');");
  lines.push('export type CanonOption<T> =');
  lines.push("  | { readonly tag: 'none' }");
  lines.push("  | { readonly tag: 'some'; readonly value: T };");
  lines.push('');
  lines.push("export const canonSome = <T>(value: T): CanonOption<T> => Object.assign({ tag: 'some' as const, value }, { [CANON_OPTION_BRAND]: true });");
  lines.push("export const canonNone = <T = never>(): CanonOption<T> => Object.assign({ tag: 'none' as const }, { [CANON_OPTION_BRAND]: true });");
  lines.push('');
  lines.push('export class SpecRefinementError extends Error {');
  lines.push('  constructor(message: string) {');
  lines.push('    super(message);');
  lines.push("    this.name = 'SpecRefinementError';");
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export class SpecDuplicateWriteError extends Error {');
  lines.push('  constructor(message: string) {');
  lines.push('    super(message);');
  lines.push("    this.name = 'SpecDuplicateWriteError';");
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export class SpecDanglingReferenceError extends Error {');
  lines.push('  constructor(message: string) {');
  lines.push('    super(message);');
  lines.push("    this.name = 'SpecDanglingReferenceError';");
  lines.push('  }');
  lines.push('}');
  lines.push('');

  // Canonical UTF-32 compareCodePoints & canonCompare
  lines.push('export function compareCodePoints(a: string, b: string): number {');
  lines.push('  const iterA = a[Symbol.iterator]();');
  lines.push('  const iterB = b[Symbol.iterator]();');
  lines.push('  while (true) {');
  lines.push('    const nA = iterA.next();');
  lines.push('    const nB = iterB.next();');
  lines.push('    if (nA.done && nB.done) return 0;');
  lines.push('    if (nA.done) return -1;');
  lines.push('    if (nB.done) return 1;');
  lines.push('    const cpA = nA.value.codePointAt(0)!;');
  lines.push('    const cpB = nB.value.codePointAt(0)!;');
  lines.push('    if (cpA !== cpB) return cpA - cpB;');
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('const HANDLE_RE = /^([A-Za-z_][A-Za-z0-9_]*)#([1-9][0-9]*)$/;');
  lines.push('');
  lines.push('export function compareHandles(a: string, b: string): number {');
  lines.push('  const ma = HANDLE_RE.exec(a);');
  lines.push('  const mb = HANDLE_RE.exec(b);');
  lines.push('  if (ma !== null && mb !== null) {');
  lines.push('    const kc = compareCodePoints(ma[1]!, mb[1]!);');
  lines.push('    return kc !== 0 ? kc : Number(ma[2]) - Number(mb[2]);');
  lines.push('  }');
  lines.push('  return compareCodePoints(a, b);');
  lines.push('}');
  lines.push('');
  lines.push('function typeTag(v: unknown): number {');
  lines.push('  if (v === undefined) return 0;');
  lines.push('  if (v === null) return 1;');
  lines.push("  if (typeof v === 'boolean') return 2;");
  lines.push("  if (typeof v === 'bigint') return 3;");
  lines.push("  if (typeof v === 'number') return 4;");
  lines.push("  if (typeof v === 'string') return 5;");
  lines.push('  if (Array.isArray(v)) return 6;');
  lines.push('  if (v instanceof Map) return 7;');
  lines.push('  return 8;');
  lines.push('}');
  lines.push('');
  lines.push('export function canonCompare(a: unknown, b: unknown): number {');
  lines.push('  if (a === b) return 0;');
  lines.push('  const ta = typeTag(a);');
  lines.push('  const tb = typeTag(b);');
  lines.push('  if (ta !== tb) return ta - tb;');
  lines.push('  switch (ta) {');
  lines.push('    case 0: case 1: return 0;');
  lines.push('    case 2: return (a ? 1 : 0) - (b ? 1 : 0);');
  lines.push('    case 3: return (a as bigint) < (b as bigint) ? -1 : (a as bigint) > (b as bigint) ? 1 : 0;');
  lines.push('    case 4: return (a as number) - (b as number);');
  lines.push('    case 5:');
  lines.push('      return compareCodePoints(a as string, b as string);');
  lines.push('    case 6: {');
  lines.push('      const aa = a as readonly unknown[];');
  lines.push('      const ab = b as readonly unknown[];');
  lines.push('      const len = Math.min(aa.length, ab.length);');
  lines.push('      for (let i = 0; i < len; i++) {');
  lines.push('        const c = canonCompare(aa[i], ab[i]);');
  lines.push('        if (c !== 0) return c;');
  lines.push('      }');
  lines.push('      return aa.length - ab.length;');
  lines.push('    }');
  lines.push('    case 7: {');
  lines.push('      const ma = [...(a as ReadonlyMap<unknown, unknown>).entries()].sort((x, y) => canonCompare(x[0], y[0]));');
  lines.push('      const mb = [...(b as ReadonlyMap<unknown, unknown>).entries()].sort((x, y) => canonCompare(x[0], y[0]));');
  lines.push('      const len = Math.min(ma.length, mb.length);');
  lines.push('      for (let i = 0; i < len; i++) {');
  lines.push('        const kc = canonCompare(ma[i]![0], mb[i]![0]);');
  lines.push('        if (kc !== 0) return kc;');
  lines.push('        const vc = canonCompare(ma[i]![1], mb[i]![1]);');
  lines.push('        if (vc !== 0) return vc;');
  lines.push('      }');
  lines.push('      return ma.length - mb.length;');
  lines.push('    }');
  lines.push('    default: {');
  lines.push('      const oa = a as Record<string, unknown>;');
  lines.push('      const ob = b as Record<string, unknown>;');
  lines.push("      if (CANON_OPTION_BRAND in oa && CANON_OPTION_BRAND in ob) {");
  lines.push("        if (oa.tag !== ob.tag) return oa.tag === 'none' ? -1 : 1;");
  lines.push("        if (oa.tag === 'none') return 0;");
  lines.push('        return canonCompare(oa.value, ob.value);');
  lines.push('      }');
  lines.push("      if ('ok' in oa && 'value' in oa && 'ok' in ob && 'value' in ob) {");
  lines.push('        if (oa.ok !== ob.ok) return (oa.ok ? 1 : 0) - (ob.ok ? 1 : 0);');
  lines.push('        return canonCompare(oa.value, ob.value);');
  lines.push('      }');
  lines.push('      const ka = Object.keys(oa);');
  lines.push('      const kb = Object.keys(ob);');
  lines.push('      const kl = Math.min(ka.length, kb.length);');
  lines.push('      for (let i = 0; i < kl; i++) {');
  lines.push('        const kc = compareCodePoints(ka[i]!, kb[i]!);');
  lines.push('        if (kc !== 0) return kc;');
  lines.push('        const vc = canonCompare(oa[ka[i]!], ob[kb[i]!]);');
  lines.push('        if (vc !== 0) return vc;');
  lines.push('      }');
  lines.push('      return ka.length - kb.length;');
  lines.push('    }');
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export function canonEq(a: unknown, b: unknown): boolean {');
  lines.push('  if (a === b) return true;');
  lines.push("  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;");
  lines.push('  if (Array.isArray(a) && Array.isArray(b)) {');
  lines.push('    if (a.length !== b.length) return false;');
  lines.push('    for (let i = 0; i < a.length; i++) if (!canonEq(a[i], b[i])) return false;');
  lines.push('    return true;');
  lines.push('  }');
  lines.push('  if (Array.isArray(a) || Array.isArray(b)) return false;');
  lines.push('  if (a instanceof Map && b instanceof Map) {');
  lines.push('    if (a.size !== b.size) return false;');
  lines.push('    for (const [k, v] of a) {');
  lines.push('      if (!b.has(k) || !canonEq(v, b.get(k))) return false;');
  lines.push('    }');
  lines.push('    return true;');
  lines.push('  }');
  lines.push('  if (a instanceof Map || b instanceof Map) return false;');
  lines.push('  const oa = a as Record<string, unknown>;');
  lines.push('  const ob = b as Record<string, unknown>;');
  lines.push('  const ka = Object.keys(oa);');
  lines.push('  const kb = Object.keys(ob);');
  lines.push('  if (ka.length !== kb.length) return false;');
  lines.push('  for (const k of ka) {');
  lines.push('    if (!Object.prototype.hasOwnProperty.call(ob, k) || !canonEq(oa[k], ob[k])) return false;');
  lines.push('  }');
  lines.push('  return true;');
  lines.push('}');
  lines.push('');
  lines.push('export function canonSort<T>(arr: readonly T[], cmp: (a: T, b: T) => number = canonCompare): readonly T[] {');
  lines.push('  const sorted = [...arr].sort(cmp);');
  lines.push('  const out: T[] = [];');
  lines.push('  for (const el of sorted) {');
  lines.push('    if (out.length === 0 || cmp(out[out.length - 1]!, el) !== 0) out.push(el);');
  lines.push('  }');
  lines.push('  return out;');
  lines.push('}');
  lines.push('');
  lines.push('export function canonSortEntries<K, V>(');
  lines.push('  entries: readonly (readonly [K, V])[],');
  lines.push('  keyCmp: (a: K, b: K) => number = canonCompare,');
  lines.push('): readonly (readonly [K, V])[] {');
  lines.push('  const deduped: (readonly [K, V])[] = [];');
  lines.push('  for (const entry of entries) {');
  lines.push('    const idx = deduped.findIndex(([k]) => keyCmp(k, entry[0]) === 0);');
  lines.push('    if (idx >= 0) deduped[idx] = entry;');
  lines.push('    else deduped.push(entry);');
  lines.push('  }');
  lines.push('  deduped.sort((a, b) => keyCmp(a[0], b[0]));');
  lines.push('  return deduped;');
  lines.push('}');
  lines.push('');
  lines.push('function setUnion<T>(a: readonly T[], b: readonly T[], cmp: (x: T, y: T) => number): readonly T[] {');
  lines.push('  return canonSort([...a, ...b], cmp);');
  lines.push('}');
  lines.push('function setInter<T>(a: readonly T[], b: readonly T[], cmp: (x: T, y: T) => number): readonly T[] {');
  lines.push('  return canonSort(a.filter((x) => b.some((y) => cmp(x, y) === 0)), cmp);');
  lines.push('}');
  lines.push('function setDiff<T>(a: readonly T[], b: readonly T[], cmp: (x: T, y: T) => number): readonly T[] {');
  lines.push('  return canonSort(a.filter((x) => !b.some((y) => cmp(x, y) === 0)), cmp);');
  lines.push('}');
  lines.push('function setSubset<T>(a: readonly T[], b: readonly T[]): boolean {');
  lines.push('  return a.every((x) => b.some((y) => canonEq(x, y)));');
  lines.push('}');
  lines.push('function setStrictSubset<T>(a: readonly T[], b: readonly T[]): boolean {');
  lines.push('  return a.length < b.length && setSubset(a, b);');
  lines.push('}');
  lines.push('function setSuperset<T>(a: readonly T[], b: readonly T[]): boolean {');
  lines.push('  return setSubset(b, a);');
  lines.push('}');
  lines.push('function setStrictSuperset<T>(a: readonly T[], b: readonly T[]): boolean {');
  lines.push('  return a.length > b.length && setSuperset(a, b);');
  lines.push('}');
  lines.push('function minVal<T>(a: T, b: T, cmp: (x: T, y: T) => number): T { return cmp(a, b) <= 0 ? a : b; }');
  lines.push('function maxVal<T>(a: T, b: T, cmp: (x: T, y: T) => number): T { return cmp(a, b) >= 0 ? a : b; }');
  lines.push('function minOf<T>(xs: readonly T[], def: T, cmp: (x: T, y: T) => number): T {');
  lines.push('  if (xs.length === 0) return def;');
  lines.push('  let best = xs[0]!;');
  lines.push('  for (let i = 1; i < xs.length; i++) if (cmp(xs[i]!, best) < 0) best = xs[i]!;');
  lines.push('  return best;');
  lines.push('}');
  lines.push('function maxOf<T>(xs: readonly T[], def: T, cmp: (x: T, y: T) => number): T {');
  lines.push('  if (xs.length === 0) return def;');
  lines.push('  let best = xs[0]!;');
  lines.push('  for (let i = 1; i < xs.length; i++) if (cmp(xs[i]!, best) > 0) best = xs[i]!;');
  lines.push('  return best;');
  lines.push('}');
  lines.push('function mapGet<K, V>(m: readonly (readonly [K, V])[], k: K): V | null {');
  lines.push('  const hit = m.find(([ek]) => canonEq(ek, k));');
  lines.push('  return hit !== undefined ? hit[1] : null;');
  lines.push('}');
  lines.push('function mapGetOpt<K, V>(m: readonly (readonly [K, V])[], k: K): CanonOption<V> {');
  lines.push('  const hit = m.find(([ek]) => canonEq(ek, k));');
  lines.push('  return hit !== undefined ? canonSome(hit[1]) : canonNone();');
  lines.push('}');
  lines.push('function mapPut<K, V>(m: readonly (readonly [K, V])[], k: K, v: V, cmp: (a: K, b: K) => number): readonly (readonly [K, V])[] {');
  lines.push('  return canonSortEntries([...m, [k, v] as const], cmp);');
  lines.push('}');
  lines.push('function mapRemove<K, V>(m: readonly (readonly [K, V])[], k: K): readonly (readonly [K, V])[] {');
  lines.push('  return m.filter(([ek]) => !canonEq(ek, k));');
  lines.push('}');
  lines.push('function divInt(a: bigint, b: bigint): bigint {');
  lines.push("  if (b === 0n) throw new Error('Integer division by zero');");
  lines.push('  return a / b;');
  lines.push('}');
  lines.push('function modInt(a: bigint, b: bigint): bigint {');
  lines.push("  if (b === 0n) throw new Error('Integer modulo by zero');");
  lines.push('  return a % b;');
  lines.push('}');
  lines.push('');
  lines.push('function toJsonSerializable(v: unknown): unknown {');
  lines.push("  if (typeof v === 'bigint') return { $int: v.toString(10) };");
  lines.push('  if (v instanceof Map) {');
  lines.push('    const obj: Record<string, unknown> = {};');
  lines.push('    const entries = [...v.entries()].sort((a, b) => canonCompare(a[0], b[0]));');
  lines.push('    for (const [k, val] of entries) obj[String(k)] = toJsonSerializable(val);');
  lines.push('    return obj;');
  lines.push('  }');
  lines.push('  if (Array.isArray(v)) return v.map(toJsonSerializable);');
  lines.push("  if (v !== null && typeof v === 'object') {");
  lines.push('    const out: Record<string, unknown> = {};');
  lines.push('    for (const [k, val] of Object.entries(v)) out[k] = toJsonSerializable(val);');
  lines.push('    return out;');
  lines.push('  }');
  lines.push('  return v;');
  lines.push('}');
  lines.push('');
  lines.push('export function serializeCanonJson(val: unknown): string {');
  lines.push('  return JSON.stringify(toJsonSerializable(val));');
  lines.push('}');
  lines.push('');

  // Type Declarations
  for (const td of orderedTypes) {
    const exp = td.exported ? 'export ' : '';
    const u = unwrapType(td.semType);
    if (td.isAlias && td.aliasWhere !== undefined && td.semType.kind === 'refined_alias') {
      lines.push(`${exp}type ${td.tsName} = ${resolveTypeNameTS(td.semType.base, baseCtx)};`);
      const pred = compileExpr(
        td.aliasWhere,
        cloneCompileCtx(baseCtx, { vars: new Map([['self', 'v_self']]), selfType: td.semType.base }),
        { kind: 'bool' },
      );
      lines.push(`${exp}function wf_${td.tsName}(v_self: ${td.tsName}): boolean { return ${pred}; }`);
    } else if (td.isAlias) {
      lines.push(`${exp}type ${td.tsName} = ${resolveTypeNameTS(td.semType, baseCtx)};`);
    } else if (u.kind === 'enum') {
      const unionLit = u.members.map((m) => JSON.stringify(m)).join(' | ');
      lines.push(`${exp}type ${td.tsName} = ${unionLit};`);
      lines.push(`${exp}const MEMBERS_${td.tsName}: readonly ${td.tsName}[] = [${u.members.map((m) => JSON.stringify(m)).join(', ')}];`);
      const ords = u.members.map((m, i) => `${m}: ${i}`).join(', ');
      lines.push(`${exp}const ORDINAL_${td.tsName}: Readonly<Record<${td.tsName}, number>> = { ${ords} };`);
      lines.push(`${exp}function is_${td.tsName}(v: unknown): v is ${td.tsName} { return (MEMBERS_${td.tsName} as readonly unknown[]).includes(v); }`);
    } else if (u.kind === 'subset') {
      const unionLit = u.members.map((m) => JSON.stringify(m)).join(' | ');
      lines.push(`${exp}type ${td.tsName} = ${unionLit};`);
      lines.push(`${exp}const MEMBERS_${td.tsName}: readonly ${td.tsName}[] = [${u.members.map((m) => JSON.stringify(m)).join(', ')}];`);
      lines.push(`${exp}function is_${td.tsName}(v: unknown): v is ${td.tsName} { return (MEMBERS_${td.tsName} as readonly unknown[]).includes(v); }`);
    } else if (u.kind === 'lattice') {
      const unionLit = u.members.map((m) => JSON.stringify(m)).join(' | ');
      lines.push(`${exp}type ${td.tsName} = ${unionLit};`);
      lines.push(`${exp}const MEMBERS_${td.tsName}: readonly ${td.tsName}[] = [${u.members.map((m) => JSON.stringify(m)).join(', ')}];`);
      const ords = u.members.map((m, i) => `${m}: ${i}`).join(', ');
      lines.push(`${exp}const ORDINAL_${td.tsName}: Readonly<Record<${td.tsName}, number>> = { ${ords} };`);
    } else if (u.kind === 'atom') {
      lines.push(`${exp}type ${td.tsName} = EntityHandle<'${u.name}'>;`);
      const fieldLines = [...u.fields.entries()].map(
        ([fn, ft]) => `  readonly ${fn}: ${resolveTypeNameTS(ft, baseCtx)};`,
      );
      lines.push(`${exp}interface ${td.tsName}_Fields {${fieldLines.length > 0 ? '\n' + fieldLines.join('\n') + '\n' : ''}}`);
    } else if (u.kind === 'entity') {
      lines.push(`${exp}type ${td.tsName} = EntityHandle<'${u.name}'>;`);
      const fieldLines = [...u.fields.entries()].map(
        ([fn, fi]) => `  readonly ${fn}: ${resolveTypeNameTS(fi.type, baseCtx)};`,
      );
      lines.push(`${exp}interface ${td.tsName}_Fields {${fieldLines.length > 0 ? '\n' + fieldLines.join('\n') + '\n' : ''}}`);
    } else if (u.kind === 'record') {
      lines.push(`${exp}interface ${td.tsName} {`);
      for (const [fn, ft] of u.fields) {
        lines.push(`  readonly ${fn}: ${resolveTypeNameTS(ft, baseCtx)};`);
      }
      lines.push('}');
    } else if (u.kind === 'union') {
      const variants: string[] = [];
      const ords: string[] = [];
      let ord = 0;
      for (const [vn, argTs] of u.variants) {
        ords.push(`${vn}: ${ord++}`);
        if (argTs.length === 0) {
          variants.push(`  | { readonly kind: ${JSON.stringify(vn)} }`);
        } else {
          const tupleTs = argTs.map((at) => resolveTypeNameTS(at, baseCtx)).join(', ');
          variants.push(`  | { readonly kind: ${JSON.stringify(vn)}; readonly args: readonly [${tupleTs}] }`);
        }
      }
      lines.push(`${exp}type ${td.tsName} =`);
      lines.push(variants.join('\n') + ';');
      lines.push(`${exp}const ORDINAL_${td.tsName}: Readonly<Record<${td.tsName}['kind'], number>> = { ${ords.join(', ')} };`);
    }
    lines.push('');
  }

  // Local atoms, entities, and state declarations
  const localAtoms = [...area.types.values()]
    .filter((t) => t.area === area.areaName && unwrapType(t.semType).kind === 'atom')
    .map((t) => ({
      name: t.name,
      bound: t.decl.kind === 'AtomDecl' && t.decl.bound !== undefined ? Math.max(1, Number(t.decl.bound.value)) : 3,
      sem: unwrapType(t.semType) as Extract<SemType, { kind: 'atom' }>,
      tsName: tsNameByKey.get(typeKey(t.area, t.name))!,
    }));

  const localEntities = [...area.types.values()]
    .filter((t) => t.area === area.areaName && unwrapType(t.semType).kind === 'entity')
    .map((t) => ({
      name: t.name,
      bound: t.decl.kind === 'EntityDecl' && t.decl.bound !== undefined ? Math.max(1, Number(t.decl.bound.value)) : 3,
      sem: unwrapType(t.semType) as Extract<SemType, { kind: 'entity' }>,
      tsName: tsNameByKey.get(typeKey(t.area, t.name))!,
    }));

  const stateFieldsList = [...area.stateFields.values()];

  // AreaOracleState & ProjectedAreaState
  lines.push('export interface AreaOracleState {');
  lines.push('  readonly atoms: {');
  for (const a of localAtoms) {
    lines.push(`    readonly ${a.name}: readonly ${a.tsName}[];`);
  }
  lines.push('  };');
  lines.push('  readonly atomFields: {');
  for (const a of localAtoms) {
    lines.push(`    readonly ${a.name}: ReadonlyMap<${a.tsName}, ${a.tsName}_Fields>;`);
  }
  lines.push('  };');
  lines.push('  readonly entities: {');
  for (const e of localEntities) {
    lines.push(`    readonly ${e.name}: ReadonlyMap<${e.tsName}, ${e.tsName}_Fields>;`);
  }
  lines.push('  };');
  lines.push('  readonly state: {');
  for (const sf of stateFieldsList) {
    lines.push(`    readonly ${sf.name}: ${resolveTypeNameTS(sf.type, baseCtx)};`);
  }
  lines.push('  };');
  lines.push('  readonly bounds: {');
  for (const a of localAtoms) lines.push(`    readonly ${a.name}: number;`);
  for (const e of localEntities) lines.push(`    readonly ${e.name}: number;`);
  lines.push('  };');
  lines.push('  readonly nextEntityIds: {');
  for (const e of localEntities) lines.push(`    readonly ${e.name}: number;`);
  lines.push('  };');
  lines.push('}');
  lines.push('');
  lines.push("export type ProjectedAreaState = Pick<AreaOracleState, 'entities' | 'state'>;");
  lines.push('');

  // Internal EvaluationContext wrapper (state + optional tentative entity fields)
  lines.push('interface EvalCtx {');
  lines.push('  readonly state: AreaOracleState;');
  lines.push('  readonly mem?: ReadonlyArray<boolean>;');
  lines.push('  readonly tentative?: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>;');
  lines.push('}');
  lines.push('');
  lines.push('function readEntityField<K extends keyof AreaOracleState[\'entities\']>(\n  ctx: EvalCtx,\n  kind: K,\n  handle: EntityHandle<K & string>,\n): AreaOracleState[\'entities\'][K] extends ReadonlyMap<EntityHandle<K & string>, infer F> ? F : never {');
  lines.push('  const tent = ctx.tentative?.[kind as string]?.get(handle);');
  lines.push('  if (tent !== undefined) return tent as never;');
  lines.push('  const liveMap = ctx.state.entities[kind] as ReadonlyMap<EntityHandle, unknown>;');
  lines.push('  const row = liveMap.get(handle);');
  lines.push('  if (row === undefined) {');
  lines.push('    throw new SpecDanglingReferenceError(`Entity ${String(handle)} is not live`);');
  lines.push('  }');
  lines.push('  return row as never;');
  lines.push('}');
  lines.push('');
  lines.push('function entityPoolEqual<K extends EntityHandle, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {');
  lines.push('  if (a.size !== b.size) return false;');
  lines.push('  for (const [k, v] of a) {');
  lines.push('    const bv = b.get(k);');
  lines.push('    if (bv === undefined || !canonEq(v, bv)) return false;');
  lines.push('  }');
  lines.push('  return true;');
  lines.push('}');
  lines.push('');
  lines.push('function statesEqual(a: AreaOracleState, b: AreaOracleState): boolean {');
  lines.push('  if (!canonEq(a.state, b.state)) return false;');
  for (const e of localEntities) {
    lines.push(`  if (!entityPoolEqual(a.entities.${e.name}, b.entities.${e.name})) return false;`);
  }
  lines.push('  return true;');
  lines.push('}');
  lines.push('');

  // Refinement checker helper for any SemType
  lines.push('function checkRefinement(okCond: boolean, message: string): void {');
  lines.push('  if (!okCond) throw new SpecRefinementError(message);');
  lines.push('}');
  lines.push('');

  // createInitialState
  lines.push('export function createInitialState(bounds?: Partial<Record<string, number>>): AreaOracleState {');
  for (const a of localAtoms) {
    lines.push(`  const bound_${a.name} = Math.max(1, bounds?.[${JSON.stringify(a.name)}] ?? ${a.bound});`);
    lines.push(`  const atoms_${a.name}: ${a.tsName}[] = [];`);
    lines.push(`  const atomFields_${a.name} = new Map<${a.tsName}, ${a.tsName}_Fields>();`);
    lines.push(`  for (let i = 1; i <= bound_${a.name}; i++) {`);
    lines.push(`    const h = \`${a.name}#\${i}\` as ${a.tsName};`);
    lines.push(`    atoms_${a.name}.push(h);`);
    if (a.sem.fields.size === 0) {
      lines.push(`    atomFields_${a.name}.set(h, {});`);
    } else {
      const fDefaults = [...a.sem.fields.entries()]
        .map(([fn, ft]) => `${fn}: ${compileAtomDefaultField(ft, baseCtx, 'i')}`)
        .join(', ');
      lines.push(`    atomFields_${a.name}.set(h, { ${fDefaults} });`);
    }
    lines.push('  }');
  }
  for (const e of localEntities) {
    lines.push(`  const bound_${e.name} = Math.max(1, bounds?.[${JSON.stringify(e.name)}] ?? ${e.bound});`);
  }
  lines.push('  const stateInit = {');
  for (const sf of stateFieldsList) {
    const initCode = compileExpr(sf.init, baseCtx, sf.type);
    lines.push(`    ${sf.name}: ${initCode},`);
  }
  lines.push('  };');
  for (const sf of stateFieldsList) {
    const rf = compileRuntimeRefinementCheck(`stateInit.${sf.name}`, sf.type, `state.${sf.name}`, baseCtx);
    if (rf !== null) lines.push(`  ${rf}`);
  }
  lines.push('  return {');
  lines.push(`    atoms: { ${localAtoms.map((a) => `${a.name}: atoms_${a.name}`).join(', ')} },`);
  lines.push(`    atomFields: { ${localAtoms.map((a) => `${a.name}: atomFields_${a.name}`).join(', ')} },`);
  lines.push(`    entities: { ${localEntities.map((e) => `${e.name}: new Map()`).join(', ')} },`);
  lines.push('    state: stateInit,');
  lines.push(`    bounds: { ${[...localAtoms.map((a) => `${a.name}: bound_${a.name}`), ...localEntities.map((e) => `${e.name}: bound_${e.name}`)].join(', ')} },`);
  lines.push(`    nextEntityIds: { ${localEntities.map((e) => `${e.name}: 1`).join(', ')} },`);
  lines.push('  };');
  lines.push('}');
  lines.push('');

  // Compile all rules and grids
  for (const r of rulesToEmit) {
    const e = r.entry;
    const isReader = e.purity === 'state_reader';
    const rVars = new Map<string, string>();
    const rTypes = new Map<string, SemType>();
    const paramDecls: string[] = isReader ? ['ctx: EvalCtx'] : [];
    for (const p of e.params) {
      const pn = vName(p.name);
      rVars.set(p.name, pn);
      rTypes.set(p.name, p.type);
      paramDecls.push(`${pn}: ${resolveTypeNameTS(p.type, baseCtx)}`);
    }
    const rCtx = cloneCompileCtx(baseCtx, { ctxVar: 'ctx', vars: rVars, varTypes: rTypes });
    const retTs = resolveTypeNameTS(e.returnType, baseCtx);
    lines.push(`function ${r.fnName}(${paramDecls.join(', ')}): ${retTs} {`);
    const retRfCheck = compileRuntimeRefinementCheck('_ret', e.returnType, `return of ${e.name}`, baseCtx);
    const emitReturnExpr = (exprCode: string, pad: string): string => {
      if (retRfCheck === null) return `${pad}return ${exprCode};`;
      return `${pad}const _ret = ${exprCode}; ${retRfCheck} return _ret;`;
    };
    if (e.kind === 'rule') {
      if (e.decl.body.kind === 'expr') {
        lines.push(emitReturnExpr(compileExpr(e.decl.body.expr, rCtx, e.returnType), '  '));
      } else {
        for (const sk of e.decl.body.skips) {
          const cond = compileExpr(sk.condition, rCtx, { kind: 'bool' });
          lines.push(`  if (${cond}) throw new Error('Rule "${e.name}" hit skipped condition');`);
        }
        for (const wh of e.decl.body.whens) {
          const cond = compileExpr(wh.condition, rCtx, { kind: 'bool' });
          if (wh.outcome.kind === 'hole') {
            lines.push(`  if (${cond}) throw new Error('Unresolved question hole ? in rule "${e.name}"');`);
          } else {
            const retStmt = emitReturnExpr(compileExpr(wh.outcome.expr, rCtx, e.returnType), '');
            lines.push(`  if (${cond}) { ${retStmt} }`);
          }
        }
        if (e.decl.body.otherwise !== undefined) {
          if (e.decl.body.otherwise.kind === 'hole') {
            lines.push(`  throw new Error('Unresolved question hole ? in rule "${e.name}"');`);
          } else {
            lines.push(emitReturnExpr(compileExpr(e.decl.body.otherwise.expr, rCtx, e.returnType), '  '));
          }
        } else {
          lines.push(`  throw new Error('Rule "${e.name}" had no matching clause');`);
        }
      }
    } else {
      for (const sk of e.decl.skips) {
        const cond = compileExpr(sk.condition, rCtx, { kind: 'bool' });
        lines.push(`  if (${cond}) throw new Error('Grid "${e.name}" hit skipped condition');`);
      }
      for (const row of e.decl.rows) {
        const condParts: string[] = [];
        const letStmts: string[] = [];
        const subVars = new Map(rVars);
        const subTypes = new Map(rTypes);
        for (let i = 0; i < row.patterns.length; i++) {
          const p = e.params[i]!;
          const m = compilePatternCheck(row.patterns[i]!, vName(p.name), p.type, rCtx);
          if (m.cond !== 'true') condParts.push(m.cond);
          for (const b of m.bindings) {
            const bn = vName(b.name);
            subVars.set(b.name, bn);
            subTypes.set(b.name, b.type);
            letStmts.push(`const ${bn} = ${b.expr};`);
          }
        }
        const rowCtx = cloneCompileCtx(rCtx, { vars: subVars, varTypes: subTypes });
        const guard = condParts.length === 0 ? 'true' : condParts.join(' && ');
        const body =
          row.outcome.kind === 'hole'
            ? `throw new Error('Unresolved question hole ? in grid "${e.name}"');`
            : emitReturnExpr(compileExpr(row.outcome.expr, rowCtx, e.returnType), '');
        lines.push(`  if (${guard}) { ${letStmts.join(' ')} ${body} }`);
      }
      lines.push(`  throw new Error('Grid "${e.name}" had no matching row');`);
    }
    lines.push('}');
    if (r.exportedName !== null) {
      if (isReader) {
        const ep = ['state: AreaOracleState', ...e.params.map((p) => `${vName(p.name)}: ${resolveTypeNameTS(p.type, baseCtx)}`)];
        const callArgs = ['{ state }', ...e.params.map((p) => vName(p.name))];
        lines.push(`export function ${r.exportedName}(${ep.join(', ')}): ${retTs} { return ${r.fnName}(${callArgs.join(', ')}); }`);
      } else {
        const ep = e.params.map((p) => `${vName(p.name)}: ${resolveTypeNameTS(p.type, baseCtx)}`);
        const callArgs = e.params.map((p) => vName(p.name));
        lines.push(`export function ${r.exportedName}(${ep.join(', ')}): ${retTs} { return ${r.fnName}(${callArgs.join(', ')}); }`);
      }
    }
    lines.push('');
  }

  // ActionCall, ActionOutcome, StepResult
  const actions = [...area.callables.values()].filter(
    (c): c is Extract<CallableEntry, { kind: 'action' }> => c.kind === 'action',
  );

  if (actions.length === 0) {
    lines.push('export type ActionCall = never;');
    lines.push('export type ActionOutcome = never;');
  } else {
    lines.push('export type ActionCall =');
    for (const act of actions) {
      const argFields = act.params.map((p) => `readonly ${p.name}: ${resolveTypeNameTS(p.type, baseCtx)}`).join('; ');
      lines.push(`  | { readonly action: ${JSON.stringify(act.name)}; readonly args: { ${argFields} } }`);
    }
    lines[lines.length - 1] += ';';
    lines.push('');
    lines.push('export type ActionOutcome =');
    for (const act of actions) {
      const retTs = resolveTypeNameTS(act.returnType, baseCtx);
      const resTs =
        act.errorType.kind !== 'never'
          ? `CanonResult<${retTs}, ${resolveTypeNameTS(act.errorType, baseCtx)}>`
          : retTs;
      lines.push(`  | { readonly action: ${JSON.stringify(act.name)}; readonly result: ${resTs} }`);
    }
    lines[lines.length - 1] += ';';
  }
  lines.push('');
  lines.push('export interface StepResult {');
  lines.push('  readonly nextState: AreaOracleState;');
  lines.push('  readonly outcome: ActionOutcome;');
  lines.push('  readonly createdQueue: readonly EntityHandle[];');
  lines.push('}');
  lines.push('');

  // Emit per-action preflight + step helper + dangling ref checker
  emitActionRuntimeFunctions(lines, actions, localEntities, stateFieldsList, baseCtx);

  // Temporal registers
  lines.push('export function initLawMemory(s0: AreaOracleState): ReadonlyArray<boolean> {');
  if (temporalEntries.length === 0) {
    lines.push('  void s0;');
    lines.push('  return [];');
  } else {
    lines.push('  const ctx: EvalCtx = { state: s0 };');
    lines.push('  return [');
    for (const te of temporalEntries) {
      lines.push(`    ${compileExpr(te.arg, cloneCompileCtx(baseCtx, { ctxVar: 'ctx' }), { kind: 'bool' })},`);
    }
    lines.push('  ];');
  }
  lines.push('}');
  lines.push('');
  lines.push('export function advanceLawMemory(prevReg: ReadonlyArray<boolean>, sNext: AreaOracleState): ReadonlyArray<boolean> {');
  if (temporalEntries.length === 0) {
    lines.push('  void sNext;');
    lines.push('  return prevReg;');
  } else {
    lines.push('  const ctx: EvalCtx = { state: sNext };');
    lines.push('  return [');
    for (const te of temporalEntries) {
      const curExpr = compileExpr(te.arg, cloneCompileCtx(baseCtx, { ctxVar: 'ctx' }), { kind: 'bool' });
      const op = te.op === 'once' ? '||' : '&&';
      lines.push(`    (prevReg[${te.slot}] ?? false) ${op} (${curExpr}),`);
    }
    lines.push('  ];');
  }
  lines.push('}');
  lines.push('');

  // Law Evaluators & Two-Pass @label Diagnosis
  emitLawEvaluators(lines, area, reachableLaws, actions, baseCtx);

  // Fast-check Arbitraries
  emitArbitraries(lines, orderedTypes, actions, baseCtx);

  return lines.join('\n') + '\n';
}

function compileAtomDefaultField(t: SemType, ctx: CompileContext, indexExpr: string): string {
  if (t.kind === 'refined') {
    if (t.base === 'int') {
      const span = Math.min(16, Math.max(1, t.max - t.min + 1));
      return `(BigInt(${t.min}) + BigInt(((${indexExpr}) - 1) % ${span}))`;
    }
    const len = Math.max(0, t.min);
    const ch = t.alphabet === 'digits' || t.alphabet === 'hex' ? '0' : 'a';
    return JSON.stringify(ch.repeat(len));
  }
  if (t.kind === 'refined_alias') {
    if (unwrapType(t.base).kind === 'int') {
      const { min, max } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
      if (min <= max) {
        const range = max - min + 1n;
        const span = Number(range > 16n ? 16n : range);
        return `(${min}n + BigInt(((${indexExpr}) - 1) % ${span}))`;
      }
    }
    return compileAtomDefaultField(t.base, ctx, indexExpr);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return `((((${indexExpr}) - 1) % 2) === 1)`;
    case 'int':
      return '0n';
    case 'string':
      return JSON.stringify('');
    case 'enum':
    case 'lattice':
    case 'subset': {
      const tsName = ctx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
      return `MEMBERS_${tsName}[((${indexExpr}) - 1) % MEMBERS_${tsName}.length]!`;
    }
    case 'option':
      return needsBoxedOption(u.elem) ? 'canonNone()' : 'null';
    case 'list':
    case 'set':
    case 'map':
      return '[]';
    case 'record':
      return `{ ${[...u.fields.entries()].map(([k, ft]) => `${k}: ${compileAtomDefaultField(ft, ctx, indexExpr)}`).join(', ')} }`;
    case 'union': {
      const first = [...u.variants.entries()][0]!;
      if (first[1].length === 0) return `{ kind: ${JSON.stringify(first[0])} as const }`;
      return `{ kind: ${JSON.stringify(first[0])} as const, args: [${first[1].map((at) => compileAtomDefaultField(at, ctx, indexExpr)).join(', ')}] as const }`;
    }
    default:
      return 'undefined as never';
  }
}

function hasRefinement(t: SemType, visited = new Set<SemType>()): boolean {
  if (visited.has(t)) return false;
  visited.add(t);
  switch (t.kind) {
    case 'refined':
    case 'refined_alias':
      return true;
    case 'option':
    case 'set':
      return hasRefinement(t.elem, visited);
    case 'list':
      return t.lenBounds !== undefined || hasRefinement(t.elem, visited);
    case 'result':
      return hasRefinement(t.ok, visited) || hasRefinement(t.err, visited);
    case 'map':
      return hasRefinement(t.key, visited) || hasRefinement(t.value, visited);
    case 'record':
      for (const ft of t.fields.values()) {
        if (hasRefinement(ft, visited)) return true;
      }
      return false;
    case 'union':
      for (const args of t.variants.values()) {
        for (const at of args) {
          if (hasRefinement(at, visited)) return true;
        }
      }
      return false;
    default:
      return false;
  }
}

function compileRuntimeRefinementCheck(
  valExpr: string,
  t: SemType,
  label: string,
  ctx: CompileContext,
): string | null {
  if (!hasRefinement(t)) return null;
  if (t.kind === 'refined') {
    const checks: string[] = [];
    if (t.base === 'int') {
      checks.push(`(${valExpr}) >= ${t.min}n && (${valExpr}) <= ${t.max}n`);
    } else if (t.base === 'string') {
      checks.push(`[...(${valExpr})].length >= ${t.min}`);
      checks.push(`[...(${valExpr})].length <= ${t.max}`);
      if (t.alphabet === 'digits') checks.push(`/^[0-9]*$/.test(${valExpr})`);
      if (t.alphabet === 'hex') checks.push(`/^[0-9a-fA-F]*$/.test(${valExpr})`);
      if (t.alphabet === 'ascii_printable') checks.push(`/^[\\x20-\\x7e]*$/.test(${valExpr})`);
    }
    if (checks.length === 0) return null;
    return `checkRefinement(${checks.join(' && ')}, ${JSON.stringify(`Refinement failed on ${label}`)});`;
  }
  if (t.kind === 'refined_alias') {
    const sub = compileRuntimeRefinementCheck(valExpr, t.base, label, ctx);
    const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
    const own = `checkRefinement(wf_${tsName}(${valExpr}), ${JSON.stringify(`Refinement failed on ${label}`)});`;
    return sub !== null ? `${sub} ${own}` : own;
  }
  if (t.kind === 'option') {
    if (needsBoxedOption(t.elem)) {
      const inner = compileRuntimeRefinementCheck(`${valExpr}.value`, t.elem, `${label}?`, ctx);
      return inner !== null ? `if (${valExpr}.tag === 'some') { ${inner} }` : null;
    }
    const inner = compileRuntimeRefinementCheck(valExpr, t.elem, `${label}?`, ctx);
    return inner !== null ? `if (${valExpr} !== null) { ${inner} }` : null;
  }
  if (t.kind === 'result') {
    const okChk = compileRuntimeRefinementCheck(`${valExpr}.value`, t.ok, `${label}.ok`, ctx);
    const errChk = compileRuntimeRefinementCheck(`${valExpr}.value`, t.err, `${label}.err`, ctx);
    if (okChk === null && errChk === null) return null;
    return `if (${valExpr}.ok) { ${okChk ?? ''} } else { ${errChk ?? ''} }`;
  }
  if (t.kind === 'list' || t.kind === 'set') {
    const stmts: string[] = [];
    if (t.kind === 'list' && t.lenBounds !== undefined) {
      stmts.push(
        `checkRefinement((${valExpr}).length >= ${t.lenBounds.min} && (${valExpr}).length <= ${t.lenBounds.max}, ${JSON.stringify(`Length refinement failed on ${label}`)});`,
      );
    }
    const elVar = nextTmp(ctx, '_rv');
    const elChk = compileRuntimeRefinementCheck(elVar, t.elem, `${label}[]`, ctx);
    if (elChk !== null) {
      stmts.push(`for (const ${elVar} of ${valExpr}) { ${elChk} }`);
    }
    return stmts.length > 0 ? stmts.join(' ') : null;
  }
  if (t.kind === 'map') {
    const kVar = nextTmp(ctx, '_rk');
    const vVar = nextTmp(ctx, '_rv');
    const kChk = compileRuntimeRefinementCheck(kVar, t.key, `${label}.key`, ctx);
    const vChk = compileRuntimeRefinementCheck(vVar, t.value, `${label}.val`, ctx);
    if (kChk === null && vChk === null) return null;
    return `for (const [${kVar}, ${vVar}] of ${valExpr}) { ${kChk ?? ''} ${vChk ?? ''} }`;
  }
  if (t.kind === 'record') {
    const checks: string[] = [];
    for (const [fn, ft] of t.fields) {
      const fc = compileRuntimeRefinementCheck(`${valExpr}.${fn}`, ft, `${label}.${fn}`, ctx);
      if (fc !== null) checks.push(fc);
    }
    return checks.length > 0 ? checks.join(' ') : null;
  }
  if (t.kind === 'union') {
    const cases: string[] = [];
    for (const [vn, argTs] of t.variants) {
      const argChecks: string[] = [];
      for (let i = 0; i < argTs.length; i++) {
        const ac = compileRuntimeRefinementCheck(`${valExpr}.args[${i}]`, argTs[i]!, `${label}.${vn}[${i}]`, ctx);
        if (ac !== null) argChecks.push(ac);
      }
      if (argChecks.length > 0) {
        cases.push(`case ${JSON.stringify(vn)}: { ${argChecks.join(' ')} break; }`);
      }
    }
    return cases.length > 0 ? `switch (${valExpr}.kind) { ${cases.join(' ')} }` : null;
  }
  return null;
}

function compileDanglingCheckForType(
  valExpr: string,
  t: SemType,
  path: string,
  ctx: CompileContext,
): string | null {
  if (!containsEntityType(t)) return null;
  switch (t.kind) {
    case 'refined_alias':
      return compileDanglingCheckForType(valExpr, t.base, path, ctx);
    case 'entity':
      return `if (!nextState.entities.${t.name}.has(${valExpr})) throw new SpecDanglingReferenceError(\`Dangling entity reference \${${valExpr}} at ${path}\`);`;
    case 'option': {
      if (needsBoxedOption(t.elem)) {
        const sub = compileDanglingCheckForType(`${valExpr}.value`, t.elem, path, ctx);
        return sub !== null ? `if (${valExpr}.tag === 'some') { ${sub} }` : null;
      }
      const sub = compileDanglingCheckForType(valExpr, t.elem, path, ctx);
      return sub !== null ? `if (${valExpr} !== null) { ${sub} }` : null;
    }
    case 'result': {
      const okSub = compileDanglingCheckForType(`${valExpr}.value`, t.ok, path, ctx);
      const errSub = compileDanglingCheckForType(`${valExpr}.value`, t.err, path, ctx);
      if (okSub === null && errSub === null) return null;
      return `if (${valExpr}.ok) { ${okSub ?? ''} } else { ${errSub ?? ''} }`;
    }
    case 'list':
    case 'set': {
      const elVar = nextTmp(ctx, '_dv');
      const sub = compileDanglingCheckForType(elVar, t.elem, path, ctx);
      return sub !== null ? `for (const ${elVar} of ${valExpr}) { ${sub} }` : null;
    }
    case 'map': {
      const kVar = nextTmp(ctx, '_dk');
      const vVar = nextTmp(ctx, '_dv');
      const kSub = compileDanglingCheckForType(kVar, t.key, path, ctx);
      const vSub = compileDanglingCheckForType(vVar, t.value, path, ctx);
      if (kSub === null && vSub === null) return null;
      return `for (const [${kVar}, ${vVar}] of ${valExpr}) { ${kSub ?? ''} ${vSub ?? ''} }`;
    }
    case 'record': {
      const checks: string[] = [];
      for (const [fn, ft] of t.fields) {
        const sub = compileDanglingCheckForType(`${valExpr}.${fn}`, ft, `${path}.${fn}`, ctx);
        if (sub !== null) checks.push(sub);
      }
      return checks.length > 0 ? checks.join(' ') : null;
    }
    case 'union': {
      const cases: string[] = [];
      for (const [vn, argTs] of t.variants) {
        const argChecks: string[] = [];
        for (let i = 0; i < argTs.length; i++) {
          const ac = compileDanglingCheckForType(`${valExpr}.args[${i}]`, argTs[i]!, `${path}.${vn}[${i}]`, ctx);
          if (ac !== null) argChecks.push(ac);
        }
        if (argChecks.length > 0) {
          cases.push(`case ${JSON.stringify(vn)}: { ${argChecks.join(' ')} break; }`);
        }
      }
      return cases.length > 0 ? `switch (${valExpr}.kind) { ${cases.join(' ')} }` : null;
    }
    default:
      return null;
  }
}

function emitActionRuntimeFunctions(
  lines: string[],
  actions: readonly Extract<CallableEntry, { kind: 'action' }>[],
  localEntities: readonly { readonly name: string; readonly sem: Extract<SemType, { kind: 'entity' }>; readonly tsName: string }[],
  stateFieldsList: readonly StateFieldEntry[],
  baseCtx: CompileContext,
): void {
  lines.push('export function canRunAction(state: AreaOracleState, call: ActionCall): boolean {');
  if (actions.length === 0) {
    lines.push('  void state; void call;');
    lines.push('  return false;');
    lines.push('}');
    lines.push('');
    lines.push('export function stepAction(state: AreaOracleState, call: ActionCall): StepResult {');
    lines.push('  void state; void call;');
    lines.push("  throw new Error('Area declares no actions');");
    lines.push('}');
    lines.push('');
    return;
  }

  lines.push('  switch (call.action) {');
  for (const act of actions) {
    lines.push(`    case ${JSON.stringify(act.name)}: return run_${sanitizeIdent(act.name)}(state, call.args, true) !== null;`);
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export function stepAction(state: AreaOracleState, call: ActionCall): StepResult {');
  lines.push('  switch (call.action) {');
  for (const act of actions) {
    lines.push(`    case ${JSON.stringify(act.name)}: {`);
    lines.push(`      const res = run_${sanitizeIdent(act.name)}(state, call.args, false);`);
    lines.push(`      if (res === null) throw new Error('Action ${act.name} is disabled in current state');`);
    lines.push('      return res;');
    lines.push('    }');
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');

  for (const act of actions) {
    const fnName = `run_${sanitizeIdent(act.name)}`;
    const argsType = `Extract<ActionCall, { action: ${JSON.stringify(act.name)} }>['args']`;
    lines.push(`function ${fnName}(state: AreaOracleState, args: ${argsType}, checkOnly: boolean): StepResult | null {`);

    const aVars = new Map<string, string>();
    const aTypes = new Map<string, SemType>();
    for (const p of act.params) {
      const pn = vName(p.name);
      aVars.set(p.name, pn);
      aTypes.set(p.name, p.type);
      lines.push(`  const ${pn} = args.${p.name};`);
      const pu = unwrapType(p.type);
      if (pu.kind === 'entity') {
        lines.push(`  if (!state.entities.${pu.name}.has(${pn})) return null;`);
      } else {
        const rf = compileRuntimeRefinementCheck(pn, p.type, `param ${p.name}`, baseCtx);
        if (rf !== null) {
          lines.push(`  try { ${rf} } catch { return null; }`);
        }
      }
    }

    const preCtx = cloneCompileCtx(baseCtx, { ctxVar: 'preCtx', vars: aVars, varTypes: aTypes });
    lines.push('  const preCtx: EvalCtx = { state };');
    lines.push('  void preCtx;');

    // Step 1 — Preconditions (requires)
    for (const req of act.decl.requires) {
      lines.push(`  if (!(${compileExpr(req, preCtx, { kind: 'bool' })})) return null;`);
    }

    // Step 2 — Local bindings & tentative allocations (let / create)
    const stepVars = new Map(aVars);
    const stepTypes = new Map(aTypes);
    lines.push('  const tentative: Record<string, Map<EntityHandle, unknown>> = {};');
    lines.push('  const nextIdOffset: Record<string, number> = {};');
    lines.push('  const createdQueue: EntityHandle[] = [];');
    lines.push('  const createdRows: { readonly kind: string; readonly handle: EntityHandle; readonly fields: unknown }[] = [];');
    lines.push('  const stepCtx: EvalCtx = { state, tentative };');
    lines.push('  void stepCtx; void nextIdOffset;');

    const stepCtx = cloneCompileCtx(baseCtx, { ctxVar: 'stepCtx', vars: stepVars, varTypes: stepTypes });
    const createCountsByKind = new Set<string>();

    for (const letStmt of act.decl.lets) {
      const vn = vName(letStmt.name.name);
      if (letStmt.value.kind === 'CreateExpr') {
        const entName = letStmt.value.entityName.name;
        createCountsByKind.add(entName);
        const entEntry = localEntities.find((e) => e.name === entName);
        const entTs = entEntry?.tsName ?? sanitizeIdent(entName);
        lines.push(`  const _off_${vn} = nextIdOffset[${JSON.stringify(entName)}] ?? 0;`);
        lines.push(`  nextIdOffset[${JSON.stringify(entName)}] = _off_${vn} + 1;`);
        lines.push(`  const ${vn} = \`${entName}#\${state.nextEntityIds.${entName} + _off_${vn}}\` as ${entTs};`);
        const fieldsCode = letStmt.value.fields
          .map((fi) => {
            const fInfo = entEntry?.sem.fields.get(fi.name.name);
            return `${fi.name.name}: ${compileExpr(fi.value, stepCtx, fInfo?.type)}`;
          })
          .join(', ');
        lines.push(`  const _row_${vn}: ${entTs}_Fields = { ${fieldsCode} };`);
        for (const fi of letStmt.value.fields) {
          const fInfo = entEntry?.sem.fields.get(fi.name.name);
          if (fInfo?.type !== undefined) {
            const rf = compileRuntimeRefinementCheck(
              `_row_${vn}.${fi.name.name}`,
              fInfo.type,
              `create ${entName}.${fi.name.name}`,
              baseCtx,
            );
            if (rf !== null) lines.push(`  ${rf}`);
          }
        }
        lines.push(`  let _tmap_${vn} = tentative[${JSON.stringify(entName)}];`);
        lines.push(`  if (_tmap_${vn} === undefined) { _tmap_${vn} = new Map(); tentative[${JSON.stringify(entName)}] = _tmap_${vn}; }`);
        lines.push(`  _tmap_${vn}.set(${vn}, _row_${vn});`);
        lines.push(`  createdQueue.push(${vn});`);
        lines.push(`  createdRows.push({ kind: ${JSON.stringify(entName)}, handle: ${vn}, fields: _row_${vn} });`);
        stepVars.set(letStmt.name.name, vn);
        if (entEntry !== undefined) stepTypes.set(letStmt.name.name, entEntry.sem);
      } else {
        const annT =
          letStmt.type !== undefined
            ? resolveTypeExpr(baseCtx.area, baseCtx.program, letStmt.type, [])
            : inferExprType(letStmt.value, stepCtx);
        lines.push(`  const ${vn} = ${compileExpr(letStmt.value, stepCtx, annT)};`);
        if (letStmt.type !== undefined) {
          const rf = compileRuntimeRefinementCheck(vn, annT, `let ${letStmt.name.name}`, baseCtx);
          if (rf !== null) {
            lines.push(`  ${rf}`);
          }
        }
        stepVars.set(letStmt.name.name, vn);
        stepTypes.set(letStmt.name.name, annT);
      }
    }

    // Step 3 — Domain refusals (refuse when) — executes BEFORE pool bound check per §6.1
    for (const ref of act.decl.refuses) {
      const condCode = compileExpr(ref.condition, stepCtx, { kind: 'bool' });
      const errCode = compileExpr(ref.errorExpr, stepCtx, act.errorType);
      lines.push(`  if (${condCode}) {`);
      lines.push('    if (checkOnly) return { nextState: state, outcome: undefined as unknown as ActionOutcome, createdQueue: [] };');
      const errRf = compileRuntimeRefinementCheck('_errVal', act.errorType, `refusal of ${act.name}`, baseCtx);
      if (errRf !== null) {
        lines.push(`    const _errVal = ${errCode};`);
        lines.push(`    ${errRf}`);
        lines.push(`    return { nextState: state, outcome: { action: ${JSON.stringify(act.name)}, result: err(_errVal) }, createdQueue: [] };`);
      } else {
        lines.push(`    return { nextState: state, outcome: { action: ${JSON.stringify(act.name)}, result: err(${errCode}) }, createdQueue: [] };`);
      }
      lines.push('  }');
    }

    // Step 4a — Bounded capacity guard
    for (const entName of createCountsByKind) {
      lines.push(
        `  if (state.entities.${entName}.size + (nextIdOffset[${JSON.stringify(entName)}] ?? 0) > state.bounds.${entName}) return null;`,
      );
    }
    lines.push('  if (checkOnly) return { nextState: state, outcome: undefined as unknown as ActionOutcome, createdQueue: [] };');

    // Step 4b — Simultaneous effects & implicit frame
    lines.push('  const stateWriteKeys = new Set<string>();');
    lines.push('  const entityWriteKeys = new Set<string>();');
    lines.push('  const nextStateFields = { ...state.state };');
    lines.push(`  const nextEntities = { ${localEntities.map((e) => `${e.name}: new Map(state.entities.${e.name})`).join(', ')} };`);
    lines.push('  const nextIds = { ...state.nextEntityIds };');
    lines.push('  for (const cr of createdRows) {');
    lines.push('    (nextEntities as unknown as Record<string, Map<EntityHandle, unknown>>)[cr.kind]!.set(cr.handle, { ...(cr.fields as Record<string, unknown>) });');
    lines.push('    (nextIds as unknown as Record<string, number>)[cr.kind]!++;');
    lines.push('  }');
    lines.push('  const entityUpdates: { readonly kind: string; readonly handle: EntityHandle; readonly field: string; readonly value: unknown }[] = [];');
    lines.push('  const destroys: { readonly kind: string; readonly handle: EntityHandle }[] = [];');

    const emitEffects = (stmts: readonly EffectStmt[], eCtx: CompileContext, pad: string): void => {
      for (const stmt of stmts) {
        switch (stmt.kind) {
          case 'assign': {
            if (stmt.target.root === 'state') {
              const fn = stmt.target.field.name;
              const sf = baseCtx.area.stateFields.get(fn);
              const valCode = compileExpr(stmt.value, eCtx, sf?.type);
              lines.push(`${pad}if (stateWriteKeys.has(${JSON.stringify(fn)})) throw new SpecDuplicateWriteError(${JSON.stringify(`Duplicate write to state.${fn}`)});`);
              lines.push(`${pad}stateWriteKeys.add(${JSON.stringify(fn)});`);
              lines.push(`${pad}nextStateFields.${fn} = ${valCode};`);
            } else {
              const rootName = stmt.target.root.name;
              const rootCode = eCtx.vars.get(rootName) ?? vName(rootName);
              const rootT = unwrapType(eCtx.varTypes.get(rootName) ?? { kind: 'error' });
              const entKind = rootT.kind === 'entity' ? rootT.name : '';
              const fieldType = rootT.kind === 'entity' ? rootT.fields.get(stmt.target.field.name)?.type : undefined;
              const valCode = compileExpr(stmt.value, eCtx, fieldType);
              const fn = stmt.target.field.name;
              lines.push(`${pad}{ const _lk = \`\${${rootCode}}.${fn}\`; if (entityWriteKeys.has(_lk)) throw new SpecDuplicateWriteError(\`Duplicate write to \${_lk}\`); entityWriteKeys.add(_lk); entityUpdates.push({ kind: ${JSON.stringify(entKind)}, handle: ${rootCode}, field: ${JSON.stringify(fn)}, value: ${valCode} }); }`);
            }
            break;
          }
          case 'destroy': {
            const tName = stmt.target.name;
            const tCode = eCtx.vars.get(tName) ?? vName(tName);
            const tType = unwrapType(eCtx.varTypes.get(tName) ?? { kind: 'error' });
            const entKind = tType.kind === 'entity' ? tType.name : '';
            lines.push(`${pad}destroys.push({ kind: ${JSON.stringify(entKind)}, handle: ${tCode} });`);
            break;
          }
          case 'if': {
            const condCode = compileExpr(stmt.condition, eCtx, { kind: 'bool' });
            lines.push(`${pad}if (${condCode}) {`);
            emitEffects(stmt.thenEffects, eCtx, pad + '  ');
            if (stmt.elseEffects !== undefined) {
              lines.push(`${pad}} else {`);
              emitEffects(stmt.elseEffects, eCtx, pad + '  ');
            }
            lines.push(`${pad}}`);
            break;
          }
          case 'for_each': {
            const entT = unwrapType(resolveNamedTypeRef(baseCtx.area, baseCtx.program, stmt.entityRef, []));
            const entKind = entT.kind === 'entity' ? entT.name : stmt.entityRef.name.name;
            const iv = vName(stmt.item.name);
            const subVars = new Map(eCtx.vars);
            subVars.set(stmt.item.name, iv);
            const subTypes = new Map(eCtx.varTypes);
            subTypes.set(stmt.item.name, entT);
            const loopCtx = cloneCompileCtx(eCtx, { vars: subVars, varTypes: subTypes });
            lines.push(`${pad}for (const ${iv} of canonSort([...state.entities.${entKind}.keys()], compareHandles)) {`);
            if (stmt.where !== undefined) {
              lines.push(`${pad}  if (!(${compileExpr(stmt.where, loopCtx, { kind: 'bool' })})) continue;`);
            }
            emitEffects(stmt.effects, loopCtx, pad + '  ');
            lines.push(`${pad}}`);
            break;
          }
        }
      }
    };

    emitEffects(act.decl.effects, stepCtx, '  ');

    lines.push('  for (const upd of entityUpdates) {');
    lines.push('    const pool = (nextEntities as unknown as Record<string, Map<EntityHandle, Record<string, unknown>>>)[upd.kind]!;');
    lines.push('    const cur = pool.get(upd.handle);');
    lines.push('    if (cur !== undefined) pool.set(upd.handle, { ...cur, [upd.field]: upd.value });');
    lines.push('  }');
    lines.push('  for (const d of destroys) {');
    lines.push('    (nextEntities as unknown as Record<string, Map<EntityHandle, unknown>>)[d.kind]!.delete(d.handle);');
    lines.push('  }');
    lines.push('  const nextState: AreaOracleState = {');
    lines.push('    atoms: state.atoms,');
    lines.push('    atomFields: state.atomFields,');
    lines.push('    entities: nextEntities,');
    lines.push('    state: nextStateFields,');
    lines.push('    bounds: state.bounds,');
    lines.push('    nextEntityIds: nextIds,');
    lines.push('  };');

    // Validate no dangling refs & refinements on post-state (type-directed)
    const danglingChecks: string[] = [];
    for (const sf of stateFieldsList) {
      const dc = compileDanglingCheckForType(`nextState.state.${sf.name}`, sf.type, `state.${sf.name}`, baseCtx);
      if (dc !== null) danglingChecks.push(`    ${dc}`);
    }
    for (const e of localEntities) {
      const rowChecks: string[] = [];
      for (const [fn, fi] of e.sem.fields) {
        const dc = compileDanglingCheckForType(`row.${fn}`, fi.type, `${e.name}.${fn}`, baseCtx);
        if (dc !== null) rowChecks.push(dc);
      }
      if (rowChecks.length > 0) {
        danglingChecks.push(`    for (const [, row] of nextState.entities.${e.name}) { ${rowChecks.join(' ')} }`);
      }
    }
    if (danglingChecks.length > 0) {
      lines.push('  if (destroys.length > 0) {');
      lines.push(...danglingChecks);
      lines.push('  }');
    }
    for (const sf of stateFieldsList) {
      const rf = compileRuntimeRefinementCheck(`nextState.state.${sf.name}`, sf.type, `state.${sf.name}`, baseCtx);
      if (rf !== null) lines.push(`  ${rf}`);
    }
    for (const e of localEntities) {
      const entChecks: string[] = [];
      for (const [fn, fi] of e.sem.fields) {
        const rf = compileRuntimeRefinementCheck(`row.${fn}`, fi.type, `${e.name}.${fn}`, baseCtx);
        if (rf !== null) entChecks.push(rf);
      }
      if (entChecks.length > 0) {
        lines.push(`  for (const [, row] of nextState.entities.${e.name}) { ${entChecks.join(' ')} }`);
      }
    }

    // Step 5 — Return
    const rawRet =
      act.decl.returnExpr !== undefined
        ? compileExpr(act.decl.returnExpr, stepCtx, act.returnType)
        : 'undefined';
    const retRf = compileRuntimeRefinementCheck('_retVal', act.returnType, `return of ${act.name}`, baseCtx);
    if (retRf !== null) {
      lines.push(`  const _retVal = ${rawRet};`);
      lines.push(`  ${retRf}`);
      const finalRet = act.errorType.kind !== 'never' ? 'ok(_retVal)' : '_retVal';
      lines.push(`  return { nextState, outcome: { action: ${JSON.stringify(act.name)}, result: ${finalRet} }, createdQueue };`);
    } else {
      const finalRet = act.errorType.kind !== 'never' ? `ok(${rawRet})` : rawRet;
      lines.push(`  return { nextState, outcome: { action: ${JSON.stringify(act.name)}, result: ${finalRet} }, createdQueue };`);
    }
    lines.push('}');
    lines.push('');
  }
}

function emitLawEvaluators(
  lines: string[],
  area: AreaEnv,
  reachableLaws: readonly LawDecl[],
  actions: readonly Extract<CallableEntry, { kind: 'action' }>[],
  baseCtx: CompileContext,
): void {
  lines.push('export interface LawFailure {');
  lines.push('  readonly law: string;');
  lines.push('  readonly label: string | null;');
  lines.push('  readonly witness: Readonly<Record<string, unknown>>;');
  lines.push('}');
  lines.push('');

  const stateLaws = reachableLaws.filter((l) => !l.quantifiers.some((q) => q.kind === 'step'));
  const stepLaws = reachableLaws.filter((l) => l.quantifiers.some((q) => q.kind === 'step'));
  const invariants = area.spec.decls.filter(
    (d): d is Extract<Decl, { kind: 'InvariantDecl' }> => d.kind === 'InvariantDecl',
  );

  const emitQuantLoopAndBody = (
    lawName: string,
    quantifiers: readonly LawDecl['quantifiers'][number][],
    whereExpr: Expr | undefined,
    bodyExpr: Expr,
    isStep: boolean,
    indent: string,
  ): void => {
    const vars = new Map<string, string>();
    const varTypes = new Map<string, SemType>();
    const witnessFields: string[] = [];

    const recurse = (idx: number, pad: string): void => {
      if (idx >= quantifiers.length) {
        const lCtx: CompileContext = {
          area: baseCtx.area,
          program: baseCtx.program,
          ctxVar: 'prevCtx',
          nextCtxVar: isStep ? 'nextCtx' : 'prevCtx',
          memVar: 'mem',
          vars,
          varTypes,
          temporalSlots: baseCtx.temporalSlots,
          tsNameByKey: baseCtx.tsNameByKey,
          ruleFnByKey: baseCtx.ruleFnByKey,
          isReaderByKey: baseCtx.isReaderByKey,
          tmpCounter: baseCtx.tmpCounter,
        };
        const whereCond =
          whereExpr !== undefined ? compileExpr(whereExpr, lCtx, { kind: 'bool' }) : null;
        const bodyCond = compileExpr(bodyExpr, lCtx, { kind: 'bool' });
        const fullCond = whereCond !== null ? `(!(${whereCond}) || (${bodyCond}))` : bodyCond;
        const diagCode = compileDiagnoseExpr(bodyExpr, lCtx);
        if (isStep) {
          witnessFields.push('call', 'outcome');
        }
        const witnessObj = `{ ${[...new Set(witnessFields)].join(', ')} }`;
        lines.push(`${pad}if (!(${fullCond})) {`);
        lines.push(`${pad}  return { law: ${JSON.stringify(lawName)}, label: ${diagCode}, witness: ${witnessObj} };`);
        lines.push(`${pad}}`);
        return;
      }

      const q = quantifiers[idx]!;
      if (q.kind === 'step') {
        if (q.action !== undefined) {
          const actEntry = actions.find((a) => a.name === q.action!.name);
          lines.push(`${pad}if (call.action === ${JSON.stringify(q.action.name)}) {`);
          const innerPad = pad + '  ';
          if (actEntry !== undefined && q.args !== undefined) {
            for (let i = 0; i < q.args.length && i < actEntry.params.length; i++) {
              const p = actEntry.params[i]!;
              const argId = q.args[i]!;
              const vn = vName(argId.name);
              vars.set(argId.name, vn);
              varTypes.set(argId.name, p.type);
              lines.push(`${innerPad}const ${vn} = call.args.${p.name};`);
              witnessFields.push(`${argId.name}: ${vn}`);
            }
          }
          if (q.resultVar !== undefined && actEntry !== undefined) {
            const rn = vName(q.resultVar.name);
            const resType: SemType =
              actEntry.errorType.kind !== 'never'
                ? { kind: 'result', ok: actEntry.returnType, err: actEntry.errorType }
                : actEntry.returnType;
            vars.set(q.resultVar.name, rn);
            varTypes.set(q.resultVar.name, resType);
            lines.push(`${innerPad}const ${rn} = outcome.result;`);
            witnessFields.push(`${q.resultVar.name}: ${rn}`);
          }
          recurse(idx + 1, innerPad);
          lines.push(`${pad}}`);
        } else {
          if (q.resultVar !== undefined) {
            const rn = vName(q.resultVar.name);
            vars.set(q.resultVar.name, rn);
            varTypes.set(q.resultVar.name, { kind: 'any_result' });
            lines.push(`${pad}const ${rn} = outcome.result;`);
            witnessFields.push(`${q.resultVar.name}: ${rn}`);
          }
          recurse(idx + 1, pad);
        }
        return;
      }

      // q.kind === 'vars'
      if (q.domain.kind === 'type') {
        const vType = resolveTypeExpr(baseCtx.area, baseCtx.program, q.domain.type, []);
        const u = unwrapType(vType);
        const loopVarsForNames = (ni: number, curPad: string): void => {
          if (ni >= q.names.length) {
            recurse(idx + 1, curPad);
            return;
          }
          const ident = q.names[ni]!;
          const vn = vName(ident.name);
          vars.set(ident.name, vn);
          varTypes.set(ident.name, vType);
          witnessFields.push(`${ident.name}: ${vn}`);
          if (u.kind === 'entity') {
            lines.push(`${curPad}for (const ${vn} of prevCtx.state.entities.${u.name}.keys()) {`);
            loopVarsForNames(ni + 1, curPad + '  ');
            lines.push(`${curPad}}`);
          } else if (u.kind === 'atom') {
            lines.push(`${curPad}for (const ${vn} of prevCtx.state.atoms.${u.name}) {`);
            loopVarsForNames(ni + 1, curPad + '  ');
            lines.push(`${curPad}}`);
          } else if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
            const tsName = baseCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
            lines.push(`${curPad}for (const ${vn} of MEMBERS_${tsName}) {`);
            loopVarsForNames(ni + 1, curPad + '  ');
            lines.push(`${curPad}}`);
          } else if (u.kind === 'bool') {
            lines.push(`${curPad}for (const ${vn} of [false, true] as const) {`);
            loopVarsForNames(ni + 1, curPad + '  ');
            lines.push(`${curPad}}`);
          } else {
            // Deterministic sample verification for unenumerable [reachable] quantifiers
            const sampleArb = compileTypeArbitrary(vType, baseCtx, 'prevCtx.state');
            const sampleVar = nextTmp(baseCtx, '_samples');
            lines.push(`${curPad}let ${sampleVar}: readonly (${resolveTypeNameTS(vType, baseCtx)})[] = [];`);
            lines.push(`${curPad}try { ${sampleVar} = fc.sample(${sampleArb}, { numRuns: 32, seed: 42 }); } catch { ${sampleVar} = []; }`);
            lines.push(`${curPad}for (const ${vn} of ${sampleVar}) {`);
            loopVarsForNames(ni + 1, curPad + '  ');
            lines.push(`${curPad}}`);
          }
        };
        loopVarsForNames(0, pad);
      } else {
        recurse(idx + 1, pad);
      }
    };

    recurse(0, indent);
  };

  // checkStateLawsHelper shared by checkInitialLaws & checkStepLaws
  lines.push('function checkStateLawsAt(state: AreaOracleState, mem: ReadonlyArray<boolean>): LawFailure | null {');
  lines.push('  const prevCtx: EvalCtx = { state, mem };');
  lines.push('  void prevCtx; void mem;');
  for (const inv of invariants) {
    const lCtx = cloneCompileCtx(baseCtx, { ctxVar: 'prevCtx', memVar: 'mem' });
    const cond = compileExpr(inv.expr, lCtx, { kind: 'bool' });
    const diag = compileDiagnoseExpr(inv.expr, lCtx);
    lines.push(`  if (!(${cond})) return { law: ${JSON.stringify(inv.name.name)}, label: ${diag}, witness: {} };`);
  }
  for (const law of stateLaws) {
    emitQuantLoopAndBody(law.name.name, law.quantifiers, law.where, law.body, false, '  ');
  }
  lines.push('  return null;');
  lines.push('}');
  lines.push('');

  lines.push('export function checkInitialLaws(s0: AreaOracleState, mem0: ReadonlyArray<boolean>): LawFailure | null {');
  lines.push('  return checkStateLawsAt(s0, mem0);');
  lines.push('}');
  lines.push('');

  lines.push('export function checkStepLaws(');
  lines.push('  prevState: AreaOracleState,');
  lines.push('  call: ActionCall,');
  lines.push('  nextState: AreaOracleState,');
  lines.push('  outcome: ActionOutcome,');
  lines.push('  nextMem: ReadonlyArray<boolean>,');
  lines.push('): LawFailure | null {');
  lines.push('  const stateFailure = checkStateLawsAt(nextState, nextMem);');
  lines.push('  if (stateFailure !== null) return stateFailure;');
  if (stepLaws.length === 0) {
    lines.push('  void prevState; void call; void outcome;');
  } else {
    lines.push('  const prevCtx: EvalCtx = { state: prevState, mem: nextMem };');
    lines.push('  const nextCtx: EvalCtx = { state: nextState, mem: nextMem };');
    lines.push('  const mem = nextMem;');
    lines.push('  void prevCtx; void nextCtx; void mem;');
    for (const law of stepLaws) {
      emitQuantLoopAndBody(law.name.name, law.quantifiers, law.where, law.body, true, '  ');
    }
  }
  lines.push('  return null;');
  lines.push('}');
  lines.push('');

  lines.push('export function diagnoseLaw(');
  lines.push('  predicate: () => boolean,');
  lines.push('  diagnose: () => string | null,');
  lines.push('  law: string,');
  lines.push('  witness: Readonly<Record<string, unknown>> = {},');
  lines.push('): LawFailure | null {');
  lines.push('  if (predicate()) return null;');
  lines.push('  return { law, label: diagnose(), witness };');
  lines.push('}');
  lines.push('');
}

function emitArbitraries(
  lines: string[],
  orderedTypes: readonly {
    readonly origName: string;
    readonly tsName: string;
    readonly semType: SemType;
    readonly exported: boolean;
  }[],
  actions: readonly Extract<CallableEntry, { kind: 'action' }>[],
  baseCtx: CompileContext,
): void {
  lines.push('export const arbitraries = {');
  lines.push('  Unit: () => fc.constant(undefined),');
  lines.push('  Bool: () => fc.boolean(),');
  lines.push('  Int: () => fc.bigInt({ min: -1_000_000n, max: 1_000_000n }),');
  lines.push("  String: () => fc.string({ minLength: 0, maxLength: 64, unit: 'grapheme-composite' }),");
  for (const td of orderedTypes) {
    if (!td.exported) continue;
    const u = unwrapType(td.semType);
    if (u.kind === 'atom' || u.kind === 'entity') {
      lines.push(`  ${td.origName}: (state: AreaOracleState): fc.Arbitrary<${td.tsName}> => ${compileTypeArbitrary(td.semType, baseCtx, 'state')},`);
    } else {
      lines.push(`  ${td.origName}: (state: AreaOracleState = createInitialState()): fc.Arbitrary<${td.tsName}> => ${compileTypeArbitrary(td.semType, baseCtx, 'state')},`);
    }
  }
  lines.push('};');
  lines.push('');

  lines.push('export function arbActionCall(state: AreaOracleState): fc.Arbitrary<ActionCall> {');
  if (actions.length === 0) {
    lines.push('  void state;');
    lines.push("  throw new Error('No actions declared in area');");
    lines.push('}');
    lines.push('');
    return;
  }

  lines.push('  const arbs: fc.Arbitrary<ActionCall>[] = [];');
  for (const act of actions) {
    const reqEntities = new Set<string>();
    const reqAtoms = new Set<string>();
    for (const p of act.params) {
      collectMandatoryEntityOrAtomParams(p.type, reqEntities, reqAtoms);
    }
    const guards: string[] = [];
    for (const e of reqEntities) guards.push(`state.entities.${e}.size > 0`);
    for (const a of reqAtoms) guards.push(`state.atoms.${a}.length > 0`);
    const argEntries = act.params
      .map((p) => `${p.name}: ${compileTypeArbitrary(p.type, baseCtx, 'state')}`)
      .join(', ');
    const argsArb = act.params.length === 0 ? 'fc.constant({})' : `fc.record({ ${argEntries} })`;
    const variantTs = `Extract<ActionCall, { action: ${JSON.stringify(act.name)} }>`;
    const actArb = `fc.record<${variantTs}>({ action: fc.constant(${JSON.stringify(act.name)} as const), args: ${argsArb} })`;
    if (guards.length > 0) {
      lines.push(`  if (${guards.join(' && ')}) {`);
      lines.push(`    arbs.push(${actArb});`);
      lines.push('  }');
    } else {
      lines.push(`  arbs.push(${actArb});`);
    }
  }
  lines.push("  if (arbs.length === 0) throw new Error('No action calls available in current state');");
  lines.push('  return fc.oneof(...arbs);');
  lines.push('}');
}

/**
 * Built-in TypeScript executable oracle emitter (`target: "ts"`).
 */
export const tsOracleEmitter: CanonEmitter = {
  id: 'ts',
  aliases: ['typescript', 'ts-oracle'],
  description: 'TypeScript executable oracle with law evaluators and fast-check arbitraries',
  emitArea({ area, program }) {
    return [
      {
        path: `${area.areaName}.oracle.gen.ts`,
        content: generateOracleCode(area, program),
      },
    ];
  },
};
