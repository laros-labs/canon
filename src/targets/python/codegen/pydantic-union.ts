/**
 * Pydantic v2 union model emission (split from `pydantic-types.ts` to stay ≤ 400L).
 */

import { codecForType, pascalAreaName } from '../../../core/app-codec.ts';
import { resolveUnionVariantWireTag, resolveVariantCodecOptions, type CodecOptions } from '../../../core/config-codec.ts';
import type { NamedVariantField, SemType } from '../../../core/types.ts';
import { pyFieldIdent } from './context.ts';
import { pyStr } from './pydantic-refinements.ts';
import type { PydanticEmitState } from './pydantic-types.ts';

export function pascalVariantSuffix(vn: string): string {
  const hasWord = vn.split(/[^A-Za-z0-9]+/).some(p => p.length > 0);
  return hasWord ? pascalAreaName(vn) : 'Variant';
}

export interface EmitUnionDeps {
  readonly modelExtraConfig: (isUntaggedExclusive: boolean, opts: CodecOptions) => 'forbid' | 'ignore' | 'allow';
  readonly semTypeToPydanticExpr: (t: SemType, opts: CodecOptions, state: PydanticEmitState, skipNamedSelf?: boolean) => string;
  readonly emitModelFieldsAndValidators: (
    lines: string[],
    modelName: string,
    fields: readonly { readonly name: string; readonly type: SemType; readonly defaultExpr?: NamedVariantField['defaultValue'] }[],
    opts: CodecOptions,
    state: PydanticEmitState,
    extraMode: 'forbid' | 'ignore' | 'allow',
    leadingFields?: readonly { readonly pyName: string; readonly wireKey: string; readonly ann: string; readonly alias?: string }[],
    depthSpec?: { readonly limit: number; readonly classes: readonly string[] },
    fieldAliasMap?: ReadonlyMap<string, string>,
  ) => ReadonlyMap<string, string> | void;
}

