/**
 * Language-neutral code-to-`CanonNormNode` e-graph canonicalizer and spec
 * policy shadow detector (`W534` + semantic code `W515`).
 *
 * Pure module: zero `node:*`, `bun:*`, `typescript`, or `src/cli/` imports.
 */

import { classifyPolicyShadow } from '../canon_guardrails.rules.canon.ts';
import type { PolicyShadowVerdict } from '../canon_guardrails.types.canon.ts';
import { buildTokenShingles, multisetJaccard } from '../clone-groups.ts';
import type { CanonConfig } from '../config.ts';
import type { ProgramEnv } from '../env.ts';
import { canonicalizeIrExpr, inlineLocalPureCalls, ruleBodyToExpr } from '../ir/egraph-canon.ts';
import { normKey, normSize, type CanonNormNode } from '../ir/egraph-node.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrExpr } from '../ir/types.ts';
import { toPosixPath } from '../paths.ts';
import { unwrapType, type SemType } from '../types.ts';
import type { CodeExprAst, CodeFnInput } from './code-ast.ts';
import {
  codeExprToNormNode,
  dedupSortNormNodes,
  mkCodeEq,
  mkCodeMemberSet,
  normCodeIdent,
} from './code-egraph-norm.ts';

const MIN_SPEC_POLICY_NODES = 5;
const MIN_DOMAIN_FREE_EXACT_SIZE = 14;
const SHINGLE_SHADOW_THRESHOLD = 0.75;

function resolvePosixRelative(fromFile: string, relSpec: string): string {
  const normSpec = toPosixPath(relSpec);
  if (!normSpec.startsWith('.')) return normSpec;
  const parts = toPosixPath(fromFile).split('/').slice(0, -1);
  for (const seg of normSpec.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (parts.length > 0) parts.pop(); }
    else parts.push(seg);
  }
  return parts.join('/');
}

function stripKnownExt(path: string): string {
  return path.replace(/\.(?:[mc]?[jt]sx?|py|rs)$/, '');
}

function collectVarRoles(
  node: CanonNormNode,
  path: string,
  roles: Map<string, string[]>,
  firstSeen: Map<string, number>,
  keyMemo: WeakMap<CanonNormNode, string>,
): void {
  const erasedKey = (n: CanonNormNode): string => {
    const cached = keyMemo.get(n);
    if (cached !== undefined) return cached;
    const k = paramErasedKey(n);
    keyMemo.set(n, k);
    return k;
  };
  switch (node.kind) {
    case 'leaf': {
      if (!node.tag.startsWith('var:$p')) return;
      if (!firstSeen.has(node.tag)) firstSeen.set(node.tag, firstSeen.size);
      const list = roles.get(node.tag) ?? [];
      list.push(path);
      roles.set(node.tag, list);
      return;
    }
    case 'un':
      collectVarRoles(node.operand, `${path}/u:${node.op}`, roles, firstSeen, keyMemo);
      return;
    case 'assoc':
      for (const it of node.items) {
        collectVarRoles(it, `${path}/a:${node.op}:${erasedKey(it)}`, roles, firstSeen, keyMemo);
      }
      return;
    case 'bin': {
      const isComm = node.op === '==' || node.op === '!=';
      const pk = isComm ? erasedKey(node) : node.op;
      collectVarRoles(node.left, `${path}/b:${pk}:${isComm ? 'c' : 'l'}`, roles, firstSeen, keyMemo);
      collectVarRoles(node.right, `${path}/b:${pk}:${isComm ? 'c' : 'r'}`, roles, firstSeen, keyMemo);
      return;
    }
    case 'member_set':
      collectVarRoles(node.target, `${path}/m:t`, roles, firstSeen, keyMemo);
      for (const m of node.members) collectVarRoles(m, `${path}/m:c`, roles, firstSeen, keyMemo);
      return;
    case 'if':
      collectVarRoles(node.cond, `${path}/i:c`, roles, firstSeen, keyMemo);
      collectVarRoles(node.thenNode, `${path}/i:t`, roles, firstSeen, keyMemo);
      collectVarRoles(node.elseNode, `${path}/i:e`, roles, firstSeen, keyMemo);
      return;
    case 'node':
      node.args.forEach((a, idx) => collectVarRoles(a, `${path}/n:${node.tag}:${idx}`, roles, firstSeen, keyMemo));
      return;
  }
}

