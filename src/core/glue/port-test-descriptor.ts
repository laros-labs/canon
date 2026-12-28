/**
 * Pure shared descriptor & sample builder for TS and Python `canon test` port runners.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Diagnostic } from '../diagnostics.ts';
import { makeDiagnostic } from '../diagnostics.ts';
import type { AreaEnv } from '../env.ts';
import type { SemType } from '../types.ts';
import { sampleSingleSemType } from './extern-probes.ts';
import { unwrapRefinedAlias } from './extern-types.ts';
import { resolveIdempotencyKeyPlan, toCamelPortName } from './port-codegen-plan.ts';
import type { PortOpPlan, PortPlan } from './port-plan.ts';

export type PortEvidenceKind = 'port_fake_schedule' | 'live_port_provider';

export interface PortProviderSpec {
  readonly port: string;
  readonly modulePath: string;
  readonly exportName: string;
}

export interface PortOpRunReport {
  readonly port: string;
  readonly op: string;
  readonly target: 'ts' | 'python';
  readonly evidence: PortEvidenceKind;
  readonly simulated: boolean;
  readonly ok: boolean;
  readonly schedulesPassed: readonly string[];
  readonly txTrapPassed: boolean;
  readonly guardChecksPassed: boolean;
  readonly notes: readonly string[];
}

export interface PortAreaRunSummary {
  readonly reports: readonly PortOpRunReport[];
  readonly diagnostics: readonly Diagnostic[];
  readonly testsRun: number;
}

export type RawPortOpResult = PortOpRunReport & { readonly failures: readonly { readonly code: 'E506' | 'E822'; readonly msg: string }[] };

export function encodePortSampleVal(v: unknown, dialect: 'ts' | 'python', intMode: 'bigint' | 'number' = 'bigint'): unknown {
  if (typeof v === 'bigint')
    return dialect === 'ts' ? (intMode === 'number' ? Number(v) : { __canonTag: 'bigint', v: v.toString() }) : Number(v);
  if (v instanceof Uint8Array) return { __canonTag: 'bytes', v: Array.from(v) };
  if (v instanceof Map) {
    return {
      __canonTag: 'map',
      v: [...v.entries()].map(([k, val]) => [encodePortSampleVal(k, dialect, intMode), encodePortSampleVal(val, dialect, intMode)]),
    };
  }
  if (v instanceof Set) return { __canonTag: 'set', v: [...v].map(x => encodePortSampleVal(x, dialect, intMode)) };
  if (Array.isArray(v)) return v.map(x => encodePortSampleVal(x, dialect, intMode));
  if (v === undefined && dialect === 'ts') return { __canonTag: 'undef' };
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = encodePortSampleVal(val, dialect, intMode);
    return out;
  }
  return v;
}

function adaptPortSampleForCodec(
  val: unknown,
  t: SemType,
  opts?: {
    readonly optionMode?: 'null' | 'undefined' | 'omit' | 'nullish';
    readonly resolveEnumMember?: (enumName: string, member: string) => string;
  },
): unknown {
  if (opts === undefined) return val;
  const u = unwrapRefinedAlias(t);
  if (u.kind === 'option') {
    if (val === null || val === undefined) {
      return opts.optionMode === 'undefined' || opts.optionMode === 'omit' ? undefined : null;
    }
    return adaptPortSampleForCodec(val, u.elem, opts);
  }
  if ((u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') && typeof val === 'string' && opts.resolveEnumMember) {
    const enumName = u.kind === 'subset' ? u.parentEnum.name : u.name;
    return opts.resolveEnumMember(enumName, val);
  }
  if ((u.kind === 'list' || u.kind === 'set') && Array.isArray(val)) {
    return val.map(el => adaptPortSampleForCodec(el, u.elem, opts));
  }
  if (u.kind === 'tuple' && Array.isArray(val)) {
    return val.map((el, i) => adaptPortSampleForCodec(el, u.elems[i]!, opts));
  }
  if (u.kind === 'record' && val !== null && typeof val === 'object' && !Array.isArray(val)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const ft = u.fields.get(k);
      out[k] = ft !== undefined ? adaptPortSampleForCodec(v, ft, opts) : v;
    }
    return out;
  }
  return val;
}

export function sampleInvalidPortValue(t: SemType, dialect: 'ts' | 'python'): { readonly found: boolean; readonly value: unknown } {
  const u = unwrapRefinedAlias(t);
  if (u.kind === 'refined') {
    if (u.base === 'int') {
      if (Number.isFinite(u.min)) return { found: true, value: dialect === 'ts' ? BigInt(Math.ceil(u.min)) - 1n : Math.ceil(u.min) - 1 };
      if (Number.isFinite(u.max)) return { found: true, value: dialect === 'ts' ? BigInt(Math.floor(u.max)) + 1n : Math.floor(u.max) + 1 };
    }
    if (u.base === 'string') {
      if (u.alphabet === 'digits') return { found: true, value: 'not-digits!' };
      if (u.alphabet === 'hex') return { found: true, value: 'zzzz' };
      if (Number.isFinite(u.min) && u.min > 0) return { found: true, value: '' };
      if (Number.isFinite(u.max)) return { found: true, value: 'x'.repeat(Math.floor(u.max) + 1) };
    }
    return { found: false, value: null };
  }
  if (u.kind === 'bytes' && u.lenBounds !== undefined) {
    return { found: true, value: new Uint8Array(u.lenBounds.min > 0 ? Math.max(0, u.lenBounds.min - 1) : u.lenBounds.max + 1) };
  }
  if (u.kind === 'list' || u.kind === 'set') {
    const inner = sampleInvalidPortValue(u.elem, dialect);
    return inner.found ? { found: true, value: [inner.value] } : { found: false, value: null };
  }
  if (u.kind === 'record') {
    for (const [k, ft] of u.fields.entries()) {
      const inner = sampleInvalidPortValue(ft, dialect);
      if (inner.found) {
        const obj: Record<string, unknown> = {};
        for (const [ok, oft] of u.fields.entries()) obj[ok] = ok === k ? inner.value : sampleSingleSemType(oft, 0);
        return { found: true, value: obj };
      }
    }
  }
  if (t.kind === 'refined_alias') {
    const inner = sampleInvalidPortValue(t.base, dialect);
    if (inner.found) return inner;
    const baseU = unwrapRefinedAlias(t.base);
    if (baseU.kind === 'int') return { found: true, value: dialect === 'ts' ? -1n : -1 };
    if (baseU.kind === 'string') return { found: true, value: '' };
  }
  return { found: false, value: null };
}

export function buildPortOpDescriptor(
  op: PortOpPlan,
  dialect: 'ts' | 'python',
  provider: Record<string, unknown> | null,
  codecOpts?: {
    readonly intMode?: 'bigint' | 'number';
    readonly optionMode?: 'null' | 'undefined' | 'omit' | 'nullish';
    readonly resolveEnumMember?: (enumName: string, member: string) => string;
  },
): Record<string, unknown> {
  const paramTypes = op.contract.params.map(p => p.type);
  const intMode = dialect === 'ts' ? (codecOpts?.intMode ?? 'bigint') : 'bigint';
  const enc = (v: unknown): unknown => encodePortSampleVal(v, dialect, intMode);
  const adapt = (v: unknown, t: SemType): unknown => adaptPortSampleForCodec(v, t, codecOpts);
  const validCandidates = [0, 1, 2, 3].map(idx => paramTypes.map(pt => enc(adapt(sampleSingleSemType(pt, idx), pt))));
  const invalidCandidates: unknown[][] = [];
  for (let i = 0; i < paramTypes.length; i++) {
    const inv = sampleInvalidPortValue(paramTypes[i]!, dialect);
    if (inv.found) {
      invalidCandidates.push(paramTypes.map((pt, j) => enc(adapt(j === i ? inv.value : sampleSingleSemType(pt, 0), pt))));
    }
  }
  const retU = unwrapRefinedAlias(op.contract.returnType);
  const isResult = retU.kind === 'result';
  const okCandidates = isResult
    ? [0, 1, 2, 3].map(idx => enc({ ok: true, value: adapt(sampleSingleSemType(retU.ok, idx), retU.ok) }))
    : [0, 1, 2, 3].map(idx => enc(adapt(sampleSingleSemType(op.contract.returnType, idx), op.contract.returnType)));
  const errKey = dialect === 'ts' ? 'value' : 'error';
  const errCandidates = isResult
    ? [0, 1, 2, 3].map(idx => enc({ ok: false, [errKey]: adapt(sampleSingleSemType(retU.err, idx), retU.err) }))
    : [];
  const keyPlan = resolveIdempotencyKeyPlan(op);
  return {
    portName: op.portName,
    opName: op.opName,
    fnName: toCamelPortName(op.opName),
    isIdempotent: op.isIdempotent,
    isReadOnly: op.isReadOnly,
    isResult,
    idempotencyKeyMode: keyPlan.mode,
    idempotencyKeyParam: keyPlan.paramName ?? null,
    idempotencyKeyField: keyPlan.fieldName ?? null,
    paramNames: op.contract.params.map(p => p.name),
    hasRequires: op.contract.requires.length > 0,
    validCandidates,
    invalidCandidates,
    okCandidates,
    errCandidates,
    provider,
  };
}

export function collectPortRunSummary(
  area: AreaEnv,
  plans: readonly PortPlan[],
  rawResults: readonly RawPortOpResult[],
): PortAreaRunSummary {
  const diagnostics: Diagnostic[] = [];
  const reports: PortOpRunReport[] = [];
  const zeroSpan = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
  for (const r of rawResults) {
    const plan = plans.find(p => p.name === r.port);
    const op = plan?.ops.find(o => o.opName === r.op);
    for (const f of r.failures) {
      diagnostics.push(makeDiagnostic(f.code, plan?.file ?? area.file, op?.span ?? plan?.span ?? zeroSpan, f.msg, { area: area.areaName }));
    }
    const { failures: _f, ...clean } = r;
    void _f;
    reports.push(clean);
  }
  return { reports, diagnostics, testsRun: reports.length };
}
