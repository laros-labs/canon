/**
 * Pure Host Glue Slice B extern planner: offline `given fn` stub matching & canonical keys,
 * live binding enforcement (`E821`), unused public host declaration checks (`W831`),
 * version-1 witness `extern_provenance` validation, replay classification, and echo conformance.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { makeDiagnostic, makeSpan, type Diagnostic, type Span } from '../diagnostics.ts';
import { formatExpr, formatTypeExpr } from '../formatter/expr.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { GlueOwnershipIndex } from './ownership-index.ts';
import {
  classifyExternReplay,
  classifyLiveExternBinding,
  classifyOfflineExternStub,
  classifyUnusedPublicHostDecl,
  conflictingAnswers,
  conformsEcho,
  hasSuccessVector,
  resolveEchoStub,
  responseFits,
  runEcho,
} from './canon_glue_externs.rules.canon.ts';
import {
  MAX_FRAME,
  type EchoRun,
  type EchoVector,
  type ExternReplayMode,
  type ExternReplayVerdict,
  type GenericCall,
  type LiveExternBindingVerdict,
  type OfflineExternStubVerdict,
  type StubAnswer,
  type UnusedHostDeclVerdict,
} from './canon_glue_externs.types.canon.ts';

export { MAX_FRAME };

export type {
  EchoRun,
  EchoVector,
  ExternReplayMode,
  ExternReplayVerdict,
  GenericCall,
  LiveExternBindingVerdict,
  OfflineExternStubVerdict,
  StubAnswer,
  UnusedHostDeclVerdict,
};

export interface ExternProvenance {
  readonly contractRevision: string;
  readonly semanticProfile: string;
  readonly target: string;
  readonly providerIdentity: string;
  readonly providerVersion?: string;
  readonly datasetRevision?: string;
  readonly datasetDigest?: string;
  readonly locale?: string;
  readonly precision?: string;
  readonly rounding?: string;
  readonly simulated?: boolean;
}

const SECRET_KEY_RE = /(?:api[_-]?key|secret|token|password|passwd|auth(?:orization)?|credential|private[_-]?key)/i;
const ZERO_SPAN: Span = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });

/** Validates an optional `"version": 1` witness `extern_provenance` object (rejecting secret keys). */
export function parseExternProvenance(raw: unknown, path = '<witness>#externProvenance'): ExternProvenance {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid ${path}: expected an object.`);
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (SECRET_KEY_RE.test(k)) {
      throw new Error(`Invalid ${path}: secret-like field "${k}" is forbidden in provenance witnesses.`);
    }
  }
  const reqStr = (k: string): string => {
    const v = obj[k];
    if (typeof v !== 'string' || v.trim().length === 0) {
      throw new Error(`Invalid ${path}: missing or empty string field "${k}".`);
    }
    return v;
  };
  const optStr = (k: string): string | undefined => {
    const v = obj[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'string') throw new Error(`Invalid ${path}: field "${k}" must be a string.`);
    return v;
  };
  if (obj.simulated !== undefined && typeof obj.simulated !== 'boolean') {
    throw new Error(`Invalid ${path}: field "simulated" must be a boolean.`);
  }
  const providerVersion = optStr('providerVersion');
  const datasetRevision = optStr('datasetRevision');
  const datasetDigest = optStr('datasetDigest');
  const locale = optStr('locale');
  const precision = optStr('precision');
  const rounding = optStr('rounding');
  return {
    contractRevision: reqStr('contractRevision'),
    semanticProfile: reqStr('semanticProfile'),
    target: reqStr('target'),
    providerIdentity: reqStr('providerIdentity'),
    ...(providerVersion !== undefined ? { providerVersion } : {}),
    ...(datasetRevision !== undefined ? { datasetRevision } : {}),
    ...(datasetDigest !== undefined ? { datasetDigest } : {}),
    ...(locale !== undefined ? { locale } : {}),
    ...(precision !== undefined ? { precision } : {}),
    ...(rounding !== undefined ? { rounding } : {}),
    ...(obj.simulated !== undefined ? { simulated: obj.simulated as boolean } : {}),
  };
}

/**
 * Computes a deterministic structural key for offline `given fn` stub matching (`G02`).
 * Equal `Bytes`, `Decimal`, `Set`, `Map`, records, and arrays match independently of construction.
 */
export function canonicalStubValueKey(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return `${typeof value}:${JSON.stringify(value)}`;
  }
  if (typeof value === 'bigint') return `bigint:${value.toString()}`;
  if (value instanceof Uint8Array) {
    let hex = '';
    for (let i = 0; i < value.length; i++) hex += value[i]!.toString(16).padStart(2, '0');
    return `bytes:${hex}`;
  }
  if (value instanceof Set) {
    const items = [...value].map(canonicalStubValueKey).sort();
    return `set:[${items.join(',')}]`;
  }
  if (value instanceof Map) {
    const entries = [...value.entries()].map(([k, v]) => `${canonicalStubValueKey(k)}=>${canonicalStubValueKey(v)}`).sort();
    return `map:{${entries.join(',')}}`;
  }
  if (Array.isArray(value)) {
    return `list:[${value.map(canonicalStubValueKey).join(',')}]`;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `rec:{${keys.map(k => `${JSON.stringify(k)}:${canonicalStubValueKey(rec[k])}`).join(',')}}`;
  }
  return `other:${String(value)}`;
}

/** Evaluates offline stub resolution for a single exercised `extern fn` call (`E820`/`E824`/`E506`). */
export function evaluateOfflineExternStub(params: {
  readonly qualifiedName: string;
  readonly typeArgs: readonly string[];
  readonly args: readonly unknown[];
  readonly stubs: readonly {
    readonly qualifiedName: string;
    readonly typeArgs: readonly string[];
    readonly args: readonly unknown[];
    readonly answer: unknown;
    readonly answerSatisfiesContract: boolean;
  }[];
  readonly file: string;
  readonly span: Span;
  readonly area?: string;
}): { readonly verdict: OfflineExternStubVerdict; readonly answer?: unknown; readonly diagnostic: Diagnostic | null } {
  const callKey = `${params.qualifiedName}<${params.typeArgs.join(',')}>(${params.args.map(canonicalStubValueKey).join(',')})`;
  const hits = params.stubs.filter(
    s => `${s.qualifiedName}<${s.typeArgs.join(',')}>(${s.args.map(canonicalStubValueKey).join(',')})` === callKey,
  );
  const distinctAnswers = new Set(hits.map(h => canonicalStubValueKey(h.answer)));
  const hasContradiction = distinctAnswers.size > 1;
  const hasMatch = hits.length > 0;
  const satisfies = hasMatch && hits.every(h => h.answerSatisfiesContract);
  const verdict = classifyOfflineExternStub(hasContradiction, hasMatch, satisfies);
  if (verdict === 'stub_match_ok') {
    return { verdict, answer: hits[0]!.answer, diagnostic: null };
  }
  const code = verdict === 'stub_reject_contradiction_e824' ? 'E824' : verdict === 'stub_reject_missing_e820' ? 'E820' : 'E506';
  const msg =
    verdict === 'stub_reject_contradiction_e824'
      ? `Contradictory duplicate "given fn" stubs for "${params.qualifiedName}".`
      : verdict === 'stub_reject_missing_e820'
        ? `Offline example exercised unstubbed extern fn "${params.qualifiedName}". Add a matching "given fn" stub.`
        : `Offline "given fn" stub for "${params.qualifiedName}" violates its contract.`;
  return {
    verdict,
    diagnostic: makeDiagnostic(code, params.file, params.span, msg, params.area !== undefined ? { area: params.area } : undefined),
  };
}

/** FNV-1a 64-bit hex digest for deterministic, filesystem-independent provenance profiles. */
function stableHashHex(input: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i++) {
    h ^= BigInt(input.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `fnv1a64:${h.toString(16).padStart(16, '0')}`;
}

/**
 * Computes filesystem-independent `ExternProvenance` from resolved specs, active target,
 * and `binds fn` binding targets (zero `basename(workspaceRoot)` fallback!).
 */
export function computeExternProvenance(params: {
  readonly program: ProgramEnv;
  readonly activeAreas: ReadonlySet<string>;
  readonly targetId: string;
  readonly specVersion: string;
  readonly codecTag?: string;
  readonly explicitProviderId?: string;
}): ExternProvenance {
  const { program, activeAreas, targetId, specVersion, codecTag, explicitProviderId } = params;
  const sigLines: string[] = [`spec:${specVersion}`, `codec:${codecTag ?? 'default'}`];
  const providerEntries: string[] = [];
  const includedAreas = new Set<string>(activeAreas);
  const queue = [...activeAreas];
  while (queue.length > 0) {
    const name = queue.shift()!;
    const a = program.areas.get(name);
    if (a === undefined) continue;
    for (const imp of a.importedCallables.values()) {
      if (!includedAreas.has(imp.area)) {
        includedAreas.add(imp.area);
        queue.push(imp.area);
      }
    }
    for (const impT of a.importedTypes.values()) {
      if (!includedAreas.has(impT.area)) {
        includedAreas.add(impT.area);
        queue.push(impT.area);
      }
    }
  }
  for (const area of [...program.areaOrder].sort((a, b) => a.areaName.localeCompare(b.areaName))) {
    if (!includedAreas.has(area.areaName)) continue;
    for (const decl of area.spec.decls) {
      if (decl.kind === 'ExternFnDecl') {
        const contracts = decl.contracts.map(c => `${c.kind}:${c.binder ?? ''}:${formatExpr(c.expr)}`).join(',');
        const sigParams = decl.params.map(p => `${p.name.name}:${formatTypeExpr(p.type)}`).join(',');
        sigLines.push(`extern:${area.areaName}::${decl.name.name}(${sigParams})->${formatTypeExpr(decl.returnType)}[${contracts}]`);
        providerEntries.push(`${area.areaName}::${decl.name.name}`);
      } else if (decl.kind === 'EnumDecl') {
        const backing = decl.backingType ?? 'none';
        const members = decl.variants
          .map((v, i) => {
            const iv = decl.variantValues?.[i];
            return iv !== undefined ? `${v.name}=${iv}` : v.name;
          })
          .join(',');
        const subs = decl.subDecls
          .map(sd =>
            sd.kind === 'subset'
              ? `subset:${sd.name.name}[${sd.members.map(m => m.name).join(',')}]`
              : `partition:${sd.name.name}[${sd.arms.map(ar => `${ar.name.name}=${ar.members.map(m => m.name).join('|')}`).join(',')}]`,
          )
          .join(';');
        sigLines.push(`enum:${area.areaName}::${decl.name.name}:${backing}{${members}}${subs.length > 0 ? `[${subs}]` : ''}`);
      } else if (decl.kind === 'RecordDecl') {
        const fields = decl.fields.map(f => `${f.name.name}:${formatTypeExpr(f.type)}`).join(',');
        sigLines.push(`record:${area.areaName}::${decl.name.name}{${fields}}`);
      } else if (decl.kind === 'TypeDecl') {
        const defDesc =
          decl.def.kind === 'union'
            ? decl.def.variants
                .map(
                  v =>
                    `${v.name.name}(${(v.namedFields ?? []).map(f => `${f.name.name}:${formatTypeExpr(f.type)}`).join(',')}|${v.payload.map(t => formatTypeExpr(t)).join(',')})`,
                )
                .join('|')
            : decl.def.kind === 'alias'
              ? `${formatTypeExpr(decl.def.base)}${decl.def.where !== undefined ? ` where ${formatExpr(decl.def.where)}` : ''}`
              : decl.def.kind;
        sigLines.push(`type:${area.areaName}::${decl.name.name}=${defDesc}`);
      }
    }
    for (const c of area.header.clauses) {
      if (c.kind === 'binds_fn') {
        const tgt = c.forTarget?.name ?? 'all';
        providerEntries.push(`bind:${area.areaName}::${c.name.name}@${tgt}->${c.endpoint.module.value}#${c.endpoint.exportName.name}`);
      }
    }
  }
  sigLines.sort();
  providerEntries.sort();
  const semanticProfile = stableHashHex(sigLines.join('\n'));
  const providerIdentity =
    explicitProviderId !== undefined && explicitProviderId.trim().length > 0
      ? explicitProviderId.trim()
      : providerEntries.length > 0
        ? stableHashHex(providerEntries.join('\n'))
        : `canon-no-externs:${targetId}`;
  return { contractRevision: specVersion, semanticProfile, target: targetId, providerIdentity };
}

