/**
 * Adapter honesty (`W535`), code record/revision shadow twins & export liveness
 * (`W536`), and test hygiene (`W537`) pure Core evaluators.
 *
 * Consumes `classifyAdapterHonesty`, `classifyCodeLiveness`, and
 * `classifyTestHygiene` from `canon_guardrails.rules.canon.ts`.
 * Pure module: zero `node:*`, `bun:*`, `typescript`, or `src/cli/` imports.
 */

import {
  classifyAdapterHonesty,
  classifyCodeLiveness,
  classifyTestHygiene,
  recordTwinExemptByHeritage,
} from '../canon_guardrails.rules.canon.ts';
import type { AdapterHonestyVerdict, CodeIslandVerdict, TestHygieneVerdict } from '../canon_guardrails.types.canon.ts';
import { selectProgressiveBand } from '../clone-groups.ts';
import type { CanonConfig } from '../config.ts';
import { shouldUseProgressiveBands } from '../config-hygiene.ts';
import type { ProgramEnv } from '../env.ts';
import type { IrExpr } from '../ir/types.ts';
import { toPosixPath } from '../paths.ts';
import { unwrapType } from '../types.ts';
import type { CodeExportSymbol, CodeRecordShape, CodeTestBlock } from './code-ast.ts';

const REVISION_SUFFIX_RE = /^(.*?)(?:_v\d+|V\d+|_new|New|_old|Old|_legacy|Legacy|_next|Next|_draft|Draft|_copy|Copy|_alt|Alt)$/;
const REVISION_PREFIX_RE =
  /^(?:legacy_|Legacy(?=[A-Z])|old_|Old(?=[A-Z])|new_|New(?=[A-Z])|draft_|Draft(?=[A-Z])|copy_|Copy(?=[A-Z])|alt_|Alt(?=[A-Z]))([A-Za-z0-9].*)$/;
const MIN_SHARED_RECORD_FIELDS = 4;
const RECORD_JACCARD_THRESHOLD = 0.8;
const RECORD_CONTAINMENT_THRESHOLD = 0.85;
const MIN_UNROLLED_TEST_GROUP = 3;
const MIN_UNROLLED_TEST_NODES = 6;
const DOM_ELEMENT_BASE_RE = /(?:^|\.)(?:LitElement|ReactiveElement|HTMLElement|HTML[A-Za-z0-9]*Element|SVGElement|Element)$/;

function extractBaseIdentifiers(rawBase: string): readonly string[] {
  const noGenerics = rawBase.replace(/<[^>]*>/g, '');
  const out: string[] = [];
  const clean = noGenerics.trim();
  if (clean.length > 0 && !clean.includes('(')) out.push(clean);
  const re = /[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noGenerics)) !== null) {
    if (!out.includes(m[0])) out.push(m[0]);
  }
  return out;
}

/** Returns `true` if `rec` extends a DOM / Web-Component base class directly or transitively (incl. mixin calls). */
export function isWebComponentOrDomClass(
  rec: CodeRecordShape,
  byName: ReadonlyMap<string, CodeRecordShape>,
  visiting: Set<string> = new Set(),
): boolean {
  if (rec.kind !== 'class') return false;
  const key = `${rec.file}::${rec.name}`;
  if (visiting.has(key)) return false;
  visiting.add(key);
  for (const rawBase of rec.extendsBaseNames ?? rec.baseNames) {
    for (const clean of extractBaseIdentifiers(rawBase)) {
      if (DOM_ELEMENT_BASE_RE.test(clean)) {
        visiting.delete(key);
        return true;
      }
      const parent = byName.get(clean);
      if (parent !== undefined && isWebComponentOrDomClass(parent, byName, visiting)) {
        visiting.delete(key);
        return true;
      }
    }
  }
  visiting.delete(key);
  return false;
}

function isContractAllowlistedTwin(allowlist: readonly string[] | undefined, file: string, declName: string, typeKey: string): boolean {
  if (allowlist === undefined || allowlist.length === 0) return false;
  const normFile = toPosixPath(file);
  const fullPair = `${normFile}::${declName}|${typeKey}`;
  const namePair = `${declName}|${typeKey}`;
  const fileDecl = `${normFile}::${declName}`;
  for (const raw of allowlist) {
    const entry = raw.trim();
    if (entry === fullPair || entry === namePair || entry === fileDecl || entry === typeKey) return true;
  }
  return false;
}

