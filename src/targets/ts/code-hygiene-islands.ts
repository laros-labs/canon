/**
 * Pillar 3 (`W536`): TypeScript code islands, test-only exports, and
 * record/revision shadow twin detector.
 *
 * Reuses Core `findCodeRecordAndRevisionTwins` and `evaluateCodeExportLiveness`.
 */

import { posix as pathPosix } from 'node:path';
import ts from 'typescript';
import type { CodeExportSymbol, CodeRecordShape } from '../../core/code-hygiene/code-ast.ts';
import { hasValidCanonAllowPragma } from '../../core/code-hygiene/code-pragmas.ts';
import {
  evaluateCodeExportLiveness,
  findCodeRecordAndRevisionTwins,
  isWebComponentOrDomClass,
} from '../../core/code-hygiene/code-twins-and-tests.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../../core/diagnostics.ts';
import { matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { emitTsHygieneDiag, prepareTsHygienePillar } from './code-hygiene-shared.ts';
import { isGeneratedHygieneExempt } from './hygiene-lock.ts';
import { buildOwnedFolders, findOwningArea } from './import-boundaries.ts';
import {
  collectAdonisPackageDirs,
  collectCustomElementClassNames,
  collectHtmlScriptEntrypoints,
  collectScriptEntrypoints,
  createWorkspaceImportResolver,
  extractClassHeritage,
  hasCustomElementDecoratorOrReg,
  isFrameworkEntrypoint,
  loadWorkspacePackages,
  type WorkspacePkgMeta,
} from './code-hygiene-resolve.ts';
import type { TsSourceCache } from './ts-source-cache.ts';

/** Normalizes a relative POSIX module specifier against `fromDir`. */
export function resolveRelPosix(fromDir: string, rel: string): string {
  return toPosixPath(pathPosix.normalize(fromDir.length > 0 ? pathPosix.join(fromDir, rel) : rel));
}

/** Resolves a relative TypeScript import specifier against a file set or map. */
export function resolveLocalImport(fromFile: string, spec: string, knownFiles: { has(path: string): boolean }): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const fromDir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const base = resolveRelPosix(fromDir, spec);
  const candidates = [
    base,
    base.replace(/\.[mc]?js$/, '.ts'),
    base.replace(/\.[mc]?js$/, '.tsx'),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ];
  for (const c of candidates) {
    if (knownFiles.has(c)) return c;
  }
  return null;
}