/** Emits tagged or untagged Pydantic v2 models and discriminator union alias. */
export function emitPydanticUnionDecl(
  lines: string[],
  typeKey: string,
  pyName: string,
  u: Extract<SemType, { kind: 'union' }>,
  opts: CodecOptions,
  state: PydanticEmitState,
  deps: EmitUnionDeps,
  maxDepth?: number,
): void {
  const variants = [...u.variants.entries()];
  const isUntaggedExclusive = opts.union_style === 'untagged_exclusive';
  const isUntagged = isUntaggedExclusive || opts.union_style === 'untagged';
  const branchTypes: string[] = [];
  const vNameMap = state.variantModelNamesByKey.get(typeKey);
  const vModelFor = (vn: string) => vNameMap?.get(vn) ?? `${pyName}_${pascalVariantSuffix(vn)}`;
  const allNamedVariantModels = variants
    .filter(([vn]) => u.namedVariants?.get(vn) !== undefined || !isUntagged)
    .map(([vn]) => vModelFor(vn));
  const unionDepthSpec =
    maxDepth !== undefined && allNamedVariantModels.length > 0 ? { limit: maxDepth, classes: allNamedVariantModels } : undefined;

  if (isUntagged) {
    const candidateMeta: { readonly name: string; readonly typeExpr: string; readonly isLiteral?: string | boolean }[] = [];
    for (const [vn, argTs] of variants) {
      const nf = u.namedVariants?.get(vn);
      if (nf !== undefined) {
        const vModel = vModelFor(vn);
        const vOpts = resolveVariantCodecOptions(
          opts,
          vn,
          nf.map(f => f.name),
        );
        deps.emitModelFieldsAndValidators(
          lines,
          vModel,
          nf.map(f => ({ name: f.name, type: f.type, defaultExpr: f.defaultValue })),
          vOpts,
          state,
          deps.modelExtraConfig(isUntaggedExclusive, vOpts),
          [],
          unionDepthSpec,
        );
        lines.push('');
        branchTypes.push(vModel);
        candidateMeta.push({ name: vn, typeExpr: vModel });
      } else if (argTs.length === 0) {
        const wTag = resolveUnionVariantWireTag(vn, opts);
        state.usedTypingImports.add('Literal');
        const lit = typeof wTag === 'boolean' ? (wTag ? 'True' : 'False') : pyStr(wTag);
        branchTypes.push(`Literal[${lit}]`);
        candidateMeta.push({ name: vn, typeExpr: `Literal[${lit}]`, isLiteral: wTag });
      } else if (argTs.length === 1) {
        const aType = deps.semTypeToPydanticExpr(argTs[0]!, codecForType(argTs[0]!, state.meta, opts), state);
        branchTypes.push(aType);
        candidateMeta.push({ name: vn, typeExpr: aType });
      } else {
        const tExpr = deps.semTypeToPydanticExpr({ kind: 'tuple', elems: argTs }, opts, state);
        branchTypes.push(tExpr);
        candidateMeta.push({ name: vn, typeExpr: tExpr });
      }
    }
    state.usedTypingImports.add('Annotated');
    state.usedTypingImports.add('Any');
    state.usedPydanticImports.add('WrapValidator');
    state.usedPydanticImports.add('TypeAdapter');
    state.usedPydanticImports.add('PydanticCustomError');
    const cleanName = pyName.replace(/^_+/, '');
    const adapterVar = `_ADAPTERS_${cleanName}`;
    const getAdaptersFn = `_get_adapters_${cleanName}`;
    const valFn = `_validate_${cleanName}`;
    if (isUntaggedExclusive) {
      lines.push(
        `def ${valFn}(value: Any, handler: Any, info: Any) -> Any:`,
        '    _matches: list[tuple[str, Any]] = []',
        `    for _vname, _adapter, _lit in ${getAdaptersFn}():`,
        '        if _lit is not None:',
        '            if type(value) is type(_lit) and value == _lit: _matches.append((_vname, value))',
        '            continue',
        '        try: _matches.append((_vname, _adapter.validate_python(value, strict=True)))',
        '        except Exception: pass',
        '    if len(_matches) == 1: return _matches[0][1]',
        `    if len(_matches) > 1: raise PydanticCustomError("untagged_union_ambiguous", "Ambiguous untagged exclusive union ${pyName}: matched {matched}", {"matched": ", ".join(_m[0] for _m in _matches)})`,
        `    raise PydanticCustomError("untagged_union_no_match", "No variant matched untagged exclusive union ${pyName}", {})`,
        `type ${pyName} = Annotated[${branchTypes.join(' | ')}, WrapValidator(${valFn})]`,
      );
    } else {
      lines.push(
        `def ${valFn}(value: Any, handler: Any, info: Any) -> Any:`,
        '    _matches: list[tuple[str, Any]] = []',
        `    for _vname, _adapter, _lit in ${getAdaptersFn}():`,
        '        if _lit is not None:',
        '            if type(value) is type(_lit) and value == _lit: _matches.append((_vname, value))',
        '            continue',
        '        try: _matches.append((_vname, _adapter.validate_python(value, strict=True)))',
        '        except Exception: pass',
        '    if len(_matches) >= 1: return _matches[0][1]',
        `    raise PydanticCustomError("untagged_union_no_match", "No variant matched untagged union ${pyName}", {})`,
        `type ${pyName} = Annotated[${branchTypes.join(' | ')}, WrapValidator(${valFn})]`,
      );
    }
    const items = candidateMeta.map(c => {
      const litVal =
        c.isLiteral !== undefined ? (typeof c.isLiteral === 'boolean' ? (c.isLiteral ? 'True' : 'False') : pyStr(c.isLiteral)) : 'None';
      return `(${pyStr(c.name)}, TypeAdapter(${c.typeExpr}), ${litVal})`;
    });
    state.deferredAdapters.push(
      `${adapterVar}: tuple[tuple[str, Any, Any], ...] | None = None`,
      `def ${getAdaptersFn}() -> tuple[tuple[str, Any, Any], ...]:`,
      `    global ${adapterVar}`,
      `    if ${adapterVar} is None:`,
      `        ${adapterVar} = (${items.join(', ')}${items.length === 1 ? ',' : ''})`,
      `    return ${adapterVar}`,
    );
    return;
  }

  const tagFields = new Set<string>();
  let allStringTags = true;
  const hasNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
  for (const [vn, argTs] of variants) {
    const vCfg = opts.variants?.[vn];
    const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? opts.tag_field ?? (hasNamed ? 'tag' : 'kind');
    const tagVal = vCfg?.tag ?? resolveUnionVariantWireTag(vn, opts);
    tagFields.add(tagField);
    if (typeof tagVal !== 'string') allStringTags = false;
    state.usedTypingImports.add('Literal');
    const tagAttr = pyFieldIdent(tagField);
    const tagLit = typeof tagVal === 'boolean' ? (tagVal ? 'True' : 'False') : pyStr(tagVal);
    const leading = [
      { pyName: tagAttr, wireKey: tagField, ann: `Literal[${tagLit}]`, ...(tagAttr !== tagField ? { alias: tagField } : {}) },
    ];
    const vModel = vModelFor(vn);
    const nf = u.namedVariants?.get(vn);
    const mFields =
      nf !== undefined
        ? nf.map(f => ({ name: f.name, type: f.type, defaultExpr: f.defaultValue }))
        : vCfg?.fields !== undefined && vCfg.fields.length > 0 && argTs.length > 0
          ? argTs.map((at, i) => ({ name: vCfg.fields![i] ?? `arg${i}`, type: at }))
          : argTs.length === 0
            ? []
            : opts.content_field !== undefined && argTs.length === 1
              ? [{ name: opts.content_field, type: argTs[0]! }]
              : [{ name: opts.content_field ?? 'args', type: { kind: 'tuple', elems: argTs } as SemType }];
    const vOpts =
      nf !== undefined
        ? resolveVariantCodecOptions(
            opts,
            vn,
            nf.map(f => f.name),
          )
        : opts;
    deps.emitModelFieldsAndValidators(lines, vModel, mFields, vOpts, state, deps.modelExtraConfig(false, vOpts), leading, unionDepthSpec);
    lines.push('');
    branchTypes.push(vModel);
  }
  if (tagFields.size === 1 && allStringTags && branchTypes.length > 1) {
    state.usedTypingImports.add('Annotated');
    state.usedPydanticImports.add('Field');
    lines.push(`type ${pyName} = Annotated[${branchTypes.join(' | ')}, Field(discriminator=${pyStr(pyFieldIdent([...tagFields][0]!))})]`);
  } else {
    lines.push(`type ${pyName} = ${branchTypes.join(' | ')}`);
  }
}
