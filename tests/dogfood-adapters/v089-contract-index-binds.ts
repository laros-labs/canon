import { CanonConfigError, parseCanonConfig } from '../../src/core/config.ts';
import { buildEmitterProgramBundle } from '../../src/core/emitter.ts';
import { buildTsContractAllowlist, buildTsGeneratedContractIndex, suggestContractImport } from '../../src/targets/ts/contract-index-ts.ts';
import {
  classifyContractCandidate,
  contractNameAffinity,
  isContractDuplicateAllowed,
  lookupContractsByMembers,
} from '../../src/targets/ts/contract-index.ts';
import { tsFamilyEmitter } from '../../src/targets/ts/family.ts';
import { tsTargetPlugin } from '../../src/targets/ts/plugin.ts';
import { checkSpecsProgram, memoCase, withTempDir } from './v089-enum-companions-helpers.ts';

function verifyEmitterParity(runtimeMode: 'shared' | 'inline'): boolean {
  const splitLine = runtimeMode === 'shared' ? 'split = ["types", "rules"]\n' : '';
  const cfg = parseCanonConfig(`[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"
[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "${runtimeMode}"
file_suffix = ".canon.ts"
${splitLine}function_case = "camel"
exports = "pub_only"
`);
  const ownerSpec = `canon 1.0
area defs
pub enum ActionInput = act_a | act_b | act_c
pub lattice Tier = low < mid < high
`;
  const consumerSpec = `canon 1.0
area app
use defs::{ ActionInput, Tier }
pub enum AppFlag = f_one | f_two | f_three
pub rule check_it(a: ActionInput, t: Tier, f: AppFlag) -> Bool because "Uses imported and local enums." = a == act_a and t >= mid and f == f_one
`;
  const prog = checkSpecsProgram([
    { path: 'specs/defs.canon', content: ownerSpec },
    { path: 'specs/app.canon', content: consumerSpec },
  ]);
  const emitted = tsFamilyEmitter.emitProgram!({
    bundle: buildEmitterProgramBundle(prog, cfg.codec),
    options: { features: ['app'], codec: cfg.codec, codegen: cfg.codegen.ts as Readonly<Record<string, unknown>> | undefined },
  });
  const byPath = new Map(emitted.map(f => [f.path, f.content]));
  const idx = buildTsGeneratedContractIndex(prog, cfg);

  const act = idx.byTypeKey.get('defs::ActionInput');
  const tier = idx.byTypeKey.get('defs::Tier');
  const flag = idx.byTypeKey.get('app::AppFlag');
  if (act === undefined || tier === undefined || flag === undefined) return false;
  if (act.generatedName !== 'ActionInput_Type') return false;

  for (const c of [act, tier, flag]) {
    if (c.visibility !== 'contract_exported' || c.emissions.length === 0) return false;
    for (const em of c.emissions) {
      const text = byPath.get(em.file);
      if (text === undefined || em.membersExport === undefined) return false;
      if (!text.includes(`export type ${em.typeExport} =`)) return false;
      if (!text.includes(`export const ${em.membersExport}:`)) return false;
    }
  }
  if (runtimeMode === 'inline') {
    if (!tier.emissions.some(e => e.isOwner) || !tier.emissions.some(e => !e.isOwner)) return false;
  } else {
    if (tier.emissions.length !== 1 || !tier.emissions[0]!.isOwner) return false;
  }
  return true;
}

