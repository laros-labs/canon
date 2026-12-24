import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateTsAppCode } from '../../src/targets/ts/index.ts';
import {
  checkSpecsProgram,
  DEFAULT_CANON_CONFIG,
  memoCase,
  readDts,
  runBunVerify,
  runCanonCli,
  runTscStrictDecl,
  withTempDir,
} from './v089-enum-companions-helpers.ts';

function verifyInlineContract(
  prefix: string,
  specText: string,
  areaName: string,
  verifyScript: string,
  opts?: {
    readonly extraSpecs?: readonly { readonly path: string; readonly content: string }[];
    readonly extraCheck?: (dir: string, contractCode: string) => boolean;
  },
): boolean {
  const files = [{ path: `${areaName}.canon`, content: specText }, ...(opts?.extraSpecs ?? [])];
  const prog = checkSpecsProgram(files);
  const area = prog.areas.get(areaName)!;
  const contractCode = generateTsAppCode(area, prog, DEFAULT_CANON_CONFIG.codec, 'camel');
  return withTempDir(prefix, { 'contract.canon.ts': contractCode, 'verify.ts': verifyScript }, dir => {
    const tsc = runTscStrictDecl(dir, '*.ts');
    if (!tsc.ok) {
      console.error(`[${prefix}] tsc failed:\n${tsc.output}`);
      return false;
    }
    if (runBunVerify(dir, 'verify.ts') !== 'OK') return false;
    return opts?.extraCheck ? opts.extraCheck(dir, contractCode) : true;
  });
}

