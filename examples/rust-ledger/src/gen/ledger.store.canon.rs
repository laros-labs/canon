#![forbid(unsafe_code)]
#![allow(dead_code, unused_imports)]

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use super::_runtime::{CanonDecimal, CanonDuration, CanonInterval, CanonTimestamp, WireValue};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreError {
    Disabled { reason: String },
    Refused { code: String, detail: String },
    DuplicateKey { entity: String, key: String },
    DuplicateUnique { entity: String, index: String, key: String },
    DuplicateEffectWrite { entity: String, handle: String, field: String },
    NotFound { entity: String, handle: String },
    CycleDetected { entity: String, hops: usize },
    UncoveredScan { entity: String },
    TxNotOpen,
    TxAlreadyOpen,
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Disabled { reason } => write!(f, "disabled: {reason}"),
            Self::Refused { code, detail } => write!(f, "refused({code}): {detail}"),
            Self::DuplicateKey { entity, key } => write!(f, "duplicate key on {entity}: {key}"),
            Self::DuplicateUnique { entity, index, key } => write!(f, "duplicate unique {entity}.{index}: {key}"),
            Self::DuplicateEffectWrite { entity, handle, field } => write!(f, "duplicate write to {entity}({handle}).{field}"),
            Self::NotFound { entity, handle } => write!(f, "not found {entity}: {handle}"),
            Self::CycleDetected { entity, hops } => write!(f, "cycle detected in {entity} after {hops} hops"),
            Self::UncoveredScan { entity } => write!(f, "uncovered scan rejected on {entity} (E426)"),
            Self::TxNotOpen => write!(f, "no open transaction"),
            Self::TxAlreadyOpen => write!(f, "transaction already open"),
        }
    }
}

impl std::error::Error for StoreError {}

pub type StoreResult<T> = Result<T, StoreError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreIndexDispatch {
    ByKey,
    ByKeys,
    ByUnique,
    ByIndex,
    ScanAll,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreTraitAccessMode {
    NoAccess,
    ReadOnlyRef,
    ReadWriteBatch,
}

#[must_use]
pub const fn store_trait_access_mode(is_owning_area: bool, is_reads_dep: bool) -> StoreTraitAccessMode {
    if is_owning_area {
        StoreTraitAccessMode::ReadWriteBatch
    } else if is_reads_dep {
        StoreTraitAccessMode::ReadOnlyRef
    } else {
        StoreTraitAccessMode::NoAccess
    }
}

#[must_use]
pub fn resolve_index_dispatch(has_covering_index: bool, kind: &str, has_eq_prefix: bool, has_in_only: bool, scan_all_opt_in: bool) -> StoreResult<StoreIndexDispatch> {
    if !has_covering_index {
        return if scan_all_opt_in {
            Ok(StoreIndexDispatch::ScanAll)
        } else {
            Err(StoreError::UncoveredScan { entity: String::from("query") })
        };
    }
    match kind {
        "key" if has_eq_prefix && !has_in_only => Ok(StoreIndexDispatch::ByKey),
        "key" if !has_eq_prefix && has_in_only => Ok(StoreIndexDispatch::ByKeys),
        "key" => Ok(StoreIndexDispatch::ByIndex),
        "unique" => Ok(StoreIndexDispatch::ByUnique),
        _ => Ok(StoreIndexDispatch::ByIndex),
    }
}

pub const ACYCLIC_MAX_HOPS: usize = 1024;
pub const AREA_NAME: &str = "ledger";
pub const READS_DEPS: &[&str] = &[];
pub const TX_PLAN_USES_CHOOSE: bool = false;
pub const TX_PLAN_CHOOSE_COUNT: usize = 0;
pub const TX_PLAN_SET_OP_COUNT: usize = 0;
pub const TX_PLAN_UNION_PAT_COUNT: usize = 0;
pub const TX_PLAN_ENUM_ORDER_COUNT: usize = 0;

// --- Gate G4: Exhaustive enum subset & exact-set authorization helpers ---
#[must_use]
pub fn auth_in_subset(value: &str, allowed: &[&str]) -> bool {
    allowed.contains(&value)
}

#[must_use]
pub fn auth_exact_set_matches(actual: &BTreeSet<String>, pattern: &[&str]) -> bool {
    if actual.len() != pattern.len() {
        return false;
    }
    pattern.iter().all(|item| actual.contains(*item))
}

// --- F07 / F09: Declaration-order enum set algebra via member ordinals ---
fn enum_ordinal(value: &str, decl_order: &[&str]) -> Option<usize> {
    decl_order.iter().position(|m| *m == value)
}

#[must_use]
pub fn enum_set_to_list(values: &BTreeSet<String>, decl_order: &[&str]) -> Vec<String> {
    let mut items: Vec<(usize, String)> = values
        .iter()
        .filter_map(|v| enum_ordinal(v, decl_order).map(|ord| (ord, v.clone())))
        .collect();
    items.sort_by_key(|(ord, _)| *ord);
    items.into_iter().map(|(_, v)| v).collect()
}

#[must_use]
pub fn enum_set_union(a: &BTreeSet<String>, b: &BTreeSet<String>, decl_order: &[&str]) -> Vec<String> {
    let mut merged: BTreeSet<String> = a.iter().cloned().collect();
    for item in b {
        merged.insert(item.clone());
    }
    enum_set_to_list(&merged, decl_order)
}

#[must_use]
pub fn enum_set_inter(a: &BTreeSet<String>, b: &BTreeSet<String>, decl_order: &[&str]) -> Vec<String> {
    let merged: BTreeSet<String> = a.intersection(b).cloned().collect();
    enum_set_to_list(&merged, decl_order)
}

#[must_use]
pub fn enum_set_diff(a: &BTreeSet<String>, b: &BTreeSet<String>, decl_order: &[&str]) -> Vec<String> {
    let merged: BTreeSet<String> = a.difference(b).cloned().collect();
    enum_set_to_list(&merged, decl_order)
}

// --- F08: Deterministic canonical-order `choose` ---
#[must_use]
pub fn choose_canonical<T, K, F>(domain: &[T], mut pred: F, key_fn: impl Fn(&T) -> K) -> Option<T>
where
    T: Clone + PartialEq,
    K: Ord,
    F: FnMut(&T) -> bool,
{
    let mut candidates: Vec<(K, T)> = Vec::new();
    for item in domain {
        if !pred(item) {
            continue;
        }
        if candidates.iter().any(|(_, existing)| existing == item) {
            continue;
        }
        candidates.push((key_fn(item), item.clone()));
    }
    candidates.sort_by(|(ka, _), (kb, _)| ka.cmp(kb));
    candidates.into_iter().next().map(|(_, v)| v)
}

// --- Acyclic graph traversal check ---
pub fn check_acyclic<F>(start: &str, mut parent_of: F, max_hops: usize) -> StoreResult<()>
where
    F: FnMut(&str) -> Option<String>,
{
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut current = start.to_string();
    let mut hops: usize = 0;
    while let Some(next) = parent_of(&current) {
        if next == start || !seen.insert(next.clone()) {
            return Err(StoreError::CycleDetected { entity: start.to_string(), hops });
        }
        hops += 1;
        if hops > max_hops {
            return Err(StoreError::CycleDetected { entity: start.to_string(), hops });
        }
        current = next;
    }
    Ok(())
}

// --- F06: Named-union field extraction helper (never reads positional args) ---
#[must_use]
pub fn query_union_named_field<'a>(value: &'a WireValue, variant: &str, field: &str) -> Option<&'a WireValue> {
    match value {
        WireValue::Object(entries) => {
            let tag_ok = entries.iter().any(|(k, v)| k == "tag" && matches!(v, WireValue::Str(s) if s == variant));
            if !tag_ok {
                return None;
            }
            entries.iter().find(|(k, _)| k == field).map(|(_, v)| v)
        }
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LedgerState {
}

/// Read-only view of area `ledger` exposed to declared `reads`/`use` dependencies.
pub trait LedgerReadStore {
    fn state(&self) -> LedgerState;
    fn current_seq(&self) -> u64;
}

/// Cross-area read-only handles authorized for `ledger`.
/// Unlisted foreign areas have `StoreTraitAccessMode::NoAccess` and are omitted.
pub struct LedgerReads<'a> {
    pub _marker: std::marker::PhantomData<&'a ()>,
}

