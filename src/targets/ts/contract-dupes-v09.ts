/**
 * Wave 3A Track 4 contract reuse follow-up detectors (`contract-dupes-v09.ts`).
 *
 * Detects four handwritten patterns duplicating generated Canon contracts:
 * 1. Record interfaces / object types and tagged-union types (`W525`)
 * 2. Manual `Record<Enum, ...>` mapping tables and exhaustive `switch` converters (`W526`)
 * 3. Handwritten lattice rank tables / `switch` ranks and `join`/`meet`/`leq` helpers (`W526`)
 * 4. Handwritten Zod schemas (`z.object`, `z.enum`, `z.discriminatedUnion`) (`W525`)
 *
 * Preserves exemptions for generated files, `binds schema` bindings, and `contract_allowlist`.
 */

import { posix as pathPosix } from 'node:path';
import ts from 'typescript';
import { codecForTypeEntry, resolveAreaAppCodec, wireEnumMembers, type AppCodecMeta } from '../../core/app-codec.ts';
import type { CanonConfig } from '../../core/config.ts';
import { resolveWireFieldName, type CodecOptions } from '../../core/config-codec.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { attachContractRatchetKey } from '../../core/hygiene-ratchet.ts';
import { toPosixPath } from '../../core/paths.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { unwrapType } from '../../core/types.ts';
import { tsContractCloneSeverity } from './canon_typescript.rules.canon.ts';
import type { ContractCloneMode } from './canon_typescript.types.canon.ts';
import { resolveUnionTagMeta } from './codegen/app-codec-wire.ts';
import { collectAreaPubSurface } from './codegen/app-modular-pub.ts';
import { sanitizeIdent, typeKey } from './codegen/names.ts';
import {
  contractNameAffinity,
  DEFAULT_CONTRACT_MIN_MEMBERS,
  isContractDuplicateAllowed,
  membershipKey,
  type GeneratedContractIndex,
  type GeneratedFiniteContract,
} from './contract-index.ts';
import { spanFromTsNode } from './ts-program.ts';

const GENERATED_V09_SUFFIX_RE = /\.(?:zod|store|adapter|commands|inmemory|adapter-hooks|canon|gen)\.(?:ts|tsx|mts|cts)$/i;

interface RecordContractMeta {
  readonly typeKey: string;
  readonly area: string;
  readonly name: string;
  readonly wireFields: readonly string[];
  readonly fieldSetKey: string;
}

interface TaggedUnionContractMeta {
  readonly typeKey: string;
  readonly area: string;
  readonly name: string;
  readonly tagField: string;
  readonly wireTags: readonly string[];
  readonly tagSetKey: string;
}

export interface V09ContractMetaIndex {
  readonly recordsByFieldSet: ReadonlyMap<string, readonly RecordContractMeta[]>;
  readonly unionsByTagSet: ReadonlyMap<string, readonly TaggedUnionContractMeta[]>;
  readonly finiteByMembership: ReadonlyMap<string, readonly GeneratedFiniteContract[]>;
  readonly lattices: readonly GeneratedFiniteContract[];
  readonly boundSchemaExports: ReadonlySet<string>;
}

function keyOfSorted(items: readonly string[]): string {
  return Array.from(new Set(items)).sort(compareCodePoints).join('\u0000');
}

function pushToMap<T>(map: Map<string, T[]>, key: string, item: T): void {
  const existing = map.get(key);
  if (existing !== undefined) existing.push(item);
  else map.set(key, [item]);
}

function normalizeBoundModulePath(areaFile: string, moduleSpec: string): string {
  const rawMod = moduleSpec.replace(/\\/g, '/');
  const isRel = rawMod.startsWith('./') || rawMod.startsWith('../');
  const cleanArea = toPosixPath(areaFile);
  const cleanMod = toPosixPath(moduleSpec);
  const joined = isRel ? pathPosix.join(pathPosix.dirname(cleanArea), rawMod) : cleanMod;
  return pathPosix.normalize(joined).replace(/^(?:\.\/)+/, '');
}

/** Returns true when `normPath` ends with a Canon-generated module suffix. */
export function isGeneratedV09Suffix(normPath: string): boolean {
  return GENERATED_V09_SUFFIX_RE.test(normPath);
}

