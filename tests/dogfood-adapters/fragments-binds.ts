import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { checkProgram, parse, type CheckedFileInput, type Diagnostic } from '../../src/core/index.ts';
import { generatePythonOracleCode } from '../../src/targets/python/emitter.ts';
import { generateOracleCode } from '../../src/targets/ts/emitter.ts';
import { createMemoProbe, ROOT, runAsyncProbe, withTempWorkspace } from './probe-helpers.ts';

function verdictFromDiags(diags: readonly Diagnostic[]): string {
  const err = diags.find(d => d.severity === 'error');
  if (err === undefined) return 'frag_ok';
  switch (err.code) {
    case 'E101':
      return 'reject_e101';
    case 'E105':
      return 'reject_e105';
    case 'E201':
      return 'reject_e201';
    case 'E202':
      return 'reject_e202';
    case 'E220':
      return 'reject_e220';
    default:
      return `reject_${err.code.toLowerCase()}`;
  }
}

function parseToInputs(items: readonly { readonly file: string; readonly src: string }[]): {
  readonly diags: readonly Diagnostic[];
  readonly inputs: readonly CheckedFileInput[];
} {
  const diags: Diagnostic[] = [];
  const inputs: CheckedFileInput[] = [];
  for (const it of items) {
    const res = parse(it.src, it.file);
    diags.push(...res.diagnostics);
    if (res.ast !== null) inputs.push({ file: it.file, ast: res.ast });
  }
  return { diags, inputs };
}

export function liveFragmentHeader(hdr: string): string {
  switch (hdr) {
    case 'primary_matching_stem':
      return verdictFromDiags(parse('canon 0.8\narea ledger\n', 'specs/ledger.canon').diagnostics);
    case 'primary_mismatched_stem':
      return verdictFromDiags(parse('canon 0.8\narea ledger\n', 'specs/wrong.canon').diagnostics);
    case 'fragment_any_stem':
      return verdictFromDiags(parse('canon 0.8\nfragment area ledger\n', 'specs/ledger/undo.canon').diagnostics);
    case 'fragment_with_header_clause':
      return verdictFromDiags(parse('canon 0.8\nfragment area ledger\n  reads other\n', 'specs/ledger/undo.canon').diagnostics);
    case 'fragment_missing_area_kw':
      return verdictFromDiags(parse('canon 0.8\nfragment ledger\n', 'specs/ledger/undo.canon').diagnostics);
    default:
      return 'reject_e101';
  }
}

export function liveAreaAssembly(shape: string): string {
  const primary = { file: 'specs/ledger.canon', src: 'canon 0.8\narea ledger\nstate { n: Int = 0 }\n' };
  let files: { file: string; src: string }[];
  switch (shape) {
    case 'single_primary':
      files = [primary];
      break;
    case 'primary_plus_fragments':
      files = [
        primary,
        {
          file: 'specs/ledger/writes.canon',
          src: 'canon 0.8\nfragment area ledger\naction inc() because "Step counter." { state.n := state.n + 1 }\n',
        },
      ];
      break;
    case 'duplicate_primary':
      files = [
        { file: 'specs/a/ledger.canon', src: primary.src },
        { file: 'specs/b/ledger.canon', src: primary.src },
      ];
      break;
    case 'orphan_fragment':
      files = [{ file: 'specs/ledger/writes.canon', src: 'canon 0.8\nfragment area ledger\n' }];
      break;
    default:
      return 'reject_e201';
  }
  const { diags, inputs } = parseToInputs(files);
  const res = checkProgram(inputs);
  return verdictFromDiags([...diags, ...res.diagnostics]);
}

export function liveCrossFileUse(shape: string): string {
  const shared = { file: 'specs/shared.canon', src: 'canon 0.8\narea shared\nenum Color = red | blue\n' };
  const primary = { file: 'specs/ledger.canon', src: 'canon 0.8\narea ledger\nuse shared::Color\n' };
  let files: { file: string; src: string }[];
  switch (shape) {
    case 'distinct_use':
      files = [
        { file: 'specs/shared.canon', src: 'canon 0.8\narea shared\nenum Color = red | blue\nenum Size = sm | lg\n' },
        primary,
        { file: 'specs/ledger/part.canon', src: 'canon 0.8\nfragment area ledger\nuse shared::Size\n' },
      ];
      break;
    case 'same_file_dup':
      files = [shared, { file: 'specs/ledger.canon', src: 'canon 0.8\narea ledger\nuse shared::Color\nuse shared::Color\n' }];
      break;
    case 'different_file_same_area_dup':
      files = [shared, primary, { file: 'specs/ledger/part.canon', src: 'canon 0.8\nfragment area ledger\nuse shared::Color\n' }];
      break;
    default:
      return 'reject_e202';
  }
  const { diags, inputs } = parseToInputs(files);
  const res = checkProgram(inputs);
  return verdictFromDiags([...diags, ...res.diagnostics]);
}

