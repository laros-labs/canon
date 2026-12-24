/**
 * General Python 3.12+ adapter factory codegen (`<area>_adapter_canon.py`).
 * Works for ANY Canon area — keyed or unkeyed, stateless or stateful, with or without ghost fields.
 * Aligned with Canon's driver-passing Python SpecAdapter protocol (`_AdapterProxy` / `_exec_verified_step`).
 * Zero external Python dependencies (stdlib only: copy, dataclasses, json, typing).
 */

import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import type { IrAction, IrQuery } from '../../../core/ir/types.ts';
import { pySafeIdent, pySafeStem, toPascal } from './store-types.ts';

export const DEFAULT_PY_ADAPTER_FILE_SUFFIX = '_adapter_canon.py';

export interface PyAdapterCodegenOptions {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
}

interface PyAdapterEntityPlan {
  readonly name: string;
  readonly keyField?: string;
  readonly ghostFields: readonly string[];
  readonly physicalFields: readonly string[];
}

interface PyAdapterAreaPlan {
  readonly area: AreaEnv;
  readonly stem: string;
  readonly pascalArea: string;
  readonly entities: readonly PyAdapterEntityPlan[];
  readonly ghostStateFields: readonly string[];
  readonly physicalStateFields: readonly string[];
  readonly hasAnyGhost: boolean;
  readonly actions: readonly IrAction[];
  readonly queries: readonly IrQuery[];
  readonly fallibleActions: readonly string[];
  readonly fallibleQueries: readonly string[];
  readonly fileName: string;
}

function collectPubNames(area: AreaEnv): ReadonlySet<string> {
  const pub = new Set<string>();
  for (const entry of area.callables.values()) {
    if ((entry.kind === 'action' || entry.kind === 'query') && entry.decl.isPub === true) {
      pub.add(entry.name);
    }
  }
  return pub;
}

function collectEntityPlans(area: AreaEnv): readonly PyAdapterEntityPlan[] {
  const out: PyAdapterEntityPlan[] = [];
  for (const entry of area.types.values()) {
    if (entry.semType.kind !== 'entity') continue;
    const ent = entry.semType;
    const ghostFields: string[] = [];
    const physicalFields: string[] = [];
    for (const [fname, f] of ent.fields) {
      if (f.isGhost === true) ghostFields.push(fname);
      else physicalFields.push(fname);
    }
    out.push({
      name: ent.name,
      ...(ent.keyField !== undefined ? { keyField: ent.keyField } : {}),
      ghostFields,
      physicalFields,
    });
  }
  return out;
}

function buildAreaPlan(
  area: AreaEnv,
  program: ProgramEnv,
  pubOnly: boolean,
  fileSuffix: string,
): PyAdapterAreaPlan {
  const irArea = getOrLowerArea(area, program);
  const pubNames = pubOnly ? collectPubNames(area) : null;
  const actions = irArea.actions.filter(a => pubNames === null || pubNames.has(a.name));
  const queries = irArea.queries.filter(q => pubNames === null || pubNames.has(q.name));
  const fallibleActions = actions.filter(a => a.errorType.kind !== 'never').map(a => a.name);
  const fallibleQueries = queries.filter(q => q.errorType.kind !== 'never').map(q => q.name);
  const entities = collectEntityPlans(area);
  const ghostStateFields: string[] = [];
  const physicalStateFields: string[] = [];
  for (const sf of irArea.stateFields) {
    if (sf.isGhost === true) ghostStateFields.push(sf.name);
    else physicalStateFields.push(sf.name);
  }
  const hasAnyGhost = ghostStateFields.length > 0 || entities.some(e => e.ghostFields.length > 0);
  const stem = pySafeStem(area.areaName);
  const pascalArea = toPascal(area.areaName);
  const fileName = `${stem}${fileSuffix}`;
  return {
    area,
    stem,
    pascalArea,
    entities,
    ghostStateFields,
    physicalStateFields,
    hasAnyGhost,
    actions,
    queries,
    fallibleActions,
    fallibleQueries,
    fileName,
  };
}

function emitPyDictLiteral(entries: readonly (readonly [string, string])[]): string {
  if (entries.length === 0) return '{}';
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}: ${v}`).join(', ')}}`;
}

function emitPyListLiteral(items: readonly string[]): string {
  return `[${items.map(s => JSON.stringify(s)).join(', ')}]`;
}

