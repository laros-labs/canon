import { checkProgram, parse } from '../../src/core/index.ts';
import { getOrLowerArea } from '../../src/core/ir/lower.ts';
import type { IrExpr } from '../../src/core/ir/types.ts';
import { createMemoProbe, runCanonCli, withTempWorkspace } from './probe-helpers.ts';

function exprUsesUnwrapSome(expr: IrExpr | undefined): boolean {
  if (expr === undefined) return false;
  if (expr.kind === 'builtin') {
    if (expr.name === '__unwrap_some') return true;
    return expr.args.some(exprUsesUnwrapSome);
  }
  switch (expr.kind) {
    case 'paren':
      return exprUsesUnwrapSome(expr.inner);
    case 'labeled':
      return exprUsesUnwrapSome(expr.expr);
    case 'field':
      return exprUsesUnwrapSome(expr.target);
    case 'call':
      return expr.args.some(exprUsesUnwrapSome);
    case 'record_lit':
      return expr.fields.some(f => exprUsesUnwrapSome(f.value));
    case 'binary':
      return exprUsesUnwrapSome(expr.left) || exprUsesUnwrapSome(expr.right);
    case 'unary':
      return exprUsesUnwrapSome(expr.operand);
    case 'if':
      return exprUsesUnwrapSome(expr.cond) || exprUsesUnwrapSome(expr.thenExpr) || exprUsesUnwrapSome(expr.elseExpr);
    case 'let':
      return exprUsesUnwrapSome(expr.value) || exprUsesUnwrapSome(expr.body);
    default:
      return false;
  }
}

export const liveCreateWhenNarrowing = createMemoProbe((pos: string): string => {
  const fieldAssign =
    pos === 'non_option_field'
      ? 'owner: p,'
      : pos === 'option_field'
        ? 'parent_ref: p,'
        : pos === 'option_rule_arg'
          ? 'lbl: opt_lbl(p),'
          : pos === 'nested_record_option_field'
            ? 'nested: { node: p },'
            : pos === 'field_deref'
              ? 'lbl: p.label,'
              : 'flag: p == some(fb),';
  const spec = `canon 0.8
area tree_probe
entity Node bound 2 { label: String }
record Wrap { node: Node? }
entity Leaf bound 2 {
  owner: Node
  parent_ref: Node?
  nested: Wrap
  lbl: String
  flag: Bool
}
rule opt_lbl(n: Node?) -> String because "Opt label." = match n { | some(let x) => x.label | none => "none" }
action make_n(label: String) -> Node because "Mk node." { let n = create Node { label: label } return n }
action make_leaf(p: Node?, fb: Node) -> Leaf? because "Probe." {
  let lf = create Leaf {
    ${pos === 'non_option_field' ? '' : 'owner: fb,'}
    ${pos === 'option_field' ? '' : 'parent_ref: none,'}
    ${pos === 'nested_record_option_field' ? '' : 'nested: { node: none },'}
    ${pos === 'option_rule_arg' || pos === 'field_deref' ? '' : 'lbl: "x",'}
    ${pos === 'option_equality' ? '' : 'flag: false,'}
    ${fieldAssign}
  } when p != none
  return lf
}
`;
  const p = parse(spec, 'specs/tree_probe.canon');
  const chk = checkProgram([{ file: 'specs/tree_probe.canon', ast: p.ast! }]);
  const errs = chk.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) return 'unexpected_error';
  const ir = getOrLowerArea(chk.program.areaOrder[0]!, chk.program);
  const act = ir.actions.find(a => a.name === 'make_leaf')!;
  const createPe = act.preEffects.find(pe => pe.kind === 'create')!;
  const targetFieldName =
    pos === 'non_option_field'
      ? 'owner'
      : pos === 'option_field'
        ? 'parent_ref'
        : pos === 'nested_record_option_field'
          ? 'nested'
          : pos === 'option_equality'
            ? 'flag'
            : 'lbl';
  const fieldIr = createPe.kind === 'create' ? createPe.fields.find(f => f.name === targetFieldName) : undefined;
  return exprUsesUnwrapSome(fieldIr?.value) ? 'accepts_narrowed' : 'keeps_option';
});

export const liveRefinedIntSubtyping = createMemoProbe((pair: string): string => {
  const callLine =
    pair === 'narrow_range_to_wide_where'
      ? 'rule test_sub(x: Narrow) -> WideWhere because "Widen." = take_wide(x)'
      : pair === 'wide_where_to_narrow_range'
        ? 'rule test_sub(x: WideWhere) -> Narrow because "Reject." = take_narrow(x)'
        : 'rule test_sub(x: BoundedWhere) -> WideWhere because "Widen." = take_wide(x)';
  const spec = `canon 0.8
area int_probe
type Narrow = Int(min: 1, max: 10)
type BoundedWhere = Int(min: 0, max: 100) where self >= 10
type WideWhere = Int where self >= 0 and self <= 200
rule take_wide(x: WideWhere) -> WideWhere because "Wide." = x
rule take_narrow(x: Narrow) -> Narrow because "Narrow." = x
${callLine}
`;
  const p = parse(spec, 'specs/int_probe.canon');
  const chk = checkProgram([{ file: 'specs/int_probe.canon', ast: p.ast! }]);
  return chk.diagnostics.some(d => d.code === 'E205') ? 'subtype_e205' : 'subtype_ok';
});

const fmtCache = new Map<boolean, string>();
export function liveFmtEffectLet(hasLetInEffect: boolean): string {
  if (fmtCache.has(hasLetInEffect)) return fmtCache.get(hasLetInEffect)!;
  const body = hasLetInEffect ? 'let x = 1\n  state.n := state.n + x' : 'state.n := state.n + 1';
  const spec = `canon 0.8\n\narea ef_probe\n\nstate {\n  n: Int = 0\n}\n\neffect bump() because "Effect."\n{\n  ${body}\n}\n`;
  const out = withTempWorkspace(
    'fmt-effect-probe',
    { 'canon.toml': '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n', 'specs/ef_probe.canon': spec },
    dir => {
      const res = runCanonCli(['fmt', '--check', 'specs/ef_probe.canon'], { cwd: dir });
      return res.status === 2 || res.stderr.includes('E101') ? 'fmt_reject_e101' : 'fmt_ok';
    },
  );
  fmtCache.set(hasLetInEffect, out);
  return out;
}
