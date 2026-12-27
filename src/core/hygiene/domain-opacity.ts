/**
 * Pillar 3 Spec Hygiene (`W530`): Domain Opacity & Type-Footprint Gravity.
 *
 * - Check 3A (`foreign_ctor_branch_w530`): flags patterns or equality/membership
 *   tests branching on constructors/variants of foreign workspace-local domain
 *   types unless the owning area is external, in `shared_areas`, or exempted by
 *   `[[boundaries.enum_branch_allow]]`.
 * - Check 3B (`foreign_footprint_gravity_w530`): flags pure non-reader rules
 *   whose nominal domain type footprint belongs solely to foreign workspace-local
 *   areas (zero local area domain types).
 *
 * Pure module: zero `node:` / `bun:` / `typescript` imports.
 */

import type { TypeExpr } from '../ast-expr.ts';
import { areaObligationsForOrigin } from '../canon_core.rules.canon.ts';
import { classifyDomainOpacity } from '../canon_guardrails.rules.canon.ts';
import type { CanonConfig } from '../config.ts';
import { effectiveSpecHygieneMode } from '../config-hygiene.ts';
import { makeDiagnostic, type Diagnostic, type Span } from '../diagnostics.ts';
import { fileForSpan, isExternalArea, type AreaEnv, type ProgramEnv } from '../env.ts';
import { isSpecHygieneAllowlisted } from '../hygiene-canon.ts';
import { attachSpecHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrEffect, IrExpr, IrPat, IrPreEffect, IrRule } from '../ir/types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome, visitIrPat } from '../ir/visit.ts';
import { unwrapType, type SemType } from '../types.ts';

export interface NominalOwner {
  readonly area: string;
  readonly name: string;
}

function nominalTypeOwner(t: SemType): NominalOwner | null {
  if (t.kind === 'refined_alias') return { area: t.area, name: t.name };
  const u = unwrapType(t);
  switch (u.kind) {
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'union':
    case 'opaque':
    case 'atom':
    case 'entity':
      return { area: u.area, name: u.name };
    case 'record':
      return u.area !== undefined && u.name !== undefined ? { area: u.area, name: u.name } : null;
    default:
      return null;
  }
}

export function collectNominalOwners(t: SemType, out: NominalOwner[], seen: Set<SemType> = new Set()): void {
  if (seen.has(t)) return;
  seen.add(t);
  if (t.kind === 'refined_alias') {
    out.push({ area: t.area, name: t.name });
    collectNominalOwners(t.base, out, seen);
    return;
  }
  const u = unwrapType(t);
  if (u !== t) {
    if (seen.has(u)) return;
    seen.add(u);
  }
  switch (u.kind) {
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'opaque':
    case 'atom':
    case 'entity':
      out.push({ area: u.area, name: u.name });
      return;
    case 'option':
    case 'list':
    case 'set':
    case 'interval':
      collectNominalOwners(u.elem, out, seen);
      return;
    case 'result':
      collectNominalOwners(u.ok, out, seen);
      collectNominalOwners(u.err, out, seen);
      return;
    case 'tuple':
      for (const el of u.elems) collectNominalOwners(el, out, seen);
      return;
    case 'map':
      collectNominalOwners(u.key, out, seen);
      collectNominalOwners(u.value, out, seen);
      return;
    case 'record':
      if (u.area !== undefined && u.name !== undefined) out.push({ area: u.area, name: u.name });
      for (const ft of u.fields.values()) collectNominalOwners(ft, out, seen);
      if (u.restField !== undefined) {
        collectNominalOwners(u.restField.keyType, out, seen);
        collectNominalOwners(u.restField.valueType, out, seen);
      }
      return;
    case 'union':
      out.push({ area: u.area, name: u.name });
      for (const [vn, ats] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        if (nf !== undefined) for (const f of nf) collectNominalOwners(f.type, out, seen);
        else for (const a of ats) collectNominalOwners(a, out, seen);
      }
      return;
  }
}