function applyVarMap(node: CanonNormNode, map: ReadonlyMap<string, string>): CanonNormNode {
  switch (node.kind) {
    case 'leaf': {
      const mapped = map.get(node.tag);
      return mapped !== undefined ? { kind: 'leaf', tag: mapped } : node;
    }
    case 'un': return { ...node, operand: applyVarMap(node.operand, map) };
    case 'assoc': return { ...node, items: node.items.map(it => applyVarMap(it, map)) };
    case 'bin': return { ...node, left: applyVarMap(node.left, map), right: applyVarMap(node.right, map) };
    case 'member_set': return { ...node, target: applyVarMap(node.target, map), members: node.members.map(m => applyVarMap(m, map)) };
    case 'if': return { kind: 'if', cond: applyVarMap(node.cond, map), thenNode: applyVarMap(node.thenNode, map), elseNode: applyVarMap(node.elseNode, map) };
    case 'node': return { ...node, args: node.args.map(a => applyVarMap(a, map)) };
  }
}

function alphaRenumberNode(node: CanonNormNode): CanonNormNode {
  const roles = new Map<string, string[]>();
  const firstSeen = new Map<string, number>();
  collectVarRoles(node, '', roles, firstSeen, new WeakMap());
  if (roles.size === 0) return node;
  const sorted = [...roles.entries()]
    .map(([tag, rList]) => ({ tag, sig: [...rList].sort().join('|'), first: firstSeen.get(tag) ?? 0 }))
    .sort((a, b) => a.sig.localeCompare(b.sig) || a.first - b.first);
  const map = new Map<string, string>();
  sorted.forEach((entry, idx) => map.set(entry.tag, `var:$p${idx}`));
  return applyVarMap(node, map);
}

function collectStrLitNames(node: CanonNormNode, out: Set<string>): void {
  if (node.kind === 'leaf' && node.tag.startsWith('str:')) {
    try { const p = JSON.parse(node.tag.slice(4)); if (typeof p === 'string') out.add(normCodeIdent(p)); } catch { /* ignore */ }
  } else if (node.kind === 'un') collectStrLitNames(node.operand, out);
  else if (node.kind === 'assoc') node.items.forEach(it => collectStrLitNames(it, out));
  else if (node.kind === 'bin') { collectStrLitNames(node.left, out); collectStrLitNames(node.right, out); }
  else if (node.kind === 'member_set') { collectStrLitNames(node.target, out); node.members.forEach(m => collectStrLitNames(m, out)); }
  else if (node.kind === 'if') { collectStrLitNames(node.cond, out); collectStrLitNames(node.thenNode, out); collectStrLitNames(node.elseNode, out); }
  else if (node.kind === 'node') node.args.forEach(a => collectStrLitNames(a, out));
}

function paramErasedKey(node: CanonNormNode): string {
  return normKey(node).replaceAll(/var:\$p\d+/g, 'var:$_');
}

function resortCommutativeNode(node: CanonNormNode): CanonNormNode {
  switch (node.kind) {
    case 'leaf':
      return node;
    case 'un':
      return { ...node, operand: resortCommutativeNode(node.operand) };
    case 'assoc': {
      const mapped = node.items.map(resortCommutativeNode);
      const items =
        node.op === 'and' || node.op === 'or'
          ? dedupSortNormNodes(mapped)
          : [...mapped].sort((a, b) => normKey(a).localeCompare(normKey(b)));
      return items.length === 1 ? items[0]! : { ...node, items };
    }
    case 'bin': {
      const left = resortCommutativeNode(node.left);
      const right = resortCommutativeNode(node.right);
      if (node.op === '==' || node.op === '!=') return mkCodeEq(node.op, left, right);
      return { ...node, left, right };
    }
    case 'member_set':
      return mkCodeMemberSet(resortCommutativeNode(node.target), node.members.map(resortCommutativeNode));
    case 'if':
      return { kind: 'if', cond: resortCommutativeNode(node.cond), thenNode: resortCommutativeNode(node.thenNode), elseNode: resortCommutativeNode(node.elseNode) };
    case 'node':
      return { ...node, args: node.args.map(resortCommutativeNode) };
  }
}

