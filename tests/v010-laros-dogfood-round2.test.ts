import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildSpecPolicyEgraphIndex } from '../src/core/code-hygiene/code-egraph.ts';
import { buildEmitterProgramBundle, checkProgram, parse, parseCanonConfig } from '../src/core/index.ts';
import { analyzePythonContractHygiene } from '../src/targets/python/py-contract-hygiene.ts';
import { analyzeRustHygiene } from '../src/targets/rust/hygiene.ts';
import { analyzeTsHygiene, tsFamilyEmitter } from '../src/targets/ts/index.ts';
import { analyzeUnusedPubCallers } from '../src/targets/ts/pub-callers.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function checkSources(files: readonly { file: string; source: string }[], opts?: Parameters<typeof checkProgram>[1]) {
  const inputs = files.map(f => {
    const p = parse(f.source, f.file, { checkFileName: false });
    if (!p.ast || p.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Parse failed in ${f.file}: ${p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    }
    return { file: f.file, ast: p.ast };
  });
  const checked = checkProgram(inputs, opts);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (!checked.program || errs.length > 0) {
    throw new Error(`Check failed: ${errs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  return checked.program;
}

describe('Canon 0.10.0 Round-2 Laros dogfood bugs (1–6)', () => {
  test('Bug 1 (E401): folded consts in fragments, pub rules, and cross-area imports evaluate cleanly (incl. skipStaticChecks)', () => {
    const ws = mkdtempSync(join(tmpdir(), 'canon-laros-r2-b1-'));
    try {
      writeTree(ws, {
        'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n`,
        'specs/base_consts.canon': `canon 1.0\narea base_consts\npub const MIN_EPOCH: Int = 100\npub enum PackKey = pk_core | pk_coding | pk_diary\npub const BOOT_PACK_KEYS: Set<PackKey> = { pk_core, pk_coding, pk_diary }\npub rule boot_pack_keys() -> Set<PackKey> because "Returns boot packs." = BOOT_PACK_KEYS\n`,
        'specs/claim_time.canon': `canon 1.0\narea claim_time\nuse base_consts::{ MIN_EPOCH, boot_pack_keys }\nconst OPEN_START: Int = 42\npub rule start_plus_min() -> Int because "Adds start and min." = OPEN_START + MIN_EPOCH\nexample "const eval" because "Reads fragment and imported consts." {\n  expect start_plus_min() == 142\n  expect size(boot_pack_keys()) == 3\n}\n`,
        'specs/claim_time/extra.canon': `canon 1.0\nfragment area claim_time\nexample "cross-fragment const" because "Reads OPEN_START from sibling fragment." {\n  expect OPEN_START == 42\n}\n`,
      });
      const out = execFileSync('bun', [BIN, 'check', '--no-cache', '--json'], { cwd: ws, encoding: 'utf8' });
      expect(JSON.parse(out)).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Bug 2 (E518): pub view callers keep source, param, output, and nested child view types alive across TS, Python, and Rust', () => {
    const spec = `canon 1.0
area speakers
pub enum ViewerRole = viewer_anon | viewer_admin
pub record BadgeInfo { label: String }
pub record ChildActor { id: String, hidden_note: String }
pub record RawSpeakerActor { id: String, secret_email: String, badge: BadgeInfo, child: ChildActor }
pub record DeadType { x: Int }
pub view ChildView of ChildActor for (role: ViewerRole) because "Projects child." {
  keep id
  drop hidden_note
}
pub view GatedSpeakerView of RawSpeakerActor for (role: ViewerRole) because "Projects speaker." {
  keep id
  redact secret_email when role == viewer_admin
  redact badge as BadgeInfo? when role == viewer_admin => some(self.badge) else none
  redact child as ChildView when role == viewer_admin => ChildView(self.child, role) else ChildView(self.child, viewer_anon)
}
`;
    const program = checkSources([{ file: 'specs/speakers.canon', source: spec }]);
    const ws = mkdtempSync(join(tmpdir(), 'canon-laros-r2-b2-'));
    try {
      const tsCfg = parseCanonConfig(
        `[project]\ngen_dir = "gen"\n[codegen.ts]\nfeatures = ["app"]\nout_dir = "gen"\nfile_suffix = ".canon.ts"\nsplit = ["types", "rules"]\nunused_pub = "error"\ncaller_roots = ["src"]\n`,
      );
      const tsDiags: import('../src/core/diagnostics.ts').Diagnostic[] = [];
      analyzeUnusedPubCallers(
        {
          program,
          config: tsCfg,
          workspaceRoot: ws,
          files: [
            {
              path: 'src/use.ts',
              content: `import { projectGatedSpeakerView } from '../gen/speakers.types.canon.ts';\nexport const p = projectGatedSpeakerView;\n`,
            },
          ],
        },
        [],
        null,
        tsDiags,
      );
      const tsE518 = tsDiags.filter(d => d.code === 'E518');
      expect(tsE518.some(d => d.message.includes('DeadType'))).toBe(true);
      for (const keep of ['GatedSpeakerView', 'RawSpeakerActor', 'ViewerRole', 'BadgeInfo', 'ChildView']) {
        expect(tsE518.some(d => d.message.includes(keep))).toBe(false);
      }

      const pyCfg = parseCanonConfig(`[project]\n[codegen.python]\nfeatures = ["app"]\nunused_pub = "error"\n`);
      const pyE518 = analyzePythonContractHygiene(
        {
          program,
          config: pyCfg,
          workspaceRoot: ws,
          files: [
            {
              path: 'src/use.py',
              content: `from gen.speakers_contract import project_gated_speaker_view\nP = project_gated_speaker_view\n`,
            },
          ],
        },
        [{ path: 'src/use.py', content: `from gen.speakers_contract import project_gated_speaker_view\nP = project_gated_speaker_view\n` }],
      ).filter(d => d.code === 'E518');
      expect(pyE518.some(d => d.message.includes('DeadType'))).toBe(true);
      for (const keep of ['GatedSpeakerView', 'RawSpeakerActor', 'ViewerRole', 'BadgeInfo', 'ChildView']) {
        expect(pyE518.some(d => d.message.includes(keep))).toBe(false);
      }

      const rsCfg = parseCanonConfig(
        `[project]\ngen_dir = "gen"\n[codegen.rust]\nfeatures = ["app"]\nout_dir = "gen"\nunused_pub = "error"\n`,
      );
      const rsE518 = analyzeRustHygiene({
        program,
        config: rsCfg,
        workspaceRoot: ws,
        files: [
          {
            path: 'src/use.rs',
            content: `use crate::r#gen::speakers::project_gated_speaker_view;\npub fn f() { let _ = project_gated_speaker_view; }\n`,
          },
        ],
      }).filter(d => d.code === 'E518');
      expect(rsE518.some(d => d.message.includes('DeadType'))).toBe(true);
      for (const keep of ['GatedSpeakerView', 'RawSpeakerActor', 'ViewerRole', 'BadgeInfo', 'ChildView']) {
        expect(rsE518.some(d => d.message.includes(keep))).toBe(false);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Bug 3 (TS2322) & Bug 5 (emitTsConstDecls): field_options null override & number/enum_strip_prefix consts pass tsc --strict', async () => {
    const spec = `canon 1.0
area speaker_wire
pub enum PackKey = pk_core | pk_coding | pk_diary
pub const BLOB_FRAME_PLAINTEXT_BYTES: Int = 65536
pub const BOOT_PACK_KEYS: Set<PackKey> = { pk_diary, pk_core, pk_coding }
pub record RawSpeaker { id: String, handle: String? }
pub view GatedSpeakerView of RawSpeaker for (is_admin: Bool)
  codec with { field_options: { id: "null" } }
  because "Admin sees id; otherwise null." {
  redact id when is_admin
  keep handle
}
`;
    const program = checkSources([{ file: 'specs/speaker_wire.canon', source: spec }], {
      manifestCodec: { int: 'number', option: 'undefined' },
    });
    const emitted = tsFamilyEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(program, { int: 'number', option: 'undefined' }),
      options: {
        codec: { int: 'number', option: 'undefined' },
        codegen: { features: ['app', 'validator'], function_case: 'camel', enum_strip_prefix: true },
      },
    });
    const combined = emitted.map(f => f.content).join('\n');
    expect(combined).toContain('export const BLOB_FRAME_PLAINTEXT_BYTES = 65536 as const;');
    expect(combined).toContain('["core", "coding", "diary"]');
    expect(combined).not.toContain('ORDINAL_');
    expect(combined).toMatch(/readonly id:\s*\(?string \| null\)?;/);
    expect(combined).toContain('z.string().nullable()');

    const dir = mkdtempSync(join(tmpdir(), 'canon-laros-r2-b35-'));
    try {
      const { symlinkSync } = await import('node:fs');
      symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
      writeTree(dir, Object.fromEntries(emitted.map(f => [f.path, f.content])));
      execFileSync(
        'bunx',
        [
          'tsc',
          '--noEmit',
          '--strict',
          '--noUnusedLocals',
          '--declaration',
          '--skipLibCheck',
          '--target',
          'ES2022',
          '--module',
          'ESNext',
          '--moduleResolution',
          'Bundler',
          '--allowImportingTsExtensions',
          ...emitted.filter(f => f.path.endsWith('.ts')).map(f => join(dir, f.path)),
        ],
        { cwd: ROOT, stdio: 'pipe' },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('Bug 4 (W534 hang): deep 80-branch priority grid finishes policy_shadow index & check well under 2s', () => {
    const branches = Array.from({ length: 80 }, (_, i) => `  when x == ${i} and y == ${i % 5} => ${i + 10}`).join('\n');
    const spec = `canon 1.0\narea deep_grid\npub rule huge_priority(x: Int, y: Int) -> Int by priority because "Deep grid." {\n${branches}\n  otherwise => 0\n}\n`;
    const program = checkSources([{ file: 'specs/deep_grid.canon', source: spec }]);
    const cfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n\n[hygiene.code]\npolicy_shadow = "warn"\n`);
    const ws = mkdtempSync(join(tmpdir(), 'canon-laros-r2-b4-'));
    try {
      const t0 = performance.now();
      const idx = buildSpecPolicyEgraphIndex(program, cfg);
      const diags = analyzeTsHygiene({
        program,
        config: cfg,
        workspaceRoot: ws,
        files: [{ path: 'src/ok.ts', content: `export function benign(a: number): number { return a + 1; }\n` }],
      });
      const elapsed = performance.now() - t0;
      expect(idx.entries.length).toBeGreaterThanOrEqual(1);
      expect(elapsed).toBeLessThan(2000);
      expect(diags.filter(d => d.code === 'W534')).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('Bug 6 (Int/Bytes bounds): folded Int consts work in type bounds and bytes_concat saturates at MAX_SAFE_INTEGER', () => {
    const spec = `canon 1.0
area bounds_ok
pub const MIN_V: Int = 1
pub const MAX_V: Int = 100
pub const KEY_LEN: Int = 12
pub type Score = Int(min: MIN_V, max: MAX_V)
pub type KeyBytes = Bytes(len: KEY_LEN)
pub type TailBytes = Bytes(len: 16..)
pub rule join_bytes(a: KeyBytes, b: TailBytes) -> Bytes because "Saturates upper length bound." = bytes_concat(a, b)
`;
    const checked = checkSources([{ file: 'specs/bounds_ok.canon', source: spec }]);
    expect(checked.areas.has('bounds_ok')).toBe(true);
  });
});
