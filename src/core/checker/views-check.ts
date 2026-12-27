/**
 * Policy-gated `view` partition and static taint checker.
 *
 * Enforces `classifyViewFieldPartition` (`E320`, `E341`, `E342`) and
 * `classifyViewTaintAccess` (`E343`).
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { Expr } from '../ast.ts';
import { classifyViewFieldPartition, classifyViewTaintAccess } from '../canon_core.rules.canon.ts';
import type { ViewAccessSite, ViewSourceFieldClass } from '../canon_core.types.canon.ts';
import { resolveWireFieldName } from '../config-codec.ts';
import { parseAstCodecOpts } from '../config-codec-parse.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv, type ViewInfo } from '../env-state.ts';
import type { SemType } from '../types.ts';

function exprCanonicalKey(e: Expr): string | null {
  switch (e.kind) {
    case 'paren':
      return exprCanonicalKey(e.inner);
    case 'bool':
      return `b:${e.value}`;
    case 'int':
      return `i:${e.raw}`;
    case 'string':
      return `s:${JSON.stringify(e.value)}`;
    case 'none':
      return 'none';
    case 'self':
      return 'self';
    case 'ref':
      return `id:${e.name.segments.map(s => s.name).join('::')}`;
    case 'field': {
      const t = exprCanonicalKey(e.target);
      return t === null ? null : `f(${t}.${e.field.name})`;
    }
    case 'unary': {
      const o = exprCanonicalKey(e.operand);
      return o === null ? null : `u(${e.op}:${o})`;
    }
    case 'binary': {
      const l = exprCanonicalKey(e.left);
      const r = exprCanonicalKey(e.right);
      return l === null || r === null ? null : `bin(${e.op}:${l},${r})`;
    }
    case 'call': {
      const c = exprCanonicalKey(e.callee);
      if (c === null) return null;
      const args: string[] = [];
      for (const a of e.args) {
        const ak = exprCanonicalKey(a);
        if (ak === null) return null;
        args.push(ak);
      }
      return `c(${c}(${args.join(',')}))`;
    }
    default:
      return null;
  }
}

function isDirectSelfOrSelfField(expr: Expr): boolean {
  let cur = expr;
  while (cur.kind === 'paren') cur = cur.inner;
  if (cur.kind === 'self') return true;
  if (cur.kind === 'field') {
    let t = cur.target;
    while (t.kind === 'paren') t = t.inner;
    return t.kind === 'self';
  }
  return false;
}

function isChildViewProjectionCall(expr: Expr, area: AreaEnv, program: ProgramEnv): boolean {
  if (expr.kind !== 'call') return false;
  if (expr.callee.kind === 'ref' && expr.callee.name.segments.length === 1) {
    const nm = expr.callee.name.segments[0]!.name;
    if (area.views?.has(nm)) return true;
    if (nm.startsWith('project_') && area.views?.has(nm.slice('project_'.length))) return true;
  }
  if (expr.callee.kind === 'ref' && expr.callee.name.segments.length === 2) {
    const dep = program.areas.get(expr.callee.name.segments[0]!.name);
    const nm = expr.callee.name.segments[1]!.name;
    if (dep?.views?.has(nm)) return true;
    if (nm.startsWith('project_') && dep?.views?.has(nm.slice('project_'.length))) return true;
  }
  return false;
}

function isDeclassifyCall(expr: Expr): boolean {
  return expr.kind === 'call' && expr.callee.kind === 'ref' && expr.callee.name.segments.length === 1 && expr.callee.name.segments[0]!.name === 'declassify';
}

function checkTaintInExpr(
  expr: Expr,
  fieldClasses: ReadonlyMap<string, ViewSourceFieldClass>,
  ghostFields: ReadonlySet<string>,
  site: ViewAccessSite,
  allowedRedactedFields: ReadonlySet<string> | undefined,
  dominatingGuardKeys: ReadonlyMap<string, ReadonlySet<string>>,
  area: AreaEnv,
  program: ProgramEnv,
  viewName: string,
  diags: Diagnostic[],
  inChildViewArg = false,
  computeBecause?: string,
  inDeclassify = false,
  declassifyOut?: { readonly field: string; readonly because: string; readonly expr: Expr }[],
  computeTargetField?: string,
): void {
  const rec = (e: Expr, effSite: ViewAccessSite = site, childArg = false, dec = inDeclassify) =>
    checkTaintInExpr(
      e,
      fieldClasses,
      ghostFields,
      effSite,
      allowedRedactedFields,
      dominatingGuardKeys,
      area,
      program,
      viewName,
      diags,
      childArg,
      computeBecause,
      dec,
      declassifyOut,
      computeTargetField,
    );

  const checkDeclassifyArgs = (span: Expr['span'], args: readonly Expr[]): void => {
    if (site !== 'site_compute_unguarded' && site !== 'site_compute_guarded_by_same_when') {
      addDiag(diags, 'E343', fileForSpan(area, span), span, `View "${viewName}" may only use declassify(...) inside a compute clause.`, {
        area: area.areaName,
      });
      return;
    }
    if (computeBecause === undefined || computeBecause.trim().length < 3) {
      addDiag(
        diags,
        'E343',
        fileForSpan(area, span),
        span,
        `View "${viewName}" declassify(...) requires a compute clause with an explicit non-empty because "..." rationale.`,
        { area: area.areaName },
      );
    } else if (declassifyOut !== undefined && args.length === 1) {
      declassifyOut.push({ field: computeTargetField ?? '', because: computeBecause, expr: args[0]! });
    }
    args.forEach(a => rec(a, site, false, true));
  };

  switch (expr.kind) {
    case 'paren':
      rec(expr.inner, site, inChildViewArg);
      return;
    case 'self': {
      const effectiveSite: ViewAccessSite = inChildViewArg ? 'site_child_view_projection' : site;
      if (classifyViewTaintAccess('view_field_raw_self', effectiveSite) === 'view_reject_e343') {
        addDiag(diags, 'E343', fileForSpan(area, expr.span), expr.span, `View "${viewName}" leaks raw "self" outside a child view projection.`, {
          area: area.areaName,
        });
      }
      return;
    }
    case 'field': {
      if (expr.target.kind === 'self' || (expr.target.kind === 'paren' && expr.target.inner.kind === 'self')) {
        const fn = expr.field.name;
        if (ghostFields.has(fn)) {
          addDiag(diags, 'E320', fileForSpan(area, expr.span), expr.span, `View "${viewName}" cannot reference ghost field "${fn}".`, {
            area: area.areaName,
          });
          return;
        }
        const cls = fieldClasses.get(fn) ?? 'view_field_kept';
        if (cls === 'view_field_redacted' && inDeclassify) {
          // Explicit `declassify(...)` inside a rationale-bearing `compute` clause permits redacted field disclosure.
          return;
        }
        let effectiveSite: ViewAccessSite = inChildViewArg ? 'site_child_view_projection' : site;
        if (
          cls === 'view_field_redacted' &&
          !inChildViewArg &&
          (site === 'site_own_redact_then' || site === 'site_compute_guarded_by_same_when') &&
          !allowedRedactedFields?.has(fn)
        ) {
          effectiveSite = 'site_other_field_clause';
        }
        if (classifyViewTaintAccess(cls, effectiveSite) === 'view_reject_e343') {
          addDiag(
            diags,
            'E343',
            fileForSpan(area, expr.span),
            expr.span,
            `View "${viewName}" illegally accesses ${cls === 'view_field_dropped' ? 'dropped' : 'redacted'} field "${fn}" at ${effectiveSite}.`,
            { area: area.areaName },
          );
        }
        return;
      }
      rec(expr.target);
      return;
    }
    case 'if': {
      rec(expr.cond);
      const condKey = exprCanonicalKey(expr.cond);
      const matchingFields = condKey !== null ? dominatingGuardKeys.get(condKey) : undefined;
      if (matchingFields !== undefined && site === 'site_compute_unguarded') {
        checkTaintInExpr(
          expr.thenExpr,
          fieldClasses,
          ghostFields,
          'site_compute_guarded_by_same_when',
          matchingFields,
          dominatingGuardKeys,
          area,
          program,
          viewName,
          diags,
          false,
          computeBecause,
          inDeclassify,
          declassifyOut,
          computeTargetField,
        );
      } else {
        rec(expr.thenExpr);
      }
      rec(expr.elseExpr);
      return;
    }
    case 'call': {
      if (isDeclassifyCall(expr)) {
        checkDeclassifyArgs(expr.span, expr.args);
        return;
      }
      const childView = isChildViewProjectionCall(expr, area, program);
      rec(expr.callee);
      expr.args.forEach((a, i) => rec(a, site, childView && i === 0 && isDirectSelfOrSelfField(a)));
      return;
    }
    case 'builtin': {
      if (expr.name === 'declassify') {
        checkDeclassifyArgs(expr.span, expr.args);
        return;
      }
      expr.args.forEach(a => rec(a));
      return;
    }
    case 'unary':
      rec(expr.operand);
      return;
    case 'binary':
      rec(expr.left);
      rec(expr.right);
      return;
    case 'let':
      rec(expr.value);
      rec(expr.body);
      return;
    case 'tuple_proj':
      rec(expr.target);
      return;
    case 'labeled':
      rec(expr.expr);
      return;
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      expr.elements.forEach(e => rec(e));
      return;
    case 'record_lit':
    case 'named_variant_lit':
      expr.fields.forEach(f => rec(f.value));
      return;
    case 'map_of':
      expr.entries.forEach(e => {
        rec(e.key);
        rec(e.value);
      });
      if (expr.comp !== undefined) {
        rec(expr.comp.key);
        rec(expr.comp.value);
        rec(expr.comp.iter);
        if (expr.comp.where !== undefined) rec(expr.comp.where);
      }
      return;
    case 'set_comp':
    case 'list_comp':
      rec(expr.expr);
      rec(expr.iter);
      if (expr.where !== undefined) rec(expr.where);
      return;
    case 'closure':
      rec(expr.roots);
      rec(expr.step);
      return;
    case 'terminal':
      rec(expr.start);
      rec(expr.step);
      return;
    case 'join_over':
    case 'quantified':
      rec(expr.iter);
      rec(expr.body);
      return;
    case 'lambda':
      rec(expr.body);
      return;
    case 'with':
      rec(expr.target);
      expr.fields.forEach(f => rec(f.value));
      return;
    case 'match':
      rec(expr.scrutinee);
      expr.arms.forEach(a => rec(a.expr));
      return;
    case 'int':
    case 'decimal':
    case 'string':
    case 'bool':
    case 'unit':
    case 'none':
    case 'unchanged_all':
    case 'state_field':
    case 'ref':
    case 'hole':
      return;
    default: {
      const _exhaustive: never = expr;
      return _exhaustive;
    }
  }
}

/** Validates all `view` declarations in `area` using `classifyViewFieldPartition` and `classifyViewTaintAccess`. */
export function checkAreaViews(
  area: AreaEnv,
  program: ProgramEnv,
  resolveType: (te: import('../ast.ts').TypeExpr, diags: Diagnostic[]) => SemType,
  diags: Diagnostic[],
): void {
  const views = area.views;
  if (views === undefined || views.size === 0) return;

  for (const info of views.values()) {
    const srcArea = info.decl.source.area !== undefined ? program.areas.get(info.decl.source.area.name) : area;
    const srcEntry =
      srcArea?.types.get(info.decl.source.name.name) ??
      (info.decl.source.area === undefined ? area.importedTypes.get(info.decl.source.name.name) : undefined);
    const srcType = srcEntry?.semType;
    if (srcType === undefined || (srcType.kind !== 'record' && srcType.kind !== 'entity' && srcType.kind !== 'atom')) {
      addDiag(diags, 'E201', fileForSpan(area, info.decl.source.span), info.decl.source.span, `View "${info.name}" source "${info.decl.source.name.name}" must be a record, entity, or atom.`, {
        area: area.areaName,
      });
      continue;
    }
    info.sourceType = srcType;

    const nonGhostFields = new Map<string, SemType>();
    const ghostFields = new Set<string>();
    if (srcType.kind === 'entity') {
      for (const [fn, ef] of srcType.fields) {
        if (ef.isGhost) ghostFields.add(fn);
        else nonGhostFields.set(fn, ef.type);
      }
    } else {
      for (const [fn, ft] of srcType.fields) nonGhostFields.set(fn, ft);
    }

    const fieldClasses = new Map<string, ViewSourceFieldClass>();
    const seenSrc = new Set<string>();
    const seenOut = new Set<string>();
    const guardKeys = new Map<string, Set<string>>();
    const codecOpts = parseAstCodecOpts(info.decl.codecOpts);

    let refsGhost = false;
    let hasDup = false;
    const reportPart = (span: Span, g: boolean, d: boolean, o: boolean, msg: string) => {
      const v = classifyViewFieldPartition(g, d, o);
      if (v === 'view_reject_e320') addDiag(diags, 'E320', fileForSpan(area, span), span, msg, { area: area.areaName });
      else if (v === 'view_reject_e342') addDiag(diags, 'E342', fileForSpan(area, span), span, msg, { area: area.areaName });
      else if (v === 'view_reject_e341') addDiag(diags, 'E341', fileForSpan(area, span), span, msg, { area: area.areaName });
    };

    for (const cl of info.decl.clauses) {
      if (cl.kind === 'keep' || cl.kind === 'drop' || cl.kind === 'redact') {
        const fn = cl.field.name;
        if (ghostFields.has(fn) && cl.kind !== 'drop') {
          refsGhost = true;
          reportPart(cl.span, true, false, false, `View "${info.name}" cannot reference ghost field "${fn}" in ${cl.kind}.`);
          continue;
        }
        if (seenSrc.has(fn)) {
          hasDup = true;
          reportPart(cl.span, false, true, false, `View "${info.name}" mentions source field "${fn}" more than once.`);
          continue;
        }
        seenSrc.add(fn);
        if (!nonGhostFields.has(fn) && !ghostFields.has(fn)) {
          addDiag(diags, 'E201', fileForSpan(area, cl.field.span), cl.field.span, `Field "${fn}" does not exist on view source "${info.decl.source.name.name}".`, {
            area: area.areaName,
          });
          continue;
        }
        if (cl.kind === 'keep') {
          fieldClasses.set(fn, 'view_field_kept');
          const outName = cl.wireAlias?.name ?? resolveWireFieldName(fn, codecOpts);
          if (seenOut.has(outName)) {
            hasDup = true;
            reportPart(cl.span, false, true, false, `View "${info.name}" produces duplicate output field "${outName}".`);
          } else {
            seenOut.add(outName);
            info.outputFields.set(fn, nonGhostFields.get(fn)!);
            info.wireNames.set(fn, outName);
          }
        } else if (cl.kind === 'drop') {
          fieldClasses.set(fn, 'view_field_dropped');
        } else {
          fieldClasses.set(fn, 'view_field_redacted');
          const baseFt = nonGhostFields.get(fn)!;
          const outFt = cl.shorthand ? { kind: 'option' as const, elem: baseFt } : cl.outType ? resolveType(cl.outType, diags) : baseFt;
          const outName = resolveWireFieldName(fn, codecOpts);
          if (seenOut.has(outName)) {
            hasDup = true;
            reportPart(cl.span, false, true, false, `View "${info.name}" produces duplicate output field "${outName}".`);
          } else {
            seenOut.add(outName);
            info.outputFields.set(fn, outFt);
            info.wireNames.set(fn, outName);
          }
          const gk = exprCanonicalKey(cl.whenExpr);
          if (gk !== null) {
            let set = guardKeys.get(gk);
            if (set === undefined) {
              set = new Set<string>();
              guardKeys.set(gk, set);
            }
            set.add(fn);
          }
        }
      } else {
        const cn = cl.name.name;
        const outName = resolveWireFieldName(cn, codecOpts);
        if (seenOut.has(outName)) {
          hasDup = true;
          reportPart(cl.span, false, true, false, `View "${info.name}" produces duplicate output field "${outName}".`);
        } else {
          seenOut.add(outName);
          info.outputFields.set(cn, resolveType(cl.type, diags));
          info.wireNames.set(cn, outName);
        }
      }
    }

    const missing = [...nonGhostFields.keys()].filter(fn => !seenSrc.has(fn));
    if (missing.length > 0 && !refsGhost && !hasDup) {
      reportPart(
        info.decl.span,
        false,
        false,
        true,
        `View "${info.name}" omits non-ghost source field(s): ${missing.join(', ')}.`,
      );
    }

    // Static taint check across redact & compute clauses
    for (const cl of info.decl.clauses) {
      if (cl.kind === 'redact') {
        const ownSet = new Set([cl.field.name]);
        checkTaintInExpr(cl.whenExpr, fieldClasses, ghostFields, 'site_own_redact_when', ownSet, guardKeys, area, program, info.name, diags);
        if (cl.thenExpr !== undefined) {
          checkTaintInExpr(cl.thenExpr, fieldClasses, ghostFields, 'site_own_redact_then', ownSet, guardKeys, area, program, info.name, diags);
        }
        if (cl.elseExpr !== undefined) {
          checkTaintInExpr(cl.elseExpr, fieldClasses, ghostFields, 'site_own_redact_else', ownSet, guardKeys, area, program, info.name, diags);
        }
      } else if (cl.kind === 'compute') {
        const declList: { readonly field: string; readonly because: string; readonly expr: Expr }[] = [];
        checkTaintInExpr(
          cl.expr,
          fieldClasses,
          ghostFields,
          'site_compute_unguarded',
          undefined,
          guardKeys,
          area,
          program,
          info.name,
          diags,
          false,
          cl.because?.value,
          false,
          declList,
          cl.name.name,
        );
        if (declList.length > 0) {
          (info as { declassifyExprs?: { readonly field: string; readonly because: string; readonly expr: Expr }[] }).declassifyExprs = [
            ...(info.declassifyExprs ?? []),
            ...declList,
          ];
        }
      }
    }
  }
}

export type { ViewInfo };
