import type { ActionDecl, EffectStmt } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import {
  resolveTypeExpr,
  type AreaEnv,
  type ProgramEnv,
} from '../env.ts';
import {
  bindLocal,
  checkExpr,
  cloneContext,
  diag,
  makeBaseContext,
  narrowCondition,
  resolveNamedTypeRefForExpr,
  synthExpr,
  type CheckContext,
} from '../expr.ts';
import {
  containsNeverType,
  formatSemType,
  isSubtype,
  unwrapType,
  type SemType,
} from '../types.ts';
import { checkCreateExprType, type OnMatchExpr } from './shared.ts';

export function checkActionDecl(
  decl: ActionDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'action') return;
  let preCtx = makeBaseContext(area, program, diags, 'action_pre', { onMatchExpr });
  for (const p of entry.params) {
    preCtx.locals.set(p.name, p.type);
  }

  for (const req of decl.requires) {
    checkExpr(req, { kind: 'bool' }, preCtx);
    preCtx = narrowCondition(req, preCtx).thenCtx;
  }

  for (const l of decl.lets) {
    let valT: SemType;
    if (l.value.kind === 'CreateExpr') {
      const createdT = checkCreateExprType(
        l.value.entityName,
        l.value.fields,
        l.value.span,
        preCtx,
      );
      if (l.type !== undefined) {
        const annT = resolveTypeExpr(area, program, l.type, diags);
        if (annT.kind !== 'error' && createdT.kind !== 'error' && !isSubtype(createdT, annT)) {
          diag(
            preCtx,
            'E205',
            l.value.span,
            `Expected ${formatSemType(annT)}, got ${formatSemType(createdT)}.`,
          );
          valT = { kind: 'error' };
        } else {
          valT = annT;
        }
      } else {
        valT = createdT;
      }
    } else if (l.type !== undefined) {
      const annT = resolveTypeExpr(area, program, l.type, diags);
      checkExpr(l.value, annT, preCtx);
      valT = annT;
    } else {
      valT = synthExpr(l.value, preCtx);
      if (valT.kind !== 'error' && containsNeverType(valT)) {
        diag(
          preCtx,
          'E208',
          l.value.span,
          `Cannot infer type for "${l.name.name}" (${formatSemType(valT)}); add a type annotation.`,
        );
      }
    }
    const nextCtx = cloneContext(preCtx);
    bindLocal(nextCtx, l.name, valT, 'Local binding');
    preCtx = nextCtx;
  }

  for (const r of decl.refuses) {
    checkExpr(r.condition, { kind: 'bool' }, preCtx);
    if (entry.errorType.kind === 'never') {
      diag(
        preCtx,
        'E205',
        r.errorExpr.span,
        `Action "${decl.name.name}" uses "refuse" without declaring an error type ("! ErrorType").`,
      );
      synthExpr(r.errorExpr, preCtx);
    } else {
      checkExpr(r.errorExpr, entry.errorType, preCtx);
    }
    preCtx = narrowCondition(r.condition, preCtx).elseCtx;
  }

  const effectCtx = cloneContext(preCtx, { mode: 'action_effect' });
  const written = new Set<string>();
  checkEffectList(decl.effects, effectCtx, written, new Set());

  if (decl.returnExpr !== undefined) {
    if (decl.returnType === undefined) {
      diag(
        effectCtx,
        'E205',
        decl.returnExpr.span,
        `Action "${decl.name.name}" has a return statement without declaring a return type.`,
      );
      synthExpr(decl.returnExpr, effectCtx);
    } else {
      checkExpr(decl.returnExpr, entry.returnType, effectCtx);
    }
  } else if (decl.returnType !== undefined && entry.returnType.kind !== 'unit') {
    diag(
      effectCtx,
      'E205',
      decl.name.span,
      `Action "${decl.name.name}" declares return type ${formatSemType(entry.returnType)} but has no "return" statement.`,
    );
  }
}

