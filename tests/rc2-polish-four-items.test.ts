import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  buildEmitterProgramBundle,
  checkProgram,
  parse,
  parseCanonConfig,
  type Diagnostic,
} from '../src/core/index.ts';
import { markdownEmitter } from '../src/targets/markdown/emitter.ts';
import { emitTsAppProgram } from '../src/targets/ts/codegen/app-modular.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';
import { analyzeUnusedPubCallers } from '../src/targets/ts/pub-callers.ts';
import { generateTsZodProgram } from '../src/targets/ts/zod-emitter.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BIN = join(REPO_ROOT, 'src/cli/bin.ts');
const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function runCli(args: readonly string[], cwd: string): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', timeout: 30000 });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function checkInline(src: string, file: string) {
  const parsed = parse(src, file);
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked;
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
});

describe('RC2 Polish #1 — E518 unused_pub recognizes pub workflow callers and reachable types', () => {
  const wfSpec = `canon 1.0
area models

pub enum SendLadderError =
  | err_quota
  | err_down

pub record SendRequest {
  attempts: Int
}

pub record SendLadderOutcome {
  sent: Bool
}

pub record UnusedOutcome {
  code: Int
}

pub workflow execute_send_ladder(req: SendRequest) -> SendLadderOutcome
  refuse when req.attempts <= 0 with err_quota because "Must allow at least one attempt."
  because "Runs the bounded send ladder."
{
  return SendLadderOutcome { sent: true }
}

pub workflow dead_workflow(x: Int) -> UnusedOutcome
  because "Unused workflow for negative E518 check."
{
  return UnusedOutcome { code: x }
}
`;

  test('named import of runExecuteSendLadder clears E518 on workflow and its param/return/refuse types, while unused workflow still flags E518', () => {
    const checked = checkInline(wfSpec, 'specs/models.canon');
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"

[codegen.ts]
features = ["app"]
caller_roots = ["src"]
unused_pub = "error"
`);
    const diags: Diagnostic[] = [];
    analyzeUnusedPubCallers(
      {
        workspaceRoot: '/tmp/rc2-polish-test',
        program: checked.program,
        config: cfg,
        files: [
          {
            path: 'src/send.ts',
            content: `import { runExecuteSendLadder } from '../gen/models.workflows.canon.ts';\nexport const run = runExecuteSendLadder;\n`,
          },
        ],
      },
      ['gen'],
      null,
      diags,
    );

    const e518Msgs = diags.filter(d => d.code === 'E518').map(d => d.message);
    expect(e518Msgs.some(m => m.includes('execute_send_ladder'))).toBe(false);
    expect(e518Msgs.some(m => m.includes('SendLadderOutcome'))).toBe(false);
    expect(e518Msgs.some(m => m.includes('SendRequest'))).toBe(false);
    expect(e518Msgs.some(m => m.includes('SendLadderError'))).toBe(false);

    expect(e518Msgs.some(m => m.includes('dead_workflow') && m.includes('runDeadWorkflow'))).toBe(true);
    expect(e518Msgs.some(m => m.includes('UnusedOutcome'))).toBe(true);
  });

  test('namespace wildcard import of models.workflows.canon.js covers all pub workflows and their types', () => {
    const checked = checkInline(wfSpec, 'specs/models.canon');
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"

[codegen.ts]
features = ["app"]
caller_roots = ["src"]
unused_pub = "error"
`);
    const diags: Diagnostic[] = [];
    analyzeUnusedPubCallers(
      {
        workspaceRoot: '/tmp/rc2-polish-test',
        program: checked.program,
        config: cfg,
        files: [
          {
            path: 'src/send.ts',
            content: `import * as wf from '../gen/models.workflows.canon.js';\nexport const all = wf;\n`,
          },
        ],
      },
      ['gen'],
      null,
      diags,
    );
    expect(diags.filter(d => d.code === 'E518')).toEqual([]);
  });
});

