import ts from 'typescript';
import { matchesOwnedPathPattern, normalizeFolderPrefix, toPosixPath } from '../../core/paths.ts';
import type { TargetReuseContext } from '../../core/target.ts';
import { extractFunctionSkeletons, type FunctionSkeleton } from './ast-skeleton.ts';
import type { OwnedFoldersInfo } from './import-boundaries.ts';
import type { TsTargetWorkspace } from './ts-program.ts';

export interface ExportedTsFnInfo {
  readonly file: string;
  readonly name: string;
  readonly exportName: string;
  readonly line: number;
  readonly sigKey: string;
  readonly sigText: string;
  readonly hasDomainType: boolean;
  readonly domainNames: readonly string[];
  readonly skeleton?: FunctionSkeleton;
}

export interface CandidateAddedFn {
  readonly file: string;
  readonly name: string;
  readonly node: ts.Node;
  readonly line: number;
  readonly sigKey: string;
  readonly hasDomainType: boolean;
  readonly skeleton?: FunctionSkeleton;
}

const ADAPTER_METHOD_NAMES = new Set(['init', 'hydrate', 'step', 'query', 'project', 'teardown']);

export function getTargetExportedBindings(sf: ts.SourceFile): Map<string, string> {
  const localToExport = new Map<string, string>();
  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExp = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (isExp && ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      localToExport.set(stmt.name.text, stmt.name.text);
    } else if (isExp && ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) localToExport.set(d.name.text, d.name.text);
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier === undefined &&
      stmt.exportClause !== undefined &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        localToExport.set(el.propertyName?.text ?? el.name.text, el.name.text);
      }
    }
  }
  return localToExport;
}

export function normalizeTsType(
  t: ts.Type,
  checker: ts.TypeChecker,
  ws: TsTargetWorkspace,
  visiting: Set<ts.Type> = new Set(),
): { readonly key: string; readonly hasDomain: boolean; readonly domainNames: string[] } {
  const prim = (k: string) => ({ key: k, hasDomain: false, domainNames: [] as string[] });
  if (t.flags & ts.TypeFlags.StringLike && !(t.flags & ts.TypeFlags.StringLiteral)) return prim('string');
  if (t.flags & ts.TypeFlags.NumberLike && !(t.flags & ts.TypeFlags.NumberLiteral)) return prim('number');
  if (t.flags & ts.TypeFlags.BigIntLike && !(t.flags & ts.TypeFlags.BigIntLiteral)) return prim('bigint');
  if (t.flags & ts.TypeFlags.BooleanLike && !(t.flags & ts.TypeFlags.BooleanLiteral)) return prim('boolean');
  if (t.flags & ts.TypeFlags.Void) return prim('void');
  if (t.flags & ts.TypeFlags.Undefined) return prim('undefined');
  if (t.flags & ts.TypeFlags.Null) return prim('null');
  if (t.flags & ts.TypeFlags.Unknown) return prim('unknown');
  if (t.flags & ts.TypeFlags.Any) return prim('any');
  if (t.flags & ts.TypeFlags.Never) return prim('never');
  if (visiting.has(t)) return prim(checker.typeToString(t));
  visiting.add(t);

  try {
    const sym = t.aliasSymbol ?? t.getSymbol();
    if (sym !== undefined) {
      const decl = sym.declarations?.[0];
      const declRel = decl !== undefined ? ws.relInsideRoot(decl.getSourceFile().fileName) : null;
      const isBuiltinWrapper =
        sym.name === 'Array' || sym.name === 'ReadonlyArray' || sym.name === 'Promise' ||
        sym.name === 'Set' || sym.name === 'ReadonlySet' || sym.name === 'Map' ||
        sym.name === 'ReadonlyMap' || sym.name === 'Record';
      if (isBuiltinWrapper) {
        const args = checker.getTypeArguments(t as ts.TypeReference);
        const parts = args.map((a) => normalizeTsType(a, checker, ws, visiting));
        return {
          key: `${sym.name}<${parts.map((p) => p.key).join(',')}>`,
          hasDomain: parts.some((p) => p.hasDomain),
          domainNames: parts.flatMap((p) => p.domainNames),
        };
      }
      if (declRel !== null && !declRel.includes('node_modules/') && !declRel.startsWith('__')) {
        const typeArgs = (t as ts.TypeReference).typeArguments ?? t.aliasTypeArguments ?? [];
        const argParts = typeArgs.map((a) => normalizeTsType(a, checker, ws, visiting));
        const suffix = argParts.length > 0 ? `<${argParts.map((p) => p.key).join(',')}>` : '';
        return {
          key: `dom:${declRel}:${sym.name}${suffix}`,
          hasDomain: true,
          domainNames: [sym.name, ...argParts.flatMap((p) => p.domainNames)],
        };
      }
    }
    if (t.isUnion() || t.isIntersection()) {
      const parts = t.types.map((m) => normalizeTsType(m, checker, ws, visiting));
      const keys = [...new Set(parts.map((p) => p.key))].sort();
      return {
        key: `${t.isUnion() ? 'union' : 'inter'}(${keys.join(t.isUnion() ? '|' : '&')})`,
        hasDomain: parts.some((p) => p.hasDomain),
        domainNames: parts.flatMap((p) => p.domainNames),
      };
    }
    return prim(checker.typeToString(t));
  } finally {
    visiting.delete(t);
  }
}

