/**
 * Pure coverage witness cache, deterministic law guard fingerprinting, and
 * order-preserving delta-debugging trace shrinker. Zero Node/Bun/TypeScript imports.
 */

import type { StateOrigin } from '../law-obligations.ts';
import { unwrapTopImplies } from '../ir/temporal.ts';
import type { IrArea, IrExpr, IrLaw, IrPat, IrQuantItem } from '../ir/types.ts';
import type { SemType } from '../types.ts';
import { parseCanonicalTraceJson, type CanonicalTrace } from './witness-replay.ts';

export interface CoverageWitnessFile {
  readonly version: 1;
  readonly kind: 'coverage' | 'failure';
  readonly obligationId: string;
  readonly area: string;
  readonly law: string;
  readonly mode: IrLaw['mode'];
  readonly adapter?: string;
  readonly stateOrigin: StateOrigin;
  readonly guardFingerprint: string;
  readonly seed: number;
  readonly pureArgs?: readonly unknown[];
  readonly trace?: CanonicalTrace;
  readonly missingStepIndex?: number;
  readonly guardStepIndex?: number;
  readonly minimalityVerified?: boolean;
  readonly inputsFingerprint?: string;
}

/** Dual 32-bit FNV-1a hash formatted as a deterministic 16-hex-char string (`v1:<h1h2>`). */
function dualFnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ch ^ ((i & 0xff) + 0x55), 0x01000193) >>> 0;
  }
  return `v1:${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function stableTypeSig(t: SemType): string {
  switch (t.kind) {
    case 'decimal': return `decimal(${t.precision},${t.scale})`;
    case 'refined': return `refined(${t.base},${t.min},${t.max})`;
    case 'enum': case 'lattice': case 'record': case 'union': case 'atom': case 'entity': case 'opaque':
      return `${t.kind}:${t.area}.${t.name}`;
    case 'subset': return `subset:${t.area}.${t.name}`;
    case 'refined_alias': return `alias:${t.area}.${t.name}`;
    case 'option': case 'list': case 'set': case 'interval': return `${t.kind}(${stableTypeSig(t.elem)})`;
    case 'result': return `result(${stableTypeSig(t.ok)},${stableTypeSig(t.err)})`;
    case 'map': return `map(${stableTypeSig(t.key)},${stableTypeSig(t.value)})`;
    case 'tuple': return `tuple(${t.elems.map(stableTypeSig).join(',')})`;
    default: return t.kind;
  }
}

function stripIrPatForHash(pat: IrPat): unknown {
  switch (pat.kind) {
    case 'paren': return stripIrPatForHash(pat.inner);
    case 'wildcard': case 'none': return { k: pat.kind };
    case 'bool': return { k: 'bool', v: pat.value };
    case 'in_subset': return { k: 'in_subset', s: stableTypeSig(pat.subset) };
    case 'binder': return { k: 'binder', n: pat.name, ...(pat.subset ? { s: stableTypeSig(pat.subset) } : {}) };
    case 'some': case 'ok': case 'err': return { k: pat.kind, i: stripIrPatForHash(pat.inner) };
    case 'set': return { k: 'set', items: [...pat.items].sort() };
    case 'tuple': return { k: 'tuple', els: pat.elements.map(stripIrPatForHash) };
    case 'record': return { k: 'record', t: pat.typeName ?? '', f: pat.fieldPats.map(fp => [fp.name, stripIrPatForHash(fp.pattern)]) };
    case 'variant': return { k: 'variant', t: pat.typeName ?? '', v: pat.variantName, a: pat.args.map(stripIrPatForHash) };
    case 'any_of': return { k: 'any_of', i: pat.items.map(stripIrPatForHash) };
  }
}

function stripIrExprForHash(expr: IrExpr, refs: Set<string>): unknown {
  const h = (e: IrExpr): unknown => stripIrExprForHash(e, refs);
  switch (expr.kind) {
    case 'paren': return h(expr.inner);
    case 'labeled': return h(expr.expr);
    case 'unit': case 'none': case 'self': case 'unchanged_all': return { k: expr.kind };
    case 'bool': return { k: 'bool', v: expr.value };
    case 'int': return { k: 'int', v: expr.value.toString() };
    case 'decimal': return { k: 'dec', m: expr.mantissa.toString(), s: expr.scale };
    case 'string': return { k: 'str', v: expr.value };
    case 'local': return { k: 'loc', n: expr.name };
    case 'state_field': return { k: 'sf', a: expr.area, f: expr.field };
    case 'field': return { k: 'fld', t: h(expr.target), f: expr.field };
    case 'tuple_proj': return { k: 'tproj', t: h(expr.target), i: expr.index };
    case 'unary': return { k: 'un', op: expr.op, x: h(expr.operand) };
    case 'binary': return { k: 'bin', op: expr.op, l: h(expr.left), r: h(expr.right) };
    case 'if': return { k: 'if', c: h(expr.cond), t: h(expr.thenExpr), e: h(expr.elseExpr) };
    case 'let': return { k: 'let', n: expr.name, v: h(expr.value), b: h(expr.body) };
    case 'match':
      return { k: 'match', bp: expr.byPriority, s: h(expr.scrutinee), a: expr.arms.map(arm => [stripIrPatForHash(arm.pattern), h(arm.expr)]) };
    case 'call':
      refs.add(`${expr.target.kind}:${expr.target.area ?? ''}:${expr.target.name}`);
      return { k: 'call', tk: expr.target.kind, ta: expr.target.area ?? '', tn: expr.target.name, a: expr.args.map(h) };
    case 'builtin': return { k: 'bi', n: expr.name, a: expr.args.map(h) };
    case 'ctor_ref': return { k: 'ctor', ck: expr.ctorKind, t: expr.typeName, m: expr.memberOrVariant, o: expr.ordinal };
    case 'type_ref': return { k: 'tref', a: expr.area, n: expr.name };
    case 'record_lit': return { k: 'rlit', t: expr.typeName ?? '', f: expr.fields.map(fi => [fi.name, h(fi.value)]) };
    case 'record_update': return { k: 'rupd', t: h(expr.target), f: expr.fields.map(fi => [fi.name, h(fi.value)]) };
    case 'set_lit': case 'list_lit': case 'tuple_lit': return { k: expr.kind, e: expr.elements.map(h) };
    case 'map_of':
      return {
        k: 'map_of',
        e: expr.entries.map(en => [h(en.key), h(en.value)]),
        ...(expr.comp !== undefined
          ? { c: { i: expr.comp.item, k: h(expr.comp.key), v: h(expr.comp.value), it: h(expr.comp.iter), w: expr.comp.where ? h(expr.comp.where) : null } }
          : {}),
      };
    case 'set_comp': case 'list_comp':
      return { k: expr.kind, i: expr.item, e: h(expr.expr), it: h(expr.iter), w: expr.where ? h(expr.where) : null };
    case 'quantified': return { k: 'q', q: expr.quantifier, i: expr.item, it: h(expr.iter), b: h(expr.body) };
    case 'closure': return { k: 'cls', inc: expr.inclusive, i: expr.item, r: h(expr.roots), s: h(expr.step) };
    case 'terminal': return { k: 'term', i: expr.item, st: h(expr.start), sp: h(expr.step), mh: expr.maxHops ?? null };
    case 'join_over': return { k: 'join', i: expr.item, it: h(expr.iter), b: h(expr.body) };
    case 'combinator':
      return {
        k: 'comb',
        c: expr.combinator,
        l: h(expr.list),
        i: expr.itemParam,
        a: expr.accParam ?? '',
        init: expr.init !== undefined ? h(expr.init) : null,
        b: h(expr.body),
        sk: (expr.sortKeys ?? []).map(s => [s.direction, h(s.expr)]),
      };
    case 'hole': return { k: 'hole', q: expr.question ?? '' };
    case 'unresolved': return { k: 'unres', s: expr.segments };
  }
}

function stripQuantForHash(q: IrQuantItem, refs: Set<string>): unknown {
  if (q.kind === 'vars') {
    return { k: 'vars', d: q.domainKind, n: q.names, t: stableTypeSig(q.varType), ...(q.permExpr ? { p: stripIrExprForHash(q.permExpr, refs) } : {}) };
  }
  if (q.actionName !== undefined) refs.add(`action:${q.actionArea ?? ''}:${q.actionName}`);
  for (const tgt of q.targets ?? []) refs.add(`${tgt.kind}:${tgt.area}:${tgt.name}`);
  return {
    k: 'step',
    a: q.actionArea ?? '',
    n: q.actionName ?? '',
    args: (q.args ?? []).map(ar => [ar.name, ar.paramName, stableTypeSig(ar.type)]),
    targets: (q.targets ?? []).map(t => [t.kind, t.area, t.name, stableTypeSig(t.resultType)]),
    rv: q.resultVar ?? '',
    rt: q.resultType ? stableTypeSig(q.resultType) : '',
  };
}

function canonicalizeForJson(value: unknown): unknown {
  if (typeof value === 'bigint') return { $int: value.toString() };
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeForJson);
  const rec = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(rec).sort()) {
    if (rec[k] !== undefined) out[k] = canonicalizeForJson(rec[k]);
  }
  return out;
}

/**
 * Pure deterministic semantic fingerprint of a law's guard, quantifiers, mode,
 * antecedent/consequent structure, and referenced action/rule names.
 * Comments and whitespace do not affect the fingerprint.
 * When `irArea` is supplied, its name scopes `areaScope` (referenced rule bodies are not hashed).
 */
export function computeLawGuardFingerprint(irLaw: IrLaw, irArea?: IrArea): string {
  const refs = new Set<string>();
  const topImp = unwrapTopImplies(irLaw.body);
  const payload = {
    mode: irLaw.mode,
    inductive: irLaw.inductive,
    steps: irLaw.steps ?? null,
    adapters: [...irLaw.adapters].sort(),
    tagTargets: [...irLaw.tagTargets].sort(),
    quantifiers: irLaw.quantifiers.map(q => stripQuantForHash(q, refs)),
    where: irLaw.where !== undefined ? stripIrExprForHash(irLaw.where, refs) : null,
    antecedent: topImp !== null ? stripIrExprForHash(topImp.antecedent, refs) : null,
    consequent: stripIrExprForHash(topImp !== null ? topImp.consequent : irLaw.body, refs),
    refs: [...refs].sort(),
    areaScope: irArea !== undefined ? irArea.areaName : '',
  };
  return dualFnv1aHex(JSON.stringify(canonicalizeForJson(payload)));
}

/** Serializes a `CoverageWitnessFile` to stable canonical JSON. */
export function serializeCoverageWitnessJson(w: CoverageWitnessFile): string {
  return `${JSON.stringify(canonicalizeForJson(w), null, 2)}\n`;
}

/** Strictly parses and validates a `CoverageWitnessFile` JSON payload. */
export function parseCoverageWitnessJson(raw: string, path = '<witness>'): CoverageWitnessFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid coverage witness JSON in "${path}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Coverage witness "${path}" must be a JSON object.`);
  }
  const obj = parsed as Record<string, unknown>;
  const fail = (msg: string): never => {
    throw new Error(`Invalid coverage witness "${path}": ${msg}`);
  };
  if (obj['version'] !== 1) fail(`expected version 1, got ${JSON.stringify(obj['version'])}.`);
  if (obj['kind'] !== 'coverage' && obj['kind'] !== 'failure') fail(`expected kind "coverage" or "failure".`);
  const reqStr = (k: string): string => {
    const v = obj[k];
    if (typeof v !== 'string' || v.length === 0) throw new Error(`Invalid coverage witness "${path}": missing or empty string field "${k}".`);
    return v;
  };
  const mode = reqStr('mode');
  if (mode !== 'pure' && mode !== 'any' && mode !== 'reachable') fail(`invalid mode "${mode}".`);
  const stateOrigin = reqStr('stateOrigin');
  if (stateOrigin !== 'constructed' && stateOrigin !== 'reached') fail(`invalid stateOrigin "${stateOrigin}".`);
  const seed = obj['seed'];
  if (typeof seed !== 'number' || !Number.isInteger(seed)) fail('field "seed" must be an integer.');
  const optNonNegInt = (k: string): number | undefined => {
    const v = obj[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) fail(`field "${k}" must be a non-negative integer.`);
    return v as number;
  };
  if (obj['adapter'] !== undefined && typeof obj['adapter'] !== 'string') fail('field "adapter" must be a string.');
  if (obj['inputsFingerprint'] !== undefined && typeof obj['inputsFingerprint'] !== 'string') fail('field "inputsFingerprint" must be a string.');
  if (obj['pureArgs'] !== undefined && !Array.isArray(obj['pureArgs'])) fail('field "pureArgs" must be an array.');
  if (obj['minimalityVerified'] !== undefined && typeof obj['minimalityVerified'] !== 'boolean') fail('field "minimalityVerified" must be a boolean.');
  const missingStepIndex = optNonNegInt('missingStepIndex');
  const guardStepIndex = optNonNegInt('guardStepIndex');
  const trace = obj['trace'] !== undefined ? parseCanonicalTraceJson(JSON.stringify(obj['trace']), `${path}#trace`) : undefined;
  if (trace !== undefined && guardStepIndex !== undefined && guardStepIndex >= trace.steps.length) {
    fail(`field "guardStepIndex" (${guardStepIndex}) out of bounds for trace of length ${trace.steps.length}.`);
  }
  if (trace !== undefined && missingStepIndex !== undefined && missingStepIndex >= trace.steps.length) {
    fail(`field "missingStepIndex" (${missingStepIndex}) out of bounds for trace of length ${trace.steps.length}.`);
  }
  return {
    version: 1,
    kind: obj['kind'] as 'coverage' | 'failure',
    obligationId: reqStr('obligationId'),
    area: reqStr('area'),
    law: reqStr('law'),
    mode: mode as IrLaw['mode'],
    ...(obj['adapter'] !== undefined ? { adapter: obj['adapter'] as string } : {}),
    stateOrigin: stateOrigin as StateOrigin,
    guardFingerprint: reqStr('guardFingerprint'),
    seed: seed as number,
    ...(obj['pureArgs'] !== undefined ? { pureArgs: obj['pureArgs'] as readonly unknown[] } : {}),
    ...(trace !== undefined ? { trace } : {}),
    ...(missingStepIndex !== undefined ? { missingStepIndex } : {}),
    ...(guardStepIndex !== undefined ? { guardStepIndex } : {}),
    ...(obj['minimalityVerified'] !== undefined ? { minimalityVerified: obj['minimalityVerified'] as boolean } : {}),
    ...(obj['inputsFingerprint'] !== undefined ? { inputsFingerprint: obj['inputsFingerprint'] as string } : {}),
  };
}

