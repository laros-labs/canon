/**
 * Zod 4 composite schema emitters for records (including `..rest: Map<K, V>` catchall
 * and structural `.meta(...)`) and unions (including `one_of` / `z.xor([...])`).
 * Split from `zod-types.ts` to keep files ≤ 400 lines.
 */

import { codecForType, codecForTypeEntry } from '../../../core/app-codec.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import { recordRestKeyAllowed, zodUnionCombinator } from '../canon_typescript.rules.canon.ts';
import { ZOD_UNION_COMBINATOR_MEMBERS, type RecordRestVerdict, type ZodUnionCombinator } from '../canon_typescript.types.canon.ts';
import { resolveUnionTagMeta, wireVariantTagLiteral } from './app-codec-wire.ts';
import { tsObjPropKey } from './app-rewrite.ts';
import { buildRecordRestPropertyNamesMetaExpr, buildWhereJsonSchemaMetaExpr } from './zod-json-schema-meta.ts';
import type { ZodEmitState } from './zod-types.ts';
import { lowerRecordWhereToZodCheck } from './zod-v09.ts';

type EmitTypeFn = (t: SemType, state: ZodEmitState, opts: CodecOptions, skipNamedRef?: boolean) => string;
type FormatFieldFn = (
  canonField: string,
  wireField: string,
  ft: SemType,
  defaultExpr: NonNullable<NamedVariantField['defaultValue']> | undefined,
  state: ZodEmitState,
  opts: CodecOptions,
) => string;

function objectBuilderForExtraKeys(opts: CodecOptions): 'z.strictObject' | 'z.looseObject' | 'z.object' {
  const mode = opts.extra_keys ?? 'reject';
  return mode === 'reject' ? 'z.strictObject' : mode === 'passthrough' ? 'z.looseObject' : 'z.object';
}

/** Emits a Zod 4 schema expression for a record, handling optional `..rest: Map<K, V>` and `where` metadata. */
function emitZodRecordExpr(
  u: Extract<SemType, { kind: 'record' }>,
  state: ZodEmitState,
  opts: CodecOptions,
  emitType: EmitTypeFn,
  formatField: FormatFieldFn,
): string {
  const rOpts = u.area !== undefined && u.name !== undefined ? codecForTypeEntry(u.area, u.name, state.meta, opts) : opts;
  const rest = u.restField;
  const fixedEntries = [...u.fields.entries()].filter(([fn]) => rest === undefined || fn !== rest.name);
  const fixedWireKeys = fixedEntries.map(([fn]) => resolveWireFieldName(fn, rOpts));
  const fields = fixedEntries.map(([fn, ft], i) => formatField(fn, fixedWireKeys[i]!, ft, undefined, state, rOpts));

  let expr: string;
  if (rest !== undefined) {
    const uk = unwrapType(rest.keyType);
    const isStringBased = uk.kind === 'string' || (uk.kind === 'refined' && uk.base === 'string');
    const verdict: RecordRestVerdict = recordRestKeyAllowed(false, isStringBased, false);
    if (verdict !== 'rest_ok') {
      throw new Error(`Invalid ..${rest.name} catchall key on record "${u.name ?? 'Record'}": ${verdict}`);
    }
    const keySchema = emitType(rest.keyType, state, codecForType(rest.keyType, state.meta, rOpts));
    const valSchema = emitType(rest.valueType, state, codecForType(rest.valueType, state.meta, rOpts));
    const fixedSetLit = JSON.stringify(fixedWireKeys);
    const fixedRequiredCount = fixedEntries.filter(([fn, ft], i) => {
      const uf = unwrapType(ft);
      if (uf.kind !== 'option' || needsBoxedOption(uf.elem)) return true;
      return resolveFieldOptionMode(fn, fixedWireKeys[i]!, rOpts) === 'null';
    }).length;
    const lb = rest.lenBounds;
    const minChk =
      lb !== undefined && lb.min > 0
        ? ` if (_rc < ${lb.min}) ctx.issues.push({ code: "custom", message: ${JSON.stringify(`Expected at least ${lb.min} catchall propert${lb.min === 1 ? 'y' : 'ies'}`)}, input: ctx.value });`
        : '';
    const maxChk =
      lb !== undefined && lb.max < Number.MAX_SAFE_INTEGER
        ? ` if (_rc > ${lb.max}) ctx.issues.push({ code: "custom", message: ${JSON.stringify(`Expected at most ${lb.max} catchall properties`)}, input: ctx.value });`
        : '';
    const hasBounds = minChk.length > 0 || maxChk.length > 0;
    const metaExpr = buildRecordRestPropertyNamesMetaExpr(fixedWireKeys, rest.keyType, fixedRequiredCount, lb);
    expr = `z.object({ ${fields.join(', ')} }).catchall(${valSchema}).check((ctx) => { const _fx = new Set<string>(${fixedSetLit}); const _ks = ${keySchema};${hasBounds ? ' let _rc = 0;' : ''} for (const _rk of Object.keys(ctx.value)) { if (_fx.has(_rk)) continue;${hasBounds ? ' _rc++;' : ''} const _kr = _ks.safeParse(_rk); if (!_kr.success) ctx.issues.push({ code: "custom", message: \`Invalid catchall key "\${_rk}"\`, path: [_rk], input: _rk }); }${minChk}${maxChk} })${metaExpr}`;
  } else {
    expr = `${objectBuilderForExtraKeys(rOpts)}({ ${fields.join(', ')} })`;
  }

  if (u.where !== undefined) {
    const w = lowerRecordWhereToZodCheck(u.where, u, rOpts, state.meta, u.name ?? 'Record', state.enumMemberMap);
    if (w.usesIanaTz) state.usesIanaTz = true;
    if (w.usesDecimalCmpStr) state.usesDecimalCmpStr = true;
    expr += w.chains.join('');
    expr += buildWhereJsonSchemaMetaExpr(u.where, u, rOpts, state.meta, state.enumMemberMap);
  }
  return expr;
}

