/**
 * Live dogfood adapters for Track T4 (`F11`–`F16`; Core `WirePlan`, TS app/Zod 4, Python app/Pydantic 2).
 * Every bound function executes real Core checking/planning or real compiled TS/Python decoders
 * — zero short-circuiting to generated `.canon.ts` spec rules.
 */

import { checkProgram, parse } from '../../src/core/index.ts';
import type { CodecOptions } from '../../src/core/config-codec.ts';
import { checkUniqueSemanticMapKeys, resolveWirePlan } from '../../src/core/ir/plan-wire.ts';
import type { CanonValue } from '../../src/core/eval/values.ts';
import { generatePythonAppCode } from '../../src/targets/python/app-emitter.ts';
import { generatePythonPydanticCode } from '../../src/targets/python/pydantic-emitter.ts';
import { generateTsAppCode } from '../../src/targets/ts/app-emitter.ts';
import { generateTsZodCode } from '../../src/targets/ts/zod-emitter.ts';
import { checkInlineSpec, runPyGeneratedModule, runTsGeneratedModule } from '../consolidation/observation-runner.ts';

const memo = new Map<string, unknown>();
function cached<T>(key: string, fn: () => T): T {
  if (memo.has(key)) return memo.get(key) as T;
  const val = fn();
  memo.set(key, val);
  return val;
}

function compileInline(src: string, file = 't4.canon') {
  const res = checkInlineSpec(src, file);
  if (res.program === null || res.errors.length > 0) {
    throw new Error(`Spec check failed (${file}): ${res.errors.map(e => `${e.code}: ${e.message}`).join(' | ')}`);
  }
  const area = res.program.areaOrder[res.program.areaOrder.length - 1]!;
  return { program: res.program, area };
}

function scalarSpec(sk: string): { readonly type: string; readonly codec: string } {
  switch (sk) {
    case 'ws_string':
      return { type: 'String', codec: '' };
    case 'ws_int':
      return { type: 'Int', codec: '' };
    case 'ws_float':
      return { type: 'Int', codec: '' };
    case 'ws_bool':
      return { type: 'Bool', codec: '' };
    case 'ws_bytes':
      return { type: 'Timestamp', codec: 'wire: "bytes"' };
    case 'ws_unit':
      return { type: 'Unit', codec: '' };
    case 'ws_decimal_str':
      return { type: 'Decimal(10, 2)', codec: 'decimal: "string"' };
    case 'ws_decimal_num':
      return { type: 'Decimal(10, 2)', codec: 'decimal: "number"' };
    case 'ws_ts_iso':
      return { type: 'Timestamp', codec: 'temporal: "iso_string"' };
    case 'ws_ts_epoch':
      return { type: 'Timestamp', codec: 'temporal: "epoch_ms"' };
    case 'ws_dur_iso':
      return { type: 'Duration', codec: 'temporal: "iso_string"' };
    case 'ws_dur_ms':
      return { type: 'Duration', codec: 'temporal: "epoch_ms"' };
    default:
      throw new Error(`Unknown WireScalarKind: ${sk}`);
  }
}

export function liveT4F11CheckDisjoint(a: string, b: string): string {
  return cached(`f11:${a}:${b}`, () => {
    const sa = scalarSpec(a);
    const sb = scalarSpec(b);
    const vCodecA = sa.codec ? `a: { ${sa.codec} }` : '';
    const vCodecB = sb.codec ? `b: { ${sb.codec} }` : '';
    const variantsCodec = [vCodecA, vCodecB].filter(Boolean).join(', ');
    const codecBody = variantsCodec
      ? `union_style: "untagged_exclusive", variants: { ${variantsCodec} }`
      : `union_style: "untagged_exclusive"`;
    const src = `canon 1.0\narea f11_${a}_${b}\ntype U = | a { value: ${sa.type} } | b { value: ${sb.type} }\n  codec with { ${codecBody} }`;
    const res = checkInlineSpec(src, `f11_${a}_${b}.canon`);
    if (res.errors.some(d => d.code === 'E312')) return 'wso_overlap_e312';
    return 'wso_disjoint';
  });
}

