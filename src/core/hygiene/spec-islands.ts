/**
 * Pillar 2 Spec Hygiene (`W529`): Spec Islands & Structural Shadow Twins.
 *
 * Detects non-`pub` declarations unreachable from any live runtime root
 * (`state`, `entity`, `atom`, `invariant`, `assume`, `action`, `query`, `binds`,
 * or `pub` declarations — `law` and `example` are observers, never roots) and
 * structural shadow twins (near-duplicate enums, records, and revision-suffixed
 * declarations). Pure module: zero `node:` / `bun:` / `typescript` imports.
 */

import type { Decl, Expr } from '../ast.ts';
import type { TypeExpr } from '../ast-expr.ts';
import { visitExpr } from '../ast-visit.ts';
import { areaObligationsForOrigin } from '../canon_core.rules.canon.ts';
import { classifySpecLiveness } from '../canon_guardrails.rules.canon.ts';
import { selectProgressiveBand } from '../clone-groups.ts';
import type { CanonConfig } from '../config.ts';
import { computeStrippedEnumVariants } from '../config-codegen.ts';
import { effectiveSpecHygieneMode, shouldUseProgressiveBands } from '../config-hygiene.ts';
import { makeDiagnostic, type Diagnostic, type Span } from '../diagnostics.ts';
import { fileForSpan, isExternalArea, type AreaEnv, type ProgramEnv } from '../env.ts';
import { isSpecHygieneAllowlisted } from '../hygiene-canon.ts';
import { attachSpecHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExpr, IrLaw, IrPat, IrRule } from '../ir/types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome, visitIrPat } from '../ir/visit.ts';
import { matchesGlobPattern, toPosixPath } from '../paths.ts';
import { unwrapType, type SemType } from '../types.ts';
import { formatSemType } from '../types-format.ts';
import {
  collectNominalOwners,
  collectOwnersFromTypeExpr,
  collectPreEffectExprs,
  type NominalOwner,
} from './domain-opacity.ts';

interface DeclInfo {
  readonly key: string;
  readonly area: AreaEnv;
  readonly name: string;
  readonly category: 'type' | 'callable';
  readonly isPub: boolean;
  readonly span: Span;
}

type TrackedDecl = Extract<Decl, { kind: 'TypeDecl' | 'RecordDecl' | 'EnumDecl' | 'LatticeDecl' | 'RuleDecl' | 'GridDecl' }>;

const REVISION_SUFFIX_RE = /(?:_v\d+|V\d+|_new|_next|_legacy|_old|_updated)$/;
const GENERIC_ENUM_NAME_TOKENS = new Set(['code', 'error', 'err', 'kind', 'type', 'mode', 'verdict', 'outcome']);
const declKey = (areaName: string, name: string): string => `${areaName}::${name}`;

function shareEnumNameStem(nameA: string, nameB: string): boolean {
  const toksA = toSnakeTokens(nameA).split('_').filter(t => t.length > 0 && !GENERIC_ENUM_NAME_TOKENS.has(t));
  const toksB = new Set(toSnakeTokens(nameB).split('_').filter(t => t.length > 0 && !GENERIC_ENUM_NAME_TOKENS.has(t)));
  return toksA.some(t => toksB.has(t));
}

function toSnakeTokens(raw: string): string {
  return raw.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase();
}

function stripEnumMemberStem(member: string, enumName: string, areaName: string): string {
  const m = toSnakeTokens(member);
  for (const p of [`${toSnakeTokens(areaName)}_`, `${toSnakeTokens(enumName)}_`]) {
    if (p.length > 1 && m.startsWith(p) && m.length > p.length) return m.slice(p.length);
  }
  return m;
}

function enumMemberStems(members: readonly string[], enumName: string, areaName: string): Set<string> {
  const autoStripped = computeStrippedEnumVariants(members, undefined, true);
  return new Set(members.map(m => stripEnumMemberStem(autoStripped[m] ?? m, enumName, areaName)));
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): { readonly ratio: number; readonly shared: number } {
  if (a.size === 0 && b.size === 0) return { ratio: 0, shared: 0 };
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  const union = a.size + b.size - shared;
  return { ratio: union === 0 ? 0 : shared / union, shared };
}