#[derive(Debug, Clone)]
pub struct LedgerStoreBatch {
    pub snapshot_state: LedgerState,
    pub staged_state: LedgerState,
    pub state_written_fields: BTreeSet<String>,
    pub snapshot_seq: u64,
    pub staged_seq: u64,
    pub written_fields: BTreeSet<(String, String, String)>,
}

/// Owning area transactional StorePort for `ledger`.
pub trait LedgerStorePort: LedgerReadStore {
    fn begin_tx(&mut self) -> StoreResult<LedgerStoreBatch>;
    fn commit_tx(&mut self, batch: LedgerStoreBatch) -> StoreResult<()>;
    fn rollback_tx(&mut self, batch: LedgerStoreBatch);
}

impl LedgerStoreBatch {
    pub fn next_seq(&mut self) -> u64 {
        self.staged_seq += 1;
        self.staged_seq
    }

    pub fn read_state_pre(&self) -> &LedgerState {
        &self.snapshot_state
    }

}

#[derive(Debug, Clone, Default)]
pub struct InMemoryLedgerStore {
    state: LedgerState,
    seq: u64,
    tx_open: bool,
}

impl InMemoryLedgerStore {
    #[must_use]
    pub fn new(initial_state: LedgerState) -> Self {
        Self {
            state: initial_state,
            seq: 0,
            tx_open: false,
        }
    }

    /// Executes `f` inside an atomic transaction: commits on `Ok`, rolls back all staged writes and `next_seq` on `Err`.
    pub fn run_tx<T, F>(&mut self, f: F) -> StoreResult<T>
    where F: FnOnce(&mut LedgerStoreBatch) -> StoreResult<T> {
        let mut batch = self.begin_tx()?;
        match f(&mut batch) {
            Ok(value) => {
                self.commit_tx(batch)?;
                Ok(value)
            }
            Err(err) => {
                self.rollback_tx(batch);
                Err(err)
            }
        }
    }
}

impl LedgerReadStore for InMemoryLedgerStore {
    fn state(&self) -> LedgerState {
        self.state.clone()
    }
    fn current_seq(&self) -> u64 {
        self.seq
    }
}

impl LedgerStorePort for InMemoryLedgerStore {
    fn begin_tx(&mut self) -> StoreResult<LedgerStoreBatch> {
        if self.tx_open {
            return Err(StoreError::TxAlreadyOpen);
        }
        self.tx_open = true;
        Ok(LedgerStoreBatch {
            snapshot_state: self.state.clone(),
            staged_state: self.state.clone(),
            state_written_fields: BTreeSet::new(),
            snapshot_seq: self.seq,
            staged_seq: self.seq,
            written_fields: BTreeSet::new(),
        })
    }

    fn commit_tx(&mut self, batch: LedgerStoreBatch) -> StoreResult<()> {
        if !self.tx_open {
            return Err(StoreError::TxNotOpen);
        }
        self.state = batch.staged_state;
        self.seq = batch.staged_seq;
        self.tx_open = false;
        Ok(())
    }

    fn rollback_tx(&mut self, _batch: LedgerStoreBatch) {
        self.tx_open = false;
    }
}
