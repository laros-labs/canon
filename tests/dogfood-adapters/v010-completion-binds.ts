import type {
  BytesEncoding,
  ConstDeclVerdict,
  EntityMixinVerdict,
  ReservedConfigKey,
  ReservedConfigKeyVerdict,
  SpreadHostKind,
  SpreadSourceKind,
  ViewAccessSite,
  ViewPartitionVerdict,
  ViewSourceFieldClass,
  ViewTaintVerdict,
} from '../../src/core/canon_core.types.canon.ts';
import type {
  HygienePreset,
  PipelineCloneOrigin,
  PipelineCloneVerdict,
  ResolvedHygienePresetModes,
  SpecHygieneMode,
  SpecStrictnessProfile,
} from '../../src/core/canon_guardrails.types.canon.ts';
import { checkProgram, parse, parseCanonConfig, type Diagnostic } from '../../src/core/index.ts';
import { resolveCodecBytesEncoding, type CodecBytesEncoding } from '../../src/core/config-codec.ts';
import { resolveEffectiveHygienePreset } from '../../src/core/config-hygiene.ts';
import { scanPipelineClones } from '../../src/core/clone-pipeline.ts';
import { DEFAULT_HYGIENE_CONFIG } from '../../src/core/config-hygiene.ts';
import { createMemoProbe } from './probe-helpers.ts';

function runSpec(source: string): readonly Diagnostic[] {
  const file = 'probe_v010.canon';
  const parsed = parse(source, file, { checkFileName: false });
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) {
    return parsed.diagnostics;
  }
  const checked = checkProgram([{ file, ast: parsed.ast }]);
  return checked.diagnostics;
}

function hasDiag(diags: readonly Diagnostic[], code: string): boolean {
  return diags.some(d => d.code === code);
}

const constProbe = createMemoProbe((key: string): ConstDeclVerdict => {
  const [isConst, hasCycle, satRef] = key.split('|').map(v => v === 'true');
  // Emit ALL active fault conditions simultaneously (never short-circuiting with else-if) to verify precedence in checkProgram.
  const decls: string[] = [];
  if (!isConst) {
    decls.push(`rule bad_runtime_fn(x: Int) -> Int\n  because "Runtime helper."\n  = x + 1`);
  }
  if (hasCycle) {
    decls.push(`pub const D: Int = C + 1`);
  }
  decls.push(`type Pos = Int(min: 1, max: 10)`);
  const rhs = !isConst
    ? hasCycle
      ? `bad_runtime_fn(D)`
      : `bad_runtime_fn(1)`
    : hasCycle
      ? satRef
        ? `D + 1`
        : `D + 99`
      : satRef
        ? `5`
        : `99`;
  decls.push(`pub const C: Pos = ${rhs}`);
  const diags = runSpec(`canon 1.0\n\narea probe_v010\n\n${decls.join('\n')}\n`);
  if (hasDiag(diags, 'E231')) return 'const_reject_e231';
  if (hasDiag(diags, 'E205')) return 'const_reject_e205';
  return 'const_ok';
});

export function liveClassifyConstDecl(isConstantExpr: boolean, hasCycle: boolean, satisfiesRefinement: boolean): ConstDeclVerdict {
  return constProbe(`${isConstantExpr}|${hasCycle}|${satisfiesRefinement}`);
}

const BYTES_TO_CFG: Readonly<Record<BytesEncoding, CodecBytesEncoding>> = {
  bytes_base64: 'base64',
  bytes_base64url: 'base64url',
  bytes_hex: 'hex',
  bytes_raw: 'raw',
};

const CFG_TO_BYTES: Readonly<Record<CodecBytesEncoding, BytesEncoding>> = {
  base64: 'bytes_base64',
  base64url: 'bytes_base64url',
  hex: 'bytes_hex',
  raw: 'bytes_raw',
};

