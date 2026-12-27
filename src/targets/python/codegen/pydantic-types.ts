import { codecForType, codecForTypeEntry, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveFieldOptionMode, resolveWireFieldName, type CodecFieldOptionMode, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import type { WireOptionMode } from '../../../core/canon_core.types.canon.ts';
import { pyPydanticExtraForbid, pyPydanticRejectsExplicitNone } from '../canon_python.rules.canon.ts';
import { allocateUniquePyIdents, pyFieldIdent, pyTypeKey } from './context.ts';
import { compilePyClosedDefault } from './default-value.ts';
import {
  compilePydanticResidualExpr,
  extractPydanticWhereConstraints,
  formatFieldConstraintArgs,
  pyStr,
  toScreamingSnake,
} from './pydantic-refinements.ts';
import { semTypeToPydanticExpr } from './pydantic-type-expr.ts';
import { emitPydanticUnionDecl, pascalVariantSuffix } from './pydantic-union.ts';
import { emitPydanticDecimalAliasDecl, emitPydanticRecordWhereValidator } from './pydantic-v09.ts';

export { pascalVariantSuffix, semTypeToPydanticExpr };

export interface PydanticEmitState {
  readonly meta: AppCodecMeta;
  readonly nameByKey: ReadonlyMap<string, string>;
  readonly wireUuid: 'str' | 'native';
  readonly usedHelpers: Set<string>;
  readonly usedPydanticImports: Set<string>;
  readonly usedTypingImports: Set<string>;
  readonly usedStdlibImports: Set<string>;
  readonly enumWireByKey: ReadonlyMap<string, ReadonlyMap<string, string | number>>;
  readonly globalEnumWireMap: ReadonlyMap<string, string | number>;
  readonly variantModelNamesByKey: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly deferredAdapters: string[];
  readonly maxDepthByKey: ReadonlyMap<string, number>;
  readonly recordFieldAliasByKey?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly recordFieldAttrByKey?: Map<string, ReadonlyMap<string, string>>;
  readonly recordRestFieldByKey?: Map<string, string>;
  readonly externalOwnedKeys?: ReadonlySet<string>;
  readonly externalKeyByLocalName?: ReadonlyMap<string, string>;
  readonly usedExternalKeys?: Set<string>;
}

/** Collects referenced type keys within a `SemType` for topological alias ordering. */
export function collectTypeDeps(t: SemType, out: Set<string>, includeContainers: boolean, visited: Set<SemType> = new Set()): void {
  if (visited.has(t)) return;
  visited.add(t);
  if (t.kind === 'refined_alias') {
    out.add(pyTypeKey(t.area, t.name));
    if (includeContainers) collectTypeDeps(t.base, out, true, visited);
    return;
  }
  const u = unwrapType(t);
  if (u !== t) {
    if (visited.has(u)) return;
    visited.add(u);
  }
  if (
    u.kind === 'enum' ||
    u.kind === 'subset' ||
    u.kind === 'lattice' ||
    u.kind === 'record' ||
    u.kind === 'union' ||
    u.kind === 'opaque' ||
    u.kind === 'atom' ||
    u.kind === 'entity'
  ) {
    if (u.area !== undefined && u.name !== undefined) out.add(pyTypeKey(u.area, u.name));
    if (!includeContainers) return;
  }
  if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'interval')
    collectTypeDeps(u.elem, out, includeContainers, visited);
  else if (u.kind === 'tuple') u.elems.forEach(e => collectTypeDeps(e, out, includeContainers, visited));
  else if (u.kind === 'map') {
    collectTypeDeps(u.key, out, includeContainers, visited);
    collectTypeDeps(u.value, out, includeContainers, visited);
  } else if (u.kind === 'result') {
    collectTypeDeps(u.ok, out, includeContainers, visited);
    collectTypeDeps(u.err, out, includeContainers, visited);
  } else if (u.kind === 'record' && includeContainers) {
    for (const ft of u.fields.values()) collectTypeDeps(ft, out, true, visited);
    if (u.restField !== undefined) {
      collectTypeDeps(u.restField.keyType, out, true, visited);
      collectTypeDeps(u.restField.valueType, out, true, visited);
    }
  } else if (u.kind === 'union' && includeContainers) {
    for (const [vn, argTs] of u.variants) {
      const nf = u.namedVariants?.get(vn);
      if (nf !== undefined) nf.forEach(f => collectTypeDeps(f.type, out, true, visited));
      else argTs.forEach(a => collectTypeDeps(a, out, true, visited));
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

function toPyOptionMode(mode: CodecFieldOptionMode): WireOptionMode {
  return mode === 'null' ? 'opt_null' : mode === 'omit' ? 'opt_omit' : mode === 'undefined' ? 'opt_undefined' : 'opt_nullish';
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
): ReadonlyMap<string, string> {
  const reserved = new Set<string>(['model_config', 'model_fields', 'model_validate', 'model_dump', ...leadingFields.map(f => f.pyName)]);
  const wireKeys = fields.map(f => resolveWireFieldName(f.name, opts));
  const pyAttrs = allocateUniquePyIdents(
    wireKeys.map((wk, i) => (wk === fields[i]!.name ? wk : fields[i]!.name)),
    reserved,
  );
  const fieldAttrMap = new Map<string, string>();
  fields.forEach((f, i) => fieldAttrMap.set(f.name, pyAttrs[i]!));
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
      fieldArgs.push(compilePyClosedDefault(f.defaultExpr, f.type, fOpts, state.meta, 'field_arg', `${modelName}.${f.name}`));
    } else if (isUnboxedOpt && fMode !== 'null') {
      fieldArgs.push('default=None');
    }
    const fieldAlias = fieldAliasMap?.get(f.name);
    if (fieldAlias !== undefined) {
      const extKey = state.externalKeyByLocalName?.get(fieldAlias);
      if (extKey !== undefined) state.usedExternalKeys?.add(extKey);
    }
    const ann = fieldAlias ?? semTypeToPydanticExpr(f.type, fOpts, state);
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
    const targetExpr = depthSpec.classes.length === 1 ? depthSpec.classes[0]! : `(${depthSpec.classes.join(', ')})`;
    lines.push(
      '    @model_validator(mode="after")',
      '    def _check_max_depth(self) -> ' + modelName + ':',
      `        if _measure_depth(self, ${targetExpr}) > ${depthSpec.limit}:`,
      `            raise PydanticCustomError("max_depth_exceeded", "Recursion depth exceeds limit ${depthSpec.limit}", {"max_depth": ${depthSpec.limit}})`,
      '        return self',
    );
  }
  return fieldAttrMap;
}

/** Emits a single Canon type entry as Pydantic v2 models / aliases / validators. */
export function emitPydanticTypeDecl(lines: string[], td: OrderedTypeEntry, pyName: string, state: PydanticEmitState): void {
  const opts = codecForTypeEntry(td.areaName, td.origName, state.meta);
  const u = unwrapType(td.semType);
  const maxDepth = state.maxDepthByKey.get(td.key);

  if (td.isAlias && td.semType.kind === 'refined_alias') {
    if (unwrapType(td.semType.base).kind === 'decimal') {
      emitPydanticDecimalAliasDecl(lines, pyName, td.origName, td.semType.base, td.semType.where, opts, state, b =>
        semTypeToPydanticExpr(b, opts, state),
      );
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
      const baseEnumMap =
        baseU.kind === 'enum' || baseU.kind === 'subset' || baseU.kind === 'lattice'
          ? state.enumWireByKey.get(pyTypeKey(baseU.area, baseU.name))
          : undefined;
      const mergedEnumMap = new Map<string, string | number>(state.globalEnumWireMap);
      if (baseEnumMap !== undefined) for (const [k, v] of baseEnumMap) mergedEnumMap.set(k, v);
      const residualCtx =
        baseU.kind === 'record' && baseU.name === undefined
          ? { selfDictFields: new Map([...baseU.fields.keys()].map(fn => [fn, resolveWireFieldName(fn, opts)] as const)) }
          : baseU.kind === 'record' && baseU.area !== undefined && baseU.name !== undefined
            ? {
                selfFieldAttrMap: state.recordFieldAttrByKey?.get(pyTypeKey(baseU.area, baseU.name)),
                selfRestFieldName: state.recordRestFieldByKey?.get(pyTypeKey(baseU.area, baseU.name)),
              }
            : undefined;
      const supportedConds: string[] = [];
      let omittedCount = 0;
      for (const r of extracted.residuals) {
        const c = compilePydanticResidualExpr(r, 'v', state.usedHelpers, mergedEnumMap, residualCtx);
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

  if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.intValues !== undefined) {
    const intMems = u.members.map(m => u.intValues!.get(m)!);
    const constName = `${pyName.startsWith('_') ? '_' : ''}${toScreamingSnake(pyName.replace(/^_+/, ''))}_MEMBERS`;
    const tupLit = `(${intMems.join(', ')}${intMems.length === 1 ? ',' : ''})`;
    lines.push(`${constName}: tuple[int, ...] = ${tupLit}`);
    if (u.kind === 'enum') {
      state.usedStdlibImports.add('enum');
      state.usedTypingImports.add('Any');
      lines.push(`class ${pyName}(enum.IntEnum):`);
      if (u.members.length === 0) lines.push('    pass');
      else for (const m of u.members) lines.push(`    ${pyFieldIdent(m)} = ${u.intValues.get(m)!}`);
      lines.push(
        '    @classmethod',
        '    def __get_pydantic_core_schema__(cls, _src: Any, _handler: Any) -> Any:',
        '        from pydantic_core import core_schema as _cs',
        '        return _cs.no_info_before_validator_function(',
        '            lambda _v: _v if (not isinstance(_v, bool) and isinstance(_v, int)) else (_ for _ in ()).throw(ValueError(f"Expected {cls.__name__} integer member")),',
        '            _handler(cls),',
        '        )',
        '',
      );
    } else {
      state.usedTypingImports.add('Annotated');
      state.usedTypingImports.add('Literal');
      state.usedPydanticImports.add('BeforeValidator');
      lines.push(
        `type ${pyName} = Annotated[Literal[${intMems.join(', ')}], BeforeValidator(lambda _v: _v if (not isinstance(_v, bool) and isinstance(_v, int) and _v in ${tupLit}) else (_ for _ in ()).throw(ValueError("Expected numeric enum member")))]`,
        '',
      );
    }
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
    const rest = u.restField;
    const fields = [...u.fields.entries()]
      .filter(([name]) => rest === undefined || name !== rest.name)
      .map(([name, type]) => ({ name, type }));
    const depthSpec = maxDepth !== undefined ? { limit: maxDepth, classes: [pyName] } : undefined;
    const extraMode = rest !== undefined ? 'allow' : modelExtraConfig(false, opts);
    const fieldAttrMap = emitModelFieldsAndValidators(
      lines,
      pyName,
      fields,
      opts,
      state,
      extraMode,
      [],
      depthSpec,
      state.recordFieldAliasByKey?.get(td.key),
    );
    state.recordFieldAttrByKey?.set(td.key, fieldAttrMap);
    if (rest !== undefined) state.recordRestFieldByKey?.set(td.key, rest.name);
    if (rest !== undefined) {
      const kPy = semTypeToPydanticExpr(rest.keyType, codecForType(rest.keyType, state.meta, opts), state);
      const vPy = semTypeToPydanticExpr(rest.valueType, codecForType(rest.valueType, state.meta, opts), state);
      state.usedPydanticImports.add('model_validator');
      state.usedPydanticImports.add('TypeAdapter');
      const boundChecks: string[] = [];
      if (rest.lenBounds !== undefined && rest.lenBounds.min > 0) {
        boundChecks.push(
          `        if len(_extra) < ${rest.lenBounds.min}: raise ValueError(f"Expected at least ${rest.lenBounds.min} extra field(s), got {len(_extra)}")`,
        );
      }
      if (rest.lenBounds !== undefined && rest.lenBounds.max < Number.MAX_SAFE_INTEGER) {
        boundChecks.push(
          `        if len(_extra) > ${rest.lenBounds.max}: raise ValueError(f"Expected at most ${rest.lenBounds.max} extra field(s), got {len(_extra)}")`,
        );
      }
      lines.push(
        '    @model_validator(mode="after")',
        `    def _check_rest_fields(self) -> ${pyName}:`,
        '        _extra = self.model_extra or {}',
        ...boundChecks,
        '        if _extra:',
        `            _kad = TypeAdapter(${kPy})`,
        `            _vad = TypeAdapter(${vPy})`,
        '            for _ek, _ev in _extra.items():',
        '                try:',
        '                    _kad.validate_python(_ek)',
        '                    _vad.validate_python(_ev)',
        '                except Exception as _re_err:',
        '                    raise ValueError(f"Invalid extra field {_ek!r}: {_re_err}") from _re_err',
        '        return self',
      );
    }
    if (u.where !== undefined) {
      emitPydanticRecordWhereValidator(lines, pyName, u.where, td.origName, state, {
        selfFieldAttrMap: fieldAttrMap,
        ...(rest !== undefined ? { selfRestFieldName: rest.name } : {}),
      });
    }
    lines.push('');
    return;
  }

  if (u.kind === 'union') {
    emitPydanticUnionDecl(
      lines,
      td.key,
      pyName,
      u,
      opts,
      state,
      { modelExtraConfig, semTypeToPydanticExpr, emitModelFieldsAndValidators },
      maxDepth,
    );
    lines.push('');
    return;
  }

  lines.push(`type ${pyName} = ${semTypeToPydanticExpr(u, opts, state, true)}`, '');
}