function isOwnerOpenOrAllowed(
  ownerArea: string,
  consumerArea: string,
  typeName: string,
  program: ProgramEnv,
  config: CanonConfig,
): boolean {
  const ownerEnv = program.areas.get(ownerArea);
  if (ownerEnv === undefined || isExternalArea(ownerEnv)) return true;
  if ((config.boundaries.shared_areas ?? []).includes(ownerArea)) return true;
  for (const rule of config.boundaries.enum_branch_allow ?? []) {
    if (rule.enum !== typeName && rule.enum !== '*') continue;
    if (rule.area !== undefined && rule.area !== ownerArea) continue;
    if (rule.areas === undefined || rule.areas.length === 0) continue;
    if (!rule.areas.some(a => a === consumerArea || a === '*')) continue;
    if (rule.except.some(e => e === consumerArea)) continue;
    return true;
  }
  return false;
}

function collectPatternBranches(
  pat: IrPat,
  consumerArea: string,
  onBranch: (owner: NominalOwner, span: Span) => void,
): void {
  visitIrPat(pat, p => {
    let owner: NominalOwner | null = null;
    if (p.kind === 'in_subset') owner = nominalTypeOwner(p.subset);
    else if (p.kind === 'binder' && p.subset !== undefined) owner = nominalTypeOwner(p.subset);
    else if (p.kind === 'set') owner = nominalTypeOwner(p.elemType);
    else if (p.kind === 'variant') owner = nominalTypeOwner(p.type);
    if (owner !== null && owner.area !== consumerArea) {
      onBranch(owner, p.span);
    }
  });
}

function collectForeignCtorRefs(
  expr: IrExpr,
  consumerArea: string,
  span: Span,
  onBranch: (owner: NominalOwner, span: Span) => void,
): void {
  switch (expr.kind) {
    case 'paren':
      collectForeignCtorRefs(expr.inner, consumerArea, span, onBranch);
      return;
    case 'labeled':
      collectForeignCtorRefs(expr.expr, consumerArea, span, onBranch);
      return;
    case 'ctor_ref': {
      const owner = nominalTypeOwner(expr.type);
      if (owner !== null && owner.area !== consumerArea) onBranch(owner, span);
      return;
    }
    case 'type_ref':
      if (expr.area !== consumerArea) onBranch({ area: expr.area, name: expr.name }, span);
      return;
    case 'builtin':
      if (expr.name === 'some' || expr.name === 'ok' || expr.name === 'err') {
        for (const a of expr.args) collectForeignCtorRefs(a, consumerArea, span, onBranch);
      }
      return;
    case 'call':
      if (expr.target.kind === 'union_variant') {
        for (const a of expr.args) collectForeignCtorRefs(a, consumerArea, span, onBranch);
      }
      return;
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit':
      for (const el of expr.elements) collectForeignCtorRefs(el, consumerArea, span, onBranch);
      return;
    case 'record_lit':
      for (const f of expr.fields) collectForeignCtorRefs(f.value, consumerArea, span, onBranch);
      return;
    case 'record_update':
      collectForeignCtorRefs(expr.target, consumerArea, span, onBranch);
      for (const f of expr.fields) collectForeignCtorRefs(f.value, consumerArea, span, onBranch);
      return;
    default:
      return;
  }
}

function collectExprBranches(
  expr: IrExpr | undefined,
  consumerArea: string,
  onBranch: (owner: NominalOwner, span: Span) => void,
): void {
  if (expr === undefined) return;
  visitIrExpr(expr, node => {
    if (node.kind === 'match') {
      for (const arm of node.arms) collectPatternBranches(arm.pattern, consumerArea, onBranch);
    } else if (
      node.kind === 'binary' &&
      (node.op === '==' || node.op === '!=' || node.op === 'in' || node.op === 'not in')
    ) {
      collectForeignCtorRefs(node.left, consumerArea, node.span, onBranch);
      collectForeignCtorRefs(node.right, consumerArea, node.span, onBranch);
    }
  });
}

function collectRuleExprs(rule: IrRule, onExpr: (e: IrExpr) => void, onPat: (p: IrPat) => void): void {
  if (rule.body.kind === 'expr') {
    onExpr(rule.body.expr);
    return;
  }
  for (const s of rule.body.skips) onExpr(s.condition);
  for (const b of rule.body.branches) {
    if (b.patterns) for (const p of b.patterns) onPat(p);
    if (b.condition) onExpr(b.condition);
    visitIrOutcome(b.outcome, onExpr);
  }
  if (rule.body.otherwise) visitIrOutcome(rule.body.otherwise, onExpr);
}

