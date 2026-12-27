import { decodeWitness, makeDiagnostic, type Diagnostic } from '../core/index.ts';
import { rsTaskReproDomainVerdict, rsTaskReproRedToGreenPolicy } from '../targets/rust/canon_rust.rules.canon.ts';
import { emitAllRustOracles, runRsBindsCheck, withTempRsDir } from './task-repro-rust-helpers.ts';
import { verifyTargetReproEntries, type TargetReproParams } from './task-repro-runner.ts';

export type RustReproParams = TargetReproParams;

/**
 * Verifies Rust `repro { example ... on adapter("<id>") | on binds }` across HEAD
 * and cached `base` worktrees using `canon_rust`'s `rsTaskReproDomainVerdict` and
 * `rsTaskReproRedToGreenPolicy` rules (`E703` / `E707` / `E708`).
 */
export async function verifyRustReproEntries(params: RustReproParams): Promise<readonly Diagnostic[]> {
  return verifyTargetReproEntries(params, {
    target: 'rust',
    displayName: 'Rust',
    withTempDir: withTempRsDir,
    emitOracles: emitAllRustOracles,
    validateTraceDomain: (entry, trace, taskFile) => {
      const decoded = decodeWitness({
        raw: {
          version: 1,
          obligationId: `repro:${entry.area}:${entry.exampleName}`,
          area: entry.area,
          law: entry.exampleName,
          mode: 'stateful',
          stateOrigin: 'init',
          guardFingerprint: `repro:${entry.area}:${entry.exampleName}`,
          trace,
        },
        expectedFingerprint: `repro:${entry.area}:${entry.exampleName}`,
        expectedArea: entry.area,
        expectedLaw: entry.exampleName,
        handlesLive: true,
        traceLegal: true,
      });
      const domainStatus = rsTaskReproDomainVerdict(
        decoded.flags.fingerprintMatches,
        decoded.flags.argsInDomain,
        decoded.flags.handlesLive,
        true,
      );
      if (domainStatus !== 'task_repro_domain_ok') {
        return makeDiagnostic(
          'E703',
          taskFile,
          entry.span,
          `Repro witness ${entry.area}::"${entry.exampleName}" failed domain validation (${domainStatus}).`,
          { area: entry.area },
        );
      }
      return null;
    },
    runAdapterTest: async opts => {
      const { runRustAreaTests } = await import('../targets/rust/test-runner.ts');
      return runRustAreaTests({
        area: opts.area,
        program: opts.program,
        config: opts.config,
        workspaceRoot: opts.workspaceRoot,
        outGenDir: opts.outGenDir,
        oracleCode: opts.oracleCode,
        oracleFileName: opts.oracleFileName,
        ...(opts.adapterClauseOverrideArea !== undefined ? { adapterClauseOverrideArea: opts.adapterClauseOverrideArea } : {}),
        reproMode: 'witness-only',
        selectedAdapterIds: [opts.adapterId],
        witnesses: [{ path: opts.exampleName, trace: opts.trace }],
        ...(opts.draft ? { draft: true } : {}),
      });
    },
    runBindsCheck: opts =>
      runRsBindsCheck(opts.irEx, opts.irArea, opts.area, opts.program, opts.config, opts.workspaceRoot, opts.checkSchemas, opts.draft),
    shouldEmitE707: (basePasses, headPasses) => rsTaskReproRedToGreenPolicy(basePasses, headPasses) === 'rs_repro_base_passes_e707',
  });
}
