/**
 * Pillar 2 Spec Hygiene (`W529`): Spec Islands & Structural Shadow Twins.
 *
 * Detects non-`pub` declarations unreachable from any live runtime root
 * (`state`, `entity`, `atom`, `invariant`, `assume`, `action`, `query`, `binds`,
 * or `pub` declarations — `law` and `example` are observers, never roots) and
 * structural shadow twins (near-duplicate enums, records, and revision-suffixed
 * declarations). Pure module: zero `node:` / `bun:` / `typescript` imports.
 */

import type { Decl, Expr, WorkflowStmt } from '../ast.ts';
import type { TypeExpr } from '../ast-expr.ts';
import { visitExpr } from '../ast-visit.ts';
import { areaObligationsForOrigin } from '../canon_core.rules.canon.ts';
import { classifySpecLiveness } from '../canon_guardrails.rules.canon.ts';
import { selectProgressiveBand } from '../clone-groups.ts';
import type { CanonConfig } from '../config.ts';
import { effectiveSpecHygieneMode, shouldUseProgressiveBands } from '../config-hygiene.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, isExternalArea, type AreaEnv, type ProgramEnv } from '../env.ts';
import { isSpecHygieneAllowlisted } from '../hygiene-canon.ts';
import { attachSpecHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExpr, IrLaw, IrPat, IrRule } from '../ir/types.ts';
import type { IrWorkflowStmt } from '../ir/types-v010.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome, visitIrPat } from '../ir/visit.ts';
import { matchesGlobPattern, toPosixPath } from '../paths.ts';
import { unwrapType, type SemType } from '../types.ts';
import { collectNominalOwners, collectOwnersFromTypeExpr, collectPreEffectExprs, type NominalOwner } from './domain-opacity.ts';
import { collectShadowTwins, collectSingletonTagEnumFindings, declKey, type DeclInfo } from './shadow-twins.ts';

type TrackedDecl = Extract<Decl, { kind: 'TypeDecl' | 'RecordDecl' | 'EnumDecl' | 'LatticeDecl' | 'RuleDecl' | 'GridDecl' }>;

function addTypeKeys(t: SemType, out: Set<string>, seen: Set<SemType>): void {
  const owners: NominalOwner[] = [];
  collectNominalOwners(t, owners, seen);
  for (const o of owners) out.add(declKey(o.area, o.name));
  const u = unwrapType(t);
  if (u.kind === 'subset') out.add(declKey(u.parentEnum.area, u.parentEnum.name));
}

function addTypeExprKeys(te: TypeExpr | undefined, area: AreaEnv, out: Set<string>): void {
  if (te === undefined) return;
  const owners: NominalOwner[] = [];
  collectOwnersFromTypeExpr(te, area, owners);
  for (const o of owners) out.add(declKey(o.area, o.name));
}

