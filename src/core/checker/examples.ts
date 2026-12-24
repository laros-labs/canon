import type { ExampleDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import { bindLocal, checkExpr, checkRecordFields, diag, makeBaseContext, resolveNamedTypeRefForExpr, synthExpr } from '../expr.ts';
import { containsNeverType, formatSemType, unwrapType, type SemType } from '../types.ts';
import { checkCreateExprType, type OnMatchExpr } from './shared.ts';

export function checkExampleDecl(
  decl: ExampleDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const ctx = makeBaseContext(area, program, diags, 'example', { onMatchExpr });
  const atomGivenCounts = new Map<string, number>();
  const seenStateFields = new Set<string>();

  for (const g of decl.givens) {
    if (g.kind === 'state') {
      const ownerAreaName = g.area?.name ?? area.areaName;
      if (g.area !== undefined && !area.readsAreas.has(g.area.name) && !area.transitiveReadsAreas.has(g.area.name)) {
        diag(ctx, 'E201', g.area.span, `Area "${g.area.name}" is not listed in "reads" of area "${area.areaName}".`);
        synthExpr(g.value, ctx);
        continue;
      }
      const targetArea = g.area !== undefined ? program.areas.get(g.area.name) : area;
      const sf = targetArea?.stateFields.get(g.field.name);
      if (sf === undefined) {
        diag(ctx, 'E201', g.field.span, `Unknown state field "${g.field.name}" in area "${ownerAreaName}".`);
        synthExpr(g.value, ctx);
        continue;
      }
      const key = `${ownerAreaName}::${g.field.name}`;
      if (seenStateFields.has(key)) {
        diag(ctx, 'E221', g.span, `Duplicate "given ${g.area !== undefined ? `${g.area.name}::` : ''}state.${g.field.name}" override.`);
        synthExpr(g.value, ctx);
        continue;
      }
      seenStateFields.add(key);
      checkExpr(g.value, sf.type, ctx);
      continue;
    }
    if (g.kind === 'typed') {
      const rawT = resolveNamedTypeRefForExpr(ctx, g.typeRef);
      const t = unwrapType(rawT);
      if (t.kind === 'atom') {
        const key = `${t.area}::${t.name}`;
        const nextCount = (atomGivenCounts.get(key) ?? 0) + 1;
        atomGivenCounts.set(key, nextCount);
        const ownerArea = program.areas.get(t.area);
        const atomDecl = ownerArea?.types.get(t.name)?.decl;
        if (atomDecl !== undefined && atomDecl.kind === 'AtomDecl' && atomDecl.bound !== undefined) {
          const boundVal = Number(atomDecl.bound.value);
          if (Number.isSafeInteger(boundVal) && nextCount > boundVal) {
            diag(
              ctx,
              'E410',
              g.span,
              `Example "${decl.name.value}" declares ${nextCount} given instance(s) of atom "${t.name}", exceeding bound ${boundVal}.`,
            );
          }
        }
      }
      if (g.fields !== undefined) {
        if (t.kind === 'entity') {
          checkCreateExprType(g.typeRef, g.fields, g.span, ctx, { allowReadsForeign: true, requireExplicit: true });
        } else if (t.kind === 'record' || t.kind === 'atom') {
          checkRecordFields(g.fields, t.fields, rawT, g.span, ctx);
        } else if (t.kind !== 'error') {
          diag(ctx, 'E205', g.span, `Cannot initialize "${formatSemType(rawT)}" with field block in "given".`);
        }
      }
      bindLocal(ctx, g.name, rawT, 'Given binding');
    } else if (g.value.kind === 'CreateExpr') {
      if (g.value.when !== undefined) {
        diag(ctx, 'E205', g.value.when.span, `"given create" cannot use a "when" clause; seed concrete instances directly.`);
      }
      const entT = checkCreateExprType(g.value.entityRef, g.value.fields, g.value.span, ctx, { allowReadsForeign: true });
      bindLocal(ctx, g.name, entT, 'Given binding');
    } else {
      const valT = synthExpr(g.value, ctx);
      if (valT.kind !== 'error' && containsNeverType(valT)) {
        diag(ctx, 'E208', g.value.span, `Cannot infer complete type for given "${g.name.name}" (${formatSemType(valT)}).`);
      }
      bindLocal(ctx, g.name, valT, 'Given binding');
    }
  }

  let hasExpect = false;
  for (const s of decl.stmts) {
    if (s.kind === 'let') {
      let valT: SemType;
      if (s.type !== undefined) {
        const annT = resolveTypeExpr(area, program, s.type, diags);
        checkExpr(s.value, annT, ctx);
        valT = annT;
      } else {
        valT = synthExpr(s.value, ctx);
        if (valT.kind !== 'error' && containsNeverType(valT)) {
          diag(ctx, 'E208', s.value.span, `Cannot infer complete type for "${s.name.name}" (${formatSemType(valT)}).`);
        }
      }
      bindLocal(ctx, s.name, valT, 'Local binding');
    } else if (s.kind === 'step') {
      const actEntry = area.callables.get(s.action.name) ?? area.importedCallables.get(s.action.name);
      if (actEntry === undefined) {
        diag(ctx, 'E201', s.action.span, `Unknown action or query "${s.action.name}" in example step.`);
        for (const a of s.args) synthExpr(a, ctx);
        if (s.bind !== undefined) {
          bindLocal(ctx, s.bind.name, { kind: 'error' }, 'Step binding');
        }
        continue;
      }
      if (actEntry.kind !== 'action' && actEntry.kind !== 'query') {
        diag(ctx, 'E205', s.action.span, `"step" in example must invoke an action or query, got ${actEntry.kind} "${actEntry.name}".`);
        for (const a of s.args) synthExpr(a, ctx);
        if (s.bind !== undefined) {
          bindLocal(ctx, s.bind.name, { kind: 'error' }, 'Step binding');
        }
        continue;
      }
      if (s.args.length !== actEntry.params.length) {
        diag(
          ctx,
          'E205',
          s.span,
          `${actEntry.kind === 'query' ? 'Query' : 'Action'} "${actEntry.name}" expects ${actEntry.params.length} argument(s), got ${s.args.length}.`,
        );
      }
      for (let i = 0; i < s.args.length; i++) {
        const p = actEntry.params[i];
        if (p !== undefined) {
          checkExpr(s.args[i]!, p.type, ctx);
        } else {
          synthExpr(s.args[i]!, ctx);
        }
      }
      if (s.bind !== undefined) {
        const hasErr = actEntry.errorType.kind !== 'never';
        const fullResult: SemType = hasErr ? { kind: 'result', ok: actEntry.returnType, err: actEntry.errorType } : actEntry.returnType;
        if (s.bind.kind === 'plain') {
          bindLocal(ctx, s.bind.name, fullResult, 'Step binding');
        } else if (s.bind.kind === 'ok') {
          if (fullResult.kind === 'result') {
            bindLocal(ctx, s.bind.name, fullResult.ok, 'Step ok binding');
          } else {
            diag(ctx, 'E205', s.bind.name.span, `Cannot destructure "ok(...)" from non-Result return type ${formatSemType(fullResult)}.`);
            bindLocal(ctx, s.bind.name, { kind: 'error' }, 'Step ok binding');
          }
        } else {
          if (fullResult.kind === 'result') {
            bindLocal(ctx, s.bind.name, fullResult.err, 'Step err binding');
          } else {
            diag(ctx, 'E205', s.bind.name.span, `Cannot destructure "err(...)" from non-Result return type ${formatSemType(fullResult)}.`);
            bindLocal(ctx, s.bind.name, { kind: 'error' }, 'Step err binding');
          }
        }
      }
    } else if (s.kind === 'expect') {
      hasExpect = true;
      checkExpr(s.expr, { kind: 'bool' }, ctx);
    }
  }

  if (!hasExpect) {
    diag(ctx, 'E205', decl.name.span, `Example "${decl.name.value}" must contain at least one "expect" assertion.`);
  }
}
