import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../../src/core/index.ts';
import { ensureAreaPortPlans } from '../../src/core/checker/port-check.ts';
import {
  assertNotInActiveTx,
  classifyIdempotentWrite,
  classifyPortMetadataReview,
  forbiddenPortPath,
  withActiveTxScope,
  type PortRefContext,
} from '../../src/core/glue/port-plan.ts';
import { emitTsPortsModule } from '../../src/targets/ts/codegen/glue-ports.ts';

function parseAndCheckClean(src: string, file: string) {
  const parsed = parse(src, file);
  const parseErrors = parsed.diagnostics.filter(d => d.severity === 'error');
  if (parsed.ast === null || parseErrors.length > 0) {
    return { kind: 'parse_error' as const, diagnostics: parseErrors };
  }
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return { kind: 'checked' as const, diagnostics: checked.diagnostics };
}

/** Executes real `checkProgram` to verify `port op` Result return (`E823`) and ghost leak (`E320`). */
export function liveClassifyPortOpSig(returnsResult: boolean, exposesGhost: boolean): string {
  const retType = returnsResult ? 'Result<Int, String>' : 'Int';
  const param = exposesGhost ? 'secret: SecretEnt' : 'x: Int';
  const ghostDecl = exposesGhost ? 'entity SecretEnt bound 4 { id: String, ghost internal_note: String }\n' : '';
  const src = `canon 1.0\narea p\n${ghostDecl}port P because "Live sig check." {\n  op f(${param}) -> ${retType}\n    because "Op."\n}\n`;
  const res = parseAndCheckClean(src, 'p.canon');
  if (res.kind === 'parse_error') return 'port_sig_parse_error';
  if (res.diagnostics.some(d => d.code === 'E823')) return 'port_sig_reject_e823';
  if (res.diagnostics.some(d => d.code === 'E320')) return 'port_sig_reject_ghost_payload_e320';
  return 'port_sig_ok';
}

interface ContextFixture {
  readonly label: string;
  readonly body: string;
  readonly ownerName: string;
}

function buildContextFixtures(ctx: PortRefContext): readonly ContextFixture[] {
  switch (ctx) {
    case 'ctx_host_glue_or_fake':
      return [{ label: 'pure_ok', body: 'pub rule pure_ok(n: Int) -> Int\n  because "ok."\n  = n + 1', ownerName: 'pure_ok' }];
    case 'ctx_const_or_invariant':
      return [
        { label: 'const', body: 'pub const C: Result<Int, String> = {{CALL}}(1)', ownerName: 'C' },
        { label: 'invariant', body: 'invariant inv_bad because "i." {\n  is_ok({{CALL}}(state.count))\n}', ownerName: 'inv_bad' },
      ];
    case 'ctx_extern_contract':
      return [{ label: 'extern', body: 'pub extern fn e(n: Int) -> Int\n  requires is_ok({{CALL}}(n))\n  because "e."', ownerName: 'e' }];
    case 'ctx_query_or_action':
      return [
        { label: 'query', body: 'pub query q(n: Int) -> Result<Int, String>\n  because "q." {\n  return {{CALL}}(n)\n}', ownerName: 'q' },
        {
          label: 'action',
          body: 'pub action act(n: Int)\n  because "a." {\n  requires is_ok({{CALL}}(n))\n  state.count := n\n}',
          ownerName: 'act',
        },
      ];
    case 'ctx_rule_or_grid':
      return [
        { label: 'rule', body: 'pub rule r(n: Int) -> Result<Int, String>\n  because "r."\n  = {{CALL}}(n)', ownerName: 'r' },
        {
          label: 'grid',
          body: 'pub grid g(n: Int) -> Result<Int, String>\n  because "g."\n{\n  | n | => out |\n  | _ | => {{CALL}}(n) |\n}',
          ownerName: 'g',
        },
      ];
    case 'ctx_view':
      return [{ label: 'view', body: 'view V of Item\n  because "v." {\n  redact val when is_ok({{CALL}}(val))\n}', ownerName: 'V' }];
    case 'ctx_check_or_effect':
      return [
        { label: 'check', body: 'check chk(n: Int) ! Err\n  because "c." {\n  refuse when is_ok({{CALL}}(n)) => bad\n}', ownerName: 'chk' },
        {
          label: 'effect',
          body: 'effect eff(n: Int)\n  because "ef." {\n  state.count := if is_ok({{CALL}}(n)) then 1 else 0\n}',
          ownerName: 'eff',
        },
      ];
    case 'ctx_component':
      // Canon 1.0 has no ComponentDecl AST node yet; verify component-init rule isolation + pure policy check.
      return [
        {
          label: 'component_init',
          body: 'pub rule component_init(n: Int) -> Result<Int, String>\n  because "comp."\n  = {{CALL}}(n)',
          ownerName: 'component_init',
        },
      ];
  }
}

