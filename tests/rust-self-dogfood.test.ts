import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkProgram } from '../src/core/checker.ts';
import { parse } from '../src/core/parser.ts';
import {
  clauseMatchesTargetPolicy,
  planValidationOutcome,
  targetFeatureAllowed,
} from '../src/core/canon_core.rules.canon.ts';
import { emittedPathOk, emittedPathsUnique } from '../src/core/canon_registry.rules.canon.ts';
import {
  checkExitCode,
  codegenOutputDir,
  diffExitCode,
  featureSelectionValid,
  fmtExitCode,
  resolveTargetName,
  witnessCacheCliMode,
} from '../src/cli/canon_cli.rules.canon.ts';
import {
  effectiveFcSeed,
  jsonSchemaResidualAction,
  resolveJsonSchemaRecursion,
} from '../src/targets/canon_targets.rules.canon.ts';
import {
  planRsFeatureEmission,
  rsAdapterStepVerdict,
  rsIdentEscapePolicy,
  rsIntReprPolicy,
  rsStoreTraitAccessMode,
} from '../src/targets/rust/canon_rust.rules.canon.ts';
import { compilePythonFamily } from '../src/targets/python/family.ts';
import { compileRustFamily } from '../src/targets/rust/family.ts';
import { discoverCanonFiles, resolveCliWorkspaceConfig } from '../src/cli/workspace.ts';
import { runPyGeneratedModule } from './consolidation/observation-runner.ts';

const ROOT = resolve(import.meta.dir, '..');

