/**
 * Pure coverage witness cache, deterministic law guard fingerprinting, and
 * order-preserving delta-debugging trace shrinker. Zero Node/Bun/TypeScript imports.
 */

import { witnessCacheVerdict } from '../canon_core.rules.canon.ts';
import type { WitnessCacheStatus } from '../canon_core.types.canon.ts';
import type { ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { StateOrigin } from '../law-obligations.ts';
import { unwrapTopImplies } from '../ir/temporal.ts';
import type { IrAction, IrArea, IrEffect, IrExpr, IrLaw, IrOutcome, IrPat, IrPreEffect, IrQuantItem, IrQuery, IrRule } from '../ir/types.ts';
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

interface FingerprintContext {
  readonly refs: Set<string>;
  readonly typeDefs: Map<string, unknown>;
  readonly seenTypes: Set<string>;
}

function stripAstNodeForHash(node: unknown): unknown {
  if (typeof node === 'bigint') return { $int: node.toString() };
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(stripAstNodeForHash);
  const rec = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(rec).sort()) {
    if (k === 'span' || rec[k] === undefined) continue;
    out[k] = stripAstNodeForHash(rec[k]);
  }
  return out;
}

function stableTypeSig(t: SemType, ctx?: FingerprintContext): string {
  switch (t.kind) {
    case 'decimal': return `decimal(${t.precision},${t.scale})`;
    case 'refined':
      return `refined(${t.base},${t.min},${t.max},${t.alphabet ?? ''},${t.format ?? ''},${t.sample !== undefined ? t.sample.join('\0') : ''})`;
    case 'enum': case 'lattice': case 'record': case 'union': case 'atom': case 'entity': case 'opaque':
      return `${t.kind}:${t.area}.${t.name}`;
    case 'subset':
      return `subset:${t.area}.${t.name}[${t.parentEnum.area}.${t.parentEnum.name}:{${[...t.members].sort().join(',')}}]`;
    case 'refined_alias': {
      const key = `${t.area}.${t.name}`;
      if (ctx !== undefined && !ctx.seenTypes.has(key)) {
        ctx.seenTypes.add(key);
        ctx.typeDefs.set(key, {
          b: stableTypeSig(t.base, ctx),
          w: stripAstNodeForHash(t.where),
        });
      }
      return `alias:${key}`;
    }
    case 'option': case 'list': case 'set': case 'interval': return `${t.kind}(${stableTypeSig(t.elem, ctx)})`;
    case 'result': return `result(${stableTypeSig(t.ok, ctx)},${stableTypeSig(t.err, ctx)})`;
    case 'map': return `map(${stableTypeSig(t.key, ctx)},${stableTypeSig(t.value, ctx)})`;
    case 'tuple': return `tuple(${t.elems.map(el => stableTypeSig(el, ctx)).join(',')})`;
    default: return t.kind;
  }
}

function addRef(ctx: FingerprintContext, kind: string, area: string | undefined, name: string, fallbackArea: string): void {
  const effArea = area !== undefined && area.length > 0 ? area : fallbackArea;
  ctx.refs.add(`${kind}:${effArea}:${name}`);
}

function stripIrPatForHash(pat: IrPat, ctx: FingerprintContext): unknown {
  switch (pat.kind) {
    case 'paren': return stripIrPatForHash(pat.inner, ctx);
    case 'wildcard': case 'none': return { k: pat.kind };
    case 'bool': return { k: 'bool', v: pat.value };
    case 'in_subset': return { k: 'in_subset', s: stableTypeSig(pat.subset, ctx) };
    case 'binder': return { k: 'binder', n: pat.name, ...(pat.subset ? { s: stableTypeSig(pat.subset, ctx) } : {}) };
    case 'some': case 'ok': case 'err': return { k: pat.kind, i: stripIrPatForHash(pat.inner, ctx) };
    case 'set': return { k: 'set', items: [...pat.items].sort() };
    case 'tuple': return { k: 'tuple', els: pat.elements.map(el => stripIrPatForHash(el, ctx)) };
    case 'record': return { k: 'record', t: pat.typeName ?? '', f: pat.fieldPats.map(fp => [fp.name, stripIrPatForHash(fp.pattern, ctx)]) };
    case 'variant': return { k: 'variant', t: pat.typeName ?? '', v: pat.variantName, a: pat.args.map(a => stripIrPatForHash(a, ctx)) };
    case 'any_of': return { k: 'any_of', i: pat.items.map(it => stripIrPatForHash(it, ctx)) };
  }
}

