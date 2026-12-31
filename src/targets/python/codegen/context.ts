import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import type { AreaExternDepPlan } from '../../../core/glue/extern-deps.ts';
import { collectAreaHandleDecls, needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';

export const PY_SYNTAX_KEYWORDS: ReadonlySet<string> = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

/** Escapes Python record/atom/entity field names only when they collide with Python syntax keywords. */
export function pyFieldIdent(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9_]/g, '_');
  const prefixed = clean.length === 0 || /^[0-9]/.test(clean) ? `_${clean}` : clean;
  return PY_SYNTAX_KEYWORDS.has(prefixed) ? `${prefixed}_` : prefixed;
}

/** Resolves a field's unique Python attribute name within its record/atom/entity container, preventing keyword clashes (e.g. `class` + `class_`). */
export function pyFieldForType(fieldName: string, containerType?: SemType): string {
  if (containerType !== undefined) {
    const u = unwrapType(containerType);
    if (u.kind === 'record' || u.kind === 'atom' || u.kind === 'entity') {
      const keys = [...u.fields.keys()];
      const idx = keys.indexOf(fieldName);
      if (idx >= 0) return allocateUniquePyIdents(keys)[idx]!;
    }
  }
  return pyFieldIdent(fieldName);
}

export function allocateUniquePyIdents(rawNames: readonly string[], reserved: ReadonlySet<string> = new Set()): readonly string[] {
  const cleanName = (name: string): string => {
    const clean = name.replace(/[^A-Za-z0-9_]/g, '_');
    return clean.length === 0 || /^[0-9]/.test(clean) ? `_${clean}` : clean;
  };
  const bases = rawNames.map(cleanName);
  const claimed = new Set(bases.filter(base => !PY_SYNTAX_KEYWORDS.has(base) && !reserved.has(base)));
  const assigned = new Set(reserved);
  const outputs: string[] = [];
  for (const base of bases) {
    const mustEscape = PY_SYNTAX_KEYWORDS.has(base) || reserved.has(base);
    const exact = !mustEscape && !assigned.has(base);
    let candidate = mustEscape ? `${base}_` : base;
    if (!exact) {
      while (assigned.has(candidate) || claimed.has(candidate)) candidate += '_';
    }
    outputs.push(candidate);
    assigned.add(candidate);
  }
  return outputs;
}

export const PY_KEYWORDS: ReadonlySet<string> = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'match',
  'case',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
  // Reserved Python oracle runtime symbols
  'Any',
  'Generic',
  'Literal',
  'TypeVar',
  'dataclass',
  'CanonResult',
  'CanonSome',
  'CanonNone',
  'CANON_NONE',
  'CanonVariant',
  'CanonRecord',
  'CanonInterval',
  'ok',
  'err',
  'canon_some',
  'canon_none',
  'canon_record_make',
  'canon_record_update',
  'SpecRefinementError',
  'SpecDuplicateWriteError',
  'SpecDanglingReferenceError',
  'SpecChooseWitnessError',
  'SpecExecutionAbortError',
  'div_int',
  'mod_int',
  'compare_int',
  'compare_code_points',
  'canon_slice_str',
  'canon_index_of_str',
  'compare_handles',
  'canon_compare',
  'canon_eq',
  'canon_sort',
  'canon_sort_entries',
  'set_union',
  'set_inter',
  'set_diff',
  'set_subset',
  'set_strict_subset',
  'set_superset',
  'set_strict_superset',
  'map_get',
  'map_get_opt',
  'map_put',
  'map_remove',
  'min_val',
  'max_val',
  'min_of',
  'max_of',
  'interval_of',
  'interval_is_empty',
  'interval_overlaps',
  'interval_contains_elem',
  'interval_contains',
  'interval_adjacent',
  'interval_intersect',
  'interval_span',
  'list_map',
  'list_filter',
  'list_flat_map',
  'list_fold',
  'list_any',
  'list_all',
  'list_count',
  'list_find',
  'list_partition',
  'list_dedup_by',
  'list_group_by',
  'list_take',
  'list_sort_by',
  'list_min_by',
  'list_max_by',
  'check_refinement',
  'AreaOracleState',
  'EvalCtx',
  'ActionCall',
  'ActionOutcome',
  'StepResult',
  'ACTION_META',
  'ImportedStates',
  'create_imported_states',
  'QueryCall',
  'QueryOutcome',
  'LawFailure',
  'CONDITIONAL_LAWS',
  'create_initial_state',
  'can_run_action',
  'step_action',
  'can_run_query',
  'run_query',
  'init_law_memory',
  'advance_law_memory',
  'check_initial_laws',
  'check_step_laws',
  'check_pure_laws',
  'check_any_laws',
  'build_strategies',
]);

export interface PyLocalHandleInfo {
  readonly name: string;
  readonly bound: number;
  readonly sem: Extract<SemType, { kind: 'atom' | 'entity' }>;
  readonly pyName: string;
}

