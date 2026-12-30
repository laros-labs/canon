import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkProgram, parse } from '../src/core/index.ts';
import type { EmittedFile } from '../src/core/emitter.ts';
import { compileTsFamily } from '../src/targets/ts/index.ts';

const TMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  symlinkSync(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    rmSync(d, { recursive: true, force: true });
  }
});

function checkMultiArea(specs: readonly { readonly file: string; readonly source: string }[]) {
  const parsed = specs.map(({ file, source }) => {
    const res = parse(source, file);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(res.ast).not.toBeNull();
    return { file, ast: res.ast! };
  });
  const checked = checkProgram(parsed);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

function writeEmittedFiles(dir: string, files: readonly EmittedFile[]): string[] {
  const relPaths: string[] = [];
  for (const f of files) {
    const full = join(dir, f.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, f.content);
    relPaths.push(f.path);
  }
  return relPaths;
}

function runTscStrictNoUnused(dir: string, files: readonly string[]): void {
  const tsconfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      declaration: true,
      noUnusedLocals: true,
      noEmit: false,
      emitDeclarationOnly: true,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
    },
    files,
  };
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2));
  const tscBin = join(process.cwd(), 'node_modules', '.bin', 'tsc');
  try {
    execFileSync(tscBin, ['-p', join(dir, 'tsconfig.json')], { encoding: 'utf8', stdio: 'pipe' });
  } catch (e: any) {
    throw new Error(`tsc --strict --declaration --noUnusedLocals failed:\n${e.stdout ?? ''}\n${e.stderr ?? ''}`);
  }
}

const L0_SPEC = `canon 1.0

area l0

type InternalSecret = { raw: String }

pub type Tag = String where len(self) > 0

pub type Money = Decimal(10, 2)

pub type TagSet = Set<Tag>

pub type ScoreMap = Map<String, Money>

pub rec type Selector depth 4 =
  | by_id { id: String }
  | sel_not { inner: Selector }
  | sel_and { all: Bool, items: List<Selector> }
  | sel_or { any: Bool, items: List<Selector> }
  codec with {
    union_style: "untagged_exclusive",
    field_case: "camel",
  }

pub record MetaRecord {
  title: String,
  ..extras: Map<String, Money>,
}

pub type TaggedEvent =
  | ev_ping
  | ev_data { selector: Selector, tags: TagSet }
  codec with {
    tag_field: "kind",
    strip_prefix: "ev_",
    field_case: "camel",
  }

rule l0_keep() -> Int because "Keep area valid." = 1
`;

const UI_SPEC = `canon 1.0

area ui

use l0::{ Tag, Money, TagSet, ScoreMap, Selector, MetaRecord, TaggedEvent }

pub record PanelHeader {
  title: String,
  tag: Tag,
}

pub record Panel {
  name: String,
  filter: Selector,
  tags: TagSet,
  scores: ScoreMap,
  meta: MetaRecord,
}

pub type PanelEvent =
  | ui_click { target: Tag }
  | ui_filter { sel: Selector, event: TaggedEvent }
  codec with {
    tag_field: "kind",
    strip_prefix: "ui_",
    field_case: "camel",
  }

pub record Sidebar {
  heading: String,
  filters: List<Selector>,
  badges: TagSet,
  totals: ScoreMap,
}

pub record Modal {
  label: String,
  event: TaggedEvent,
  meta: MetaRecord,
  fallback: Option<Selector>,
}

pub record Toolbar {
  id: String,
  active: Selector,
  costs: ScoreMap,
}

rule ui_keep() -> Int because "Keep area valid." = 1
`;

const DOOR_SPEC = `canon 1.0

area door

use l0::{ Selector, Money }
use ui::{ Panel }

pub record DoorConfig {
  selector: Selector,
  panel: Panel,
  budget: Money,
}

rule door_keep() -> Int because "Keep area valid." = 1
`;

function buildMultiAreaProgram() {
  return checkMultiArea([
    { file: 'l0.canon', source: L0_SPEC },
    { file: 'ui.canon', source: UI_SPEC },
    { file: 'door.canon', source: DOOR_SPEC },
  ]);
}

