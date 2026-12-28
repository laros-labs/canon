// Expected results derived from the matrix domain specifications and input vectors.
export const PURE = {
  effective_fee: '2.5000',
  is_digest_after: true,
  tag_digest: 'abdeadbeef',
  active_positive_names: [2, 4],
  fee_waived_admin: true,
  fee_waived_staff_t: true,
  fee_waived_staff_f: false,
  fee_waived_guest_t: false,
  lattice_join_cap: 'cap_full',
  trust_promoted: 'attested',
  auth_staff_ok: true,
  auth_guest_no: false,
  http_ok: 200,
  duration_ms: 1234,
  sorted_desc: [3, 2, 1],
  squares: [4, 9],
  tags: [0, 2],
  join_caps: 'cap_full',
  parity_keys: ['0', '1'],
  raw_roundtrip_hex: 'fffe',
  b64_hex: 'cafe',
  b64url_hex: 'fbff',
  audit_actor: 'u-1',
  tagged_label: 'note-1',
  tree_leaf: true,
  raw_payload_tag: 'int',
};

const account = {
  account_id: 'acct-1', tenantId: 't1', label: 'Primary', tier: 'staff',
  balance: '90.0000', digest: 'deadbeef', hasSecret: true,
};
const guestAccount = {
  ...account, secretNote: { tag: 'none' }, secretBadge: { kind: 'redacted' },
};
const guestBundle = {
  id: 'b-1', child: { id: 'c-1', label: 'Child1', secret: { tag: 'none' } },
};
export const VIEWS = {
  account_guest1: guestAccount,
  account_guest2: guestAccount,
  account_admin1: {
    ...account, secretNote: { tag: 'some', value: 'top-secret-A' },
    secretBadge: { kind: 'shown', args: ['top-secret-A'] },
  },
  bundle_guest1: guestBundle,
  bundle_guest2: guestBundle,
  bundle_admin1: {
    id: 'b-1', child: { id: 'c-1', label: 'Child1', secret: { tag: 'some', value: 'child-secret-A' } },
  },
};

const opened = { id: 'acct-1', balance: '100.0000', rev: 0, tenant_id: 't1' };
const charged = { id: 'acct-1', balance: '90.0000', rev: 1, tenant_id: 't1' };
const guest = { id: 'g1', balance: '0.0000', rev: 0, tenant_id: 't1' };
const waived = { ...guest, rev: 1 };
export const TRACE = {
  open_ok: { ok: true, id: 'acct-1' },
  open_neg_refused: { ok: false, error: 'negative_initial' },
  charge1_ok: { ok: true, fee: '10.0000' },
  charge2_refused: { ok: false, error: 'insufficient_funds' },
  seed_ok: true,
  waive_picked: 'g1',
  close_guest_ok: true,
  close_acct_refused: { ok: false, error: 'non_zero_balance' },
  bump_ok: true,
  final_balance: '90.0000',
  final_rev: 2,
  live_count: 1,
  snapshots: {
    open_ok: [opened],
    open_neg_refused: [opened],
    charge1_ok: [charged],
    charge2_refused: [charged],
    seed_ok: [charged, guest],
    waive_picked: [charged, waived],
    close_guest_ok: [charged],
    close_acct_refused: [charged],
    bump_ok: [{ ...charged, rev: 2 }],
  },
};