export function collectPreEffectExprs(preEffects: readonly IrPreEffect[], onExpr: (e: IrExpr) => void, onType?: (t: SemType) => void): void {
  for (const pe of preEffects) {
    if (pe.kind === 'refuse') {
      onExpr(pe.condition);
      onExpr(pe.errorExpr);
    } else if (pe.kind === 'let_expr') {
      onExpr(pe.value);
    } else if (pe.kind === 'create') {
      if (onType) onType(pe.entityType);
      for (const f of pe.fields) onExpr(f.value);
      if (pe.when) onExpr(pe.when);
    } else if (pe.kind === 'create_each') {
      if (onType) onType(pe.entityType);
      onExpr(pe.iter);
      for (const f of pe.fields) onExpr(f.value);
    } else if (pe.kind === 'choose') {
      if (pe.domain.kind === 'in') onExpr(pe.domain.iter);
      else if (onType) onType(pe.domain.domainType);
      if (pe.where) onExpr(pe.where);
    }
  }
}

function collectEffectExprs(effects: readonly IrEffect[], onExpr: (e: IrExpr) => void): void {
  for (const ef of effects) visitIrEffect(ef, onExpr);
}

export function collectOwnersFromTypeExpr(te: TypeExpr, area: AreaEnv, out: NominalOwner[]): void {
  switch (te.kind) {
    case 'named': {
      const refName = te.ref.name.name;
      if (te.ref.area !== undefined) {
        out.push({ area: te.ref.area.name, name: refName });
      } else {
        const imp = area.importedTypes.get(refName);
        if (imp !== undefined) out.push({ area: imp.area, name: imp.name });
        else if (area.types.has(refName)) out.push({ area: area.areaName, name: refName });
      }
      for (const arg of te.typeArgs) collectOwnersFromTypeExpr(arg, area, out);
      return;
    }
    case 'inline_record':
      for (const f of te.fields) collectOwnersFromTypeExpr(f.type, area, out);
      return;
    case 'inline_subset': {
      const refName = te.enumRef.name.name;
      if (te.enumRef.area !== undefined) {
        out.push({ area: te.enumRef.area.name, name: refName });
      } else {
        const imp = area.importedTypes.get(refName);
        if (imp !== undefined) out.push({ area: imp.area, name: imp.name });
        else if (area.types.has(refName)) out.push({ area: area.areaName, name: refName });
      }
      return;
    }
    case 'tuple':
      for (const el of te.elems) collectOwnersFromTypeExpr(el, area, out);
      return;
  }
}

function checkRuleFootprintGravity(
  area: AreaEnv,
  rule: IrRule,
  program: ProgramEnv,
  config: CanonConfig,
  severity: 'warning' | 'error',
): Diagnostic | null {
  if (rule.purity !== 'pure') return null;
  if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, area.areaName, rule.name, 'W530')) return null;

  const owners: NominalOwner[] = [];
  const seen = new Set<SemType>();
  for (const p of rule.params) collectNominalOwners(p.type, owners, seen);
  collectNominalOwners(rule.returnType, owners, seen);
  // Plain type aliases (e.g. `pub type VaultId = String`) erase in SemType; inspect AST signatures too.
  for (const d of area.spec.decls) {
    if ((d.kind === 'RuleDecl' || d.kind === 'GridDecl') && d.name.name === rule.name) {
      for (const p of d.params) collectOwnersFromTypeExpr(p.type, area, owners);
      collectOwnersFromTypeExpr(d.returnType, area, owners);
      break;
    }
  }
  const scanExpr = (e: IrExpr): void => {
    visitIrExpr(e, node => {
      if (node.kind === 'field') {
        if (node.targetArea !== undefined && node.targetName !== undefined) {
          owners.push({ area: node.targetArea, name: node.targetName });
        } else {
          collectNominalOwners(node.target.type, owners, seen);
        }
      }
    });
  };
  collectRuleExprs(rule, scanExpr, () => {});

  const shared = new Set(config.boundaries.shared_areas ?? []);
  let touchesLocal = false;
  const foreignCounts = new Map<string, number>();
  for (const owner of owners) {
    if (owner.area === area.areaName) {
      touchesLocal = true;
      continue;
    }
    const ownerEnv = program.areas.get(owner.area);
    if (ownerEnv === undefined || isExternalArea(ownerEnv) || shared.has(owner.area)) continue;
    foreignCounts.set(owner.area, (foreignCounts.get(owner.area) ?? 0) + 1);
  }

  const verdict = classifyDomainOpacity(false, false, true, foreignCounts.size >= 1, touchesLocal);
  if (verdict !== 'foreign_footprint_gravity_w530') return null;

  const dominant = [...foreignCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
  const diag = makeDiagnostic(
    'W530',
    fileForSpan(area, rule.span),
    rule.span,
    `Pure rule "${area.areaName}::${rule.name}" operates exclusively on foreign domain types (dominant owner "${dominant}").`,
    {
      severity,
      area: area.areaName,
      hint: `Hoist "${rule.name}" to a pub rule in "${dominant}" or add a local domain type if it belongs in "${area.areaName}".`,
    },
  );
  return attachSpecHygieneRatchetKey(diag, `W530|${area.areaName}::${rule.name}|${dominant}`);
}

