/**
 * Shared Rust codegen context, Edition 2024 keyword escaping, and naming helpers.
 *
 * Edition 2024 ONLY: escapes strict/reserved keywords including `gen` (`r#gen`),
 * and rewrites unrawable identifiers (`self`, `super`, `crate`, `Self`) with
 * a trailing `_` plus deterministic collision disambiguation.
 */

import type { CodecOptions } from '../../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { typeKey } from '../../../core/ir/name-tables.ts';
import type { SemType } from '../../../core/types.ts';
import { rsIdentEscapePolicy } from '../canon_rust.rules.canon.ts';

export type RustFeature = 'app' | 'validator' | 'store' | 'oracle' | 'adapter' | 'port';
export type RustSplitPart = 'types' | 'rules' | 'transitions' | 'machine';
export type RustAppExportMode = 'auto' | 'pub_only';

export interface RustTargetConfig {
  readonly cargo_manifest?: string;
  readonly cargo_bin?: string;
  readonly edition?: '2024';
  readonly crate_name?: string;
  readonly target_dir?: string;
  readonly test_runner?: 'cargo';
}

export interface RustFamilyCodegenConfig {
  readonly features?: readonly RustFeature[];
  readonly out_dir?: string;
  readonly adapter_out_dir?: string;
  readonly runtime?: 'shared' | 'inline';
  readonly runtime_roots?: readonly string[];
  readonly areas?: Readonly<Record<string, string>>;
  readonly area_features?: Readonly<Record<string, readonly RustFeature[]>>;
  readonly auto_areas?: boolean;
  readonly auto_features?: boolean;
  readonly file_suffix?: string;
  readonly validator_file_suffix?: string;
  readonly store_file_suffix?: string;
  readonly adapter_file_suffix?: string;
  readonly oracle_file_suffix?: string;
  readonly split?: readonly RustSplitPart[];
  readonly exports?: RustAppExportMode;
  readonly wire_only?: boolean;
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly int?: 'number' | 'bigint';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly caller_roots?: readonly string[];
  readonly unused_pub?: 'off' | 'warn' | 'error';
  readonly unused_pub_ignore_areas?: readonly string[];
  readonly imports?: Readonly<Record<string, string>>;
}

export interface RustFamilyCompileOptions {
  readonly config?: RustFamilyCodegenConfig;
  readonly codegen?: Readonly<Record<string, unknown>>;
  readonly codec?: CodecOptions;
  readonly features?: readonly RustFeature[];
  readonly area_features?: Readonly<Record<string, readonly RustFeature[]>>;
  readonly out_dir?: string;
  readonly defaultOutDir?: string;
  readonly skipRuntimeShake?: boolean;
  readonly partial_files?: readonly string[];
}

/** Rust Edition 2024 strict + reserved keywords that CAN be escaped with `r#`. */
export const RUST_RAWABLE_KEYWORDS: ReadonlySet<string> = new Set([
  'as',
  'async',
  'await',
  'break',
  'const',
  'continue',
  'dyn',
  'else',
  'enum',
  'extern',
  'false',
  'fn',
  'for',
  'gen',
  'if',
  'impl',
  'in',
  'let',
  'loop',
  'match',
  'mod',
  'move',
  'mut',
  'pub',
  'ref',
  'return',
  'static',
  'struct',
  'trait',
  'true',
  'type',
  'unsafe',
  'use',
  'where',
  'while',
  // Reserved keywords in Edition 2024
  'abstract',
  'become',
  'box',
  'do',
  'final',
  'macro',
  'override',
  'priv',
  'try',
  'typeof',
  'unsized',
  'virtual',
  'yield',
]);

/** Rust keywords that CANNOT be raw identifiers (`r#self` is illegal in Rust). */
export const RUST_UNRAWABLE_KEYWORDS: ReadonlySet<string> = new Set(['self', 'super', 'crate', 'Self', 'SelfTy', '_']);

/** Combined keyword set for NameTables reservation / collision avoidance. */
export const RUST_KEYWORDS: ReadonlySet<string> = new Set([...RUST_RAWABLE_KEYWORDS, ...RUST_UNRAWABLE_KEYWORDS]);