function hasBindableParameters(fnNode: ts.SignatureDeclaration): boolean {
  const isCtor = ts.isConstructorDeclaration(fnNode);
  for (const p of fnNode.parameters) {
    const sym = (p as unknown as { readonly symbol?: ts.Symbol }).symbol;
    if (sym === undefined) return false;
    // TS 5.9 getSignatureFromDeclaration crashes on non-ctor Property-flagged params when resolveName returns undefined.
    if (
      !isCtor &&
      (sym.flags & ts.SymbolFlags.Property) !== 0 &&
      !ts.isObjectBindingPattern(p.name) &&
      !ts.isArrayBindingPattern(p.name)
    ) {
      return false;
    }
  }
  return true;
}

export function getCallSignatureKey(
  fnNode: ts.Node,
  ws: TsTargetWorkspace,
): { readonly sigKey: string; readonly sigText: string; readonly hasDomainType: boolean; readonly domainNames: string[] } | null {
  try {
    // Accessing ws.checker initializes prog.getTypeChecker(), binding parameter symbols on all program SourceFiles.
    const checker = ws.checker;
    if (ts.isFunctionLike(fnNode) && !hasBindableParameters(fnNode)) return null;
    const sig = ts.isFunctionLike(fnNode)
      ? checker.getSignatureFromDeclaration(fnNode)
      : checker.getSignaturesOfType(checker.getTypeAtLocation(fnNode), ts.SignatureKind.Call)[0];
    if (sig === undefined) return null;

    const params = sig.getParameters().map((p) => {
      const pt = checker.getTypeOfSymbolAtLocation(p, fnNode);
      return { name: p.name, norm: normalizeTsType(pt, checker, ws), str: checker.typeToString(pt) };
    });
    const retType = sig.getReturnType();
    const retNorm = normalizeTsType(retType, checker, ws);
    return {
      sigKey: `(${params.map((p) => p.norm.key).join(',')})=>${retNorm.key}`,
      sigText: `(${params.map((p) => `${p.name}: ${p.str}`).join(', ')}) => ${checker.typeToString(retType)}`,
      hasDomainType: params.some((p) => p.norm.hasDomain) || retNorm.hasDomain,
      domainNames: [...new Set([...params.flatMap((p) => p.norm.domainNames), ...retNorm.domainNames])],
    };
  } catch {
    return null;
  }
}

function isInsideSpecAdapter(node: ts.Node, ws: TsTargetWorkspace): boolean {
  let cur: ts.Node | undefined = node;
  while (cur !== undefined) {
    if (
      (ts.isVariableDeclaration(cur) || ts.isFunctionDeclaration(cur)) &&
      cur.type !== undefined &&
      cur.type.getText().includes('SpecAdapter')
    ) {
      return true;
    }
    if (ts.isObjectLiteralExpression(cur)) {
      try {
        const ctxType = ws.checker.getContextualType(cur);
        const symName = ctxType?.aliasSymbol?.name ?? ctxType?.getSymbol()?.name;
        if (symName === 'SpecAdapter') return true;
      } catch {
        // Ignore TypeChecker contextual-type failures on malformed nodes.
      }
    }
    cur = cur.parent;
  }
  return false;
}

export function isBoundaryLegalImport(
  importerRel: string,
  targetRel: string,
  ownedFolders: OwnedFoldersInfo,
  ctx: TargetReuseContext,
): boolean {
  if (importerRel === targetRel) return true;
  for (const rawRoot of ctx.config.boundaries.siblings_isolated) {
    const root = normalizeFolderPrefix(rawRoot);
    if (root === '' || !importerRel.startsWith(root) || !targetRel.startsWith(root)) continue;
    const impRest = importerRel.slice(root.length);
    const tgtRest = targetRel.slice(root.length);
    if (!impRest.includes('/') || !tgtRest.includes('/')) continue;
    const impChild = impRest.split('/')[0];
    const tgtChild = tgtRest.split('/')[0];
    if (impChild && tgtChild && impChild !== tgtChild) return false;
  }
  const findArea = (fp: string): string | undefined => {
    for (const e of ownedFolders.entries) {
      if (e.prefix === '' || matchesOwnedPathPattern(fp, e.prefix)) return e.areaName;
    }
    return undefined;
  };
  const impArea = findArea(importerRel);
  const tgtArea = findArea(targetRel);
  if (impArea !== undefined && tgtArea !== undefined) {
    return ownedFolders.allowedImportsByArea.get(impArea)?.has(tgtArea) ?? true;
  }
  return true;
}

export function collectNamedFunctionsInFile(
  relPath: string,
  sf: ts.SourceFile,
  ws: TsTargetWorkspace,
): CandidateAddedFn[] {
  const skelByNameAndLine = new Map<string, FunctionSkeleton>();
  for (const sk of extractFunctionSkeletons(relPath, sf.text, 20)) {
    skelByNameAndLine.set(`${sk.name}:${sk.line}`, sk);
  }
  const out: CandidateAddedFn[] = [];
  const push = (name: string, sigNode: ts.Node, declNode: ts.Node): void => {
    const sig = getCallSignatureKey(sigNode, ws);
    const line = ts.getLineAndCharacterOfPosition(sf, declNode.getStart(sf, false)).line + 1;
    const skeleton = skelByNameAndLine.get(`${name}:${line}`);
    if (sig === null && skeleton === undefined) return;
    out.push({
      file: relPath,
      name,
      node: declNode,
      line,
      sigKey: sig?.sigKey ?? '',
      hasDomainType: sig?.hasDomainType ?? false,
      skeleton,
    });
  };
  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
      node.body !== undefined && node.name !== undefined && ts.isIdentifier(node.name)
    ) {
      if (!(ts.isMethodDeclaration(node) && ADAPTER_METHOD_NAMES.has(node.name.text) && isInsideSpecAdapter(node, ws))) {
        push(node.name.text, node, node);
      }
    } else if (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
      !isInsideSpecAdapter(node, ws)
    ) {
      push(node.name.text, node.initializer, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}