function wireNormalizeNode(node: CanonNormNode): CanonNormNode {
  switch (node.kind) {
    case 'leaf': {
      if (node.tag.startsWith('ctor:')) {
        const dot = node.tag.lastIndexOf('.');
        const member = dot >= 0 ? node.tag.slice(dot + 1) : node.tag.slice(5);
        return { kind: 'leaf', tag: `str:${JSON.stringify(normCodeIdent(member))}` };
      }
      if (node.tag.startsWith('str:')) {
        try {
          const parsed = JSON.parse(node.tag.slice(4));
          if (typeof parsed === 'string') return { kind: 'leaf', tag: `str:${JSON.stringify(normCodeIdent(parsed))}` };
        } catch {
          return node;
        }
      }
      return node;
    }
    case 'un':
      return { ...node, operand: wireNormalizeNode(node.operand) };
    case 'assoc': {
      const mapped = node.items.map(wireNormalizeNode);
      const items =
        node.op === 'and' || node.op === 'or'
          ? [...new Map(mapped.map(n => [normKey(n), n] as const)).values()].sort((a, b) =>
              paramErasedKey(a).localeCompare(paramErasedKey(b)),
            )
          : [...mapped].sort((a, b) => paramErasedKey(a).localeCompare(paramErasedKey(b)));
      return items.length === 1 ? items[0]! : { ...node, items };
    }
    case 'bin': {
      const left = wireNormalizeNode(node.left);
      const right = wireNormalizeNode(node.right);
      if (node.op === '==' || node.op === '!=') {
        const kl = paramErasedKey(left);
        const kr = paramErasedKey(right);
        if (kl === kr) return mkCodeEq(node.op, left, right);
        return kl < kr ? { kind: 'bin', op: node.op, left, right } : { kind: 'bin', op: node.op, left: right, right: left };
      }
      return { ...node, left, right };
    }
    case 'member_set':
      return mkCodeMemberSet(wireNormalizeNode(node.target), node.members.map(wireNormalizeNode));
    case 'if':
      return { kind: 'if', cond: wireNormalizeNode(node.cond), thenNode: wireNormalizeNode(node.thenNode), elseNode: wireNormalizeNode(node.elseNode) };
    case 'node': {
      if (node.tag.startsWith('field:')) {
        return { kind: 'node', tag: `field:${normCodeIdent(node.tag.slice(6))}`, args: node.args.map(wireNormalizeNode) };
      }
      return { ...node, args: node.args.map(wireNormalizeNode) };
    }
  }
}

function collectNormTokens(node: CanonNormNode, out: string[]): void {
  switch (node.kind) {
    case 'leaf':
      out.push(node.tag);
      return;
    case 'un':
      out.push(`un:${node.op}`);
      collectNormTokens(node.operand, out);
      return;
    case 'assoc':
      out.push(`assoc:${node.op}`);
      node.items.forEach(it => collectNormTokens(it, out));
      return;
    case 'bin':
      out.push(`bin:${node.op}`);
      collectNormTokens(node.left, out);
      collectNormTokens(node.right, out);
      return;
    case 'member_set':
      out.push('mem');
      collectNormTokens(node.target, out);
      node.members.forEach(m => collectNormTokens(m, out));
      return;
    case 'if':
      out.push('if');
      collectNormTokens(node.cond, out);
      collectNormTokens(node.thenNode, out);
      collectNormTokens(node.elseNode, out);
      return;
    case 'node':
      out.push(node.tag);
      node.args.forEach(a => collectNormTokens(a, out));
      return;
  }
}

function toCanonicalWireNode(node: CanonNormNode): CanonNormNode {
  return resortCommutativeNode(alphaRenumberNode(wireNormalizeNode(node)));
}

/** Lowers a language-neutral `CodeExprAst` into a canonical `CanonNormNode`. */
export function canonicalizeCodeExpr(
  expr: CodeExprAst,
  paramNames: readonly string[] = [],
): { readonly key: string; readonly wireKey: string; readonly node: CanonNormNode; readonly size: number } {
  const env = new Map<string, string>();
  paramNames.forEach((p, i) => env.set(p, `$p${i}`));
  const node = codeExprToNormNode(expr, env, { n: 0 });
  const wireNode = toCanonicalWireNode(node);
  return { key: normKey(node), wireKey: normKey(wireNode), node, size: normSize(node) };
}

/** Produces semantic normalized tokens and 4-gram shingles for a `CodeExprAst`. */
export function normalizeCodeSkeletonTokens(
  expr: CodeExprAst,
  paramNames: readonly string[] = [],
): { readonly tokens: readonly string[]; readonly shingles: ReadonlyMap<string, number>; readonly exactKey: string; readonly nodeCount: number } {
  const { node, size } = canonicalizeCodeExpr(expr, paramNames);
  const wireNode = toCanonicalWireNode(node);
  const tokens: string[] = [];
  collectNormTokens(wireNode, tokens);
  return { tokens, shingles: buildTokenShingles(tokens, 4), exactKey: normKey(wireNode), nodeCount: size };
}