function normIdent(raw: string): string {
  return raw.toLowerCase().replace(/[_-]/g, '');
}

function parentDir(file: string): string {
  const norm = toPosixPath(file);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

function revisionStem(name: string): { readonly stem: string; readonly hasAffix: boolean } {
  const suf = REVISION_SUFFIX_RE.exec(name);
  if (suf !== null && suf[1]!.length >= 2) {
    return { stem: normIdent(suf[1]!), hasAffix: true };
  }
  const pre = REVISION_PREFIX_RE.exec(name);
  if (pre !== null && pre[1]!.length >= 2) {
    return { stem: normIdent(pre[1]!), hasAffix: true };
  }
  return { stem: normIdent(name), hasAffix: false };
}

export interface AdapterHonestyInput {
  readonly inAdapterOrBindsFile: boolean;
  readonly importsGeneratedOracleOrRules: boolean;
  readonly hasHollowHookOrSwallowedErr: boolean;
  readonly inOwnedProdFile: boolean;
  readonly hasDomainCastOrUncheckedParse: boolean;
}

/** Evaluates Pillar 2 (`W535`) adapter honesty and boundary-cast bypasses via `classify_adapter_honesty`. */
export function evaluateAdapterHonesty(input: AdapterHonestyInput): AdapterHonestyVerdict {
  return classifyAdapterHonesty(
    input.inAdapterOrBindsFile,
    input.importsGeneratedOracleOrRules,
    input.hasHollowHookOrSwallowedErr,
    input.inOwnedProdFile,
    input.hasDomainCastOrUncheckedParse,
  );
}

export interface CodeTwinFinding {
  readonly record: CodeRecordShape;
  readonly twinName: string;
  readonly twinFile: string;
  readonly reason: 'revision_suffix' | 'field_jaccard' | 'field_containment' | 'canon_record_twin';
  readonly similarity: number;
  readonly sharedFields: number;
}

function hasHeritageBase(rec: CodeRecordShape, targetName: string): boolean {
  const want = normIdent(targetName);
  return rec.baseNames.some(b => extractBaseIdentifiers(b).some(id => normIdent(id) === want));
}

function resolveEffectiveFields(
  rec: CodeRecordShape,
  byName: ReadonlyMap<string, CodeRecordShape>,
  memo: Map<string, Set<string>>,
  visiting: Set<string>,
): Set<string> {
  const key = `${rec.file}::${rec.name}`;
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  const own = new Set<string>();
  for (const f of rec.fields.keys()) own.add(normIdent(f));
  if (visiting.has(key)) return own;
  visiting.add(key);
  for (const baseName of rec.baseNames) {
    for (const id of extractBaseIdentifiers(baseName)) {
      const base = byName.get(id);
      if (base !== undefined) {
        for (const bf of resolveEffectiveFields(base, byName, memo, visiting)) {
          own.delete(bf);
        }
      }
    }
  }
  visiting.delete(key);
  memo.set(key, own);
  return own;
}

/**
 * Finds revision-suffix twins (`*V2`/`*New`/`Legacy*`) and un-factored field
 * shadow twins (Jaccard `>= 0.80` or containment `>= 0.85` with `>= 4` shared
 * fields) across code records and `.canon` `record` declarations.
 */
export function findCodeRecordAndRevisionTwins(
  records: readonly CodeRecordShape[],
  program: ProgramEnv,
  _config?: CanonConfig,
  allowedW536Keys?: ReadonlySet<string>,
): readonly CodeTwinFinding[] {
  const isAllowed = (r: CodeRecordShape): boolean => allowedW536Keys?.has(`${toPosixPath(r.file)}::${r.name}`) === true;
  const findings: CodeTwinFinding[] = [];
  const seenKeys = new Set<string>();
  const byName = new Map<string, CodeRecordShape>();
  for (const r of records) {
    if (!byName.has(r.name)) byName.set(r.name, r);
  }
  const memo = new Map<string, Set<string>>();
  const effective = new Map<CodeRecordShape, Set<string>>();
  for (const r of records) {
    effective.set(r, resolveEffectiveFields(r, byName, memo, new Set()));
  }

  for (let i = 0; i < records.length; i++) {
    const a = records[i]!;
    const fa = effective.get(a)!;
    const sa = revisionStem(a.name);
    const dirA = parentDir(a.file);
    for (let j = i + 1; j < records.length; j++) {
      const b = records[j]!;
      const fb = effective.get(b)!;
      const sb = revisionStem(b.name);
      const dirB = parentDir(b.file);
      if (dirA === dirB && sa.stem === sb.stem && (sa.hasAffix || sb.hasAffix) && a.name !== b.name) {
        if (isAllowed(a) || isAllowed(b)) continue;
        const key = `${a.file}::${a.name}|${b.file}::${b.name}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          findings.push({
            record: sb.hasAffix ? b : a,
            twinName: sb.hasAffix ? a.name : b.name,
            twinFile: sb.hasAffix ? a.file : b.file,
            reason: 'revision_suffix',
            similarity: 1,
            sharedFields: 0,
          });
        }
        continue;
      }
      if (isWebComponentOrDomClass(a, byName) && isWebComponentOrDomClass(b, byName)) continue;
      if (recordTwinExemptByHeritage(hasHeritageBase(a, b.name) || hasHeritageBase(b, a.name))) continue;
      if (fa.size < MIN_SHARED_RECORD_FIELDS || fb.size < MIN_SHARED_RECORD_FIELDS) continue;
      let shared = 0;
      for (const f of fa) if (fb.has(f)) shared++;
      if (shared < MIN_SHARED_RECORD_FIELDS) continue;
      const union = fa.size + fb.size - shared;
      const jaccard = union === 0 ? 0 : shared / union;
      const containment = shared / Math.min(fa.size, fb.size);
      if (jaccard >= RECORD_JACCARD_THRESHOLD || containment >= RECORD_CONTAINMENT_THRESHOLD) {
        if (isAllowed(a) || isAllowed(b)) continue;
        const key = `${a.file}::${a.name}|${b.file}::${b.name}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          const blameB = fb.size >= fa.size;
          findings.push({
            record: blameB ? b : a,
            twinName: blameB ? a.name : b.name,
            twinFile: blameB ? a.file : b.file,
            reason: jaccard >= RECORD_JACCARD_THRESHOLD ? 'field_jaccard' : 'field_containment',
            similarity: Math.max(jaccard, containment),
            sharedFields: shared,
          });
        }
      }
    }
  }

  for (const area of program.areaOrder) {
    if (area.origin !== 'area_local') continue;
    for (const td of area.types.values()) {
      const u = unwrapType(td.semType);
      if (u.kind !== 'record' || u.fields.size < MIN_SHARED_RECORD_FIELDS) continue;
      const specFields = new Set<string>();
      for (const f of u.fields.keys()) specFields.add(normIdent(f));
      for (const rec of records) {
        if (isAllowed(rec)) continue;
        const rf = effective.get(rec)!;
        if (rf.size < MIN_SHARED_RECORD_FIELDS) continue;
        if (normIdent(rec.name) === normIdent(td.name) || hasHeritageBase(rec, td.name)) continue;
        let shared = 0;
        for (const f of rf) if (specFields.has(f)) shared++;
        if (shared < MIN_SHARED_RECORD_FIELDS) continue;
        const union = rf.size + specFields.size - shared;
        const jaccard = union === 0 ? 0 : shared / union;
        const containment = shared / Math.min(rf.size, specFields.size);
        if (jaccard >= RECORD_JACCARD_THRESHOLD || containment >= RECORD_CONTAINMENT_THRESHOLD) {
          const typeKey = `${area.areaName}::${td.name}`;
          if (isContractAllowlistedTwin(_config?.hygiene.contract_allowlist, rec.file, rec.name, typeKey)) continue;
          const key = `${rec.file}::${rec.name}|${typeKey}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            findings.push({
              record: rec,
              twinName: typeKey,
              twinFile: area.file,
              reason: 'canon_record_twin',
              similarity: Math.max(jaccard, containment),
              sharedFields: shared,
            });
          }
        }
      }
    }
  }
  return selectProgressiveBand(
    findings,
    f => Math.round(f.similarity * 100),
    [95, 88, 80],
    80,
    _config !== undefined ? shouldUseProgressiveBands(_config.hygiene) : false,
  ).items;
}

export interface CodeExportLivenessResult {
  readonly symbol: CodeExportSymbol;
  readonly verdict: CodeIslandVerdict;
  readonly twin?: CodeTwinFinding;
}

/** Classifies exported code declarations via `classify_code_liveness` (`W536`). */
export function evaluateCodeExportLiveness(
  exports: readonly CodeExportSymbol[],
  twins: readonly CodeTwinFinding[],
  allowedW536Keys?: ReadonlySet<string>,
): readonly CodeExportLivenessResult[] {
  const twinByKey = new Map<string, CodeTwinFinding>();
  for (const t of twins) {
    twinByKey.set(`${toPosixPath(t.record.file)}::${t.record.name}`, t);
  }
  return exports.map(sym => {
    const key = `${toPosixPath(sym.file)}::${sym.name}`;
    if (allowedW536Keys?.has(key) === true) {
      return { symbol: sym, verdict: 'code_decl_live_ok' };
    }
    const twin = twinByKey.get(key);
    const verdict = classifyCodeLiveness(
      twin !== undefined,
      sym.isEntrypoint || sym.isBoundTarget || sym.isReexported,
      sym.hasNonTestCaller,
    );
    return { symbol: sym, verdict, ...(twin !== undefined ? { twin } : {}) };
  });
}

export interface CodeTestHygieneResult {
  readonly test: CodeTestBlock;
  readonly verdict: TestHygieneVerdict;
  readonly unrolledGroupMembers?: readonly string[];
}

/** Returns `true` when a `0`-`where` pure law body is an equality, `match`, or `if` suitable for `W537` recitation detection. */
export function isStrongRecitationLawBody(expr: IrExpr): boolean {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled' || cur.kind === 'quantified') {
    cur = cur.kind === 'paren' ? cur.inner : cur.kind === 'labeled' ? cur.expr : cur.body;
  }
  if (cur.kind === 'binary') return cur.op === '==';
  return cur.kind === 'match' || cur.kind === 'if';
}

/** Evaluates Pillar 6 (`W537`) test hygiene blocks via `classify_test_hygiene`. */
export function analyzeCodeTestBlocks(
  tests: readonly CodeTestBlock[],
  _boundExhaustiveFns: ReadonlySet<string> = new Set(),
  config?: CanonConfig,
): readonly CodeTestHygieneResult[] {
  const groupByFileKey = new Map<string, CodeTestBlock[]>();
  for (const t of tests) {
    if (t.nodeCount < MIN_UNROLLED_TEST_NODES || t.normalizedSkeletonKey.length === 0) continue;
    const gk = `${toPosixPath(t.file)}|${t.normalizedSkeletonKey}`;
    const list = groupByFileKey.get(gk) ?? [];
    list.push(t);
    groupByFileKey.set(gk, list);
  }
  const eligibleGroups = [...groupByFileKey.entries()].filter(([, g]) => g.length >= MIN_UNROLLED_TEST_GROUP);
  const bandedKeys = new Set(
    selectProgressiveBand(
      eligibleGroups,
      ([, g]) => g.length,
      [6, 4, 3],
      MIN_UNROLLED_TEST_GROUP,
      config !== undefined ? shouldUseProgressiveBands(config.hygiene) : false,
    ).items.map(([k]) => k),
  );

  return tests.map(t => {
    const gk = `${toPosixPath(t.file)}|${t.normalizedSkeletonKey}`;
    const group = t.nodeCount >= MIN_UNROLLED_TEST_NODES && t.normalizedSkeletonKey.length > 0 ? groupByFileKey.get(gk) : undefined;
    const isUnrolled = group !== undefined && bandedKeys.has(gk);
    const verdict = classifyTestHygiene(
      t.assertionCount === 0 || t.onlyTrivialAssertions,
      t.mocksSubjectUnderTest,
      t.recitesExhaustiveBoundFn,
      isUnrolled,
    );
    return { test: t, verdict, ...(isUnrolled && group !== undefined ? { unrolledGroupMembers: group.map(g => g.name).sort() } : {}) };
  });
}
