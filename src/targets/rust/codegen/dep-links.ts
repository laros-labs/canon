/**
 * One-way read-only `[dependencies]` codegen link resolution for Rust (`app` and `serde`).
 *
 * Uses Core's `resolveDepCodegenLinkMode` decision grid:
 * - `dep_link_local_area`: normal intra-package behavior
 * - `dep_link_external_import`: external dep mapped in `[codegen.rust.imports]` -> `use <path>::...`
 * - `dep_link_inline_standalone`: external dep unmapped -> inline transitively with collision-safe stems
 */

import { disambiguateAppContractTypeNames, pascalAreaName } from '../../../core/app-codec.ts';
import { resolveDepCodegenLinkMode } from '../../../core/canon_core.rules.canon.ts';
import type { AreaOrigin, DepCodegenLinkMode } from '../../../core/canon_core.types.canon.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { getOrLowerArea, lowerProgram } from '../../../core/ir/lower.ts';
import {
  buildNameTables,
  callableKey,
  typeKey,
  type OrderedTypeEntry,
  type QueryToEmit,
  type RuleToEmit,
} from '../../../core/ir/name-tables.ts';
import { stripGhostIr } from '../../../core/ir/strip-ghost.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { escapeRustIdent, rsSnakeName, RUST_KEYWORDS } from './context.ts';
import { typeHasRustWfValidator } from './refinements.ts';

const RUST_APP_RESERVED = [
  'DecodeError',
  'DecodeResult',
  'WireValue',
  'CanonDecimal',
  'CanonTimestamp',
  'CanonDuration',
  'CanonInterval',
  'CanonRng',
  'ActionInput',
  'ActionOutcome',
  'QueryInput',
  'QueryOutcome',
  'StepOutcome',
] as const;

export interface RsAreaLinkInfo {
  readonly mode: DepCodegenLinkMode;
  readonly importPath?: string;
}

/** Resolves how `depAreaName` should be linked from a consumer Rust module. */
export function resolveRsAreaLink(
  depAreaName: string,
  program: ProgramEnv,
  imports: Readonly<Record<string, string>> | undefined,
): RsAreaLinkInfo {
  const depArea = program.areas.get(depAreaName);
  const origin: AreaOrigin = depArea?.origin ?? 'area_local';
  const raw = imports !== undefined && Object.hasOwn(imports, depAreaName) ? imports[depAreaName] : undefined;
  const trimmed = raw !== undefined ? raw.trim().replace(/::+$/, '') : '';
  const hasMapping = trimmed.length > 0;
  const mode = resolveDepCodegenLinkMode(origin, hasMapping);
  return hasMapping ? { mode, importPath: trimmed } : { mode };
}

/**
 * Builds collision-safe codec function stems (`from_wire_<stem>`, `to_wire_<stem>`, `wf_<stem>`).
 *
 * Local types preserve exact `rsSnakeName(origName)` stems for backward compatibility.
 * Foreign/inlined dependency types derive stems from their disambiguated `rsName` so a
 * local `Foo` and an inlined `dep_a::Foo` never collide on `from_wire_foo` / `wf_foo`.
 */
