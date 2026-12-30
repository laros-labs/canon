/**
 * Serde codec emitters for enums, `: Int` enums, records (`..rest` catchall,
 * F14 duplicate keys, F15 absent vs explicit null + closed defaults), and aliases.
 *
 * Uses `WireValue` visitor bridge + `from_wire_*` / `to_wire_*` + G5 `wf_*` checks
 * so `serde_json` and pure `std`-only `app` share identical validation semantics.
 */

import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType } from '../../../core/types.ts';
import { escapeRustIdent } from './context.ts';
import { resolveRsTypeKeyStem } from './dep-links.ts';
import { serdeRefinementCheckCall } from './serde-refinements.ts';
import { emitSerdeUnionCodec } from './serde-union.ts';

/** Emits `serde::Serialize`/`serde::Deserialize` helpers & `Serde<Type>` wrappers for all types. */
export function emitSerdeTypeCodecs(
  lines: string[],
  orderedTypes: readonly OrderedTypeEntry[],
  rsNameByKey: ReadonlyMap<string, string>,
  visForEntry: (td: OrderedTypeEntry) => string,
  codecStemByKey?: ReadonlyMap<string, string>,
  skipTypeKeys?: ReadonlySet<string>,
  viewTypeKeys?: ReadonlySet<string>,
): void {
  for (const td of orderedTypes) {
    if (skipTypeKeys?.has(td.key) || viewTypeKeys?.has(td.key)) continue;
    const vis = visForEntry(td);
    const rsName = rsNameByKey.get(td.key) ?? escapeRustIdent(td.tsName);
    const stem = resolveRsTypeKeyStem(codecStemByKey, td.areaName, td.origName);
    const u = unwrapType(td.semType);
    if (u.kind === 'union') {
      emitSerdeUnionCodec(lines, td, rsName, vis, stem);
      continue;
    }

    const wrapper = `Serde${rsName.replace(/^r#/, '')}`;
    const refWrapper = `${wrapper}Ref`;
    const wfCheck = serdeRefinementCheckCall(td, '_val', stem);
    const ns = stem.includes('__') ? ['#[allow(non_snake_case)]'] : [];
    const nc = wrapper.includes('_') ? ['#[allow(non_camel_case_types)]'] : [];

    lines.push(...ns, `${vis}fn serialize_${stem}<S: Serializer>(v: &${rsName}, s: S) -> Result<S::Ok, S::Error> {`);
    lines.push(`    let w = to_wire_${stem}(v);`);
    lines.push('    _serialize_wire(&w, s)');
    lines.push('}');
    lines.push(...ns, `${vis}fn deserialize_${stem}<'de, D: Deserializer<'de>>(d: D) -> Result<${rsName}, D::Error> {`);
    lines.push('    let w = deserialize_wire_value(d)?;');
    lines.push(`    let _val = from_wire_${stem}(&w, "$").map_err(de::Error::custom)?;`);
    if (wfCheck) lines.push(`    ${wfCheck}`);
    lines.push('    Ok(_val)');
    lines.push('}');
    lines.push(...nc, '#[derive(Debug, Clone, PartialEq)]');
    lines.push(`${vis}struct ${wrapper}(pub ${rsName});`);
    lines.push(`impl Serialize for ${wrapper} {`);
    lines.push(`    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> { serialize_${stem}(&self.0, s) }`);
    lines.push('}');
    lines.push(`impl<'de> Deserialize<'de> for ${wrapper} {`);
    lines.push(`    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> { deserialize_${stem}(d).map(Self) }`);
    lines.push('}');
    lines.push(...nc, `struct ${refWrapper}<'a>(&'a ${rsName});`);
    lines.push(`impl Serialize for ${refWrapper}<'_> {`);
    lines.push(`    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> { serialize_${stem}(self.0, s) }`);
    lines.push('}');
    lines.push(...ns, `${vis}fn to_serde_json_${stem}(v: &${rsName}) -> Result<String, serde_json::Error> {`);
    lines.push(`    serde_json::to_string(&${refWrapper}(v))`);
    lines.push('}');
    lines.push(...ns, `${vis}fn from_serde_json_${stem}(input: &str) -> Result<${rsName}, serde_json::Error> {`);
    lines.push(`    serde_json::from_str::<${wrapper}>(input).map(|w| w.0)`);
    lines.push('}', '');
  }
}
