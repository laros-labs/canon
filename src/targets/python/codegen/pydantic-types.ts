import { codecForType, codecForTypeEntry, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  type CodecFieldOptionMode,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import { pyPydanticExtraForbid, pyPydanticRejectsExplicitNone } from '../canon_python.rules.canon.ts';
import type { PyOptionMode } from '../canon_python.types.canon.ts';
import { allocateUniquePyIdents, pyFieldIdent, pyTypeKey } from './context.ts';
import { compilePydanticResidualExpr, compilePydanticDefaultFieldArg, extractPydanticWhereConstraints, formatFieldConstraintArgs, pyStr, STRING_FORMAT_PATTERNS, toScreamingSnake } from './pydantic-refinements.ts';
import { emitPydanticDecimalAliasDecl, emitPydanticDecimalType, emitPydanticDurationType, emitPydanticIntervalType, emitPydanticRecordWhereValidator, emitPydanticTimestampType } from './pydantic-v09.ts';

export interface PydanticEmitState {
  readonly meta: AppCodecMeta;
  readonly nameByKey: ReadonlyMap<string, string>;
  readonly wireUuid: 'str' | 'native';
  readonly usedHelpers: Set<string>;
  readonly usedPydanticImports: Set<string>;
  readonly usedTypingImports: Set<string>;
  readonly usedStdlibImports: Set<string>;
  readonly enumWireByKey: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly globalEnumWireMap: ReadonlyMap<string, string>;
  readonly variantModelNamesByKey: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly deferredAdapters: string[];
  readonly maxDepthByKey: ReadonlyMap<string, number>;
  readonly recordFieldAliasByKey?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

function isUnhashableSetElem(t: SemType): boolean {
  const u = unwrapType(t);
  if (u.kind === 'list' || u.kind === 'set' || u.kind === 'map' || u.kind === 'record' || u.kind === 'union' || u.kind === 'result') {
    return true;
  }
  if (u.kind === 'tuple') return u.elems.some(isUnhashableSetElem);
  if (u.kind === 'option') return isUnhashableSetElem(u.elem);
  return false;
}

export function pascalVariantSuffix(vn: string): string {
  return vn
    .split(/[^A-Za-z0-9]+/)
    .filter(p => p.length > 0)
    .map(p => p.charAt(0).toUpperCase() + p.slice(1))
    .join('') || 'Variant';
}

function typeRefName(t: SemType, state: PydanticEmitState): string | undefined {
  if ('area' in t && typeof t.area === 'string' && 'name' in t && typeof t.name === 'string') {
    return state.nameByKey.get(pyTypeKey(t.area, t.name));
  }
  return undefined;
}

/** Converts a Canon `SemType` into a Pydantic v2 / Python 3.12+ type annotation string. */
export function semTypeToPydanticExpr(t: SemType, opts: CodecOptions, state: PydanticEmitState, skipNamedSelf = false): string {
  if (!skipNamedSelf && t.kind === 'refined_alias') {
    const named = typeRefName(t, state);
    if (named !== undefined) return named;
  }
  const u = unwrapType(t);
  if (!skipNamedSelf && (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset' || u.kind === 'record' || u.kind === 'union' || u.kind === 'opaque' || u.kind === 'atom' || u.kind === 'entity')) {
    const named = typeRefName(u, state);
    if (named !== undefined) return named;
  }
  switch (u.kind) {
    case 'unit':
      return 'None';
    case 'bool':
      return 'bool';
    case 'int': return 'int';
    case 'duration': return emitPydanticDurationType(opts, state);
    case 'timestamp': return emitPydanticTimestampType(opts, state);
    case 'decimal': return emitPydanticDecimalType(u.precision, u.scale, opts, state);
    case 'interval': return emitPydanticIntervalType(semTypeToPydanticExpr(u.elem, codecForType(u.elem, state.meta, opts), state), state, u.elem, opts);
    case 'string':
      return 'str';
    case 'opaque':
      return opts.wire === 'bytes' ? 'bytes' : 'str';
    case 'atom':
    case 'entity':
      return 'str';
    case 'refined': {
      if (u.base === 'int') {
        const cArgs = formatFieldConstraintArgs({
          ge: Number.isFinite(u.min) && u.min > Number.MIN_SAFE_INTEGER ? u.min : undefined,
          le: Number.isFinite(u.max) && u.max < Number.MAX_SAFE_INTEGER ? u.max : undefined,
        });
        if (cArgs.length === 0) return 'int';
        state.usedTypingImports.add('Annotated');
        state.usedPydanticImports.add('Field');
        return `Annotated[int, Field(${cArgs.join(', ')})]`;
      }
      if (u.format === 'uuid' && state.wireUuid === 'native') {
        state.usedStdlibImports.add('uuid');
        state.usedTypingImports.add('Annotated');
        state.usedPydanticImports.add('BeforeValidator');
        state.usedHelpers.add('uuid_str');
        return 'Annotated[UUID, BeforeValidator(_coerce_uuid_str)]';
      }
      const cArgs = formatFieldConstraintArgs({
        min_length: u.min > 0 ? u.min : undefined,
        max_length: u.max < Number.MAX_SAFE_INTEGER ? u.max : undefined,
        pattern:
          u.format !== undefined && u.format !== 'iana_timezone'
            ? STRING_FORMAT_PATTERNS[u.format]
            : u.alphabet === 'digits'
              ? '^[0-9]*$'
              : u.alphabet === 'hex'
                ? '^[0-9a-fA-F]*$'
                : u.alphabet === 'ascii_printable'
                  ? '^[\\x20-\\x7e]*$'
                  : undefined,
      });
      const metas = cArgs.length > 0 ? [`Field(${cArgs.join(', ')})`] : [];
      if (cArgs.length > 0) state.usedPydanticImports.add('Field');
      if (u.format === 'iana_timezone') {
        state.usedStdlibImports.add('zoneinfo');
        state.usedPydanticImports.add('AfterValidator');
        state.usedHelpers.add('iana_timezone');
        metas.push('AfterValidator(_check_iana_timezone)');
      } else if (u.format === 'iso_date') {
        state.usedStdlibImports.add('datetime');
        state.usedPydanticImports.add('AfterValidator');
        state.usedHelpers.add('iso_date');
        metas.push('AfterValidator(_check_iso_date)');
      }
      if (metas.length === 0) return 'str';
      state.usedTypingImports.add('Annotated');
      return `Annotated[str, ${metas.join(', ')}]`;
    }
    case 'enum':
    case 'subset':
    case 'lattice': {
      const mems = wireEnumMembers(u, codecForType(u, state.meta, opts));
      if (mems.length === 0) {
        state.usedTypingImports.add('Any');
        return 'Any';
      }
      state.usedTypingImports.add('Literal');
      return `Literal[${mems.map(pyStr).join(', ')}]`;
    }
    case 'option': {
      const elemPy = semTypeToPydanticExpr(u.elem, codecForType(u.elem, state.meta, opts), state);
      if (needsBoxedOption(u.elem)) {
        state.usedTypingImports.add('Generic');
        state.usedTypingImports.add('Literal');
        state.usedTypingImports.add('TypeVar');
        state.usedPydanticImports.add('BaseModel');
        state.usedPydanticImports.add('ConfigDict');
        state.usedHelpers.add('boxed_option');
        return `_CanonBoxNone | _CanonBoxSome[${elemPy}]`;
      }
      return `${elemPy} | None`;
    }
    case 'list': {
      const elemPy = semTypeToPydanticExpr(u.elem, codecForType(u.elem, state.meta, opts), state);
      const args = formatFieldConstraintArgs({
        min_length: u.lenBounds !== undefined && u.lenBounds.min > 0 ? u.lenBounds.min : undefined,
        max_length: u.lenBounds !== undefined && u.lenBounds.max < Number.MAX_SAFE_INTEGER ? u.lenBounds.max : undefined,
      });
      if (args.length === 0) return `list[${elemPy}]`;
      state.usedTypingImports.add('Annotated');
      state.usedPydanticImports.add('Field');
      return `Annotated[list[${elemPy}], Field(${args.join(', ')})]`;
    }
    case 'set': {
      const elemPy = semTypeToPydanticExpr(u.elem, codecForType(u.elem, state.meta, opts), state);
      state.usedTypingImports.add('Annotated');
      state.usedPydanticImports.add('BeforeValidator');
      if (isUnhashableSetElem(u.elem)) {
        state.usedHelpers.add('unique_list_items');
        return `Annotated[list[${elemPy}], BeforeValidator(_check_unique_list_items)]`;
      }
      state.usedHelpers.add('unique_items');
      return `Annotated[frozenset[${elemPy}], BeforeValidator(_check_unique_items)]`;
    }
    case 'tuple': {
      const inner =
        u.elems.length === 0
          ? 'tuple[()]'
          : `tuple[${u.elems.map(et => semTypeToPydanticExpr(et, codecForType(et, state.meta, opts), state)).join(', ')}]`;
      state.usedTypingImports.add('Annotated');
      state.usedPydanticImports.add('BeforeValidator');
      state.usedHelpers.add('list_to_tuple');
      return `Annotated[${inner}, BeforeValidator(_coerce_list_to_tuple)]`;
    }
    case 'map': {
      const kPy = semTypeToPydanticExpr(u.key, codecForType(u.key, state.meta, opts), state);
      const vPy = semTypeToPydanticExpr(u.value, codecForType(u.value, state.meta, opts), state);
      state.usedTypingImports.add('Annotated');
      state.usedPydanticImports.add('BeforeValidator');
      state.usedHelpers.add('list_to_tuple');
      return `list[Annotated[tuple[${kPy}, ${vPy}], BeforeValidator(_coerce_list_to_tuple)]]`;
    }
    case 'result': {
      const okPy = semTypeToPydanticExpr(u.ok, codecForType(u.ok, state.meta, opts), state);
      const errPy = semTypeToPydanticExpr(u.err, codecForType(u.err, state.meta, opts), state);
      state.usedTypingImports.add('Generic');
      state.usedTypingImports.add('Literal');
      state.usedTypingImports.add('TypeVar');
      state.usedPydanticImports.add('BaseModel');
      state.usedPydanticImports.add('ConfigDict');
      state.usedHelpers.add('canon_result');
      return `_CanonResultOk[${okPy}] | _CanonResultErr[${errPy}]`;
    }
    case 'record':
      state.usedTypingImports.add('Any');
      return 'dict[str, Any]';
    default:
      state.usedTypingImports.add('Any');
      return 'Any';
  }
}

/** Collects referenced type keys within a `SemType` for topological alias ordering. */
export function collectTypeDeps(t: SemType, out: Set<string>, includeContainers: boolean): void {
  if (t.kind === 'refined_alias') {
    out.add(pyTypeKey(t.area, t.name));
    if (includeContainers) collectTypeDeps(t.base, out, true);
    return;
  }
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice' || u.kind === 'record' || u.kind === 'union' || u.kind === 'opaque' || u.kind === 'atom' || u.kind === 'entity') {
    if (u.area !== undefined && u.name !== undefined) out.add(pyTypeKey(u.area, u.name));
    if (!includeContainers) return;
  }
  if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'interval') collectTypeDeps(u.elem, out, includeContainers);
  else if (u.kind === 'tuple') u.elems.forEach(e => collectTypeDeps(e, out, includeContainers));
  else if (u.kind === 'map') {
    collectTypeDeps(u.key, out, includeContainers);
    collectTypeDeps(u.value, out, includeContainers);
  } else if (u.kind === 'result') {
    collectTypeDeps(u.ok, out, includeContainers);
    collectTypeDeps(u.err, out, includeContainers);
  } else if (u.kind === 'record' && includeContainers) {
    for (const ft of u.fields.values()) collectTypeDeps(ft, out, true);
  } else if (u.kind === 'union' && includeContainers) {
    for (const [vn, argTs] of u.variants) {
      const nf = u.namedVariants?.get(vn);
      if (nf !== undefined) nf.forEach(f => collectTypeDeps(f.type, out, true));
      else argTs.forEach(a => collectTypeDeps(a, out, true));
    }
  }
}

/** Topologically sorts types so alias chains emit bases before derived aliases. */
export function topoSortPydanticTypes(entries: readonly OrderedTypeEntry[]): readonly OrderedTypeEntry[] {
  const byKey = new Map(entries.map(e => [e.key, e] as const));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: OrderedTypeEntry[] = [];
  const visit = (entry: OrderedTypeEntry): void => {
    if (visited.has(entry.key) || visiting.has(entry.key)) return;
    visiting.add(entry.key);
    const deps = new Set<string>();
    if (entry.isAlias && entry.semType.kind === 'refined_alias') {
      collectTypeDeps(entry.semType.base, deps, true);
    } else if (entry.isAlias) {
      collectTypeDeps(entry.semType, deps, true);
    } else {
      const u = unwrapType(entry.semType);
      if (u.kind === 'subset') deps.add(pyTypeKey(u.parentEnum.area, u.parentEnum.name));
    }
    for (const dk of deps) {
      const target = byKey.get(dk);
      if (target !== undefined) visit(target);
    }
    visiting.delete(entry.key);
    visited.add(entry.key);
    ordered.push(entry);
  };
  for (const e of entries) visit(e);
  return ordered;
}

function toPyOptionMode(mode: CodecFieldOptionMode): PyOptionMode {
  return mode === 'null' ? 'py_opt_null' : mode === 'omit' ? 'py_opt_omit' : mode === 'undefined' ? 'py_opt_undefined' : 'py_opt_nullish';
}

function modelExtraConfig(isUntaggedExclusive: boolean, opts: CodecOptions): 'forbid' | 'ignore' | 'allow' {
  const extraMode = opts.extra_keys ?? 'reject';
  if (pyPydanticExtraForbid(isUntaggedExclusive, extraMode === 'reject')) return 'forbid';
  return extraMode === 'passthrough' ? 'allow' : 'ignore';
}

function emitModelFieldsAndValidators(
  lines: string[],
  modelName: string,
  fields: readonly { readonly name: string; readonly type: SemType; readonly defaultExpr?: NamedVariantField['defaultValue'] }[],
  opts: CodecOptions,
  state: PydanticEmitState,
  extraMode: 'forbid' | 'ignore' | 'allow',
  leadingFields: readonly { readonly pyName: string; readonly wireKey: string; readonly ann: string; readonly alias?: string }[] = [],
  depthSpec?: { readonly limit: number; readonly classes: readonly string[] },
  fieldAliasMap?: ReadonlyMap<string, string>,
): void {
  const reserved = new Set<string>(['model_config', 'model_fields', 'model_validate', 'model_dump', ...leadingFields.map(f => f.pyName)]);
  const wireKeys = fields.map(f => resolveWireFieldName(f.name, opts));
  const pyAttrs = allocateUniquePyIdents(wireKeys.map((wk, i) => (wk === fields[i]!.name ? wk : fields[i]!.name)), reserved);
  const needsPopulateByName = pyAttrs.some((a, i) => a !== wireKeys[i]) || leadingFields.some(f => f.alias !== undefined);
  const cfgParts = ['frozen=True', `extra=${pyStr(extraMode)}`];
  if (needsPopulateByName) cfgParts.push('populate_by_name=True');

  state.usedPydanticImports.add('BaseModel');
  state.usedPydanticImports.add('ConfigDict');
  lines.push(`class ${modelName}(BaseModel):`);
  lines.push(`    model_config = ConfigDict(${cfgParts.join(', ')})`);

  if (leadingFields.length === 0 && fields.length === 0) {
    lines.push('    pass');
  }
  for (const lf of leadingFields) {
    if (lf.alias !== undefined) {
      state.usedPydanticImports.add('Field');
      lines.push(`    ${lf.pyName}: ${lf.ann} = Field(alias=${pyStr(lf.alias)})`);
    } else {
      lines.push(`    ${lf.pyName}: ${lf.ann}`);
    }
  }

  const strictNoneKeys: string[] = [];
  fields.forEach((f, i) => {
    const wk = wireKeys[i]!;
    const attr = pyAttrs[i]!;
    const uf = unwrapType(f.type);
    const isUnboxedOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
    const fOpts = codecForType(f.type, state.meta, opts);
    const fMode = resolveFieldOptionMode(f.name, wk, opts);
    const pyOptMode = toPyOptionMode(fMode);
    const needsAlias = attr !== wk;
    if (isUnboxedOpt && pyPydanticRejectsExplicitNone(pyOptMode)) {
      strictNoneKeys.push(wk);
      if (needsAlias) strictNoneKeys.push(attr);
    }
    const fieldArgs: string[] = [];
    if (needsAlias) fieldArgs.push(`alias=${pyStr(wk)}`);
    if (f.defaultExpr !== undefined && opts.wire_require_defaults !== true) {
      fieldArgs.push(compilePydanticDefaultFieldArg(f.defaultExpr, f.type, fOpts, state.meta));
    } else if (isUnboxedOpt && fMode !== 'null') {
      fieldArgs.push('default=None');
    }
    const ann = fieldAliasMap?.get(f.name) ?? semTypeToPydanticExpr(f.type, fOpts, state);
    if (fieldArgs.length > 0) {
      state.usedPydanticImports.add('Field');
      lines.push(`    ${attr}: ${ann} = Field(${fieldArgs.join(', ')})`);
    } else {
      lines.push(`    ${attr}: ${ann}`);
    }
  });

  if (strictNoneKeys.length > 0) {
    const uniqueKeys = [...new Set(strictNoneKeys)];
    state.usedTypingImports.add('Any');
    state.usedPydanticImports.add('model_validator');
    state.usedPydanticImports.add('PydanticCustomError');
    lines.push(
      '    @model_validator(mode="before")',
      '    @classmethod',
      '    def _reject_explicit_none(cls, data: Any) -> Any:',
      '        if isinstance(data, dict):',
      `            for _k in (${uniqueKeys.map(pyStr).join(', ')}${uniqueKeys.length === 1 ? ',' : ''}):`,
      '                if _k in data and data[_k] is None:',
      '                    raise PydanticCustomError("option_null_forbidden", "Field {field!r} must be omitted rather than null", {"field": _k})',
      '        return data',
    );
  }
  if (depthSpec !== undefined) {
    state.usedPydanticImports.add('model_validator');
    state.usedPydanticImports.add('PydanticCustomError');
    state.usedHelpers.add('depth_check');
    const targetExpr =
      depthSpec.classes.length === 1 ? depthSpec.classes[0]! : `(${depthSpec.classes.join(', ')})`;
    lines.push(
      '    @model_validator(mode="after")',
      '    def _check_max_depth(self) -> ' + modelName + ':',
      `        if _measure_depth(self, ${targetExpr}) > ${depthSpec.limit}:`,
      `            raise PydanticCustomError("max_depth_exceeded", "Recursion depth exceeds limit ${depthSpec.limit}", {"max_depth": ${depthSpec.limit}})`,
      '        return self',
    );
  }
}

/** Emits a single Canon type entry as Pydantic v2 models / aliases / validators. */
export function emitPydanticTypeDecl(lines: string[], td: OrderedTypeEntry, pyName: string, state: PydanticEmitState): void {
  const opts = codecForTypeEntry(td.areaName, td.origName, state.meta);
  const u = unwrapType(td.semType);
  const maxDepth = state.maxDepthByKey.get(td.key);

  if (td.isAlias && td.semType.kind === 'refined_alias') {
    if (unwrapType(td.semType.base).kind === 'decimal') {
      emitPydanticDecimalAliasDecl(lines, pyName, td.origName, td.semType.base, td.semType.where, opts, state, b => semTypeToPydanticExpr(b, opts, state));
      return;
    }
    const basePy = semTypeToPydanticExpr(td.semType.base, opts, state);
    const extracted = extractPydanticWhereConstraints(td.semType.where);
    const metas: string[] = [];
    const fArgs = formatFieldConstraintArgs(extracted);
    if (fArgs.length > 0) {
      state.usedPydanticImports.add('Field');
      metas.push(`Field(${fArgs.join(', ')})`);
    }
    if (extracted.residuals.length > 0) {
      const baseU = unwrapType(td.semType.base);
      const baseEnumMap = baseU.kind === 'enum' || baseU.kind === 'subset' || baseU.kind === 'lattice' ? state.enumWireByKey.get(pyTypeKey(baseU.area, baseU.name)) : undefined;
      const mergedEnumMap = new Map<string, string>(state.globalEnumWireMap);
      if (baseEnumMap !== undefined) for (const [k, v] of baseEnumMap) mergedEnumMap.set(k, v);
      const supportedConds: string[] = [];
      let omittedCount = 0;
      for (const r of extracted.residuals) {
        const c = compilePydanticResidualExpr(r, 'v', state.usedHelpers, mergedEnumMap);
        if (c !== null) supportedConds.push(c);
        else omittedCount += 1;
      }
      if (omittedCount > 0) {
        lines.push(`# NOTE: ${omittedCount} unsupported residual where clause(s) omitted for ${td.origName}`);
      }
      if (supportedConds.length > 0) {
        const fn = `_check_${pyName.replace(/^_+/, '')}`;
        lines.push(`def ${fn}(v: ${basePy}) -> ${basePy}:`);
        lines.push(`    if not (${supportedConds.join(' and ')}):`);
        lines.push(`        raise ValueError(${pyStr(`Refinement failed for ${td.origName}`)})`);
        lines.push('    return v');
        state.usedPydanticImports.add('AfterValidator');
        metas.push(`AfterValidator(${fn})`);
      }
    }
    if (metas.length > 0) {
      state.usedTypingImports.add('Annotated');
      lines.push(`type ${pyName} = Annotated[${basePy}, ${metas.join(', ')}]`, '');
    } else {
      lines.push(`type ${pyName} = ${basePy}`, '');
    }
    return;
  }

  if (td.isAlias) {
    lines.push(`type ${pyName} = ${semTypeToPydanticExpr(td.semType, opts, state)}`, '');
    return;
  }

  if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
    const mems = wireEnumMembers(u, opts);
    const constName = `${pyName.startsWith('_') ? '_' : ''}${toScreamingSnake(pyName.replace(/^_+/, ''))}_MEMBERS`;
    state.usedTypingImports.add('Literal');
    const litType = mems.length > 0 ? `Literal[${mems.map(pyStr).join(', ')}]` : 'str';
    lines.push(`${constName}: tuple[${litType}, ...] = (${mems.map(pyStr).join(', ')}${mems.length === 1 ? ',' : ''})`);
    lines.push(`type ${pyName} = ${mems.length > 0 ? litType : 'str'}`, '');
    return;
  }

  if (u.kind === 'record') {
    const fields = [...u.fields.entries()].map(([name, type]) => ({ name, type }));
    const depthSpec = maxDepth !== undefined ? { limit: maxDepth, classes: [pyName] } : undefined;
    emitModelFieldsAndValidators(lines, pyName, fields, opts, state, modelExtraConfig(false, opts), [], depthSpec, state.recordFieldAliasByKey?.get(td.key));
    if (u.where !== undefined) emitPydanticRecordWhereValidator(lines, pyName, u.where, td.origName, state);
    lines.push('');
    return;
  }

  if (u.kind === 'union') {
    emitPydanticUnionDecl(lines, td.key, pyName, u, opts, state, maxDepth);
    lines.push('');
    return;
  }

  lines.push(`type ${pyName} = ${semTypeToPydanticExpr(u, opts, state, true)}`, '');
}