export function liveT4F11NestedOverrideE312(ownerIsStr: boolean, hasOverride: boolean, varIsStr: boolean): boolean {
  return cached(`f11_ov:${ownerIsStr}:${hasOverride}:${varIsStr}`, () => {
    const ownerMode = ownerIsStr ? 'iso_string' : 'epoch_ms';
    const varMode = varIsStr ? 'iso_string' : 'epoch_ms';
    const varClause = hasOverride ? `, variants: { ts: { temporal: "${varMode}" } }` : '';
    const src = `canon 1.0\narea f11_ov\ntype U = | ts { value: Timestamp } | s { value: String }\n  codec with { union_style: "untagged_exclusive", temporal: "${ownerMode}"${varClause} }`;
    const res = checkInlineSpec(src, 'f11_ov.canon');
    const e312 = res.errors.find(d => d.code === 'E312');
    // When effective Timestamp mode is iso_string, it overlaps String -> E312 at the declaring span (line 3).
    if (e312 !== undefined) {
      if (e312.span.start.line !== 3) throw new Error(`Expected E312 at declaring line 3, got line ${e312.span.start.line}`);
      return true;
    }
    return false;
  });
}

export function liveT4F12CheckPositional(hasNamed: boolean, collides: boolean): string {
  return cached(`f12_core:${hasNamed}:${collides}`, () => {
    const vCodec = hasNamed
      ? `tag_field: "kind", variants: { price: { tag: "price", fields: ["${collides ? 'kind' : 'amount'}"] } }`
      : `tag_field: "kind"`;
    const src = `canon 1.0\narea f12_c\npub type Price = | price(Decimal(10, 2)) | empty\n  codec with { ${vCodec} }`;
    const res = checkInlineSpec(src, 'f12_c.canon');
    return res.errors.some(d => d.code === 'E315') ? 'pos_verdict_e315' : 'pos_verdict_ok';
  });
}

export function liveT4F14CoreMapKeyVerdict(k: string): string {
  const s = (v: string): CanonValue => ({ kind: 'string', value: v });
  const i = (v: bigint): CanonValue => ({ kind: 'int', value: v });
  const d = (m: bigint, sc: number): CanonValue => ({ kind: 'decimal', mantissa: m, scale: sc });
  const ts = (t: bigint): CanonValue => ({ kind: 'timestamp', ticks: t });
  const entries: readonly (readonly [CanonValue, CanonValue])[] =
    k === 'cmk_distinct'
      ? [
          [s('a'), i(1n)],
          [s('b'), i(2n)],
        ]
      : k === 'cmk_dup_diff_val'
        ? [
            [s('a'), i(1n)],
            [s('a'), i(2n)],
          ]
        : k === 'cmk_dup_same_val'
          ? [
              [s('a'), i(1n)],
              [s('a'), i(1n)],
            ]
          : k === 'cmk_dup_decimal_scale'
            ? [
                [d(10n, 1), i(1n)],
                [d(100n, 2), i(2n)],
              ]
            : [
                [ts(1000n), i(1n)],
                [ts(1000n), i(2n)],
              ];
  const r = checkUniqueSemanticMapKeys(entries);
  if (!r.ok && (!r.conflict.message.includes('[0]') || !r.conflict.message.includes('[1]'))) {
    throw new Error(`Duplicate map key diagnostic must identify conflicting entries: ${r.conflict.message}`);
  }
  return r.verdict;
}