function collectRefsFromAstDecl(d: Decl, area: AreaEnv, out: Set<string>): void {
  switch (d.kind) {
    case 'TypeDecl':
      if (d.def.kind === 'alias') {
        addTypeExprKeys(d.def.base, area, out);
      } else if (d.def.kind === 'union') {
        for (const v of d.def.variants) {
          for (const p of v.payload) addTypeExprKeys(p, area, out);
          for (const nf of v.namedFields ?? []) addTypeExprKeys(nf.type, area, out);
          for (const m of v.mixins ?? []) addTypeExprKeys(m.target, area, out);
        }
      }
      return;
    case 'RecordDecl':
      for (const f of d.fields) addTypeExprKeys(f.type, area, out);
      addTypeExprKeys(d.restField?.type, area, out);
      for (const m of d.mixins ?? []) addTypeExprKeys(m.target, area, out);
      return;
    case 'RuleDecl':
    case 'GridDecl':
      for (const p of d.params) addTypeExprKeys(p.type, area, out);
      addTypeExprKeys(d.returnType, area, out);
      return;
    case 'ActionDecl':
    case 'QueryDecl':
      for (const p of d.params) addTypeExprKeys(p.type, area, out);
      addTypeExprKeys(d.returnType, area, out);
      addTypeExprKeys(d.errorType, area, out);
      return;
    case 'StateDecl':
      for (const f of d.fields) addTypeExprKeys(f.type, area, out);
      return;
    case 'AtomDecl':
      for (const f of d.fields) addTypeExprKeys(f.type, area, out);
      return;
    case 'EntityDecl':
      for (const m of d.mixins ?? []) addTypeExprKeys(m.target, area, out);
      for (const f of d.fields) addTypeExprKeys(f.type, area, out);
      for (const k of d.keys ?? []) addTypeExprKeys(k.type, area, out);
      return;
    case 'MixinDecl':
      for (const m of d.mixins ?? []) addTypeExprKeys(m.target, area, out);
      for (const f of d.fields) addTypeExprKeys(f.type, area, out);
      return;
    case 'ConstDecl':
      addTypeExprKeys(d.type, area, out);
      return;
    case 'ViewDecl':
      out.add(declKey(d.source.area?.name ?? area.areaName, d.source.name.name));
      for (const p of d.params) addTypeExprKeys(p.type, area, out);
      for (const cl of d.clauses) {
        if (cl.kind === 'redact' && cl.outType !== undefined) addTypeExprKeys(cl.outType, area, out);
        if (cl.kind === 'compute') addTypeExprKeys(cl.type, area, out);
      }
      return;
    case 'WorkflowDecl': {
      for (const p of d.params) addTypeExprKeys(p.type, area, out);
      addTypeExprKeys(d.returnType, area, out);
      for (const r of d.requires) collectRefsFromAstExpr(r, area, out);
      for (const rf of d.refuses) {
        collectRefsFromAstExpr(rf.condition, area, out);
        collectRefsFromAstExpr(rf.errorExpr, area, out);
      }
      for (const en of d.ensures) collectRefsFromAstExpr(en.expr, area, out);
      const walkAstWf = (stmts: readonly WorkflowStmt[]): void => {
        for (const s of stmts) {
          if (s.kind === 'wf_let') {
            addTypeExprKeys(s.type, area, out);
            collectRefsFromAstExpr(s.value, area, out);
          } else if (s.kind === 'wf_step') {
            for (const a of s.args) collectRefsFromAstExpr(a, area, out);
          } else if (s.kind === 'wf_if') {
            collectRefsFromAstExpr(s.cond, area, out);
            walkAstWf(s.thenStmts);
            walkAstWf(s.elseStmts);
          } else if (s.kind === 'wf_match') {
            collectRefsFromAstExpr(s.scrutinee, area, out);
            for (const arm of s.arms) walkAstWf(arm.stmts);
          } else if (s.kind === 'wf_for') {
            collectRefsFromAstExpr(s.iter, area, out);
            collectRefsFromAstExpr(s.limit, area, out);
            walkAstWf(s.body);
          } else if (s.kind === 'wf_step_sleep') {
            collectRefsFromAstExpr(s.duration, area, out);
          } else if (s.kind === 'wf_return') {
            collectRefsFromAstExpr(s.value, area, out);
          }
        }
      };
      walkAstWf(d.body);
      return;
    }
    case 'LawDecl':
      for (const q of d.quantifiers) {
        if (q.kind === 'vars' && q.domain.kind === 'type') addTypeExprKeys(q.domain.type, area, out);
      }
      return;
    default:
      return;
  }
}

function collectRefsFromAstExpr(expr: Expr | undefined, area: AreaEnv, out: Set<string>): void {
  if (expr === undefined) return;
  visitExpr(expr, node => {
    if (node.kind === 'ref') {
      const segs = node.name.segments;
      if (segs.length >= 2) {
        out.add(declKey(segs[0]!.name, segs[1]!.name));
        return;
      }
      const ident = segs[0]?.name;
      if (ident === undefined) return;
      const impT = area.importedTypes.get(ident);
      if (impT) out.add(declKey(impT.area, impT.name));
      else if (area.types.has(ident)) out.add(declKey(area.areaName, ident));
      const impC = area.importedCallables.get(ident);
      if (impC) out.add(declKey(impC.area, impC.name));
      else if (area.callables.has(ident)) out.add(declKey(area.areaName, ident));
    }
  });
}

