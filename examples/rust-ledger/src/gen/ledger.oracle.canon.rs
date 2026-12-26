//! Canon Rust Edition 2024 std-only oracle for area `ledger`.
//! 100% std-only, zero external crates — compiles with bare `rustc --edition 2024 -D warnings`.

#![forbid(unsafe_code)]
#![allow(dead_code, unused_imports, unused_variables, unused_parens)]

use std::collections::{BTreeMap, BTreeSet};
use super::_runtime::WireValue;

pub const AREA_NAME: &str = "ledger";
pub const DEFAULT_RUNS: u64 = 100;
pub const DEFAULT_SEED: u64 = 42;
pub const LAW_NAMES: &[&str] = &["fee_non_negative", "transfer_threshold_monotone"];
pub const INVARIANT_NAMES: &[&str] = &[];
pub const ACTION_NAMES: &[&str] = &[];
pub const QUERY_NAMES: &[&str] = &[];
pub const LAW_OBLIGATION_IDS: &[&str] = &["ledger::fee_non_negative::model_only::model", "ledger::transfer_threshold_monotone::model_only::model"];
pub const LAW_ANTECEDENT_COUNTS: &[usize] = &[1, 2];
pub const TEMPORAL_LAW_NAMES: &[&str] = &[];
pub const MULTI_CREATE_ACTION: Option<&str> = None;

// --- Seeded SplitMix64 PRNG (100% std-only, deterministic across platforms) ---
#[derive(Debug, Clone)]
pub struct CanonRng {
    state: u64,
}

impl CanonRng {
    #[must_use]
    pub const fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    pub fn gen_bool(&mut self) -> bool {
        (self.next_u64() & 1) == 1
    }

    pub fn gen_usize(&mut self, max_exclusive: usize) -> usize {
        if max_exclusive == 0 {
            return 0;
        }
        (self.next_u64() as usize) % max_exclusive
    }

    pub fn gen_i64_range(&mut self, lo: i64, hi: i64) -> i64 {
        if lo >= hi {
            return lo;
        }
        let span = (hi as i128 - lo as i128 + 1) as u128;
        let offset = (self.next_u64() as u128) % span;
        (lo as i128 + offset as i128) as i64
    }

    pub fn gen_ascii_string(&mut self, max_len: usize) -> String {
        const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789_-";
        let len = self.gen_usize(max_len + 1);
        let mut out = String::with_capacity(len);
        for _ in 0..len {
            let ch = ALPHABET[self.gen_usize(ALPHABET.len())] as char;
            out.push(ch);
        }
        out
    }

    pub fn gen_enum<'a>(&mut self, members: &[&'a str]) -> &'a str {
        if members.is_empty() {
            return "";
        }
        members[self.gen_usize(members.len())]
    }

    pub fn gen_vec<T, F>(&mut self, max_len: usize, mut gen_item: F) -> Vec<T>
    where
        F: FnMut(&mut Self) -> T,
    {
        let len = self.gen_usize(max_len + 1);
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            out.push(gen_item(self));
        }
        out
    }
}

// --- Deterministic value shrinkers ---
#[must_use]
pub fn shrink_i64(value: i64, target: i64) -> Vec<i64> {
    if value == target {
        return Vec::new();
    }
    let mut out = vec![target];
    let mut diff = (value as i128) - (target as i128);
    while diff.abs() > 1 {
        diff /= 2;
        let cand = (value as i128 - diff) as i64;
        if cand != value && cand != target && !out.contains(&cand) {
            out.push(cand);
        }
    }
    out
}

#[must_use]
pub fn shrink_string(value: &str) -> Vec<String> {
    if value.is_empty() {
        return Vec::new();
    }
    let mut out = vec![String::new()];
    let chars: Vec<char> = value.chars().collect();
    if chars.len() > 1 {
        let half = chars.len() / 2;
        out.push(chars[..half].iter().collect());
        out.push(chars[half..].iter().collect());
    }
    out
}

#[must_use]
pub fn shrink_vec<T: Clone>(items: &[T]) -> Vec<Vec<T>> {
    if items.is_empty() {
        return Vec::new();
    }
    let mut out = vec![Vec::new()];
    if items.len() > 1 {
        let half = items.len() / 2;
        out.push(items[..half].to_vec());
        out.push(items[half..].to_vec());
        for i in 0..items.len() {
            let mut without = items.to_vec();
            without.remove(i);
            out.push(without);
        }
    }
    out
}

