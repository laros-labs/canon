import { isDiagnosticCodeDenied } from './config-hygiene.ts';
import type { CoverageFloorRatchetEntry } from './coverage-summary.ts';
import { makeDiagnostic, type Diagnostic, type DiagnosticCode } from './diagnostics.ts';
import { compareCodePoints } from './tokens.ts';
import { ratchetCloneGroupVerdict, ratchetLineLimitVerdict } from './canon_guardrails.rules.canon.ts';

/** Complete exact-clone member lists attached to `W515` diagnostics by emitters (line-number-independent). */
const CLONE_MEMBERS = new WeakMap<Diagnostic, readonly string[]>();
const CONTRACT_RATCHET_KEY = new WeakMap<Diagnostic, string>();
const SPEC_HYGIENE_RATCHET_KEY = new WeakMap<Diagnostic, string>();
const SPEC_HYGIENE_CODES: ReadonlySet<DiagnosticCode> = new Set([
  'W421',
  'W422',
  'W528',
  'W529',
  'W530',
  'W531',
  'W532',
  'W533',
  'W534',
  'W535',
  'W536',
  'W537',
  'W539',
  'W829',
]);

/** Attaches the complete member list (`file::name` keys) to a `W515` clone diagnostic. */
export function attachCloneMembers(diag: Diagnostic, members: readonly string[]): Diagnostic {
  CLONE_MEMBERS.set(diag, members);
  return diag;
}

/** Returns the attached complete member list for a `W515` clone diagnostic, if any. */
export function getCloneMembers(diag: Diagnostic): readonly string[] | undefined {
  return CLONE_MEMBERS.get(diag);
}

/** Attaches a line-number-independent ratchet key to a `W525`/`W526` diagnostic. */
export function attachContractRatchetKey(diag: Diagnostic, key: string): Diagnostic {
  CONTRACT_RATCHET_KEY.set(diag, key);
  return diag;
}

/** Returns the attached ratchet key for a `W525`/`W526` diagnostic, if any. */
export function getContractRatchetKey(diag: Diagnostic): string | undefined {
  return CONTRACT_RATCHET_KEY.get(diag);
}

/** Attaches a line-number-independent ratchet key to a `W528`–`W533` diagnostic. */
export function attachSpecHygieneRatchetKey(diag: Diagnostic, key: string): Diagnostic {
  SPEC_HYGIENE_RATCHET_KEY.set(diag, key);
  return diag;
}

/** Returns the attached ratchet key for a `W528`–`W537` diagnostic, if any. */
export function getSpecHygieneRatchetKey(diag: Diagnostic): string | undefined {
  return SPEC_HYGIENE_RATCHET_KEY.get(diag);
}

/** Attaches a line-number-independent ratchet key to a `W534`–`W537` code-hygiene diagnostic. */
export const attachCodeHygieneRatchetKey = attachSpecHygieneRatchetKey;

/** Returns the attached ratchet key for a `W534`–`W537` code-hygiene diagnostic, if any. */
export const getCodeHygieneRatchetKey = getSpecHygieneRatchetKey;

/** Promotes any warning diagnostic matching `deny` (exact code, `"W*"`, or `"*"`) to `severity: 'error'`. */
export function applyHygieneDenyList(diags: readonly Diagnostic[], deny: readonly string[] | undefined): Diagnostic[] {
  if (deny === undefined || deny.length === 0) return [...diags];
  return diags.map(d => {
    if (d.severity !== 'warning' || !isDiagnosticCodeDenied(d.code, deny)) return d;
    const promoted: Diagnostic = { ...d, severity: 'error' };
    const members = CLONE_MEMBERS.get(d);
    if (members !== undefined) CLONE_MEMBERS.set(promoted, members);
    const ck = CONTRACT_RATCHET_KEY.get(d);
    if (ck !== undefined) CONTRACT_RATCHET_KEY.set(promoted, ck);
    const sk = SPEC_HYGIENE_RATCHET_KEY.get(d);
    if (sk !== undefined) SPEC_HYGIENE_RATCHET_KEY.set(promoted, sk);
    return promoted;
  });
}

