/**
 * Pure Core pillar 5 (`W532` example bloat & `W533` witness redundancy checks).
 * Zero `node:` / `bun:` / `typescript` imports.
 */

import { collectLocalHygieneAreas } from './law-recitation.ts';
import {
  analyzeCallableClosure,
  checkAreaExtendedExampleBloat,
  checkAreaGridRecitation,
  collectProseEmbeddedExamples,
} from './examples-witness-extra.ts';
import { classifyExampleHygiene } from '../canon_guardrails.rules.canon.ts';
import { selectProgressiveBand } from '../clone-groups.ts';
import type { CanonConfig } from '../config.ts';
import { effectiveSpecHygieneMode, shouldUseProgressiveBands } from '../config-hygiene.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { isSpecHygieneAllowlisted } from '../hygiene-canon.ts';
import { attachSpecHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { canonicalExprKey } from '../ir/egraph-canon.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { unwrapType } from '../types.ts';
import type { IrArea, IrExample, IrExpr } from '../ir/types.ts';
import { verifySingleExample, type SingleExampleTraceResult } from '../runtime/examples.ts';

const PURE_DUMP_EXPECT_CAP = 15;

function expectShapeKey(expr: IrExpr): string {
  switch (expr.kind) {
    case 'int':
    case 'decimal':
    case 'string':
      return 'L';
    case 'bool':
      return `b:${expr.value}`;
    case 'none':
    case 'unit':
    case 'self':
    case 'unchanged_all':
      return expr.kind;
    case 'local':
      return 'v';
    case 'state_field':
      return `sf:${expr.area}.${expr.field}`;
    case 'field':
      return `${expectShapeKey(expr.target)}.${expr.field}`;
    case 'tuple_proj':
      return `${expectShapeKey(expr.target)}#${expr.index}`;
    case 'paren':
      return expectShapeKey(expr.inner);
    case 'labeled':
      return expectShapeKey(expr.expr);
    case 'unary':
      return `${expr.op}(${expectShapeKey(expr.operand)})`;
    case 'binary':
      return `${expr.op}(${expectShapeKey(expr.left)},${expectShapeKey(expr.right)})`;
    case 'if':
      return `if(${expectShapeKey(expr.cond)},${expectShapeKey(expr.thenExpr)},${expectShapeKey(expr.elseExpr)})`;
    case 'let':
      return `let(${expectShapeKey(expr.value)},${expectShapeKey(expr.body)})`;
    case 'call':
      return `call:${expr.target.name}(${expr.args.map(expectShapeKey).join(',')})`;
    case 'builtin':
      return `bi:${expr.name}(${expr.args.map(expectShapeKey).join(',')})`;
    case 'ctor_ref':
      return `ctor:${expr.typeName}.${expr.memberOrVariant}`;
    case 'match':
      return `match(${expectShapeKey(expr.scrutinee)},${expr.arms.map(a => `${a.pattern.kind}:${expectShapeKey(a.expr)}`).join('|')})`;
    case 'record_lit':
      return `rec(${[...expr.fields]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(f => `${f.name}:${expectShapeKey(f.value)}`)
        .join(',')})`;
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit':
      return `${expr.kind}(${expr.elements.map(expectShapeKey).join(',')})`;
    default:
      return expr.kind;
  }
}

function collectCalledLocalRules(expr: IrExpr, areaName: string, out: Set<string>): void {
  switch (expr.kind) {
    case 'call':
      if ((expr.target.kind === 'rule' || expr.target.kind === 'grid' || expr.target.kind === 'query') && expr.target.area === areaName) {
        const argKey = expr.args.map(a => canonicalExprKey(a)).join(',');
        out.add(`call:${expr.target.area}::${expr.target.name}(${argKey})`);
      }
      for (const a of expr.args) collectCalledLocalRules(a, areaName, out);
      break;
    case 'builtin':
      for (const a of expr.args) collectCalledLocalRules(a, areaName, out);
      break;
    case 'paren':
      collectCalledLocalRules(expr.inner, areaName, out);
      break;
    case 'labeled':
      collectCalledLocalRules(expr.expr, areaName, out);
      break;
    case 'unary':
      collectCalledLocalRules(expr.operand, areaName, out);
      break;
    case 'binary':
      collectCalledLocalRules(expr.left, areaName, out);
      collectCalledLocalRules(expr.right, areaName, out);
      break;
    case 'if':
      out.add(`if:${expr.span.start.line}:${expr.span.start.col}`);
      collectCalledLocalRules(expr.cond, areaName, out);
      collectCalledLocalRules(expr.thenExpr, areaName, out);
      collectCalledLocalRules(expr.elseExpr, areaName, out);
      break;
    case 'let':
      collectCalledLocalRules(expr.value, areaName, out);
      collectCalledLocalRules(expr.body, areaName, out);
      break;
    case 'field':
    case 'tuple_proj':
      collectCalledLocalRules(expr.target, areaName, out);
      break;
    case 'record_lit':
      for (const f of expr.fields) collectCalledLocalRules(f.value, areaName, out);
      break;
    case 'record_update':
      collectCalledLocalRules(expr.target, areaName, out);
      for (const f of expr.fields) collectCalledLocalRules(f.value, areaName, out);
      break;
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit':
      for (const e of expr.elements) collectCalledLocalRules(e, areaName, out);
      break;
    case 'match':
      collectCalledLocalRules(expr.scrutinee, areaName, out);
      for (const a of expr.arms) collectCalledLocalRules(a.expr, areaName, out);
      break;
    case 'quantified':
      collectCalledLocalRules(expr.iter, areaName, out);
      collectCalledLocalRules(expr.body, areaName, out);
      break;
    default:
      break;
  }
}

interface ExampleCoverageRecord {
  readonly ex: IrExample;
  readonly declOrder: number;
  readonly stepCount: number;
  readonly expectCount: number;
  readonly lineCount: number;
  readonly features: ReadonlySet<string>;
}

function collectExampleFeatures(ex: IrExample, irArea: IrArea, trace: SingleExampleTraceResult): Set<string> {
  const features = new Set<string>();
  const executedActions = new Set<string>(trace.executedActions);

  if (trace.executedSteps !== undefined) {
    for (const s of trace.executedSteps) {
      features.add(`rtstep:${irArea.areaName}::${s.action}:ok`);
      executedActions.add(s.action);
    }
  }

  for (const g of ex.givens) {
    if (g.kind === 'assigned') {
      collectCalledLocalRules(g.value, irArea.areaName, features);
    } else if (g.kind === 'state') {
      features.add(`given:state:${g.area ?? irArea.areaName}.${g.field}`);
      collectCalledLocalRules(g.value, irArea.areaName, features);
    } else if (g.kind === 'create') {
      features.add(`given:create:${g.entityArea}::${g.entityName}`);
    }
  }

  for (const st of ex.stmts) {
    if (st.kind === 'let') {
      collectCalledLocalRules(st.value, irArea.areaName, features);
    } else if (st.kind === 'expect') {
      features.add(`expect:${expectShapeKey(st.expr)}`);
      collectCalledLocalRules(st.expr, irArea.areaName, features);
    } else if (st.kind === 'step') {
      const formatBindKey = (b: import('../ir/types-examples.ts').IrStepBind | undefined): string => {
        if (b === undefined) return 'plain';
        if (b.kind === 'plain' || b.kind === 'none') return b.kind;
        return `${b.kind}(${formatBindKey(b.inner)})`;
      };
      const outcome = formatBindKey(st.bind);
      const targetArea = st.actionArea ?? irArea.areaName;
      features.add(`step:${targetArea}::${st.actionName}:${outcome}`);
      if (targetArea === irArea.areaName) {
        executedActions.add(st.actionName);
      }
      for (const a of st.args) collectCalledLocalRules(a, irArea.areaName, features);
    }
  }

  for (const law of irArea.laws) {
    if (law.mode !== 'reachable' && law.mode !== 'any') continue;
    for (const q of law.quantifiers) {
      if (q.kind !== 'step') continue;
      if (q.actionName !== undefined && executedActions.has(q.actionName)) {
        features.add(`law:${law.name}`);
      } else if (q.targets !== undefined) {
        for (const tgt of q.targets) {
          if (tgt.area === irArea.areaName && executedActions.has(tgt.name)) features.add(`law:${law.name}`);
        }
      }
    }
  }
  return features;
}

function checkAreaWitnessRedundancy(
  area: AreaEnv,
  irArea: IrArea,
  program: ProgramEnv,
  config: CanonConfig,
  severity: 'warning' | 'error',
  diags: Diagnostic[],
): void {
  if (irArea.examples.length < 2) return;
  const passing: ExampleCoverageRecord[] = [];
  for (let i = 0; i < irArea.examples.length; i++) {
    const ex = irArea.examples[i]!;
    const tempDiags: Diagnostic[] = [];
    const traceHits = new Set<string>();
    const trace = verifySingleExample(ex, irArea, area, program, tempDiags, undefined, { onTraceHit: tag => traceHits.add(tag) });
    if (!trace.ok || trace.skippedW411) continue;
    const stepCount = ex.stmts.filter(s => s.kind === 'step').length;
    const expectCount = ex.stmts.filter(s => s.kind === 'expect').length;
    const lineCount = Math.max(1, ex.span.end.line - ex.span.start.line + 1);
    const features = collectExampleFeatures(ex, irArea, trace);
    for (const tag of traceHits) features.add(tag);
    passing.push({ ex, declOrder: i, stepCount, expectCount, lineCount, features });
  }
  if (passing.length < 2) return;

  passing.sort((a, b) => a.stepCount - b.stepCount || a.lineCount - b.lineCount || a.declOrder - b.declOrder);
  const coveredUnion = new Set<string>();
  const featureOwners = new Map<string, string>();
  const seenExact = new Map<string, string>();

  for (const rec of passing) {
    if (rec.features.size === 0) continue;
    const exactKey = [...rec.features].sort().join('\0');
    const prevExact = seenExact.get(exactKey);
    const allCovered = [...rec.features].every(f => coveredUnion.has(f));
    const eligible = prevExact !== undefined || rec.stepCount >= 2 || rec.expectCount >= 4;
    if (allCovered && eligible) {
      const verdict = classifyExampleHygiene(false, false, false, rec.stepCount === 0, false, true, true);
      if (verdict === 'example_zero_marginal_witness_w533') {
        if (!isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, area.areaName, rec.ex.name, 'W533')) {
          const covering =
            prevExact !== undefined ? [prevExact] : [...new Set([...rec.features].map(f => featureOwners.get(f)!).filter(Boolean))].sort();
          const d = makeDiagnostic(
            'W533',
            fileForSpan(area, rec.ex.span),
            rec.ex.span,
            `Example "${rec.ex.name}" adds zero marginal coverage beyond smaller example(s): ${covering.join(', ')}.`,
            { severity, area: area.areaName, hint: 'Remove this redundant example or add assertions covering an unexercised path.' },
          );
          attachSpecHygieneRatchetKey(d, `W533|${area.areaName}::${rec.ex.name}`);
          diags.push(d);
        }
      }
      continue;
    }
    if (!seenExact.has(exactKey)) seenExact.set(exactKey, rec.ex.name);
    for (const f of rec.features) {
      if (!coveredUnion.has(f)) {
        coveredUnion.add(f);
        featureOwners.set(f, rec.ex.name);
      }
    }
  }
}

