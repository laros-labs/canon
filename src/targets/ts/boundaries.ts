import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, isAbsolute, posix as pathPosix, relative, resolve as resolveFsPath } from 'node:path';
import ts from 'typescript';
import {
  makeDiagnostic,
  makeSpan,
  type Diagnostic,
  type DiagnosticCode,
  type Span,
} from '../../core/diagnostics.ts';
import type { AreaEnv } from '../../core/env.ts';
import type { SourceFileInput, TargetAnalysisContext } from '../../core/target.ts';
import type { SemType } from '../../core/types.ts';

interface OwnedFolderEntry {
  readonly prefix: string;
  readonly areaName: string;
}

interface OwnedEnumEntry {
  readonly areaName: string;
  readonly enumName: string;
  readonly members: ReadonlySet<string>;
  readonly membersList: readonly string[];
  readonly allowedPrefixes: readonly string[];
}

function toPosixPath(p: string): string {
  return p.replaceAll('\\', '/').replace(/^\.\//, '');
}

function normalizeFolderPrefix(raw: string): string {
  let clean = toPosixPath(raw).replace(/\/+$/, '');
  if (clean === '.' || clean === '') return '';
  return `${clean}/`;
}

function matchesFolderPrefix(filePath: string, folder: string): boolean {
  const cleanFile = toPosixPath(filePath);
  const cleanFolder = toPosixPath(folder).replace(/\/+$/, '');
  if (cleanFolder === '' || cleanFolder === '.') return true;
  return cleanFile === cleanFolder || cleanFile.startsWith(`${cleanFolder}/`);
}

function spanFromTsNode(sf: ts.SourceFile, node: ts.Node): Span {
  const startOffset = node.getStart(sf, false);
  const endOffset = node.getEnd();
  const startLc = ts.getLineAndCharacterOfPosition(sf, startOffset);
  const endLc = ts.getLineAndCharacterOfPosition(sf, endOffset);
  return makeSpan(
    { line: startLc.line + 1, col: startLc.character + 1, offset: startOffset },
    { line: endLc.line + 1, col: endLc.character + 1, offset: endOffset },
  );
}

function resolveRelativeImport(importerPath: string, specifier: string): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const dir = pathPosix.dirname(toPosixPath(importerPath));
  const joined = pathPosix.normalize(pathPosix.join(dir, specifier));
  return joined.startsWith('../') ? null : toPosixPath(joined);
}

function resolveImportCandidates(baseTarget: string): string[] {
  const clean = toPosixPath(baseTarget);
  const candidates = [clean];
  const jsMatch = /\.(mjs|cjs|jsx|js)$/.exec(clean);
  if (jsMatch !== null) {
    const stem = clean.slice(0, -jsMatch[0].length);
    const extMap: Record<string, string> = {
      '.js': '.ts',
      '.jsx': '.tsx',
      '.mjs': '.mts',
      '.cjs': '.cts',
    };
    const mapped = extMap[jsMatch[0]];
    if (mapped !== undefined) {
      candidates.push(`${stem}${mapped}`);
    }
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (!/\.(ts|tsx|mts|cts|json)$/.test(clean)) {
    candidates.push(
      `${clean}.ts`,
      `${clean}.tsx`,
      `${clean}.mts`,
      `${clean}.cts`,
      `${clean}/index.ts`,
      `${clean}/index.tsx`,
    );
  }
  return candidates;
}

const NODE_BUILTIN_MODULES = new Set(
  builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : m)),
);