/** Evaluates replay compatibility against recorded `ExternProvenance` (`classifyExternReplay`). */
export function evaluateExternReplay(params: {
  readonly mode: ExternReplayMode;
  readonly recorded: ExternProvenance;
  readonly current: ExternProvenance;
  readonly hasValidatedFixture: boolean;
}): { readonly verdict: ExternReplayVerdict; readonly simulated: boolean; readonly reason?: string } {
  const { mode, recorded, current, hasValidatedFixture } = params;
  const anySimulated = recorded.simulated === true || current.simulated === true;
  if ((mode === 'replay_exact_live' || mode === 'replay_cross_target') && anySimulated) {
    return {
      verdict: 'replay_reject_profile_mismatch',
      simulated: true,
      reason: `Simulated provenance cannot satisfy live "${mode}" verification for "${current.providerIdentity}".`,
    };
  }
  const semanticCompat =
    recorded.contractRevision === current.contractRevision &&
    recorded.semanticProfile === current.semanticProfile &&
    (recorded.locale ?? '') === (current.locale ?? '') &&
    (recorded.precision ?? '') === (current.precision ?? '') &&
    (recorded.rounding ?? '') === (current.rounding ?? '');
  const exactMatch =
    semanticCompat &&
    recorded.target === current.target &&
    recorded.providerIdentity === current.providerIdentity &&
    (recorded.providerVersion ?? '') === (current.providerVersion ?? '') &&
    (recorded.datasetRevision ?? '') === (current.datasetRevision ?? '') &&
    (recorded.datasetDigest ?? '') === (current.datasetDigest ?? '');
  const verdict = classifyExternReplay(mode, exactMatch, semanticCompat, hasValidatedFixture);
  if (verdict === 'replay_run_simulated') {
    return { verdict, simulated: true };
  }
  if (verdict === 'replay_reject_profile_mismatch') {
    return {
      verdict,
      simulated: false,
      reason:
        mode === 'replay_exact_live'
          ? `Exact replay profile mismatch (target/provider/dataset digest differs for "${current.providerIdentity}").`
          : `Cross-target semantic profile mismatch (contractRevision/semanticProfile differs for "${current.providerIdentity}").`,
    };
  }
  if (verdict === 'replay_reject_missing_fixture') {
    return { verdict, simulated: false, reason: 'Recorded-response replay requires an approved, validated fixture.' };
  }
  return { verdict, simulated: false };
}