function exampleHasStatefulSetup(ex: IrExample): boolean {
  return ex.givens.some(g => g.kind === 'state' || g.kind === 'create' || (g.kind === 'typed' && unwrapType(g.type).kind === 'entity'));
}

function countDistinctLocalExpectCallees(ex: IrExample, irArea: IrArea): number {
  const callees = new Set<string>();
  const walk = (expr: IrExpr): void => {
    switch (expr.kind) {
      case 'call':
        if ((expr.target.area === undefined || expr.target.area === irArea.areaName) && irArea.rulesByName.has(expr.target.name)) {
          callees.add(expr.target.name);
        }
        for (const a of expr.args) walk(a);
        return;
      case 'builtin':
        for (const a of expr.args) walk(a);
        return;
      case 'binary':
        walk(expr.left);
        walk(expr.right);
        return;
      case 'unary':
        walk(expr.operand);
        return;
      case 'paren':
        walk(expr.inner);
        return;
      case 'if':
        walk(expr.cond);
        walk(expr.thenExpr);
        walk(expr.elseExpr);
        return;
      case 'field':
      case 'tuple_proj':
        walk(expr.target);
        return;
      case 'record_lit':
        for (const f of expr.fields) walk(f.value);
        return;
      case 'list_lit':
      case 'set_lit':
      case 'tuple_lit':
        for (const el of expr.elements) walk(el);
        return;
      case 'match':
        walk(expr.scrutinee);
        for (const arm of expr.arms) walk(arm.expr);
        return;
      case 'let':
        walk(expr.value);
        walk(expr.body);
        return;
      default:
        return;
    }
  };
  for (const s of ex.stmts) {
    if (s.kind === 'expect') walk(s.expr);
    else if (s.kind === 'let') walk(s.value);
  }
  return callees.size;
}

