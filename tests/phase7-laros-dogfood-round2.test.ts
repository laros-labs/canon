import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_CANON_CONFIG,
  checkProgram,
  format,
  parse,
  parseAstCodecOpts,
  parseCanonConfig,
  resolveWireMemberName,
} from '../src/core/index.ts';
import { tsTargetPlugin } from '../src/targets/ts/index.ts';
import { canonValueToWire, wireToCanonValue } from '../src/targets/ts/codec-marshal.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI_TS = join(ROOT, 'src/cli/bin.ts');
const CLI_DIST = join(ROOT, 'dist/cli/bin.js');
const tempDirs: string[] = [];

const OFFLINE_ZOD_SHIM = `const wrap = (fn) => ({
  safeParse(v) { const e = fn(v); return e === null ? { success: true, data: v } : { success: false, error: { message: e } }; },
  nullable() { return wrap((v) => (v === null ? null : v === undefined ? 'Expected non-undefined' : fn(v))); },
  optional() { return wrap((v) => (v === undefined ? null : v === null ? 'Expected non-null' : fn(v))); },
  nullish() { return wrap((v) => (v == null ? null : fn(v))); },
});
export const z = {
  string: () => wrap((v) => (typeof v === 'string' ? null : 'Expected string')),
  boolean: () => wrap((v) => (typeof v === 'boolean' ? null : 'Expected boolean')),
  enum: (vals) => wrap((v) => (typeof v === 'string' && vals.includes(v) ? null : 'Expected one of ' + vals.join(','))),
  array: (item) => wrap((v) => (!Array.isArray(v) ? 'Expected array' : v.map((x) => item.safeParse(x)).find((r) => !r.success)?.error.message ?? null)),
  object: (shape) => wrap((v) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'Expected object';
    for (const [k, s] of Object.entries(shape)) {
      const r = s.safeParse(v[k]);
      if (!r.success) return k + ': ' + r.error.message;
    }
    return null;
  }),
};
`;

function makeWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-laros-r2-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  const nm = join(dir, 'node_modules');
  mkdirSync(nm, { recursive: true });
  for (const entry of readdirSync(join(ROOT, 'node_modules'))) {
    const dst = join(nm, entry);
    if (!existsSync(dst)) symlinkSync(join(ROOT, 'node_modules', entry), dst);
  }
  if (!existsSync(join(nm, 'zod'))) {
    mkdirSync(join(nm, 'zod'), { recursive: true });
    writeFileSync(
      join(nm, 'zod/package.json'),
      JSON.stringify({ name: 'zod', version: '3.23.8', type: 'module', exports: './index.js' }),
      'utf8',
    );
    writeFileSync(join(nm, 'zod/index.js'), OFFLINE_ZOD_SHIM, 'utf8');
  }
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }
});