describe('Wave 4B — TS Zod bundle, cross-area imports, split codecs, and depth dedupe', () => {
  test('Bug 1A, 2, 3A, 3B: cross-area imports, @__PURE__ IIFEs, z.infer refs, _depth dedupe, and strict tsc', () => {
    const program = buildMultiAreaProgram();
    const files = compileTsFamily(program, { features: ['validator'], codegen: { exports: 'pub_only' } });

    const byPath = new Map(files.map(f => [f.path, f.content]));
    const l0Code = byPath.get('l0.zod.canon.ts')!;
    const uiCode = byPath.get('ui.zod.canon.ts')!;
    const doorCode = byPath.get('door.zod.canon.ts')!;
    expect(l0Code).toBeDefined();
    expect(uiCode).toBeDefined();
    expect(doorCode).toBeDefined();

    // Bug 3A: cross-area imports with zero duplicate l0__* definitions
    expect(uiCode).toContain('SelectorWireSchema');
    expect(uiCode).toContain('from "./l0.zod.canon.ts"');
    expect(uiCode).not.toContain('l0__');
    expect(uiCode).not.toContain('function _depth_Selector');
    expect(uiCode).not.toContain('InternalSecret');

    expect(doorCode).toContain('SelectorWireSchema');
    expect(doorCode).toContain('from "./l0.zod.canon.ts"');
    expect(doorCode).toContain('PanelWireSchema');
    expect(doorCode).toContain('from "./ui.zod.canon.ts"');
    expect(doorCode).not.toContain('l0__');
    expect(doorCode).not.toContain('ui__');

    // Bug 3B: _depth_Selector has zero duplicate Math.max lines
    const depthMatch = /function _depth_Selector[\s\S]*?\n\}/.exec(l0Code);
    expect(depthMatch).not.toBeNull();
    const depthLines = depthMatch![0].split('\n').filter(l => l.includes('m = Math.max('));
    expect(depthLines.length).toBe(new Set(depthLines).size);
    expect(depthLines.filter(l => l.includes('o["items"]')).length).toBe(1);

    // Bug 2: every top-level WireSchema and Codec is wrapped in /* @__PURE__ */ (() => ...)()
    for (const content of [l0Code, uiCode, doorCode]) {
      for (const line of content.split('\n')) {
        if (line.includes('WireSchema =')) {
          expect(line).toContain('/* @__PURE__ */ (() => ');
          expect(line).not.toContain('.transform(');
        }
        if (line.includes('Codec =')) {
          expect(line).toContain('/* @__PURE__ */ (() => z.codec(');
        }
      }
    }

    // Bug 1A: uses z.infer<typeof ...WireSchema> instead of giant inline structural casts
    expect(uiCode).toContain('z.infer<typeof TagWireSchema>');

    // Strict TypeScript + declaration + noUnusedLocals
    const dir = makeTempDir('canon-w4b-inline-');
    const relPaths = writeEmittedFiles(dir, files);
    runTscStrictNoUnused(dir, relPaths);
  });

  test('Bug 3A: cross-directory areas and [codegen.ts.imports] aliases', () => {
    const program = buildMultiAreaProgram();

    const relFiles = compileTsFamily(program, {
      features: ['validator'],
      codegen: { exports: 'pub_only', areas: { l0: 'shared/l0', ui: 'apps/ui', door: 'apps/door' } },
    });
    const relByPath = new Map(relFiles.map(f => [f.path, f.content]));
    expect(relByPath.get('apps/ui/ui.zod.canon.ts')).toContain('from "../../shared/l0/l0.zod.canon.ts"');
    expect(relByPath.get('apps/door/door.zod.canon.ts')).toContain('from "../../shared/l0/l0.zod.canon.ts"');
    expect(relByPath.get('apps/door/door.zod.canon.ts')).toContain('from "../ui/ui.zod.canon.ts"');

    const dir = makeTempDir('canon-w4b-crossdir-');
    const written = writeEmittedFiles(dir, relFiles);
    runTscStrictNoUnused(dir, written);

    const aliasFiles = compileTsFamily(program, {
      features: ['validator'],
      codegen: {
        exports: 'pub_only',
        areas: { l0: 'shared/l0', ui: 'apps/ui', door: 'apps/door' },
        imports: { l0: '@laros/l0', ui: '@laros/ui' },
      },
    });
    const aliasByPath = new Map(aliasFiles.map(f => [f.path, f.content]));
    expect(aliasByPath.get('apps/ui/ui.zod.canon.ts')).toContain('from "@laros/l0/l0.zod.canon.ts"');
    expect(aliasByPath.get('apps/door/door.zod.canon.ts')).toContain('from "@laros/l0/l0.zod.canon.ts"');
    expect(aliasByPath.get('apps/door/door.zod.canon.ts')).toContain('from "@laros/ui/ui.zod.canon.ts"');
  });

  test('Bug 2: Bun.build tree-shakes 100% of unused codecs & sibling schemas (>85% reduction)', async () => {
    const program = buildMultiAreaProgram();
    const files = compileTsFamily(program, { features: ['validator'], codegen: { exports: 'pub_only' } });

    const dir = makeTempDir('canon-w4b-shake-');
    writeEmittedFiles(dir, files);

    const fullEntry = join(dir, 'entry-full.ts');
    writeFileSync(
      fullEntry,
      [
        'import { PanelHeaderWireSchema, PanelCodec, PanelEventCodec, SidebarCodec, ModalCodec, ToolbarCodec } from "./ui.zod.canon.ts";',
        'export const all = [PanelHeaderWireSchema, PanelCodec, PanelEventCodec, SidebarCodec, ModalCodec, ToolbarCodec];',
      ].join('\n'),
    );

    const singleEntry = join(dir, 'entry-single.ts');
    writeFileSync(
      singleEntry,
      ['import { PanelHeaderWireSchema } from "./ui.zod.canon.ts";', 'export const onlyHeader = PanelHeaderWireSchema;'].join('\n'),
    );

    const fullBuild = await Bun.build({ entrypoints: [fullEntry], minify: true, external: ['zod'] });
    expect(fullBuild.success).toBe(true);
    const fullText = await fullBuild.outputs[0]!.text();

    const singleBuild = await Bun.build({ entrypoints: [singleEntry], minify: true, external: ['zod'] });
    expect(singleBuild.success).toBe(true);
    const singleText = await singleBuild.outputs[0]!.text();

    const reduction = 1 - singleText.length / fullText.length;
    expect(singleText).not.toContain('z.codec(');
    expect(singleText).not.toContain('_depth_Selector');
    expect(singleText).not.toContain('parseCanonDecimalFixed');
    expect(singleText).not.toContain('_canonBuildMap');
    expect(reduction).toBeGreaterThan(0.85);
  });

  test('Bug 1B: wire_only: true and zod_codecs: "none" omit all codecs, domain types, and codec-only imports', async () => {
    const program = buildMultiAreaProgram();

    for (const codegen of [
      { exports: 'pub_only' as const, wire_only: true },
      { exports: 'pub_only' as const, zod_codecs: 'none' as const },
      { exports: 'pub_only' as const, zod_codecs: 'none' as const, decimal_runtime: 'metior' as const },
    ]) {
      const files = compileTsFamily(program, { features: ['validator'], codegen });
      expect(files.length).toBe(3);
      for (const f of files) {
        expect(f.content).not.toContain('Codec =');
        expect(f.content).not.toContain('Domain =');
        expect(f.content).not.toMatch(/(?<!Wire)Schema =/);
        expect(f.content).not.toContain('@laros/metior/decimal');
        expect(f.content).not.toContain('parseCanonDecimalFixed');
        expect(f.content).not.toContain('_canonBuildMap');
      }
      const dir = makeTempDir('canon-w4b-none-');
      const relPaths = writeEmittedFiles(dir, files);
      runTscStrictNoUnused(dir, relPaths);

      if (codegen.wire_only) {
        const l0Mod = (await import(pathToFileURL(join(dir, 'l0.zod.canon.ts')).href)) as Record<string, any>;
        expect(l0Mod.SelectorWireSchema.parse({ id: 'abc' })).toEqual({ id: 'abc' });
        expect(l0Mod.SelectorWireSchema.safeParse({ inner: { inner: { inner: { inner: { id: 'deep' } } } } }).success).toBe(false);
      }
    }
  });

  test('Bug 1B: zod_codecs: "split" emits .zod.canon.ts + .zod-codec.canon.ts, passes strict tsc & runtime round-trips', async () => {
    const program = buildMultiAreaProgram();
    const files = compileTsFamily(program, { features: ['validator'], codegen: { exports: 'pub_only', zod_codecs: 'split' } });

    expect(files.map(f => f.path).sort()).toEqual([
      'door.zod-codec.canon.ts',
      'door.zod.canon.ts',
      'l0.zod-codec.canon.ts',
      'l0.zod.canon.ts',
      'ui.zod-codec.canon.ts',
      'ui.zod.canon.ts',
    ]);

    const byPath = new Map(files.map(f => [f.path, f.content]));
    for (const area of ['l0', 'ui', 'door']) {
      const wire = byPath.get(`${area}.zod.canon.ts`)!;
      const codec = byPath.get(`${area}.zod-codec.canon.ts`)!;
      expect(wire).not.toContain('Codec =');
      expect(wire).not.toContain('Domain =');
      expect(wire).not.toContain('_canonBuildMap');
      expect(codec).toContain(`from "./${area}.zod.canon.ts"`);
      expect(codec).toContain('Codec =');
      expect(codec).not.toContain('_canonUniqueMapKeys');
    }
    expect(byPath.get('ui.zod-codec.canon.ts')).toContain('from "./l0.zod-codec.canon.ts"');
    expect(byPath.get('door.zod-codec.canon.ts')).toContain('from "./ui.zod-codec.canon.ts"');

    const dir = makeTempDir('canon-w4b-split-');
    const relPaths = writeEmittedFiles(dir, files);
    runTscStrictNoUnused(dir, relPaths);

    // Live runtime verification across split wire + codec modules
    const l0Wire = (await import(pathToFileURL(join(dir, 'l0.zod.canon.ts')).href)) as Record<string, any>;
    const doorWire = (await import(pathToFileURL(join(dir, 'door.zod.canon.ts')).href)) as Record<string, any>;
    const doorCodec = (await import(pathToFileURL(join(dir, 'door.zod-codec.canon.ts')).href)) as Record<string, any>;

    const wirePayload = {
      selector: { all: true, items: [{ id: 'a' }, { inner: { id: 'b' } }] },
      panel: {
        name: 'main',
        filter: { id: 'root' },
        tags: ['alpha', 'beta'],
        scores: [['s1', '12.50']],
        meta: { title: 'info', bonus: '3.25' },
      },
      budget: '99.95',
    };

    expect(l0Wire.SelectorWireSchema.safeParse(wirePayload.selector).success).toBe(true);
    const parsedWire = doorWire.DoorConfigWireSchema.parse(wirePayload);
    const decoded = doorCodec.DoorConfigCodec.decode(parsedWire);
    expect(decoded.panel.tags).toBeInstanceOf(Set);
    expect([...decoded.panel.tags]).toEqual(['alpha', 'beta']);
    expect(decoded.panel.scores).toBeInstanceOf(Map);
    expect(decoded.panel.scores.get('s1')).toEqual({ kind: 'decimal', mantissa: 1250n, scale: 2 });
    expect(decoded.budget).toEqual({ kind: 'decimal', mantissa: 9995n, scale: 2 });
    expect(decoded.panel.meta.bonus).toEqual({ kind: 'decimal', mantissa: 325n, scale: 2 });

    const reencoded = doorCodec.DoorConfigCodec.encode(decoded);
    expect(reencoded).toEqual(wirePayload);
  });

  test('recursive untagged union _depth_* helper omits unused const o and passes tsc --strict --noUnusedLocals', () => {
    const spec = `canon 1.0
area expr_tree
codec with { union_style: "untagged" }

pub rec type Node depth 4 = leaf(Int) | wrap(List<Node>)
`;
    const parsed = parse(spec, 'expr_tree.canon');
    expect(parsed.diagnostics).toEqual([]);
    const checked = checkProgram([{ file: 'expr_tree.canon', ast: parsed.ast! }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const files = compileTsFamily(checked.program, {
      features: ['validator'],
      codegen: { areas: { expr_tree: 'src/expr' }, zod_codecs: 'inline' },
    });
    const zodCode = files.find(f => f.path.endsWith('expr_tree.zod.canon.ts'))!.content;
    const depthMatch = /function _depth_Node[\s\S]*?\n\}/.exec(zodCode);
    expect(depthMatch).not.toBeNull();
    expect(depthMatch![0]).not.toContain('const o = v as Record<string, unknown>;');
    const dir = makeTempDir('canon-zod-depth-unused-o-');
    const relPaths = writeEmittedFiles(dir, files);
    runTscStrictNoUnused(dir, relPaths);
  });
});
