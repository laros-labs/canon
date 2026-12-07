import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, posix as pathPosix, relative, resolve as resolveFsPath } from 'node:path';
import ts from 'typescript';
import { makeDiagnostic, type Diagnostic, type DiagnosticCode, type Span } from '../../core/diagnostics.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { SourceFileInput, TargetAnalysisContext } from '../../core/target.ts';
import {
  getDottedChain,
  isPathEscaping,
  resolveImportCandidates,
  unwrapTsExpr,
  type TsTargetWorkspace,
} from './ts-program.ts';

const ZOD_PASSTHROUGH = new Set([
  'partial', 'deepPartial', 'required', 'readonly', 'describe',
  'strict', 'passthrough', 'strip', 'brand', 'refine', 'superRefine',
]);

interface InspectedExport {
  readonly found: boolean;
  readonly initializer?: ts.Expression;
  readonly localInits: ReadonlyMap<string, ts.Expression>;
}

function loadBoundModuleFile(
  moduleSpec: string,
  areaFile: string,
  workspaceRoot: string,
  fileMap: ReadonlyMap<string, SourceFileInput>,
): SourceFileInput | null {
  const absRoot = resolveFsPath(workspaceRoot);
  const toRel = (p: string): string | null => {
    const rel = toPosixPath(relative(absRoot, p));
    return isPathEscaping(rel) ? null : rel;
  };
  let baseSpec = toPosixPath(moduleSpec);
  if (isAbsolute(moduleSpec) || /^[A-Za-z]:/.test(moduleSpec)) {
    const rel = toRel(moduleSpec);
    if (rel === null) return null;
    baseSpec = rel;
  } else if (moduleSpec.startsWith('./') || moduleSpec.startsWith('../')) {
    const areaRel = isAbsolute(areaFile) || /^[A-Za-z]:/.test(areaFile) ? toRel(areaFile) : toPosixPath(areaFile);
    if (areaRel === null) return null;
    const joined = pathPosix.normalize(pathPosix.join(pathPosix.dirname(areaRel) === '.' ? '' : pathPosix.dirname(areaRel), moduleSpec));
    if (isPathEscaping(joined)) return null;
    baseSpec = toPosixPath(joined);
  }
  const candidates = resolveImportCandidates(baseSpec);
  for (const cand of candidates) {
    const found = fileMap.get(cand);
    if (found !== undefined) return found;
  }
  for (const cand of candidates) {
    const abs = resolveFsPath(absRoot, cand);
    if (isPathEscaping(toPosixPath(relative(absRoot, abs))) || !existsSync(abs)) continue;
    try {
      return { path: cand, content: readFileSync(abs, 'utf8') };
    } catch {
      return null;
    }
  }
  return null;
}

function collectLocalInits(sf: ts.SourceFile): Map<string, ts.Expression> {
  const localInits = new Map<string, ts.Expression>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer !== undefined) {
        localInits.set(decl.name.text, decl.initializer);
      }
    }
  }
  return localInits;
}

function resolveExportViaChecker(sf: ts.SourceFile, exportName: string, checker: ts.TypeChecker): InspectedExport | null {
  const modSym = checker.getSymbolAtLocation(sf);
  if (modSym === undefined) return null;
  const expSym = checker.getExportsOfModule(modSym).find((s) => s.name === exportName);
  if (expSym === undefined) return null;
  const sym = (expSym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(expSym) : expSym;
  if (!sym.declarations?.length) return null;

  let initializer: ts.Expression | undefined;
  let ownerSf = sf;
  for (const decl of sym.declarations) {
    ownerSf = decl.getSourceFile();
    if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined) {
      initializer = decl.initializer;
      break;
    }
  }
  return {
    found: true,
    ...(initializer !== undefined ? { initializer } : {}),
    localInits: collectLocalInits(ownerSf),
  };
}

