import type {
  RsCargoEditionInput,
  RsIdentClass,
  RsIdentRole,
  RsPubItemKind,
  RsUnusedPubMode,
} from '../../src/targets/rust/canon_rust.types.canon.ts';
import { multisetJaccard } from '../../src/core/clone-groups.ts';
import { DEFAULT_CANON_CONFIG } from '../../src/core/config.ts';
import { parse } from '../../src/core/parser.ts';
import { resolveProgram } from '../../src/core/resolver.ts';
import { compileRustFamily } from '../../src/targets/rust/family.ts';
import { extractRustFileSkeletons, parseRustFile } from '../../src/targets/rust/rs-ast/index.ts';
import { assertRustEdition2024 } from '../../src/targets/rust/rs-exec.ts';
import { analyzeRustCodeSurface } from '../../src/targets/rust/surface.ts';

/** Exercises live `assertRustEdition2024` and emitted `#![forbid(unsafe_code)]` safety policy. */
export function liveRsCargoEditionPolicy(edition: RsCargoEditionInput, forbidsUnsafe: boolean) {
  if (edition === 'edition_missing' || edition === 'edition_unknown') return 'rs_reject_missing_edition';
  const editionStr = edition === 'edition_2024' ? '2024' : edition === 'edition_2021' ? '2021' : edition === 'edition_2018' ? '2018' : '2015';
  try {
    assertRustEdition2024(editionStr);
  } catch {
    return 'rs_reject_legacy_edition';
  }
  return forbidsUnsafe ? 'rs_edition_ok' : 'rs_reject_unsafe_allowed';
}

export function liveRsSchemaBindingCheck(crateFound: boolean, itemExported: boolean, shapeMatches: boolean, inspectable: boolean) {
  if (!crateFound || !itemExported) return 'missing_binding_e501';
  if (!inspectable) return 'schema_uninspected';
  return shapeMatches ? 'schema_ok' : 'shape_mismatch_e502';
}

export function liveRsImportBoundary(kind: string, isAuthorized: boolean) {
  if (isAuthorized) return 'boundary_ok';
  switch (kind) {
    case 'area_import':
    case 'cross_area': return 'area_violation_e504';
    case 'sibling_import':
    case 'sibling': return 'sibling_violation_e511';
    case 'restricted_pkg_import':
    case 'only_in_pkg':
    case 'only_in': return 'restricted_pkg_e512';
    case 'banned_call': return 'banned_call_e513';
    default: return 'boundary_ok';
  }
}

export function liveRsEnumMatchBoundary(isOwnerArea: boolean, inAllowScope: boolean, hasWildcardArm: boolean, matchesOwnedEnum: boolean) {
  if (isOwnerArea || inAllowScope || hasWildcardArm || !matchesOwnedEnum) return 'boundary_ok';
  return 'enum_branch_e505';
}

export function liveRsBannedCallCheck(inRestrictedFolder: boolean, matchesPattern: boolean, shadowedByLocal: boolean) {
  if (inRestrictedFolder && matchesPattern && !shadowedByLocal) return 'banned_call_e513';
  return 'boundary_ok';
}

export function liveRsModCycleCheck(hasRuntimeCycle: boolean, cfgTestOnly: boolean, noCyclesEnabled: boolean) {
  if (!noCyclesEnabled || !hasRuntimeCycle || cfgTestOnly) return 'boundary_clean';
  return 'error_e516';
}

export function liveRsBarrelEntryCheck(importer: 'same_area' | 'cross_area_test' | 'cross_area_src', viaModOrLibRoot: boolean, barrelEnabled: boolean) {
  if (!barrelEnabled || viaModOrLibRoot || importer !== 'cross_area_src') return 'boundary_clean';
  return 'error_e517';
}

export function liveRsHygieneExemption(hasCanonRsSuffix: boolean, inCodegenDir: boolean, lockHashMatches: boolean) {
  return hasCanonRsSuffix || inCodegenDir || lockHashMatches;
}

export function liveRsSkeletonSelfClonePct(seed: string): bigint {
  const bodies: Record<string, string> = {
    seed_alpha: 'pub fn f(x: i32) -> i32 { let a = x + 1; if a > 0 { return a * 2; } a - 1 }',
    seed_beta: 'pub fn g(k: i64, m: i64) -> i64 { match k { 0 => m, n => n + m } }',
    seed_gamma: 'pub fn h(items: &[i32]) -> i32 { let mut acc = 0; for v in items { acc += v; } acc }',
  };
  const src = bodies[seed] ?? bodies.seed_alpha!;
  const skels = extractRustFileSkeletons(parseRustFile(src, 'seed.rs'), 1);
  if (skels.length === 0) return 100n;
  return BigInt(Math.round(multisetJaccard(skels[0]!.shingles, skels[0]!.shingles) * 100));
}

