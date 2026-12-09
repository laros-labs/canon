import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatCliDiagnosticsHuman, shouldColorCliStderr } from '../../src/cli/args.ts';
import { readChangedTargetFiles, readGitCanonSpecs } from '../../src/cli/workspace.ts';
import {
  diffPrograms,
  evaluatePreToolHook,
  isCanonTargetPlugin,
  makeDiagnostic,
  makeSpan,
} from '../../src/core/index.ts';
import { tsTargetPlugin } from '../../src/targets/ts/index.ts';
import {
  ROOT,
  checkSpecSources,
  createMemoProbe,
  initGitRepo,
  runAsyncProbe,
  runCanonCli,
  runGitSync,
  withTempWorkspace,
} from './probe-helpers.ts';

function evalCliDiffCase(c: string): boolean {
  switch (c) {
    case 'ownership_and_use_diff': {
      const progFor = (meta: string) =>
        checkSpecSources([
          { path: 'shared.canon', content: 'canon 0.8\narea shared\nenum Kind = first | second\nenum Other = x | y\n' },
          { path: 'app.canon', content: `canon 0.8\narea app\n${meta}\n` },
        ]).program;
      const base = progFor('  owns code "src/app/"\nuse shared::Kind\nuse shared::Other');
      const reordered = progFor('  -- Ownership\n  owns code "src/app/"\nuse shared::{ Other, Kind }');
      if (diffPrograms(base, reordered).changed_symbols.length !== 0) return false;
      for (const h of [
        progFor('  owns code "src/new/"\nuse shared::Kind\nuse shared::Other'),
        progFor('  owns code "src/app/"\nuse shared::Other'),
      ]) {
        const syms = diffPrograms(base, h).changed_symbols;
        if (syms.length !== 1 || syms[0]!.kind !== 'area_header' || syms[0]!.change !== 'modified') return false;
      }
      return true;
    }

    case 'large_grid_diff_8192_cells': {
      const names = Array.from({ length: 13 }, (_, i) => `input_${i}`);
      const progFor = (out: boolean) =>
        checkSpecSources([
          {
            path: 'sample.canon',
            content: `canon 0.8\narea sample\ngrid decide(${names.map((n) => `${n}: Bool`).join(', ')}) -> Bool because "One." {\n  | ${names.join(' | ')} | => result |\n  | ${names.map(() => '_').join(' | ')} | => ${out} |\n}\n`,
          },
        ]).program;
      const flips = diffPrograms(progFor(false), progFor(true)).changed_symbols[0]?.grid_flips;
      return (
        flips !== undefined &&
        flips.length === 8192 &&
        flips[0]!.old_outcome === 'false' &&
        flips[0]!.new_outcome === 'true' &&
        flips[0]!.inputs.every((v) => v === 'false')
      );
    }

    case 'symbols_flips_decisions_and_w307': {
      const baseSrc = `canon 0.8\narea route\nenum Mode = direct | proxied | blocked\ngrid decide(m: Mode, trusted: Bool) -> Bool because "Base." ["d_base"] {\n  | m      | trusted | => out   |\n  | direct | _       | => true  |\n  | _      | true    | => true  |\n  | _      | false   | => false |\n}\nrule legacy() -> Int because "Removed." = 1\n`;
      const headSrc = `canon 0.8\narea route\nenum Mode = direct | proxied | blocked | audited\ngrid decide(m: Mode, trusted: Bool) -> Bool because "Tightened." ["d_base", "ADR-42"] {\n  | m      | trusted | => out   |\n  | direct | _       | => true  |\n  | _      | true    | => false |\n  | _      | false   | => false |\n}\nrule added_fn() -> Int because "Added." ["ADR-43"] = 2\n`;
      const report = diffPrograms(
        checkSpecSources([{ path: 'specs/route.canon', content: baseSrc }]).program,
        checkSpecSources([{ path: 'specs/route.canon', content: headSrc }]).program,
        'origin/main',
      );
      const gd = report.changed_symbols.find((s) => s.name === 'decide');
      const add = report.changed_symbols.find((s) => s.name === 'added_fn');
      const rem = report.changed_symbols.find((s) => s.name === 'legacy');
      return (
        report.base_ref === 'origin/main' &&
        gd?.change === 'modified' &&
        gd.old_decisions.join(',') === 'd_base' &&
        gd.new_decisions.join(',') === 'd_base,ADR-42' &&
        (gd.grid_flips?.some((f) => f.inputs.join(',') === 'proxied,true' && f.old_outcome === 'true' && f.new_outcome === 'false') ?? false) &&
        add?.change === 'added' &&
        add.new_decisions.join(',') === 'ADR-43' &&
        rem?.change === 'removed' &&
        report.wildcard_absorptions.length === 1 &&
        report.wildcard_absorptions[0]!.new_variants.join(',') === 'audited' &&
        report.diagnostics.some((d) => d.code === 'W307' && d.severity === 'warning')
      );
    }

    case 'ambiguous_outcome_multicol_w307': {
      const baseSrc = `canon 0.8\narea dec\nenum A = a1 | a2\nenum B = b1 | b2\nenum Out1 = shared | only1\nenum Out2 = shared | only2\ngrid g(flag: Bool, b: B) -> Out1 because "Test." ["d1"] {\n  | flag  | b  | => out    |\n  | true  | b1 | => shared |\n  | true  | b2 | => only1  |\n  | false | _  | => shared |\n}\n`;
      const headSrc = `canon 0.8\narea dec\nenum A = a1 | a2\nenum B = b1 | b2 | b3\nenum Out1 = shared | only1\nenum Out2 = shared | only2\ngrid g(flag: Bool, b: B) -> Out1 because "Test." ["d1"] {\n  | flag  | b  | => out    |\n  | true  | b1 | => only1  |\n  | true  | _  | => only1  |\n  | false | _  | => shared |\n}\n`;
      const report = diffPrograms(
        checkSpecSources([{ path: 'specs/dec.canon', content: baseSrc }]).program,
        checkSpecSources([{ path: 'specs/dec.canon', content: headSrc }]).program,
        'origin/main',
      );
      const flips = report.changed_symbols.find((s) => s.name === 'g')?.grid_flips ?? [];
      return (
        flips.length === 1 &&
        flips[0]!.inputs.join(',') === 'true,b1' &&
        flips[0]!.old_outcome === 'shared' &&
        flips[0]!.new_outcome === 'only1' &&
        report.wildcard_absorptions.length === 1 &&
        report.wildcard_absorptions[0]!.new_variants.join(',') === 'b3'
      );
    }

    case 'cross_area_w307_and_subdir_diff': {
      const baseCore = 'canon 0.8\narea core\nenum Kind = k1 | k2\n';
      const headCore = 'canon 0.8\narea core\nenum Kind = k1 | k2 | k3\n';
      const appSpec = `canon 0.8\narea app\nuse core::Kind\ngrid g(k: Kind) -> Int because "Grid." {\n  | k  | => out |\n  | k1 | => 1   |\n  | _  | => 0   |\n}\nrule r_match(k: Kind) -> Int because "Match." = match k {\n  | k1 => 1\n  | _ => 0\n}\nrule r_cases(k: Kind) -> Int because "Otherwise." {\n  when k == k1 => 1\n  when k == k2 => 2\n  otherwise => 0\n}\n`;
      const diffRes = diffPrograms(
        checkSpecSources([{ path: 'core.canon', content: baseCore }, { path: 'app.canon', content: appSpec }]).program,
        checkSpecSources([{ path: 'core.canon', content: headCore }, { path: 'app.canon', content: appSpec }]).program,
        'origin/main',
      );
      if (diffRes.wildcard_absorptions.length < 3 || diffRes.diagnostics.filter((d) => d.code === 'W307').length < 3) return false;
      return withTempWorkspace(
        'subdir-diff',
        {
          'pkg/canon.toml': '[project]\nspecs_dir = "."\n',
          'pkg/a.canon': 'canon 0.8\narea a\nrule keep() -> Int because "Stay." = 1\n',
        },
        (repo) => {
          initGitRepo(repo);
          writeFileSync(join(repo, 'pkg/a.canon'), 'canon 0.8\narea a\nrule keep() -> Int because "Stay." = 1\nrule add_one() -> Int because "Added." = 2\n', 'utf8');
          const subDiff = runCanonCli(['diff', 'main', '--json'], { cwd: join(repo, 'pkg') });
          if (subDiff.status !== 0) return false;
          const j = JSON.parse(subDiff.stdout) as { changed_symbols: { name: string; change: string }[] };
          return j.changed_symbols.length === 1 && j.changed_symbols[0]!.name === 'add_one' && j.changed_symbols[0]!.change === 'added';
        },
      );
    }

    case 'cli_medium_fmt_no_toml_diff_and_hook': {
      return withTempWorkspace(
        'cli-med',
        {
          'pkg/canon.toml': '[project]\nspecs_dir = "specs"\n',
          'pkg/specs/wrong_file.canon': 'canon 0.8\narea real_area\nrule BadName(x: Int)->Int because "Case."=x\n',
          'no-toml/specs/a.canon': 'canon 0.8\narea a\n  owns code "src/a/"\n',
          'no-toml/specs/b.canon': 'canon 0.8\narea b\n  owns code "src/b/"\n',
          'no-toml/src/a/index.ts': "import { x } from '../b/index';\nexport { x };\n",
          'no-toml/src/b/index.ts': 'export const x = 1;\n',
          'canon.toml': '[project]\nspecs_dir = "specs"\n[governance]\nenabled = true\nrequire_decisions = true\n',
          'specs/auth.canon': 'canon 0.8\narea auth\nrule stay() -> Int because "Stay." ["D1"] = 1\nrule to_remove() -> Int because "Legacy." ["D1"] = 2\n',
          'broken/canon.toml': 'not valid toml ===\n',
        },
        (dir) => {
          initGitRepo(dir);
          const fmtRes = runCanonCli(['fmt', '--config', 'pkg/canon.toml'], { cwd: dir });
          const noTomlChk = runCanonCli(['check', 'specs/a.canon', 'specs/b.canon'], { cwd: join(dir, 'no-toml') });
          writeFileSync(join(dir, 'specs/auth.canon'), 'canon 0.8\narea auth\nrule stay() -> Int because "Stay." ["D1"] = missing_var\n', 'utf8');
          const nonStrict = runCanonCli(['diff', 'main', '--json'], { cwd: dir });
          writeFileSync(join(dir, 'specs/auth.canon'), 'canon 0.8\narea auth\nrule stay() -> Int because "Stay." ["D1"] = 1\n', 'utf8');
          const strictRem = runCanonCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
          const remDiags = (JSON.parse(strictRem.stdout || '{}') as { diagnostics?: { code: string; file: string; message: string }[] }).diagnostics ?? [];
          const remE701 = remDiags.find((d) => d.code === 'E701' && d.message.includes('to_remove'));
          const hookRead = runCanonCli(['hook', 'pre-tool', '--config', 'broken/canon.toml'], {
            cwd: dir,
            stdin: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'broken/canon.toml' } }),
          });
          const hookEdit = runCanonCli(['hook', 'pre-tool', '--config', 'broken/canon.toml'], {
            cwd: dir,
            stdin: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(dir, 'broken/canon.toml') } }),
          });
          const hookBad = runCanonCli(['hook', 'pre-tool', '--config', 'nonexistent/canon.toml'], {
            cwd: dir,
            stdin: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'a.ts' } }),
          });
          return (
            fmtRes.status === 0 &&
            fmtRes.stdout.includes('formatted') &&
            noTomlChk.status === 1 &&
            noTomlChk.stderr.includes('E504') &&
            nonStrict.status === 0 &&
            ((JSON.parse(nonStrict.stdout) as { diagnostics: unknown[] }).diagnostics.length > 0) &&
            strictRem.status === 1 &&
            remE701?.file === 'specs/auth.canon' &&
            hookRead.status === 0 &&
            hookEdit.status === 2 &&
            hookBad.status === 2
          );
        },
        true,
      );
    }

    default:
      throw new Error(`Unknown CliDiffCase "${c}"`);
  }
}