function matchRawPackagePattern(specifier: string, pattern: string): boolean {
  if (!pattern.includes('*')) {
    return specifier === pattern || specifier.startsWith(`${pattern}/`);
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`).test(specifier);
}

function matchesPackagePattern(specifier: string, pattern: string): boolean {
  if (matchRawPackagePattern(specifier, pattern)) {
    return true;
  }
  const specBare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
  if (!NODE_BUILTIN_MODULES.has(specBare)) {
    return false;
  }
  const patBare = pattern.startsWith('node:') ? pattern.slice(5) : pattern;
  return matchRawPackagePattern(specBare, patBare);
}

function buildOwnedFolders(ctx: TargetAnalysisContext): {
  readonly entries: readonly OwnedFolderEntry[];
  readonly prefixesByArea: ReadonlyMap<string, readonly string[]>;
  readonly allowedImportsByArea: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const entries: OwnedFolderEntry[] = [];
  const prefixesByArea = new Map<string, string[]>();
  const allowedImportsByArea = new Map<string, Set<string>>();

  const addPrefix = (areaName: string, rawPrefix: string) => {
    const prefix = normalizeFolderPrefix(rawPrefix);
    entries.push({ prefix, areaName });
    const list = prefixesByArea.get(areaName) ?? [];
    if (!list.includes(prefix)) {
      list.push(prefix);
      prefixesByArea.set(areaName, list);
    }
  };

  for (const area of ctx.program.areaOrder) {
    const allowed = new Set<string>([area.areaName]);
    if (area.importsOnly !== null) {
      for (const target of area.importsOnly) allowed.add(target);
    }
    for (const clause of area.header.clauses) {
      if (clause.kind === 'owns_code') {
        for (const p of clause.paths) addPrefix(area.areaName, p.value);
      } else if (clause.kind === 'imports_code') {
        for (const a of clause.areas) allowed.add(a.name);
      }
    }
    const extraCode = ctx.config.code_areas[area.areaName];
    if (extraCode !== undefined) {
      for (const p of extraCode) addPrefix(area.areaName, p);
    }
    allowedImportsByArea.set(area.areaName, allowed);
  }

  for (const [codeAreaName, paths] of Object.entries(ctx.config.code_areas)) {
    if (!ctx.program.areas.has(codeAreaName)) {
      for (const p of paths) addPrefix(codeAreaName, p);
    }
  }

  // Sort longest prefix first so nested areas win over broader parent folders.
  entries.sort((a, b) => b.prefix.length - a.prefix.length);
  return { entries, prefixesByArea, allowedImportsByArea };
}

function findOwningArea(filePath: string, entries: readonly OwnedFolderEntry[]): string | undefined {
  const clean = toPosixPath(filePath);
  for (const entry of entries) {
    if (entry.prefix === '' || matchesFolderPrefix(clean, entry.prefix)) {
      return entry.areaName;
    }
  }
  return undefined;
}

function findImportedArea(
  resolvedRel: string,
  entries: readonly OwnedFolderEntry[],
  fileMap: ReadonlyMap<string, SourceFileInput>,
): string | undefined {
  const clean = toPosixPath(resolvedRel);
  for (const cand of resolveImportCandidates(clean)) {
    if (fileMap.has(cand)) {
      return findOwningArea(cand, entries);
    }
  }
  return findOwningArea(clean, entries);
}

function getDottedChain(expr: ts.Expression): string | null {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  if (ts.isIdentifier(cur)) return cur.text;
  if (ts.isPropertyAccessExpression(cur)) {
    const left = getDottedChain(cur.expression);
    return left !== null ? `${left}.${cur.name.text}` : null;
  }
  return null;
}

function collectModuleSpecifiers(
  sf: ts.SourceFile,
): readonly {
  readonly specifier: string;
  readonly node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral;
}[] {
  const out: {
    specifier: string;
    node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral;
  }[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      (ts.isStringLiteral(node.moduleSpecifier) || ts.isNoSubstitutionTemplateLiteral(node.moduleSpecifier))
    ) {
      out.push({ specifier: node.moduleSpecifier.text, node: node.moduleSpecifier });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      (ts.isStringLiteral(node.moduleSpecifier) || ts.isNoSubstitutionTemplateLiteral(node.moduleSpecifier))
    ) {
      out.push({ specifier: node.moduleSpecifier.text, node: node.moduleSpecifier });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      (ts.isStringLiteral(node.moduleReference.expression) ||
        ts.isNoSubstitutionTemplateLiteral(node.moduleReference.expression))
    ) {
      out.push({
        specifier: node.moduleReference.expression.text,
        node: node.moduleReference.expression,
      });
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      (ts.isStringLiteral(node.arguments[0]!) ||
        ts.isNoSubstitutionTemplateLiteral(node.arguments[0]!)) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword)
    ) {
      out.push({ specifier: node.arguments[0]!.text, node: node.arguments[0]! });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      (ts.isStringLiteral(node.argument.literal) ||
        ts.isNoSubstitutionTemplateLiteral(node.argument.literal))
    ) {
      out.push({ specifier: node.argument.literal.text, node: node.argument.literal });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function buildOwnedEnums(
  program: TargetAnalysisContext['program'],
  prefixesByArea: ReadonlyMap<string, readonly string[]>,
): readonly OwnedEnumEntry[] {
  const ownedEnums: OwnedEnumEntry[] = [];
  for (const area of program.areaOrder) {
    if (area.ownsEnums.size === 0) continue;
    const allowedPrefixes = prefixesByArea.get(area.areaName) ?? [];
    for (const enumName of area.ownsEnums) {
      const t = area.types.get(enumName);
      if (t !== undefined && t.semType.kind === 'enum') {
        ownedEnums.push({
          areaName: area.areaName,
          enumName,
          members: new Set(t.semType.members),
          membersList: t.semType.members,
          allowedPrefixes,
        });
      }
    }
  }
  return ownedEnums;
}

function toSnakeWords(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

function identMentionsEnum(expr: ts.Expression, enumName: string): boolean {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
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

function typeRefMentionsEnum(typeNode: ts.TypeNode | undefined, enumName: string): boolean {
  if (typeNode === undefined) return false;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (ts.isTypeReferenceNode(n)) {
      if (ts.isIdentifier(n.typeName) && n.typeName.text === enumName) {
        found = true;
        return;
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

function collectTypedEnumVars(sf: ts.SourceFile, enumName: string): Set<string> {
  const vars = new Set<string>();
  const visit = (node: ts.Node): void => {
    if ((ts.isParameter(node) || ts.isVariableDeclaration(node)) && ts.isIdentifier(node.name)) {
      if (typeRefMentionsEnum(node.type, enumName)) {
        vars.add(node.name.text);
      }
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer !== undefined &&
        ts.isPropertyAccessExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === enumName
      ) {
        vars.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return vars;
}

function exprMentionsOwnedEnum(
  expr: ts.Expression,
  enumName: string,
  typedEnumVars: ReadonlySet<string>,
): boolean {
  const cur = unwrapTsExpr(expr);
  if (ts.isIdentifier(cur) && typedEnumVars.has(cur.text)) {
    return true;
  }
  return identMentionsEnum(cur, enumName);
}

function checkOwnedEnumBranching(
  filePath: string,
  sf: ts.SourceFile,
  ownedEnums: readonly OwnedEnumEntry[],
  diags: Diagnostic[],
): void {
  const clean = toPosixPath(filePath);
  for (const owned of ownedEnums) {
    const isInOwningArea =
      owned.allowedPrefixes.length > 0 &&
      owned.allowedPrefixes.some((p) => matchesFolderPrefix(clean, p));
    if (isInOwningArea) continue;

    const typedEnumVars = collectTypedEnumVars(sf, owned.enumName);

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
      // 1. Direct EnumName.Member access (e.g. Route.Private)
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === owned.enumName &&
        owned.members.has(node.name.text)
      ) {
        emitEnumDiag(node, node.name.text);
      }

      // 2. Switch statement with multiple owned enum string members or typed/named discriminant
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
        const discrimMentionsEnum = exprMentionsOwnedEnum(
          node.expression,
          owned.enumName,
          typedEnumVars,
        );
        const distinctMatched = new Set(matchedCases.map((mc) => mc.value)).size;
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

      // 3. Binary comparison against owned enum literal when operand is typed/named as the enum
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
      ) {
        const checkPair = (strNode: ts.StringLiteral, other: ts.Expression) => {
          if (!owned.members.has(strNode.text)) return;
          if (exprMentionsOwnedEnum(other, owned.enumName, typedEnumVars)) {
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
}

function isPathEscaping(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || isAbsolute(rel) || /^[A-Za-z]:/.test(rel);
}

function loadBoundModuleFile(
  moduleSpec: string,
  areaFile: string,
  workspaceRoot: string,
  fileMap: ReadonlyMap<string, SourceFileInput>,
): SourceFileInput | null {
  const absRoot = resolveFsPath(workspaceRoot);
  let baseSpec = toPosixPath(moduleSpec);
  if (isAbsolute(moduleSpec) || /^[A-Za-z]:/.test(moduleSpec)) {
    const rel = toPosixPath(relative(absRoot, moduleSpec));
    if (isPathEscaping(rel)) {
      return null;
    }
    baseSpec = rel;
  } else if (moduleSpec.startsWith('./') || moduleSpec.startsWith('../')) {
    let areaRel = toPosixPath(areaFile);
    if (isAbsolute(areaFile) || /^[A-Za-z]:/.test(areaFile)) {
      const rel = toPosixPath(relative(absRoot, areaFile));
      if (isPathEscaping(rel)) {
        return null;
      }
      areaRel = rel;
    }
    const areaDir = pathPosix.dirname(areaRel);
    const joined = pathPosix.normalize(pathPosix.join(areaDir === '.' ? '' : areaDir, moduleSpec));
    if (isPathEscaping(joined)) {
      return null;
    }
    baseSpec = toPosixPath(joined);
  }
  const candidates = resolveImportCandidates(baseSpec);
  for (const cand of candidates) {
    const found = fileMap.get(cand);
    if (found !== undefined) return found;
  }
  for (const cand of candidates) {
    const abs = resolveFsPath(absRoot, cand);
    const relToRoot = toPosixPath(relative(absRoot, abs));
    if (isPathEscaping(relToRoot)) {
      continue;
    }
    if (existsSync(abs)) {
      try {
        return { path: cand, content: readFileSync(abs, 'utf8') };
      } catch {
        return null;
      }
    }
  }
  return null;
}

function unwrapTsExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur)) cur = cur.expression;
    else if (ts.isSatisfiesExpression(cur)) cur = cur.expression;
    else if (ts.isTypeAssertionExpression(cur)) cur = cur.expression;
    else if (ts.isNonNullExpression(cur)) cur = cur.expression;
    else return cur;
  }
}

interface InspectedExport {
  readonly found: boolean;
  readonly initializer?: ts.Expression;
  readonly localInits: ReadonlyMap<string, ts.Expression>;
}

function inspectBoundExport(
  sf: ts.SourceFile,
  filePath: string,
  exportName: string,
  workspaceRoot: string,
  fileMap: ReadonlyMap<string, SourceFileInput>,
  parsedCache: Map<string, ts.SourceFile>,
  visited: Set<string>,
): InspectedExport {
  const normFile = toPosixPath(filePath);
  if (visited.has(normFile)) {
    return { found: false, localInits: new Map() };
  }
  visited.add(normFile);

  let found = false;
  let initializer: ts.Expression | undefined;
  let localName = exportName;
  const localInits = new Map<string, ts.Expression>();
  const namedReexports: { readonly moduleSpec: string; readonly importedName: string }[] = [];
  const starReexports: string[] = [];

  for (const stmt of sf.statements) {
    const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExported =
      modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer !== undefined) {
          localInits.set(decl.name.text, decl.initializer);
        }
        if (isExported && ts.isIdentifier(decl.name) && decl.name.text === exportName) {
          found = true;
          initializer = decl.initializer;
        }
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      isExported &&
      stmt.name?.text === exportName
    ) {
      found = true;
    } else if (ts.isExportDeclaration(stmt)) {
      const modSpec =
        stmt.moduleSpecifier !== undefined &&
        (ts.isStringLiteral(stmt.moduleSpecifier) ||
          ts.isNoSubstitutionTemplateLiteral(stmt.moduleSpecifier))
          ? stmt.moduleSpecifier.text
          : undefined;
      if (stmt.exportClause === undefined) {
        if (modSpec !== undefined) {
          starReexports.push(modSpec);
        }
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.name.text === exportName) {
            const origName = spec.propertyName?.text ?? spec.name.text;
            if (modSpec !== undefined) {
              namedReexports.push({ moduleSpec: modSpec, importedName: origName });
            } else {
              found = true;
              localName = origName;
            }
          }
        }
      }
    }
  }

  if (found) {
    if (initializer === undefined) {
      initializer = localInits.get(localName);
    }
    return {
      found: true,
      ...(initializer !== undefined ? { initializer } : {}),
      localInits,
    };
  }

  const follow = (modSpec: string, targetName: string): InspectedExport | null => {
    const subFile = loadBoundModuleFile(modSpec, normFile, workspaceRoot, fileMap);
    if (subFile === null) return null;
    const subPath = toPosixPath(subFile.path);
    let subSf = parsedCache.get(subPath);
    if (subSf === undefined) {
      subSf = ts.createSourceFile(subPath, subFile.content, ts.ScriptTarget.Latest, true);
      parsedCache.set(subPath, subSf);
    }
    const res = inspectBoundExport(
      subSf,
      subPath,
      targetName,
      workspaceRoot,
      fileMap,
      parsedCache,
      visited,
    );
    return res.found ? res : null;
  };

  for (const re of namedReexports) {
    const res = follow(re.moduleSpec, re.importedName);
    if (res !== null) return res;
  }
  for (const modSpec of starReexports) {
    const res = follow(modSpec, exportName);
    if (res !== null) return res;
  }

  return { found: false, localInits };
}

const ZOD_PASSTHROUGH_METHODS = new Set([
  'partial',
  'deepPartial',
  'required',
  'readonly',
  'describe',
  'strict',
  'passthrough',
  'strip',
  'brand',
  'refine',
  'superRefine',
]);

function extractObjectLiteralKeys(obj: ts.ObjectLiteralExpression): Set<string> {
  const fields = new Set<string>();
  for (const prop of obj.properties) {
    if (
      (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) &&
      ts.isIdentifier(prop.name)
    ) {
      fields.add(prop.name.text);
    } else if (ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.name)) {
      fields.add(prop.name.text);
    }
  }
  return fields;
}

function extractTruthyBooleanKeys(obj: ts.ObjectLiteralExpression): Set<string> | null {
  const keys = new Set<string>();
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) return null;
    let key: string;
    if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) {
      key = prop.name.text;
    } else {
      return null;
    }
    const val = unwrapTsExpr(prop.initializer);
    if (val.kind === ts.SyntaxKind.TrueKeyword) {
      keys.add(key);
    } else if (val.kind !== ts.SyntaxKind.FalseKeyword) {
      return null;
    }
  }
  return keys;
}

function evalZodEnumMembers(
  expr: ts.Expression,
  localInits: ReadonlyMap<string, ts.Expression>,
  visitedVars: Set<string>,
): string[] | null {
  const cur = unwrapTsExpr(expr);
  if (ts.isIdentifier(cur)) {
    if (visitedVars.has(cur.text)) return null;
    const init = localInits.get(cur.text);
    if (init === undefined) return null;
    const nextVisited = new Set(visitedVars);
    nextVisited.add(cur.text);
    return evalZodEnumMembers(init, localInits, nextVisited);
  }
  if (!ts.isCallExpression(cur) || !ts.isPropertyAccessExpression(cur.expression)) {
    return null;
  }
  const callee = getDottedChain(cur.expression);
  if (callee === 'z.enum') {
    const rawArg = cur.arguments[0];
    if (rawArg === undefined) return null;
    let arg = unwrapTsExpr(rawArg);
    if (ts.isIdentifier(arg)) {
      const init = localInits.get(arg.text);
      if (init === undefined) return null;
      arg = unwrapTsExpr(init);
    }
    if (!ts.isArrayLiteralExpression(arg)) return null;
    const tsMembers: string[] = [];
    for (const elem of arg.elements) {
      const inner = ts.isExpression(elem) ? unwrapTsExpr(elem) : elem;
      if (ts.isStringLiteral(inner)) tsMembers.push(inner.text);
    }
    return tsMembers;
  }
  if (ZOD_PASSTHROUGH_METHODS.has(cur.expression.name.text)) {
    return evalZodEnumMembers(cur.expression.expression, localInits, visitedVars);
  }
  return null;
}

function evalZodObjectFields(
  expr: ts.Expression,
  localInits: ReadonlyMap<string, ts.Expression>,
  visitedVars: Set<string>,
): Set<string> | null {
  const cur = unwrapTsExpr(expr);
  if (ts.isIdentifier(cur)) {
    if (visitedVars.has(cur.text)) return null;
    const init = localInits.get(cur.text);
    if (init === undefined) return null;
    const nextVisited = new Set(visitedVars);
    nextVisited.add(cur.text);
    return evalZodObjectFields(init, localInits, nextVisited);
  }
  if (!ts.isCallExpression(cur) || !ts.isPropertyAccessExpression(cur.expression)) {
    return null;
  }
  const callee = getDottedChain(cur.expression);
  if (callee === 'z.object') {
    const rawArg = cur.arguments[0];
    if (rawArg === undefined) return null;
    const arg = unwrapTsExpr(rawArg);
    if (!ts.isObjectLiteralExpression(arg)) return null;
    return extractObjectLiteralKeys(arg);
  }
  const method = cur.expression.name.text;
  const baseFields = evalZodObjectFields(cur.expression.expression, localInits, visitedVars);
  if (baseFields === null) return null;

  if (method === 'extend') {
    const rawArg = cur.arguments[0];
    if (rawArg === undefined) return null;
    const arg = unwrapTsExpr(rawArg);
    if (!ts.isObjectLiteralExpression(arg)) return null;
    const next = new Set(baseFields);
    for (const k of extractObjectLiteralKeys(arg)) next.add(k);
    return next;
  }
  if (method === 'merge') {
    const rawArg = cur.arguments[0];
    if (rawArg === undefined) return null;
    const otherFields = evalZodObjectFields(rawArg, localInits, visitedVars);
    if (otherFields === null) return null;
    const next = new Set(baseFields);
    for (const k of otherFields) next.add(k);
    return next;
  }
  if (method === 'pick') {
    const rawArg = cur.arguments[0];
    if (rawArg === undefined) return null;
    const arg = unwrapTsExpr(rawArg);
    if (!ts.isObjectLiteralExpression(arg)) return null;
    const picked = extractTruthyBooleanKeys(arg);
    if (picked === null) return null;
    const next = new Set<string>();
    for (const k of baseFields) {
      if (picked.has(k)) next.add(k);
    }
    return next;
  }
  if (method === 'omit') {
    const rawArg = cur.arguments[0];
    if (rawArg === undefined) return null;
    const arg = unwrapTsExpr(rawArg);
    if (!ts.isObjectLiteralExpression(arg)) return null;
    const omitted = extractTruthyBooleanKeys(arg);
    if (omitted === null) return null;
    const next = new Set(baseFields);
    for (const k of omitted) next.delete(k);
    return next;
  }
  if (ZOD_PASSTHROUGH_METHODS.has(method)) {
    return baseFields;
  }
  return null;
}

function checkZodShape(
  area: AreaEnv,
  targetName: string,
  semType: SemType,
  initExpr: ts.Expression,
  localInits: ReadonlyMap<string, ts.Expression>,
  span: Span,
  diags: Diagnostic[],
): void {
  if (semType.kind === 'enum') {
    const tsMembers = evalZodEnumMembers(initExpr, localInits, new Set());
    if (tsMembers === null) return;
    const missing = semType.members.filter((m) => !tsMembers.includes(m));
    const extra = tsMembers.filter((m) => !semType.members.includes(m));
    if (missing.length > 0 || extra.length > 0) {
      diags.push(
        makeDiagnostic(
          'E502',
          area.file,
          span,
          `Zod schema for "${area.areaName}::${targetName}" mismatches Canon enum members` +
            (missing.length > 0 ? ` (missing: ${missing.join(', ')})` : '') +
            (extra.length > 0 ? ` (extra: ${extra.join(', ')})` : '') +
            '.',
          { severity: 'error', area: area.areaName },
        ),
      );
    }
  } else if (semType.kind === 'record') {
    const tsFields = evalZodObjectFields(initExpr, localInits, new Set());
    if (tsFields === null) return;
    const canonFields = [...semType.fields.keys()];
    const missing = canonFields.filter((f) => !tsFields.has(f));
    const extra = [...tsFields].filter((f) => !semType.fields.has(f));
    if (missing.length > 0 || extra.length > 0) {
      diags.push(
        makeDiagnostic(
          'E502',
          area.file,
          span,
          `Zod object schema for "${area.areaName}::${targetName}" mismatches Canon record fields` +
            (missing.length > 0 ? ` (missing: ${missing.join(', ')})` : '') +
            (extra.length > 0 ? ` (extra: ${extra.join(', ')})` : '') +
            '.',
          { severity: 'error', area: area.areaName },
        ),
      );
    }
  }
}

function checkBindsSchemas(
  ctx: TargetAnalysisContext,
  fileMap: ReadonlyMap<string, SourceFileInput>,
  parsedCache: Map<string, ts.SourceFile>,
  diags: Diagnostic[],
): void {
  for (const area of ctx.program.areaOrder) {
    for (const clause of area.header.clauses) {
      if (clause.kind !== 'binds_schema') continue;
      const modSpec = clause.endpoint.module.value;
      const exportName = clause.endpoint.exportName.name;
      const boundFile = loadBoundModuleFile(modSpec, area.file, ctx.workspaceRoot, fileMap);
      if (boundFile === null) {
        diags.push(
          makeDiagnostic(
            'E501',
            area.file,
            clause.endpoint.module.span,
            `Bound schema module "${modSpec}" not found for "${clause.target.name.name}".`,
            { severity: 'error', area: area.areaName },
          ),
        );
        continue;
      }
      const normPath = toPosixPath(boundFile.path);
      let sf = parsedCache.get(normPath);
      if (sf === undefined) {
        sf = ts.createSourceFile(normPath, boundFile.content, ts.ScriptTarget.Latest, true);
        parsedCache.set(normPath, sf);
      }
      const inspected = inspectBoundExport(
        sf,
        normPath,
        exportName,
        ctx.workspaceRoot,
        fileMap,
        parsedCache,
        new Set(),
      );
      if (!inspected.found) {
        diags.push(
          makeDiagnostic(
            'E501',
            area.file,
            clause.endpoint.exportName.span,
            `Bound export "${exportName}" not found in "${modSpec}".`,
            { severity: 'error', area: area.areaName },
          ),
        );
        continue;
      }
      const targetEntry = area.types.get(clause.target.name.name);
      if (targetEntry !== undefined && inspected.initializer !== undefined) {
        checkZodShape(
          area,
          clause.target.name.name,
          targetEntry.semType,
          inspected.initializer,
          inspected.localInits,
          clause.span,
          diags,
        );
      }
    }
  }
}

function addDiagWithDedup(
  seen: Set<string>,
  diags: Diagnostic[],
  code: DiagnosticCode,
  file: string,
  span: Span,
  message: string,
  area?: string,
): void {
  const key = `${code}:${file}:${span.start.offset}:${message}`;
  if (seen.has(key)) return;
  seen.add(key);
  diags.push(
    makeDiagnostic(code, file, span, message, area !== undefined ? { severity: 'error', area } : { severity: 'error' }),
  );
}

function createTsModuleResolver(
  ctx: TargetAnalysisContext,
  fileMap: ReadonlyMap<string, SourceFileInput>,
): ((importerRel: string, specifier: string) => string | null) | null {
  const absRoot = resolveFsPath(ctx.workspaceRoot);
  const tsconfigPath = resolveFsPath(absRoot, ctx.config.project.tsconfig);
  const inMemoryTsConfig = fileMap.get(toPosixPath(ctx.config.project.tsconfig));
  if (!existsSync(tsconfigPath) && inMemoryTsConfig === undefined) {
    return null;
  }

  const host: ts.ModuleResolutionHost = {
    fileExists: (fileName: string) => {
      const rel = toPosixPath(relative(absRoot, fileName));
      if (!rel.startsWith('..') && fileMap.has(rel)) return true;
      return ts.sys.fileExists(fileName);
    },
    readFile: (fileName: string) => {
      const rel = toPosixPath(relative(absRoot, fileName));
      if (!rel.startsWith('..')) {
        const mem = fileMap.get(rel);
        if (mem !== undefined) return mem.content;
      }
      return ts.sys.readFile(fileName);
    },
  };

  let rawJson: unknown;
  if (inMemoryTsConfig !== undefined) {
    const res = ts.parseConfigFileTextToJson(tsconfigPath, inMemoryTsConfig.content);
    if (res.error !== undefined) return null;
    rawJson = res.config;
  } else {
    const res = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (res.error !== undefined) return null;
    rawJson = res.config;
  }
  const parsed = ts.parseJsonConfigFileContent(
    rawJson,
    ts.sys,
    dirname(tsconfigPath),
  );
  const compilerOptions: ts.CompilerOptions = parsed.options;

  return (importerRel: string, specifier: string): string | null => {
    const importerAbs = resolveFsPath(absRoot, importerRel);
    const resolved = ts.resolveModuleName(specifier, importerAbs, compilerOptions, host);
    const rm = resolved.resolvedModule;
    if (rm === undefined || rm.isExternalLibraryImport) return null;
    const rel = toPosixPath(relative(absRoot, rm.resolvedFileName));
    if (rel.startsWith('..') || rel.includes('node_modules/')) return null;
    return rel;
  };
}

interface LexicalScope {
  readonly parent: LexicalScope | null;
  readonly isFunctionScope: boolean;
  readonly declared: Set<string>;
  readonly aliases: Map<string, string>;
}

function createScope(parent: LexicalScope | null, isFunctionScope: boolean): LexicalScope {
  return { parent, isFunctionScope, declared: new Set(), aliases: new Map() };
}

function lookupScopeIdent(
  name: string,
  scope: LexicalScope,
): { readonly found: boolean; readonly alias?: string } {
  let cur: LexicalScope | null = scope;
  while (cur !== null) {
    if (cur.aliases.has(name)) {
      return { found: true, alias: cur.aliases.get(name)! };
    }
    if (cur.declared.has(name)) {
      return { found: true };
    }
    cur = cur.parent;
  }
  return { found: false };
}

function resolveExpressionChain(expr: ts.Expression, scope: LexicalScope): string | null {
  const cur = unwrapTsExpr(expr);
  if (ts.isIdentifier(cur)) {
    const info = lookupScopeIdent(cur.text, scope);
    if (info.found) {
      return info.alias ?? null;
    }
    return cur.text;
  }
  if (ts.isPropertyAccessExpression(cur)) {
    const left = resolveExpressionChain(cur.expression, scope);
    return left !== null ? `${left}.${cur.name.text}` : null;
  }
  if (ts.isElementAccessExpression(cur)) {
    const arg = unwrapTsExpr(cur.argumentExpression);
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
      const left = resolveExpressionChain(cur.expression, scope);
      return left !== null ? `${left}.${arg.text}` : null;
    }
    return null;
  }
  return null;
}

function matchBannedChain(chain: string, bannedSet: ReadonlySet<string>): string | null {
  const candidates = [chain, chain.replace(/^(?:globalThis|window)\./, '')];
  for (const c of candidates) {
    if (bannedSet.has(c)) return c;
    const withoutFnMethod = c.replace(/\.(?:bind|call|apply)$/, '');
    if (withoutFnMethod !== c && bannedSet.has(withoutFnMethod)) return withoutFnMethod;
  }
  return null;
}

function getVarTargetScope(scope: LexicalScope, list: ts.VariableDeclarationList): LexicalScope {
  const isBlockScoped =
    (list.flags &
      (ts.NodeFlags.Const | ts.NodeFlags.Let | ts.NodeFlags.Using | ts.NodeFlags.AwaitUsing)) !==
    0;
  if (isBlockScoped) return scope;
  let cur = scope;
  while (!cur.isFunctionScope && cur.parent !== null) {
    cur = cur.parent;
  }
  return cur;
}

function bindPattern(
  name: ts.BindingName,
  targetScope: LexicalScope,
  initChain: string | null,
  onBannedChain?: (chain: string, node: ts.Node) => void,
): void {
  if (ts.isIdentifier(name)) {
    targetScope.declared.add(name.text);
    if (initChain !== null) {
      targetScope.aliases.set(name.text, initChain);
    } else {
      targetScope.aliases.delete(name.text);
    }
    return;
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const elem of name.elements) {
      if (!ts.isBindingElement(elem)) continue;
      let propChain: string | null = null;
      if (initChain !== null && !elem.dotDotDotToken) {
        let propName: string | null = null;
        if (elem.propertyName === undefined) {
          if (ts.isIdentifier(elem.name)) propName = elem.name.text;
        } else if (
          ts.isIdentifier(elem.propertyName) ||
          ts.isStringLiteral(elem.propertyName) ||
          ts.isNoSubstitutionTemplateLiteral(elem.propertyName)
        ) {
          propName = elem.propertyName.text;
        }
        if (propName !== null) {
          propChain = `${initChain}.${propName}`;
          onBannedChain?.(propChain, elem);
        }
      }
      bindPattern(elem.name, targetScope, propChain, onBannedChain);
    }
    return;
  }
  if (ts.isArrayBindingPattern(name)) {
    for (const elem of name.elements) {
      if (ts.isBindingElement(elem)) {
        bindPattern(elem.name, targetScope, null, onBannedChain);
      }
    }
  }
}

function predeclareHoistedBindings(
  statements: readonly ts.Statement[],
  scope: LexicalScope,
): void {
  for (const stmt of statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      scope.declared.add(stmt.name.text);
      scope.aliases.delete(stmt.name.text);
    } else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) {
      scope.declared.add(stmt.name.text);
      scope.aliases.delete(stmt.name.text);
    } else if (ts.isEnumDeclaration(stmt)) {
      scope.declared.add(stmt.name.text);
      scope.aliases.delete(stmt.name.text);
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause !== undefined && !stmt.importClause.isTypeOnly) {
      if (stmt.importClause.name !== undefined) {
        scope.declared.add(stmt.importClause.name.text);
      }
      const nb = stmt.importClause.namedBindings;
      if (nb !== undefined) {
        if (ts.isNamespaceImport(nb)) {
          scope.declared.add(nb.name.text);
        } else if (ts.isNamedImports(nb)) {
          for (const spec of nb.elements) {
            if (!spec.isTypeOnly) {
              scope.declared.add(spec.name.text);
            }
          }
        }
      }
    } else if (ts.isImportEqualsDeclaration(stmt) && !stmt.isTypeOnly) {
      scope.declared.add(stmt.name.text);
    }
  }
}

function isDirectCalleeNode(node: ts.Node): boolean {
  let cur: ts.Node = node;
  while (cur.parent !== undefined && ts.isParenthesizedExpression(cur.parent)) {
    cur = cur.parent;
  }
  if (
    cur.parent !== undefined &&
    (ts.isCallExpression(cur.parent) || ts.isNewExpression(cur.parent)) &&
    cur.parent.expression === cur
  ) {
    return true;
  }
  if (cur.parent !== undefined) {
    let methodName: string | null = null;
    if (ts.isPropertyAccessExpression(cur.parent) && cur.parent.expression === cur) {
      methodName = cur.parent.name.text;
    } else if (ts.isElementAccessExpression(cur.parent) && cur.parent.expression === cur) {
      const arg = unwrapTsExpr(cur.parent.argumentExpression);
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
        methodName = arg.text;
      }
    }
    if (
      (methodName === 'bind' || methodName === 'call' || methodName === 'apply') &&
      isDirectCalleeNode(cur.parent)
    ) {
      return true;
    }
  }
  return false;
}

function checkBannedCallsInFile(
  normPath: string,
  sf: ts.SourceFile,
  bannedSet: ReadonlySet<string>,
  seen: Set<string>,
  diags: Diagnostic[],
): void {
  const rootScope = createScope(null, true);
  predeclareHoistedBindings(sf.statements, rootScope);

  const onBannedChain = (chain: string, node: ts.Node): void => {
    const matched = matchBannedChain(chain, bannedSet);
    if (matched !== null) {
      addDiagWithDedup(
        seen,
        diags,
        'E513',
        normPath,
        spanFromTsNode(sf, node),
        `Banned reference "${matched}" in "${normPath}" violates [boundaries].banned_calls.`,
      );
    }
  };

  const visit = (node: ts.Node, scope: LexicalScope): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const chain = resolveExpressionChain(node.expression, scope);
      const matched = chain !== null ? matchBannedChain(chain, bannedSet) : null;
      if (matched !== null) {
        addDiagWithDedup(
          seen,
          diags,
          'E513',
          normPath,
          spanFromTsNode(sf, node.expression),
          `Banned call "${matched}" in "${normPath}" violates [boundaries].banned_calls.`,
        );
      }
    } else if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      !isDirectCalleeNode(node)
    ) {
      const chain = resolveExpressionChain(node, scope);
      const matched = chain !== null ? matchBannedChain(chain, bannedSet) : null;
      if (matched !== null) {
        addDiagWithDedup(
          seen,
          diags,
          'E513',
          normPath,
          spanFromTsNode(sf, node),
          `Banned call reference "${matched}" in "${normPath}" violates [boundaries].banned_calls.`,
        );
      }
    }

    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node)
    ) {
      const fnScope = createScope(scope, true);
      if (
        (ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) &&
        node.name !== undefined
      ) {
        fnScope.declared.add(node.name.text);
      }
      for (const param of node.parameters) {
        bindPattern(param.name, fnScope, null);
      }
      for (const param of node.parameters) {
        if (param.initializer !== undefined) {
          visit(param.initializer, fnScope);
        }
      }
      if (node.body !== undefined) {
        if (ts.isBlock(node.body)) {
          predeclareHoistedBindings(node.body.statements, fnScope);
          for (const stmt of node.body.statements) {
            visit(stmt, fnScope);
          }
        } else {
          visit(node.body, fnScope);
        }
      }
      return;
    }

    if (ts.isClassExpression(node) && node.name !== undefined) {
      const clsScope = createScope(scope, false);
      clsScope.declared.add(node.name.text);
      ts.forEachChild(node, (child) => visit(child, clsScope));
      return;
    }

    if (ts.isBlock(node)) {
      const blockScope = createScope(scope, false);
      predeclareHoistedBindings(node.statements, blockScope);
      for (const stmt of node.statements) {
        visit(stmt, blockScope);
      }
      return;
    }

    if (ts.isCatchClause(node)) {
      const catchScope = createScope(scope, false);
      if (node.variableDeclaration !== undefined) {
        bindPattern(node.variableDeclaration.name, catchScope, null);
      }
      predeclareHoistedBindings(node.block.statements, catchScope);
      for (const stmt of node.block.statements) {
        visit(stmt, catchScope);
      }
      return;
    }

    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const forScope = createScope(scope, false);
      ts.forEachChild(node, (child) => visit(child, forScope));
      return;
    }

    if (ts.isCaseBlock(node)) {
      const switchScope = createScope(scope, false);
      for (const clause of node.clauses) {
        if (ts.isCaseClause(clause)) {
          predeclareHoistedBindings(clause.statements, switchScope);
        } else {
          predeclareHoistedBindings(clause.statements, switchScope);
        }
      }
      ts.forEachChild(node, (child) => visit(child, switchScope));
      return;
    }

    if (ts.isVariableDeclarationList(node)) {
      const targetScope = getVarTargetScope(scope, node);
      for (const decl of node.declarations) {
        const initChain =
          decl.initializer !== undefined ? resolveExpressionChain(decl.initializer, scope) : null;
        if (decl.initializer !== undefined) {
          visit(decl.initializer, scope);
        }
        bindPattern(decl.name, targetScope, initChain, onBannedChain);
      }
      return;
    }

    ts.forEachChild(node, (child) => visit(child, scope));
  };

  for (const stmt of sf.statements) {
    visit(stmt, rootScope);
  }
}

/**
 * TypeScript target boundary analyzer covering Canon area isolation (`E504`),
 * `owns enum` foreign branching (`E505`), Zod `binds schema` inspection (`E501`, `E502`),
 * and generic `canon.toml` `[boundaries]` rules (`E511`, `E512`, `E513`).
 */
export function analyzeTsBoundaries(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  const seen = new Set<string>();
  const fileMap = new Map<string, SourceFileInput>();
  const parsedCache = new Map<string, ts.SourceFile>();

  for (const f of ctx.files) {
    const norm = toPosixPath(f.path);
    fileMap.set(norm, { path: norm, content: f.content });
    parsedCache.set(norm, ts.createSourceFile(norm, f.content, ts.ScriptTarget.Latest, true));
  }

  const tsResolve = createTsModuleResolver(ctx, fileMap);
  const { entries, prefixesByArea, allowedImportsByArea } = buildOwnedFolders(ctx);
  const ownedEnums = buildOwnedEnums(ctx.program, prefixesByArea);

  for (const [normPath, sf] of parsedCache.entries()) {
    const importerArea = findOwningArea(normPath, entries);
    const importSpecs = collectModuleSpecifiers(sf);

    for (const { specifier, node } of importSpecs) {
      const span = spanFromTsNode(sf, node);

      // 1. `[boundaries].only_in` (E512)
      const matchingOnlyInRules = ctx.config.boundaries.only_in.filter((rule) =>
        rule.packages.some((pkg) => matchesPackagePattern(specifier, pkg)),
      );
      if (matchingOnlyInRules.length > 0) {
        const allowed = matchingOnlyInRules.some((rule) =>
          rule.folders.some((folder) => matchesFolderPrefix(normPath, folder)),
        );
        if (!allowed) {
          const allFolders = [...new Set(matchingOnlyInRules.flatMap((r) => r.folders))];
          addDiagWithDedup(
            seen,
            diags,
            'E512',
            normPath,
            span,
            `Package "${specifier}" is restricted to [${allFolders.join(', ')}] and cannot be imported in "${normPath}".`,
          );
        }
      }

      // Resolve relative imports or tsconfig aliases (`paths` / `baseUrl`) via ts.resolveModuleName.
      const resolvedRel =
        resolveRelativeImport(normPath, specifier) ?? tsResolve?.(normPath, specifier) ?? null;
      if (resolvedRel === null) continue;

      // 2. `[boundaries].siblings_isolated` (E511)
      for (const rawRoot of ctx.config.boundaries.siblings_isolated) {
        const root = normalizeFolderPrefix(rawRoot);
        if (root === '') continue;
        if (normPath.startsWith(root) && resolvedRel.startsWith(root)) {
          const impRest = normPath.slice(root.length);
          const tgtRest = resolvedRel.slice(root.length);
          if (impRest.includes('/') && tgtRest.includes('/')) {
            const importerChild = impRest.split('/')[0];
            const targetChild = tgtRest.split('/')[0];
            if (
              importerChild !== undefined &&
              targetChild !== undefined &&
              importerChild.length > 0 &&
              targetChild.length > 0 &&
              importerChild !== targetChild
            ) {
              addDiagWithDedup(
                seen,
                diags,
                'E511',
                normPath,
                span,
                `Sibling boundary violation under "${root}": "${importerChild}" cannot import from sibling "${targetChild}".`,
              );
            }
          }
        }
      }

      // 3. Canon `owns code` / `imports code` / `imports only` (E504)
      if (importerArea !== undefined && ctx.program.areas.has(importerArea)) {
        const targetArea = findImportedArea(resolvedRel, entries, fileMap);
        if (targetArea !== undefined && targetArea !== importerArea) {
          const allowedTargets = allowedImportsByArea.get(importerArea);
          if (allowedTargets === undefined || !allowedTargets.has(targetArea)) {
            addDiagWithDedup(
              seen,
              diags,
              'E504',
              normPath,
              span,
              `Unauthorized cross-area import: "${importerArea}" ("${normPath}") cannot import from "${targetArea}" ("${specifier}").`,
              importerArea,
            );
          }
        }
      }
    }

    // 4. `[boundaries].banned_calls` (E513)
    const activeCallRules = ctx.config.boundaries.banned_calls.filter((r) =>
      r.folders.some((folder) => matchesFolderPrefix(normPath, folder)),
    );
    if (activeCallRules.length > 0) {
      const bannedSet = new Set<string>();
      for (const r of activeCallRules) {
        for (const p of r.patterns) bannedSet.add(p);
      }
      checkBannedCallsInFile(normPath, sf, bannedSet, seen, diags);
    }

    // 5. `owns enum` foreign branching (E505)
    if (ownedEnums.length > 0) {
      checkOwnedEnumBranching(normPath, sf, ownedEnums, diags);
    }
  }

  // 6. `binds schema` verification (E501, E502)
  checkBindsSchemas(ctx, fileMap, parsedCache, diags);

  return diags;
}
