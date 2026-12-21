import { pascalAreaName } from '../../../core/app-codec.ts';
import { resolveFieldOptionMode, resolveWireFieldName } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrAction, IrQuery } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import type { CompileContext } from './context.ts';
import { sanitizeIdent } from './names.ts';
import { compileDecodeValueExpr, codecForType, wireOptionSuffix, wireTypeTS, type AppCodecMeta } from './app-codec.ts';
import { tsHasOwnProp, tsObjPropKey, tsPropAccess, tsTypePropKey } from './app-rewrite.ts';

export { pascalAreaName };

export interface NamedHelperBlock {
  readonly name: string;
  readonly lines: readonly string[];
}

/** Returns small tree-shakable decoder primitive helper blocks used by generated `app-codec` code. */
export function buildCodecHelperBlocks(): readonly NamedHelperBlock[] {
  return [
    { name: '_jp', lines: ['function _jp(b: string, s: string): string { return b ? `${b}.${s}` : s; }'] },
    { name: '_jpi', lines: ['function _jpi(b: string, i: number): string { return `${b}[${i}]`; }'] },
    {
      name: '_dObj',
      lines: [
        'function _dObj(raw: unknown, path: string, errs: DecodeError[]): Record<string, unknown> | null {',
        "  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) { errs.push({ path, message: 'Expected object' }); return null; }",
        '  return raw as Record<string, unknown>;',
        '}',
      ],
    },
    {
      name: '_dUnit',
      lines: [
        "function _dUnit(raw: unknown, path: string, errs: DecodeError[]): undefined { if (raw !== undefined && raw !== null) errs.push({ path, message: 'Expected unit (null/undefined)' }); return undefined; }",
      ],
    },
    {
      name: '_dBool',
      lines: [
        "function _dBool(raw: unknown, path: string, errs: DecodeError[]): boolean { if (typeof raw !== 'boolean') { errs.push({ path, message: 'Expected boolean' }); return false; } return raw; }",
      ],
    },
    {
      name: '_dStr',
      lines: [
        "function _dStr(raw: unknown, path: string, errs: DecodeError[]): string { if (typeof raw !== 'string') { errs.push({ path, message: 'Expected string' }); return ''; } return raw; }",
      ],
    },
    {
      name: '_dHandle',
      lines: [
        "function _dHandle(raw: unknown, path: string, errs: DecodeError[]): string { if (typeof raw !== 'string' || raw.length === 0) { errs.push({ path, message: 'Expected non-empty entity handle string' }); return ''; } return raw; }",
      ],
    },
    {
      name: '_dBytes',
      lines: [
        "function _dBytes(raw: unknown, path: string, errs: DecodeError[]): Uint8Array { if (raw instanceof Uint8Array) return raw; errs.push({ path, message: 'Expected Uint8Array' }); return new Uint8Array(0); }",
      ],
    },
    {
      name: '_dNumInt',
      lines: [
        "function _dNumInt(raw: unknown, path: string, errs: DecodeError[]): number { if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) { errs.push({ path, message: 'Expected safe integer number' }); return 0; } return raw; }",
      ],
    },
    {
      name: '_dBigInt',
      lines: [
        "function _dBigInt(raw: unknown, path: string, errs: DecodeError[]): bigint { if (typeof raw !== 'bigint') { errs.push({ path, message: 'Expected bigint' }); return 0n; } return raw; }",
      ],
    },
    {
      name: '_toSafeNum',
      lines: [
        'function _toSafeNum(v: bigint): number { if (v < -9007199254740991n || v > 9007199254740991n) throw new RangeError(`Canon integer ${v} exceeds JS safe integer range`); return Number(v); }',
      ],
    },
    {
      name: '_fromSafeNum',
      lines: [
        'function _fromSafeNum(v: number): bigint { if (!Number.isSafeInteger(v)) throw new RangeError(`Expected safe integer number, got ${v}`); return BigInt(v); }',
      ],
    },
    {
      name: '_dTsStr',
      lines: [
        "function _dTsStr(raw: unknown, path: string, errs: DecodeError[]): string { if (typeof raw !== 'string' || !/^-?\\d+$/.test(raw)) { errs.push({ path, message: 'Expected integer timestamp string' }); return '0'; } return raw; }",
      ],
    },
    {
      name: '_dTsBytes',
      lines: [
        'function _dTsBytes(raw: unknown, path: string, errs: DecodeError[]): Uint8Array {',
        "  if (!(raw instanceof Uint8Array)) { errs.push({ path, message: 'Expected Uint8Array timestamp' }); return new Uint8Array(0); }",
        "  let okBytes = raw.length > 0; const start = raw[0] === 45 ? 1 : 0; if (start >= raw.length) okBytes = false; for (let i = start; okBytes && i < raw.length; i++) { const b = raw[i]!; if (b < 48 || b > 57) okBytes = false; } if (!okBytes) errs.push({ path, message: 'Expected integer timestamp bytes' });",
        '  return raw;',
        '}',
      ],
    },
    {
      name: '_dRefNumInt',
      lines: [
        'function _dRefNumInt(raw: unknown, path: string, errs: DecodeError[], minV: bigint, maxV: bigint): number {',
        '  const before = errs.length;',
        '  const v = _dNumInt(raw, path, errs);',
        '  if (errs.length === before) { const bv = BigInt(v); if (bv < minV || bv > maxV) errs.push({ path, message: `Integer ${bv} out of bounds [${minV}, ${maxV}]` }); }',
        '  return v;',
        '}',
      ],
    },
    {
      name: '_dRefBigInt',
      lines: [
        'function _dRefBigInt(raw: unknown, path: string, errs: DecodeError[], minV: bigint, maxV: bigint): bigint {',
        '  const before = errs.length;',
        '  const v = _dBigInt(raw, path, errs);',
        '  if (errs.length === before && (v < minV || v > maxV)) errs.push({ path, message: `Integer ${v} out of bounds [${minV}, ${maxV}]` });',
        '  return v;',
        '}',
      ],
    },
    {
      name: '_dRefStr',
      lines: [
        'function _dRefStr(raw: unknown, path: string, errs: DecodeError[], minL: number, maxL: number, rx: RegExp | null, fmt?: string): string {',
        '  const s = _dStr(raw, path, errs);',
        '  if (typeof raw !== "string") return s;',
        '  const len = [...s].length;',
        '  if (len < minL || len > maxL) errs.push({ path, message: `String length ${len} out of bounds [${minL}, ${maxL}]` });',
        '  if (rx !== null && !rx.test(s)) errs.push({ path, message: "String failed alphabet constraint" });',
        '  if (fmt !== undefined && !checkStringFormat(s, fmt)) errs.push({ path, message: `String failed format constraint "${fmt}"` });',
        '  return s;',
        '}',
      ],
    },
    {
      name: '_dEnum',
      lines: [
        'function _dEnum(raw: unknown, path: string, errs: DecodeError[], mapTo: Readonly<Record<string, unknown>>, mems: readonly string[], label: string): string {',
        "  if (typeof raw !== 'string' || !Object.prototype.hasOwnProperty.call(mapTo, raw)) { errs.push({ path, message: `Expected ${label} (${mems.join(' | ')})` }); return mems[0] ?? ''; }",
        '  return raw;',
        '}',
      ],
    },
    {
      name: '_dOpt',
      lines: [
        'function _dOpt<T>(raw: unknown, path: string, errs: DecodeError[], mode: string, dec: (v: unknown, p: string) => T): T | null | undefined {',
        "  if (raw === undefined) { if (mode === 'null') errs.push({ path, message: 'Expected value or null (got undefined)' }); return mode === 'null' ? null : undefined; }",
        "  if (raw === null) { if (mode === 'undefined' || mode === 'omit') errs.push({ path, message: 'Expected value or undefined (got null)' }); return mode === 'undefined' || mode === 'omit' ? undefined : null; }",
        '  return dec(raw, path);',
        '}',
      ],
    },
    {
      name: '_dBoxOpt',
      lines: [
        "function _dBoxOpt<T>(raw: unknown, path: string, errs: DecodeError[], dec: (v: unknown, p: string) => T): { readonly tag: 'none' } | { readonly tag: 'some'; readonly value: T } {",
        '  const obj = _dObj(raw, path, errs);',
        "  if (obj === null) return { tag: 'none' };",
        "  if (!Object.prototype.hasOwnProperty.call(obj, 'tag') || (obj['tag'] !== 'none' && obj['tag'] !== 'some')) { errs.push({ path: _jp(path, 'tag'), message: \"Expected option tag 'none' or 'some'\" }); return { tag: 'none' }; }",
        "  if (obj['tag'] === 'none') return { tag: 'none' };",
        "  if (!Object.prototype.hasOwnProperty.call(obj, 'value')) { errs.push({ path: _jp(path, 'value'), message: 'Expected boxed option value' }); return { tag: 'none' }; }",
        "  return { tag: 'some', value: dec(obj['value'], _jp(path, 'value')) };",
        '}',
      ],
    },
    {
      name: '_dRes',
      lines: [
        'function _dRes<T, E>(raw: unknown, path: string, errs: DecodeError[], decOk: (v: unknown, p: string) => T, decErr: (v: unknown, p: string) => E): CanonResult<T, E> {',
        '  const obj = _dObj(raw, path, errs);',
        "  if (obj === null || typeof obj['ok'] !== 'boolean') { if (obj !== null) errs.push({ path: _jp(path, 'ok'), message: 'Expected boolean ok flag' }); return { ok: false, value: undefined as E }; }",
        "  return obj['ok'] ? { ok: true, value: decOk(obj['value'], _jp(path, 'value')) } : { ok: false, value: decErr(obj['value'], _jp(path, 'value')) };",
        '}',
      ],
    },
    {
      name: '_dArr',
      lines: [
        'function _dArr<T>(raw: unknown, path: string, errs: DecodeError[], minL: number, maxL: number, dec: (v: unknown, p: string) => T): readonly T[] {',
        "  if (!Array.isArray(raw)) { errs.push({ path, message: 'Expected array' }); return []; }",
        '  if (raw.length < minL || raw.length > maxL) errs.push({ path, message: `Array length ${raw.length} out of bounds [${minL}, ${maxL}]` });',
        '  return raw.map((el, i) => dec(el, _jpi(path, i)));',
        '}',
      ],
    },
    {
      name: '_dTupleArr',
      lines: [
        'function _dTupleArr(raw: unknown, path: string, errs: DecodeError[], len: number): readonly unknown[] {',
        '  if (!Array.isArray(raw) || raw.length !== len) { errs.push({ path, message: `Expected tuple array of length ${len}` }); return []; }',
        '  return raw;',
        '}',
      ],
    },
    {
      name: '_dTup',
      lines: [
        'function _dTup(raw: unknown, path: string, errs: DecodeError[], decs: readonly ((v: unknown, p: string) => unknown)[]): readonly unknown[] {',
        '  const arr = _dTupleArr(raw, path, errs, decs.length);',
        '  return arr.length === decs.length ? decs.map((fn, i) => fn(arr[i], path)) : [];',
        '}',
      ],
    },
    {
      name: '_dMap',
      lines: [
        'function _dMap<K, V>(raw: unknown, path: string, errs: DecodeError[], decK: (v: unknown, p: string) => K, decV: (v: unknown, p: string) => V): readonly (readonly [K, V])[] {',
        "  if (!Array.isArray(raw)) { errs.push({ path, message: 'Expected array of [key, value] pairs' }); return []; }",
        '  return raw.map((pair, i) => {',
        '    const ep = _jpi(path, i);',
        "    if (!Array.isArray(pair) || pair.length !== 2) { errs.push({ path: ep, message: 'Expected [key, value] pair' }); return [undefined as K, undefined as V] as const; }",
        '    return [decK(pair[0], _jpi(ep, 0)), decV(pair[1], _jpi(ep, 1))] as const;',
        '  });',
        '}',
      ],
    },
    {
      name: '_runDecoder',
      lines: [
        'function _runDecoder<T>(dec: (raw: unknown, path: string, errs: DecodeError[]) => T, raw: unknown): DecodeResult<T> {',
        '  const errors: DecodeError[] = [];',
        "  const value = dec(raw, '', errors);",
        '  return errors.length === 0 ? { ok: true, value } : { ok: false, errors };',
        '}',
      ],
    },
    {
      name: '_runAsserter',
      lines: [
        'function _runAsserter<T>(label: string, decodeFn: (raw: unknown) => DecodeResult<T>, raw: unknown): T {',
        '  const r = decodeFn(raw);',
        "  if (!r.ok) throw new Error(`Invalid ${label}: ${r.errors.map((e) => (e.path ? e.path + ': ' : '') + e.message).join('; ')}`);",
        '  return r.value;',
        '}',
      ],
    },
  ];
}