export function liveResolveBytesEncoding(explicit: BytesEncoding | null, hasLegacyWireBytes: boolean): BytesEncoding {
  const out = resolveCodecBytesEncoding({
    ...(explicit !== null ? { bytes_encoding: BYTES_TO_CFG[explicit] } : {}),
    ...(hasLegacyWireBytes ? { wire: 'bytes' } : {}),
  });
  return CFG_TO_BYTES[out];
}

const mixinProbe = createMemoProbe((key: string): EntityMixinVerdict => {
  const [pkS, source, host, cycleS, collS] = key.split('|') as [string, SpreadSourceKind, SpreadHostKind, string, string];
  const hasPk = pkS === 'true';
  const hasCycle = cycleS === 'true';
  const hasCollision = collS === 'true';

  // Emit overlapping fault conditions simultaneously (pk, invalid/stateful target, cycle, collision) to verify E420 > E331 > E332 > E333 precedence.
  const parts: string[] = [];
  let targetRef = 'Src';
  if (hasPk) {
    parts.push(
      source === 'spread_src_other'
        ? `enum Src = alpha | beta\nmixin PkMixin {\n  key id: String\n}`
        : `mixin Src {\n  key id: String\n  ${source === 'spread_src_mixin_stateful' ? 'var ' : ''}s: String\n}`,
    );
  } else if (source === 'spread_src_other') {
    parts.push(`enum Src = alpha | beta`);
    targetRef = 'Src';
  } else if (hasCycle && host === 'spread_host_entity') {
    parts.push(
      source === 'spread_src_mixin_stateful'
        ? `mixin Src {\n  ...Peer\n  var s: String\n}\nmixin Peer {\n  ...Src\n}`
        : `mixin Src {\n  ...Peer\n  s: String\n}\nmixin Peer {\n  ...Src\n}`,
    );
  } else if (hasCycle && host === 'spread_host_record') {
    parts.push(
      source === 'spread_src_record'
        ? `record Src {\n  ...Peer\n  s: String\n}\nrecord Peer {\n  ...Src\n}`
        : source === 'spread_src_mixin_stateful'
          ? `mixin Src {\n  ...Peer\n  var s: String\n}\nmixin Peer {\n  ...Src\n}`
          : `mixin Src {\n  ...Peer\n  s: String\n}\nmixin Peer {\n  ...Src\n}`,
    );
  } else if (source === 'spread_src_mixin_pure') {
    parts.push(hasCycle ? `mixin Src {\n  ...Host\n  s: String\n}` : `mixin Src {\n  s: String\n}`);
  } else if (source === 'spread_src_mixin_stateful') {
    parts.push(hasCycle ? `mixin Src {\n  ...Host\n  var s: String\n}` : `mixin Src {\n  var s: String\n}`);
  } else if (source === 'spread_src_record') {
    parts.push(hasCycle ? `record Src {\n  ...Host\n  s: String\n}` : `record Src {\n  s: String\n}`);
  }

  const hostField = hasCollision ? 's: String' : 'own_f: String';
  if (host === 'spread_host_record') {
    parts.push(`record Host {\n  ...${targetRef}\n  ${hostField}\n}`);
  } else if (host === 'spread_host_entity') {
    parts.push(`entity Host {\n  key id: String\n  ...${targetRef}\n  ${hostField}\n}`);
  } else {
    parts.push(`mixin Host {\n  ...${targetRef}\n  ${hostField}\n}`);
  }

  const diags = runSpec(`canon 1.0\n\narea probe_v010\n\n${parts.join('\n\n')}\n`);
  if (hasDiag(diags, 'E420')) return 'mixin_reject_e420';
  if (hasDiag(diags, 'E331')) return 'mixin_reject_e331';
  if (hasDiag(diags, 'E332')) return 'mixin_reject_e332';
  if (hasDiag(diags, 'E333')) return 'mixin_reject_e333';
  return 'mixin_ok';
});

