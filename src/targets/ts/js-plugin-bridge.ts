/**
 * JavaScript (`javascript` / `js` / `jsdoc`) target analyzer bridge reusing the
 * `src/targets/ts/` TypeScript Compiler API pipeline with `targetFlavor: 'javascript'`.
 */

import type { Diagnostic } from '../../core/diagnostics.ts';
import type { CodeSurfaceDelta, TargetAnalysisContext, TargetCodeSurfaceContext, TargetReuseContext, TargetReuseResult } from '../../core/target.ts';
import { analyzeTsBoundaries } from './boundaries.ts';
import { resolveJsTargetConfig, type JsTargetConfig } from './config.ts';
import { analyzeTsCodeSurface, analyzeTsHygiene } from './hygiene.ts';
import { analyzeTsReuse } from './reuse-check.ts';

export { resolveJsTargetConfig, type JsTargetConfig };

export function analyzeJsBoundaries(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  return analyzeTsBoundaries(ctx, 'javascript');
}

export function analyzeJsHygiene(ctx: TargetAnalysisContext): readonly Diagnostic[] {
  return analyzeTsHygiene(ctx, undefined, 'javascript');
}

export function analyzeJsCodeSurface(ctx: TargetCodeSurfaceContext): CodeSurfaceDelta {
  return analyzeTsCodeSurface(ctx, 'javascript');
}

export function analyzeJsReuse(ctx: TargetReuseContext): TargetReuseResult {
  return analyzeTsReuse(ctx, 'javascript');
}
