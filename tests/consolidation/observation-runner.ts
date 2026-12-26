import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SpecFile } from '../../src/core/ast.ts';
import { checkProgram } from '../../src/core/checker.ts';
import type { Diagnostic } from '../../src/core/diagnostics.ts';
import type { ProgramEnv } from '../../src/core/env.ts';
import { CanonDecimalError, MAX_DECIMAL_PRECISION, pow10 } from '../../src/core/eval/decimal.ts';
import { EvalAbortError, evalIrRule, type CanonValue } from '../../src/core/evaluator.ts';
import { getOrLowerArea } from '../../src/core/ir/lower.ts';
import { parse } from '../../src/core/parser.ts';
import { linkZodIntoDir, resolveTscBin, runPython } from '../helpers/runtime-env.ts';
import {
  canonicalSerialize,
  isTaggedDecimal,
  SCHEMA_VERSION,
  tagBigInt,
  tagDecimal,
  tagMap,
  tagOptionNone,
  tagOptionSome,
  tagSet,
  type ObservationRecord,
  type OutcomePayload,
} from './observation-types.ts';

export interface InlineSpecCheckResult {
  readonly program: ProgramEnv | null;
  readonly ast: SpecFile | null;
  readonly diagnostics: readonly Diagnostic[];
  readonly errors: readonly Diagnostic[];
}

export interface TsModuleRunResult {
  readonly tscOk: boolean;
  readonly tscOutput: string;
  readonly runStatus: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: unknown;
}

export interface PyModuleRunResult {
  readonly compileOk: boolean;
  readonly compileOutput: string;
  readonly runStatus: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: unknown;
}

export interface ObservationDiff {
  readonly equal: boolean;
  readonly diffs: readonly string[];
}

export function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): T | Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const out = fn(dir);
    if (out !== null && (typeof out === 'object' || typeof out === 'function') && typeof (out as PromiseLike<T>).then === 'function') {
      return (out as Promise<T>).finally(cleanup);
    }
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function checkInlineSpec(src: string, file = 'inline.canon'): InlineSpecCheckResult {
  const { ast, diagnostics: parseDiags } = parse(src, file, { checkFileName: false });
  if (ast === null) {
    return { program: null, ast: null, diagnostics: parseDiags, errors: parseDiags.filter(d => d.severity === 'error') };
  }
  const { program, diagnostics: checkDiags } = checkProgram([ast]);
  const diagnostics = [...parseDiags, ...checkDiags];
  return { program, ast, diagnostics, errors: diagnostics.filter(d => d.severity === 'error') };
}

export function canonValueToTagged(value: CanonValue): unknown {
  switch (value.kind) {
    case 'unit':
      return { $unit: true };
    case 'bool':
    case 'string':
      return value.value;
    case 'int':
      return tagBigInt(value.value);
    case 'decimal':
      return tagDecimal(value.mantissa, undefined, value.scale);
    case 'timestamp':
      return { $timestamp: value.ticks.toString(10) };
    case 'duration':
      return { $duration: value.ticks.toString(10) };
    case 'enum':
    case 'lattice':
      return { $enum: `${value.name}.${value.member}`, ordinal: value.ordinal };
    case 'option':
      return value.value === null ? tagOptionNone() : tagOptionSome(canonValueToTagged(value.value));
    case 'result':
      return { $result: value.ok ? 'ok' : 'err', value: canonValueToTagged(value.value) };
    case 'set':
      return tagSet(value.elements.map(canonValueToTagged));
    case 'list':
      return value.elements.map(canonValueToTagged);
    case 'tuple':
      return { $tuple: value.elements.map(canonValueToTagged) };
    case 'map':
      return tagMap(value.entries.map(e => [canonValueToTagged(e.key), canonValueToTagged(e.value)] as const));
    case 'record': {
      const fields: Record<string, unknown> = {};
      for (const f of value.fields) fields[f.name] = canonValueToTagged(f.value);
      return value.typeName !== undefined ? { $record: value.typeName, fields: canonicalSerialize(fields) } : canonicalSerialize(fields);
    }
    case 'union':
      return { $union: `${value.typeName}.${value.variant}`, ordinal: value.ordinal, args: value.args.map(canonValueToTagged) };
    case 'handle':
      return { $handle: value.entityKind, id: value.id };
    case 'interval':
      return { $interval: [canonValueToTagged(value.start), canonValueToTagged(value.end)] };
    case 'opaque_val':
      return { $opaqueVal: `${value.area}.${value.typeName}:${value.id}` };
    case 'opaque':
      return { $opaque: value.typeLabel };
  }
}

