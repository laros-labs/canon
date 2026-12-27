/**
 * TypeScript AST extractor for Type-3 / pipeline clone detection:
 * 1. Compound sub-block skeletons (`if` / `for` / `for..of` / `for..in` / `while` / `switch`).
 * 2. Ordered upstream call-sequence profiles and sibling-adapter hook detection.
 */

import ts from 'typescript';
import { buildTokenShingles } from '../../core/clone-groups.ts';
import type { PipelineFunctionProfile, SubBlockCloneSkeleton } from '../../core/clone-pipeline.ts';
import {
  SHINGLE_WIDTH,
  collectSkeletonTokens,
  extractNamedFunctionTarget,
  isNestedFunctionNode,
} from './ast-skeleton.ts';
import { resolveRelPosix } from './code-hygiene-islands.ts';

const ENCLOSING_FN_MIN_NODES = 250;
const SUBBLOCK_MIN_NODES = 60;
const EXT_RE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
const SIBLING_ROOT_GROUPS = new Set([
  'packages',
  'apps',
  'shells',
  'targets',
  'adapters',
  'plugins',
  'providers',
  'connectors',
  'integrations',
  'drivers',
  'backends',
]);

type ImportBinding =
  | { readonly kind: 'symbol'; readonly mod: string; readonly sym: string }
  | { readonly kind: 'namespace'; readonly mod: string };

export interface TsPipelineArtifacts {
  readonly subBlocks: readonly SubBlockCloneSkeleton[];
  readonly pipelineProfiles: readonly PipelineFunctionProfile[];
}

function parentDir(normPath: string): string {
  const idx = normPath.lastIndexOf('/');
  return idx >= 0 ? normPath.slice(0, idx) : '';
}

function stripExt(normPath: string): string {
  return normPath.replace(EXT_RE, '');
}

function normalizeUpstreamModule(normPath: string, fileDir: string, fileStem: string, spec: string): string | null {
  if (spec.startsWith('node:') || spec.startsWith('bun:')) return null;
  if (spec.startsWith('./') || spec.startsWith('../')) {
    const resolved = stripExt(resolveRelPosix(fileDir, spec));
    if (resolved === fileStem || parentDir(resolved) === fileDir) return null;
    return resolved;
  }
  return spec;
}

function collectImportBindings(normPath: string, sf: ts.SourceFile): ReadonlyMap<string, ImportBinding> {
  const bindings = new Map<string, ImportBinding>();
  const fileDir = parentDir(normPath);
  const fileStem = stripExt(normPath);

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const clause = stmt.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;
    const mod = normalizeUpstreamModule(normPath, fileDir, fileStem, stmt.moduleSpecifier.text);
    if (mod === null) continue;

    if (clause.name !== undefined) {
      bindings.set(clause.name.text, { kind: 'symbol', mod, sym: 'default' });
    }
    const named = clause.namedBindings;
    if (named === undefined) continue;
    if (ts.isNamespaceImport(named)) {
      bindings.set(named.name.text, { kind: 'namespace', mod });
    } else if (ts.isNamedImports(named)) {
      for (const el of named.elements) {
        if (el.isTypeOnly) continue;
        bindings.set(el.name.text, { kind: 'symbol', mod, sym: (el.propertyName ?? el.name).text });
      }
    }
  }
  return bindings;
}

function computeSiblingGroupKey(normPath: string): string | null {
  const segs = normPath.split('/');
  if (segs.length >= 3 && SIBLING_ROOT_GROUPS.has(segs[0]!)) {
    return segs[0]!;
  }
  if (segs.length >= 4) {
    return `${segs[0]!}/${segs[1]!}`;
  }
  return null;
}

function isDirectSiblingRootFile(normPath: string, siblingGroupKey: string | null): boolean {
  if (siblingGroupKey === null) return false;
  return normPath.slice(siblingGroupKey.length + 1).split('/').filter(Boolean).length === 2;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some(m => m.kind === kind) ?? false;
}