function emitPydanticUnionDecl(
  lines: string[],
  typeKey: string,
  pyName: string,
  u: Extract<SemType, { kind: 'union' }>,
  opts: CodecOptions,
  state: PydanticEmitState,
  maxDepth?: number,
): void {
  const variants = [...u.variants.entries()];
  const isUntagged = opts.union_style === 'untagged_exclusive';
  const branchTypes: string[] = [];
  const vNameMap = state.variantModelNamesByKey.get(typeKey);
  const vModelFor = (vn: string) => vNameMap?.get(vn) ?? `${pyName}_${pascalVariantSuffix(vn)}`;
  const allNamedVariantModels = variants
    .filter(([vn]) => u.namedVariants?.get(vn) !== undefined || !isUntagged)
    .map(([vn]) => vModelFor(vn));
  const unionDepthSpec =
    maxDepth !== undefined && allNamedVariantModels.length > 0 ? { limit: maxDepth, classes: allNamedVariantModels } : undefined;
  if (isUntagged) {
    const extraMode = modelExtraConfig(true, opts);
    const candidateMeta: { readonly name: string; readonly typeExpr: string; readonly isLiteral?: string | boolean }[] = [];
    for (const [vn, argTs] of variants) {
      const nf = u.namedVariants?.get(vn);
      if (nf !== undefined) {
        const vModel = vModelFor(vn);
        const vOpts = resolveVariantCodecOptions(opts, vn, nf.map(f => f.name));
        emitModelFieldsAndValidators(lines, vModel, nf.map(f => ({ name: f.name, type: f.type, defaultExpr: f.defaultValue })), vOpts, state, modelExtraConfig(true, vOpts), [], unionDepthSpec);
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
        const aType = semTypeToPydanticExpr(argTs[0]!, codecForType(argTs[0]!, state.meta, opts), state);
        branchTypes.push(aType);
        candidateMeta.push({ name: vn, typeExpr: aType });
      } else {
        const tExpr = semTypeToPydanticExpr({ kind: 'tuple', elems: argTs }, opts, state);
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
    const valFn = `_validate_${cleanName}`;
    lines.push(
      `def ${valFn}(value: Any, handler: Any, info: Any) -> Any:`,
      '    _matches: list[tuple[str, Any]] = []',
      `    for _vname, _adapter, _lit in ${adapterVar}:`,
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
    const items = candidateMeta.map(c => {
      const litVal = c.isLiteral !== undefined ? (typeof c.isLiteral === 'boolean' ? (c.isLiteral ? 'True' : 'False') : pyStr(c.isLiteral)) : 'None';
      return `(${pyStr(c.name)}, TypeAdapter(${c.typeExpr}), ${litVal})`;
    });
    state.deferredAdapters.push(`${adapterVar}: tuple[tuple[str, Any, Any], ...] = (${items.join(', ')}${items.length === 1 ? ',' : ''})`);
    return;
  }

  const tagFields = new Set<string>();
  let allStringTags = true;
  const extraMode = modelExtraConfig(false, opts);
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
    const leading = [{ pyName: tagAttr, wireKey: tagField, ann: `Literal[${tagLit}]`, ...(tagAttr !== tagField ? { alias: tagField } : {}) }];
    const vModel = vModelFor(vn);
    const nf = u.namedVariants?.get(vn);
    const mFields =
      nf !== undefined
        ? nf.map(f => ({ name: f.name, type: f.type, defaultExpr: f.defaultValue }))
        : vCfg !== undefined
          ? argTs.map((at, i) => ({ name: vCfg.fields?.[i] ?? `arg${i}`, type: at }))
          : argTs.length === 0
            ? []
            : opts.content_field !== undefined && argTs.length === 1
              ? [{ name: opts.content_field, type: argTs[0]! }]
              : [{ name: opts.content_field ?? 'args', type: { kind: 'tuple', elems: argTs } as SemType }];
    const vOpts = nf !== undefined ? resolveVariantCodecOptions(opts, vn, nf.map(f => f.name)) : opts;
    emitModelFieldsAndValidators(lines, vModel, mFields, vOpts, state, modelExtraConfig(false, vOpts), leading, unionDepthSpec);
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