export interface HygieneRatchetBaseline {
  readonly version: 1;
  readonly line_budgets: Readonly<Record<string, number>>;
  readonly clones: readonly string[];
  readonly contract_clones?: readonly string[];
  readonly spec_hygiene?: readonly string[];
  readonly coverage_floors?: Readonly<Record<string, CoverageFloorRatchetEntry>>;
}

export interface RatchetApplyResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly regressions: number;
  readonly improvements: number;
}

function parseLineCountFromW514(message: string): number | null {
  const m = /\bhas\s+(\d+)\s+lines\b/.exec(message);
  if (m === null) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Computes a deterministic, line-number-independent signature for any `W515` clone warning
 * so benign edits shifting line numbers never cause false ratchet regressions.
 */
export function cloneRatchetKey(diag: Diagnostic): string {
  const attached = getCloneMembers(diag);
  if (attached !== undefined && attached.length > 0) {
    const sorted = [...attached].sort(compareCodePoints);
    return `n=${attached.length}|${sorted.join('|')}`;
  }
  const occ = /\(\d+ nodes,\s*(\d+) occurrences\)/.exec(diag.message);
  const quoted = [...diag.message.matchAll(/"([^"]+)"/g)].map(m => m[1]!);
  const refs: string[] = [];
  for (let i = 0; i < quoted.length; i++) {
    const q = quoted[i]!;
    const colon = q.lastIndexOf(':');
    const isFileLine = colon > 0 && /^\d+$/.test(q.slice(colon + 1));
    if (isFileLine && i > 0) {
      const prev = refs.pop();
      refs.push(`${q.slice(0, colon)}::${prev ?? ''}`);
    } else if (!isFileLine) {
      refs.push(q);
    }
  }
  const normalized = refs.map(r => (r.includes('::') ? r : `${diag.file}::${r}`)).sort(compareCodePoints);
  const base = normalized.length > 0 ? normalized.join('|') : `${diag.file}::${diag.message.replace(/:\d+/g, '')}`;
  return occ !== null ? `n=${occ[1]}|${base}` : base;
}

function assignOrdinalKeys(diags: readonly Diagnostic[]): Map<number, string> {
  const entries: Array<{ idx: number; code: string; file: string; line: number; col: number; base: string }> = [];
  for (let i = 0; i < diags.length; i++) {
    const d = diags[i]!;
    let base: string | null = null;
    if (d.code === 'W525' || d.code === 'W526') {
      base = getContractRatchetKey(d) ?? `${d.code}|${d.file}|${d.area ?? ''}`;
    } else if (SPEC_HYGIENE_CODES.has(d.code)) {
      base = getSpecHygieneRatchetKey(d) ?? `${d.code}|${d.file}|${d.area ?? ''}`;
    }
    if (base !== null) {
      entries.push({ idx: i, code: d.code, file: d.file, line: d.span.start.line, col: d.span.start.col, base });
    }
  }
  entries.sort(
    (a, b) =>
      compareCodePoints(a.base, b.base) ||
      compareCodePoints(a.file, b.file) ||
      a.line - b.line ||
      a.col - b.col ||
      compareCodePoints(a.code, b.code),
  );
  const counts = new Map<string, number>();
  const out = new Map<number, string>();
  for (const e of entries) {
    const n = (counts.get(e.base) ?? 0) + 1;
    counts.set(e.base, n);
    out.set(e.idx, n === 1 ? e.base : `${e.base}#${n}`);
  }
  return out;
}

/** Builds a sorted deterministic ratchet baseline from current `W514`/`W515` warnings. */
export function buildRatchetBaselineFromDiagnostics(diags: readonly Diagnostic[]): HygieneRatchetBaseline {
  const budgets: Record<string, number> = {};
  const cloneSet = new Set<string>();
  const contractCloneSet = new Set<string>();
  const specHygieneSet = new Set<string>();
  const ordinalKeys = assignOrdinalKeys(diags);

  for (let i = 0; i < diags.length; i++) {
    const d = diags[i]!;
    if (d.code === 'W514') {
      const count = parseLineCountFromW514(d.message);
      if (count !== null && (budgets[d.file] === undefined || count > budgets[d.file]!)) {
        budgets[d.file] = count;
      }
    } else if (d.code === 'W515') {
      cloneSet.add(cloneRatchetKey(d));
    } else if (d.code === 'W525' || d.code === 'W526') {
      contractCloneSet.add(ordinalKeys.get(i)!);
    } else if (SPEC_HYGIENE_CODES.has(d.code)) {
      specHygieneSet.add(ordinalKeys.get(i)!);
    }
  }

  const sortedBudgets: Record<string, number> = {};
  for (const k of Object.keys(budgets).sort(compareCodePoints)) {
    sortedBudgets[k] = budgets[k]!;
  }
  const sortedContracts = [...contractCloneSet].sort(compareCodePoints);
  const sortedSpecHygiene = [...specHygieneSet].sort(compareCodePoints);
  return {
    version: 1,
    line_budgets: sortedBudgets,
    clones: [...cloneSet].sort(compareCodePoints),
    ...(sortedContracts.length > 0 ? { contract_clones: sortedContracts } : {}),
    ...(sortedSpecHygiene.length > 0 ? { spec_hygiene: sortedSpecHygiene } : {}),
  };
}

/** Serializes a {@link HygieneRatchetBaseline} with stable 2-space formatting and trailing newline. */
export function serializeHygieneRatchetJson(baseline: HygieneRatchetBaseline): string {
  return `${JSON.stringify(baseline, null, 2)}\n`;
}

/** Parses and validates a ratchet baseline JSON string. */
export function parseHygieneRatchetJson(raw: string, label = 'hygiene-ratchet.json'): HygieneRatchetBaseline {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid ratchet JSON in "${label}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`Invalid ratchet baseline "${label}": expected JSON object.`);
  }
  const rec = obj as Record<string, unknown>;
  if (rec.version !== 1) {
    throw new Error(`Unsupported ratchet baseline version in "${label}": expected 1.`);
  }
  if (rec.line_budgets === null || typeof rec.line_budgets !== 'object' || Array.isArray(rec.line_budgets)) {
    throw new Error(`Invalid ratchet baseline "${label}": missing "line_budgets" map.`);
  }
  const budgets: Record<string, number> = {};
  for (const [k, v] of Object.entries(rec.line_budgets as Record<string, unknown>)) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
      throw new Error(`Invalid line budget for "${k}" in "${label}": expected positive integer.`);
    }
    budgets[k] = v;
  }
  if (!Array.isArray(rec.clones) || rec.clones.some(x => typeof x !== 'string')) {
    throw new Error(`Invalid ratchet baseline "${label}": "clones" must be a string array.`);
  }
  if (rec.contract_clones !== undefined && (!Array.isArray(rec.contract_clones) || rec.contract_clones.some(x => typeof x !== 'string'))) {
    throw new Error(`Invalid ratchet baseline "${label}": "contract_clones" must be a string array.`);
  }
  if (rec.spec_hygiene !== undefined && (!Array.isArray(rec.spec_hygiene) || rec.spec_hygiene.some(x => typeof x !== 'string'))) {
    throw new Error(`Invalid ratchet baseline "${label}": "spec_hygiene" must be a string array.`);
  }
  let coverageFloors: Record<string, CoverageFloorRatchetEntry> | undefined;
  if (rec.coverage_floors !== undefined) {
    if (rec.coverage_floors === null || typeof rec.coverage_floors !== 'object' || Array.isArray(rec.coverage_floors)) {
      throw new Error(`Invalid ratchet baseline "${label}": "coverage_floors" must be an object map.`);
    }
    coverageFloors = {};
    for (const [area, entry] of Object.entries(rec.coverage_floors as Record<string, unknown>)) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Invalid coverage floor for "${area}" in "${label}": expected { line_pct, branch_pct }.`);
      }
      const floorRec = entry as Record<string, unknown>;
      const linePct = floorRec.line_pct;
      const branchPct = floorRec.branch_pct;
      if (
        typeof linePct !== 'number' ||
        !Number.isFinite(linePct) ||
        linePct < 0 ||
        linePct > 100 ||
        typeof branchPct !== 'number' ||
        !Number.isFinite(branchPct) ||
        branchPct < 0 ||
        branchPct > 100
      ) {
        throw new Error(`Invalid coverage floor for "${area}" in "${label}": line_pct and branch_pct must be numbers between 0 and 100.`);
      }
      coverageFloors[area] = { line_pct: linePct, branch_pct: branchPct };
    }
  }
  return {
    version: 1,
    line_budgets: budgets,
    clones: [...(rec.clones as string[])],
    ...(rec.contract_clones !== undefined ? { contract_clones: [...(rec.contract_clones as string[])] } : {}),
    ...(rec.spec_hygiene !== undefined ? { spec_hygiene: [...(rec.spec_hygiene as string[])] } : {}),
    ...(coverageFloors !== undefined ? { coverage_floors: coverageFloors } : {}),
  };
}

/**
 * Enforces downward-only hygiene ratcheting: new or worsening `W514`/`W515`/`W525`/`W526` findings
 * are promoted to `severity: 'error'`, while grandfathered non-worsening findings remain warnings.
 */
export function applyHygieneRatchet(diags: readonly Diagnostic[], baseline: HygieneRatchetBaseline): RatchetApplyResult {
  const baselineClones = new Set(baseline.clones);
  const baselineContractClones = new Set(baseline.contract_clones ?? []);
  const baselineSpecHygiene = new Set(baseline.spec_hygiene ?? []);
  const out: Diagnostic[] = [];
  let regressions = 0;
  let improvements = 0;
  const seenW514Files = new Set<string>();
  const seenClones = new Set<string>();
  const seenContractClones = new Set<string>();
  const seenSpecHygiene = new Set<string>();

  const parsedBaselineClones = baseline.clones.map(c => parseCloneRatchetKey(c));
  const ordinalKeys = assignOrdinalKeys(diags);

  for (let i = 0; i < diags.length; i++) {
    const d = diags[i]!;
    if (d.severity === 'error') {
      if (d.code === 'W514') seenW514Files.add(d.file);
      else if (d.code === 'W515') seenClones.add(cloneRatchetKey(d));
      else if (d.code === 'W525' || d.code === 'W526') seenContractClones.add(ordinalKeys.get(i)!);
      else if (SPEC_HYGIENE_CODES.has(d.code)) seenSpecHygiene.add(ordinalKeys.get(i)!);
      out.push(d);
      continue;
    }
    if (d.code === 'W514') {
      seenW514Files.add(d.file);
      const count = parseLineCountFromW514(d.message);
      const cap = baseline.line_budgets[d.file];
      const baselineState = cap !== undefined && count !== null ? 'baseline_present' : 'baseline_absent';
      const delta =
        cap !== undefined && count !== null
          ? count < cap
            ? 'delta_lower'
            : count === cap
              ? 'delta_equal'
              : 'delta_higher'
          : 'delta_higher';
      const verdict = ratchetLineLimitVerdict(baselineState, delta);
      if (verdict === 'fail_regression') {
        regressions += 1;
        out.push(
          makeDiagnostic(
            'W514',
            d.file,
            d.span,
            `${d.message} [ratchet failure: ${cap === undefined ? 'file not in baseline' : `exceeds baseline ${cap} lines`}]`,
            { severity: 'error', ...(d.area !== undefined ? { area: d.area } : {}) },
          ),
        );
      } else {
        if (verdict === 'pass_improved') improvements += 1;
        out.push(
          verdict === 'pass_improved'
            ? makeDiagnostic('W514', d.file, d.span, d.message, {
                severity: 'warning',
                ...(d.area !== undefined ? { area: d.area } : {}),
                hint: `Ratchet cap for "${d.file}" can be tightened from ${cap} to ${count} via "--ratchet-update".`,
              })
            : d,
        );
      }
      continue;
    }

    if (d.code === 'W515') {
      const key = cloneRatchetKey(d);
      seenClones.add(key);
      const exactKeyMatch = baselineClones.has(key);
      const curParsed = parseCloneRatchetKey(key);
      const exactBaseline = !exactKeyMatch ? parsedBaselineClones.find(base => isExactCloneMatch(base, curParsed)) : undefined;
      const shrunkFromBaseline = !exactKeyMatch ? parsedBaselineClones.find(base => isShrunkOfBaseline(base, curParsed)) : undefined;
      const cloneRelation =
        exactBaseline !== undefined
          ? 'clone_exact_match'
          : shrunkFromBaseline !== undefined
            ? 'clone_shrunk'
            : !exactKeyMatch
              ? 'clone_new_or_expanded'
              : 'clone_exact_match';
      const cloneVerdict = ratchetCloneGroupVerdict(cloneRelation);
      if (exactBaseline !== undefined) {
        seenClones.add(exactBaseline.raw);
        out.push(d);
        continue;
      }
      if (shrunkFromBaseline !== undefined && cloneVerdict === 'pass_improved') {
        seenClones.add(shrunkFromBaseline.raw);
        improvements += 1;
        const shrunkDiag = makeDiagnostic('W515', d.file, d.span, d.message, {
          severity: 'warning',
          ...(d.area !== undefined ? { area: d.area } : {}),
          hint: 'Duplicate group shrank compared to ratchet baseline; tighten via "--ratchet-update".',
        });
        const shrunkMembers = getCloneMembers(d);
        out.push(shrunkMembers !== undefined ? attachCloneMembers(shrunkDiag, shrunkMembers) : shrunkDiag);
      } else if (cloneVerdict === 'fail_regression') {
        regressions += 1;
        const failedDiag = makeDiagnostic('W515', d.file, d.span, `${d.message} [ratchet failure: new clone not in baseline]`, {
          severity: 'error',
          ...(d.area !== undefined ? { area: d.area } : {}),
        });
        const failedMembers = getCloneMembers(d);
        out.push(failedMembers !== undefined ? attachCloneMembers(failedDiag, failedMembers) : failedDiag);
      } else {
        out.push(d);
      }
      continue;
    }

    if (d.code === 'W525' || d.code === 'W526') {
      const key = ordinalKeys.get(i)!;
      seenContractClones.add(key);
      if (baselineContractClones.has(key)) {
        out.push(d);
      } else {
        regressions += 1;
        const failedDiag = makeDiagnostic(
          d.code,
          d.file,
          d.span,
          `${d.message} [ratchet failure: new duplicate contract not in baseline]`,
          { severity: 'error', ...(d.area !== undefined ? { area: d.area } : {}) },
        );
        out.push(attachContractRatchetKey(failedDiag, getContractRatchetKey(d) ?? key));
      }
      continue;
    }

    if (SPEC_HYGIENE_CODES.has(d.code)) {
      const baseKey = getSpecHygieneRatchetKey(d) ?? `${d.code}|${d.file}|${d.area ?? ''}`;
      const key = ordinalKeys.get(i)!;
      seenSpecHygiene.add(key);
      if (baselineSpecHygiene.has(key)) {
        out.push(d);
        continue;
      }
      if (d.code === 'W531' || d.code === 'W537') {
        const parts = baseKey.split('|');
        if (parts.length === 4 && (d.code !== 'W537' || parts[2] === 'unrolled')) {
          const prefix = `${parts[0]}|${parts[1]}|${parts[2]}|`;
          const curMembers = parts[3]!.split(',').filter(Boolean);
          const shrunkBase = [...baselineSpecHygiene].find(bk => {
            if (!bk.startsWith(prefix)) return false;
            const baseSet = new Set(bk.slice(prefix.length).split(',').filter(Boolean));
            return curMembers.length > 0 && curMembers.length < baseSet.size && curMembers.every(m => baseSet.has(m));
          });
          if (shrunkBase !== undefined) {
            seenSpecHygiene.add(shrunkBase);
            improvements += 1;
            const label = d.code === 'W531' ? 'Unfactored law group' : 'Unrolled test group';
            const shrunkDiag = makeDiagnostic(d.code, d.file, d.span, d.message, {
              severity: 'warning',
              ...(d.area !== undefined ? { area: d.area } : {}),
              ...(d.because !== undefined ? { because: d.because } : {}),
              hint: `${label} shrank compared to ratchet baseline; tighten via "--ratchet-update".`,
            });
            out.push(attachSpecHygieneRatchetKey(shrunkDiag, baseKey));
            continue;
          }
        }
      }
      if (d.code === 'W530') {
        const parts = baseKey.split('|');
        if (parts.length === 3 && parts[1]!.includes('::') && !parts[2]!.includes('::')) {
          const prefix = `${parts[0]}|${parts[1]}|`;
          const matchedBase = [...baselineSpecHygiene].find(bk => bk.startsWith(prefix) && !bk.slice(prefix.length).includes('::'));
          if (matchedBase !== undefined) {
            seenSpecHygiene.add(matchedBase);
            out.push(d);
            continue;
          }
        }
      }
      regressions += 1;
      const failedDiag = makeDiagnostic(
        d.code,
        d.file,
        d.span,
        `${d.message} [ratchet failure: new spec hygiene finding not in baseline]`,
        {
          severity: 'error',
          ...(d.area !== undefined ? { area: d.area } : {}),
          ...(d.because !== undefined ? { because: d.because } : {}),
          ...(d.hint !== undefined ? { hint: d.hint } : {}),
        },
      );
      out.push(attachSpecHygieneRatchetKey(failedDiag, baseKey));
      continue;
    }

    out.push(d);
  }

  for (const f of Object.keys(baseline.line_budgets)) {
    if (!seenW514Files.has(f)) improvements += 1;
  }
  for (const c of baseline.clones) {
    if (!seenClones.has(c)) improvements += 1;
  }
  for (const c of baselineContractClones) {
    if (!seenContractClones.has(c)) improvements += 1;
  }
  for (const c of baselineSpecHygiene) {
    if (!seenSpecHygiene.has(c)) improvements += 1;
  }

  return { diagnostics: out, regressions, improvements };
}

function isExactCloneMatch(
  base: { readonly count: number; readonly members: ReadonlyMap<string, number> },
  cur: { readonly count: number; readonly members: ReadonlyMap<string, number> },
): boolean {
  if (base.count !== cur.count) return false;
  const totalRecordedInBase = [...base.members.values()].reduce((acc, n) => acc + n, 0);
  if (totalRecordedInBase >= base.count) {
    if (base.members.size !== cur.members.size) return false;
    for (const [m, c] of cur.members.entries()) {
      if (base.members.get(m) !== c) return false;
    }
    return true;
  }
  if (base.members.size === 0) return false;
  for (const [m, bc] of base.members.entries()) {
    if ((cur.members.get(m) ?? 0) < bc) return false;
  }
  return true;
}

/**
 * True when `cur` is a strict shrink of `base`: every current member still fits its recorded
 * baseline count, and members absent from the (possibly legacy truncated) baseline count at
 * most `unrecorded = max(0, base.count - totalRecordedInBase)` slots.
 */
function isShrunkOfBaseline(
  base: { readonly count: number; readonly members: ReadonlyMap<string, number> },
  cur: { readonly count: number; readonly members: ReadonlyMap<string, number> },
): boolean {
  if (base.count <= cur.count) return false;
  const totalRecordedInBase = [...base.members.values()].reduce((acc, n) => acc + n, 0);
  const unrecorded = Math.max(0, base.count - totalRecordedInBase);
  let overlap = 0;
  let missing = 0;
  for (const [m, c] of cur.members.entries()) {
    const baseCount = base.members.get(m) ?? 0;
    overlap += Math.min(c, baseCount);
    if (c > baseCount) {
      missing += c - baseCount;
      if (missing > unrecorded) return false;
    }
  }
  if (unrecorded > 0 && overlap === 0) return false;
  return true;
}

function parseCloneRatchetKey(key: string): {
  readonly raw: string;
  readonly count: number;
  readonly members: ReadonlyMap<string, number>;
} {
  let rest = key;
  let explicitCount: number | undefined;
  const m = /^n=(\d+)\|(.*)$/.exec(key);
  if (m !== null) {
    explicitCount = Number(m[1]);
    rest = m[2]!;
  }
  const tokens = rest.length > 0 ? rest.split('|') : [];
  const members = new Map<string, number>();
  for (const t of tokens) members.set(t, (members.get(t) ?? 0) + 1);
  return { raw: key, count: explicitCount ?? tokens.length, members };
}
