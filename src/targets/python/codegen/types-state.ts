import { extractLinearIntBounds } from '../../../core/ir/canonical.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import { lowerExpr } from '../../../core/ir/lower-expr.ts';
import type { IrExpr, IrStateField } from '../../../core/ir/types.ts';
import { getAreaAssumes, type IrAssumeEntry } from '../../../core/runtime/assumes.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import {
  clonePyCtx,
  collectLocalHandlesPy,
  pyFieldForType,
  pyIdent,
  pyTypeKey,
  resolveTypeNamePy,
  type PyCompileContext,
  type PyLocalHandleInfo,
} from './context.ts';
import { topoSortPydanticTypes } from './pydantic-types.ts';
import { compilePyAtomDefaultField, compilePyRefinementExpr, getTransitiveDepsInOrder, pyTuple } from './types-state-pred.ts';

function resolveCompareExpr(t: SemType, ctx: PyCompileContext): string {
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'lattice')
    return `(lambda a, b: ORDINAL_${ctx.pyNameByKey.get(pyTypeKey(u.area, u.name)) ?? pyIdent(u.name)}[a] - ORDINAL_${ctx.pyNameByKey.get(pyTypeKey(u.area, u.name)) ?? pyIdent(u.name)}[b])`;
  if (u.kind === 'subset') {
    const pName = ctx.pyNameByKey.get(pyTypeKey(u.parentEnum.area, u.parentEnum.name)) ?? pyIdent(u.parentEnum.name);
    return `(lambda a, b: ORDINAL_${pName}[a] - ORDINAL_${pName}[b])`;
  }
  if (u.kind === 'union') return `_cmp_union_${ctx.pyNameByKey.get(pyTypeKey(u.area, u.name)) ?? pyIdent(u.name)}`;
  if (u.kind === 'string' || u.kind === 'opaque') return 'compare_code_points';
  if (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration') return 'compare_int';
  if (u.kind === 'decimal') return '(lambda a, b: -1 if a < b else (1 if a > b else 0))';
  if (u.kind === 'interval') return 'canon_compare';
  if (u.kind === 'atom' || u.kind === 'entity') return 'compare_handles';
  return 'canon_compare';
}

export { compilePyRefinementExpr };

