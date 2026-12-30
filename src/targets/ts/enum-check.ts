import ts from 'typescript';
import { resolveEnumBranchAllowFolders } from '../../core/config-boundaries-ergonomics.ts';
import { extractRawCodecOpts, mergeCodecOptions, parseAstCodecOpts, resolveWireMemberName } from '../../core/config-codec.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { isExternalArea } from '../../core/env.ts';
import { matchesOwnedPathPattern, toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { clauseMatchesTsFamilyTarget, type TsFamilyTargetFlavor } from './target-match.ts';
import { enumBranchAllowed } from './canon_typescript.rules.canon.ts';
import { spanFromTsNode, unwrapTsExpr, type TsTargetWorkspace } from './ts-program.ts';

interface OwnedEnumEntry {
  readonly areaName: string;
  readonly enumName: string;
  readonly members: ReadonlySet<string>;
  readonly allowedPrefixes: readonly string[];
}

function buildOwnedEnums(
  ctx: TargetAnalysisContext,
  prefixesByArea: ReadonlyMap<string, readonly string[]>,
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): readonly OwnedEnumEntry[] {
  const { program, config } = ctx;
  const ownedEnums: OwnedEnumEntry[] = [];
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    if (area.ownsEnums.size === 0) continue;
    const allowedPrefixes = prefixesByArea.get(area.areaName) ?? [];
    const areaCodec = parseAstCodecOpts(extractRawCodecOpts(area.header.clauses.find(c => c.kind === 'codec')));
    for (const enumName of area.ownsEnums) {
      const t = area.types.get(enumName);
      if (t !== undefined && t.semType.kind === 'enum') {
        const schemaClause = area.header.clauses.find(
          c => c.kind === 'binds_schema' && c.target.name.name === enumName && clauseMatchesTsFamilyTarget(c.forTarget?.name, targetFlavor),
        );
        const schemaCodec = parseAstCodecOpts(extractRawCodecOpts(schemaClause));
        const codecOpts = mergeCodecOptions(config.codec, areaCodec, schemaCodec);
        ownedEnums.push({
          areaName: area.areaName,
          enumName,
          members: new Set(t.semType.members.map(m => resolveWireMemberName(m, codecOpts))),
          allowedPrefixes,
        });
      }
    }
  }
  return ownedEnums;
}

function toSnakeWords(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function identMentionsEnum(expr: ts.Expression, enumName: string): boolean {
  const cur = unwrapTsExpr(expr);
  const targetSnake = toSnakeWords(enumName);
  const targetCompact = enumName.toLowerCase();
  if (ts.isIdentifier(cur)) {
    const norm = toSnakeWords(cur.text);
    return norm === targetSnake || norm.endsWith(`_${targetSnake}`) || cur.text.toLowerCase() === targetCompact;
  }
  if (ts.isPropertyAccessExpression(cur)) {
    const prop = toSnakeWords(cur.name.text);
    return prop === targetSnake || prop.endsWith(`_${targetSnake}`);
  }
  return false;
}

function typeRefMentionsEnum(typeNode: ts.TypeNode | undefined, enumName: string, checker?: ts.TypeChecker): boolean {
  if (typeNode === undefined) return false;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (ts.isTypeReferenceNode(n)) {
      if (ts.isIdentifier(n.typeName)) {
        if (n.typeName.text === enumName) {
          found = true;
          return;
        }
        const sym = checker?.getSymbolAtLocation(n.typeName);
        if (sym?.declarations?.some(d => ts.isImportSpecifier(d) && (d.propertyName?.text ?? d.name.text) === enumName)) {
          found = true;
          return;
        }
      }
      if (ts.isQualifiedName(n.typeName) && n.typeName.right.text === enumName) {
        found = true;
        return;
      }
    }
    if (!found) ts.forEachChild(n, visit);
  };
  visit(typeNode);
  return found;
}

/**
 * Checks whether a resolved `ts.Type` references an owned Canon enum (by enum/alias
 * symbol name, enum-literal parent, or exhaustive union of the enum's string members).
 */
