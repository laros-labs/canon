/**
 * Core `WirePlan` builder: resolves effective codecs per edge, recursive `WireShape`s,
 * tagged/untagged union diagnostics (E312/E313/E315), interval comparison strategies,
 * and Core-evaluated `ClosedDefaultEntry` values (Canon 0.9 Consolidation T4).
 */

import { codecForType, codecForTypeEntry, resolveAreaAppCodec } from '../../app-codec.ts';
import { positionalPayloadMode, taggedUnionDefaultDiscriminator } from '../../canon_core.rules.canon.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  type CodecOptions,
} from '../../config-codec.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../../env.ts';
import { compareCodePoints } from '../../tokens.ts';
import { unwrapType, type SemType } from '../../types.ts';
import { needsBoxedOption } from '../canonical.ts';
import { lowerExecution } from '../plan-execution.ts';
import type { ClosedDefaultEntry, PlanSourceRef, WirePlan } from '../plan-types.ts';
import type { Expr } from '../../ast-expr.ts';
import { checkTaggedUnionCollisions, checkUntaggedUnionShapes } from './checks.ts';
import { evalClosedDefaultExpr, findClosedDefault, resolveFieldDefaultDisposition } from './defaults.ts';
import { buildWireShape, resolveIntervalCompareStrategyForType, wireShapeOfVariant } from './shape.ts';
import type { ResolvedWireEdge, ResolvedWireField, ResolvedWireVariant, WireIntervalDescriptor, WirePlanDiagnostic } from './types.ts';

export * from './types.ts';
export * from './shape.ts';
export * from './checks.ts';
export * from './defaults.ts';

function isCodecTypeKind(kind: string): boolean {
  return kind === 'record' || kind === 'union' || kind === 'enum' || kind === 'subset' || kind === 'lattice';
}