export function liveT4F15CoreDefaultOk(c: string): boolean {
  return cached(`f15_core:${c}`, () => {
    const cases: Record<string, { src: string; expectErr?: boolean; expectVal?: (v: CanonValue | undefined) => boolean }> = {
      cdc_len_str: {
        src: `canon 1.0\narea f15c\npub type U = | item { v: Int = len("abc") }`,
        expectVal: v => v?.kind === 'int' && v.value === 3n,
      },
      cdc_arith: {
        src: `canon 1.0\narea f15c\npub type U = | item { v: Int = (2 + 3) * 4 }`,
        expectVal: v => v?.kind === 'int' && v.value === 20n,
      },
      cdc_bool_short_circuit: {
        src: `canon 1.0\narea f15c\npub type U = | item { v: Bool = false and (1 div 0 == 0) }`,
        expectVal: v => v?.kind === 'bool' && v.value === false,
      },
      cdc_neg_decimal: {
        src: `canon 1.0\narea f15c\npub type U = | item { v: Decimal(10, 2) = -1.50 }`,
        expectVal: v => v?.kind === 'decimal' && v.mantissa === -150n && v.scale === 2,
      },
      cdc_explicit_null_vs_absent: {
        src: `canon 1.0\narea f15c\npub type U = | item { v: Option<Int> = some(7) }`,
        expectVal: v => v?.kind === 'option' && v.value?.kind === 'int' && v.value.value === 7n,
      },
      cdc_non_closed_ref: { src: `canon 1.0\narea f15c\nstate { s: Int = 1 }\npub type U = | item { v: Int = state.s }`, expectErr: true },
    };
    const spec = cases[c];
    if (spec === undefined) throw new Error(`Unknown CoreDefaultCase: ${c}`);
    const parsed = parse(spec.src, `f15_${c}.canon`, { checkFileName: false });
    if (parsed.ast === null) return false;
    const checked = checkProgram([{ file: `f15_${c}.canon`, ast: parsed.ast }]);
    const hasErr = checked.diagnostics.some(d => d.severity === 'error');
    if (spec.expectErr) return hasErr;
    if (hasErr) return false;
    const area = checked.program.areaOrder[checked.program.areaOrder.length - 1]!;
    const plan = resolveWirePlan(area, checked.program);
    const entry = plan.resolvedDefaults.find(d => d.ownerName === 'U::item' && d.fieldName === 'v');
    return entry !== undefined && entry.status === 'ok' && spec.expectVal!(entry.value);
  });
}

export function liveT4F16CoreIntervalStrategy(kind: string): string {
  return cached(`f16_core:${kind}`, () => {
    const map: Record<string, { elem: string; codec: string; manifest?: CodecOptions }> = {
      io_numeric: { elem: 'Int', codec: '' },
      io_duration_iso: { elem: 'Duration', codec: 'codec with { temporal: "iso_string" }', manifest: { temporal: 'iso_string' } },
      io_timestamp_instant: { elem: 'Timestamp', codec: 'codec with { temporal: "iso_string" }', manifest: { temporal: 'iso_string' } },
      io_timestamp_bytes: { elem: 'Timestamp', codec: 'codec with { wire: "bytes" }', manifest: { wire: 'bytes' } },
    };
    const m = map[kind];
    if (m === undefined) throw new Error(`Unknown IntervalOrderKind: ${kind}`);
    const { area, program } = compileInline(
      `canon 1.0\narea f16c\npub record W { span: Interval<${m.elem}> }\n  ${m.codec}`,
      `f16_${kind}.canon`,
    );
    const plan = resolveWirePlan(area, program, m.manifest);
    const iv = plan.intervals?.[0];
    if (iv === undefined) throw new Error(`No interval strategy resolved for ${kind}`);
    return iv.strategy;
  });
}

export function liveT4TsF12PositionalOk(hasNamed: boolean, collides: boolean): boolean {
  return cached(`ts_f12:${hasNamed}:${collides}`, () => {
    const vCodec = hasNamed
      ? `tag_field: "kind", variants: { price: { tag: "price", fields: ["${collides ? 'kind' : 'amount'}"] } }`
      : `tag_field: "kind"`;
    const src = `canon 1.0\narea f12_ts\npub type Price = | price(Decimal(10, 2)) | empty\n  codec with { ${vCodec} }`;
    if (hasNamed && collides) {
      const res = checkInlineSpec(src, 'f12_ts.canon');
      return !res.errors.some(d => d.code === 'E315');
    }
    const { area, program } = compileInline(src, 'f12_ts.canon');
    const code = generateTsZodCode({ area, program });
    const input = hasNamed ? '{ kind: "price", amount: "1.00" }' : '{ kind: "price", args: ["1.00"] }';
    const check = hasNamed ? 'enc.kind === "price" && enc.amount === "1.00"' : 'enc.kind === "price" && enc.args?.[0] === "1.00"';
    const run = runTsGeneratedModule(
      { 'f12_ts.zod.canon.ts': code },
      `import { PriceCodec } from './f12_ts.zod.canon.ts';\nconst enc = PriceCodec.encode(PriceCodec.decode(${input}));\nconsole.log(JSON.stringify({ ok: ${check} }));`,
      { linkZod: true },
    );
    return run.tscOk && run.runStatus === 0 && (run.parsed as { ok?: boolean } | undefined)?.ok === true;
  });
}

