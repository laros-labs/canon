import type { ActionDecl, EffectDecl, EffectStmt, Expr } from '../ast.ts';
import { visitExpr } from '../ast-visit.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { lookupCallable, type AreaEnv, type ProgramEnv } from '../env.ts';
import {
  bindLocal,
  checkExpr,
  cloneContext,
  diag,
  narrowCondition,
  qnameText,
  resolveNamedTypeRefForExpr,
  synthExpr,
  type CheckContext,
} from '../expr.ts';
import { formatSemType, unwrapType } from '../types.ts';
import { checkCallableReturn, checkEffectDecl, checkPreEffectsSequence, initCallableContext } from './callables-v06.ts';
import type { OnMatchExpr } from './shared.ts';

export function checkActionDecl(decl: ActionDecl, area: AreaEnv, program: ProgramEnv, diags: Diagnostic[], onMatchExpr: OnMatchExpr): void {
  const init = initCallableContext('action', 'action_pre', decl, area, program, diags, onMatchExpr);
  if (init === null) return;
  const entry = init.entry;
  let preCtx = init.ctx;

  for (const req of decl.requires) {
    checkExpr(req, { kind: 'bool' }, preCtx);
    preCtx = narrowCondition(req, preCtx).thenCtx;
  }

  preCtx = checkPreEffectsSequence(decl.preEffects, entry.errorType, `Action "${decl.name.name}"`, preCtx, true);

  const effectCtx = cloneContext(preCtx, { mode: 'action_effect' });
  const written = new Set<string>();
  const mutatedEntityFields = new Set<string>();
  for (const pe of decl.preEffects) {
    if (pe.kind === 'let') {
      const v = pe.stmt.value;
      if (v.kind === 'CreateExpr') {
        for (const f of v.fields) collectNextSeqFields(f.value, written, ctxAreaName(effectCtx));
        if (v.when !== undefined) collectNextSeqFields(v.when, written, ctxAreaName(effectCtx));
      } else if (v.kind === 'CreateEachExpr') {
        collectNextSeqFields(v.iter, written, ctxAreaName(effectCtx));
        for (const f of v.fields) collectNextSeqFields(f.value, written, ctxAreaName(effectCtx));
      } else if (v.kind === 'ChooseExpr') {
        if (v.domain.kind === 'in') collectNextSeqFields(v.domain.expr, written, ctxAreaName(effectCtx));
        if (v.where !== undefined) collectNextSeqFields(v.where, written, ctxAreaName(effectCtx));
      } else {
        collectNextSeqFields(v, written, ctxAreaName(effectCtx));
      }
    } else if (pe.kind === 'refuse') {
      collectNextSeqFields(pe.clause.condition, written, ctxAreaName(effectCtx));
      collectNextSeqFields(pe.clause.errorExpr, written, ctxAreaName(effectCtx));
    }
  }
  checkEffectList(decl.effects, effectCtx, written, new Set(), mutatedEntityFields);

  const returnCtx = cloneContext(preCtx, { mode: 'action_return' });
  checkCallableReturn('Action', decl, entry.returnType, returnCtx);
  if (decl.returnExpr !== undefined && (written.size > 0 || mutatedEntityFields.size > 0)) {
    warnStaleReturnReads(decl.name.name, decl.returnExpr, written, mutatedEntityFields, returnCtx);
  }
}

function ctxAreaName(ctx: CheckContext): string {
  return ctx.area.areaName;
}

function collectNextSeqFields(expr: Expr, written: Set<string>, areaName: string): void {
  visitExpr(expr, node => {
    if (
      node.kind === 'call' &&
      node.callee.kind === 'ref' &&
      node.callee.name.segments.length === 1 &&
      node.callee.name.segments[0]!.name === 'next_seq' &&
      node.args.length === 1 &&
      node.args[0]!.kind === 'state_field'
    ) {
      const sf = node.args[0]!;
      if (sf.area === undefined || sf.area.name === areaName) {
        written.add(`seq:${sf.field.name}`);
      }
    }
  });
}

