/**
 * Emits conditional `GhostWitnesses<Driver>`, `<AreaPascal>SpecAdapterHooks<Driver>`,
 * `<AreaPascal>SpecAdapter<Driver>`, and `create_<area>_spec_adapter(hooks)` enforcing
 * `E506` strictly before `E509`, refused-outcome empty creation queue checks, and `E510` capabilities.
 */

import { rsAdapterReplayPolicy, rsAdapterStepVerdict } from '../canon_rust.rules.canon.ts';
import type { RsAdapterStepVerdict } from '../canon_rust.types.canon.ts';
import type { AdapterAreaPlan } from './adapter-plan.ts';
import { emitAdapterHandleTracker } from './adapter-tracker.ts';

/** Validates whether an adapter plan supports deterministic fresh-world double replay. */
export function isAdapterReplayReady(hasInit: boolean, hasTeardown: boolean): boolean {
  return rsAdapterReplayPolicy(hasInit, hasTeardown) === 'rs_replay_ready';
}

/** Evaluates an adapter step verdict using `rsAdapterStepVerdict` (`E506` strictly before `E509`). */
export function evaluateAdapterStep(
  outcomeMatches: boolean,
  isRefused: boolean,
  hasCreates: boolean,
  queueMatches: boolean,
  projectionMatches: boolean,
): RsAdapterStepVerdict {
  return rsAdapterStepVerdict(outcomeMatches, isRefused, hasCreates, queueMatches, projectionMatches);
}

function emitAdapterErrorAndCapabilities(): string[] {
  return [
    '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
    'pub struct AdapterCapabilities {',
    '    pub hydrate: bool,',
    '    pub query: bool,',
    '    pub concurrency: bool,',
    '}',
    '',
    'impl Default for AdapterCapabilities {',
    '    fn default() -> Self {',
    '        Self { hydrate: false, query: false, concurrency: false }',
    '    }',
    '}',
    '',
    '#[derive(Debug, Clone, PartialEq, Eq)]',
    'pub enum AdapterStepVerdict {',
    '    Ok,',
    '    OutcomeE506 { detail: String },',
    '    HandleE509 { detail: String },',
    '    ProjectionE506 { detail: String },',
    '    CapabilityE510 { detail: String },',
    '}',
    '',
    'impl AdapterStepVerdict {',
    '    #[must_use]',
    '    pub const fn is_ok(&self) -> bool {',
    '        matches!(self, Self::Ok)',
    '    }',
    '',
    '    #[must_use]',
    '    pub const fn code(&self) -> Option<&\'static str> {',
    '        match self {',
    '            Self::Ok => None,',
    '            Self::OutcomeE506 { .. } | Self::ProjectionE506 { .. } => Some("E506"),',
    '            Self::HandleE509 { .. } => Some("E509"),',
    '            Self::CapabilityE510 { .. } => Some("E510"),',
    '        }',
    '    }',
    '}',
    '',
    '/// Enforces `E506` outcome mismatch strictly before `E509` handle queue verification,',
    '/// rejects `created()` calls on refused outcomes with `E509`, and checks projection after handle binding.',
    '#[must_use]',
    'pub fn verify_adapter_step(',
    '    outcome_matches: bool,',
    '    is_refused: bool,',
    '    actual_created: &[(String, String)],',
    '    expected_created: &[(String, String)],',
    '    projection_matches: bool,',
    ') -> AdapterStepVerdict {',
    '    if !outcome_matches {',
    '        return AdapterStepVerdict::OutcomeE506 {',
    '            detail: String::from("action outcome did not match spec"),',
    '        };',
    '    }',
    '    if is_refused {',
    '        if !actual_created.is_empty() {',
    '            return AdapterStepVerdict::HandleE509 {',
    '                detail: String::from("refused action must not record created() handles"),',
    '            };',
    '        }',
    '        if !projection_matches {',
    '            return AdapterStepVerdict::ProjectionE506 {',
    '                detail: String::from("post-refusal state projection did not match spec"),',
    '            };',
    '        }',
    '        return AdapterStepVerdict::Ok;',
    '    }',
    '    if actual_created != expected_created {',
    '        return AdapterStepVerdict::HandleE509 {',
    '            detail: format!("created handle queue mismatch: got {actual_created:?}, expected {expected_created:?}"),',
    '        };',
    '    }',
    '    if !projection_matches {',
    '        return AdapterStepVerdict::ProjectionE506 {',
    '            detail: String::from("post-step state projection did not match spec"),',
    '        };',
    '    }',
    '    AdapterStepVerdict::Ok',
    '}',
    '',
    '/// Enforces `E510` capability checks before running `hydrate` or `project`.',
    '#[must_use]',
    'pub fn verify_adapter_capabilities(',
    '    needs_project: bool,',
    '    has_project: bool,',
    '    needs_hydrate: bool,',
    '    has_hydrate: bool,',
    ') -> AdapterStepVerdict {',
    '    if needs_project && !has_project {',
    '        return AdapterStepVerdict::CapabilityE510 {',
    '            detail: String::from("adapter missing required project capability"),',
    '        };',
    '    }',
    '    if needs_hydrate && !has_hydrate {',
    '        return AdapterStepVerdict::CapabilityE510 {',
    '            detail: String::from("adapter missing required hydrate capability"),',
    '        };',
    '    }',
    '    AdapterStepVerdict::Ok',
    '}',
    '',
  ];
}