function formatContractArgFields(params: IrAction['params'], wireCtx: CompileContext, meta: AppCodecMeta): string {
  return params
    .map(p => {
      const wk = resolveWireFieldName(p.name, meta.areaCodec);
      const po = codecForType(p.type, meta);
      const uf = unwrapType(p.type);
      if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
        const fMode = resolveFieldOptionMode(p.name, wk, meta.areaCodec);
        const optMark = fMode === 'undefined' || fMode === 'omit' || fMode === 'nullish' ? '?' : '';
        return `readonly ${tsTypePropKey(wk)}${optMark}: ${wireTypeTS(uf.elem, wireCtx, po)}${wireOptionSuffix(fMode)}`;
      }
      return `readonly ${tsTypePropKey(wk)}: ${wireTypeTS(p.type, wireCtx, po)}`;
    })
    .join('; ');
}

/** Emits wire-level `ActionInput`, `ActionOutcome`, `QueryInput`, `QueryOutcome`, decoders, `Handlers`, and dispatcher. */
export function emitAppContracts(
  lines: string[],
  areaName: string,
  actions: readonly IrAction[],
  queries: readonly IrQuery[],
  wireCtx: CompileContext,
  meta: AppCodecMeta,
  omitEmptyStubs = false,
): void {
  const areaPascal = pascalAreaName(areaName);

  if (actions.length === 0) {
    if (!omitEmptyStubs) {
      lines.push('export type ActionInput = never;');
      lines.push('export type ActionOutcome = never;');
      lines.push(
        'export function decodeActionInput(raw: unknown): DecodeResult<ActionInput> { void raw; return { ok: false, errors: [{ path: "", message: "Area declares no actions" }] }; }',
      );
      lines.push(`export interface ${areaPascal}Handlers {}`);
      lines.push(
        `export async function dispatch${areaPascal}Action(_handlers: ${areaPascal}Handlers, input: ActionInput): Promise<ActionOutcome> { void input; throw new Error('Area declares no actions'); }`,
      );
    }
  } else {
    lines.push('export type ActionInput =');
    for (const act of actions) {
      const af = formatContractArgFields(act.params, wireCtx, meta);
      lines.push(`  | { readonly action: ${JSON.stringify(act.name)}; readonly args: { ${af} } }`);
    }
    lines[lines.length - 1] += ';';
    lines.push('');
    lines.push('export type ActionOutcome =');
    for (const act of actions) {
      const retW = wireTypeTS(act.returnType, wireCtx, codecForType(act.returnType, meta));
      const resW =
        act.errorType.kind !== 'never'
          ? `CanonResult<${retW}, ${wireTypeTS(act.errorType, wireCtx, codecForType(act.errorType, meta))}>`
          : retW;
      lines.push(`  | { readonly action: ${JSON.stringify(act.name)}; readonly result: ${resW} }`);
    }
    lines[lines.length - 1] += ';';
    lines.push('');
    emitEnvelopeDecoder(
      lines,
      'ActionInput',
      'action',
      actions.map(a => ({ name: a.name, params: a.params })),
      wireCtx,
      meta,
    );
    emitHandlersAndDispatcher(lines, areaPascal, actions, wireCtx, meta);
  }
  lines.push('');

  if (queries.length === 0) {
    if (!omitEmptyStubs) {
      lines.push('export type QueryInput = never;');
      lines.push('export type QueryOutcome = never;');
      lines.push(
        'export function decodeQueryInput(raw: unknown): DecodeResult<QueryInput> { void raw; return { ok: false, errors: [{ path: "", message: "Area declares no queries" }] }; }',
      );
    }
  } else {
    lines.push('export type QueryInput =');
    for (const q of queries) {
      const qf = formatContractArgFields(q.params, wireCtx, meta);
      lines.push(`  | { readonly query: ${JSON.stringify(q.name)}; readonly args: { ${qf} } }`);
    }
    lines[lines.length - 1] += ';';
    lines.push('');
    lines.push('export type QueryOutcome =');
    for (const q of queries) {
      const retW = wireTypeTS(q.returnType, wireCtx, codecForType(q.returnType, meta));
      const resW =
        q.errorType.kind !== 'never' ? `CanonResult<${retW}, ${wireTypeTS(q.errorType, wireCtx, codecForType(q.errorType, meta))}>` : retW;
      lines.push(`  | { readonly query: ${JSON.stringify(q.name)}; readonly result: ${resW} }`);
    }
    lines[lines.length - 1] += ';';
    lines.push('');
    emitEnvelopeDecoder(
      lines,
      'QueryInput',
      'query',
      queries.map(q => ({ name: q.name, params: q.params })),
      wireCtx,
      meta,
    );
  }
  lines.push('');
}

