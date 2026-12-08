import type { SpecAdapter } from '../../src/core/adapter.ts';
import { isValidTaskContractShape } from '../../src/core/task/resolve.ts';

type CanonResult<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly value: E };
type TaskMode = 'bugfix' | 'feature' | 'refactor';
type TaskLifecyclePhase = 'draft_contract' | 'repro_proven_red' | 'verified_green' | 'finished_cleaned';
type TaskLifecycleError = 'missing_repro' | 'base_already_passes' | 'head_still_fails' | 'invalid_transition';

type TaskActionCall =
  | { readonly action: 'create_contract'; readonly args: { readonly m: TaskMode; readonly has_repro: boolean; readonly has_allow_spec: boolean } }
  | { readonly action: 'prove_repro_red'; readonly args: { readonly base_passes: boolean; readonly head_passes: boolean } }
  | { readonly action: 'verify_task_green'; readonly args: { readonly all_gates_ok: boolean } }
  | { readonly action: 'finish_task'; readonly args: Readonly<Record<string, never>> };

type TaskActionOutcome =
  | { readonly action: 'create_contract'; readonly result: CanonResult<undefined, TaskLifecycleError> }
  | { readonly action: 'prove_repro_red'; readonly result: CanonResult<undefined, TaskLifecycleError> }
  | { readonly action: 'verify_task_green'; readonly result: CanonResult<undefined, TaskLifecycleError> }
  | { readonly action: 'finish_task'; readonly result: CanonResult<undefined, TaskLifecycleError> };

interface TaskDriver {
  active_present: boolean;
  phase: TaskLifecyclePhase;
  mode: TaskMode;
  repro_red: boolean;
  checks_green: boolean;
}

const ok = (): CanonResult<undefined, TaskLifecycleError> => ({ ok: true, value: undefined });
const err = (value: TaskLifecycleError): CanonResult<undefined, TaskLifecycleError> => ({ ok: false, value });

export const taskLifecycleAdapter: SpecAdapter<
  TaskDriver,
  { readonly atoms: Readonly<Record<string, never>>; readonly entities: Readonly<Record<string, never>>; readonly state: TaskDriver },
  TaskActionCall,
  TaskActionOutcome
> = {
  name: 'task_lifecycle',
  async init(): Promise<TaskDriver> {
    return { active_present: false, phase: 'draft_contract', mode: 'bugfix', repro_red: false, checks_green: false };
  },
  async hydrate(state): Promise<TaskDriver> {
    return { ...state.state };
  },
  async step(drv: TaskDriver, call: TaskActionCall): Promise<TaskActionOutcome> {
    switch (call.action) {
      case 'create_contract': {
        if (!isValidTaskContractShape(call.args.m, call.args.has_repro, call.args.has_allow_spec)) {
          return { action: 'create_contract', result: err('missing_repro') };
        }
        drv.active_present = true;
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
        drv.active_present = false;
        drv.phase = 'finished_cleaned';
        return { action: 'finish_task', result: ok() };
      }
    }
  },
  async project(drv: TaskDriver) {
    return { entities: {}, state: { ...drv } };
  },
  async teardown(): Promise<void> {},
};
