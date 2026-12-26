/**
 * Serde G5 decoder-closure helper emitter.
 *
 * Ensures every deserialized value passes the exact same `wf_*` refinement
 * validators as pure `app` contracts (`from_wire_*`).
 */

import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { rsSnakeName } from './context.ts';
import { typeHasRustWfValidator } from './refinements.ts';

/** Returns the `wf_<type>` call statement if `td` has an emitted refinement validator. */
export function serdeRefinementCheckCall(td: OrderedTypeEntry, valIdent: string, stemOverride?: string): string | undefined {
  if (!typeHasRustWfValidator(td)) return undefined;
  const stem = stemOverride ?? rsSnakeName(td.origName).replace(/^r#/, '');
  return `wf_${stem}(&${valIdent}).map_err(de::Error::custom)?;`;
}