export function buildRsCodecStemMap(
  orderedTypes: readonly OrderedTypeEntry[],
  rsNameByKey: ReadonlyMap<string, string>,
  localAreaName: string,
): ReadonlyMap<string, string> {
  const stemByKey = new Map<string, string>();
  const used = new Set<string>();
  const alloc = (base: string): string => {
    let candidate = base.replace(/^r#/, '');
    if (candidate.length === 0) candidate = 'type';
    while (used.has(candidate)) candidate = `${candidate}_`;
    used.add(candidate);
    return candidate;
  };
  for (const td of orderedTypes) {
    if (td.areaName !== localAreaName) continue;
    stemByKey.set(td.key, alloc(rsSnakeName(td.origName)));
  }
  for (const td of orderedTypes) {
    if (stemByKey.has(td.key)) continue;
    const rsName = rsNameByKey.get(td.key) ?? td.tsName;
    stemByKey.set(td.key, alloc(rsSnakeName(rsName)));
  }
  return stemByKey;
}

export interface RsMappedDepPlan {
  readonly externalTypeKeys: ReadonlySet<string>;
  readonly externalRuleKeys: ReadonlySet<string>;
  readonly externalQueryKeys: ReadonlySet<string>;
  readonly useLines: readonly string[];
  readonly serdeUseLines: readonly string[];
}

interface RsDepExportNames {
  readonly rsNameByKey: ReadonlyMap<string, string>;
  readonly codecStemByKey: ReadonlyMap<string, string>;
  readonly ruleFnByKey: ReadonlyMap<string, string>;
}

function computeDepRsExportNames(depArea: AreaEnv, program: ProgramEnv): RsDepExportNames {
  const irArea = stripGhostIr(lowerProgram(program)).areas.get(depArea.areaName) ?? getOrLowerArea(depArea, program);
  const tables = buildNameTables(depArea, program, irArea, RUST_KEYWORDS);
  const areaPascal = pascalAreaName(depArea.areaName);
  const disambig = disambiguateAppContractTypeNames(
    tables.orderedTypes,
    new Set<string>([...RUST_APP_RESERVED, `${areaPascal}State`]),
  );
  return {
    rsNameByKey: disambig.nameByKey,
    codecStemByKey: buildRsCodecStemMap(disambig.orderedTypes, disambig.nameByKey, depArea.areaName),
    ruleFnByKey: tables.ruleFnByKey,
  };
}

/**
 * Builds the external-import plan for Rust `app` and `serde` modules.
 *
 * Mapped external dependency areas emit `pub use <path>::<Type> as <LocalAlias>;`
 * (preserving exact nominal struct/enum identity) and `use` aliases for wire codecs,
 * `wf_*` validators, enum member arrays, and pure rules. Unmapped external areas are
 * omitted from the skip sets so they remain inlined standalone inside the consumer.
 */
export function buildRsMappedDepPlan(
  localArea: AreaEnv,
  program: ProgramEnv,
  orderedTypes: readonly OrderedTypeEntry[],
  rsNameByKey: ReadonlyMap<string, string>,
  localCodecStemByKey: ReadonlyMap<string, string>,
  rulesToEmit: readonly RuleToEmit[],
  queriesToEmit: readonly QueryToEmit[],
  imports: Readonly<Record<string, string>> | undefined,
): RsMappedDepPlan {
  const externalTypeKeys = new Set<string>();
  const externalRuleKeys = new Set<string>();
  const externalQueryKeys = new Set<string>();
  if (imports === undefined) {
    return { externalTypeKeys, externalRuleKeys, externalQueryKeys, useLines: [], serdeUseLines: [] };
  }

  const depCache = new Map<string, RsDepExportNames>();
  const getDep = (areaName: string): RsDepExportNames | undefined => {
    const cached = depCache.get(areaName);
    if (cached !== undefined) return cached;
    const depArea = program.areas.get(areaName);
    if (depArea === undefined) return undefined;
    const computed = computeDepRsExportNames(depArea, program);
    depCache.set(areaName, computed);
    return computed;
  };

  const useLines: string[] = [];
  const serdeUseLines: string[] = [];
  const seenUses = new Set<string>();
  const seenSerdeUses = new Set<string>();
  const pushUse = (line: string, target: string[], seen: Set<string>): void => {
    if (seen.has(line)) return;
    seen.add(line);
    target.push(line);
  };

  for (const td of orderedTypes) {
    if (td.areaName === localArea.areaName) continue;
    const link = resolveRsAreaLink(td.areaName, program, imports);
    if (link.mode !== 'dep_link_external_import' || link.importPath === undefined) continue;
    const depExp = getDep(td.areaName);
    if (depExp === undefined) continue;
    const extRsName = depExp.rsNameByKey.get(td.key);
    const localRsName = rsNameByKey.get(td.key);
    const extStem = depExp.codecStemByKey.get(td.key);
    const localStem = localCodecStemByKey.get(td.key);
    if (!extRsName || !localRsName || !extStem || !localStem) continue;

    externalTypeKeys.add(td.key);
    const p = link.importPath;
    pushUse(extRsName === localRsName ? `pub use ${p}::${extRsName};` : `pub use ${p}::${extRsName} as ${localRsName};`, useLines, seenUses);
    // Bridge cross-crate `WireValue` / `DecodeError` via RFC-8259 JSON so separate
    // `_runtime` modules still share exact nominal types without E0308/E0277.
    pushUse(
      `fn from_wire_${localStem}(w: &WireValue, path: &str) -> DecodeResult<${localRsName}> { ${p}::from_json_${extStem}(&w.to_json_string()).map_err(|_e| { let _p = if _e.path == "$" { path.to_string() } else { let _s = _e.path.trim_start_matches("$.").trim_start_matches('$'); if _s.is_empty() { path.to_string() } else if _s.starts_with('[') { format!("{path}{_s}") } else { format!("{path}.{_s}") } }; DecodeError::new(_p, _e.code, _e.message) }) }`,
      useLines,
      seenUses,
    );
    pushUse(
      `fn to_wire_${localStem}(v: &${localRsName}) -> WireValue { WireValue::parse_json(&${p}::to_json_${extStem}(v)).expect("valid canon wire json") }`,
      useLines,
      seenUses,
    );
    pushUse(extRsName === localRsName ? `use ${p}::${extRsName};` : `use ${p}::${extRsName} as ${localRsName};`, serdeUseLines, seenSerdeUses);

    if (typeHasRustWfValidator(td)) {
      pushUse(
        `fn wf_${localStem}(v: &${localRsName}) -> DecodeResult<()> { ${p}::wf_${extStem}(v).map_err(|_e| DecodeError::new(_e.path, _e.code, _e.message)) }`,
        useLines,
        seenUses,
      );
      pushUse(
        `fn wf_${localStem}(v: &${localRsName}) -> DecodeResult<()> { ${p}::wf_${extStem}(v).map_err(|_e| DecodeError::new(_e.path, _e.code, _e.message)) }`,
        serdeUseLines,
        seenSerdeUses,
      );
    }

    const u = unwrapType(td.semType);
    if (!td.isAlias && (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice')) {
      const extUpper = extStem.toUpperCase();
      const localUpper = localStem.toUpperCase();
      pushUse(
        extUpper === localUpper
          ? `use ${p}::${extUpper}_MEMBERS;`
          : `use ${p}::${extUpper}_MEMBERS as ${localUpper}_MEMBERS;`,
        useLines,
        seenUses,
      );
    }
  }

  for (const r of rulesToEmit) {
    if (r.irRule.area === localArea.areaName) continue;
    const link = resolveRsAreaLink(r.irRule.area, program, imports);
    if (link.mode !== 'dep_link_external_import' || link.importPath === undefined) continue;
    const depExp = getDep(r.irRule.area);
    const key = callableKey(r.irRule.area, r.irRule.name);
    const extFn = depExp?.ruleFnByKey.get(key);
    if (!extFn) continue;
    const localFn = escapeRustIdent(r.fnName);
    const extIdent = escapeRustIdent(extFn);
    externalRuleKeys.add(key);
    pushUse(
      extIdent === localFn
        ? `use ${link.importPath}::${extIdent};`
        : `use ${link.importPath}::${extIdent} as ${localFn};`,
      useLines,
      seenUses,
    );
  }

  for (const q of queriesToEmit) {
    if (q.irQuery.area === localArea.areaName) continue;
    const link = resolveRsAreaLink(q.irQuery.area, program, imports);
    if (link.mode !== 'dep_link_external_import' || link.importPath === undefined) continue;
    const depExp = getDep(q.irQuery.area);
    const key = callableKey(q.irQuery.area, q.irQuery.name);
    const extFn = depExp?.ruleFnByKey.get(key);
    if (!extFn) continue;
    const localFn = escapeRustIdent(q.fnName);
    const extIdent = escapeRustIdent(extFn);
    externalQueryKeys.add(key);
    pushUse(
      extIdent === localFn
        ? `use ${link.importPath}::${extIdent};`
        : `use ${link.importPath}::${extIdent} as ${localFn};`,
      useLines,
      seenUses,
    );
  }

  return { externalTypeKeys, externalRuleKeys, externalQueryKeys, useLines, serdeUseLines };
}

export function collectRsRuntimeHelpersFromType(
  t: SemType,
  out: Set<string>,
  seen: Set<SemType> = new Set(),
): void {
  if (seen.has(t)) return;
  seen.add(t);
  if (t.kind === 'refined_alias') {
    collectRsRuntimeHelpersFromType(t.base, out, seen);
    return;
  }
  const u = unwrapType(t);
  if (u !== t && seen.has(u)) return;
  seen.add(u);
  switch (u.kind) {
    case 'decimal': out.add('CanonDecimal'); return;
    case 'timestamp': out.add('CanonTimestamp'); return;
    case 'duration': out.add('CanonDuration'); return;
    case 'interval': out.add('CanonInterval'); collectRsRuntimeHelpersFromType(u.elem, out, seen); return;
    case 'option': case 'list': case 'set': collectRsRuntimeHelpersFromType(u.elem, out, seen); return;
    case 'result': collectRsRuntimeHelpersFromType(u.ok, out, seen); collectRsRuntimeHelpersFromType(u.err, out, seen); return;
    case 'map': collectRsRuntimeHelpersFromType(u.key, out, seen); collectRsRuntimeHelpersFromType(u.value, out, seen); return;
    case 'tuple': for (const el of u.elems) collectRsRuntimeHelpersFromType(el, out, seen); return;
    case 'record':
      for (const ft of u.fields.values()) collectRsRuntimeHelpersFromType(ft, out, seen);
      if (u.restField !== undefined) {
        collectRsRuntimeHelpersFromType(u.restField.keyType, out, seen);
        collectRsRuntimeHelpersFromType(u.restField.valueType, out, seen);
      }
      return;
    case 'union':
      for (const [vn, ats] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        if (nf !== undefined) for (const f of nf) collectRsRuntimeHelpersFromType(f.type, out, seen);
        else for (const a of ats) collectRsRuntimeHelpersFromType(a, out, seen);
      }
      return;
    case 'opaque': out.add('WireValue'); return;
    default: return;
  }
}

/** Small lookup helper returning the codec stem for `areaName::origName`. */
export function resolveRsTypeKeyStem(
  codecStemByKey: ReadonlyMap<string, string> | undefined,
  areaName: string,
  origName: string,
): string {
  return codecStemByKey?.get(typeKey(areaName, origName)) ?? rsSnakeName(origName).replace(/^r#/, '');
}