export function runCoreRule(program: ProgramEnv, areaName: string, ruleName: string, args: readonly CanonValue[]): OutcomePayload {
  const area = program.areas.get(areaName);
  if (area === undefined) return { kind: 'runtime_error', errorClass: 'MissingArea', message: `Area "${areaName}" not found.` };
  const irArea = getOrLowerArea(area, program);
  const rule = irArea.rulesByName.get(ruleName);
  if (rule === undefined)
    return { kind: 'runtime_error', errorClass: 'MissingRule', message: `Rule "${ruleName}" not found in "${areaName}".` };
  try {
    const val = evalIrRule(rule, args, irArea, area, program, 0);
    return { kind: 'ok', value: canonValueToTagged(val) };
  } catch (err) {
    if (err instanceof CanonDecimalError) return { kind: 'refusal', code: err.code, message: err.message };
    if (err instanceof EvalAbortError) return { kind: 'refusal', code: err.name, message: err.message };
    const e = err instanceof Error ? err : new Error(String(err));
    return { kind: 'runtime_error', errorClass: e.name || 'Error', message: e.message };
  }
}

function tryParseJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (trimmed === '') return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split('\n');
    const last = lines[lines.length - 1];
    if (last === undefined || last === trimmed) return undefined;
    try {
      return JSON.parse(last);
    } catch {
      return undefined;
    }
  }
}

function writeFilesInto(dir: string, files: Readonly<Record<string, string>>): string[] {
  const written: string[] = [];
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
    written.push(relPath);
  }
  return written;
}

export function runTsGeneratedModule(
  files: Readonly<Record<string, string>>,
  driverCode: string,
  opts?: {
    readonly linkZod?: boolean;
    readonly checkDeclarations?: boolean;
    readonly runtime?: 'bun' | 'node';
    readonly timeoutMs?: number;
  },
): TsModuleRunResult {
  const timeout = opts?.timeoutMs ?? 30_000;
  return withTempDir('canon-ts-obs-', dir => {
    const written = writeFilesInto(dir, { ...files, '__driver__.ts': driverCode });
    if (opts?.linkZod) linkZodIntoDir(dir);
    let tscOk = true;
    let tscOutput = '';
    if (opts?.checkDeclarations !== false) {
      const tscBin = resolveTscBin();
      const tsTargets = written.filter(p => p.endsWith('.ts') || p.endsWith('.mts'));
      const tscRes = spawnSync(
        tscBin,
        [
          '--noEmit',
          '--strict',
          '--declaration',
          '--allowImportingTsExtensions',
          '--target',
          'ES2023',
          '--module',
          'Preserve',
          '--moduleResolution',
          'Bundler',
          '--skipLibCheck',
          ...tsTargets,
        ],
        { cwd: dir, encoding: 'utf8', timeout },
      );
      tscOk = tscRes.status === 0;
      tscOutput = `${tscRes.stdout ?? ''}${tscRes.stderr ?? ''}`.trim();
    }
    const runtime = opts?.runtime ?? 'bun';
    const cmdArgs = runtime === 'bun' ? ['run', '__driver__.ts'] : ['__driver__.ts'];
    const runRes = spawnSync(runtime, cmdArgs, { cwd: dir, encoding: 'utf8', timeout });
    const stdout = runRes.stdout ?? '';
    const stderr = runRes.stderr ?? '';
    return { tscOk, tscOutput, runStatus: runRes.status, stdout, stderr, parsed: tryParseJson(stdout) };
  }) as TsModuleRunResult;
}

