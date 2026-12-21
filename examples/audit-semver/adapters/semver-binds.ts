import {
  compare,
  compareBuild,
  coerce,
  diff,
  inc,
  intersects,
  maxSatisfying,
  minSatisfying,
  parse,
  satisfies,
  subset,
  truncate,
  valid,
} from 'semver';

const AUX_VERSIONS = ['0.0.1', '0.1.0', '0.0.3', '1.2.3', '1.2.4-beta.1', '2.0.0', '2.0.0-beta.1', '3.4.5-alpha.9'];

/** Live `semver.satisfies` bound by `audit_semver::live_satisfies`. */
export function liveSatisfies(version: string, range: string): boolean {
  return satisfies(version, range);
}

/** Live `semver.compare` bound by `audit_semver::live_compare`. */
export function liveCompare(a: string, b: string): number {
  return compare(a, b);
}

/** Live `semver.compareBuild` bound by `audit_semver::live_compare_build`. */
export function liveCompareBuild(a: string, b: string): number {
  return compareBuild(a, b);
}

/** Live `||` satisfaction bound by `audit_semver::live_satisfies_or`. */
export function liveSatisfiesOr(version: string, left: string, right: string): boolean {
  return satisfies(version, `${left} || ${right}`);
}

/** Live `semver.intersects` bound by `audit_semver::live_intersects`. */
export function liveIntersects(a: string, b: string): boolean {
  return intersects(a, b);
}

/** Live `semver.subset` bound by `audit_semver::live_subset`. */
export function liveSubset(sub: string, sup: string): boolean {
  return subset(sub, sup);
}

/** Live prerelease detection bound by `audit_semver::live_is_prerelease`. */
export function liveIsPrerelease(version: string): boolean {
  const info = parse(version);
  return info !== null && info.prerelease.length > 0;
}

function pickVerdict(version: string, range: string, pickMax: boolean): string {
  const candidates = [version, ...AUX_VERSIONS];
  const chosen = (pickMax ? maxSatisfying : minSatisfying)(candidates, range);
  const satisfiers = candidates.filter(candidate => satisfies(candidate, range));
  if (chosen === null && satisfiers.length === 0) return 'pick_ok';
  if (chosen !== null && satisfiers.length === 0) return 'phantom_pick';
  if (chosen === null) return 'null_with_satisfiers';
  if (!satisfies(chosen, range)) return 'pick_not_in_range';
  const notExtreme = satisfiers.some(other => {
    const delta = compare(chosen, other);
    return pickMax ? delta < 0 : delta > 0;
  });
  return notExtreme ? 'pick_not_extremal' : 'pick_ok';
}

/** Live `maxSatisfying` verdict bound by `audit_semver::live_max_verdict`. */
export function liveMaxVerdict(version: string, range: string): string {
  return pickVerdict(version, range, true);
}

/** Live `minSatisfying` verdict bound by `audit_semver::live_min_verdict`. */
export function liveMinVerdict(version: string, range: string): string {
  return pickVerdict(version, range, false);
}

/** Live `semver.coerce` bound by `audit_semver::live_coerce`. */
export function liveCoerce(version: string, mode: string): string | null {
  const options = mode === 'rtl' ? { rtl: true } : mode === 'includePrerelease' ? { includePrerelease: true } : undefined;
  const info = coerce(version, options);
  return info === null ? null : info.version;
}

/** Live coerce includePrerelease preservation bound by `audit_semver::live_coerce_preserved`. */
export function liveCoercePreserved(version: string): boolean {
  const info = coerce(version, { includePrerelease: true });
  return info !== null && info.prerelease.length > 0 && info.build.length > 0;
}

/** Live `semver.inc` bound by `audit_semver::live_inc`. */
export function liveInc(version: string, release: string, identifier: string | null, identifierBase: string | null): string | null {
  const base = identifierBase === null ? undefined : identifierBase === 'false' ? false : identifierBase;
  return inc(version, release, undefined, identifier ?? undefined, base);
}

/** Live `semver.truncate` bound by `audit_semver::live_truncate`. */
export function liveTruncate(version: string, releaseType: string): string | null {
  return truncate(version, releaseType);
}

/** Live `semver.valid` bound by `audit_semver::live_valid`. */
export function liveValid(version: string): string | null {
  return valid(version);
}

/** Live `semver.valid` truthiness bound by `audit_semver::live_valid_ok`. */
export function liveValidOk(version: string): boolean {
  return valid(version) !== null;
}

/** Live `semver.diff` bound by `audit_semver::live_diff`. */
export function liveDiff(a: string, b: string): string | null {
  return diff(a, b);
}