/** Checks whether a cached witness matches the expected law guard fingerprint. */
export function checkWitnessCacheFreshness(w: CoverageWitnessFile, expectedFingerprint: string): 'fresh' | 'stale_spec' {
  return w.guardFingerprint === expectedFingerprint ? 'fresh' : 'stale_spec';
}

/** Returns a deterministic, collision-resistant safe filename for an obligation witness. */
export function witnessFileNameForObligation(obligationId: string): string {
  const safe = obligationId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'obligation';
  return `${safe}.${dualFnv1aHex(obligationId).slice(3, 11)}.witness.json`;
}

/** Synchronous order-preserving delta-debugging trace shrinker. */
export function shrinkTraceSync<T>(steps: readonly T[], testFn: (candidate: readonly T[]) => boolean): readonly T[] {
  if (steps.length === 0) return steps;
  if (testFn([])) return [];
  if (!testFn(steps)) return steps;
  let cur: readonly T[] = [...steps];
  for (let chunk = Math.max(1, Math.floor(cur.length / 2)); chunk >= 1 && cur.length > 0; ) {
    let removed = false;
    for (let i = 0; i < cur.length; i += chunk) {
      const candidate = [...cur.slice(0, i), ...cur.slice(i + chunk)];
      if (testFn(candidate)) { cur = candidate; removed = true; i -= chunk; }
    }
    if (!removed) { if (chunk === 1) break; chunk = Math.max(1, Math.floor(chunk / 2)); }
  }
  return cur;
}

