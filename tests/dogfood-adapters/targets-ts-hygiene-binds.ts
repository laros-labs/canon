import { DEFAULT_CANON_CONFIG, parseCanonConfig } from '../../src/core/index.ts';
import { pythonTargetPlugin } from '../../src/targets/python/index.ts';
import { extractFunctionSkeletons, findSimilarFunctionPairs } from '../../src/targets/ts/ast-skeleton.ts';
import { tsTargetPlugin } from '../../src/targets/ts/index.ts';
import { ROOT, checkSpecSources, createMemoProbe, withTempWorkspace } from './probe-helpers.ts';

function evalTsHygieneCase(c: string): boolean {
  const emptyProg = checkSpecSources([]).program;
  switch (c) {
    case 'line_limits_and_posix_eof': {
      const cfg = parseCanonConfig(`[hygiene]\nmax_code_lines = 3\nmax_test_lines = 4\n`);
      const diags = tsTargetPlugin.analyzeHygiene!({
        program: emptyProg,
        config: cfg,
        workspaceRoot: '/virtual-root',
        files: [
          { path: 'src/routing/three_lines.ts', content: 'const a = 1;\nconst b = 2;\nexport { a, b };\n' },
          { path: 'src/routing/four_lines.ts', content: 'const a = 1;\nconst b = 2;\nconst c = 3;\nexport { a, b, c };\n' },
          { path: 'tests/long.ts', content: 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n' },
          { path: 'src/a/__tests__/big.test.ts', content: 'const v1 = 1;\nconst v2 = 2;\nconst v3 = 3;\nconst v4 = 4;\nconst v5 = 5;\n' },
        ],
      });
      return (
        !diags.some(d => d.file === 'src/routing/three_lines.ts') &&
        diags.some(d => d.file === 'src/routing/four_lines.ts' && d.code === 'W514') &&
        !diags.some(d => d.file === 'tests/long.ts') &&
        diags.some(d => d.file === 'src/a/__tests__/big.test.ts' && d.code === 'W514')
      );
    }

    case 'surface_delta_and_export_brace': {
      const delta1 = tsTargetPlugin.analyzeCodeSurface!({
        program: emptyProg,
        config: parseCanonConfig(''),
        baseRef: 'origin/main',
        changedFiles: [
          {
            path: 'src/db/schema.ts',
            baseContent: 'export type OldType = string;\n',
            headContent: `export type OldType = string;\nexport interface AuditEntry { id: string; }\nexport const usersTable = pgTable('users', {});\nexport function badFn(x: any) {\n  try { return x; } catch {}\n}\n`,
          },
          {
            path: 'src/surface.ts',
            baseContent: '',
            headContent: `const LocalFn = () => 1;\nconst txt = "// @ts-ignore";\n// @ts-nocheck\nexport { LocalFn, txt };\n`,
          },
        ],
      });
      return (
        delta1.newTypes.join(',') === 'src/db/schema.ts::AuditEntry' &&
        delta1.newTables.join(',') === 'src/db/schema.ts::usersTable' &&
        delta1.newExports.includes('src/db/schema.ts::badFn') &&
        delta1.newExports.includes('src/surface.ts::LocalFn') &&
        delta1.newExports.includes('src/surface.ts::txt') &&
        delta1.warnings.some(w => w.includes('explicit "any"')) &&
        delta1.warnings.some(w => w.includes('empty catch')) &&
        delta1.warnings.filter(w => w.startsWith('src/surface.ts:')).every(w => w.includes('@ts-nocheck'))
      );
    }

    case 'diff_smells_against_base_and_template': {
      const delta = tsTargetPlugin.analyzeCodeSurface!({
        program: emptyProg,
        config: parseCanonConfig(''),
        baseRef: 'origin/main',
        changedFiles: [
          {
            path: 'src/existing.ts',
            baseContent: `export function keep(x: any) {\n  return x;\n}\n`,
            headContent: `// shifted down\nexport function keep(x: any) {\n  return x;\n}\nexport function brandNew() {\n  const s = \`ok \${1}\n// @ts-ignore\`;\n  return s;\n}\n`,
          },
          {
            path: 'src/added_smell.ts',
            baseContent: `export function a(x: any) { return x; }\n`,
            headContent: `export function a(x: any) { return x; }\nexport function b(y: any) { return y; }\n`,
          },
        ],
      });
      const addedWarns = delta.warnings.filter(w => w.startsWith('src/added_smell.ts:'));
      return (
        !delta.warnings.some(w => w.startsWith('src/existing.ts:')) && addedWarns.length === 1 && addedWarns[0]!.includes('explicit "any"')
      );
    }

    case 'ast_skeleton_4500_scaling_and_w515_allowlist': {
      const bigSkels = [];
      for (let i = 0; i < 4500; i++) {
        const extra = Array.from({ length: (i % 15) + 1 }, (_, k) => `acc += x * ${k + 1} + ${i};`).join('\n');
        const code = `export function fn_${i}(x: number): number { let acc = 0; if (x > 0) { ${extra} } return acc; }`;
        bigSkels.push(...extractFunctionSkeletons(`src/m${i % 20}.ts`, code, 15));
      }
      const twinA = extractFunctionSkeletons(
        'src/a.ts',
        'export function cloneOne(xs: number[]): number { let s = 0; for (const x of xs) { if (x > 1) { s += x * 2; } } return s; }',
        15,
      )[0]!;
      const twinB = extractFunctionSkeletons(
        'src/b.ts',
        'export function cloneTwo(ys: number[]): number { let t = 0; for (const y of ys) { if (y > 1) { t += y * 2; } } return t; }',
        15,
      )[0]!;
      bigSkels.push(twinA, twinB);
      const t0 = performance.now();
      const pairs = findSimilarFunctionPairs(bigSkels, { minNodes: 15, minSimilarity: 1.0 });
      const ms = performance.now() - t0;
      const filtered = findSimilarFunctionPairs([twinA, twinB], { minNodes: 15, minSimilarity: 1.0, allowlist: ['cloneOne|cloneTwo'] });
      const cfg = {
        ...DEFAULT_CANON_CONFIG,
        hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, min_clone_nodes: 20, clone_allowlist: [] as string[] },
      };
      const w515 = tsTargetPlugin.analyzeHygiene!({
        program: emptyProg,
        config: cfg,
        workspaceRoot: '/v',
        files: [
          {
            path: 'src/a.ts',
            content:
              'export function cloneOne(xs: number[]): number { let s = 0; for (const x of xs) { if (x > 1) { s += x * 2; } } return s; }',
          },
          {
            path: 'src/b.ts',
            content:
              'export function cloneTwo(ys: number[]): number { let t = 0; for (const y of ys) { if (y > 1) { t += y * 2; } } return t; }',
          },
        ],
      });
      const diffDelta = tsTargetPlugin.analyzeCodeSurface!({
        program: emptyProg,
        config: cfg,
        baseRef: 'origin/main',
        changedFiles: [
          {
            path: 'src/new_feature.ts',
            baseContent: '',
            headContent:
              'export function addedHelper(items: number[]): number { let sum = 0; for (const item of items) { if (item > 1) { sum += item * 2; } } return sum; }\n',
          },
        ],
        workspaceFiles: [
          {
            path: 'src/existing.ts',
            content:
              'export function existingHelper(vals: number[]): number { let total = 0; for (const val of vals) { if (val > 1) { total += val * 2; } } return total; }\n',
          },
        ],
      });
      return (
        ms < 1000 &&
        pairs.some(p => (p.a.name === 'cloneOne' && p.b.name === 'cloneTwo') || (p.a.name === 'cloneTwo' && p.b.name === 'cloneOne')) &&
        filtered.length === 0 &&
        w515.some(d => d.code === 'W515') &&
        diffDelta.warnings.some(w => w.includes('AST-similar') && w.includes('addedHelper') && w.includes('existingHelper'))
      );
    }

    case 'ts_w515_grouping_200_and_allowlist': {
      const files = Array.from({ length: 200 }, (_, i) => ({
        path: `src/f${i}.ts`,
        content: `export function f${i}(items: number[]): number { let total = 0; for (const x of items) { if (x > 0) total += x * 2; } return total; }\n`,
      }));
      const cfg = { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, min_clone_nodes: 20 } };
      const w515 = tsTargetPlugin.analyzeHygiene!({ program: emptyProg, config: cfg, workspaceRoot: ROOT, files }).filter(
        d => d.code === 'W515',
      );
      const triadFiles = ['anchorFn', 'peerFn', 'thirdFn'].map((name, i) => ({
        path: `src/f_${i}.ts`,
        content: `export function ${name}(xs: number[]): number { let acc = 0; for (const x of xs) { if (x > 1) { acc += x * 2; } } return acc; }\n`,
      }));
      for (const allowed of ['anchorFn|thirdFn', 'anchorFn|peerFn']) {
        const diags = tsTargetPlugin.analyzeHygiene!({
          program: emptyProg,
          config: {
            ...DEFAULT_CANON_CONFIG,
            hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, min_clone_nodes: 15, clone_allowlist: [allowed] },
          },
          workspaceRoot: '/virtual',
          files: triadFiles,
        });
        const msgs = diags
          .filter(d => d.code === 'W515')
          .map(d => d.message)
          .join('\n');
        if (
          !msgs.includes('peerFn') ||
          !msgs.includes('thirdFn') ||
          msgs.includes(`"anchorFn" in "src/f_0.ts:1" matches "${allowed.split('|')[1]}"`)
        ) {
          return false;
        }
      }
      return w515.length === 1 && w515[0]!.message.includes('200 occurrences');
    }

    case 'python_w515_grouping_50_and_allowlist': {
      const body = (name: string) =>
        `def ${name}(xs):\n    acc = 0\n    for x in xs:\n        if x > 1:\n            acc += x * 2\n    return acc\n`;
      const files = Array.from({ length: 50 }, (_, i) => ({ path: `src/p_${i}.py`, content: body(`clone_py_${i}`) }));
      const triad = ['anchor_fn', 'peer_fn', 'third_fn'].map((name, i) => ({ path: `src/p_${i}.py`, content: body(name) }));
      return withTempWorkspace('py-w515', { 'canon.toml': '[project]\ntarget = "python"\n[hygiene]\nmin_clone_nodes = 15\n' }, pyDir => {
        const pyW515 = pythonTargetPlugin.analyzeHygiene!({
          program: emptyProg,
          config: parseCanonConfig('[project]\ntarget = "python"\n[hygiene]\nmin_clone_nodes = 15\n'),
          workspaceRoot: pyDir,
          files,
        }).filter(d => d.code === 'W515');
        if (pyW515.length !== 1 || !pyW515[0]!.message.includes('50 occurrences')) return false;
        for (const allowed of ['anchor_fn|third_fn', 'anchor_fn|peer_fn']) {
          const pyDiags = pythonTargetPlugin.analyzeHygiene!({
            program: emptyProg,
            config: parseCanonConfig(`[project]\ntarget = "python"\n[hygiene]\nmin_clone_nodes = 15\nclone_allowlist = ["${allowed}"]\n`),
            workspaceRoot: pyDir,
            files: triad,
          });
          const msgs = pyDiags
            .filter(d => d.code === 'W515')
            .map(d => d.message)
            .join('\n');
          if (
            !msgs.includes('peer_fn') ||
            !msgs.includes('third_fn') ||
            msgs.includes(`"anchor_fn" in "src/p_0.py:1" matches "${allowed.split('|')[1]}"`)
          ) {
            return false;
          }
        }
        return true;
      });
    }

    default:
      throw new Error(`Unknown TsHygieneCase "${c}"`);
  }
}

/** Memoized TS/Python target hygiene probe bound by `canon_targets::live_ts_hygiene_case`. */
export const liveTsHygieneCase = createMemoProbe(evalTsHygieneCase);
