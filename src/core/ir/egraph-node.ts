/**
 * Canonical normalized AST node types and structural helpers for `egraph-canon.ts`.
 */

export type CanonNormNode =
  | { readonly kind: 'leaf'; readonly tag: string }
  | { readonly kind: 'un'; readonly op: string; readonly operand: CanonNormNode }
  | { readonly kind: 'assoc'; readonly op: string; readonly items: readonly CanonNormNode[] }
  | { readonly kind: 'bin'; readonly op: string; readonly left: CanonNormNode; readonly right: CanonNormNode }
  | { readonly kind: 'member_set'; readonly target: CanonNormNode; readonly members: readonly CanonNormNode[] }
  | { readonly kind: 'if'; readonly cond: CanonNormNode; readonly thenNode: CanonNormNode; readonly elseNode: CanonNormNode }
  | { readonly kind: 'node'; readonly tag: string; readonly args: readonly CanonNormNode[] };

export interface CanonNormResult {
  readonly key: string;
  readonly node: CanonNormNode;
  readonly size: number;
}

const normKeyCache = new WeakMap<CanonNormNode, string>();
const normSizeCache = new WeakMap<CanonNormNode, number>();

/** Returns the canonical structural string key for a normalized node (memoized per immutable node). */
export function normKey(node: CanonNormNode): string {
  const cached = normKeyCache.get(node);
  if (cached !== undefined) return cached;
  let key: string;
  switch (node.kind) {
    case 'leaf':
      key = node.tag;
      break;
    case 'un':
      key = `un:${node.op}(${normKey(node.operand)})`;
      break;
    case 'assoc':
      key = `${node.op}(${node.items.map(normKey).join(',')})`;
      break;
    case 'bin':
      key = `bin:${node.op}(${normKey(node.left)},${normKey(node.right)})`;
      break;
    case 'member_set':
      key = `mem(${normKey(node.target)};${node.members.map(normKey).join(',')})`;
      break;
    case 'if':
      key = `if(${normKey(node.cond)},${normKey(node.thenNode)},${normKey(node.elseNode)})`;
      break;
    case 'node':
      key = `${node.tag}(${node.args.map(normKey).join(',')})`;
      break;
  }
  normKeyCache.set(node, key);
  return key;
}

/** Returns the node count of a normalized expression tree (memoized per immutable node). */
export function normSize(node: CanonNormNode): number {
  const cached = normSizeCache.get(node);
  if (cached !== undefined) return cached;
  let size: number;
  switch (node.kind) {
    case 'leaf':
      size = 1;
      break;
    case 'un':
      size = 1 + normSize(node.operand);
      break;
    case 'assoc':
      size = 1 + node.items.reduce((a, n) => a + normSize(n), 0);
      break;
    case 'bin':
      size = 1 + normSize(node.left) + normSize(node.right);
      break;
    case 'member_set':
      size = 1 + normSize(node.target) + node.members.reduce((a, n) => a + normSize(n), 0);
      break;
    case 'if':
      size = 1 + normSize(node.cond) + normSize(node.thenNode) + normSize(node.elseNode);
      break;
    case 'node':
      size = 1 + node.args.reduce((a, n) => a + normSize(n), 0);
      break;
  }
  normSizeCache.set(node, size);
  return size;
}

/** O(1) non-recursive negated structural key for contradiction checks in `mkAnd`/`mkOr`. */
export function quickNegatedKey(n: CanonNormNode): string {
  if (n.kind === 'un' && n.op === 'not') return normKey(n.operand);
  if (n.kind === 'leaf') {
    if (n.tag === 'bool:true') return 'bool:false';
    if (n.tag === 'bool:false') return 'bool:true';
  }
  if (n.kind === 'bin') {
    if (n.op === '==') return `bin:!=(${normKey(n.left)},${normKey(n.right)})`;
    if (n.op === '!=') return `bin:==(${normKey(n.left)},${normKey(n.right)})`;
    if (n.op === '<') return `bin:<=(${normKey(n.right)},${normKey(n.left)})`;
    if (n.op === '<=') return `bin:<(${normKey(n.right)},${normKey(n.left)})`;
    if (n.op === 'in') return `bin:not in(${normKey(n.left)},${normKey(n.right)})`;
    if (n.op === 'not in') return `bin:in(${normKey(n.left)},${normKey(n.right)})`;
  }
  return `un:not(${normKey(n)})`;
}

/** Normalizes a decimal literal into a canonical trailing-zero-stripped tag. */
export function normalizeDecimalLeaf(mantissa: bigint, scale: number): string {
  if (mantissa === 0n) return 'dec:0e-0';
  let m = mantissa;
  let s = scale;
  while (s > 0 && m % 10n === 0n) {
    m /= 10n;
    s--;
  }
  return `dec:${m.toString()}e-${s}`;
}