/** Checks workspace-local areas for foreign constructor branching and footprint gravity (`W530`). */
export function checkDomainOpacityHygiene(program: ProgramEnv, config: CanonConfig): readonly Diagnostic[] {
  const mode = effectiveSpecHygieneMode(config.hygiene, 'chk_domain_opacity', 'W530');
  if (mode === 'hygiene_off') return [];
  const severity = mode === 'hygiene_error' ? 'error' : 'warning';
  const diags: Diagnostic[] = [];

  for (const area of program.areaOrder) {
    if (isExternalArea(area) || !areaObligationsForOrigin(area.origin).check_hygiene) continue;
    const irArea = getOrLowerArea(area, program);
    const seenKeys = new Set<string>();

    const checkDeclBranches = (declName: string, run: (onExpr: (e: IrExpr) => void, onPat: (p: IrPat) => void) => void): void => {
      if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, area.areaName, declName, 'W530')) return;
      const report = (owner: NominalOwner, span: Span): void => {
        const key = `W530|${area.areaName}::${declName}|${owner.area}::${owner.name}`;
        if (seenKeys.has(key)) return;
        const allowed = isOwnerOpenOrAllowed(owner.area, area.areaName, owner.name, program, config);
        if (classifyDomainOpacity(true, allowed, false, false, false) !== 'foreign_ctor_branch_w530') return;
        seenKeys.add(key);
        const diag = makeDiagnostic(
          'W530',
          fileForSpan(area, span),
          span,
          `Declaration "${area.areaName}::${declName}" branches on foreign domain type "${owner.area}::${owner.name}".`,
          {
            severity,
            area: area.areaName,
            hint: `Delegate branching into a pub rule in "${owner.area}", mark "${owner.area}" shared, or add [[boundaries.enum_branch_allow]].`,
          },
        );
        diags.push(attachSpecHygieneRatchetKey(diag, key));
      };
      const onExpr = (e: IrExpr): void => collectExprBranches(e, area.areaName, report);
      const onPat = (p: IrPat): void => collectPatternBranches(p, area.areaName, report);
      run(onExpr, onPat);
    };

    for (const rule of irArea.rules) {
      checkDeclBranches(rule.name, (onExpr, onPat) => collectRuleExprs(rule, onExpr, onPat));
      const grav = checkRuleFootprintGravity(area, rule, program, config, severity);
      if (grav !== null) diags.push(grav);
    }
    for (const q of irArea.queries) {
      checkDeclBranches(q.name, onExpr => {
        for (const r of q.requires) onExpr(r);
        collectPreEffectExprs(q.preEffects, onExpr);
        if (q.returnExpr) onExpr(q.returnExpr);
      });
    }
    for (const a of irArea.actions) {
      checkDeclBranches(a.name, onExpr => {
        for (const r of a.requires) onExpr(r);
        collectPreEffectExprs(a.preEffects, onExpr);
        collectEffectExprs(a.effects, onExpr);
        if (a.returnExpr) onExpr(a.returnExpr);
      });
    }
    for (const inv of irArea.invariants) {
      checkDeclBranches(inv.name, onExpr => onExpr(inv.expr));
    }
    for (const law of irArea.laws) {
      checkDeclBranches(law.name, onExpr => {
        if (law.where) onExpr(law.where);
        onExpr(law.body);
      });
    }
  }
  return diags;
}