function checkMembersOrderAndSubsets(caseName: string): boolean {
  const spec = `canon 0.8
area prot
  codec with { enum_variants: { openai_chat: "openai-chat", anthropic_messages: "anthropic-messages", openai_embeddings: "openai-embeddings" } }
pub enum Protocol = openai_chat | anthropic_messages | openai_embeddings
  subset ChatProtocol = openai_chat | anthropic_messages
  subset EmbedProtocol = openai_embeddings
pub enum RawOrder = z_last | a_first | m_mid
pub rule ok_proto(p: Protocol) -> Bool because "Uses protocol." = p in ChatProtocol or p in EmbedProtocol
`;
  if (caseName === 'members_wire_literals_in_declaration_order') {
    return verifyInlineContract(
      'order',
      spec,
      'prot',
      `import { RAW_ORDER_MEMBERS, type RawOrder } from './contract.canon.ts';
const tupleCheck: readonly ["z_last", "a_first", "m_mid"] = RAW_ORDER_MEMBERS;
const elemCheck: RawOrder = RAW_ORDER_MEMBERS[0];
if (tupleCheck.join(',') !== 'z_last,a_first,m_mid' || elemCheck !== 'z_last') throw new Error('order mismatch');
console.log('OK');`,
      {
        extraCheck: dir => {
          const dts = readDts(dir, 'contract.canon.d.ts');
          return dts.includes('RAW_ORDER_MEMBERS: readonly ["z_last", "a_first", "m_mid"]');
        },
      },
    );
  }
  if (caseName === 'subset_members_inherit_parent_wire_map') {
    return withTempDir(
      'subset-ws',
      {
        'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[codegen.ts]\nfeatures = [\"app\"]\nout_dir = "src/gen"\nruntime = "shared"\nfile_suffix = ".canon.ts"\nsplit = ["types", "rules"]\nfunction_case = "camel"\nexports = "pub_only"\n[codegen.ts.enum_prefixes]\n"prot::Role" = "role_"\n`,
        'specs/prot.canon': `canon 0.8\narea prot\n  codec with { enum_variants: { p_chat: "chat-v1", p_embed: "embed-v1" } }\npub enum Role = role_owner | role_member\n  subset AdminRole = role_owner\npub enum Prot = p_chat | p_embed\n  subset ChatProt = p_chat\n`,
        'src/verify.ts': `import { ROLE_MEMBERS, ADMIN_ROLE_MEMBERS, PROT_MEMBERS, CHAT_PROT_MEMBERS, type AdminRole, type ChatProt } from './gen/prot.types.canon.ts';
const a: AdminRole = ADMIN_ROLE_MEMBERS[0];
const c: ChatProt = CHAT_PROT_MEMBERS[0];
if (ROLE_MEMBERS.join(',') !== 'owner,member') throw new Error('role');
if (a !== 'owner' || ADMIN_ROLE_MEMBERS.length !== 1) throw new Error('admin');
if (PROT_MEMBERS.join(',') !== 'chat-v1,embed-v1' || c !== 'chat-v1') throw new Error('prot');
console.log('OK');\n`,
      },
      dir => {
        const cg = runCanonCli(dir, ['codegen', '--target', 'ts', '--features', 'app']);
        if (cg.status !== 0) return false;
        const tsc = runTscStrictDecl(dir, 'src/**/*.ts');
        if (!tsc.ok) {
          console.error(tsc.output);
          return false;
        }
        return runBunVerify(dir, 'src/verify.ts') === 'OK';
      },
    );
  }
  if (caseName === 'members_respect_enum_variants_and_prefix_strip') {
    return withTempDir(
      'prefix-strip',
      {
        'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[codegen.ts]\nfeatures = [\"app\"]\nout_dir = "src/gen"\nruntime = "shared"\nfile_suffix = ".canon.ts"\nsplit = ["types", "rules"]\nfunction_case = "camel"\nexports = "pub_only"\nenum_strip_prefix = true\n[codegen.ts.enum_prefixes]\n"cfg::ExplicitEnum" = "ex_"\n`,
        'specs/cfg.canon': `canon 0.8\narea cfg\n  codec with { enum_variants: { v_a: "custom-a", v_b: "custom-b" } }\npub enum AutoEnum = auto_alpha | auto_beta\npub enum ExplicitEnum = ex_one | ex_two\npub enum VariantEnum = v_a | v_b\n`,
        'src/verify.ts': `import { AUTO_ENUM_MEMBERS, EXPLICIT_ENUM_MEMBERS, VARIANT_ENUM_MEMBERS } from './gen/cfg.types.canon.ts';
if (AUTO_ENUM_MEMBERS.join(',') !== 'alpha,beta') throw new Error('auto');
if (EXPLICIT_ENUM_MEMBERS.join(',') !== 'one,two') throw new Error('explicit');
if (VARIANT_ENUM_MEMBERS.join(',') !== 'custom-a,custom-b') throw new Error('variant');
console.log('OK');\n`,
      },
      dir => {
        const cg = runCanonCli(dir, ['codegen', '--target', 'ts', '--features', 'app']);
        if (cg.status !== 0) return false;
        const tsc = runTscStrictDecl(dir, 'src/**/*.ts');
        if (!tsc.ok) {
          console.error(tsc.output);
          return false;
        }
        return runBunVerify(dir, 'src/verify.ts') === 'OK';
      },
    );
  }
  // members_zod_enum_compatible_and_frozen
  return verifyInlineContract(
    'zod-frozen',
    `canon 0.8\narea auth\n  codec with { enum_variants: { openai_chat: "openai-chat", anthropic_messages: "anthropic-messages", openai_embeddings: "openai-embeddings" } }\npub enum Protocol = openai_chat | anthropic_messages | openai_embeddings\npub lattice PrivacyTier = open < private < secret\n`,
    'auth',
    `import { PROTOCOL_MEMBERS, PRIVACY_TIER_ORDINAL, type Protocol } from './contract.canon.ts';
function zEnum<U extends string, T extends Readonly<[U, ...U[]]>>(v: T): T[number] { return v[0]; }
const p: Protocol = zEnum(PROTOCOL_MEMBERS);
if (false) {
  // @ts-expect-error readonly tuple rejects push
  PROTOCOL_MEMBERS.push('other');
  // @ts-expect-error readonly tuple rejects index assignment
  PROTOCOL_MEMBERS[0] = 'other';
  // @ts-expect-error readonly ordinal rejects mutation
  PRIVACY_TIER_ORDINAL.open = 9;
}
if (!Object.isFrozen(PROTOCOL_MEMBERS) || !Object.isFrozen(PRIVACY_TIER_ORDINAL)) throw new Error('not frozen');
if (p !== 'openai-chat' && p !== 'anthropic-messages' && p !== 'openai-embeddings') throw new Error('bad p');
console.log('OK');`,
  );
}