function emitEnvelopeDecoder(
  lines: string[],
  inputType: 'ActionInput' | 'QueryInput',
  tagKey: 'action' | 'query',
  entries: readonly { readonly name: string; readonly params: IrAction['params'] }[],
  wireCtx: CompileContext,
  meta: AppCodecMeta,
): void {
  const fnName = inputType === 'ActionInput' ? 'decodeActionInput' : 'decodeQueryInput';
  lines.push(`export function ${fnName}(raw: unknown): DecodeResult<${inputType}> {`);
  lines.push('  const errs: DecodeError[] = [];');
  lines.push("  const obj = _dObj(raw, '', errs);");
  lines.push('  if (obj === null) return { ok: false, errors: errs };');
  lines.push(
    `  if (!${tsHasOwnProp('obj', tagKey)} || typeof obj[${JSON.stringify(tagKey)}] !== 'string') return { ok: false, errors: [{ path: ${JSON.stringify(tagKey)}, message: ${JSON.stringify(`Expected ${tagKey} string`)} }] };`,
  );
  lines.push(`  const argsObj = !${tsHasOwnProp('obj', 'args')} ? {} : _dObj(obj['args'], 'args', errs);`);
  lines.push('  if (argsObj === null) return { ok: false, errors: errs };');
  lines.push(`  switch (obj[${JSON.stringify(tagKey)}]) {`);
  for (const item of entries) {
    lines.push(`    case ${JSON.stringify(item.name)}: {`);
    const props = item.params.map(p => {
      const wk = resolveWireFieldName(p.name, meta.areaCodec);
      const po = codecForType(p.type, meta);
      const uf = unwrapType(p.type);
      const readArg = `${tsHasOwnProp('argsObj', wk)} ? ${tsPropAccess('argsObj', wk)} : undefined`;
      if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
        const fMode = resolveFieldOptionMode(p.name, wk, meta.areaCodec);
        const decExpr = compileDecodeValueExpr(readArg, p.type, JSON.stringify(`args.${wk}`), 'errs', wireCtx, meta, {
          ...po,
          option: fMode,
        });
        return fMode === 'omit'
          ? `...((_ov) => (_ov === undefined || _ov === null ? {} : { ${tsObjPropKey(wk)}: _ov }))(${decExpr})`
          : `${tsObjPropKey(wk)}: ${decExpr}`;
      }
      return `${tsObjPropKey(wk)}: ${compileDecodeValueExpr(readArg, p.type, JSON.stringify(`args.${wk}`), 'errs', wireCtx, meta, po)}`;
    });
    lines.push(`      const value: ${inputType} = { ${tagKey}: ${JSON.stringify(item.name)}, args: { ${props.join(', ')} } };`);
    lines.push('      return errs.length === 0 ? { ok: true, value } : { ok: false, errors: errs };');
    lines.push('    }');
  }
  lines.push(
    `    default: return { ok: false, errors: [{ path: ${JSON.stringify(tagKey)}, message: \`Unknown ${tagKey}: \${obj[${JSON.stringify(tagKey)}]}\` }] };`,
  );
  lines.push('  }');
  lines.push('}');
}