/**
 * Executes real `checkProgram` to verify `port` context isolation (`E822`).
 * Never returns `'port_context_reject_e822'` on parse error or fallthrough.
 * For every forbidden `PortRefContext`, requires BOTH direct AND helper-mediated transitive
 * `E822` diagnostics with call paths.
 */
export function liveClassifyPortContext(ctx: PortRefContext): string {
  const header =
    'canon 1.0\narea ctx\nentity Item bound 2 { id: String, val: Int }\nenum Err = bad\nstate { count: Int = 0 }\nport P because "Live ctx check." {\n  op read(n: Int) -> Result<Int, String>\n    because "r."\n}\n';
  const helper = 'rule helper(n: Int) -> Result<Int, String>\n  because "h."\n  = P.read(n)\n';
  const fixtures = buildContextFixtures(ctx);

  if (ctx === 'ctx_host_glue_or_fake') {
    for (const fx of fixtures) {
      const res = parseAndCheckClean(`${header}${fx.body}\n`, 'ctx.canon');
      if (res.kind === 'parse_error') return 'port_context_parse_error';
      if (res.diagnostics.some(d => d.code === 'E822')) return 'port_context_unexpected_e822';
    }
    return 'port_context_ok';
  }

  // Also verify policy helper itself agrees for ctx_component and all other forbidden contexts.
  const policyHit = forbiddenPortPath(ctx, { helpers: ['helper'], terminal: 'ctx::P', kind: 'dep_port' });
  if (policyHit === null) return 'port_context_missing_e822';

  for (const fx of fixtures) {
    // 1. Direct P.read(...) must emit E822 referencing ctx::P for this owner.
    const directSrc = `${header}${fx.body.replace('{{CALL}}', 'P.read')}\n`;
    const directRes = parseAndCheckClean(directSrc, 'ctx.canon');
    if (directRes.kind === 'parse_error') return 'port_context_parse_error';
    const hasDirectE822 = directRes.diagnostics.some(
      d => d.code === 'E822' && d.message.includes(`"${fx.ownerName}"`) && d.message.includes('path: ctx::P'),
    );
    if (!hasDirectE822) return 'port_context_missing_e822';

    // 2. Helper-mediated transitive helper(...) must emit E822 with call path ctx::helper -> ctx::P.
    const transSrc = `${header}${helper}${fx.body.replace('{{CALL}}', 'helper')}\n`;
    const transRes = parseAndCheckClean(transSrc, 'ctx.canon');
    if (transRes.kind === 'parse_error') return 'port_context_parse_error';
    const hasTransE822 = transRes.diagnostics.some(
      d => d.code === 'E822' && d.message.includes(`"${fx.ownerName}"`) && d.message.includes('ctx::helper -> ctx::P'),
    );
    if (!hasTransE822) return 'port_context_missing_e822';
  }
  return 'port_context_reject_e822';
}

/** Executes real `withActiveTxScope` + `assertNotInActiveTx` (`G05`). */
export function liveClassifyRuntimeTxTrap(txActive: boolean): string {
  try {
    if (txActive) {
      withActiveTxScope(() => assertNotInActiveTx('LivePort', 'op'));
    } else {
      assertNotInActiveTx('LivePort', 'op');
    }
    return 'tx_port_trap_ok';
  } catch (err) {
    return err instanceof Error && err.message.includes('E822') ? 'tx_port_trap_abort_e822' : 'tx_port_trap_unexpected_error';
  }
}

export function liveClassifyPortMeta(ambiguous: boolean, canSynth: boolean, hasHandler: boolean): string {
  return classifyPortMetadataReview(ambiguous, canSynth, hasHandler);
}

interface IdemProbeResults {
  readonly nonIdemCommits: number;
  readonly firstCommits: number;
  readonly replayCommits: number;
  readonly replayMatchedReceipt: boolean;
  readonly hashMismatchCode: string | null;
  readonly hashMismatchCommits: number;
  readonly frameMismatchCode: string | null;
  readonly frameMismatchCommits: number;
}

let cachedIdemProbe: IdemProbeResults | null = null;

