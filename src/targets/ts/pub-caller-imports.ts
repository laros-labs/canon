/**
 * Module-specifier matchers and import collectors for `E518` / `W518` unused-`pub`
 * analysis (split from `pub-callers.ts` to keep files ≤ 400 lines).
 */

import ts from 'typescript';
import { TS_GENERATED_COMPANION_KINDS } from '../../core/config-codegen.ts';
import type { AreaEnv } from '../../core/env.ts';
import type { OrderedTypeEntry } from '../../core/ir/name-tables.ts';
import type { EnumCompanionNames } from './codegen/enum-companion-names.ts';
import { typeKey } from './codegen/names.ts';
import type { TsSourceCache } from './ts-source-cache.ts';

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function suffixAlternatives(fileSuffix: string, includeModuleExts = false): string {
  const extMatch = /\.(ts|mts|cts|tsx|js|mjs|cjs|jsx)$/.exec(fileSuffix);
  if (extMatch === null) return escapeRegex(fileSuffix);
  const stem = fileSuffix.slice(0, extMatch.index);
  const escStem = escapeRegex(stem);
  if (includeModuleExts) {
    return `(?:${escapeRegex(fileSuffix)}|${escStem}\\.(?:ts|js|mts|mjs|cts|cjs|tsx|jsx)|${escStem})`;
  }
  const jsExt =
    extMatch[1] === 'mts' || extMatch[1] === 'mjs'
      ? '.mjs'
      : extMatch[1] === 'cts' || extMatch[1] === 'cjs'
        ? '.cjs'
        : extMatch[1] === 'tsx' || extMatch[1] === 'jsx'
          ? '.jsx'
          : '.js';
  return `(?:${escapeRegex(fileSuffix)}|${escapeRegex(stem + jsExt)}|${escStem})`;
}

export function buildGeneratedModuleRegex(fileSuffix: string): RegExp {
  const sfx =
    fileSuffix === '.canon.ts' || fileSuffix === '.canon.js'
      ? suffixAlternatives(fileSuffix)
      : `(?:${suffixAlternatives(fileSuffix)}|${suffixAlternatives('.canon.ts')})`;
  return new RegExp(`(?:^|/)([A-Za-z0-9_]+)\\.(${TS_GENERATED_COMPANION_KINDS.join('|')})${sfx}$`);
}

export function buildZodModuleRegexes(fileSuffix: string, defaultZodSuffix: string, zodFileSuffix?: string): readonly RegExp[] {
  const suffixes = new Set<string>([`.zod${fileSuffix}`, defaultZodSuffix]);
  if (zodFileSuffix !== undefined && zodFileSuffix.length > 0) suffixes.add(zodFileSuffix);
  return [...suffixes].map(sfx => new RegExp(`(?:^|/)([A-Za-z0-9_]+)${suffixAlternatives(sfx, true)}$`));
}

function matchGeneratedModule(
  specifier: string,
  modRx: RegExp,
  zodRxs: readonly RegExp[],
): { readonly areaName: string; readonly kind: string } | null {
  const m = modRx.exec(specifier);
  if (m !== null) return { areaName: m[1]!, kind: m[2]! };
  for (const zrx of zodRxs) {
    const zm = zrx.exec(specifier);
    if (zm !== null) return { areaName: zm[1]!, kind: 'zod' };
  }
  return null;
}

function addToAreaSet(map: Map<string, Set<string>>, areaName: string, symbolName: string): void {
  let set = map.get(areaName);
  if (set === undefined) {
    set = new Set<string>();
    map.set(areaName, set);
  }
  set.add(symbolName);
}

export function recordSpecImports(
  filePath: string,
  content: string,
  modRx: RegExp,
  zodRxs: readonly RegExp[],
  areas: ReadonlyMap<string, AreaEnv>,
  importedByArea: Map<string, Set<string>>,
  wildcardKeys: Set<string>,
  typeImportedByArea: Map<string, Set<string>>,
  typeWildcardKeys: Set<string>,
  sourceCache?: TsSourceCache,
): void {
  const sf =
    sourceCache !== undefined ? sourceCache.get(filePath, content) : ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, false);
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const match = matchGeneratedModule(stmt.moduleSpecifier.text, modRx, zodRxs);
      if (match === null || !areas.has(match.areaName)) continue;
      const { areaName, kind } = match;
      const stmtTypeOnly = stmt.importClause?.isTypeOnly === true;
      const bindings = stmt.importClause?.namedBindings;
      if (bindings === undefined) continue;
      if (ts.isNamespaceImport(bindings)) {
        typeWildcardKeys.add(`${areaName}:${kind}`);
        if (!stmtTypeOnly) wildcardKeys.add(`${areaName}:${kind}`);
      } else if (ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const sym = (el.propertyName ?? el.name).text;
          addToAreaSet(typeImportedByArea, areaName, sym);
          if (!stmtTypeOnly && !el.isTypeOnly) addToAreaSet(importedByArea, areaName, sym);
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier !== undefined && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const match = matchGeneratedModule(stmt.moduleSpecifier.text, modRx, zodRxs);
      if (match === null || !areas.has(match.areaName)) continue;
      const { areaName, kind } = match;
      const stmtTypeOnly = stmt.isTypeOnly === true;
      if (stmt.exportClause === undefined) {
        typeWildcardKeys.add(`${areaName}:${kind}`);
        if (!stmtTypeOnly) wildcardKeys.add(`${areaName}:${kind}`);
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const sym = (el.propertyName ?? el.name).text;
          addToAreaSet(typeImportedByArea, areaName, sym);
          if (!stmtTypeOnly && !el.isTypeOnly) addToAreaSet(importedByArea, areaName, sym);
        }
      }
    }
  }
  const visitDynamic = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0]!)
    ) {
      const match = matchGeneratedModule(node.arguments[0].text, modRx, zodRxs);
      if (match !== null && areas.has(match.areaName)) {
        wildcardKeys.add(`${match.areaName}:${match.kind}`);
        typeWildcardKeys.add(`${match.areaName}:${match.kind}`);
      }
    }
    ts.forEachChild(node, visitDynamic);
  };
  visitDynamic(sf);
}

export function isTypeDirectlyImported(
  td: OrderedTypeEntry,
  areaName: string,
  typeImported: ReadonlySet<string> | undefined,
  companions: ReadonlyMap<string, EnumCompanionNames>,
): boolean {
  if (typeImported === undefined) return false;
  if (typeImported.has(td.tsName)) return true;
  if (
    td.areaName === areaName &&
    (typeImported.has(`decode${td.tsName}`) ||
      typeImported.has(`assert${td.tsName}`) ||
      typeImported.has(`${td.tsName}WireSchema`) ||
      typeImported.has(`${td.tsName}Schema`) ||
      typeImported.has(`${td.tsName}Codec`) ||
      typeImported.has(`${td.tsName}Wire`) ||
      typeImported.has(`${td.tsName}Domain`))
  ) {
    return true;
  }
  const comp = companions.get(typeKey(td.areaName, td.origName));
  if (comp === undefined) return false;
  return (
    typeImported.has(comp.members) ||
    (comp.ordinal !== undefined && typeImported.has(comp.ordinal)) ||
    (comp.bottom !== undefined && typeImported.has(comp.bottom)) ||
    (comp.top !== undefined && typeImported.has(comp.top)) ||
    (comp.join !== undefined && typeImported.has(comp.join)) ||
    (comp.meet !== undefined && typeImported.has(comp.meet)) ||
    (comp.leq !== undefined && typeImported.has(comp.leq))
  );
}