function checkVisibilityAndGrouping(caseName: string): boolean {
  if (caseName === 'index_respects_pub_only_and_transitive') {
    const cfg = parseCanonConfig(`[project]
spec_version = "1.0"
target = "typescript"
[codegen.ts]
features = ["app"]
out_dir = "src/gen"
runtime = "shared"
exports = "pub_only"
`);
    const prog = checkSpecsProgram([
      {
        path: 'specs/vis.canon',
        content: `canon 1.0
area vis
enum HiddenEnum = h_a | h_b | h_c
enum TransitiveEnum = t_a | t_b | t_c
pub enum PublicEnum = p_a | p_b | p_c
pub rule use_trans(x: TransitiveEnum) -> Bool because "Transitive exposure." = x == t_a
`,
      },
    ]);
    const idx = buildTsGeneratedContractIndex(prog, cfg);
    const hidden = idx.byTypeKey.get('vis::HiddenEnum');
    const trans = idx.byTypeKey.get('vis::TransitiveEnum');
    const pub = idx.byTypeKey.get('vis::PublicEnum');
    return (
      hidden?.visibility === 'contract_omitted' &&
      hidden.emissions.length === 0 &&
      trans?.visibility === 'contract_exported' &&
      trans.emissions.length === 1 &&
      pub?.visibility === 'contract_exported'
    );
  }

  if (caseName === 'index_groups_identical_member_sets') {
    const cfg = parseCanonConfig(`[project]\ntarget = "typescript"\n[codegen.ts]
features = ["app"]\nout_dir = "src/gen"\n`);
    const prog = checkSpecsProgram([
      {
        path: 'specs/grp.canon',
        content: `canon 1.0
area grp
pub enum AlphaMode = x | y | z
pub enum BetaMode = z | x | y
`,
      },
    ]);
    const idx = buildTsGeneratedContractIndex(prog, cfg);
    const setRes = lookupContractsByMembers(idx, ['x', 'y', 'z'], false, 'BETA_MODES');
    if (setRes.matches.length !== 2 || setRes.preferred?.semanticName !== 'BetaMode') return false;
    const unordRes = lookupContractsByMembers(idx, ['y', 'x', 'z'], false, 'UNRELATED_NAME');
    if (unordRes.matches.length !== 2 || unordRes.matchKind !== 'match_exact_set' || unordRes.preferred !== null) {
      return false;
    }
    const ordRes = lookupContractsByMembers(idx, ['z', 'x', 'y'], true);
    if (ordRes.matches.length !== 1 || ordRes.matches[0]!.semanticName !== 'BetaMode') return false;
    return (
      classifyContractCandidate('match_proper_subset', 3, 3, true, false) === 'candidate_ignored' &&
      classifyContractCandidate('match_exact_set', 2, 3, false, false) === 'candidate_ignored' &&
      classifyContractCandidate('match_exact_set', 2, 3, true, false) === 'candidate_report'
    );
  }

  // index_preserves_multi_area_identity
  const cfg = parseCanonConfig(`[project]\ntarget = "typescript"\n[codegen.ts]
features = ["app"]\nout_dir = "src/gen"\n`);
  const prog = checkSpecsProgram([
    { path: 'specs/orders.canon', content: `canon 1.0\narea orders\npub enum Status = open | closed | cancelled\n` },
    { path: 'specs/billing.canon', content: `canon 1.0\narea billing\npub enum Status = open | closed | cancelled\n` },
  ]);
  const idx = buildTsGeneratedContractIndex(prog, cfg);
  const ord = idx.byTypeKey.get('orders::Status');
  const bil = idx.byTypeKey.get('billing::Status');
  return (
    ord !== undefined &&
    bil !== undefined &&
    ord.typeKey !== bil.typeKey &&
    ord.sourceFile === 'specs/orders.canon' &&
    bil.sourceFile === 'specs/billing.canon' &&
    ord.emissions[0]?.file !== bil.emissions[0]?.file
  );
}

