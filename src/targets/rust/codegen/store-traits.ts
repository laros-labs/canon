/**
 * Emits the `std`-only Edition 2024 `<AreaPascal>ReadStore`, `<AreaPascal>StorePort`,
 * `<AreaPascal>StoreBatch` staging buffer, authorization helpers (Gate G4),
 * contextual index dispatch metadata, F06 named-union query helpers, and
 * F07/F09 declaration-order enum set algebra into `<area>.store.canon.rs`.
 */

import type { StoreAreaPlan, StoreEntityPlan } from './store-context.ts';
import { toPascal, toSnake } from './store-context.ts';

function entityStructDef(ent: StoreEntityPlan): string[] {
  const hasWire = ent.fields.some(f => f.rsType.includes('WireValue'));
  const lines = [
    hasWire ? '#[derive(Debug, Clone, PartialEq)]' : '#[derive(Debug, Clone, PartialEq, Eq)]',
    `pub struct ${ent.pascal}Row {`,
    '    pub handle: String,',
  ];
  for (const f of ent.fields) {
    lines.push(`    pub ${f.rsName}: ${f.rsType},`);
  }
  lines.push('}', '');
  return lines;
}

function emitStoreErrorsAndEnums(plan: StoreAreaPlan): string[] {
  const lines: string[] = [
    '#[derive(Debug, Clone, PartialEq, Eq)]',
    'pub enum StoreError {',
    '    Disabled { reason: String },',
    '    Refused { code: String, detail: String },',
    '    DuplicateKey { entity: String, key: String },',
    '    DuplicateUnique { entity: String, index: String, key: String },',
    '    DuplicateEffectWrite { entity: String, handle: String, field: String },',
    '    NotFound { entity: String, handle: String },',
    '    CycleDetected { entity: String, hops: usize },',
    '    UncoveredScan { entity: String },',
    '    TxNotOpen,',
    '    TxAlreadyOpen,',
    '}',
    '',
    'impl fmt::Display for StoreError {',
    '    fn fmt(&self, f: &mut fmt::Formatter<\'_>) -> fmt::Result {',
    '        match self {',
    '            Self::Disabled { reason } => write!(f, "disabled: {reason}"),',
    '            Self::Refused { code, detail } => write!(f, "refused({code}): {detail}"),',
    '            Self::DuplicateKey { entity, key } => write!(f, "duplicate key on {entity}: {key}"),',
    '            Self::DuplicateUnique { entity, index, key } => write!(f, "duplicate unique {entity}.{index}: {key}"),',
    '            Self::DuplicateEffectWrite { entity, handle, field } => write!(f, "duplicate write to {entity}({handle}).{field}"),',
    '            Self::NotFound { entity, handle } => write!(f, "not found {entity}: {handle}"),',
    '            Self::CycleDetected { entity, hops } => write!(f, "cycle detected in {entity} after {hops} hops"),',
    '            Self::UncoveredScan { entity } => write!(f, "uncovered scan rejected on {entity} (E426)"),',
    '            Self::TxNotOpen => write!(f, "no open transaction"),',
    '            Self::TxAlreadyOpen => write!(f, "transaction already open"),',
    '        }',
    '    }',
    '}',
    '',
    'impl std::error::Error for StoreError {}',
    '',
    'pub type StoreResult<T> = Result<T, StoreError>;',
    '',
    '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
    'pub enum StoreIndexDispatch {',
    '    ByKey,',
    '    ByKeys,',
    '    ByUnique,',
    '    ByIndex,',
    '    ScanAll,',
    '}',
    '',
    '#[derive(Debug, Clone, Copy, PartialEq, Eq)]',
    'pub enum StoreTraitAccessMode {',
    '    NoAccess,',
    '    ReadOnlyRef,',
    '    ReadWriteBatch,',
    '}',
    '',
    '#[must_use]',
    'pub const fn store_trait_access_mode(is_owning_area: bool, is_reads_dep: bool) -> StoreTraitAccessMode {',
    '    if is_owning_area {',
    '        StoreTraitAccessMode::ReadWriteBatch',
    '    } else if is_reads_dep {',
    '        StoreTraitAccessMode::ReadOnlyRef',
    '    } else {',
    '        StoreTraitAccessMode::NoAccess',
    '    }',
    '}',
    '',
    '#[must_use]',
    'pub fn resolve_index_dispatch(has_covering_index: bool, kind: &str, has_eq_prefix: bool, has_in_only: bool, scan_all_opt_in: bool) -> StoreResult<StoreIndexDispatch> {',
    '    if !has_covering_index {',
    '        return if scan_all_opt_in {',
    '            Ok(StoreIndexDispatch::ScanAll)',
    '        } else {',
    '            Err(StoreError::UncoveredScan { entity: String::from("query") })',
    '        };',
    '    }',
    '    match kind {',
    '        "key" if has_eq_prefix && !has_in_only => Ok(StoreIndexDispatch::ByKey),',
    '        "key" if !has_eq_prefix && has_in_only => Ok(StoreIndexDispatch::ByKeys),',
    '        "key" => Ok(StoreIndexDispatch::ByIndex),',
    '        "unique" => Ok(StoreIndexDispatch::ByUnique),',
    '        _ => Ok(StoreIndexDispatch::ByIndex),',
    '    }',
    '}',
    '',
    `pub const ACYCLIC_MAX_HOPS: usize = ${plan.acyclicMaxHops};`,
    `pub const AREA_NAME: &str = ${JSON.stringify(plan.areaName)};`,
    `pub const READS_DEPS: &[&str] = &[${plan.readsDeps.map(d => JSON.stringify(d)).join(', ')}];`,
    `pub const TX_PLAN_USES_CHOOSE: bool = ${plan.txPlan.usesChoose};`,
    `pub const TX_PLAN_CHOOSE_COUNT: usize = ${plan.txPlan.chooses.length};`,
    `pub const TX_PLAN_SET_OP_COUNT: usize = ${plan.txPlan.setOps.length};`,
    `pub const TX_PLAN_UNION_PAT_COUNT: usize = ${plan.txPlan.unionPatterns.length};`,
    `pub const TX_PLAN_ENUM_ORDER_COUNT: usize = ${plan.txPlan.enumOrders.size};`,
    '',
  ];
  return lines;
}

