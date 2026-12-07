import type {
  CreateExpr,
  EffectStmt,
  ExampleDecl,
  Expr,
  FieldInit,
} from './ast.ts';
import type { Diagnostic, Span } from './diagnostics.ts';
import {
  addDiag,
  lookupCallable,
  lookupType,
  resolveNamedTypeRef,
  resolveTypeExpr,
  type AreaEnv,
  type CallableEntry,
  type ProgramEnv,
} from './env.ts';
import {
  canonValueEquals,
  compareCanonValues,
  enumerateFiniteValues,
  EvalAbortError,
  evalPureExpr,
  formatCanonValue,
  makeCanonMap,
  makeCanonSet,
  type CanonValue,
  type StateReaderHooks,
} from './evaluator.ts';
import { formatSemType, unwrapType, type SemType, type StringAlphabet } from './types.ts';

export type RuntimeEntityPool = {
  readonly bound: number;
  nextId: number;
  readonly live: Map<number, Map<string, CanonValue>>;
};

export type RuntimeState = {
  readonly atoms: Map<string, readonly CanonValue[]>;
  readonly atomFields: Map<string, Map<number, ReadonlyMap<string, CanonValue>>>;
  readonly entities: Map<string, RuntimeEntityPool>;
  readonly state: Map<string, CanonValue>;
};

export type RuntimeStepResult =
  | {
      readonly status: 'disabled';
      readonly reason: 'requires' | 'bound';
      readonly detail: string;
    }
  | {
      readonly status: 'refused';
      readonly error: CanonValue;
      readonly nextState: RuntimeState;
      readonly createdQueue: readonly CanonValue[];
    }
  | {
      readonly status: 'ok';
      readonly value: CanonValue;
      readonly nextState: RuntimeState;
      readonly createdQueue: readonly CanonValue[];
    }
  | {
      readonly status: 'error';
      readonly code: 'E407' | 'duplicate_write' | 'eval_error' | 'external_fn';
      readonly message: string;
    };

type TentativeInstance = {
  readonly entityKind: string;
  readonly id: number;
  readonly fields: Map<string, CanonValue>;
  readonly span: Span;
};

function isExternalCallAbort(err: unknown): boolean {
  return err instanceof EvalAbortError && err.message.includes('is not a pure Canon rule/grid');
}

function cloneRuntimeState(s: RuntimeState): RuntimeState {
  const entities = new Map<string, RuntimeEntityPool>();
  for (const [k, pool] of s.entities) {
    const live = new Map<number, Map<string, CanonValue>>();
    for (const [id, fields] of pool.live) {
      live.set(id, new Map(fields));
    }
    entities.set(k, {
      bound: pool.bound,
      nextId: pool.nextId,
      live,
    });
  }
  return {
    atoms: s.atoms,
    atomFields: s.atomFields,
    entities,
    state: new Map(s.state),
  };
}

function matchesStringAlphabet(value: string, alphabet: StringAlphabet): boolean {
  switch (alphabet) {
    case 'utf8':
      return true;
    case 'digits':
      for (const ch of value) {
        if (ch < '0' || ch > '9') return false;
      }
      return true;
    case 'hex':
      for (const ch of value) {
        const isHex =
          (ch >= '0' && ch <= '9') ||
          (ch >= 'a' && ch <= 'f') ||
          (ch >= 'A' && ch <= 'F');
        if (!isHex) return false;
      }
      return true;
    case 'ascii_printable':
      for (const ch of value) {
        const cp = ch.codePointAt(0)!;
        if (cp < 0x20 || cp > 0x7e) return false;
      }
      return true;
  }
}