function collectPackageEntrypoints(pkgs: readonly WorkspacePkgMeta[], knownFiles: ReadonlySet<string>): ReadonlySet<string> {
  const entries = new Set<string>();
  const addTarget = (pkgDir: string, raw: unknown): void => {
    if (typeof raw === 'string') {
      const normRaw = raw.startsWith('.') ? raw : `./${raw}`;
      const pkgFile = pkgDir ? `${pkgDir}/package.json` : 'package.json';
      const candidates = [normRaw];
      if (normRaw.includes('/dist/')) {
        candidates.push(
          normRaw
            .replace('/dist/', '/src/')
            .replace(/\.d\.[mc]?ts$/, '.ts')
            .replace(/\.[mc]?js$/, '.ts'),
        );
      } else if (normRaw.startsWith('./dist/')) {
        candidates.push(
          normRaw
            .replace(/^\.\/dist\//, './src/')
            .replace(/\.d\.[mc]?ts$/, '.ts')
            .replace(/\.[mc]?js$/, '.ts'),
        );
      }
      for (const cand of candidates) {
        if (cand.includes('*')) {
          const pat = resolveRelPosix(pkgDir, cand);
          for (const kf of knownFiles) {
            if (matchesGlobPattern(kf, pat)) entries.add(kf);
          }
          continue;
        }
        const resolved = resolveLocalImport(pkgFile, cand, knownFiles);
        if (resolved !== null) entries.add(resolved);
      }
    } else if (raw !== null && typeof raw === 'object') {
      for (const val of Object.values(raw)) addTarget(pkgDir, val);
    }
  };
  for (const pkg of pkgs) {
    addTarget(pkg.pkgDir, pkg.main);
    addTarget(pkg.pkgDir, pkg.module);
    addTarget(pkg.pkgDir, pkg.types);
    addTarget(pkg.pkgDir, pkg.typings);
    addTarget(pkg.pkgDir, pkg.bin);
    addTarget(pkg.pkgDir, pkg.exports);
  }
  for (const sp of collectScriptEntrypoints(pkgs, knownFiles)) entries.add(sp);
  return entries;
}

function collectBoundTargetsByFile(ctx: TargetAnalysisContext, knownFiles: ReadonlySet<string>): Map<string, Set<string>> {
  const byFile = new Map<string, Set<string>>();
  const add = (norm: string, sym: string): void => {
    let set = byFile.get(norm);
    if (set === undefined) {
      set = new Set();
      byFile.set(norm, set);
    }
    set.add(sym);
  };
  const resolveTarget = (areaFile: string, relSpec: string): string => {
    const normArea = toPosixPath(areaFile);
    const areaDir = normArea.includes('/') ? normArea.slice(0, normArea.lastIndexOf('/')) : '';
    const dummy = areaDir.length > 0 ? `${areaDir}/_area.canon` : '_area.canon';
    const rel = relSpec.startsWith('./') || relSpec.startsWith('../') ? relSpec : `./${relSpec}`;
    return resolveLocalImport(dummy, rel, knownFiles) ?? resolveRelPosix(areaDir, relSpec);
  };
  for (const area of ctx.program.areaOrder) {
    for (const clause of area.header.clauses) {
      if (clause.kind === 'binds_fn' || clause.kind === 'binds_adapter' || clause.kind === 'binds_schema') {
        if (clause.forTarget !== undefined && clause.forTarget.name !== 'typescript' && clause.forTarget.name !== 'ts') continue;
        add(resolveTarget(area.file, clause.endpoint.module.value), clause.endpoint.exportName.name);
      }
    }
  }
  return byFile;
}

function extractMemberFields(members: readonly (ts.TypeElement | ts.ClassElement)[], sf: ts.SourceFile): Map<string, string> {
  const fields = new Map<string, string>();
  for (const m of members) {
    if ((ts.isPropertySignature(m) || ts.isPropertyDeclaration(m)) && m.name !== undefined) {
      fields.set(m.name.getText(sf).replace(/^["']|["']$/g, ''), m.type?.getText(sf) ?? 'unknown');
    }
  }
  return fields;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function isEntrypointPath(normPath: string, pkgEntries: ReadonlySet<string>, adonisDirs: ReadonlySet<string>): boolean {
  if (pkgEntries.has(normPath)) return true;
  if (isFrameworkEntrypoint(normPath, adonisDirs)) return true;
  if (/(?:^|\/)(?:bin|cli|main)\.[mc]?[jt]s$/.test(normPath)) return true;
  if (/^src\/index\.[mc]?[jt]s$/.test(normPath) || /^packages\/[^/]+\/src\/index\.[mc]?[jt]s$/.test(normPath)) return true;
  return false;
}

function hasIntraFileReference(name: string, declNode: ts.Node, sf: ts.SourceFile, extraSkip?: ts.Node): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found || n === declNode || n === extraSkip) return;
    if (ts.isIdentifier(n) && n.text === name) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return found;
}

function findLocalDecl(
  sf: ts.SourceFile,
  localName: string,
): { readonly kind: string; readonly node: ts.Node; readonly stmt: ts.Statement } | null {
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === localName) return { kind: 'function', node: stmt, stmt };
    if (ts.isClassDeclaration(stmt) && stmt.name?.text === localName) return { kind: 'class', node: stmt, stmt };
    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === localName) return { kind: 'interface', node: stmt, stmt };
    if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === localName) return { kind: 'type', node: stmt, stmt };
    if (ts.isEnumDeclaration(stmt) && stmt.name.text === localName) return { kind: 'enum', node: stmt, stmt };
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === localName) return { kind: 'const', node: d, stmt };
      }
    }
  }
  return null;
}