function emitAuthAndSetHelpers(plan: StoreAreaPlan): string[] {
  const lines: string[] = [
    '// --- Gate G4: Exhaustive enum subset & exact-set authorization helpers ---',
    '#[must_use]',
    'pub fn auth_in_subset(value: &str, allowed: &[&str]) -> bool {',
    '    allowed.contains(&value)',
    '}',
    '',
    '#[must_use]',
    'pub fn auth_exact_set_matches(actual: &BTreeSet<String>, pattern: &[&str]) -> bool {',
    '    if actual.len() != pattern.len() {',
    '        return false;',
    '    }',
    '    pattern.iter().all(|item| actual.contains(*item))',
    '}',
    '',
    '// --- F07 / F09: Declaration-order enum set algebra via member ordinals ---',
    'fn enum_ordinal(value: &str, decl_order: &[&str]) -> Option<usize> {',
    '    decl_order.iter().position(|m| *m == value)',
    '}',
    '',
    '#[must_use]',
    'pub fn enum_set_to_list(values: &BTreeSet<String>, decl_order: &[&str]) -> Vec<String> {',
    '    let mut items: Vec<(usize, String)> = values',
    '        .iter()',
    '        .filter_map(|v| enum_ordinal(v, decl_order).map(|ord| (ord, v.clone())))',
    '        .collect();',
    '    items.sort_by_key(|(ord, _)| *ord);',
    '    items.into_iter().map(|(_, v)| v).collect()',
    '}',
    '',
    '#[must_use]',
    'pub fn enum_set_union(a: &BTreeSet<String>, b: &BTreeSet<String>, decl_order: &[&str]) -> Vec<String> {',
    '    let mut merged: BTreeSet<String> = a.iter().cloned().collect();',
    '    for item in b {',
    '        merged.insert(item.clone());',
    '    }',
    '    enum_set_to_list(&merged, decl_order)',
    '}',
    '',
    '#[must_use]',
    'pub fn enum_set_inter(a: &BTreeSet<String>, b: &BTreeSet<String>, decl_order: &[&str]) -> Vec<String> {',
    '    let merged: BTreeSet<String> = a.intersection(b).cloned().collect();',
    '    enum_set_to_list(&merged, decl_order)',
    '}',
    '',
    '#[must_use]',
    'pub fn enum_set_diff(a: &BTreeSet<String>, b: &BTreeSet<String>, decl_order: &[&str]) -> Vec<String> {',
    '    let merged: BTreeSet<String> = a.difference(b).cloned().collect();',
    '    enum_set_to_list(&merged, decl_order)',
    '}',
    '',
    '// --- F08: Deterministic canonical-order `choose` ---',
    '#[must_use]',
    'pub fn choose_canonical<T, K, F>(domain: &[T], mut pred: F, key_fn: impl Fn(&T) -> K) -> Option<T>',
    'where',
    '    T: Clone + PartialEq,',
    '    K: Ord,',
    '    F: FnMut(&T) -> bool,',
    '{',
    '    let mut candidates: Vec<(K, T)> = Vec::new();',
    '    for item in domain {',
    '        if !pred(item) {',
    '            continue;',
    '        }',
    '        if candidates.iter().any(|(_, existing)| existing == item) {',
    '            continue;',
    '        }',
    '        candidates.push((key_fn(item), item.clone()));',
    '    }',
    '    candidates.sort_by(|(ka, _), (kb, _)| ka.cmp(kb));',
    '    candidates.into_iter().next().map(|(_, v)| v)',
    '}',
    '',
    '// --- Acyclic graph traversal check ---',
    'pub fn check_acyclic<F>(start: &str, mut parent_of: F, max_hops: usize) -> StoreResult<()>',
    'where',
    '    F: FnMut(&str) -> Option<String>,',
    '{',
    '    let mut seen: BTreeSet<String> = BTreeSet::new();',
    '    let mut current = start.to_string();',
    '    let mut hops: usize = 0;',
    '    while let Some(next) = parent_of(&current) {',
    '        if next == start || !seen.insert(next.clone()) {',
    '            return Err(StoreError::CycleDetected { entity: start.to_string(), hops });',
    '        }',
    '        hops += 1;',
    '        if hops > max_hops {',
    '            return Err(StoreError::CycleDetected { entity: start.to_string(), hops });',
    '        }',
    '        current = next;',
    '    }',
    '    Ok(())',
    '}',
    '',
    '// --- F06: Named-union field extraction helper (never reads positional args) ---',
    '#[must_use]',
    'pub fn query_union_named_field<\'a>(value: &\'a WireValue, variant: &str, field: &str) -> Option<&\'a WireValue> {',
    '    match value {',
    '        WireValue::Object(entries) => {',
    '            let tag_ok = entries.iter().any(|(k, v)| k == "tag" && matches!(v, WireValue::Str(s) if s == variant));',
    '            if !tag_ok {',
    '                return None;',
    '            }',
    '            entries.iter().find(|(k, _)| k == field).map(|(_, v)| v)',
    '        }',
    '        _ => None,',
    '    }',
    '}',
    '',
  ];

  for (const e of plan.enums) {
    const constName = `${toSnake(e.name).toUpperCase()}_DECL_ORDER`;
    lines.push(`pub const ${constName}: &[&str] = &[${e.members.map(m => JSON.stringify(m)).join(', ')}];`);
    if (e.isSubset) {
      const fnName = `can_match_${toSnake(e.name)}`;
      lines.push(
        `#[must_use]`,
        `pub fn ${fnName}(value: &str) -> bool { auth_in_subset(value, ${constName}) }`,
      );
    }
  }
  if (plan.enums.length > 0) lines.push('');

  for (const u of plan.unions) {
    for (const v of u.variants) {
      if (!v.isNamed) continue;
      const fnName = `match_${toSnake(u.name)}_${toSnake(v.name)}`;
      lines.push(
        `#[must_use]`,
        `pub fn ${fnName}(value: &WireValue, field: &str) -> Option<WireValue> {`,
        `    query_union_named_field(value, ${JSON.stringify(v.name)}, field).cloned()`,
        `}`,
      );
    }
  }
  if (plan.unions.length > 0) lines.push('');

  for (const cr of plan.canRules) {
    const sigParams = cr.params.map(p => `${p.rsName}: &WireValue`).join(', ');
    lines.push(
      `/// Authorization predicate placeholder for spec rule \`${cr.name}\`.`,
      `#[must_use]`,
      `pub fn ${cr.rsName}_default(${sigParams}) -> bool {`,
      ...cr.params.map(p => `    let _ = ${p.rsName};`),
      '    true',
      '}',
    );
  }
  if (plan.canRules.length > 0) lines.push('');

  return lines;
}