export function liveClassifyEntityMixinSpread(
  hasPrimaryKeyInMixin: boolean,
  source: SpreadSourceKind,
  host: SpreadHostKind,
  hasCycle: boolean,
  hasFieldCollision: boolean,
): EntityMixinVerdict {
  return mixinProbe(`${hasPrimaryKeyInMixin}|${source}|${host}|${hasCycle}|${hasFieldCollision}`);
}

const partitionProbe = createMemoProbe((key: string): ViewPartitionVerdict => {
  const [ghostS, dupS, omitS] = key.split('|');
  const refsGhost = ghostS === 'true';
  const hasDup = dupS === 'true';
  const hasOmit = omitS === 'true';

  const clauses: string[] = ['  keep id'];
  if (refsGhost) clauses.push('  keep g');
  if (hasDup) clauses.push('  keep id');
  if (!hasOmit) clauses.push('  drop secret');

  const src = `canon 1.0

area probe_v010

entity Doc {
  key id: String
  secret: String
  ghost g: Int = 0
}

pub view DocView of Doc because "Verify view field partitioning." {
${clauses.join('\n')}
}
`;
  const diags = runSpec(src);
  if (hasDiag(diags, 'E320')) return 'view_reject_e320';
  if (hasDiag(diags, 'E342')) return 'view_reject_e342';
  if (hasDiag(diags, 'E341')) return 'view_reject_e341';
  return 'view_partition_ok';
});

export function liveClassifyViewFieldPartition(
  referencesGhostField: boolean,
  hasDuplicateField: boolean,
  hasOmittedNonGhost: boolean,
): ViewPartitionVerdict {
  return partitionProbe(`${referencesGhostField}|${hasDuplicateField}|${hasOmittedNonGhost}`);
}

const taintProbe = createMemoProbe((key: string): ViewTaintVerdict => {
  const [fc, site] = key.split('|') as [ViewSourceFieldClass, ViewAccessSite];
  const expr =
    fc === 'view_field_kept'
      ? 'self.id'
      : fc === 'view_field_dropped'
        ? 'self.dropped_f'
        : fc === 'view_field_redacted'
          ? 'self.secret'
          : 'self';
  const isChild = site === 'site_child_view_projection';
  const isRawNonChild = fc === 'view_field_raw_self' && !isChild;

  const extraDecl = isChild
    ? `\nrecord Child { id: String }\npub view ChildView of Child because "Child projection." {\n  keep id\n}\n`
    : '';

  const secretClause =
    site === 'site_own_redact_when'
      ? `  redact secret when ${isRawNonChild ? 'self.id == "x" and self == self' : `${expr} != ""`} => some(self.secret) else none`
      : site === 'site_own_redact_then'
        ? `  redact secret when is_admin => ${isRawNonChild ? 'self' : `some(${expr})`} else none`
        : site === 'site_own_redact_else'
          ? `  redact secret when is_admin => some(self.secret) else ${isRawNonChild ? 'self' : `some(${expr})`}`
          : `  redact secret when is_admin => some(self.secret) else none`;

  const clauses: string[] = ['  keep id'];
  if (fc === 'view_field_raw_self' && isChild) {
    clauses.push('  keep child');
    clauses.push('  drop secret');
    clauses.push('  drop dropped_f');
    clauses.push('  compute cv: ChildView = ChildView(self.child)');
  } else if (isChild) {
    clauses.push('  keep child');
    clauses.push(secretClause);
    clauses.push('  drop dropped_f');
    const arg = fc === 'view_field_dropped' ? 'self.dropped_f' : fc === 'view_field_redacted' ? 'self.secret' : 'self.id';
    clauses.push(`  compute cv: ChildView = ChildView(${arg})`);
  } else {
    clauses.push('  keep child');
    clauses.push(secretClause);
    clauses.push('  drop dropped_f');
    if (site === 'site_other_field_clause') {
      clauses.push(`  compute other: String = ${expr}`);
    } else if (site === 'site_compute_unguarded') {
      clauses.push(`  compute c: String = ${expr}`);
    } else if (site === 'site_compute_guarded_by_same_when') {
      clauses.push(`  compute c: String = if is_admin then ${expr} else "hidden"`);
    }
  }

  const src = `canon 1.0

area probe_v010
${extraDecl}
entity Doc {
  key id: String
  child: Child
  secret: String
  dropped_f: String
}
${!isChild ? '\nrecord Child { id: String }\n' : ''}
pub view DocView of Doc for (is_admin: Bool) because "Verify static view taint." {
${clauses.join('\n')}
}
`;
  const diags = runSpec(src);
  return hasDiag(diags, 'E343') ? 'view_reject_e343' : 'view_taint_ok';
});

