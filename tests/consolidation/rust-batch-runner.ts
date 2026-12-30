/**
 * Batched offline Cargo runner for differential Core ≡ TS/Zod 4 ≡ Py/Pydantic v2 ≡ Rust/Serde tests.
 */

import type { ProgramEnv } from '../../src/core/env.ts';
import type { CodecOptions } from '../../src/core/config-codec.ts';
import { compileRustFamily } from '../../src/targets/rust/family.ts';
import { rsAreaFileStem, rsModuleName, rsSnakeName } from '../../src/targets/rust/codegen/context.ts';
import { runRustGeneratedModule } from './observation-runner.ts';

export const OFFLINE_SERDE_DEPS = {
  serde: '=1.0.229',
  serde_json: '=1.0.154',
} as const;

export interface RustWireProbeBatchItem {
  readonly areaName: string;
  readonly program: ProgramEnv;
  readonly codec: CodecOptions;
  readonly probes: readonly {
    readonly typeName: string;
    readonly rawJsonPayloads: readonly string[];
  }[];
}

export interface RustWireProbeResult {
  readonly appWire: Readonly<Record<string, boolean[]>>;
  readonly serdeWire: Readonly<Record<string, boolean[]>>;
}

function escapeRustRawLit(s: string): string {
  // Always safe for arbitrary JSON strings (no `#` escaping collisions).
  return JSON.stringify(s);
}

/**
 * Compiles all given areas (`app` + `serde`) into one offline Cargo crate and
 * evaluates every probe payload via both zero-dep `from_json_<type>` and
 * `serde_json::from_str::<Serde<Type>>`.
 */
export async function runRustWireProbeBatch(
  items: readonly RustWireProbeBatchItem[],
  timeoutMs = 60_000,
): Promise<Readonly<Record<string, RustWireProbeResult>>> {
  const files: { path: string; content: string }[] = [];
  let sharedRuntime: string | undefined;
  const modDecls: string[] = ['mod _runtime;'];
  const mainLines: string[] = [
    'fn json_bools(bs: &[bool]) -> String {',
    '    let parts: Vec<&str> = bs.iter().map(|b| if *b { "true" } else { "false" }).collect();',
    '    format!("[{}]", parts.join(","))',
    '}',
    'fn main() {',
    '    let mut area_entries: Vec<String> = Vec::new();',
  ];

  for (const item of items) {
    const modName = rsModuleName(item.areaName);
    const serdeModName = `${modName}_serde`;
    const stem = rsAreaFileStem(item.areaName);
    const out = compileRustFamily(item.program, {
      features: ['app', 'validator'],
      codec: item.codec,
      defaultOutDir: 'gen',
      skipRuntimeShake: true,
    });
    const rtFile = out.find(f => f.path.endsWith('_runtime.canon.rs'));
    const appFile = out.find(f => f.path.endsWith(`${stem}.canon.rs`) && !f.path.endsWith('.serde.canon.rs'));
    const serdeFile = out.find(f => f.path.endsWith(`${stem}.serde.canon.rs`));
    if (!rtFile || !appFile || !serdeFile) {
      throw new Error(`Missing Rust app/serde emission for area '${item.areaName}'`);
    }
    if (sharedRuntime === undefined) {
      sharedRuntime = rtFile.content;
      files.push({ path: 'src/_runtime.rs', content: sharedRuntime });
    }
    files.push({ path: `src/${modName}.rs`, content: appFile.content });
    files.push({ path: `src/${serdeModName}.rs`, content: serdeFile.content });
    modDecls.push(`mod ${modName};`, `mod ${serdeModName};`);

    mainLines.push('    {');
    mainLines.push('        let mut app_entries: Vec<String> = Vec::new();');
    mainLines.push('        let mut serde_entries: Vec<String> = Vec::new();');
    for (const p of item.probes) {
      const fnStem = rsSnakeName(p.typeName).replace(/^r#/, '');
      const payloadsLit = p.rawJsonPayloads.map(escapeRustRawLit).join(', ');
      mainLines.push(`        let _ps: &[&str] = &[${payloadsLit}];`);
      mainLines.push(`        let _app_ok: Vec<bool> = _ps.iter().map(|s| ${modName}::from_json_${fnStem}(s).is_ok()).collect();`);
      mainLines.push(`        let _serde_ok: Vec<bool> = _ps.iter().map(|s| ${serdeModName}::from_serde_json_${fnStem}(s).is_ok()).collect();`);
      mainLines.push(`        app_entries.push(format!("{}:{}", ${JSON.stringify(JSON.stringify(p.typeName))}, json_bools(&_app_ok)));`);
      mainLines.push(`        serde_entries.push(format!("{}:{}", ${JSON.stringify(JSON.stringify(p.typeName))}, json_bools(&_serde_ok)));`);
    }
    mainLines.push(
      `        area_entries.push(format!("{{\\"area\\":{},\\"appWire\\":{{{}}},\\"serdeWire\\":{{{}}}}}", ${JSON.stringify(JSON.stringify(item.areaName))}, app_entries.join(","), serde_entries.join(",")));`,
    );
    mainLines.push('    }');
  }

  mainLines.push(
    '    println!("{{\\"areas\\":[{}]}}", area_entries.join(","));',
    '}',
  );

  const mainRs = `${modDecls.join('\n')}\n${mainLines.join('\n')}\n`;
  const run = await runRustGeneratedModule({
    files,
    mainRs,
    cargoDependencies: OFFLINE_SERDE_DEPS,
    timeoutMs,
  });
  if (!run.compileOk) {
    throw new Error(`Rust wire probe compile failed:\n${run.compileOutput}`);
  }
  if (run.runStatus !== 0) {
    throw new Error(`Rust wire probe run failed (status=${String(run.runStatus)}):\n${run.stderr}`);
  }
  const raw = run.parsed as { areas: readonly { area: string; appWire: Record<string, boolean[]>; serdeWire: Record<string, boolean[]> }[] };
  const map: Record<string, RustWireProbeResult> = {};
  for (const a of raw.areas) {
    map[a.area] = { appWire: a.appWire, serdeWire: a.serdeWire };
  }
  return map;
}