/** Builds metadata for v0.9 record, tagged-union, lattice, enum, and `binds schema` checks. */
export function buildV09ContractMetaIndex(
  program: ProgramEnv,
  config: CanonConfig,
  finiteIndex: GeneratedContractIndex,
): V09ContractMetaIndex {
  const recordsByFieldSet = new Map<string, RecordContractMeta[]>();
  const unionsByTagSet = new Map<string, TaggedUnionContractMeta[]>();
  const fallbackFiniteByMembership = new Map<string, GeneratedFiniteContract[]>();
  const fallbackLattices: GeneratedFiniteContract[] = [];
  const boundSchemaExports = new Set<string>();
  const tsAppCfg = config.codegen.ts_app;
  const metaCache = new Map<string, AppCodecMeta>();

  const pubOnly = tsAppCfg?.exports === 'pub_only';
  for (const area of program.areaOrder) {
    for (const cl of area.header.clauses) {
      if (cl.kind !== 'binds_schema') continue;
      const modPath = normalizeBoundModulePath(area.file, cl.endpoint.module.value);
      boundSchemaExports.add(`${modPath}::${cl.endpoint.exportName.name}`);
    }
    const pubTypes = pubOnly ? collectAreaPubSurface(area).pubTypes : null;
    let areaMeta = metaCache.get(area.areaName);
    if (areaMeta === undefined) {
      areaMeta = resolveAreaAppCodec(area, config.codec, 'typescript', program, tsAppCfg);
      metaCache.set(area.areaName, areaMeta);
    }
    for (const td of area.types.values()) {
      if (td.area !== area.areaName || td.isAlias === true) continue;
      if (pubTypes !== null && !pubTypes.has(td.name)) continue;
      const u = unwrapType(td.semType);
      const opts: CodecOptions = codecForTypeEntry(td.area, td.name, areaMeta);
      if (u.kind === 'record' && u.fields.size >= 2) {
        const wireFields = [...u.fields.keys()].map(fn => resolveWireFieldName(fn, opts));
        const rec: RecordContractMeta = {
          typeKey: typeKey(td.area, td.name),
          area: td.area,
          name: td.name,
          wireFields,
          fieldSetKey: keyOfSorted(wireFields),
        };
        pushToMap(recordsByFieldSet, rec.fieldSetKey, rec);
      } else if (u.kind === 'union' && u.variants.size >= 2 && opts.union_style !== 'untagged_exclusive') {
        const entries = [...u.variants.entries()];
        const hasNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
        const tagMetas = entries.map(([vn]) => resolveUnionTagMeta(vn, hasNamed, opts));
        const tagField = tagMetas[0]!.tagField;
        if (tagMetas.every(tm => tm.tagField === tagField)) {
          const wireTags = tagMetas.map(tm => String(tm.wireTag));
          const uMeta: TaggedUnionContractMeta = {
            typeKey: typeKey(td.area, td.name), area: td.area, name: td.name, tagField, wireTags,
            tagSetKey: `${tagField}\u0001${keyOfSorted(wireTags)}`,
          };
          pushToMap(unionsByTagSet, uMeta.tagSetKey, uMeta);
          if (tagField !== 'kind') pushToMap(unionsByTagSet, `kind\u0001${keyOfSorted(wireTags)}`, uMeta);
        }
      } else if (finiteIndex.contracts.length === 0 && (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice')) {
        const mems = wireEnumMembers(u, opts);
        const mk = membershipKey(mems);
        const synth: GeneratedFiniteContract = {
          typeKey: typeKey(td.area, td.name),
          area: td.area,
          semanticName: td.name,
          generatedName: sanitizeIdent(td.name),
          kind: u.kind,
          members: mems,
          membershipKey: mk,
          orderedKey: mems.join('\u0000'),
          visibility: 'contract_exported',
          emissions: [],
          sourceFile: area.file,
        };
        pushToMap(fallbackFiniteByMembership, mk, synth);
        if (u.kind === 'lattice') fallbackLattices.push(synth);
      }
    }
  }

  const finiteByMembership =
    finiteIndex.contracts.length > 0 ? finiteIndex.byMembership : fallbackFiniteByMembership;
  const lattices =
    finiteIndex.contracts.length > 0 ? finiteIndex.contracts.filter(c => c.kind === 'lattice') : fallbackLattices;
  return { recordsByFieldSet, unionsByTagSet, finiteByMembership, lattices, boundSchemaExports };
}

function collectImportedSymbols(sf: ts.SourceFile): ReadonlySet<string> {
  const imported = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.importClause === undefined) continue;
    const bindings = stmt.importClause.namedBindings;
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) imported.add(el.propertyName?.text ?? el.name.text);
    }
  }
  return imported;
}