function evalCliGovCase(c: string): boolean {
  switch (c) {
    case 'git_diff_strict_and_gov_pipe': {
      return withTempWorkspace(
        'gov-git',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ntarget = "ts"\n[governance]\nenabled = true\nrequire_decisions = true\n',
          'specs/auth.canon': 'canon 0.8\narea auth\nenum Role = guest | admin\nrule can_edit(r: Role) -> Bool because "Admins." ["ADR-1"] = r == admin\n',
          'src/app.ts': 'export const baseVal = 1;\n',
        },
        (dir) => {
          initGitRepo(dir);
          writeFileSync(
            join(dir, 'specs/auth.canon'),
            'canon 0.8\narea auth\nenum Role = guest | admin\nrule can_edit(r: Role) -> Bool because "Admins." ["ADR-1"] = r == admin\nrule can_delete(r: Role) -> Bool because "Missing." = r == admin\n',
            'utf8',
          );
          writeFileSync(join(dir, 'src/app.ts'), 'export const baseVal = 1;\nexport interface NewSession { id: string; }\n', 'utf8');
          const chk = runCanonCli(['check'], { cwd: dir });
          const diffJson = runCanonCli(['diff', 'main', '--json'], { cwd: dir });
          const parsedDiff = JSON.parse(diffJson.stdout || '{}') as {
            base_ref?: string;
            changed_symbols?: { name: string; change: string }[];
            code_surface?: { newTypes: string[] };
          };
          const strictMissing = runCanonCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
          const missingDiags = (JSON.parse(strictMissing.stdout || '{}') as { diagnostics?: { code: string }[] }).diagnostics ?? [];

          mkdirSync(join(dir, 'scripts'), { recursive: true });
          writeFileSync(
            join(dir, 'scripts/gov.mjs'),
            `import { readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const bad = input.cited_decisions.some((x) => x.decisions.includes('d_bad'));
console.log(JSON.stringify({ ok: !bad, diagnostics: bad ? [
  { symbol: 'auth::can_edit', status: 'superseded', message: 'Old', superseded_by: 'ADR-99' },
  { symbol: 'auth::can_delete', status: 'rejected', message: 'Rejected d_bad' }
] : [] }));
`,
            'utf8',
          );
          writeFileSync(join(dir, 'canon.toml'), '[project]\nspecs_dir = "specs"\ntarget = "ts"\n[governance]\nenabled = true\nrequire_decisions = true\nverify_cmd = "node scripts/gov.mjs"\n', 'utf8');
          writeFileSync(
            join(dir, 'specs/auth.canon'),
            'canon 0.8\narea auth\nenum Role = guest | admin\nrule can_edit(r: Role) -> Bool because "Admins." ["ADR-1"] = r == admin\nrule can_delete(r: Role) -> Bool because "Audited." ["d_bad"] = r == admin\n',
            'utf8',
          );
          const strictGov = runCanonCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
          const govDiags = (JSON.parse(strictGov.stdout || '{}') as { diagnostics?: { code: string }[] }).diagnostics ?? [];
          return (
            chk.status === 0 &&
            diffJson.status === 0 &&
            parsedDiff.base_ref === 'main' &&
            (parsedDiff.changed_symbols?.some((s) => s.name === 'can_delete' && s.change === 'added') ?? false) &&
            parsedDiff.code_surface?.newTypes.join(',') === 'src/app.ts::NewSession' &&
            strictMissing.status === 1 &&
            missingDiags.some((d) => d.code === 'E701') &&
            strictGov.status === 1 &&
            govDiags.some((d) => d.code === 'W702') &&
            govDiags.some((d) => d.code === 'E701')
          );
        },
        true,
      );
    }

    case 'gov_disabled_codegen_defaults_and_e701_span': {
      return withTempWorkspace(
        'gov-off',
        {
          'examples/sample.canon': 'canon 0.8\narea sample\n',
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = "out-gen"\ntarget = "typescript"\n[governance]\nenabled = false\nrequire_decisions = true\nverify_cmd = "exit 1"\n',
        },
        (dir) => {
          initGitRepo(dir);
          mkdirSync(join(dir, 'specs'), { recursive: true });
          writeFileSync(join(dir, 'specs/rules.canon'), 'canon 0.8\narea rules\nrule always_ok(x: Bool) -> Bool because "No id." = x\n', 'utf8');
          const chk = runCanonCli(['check'], { cwd: dir });
          const diffDis = runCanonCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
          const disJson = JSON.parse(diffDis.stdout || '{}') as { changed_symbols?: { area: string }[] };
          const cg = runCanonCli(['codegen'], { cwd: dir });
          writeFileSync(join(dir, 'canon.toml'), '[project]\nspecs_dir = "specs"\ngen_dir = "out-gen"\ntarget = "typescript"\n[governance]\nenabled = true\nrequire_decisions = true\n', 'utf8');
          const strictOn = runCanonCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
          const onDiags = (JSON.parse(strictOn.stdout || '{}') as { diagnostics?: { code: string; span: { start: { line: number } } }[] }).diagnostics ?? [];
          return (
            chk.status === 0 &&
            diffDis.status === 0 &&
            !(disJson.changed_symbols?.some((s) => s.area === 'sample') ?? true) &&
            cg.status === 0 &&
            existsSync(join(dir, 'out-gen/rules.oracle.gen.ts')) &&
            strictOn.status === 1 &&
            onDiags.find((d) => d.code === 'E701')?.span.start.line === 3
          );
        },
        true,
      );
    }

    case 'gov_hardening_null_and_nonzero_exit': {
      return withTempWorkspace(
        'gov-hard',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\n[governance]\nenabled = true\nverify_cmd = "node gov.mjs"\n',
          'specs/a.canon': 'canon 0.8\narea a\nrule r() -> Int because "Ok." ["D1"] = 1\n',
        },
        (dir) => {
          for (const body of [
            'console.log("null");',
            'console.log(JSON.stringify({ ok: true, diagnostics: [null] }));',
            'console.log(JSON.stringify({ diagnostics: [{ symbol: "a::r", status: "superseded", message: "Warn" }] })); process.exit(1);',
          ]) {
            writeFileSync(join(dir, 'gov.mjs'), body, 'utf8');
            if (runCanonCli(['check'], { cwd: dir }).status !== 1) return false;
          }
          return true;
        },
      );
    }

    case 'hook_targets_push_hooks_path_and_plugin_guard': {
      const ok1 = evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'canon check specs/a.canon > /tmp/out.txt' } })).allow;
      const ok2 = evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cp specs/a.canon /tmp/backup.txt' } })).allow;
      const b1 = !evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cp /tmp/x specs/a.canon' } })).allow;
      const b2 = !evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: `node -e "fs.writeFileSync('specs/a.canon', '')"` } })).allow;
      const c1 = evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --no-verify origin main' } }), { specUnlocked: true }).code;
      const c2 = evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git -c core.hooksPath=/tmp/h commit -m x' } }), { specUnlocked: true }).code;
      return (
        ok1 &&
        ok2 &&
        b1 &&
        b2 &&
        c1 === 'NO_VERIFY_BLOCKED' &&
        c2 === 'NO_VERIFY_BLOCKED' &&
        !isCanonTargetPlugin({ id: 'bad', emitter: {} }) &&
        isCanonTargetPlugin(tsTargetPlugin)
      );
    }

    default:
      throw new Error(`Unknown CliGovCase "${c}"`);
  }
}

