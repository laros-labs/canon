import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { analyzeCanonSpecHygiene, buildEmitterProgramBundle, checkProgram, parse, parseCanonConfig } from '../src/core/index.ts';
import { tsFamilyEmitter } from '../src/targets/ts/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

describe('Canon 0.10.0 Round-3 Laros dogfood fixes', () => {
  test('cross-view [pure] law (local + imported pub view) avoids W528 and runs cleanly in TS, Python, and Rust canon test', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-laros-r3-views-'));
    try {
      const protoSrc = `canon 1.0
area proto
pub record InnerSrc { id: String, secret: String }
pub view InnerView of InnerSrc for (is_admin: Bool) because "Projects inner source." {
  keep id
  redact secret when is_admin
}
`;
      const appSrc = `canon 1.0
area app
use proto::{ InnerSrc, InnerView }
pub record OuterSrc { id: String, inner: InnerSrc }
pub view OuterView of OuterSrc for (is_admin: Bool) because "Projects outer source." {
  keep id
  redact inner as InnerView when is_admin => proto::InnerView(self.inner, is_admin) else proto::InnerView(self.inner, false)
}
law cross_view_keeps_id [pure]
  because "Both InnerView and OuterView agree on projected id across areas."
{
  for any s: OuterSrc, a: Bool:
    OuterView(s, a).inner.id == proto::InnerView(s.inner, a).id
}
`;
      writeTree(dir, {
        'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n[hygiene]\npreset = "full"\n`,
        'specs/proto.canon': protoSrc,
        'specs/app.canon': appSrc,
      });

      const p1 = parse(protoSrc, 'specs/proto.canon', { checkFileName: false }).ast!;
      const p2 = parse(appSrc, 'specs/app.canon', { checkFileName: false }).ast!;
      const checked = checkProgram([
        { file: 'specs/proto.canon', ast: p1 },
        { file: 'specs/app.canon', ast: p2 },
      ]);
      const cfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n`);
      const w528 = analyzeCanonSpecHygiene(
        checked.program!,
        cfg,
        new Map([
          ['specs/proto.canon', protoSrc],
          ['specs/app.canon', appSrc],
        ]),
      ).filter(d => d.code === 'W528');
      expect(w528).toEqual([]);

      for (const target of ['ts', 'python', 'rust'] as const) {
        const out = execFileSync('bun', [BIN, 'test', '--target', target, '--runs', '5', '--no-witness-cache'], {
          cwd: dir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        expect(out).toContain('canon test: 2 area(s)');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('W528 flags single-view direct keep, nested child view, and withheld-branch recitations while sparing relational laws', () => {
    const src = `canon 1.0
area view_rec
pub record ChildSrc { id: String, pii: String }
pub record EnvSrc { id: String, secret: String, child: ChildSrc }
pub view ChildView of ChildSrc for (allow: Bool) because "Child projection." {
  keep id
  redact pii when allow
}
pub view EnvView of EnvSrc for (allow: Bool) because "Env projection." {
  keep id
  redact secret when allow
  compute child: ChildView = ChildView(self.child, allow)
}
pub rule id_ok(s: String) -> Bool because "Non-empty helper." = len(s) >= 0

law keeps_id_direct [pure] because "Recites keep id." {
  for any s: EnvSrc, a: Bool:
    EnvView(s, a).id == s.id
}
law nested_child_recite [pure] because "Recites nested child keep id." {
  for any s: EnvSrc, a: Bool:
    EnvView(s, a).child.id == s.child.id
}
law withheld_clears_pii [pure] because "Recites redact else none branch." {
  for any s: EnvSrc, a: Bool:
    (not a) implies (EnvView(s, a).secret == none)
}
law self_comp_not_recite [pure] because "Relational 2-call law comparing contexts." {
  for any s: EnvSrc:
    EnvView(s, false).id == EnvView(s, true).id
}
law two_views_not_recite [pure] because "Relational law across two distinct views." {
  for any s: EnvSrc, a: Bool:
    EnvView(s, a).child.id == ChildView(s.child, a).id
}
law view_plus_rule_not_recite [pure] because "Law composing view with rule." {
  for any s: EnvSrc, a: Bool:
    id_ok(EnvView(s, a).id)
}
`;
    const checked = checkProgram([
      { file: 'specs/view_rec.canon', ast: parse(src, 'specs/view_rec.canon', { checkFileName: false }).ast! },
    ]);
    const cfg = parseCanonConfig(`[project]\n[hygiene]\npreset = "full"\n`);
    const msgs = analyzeCanonSpecHygiene(checked.program!, cfg, new Map([['specs/view_rec.canon', src]]))
      .filter(d => d.code === 'W528')
      .map(d => d.message);
    const joined = msgs.join('\n');
    expect(joined).toContain('keeps_id_direct');
    expect(joined).toContain('nested_child_recite');
    expect(joined).toContain('withheld_clears_pii');
    expect(joined).not.toContain('self_comp_not_recite');
    expect(joined).not.toContain('two_views_not_recite');
    expect(joined).not.toContain('view_plus_rule_not_recite');
  });

  test('computed/binary pub consts emit folded literals matching int = "number" | "bigint" under tsc --strict', () => {
    const src = `canon 1.0
area frame_consts
pub const BLOB_FRAME_IV_BYTES: Int = 12
pub const BLOB_FRAME_TAG_BYTES: Int = 16
pub const BLOB_FRAME_OVERHEAD_BYTES: Int = BLOB_FRAME_IV_BYTES + BLOB_FRAME_TAG_BYTES
pub const DOUBLE_OVERHEAD: Int = BLOB_FRAME_OVERHEAD_BYTES * 2
pub const IS_VALID: Bool = BLOB_FRAME_OVERHEAD_BYTES > 0
pub const LABEL: String = concat_str("hdr-", "v1")
pub const RAW_BYTES: Bytes = bytes_hex("0a0b0c0d")
`;
    const checked = checkProgram([
      { file: 'specs/frame_consts.canon', ast: parse(src, 'specs/frame_consts.canon', { checkFileName: false }).ast! },
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    for (const [intMode, suf] of [
      ['number', ''],
      ['bigint', 'n'],
    ] as const) {
      const emitted = tsFamilyEmitter.emitProgram!({
        bundle: buildEmitterProgramBundle(checked.program!, { int: intMode, bytes_encoding: 'base64' }),
        options: {
          codec: { int: intMode, bytes_encoding: 'base64' },
          codegen: { features: ['app'] },
        },
      });
      const combined = emitted.map(f => f.content).join('\n');
      expect(combined).toContain(`export const BLOB_FRAME_OVERHEAD_BYTES = 28${suf} as const;`);
      expect(combined).toContain(`export const DOUBLE_OVERHEAD = 56${suf} as const;`);
      expect(combined).toContain('export const IS_VALID = true as const;');
      expect(combined).toContain('export const LABEL = "hdr-v1" as const;');
      expect(combined).toContain('"CgsMDQ=="');

      const dir = mkdtempSync(join(tmpdir(), `canon-r3-const-${intMode}-`));
      try {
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
    }
  }, 30_000);
});
