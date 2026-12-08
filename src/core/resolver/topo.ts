/**
 * Runs a 3-color DFS topological sort, invoking `onCycle` once per cycle entry node.
 */
export function topoSortDag<K>(
  nodes: Iterable<K>,
  getDeps: (node: K) => Iterable<K>,
  onCycle: (cycle: readonly K[], head: K) => void,
): K[] {
  const state = new Map<K, 0 | 1 | 2>();
  const order: K[] = [];
  const reported = new Set<K>();

  const dfs = (node: K, stack: K[]) => {
    const st = state.get(node) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      if (!reported.has(node)) {
        reported.add(node);
        const idx = stack.indexOf(node);
        onCycle([...stack.slice(idx), node], node);
      }
      return;
    }
    state.set(node, 1);
    stack.push(node);
    for (const dep of getDeps(node)) {
      dfs(dep, stack);
    }
    stack.pop();
    state.set(node, 2);
    order.push(node);
  };

  for (const node of nodes) {
    dfs(node, []);
  }
  return order;
}