export function liveDiagnosticFileProvenance(origin: string): string {
  const { inputs } = parseToInputs([
    { file: 'specs/ledger.canon', src: 'canon 0.8\narea ledger\nrule bad_p() -> Int because "p" = "x"\n' },
    { file: 'specs/ledger/writes.canon', src: 'canon 0.8\nfragment area ledger\nrule bad_f() -> Int because "f" = "x"\n' },
  ]);
  const res = checkProgram(inputs);
  if (origin === 'span_in_fragment') {
    const d = res.diagnostics.find(x => x.code === 'E205' && x.file === 'specs/ledger/writes.canon');
    return d !== undefined ? 'declaring_fragment' : 'primary_file';
  }
  if (origin === 'span_in_primary') {
    const d = res.diagnostics.find(x => x.code === 'E205' && x.file === 'specs/ledger.canon');
    return d !== undefined ? 'primary_file' : 'declaring_fragment';
  }
  return 'primary_file';
}

export function liveCrossAreaActionImport(inFragment: boolean, isActionOrEffect: boolean): string {
  const owner = {
    file: 'specs/ledger.canon',
    src: 'canon 0.8\narea ledger\nstate { n: Int = 0 }\nrule cur() -> Int because "r" = 1\naction inc() because "w" { state.n := state.n + 1 }\n',
  };
  const sym = isActionOrEffect ? 'inc' : 'cur';
  const consumerFiles = inFragment
    ? [
        owner,
        { file: 'specs/undo.canon', src: 'canon 0.8\narea undo\n  reads ledger\n' },
        { file: 'specs/undo/part.canon', src: `canon 0.8\nfragment area undo\nuse ledger::${sym}\n` },
      ]
    : [owner, { file: 'specs/undo.canon', src: `canon 0.8\narea undo\n  reads ledger\nuse ledger::${sym}\n` }];
  const { diags, inputs } = parseToInputs(consumerFiles);
  const res = checkProgram(inputs);
  return verdictFromDiags([...diags, ...res.diagnostics]);
}

function sliceBetween(s: string, start: string, end: string): string {
  const i = s.indexOf(start);
  const j = s.indexOf(end, i === -1 ? 0 : i);
  return i === -1 || j === -1 ? s : s.slice(i, j);
}

