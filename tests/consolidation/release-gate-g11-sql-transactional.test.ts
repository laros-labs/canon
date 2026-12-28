/**
 * Permanent Differential Release Gate #11 — Demand-Driven SQL Store Driver & Transactional Equivalence (G09–G11).
 *
 * Compares 3 executions from equivalent initial states:
 *   1. Core materialized reference (`runRuntimeAction` / `stepRuntimeQuery`)
 *   2. Generated TS `InMemory<Area>Store` (`generateTsStoreProgram`)
 *   3. `SqlStoreDriver` over real `node:sqlite` databases (`DatabaseSync`)
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { checkProgram, parse } from '../../src/core/index.ts';
import type { EmittedFile } from '../../src/core/emitter.ts';
import { assertNotInActiveTx } from '../../src/core/glue/port-plan.ts';
import {
  SNAPSHOT_PROTOCOL_VERSION,
  canonicalJson,
  decodeSnapshotEnvelope,
  decodeTurnResult,
  decodeWireValue,
  encodeSnapshotEnvelope,
  encodeTurnResult,
  encodeWireValue,
  isSliceLoaded,
  sliceProvesAbsence,
  validateSnapshotEnvelope,
  wireKeyId,
  type SnapshotEnvelope,
  type TurnResult,
  type WireValue,
} from '../../src/core/glue/snapshot-protocol.ts';
import { doesSliceProveAbsence, evaluatePartialSnapshotTurn } from '../../src/core/glue/partial-snapshot-eval.ts';
import type { CanonValue } from '../../src/core/eval/values.ts';
import { createRuntimeInitialState } from '../../src/core/runtime/state.ts';
import { runRuntimeAction, stepRuntimeQuery } from '../../src/core/runtime/step.ts';
import type { RuntimeState } from '../../src/core/runtime/types.ts';
import { generateTsStoreProgram } from '../../src/targets/ts/index.ts';
import {
  SqlUncertainCommitError,
  createSqliteAdapter,
  sqlStorePlanFromAreaEnv,
  type SqlAdapter,
  type SqlStorePlan,
} from '../../src/targets/ts/sql-store-schema.ts';
import { createSqlStorePort, executeSqlDecisionTurnLoop } from '../../src/targets/ts/sql-store-driver.ts';
import { buildAreaPortPlans } from '../../src/core/checker/port-check.ts';
import { emitTsPortsModule } from '../../src/targets/ts/codegen/glue-ports.ts';

const CLAIMS_SPEC = `
canon 1.0
area claims

mixin AuditMeta {
  created_by: String
}

record MoneyDetail {
  amount: Decimal(18, 6)
  note: String?
}

entity Policy bound 16 {
  key id: String
  max_amount: Decimal(18, 6)
  big_limit: Int
  active: Bool
}

entity Organization bound 16 {
  key id: String
  policy_id: String
  tier: Int
}

entity Claim bound 32 {
  ...AuditMeta
  key id: String
  org_id: String
  tenant: String
  priority: Int
  amount: Decimal(18, 6)
  payload: Bytes
  detail: MoneyDetail
  var status: String = "open"
  ghost var internal_memo: String = ""
  index by_tenant_priority(tenant, priority)
  index by_org_amount(org_id, amount)
}

state {
  var processed_count: Int = 0
}

pub query count_claims_for_tenant(t: String) -> Int
  because "Counts claims belonging to a tenant."
{
  return count({ c for c in instances(Claim) where c.tenant == t })
}

pub action approve_claim(claim_id: String) -> String ! String
  because "Approves a claim against its org and policy, updating status and counter."
{
  let matched = { c for c in instances(Claim) where c.id == claim_id }
  refuse when count(matched) == 0 => "claim_not_found"
  let c = choose cx in matched
  let orgs = { o for o in instances(Organization) where o.id == c.org_id }
  refuse when count(orgs) == 0 => "org_not_found"
  let o = choose ox in orgs
  let pols = { p for p in instances(Policy) where p.id == o.policy_id }
  refuse when count(pols) == 0 => "policy_not_found"
  let p = choose px in pols
  refuse when not p.active => "policy_inactive"
  refuse when c.amount > p.max_amount => "exceeds_limit"
  c.status := "approved"
  state.processed_count := state.processed_count + 1
  return c.status
}
`;

function compileClaimsProgram() {
  const parsed = parse(CLAIMS_SPEC, 'claims.canon', { checkFileName: false });
  const pErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(pErrs.map(e => e.message)).toEqual([]);
  const checked = checkProgram([{ file: 'claims.canon', ast: parsed.ast! }], { skipRuntimeChecks: true });
  const cErrs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(cErrs.map(e => `${e.code}: ${e.message}`)).toEqual([]);
  return checked.program;
}

function writeEmitted(dir: string, files: readonly EmittedFile[]): void {
  for (const f of files) {
    const abs = join(dir, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

function dec(mantissa: bigint, scale = 6): CanonValue {
  return { kind: 'decimal', mantissa, scale };
}

function makeWireRowFields(entries: readonly (readonly [string, WireValue])[]) {
  return [...entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function seedCoreState(program: ReturnType<typeof compileClaimsProgram>): RuntimeState {
  const area = program.areas.get('claims')!;
  const init = createRuntimeInitialState(area, program);
  if ('error' in init) throw new Error(init.error.message);
  const s = init.state;
  s.state.set('processed_count', { kind: 'int', value: 0n });
  s.entities.get('Policy')!.live.set(
    1,
    new Map([
      ['id', { kind: 'string', value: 'pol-1' }],
      ['max_amount', dec(500_000000n)],
      ['big_limit', { kind: 'int', value: 9007199254740999123456n }],
      ['active', { kind: 'bool', value: true }],
    ]),
  );
  s.entities.get('Organization')!.live.set(
    1,
    new Map([
      ['id', { kind: 'string', value: 'org-1' }],
      ['policy_id', { kind: 'string', value: 'pol-1' }],
      ['tier', { kind: 'int', value: 2n }],
    ]),
  );
  s.entities.get('Claim')!.live.set(
    1,
    new Map([
      ['id', { kind: 'string', value: 'clm-1' }],
      ['org_id', { kind: 'string', value: 'org-1' }],
      ['tenant', { kind: 'string', value: 'acme' }],
      ['priority', { kind: 'int', value: 10n }],
      ['amount', dec(250_500000n)],
      ['payload', { kind: 'bytes', value: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) }],
      [
        'detail',
        {
          kind: 'record',
          typeName: 'MoneyDetail',
          fields: [
            { name: 'amount', value: dec(250_500000n) },
            { name: 'note', value: { kind: 'option', value: { kind: 'string', value: 'verified' } } },
          ],
        },
      ],
      ['created_by', { kind: 'string', value: 'alice' }],
      ['status', { kind: 'string', value: 'open' }],
      ['internal_memo', { kind: 'string', value: 'secret-ghost' }],
    ]),
  );
  return s;
}

function seedSqlFixture(adapter: SqlAdapter, plan: SqlStorePlan): void {
  const port = createSqlStorePort(adapter, plan);
  port.initializeSchema();
  port.setState('processed_count', { t: 'int', v: '0' });
  port.upsertRow(
    'Policy',
    1,
    { t: 'string', v: 'pol-1' },
    makeWireRowFields([
      ['id', { t: 'string', v: 'pol-1' }],
      ['max_amount', { t: 'decimal', m: '500000000', s: 6 }],
      ['big_limit', { t: 'int', v: '9007199254740999123456' }],
      ['active', { t: 'bool', v: true }],
    ]),
  );
  port.upsertRow(
    'Organization',
    1,
    { t: 'string', v: 'org-1' },
    makeWireRowFields([
      ['id', { t: 'string', v: 'org-1' }],
      ['policy_id', { t: 'string', v: 'pol-1' }],
      ['tier', { t: 'int', v: '2' }],
    ]),
  );
  port.upsertRow(
    'Claim',
    1,
    { t: 'string', v: 'clm-1' },
    makeWireRowFields([
      ['id', { t: 'string', v: 'clm-1' }],
      ['org_id', { t: 'string', v: 'org-1' }],
      ['tenant', { t: 'string', v: 'acme' }],
      ['priority', { t: 'int', v: '10' }],
      ['amount', { t: 'decimal', m: '250500000', s: 6 }],
      ['payload', { t: 'bytes', h: 'deadbeef' }],
      [
        'detail',
        {
          t: 'record',
          typeName: 'MoneyDetail',
          fields: [
            ['amount', { t: 'decimal', m: '250500000', s: 6 }],
            ['note', { t: 'option', v: { t: 'string', v: 'verified' } }],
          ],
        },
      ],
      ['created_by', { t: 'string', v: 'alice' }],
      ['status', { t: 'string', v: 'open' }],
    ]),
  );
}

describe('Release Gate #11 · SQL Store Driver & Transactional Equivalence (G09–G11)', () => {
  test('3-way equivalence: Core materialized ≡ generated TS InMemoryStore ≡ SqlStoreDriver over node:sqlite', async () => {
    const program = compileClaimsProgram();
    const area = program.areas.get('claims')!;
    const plan = sqlStorePlanFromAreaEnv(area);

    // 1. Core materialized reference
    const coreState = seedCoreState(program);
    const approveEntry = area.callables.get('approve_claim')! as Parameters<typeof runRuntimeAction>[0];
    const queryEntry = area.callables.get('count_claims_for_tenant')! as Parameters<typeof stepRuntimeQuery>[0];
    const coreQuery = stepRuntimeQuery(queryEntry, [{ kind: 'string', value: 'acme' }], coreState, area, program);
    expect(coreQuery.status).toBe('ok');
    const coreAction = runRuntimeAction(approveEntry, [{ kind: 'string', value: 'clm-1' }], coreState, area, program);
    expect(coreAction.status).toBe('ok');
    if (coreAction.status !== 'ok' || coreQuery.status !== 'ok') return;

    // 2. Generated TS InMemory<Area>Store
    const tmp = mkdtempSync(join(tmpdir(), 'canon-g11-inmem-'));
    try {
      const emitted = generateTsStoreProgram(program, { defaultOutDir: 'gen', pub_only: false });
      writeEmitted(tmp, emitted);
      const inMemMod = await import(pathToFileURL(join(tmp, 'gen/claims.inmemory.canon.ts')).href);
      const cmdMod = await import(pathToFileURL(join(tmp, 'gen/claims.commands.canon.ts')).href);
      const memStore = new inMemMod.InMemoryClaimsStorePort({ processed_count: 0n });
      memStore.restore({
        Policy: [{ id: 'pol-1', max_amount: { mantissa: 500_000000n, scale: 6 }, big_limit: 9007199254740999123456n, active: true }],
        Organization: [{ id: 'org-1', policy_id: 'pol-1', tier: 2n }],
        Claim: [
          {
            id: 'clm-1',
            org_id: 'org-1',
            tenant: 'acme',
            priority: 10n,
            amount: { mantissa: 250_500000n, scale: 6 },
            payload: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
            detail: { amount: { mantissa: 250_500000n, scale: 6 }, note: 'verified' },
            created_by: 'alice',
            status: 'open',
          },
        ],
        state: { processed_count: 0n },
      });
      const memCount = await cmdMod.countClaimsForTenant(memStore, 'acme');
      const memRes = await cmdMod.approveClaim(memStore, 'clm-1');
      expect(BigInt(memCount)).toBe((coreQuery.value as { value: bigint }).value);
      expect(memRes.ok).toBe(true);
      if (memRes.ok) expect(memRes.value).toBe((coreAction.value as { value: string }).value);
      const memSnap = memStore.snapshot();
      expect(memSnap.Claim[0]?.status).toBe('approved');
      expect(memSnap.state.processed_count).toBe(1n);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // 3. SqlStoreDriver over real node:sqlite
    const db = new DatabaseSync(':memory:');
    try {
      const adapter = createSqliteAdapter(db);
      seedSqlFixture(adapter, plan);
      const port = createSqlStorePort(adapter, plan);
      const ghostFields = new Set(['internal_memo']);

      const sqlQuery = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'count_claims_for_tenant', args: [{ t: 'string', v: 'acme' }], operationId: 'q1', isMutating: false },
        env => evaluatePartialSnapshotTurn(program, 'claims', env, { ghostFields }),
      );
      expect(sqlQuery.status).toBe('ok');
      if (sqlQuery.status === 'ok') {
        expect(sqlQuery.outcome.value).toEqual(encodeWireValue(coreQuery.value));
        expect(sqlQuery.batch.ops).toHaveLength(0);
      }

      const sqlAction = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'approve_claim', args: [{ t: 'string', v: 'clm-1' }], operationId: 'a1', isMutating: true },
        env => evaluatePartialSnapshotTurn(program, 'claims', env, { ghostFields }),
      );
      expect(sqlAction.status).toBe('ok');
      if (sqlAction.status === 'ok') {
        expect(sqlAction.outcome.value).toEqual(encodeWireValue(coreAction.value));
        expect(sqlAction.rounds).toBeGreaterThanOrEqual(1);
        expect(sqlAction.recoveredFromReceipt).toBe(false);
      }
      expect(port.getState('processed_count')).toEqual({ t: 'int', v: '1' });
      const claimRow = port.getByKey('Claim', { t: 'string', v: 'clm-1' });
      expect(claimRow).toBeDefined();
      const statusEntry = claimRow!.fields.find(([k]) => k === 'status');
      expect(statusEntry?.[1]).toEqual({ t: 'string', v: 'approved' });
      // Ghost field never persists into physical SQL rows.
      expect(claimRow!.fields.some(([k]) => k === 'internal_memo')).toBe(false);
    } finally {
      db.close();
    }
  });

  test('G09: empty/missing/unloaded distinction, truncated page, composite index eq/in/range, codec fidelity & ghost/SQL rejection', () => {
    const program = compileClaimsProgram();
    const plan = sqlStorePlanFromAreaEnv(program.areas.get('claims')!);
    const db = new DatabaseSync(':memory:');
    try {
      const adapter = createSqliteAdapter(db);
      const port = createSqlStorePort(adapter, plan);
      port.initializeSchema();

      expect(isSliceLoaded('slice_unloaded')).toBe(false);
      expect(sliceProvesAbsence('slice_unloaded', false)).toBe(false);
      expect(sliceProvesAbsence('slice_loaded_empty', false)).toBe(true);
      expect(sliceProvesAbsence('slice_missing_row', false)).toBe(true);
      expect(sliceProvesAbsence('slice_loaded_empty', true)).toBe(false);
      expect(
        doesSliceProveAbsence({
          ticketId: 'x',
          ticket: { kind: 'ticket_list_all', area: 'claims', entity: 'Claim' },
          loadState: 'slice_loaded_empty',
          truncated: true,
          rows: [],
        }),
      ).toBe(false);

      // Empty table slice vs missing single row
      expect(port.listAll('Claim')).toEqual([]);
      expect(port.getByKey('Claim', { t: 'string', v: 'missing' })).toBeUndefined();

      seedSqlFixture(adapter, plan);
      // Insert two extra claims for composite index eq/in/range tests with Decimal(18, 6) and large bigint Int.
      port.upsertRow(
        'Claim',
        2,
        { t: 'string', v: 'clm-2' },
        makeWireRowFields([
          ['id', { t: 'string', v: 'clm-2' }],
          ['org_id', { t: 'string', v: 'org-1' }],
          ['tenant', { t: 'string', v: 'acme' }],
          ['priority', { t: 'int', v: '20' }],
          ['amount', { t: 'decimal', m: '100000001', s: 6 }],
          ['payload', { t: 'bytes', h: '00ff10ab' }],
          [
            'detail',
            {
              t: 'record',
              typeName: 'MoneyDetail',
              fields: [
                ['amount', { t: 'decimal', m: '100000001', s: 6 }],
                ['note', { t: 'option', v: null }],
              ],
            },
          ],
          ['created_by', { t: 'string', v: 'bob' }],
          ['status', { t: 'string', v: 'open' }],
        ]),
      );
      port.upsertRow(
        'Claim',
        3,
        { t: 'string', v: 'clm-3' },
        makeWireRowFields([
          ['id', { t: 'string', v: 'clm-3' }],
          ['org_id', { t: 'string', v: 'org-1' }],
          ['tenant', { t: 'string', v: 'acme' }],
          ['priority', { t: 'int', v: '5' }],
          ['amount', { t: 'decimal', m: '999999999999', s: 6 }],
          ['payload', { t: 'bytes', h: '' }],
          [
            'detail',
            {
              t: 'record',
              typeName: 'MoneyDetail',
              fields: [
                ['amount', { t: 'decimal', m: '999999999999', s: 6 }],
                ['note', { t: 'option', v: null }],
              ],
            },
          ],
          ['created_by', { t: 'string', v: 'carol' }],
          ['status', { t: 'string', v: 'open' }],
        ]),
      );

      // Composite index: eq + IN
      const byIn = port.findByIndex('Claim', 'by_tenant_priority', {
        eqValues: [{ t: 'string', v: 'acme' }],
        inValues: [
          { t: 'int', v: '5' },
          { t: 'int', v: '20' },
        ],
        orderBy: [{ field: 'priority', dir: 'asc' }],
      });
      expect(byIn.map(r => r.fields.find(([k]) => k === 'id')![1])).toEqual([
        { t: 'string', v: 'clm-3' },
        { t: 'string', v: 'clm-2' },
      ]);

      // Composite index: eq + exact Decimal(18, 6) range
      const byRange = port.findByIndex('Claim', 'by_org_amount', {
        eqValues: [{ t: 'string', v: 'org-1' }],
        rangeLower: { op: '>=', value: { t: 'decimal', m: '100000001', s: 6 } },
        rangeUpper: { op: '<=', value: { t: 'decimal', m: '300000000', s: 6 } },
        orderBy: [{ field: 'amount', dir: 'desc' }],
      });
      expect(byRange.map(r => r.fields.find(([k]) => k === 'id')![1])).toEqual([
        { t: 'string', v: 'clm-1' },
        { t: 'string', v: 'clm-2' },
      ]);

      // Exact round-trip codec check for Bytes, Decimal, big Int, Option, nested record.
      const row = port.getByKey('Claim', { t: 'string', v: 'clm-1' })!;
      const pol = port.getByKey('Policy', { t: 'string', v: 'pol-1' })!;
      expect(decodeWireValue(pol.fields.find(([k]) => k === 'big_limit')![1])).toEqual({ kind: 'int', value: 9007199254740999123456n });
      expect(decodeWireValue(row.fields.find(([k]) => k === 'payload')![1])).toEqual({
        kind: 'bytes',
        value: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      });

      // Reject raw SQL field and ghost field in SnapshotEnvelope.
      expect(() =>
        validateSnapshotEnvelope({
          version: SNAPSHOT_PROTOCOL_VERSION,
          schemaDigest: plan.schemaDigest,
          area: 'claims',
          operation: 'approve_claim',
          args: [],
          attemptId: 'a',
          operationId: 'o',
          profile: 'p',
          suppliedExterns: [],
          loadedSlices: [],
          sql: 'SELECT * FROM secrets',
        }),
      ).toThrow(/raw SQL/i);

      const ghostEnv: SnapshotEnvelope = {
        version: SNAPSHOT_PROTOCOL_VERSION,
        schemaDigest: plan.schemaDigest,
        area: 'claims',
        operation: 'approve_claim',
        args: [],
        attemptId: 'a',
        operationId: 'o',
        profile: 'p',
        suppliedExterns: [],
        loadedSlices: [
          {
            ticketId: 't:x',
            ticket: { kind: 'ticket_get_by_key', area: 'claims', entity: 'Claim', key: { t: 'string', v: 'clm-1' } },
            loadState: 'slice_loaded_rows',
            rows: [
              {
                keyId: wireKeyId({ t: 'string', v: 'clm-1' }),
                handleId: 1,
                key: { t: 'string', v: 'clm-1' },
                fields: [['internal_memo', { t: 'string', v: 'leak' }]],
                rowVersion: 1,
              },
            ],
          },
        ],
      };
      expect(() => encodeSnapshotEnvelope(ghostEnv, new Set(['internal_memo']))).toThrow(/ghost field/i);
    } finally {
      db.close();
    }
  });

  test('G10: 3-round Claim -> Org -> Policy chain, seeded 1-round shortcut, nonprogress E828, and exact max_ffi_rounds boundary', () => {
    const program = compileClaimsProgram();
    const plan = sqlStorePlanFromAreaEnv(program.areas.get('claims')!);
    const db = new DatabaseSync(':memory:');
    try {
      const adapter = createSqliteAdapter(db);
      seedSqlFixture(adapter, plan);
      const port = createSqlStorePort(adapter, plan);

      const stepChain = (env: SnapshotEnvelope): TurnResult => {
        const claimSlice = env.loadedSlices.find(s => s.ticket.kind === 'ticket_get_by_key' && s.ticket.entity === 'Claim');
        if (!claimSlice) {
          return { kind: 'need_reads', tickets: [{ kind: 'ticket_get_by_key', area: 'claims', entity: 'Claim', key: env.args[0]! }] };
        }
        const claimRow = claimSlice.rows[0]!;
        const orgId = claimRow.fields.find(([k]) => k === 'org_id')![1];
        const orgSlice = env.loadedSlices.find(s => s.ticket.kind === 'ticket_get_by_key' && s.ticket.entity === 'Organization');
        if (!orgSlice) {
          return { kind: 'need_reads', tickets: [{ kind: 'ticket_get_by_key', area: 'claims', entity: 'Organization', key: orgId }] };
        }
        const polId = orgSlice.rows[0]!.fields.find(([k]) => k === 'policy_id')![1];
        const polSlice = env.loadedSlices.find(s => s.ticket.kind === 'ticket_get_by_key' && s.ticket.entity === 'Policy');
        if (!polSlice) {
          return { kind: 'need_reads', tickets: [{ kind: 'ticket_get_by_key', area: 'claims', entity: 'Policy', key: polId }] };
        }
        return {
          kind: 'done',
          outcome: { status: 'ok', value: { t: 'string', v: 'approved' } },
          batch: {
            schemaDigest: env.schemaDigest,
            attemptId: env.attemptId,
            ops: [{ op: 'set_state', area: 'claims', field: 'processed_count', value: { t: 'int', v: '1' } }],
          },
        };
      };

      // Exact round limit = 3 succeeds on final invocation at rounds == 3.
      const res3 = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'approve_claim', args: [{ t: 'string', v: 'clm-1' }], operationId: 'chain-ok', isMutating: true },
        stepChain,
        { maxFfiRounds: 3 },
      );
      expect(res3.status).toBe('ok');
      if (res3.status === 'ok') expect(res3.rounds).toBe(3);

      // Reset state and verify limit - 1 (2) aborts with E828 and zero writes!
      port.setState('processed_count', { t: 'int', v: '0' });
      const res2 = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'approve_claim', args: [{ t: 'string', v: 'clm-1' }], operationId: 'chain-limit', isMutating: true },
        stepChain,
        { maxFfiRounds: 2 },
      );
      expect(res2.status).toBe('aborted');
      if (res2.status === 'aborted') expect(res2.code).toBe('E828');
      expect(port.getState('processed_count')).toEqual({ t: 'int', v: '0' });

      // Seeded 1-round shortcut produces identical outcome & post-state.
      const seedClaim = port.getByKey('Claim', { t: 'string', v: 'clm-1' })!;
      const seedOrg = port.getByKey('Organization', { t: 'string', v: 'org-1' })!;
      const resSeeded = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        {
          operation: 'approve_claim',
          args: [{ t: 'string', v: 'clm-1' }],
          operationId: 'chain-seeded',
          isMutating: true,
          seedSlices: [
            {
              ticketId: 'seed-c',
              ticket: { kind: 'ticket_get_by_key', area: 'claims', entity: 'Claim', key: { t: 'string', v: 'clm-1' } },
              loadState: 'slice_loaded_rows',
              rows: [seedClaim],
            },
            {
              ticketId: 'seed-o',
              ticket: { kind: 'ticket_get_by_key', area: 'claims', entity: 'Organization', key: { t: 'string', v: 'org-1' } },
              loadState: 'slice_loaded_rows',
              rows: [seedOrg],
            },
          ],
        },
        stepChain,
      );
      expect(resSeeded.status).toBe('ok');
      if (resSeeded.status === 'ok') {
        expect(resSeeded.rounds).toBe(1);
        expect(resSeeded.outcome.value).toEqual({ t: 'string', v: 'approved' });
      }

      // Repeated ticket non-progress aborts with E828 and zero writes.
      port.setState('processed_count', { t: 'int', v: '0' });
      const resNonProg = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'approve_claim', args: [{ t: 'string', v: 'clm-1' }], operationId: 'nonprog', isMutating: true },
        () => ({ kind: 'need_reads', tickets: [{ kind: 'ticket_state_field', area: 'claims', field: 'processed_count' }] }),
      );
      expect(resNonProg.status).toBe('aborted');
      if (resNonProg.status === 'aborted') expect(resNonProg.code).toBe('E828');
      expect(port.getState('processed_count')).toEqual({ t: 'int', v: '0' });
    } finally {
      db.close();
    }
  });

  test('G11: concurrent writer retry, refusal rollback, uncertain commit recovery, active-tx E822 trap, and all 4 fault controls', async () => {
    const program = compileClaimsProgram();
    const plan = sqlStorePlanFromAreaEnv(program.areas.get('claims')!);
    const db = new DatabaseSync(':memory:');
    try {
      const adapter = createSqliteAdapter(db);
      seedSqlFixture(adapter, plan);
      const port = createSqlStorePort(adapter, plan);

      // 1. Concurrent writer conflict -> fresh retry with new attemptId & zero reused slices.
      const seenAttemptIds: string[] = [];
      const seenLoadedCounts: number[] = [];
      let injectedConflict = false;
      let pendingExternalCommit = false;
      const conflictAdapter: SqlAdapter = {
        ...adapter,
        rollback: () => {
          adapter.rollback();
          if (pendingExternalCommit) {
            pendingExternalCommit = false;
            // Concurrent writer's committed update survives attempt 1's rollback on the real DB!
            adapter
              .prepare('UPDATE __canon_state SET value_json = ?, row_version = row_version + 1 WHERE area = ? AND field_name = ?')
              .run(canonicalJson({ t: 'int', v: '10' }), 'claims', 'processed_count');
          }
        },
      };
      const conflictRes = executeSqlDecisionTurnLoop(
        conflictAdapter,
        plan,
        { operation: 'bump', args: [], operationId: 'op-retry', isMutating: true },
        env => {
          if (env.loadedSlices.length === 0) {
            seenAttemptIds.push(env.attemptId);
            seenLoadedCounts.push(env.loadedSlices.length);
            return { kind: 'need_reads', tickets: [{ kind: 'ticket_state_field', area: 'claims', field: 'processed_count' }] };
          }
          const cur = Number((env.loadedSlices[0]!.stateValue as { v: string }).v);
          return {
            kind: 'done',
            outcome: { status: 'ok', value: { t: 'int', v: String(cur + 1) } },
            batch: {
              schemaDigest: env.schemaDigest,
              attemptId: env.attemptId,
              ops: [{ op: 'set_state', area: 'claims', field: 'processed_count', value: { t: 'int', v: String(cur + 1) } }],
            },
          };
        },
        {
          beforeCommitHook: attempt => {
            if (attempt === 1 && !injectedConflict) {
              injectedConflict = true;
              pendingExternalCommit = true;
              adapter
                .prepare('UPDATE __canon_state SET value_json = ?, row_version = row_version + 1 WHERE area = ? AND field_name = ?')
                .run(canonicalJson({ t: 'int', v: '10' }), 'claims', 'processed_count');
            }
          },
        },
      );
      expect(conflictRes.status).toBe('ok');
      if (conflictRes.status === 'ok') {
        expect(conflictRes.attempts).toBe(2);
        expect(conflictRes.outcome.value).toEqual({ t: 'int', v: '11' });
      }
      expect(seenAttemptIds.length).toBe(2);
      expect(seenAttemptIds[0]).not.toBe(seenAttemptIds[1]);
      expect(seenLoadedCounts).toEqual([0, 0]);
      expect(port.getState('processed_count')).toEqual({ t: 'int', v: '11' });

      // 2. Domain refusal rolls back cleanly; non-empty batch on refusal aborts protocol failure.
      const refOk = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'approve_claim', args: [{ t: 'string', v: 'missing' }], operationId: 'op-ref-ok', isMutating: true },
        env => evaluatePartialSnapshotTurn(program, 'claims', env),
      );
      expect(refOk.status).toBe('refused');
      expect(port.getState('processed_count')).toEqual({ t: 'int', v: '11' });

      const refBad = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'approve_claim', args: [{ t: 'string', v: 'missing' }], operationId: 'op-ref-bad', isMutating: true },
        env => ({
          kind: 'done',
          outcome: { status: 'refused', error: { t: 'string', v: 'nope' } },
          batch: {
            schemaDigest: env.schemaDigest,
            attemptId: env.attemptId,
            ops: [{ op: 'set_state', area: 'claims', field: 'processed_count', value: { t: 'int', v: '999' } }],
          },
        }),
      );
      expect(refBad.status).toBe('aborted');
      if (refBad.status === 'aborted') expect(refBad.code).toBe('PROTOCOL_FAILURE');
      expect(port.getState('processed_count')).toEqual({ t: 'int', v: '11' });

      // 3. Uncertain commit recovery via durable operationId returns original committed outcome without second write.
      let commits = 0;
      const uncertainAdapter: SqlAdapter = {
        ...adapter,
        commit: () => {
          commits += 1;
          adapter.commit();
          if (commits === 1) throw new SqlUncertainCommitError('simulated lost ack after commit');
        },
      };
      const uncertainRes = executeSqlDecisionTurnLoop(
        uncertainAdapter,
        plan,
        { operation: 'bump', args: [], operationId: 'op-uncertain', isMutating: true },
        env => ({
          kind: 'done',
          outcome: { status: 'ok', value: { t: 'int', v: '12' } },
          batch: {
            schemaDigest: env.schemaDigest,
            attemptId: env.attemptId,
            ops: [{ op: 'set_state', area: 'claims', field: 'processed_count', value: { t: 'int', v: '12' } }],
          },
        }),
      );
      expect(uncertainRes.status).toBe('ok');
      if (uncertainRes.status === 'ok') {
        expect(uncertainRes.recoveredFromReceipt).toBe(true);
        expect(uncertainRes.outcome.value).toEqual({ t: 'int', v: '12' });
      }
      expect(commits).toBe(1);
      expect(port.getState('processed_count')).toEqual({ t: 'int', v: '12' });

      // 4. Active-tx port call inside SQL tx traps E822 and rolls back.
      const trapRes = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'trap', args: [], operationId: 'op-trap', isMutating: true },
        () => {
          assertNotInActiveTx('BillingPort', 'charge');
          return {
            kind: 'done',
            outcome: { status: 'ok', value: { t: 'unit' } },
            batch: { schemaDigest: plan.schemaDigest, attemptId: 'x', ops: [] },
          };
        },
      );
      expect(trapRes.status).toBe('aborted');
      if (trapRes.status === 'aborted') expect(trapRes.code).toBe('E822');

      // 5. Differential transaction harness & fault-injection failure controls (Findings #1, #2, #3, #8):
      const cloneSnapshotDb = () => {
        const snapDb = new DatabaseSync(':memory:');
        const snapAdapter = createSqliteAdapter(snapDb);
        const snapPort = createSqlStorePort(snapAdapter, plan);
        snapPort.initializeSchema();
        snapPort.setState('processed_count', port.getState('processed_count') ?? { t: 'int', v: '0' });
        for (const entity of ['Policy', 'Organization', 'Claim']) {
          for (const row of port.listAll(entity)) {
            snapPort.upsertRow(entity, row.handleId, row.key, row.fields);
          }
        }
        return { snapDb, snapAdapter, snapPort };
      };

      const runApproveTx = (opts: Parameters<typeof evaluatePartialSnapshotTurn>[3], opId: string) => {
        const { snapDb, snapAdapter, snapPort } = cloneSnapshotDb();
        try {
          const res = executeSqlDecisionTurnLoop(
            snapAdapter,
            plan,
            { operation: 'approve_claim', args: [{ t: 'string', v: 'clm-1' }], operationId: opId, isMutating: true },
            env => evaluatePartialSnapshotTurn(program, 'claims', env, opts),
          );
          return {
            status: res.status,
            outcome: res.status === 'ok' ? res.outcome : undefined,
            batchOpCount: res.status === 'ok' ? res.batch.ops.length : 0,
            processedCount: snapPort.getState('processed_count'),
            claimStatus: snapPort.getByKey('Claim', { t: 'string', v: 'clm-1' })?.fields.find(([k]) => k === 'status')?.[1],
            rounds: res.rounds,
          };
        } finally {
          snapDb.close();
        }
      };

      // Independently hardcoded expected outcome, batch shape, and committed SQL post-state (Finding #8).
      // Seeded state has processed_count = 12 and clm-1.status = "open".
      // In Canon semantics `return c.status` reads pre-state ("open"), while committed post-state is "approved".
      const INDEPENDENT_EXPECTED = {
        status: 'ok' as const,
        outcome: { createdHandles: [] as readonly unknown[], status: 'ok' as const, value: { t: 'string' as const, v: 'open' } },
        batchOpCount: 2,
        processedCount: { t: 'int' as const, v: '13' },
        claimStatus: { t: 'string' as const, v: 'approved' },
      };

      const diffMatchesIndependent = (actual: ReturnType<typeof runApproveTx>): { ok: boolean; reason?: string } => {
        if (actual.status !== INDEPENDENT_EXPECTED.status) {
          return { ok: false, reason: `status ${actual.status} != ${INDEPENDENT_EXPECTED.status}` };
        }
        if (canonicalJson(actual.outcome) !== canonicalJson(INDEPENDENT_EXPECTED.outcome)) {
          return {
            ok: false,
            reason: `outcome mismatch: ${canonicalJson(actual.outcome)} != ${canonicalJson(INDEPENDENT_EXPECTED.outcome)}`,
          };
        }
        if (actual.batchOpCount !== INDEPENDENT_EXPECTED.batchOpCount) {
          return { ok: false, reason: `batch ops ${actual.batchOpCount} != ${INDEPENDENT_EXPECTED.batchOpCount}` };
        }
        if (canonicalJson(actual.processedCount) !== canonicalJson(INDEPENDENT_EXPECTED.processedCount)) {
          return { ok: false, reason: 'processed_count post-state mismatch' };
        }
        if (canonicalJson(actual.claimStatus) !== canonicalJson(INDEPENDENT_EXPECTED.claimStatus)) {
          return { ok: false, reason: 'claim status post-state mismatch' };
        }
        return { ok: true };
      };

      const cleanTx = runApproveTx(undefined, 'ref-clean');
      expect(diffMatchesIndependent(cleanTx)).toEqual({ ok: true });

      // Control 1: unloaded slice treated as empty diverges from independent expected outcome/post-state.
      const ctrl1 = runApproveTx({ faultUnloadedAsEmpty: true }, 'ctrl-1');
      expect(diffMatchesIndependent(ctrl1).ok).toBe(false);
      expect(ctrl1.status).toBe('refused');

      // Control 2: dropped write diverges from independent expected batch & post-state.
      const ctrl2 = runApproveTx({ faultDropWrite: true }, 'ctrl-2');
      expect(diffMatchesIndependent(ctrl2).ok).toBe(false);

      // Control 3: provisional batch leaked during round 0 diverges from independent expected outcome/post-state.
      const ctrl3 = runApproveTx({ faultLeakProvisionalBatch: true }, 'ctrl-3');
      expect(diffMatchesIndependent(ctrl3).ok).toBe(false);

      // Control 4: corrupted wire decimal/bytes decoding is rejected loudly.
      expect(() => decodeWireValue({ t: 'bytes', h: 'zz00' })).toThrow(/bytes hex/i);
      expect(() => decodeWireValue({ t: 'decimal', m: '12.34', s: 2 })).toThrow(/decimal\.m/i);
      expect(() => decodeWireValue({ t: 'decimal', m: '100', s: 99 })).toThrow(/decimal scale/i);
      expect(decodeTurnResult(encodeTurnResult({ kind: 'need_reads', tickets: [] }))).toEqual({ kind: 'need_reads', tickets: [] });
      const emptyEnv: SnapshotEnvelope = {
        version: SNAPSHOT_PROTOCOL_VERSION,
        schemaDigest: plan.schemaDigest,
        area: 'claims',
        operation: 'approve_claim',
        args: [{ t: 'string', v: 'clm-1' }],
        attemptId: 'enc-1',
        operationId: 'enc-1',
        profile: 'test',
        suppliedExterns: [],
        loadedSlices: [],
      };
      expect(decodeSnapshotEnvelope(encodeSnapshotEnvelope(emptyEnv))).toEqual(emptyEnv);

      // Regression #1: stale schemaDigest, stale attemptId, cross-area, unknown field, and missing required field rejected atomically.
      const beforeCount = port.getState('processed_count');
      const badBatchRes = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'bad_batch', args: [], operationId: 'op-bad-batch', isMutating: true },
        () => ({
          kind: 'done',
          outcome: { status: 'ok', value: { t: 'unit' } },
          batch: {
            schemaDigest: 'WRONG_DIGEST',
            attemptId: 'OLD_ATTEMPT',
            ops: [{ op: 'set_state', area: 'other_area', field: 'processed_count', value: { t: 'int', v: '999' } }],
          },
        }),
      );
      expect(badBatchRes.status).toBe('aborted');
      if (badBatchRes.status === 'aborted') expect(badBatchRes.code).toBe('PROTOCOL_FAILURE');
      expect(port.getState('processed_count')).toEqual(beforeCount);
      const otherRow = adapter.prepare('SELECT value_json FROM __canon_state WHERE area = ?').get('other_area');
      expect(otherRow).toBeUndefined();

      const crossAreaRes = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'cross_area', args: [], operationId: 'op-cross-area', isMutating: true },
        env => ({
          kind: 'done',
          outcome: { status: 'ok', value: { t: 'unit' } },
          batch: {
            schemaDigest: env.schemaDigest,
            attemptId: env.attemptId,
            ops: [{ op: 'set_state', area: 'other_area', field: 'processed_count', value: { t: 'int', v: '999' } }],
          },
        }),
      );
      expect(crossAreaRes.status).toBe('aborted');
      expect(adapter.prepare('SELECT value_json FROM __canon_state WHERE area = ?').get('other_area')).toBeUndefined();

      expect(port.getByKey('Policy', { t: 'string', v: 'pol-bad' })).toBeUndefined();
      const unknownFieldRes = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'unknown_field', args: [], operationId: 'op-unknown-field', isMutating: true },
        env => ({
          kind: 'done',
          outcome: { status: 'ok', value: { t: 'unit' } },
          batch: {
            schemaDigest: env.schemaDigest,
            attemptId: env.attemptId,
            ops: [
              {
                op: 'upsert_row',
                area: 'claims',
                entity: 'Policy',
                keyId: wireKeyId({ t: 'string', v: 'pol-bad' }),
                handleId: 99,
                key: { t: 'string', v: 'pol-bad' },
                fields: [
                  ['id', { t: 'string', v: 'pol-bad' }],
                  ['ghost_bogus', { t: 'int', v: '1' }],
                ],
              },
            ],
          },
        }),
      );
      expect(unknownFieldRes.status).toBe('aborted');
      if (unknownFieldRes.status === 'aborted') expect(unknownFieldRes.code).toBe('PROTOCOL_FAILURE');
      expect(port.getByKey('Policy', { t: 'string', v: 'pol-bad' })).toBeUndefined();

      const missingFieldRes = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'missing_field', args: [], operationId: 'op-missing-field', isMutating: true },
        env => ({
          kind: 'done',
          outcome: { status: 'ok', value: { t: 'unit' } },
          batch: {
            schemaDigest: env.schemaDigest,
            attemptId: env.attemptId,
            ops: [
              {
                op: 'upsert_row',
                area: 'claims',
                entity: 'Policy',
                keyId: wireKeyId({ t: 'string', v: 'pol-miss' }),
                handleId: 100,
                key: { t: 'string', v: 'pol-miss' },
                fields: [['id', { t: 'string', v: 'pol-miss' }]],
              },
            ],
          },
        }),
      );
      expect(missingFieldRes.status).toBe('aborted');
      if (missingFieldRes.status === 'aborted') expect(missingFieldRes.code).toBe('PROTOCOL_FAILURE');
      expect(port.getByKey('Policy', { t: 'string', v: 'pol-miss' })).toBeUndefined();

      // Regression #3: reusing operationId with different args fails on BOTH initial lookup and uncertain-commit recovery.
      const conflictReuse = executeSqlDecisionTurnLoop(
        adapter,
        plan,
        { operation: 'bump', args: [{ t: 'string', v: 'different-arg' }], operationId: 'op-uncertain', isMutating: true },
        env => ({
          kind: 'done',
          outcome: { status: 'ok', value: { t: 'int', v: '77' } },
          batch: {
            schemaDigest: env.schemaDigest,
            attemptId: env.attemptId,
            ops: [{ op: 'set_state', area: 'claims', field: 'processed_count', value: { t: 'int', v: '77' } }],
          },
        }),
      );
      expect(conflictReuse.status).toBe('aborted');
      if (conflictReuse.status === 'aborted') expect(conflictReuse.code).toBe('PROTOCOL_FAILURE');
      expect(port.getState('processed_count')).toEqual(beforeCount);

      // Regression #2: ACTUAL generated TS port guard emitted by `emitTsPortsModule` traps E822 inside SQL tx with 0 provider calls!
      const portSpec = `canon 1.0\narea billing_tx\npub enum ChargeErr = failed\npub port BillingPort because "Guard test." {\n  @idempotent\n  op charge(op_id: String(len: 1..64)) -> Result<String, ChargeErr> because "Charge outside tx."\n}\n`;
      const pAst = parse(portSpec, 'billing_tx.canon', { checkFileName: false });
      const pProg = checkProgram([{ file: 'billing_tx.canon', ast: pAst.ast! }], { skipRuntimeChecks: true }).program;
      const pArea = pProg.areas.get('billing_tx')!;
      const portPlans = [...buildAreaPortPlans(pArea, pProg, []).values()];
      const tmpPortDir = mkdtempSync(join(tmpdir(), 'canon-g11-port-'));
      try {
        const portPath = join(tmpPortDir, 'billing_tx.ports.canon.ts');
        writeFileSync(portPath, emitTsPortsModule('billing_tx', portPlans, { area: pArea, program: pProg }), 'utf8');
        const genPortMod = (await import(pathToFileURL(portPath).href)) as {
          guardBillingPortPort: (raw: { charge(opId: string): Promise<{ ok: true; value: string }> }) => {
            charge(opId: string): Promise<{ ok: true; value: string }>;
          };
          CanonPortError: new (code: string, msg: string) => Error & { code: string };
        };
        let providerInvocations = 0;
        const guardedPort = genPortMod.guardBillingPortPort({
          async charge(opId: string) {
            providerInvocations += 1;
            return { ok: true, value: `charged:${opId}` };
          },
        });
        let capturedPromise: Promise<unknown> | undefined;
        let sawSyncActive = false;
        const genPortRes = executeSqlDecisionTurnLoop(
          adapter,
          plan,
          { operation: 'gen_port_trap', args: [], operationId: 'op-gen-port', isMutating: true },
          () => {
            capturedPromise = guardedPort.charge('c-1');
            const txCtx = (globalThis as Record<symbol, { isActive(): boolean } | undefined>)[Symbol.for('canon.activeTxContext')];
            sawSyncActive = txCtx?.isActive() === true;
            if (sawSyncActive) {
              throw new Error('E822: generated port guard trapped active SQL transaction');
            }
            return {
              kind: 'done',
              outcome: { status: 'ok', value: { t: 'unit' } },
              batch: { schemaDigest: plan.schemaDigest, attemptId: 'x', ops: [] },
            };
          },
        );
        expect(sawSyncActive).toBe(true);
        expect(genPortRes.status).toBe('aborted');
        if (genPortRes.status === 'aborted') expect(genPortRes.code).toBe('E822');
        expect(capturedPromise).toBeDefined();
        let caughtErr: unknown;
        try {
          await capturedPromise;
        } catch (err) {
          caughtErr = err;
        }
        expect(caughtErr).toBeInstanceOf(genPortMod.CanonPortError);
        expect((caughtErr as { code?: string }).code).toBe('E822');
        expect(providerInvocations).toBe(0);
      } finally {
        rmSync(tmpPortDir, { recursive: true, force: true });
      }
    } finally {
      db.close();
    }
  });

  test('Public @laros/canon/targets/ts exports work directly with bun:sqlite Database', async () => {
    const { Database } = await import('bun:sqlite');
    const pub = await import('../../src/targets/ts/index.ts');
    const program = compileClaimsProgram();
    const area = program.areas.get('claims')!;
    const plan = pub.sqlStorePlanFromAreaEnv(area);
    const bunDb = new Database(':memory:');
    try {
      const adapter = pub.createSqliteAdapter(bunDb);
      pub.initializeSqlSchema(adapter, plan);

      // bun:sqlite returns null on stmt.get() miss; adapter must normalize to undefined (missing_row).
      expect(
        adapter.prepare('SELECT field_name FROM __canon_state WHERE area = ? AND field_name = ?').get('claims', 'missing'),
      ).toBeUndefined();

      const port = pub.createSqlStorePort(adapter, plan);
      expect(port.getByKey('Claim', { t: 'string', v: 'nope' })).toBeUndefined();

      const res = port.runDecision(
        { operationId: 'bun-sqlite-op-1', operation: 'approve_claim', isMutating: true, args: [{ t: 'string', v: 'c1' }] },
        env => ({
          kind: 'done',
          outcome: { status: 'ok', value: { t: 'string', v: 'approved' } },
          batch: {
            schemaDigest: env.schemaDigest,
            attemptId: env.attemptId,
            ops: [{ op: 'set_state', area: 'claims', field: 'processed_count', value: { t: 'int', v: '42' } }],
          },
        }),
      );
      expect(res.status).toBe('ok');
      expect(port.getState('processed_count')).toEqual({ t: 'int', v: '42' });
    } finally {
      bunDb.close();
    }
  });
});