function collectRefsFromIrPat(pat: IrPat, out: Set<string>, seen: Set<SemType>): void {
  visitIrPat(pat, p => {
    addTypeKeys(p.type, out, seen);
    if (p.kind === 'in_subset') addTypeKeys(p.subset, out, seen);
    else if (p.kind === 'binder' && p.subset !== undefined) addTypeKeys(p.subset, out, seen);
    else if (p.kind === 'set') addTypeKeys(p.elemType, out, seen);
  });
}

function collectRefsFromIrExpr(expr: IrExpr | undefined, out: Set<string>, seen: Set<SemType>): void {
  if (expr === undefined) return;
  visitIrExpr(expr, node => {
    addTypeKeys(node.type, out, seen);
    if (node.kind === 'call') {
      const t = node.target;
      if (t.area !== undefined && (t.kind === 'rule' || t.kind === 'grid' || t.kind === 'query')) out.add(declKey(t.area, t.name));
      else if (t.area !== undefined && t.kind === 'union_variant' && t.typeName !== undefined) out.add(declKey(t.area, t.typeName));
    } else if (node.kind === 'type_ref') {
      out.add(declKey(node.area, node.name));
    } else if (node.kind === 'match') {
      for (const arm of node.arms) collectRefsFromIrPat(arm.pattern, out, seen);
    }
  });
}

function collectRefsFromRule(rule: IrRule, out: Set<string>, seen: Set<SemType>): void {
  for (const p of rule.params) addTypeKeys(p.type, out, seen);
  addTypeKeys(rule.returnType, out, seen);
  if (rule.body.kind === 'expr') return collectRefsFromIrExpr(rule.body.expr, out, seen);
  for (const s of rule.body.skips) collectRefsFromIrExpr(s.condition, out, seen);
  for (const b of rule.body.branches) {
    if (b.patterns) for (const pat of b.patterns) collectRefsFromIrPat(pat, out, seen);
    collectRefsFromIrExpr(b.condition, out, seen);
    visitIrOutcome(b.outcome, e => collectRefsFromIrExpr(e, out, seen));
  }
  if (rule.body.otherwise) visitIrOutcome(rule.body.otherwise, e => collectRefsFromIrExpr(e, out, seen));
}

function collectLawRefs(law: IrLaw, out: Set<string>, seen: Set<SemType>): void {
  for (const q of law.quantifiers) {
    if (q.kind === 'vars') {
      addTypeKeys(q.varType, out, seen);
      if (q.permExpr) collectRefsFromIrExpr(q.permExpr, out, seen);
    } else if (q.kind === 'step') {
      if (q.resultType) addTypeKeys(q.resultType, out, seen);
      for (const a of q.args ?? []) addTypeKeys(a.type, out, seen);
      for (const t of q.targets ?? []) {
        for (const p of t.params) addTypeKeys(p.type, out, seen);
        addTypeKeys(t.resultType, out, seen);
      }
    }
  }
  collectRefsFromIrExpr(law.where, out, seen);
  collectRefsFromIrExpr(law.body, out, seen);
}

function matchesAnyTestPattern(modPath: string, patterns: readonly string[]): boolean {
  const norm = toPosixPath(modPath);
  return patterns.some(p => norm.includes(p) || matchesGlobPattern(norm, p));
}