function checkWireImportsStaleScaleAndAllowlist(caseName: string): boolean {
  if (caseName === 'index_uses_wire_members_and_subset_parent_map') {
    const cfg = parseCanonConfig(`[project]
target = "typescript"
[codegen.ts]
features = ["app"]
out_dir = "src/gen"
enum_strip_prefix = true
[codegen.ts.enum_prefixes]
"wire::Role" = "role_"
`);
    const prog = checkSpecsProgram([
      {
        path: 'specs/wire.canon',
        content: `canon 1.0
area wire
  codec with { enum_variants: { p_a: "wire-a", p_b: "wire-b", p_c: "wire-c" } }
pub enum Role = role_owner | role_member | role_guest
pub enum AutoPref = auto_x | auto_y | auto_z
`,
      },
      {
        path: 'specs/wire_frag.canon',
        content: `canon 1.0
fragment area wire
pub enum Prot = p_a | p_b | p_c
  subset SubProt = p_a | p_c
`,
      },
    ]);
    const idx = buildTsGeneratedContractIndex(prog, cfg);
    const role = idx.byTypeKey.get('wire::Role');
    const autoP = idx.byTypeKey.get('wire::AutoPref');
    const sub = idx.byTypeKey.get('wire::SubProt');
    return (
      role?.members.join(',') === 'owner,member,guest' &&
      autoP?.members.join(',') === 'x,y,z' &&
      sub?.kind === 'subset' &&
      sub.parentTypeKey === 'wire::Prot' &&
      sub.members.join(',') === 'wire-a,wire-c' &&
      sub.sourceFile === 'specs/wire_frag.canon'
    );
  }

  if (caseName === 'index_import_suggestions_relative_and_alias') {
    const cfgAlias = parseCanonConfig(`[project]
target = "typescript"
[codegen.ts]
features = ["app"]
out_dir = "src/gen"
file_suffix = ".canon.ts"
[codegen.ts.imports]
shared = "@gen"
`);
    const cfgPlain = parseCanonConfig(`[project]
target = "typescript"
[codegen.ts]
features = ["app"]
out_dir = "src/gen"
file_suffix = ".canon.ts"
`);
    const prog = checkSpecsProgram([{ path: 'specs/shared.canon', content: `canon 1.0\narea shared\npub enum Mode = a | b | c\n` }]);
    const emAlias = buildTsGeneratedContractIndex(prog, cfgAlias).byTypeKey.get('shared::Mode')?.emissions[0];
    const emPlain = buildTsGeneratedContractIndex(prog, cfgPlain).byTypeKey.get('shared::Mode')?.emissions[0];
    if (emAlias === undefined || emPlain === undefined) return false;
    return (
      suggestContractImport(emPlain, 'src/app/x.ts', cfgPlain.codegen.ts!) === '../gen/shared.types.canon.ts' &&
      suggestContractImport(emAlias, 'src/app/x.ts', cfgAlias.codegen.ts!) === '@gen/shared.types.canon.ts' &&
      suggestContractImport(emAlias, 'src/gen/consumer.ts', cfgAlias.codegen.ts!) === './shared.types.canon.ts'
    );
  }

  if (caseName === 'index_ignores_stale_generated_files') {
    const cfg = parseCanonConfig(`[project]\ntarget = "typescript"\n[codegen.ts]
features = ["app"]\nout_dir = "src/gen"\nfile_suffix = ".canon.ts"\n`);
    const prog = checkSpecsProgram([{ path: 'specs/m.canon', content: `canon 1.0\narea m\npub enum Mode = real_a | real_b | real_c\n` }]);
    const cleanJson = JSON.stringify(buildTsGeneratedContractIndex(prog, cfg).contracts);
    return withTempDir(
      'stale-gen',
      {
        'src/gen/m.types.canon.ts': `export type Mode = "stale_1" | "stale_2";\nexport const MODE_MEMBERS = ["stale_1", "stale_2"] as const;\n`,
      },
      () => JSON.stringify(buildTsGeneratedContractIndex(prog, cfg).contracts) === cleanJson,
    );
  }

  if (caseName === 'index_lookup_is_indexed') {
    const lines = ['canon 1.0', 'area big'];
    for (let i = 0; i < 300; i++) {
      lines.push(`pub enum E${i} = m${i}_a | m${i}_b | m${i}_c | m${i}_d | m${i}_e`);
    }
    const cfg = parseCanonConfig(`[project]\ntarget = "typescript"\n[codegen.ts]
features = ["app"]\nout_dir = "src/gen"\n`);
    const prog = checkSpecsProgram([{ path: 'specs/big.canon', content: lines.join('\n') }]);
    const t0 = performance.now();
    const idx = buildTsGeneratedContractIndex(prog, cfg);
    if (idx.byMembership.size !== 300) return false;
    for (let k = 0; k < 5000; k++) {
      const i = k % 300;
      const res = lookupContractsByMembers(idx, [`m${i}_a`, `m${i}_b`, `m${i}_c`, `m${i}_d`, `m${i}_e`], false);
      if (res.matches.length !== 1) return false;
    }
    return performance.now() - t0 < 1500;
  }

  if (caseName === 'allowlist_pairs_are_symbol_scoped') {
    const cfg = parseCanonConfig(`[project]
target = "typescript"
[hygiene.clones]
contract_allowlist = ["src/a.ts::FOO_LIST|core::Foo"]
`);
    const allow = buildTsContractAllowlist(cfg);
    return (
      isContractDuplicateAllowed(allow, './src/a.ts', 'FOO_LIST', 'core::Foo') &&
      !isContractDuplicateAllowed(allow, 'src/a.ts', 'BAR_LIST', 'core::Foo') &&
      !isContractDuplicateAllowed(allow, 'src/b.ts', 'FOO_LIST', 'core::Foo') &&
      !isContractDuplicateAllowed(allow, 'src/a.ts', 'FOO_LIST', 'other::Foo') &&
      classifyContractCandidate('match_exact_set', 5, 3, true, true) === 'candidate_allowlisted'
    );
  }

  // allowlist_rejects_blanket_entries
  const badEntries = ['egress::ApprovedPurpose', 'src/a.ts|x::Y', 'src/a.ts::A|Y', 'src/a.ts::*|x::Y'];
  for (const bad of badEntries) {
    const cfg = parseCanonConfig(`[project]\ntarget = "typescript"\n[hygiene.clones]\ncontract_allowlist = [${JSON.stringify(bad)}]\n`);
    let threw = false;
    try {
      tsTargetPlugin.validateConfig!(cfg);
    } catch (err) {
      if (err instanceof CanonConfigError && err.message.includes(bad)) threw = true;
    }
    if (!threw) return false;
  }
  return true;
}