/** Escapes a single Rust identifier per Edition 2024 rules (`gen` -> `r#gen`, `self` -> `self_`). */
export function escapeRustIdent(raw: string): string {
  const sanitized = raw.replace(/[^A-Za-z0-9_]/g, '_');
  const ident = sanitized.length === 0 ? 'item_' : /^[0-9]/.test(sanitized) ? `_${sanitized}` : sanitized;
  const cls = RUST_UNRAWABLE_KEYWORDS.has(ident)
    ? 'rs_ident_unrawable_kw'
    : RUST_RAWABLE_KEYWORDS.has(ident)
      ? 'rs_ident_edition2024_kw'
      : 'rs_ident_normal';
  const mode = rsIdentEscapePolicy(cls, 'rs_role_value_or_field', false);
  if (mode === 'rs_ident_trailing_underscore') return `${ident}_`;
  if (mode === 'rs_ident_raw_hash') return `r#${ident}`;
  return ident;
}

/** Escapes a Rust identifier and disambiguates against `used` identifiers. */
export function escapeRustIdentUnique(raw: string, used: Set<string>): string {
  let candidate = escapeRustIdent(raw);
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  const base = candidate.startsWith('r#') ? candidate.slice(2) : candidate;
  let i = 1;
  while (used.has(candidate)) {
    const next = `${base}_${i++}`;
    candidate = escapeRustIdent(next);
  }
  used.add(candidate);
  return candidate;
}

/** Converts an identifier into escaped snake_case suitable for Rust fields/functions/modules. */
export function rsSnakeName(raw: string): string {
  const stripped = raw.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (stripped.length === 0) return 'item_';
  const snake = stripped
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
  return escapeRustIdent(snake);
}

/** Converts an identifier into PascalCase suitable for Rust types/variants. */
export function rsPascalName(raw: string): string {
  const parts = raw
    .split(/[^A-Za-z0-9]+/)
    .flatMap(p => p.split('_'))
    .filter(p => p.length > 0);
  if (parts.length === 0) return 'Item';
  const joined = parts.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  return escapeRustIdent(joined);
}

/** Module stem name for a Canon area (unescaped raw stem for file paths, escaped for `mod` items). */
export function rsAreaFileStem(areaName: string): string {
  const clean = areaName.replace(/[^A-Za-z0-9_]/g, '_').toLowerCase();
  return clean.length === 0 ? 'area' : /^[0-9]/.test(clean) ? `_${clean}` : clean;
}

/** Escaped Rust module identifier for a Canon area. */
export function rsModuleName(areaName: string): string {
  return escapeRustIdent(rsAreaFileStem(areaName));
}

/** Formats a Rust string literal safely. */
export function rsStrLit(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch === 0x22) out += '\\"';
    else if (ch === 0x5c) out += '\\\\';
    else if (ch === 0x0a) out += '\\n';
    else if (ch === 0x0d) out += '\\r';
    else if (ch === 0x09) out += '\\t';
    else if (ch < 0x20 || ch === 0x7f) out += `\\u{${ch.toString(16)}}`;
    else out += value[i];
  }
  return `${out}"`;
}

/** Resolves the Rust integer representation (`i64` vs `i128`) for a given codec/config. */
export function rsIntType(codec: CodecOptions | undefined): 'i64' | 'i128' {
  return codec?.int === 'bigint' ? 'i128' : 'i64';
}