function hasTypeImport(contract: GeneratedFiniteContract, imported: ReadonlySet<string>, hintTypeName?: string): boolean {
  if (hintTypeName !== undefined && imported.has(hintTypeName)) {
    return contract.emissions.some(em => em.typeExport === hintTypeName);
  }
  return false;
}

function extractRecordKeyTypeName(typeNode: ts.TypeNode | undefined): string | undefined {
  if (typeNode === undefined) return undefined;
  let cur = typeNode;
  if (ts.isTypeReferenceNode(cur) && ts.isIdentifier(cur.typeName) && cur.typeName.text === 'Readonly' && cur.typeArguments?.length === 1) {
    cur = cur.typeArguments[0]!;
  }
  if (ts.isTypeReferenceNode(cur) && ts.isIdentifier(cur.typeName) && cur.typeName.text === 'Record' && (cur.typeArguments?.length ?? 0) >= 1) {
    const keyNode = cur.typeArguments![0]!;
    if (ts.isTypeReferenceNode(keyNode) && ts.isIdentifier(keyNode.typeName)) return keyNode.typeName.text;
  }
  return undefined;
}

function collectParamTypeNames(fn: ts.FunctionDeclaration): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const p of fn.parameters) {
    if (ts.isIdentifier(p.name) && p.type !== undefined && ts.isTypeReferenceNode(p.type) && ts.isIdentifier(p.type.typeName)) {
      out.set(p.name.text, p.type.typeName.text);
    }
  }
  return out;
}

function hasCompanionImport(contract: GeneratedFiniteContract, imported: ReadonlySet<string>): boolean {
  for (const em of contract.emissions) {
    if (em.membersExport !== undefined && imported.has(em.membersExport)) return true;
    const comp = em.companions;
    if (comp === undefined) continue;
    if (
      (comp.ordinal !== undefined && imported.has(comp.ordinal)) ||
      (comp.join !== undefined && imported.has(comp.join)) ||
      (comp.meet !== undefined && imported.has(comp.meet)) ||
      (comp.leq !== undefined && imported.has(comp.leq))
    ) {
      return true;
    }
  }
  return false;
}

function isPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return null;
}

function isIntegerLiteralExpr(expr: ts.Expression): boolean {
  if (ts.isNumericLiteral(expr)) return !expr.text.includes('.');
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(expr.operand)) {
    return !expr.operand.text.includes('.');
  }
  return false;
}

function getStringLiteralText(expr: ts.Expression): string | null {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  return null;
}

function extractRecordFieldsFromMembers(members: ts.NodeArray<ts.TypeElement>): readonly string[] | null {
  const fields: string[] = [];
  for (const m of members) {
    if (!ts.isPropertySignature(m)) return null;
    const key = isPropertyNameText(m.name);
    if (key === null) return null;
    fields.push(key);
  }
  return fields.length >= 2 ? fields : null;
}

function extractTaggedUnionFromTypeNode(node: ts.TypeNode): { readonly tagField: string; readonly tags: readonly string[] } | null {
  if (!ts.isUnionTypeNode(node) || node.types.length < 2) return null;
  const branches: Map<string, string>[] = [];
  for (const br of node.types) {
    if (!ts.isTypeLiteralNode(br)) return null;
    const litProps = new Map<string, string>();
    for (const m of br.members) {
      if (ts.isPropertySignature(m) && m.type !== undefined && ts.isLiteralTypeNode(m.type)) {
        const k = isPropertyNameText(m.name);
        const v = ts.isStringLiteral(m.type.literal) || ts.isNoSubstitutionTemplateLiteral(m.type.literal) ? m.type.literal.text : null;
        if (k !== null && v !== null) litProps.set(k, v);
      }
    }
    branches.push(litProps);
  }
  const commonKeys = [...branches[0]!.keys()].filter(k => branches.every(b => b.has(k)));
  for (const key of commonKeys) {
    const vals = branches.map(b => b.get(key)!);
    if (new Set(vals).size === vals.length) return { tagField: key, tags: vals };
  }
  return null;
}

