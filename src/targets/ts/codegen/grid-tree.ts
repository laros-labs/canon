import type { IrExpr, IrOutcome, IrPat, IrRule } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { tsAppGridLoweringPolicy } from '../canon_typescript.rules.canon.ts';
import type { CompileContext } from './context.ts';
import { PREC_AND, PREC_ATOM, PREC_OR, PREC_TERNARY, PREC_UNARY, wrapPrec } from './expr-binary.ts';
import { vName } from './names.ts';

interface ColumnDomain {
  readonly kind: 'bool' | 'enum';
  readonly values: readonly string[];
}

type GridLeaf = { readonly kind: 'expr'; readonly code: string; readonly prec: number } | { readonly kind: 'stmt'; readonly code: string };

type DecisionNode =
  | { readonly kind: 'fallback' }
  | { readonly kind: 'leaf'; readonly leaf: GridLeaf }
  | { readonly kind: 'bool'; readonly col: number; readonly onTrue: DecisionNode; readonly onFalse: DecisionNode }
  | { readonly kind: 'enum'; readonly col: number; readonly cases: readonly { readonly value: string; readonly tree: DecisionNode }[] };

interface GridRow {
  readonly cells: readonly ReadonlySet<string>[];
  readonly leaf: GridLeaf;
}

interface TreeExpr {
  readonly code: string;
  readonly prec: number;
}

const ATOMIC_LEAF_RE = /^(?:[A-Za-z0-9_$.]+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/;

function extractColumnDomain(t: SemType): ColumnDomain | null {
  const u = unwrapType(t);
  if (u.kind === 'bool') return { kind: 'bool', values: ['true', 'false'] };
  if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.members.length > 0) {
    return { kind: 'enum', values: u.members };
  }
  return null;
}

function extractSimplePatValues(pat: IrPat, domain: ColumnDomain): ReadonlySet<string> | null {
  let cur = pat;
  while (cur.kind === 'paren') cur = cur.inner;
  switch (cur.kind) {
    case 'wildcard':
      return new Set(domain.values);
    case 'bool':
      return domain.kind === 'bool' ? new Set([String(cur.value)]) : null;
    case 'variant':
      if (domain.kind !== 'enum' || cur.args.length !== 0) return null;
      return domain.values.includes(cur.variantName) ? new Set([cur.variantName]) : null;
    case 'in_subset': {
      if (domain.kind !== 'enum') return null;
      const subU = unwrapType(cur.subset);
      if ((subU.kind !== 'subset' && subU.kind !== 'enum') || subU.members.length === 0) return null;
      if (!subU.members.every(m => domain.values.includes(m))) return null;
      return new Set(subU.members);
    }
    case 'any_of': {
      if (cur.items.length === 0) return null;
      const out = new Set<string>();
      for (const item of cur.items) {
        const sub = extractSimplePatValues(item, domain);
        if (sub === null) return null;
        for (const v of sub) out.add(v);
      }
      return out;
    }
    default:
      return null;
  }
}

function leafKey(leaf: GridLeaf): string {
  return `${leaf.kind}:${leaf.code}`;
}

function treeKey(node: DecisionNode): string {
  switch (node.kind) {
    case 'fallback':
      return 'F';
    case 'leaf':
      return `L(${leafKey(node.leaf)})`;
    case 'bool':
      return `B(${node.col},${treeKey(node.onTrue)},${treeKey(node.onFalse)})`;
    case 'enum':
      return `E(${node.col},${node.cases.map(c => `${c.value}:${treeKey(c.tree)}`).join('|')})`;
  }
}

function pickSplitCol(rows: readonly GridRow[], activeCols: readonly number[], domains: readonly ColumnDomain[]): number | null {
  const firstRow = rows[0]!;
  const needed = activeCols.filter(c => firstRow.cells[c]!.size < domains[c]!.values.length);
  if (needed.length === 0) return null;
  let bestCol = needed[0]!;
  let bestWildcards = Number.POSITIVE_INFINITY;
  for (const c of needed) {
    const domSize = domains[c]!.values.length;
    let wc = 0;
    for (const r of rows) {
      if (r.cells[c]!.size === domSize) wc++;
    }
    if (wc < bestWildcards) {
      bestWildcards = wc;
      bestCol = c;
    }
  }
  return bestCol;
}

