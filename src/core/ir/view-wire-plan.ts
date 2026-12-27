/**
 * Target-independent outbound wire field plan for Canon 0.10 `view` projections.
 * Pre-computes explicit `keep ... as ...` aliases (including same-name overrides),
 * per-type codec options, boxed `Option<Option<T>>`, and `option: "omit"` semantics.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import { codecForType, type AppCodecMeta } from '../app-codec.ts';
import {
  mergeCodecOptions,
  resolveFieldOptionMode,
  resolveWireFieldName,
  type CodecFieldOptionMode,
  type CodecOptions,
} from '../config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { unwrapType, type SemType } from '../types.ts';
import { needsBoxedOption } from './canonical.ts';
import type { IrView } from './types.ts';

export interface ViewWireFieldPlan {
  readonly canonName: string;
  readonly wireName: string;
  readonly explicitAlias: boolean;
  readonly kind: 'keep' | 'redact' | 'compute';
  readonly type: SemType;
  readonly fieldCodec: CodecOptions;
  readonly optionMode: CodecFieldOptionMode;
  readonly isBoxedOption: boolean;
  readonly omitWhenNone: boolean;
}

/**
 * Builds the ordered list of non-`drop` wire field descriptors for `view`.
 * Preserves explicit `keep x as x` same-name aliases from the source AST so
 * area-level `field_case` never rewrites an explicitly pinned wire name.
 */
export function buildViewWirePlan(
  view: IrView,
  area: AreaEnv,
  program: ProgramEnv,
  baseOpts: CodecOptions | undefined,
  meta: AppCodecMeta,
): readonly ViewWireFieldPlan[] {
  const effOpts: CodecOptions =
    baseOpts !== undefined && view.codecOpts !== undefined
      ? mergeCodecOptions(baseOpts, view.codecOpts)
      : (view.codecOpts ?? baseOpts ?? meta.areaCodec);

  const explicitAliases = new Map<string, string>();
  const viewInfo = (program.areas.get(view.area) ?? area).views?.get(view.name);
  if (viewInfo !== undefined) {
    for (const cl of viewInfo.decl.clauses) {
      if (cl.kind === 'keep' && cl.wireAlias !== undefined) {
        explicitAliases.set(cl.field.name, cl.wireAlias.name);
      }
    }
  }

  const out: ViewWireFieldPlan[] = [];
  for (const cl of view.clauses) {
    if (cl.kind === 'drop') continue;
    const canonName = cl.kind === 'compute' ? cl.name : cl.field;
    const type = cl.kind === 'redact' ? cl.outType : cl.type;
    const explicitAlias = cl.kind === 'keep' && explicitAliases.has(canonName);
    const wireName = explicitAlias ? explicitAliases.get(canonName)! : resolveWireFieldName(canonName, effOpts);
    const fieldCodec = codecForType(type, meta, effOpts);
    const mergedFieldOpts: CodecOptions =
      effOpts.option !== undefined || effOpts.field_options !== undefined
        ? {
            ...fieldCodec,
            ...(effOpts.option !== undefined ? { option: effOpts.option } : {}),
            ...(effOpts.field_options !== undefined || fieldCodec.field_options !== undefined
              ? { field_options: { ...fieldCodec.field_options, ...effOpts.field_options } }
              : {}),
          }
        : fieldCodec;
    const optionMode = resolveFieldOptionMode(canonName, wireName, mergedFieldOpts);
    const unwrapped = unwrapType(type);
    const isBoxedOption = unwrapped.kind === 'option' && needsBoxedOption(unwrapped.elem);
    const omitWhenNone = unwrapped.kind === 'option' && optionMode === 'omit' && !isBoxedOption;
    out.push({
      canonName,
      wireName,
      explicitAlias,
      kind: cl.kind,
      type,
      fieldCodec: mergedFieldOpts,
      optionMode,
      isBoxedOption,
      omitWhenNone,
    });
  }
  return out;
}
