#![forbid(unsafe_code)]
#![allow(dead_code, unused_imports)]

use std::collections::{BTreeMap, BTreeSet};
use super::_runtime::WireValue;

pub const AREA_NAME: &str = "ledger";
pub const HAS_GHOST_ENTITY: bool = false;
pub const HAS_GHOST_STATE: bool = false;
pub const HAS_ANY_GHOST: bool = false;
pub const ACTION_NAMES: &[&str] = &[];
pub const QUERY_NAMES: &[&str] = &[];
pub const FALLIBLE_ACTIONS: &[&str] = &[];
pub const FALLIBLE_QUERIES: &[&str] = &[];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdapterChannel {
    Init,
    Hydrate,
    Apply,
    Query,
    Projection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjKeyClass {
    DbId,
    Handle,
    Unknown,
    Ambiguous,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjBatchError {
    UnknownId { kind: String, raw_key: String },
    AmbiguousKey { kind: String, raw_key: String },
    DuplicateCanonicalHandle { kind: String, handle: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemapShape {
    Plain,
    EntityRef(&'static str),
    Option(Box<RemapShape>),
    Result { ok: Box<RemapShape>, err: Box<RemapShape> },
    List(Box<RemapShape>),
    Map(Box<RemapShape>),
    Tuple(Vec<RemapShape>),
    Record(Vec<(&'static str, RemapShape)>),
}

#[derive(Debug, Clone, Default)]
pub struct HandleTracker {
    spec_to_real: BTreeMap<String, String>,
    real_to_spec: BTreeMap<(String, String), String>,
    cursors: BTreeMap<String, u64>,
    created_queue: Vec<(String, String)>,
}

impl HandleTracker {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn bind(&mut self, handle: &str, real_id: &str) {
        let kind = handle.split_once('#').map(|(k, _)| k).unwrap_or(handle);
        self.spec_to_real.insert(handle.to_string(), real_id.to_string());
        self.real_to_spec.insert((kind.to_string(), real_id.to_string()), handle.to_string());
    }

    #[must_use]
    pub fn to_real(&self, handle: &str) -> Option<&str> {
        self.spec_to_real.get(handle).map(String::as_str)
    }

    #[must_use]
    pub fn to_spec(&self, kind: &str, real_id: &str) -> Option<&str> {
        self.real_to_spec.get(&(kind.to_string(), real_id.to_string())).map(String::as_str)
    }

    pub fn created(&mut self, kind: &str, real_id: &str) -> String {
        let next = self.cursors.entry(kind.to_string()).or_insert(0);
        *next += 1;
        let handle = format!("{kind}#{next}");
        self.bind(&handle, real_id);
        self.created_queue.push((kind.to_string(), handle.clone()));
        handle
    }

    pub fn drain_created(&mut self) -> Vec<(String, String)> {
        std::mem::take(&mut self.created_queue)
    }

    #[must_use]
    pub fn has_pending_creates(&self) -> bool {
        !self.created_queue.is_empty()
    }

    /// Auto-binds imported entity atoms if not yet mapped.
    pub fn auto_bind_atoms(&mut self, atoms: &[(String, Vec<String>)]) {
        for (_kind, handles) in atoms {
            for h in handles {
                if !self.spec_to_real.contains_key(h) {
                    self.bind(h, h);
                }
            }
        }
    }

    /// F02: Classifies a raw projection key for an entity kind.
    /// A key matching BOTH a mapped DB ID and a distinct canonical handle is `Ambiguous`.
    #[must_use]
    pub fn classify_projection_key(&self, kind: &str, raw_key: &str) -> (ProjKeyClass, Option<String>) {
        let by_db = self.to_spec(kind, raw_key).map(str::to_string);
        let by_handle = self.spec_to_real.contains_key(raw_key).then(|| raw_key.to_string());
        match (by_db, by_handle) {
            (Some(db_h), Some(h)) if db_h != h => (ProjKeyClass::Ambiguous, None),
            (Some(db_h), Some(_)) => (ProjKeyClass::Handle, Some(db_h)),
            (None, Some(h)) => (ProjKeyClass::Handle, Some(h)),
            (Some(db_h), None) => (ProjKeyClass::DbId, Some(db_h)),
            (None, None) => (ProjKeyClass::Unknown, None),
        }
    }

    /// F02: Pre-`BTreeMap` order-independent projection validator.
    /// Rejects ambiguous keys, unknown IDs, and DB-ID/handle collisions within one entity kind
    /// regardless of arrival order, while allowing equal raw DB IDs across distinct entity kinds.
    pub fn validate_and_map_projection(
        &self,
        kind: &str,
        entries: &[(String, WireValue)],
    ) -> Result<BTreeMap<String, WireValue>, ProjBatchError> {
        let mut seen_canonical: BTreeSet<String> = BTreeSet::new();
        let mut mapped: BTreeMap<String, WireValue> = BTreeMap::new();
        for (raw_key, val) in entries {
            let (cls, canonical_opt) = self.classify_projection_key(kind, raw_key);
            let canonical = match cls {
                ProjKeyClass::Ambiguous => {
                    return Err(ProjBatchError::AmbiguousKey {
                        kind: kind.to_string(),
                        raw_key: raw_key.clone(),
                    });
                }
                ProjKeyClass::Unknown => {
                    return Err(ProjBatchError::UnknownId {
                        kind: kind.to_string(),
                        raw_key: raw_key.clone(),
                    });
                }
                ProjKeyClass::DbId | ProjKeyClass::Handle => canonical_opt.expect("classified handle"),
            };
            if !seen_canonical.insert(canonical.clone()) {
                return Err(ProjBatchError::DuplicateCanonicalHandle {
                    kind: kind.to_string(),
                    handle: canonical,
                });
            }
            mapped.insert(canonical, val.clone());
        }
        Ok(mapped)
    }

    /// F10: Type-directed `WireValue` remapping across all 5 protocol channels.
    /// Plain `String` values are ALWAYS preserved verbatim even when spelling matches a mapped DB ID.
    #[must_use]
    pub fn remap_wire_value(&self, _channel: AdapterChannel, shape: &RemapShape, value: &WireValue, to_spec: bool) -> WireValue {
        match shape {
            RemapShape::Plain => value.clone(),
            RemapShape::EntityRef(kind) => match value {
                WireValue::Str(s) => {
                    let mapped = if to_spec {
                        self.to_spec(kind, s)
                    } else {
                        self.to_real(s)
                    };
                    WireValue::Str(mapped.unwrap_or(s).to_string())
                }
                other => other.clone(),
            },
            RemapShape::Option(inner) => match value {
                WireValue::Null => WireValue::Null,
                other => self.remap_wire_value(_channel, inner, other, to_spec),
            },
            RemapShape::Result { ok, err } => match value {
                WireValue::Object(entries) => {
                    let is_ok = entries.iter().any(|(k, v)| k == "ok" && matches!(v, WireValue::Bool(true)));
                    let payload_shape = if is_ok { ok } else { err };
                    WireValue::Object(
                        entries
                            .iter()
                            .map(|(k, v)| {
                                if k == "value" {
                                    (k.clone(), self.remap_wire_value(_channel, payload_shape, v, to_spec))
                                } else {
                                    (k.clone(), v.clone())
                                }
                            })
                            .collect(),
                    )
                }
                other => other.clone(),
            },
            RemapShape::List(inner) => match value {
                WireValue::Array(items) => {
                    WireValue::Array(items.iter().map(|it| self.remap_wire_value(_channel, inner, it, to_spec)).collect())
                }
                other => other.clone(),
            },
            RemapShape::Map(inner) => match value {
                WireValue::Object(entries) => WireValue::Object(
                    entries
                        .iter()
                        .map(|(k, v)| (k.clone(), self.remap_wire_value(_channel, inner, v, to_spec)))
                        .collect(),
                ),
                other => other.clone(),
            },
            RemapShape::Tuple(shapes) => match value {
                WireValue::Array(items) => WireValue::Array(
                    items
                        .iter()
                        .enumerate()
                        .map(|(i, it)| {
                            if let Some(sh) = shapes.get(i) {
                                self.remap_wire_value(_channel, sh, it, to_spec)
                            } else {
                                it.clone()
                            }
                        })
                        .collect(),
                ),
                other => other.clone(),
            },
            RemapShape::Record(fields) => match value {
                WireValue::Object(entries) => WireValue::Object(
                    entries
                        .iter()
                        .map(|(k, v)| {
                            if let Some((_, sh)) = fields.iter().find(|(fk, _)| *fk == k.as_str()) {
                                (k.clone(), self.remap_wire_value(_channel, sh, v, to_spec))
                            } else {
                                (k.clone(), v.clone())
                            }
                        })
                        .collect(),
                ),
                other => other.clone(),
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdapterCapabilities {
    pub hydrate: bool,
    pub query: bool,
    pub concurrency: bool,
}

impl Default for AdapterCapabilities {
    fn default() -> Self {
        Self { hydrate: false, query: false, concurrency: false }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdapterStepVerdict {
    Ok,
    OutcomeE506 { detail: String },
    HandleE509 { detail: String },
    ProjectionE506 { detail: String },
    CapabilityE510 { detail: String },
}

impl AdapterStepVerdict {
    #[must_use]
    pub const fn is_ok(&self) -> bool {
        matches!(self, Self::Ok)
    }

    #[must_use]
    pub const fn code(&self) -> Option<&'static str> {
        match self {
            Self::Ok => None,
            Self::OutcomeE506 { .. } | Self::ProjectionE506 { .. } => Some("E506"),
            Self::HandleE509 { .. } => Some("E509"),
            Self::CapabilityE510 { .. } => Some("E510"),
        }
    }
}

/// Enforces `E506` outcome mismatch strictly before `E509` handle queue verification,
/// rejects `created()` calls on refused outcomes with `E509`, and checks projection after handle binding.
#[must_use]
pub fn verify_adapter_step(
    outcome_matches: bool,
    is_refused: bool,
    actual_created: &[(String, String)],
    expected_created: &[(String, String)],
    projection_matches: bool,
) -> AdapterStepVerdict {
    if !outcome_matches {
        return AdapterStepVerdict::OutcomeE506 {
            detail: String::from("action outcome did not match spec"),
        };
    }
    if is_refused {
        if !actual_created.is_empty() {
            return AdapterStepVerdict::HandleE509 {
                detail: String::from("refused action must not record created() handles"),
            };
        }
        if !projection_matches {
            return AdapterStepVerdict::ProjectionE506 {
                detail: String::from("post-refusal state projection did not match spec"),
            };
        }
        return AdapterStepVerdict::Ok;
    }
    if actual_created != expected_created {
        return AdapterStepVerdict::HandleE509 {
            detail: format!("created handle queue mismatch: got {actual_created:?}, expected {expected_created:?}"),
        };
    }
    if !projection_matches {
        return AdapterStepVerdict::ProjectionE506 {
            detail: String::from("post-step state projection did not match spec"),
        };
    }
    AdapterStepVerdict::Ok
}

/// Enforces `E510` capability checks before running `hydrate` or `project`.
#[must_use]
pub fn verify_adapter_capabilities(
    needs_project: bool,
    has_project: bool,
    needs_hydrate: bool,
    has_hydrate: bool,
) -> AdapterStepVerdict {
    if needs_project && !has_project {
        return AdapterStepVerdict::CapabilityE510 {
            detail: String::from("adapter missing required project capability"),
        };
    }
    if needs_hydrate && !has_hydrate {
        return AdapterStepVerdict::CapabilityE510 {
            detail: String::from("adapter missing required hydrate capability"),
        };
    }
    AdapterStepVerdict::Ok
}

pub struct LedgerSpecAdapterHooks<Driver> {
    pub name: String,
    pub init: Box<dyn Fn(&WireValue) -> Driver>,
    pub apply: Box<dyn Fn(&mut Driver, &str, &WireValue, &mut HandleTracker) -> WireValue>,
    pub project: Box<dyn Fn(&Driver, &HandleTracker) -> WireValue>,
    pub hydrate: Option<Box<dyn Fn(&mut Driver, &WireValue, &mut HandleTracker) -> Result<(), String>>>,
    pub query: Option<Box<dyn Fn(&Driver, &str, &WireValue, &HandleTracker) -> WireValue>>,
    pub teardown: Option<Box<dyn Fn(Driver)>>,
    pub capabilities: AdapterCapabilities,
}

pub struct LedgerSpecAdapter<Driver> {
    pub hooks: LedgerSpecAdapterHooks<Driver>,
    pub handles: HandleTracker,
}

impl<Driver> LedgerSpecAdapter<Driver> {
    #[must_use]
    pub fn capabilities(&self) -> AdapterCapabilities {
        self.hooks.capabilities
    }

    #[must_use]
    pub fn check_capabilities(&self, needs_project: bool, needs_hydrate: bool) -> AdapterStepVerdict {
        let has_hydrate = self.hooks.hydrate.is_some() && self.hooks.capabilities.hydrate;
        verify_adapter_capabilities(needs_project, true, needs_hydrate, has_hydrate)
    }

    pub fn init_world(&mut self, atoms: &WireValue) -> Driver {
        self.handles = HandleTracker::new();
        (self.hooks.init)(atoms)
    }

    pub fn hydrate_world(&mut self, driver: &mut Driver, snapshot: &WireValue) -> Result<(), AdapterStepVerdict> {
        let cap = self.check_capabilities(false, true);
        if !cap.is_ok() {
            return Err(cap);
        }
        let hydrate_fn = self.hooks.hydrate.as_ref().expect("checked hydrate");
        hydrate_fn(driver, snapshot, &mut self.handles)
            .map_err(|detail| AdapterStepVerdict::ProjectionE506 { detail })
    }

    pub fn apply_step(&mut self, driver: &mut Driver, action: &str, args: &WireValue) -> (WireValue, Vec<(String, String)>) {
        let result = (self.hooks.apply)(driver, action, args, &mut self.handles);
        let created = self.handles.drain_created();
        (result, created)
    }

    #[must_use]
    pub fn project_world(&self, driver: &Driver) -> WireValue {
        let physical = (self.hooks.project)(driver, &self.handles);
        physical
    }

    pub fn run_query(&self, driver: &Driver, query_name: &str, args: &WireValue) -> Result<WireValue, AdapterStepVerdict> {
        match &self.hooks.query {
            Some(q) => Ok(q(driver, query_name, args, &self.handles)),
            None => Err(AdapterStepVerdict::CapabilityE510 {
                detail: String::from("adapter missing required query capability"),
            }),
        }
    }

    pub fn teardown_world(&self, driver: Driver) {
        if let Some(td) = &self.hooks.teardown {
            td(driver);
        }
    }

    #[must_use]
    pub fn verify_step(
        &self,
        outcome_matches: bool,
        is_refused: bool,
        actual_created: &[(String, String)],
        expected_created: &[(String, String)],
        projection_matches: bool,
    ) -> AdapterStepVerdict {
        verify_adapter_step(outcome_matches, is_refused, actual_created, expected_created, projection_matches)
    }
}

#[must_use]
pub fn create_ledger_spec_adapter<Driver>(hooks: LedgerSpecAdapterHooks<Driver>) -> LedgerSpecAdapter<Driver> {
    LedgerSpecAdapter {
        hooks,
        handles: HandleTracker::new(),
    }
}