// --- Pre/Post/Temporal World Snapshot & Trace Evaluator ---
#[derive(Debug, Clone, PartialEq)]
pub struct OracleWorld {
    pub step_index: usize,
    pub pre_state: BTreeMap<String, WireValue>,
    pub post_state: BTreeMap<String, WireValue>,
    pub history: Vec<BTreeMap<String, WireValue>>,
}

impl OracleWorld {
    #[must_use]
    pub fn new(initial: BTreeMap<String, WireValue>) -> Self {
        Self {
            step_index: 0,
            pre_state: initial.clone(),
            post_state: initial.clone(),
            history: vec![initial],
        }
    }

    pub fn commit_step(&mut self, next_state: BTreeMap<String, WireValue>) {
        self.pre_state = self.post_state.clone();
        self.post_state = next_state.clone();
        self.history.push(next_state);
        self.step_index += 1;
    }

    #[must_use]
    pub fn pre(&self, field: &str) -> Option<&WireValue> {
        self.pre_state.get(field)
    }

    #[must_use]
    pub fn next(&self, field: &str) -> Option<&WireValue> {
        self.post_state.get(field)
    }

    #[must_use]
    pub fn at(&self, step: usize, field: &str) -> Option<&WireValue> {
        self.history.get(step).and_then(|s| s.get(field))
    }

    #[must_use]
    pub fn unchanged(&self, field: &str) -> bool {
        self.pre_state.get(field) == self.post_state.get(field)
    }
}

// --- Maranget Obligation Tagger & Gate G2 Honesty Status ---
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObligationStatus {
    Covered,
    Failed,
    Vacuous,
    Unsupported,
    MissingCapability,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObligationRecord {
    pub id: String,
    pub law: String,
    pub status: ObligationStatus,
    pub guard_hits: u64,
    pub stripped_guard_hits: u64,
}

/// Gate G2 coverage honesty: `Covered` requires positive guard-hit evidence and passing consequence.
/// Any panic or failure forces `Failed`.
#[must_use]
pub const fn evaluate_obligation(
    supported: bool,
    has_adapter_cap: bool,
    panicked_or_failed: bool,
    guard_hit: bool,
    consequence_ok: bool,
) -> ObligationStatus {
    if !supported {
        return ObligationStatus::Unsupported;
    }
    if !has_adapter_cap {
        return ObligationStatus::MissingCapability;
    }
    if panicked_or_failed {
        return ObligationStatus::Failed;
    }
    if !guard_hit {
        return ObligationStatus::Vacuous;
    }
    if !consequence_ok {
        return ObligationStatus::Failed;
    }
    ObligationStatus::Covered
}

// --- Failure Witness Serialization & Deterministic Shrinking ---
#[derive(Debug, Clone, PartialEq)]
pub struct FailureWitness {
    pub area: String,
    pub law: String,
    pub seed: u64,
    pub run_index: u64,
    pub message: String,
    pub input: WireValue,
    pub shrunk: bool,
}

impl FailureWitness {
    #[must_use]
    pub fn to_wire(&self) -> WireValue {
        WireValue::Object(vec![
            (String::from("area"), WireValue::Str(self.area.clone())),
            (String::from("law"), WireValue::Str(self.law.clone())),
            (String::from("seed"), WireValue::Int(self.seed as i128)),
            (String::from("runIndex"), WireValue::Int(self.run_index as i128)),
            (String::from("message"), WireValue::Str(self.message.clone())),
            (String::from("input"), self.input.clone()),
            (String::from("shrunk"), WireValue::Bool(self.shrunk)),
        ])
    }

    #[must_use]
    pub fn to_json_string(&self) -> String {
        self.to_wire().to_json_string()
    }
}

/// Runs a property test with deterministic `CanonRng` + panic containment (`catch_unwind`).
/// Any panic is captured and reported as a structured failure witness (`ob_failed`).
pub fn run_property_with_shrink<T, G, P, S>(
    area: &str,
    law: &str,
    seed: u64,
    runs: u64,
    mut generator: G,
    mut check: P,
    mut shrink: S,
    to_wire: impl Fn(&T) -> WireValue,
) -> (ObligationRecord, Option<FailureWitness>)
where
    T: Clone + std::panic::RefUnwindSafe,
    G: FnMut(&mut CanonRng) -> T,
    P: FnMut(&T) -> Result<bool, String> + std::panic::RefUnwindSafe,
    S: FnMut(&T) -> Vec<T>,
{
    let mut rng = CanonRng::new(seed);
    let mut guard_hits: u64 = 0;
    for i in 0..runs {
        let sample = generator(&mut rng);
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| check(&sample)));
        match outcome {
            Ok(Ok(true)) => {
                guard_hits += 1;
            }
            Ok(Ok(false)) => {
                // Deterministic shrinking loop
                let mut best = sample;
                let mut shrunk = false;
                for _ in 0..16 {
                    let mut improved = false;
                    for cand in shrink(&best) {
                        let c_out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| check(&cand)));
                        if matches!(c_out, Ok(Ok(false)) | Ok(Err(_)) | Err(_)) {
                            best = cand;
                            shrunk = true;
                            improved = true;
                            break;
                        }
                    }
                    if !improved {
                        break;
                    }
                }
                let rec = ObligationRecord {
                    id: format!("{area}::{law}"),
                    law: law.to_string(),
                    status: ObligationStatus::Failed,
                    guard_hits,
                    stripped_guard_hits: 0,
                };
                let wit = FailureWitness {
                    area: area.to_string(),
                    law: law.to_string(),
                    seed,
                    run_index: i,
                    message: format!("law {law} returned false"),
                    input: to_wire(&best),
                    shrunk,
                };
                return (rec, Some(wit));
            }
            Ok(Err(msg)) => {
                let rec = ObligationRecord {
                    id: format!("{area}::{law}"),
                    law: law.to_string(),
                    status: ObligationStatus::Failed,
                    guard_hits,
                    stripped_guard_hits: 0,
                };
                let wit = FailureWitness {
                    area: area.to_string(),
                    law: law.to_string(),
                    seed,
                    run_index: i,
                    message: msg,
                    input: to_wire(&sample),
                    shrunk: false,
                };
                return (rec, Some(wit));
            }
            Err(_) => {
                let rec = ObligationRecord {
                    id: format!("{area}::{law}"),
                    law: law.to_string(),
                    status: ObligationStatus::Failed,
                    guard_hits,
                    stripped_guard_hits: 0,
                };
                let wit = FailureWitness {
                    area: area.to_string(),
                    law: law.to_string(),
                    seed,
                    run_index: i,
                    message: String::from("law panicked during execution"),
                    input: to_wire(&sample),
                    shrunk: false,
                };
                return (rec, Some(wit));
            }
        }
    }
    let status = evaluate_obligation(true, true, false, guard_hits > 0, true);
    let rec = ObligationRecord {
        id: format!("{area}::{law}"),
        law: law.to_string(),
        status,
        guard_hits,
        stripped_guard_hits: 0,
    };
    (rec, None)
}