/** Pillar 5 (`W532`/`W533`): detects bloated examples and zero-marginal-coverage redundant witnesses. */
export function checkExamplesWitnessHygiene(program: ProgramEnv, config: CanonConfig): readonly Diagnostic[] {
  const bloatMode = effectiveSpecHygieneMode(config.hygiene, 'chk_example_bloat', 'W532');
  const witnessMode = effectiveSpecHygieneMode(config.hygiene, 'chk_witness_redundancy', 'W533');
  if (bloatMode === 'hygiene_off' && witnessMode === 'hygiene_off') return [];

  const maxLines = config.hygiene.max_example_lines ?? 80;
  const maxSteps = config.hygiene.max_example_steps ?? 15;
  const diags: Diagnostic[] = [];

  for (const { area, irArea } of collectLocalHygieneAreas(program)) {
    const areaIsTrulyStateful =
      irArea.stateFields.length > 0 || irArea.actions.length > 0 || area.spec.decls.some(d => d.kind === 'EntityDecl');
    const proseEmbedded = collectProseEmbeddedExamples(area.areaName, program);
    const { lawBacked, usesBindsOrExtern } = analyzeCallableClosure(
      area,
      irArea,
      program,
      a => getOrLowerArea(a, program),
    );

    if (bloatMode !== 'hygiene_off') {
      const severity: 'warning' | 'error' = bloatMode === 'hygiene_error' ? 'error' : 'warning';
      const progressive = shouldUseProgressiveBands(config.hygiene);
      const overLines: { diag: Diagnostic; score: number }[] = [];
      const overSteps: { diag: Diagnostic; score: number }[] = [];
      for (const ex of irArea.examples) {
        const givenLines = new Set<number>();
        for (const g of ex.givens) {
          for (let ln = g.span.start.line; ln <= g.span.end.line; ln++) givenLines.add(ln);
        }
        const lineCount = Math.max(1, ex.span.end.line - ex.span.start.line + 1 - givenLines.size);
        const stepCount = ex.stmts.filter(s => s.kind === 'step').length;
        const expectCount = ex.stmts.filter(s => s.kind === 'expect').length;
        const distinctCallees = stepCount === 0 && expectCount > PURE_DUMP_EXPECT_CAP ? countDistinctLocalExpectCallees(ex, irArea) : 0;
        const isPureDump =
          (exampleHasStatefulSetup(ex) && expectCount > PURE_DUMP_EXPECT_CAP) ||
          (areaIsTrulyStateful && (expectCount > 25 || (expectCount > PURE_DUMP_EXPECT_CAP && distinctCallees >= 6)));
        const verdict = classifyExampleHygiene(
          lineCount > maxLines,
          stepCount > maxSteps,
          areaIsTrulyStateful,
          stepCount === 0,
          isPureDump,
          false,
          false,
        );
        if (verdict === 'example_hygiene_ok' || verdict === 'example_zero_marginal_witness_w533') continue;
        if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, area.areaName, ex.name, 'W532')) continue;
        const message =
          verdict === 'example_over_lines_w532'
            ? `Example "${ex.name}" spans ${lineCount} lines (max ${maxLines}).`
            : verdict === 'example_over_steps_w532'
              ? `Example "${ex.name}" has ${stepCount} step statements (max ${maxSteps}).`
              : `Example "${ex.name}" in stateful area "${area.areaName}" has 0 steps and ${expectCount} expect statements (pure dump).`;
        const d = makeDiagnostic('W532', fileForSpan(area, ex.span), ex.span, message, {
          severity,
          area: area.areaName,
          hint: 'Split oversized examples into focused scenarios or move pure checks into laws.',
        });
        attachSpecHygieneRatchetKey(d, `W532|${area.areaName}::${ex.name}`);
        if (verdict === 'example_over_lines_w532') overLines.push({ diag: d, score: lineCount });
        else if (verdict === 'example_over_steps_w532') overSteps.push({ diag: d, score: stepCount });
        else diags.push(d);
      }
      for (const item of selectProgressiveBand(overLines, x => x.score, [300, 200, 120, 80], maxLines, progressive).items) {
        diags.push(item.diag);
      }
      for (const item of selectProgressiveBand(overSteps, x => x.score, [40, 25, 15], maxSteps, progressive).items) {
        diags.push(item.diag);
      }
      checkAreaExtendedExampleBloat(area, irArea, program, config, severity, proseEmbedded, lawBacked, diags);
    }

    if (witnessMode !== 'hygiene_off') {
      const severity: 'warning' | 'error' = witnessMode === 'hygiene_error' ? 'error' : 'warning';
      checkAreaGridRecitation(area, irArea, program, config, severity, proseEmbedded, usesBindsOrExtern, diags);
      checkAreaWitnessRedundancy(area, irArea, program, config, severity, diags);
    }
  }
  return diags;
}