function emitPyTypeDeclarations(
  lines: string[],
  orderedTypes: readonly OrderedTypeEntry[],
  baseCtx: PyCompileContext,
  compileExpr: (expr: IrExpr, ctx: PyCompileContext) => string,
): void {
  for (const td of topoSortPydanticTypes(orderedTypes)) {
    const ownerEntry = (baseCtx.program.areas.get(td.areaName) ?? baseCtx.area).types.get(td.origName);
    if (ownerEntry?.decl.kind === 'ViewDecl') continue;
    const pyName = baseCtx.pyNameByKey.get(td.key) ?? pyIdent(td.tsName);
    const u = unwrapType(td.semType);
    if (td.isAlias && td.aliasWhere !== undefined && td.semType.kind === 'refined_alias') {
      lines.push(`${pyName}: TypeAlias = ${resolveTypeNamePy(td.semType.base, baseCtx)}`);
      const ownerArea = baseCtx.program.areas.get(td.areaName) ?? baseCtx.area;
      const whereIr = lowerExpr(
        td.aliasWhere,
        { area: ownerArea, program: baseCtx.program, vars: new Map(), selfType: td.semType.base },
        { kind: 'bool' },
      );
      const pred = compileExpr(
        whereIr,
        clonePyCtx(baseCtx, { area: ownerArea, vars: new Map([['self', 'v_self']]), selfType: td.semType.base }),
      );
      lines.push(`def wf_${pyName}(v_self: Any) -> bool: return ${pred}`);
    } else if (td.isAlias) {
      lines.push(`${pyName}: TypeAlias = ${resolveTypeNamePy(td.semType, baseCtx)}`);
    } else if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.intValues !== undefined) {
      const intVals = u.members.map(m => u.intValues!.get(m)!);
      const tup = pyTuple(intVals.map(String));
      if (u.kind === 'enum') {
        lines.push(`class ${pyName}(enum.IntEnum):`);
        if (u.members.length === 0) lines.push('    pass');
        else for (const m of u.members) lines.push(`    ${pyIdent(m)} = ${u.intValues.get(m)!}`);
      } else {
        lines.push(`${pyName}: TypeAlias = Literal[${intVals.join(', ')}]`);
      }
      lines.push(`MEMBERS_${pyName}: tuple[int, ...] = ${tup}`);
      lines.push(`ORDINAL_${pyName}: dict[int, int] = {${intVals.map(v => `${v}: ${v}`).join(', ')}}`);
      lines.push(`def is_${pyName}(v: Any) -> bool: return not isinstance(v, bool) and isinstance(v, int) and v in MEMBERS_${pyName}`);
    } else if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
      const mems = u.members.map(m => JSON.stringify(m));
      lines.push(`${pyName}: TypeAlias = Literal[${mems.join(', ')}]`);
      lines.push(`MEMBERS_${pyName}: tuple[str, ...] = ${pyTuple(mems)}`);
      lines.push(`ORDINAL_${pyName}: dict[str, int] = {${u.members.map((m, i) => `${JSON.stringify(m)}: ${i}`).join(', ')}}`);
      lines.push(`def is_${pyName}(v: Any) -> bool: return isinstance(v, str) and v in MEMBERS_${pyName}`);
      if (u.kind === 'lattice') {
        lines.push(`BOTTOM_${pyName}: ${pyName} = MEMBERS_${pyName}[${u.bottomOrdinal ?? 0}]`);
        lines.push(`TOP_${pyName}: ${pyName} = MEMBERS_${pyName}[${u.topOrdinal ?? u.members.length - 1}]`);
        if (u.leqMatrix !== undefined)
          lines.push(
            `LATTICE_LEQ_${pyName}: tuple[tuple[bool, ...], ...] = ${pyTuple(u.leqMatrix.map(r => pyTuple(r.map(b => (b ? 'True' : 'False')))))}`,
          );
        if (u.joinMatrix !== undefined)
          lines.push(`LATTICE_JOIN_${pyName}: tuple[tuple[int, ...], ...] = ${pyTuple(u.joinMatrix.map(r => pyTuple(r.map(String))))}`);
        if (u.meetMatrix !== undefined)
          lines.push(`LATTICE_MEET_${pyName}: tuple[tuple[int, ...], ...] = ${pyTuple(u.meetMatrix.map(r => pyTuple(r.map(String))))}`);
      }
    } else if (u.kind === 'opaque') {
      lines.push(`${pyName}: TypeAlias = str`);
    } else if (u.kind === 'atom' || u.kind === 'entity') {
      lines.push(`${pyName}: TypeAlias = EntityHandle\n@dataclass(frozen=True)\nclass ${pyName}_Fields:`);
      const visibleFields = [...u.fields.entries()].filter(
        ([, fv]) => !(baseCtx.stripGhost === true && u.kind === 'entity' && (fv as { readonly isGhost?: boolean }).isGhost === true),
      );
      if (visibleFields.length === 0) lines.push('    pass');
      else
        for (const [fn, fv] of visibleFields)
          lines.push(
            `    ${pyFieldForType(fn, u)}: ${resolveTypeNamePy(u.kind === 'entity' ? (fv as { readonly type: SemType }).type : (fv as SemType), baseCtx)}`,
          );
    } else if (u.kind === 'record') {
      lines.push(`@dataclass(frozen=True, slots=True)\nclass ${pyName}:`);
      if (u.fields.size === 0 && u.where === undefined) lines.push('    pass');
      else {
        for (const [fn, ft] of u.fields) lines.push(`    ${pyFieldForType(fn, u)}: ${resolveTypeNamePy(ft, baseCtx)}`);
        if (u.where !== undefined) {
          const ownerArea = baseCtx.program.areas.get(td.areaName) ?? baseCtx.area;
          const whereIr = lowerExpr(u.where, { area: ownerArea, program: baseCtx.program, vars: new Map(), selfType: u }, { kind: 'bool' });
          const pred = compileExpr(whereIr, clonePyCtx(baseCtx, { area: ownerArea, vars: new Map([['self', 'self']]), selfType: u }));
          lines.push(
            '    def __post_init__(self) -> None:',
            `        if not (${pred}): raise SpecRefinementError(${JSON.stringify(`Record invariant failed for ${td.origName}`)})`,
          );
        }
      }
    } else if (u.kind === 'union') {
      let ord = 0;
      lines.push(`ORDINAL_${pyName}: dict[str, int] = {${[...u.variants.keys()].map(vn => `${JSON.stringify(vn)}: ${ord++}`).join(', ')}}`);
      lines.push(`${pyName}: TypeAlias = CanonVariant\ndef _cmp_union_${pyName}(x: Any, y: Any) -> int:`);
      lines.push(`    ox, oy = ORDINAL_${pyName}[x.kind], ORDINAL_${pyName}[y.kind]\n    if ox != oy: return -1 if ox < oy else 1`);
      for (const [vn, argTs] of u.variants) {
        if (argTs.length === 0) continue;
        lines.push(`    if x.kind == ${JSON.stringify(vn)}:`);
        for (let i = 0; i < argTs.length; i++) {
          lines.push(`        c = ${resolveCompareExpr(argTs[i]!, baseCtx)}(x.args[${i}], y.args[${i}])\n        if c != 0: return c`);
        }
        lines.push('        return 0');
      }
      lines.push('    return 0');
    }
  }
  if (orderedTypes.length > 0) lines.push('');
}

