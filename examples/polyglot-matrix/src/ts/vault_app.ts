import type { Envelope, ExternalHandle, OwnerEmail, PositiveCents, VaultName } from '../../gen/vault_policy.types.gen.ts';
import {
  active_positive_names,
  audit_actor,
  authorize_event,
  b64_blob_echo,
  b64url_blob_echo,
  build_tier_map,
  comprehension_squares,
  comprehension_tags,
  describe_tiers,
  duration_roundtrip_ms,
  effective_fee,
  fee_waived,
  group_by_parity,
  http_status_code,
  is_digest_after,
  join_all_caps,
  label_non_empty,
  lattice_join_cap,
  raw_blob_echo,
  raw_payload_tag,
  sort_dedup_scores,
  sum_amounts,
  tag_digest,
  tagged_note_label,
  tree_is_leaf,
  trust_promoted,
  window_active,
} from '../../gen/vault_policy.rules.gen.ts';
import { MAX_PARENT_HOPS, type Account, type ChildEntry, type DisplayMeta, type TenantAudit } from '../../gen/vault_ledger.types.gen.ts';
import { ancestor_chain, region_code, root_account } from '../../gen/vault_ledger.rules.gen.ts';
import { batchSeed, bulkBumpRev, chargeFee, closeAccount, openAccount, rotateAuditTag, waiveAnyGuest } from '../../gen/vault_ledger.commands.canon.ts';
import { stepVaultLedgerAction } from '../../gen/vault_ledger.machine.gen.ts';
import type { BundleRecord, PublicAccount, PublicBundle, PublicChild, RedactedSecret } from '../../gen/vault_views.types.gen.ts';

export const VAULT_POLICY_API = {
  active_positive_names,
  audit_actor,
  authorize_event,
  b64_blob_echo,
  b64url_blob_echo,
  build_tier_map,
  comprehension_squares,
  comprehension_tags,
  describe_tiers,
  duration_roundtrip_ms,
  effective_fee,
  fee_waived,
  group_by_parity,
  http_status_code,
  is_digest_after,
  join_all_caps,
  label_non_empty,
  lattice_join_cap,
  raw_blob_echo,
  raw_payload_tag,
  sort_dedup_scores,
  sum_amounts,
  tag_digest,
  tagged_note_label,
  tree_is_leaf,
  trust_promoted,
  window_active,
} as const;

export const VAULT_LEDGER_API = {
  ancestor_chain,
  region_code,
  root_account,
  openAccount,
  chargeFee,
  rotateAuditTag,
  batchSeed,
  closeAccount,
  waiveAnyGuest,
  bulkBumpRev,
  stepVaultLedgerAction,
  maxParentHops: MAX_PARENT_HOPS,
} as const;

export type VaultContractTypes = {
  handle: ExternalHandle;
  cents: PositiveCents;
  name: VaultName;
  email: OwnerEmail;
  envelope: Envelope<string>;
  maxHops: typeof MAX_PARENT_HOPS;
  audit: TenantAudit;
  display: DisplayMeta;
  child: ChildEntry;
  account: Account;
  publicChild: PublicChild;
  secretBadge: RedactedSecret;
  publicAccount: PublicAccount;
  bundle: BundleRecord;
  publicBundle: PublicBundle;
};
