/**
 * Dogfood adapter binding for `specs/canon_targets/canon_markdown.canon`.
 * Exercises the live readable `markdownEmitter` across all 9 canonical chapters
 * (dev + user modes), verifying zero `canon` fences, target-language surfaces in `dev`,
 * zero fenced code blocks in `user`, chapter ordering, prose/embed splicing,
 * determinism, and no host paths.
 */

import { buildEmitterProgramBundle, checkProgram, parse } from '../../src/core/index.ts';
import { markdownChapterOrder, markdownChapterTitle } from '../../src/targets/canon_targets.rules.canon.ts';
import type { MarkdownChapter } from '../../src/targets/canon_targets.types.canon.ts';
import { generateMarkdownForArea, markdownEmitter } from '../../src/targets/markdown/emitter.ts';

const PROBE_SPEC = `canon 1.0

-- Settlement ledger probe verifying every chapter of the readable Markdown compiler.

area md_probe
  binds fn live_probe_status(c: ProbeCase) -> Bool = "./noop.ts"::liveProbeStatus

pub const MAX_ITEMS: Int because "Caps list size." = 10

pub enum Status =
  | pending
  | active
  subset ActiveOnly = active

enum ProbeCase = probe_ok | probe_edge

mixin Timestamps {
  static created_at: Int
}

pub entity Item {
  key id: String
  var name: String = "untitled"
  ghost seen: Bool = false
  ...Timestamps
  index by_name(name)
  unique uniq_id(id)
}

state {
  var total: Int = 0
}

pub rule clamp_count(n: Int) -> Int
  because "Keeps count non-negative." ["DEC-101"]
  = if n < 0 then 0 else n

pub grid status_label(s: Status) -> String
  because "Maps status to display label." ["DEC-102"]
{
  | s       | => label    |
  | pending | => "wait"   |
  | active  | => "active" |
}

check ensure_room(n: Int) ! String
  because "Rejects values beyond cap."
{
  refuse when n > MAX_ITEMS => "full"
}

effect bump_total(delta: Int)
  because "Advances counter."
{
  state.total := state.total + delta
}

pub query current_total() -> Int
  because "Reads current counter."
{
  return state.total
}

pub action add_item(n: Int) -> Int ! String
  because "Adds clamped item count." ["DEC-103"]
{
  refuse when n > MAX_ITEMS => "full"
  check ensure_room(n)
  effect bump_total(clamp_count(n))
  return next(state.total)
}

pub view PublicItem of Item
  because "Exposes safe item fields." ["DEC-104"]
{
  keep id
  drop created_at
  drop seen
  redact name when true => "[hidden]" else name
}

pub port Notifier because "Outbound notification port." ["DEC-105"] {
  @idempotent
  op send(msg: String) -> Result<Unit, String>
    because "Delivers a notification message."
}

pub extern fn digest(input: String) -> String
  because "Deterministic digest helper."

assume positive_cap
  because "Cap is always positive."
{
  MAX_ITEMS > 0
}

invariant non_negative_total
  because "Total never drops below zero."
{
  state.total >= 0
}

law clamp_non_negative [pure]
  because "clamp_count never yields a negative value."
{
  for any n: Int(min: -2, max: 2):
    clamp_count(n) >= 0
}

law live_probe_parity [pure]
  because "Host probe function matches expectations."
{
  for any c: ProbeCase:
    live_probe_status(c) == true
}

example "smoke example"
  because "Verifies clamp_count example."
{
  expect clamp_count(-1) == 0
}
`;

let cachedDocs: readonly [string, string, string] | null = null;

function getDocs(): readonly [string, string, string] {
  if (cachedDocs === null) {
    const file = 'specs/md_probe.canon';
    const parsed = parse(PROBE_SPEC, file);
    if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`md_probe parse failed: ${parsed.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`);
    }
    const checked = checkProgram([{ file, ast: parsed.ast }]);
    if (checked.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`md_probe check failed: ${checked.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`);
    }
    const area = checked.program.areaOrder[0]!;
    const devDoc1 = generateMarkdownForArea(area, checked.program);
    const devDoc2 = markdownEmitter.emitProgram!({ bundle: buildEmitterProgramBundle(checked.program) })[0]?.content ?? '';
    const userDoc = generateMarkdownForArea(area, checked.program, { audience: 'user' });
    cachedDocs = [devDoc1, devDoc2, userDoc];
  }
  return cachedDocs;
}

const ORDERED_CHAPTERS: readonly MarkdownChapter[] = [
  'md_ch_state_entities',
  'md_ch_data_model',
  'md_ch_decision_grids',
  'md_ch_operations',
  'md_ch_views_boundaries',
  'md_ch_rules',
  'md_ch_invariants_laws',
  'md_ch_decision_traceability',
  'md_ch_verification_examples',
];

/** Verifies that the live readable Markdown compiler emits every chapter cleanly and deterministically. */
export function liveMarkdownChapterOk(ch: string): boolean {
  const chapter = ch as MarkdownChapter;
  const [doc1, doc2, userDoc] = getDocs();
  if (doc1 !== doc2) return false;
  if (doc1.includes(process.cwd()) || userDoc.includes(process.cwd())) return false;
  if (doc1.includes('| Variant |')) return false;
  if (doc1.includes('> **Rationale:**')) return false;
  // Wave 2: zero raw `canon` code fences in dev; zero fenced code blocks of ANY kind in user.
  if (doc1.includes('```canon')) return false;
  if (userDoc.includes('```')) return false;
  // User mode must never leak dropped, ghost, or internal harness symbols.
  if (userDoc.includes('created_at') || userDoc.includes('seen') || userDoc.includes('ProbeCase') || userDoc.includes('live_probe_parity')) {
    return false;
  }

  const ord = markdownChapterOrder(chapter);
  const heading = `## ${markdownChapterTitle(chapter)}`;
  const idx = doc1.indexOf(heading);
  if (idx < 0) return false;

  // Enforce strict narrative chapter ordering across the rendered document.
  for (const other of ORDERED_CHAPTERS) {
    const otherOrd = markdownChapterOrder(other);
    const otherIdx = doc1.indexOf(`## ${markdownChapterTitle(other)}`);
    if (otherIdx < 0) return false;
    if (otherOrd < ord && otherIdx >= idx) return false;
    if (otherOrd > ord && otherIdx <= idx) return false;
  }

  if (chapter === 'md_ch_data_model' && !doc1.includes('```ts')) return false;
  if (chapter === 'md_ch_operations' && !doc1.includes('Refuses with')) return false;
  if (chapter === 'md_ch_views_boundaries' && !doc1.includes('Dropped fields (never serialized): `created_at`, `seen`.')) return false;
  if (chapter === 'md_ch_decision_traceability' && !doc1.includes('`DEC-101`')) return false;
  if (chapter === 'md_ch_verification_examples') {
    const appendix = doc1.slice(idx);
    if (!appendix.includes('### Host Binding Conformance')) return false;
    if (!appendix.includes('### Verification Harness Types')) return false;
    if (!appendix.includes('`ProbeCase`')) return false;
    if (!appendix.includes('`live_probe_parity`')) return false;
  }
  return true;
}
