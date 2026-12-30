import ts from 'typescript';
import { findMultiCreateAction } from '../../core/adapter-step.ts';
import { ensureAreaExternPlans } from '../../core/checker/extern-check.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { isExternalArea } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { clauseMatchesTsFamilyTarget, type TsFamilyTargetFlavor } from './target-match.ts';
import { unwrapType } from '../../core/types.ts';
import { irExprUsesTemporalOrStateRefs } from './eval-bridge.ts';
import { emitTargetDiag, loadBoundModuleFile, resolveBoundExport } from './schema-check.ts';
import type { TsTargetWorkspace } from './ts-program.ts';

function isAnyOrGenericFunction(type: ts.Type): boolean {
  if ((type.flags & ts.TypeFlags.Any) !== 0) return true;
  if (type.getSymbol()?.name === 'Function') return true;
  if (type.isUnion()) return type.types.some(isAnyOrGenericFunction);
  return false;
}

function minRequiredParams(sig: ts.Signature): number {
  let count = 0;
  for (const p of sig.getParameters()) {
    if (p.name === 'this') continue;
    if ((p.flags & ts.SymbolFlags.Optional) !== 0) continue;
    const decl = p.valueDeclaration ?? p.declarations?.[0];
    if (
      decl !== undefined &&
      ts.isParameter(decl) &&
      (decl.questionToken !== undefined || decl.initializer !== undefined || decl.dotDotDotToken !== undefined)
    ) {
      continue;
    }
    count++;
  }
  return count;
}