function extractObjectLiteralKeysAndNumeric(
  init: ts.Expression,
): { readonly keys: readonly string[]; readonly allNumeric: boolean } | null {
  let cur: ts.Expression = init;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)) cur = cur.expression;
  if (!ts.isObjectLiteralExpression(cur) || cur.properties.length < 2) return null;
  const keys: string[] = [];
  let allNumeric = true;
  for (const p of cur.properties) {
    if (!ts.isPropertyAssignment(p)) return null;
    const k = isPropertyNameText(p.name);
    if (k === null) return null;
    keys.push(k);
    if (!isIntegerLiteralExpr(p.initializer)) allNumeric = false;
  }
  return { keys, allNumeric };
}

function extractSwitchInfo(stmt: ts.SwitchStatement): { readonly cases: readonly string[]; readonly allReturnInt: boolean } | null {
  const cases: string[] = [];
  let allReturnInt = true;
  for (const cl of stmt.caseBlock.clauses) {
    if (!ts.isCaseClause(cl)) continue;
    const txt = getStringLiteralText(cl.expression);
    if (txt === null) return null;
    cases.push(txt);
    const ret = cl.statements.find(ts.isReturnStatement);
    if (ret?.expression === undefined || !isIntegerLiteralExpr(ret.expression)) allReturnInt = false;
  }
  return cases.length >= 2 ? { cases, allReturnInt } : null;
}

function isZodCall(expr: ts.Expression, method: string): ts.CallExpression | null {
  return ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && ts.isIdentifier(expr.expression.expression) && expr.expression.expression.text === 'z' && expr.expression.name.text === method ? expr : null;
}
function emitDiag(diags: Diagnostic[], code: 'W525' | 'W526', filePath: string, normPath: string, sf: ts.SourceFile, node: ts.Node, symbolName: string, targetKey: string, area: string, message: string, mode: ContractCloneMode, isAdvisory: boolean): void {
  const sev = tsContractCloneSeverity(mode, isAdvisory);
  if (sev === 'sev_skip') return;
  const diag = makeDiagnostic(code, filePath, spanFromTsNode(sf, node), message, { severity: sev === 'sev_error' ? 'error' : 'warning', area });
  diags.push(attachContractRatchetKey(diag, `${code}|${normPath}|${symbolName}|${targetKey}`));
}
function isExempt(allow: ReadonlySet<string>, normPath: string, symbolName: string, targetKey: string, v09: V09ContractMetaIndex): boolean {
  return v09.boundSchemaExports.has(`${normPath}::${symbolName}`) || isContractDuplicateAllowed(allow, normPath, symbolName, targetKey);
}
function matchRecord(name: string, fields: readonly string[], v09: V09ContractMetaIndex): RecordContractMeta | undefined {
  const candidates = v09.recordsByFieldSet.get(keyOfSorted(fields));
  if (candidates === undefined || candidates.length === 0) return undefined;
  const aff = candidates.filter(c => contractNameAffinity(name, c.name) || contractNameAffinity(name, sanitizeIdent(c.name)));
  return aff.length === 1 ? aff[0] : (fields.length >= DEFAULT_CONTRACT_MIN_MEMBERS && candidates.length === 1 ? candidates[0] : undefined);
}
function matchUnion(name: string, tagField: string, tags: readonly string[], v09: V09ContractMetaIndex): TaggedUnionContractMeta | undefined {
  const candidates = v09.unionsByTagSet.get(`${tagField}\u0001${keyOfSorted(tags)}`);
  if (candidates === undefined || candidates.length === 0) return undefined;
  const aff = candidates.filter(c => contractNameAffinity(name, c.name) || contractNameAffinity(name, sanitizeIdent(c.name)));
  return aff.length === 1 ? aff[0] : (tags.length >= DEFAULT_CONTRACT_MIN_MEMBERS && candidates.length === 1 ? candidates[0] : undefined);
}
function matchLatticeHelperFn(fnName: string, decl: ts.FunctionDeclaration | ts.VariableDeclaration, sf: ts.SourceFile, v09: V09ContractMetaIndex): GeneratedFiniteContract | undefined {
  const fnLower = fnName.toLowerCase();
  if (!/^(?:join|meet|leq|isleq)/.test(fnLower) && !/(?:join|meet|leq)$/.test(fnLower)) return undefined;
  const text = decl.getText(sf);
  return v09.lattices.find(lat => fnLower.includes(lat.generatedName.toLowerCase()) || fnLower.includes(lat.semanticName.toLowerCase()) || text.includes(lat.generatedName) || text.includes(lat.semanticName));
}

