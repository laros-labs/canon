import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpecAdapter } from '../../src/core/adapter.ts';
import { isValidTaskContractShape, parseTaskContract } from '../../src/core/task/index.ts';

type CanonResult<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly value: E };
type TaskMode = 'bugfix' | 'feature' | 'refactor';
type TaskLifecyclePhase = 'draft_contract' | 'repro_proven_red' | 'verified_green' | 'finished_cleaned';
type TaskLifecycleError = 'missing_repro' | 'base_already_passes' | 'head_still_fails' | 'invalid_transition';

type TaskActionCall =
  | {
      readonly action: 'create_contract';
      readonly args: { readonly m: TaskMode; readonly has_repro: boolean; readonly has_allow_spec: boolean };
    }
  | { readonly action: 'prove_repro_red'; readonly args: { readonly base_passes: boolean; readonly head_passes: boolean } }
  | { readonly action: 'verify_task_green'; readonly args: { readonly all_gates_ok: boolean } }
  | { readonly action: 'finish_task'; readonly args: Readonly<Record<string, never>> };

type TaskActionOutcome =
  | { readonly action: 'create_contract'; readonly result: CanonResult<undefined, TaskLifecycleError> }
  | { readonly action: 'prove_repro_red'; readonly result: CanonResult<undefined, TaskLifecycleError> }
  | { readonly action: 'verify_task_green'; readonly result: CanonResult<undefined, TaskLifecycleError> }
  | { readonly action: 'finish_task'; readonly result: CanonResult<undefined, TaskLifecycleError> };

interface TaskDriver {
  readonly tmpDir: string;
  readonly taskFilePath: string;
  phase: TaskLifecyclePhase;
  mode: TaskMode;
  repro_red: boolean;
  checks_green: boolean;
  lock: Promise<void>;
}

const ok = (): CanonResult<undefined, TaskLifecycleError> => ({ ok: true, value: undefined });
const err = (value: TaskLifecycleError): CanonResult<undefined, TaskLifecycleError> => ({ ok: false, value });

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

export const taskLifecycleAdapter: SpecAdapter<
  TaskDriver,
  {
    readonly atoms: Readonly<Record<string, never>>;
    readonly entities: Readonly<Record<string, never>>;
    readonly state: {
      readonly active_present: boolean;
      readonly phase: TaskLifecyclePhase;
      readonly mode: TaskMode;
      readonly repro_red: boolean;
      readonly checks_green: boolean;
    };
  },
  TaskActionCall,
  TaskActionOutcome
> = {
  name: 'task_lifecycle',
  async init(): Promise<TaskDriver> {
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
  async hydrate(state): Promise<TaskDriver> {
    const tmpDir = mkdtempSync(join(tmpdir(), 'canon-task-life-hyd-'));
    mkdirSync(join(tmpDir, '.canon'), { recursive: true });
    const taskFilePath = join(tmpDir, '.canon', 'task.canon');
    if (state.state.active_present) {
      writeFileSync(taskFilePath, renderContract(state.state.mode, state.state.mode === 'bugfix', state.state.mode !== 'refactor'), 'utf8');
    }
    return {
      tmpDir,
      taskFilePath,
      phase: state.state.phase,
      mode: state.state.mode,
      repro_red: state.state.repro_red,
      checks_green: state.state.checks_green,
      lock: Promise.resolve(),
    };
  },
  async step(drv: TaskDriver, call: TaskActionCall): Promise<TaskActionOutcome> {
    return withMutex(drv, async () => {
      switch (call.action) {
        case 'create_contract': {
          const text = renderContract(call.args.m, call.args.has_repro, call.args.has_allow_spec);
          const parsed = parseTaskContract(text, '.canon/task.canon');
          const shapeOk = isValidTaskContractShape(call.args.m, call.args.has_repro, call.args.has_allow_spec);
          if (!shapeOk || parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
            return { action: 'create_contract', result: err('missing_repro') };
          }
          writeFileSync(drv.taskFilePath, text, 'utf8');
          drv.phase = 'draft_contract';
          drv.mode = call.args.m;
          drv.repro_red = false;
          drv.checks_green = false;
          return { action: 'create_contract', result: ok() };
        }
        case 'prove_repro_red': {
          if (call.args.base_passes) return { action: 'prove_repro_red', result: err('base_already_passes') };
          if (!call.args.head_passes) return { action: 'prove_repro_red', result: err('head_still_fails') };
          drv.phase = 'repro_proven_red';
          drv.repro_red = true;
          return { action: 'prove_repro_red', result: ok() };
        }
        case 'verify_task_green': {
          if (drv.mode === 'bugfix' && !drv.repro_red) return { action: 'verify_task_green', result: err('missing_repro') };
          if (!call.args.all_gates_ok) return { action: 'verify_task_green', result: err('invalid_transition') };
          drv.phase = 'verified_green';
          drv.checks_green = true;
          return { action: 'verify_task_green', result: ok() };
        }
        case 'finish_task': {
          if (drv.phase !== 'verified_green') return { action: 'finish_task', result: err('invalid_transition') };
          rmSync(drv.taskFilePath, { force: true });
          drv.phase = 'finished_cleaned';
          return { action: 'finish_task', result: ok() };
        }
      }
    });
  },
  async project(drv: TaskDriver) {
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
  async teardown(drv: TaskDriver): Promise<void> {
    rmSync(drv.tmpDir, { recursive: true, force: true });
  },
};