function checkLattices(withWireMap: boolean): boolean {
  const codecHeader = withWireMap
    ? '  codec with { enum_variants: { bot: "tier-0", left: "tier-a", top_node: "tier-max", right: "tier-b", open: "lvl-open", priv: "lvl-priv", sec: "lvl-sec" } }\n'
    : '';
  const spec = `canon 0.8
area lat
${codecHeader}pub lattice Diamond {
  bot < left < top_node,
  bot < right < top_node
}
pub lattice Tier = open < priv < sec
`;
  const prog = checkSpecsProgram([{ path: 'lat.canon', content: spec }]);
  const dSem = prog.areas.get('lat')!.types.get('Diamond')!.semType;
  const tSem = prog.areas.get('lat')!.types.get('Tier')!.semType;
  if (dSem.kind !== 'lattice' || tSem.kind !== 'lattice') return false;
  const dWire: readonly string[] = withWireMap ? ['tier-0', 'tier-a', 'tier-max', 'tier-b'] : dSem.members;
  const tWire: readonly string[] = withWireMap ? ['lvl-open', 'lvl-priv', 'lvl-sec'] : tSem.members;
  const left = dWire[1]!;
  const top = dWire[2]!;
  const right = dWire[3]!;
  const bot = dWire[0]!;
  const verify = `import {
  DIAMOND_MEMBERS, DIAMOND_ORDINAL, DIAMOND_BOTTOM, DIAMOND_TOP, joinDiamond, meetDiamond, leqDiamond,
  TIER_MEMBERS, TIER_ORDINAL, TIER_BOTTOM, TIER_TOP, joinTier, meetTier, leqTier,
} from './contract.canon.ts';
const dJoinMat = ${JSON.stringify(dSem.joinMatrix)};
const dMeetMat = ${JSON.stringify(dSem.meetMatrix)};
const dLeqMat = ${JSON.stringify(dSem.leqMatrix)};
if (joinDiamond(${JSON.stringify(left)}, ${JSON.stringify(right)}) !== ${JSON.stringify(top)}) throw new Error('diamond join');
if (meetDiamond(${JSON.stringify(left)}, ${JSON.stringify(right)}) !== ${JSON.stringify(bot)}) throw new Error('diamond meet');
if (leqDiamond(${JSON.stringify(left)}, ${JSON.stringify(right)}) !== false) throw new Error('diamond leq');
if (DIAMOND_BOTTOM !== ${JSON.stringify(bot)} || DIAMOND_TOP !== ${JSON.stringify(top)}) throw new Error('diamond bounds');
for (let i = 0; i < DIAMOND_MEMBERS.length; i++) {
  const mi = DIAMOND_MEMBERS[i]!;
  if (DIAMOND_MEMBERS[DIAMOND_ORDINAL[mi]] !== mi) throw new Error('reverse lookup');
  for (let j = 0; j < DIAMOND_MEMBERS.length; j++) {
    const mj = DIAMOND_MEMBERS[j]!;
    if (joinDiamond(mi, mj) !== DIAMOND_MEMBERS[dJoinMat[i]![j]!]) throw new Error('join matrix');
    if (meetDiamond(mi, mj) !== DIAMOND_MEMBERS[dMeetMat[i]![j]!]) throw new Error('meet matrix');
    if (leqDiamond(mi, mj) !== dLeqMat[i]![j]!) throw new Error('leq matrix');
  }
}
const tJoinMat = ${JSON.stringify(tSem.joinMatrix)};
const tMeetMat = ${JSON.stringify(tSem.meetMatrix)};
const tLeqMat = ${JSON.stringify(tSem.leqMatrix)};
for (let i = 0; i < TIER_MEMBERS.length; i++) {
  const mi = TIER_MEMBERS[i]!;
  if (TIER_MEMBERS[TIER_ORDINAL[mi]] !== mi) throw new Error('tier reverse');
  for (let j = 0; j < TIER_MEMBERS.length; j++) {
    const mj = TIER_MEMBERS[j]!;
    if (joinTier(mi, mj) !== TIER_MEMBERS[tJoinMat[i]![j]!]) throw new Error('tier join');
    if (meetTier(mi, mj) !== TIER_MEMBERS[tMeetMat[i]![j]!]) throw new Error('tier meet');
    if (leqTier(mi, mj) !== tLeqMat[i]![j]!) throw new Error('tier leq');
  }
}
if (TIER_BOTTOM !== ${JSON.stringify(tWire[0])} || TIER_TOP !== ${JSON.stringify(tWire[2])}) throw new Error('tier bounds');
console.log('OK');`;
  return verifyInlineContract(withWireMap ? 'lat-wire' : 'lat-plain', spec, 'lat', verify);
}