/** Pillar 3 (`W536`): flags code shadow/revision twins and test-only/dead exports. */
export function analyzeTsCodeIslands(
  ctx: TargetAnalysisContext,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  sourceCache: TsSourceCache,
  diags: Diagnostic[],
): void {
  const pillar = prepareTsHygienePillar(ctx, 'chk_code_islands', 'W536');
  if (pillar === null) return;
  const { severity, testPatterns, knownFiles } = pillar;
  const owned = buildOwnedFolders(ctx);
  const pkgs = loadWorkspacePackages(ctx);
  const resolver = createWorkspaceImportResolver(pkgs, knownFiles);
  const adonisDirs = collectAdonisPackageDirs(knownFiles);
  const pkgEntries = new Set<string>([...collectPackageEntrypoints(pkgs, knownFiles), ...collectHtmlScriptEntrypoints(ctx, knownFiles)]);
  const boundTargets = collectBoundTargetsByFile(ctx, knownFiles);

  // Build re-export graph ONLY from non-test files, plus non-test caller map.
  const reexportNamedReverse = new Map<string, Array<{ readonly targetFile: string; readonly targetSym: string }>>();
  const reexportNamedToStar = new Map<string, string[]>();
  const reexportStarReverse = new Map<string, string[]>();
  const nonTestCallers = new Map<string, Set<string>>();
  const nonTestWildcards = new Set<string>();
  const addMapSet = (m: Map<string, Set<string>>, k: string, v: string): void => {
    let s = m.get(k);
    if (s === undefined) {
      s = new Set();
      m.set(k, s);
    }
    s.add(v);
  };

  const tsFiles = ctx.files.filter(f => /\.(ts|tsx|mts|cts)$/.test(f.path));
  for (const file of tsFiles) {
    const normPath = toPosixPath(file.path);
    const isTest = testPatterns.some(pat => matchesGlobPattern(normPath, pat));
    if (isTest) continue;
    const sf = sourceCache.get(normPath, file.content);
    for (const stmt of sf.statements) {
      if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = resolver.resolve(normPath, stmt.moduleSpecifier.text);
        if (target === null) continue;
        if (stmt.exportClause === undefined) {
          const list = reexportStarReverse.get(normPath) ?? [];
          list.push(target);
          reexportStarReverse.set(normPath, list);
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          const key = `${normPath}::${stmt.exportClause.name.text}`;
          const list = reexportNamedToStar.get(key) ?? [];
          list.push(target);
          reexportNamedToStar.set(key, list);
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            const exportedName = el.name.text;
            const origName = (el.propertyName ?? el.name).text;
            const key = `${normPath}::${exportedName}`;
            const list = reexportNamedReverse.get(key) ?? [];
            list.push({ targetFile: target, targetSym: origName });
            reexportNamedReverse.set(key, list);
          }
        }
      } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = resolver.resolve(normPath, stmt.moduleSpecifier.text);
        if (target === null) continue;
        const clause = stmt.importClause;
        if (clause?.name !== undefined) {
          addMapSet(nonTestCallers, target, 'default');
        }
        if (clause?.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            nonTestWildcards.add(target);
          } else {
            for (const el of clause.namedBindings.elements) addMapSet(nonTestCallers, target, (el.propertyName ?? el.name).text);
          }
        }
      }
    }
    const visitDynamicOrTypeImport = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) &&
        n.expression.kind === ts.SyntaxKind.ImportKeyword &&
        n.arguments.length >= 1 &&
        ts.isStringLiteralLike(n.arguments[0]!)
      ) {
        const target = resolver.resolve(normPath, n.arguments[0].text);
        if (target !== null) nonTestWildcards.add(target);
      } else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal)) {
        const target = resolver.resolve(normPath, n.argument.literal.text);
        if (target !== null) {
          if (n.qualifier === undefined) nonTestWildcards.add(target);
          else {
            let root: ts.EntityName = n.qualifier;
            while (ts.isQualifiedName(root)) root = root.left;
            addMapSet(nonTestCallers, target, root.text);
          }
        }
      }
      ts.forEachChild(n, visitDynamicOrTypeImport);
    };
    visitDynamicOrTypeImport(sf);
  }

  // Fixed-point reachability from live roots (entrypoints, bound targets, non-test importers).
  const liveFileStar = new Set<string>();
  const liveSyms = new Set<string>();
  const starQueue: string[] = [];
  const symQueue: string[] = [];
  const markStar = (file: string): void => {
    if (!liveFileStar.has(file)) {
      liveFileStar.add(file);
      starQueue.push(file);
    }
  };
  const markSym = (key: string): void => {
    if (!liveSyms.has(key)) {
      liveSyms.add(key);
      symQueue.push(key);
    }
  };
  for (const ep of pkgEntries) markStar(ep);
  for (const wf of nonTestWildcards) markStar(wf);
  for (const f of tsFiles) {
    const normPath = toPosixPath(f.path);
    if (isEntrypointPath(normPath, pkgEntries, adonisDirs)) markStar(normPath);
  }
  for (const [f, syms] of boundTargets) for (const s of syms) markSym(`${f}::${s}`);
  for (const [f, syms] of nonTestCallers) for (const s of syms) markSym(`${f}::${s}`);

  while (starQueue.length > 0 || symQueue.length > 0) {
    while (starQueue.length > 0) {
      const f = starQueue.pop()!;
      for (const target of reexportStarReverse.get(f) ?? []) markStar(target);
      const prefix = `${f}::`;
      for (const [k, targets] of reexportNamedReverse) {
        if (!k.startsWith(prefix)) continue;
        for (const t of targets) markSym(`${t.targetFile}::${t.targetSym}`);
      }
      for (const [k, targets] of reexportNamedToStar) {
        if (!k.startsWith(prefix)) continue;
        for (const target of targets) markStar(target);
      }
    }
    while (symQueue.length > 0) {
      const k = symQueue.pop()!;
      for (const t of reexportNamedReverse.get(k) ?? []) markSym(`${t.targetFile}::${t.targetSym}`);
      for (const target of reexportNamedToStar.get(k) ?? []) markStar(target);
      const sep = k.lastIndexOf('::');
      const f = k.slice(0, sep);
      const sym = k.slice(sep + 2);
      for (const target of reexportStarReverse.get(f) ?? []) markSym(`${target}::${sym}`);
    }
  }

  const exportsList: CodeExportSymbol[] = [];
  const records: CodeRecordShape[] = [];
  const exportedKeys = new Set<string>();
  const allowedW536Keys = new Set<string>();
  const exportDeclByKey = new Map<
    string,
    { readonly node: ts.Node; readonly sf: ts.SourceFile; readonly refName?: string; readonly specNode?: ts.Node }
  >();

  for (const file of tsFiles) {
    const normPath = toPosixPath(file.path);
    if (isGeneratedHygieneExempt(normPath, file.content, ctx.config, codegenDirs, lockMap)) continue;
    if (testPatterns.some(pat => matchesGlobPattern(normPath, pat))) continue;
    const isOwned = findOwningArea(normPath, owned.entries) !== undefined;
    if (!isOwned) continue;
    const isEntry = isEntrypointPath(normPath, pkgEntries, adonisDirs);
    const boundHere = boundTargets.get(normPath);
    const sf = sourceCache.get(normPath, file.content);
    const customElNames = collectCustomElementClassNames(sf);

    const markPragmaAllowed = (name: string, pragmaNode: ts.Node): boolean => {
      const pos = ts.getLineAndCharacterOfPosition(sf, pragmaNode.getStart(sf, false));
      if (hasValidCanonAllowPragma(file.content, pos.line + 1, 'W536', pos.character)) {
        allowedW536Keys.add(`${normPath}::${name}`);
        return true;
      }
      return false;
    };

    const recordExport = (
      name: string,
      kind: string,
      node: ts.Node,
      extraEntrypoint = false,
      pragmaNode: ts.Node | null = node,
    ): boolean => {
      const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
      const endLine = ts.getLineAndCharacterOfPosition(sf, node.getEnd()).line + 1;
      const key = `${normPath}::${name}`;
      exportedKeys.add(key);
      exportDeclByKey.set(key, { node, sf });
      const wasAllowed = pragmaNode !== null ? markPragmaAllowed(name, pragmaNode) : false;
      exportsList.push({
        file: normPath,
        name,
        line,
        endLine,
        kind,
        isEntrypoint: isEntry || extraEntrypoint,
        isBoundTarget: boundHere?.has(name) ?? false,
        isReexported: liveFileStar.has(normPath) || liveSyms.has(key),
        hasNonTestCaller: nonTestWildcards.has(normPath) || (nonTestCallers.get(normPath)?.has(name) ?? false),
      });
      return wasAllowed;
    };

    for (const stmt of sf.statements) {
      const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
      const exp = hasExportModifier(stmt);
      const isDef = mods?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) ?? false;
      if (
        ts.isExportDeclaration(stmt) &&
        stmt.moduleSpecifier === undefined &&
        !stmt.isTypeOnly &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        const elems = stmt.exportClause.elements;
        for (const el of elems) {
          if (el.isTypeOnly) continue;
          const localName = (el.propertyName ?? el.name).text;
          const localDecl = findLocalDecl(sf, localName);
          const localIsCustomEl =
            localDecl !== null &&
            ((ts.isClassDeclaration(localDecl.stmt) && hasCustomElementDecoratorOrReg(localDecl.stmt, customElNames)) ||
              customElNames.has(localName));
          const allowedOnItem = markPragmaAllowed(el.name.text, el);
          const allowedOnStmt = elems.length === 1 && markPragmaAllowed(el.name.text, stmt);
          const allowedOnLocal =
            localDecl !== null && (markPragmaAllowed(el.name.text, localDecl.node) || markPragmaAllowed(el.name.text, localDecl.stmt));
          if (localName !== el.name.text && (allowedOnItem || allowedOnStmt || allowedOnLocal)) {
            allowedW536Keys.add(`${normPath}::${localName}`);
          }
          recordExport(el.name.text, localDecl?.kind ?? 'symbol', el, localIsCustomEl, null);
          if (localDecl !== null) {
            exportDeclByKey.set(`${normPath}::${el.name.text}`, { node: localDecl.node, sf, refName: localName, specNode: el });
          }
        }
      } else if (ts.isFunctionDeclaration(stmt) && exp) {
        if (isDef) recordExport('default', 'function', stmt);
        else if (stmt.name !== undefined) recordExport(stmt.name.text, 'function', stmt);
      } else if (ts.isVariableStatement(stmt) && exp) {
        const decls = stmt.declarationList.declarations;
        for (const d of decls) {
          if (!ts.isIdentifier(d.name)) continue;
          const isCustomElConst = customElNames.has(d.name.text);
          const pragmaNode = decls.length === 1 ? stmt : d;
          recordExport(d.name.text, 'const', d, isCustomElConst, pragmaNode);
        }
      } else if (ts.isEnumDeclaration(stmt) && exp) {
        recordExport(stmt.name.text, 'enum', stmt);
      } else if (ts.isInterfaceDeclaration(stmt)) {
        const baseNames: string[] = [];
        for (const hc of stmt.heritageClauses ?? []) {
          for (const t of hc.types) baseNames.push(t.expression.getText(sf));
        }
        const line = ts.getLineAndCharacterOfPosition(sf, stmt.getStart(sf, false)).line + 1;
        const endLine = ts.getLineAndCharacterOfPosition(sf, stmt.getEnd()).line + 1;
        markPragmaAllowed(stmt.name.text, stmt);
        records.push({
          file: normPath,
          name: stmt.name.text,
          line,
          endLine,
          kind: 'interface',
          fields: extractMemberFields(stmt.members, sf),
          baseNames,
        });
        if (exp) recordExport(isDef ? 'default' : stmt.name.text, 'interface', stmt);
      } else if (ts.isClassDeclaration(stmt) && (stmt.name !== undefined || isDef)) {
        const { baseNames, extendsBaseNames } = extractClassHeritage(stmt, sf);
        const isCustomEl = hasCustomElementDecoratorOrReg(stmt, customElNames);
        if (stmt.name !== undefined) {
          const line = ts.getLineAndCharacterOfPosition(sf, stmt.getStart(sf, false)).line + 1;
          const endLine = ts.getLineAndCharacterOfPosition(sf, stmt.getEnd()).line + 1;
          markPragmaAllowed(stmt.name.text, stmt);
          records.push({
            file: normPath,
            name: stmt.name.text,
            line,
            endLine,
            kind: 'class',
            fields: extractMemberFields(stmt.members, sf),
            baseNames,
            extendsBaseNames,
          });
        }
        if (exp) recordExport(isDef ? 'default' : stmt.name!.text, 'class', stmt, isCustomEl);
      } else if (ts.isTypeAliasDeclaration(stmt)) {
        const fields = new Map<string, string>();
        const baseNames: string[] = [];
        const collectType = (tn: ts.TypeNode): void => {
          if (ts.isTypeLiteralNode(tn)) {
            for (const [k, v] of extractMemberFields(tn.members, sf)) fields.set(k, v);
          } else if (ts.isIntersectionTypeNode(tn)) {
            for (const part of tn.types) collectType(part);
          } else if (ts.isTypeReferenceNode(tn)) {
            baseNames.push(tn.typeName.getText(sf));
          }
        };
        collectType(stmt.type);
        if (fields.size > 0 || baseNames.length > 0) {
          const line = ts.getLineAndCharacterOfPosition(sf, stmt.getStart(sf, false)).line + 1;
          const endLine = ts.getLineAndCharacterOfPosition(sf, stmt.getEnd()).line + 1;
          markPragmaAllowed(stmt.name.text, stmt);
          records.push({ file: normPath, name: stmt.name.text, line, endLine, kind: 'type', fields, baseNames });
        }
        if (exp) recordExport(stmt.name.text, 'type', stmt);
      }
    }
  }

  const recordByName = new Map<string, CodeRecordShape>();
  for (const r of records) {
    if (!recordByName.has(r.name)) recordByName.set(r.name, r);
  }
  const enrichedExports = exportsList.map(sym => {
    if (sym.isEntrypoint || sym.kind !== 'class') return sym;
    const rec = recordByName.get(sym.name);
    if (rec !== undefined && isWebComponentOrDomClass(rec, recordByName)) {
      return { ...sym, isEntrypoint: true };
    }
    return sym;
  });

  emitIslandDiagnostics(ctx, severity, records, enrichedExports, exportDeclByKey, exportedKeys, allowedW536Keys, diags);
}