/** Verifies Canon `binds fn` and `binds adapter` endpoints and TypeScript signatures/capabilities (`E501`, `E502`, `E510`). */
export function checkBindsFnsAndAdapters(
  ctx: TargetAnalysisContext,
  ws: TsTargetWorkspace,
  diags: Diagnostic[],
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): void {
  for (const area of ctx.program.areaOrder) {
    if (isExternalArea(area)) continue;
    for (const clause of area.header.clauses) {
      if (clause.kind !== 'binds_fn' && clause.kind !== 'binds_adapter') continue;
      if (!clauseMatchesTsFamilyTarget(clause.forTarget?.name, targetFlavor)) continue;
      const modSpec = clause.endpoint.module.value;
      const exportName = clause.endpoint.exportName.name;
      const kindLabel = clause.kind === 'binds_fn' ? 'function' : 'adapter';
      const boundFile = loadBoundModuleFile(modSpec, area.file, ws, true);
      if (boundFile === null) {
        emitTargetDiag(
          diags,
          'E501',
          area.file,
          clause.endpoint.module.span,
          `Bound ${kindLabel} module "${modSpec}" not found for "${clause.name.name}".`,
          area.areaName,
        );
        continue;
      }

      const resolved = resolveBoundExport(boundFile, exportName, ws);
      if (!resolved.found) {
        emitTargetDiag(
          diags,
          'E501',
          area.file,
          clause.endpoint.exportName.span,
          `Bound export "${exportName}" not found in "${modSpec}".`,
          area.areaName,
        );
        continue;
      }

      if (resolved.symbol === undefined) continue;
      const decl = resolved.symbol.valueDeclaration ?? resolved.symbol.declarations?.[0] ?? resolved.sf;
      const type = ws.checker.getTypeOfSymbolAtLocation(resolved.symbol, decl);

      if (clause.kind === 'binds_fn') {
        if ((resolved.symbol.flags & ts.SymbolFlags.Value) === 0) {
          emitTargetDiag(
            diags,
            'E502',
            area.file,
            clause.span,
            `Bound export "${exportName}" for "binds fn ${clause.name.name}" is not a runtime value.`,
            area.areaName,
          );
          continue;
        }
        const callable = area.callables.get(clause.name.name);
        if (isAnyOrGenericFunction(type)) continue;
        const sigs = type.getCallSignatures();
        if (sigs.length === 0) {
          const isSchemaPred =
            callable !== undefined &&
            'returnType' in callable &&
            callable.params.length === 1 &&
            unwrapType(callable.returnType).kind === 'bool' &&
            (type.getProperty('safeParse') !== undefined ||
              type.getProperty('~standard') !== undefined ||
              (type.flags & ts.TypeFlags.Unknown) !== 0);
          if (isSchemaPred) continue;
          emitTargetDiag(
            diags,
            'E502',
            area.file,
            clause.span,
            `Bound export "${exportName}" for "binds fn ${clause.name.name}" is not callable.`,
            area.areaName,
          );
          continue;
        }
        if (callable !== undefined && (callable.kind === 'binds_fn' || callable.kind === 'rule' || callable.kind === 'grid')) {
          const externPlan =
            callable.kind === 'binds_fn' && callable.isExternFn === true
              ? ensureAreaExternPlans(area, ctx.program).get(clause.name.name)
              : undefined;
          const canonParamCount = externPlan !== undefined ? externPlan.params.length : callable.params.length;
          if (!sigs.some(s => minRequiredParams(s) <= canonParamCount)) {
            const minNeeded = Math.min(...sigs.map(minRequiredParams));
            emitTargetDiag(
              diags,
              'E502',
              area.file,
              clause.span,
              `Bound function "${exportName}" requires ${minNeeded} argument(s), but Canon "${clause.name.name}" provides ${canonParamCount}.`,
              area.areaName,
            );
          }
        }
      } else {
        if ((type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) !== 0) continue;
        const isObjLike = (type.flags & ts.TypeFlags.Object) !== 0 && type.getCallSignatures().length === 0;
        if (!isObjLike) continue;
        const hasInit = type.getProperty('init') !== undefined;
        const hasStep = type.getProperty('step') !== undefined;
        if (!hasInit || !hasStep) {
          const missing = [...(!hasInit ? ['init'] : []), ...(!hasStep ? ['step'] : [])];
          emitTargetDiag(
            diags,
            'E502',
            area.file,
            clause.span,
            `Bound adapter "${exportName}" for "${clause.name.name}" is missing required method(s): ${missing.join(', ')}.`,
            area.areaName,
          );
          continue;
        }
        const multiCreate = findMultiCreateAction(area, ctx.program);
        const irArea = getOrLowerArea(area, ctx.program);
        const anyLaws = irArea.laws.filter(l => l.mode === 'any' && l.adapters.includes(clause.name.name));
        const hasProject = type.getProperty('project') !== undefined;
        const hasHydrate = type.getProperty('hydrate') !== undefined;
        if (multiCreate !== null && !hasProject) {
          emitTargetDiag(
            diags,
            'E510',
            area.file,
            clause.span,
            `Bound adapter "${exportName}" for "${clause.name.name}" is missing "project" required by multi-create action "${multiCreate.actionName}" (${multiCreate.entityName} x${multiCreate.count}).`,
            area.areaName,
          );
        } else {
          const projectLaw = anyLaws.find(
            l => !l.hasStepQuantifier || irExprUsesTemporalOrStateRefs(l.where) || irExprUsesTemporalOrStateRefs(l.body),
          );
          if (projectLaw !== undefined && !hasProject) {
            emitTargetDiag(
              diags,
              'E510',
              area.file,
              clause.span,
              `Bound adapter "${exportName}" for "${clause.name.name}" is missing required method "project" for [any] law "${projectLaw.name}".`,
              area.areaName,
            );
          }
        }
        if (anyLaws.length > 0 && !hasHydrate) {
          emitTargetDiag(
            diags,
            'E510',
            area.file,
            clause.span,
            `Bound adapter "${exportName}" for "${clause.name.name}" is missing required method "hydrate" for [any] law "${anyLaws[0]!.name}".`,
            area.areaName,
          );
        }
      }
    }
  }
}