function checkModesAndVisibility(caseName: string): boolean {
  if (caseName === 'companions_split_monolithic_and_custom_suffix') {
    for (const runtimeMode of ['shared', 'inline'] as const) {
      const splitLine = runtimeMode === 'shared' ? 'split = ["types", "rules"]\n' : '';
      const ok = withTempDir(
        `mode-${runtimeMode}`,
        {
          'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[codegen.ts]\nfeatures = [\"app\"]\nout_dir = "src/gen"\nruntime = "${runtimeMode}"\nfile_suffix = ".custom.ts"\n${splitLine}function_case = "camel"\nexports = "pub_only"\n`,
          'specs/m.canon': `canon 0.8\narea m\npub enum Kind = k_a | k_b\npub lattice Lvl = low < high\n`,
          'src/verify.ts':
            runtimeMode === 'shared'
              ? `import { KIND_MEMBERS, LVL_MEMBERS, joinLvl } from './gen/m.types.custom.ts';\nif (KIND_MEMBERS.length !== 2 || LVL_MEMBERS.length !== 2 || joinLvl('low', 'high') !== 'high') throw new Error('bad'); console.log('OK');\n`
              : `import { KIND_MEMBERS, LVL_MEMBERS, joinLvl } from './gen/m.contract.custom.ts';\nif (KIND_MEMBERS.length !== 2 || LVL_MEMBERS.length !== 2 || joinLvl('low', 'high') !== 'high') throw new Error('bad'); console.log('OK');\n`,
        },
        dir => {
          const cg = runCanonCli(dir, ['codegen', '--target', 'ts', '--features', 'app']);
          if (cg.status !== 0) return false;
          const tsc = runTscStrictDecl(dir, 'src/**/*.ts');
          if (!tsc.ok) {
            console.error(tsc.output);
            return false;
          }
          return runBunVerify(dir, 'src/verify.ts') === 'OK';
        },
      );
      if (!ok) return false;
    }
    return true;
  }
  if (caseName === 'companions_follow_pub_only_visibility') {
    return withTempDir(
      'pub-vis',
      {
        'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[codegen.ts]\nfeatures = [\"app\"]\nout_dir = "src/gen"\nruntime = "shared"\nfile_suffix = ".canon.ts"\nsplit = ["types", "rules"]\nfunction_case = "camel"\nexports = "pub_only"\n`,
        'specs/vis.canon': `canon 0.8\narea vis\nenum HiddenEnum = h_a | h_b\nenum TransitiveEnum = t_a | t_b\npub enum PublicEnum = p_a | p_b\npub lattice PublicLat = low < high\npub rule use_trans(x: TransitiveEnum) -> Bool because "Exposes transitive enum." = x == t_a\n`,
      },
      dir => {
        const cg = runCanonCli(dir, ['codegen', '--target', 'ts', '--features', 'app']);
        if (cg.status !== 0) return false;
        const txt = readFileSync(join(dir, 'src/gen/vis.types.canon.ts'), 'utf8');
        if (txt.includes('HIDDEN_ENUM_MEMBERS') || txt.includes('HiddenEnum')) return false;
        if (!txt.includes('TRANSITIVE_ENUM_MEMBERS') || !txt.includes('PUBLIC_ENUM_MEMBERS')) return false;
        if (!txt.includes('PUBLIC_LAT_MEMBERS') || !txt.includes('joinPublicLat')) return false;
        return runTscStrictDecl(dir, 'src/**/*.ts').ok;
      },
    );
  }
  // companions_imported_types_and_fragments
  const ownerSpec = `canon 0.8\narea shared_defs\npub lattice SecLevel { bot < l1 < top_l, bot < l2 < top_l }\n`;
  const ownerFrag = `canon 0.8\nfragment area shared_defs\npub enum Color = red | blue\n  subset Primary = red\n`;
  const userSpec = `canon 0.8\narea consumer\nuse shared_defs::{ SecLevel, Color }\npub enum LocalTag = tag_a | tag_b\npub rule allow_lvl(s: SecLevel, c: Color) -> Bool because "Uses imported lattice and enum." = s >= l1 and c in Primary\n`;
  const monoOk = verifyInlineContract(
    'imp-mono',
    userSpec,
    'consumer',
    `import { SHARED_DEFS__SEC_LEVEL_MEMBERS, SHARED_DEFS__COLOR_MEMBERS, SHARED_DEFS__PRIMARY_MEMBERS, joinshared_defs__SecLevel, leqshared_defs__SecLevel } from './contract.canon.ts';
if (SHARED_DEFS__COLOR_MEMBERS.join(',') !== 'red,blue' || SHARED_DEFS__PRIMARY_MEMBERS.join(',') !== 'red') throw new Error('color');
if (joinshared_defs__SecLevel('l1', 'l2') !== 'top_l' || leqshared_defs__SecLevel('l1', 'l2') !== false) throw new Error('lat');
if (SHARED_DEFS__SEC_LEVEL_MEMBERS.length !== 4) throw new Error('len');
console.log('OK');`,
    {
      extraSpecs: [
        { path: 'shared_defs.canon', content: ownerSpec },
        { path: 'shared_defs_frag.canon', content: ownerFrag },
      ],
    },
  );
  if (!monoOk) return false;
  return withTempDir(
    'imp-split',
    {
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[codegen.ts]\nfeatures = [\"app\"]\nout_dir = "src/gen"\nruntime = "shared"\nfile_suffix = ".canon.ts"\nsplit = ["types", "rules"]\nfunction_case = "camel"\nexports = "pub_only"\n`,
      'specs/shared_defs.canon': ownerSpec,
      'specs/shared_defs_frag.canon': ownerFrag,
      'specs/consumer.canon': userSpec,
      'src/verify.ts': `import { PRIMARY_MEMBERS, joinSecLevel } from './gen/shared_defs.types.canon.ts';
import { allowLvl } from './gen/consumer.rules.canon.ts';
if (PRIMARY_MEMBERS.join(',') !== 'red' || joinSecLevel('l1', 'l2') !== 'top_l' || !allowLvl('top_l', 'red')) throw new Error('fail');
console.log('OK');\n`,
    },
    dir => {
      const cg = runCanonCli(dir, ['codegen', '--target', 'ts', '--features', 'app']);
      if (cg.status !== 0) return false;
      const consumerTypes = readFileSync(join(dir, 'src/gen/consumer.types.canon.ts'), 'utf8');
      if (
        consumerTypes.includes('SEC_LEVEL_MEMBERS') ||
        consumerTypes.includes('COLOR_MEMBERS') ||
        consumerTypes.includes('PRIMARY_MEMBERS')
      )
        return false;
      const ownerTypes = readFileSync(join(dir, 'src/gen/shared_defs.types.canon.ts'), 'utf8');
      if (!ownerTypes.includes('PRIMARY_MEMBERS') || !ownerTypes.includes('SEC_LEVEL_MEMBERS')) return false;
      const tsc = runTscStrictDecl(dir, 'src/**/*.ts');
      if (!tsc.ok) {
        console.error(tsc.output);
        return false;
      }
      return runBunVerify(dir, 'src/verify.ts') === 'OK';
    },
  );
}

function checkEdgeCases(caseName: string): boolean {
  if (caseName === 'companion_name_collisions_resolved') {
    const spec = `canon 0.8
area col
  codec with { enum_variants: { proto_rung: "__proto__", def_rung: "default" } }
pub enum HTTPMode = h_fast | h_safe
pub enum HttpMode = h_slow | h_idle
pub lattice PrivacyTier = proto_rung < def_rung
pub rule join_privacy_tier(a: PrivacyTier, b: PrivacyTier) -> PrivacyTier because "Rule collides with lattice join." = join(a, b)
`;
    return verifyInlineContract(
      'collisions',
      spec,
      'col',
      `import {
  HTTP_MODE_MEMBERS, HttpMode_MEMBERS,
  PRIVACY_TIER_MEMBERS, PRIVACY_TIER_ORDINAL,
  joinPrivacyTier, joinPrivacyTier_rule,
} from './contract.canon.ts';
if (HTTP_MODE_MEMBERS.join(',') !== 'h_fast,h_safe' || HttpMode_MEMBERS.join(',') !== 'h_slow,h_idle') throw new Error('http');
if (PRIVACY_TIER_MEMBERS.join(',') !== '__proto__,default') throw new Error('proto members');
if (Object.getOwnPropertyDescriptor(PRIVACY_TIER_ORDINAL, '__proto__')?.value !== 0) throw new Error('proto own');
if (PRIVACY_TIER_ORDINAL['__proto__'] !== 0 || PRIVACY_TIER_ORDINAL['default'] !== 1) throw new Error('ord');
if (joinPrivacyTier('__proto__', 'default') !== 'default' || joinPrivacyTier_rule('__proto__', 'default') !== 'default') throw new Error('join');
console.log('OK');`,
    );
  }
  if (caseName === 'public_declarations_hide_oracle_identifiers') {
    return withTempDir(
      'dts-clean',
      {
        'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[codegen.ts]\nfeatures = [\"app\"]\nout_dir = "src/gen"\nruntime = "shared"\nfile_suffix = ".canon.ts"\nsplit = ["types", "rules"]\nfunction_case = "camel"\nexports = "pub_only"\n`,
        'specs/clean.canon': `canon 0.8\narea clean\npub enum Mode = fast | safe\n  subset FastMode = fast\npub lattice Tier { b < l < t, b < r < t }\n`,
      },
      dir => {
        const cg = runCanonCli(dir, ['codegen', '--target', 'ts', '--features', 'app']);
        if (cg.status !== 0) return false;
        const tsc = runTscStrictDecl(dir, 'src/gen/**/*.ts');
        if (!tsc.ok) {
          console.error(tsc.output);
          return false;
        }
        const dts = readDts(dir, 'clean.types.canon.d.ts');
        return !/\b(?:_O_|MEMBERS_|ORDINAL_|BOTTOM_|TOP_|LATTICE_)/.test(dts);
      },
    );
  }
  if (caseName === 'companions_never_trigger_unused_pub') {
    const cleanOk = withTempDir(
      'unused-pub-clean',
      {
        'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[codegen.ts]\nfeatures = [\"app\"]\nout_dir = "src/gen"\nruntime = "shared"\nfile_suffix = ".canon.ts"\nsplit = ["types", "rules"]\nfunction_case = "camel"\nexports = "pub_only"\ncaller_roots = ["src"]\nunused_pub = "error"\n`,
        'specs/used_mod.canon': `canon 0.8\narea used_mod\npub enum E = e1 | e2\n  subset S = e1\npub lattice L = l1 < l2\npub rule r(x: E) -> Bool because "Used rule." = x in S\n`,
        'specs/only_types.canon': `canon 0.8\narea only_types\npub enum OnlyEnum = oe1 | oe2\npub lattice OnlyLat = ol1 < ol2\n`,
        'src/app.ts': `import { joinL, type E } from './gen/used_mod.types.canon.ts';\nimport { r } from './gen/used_mod.rules.canon.ts';\nimport { ONLY_ENUM_MEMBERS, type OnlyLat } from './gen/only_types.types.canon.ts';\nexport function run(x: E, l: OnlyLat): boolean { return r(x) && joinL('l1', 'l2') === 'l2' && ONLY_ENUM_MEMBERS.length === 2 && l !== 'ol1'; }\n`,
      },
      dir => {
        const cg = runCanonCli(dir, ['codegen', '--target', 'ts', '--features', 'app']);
        if (cg.status !== 0) return false;
        const chk = runCanonCli(dir, ['check', '--json']);
        if (chk.status !== 0) return false;
        const parsed = JSON.parse(chk.stdout) as { code: string }[] | { diagnostics?: { code: string }[] };
        const diags = Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
        const bad = diags.filter(d => d.code === 'W518' || d.code === 'E518');
        return bad.length === 0;
      },
    );
    if (!cleanOk) return false;
    return withTempDir(
      'unused-pub-dead-type',
      {
        'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[codegen.ts]\nfeatures = [\"app\"]\nout_dir = "src/gen"\nruntime = "shared"\nfile_suffix = ".canon.ts"\nsplit = ["types", "rules"]\nfunction_case = "camel"\nexports = "pub_only"\ncaller_roots = ["src"]\nunused_pub = "error"\n`,
        'specs/dead_types.canon': `canon 0.8\narea dead_types\npub enum DeadEnum = de1 | de2\npub lattice UsedLat = ul1 < ul2\n`,
        'src/app.ts': `import { leqUsedLat } from './gen/dead_types.types.canon.ts';\nexport const ok = leqUsedLat('ul1', 'ul2');\n`,
      },
      dir => {
        const cg = runCanonCli(dir, ['codegen', '--target', 'ts', '--features', 'app']);
        if (cg.status !== 0) return false;
        const chk = runCanonCli(dir, ['check', '--json']);
        if (chk.status !== 1) return false;
        const parsed = JSON.parse(chk.stdout) as
          { code: string; message: string }[] | { diagnostics?: { code: string; message: string }[] };
        const diags = Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
        const e518 = diags.filter(d => d.code === 'E518');
        return (
          e518.length === 1 &&
          e518[0]!.message.includes('DeadEnum') &&
          !e518.some(d => d.message.includes('MEMBERS') || d.message.includes('ORDINAL') || d.message.includes('join'))
        );
      },
    );
  }
  // decoder_reuses_public_members
  const spec = `canon 0.8\narea dec\npub enum Mode = mode_fast | mode_safe | mode_off\n`;
  return verifyInlineContract(
    'decoder-reuse',
    spec,
    'dec',
    `import { decodeMode, MODE_MEMBERS } from './contract.canon.ts';
const ok = decodeMode('mode_fast');
const bad = decodeMode('nope');
if (!ok.ok || ok.value !== 'mode_fast' || bad.ok || MODE_MEMBERS.length !== 3) throw new Error('decode failed');
console.log('OK');`,
    {
      extraCheck: (_dir, code) =>
        code.includes('_dEnum(raw, path, errs, _mapTo_Mode, MODE_MEMBERS, "Mode")') &&
        !code.includes('["mode_fast","mode_safe","mode_off"]'),
    },
  );
}

/** Live dogfood binding evaluating all `TsAppEnumCompanionCase` acceptance scenarios. */
export const liveTsAppEnumCompanionCase = memoCase((caseName: string): boolean => {
  switch (caseName) {
    case 'members_wire_literals_in_declaration_order':
    case 'members_respect_enum_variants_and_prefix_strip':
    case 'subset_members_inherit_parent_wire_map':
    case 'members_zod_enum_compatible_and_frozen':
      return checkMembersOrderAndSubsets(caseName);
    case 'lattice_ops_match_declared_semantics':
      return checkLattices(false);
    case 'lattice_ops_with_explicit_wire_mapping':
      return checkLattices(true);
    case 'companions_split_monolithic_and_custom_suffix':
    case 'companions_follow_pub_only_visibility':
    case 'companions_imported_types_and_fragments':
      return checkModesAndVisibility(caseName);
    case 'companion_name_collisions_resolved':
    case 'public_declarations_hide_oracle_identifiers':
    case 'companions_never_trigger_unused_pub':
    case 'decoder_reuses_public_members':
      return checkEdgeCases(caseName);
    default:
      return false;
  }
});