function collectLiveRoots(area: AreaEnv, irArea: IrArea, out: Set<string>, seen: Set<SemType>, testPatterns: readonly string[]): void {
  const onExpr = (e: IrExpr): void => collectRefsFromIrExpr(e, out, seen);
  const onType = (t: SemType): void => addTypeKeys(t, out, seen);
  for (const sf of irArea.stateFields) {
    onType(sf.type);
    onExpr(sf.init);
  }
  for (const inv of irArea.invariants) onExpr(inv.expr);
  const walkCallableRoots = (cal: IrArea['queries'][number] | IrArea['actions'][number]): void => {
    for (const p of cal.params) onType(p.type);
    onType(cal.returnType);
    onType(cal.errorType);
    for (const r of cal.requires) onExpr(r);
    collectPreEffectExprs(cal.preEffects, onExpr, onType);
    if ('effects' in cal) {
      for (const ef of cal.effects) visitIrEffect(ef, onExpr);
    }
    if (cal.returnExpr) onExpr(cal.returnExpr);
  };
  for (const q of irArea.queries) walkCallableRoots(q);
  for (const a of irArea.actions) walkCallableRoots(a);
  const walkIrWfStmts = (stmts: readonly IrWorkflowStmt[]): void => {
    for (const s of stmts) {
      switch (s.kind) {
        case 'wf_let':
          onType(s.type);
          onExpr(s.value);
          break;
        case 'wf_step_action':
          out.add(declKey(s.area, s.action));
          onType(s.resultType);
          for (const a of s.args) onExpr(a);
          break;
        case 'wf_step_query':
          out.add(declKey(s.area, s.query));
          onType(s.resultType);
          for (const a of s.args) onExpr(a);
          break;
        case 'wf_step_port':
          out.add(declKey(s.area, s.port));
          onType(s.resultType);
          for (const a of s.args) onExpr(a);
          break;
        case 'wf_step_workflow':
          out.add(declKey(s.area, s.workflow));
          onType(s.resultType);
          for (const a of s.args) onExpr(a);
          break;
        case 'wf_for':
          onType(s.itemType);
          onExpr(s.iter);
          walkIrWfStmts(s.body);
          break;
        case 'wf_if':
          onExpr(s.cond);
          walkIrWfStmts(s.thenStmts);
          walkIrWfStmts(s.elseStmts);
          break;
        case 'wf_match':
          onExpr(s.scrutinee);
          for (const arm of s.arms) {
            onType(arm.pattern.type);
            walkIrWfStmts(arm.stmts);
          }
          break;
        case 'wf_step_sleep':
          onExpr(s.duration);
          break;
        case 'wf_return':
          onExpr(s.value);
          break;
      }
    }
  };
  for (const wf of irArea.workflows ?? []) {
    if (wf.isPub) out.add(declKey(area.areaName, wf.name));
    for (const p of wf.params) onType(p.type);
    onType(wf.returnType);
    for (const req of wf.requires) onExpr(req);
    for (const ref of wf.refuses) {
      onExpr(ref.cond);
      onExpr(ref.error);
    }
    for (const ens of wf.ensures) onExpr(ens.pred);
    walkIrWfStmts(wf.body);
  }
  for (const clause of area.header.clauses) {
    if (clause.kind === 'binds_fn') {
      if (clause.sig !== undefined) {
        for (const p of clause.sig.params) addTypeExprKeys(p.type, area, out);
        addTypeExprKeys(clause.sig.returnType, area, out);
      }
      if (clause.sig === undefined || matchesAnyTestPattern(clause.endpoint.module.value, testPatterns)) {
        out.add(declKey(area.areaName, clause.name.name));
      }
      const cEntry = area.callables.get(clause.name.name);
      if (cEntry !== undefined) {
        if ('params' in cEntry) for (const p of cEntry.params) onType(p.type);
        if ('returnType' in cEntry) onType(cEntry.returnType);
      }
    } else if (clause.kind === 'binds_schema') {
      out.add(declKey(area.areaName, clause.target.name.name));
      const te = area.types.get(clause.target.name.name);
      if (te !== undefined) onType(te.semType);
    }
  }
  for (const d of area.spec.decls) {
    if (d.kind === 'AtomDecl' || d.kind === 'EntityDecl') {
      out.add(declKey(area.areaName, d.name.name));
      const te = area.types.get(d.name.name);
      if (te) onType(te.semType);
      collectRefsFromAstDecl(d, area, out);
      for (const f of d.fields) if ('defaultValue' in f) collectRefsFromAstExpr(f.defaultValue, area, out);
    } else if (d.kind === 'StateDecl' || d.kind === 'ActionDecl' || d.kind === 'QueryDecl' || d.kind === 'WorkflowDecl') {
      collectRefsFromAstDecl(d, area, out);
      if (d.kind === 'WorkflowDecl' && d.isPub === true) out.add(declKey(area.areaName, d.name.name));
    } else if (d.kind === 'AssumeDecl') {
      collectRefsFromAstExpr(d.expr, area, out);
    } else if ('isPub' in d && d.isPub === true && 'name' in d) {
      out.add(declKey(area.areaName, d.name.name));
    }
  }
}

