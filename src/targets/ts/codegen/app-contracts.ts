import { pascalAreaName } from '../../../core/app-codec.ts';
import { resolveFieldOptionMode, resolveWireFieldName } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrAction, IrQuery } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import type { CompileContext } from './context.ts';
import { sanitizeIdent } from './names.ts';
import { compileDecodeValueExpr, codecForType, wireOptionSuffix, wireTypeTS, type AppCodecMeta } from './app-codec.ts';
import { tsHasOwnProp, tsObjPropKey, tsPropAccess, tsTypePropKey } from './app-rewrite.ts';

import { buildCodecHelperBlocks } from './app-contracts-helpers.ts';

export { buildCodecHelperBlocks, pascalAreaName };

export interface NamedHelperBlock {
  readonly name: string;
  readonly lines: readonly string[];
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
    const props: string[] = [];
    const omitStmts: string[] = [];
    for (const p of item.params) {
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
        if (fMode === 'omit') {
          omitStmts.push(`{ const _ov = ${decExpr}; if (_ov !== undefined && _ov !== null) _args[${JSON.stringify(wk)}] = _ov; }`);
          continue;
        }
        props.push(`${tsObjPropKey(wk)}: ${decExpr}`);
        continue;
      }
      props.push(
        `${tsObjPropKey(wk)}: ${compileDecodeValueExpr(readArg, p.type, JSON.stringify(`args.${wk}`), 'errs', wireCtx, meta, po)}`,
      );
    }
    if (omitStmts.length > 0) {
      lines.push(`      const _args: Record<string, unknown> = { ${props.join(', ')} };`);
      for (const s of omitStmts) lines.push(`      ${s}`);
      lines.push(`      const value = { ${tagKey}: ${JSON.stringify(item.name)}, args: _args } as unknown as ${inputType};`);
    } else {
      lines.push(`      const value: ${inputType} = { ${tagKey}: ${JSON.stringify(item.name)}, args: { ${props.join(', ')} } };`);
    }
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