function runLiveIdemFakeProbe(): IdemProbeResults {
  if (cachedIdemProbe !== null) return cachedIdemProbe;
  const src = [
    'canon 1.0',
    'area idem_probe',
    'pub port BlobStore because "Live idempotency probe." {',
    '  @idempotent',
    '  op put_blob(operation_id: String, payload_hash: String, frame: Int) -> Result<Int, String>',
    '    because "Idempotent write."',
    '  op put_raw(operation_id: String, payload_hash: String, frame: Int) -> Result<Int, String>',
    '    because "Non-idempotent write."',
    '}',
  ].join('\n');
  const parsed = parse(src, 'idem_probe.canon');
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
    throw new Error('Failed to parse idem_probe.canon');
  }
  const checked = checkProgram([{ file: 'idem_probe.canon', ast: parsed.ast }]);
  const area = checked.program.areaOrder[0]!;
  const plans = [...ensureAreaPortPlans(area, checked.program).values()];
  const tsCode = emitTsPortsModule('idem_probe', plans, { area, program: checked.program });

  const dir = mkdtempSync(join(tmpdir(), 'canon-idem-probe-'));
  try {
    writeFileSync(join(dir, 'ports.ts'), tsCode);
    writeFileSync(
      join(dir, 'run.ts'),
      `
import { createFakeBlobStorePort, CanonPortError } from './ports.ts';
let seq = 0n;
const handler = {
  async putBlob(_op, _hash, frame) { seq += 1n; return { ok: true, value: seq * 100n + frame }; },
  async putRaw(_op, _hash, frame) { seq += 1n; return { ok: true, value: seq * 100n + frame }; },
};
const nonIdem = createFakeBlobStorePort({ handler });
await nonIdem.port.putRaw('op1', 'h1', 1n);
await nonIdem.port.putRaw('op1', 'h1', 1n);

const idem = createFakeBlobStorePort({ handler });
const r1 = await idem.port.putBlob('op2', 'h1', 1n);
const firstCommits = idem.commits;
const r2 = await idem.port.putBlob('op2', 'h1', 1n);
const replayCommits = idem.commits;
const replayMatchedReceipt = r1.ok && r2.ok && r1.value === r2.value;

let hashMismatchCode = null;
try { await idem.port.putBlob('op2', 'h2', 1n); } catch (e) { hashMismatchCode = e instanceof CanonPortError ? e.code : String(e); }
const hashMismatchCommits = idem.commits;

let frameMismatchCode = null;
try { await idem.port.putBlob('op2', 'h1', 2n); } catch (e) { frameMismatchCode = e instanceof CanonPortError ? e.code : String(e); }
const frameMismatchCommits = idem.commits;

console.log(JSON.stringify({
  nonIdemCommits: nonIdem.commits,
  firstCommits,
  replayCommits,
  replayMatchedReceipt,
  hashMismatchCode,
  hashMismatchCommits,
  frameMismatchCode,
  frameMismatchCommits,
}));
`,
    );
    const out = execFileSync(process.execPath, [join(dir, 'run.ts')], { encoding: 'utf8' }).trim();
    cachedIdemProbe = JSON.parse(out) as IdemProbeResults;
    return cachedIdemProbe;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Verifies idempotency both via `classifyIdempotentWrite` AND by executing a real generated
 * `emitTsPortsModule` fake instance on repeated identical vs mutated payloads.
 */
export function liveClassifyIdemWrite(isIdem: boolean, seen: boolean, hashOk: boolean, frameOk: boolean): string {
  const expected = classifyIdempotentWrite(isIdem, seen, hashOk, frameOk);
  const obs = runLiveIdemFakeProbe();
  let observed: string;
  if (!isIdem) {
    observed = obs.nonIdemCommits === 2 ? 'idem_execute_new' : 'idem_bug_unexpected_cache';
  } else if (!seen) {
    observed = obs.firstCommits === 1 ? 'idem_execute_new' : 'idem_bug_bad_first_commit';
  } else if (hashOk && frameOk) {
    observed =
      obs.replayCommits === 1 && obs.replayMatchedReceipt ? 'idem_replay_cached_receipt' : 'idem_bug_duplicate_commit_or_bad_receipt';
  } else if (!hashOk) {
    observed =
      obs.hashMismatchCode === 'IDEM_CONFLICT' && obs.hashMismatchCommits === 1
        ? 'idem_conflict_payload_mismatch'
        : 'idem_bug_missing_hash_conflict';
  } else {
    observed =
      obs.frameMismatchCode === 'IDEM_CONFLICT' && obs.frameMismatchCommits === 1
        ? 'idem_conflict_payload_mismatch'
        : 'idem_bug_missing_frame_conflict';
  }
  return observed === expected ? observed : `idem_mismatch:${observed}:${expected}`;
}
