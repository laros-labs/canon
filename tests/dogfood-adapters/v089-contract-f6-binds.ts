import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseHygieneRatchetJson } from '../../src/core/hygiene-ratchet.ts';
import { memoCase, runCanonCli, withTempDir } from './v089-enum-companions-helpers.ts';

interface JsonDiag {
  readonly code: string;
  readonly severity: string;
  readonly file: string;
  readonly message: string;
}

function parseDiags(stdout: string): JsonDiag[] {
  const parsed = JSON.parse(stdout) as JsonDiag[] | { diagnostics?: JsonDiag[] };
  return Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
}

function checkConfigModes(): boolean {
  const specs = {
    'specs/m.canon': `canon 1.0\narea m\npub enum Mode = fast | safe | turbo\n`,
    'src/app.ts': `export type Mode = 'fast' | 'safe' | 'turbo';
export const MODES = ['fast', 'safe', 'turbo'] as const;
export const UNRELATED_ORDER = ['turbo', 'fast', 'safe'] as const;
export const COINCIDING_LIST = ['fast', 'safe', 'turbo'] as const;
`,
  };
  const makeToml = (typeMode: string, memberMode: string) => `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types"]

[hygiene.clones]
generated_type_clones = "${typeMode}"
generated_member_clones = "${memberMode}"
`;

  const offRes = withTempDir('f6-off', { 'canon.toml': makeToml('off', 'off'), ...specs }, dir => {
    const chk = runCanonCli(dir, ['check', '--json', '--no-cache']);
    return chk.status === 0 && parseDiags(chk.stdout).filter(d => d.code === 'W525' || d.code === 'W526').length === 0;
  });
  if (!offRes) return false;

  const warnRes = withTempDir('f6-warn', { 'canon.toml': makeToml('warn', 'warn'), ...specs }, dir => {
    const chk = runCanonCli(dir, ['check', '--json', '--no-cache']);
    const hits = parseDiags(chk.stdout).filter(d => d.code === 'W525' || d.code === 'W526');
    return chk.status === 0 && hits.length === 3 && hits.every(d => d.severity === 'warning');
  });
  if (!warnRes) return false;

  return withTempDir('f6-err', { 'canon.toml': makeToml('error', 'error'), ...specs }, dir => {
    const chk = runCanonCli(dir, ['check', '--json', '--no-cache']);
    const hits = parseDiags(chk.stdout).filter(d => d.code === 'W525' || d.code === 'W526');
    const modeType = hits.find(d => d.code === 'W525' && d.message.includes('"Mode"'));
    const modesArr = hits.find(d => d.code === 'W526' && d.message.includes('"MODES"'));
    const coinciding = hits.find(d => d.code === 'W526' && d.message.includes('"COINCIDING_LIST"'));
    return chk.status === 1 && modeType?.severity === 'error' && modesArr?.severity === 'error' && coinciding?.severity === 'warning';
  });
}