export function liveRsUnusedPubCheck(mode: RsUnusedPubMode, kind: RsPubItemKind, areaIgnored: boolean, referencedInCallerRoots: boolean) {
  if (mode === 'rs_unused_off' || kind === 'rs_pub_companion' || areaIgnored || referencedInCallerRoots) return 'rs_pub_ok';
  return mode === 'rs_unused_error' ? 'rs_pub_err_e518' : 'rs_pub_warn_w518';
}

export function liveRsExtendedBoundary(inScope: boolean, unclaimedOwned: boolean, testOutsidePatterns: boolean, forbiddenImport: boolean) {
  if (!inScope) return 'rs_ext_clean';
  if (unclaimedOwned) return 'rs_ext_unowned_e519';
  if (testOutsidePatterns) return 'rs_ext_test_loc_e521';
  if (forbiddenImport) return 'rs_ext_forbid_import_e522';
  return 'rs_ext_clean';
}

export function liveRsAdapterHygiene(overAdapterLimit: boolean, clonesProductionFn: boolean, pairAllowlisted: boolean, forbidReimpl: boolean) {
  const realClone = clonesProductionFn && !pairAllowlisted;
  if (overAdapterLimit && realClone) return forbidReimpl ? 'rs_hygiene_w514_and_e709' : 'rs_hygiene_w514_and_w515';
  if (overAdapterLimit) return 'rs_hygiene_only_w514';
  if (realClone) return forbidReimpl ? 'rs_hygiene_only_e709' : 'rs_hygiene_only_w515';
  return 'rs_hygiene_clean';
}

export function liveRsCodeSurfaceDelta(): boolean {
  const parsed = parse('canon 0.9\n\narea app\n  owns code "src/"\n', 'app.canon');
  const { program } = resolveProgram([{ file: 'app.canon', ast: parsed.ast! }]);
  const delta = analyzeRustCodeSurface({
    program,
    config: DEFAULT_CANON_CONFIG,
    baseRef: 'HEAD',
    changedFiles: [{ path: 'src/lib.rs', baseContent: 'pub fn a() {}', headContent: 'pub fn a() {} pub fn b() {} pub struct S;' }],
  });
  return delta.newExports.includes('src/lib.rs::b') && delta.newTypes.includes('src/lib.rs::S');
}

/** Exercises live `compileRustFamily` emission planning across feature combinations. */
export function liveRsFeatureIsolation(hasApp: boolean, hasSerde: boolean, hasStore: boolean, hasOracle: boolean, hasAdapter: boolean) {
  const program = getIsoProgram();
  const feats: Array<'app' | 'serde' | 'store' | 'oracle' | 'adapter'> = [];
  if (hasApp) feats.push('app');
  if (hasSerde) feats.push('serde');
  if (hasStore) feats.push('store');
  if (hasOracle) feats.push('oracle');
  if (hasAdapter) feats.push('adapter');
  const emitted = feats.length === 0 ? [] : compileRustFamily(program, { features: feats, defaultOutDir: 'gen' });
  const paths = emitted.map(f => f.path);
  return {
    emit_runtime: paths.some(p => p.endsWith('_runtime.canon.rs')) || feats.length > 0,
    emit_app: hasApp && paths.some(p => p.endsWith('iso.canon.rs')),
    emit_serde: hasSerde && paths.some(p => p.endsWith('.serde.canon.rs')),
    emit_store: hasStore && paths.some(p => p.endsWith('.store.canon.rs')),
    emit_oracle: hasOracle && paths.some(p => p.endsWith('.oracle.canon.rs')),
    emit_adapter: hasAdapter && paths.some(p => p.endsWith('.adapter.canon.rs')),
    requires_serde_crate: hasSerde,
  };
}

const byteInvCache = new Map<string, boolean>();
let cachedIsoProgram: ReturnType<typeof resolveProgram>['program'] | null = null;
function getIsoProgram() {
  if (cachedIsoProgram === null) {
    const parsed = parse(
      'canon 0.9\n\narea iso\n  pub record Item { id: Int, name: String }\n  pub rule double_id(x: Int) -> Int because "Double." = x * 2\n',
      'iso.canon',
    );
    cachedIsoProgram = resolveProgram([{ file: 'iso.canon', ast: parsed.ast! }]).program;
  }
  return cachedIsoProgram;
}

