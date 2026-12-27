/**
 * Pure Core validation helper for mixed fixed-keys + typed `..rest: Map<K, V>` record fields (T7).
 */

import type { FieldDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import { formatSemType, unwrapType, type SemType } from '../types.ts';

/** Emits a record/mixin resolution diagnostic at `span` in `area`. */
export function emitRecordDeclDiag(
  diags: Diagnostic[],
  area: AreaEnv,
  code: 'E204' | 'E205' | 'E331' | 'E332',
  span: FieldDecl['span'],
  message: string,
): void {
  addDiag(diags, code, fileForSpan(area, span), span, message, { area: area.areaName });
}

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
    emitRecordDeclDiag(diags, area, 'E204', rf.name.span, `Rest field "${rf.name.name}" collides with fixed field in record "${recordName}".`);
    return;
  }
  const rfType = resolveTypeExpr(area, program, rf.type, diags);
  const rfUnwrapped = unwrapType(rfType);
  if (rfUnwrapped.kind !== 'map') {
    emitRecordDeclDiag(diags, area, 'E205', rf.type.span, `Record rest field "..${rf.name.name}" must be Map<K, V>, got ${formatSemType(rfType)}.`);
    return;
  }
  const kUnwrapped = unwrapType(rfUnwrapped.key);
  const isStringKey = kUnwrapped.kind === 'string' || (kUnwrapped.kind === 'refined' && kUnwrapped.base === 'string');
  if (!isStringKey) {
    emitRecordDeclDiag(
      diags,
      area,
      'E205',
      rf.type.span,
      `Record rest field "..${rf.name.name}" map key must be String or refined String, got ${formatSemType(rfUnwrapped.key)}.`,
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