function emitPyFrozenSetLiteral(items: readonly string[]): string {
  if (items.length === 0) return 'frozenset()';
  return `frozenset({${items.map(s => JSON.stringify(s)).join(', ')}})`;
}

/** Renders the Python 3.12+ stdlib-only general adapter module for a single area. */
function renderPythonAdapterModule(plan: PyAdapterAreaPlan): string {
  const clsCaps = `${plan.pascalArea}AdapterCapabilities`;
  const clsHooks = `${plan.pascalArea}AdapterHooks`;
  const clsAdapter = `${plan.pascalArea}SpecAdapter`;
  const factoryFn = `create_${plan.stem}_spec_adapter`;

  const actionNames = plan.actions.map(a => a.name);
  const queryNames = plan.queries.map(q => q.name);
  const entityGhostMap = emitPyDictLiteral(
    plan.entities
      .filter(e => e.ghostFields.length > 0)
      .map(e => [e.name, emitPyListLiteral(e.ghostFields)] as const),
  );
  const stateGhostList = emitPyListLiteral(plan.ghostStateFields);

  const lines: string[] = [
    `# Generated by Canon py-adapter emitter — do not edit.`,
    `# Area: ${plan.area.areaName} (has_ghost=${plan.hasAnyGhost ? 'True' : 'False'})`,
    'from __future__ import annotations',
    '',
    'import copy',
    'from dataclasses import dataclass, fields as _dc_fields, is_dataclass',
    'import json',
    'from typing import Any, Callable',
    '',
    '',
    `${pySafeIdent('ACTION_NAMES').toUpperCase()}: tuple[str, ...] = (${actionNames.map(n => `${JSON.stringify(n)},`).join(' ')})`,
    `${pySafeIdent('QUERY_NAMES').toUpperCase()}: tuple[str, ...] = (${queryNames.map(n => `${JSON.stringify(n)},`).join(' ')})`,
    `FALLIBLE_ACTIONS: frozenset[str] = ${emitPyFrozenSetLiteral(plan.fallibleActions)}`,
    `FALLIBLE_QUERIES: frozenset[str] = ${emitPyFrozenSetLiteral(plan.fallibleQueries)}`,
    `HAS_GHOST_FIELDS: bool = ${plan.hasAnyGhost ? 'True' : 'False'}`,
    '',
    '',
    'def _validate_fallible_result(raw: Any) -> dict[str, Any]:',
    '    if not isinstance(raw, dict) or not isinstance(raw.get("ok"), bool) or "value" not in raw:',
    '        raise ValueError("Fallible CanonResult must be a dict with boolean \'ok\' and \'value\'.")',
    '    return {"ok": raw["ok"], "value": copy.deepcopy(raw["value"])}',
    '',
    '',
    'def _to_plain_dict(obj: Any) -> dict[str, Any]:',
    '    if obj is None:',
    '        return {}',
    '    if isinstance(obj, dict):',
    '        return copy.deepcopy(obj)',
    '    if is_dataclass(obj) and not isinstance(obj, type):',
    '        return {f.name: copy.deepcopy(getattr(obj, f.name)) for f in _dc_fields(obj)}',
    '    raise ValueError(f"Expected dict or dataclass for projected state, got {type(obj).__name__}.")',
    '',
    '',
    'def _canonical_json(val: Any) -> str:',
    '    return json.dumps(val, sort_keys=True, default=repr, separators=(",", ":"))',
    '',
    '',
    'class _LocalHandleTable:',
    '    """Minimal bidirectional EntityHandle <-> real_id table for standalone replay."""',
    '',
    '    def __init__(self) -> None:',
    '        self._s2r: dict[str, Any] = {}',
    '        self._r2s: dict[tuple[str, Any], str] = {}',
    '        self._cursors: dict[str, int] = {}',
    '',
    '    def bind(self, handle: str, real_id: Any) -> None:',
    '        kind = handle.split("#", 1)[0]',
    '        self._s2r[handle] = real_id',
    '        self._r2s[(kind, real_id)] = handle',
    '',
    '    def to_real(self, handle: str) -> Any:',
    '        return self._s2r.get(handle, handle)',
    '',
    '    toReal = to_real',
    '',
    '    def to_spec(self, kind: str, real_id: Any) -> str | None:',
    '        return self._r2s.get((kind, real_id))',
    '',
    '    toSpec = to_spec',
    '',
    '    def created(self, kind: str, real_id: Any) -> str:',
    '        idx = self._cursors.get(kind, 1)',
    '        self._cursors[kind] = idx + 1',
    '        h = f"{kind}#{idx}"',
    '        self.bind(h, real_id)',
    '        return h',
    '',
    '    def chose(self, _name: str, val: Any = None) -> Any:',
    '        return val',
    '',
    '',
    'def _bind_atoms(atoms: Any, handles: Any) -> None:',
    '    if atoms is None or handles is None:',
    '        return',
    '    bind_fn = getattr(handles, "bind", None)',
    '    to_real_fn = getattr(handles, "to_real", None) or getattr(handles, "toReal", None)',
    '    to_spec_fn = getattr(handles, "to_spec", None) or getattr(handles, "toSpec", None)',
    '    if not callable(bind_fn):',
    '        return',
    '    raw = _to_plain_dict(atoms) if not isinstance(atoms, dict) else atoms',
    '    for lst in raw.values():',
    '        if not isinstance(lst, (list, tuple)):',
    '            continue',
    '        for h in lst:',
    '            if isinstance(h, str):',
    '                kind = h.split("#", 1)[0]',
    '                already_bound = False',
    '                if callable(to_real_fn):',
    '                    try:',
    '                        real = to_real_fn(h)',
    '                        if real is not None and (not callable(to_spec_fn) or to_spec_fn(kind, real) == h):',
    '                            already_bound = True',
    '                    except Exception:',
    '                        already_bound = False',
    '                elif callable(to_spec_fn) and to_spec_fn(kind, h) is not None:',
    '                    already_bound = True',
    '                if not already_bound:',
    '                    bind_fn(h, h)',
    '',
    '',
    '@dataclass(frozen=True, slots=True)',
    `class ${clsCaps}:`,
    '    hydrate: bool = False',
    '    query: bool = False',
    '    concurrency: bool = False',
    '',
    '',
    '@dataclass(frozen=True, slots=True)',
    `class ${clsHooks}:`,
    '    name: str',
    '    init: Callable[..., Any]',
    '    actions: dict[str, Callable[..., Any]]',
    '    project: Callable[..., Any]',
  ];

  if (plan.hasAnyGhost) {
    lines.push('    ghost_witnesses: Callable[..., Any]');
  }

  lines.push(
    '    hydrate: Callable[..., Any] | None = None',
    '    queries: dict[str, Callable[..., Any]] | None = None',
    '    teardown: Callable[[Any], Any] | None = None',
    `    capabilities: ${clsCaps} | None = None`,
    '',
    '    def __post_init__(self) -> None:',
    '        if not callable(self.init):',
    `            raise ValueError("${clsHooks}.init must be callable.")`,
    '        if not callable(self.project):',
    `            raise ValueError("${clsHooks}.project must be callable.")`,
  );

  if (plan.hasAnyGhost) {
    lines.push(
      '        if self.ghost_witnesses is None or not callable(self.ghost_witnesses):',
      `            raise ValueError("${clsHooks}.ghost_witnesses is required because area '${plan.area.areaName}' declares ghost fields.")`,
    );
  }

  lines.push(
    '',
    '',
    `class ${clsAdapter}:`,
    `    """Driver-passing Canon SpecAdapter wrapper for area '${plan.area.areaName}'."""`,
    '',
  );

  if (plan.hasAnyGhost) {
    lines.push(
      `    _GHOST_ENTITY_FIELDS: dict[str, list[str]] = ${entityGhostMap}`,
      `    _GHOST_STATE_FIELDS: list[str] = ${stateGhostList}`,
      '',
    );
  }

  lines.push(
    `    def __init__(self, hooks: ${clsHooks}) -> None:`,
    '        self._hooks = hooks',
    '        self.name: str = hooks.name',
    '        if hooks.capabilities is not None:',
    '            self.capabilities = hooks.capabilities',
    '        else:',
    `            self.capabilities = ${clsCaps}(`,
    '                hydrate=hooks.hydrate is not None,',
    '                query=bool(hooks.queries),',
    '                concurrency=False,',
    '            )',
    '        if hooks.hydrate is None:',
    '            self.hydrate = None',
    '        if not hooks.queries:',
    '            self.query = None',
    '        if hooks.teardown is None:',
    '            self.teardown = None',
    '',
    '    def init(',
    '        self,',
    '        atoms: Any = None,',
    '        handles: Any = None,',
    '        imported: Any = None,',
    '        world_seed: Any = None,',
    '    ) -> Any:',
    '        del imported',
    '        driver = self._hooks.init(world_seed=world_seed, atoms=atoms, handles=handles)',
    '        _bind_atoms(atoms, handles)',
    '        return driver',
    '',
    '    def hydrate(self, state: Any, handles: Any = None) -> Any:',
    '        if self._hooks.hydrate is None:',
    `            raise NotImplementedError("Adapter '${plan.area.areaName}' does not provide hydrate().")`,
    '        atoms = state.get("atoms") if isinstance(state, dict) else getattr(state, "atoms", None)',
    '        driver = self._hooks.init(world_seed=None, atoms=atoms, handles=handles)',
    '        _bind_atoms(atoms, handles)',
    '        maybe_driver = self._hooks.hydrate(driver, state, handles)',
    '        return driver if maybe_driver is None else maybe_driver',
    '',
    '    def step(self, driver: Any, call: dict[str, Any], handles: Any = None) -> dict[str, Any]:',
    '        action_name = call.get("action")',
    '        if not isinstance(action_name, str) or action_name not in self._hooks.actions:',
    `            raise KeyError(f"Unknown or unimplemented action {action_name!r} for adapter '{plan.area.areaName}'.")`,
    '        args = call.get("args") or {}',
    '        raw = self._hooks.actions[action_name](driver, args, handles)',
    '        result = _validate_fallible_result(raw) if action_name in FALLIBLE_ACTIONS else copy.deepcopy(raw)',
    '        return {"action": action_name, "result": result}',
    '',
    '    apply = step',
    '',
    '    def query(self, driver: Any, call: dict[str, Any], handles: Any = None) -> dict[str, Any]:',
    '        if not self._hooks.queries:',
    `            raise NotImplementedError("Adapter '${plan.area.areaName}' does not provide queries.")`,
    '        query_name = call.get("query")',
    '        if not isinstance(query_name, str) or query_name not in self._hooks.queries:',
    `            raise KeyError(f"Unknown or unimplemented query {query_name!r} for adapter '{plan.area.areaName}'.")`,
    '        args = call.get("args") or {}',
    '        raw = self._hooks.queries[query_name](driver, args, handles)',
    '        result = _validate_fallible_result(raw) if query_name in FALLIBLE_QUERIES else copy.deepcopy(raw)',
    '        return {"query": query_name, "result": result}',
    '',
    '    def project(self, driver: Any, handles: Any = None, audit: Any = None) -> dict[str, Any]:',
    '        if audit is None:',
    '            raw = self._hooks.project(driver, handles)',
    '        else:',
    '            raw = self._hooks.project(driver, handles, audit)',
    '        projected = _to_plain_dict(raw)',
  );

  if (plan.hasAnyGhost) {
    lines.push(
      '        if self._hooks.ghost_witnesses is None or not callable(self._hooks.ghost_witnesses):',
      `            raise ValueError("${clsHooks}.ghost_witnesses is required because area '${plan.area.areaName}' declares ghost fields.")`,
      '        gw_raw = self._hooks.ghost_witnesses(projected)',
      '        gw = _to_plain_dict(gw_raw)',
      '        gw_entities = gw.get("entities") or {}',
      '        gw_state = gw.get("state") or {}',
      '        if self._GHOST_ENTITY_FIELDS:',
      '            proj_entities = projected.setdefault("entities", {})',
      '            for ename, gfields in self._GHOST_ENTITY_FIELDS.items():',
      '                pool = proj_entities.get(ename) or {}',
      '                gw_pool = gw_entities.get(ename) or {}',
      '                for h, row in pool.items():',
      '                    row_dict = _to_plain_dict(row)',
      '                    g_row = gw_pool.get(h)',
      '                    if g_row is None:',
      '                        raise ValueError(f"Missing ghost witness for {ename}[{h!r}].")',
      '                    g_dict = _to_plain_dict(g_row)',
      '                    for gf in gfields:',
      '                        if gf not in g_dict:',
      '                            raise ValueError(f"Missing ghost field {ename}.{gf} for handle {h!r}.")',
      '                        row_dict[gf] = copy.deepcopy(g_dict[gf])',
      '                    pool[h] = row_dict',
      '        if self._GHOST_STATE_FIELDS:',
      '            if "state" in projected and isinstance(projected["state"], dict):',
      '                st_dict = projected["state"]',
      '            else:',
      '                st_dict = projected',
      '            for gf in self._GHOST_STATE_FIELDS:',
      '                if gf not in gw_state:',
      '                    raise ValueError(f"Missing state ghost witness field \'{gf}\'.")',
      '                st_dict[gf] = copy.deepcopy(gw_state[gf])',
    );
  }

  lines.push(
    '        return projected',
    '',
    '    def teardown(self, driver: Any) -> None:',
    '        if self._hooks.teardown is not None:',
    '            self._hooks.teardown(driver)',
    '',
    '',
    `def ${factoryFn}(hooks: ${clsHooks}) -> ${clsAdapter}:`,
    `    return ${clsAdapter}(hooks)`,
    '',
    '',
    'def replay_trace_twice(',
    `    adapter: ${clsAdapter},`,
    '    steps: list[dict[str, Any]] | tuple[dict[str, Any], ...],',
    '    init_seed: Any = None,',
    '    atoms: Any = None,',
    ') -> dict[str, Any]:',
    '    """Runs init -> steps -> project -> teardown twice on fresh worlds and checks identity."""',
    '    def _run_once() -> tuple[list[dict[str, Any]], dict[str, Any]]:',
    '        handles = _LocalHandleTable()',
    '        outcomes: list[dict[str, Any]] = []',
    '        driver = adapter.init(atoms if atoms is not None else {}, handles, None, init_seed)',
    '        try:',
    '            for step in steps:',
    '                if "query" in step:',
    '                    if not callable(adapter.query):',
    '                        raise NotImplementedError("Adapter does not provide query().")',
    '                    outcomes.append(adapter.query(driver, step, handles))',
    '                else:',
    '                    outcomes.append(adapter.step(driver, step, handles))',
    '            proj = adapter.project(driver, handles)',
    '            return copy.deepcopy(outcomes), copy.deepcopy(proj)',
    '        finally:',
    '            if callable(adapter.teardown):',
    '                adapter.teardown(driver)',
    '',
    '    first_outcomes, first_state = _run_once()',
    '    second_outcomes, second_state = _run_once()',
    '    mismatch: str | None = None',
    '    if _canonical_json(first_outcomes) != _canonical_json(second_outcomes):',
    '        mismatch = "outcomes_differ"',
    '    elif _canonical_json(first_state) != _canonical_json(second_state):',
    '        mismatch = "projected_state_differs"',
    '    return {',
    '        "identical": mismatch is None,',
    '        "first_outcomes": first_outcomes,',
    '        "second_outcomes": second_outcomes,',
    '        "first_state": first_state,',
    '        "second_state": second_state,',
    '        "mismatch": mismatch,',
    '    }',
    '',
  );

  return lines.join('\n');
}