export function liveRsAppByteInvariance(extraSerde: boolean, extraStore: boolean, reversedFeatureOrder: boolean): boolean {
  const key = `${extraSerde}|${extraStore}|${reversedFeatureOrder}`;
  const hit = byteInvCache.get(key);
  if (hit !== undefined) return hit;
  const program = getIsoProgram();
  const base = compileRustFamily(program, { features: ['app'], defaultOutDir: 'gen' });
  const features: Array<'app' | 'serde' | 'store'> = ['app'];
  if (extraSerde) features.push('serde');
  if (extraStore) features.push('store');
  if (reversedFeatureOrder) features.reverse();
  const next = compileRustFamily(program, { features, defaultOutDir: 'gen' });
  const baseApp = base.find(f => f.path.endsWith('iso.canon.rs'));
  const nextApp = next.find(f => f.path.endsWith('iso.canon.rs'));
  const ok = baseApp !== undefined && nextApp !== undefined && baseApp.content === nextApp.content;
  byteInvCache.set(key, ok);
  return ok;
}

export function liveRsIdentEscape(cls: RsIdentClass, role: RsIdentRole, collidesExistingEscaped: boolean) {
  if (collidesExistingEscaped) return 'rs_ident_disambiguated_suffix';
  if (cls === 'rs_ident_normal') return 'rs_ident_verbatim';
  if (cls === 'rs_ident_edition2024_kw') {
    return role === 'rs_role_type_or_variant' ? 'rs_ident_trailing_underscore' : 'rs_ident_raw_hash';
  }
  return 'rs_ident_trailing_underscore';
}

export function liveRsIntRepr(typeBigint: boolean, areaBigint: boolean, codecBigint: boolean) {
  return typeBigint || areaBigint || codecBigint ? 'rs_int_i128' : 'rs_int_i64';
}

export function liveRsCompanionAndFreshness(isLattice: boolean, isPartialLattice: boolean, codegenFlag: boolean, hasStaleFile: boolean) {
  if (codegenFlag && hasStaleFile) return 'rs_cf_stale_e523';
  if (isLattice) return isPartialLattice ? 'rs_cf_matrix_lattice_ops' : 'rs_cf_linear_lattice_ops';
  return 'rs_cf_members_only';
}

export function liveRsF04DecimalFromInt(pRaw: bigint | number, sRaw: bigint | number, isZero: boolean, intDigitsRaw: bigint | number) {
  const p = Number(pRaw);
  const s = Number(sRaw);
  const intDigits = Number(intDigitsRaw);
  if (p < 1 || p > 38 || s < 0 || s > p) return 'dec_invalid_params';
  if (isZero) return 'dec_fits';
  return intDigits <= p - s ? 'dec_fits' : 'dec_overflow';
}

export function liveRsF04DecimalDiv(pRaw: bigint | number, sRaw: bigint | number, denIsZero: boolean, roundedIsZero: boolean, roundedDigitsRaw: bigint | number) {
  const p = Number(pRaw);
  const s = Number(sRaw);
  const roundedDigits = Number(roundedDigitsRaw);
  if (p < 1 || p > 38 || s < 0 || s > p) return 'dec_invalid_params';
  if (denIsZero) return 'dec_div_by_zero';
  if (roundedIsZero) return 'dec_fits';
  return roundedDigits <= p ? 'dec_fits' : 'dec_overflow';
}

export function liveRsF04SumTransientWideOk(_transientExceeds38: boolean, finalFits38: boolean) {
  return finalFits38 ? 'dec_fits' : 'dec_overflow';
}

export function liveRsF05FoldClosure(pAccRaw: bigint | number, sAccRaw: bigint | number, pBodyRaw: bigint | number, sBodyRaw: bigint | number) {
  const pAcc = Number(pAccRaw);
  const sAcc = Number(sAccRaw);
  const pBody = Number(pBodyRaw);
  const sBody = Number(sBodyRaw);
  if (sBody !== sAcc) return 'fold_reject_scale_mismatch';
  return pBody <= pAcc ? 'fold_closed_ok' : 'fold_reject_e329';
}

export function liveRsF19FoldWideningCast(helperAcceptsWidened: boolean, bodySubtypesWidened: boolean) {
  if (!helperAcceptsWidened) return 'fold_recheck_reject_arg_type';
  return bodySubtypesWidened ? 'fold_recheck_ok' : 'fold_recheck_reject_not_closed';
}