function emitIslandDiagnostics(
  ctx: TargetAnalysisContext,
  severity: 'warning' | 'error',
  records: readonly CodeRecordShape[],
  exportsList: readonly CodeExportSymbol[],
  exportDeclByKey: ReadonlyMap<
    string,
    { readonly node: ts.Node; readonly sf: ts.SourceFile; readonly refName?: string; readonly specNode?: ts.Node }
  >,
  exportedKeys: ReadonlySet<string>,
  allowedW536Keys: ReadonlySet<string>,
  diags: Diagnostic[],
): void {
  const twins = findCodeRecordAndRevisionTwins(records, ctx.program, ctx.config, allowedW536Keys);
  const results = evaluateCodeExportLiveness(exportsList, twins, allowedW536Keys);
  const emittedTwins = new Set<string>();

  for (const r of results) {
    if (r.verdict === 'code_decl_live_ok') continue;
    const { symbol, twin } = r;
    if (r.verdict === 'code_shadow_twin_w536' && twin !== undefined) {
      emittedTwins.add(`${symbol.file}::${symbol.name}`);
      emitTsHygieneDiag(diags, ctx, 'W536', symbol.file, symbol.name, `W536|${symbol.file}|twin|${symbol.name}`, () =>
        makeDiagnostic(
          'W536',
          symbol.file,
          makeSpan({ line: symbol.line, col: 1, offset: 0 }, { line: symbol.endLine, col: 1, offset: 0 }),
          `Code declaration "${symbol.name}" is a shadow/revision twin of "${twin.twinName}" (${twin.reason}, ${Math.round(twin.similarity * 100)}%).`,
          { severity, hint: `Consolidate "${symbol.name}" with "${twin.twinName}" or extend the shared base type.` },
        ),
      );
    } else if (r.verdict === 'code_test_only_or_dead_export_w536') {
      const declInfo = exportDeclByKey.get(`${symbol.file}::${symbol.name}`);
      const usedLocally =
        declInfo !== undefined && hasIntraFileReference(declInfo.refName ?? symbol.name, declInfo.node, declInfo.sf, declInfo.specNode);
      const message = usedLocally
        ? `Exported ${symbol.kind} "${symbol.name}" is used only within its own file (no external non-test callers, re-exports, entrypoints, or Canon binds).`
        : `Exported ${symbol.kind} "${symbol.name}" has no non-test callers, re-exports, entrypoints, or Canon binds.`;
      const hint = usedLocally
        ? `Drop the superfluous "export" keyword from "${symbol.name}" or wire it from a live entrypoint/bind.`
        : `Remove dead export "${symbol.name}", drop "export", or wire it from a live entrypoint/bind.`;
      emitTsHygieneDiag(diags, ctx, 'W536', symbol.file, symbol.name, `W536|${symbol.file}|island|${symbol.name}`, () =>
        makeDiagnostic(
          'W536',
          symbol.file,
          makeSpan({ line: symbol.line, col: 1, offset: 0 }, { line: symbol.endLine, col: 1, offset: 0 }),
          message,
          { severity, hint },
        ),
      );
    }
  }

  // Also emit un-exported local record twins not already covered by `exportsList`.
  for (const twin of twins) {
    const key = `${twin.record.file}::${twin.record.name}`;
    if (emittedTwins.has(key) || exportedKeys.has(key) || allowedW536Keys.has(key)) continue;
    emitTsHygieneDiag(diags, ctx, 'W536', twin.record.file, twin.record.name, `W536|${twin.record.file}|twin|${twin.record.name}`, () =>
      makeDiagnostic(
        'W536',
        twin.record.file,
        makeSpan({ line: twin.record.line, col: 1, offset: 0 }, { line: twin.record.endLine, col: 1, offset: 0 }),
        `Record "${twin.record.name}" is a shadow/revision twin of "${twin.twinName}" (${twin.reason}, ${Math.round(twin.similarity * 100)}%).`,
        { severity, hint: `Consolidate "${twin.record.name}" with "${twin.twinName}" or extend the shared base type.` },
      ),
    );
  }
}
