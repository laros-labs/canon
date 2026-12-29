/**
 * Python wire-value encoding and schema sample grouping for `canon task`
 * `repro ... on binds` verification.
 */

import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../core/config-codec.ts';
import { collectIrStepBindLeaves } from '../core/runtime/step-bind.ts';
import { fitDecimal, formatDecimal } from '../core/eval/decimal.ts';
import {
  collectBoundSchemaTargets,
  collectExampleEvaluatedValues,
  collectMatchingSchemaValues,
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  unwrapType,
  type AreaEnv,
  type BoundSchemaTarget,
  type CanonConfig,
  type CanonValue,
  type IrArea,
  type IrExample,
  type ProgramEnv,
  type SemType,
} from '../core/index.ts';

type BindsSchemaClause = BoundSchemaTarget['clause'];

/** Encodes an evaluated `CanonValue` into the JSON-safe wire shape expected by the Python runner (`_revive_json`). */
export function canonValToPyWire(v: CanonValue, type: SemType, opts: CodecOptions): unknown {
  const u = unwrapType(type);
  switch (v.kind) {
    case 'unit':
      return null;
    case 'bool':
    case 'string':
      return v.value;
    case 'int':
      if (u.kind === 'decimal') {
        const fitted = fitDecimal({ kind: 'decimal', mantissa: v.value, scale: 0 }, u.precision, u.scale);
        const txt = formatDecimal(fitted.ok ? fitted.value : { kind: 'decimal', mantissa: v.value, scale: 0 });
        return opts.decimal === 'number' ? Number(txt) : txt;
      }
      return { $int: v.value.toString() };
    case 'decimal': {
      const fitted = u.kind === 'decimal' ? fitDecimal(v, u.precision, u.scale) : { ok: true as const, value: v };
      const txt = formatDecimal(fitted.ok ? fitted.value : v);
      return opts.decimal === 'number' ? Number(txt) : txt;
    }
    case 'interval': {
      const elemType = u.kind === 'interval' ? u.elem : type;
      return { start: canonValToPyWire(v.start, elemType, opts), end: canonValToPyWire(v.end, elemType, opts) };
    }
    case 'timestamp':
      return opts.wire === 'string' ? v.ticks.toString() : { $int: v.ticks.toString() };
    case 'duration':
      return { $int: v.ticks.toString() };
    case 'enum':
    case 'lattice':
      if (v.kind === 'enum' && v.intValue !== undefined) return v.intValue;
      return resolveWireMemberName(v.member, opts);
    case 'handle':
      return `${v.entityKind}#${v.id}`;
    case 'opaque_val':
      return v.id;
    case 'opaque':
      return v.typeLabel;
    case 'option':
      return v.value === null ? null : canonValToPyWire(v.value, u.kind === 'option' ? u.elem : type, opts);
    case 'result':
      return { ok: v.ok, value: canonValToPyWire(v.value, u.kind === 'result' ? (v.ok ? u.ok : u.err) : type, opts) };
    case 'set':
    case 'list':
      return v.elements.map(e => canonValToPyWire(e, u.kind === 'list' || u.kind === 'set' ? u.elem : type, opts));
    case 'tuple':
      return v.elements.map((e, i) => canonValToPyWire(e, u.kind === 'tuple' ? (u.elems[i] ?? type) : type, opts));
    case 'map':
      return {
        $map: v.entries.map(e => [
          canonValToPyWire(e.key, u.kind === 'map' ? u.key : type, opts),
          canonValToPyWire(e.value, u.kind === 'map' ? u.value : type, opts),
        ]),
      };
    case 'union': {
      const vn = v.variant;
      const vCfg = opts.variants?.[vn];
      const nfList = u.kind === 'union' ? u.namedVariants?.get(vn) : undefined;
      const hasNamed = u.kind === 'union' && (u.namedVariants?.size ?? 0) > 0;
      const isUntagged = opts.union_style === 'untagged_exclusive' || opts.union_style === 'untagged';
      const tagVal = vCfg?.tag ?? resolveUnionVariantWireTag(vn, opts);
      const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? opts.tag_field ?? (hasNamed ? 'tag' : 'kind');
      if (nfList !== undefined) {
        const vOpts = resolveVariantCodecOptions(
          opts,
          vn,
          nfList.map(f => f.name),
        );
        const out: Record<string, unknown> = isUntagged ? {} : { [tagField]: tagVal };
        nfList.forEach((nf, i) => {
          const fv = v.args[i];
          if (fv === undefined) return;
          const wf = resolveWireFieldName(nf.name, vOpts);
          if (
            unwrapType(nf.type).kind === 'option' &&
            fv.kind === 'option' &&
            fv.value === null &&
            ['omit', 'undefined'].includes(resolveFieldOptionMode(nf.name, wf, vOpts))
          ) {
            return;
          }
          out[wf] = canonValToPyWire(fv, nf.type, vOpts);
        });
        return out;
      }
      const ats = u.kind === 'union' ? (u.variants.get(vn) ?? []) : [];
      if (v.args.length === 0) {
        return isUntagged ? tagVal : { [tagField]: tagVal };
      }
      if (isUntagged) {
        return v.args.length === 1
          ? canonValToPyWire(v.args[0]!, ats[0] ?? type, opts)
          : v.args.map((a, i) => canonValToPyWire(a, ats[i] ?? type, opts));
      }
      if (vCfg?.fields !== undefined && vCfg.fields.length > 0) {
        const out: Record<string, unknown> = { [tagField]: tagVal };
        vCfg.fields.forEach((fn, i) => {
          const a = v.args[i];
          if (a !== undefined) out[resolveWireFieldName(fn, opts)] = canonValToPyWire(a, ats[i] ?? type, opts);
        });
        return out;
      }
      const args = v.args.map((a, i) => canonValToPyWire(a, ats[i] ?? type, opts));
      return { [tagField]: tagVal, args };
    }
    case 'record': {
      const out: Record<string, unknown> = {};
      for (const f of v.fields) {
        const ft = u.kind === 'record' ? (u.fields.get(f.name) ?? type) : type;
        const wf = resolveWireFieldName(f.name, opts);
        if (
          unwrapType(ft).kind === 'option' &&
          f.value.kind === 'option' &&
          f.value.value === null &&
          ['omit', 'undefined'].includes(resolveFieldOptionMode(f.name, wf, opts))
        )
          continue;
        out[wf] = canonValToPyWire(f.value, ft, opts);
      }
      return out;
    }
  }
}