export function runPyGeneratedModule(
  files: Readonly<Record<string, string>>,
  driverScript: string,
  opts?: { readonly requireModules?: readonly string[]; readonly timeoutMs?: number },
): PyModuleRunResult {
  const timeout = opts?.timeoutMs ?? 30_000;
  return withTempDir('canon-py-obs-', dir => {
    const written = writeFilesInto(dir, { ...files, '__driver__.py': driverScript });
    const pyTargets = written.filter(p => p.endsWith('.py'));
    const compileRes = runPython(['-m', 'py_compile', ...pyTargets], { cwd: dir, timeout, requireModules: opts?.requireModules });
    const compileOk = compileRes.status === 0;
    const compileOutput = `${compileRes.stdout ?? ''}${compileRes.stderr ?? ''}`.trim();
    const runRes = runPython(['__driver__.py'], { cwd: dir, timeout, requireModules: opts?.requireModules });
    const stdout = runRes.stdout ?? '';
    const stderr = runRes.stderr ?? '';
    return { compileOk, compileOutput, runStatus: runRes.status, stdout, stderr, parsed: tryParseJson(stdout) };
  }) as PyModuleRunResult;
}

export function makeObservation(
  partial: Partial<ObservationRecord> & Pick<ObservationRecord, 'fixture' | 'target' | 'phase' | 'outcome'>,
): ObservationRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    fixture: partial.fixture,
    seed: partial.seed ?? 0,
    target: partial.target,
    phase: partial.phase,
    step: partial.step ?? 0,
    outcome: partial.outcome,
    stateDelta: partial.stateDelta ?? [],
    created: partial.created ?? [],
    deleted: partial.deleted ?? [],
    effects: partial.effects ?? [],
    guardHits: partial.guardHits ?? [],
  };
}

export function validateDecimalDomain(value: unknown): readonly string[] {
  if (!isTaggedDecimal(value)) return ['value is not a tagged $decimal'];
  const { mantissa, precision, scale } = value.$decimal;
  const errs: string[] = [];
  if (!/^-?[0-9]+$/.test(mantissa)) errs.push(`invalid decimal mantissa "${mantissa}"`);
  if (!Number.isInteger(scale) || scale < 0 || scale > MAX_DECIMAL_PRECISION) errs.push(`invalid decimal scale ${String(scale)}`);
  if (precision !== undefined) {
    if (!Number.isInteger(precision) || precision < 1 || precision > MAX_DECIMAL_PRECISION) {
      errs.push(`invalid decimal precision ${String(precision)}`);
    } else if (scale > precision) {
      errs.push(`decimal scale ${String(scale)} exceeds precision ${String(precision)}`);
    } else if (/^-?[0-9]+$/.test(mantissa)) {
      const m = BigInt(mantissa);
      const abs = m < 0n ? -m : m;
      const limit = pow10(precision);
      if (abs >= limit) errs.push(`decimal mantissa ${mantissa} exceeds precision ${String(precision)} bound (< ${limit.toString()})`);
    }
  }
  return errs;
}