function isExportedFunctionNode(node: ts.Node): boolean {
  if (ts.isFunctionDeclaration(node)) {
    return hasModifier(node, ts.SyntaxKind.ExportKeyword);
  }
  if (ts.isVariableDeclaration(node)) {
    const list = node.parent;
    const stmt = list?.parent;
    return stmt !== undefined && ts.isVariableStatement(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
  }
  if (ts.isMethodDeclaration(node)) {
    if (hasModifier(node, ts.SyntaxKind.PrivateKeyword) || hasModifier(node, ts.SyntaxKind.ProtectedKeyword)) {
      return false;
    }
    const owner = node.parent;
    if (owner === undefined) return false;
    if (ts.isClassDeclaration(owner)) {
      return hasModifier(owner, ts.SyntaxKind.ExportKeyword);
    }
    if (ts.isObjectLiteralExpression(owner)) {
      const p = owner.parent;
      if (p !== undefined && ts.isExportAssignment(p)) return true;
      if (p !== undefined && ts.isVariableDeclaration(p)) {
        const stmt = p.parent?.parent;
        return stmt !== undefined && ts.isVariableStatement(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      }
    }
  }
  return false;
}

function compoundStmtKind(node: ts.Node): string | null {
  if (ts.isIfStatement(node)) return 'if';
  if (ts.isForStatement(node)) return 'for';
  if (ts.isForOfStatement(node)) return 'for_of';
  if (ts.isForInStatement(node)) return 'for_in';
  if (ts.isWhileStatement(node)) return 'while';
  if (ts.isSwitchStatement(node)) return 'switch';
  return null;
}

function collectSubBlocks(
  normPath: string,
  sf: ts.SourceFile,
  parentName: string,
  body: ts.Node,
  out: SubBlockCloneSkeleton[],
): void {
  const visit = (node: ts.Node): void => {
    const kind = compoundStmtKind(node);
    if (kind !== null) {
      const tokens = collectSkeletonTokens(node, sf);
      if (tokens.length >= SUBBLOCK_MIN_NODES) {
        const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
        const endLine = ts.getLineAndCharacterOfPosition(sf, node.getEnd()).line + 1;
        out.push({
          file: normPath,
          name: `${parentName}::${kind}@${line}`,
          line,
          endLine,
          nodeCount: tokens.length,
          exactKey: tokens.join(','),
          shingles: buildTokenShingles(tokens, SHINGLE_WIDTH),
          parentName,
        });
      }
    }
    ts.forEachChild(node, child => {
      if (child !== body && isNestedFunctionNode(child)) return;
      visit(child);
    });
  };
  visit(body);
}

function collectUpstreamCalls(body: ts.Node, bindings: ReadonlyMap<string, ImportBinding>): readonly string[] {
  if (bindings.size === 0) return [];
  const calls: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) {
        const b = bindings.get(callee.text);
        if (b !== undefined && b.kind === 'symbol') {
          calls.push(`${b.mod}::${b.sym}`);
        }
      } else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
        const b = bindings.get(callee.expression.text);
        if (b !== undefined && b.kind === 'namespace') {
          calls.push(`${b.mod}::${callee.name.text}`);
        }
      }
    }
    ts.forEachChild(node, child => {
      if (child !== body && isNestedFunctionNode(child)) return;
      visit(child);
    });
  };
  visit(body);
  return calls;
}

/**
 * Extracts compound sub-block clone skeletons and upstream pipeline call profiles
 * for a single TypeScript source file.
 */
export function extractTsPipelineArtifacts(normPath: string, sf: ts.SourceFile): TsPipelineArtifacts {
  const bindings = collectImportBindings(normPath, sf);
  const siblingGroupKey = computeSiblingGroupKey(normPath);
  const inDirectSiblingRoot = isDirectSiblingRootFile(normPath, siblingGroupKey);
  const subBlocks: SubBlockCloneSkeleton[] = [];
  const pipelineProfiles: PipelineFunctionProfile[] = [];

  const walk = (node: ts.Node): void => {
    const target = extractNamedFunctionTarget(node, sf);
    if (target !== null) {
      const tokens = collectSkeletonTokens(target.body, sf);
      const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
      const endLine = ts.getLineAndCharacterOfPosition(sf, node.getEnd()).line + 1;
      if (tokens.length >= ENCLOSING_FN_MIN_NODES) {
        collectSubBlocks(normPath, sf, target.name, target.body, subBlocks);
      }
      const upstreamCalls = collectUpstreamCalls(target.body, bindings);
      const isExported = isExportedFunctionNode(node);
      const isExportedHook = isExported && inDirectSiblingRoot;
      if (upstreamCalls.length > 0 || isExportedHook) {
        pipelineProfiles.push({
          file: normPath,
          name: target.name,
          line,
          endLine,
          nodeCount: tokens.length,
          isExportedHook,
          siblingGroupKey,
          upstreamCalls,
        });
      }
    }
    ts.forEachChild(node, walk);
  };

  walk(sf);
  return { subBlocks, pipelineProfiles };
}
