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

/**
 * Computes strongly connected components using Tarjan's algorithm, returned in
 * reverse topological order (dependencies before dependents).
 */
export function computeSccs<K>(nodes: Iterable<K>, getDeps: (node: K) => Iterable<K>): K[][] {
  const index = new Map<K, number>();
  const lowlink = new Map<K, number>();
  const onStack = new Set<K>();
  const stack: K[] = [];
  const sccs: K[][] = [];
  let nextIdx = 0;

  const strongConnect = (v: K): void => {
    const vIdx = nextIdx++;
    index.set(v, vIdx);
    lowlink.set(v, vIdx);
    stack.push(v);
    onStack.add(v);

    for (const w of getDeps(v)) {
      if (!index.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, index.get(w)!));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const comp: K[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      sccs.push(comp);
    }
  };

  for (const node of nodes) {
    if (!index.has(node)) strongConnect(node);
  }
  return sccs;
}
