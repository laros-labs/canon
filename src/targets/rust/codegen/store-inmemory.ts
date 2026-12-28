/**
 * Emits the `InMemory<AreaPascal>Store` reference implementation and transactional
 * `<AreaPascal>StoreBatch` staging methods into `<area>.store.canon.rs`.
 *
 * Enforces Gate #3:
 * - Pre-state snapshot reads
 * - Simultaneous duplicate write rejection
 * - Same-key `create` + `destroy` cancellation (fresh key absent)
 * - Existing-key `destroy` + `create` unique-key transfer
 * - Monotonic staged `next_seq` rolled back on refusal / disabled step
 * - Deterministic canonical key/`Ord` order iteration (`for_each_*`)
 */

import { rsIdent, type StoreAreaPlan, type StoreEntityPlan } from './store-context.ts';

function emitBatchEntityMethods(ent: StoreEntityPlan): string[] {
  const lines: string[] = [
    `    pub fn next_${ent.snake}_handle(&mut self) -> String {`,
    '        self.staged_seq += 1;',
    `        format!("${ent.name}#{}", self.staged_seq)`,
    '    }',
    '',
    `    pub fn read_${ent.snake}_pre(&self, handle: &str) -> Option<&${ent.pascal}Row> {`,
    `        self.snapshot_${ent.snake}.get(handle)`,
    '    }',
    '',
    `    pub fn list_${ent.snake}_canonical(&self) -> Vec<${ent.pascal}Row> {`,
    `        let mut rows: Vec<${ent.pascal}Row> = self.staged_${ent.snake}.values().cloned().collect();`,
    '        rows.sort_by(|a, b| _parse_handle_key(&a.handle).cmp(&_parse_handle_key(&b.handle)));',
    '        rows',
    '    }',
    '',
    `    pub fn for_each_${ent.snake}<F>(&self, mut f: F) -> StoreResult<()>`,
    `    where F: FnMut(&${ent.pascal}Row) -> StoreResult<()> {`,
    `        for row in self.list_${ent.snake}_canonical() {`,
    '            f(&row)?;',
    '        }',
    '        Ok(())',
    '    }',
    '',
  ];

  // create_*: only checks explicit pre-populated duplicate handles; PK & unique checks run on post-state in commit_tx (Gate #3).
  lines.push(
    `    pub fn create_${ent.snake}(&mut self, mut row: ${ent.pascal}Row) -> StoreResult<String> {`,
    '        if row.handle.is_empty() {',
    `            row.handle = self.next_${ent.snake}_handle();`,
    `        } else if self.staged_${ent.snake}.contains_key(&row.handle) {`,
    '            return Err(StoreError::DuplicateKey {',
    `                entity: String::from(${JSON.stringify(ent.name)}),`,
    '                key: row.handle.clone(),',
    '            });',
    '        }',
    '        let handle = row.handle.clone();',
    `        self.created_${ent.snake}.insert(handle.clone());`,
    `        self.destroyed_${ent.snake}.remove(&handle);`,
    `        self.staged_${ent.snake}.insert(handle.clone(), row);`,
    '        Ok(handle)',
    '    }',
    '',
    `    pub fn destroy_${ent.snake}(&mut self, handle: &str) -> StoreResult<()> {`,
    `        if self.staged_${ent.snake}.remove(handle).is_none() {`,
    `            return Err(StoreError::NotFound {`,
    `                entity: String::from(${JSON.stringify(ent.name)}),`,
    '                handle: handle.to_string(),',
    '            });',
    '        }',
    `        if self.created_${ent.snake}.remove(handle) {`,
    '            // Fresh create + destroy cancels cleanly (Gate #3).',
    '            return Ok(());',
    '        }',
    `        self.destroyed_${ent.snake}.insert(handle.to_string());`,
    '        Ok(())',
    '    }',
    '',
  );

  // Field-level update helpers enforcing simultaneous duplicate write rejection
  for (const f of ent.fields) {
    lines.push(
      `    pub fn set_${ent.snake}_${f.rsName}(&mut self, handle: &str, value: ${f.rsType}) -> StoreResult<()> {`,
      `        let write_key = (String::from(${JSON.stringify(ent.name)}), handle.to_string(), String::from(${JSON.stringify(f.name)}));`,
      '        if !self.written_fields.insert(write_key) {',
      '            return Err(StoreError::DuplicateEffectWrite {',
      `                entity: String::from(${JSON.stringify(ent.name)}),`,
      '                handle: handle.to_string(),',
      `                field: String::from(${JSON.stringify(f.name)}),`,
      '            });',
      '        }',
      `        let row = self.staged_${ent.snake}.get_mut(handle).ok_or_else(|| StoreError::NotFound {`,
      `            entity: String::from(${JSON.stringify(ent.name)}),`,
      '            handle: handle.to_string(),',
      '        })?;',
      `        row.${f.rsName} = value;`,
      '        Ok(())',
      '    }',
      '',
    );
  }

  return lines;
}