export function checkValueMatchesType(
  val: CanonValue,
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  stateReader?: StateReaderHooks,
  state?: RuntimeState,
): { ok: true } | { ok: false; message: string } {
  if (type.kind === 'error' || type.kind === 'any_result') return { ok: true };
  if (type.kind === 'never') return { ok: false, message: 'No value inhabits Never.' };

  if (type.kind === 'refined') {
    const baseRes = checkValueMatchesType(
      val,
      { kind: type.base },
      area,
      program,
      stateReader,
      state,
    );
    if (!baseRes.ok) return baseRes;
    if (type.base === 'int' && val.kind === 'int') {
      if (val.value < BigInt(type.min) || val.value > BigInt(type.max)) {
        return {
          ok: false,
          message: `Int ${val.value} outside bounds ${type.min}..${type.max}.`,
        };
      }
    }
    if (type.base === 'string' && val.kind === 'string') {
      const len = [...val.value].length;
      if (len < type.min) {
        return {
          ok: false,
          message: `String length ${len} is less than min ${type.min}.`,
        };
      }
      if (len > type.max) {
        return {
          ok: false,
          message: `String length ${len} exceeds max ${type.max}.`,
        };
      }
      if (type.alphabet !== undefined && !matchesStringAlphabet(val.value, type.alphabet)) {
        return {
          ok: false,
          message: `String fails alphabet "${type.alphabet}".`,
        };
      }
    }
    return { ok: true };
  }

  if (type.kind === 'refined_alias') {
    const baseRes = checkValueMatchesType(val, type.base, area, program, stateReader, state);
    if (!baseRes.ok) return baseRes;
    try {
      const ownerArea = program.areas.get(type.area) ?? area;
      const passed = evalPureExpr(
        type.where,
        new Map(),
        ownerArea,
        program,
        val,
        0,
        { kind: 'bool' },
        stateReader,
      );
      if (passed.kind !== 'bool' || !passed.value) {
        return {
          ok: false,
          message: `Value ${formatCanonValue(val)} violates refinement on "${type.name}".`,
        };
      }
    } catch (err) {
      if (isExternalCallAbort(err)) return { ok: true };
      return {
        ok: false,
        message: `Refinement evaluation error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return { ok: true };
  }

  switch (type.kind) {
    case 'unit':
      return val.kind === 'unit' ? { ok: true } : { ok: false, message: `Expected Unit, got ${val.kind}.` };
    case 'bool':
      return val.kind === 'bool' ? { ok: true } : { ok: false, message: `Expected Bool, got ${val.kind}.` };
    case 'int':
      return val.kind === 'int' ? { ok: true } : { ok: false, message: `Expected Int, got ${val.kind}.` };
    case 'string':
      return val.kind === 'string'
        ? { ok: true }
        : { ok: false, message: `Expected String, got ${val.kind}.` };
    case 'enum':
      return val.kind === 'enum' && val.name === type.name && type.members.includes(val.member)
        ? { ok: true }
        : { ok: false, message: `Expected ${type.name}, got ${formatCanonValue(val)}.` };
    case 'subset':
      return val.kind === 'enum' && val.name === type.parentEnum.name && type.members.includes(val.member)
        ? { ok: true }
        : { ok: false, message: `Expected ${type.name}, got ${formatCanonValue(val)}.` };
    case 'lattice':
      return val.kind === 'lattice' && val.name === type.name && type.members.includes(val.member)
        ? { ok: true }
        : { ok: false, message: `Expected ${type.name}, got ${formatCanonValue(val)}.` };
    case 'atom':
      return val.kind === 'handle' && val.entityKind === type.name
        ? { ok: true }
        : { ok: false, message: `Expected atom ${type.name}, got ${formatCanonValue(val)}.` };
    case 'entity':
      if (val.kind !== 'handle' || val.entityKind !== type.name) {
        return { ok: false, message: `Expected entity ${type.name}, got ${formatCanonValue(val)}.` };
      }
      if (state !== undefined) {
        const live = state.entities.get(type.name)?.live.has(val.id) ?? false;
        if (!live) {
          return { ok: false, message: `Dangling entity reference ${formatCanonValue(val)}.` };
        }
      }
      return { ok: true };
    case 'option':
      if (val.kind !== 'option') {
        return { ok: false, message: `Expected Option, got ${val.kind}.` };
      }
      return val.value === null
        ? { ok: true }
        : checkValueMatchesType(val.value, type.elem, area, program, stateReader, state);
    case 'result':
      if (val.kind !== 'result') {
        return { ok: false, message: `Expected Result, got ${val.kind}.` };
      }
      return val.ok
        ? checkValueMatchesType(val.value, type.ok, area, program, stateReader, state)
        : checkValueMatchesType(val.value, type.err, area, program, stateReader, state);
    case 'list': {
      if (val.kind !== 'list') {
        return { ok: false, message: `Expected List, got ${val.kind}.` };
      }
      if (type.lenBounds !== undefined) {
        if (val.elements.length < type.lenBounds.min) {
          return {
            ok: false,
            message: `List length ${val.elements.length} is less than min ${type.lenBounds.min}.`,
          };
        }
        if (val.elements.length > type.lenBounds.max) {
          return {
            ok: false,
            message: `List length ${val.elements.length} exceeds max ${type.lenBounds.max}.`,
          };
        }
      }
      for (const el of val.elements) {
        const res = checkValueMatchesType(el, type.elem, area, program, stateReader, state);
        if (!res.ok) return res;
      }
      return { ok: true };
    }
    case 'set':
      if (val.kind !== 'set') {
        return { ok: false, message: `Expected Set, got ${val.kind}.` };
      }
      for (const el of val.elements) {
        const res = checkValueMatchesType(el, type.elem, area, program, stateReader, state);
        if (!res.ok) return res;
      }
      return { ok: true };
    case 'map':
      if (val.kind !== 'map') {
        return { ok: false, message: `Expected Map, got ${val.kind}.` };
      }
      for (const entry of val.entries) {
        const kRes = checkValueMatchesType(entry.key, type.key, area, program, stateReader, state);
        if (!kRes.ok) return kRes;
        const vRes = checkValueMatchesType(entry.value, type.value, area, program, stateReader, state);
        if (!vRes.ok) return vRes;
      }
      return { ok: true };
    case 'record': {
      if (val.kind !== 'record') {
        return { ok: false, message: `Expected Record, got ${val.kind}.` };
      }
      for (const [fName, fType] of type.fields) {
        const fVal = val.fields.find((f) => f.name === fName)?.value;
        if (fVal === undefined) {
          return { ok: false, message: `Missing field "${fName}" in record.` };
        }
        const fRes = checkValueMatchesType(fVal, fType, area, program, stateReader, state);
        if (!fRes.ok) return fRes;
      }
      return { ok: true };
    }
    case 'union': {
      if (val.kind !== 'union' || val.typeName !== type.name) {
        return { ok: false, message: `Expected ${type.name}, got ${formatCanonValue(val)}.` };
      }
      const argTypes = type.variants.get(val.variant);
      if (argTypes === undefined || argTypes.length !== val.args.length) {
        return { ok: false, message: `Invalid variant "${val.variant}" for ${type.name}.` };
      }
      for (let i = 0; i < argTypes.length; i++) {
        const aRes = checkValueMatchesType(val.args[i]!, argTypes[i]!, area, program, stateReader, state);
        if (!aRes.ok) return aRes;
      }
      return { ok: true };
    }
    case 'state':
      return { ok: true };
  }
}

export function findDanglingEntityHandle(
  val: CanonValue,
  area: AreaEnv,
  state: RuntimeState,
): { readonly entityKind: string; readonly id: number } | null {
  switch (val.kind) {
    case 'handle': {
      const tEntry = area.types.get(val.entityKind);
      if (tEntry !== undefined && unwrapType(tEntry.semType).kind === 'entity') {
        const live = state.entities.get(val.entityKind)?.live.has(val.id) ?? false;
        if (!live) return { entityKind: val.entityKind, id: val.id };
      }
      return null;
    }
    case 'option':
      return val.value === null ? null : findDanglingEntityHandle(val.value, area, state);
    case 'result':
      return findDanglingEntityHandle(val.value, area, state);
    case 'list':
    case 'set':
      for (const el of val.elements) {
        const d = findDanglingEntityHandle(el, area, state);
        if (d !== null) return d;
      }
      return null;
    case 'map':
      for (const entry of val.entries) {
        const kd = findDanglingEntityHandle(entry.key, area, state);
        if (kd !== null) return kd;
        const vd = findDanglingEntityHandle(entry.value, area, state);
        if (vd !== null) return vd;
      }
      return null;
    case 'record':
      for (const f of val.fields) {
        const fd = findDanglingEntityHandle(f.value, area, state);
        if (fd !== null) return fd;
      }
      return null;
    case 'union':
      for (const arg of val.args) {
        const ad = findDanglingEntityHandle(arg, area, state);
        if (ad !== null) return ad;
      }
      return null;
    default:
      return null;
  }
}

function defaultPlaceholderValue(
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  state: RuntimeState | undefined,
): CanonValue | null {
  const finite = enumerateFiniteValues(type, area, program, {
    allowOpaqueLeaf: false,
    maxSize: 8,
  });
  if (finite !== null && finite.length > 0) return finite[0]!;
  const u = unwrapType(type);
  switch (u.kind) {
    case 'unit':
      return { kind: 'unit' };
    case 'bool':
      return { kind: 'bool', value: false };
    case 'int':
      return { kind: 'int', value: 0n };
    case 'string': {
      const len = type.kind === 'refined' && type.base === 'string' ? Math.max(0, type.min) : 0;
      const ch = type.kind === 'refined' && type.alphabet === 'digits' ? '0' : 'a';
      return { kind: 'string', value: ch.repeat(len) };
    }
    case 'atom':
      return state?.atoms.get(u.name)?.[0] ?? { kind: 'handle', entityKind: u.name, id: 1 };
    case 'option':
      return { kind: 'option', value: null };
    case 'list':
      return { kind: 'list', elements: [] };
    case 'set':
      return makeCanonSet([]);
    case 'map':
      return makeCanonMap([]);
    case 'record': {
      const fields: { name: string; value: CanonValue }[] = [];
      for (const [fName, fType] of u.fields) {
        const fv = defaultPlaceholderValue(fType, area, program, state);
        if (fv === null) return null;
        fields.push({ name: fName, value: fv });
      }
      return { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields };
    }
    case 'union': {
      const first = [...u.variants.entries()][0];
      if (first === undefined) return null;
      const args: CanonValue[] = [];
      for (const at of first[1]) {
        const av = defaultPlaceholderValue(at, area, program, state);
        if (av === null) return null;
        args.push(av);
      }
      return { kind: 'union', typeName: u.name, variant: first[0], ordinal: 0, args };
    }
    default:
      return null;
  }
}

export function makeStateReaderHooks(
  state: RuntimeState,
  area: AreaEnv,
  tentative?: ReadonlyMap<string, Map<number, Map<string, CanonValue>>>,
): StateReaderHooks {
  return {
    readStateField: (fieldName) => {
      const v = state.state.get(fieldName);
      if (v === undefined) {
        throw new EvalAbortError(`Unknown state field "state.${fieldName}".`);
      }
      return v;
    },
    readEntityField: (handle, fieldName) => {
      const atomMap = state.atomFields.get(handle.entityKind)?.get(handle.id);
      if (atomMap !== undefined) {
        const v = atomMap.get(fieldName);
        if (v === undefined) {
          throw new EvalAbortError(`Missing field "${fieldName}" on ${handle.entityKind}#${handle.id}.`);
        }
        return v;
      }
      const tentFields = tentative?.get(handle.entityKind)?.get(handle.id);
      if (tentFields !== undefined) {
        const v = tentFields.get(fieldName);
        if (v === undefined) {
          throw new EvalAbortError(`Missing field "${fieldName}" on tentative ${handle.entityKind}#${handle.id}.`);
        }
        return v;
      }
      const pool = state.entities.get(handle.entityKind);
      const liveFields = pool?.live.get(handle.id);
      if (liveFields === undefined) {
        throw new EvalAbortError(`Entity ${handle.entityKind}#${handle.id} is not live.`);
      }
      const v = liveFields.get(fieldName);
      if (v === undefined) {
        throw new EvalAbortError(`Missing field "${fieldName}" on ${handle.entityKind}#${handle.id}.`);
      }
      return v;
    },
    instancesOf: (typeName) => {
      const atomList = state.atoms.get(typeName);
      if (atomList !== undefined) return atomList;
      const pool = state.entities.get(typeName);
      if (pool !== undefined) {
        const ids = [...pool.live.keys()].sort((a, b) => a - b);
        return ids.map((id) => ({ kind: 'handle' as const, entityKind: typeName, id }));
      }
      const tEntry = area.types.get(typeName);
      if (tEntry !== undefined) {
        const u = unwrapType(tEntry.semType);
        if (u.kind === 'atom') return state.atoms.get(u.name) ?? [];
      }
      throw new EvalAbortError(`instances() target "${typeName}" is not an Entity or Atom.`);
    },
    isLive: (handle) => {
      if (state.atoms.has(handle.entityKind)) {
        return (state.atoms.get(handle.entityKind)?.length ?? 0) >= handle.id && handle.id >= 1;
      }
      return state.entities.get(handle.entityKind)?.live.has(handle.id) ?? false;
    },
  };
}

