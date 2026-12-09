import { DEFAULT_CANON_CONFIG, parseCanonConfig } from '../../src/core/index.ts';
import { pythonTargetPlugin } from '../../src/targets/python/index.ts';
import { extractFunctionSkeletons, findSimilarFunctionPairs } from '../../src/targets/ts/ast-skeleton.ts';
import { tsTargetPlugin } from '../../src/targets/ts/index.ts';
import { ROOT, checkSpecSources, createMemoProbe, withTempWorkspace } from './probe-helpers.ts';

function assertZeroErrors(files: readonly { readonly path: string; readonly content: string }[]) {
  const checked = checkSpecSources(files);
  const errs = checked.diagnostics.filter((d) => d.severity === 'error');
  if (errs.length > 0) {
    throw new Error(`Unexpected spec errors: ${errs.map((d) => `${d.code}:${d.message}`).join('; ')}`);
  }
  return checked;
}

function evalTsBoundaryCase(c: string): boolean {
  switch (c) {
    case 'tsconfig_paths_schema': {
      const checked = assertZeroErrors([
        {
          path: 'specs/sample.canon',
          content: `canon 0.8\narea sample\n  binds schema Mode = "@app/shape"::ModeSchema\nenum Mode = ready | done\n`,
        },
      ]);
      const analyze = (members: string) =>
        tsTargetPlugin.analyzeBoundaries!({
          config: parseCanonConfig(''),
          program: checked.program,
          workspaceRoot: ROOT,
          files: [
            { path: 'tsconfig.json', content: '{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["src/*"]}}}' },
            { path: 'src/shape.ts', content: `export const ModeSchema = z.enum(${members});` },
          ],
        });
      return analyze('["ready","done"]').length === 0 && analyze('["ready"]').map((d) => d.code).join(',') === 'E502';
    }

    case 'comprehensive_matrix': {
      const checked = assertZeroErrors([
        { path: 'specs/egress.canon', content: `canon 0.8\narea egress\n  owns code "src/core/security/egress/"\n` },
        {
          path: 'specs/routing.canon',
          content: `canon 0.8\narea routing\n  owns code "src/routing/"\n  owns enum RouteKind\n  imports code egress\n  binds schema RouteKind = "src/routing/schema.ts"::RouteKindSchema\n  binds schema MissingSchema = "src/routing/schema.ts"::MissingSchemaExport\nenum RouteKind = direct | proxied\nrecord MissingSchema {\n  x: Int\n}\n`,
        },
      ]);
      const cfg = parseCanonConfig(`
[code_areas]
billing = ["src/billing/"]
[boundaries]
siblings_isolated = ["packages/packs/"]
only_in = [{ packages = ["@anthropic-ai/*"], folders = ["src/core/security/egress/"] }]
banned_calls = [{ folders = ["src/core/"], patterns = ["Date.now", "Math.random"] }]
`);
      const diags = tsTargetPlugin.analyzeBoundaries!({
        program: checked.program,
        config: cfg,
        workspaceRoot: '/virtual',
        files: [
          { path: 'src/routing/schema.ts', content: `import { z } from 'zod';\nexport const RouteKindSchema = z.enum(['direct', 'wrong']);\n` },
          { path: 'src/routing/router.ts', content: `import { send } from '../core/security/egress/client';\nimport { bill } from '../billing/charge';\nexport { send, bill };\n` },
          { path: 'src/billing/charge.ts', content: `import { RouteKind } from '../routing/schema';\nexport function check(k: string) {\n  if (k === RouteKind.direct || k === 'proxied') return 1;\n  return 0;\n}\n` },
          { path: 'packages/packs/slack/index.ts', content: `import { helper } from '../github/index';\nimport Anthropic from '@anthropic-ai/sdk';\nexport { helper, Anthropic };\n` },
          { path: 'packages/packs/github/index.ts', content: `export const helper = 1;\n` },
          { path: 'src/core/security/egress/client.ts', content: `import Anthropic from '@anthropic-ai/sdk';\nexport function now() {\n  const x = Date.now();\n  const y = Math.random();\n  return x + y;\n}\nexport { Anthropic };\n` },
        ],
      });
      const codes = new Set<string>(diags.map((d) => d.code));
      const e512s = diags.filter((d) => d.code === 'E512');
      return (
        ['E504', 'E505', 'E501', 'E502', 'E511', 'E512', 'E513'].every((code) => codes.has(code)) &&
        e512s.every((d) => d.file === 'packages/packs/slack/index.ts')
      );
    }

    case 'zod_chains_packs_root_bind_and_type_enum': {
      const checked = assertZeroErrors([
        {
          path: 'specs/routing.canon',
          content: `canon 0.8\narea routing\n  owns code "src/routing/"\n  owns enum RouteKind\n  binds schema RouteKind = "src/routing/schema.ts"::RouteKindSchema\nenum RouteKind = direct | proxied\n`,
        },
      ]);
      const cfg = parseCanonConfig(`
[boundaries]
siblings_isolated = ["packages/packs/"]
banned_calls = [{ folders = ["src/core/"], patterns = ["Date.now"] }]
`);
      const diags = tsTargetPlugin.analyzeBoundaries!({
        program: checked.program,
        config: cfg,
        workspaceRoot: '/virtual',
        files: [
          { path: 'src/routing/schema.ts', content: `import { z } from 'zod';\nconst RouteKindSchema = z.enum(['direct', 'bad'] as const).readonly();\nexport { RouteKindSchema };\n` },
          { path: 'packages/packs/index.ts', content: `export { ok } from './slack/index';\n` },
          { path: 'packages/packs/slack/index.ts', content: `export const ok = 1;\n` },
          { path: 'src/core/clock.ts', content: `export const getNow = Date.now.bind(Date);\n` },
          { path: 'src/other/unrelated.ts', content: `import type { RouteKind } from '../routing/schema';\nexport const fn = (err: { code: string }, r?: RouteKind) => err.code === 'direct';\n` },
        ],
      });
      return (
        diags.some((d) => d.code === 'E502' && d.message.includes('RouteKind')) &&
        !diags.some((d) => d.code === 'E511') &&
        diags.filter((d) => d.code === 'E513' && d.file === 'src/core/clock.ts').length === 1 &&
        !diags.some((d) => d.code === 'E505' && d.file === 'src/other/unrelated.ts')
      );
    }

    case 'require_template_tsconfig_and_relative_schema': {
      const checked = assertZeroErrors([
        { path: 'specs/payments.canon', content: `canon 0.8\narea payments\n  owns code "src/payments/"\n` },
        {
          path: 'specs/app.canon',
          content: `canon 0.8\narea app\n  owns code "src/app/"\n  binds schema Item = "../src/app/schema.ts"::ItemSchema\n  binds schema Escaped = "../../outside/bad.ts"::EscapedSchema\nrecord Item { id: Int }\nrecord Escaped { id: Int }\n`,
        },
      ]);
      const diags = tsTargetPlugin.analyzeBoundaries!({
        program: checked.program,
        config: parseCanonConfig(''),
        workspaceRoot: '/virtual-root',
        files: [
          { path: 'tsconfig.json', content: JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@pay/*': ['src/payments/*'] } } }) },
          { path: 'src/payments/pay.ts', content: 'export const p = 1;\n' },
          { path: 'src/app/a.ts', content: "import x = require('../payments/pay');\nconst y = import(`../payments/pay`);\nimport { p } from '@pay/pay';\nexport { x, y, p };\n" },
          { path: 'src/app/schema.ts', content: 'import { z } from "zod";\nexport const ItemSchema = z.object({ id: z.number() });\n' },
        ],
      });
      const e501s = diags.filter((d) => d.code === 'E501');
      return diags.filter((d) => d.code === 'E504').length === 3 && e501s.length === 1 && e501s[0]!.message.includes('outside/bad.ts');
    }

    case 'union_only_in_fs_shadow_switch_import_type_export_star': {
      const checked = assertZeroErrors([
        { path: '/virtual/specs/payments.canon', content: `canon 0.8\narea payments\n  owns code "src/payments/"\n` },
        {
          path: '/virtual/specs/app.canon',
          content: `canon 0.8
area app
  owns code "src/app/"
  owns enum StatusKind
  binds schema StatusKind = "../src/app/schema/index.ts"::StatusKindSchema
  binds schema User = "../src/app/schema/index.ts"::UserSchema
  binds schema PartialUser = "../src/app/schema/index.ts"::PartialUserSchema
enum StatusKind = ok | error
record User { id: Int name: String role: String }
record PartialUser { id: Int name: String }
`,
        },
      ]);
      const cfg = parseCanonConfig(`
[boundaries]
only_in = [
  { packages = ["@acme/*", "node:fs"], folders = ["src/a/"] },
  { packages = ["@acme/*"], folders = ["src/b/"] },
]
banned_calls = [{ folders = ["src/app/"], patterns = ["Date.now", "Math.random"] }]
`);
      const diags = tsTargetPlugin.analyzeBoundaries!({
        program: checked.program,
        config: cfg,
        workspaceRoot: '/virtual',
        files: [
          { path: 'src/b/allowed.ts', content: `import { x } from '@acme/sdk';\nexport { x };\n` },
          { path: 'src/c/bad_pkg.ts', content: `import { x } from '@acme/sdk';\nimport fs from 'fs';\nexport { x, fs };\n` },
          { path: 'src/a/ok_fs.ts', content: `import fs from 'node:fs/promises';\nexport { fs };\n` },
          {
            path: 'src/app/calls.ts',
            content: `export function badCalls() {\n  const a = Date['now']();\n  const b = globalThis.Math['random']();\n  const { now } = Date;\n  const c = now();\n  const fn = Date.now;\n  const d = fn();\n  return a + b + c + d;\n}\nexport function shadowedCall(Date: { now(): number }) {\n  return Date.now();\n}\n`,
          },
          {
            path: 'src/other/switch.ts',
            content: `export function describeResult(status: string) {\n  switch (status) {\n    case 'ok': return 1;\n    case 'error': return 2;\n    case 'timeout': return 3;\n    default: return 0;\n  }\n}\n`,
          },
          { path: 'src/app/type_import.ts', content: `export type PayRef = import('../payments/pay').Pay;\n` },
          { path: 'src/payments/pay.ts', content: `export interface Pay { id: string }\n` },
          { path: 'src/app/schema/index.ts', content: `export * from './sub';\n` },
          {
            path: 'src/app/schema/sub.ts',
            content: `import { z } from 'zod';\nexport const StatusKindSchema = z.enum(['ok', 'error']);\nconst BaseSchema = z.object({ id: z.number(), secret: z.string() });\nconst ExtraSchema = z.object({ role: z.string() });\nexport const UserSchema = BaseSchema.extend({ name: z.string() }).merge(ExtraSchema).omit({ secret: true }).readonly().describe('user');\nexport const PartialUserSchema = BaseSchema.pick({ id: true }).extend({ wrong: z.string() }).partial();\n`,
          },
        ],
      });
      const e513Calls = diags.filter((d) => d.code === 'E513' && d.file === 'src/app/calls.ts');
      const e502s = diags.filter((d) => d.code === 'E502');
      return (
        diags.filter((d) => d.code === 'E512' && d.file === 'src/b/allowed.ts').length === 0 &&
        diags.filter((d) => d.code === 'E512' && d.file === 'src/a/ok_fs.ts').length === 0 &&
        diags.filter((d) => d.code === 'E512' && d.file === 'src/c/bad_pkg.ts').length === 2 &&
        e513Calls.length >= 4 &&
        !e513Calls.some((d) => d.span.start.line >= 10) &&
        !diags.some((d) => d.code === 'E505' && d.file === 'src/other/switch.ts') &&
        diags.some((d) => d.code === 'E504' && d.file === 'src/app/type_import.ts') &&
        !diags.some((d) => d.code === 'E501') &&
        e502s.length === 1 &&
        e502s[0]!.message.includes('PartialUser')
      );
    }

    case 'virtual_lib_unwrap_lexical_scope_alias_computed': {
      const checked = assertZeroErrors([
        {
          path: 'specs/routing.canon',
          content: `canon 0.8\narea routing\n  owns code "src/routing/"\n  owns enum RouteKind\n  binds schema RouteKind = "src/routing/schema.ts"::RouteKindSchema\nenum RouteKind = direct | proxied\n`,
        },
      ]);
      const cfg = parseCanonConfig(`[boundaries]\nbanned_calls = [{ folders = ["src/app/"], patterns = ["Date.now"] }]\n`);
      const diags = tsTargetPlugin.analyzeBoundaries!({
        program: checked.program,
        config: cfg,
        workspaceRoot: '/virtual-lib-test',
        files: [
          { path: 'tsconfig.json', content: JSON.stringify({ compilerOptions: { strict: true, lib: ['ES2023'] } }) },
          { path: 'src/routing/statuses.ts', content: `export const IMPORTED_STATUSES = ['direct', 'stale'] as const;\n` },
          {
            path: 'src/routing/schema.ts',
            content: `import { z } from 'zod';\nimport { IMPORTED_STATUSES } from './statuses';\nexport type RouteKind = 'direct' | 'proxied';\nexport const RouteKind = { direct: 'direct', proxied: 'proxied' } as const;\nexport const RouteKindSchema = z.enum(IMPORTED_STATUSES);\n`,
          },
          {
            path: 'src/app/containers.ts',
            content: `import type { RouteKind } from '../routing/schema';\nexport async function checkContainers(routes: Array<RouteKind>, map: Readonly<Record<string, RouteKind>>, getRoute: () => Promise<RouteKind>) {\n  let count = 0;\n  if (routes[0] === 'direct') count++;\n  if (map['main'] === 'proxied') count++;\n  const awaited = await getRoute();\n  if (awaited === 'direct') count++;\n  return count;\n}\n`,
          },
          {
            path: 'src/app/scoping.ts',
            content: `import type { RouteKind } from '../routing/schema';\nexport function a(x: RouteKind) { return x; }\nexport function b(x: string) { if (x === 'direct') return 1; return 0; }\n`,
          },
          {
            path: 'src/app/aliased_enum.ts',
            content: `import { RouteKind as RK } from '../routing/schema';\nexport function isDirect(v: string) { return v === RK.direct; }\n`,
          },
          {
            path: 'src/app/computed_ban.ts',
            content: `const { ['now']: f } = Date;\nexport const ts = f();\n`,
          },
        ],
      });
      const e502s = diags.filter((d) => d.code === 'E502');
      const computedE513 = diags.filter((d) => d.code === 'E513' && d.file === 'src/app/computed_ban.ts');
      return (
        diags.filter((d) => d.code === 'E505' && d.file === 'src/app/containers.ts').length === 3 &&
        !diags.some((d) => d.code === 'E505' && d.file === 'src/app/scoping.ts') &&
        diags.filter((d) => d.code === 'E505' && d.file === 'src/app/aliased_enum.ts').length === 1 &&
        e502s.length === 1 &&
        e502s[0]!.message.includes('proxied') &&
        e502s[0]!.message.includes('stale') &&
        computedE513.length >= 1 &&
        computedE513.every((d) => d.message.includes('Date.now'))
      );
    }

    case 'one_variant_z_literal': {
      const checked = assertZeroErrors([
        {
          path: 'specs/egress.canon',
          content: `canon 0.8\narea egress\n  binds schema WarningCode = "../src/types.ts"::WarningCodeSchema\n  binds schema EgressWarning = "../src/types.ts"::EgressWarningSchema\nenum WarningCode = secret_detected\nrecord EgressWarning { code: WarningCode, detail: String }\n`,
        },
      ]);
      const okTs = `import { z } from 'zod';\nexport const WarningCodeSchema = z.literal('secret_detected');\nexport const EgressWarningSchema = z.object({ code: z.literal('secret_detected'), detail: z.string() });\n`;
      const badTs = `import { z } from 'zod';\nexport const WarningCodeSchema = z.literal('wrong_code');\nexport const EgressWarningSchema = z.object({ code: z.literal(42), detail: z.string() });\n`;
      const ok = tsTargetPlugin.analyzeBoundaries!({ program: checked.program, config: DEFAULT_CANON_CONFIG, workspaceRoot: '/v', files: [{ path: 'src/types.ts', content: okTs }] });
      const bad = tsTargetPlugin.analyzeBoundaries!({ program: checked.program, config: DEFAULT_CANON_CONFIG, workspaceRoot: '/v', files: [{ path: 'src/types.ts', content: badTs }] });
      return ok.length === 0 && bad.filter((d) => d.code === 'E502').length === 2;
    }

    case 'horizontal_core_globs': {
      const checked = checkSpecSources([
        { path: 'specs/shared.canon', content: `canon 0.8\narea shared\n  owns code "src/shared/"\n  owns enum FilingMode\nenum FilingMode = quick | full\n` },
        { path: 'specs/core.canon', content: `canon 0.8\narea core\n  owns code "src/core/"\n  imports only shared\n` },
        { path: 'specs/filing.canon', content: `canon 0.8\narea filing\n  owns code "src/filing/", "src/core/commands/file_*.ts", "src/core/**/filing*.ts"\n  imports only shared\nuse shared::FilingMode\n` },
      ]);
      const diags = tsTargetPlugin.analyzeBoundaries!({
        program: checked.program,
        config: DEFAULT_CANON_CONFIG,
        workspaceRoot: ROOT,
        files: [
          { path: 'src/shared/types.ts', content: "export type FilingMode = 'quick' | 'full';\n" },
          { path: 'src/core/commands/file_answer.ts', content: "import type { FilingMode } from '../../shared/types.ts';\nexport function ans(m: FilingMode) { return m === 'quick' ? 1 : 2; }\n" },
          { path: 'src/core/reads/filing_idx.ts', content: 'export const FILING_OK = true;\n' },
          { path: 'src/core/commands/other_core.ts', content: 'export const CORE_ONLY = 42;\n' },
          { path: 'src/filing/service.ts', content: "import { ans } from '../core/commands/file_answer.ts';\nimport { FILING_OK } from '../core/reads/filing_idx.ts';\nimport { CORE_ONLY } from '../core/commands/other_core.ts';\nexport const out = { ans, FILING_OK, CORE_ONLY };\n" },
        ],
      });
      const e504s = diags.filter((d) => d.code === 'E504');
      const e505s = diags.filter((d) => d.code === 'E505');
      return e504s.length === 1 && e504s[0]!.message.includes('other_core') && e504s[0]!.message.includes('filing') && e505s.length === 1 && e505s[0]!.file === 'src/core/commands/file_answer.ts';
    }

    default:
      throw new Error(`Unknown TsBoundaryCase "${c}"`);
  }
}

function evalTsHygieneCase(c: string): boolean {
  const emptyProg = checkSpecSources([]).program;
  switch (c) {
    case 'line_limits_and_posix_eof': {
      const cfg = parseCanonConfig(`[hygiene]\nmax_code_lines = 3\nmax_test_lines = 4\n`);
      const diags = tsTargetPlugin.analyzeHygiene!({
        program: emptyProg,
        config: cfg,
        workspaceRoot: '/virtual-root',
        files: [
          { path: 'src/routing/three_lines.ts', content: 'const a = 1;\nconst b = 2;\nexport { a, b };\n' },
          { path: 'src/routing/four_lines.ts', content: 'const a = 1;\nconst b = 2;\nconst c = 3;\nexport { a, b, c };\n' },
          { path: 'tests/long.ts', content: 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n' },
          { path: 'src/a/__tests__/big.test.ts', content: 'const v1 = 1;\nconst v2 = 2;\nconst v3 = 3;\nconst v4 = 4;\nconst v5 = 5;\n' },
        ],
      });
      return (
        !diags.some((d) => d.file === 'src/routing/three_lines.ts') &&
        diags.some((d) => d.file === 'src/routing/four_lines.ts' && d.code === 'W514') &&
        !diags.some((d) => d.file === 'tests/long.ts') &&
        diags.some((d) => d.file === 'src/a/__tests__/big.test.ts' && d.code === 'W514')
      );
    }

    case 'surface_delta_and_export_brace': {
      const delta1 = tsTargetPlugin.analyzeCodeSurface!({
        program: emptyProg,
        config: parseCanonConfig(''),
        baseRef: 'origin/main',
        changedFiles: [
          {
            path: 'src/db/schema.ts',
            baseContent: 'export type OldType = string;\n',
            headContent: `export type OldType = string;\nexport interface AuditEntry { id: string; }\nexport const usersTable = pgTable('users', {});\nexport function badFn(x: any) {\n  try { return x; } catch {}\n}\n`,
          },
          {
            path: 'src/surface.ts',
            baseContent: '',
            headContent: `const LocalFn = () => 1;\nconst txt = "// @ts-ignore";\n// @ts-nocheck\nexport { LocalFn, txt };\n`,
          },
        ],
      });
      return (
        delta1.newTypes.join(',') === 'src/db/schema.ts::AuditEntry' &&
        delta1.newTables.join(',') === 'src/db/schema.ts::usersTable' &&
        delta1.newExports.includes('src/db/schema.ts::badFn') &&
        delta1.newExports.includes('src/surface.ts::LocalFn') &&
        delta1.newExports.includes('src/surface.ts::txt') &&
        delta1.warnings.some((w) => w.includes('explicit "any"')) &&
        delta1.warnings.some((w) => w.includes('empty catch')) &&
        delta1.warnings.filter((w) => w.startsWith('src/surface.ts:')).every((w) => w.includes('@ts-nocheck'))
      );
    }

    case 'diff_smells_against_base_and_template': {
      const delta = tsTargetPlugin.analyzeCodeSurface!({
        program: emptyProg,
        config: parseCanonConfig(''),
        baseRef: 'origin/main',
        changedFiles: [
          {
            path: 'src/existing.ts',
            baseContent: `export function keep(x: any) {\n  return x;\n}\n`,
            headContent: `// shifted down\nexport function keep(x: any) {\n  return x;\n}\nexport function brandNew() {\n  const s = \`ok \${1}\n// @ts-ignore\`;\n  return s;\n}\n`,
          },
          {
            path: 'src/added_smell.ts',
            baseContent: `export function a(x: any) { return x; }\n`,
            headContent: `export function a(x: any) { return x; }\nexport function b(y: any) { return y; }\n`,
          },
        ],
      });
      const addedWarns = delta.warnings.filter((w) => w.startsWith('src/added_smell.ts:'));
      return (
        !delta.warnings.some((w) => w.startsWith('src/existing.ts:')) &&
        addedWarns.length === 1 &&
        addedWarns[0]!.includes('explicit "any"')
      );
    }

    case 'ast_skeleton_4500_scaling_and_w515_allowlist': {
      const bigSkels = [];
      for (let i = 0; i < 4500; i++) {
        const extra = Array.from({ length: (i % 15) + 1 }, (_, k) => `acc += x * ${k + 1} + ${i};`).join('\n');
        const code = `export function fn_${i}(x: number): number { let acc = 0; if (x > 0) { ${extra} } return acc; }`;
        bigSkels.push(...extractFunctionSkeletons(`src/m${i % 20}.ts`, code, 15));
      }
      const twinA = extractFunctionSkeletons('src/a.ts', 'export function cloneOne(xs: number[]): number { let s = 0; for (const x of xs) { if (x > 1) { s += x * 2; } } return s; }', 15)[0]!;
      const twinB = extractFunctionSkeletons('src/b.ts', 'export function cloneTwo(ys: number[]): number { let t = 0; for (const y of ys) { if (y > 1) { t += y * 2; } } return t; }', 15)[0]!;
      bigSkels.push(twinA, twinB);
      const t0 = performance.now();
      const pairs = findSimilarFunctionPairs(bigSkels, { minNodes: 15, minSimilarity: 1.0 });
      const ms = performance.now() - t0;
      const filtered = findSimilarFunctionPairs([twinA, twinB], { minNodes: 15, minSimilarity: 1.0, allowlist: ['cloneOne|cloneTwo'] });
      const cfg = { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, min_clone_nodes: 20, clone_allowlist: [] as string[] } };
      const w515 = tsTargetPlugin.analyzeHygiene!({
        program: emptyProg,
        config: cfg,
        workspaceRoot: '/v',
        files: [
          { path: 'src/a.ts', content: 'export function cloneOne(xs: number[]): number { let s = 0; for (const x of xs) { if (x > 1) { s += x * 2; } } return s; }' },
          { path: 'src/b.ts', content: 'export function cloneTwo(ys: number[]): number { let t = 0; for (const y of ys) { if (y > 1) { t += y * 2; } } return t; }' },
        ],
      });
      const diffDelta = tsTargetPlugin.analyzeCodeSurface!({
        program: emptyProg,
        config: cfg,
        baseRef: 'origin/main',
        changedFiles: [{ path: 'src/new_feature.ts', baseContent: '', headContent: 'export function addedHelper(items: number[]): number { let sum = 0; for (const item of items) { if (item > 1) { sum += item * 2; } } return sum; }\n' }],
        workspaceFiles: [{ path: 'src/existing.ts', content: 'export function existingHelper(vals: number[]): number { let total = 0; for (const val of vals) { if (val > 1) { total += val * 2; } } return total; }\n' }],
      });
      return (
        ms < 1000 &&
        pairs.some((p) => (p.a.name === 'cloneOne' && p.b.name === 'cloneTwo') || (p.a.name === 'cloneTwo' && p.b.name === 'cloneOne')) &&
        filtered.length === 0 &&
        w515.some((d) => d.code === 'W515') &&
        diffDelta.warnings.some((w) => w.includes('AST-similar') && w.includes('addedHelper') && w.includes('existingHelper'))
      );
    }

    case 'ts_w515_grouping_200_and_allowlist': {
      const files = Array.from({ length: 200 }, (_, i) => ({
        path: `src/f${i}.ts`,
        content: `export function f${i}(items: number[]): number { let total = 0; for (const x of items) { if (x > 0) total += x * 2; } return total; }\n`,
      }));
      const cfg = { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, min_clone_nodes: 20 } };
      const w515 = tsTargetPlugin.analyzeHygiene!({ program: emptyProg, config: cfg, workspaceRoot: ROOT, files }).filter((d) => d.code === 'W515');
      const triadFiles = ['anchorFn', 'peerFn', 'thirdFn'].map((name, i) => ({
        path: `src/f_${i}.ts`,
        content: `export function ${name}(xs: number[]): number { let acc = 0; for (const x of xs) { if (x > 1) { acc += x * 2; } } return acc; }\n`,
      }));
      for (const allowed of ['anchorFn|thirdFn', 'anchorFn|peerFn']) {
        const diags = tsTargetPlugin.analyzeHygiene!({
          program: emptyProg,
          config: { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, min_clone_nodes: 15, clone_allowlist: [allowed] } },
          workspaceRoot: '/virtual',
          files: triadFiles,
        });
        const msgs = diags.filter((d) => d.code === 'W515').map((d) => d.message).join('\n');
        if (!msgs.includes('peerFn') || !msgs.includes('thirdFn') || msgs.includes(`"anchorFn" in "src/f_0.ts:1" matches "${allowed.split('|')[1]}"`)) {
          return false;
        }
      }
      return w515.length === 1 && w515[0]!.message.includes('200 occurrences');
    }

    case 'python_w515_grouping_50_and_allowlist': {
      const body = (name: string) => `def ${name}(xs):\n    acc = 0\n    for x in xs:\n        if x > 1:\n            acc += x * 2\n    return acc\n`;
      const files = Array.from({ length: 50 }, (_, i) => ({ path: `src/p_${i}.py`, content: body(`clone_py_${i}`) }));
      const triad = ['anchor_fn', 'peer_fn', 'third_fn'].map((name, i) => ({ path: `src/p_${i}.py`, content: body(name) }));
      return withTempWorkspace('py-w515', { 'canon.toml': '[project]\ntarget = "python"\n[hygiene]\nmin_clone_nodes = 15\n' }, (pyDir) => {
        const pyW515 = pythonTargetPlugin
          .analyzeHygiene!({
            program: emptyProg,
            config: parseCanonConfig('[project]\ntarget = "python"\n[hygiene]\nmin_clone_nodes = 15\n'),
            workspaceRoot: pyDir,
            files,
          })
          .filter((d) => d.code === 'W515');
        if (pyW515.length !== 1 || !pyW515[0]!.message.includes('50 occurrences')) return false;
        for (const allowed of ['anchor_fn|third_fn', 'anchor_fn|peer_fn']) {
          const pyDiags = pythonTargetPlugin.analyzeHygiene!({
            program: emptyProg,
            config: parseCanonConfig(`[project]\ntarget = "python"\n[hygiene]\nmin_clone_nodes = 15\nclone_allowlist = ["${allowed}"]\n`),
            workspaceRoot: pyDir,
            files: triad,
          });
          const msgs = pyDiags.filter((d) => d.code === 'W515').map((d) => d.message).join('\n');
          if (!msgs.includes('peer_fn') || !msgs.includes('third_fn') || msgs.includes(`"anchor_fn" in "src/p_0.py:1" matches "${allowed.split('|')[1]}"`)) {
            return false;
          }
        }
        return true;
      });
    }

    default:
      throw new Error(`Unknown TsHygieneCase "${c}"`);
  }
}

/** Memoized TS/Python target boundary probe bound by `canon_targets::live_ts_boundary_case`. */
export const liveTsBoundaryCase = createMemoProbe(evalTsBoundaryCase);

/** Memoized TS/Python target hygiene probe bound by `canon_targets::live_ts_hygiene_case`. */
export const liveTsHygieneCase = createMemoProbe(evalTsHygieneCase);