export function liveClassifyViewTaintAccess(fieldClass: ViewSourceFieldClass, site: ViewAccessSite): ViewTaintVerdict {
  return taintProbe(`${fieldClass}|${site}`);
}

const reservedKeyProbe = createMemoProbe((key: string): ReservedConfigKeyVerdict => {
  const [rk, authoredS] = key.split('|') as [ReservedConfigKey, string];
  const authored = authoredS === 'true';
  let toml = `[project]\n`;
  if (authored) {
    if (rk === 'key_project_locales') toml += `locales = ["en"]\n`;
    else if (rk === 'key_python_test_runner') toml += `[targets.python]\ntest_runner = "pytest"\n`;
    else if (rk === 'key_verification_alloy') toml += `[verification]\nalloy_solver = "sat4j"\n`;
    else if (rk === 'key_verification_z3_timeout_ms') toml += `[verification]\nz3_timeout_ms = 5000\n`;
    else toml += `[verification]\nfc_runs = 100\n`;
  }
  const cfg = parseCanonConfig(toml);
  return (cfg.explicitReservedKeys?.length ?? 0) > 0 ? 'config_key_warn_w538' : 'config_key_ok';
});

export function liveReservedConfigKeyVerdict(key: ReservedConfigKey, explicitlyAuthored: boolean): ReservedConfigKeyVerdict {
  return reservedKeyProbe(`${key}|${explicitlyAuthored}`);
}

const PRESET_TO_TOML: Readonly<Record<HygienePreset, string>> = {
  preset_none: 'none',
  preset_progressive: 'progressive',
  preset_full: 'full',
  preset_strict: 'strict',
};

const STRICT_TO_TOML: Readonly<Record<SpecStrictnessProfile, string>> = {
  strictness_standard: 'standard',
  strictness_warn: 'warn',
  strictness_strict: 'strict',
};

const MODE_TO_CFG: Readonly<Record<SpecHygieneMode, 'off' | 'warn' | 'error'>> = {
  hygiene_off: 'off',
  hygiene_warn: 'warn',
  hygiene_error: 'error',
};

export function liveResolveHygienePresetModes(
  preset: HygienePreset | null,
  specOv: SpecStrictnessProfile | null,
  codeOv: SpecStrictnessProfile | null,
  unusedPubOv: SpecHygieneMode | null,
  hasCodegenFamily: boolean,
): ResolvedHygienePresetModes {
  let toml = `[project]\n[hygiene]\n`;
  if (preset !== null) toml += `preset = "${PRESET_TO_TOML[preset]}"\n`;
  if (specOv !== null) toml += `spec_strictness = "${STRICT_TO_TOML[specOv]}"\n`;
  if (codeOv !== null) toml += `code_strictness = "${STRICT_TO_TOML[codeOv]}"\n`;
  const cfg = parseCanonConfig(toml);
  return resolveEffectiveHygienePreset(cfg.hygiene, hasCodegenFamily, unusedPubOv !== null ? MODE_TO_CFG[unusedPubOv] : undefined);
}