export function createRuntimeInitialState(
  area: AreaEnv,
  program: ProgramEnv,
): { readonly state: RuntimeState } | { readonly error: { code: 'E407'; message: string; span: Span } } {
  const atoms = new Map<string, readonly CanonValue[]>();
  const atomFields = new Map<string, Map<number, ReadonlyMap<string, CanonValue>>>();
  const entities = new Map<string, RuntimeEntityPool>();
  const stateMap = new Map<string, CanonValue>();

  for (const tEntry of area.types.values()) {
    const u = unwrapType(tEntry.semType);
    if (u.kind === 'atom' && tEntry.area === area.areaName) {
      const bound =
        tEntry.decl.kind === 'AtomDecl' && tEntry.decl.bound !== undefined
          ? Math.max(1, Number(tEntry.decl.bound.value))
          : 3;
      const handles: CanonValue[] = [];
      const fMap = new Map<number, ReadonlyMap<string, CanonValue>>();
      for (let i = 1; i <= bound; i++) {
        handles.push({ kind: 'handle', entityKind: u.name, id: i });
        const instFields = new Map<string, CanonValue>();
        for (const [fName, fType] of u.fields) {
          const finite = enumerateFiniteValues(fType, area, program, {
            allowOpaqueLeaf: false,
            maxSize: 16,
          });
          const picked =
            finite !== null && finite.length > 0
              ? finite[(i - 1) % finite.length]!
              : defaultPlaceholderValue(fType, area, program, undefined) ?? {
                  kind: 'opaque',
                  typeLabel: formatSemType(fType),
                };
          instFields.set(fName, picked);
        }
        fMap.set(i, instFields);
      }
      atoms.set(u.name, handles);
      atomFields.set(u.name, fMap);
    } else if (u.kind === 'entity' && tEntry.area === area.areaName) {
      const bound =
        tEntry.decl.kind === 'EntityDecl' && tEntry.decl.bound !== undefined
          ? Math.max(1, Number(tEntry.decl.bound.value))
          : 3;
      entities.set(u.name, {
        bound,
        nextId: 1,
        live: new Map(),
      });
    }
  }

  for (const [fName, sEntry] of area.stateFields) {
    try {
      const val = evalPureExpr(sEntry.init, new Map(), area, program, undefined, 0, sEntry.type);
      const valid = checkValueMatchesType(val, sEntry.type, area, program);
      if (!valid.ok) {
        return {
          error: {
            code: 'E407',
            message: `Initial value of state.${fName} violates type/refinement: ${valid.message}`,
            span: sEntry.span,
          },
        };
      }
      stateMap.set(fName, val);
    } catch (err) {
      return {
        error: {
          code: 'E407',
          message: `Cannot evaluate initial value of state.${fName}: ${err instanceof Error ? err.message : String(err)}`,
          span: sEntry.span,
        },
      };
    }
  }

  return {
    state: { atoms, atomFields, entities, state: stateMap },
  };
}

function validatePostState(
  state: RuntimeState,
  area: AreaEnv,
  program: ProgramEnv,
): { ok: true } | { ok: false; message: string } {
  const hooks = makeStateReaderHooks(state, area);

  for (const [fName, sEntry] of area.stateFields) {
    const val = state.state.get(fName)!;
    const dangling = findDanglingEntityHandle(val, area, state);
    if (dangling !== null) {
      return {
        ok: false,
        message: `Dangling entity reference ${dangling.entityKind}#${dangling.id} stored in state.${fName}.`,
      };
    }
    const valid = checkValueMatchesType(val, sEntry.type, area, program, hooks, state);
    if (!valid.ok) {
      return { ok: false, message: `state.${fName}: ${valid.message}` };
    }
  }

  for (const [entName, pool] of state.entities) {
    const tEntry = area.types.get(entName);
    if (tEntry === undefined) continue;
    const entSem = unwrapType(tEntry.semType);
    if (entSem.kind !== 'entity') continue;
    for (const [id, fields] of pool.live) {
      for (const [fName, fInfo] of entSem.fields) {
        const val = fields.get(fName);
        if (val === undefined) {
          return { ok: false, message: `Missing field ${entName}#${id}.${fName}.` };
        }
        const dangling = findDanglingEntityHandle(val, area, state);
        if (dangling !== null) {
          return {
            ok: false,
            message: `Dangling entity reference ${dangling.entityKind}#${dangling.id} stored in ${entName}#${id}.${fName}.`,
          };
        }
        const valid = checkValueMatchesType(val, fInfo.type, area, program, hooks, state);
        if (!valid.ok) {
          return { ok: false, message: `${entName}#${id}.${fName}: ${valid.message}` };
        }
      }
    }
  }

  return { ok: true };
}

function evalCreateExpr(
  createExpr: CreateExpr,
  nextIdOffset: Map<string, number>,
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
  state: RuntimeState,
  hooks: StateReaderHooks,
): { instance: TentativeInstance } | { error: string } {
  const entName = createExpr.entityName.name;
  const pool = state.entities.get(entName);
  const tEntry = area.types.get(entName);
  const entSem = tEntry !== undefined ? unwrapType(tEntry.semType) : undefined;
  if (pool === undefined || entSem === undefined || entSem.kind !== 'entity') {
    return { error: `Unknown entity "${entName}" in create.` };
  }
  const offset = nextIdOffset.get(entName) ?? 0;
  const id = pool.nextId + offset;
  nextIdOffset.set(entName, offset + 1);

  const fields = new Map<string, CanonValue>();
  for (const init of createExpr.fields) {
    const fInfo = entSem.fields.get(init.name.name);
    const val = evalPureExpr(init.value, env, area, program, undefined, 0, fInfo?.type, hooks);
    fields.set(init.name.name, val);
  }
  return {
    instance: {
      entityKind: entName,
      id,
      fields,
      span: createExpr.span,
    },
  };
}