export function typeMentionsOwnedEnum(
  type: ts.Type | undefined,
  checker: ts.TypeChecker,
  enumName: string,
  ownedMembers: ReadonlySet<string>,
  seen: Set<ts.Type> = new Set(),
): boolean {
  if (type === undefined || seen.has(type)) return false;
  seen.add(type);

  const ignoredFlags = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void;
  if ((type.flags & ignoredFlags) !== 0) return false;

  const sym = type.getSymbol();
  if (sym !== undefined && sym.name === enumName) return true;
  if (type.aliasSymbol !== undefined && type.aliasSymbol.name === enumName) return true;

  if ((type.flags & ts.TypeFlags.EnumLiteral) !== 0) {
    if (checker.typeToString(type).startsWith(`${enumName}.`)) return true;
  }

  if (type.isUnion()) {
    const nonNullish: ts.Type[] = [];
    for (const part of type.types) {
      if ((part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0) continue;
      if (typeMentionsOwnedEnum(part, checker, enumName, ownedMembers, seen)) return true;
      nonNullish.push(part);
    }
    if (nonNullish.length >= 2 && nonNullish.length === ownedMembers.size) {
      const litValues = new Set<string>();
      let allMatch = true;
      for (const part of nonNullish) {
        if (part.isStringLiteral() && ownedMembers.has(part.value)) {
          litValues.add(part.value);
        } else {
          allMatch = false;
          break;
        }
      }
      if (allMatch && litValues.size === ownedMembers.size) return true;
    }
  }

  if (type.isIntersection()) {
    return type.types.some(part => typeMentionsOwnedEnum(part, checker, enumName, ownedMembers, seen));
  }

  return false;
}

function exprReferencesEnumTarget(expr: ts.Expression, enumName: string, checker: ts.TypeChecker): boolean {
  const cur = unwrapTsExpr(expr);
  if (ts.isIdentifier(cur) && cur.text === enumName) return true;
  const sym = checker.getSymbolAtLocation(cur);
  if (sym === undefined) return false;
  if (sym.name === enumName) return true;
  if ((sym.flags & ts.SymbolFlags.Alias) !== 0 && checker.getAliasedSymbol(sym).name === enumName) {
    return true;
  }
  return sym.declarations?.some(d => ts.isImportSpecifier(d) && (d.propertyName?.text ?? d.name.text) === enumName) ?? false;
}

function exprMentionsOwnedEnum(expr: ts.Expression, owned: OwnedEnumEntry, checker: ts.TypeChecker): boolean {
  const cur = unwrapTsExpr(expr);
  const exprType = checker.getTypeAtLocation(cur);
  if (typeMentionsOwnedEnum(exprType, checker, owned.enumName, owned.members)) {
    return true;
  }
  if (ts.isIdentifier(cur) || ts.isPropertyAccessExpression(cur)) {
    const sym = checker.getSymbolAtLocation(cur);
    const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
    if (sym !== undefined && decl !== undefined) {
      const declType = checker.getTypeOfSymbolAtLocation(sym, decl);
      if (typeMentionsOwnedEnum(declType, checker, owned.enumName, owned.members)) {
        return true;
      }
      if (
        (ts.isParameter(decl) || ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl) || ts.isPropertySignature(decl)) &&
        typeRefMentionsEnum(decl.type, owned.enumName, checker)
      ) {
        return true;
      }
      if (
        ts.isVariableDeclaration(decl) &&
        decl.initializer !== undefined &&
        ts.isPropertyAccessExpression(decl.initializer) &&
        exprReferencesEnumTarget(decl.initializer.expression, owned.enumName, checker)
      ) {
        return true;
      }
    }
  }
  return identMentionsEnum(cur, owned.enumName);
}

const EQUALITY_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