function checkBoundarySafety(): boolean {
  const siblingsBlocked = withTempDir(
    'f6-bounds',
    {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[boundaries]
siblings_isolated = ["src/"]

[codegen.ts]
features = ["app"]
out_dir = "src/b"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types"]
`,
      'specs/b.canon': `canon 1.0\narea b\npub enum Role = owner | editor | viewer\n`,
      'src/a/x.ts': `export type Role = 'owner' | 'editor' | 'viewer';\nexport const ROLES = ['owner', 'editor', 'viewer'] as const;\n`,
    },
    dir => {
      const chk = runCanonCli(dir, ['check', '--json', '--no-cache']);
      const hits = parseDiags(chk.stdout).filter(d => d.code === 'W525' || d.code === 'W526');
      return (
        hits.length === 2 &&
        hits.every(
          d =>
            !d.message.includes('Suggested replacement:') &&
            !d.message.includes('Generated replacement:') &&
            d.message.includes('violate configured architecture boundaries'),
        )
      );
    },
  );
  if (!siblingsBlocked) return false;
  const targetsBlocked = withTempDir(
    'f6-forbid-bounds',
    {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[boundaries]
forbid_imports = [{ folders = ["src/ui/"], targets = ["src/gen/"] }]

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types"]
`,
      'specs/m.canon': `canon 1.0\narea m\npub enum Role = owner | editor | viewer\n`,
      'src/ui/x.ts': `export type Role = 'owner' | 'editor' | 'viewer';\n`,
    },
    dir => {
      const chk = runCanonCli(dir, ['check', '--json', '--no-cache']);
      const hits = parseDiags(chk.stdout).filter(d => d.code === 'W525');
      return (
        hits.length === 1 && !hits[0]!.message.includes('Suggested replacement:') && hits[0]!.message.includes('architecture boundaries')
      );
    },
  );
  if (!targetsBlocked) return false;
  return withTempDir(
    'f6-forbid-pkg-bounds',
    {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[boundaries]
forbid_imports = [{ folders = ["src/ui/"], packages = ["@gen/*"] }]

[codegen.ts]
features = ["app"]
out_dir = "packages/contracts"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types"]

[codegen.ts.imports]
m = "@gen"
`,
      'specs/m.canon': `canon 1.0\narea m\npub enum Role = owner | editor | viewer\n`,
      'src/ui/x.ts': `export type Role = 'owner' | 'editor' | 'viewer';\n`,
    },
    dir => {
      const chk = runCanonCli(dir, ['check', '--json', '--no-cache']);
      const hits = parseDiags(chk.stdout).filter(d => d.code === 'W525');
      return (
        hits.length === 1 && !hits[0]!.message.includes('Suggested replacement:') && hits[0]!.message.includes('architecture boundaries')
      );
    },
  );
}

function checkRatchetLifecycle(): boolean {
  const v1Parsed = parseHygieneRatchetJson(JSON.stringify({ version: 1, line_budgets: { 'src/x.ts': 10 }, clones: [] }));
  if (v1Parsed.line_budgets['src/x.ts'] !== 10 || v1Parsed.contract_clones !== undefined) return false;

  return withTempDir(
    'f6-ratchet',
    {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types"]
`,
      'specs/m.canon': `canon 1.0\narea m\npub enum Mode = fast | safe | off\n`,
      'src/app.ts': `export type Mode = 'fast' | 'safe' | 'off';\n`,
    },
    dir => {
      const upd1 = runCanonCli(dir, ['check', '--ratchet-update', '--no-cache']);
      if (upd1.status !== 0) return false;
      const r1 = parseHygieneRatchetJson(readFileSync(join(dir, '.canon/hygiene-ratchet.json'), 'utf8'));
      if (r1.contract_clones?.length !== 1 || !r1.contract_clones[0]!.includes('src/app.ts|Mode|m::Mode')) {
        return false;
      }

      if (runCanonCli(dir, ['check', '--ratchet', '--no-cache']).status !== 0) return false;

      // Move declaration down 5 lines
      writeFileSync(join(dir, 'src/app.ts'), `\n\n\n\n\nexport type Mode = 'fast' | 'safe' | 'off';\n`, 'utf8');
      if (runCanonCli(dir, ['check', '--ratchet', '--no-cache']).status !== 0) return false;

      // Add a new duplicate -> ratchet must fail
      writeFileSync(
        join(dir, 'src/app.ts'),
        `\n\n\n\n\nexport type Mode = 'fast' | 'safe' | 'off';\nexport const MODES = ['fast', 'safe', 'off'] as const;\n`,
        'utf8',
      );
      const failRes = runCanonCli(dir, ['check', '--ratchet', '--json', '--no-cache']);
      if (failRes.status !== 1) return false;
      const failHits = parseDiags(failRes.stdout).filter(d => d.code === 'W526');
      if (failHits.length !== 1 || failHits[0]!.severity !== 'error') return false;

      // Clear all duplicates and update -> contract_clones cleared
      writeFileSync(join(dir, 'src/app.ts'), `export const okVal = 1;\n`, 'utf8');
      if (runCanonCli(dir, ['check', '--ratchet-update', '--no-cache']).status !== 0) return false;
      const r2 = parseHygieneRatchetJson(readFileSync(join(dir, '.canon/hygiene-ratchet.json'), 'utf8'));
      return r2.contract_clones === undefined;
    },
  );
}