export function runRuntimeAction(
  actionEntry: Extract<CallableEntry, { kind: 'action' }>,
  argVals: readonly CanonValue[],
  preState: RuntimeState,
  area: AreaEnv,
  program: ProgramEnv,
): RuntimeStepResult {
  if (argVals.length !== actionEntry.params.length) {
    return {
      status: 'error',
      code: 'eval_error',
      message: `Action "${actionEntry.name}" expects ${actionEntry.params.length} args, got ${argVals.length}.`,
    };
  }

  const hooksPre = makeStateReaderHooks(preState, area);
  const paramEnv = new Map<string, CanonValue>();

  for (let i = 0; i < actionEntry.params.length; i++) {
    const p = actionEntry.params[i]!;
    const v = argVals[i]!;
    const pu = unwrapType(p.type);
    if (pu.kind === 'entity') {
      if (v.kind !== 'handle' || v.entityKind !== pu.name || !(preState.entities.get(pu.name)?.live.has(v.id) ?? false)) {
        return {
          status: 'disabled',
          reason: 'requires',
          detail: `Parameter "${p.name}" (${formatCanonValue(v)}) is not live in pre-state.`,
        };
      }
    } else {
      const valid = checkValueMatchesType(v, p.type, area, program, hooksPre, preState);
      if (!valid.ok) {
        return {
          status: 'disabled',
          reason: 'requires',
          detail: `Parameter "${p.name}" violates type/refinement: ${valid.message}`,
        };
      }
    }
    paramEnv.set(p.name, v);
  }

  try {
    // Step 1 — Preconditions (requires)
    for (const req of actionEntry.decl.requires) {
      const res = evalPureExpr(req, paramEnv, area, program, undefined, 0, { kind: 'bool' }, hooksPre);
      if (res.kind !== 'bool') {
        return { status: 'error', code: 'eval_error', message: 'requires clause did not evaluate to Bool.' };
      }
      if (!res.value) {
        return {
          status: 'disabled',
          reason: 'requires',
          detail: `Precondition failed in action "${actionEntry.name}".`,
        };
      }
    }

    // Step 2 — Local bindings & tentative allocations (let / create)
    const stepEnv = new Map(paramEnv);
    const tentativeCreates: TentativeInstance[] = [];
    const tentativeByKind = new Map<string, Map<number, Map<string, CanonValue>>>();
    const nextIdOffset = new Map<string, number>();
    const hooksWithTentative = makeStateReaderHooks(preState, area, tentativeByKind);

    for (const letStmt of actionEntry.decl.lets) {
      if (letStmt.value.kind === 'CreateExpr') {
        const created = evalCreateExpr(
          letStmt.value,
          nextIdOffset,
          stepEnv,
          area,
          program,
          preState,
          hooksWithTentative,
        );
        if ('error' in created) {
          return { status: 'error', code: 'eval_error', message: created.error };
        }
        const inst = created.instance;
        tentativeCreates.push(inst);
        let kindMap = tentativeByKind.get(inst.entityKind);
        if (kindMap === undefined) {
          kindMap = new Map();
          tentativeByKind.set(inst.entityKind, kindMap);
        }
        kindMap.set(inst.id, inst.fields);
        stepEnv.set(letStmt.name.name, { kind: 'handle', entityKind: inst.entityKind, id: inst.id });
      } else {
        const hint =
          letStmt.type !== undefined ? resolveTypeExpr(area, program, letStmt.type, []) : undefined;
        const val = evalPureExpr(letStmt.value, stepEnv, area, program, undefined, 0, hint, hooksWithTentative);
        if (hint !== undefined) {
          const validLet = checkValueMatchesType(val, hint, area, program, hooksWithTentative, preState);
          if (!validLet.ok) {
            return {
              status: 'error',
              code: 'E407',
              message: `let ${letStmt.name.name}: ${validLet.message}`,
            };
          }
        }
        stepEnv.set(letStmt.name.name, val);
      }
    }

    // Step 3 — Domain refusals (refuse when) — discards tentative creates even if pool is full
    for (const ref of actionEntry.decl.refuses) {
      const cond = evalPureExpr(
        ref.condition,
        stepEnv,
        area,
        program,
        undefined,
        0,
        { kind: 'bool' },
        hooksWithTentative,
      );
      if (cond.kind !== 'bool') {
        return { status: 'error', code: 'eval_error', message: 'refuse when guard did not evaluate to Bool.' };
      }
      if (cond.value) {
        const errVal = evalPureExpr(
          ref.errorExpr,
          stepEnv,
          area,
          program,
          undefined,
          0,
          actionEntry.errorType,
          hooksWithTentative,
        );
        const validErr = checkValueMatchesType(
          errVal,
          actionEntry.errorType,
          area,
          program,
          hooksWithTentative,
          preState,
        );
        if (!validErr.ok) {
          return {
            status: 'error',
            code: 'E407',
            message: `refusal of "${actionEntry.name}": ${validErr.message}`,
          };
        }
        return {
          status: 'refused',
          error: errVal,
          nextState: preState,
          createdQueue: [],
        };
      }
    }

    // Step 4 — Pool-capacity guard, simultaneous effects & implicit frame
    const createCounts = new Map<string, number>();
    for (const inst of tentativeCreates) {
      createCounts.set(inst.entityKind, (createCounts.get(inst.entityKind) ?? 0) + 1);
    }
    for (const [entKind, k] of createCounts) {
      const pool = preState.entities.get(entKind);
      if (pool !== undefined && pool.live.size + k > pool.bound) {
        return {
          status: 'disabled',
          reason: 'bound',
          detail: `Creating ${k} ${entKind}(s) would exceed bound ${pool.bound} (live: ${pool.live.size}).`,
        };
      }
    }

    const stateWrites = new Map<string, CanonValue>();
    const entityWrites = new Map<
      string,
      { readonly entityKind: string; readonly id: number; readonly field: string; readonly value: CanonValue }
    >();
    const destroys: { readonly entityKind: string; readonly id: number }[] = [];

    const collectEffects = (
      stmts: readonly EffectStmt[],
      effectEnv: ReadonlyMap<string, CanonValue>,
    ): { ok: true } | { ok: false; code: 'duplicate_write' | 'eval_error'; message: string } => {
      for (const stmt of stmts) {
        switch (stmt.kind) {
          case 'assign': {
            if (stmt.target.root === 'state') {
              const fName = stmt.target.field.name;
              const sEntry = area.stateFields.get(fName);
              if (sEntry === undefined) {
                return { ok: false, code: 'eval_error', message: `Unknown state field "${fName}".` };
              }
              if (stateWrites.has(fName)) {
                return {
                  ok: false,
                  code: 'duplicate_write',
                  message: `Duplicate write to state.${fName} in step.`,
                };
              }
              const val = evalPureExpr(
                stmt.value,
                effectEnv,
                area,
                program,
                undefined,
                0,
                sEntry.type,
                hooksWithTentative,
              );
              stateWrites.set(fName, val);
            } else {
              const targetVal = effectEnv.get(stmt.target.root.name);
              if (targetVal === undefined || targetVal.kind !== 'handle') {
                return {
                  ok: false,
                  code: 'eval_error',
                  message: `Assign target "${stmt.target.root.name}" is not an entity handle.`,
                };
              }
              const entType = unwrapType(area.types.get(targetVal.entityKind)?.semType ?? { kind: 'error' });
              const fInfo = entType.kind === 'entity' ? entType.fields.get(stmt.target.field.name) : undefined;
              const locKey = `${targetVal.entityKind}#${targetVal.id}.${stmt.target.field.name}`;
              if (entityWrites.has(locKey)) {
                return {
                  ok: false,
                  code: 'duplicate_write',
                  message: `Duplicate write to ${locKey} in step.`,
                };
              }
              const val = evalPureExpr(
                stmt.value,
                effectEnv,
                area,
                program,
                undefined,
                0,
                fInfo?.type,
                hooksWithTentative,
              );
              entityWrites.set(locKey, {
                entityKind: targetVal.entityKind,
                id: targetVal.id,
                field: stmt.target.field.name,
                value: val,
              });
            }
            break;
          }
          case 'destroy': {
            const targetVal = effectEnv.get(stmt.target.name);
            if (targetVal === undefined || targetVal.kind !== 'handle') {
              return {
                ok: false,
                code: 'eval_error',
                message: `Destroy target "${stmt.target.name}" is not an entity handle.`,
              };
            }
            destroys.push({ entityKind: targetVal.entityKind, id: targetVal.id });
            break;
          }
          case 'if': {
            const cond = evalPureExpr(
              stmt.condition,
              effectEnv,
              area,
              program,
              undefined,
              0,
              { kind: 'bool' },
              hooksWithTentative,
            );
            if (cond.kind !== 'bool') {
              return { ok: false, code: 'eval_error', message: 'Effect if condition must be Bool.' };
            }
            const branch = cond.value ? stmt.thenEffects : stmt.elseEffects ?? [];
            const sub = collectEffects(branch, effectEnv);
            if (!sub.ok) return sub;
            break;
          }
          case 'for_each': {
            const entT = unwrapType(resolveNamedTypeRef(area, program, stmt.entityRef, []));
            if (entT.kind !== 'entity') {
              return { ok: false, code: 'eval_error', message: 'for each requires entity domain.' };
            }
            // Per §6.1 step 4, instances(E) reads pre-state S.
            const domainHandles = hooksWithTentative.instancesOf(entT.name);
            for (const h of domainHandles) {
              const loopEnv = new Map(effectEnv);
              loopEnv.set(stmt.item.name, h);
              if (stmt.where !== undefined) {
                const keep = evalPureExpr(
                  stmt.where,
                  loopEnv,
                  area,
                  program,
                  undefined,
                  0,
                  { kind: 'bool' },
                  hooksWithTentative,
                );
                if (keep.kind !== 'bool') {
                  return { ok: false, code: 'eval_error', message: 'for each where must be Bool.' };
                }
                if (!keep.value) continue;
              }
              const sub = collectEffects(stmt.effects, loopEnv);
              if (!sub.ok) return sub;
            }
            break;
          }
        }
      }
      return { ok: true };
    };

    const effectRes = collectEffects(actionEntry.decl.effects, stepEnv);
    if (!effectRes.ok) {
      return { status: 'error', code: effectRes.code, message: effectRes.message };
    }

    const nextState = cloneRuntimeState(preState);
    for (const [k, v] of stateWrites) {
      nextState.state.set(k, v);
    }
    for (const inst of tentativeCreates) {
      const pool = nextState.entities.get(inst.entityKind);
      if (pool !== undefined) {
        pool.live.set(inst.id, new Map(inst.fields));
        if (inst.id >= pool.nextId) {
          pool.nextId = inst.id + 1;
        }
      }
    }
    for (const write of entityWrites.values()) {
      const liveFields = nextState.entities.get(write.entityKind)?.live.get(write.id);
      if (liveFields !== undefined) {
        liveFields.set(write.field, write.value);
      }
    }
    for (const d of destroys) {
      nextState.entities.get(d.entityKind)?.live.delete(d.id);
    }

    const postValid = validatePostState(nextState, area, program);
    if (!postValid.ok) {
      return { status: 'error', code: 'E407', message: postValid.message };
    }

    // Step 5 — Return (evaluated over pre-state S + step let bindings)
    const retVal =
      actionEntry.decl.returnExpr !== undefined
        ? evalPureExpr(
            actionEntry.decl.returnExpr,
            stepEnv,
            area,
            program,
            undefined,
            0,
            actionEntry.returnType,
            hooksWithTentative,
          )
        : ({ kind: 'unit' } as const);

    const hooksPost = makeStateReaderHooks(nextState, area);
    const validRet = checkValueMatchesType(
      retVal,
      actionEntry.returnType,
      area,
      program,
      hooksPost,
      nextState,
    );
    if (!validRet.ok) {
      return {
        status: 'error',
        code: 'E407',
        message: `return of "${actionEntry.name}": ${validRet.message}`,
      };
    }

    return {
      status: 'ok',
      value: retVal,
      nextState,
      createdQueue: tentativeCreates.map((c) => ({
        kind: 'handle' as const,
        entityKind: c.entityKind,
        id: c.id,
      })),
    };
  } catch (err) {
    if (isExternalCallAbort(err)) {
      return {
        status: 'error',
        code: 'external_fn',
        message: err instanceof Error ? err.message : String(err),
      };
    }
    return {
      status: 'error',
      code: 'eval_error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function exprUsesExternalBindsFn(expr: Expr, area: AreaEnv, program: ProgramEnv, visited = new Set<string>()): boolean {
  switch (expr.kind) {
    case 'paren':
    case 'labeled':
      return exprUsesExternalBindsFn(expr.kind === 'paren' ? expr.inner : expr.expr, area, program, visited);
    case 'unary':
      return exprUsesExternalBindsFn(expr.operand, area, program, visited);
    case 'binary':
      return (
        exprUsesExternalBindsFn(expr.left, area, program, visited) ||
        exprUsesExternalBindsFn(expr.right, area, program, visited)
      );
    case 'field':
      return exprUsesExternalBindsFn(expr.target, area, program, visited);
    case 'with':
      return (
        exprUsesExternalBindsFn(expr.target, area, program, visited) ||
        expr.fields.some((f) => exprUsesExternalBindsFn(f.value, area, program, visited))
      );
    case 'record_lit':
      return expr.fields.some((f) => exprUsesExternalBindsFn(f.value, area, program, visited));
    case 'set_lit':
    case 'list_lit':
      return expr.elements.some((el) => exprUsesExternalBindsFn(el, area, program, visited));
    case 'map_of':
      return expr.entries.some(
        (e) =>
          exprUsesExternalBindsFn(e.key, area, program, visited) ||
          exprUsesExternalBindsFn(e.value, area, program, visited),
      );
    case 'list_comp':
      return (
        exprUsesExternalBindsFn(expr.expr, area, program, visited) ||
        exprUsesExternalBindsFn(expr.iter, area, program, visited) ||
        (expr.where !== undefined && exprUsesExternalBindsFn(expr.where, area, program, visited))
      );
    case 'quantified':
      return (
        exprUsesExternalBindsFn(expr.iter, area, program, visited) ||
        exprUsesExternalBindsFn(expr.body, area, program, visited)
      );
    case 'if':
      return (
        exprUsesExternalBindsFn(expr.cond, area, program, visited) ||
        exprUsesExternalBindsFn(expr.thenExpr, area, program, visited) ||
        exprUsesExternalBindsFn(expr.elseExpr, area, program, visited)
      );
    case 'let':
      return (
        exprUsesExternalBindsFn(expr.value, area, program, visited) ||
        exprUsesExternalBindsFn(expr.body, area, program, visited)
      );
    case 'match':
      return (
        exprUsesExternalBindsFn(expr.scrutinee, area, program, visited) ||
        expr.arms.some((a) => exprUsesExternalBindsFn(a.expr, area, program, visited))
      );
    case 'builtin':
      return expr.args.some((a) => exprUsesExternalBindsFn(a, area, program, visited));
    case 'call': {
      if (expr.callee.kind === 'ref') {
        const entry = lookupCallable(area, program, expr.callee.name).entry;
        if (entry !== undefined) {
          if (entry.kind === 'binds_fn') return true;
          const key = `${entry.area}::${entry.name}`;
          if (!visited.has(key)) {
            visited.add(key);
            if (entry.kind === 'rule') {
              const owner = program.areas.get(entry.area) ?? area;
              if (entry.decl.body.kind === 'expr') {
                if (exprUsesExternalBindsFn(entry.decl.body.expr, owner, program, visited)) return true;
              } else {
                for (const sk of entry.decl.body.skips) {
                  if (exprUsesExternalBindsFn(sk.condition, owner, program, visited)) return true;
                }
                for (const wh of entry.decl.body.whens) {
                  if (
                    exprUsesExternalBindsFn(wh.condition, owner, program, visited) ||
                    (wh.outcome.kind === 'expr' && exprUsesExternalBindsFn(wh.outcome.expr, owner, program, visited))
                  ) {
                    return true;
                  }
                }
                if (
                  entry.decl.body.otherwise?.kind === 'expr' &&
                  exprUsesExternalBindsFn(entry.decl.body.otherwise.expr, owner, program, visited)
                ) {
                  return true;
                }
              }
            }
          }
        }
      }
      return expr.args.some((a) => exprUsesExternalBindsFn(a, area, program, visited));
    }
    default:
      return false;
  }
}

function warnSkippedExample(
  diags: Diagnostic[],
  area: AreaEnv,
  decl: ExampleDecl,
): void {
  addDiag(
    diags,
    'W411',
    area.file,
    decl.span,
    `Example "${decl.name.value}" skipped because it references external "binds fn" calls.`,
    { severity: 'warning', area: area.areaName },
  );
}

function verifySingleExample(
  decl: ExampleDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
  // Check if any given/stmt invokes an external binds fn.
  for (const g of decl.givens) {
    if (g.kind === 'assigned') {
      if (g.value.kind === 'CreateExpr') {
        if (g.value.fields.some((f) => exprUsesExternalBindsFn(f.value, area, program))) {
          warnSkippedExample(diags, area, decl);
          return;
        }
      } else if (exprUsesExternalBindsFn(g.value, area, program)) {
        warnSkippedExample(diags, area, decl);
        return;
      }
    } else if (g.fields?.some((f) => exprUsesExternalBindsFn(f.value, area, program))) {
      warnSkippedExample(diags, area, decl);
      return;
    }
  }
  for (const s of decl.stmts) {
    if (s.kind === 'let' && exprUsesExternalBindsFn(s.value, area, program)) {
      warnSkippedExample(diags, area, decl);
      return;
    }
    if (s.kind === 'expect' && exprUsesExternalBindsFn(s.expr, area, program)) {
      warnSkippedExample(diags, area, decl);
      return;
    }
    if (s.kind === 'step' && s.args.some((a) => exprUsesExternalBindsFn(a, area, program))) {
      warnSkippedExample(diags, area, decl);
      return;
    }
  }

  const init = createRuntimeInitialState(area, program);
  if ('error' in init) {
    addDiag(diags, init.error.code, area.file, init.error.span, init.error.message, {
      area: area.areaName,
    });
    return;
  }
  const state = init.state;
  const env = new Map<string, CanonValue>();
  const atomCursor = new Map<string, number>();

  for (const g of decl.givens) {
    const hooks = makeStateReaderHooks(state, area);
    if (g.kind === 'typed') {
      const rawT = resolveNamedTypeRef(area, program, g.typeRef, []);
      const u = unwrapType(rawT);
      if (u.kind === 'atom') {
        const idx = atomCursor.get(u.name) ?? 1;
        atomCursor.set(u.name, idx + 1);
        const list = state.atoms.get(u.name) ?? [];
        if (idx > list.length) {
          addDiag(
            diags,
            'E402',
            area.file,
            g.span,
            `Example "${decl.name.value}" exceeds atom bound for "${u.name}".`,
            { area: area.areaName },
          );
          return;
        }
        if (g.fields !== undefined && g.fields.length > 0) {
          const customFields = new Map(state.atomFields.get(u.name)?.get(idx) ?? []);
          for (const fInit of g.fields) {
            const fType = u.fields.get(fInit.name.name);
            try {
              customFields.set(
                fInit.name.name,
                evalPureExpr(fInit.value, env, area, program, undefined, 0, fType, hooks),
              );
            } catch (err) {
              if (isExternalCallAbort(err)) {
                warnSkippedExample(diags, area, decl);
                return;
              }
              addDiag(
                diags,
                'E401',
                area.file,
                fInit.span,
                `Given atom field "${fInit.name.name}" error: ${err instanceof Error ? err.message : String(err)}`,
                { area: area.areaName },
              );
              return;
            }
          }
          state.atomFields.get(u.name)?.set(idx, customFields);
        }
        env.set(g.name.name, list[idx - 1]!);
      } else if (u.kind === 'entity') {
        const pool = state.entities.get(u.name);
        if (pool === undefined || pool.live.size >= pool.bound) {
          addDiag(
            diags,
            'E402',
            area.file,
            g.span,
            `Example "${decl.name.value}" exceeds entity bound for "${u.name}".`,
            { area: area.areaName },
          );
          return;
        }
        const id = pool.nextId++;
        const fields = new Map<string, CanonValue>();
        const initMap = new Map<string, FieldInit>();
        for (const fInit of g.fields ?? []) initMap.set(fInit.name.name, fInit);
        for (const [fName, fInfo] of u.fields) {
          const fInit = initMap.get(fName);
          let fv: CanonValue | null;
          if (fInit !== undefined) {
            try {
              fv = evalPureExpr(fInit.value, env, area, program, undefined, 0, fInfo.type, hooks);
            } catch (err) {
              if (isExternalCallAbort(err)) {
                warnSkippedExample(diags, area, decl);
                return;
              }
              addDiag(
                diags,
                'E401',
                area.file,
                fInit.span,
                `Given entity field "${fName}" error: ${err instanceof Error ? err.message : String(err)}`,
                { area: area.areaName },
              );
              return;
            }
          } else {
            fv = defaultPlaceholderValue(fInfo.type, area, program, state);
          }
          if (fv === null) {
            addDiag(
              diags,
              'E407',
              area.file,
              g.span,
              `Cannot initialize field "${fName}" of entity "${u.name}" in given "${g.name.name}".`,
              { area: area.areaName },
            );
            return;
          }
          fields.set(fName, fv);
        }
        pool.live.set(id, fields);
        env.set(g.name.name, { kind: 'handle', entityKind: u.name, id });
      } else if (u.kind === 'record' && g.fields !== undefined) {
        const fields: { name: string; value: CanonValue }[] = [];
        for (const [fName, fType] of u.fields) {
          const fInit = g.fields.find((fi) => fi.name.name === fName);
          if (fInit !== undefined) {
            try {
              fields.push({
                name: fName,
                value: evalPureExpr(fInit.value, env, area, program, undefined, 0, fType, hooks),
              });
            } catch (err) {
              if (isExternalCallAbort(err)) {
                warnSkippedExample(diags, area, decl);
                return;
              }
              addDiag(
                diags,
                'E401',
                area.file,
                fInit.span,
                `Given record field "${fName}" error: ${err instanceof Error ? err.message : String(err)}`,
                { area: area.areaName },
              );
              return;
            }
          }
        }
        env.set(g.name.name, { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields });
      } else {
        const v = defaultPlaceholderValue(rawT, area, program, state);
        if (v === null) {
          addDiag(
            diags,
            'E402',
            area.file,
            g.span,
            `Cannot synthesize value for given "${g.name.name}" (${formatSemType(rawT)}).`,
            { area: area.areaName },
          );
          return;
        }
        env.set(g.name.name, v);
      }
    } else if (g.value.kind === 'CreateExpr') {
      const pool = state.entities.get(g.value.entityName.name);
      if (pool === undefined || pool.live.size >= pool.bound) {
        addDiag(
          diags,
          'E402',
          area.file,
          g.span,
          `Example "${decl.name.value}" exceeds entity bound for "${g.value.entityName.name}".`,
          { area: area.areaName },
        );
        return;
      }
      let res: ReturnType<typeof evalCreateExpr>;
      try {
        res = evalCreateExpr(
          g.value,
          new Map(),
          env,
          area,
          program,
          state,
          hooks,
        );
      } catch (err) {
        if (isExternalCallAbort(err)) {
          warnSkippedExample(diags, area, decl);
          return;
        }
        addDiag(
          diags,
          'E401',
          area.file,
          g.span,
          `Given create evaluation error: ${err instanceof Error ? err.message : String(err)}`,
          { area: area.areaName },
        );
        return;
      }
      if ('error' in res) {
        addDiag(diags, 'E407', area.file, g.span, res.error, { area: area.areaName });
        return;
      }
      pool.live.set(res.instance.id, res.instance.fields);
      pool.nextId = res.instance.id + 1;
      env.set(g.name.name, { kind: 'handle', entityKind: res.instance.entityKind, id: res.instance.id });
    } else {
      try {
        const val = evalPureExpr(g.value, env, area, program, undefined, 0, undefined, hooks);
        env.set(g.name.name, val);
      } catch (err) {
        if (isExternalCallAbort(err)) {
          warnSkippedExample(diags, area, decl);
          return;
        }
        addDiag(
          diags,
          'E401',
          area.file,
          g.span,
          `Given evaluation error: ${err instanceof Error ? err.message : String(err)}`,
          { area: area.areaName },
        );
        return;
      }
    }
  }

  const initialValid = validatePostState(state, area, program);
  if (!initialValid.ok) {
    addDiag(diags, 'E407', area.file, decl.span, initialValid.message, { area: area.areaName });
    return;
  }

  let curState = state;
  for (const stmt of decl.stmts) {
    const hooks = makeStateReaderHooks(curState, area);
    if (stmt.kind === 'let') {
      try {
        const hint = stmt.type !== undefined ? resolveTypeExpr(area, program, stmt.type, []) : undefined;
        const val = evalPureExpr(stmt.value, env, area, program, undefined, 0, hint, hooks);
        if (hint !== undefined) {
          const validLet = checkValueMatchesType(val, hint, area, program, hooks, curState);
          if (!validLet.ok) {
            addDiag(diags, 'E407', area.file, stmt.span, `let ${stmt.name.name}: ${validLet.message}`, {
              area: area.areaName,
            });
            return;
          }
        }
        env.set(stmt.name.name, val);
      } catch (err) {
        if (isExternalCallAbort(err)) {
          warnSkippedExample(diags, area, decl);
          return;
        }
        addDiag(
          diags,
          'E401',
          area.file,
          stmt.span,
          `Error evaluating example let "${stmt.name.name}": ${err instanceof Error ? err.message : String(err)}`,
          { area: area.areaName },
        );
        return;
      }
    } else if (stmt.kind === 'step') {
      const actEntry = area.callables.get(stmt.action.name) ?? area.importedCallables.get(stmt.action.name);
      if (actEntry === undefined || actEntry.kind !== 'action') return;
      let argVals: CanonValue[];
      try {
        argVals = stmt.args.map((a, i) =>
          evalPureExpr(a, env, area, program, undefined, 0, actEntry.params[i]?.type, hooks),
        );
      } catch (err) {
        if (isExternalCallAbort(err)) {
          warnSkippedExample(diags, area, decl);
          return;
        }
        addDiag(
          diags,
          'E401',
          area.file,
          stmt.span,
          `Cannot evaluate arguments for "${actEntry.name}": ${err instanceof Error ? err.message : String(err)}`,
          { area: area.areaName },
        );
        return;
      }

      const res = runRuntimeAction(actEntry, argVals, curState, area, program);
      if (res.status === 'error') {
        if (res.code === 'external_fn') {
          warnSkippedExample(diags, area, decl);
          return;
        }
        addDiag(
          diags,
          res.code === 'E407' ? 'E407' : 'E401',
          area.file,
          stmt.span,
          res.message,
          { area: area.areaName },
        );
        return;
      }
      if (res.status === 'disabled') {
        addDiag(
          diags,
          'E402',
          area.file,
          stmt.span,
          `Step "${actEntry.name}" is disabled in example "${decl.name.value}": ${res.detail}`,
          { area: area.areaName },
        );
        return;
      }

      curState = res.nextState;
      const fallible = actEntry.errorType.kind !== 'never';
      if (stmt.bind !== undefined) {
        if (stmt.bind.kind === 'plain') {
          if (fallible) {
            env.set(
              stmt.bind.name.name,
              res.status === 'ok'
                ? { kind: 'result', ok: true, value: res.value }
                : { kind: 'result', ok: false, value: res.error },
            );
          } else {
            env.set(
              stmt.bind.name.name,
              res.status === 'ok' ? res.value : res.error,
            );
          }
        } else if (stmt.bind.kind === 'ok') {
          if (res.status === 'refused') {
            addDiag(
              diags,
              'E402',
              area.file,
              stmt.span,
              `Expected step "${actEntry.name}" to succeed (ok), but it refused with ${formatCanonValue(res.error)}.`,
              { area: area.areaName },
            );
            return;
          }
          env.set(stmt.bind.name.name, res.value);
        } else {
          if (res.status === 'ok') {
            addDiag(
              diags,
              'E401',
              area.file,
              stmt.span,
              `Expected step "${actEntry.name}" to refuse (err), but it succeeded with ${formatCanonValue(res.value)}.`,
              { area: area.areaName },
            );
            return;
          }
          env.set(stmt.bind.name.name, res.error);
        }
      }
    } else if (stmt.kind === 'expect') {
      try {
        const res = evalPureExpr(stmt.expr, env, area, program, undefined, 0, { kind: 'bool' }, hooks);
        if (res.kind !== 'bool' || !res.value) {
          addDiag(
            diags,
            'E401',
            area.file,
            stmt.span,
            `Example "${decl.name.value}" assertion failed: expected true, got ${formatCanonValue(res)}.`,
            { area: area.areaName },
          );
        }
      } catch (err) {
        if (isExternalCallAbort(err)) {
          warnSkippedExample(diags, area, decl);
          return;
        }
        addDiag(
          diags,
          'E401',
          area.file,
          stmt.span,
          `Example "${decl.name.value}" assertion error: ${err instanceof Error ? err.message : String(err)}`,
          { area: area.areaName },
        );
      }
    }
  }
}

export function verifyAreaExamples(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
  for (const decl of area.spec.decls) {
    if (decl.kind === 'ExampleDecl') {
      verifySingleExample(decl, area, program, diags);
    }
  }
}

function collectExprLiterals(
  expr: Expr,
  ints: Set<bigint>,
  strings: Set<string>,
): void {
  switch (expr.kind) {
    case 'int': {
      const v = BigInt(expr.value);
      ints.add(v);
      ints.add(v - 1n);
      ints.add(v + 1n);
      break;
    }
    case 'string':
      strings.add(expr.value);
      break;
    case 'paren':
    case 'labeled':
      collectExprLiterals(expr.kind === 'paren' ? expr.inner : expr.expr, ints, strings);
      break;
    case 'unary':
      if (expr.op === '-' && expr.operand.kind === 'int') {
        const v = -BigInt(expr.operand.value);
        ints.add(v);
        ints.add(v - 1n);
        ints.add(v + 1n);
      } else {
        collectExprLiterals(expr.operand, ints, strings);
      }
      break;
    case 'binary':
      collectExprLiterals(expr.left, ints, strings);
      collectExprLiterals(expr.right, ints, strings);
      break;
    case 'field':
      collectExprLiterals(expr.target, ints, strings);
      break;
    case 'call':
    case 'builtin':
      for (const a of expr.args) collectExprLiterals(a, ints, strings);
      break;
    case 'if':
      collectExprLiterals(expr.cond, ints, strings);
      collectExprLiterals(expr.thenExpr, ints, strings);
      collectExprLiterals(expr.elseExpr, ints, strings);
      break;
    case 'let':
      collectExprLiterals(expr.value, ints, strings);
      collectExprLiterals(expr.body, ints, strings);
      break;
    case 'set_lit':
    case 'list_lit':
      for (const el of expr.elements) collectExprLiterals(el, ints, strings);
      break;
    case 'record_lit':
    case 'with':
      for (const f of expr.fields) collectExprLiterals(f.value, ints, strings);
      break;
    case 'match':
      collectExprLiterals(expr.scrutinee, ints, strings);
      for (const a of expr.arms) collectExprLiterals(a.expr, ints, strings);
      break;
    case 'quantified':
      collectExprLiterals(expr.iter, ints, strings);
      collectExprLiterals(expr.body, ints, strings);
      break;
    case 'list_comp':
      collectExprLiterals(expr.expr, ints, strings);
      collectExprLiterals(expr.iter, ints, strings);
      if (expr.where !== undefined) collectExprLiterals(expr.where, ints, strings);
      break;
    case 'map_of':
      for (const e of expr.entries) {
        collectExprLiterals(e.key, ints, strings);
        collectExprLiterals(e.value, ints, strings);
      }
      break;
    default:
      break;
  }
}

const ACTION_ARG_TUPLE_LIMIT = 64;

function generateParamCandidates(
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  state: RuntimeState,
  hintInts: ReadonlySet<bigint>,
  hintStrings: ReadonlySet<string>,
  depth = 0,
): { readonly values: readonly CanonValue[]; readonly truncated: boolean } {
  if (depth > 3) return { values: [], truncated: true };
  const u = unwrapType(type);
  const hooks = makeStateReaderHooks(state, area);

  const filterValid = (vals: readonly CanonValue[]): CanonValue[] =>
    vals.filter((v) => checkValueMatchesType(v, type, area, program, hooks, state).ok);

  if (u.kind === 'entity') {
    const pool = state.entities.get(u.name);
    if (pool === undefined) return { values: [], truncated: false };
    const ids = [...pool.live.keys()].sort((a, b) => a - b);
    return {
      values: ids
        .slice(0, 4)
        .map((id) => ({ kind: 'handle' as const, entityKind: u.name, id })),
      truncated: ids.length > 4 || pool.bound > 4,
    };
  }

  if (u.kind === 'atom') {
    const atoms = state.atoms.get(u.name) ?? [];
    return {
      values: atoms.slice(0, 3),
      truncated: atoms.length > 3 || u.fields.size > 0,
    };
  }

  const finite = enumerateFiniteValues(type, area, program, {
    allowOpaqueLeaf: false,
    maxSize: ACTION_ARG_TUPLE_LIMIT,
  });
  if (finite !== null) {
    return {
      values: finite.slice(0, ACTION_ARG_TUPLE_LIMIT),
      truncated: finite.length > ACTION_ARG_TUPLE_LIMIT,
    };
  }

  switch (u.kind) {
    case 'int': {
      const bounds =
        type.kind === 'refined' && type.base === 'int'
          ? [BigInt(type.min), BigInt(type.max), BigInt(type.min) + 1n]
          : [];
      const derivedStateInts: bigint[] = [];
      for (const sv of state.state.values()) {
        if (sv.kind === 'int') {
          derivedStateInts.push(sv.value, sv.value + 1n, sv.value - 1n);
        }
      }
      const neighborHints: bigint[] = [];
      for (const hi of hintInts) {
        neighborHints.push(hi, hi + 1n, hi - 1n);
      }
      const rawCandidates: bigint[] = [
        ...bounds,
        ...neighborHints,
        ...derivedStateInts,
        0n,
        1n,
        -1n,
        2n,
        10n,
      ];
      const unique: bigint[] = [];
      const seen = new Set<bigint>();
      for (const c of rawCandidates) {
        if (!seen.has(c)) {
          seen.add(c);
          unique.push(c);
        }
      }
      const vals = unique.map((value) => ({ kind: 'int' as const, value }));
      const valid = filterValid(vals);
      return { values: valid.slice(0, 24), truncated: true };
    }
    case 'string': {
      const minLen = type.kind === 'refined' && type.base === 'string' ? Math.max(0, type.min) : 0;
      const alpha = type.kind === 'refined' ? type.alphabet ?? 'utf8' : 'utf8';
      const fill = alpha === 'digits' ? '0' : 'a';
      const base = ['', 'a', '0', fill.repeat(Math.max(minLen, 1)), ...hintStrings];
      const unique = [...new Set(base)].map((value) => ({ kind: 'string' as const, value }));
      return { values: filterValid(unique).slice(0, 5), truncated: true };
    }
    case 'option': {
      const elemCands = generateParamCandidates(
        u.elem,
        area,
        program,
        state,
        hintInts,
        hintStrings,
        depth + 1,
      );
      return {
        values: filterValid([
          { kind: 'option', value: null },
          ...elemCands.values.slice(0, 2).map((v) => ({ kind: 'option' as const, value: v })),
        ]),
        truncated: elemCands.truncated || elemCands.values.length > 2,
      };
    }
    case 'result': {
      const okCands = generateParamCandidates(u.ok, area, program, state, hintInts, hintStrings, depth + 1);
      const errCands = generateParamCandidates(
        u.err,
        area,
        program,
        state,
        hintInts,
        hintStrings,
        depth + 1,
      );
      return {
        values: filterValid([
          ...okCands.values.slice(0, 2).map((value) => ({ kind: 'result' as const, ok: true, value })),
          ...errCands.values.slice(0, 2).map((value) => ({ kind: 'result' as const, ok: false, value })),
        ]),
        truncated:
          okCands.truncated ||
          errCands.truncated ||
          okCands.values.length > 2 ||
          errCands.values.length > 2,
      };
    }
    case 'list': {
      const minLen = u.lenBounds?.min ?? 0;
      const elemCands = generateParamCandidates(
        u.elem,
        area,
        program,
        state,
        hintInts,
        hintStrings,
        depth + 1,
      );
      const out: CanonValue[] = [];
      if (minLen === 0) out.push({ kind: 'list', elements: [] });
      if (elemCands.values.length > 0) {
        out.push({
          kind: 'list',
          elements: Array.from({ length: Math.max(1, minLen) }, () => elemCands.values[0]!),
        });
      }
      return { values: filterValid(out), truncated: true };
    }
    case 'set': {
      const elemCands = generateParamCandidates(
        u.elem,
        area,
        program,
        state,
        hintInts,
        hintStrings,
        depth + 1,
      );
      const out: CanonValue[] = [makeCanonSet([])];
      if (elemCands.values.length > 0) {
        out.push(makeCanonSet([elemCands.values[0]!]));
        if (elemCands.values.length > 1) {
          out.push(makeCanonSet([elemCands.values[0]!, elemCands.values[1]!]));
        }
      }
      return { values: filterValid(out), truncated: true };
    }
    case 'map':
      return { values: filterValid([makeCanonMap([])]), truncated: true };
    case 'record': {
      const fieldLists: { name: string; vals: readonly CanonValue[] }[] = [];
      for (const [fName, fType] of u.fields) {
        const vals = generateParamCandidates(fType, area, program, state, hintInts, hintStrings, depth + 1);
        if (vals.values.length === 0) return { values: [], truncated: true };
        fieldLists.push({ name: fName, vals: vals.values.slice(0, 2) });
      }
      let combos: { name: string; value: CanonValue }[][] = [[]];
      for (const fl of fieldLists) {
        const next: { name: string; value: CanonValue }[][] = [];
        for (const prefix of combos) {
          for (const v of fl.vals) {
            next.push([...prefix, { name: fl.name, value: v }]);
            if (next.length >= 8) break;
          }
          if (next.length >= 8) break;
        }
        combos = next;
      }
      return {
        values: filterValid(
          combos.map((fields) => ({
            kind: 'record' as const,
            ...(u.name !== undefined ? { typeName: u.name } : {}),
            fields,
          })),
        ),
        truncated: true,
      };
    }
    case 'union': {
      const out: CanonValue[] = [];
      let ordinal = 0;
      for (const [variant, argTypes] of u.variants) {
        if (argTypes.length === 0) {
          out.push({ kind: 'union', typeName: u.name, variant, ordinal, args: [] });
        } else {
          const perArg: (readonly CanonValue[])[] = [];
          let impossible = false;
          for (const at of argTypes) {
            const cands = generateParamCandidates(
              at,
              area,
              program,
              state,
              hintInts,
              hintStrings,
              depth + 1,
            );
            if (cands.values.length === 0) {
              impossible = true;
              break;
            }
            perArg.push(cands.values.slice(0, 2));
          }
          if (!impossible) {
            let combos: CanonValue[][] = [[]];
            for (const cands of perArg) {
              const next: CanonValue[][] = [];
              for (const prefix of combos) {
                for (const c of cands) {
                  next.push([...prefix, c]);
                  if (next.length >= 4) break;
                }
                if (next.length >= 4) break;
              }
              combos = next;
            }
            for (const args of combos) {
              out.push({ kind: 'union', typeName: u.name, variant, ordinal, args });
            }
          }
        }
        ordinal++;
      }
      return { values: filterValid(out), truncated: true };
    }
    default:
      return { values: [], truncated: true };
  }
}

function buildActionArgTuples(
  actionEntry: Extract<CallableEntry, { kind: 'action' }>,
  area: AreaEnv,
  program: ProgramEnv,
  state: RuntimeState,
  limit = ACTION_ARG_TUPLE_LIMIT,
): { readonly tuples: readonly (readonly CanonValue[])[]; readonly exhaustive: boolean } {
  if (actionEntry.params.length === 0) return { tuples: [[]], exhaustive: true };
  const hintInts = new Set<bigint>();
  const hintStrings = new Set<string>();
  for (const r of actionEntry.decl.requires) collectExprLiterals(r, hintInts, hintStrings);
  for (const r of actionEntry.decl.refuses) collectExprLiterals(r.condition, hintInts, hintStrings);
  for (const p of actionEntry.params) {
    if (p.type.kind === 'refined_alias') {
      collectExprLiterals(p.type.where, hintInts, hintStrings);
    } else if (p.type.kind === 'refined' && p.type.base === 'int') {
      hintInts.add(BigInt(p.type.min));
      hintInts.add(BigInt(p.type.max));
    }
  }

  let exhaustive = true;
  const perParam: (readonly CanonValue[])[] = [];
  for (const p of actionEntry.params) {
    const cands = generateParamCandidates(p.type, area, program, state, hintInts, hintStrings);
    if (cands.truncated) exhaustive = false;
    if (cands.values.length === 0) {
      return { tuples: [], exhaustive: !cands.truncated };
    }
    if (actionEntry.params.length >= 3 && cands.values.length > 4) {
      exhaustive = false;
      perParam.push(cands.values.slice(0, 4));
    } else {
      perParam.push(cands.values);
    }
  }

  let tuples: CanonValue[][] = [[]];
  for (const cands of perParam) {
    const next: CanonValue[][] = [];
    let hitLimit = false;
    for (const prefix of tuples) {
      for (const c of cands) {
        if (next.length >= limit) {
          exhaustive = false;
          hitLimit = true;
          break;
        }
        next.push([...prefix, c]);
      }
      if (hitLimit) break;
    }
    tuples = next;
  }
  return { tuples, exhaustive };
}

function fingerprintRuntimeState(state: RuntimeState): string {
  const parts: string[] = [];
  const stateKeys = [...state.state.keys()].sort();
  for (const k of stateKeys) {
    parts.push(`S:${k}=${formatCanonValue(state.state.get(k)!)}`);
  }
  const entNames = [...state.entities.keys()].sort();
  for (const ent of entNames) {
    const pool = state.entities.get(ent)!;
    const ids = [...pool.live.keys()].sort((a, b) => a - b);
    const idStrs: string[] = [];
    for (const id of ids) {
      const fMap = pool.live.get(id)!;
      const fStrs = [...fMap.keys()]
        .sort()
        .map((fn) => `${fn}:${formatCanonValue(fMap.get(fn)!)}`)
        .join(',');
      idStrs.push(`${id}{${fStrs}}`);
    }
    parts.push(`E:${ent}[${idStrs.join(';')}]`);
  }
  return parts.join('|');
}

export function checkDeadActions(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
  const actions: Extract<CallableEntry, { kind: 'action' }>[] = [];
  for (const c of area.callables.values()) {
    if (c.kind === 'action') actions.push(c);
  }
  if (actions.length === 0) return;

  const init = createRuntimeInitialState(area, program);
  if ('error' in init) return;

  const MAX_DEPTH = 10;
  const MAX_STATES = 512;
  const visited = new Set<string>();
  const enabledActions = new Set<string>();
  const actionExhaustive = new Map<string, boolean>();
  for (const act of actions) {
    actionExhaustive.set(act.name, true);
  }
  let bfsExhaustive = true;

  for (const act of actions) {
    if (act.decl.requires.some((r) => exprUsesExternalBindsFn(r, area, program))) {
      enabledActions.add(act.name);
    }
  }
  if (enabledActions.size === actions.length) return;

  const queue: { readonly state: RuntimeState; readonly depth: number }[] = [
    { state: init.state, depth: 0 },
  ];
  visited.add(fingerprintRuntimeState(init.state));

  let head = 0;
  while (head < queue.length && enabledActions.size < actions.length) {
    const { state, depth } = queue[head++]!;

    for (const act of actions) {
      const { tuples: argTuples, exhaustive: argsExhaustive } = buildActionArgTuples(
        act,
        area,
        program,
        state,
      );
      if (!argsExhaustive) {
        actionExhaustive.set(act.name, false);
        bfsExhaustive = false;
      }
      for (const args of argTuples) {
        const res = runRuntimeAction(act, args, state, area, program);
        if (res.status === 'error') {
          // Runtime execution passed all `requires` guards before failing (`1 div state.n`, etc.).
          enabledActions.add(act.name);
          continue;
        }
        if (res.status === 'refused') {
          enabledActions.add(act.name);
          continue;
        }
        if (res.status === 'ok') {
          enabledActions.add(act.name);
          const fp = fingerprintRuntimeState(res.nextState);
          if (!visited.has(fp)) {
            if (depth < MAX_DEPTH && visited.size < MAX_STATES) {
              visited.add(fp);
              queue.push({ state: res.nextState, depth: depth + 1 });
            } else {
              bfsExhaustive = false;
            }
          }
          if (enabledActions.size === actions.length) break;
        }
      }
      if (enabledActions.size === actions.length) break;
    }
  }

  for (const act of actions) {
    if (!enabledActions.has(act.name)) {
      const isExhaustive = bfsExhaustive && (actionExhaustive.get(act.name) ?? false);
      if (isExhaustive) {
        addDiag(
          diags,
          'E405',
          area.file,
          act.span,
          `Action "${act.name}" is never enabled within reachable BFS depth ${MAX_DEPTH} (${visited.size} state(s) explored).`,
          {
            area: area.areaName,
            because: act.decl.because.value,
          },
        );
      } else {
        addDiag(
          diags,
          'W412',
          area.file,
          act.span,
          `Action "${act.name}" was not enabled within bounded heuristic search (depth ${MAX_DEPTH}, ${visited.size} state(s)); cannot prove deadness.`,
          {
            severity: 'warning',
            area: area.areaName,
            because: act.decl.because.value,
          },
        );
      }
    }
  }
}

export { compareCanonValues, canonValueEquals };