export function liveT4TsF13NestedOk(nt: string): boolean {
  return cached(`ts_f13:${nt}`, () => {
    const specs: Record<string, { type: string; input: string }> = {
      nt_list_tuple_dec_int: { type: 'List<(Decimal(10, 2), Int)>', input: '[["1.25", 7]] as [string, number][]' },
      nt_list_dec: { type: 'List<Decimal(10, 2)>', input: '["1.25"]' },
      nt_set_tuple_dec_int: { type: 'Set<(Decimal(10, 2), Int)>', input: '[["1.25", 7]] as [string, number][]' },
      nt_map_str_list_tuple: {
        type: 'Map<String, List<(Decimal(10, 2), Int)>>',
        input: '[["k", [["1.25", 7]]]] as [string, [string, number][]][]',
      },
      nt_tuple_with_set: { type: '(Set<Decimal(10, 2)>, Int)', input: '[["1.25"], 7] as [string[], number]' },
    };
    const s = specs[nt];
    if (s === undefined) throw new Error(`Unknown TsNestedWireType: ${nt}`);
    const { area, program } = compileInline(`canon 1.0\narea f13_ts\npub record Box { v: ${s.type} }`, `f13_${nt}.canon`);
    const code = generateTsZodCode({ area, program });
    const run = runTsGeneratedModule(
      { 'f13_ts.zod.canon.ts': code },
      `import { BoxCodec } from './f13_ts.zod.canon.ts';\nconst raw = { v: ${s.input} };\nconst rt = BoxCodec.encode(BoxCodec.decode(raw));\nconsole.log(JSON.stringify({ ok: JSON.stringify(rt) === JSON.stringify(raw) }));`,
      { linkZod: true },
    );
    return run.tscOk && run.runStatus === 0 && (run.parsed as { ok?: boolean } | undefined)?.ok === true;
  });
}

function runMapDupTs(k: string): boolean {
  return cached(`ts_f14:${k}`, () => {
    const isDec = k === 'tmk_dup_decimal_scale' || k === 'cmk_dup_decimal_scale';
    const isTs = k === 'tmk_dup_timestamp_offset' || k === 'cmk_dup_timestamp_offset';
    const kType = isDec ? 'Decimal(10, 2)' : isTs ? 'Timestamp' : 'String';
    const codec = isDec ? '\n  codec with { decimal: "number" }' : isTs ? '\n  codec with { temporal: "iso_string" }' : '';
    const entries = isDec
      ? '[[1.5, 1], [1.50, 2]]'
      : isTs
        ? '[["2025-01-01T00:00:00Z", 1], ["2025-01-01T01:00:00+01:00", 2]]'
        : k === 'tmk_distinct' || k === 'cmk_distinct'
          ? '[["a", 1], ["b", 2]]'
          : k === 'tmk_dup_same_val' || k === 'cmk_dup_same_val'
            ? '[["a", 1], ["a", 1]]'
            : '[["a", 1], ["a", 2]]';
    const { area, program } = compileInline(`canon 1.0\narea f14_ts\npub record H { m: Map<${kType}, Int> }${codec}`, `f14_${k}.canon`);
    const zCode = generateTsZodCode({ area, program });
    const aCode = generateTsAppCode(area, program);
    const zr = runTsGeneratedModule(
      { 'f14_ts.zod.canon.ts': zCode },
      `import { HCodec, HWireSchema } from './f14_ts.zod.canon.ts';\nconst wr = HWireSchema.safeParse({ m: ${entries} });\ntry { const out = HCodec.decode({ m: ${entries} }); console.log(JSON.stringify({ ok: wr.success, size: out.m.size, wMsg: wr.success ? '' : wr.error.issues.map(i => i.message).join('; ') })); } catch (e) { console.log(JSON.stringify({ ok: false, wOk: wr.success, msg: e instanceof Error ? e.message : String(e) })); }`,
      { linkZod: true },
    );
    const ar = runTsGeneratedModule(
      { 'f14_ts.canon.ts': aCode },
      `import { decodeH } from './f14_ts.canon.ts';\nconst r = decodeH({ m: ${entries} });\nconsole.log(JSON.stringify({ ok: r.ok, msg: r.ok ? '' : r.errors.map(e => e.message).join('; ') }));`,
      { linkZod: false },
    );
    const zp = zr.parsed as { ok?: boolean; wOk?: boolean; msg?: string } | undefined;
    const ap = ar.parsed as { ok?: boolean; msg?: string } | undefined;
    if (!zr.tscOk || zr.runStatus !== 0 || !ar.tscOk || ar.runStatus !== 0) return false;
    if (
      zp?.ok === false &&
      !(zp.wOk === false && zp.msg?.includes('Duplicate map key') && zp.msg.includes('[0]') && zp.msg.includes('[1]'))
    ) {
      throw new Error(`Expected Zod WireSchema+Codec duplicate map key diagnostic identifying [0] and [1], got: ${JSON.stringify(zp)}`);
    }
    if (ap?.ok === false && !(ap.msg?.includes('Duplicate map key') && ap.msg.includes('[0]') && ap.msg.includes('[1]'))) {
      throw new Error(`Expected ts-app duplicate map key diagnostic identifying [0] and [1], got: ${ap.msg}`);
    }
    return zp?.ok === true && ap?.ok === true;
  });
}