/** Async order-preserving delta-debugging trace shrinker preserving `testFn`. */
export async function shrinkTracePreservingPredicate<T>(
  steps: readonly T[],
  testFn: (candidate: readonly T[]) => boolean | Promise<boolean>,
): Promise<readonly T[]> {
  if (steps.length === 0) return steps;
  if (await testFn([])) return [];
  if (!(await testFn(steps))) return steps;
  let cur: readonly T[] = [...steps];
  for (let chunk = Math.max(1, Math.floor(cur.length / 2)); chunk >= 1 && cur.length > 0; ) {
    let removed = false;
    for (let i = 0; i < cur.length; i += chunk) {
      const candidate = [...cur.slice(0, i), ...cur.slice(i + chunk)];
      if (await testFn(candidate)) { cur = candidate; removed = true; i -= chunk; }
    }
    if (!removed) { if (chunk === 1) break; chunk = Math.max(1, Math.floor(chunk / 2)); }
  }
  return cur;
}

/** Returns `true` iff dropping `steps[guardStepIndex]` stops `hitsGuard` from holding. */
export function checkGuardStepNecessity<T>(
  steps: readonly T[],
  guardStepIndex: number,
  hitsGuard: (candidate: readonly T[]) => boolean,
): boolean {
  if (guardStepIndex < 0 || guardStepIndex >= steps.length) return false;
  if (!hitsGuard(steps)) return false;
  return !hitsGuard([...steps.slice(0, guardStepIndex), ...steps.slice(guardStepIndex + 1)]);
}

/** Async counterpart of `checkGuardStepNecessity` for async adapter predicates. */
export async function checkGuardStepNecessityAsync<T>(
  steps: readonly T[],
  guardStepIndex: number,
  hitsGuard: (candidate: readonly T[]) => boolean | Promise<boolean>,
): Promise<boolean> {
  if (guardStepIndex < 0 || guardStepIndex >= steps.length) return false;
  if (!(await hitsGuard(steps))) return false;
  return !(await hitsGuard([...steps.slice(0, guardStepIndex), ...steps.slice(guardStepIndex + 1)]));
}
