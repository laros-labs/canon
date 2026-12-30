/**
 * Rust type expression rendering and nominal declarations (`enum`, `subset`,
 * `lattice` with linear/matrix ops from `rsCompanionAndFreshnessPolicy`,
 * `: Int` enums, records with `restField`, unions, and aliases).
 */

import { codecForTypeEntry, type AppCodecMeta } from '../../../core/app-codec.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { computeStrippedEnumVariants } from '../../../core/config-codegen.ts';
import { typeKey, type OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import type { EnumOrderDescriptor } from '../../../core/ir/plan-types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import {
  rsCompanionAndFreshnessPolicy,
  rsEnumWireModePolicy,
  rsIntReprPolicy,
} from '../canon_rust.rules.canon.ts';
import {
  escapeRustIdent,
  rsBuildVariantMap,
  rsCodecStem,
  rsLookupVariantName,
  rsPascalName,
  rsSnakeName,
  rsStrLit,
  useRuntime,
  type RsCompileContext,
} from './context.ts';
import { anonRecordStructName } from './types-anon.ts';
import { findRecursiveTypes, needsBoxForEdge, typeSupportsOrd } from './types-scc.ts';
import { isCopyRsType, typeSupportsDefault } from './types-traits.ts';

export { findRecursiveTypes, isCopyRsType, needsBoxForEdge, typeSupportsDefault, typeSupportsOrd };

/** Resolves `'i64' | 'i128'` using the generated `rsIntReprPolicy` rule. */
export function resolveRsIntType(codec: CodecOptions | undefined, typeInBigintTypes = false, areaInBigintAreas = false): 'i64' | 'i128' {
  return rsIntReprPolicy(typeInBigintTypes, areaInBigintAreas, codec?.int === 'bigint') === 'rs_int_i128' ? 'i128' : 'i64';
}

/** Renders a `SemType` as a Rust Edition 2024 type expression. */
export function rsType(t: SemType, ctx: RsCompileContext, ownerKey?: string, codecOverride?: CodecOptions): string {
  const intTy = resolveRsIntType(codecOverride ?? ctx.codec);
  if (t.kind === 'refined_alias') {
    const named = ctx.rsNameByKey.get(typeKey(t.area, t.name));
    if (named) return needsBoxForEdge(ctx, ownerKey, t) ? `Box<${named}>` : named;
    return rsType(t.base, ctx, ownerKey, codecOverride);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit': return '()';
    case 'bool': return 'bool';
    case 'int': return intTy;
    case 'refined': return u.base === 'int' ? intTy : 'String';
    case 'decimal': useRuntime(ctx, 'CanonDecimal'); return 'CanonDecimal';
    case 'string': case 'atom': case 'entity': return 'String';
    case 'bytes': useRuntime(ctx, 'CanonBytes'); return 'Vec<u8>';
    case 'timestamp': useRuntime(ctx, 'CanonTimestamp'); return 'CanonTimestamp';
    case 'duration': useRuntime(ctx, 'CanonDuration'); return 'CanonDuration';
    case 'interval': useRuntime(ctx, 'CanonInterval'); return `CanonInterval<${rsType(u.elem, ctx, undefined, codecOverride)}>`;
    case 'option': return `Option<${rsType(u.elem, ctx, ownerKey, codecOverride)}>`;
    case 'list': return `Vec<${rsType(u.elem, ctx, undefined, codecOverride)}>`;
    case 'set': return `BTreeSet<${rsType(u.elem, ctx, undefined, codecOverride)}>`;
    case 'map': return `BTreeMap<${rsType(u.key, ctx, undefined, codecOverride)}, ${rsType(u.value, ctx, undefined, codecOverride)}>`;
    case 'result': return `Result<${rsType(u.ok, ctx, ownerKey, codecOverride)}, ${rsType(u.err, ctx, ownerKey, codecOverride)}>`;
    case 'tuple': {
      if (u.elems.length === 0) return '()';
      const parts = u.elems.map(el => rsType(el, ctx, ownerKey, codecOverride));
      return u.elems.length === 1 ? `(${parts[0]},)` : `(${parts.join(', ')})`;
    }
    case 'enum': case 'subset': case 'lattice':
      return ctx.rsNameByKey.get(typeKey(u.area, u.name)) ?? rsPascalName(u.name);
    case 'union': {
      const name = ctx.rsNameByKey.get(typeKey(u.area, u.name)) ?? rsPascalName(u.name);
      return needsBoxForEdge(ctx, ownerKey, u) ? `Box<${name}>` : name;
    }
    case 'record': {
      if (u.name && u.area) {
        const name = ctx.rsNameByKey.get(typeKey(u.area, u.name));
        if (name) return needsBoxForEdge(ctx, ownerKey, u) ? `Box<${name}>` : name;
      }
      return anonRecordStructName(u, ctx);
    }
    default: useRuntime(ctx, 'WireValue'); return 'WireValue';
  }
}