function inspectBoundExportAst(
  sf: ts.SourceFile,
  filePath: string,
  exportName: string,
  ws: TsTargetWorkspace,
  workspaceRoot: string,
  visited: Set<string>,
): InspectedExport {
  const normFile = toPosixPath(filePath);
  if (visited.has(normFile)) return { found: false, localInits: new Map() };
  visited.add(normFile);

  let found = false;
  let initializer: ts.Expression | undefined;
  let localName = exportName;
  const localInits = collectLocalInits(sf);
  const namedReexports: { mod: string; orig: string }[] = [];
  const starReexports: string[] = [];

  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExp = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (isExp && ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === exportName) {
          found = true;
          initializer = decl.initializer;
        }
      }
    } else if (
      isExp &&
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) &&
      stmt.name?.text === exportName
    ) {
      found = true;
    } else if (ts.isExportDeclaration(stmt)) {
      const m = stmt.moduleSpecifier;
      const modSpec = m !== undefined && (ts.isStringLiteral(m) || ts.isNoSubstitutionTemplateLiteral(m)) ? m.text : undefined;
      if (stmt.exportClause === undefined && modSpec !== undefined) {
        starReexports.push(modSpec);
      } else if (stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.name.text !== exportName) continue;
          const orig = spec.propertyName?.text ?? spec.name.text;
          if (modSpec !== undefined) namedReexports.push({ mod: modSpec, orig });
          else {
            found = true;
            localName = orig;
          }
        }
      }
    }
  }

  if (found) {
    initializer ??= localInits.get(localName);
    return { found: true, ...(initializer !== undefined ? { initializer } : {}), localInits };
  }

  const follow = (modSpec: string, target: string): InspectedExport | null => {
    const sub = loadBoundModuleFile(modSpec, normFile, workspaceRoot, ws.fileMap);
    if (sub === null) return null;
    const subPath = toPosixPath(sub.path);
    const subSf = ws.parsedCache.get(subPath) ?? ts.createSourceFile(subPath, sub.content, ts.ScriptTarget.Latest, true);
    ws.parsedCache.set(subPath, subSf);
    const res = inspectBoundExportAst(subSf, subPath, target, ws, workspaceRoot, visited);
    return res.found ? res : null;
  };

  for (const re of namedReexports) {
    const res = follow(re.mod, re.orig);
    if (res !== null) return res;
  }
  for (const modSpec of starReexports) {
    const res = follow(modSpec, exportName);
    if (res !== null) return res;
  }
  return { found: false, localInits };
}