describe('RC2 Polish #2 — Workspace --area fan-out dispatches only to owning members', () => {
  function setupWorkspace(): string {
    const ws = makeTempDir('canon-rc2-ws-area-');
    writeFiles(ws, {
      'canon.toml': `[project]
spec_version = "1.0"

[workspace]
members = ["packages/core", "packages/packs/coding", "packages/protocol"]
`,
      'packages/core/canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"

[codegen.ts]
out_dir = "gen"
features = ["app"]
`,
      'packages/core/specs/models.canon': `canon 1.0
area models

pub rule double_n(x: Int) -> Int
  because "Doubles x."
  = x + x

example "double_ok"
  because "Checks double_n."
{
  expect double_n(3) == 6
}
`,
      'packages/packs/coding/canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
`,
      'packages/packs/coding/specs/coding_pack.canon': `canon 1.0
area coding_pack

pub rule triple_n(x: Int) -> Int
  because "Triples x."
  = x * 3
`,
      'packages/protocol/canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
`,
      'packages/protocol/specs/proto.canon': `canon 1.0
area proto

pub rule inc_n(x: Int) -> Int
  because "Increments x."
  = x + 1
`,
    });
    return ws;
  }

  test('canon test, codegen, and check with --area only dispatch to members owning the requested area(s) and reject unknown areas', () => {
    const ws = setupWorkspace();

    const testRes = runCli(['test', '--area', 'models', '--in-process'], ws);
    expect(testRes.status, `${testRes.stdout}\n${testRes.stderr}`).toBe(0);
    expect(testRes.stdout).toContain('==> packages/core');
    expect(testRes.stdout).not.toContain('==> packages/packs/coding');
    expect(testRes.stdout).not.toContain('==> packages/protocol');

    const cgRes = runCli(['codegen', '--target', 'ts', '--area', 'models'], ws);
    expect(cgRes.status, `${cgRes.stdout}\n${cgRes.stderr}`).toBe(0);
    expect(cgRes.stdout).toContain('==> packages/core');
    expect(cgRes.stdout).not.toContain('==> packages/packs/coding');
    expect(cgRes.stdout).not.toContain('==> packages/protocol');
    expect(existsSync(join(ws, 'packages/core/gen/models.rules.canon.ts'))).toBe(true);

    const multiCheck = runCli(['check', '--area', 'models,proto'], ws);
    expect(multiCheck.status, `${multiCheck.stdout}\n${multiCheck.stderr}`).toBe(0);
    expect(multiCheck.stdout).toContain('==> packages/core');
    expect(multiCheck.stdout).toContain('==> packages/protocol');
    expect(multiCheck.stdout).not.toContain('==> packages/packs/coding');

    const unknownRes = runCli(['test', '--area', 'does_not_exist'], ws);
    expect(unknownRes.status).toBe(2);
    expect(unknownRes.stderr).toContain('unknown area "does_not_exist"');
  });
});

describe('RC2 Polish #3 — Markdown auto enum_strip_prefix works on ReasoningEffort across all config/CLI paths', () => {
  const enumSpec = `canon 1.0
area models

pub enum ReasoningEffort =
  | re_none
  | re_low
  | re_medium
  | re_high

pub enum ExplicitMode =
  | em_fast
  | em_accurate
  codec with { enum_variants: { em_fast: "fast", em_accurate: "accurate" } }
`;

  test('strips ReasoningEffort prefixes under top-level [codegen] defaults, --out-dir (usedExplicitOutDir), and CLI markdown codegen', () => {
    const checked = checkInline(enumSpec, 'specs/models.canon');

    // Case 1: top-level [codegen] shared defaults (stored in config.codegen.defaults)
    const defaultsCfg = parseCanonConfig(`
[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"

[codegen]
enum_strip_prefix = true

[codegen.markdown]
audience = "user"
`);
    const resolvedDefaults = markdownEmitter.resolveOptions!({
      config: defaultsCfg,
      program: checked.program,
      usedExplicitOutDir: false,
    });
    const bundle = buildEmitterProgramBundle(checked.program, defaultsCfg.codec, 'markdown');
    const mdDefaults = markdownEmitter.emitProgram!({ bundle, options: resolvedDefaults.options })[0]!.content;
    expect(mdDefaults).toContain('Allowed values: **None**, **Low**, **Medium**, **High**.');
    expect(mdDefaults).not.toContain('**Re none**');
    expect(mdDefaults).not.toContain('re_none');

    // Case 2: [codegen.ts] enum_strip_prefix = true WITH usedExplicitOutDir = true (--out-dir)
    const tsOutCfg = parseCanonConfig(`
[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "ts"

[codegen.ts]
enum_strip_prefix = true

[codegen.markdown]
audience = "user"
`);
    const resolvedOut = markdownEmitter.resolveOptions!({
      config: tsOutCfg,
      program: checked.program,
      usedExplicitOutDir: true,
      cliOutDir: 'docs-out',
    });
    const mdOut = markdownEmitter.emitProgram!({ bundle, options: resolvedOut.options })[0]!.content;
    expect(mdOut).toContain('Allowed values: **None**, **Low**, **Medium**, **High**.');
    expect(mdOut).not.toContain('**Re none**');

    // Case 3: end-to-end CLI invocation with --out-dir
    const ws = makeTempDir('canon-rc2-md-strip-');
    writeFiles(ws, {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"

[codegen.ts]
enum_strip_prefix = true

[codegen.markdown]
audience = "user"
`,
      'specs/models.canon': enumSpec,
    });
    const cliRes = runCli(['codegen', '--target', 'markdown', '--audience', 'user', '--out-dir', 'custom-docs'], ws);
    expect(cliRes.status, `${cliRes.stdout}\n${cliRes.stderr}`).toBe(0);
    const cliMd = readFileSync(join(ws, 'custom-docs/models.md'), 'utf8');
    expect(cliMd).toContain('Allowed values: **None**, **Low**, **Medium**, **High**.');
    expect(cliMd).toContain('Allowed values: **Fast**, **Accurate**.');
    expect(cliMd).not.toContain('Re none');
  });
});

describe('RC2 Polish #4 — View Zod schema and TS interface optionality stay strictly aligned across option modes', () => {
  const viewSpec = `canon 1.0
area routes

pub enum ViewerRole =
  | viewer_operator
  | viewer_guest

pub record RouteEntry {
  id: String,
  endpoint: String,
  secret_key: String
}

pub view SafeRouteEntryView of RouteEntry for (viewer: ViewerRole)
  because "Projects RouteEntry according to viewer role."
{
  keep id
  redact endpoint when viewer == viewer_operator
  drop secret_key
}
`;

  test('SafeRouteEntryViewWireSchema z.infer is bidirectionally assignable with SafeRouteEntryView under undefined, omit, null, and nullish', () => {
    const checked = checkInline(viewSpec, 'specs/routes.canon');
    const ws = makeTempDir('canon-rc2-view-zod-');

    for (const optionMode of ['undefined', 'omit', 'null', 'nullish'] as const) {
      const codec = { option: optionMode } as const;
      const appFiles = emitTsAppProgram(checked.program, codec, {
        features: ['app'],
        split: ['types', 'rules'],
        runtime: 'shared',
        areas: {},
        imports: {},
        area_features: {},
        runtime_roots: [],
        caller_roots: ['src'],
        unused_pub_ignore_areas: [],
        bigint_types: [],
        bigint_areas: [],
        enum_prefixes: {},
      });
      const zodFiles = generateTsZodProgram(checked.program, {
        codec,
        codegen: { features: ['validator'] },
      });

      const typesFile = appFiles.find(f => f.path.endsWith('routes.types.canon.ts'));
      const zodFile = zodFiles.find(f => f.path.endsWith('routes.zod.canon.ts'));
      expect(typesFile).toBeDefined();
      expect(zodFile).toBeDefined();

      if (optionMode === 'null') {
        expect(typesFile!.content).toContain('readonly endpoint: (string | null);');
        expect(zodFile!.content).toContain('endpoint: z.string().nullable()');
      } else if (optionMode === 'undefined') {
        expect(typesFile!.content).toContain('readonly endpoint?: (string | undefined);');
        expect(zodFile!.content).toContain('endpoint: z.string().optional()');
      } else if (optionMode === 'omit') {
        expect(typesFile!.content).toContain('readonly endpoint?: (string | undefined);');
        expect(zodFile!.content).toContain('endpoint: z.string().exactOptional()');
      } else {
        expect(typesFile!.content).toContain('readonly endpoint?: (string | null | undefined);');
        expect(zodFile!.content).toContain('endpoint: z.string().nullish()');
      }

      const modeDir = join(ws, optionMode);
      writeFiles(modeDir, {
        ...Object.fromEntries(appFiles.map(f => [f.path, f.content])),
        ...Object.fromEntries(zodFiles.map(f => [f.path, f.content])),
        'check.ts': `import type { z } from 'zod';
import type { SafeRouteEntryView } from './routes.types.canon.ts';
import type { SafeRouteEntryViewWire, SafeRouteEntryViewWireSchema } from './routes.zod.canon.ts';

type Inferred = z.infer<typeof SafeRouteEntryViewWireSchema>;

export const wireToView = (w: SafeRouteEntryViewWire): SafeRouteEntryView => w;
export const viewToWire = (v: SafeRouteEntryView): SafeRouteEntryViewWire => v;
export const inferredToView = (w: Inferred): SafeRouteEntryView => w;
export const viewToInferred = (v: SafeRouteEntryView): Inferred => v;
`,
        'tsconfig.json': JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'bundler',
              strict: true,
              noEmit: true,
              allowImportingTsExtensions: true,
              skipLibCheck: true,
              paths: {
                zod: [join(REPO_ROOT, 'node_modules/zod')],
              },
            },
            include: ['**/*.ts'],
          },
          null,
          2,
        ),
      });

      const tsc = spawnSync(join(REPO_ROOT, 'node_modules/.bin/tsc'), ['-p', join(modeDir, 'tsconfig.json')], {
        cwd: modeDir,
        encoding: 'utf8',
        timeout: 30000,
      });
      expect(tsc.status, `tsc failed for option="${optionMode}":\n${tsc.stdout}\n${tsc.stderr}`).toBe(0);
    }
  });
});

