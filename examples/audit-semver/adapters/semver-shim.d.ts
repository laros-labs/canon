declare module 'semver' {
  export interface SemVerInfo {
    readonly version: string;
    readonly major: number;
    readonly minor: number;
    readonly patch: number;
    readonly prerelease: ReadonlyArray<string | number>;
    readonly build: ReadonlyArray<string>;
  }
  export function satisfies(version: string, range: string, options?: { loose?: boolean; includePrerelease?: boolean }): boolean;
  export function compare(a: string, b: string, options?: { loose?: boolean }): number;
  export function compareBuild(a: string, b: string, options?: { loose?: boolean }): number;
  export function rcompare(a: string, b: string, options?: { loose?: boolean }): number;
  export function valid(version: string, options?: { loose?: boolean }): string | null;
  export function parse(version: string, options?: { loose?: boolean }): SemVerInfo | null;
  export function coerce(version: string, options?: { rtl?: boolean; includePrerelease?: boolean }): SemVerInfo | null;
  export function inc(version: string, release: string, options?: { loose?: boolean }, identifier?: string, identifierBase?: string | false): string | null;
  export function truncate(version: string, releaseType: string, options?: { loose?: boolean }): string | null;
  export function diff(version1: string, version2: string): string[] | null;
  export function maxSatisfying(versions: ReadonlyArray<string>, range: string, options?: { loose?: boolean; includePrerelease?: boolean }): string | null;
  export function minSatisfying(versions: ReadonlyArray<string>, range: string, options?: { loose?: boolean; includePrerelease?: boolean }): string | null;
  export function subset(sub: string, sup: string, options?: { loose?: boolean }): boolean;
  export function intersects(sub: string, sup: string, options?: { loose?: boolean }): boolean;
}