export interface PyCompileContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly ctxVar: string;
  readonly vars: Map<string, string>;
  readonly varTypes: Map<string, SemType>;
  readonly nextCtxVar?: string;
  readonly memVar?: string;
  readonly readEntityFn?: string;
  readonly readerCallCtxExpr?: string;
  readonly selfType?: SemType;
  readonly temporalSlots: Map<IrExpr, number>;
  readonly pyNameByKey: ReadonlyMap<string, string>;
  readonly ruleFnByKey: ReadonlyMap<string, string>;
  readonly isReaderByKey: ReadonlyMap<string, boolean>;
  readonly tmpCounter: { value: number };
  readonly stripGhost?: boolean;
  readonly externDepPlan?: AreaExternDepPlan;
  readonly activeExternVar?: string;
  readonly activeExternOwners?: readonly string[];
  readonly activeRecScc?: ReadonlySet<string>;
}

export function pyTypeKey(areaName: string, typeName: string): string {
  return `${areaName}::${typeName}`;
}

export function pyCallableKey(areaName: string, fnName: string): string {
  return `${areaName}::${fnName}`;
}

/** Converts an arbitrary Canon identifier into a safe Python identifier avoiding keywords and runtime names. */
export function pyIdent(raw: string): string {
  let clean = raw.replace(/[^A-Za-z0-9_]/g, '_');
  if (clean.length === 0 || /^[0-9]/.test(clean)) clean = `_${clean}`;
  if (PY_KEYWORDS.has(clean)) clean = `${clean}_`;
  return clean;
}