function checkTypeDecls(stmt: ts.Statement, filePath: string, normPath: string, sf: ts.SourceFile, v09: V09ContractMetaIndex, allow: ReadonlySet<string>, typeMode: ContractCloneMode, diags: Diagnostic[]): void {
  if (ts.isInterfaceDeclaration(stmt) && (stmt.typeParameters?.length ?? 0) === 0) {
    const fields = extractRecordFieldsFromMembers(stmt.members);
    const hit = fields !== null ? matchRecord(stmt.name.text, fields, v09) : undefined;
    if (hit !== undefined && !isExempt(allow, normPath, stmt.name.text, hit.typeKey, v09)) {
      emitDiag(diags, 'W525', filePath, normPath, sf, stmt.name, stmt.name.text, hit.typeKey, hit.area, `Handwritten interface "${stmt.name.text}" duplicates generated record shape "${hit.typeKey}". Reuse the generated type instead.`, typeMode, false);
    }
  } else if (ts.isTypeAliasDeclaration(stmt) && (stmt.typeParameters?.length ?? 0) === 0) {
    if (ts.isTypeLiteralNode(stmt.type)) {
      const fields = extractRecordFieldsFromMembers(stmt.type.members);
      const hit = fields !== null ? matchRecord(stmt.name.text, fields, v09) : undefined;
      if (hit !== undefined && !isExempt(allow, normPath, stmt.name.text, hit.typeKey, v09)) {
        emitDiag(diags, 'W525', filePath, normPath, sf, stmt.name, stmt.name.text, hit.typeKey, hit.area, `Handwritten type "${stmt.name.text}" duplicates generated record shape "${hit.typeKey}". Reuse the generated type instead.`, typeMode, false);
      }
    } else {
      const u = extractTaggedUnionFromTypeNode(stmt.type);
      const hit = u !== null ? matchUnion(stmt.name.text, u.tagField, u.tags, v09) : undefined;
      if (hit !== undefined && !isExempt(allow, normPath, stmt.name.text, hit.typeKey, v09)) {
        emitDiag(diags, 'W525', filePath, normPath, sf, stmt.name, stmt.name.text, hit.typeKey, hit.area, `Handwritten tagged union "${stmt.name.text}" duplicates generated union "${hit.typeKey}". Reuse the generated type instead.`, typeMode, false);
      }
    }
  }
}