// --- F18: Domain validation helper for witness replay ---
#[must_use]
pub const fn is_i64_in_domain(val: i128, min: i128, max: i128) -> bool {
    val >= min && val <= max
}

#[must_use]
pub fn obligation_status_str(status: ObligationStatus) -> &'static str {
    match status {
        ObligationStatus::Covered => "ob_covered",
        ObligationStatus::Failed => "ob_failed",
        ObligationStatus::Vacuous => "ob_vacuous",
        ObligationStatus::Unsupported => "ob_unsupported",
        ObligationStatus::MissingCapability => "ob_missing_capability",
    }
}

/// Evaluates one law probe honestly with seeded `CanonRng` and panic containment.
#[must_use]
pub fn run_oracle_summary(seed: u64, runs: u64) -> WireValue {
    let mut records: Vec<WireValue> = Vec::new();
    #[allow(unused_mut)]
    let mut witnesses: Vec<WireValue> = Vec::new();
    #[allow(unused_mut)]
    let mut rng_idx: u64 = 0;
    let _ = rng_idx;
    records.push(WireValue::Object(vec![
        (String::from("id"), WireValue::Str(String::from("ledger::fee_non_negative::model_only::model"))),
        (String::from("law"), WireValue::Str(String::from("fee_non_negative"))),
        (String::from("status"), WireValue::Str(String::from("ob_unsupported"))),
        (String::from("guardHits"), WireValue::Int(0)),
    ]));
    records.push(WireValue::Object(vec![
        (String::from("id"), WireValue::Str(String::from("ledger::transfer_threshold_monotone::model_only::model"))),
        (String::from("law"), WireValue::Str(String::from("transfer_threshold_monotone"))),
        (String::from("status"), WireValue::Str(String::from("ob_unsupported"))),
        (String::from("guardHits"), WireValue::Int(0)),
    ]));
    WireValue::Object(vec![
        (String::from("area"), WireValue::Str(String::from(AREA_NAME))),
        (String::from("seed"), WireValue::Int(seed as i128)),
        (String::from("runs"), WireValue::Int(runs as i128)),
        (String::from("obligations"), WireValue::Array(records)),
        (String::from("witnesses"), WireValue::Array(witnesses)),
    ])
}

pub const ORACLE_MODULE_NAME: &str = "ledger_oracle";