/** Maps a union variant or enum member name to a unique escaped Rust PascalCase identifier. */
export function rsVariantName(raw: string, used: Set<string>): string {
  const base = rsPascalName(raw);
  if (!used.has(base)) { used.add(base); return base; }
  let i = 1;
  while (used.has(`${base}_${i}`)) i++;
  const next = `${base}_${i}`;
  used.add(next);
  return next;
}

/** Computes wire string for an enum member honoring `rsEnumWireModePolicy` & `computeStrippedEnumVariants`. */
export function effectiveEnumWireStr(
  member: string,
  opts: CodecOptions,
  members?: readonly string[],
  autoStrip = false,
): string {
  const explicit = opts.enum_variants?.[member];
  const strippedMap =
    autoStrip && members !== undefined && members.length > 0 ? computeStrippedEnumVariants(members) : undefined;
  const hasAutoStrip = strippedMap !== undefined && strippedMap[member] !== undefined && strippedMap[member] !== member;
  const mode = rsEnumWireModePolicy(
    false,
    explicit !== undefined,
    typeof opts.strip_prefix === 'string' && opts.strip_prefix.length > 0,
    autoStrip,
    hasAutoStrip,
  );
  if (mode === 'rs_enum_explicit_map' && explicit !== undefined) return explicit;
  if (mode === 'rs_enum_strip_prefix' && opts.strip_prefix && member.startsWith(opts.strip_prefix)) {
    return member.slice(opts.strip_prefix.length);
  }
  if (mode === 'rs_enum_auto_strip' && strippedMap?.[member] !== undefined) {
    return strippedMap[member]!;
  }
  return member;
}

function emitLatticeOps(
  lines: string[],
  rsName: string,
  members: readonly string[],
  upper: string,
  mode: 'rs_cf_linear_lattice_ops' | 'rs_cf_matrix_lattice_ops',
  u: Extract<SemType, { readonly kind: 'lattice' }>,
): void {
  const n = members.length;
  lines.push(`impl ${rsName} {`);
  if (mode === 'rs_cf_matrix_lattice_ops' && u.leqMatrix && u.joinMatrix && u.meetMatrix) {
    lines.push(`    pub const LEQ_MATRIX: &'static [&'static [bool]] = &[${u.leqMatrix.map(row => `&[${row.join(', ')}]`).join(', ')}];`);
    lines.push(`    pub const JOIN_MATRIX: &'static [&'static [usize]] = &[${u.joinMatrix.map(row => `&[${row.join(', ')}]`).join(', ')}];`);
    lines.push(`    pub const MEET_MATRIX: &'static [&'static [usize]] = &[${u.meetMatrix.map(row => `&[${row.join(', ')}]`).join(', ')}];`);
    lines.push('    pub const fn leq(self, other: Self) -> bool { Self::LEQ_MATRIX[self.ordinal()][other.ordinal()] }');
    lines.push(`    pub const fn join(self, other: Self) -> Self { ${upper}_MEMBERS[Self::JOIN_MATRIX[self.ordinal()][other.ordinal()]] }`);
    lines.push(`    pub const fn meet(self, other: Self) -> Self { ${upper}_MEMBERS[Self::MEET_MATRIX[self.ordinal()][other.ordinal()]] }`);
  } else {
    lines.push('    pub const fn leq(self, other: Self) -> bool { self.ordinal() <= other.ordinal() }');
    lines.push(`    pub const fn join(self, other: Self) -> Self { let i = if self.ordinal() >= other.ordinal() { self.ordinal() } else { other.ordinal() }; ${upper}_MEMBERS[i] }`);
    lines.push(`    pub const fn meet(self, other: Self) -> Self { let i = if self.ordinal() <= other.ordinal() { self.ordinal() } else { other.ordinal() }; ${upper}_MEMBERS[i] }`);
  }
  if (n > 0) {
    const bot = u.bottomOrdinal ?? 0;
    const top = u.topOrdinal ?? n - 1;
    lines.push(`    pub const BOTTOM: Self = ${upper}_MEMBERS[${bot}];`);
    lines.push(`    pub const TOP: Self = ${upper}_MEMBERS[${top}];`);
  }
  lines.push('}', '');
}