export function emitRustAdapterModule(plan: AdapterAreaPlan): string {
  const hooksName = `${plan.pascal}SpecAdapterHooks`;
  const adapterName = `${plan.pascal}SpecAdapter`;
  const factoryFn = `create_${plan.modName}_spec_adapter`;

  const lines: string[] = [
    '#![forbid(unsafe_code)]',
    '#![allow(dead_code, unused_imports)]',
    '',
    'use std::collections::{BTreeMap, BTreeSet};',
    'use super::_runtime::WireValue;',
    '',
    `pub const AREA_NAME: &str = ${JSON.stringify(plan.areaName)};`,
    `pub const HAS_GHOST_ENTITY: bool = ${plan.hasGhostEntity};`,
    `pub const HAS_GHOST_STATE: bool = ${plan.hasGhostState};`,
    `pub const HAS_ANY_GHOST: bool = ${plan.hasAnyGhost};`,
    `pub const ACTION_NAMES: &[&str] = &[${plan.actions.map(a => JSON.stringify(a.name)).join(', ')}];`,
    `pub const QUERY_NAMES: &[&str] = &[${plan.queries.map(q => JSON.stringify(q.name)).join(', ')}];`,
    `pub const FALLIBLE_ACTIONS: &[&str] = &[${plan.fallibleActions.map(n => JSON.stringify(n)).join(', ')}];`,
    `pub const FALLIBLE_QUERIES: &[&str] = &[${plan.fallibleQueries.map(n => JSON.stringify(n)).join(', ')}];`,
    '',
  ];

  lines.push(...emitAdapterHandleTracker());
  lines.push(...emitAdapterErrorAndCapabilities());

  // Conditional GhostWitnesses trait: emitted & required IFF hasGhostEntity || hasGhostState!
  if (plan.hasAnyGhost) {
    lines.push(
      `/// Required ghost witness provider for area \`${plan.areaName}\``,
      `/// (emitted because has_ghost_entity=${plan.hasGhostEntity}, has_ghost_state=${plan.hasGhostState}).`,
      'pub trait GhostWitnesses<Driver> {',
      '    fn read_ghosts(&self, driver: &Driver, handles: &HandleTracker) -> WireValue;',
      '}',
      '',
    );
  }

  lines.push(
    `pub struct ${hooksName}<Driver> {`,
    '    pub name: String,',
    '    pub init: Box<dyn Fn(&WireValue) -> Driver>,',
    '    pub apply: Box<dyn Fn(&mut Driver, &str, &WireValue, &mut HandleTracker) -> WireValue>,',
    '    pub project: Box<dyn Fn(&Driver, &HandleTracker) -> WireValue>,',
  );
  if (plan.hasAnyGhost) {
    lines.push('    pub ghost_witnesses: Box<dyn GhostWitnesses<Driver>>,');
  }
  lines.push(
    '    pub hydrate: Option<Box<dyn Fn(&mut Driver, &WireValue, &mut HandleTracker) -> Result<(), String>>>,',
    '    pub query: Option<Box<dyn Fn(&Driver, &str, &WireValue, &HandleTracker) -> WireValue>>,',
    '    pub teardown: Option<Box<dyn Fn(Driver)>>,',
    '    pub capabilities: AdapterCapabilities,',
    '}',
    '',
    `pub struct ${adapterName}<Driver> {`,
    `    pub hooks: ${hooksName}<Driver>,`,
    '    pub handles: HandleTracker,',
    '}',
    '',
    `impl<Driver> ${adapterName}<Driver> {`,
    '    #[must_use]',
    '    pub fn capabilities(&self) -> AdapterCapabilities {',
    '        self.hooks.capabilities',
    '    }',
    '',
    '    #[must_use]',
    '    pub fn check_capabilities(&self, needs_project: bool, needs_hydrate: bool) -> AdapterStepVerdict {',
    '        let has_hydrate = self.hooks.hydrate.is_some() && self.hooks.capabilities.hydrate;',
    '        verify_adapter_capabilities(needs_project, true, needs_hydrate, has_hydrate)',
    '    }',
    '',
    '    pub fn init_world(&mut self, atoms: &WireValue) -> Driver {',
    '        self.handles = HandleTracker::new();',
    '        (self.hooks.init)(atoms)',
    '    }',
    '',
    '    pub fn hydrate_world(&mut self, driver: &mut Driver, snapshot: &WireValue) -> Result<(), AdapterStepVerdict> {',
    '        let cap = self.check_capabilities(false, true);',
    '        if !cap.is_ok() {',
    '            return Err(cap);',
    '        }',
    '        let hydrate_fn = self.hooks.hydrate.as_ref().expect("checked hydrate");',
    '        hydrate_fn(driver, snapshot, &mut self.handles)',
    '            .map_err(|detail| AdapterStepVerdict::ProjectionE506 { detail })',
    '    }',
    '',
    '    pub fn apply_step(&mut self, driver: &mut Driver, action: &str, args: &WireValue) -> (WireValue, Vec<(String, String)>) {',
    '        let result = (self.hooks.apply)(driver, action, args, &mut self.handles);',
    '        let created = self.handles.drain_created();',
    '        (result, created)',
    '    }',
    '',
    '    #[must_use]',
    '    pub fn project_world(&self, driver: &Driver) -> WireValue {',
    '        let physical = (self.hooks.project)(driver, &self.handles);',
  );

  if (plan.hasAnyGhost) {
    lines.push(
      '        let ghosts = self.hooks.ghost_witnesses.read_ghosts(driver, &self.handles);',
      '        match (physical, ghosts) {',
      '            (WireValue::Object(mut p), WireValue::Object(g)) => {',
      '                for (k, v) in g {',
      '                    p.push((k, v));',
      '                }',
      '                WireValue::Object(p)',
      '            }',
      '            (p, _) => p,',
      '        }',
    );
  } else {
    lines.push('        physical');
  }

  lines.push(
    '    }',
    '',
    '    pub fn run_query(&self, driver: &Driver, query_name: &str, args: &WireValue) -> Result<WireValue, AdapterStepVerdict> {',
    '        match &self.hooks.query {',
    '            Some(q) => Ok(q(driver, query_name, args, &self.handles)),',
    '            None => Err(AdapterStepVerdict::CapabilityE510 {',
    '                detail: String::from("adapter missing required query capability"),',
    '            }),',
    '        }',
    '    }',
    '',
    '    pub fn teardown_world(&self, driver: Driver) {',
    '        if let Some(td) = &self.hooks.teardown {',
    '            td(driver);',
    '        }',
    '    }',
    '',
    '    #[must_use]',
    '    pub fn verify_step(',
    '        &self,',
    '        outcome_matches: bool,',
    '        is_refused: bool,',
    '        actual_created: &[(String, String)],',
    '        expected_created: &[(String, String)],',
    '        projection_matches: bool,',
    '    ) -> AdapterStepVerdict {',
    '        verify_adapter_step(outcome_matches, is_refused, actual_created, expected_created, projection_matches)',
    '    }',
    '}',
    '',
    `#[must_use]`,
    `pub fn ${factoryFn}<Driver>(hooks: ${hooksName}<Driver>) -> ${adapterName}<Driver> {`,
    `    ${adapterName} {`,
    '        hooks,',
    '        handles: HandleTracker::new(),',
    '    }',
    '}',
    '',
  );

  return lines.join('\n');
}
