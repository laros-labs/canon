import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exampleUsesExternalBindsFnForTarget,
  verifySingleExample,
  type AreaEnv,
  type CanonConfig,
  type Diagnostic,
  type IrArea,
  type IrExample,
  type ProgramEnv,
} from '../core/index.ts';

export async function withTempRsDir<T>(fn: (outDir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'canon-rs-repro-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function emitAllRustOracles(
  program: ProgramEnv,
  targetAreaName: string,
  outGenDir: string,
): Promise<{ readonly oracleCode: string; readonly oracleFileName: string }> {
  const { compileRustFamily } = await import('../targets/rust/family.ts');
  const files = compileRustFamily(program, { features: ['oracle'] });
  let oracleCode = '';
  let oracleFileName = '';
  const targetMod = targetAreaName.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  for (const f of files) {
    writeFileSync(join(outGenDir, f.path), f.content, 'utf8');
    if (f.path === `${targetMod}.oracle.canon.rs` || f.path === `${targetAreaName}.oracle.canon.rs`) {
      oracleCode = f.content;
      oracleFileName = f.path;
    }
  }
  return { oracleCode, oracleFileName };
}

export async function runRsBindsCheck(
  irEx: IrExample,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  config: CanonConfig,
  wsRoot: string,
  checkSchemas: boolean,
  draft?: boolean,
): Promise<{
  readonly ok: boolean;
  readonly crashesOrLoadErr?: boolean;
  readonly msg: string;
  readonly resolvedW411: readonly string[];
}> {
  return withTempRsDir(async tmpDir => {
    if (exampleUsesExternalBindsFnForTarget(irEx, irArea, program, 'rust')) {
      const { runRustAreaTests } = await import('../targets/rust/test-runner.ts');
      const { oracleCode, oracleFileName } = await emitAllRustOracles(program, area.areaName, tmpDir);
      const res = await runRustAreaTests({
        area,
        program,
        config,
        workspaceRoot: wsRoot,
        outGenDir: tmpDir,
        oracleCode,
        oracleFileName,
        reproMode: 'binds-example-only',
        onlyExampleName: irEx.name,
        ...(checkSchemas ? { checkSchemas: true } : {}),
        ...(draft ? { draft: true } : {}),
      });
      const badLoad = res.crashes.length > 0 || res.diagnostics.some((d: Diagnostic) => d.code === 'E501');
      return {
        ok: !badLoad && !res.diagnostics.some((d: Diagnostic) => d.severity === 'error'),
        ...(badLoad ? { crashesOrLoadErr: true } : {}),
        msg: res.crashes[0] ?? res.diagnostics.map((d: Diagnostic) => d.message).join('; '),
        resolvedW411: res.resolvedW411Examples,
      };
    }
    const exDiags: Diagnostic[] = [];
    const specRes = verifySingleExample(irEx, irArea, area, program, exDiags, undefined, { draft });
    if (!specRes.ok || specRes.skippedW411 || exDiags.some(d => d.severity === 'error')) {
      return { ok: false, msg: exDiags.map(d => d.message).join('; '), resolvedW411: [] };
    }
    return { ok: true, msg: '', resolvedW411: [] };
  });
}