function addTypeKeys(t: SemType, out: Set<string>, seen: Set<SemType>): void {
  const owners: NominalOwner[] = [];
  collectNominalOwners(t, owners, seen);
  for (const o of owners) out.add(declKey(o.area, o.name));
  const u = unwrapType(t);
  if (u.kind === 'subset') out.add(declKey(u.parentEnum.area, u.parentEnum.name));
}

function addTypeExprKeys(te: TypeExpr | undefined, area: AreaEnv, out: Set<string>): void {
  if (te === undefined) return;
  const owners: NominalOwner[] = [];
  collectOwnersFromTypeExpr(te, area, owners);
  for (const o of owners) out.add(declKey(o.area, o.name));
}

function collectRefsFromAstDecl(d: Decl, area: AreaEnv, out: Set<string>): void {
  switch (d.kind) {
    case 'TypeDecl':
      if (d.def.kind === 'alias') {
        addTypeExprKeys(d.def.base, area, out);
      } else if (d.def.kind === 'union') {
        for (const v of d.def.variants) {
          for (const p of v.payload) addTypeExprKeys(p, area, out);
          for (const nf of v.namedFields ?? []) addTypeExprKeys(nf.type, area, out);
          for (const m of v.mixins ?? []) addTypeExprKeys(m.target, area, out);
        }
      }
      return;
    case 'RecordDecl':
      for (const f of d.fields) addTypeExprKeys(f.type, area, out);
      addTypeExprKeys(d.restField?.type, area, out);
      for (const m of d.mixins ?? []) addTypeExprKeys(m.target, area, out);
      return;
    case 'RuleDecl':
    case 'GridDecl':
      for (const p of d.params) addTypeExprKeys(p.type, area, out);
      addTypeExprKeys(d.returnType, area, out);
      return;
    case 'ActionDecl':
    case 'QueryDecl':
      for (const p of d.params) addTypeExprKeys(p.type, area, out);
      addTypeExprKeys(d.returnType, area, out);
      addTypeExprKeys(d.errorType, area, out);
      return;
    case 'StateDecl':
      for (const f of d.fields) addTypeExprKeys(f.type, area, out);
      return;
    case 'AtomDecl':
      for (const f of d.fields) addTypeExprKeys(f.type, area, out);
      return;
    case 'EntityDecl':
      for (const m of d.mixins ?? []) addTypeExprKeys(m.target, area, out);
      for (const f of d.fields) addTypeExprKeys(f.type, area, out);
      for (const k of d.keys ?? []) addTypeExprKeys(k.type, area, out);
      return;
    case 'MixinDecl':
      for (const m of d.mixins ?? []) addTypeExprKeys(m.target, area, out);
      for (const f of d.fields) addTypeExprKeys(f.type, area, out);
      return;
    case 'ConstDecl':
      addTypeExprKeys(d.type, area, out);
      return;
    case 'ViewDecl':
      out.add(declKey(d.source.area?.name ?? area.areaName, d.source.name.name));
      for (const p of d.params) addTypeExprKeys(p.type, area, out);
      for (const cl of d.clauses) {
        if (cl.kind === 'redact' && cl.outType !== undefined) addTypeExprKeys(cl.outType, area, out);
        if (cl.kind === 'compute') addTypeExprKeys(cl.type, area, out);
      }
      return;
    case 'LawDecl':
      for (const q of d.quantifiers) {
        if (q.kind === 'vars' && q.domain.kind === 'type') addTypeExprKeys(q.domain.type, area, out);
      }
      return;
    default:
      return;
  }
}

function collectRefsFromAstExpr(expr: Expr | undefined, area: AreaEnv, out: Set<string>): void {
  if (expr === undefined) return;
  visitExpr(expr, node => {
    if (node.kind === 'ref') {
      const segs = node.name.segments;
      if (segs.length >= 2) {
        out.add(declKey(segs[0]!.name, segs[1]!.name));
        return;
      }
      const ident = segs[0]?.name;
      if (ident === undefined) return;
      const impT = area.importedTypes.get(ident);
      if (impT) out.add(declKey(impT.area, impT.name));
      else if (area.types.has(ident)) out.add(declKey(area.areaName, ident));
      const impC = area.importedCallables.get(ident);
      if (impC) out.add(declKey(impC.area, impC.name));
      else if (area.callables.has(ident)) out.add(declKey(area.areaName, ident));
    }
  });
}

