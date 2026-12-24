/**
 * Zod initializer and inline `z.enum([...])` property duplicate detectors for v0.9 (`W525` / `W526`).
 */

import ts from 'typescript';
import type { Diagnostic } from '../../core/diagnostics.ts';
import type { ContractCloneMode } from './canon_typescript.types.canon.ts';
import type { V09ContractMetaIndex } from './contract-dupes-v09-index.ts';
import { contractNameAffinity, DEFAULT_CONTRACT_MIN_MEMBERS, membershipKey, type GeneratedFiniteContract } from './contract-index.ts';

const ZOD_WRAPPER_METHODS = new Set(['optional', 'nullable', 'nullish', 'default', 'prefault', 'describe', 'meta', 'readonly']);

export interface ZodDupeCheckCallbacks {
  readonly isZodCall: (expr: ts.Expression, method: string) => ts.CallExpression | null;
  readonly getStringLiteralText: (node: ts.Expression) => string | null;
  readonly isPropertyNameText: (node: ts.PropertyName) => string | null;
  readonly hasCompanionImport: (
    c: GeneratedFiniteContract,
    imported: {
      readonly symbols: ReadonlySet<string>;
      readonly zodWildcardAreas: ReadonlySet<string>;
      readonly zodSymbolsByArea: ReadonlyMap<string, ReadonlySet<string>>;
    },
  ) => boolean;
  readonly isExempt: (
    allow: ReadonlySet<string>,
    normPath: string,
    symbolName: string,
    targetKey: string,
    v09: V09ContractMetaIndex,
  ) => boolean;
  readonly matchRecord: (
    name: string,
    fields: readonly string[],
    v09: V09ContractMetaIndex,
  ) => { readonly typeKey: string; readonly area: string } | undefined;
  readonly matchUnion: (
    name: string,
    tagField: string,
    tags: readonly string[],
    v09: V09ContractMetaIndex,
  ) => { readonly typeKey: string; readonly area: string } | undefined;
  readonly emitDiag: (
    diags: Diagnostic[],
    code: 'W525' | 'W526',
    filePath: string,
    normPath: string,
    sf: ts.SourceFile,
    node: ts.Node,
    symbolName: string,
    targetKey: string,
    area: string,
    message: string,
    mode: ContractCloneMode,
    isAdvisory: boolean,
  ) => void;
}

function unwrapZodModifiers(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) && ZOD_WRAPPER_METHODS.has(cur.expression.name.text)) {
    cur = cur.expression.expression;
  }
  return cur;
}

function extractStrictStringLiterals(
  arr: ts.ArrayLiteralExpression,
  getStringLiteralText: (n: ts.Expression) => string | null,
): readonly string[] | null {
  if (arr.elements.length === 0) return null;
  const out: string[] = [];
  for (const el of arr.elements) {
    const text = getStringLiteralText(el);
    if (text === null) return null;
    out.push(text);
  }
  return out;
}

function scanObjectInlineZodEnums(
  ownerName: string,
  obj: ts.ObjectLiteralExpression,
  imported: {
    readonly symbols: ReadonlySet<string>;
    readonly zodWildcardAreas: ReadonlySet<string>;
    readonly zodSymbolsByArea: ReadonlyMap<string, ReadonlySet<string>>;
  },
  filePath: string,
  normPath: string,
  sf: ts.SourceFile,
  v09: V09ContractMetaIndex,
  allow: ReadonlySet<string>,
  memberMode: ContractCloneMode,
  diags: Diagnostic[],
  cb: ZodDupeCheckCallbacks,
): void {
  if (memberMode === 'clone_mode_off') return;
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const propName = cb.isPropertyNameText(prop.name);
    if (propName === null) continue;
    const unwrapped = unwrapZodModifiers(prop.initializer);
    const zEnum = cb.isZodCall(unwrapped, 'enum');
    if (zEnum !== null && zEnum.arguments[0] !== undefined && ts.isArrayLiteralExpression(zEnum.arguments[0])) {
      const vals = extractStrictStringLiterals(zEnum.arguments[0], cb.getStringLiteralText);
      if (vals === null) continue;
      const matches = v09.finiteByMembership.get(membershipKey(vals)) ?? [];
      const hit =
        matches.find(
          c =>
            !cb.hasCompanionImport(c, imported) &&
            (contractNameAffinity(propName, c.generatedName) || contractNameAffinity(propName, c.semanticName)),
        ) ??
        (vals.length >= DEFAULT_CONTRACT_MIN_MEMBERS && matches.length === 1 && !cb.hasCompanionImport(matches[0]!, imported)
          ? matches[0]
          : undefined);
      const sym = `${ownerName}.${propName}`;
      if (
        hit !== undefined &&
        !cb.isExempt(allow, normPath, ownerName, hit.typeKey, v09) &&
        !cb.isExempt(allow, normPath, sym, hit.typeKey, v09)
      ) {
        cb.emitDiag(
          diags,
          'W526',
          filePath,
          normPath,
          sf,
          zEnum,
          sym,
          hit.typeKey,
          hit.area,
          `Inline z.enum([...]) on "${sym}" duplicates generated member set of "${hit.typeKey}". Reuse the generated Zod schema or enum companion.`,
          memberMode,
          false,
        );
      }
      continue;
    }
    const nestedObj = cb.isZodCall(unwrapped, 'object');
    if (nestedObj !== null && nestedObj.arguments[0] !== undefined && ts.isObjectLiteralExpression(nestedObj.arguments[0])) {
      scanObjectInlineZodEnums(
        `${ownerName}.${propName}`,
        nestedObj.arguments[0],
        imported,
        filePath,
        normPath,
        sf,
        v09,
        allow,
        memberMode,
        diags,
        cb,
      );
    }
  }
}