function emitAreaAtomAndStateInit(
  lines: string[],
  prefix: string,
  localAtoms: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'atom' }> })[],
  localEntities: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'entity' }> })[],
  stateFields: readonly IrStateField[],
  ctx: PyCompileContext,
  importedExpr: string,
  compileExpr: (expr: IrExpr, ctx: PyCompileContext) => string,
): void {
  lines.push(
    `    ${prefix}atoms: dict[str, tuple[EntityHandle, ...]] = {}\n    ${prefix}atom_fields: dict[str, dict[EntityHandle, Any]] = {}`,
  );
  lines.push(
    `    ${prefix}entities: dict[str, dict[EntityHandle, Any]] = {${localEntities.map(e => `${JSON.stringify(e.name)}: {}`).join(', ')}}`,
  );
  lines.push(
    `    ${prefix}next_id: dict[str, int] = {${localEntities.map(e => `${JSON.stringify(e.name)}: 1`).join(', ')}}\n    ${prefix}bounds: dict[str, int] = {}`,
  );
  for (const a of localAtoms) {
    const k = JSON.stringify(a.name);
    lines.push(`    _raw_a = atom_init.get(${k}) if isinstance(atom_init, dict) else None`);
    lines.push(
      `    if isinstance(_raw_a, (list, tuple)): ${prefix}atoms[${k}] = tuple(_raw_a); ${prefix}bounds[${k}] = len(${prefix}atoms[${k}])`,
    );
    lines.push(
      `    else: _b = max(1, _raw_a) if isinstance(_raw_a, int) and not isinstance(_raw_a, bool) else ${a.bound}; ${prefix}atoms[${k}] = tuple(f'${a.name}#{_i}' for _i in range(_b)); ${prefix}bounds[${k}] = _b`,
    );
  }
  for (const e of localEntities) {
    const k = JSON.stringify(e.name);
    lines.push(`    _raw_e = atom_init.get(${k}) if isinstance(atom_init, dict) else None`);
    lines.push(`    ${prefix}bounds[${k}] = max(1, _raw_e) if isinstance(_raw_e, int) and not isinstance(_raw_e, bool) else ${e.bound}`);
  }
  for (const a of localAtoms) {
    const k = JSON.stringify(a.name);
    const fields = [...a.sem.fields.entries()].map(
      ([fn, ft]) => `${pyFieldForType(fn, a.sem)}=${compilePyAtomDefaultField(ft, ctx, '_i', `${prefix}atoms`)}`,
    );
    lines.push(
      `    ${prefix}atom_fields[${k}] = {_h: ${a.pyName}_Fields(${fields.join(', ')}) for _i, _h in enumerate(${prefix}atoms[${k}])}`,
    );
  }
  lines.push(
    `    ${prefix}ctx_init = EvalCtx(state=AreaOracleState(atoms=${prefix}atoms, atom_fields=${prefix}atom_fields, entities=${prefix}entities, next_id=${prefix}next_id, state={}, imported=${importedExpr}, bounds=${prefix}bounds))`,
  );
  lines.push(`    ${prefix}state_init: dict[str, Any] = {}`);
  const initCtx = clonePyCtx(ctx, { ctxVar: `${prefix}ctx_init` });
  for (const sf of stateFields) {
    lines.push(`    ${prefix}state_init[${JSON.stringify(sf.name)}] = ${compileExpr(sf.init, initCtx)}`);
    if (sf.needsRefinement) {
      const rf = compilePyRefinementExpr(`${prefix}state_init[${JSON.stringify(sf.name)}]`, sf.type, `state.${sf.name}`, ctx);
      if (rf !== null) lines.push(`    ${rf}`);
    }
  }
}