export interface SpecPolicyEgraphEntry {
  readonly area: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly isPub: boolean;
  readonly exactKey: string;
  readonly wireKey: string;
  readonly size: number;
  readonly shingles: ReadonlyMap<string, number>;
  readonly domainTypes: ReadonlySet<string>;
}

export interface SpecPolicyEgraphIndex {
  readonly entries: readonly SpecPolicyEgraphEntry[];
  readonly byExactKey: ReadonlyMap<string, readonly SpecPolicyEgraphEntry[]>;
  readonly byWireKey: ReadonlyMap<string, readonly SpecPolicyEgraphEntry[]>;
  readonly boundTargets: ReadonlySet<string>;
}

function collectTypeNames(t: SemType, out: Set<string>, seen: Set<SemType> = new Set()): void {
  if (seen.has(t)) return;
  seen.add(t);
  if (t.kind === 'refined_alias' && t.name) out.add(normCodeIdent(t.name));
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice' || u.kind === 'union' || u.kind === 'record') {
    if ('name' in u && u.name) out.add(normCodeIdent(u.name));
    if (u.kind === 'enum') for (const m of u.members) out.add(normCodeIdent(m));
    if (u.kind === 'subset') {
      out.add(normCodeIdent(u.parentEnum.name));
      for (const m of u.members) out.add(normCodeIdent(m));
    }
    if (u.kind === 'record') for (const ft of u.fields.values()) collectTypeNames(ft, out, seen);
  } else if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set') {
    collectTypeNames(u.elem, out, seen);
  } else if (u.kind === 'map') {
    collectTypeNames(u.key, out, seen);
    collectTypeNames(u.value, out, seen);
  } else if (u.kind === 'tuple') {
    for (const el of u.elems) collectTypeNames(el, out, seen);
  }
}

function collectIrDomainTypes(expr: IrExpr, out: Set<string>): void {
  collectTypeNames(expr.type, out);
  if (expr.kind === 'ctor_ref') {
    out.add(normCodeIdent(expr.typeName));
    out.add(normCodeIdent(expr.memberOrVariant));
  }
}

