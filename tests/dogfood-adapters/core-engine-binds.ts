import { findBashProtectedWriteTarget } from '../../src/core/hook-rules.ts';
import { evaluatePreToolHook } from '../../src/core/hook.ts';
import { checkSpecSources, createMemoProbe } from './probe-helpers.ts';

function evalCoreRoughEdgeCase(c: string): boolean {
  switch (c) {
    case 'w415_disjoint_quantifiers': {
      const members = Array.from({ length: 17 }, (_, i) => `v_${i}`).join(' | ');
      const disjoint = checkSpecSources([
        {
          path: 'disjoint.canon',
          content: `canon 0.8
area disjoint
enum E1 = ${members}
enum E2 = ${members}
rule r1(a: E1) -> Bool because "One." = a == v_0 or a != v_0
rule r2(b: E2) -> Bool because "Two." = b == v_0 or b != v_0
law independent_bundle [pure]
  because "Two disjoint 17-member enums."
{
  for any a: E1, b: E2:
    r1(a) and r2(b)
}
`,
        },
      ]);
      const connected = checkSpecSources([
        {
          path: 'connected.canon',
          content: `canon 0.8
area connected
enum E1 = a0 | a1 | a2
enum E2 = b0 | b1 | b2
rule pair_ok(a: E1, b: E2) -> Bool because "Connected." = (a == a0 and b == b0) or true
law connected_small [pure]
  because "Variables interact and prod <= 256."
{
  for any a: E1, b: E2:
    pair_ok(a, b)
}
`,
        },
      ]);
      const w415 = disjoint.diagnostics.filter((d) => d.code === 'W415');
      return (
        w415.length === 1 &&
        w415[0]!.message.includes('289-tuple Cartesian product') &&
        !connected.diagnostics.some((d) => d.code === 'W415')
      );
    }

    case 'w415_large_cartesian_product': {
      const five = 'k0 | k1 | k2 | k3 | k4';
      const four = 'f0 | f1 | f2 | f3';
      const big = checkSpecSources([
        {
          path: 'big_prod.canon',
          content: `canon 0.8
area big_prod
enum E5 = ${five}
enum E4 = ${four}
rule combo(a: E5, b: E4, c: E4, d: E4, e: E4) -> Bool
  because "All five appear together (>1024 tuples)."
  = a == k0 or b == f0 or c == f0 or d == f0 or e == f0 or true
law huge_connected [pure]
  because "5 * 4^4 = 1280 > 1024 tuples."
{
  for any a: E5, b: E4, c: E4, d: E4, e: E4:
    combo(a, b, c, d, e)
}
`,
        },
      ]);
      const w415 = big.diagnostics.filter((d) => d.code === 'W415');
      return w415.length === 1 && w415[0]!.message.includes('1280-tuple finite quantifier Cartesian product');
    }

    case 'heredoc_readonly_allowed': {
      const cmd = `bun - <<'EOF'\nconst x = 3;\nif (x >= 2) console.log('canon.toml', 'specs/a.canon');\nEOF`;
      const hookRes = evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }));
      const rawHit = findBashProtectedWriteTarget(cmd, {
        isProtected: (t) => t.includes('canon.toml') || t.includes('specs/'),
        isFindTargetProtected: (t) => t.includes('specs/'),
      });
      return hookRes.allow && rawHit === null;
    }

    case 'heredoc_writes_still_blocked': {
      const cmds = [
        `cat <<'EOF' > specs/a.canon\nhi\nEOF`,
        `node - <<'EOF'\nfs.writeFileSync('specs/a.canon', '')\nEOF`,
        `bash <<'EOF'\nrm specs/a.canon\nEOF`,
      ];
      return cmds.every((command) => !evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command } })).allow);
    }

    default:
      throw new Error(`Unknown CoreRoughEdgeCase "${c}"`);
  }
}

/** Memoized core rough-edge probe bound by `canon_core::live_core_rough_edge_case`. */
export const liveCoreRoughEdgeCase = createMemoProbe(evalCoreRoughEdgeCase);
