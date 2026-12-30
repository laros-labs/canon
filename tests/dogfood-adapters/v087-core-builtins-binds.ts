import { codecForType, resolveAreaAppCodec } from '../../src/core/app-codec.ts';
import { DEFAULT_CANON_CONFIG, analyzeCanonSpecHygiene, checkProgram, clauseMatchesTarget, format, parse } from '../../src/core/index.ts';

function memoTuple<A extends readonly unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const cache = new Map<string, R>();
  return (...args: A): R => {
    const key = JSON.stringify(args);
    if (cache.has(key)) return cache.get(key)!;
    const val = fn(...args);
    cache.set(key, val);
    return val;
  };
}

export const liveClauseMatchesTarget = memoTuple((clauseTarget: string, activeTarget: string): boolean => {
  const qualifier =
    clauseTarget === 'unqualified'
      ? undefined
      : clauseTarget === 'for_typescript'
        ? 'typescript'
        : clauseTarget === 'for_javascript'
          ? 'javascript'
          : clauseTarget === 'for_rust'
            ? 'rust'
            : 'python';
  return clauseMatchesTarget(qualifier, activeTarget);
});

export const liveWireCodecInheritance = memoTuple((typeOverride: string, parentCodec: string, areaDefault: string): string => {
  const areaFieldCase = areaDefault === 'area_default_a' ? 'camel' : 'snake';
  const overrideClause =
    typeOverride === 'type_custom' ? '  binds schema Item = "./s.ts"::ItemSchema with { field_case: "preserve", wire: "bytes" }\n' : '';
  const src = `canon 1.0\narea codec_inherit\n  codec with { field_case: "${areaFieldCase}" }\n${overrideClause}record Item { item_id: Int }\n`;
  const p = parse(src, 'specs/codec_inherit.canon');
  if (p.ast === null) throw new Error('codec_inherit parse failed');
  const { program } = checkProgram([{ file: 'specs/codec_inherit.canon', ast: p.ast }]);
  const area = program.areas.get('codec_inherit')!;
  const itemType = area.types.get('Item')!.semType;
  const meta = resolveAreaAppCodec(area, DEFAULT_CANON_CONFIG.codec, 'typescript');
  const fallback = parentCodec === 'type_custom' ? { ...meta.areaCodec, wire: 'string' as const } : meta.areaCodec;
  const effective = codecForType(itemType, meta, fallback);
  if (effective.wire === 'bytes') return 'resolved_type_custom';
  if (effective.wire === 'string') return 'resolved_parent_custom';
  if (effective.field_case === 'camel') return 'resolved_area_a';
  return 'resolved_area_b';
});

export const liveTerminalBuiltin = memoTuple((chainHops: string, hasCycle: boolean): string => {
  const hopCount = Number(chainHops.replace('hops_', ''));
  const steps: string[] = [];
  for (let i = 0; i <= hopCount; i++) {
    steps.push(`  step n${i} = add_node(${i}, none)`);
  }
  for (let i = 0; i < hopCount; i++) {
    steps.push(`  step link(n${i}, n${i + 1})`);
  }
  if (hasCycle) {
    steps.push(`  step link(n${hopCount}, n0)`);
  }
  const probe = (expectExpr: string): boolean => {
    const src = `canon 1.0
area chain
entity Node bound 8 {
  id: Int,
  var next: Option<Node>,
}
rule sink(start: Node) -> Option<Int> because "Follows next to terminal."
  = match terminal(n in start: n.next) {
    | some(let leaf) => some(leaf.id)
    | none => none
  }
action add_node(n_id: Int, nxt: Option<Node>) -> Node because "Creates a node." {
  let n = create Node { id: n_id, next: nxt }
  return n
}
action link(a: Node, b: Node) because "Links node." {
  a.next := some(b)
}
example "probe" because "Probes terminal outcome." {
${steps.join('\n')}
  expect ${expectExpr}
}
`;
    const p = parse(src, 'chain.canon');
    if (p.diagnostics.length > 0 || p.ast === null) return false;
    if (format(parse(format(p.ast), 'chain.canon').ast!) !== format(p.ast)) return false;
    const res = checkProgram([{ file: 'chain.canon', ast: p.ast }]);
    return !res.diagnostics.some(d => d.severity === 'error');
  };
  if (probe(`sink(n0) == some(${hopCount})`)) return 'terminates_at_end';
  if (probe('sink(n0) == none')) return 'aborts_on_cycle';
  throw new Error(`Unexpected terminal outcome for ${chainHops}, hasCycle=${String(hasCycle)}`);
});