describe('Phase 7 Laros Round-2 Dogfooding Fixes', () => {
  test('1. sweep accepts String? (Option<String>) and refined String? parameters without E205', () => {
    const src = `canon 1.0

area retry_header
  binds fn retry_after_ms(header: String?, now_ms: Int) -> Int? = "./retry.ts"::retryAfterMs

type ShortHdr = String(len: 1..32)

rule parse_opt(header: ShortHdr?) -> Bool because "Check refined optional string." =
  match header {
    | none => true
    | some(let s) => len(s) >= 1
  }

sweep opt_retry on retry_after_ms because "Exercise optional Retry-After header." {
  seeds ["60"]
  axes [separators, unicode_forms]
  must_stay ["60"]
  expect (seed, variant, out): true
}

sweep opt_rule on parse_opt because "Exercise refined String? rule." {
  seeds ["60"]
  axes [separators]
  must_stay ["60"]
  expect (seed, variant, out): out
}
`;
    const p = parse(src, 'specs/retry_header.canon');
    expect(p.diagnostics).toEqual([]);
    const res = checkProgram([{ file: 'specs/retry_header.canon', ast: p.ast! }]);
    expect(res.diagnostics).toEqual([]);
  });

  test('2. enum/lattice wire-name remapping works in with { variants: { ... } }, formatter, Zod check, E505, and binds fn marshal', () => {
    const src = `canon 1.0

area reasons
  owns code "src/"
  owns enum NotAvailableReason
  binds schema NotAvailableReason = "../src/reasons.ts"::NotAvailableReasonSchema
    with { variants: { private_needs_allow_private: "private_needs_allowPrivate" } }
  binds fn normalize_reason(r: NotAvailableReason) -> NotAvailableReason = "../src/reasons.ts"::normalizeReason
    with { variants: { private_needs_allow_private: "private_needs_allowPrivate" } }

enum NotAvailableReason =
  secret
  | private_needs_allow_private
  | type_not_allowed

law reason_roundtrip [pure] because "Remapped wire names roundtrip." {
  for any r: NotAvailableReason:
    normalize_reason(r) == r
}
`;
    const parsed = parse(src, 'specs/reasons.canon');
    expect(parsed.diagnostics).toEqual([]);
    const formatted = format(parsed.ast!);
    expect(parse(formatted, 'specs/reasons.canon').diagnostics).toEqual([]);

    const reasonsTs = `import { z } from 'zod';
export const NotAvailableReasonSchema = z.enum(['secret', 'private_needs_allowPrivate', 'type_not_allowed']);
export function normalizeReason(r: 'secret' | 'private_needs_allowPrivate' | 'type_not_allowed') {
  if (r !== 'secret' && r !== 'private_needs_allowPrivate' && r !== 'type_not_allowed') {
    throw new Error('Unexpected wire literal: ' + String(r));
  }
  return r;
}
`;
    const foreignTs = `export function leakSwitch(r: 'secret' | 'private_needs_allowPrivate' | 'type_not_allowed') {
  switch (r) {
    case 'secret': return 1;
    case 'private_needs_allowPrivate': return 2;
    case 'type_not_allowed': return 3;
  }
}
`;
    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n\n[verification]\nfc_runs = 12\nfc_max_steps = 6\n`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' } }),
      'specs/reasons.canon': src,
      'src/reasons.ts': reasonsTs,
      'other/foreign.ts': foreignTs,
    });

    const chk = checkProgram([{ file: 'specs/reasons.canon', ast: parsed.ast! }]);
    expect(chk.diagnostics).toEqual([]);
    const area = chk.program.areas.get('reasons')!;
    const reasonType = area.types.get('NotAvailableReason')!.semType;
    const schemaClause = area.header.clauses.find(c => c.kind === 'binds_schema');
    const opts = parseAstCodecOpts((schemaClause as { codecOpts?: Parameters<typeof parseAstCodecOpts>[0] })?.codecOpts);
    expect(resolveWireMemberName('private_needs_allow_private', opts)).toBe('private_needs_allowPrivate');
    const wire = canonValueToWire(
      { kind: 'enum', area: 'reasons', name: 'NotAvailableReason', member: 'private_needs_allow_private', ordinal: 1 },
      reasonType,
      opts,
      area,
      chk.program,
    );
    expect(wire).toBe('private_needs_allowPrivate');
    expect(wireToCanonValue('private_needs_allowPrivate', reasonType, opts, area, chk.program)).toEqual({
      kind: 'enum',
      area: 'reasons',
      name: 'NotAvailableReason',
      member: 'private_needs_allow_private',
      ordinal: 1,
    });

    const bDiags = tsTargetPlugin.analyzeBoundaries!({
      program: chk.program,
      config: DEFAULT_CANON_CONFIG,
      workspaceRoot: dir,
      files: [
        { path: 'src/reasons.ts', content: reasonsTs },
        { path: 'other/foreign.ts', content: foreignTs },
      ],
    });
    expect(bDiags.some(d => d.code === 'E502')).toBe(false);
    expect(bDiags.filter(d => d.code === 'E505' && d.file === 'other/foreign.ts').length).toBeGreaterThanOrEqual(3);

    rmSync(join(dir, 'other'), { recursive: true, force: true });
    const cliTest = spawnSync(process.execPath, [CLI_TS, 'test', '--json'], { cwd: dir, encoding: 'utf8' });
    expect(cliTest.status).toBe(0);
    expect(JSON.parse(cliTest.stdout)).toEqual({ ok: true, diagnostics: [] });
  });

  test('3. per-field option overrides (null vs undefined vs omit vs nullish) handle mixed fields in AccessSubject/VaultRow', () => {
    const src = `canon 1.0

area mixed_opts
  binds schema AccessSubject = "../src/subject.ts"::AccessSubjectSchema
    with {
      field_case: "camel",
      option: { token_id: "null", allowed_types: "undefined", extra_tag: "omit" }
    }
  binds fn echo_subject(s: AccessSubject) -> AccessSubject = "../src/subject.ts"::echoSubject
    with {
      field_case: "camel",
      option: "null",
      field_options: { allowed_types: "undefined", extra_tag: "omit" }
    }

record AccessSubject {
  token_id: String?,
  allowed_types: List<String>?,
  extra_tag: String?,
}

law subject_roundtrip [pure] because "Per-field null/undefined/omit preserves Canon semantics." {
  for any s: AccessSubject:
    echo_subject(s) == s
}
`;
    const subjectTs = `import { z } from 'zod';
export const AccessSubjectSchema = z.object({
  tokenId: z.string().nullable(),
  allowedTypes: z.array(z.string()).optional(),
  extraTag: z.string().optional(),
});
export function echoSubject(s: { tokenId: string | null; allowedTypes?: string[]; extraTag?: string }) {
  if (s.tokenId === undefined) throw new Error('tokenId must be string | null, never undefined');
  if ('allowedTypes' in s && s.allowedTypes === null) throw new Error('allowedTypes must be string[] | undefined, never null');
  if (s.extraTag === null || ('extraTag' in s && s.extraTag === undefined)) {
    throw new Error('extraTag must be omitted when none');
  }
  return s;
}
`;
    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n\n[verification]\nfc_runs = 15\nfc_max_steps = 6\n`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' } }),
      'specs/mixed_opts.canon': src,
      'src/subject.ts': subjectTs,
    });
    const parsed = parse(src, 'specs/mixed_opts.canon');
    expect(parsed.diagnostics).toEqual([]);
    const chk = checkProgram([{ file: 'specs/mixed_opts.canon', ast: parsed.ast! }]);
    expect(chk.diagnostics).toEqual([]);
    const area = chk.program.areas.get('mixed_opts')!;
    const subjT = area.types.get('AccessSubject')!.semType;
    const fnClause = area.header.clauses.find(c => c.kind === 'binds_fn');
    const opts = parseAstCodecOpts((fnClause as { codecOpts?: Parameters<typeof parseAstCodecOpts>[0] })?.codecOpts);
    const wireNone = canonValueToWire(
      {
        kind: 'record',
        typeName: 'AccessSubject',
        fields: [
          { name: 'token_id', value: { kind: 'option', value: null } },
          { name: 'allowed_types', value: { kind: 'option', value: null } },
          { name: 'extra_tag', value: { kind: 'option', value: null } },
        ],
      },
      subjT,
      opts,
      area,
      chk.program,
    ) as Record<string, unknown>;
    expect(wireNone.tokenId).toBeNull();
    expect('allowedTypes' in wireNone).toBe(true);
    expect(wireNone.allowedTypes).toBeUndefined();
    expect('extraTag' in wireNone).toBe(false);

    const cliCheck = spawnSync(process.execPath, [CLI_TS, 'check', '--json'], { cwd: dir, encoding: 'utf8' });
    expect(cliCheck.status).toBe(0);
    expect(JSON.parse(cliCheck.stdout)).toEqual([]);

    const cliTest = spawnSync(process.execPath, [CLI_TS, 'test', '--json'], { cwd: dir, encoding: 'utf8' });
    expect(cliTest.status).toBe(0);
    expect(JSON.parse(cliTest.stdout)).toEqual({ ok: true, diagnostics: [] });
  });

  test('4. multi-tsconfig in canon.toml + sub-package #services/* imports work in check and test', () => {
    const doorCanon = `canon 1.0

area door
  binds schema DoorPayload = "#services/schema"::DoorPayloadSchema
    with { field_case: "camel" }
  binds fn handle_door(p: DoorPayload) -> Bool = "shells/server/src/door.ts"::handleDoor
    with { field_case: "camel" }

record DoorPayload {
  request_id: String,
  ok_flag: Bool,
}

law door_ok_matches [pure] because "Bound server shell fn uses #services import." {
  for any p: DoorPayload:
    handle_door(p) == p.ok_flag
}
`;
    const cfg = parseCanonConfig(
      `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n[targets.typescript]\ntsx = "a"\n`.replace(
        'tsx = "a"\n',
        'tsconfig = ["tsconfig.json", "shells/server/tsconfig.json"]\n',
      ),
    );
    expect(cfg.targets.typescript?.tsconfig).toEqual(['tsconfig.json', 'shells/server/tsconfig.json']);

    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n\n[targets.typescript]\ntsconfig = ["tsconfig.json", "shells/server/tsconfig.json"]\n\n[verification]\nfc_runs = 10\nfc_max_steps = 5\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' },
        include: ['src'],
      }),
      'shells/server/tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          paths: { '#services/*': ['./src/services/*'] },
        },
        include: ['src'],
      }),
      'shells/server/src/services/schema.ts': `import { z } from 'zod';
export const DoorPayloadSchema = z.object({ requestId: z.string(), okFlag: z.boolean() });
export function checkFlag(ok: boolean): boolean { return ok; }
`,
      'shells/server/src/door.ts': `import { checkFlag } from '#services/schema';
export function handleDoor(p: { requestId: string; okFlag: boolean }): boolean {
  return checkFlag(p.okFlag);
}
`,
      'src/root.ts': 'export const ROOT_TAG = 1;\n',
      'specs/door.canon': doorCanon,
    });

    const bunCheck = spawnSync(process.execPath, [CLI_TS, 'check', '--json'], { cwd: dir, encoding: 'utf8' });
    expect(bunCheck.status).toBe(0);
    expect(JSON.parse(bunCheck.stdout)).toEqual([]);

    const bunTest = spawnSync(process.execPath, [CLI_TS, 'test', '--json'], { cwd: dir, encoding: 'utf8' });
    expect(bunTest.status).toBe(0);
    expect(JSON.parse(bunTest.stdout)).toEqual({ ok: true, diagnostics: [] });

    const autoDir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n\n[verification]\nfc_runs = 6\nfc_max_steps = 4\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' },
        include: ['src'],
      }),
      'shells/server/package.json': JSON.stringify({
        name: 'door-shell',
        type: 'module',
        imports: { '#services/*': './src/services/*.ts' },
      }),
      'shells/server/tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' },
      }),
      'shells/server/src/services/schema.ts': `export function checkFlag(ok: boolean): boolean { return ok; }\n`,
      'shells/server/src/door.ts': `import { checkFlag } from '#services/schema';
export function handleDoor(p: { okFlag: boolean }): boolean { return checkFlag(p.okFlag); }
`,
      'specs/auto_door.canon': `canon 1.0

area auto_door
  binds fn handle_door(p: DoorPayload) -> Bool = "shells/server/src/door.ts"::handleDoor
    with { field_case: "camel" }

record DoorPayload {
  ok_flag: Bool,
}

law auto_door_ok [pure] because "Auto nearest tsconfig + package.json #imports work without explicit tsconfig array." {
  for any p: DoorPayload:
    handle_door(p) == p.ok_flag
}
`,
    });
    const autoCheck = spawnSync(process.execPath, [CLI_TS, 'check', '--json'], { cwd: autoDir, encoding: 'utf8' });
    expect(autoCheck.status).toBe(0);
    expect(JSON.parse(autoCheck.stdout)).toEqual([]);
    const autoTest = spawnSync(process.execPath, [CLI_TS, 'test', '--json'], { cwd: autoDir, encoding: 'utf8' });
    expect(autoTest.status).toBe(0);
    expect(JSON.parse(autoTest.stdout)).toEqual({ ok: true, diagnostics: [] });
  });

  test('5. ?("...") holes parse inside if/then/else, match, and rule = bodies, fmt cleanly, fail without --draft, and pass test --draft', () => {
    const src = `canon 1.0

area draft_holes
  rule classify(flag: Bool, x: Int) -> Int because "Draft rule with conditional hole." =
    if flag then x + 1 else ?("decide fallback")

  law positive_when_true [pure] because "Non-hole branch is verified." {
    for any x: Int where x > 0:
      if true then classify(true, x) > 1 else classify(false, x) >= 0
  }
`;
    const parsed = parse(src, 'specs/draft_holes.canon');
    expect(parsed.diagnostics).toEqual([]);
    const formatted = format(parsed.ast!);
    expect(formatted).toContain('else ?("decide fallback")');
    expect(parse(formatted, 'specs/draft_holes.canon').diagnostics).toEqual([]);

    const strictChk = checkProgram([{ file: 'specs/draft_holes.canon', ast: parsed.ast! }], { draft: false });
    expect(strictChk.diagnostics.map(d => d.code)).toEqual(['E305']);
    const draftChk = checkProgram([{ file: 'specs/draft_holes.canon', ast: parsed.ast! }], { draft: true });
    expect(draftChk.diagnostics).toEqual([]);

    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n\n[verification]\nfc_runs = 10\nfc_max_steps = 5\n`,
      'specs/draft_holes.canon': formatted,
    });
    const cliDraftTest = spawnSync(process.execPath, [CLI_TS, 'test', '--draft', '--runs', '10'], { cwd: dir, encoding: 'utf8' });
    expect(cliDraftTest.status).toBe(0);
  });

  test('6. canon test reports actual fast-check evaluation run count for [pure] laws instead of 1', () => {
    const src = `canon 1.0

area arith_law
  law add_comm [pure] because "Int addition commutes." {
    for any x: Int, y: Int:
      x + y == y + x
  }
`;
    const dir = makeWorkspace({
      'canon.toml': `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n\n[verification]\nfc_runs = 10\nfc_max_steps = 5\n`,
      'specs/arith_law.canon': src,
    });
    const res = spawnSync(process.execPath, [CLI_TS, 'test', '--runs', '25'], { cwd: dir, encoding: 'utf8' });
    expect(res.status).toBe(0);
    const match = /([0-9]+)\s+run\(s\)\s+ok/.exec(res.stdout);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(25);
  });

  test('Node 22+ dist smoke: multi-tsconfig + codec remaps pass via node dist/cli/bin.js test', () => {
    if (!existsSync(CLI_DIST)) return;
    const dir = makeWorkspace({
      'canon.toml':
        `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n[targets.typescript]\ntsx = 1\n`.replace(
          'tsx = 1\n',
          'tsconfig = ["tsconfig.json", "shells/server/tsconfig.json"]\n',
        ) + `\n[verification]\nfc_runs = 8\nfc_max_steps = 4\n`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler' } }),
      'shells/server/tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          paths: { '#services/*': ['./src/services/*'] },
        },
      }),
      'shells/server/src/services/helper.ts': `export function okVal(v: string): boolean { return v === 'private_needs_allowPrivate'; }\n`,
      'shells/server/src/door.ts': `import { okVal } from '#services/helper';
export function checkAllow(r: string): boolean { return okVal(r); }
`,
      'specs/door.canon': `canon 1.0

area door
  binds fn check_allow(r: Reason) -> Bool = "shells/server/src/door.ts"::checkAllow
    with { variants: { private_needs_allow_private: "private_needs_allowPrivate" } }

enum Reason = private_needs_allow_private

law ok_reason [pure] because "Remapped enum reaches Node sub-tsconfig binds fn." {
  check_allow(private_needs_allow_private)
}
`,
    });
    const nodeRes = spawnSync('node', [CLI_DIST, 'test', '--json'], { cwd: dir, encoding: 'utf8' });
    expect(nodeRes.status).toBe(0);
    expect(JSON.parse(nodeRes.stdout)).toEqual({ ok: true, diagnostics: [] });
  });
});