/** Converts a Canon local variable or parameter name into a non-colliding Python variable name. */
export function pyVar(name: string): string {
  return `v_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/** Returns the Python module stem (`<area>_oracle_gen`) for `areaName`. */
export function pyModuleName(areaName: string): string {
  const stem = areaName.replace(/[^A-Za-z0-9_]/g, '_');
  const safeStem = /^[0-9]/.test(stem) ? `_${stem}` : stem;
  return `${safeStem}_oracle_gen`;
}

export function clonePyCtx(
  ctx: PyCompileContext,
  overrides?: Partial<{
    area: AreaEnv;
    ctxVar: string;
    vars: Map<string, string>;
    varTypes: Map<string, SemType>;
    nextCtxVar: string | undefined;
    memVar: string;
    readEntityFn: string | undefined;
    readerCallCtxExpr: string | undefined;
    selfType: SemType | undefined;
    activeExternVar: string | undefined;
    activeExternOwners: readonly string[] | undefined;
    activeRecScc: ReadonlySet<string> | undefined;
  }>,
): PyCompileContext {
  const merged: PyCompileContext = {
    ...ctx,
    ...overrides,
    vars: overrides?.vars ?? new Map(ctx.vars),
    varTypes: overrides?.varTypes ?? new Map(ctx.varTypes),
  };
  return merged;
}

export function nextPyTmp(ctx: PyCompileContext, prefix = '_t'): string {
  return `${prefix}${++ctx.tmpCounter.value}`;
}

/** Maps a Canon `SemType` into a Python 3.12+ type annotation string. */
export function resolveTypeNamePy(t: SemType, ctx: PyCompileContext): string {
  switch (t.kind) {
    case 'unit':
      return 'None';
    case 'bool':
      return 'bool';
    case 'int':
    case 'timestamp':
    case 'duration':
      return 'int';
    case 'decimal':
      return '_Decimal';
    case 'interval':
      return `CanonInterval[${resolveTypeNamePy(t.elem, ctx)}]`;
    case 'string':
      return 'str';
    case 'bytes':
      return 'bytes';
    case 'never':
    case 'error':
    case 'type_param':
    case 'any_result':
      return 'Any';
    case 'state':
      return 'AreaOracleState';
    case 'tuple':
      return t.elems.length === 0 ? 'tuple[()]' : `tuple[${t.elems.map(e => resolveTypeNamePy(e, ctx)).join(', ')}]`;
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'opaque':
    case 'union':
    case 'atom':
    case 'entity':
    case 'refined_alias':
      return ctx.pyNameByKey.get(pyTypeKey(t.area, t.name)) ?? pyIdent(t.name);
    case 'record':
      if (t.name !== undefined) {
        return ctx.pyNameByKey.get(pyTypeKey(t.area ?? ctx.area.areaName, t.name)) ?? pyIdent(t.name);
      }
      return 'CanonRecord';
    case 'refined':
      return t.base === 'int' ? 'int' : 'str';
    case 'option': {
      const inner = resolveTypeNamePy(t.elem, ctx);
      return needsBoxedOption(t.elem) ? `CanonSome[${inner}] | CanonNone` : `${inner} | None`;
    }
    case 'result':
      return `CanonResult[${resolveTypeNamePy(t.ok, ctx)}, ${resolveTypeNamePy(t.err, ctx)}]`;
    case 'list':
    case 'set':
      return `tuple[${resolveTypeNamePy(t.elem, ctx)}, ...]`;
    case 'map':
      return `tuple[tuple[${resolveTypeNamePy(t.key, ctx)}, ${resolveTypeNamePy(t.value, ctx)}], ...]`;
  }
}

/** Emits a deterministic Python comparator callable expression `(x, y) -> int` for `t`. */
export function pyCompareFnExprForType(t: SemType, ctx: PyCompileContext, depth = 0): string {
  if (depth > 6) return 'canon_compare';
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'lattice') {
    const pyName = ctx.pyNameByKey.get(pyTypeKey(u.area, u.name)) ?? pyIdent(u.name);
    return `(lambda x, y: ORDINAL_${pyName}[x] - ORDINAL_${pyName}[y])`;
  }
  if (u.kind === 'subset') {
    const parentName = ctx.pyNameByKey.get(pyTypeKey(u.parentEnum.area, u.parentEnum.name)) ?? pyIdent(u.parentEnum.name);
    return `(lambda x, y: ORDINAL_${parentName}[x] - ORDINAL_${parentName}[y])`;
  }
  if (u.kind === 'union') {
    const pyName = ctx.pyNameByKey.get(pyTypeKey(u.area, u.name)) ?? pyIdent(u.name);
    return `(lambda x, y: _cmp_union_${pyName}(x, y))`;
  }
  if (u.kind === 'string' || u.kind === 'opaque') return 'compare_code_points';
  if (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration') return 'compare_int';
  if (u.kind === 'decimal') return '(lambda x, y: -1 if x < y else (1 if x > y else 0))';
  if (u.kind === 'interval') {
    const eCmp = pyCompareFnExprForType(u.elem, ctx, depth + 1);
    return `(lambda x, y: (lambda _sc: _sc if _sc != 0 else (${eCmp})(x.end, y.end))((${eCmp})(x.start, y.start)))`;
  }
  if (u.kind === 'bool') return '(lambda x, y: (1 if x else 0) - (1 if y else 0))';
  if (u.kind === 'atom' || u.kind === 'entity') return 'compare_handles';
  if (u.kind === 'tuple') {
    const cmps = u.elems.map(e => pyCompareFnExprForType(e, ctx, depth + 1)).join(', ');
    return `(lambda x, y: _cmp_tuple(x, y, (${cmps}${u.elems.length === 1 ? ',' : ''})))`;
  }
  if (u.kind === 'record') {
    const pairs = [...u.fields.entries()]
      .map(([fn, ft]) => `(${JSON.stringify(pyFieldIdent(fn))}, ${pyCompareFnExprForType(ft, ctx, depth + 1)})`)
      .join(', ');
    return `(lambda x, y: _cmp_record(x, y, (${pairs}${u.fields.size === 1 ? ',' : ''})))`;
  }
  if (u.kind === 'option') {
    const elemCmp = pyCompareFnExprForType(u.elem, ctx, depth + 1);
    return needsBoxedOption(u.elem)
      ? `(lambda x, y: _cmp_boxed_option(x, y, ${elemCmp}))`
      : `(lambda x, y: _cmp_plain_option(x, y, ${elemCmp}))`;
  }
  if (u.kind === 'result') {
    const okCmp = pyCompareFnExprForType(u.ok, ctx, depth + 1);
    const errCmp = pyCompareFnExprForType(u.err, ctx, depth + 1);
    return `(lambda x, y: _cmp_result(x, y, ${okCmp}, ${errCmp}))`;
  }
  if (u.kind === 'list' || u.kind === 'set') {
    return `(lambda x, y: _cmp_seq(x, y, ${pyCompareFnExprForType(u.elem, ctx, depth + 1)}))`;
  }
  if (u.kind === 'map') {
    const kCmp = pyCompareFnExprForType(u.key, ctx, depth + 1);
    const vCmp = pyCompareFnExprForType(u.value, ctx, depth + 1);
    return `(lambda x, y: _cmp_map(x, y, ${kCmp}, ${vCmp}))`;
  }
  return 'canon_compare';
}

/** Collects local `atom` and `entity` handle declarations in declaration order. */
export function collectLocalHandlesPy(ctx: PyCompileContext): {
  readonly localAtoms: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'atom' }> })[];
  readonly localEntities: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'entity' }> })[];
} {
  const { localAtoms, localEntities } = collectAreaHandleDecls(ctx.area);
  const pyNameFor = (area: string, name: string) => ctx.pyNameByKey.get(pyTypeKey(area, name)) ?? pyIdent(name);
  return {
    localAtoms: localAtoms.map(a => ({ name: a.name, bound: a.bound, sem: a.sem, pyName: pyNameFor(a.area, a.name) })),
    localEntities: localEntities.map(e => ({ name: e.name, bound: e.bound, sem: e.sem, pyName: pyNameFor(e.area, e.name) })),
  };
}