/** Checks workspace-local areas for spec islands and structural shadow twins (`W529`). */
export function checkSpecIslandsHygiene(program: ProgramEnv, config: CanonConfig): readonly Diagnostic[] {
  const mode = effectiveSpecHygieneMode(config.hygiene, 'chk_spec_islands', 'W529');
  if (mode === 'hygiene_off') return [];
  const severity = mode === 'hygiene_error' ? 'error' : 'warning';
  const localAreas = program.areaOrder.filter(a => !isExternalArea(a) && areaObligationsForOrigin(a.origin).check_hygiene);
  if (localAreas.length === 0) return [];

  const declsByKey = new Map<string, DeclInfo>();
  const irByArea = new Map<string, IrArea>();
  const isTrackable = (d: Decl): d is TrackedDecl =>
    d.kind === 'TypeDecl' ||
    d.kind === 'RecordDecl' ||
    d.kind === 'EnumDecl' ||
    d.kind === 'LatticeDecl' ||
    d.kind === 'RuleDecl' ||
    d.kind === 'GridDecl';

  for (const area of localAreas) {
    irByArea.set(area.areaName, getOrLowerArea(area, program));
    for (const d of area.spec.decls) {
      if (!isTrackable(d)) continue;
      const category: 'type' | 'callable' = d.kind === 'RuleDecl' || d.kind === 'GridDecl' ? 'callable' : 'type';
      const key = declKey(area.areaName, d.name.name);
      if (!declsByKey.has(key)) declsByKey.set(key, { key, area, name: d.name.name, category, isPub: d.isPub === true, span: d.span });
    }
  }

  const reachable = new Set<string>();
  const queue: string[] = [];
  const seenTypes = new Set<SemType>();
  const seed = (keys: ReadonlySet<string>): void => {
    for (const k of keys)
      if (!reachable.has(k)) {
        reachable.add(k);
        queue.push(k);
      }
  };
  const rootKeys = new Set<string>();
  const pureBridges: Set<string>[] = [];
  for (const area of localAreas) {
    const irArea = irByArea.get(area.areaName)!;
    collectLiveRoots(area, irArea, rootKeys, seenTypes, config.hygiene.test_patterns);
    const lawAstByName = new Map(area.spec.decls.flatMap(d => (d.kind === 'LawDecl' ? [[d.name.name, d] as const] : [])));
    for (const law of irArea.laws) {
      const lawAst = lawAstByName.get(law.name);
      if (law.mode !== 'pure' || law.adapters.length > 0 || law.hasStepQuantifier || law.hasStateQuantifier) {
        collectLawRefs(law, rootKeys, seenTypes);
        if (lawAst) collectRefsFromAstDecl(lawAst, area, rootKeys);
      } else {
        const bridge = new Set<string>();
        collectLawRefs(law, bridge, new Set<SemType>());
        if (lawAst) collectRefsFromAstDecl(lawAst, area, bridge);
        if (bridge.size > 0) pureBridges.push(bridge);
      }
    }
  }
  seed(rootKeys);

  const activeBridges = new Array<boolean>(pureBridges.length).fill(false);
  while (queue.length > 0) {
    const info = declsByKey.get(queue.shift()!);
    if (info) {
      const refs = new Set<string>();
      for (const d of info.area.spec.decls) {
        if (isTrackable(d) && d.name.name === info.name) collectRefsFromAstDecl(d, info.area, refs);
      }
      if (info.category === 'callable') {
        const rule = irByArea.get(info.area.areaName)?.rulesByName.get(info.name);
        if (rule) collectRefsFromRule(rule, refs, seenTypes);
      } else {
        const te = info.area.types.get(info.name);
        if (te) {
          addTypeKeys(te.semType, refs, seenTypes);
          if (te.aliasWhere) collectRefsFromAstExpr(te.aliasWhere, info.area, refs);
          const u = unwrapType(te.semType);
          if (u.kind === 'record' && u.where) collectRefsFromAstExpr(u.where, info.area, refs);
        }
      }
      seed(refs);
    }
    if (queue.length === 0) {
      for (let i = 0; i < pureBridges.length; i++) {
        if (activeBridges[i]) continue;
        const bridge = pureBridges[i]!;
        let connected = false;
        for (const k of bridge) {
          if (reachable.has(k)) {
            connected = true;
            break;
          }
        }
        if (connected) {
          activeBridges[i] = true;
          seed(bridge);
        }
      }
    }
  }

  const twins = collectShadowTwins(localAreas, declsByKey);
  const twinCandidates = [...twins.entries()].filter(([k]) => {
    const info = declsByKey.get(k);
    return info !== undefined && !isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, info.area.areaName, info.name, 'W529');
  });
  const twinBand = selectProgressiveBand(twinCandidates, ([, t]) => t.score, [95, 85, 70], 70, shouldUseProgressiveBands(config.hygiene));
  const bandedTwins = new Map(twinBand.items);
  const diags: Diagnostic[] = [];
  for (const info of declsByKey.values()) {
    const twin = bandedTwins.get(info.key);
    const verdict = classifySpecLiveness(reachable.has(info.key), info.isPub, twin !== undefined);
    if (verdict === 'decl_live_ok') continue;
    if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, info.area.areaName, info.name, 'W529')) continue;
    const tNote =
      verdict === 'decl_shadow_twin_w529' && twinBand.activeTier > twinBand.floorTier
        ? ` [tier >= ${twinBand.activeTier}%, floor ${twinBand.floorTier}%]`
        : '';
    const diag =
      verdict === 'decl_shadow_twin_w529'
        ? makeDiagnostic(
            'W529',
            fileForSpan(info.area, info.span),
            info.span,
            `Declaration "${info.area.areaName}::${info.name}" is a structural shadow twin: ${twin!.reason}${tNote}.`,
            { severity, area: info.area.areaName, hint: twin!.hint },
          )
        : makeDiagnostic(
            'W529',
            fileForSpan(info.area, info.span),
            info.span,
            `Non-pub ${info.category} "${info.area.areaName}::${info.name}" is a spec island (unreachable from live roots; laws/examples do not keep declarations alive).`,
            {
              severity,
              area: info.area.areaName,
              hint: `Reference "${info.name}" from a state/entity/action/query/invariant/binds/pub root, mark it pub, or delete it.`,
            },
          );
    diags.push(attachSpecHygieneRatchetKey(diag, `W529|${info.area.areaName}::${info.name}`));
  }
  for (const f of collectSingletonTagEnumFindings(localAreas)) {
    if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, f.area.areaName, f.name, 'W529')) continue;
    const diag = makeDiagnostic(
      'W529',
      fileForSpan(f.area, f.span),
      f.span,
      `Single-variant enum "${f.area.areaName}::${f.name}" is used only as a record discriminator alongside "${f.firstEnumName}".`,
      {
        severity,
        area: f.area.areaName,
        hint: 'Consolidate sibling records into a named-field tagged union: `type Union = variant { ...SharedMixin, ... } codec with { union_style: "tagged", tag: "kind" }`.',
      },
    );
    diags.push(attachSpecHygieneRatchetKey(diag, `W529|${f.area.areaName}::${f.name}|singleton_tag_enum`));
  }
  return diags;
}