describe('Validator exports = "auto" filtering matches app/store/python/rust', () => {
  const mixedSpec = `canon 1.0
area mixed

pub record PublicInput {
  id: String
}

record InternalOnly {
  secret: Int
}
`;

  const rulesOnlyPubSpec = `canon 1.0
area rules_only

record PrivateHelper {
  n: Int
}

pub rule helper(x: Int) -> Int
  because "Exposes a rule without any pub types."
  = x + 1
`;

  const internalOnlySpec = `canon 1.0
area internal_only

record InternalItem {
  code: Int
}
`;

  test('exports = "auto" (default) filters pub areas, skips pub-rule-only areas, and retains all-internal areas; pub_only drops all-internal areas', () => {
    const p1 = parse(mixedSpec, 'specs/mixed.canon');
    const p2 = parse(rulesOnlyPubSpec, 'specs/rules_only.canon');
    const p3 = parse(internalOnlySpec, 'specs/internal_only.canon');
    expect([...p1.diagnostics, ...p2.diagnostics, ...p3.diagnostics].filter(d => d.severity === 'error')).toEqual([]);

    const checked = checkProgram([
      { file: 'specs/mixed.canon', ast: p1.ast! },
      { file: 'specs/rules_only.canon', ast: p2.ast! },
      { file: 'specs/internal_only.canon', ast: p3.ast! },
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const autoFiles = compileTsFamily(checked.program, { features: ['validator'] });
    const autoByPath = new Map(autoFiles.map(f => [f.path, f.content]));

    const mixedAuto = autoByPath.get('mixed.zod.canon.ts');
    expect(mixedAuto).toBeDefined();
    expect(mixedAuto).toContain('export const PublicInputWireSchema');
    expect(mixedAuto).not.toContain('InternalOnlyWireSchema');

    expect(autoByPath.has('rules_only.zod.canon.ts')).toBe(false);

    const internalAuto = autoByPath.get('internal_only.zod.canon.ts');
    expect(internalAuto).toBeDefined();
    expect(internalAuto).toContain('export const InternalItemWireSchema');

    const pubOnlyFiles = compileTsFamily(checked.program, {
      features: ['validator'],
      codegen: { exports: 'pub_only' },
    });
    const pubOnlyByPath = new Map(pubOnlyFiles.map(f => [f.path, f.content]));
    expect(pubOnlyByPath.has('mixed.zod.canon.ts')).toBe(true);
    expect(pubOnlyByPath.has('rules_only.zod.canon.ts')).toBe(false);
    expect(pubOnlyByPath.has('internal_only.zod.canon.ts')).toBe(false);
  });
});