/** Evaluates `irEx` and groups encoded wire samples by owning area and bound schema name. */
export function groupExampleSchemaWireSamples(
  irEx: IrExample,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  config: CanonConfig,
  fallbackProgram?: ProgramEnv,
) {
  const evaluated = collectExampleEvaluatedValues(irEx, irArea, area, program);
  if (!evaluated.ok) return evaluated;
  const byArea = new Map<
    string,
    { readonly area: AreaEnv; readonly bySchema: Record<string, unknown[]>; readonly extraClauses: BindsSchemaClause[] }
  >();
  for (const item of evaluated.values) {
    for (const target of collectBoundSchemaTargets(item.type, program, fallbackProgram, 'python')) {
      const matches: { readonly val: CanonValue; readonly type: SemType }[] = [];
      collectMatchingSchemaValues(item.val, item.type, target.ownerArea.areaName, target.typeName, matches, program);
      if (matches.length === 0) continue;
      const opts = mergeCodecOptions(
        config.codec,
        parseAstCodecOpts(extractRawCodecOpts(target.ownerArea.header.clauses.find(c => c.kind === 'codec'))),
        parseAstCodecOpts(extractRawCodecOpts(target.clause)),
      );
      let b = byArea.get(target.ownerArea.areaName);
      if (b === undefined) {
        b = { area: target.ownerArea, bySchema: {}, extraClauses: [] };
        byArea.set(target.ownerArea.areaName, b);
      }
      if (!target.ownerArea.header.clauses.includes(target.clause) && !b.extraClauses.includes(target.clause))
        b.extraClauses.push(target.clause);
      b.bySchema[target.typeName] = [...(b.bySchema[target.typeName] ?? []), ...matches.map(m => canonValToPyWire(m.val, m.type, opts))];
    }
  }
  return { ok: true as const, byArea };
}

/** Collects deduplicated Python `binds schema` targets referenced by `irEx`. */
export function collectExampleSchemaTargets(irEx: IrExample, program: ProgramEnv, fallbackProgram?: ProgramEnv): BoundSchemaTarget[] {
  const seen = new Set<string>();
  const out: BoundSchemaTarget[] = [];
  const addType = (t: SemType | undefined) => {
    if (t === undefined) return;
    for (const target of collectBoundSchemaTargets(t, program, fallbackProgram, 'python')) {
      const k = `${target.ownerArea.areaName}::${target.typeName}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(target);
      }
    }
  };
  for (const g of irEx.givens) if (g.kind !== 'create' && g.kind !== 'given_fn') addType(g.type);
  for (const st of irEx.stmts) {
    if (st.kind === 'let') addType(st.declaredType ?? st.type);
    else if (st.kind === 'step' && st.bind !== undefined) {
      for (const leaf of collectIrStepBindLeaves(st.bind)) addType(leaf.type);
    }
  }
  return out;
}