/** Checks that every active non-draft target provides live `binds fn` bindings for reachable externs (`E821`). */
export function checkLiveExternBindings(params: {
  readonly area: AreaEnv;
  readonly targetId: string;
  readonly targetActive: boolean;
  readonly isDraft: boolean;
  readonly reachableExternNames: readonly string[];
}): readonly Diagnostic[] {
  const { area, targetId, targetActive, isDraft, reachableExternNames } = params;
  if (reachableExternNames.length === 0) return [];
  const boundNames = new Set(
    area.header.clauses
      .filter((c): c is Extract<typeof c, { kind: 'binds_fn' }> => c.kind === 'binds_fn')
      .filter(c => c.forTarget === undefined || c.forTarget.name === targetId || (targetId === 'typescript' && c.forTarget.name === 'ts'))
      .map(c => c.name.name),
  );
  const missing = reachableExternNames.filter(n => !boundNames.has(n));
  const verdict: LiveExternBindingVerdict = classifyLiveExternBinding(targetActive, isDraft, missing.length > 0);
  if (verdict !== 'live_extern_reject_missing_e821') return [];
  return missing.map(name =>
    makeDiagnostic(
      'E821',
      area.file,
      area.header.span,
      `Active target "${targetId}" is missing required live "binds fn ${name}" binding in area "${area.areaName}".`,
      { area: area.areaName },
    ),
  );
}