/** Emits all nominal type declarations (`enum`, `subset`, `lattice`, `record`, `union`, alias). */
export function emitRustTypeDecls(
  lines: string[],
  orderedTypes: readonly OrderedTypeEntry[],
  ctx: RsCompileContext,
  enumOrders: ReadonlyMap<string, EnumOrderDescriptor>,
  meta: AppCodecMeta,
  visForEntry: (td: OrderedTypeEntry) => string,
  skipTypeKeys?: ReadonlySet<string>,
): void {
  for (const td of orderedTypes) {
    if (skipTypeKeys?.has(td.key)) continue;
    const vis = visForEntry(td);
    const rsName = ctx.rsNameByKey.get(td.key) ?? escapeRustIdent(td.tsName);
    const typeCodec = codecForTypeEntry(td.areaName, td.origName, meta);
    const u = unwrapType(td.semType);
    const autoStrip = ctx.config.enum_strip_prefix === true;

    if (td.isAlias && td.semType.kind === 'refined_alias') {
      if (rsName.includes('_')) lines.push('#[allow(non_camel_case_types)]');
      lines.push(`${vis}type ${rsName} = ${rsType(td.semType.base, ctx, td.key, typeCodec)};`, '');
      continue;
    }

    if (u.kind === 'atom') {
      if (rsName.includes('_')) lines.push('#[allow(non_camel_case_types)]');
      lines.push(`${vis}type ${rsName} = String;`);
      if (u.fields.size > 0) {
        const atomFields = [...u.fields.entries()];
        const canOrd = atomFields.every(([, ft]) => typeSupportsOrd(ft));
        const canDefault = atomFields.every(([, ft]) => typeSupportsDefault(ft, ctx));
        const derives = ['Debug', 'Clone', 'PartialEq', ...(canOrd ? ['Eq', 'PartialOrd', 'Ord', 'Hash'] : []), ...(canDefault ? ['Default'] : [])];
        lines.push(`#[derive(${derives.join(', ')})]`);
        const rowType = ctx.atomFieldTables?.get(td.key)?.rowType ?? `${rsName}Row`;
        if (rowType.includes('_')) lines.push('#[allow(non_camel_case_types)]');
        lines.push(`${vis}struct ${rowType} {`);
        for (const [fname, ftype] of atomFields) {
          lines.push(`    pub ${rsSnakeName(fname)}: ${rsType(ftype, ctx, td.key, typeCodec)},`);
        }
        lines.push('}');
      }
      lines.push('');
      continue;
    }

    if (u.kind === 'opaque') {
      useRuntime(ctx, 'WireValue');
      if (rsName.includes('_')) lines.push('#[allow(non_camel_case_types)]');
      lines.push(`${vis}type ${rsName} = WireValue;`, '');
      continue;
    }

    if (u.kind === 'entity') {
      if (ctx.stripGhost && (u as { readonly isGhost?: boolean }).isGhost === true) continue;
      if (rsName.includes('_')) lines.push('#[allow(non_camel_case_types)]');
      lines.push(`${vis}type ${rsName} = String;`);
      const visibleFields = [...u.fields.entries()].filter(([, finfo]) => !(ctx.stripGhost && finfo.isGhost));
      const canOrd = visibleFields.every(([, f]) => typeSupportsOrd(f.type));
      const canDefault = visibleFields.every(([, f]) => typeSupportsDefault(f.type, ctx));
      const derives = ['Debug', 'Clone', 'PartialEq', ...(canOrd ? ['Eq', 'PartialOrd', 'Ord', 'Hash'] : []), ...(canDefault ? ['Default'] : [])];
      lines.push(`#[derive(${derives.join(', ')})]`);
      const rowType = ctx.entityTables?.get(td.key)?.rowType ?? `${rsName}Row`;
      if (rowType.includes('_')) lines.push('#[allow(non_camel_case_types)]');
      lines.push(`${vis}struct ${rowType} {`);
      for (const [fname, finfo] of visibleFields) {
        lines.push(`    pub ${rsSnakeName(fname)}: ${rsType(finfo.type, ctx, td.key, typeCodec)},`);
      }
      lines.push('}', '');
      continue;
    }

    if (u.kind === 'subset') {
      const parentKey = typeKey(u.parentEnum.area, u.parentEnum.name);
      const parentRsName = ctx.rsNameByKey.get(parentKey) ?? rsPascalName(u.parentEnum.name);
      const parentOrderDesc = enumOrders.get(parentKey);
      const pMembers = parentOrderDesc ? [...parentOrderDesc.members] : u.parentMembers ? [...u.parentMembers] : [...u.members];
      const varMap = rsBuildVariantMap(pMembers, u.intValues);
      const subMembers = [...u.members];
      const upper = rsCodecStem(ctx, td.areaName, td.origName).toUpperCase();
      if (rsName.includes('_')) lines.push('#[allow(non_camel_case_types)]');
      lines.push(`${vis}type ${rsName} = ${parentRsName};`);
      lines.push(`${vis}const ${upper}_MEMBERS: &'static [${parentRsName}] = &[${subMembers.map(m => `${parentRsName}::${ctx.variantNameByKey?.get(parentKey)?.get(m) ?? varMap.get(m) ?? rsLookupVariantName(ctx, u.parentEnum.area, u.parentEnum.name, m)}`).join(', ')}];`, '');
      continue;
    }

    if (u.kind === 'enum' || u.kind === 'lattice') {
      const orderDesc = enumOrders.get(td.key);
      const members = orderDesc ? [...orderDesc.members] : [...u.members];
      const isIntEnum = u.kind === 'enum' && u.intValues !== undefined;
      const usedVars = new Set<string>();
      const varMap = new Map<string, string>();
      for (const m of members) varMap.set(m, rsVariantName(m, usedVars));
      const upper = rsCodecStem(ctx, td.areaName, td.origName).toUpperCase();
      const cfMode = rsCompanionAndFreshnessPolicy(u.kind === 'lattice', u.kind === 'lattice' && Boolean(u.isPartial), true, false);

      if (isIntEnum && u.kind === 'enum' && u.intValues !== undefined) {
        const sorted = [...members].sort((a, b) => (u.intValues!.get(a) ?? 0) - (u.intValues!.get(b) ?? 0));
        if (rsName.includes('_')) lines.push('#[allow(non_camel_case_types)]');
        lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]');
        lines.push(`${vis}enum ${rsName} {`, ...sorted.map(m => `    ${varMap.get(m)!},`), '}', '');
        lines.push(`${vis}const ${upper}_MEMBERS: &'static [${rsName}] = &[${sorted.map(m => `${rsName}::${varMap.get(m)!}`).join(', ')}];`);
        lines.push(`impl ${rsName} {`);
        lines.push(`    pub const fn value_of(self) -> ${ctx.intType} { match self { ${sorted.map(m => `Self::${varMap.get(m)!} => ${u.intValues!.get(m)!}${ctx.intType}`).join(', ')} } }`);
        lines.push(`    pub const fn ordinal(self) -> usize { match self { ${sorted.map((m, i) => `Self::${varMap.get(m)!} => ${i}`).join(', ')} } }`);
        lines.push(`    pub fn try_from_int(v: ${ctx.intType}) -> Option<Self> { match v { ${sorted.map(m => `${u.intValues!.get(m)!}${ctx.intType} => Some(Self::${varMap.get(m)!})`).join(', ')}, _ => None } }`);
        lines.push('}');
        lines.push(`impl PartialOrd for ${rsName} { fn partial_cmp(&self, o: &Self) -> Option<std::cmp::Ordering> { Some(self.cmp(o)) } }`);
        lines.push(`impl Ord for ${rsName} { fn cmp(&self, o: &Self) -> std::cmp::Ordering { self.value_of().cmp(&o.value_of()) } }`);
        lines.push(`impl fmt::Display for ${rsName} { fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { write!(f, "{}", self.value_of()) } }`, '');
      } else {
        if (rsName.includes('_')) lines.push('#[allow(non_camel_case_types)]');
        lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]');
        lines.push(`${vis}enum ${rsName} {`, ...members.map(m => `    ${varMap.get(m)!},`), '}', '');
        lines.push(`${vis}const ${upper}_MEMBERS: &'static [${rsName}] = &[${members.map(m => `${rsName}::${varMap.get(m)!}`).join(', ')}];`);
        lines.push(`impl ${rsName} {`);
        lines.push(`    pub const fn ordinal(self) -> usize { match self { ${members.map((m, i) => `Self::${varMap.get(m)!} => ${i}`).join(', ')} } }`);
        lines.push(`    pub const fn as_wire_str(self) -> &'static str { match self { ${members.map(m => `Self::${varMap.get(m)!} => ${rsStrLit(effectiveEnumWireStr(m, typeCodec, members, autoStrip))}`).join(', ')} } }`);
        lines.push(`    pub fn from_wire_str(s: &str) -> Option<Self> { match s { ${members.map(m => `${rsStrLit(effectiveEnumWireStr(m, typeCodec, members, autoStrip))} => Some(Self::${varMap.get(m)!})`).join(', ')}, _ => None } }`);
        lines.push('}');
        lines.push(`impl fmt::Display for ${rsName} { fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(self.as_wire_str()) } }`, '');
        if (u.kind === 'lattice' && (cfMode === 'rs_cf_linear_lattice_ops' || cfMode === 'rs_cf_matrix_lattice_ops')) {
          emitLatticeOps(lines, rsName, members, upper, cfMode, u);
        }
      }
      continue;
    }

    if (u.kind === 'record') {
      const canOrd =
        [...u.fields.values()].every(ft => typeSupportsOrd(ft)) &&
        (u.restField === undefined || typeSupportsOrd(u.restField.valueType));
      const canCopy = isCopyRsType(td.semType, ctx);
      const canDefault = typeSupportsDefault(td.semType, ctx);
      const derives = [
        'Debug',
        'Clone',
        ...(canCopy ? ['Copy'] : []),
        'PartialEq',
        ...(canOrd ? ['Eq', 'PartialOrd', 'Ord', 'Hash'] : []),
        ...(canDefault ? ['Default'] : []),
      ];
      if (rsName.includes('_')) lines.push('#[allow(non_camel_case_types)]');
      lines.push(`#[derive(${derives.join(', ')})]`);
      lines.push(`${vis}struct ${rsName} {`);
      const usedFields = new Set<string>();
      for (const [fname, ftype] of u.fields) {
        if (u.restField !== undefined && fname === u.restField.name) continue;
        const rustF = rsSnakeName(fname);
        usedFields.add(rustF);
        lines.push(`    pub ${rustF}: ${rsType(ftype, ctx, td.key, typeCodec)},`);
      }
      if (u.restField !== undefined) {
        const rawRest = rsSnakeName(u.restField.name);
        const restName = usedFields.has(rawRest) ? `${rawRest}_` : rawRest;
        lines.push(`    pub ${restName}: BTreeMap<${rsType(u.restField.keyType, ctx, undefined, typeCodec)}, ${rsType(u.restField.valueType, ctx, undefined, typeCodec)}>,`);
      }
      lines.push('}', '');
      continue;
    }

    if (u.kind === 'union') {
      const usedVars = new Set<string>();
      let canOrd = true;
      for (const args of u.variants.values()) if (args.some(a => !typeSupportsOrd(a))) canOrd = false;
      if (u.namedVariants) for (const fields of u.namedVariants.values()) if (fields.some(f => !typeSupportsOrd(f.type))) canOrd = false;
      const canCopy = isCopyRsType(td.semType, ctx);
      const derives = [
        'Debug',
        'Clone',
        ...(canCopy ? ['Copy'] : []),
        'PartialEq',
        ...(canOrd ? ['Eq', 'PartialOrd', 'Ord', 'Hash'] : []),
      ];
      if (rsName.includes('_')) lines.push('#[allow(non_camel_case_types)]');
      lines.push(`#[derive(${derives.join(', ')})]`);
      lines.push(`${vis}enum ${rsName} {`);
      for (const [vname, args] of u.variants) {
        const rv = rsVariantName(vname, usedVars);
        const named = u.namedVariants?.get(vname);
        if (named !== undefined && named.length > 0) {
          lines.push(`    ${rv} {`, ...named.map(f => `        ${rsSnakeName(f.name)}: ${rsType(f.type, ctx, td.key, typeCodec)},`), '    },');
        } else if (args.length === 0) {
          lines.push(`    ${rv},`);
        } else {
          lines.push(`    ${rv}(${args.map(a => rsType(a, ctx, td.key, typeCodec)).join(', ')}),`);
        }
      }
      lines.push('}', '');
      continue;
    }

    if (td.isAlias) {
      if (rsName.includes('_')) lines.push('#[allow(non_camel_case_types)]');
      lines.push(`${vis}type ${rsName} = ${rsType(td.semType, ctx, td.key, typeCodec)};`, '');
    }
  }
}