/** Emits `<AreaPascal>StoreBatch` impl + `InMemory<AreaPascal>Store`. */
export function emitInMemoryStore(plan: StoreAreaPlan): string[] {
  const lines: string[] = [];
  if (plan.entities.length > 0) {
    lines.push(
      'fn _parse_handle_key(h: &str) -> (&str, u64) {',
      "    match h.rsplit_once('#') {",
      '        Some((prefix, id)) => (prefix, id.parse::<u64>().unwrap_or(u64::MAX)),',
      '        None => (h, u64::MAX),',
      '    }',
      '}',
      '',
    );
  }
  lines.push(
    `impl ${plan.pascal}StoreBatch {`,
    '    pub fn next_seq(&mut self) -> u64 {',
    '        self.staged_seq += 1;',
    '        self.staged_seq',
    '    }',
    '',
    `    pub fn read_state_pre(&self) -> &${plan.pascal}State {`,
    '        &self.snapshot_state',
    '    }',
    '',
  );

  for (const sf of plan.stateFields) {
    lines.push(
      `    pub fn set_state_${sf.rsName}(&mut self, value: ${sf.rsType}) -> StoreResult<()> {`,
      `        if !self.state_written_fields.insert(String::from(${JSON.stringify(sf.name)})) {`,
      '            return Err(StoreError::DuplicateEffectWrite {',
      '                entity: String::from("state"),',
      '                handle: String::from("state"),',
      `                field: String::from(${JSON.stringify(sf.name)}),`,
      '            });',
      '        }',
      `        self.staged_state.${sf.rsName} = value;`,
      '        Ok(())',
      '    }',
      '',
    );
  }

  for (const ent of plan.entities) {
    lines.push(...emitBatchEntityMethods(ent));
  }
  lines.push('}', '');

  // InMemoryStore struct
  const structName = `InMemory${plan.pascal}Store`;
  lines.push(
    '#[derive(Debug, Clone, Default)]',
    `pub struct ${structName} {`,
    `    state: ${plan.pascal}State,`,
    '    seq: u64,',
    '    tx_open: bool,',
  );
  for (const ent of plan.entities) {
    lines.push(`    ${ent.snake}: BTreeMap<String, ${ent.pascal}Row>,`);
  }
  lines.push(
    '}',
    '',
    `impl ${structName} {`,
    '    #[must_use]',
    `    pub fn new(initial_state: ${plan.pascal}State) -> Self {`,
    '        Self {',
    '            state: initial_state,',
    '            seq: 0,',
    '            tx_open: false,',
    ...plan.entities.map(ent => `            ${ent.snake}: BTreeMap::new(),`),
    '        }',
    '    }',
    '',
    '    /// Executes `f` inside an atomic transaction: commits on `Ok`, rolls back all staged writes and `next_seq` on `Err`.',
    `    pub fn run_tx<T, F>(&mut self, f: F) -> StoreResult<T>`,
    `    where F: FnOnce(&mut ${plan.pascal}StoreBatch) -> StoreResult<T> {`,
    '        std::thread_local! { static _CANON_STORE_TX_DEPTH: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }',
    '        struct _TxGuard;',
    '        impl Drop for _TxGuard { fn drop(&mut self) { _CANON_STORE_TX_DEPTH.with(|d| if d.get() > 0 { d.set(d.get() - 1); }); } }',
    '        let mut batch = self.begin_tx()?;',
    '        _CANON_STORE_TX_DEPTH.with(|d| d.set(d.get() + 1));',
    '        let _tx_guard = _TxGuard;',
    '        match f(&mut batch) {',
    '            Ok(value) => {',
    '                self.commit_tx(batch)?;',
    '                Ok(value)',
    '            }',
    '            Err(err) => {',
    '                self.rollback_tx(batch);',
    '                Err(err)',
    '            }',
    '        }',
    '    }',
    '}',
    '',
  );

  // ReadStore impl
  lines.push(
    `impl ${plan.pascal}ReadStore for ${structName} {`,
    `    fn state(&self) -> ${plan.pascal}State {`,
    '        self.state.clone()',
    '    }',
    '    fn current_seq(&self) -> u64 {',
    '        self.seq',
    '    }',
  );
  for (const ent of plan.entities) {
    lines.push(
      `    fn get_${ent.snake}(&self, handle: &str) -> Option<${ent.pascal}Row> {`,
      `        self.${ent.snake}.get(handle).cloned()`,
      '    }',
      `    fn list_${ent.snake}(&self) -> Vec<${ent.pascal}Row> {`,
      `        let mut rows: Vec<${ent.pascal}Row> = self.${ent.snake}.values().cloned().collect();`,
      '        rows.sort_by(|a, b| _parse_handle_key(&a.handle).cmp(&_parse_handle_key(&b.handle)));',
      '        rows',
      '    }',
    );
    if (ent.keyField !== undefined) {
      const keyRs = rsIdent(ent.keyField);
      lines.push(
        `    fn get_${ent.snake}_by_key(&self, key: &${ent.keyRsType}) -> Option<${ent.pascal}Row> {`,
        `        self.${ent.snake}.values().find(|r| &r.${keyRs} == key).cloned()`,
        '    }',
      );
    }
    for (const idx of ent.indexes) {
      if (idx.kind === 'unique' && idx.fields.length === 1) {
        const f = ent.fields.find(x => x.name === idx.fields[0]);
        if (f) {
          lines.push(
            `    fn get_${ent.snake}_by_${idx.name}(&self, key: &${f.rsType}) -> Option<${ent.pascal}Row> {`,
            `        self.${ent.snake}.values().find(|r| &r.${f.rsName} == key).cloned()`,
            '    }',
          );
        }
      } else if (idx.kind === 'index' && idx.fields.length === 1) {
        const f = ent.fields.find(x => x.name === idx.fields[0]);
        if (f) {
          lines.push(
            `    fn find_${ent.snake}_by_${idx.name}(&self, key: &${f.rsType}) -> Vec<${ent.pascal}Row> {`,
            `        self.${ent.snake}.values().filter(|r| &r.${f.rsName} == key).cloned().collect()`,
            '    }',
          );
        }
      }
    }
  }
  lines.push('}', '');

  // StorePort impl
  lines.push(
    `impl ${plan.pascal}StorePort for ${structName} {`,
    `    fn begin_tx(&mut self) -> StoreResult<${plan.pascal}StoreBatch> {`,
    '        if self.tx_open {',
    '            return Err(StoreError::TxAlreadyOpen);',
    '        }',
    '        self.tx_open = true;',
    `        Ok(${plan.pascal}StoreBatch {`,
    '            snapshot_state: self.state.clone(),',
    '            staged_state: self.state.clone(),',
    '            state_written_fields: BTreeSet::new(),',
    '            snapshot_seq: self.seq,',
    '            staged_seq: self.seq,',
    '            written_fields: BTreeSet::new(),',
    ...plan.entities.flatMap(ent => [
      `            snapshot_${ent.snake}: self.${ent.snake}.clone(),`,
      `            staged_${ent.snake}: self.${ent.snake}.clone(),`,
      `            created_${ent.snake}: BTreeSet::new(),`,
      `            destroyed_${ent.snake}: BTreeSet::new(),`,
    ]),
    '        })',
    '    }',
    '',
    `    fn commit_tx(&mut self, batch: ${plan.pascal}StoreBatch) -> StoreResult<()> {`,
    '        if !self.tx_open {',
    '            return Err(StoreError::TxNotOpen);',
    '        }',
    ...plan.entities.flatMap(ent => {
      const checks: string[] = [];
      if (ent.keyField !== undefined) {
        const keyRs = rsIdent(ent.keyField);
        checks.push(
          '        {',
          '            let mut _seen = BTreeSet::new();',
          `            for _r in batch.staged_${ent.snake}.values() {`,
          `                let _k = format!("{:?}", _r.${keyRs});`,
          '                if !_seen.insert(_k.clone()) {',
          '                    self.tx_open = false;',
          '                    return Err(StoreError::DuplicateKey {',
          `                        entity: String::from(${JSON.stringify(ent.name)}),`,
          '                        key: _k,',
          '                    });',
          '                }',
          '            }',
          '        }',
        );
      }
      for (const idx of ent.indexes) {
        if (idx.kind === 'unique' && idx.fields.length >= 1) {
          const fs = idx.fields.map(fn => ent.fields.find(x => x.name === fn)).filter(x => x !== undefined);
          if (fs.length === idx.fields.length) {
            const keyExpr =
              fs.length === 1
                ? `format!("{:?}", _r.${fs[0]!.rsName})`
                : `format!("{:?}", (${fs.map(f => `&_r.${f.rsName}`).join(', ')}))`;
            checks.push(
              '        {',
              '            let mut _seen = BTreeSet::new();',
              `            for _r in batch.staged_${ent.snake}.values() {`,
              `                let _k = ${keyExpr};`,
              '                if !_seen.insert(_k.clone()) {',
              '                    self.tx_open = false;',
              '                    return Err(StoreError::DuplicateUnique {',
              `                        entity: String::from(${JSON.stringify(ent.name)}),`,
              `                        index: String::from(${JSON.stringify(idx.name)}),`,
              '                        key: _k,',
              '                    });',
              '                }',
              '            }',
              '        }',
            );
          }
        }
      }
      return checks;
    }),
    '        self.state = batch.staged_state;',
    '        self.seq = batch.staged_seq;',
    ...plan.entities.map(ent => `        self.${ent.snake} = batch.staged_${ent.snake};`),
    '        self.tx_open = false;',
    '        Ok(())',
    '    }',
    '',
    `    fn rollback_tx(&mut self, _batch: ${plan.pascal}StoreBatch) {`,
    '        self.tx_open = false;',
    '    }',
    '}',
    '',
  );

  return lines;
}