function lookupIdentInit(
  ident: ts.Identifier,
  localInits: ReadonlyMap<string, ts.Expression>,
  checker: ts.TypeChecker,
): ts.Expression | undefined {
  const local = localInits.get(ident.text);
  if (local !== undefined) return local;
  const rawSym = checker.getSymbolAtLocation(ident);
  const sym = rawSym && (rawSym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(rawSym) : rawSym;
  return sym?.declarations?.find(
    (d): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && d.initializer !== undefined,
  )?.initializer;
}

function resolveExprOrIdent(
  expr: ts.Expression,
  localInits: ReadonlyMap<string, ts.Expression>,
  checker: ts.TypeChecker,
  visited: Set<ts.Node>,
): { call: ts.CallExpression; callee: ts.PropertyAccessExpression; nextVisited: Set<ts.Node> } | null {
  let cur = unwrapTsExpr(expr);
  const nextVisited = new Set(visited);
  while (ts.isIdentifier(cur)) {
    if (nextVisited.has(cur)) return null;
    nextVisited.add(cur);
    const init = lookupIdentInit(cur, localInits, checker);
    if (init === undefined) return null;
    cur = unwrapTsExpr(init);
  }
  if (!ts.isCallExpression(cur) || !ts.isPropertyAccessExpression(cur.expression)) return null;
  return { call: cur, callee: cur.expression, nextVisited };
}

function extractObjKeys(obj: ts.ObjectLiteralExpression, booleanFilter: boolean): Set<string> | null {
  const keys = new Set<string>();
  for (const prop of obj.properties) {
    if (booleanFilter) {
      if (!ts.isPropertyAssignment(prop) || (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name))) return null;
      const val = unwrapTsExpr(prop.initializer);
      if (val.kind === ts.SyntaxKind.TrueKeyword) keys.add(prop.name.text);
      else if (val.kind !== ts.SyntaxKind.FalseKeyword) return null;
    } else if (
      (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) &&
      (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
    ) {
      keys.add(prop.name.text);
    }
  }
  return keys;
}

function evalZodEnumMembers(
  expr: ts.Expression,
  localInits: ReadonlyMap<string, ts.Expression>,
  checker: ts.TypeChecker,
  visited: Set<ts.Node>,
): string[] | null {
  const resolved = resolveExprOrIdent(expr, localInits, checker, visited);
  if (resolved === null) return null;
  const { call, callee, nextVisited } = resolved;
  if (getDottedChain(callee) === 'z.enum') {
    const rawArg = call.arguments[0];
    if (rawArg === undefined) return null;
    let arg = unwrapTsExpr(rawArg);
    const argVisited = new Set(nextVisited);
    while (ts.isIdentifier(arg)) {
      if (argVisited.has(arg)) return null;
      argVisited.add(arg);
      const init = lookupIdentInit(arg, localInits, checker);
      if (init === undefined) return null;
      arg = unwrapTsExpr(init);
    }
    if (!ts.isArrayLiteralExpression(arg)) return null;
    return arg.elements.map((e) => (ts.isExpression(e) ? unwrapTsExpr(e) : e)).filter(ts.isStringLiteral).map((s) => s.text);
  }
  return ZOD_PASSTHROUGH.has(callee.name.text)
    ? evalZodEnumMembers(callee.expression, localInits, checker, nextVisited)
    : null;
}

function evalZodObjectFields(
  expr: ts.Expression,
  localInits: ReadonlyMap<string, ts.Expression>,
  checker: ts.TypeChecker,
  visited: Set<ts.Node>,
): Set<string> | null {
  const resolved = resolveExprOrIdent(expr, localInits, checker, visited);
  if (resolved === null) return null;
  const { call, callee, nextVisited } = resolved;
  const rawArg = call.arguments[0];
  if (getDottedChain(callee) === 'z.object') {
    const arg = rawArg !== undefined ? unwrapTsExpr(rawArg) : undefined;
    return arg !== undefined && ts.isObjectLiteralExpression(arg) ? extractObjKeys(arg, false) : null;
  }
  const method = callee.name.text;
  const baseFields = evalZodObjectFields(callee.expression, localInits, checker, nextVisited);
  if (baseFields === null) return null;

  if (method === 'extend' && rawArg !== undefined) {
    const arg = unwrapTsExpr(rawArg);
    const extra = ts.isObjectLiteralExpression(arg) ? extractObjKeys(arg, false) : null;
    return extra !== null ? new Set([...baseFields, ...extra]) : null;
  }
  if (method === 'merge' && rawArg !== undefined) {
    const other = evalZodObjectFields(rawArg, localInits, checker, nextVisited);
    return other !== null ? new Set([...baseFields, ...other]) : null;
  }
  if ((method === 'pick' || method === 'omit') && rawArg !== undefined) {
    const arg = unwrapTsExpr(rawArg);
    const keys = ts.isObjectLiteralExpression(arg) ? extractObjKeys(arg, true) : null;
    if (keys === null) return null;
    return new Set([...baseFields].filter((k) => (method === 'pick' ? keys.has(k) : !keys.has(k))));
  }
  return ZOD_PASSTHROUGH.has(method) ? baseFields : null;
}

function emitSchemaDiag(diags: Diagnostic[], code: DiagnosticCode, file: string, span: Span, message: string, area: string): void {
  diags.push(makeDiagnostic(code, file, span, message, { severity: 'error', area }));
}

/** Verifies Canon `binds schema` endpoints and Zod enum/record shapes (`E501`, `E502`). */
export function checkBindsSchemas(ctx: TargetAnalysisContext, ws: TsTargetWorkspace, diags: Diagnostic[]): void {
  for (const area of ctx.program.areaOrder) {
    for (const clause of area.header.clauses) {
      if (clause.kind !== 'binds_schema') continue;
      const modSpec = clause.endpoint.module.value;
      const exportName = clause.endpoint.exportName.name;
      const boundFile = loadBoundModuleFile(modSpec, area.file, ctx.workspaceRoot, ws.fileMap);
      if (boundFile === null) {
        emitSchemaDiag(diags, 'E501', area.file, clause.endpoint.module.span, `Bound schema module "${modSpec}" not found for "${clause.target.name.name}".`, area.areaName);
        continue;
      }

      const normPath = toPosixPath(boundFile.path);
      const sf = ws.parsedCache.get(normPath) ?? ts.createSourceFile(normPath, boundFile.content, ts.ScriptTarget.Latest, true);
      ws.parsedCache.set(normPath, sf);

      const inspected =
        resolveExportViaChecker(sf, exportName, ws.checker) ??
        inspectBoundExportAst(sf, normPath, exportName, ws, ctx.workspaceRoot, new Set());
      if (!inspected.found) {
        emitSchemaDiag(diags, 'E501', area.file, clause.endpoint.exportName.span, `Bound export "${exportName}" not found in "${modSpec}".`, area.areaName);
        continue;
      }

      const targetEntry = area.types.get(clause.target.name.name);
      if (targetEntry === undefined || inspected.initializer === undefined) continue;
      const { semType } = targetEntry;
      let label: string;
      let canonKeys: readonly string[];
      let tsKeys: readonly string[];

      if (semType.kind === 'enum') {
        const members = evalZodEnumMembers(inspected.initializer, inspected.localInits, ws.checker, new Set());
        if (members === null) continue;
        label = `Zod schema for "${area.areaName}::${clause.target.name.name}" mismatches Canon enum members`;
        canonKeys = semType.members;
        tsKeys = members;
      } else if (semType.kind === 'record') {
        const fields = evalZodObjectFields(inspected.initializer, inspected.localInits, ws.checker, new Set());
        if (fields === null) continue;
        label = `Zod object schema for "${area.areaName}::${clause.target.name.name}" mismatches Canon record fields`;
        canonKeys = [...semType.fields.keys()];
        tsKeys = [...fields];
      } else {
        continue;
      }

      const missing = canonKeys.filter((k) => !tsKeys.includes(k));
      const extra = tsKeys.filter((k) => !canonKeys.includes(k));
      if (missing.length > 0 || extra.length > 0) {
        const diff = (missing.length > 0 ? ` (missing: ${missing.join(', ')})` : '') + (extra.length > 0 ? ` (extra: ${extra.join(', ')})` : '');
        emitSchemaDiag(diags, 'E502', area.file, clause.span, `${label}${diff}.`, area.areaName);
      }
    }
  }
}