function collectRefsFromIrPat(pat: IrPat, out: Set<string>, seen: Set<SemType>): void {
  visitIrPat(pat, p => {
    addTypeKeys(p.type, out, seen);
    if (p.kind === 'in_subset') addTypeKeys(p.subset, out, seen);
    else if (p.kind === 'binder' && p.subset !== undefined) addTypeKeys(p.subset, out, seen);
    else if (p.kind === 'set') addTypeKeys(p.elemType, out, seen);
  });
}

function collectRefsFromIrExpr(expr: IrExpr | undefined, out: Set<string>, seen: Set<SemType>): void {
  if (expr === undefined) return;
  visitIrExpr(expr, node => {
    addTypeKeys(node.type, out, seen);
    if (node.kind === 'call') {
      const t = node.target;
      if (t.area !== undefined && (t.kind === 'rule' || t.kind === 'grid' || t.kind === 'query')) out.add(declKey(t.area, t.name));
      else if (t.area !== undefined && t.kind === 'union_variant' && t.typeName !== undefined) out.add(declKey(t.area, t.typeName));
    } else if (node.kind === 'type_ref') {
      out.add(declKey(node.area, node.name));
    } else if (node.kind === 'match') {
      for (const arm of node.arms) collectRefsFromIrPat(arm.pattern, out, seen);
    }
  });
}

function collectRefsFromRule(rule: IrRule, out: Set<string>, seen: Set<SemType>): void {
  for (const p of rule.params) addTypeKeys(p.type, out, seen);
  addTypeKeys(rule.returnType, out, seen);
  if (rule.body.kind === 'expr') return collectRefsFromIrExpr(rule.body.expr, out, seen);
  for (const s of rule.body.skips) collectRefsFromIrExpr(s.condition, out, seen);
  for (const b of rule.body.branches) {
    if (b.patterns) for (const pat of b.patterns) collectRefsFromIrPat(pat, out, seen);
    collectRefsFromIrExpr(b.condition, out, seen);
    visitIrOutcome(b.outcome, e => collectRefsFromIrExpr(e, out, seen));
  }
  if (rule.body.otherwise) visitIrOutcome(rule.body.otherwise, e => collectRefsFromIrExpr(e, out, seen));
}

function collectLawRefs(law: IrLaw, out: Set<string>, seen: Set<SemType>): void {
  for (const q of law.quantifiers) {
    if (q.kind === 'vars') {
      addTypeKeys(q.varType, out, seen);
      if (q.permExpr) collectRefsFromIrExpr(q.permExpr, out, seen);
    } else if (q.kind === 'step') {
      if (q.resultType) addTypeKeys(q.resultType, out, seen);
      for (const a of q.args ?? []) addTypeKeys(a.type, out, seen);
      for (const t of q.targets ?? []) {
        for (const p of t.params) addTypeKeys(p.type, out, seen);
        addTypeKeys(t.resultType, out, seen);
      }
    }
  }
  collectRefsFromIrExpr(law.where, out, seen);
  collectRefsFromIrExpr(law.body, out, seen);
}

function matchesAnyTestPattern(modPath: string, patterns: readonly string[]): boolean {
  const norm = toPosixPath(modPath);
  return patterns.some(p => norm.includes(p) || matchesGlobPattern(norm, p));
}

