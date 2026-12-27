//! Owned Rust consumer referencing all generated polyglot-matrix contracts.

use crate::r#gen::vault_policy::{
    Envelope, ExternalHandle, OwnerEmail, PositiveCents, VaultName,
    fn_active_positive_names, fn_audit_actor, fn_authorize_event, fn_b64_blob_echo,
    fn_b64url_blob_echo, fn_build_tier_map,
    fn_comprehension_squares, fn_comprehension_tags, fn_describe_tiers,
    fn_duration_roundtrip_ms, fn_effective_fee, fn_fee_waived, fn_group_by_parity,
    fn_http_status_code, fn_is_digest_after, fn_join_all_caps, fn_label_non_empty,
    fn_lattice_join_cap, fn_raw_blob_echo, fn_raw_payload_tag, fn_sort_dedup_scores, fn_sum_amounts,
    fn_tag_digest, fn_tagged_note_label, fn_tree_is_leaf, fn_trust_promoted, fn_window_active,
};
use crate::r#gen::vault_ledger::{Account, ChildEntry, DisplayMeta, fn_ancestor_chain, fn_region_code, fn_root_account};
use crate::r#gen::vault_views::{BundleRecord, PublicAccount, PublicBundle, PublicChild, RedactedSecret};

fn _touch_all_contracts() {
    let _ = (
        std::any::type_name::<ExternalHandle>(),
        std::any::type_name::<PositiveCents>(),
        std::any::type_name::<VaultName>(),
        std::any::type_name::<OwnerEmail>(),
        std::any::type_name::<Envelope<String>>(),
        std::any::type_name::<DisplayMeta>(),
        std::any::type_name::<ChildEntry>(),
        std::any::type_name::<Account>(),
        std::any::type_name::<PublicChild>(),
        std::any::type_name::<RedactedSecret>(),
        std::any::type_name::<PublicAccount>(),
        std::any::type_name::<BundleRecord>(),
        std::any::type_name::<PublicBundle>(),
    );
    let _ = (
        fn_effective_fee,
        fn_sum_amounts,
        fn_describe_tiers,
        fn_is_digest_after,
        fn_tag_digest,
        fn_window_active,
        fn_active_positive_names,
        fn_audit_actor,
        fn_b64_blob_echo,
        fn_b64url_blob_echo,
        fn_raw_payload_tag,
        fn_tagged_note_label,
        fn_tree_is_leaf,
        fn_http_status_code,
        fn_duration_roundtrip_ms,
        fn_sort_dedup_scores,
        fn_group_by_parity,
        fn_comprehension_squares,
        fn_comprehension_tags,
        fn_join_all_caps,
        fn_raw_blob_echo,
        fn_label_non_empty,
        fn_build_tier_map,
        fn_authorize_event,
        fn_lattice_join_cap,
        fn_trust_promoted,
        fn_fee_waived,
        fn_ancestor_chain,
        fn_region_code,
        fn_root_account,
    );
}
