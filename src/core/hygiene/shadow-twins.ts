/**
 * Shadow-twin detection helpers extracted from `spec-islands.ts` (`W529`):
 * - Enum member-stem shadow twins (local & imported)
 * - Record and structural-record `TypeDecl` (`type X = { ... }`) shadow twins
 *   (ignoring 1-member discriminator enum fields when comparing overlap)
 * - Revision-suffixed twins (`*V2`, `*_v2`, `*_new`, `*_legacy`, etc.)
 * - Single-variant discriminator enum clusters (`>= 2` single-member enums used
 *   solely as `kind`/`tag`/`type` fields on sibling records/aliases)
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Decl } from '../ast.ts';
import type { TypeExpr } from '../ast-expr.ts';
import { computeStrippedEnumVariants } from '../config-codegen.ts';
import type { AreaEnv } from '../env.ts';
import { unwrapType, type SemType } from '../types.ts';
import { formatSemType } from '../types-format.ts';

export interface DeclInfo {
  readonly key: string;
  readonly area: AreaEnv;
  readonly name: string;
  readonly category: 'type' | 'callable';
  readonly isPub: boolean;
  readonly span: Decl['span'];
}

export interface ShadowTwinInfo {
  readonly twin: string;
  readonly reason: string;
  readonly hint: string;
  readonly score: number;
}

const REVISION_SUFFIX_RE = /(?:_v\d+|V\d+|_new|_next|_legacy|_old|_updated)$/;
const GENERIC_ENUM_NAME_TOKENS = new Set(['code', 'error', 'err', 'kind', 'type', 'mode', 'verdict', 'outcome']);
const SINGLETON_TAG_FIELD_NAMES = new Set(['kind', 'tag', 'type']);

export const declKey = (areaName: string, name: string): string => `${areaName}::${name}`;

function toSnakeTokens(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function shareEnumNameStem(nameA: string, nameB: string): boolean {
  const toksA = toSnakeTokens(nameA)
    .split('_')
    .filter(t => t.length > 0 && !GENERIC_ENUM_NAME_TOKENS.has(t));
  const toksB = new Set(
    toSnakeTokens(nameB)
      .split('_')
      .filter(t => t.length > 0 && !GENERIC_ENUM_NAME_TOKENS.has(t)),
  );
  return toksA.some(t => toksB.has(t));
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

function isSingletonTagEnumType(t: SemType): boolean {
  const u = unwrapType(t);
  return u.kind === 'enum' && u.members.length === 1;
}

/** Collects enum, record/structural-alias, and revision-suffix shadow twins across local areas. */
export function collectShadowTwins(
  localAreas: readonly AreaEnv[],
  declsByKey: ReadonlyMap<string, DeclInfo>,
): ReadonlyMap<string, ShadowTwinInfo> {
  const twins = new Map<string, ShadowTwinInfo>();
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
          recordTwin(
            localEnums[j]!.key,
            localEnums[i]!.name,
            `enum member stems overlap ${Math.round(ratio * 100)}% with "${localEnums[i]!.name}"`,
            `Consolidate "${localEnums[j]!.name}" and "${localEnums[i]!.name}" or derive a subset.`,
            Math.round(ratio * 100),
          );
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
            recordTwin(
              a.key,
              `${b.area}::${b.name}`,
              `enum member stems overlap ${Math.round(ratio * 100)}% with imported "${b.area}::${b.name}"`,
              `Reuse "${b.area}::${b.name}" or define a subset instead of duplicating it.`,
              Math.round(ratio * 100),
            );
          }
        }
      }
    }
  }

  // 2. Record & structural-record `TypeDecl` shadow twins (same area OR imported workspace-local area)
  interface RecMeta {
    readonly areaName: string;
    readonly name: string;
    readonly key: string;
    readonly ownFields: ReadonlySet<string>;
    readonly fields: ReadonlyMap<string, SemType>;
    readonly directMixins: readonly string[];
    readonly isTypeAlias: boolean;
  }
  const recMetaByKey = new Map<string, RecMeta>();
  const recKeysByArea = new Map<string, string[]>();
  for (const area of localAreas) {
    const keys: string[] = [];
    for (const d of area.spec.decls) {
      if (d.kind === 'RecordDecl') {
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
          isTypeAlias: false,
        });
        keys.push(key);
      } else if (d.kind === 'MixinDecl') {
        const directMixins: string[] = [];
        const fields = new Map<string, SemType>();
        const key = declKey(area.areaName, d.name.name);
        recMetaByKey.set(key, {
          areaName: area.areaName,
          name: d.name.name,
          key,
          ownFields: new Set(d.fields.map(f => f.name.name)),
          fields,
          directMixins,
          isTypeAlias: false,
        });
      } else if (d.kind === 'TypeDecl' && d.def.kind === 'alias' && d.def.base.kind === 'inline_record') {
        const te = area.types.get(d.name.name);
        const u = te ? unwrapType(te.semType) : undefined;
        const fields = u?.kind === 'record' ? u.fields : new Map<string, SemType>();
        const key = declKey(area.areaName, d.name.name);
        recMetaByKey.set(key, {
          areaName: area.areaName,
          name: d.name.name,
          key,
          ownFields: new Set(d.def.base.fields.map(f => f.name.name)),
          fields,
          directMixins: [],
          isTypeAlias: true,
        });
        keys.push(key);
      }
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
    const sigOf = (m: RecMeta): Set<string> =>
      new Set(
        [...m.fields.entries()]
          .filter(([fn, ft]) => !factored.has(fn) && !isSingletonTagEnumType(ft))
          .map(([fn, ft]) => `${fn}:${formatSemType(ft)}`),
      );
    const sigA = sigOf(a);
    const sigB = sigOf(b);
    if (sigA.size < 4 || sigB.size < 4) return;
    const { ratio, shared } = jaccard(sigA, sigB);
    const minSize = sameArea ? Math.min(sigA.size, sigB.size) : sigB.size;
    const containment = sameArea ? shared / minSize : sigA.size >= sigB.size ? shared / sigB.size : 0;
    if (shared < 4 || (ratio < 0.7 && containment < 0.85)) return;
    const aliasHint =
      a.isTypeAlias || b.isTypeAlias
        ? 'Convert structural record aliases to "record" declarations sharing a "...Mixin" spread, or merge variants into a tagged union.'
        : undefined;
    if (sameArea) {
      const blameA = ratio < 0.7 && sigA.size > sigB.size;
      const targetKey = blameA ? a.key : b.key;
      const twinLabel = blameA ? b.name : a.name;
      const detail =
        ratio < 0.7
          ? `un-factored record fields copy ${Math.round(containment * 100)}% (${shared}/${minSize}) of "${twinLabel}"`
          : `un-factored record fields overlap ${Math.round(ratio * 100)}% with "${twinLabel}"`;
      recordTwin(
        targetKey,
        twinLabel,
        detail,
        aliasHint ?? `Extract a shared mixin from "${a.name}" and "${b.name}".`,
        Math.round((ratio < 0.7 ? containment : ratio) * 100),
      );
      return;
    }
    const twinLabel = `${b.areaName}::${b.name}`;
    const detail =
      ratio < 0.7
        ? `un-factored record fields copy ${Math.round(containment * 100)}% (${shared}/${minSize}) of "${twinLabel}"`
        : `un-factored record fields overlap ${Math.round(ratio * 100)}% with "${twinLabel}"`;
    recordTwin(
      a.key,
      twinLabel,
      detail,
      aliasHint ?? `Reuse "${b.areaName}::${b.name}" or extract a shared mixin.`,
      Math.round((ratio < 0.7 ? containment : ratio) * 100),
    );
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
        recordTwin(
          item.key,
          canonical.name,
          `revision-suffixed twin of "${canonical.name}"`,
          `Remove obsolete revision "${item.name}" or merge changes into "${canonical.name}".`,
          100,
        );
      }
    }
  }
  return twins;
}