export function liveT4TsF14MapDupOk(k: string): boolean {
  return runMapDupTs(k);
}

export function liveT4TsF15DefaultOk(c: string): boolean {
  return cached(`ts_f15:${c}`, () => {
    const norm = c === 'cdc_non_closed_ref' ? 'tdm_non_closed_diag' : c.startsWith('cdc_') ? `tdm_${c.slice(4)}` : c;
    if (norm === 'tdm_non_closed_diag') {
      const res = checkInlineSpec(`canon 1.0\narea f15_ts\nstate { s: Int = 1 }\npub type U = | item { v: Int = state.s }`, 'f15_nc.canon');
      return res.errors.some(d => d.code === 'E212');
    }
    const defs: Record<string, { decl: string; input: string; check: string }> = {
      tdm_len_str: { decl: 'v: Int = len("abc")', input: '{ tag: "item" }', check: 'v === 3' },
      tdm_arith: { decl: 'v: Int = (2 + 3) * 4', input: '{ tag: "item" }', check: 'v === 20' },
      tdm_bool_short_circuit: { decl: 'v: Bool = false and (1 div 0 == 0)', input: '{ tag: "item" }', check: 'v === false' },
      tdm_neg_decimal: { decl: 'v: Decimal(10, 2) = -1.50', input: '{ tag: "item" }', check: 'v === "-1.50"' },
      tdm_explicit_null_vs_absent: { decl: 'v: Option<Int> = some(7)', input: '{ tag: "item", v: null }', check: 'v === null' },
    };
    const d = defs[norm];
    if (d === undefined) throw new Error(`Unknown TsDefaultMatCase: ${c}`);
    const { area, program } = compileInline(`canon 1.0\narea f15_ts\npub type U = | item { ${d.decl} }`, `f15_${c}.canon`);
    const zCode = generateTsZodCode({ area, program });
    const aCode = generateTsAppCode(area, program);
    const zr = runTsGeneratedModule(
      { 'f15_ts.zod.canon.ts': zCode },
      `import { UWireSchema } from './f15_ts.zod.canon.ts';\nconst v = UWireSchema.parse(${d.input}).v;\nconsole.log(JSON.stringify({ ok: ${d.check} }));`,
      { linkZod: true },
    );
    const ar = runTsGeneratedModule(
      { 'f15_ts.canon.ts': aCode },
      `import { decodeU } from './f15_ts.canon.ts';\nconst r = decodeU(${d.input});\nconst v = r.ok ? r.value.v : undefined;\nconsole.log(JSON.stringify({ ok: r.ok && (${d.check}) }));`,
      { linkZod: false },
    );
    return (
      zr.tscOk &&
      zr.runStatus === 0 &&
      (zr.parsed as { ok?: boolean } | undefined)?.ok === true &&
      ar.tscOk &&
      ar.runStatus === 0 &&
      (ar.parsed as { ok?: boolean } | undefined)?.ok === true
    );
  });
}

