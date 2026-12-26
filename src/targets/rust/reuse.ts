import type { Diagnostic } from '../../core/diagnostics.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { TargetReuseContext, TargetReuseResult, TargetReuseSuggestion } from '../../core/target.ts';
import { collectRustItemsRecursive, isGeneratedRustPath, isRustSourceFile, makeRsDiag, parseRustWorkspace } from './boundaries-helpers.ts';
import { collectIdentRefs, extractRustFileSkeletons, parseRustFile } from './rs-ast/index.ts';

/**
 * Enforces `E709` (`must_reuse` & `forbid_reimplementation`) and produces reuse suggestions for Rust files.
 */
export function analyzeRustReuse(ctx: TargetReuseContext): TargetReuseResult {
  const diagnostics: Diagnostic[] = [];
  const satisfied = new Set<string>();
  const suggestions: TargetReuseSuggestion[] = [];
  const domainSet = new Set(ctx.domainTypeNames);
  const parsedWorkspace = parseRustWorkspace(ctx.files);

  // Collect reuse suggestions from existing pub fns matching domain type names.
  for (const file of parsedWorkspace) {
    if (isGeneratedRustPath(file.path)) continue;
    for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
      if (inCfgTest || item.kind !== 'fn' || item.vis.kind !== 'pub') continue;
      const sigText = `${item.params.map(p => p.typeText ?? '').join(', ')} -> ${item.returnType ?? '()'}`;
      const matchedTypes = [...domainSet].filter(t => sigText.includes(t));
      if (matchedTypes.length > 0) {
        suggestions.push({
          file: file.path,
          exportName: item.name,
          signature: `pub fn ${item.name}(${item.params.map(p => p.pattern + (p.typeText ? `: ${p.typeText}` : '')).join(', ')})${item.returnType ? ` -> ${item.returnType}` : ''}`,
          matchedTypes,
        });
      }
    }
  }

  // Track which `must_reuse` symbols are referenced by changed Rust files.
  const allRefs = new Set<string>();
  for (const changed of ctx.changedFiles) {
    const norm = toPosixPath(changed.path);
    if (!isRustSourceFile(norm) || !changed.headContent) continue;
    const ast = parseRustFile(changed.headContent, norm);
    for (const ref of collectIdentRefs(ast.tokens)) allRefs.add(ref.name);
  }
  for (const req of ctx.mustReuseRefs) {
    const key = `${req.area}::${req.symbol}`;
    if (allRefs.has(req.symbol)) satisfied.add(key);
  }

  // `E709`: detect reimplemented function skeletons when `forbid_reimplementation` is set.
  if (ctx.forbidReimplementation) {
    const minNodes = ctx.config.hygiene.min_clone_nodes ?? 20;
    const existingKeys = new Map<string, { file: string; name: string; line: number }>();
    const changedPaths = new Set(ctx.changedFiles.map(c => toPosixPath(c.path)));

    for (const file of parsedWorkspace) {
      if (isGeneratedRustPath(file.path) || changedPaths.has(file.path)) continue;
      for (const skel of extractRustFileSkeletons(file.ast, minNodes)) {
        if (!existingKeys.has(skel.exactKey)) {
          existingKeys.set(skel.exactKey, { file: file.path, name: skel.name, line: skel.line });
        }
      }
    }

    for (const changed of ctx.changedFiles) {
      const norm = toPosixPath(changed.path);
      if (!isRustSourceFile(norm) || isGeneratedRustPath(norm) || !changed.headContent) continue;
      const headAst = parseRustFile(changed.headContent, norm);
      const baseKeys = new Set(
        changed.baseContent ? extractRustFileSkeletons(parseRustFile(changed.baseContent, norm), minNodes).map(s => s.exactKey) : [],
      );
      for (const skel of extractRustFileSkeletons(headAst, minNodes)) {
        if (baseKeys.has(skel.exactKey)) continue;
        const match = existingKeys.get(skel.exactKey);
        if (match) {
          diagnostics.push(
            makeRsDiag(
              'E709',
              norm,
              { start: 0, end: 0, line: skel.line, col: 1, endLine: skel.endLine, endCol: 1 },
              `Reimplemented Rust function "${skel.name}" matches existing "${match.name}" in "${match.file}:${match.line}". Reuse it instead.`,
            ),
          );
        }
      }
    }
  }

  return { diagnostics, satisfiedMustReuseKeys: [...satisfied], suggestions };
}