export const liveSeedStability = createMemoProbe<string, string>((c: string): string => {
  const mkSingle = (rev: boolean): string => {
    const atoms = rev ? ['atom Beta { k: String }', 'atom Alpha { k: String }'] : ['atom Alpha { k: String }', 'atom Beta { k: String }'];
    const ents = rev
      ? ['entity Zebra bound 2 { v: Int }', 'entity Ant bound 2 { v: Int }']
      : ['entity Ant bound 2 { v: Int }', 'entity Zebra bound 2 { v: Int }'];
    const acts = rev
      ? [
          'action zeta(x: Int) -> Int because "Zebra step." { return x + 1 }',
          'action alpha(a: Alpha) -> Int because "Alpha step." { return 1 }',
        ]
      : [
          'action alpha(a: Alpha) -> Int because "Alpha step." { return 1 }',
          'action zeta(x: Int) -> Int because "Zebra step." { return x + 1 }',
        ];
    const queries = rev
      ? ['query q_z() -> Int because "Query zeta value." { return 2 }', 'query q_a() -> Int because "Query alpha value." { return 1 }']
      : ['query q_a() -> Int because "Query alpha value." { return 1 }', 'query q_z() -> Int because "Query zeta value." { return 2 }'];
    const exs = rev
      ? [
          'example "z_ex" because "Exercises zeta." { step zeta(2)\n step zeta(3)\n expect true }',
          'example "a_ex" because "Exercises alpha." { step zeta(1)\n step zeta(4)\n expect true }',
        ]
      : [
          'example "a_ex" because "Exercises alpha." { step zeta(1)\n step zeta(4)\n expect true }',
          'example "z_ex" because "Exercises zeta." { step zeta(2)\n step zeta(3)\n expect true }',
        ];
    return ['canon 0.8', 'area seed_demo', ...atoms, ...ents, ...acts, ...queries, ...exs].join('\n');
  };

  const singleA = mkSingle(false);
  const singleB = mkSingle(true);
  const fragInputs: { file: string; src: string }[] = [
    { file: 'specs/seed_demo.canon', src: 'canon 0.8\narea seed_demo\n' },
    {
      file: 'specs/seed_demo/01_z.canon',
      src: 'canon 0.8\nfragment area seed_demo\nentity Zebra bound 2 { v: Int }\naction zeta(x: Int) -> Int because "Zebra step." { return x + 1 }\nquery q_z() -> Int because "Query zeta value." { return 2 }\nexample "z_ex" because "Exercises zeta." { step zeta(2)\n step zeta(3)\n expect true }\n',
    },
    {
      file: 'specs/seed_demo/02_a.canon',
      src: 'canon 0.8\nfragment area seed_demo\natom Beta { k: String }\natom Alpha { k: String }\nentity Ant bound 2 { v: Int }\naction alpha(a: Alpha) -> Int because "Alpha step." { return 1 }\nquery q_a() -> Int because "Query alpha value." { return 1 }\nexample "a_ex" because "Exercises alpha." { step zeta(1)\n step zeta(4)\n expect true }\n',
    },
  ];

  const pA = checkProgram(parseToInputs([{ file: 'specs/seed_demo.canon', src: singleA }]).inputs);
  const pB = checkProgram(
    parseToInputs(c === 'multi_file_fragment_split' ? fragInputs : [{ file: 'specs/seed_demo.canon', src: singleB }]).inputs,
  );
  if (pA.diagnostics.some(d => d.severity === 'error') || pB.diagnostics.some(d => d.severity === 'error')) {
    return 'seed_drift';
  }
  const aA = pA.program.areas.get('seed_demo')!;
  const aB = pB.program.areas.get('seed_demo')!;

  const tsA = generateOracleCode(aA, pA.program);
  const tsB = generateOracleCode(aB, pB.program);
  const pyA = generatePythonOracleCode(aA, pA.program);
  const pyB = generatePythonOracleCode(aB, pB.program);

  const tsEq =
    sliceBetween(tsA, 'export function arbActionCall', 'export function arbValidWorld') ===
      sliceBetween(tsB, 'export function arbActionCall', 'export function arbValidWorld') &&
    sliceBetween(tsA, 'export function arbValidWorld', '\n}\n') === sliceBetween(tsB, 'export function arbValidWorld', '\n}\n');
  const pyEq =
    sliceBetween(pyA, '_ACTION_SPECS =', 'def _check_world_wf') === sliceBetween(pyB, '_ACTION_SPECS =', 'def _check_world_wf') &&
    sliceBetween(pyA, '_ATOM_FIELD_SPECS =', 'def sample_initial_state') ===
      sliceBetween(pyB, '_ATOM_FIELD_SPECS =', 'def sample_initial_state');

  if (!tsEq || !pyEq) return 'seed_drift';

  if (c === 'example_prefix_reordered' || c === 'multi_file_fragment_split') {
    const ok = withTempWorkspace(
      'seed-stab',
      {},
      dir => {
        const coreImport = JSON.stringify(join(ROOT, 'src', 'core', 'index.ts'));
        const loaderImport = JSON.stringify(join(ROOT, 'src', 'targets', 'ts', 'oracle-loader.ts'));
        const seedsImport = JSON.stringify(join(ROOT, 'src', 'targets', 'ts', 'example-seeds.ts'));
        const filesA = JSON.stringify([{ file: 'specs/seed_demo.canon', src: singleA }]);
        const filesB = JSON.stringify(c === 'multi_file_fragment_split' ? fragInputs : [{ file: 'specs/seed_demo.canon', src: singleB }]);
        return runAsyncProbe<{ equal: boolean }>(
          dir,
          `import { checkProgram, parse } from ${coreImport};
import { writeAndLoadAreaOracle } from ${loaderImport};
import { collectAreaExampleSeeds } from ${seedsImport};
import { join } from 'node:path';
function load(items: { file: string; src: string }[]) {
  const inputs = items.map((x) => ({ file: x.file, ast: parse(x.src, x.file, { checkFileName: false }).ast! }));
  const p = checkProgram(inputs).program;
  return { p, a: p.areas.get('seed_demo')! };
}
const A = load(${filesA});
const B = load(${filesB});
const oA = await writeAndLoadAreaOracle(A.a, A.p, join(${JSON.stringify(dir)}, 'ga'));
const oB = await writeAndLoadAreaOracle(B.a, B.p, join(${JSON.stringify(dir)}, 'gb'));
const sA = collectAreaExampleSeeds(A.a, A.p, oA.oracle, true);
const sB = collectAreaExampleSeeds(B.a, B.p, oB.oracle, true);
const ser = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
console.log(JSON.stringify({ equal: ser(sA.prefixes) === ser(sB.prefixes) }));`,
        ).equal;
      },
      true,
    );
    if (!ok) return 'seed_drift';
  }
  return 'stable_seed_ok';
});

export function runDevCli(args: readonly string[], cwd: string) {
  return spawnSync('bun', [join(ROOT, 'src', 'cli', 'bin.ts'), ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}