function emitStateDataclass(lines: string[], clsName: string, importedType: string): void {
  lines.push(
    `@dataclass(frozen=True)\nclass ${clsName}:\n    atoms: dict[str, tuple[EntityHandle, ...]]\n    atom_fields: dict[str, dict[EntityHandle, Any]]\n    entities: dict[str, dict[EntityHandle, Any]]\n    next_id: dict[str, int]\n    state: dict[str, Any]\n    imported: ${importedType} = None\n    bounds: dict[str, int] = field(default_factory=dict)\n`,
  );
}

const PY_STATE_HELPERS = `@dataclass(frozen=True)
class EvalCtx:
    state: Any
    mem: tuple[bool, ...] = ()
    tentative: dict[str, dict[str, Any]] | None = None
    tentative_area: str | None = None

def read_entity_field(ctx: EvalCtx, kind: str, handle: EntityHandle) -> Any:
    if ctx.tentative is not None:
        tent = ctx.tentative.get(kind)
        if tent is not None and handle in tent: return tent[handle]
    pool = ctx.state.entities.get(kind)
    if pool is None or handle not in pool: raise SpecDanglingReferenceError(f'Entity {handle} is not live')
    return pool[handle]

def read_imported_entity_field(ctx: EvalCtx, area_name: str, kind: str, handle: EntityHandle) -> Any:
    if ctx.tentative_area == area_name and ctx.tentative is not None:
        tent = ctx.tentative.get(kind)
        if tent is not None and handle in tent: return tent[handle]
    imp_root = ctx.state.imported
    imp_area = imp_root[area_name] if isinstance(imp_root, dict) else getattr(imp_root, area_name)
    pool = imp_area.entities.get(kind)
    if pool is None or handle not in pool: raise SpecDanglingReferenceError(f'Imported entity {area_name}::{handle} is not live')
    return pool[handle]

def states_equal(s1: AreaOracleState, s2: AreaOracleState) -> bool:
    if not canon_eq(s1.state, s2.state) or s1.entities.keys() != s2.entities.keys(): return False
    for k in s1.entities:
        p1, p2 = s1.entities[k], s2.entities[k]
        if p1.keys() != p2.keys() or any(not canon_eq(p1[h], p2[h]) for h in p1): return False
    return True
`;

