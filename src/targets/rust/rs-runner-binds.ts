/**
 * Live user Rust binding resolver & verifier for `canon test --target rust`.
 *
 * Resolves `binds fn` / `binds schema` / `binds adapter` endpoints (`for rust` / `for rs`
 * or unqualified in a Rust workspace) relative to the `.canon` file, links the user's
 * `.rs` module via `#[path = "..."] mod user_bind_<n>;` (or Cargo harness when `Cargo.toml`
 * exists), invokes the live Rust function against seeded `CanonRng` inputs, and emits
 * `E506` with counterexample witnesses when behavior diverges from the spec law.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../../core/diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { IrExpr } from '../../core/ir/types.ts';
import { clauseMatchesTarget } from '../../core/target.ts';
import { unwrapType } from '../../core/types.ts';
import { generateRustRuntimeFile } from './codegen/runtime-v09.ts';
import { compileAndRunCargoHarness, compileAndRunRustStandalone, type RustToolchainConfig } from './rs-exec.ts';

export interface ResolvedRustBindFn {
  readonly specName: string;
  readonly rsPath: string;
  readonly symbol: string;
  readonly hasCargoToml: boolean;
  readonly cargoDir?: string;
}

export interface LiveBindRunOutcome {
  readonly diagnostics: readonly Diagnostic[];
  readonly crashes: readonly string[];
  readonly testsRun: number;
  readonly witnesses: readonly {
    readonly area: string;
    readonly law: string;
    readonly seed: number;
    readonly runIndex: number;
    readonly message: string;
    readonly input: unknown;
    readonly shrunk: boolean;
  }[];
}

export interface ResolvedRustHeaderEndpoint {
  readonly name: string;
  readonly rsPath: string;
  readonly symbol: string;
  readonly hasCargoToml: boolean;
  readonly cargoDir?: string;
}

/** Finds the nearest enclosing directory containing `Cargo.toml` (up to 6 levels up). */
export function findNearestCargoDir(startDir: string): string | undefined {
  let cur = resolve(startDir);
  for (let i = 0; i < 6; i++) {
    if (existsSync(resolve(cur, 'Cargo.toml'))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

/** Shared resolver for `binds fn` and `binds adapter` Rust header clauses. */
export function resolveRustHeaderEndpoints(
  area: AreaEnv,
  workspaceRoot: string,
  kind: 'binds_fn' | 'binds_adapter',
): readonly ResolvedRustHeaderEndpoint[] {
  const out: ResolvedRustHeaderEndpoint[] = [];
  const baseDir = dirname(resolve(workspaceRoot, area.file));
  for (const clause of area.header.clauses) {
    if (clause.kind !== kind) continue;
    if (clause.forTarget !== undefined && !clauseMatchesTarget(clause.forTarget.name, 'rust')) continue;
    const rawPath = clause.endpoint.module.value;
    if (!rawPath.endsWith('.rs')) continue;
    const relCandidate = resolve(baseDir, rawPath);
    const wsCandidate = resolve(workspaceRoot, rawPath);
    const rsPath = existsSync(relCandidate) ? relCandidate : existsSync(wsCandidate) ? wsCandidate : relCandidate;
    const cargoDir = findNearestCargoDir(dirname(rsPath));
    out.push({
      name: clause.name.name,
      rsPath,
      symbol: clause.endpoint.exportName.name,
      hasCargoToml: cargoDir !== undefined,
      ...(cargoDir !== undefined ? { cargoDir } : {}),
    });
  }
  return out;
}

/** Collects `binds fn` clauses targeting Rust (`for rust` / `for rs` or unqualified). */
export function resolveRustBindFns(area: AreaEnv, workspaceRoot: string): readonly ResolvedRustBindFn[] {
  return resolveRustHeaderEndpoints(area, workspaceRoot, 'binds_fn').map(ep => ({
    specName: ep.name,
    rsPath: ep.rsPath,
    symbol: ep.symbol,
    hasCargoToml: ep.hasCargoToml,
    ...(ep.cargoDir !== undefined ? { cargoDir: ep.cargoDir } : {}),
  }));
}

function lawCallsBindFn(expr: IrExpr, bindName: string): boolean {
  switch (expr.kind) {
    case 'call':
      return expr.target.name === bindName || expr.args.some(a => lawCallsBindFn(a, bindName));
    case 'paren':
      return lawCallsBindFn(expr.inner, bindName);
    case 'unary':
      return lawCallsBindFn(expr.operand, bindName);
    case 'binary':
      return lawCallsBindFn(expr.left, bindName) || lawCallsBindFn(expr.right, bindName);
    case 'if':
      return (
        lawCallsBindFn(expr.cond, bindName) ||
        lawCallsBindFn(expr.thenExpr, bindName) ||
        lawCallsBindFn(expr.elseExpr, bindName)
      );
    default:
      return false;
  }
}

/**
 * Compiles & executes live user `.rs` `binds fn` modules against laws referencing them.
 * Reports `E506` + witness on failure and `E501` if a declared `.rs` bind file is missing.
 */
export function runLiveRustBindsFnChecks(params: {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly workspaceRoot: string;
  readonly oracleCode: string;
  readonly seed: number;
  readonly runs: number;
  readonly toolchain?: RustToolchainConfig;
}): LiveBindRunOutcome {
  const { area, program, workspaceRoot, oracleCode, seed, runs, toolchain } = params;
  const zeroSpan = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
  const binds = resolveRustBindFns(area, workspaceRoot);
  if (binds.length === 0) {
    return { diagnostics: [], crashes: [], testsRun: 0, witnesses: [] };
  }

  const diagnostics: Diagnostic[] = [];
  const crashes: string[] = [];
  const witnesses: {
    area: string;
    law: string;
    seed: number;
    runIndex: number;
    message: string;
    input: unknown;
    shrunk: boolean;
  }[] = [];

  const irArea = getOrLowerArea(area, program);
  const runtimeRs = generateRustRuntimeFile(new Set(), true);
  let testsRun = 0;

  for (let i = 0; i < binds.length; i++) {
    const b = binds[i]!;
    if (!existsSync(b.rsPath)) {
      diagnostics.push(
        makeDiagnostic('E501', area.file, zeroSpan, `Bound Rust file not found for '${b.specName}': ${b.rsPath}`, {
          area: area.areaName,
        }),
      );
      continue;
    }

    const matchingLaws = irArea.laws.filter(l => l.mode === 'pure' && lawCallsBindFn(l.body, b.specName));
    if (matchingLaws.length === 0) continue;

    // Include the bound `.rs` file directly in `execFiles` so SHA-256 cache always invalidates on user edits!
    const userBindSource = readFileSync(b.rsPath, 'utf8');
    const modDecl = `mod user_bind_${i};\n`;
    const mainLines = [
      'mod _runtime;',
      'mod oracle_mod;',
      modDecl,
      'use _runtime::WireValue;',
      'fn main() {',
      `    let mut rng = oracle_mod::CanonRng::new(${seed}u64);`,
      '    let mut failures: Vec<WireValue> = Vec::new();',
      '    let mut ran: u64 = 0;',
    ];

    for (const law of matchingLaws) {
      if (law.quantifiers.length === 0 || law.quantifiers.some(q => q.kind !== 'vars')) continue;
      const lawVars: { readonly name: string; readonly lo: number; readonly hi: number }[] = [];
      let supported = true;
      for (const q of law.quantifiers) {
        if (q.kind !== 'vars') {
          supported = false;
          break;
        }
        const u = unwrapType(q.varType);
        const lo = u.kind === 'refined' && u.base === 'int' && u.min !== undefined ? Number(u.min) : 0;
        const hi = u.kind === 'refined' && u.base === 'int' && u.max !== undefined ? Number(u.max) : 10_000;
        if (u.kind !== 'int' && !(u.kind === 'refined' && u.base === 'int')) {
          supported = false;
          break;
        }
        for (const n of q.names) lawVars.push({ name: n, lo, hi });
      }
      if (!supported || lawVars.length === 0) continue;

      const bodyExpr = law.body.kind === 'binary' && law.body.op === 'implies' ? law.body.right : law.body;
      if (bodyExpr.kind !== 'binary' || !['>=', '<=', '==', '!=', '>', '<'].includes(bodyExpr.op)) {
        continue;
      }
      const lhsOk = bodyExpr.left.kind === 'call' && bodyExpr.left.target.name === b.specName;
      if (!lhsOk || bodyExpr.left.kind !== 'call') continue;
      const argNames = bodyExpr.left.args.map(a => (a.kind === 'local' ? a.name : null));
      if (argNames.some(n => n === null || !lawVars.some(lv => lv.name === n))) continue;
      const rhsExpr = bodyExpr.right;
      const rhsLit =
        rhsExpr.kind === 'int'
          ? `${rhsExpr.value}i64`
          : rhsExpr.kind === 'local' && lawVars.some(lv => lv.name === rhsExpr.name)
            ? rhsExpr.name
            : null;
      if (rhsLit === null) continue;
      testsRun += 1;
      const genDecls = lawVars.map(lv => `        let ${lv.name} = rng.gen_i64_range(${lv.lo}, ${lv.hi});`).join('\n');
      const callArgs = argNames.join(', ');
      const wireInput =
        lawVars.length === 1
          ? `WireValue::Int(${lawVars[0]!.name} as i128)`
          : `WireValue::Array(vec![${lawVars.map(lv => `WireValue::Int(${lv.name} as i128)`).join(', ')}])`;
      mainLines.push(
        `    for run_i in 0..${runs}u64 {`,
        genDecls,
        `        let actual = user_bind_${i}::${b.symbol}(${callArgs});`,
        '        ran += 1;',
        `        if !(actual ${bodyExpr.op} (${rhsLit})) {`,
        '            failures.push(WireValue::Object(vec![',
        `                (String::from("area"), WireValue::Str(String::from(${JSON.stringify(area.areaName)}))),`,
        `                (String::from("law"), WireValue::Str(String::from(${JSON.stringify(law.name)}))),`,
        `                (String::from("seed"), WireValue::Int(${seed}i128)),`,
        `                (String::from("runIndex"), WireValue::Int(run_i as i128)),`,
        `                (String::from("message"), WireValue::Str(format!("E506: bound Rust fn {} violated {} {}", ${JSON.stringify(b.symbol)}, ${JSON.stringify(bodyExpr.op)}, ${rhsLit}))),`,
        `                (String::from("input"), ${wireInput}),`,
        '                (String::from("shrunk"), WireValue::Bool(false)),',
        '            ]));',
        '            break;',
        '        }',
        '    }',
      );
    }

    mainLines.push(
      '    let out = WireValue::Object(vec![',
      '        (String::from("ran"), WireValue::Int(ran as i128)),',
      '        (String::from("failures"), WireValue::Array(failures)),',
      '    ]);',
      '    println!("{}", out.to_json_string());',
      '}',
      '',
    );

    const execFiles = [
      { path: '_runtime.rs', content: runtimeRs },
      { path: 'oracle_mod.rs', content: oracleCode },
      { path: `user_bind_${i}.rs`, content: userBindSource },
      { path: 'main.rs', content: mainLines.join('\n') },
    ];
    const runRes = b.hasCargoToml && b.cargoDir
      ? compileAndRunCargoHarness({
          crateName: `canon_bind_${i}`,
          cargoToml: `[package]\nname = "canon_bind_${i}"\nversion = "0.1.0"\nedition = "2024"\n`,
          files: execFiles.map(f => ({ path: f.path === 'main.rs' ? 'src/main.rs' : `src/${f.path}`, content: f.content })),
          subcommand: 'run',
          parseJson: true,
          offline: true,
          toolchain,
        })
      : compileAndRunRustStandalone({
          files: execFiles,
          parseJson: true,
          toolchain,
        });

    if (!runRes.ok) {
      const msg = runRes.error ?? runRes.stderr ?? 'live Rust bind run failed';
      crashes.push(msg);
      diagnostics.push(
        makeDiagnostic('E506', area.file, zeroSpan, `Live Rust bind '${b.specName}' failed (${runRes.phase}): ${msg}`, {
          area: area.areaName,
        }),
      );
      continue;
    }

    const parsed = runRes.json as { readonly failures?: readonly (typeof witnesses)[number][] } | undefined;
    for (const f of parsed?.failures ?? []) {
      witnesses.push(f);
      diagnostics.push(
        makeDiagnostic('E506', area.file, zeroSpan, f.message, {
          area: area.areaName,
        }),
      );
    }
  }

  return { diagnostics, crashes, testsRun, witnesses };
}