function buildTree(rows: readonly GridRow[], activeCols: readonly number[], domains: readonly ColumnDomain[]): DecisionNode {
  if (rows.length === 0) return { kind: 'fallback' };
  const splitCol = pickSplitCol(rows, activeCols, domains);
  if (splitCol === null) return { kind: 'leaf', leaf: rows[0]!.leaf };

  const restCols = activeCols.filter(c => c !== splitCol);
  const domain = domains[splitCol]!;
  if (domain.kind === 'bool') {
    const onTrue = buildTree(
      rows.filter(r => r.cells[splitCol]!.has('true')),
      restCols,
      domains,
    );
    const onFalse = buildTree(
      rows.filter(r => r.cells[splitCol]!.has('false')),
      restCols,
      domains,
    );
    if (treeKey(onTrue) === treeKey(onFalse)) return onTrue;
    return { kind: 'bool', col: splitCol, onTrue, onFalse };
  }

  const cases = domain.values.map(v => ({
    value: v,
    tree: buildTree(
      rows.filter(r => r.cells[splitCol]!.has(v)),
      restCols,
      domains,
    ),
  }));
  const firstKey = treeKey(cases[0]!.tree);
  if (cases.every(c => treeKey(c.tree) === firstKey)) return cases[0]!.tree;
  return { kind: 'enum', col: splitCol, cases };
}

function simplifyBoolChoice(v: string, t: TreeExpr, f: TreeExpr): TreeExpr | null {
  if (t.code === 'true' && f.code === 'false') return { code: v, prec: PREC_ATOM };
  if (t.code === 'false' && f.code === 'true') return { code: `!${v}`, prec: PREC_UNARY };
  if (t.code === 'true') return { code: `${v} || ${wrapPrec(f.code, f.prec, PREC_OR)}`, prec: PREC_OR };
  if (f.code === 'true') return { code: `!${v} || ${wrapPrec(t.code, t.prec, PREC_OR)}`, prec: PREC_OR };
  if (t.code === 'false') return { code: `!${v} && ${wrapPrec(f.code, f.prec, PREC_AND)}`, prec: PREC_AND };
  if (f.code === 'false') return { code: `${v} && ${wrapPrec(t.code, t.prec, PREC_AND)}`, prec: PREC_AND };
  return null;
}

function tryPeelChain(node: DecisionNode, colNames: readonly string[], matchSide: 'true' | 'false'): TreeExpr | null {
  if (node.kind !== 'bool') return null;
  const target = matchSide === 'true' ? node.onTrue : node.onFalse;
  if (target.kind !== 'leaf' || target.leaf.kind !== 'expr') return null;
  const targetKey = leafKey(target.leaf);
  const terms: string[] = [colNames[node.col]!];
  let rest = matchSide === 'true' ? node.onFalse : node.onTrue;
  while (rest.kind === 'bool') {
    const branch = matchSide === 'true' ? rest.onTrue : rest.onFalse;
    if (branch.kind !== 'leaf' || branch.leaf.kind !== 'expr' || leafKey(branch.leaf) !== targetKey) break;
    terms.push(colNames[rest.col]!);
    rest = matchSide === 'true' ? rest.onFalse : rest.onTrue;
  }
  if (terms.length < 2) return null;
  const restExpr = tryEmitTreeExpr(rest, colNames);
  if (restExpr === null || restExpr.prec <= PREC_TERNARY) return null;
  const cond = matchSide === 'true' ? terms.join(' || ') : terms.join(' && ');
  const tCode = matchSide === 'true' ? target.leaf.code : restExpr.code;
  const fCode = matchSide === 'true' ? restExpr.code : target.leaf.code;
  return { code: `${cond} ? ${tCode} : ${fCode}`, prec: PREC_TERNARY };
}

function tryEmitTreeExpr(node: DecisionNode, colNames: readonly string[]): TreeExpr | null {
  if (node.kind === 'leaf') {
    return node.leaf.kind === 'expr' ? { code: node.leaf.code, prec: node.leaf.prec } : null;
  }
  if (node.kind !== 'bool') return null;
  const v = colNames[node.col]!;
  const t = tryEmitTreeExpr(node.onTrue, colNames);
  const f = tryEmitTreeExpr(node.onFalse, colNames);
  if (t !== null && f !== null) {
    const boolSimp = simplifyBoolChoice(v, t, f);
    if (boolSimp !== null) return boolSimp;
  }
  const orChain = tryPeelChain(node, colNames, 'true');
  if (orChain !== null) return orChain;
  const andChain = tryPeelChain(node, colNames, 'false');
  if (andChain !== null) return andChain;
  if (t !== null && f !== null && t.prec > PREC_TERNARY && f.prec > PREC_TERNARY) {
    return { code: `${v} ? ${t.code} : ${f.code}`, prec: PREC_TERNARY };
  }
  return null;
}

