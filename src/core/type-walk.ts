import { unwrapType, type SemType } from './types-core.ts';

export interface TypeWalkOptions {
  readonly unwrap?: boolean;
  readonly enterNamedRecord?: boolean;
  readonly enterUnion?: boolean;
  readonly enterEntity?: boolean;
}

type WalkDecision = 'stop' | 'skip_children' | 'continue';

function walkSemType(t: SemType, decide: (node: SemType) => WalkDecision, options: TypeWalkOptions, cycleStack: Set<string>): boolean {
  const u = options.unwrap === true ? unwrapType(t) : t;
  const action = decide(u);
  if (action === 'stop') return true;
  if (action === 'skip_children') return false;

  switch (u.kind) {
    case 'error':
    case 'never':
    case 'unit':
    case 'bool':
    case 'int':
    case 'decimal':
    case 'timestamp':
    case 'duration':
    case 'string':
    case 'bytes':
    case 'refined':
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'opaque':
    case 'type_param':
    case 'state':
    case 'any_result':
    case 'atom':
      return false;
    case 'tuple':
      return u.elems.some(el => walkSemType(el, decide, options, cycleStack));
    case 'refined_alias':
      return walkSemType(u.base, decide, options, cycleStack);
    case 'option':
    case 'set':
    case 'list':
    case 'interval':
      return walkSemType(u.elem, decide, options, cycleStack);
    case 'result':
      return walkSemType(u.ok, decide, options, cycleStack) || walkSemType(u.err, decide, options, cycleStack);
    case 'map':
      return walkSemType(u.key, decide, options, cycleStack) || walkSemType(u.value, decide, options, cycleStack);
    case 'entity': {
      if (options.enterEntity !== true) return false;
      const key = `entity:${u.area}::${u.name}`;
      if (cycleStack.has(key)) return false;
      cycleStack.add(key);
      for (const fi of u.fields.values()) {
        if (walkSemType(fi.type, decide, options, cycleStack)) {
          cycleStack.delete(key);
          return true;
        }
      }
      cycleStack.delete(key);
      return false;
    }
    case 'record': {
      if (u.name !== undefined && options.enterNamedRecord === false) return false;
      const key = u.name !== undefined ? `rec:${u.area ?? ''}::${u.name}` : undefined;
      if (key !== undefined) {
        if (cycleStack.has(key)) return false;
        cycleStack.add(key);
      }
      for (const ft of u.fields.values()) {
        if (walkSemType(ft, decide, options, cycleStack)) {
          if (key !== undefined) cycleStack.delete(key);
          return true;
        }
      }
      if (
        u.restField !== undefined &&
        (walkSemType(u.restField.keyType, decide, options, cycleStack) || walkSemType(u.restField.valueType, decide, options, cycleStack))
      ) {
        if (key !== undefined) cycleStack.delete(key);
        return true;
      }
      if (key !== undefined) cycleStack.delete(key);
      return false;
    }
    case 'union': {
      if (options.enterUnion === false) return false;
      const key = `union:${u.area}::${u.name}`;
      if (cycleStack.has(key)) return false;
      cycleStack.add(key);
      for (const args of u.variants.values()) {
        for (const arg of args) {
          if (walkSemType(arg, decide, options, cycleStack)) {
            cycleStack.delete(key);
            return true;
          }
        }
      }
      cycleStack.delete(key);
      return false;
    }
  }
}

/** Cycle-safe predicate search over nested `SemType` nodes. */
export function someSemType(t: SemType, predicate: (node: SemType) => boolean, options: TypeWalkOptions = {}): boolean {
  return walkSemType(t, n => (predicate(n) ? 'stop' : 'continue'), options, new Set());
}

/** Visits each distinct reachable `SemType` object once. */
export function forEachSemType(t: SemType, visitor: (node: SemType) => void, options: TypeWalkOptions = {}): void {
  const seen = new Set<SemType>();
  walkSemType(
    t,
    n => {
      if (seen.has(n)) return 'skip_children';
      seen.add(n);
      visitor(n);
      return 'continue';
    },
    options,
    new Set(),
  );
}

export function containsEntityType(t: SemType): boolean {
  return someSemType(t, n => n.kind === 'entity');
}

export function containsNeverType(t: SemType): boolean {
  return someSemType(t, n => n.kind === 'never', { enterNamedRecord: false, enterUnion: false });
}

/** Returns `Result<returnType, errorType>` when fallible, or `returnType` when infallible (`never`). */
export function callableOutcomeType(entry: { readonly returnType: SemType; readonly errorType: SemType }): SemType {
  return entry.errorType.kind !== 'never' ? { kind: 'result', ok: entry.returnType, err: entry.errorType } : entry.returnType;
}