export function liveResolveDefaultCloneFloor(explicitMinNodes: number | null): number {
  const toml = explicitMinNodes === null ? `[project]\n` : `[project]\n[hygiene]\nmin_clone_nodes = ${explicitMinNodes}\n`;
  return parseCanonConfig(toml).hygiene.min_clone_nodes!;
}

export function liveResolveDefaultNearClonePct(explicitNearPct: number | null): number {
  const toml = explicitNearPct === null ? `[project]\n` : `[project]\n[hygiene]\nnear_clone_pct = ${explicitNearPct}\n`;
  return parseCanonConfig(toml).hygiene.near_clone_pct!;
}

export function liveClassifyPipelineClone(
  origin: PipelineCloneOrigin,
  upstreamLcs: number,
  upstreamDistinct: number,
  upstreamContainmentPct: number,
): PipelineCloneVerdict {
  const isSubblockMatch = origin === 'clone_subblock_match';
  const isSiblingHooks = origin === 'clone_sibling_over_budget';
  const matchedFuncPairs = origin === 'clone_already_matched' ? new Set(['a/foo.ts::fnA|b/bar.ts::fnB']) : new Set<string>();
  const shingles = new Map<string, number>([
    ['a>b>c>d', 2],
    ['b>c>d>e', 2],
    ['c>d>e>f', 2],
    ['d>e>f>g', 2],
  ]);
  const subBlocks = isSubblockMatch
    ? [
        { file: 'a/foo.ts', parentName: 'fnA', name: 'fnA#1', line: 1, endLine: 10, nodeCount: 80, exactKey: 'sb:1', shingles },
        { file: 'b/bar.ts', parentName: 'fnB', name: 'fnB#1', line: 1, endLine: 10, nodeCount: 80, exactKey: 'sb:1', shingles },
      ]
    : [];
  const makeSeq = (prefix: string): string[] => {
    const out: string[] = [];
    const safeDist = Math.min(upstreamLcs, Math.max(1, upstreamDistinct));
    for (let i = 0; i < upstreamLcs; i++) out.push(`s${i < safeDist ? i : safeDist - 1}`);
    const targetLen =
      upstreamLcs > 0 && upstreamContainmentPct > 0 ? Math.max(upstreamLcs, Math.floor((upstreamLcs * 100) / upstreamContainmentPct)) : 0;
    while (out.length < targetLen) out.push(`${prefix}${out.length}`);
    return out;
  };
  const nodeCount = isSiblingHooks ? 180 : 90;
  const profiles = [
    {
      file: 'a/foo.ts',
      name: 'fnA',
      line: 1,
      endLine: 30,
      nodeCount,
      isExportedHook: isSiblingHooks,
      siblingGroupKey: isSiblingHooks ? 'hook_pair' : null,
      upstreamCalls: makeSeq('x'),
    },
    {
      file: 'b/bar.ts',
      name: 'fnB',
      line: 1,
      endLine: 30,
      nodeCount,
      isExportedHook: isSiblingHooks,
      siblingGroupKey: isSiblingHooks ? 'hook_pair' : null,
      upstreamCalls: makeSeq('y'),
    },
  ];
  const diags = scanPipelineClones({
    subBlocks,
    pipelineProfiles: profiles,
    matchedFuncPairs,
    hygiene: { ...DEFAULT_HYGIENE_CONFIG, preset: 'full', pipeline_clones: 'warn' },
    severity: 'warning',
    nearClonePct: 80,
  });
  if (diags.length === 0) return 'pipeline_clone_none';
  if (diags.some(d => d.message.includes('compound stage'))) return 'pipeline_subblock_w515';
  if (diags.some(d => d.message.includes('Shared upstream call sequence'))) return 'pipeline_upstream_seq_w515';
  if (diags.some(d => d.message.includes('Oversized sibling adapter hooks'))) return 'pipeline_sibling_hook_w515';
  return 'pipeline_clone_none';
}