function evalCliAuditCase(c: string): boolean {
  switch (c) {
    case 'batch_git_1mb_diff_and_bad_ref': {
      const rules = Array.from({ length: 500 }, (_, i) => `rule r_${i}(x: Int) -> Int because "Rule ${i}." = x + ${i % 100}`).join('\n');
      const comments = Array.from({ length: 20000 }, (_, i) => `-- padding comment line ${i.toString().padStart(5, '0')} for >1.1MB git batch spec test`).join('\n');
      const bigSpec = `canon 0.8\n\narea big\n${rules}\n${comments}\n`;
      if (Buffer.byteLength(bigSpec, 'utf8') <= 1_100_000) return false;
      const files: Record<string, string> = {
        'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n',
        'specs/big.canon': bigSpec,
      };
      for (let i = 0; i < 40; i++) {
        files[`specs/area_${i}.canon`] = `canon 0.8\n\narea area_${i}\nrule id_${i}(x: Int) -> Int because "Identity." = x\n`;
      }
      return withTempWorkspace('aud-1mb', files, (dir) => {
        initGitRepo(dir);
        const diffRes = runCanonCli(['diff', 'main', '--json'], { cwd: dir });
        const report = JSON.parse(diffRes.stdout || '{}') as { changed_symbols?: unknown[] };
        const badRef = readGitCanonSpecs(dir, 'nonexistent-ref-xyz', 'specs');
        return diffRes.status === 0 && (report.changed_symbols?.length ?? -1) === 0 && !badRef.ok && badRef.error.length > 0;
      });
    }

    case 'standalone_check_e501_without_manifest': {
      return withTempWorkspace(
        'aud-e501',
        {
          'standalone_fn.canon': 'canon 0.8\n\narea standalone_fn\n  binds fn missing_helper(x: Int) -> Int = "./does_not_exist.ts"::missingHelper\n',
          'standalone_ad.canon': 'canon 0.8\n\narea standalone_ad\n  binds adapter mem = "./missing_adapter.ts"::memAdapter\n',
        },
        (dir) => {
          const fnRes = runCanonCli(['check', '--json', 'standalone_fn.canon'], { cwd: dir });
          const adRes = runCanonCli(['check', '--json', 'standalone_ad.canon'], { cwd: dir });
          return (
            fnRes.status === 1 &&
            (JSON.parse(fnRes.stdout) as { code: string }[]).some((d) => d.code === 'E501') &&
            adRes.status === 1 &&
            (JSON.parse(adRes.stdout) as { code: string }[]).some((d) => d.code === 'E501')
          );
        },
        true,
      );
    }

    case 'deferred_python_discovery_and_stale_python_exit2': {
      const okDeferred = withTempWorkspace(
        'aud-py-def',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n\n[targets.python]\npython = "/nonexistent/canon-stale-python"\n',
          'specs/plain.canon': 'canon 0.8\n\narea plain\nrule id(x: Int) -> Int because "Identity." = x\n',
          'src/app.py': 'def ok():\n    return 1\n',
        },
        (dir) => {
          const r = runCanonCli(['check', '--json'], { cwd: dir, env: { CANON_PYTHON: '' } });
          return r.status === 0 && JSON.parse(r.stdout).length === 0;
        },
      );
      if (!okDeferred) return false;
      return withTempWorkspace(
        'aud-py-stale',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "python"\n\n[targets.python]\npython = "/nonexistent/canon-stale-python"\n',
          'specs/app.canon': 'canon 0.8\n\narea app\n  owns code "src/app/"\nrule id(x: Int) -> Int because "Identity." = x\n',
          'src/app/main.py': 'def run():\n    return 1\n',
        },
        (dir) => {
          initGitRepo(dir);
          writeFileSync(join(dir, 'src/app/main.py'), 'def run():\n    return 2\n', 'utf8');
          const chk = runCanonCli(['check', '--json'], { cwd: dir, env: { CANON_PYTHON: '' } });
          const diff = runCanonCli(['diff', 'main', '--json'], { cwd: dir, env: { CANON_PYTHON: '' } });
          return (
            chk.status === 2 &&
            chk.stdout === '' &&
            chk.stderr.includes('canon check: Python AST analysis failed:') &&
            !chk.stderr.includes('at execPy') &&
            diff.status === 2 &&
            diff.stdout === '' &&
            diff.stderr.includes('canon diff: Python AST analysis failed:') &&
            !diff.stderr.includes('at execPy')
          );
        },
      );
    }

    case 'corrupted_source_blob_diff_exit2': {
      return withTempWorkspace(
        'aud-blob',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\ntarget = "typescript"\n',
          'specs/app.canon': 'canon 0.8\n\narea app\n  owns code "src/app/"\nrule id(x: Int) -> Int because "Identity." = x\n',
          'src/app/lib.ts': 'export const stableFn = () => 1;\n',
        },
        (dir) => {
          initGitRepo(dir);
          const badRef = readChangedTargetFiles(dir, 'nonexistent-ref-xyz', 'gen', 'ts');
          if (badRef.ok || badRef.error.length === 0) return false;
          const oid = runGitSync(dir, ['rev-parse', 'main:src/app/lib.ts']).stdout.trim();
          rmSync(join(dir, '.git', 'objects', oid.slice(0, 2), oid.slice(2)), { force: true });
          writeFileSync(join(dir, 'src/app/lib.ts'), 'export const stableFn = () => 1;\nexport const nextFn = () => 2;\n', 'utf8');
          const diffRes = runCanonCli(['diff', 'main', '--json'], { cwd: dir });
          return diffRes.status === 2 && diffRes.stdout === '' && diffRes.stderr.includes('canon diff: failed to read baseline source files');
        },
      );
    }

    case 'cli_parse_args_no_color_and_lockdir': {
      const exitChecks = [
        runCanonCli(['test', '--help']).status === 0,
        runCanonCli(['test', '--unknown-flag']).status === 2,
        runCanonCli(['test', '--runs', '0', 'examples/payments.canon']).status === 2,
        runCanonCli(['test', '--config', '--json']).status === 2,
        runCanonCli(['check', '--config', '--json']).status === 2,
        runCanonCli(['test', '--adapter', 'nonexistent_adapter', 'examples/payments.canon']).status === 2,
        runCanonCli(['test', '--replay-witnesses', 'does-not-exist-dir', 'examples/payments.canon']).status === 2,
      ].every(Boolean);
      if (!exitChecks) return false;

      const prevNoColor = process.env.NO_COLOR;
      try {
        process.env.NO_COLOR = '1';
        if (shouldColorCliStderr()) return false;
        const diag = makeDiagnostic('E506', 'specs/a.canon', makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 5, offset: 4 }), 'oracle mismatch');
        if (formatCliDiagnosticsHuman([diag]).includes('\x1b[')) return false;
      } finally {
        if (prevNoColor === undefined) delete process.env.NO_COLOR;
        else process.env.NO_COLOR = prevNoColor;
      }

      return withTempWorkspace(
        'lockdir',
        {},
        (dir) =>
          runAsyncProbe<{ ok: boolean }>(
            dir,
            `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireLockdirSlot } from ${JSON.stringify(join(ROOT, 'src/core/index.ts'))};
import { createNodeLockdirHost } from ${JSON.stringify(join(ROOT, 'src/cli/lockdir-node.ts'))};
const host = createNodeLockdirHost();
const dir = ${JSON.stringify(dir)};
const l1 = await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 500 });
const l2 = await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 500 });
let timedOut = false;
try { await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 40 }); } catch (e) { timedOut = e instanceof Error && /Timed out/.test(e.message); }
l1.release();
const l3 = await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 500 });
l2.release();
l3.release();
const stale = join(dir, 'slot-0.lock');
mkdirSync(stale, { recursive: true });
writeFileSync(join(stale, 'pid'), '99999999\\n', 'utf8');
const reclaimed = await acquireLockdirSlot(dir, 1, host, { pollIntervalMs: 5, timeoutMs: 500 });
const ok = l1.slotIndex !== l2.slotIndex && timedOut && l3.slotIndex === l1.slotIndex && reclaimed.slotIndex === 0;
reclaimed.release();
console.log(JSON.stringify({ ok }));`,
          ).ok,
        true,
      );
    }

    case 'single_file_transitive_area_adapter_and_reads_bind': {
      const okAdTs = `export const liveEgress = {
  name: 'live_egress',
  async init() { return { seq: 0, count: 0n, rows: new Map<string, { vault: string; tier: string }>() }; },
  async hydrate(s: any, handles: any) {
    const rows = new Map<string, { vault: string; tier: string }>();
    for (const [h, row] of s.entities.Delivery.entries()) { const rid = 'real-' + h; handles.bind(h, rid); rows.set(rid, { vault: row.vault, tier: row.tier }); }
    return { seq: rows.size, count: s.state.count, rows };
  },
  async step(d: any, c: { action: string; args: { v: string; t: string } }, h: any) {
    const rid = 'del-' + (++d.seq); d.rows.set(rid, { vault: c.args.v, tier: c.args.t }); d.count += 1n;
    return { action: 'send_one', result: h.created('Delivery', rid) };
  },
  async project(d: any, h: any) {
    const Delivery = new Map<string, { vault: string; tier: string }>();
    for (const [rid, row] of d.rows.entries()) { const sh = h.toSpec('Delivery', rid); if (sh) Delivery.set(sh, row); }
    return { entities: { Delivery }, state: { count: d.count } };
  },
  async teardown() {},
};`;
      const badLocalTs = okAdTs.replace(
        `async hydrate(s: any, handles: any) {\n    const rows = new Map<string, { vault: string; tier: string }>();\n    for (const [h, row] of s.entities.Delivery.entries()) { const rid = 'real-' + h; handles.bind(h, rid); rows.set(rid, { vault: row.vault, tier: row.tier }); }\n    return { seq: rows.size, count: s.state.count, rows };\n  }`,
        `async hydrate(s: any) { return { seq: 0, count: s.state.count, rows: new Map<string, { vault: string; tier: string }>() }; }`,
      );
      return withTempWorkspace(
        '4bugs-2-4',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[verification]\nfc_runs = 8\nfc_max_steps = 4\n',
          'specs/models.canon': 'canon 0.8\narea models\nenum Tier = free | pro\n',
          'specs/tenancy.canon': `canon 0.8\narea tenancy\nuse models::Tier\nentity Account bound 2 { static label: String }\nentity Tenant bound 2 { static account: Account static tier: Tier }\nentity Vault bound 2 { static tenant: Tenant var active: Bool }\naction mk_all(tier: Tier) -> Vault because "Creates." {\n  let a = create Account { label: "acc" }\n  let t = create Tenant { account: a, tier: tier }\n  let v = create Vault { tenant: t, active: true }\n  return v\n}\nexample "seed" because "Seeds." {\n  step ok_v = mk_all(pro)\n  expect ok_v.active\n}\n`,
          'specs/egress.canon': `canon 0.8\narea egress\n  reads tenancy\n  binds adapter live_egress = "../src/egress.ts"::liveEgress\nuse models::Tier\nuse tenancy::{ Account, Tenant, Vault }\nentity Delivery bound 2 { static vault: Vault var tier: Tier }\nstate { count: Int = 0 }\naction send_one(v: Vault, t: Tier) -> Delivery because "Sends." {\n  let d = create Delivery { vault: v, tier: t }\n  state.count := state.count + 1\n  return d\n}\nlaw delivery_count_matches [any] because "Checks." { size(instances(Delivery)) >= 0 }\nexample "send" because "Covers." {\n  given a = create Account { label: "x" }\n  given tn = create Tenant { account: a, tier: pro }\n  given v = create Vault { tenant: tn, active: true }\n  step d = send_one(v, pro)\n  expect d.tier == pro\n}\n`,
          'specs/security_privacy.canon': 'canon 0.8\narea security_privacy\nstate { ok: Bool = true }\nlaw intentional_fail_to_verify_scope [reachable] because "Scope check." { false }\n',
          'src/egress.ts': okAdTs,
        },
        (dir) => {
          const singleTest = runCanonCli(['test', 'specs/egress.canon', '--draft', '--adapter', 'live_egress', '--concurrency', '--json'], { cwd: dir });
          const singleChk = runCanonCli(['check', 'specs/egress.canon', '--draft', '--json'], { cwd: dir });
          const byArea = runCanonCli(['test', '--area', 'egress', '--draft', '--concurrency', '--json'], { cwd: dir });
          const badArea = runCanonCli(['test', '--area', 'does_not_exist'], { cwd: dir });
          const adOnly = runCanonCli(['test', '--draft', '--adapter', 'live_egress', '--json'], { cwd: dir });
          const adAll = runCanonCli(['test', '--draft', '--adapter', 'live_egress', '--all', '--json'], { cwd: dir });
          writeFileSync(join(dir, 'src/egress.ts'), badLocalTs, 'utf8');
          const localMiss = runCanonCli(['test', 'specs/egress.canon', '--adapter', 'live_egress', '--concurrency', '--runs', '10', '--json'], { cwd: dir });
          return (
            singleTest.status === 0 &&
            JSON.parse(singleTest.stdout).length === 0 &&
            singleChk.status === 0 &&
            JSON.parse(singleChk.stdout).length === 0 &&
            byArea.status === 0 &&
            JSON.parse(byArea.stdout).length === 0 &&
            badArea.status === 2 &&
            adOnly.status === 0 &&
            JSON.parse(adOnly.stdout).length === 0 &&
            adAll.status === 1 &&
            (JSON.parse(adAll.stdout) as { code: string; area?: string }[]).some((d) => d.code === 'E506' && d.area === 'security_privacy') &&
            localMiss.status === 1 &&
            (JSON.parse(localMiss.stdout) as { code: string }[]).some((d) => d.code === 'E509')
          );
        },
        true,
      );
    }

    default:
      throw new Error(`Unknown CliAuditCase "${c}"`);
  }
}

/** Memoized CLI diff probe bound by `canon_cli::live_cli_diff_case`. */
export const liveCliDiffCase = createMemoProbe(evalCliDiffCase);

/** Memoized CLI governance/hook probe bound by `canon_cli::live_cli_gov_case`. */
export const liveCliGovCase = createMemoProbe(evalCliGovCase);

/** Memoized CLI audit/scoping/lockdir probe bound by `canon_cli::live_cli_audit_case`. */
export const liveCliAuditCase = createMemoProbe(evalCliAuditCase);