function collectLiveRoots(
  area: AreaEnv,
  irArea: IrArea,
  out: Set<string>,
  seen: Set<SemType>,
  testPatterns: readonly string[],
): void {
  const onExpr = (e: IrExpr): void => collectRefsFromIrExpr(e, out, seen);
  const onType = (t: SemType): void => addTypeKeys(t, out, seen);
  for (const sf of irArea.stateFields) { onType(sf.type); onExpr(sf.init); }
  for (const inv of irArea.invariants) onExpr(inv.expr);
  const walkCallableRoots = (cal: IrArea['queries'][number] | IrArea['actions'][number]): void => {
    for (const p of cal.params) onType(p.type);
    onType(cal.returnType);
    onType(cal.errorType);
    for (const r of cal.requires) onExpr(r);
    collectPreEffectExprs(cal.preEffects, onExpr, onType);
    if ('effects' in cal) {
      for (const ef of cal.effects) visitIrEffect(ef, onExpr);
    }
    if (cal.returnExpr) onExpr(cal.returnExpr);
  };
  for (const q of irArea.queries) walkCallableRoots(q);
  for (const a of irArea.actions) walkCallableRoots(a);
  for (const clause of area.header.clauses) {
    if (clause.kind === 'binds_fn') {
      if (clause.sig !== undefined) {
        for (const p of clause.sig.params) addTypeExprKeys(p.type, area, out);
        addTypeExprKeys(clause.sig.returnType, area, out);
      }
      if (clause.sig === undefined || matchesAnyTestPattern(clause.endpoint.module.value, testPatterns)) {
        out.add(declKey(area.areaName, clause.name.name));
      }
      const cEntry = area.callables.get(clause.name.name);
      if (cEntry !== undefined) {
        if ('params' in cEntry) for (const p of cEntry.params) onType(p.type);
        if ('returnType' in cEntry) onType(cEntry.returnType);
      }
    } else if (clause.kind === 'binds_schema') {
      out.add(declKey(area.areaName, clause.target.name.name));
      const te = area.types.get(clause.target.name.name);
      if (te !== undefined) onType(te.semType);
    }
  }
  for (const d of area.spec.decls) {
    if (d.kind === 'AtomDecl' || d.kind === 'EntityDecl') {
      out.add(declKey(area.areaName, d.name.name));
      const te = area.types.get(d.name.name);
      if (te) onType(te.semType);
      collectRefsFromAstDecl(d, area, out);
      for (const f of d.fields) if ('defaultValue' in f) collectRefsFromAstExpr(f.defaultValue, area, out);
    } else if (d.kind === 'StateDecl' || d.kind === 'ActionDecl' || d.kind === 'QueryDecl') {
      collectRefsFromAstDecl(d, area, out);
    } else if (d.kind === 'AssumeDecl') {
      collectRefsFromAstExpr(d.expr, area, out);
    } else if ('isPub' in d && d.isPub === true && 'name' in d) {
      out.add(declKey(area.areaName, d.name.name));
    }
  }
}