/** Emits a Zod 4 schema expression for a union, consuming `zodUnionCombinator` (`one_of` -> `z.xor([...])`). */
function emitZodUnionExpr(
  u: Extract<SemType, { kind: 'union' }>,
  state: ZodEmitState,
  opts: CodecOptions,
  emitType: EmitTypeFn,
  formatField: FormatFieldFn,
): string {
  const isUntaggedExclusive = opts.union_style === 'untagged_exclusive';
  const isUntagged = isUntaggedExclusive || opts.union_style === 'untagged';
  const branches: string[] = [];
  const tagFields = new Set<string>();
  let allStringTags = true;

  for (const [vn, argTs] of u.variants) {
    const nf = u.namedVariants?.get(vn);
    const vCfg = opts.variants?.[vn];
    if (isUntagged) {
      if (nf !== undefined) {
        const vOpts = resolveVariantCodecOptions(
          opts,
          vn,
          nf.map(f => f.name),
        );
        branches.push(
          `${objectBuilderForExtraKeys(vOpts)}({ ${nf.map(f => formatField(f.name, resolveWireFieldName(f.name, vOpts), f.type, f.defaultValue, state, vOpts)).join(', ')} })`,
        );
      } else if (argTs.length === 0) {
        branches.push(`z.literal(${wireVariantTagLiteral(resolveUnionVariantWireTag(vn, opts))})`);
      } else if (argTs.length === 1) {
        branches.push(emitType(argTs[0]!, state, codecForType(argTs[0]!, state.meta, opts)));
      } else {
        branches.push(`z.tuple([${argTs.map(at => emitType(at, state, codecForType(at, state.meta, opts))).join(', ')}])`);
      }
      continue;
    }
    const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
    tagFields.add(tagField);
    if (typeof wireTag !== 'string') allStringTags = false;
    const props = [`${tsObjPropKey(tagField)}: z.literal(${wireVariantTagLiteral(wireTag)})`];
    const vOpts =
      nf !== undefined
        ? resolveVariantCodecOptions(
            opts,
            vn,
            nf.map(f => f.name),
          )
        : opts;
    if (nf !== undefined) {
      nf.forEach(f => props.push(formatField(f.name, resolveWireFieldName(f.name, vOpts), f.type, f.defaultValue, state, vOpts)));
    } else if (vCfg?.fields !== undefined && vCfg.fields.length > 0 && argTs.length > 0) {
      argTs.forEach((at, i) =>
        props.push(
          `${tsObjPropKey(vCfg.fields![i] ?? resolveWireFieldName(`arg${i}`, opts))}: ${emitType(at, state, codecForType(at, state.meta, opts))}`,
        ),
      );
    } else if (argTs.length > 0) {
      props.push(
        `${tsObjPropKey(opts.content_field ?? 'args')}: z.tuple([${argTs.map(at => emitType(at, state, codecForType(at, state.meta, opts))).join(', ')}])`,
      );
    }
    branches.push(`${objectBuilderForExtraKeys(vOpts)}({ ${props.join(', ')} })`);
  }

  const arity = branches.length <= 0 ? 'union_branches_zero' : branches.length === 1 ? 'union_branches_one' : 'union_branches_many';
  const combinator: ZodUnionCombinator = zodUnionCombinator(
    isUntaggedExclusive,
    state.oneOf === true,
    tagFields.size === 1 && allStringTags,
    arity,
  );
  if (!ZOD_UNION_COMBINATOR_MEMBERS.includes(combinator)) {
    throw new Error(`Unexpected ZodUnionCombinator: ${String(combinator)}`);
  }
  switch (combinator) {
    case 'zod_never':
      return 'z.never()';
    case 'zod_single':
      return branches[0]!;
    case 'zod_xor':
      return `z.xor([${branches.join(', ')}])`;
    case 'zod_discriminated_union':
      return `z.discriminatedUnion(${JSON.stringify([...tagFields][0]!)}, [${branches.join(', ')}])`;
    case 'zod_union':
      return `z.union([${branches.join(', ')}])`;
  }
}

/** Dispatches Zod 4 schema emission for composite `record` and `union` types. */
export function emitZodCompositeExpr(
  u: Extract<SemType, { kind: 'record' | 'union' }>,
  state: ZodEmitState,
  opts: CodecOptions,
  emitType: EmitTypeFn,
  formatField: FormatFieldFn,
): string {
  return u.kind === 'record'
    ? emitZodRecordExpr(u, state, opts, emitType, formatField)
    : emitZodUnionExpr(u, state, opts, emitType, formatField);
}