export interface RsCompileContext {
  readonly program: ProgramEnv;
  readonly area: AreaEnv;
  readonly areaName: string;
  readonly rustModName: string;
  readonly config: RustFamilyCodegenConfig;
  readonly codec: CodecOptions;
  readonly activeFeatures: ReadonlySet<RustFeature>;
  readonly runtimeModPath: string;
  readonly areaImportPaths: ReadonlyMap<string, string>;
  readonly pubOnlyActive: boolean;
  readonly hasGhostEntity: boolean;
  readonly hasGhostState: boolean;
  readonly requiresGhostWitnesses: boolean;
  readonly usedRuntimeHelpers: Set<string>;
  readonly escapedIdents: Map<string, string>;
  readonly rsNameByKey: ReadonlyMap<string, string>;
  readonly variantNameByKey?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly codecStemByKey?: ReadonlyMap<string, string>;
  readonly ruleFnByKey: ReadonlyMap<string, string>;
  readonly isReaderByKey: ReadonlyMap<string, boolean>;
  readonly recursiveTypes: ReadonlySet<string>;
  readonly recursiveEdgeKeys: ReadonlySet<string>;
  readonly vars: Map<string, string>;
  readonly varTypes: Map<string, SemType>;
  readonly tmpCounter: { value: number };
  readonly stripGhost: boolean;
  readonly stateVar?: string;
  readonly stateIsRef?: boolean;
  readonly hasNextFallback?: boolean;
  readonly createdSnapEntities?: ReadonlySet<string>;
  readonly nextSeqFields?: ReadonlySet<string>;
  readonly areaPrefix: string;
  readonly intType: 'i64' | 'i128';
  readonly usedNames: Set<string>;
  readonly anonRecords?: ReadonlyMap<
    string,
    { readonly key: string; readonly name: string; readonly fields: readonly { readonly name: string; readonly type: SemType }[] }
  >;
  readonly entityTables?: ReadonlyMap<string, { readonly field: string; readonly rowType: string }>;
  /** Fielded `atom` lookup tables stored on `<Area>State` (`atom_<name>: BTreeMap<String, <Atom>Row>`). */
  readonly atomFieldTables?: ReadonlyMap<string, { readonly field: string; readonly rowType: string }>;
  /** Optional entity-row lookup map parameter names for views projecting entity handles via child views. */
  readonly viewEntityRowTables?: ReadonlyMap<string, string>;
  readonly entityTypes?: ReadonlyMap<string, SemType>;
  /** In-scope borrowed parameters (`&str`, `&[T]`, `&[u8]`, `&T`) mapped by Rust local name. */
  readonly borrowedParams?: ReadonlyMap<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>;
  /** Per-callable parameter passing modes for emitted pure rules/queries (keyed by `callableKey`). */
  readonly ruleBorrowedParams?: ReadonlyMap<string, readonly ('val' | 'str' | 'slice' | 'bytes_slice' | 'ref')[]>;
  /** Callable keys of the active `rec rule` SCC when emitting an internal `_rec_*` helper. */
  readonly activeRecScc?: ReadonlySet<string>;
}

/** Allocates a fresh unique local temporary identifier. */
export function nextTmp(ctx: RsCompileContext, prefix = '_tmp'): string {
  return `${prefix}_${ctx.tmpCounter.value++}`;
}

/** Records that the emitted code depends on one or more `_runtime.canon.rs` helpers. */
export function useRuntime(ctx: RsCompileContext, ...names: string[]): void {
  for (const name of names) ctx.usedRuntimeHelpers.add(name);
}

/** Returns the collision-safe codec function stem (`from_wire_<stem>`, `to_wire_<stem>`, `wf_<stem>`). */
export function rsCodecStem(ctx: RsCompileContext, areaName: string, origName: string): string {
  return ctx.codecStemByKey?.get(typeKey(areaName, origName)) ?? rsSnakeName(origName).replace(/^r#/, '');
}

/** Resolves the `pub` visibility prefix for a top-level item. */
export function rsVis(ctx: RsCompileContext, isPub: boolean): string {
  if (!ctx.pubOnlyActive) return 'pub ';
  return isPub ? 'pub ' : 'pub(crate) ';
}

/** Builds a collision-free member/variant -> Rust identifier map preserving declaration (or int-enum) order. */
export function rsBuildVariantMap(members: readonly string[], intValues?: ReadonlyMap<string, number>): ReadonlyMap<string, string> {
  const ordered = intValues !== undefined ? [...members].sort((a, b) => (intValues.get(a) ?? 0) - (intValues.get(b) ?? 0)) : [...members];
  const used = new Set<string>();
  const map = new Map<string, string>();
  for (const m of ordered) {
    const base = rsPascalName(m);
    if (!used.has(base)) {
      used.add(base);
      map.set(m, base);
      continue;
    }
    let i = 1;
    while (used.has(`${base}_${i}`)) i++;
    const next = `${base}_${i}`;
    used.add(next);
    map.set(m, next);
  }
  return map;
}

/** Looks up the disambiguated Rust variant/member name for an enum, subset, lattice, or union. */
export function rsLookupVariantName(ctx: RsCompileContext, areaName: string, typeName: string, memberOrVariant: string): string {
  return ctx.variantNameByKey?.get(typeKey(areaName, typeName))?.get(memberOrVariant) ?? rsPascalName(memberOrVariant);
}