function checkZodInitializer(
  declName: string,
  nameNode: ts.Node,
  init: ts.Expression,
  filePath: string,
  normPath: string,
  sf: ts.SourceFile,
  v09: V09ContractMetaIndex,
  allow: ReadonlySet<string>,
  typeMode: ContractCloneMode,
  diags: Diagnostic[],
): boolean {
  const zObj = isZodCall(init, 'object');
  if (zObj !== null && zObj.arguments[0] !== undefined && ts.isObjectLiteralExpression(zObj.arguments[0])) {
    const keys = zObj.arguments[0].properties.filter(ts.isPropertyAssignment).map(p => isPropertyNameText(p.name)).filter((k): k is string => k !== null);
    const hit = matchRecord(declName, keys, v09);
    if (hit !== undefined && !isExempt(allow, normPath, declName, hit.typeKey, v09)) {
      emitDiag(diags, 'W525', filePath, normPath, sf, nameNode, declName, hit.typeKey, hit.area,
        `Handwritten Zod object schema "${declName}" duplicates generated contract "${hit.typeKey}". Reuse the generated schema or bind it via binds schema.`,
        typeMode, false);
    }
    return true;
  }
  const zEnum = isZodCall(init, 'enum');
  if (zEnum !== null && zEnum.arguments[0] !== undefined && ts.isArrayLiteralExpression(zEnum.arguments[0])) {
    const vals = zEnum.arguments[0].elements.map(getStringLiteralText).filter((v): v is string => v !== null);
    const matches = v09.finiteByMembership.get(membershipKey(vals)) ?? [];
    const hit = matches.find(c => contractNameAffinity(declName, c.generatedName) || contractNameAffinity(declName, c.semanticName))
      ?? (vals.length >= DEFAULT_CONTRACT_MIN_MEMBERS && matches.length === 1 ? matches[0] : undefined);
    if (hit !== undefined && !isExempt(allow, normPath, declName, hit.typeKey, v09)) {
      emitDiag(diags, 'W525', filePath, normPath, sf, nameNode, declName, hit.typeKey, hit.area,
        `Handwritten Zod enum schema "${declName}" duplicates generated contract "${hit.typeKey}". Reuse the generated schema or bind it via binds schema.`,
        typeMode, false);
    }
    return true;
  }
  const zDisc = isZodCall(init, 'discriminatedUnion');
  if (zDisc !== null && zDisc.arguments.length >= 2) {
    const tagField = getStringLiteralText(zDisc.arguments[0]!);
    const arr = zDisc.arguments[1]!;
    if (tagField !== null && ts.isArrayLiteralExpression(arr)) {
      const tags: string[] = [];
      for (const el of arr.elements) {
        const br = isZodCall(el, 'object');
        if (br === null || br.arguments[0] === undefined || !ts.isObjectLiteralExpression(br.arguments[0])) return true;
        const prop = br.arguments[0].properties.find(p => ts.isPropertyAssignment(p) && isPropertyNameText(p.name) === tagField);
        if (prop === undefined || !ts.isPropertyAssignment(prop)) return true;
        const zLit = isZodCall(prop.initializer, 'literal');
        const lit = zLit?.arguments[0] !== undefined ? getStringLiteralText(zLit.arguments[0]) : null;
        if (lit === null) return true;
        tags.push(lit);
      }
      const hit = matchUnion(declName, tagField, tags, v09);
      if (hit !== undefined && !isExempt(allow, normPath, declName, hit.typeKey, v09)) {
        emitDiag(diags, 'W525', filePath, normPath, sf, nameNode, declName, hit.typeKey, hit.area,
          `Handwritten Zod discriminatedUnion "${declName}" duplicates generated union "${hit.typeKey}". Reuse the generated schema or bind it via binds schema.`,
          typeMode, false);
      }
    }
    return true;
  }
  return false;
}

