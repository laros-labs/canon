import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAllMutationChecks } from './mutation-checks.ts';
import {
  canonicalJsonStringify,
  DEFAULT_ARTIFACT_DIR,
  SCHEMA_VERSION,
  writeFailureArtifact,
  type BaselineArtifactBundle,
  type FindingExecutionResult,
  type FindingSpec,
} from './observation-types.ts';
import { resolvePythonExec, resolveZodPackageDir } from '../helpers/runtime-env.ts';

interface CliArgs {
  outDir: string;
  strictRelease: boolean;
  mutationsOnly: boolean;
  json: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let outDir = DEFAULT_ARTIFACT_DIR;
  let strictRelease = false;
  let mutationsOnly = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--strict-release') strictRelease = true;
    else if (arg === '--mutations-only') mutationsOnly = true;
    else if (arg === '--json') json = true;
    else if (arg === '--out-dir') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('Missing value for --out-dir');
      outDir = next;
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return { outDir, strictRelease, mutationsOnly, json };
}

function collectEnv(): BaselineArtifactBundle['env'] {
  let nodeVer = process.versions.node ?? 'unknown';
  try {
    nodeVer = execFileSync('node', ['-v'], { encoding: 'utf8' }).trim();
  } catch {
    /* fallback */
  }
  const bunVer = process.versions.bun;
  let pythonVer = 'unavailable';
  try {
    pythonVer = resolvePythonExec().version;
  } catch {
    /* unavailable */
  }
  let zodVer: string | undefined;
  try {
    zodVer = (JSON.parse(readFileSync(join(resolveZodPackageDir(), 'package.json'), 'utf8')) as { version?: string }).version;
  } catch {
    zodVer = undefined;
  }
  return {
    node: nodeVer,
    ...(bunVer !== undefined ? { bun: bunVer } : {}),
    python: pythonVer,
    ...(zodVer !== undefined ? { zod: zodVer } : {}),
  };
}

function getBaseSha(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function findingFailed(f: FindingExecutionResult, strictRelease: boolean): boolean {
  if (strictRelease) return f.status !== 'fixed' || !f.controlPassed || !f.acceptancePassed;
  if (f.status === 'open_baseline') return !f.controlPassed || !f.baselineBugObserved;
  return !f.controlPassed || !f.acceptancePassed;
}

function formatTable(findings: readonly FindingExecutionResult[]): string {
  const header = 'ID | Sev | Owner | Gates | Status | Control | BugObs | Accept | Summary';
  const sep = '---|---|---|---|---|---|---|---|---';
  const rows = findings.map(
    f =>
      `${f.id} | ${f.severity} | ${f.owner} | ${f.gates.join(',')} | ${f.status} | ${f.controlPassed} | ${f.baselineBugObserved} | ${f.acceptancePassed} | ${f.error ?? f.summary}`,
  );
  return [header, sep, ...rows].join('\n');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const mutations = runAllMutationChecks();
  const findings: FindingExecutionResult[] = [];

  if (!args.mutationsOnly) {
    const registryPath = './findings-registry.ts';
    const mod = (await import(registryPath)) as { FINDINGS_REGISTRY: readonly FindingSpec[] };
    for (const spec of mod.FINDINGS_REGISTRY) {
      try {
        findings.push(await spec.run());
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        findings.push({
          id: spec.id,
          severity: spec.severity,
          owner: spec.owner,
          gates: spec.gates,
          title: spec.title,
          status: spec.status,
          controlPassed: false,
          baselineBugObserved: false,
          acceptancePassed: false,
          summary: `Unhandled exception: ${msg}`,
          observations: [],
          error: msg,
        });
      }
    }
  }

  const bundle: BaselineArtifactBundle = {
    schemaVersion: SCHEMA_VERSION,
    baseSha: getBaseSha(),
    generatedAt: new Date().toISOString(),
    env: collectEnv(),
    mutations,
    findings,
  };
  const bundlePath = writeFailureArtifact(args.outDir, bundle);
  const failingFindings = findings.filter(f => findingFailed(f, args.strictRelease));
  for (const f of failingFindings) writeFailureArtifact(args.outDir, f);

  const escapedMutations = mutations.filter(m => !m.caught);
  if (args.json) {
    console.log(canonicalJsonStringify(bundle, 2));
  } else {
    console.log(`Mutations: ${mutations.length - escapedMutations.length}/${mutations.length} caught`);
    for (const m of mutations) console.log(`  [${m.caught ? 'CAUGHT' : 'ESCAPED'}] ${m.id}`);
    if (findings.length > 0) console.log(`\n${formatTable(findings)}`);
    console.log(`\nArtifact: ${bundlePath}`);
  }
  if (escapedMutations.length > 0 || failingFindings.length > 0) process.exitCode = 1;
}

await main();