/** Checks public `extern fn` declarations for `W831` across spec, package, and `owns glue` roots. */
export function checkUnusedPublicExternDecls(params: {
  readonly program: ProgramEnv;
  readonly glueIndex: GlueOwnershipIndex;
  readonly ignoredAreas?: ReadonlySet<string>;
  readonly specConsumers: ReadonlySet<string>;
  readonly packageConsumers: ReadonlySet<string>;
  readonly glueConsumers: ReadonlySet<string>;
}): readonly Diagnostic[] {
  const { program, ignoredAreas = new Set<string>(), specConsumers, packageConsumers, glueConsumers } = params;
  const diags: Diagnostic[] = [];
  for (const area of program.areaOrder) {
    for (const decl of area.spec.decls) {
      if (decl.kind !== 'ExternFnDecl' && decl.kind !== 'PortDecl') continue;
      const qual = `${area.areaName}::${decl.name.name}`;
      const isPub = decl.isPub === true;
      const verdict: UnusedHostDeclVerdict = classifyUnusedPublicHostDecl(
        isPub,
        ignoredAreas.has(area.areaName),
        specConsumers.has(qual) || specConsumers.has(decl.name.name),
        packageConsumers.has(qual) || packageConsumers.has(decl.name.name),
        glueConsumers.has(qual) || glueConsumers.has(decl.name.name),
      );
      if (verdict === 'host_decl_warn_w831') {
        const label = decl.kind === 'PortDecl' ? 'port' : 'extern fn';
        diags.push(
          makeDiagnostic(
            'W831',
            area.file,
            decl.span ?? ZERO_SPAN,
            `Public ${label} "${qual}" has no consumer in configured spec, package, or owns glue roots.`,
            { severity: 'warning', area: area.areaName },
          ),
        );
      }
    }
  }
  return diags;
}

/** Verifies echo provider conformance and `Bytes` defensive snapshotting (`G02`–`G03`). */
export function evaluateEchoProviderConformance(params: {
  readonly call: GenericCall;
  readonly stubs: readonly StubAnswer[];
  readonly vectors: readonly EchoVector[];
  readonly bufferHex: string;
  readonly responseHex: string | null;
  readonly previousHex: string | null;
}): {
  readonly stubVerdict: OfflineExternStubVerdict;
  readonly contradictory: boolean;
  readonly hasPositiveVector: boolean;
  readonly conforms: boolean;
  readonly fits: boolean;
  readonly echoRun: EchoRun;
} {
  const bufLen = params.bufferHex.length > 0 ? Math.floor((params.bufferHex.length * 3) / 4) : 0;
  return {
    stubVerdict: resolveEchoStub(params.call, params.stubs),
    contradictory: conflictingAnswers(params.stubs),
    hasPositiveVector: hasSuccessVector(params.vectors),
    conforms: conformsEcho(params.vectors) && bufLen <= MAX_FRAME,
    fits: responseFits(params.responseHex, params.bufferHex),
    echoRun: runEcho(params.bufferHex, params.responseHex, params.previousHex),
  };
}
