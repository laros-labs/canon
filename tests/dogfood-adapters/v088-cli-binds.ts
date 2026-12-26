import { checkProgram, parse, parseCanonConfig } from '../../src/core/index.ts';
import { computeTargetBoundariesCacheKey, computeTargetHygieneCacheKey } from '../../src/cli/check-cache.ts';
import { createMemoProbe, withTempWorkspace } from './probe-helpers.ts';

function toTargetString(v: string): string {
  if (v === 'ts_lower') return 'typescript';
  if (v === 'ts_upper') return 'TypeScript';
  if (v === 'py_lower') return 'python';
  if (v === 'rust_lower') return 'rust';
  if (v === 'rust_upper') return 'Rust';
  return 'Python';
}

export const liveBoundaryCacheInvalidation = createMemoProbe((mutation: string): string => {
  const baseCfg = parseCanonConfig('[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n');
  const buildKey = (specFile: string, areaBody: string, tsconfigText: string): string =>
    withTempWorkspace('cache-probe', { 'tsconfig.json': tsconfigText }, ws => {
      const parsed = parse(areaBody, specFile);
      const prog = checkProgram([{ file: specFile, ast: parsed.ast! }]).program;
      return computeTargetBoundariesCacheKey('typescript', baseCfg, ws, [], prog);
    });

  const baseSpec = `canon 0.8
area item
  binds schema Payload = "../src/p.ts"::Payload
record Payload { user_id: Int }
rule r(x: Int) -> Int because "R." = x
state { on: Bool = true }
law a_law [any] because "Always true." { state.on }
`;
  const mutatedSpec =
    mutation === 'pure_rule_body_edit'
      ? baseSpec.replace('= x', '= x + 1')
      : mutation === 'codec_clause_edit'
        ? baseSpec.replace('::Payload', '::Payload with { field_case: "camel" }')
        : mutation === 'any_law_edit'
          ? baseSpec.replace('{ state.on }', '{ not state.on }')
          : baseSpec;

  const kBase = buildKey('specs/item.canon', baseSpec, '{"compilerOptions":{"strict":true}}');
  const kNext = buildKey(
    mutation === 'area_file_move' ? 'specs/sub/item.canon' : 'specs/item.canon',
    mutatedSpec,
    mutation === 'tsconfig_edit' ? '{"compilerOptions":{"strict":false}}' : '{"compilerOptions":{"strict":true}}',
  );
  return kBase === kNext ? 'cache_hit' : 'cache_miss';
});

export const liveHygieneCacheCaseNorm = (() => {
  const cache = new Map<string, string>();
  return (a: string, b: string): string => {
    const k = `${a}|${b}`;
    if (cache.has(k)) return cache.get(k)!;
    const cfg = parseCanonConfig('[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n');
    const p = parse('canon 0.8\narea h\n  owns code "src/"\nrule id(x: Int) -> Int because "Id." = x\n', 'specs/h.canon');
    const prog = checkProgram([{ file: 'specs/h.canon', ast: p.ast! }]).program;
    const k1 = computeTargetHygieneCacheKey(toTargetString(a), cfg, [], prog);
    const k2 = computeTargetHygieneCacheKey(toTargetString(b), cfg, [], prog);
    const out = k1 === k2 ? 'cache_hit' : 'cache_miss';
    cache.set(k, out);
    return out;
  };
})();