function isNextBuiltinNode(expr: Expr): boolean {
  if (expr.kind === 'builtin' && expr.name === 'next') return true;
  return (
    expr.kind === 'call' &&
    expr.callee.kind === 'ref' &&
    expr.callee.name.segments.length === 1 &&
    expr.callee.name.segments[0]!.name === 'next'
  );
}

function warnStaleReturnReads(
  actionName: string,
  returnExpr: Expr,
  written: ReadonlySet<string>,
  mutatedEntityFields: ReadonlySet<string>,
  ctx: CheckContext,
): void {
  visitExpr(returnExpr, node => {
    if (isNextBuiltinNode(node)) return false;
    if (node.kind === 'state_field') {
      if (node.area === undefined || node.area.name === ctx.area.areaName) {
        const f = node.field.name;
        if (written.has(`state.${f}`)) {
          diag(
            ctx,
            'W230',
            node.span,
            `Action "${actionName}" mutates "state.${f}" and reads pre-mutation "state.${f}" in "return" without "next(...)"; wrap with "next(state.${f})" to return the post-mutation value.`,
            'warning',
          );
        }
      }
      return;
    }
    if (node.kind === 'field' && node.target.kind === 'ref' && node.target.name.segments.length === 1) {
      const rootName = node.target.name.segments[0]!.name;
      const f = node.field.name;
      const rootRaw = ctx.locals.get(rootName);
      const rootU = rootRaw !== undefined ? unwrapType(rootRaw) : undefined;
      const matchesVar = written.has(`var:${rootName}.${f}`);
      const matchesEntityField =
        rootU !== undefined && rootU.kind === 'entity' && rootU.area === ctx.area.areaName && mutatedEntityFields.has(`${rootU.name}.${f}`);
      if (matchesVar || matchesEntityField) {
        diag(
          ctx,
          'W230',
          node.span,
          `Action "${actionName}" mutates "${rootName}.${f}" and reads pre-mutation "${rootName}.${f}" in "return" without "next(...)"; wrap with "next(${rootName}.${f})" to return the post-mutation value.`,
          'warning',
        );
      }
    }
  });
}

export function checkEffectDeclWithBody(
  decl: EffectDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  checkEffectDecl(decl, area, program, diags, onMatchExpr, checkEffectList);
}

function mergeSeqWrites(written: Set<string>, source: ReadonlySet<string>, ctx: CheckContext, span: EffectStmt['span']): void {
  for (const k of source) {
    if (!k.startsWith('seq:')) continue;
    const f = k.slice(4);
    if (written.has(`state.${f}`)) {
      diag(ctx, 'E215', span, `Cannot combine next_seq(state.${f}) with explicit assignment to "state.${f}".`);
    }
    written.add(k);
  }
}

function collectAndCheckNextSeqClash(expr: Expr, written: Set<string>, ctx: CheckContext): void {
  const before = new Set(written);
  collectNextSeqFields(expr, written, ctx.area.areaName);
  for (const k of written) {
    if (k.startsWith('seq:') && !before.has(k) && written.has(`state.${k.slice(4)}`)) {
      diag(ctx, 'E215', expr.span, `Cannot combine next_seq(state.${k.slice(4)}) with explicit assignment to "state.${k.slice(4)}".`);
    }
  }
}