/** Live dogfood binding evaluating `TsContractIndexCase`. */
export const liveTsContractIndexCase = memoCase((caseName: string): boolean => {
  switch (caseName) {
    case 'index_names_match_split_emitter':
      return verifyEmitterParity('shared');
    case 'index_names_match_inline_emitter':
      return verifyEmitterParity('inline');
    case 'index_respects_pub_only_and_transitive':
    case 'index_groups_identical_member_sets':
    case 'index_preserves_multi_area_identity':
      return checkVisibilityAndGrouping(caseName);
    case 'index_uses_wire_members_and_subset_parent_map':
    case 'index_import_suggestions_relative_and_alias':
    case 'index_ignores_stale_generated_files':
    case 'index_lookup_is_indexed':
    case 'allowlist_pairs_are_symbol_scoped':
    case 'allowlist_rejects_blanket_entries':
      return checkWireImportsStaleScaleAndAllowlist(caseName);
    default:
      return false;
  }
});

const affinityCache = new Map<string, boolean>();

/** Live dogfood binding evaluating `ContractAffinityCase`. */
export function liveTsContractAffinityCase(caseName: string): boolean {
  if (affinityCache.has(caseName)) return affinityCache.get(caseName)!;
  let res = false;
  switch (caseName) {
    case 'aff_plural_screaming':
      res = contractNameAffinity('PRIVACY_TIERS', 'PrivacyTier');
      break;
    case 'aff_ops_plural':
      res = contractNameAffinity('DOOR_OPS', 'DoorOp');
      break;
    case 'aff_identical_type':
      res = contractNameAffinity('Rank', 'Rank');
      break;
    case 'aff_members_suffix':
      res = contractNameAffinity('JOB_STATE_MEMBERS', 'JobState');
      break;
    case 'aff_all_prefix':
      res = contractNameAffinity('ALL_ROLES', 'Role');
      break;
    case 'aff_ies_plural':
      res = contractNameAffinity('CATEGORIES', 'Category');
      break;
    case 'aff_unrelated_short':
      res = contractNameAffinity('OPS', 'AggregateOp');
      break;
    case 'aff_different_noun':
      res = contractNameAffinity('EGRESS_PURPOSES', 'ApprovedPurpose');
      break;
    default:
      res = false;
  }
  affinityCache.set(caseName, res);
  return res;
}