export function liveT4TsF16IntervalOk(c: string): boolean {
  return cached(`ts_f16:${c}`, () => {
    const isBytes = c === 'tiv_ts_bytes_strict_and_ordered';
    const isTsIso = c.startsWith('tiv_ts_iso_');
    const elem = isTsIso || isBytes ? 'Timestamp' : 'Duration';
    const codec: CodecOptions = isBytes ? { wire: 'bytes' } : { temporal: 'iso_string' };
    const codecSrc = isBytes ? 'wire: "bytes"' : 'temporal: "iso_string"';
    const { area, program } = compileInline(
      `canon 1.0\narea f16_ts\npub record W { span: Interval<${elem}> }\n  codec with { ${codecSrc} }`,
      `f16_${c}.canon`,
    );
    const aCode = generateTsAppCode(area, program, codec);
    const zCode = generateTsZodCode({ area, program, options: { codec } });
    const payload =
      c === 'tiv_dur_2h_10h_ok'
        ? '{ span: { start: "PT2H", end: "PT10H" } }'
        : c === 'tiv_dur_10h_2h_reject'
          ? '{ span: { start: "PT10H", end: "PT2H" } }'
          : c === 'tiv_dur_equal_ok'
            ? '{ span: { start: "PT2H", end: "PT2H" } }'
            : c === 'tiv_dur_neg_ordered_ok'
              ? '{ span: { start: "-PT10H", end: "-PT2H" } }'
              : c === 'tiv_dur_neg_reversed_reject'
                ? '{ span: { start: "-PT2H", end: "-PT10H" } }'
                : c === 'tiv_ts_iso_offset_eq_ok'
                  ? '{ span: { start: "2025-01-01T00:00:00Z", end: "2025-01-01T01:00:00+01:00" } }'
                  : c === 'tiv_ts_iso_reversed_reject'
                    ? '{ span: { start: "2025-01-01T02:00:00Z", end: "2025-01-01T01:00:00Z" } }'
                    : '{ span: { start: new TextEncoder().encode("2"), end: new TextEncoder().encode("10") } }';
    const expectOk = c.endsWith('_ok') || isBytes;
    const ar = runTsGeneratedModule(
      { 'f16_ts.canon.ts': aCode },
      `import { decodeW } from './f16_ts.canon.ts';\nconst ok = decodeW(${payload}).ok;\nconsole.log(JSON.stringify({ ok }));`,
      { linkZod: false },
    );
    const zr = runTsGeneratedModule(
      { 'f16_ts.zod.canon.ts': zCode },
      `import { WWireSchema } from './f16_ts.zod.canon.ts';\nconst ok = WWireSchema.safeParse(${payload}).success;\nconsole.log(JSON.stringify({ ok }));`,
      { linkZod: true },
    );
    return (
      ar.tscOk &&
      ar.runStatus === 0 &&
      (ar.parsed as { ok?: boolean } | undefined)?.ok === expectOk &&
      zr.tscOk &&
      zr.runStatus === 0 &&
      (zr.parsed as { ok?: boolean } | undefined)?.ok === expectOk
    );
  });
}