/** Runs v0.9 contract reuse follow-up checks on a single TypeScript source file. */
export function checkFileV09ContractDuplicates(
  filePath: string,
  normPath: string,
  sf: ts.SourceFile,
  _finiteIndex: GeneratedContractIndex,
  v09: V09ContractMetaIndex,
  allow: ReadonlySet<string>,
  typeMode: ContractCloneMode,
  memberMode: ContractCloneMode,
  diags: Diagnostic[],
): void {
  const imported = collectImportedSymbols(sf);

  for (const stmt of sf.statements) {
    if (typeMode !== 'clone_mode_off') {
      checkTypeDecls(stmt, filePath, normPath, sf, v09, allow, typeMode, diags);
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue;
        const declName = decl.name.text;
        if (typeMode !== 'clone_mode_off' && checkZodInitializer(declName, decl.name, decl.initializer, filePath, normPath, sf, v09, allow, typeMode, diags)) {
          continue;
        }
        if (memberMode === 'clone_mode_off') continue;
        if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
          const latOp = matchLatticeHelperFn(declName, decl, sf, v09);
          if (latOp !== undefined && !hasCompanionImport(latOp, imported) && !isExempt(allow, normPath, declName, latOp.typeKey, v09)) {
            emitDiag(diags, 'W526', filePath, normPath, sf, decl.name, declName, latOp.typeKey, latOp.area,
              `Handwritten lattice helper "${declName}" duplicates generated companion operations for "${latOp.typeKey}". Import and reuse the generated companion.`,
              memberMode, false);
          }
          continue;
        }
        const objInfo = extractObjectLiteralKeysAndNumeric(decl.initializer);
        if (objInfo !== null) {
          const matches = v09.finiteByMembership.get(membershipKey(objInfo.keys)) ?? [];
          const latHit = matches.find(c => c.kind === 'lattice' && !hasCompanionImport(c, imported));
          const typeRef = decl.type !== undefined ? decl.type.getText(sf) : '';
          if (objInfo.allNumeric && latHit !== undefined && (objInfo.keys.length >= DEFAULT_CONTRACT_MIN_MEMBERS || typeRef.includes(latHit.generatedName) || contractNameAffinity(declName, latHit.generatedName))) {
            if (!isExempt(allow, normPath, declName, latHit.typeKey, v09)) {
              emitDiag(diags, 'W526', filePath, normPath, sf, decl.name, declName, latHit.typeKey, latHit.area,
                `Handwritten lattice rank table "${declName}" duplicates generated ordinal companion for "${latHit.typeKey}". Import and reuse the generated companion.`,
                memberMode, false);
            }
          } else {
            const recordKeyType = extractRecordKeyTypeName(decl.type);
            const enumHit = matches.find(c => !hasCompanionImport(c, imported) && !hasTypeImport(c, imported, recordKeyType) && (objInfo.keys.length >= DEFAULT_CONTRACT_MIN_MEMBERS || typeRef.includes(c.generatedName)));
            const isRecordAnnotated = /^Readonly<\s*Record<|^Record</.test(typeRef.trim());
            const keyAllowed = enumHit !== undefined && recordKeyType !== undefined && isContractDuplicateAllowed(allow, normPath, recordKeyType, enumHit.typeKey);
            if (enumHit !== undefined && isRecordAnnotated && !keyAllowed && !isExempt(allow, normPath, declName, enumHit.typeKey, v09)) {
              emitDiag(diags, 'W526', filePath, normPath, sf, decl.name, declName, enumHit.typeKey, enumHit.area,
                `Handwritten Record mapping table "${declName}" covers all ${objInfo.keys.length} members of "${enumHit.typeKey}" without importing its generated companion.`,
                memberMode, true);
            }
          }
        }
      }
    }

    if (memberMode !== 'clone_mode_off' && ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.body !== undefined) {
      const fnName = stmt.name.text;
      const latOp = matchLatticeHelperFn(fnName, stmt, sf, v09);
      if (latOp !== undefined && !hasCompanionImport(latOp, imported) && !isExempt(allow, normPath, fnName, latOp.typeKey, v09)) {
        emitDiag(diags, 'W526', filePath, normPath, sf, stmt.name, fnName, latOp.typeKey, latOp.area,
          `Handwritten lattice helper "${fnName}" duplicates generated companion operations for "${latOp.typeKey}". Import and reuse the generated companion.`,
          memberMode, false);
      }
      const paramTypes = collectParamTypeNames(stmt);
      for (const bodyStmt of stmt.body.statements) {
        if (!ts.isSwitchStatement(bodyStmt)) continue;
        const info = extractSwitchInfo(bodyStmt);
        if (info === null) continue;
        const scrutineeType = ts.isIdentifier(bodyStmt.expression) ? paramTypes.get(bodyStmt.expression.text) : undefined;
        const matches = v09.finiteByMembership.get(membershipKey(info.cases)) ?? [];
        const hit = matches.find(c => !hasCompanionImport(c, imported) && info.cases.length >= DEFAULT_CONTRACT_MIN_MEMBERS);
        if (hit !== undefined && !isExempt(allow, normPath, fnName, hit.typeKey, v09)) {
          const isLatRank = info.allReturnInt && hit.kind === 'lattice';
          const allowedByParam = scrutineeType !== undefined && isContractDuplicateAllowed(allow, normPath, scrutineeType, hit.typeKey);
          const importedByParam = !isLatRank && hasTypeImport(hit, imported, scrutineeType);
          if (!allowedByParam && !importedByParam) {
            emitDiag(diags, 'W526', filePath, normPath, sf, bodyStmt.expression, fnName, hit.typeKey, hit.area,
              isLatRank
                ? `Handwritten switch rank function "${fnName}" duplicates generated ordinal companion for "${hit.typeKey}".`
                : `Handwritten switch mapping in "${fnName}" covers all ${info.cases.length} members of "${hit.typeKey}" without importing its generated companion.`,
              memberMode, !isLatRank);
          }
          continue;
        }
        const unionHit = info.cases.length >= 2 && ts.isPropertyAccessExpression(bodyStmt.expression)
          ? matchUnion(fnName, bodyStmt.expression.name.text, info.cases, v09)
          : undefined;
        if (unionHit !== undefined && !isExempt(allow, normPath, fnName, unionHit.typeKey, v09)) {
          emitDiag(diags, 'W526', filePath, normPath, sf, bodyStmt.expression, fnName, unionHit.typeKey, unionHit.area,
            `Handwritten switch mapping in "${fnName}" covers all ${info.cases.length} variants of tagged union "${unionHit.typeKey}".`,
            memberMode, true);
        }
      }
    }
  }
}
