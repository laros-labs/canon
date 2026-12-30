/**
 * Emits action/query contract enums (`ActionInput`, `ActionOutcome`, `QueryInput`,
 * `QueryOutcome`, `StepOutcome`) and their `WireValue` decoders.
 */

import { resolveFieldOptionMode, resolveWireFieldName } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrAction, IrQuery } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { emitDecodeExpr } from './app-codec-expr.ts';
import { rsPascalName, rsSnakeName, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { rsType } from './types-state.ts';

function outTypeForCallable(retType: SemType, errorType: SemType, ctx: RsCompileContext): string {
  const retRs = rsType(retType, ctx);
  return unwrapType(errorType).kind !== 'never' ? `Result<${retRs}, ${rsType(errorType, ctx)}>` : retRs;
}

function emitVariantDecodeArm(
  lines: string[],
  inputEnum: string,
  name: string,
  params: IrAction['params'],
  tagKeys: readonly [string, string],
  ctx: RsCompileContext,
): void {
  const v = rsPascalName(name);
  const allowedParamKeys = params.flatMap(p => {
    const wk = resolveWireFieldName(p.name, ctx.codec);
    return wk === p.name ? [rsStrLit(p.name)] : [rsStrLit(wk), rsStrLit(p.name)];
  });
  const flatAllowed = [...new Set([rsStrLit(tagKeys[0]), rsStrLit(tagKeys[1]), '"args"', '"input"', ...allowedParamKeys])];
  const envParamMatches = [
    ...(params.some(p => p.name === 'args' || resolveWireFieldName(p.name, ctx.codec) === 'args') ? ['"args"'] : []),
    ...(params.some(p => p.name === 'input' || resolveWireFieldName(p.name, ctx.codec) === 'input') ? ['"input"'] : []),
  ];
  lines.push(`        ${rsStrLit(name)} => {`);
  lines.push(
    `            if let Some((_nk, _nv)) = _nested_raw { if !matches!(_nv, WireValue::Object(_))${envParamMatches.length > 0 ? ` && !matches!(_nk.as_str(), ${envParamMatches.join(' | ')})` : ''} { return Err(DecodeError::new(&format!("$.{}", _nk), "expected_object", format!("expected object for \\"{}\\"", _nk))); } }`,
  );
  lines.push('            for (_k, _) in _params.iter() {');
  lines.push(
    `                let _allowed = if _has_nested { ${allowedParamKeys.length > 0 ? `matches!(_k.as_str(), ${allowedParamKeys.join(' | ')})` : 'false'} } else { matches!(_k.as_str(), ${flatAllowed.join(' | ')}) };`,
  );
  lines.push(
    `                if !_allowed { return Err(DecodeError::new(&format!("{}.{}", _prefix, _k), "extra_key", format!("unexpected field \\"{}\\"", _k))); }`,
  );
  lines.push('            }');
  if (params.length === 0) {
    lines.push(`            Ok(${inputEnum}::${v})`);
    lines.push('        }');
    return;
  }
  for (const p of params) {
    const pRs = rsSnakeName(p.name);
    const wk = resolveWireFieldName(p.name, ctx.codec);
    const uf = unwrapType(p.type);
    const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
    const pExpr = `&format!("{}.{}", _prefix, ${rsStrLit(wk)})`;
    lines.push(
      `            let _raw_${pRs} = _params.iter().find(|(k, _)| k == ${rsStrLit(wk)} || k == ${rsStrLit(p.name)}).map(|(_, v)| v);`,
    );
    if (isOpt) {
      const optMode = resolveFieldOptionMode(p.name, wk, ctx.codec);
      const innerDec = emitDecodeExpr(uf.elem, '_v', pExpr, ctx, ctx.codec);
      if (optMode === 'omit' || optMode === 'undefined') {
        lines.push(
          `            let ${pRs} = match _raw_${pRs} { None => None, Some(WireValue::Null) => return Err(DecodeError::new(${pExpr}, "explicit_null", ${rsStrLit(`explicit null not allowed for "${p.name}"`)})), Some(_v) => Some(${innerDec}), };`,
        );
      } else if (optMode === 'nullish') {
        lines.push(
          `            let ${pRs} = match _raw_${pRs} { None | Some(WireValue::Null) => None, Some(_v) => Some(${innerDec}), };`,
        );
      } else {
        lines.push(
          `            let ${pRs} = match _raw_${pRs} { None => return Err(DecodeError::new(${pExpr}, "missing_field", ${rsStrLit(`missing param "${p.name}"`)})), Some(WireValue::Null) => None, Some(_v) => Some(${innerDec}), };`,
        );
      }
    } else {
      const dec = emitDecodeExpr(p.type, '_v', pExpr, ctx, ctx.codec);
      lines.push(
        `            let _v = _raw_${pRs}.ok_or_else(|| DecodeError::new(${pExpr}, "missing_field", ${rsStrLit(`missing param "${p.name}"`)}))?;`,
      );
      lines.push(`            let ${pRs} = ${dec};`);
    }
  }
  lines.push(`            Ok(${inputEnum}::${v} { ${params.map(p => rsSnakeName(p.name)).join(', ')} })`);
  lines.push('        }');
}

function emitInputDecoder(
  lines: string[],
  fnName: string,
  inputEnum: string,
  tagKeys: readonly [string, string],
  items: readonly { readonly name: string; readonly params: IrAction['params'] }[],
  unknownCode: string,
  ctx: RsCompileContext,
): void {
  lines.push(`pub fn ${fnName}(_w: &WireValue) -> DecodeResult<${inputEnum}> {`);
  if (items.length === 0) {
    lines.push(`    Err(DecodeError::new("$", ${rsStrLit(unknownCode)}, ${rsStrLit(`no ${tagKeys[0]} declared`)}))`);
    lines.push('}', '');
    return;
  }
  lines.push('    let _entries = match _w {');
  lines.push('        WireValue::Object(e) => e,');
  lines.push(`        _ => return Err(DecodeError::new("$", "expected_object", ${rsStrLit(`expected ${tagKeys[0]} object`)})),`);
  lines.push('    };');
  lines.push(
    `    let _tag_a = _entries.iter().find(|(k, _)| k == ${rsStrLit(tagKeys[0])}).and_then(|(_, v)| match v { WireValue::Str(s) => Some(s.as_str()), _ => None });`,
  );
  lines.push(
    `    let _tag_b = _entries.iter().find(|(k, _)| k == ${rsStrLit(tagKeys[1])}).and_then(|(_, v)| match v { WireValue::Str(s) => Some(s.as_str()), _ => None });`,
  );
  lines.push(
    '    if let (Some(_a), Some(_b)) = (_tag_a, _tag_b) { if _a != _b { return Err(DecodeError::new("$", "conflicting_tag", format!("conflicting tags \\"{_a}\\" and \\"{_b}\\""))); } }',
  );
  lines.push(
    `    let _tag = _tag_a.or(_tag_b).ok_or_else(|| DecodeError::new("$", "missing_field", ${rsStrLit(`missing "${tagKeys[0]}" or "${tagKeys[1]}" tag`)}))?;`,
  );
  lines.push(
    '    let _has_args_key = _entries.iter().any(|(k, _)| k == "args");',
  );
  lines.push(
    '    let _has_input_key = _entries.iter().any(|(k, _)| k == "input");',
  );
  lines.push(
    '    if _has_args_key && _has_input_key { return Err(DecodeError::new("$", "conflicting_args", "cannot specify both \\"args\\" and \\"input\\"")); }',
  );
  lines.push(
    '    let _nested_raw = _entries.iter().find(|(k, _)| k == "args" || k == "input");',
  );
  lines.push(
    '    let _nested = _nested_raw.and_then(|(k, v)| match v { WireValue::Object(e) => Some((k.as_str(), e.as_slice())), _ => None });',
  );
  lines.push('    let _has_nested = _nested.is_some();');
  lines.push('    if _has_nested {');
  lines.push('        for (_tk, _) in _entries.iter() {');
  lines.push(
    `            if !matches!(_tk.as_str(), ${rsStrLit(tagKeys[0])} | ${rsStrLit(tagKeys[1])} | "args" | "input") { return Err(DecodeError::new(&format!("$.{}", _tk), "extra_key", format!("unexpected field \\"{}\\"", _tk))); }`,
  );
  lines.push('        }');
  lines.push('    }');
  lines.push('    let (_prefix, _params) = match _nested { Some(("input", e)) => ("$.input", e), Some((_, e)) => ("$.args", e), None => ("$", _entries.as_slice()) };');
  lines.push('    match _tag {');
  for (const item of items) {
    emitVariantDecodeArm(lines, inputEnum, item.name, item.params, tagKeys, ctx);
  }
  lines.push(`        _ => Err(DecodeError::new("$", ${rsStrLit(unknownCode)}, format!(${rsStrLit(`unknown ${tagKeys[0]} "{}"`)}, _tag))),`);
  lines.push('    }');
  lines.push('}', '');
}

/** Emits the standard contract enums and WireValue decoders for an area (omitting empty ones). */
export function emitRustAppContracts(
  lines: string[],
  actions: readonly IrAction[],
  queries: readonly IrQuery[],
  ctx: RsCompileContext,
): void {
  if (actions.length === 0 && queries.length === 0) return;
  useRuntime(ctx, 'DecodeError', 'DecodeResult', 'WireValue');

  if (actions.length > 0) {
    lines.push('#[derive(Debug, Clone, PartialEq)]');
    lines.push('pub enum StepOutcome<S, O> {');
    lines.push('    Ok { state: S, outcome: O },');
    lines.push('    Disabled,');
    lines.push('}');
    lines.push('impl<S: fmt::Debug, O: fmt::Debug> fmt::Display for StepOutcome<S, O> {');
    lines.push('    fn fmt(&self, f: &mut fmt::Formatter<\'_>) -> fmt::Result {');
    lines.push('        match self {');
    lines.push('            Self::Ok { outcome, .. } => write!(f, "ok({outcome:?})"),');
    lines.push('            Self::Disabled => f.write_str("disabled"),');
    lines.push('        }');
    lines.push('    }');
    lines.push('}');
    lines.push('impl<S: fmt::Debug, O: fmt::Debug> std::error::Error for StepOutcome<S, O> {}', '');

    lines.push('#[derive(Debug, Clone, PartialEq)]');
    lines.push('pub enum ActionInput {');
    for (const act of actions) {
      const v = rsPascalName(act.name);
      if (act.params.length === 0) {
        lines.push(`    ${v},`);
      } else {
        lines.push(`    ${v} { ${act.params.map(p => `${rsSnakeName(p.name)}: ${rsType(p.type, ctx)}`).join(', ')} },`);
      }
    }
    lines.push('}', '');

    lines.push('#[derive(Debug, Clone, PartialEq)]');
    lines.push('pub enum ActionOutcome {');
    for (const act of actions) {
      lines.push(`    ${rsPascalName(act.name)}(${outTypeForCallable(act.returnType, act.errorType, ctx)}),`);
    }
    lines.push('}', '');

    emitInputDecoder(lines, 'decode_action_input', 'ActionInput', ['action', 'kind'], actions, 'unsupported_action', ctx);
  }

  if (queries.length > 0) {
    lines.push('#[derive(Debug, Clone, PartialEq)]');
    lines.push('pub enum QueryInput {');
    for (const q of queries) {
      const v = rsPascalName(q.name);
      if (q.params.length === 0) {
        lines.push(`    ${v},`);
      } else {
        lines.push(`    ${v} { ${q.params.map(p => `${rsSnakeName(p.name)}: ${rsType(p.type, ctx)}`).join(', ')} },`);
      }
    }
    lines.push('}', '');

    lines.push('#[derive(Debug, Clone, PartialEq)]');
    lines.push('pub enum QueryOutcome {');
    for (const q of queries) {
      lines.push(`    ${rsPascalName(q.name)}(${outTypeForCallable(q.returnType, q.errorType, ctx)}),`);
    }
    lines.push('}', '');

    emitInputDecoder(lines, 'decode_query_input', 'QueryInput', ['query', 'kind'], queries, 'unsupported_query', ctx);
  }
}