function compilePyAtomCandidates(t: SemType, ctx: PyCompileContext, idxExpr: string, atomsDict: string): string {
  if (t.kind === 'refined' && t.base === 'int') {
    const vals = [t.min, t.min + 1, 0n, 1n, 2n, -1n, 3n, 10n].filter(v => v >= t.min && v <= t.max);
    return `(${vals.map(String).join(', ')},)`;
  }
  if (t.kind === 'refined_alias') {
    const bk = unwrapType(t.base).kind;
    if (bk === 'int' || bk === 'timestamp' || bk === 'duration') {
      const { min, max } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
      if (min <= max)
        return `(${[min, min + 1n, 0n, 1n, 2n, -1n]
          .filter(v => v >= min && v <= max)
          .map(String)
          .join(', ')},)`;
    }
    return compilePyAtomCandidates(t.base, ctx, idxExpr, atomsDict);
  }
  const u = unwrapType(t);
  if (u.kind === 'bool') return '(False, True)';
  if (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration') return '(0, 1, 2, -1, 3, 10)';
  if (u.kind === 'string') return '("", "a", "b", "x")';
  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    const pyName = ctx.pyNameByKey.get(pyTypeKey(u.area, u.name)) ?? pyIdent(u.name);
    return `tuple(MEMBERS_${pyName})`;
  }
  return `(${compilePyAtomDefaultField(t, ctx, idxExpr, atomsDict)},)`;
}