export const liveJoinOverBuiltin = memoTuple((setShape: string): string => {
  const setExpr =
    setShape === 'empty_set'
      ? '{}'
      : setShape === 'singleton_mid'
        ? '{l_mid}'
        : setShape === 'pair_low_high'
          ? '{l_low, l_high}'
          : '{l_mid, l_high}';
  const candidates: readonly [string, string][] = [
    ['l_bot', 'level_bottom'],
    ['l_mid', 'level_mid'],
    ['l_high', 'level_high'],
    ['l_top', 'level_top'],
  ];
  for (const [canonIdent, label] of candidates) {
    const src = `canon 1.0
area diamond
lattice L {
  l_bot < l_low < l_high < l_top,
  l_bot < l_mid < l_top,
}
rule merge_levels(xs: Set<L>) -> L because "Folds lattice via join_over."
  = join_over(x in xs: x)
example "probe" because "Probes join_over output." {
  expect merge_levels(${setExpr}) == ${canonIdent}
}
`;
    const p = parse(src, 'diamond.canon');
    if (p.diagnostics.length > 0 || p.ast === null) {
      throw new Error(`Lattice probe parse failed: ${p.diagnostics.map(d => d.message).join('; ')}`);
    }
    const res = checkProgram([{ file: 'diamond.canon', ast: p.ast }]);
    if (!res.diagnostics.some(d => d.severity === 'error')) return label;
  }
  throw new Error(`No lattice level matched join_over for "${setShape}"`);
});

export const liveSpecHygiene = memoTuple((linesOverLimit: boolean, hasCloneRules: boolean): string => {
  const rules = hasCloneRules
    ? `rule calc_a(x: Int, y: Int) -> Int by priority because "First." {\n  when x > 0 and y > 0 => (x + y) * 2\n  when x > 0 => x + 1\n  otherwise => y + 1\n}\nrule calc_b(a: Int, b: Int) -> Int by priority because "Second." {\n  when a > 0 and b > 0 => (a + b) * 2\n  when a > 0 => a + 1\n  otherwise => b + 1\n}`
    : `rule calc_a(x: Int) -> Int because "Single." = x + 1`;
  const padCount = linesOverLimit ? 16 : 0;
  const padding = Array.from({ length: padCount }, (_, i) => `type Pad${i} = Int`).join('\n');
  const content = `canon 1.0\narea spec_hyg\n${rules}\n${padding}\n`;
  const p = parse(content, 'specs/spec_hyg.canon');
  if (p.ast === null) throw new Error('spec_hyg parse failed');
  const { program } = checkProgram([{ file: 'specs/spec_hyg.canon', ast: p.ast }]);
  const diags = analyzeCanonSpecHygiene(
    program,
    {
      ...DEFAULT_CANON_CONFIG,
      hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, max_spec_lines: 16, min_canon_clone_nodes: hasCloneRules ? 10 : 0 },
    },
    new Map([['specs/spec_hyg.canon', content]]),
  );
  const has514 = diags.some(d => d.code === 'W514');
  const has515 = diags.some(d => d.code === 'W515');
  if (has514 && has515) return 'both_spec_w514_w515';
  if (has514) return 'only_spec_w514';
  if (has515) return 'only_spec_w515';
  return 'spec_hygiene_clean';
});