function collectEffectStaticWrites(
  stmts: readonly EffectStmt[],
  paramNames: readonly string[],
  paramTypes: readonly import('../types.ts').SemType[],
  argVars: readonly (string | null)[],
  loopVars: ReadonlySet<string>,
  written: Set<string>,
  mutatedEntityFields: Set<string>,
  ctx: CheckContext,
  callSpan: EffectStmt['span'],
): void {
  for (const s of stmts) {
    if (s.kind === 'assign') {
      collectAndCheckNextSeqClash(s.value, written, ctx);
      if (s.target.root === 'state') {
        const key = `state.${s.target.field.name}`;
        if (loopVars.size > 0 || written.has(key) || written.has(`seq:${s.target.field.name}`)) {
          diag(
            ctx,
            'E215',
            callSpan,
            `Field "state.${s.target.field.name}" can be assigned at most once per action path (or combined with next_seq).`,
          );
        }
        written.add(key);
      } else {
        const pIdx = paramNames.indexOf(s.target.root.name);
        const mapped = pIdx >= 0 ? argVars[pIdx] : undefined;
        const pType = pIdx >= 0 ? paramTypes[pIdx] : undefined;
        if (pType !== undefined) {
          const pu = unwrapType(pType);
          if (pu.kind === 'entity') mutatedEntityFields.add(`${pu.name}.${s.target.field.name}`);
        }
        if (mapped !== undefined && mapped !== null) {
          const key = `var:${mapped}.${s.target.field.name}`;
          if (written.has(key) || (loopVars.size > 0 && !loopVars.has(mapped))) {
            diag(ctx, 'E215', callSpan, `Field "${mapped}.${s.target.field.name}" can be assigned at most once per action path.`);
          }
          written.add(key);
        }
      }
    } else if (s.kind === 'if') {
      collectAndCheckNextSeqClash(s.condition, written, ctx);
      const tw = new Set(written),
        ew = new Set(written);
      collectEffectStaticWrites(s.thenEffects, paramNames, paramTypes, argVars, loopVars, tw, mutatedEntityFields, ctx, callSpan);
      if (s.elseEffects !== undefined)
        collectEffectStaticWrites(s.elseEffects, paramNames, paramTypes, argVars, loopVars, ew, mutatedEntityFields, ctx, callSpan);
      for (const k of tw) written.add(k);
      for (const k of ew) written.add(k);
    } else if (s.kind === 'for_each' || s.kind === 'for_each_in') {
      if (s.kind === 'for_each' && s.where !== undefined) collectAndCheckNextSeqClash(s.where, written, ctx);
      if (s.kind === 'for_each_in') collectAndCheckNextSeqClash(s.iter, written, ctx);
      const lw = new Set(written);
      collectEffectStaticWrites(s.effects, paramNames, paramTypes, argVars, loopVars, lw, mutatedEntityFields, ctx, callSpan);
      mergeSeqWrites(written, lw, ctx, callSpan);
    } else if (s.kind === 'ghost_block') {
      collectEffectStaticWrites(s.effects, paramNames, paramTypes, argVars, loopVars, new Set(written), mutatedEntityFields, ctx, callSpan);
    }
  }
}

