/**
 * Pydantic v2 type expression renderer (split from `pydantic-types.ts` to stay ≤ 400L).
 */

import { codecForType, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { mapKeyModeSpec } from '../../../core/ir/wire-plan/defaults.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { allocateUniquePyIdents, pyTypeKey } from './context.ts';
import { formatFieldConstraintArgs, pyStr, STRING_FORMAT_PATTERNS } from './pydantic-refinements.ts';
import type { PydanticEmitState } from './pydantic-types.ts';
import { emitPydanticDecimalType, emitPydanticDurationType, emitPydanticIntervalType, emitPydanticTimestampType } from './pydantic-v09.ts';

function typeRefName(t: SemType, state: PydanticEmitState): string | undefined {
  if ('area' in t && typeof t.area === 'string' && 'name' in t && typeof t.name === 'string') {
    const key = pyTypeKey(t.area, t.name);
    const resolved = state.nameByKey.get(key);
    if (resolved !== undefined && state.externalOwnedKeys?.has(key)) {
      state.usedExternalKeys?.add(key);
    }
    return resolved;
  }
  return undefined;
}

function pydanticMapKeyMode(t: SemType, meta: AppCodecMeta, opts: CodecOptions, seen: Set<SemType> = new Set()): unknown {
  if (seen.has(t)) return 'default';
  seen.add(t);
  const u = unwrapType(t);
  if (u.kind === 'record') {
    const rOpts = codecForType(u, meta, opts);
    const names = [...u.fields.keys()].filter(fn => u.restField === undefined || fn !== u.restField.name);
    const attrs = allocateUniquePyIdents(names, new Set(['model_config', 'model_fields', 'model_validate', 'model_dump']));
    const fields: Record<string, unknown> = {};
    names.forEach((fn, i) => {
      const ft = u.fields.get(fn)!;
      const m = pydanticMapKeyMode(ft, meta, codecForType(ft, meta, rOpts), seen);
      if (m !== 'default') fields[attrs[i]!] = m;
    });
    return Object.keys(fields).length > 0 ? { fields } : 'default';
  }
  if (u.kind === 'tuple') {
    const elems = u.elems.map(el => pydanticMapKeyMode(el, meta, codecForType(el, meta, opts), seen));
    return elems.some(m => m !== 'default') ? { tuple: elems } : 'default';
  }
  if (u.kind === 'list' || u.kind === 'set') {
    const inner = pydanticMapKeyMode(u.elem, meta, codecForType(u.elem, meta, opts), seen);
    return inner !== 'default' ? { list: inner } : 'default';
  }
  return mapKeyModeSpec(t, meta, opts);
}

/** Converts a Canon `SemType` into a Pydantic v2 / Python 3.12+ type annotation string. */
export function semTypeToPydanticExpr(t: SemType, opts: CodecOptions, state: PydanticEmitState, skipNamedSelf = false): string {
  if (!skipNamedSelf && t.kind === 'refined_alias') {
    const named = typeRefName(t, state);
    if (named !== undefined) return named;
  }
  const u = unwrapType(t);
  if (
    !skipNamedSelf &&
    (u.kind === 'enum' ||
      u.kind === 'lattice' ||
      u.kind === 'subset' ||
      u.kind === 'record' ||
      u.kind === 'union' ||
      u.kind === 'opaque' ||
      u.kind === 'atom' ||
      u.kind === 'entity')
  ) {
    const named = typeRefName(u, state);
    if ((u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') && u.intValues !== undefined) {
      const intMems = u.members.map(m => u.intValues!.get(m)!);
      const tupLit = `(${intMems.join(', ')}${intMems.length === 1 ? ',' : ''})`;
      state.usedTypingImports.add('Annotated');
      state.usedPydanticImports.add('BeforeValidator');
      const basePy = named ?? `Literal[${intMems.join(', ')}]`;
      const retExpr = named !== undefined && u.kind === 'enum' ? `${named}(_v)` : '_v';
      return `Annotated[${basePy}, BeforeValidator(lambda _v: ${retExpr} if (not isinstance(_v, bool) and isinstance(_v, int) and _v in ${tupLit}) else (_ for _ in ()).throw(ValueError("Expected numeric enum member")))]`;
    }
    if (named !== undefined) return named;
  }
  switch (u.kind) {
    case 'unit':
      return 'None';
    case 'bool':
      return 'bool';
    case 'int':
      state.usedPydanticImports.add('StrictInt');
      return 'StrictInt';
    case 'duration':
      return emitPydanticDurationType(opts, state);
    case 'timestamp':
      return emitPydanticTimestampType(opts, state);
    case 'decimal':
      return emitPydanticDecimalType(u.precision, u.scale, opts, state);
    case 'interval':
      return emitPydanticIntervalType(semTypeToPydanticExpr(u.elem, codecForType(u.elem, state.meta, opts), state), state, u.elem, opts);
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
        state.usedPydanticImports.add('StrictInt');
        if (cArgs.length === 0) return 'StrictInt';
        state.usedTypingImports.add('Annotated');
        state.usedPydanticImports.add('Field');
        return `Annotated[StrictInt, Field(${cArgs.join(', ')})]`;
      }
      if (u.format === 'uuid' && state.wireUuid === 'native') {
        state.usedStdlibImports.add('uuid');
        state.usedTypingImports.add('Annotated');
        state.usedPydanticImports.add('BeforeValidator');
        state.usedHelpers.add('uuid_str');
        return 'Annotated[UUID, BeforeValidator(_coerce_uuid_str)]';
      }
      const basePattern =
        u.format !== undefined && u.format !== 'iana_timezone'
          ? STRING_FORMAT_PATTERNS[u.format]
          : u.alphabet === 'digits'
            ? '^[0-9]*$'
            : u.alphabet === 'hex'
              ? '^[0-9a-fA-F]*$'
              : u.alphabet === 'ascii_printable'
                ? '^[\\x20-\\x7e]*$'
                : undefined;
      const cArgs = formatFieldConstraintArgs({
        min_length: u.min > 0 ? u.min : undefined,
        max_length: u.max < Number.MAX_SAFE_INTEGER ? u.max : undefined,
        pattern: basePattern ?? u.pattern,
      });
      const metas = cArgs.length > 0 ? [`Field(${cArgs.join(', ')})`] : [];
      if (cArgs.length > 0) state.usedPydanticImports.add('Field');
      if (u.pattern !== undefined && basePattern !== undefined) {
        state.usedPydanticImports.add('AfterValidator');
        metas.push(
          `AfterValidator(lambda _v: _v if __import__("re").search(${pyStr(u.pattern)}, _v) is not None else (_ for _ in ()).throw(ValueError(${pyStr(`String failed pattern constraint ${u.pattern}`)})))`,
        );
      }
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
      if (u.intValues !== undefined) {
        const intMems = u.members.map(m => u.intValues!.get(m)!);
        const tupLit = `(${intMems.join(', ')}${intMems.length === 1 ? ',' : ''})`;
        state.usedTypingImports.add('Annotated');
        state.usedTypingImports.add('Literal');
        state.usedPydanticImports.add('BeforeValidator');
        return `Annotated[Literal[${intMems.join(', ')}], BeforeValidator(lambda _v: _v if (not isinstance(_v, bool) and isinstance(_v, int) and _v in ${tupLit}) else (_ for _ in ()).throw(ValueError("Expected numeric enum member")))]`;
      }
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
      const seen = new Set<SemType>();
      const stack: SemType[] = [u.elem];
      let unhashable = false;
      while (stack.length > 0 && !unhashable) {
        const st = stack.pop()!;
        if (seen.has(st)) continue;
        seen.add(st);
        const su = unwrapType(st);
        if (
          su.kind === 'list' ||
          su.kind === 'set' ||
          su.kind === 'map' ||
          su.kind === 'record' ||
          su.kind === 'union' ||
          su.kind === 'result'
        ) {
          unhashable = true;
        } else if (su.kind === 'tuple') {
          stack.push(...su.elems);
        } else if (su.kind === 'option') {
          stack.push(su.elem);
        }
      }
      if (unhashable) {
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
      const kOpts = codecForType(u.key, state.meta, opts);
      const kPy = semTypeToPydanticExpr(u.key, kOpts, state);
      const vPy = semTypeToPydanticExpr(u.value, codecForType(u.value, state.meta, opts), state);
      const keyMode = pydanticMapKeyMode(u.key, state.meta, kOpts);
      const modeJson = JSON.stringify(keyMode);
      const needsTs = modeJson.includes('"timestamp"');
      const needsDec = modeJson.includes('"decimal"');
      state.usedTypingImports.add('Annotated');
      state.usedPydanticImports.add('BeforeValidator');
      state.usedPydanticImports.add('AfterValidator');
      state.usedHelpers.add('list_to_tuple');
      state.usedHelpers.add('unique_map_keys');
      if (needsTs) {
        state.usedStdlibImports.add('datetime_utc');
        state.usedHelpers.add('iso_datetime');
      }
      if (needsDec) state.usedStdlibImports.add('decimal');
      const dupCheck =
        keyMode === 'default'
          ? 'AfterValidator(_check_unique_map_keys)'
          : `AfterValidator(lambda _es: _check_unique_map_keys(_es, ${modeJson}))`;
      const lenArgs = formatFieldConstraintArgs({
        min_length: u.lenBounds !== undefined && u.lenBounds.min > 0 ? u.lenBounds.min : undefined,
        max_length: u.lenBounds !== undefined && u.lenBounds.max < Number.MAX_SAFE_INTEGER ? u.lenBounds.max : undefined,
      });
      const metas: string[] = [];
      if (lenArgs.length > 0) {
        state.usedPydanticImports.add('Field');
        metas.push(`Field(${lenArgs.join(', ')})`);
      }
      metas.push(dupCheck);
      return `Annotated[list[Annotated[tuple[${kPy}, ${vPy}], BeforeValidator(_coerce_list_to_tuple)]], ${metas.join(', ')}]`;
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
