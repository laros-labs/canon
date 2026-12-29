/**
 * Python thin-adapter honesty lints (`W421` and `W422`).
 * Extracts Python AST summaries and delegates gating, classification, and diagnostics
 * to pure Core `runTargetAdapterLints`.
 */

import { runTargetAdapterLints, type AdapterActionHookMetrics, type AdapterHelperSummary } from '../../core/index.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { PY_AST_ADAPTER_LINTS_SCRIPT } from './py-ast-adapter-lints.ts';
import { resolvePythonTargetConfig, runPythonJson } from './py-exec.ts';

interface PyAdapterLintsOut {
  readonly helpers: readonly AdapterHelperSummary[];
  readonly hooks: readonly AdapterActionHookMetrics[];
}

/** Runs Python `W421` and `W422` thin-adapter lints gated under `[hygiene].adapter_honesty`. */
export function analyzePythonAdapterLints(
  ctx: TargetAnalysisContext,
  pyFiles: readonly { readonly path: string; readonly content: string }[],
  diags: Diagnostic[],
): void {
  if (pyFiles.length === 0) return;
  runTargetAdapterLints({
    ctx,
    targetOrIsPython: true,
    targetLabel: 'Python',
    pragmaCommentPrefix: '#',
    diags,
    extract: ({ adapterPaths, specEnumNames }) => {
      const script = `import sys\ninput_json = sys.stdin.read()\n${PY_AST_ADAPTER_LINTS_SCRIPT}`;
      const res = runPythonJson<Record<string, unknown>, PyAdapterLintsOut>(
        ctx.workspaceRoot,
        script,
        {
          files: pyFiles.map(f => ({ path: toPosixPath(f.path), content: f.content })),
          adapterPaths: [...adapterPaths],
          specEnumNames: [...specEnumNames],
        },
        60_000,
        resolvePythonTargetConfig(ctx.config).python,
      );
      if (!res.ok) return null;
      return {
        helpers: res.data.helpers,
        hooks: res.data.hooks,
        fileContentsByNorm: new Map(pyFiles.map(f => [toPosixPath(f.path), f.content] as const)),
      };
    },
  });
}