/** Checks top-level Zod schema initializers (`W525`) and inline `z.enum([...])` object properties (`W526`). */
export function checkZodInitializer(
  declName: string,
  nameNode: ts.Node,
  init: ts.Expression,
  imported: {
    readonly symbols: ReadonlySet<string>;
    readonly zodWildcardAreas: ReadonlySet<string>;
    readonly zodSymbolsByArea: ReadonlyMap<string, ReadonlySet<string>>;
  },
  filePath: string,
  normPath: string,
  sf: ts.SourceFile,
  v09: V09ContractMetaIndex,
  allow: ReadonlySet<string>,
  typeMode: ContractCloneMode,
  memberMode: ContractCloneMode,
  diags: Diagnostic[],
  cb: ZodDupeCheckCallbacks,
): boolean {
  const zObj = cb.isZodCall(init, 'object');
  if (zObj !== null && zObj.arguments[0] !== undefined && ts.isObjectLiteralExpression(zObj.arguments[0])) {
    if (typeMode !== 'clone_mode_off') {
      const keys = zObj.arguments[0].properties
        .filter(ts.isPropertyAssignment)
        .map(p => cb.isPropertyNameText(p.name))
        .filter((k): k is string => k !== null);
      const hit = cb.matchRecord(declName, keys, v09);
      if (hit !== undefined && !cb.isExempt(allow, normPath, declName, hit.typeKey, v09)) {
        cb.emitDiag(
          diags,
          'W525',
          filePath,
          normPath,
          sf,
          nameNode,
          declName,
          hit.typeKey,
          hit.area,
          `Handwritten Zod object schema "${declName}" duplicates generated contract "${hit.typeKey}". Reuse the generated schema or bind it via binds schema.`,
          typeMode,
          false,
        );
      }
    }
    scanObjectInlineZodEnums(declName, zObj.arguments[0], imported, filePath, normPath, sf, v09, allow, memberMode, diags, cb);
    return true;
  }
  const zEnum = cb.isZodCall(init, 'enum');
  if (zEnum !== null && zEnum.arguments[0] !== undefined && ts.isArrayLiteralExpression(zEnum.arguments[0])) {
    if (typeMode !== 'clone_mode_off') {
      const vals = extractStrictStringLiterals(zEnum.arguments[0], cb.getStringLiteralText);
      if (vals !== null) {
        const matches = v09.finiteByMembership.get(membershipKey(vals)) ?? [];
        const hit =
          matches.find(c => contractNameAffinity(declName, c.generatedName) || contractNameAffinity(declName, c.semanticName)) ??
          (vals.length >= DEFAULT_CONTRACT_MIN_MEMBERS && matches.length === 1 ? matches[0] : undefined);
        if (hit !== undefined && !cb.isExempt(allow, normPath, declName, hit.typeKey, v09)) {
          cb.emitDiag(
            diags,
            'W525',
            filePath,
            normPath,
            sf,
            nameNode,
            declName,
            hit.typeKey,
            hit.area,
            `Handwritten Zod enum schema "${declName}" duplicates generated contract "${hit.typeKey}". Reuse the generated schema or bind it via binds schema.`,
            typeMode,
            false,
          );
        }
      }
    }
    return true;
  }
  const zDisc = cb.isZodCall(init, 'discriminatedUnion');
  if (zDisc !== null && zDisc.arguments.length >= 2) {
    if (typeMode !== 'clone_mode_off') {
      const tagField = cb.getStringLiteralText(zDisc.arguments[0]!);
      const arr = zDisc.arguments[1]!;
      if (tagField !== null && ts.isArrayLiteralExpression(arr)) {
        const tags: string[] = [];
        for (const el of arr.elements) {
          const br = cb.isZodCall(el, 'object');
          if (br === null || br.arguments[0] === undefined || !ts.isObjectLiteralExpression(br.arguments[0])) return true;
          const prop = br.arguments[0].properties.find(p => ts.isPropertyAssignment(p) && cb.isPropertyNameText(p.name) === tagField);
          if (prop === undefined || !ts.isPropertyAssignment(prop)) return true;
          const zLit = cb.isZodCall(prop.initializer, 'literal');
          const lit = zLit?.arguments[0] !== undefined ? cb.getStringLiteralText(zLit.arguments[0]) : null;
          if (lit === null) return true;
          tags.push(lit);
        }
        const hit = cb.matchUnion(declName, tagField, tags, v09);
        if (hit !== undefined && !cb.isExempt(allow, normPath, declName, hit.typeKey, v09)) {
          cb.emitDiag(
            diags,
            'W525',
            filePath,
            normPath,
            sf,
            nameNode,
            declName,
            hit.typeKey,
            hit.area,
            `Handwritten Zod discriminatedUnion "${declName}" duplicates generated union "${hit.typeKey}". Reuse the generated schema or bind it via binds schema.`,
            typeMode,
            false,
          );
        }
      }
    }
    return true;
  }
  return false;
}