export function liveT4PyF14MapDupOk(k: string): boolean {
  return cached(`py_f14:${k}`, () => {
    const isDec = k === 'cmk_dup_decimal_scale';
    const isTs = k === 'cmk_dup_timestamp_offset';
    const kType = isDec ? 'Decimal(10, 2)' : isTs ? 'Timestamp' : 'String';
    const codec = isDec ? '\n  codec with { decimal: "number" }' : isTs ? '\n  codec with { temporal: "iso_string" }' : '';
    const entries = isDec
      ? '[[1.5, 1], [1.50, 2]]'
      : isTs
        ? '[["2025-01-01T00:00:00Z", 1], ["2025-01-01T01:00:00+01:00", 2]]'
        : k === 'cmk_distinct'
          ? '[["a", 1], ["b", 2]]'
          : k === 'cmk_dup_same_val'
            ? '[["a", 1], ["a", 1]]'
            : '[["a", 1], ["a", 2]]';
    const { area, program } = compileInline(`canon 1.0\narea f14_py\npub record H { m: Map<${kType}, Int> }${codec}`, `f14_${k}.canon`);
    const pCode = generatePythonPydanticCode({ area, program });
    const aCode = generatePythonAppCode({ area, program });
    const pr = runPyGeneratedModule(
      { 'f14_py.py': pCode },
      `import json\nfrom pydantic import ValidationError\nfrom f14_py import H\ntry:\n    H.model_validate({"m": ${entries}})\n    print(json.dumps({"ok": True}))\nexcept ValidationError as e:\n    print(json.dumps({"ok": False, "msg": str(e)}))`,
      { requireModules: ['pydantic'] },
    );
    const ar = runPyGeneratedModule(
      { 'f14_app.py': aCode },
      `import json\nfrom f14_app import decode_h\nr = decode_h({"m": ${entries}})\nprint(json.dumps({"ok": r.ok, "msg": "" if r.ok else "; ".join(e.message for e in r.errors)}))`,
    );
    const pp = pr.parsed as { ok?: boolean; msg?: string } | undefined;
    const ap = ar.parsed as { ok?: boolean; msg?: string } | undefined;
    if (!pr.compileOk || pr.runStatus !== 0 || !ar.compileOk || ar.runStatus !== 0) return false;
    if (pp?.ok === false && !(pp.msg?.includes('Duplicate map key') && pp.msg.includes('[0]') && pp.msg.includes('[1]'))) {
      throw new Error(`Expected Pydantic duplicate map key diagnostic identifying [0] and [1], got: ${pp.msg}`);
    }
    if (ap?.ok === false && !(ap.msg?.includes('Duplicate map key') && ap.msg.includes('[0]') && ap.msg.includes('[1]'))) {
      throw new Error(`Expected py-app duplicate map key diagnostic identifying [0] and [1], got: ${ap.msg}`);
    }
    return pp?.ok === true && ap?.ok === true;
  });
}

export function liveT4PyF15DefaultOk(c: string): boolean {
  return cached(`py_f15:${c}`, () => {
    if (c === 'cdc_non_closed_ref') {
      const res = checkInlineSpec(
        `canon 1.0\narea f15_py\nstate { s: Int = 1 }\npub type U = | item { v: Int = state.s }`,
        'f15_pnc.canon',
      );
      return res.errors.some(d => d.code === 'E212');
    }
    const defs: Record<string, { decl: string; payload: string; check: string }> = {
      cdc_len_str: { decl: 'v: Int = len("abc")', payload: '{"tag": "item"}', check: 'm.v == 3' },
      cdc_arith: { decl: 'v: Int = (2 + 3) * 4', payload: '{"tag": "item"}', check: 'm.v == 20' },
      cdc_bool_short_circuit: { decl: 'v: Bool = false and (1 div 0 == 0)', payload: '{"tag": "item"}', check: 'm.v is False' },
      cdc_neg_decimal: { decl: 'v: Decimal(10, 2) = -1.50', payload: '{"tag": "item"}', check: 'str(m.v) == "-1.50"' },
      cdc_explicit_null_vs_absent: { decl: 'v: Option<Int> = some(7)', payload: '{"tag": "item", "v": None}', check: 'm.v is None' },
    };
    const d = defs[c];
    if (d === undefined) throw new Error(`Unknown CoreDefaultCase: ${c}`);
    const { area, program } = compileInline(`canon 1.0\narea f15_py\npub type U = | item { ${d.decl} }`, `f15_${c}.canon`);
    const pCode = generatePythonPydanticCode({ area, program });
    const aCode = generatePythonAppCode({ area, program });
    const pr = runPyGeneratedModule(
      { 'f15_py.py': pCode },
      `import json\nfrom pydantic import TypeAdapter\nfrom f15_py import U\nm = TypeAdapter(U).validate_python(${d.payload})\nprint(json.dumps({"ok": ${d.check}}))`,
      { requireModules: ['pydantic'] },
    );
    const ar = runPyGeneratedModule(
      { 'f15_app.py': aCode },
      `import json\nfrom f15_app import decode_u\nr = decode_u(${d.payload})\nprint(json.dumps({"ok": r.ok and (r.value["v"] == ${c === 'cdc_len_str' ? '3' : c === 'cdc_arith' ? '20' : c === 'cdc_bool_short_circuit' ? 'False' : c === 'cdc_neg_decimal' ? '"-1.50"' : 'None'})}))`,
    );
    return (
      pr.compileOk &&
      pr.runStatus === 0 &&
      (pr.parsed as { ok?: boolean } | undefined)?.ok === true &&
      ar.compileOk &&
      ar.runStatus === 0 &&
      (ar.parsed as { ok?: boolean } | undefined)?.ok === true
    );
  });
}