function parseDecTag(tag: string): { m: bigint; s: number } | null {
  if (!tag.startsWith('dec:')) return null;
  const idx = tag.indexOf('e-');
  if (idx < 0) return null;
  return { m: BigInt(tag.slice(4, idx)), s: Number(tag.slice(idx + 2)) };
}

/** Compares two integer or decimal `CanonNormNode` leaves, or returns `null` if non-numeric. */
export function compareNumericLeaves(a: CanonNormNode, b: CanonNormNode): number | null {
  if (a.kind !== 'leaf' || b.kind !== 'leaf') return null;
  if (a.tag.startsWith('int:') && b.tag.startsWith('int:')) {
    const lv = BigInt(a.tag.slice(4));
    const rv = BigInt(b.tag.slice(4));
    return lv < rv ? -1 : lv > rv ? 1 : 0;
  }
  const da = parseDecTag(a.tag);
  const db = parseDecTag(b.tag);
  if (da !== null && db !== null) {
    const ma = da.s >= db.s ? da.m : da.m * 10n ** BigInt(db.s - da.s);
    const mb = db.s >= da.s ? db.m : db.m * 10n ** BigInt(da.s - db.s);
    return ma < mb ? -1 : ma > mb ? 1 : 0;
  }
  return null;
}

export function isBoolLit(n: CanonNormNode, v?: boolean): boolean {
  return n.kind === 'leaf' && (v === undefined ? n.tag === 'bool:true' || n.tag === 'bool:false' : n.tag === `bool:${v}`);
}

/** Rewrites `member_set` nodes (stripping `some(...)` wrappers) for cross-area rule equivalence. */
export function normalizeCrossAreaDomainNode(node: CanonNormNode): CanonNormNode {
  switch (node.kind) {
    case 'leaf':
      return node;
    case 'un':
      return { ...node, operand: normalizeCrossAreaDomainNode(node.operand) };
    case 'assoc':
      return { ...node, items: node.items.map(normalizeCrossAreaDomainNode) };
    case 'bin':
      return { ...node, left: normalizeCrossAreaDomainNode(node.left), right: normalizeCrossAreaDomainNode(node.right) };
    case 'if':
      return {
        ...node,
        cond: normalizeCrossAreaDomainNode(node.cond),
        thenNode: normalizeCrossAreaDomainNode(node.thenNode),
        elseNode: normalizeCrossAreaDomainNode(node.elseNode),
      };
    case 'member_set': {
      const target = normalizeCrossAreaDomainNode(node.target);
      const members = node.members.map(m =>
        m.kind === 'node' && m.tag === 'some' && m.args.length === 1 ? normalizeCrossAreaDomainNode(m.args[0]!) : normalizeCrossAreaDomainNode(m),
      );
      return {
        kind: 'node',
        tag: 'domain_member_set',
        args: [target, ...members.map(m => [normKey(m), m] as const).sort((a, b) => a[0].localeCompare(b[0])).map(([, m]) => m)],
      };
    }
    case 'node':
      return { ...node, args: node.args.map(normalizeCrossAreaDomainNode) };
  }
}

/** Flattens top-level `and` conjuncts from a canonical node. */
export function flattenConjunctNodes(node: CanonNormNode): readonly CanonNormNode[] {
  if (node.kind === 'assoc' && node.op === 'and') return node.items;
  if (isBoolLit(node, true)) return [];
  return [node];
}

/**
 * Canonically orients `if(c, t, e)` between `(c, t, e)` and `(mkNot(c), e, t)`
 * so negated comparisons and De Morgan guards collapse to one normal form.
 */
export function canonicalizeIfNode(
  c: CanonNormNode,
  t: CanonNormNode,
  e: CanonNormNode,
  mkNotFn: (n: CanonNormNode) => CanonNormNode,
): CanonNormNode {
  if (normKey(t) === normKey(e)) return t;
  const nc = mkNotFn(c);
  const cIsNot = c.kind === 'un' && c.op === 'not';
  const ncIsNot = nc.kind === 'un' && nc.op === 'not';
  if (cIsNot && !ncIsNot) return { kind: 'if', cond: nc, thenNode: e, elseNode: t };
  if (!cIsNot && ncIsNot) return { kind: 'if', cond: c, thenNode: t, elseNode: e };
  if (normKey(nc) < normKey(c)) return { kind: 'if', cond: nc, thenNode: e, elseNode: t };
  return { kind: 'if', cond: c, thenNode: t, elseNode: e };
}