function checkTestIsolation(): boolean {
  return withTempDir(
    'f6-test-iso',
    {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types"]
`,
      'specs/m.canon': `canon 1.0\narea m\npub enum Mode = fast | safe | off\n`,
      'src/app.ts': `export type Mode = 'fast' | 'safe' | 'off';\nexport const MODES = ['fast', 'safe', 'off'] as const;\n`,
    },
    dir => {
      const chk = runCanonCli(dir, ['check', '--json', '--no-cache']);
      const chkHits = parseDiags(chk.stdout).filter(d => d.code === 'W525' || d.code === 'W526');
      const tst = runCanonCli(dir, ['test', '--json']);
      const tstHits = parseDiags(tst.stdout).filter(d => d.code === 'W525' || d.code === 'W526');
      return chkHits.length === 2 && tstHits.length === 0;
    },
  );
}

function checkWarmCacheInvalidation(): boolean {
  const makeToml = (outDir: string) => `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
out_dir = "${outDir}"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types"]
exports = "pub_only"
`;
  return withTempDir(
    'f6-cache',
    {
      'canon.toml': makeToml('src/gen'),
      'specs/m.canon': `canon 1.0\narea m\nenum Mode = fast | safe | off\npub enum Anchor = x | y\n`,
      'src/app.ts': `export const x = 1;\n`,
    },
    dir => {
      // Warm cache
      if (parseDiags(runCanonCli(dir, ['check', '--json']).stdout).some(d => d.code === 'W525')) return false;

      // (a) Handwritten TS edit -> W525 (omitted)
      writeFileSync(join(dir, 'src/app.ts'), `export type Mode = 'fast' | 'safe' | 'off';\n`, 'utf8');
      const h1 = parseDiags(runCanonCli(dir, ['check', '--json']).stdout).filter(d => d.code === 'W525');
      if (h1.length !== 1 || !h1[0]!.message.includes('mark it pub')) return false;

      // (b) Visibility change (mark pub) -> Suggested replacement appears
      writeFileSync(join(dir, 'specs/m.canon'), `canon 1.0\narea m\npub enum Mode = fast | safe | off\n`, 'utf8');
      const h2 = parseDiags(runCanonCli(dir, ['check', '--json']).stdout).filter(d => d.code === 'W525');
      if (h2.length !== 1 || !h2[0]!.message.includes('./gen/m.types.canon.ts')) return false;

      // (c) out_dir change -> Suggested import path updates
      writeFileSync(join(dir, 'canon.toml'), makeToml('src/contracts'), 'utf8');
      const h3 = parseDiags(runCanonCli(dir, ['check', '--json']).stdout).filter(d => d.code === 'W525');
      if (h3.length !== 1 || !h3[0]!.message.includes('./contracts/m.types.canon.ts')) return false;

      // (d) Codec enum_variants change -> old wire union no longer matches
      writeFileSync(
        join(dir, 'specs/m.canon'),
        `canon 1.0\narea m\n  codec with { enum_variants: { fast: "wire-fast" } }\npub enum Mode = fast | safe | off\n`,
        'utf8',
      );
      const h4 = parseDiags(runCanonCli(dir, ['check', '--json']).stdout).filter(d => d.code === 'W525');
      if (h4.length !== 0) return false;

      // (e) Spec enum members change -> matches updated TS
      writeFileSync(join(dir, 'specs/m.canon'), `canon 1.0\narea m\npub enum Mode = fast | safe | idle\n`, 'utf8');
      writeFileSync(join(dir, 'src/app.ts'), `export type Mode = 'fast' | 'safe' | 'idle';\n`, 'utf8');
      const h5 = parseDiags(runCanonCli(dir, ['check', '--json']).stdout).filter(d => d.code === 'W525');
      if (h5.length !== 1 || !h5[0]!.message.includes('Suggested replacement:')) return false;

      // (f) [boundaries] forbid_imports change -> warm cache invalidates and blocks suggested import
      writeFileSync(
        join(dir, 'canon.toml'),
        `${makeToml('src/contracts')}\n[boundaries]\nforbid_imports = [{ folders = ["src/"], targets = ["src/contracts/"] }]\n`,
        'utf8',
      );
      const h6 = parseDiags(runCanonCli(dir, ['check', '--json']).stdout).filter(d => d.code === 'W525');
      return h6.length === 1 && !h6[0]!.message.includes('Suggested replacement:') && h6[0]!.message.includes('architecture boundaries');
    },
  );
}

/** Live dogfood binding evaluating all `TsContractF6Case` F6 scenarios. */
export const liveTsContractF6Case = memoCase((caseName: string): boolean => {
  switch (caseName) {
    case 'config_off_warn_error_and_advisory':
      return checkConfigModes();
    case 'boundary_blocked_import_not_suggested':
      return checkBoundarySafety();
    case 'ratchet_accept_regress_move_clear_and_v1_compat':
      return checkRatchetLifecycle();
    case 'canon_test_skips_w525_w526':
      return checkTestIsolation();
    case 'warm_cache_invalidates_ts_spec_codec_visibility_outdir':
      return checkWarmCacheInvalidation();
    default:
      return false;
  }
});