function stripIrExprForHash(expr: IrExpr, ctx: FingerprintContext, ownerArea: string): unknown {
  const h = (e: IrExpr): unknown => stripIrExprForHash(e, ctx, ownerArea);
  stableTypeSig(expr.type, ctx);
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
    case 'let':
      return {
        k: 'let',
        n: expr.name,
        ...(expr.declaredType ? { dt: stableTypeSig(expr.declaredType, ctx) } : {}),
        v: h(expr.value),
        b: h(expr.body),
      };
    case 'match':
      return { k: 'match', bp: expr.byPriority, s: h(expr.scrutinee), a: expr.arms.map(arm => [stripIrPatForHash(arm.pattern, ctx), h(arm.expr)]) };
    case 'call':
      addRef(ctx, expr.target.kind, expr.target.area, expr.target.name, ownerArea);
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

function stripOutcomeForHash(o: IrOutcome, ctx: FingerprintContext, ownerArea: string): unknown {
  return o.kind === 'hole' ? { k: 'hole', q: o.question ?? '' } : { k: 'expr', e: stripIrExprForHash(o.expr, ctx, ownerArea) };
}

function stripPreEffectForHash(pe: IrPreEffect, ctx: FingerprintContext, ownerArea: string): unknown {
  const h = (e: IrExpr): unknown => stripIrExprForHash(e, ctx, ownerArea);
  switch (pe.kind) {
    case 'let_expr':
      return { k: 'let_expr', n: pe.name, t: stableTypeSig(pe.type, ctx), v: h(pe.value), ...(pe.declaredType ? { dt: stableTypeSig(pe.declaredType, ctx) } : {}) };
    case 'create':
      return { k: 'create', n: pe.name, ea: pe.entityArea, en: pe.entityName, f: pe.fields.map(fi => [fi.name, stableTypeSig(fi.fieldType, ctx), h(fi.value)]), ...(pe.when ? { w: h(pe.when) } : {}) };
    case 'create_each':
      return { k: 'create_each', n: pe.name, i: pe.item, it: h(pe.iter), ck: pe.collectionKind, en: pe.entityName, f: pe.fields.map(fi => [fi.name, stableTypeSig(fi.fieldType, ctx), h(fi.value)]) };
    case 'choose':
      return { k: 'choose', n: pe.name, b: pe.binderName, t: stableTypeSig(pe.itemType, ctx), d: pe.domain.kind === 'type' ? stableTypeSig(pe.domain.domainType, ctx) : h(pe.domain.iter), ...(pe.where ? { w: h(pe.where) } : {}) };
    case 'refuse':
      return { k: 'refuse', c: h(pe.condition), e: h(pe.errorExpr) };
  }
}

function stripEffectForHash(ef: IrEffect, ctx: FingerprintContext, ownerArea: string): unknown {
  const h = (e: IrExpr): unknown => stripIrExprForHash(e, ctx, ownerArea);
  switch (ef.kind) {
    case 'assign_state': return { k: 'asg_s', f: ef.field, t: stableTypeSig(ef.fieldType, ctx), v: h(ef.value) };
    case 'assign_entity': return { k: 'asg_e', tv: ef.targetVar, en: ef.entityName, f: ef.field, t: stableTypeSig(ef.fieldType, ctx), v: h(ef.value) };
    case 'destroy': return { k: 'destroy', tv: ef.targetVar, en: ef.entityName };
    case 'block': return { k: 'block', b: ef.bindings.map(bi => [bi.name, stableTypeSig(bi.type, ctx), h(bi.value)]), e: ef.effects.map(x => stripEffectForHash(x, ctx, ownerArea)) };
    case 'if': return { k: 'if', c: h(ef.condition), t: ef.thenEffects.map(x => stripEffectForHash(x, ctx, ownerArea)), e: (ef.elseEffects ?? []).map(x => stripEffectForHash(x, ctx, ownerArea)) };
    case 'for_each': return { k: 'for_each', i: ef.item, ea: ef.entityArea, en: ef.entityName, w: ef.where ? h(ef.where) : null, e: ef.effects.map(x => stripEffectForHash(x, ctx, ownerArea)) };
    case 'for_each_in': return { k: 'for_each_in', i: ef.item, t: stableTypeSig(ef.itemType, ctx), it: h(ef.iter), e: ef.effects.map(x => stripEffectForHash(x, ctx, ownerArea)) };
    case 'ghost_block': return { k: 'ghost_block', e: ef.effects.map(x => stripEffectForHash(x, ctx, ownerArea)) };
    case 'hole': return { k: 'hole', q: ef.question ?? '' };
  }
}

function stripRuleForHash(r: IrRule, ctx: FingerprintContext): unknown {
  return {
    k: r.sourceKind,
    p: r.purity,
    bp: r.byPriority,
    params: r.params.map(p => [p.name, stableTypeSig(p.type, ctx)]),
    rt: stableTypeSig(r.returnType, ctx),
    body: r.body.kind === 'expr'
      ? { k: 'expr', e: stripIrExprForHash(r.body.expr, ctx, r.area) }
      : {
          k: 'cases',
          skips: r.body.skips.map(s => stripIrExprForHash(s.condition, ctx, r.area)),
          branches: r.body.branches.map(b => ({
            pats: (b.patterns ?? []).map(p => stripIrPatForHash(p, ctx)),
            cond: b.condition ? stripIrExprForHash(b.condition, ctx, r.area) : null,
            out: stripOutcomeForHash(b.outcome, ctx, r.area),
          })),
          other: r.body.otherwise ? stripOutcomeForHash(r.body.otherwise, ctx, r.area) : null,
        },
  };
}

function stripQueryForHash(q: IrQuery, ctx: FingerprintContext): unknown {
  return {
    k: 'query',
    params: q.params.map(p => [p.name, stableTypeSig(p.type, ctx)]),
    rt: stableTypeSig(q.returnType, ctx),
    et: stableTypeSig(q.errorType, ctx),
    req: q.requires.map(e => stripIrExprForHash(e, ctx, q.area)),
    pre: q.preEffects.map(pe => stripPreEffectForHash(pe, ctx, q.area)),
    ret: q.returnExpr ? stripIrExprForHash(q.returnExpr, ctx, q.area) : null,
  };
}

function stripActionForHash(a: IrAction, ctx: FingerprintContext): unknown {
  return {
    k: 'action',
    env: a.isEnv,
    params: a.params.map(p => [p.name, stableTypeSig(p.type, ctx)]),
    rt: stableTypeSig(a.returnType, ctx),
    et: stableTypeSig(a.errorType, ctx),
    req: a.requires.map(e => stripIrExprForHash(e, ctx, a.area)),
    pre: a.preEffects.map(pe => stripPreEffectForHash(pe, ctx, a.area)),
    cr: a.createdEntities,
    hc: a.hasChoose,
    eff: a.effects.map(ef => stripEffectForHash(ef, ctx, a.area)),
    ret: a.returnExpr ? stripIrExprForHash(a.returnExpr, ctx, a.area) : null,
  };
}

function stripQuantForHash(q: IrQuantItem, ctx: FingerprintContext, ownerArea: string): unknown {
  if (q.kind === 'vars') {
    return {
      k: 'vars',
      d: q.domainKind,
      n: q.names,
      t: stableTypeSig(q.varType, ctx),
      ...(q.permExpr ? { p: stripIrExprForHash(q.permExpr, ctx, ownerArea) } : {}),
    };
  }
  if (q.actionName !== undefined) addRef(ctx, 'action', q.actionArea, q.actionName, ownerArea);
  for (const tgt of q.targets ?? []) addRef(ctx, tgt.kind, tgt.area, tgt.name, ownerArea);
  return {
    k: 'step',
    a: q.actionArea ?? '',
    n: q.actionName ?? '',
    args: (q.args ?? []).map(ar => [ar.name, ar.paramName, stableTypeSig(ar.type, ctx)]),
    targets: (q.targets ?? []).map(t => [t.kind, t.area, t.name, stableTypeSig(t.resultType, ctx)]),
    rv: q.resultVar ?? '',
    rt: q.resultType ? stableTypeSig(q.resultType, ctx) : '',
  };
}

function resolveIrAreaByName(areaName: string, irArea: IrArea, program?: ProgramEnv): IrArea | undefined {
  if (areaName === irArea.areaName || areaName.length === 0) return irArea;
  if (program === undefined) return undefined;
  const env = program.areas.get(areaName);
  return env !== undefined ? getOrLowerArea(env, program) : undefined;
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
 * antecedent/consequent structure, and transitively referenced local/imported
 * rule, grid, query, action, effect, and type-refinement definitions.
 * Comments and whitespace do not affect the fingerprint.
 */
export function computeLawGuardFingerprint(irLaw: IrLaw, irArea?: IrArea, program?: ProgramEnv): string {
  const ctx: FingerprintContext = { refs: new Set(), typeDefs: new Map(), seenTypes: new Set() };
  const ownerArea = irArea?.areaName ?? irLaw.area;
  const topImp = unwrapTopImplies(irLaw.body);
  const basePayload = {
    mode: irLaw.mode,
    inductive: irLaw.inductive,
    steps: irLaw.steps ?? null,
    adapters: [...irLaw.adapters].sort(),
    tagTargets: [...irLaw.tagTargets].sort(),
    quantifiers: irLaw.quantifiers.map(q => stripQuantForHash(q, ctx, ownerArea)),
    where: irLaw.where !== undefined ? stripIrExprForHash(irLaw.where, ctx, ownerArea) : null,
    antecedent: topImp !== null ? stripIrExprForHash(topImp.antecedent, ctx, ownerArea) : null,
    consequent: stripIrExprForHash(topImp !== null ? topImp.consequent : irLaw.body, ctx, ownerArea),
    areaScope: irArea !== undefined ? irArea.areaName : '',
  };

  const defBodies: Record<string, unknown> = {};
  if (irArea !== undefined) {
    const visitedDefs = new Set<string>();
    const pending = [...ctx.refs];
    while (pending.length > 0) {
      const refKey = pending.shift()!;
      if (visitedDefs.has(refKey)) continue;
      visitedDefs.add(refKey);
      const sep1 = refKey.indexOf(':');
      const sep2 = refKey.indexOf(':', sep1 + 1);
      const rKind = refKey.slice(0, sep1);
      const rArea = refKey.slice(sep1 + 1, sep2);
      const rName = refKey.slice(sep2 + 1);
      const targetArea = resolveIrAreaByName(rArea, irArea, program);
      if (targetArea === undefined) continue;
      const before = ctx.refs.size;
      if (rKind === 'rule' || rKind === 'grid') {
        const rule = targetArea.rulesByName.get(rName);
        if (rule !== undefined) defBodies[refKey] = stripRuleForHash(rule, ctx);
      } else if (rKind === 'query') {
        const query = targetArea.queriesByName.get(rName);
        if (query !== undefined) defBodies[refKey] = stripQueryForHash(query, ctx);
      } else if (rKind === 'action') {
        const action = targetArea.actions.find(a => a.name === rName);
        if (action !== undefined) defBodies[refKey] = stripActionForHash(action, ctx);
      }
      if (ctx.refs.size > before) {
        for (const r of ctx.refs) if (!visitedDefs.has(r)) pending.push(r);
      }
    }
  }

  const typeDefs: Record<string, unknown> = {};
  for (const [k, v] of ctx.typeDefs) typeDefs[k] = v;
  const payload = { ...basePayload, refs: [...ctx.refs].sort(), defBodies, typeDefs };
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
  const verdict: WitnessCacheStatus = witnessCacheVerdict(true, w.guardFingerprint === expectedFingerprint, true);
  return verdict === 'cache_fresh' ? 'fresh' : 'stale_spec';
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