function emitTreeStmts(node: DecisionNode, colNames: readonly string[], pad: string, fallbackMsg: string): string[] {
  const asExpr = tryEmitTreeExpr(node, colNames);
  if (asExpr !== null) return [`${pad}return ${asExpr.code};`];

  switch (node.kind) {
    case 'fallback':
      return [`${pad}throw new Error(${JSON.stringify(fallbackMsg)});`];
    case 'leaf':
      return node.leaf.kind === 'expr' ? [`${pad}return ${node.leaf.code};`] : [`${pad}${node.leaf.code}`];
    case 'bool': {
      const v = colNames[node.col]!;
      const trueLines = emitTreeStmts(node.onTrue, colNames, `${pad}  `, fallbackMsg);
      const falseLines = emitTreeStmts(node.onFalse, colNames, pad, fallbackMsg);
      if (trueLines.length === 1) {
        return [`${pad}if (${v}) { ${trueLines[0]!.trim()} }`, ...falseLines];
      }
      return [`${pad}if (${v}) {`, ...trueLines, `${pad}}`, ...falseLines];
    }
    case 'enum': {
      const v = colNames[node.col]!;
      const groups: { readonly labels: string[]; readonly tree: DecisionNode }[] = [];
      const byKey = new Map<string, { readonly labels: string[]; readonly tree: DecisionNode }>();
      for (const c of node.cases) {
        const k = treeKey(c.tree);
        let grp = byKey.get(k);
        if (grp === undefined) {
          grp = { labels: [], tree: c.tree };
          byKey.set(k, grp);
          groups.push(grp);
        }
        grp.labels.push(`case ${JSON.stringify(c.value)}:`);
      }
      const out: string[] = [`${pad}switch (${v}) {`];
      for (const g of groups) {
        const body = emitTreeStmts(g.tree, colNames, `${pad}    `, fallbackMsg);
        if (body.length === 1 && g.labels.length <= 3 && !body[0]!.trim().startsWith('const ')) {
          out.push(`${pad}  ${g.labels.join(' ')} ${body[0]!.trim()}`);
        } else {
          for (let i = 0; i < g.labels.length; i++) {
            out.push(i === g.labels.length - 1 ? `${pad}  ${g.labels[i]} {` : `${pad}  ${g.labels[i]}`);
          }
          out.push(...body, `${pad}  }`);
        }
      }
      out.push(`${pad}}`);
      return out;
    }
  }
}

function makeExprLeaf(expr: IrExpr, rCtx: CompileContext, compileExpr: (e: IrExpr, ctx: CompileContext) => string): GridLeaf {
  const raw = compileExpr(expr, rCtx);
  const code = /^"(?:[^"\\]|\\.)*" as const$/.test(raw) ? raw.slice(0, -' as const'.length) : raw;
  const prec = ATOMIC_LEAF_RE.test(code) ? PREC_ATOM : 1;
  return { kind: 'expr', code, prec };
}

/** Attempts to compile a finite-domain `grid` into a decision tree; returns `null` when flat emission applies. */
export function tryCompileGridDecisionTree(
  ir: IrRule,
  rCtx: CompileContext,
  retRfCheck: string | null,
  emitOutcome: (outcome: IrOutcome, evalCtx: CompileContext, pad: string) => string,
  compileExpr: (expr: IrExpr, evalCtx: CompileContext) => string,
): string[] | null {
  if (ir.body.kind !== 'cases' || ir.body.branches.length === 0 || ir.params.length === 0) return null;
  const domains: ColumnDomain[] = [];
  let allFiniteSimpleCols = true;
  for (const p of ir.params) {
    const dom = extractColumnDomain(p.type);
    if (dom === null) {
      allFiniteSimpleCols = false;
      break;
    }
    domains.push(dom);
  }
  const rows: GridRow[] = [];
  if (allFiniteSimpleCols) {
    for (const br of ir.body.branches) {
      if (br.patterns === undefined || br.patterns.length !== ir.params.length) {
        allFiniteSimpleCols = false;
        break;
      }
      const cells: ReadonlySet<string>[] = [];
      for (let i = 0; i < ir.params.length; i++) {
        const vals = extractSimplePatValues(br.patterns[i]!, domains[i]!);
        if (vals === null) {
          allFiniteSimpleCols = false;
          break;
        }
        cells.push(vals);
      }
      if (!allFiniteSimpleCols) break;
      const leaf: GridLeaf =
        br.outcome.kind === 'expr' && retRfCheck === null
          ? makeExprLeaf(br.outcome.expr, rCtx, compileExpr)
          : { kind: 'stmt', code: emitOutcome(br.outcome, rCtx, '') };
      rows.push({ cells, leaf });
    }
  }
  const policy = tsAppGridLoweringPolicy(
    ir.sourceKind === 'grid',
    ir.body.skips.length > 0,
    ir.body.otherwise !== undefined,
    allFiniteSimpleCols,
  );
  if (policy === 'grid_flat_if') return null;
  const activeCols = ir.params.map((_, i) => i);
  const colNames = ir.params.map(p => vName(p.name));
  const tree = buildTree(rows, activeCols, domains);
  return emitTreeStmts(tree, colNames, '  ', `Grid "${ir.name}" had no matching row`);
}
