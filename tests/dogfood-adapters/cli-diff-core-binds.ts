import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { diffPrograms, evaluatePreToolHook, isCanonTargetPlugin } from '../../src/core/index.ts';
import { tsTargetPlugin } from '../../src/targets/ts/index.ts';
import { checkSpecSources, createMemoProbe, initGitRepo, runCanonCli, withTempWorkspace } from './probe-helpers.ts';

function evalCliDiffCase(c: string): boolean {
  switch (c) {
    case 'ownership_and_use_diff': {
      const progFor = (meta: string) =>
        checkSpecSources([
          { path: 'shared.canon', content: 'canon 1.0\narea shared\nenum Kind = first | second\nenum Other = x | y\n' },
          { path: 'app.canon', content: `canon 1.0\narea app\n${meta}\n` },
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
            content: `canon 1.0\narea sample\ngrid decide(${names.map(n => `${n}: Bool`).join(', ')}) -> Bool because "One." {\n  | ${names.join(' | ')} | => result |\n  | ${names.map(() => '_').join(' | ')} | => ${out} |\n}\n`,
          },
        ]).program;
      const flips = diffPrograms(progFor(false), progFor(true)).changed_symbols[0]?.grid_flips;
      return (
        flips !== undefined &&
        flips.length === 8192 &&
        flips[0]!.old_outcome === 'false' &&
        flips[0]!.new_outcome === 'true' &&
        flips[0]!.inputs.every(v => v === 'false')
      );
    }

    case 'symbols_flips_decisions_and_w307': {
      const baseSrc = `canon 1.0\narea route\nenum Mode = direct | proxied | blocked\ngrid decide(m: Mode, trusted: Bool) -> Bool because "Base." ["d_base"] {\n  | m      | trusted | => out   |\n  | direct | _       | => true  |\n  | _      | true    | => true  |\n  | _      | false   | => false |\n}\nrule legacy() -> Int because "Removed." = 1\n`;
      const headSrc = `canon 1.0\narea route\nenum Mode = direct | proxied | blocked | audited\ngrid decide(m: Mode, trusted: Bool) -> Bool because "Tightened." ["d_base", "ADR-42"] {\n  | m      | trusted | => out   |\n  | direct | _       | => true  |\n  | _      | true    | => false |\n  | _      | false   | => false |\n}\nrule added_fn() -> Int because "Added." ["ADR-43"] = 2\n`;
      const report = diffPrograms(
        checkSpecSources([{ path: 'specs/route.canon', content: baseSrc }]).program,
        checkSpecSources([{ path: 'specs/route.canon', content: headSrc }]).program,
        'origin/main',
      );
      const gd = report.changed_symbols.find(s => s.name === 'decide');
      const add = report.changed_symbols.find(s => s.name === 'added_fn');
      const rem = report.changed_symbols.find(s => s.name === 'legacy');
      return (
        report.base_ref === 'origin/main' &&
        gd?.change === 'modified' &&
        gd.old_decisions.join(',') === 'd_base' &&
        gd.new_decisions.join(',') === 'd_base,ADR-42' &&
        (gd.grid_flips?.some(f => f.inputs.join(',') === 'proxied,true' && f.old_outcome === 'true' && f.new_outcome === 'false') ??
          false) &&
        add?.change === 'added' &&
        add.new_decisions.join(',') === 'ADR-43' &&
        rem?.change === 'removed' &&
        report.wildcard_absorptions.length === 1 &&
        report.wildcard_absorptions[0]!.new_variants.join(',') === 'audited' &&
        report.diagnostics.some(d => d.code === 'W307' && d.severity === 'warning')
      );
    }

    case 'ambiguous_outcome_multicol_w307': {
      const baseSrc = `canon 1.0\narea dec\nenum A = a1 | a2\nenum B = b1 | b2\nenum Out1 = shared | only1\nenum Out2 = shared | only2\ngrid g(flag: Bool, b: B) -> Out1 because "Test." ["d1"] {\n  | flag  | b  | => out    |\n  | true  | b1 | => shared |\n  | true  | b2 | => only1  |\n  | false | _  | => shared |\n}\n`;
      const headSrc = `canon 1.0\narea dec\nenum A = a1 | a2\nenum B = b1 | b2 | b3\nenum Out1 = shared | only1\nenum Out2 = shared | only2\ngrid g(flag: Bool, b: B) -> Out1 because "Test." ["d1"] {\n  | flag  | b  | => out    |\n  | true  | b1 | => only1  |\n  | true  | _  | => only1  |\n  | false | _  | => shared |\n}\n`;
      const report = diffPrograms(
        checkSpecSources([{ path: 'specs/dec.canon', content: baseSrc }]).program,
        checkSpecSources([{ path: 'specs/dec.canon', content: headSrc }]).program,
        'origin/main',
      );
      const flips = report.changed_symbols.find(s => s.name === 'g')?.grid_flips ?? [];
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
      const baseCore = 'canon 1.0\narea core\nenum Kind = k1 | k2\n';
      const headCore = 'canon 1.0\narea core\nenum Kind = k1 | k2 | k3\n';
      const appSpec = `canon 1.0\narea app\nuse core::Kind\ngrid g(k: Kind) -> Int because "Grid." {\n  | k  | => out |\n  | k1 | => 1   |\n  | _  | => 0   |\n}\nrule r_match(k: Kind) -> Int because "Match." = match k {\n  | k1 => 1\n  | _ => 0\n}\nrule r_cases(k: Kind) -> Int because "Otherwise." {\n  when k == k1 => 1\n  when k == k2 => 2\n  otherwise => 0\n}\n`;
      const diffRes = diffPrograms(
        checkSpecSources([
          { path: 'core.canon', content: baseCore },
          { path: 'app.canon', content: appSpec },
        ]).program,
        checkSpecSources([
          { path: 'core.canon', content: headCore },
          { path: 'app.canon', content: appSpec },
        ]).program,
        'origin/main',
      );
      if (diffRes.wildcard_absorptions.length < 3 || diffRes.diagnostics.filter(d => d.code === 'W307').length < 3) return false;
      return withTempWorkspace(
        'subdir-diff',
        { 'pkg/canon.toml': '[project]\nspecs_dir = "."\n', 'pkg/a.canon': 'canon 1.0\narea a\nrule keep() -> Int because "Stay." = 1\n' },
        repo => {
          initGitRepo(repo);
          writeFileSync(
            join(repo, 'pkg/a.canon'),
            'canon 1.0\narea a\nrule keep() -> Int because "Stay." = 1\nrule add_one() -> Int because "Added." = 2\n',
            'utf8',
          );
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
          'pkg/specs/wrong_file.canon': 'canon 1.0\narea real_area\nrule BadName(x: Int)->Int because "Case."=x\n',
          'canon.toml': '[project]\nspecs_dir = "specs"\n[governance]\nenabled = true\nrequire_decisions = true\n',
          'specs/auth.canon':
            'canon 1.0\narea auth\nrule stay() -> Int because "Stay." ["D1"] = 1\nrule to_remove() -> Int because "Legacy." ["D1"] = 2\n',
          'broken/canon.toml': 'not valid toml ===\n',
        },
        dir => {
          initGitRepo(dir);
          const fmtRes = runCanonCli(['fmt', '--config', 'pkg/canon.toml'], { cwd: dir });
          const noTomlChk = withTempWorkspace(
            'cli-no-toml',
            {
              'specs/a.canon': 'canon 1.0\narea a\n  owns code "src/a/"\n',
              'specs/b.canon': 'canon 1.0\narea b\n  owns code "src/b/"\n',
              'src/a/index.ts': "import { x } from '../b/index';\nexport { x };\n",
              'src/b/index.ts': 'export const x = 1;\n',
            },
            noTomlDir => runCanonCli(['check', 'specs/a.canon', 'specs/b.canon'], { cwd: noTomlDir }),
            true,
          );
          writeFileSync(
            join(dir, 'specs/auth.canon'),
            'canon 1.0\narea auth\nrule stay() -> Int because "Stay." ["D1"] = missing_var\n',
            'utf8',
          );
          const nonStrict = runCanonCli(['diff', 'main', '--json'], { cwd: dir });
          writeFileSync(join(dir, 'specs/auth.canon'), 'canon 1.0\narea auth\nrule stay() -> Int because "Stay." ["D1"] = 1\n', 'utf8');
          const strictRem = runCanonCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
          const remDiags =
            (JSON.parse(strictRem.stdout || '{}') as { diagnostics?: { code: string; file: string; message: string }[] }).diagnostics ?? [];
          const remE701 = remDiags.find(d => d.code === 'E701' && d.message.includes('to_remove'));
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
            (JSON.parse(nonStrict.stdout) as { diagnostics: unknown[] }).diagnostics.length > 0 &&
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
          'specs/auth.canon':
            'canon 1.0\narea auth\nenum Role = guest | admin\nrule can_edit(r: Role) -> Bool because "Admins." ["ADR-1"] = r == admin\n',
          'src/app.ts': 'export const baseVal = 1;\n',
        },
        dir => {
          initGitRepo(dir);
          writeFileSync(
            join(dir, 'specs/auth.canon'),
            'canon 1.0\narea auth\nenum Role = guest | admin\nrule can_edit(r: Role) -> Bool because "Admins." ["ADR-1"] = r == admin\nrule can_delete(r: Role) -> Bool because "Missing." = r == admin\n',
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
          writeFileSync(
            join(dir, 'canon.toml'),
            '[project]\nspecs_dir = "specs"\ntarget = "ts"\n[governance]\nenabled = true\nrequire_decisions = true\nverify_cmd = "node scripts/gov.mjs"\n',
            'utf8',
          );
          writeFileSync(
            join(dir, 'specs/auth.canon'),
            'canon 1.0\narea auth\nenum Role = guest | admin\nrule can_edit(r: Role) -> Bool because "Admins." ["ADR-1"] = r == admin\nrule can_delete(r: Role) -> Bool because "Audited." ["d_bad"] = r == admin\n',
            'utf8',
          );
          const strictGov = runCanonCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
          const govDiags = (JSON.parse(strictGov.stdout || '{}') as { diagnostics?: { code: string }[] }).diagnostics ?? [];
          return (
            chk.status === 0 &&
            diffJson.status === 0 &&
            parsedDiff.base_ref === 'main' &&
            (parsedDiff.changed_symbols?.some(s => s.name === 'can_delete' && s.change === 'added') ?? false) &&
            parsedDiff.code_surface?.newTypes.join(',') === 'src/app.ts::NewSession' &&
            strictMissing.status === 1 &&
            missingDiags.some(d => d.code === 'E701') &&
            strictGov.status === 1 &&
            govDiags.some(d => d.code === 'W702') &&
            govDiags.some(d => d.code === 'E701')
          );
        },
        true,
      );
    }

    case 'gov_disabled_codegen_defaults_and_e701_span': {
      return withTempWorkspace(
        'gov-off',
        {
          'examples/sample.canon': 'canon 1.0\narea sample\n',
          'canon.toml':
            '[project]\nspecs_dir = "specs"\ngen_dir = "out-gen"\ntarget = "typescript"\n[governance]\nenabled = false\nrequire_decisions = true\nverify_cmd = "exit 1"\n',
        },
        dir => {
          initGitRepo(dir);
          mkdirSync(join(dir, 'specs'), { recursive: true });
          writeFileSync(
            join(dir, 'specs/rules.canon'),
            'canon 1.0\narea rules\nrule always_ok(x: Bool) -> Bool because "No id." = x\n',
            'utf8',
          );
          const chk = runCanonCli(['check'], { cwd: dir });
          const diffDis = runCanonCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
          const disJson = JSON.parse(diffDis.stdout || '{}') as { changed_symbols?: { area: string }[] };
          const cg = runCanonCli(['codegen'], { cwd: dir });
          writeFileSync(
            join(dir, 'canon.toml'),
            '[project]\nspecs_dir = "specs"\ngen_dir = "out-gen"\ntarget = "typescript"\n[governance]\nenabled = true\nrequire_decisions = true\n',
            'utf8',
          );
          const strictOn = runCanonCli(['diff', 'main', '--json', '--strict'], { cwd: dir });
          const onDiags =
            (JSON.parse(strictOn.stdout || '{}') as { diagnostics?: { code: string; span: { start: { line: number } } }[] }).diagnostics ??
            [];
          return (
            chk.status === 0 &&
            diffDis.status === 0 &&
            !(disJson.changed_symbols?.some(s => s.area === 'sample') ?? true) &&
            cg.status === 0 &&
            existsSync(join(dir, 'out-gen/rules.contract.canon.ts')) &&
            strictOn.status === 1 &&
            onDiags.find(d => d.code === 'E701')?.span.start.line === 3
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
          'specs/a.canon': 'canon 1.0\narea a\nrule r() -> Int because "Ok." ["D1"] = 1\n',
        },
        dir => {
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
      const ok1 = evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'canon check specs/a.canon > /tmp/out.txt' } }),
      ).allow;
      const ok2 = evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cp specs/a.canon /tmp/backup.txt' } }),
      ).allow;
      const b1 = !evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cp /tmp/x specs/a.canon' } })).allow;
      const b2 = !evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: `node -e "fs.writeFileSync('specs/a.canon', '')"` } }),
      ).allow;
      const c1 = evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --no-verify origin main' } }), {
        specUnlocked: true,
      }).code;
      const c2 = evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git -c core.hooksPath=/tmp/h commit -m x' } }),
        { specUnlocked: true },
      ).code;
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

/** Memoized CLI diff probe bound by `canon_cli::live_cli_diff_case`. */
export const liveCliDiffCase = createMemoProbe(evalCliDiffCase);

/** Memoized CLI governance/hook probe bound by `canon_cli::live_cli_gov_case`. */
export const liveCliGovCase = createMemoProbe(evalCliGovCase);