function emitHandlersAndDispatcher(
  lines: string[],
  areaPascal: string,
  actions: readonly IrAction[],
  wireCtx: CompileContext,
  meta: AppCodecMeta,
): void {
  lines.push(`export interface ${areaPascal}Handlers {`);
  for (const act of actions) {
    const af = formatContractArgFields(act.params, wireCtx, meta);
    const retForHandler =
      act.errorType.kind !== 'never'
        ? `CanonResult<${wireTypeTS(act.returnType, wireCtx, codecForType(act.returnType, meta))}, ${wireTypeTS(act.errorType, wireCtx, codecForType(act.errorType, meta))}>`
        : wireTypeTS(act.returnType, wireCtx, codecForType(act.returnType, meta), true);
    lines.push(`  ${sanitizeIdent(act.name)}(args: { ${af} }): ${retForHandler} | Promise<${retForHandler}>;`);
  }
  lines.push('}');
  lines.push(
    `export async function dispatch${areaPascal}Action(handlers: ${areaPascal}Handlers, input: ActionInput): Promise<ActionOutcome> {`,
  );
  lines.push('  switch (input.action) {');
  for (const act of actions) {
    const fn = sanitizeIdent(act.name);
    if (act.errorType.kind === 'never' && unwrapType(act.returnType).kind === 'unit') {
      lines.push(
        `    case ${JSON.stringify(act.name)}: { await handlers.${fn}(input.args); return { action: ${JSON.stringify(act.name)}, result: undefined }; }`,
      );
    } else {
      lines.push(
        `    case ${JSON.stringify(act.name)}: return { action: ${JSON.stringify(act.name)}, result: await handlers.${fn}(input.args) };`,
      );
    }
  }
  lines.push('  }');
  lines.push('}');
}