function collectShadowTwins(
  localAreas: readonly AreaEnv[],
  declsByKey: ReadonlyMap<string, DeclInfo>,
): ReadonlyMap<string, { readonly twin: string; readonly reason: string; readonly hint: string; readonly score: number }> {
  const twins = new Map<string, { readonly twin: string; readonly reason: string; readonly hint: string; readonly score: number }>();
  const recordTwin = (key: string, twin: string, reason: string, hint: string, score: number): void => {
    const prev = twins.get(key);
    if (prev === undefined || score > prev.score) twins.set(key, { twin, reason, hint, score });
  };

  // 1. Enum shadow twins (same area or imported workspace-local area)
  const enumsByArea = new Map<string, { name: string; key: string; stems: Set<string>; area: string }[]>();
  for (const area of localAreas) {
    const list: { name: string; key: string; stems: Set<string>; area: string }[] = [];
    for (const [name, te] of area.types) {
      if (te.area !== area.areaName) continue;
      const u = unwrapType(te.semType);
      if (u.kind !== 'enum') continue;
      list.push({ name, key: declKey(area.areaName, name), stems: enumMemberStems(u.members, name, area.areaName), area: area.areaName });
    }
    enumsByArea.set(area.areaName, list);
  }
  for (const area of localAreas) {
    const localEnums = enumsByArea.get(area.areaName) ?? [];
    for (let i = 0; i < localEnums.length; i++) {
      for (let j = i + 1; j < localEnums.length; j++) {
        const { ratio, shared } = jaccard(localEnums[i]!.stems, localEnums[j]!.stems);
        if (shared >= 2 && ratio >= 0.6) {
          recordTwin(localEnums[j]!.key, localEnums[i]!.name, `enum member stems overlap ${Math.round(ratio * 100)}% with "${localEnums[i]!.name}"`, `Consolidate "${localEnums[j]!.name}" and "${localEnums[i]!.name}" or derive a subset.`, Math.round(ratio * 100));
        }
      }
    }
    const importedAreas = new Set([...(area.importsOnly ?? []), ...area.spec.uses.map(u => u.area.name)]);
    for (const impArea of importedAreas) {
      for (const a of localEnums) {
        for (const b of enumsByArea.get(impArea) ?? []) {
          const { ratio, shared } = jaccard(a.stems, b.stems);
          const sameStem = shareEnumNameStem(a.name, b.name);
          const ok = sameStem ? shared >= 2 && ratio >= 0.6 : shared >= 3 && ratio >= 0.75;
          if (ok) {
            recordTwin(a.key, `${b.area}::${b.name}`, `enum member stems overlap ${Math.round(ratio * 100)}% with imported "${b.area}::${b.name}"`, `Reuse "${b.area}::${b.name}" or define a subset instead of duplicating it.`, Math.round(ratio * 100));
          }
        }
      }
    }
  }

  // 2. Record shadow twins (same area OR imported workspace-local area)
  // Compute transitive mixin ancestors M(R) and compare only un-factored fields.
  interface RecMeta {
    readonly areaName: string;
    readonly name: string;
    readonly key: string;
    readonly ownFields: ReadonlySet<string>;
    readonly fields: ReadonlyMap<string, SemType>;
    readonly directMixins: readonly string[];
  }
  const recMetaByKey = new Map<string, RecMeta>();
  const recKeysByArea = new Map<string, string[]>();
  for (const area of localAreas) {
    const keys: string[] = [];
    for (const d of area.spec.decls) {
      if (d.kind !== 'RecordDecl') continue;
      const te = area.types.get(d.name.name);
      const u = te ? unwrapType(te.semType) : undefined;
      const fields = u?.kind === 'record' ? u.fields : new Map<string, SemType>();
      const directMixins = (d.mixins ?? []).flatMap(m => {
        if (m.target.kind !== 'named') return [];
        const refName = m.target.ref.name.name;
        if (m.target.ref.area !== undefined) return [declKey(m.target.ref.area.name, refName)];
        const imp = area.importedTypes.get(refName);
        return [declKey(imp?.area ?? area.areaName, imp?.name ?? refName)];
      });
      const key = declKey(area.areaName, d.name.name);
      recMetaByKey.set(key, {
        areaName: area.areaName,
        name: d.name.name,
        key,
        ownFields: new Set(d.fields.map(f => f.name.name)),
        fields,
        directMixins,
      });
      keys.push(key);
    }
    recKeysByArea.set(area.areaName, keys);
  }
  const mixinCache = new Map<string, ReadonlySet<string>>();
  const getMixinAncestors = (key: string): ReadonlySet<string> => {
    const cached = mixinCache.get(key);
    if (cached !== undefined) return cached;
    const out = new Set<string>();
    const stack = [...(recMetaByKey.get(key)?.directMixins ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (out.has(cur) || cur === key) continue;
      out.add(cur);
      for (const next of recMetaByKey.get(cur)?.directMixins ?? []) stack.push(next);
    }
    mixinCache.set(key, out);
    return out;
  };
  const compareRecordPair = (a: RecMeta, b: RecMeta, sameArea: boolean): void => {
    if (a.key === b.key) return;
    const mA = getMixinAncestors(a.key);
    const mB = getMixinAncestors(b.key);
    if (mA.has(b.key) || mB.has(a.key)) return;
    const factored = new Set<string>();
    for (const mk of mA) {
      if (!mB.has(mk)) continue;
      for (const fn of recMetaByKey.get(mk)?.ownFields ?? []) factored.add(fn);
    }
    const sigA = new Set([...a.fields.entries()].filter(([fn]) => !factored.has(fn)).map(([fn, ft]) => `${fn}:${formatSemType(ft)}`));
    const sigB = new Set([...b.fields.entries()].filter(([fn]) => !factored.has(fn)).map(([fn, ft]) => `${fn}:${formatSemType(ft)}`));
    if (sigA.size < 4 || sigB.size < 4) return;
    const { ratio, shared } = jaccard(sigA, sigB);
    const minSize = sameArea ? Math.min(sigA.size, sigB.size) : sigB.size;
    const containment = sameArea ? shared / minSize : sigA.size >= sigB.size ? shared / sigB.size : 0;
    if (shared < 4 || (ratio < 0.7 && containment < 0.85)) return;
    if (sameArea) {
      const blameA = ratio < 0.7 && sigA.size > sigB.size;
      const targetKey = blameA ? a.key : b.key;
      const twinLabel = blameA ? b.name : a.name;
      const detail =
        ratio < 0.7
          ? `un-factored record fields copy ${Math.round(containment * 100)}% (${shared}/${minSize}) of "${twinLabel}"`
          : `un-factored record fields overlap ${Math.round(ratio * 100)}% with "${twinLabel}"`;
      recordTwin(targetKey, twinLabel, detail, `Extract a shared mixin from "${a.name}" and "${b.name}".`, Math.round((ratio < 0.7 ? containment : ratio) * 100));
      return;
    }
    const twinLabel = `${b.areaName}::${b.name}`;
    const detail =
      ratio < 0.7
        ? `un-factored record fields copy ${Math.round(containment * 100)}% (${shared}/${minSize}) of "${twinLabel}"`
        : `un-factored record fields overlap ${Math.round(ratio * 100)}% with "${twinLabel}"`;
    recordTwin(a.key, twinLabel, detail, `Reuse "${b.areaName}::${b.name}" or extract a shared mixin.`, Math.round((ratio < 0.7 ? containment : ratio) * 100));
  };
  for (const area of localAreas) {
    const localRecs = (recKeysByArea.get(area.areaName) ?? []).map(k => recMetaByKey.get(k)!);
    for (let i = 0; i < localRecs.length; i++) {
      for (let j = i + 1; j < localRecs.length; j++) {
        compareRecordPair(localRecs[i]!, localRecs[j]!, true);
      }
    }
    const importedAreas = new Set([...(area.importsOnly ?? []), ...area.spec.uses.map(u => u.area.name)]);
    for (const impArea of importedAreas) {
      const foreignRecs = (recKeysByArea.get(impArea) ?? []).map(k => recMetaByKey.get(k)!);
      for (const a of localRecs) {
        for (const b of foreignRecs) {
          compareRecordPair(a, b, false);
        }
      }
    }
  }

  // 3. Revision-suffix twins in the same area
  const byStem = new Map<string, DeclInfo[]>();
  for (const info of declsByKey.values()) {
    const base = info.name.replace(REVISION_SUFFIX_RE, '');
    if (base.length === 0) continue;
    const gKey = `${info.area.areaName}|${info.category}|${base}`;
    const list = byStem.get(gKey);
    if (list) list.push(info);
    else byStem.set(gKey, [info]);
  }
  for (const group of byStem.values()) {
    if (group.length < 2) continue;
    const canonical = group.find(g => !REVISION_SUFFIX_RE.test(g.name)) ?? group[0]!;
    for (const item of group) {
      if (item.key !== canonical.key && REVISION_SUFFIX_RE.test(item.name)) {
        recordTwin(item.key, canonical.name, `revision-suffixed twin of "${canonical.name}"`, `Remove obsolete revision "${item.name}" or merge changes into "${canonical.name}".`, 100);
      }
    }
  }
  return twins;
}

/** Checks workspace-local areas for spec islands and structural shadow twins (`W529`). */
export function checkSpecIslandsHygiene(program: ProgramEnv, config: CanonConfig): readonly Diagnostic[] {
  const mode = effectiveSpecHygieneMode(config.hygiene, 'chk_spec_islands', 'W529');
  if (mode === 'hygiene_off') return [];
  const severity = mode === 'hygiene_error' ? 'error' : 'warning';
  const localAreas = program.areaOrder.filter(a => !isExternalArea(a) && areaObligationsForOrigin(a.origin).check_hygiene);
  if (localAreas.length === 0) return [];

  const declsByKey = new Map<string, DeclInfo>();
  const irByArea = new Map<string, IrArea>();
  const isTrackable = (d: Decl): d is TrackedDecl =>
    d.kind === 'TypeDecl' || d.kind === 'RecordDecl' || d.kind === 'EnumDecl' || d.kind === 'LatticeDecl' || d.kind === 'RuleDecl' || d.kind === 'GridDecl';

  for (const area of localAreas) {
    irByArea.set(area.areaName, getOrLowerArea(area, program));
    for (const d of area.spec.decls) {
      if (!isTrackable(d)) continue;
      const category: 'type' | 'callable' = d.kind === 'RuleDecl' || d.kind === 'GridDecl' ? 'callable' : 'type';
      const key = declKey(area.areaName, d.name.name);
      if (!declsByKey.has(key)) declsByKey.set(key, { key, area, name: d.name.name, category, isPub: d.isPub === true, span: d.span });
    }
  }

  const reachable = new Set<string>();
  const queue: string[] = [];
  const seenTypes = new Set<SemType>();
  const seed = (keys: ReadonlySet<string>): void => {
    for (const k of keys) if (!reachable.has(k)) { reachable.add(k); queue.push(k); }
  };
  const rootKeys = new Set<string>();
  const pureBridges: Set<string>[] = [];
  for (const area of localAreas) {
    const irArea = irByArea.get(area.areaName)!;
    collectLiveRoots(area, irArea, rootKeys, seenTypes, config.hygiene.test_patterns);
    const lawAstByName = new Map(area.spec.decls.flatMap(d => (d.kind === 'LawDecl' ? [[d.name.name, d] as const] : [])));
    for (const law of irArea.laws) {
      const lawAst = lawAstByName.get(law.name);
      if (law.mode !== 'pure' || law.adapters.length > 0 || law.hasStepQuantifier || law.hasStateQuantifier) {
        collectLawRefs(law, rootKeys, seenTypes);
        if (lawAst) collectRefsFromAstDecl(lawAst, area, rootKeys);
      } else {
        const bridge = new Set<string>();
        collectLawRefs(law, bridge, new Set<SemType>());
        if (lawAst) collectRefsFromAstDecl(lawAst, area, bridge);
        if (bridge.size > 0) pureBridges.push(bridge);
      }
    }
  }
  seed(rootKeys);

  const activeBridges = new Array<boolean>(pureBridges.length).fill(false);
  while (queue.length > 0) {
    const info = declsByKey.get(queue.shift()!);
    if (info) {
      const refs = new Set<string>();
      for (const d of info.area.spec.decls) {
        if (isTrackable(d) && d.name.name === info.name) collectRefsFromAstDecl(d, info.area, refs);
      }
      if (info.category === 'callable') {
        const rule = irByArea.get(info.area.areaName)?.rulesByName.get(info.name);
        if (rule) collectRefsFromRule(rule, refs, seenTypes);
      } else {
        const te = info.area.types.get(info.name);
        if (te) {
          addTypeKeys(te.semType, refs, seenTypes);
          if (te.aliasWhere) collectRefsFromAstExpr(te.aliasWhere, info.area, refs);
          const u = unwrapType(te.semType);
          if (u.kind === 'record' && u.where) collectRefsFromAstExpr(u.where, info.area, refs);
        }
      }
      seed(refs);
    }
    if (queue.length === 0) {
      for (let i = 0; i < pureBridges.length; i++) {
        if (activeBridges[i]) continue;
        const bridge = pureBridges[i]!;
        let connected = false;
        for (const k of bridge) {
          if (reachable.has(k)) { connected = true; break; }
        }
        if (connected) { activeBridges[i] = true; seed(bridge); }
      }
    }
  }

  const twins = collectShadowTwins(localAreas, declsByKey);
  const twinCandidates = [...twins.entries()].filter(([k]) => {
    const info = declsByKey.get(k);
    return info !== undefined && !isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, info.area.areaName, info.name, 'W529');
  });
  const twinBand = selectProgressiveBand(twinCandidates, ([, t]) => t.score, [95, 85, 70], 70, shouldUseProgressiveBands(config.hygiene));
  const bandedTwins = new Map(twinBand.items);
  const diags: Diagnostic[] = [];
  for (const info of declsByKey.values()) {
    const twin = bandedTwins.get(info.key);
    const verdict = classifySpecLiveness(reachable.has(info.key), info.isPub, twin !== undefined);
    if (verdict === 'decl_live_ok') continue;
    if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, info.area.areaName, info.name, 'W529')) continue;
    const tNote = verdict === 'decl_shadow_twin_w529' && twinBand.activeTier > twinBand.floorTier ? ` [tier >= ${twinBand.activeTier}%, floor ${twinBand.floorTier}%]` : '';
    const diag =
      verdict === 'decl_shadow_twin_w529'
        ? makeDiagnostic('W529', fileForSpan(info.area, info.span), info.span, `Declaration "${info.area.areaName}::${info.name}" is a structural shadow twin: ${twin!.reason}${tNote}.`, { severity, area: info.area.areaName, hint: twin!.hint })
        : makeDiagnostic('W529', fileForSpan(info.area, info.span), info.span, `Non-pub ${info.category} "${info.area.areaName}::${info.name}" is a spec island (unreachable from live roots; laws/examples do not keep declarations alive).`, { severity, area: info.area.areaName, hint: `Reference "${info.name}" from a state/entity/action/query/invariant/binds/pub root, mark it pub, or delete it.` });
    diags.push(attachSpecHygieneRatchetKey(diag, `W529|${info.area.areaName}::${info.name}`));
  }
  return diags;
}