export function checkEffectList(
  stmts: readonly EffectStmt[],
  ctx: CheckContext,
  written: Set<string>,
  loopVars: ReadonlySet<string>,
  mutatedEntityFields: Set<string> = new Set(),
): void {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'assign': {
        if (stmt.target.root === 'state') {
          if (stmt.target.area !== undefined && stmt.target.area.name !== ctx.area.areaName) {
            diag(
              ctx,
              'E216',
              stmt.target.span,
              `Cross-area mutation: cannot modify state.${stmt.target.field.name} owned by area "${stmt.target.area.name}".`,
            );
            synthExpr(stmt.value, ctx);
            break;
          }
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
            diag(ctx, 'E201', stmt.target.field.span, `Unknown state field "${stmt.target.field.name}".`);
            synthExpr(stmt.value, ctx);
          } else {
            if (sf.mutability === 'static') {
              diag(ctx, 'E211', stmt.target.field.span, `Cannot mutate static state field "state.${stmt.target.field.name}".`);
            }
            const key = `state.${stmt.target.field.name}`;
            if (written.has(key) || written.has(`seq:${stmt.target.field.name}`)) {
              diag(
                ctx,
                'E215',
                stmt.target.span,
                `Field "state.${stmt.target.field.name}" can be assigned at most once per action path (or combined with next_seq).`,
              );
            }
            written.add(key);
            collectNextSeqFields(stmt.value, written, ctx.area.areaName);
            checkExpr(stmt.value, sf.type, ctx);
            if (written.has(`seq:${stmt.target.field.name}`)) {
              diag(
                ctx,
                'E215',
                stmt.target.span,
                `Cannot combine explicit assignment to "state.${stmt.target.field.name}" with next_seq(state.${stmt.target.field.name}).`,
              );
            }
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
            diag(ctx, 'E216', stmt.target.span, `Cross-area mutation: cannot modify entity "${rootT.name}" owned by area "${rootT.area}".`);
          }
          const fInfo = rootT.fields.get(stmt.target.field.name);
          if (fInfo === undefined) {
            diag(ctx, 'E201', stmt.target.field.span, `Unknown field "${stmt.target.field.name}" on entity "${rootT.name}".`);
            synthExpr(stmt.value, ctx);
            break;
          }
          if (fInfo.isKey) {
            diag(
              ctx,
              'E422',
              stmt.target.field.span,
              `Cannot mutate immutable key field "${stmt.target.field.name}" on entity "${rootT.name}".`,
            );
          } else if (fInfo.mutability === 'static') {
            diag(ctx, 'E211', stmt.target.field.span, `Cannot mutate static field "${stmt.target.field.name}" on entity "${rootT.name}".`);
          }
          const key = `var:${rootName}.${stmt.target.field.name}`;
          mutatedEntityFields.add(`${rootT.name}.${stmt.target.field.name}`);
          if (written.has(key) || (loopVars.size > 0 && !loopVars.has(rootName))) {
            diag(
              ctx,
              'E215',
              stmt.target.span,
              `Field "${rootName}.${stmt.target.field.name}" can be assigned at most once per action path.`,
            );
          }
          written.add(key);
          const beforeSeqCount = written.size;
          collectNextSeqFields(stmt.value, written, ctx.area.areaName);
          if (written.size >= beforeSeqCount) {
            for (const k of written) {
              if (k.startsWith('seq:') && written.has(`state.${k.slice(4)}`)) {
                diag(
                  ctx,
                  'E215',
                  stmt.value.span,
                  `Cannot combine next_seq(state.${k.slice(4)}) with explicit assignment to "state.${k.slice(4)}".`,
                );
              }
            }
          }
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
          if (tgtT.kind !== 'error') diag(ctx, 'E205', stmt.target.span, `"destroy" requires an entity, got ${formatSemType(rawTgtT)}.`);
          break;
        }
        if (tgtT.area !== ctx.area.areaName) {
          diag(ctx, 'E216', stmt.span, `Cross-area mutation: cannot destroy entity "${tgtT.name}" owned by area "${tgtT.area}".`);
        }
        break;
      }

      case 'effect_call': {
        const lookup = lookupCallable(ctx.area, ctx.program, stmt.target);
        if (lookup.entry === undefined) {
          diag(ctx, lookup.code ?? 'E201', stmt.target.span, lookup.error ?? `Unknown effect "${qnameText(stmt.target)}".`);
          for (const a of stmt.args) synthExpr(a, ctx);
          break;
        }
        const effEntry = lookup.entry;
        if (effEntry.kind !== 'effect') {
          diag(
            ctx,
            'E205',
            stmt.target.span,
            `"effect" statement requires an effect declaration, got ${effEntry.kind} "${effEntry.name}".`,
          );
          for (const a of stmt.args) synthExpr(a, ctx);
          break;
        }
        if (effEntry.area !== ctx.area.areaName) {
          diag(
            ctx,
            'E216',
            stmt.target.span,
            `Cross-area mutation: cannot invoke effect "${effEntry.area}::${effEntry.name}" from another area.`,
          );
        }
        if (stmt.args.length !== effEntry.params.length) {
          diag(ctx, 'E205', stmt.span, `Effect "${effEntry.name}" expects ${effEntry.params.length} argument(s), got ${stmt.args.length}.`);
          for (const a of stmt.args) synthExpr(a, ctx);
        } else {
          for (let i = 0; i < stmt.args.length; i++) checkExpr(stmt.args[i]!, effEntry.params[i]!.type, ctx);
          const argVars = stmt.args.map(a => (a.kind === 'ref' && a.name.segments.length === 1 ? a.name.segments[0]!.name : null));
          collectEffectStaticWrites(
            effEntry.decl.effects,
            effEntry.params.map(p => p.name),
            effEntry.params.map(p => p.type),
            argVars,
            loopVars,
            written,
            mutatedEntityFields,
            ctx,
            stmt.span,
          );
        }
        break;
      }

      case 'if': {
        collectAndCheckNextSeqClash(stmt.condition, written, ctx);
        checkExpr(stmt.condition, { kind: 'bool' }, ctx);
        const { thenCtx, elseCtx } = narrowCondition(stmt.condition, ctx);
        const thenWritten = new Set(written),
          elseWritten = new Set(written);
        checkEffectList(stmt.thenEffects, thenCtx, thenWritten, loopVars, mutatedEntityFields);
        if (stmt.elseEffects !== undefined) checkEffectList(stmt.elseEffects, elseCtx, elseWritten, loopVars, mutatedEntityFields);
        for (const k of thenWritten) written.add(k);
        for (const k of elseWritten) written.add(k);
        break;
      }

      case 'for_each': {
        const rawEntT = resolveNamedTypeRefForExpr(ctx, stmt.entityRef);
        const entT = unwrapType(rawEntT);
        if (entT.kind !== 'error' && entT.kind !== 'entity') {
          diag(ctx, 'E205', stmt.entityRef.span, `"for each" target must be an entity type, got ${formatSemType(rawEntT)}.`);
        }
        const loopCtx = cloneContext(ctx);
        bindLocal(loopCtx, stmt.item, rawEntT, 'Loop variable');
        let bodyCtx = loopCtx;
        if (stmt.where !== undefined) {
          checkExpr(stmt.where, { kind: 'bool' }, loopCtx);
          bodyCtx = narrowCondition(stmt.where, loopCtx).thenCtx;
        }
        const nextLoopVars = new Set(loopVars);
        nextLoopVars.add(stmt.item.name);
        const loopWritten = new Set(written);
        checkEffectList(stmt.effects, bodyCtx, loopWritten, nextLoopVars, mutatedEntityFields);
        mergeSeqWrites(written, loopWritten, ctx, stmt.span);
        break;
      }

      case 'for_each_in': {
        const iterT = unwrapType(synthExpr(stmt.iter, ctx));
        let itemT: import('../types.ts').SemType = { kind: 'error' };
        if (iterT.kind === 'list' || iterT.kind === 'set') {
          const eu = unwrapType(iterT.elem);
          if (eu.kind !== 'error' && eu.kind !== 'entity') {
            diag(ctx, 'E205', stmt.iter.span, `"for each ... in" expects List<Entity> or Set<Entity>, got ${formatSemType(iterT)}.`);
          }
          itemT = iterT.elem;
        } else if (iterT.kind !== 'error') {
          diag(ctx, 'E205', stmt.iter.span, `"for each ... in" expects List<Entity> or Set<Entity>, got ${formatSemType(iterT)}.`);
        }
        collectAndCheckNextSeqClash(stmt.iter, written, ctx);
        const loopCtx = cloneContext(ctx);
        bindLocal(loopCtx, stmt.item, itemT, 'Loop variable');
        const nextLoopVars = new Set(loopVars);
        nextLoopVars.add(stmt.item.name);
        const loopWritten = new Set(written);
        checkEffectList(stmt.effects, loopCtx, loopWritten, nextLoopVars, mutatedEntityFields);
        mergeSeqWrites(written, loopWritten, ctx, stmt.span);
        break;
      }

      case 'ghost_block': {
        checkEffectList(stmt.effects, cloneContext(ctx, { enforceToListOrd: false }), written, loopVars, mutatedEntityFields);
        break;
      }

      case 'hole': {
        diag(
          ctx,
          'E305',
          stmt.span,
          stmt.question !== undefined
            ? `Open question: ${stmt.question.value}`
            : 'Open question hole "?" requires resolution before verification.',
        );
        break;
      }
    }
  }
}