function checkEffectList(
  stmts: readonly EffectStmt[],
  ctx: CheckContext,
  written: Set<string>,
  loopVars: ReadonlySet<string>,
): void {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'assign': {
        if (stmt.target.root === 'state') {
          if (loopVars.size > 0) {
            diag(
              ctx,
              'E215',
              stmt.target.span,
              `Cannot mutate state field "state.${stmt.target.field.name}" inside a "for each" loop (write-once per step).`,
            );
          }
          const sf = ctx.area.stateFields.get(stmt.target.field.name);
          if (sf === undefined) {
            diag(
              ctx,
              'E201',
              stmt.target.field.span,
              `Unknown state field "${stmt.target.field.name}".`,
            );
            synthExpr(stmt.value, ctx);
          } else {
            const key = `state.${stmt.target.field.name}`;
            if (written.has(key)) {
              diag(
                ctx,
                'E215',
                stmt.target.span,
                `Field "state.${stmt.target.field.name}" can be assigned at most once per action path.`,
              );
            }
            written.add(key);
            checkExpr(stmt.value, sf.type, ctx);
          }
        } else {
          const rootName = stmt.target.root.name;
          const rawRootT = ctx.locals.get(rootName);
          if (rawRootT === undefined) {
            diag(ctx, 'E201', stmt.target.root.span, `Unknown entity variable "${rootName}".`);
            synthExpr(stmt.value, ctx);
            break;
          }
          const rootT = unwrapType(rawRootT);
          if (rootT.kind !== 'entity') {
            if (rootT.kind !== 'error') {
              diag(
                ctx,
                'E205',
                stmt.target.root.span,
                `Field assignment target "${rootName}" must be an entity, got ${formatSemType(rawRootT)}.`,
              );
            }
            synthExpr(stmt.value, ctx);
            break;
          }
          if (rootT.area !== ctx.area.areaName) {
            diag(
              ctx,
              'E216',
              stmt.target.span,
              `Cross-area mutation: cannot modify entity "${rootT.name}" owned by area "${rootT.area}".`,
            );
          }
          const fInfo = rootT.fields.get(stmt.target.field.name);
          if (fInfo === undefined) {
            diag(
              ctx,
              'E201',
              stmt.target.field.span,
              `Unknown field "${stmt.target.field.name}" on entity "${rootT.name}".`,
            );
            synthExpr(stmt.value, ctx);
            break;
          }
          if (fInfo.mutability === 'static') {
            diag(
              ctx,
              'E211',
              stmt.target.field.span,
              `Cannot mutate static field "${stmt.target.field.name}" on entity "${rootT.name}".`,
            );
          }
          const key = `var:${rootName}.${stmt.target.field.name}`;
          if (written.has(key) || (loopVars.size > 0 && !loopVars.has(rootName))) {
            diag(
              ctx,
              'E215',
              stmt.target.span,
              `Field "${rootName}.${stmt.target.field.name}" can be assigned at most once per action path.`,
            );
          }
          written.add(key);
          checkExpr(stmt.value, fInfo.type, ctx);
        }
        break;
      }

      case 'destroy': {
        const rawTgtT = ctx.locals.get(stmt.target.name);
        if (rawTgtT === undefined) {
          diag(ctx, 'E201', stmt.target.span, `Unknown variable "${stmt.target.name}" in "destroy".`);
          break;
        }
        const tgtT = unwrapType(rawTgtT);
        if (tgtT.kind !== 'entity') {
          if (tgtT.kind !== 'error') {
            diag(ctx, 'E205', stmt.target.span, `"destroy" requires an entity, got ${formatSemType(rawTgtT)}.`);
          }
          break;
        }
        if (tgtT.area !== ctx.area.areaName) {
          diag(
            ctx,
            'E216',
            stmt.span,
            `Cross-area mutation: cannot destroy entity "${tgtT.name}" owned by area "${tgtT.area}".`,
          );
        }
        break;
      }

      case 'if': {
        checkExpr(stmt.condition, { kind: 'bool' }, ctx);
        const { thenCtx, elseCtx } = narrowCondition(stmt.condition, ctx);
        const thenWritten = new Set(written);
        const elseWritten = new Set(written);
        checkEffectList(stmt.thenEffects, thenCtx, thenWritten, loopVars);
        if (stmt.elseEffects !== undefined) {
          checkEffectList(stmt.elseEffects, elseCtx, elseWritten, loopVars);
        }
        for (const k of thenWritten) written.add(k);
        for (const k of elseWritten) written.add(k);
        break;
      }

      case 'for_each': {
        const rawEntT = resolveNamedTypeRefForExpr(ctx, stmt.entityRef);
        const entT = unwrapType(rawEntT);
        if (entT.kind !== 'error' && entT.kind !== 'entity') {
          diag(
            ctx,
            'E205',
            stmt.entityRef.span,
            `"for each" target must be an entity type, got ${formatSemType(rawEntT)}.`,
          );
        }
        const loopCtx = cloneContext(ctx);
        bindLocal(loopCtx, stmt.item, rawEntT, 'Loop variable');
        let bodyCtx = loopCtx;
        if (stmt.where !== undefined) {
          checkExpr(stmt.where, { kind: 'bool' }, loopCtx);
          bodyCtx = narrowCondition(stmt.where, loopCtx).thenCtx;
        }
        const loopWritten = new Set(written);
        const nextLoopVars = new Set(loopVars);
        nextLoopVars.add(stmt.item.name);
        checkEffectList(stmt.effects, bodyCtx, loopWritten, nextLoopVars);
        break;
      }
    }
  }
}