function checkFileAgainstOwnedEnum(
  filePath: string,
  sf: ts.SourceFile,
  owned: OwnedEnumEntry,
  checker: ts.TypeChecker,
  diags: Diagnostic[],
): void {
  const emittedOffsets = new Set<number>();

  const emitEnumDiag = (node: ts.Node, memberText: string) => {
    const start = node.getStart(sf, false);
    if (emittedOffsets.has(start)) return;
    emittedOffsets.add(start);
    diags.push(
      makeDiagnostic(
        'E505',
        filePath,
        spanFromTsNode(sf, node),
        `Foreign branching on owned enum "${owned.areaName}::${owned.enumName}" (${memberText}) outside area "${owned.areaName}".`,
        { severity: 'error', area: owned.areaName },
      ),
    );
  };

  const visit = (node: ts.Node): void => {
    // 1. Direct or aliased EnumName.Member access (e.g. RouteKind.direct, RK.direct)
    if (ts.isPropertyAccessExpression(node) && owned.members.has(node.name.text)) {
      if (
        exprReferencesEnumTarget(node.expression, owned.enumName, checker) ||
        typeMentionsOwnedEnum(checker.getTypeAtLocation(node), checker, owned.enumName, owned.members)
      ) {
        emitEnumDiag(node, node.name.text);
      }
    }

    // 2. Switch statement with typed/named discriminant or full owned-enum string match
    if (ts.isSwitchStatement(node)) {
      const matchedCases: { node: ts.CaseClause; value: string }[] = [];
      let totalStringCases = 0;
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
          totalStringCases += 1;
          if (owned.members.has(clause.expression.text)) {
            matchedCases.push({ node: clause, value: clause.expression.text });
          }
        }
      }
      const discrimMentionsEnum = exprMentionsOwnedEnum(node.expression, owned, checker);
      const distinctMatched = new Set(matchedCases.map(mc => mc.value)).size;
      const shouldFlag = discrimMentionsEnum
        ? matchedCases.length >= 1
        : totalStringCases > 0 &&
          matchedCases.length === totalStringCases &&
          distinctMatched >= 3 &&
          distinctMatched === owned.members.size;
      if (shouldFlag) {
        for (const mc of matchedCases) {
          emitEnumDiag(mc.node.expression, `"${mc.value}"`);
        }
      }
    }

    // 3. Equality comparison against owned enum literal when operand is typed/named as the enum
    if (ts.isBinaryExpression(node) && EQUALITY_OPS.has(node.operatorToken.kind)) {
      const checkPair = (strNode: ts.StringLiteral, other: ts.Expression) => {
        if (!owned.members.has(strNode.text)) return;
        if (exprMentionsOwnedEnum(other, owned, checker)) {
          emitEnumDiag(node, `"${strNode.text}"`);
        }
      };
      if (ts.isStringLiteral(node.left)) checkPair(node.left, node.right);
      else if (ts.isStringLiteral(node.right)) checkPair(node.right, node.left);
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/** Checks all source files for foreign branching (`E505`) on Canon `owns enum` types. */
export function checkOwnedEnumBranching(
  ctx: TargetAnalysisContext,
  ws: TsTargetWorkspace,
  prefixesByArea: ReadonlyMap<string, readonly string[]>,
  diags: Diagnostic[],
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): void {
  const ownedEnums = buildOwnedEnums(ctx, prefixesByArea, targetFlavor);
  if (ownedEnums.length === 0) return;

  const allowRules = (ctx.config.boundaries.enum_branch_allow ?? []).map(r => ({
    ...r,
    resolvedFolders: resolveEnumBranchAllowFolders(r, ctx.program, ctx.config),
  }));
  for (const [normPath, sf] of ws.sourceFiles.entries()) {
    const clean = toPosixPath(normPath);
    for (const owned of ownedEnums) {
      const isInOwningArea = owned.allowedPrefixes.length > 0 && owned.allowedPrefixes.some(p => matchesOwnedPathPattern(clean, p));
      const matchingAllow = allowRules.filter(r => r.enum === owned.enumName && (r.area === undefined || r.area === owned.areaName));
      const inAllowFolders = matchingAllow.some(r => r.resolvedFolders.some(p => matchesOwnedPathPattern(clean, p)));
      const inAllowExcept =
        matchingAllow.length > 0 &&
        matchingAllow
          .filter(r => r.resolvedFolders.some(p => matchesOwnedPathPattern(clean, p)))
          .every(r => r.except.some(p => matchesOwnedPathPattern(clean, p)));
      if (!enumBranchAllowed(isInOwningArea, inAllowFolders, inAllowExcept)) {
        checkFileAgainstOwnedEnum(normPath, sf, owned, ws.checker, diags);
      }
    }
  }
}