/** Emits `<AreaPascal>ReadStore`, `<AreaPascal>StorePort`, `<AreaPascal>StoreBatch`, and entity/state structs. */
export function emitStoreTraitsAndTypes(plan: StoreAreaPlan): string[] {
  const lines: string[] = [
    '#![forbid(unsafe_code)]',
    '#![allow(dead_code, unused_imports)]',
    '',
    'use std::collections::{BTreeMap, BTreeSet};',
    'use std::fmt;',
    `use ${plan.runtimeModPath}::{CanonDecimal, CanonDuration, CanonInterval, CanonTimestamp, WireValue};`,
    '',
  ];

  lines.push(...emitStoreErrorsAndEnums(plan));
  lines.push(...emitAuthAndSetHelpers(plan));

  // Ghost-erased state struct (F01: zero ghost fields)
  const stateHasWire = plan.stateFields.some(f => f.rsType.includes('WireValue'));
  lines.push(
    stateHasWire ? '#[derive(Debug, Clone, PartialEq, Default)]' : '#[derive(Debug, Clone, PartialEq, Eq, Default)]',
    `pub struct ${plan.pascal}State {`,
  );
  for (const sf of plan.stateFields) {
    lines.push(`    pub ${sf.rsName}: ${sf.rsType},`);
  }
  lines.push('}', '');

  // Ghost-erased entity row structs (F01: zero ghost entities/fields)
  for (const ent of plan.entities) {
    lines.push(...entityStructDef(ent));
  }

  // Read-only trait (`&self` only — shared with declared `reads`/`use` deps; omitted for unauthorized foreign areas)
  const readTrait = `${plan.pascal}ReadStore`;
  lines.push(
    `/// Read-only view of area \`${plan.areaName}\` exposed to declared \`reads\`/\`use\` dependencies.`,
    `pub trait ${readTrait} {`,
    `    fn state(&self) -> ${plan.pascal}State;`,
    '    fn current_seq(&self) -> u64;',
  );
  for (const ent of plan.entities) {
    lines.push(`    fn get_${ent.snake}(&self, handle: &str) -> Option<${ent.pascal}Row>;`);
    lines.push(`    fn list_${ent.snake}(&self) -> Vec<${ent.pascal}Row>;`);
    if (ent.keyField !== undefined) {
      lines.push(`    fn get_${ent.snake}_by_key(&self, key: &${ent.keyRsType}) -> Option<${ent.pascal}Row>;`);
    }
    for (const idx of ent.indexes) {
      if (idx.kind === 'unique' && idx.fields.length === 1) {
        const f = ent.fields.find(x => x.name === idx.fields[0]);
        if (f) {
          lines.push(`    fn get_${ent.snake}_by_${idx.name}(&self, key: &${f.rsType}) -> Option<${ent.pascal}Row>;`);
        }
      } else if (idx.kind === 'index' && idx.fields.length === 1) {
        const f = ent.fields.find(x => x.name === idx.fields[0]);
        if (f) {
          lines.push(`    fn find_${ent.snake}_by_${idx.name}(&self, key: &${f.rsType}) -> Vec<${ent.pascal}Row>;`);
        }
      }
    }
  }
  lines.push('}', '');

  // Cross-area `reads` bundle struct (omits unlisted foreign areas per `rs_trait_no_access`).
  lines.push(
    `/// Cross-area read-only handles authorized for \`${plan.areaName}\`.`,
    `/// Unlisted foreign areas have \`StoreTraitAccessMode::NoAccess\` and are omitted.`,
    `pub struct ${plan.pascal}Reads<'a> {`,
  );
  for (const dep of plan.readsDeps) {
    const depPascal = toPascal(dep);
    const depSnake = toSnake(dep);
    lines.push(`    pub ${depSnake}: &'a dyn super::${depSnake}_store::${depPascal}ReadStore,`);
  }
  lines.push('    pub _marker: std::marker::PhantomData<&\'a ()>,', '}', '');

  // Batch staging buffer (transactional pre-state snapshot + staged writes/creates/destroys + next_seq rollback)
  lines.push(
    `#[derive(Debug, Clone)]`,
    `pub struct ${plan.pascal}StoreBatch {`,
    `    pub snapshot_state: ${plan.pascal}State,`,
    `    pub staged_state: ${plan.pascal}State,`,
    '    pub state_written_fields: BTreeSet<String>,',
    '    pub snapshot_seq: u64,',
    '    pub staged_seq: u64,',
    '    pub written_fields: BTreeSet<(String, String, String)>,',
  );
  for (const ent of plan.entities) {
    lines.push(`    pub snapshot_${ent.snake}: BTreeMap<String, ${ent.pascal}Row>,`);
    lines.push(`    pub staged_${ent.snake}: BTreeMap<String, ${ent.pascal}Row>,`);
    lines.push(`    pub created_${ent.snake}: BTreeSet<String>,`);
    lines.push(`    pub destroyed_${ent.snake}: BTreeSet<String>,`);
  }
  lines.push('}', '');

  // Read-write StorePort trait (only owning area receives `&mut` batch/commit access)
  const portTrait = `${plan.pascal}StorePort`;
  lines.push(
    `/// Owning area transactional StorePort for \`${plan.areaName}\`.`,
    `pub trait ${portTrait}: ${readTrait} {`,
    `    fn begin_tx(&mut self) -> StoreResult<${plan.pascal}StoreBatch>;`,
    `    fn commit_tx(&mut self, batch: ${plan.pascal}StoreBatch) -> StoreResult<()>;`,
    `    fn rollback_tx(&mut self, batch: ${plan.pascal}StoreBatch);`,
    '}',
    '',
  );

  return lines;
}
