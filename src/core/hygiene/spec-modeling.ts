/**
 * Pillar 7 Spec Hygiene (`W538`): Canon 1.0 Spec Modeling Anti-Patterns.
 * Delegates classification precedence to spec-defined `classify_spec_modeling`.
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Decl, Expr } from '../ast.ts';
import type { EffectStmt } from '../ast-expr.ts';
import { areaObligationsForOrigin } from '../canon_core.rules.canon.ts';
import { classifySpecModeling } from '../canon_guardrails.rules.canon.ts';
import type { CanonConfig } from '../config.ts';
import { effectiveSpecHygieneMode } from '../config-hygiene.ts';
import { makeDiagnostic, type Diagnostic, type Span } from '../diagnostics.ts';
import { fileForSpan, isExternalArea, type AreaEnv, type ProgramEnv } from '../env.ts';
import { isSpecHygieneAllowlisted } from '../hygiene-canon.ts';
import { attachSpecHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import {
  checkFinitePriorityRule,
  checkGatedBooleanSoup,
  checkStringlyCodeOutput,
  checkUnrolledIndexedFields,
  effectsMentionField,
  exprMentionsField,
  isIntFieldType,
  isMonotonicCounterAssign,
  isPositiveCounterIncrement,
  preEffectsMentionField,
} from './spec-modeling-checks.ts';
import {
  buildEntityCreateSiteIndex,
  checkConstantZeroEntityFields,
  checkGridGatedBooleanSoup,
  checkParallelLetPipelineInCallable,
  checkParallelLetPipelineInRule,
} from './spec-modeling-extra.ts';

function emitW539(
  diags: Diagnostic[],
  area: AreaEnv,
  config: CanonConfig,
  severity: 'warning' | 'error',
  symbol: string,
  subKey: string,
  span: Span,
  msg: string,
  hint: string,
): void {
  if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, area.areaName, symbol, 'W538')) return;
  const d = makeDiagnostic('W538', fileForSpan(area, span), span, msg, { severity, area: area.areaName, hint });
  attachSpecHygieneRatchetKey(d, `W538|${area.areaName}::${symbol}|${subKey}`);
  diags.push(d);
}

function declMentionsField(d: Decl, fn: string): boolean {
  let hit = false;
  const checkE = (e: Expr | undefined): void => {
    if (e !== undefined && !hit && exprMentionsField(e, fn)) hit = true;
  };
  if (d.kind === 'InvariantDecl') checkE(d.expr);
  else if (d.kind === 'LawDecl') {
    checkE(d.body);
    checkE(d.where);
  } else if (d.kind === 'RuleDecl' && d.body.kind === 'expr') checkE(d.body.expr);
  else if (d.kind === 'RuleDecl' && d.body.kind === 'cases') {
    for (const c of d.body.whens) {
      checkE(c.condition);
      if (c.outcome.kind === 'expr') checkE(c.outcome.expr);
    }
    if (d.body.otherwise?.kind === 'expr') checkE(d.body.otherwise.expr);
  } else if (d.kind === 'GridDecl') {
    for (const r of d.rows) {
      if (r.outcome.kind === 'expr') checkE(r.outcome.expr);
    }
  } else if (d.kind === 'QueryDecl') {
    for (const req of d.requires) checkE(req);
    checkE(d.returnExpr);
  } else if (d.kind === 'ExampleDecl') {
    for (const st of d.stmts) {
      if (st.kind === 'expect') checkE(st.expr);
      else if (st.kind === 'let') checkE(st.value);
    }
  } else if (d.kind === 'ViewDecl') {
    for (const f of d.clauses) {
      if (f.kind === 'redact') {
        checkE(f.whenExpr);
        checkE(f.thenExpr);
        checkE(f.elseExpr);
      }
    }
  }
  return hit;
}

/** Pillar 7 (`W538`): detects Canon 1.0 spec-modeling anti-patterns across local areas. */
export function checkSpecModelingHygiene(program: ProgramEnv, config: CanonConfig): readonly Diagnostic[] {
  const mode = effectiveSpecHygieneMode(config.hygiene, 'chk_spec_modeling', 'W538');
  if (mode === 'hygiene_off') return [];
  const severity = mode === 'hygiene_error' ? 'error' : 'warning';
  const diags: Diagnostic[] = [];
  const createSiteIndex = buildEntityCreateSiteIndex(program);

  for (const area of program.areaOrder) {
    if (isExternalArea(area) || !areaObligationsForOrigin(area.origin).check_hygiene) continue;
    const irArea = getOrLowerArea(area, program);

    for (const decl of area.spec.decls) {
      if (decl.kind === 'RuleDecl' || decl.kind === 'GridDecl') {
        const entry = area.callables.get(decl.name.name);
        const paramTypes = entry !== undefined && 'params' in entry ? entry.params.map(p => p.type) : [];
        const returnType = entry !== undefined && 'returnType' in entry ? entry.returnType : undefined;
        const irRule = irArea.rulesByName.get(decl.name.name);
        const isFinitePrio = decl.kind === 'RuleDecl' && checkFinitePriorityRule(decl, area, paramTypes);
        const isBoolSoup =
          decl.kind === 'RuleDecl'
            ? checkGatedBooleanSoup(irRule)
            : checkGridGatedBooleanSoup(decl, paramTypes);
        const isStringly = returnType !== undefined && checkStringlyCodeOutput(decl, paramTypes, returnType);
        const isParallelLet = decl.kind === 'RuleDecl' && checkParallelLetPipelineInRule(irRule);
        const v = classifySpecModeling(isFinitePrio, isBoolSoup, isStringly, false, false, isParallelLet, false);
        if (v === 'spec_finite_priority_rule_w539') {
          emitW539(
            diags,
            area,
            config,
            severity,
            decl.name.name,
            'finite_priority_rule',
            decl.span,
            `Finite multi-factor rule "${area.areaName}::${decl.name.name}" belongs in a total "grid".`,
            'Rewrite this finite multi-factor "by priority" rule as a "grid" so Canon proves disjointness (E303), flags wildcard absorptions (W307), and tracks cell-level grid_flips in canon diff.',
          );
        } else if (v === 'spec_gated_boolean_soup_w539') {
          emitW539(
            diags,
            area,
            config,
            severity,
            decl.name.name,
            'gated_boolean_soup',
            decl.span,
            decl.kind === 'GridDecl'
              ? `Grid "${area.areaName}::${decl.name.name}" packs >=5 Bool columns into parallel/co-activating gated flag clusters.`
              : `Rule "${area.areaName}::${decl.name.name}" takes >=3 Bool parameters with >=2 strictly polarity-gated flags.`,
            'Model gated boolean flag groups (e.g. "has_x" + "x_*") as an Option<T> or named-field union variant instead of passing pre-computed boolean flags.',
          );
        } else if (v === 'spec_stringly_code_output_w539') {
          emitW539(
            diags,
            area,
            config,
            severity,
            decl.name.name,
            'stringly_code_output',
            decl.span,
            `Public ${decl.kind === 'GridDecl' ? 'grid' : 'rule'} "${area.areaName}::${decl.name.name}" returns a closed set of snake_case String code literals.`,
            'Return a typed "pub enum" (using "codec with { enum_variants: ... }" or "enum_strip_prefix = true" for wire strings) instead of raw snake_case String error/reason literals.',
          );
        } else if (v === 'spec_parallel_let_pipeline_w539') {
          emitW539(
            diags,
            area,
            config,
            severity,
            decl.name.name,
            'parallel_let_pipeline',
            decl.span,
            `Rule "${area.areaName}::${decl.name.name}" repeats parallel cloned "let" pipeline lanes.`,
            'Extract a shared helper rule parameterized by lane/axis (e.g. enum tag or config record) instead of duplicating parallel "let" stage pipelines.',
          );
        }
      } else if (decl.kind === 'ActionDecl' || decl.kind === 'QueryDecl') {
        const irCallable =
          decl.kind === 'ActionDecl'
            ? irArea.actions.find(a => a.name === decl.name.name)
            : irArea.queries.find(q => q.name === decl.name.name);
        if (
          checkParallelLetPipelineInCallable(irCallable) &&
          classifySpecModeling(false, false, false, false, false, true, false) === 'spec_parallel_let_pipeline_w539'
        ) {
          emitW539(
            diags,
            area,
            config,
            severity,
            decl.name.name,
            'parallel_let_pipeline',
            decl.span,
            `${decl.kind === 'ActionDecl' ? 'Action' : 'Query'} "${area.areaName}::${decl.name.name}" repeats parallel cloned "let" pipeline lanes in pre-effects.`,
            'Extract a shared helper rule parameterized by lane/axis instead of duplicating parallel "let" stage pipelines.',
          );
        }
      } else if (decl.kind === 'EntityDecl' || decl.kind === 'RecordDecl') {
        const names = decl.fields.map(f => f.name.name);
        const isUnrolled = checkUnrolledIndexedFields(names);
        const zeroFields = decl.kind === 'EntityDecl' ? checkConstantZeroEntityFields(decl, area, createSiteIndex) : null;
        const v = classifySpecModeling(false, false, false, isUnrolled, false, false, zeroFields !== null);
        if (v === 'spec_unrolled_indexed_fields_w539') {
          emitW539(
            diags,
            area,
            config,
            severity,
            decl.name.name,
            'unrolled_indexed_fields',
            decl.span,
            `${decl.kind === 'EntityDecl' ? 'Entity' : 'Record'} "${area.areaName}::${decl.name.name}" unrolls sequential numbered field clusters.`,
            'Extract a child entity (with key/index/acyclic relations) or reusable record/mixin instead of unrolling numbered "<stem>1_*", "<stem>2_*" fields.',
          );
        } else if (v === 'spec_constant_zero_entity_fields_w539' && zeroFields !== null) {
          emitW539(
            diags,
            area,
            config,
            severity,
            decl.name.name,
            'constant_zero_entity_fields',
            decl.span,
            `Entity "${area.areaName}::${decl.name.name}" leaves ${zeroFields.length} un-defaulted fields (${zeroFields.join(', ')}) initialized exclusively to zero/empty literals at every create site.`,
            'Declare default values (= none / = {} / = [] / = false) on entity fields that always start empty so create sites stay concise and explicit.',
          );
        }
      }
    }

    const candidates: { owner: string; field: string; span: Span }[] = [];
    for (const ent of area.spec.decls) {
      if (ent.kind !== 'EntityDecl') continue;
      for (const f of ent.fields) {
        const te = area.types.get(ent.name.name);
        const semField = te?.semType.kind === 'entity' ? te.semType.fields.get(f.name.name) : undefined;
        if (!f.isGhost && f.mutability === 'var' && semField !== undefined && isIntFieldType(semField.type)) {
          candidates.push({ owner: ent.name.name, field: f.name.name, span: f.span });
        }
      }
    }
    for (const [sName, sf] of area.stateFields) {
      if (!sf.isGhost && sf.mutability !== 'static' && isIntFieldType(sf.type)) {
        candidates.push({ owner: 'state', field: sName, span: sf.span });
      }
    }
    if (candidates.length === 0) continue;
    const actions = area.spec.decls.filter((d): d is Extract<Decl, { kind: 'ActionDecl' }> => d.kind === 'ActionDecl');
    const invariantsAndLaws = area.spec.decls.filter(
      (d): d is Extract<Decl, { kind: 'InvariantDecl' | 'LawDecl' }> => d.kind === 'InvariantDecl' || d.kind === 'LawDecl',
    );
    const otherReadDecls = area.spec.decls.filter(
      d => d.kind === 'RuleDecl' || d.kind === 'GridDecl' || d.kind === 'ViewDecl' || d.kind === 'QueryDecl' || d.kind === 'ExampleDecl',
    );
    for (const c of candidates) {
      let mutCount = 0;
      let hasIncrement = false;
      let onlyMonotonic = true;
      let readOutside = false;
      const isStateOwner = c.owner === 'state';
      const checkMut = (stmts: readonly EffectStmt[]): void => {
        for (const st of stmts) {
          if (
            st.kind === 'assign' &&
            st.target.field.name === c.field &&
            (isStateOwner ? st.target.root === 'state' : st.target.root !== 'state')
          ) {
            mutCount += 1;
            if (isPositiveCounterIncrement(c.field, st.value)) hasIncrement = true;
            else if (!isMonotonicCounterAssign(c.field, st.value)) onlyMonotonic = false;
          } else if (st.kind === 'if') {
            checkMut(st.thenEffects);
            if (st.elseEffects !== undefined) checkMut(st.elseEffects);
          } else if (st.kind === 'for_each' || st.kind === 'for_each_in' || st.kind === 'ghost_block') {
            checkMut(st.effects);
          }
        }
      };
      for (const act of actions) {
        checkMut(act.effects);
        if (act.requires.some(r => exprMentionsField(r, c.field))) readOutside = true;
        if (preEffectsMentionField(act.preEffects, c.field)) readOutside = true;
        if (act.returnExpr !== undefined && exprMentionsField(act.returnExpr, c.field)) readOutside = true;
        if (effectsMentionField(act.effects, c.field, c.field)) readOutside = true;
      }
      if (mutCount === 0 || !hasIncrement || !onlyMonotonic || readOutside) continue;
      if (otherReadDecls.some(d => declMentionsField(d, c.field))) continue;
      if (!invariantsAndLaws.some(d => declMentionsField(d, c.field))) continue;
      if (classifySpecModeling(false, false, false, false, true, false, false) === 'spec_unmarked_ghost_counter_w539') {
        emitW539(
          diags,
          area,
          config,
          severity,
          `${c.owner}.${c.field}`,
          'unmarked_ghost_counter',
          c.span,
          `Physical field "${c.owner}.${c.field}" is only mutated monotonically and read solely in invariants/laws.`,
          'Mark verification-only audit counters "ghost var" and update them inside "ghost { ... }" blocks so they do not pollute physical state or StorePort schemas.',
        );
      }
    }
  }
  return diags;
}