function collectTypeRefNames(te: TypeExpr, out: string[]): void {
  switch (te.kind) {
    case 'named':
      if (te.ref.area === undefined) out.push(te.ref.name.name);
      for (const a of te.typeArgs) collectTypeRefNames(a, out);
      return;
    case 'tuple':
      for (const el of te.elems) collectTypeRefNames(el, out);
      return;
    case 'inline_record':
      for (const f of te.fields) collectTypeRefNames(f.type, out);
      return;
    default:
      return;
  }
}

export interface SingletonTagEnumFinding {
  readonly area: AreaEnv;
  readonly name: string;
  readonly span: Decl['span'];
  readonly firstEnumName: string;
}

/**
 * Flags the 2nd+ single-variant enum (`!backingType`) in an area when every local type reference
 * to it occurs on a record or structural-alias field named `kind`, `tag`, or `type`.
 */
export function collectSingletonTagEnumFindings(localAreas: readonly AreaEnv[]): readonly SingletonTagEnumFinding[] {
  const out: SingletonTagEnumFinding[] = [];
  for (const area of localAreas) {
    const singletons = area.spec.decls.filter(
      (d): d is Extract<Decl, { kind: 'EnumDecl' }> => d.kind === 'EnumDecl' && d.variants.length === 1 && d.backingType === undefined,
    );
    if (singletons.length < 2) continue;
    const refStats = new Map<string, { totalRefs: number; tagFieldRefs: number }>();
    const bump = (name: string, isTagField: boolean): void => {
      const cur = refStats.get(name) ?? { totalRefs: 0, tagFieldRefs: 0 };
      cur.totalRefs += 1;
      if (isTagField) cur.tagFieldRefs += 1;
      refStats.set(name, cur);
    };
    const scanRecordFields = (fields: readonly { readonly name: { readonly name: string }; readonly type: TypeExpr }[]): void => {
      for (const f of fields) {
        const isTag = SINGLETON_TAG_FIELD_NAMES.has(f.name.name);
        if (f.type.kind === 'named' && f.type.ref.area === undefined && f.type.typeArgs.length === 0) {
          bump(f.type.ref.name.name, isTag);
        } else {
          const nested: string[] = [];
          collectTypeRefNames(f.type, nested);
          for (const nm of nested) bump(nm, false);
        }
      }
    };
    const scanOtherTypeExpr = (te: TypeExpr | undefined): void => {
      if (te === undefined) return;
      const nested: string[] = [];
      collectTypeRefNames(te, nested);
      for (const nm of nested) bump(nm, false);
    };
    for (const d of area.spec.decls) {
      if (d.kind === 'RecordDecl') {
        scanRecordFields(d.fields);
        scanOtherTypeExpr(d.restField?.type);
      } else if (d.kind === 'TypeDecl' && d.def.kind === 'alias') {
        if (d.def.base.kind === 'inline_record') scanRecordFields(d.def.base.fields);
        else scanOtherTypeExpr(d.def.base);
      } else if (d.kind === 'TypeDecl' && d.def.kind === 'union') {
        for (const v of d.def.variants) {
          for (const p of v.payload) scanOtherTypeExpr(p);
          if (v.namedFields !== undefined) scanRecordFields(v.namedFields);
        }
      } else if (d.kind === 'EntityDecl' || d.kind === 'MixinDecl') {
        scanRecordFields(d.fields);
      } else if (d.kind === 'ConstDecl') {
        scanOtherTypeExpr(d.type);
      } else if (d.kind === 'ViewDecl') {
        for (const cl of d.clauses) {
          if (cl.kind === 'redact') scanOtherTypeExpr(cl.outType);
        }
      } else if (d.kind === 'LawDecl') {
        for (const q of d.quantifiers) {
          if (q.kind === 'vars' && q.domain.kind === 'type') scanOtherTypeExpr(q.domain.type);
        }
      } else if (d.kind === 'StateDecl') {
        for (const f of d.fields) scanOtherTypeExpr(f.type);
      } else if (d.kind === 'RuleDecl' || d.kind === 'GridDecl' || d.kind === 'ActionDecl' || d.kind === 'QueryDecl') {
        for (const p of d.params) scanOtherTypeExpr(p.type);
        scanOtherTypeExpr(d.returnType);
      } else if (d.kind === 'ExternFnDecl') {
        for (const p of d.params) scanOtherTypeExpr(p.type);
        scanOtherTypeExpr(d.returnType);
      } else if (d.kind === 'PortDecl') {
        for (const op of d.ops) {
          for (const p of op.params) scanOtherTypeExpr(p.type);
          scanOtherTypeExpr(op.returnType);
        }
      }
    }
    const matching = singletons.filter(d => {
      const st = refStats.get(d.name.name);
      return st !== undefined && st.totalRefs > 0 && st.totalRefs === st.tagFieldRefs;
    });
    if (matching.length < 2) continue;
    const first = matching[0]!.name.name;
    for (let i = 1; i < matching.length; i++) {
      const m = matching[i]!;
      out.push({ area, name: m.name.name, span: m.span, firstEnumName: first });
    }
  }
  return out;
}
