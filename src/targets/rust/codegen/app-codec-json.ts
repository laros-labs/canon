/**
 * JSON convenience wrappers built strictly on zero-dep `WireValue::parse_json`
 * and `WireValue::to_json_string`.
 */

import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { escapeRustIdent, rsCodecStem, useRuntime, type RsCompileContext } from './context.ts';

/** Emits `from_json_<type>(&str) -> DecodeResult<T>` and `to_json_<type>(&T) -> String`. */
export function emitRustJsonHelpers(
  lines: string[],
  orderedTypes: readonly OrderedTypeEntry[],
  ctx: RsCompileContext,
  visForEntry: (td: OrderedTypeEntry) => string,
  skipTypeKeys?: ReadonlySet<string>,
): void {
  useRuntime(ctx, 'WireValue', 'DecodeResult');
  for (const td of orderedTypes) {
    if (skipTypeKeys?.has(td.key)) continue;
    if (ctx.program.areas.get(td.areaName)?.types.get(td.origName)?.decl.kind === 'ViewDecl') continue;
    const vis = visForEntry(td);
    const rsName = ctx.rsNameByKey.get(td.key) ?? escapeRustIdent(td.tsName);
    const stem = rsCodecStem(ctx, td.areaName, td.origName);
    if (stem.includes('__')) lines.push('#[allow(non_snake_case)]');
    lines.push(`${vis}fn from_json_${stem}(input: &str) -> DecodeResult<${rsName}> {`);
    lines.push(`    let w = WireValue::parse_json(input)?;`);
    lines.push(`    from_wire_${stem}(&w, "$")`);
    lines.push('}');
    if (stem.includes('__')) lines.push('#[allow(non_snake_case)]');
    lines.push(`${vis}fn to_json_${stem}(v: &${rsName}) -> String {`);
    lines.push(`    to_wire_${stem}(v).to_json_string()`);
    lines.push('}', '');
  }
}
