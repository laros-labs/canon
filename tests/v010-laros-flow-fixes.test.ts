import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  analyzeCanonSpecHygiene,
  checkProgram,
  parse,
  parseCanonConfig,
  scopeProgramAreas,
  lowerProgram,
} from '../src/core/index.ts';
import { codecForType, resolveAreaAppCodec } from '../src/core/app-codec.ts';
import { buildBindsFnWireCodecPlan, buildEnumWireBijection } from '../src/core/ir/binds-codec-plan.ts';
import { emitTsAppProgram } from '../src/targets/ts/codegen/app-modular.ts';
import { generateTsStoreProgram } from '../src/targets/ts/store-emitter.ts';
import { generateTsZodCode } from '../src/targets/ts/zod-emitter.ts';
import { generatePythonStoreFiles } from '../src/targets/python/store-emitter.ts';

function mustCheck(files: readonly { readonly file: string; readonly src: string }[]) {
  const parsed = files.map(f => {
    const p = parse(f.src, f.file);
    expect(p.diagnostics, `parse errors in ${f.file}`).toEqual([]);
    return { file: f.file, ast: p.ast! };
  });
  return checkProgram(parsed);
}

describe('Canon 0.10.0-next2 Laros flow fixes', () => {
  test('1. Unknown codec with { ... } keys emit E337 (top-level and nested variant)', () => {
    const src = `
canon 0.10
area flow_codec
enum Role = role_owner | role_member
type RoleWire = Role codec with { wire_names: { role_owner: "owner" } }
type Msg =
  | ping
  | pong { ok: Bool }
type MsgWire = Msg codec with {
  variants: {
    pong: { bogus_key: true }
  }
}
`;
    const res = mustCheck([{ file: 'flow_codec.canon', src }]);
    const e337 = res.diagnostics.filter(d => d.code === 'E337');
    expect(e337.length).toBeGreaterThanOrEqual(2);
    expect(e337.some(d => d.message.includes('wire_names') && d.message.includes('enum_variants'))).toBe(true);
    expect(e337.some(d => d.message.includes('bogus_key'))).toBe(true);
  });

  test('2. String equality refinement lowers to z.literal or refine in Zod (never bare z.string())', () => {
    const src = `
canon 0.10
area flow_zod
pub type RunMode = String where self == "run"
pub record RunCmd {
  mode: String,
} where self.mode == "run"
`;
    const res = mustCheck([{ file: 'flow_zod.canon', src }]);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = res.program.areaOrder[0]!;
    const zod = generateTsZodCode({ area, program: res.program });
    expect(zod).toContain('"run"');
    const runModeMatch = zod.match(/export const RunModeWireSchema = ([^;]+);/);
    expect(runModeMatch).not.toBeNull();
    expect(runModeMatch![1]!).not.toBe('/* @__PURE__ */ z.string()');
  });

  test('3. area_features store subset preserves isStorePort and emits store files', () => {
    const src = `
canon 0.10
area flow
pub entity Job {
  key id: String
  var status: String = "queued"
}
pub action enqueue(id: String) -> String
  because "Create a queued job."
{
  let j = create Job { id: id, status: "queued" }
  return j.id
}
`;
    const res = mustCheck([{ file: 'flow.canon', src }]);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const scoped = scopeProgramAreas(res.program, new Set(['flow']));
    const irArea = lowerProgram(scoped).areas.get('flow')!;
    expect(irArea.isStorePort).toBe(true);
    const storeFiles = generateTsStoreProgram(scoped, {
      areaFeatures: { flow: ['app', 'zod', 'store', 'adapter'] },
    });
    const paths = storeFiles.map(f => f.path);
    expect(paths.some(p => p.endsWith('flow.store.canon.ts'))).toBe(true);
    expect(paths.some(p => p.endsWith('flow.commands.canon.ts'))).toBe(true);
    expect(paths.some(p => p.endsWith('flow.inmemory.canon.ts'))).toBe(true);
    expect(paths.some(p => p.endsWith('flow.adapter-hooks.canon.ts'))).toBe(true);
  });

  test('4. StorePort lattice join and meet emit cleanly in TS and Python', () => {
    const src = `
canon 0.10
area flow_lat
pub lattice Level = low < mid < high
pub entity Gate {
  key id: String
  var lvl: Level = low
}
pub action add_gate(id: String) -> String
  because "Create a gate."
{
  let g = create Gate { id: id, lvl: low }
  return g.id
}
pub action raise(g: Gate, other: Level) -> Level
  because "Raise gate level to join of current and requested."
{
  g.lvl := join(g.lvl, other)
  return meet(next(g.lvl), high)
}
`;
    const res = mustCheck([{ file: 'flow_lat.canon', src }]);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const tsFiles = generateTsStoreProgram(res.program, {});
    const tsJoined = tsFiles.map(f => f.content).join('\n');
    expect(tsJoined).toContain('_m.indexOf');
    const pyFiles = generatePythonStoreFiles(res.program, {});
    const pyJoined = pyFiles.map(f => f.content).join('\n');
    expect(pyJoined).toContain('Level_ORDINAL');
    expect(pyJoined).toContain('Level_JOIN');
    expect(pyJoined).toContain('Level_MEET');
  });

  test('5. Core binds fn wire-enum bijection & plan handle enum_strip_prefix cleanly', () => {
    const src = `
canon 0.10
area flow_binds
  binds fn normalize_role(r: Role) -> Role for typescript = "./host.ts"::normalizeRole
pub enum Role = role_owner | role_member
`;
    const res = mustCheck([{ file: 'flow_binds.canon', src }]);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = res.program.areaOrder[0]!;
    const meta = resolveAreaAppCodec(area, undefined, 'ts', res.program, {
      enum_strip_prefix: true,
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const roleType = area.types.get('Role')!.semType;
    const roleOpts = codecForType(roleType, meta);
    const bij = buildEnumWireBijection(roleType, roleOpts);
    expect(bij).not.toBeNull();
    expect(bij!.hasOverlap).toBe(false);
    expect(bij!.isIdentity).toBe(false);
    expect(bij!.wireToCanon['owner']).toBe('role_owner');
    expect(bij!.wireToCanon['member']).toBe('role_member');
    const fnEntry = area.callables.get('normalize_role')!;
    if (fnEntry.kind === 'binds_fn') {
      const plan = buildBindsFnWireCodecPlan(fnEntry, meta);
      expect(plan.hasAnyTransform).toBe(true);
      expect(plan.hasAnyOverlap).toBe(false);
    }
    // Sanity check TS app program emits without error for the area
    const appFiles = emitTsAppProgram(res.program, {});
    expect(appFiles.length).toBeGreaterThan(0);
  });

  test('5b. buildEnumWireBijection flags overlapping swap mappings as ambiguous', () => {
    const src = `
canon 0.10
area flow_swap
pub enum AB = a | b
type ABSwap = AB codec with { enum_variants: { a: "b", b: "a" } }
`;
    const res = mustCheck([{ file: 'flow_swap.canon', src }]);
    const area = res.program.areaOrder[0]!;
    const abType = area.types.get('AB')!.semType;
    const swapBij = buildEnumWireBijection(abType, { enum_variants: { a: 'b', b: 'a' } });
    expect(swapBij).not.toBeNull();
    expect(swapBij!.hasOverlap).toBe(true);
    expect(swapBij!.isIdentity).toBe(false);
  });

  test('6. W532 exempts 0-step pure examples with no given setup in mixed stateful areas', () => {
    const expects = Array.from({ length: 16 }, (_, i) => `  expect double(${i}) == ${i * 2}`).join('\n');
    const src = `
canon 0.10
area flow_ex
pub entity Job {
  key id: String
  var done: Bool = false
}
pub rule double(n: Int) -> Int
  because "Pure helper in mixed area."
  = n * 2
pub action add_job(id: String) -> String
  because "Create a job."
{
  let j = create Job { id: id, done: false }
  return j.id
}
pub action mark_done(j: Job) -> Unit
  because "Mark job complete."
{
  j.done := true
}
example "pure_codec_ex" because "Verify pure rule outputs." {
${expects}
}
example "stateful_dump_ex" because "Dump assertions with given entity." {
  given j: Job { id: "j1", done: false }
${expects}
}
`;
    const res = mustCheck([{ file: 'flow_ex.canon', src }]);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const cfg = parseCanonConfig('[hygiene]\npreset = "progressive"\n');
    const hyg = analyzeCanonSpecHygiene(res.program, cfg, new Map([['flow_ex.canon', src]]));
    const w532 = hyg.filter(d => d.code === 'W532');
    expect(w532.some(d => d.message.includes('pure_codec_ex'))).toBe(false);
    expect(w532.some(d => d.message.includes('stateful_dump_ex'))).toBe(true);
  });

  test('7. ts-store compiles cleanly under strict tsc --noUnusedLocals --noUnusedParameters --exactOptionalPropertyTypes --declaration', () => {
    const srcNoGhost = `
canon 0.10
area flow_clean
pub lattice Vis = open < private < secret
pub lattice Cap { cap_none < cap_read < cap_full, cap_none < cap_write < cap_full }
pub entity Doc {
  key id: String
  var vis: Vis = open
  var cap: Cap = cap_none
  index by_vis(vis)
}
pub query join_vis(a: Vis, b: Vis) -> Vis
  because "Total-order join preserves narrow literal union."
{
  return join(a, b)
}
pub query meet_vis(a: Vis, b: Vis) -> Vis
  because "Total-order meet preserves narrow literal union."
{
  return meet(a, b)
}
pub query join_cap(a: Cap, b: Cap) -> Cap
  because "Matrix join preserves narrow literal union."
{
  return join(a, b)
}
pub query meet_cap(a: Cap, b: Cap) -> Cap
  because "Matrix meet preserves narrow literal union."
{
  return meet(a, b)
}
pub query fold_vis(xs: List<Vis>, df: Vis) -> Vis
  because "join_of preserves narrow literal union."
{
  return join_of(xs, df)
}
pub query fold_cap(xs: Set<Cap>, df: Cap) -> Cap
  because "meet_of preserves narrow literal union."
{
  return meet_of(xs, df)
}
pub query max_doc_vis() -> Vis
  because "join_over preserves narrow literal union."
{
  return join_over(d in scan_all(Doc): d.vis)
}
pub query max_doc_cap() -> Cap
  because "matrix join_over preserves narrow literal union."
{
  return join_over(d in scan_all(Doc): d.cap)
}
pub query unused_param_q(x: Int) -> Int
  because "Verify unused query param is prefixed cleanly."
{
  return 1
}
pub action add_doc(id: String, vis: Vis, cap: Cap, unused: Int) -> String
  because "Create a doc."
{
  let d = create Doc { id: id, vis: vis, cap: cap }
  return d.id
}
`;
    const srcWithGhost = `
canon 0.10
area flow_ghost
pub lattice Trust = trust_untrusted < trust_verified
pub entity Item {
  key id: String
  var trust: Trust = trust_untrusted
  ghost var tag: String = ""
}
pub enum ItemErr = not_found
pub query get_opt(item: Item) -> Option<String>
  because "Uses Option."
{
  return some(item.id)
}
pub query checked_trust(t: Trust) -> Result<Trust, ItemErr>
  because "Uses Result and precondition."
{
  requires t == trust_untrusted or t == trust_verified
  return ok(join(t, trust_untrusted))
}
pub action add_item(id: String) -> String
  because "Create an item."
{
  let it = create Item { id: id, trust: trust_untrusted }
  return it.id
}
pub action set_trust(item: Item, t: Trust) -> Unit
  because "Update trust."
{
  item.trust := t
}
`;
    const res = mustCheck([
      { file: 'flow_clean.canon', src: srcNoGhost },
      { file: 'flow_ghost.canon', src: srcWithGhost },
    ]);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const storeFiles = generateTsStoreProgram(res.program, {});
    expect(storeFiles.some(f => f.path.endsWith('flow_clean.store.canon.ts'))).toBe(true);
    expect(storeFiles.some(f => f.path.endsWith('flow_clean.commands.canon.ts'))).toBe(true);
    expect(storeFiles.some(f => f.path.endsWith('flow_clean.inmemory.canon.ts'))).toBe(true);
    expect(storeFiles.some(f => f.path.endsWith('flow_clean.adapter-hooks.canon.ts'))).toBe(true);
    expect(storeFiles.some(f => f.path.endsWith('flow_ghost.adapter-hooks.canon.ts'))).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-store-strict-'));
    try {
      const tsFilePaths: string[] = [];
      for (const f of storeFiles) {
        const p = join(dir, f.path);
        writeFileSync(p, f.content, 'utf8');
        tsFilePaths.push(p);
      }
      const tscBin = join(process.cwd(), 'node_modules', '.bin', 'tsc');
      const resTsc = (() => {
        try {
          execFileSync(
            tscBin,
            [
              '--strict',
              '--noUnusedLocals',
              '--noUnusedParameters',
              '--exactOptionalPropertyTypes',
              '--declaration',
              '--noEmit',
              '--allowImportingTsExtensions',
              '--target',
              'ES2022',
              '--module',
              'NodeNext',
              '--moduleResolution',
              'NodeNext',
              ...tsFilePaths,
            ],
            { encoding: 'utf8', cwd: dir },
          );
          return '';
        } catch (e: unknown) {
          const err = e as { stdout?: string; stderr?: string; message?: string };
          return `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`.trim();
        }
      })();
      expect(resTsc).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
