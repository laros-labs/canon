/**
 * Wave 3A Track 4 v0.9 contract duplicate detectors (records/unions/Zod W525; maps/switches/lattices W526).
 */

import ts from 'typescript';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { attachContractRatchetKey } from '../../core/hygiene-ratchet.ts';
import { tsContractCloneSeverity } from './canon_typescript.rules.canon.ts';
import type { ContractCloneMode } from './canon_typescript.types.canon.ts';
import { sanitizeIdent } from './codegen/names.ts';
import {
  buildV09ContractMetaIndex,
  isGeneratedV09Suffix,
  keyOfSorted,
  type RecordContractMeta,
  type TaggedUnionContractMeta,
  type V09ContractMetaIndex,
} from './contract-dupes-v09-index.ts';
import { checkZodInitializer } from './contract-dupes-v09-zod.ts';
import {
  contractNameAffinity,
  DEFAULT_CONTRACT_MIN_MEMBERS,
  isContractDuplicateAllowed,
  membershipKey,
  type GeneratedContractIndex,
  type GeneratedFiniteContract,
} from './contract-index.ts';
import { DEFAULT_TS_APP_FILE_SUFFIX, DEFAULT_TS_ZOD_FILE_SUFFIX } from '../../core/config-codegen.ts';
import { buildZodModuleRegexes } from './pub-caller-imports.ts';
import { spanFromTsNode } from './ts-program.ts';

export { buildV09ContractMetaIndex, isGeneratedV09Suffix, type V09ContractMetaIndex };

interface ImportedBindingsInfo {
  readonly symbols: ReadonlySet<string>;
  readonly zodWildcardAreas: ReadonlySet<string>;
  readonly zodSymbolsByArea: ReadonlyMap<string, ReadonlySet<string>>;
}

function collectImportedBindings(sf: ts.SourceFile, zodRxs: readonly RegExp[]): ImportedBindingsInfo {
  const symbols = new Set<string>();
  const zodWildcardAreas = new Set<string>();
  const zodSymbolsByArea = new Map<string, Set<string>>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.importClause === undefined) continue;
    const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
    let zodArea: string | undefined;
    for (const rx of zodRxs) {
      const m = rx.exec(spec);
      if (m !== null) {
        zodArea = m[1];
        break;
      }
    }
    const bindings = stmt.importClause.namedBindings;
    if (bindings !== undefined && ts.isNamespaceImport(bindings) && zodArea !== undefined) {
      zodWildcardAreas.add(zodArea);
    } else if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const name = el.propertyName?.text ?? el.name.text;
        symbols.add(name);
        if (zodArea !== undefined) {
          let set = zodSymbolsByArea.get(zodArea);
          if (set === undefined) {
            set = new Set();
            zodSymbolsByArea.set(zodArea, set);
          }
          set.add(name);
        }
      }
    }
  }
  return { symbols, zodWildcardAreas, zodSymbolsByArea };
}

const ZOD_COMPANION_SUFFIXES = ['WireSchema', 'Schema', 'Codec', 'Wire', 'Domain'] as const;

function hasZodCompanionForName(name: string, zodSyms: ReadonlySet<string> | undefined): boolean {
  if (zodSyms === undefined) return false;
  if (zodSyms.has(name)) return true;
  return ZOD_COMPANION_SUFFIXES.some(sfx => zodSyms.has(`${name}${sfx}`));
}

function hasTypeImport(contract: GeneratedFiniteContract, imported: ReadonlySet<string>, hintTypeName?: string): boolean {
  if (hintTypeName !== undefined && imported.has(hintTypeName)) {
    return contract.emissions.some(
      em => em.typeExport === hintTypeName || `${em.typeExport}Wire` === hintTypeName || `${em.typeExport}Domain` === hintTypeName,
    );
  }
  return false;
}