function loadSelfProgram() {
  const cfgRes = resolveCliWorkspaceConfig([], ROOT);
  if (!cfgRes.ok) throw new Error(cfgRes.error);
  const files = discoverCanonFiles(ROOT, cfgRes.config.project.specs_dir);
  const asts = files.map(f => {
    const src = readFileSync(f, 'utf8');
    const p = parse(src, f);
    if (p.ast === null || p.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Failed parsing ${f}: ${JSON.stringify(p.diagnostics)}`);
    }
    return p.ast;
  });
  const checked = checkProgram(asts);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) throw new Error(`Self-spec check errors: ${errs[0]!.message}`);
  return checked.program;
}

describe('Canon self-dogfood: all 54 .canon specs (12 areas) in TS vs Python vs Rust Edition 2024', () => {
  test('compiles all 12 Canon self-spec areas together with zero rustc --edition 2024 or Python 3.12+ errors', () => {
    const program = loadSelfProgram();
    expect(program.areaOrder.length).toBeGreaterThanOrEqual(12);
    const emitted = compileRustFamily(program, { features: ['app'], out_dir: '' });
    const pyEmitted = compilePythonFamily(program, { features: ['app'], out_dir: '' });
    expect(pyEmitted.length).toBeGreaterThanOrEqual(12);
    const dir = mkdtempSync(join(tmpdir(), 'canon-self-rs-lib-'));
    try {
      const modLines: string[] = ['#![allow(unused)]'];
      for (const f of emitted) {
        const dest = join(dir, f.path);
        mkdirSync(join(dest, '..'), { recursive: true });
        writeFileSync(dest, f.content, 'utf8');
        if (f.path.endsWith('.canon.rs')) {
          const modName = f.path.replace(/\.canon\.rs$/, '');
          modLines.push(`#[path = "${f.path}"]`, `pub mod ${modName};`);
        }
      }
      writeFileSync(join(dir, 'lib.rs'), `${modLines.join('\n')}\n`, 'utf8');
      const outDir = join(dir, 'out');
      mkdirSync(outDir, { recursive: true });
      const res = spawnSync(
        'rustc',
        ['--edition', '2024', '--crate-type', 'lib', join(dir, 'lib.rs'), '--out-dir', outDir],
        { encoding: 'utf8' },
      );
      expect(res.status, res.stderr.slice(0, 2000)).toBe(0);
      expect(existsSync(join(outDir, 'liblib.rlib'))).toBe(true);

      const pyFiles: Record<string, string> = {};
      const pyMods: string[] = [];
      for (const f of pyEmitted) {
        pyFiles[f.path] = f.content;
        if (f.path.endsWith('.py')) pyMods.push(f.path.replace(/\.py$/, ''));
      }
      const pyDriver = [
        'import importlib, json',
        `mods = ${JSON.stringify(pyMods)}`,
        'for m in mods:',
        '    importlib.import_module(m)',
        'print(json.dumps({"imported": len(mods)}))',
      ].join('\n');
      const pyRes = runPyGeneratedModule(pyFiles, pyDriver, { timeoutMs: 30_000 });
      expect(pyRes.compileOk, pyRes.compileOutput).toBe(true);
      expect(pyRes.runStatus, pyRes.stderr).toBe(0);
      expect((pyRes.parsed as { imported: number }).imported).toBe(pyMods.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('exhaustive TS vs Python vs Rust differential parity across Canon own decision grids and rules', () => {
    const program = loadSelfProgram();
    const emitted = compileRustFamily(program, { features: ['app'], out_dir: '' });
    const dir = mkdtempSync(join(tmpdir(), 'canon-self-rs-diff-'));
    try {
      const modLines: string[] = ['#![allow(unused)]'];
      for (const f of emitted) {
        writeFileSync(join(dir, f.path), f.content, 'utf8');
        if (f.path.endsWith('.canon.rs')) {
          const modName = f.path.replace(/\.canon\.rs$/, '');
          modLines.push(`#[path = "${f.path}"]`, `pub mod ${modName};`);
        }
      }

      const mainRs = `${modLines.join('\n')}
fn main() {
    let mut lines: Vec<String> = Vec::new();
    // 1. canon_core::target_feature_allowed (3 x 7 = 21)
    let fams = [
        ("fam_ts", canon_core::TargetFamily::FamTs),
        ("fam_python", canon_core::TargetFamily::FamPython),
        ("fam_rust", canon_core::TargetFamily::FamRust),
    ];
    let feats = [
        ("feat_app", canon_core::TargetFeature::FeatApp),
        ("feat_zod", canon_core::TargetFeature::FeatZod),
        ("feat_pydantic", canon_core::TargetFeature::FeatPydantic),
        ("feat_store", canon_core::TargetFeature::FeatStore),
        ("feat_oracle", canon_core::TargetFeature::FeatOracle),
        ("feat_adapter", canon_core::TargetFeature::FeatAdapter),
        ("feat_serde", canon_core::TargetFeature::FeatSerde),
    ];
    for (fn_s, f) in fams {
        for (ft_s, ft) in feats {
            lines.push(format!("tfa|{fn_s}|{ft_s}|{}", canon_core::fn_target_feature_allowed(f, ft)));
        }
    }
    // 2. canon_core::plan_validation_outcome (16)
    for m in 0..16u8 {
        let (a, b, c, d) = (m & 1 != 0, m & 2 != 0, m & 4 != 0, m & 8 != 0);
        lines.push(format!("pvo|{a}|{b}|{c}|{d}|{}", canon_core::fn_plan_validation_outcome(a, b, c, d).as_wire_str()));
    }
    // 3. canon_core::clause_matches_target_policy (12)
    let quals = [
        ("unqualified", canon_core::ClauseTargetQualifier::Unqualified),
        ("for_typescript", canon_core::ClauseTargetQualifier::ForTypescript),
        ("for_python", canon_core::ClauseTargetQualifier::ForPython),
        ("for_rust", canon_core::ClauseTargetQualifier::ForRust),
    ];
    let acts = [
        ("typescript", canon_core::ActiveTarget::Typescript),
        ("python", canon_core::ActiveTarget::Python),
        ("rust", canon_core::ActiveTarget::Rust),
    ];
    for (qs, q) in quals {
        for (as_, a) in acts {
            lines.push(format!("cmt|{qs}|{as_}|{}", canon_core::fn_clause_matches_target_policy(q, a)));
        }
    }
    // 4. canon_registry quantifiers & list comprehensions
    let path_cases = vec![
        ("src/a.rs", vec!["src", "a.rs"], false),
        ("../escape.rs", vec!["..", "escape.rs"], false),
        ("src\\\\a.rs", vec!["src", "a.rs"], false),
        ("C:/a.rs", vec!["a.rs"], true),
    ];
    for (p, segs, drv) in path_cases {
        let s: Vec<String> = segs.into_iter().map(|x| x.to_string()).collect();
        lines.push(format!("epo|{p}|{}", canon_registry::fn_emitted_path_ok(p.to_string(), s, drv)));
    }
    for (id, ps) in [("u1", vec!["a.rs", "b.rs"]), ("u2", vec!["a.rs", "a.rs"]), ("u3", vec![])] {
        let v: Vec<String> = ps.into_iter().map(|x| x.to_string()).collect();
        lines.push(format!("epu|{id}|{}", canon_registry::fn_emitted_paths_unique(v)));
    }
    // 5. canon_cli rules (resolve_target_name, codegen_output_dir, check_exit_code, fmt_exit_code, diff_exit_code, feature_selection_valid, witness_cache_cli_mode)
    for m in 0..16u8 {
        let (a, b, c, d) = (m & 1 != 0, m & 2 != 0, m & 4 != 0, m & 8 != 0);
        let rs = match canon_cli::fn_resolve_target_name(a, b, c, d) {
            Ok(v) => format!("ok:{}", v.as_wire_str()),
            Err(e) => format!("err:{}", e.as_wire_str()),
        };
        lines.push(format!("rtn|{a}|{b}|{c}|{d}|{rs}"));
    }
    for (id, ex, cfg) in [
        ("c1", Some("out"), Some("gen")),
        ("c2", None, Some("gen")),
        ("c3", None, None),
    ] {
        lines.push(format!("cod|{id}|{}", canon_cli::fn_codegen_output_dir(ex.map(|s| s.to_string()), cfg.map(|s| s.to_string()))));
    }
    let outs = [
        ("clean", canon_cli::canon_core__CheckOutcome::Clean),
        ("warnings_only", canon_cli::canon_core__CheckOutcome::WarningsOnly),
        ("errors_present", canon_cli::canon_core__CheckOutcome::ErrorsPresent),
    ];
    for rv in [false, true] {
        for (os, o) in outs {
            for gf in [false, true] {
                lines.push(format!("cec|{rv}|{os}|{gf}|{}", canon_cli::fn_check_exit_code(rv, o, gf).as_wire_str()));
            }
        }
    }
    for m in 0..16u8 {
        let (a, b, c, d) = (m & 1 != 0, m & 2 != 0, m & 4 != 0, m & 8 != 0);
        lines.push(format!("fec|{m}|{}", canon_cli::fn_fmt_exit_code(a, b, c, d).as_wire_str()));
    }
    for m in 0..8u8 {
        let (a, b, c) = (m & 1 != 0, m & 2 != 0, m & 4 != 0);
        lines.push(format!("dec|{m}|{}", canon_cli::fn_diff_exit_code(a, b, c).as_wire_str()));
    }
    for a in [false, true] {
        for b in [false, true] {
            lines.push(format!("wcm|{a}|{b}|{}", canon_cli::fn_witness_cache_cli_mode(a, b).as_wire_str()));
        }
    }
    let cfams = [
        ("fam_ts", canon_cli::canon_core__TargetFamily::FamTs),
        ("fam_python", canon_cli::canon_core__TargetFamily::FamPython),
        ("fam_rust", canon_cli::canon_core__TargetFamily::FamRust),
    ];
    let cfeats = [
        ("feat_app", canon_cli::canon_core__TargetFeature::FeatApp),
        ("feat_zod", canon_cli::canon_core__TargetFeature::FeatZod),
        ("feat_pydantic", canon_cli::canon_core__TargetFeature::FeatPydantic),
        ("feat_store", canon_cli::canon_core__TargetFeature::FeatStore),
        ("feat_oracle", canon_cli::canon_core__TargetFeature::FeatOracle),
        ("feat_adapter", canon_cli::canon_core__TargetFeature::FeatAdapter),
        ("feat_serde", canon_cli::canon_core__TargetFeature::FeatSerde),
    ];
    for (fs, f) in cfams {
        for (fts, ft) in cfeats {
            lines.push(format!("fsv|{fs}|{fts}|{}", canon_cli::fn_feature_selection_valid(f, ft)));
        }
    }
    // 6. canon_targets pub rules (effective_fc_seed, json_schema_residual_action, resolve_json_schema_recursion)
    for (id, a, b, c) in [
        ("s1", Some(10i64), Some(20i64), Some(30i64)),
        ("s2", None, Some(20i64), Some(30i64)),
        ("s3", None, None, Some(30i64)),
        ("s4", None, None, None),
    ] {
        lines.push(format!("efs|{id}|{}", canon_targets::fn_effective_fc_seed(a, b, c)));
    }
    for (ms, m) in [
        ("js_mode_best_effort", canon_targets::JsonSchemaStrictMode::JsModeBestEffort),
        ("js_mode_strict", canon_targets::JsonSchemaStrictMode::JsModeStrict),
    ] {
        for hr in [false, true] {
            lines.push(format!("jsra|{ms}|{hr}|{}", canon_targets::fn_json_schema_residual_action(m, hr).as_wire_str()));
        }
    }
    for ec in [false, true] {
        for d in [0i64, 4i64, 8i64, 9i64] {
            lines.push(format!("rjsr|{ec}|{d}|{}", canon_targets::fn_resolve_json_schema_recursion(ec, d).as_wire_str()));
        }
    }
    // 7. canon_rust grids (incl. record return plan_rs_feature_emission)
    for m in 0..32u8 {
        let (a, b, c, d, e) = (m & 1 != 0, m & 2 != 0, m & 4 != 0, m & 8 != 0, m & 16 != 0);
        let p = canon_rust::fn_plan_rs_feature_emission(a, b, c, d, e);
        lines.push(format!(
            "pfe|{m}|{}|{}|{}|{}|{}|{}",
            p.emit_app, p.emit_serde, p.emit_store, p.emit_oracle, p.emit_adapter, p.requires_serde_crate
        ));
    }
    let ics = [
        ("rs_ident_normal", canon_rust::RsIdentClass::RsIdentNormal),
        ("rs_ident_edition2024_kw", canon_rust::RsIdentClass::RsIdentEdition2024Kw),
        ("rs_ident_unrawable_kw", canon_rust::RsIdentClass::RsIdentUnrawableKw),
    ];
    let irs = [
        ("rs_role_value_or_field", canon_rust::RsIdentRole::RsRoleValueOrField),
        ("rs_role_type_or_variant", canon_rust::RsIdentRole::RsRoleTypeOrVariant),
        ("rs_role_module_name", canon_rust::RsIdentRole::RsRoleModuleName),
    ];
    for (cs, c) in ics {
        for (rs, r) in irs {
            for col in [false, true] {
                lines.push(format!("iep|{cs}|{rs}|{col}|{}", canon_rust::fn_rs_ident_escape_policy(c, r, col).as_wire_str()));
            }
        }
    }
    for m in 0..8u8 {
        let (a, b, c) = (m & 1 != 0, m & 2 != 0, m & 4 != 0);
        lines.push(format!("irp|{a}|{b}|{c}|{}", canon_rust::fn_rs_int_repr_policy(a, b, c).as_wire_str()));
    }
    for a in [false, true] {
        for b in [false, true] {
            lines.push(format!("stam|{a}|{b}|{}", canon_rust::fn_rs_store_trait_access_mode(a, b).as_wire_str()));
        }
    }
    for m in 0..32u8 {
        let (a, b, c, d, e) = (m & 1 != 0, m & 2 != 0, m & 4 != 0, m & 8 != 0, m & 16 != 0);
        lines.push(format!("asv|{m}|{}", canon_rust::fn_rs_adapter_step_verdict(a, b, c, d, e).as_wire_str()));
    }
    for l in lines { println!("{l}"); }
}
`;
      writeFileSync(join(dir, 'main.rs'), mainRs, 'utf8');
      const binPath = join(dir, 'self_diff');
      const comp = spawnSync('rustc', ['--edition', '2024', join(dir, 'main.rs'), '-o', binPath], { encoding: 'utf8' });
      expect(comp.status, comp.stderr.slice(0, 2000)).toBe(0);
      const run = spawnSync(binPath, [], { encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      const actual = run.stdout.trim().split('\n');

      // Build exact expected output from Canon's own live generated TypeScript `*.rules.canon.ts`
      const expected: string[] = [];
      for (const f of ['fam_ts', 'fam_python', 'fam_rust'] as const) {
        for (const ft of ['feat_app', 'feat_zod', 'feat_pydantic', 'feat_store', 'feat_oracle', 'feat_adapter', 'feat_serde'] as const) {
          expected.push(`tfa|${f}|${ft}|${targetFeatureAllowed(f, ft)}`);
        }
      }
      for (let m = 0; m < 16; m++) {
        const [a, b, c, d] = [(m & 1) !== 0, (m & 2) !== 0, (m & 4) !== 0, (m & 8) !== 0];
        expected.push(`pvo|${a}|${b}|${c}|${d}|${planValidationOutcome(a, b, c, d)}`);
      }
      for (const q of ['unqualified', 'for_typescript', 'for_python', 'for_rust'] as const) {
        for (const a of ['typescript', 'python', 'rust'] as const) {
          expected.push(`cmt|${q}|${a}|${clauseMatchesTargetPolicy(q, a)}`);
        }
      }
      for (const [p, segs, drv] of [
        ['src/a.rs', ['src', 'a.rs'], false],
        ['../escape.rs', ['..', 'escape.rs'], false],
        ['src\\a.rs', ['src', 'a.rs'], false],
        ['C:/a.rs', ['a.rs'], true],
      ] as const) {
        expected.push(`epo|${p}|${emittedPathOk(p, [...segs], drv)}`);
      }
      for (const [id, ps] of [
        ['u1', ['a.rs', 'b.rs']],
        ['u2', ['a.rs', 'a.rs']],
        ['u3', []],
      ] as const) {
        expected.push(`epu|${id}|${emittedPathsUnique([...ps])}`);
      }
      for (let m = 0; m < 16; m++) {
        const [a, b, c, d] = [(m & 1) !== 0, (m & 2) !== 0, (m & 4) !== 0, (m & 8) !== 0];
        const r = resolveTargetName(a, b, c, d);
        expected.push(`rtn|${a}|${b}|${c}|${d}|${r.ok ? `ok:${r.value}` : `err:${r.value}`}`);
      }
      for (const [id, ex, cfg] of [
        ['c1', 'out', 'gen'],
        ['c2', null, 'gen'],
        ['c3', null, null],
      ] as const) {
        expected.push(`cod|${id}|${codegenOutputDir(ex, cfg)}`);
      }
      for (const rv of [false, true]) {
        for (const o of ['clean', 'warnings_only', 'errors_present'] as const) {
          for (const gf of [false, true]) {
            expected.push(`cec|${rv}|${o}|${gf}|${checkExitCode(rv, o, gf)}`);
          }
        }
      }
      for (let m = 0; m < 16; m++) {
        const [a, b, c, d] = [(m & 1) !== 0, (m & 2) !== 0, (m & 4) !== 0, (m & 8) !== 0];
        expected.push(`fec|${m}|${fmtExitCode(a, b, c, d)}`);
      }
      for (let m = 0; m < 8; m++) {
        const [a, b, c] = [(m & 1) !== 0, (m & 2) !== 0, (m & 4) !== 0];
        expected.push(`dec|${m}|${diffExitCode(a, b, c)}`);
      }
      for (const a of [false, true]) {
        for (const b of [false, true]) {
          expected.push(`wcm|${a}|${b}|${witnessCacheCliMode(a, b)}`);
        }
      }
      for (const f of ['fam_ts', 'fam_python', 'fam_rust'] as const) {
        for (const ft of ['feat_app', 'feat_zod', 'feat_pydantic', 'feat_store', 'feat_oracle', 'feat_adapter', 'feat_serde'] as const) {
          expected.push(`fsv|${f}|${ft}|${featureSelectionValid(f, ft)}`);
        }
      }
      for (const [id, a, b, c] of [
        ['s1', 10, 20, 30],
        ['s2', null, 20, 30],
        ['s3', null, null, 30],
        ['s4', null, null, null],
      ] as const) {
        expected.push(`efs|${id}|${effectiveFcSeed(a, b, c)}`);
      }
      for (const m of ['js_mode_best_effort', 'js_mode_strict'] as const) {
        for (const hr of [false, true]) {
          expected.push(`jsra|${m}|${hr}|${jsonSchemaResidualAction(m, hr)}`);
        }
      }
      for (const ec of [false, true]) {
        for (const d of [0, 4, 8, 9]) {
          expected.push(`rjsr|${ec}|${d}|${resolveJsonSchemaRecursion(ec, d)}`);
        }
      }
      for (let m = 0; m < 32; m++) {
        const [a, b, c, d, e] = [(m & 1) !== 0, (m & 2) !== 0, (m & 4) !== 0, (m & 8) !== 0, (m & 16) !== 0];
        const p = planRsFeatureEmission(a, b, c, d, e);
        expected.push(`pfe|${m}|${p.emit_app}|${p.emit_serde}|${p.emit_store}|${p.emit_oracle}|${p.emit_adapter}|${p.requires_serde_crate}`);
      }
      for (const c of ['rs_ident_normal', 'rs_ident_edition2024_kw', 'rs_ident_unrawable_kw'] as const) {
        for (const r of ['rs_role_value_or_field', 'rs_role_type_or_variant', 'rs_role_module_name'] as const) {
          for (const col of [false, true]) {
            expected.push(`iep|${c}|${r}|${col}|${rsIdentEscapePolicy(c, r, col)}`);
          }
        }
      }
      for (let m = 0; m < 8; m++) {
        const [a, b, c] = [(m & 1) !== 0, (m & 2) !== 0, (m & 4) !== 0];
        expected.push(`irp|${a}|${b}|${c}|${rsIntReprPolicy(a, b, c)}`);
      }
      for (const a of [false, true]) {
        for (const b of [false, true]) {
          expected.push(`stam|${a}|${b}|${rsStoreTraitAccessMode(a, b)}`);
        }
      }
      for (let m = 0; m < 32; m++) {
        const [a, b, c, d, e] = [(m & 1) !== 0, (m & 2) !== 0, (m & 4) !== 0, (m & 8) !== 0, (m & 16) !== 0];
        expected.push(`asv|${m}|${rsAdapterStepVerdict(a, b, c, d, e)}`);
      }

      expect(actual.length).toBe(expected.length);
      expect(actual).toEqual(expected);
      expect(expected.length).toBeGreaterThan(230);

      // Build and run the exact same exhaustive input matrix against generated Python 3.12+ modules
      const pyEmitted = compilePythonFamily(program, { features: ['app'], out_dir: '' });
      const pyFiles: Record<string, string> = {};
      for (const f of pyEmitted) pyFiles[f.path] = f.content;
      const pyModFor = (area: string): string => {
        const hit = pyEmitted.find(f => f.path.endsWith('.py') && f.path.startsWith(`${area}_`));
        if (!hit) throw new Error(`Missing emitted Python module for area ${area}`);
        return hit.path.replace(/\.py$/, '');
      };
      const pyDriver = [
        `import ${pyModFor('canon_core')} as canon_core`,
        `import ${pyModFor('canon_registry')} as canon_registry`,
        `import ${pyModFor('canon_cli')} as canon_cli`,
        `import ${pyModFor('canon_targets')} as canon_targets`,
        `import ${pyModFor('canon_rust')} as canon_rust`,
        'def b(v): return "true" if v else "false"',
        'lines = []',
        'fams = ["fam_ts", "fam_python", "fam_rust"]',
        'feats = ["feat_app", "feat_zod", "feat_pydantic", "feat_store", "feat_oracle", "feat_adapter", "feat_serde"]',
        'for f in fams:',
        '    for ft in feats:',
        '        lines.append(f"tfa|{f}|{ft}|{b(canon_core.target_feature_allowed(f, ft))}")',
        'for m in range(16):',
        '    a, bb, c, d = (m & 1 != 0, m & 2 != 0, m & 4 != 0, m & 8 != 0)',
        '    lines.append(f"pvo|{b(a)}|{b(bb)}|{b(c)}|{b(d)}|{canon_core.plan_validation_outcome(a, bb, c, d)}")',
        'for q in ["unqualified", "for_typescript", "for_python", "for_rust"]:',
        '    for a in ["typescript", "python", "rust"]:',
        '        lines.append(f"cmt|{q}|{a}|{b(canon_core.clause_matches_target_policy(q, a))}")',
        'for p, segs, drv in [("src/a.rs", ["src", "a.rs"], False), ("../escape.rs", ["..", "escape.rs"], False), ("src\\\\a.rs", ["src", "a.rs"], False), ("C:/a.rs", ["a.rs"], True)]:',
        '    lines.append(f"epo|{p}|{b(canon_registry.emitted_path_ok(p, segs, drv))}")',
        'for mid, ps in [("u1", ["a.rs", "b.rs"]), ("u2", ["a.rs", "a.rs"]), ("u3", [])]:',
        '    lines.append(f"epu|{mid}|{b(canon_registry.emitted_paths_unique(ps))}")',
        'for m in range(16):',
        '    a, bb, c, d = (m & 1 != 0, m & 2 != 0, m & 4 != 0, m & 8 != 0)',
        '    r = canon_cli.resolve_target_name(a, bb, c, d)',
        '    lines.append(f"rtn|{b(a)}|{b(bb)}|{b(c)}|{b(d)}|ok:{r.value}" if r.ok else f"rtn|{b(a)}|{b(bb)}|{b(c)}|{b(d)}|err:{r.value}")',
        'for cid, ex, cfg in [("c1", "out", "gen"), ("c2", None, "gen"), ("c3", None, None)]:',
        '    lines.append(f"cod|{cid}|{canon_cli.codegen_output_dir(ex, cfg)}")',
        'for rv in [False, True]:',
        '    for o in ["clean", "warnings_only", "errors_present"]:',
        '        for gf in [False, True]:',
        '            lines.append(f"cec|{b(rv)}|{o}|{b(gf)}|{canon_cli.check_exit_code(rv, o, gf)}")',
        'for m in range(16):',
        '    a, bb, c, d = (m & 1 != 0, m & 2 != 0, m & 4 != 0, m & 8 != 0)',
        '    lines.append(f"fec|{m}|{canon_cli.fmt_exit_code(a, bb, c, d)}")',
        'for m in range(8):',
        '    a, bb, c = (m & 1 != 0, m & 2 != 0, m & 4 != 0)',
        '    lines.append(f"dec|{m}|{canon_cli.diff_exit_code(a, bb, c)}")',
        'for a in [False, True]:',
        '    for bb in [False, True]:',
        '        lines.append(f"wcm|{b(a)}|{b(bb)}|{canon_cli.witness_cache_cli_mode(a, bb)}")',
        'for f in fams:',
        '    for ft in feats:',
        '        lines.append(f"fsv|{f}|{ft}|{b(canon_cli.feature_selection_valid(f, ft))}")',
        'for sid, a, bb, c in [("s1", 10, 20, 30), ("s2", None, 20, 30), ("s3", None, None, 30), ("s4", None, None, None)]:',
        '    lines.append(f"efs|{sid}|{canon_targets.effective_fc_seed(a, bb, c)}")',
        'for ms in ["js_mode_best_effort", "js_mode_strict"]:',
        '    for hr in [False, True]:',
        '        lines.append(f"jsra|{ms}|{b(hr)}|{canon_targets.json_schema_residual_action(ms, hr)}")',
        'for ec in [False, True]:',
        '    for d in [0, 4, 8, 9]:',
        '        lines.append(f"rjsr|{b(ec)}|{d}|{canon_targets.resolve_json_schema_recursion(ec, d)}")',
        'for m in range(32):',
        '    a, bb, c, d, e = (m & 1 != 0, m & 2 != 0, m & 4 != 0, m & 8 != 0, m & 16 != 0)',
        '    p = canon_rust.plan_rs_feature_emission(a, bb, c, d, e)',
        '    lines.append(f"pfe|{m}|{b(p.emit_app)}|{b(p.emit_serde)}|{b(p.emit_store)}|{b(p.emit_oracle)}|{b(p.emit_adapter)}|{b(p.requires_serde_crate)}")',
        'for cs in ["rs_ident_normal", "rs_ident_edition2024_kw", "rs_ident_unrawable_kw"]:',
        '    for rs in ["rs_role_value_or_field", "rs_role_type_or_variant", "rs_role_module_name"]:',
        '        for col in [False, True]:',
        '            lines.append(f"iep|{cs}|{rs}|{b(col)}|{canon_rust.rs_ident_escape_policy(cs, rs, col)}")',
        'for m in range(8):',
        '    a, bb, c = (m & 1 != 0, m & 2 != 0, m & 4 != 0)',
        '    lines.append(f"irp|{b(a)}|{b(bb)}|{b(c)}|{canon_rust.rs_int_repr_policy(a, bb, c)}")',
        'for a in [False, True]:',
        '    for bb in [False, True]:',
        '        lines.append(f"stam|{b(a)}|{b(bb)}|{canon_rust.rs_store_trait_access_mode(a, bb)}")',
        'for m in range(32):',
        '    a, bb, c, d, e = (m & 1 != 0, m & 2 != 0, m & 4 != 0, m & 8 != 0, m & 16 != 0)',
        '    lines.append(f"asv|{m}|{canon_rust.rs_adapter_step_verdict(a, bb, c, d, e)}")',
        'import json; print(json.dumps({"lines": lines}))',
      ].join('\n');
      const pyRun = runPyGeneratedModule(pyFiles, pyDriver, { timeoutMs: 30_000 });
      expect(pyRun.compileOk, pyRun.compileOutput).toBe(true);
      expect(pyRun.runStatus, pyRun.stderr).toBe(0);
      const pyActual = (pyRun.parsed as { lines: string[] }).lines;
      expect(pyActual.length).toBe(expected.length);
      expect(pyActual).toEqual(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
