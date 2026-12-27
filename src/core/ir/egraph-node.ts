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

/** Returns the canonical structural string key for a normalized node. */
export function normKey(node: CanonNormNode): string {
  switch (node.kind) {
    case 'leaf':
      return node.tag;
    case 'un':
      return `un:${node.op}(${normKey(node.operand)})`;
    case 'assoc':
      return `${node.op}(${node.items.map(normKey).join(',')})`;
    case 'bin':
      return `bin:${node.op}(${normKey(node.left)},${normKey(node.right)})`;
    case 'member_set':
      return `mem(${normKey(node.target)};${node.members.map(normKey).join(',')})`;
    case 'if':
      return `if(${normKey(node.cond)},${normKey(node.thenNode)},${normKey(node.elseNode)})`;
    case 'node':
      return `${node.tag}(${node.args.map(normKey).join(',')})`;
  }
}

/** Returns the node count of a normalized expression tree. */
export function normSize(node: CanonNormNode): number {
  switch (node.kind) {
    case 'leaf':
      return 1;
    case 'un':
      return 1 + normSize(node.operand);
    case 'assoc':
      return 1 + node.items.reduce((a, n) => a + normSize(n), 0);
    case 'bin':
      return 1 + normSize(node.left) + normSize(node.right);
    case 'member_set':
      return 1 + normSize(node.target) + node.members.reduce((a, n) => a + normSize(n), 0);
    case 'if':
      return 1 + normSize(node.cond) + normSize(node.thenNode) + normSize(node.elseNode);
    case 'node':
      return 1 + node.args.reduce((a, n) => a + normSize(n), 0);
  }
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