function diffCanonical(path: string, expected: unknown, actual: unknown, diffs: string[]): void {
  if (Object.is(expected, actual)) return;
  if (
    expected === null ||
    actual === null ||
    typeof expected !== typeof actual ||
    typeof expected !== 'object' ||
    typeof actual !== 'object'
  ) {
    diffs.push(`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    return;
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      diffs.push(`${path}: array mismatch (${JSON.stringify(expected)} vs ${JSON.stringify(actual)})`);
      return;
    }
    if (expected.length !== actual.length) diffs.push(`${path}.length: expected ${expected.length}, got ${actual.length}`);
    const len = Math.min(expected.length, actual.length);
    for (let i = 0; i < len; i++) diffCanonical(`${path}[${i}]`, expected[i], actual[i], diffs);
    return;
  }
  const eRec = expected as Record<string, unknown>;
  const aRec = actual as Record<string, unknown>;
  const eKeys = Object.keys(eRec).sort();
  const aKeys = Object.keys(aRec).sort();
  if (eKeys.length !== aKeys.length || eKeys.some((k, i) => k !== aKeys[i])) {
    diffs.push(`${path}.keys: expected [${eKeys.join(',')}], got [${aKeys.join(',')}]`);
    return;
  }
  for (const k of eKeys) diffCanonical(`${path}.${k}`, eRec[k], aRec[k], diffs);
}

export function compareObservations(expected: ObservationRecord, actual: ObservationRecord): ObservationDiff {
  const diffs: string[] = [];
  if (expected.outcome.kind !== actual.outcome.kind) {
    diffs.push(`outcome.kind: expected "${expected.outcome.kind}", got "${actual.outcome.kind}"`);
  } else {
    diffCanonical('outcome', canonicalSerialize(expected.outcome), canonicalSerialize(actual.outcome), diffs);
  }
  for (const field of ['stateDelta', 'created', 'deleted', 'effects', 'guardHits'] as const) {
    diffCanonical(field, canonicalSerialize(expected[field]), canonicalSerialize(actual[field]), diffs);
  }
  return { equal: diffs.length === 0, diffs };
}

export interface RustModuleRunResult {
  readonly compileOk: boolean;
  readonly compileOutput: string;
  readonly runStatus: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: unknown;
}

export interface RustModuleRunOptions {
  readonly workspaceRoot?: string;
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly mainRs: string;
  readonly cargoDependencies?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

/**
 * Compiles and executes generated Rust (Edition 2024 only) either standalone via
 * `rustc --edition 2024` or through the cached offline Cargo harness when `cargoDependencies` is set.
 */
export async function runRustGeneratedModule(options: RustModuleRunOptions): Promise<RustModuleRunResult> {
  const { compileAndRunCargoHarness, compileAndRunRustStandalone } = await import('../../src/targets/rust/rs-exec.ts');
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const hasDeps = options.cargoDependencies !== undefined && Object.keys(options.cargoDependencies).length > 0;
  const res = hasDeps
    ? compileAndRunCargoHarness({
        crateName: 'canon_obs_runner',
        cargoToml: [
          '[package]',
          'name = "canon_obs_runner"',
          'version = "0.1.0"',
          'edition = "2024"',
          '',
          '[dependencies]',
          ...Object.entries(options.cargoDependencies!).map(([k, v]) => `${k} = "${v}"`),
          '',
        ].join('\n'),
        files: [...options.files, { path: 'src/main.rs', content: options.mainRs }],
        targetDir: join(workspaceRoot, '.canon/cache/rust-target'),
        subcommand: 'run',
        parseJson: true,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      })
    : compileAndRunRustStandalone({
        files: [...options.files, { path: 'main.rs', content: options.mainRs }],
        entry: 'main.rs',
        cacheDir: join(workspaceRoot, '.canon/cache/rust-target/standalone'),
        parseJson: true,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
  const anyRes = res as {
    ok?: boolean;
    exitCode?: number | null;
    stdout?: string;
    stderr?: string;
    error?: string;
    json?: unknown;
  };
  const stdout = anyRes.stdout ?? '';
  const stderr = anyRes.stderr ?? anyRes.error ?? '';
  let parsed: unknown = anyRes.json;
  if (parsed === undefined && stdout.trim().startsWith('{')) {
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      parsed = undefined;
    }
  }
  return {
    compileOk: anyRes.ok === true,
    compileOutput: stderr,
    runStatus: anyRes.exitCode ?? (anyRes.ok ? 0 : 1),
    stdout,
    stderr,
    parsed,
  };
}