function collectIntervalDescriptors(
  ownerName: string,
  t: SemType,
  opts: CodecOptions,
  out: WireIntervalDescriptor[],
  seen: Set<string>,
  visitedTypes: Set<string> = new Set(),
  visitedRefs: WeakSet<object> = new WeakSet(),
): void {
  if (visitedRefs.has(t)) return;
  visitedRefs.add(t);
  if (t.kind === 'refined_alias') {
    const aliasKey = `alias:${t.area}::${t.name}`;
    if (visitedTypes.has(aliasKey)) return;
    visitedTypes.add(aliasKey);
    collectIntervalDescriptors(ownerName, t.base, opts, out, seen, visitedTypes, visitedRefs);
    return;
  }
  const u = unwrapType(t);
  if (u !== t) {
    if (visitedRefs.has(u)) return;
    visitedRefs.add(u);
  }
  if (u.kind === 'interval') {
    const key = `${ownerName}:${out.length}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ key, strategy: resolveIntervalCompareStrategyForType(u.elem, opts), elemType: u.elem });
    }
    return;
  }
  if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set') {
    collectIntervalDescriptors(ownerName, u.elem, opts, out, seen, visitedTypes, visitedRefs);
  } else if (u.kind === 'tuple') {
    for (const el of u.elems) collectIntervalDescriptors(ownerName, el, opts, out, seen, visitedTypes, visitedRefs);
  } else if (u.kind === 'map') {
    collectIntervalDescriptors(ownerName, u.key, opts, out, seen, visitedTypes, visitedRefs);
    collectIntervalDescriptors(ownerName, u.value, opts, out, seen, visitedTypes, visitedRefs);
  } else if (u.kind === 'result') {
    collectIntervalDescriptors(ownerName, u.ok, opts, out, seen, visitedTypes, visitedRefs);
    collectIntervalDescriptors(ownerName, u.err, opts, out, seen, visitedTypes, visitedRefs);
  } else if (u.kind === 'record') {
    if (u.name !== undefined) {
      const recKey = `rec:${u.area ?? ''}::${u.name}`;
      if (visitedTypes.has(recKey)) return;
      visitedTypes.add(recKey);
    }
    for (const ft of u.fields.values()) collectIntervalDescriptors(ownerName, ft, opts, out, seen, visitedTypes, visitedRefs);
  } else if (u.kind === 'union') {
    const unionKey = `union:${u.area}::${u.name}`;
    if (visitedTypes.has(unionKey)) return;
    visitedTypes.add(unionKey);
    for (const args of u.variants.values()) {
      for (const arg of args) collectIntervalDescriptors(ownerName, arg, opts, out, seen, visitedTypes, visitedRefs);
    }
    if (u.namedVariants !== undefined) {
      for (const fields of u.namedVariants.values()) {
        for (const f of fields) collectIntervalDescriptors(ownerName, f.type, opts, out, seen, visitedTypes, visitedRefs);
      }
    }
  } else if (u.kind === 'entity') {
    const entityKey = `entity:${u.area}::${u.name}`;
    if (visitedTypes.has(entityKey)) return;
    visitedTypes.add(entityKey);
    for (const fi of u.fields.values()) collectIntervalDescriptors(ownerName, fi.type, opts, out, seen, visitedTypes, visitedRefs);
  }
}

function resolveFields(
  fields: readonly { readonly name: string; readonly type: SemType; readonly hasDefault: boolean }[],
  ownerKind: ClosedDefaultEntry['ownerKind'],
  ownerName: string,
  defaults: readonly ClosedDefaultEntry[],
  meta: ReturnType<typeof resolveAreaAppCodec>,
  opts: CodecOptions,
): ResolvedWireField[] {
  const wireReqDefs = opts.wire_require_defaults === true;
  return fields.map(f => {
    const wireKey = resolveWireFieldName(f.name, opts);
    const uf = unwrapType(f.type);
    const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
    const optMode = resolveFieldOptionMode(f.name, wireKey, opts);
    const defaultEntry = f.hasDefault ? findClosedDefault(defaults, ownerKind, ownerName, f.name) : undefined;
    const isClosed = defaultEntry !== undefined ? defaultEntry.status === 'ok' : true;
    const defaultResolutionAbsent = resolveFieldDefaultDisposition({
      presence: 'def_absent',
      hasDefault: f.hasDefault,
      isClosed,
      isOptional: isOpt,
      optMode,
      wireRequireDefaults: wireReqDefs,
    });
    return {
      canonName: f.name,
      wireKey,
      type: f.type,
      hasDefault: f.hasDefault,
      ...(defaultEntry !== undefined ? { defaultEntry } : {}),
      defaultResolutionAbsent,
      required: defaultResolutionAbsent === 'def_missing_required',
      shape: buildWireShape(isOpt ? uf.elem : f.type, meta, opts, 1, false),
    };
  });
}

/**
 * Derives the area's complete `WirePlan`, owning effective codec resolution,
 * recursive `WireShape`s, `E312`/`E313`/`E315` validation, interval strategies,
 * and Core-evaluated `ClosedDefaultEntry` values.
 */
export function resolveWirePlan(area: AreaEnv, program: ProgramEnv, manifestCodec?: CodecOptions, targetId = 'typescript'): WirePlan {
  const execution = lowerExecution(area, program);
  const resolvedDefaultsList: ClosedDefaultEntry[] = [...execution.closedDefaults];
  const seenDefaultIds = new Set(resolvedDefaultsList.map(d => d.id));
  const addRecordDefault = (ownerName: string, fieldName: string, fieldType: SemType, dv: Expr): void => {
    const id = `${area.areaName}:record:${ownerName}.${fieldName}`;
    if (seenDefaultIds.has(id)) return;
    seenDefaultIds.add(id);
    resolvedDefaultsList.push(evalClosedDefaultExpr(dv, fieldType, area, program, { ownerKind: 'record', ownerName, fieldName }));
  };
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'RecordDecl') continue;
    const entry = area.types.get(decl.name.name);
    if (entry === undefined || entry.semType.kind !== 'record') continue;
    for (const f of decl.fields) {
      const dv = (f as { readonly defaultValue?: Expr }).defaultValue;
      const ft = entry.semType.fields.get(f.name.name);
      if (dv !== undefined && ft !== undefined) addRecordDefault(decl.name.name, f.name.name, ft, dv);
    }
  }
  for (const entry of area.types.values()) {
    if (entry.semType.kind !== 'record') continue;
    const fieldDefaults = (entry.semType as { readonly fieldDefaults?: ReadonlyMap<string, Expr> }).fieldDefaults;
    if (fieldDefaults === undefined) continue;
    for (const [fieldName, dv] of fieldDefaults) {
      const ft = entry.semType.fields.get(fieldName);
      if (ft !== undefined) addRecordDefault(entry.name, fieldName, ft, dv);
    }
  }
  const resolvedDefaults = resolvedDefaultsList.sort((a, b) => compareCodePoints(a.id, b.id));
  const meta = resolveAreaAppCodec(area, manifestCodec, targetId, program);
  const edgeMap = new Map<string, { readonly symbol: string; readonly source: PlanSourceRef }>();
  const edges: ResolvedWireEdge[] = [];
  const diagnostics: WirePlanDiagnostic[] = [];
  const intervals: WireIntervalDescriptor[] = [];
  const seenIntervals = new Set<string>();

  for (const entry of area.types.values()) {
    const opts = codecForTypeEntry(area.areaName, entry.name, meta);
    collectIntervalDescriptors(entry.name, entry.semType, opts, intervals, seenIntervals);
  }

  for (const decl of area.spec.decls) {
    if (decl.kind !== 'TypeDecl') continue;
    const entry = area.types.get(decl.name.name);
    if (entry === undefined) continue;
    const opts = codecForTypeEntry(area.areaName, decl.name.name, meta);
    const file = fileForSpan(area, decl.name.span);

    if (decl.def.kind === 'union' && entry.semType.kind === 'union') {
      const u = entry.semType;
      const isUntaggedExclusive = opts.union_style === 'untagged_exclusive';
      const isUntagged = isUntaggedExclusive || opts.union_style === 'untagged';
      const hasNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
      const defaultDisc = taggedUnionDefaultDiscriminator(hasNamed) === 'disc_tag' ? 'tag' : 'kind';
      const variants: ResolvedWireVariant[] = [];

      for (const [vn, argTs] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        const vCfg = opts.variants?.[vn];
        const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? opts.tag_field ?? defaultDisc;
        const wireTag = vCfg?.tag ?? resolveUnionVariantWireTag(vn, opts);
        const configuredFields = nf === undefined && vCfg?.fields !== undefined ? [...vCfg.fields] : [];
        const vOpts =
          nf !== undefined
            ? resolveVariantCodecOptions(
                opts,
                vn,
                nf.map(f => f.name),
              )
            : configuredFields.length > 0
              ? resolveVariantCodecOptions(opts, vn, configuredFields)
              : resolveVariantCodecOptions(opts, vn);
        const shape = wireShapeOfVariant(vn, argTs, nf, meta, opts);
        const rawFields =
          nf !== undefined
            ? nf.map(f => ({ name: f.name, type: f.type, hasDefault: f.defaultValue !== undefined }))
            : configuredFields.length > 0
              ? argTs.map((type, i) => ({ name: configuredFields[i] ?? `arg${i}`, type, hasDefault: false }))
              : [];
        const resolvedFields = resolveFields(rawFields, 'union_variant', `${decl.name.name}::${vn}`, resolvedDefaults, meta, vOpts);
        for (const rf of resolvedFields) {
          collectIntervalDescriptors(
            `${decl.name.name}.${vn}.${rf.canonName}`,
            rf.type,
            codecForType(rf.type, meta, vOpts),
            intervals,
            seenIntervals,
          );
        }
        variants.push({
          name: vn,
          isNamed: nf !== undefined,
          payloadMode: positionalPayloadMode(configuredFields.length > 0),
          tagField,
          wireTag,
          configuredFields,
          fields: resolvedFields,
          shape,
        });
      }

      if (isUntaggedExclusive) {
        diagnostics.push(
          ...checkUntaggedUnionShapes(
            area.areaName,
            decl.name.name,
            variants.map(v => ({ name: v.name, shape: v.shape })),
            opts,
            file,
            decl.name.span,
          ),
        );
      } else if (!isUntagged) {
        diagnostics.push(...checkTaggedUnionCollisions(area.areaName, decl.name.name, u, opts, file, decl.name.span));
      }

      edges.push({
        symbol: decl.name.name,
        area: area.areaName,
        kind: u.kind,
        effectiveCodec: opts,
        unionStyle: isUntaggedExclusive ? 'untagged_exclusive' : isUntagged ? 'untagged' : 'tagged',
        variants,
        source: { area: area.areaName, symbol: decl.name.name, span: entry.span },
      });
    } else if (entry.codecOpts !== undefined || isCodecTypeKind(entry.semType.kind)) {
      edges.push({
        symbol: decl.name.name,
        area: area.areaName,
        kind: entry.semType.kind,
        effectiveCodec: opts,
        unionStyle: 'none',
        variants: [],
        source: { area: area.areaName, symbol: decl.name.name, span: entry.span },
      });
    }
  }

  for (const entry of area.types.values()) {
    if (entry.codecOpts !== undefined || isCodecTypeKind(entry.semType.kind)) {
      edgeMap.set(entry.name, { symbol: entry.name, source: { area: area.areaName, symbol: entry.name, span: entry.span } });
    }
  }
  for (const clause of area.spec.area.clauses) {
    if (clause.kind === 'binds_schema') {
      const symbol = clause.target.area !== undefined ? `${clause.target.area.name}.${clause.target.name.name}` : clause.target.name.name;
      if (!edgeMap.has(symbol)) {
        edgeMap.set(symbol, { symbol, source: { area: area.areaName, symbol, span: clause.span } });
      }
    }
  }

  const codecEdges = [...edgeMap.keys()].sort(compareCodePoints).map(key => edgeMap.get(key)!);

  return { schemaVersion: 1, areaName: area.areaName, resolvedDefaults, codecEdges, edges, diagnostics, intervals };
}
