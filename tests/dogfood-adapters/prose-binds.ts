/**
 * Live dogfood conformance binding for `specs/canon_core/canon_prose.canon`
 * (`canon_guardrails::live_prose_check_ok`).
 */

import type { ProseAudience, ProseRefTargetKind } from '../../src/core/canon_guardrails.types.canon.ts';
import { checkFile, parse } from '../../src/core/index.ts';

function refForTarget(target: ProseRefTargetKind): string {
  switch (target) {
    case 'pref_pub_const':
      return '@[PUB_LIMIT]';
    case 'pref_pub_symbol':
      return '@[pub_double]';
    case 'pref_private_symbol':
      return '@[priv_double]';
    case 'pref_ghost_symbol':
      return '@[ghost_double]';
    case 'pref_dropped_view_field':
      return '@[AccountView.secret]';
    case 'pref_pub_safe_example':
      return '@["pub safe ex"]';
    case 'pref_ghost_example':
      return '@["ghost ex"]';
    case 'pref_private_example':
      return '@["priv ex"]';
    case 'pref_unresolved':
      return '@[NoSuchTarget]';
  }
}

function expectedDiagCode(aud: ProseAudience, tgt: ProseRefTargetKind): 'E201' | 'E320' | 'E343' | null {
  if (tgt === 'pref_unresolved') return 'E201';
  if (aud === 'prose_dev_internal') return null;
  if (tgt === 'pref_ghost_symbol' || tgt === 'pref_ghost_example') return 'E320';
  if (tgt === 'pref_private_symbol' || tgt === 'pref_dropped_view_field' || tgt === 'pref_private_example') return 'E343';
  return null;
}

export function liveProseCheckOk(aud: ProseAudience, tgt: ProseRefTargetKind): boolean {
  const prefix = aud === 'prose_pub_user' ? 'pub prose' : 'prose';
  const ref = refForTarget(tgt);
  const src = `canon 1.0

area prose_probe

pub const PUB_LIMIT: Int = 5

pub record Account {
  id: String
  secret: String
}

pub view AccountView of Account because "Public account view omits secret field." {
  keep id
  drop secret
}

pub rule pub_double(x: Int) -> Int
  because "Public doubling rule for prose verification."
  = x * 2

rule priv_double(x: Int) -> Int
  because "Private doubling rule for prose verification."
  = x * 2

ghost rule ghost_double(x: Int) -> Int
  because "Ghost doubling rule for prose verification."
  = x * 2

example "pub safe ex"
  because "Touches only public rules."
{
  expect pub_double(2) == 4
}

example "priv ex"
  because "Touches a private helper rule."
{
  expect priv_double(2) == 4
}

example "ghost ex"
  because "Touches a ghost helper rule."
{
  expect ghost_double(2) == 4
}

${prefix} {
  See ${ref} for details.
}
`;
  const parsed = parse(src, 'prose_probe.canon');
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
    return false;
  }
  const checked = checkFile({ file: 'prose_probe.canon', ast: parsed.ast }, { skipRuntimeChecks: true });
  const proseCodes = checked.diagnostics
    .filter(d => d.severity === 'error' && (d.code === 'E201' || d.code === 'E320' || d.code === 'E343'))
    .map(d => d.code);
  const expected = expectedDiagCode(aud, tgt);
  if (expected === null) return proseCodes.length === 0;
  return proseCodes.length === 1 && proseCodes[0] === expected;
}
