import type { ExampleDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { bindLocal, checkExpr, checkRecordFields, diag, makeBaseContext, resolveNamedTypeRefForExpr, synthExpr } from '../expr.ts';
import { containsNeverType, formatSemType, unwrapType, type SemType } from '../types.ts';
import { checkTypedOrInferredLetValue } from './callables-v06.ts';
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
    } else if (g.kind === 'given_fn') {
      continue;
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

  const bindErrorLeaves = (pat: import('../ast.ts').StepBind, label: string): void => {
    if (pat.kind === 'plain') bindLocal(ctx, pat.name, { kind: 'error' }, label);
    else if (pat.kind !== 'none') bindErrorLeaves(pat.inner, label);
  };
  const bindStepPat = (pat: import('../ast.ts').StepBind, actualType: SemType, label: string): void => {
    if (pat.kind === 'plain') {
      bindLocal(ctx, pat.name, actualType, label);
      return;
    }
    const u = unwrapType(actualType);
    const isResultPat = pat.kind === 'ok' || pat.kind === 'err';
    const expectedKind = isResultPat ? 'result' : 'option';
    const expectedLabel = isResultPat ? 'Result' : 'Option';
    const patSyntax = pat.kind === 'none' ? 'none' : `${pat.kind}(...)`;
    const innerType: SemType | undefined =
      u.kind === expectedKind
        ? u.kind === 'result'
          ? pat.kind === 'ok'
            ? u.ok
            : u.err
          : u.kind === 'option' && pat.kind === 'some'
            ? u.elem
            : undefined
        : u.kind === 'error'
          ? { kind: 'error' }
          : (diag(ctx, 'E205', pat.span, `Cannot destructure "${patSyntax}" from non-${expectedLabel} type ${formatSemType(actualType)}.`),
            { kind: 'error' });
    if (pat.kind !== 'none') bindStepPat(pat.inner, innerType ?? { kind: 'error' }, `${label} ${pat.kind}`);
  };

  let hasExpect = false;
  for (const s of decl.stmts) {
    if (s.kind === 'let') {
      if (s.bind !== undefined) {
        const valT = synthExpr(s.value, ctx);
        bindStepPat(s.bind, valT, 'Let binding');
      } else {
        bindLocal(ctx, s.name, checkTypedOrInferredLetValue(s.name.name, s.type, s.value, ctx), 'Local binding');
      }
    } else if (s.kind === 'step') {
      const actEntry = area.callables.get(s.action.name) ?? area.importedCallables.get(s.action.name);
      if (actEntry === undefined) {
        diag(ctx, 'E201', s.action.span, `Unknown action or query "${s.action.name}" in example step.`);
        for (const a of s.args) synthExpr(a, ctx);
        if (s.bind !== undefined) bindErrorLeaves(s.bind, 'Step binding');
        continue;
      }
      if (actEntry.kind !== 'action' && actEntry.kind !== 'query') {
        diag(ctx, 'E205', s.action.span, `"step" in example must invoke an action or query, got ${actEntry.kind} "${actEntry.name}".`);
        for (const a of s.args) synthExpr(a, ctx);
        if (s.bind !== undefined) bindErrorLeaves(s.bind, 'Step binding');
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
        bindStepPat(s.bind, fullResult, 'Step binding');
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
