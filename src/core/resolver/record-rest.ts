/**
 * Pure Core validation helper for mixed fixed-keys + typed `..rest: Map<K, V>` record fields (T7).
 */

import type { FieldDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import { formatSemType, unwrapType, type SemType } from '../types.ts';

/** Validates and attaches `restField` onto a resolved `record` `SemType` (and its `fields` map). */
export function resolveRecordRestField(
  area: AreaEnv,
  program: ProgramEnv,
  recordName: string,
  recordSemType: Extract<SemType, { kind: 'record' }>,
  fields: Map<string, SemType>,
  rf: FieldDecl,
  diags: Diagnostic[],
): void {
  if (fields.has(rf.name.name)) {
    addDiag(
      diags,
      'E204',
      fileForSpan(area, rf.name.span),
      rf.name.span,
      `Rest field "${rf.name.name}" collides with fixed field in record "${recordName}".`,
      { area: area.areaName },
    );
    return;
  }
  const rfType = resolveTypeExpr(area, program, rf.type, diags);
  const rfUnwrapped = unwrapType(rfType);
  if (rfUnwrapped.kind !== 'map') {
    addDiag(
      diags,
      'E205',
      fileForSpan(area, rf.type.span),
      rf.type.span,
      `Record rest field "..${rf.name.name}" must be Map<K, V>, got ${formatSemType(rfType)}.`,
      { area: area.areaName },
    );
    return;
  }
  const kUnwrapped = unwrapType(rfUnwrapped.key);
  const isStringKey = kUnwrapped.kind === 'string' || (kUnwrapped.kind === 'refined' && kUnwrapped.base === 'string');
  if (!isStringKey) {
    addDiag(
      diags,
      'E205',
      fileForSpan(area, rf.type.span),
      rf.type.span,
      `Record rest field "..${rf.name.name}" map key must be String or refined String, got ${formatSemType(rfUnwrapped.key)}.`,
      { area: area.areaName },
    );
    return;
  }
  (
    recordSemType as {
      restField?: {
        readonly name: string;
        readonly keyType: SemType;
        readonly valueType: SemType;
        readonly lenBounds?: { readonly min: number; readonly max: number };
      };
    }
  ).restField = {
    name: rf.name.name,
    keyType: rfUnwrapped.key,
    valueType: rfUnwrapped.value,
    ...(rfUnwrapped.lenBounds !== undefined ? { lenBounds: rfUnwrapped.lenBounds } : {}),
  };
  fields.set(rf.name.name, rfType);
}