/** Builds the canonical e-graph index of local `.canon` pure rules and grids for `W534` matching. */
export function buildSpecPolicyEgraphIndex(program: ProgramEnv, _config?: CanonConfig): SpecPolicyEgraphIndex {
  const entries: SpecPolicyEgraphEntry[] = [];
  const byExact = new Map<string, SpecPolicyEgraphEntry[]>();
  const byWire = new Map<string, SpecPolicyEgraphEntry[]>();
  const boundTargets = new Set<string>();

  for (const area of program.areaOrder) {
    if (area.origin !== 'area_local') continue;
    for (const cl of area.header.clauses) {
      if (cl.kind === 'binds_fn' || cl.kind === 'binds_adapter') {
        const resolved = resolvePosixRelative(area.file, cl.endpoint.module.value);
        const exp = cl.kind === 'binds_fn' ? cl.endpoint.exportName.name : '';
        boundTargets.add(`${resolved}::${exp}`);
        boundTargets.add(`${stripKnownExt(resolved)}::${exp}`);
        const rawMod = toPosixPath(cl.endpoint.module.value).replace(/^\.\//, '');
        boundTargets.add(`${rawMod}::${exp}`);
        boundTargets.add(`${area.areaName}::${cl.kind === 'binds_fn' ? cl.name.name : ''}`);
      }
    }
    const irArea = getOrLowerArea(area, program);
    for (const rule of irArea.rules) {
      if (rule.purity !== 'pure') continue;
      const bodyExpr = ruleBodyToExpr(rule);
      if (bodyExpr === null) continue;
      const inlined = inlineLocalPureCalls(bodyExpr, irArea);
      const env = new Map<string, string>();
      rule.params.forEach((p, i) => env.set(p.name, `$p${i}`));
      const canon = canonicalizeIrExpr(inlined, env);
      if (canon.size < MIN_SPEC_POLICY_NODES) continue;
      const wireNode = toCanonicalWireNode(canon.node);
      const tokens: string[] = [];
      collectNormTokens(wireNode, tokens);
      const domainTypes = new Set<string>();
      for (const p of rule.params) collectTypeNames(p.type, domainTypes);
      collectIrDomainTypes(bodyExpr, domainTypes);
      const ce = area.callables.get(rule.name);
      const isPub = ce !== undefined && 'decl' in ce && 'isPub' in ce.decl && ce.decl.isPub === true;
      const entry: SpecPolicyEgraphEntry = {
        area: area.areaName,
        name: rule.name,
        qualifiedName: `${area.areaName}::${rule.name}`,
        isPub,
        exactKey: canon.key,
        wireKey: normKey(wireNode),
        size: canon.size,
        shingles: buildTokenShingles(tokens, 4),
        domainTypes,
      };
      entries.push(entry);
      const eList = byExact.get(entry.exactKey) ?? [];
      eList.push(entry);
      byExact.set(entry.exactKey, eList);
      const wList = byWire.get(entry.wireKey) ?? [];
      wList.push(entry);
      byWire.set(entry.wireKey, wList);
    }
  }
  return { entries, byExactKey: byExact, byWireKey: byWire, boundTargets };
}

export interface PolicyShadowMatch {
  readonly verdict: PolicyShadowVerdict;
  readonly matchedRule?: string;
  readonly similarity: number;
}

/** Matches a parsed code function against the spec policy e-graph index via `classify_policy_shadow`. */
export function matchCodeFnAgainstSpecPolicies(fn: CodeFnInput, index: SpecPolicyEgraphIndex): PolicyShadowMatch {
  const normFile = toPosixPath(fn.file).replace(/^\.\//, '');
  const isExempt =
    fn.isGenerated ||
    fn.isBoundTarget ||
    index.boundTargets.has(`${normFile}::${fn.name}`) ||
    index.boundTargets.has(`${stripKnownExt(normFile)}::${fn.name}`);
  if (isExempt) {
    return { verdict: classifyPolicyShadow(true, false, false, false), similarity: 0 };
  }
  const canon = canonicalizeCodeExpr(fn.body, fn.paramNames);
  if (canon.size < MIN_SPEC_POLICY_NODES) {
    return { verdict: classifyPolicyShadow(false, false, false, false), similarity: 0 };
  }
  const wireNode = toCanonicalWireNode(canon.node);
  const fnDomains = new Set(fn.referencedDomainTypes.map(normCodeIdent));
  const fnStrLits = new Set<string>();
  collectStrLitNames(wireNode, fnStrLits);
  const sharesDomainWith = (entry: SpecPolicyEgraphEntry): boolean => {
    for (const dt of fnDomains) {
      if (entry.domainTypes.has(dt)) return true;
    }
    for (const sl of fnStrLits) {
      if (entry.domainTypes.has(sl)) return true;
    }
    return false;
  };
  const candidateSet = new Set<SpecPolicyEgraphEntry>([
    ...(index.byExactKey.get(canon.key) ?? []),
    ...(index.byWireKey.get(canon.wireKey) ?? []),
  ]);
  const exactHits = [...candidateSet].filter(
    entry =>
      entry.domainTypes.size === 0 ||
      sharesDomainWith(entry) ||
      canon.size >= MIN_DOMAIN_FREE_EXACT_SIZE,
  );
  if (exactHits.length > 0) {
    return {
      verdict: classifyPolicyShadow(false, true, true, true),
      matchedRule: exactHits[0]!.qualifiedName,
      similarity: 1,
    };
  }
  const tokens: string[] = [];
  collectNormTokens(wireNode, tokens);
  const fnShingles = buildTokenShingles(tokens, 4);
  let bestRule: string | undefined;
  let bestSim = 0;
  let bestSharesDomain = false;
  for (const entry of index.entries) {
    if (!sharesDomainWith(entry)) continue;
    const sim = multisetJaccard(fnShingles, entry.shingles);
    if (sim > bestSim) {
      bestSim = sim;
      bestRule = entry.qualifiedName;
      bestSharesDomain = true;
    }
  }
  const hitThreshold = bestSharesDomain && bestSim >= SHINGLE_SHADOW_THRESHOLD;
  const verdict = classifyPolicyShadow(false, false, bestSharesDomain, hitThreshold);
  return {
    verdict,
    ...(verdict !== 'policy_shadow_ok' && bestRule !== undefined ? { matchedRule: bestRule } : {}),
    similarity: bestSim,
  };
}
