import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanonTaskSpecAdapter, type AdapterResult } from './gen/canon_task.adapter.canon.ts';
import { isValidTaskContractShape, parseTaskContract } from '../../src/core/task/index.ts';

type TaskMode = 'bugfix' | 'feature' | 'refactor';
type TaskLifecyclePhase = 'draft_contract' | 'repro_proven_red' | 'verified_green' | 'finished_cleaned';
type TaskLifecycleError = 'missing_repro' | 'base_already_passes' | 'head_still_fails' | 'invalid_transition';

interface TaskDriver {
  readonly tmpDir: string;
  readonly taskFilePath: string;
  phase: TaskLifecyclePhase;
  mode: TaskMode;
  repro_red: boolean;
  checks_green: boolean;
  lock: Promise<void>;
}

const ok = (): AdapterResult<undefined, TaskLifecycleError> => ({ ok: true, value: undefined });
const err = (value: TaskLifecycleError): AdapterResult<undefined, TaskLifecycleError> => ({ ok: false, value });

function renderContract(mode: TaskMode, hasRepro: boolean, hasAllowSpec: boolean): string {
  const lines = [`canon task 0.8`, `task ${mode} "dogfood" {`, `  base: "HEAD"`, `  scope {`];
  if (hasAllowSpec) lines.push(`    allow_spec: [+rule canon_core]`);
  lines.push(`    allow_code: ["src/core/"]`, `  }`);
  if (hasRepro) {
    lines.push(`  repro { example canon_core::"source and finite-decision contracts" on spec }`);
  }
  lines.push(`}`);
  return `${lines.join('\n')}\n`;
}

async function withMutex<T>(drv: TaskDriver, fn: () => Promise<T>): Promise<T> {
  const prev = drv.lock;
  let rel!: () => void;
  drv.lock = new Promise<void>(res => {
    rel = res;
  });
  await prev;
  try {
    return await fn();
  } finally {
    rel();
  }
}

export const taskLifecycleAdapter = createCanonTaskSpecAdapter<TaskDriver>({
  name: 'task_lifecycle',
  init(): TaskDriver {
    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-task-life-'));
    mkdirSync(join(tmpDir, '.canon'), { recursive: true });
    return {
      tmpDir,
      taskFilePath: join(tmpDir, '.canon', 'task.canon'),
      phase: 'draft_contract',
      mode: 'bugfix',
      repro_red: false,
      checks_green: false,
      lock: Promise.resolve(),
    };
  },
  hydrate(drv, state): void {
    if (state.state.active_present) {
      writeFileSync(
        drv.taskFilePath,
        renderContract(state.state.mode, state.state.mode === 'bugfix', state.state.mode !== 'refactor'),
        'utf8',
      );
    } else {
      rmSync(drv.taskFilePath, { force: true });
    }
    drv.phase = state.state.phase;
    drv.mode = state.state.mode;
    drv.repro_red = state.state.repro_red;
    drv.checks_green = state.state.checks_green;
  },
  actions: {
    create_contract: (drv, args) =>
      withMutex(drv, async () => {
        const text = renderContract(args.m, args.has_repro, args.has_allow_spec);
        const parsed = parseTaskContract(text, '.canon/task.canon');
        const shapeOk = isValidTaskContractShape(args.m, args.has_repro, args.has_allow_spec);
        if (!shapeOk || parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
          return err('missing_repro');
        }
        writeFileSync(drv.taskFilePath, text, 'utf8');
        drv.phase = 'draft_contract';
        drv.mode = args.m;
        drv.repro_red = false;
        drv.checks_green = false;
        return ok();
      }),
    prove_repro_red: (drv, args) =>
      withMutex(drv, async () => {
        if (args.base_passes) return err('base_already_passes');
        if (!args.head_passes) return err('head_still_fails');
        drv.phase = 'repro_proven_red';
        drv.repro_red = true;
        return ok();
      }),
    verify_task_green: (drv, args) =>
      withMutex(drv, async () => {
        if (drv.mode === 'bugfix' && !drv.repro_red) return err('missing_repro');
        if (!args.all_gates_ok) return err('invalid_transition');
        drv.phase = 'verified_green';
        drv.checks_green = true;
        return ok();
      }),
    finish_task: drv =>
      withMutex(drv, async () => {
        if (drv.phase !== 'verified_green') return err('invalid_transition');
        rmSync(drv.taskFilePath, { force: true });
        drv.phase = 'finished_cleaned';
        return ok();
      }),
  },
  project(drv) {
    return {
      entities: {},
      state: {
        active_present: existsSync(drv.taskFilePath),
        phase: drv.phase,
        mode: drv.mode,
        repro_red: drv.repro_red,
        checks_green: drv.checks_green,
      },
    };
  },
  teardown(drv): void {
    rmSync(drv.tmpDir, { recursive: true, force: true });
  },
});