/** Emits Python type declarations, imported state dataclasses, `AreaOracleState`, `EvalCtx`, and `create_initial_state`. */
export function emitPyTypesAndState(
  lines: string[],
  orderedTypes: readonly OrderedTypeEntry[],
  localAtoms: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'atom' }> })[],
  localEntities: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'entity' }> })[],
  stateFields: readonly IrStateField[],
  assumes: readonly IrAssumeEntry[],
  baseCtx: PyCompileContext,
  compileExpr: (expr: IrExpr, ctx: PyCompileContext) => string,
): void {
  emitPyTypeDeclarations(lines, orderedTypes, baseCtx, compileExpr);
  const deps = getTransitiveDepsInOrder(baseCtx);
  for (const dep of deps) emitStateDataclass(lines, `Imported_${dep.areaName.replace(/[^A-Za-z0-9_]/g, '_')}`, 'Any');
  lines.push('@dataclass(frozen=True)\nclass ImportedStates:');
  if (deps.length === 0) lines.push('    pass\n');
  else lines.push(...deps.map(d => `    ${d.areaName}: Imported_${d.areaName.replace(/[^A-Za-z0-9_]/g, '_')}`), '');
  emitStateDataclass(lines, 'AreaOracleState', 'ImportedStates | None');
  lines.push(PY_STATE_HELPERS);
  lines.push('def create_imported_states(atom_init: dict[str, Any] | None = None) -> ImportedStates:');
  if (deps.length === 0) {
    lines.push('    return ImportedStates()\n');
  } else {
    for (const dep of deps) {
      const px = dep.areaName.replace(/[^A-Za-z0-9_]/g, '_');
      const depCtx = clonePyCtx(baseCtx, { area: dep });
      const { localAtoms: dAtoms, localEntities: dEntities } = collectLocalHandlesPy(depCtx);
      const depIr = getOrLowerArea(dep, baseCtx.program);
      const subDeps = deps.filter(d => dep.transitiveReadsAreas.has(d.areaName));
      const subImpExpr =
        subDeps.length > 0
          ? `canon_record_make({${subDeps.map(sd => `${JSON.stringify(sd.areaName)}: _imp_${sd.areaName.replace(/[^A-Za-z0-9_]/g, '_')}`).join(', ')}})`
          : 'None';
      lines.push(`    _sub_imp_${px} = ${subImpExpr}`);
      emitAreaAtomAndStateInit(lines, `_${px}_`, dAtoms, dEntities, depIr.stateFields, depCtx, `_sub_imp_${px}`, compileExpr);
      lines.push(
        `    _imp_${px} = Imported_${px}(atoms=_${px}_atoms, atom_fields=_${px}_atom_fields, entities=_${px}_entities, next_id=_${px}_next_id, state=_${px}_state_init, imported=_sub_imp_${px}, bounds=_${px}_bounds)`,
      );
      const depAssumes = getAreaAssumes(depIr, dep, baseCtx.program);
      if (depAssumes.length > 0) {
        lines.push(`    _assume_ctx_${px} = EvalCtx(state=_imp_${px})`);
        const aCtx = clonePyCtx(depCtx, { ctxVar: `_assume_ctx_${px}` });
        for (const a of depAssumes)
          lines.push(`    check_refinement(True, bool(${compileExpr(a.expr, aCtx)}), ${JSON.stringify(`Assume "${a.name}" failed`)})`);
      }
    }
    lines.push(
      `    return ImportedStates(${deps.map(d => `${d.areaName}=_imp_${d.areaName.replace(/[^A-Za-z0-9_]/g, '_')}`).join(', ')})\n`,
    );
  }
  lines.push(
    'def create_initial_state(atom_init: dict[str, Any] | None = None, imported: ImportedStates | None = None) -> AreaOracleState:',
  );
  lines.push(
    `    _imported = ${deps.length > 0 ? '(imported if imported is not None else create_imported_states(atom_init))' : 'imported'}`,
  );
  emitAreaAtomAndStateInit(lines, '_', localAtoms, localEntities, stateFields, baseCtx, '_imported', compileExpr);
  lines.push(
    '    _init_state = AreaOracleState(atoms=_atoms, atom_fields=_atom_fields, entities=_entities, next_id=_next_id, state=_state_init, imported=_imported, bounds=_bounds)',
  );
  if (assumes.length > 0) {
    lines.push('    _assume_ctx = EvalCtx(state=_init_state)');
    const assumeCtx = clonePyCtx(baseCtx, { ctxVar: '_assume_ctx' });
    const checkLines = assumes.map(
      a => `        check_refinement(True, bool(${compileExpr(a.expr, assumeCtx)}), ${JSON.stringify(`Assume "${a.name}" failed`)})`,
    );
    const solvableAtoms = localAtoms.filter(a => a.sem.fields.size > 0);
    if (solvableAtoms.length === 0) {
      for (const cl of checkLines) lines.push(cl.slice(4));
    } else {
      const specsExpr = solvableAtoms
        .map(
          a =>
            `(${JSON.stringify(a.name)}, ${a.pyName}_Fields, (${[...a.sem.fields.entries()].map(([fn, ft]) => `(${JSON.stringify(pyFieldForType(fn, a.sem))}, ${compilePyAtomCandidates(ft, baseCtx, '_i', '_atoms')})`).join(', ')},))`,
        )
        .join(', ');
      lines.push(
        '    def _check_all_assumes(_st: AreaOracleState) -> None:',
        '        _assume_ctx = EvalCtx(state=_st)',
        ...checkLines,
        '    try:\n        _check_all_assumes(_init_state)\n        return _init_state',
        `    except SpecRefinementError as _first_err:\n        _atom_cands = (${specsExpr},)\n        for _att in range(128):\n            _af = dict(_atom_fields); _s = _att`,
        '            for _aname, _cls, _fcs in _atom_cands:\n                _rows = {}\n                for _h in _atoms[_aname]:',
        '                    _kw = {}\n                    for _fn, _cs in _fcs: _kw[_fn] = _cs[_s % len(_cs)]; _s //= max(1, len(_cs))\n                    _rows[_h] = _cls(**_kw)\n                _af[_aname] = _rows',
        '            _cand = AreaOracleState(atoms=_atoms, atom_fields=_af, entities=_entities, next_id=_next_id, state=_state_init, imported=_imported, bounds=_bounds)\n            try: _check_all_assumes(_cand); return _cand\n            except SpecRefinementError: pass\n        raise _first_err',
      );
    }
  }
  lines.push('    return _init_state\n');
}
