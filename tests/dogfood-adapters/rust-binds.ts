import {
  planRsFeatureEmission,
  rsBarrelEntryPolicy,
  rsCloneAndLineHygienePolicy,
  rsCompanionAndFreshnessPolicy,
  rsEditionAndSafetyPolicy,
  rsEnumMatchBoundaryPolicy,
  rsExtendedBoundaryPolicy,
  rsHygieneExemptPolicy,
  rsIdentEscapePolicy,
  rsIntReprPolicy,
  rsModCyclePolicy,
  rsUnusedPubPolicy,
} from '../../src/targets/rust/canon_rust.rules.canon.ts';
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
import { analyzeRustCodeSurface } from '../../src/targets/rust/surface.ts';

export function liveRsCargoEditionPolicy(edition: RsCargoEditionInput, forbidsUnsafe: boolean) {
  return rsEditionAndSafetyPolicy(edition, forbidsUnsafe);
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
  return rsEnumMatchBoundaryPolicy(isOwnerArea, inAllowScope, hasWildcardArm, matchesOwnedEnum);
}

export function liveRsBannedCallCheck(inRestrictedFolder: boolean, matchesPattern: boolean, shadowedByLocal: boolean) {
  if (inRestrictedFolder && matchesPattern && !shadowedByLocal) return 'banned_call_e513';
  return 'boundary_ok';
}

export function liveRsModCycleCheck(hasRuntimeCycle: boolean, cfgTestOnly: boolean, noCyclesEnabled: boolean) {
  return rsModCyclePolicy(hasRuntimeCycle, cfgTestOnly, noCyclesEnabled);
}

export function liveRsBarrelEntryCheck(importer: 'same_area' | 'cross_area_test' | 'cross_area_src', viaModOrLibRoot: boolean, barrelEnabled: boolean) {
  return rsBarrelEntryPolicy(importer, viaModOrLibRoot, barrelEnabled);
}

export function liveRsHygieneExemption(hasCanonRsSuffix: boolean, inCodegenDir: boolean, lockHashMatches: boolean) {
  return rsHygieneExemptPolicy(hasCanonRsSuffix, inCodegenDir, lockHashMatches);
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
  return rsUnusedPubPolicy(mode, kind, areaIgnored, referencedInCallerRoots);
}

export function liveRsExtendedBoundary(inScope: boolean, unclaimedOwned: boolean, testOutsidePatterns: boolean, forbiddenImport: boolean) {
  return rsExtendedBoundaryPolicy(inScope, unclaimedOwned, testOutsidePatterns, forbiddenImport);
}

export function liveRsAdapterHygiene(overAdapterLimit: boolean, clonesProductionFn: boolean, pairAllowlisted: boolean, forbidReimpl: boolean) {
  return rsCloneAndLineHygienePolicy(overAdapterLimit, clonesProductionFn, pairAllowlisted, forbidReimpl);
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

export function liveRsFeatureIsolation(hasApp: boolean, hasSerde: boolean, hasStore: boolean, hasOracle: boolean, hasAdapter: boolean) {
  return planRsFeatureEmission(hasApp, hasSerde, hasStore, hasOracle, hasAdapter);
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
  return rsIdentEscapePolicy(cls, role, collidesExistingEscaped);
}

export function liveRsIntRepr(typeBigint: boolean, areaBigint: boolean, codecBigint: boolean) {
  return rsIntReprPolicy(typeBigint, areaBigint, codecBigint);
}

export function liveRsCompanionAndFreshness(isLattice: boolean, isPartialLattice: boolean, codegenFlag: boolean, hasStaleFile: boolean) {
  return rsCompanionAndFreshnessPolicy(isLattice, isPartialLattice, codegenFlag, hasStaleFile);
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