function readPyAdapterOptions(options?: Readonly<Record<string, unknown>>): PyAdapterCodegenOptions {
  const byKey = options?.py_adapter;
  if (byKey !== undefined && typeof byKey === 'object' && byKey !== null) {
    return byKey as PyAdapterCodegenOptions;
  }
  const nested = options?.codegen;
  if (nested !== undefined && typeof nested === 'object' && nested !== null) {
    return nested as PyAdapterCodegenOptions;
  }
  return (options ?? {}) as PyAdapterCodegenOptions;
}

function joinDir(dir: string, file: string): string {
  const clean = dir.replace(/\/+$/, '');
  return clean.length > 0 ? `${clean}/${file}` : file;
}

/** Generates `<area>_adapter_canon.py` for every logical area in `program`. */
export function buildPythonAdapterFiles(
  program: ProgramEnv,
  options?: Readonly<Record<string, unknown>>,
): readonly { readonly path: string; readonly content: string }[] {
  const cfg = readPyAdapterOptions(options);
  const pubOnly = cfg.pub_only ?? false;
  const fileSuffix = cfg.file_suffix ?? DEFAULT_PY_ADAPTER_FILE_SUFFIX;
  const fallbackOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
  const defaultDir = cfg.out_dir ?? fallbackOutDir;

  const files: { readonly path: string; readonly content: string }[] = [];
  for (const area of program.areaOrder) {
    const plan = buildAreaPlan(area, program, pubOnly, fileSuffix);
    const dir = cfg.areas?.[area.areaName] ?? defaultDir;
    files.push({
      path: joinDir(dir, plan.fileName),
      content: renderPythonAdapterModule(plan),
    });
  }
  return files;
}