export function liveT4PyF16IntervalOk(c: string): boolean {
  return cached(`py_f16:${c}`, () => {
    const isBytes = c === 'piv_t4_ts_bytes_ordered';
    const isTsIso = c.startsWith('piv_t4_ts_iso_');
    const elem = isTsIso || isBytes ? 'Timestamp' : 'Duration';
    const codec: CodecOptions = isBytes ? { wire: 'bytes' } : { temporal: 'iso_string' };
    const codecSrc = isBytes ? 'wire: "bytes"' : 'temporal: "iso_string"';
    const { area, program } = compileInline(
      `canon 1.0\narea f16_py\npub record W { span: Interval<${elem}> }\n  codec with { ${codecSrc} }`,
      `f16_${c}.canon`,
    );
    const aCode = generatePythonAppCode({ area, program, options: { codec } });
    const pCode = generatePythonPydanticCode({ area, program, options: { codec } });
    const payload =
      c === 'piv_t4_dur_2h_10h_ok'
        ? '{"span": {"start": "PT2H", "end": "PT10H"}}'
        : c === 'piv_t4_dur_10h_2h_reject'
          ? '{"span": {"start": "PT10H", "end": "PT2H"}}'
          : c === 'piv_t4_dur_equal_ok'
            ? '{"span": {"start": "PT2H", "end": "PT2H"}}'
            : c === 'piv_t4_dur_neg_ordered_ok'
              ? '{"span": {"start": "-PT10H", "end": "-PT2H"}}'
              : c === 'piv_t4_dur_neg_reversed_reject'
                ? '{"span": {"start": "-PT2H", "end": "-PT10H"}}'
                : c === 'piv_t4_ts_iso_offset_eq_ok'
                  ? '{"span": {"start": "2025-01-01T00:00:00Z", "end": "2025-01-01T01:00:00+01:00"}}'
                  : c === 'piv_t4_ts_iso_reversed_reject'
                    ? '{"span": {"start": "2025-01-01T02:00:00Z", "end": "2025-01-01T01:00:00Z"}}'
                    : '{"span": {"start": b"2", "end": b"10"}}';
    const expectOk = c.endsWith('_ok') || isBytes;
    const ar = runPyGeneratedModule(
      { 'f16_py.py': aCode },
      `import json\nfrom f16_py import decode_w\nprint(json.dumps({"ok": decode_w(${payload}).ok}))`,
    );
    const pr = runPyGeneratedModule(
      { 'f16_pyd.py': pCode },
      `import json\nfrom pydantic import ValidationError\nfrom f16_pyd import W\ntry:\n    W.model_validate(${payload})\n    print(json.dumps({"ok": True}))\nexcept ValidationError:\n    print(json.dumps({"ok": False}))`,
      { requireModules: ['pydantic'] },
    );
    return (
      ar.compileOk &&
      ar.runStatus === 0 &&
      (ar.parsed as { ok?: boolean } | undefined)?.ok === expectOk &&
      pr.compileOk &&
      pr.runStatus === 0 &&
      (pr.parsed as { ok?: boolean } | undefined)?.ok === expectOk
    );
  });
}