function extractRecordKeyTypeName(typeNode: ts.TypeNode | undefined): string | undefined {
  if (typeNode === undefined) return undefined;
  let cur = typeNode;
  if (ts.isTypeReferenceNode(cur) && ts.isIdentifier(cur.typeName) && cur.typeName.text === 'Readonly' && cur.typeArguments?.length === 1) {
    cur = cur.typeArguments[0]!;
  }
  if (
    ts.isTypeReferenceNode(cur) &&
    ts.isIdentifier(cur.typeName) &&
    cur.typeName.text === 'Record' &&
    (cur.typeArguments?.length ?? 0) >= 1
  ) {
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

function hasCompanionImport(contract: GeneratedFiniteContract, info: ImportedBindingsInfo): boolean {
  if (info.zodWildcardAreas.has(contract.area)) return true;
  const zodSyms = info.zodSymbolsByArea.get(contract.area);
  if (hasZodCompanionForName(contract.generatedName, zodSyms) || hasZodCompanionForName(contract.semanticName, zodSyms)) return true;
  for (const em of contract.emissions) {
    if (hasZodCompanionForName(em.typeExport, zodSyms)) return true;
    if (em.membersExport !== undefined && info.symbols.has(em.membersExport)) return true;
    const comp = em.companions;
    if (comp === undefined) continue;
    if (
      (comp.ordinal !== undefined && info.symbols.has(comp.ordinal)) ||
      (comp.join !== undefined && info.symbols.has(comp.join)) ||
      (comp.meet !== undefined && info.symbols.has(comp.meet)) ||
      (comp.leq !== undefined && info.symbols.has(comp.leq))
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
  return ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    ts.isIdentifier(expr.expression.expression) &&
    expr.expression.expression.text === 'z' &&
    expr.expression.name.text === method
    ? expr
    : null;
}
function emitDiag(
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
): void {
  const sev = tsContractCloneSeverity(mode, isAdvisory);
  if (sev === 'sev_skip') return;
  const diag = makeDiagnostic(code, filePath, spanFromTsNode(sf, node), message, {
    severity: sev === 'sev_error' ? 'error' : 'warning',
    area,
  });
  diags.push(attachContractRatchetKey(diag, `${code}|${normPath}|${symbolName}|${targetKey}`));
}
function isExempt(allow: ReadonlySet<string>, normPath: string, symbolName: string, targetKey: string, v09: V09ContractMetaIndex): boolean {
  return v09.boundSchemaExports.has(`${normPath}::${symbolName}`) || isContractDuplicateAllowed(allow, normPath, symbolName, targetKey);
}
function matchRecord(name: string, fields: readonly string[], v09: V09ContractMetaIndex): RecordContractMeta | undefined {
  const candidates = v09.recordsByFieldSet.get(keyOfSorted(fields));
  if (candidates === undefined || candidates.length === 0) return undefined;
  const aff = candidates.filter(c => contractNameAffinity(name, c.name) || contractNameAffinity(name, sanitizeIdent(c.name)));
  return aff.length === 1 ? aff[0] : fields.length >= DEFAULT_CONTRACT_MIN_MEMBERS && candidates.length === 1 ? candidates[0] : undefined;
}
function matchUnion(
  name: string,
  tagField: string,
  tags: readonly string[],
  v09: V09ContractMetaIndex,
): TaggedUnionContractMeta | undefined {
  const candidates = v09.unionsByTagSet.get(`${tagField}\u0001${keyOfSorted(tags)}`);
  if (candidates === undefined || candidates.length === 0) return undefined;
  const aff = candidates.filter(c => contractNameAffinity(name, c.name) || contractNameAffinity(name, sanitizeIdent(c.name)));
  return aff.length === 1 ? aff[0] : tags.length >= DEFAULT_CONTRACT_MIN_MEMBERS && candidates.length === 1 ? candidates[0] : undefined;
}
function matchLatticeHelperFn(
  fnName: string,
  decl: ts.FunctionDeclaration | ts.VariableDeclaration,
  sf: ts.SourceFile,
  v09: V09ContractMetaIndex,
): GeneratedFiniteContract | undefined {
  const fnLower = fnName.toLowerCase();
  if (!/^(?:join|meet|leq|isleq)/.test(fnLower) && !/(?:join|meet|leq)$/.test(fnLower)) return undefined;
  const text = decl.getText(sf);
  return v09.lattices.find(
    lat =>
      fnLower.includes(lat.generatedName.toLowerCase()) ||
      fnLower.includes(lat.semanticName.toLowerCase()) ||
      text.includes(lat.generatedName) ||
      text.includes(lat.semanticName),
  );
}

function checkTypeDecls(
  stmt: ts.Statement,
  filePath: string,
  normPath: string,
  sf: ts.SourceFile,
  v09: V09ContractMetaIndex,
  allow: ReadonlySet<string>,
  typeMode: ContractCloneMode,
  diags: Diagnostic[],
): void {
  if (ts.isInterfaceDeclaration(stmt) && (stmt.typeParameters?.length ?? 0) === 0) {
    const fields = extractRecordFieldsFromMembers(stmt.members);
    const hit = fields !== null ? matchRecord(stmt.name.text, fields, v09) : undefined;
    if (hit !== undefined && !isExempt(allow, normPath, stmt.name.text, hit.typeKey, v09)) {
      emitDiag(
        diags,
        'W525',
        filePath,
        normPath,
        sf,
        stmt.name,
        stmt.name.text,
        hit.typeKey,
        hit.area,
        `Handwritten interface "${stmt.name.text}" duplicates generated record shape "${hit.typeKey}". Reuse the generated type instead.`,
        typeMode,
        false,
      );
    }
  } else if (ts.isTypeAliasDeclaration(stmt) && (stmt.typeParameters?.length ?? 0) === 0) {
    if (ts.isTypeLiteralNode(stmt.type)) {
      const fields = extractRecordFieldsFromMembers(stmt.type.members);
      const hit = fields !== null ? matchRecord(stmt.name.text, fields, v09) : undefined;
      if (hit !== undefined && !isExempt(allow, normPath, stmt.name.text, hit.typeKey, v09)) {
        emitDiag(
          diags,
          'W525',
          filePath,
          normPath,
          sf,
          stmt.name,
          stmt.name.text,
          hit.typeKey,
          hit.area,
          `Handwritten type "${stmt.name.text}" duplicates generated record shape "${hit.typeKey}". Reuse the generated type instead.`,
          typeMode,
          false,
        );
      }
    } else {
      const u = extractTaggedUnionFromTypeNode(stmt.type);
      const hit = u !== null ? matchUnion(stmt.name.text, u.tagField, u.tags, v09) : undefined;
      if (hit !== undefined && !isExempt(allow, normPath, stmt.name.text, hit.typeKey, v09)) {
        emitDiag(
          diags,
          'W525',
          filePath,
          normPath,
          sf,
          stmt.name,
          stmt.name.text,
          hit.typeKey,
          hit.area,
          `Handwritten tagged union "${stmt.name.text}" duplicates generated union "${hit.typeKey}". Reuse the generated type instead.`,
          typeMode,
          false,
        );
      }
    }
  }
}

const ZOD_DUPE_CALLBACKS = {
  isZodCall,
  getStringLiteralText,
  isPropertyNameText,
  hasCompanionImport,
  isExempt,
  matchRecord,
  matchUnion,
  emitDiag,
};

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
  fileSuffix: string = DEFAULT_TS_APP_FILE_SUFFIX,
  zodFileSuffix?: string,
): void {
  const zodRxs = buildZodModuleRegexes(fileSuffix, DEFAULT_TS_ZOD_FILE_SUFFIX, zodFileSuffix);
  const info = collectImportedBindings(sf, zodRxs);
  const imported = info.symbols;

  for (const stmt of sf.statements) {
    if (typeMode !== 'clone_mode_off') {
      checkTypeDecls(stmt, filePath, normPath, sf, v09, allow, typeMode, diags);
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue;
        const declName = decl.name.text;
        if (
          (typeMode !== 'clone_mode_off' || memberMode !== 'clone_mode_off') &&
          checkZodInitializer(
            declName,
            decl.name,
            decl.initializer,
            info,
            filePath,
            normPath,
            sf,
            v09,
            allow,
            typeMode,
            memberMode,
            diags,
            ZOD_DUPE_CALLBACKS,
          )
        ) {
          continue;
        }
        if (memberMode === 'clone_mode_off') continue;
        if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
          const latOp = matchLatticeHelperFn(declName, decl, sf, v09);
          if (latOp !== undefined && !hasCompanionImport(latOp, info) && !isExempt(allow, normPath, declName, latOp.typeKey, v09)) {
            emitDiag(
              diags,
              'W526',
              filePath,
              normPath,
              sf,
              decl.name,
              declName,
              latOp.typeKey,
              latOp.area,
              `Handwritten lattice helper "${declName}" duplicates generated companion operations for "${latOp.typeKey}". Import and reuse the generated companion.`,
              memberMode,
              false,
            );
          }
          continue;
        }
        const objInfo = extractObjectLiteralKeysAndNumeric(decl.initializer);
        if (objInfo !== null) {
          const matches = v09.finiteByMembership.get(membershipKey(objInfo.keys)) ?? [];
          const latHit = matches.find(c => c.kind === 'lattice' && !hasCompanionImport(c, info));
          const typeRef = decl.type !== undefined ? decl.type.getText(sf) : '';
          if (
            objInfo.allNumeric &&
            latHit !== undefined &&
            (objInfo.keys.length >= DEFAULT_CONTRACT_MIN_MEMBERS ||
              typeRef.includes(latHit.generatedName) ||
              contractNameAffinity(declName, latHit.generatedName))
          ) {
            if (!isExempt(allow, normPath, declName, latHit.typeKey, v09)) {
              emitDiag(
                diags,
                'W526',
                filePath,
                normPath,
                sf,
                decl.name,
                declName,
                latHit.typeKey,
                latHit.area,
                `Handwritten lattice rank table "${declName}" duplicates generated ordinal companion for "${latHit.typeKey}". Import and reuse the generated companion.`,
                memberMode,
                false,
              );
            }
          } else {
            const recordKeyType = extractRecordKeyTypeName(decl.type);
            const enumHit = matches.find(
              c =>
                !hasCompanionImport(c, info) &&
                !hasTypeImport(c, imported, recordKeyType) &&
                (objInfo.keys.length >= DEFAULT_CONTRACT_MIN_MEMBERS || typeRef.includes(c.generatedName)),
            );
            const isRecordAnnotated = /^Readonly<\s*Record<|^Record</.test(typeRef.trim());
            const keyAllowed =
              enumHit !== undefined &&
              recordKeyType !== undefined &&
              isContractDuplicateAllowed(allow, normPath, recordKeyType, enumHit.typeKey);
            if (enumHit !== undefined && isRecordAnnotated && !keyAllowed && !isExempt(allow, normPath, declName, enumHit.typeKey, v09)) {
              emitDiag(
                diags,
                'W526',
                filePath,
                normPath,
                sf,
                decl.name,
                declName,
                enumHit.typeKey,
                enumHit.area,
                `Handwritten Record mapping table "${declName}" covers all ${objInfo.keys.length} members of "${enumHit.typeKey}" without importing its generated companion.`,
                memberMode,
                true,
              );
            }
          }
        }
      }
    }

    if (memberMode !== 'clone_mode_off' && ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.body !== undefined) {
      const fnName = stmt.name.text;
      const latOp = matchLatticeHelperFn(fnName, stmt, sf, v09);
      if (latOp !== undefined && !hasCompanionImport(latOp, info) && !isExempt(allow, normPath, fnName, latOp.typeKey, v09)) {
        emitDiag(
          diags,
          'W526',
          filePath,
          normPath,
          sf,
          stmt.name,
          fnName,
          latOp.typeKey,
          latOp.area,
          `Handwritten lattice helper "${fnName}" duplicates generated companion operations for "${latOp.typeKey}". Import and reuse the generated companion.`,
          memberMode,
          false,
        );
      }
      const paramTypes = collectParamTypeNames(stmt);
      for (const bodyStmt of stmt.body.statements) {
        if (!ts.isSwitchStatement(bodyStmt)) continue;
        const switchInfo = extractSwitchInfo(bodyStmt);
        if (switchInfo === null) continue;
        const scrutineeType = ts.isIdentifier(bodyStmt.expression) ? paramTypes.get(bodyStmt.expression.text) : undefined;
        const matches = v09.finiteByMembership.get(membershipKey(switchInfo.cases)) ?? [];
        const hit = matches.find(c => !hasCompanionImport(c, info) && switchInfo.cases.length >= DEFAULT_CONTRACT_MIN_MEMBERS);
        if (hit !== undefined && !isExempt(allow, normPath, fnName, hit.typeKey, v09)) {
          const isLatRank = switchInfo.allReturnInt && hit.kind === 'lattice';
          const allowedByParam = scrutineeType !== undefined && isContractDuplicateAllowed(allow, normPath, scrutineeType, hit.typeKey);
          const importedByParam = !isLatRank && hasTypeImport(hit, imported, scrutineeType);
          if (!allowedByParam && !importedByParam) {
            emitDiag(
              diags,
              'W526',
              filePath,
              normPath,
              sf,
              bodyStmt.expression,
              fnName,
              hit.typeKey,
              hit.area,
              isLatRank
                ? `Handwritten switch rank function "${fnName}" duplicates generated ordinal companion for "${hit.typeKey}".`
                : `Handwritten switch mapping in "${fnName}" covers all ${switchInfo.cases.length} members of "${hit.typeKey}" without importing its generated companion.`,
              memberMode,
              !isLatRank,
            );
          }
          continue;
        }
        const unionHit =
          switchInfo.cases.length >= 2 && ts.isPropertyAccessExpression(bodyStmt.expression)
            ? matchUnion(fnName, bodyStmt.expression.name.text, switchInfo.cases, v09)
            : undefined;
        if (unionHit !== undefined && !isExempt(allow, normPath, fnName, unionHit.typeKey, v09)) {
          emitDiag(
            diags,
            'W526',
            filePath,
            normPath,
            sf,
            bodyStmt.expression,
            fnName,
            unionHit.typeKey,
            unionHit.area,
            `Handwritten switch mapping in "${fnName}" covers all ${switchInfo.cases.length} variants of tagged union "${unionHit.typeKey}".`,
            memberMode,
            true,
          );
        }
      }
    }
  }
}
