/**
 * One-way read-only `[dependencies]` codegen link resolution for Rust (`app` and `serde`).
 *
 * Uses Core's `resolveDepCodegenLinkMode` decision grid:
 * - `dep_link_local_area`: normal intra-package behavior
 * - `dep_link_external_import`: external dep mapped in `[codegen.rust.imports]` -> `use <path>::...`
 * - `dep_link_inline_standalone`: external dep unmapped -> inline transitively with collision-safe stems
 */

import { createDepAreaExportLookup } from '../../../core/app-codec.ts';
import type { DepCodegenLinkMode } from '../../../core/canon_core.types.canon.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import {
  buildMappedDepPlan,
  computeDepExportNames,
  resolveAreaDepLink,
} from '../../../core/ir/dep-link-plan.ts';
import {
  buildNameTables,
  callableKey,
  typeKey,
  type OrderedTypeEntry,
  type QueryToEmit,
  type RuleToEmit,
} from '../../../core/ir/name-tables.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { escapeRustIdent, rsAreaFileStem, rsSnakeName, RUST_KEYWORDS } from './context.ts';
import { typeHasRustWfValidator } from './refinements.ts';
import { buildRustRuleFnByKey, collectGeneratedRsFnNames } from './types-traits.ts';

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
  const link = resolveAreaDepLink(depAreaName, program, imports, {
    normalizeRaw: raw => raw.trim().replace(/::+$/, ''),
  });
  return link.importPath !== undefined ? { mode: link.mode, importPath: link.importPath } : { mode: link.mode };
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
  return computeDepExportNames(
    depArea,
    program,
    ctx => buildNameTables(ctx.depArea, ctx.program, ctx.irArea, RUST_KEYWORDS),
    (ctx, tables, disambiguate) => {
      const disambig = disambiguate(
        tables.orderedTypes,
        new Set<string>([...RUST_APP_RESERVED, `${ctx.areaPascal}State`]),
      );
      const codecStemByKey = buildRsCodecStemMap(disambig.orderedTypes, disambig.nameByKey, ctx.depArea.areaName);
      const reservedFn = collectGeneratedRsFnNames(
        rsAreaFileStem(ctx.depArea.areaName),
        codecStemByKey.values(),
        (ctx.irArea.views ?? []).map(v => v.name),
      );
      return {
        rsNameByKey: disambig.nameByKey,
        codecStemByKey,
        ruleFnByKey: buildRustRuleFnByKey(
          tables.rulesToEmit,
          tables.queriesToEmit,
          ctx.depArea.areaName,
          new Set<string>([...RUST_APP_RESERVED, `${ctx.areaPascal}State`, ...reservedFn]),
        ),
      };
    },
  );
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
  localRuleFnByKey?: ReadonlyMap<string, string>,
): RsMappedDepPlan {
  const getDep = createDepAreaExportLookup(program, computeDepRsExportNames);
  const useLines: string[] = [];
  const serdeUseLines: string[] = [];
  const seenUses = new Set<string>();
  const seenSerdeUses = new Set<string>();
  const pushUse = (line: string, target: string[], seen: Set<string>): void => {
    if (seen.has(line)) return;
    seen.add(line);
    target.push(line);
  };

  const pushCallableUse = (
    areaName: string,
    origName: string,
    localFnName: string,
    importPath: string,
    depExp: RsDepExportNames,
    keys: Set<string>,
  ): void => {
    const key = callableKey(areaName, origName);
    const extFn = depExp.ruleFnByKey.get(key);
    if (!extFn) return;
    const localFn = escapeRustIdent(localFnName);
    const extIdent = escapeRustIdent(extFn);
    keys.add(key);
    pushUse(
      extIdent === localFn ? `use ${importPath}::${extIdent};` : `use ${importPath}::${extIdent} as ${localFn};`,
      useLines,
      seenUses,
    );
  };

  const sets = buildMappedDepPlan<RsDepExportNames>(
    localArea,
    program,
    orderedTypes,
    rulesToEmit,
    queriesToEmit,
    imports,
    {
      resolveLink: depAreaName => resolveRsAreaLink(depAreaName, program, imports),
      getDepExports: getDep,
      onExternalType: (td, link, depExp, externalTypeKeys) => {
        const extRsName = depExp.rsNameByKey.get(td.key);
        const localRsName = rsNameByKey.get(td.key);
        const extStem = depExp.codecStemByKey.get(td.key);
        const localStem = localCodecStemByKey.get(td.key);
        if (!extRsName || !localRsName || !extStem || !localStem || !link.importPath) return;

        externalTypeKeys.add(td.key);
        const p = link.importPath;
        pushUse(
          extRsName === localRsName ? `pub use ${p}::${extRsName};` : `pub use ${p}::${extRsName} as ${localRsName};`,
          useLines,
          seenUses,
        );
        // Bridge cross-crate `WireValue` / `DecodeError` via RFC-8259 JSON so separate
        // `_runtime` modules still share exact nominal types without E0308/E0277.
        pushUse(
          `fn from_wire_${localStem}(w: &WireValue, path: &str) -> DecodeResult<${localRsName}> { ${p}::from_json_${extStem}(&w.to_json_string()).map_err(|_e| { let _p = if _e.path == "$" { path.to_string() } else { let _s = _e.path.trim_start_matches("$.").trim_start_matches('$'); if _s.is_empty() { path.to_string() } else if _s.starts_with('[') { format!("{path}{_s}") } else if path.is_empty() { _s.to_string() } else { format!("{path}.{_s}") } }; DecodeError::new(_p, _e.code, _e.message) }) }`,
          useLines,
          seenUses,
        );
        pushUse(
          `fn to_wire_${localStem}(v: &${localRsName}) -> WireValue { WireValue::parse_json(&${p}::to_json_${extStem}(v)).expect("valid canon wire json") }`,
          useLines,
          seenUses,
        );
        pushUse(
          extRsName === localRsName ? `use ${p}::${extRsName};` : `use ${p}::${extRsName} as ${localRsName};`,
          serdeUseLines,
          seenSerdeUses,
        );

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
      },
      onExternalRule: (r, link, depExp, externalRuleKeys) => {
        if (link.importPath) {
          const localFn = localRuleFnByKey?.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.fnName;
          pushCallableUse(r.irRule.area, r.irRule.name, localFn, link.importPath, depExp, externalRuleKeys);
        }
      },
      onExternalQuery: (q, link, depExp, externalQueryKeys) => {
        if (link.importPath) {
          const localFn = localRuleFnByKey?.get(callableKey(q.irQuery.area, q.irQuery.name)) ?? q.fnName;
          pushCallableUse(q.irQuery.area, q.irQuery.name, localFn, link.importPath, depExp, externalQueryKeys);
        }
      },
    },
  );

  return { ...sets, useLines, serdeUseLines };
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
    case 'bytes': out.add('CanonBytes'); return;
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
