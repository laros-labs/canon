/**
 * Extended pure Core pillar 5 example hygiene checks (`W532` & `W533`):
 * - Check 4: `W533` `grid_recitation`
 * - Check 5A: `W532` `mixed_stateful_pure_dump`
 * - Check 5B: `W532` `unbacked_pure_sweep_or_grab_bag`
 * - Check 6A: `W532` `redundant_given_defaults`
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { ExampleDecl, Expr, GridDecl, RuleDecl } from '../ast.ts';
import type { CanonConfig } from '../config.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { isSpecHygieneAllowlisted } from '../hygiene-canon.ts';
import { attachSpecHygieneRatchetKey } from '../hygiene-ratchet.ts';
import { canonicalExprKey } from '../ir/egraph-canon.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrStepBind } from '../ir/types-examples.ts';
import type { IrArea, IrExample, IrExpr, IrRule } from '../ir/types.ts';
import { visitIrExpr as walkIrExpr } from '../ir/visit.ts';
import { finiteCardinality } from '../types-cardinality.ts';
import { unwrapType, type SemType } from '../types.ts';

const PROSE_EMBED_RE = /@\["([^"]+)"\]/g;
const ORDER_OPS = new Set(['<', '<=', '>', '>=']);

function collectBindNames(bind: IrStepBind | undefined, out: Set<string>): void {
  if (bind === undefined) return;
  if (bind.kind === 'plain') out.add(bind.name);
  else if (bind.kind !== 'none') collectBindNames(bind.inner, out);
}

function collectProseEmbeddedExamples(areaName: string, program: ProgramEnv): Set<string> {
  const out = new Set<string>();
  for (const a of program.areas.values()) {
    for (const d of a.spec.decls) {
      if (d.kind !== 'ProseDecl') continue;
      if (a.areaName !== areaName && d.isPub !== true) continue;
      PROSE_EMBED_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = PROSE_EMBED_RE.exec(d.markdown)) !== null) {
        const ref = m[1]!;
        if (a.areaName === areaName) out.add(ref);
        const sep = ref.indexOf('::');
        if (sep > 0 && ref.slice(0, sep) === areaName) out.add(ref.slice(sep + 2));
      }
    }
  }
  return out;
}

function isRuleExternalOrBinds(targetArea: string, targetName: string, program: ProgramEnv): boolean {
  const owner = program.areas.get(targetArea);
  if (owner === undefined) return false;
  if (owner.callables.get(targetName)?.kind === 'binds_fn') return true;
  return owner.spec.decls.some(d => d.kind === 'ExternFnDecl' && d.name.name === targetName);
}

function forEachIrRuleExpr(irRule: IrRule, visit: (e: IrExpr) => void): void {
  const b = irRule.body;
  if (b.kind === 'expr') {
    visit(b.expr);
    return;
  }
  for (const sk of b.skips) visit(sk.condition);
  for (const br of b.branches) {
    if (br.condition !== undefined) visit(br.condition);
    if (br.outcome.kind === 'expr') visit(br.outcome.expr);
  }
  if (b.otherwise?.kind === 'expr') visit(b.otherwise.expr);
}

function analyzeCallableClosure(
  startArea: AreaEnv,
  startIrArea: IrArea,
  program: ProgramEnv,
  getIrArea: (a: AreaEnv) => IrArea,
): {
  readonly lawBacked: Set<string>;
  readonly usesBindsOrExtern: Map<string, boolean>;
} {
  const usesBindsMemo = new Map<string, boolean>();
  const visiting = new Set<string>();
  const checkRuleExternal = (areaName: string, ruleName: string): boolean => {
    const key = `${areaName}::${ruleName}`;
    const cached = usesBindsMemo.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) return false;
    visiting.add(key);
    const owner = program.areas.get(areaName);
    let found = isRuleExternalOrBinds(areaName, ruleName, program);
    if (!found && owner !== undefined) {
      const ownerIr = owner.areaName === startArea.areaName ? startIrArea : getIrArea(owner);
      const irRule = ownerIr.rulesByName.get(ruleName);
      if (irRule !== undefined) {
        const checkExpr = (e: IrExpr): void => {
          walkIrExpr(e, node => {
            if (found) return false;
            if (node.kind === 'call') {
              const tArea = node.target.area ?? areaName;
              if (node.target.kind === 'binds_fn' || isRuleExternalOrBinds(tArea, node.target.name, program)) {
                found = true;
                return false;
              }
              if ((node.target.kind === 'rule' || node.target.kind === 'grid') && checkRuleExternal(tArea, node.target.name)) {
                found = true;
                return false;
              }
            }
          });
        };
        forEachIrRuleExpr(irRule, checkExpr);
      }
    }
    visiting.delete(key);
    usesBindsMemo.set(key, found);
    return found;
  };

  const lawBacked = new Set<string>();
  const queue: { areaName: string; ruleName: string }[] = [];
  const enqueue = (areaName: string, ruleName: string): void => {
    const k = `${areaName}::${ruleName}`;
    if (lawBacked.has(k)) return;
    lawBacked.add(k);
    queue.push({ areaName, ruleName });
  };
  const scanForRules = (e: IrExpr, defaultArea: string): void => {
    walkIrExpr(e, node => {
      if (node.kind === 'call' && (node.target.kind === 'rule' || node.target.kind === 'grid')) {
        enqueue(node.target.area ?? defaultArea, node.target.name);
      }
    });
  };
  for (const law of startIrArea.laws) {
    if (law.where !== undefined) scanForRules(law.where, startArea.areaName);
    scanForRules(law.body, startArea.areaName);
  }
  for (const inv of startIrArea.invariants) scanForRules(inv.expr, startArea.areaName);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const owner = program.areas.get(cur.areaName);
    if (owner === undefined) continue;
    const ownerIr = owner.areaName === startArea.areaName ? startIrArea : getIrArea(owner);
    const irRule = ownerIr.rulesByName.get(cur.ruleName);
    if (irRule === undefined) continue;
    forEachIrRuleExpr(irRule, e => scanForRules(e, cur.areaName));
  }
  for (const ruleName of startIrArea.rulesByName.keys()) {
    if (checkRuleExternal(startArea.areaName, ruleName)) lawBacked.add(`${startArea.areaName}::${ruleName}`);
  }
  return { lawBacked, usesBindsOrExtern: usesBindsMemo };
}

const STATE_READER_BUILTINS = new Set<string>([
  'instances',
  'live',
  'scan_all',
  'at',
  'next',
  'once',
  'historically',
  'unchanged',
]);

function exprHasStateOrTaint(expr: IrExpr, tainted: ReadonlySet<string>, irArea: IrArea): boolean {
  let hit = false;
  walkIrExpr(expr, node => {
    if (hit) return false;
    if (node.kind === 'state_field' || node.kind === 'unchanged_all') { hit = true; return false; }
    if (node.kind === 'local' && tainted.has(node.name)) { hit = true; return false; }
    if (node.kind === 'builtin' && STATE_READER_BUILTINS.has(node.name)) { hit = true; return false; }
    if (node.kind === 'call') {
      if (node.target.kind === 'builtin' && STATE_READER_BUILTINS.has(node.target.name)) { hit = true; return false; }
      if (node.target.kind === 'query' || node.target.isStateReader) { hit = true; return false; }
      if ((node.target.kind === 'rule' || node.target.kind === 'grid') && (node.target.area ?? irArea.areaName) === irArea.areaName) {
        if (irArea.rulesByName.get(node.target.name)?.purity === 'state_reader') { hit = true; return false; }
      }
    }
  });
  return hit;
}

function isNonFiniteRule(irRule: IrRule): boolean {
  return irRule.params.some(p => finiteCardinality(p.type, new Set()) === null);
}

function gridDomainSize(irGrid: IrRule): number {
  let prod = 1;
  for (const p of irGrid.params) {
    const c = finiteCardinality(p.type, new Set());
    if (c === null) return Number.POSITIVE_INFINITY;
    prod *= c;
  }
  return prod;
}

function containsNumericLiteral(expr: IrExpr): boolean {
  let found = false;
  walkIrExpr(expr, node => {
    if (found) return false;
    if (node.kind === 'int' || node.kind === 'decimal') { found = true; return false; }
  });
  return found;
}

function isCompositeLit(expr: IrExpr): boolean {
  return expr.kind === 'record_lit' || expr.kind === 'list_lit' || expr.kind === 'set_lit' || expr.kind === 'tuple_lit' || expr.kind === 'map_of';
}

function numericLiteralKeyIfNonTrivial(expr: IrExpr): string | null {
  if (expr.kind === 'int') {
    if (expr.value === -1n || expr.value === 0n || expr.value === 1n) return null;
    return `i:${expr.value.toString()}`;
  }
  if (expr.kind === 'decimal') {
    const n = Number(expr.raw);
    if (n === -1 || n === 0 || n === 1) return null;
    return `d:${n}`;
  }
  if (expr.kind === 'unary' && expr.op === '-') {
    if (expr.operand.kind === 'int') {
      const v = -expr.operand.value;
      return v === -1n || v === 0n || v === 1n ? null : `i:${v.toString()}`;
    }
    if (expr.operand.kind === 'decimal') {
      const n = -Number(expr.operand.raw);
      return n === -1 || n === 0 || n === 1 ? null : `d:${n}`;
    }
  }
  return null;
}

function emitHygieneDiag(
  diags: Diagnostic[],
  code: 'W532' | 'W533',
  area: AreaEnv,
  span: IrExample['span'],
  exName: string,
  subKind: string,
  message: string,
  hint: string,
  config: CanonConfig,
  severity: 'warning' | 'error',
): void {
  if (isSpecHygieneAllowlisted(config.hygiene.spec_hygiene_allowlist, area.areaName, exName, code)) return;
  const d = makeDiagnostic(code, fileForSpan(area, span), span, message, { severity, area: area.areaName, hint });
  attachSpecHygieneRatchetKey(d, `${code}|${area.areaName}::${exName}|${subKind}`);
  diags.push(d);
}

/** Check 4: flags single-example ground grid recitations (`W533`). */
export function checkAreaGridRecitation(
  area: AreaEnv,
  irArea: IrArea,
  program: ProgramEnv,
  config: CanonConfig,
  severity: 'warning' | 'error',
  proseEmbedded: ReadonlySet<string>,
  usesBindsOrExtern: ReadonlyMap<string, boolean>,
  diags: Diagnostic[],
): void {
  const gridDecls = new Map<string, GridDecl>();
  for (const d of area.spec.decls) {
    if (d.kind === 'GridDecl') gridDecls.set(d.name.name, d);
  }
  if (gridDecls.size === 0) return;

  for (const ex of irArea.examples) {
    if (proseEmbedded.has(ex.name)) continue;
    if (ex.givens.length > 0) continue;
    let stepCount = 0;
    let letCount = 0;
    const expects: IrExpr[] = [];
    for (const s of ex.stmts) {
      if (s.kind === 'step') stepCount += 1;
      else if (s.kind === 'let') letCount += 1;
      else expects.push(s.expr);
    }
    if (stepCount !== 0 || letCount !== 0 || expects.length < 6) continue;

    let allGroundGrid = true;
    const argsByGrid = new Map<string, Set<string>>();
    for (const exp of expects) {
      let sawLocalGrid = false;
      walkIrExpr(exp, node => {
        if (!allGroundGrid) return false;
        if (node.kind === 'local' || node.kind === 'state_field' || node.kind === 'quantified') {
          allGroundGrid = false;
          return false;
        }
        if (node.kind === 'call') {
          const tArea = node.target.area ?? area.areaName;
          if (node.target.kind === 'binds_fn' || node.target.kind === 'query' || isRuleExternalOrBinds(tArea, node.target.name, program)) {
            allGroundGrid = false;
            return false;
          }
          if (node.target.kind === 'grid' && tArea === area.areaName && gridDecls.has(node.target.name)) {
            sawLocalGrid = true;
            let set = argsByGrid.get(node.target.name);
            if (set === undefined) { set = new Set(); argsByGrid.set(node.target.name, set); }
            set.add(node.args.map(a => canonicalExprKey(a)).join('\0'));
          } else if (node.target.kind === 'rule' || node.target.kind === 'grid') {
            allGroundGrid = false;
            return false;
          }
        }
      });
      if (!sawLocalGrid) allGroundGrid = false;
      if (!allGroundGrid) break;
    }
    if (!allGroundGrid || argsByGrid.size === 0) continue;

    let allGridsRecited = true;
    for (const [gName, argKeys] of argsByGrid) {
      const gDecl = gridDecls.get(gName)!;
      const irGrid = irArea.rulesByName.get(gName);
      if (gDecl.rows.length < 3 || irGrid === undefined) { allGridsRecited = false; break; }
      if (usesBindsOrExtern.get(`${area.areaName}::${gName}`) === true) { allGridsRecited = false; break; }
      const threshold = Math.min(gridDomainSize(irGrid), Math.ceil(0.8 * gDecl.rows.length));
      if (argKeys.size < threshold) { allGridsRecited = false; break; }
    }
    if (!allGridsRecited) continue;
    emitHygieneDiag(
      diags,
      'W533',
      area,
      ex.span,
      ex.name,
      'grid_recitation',
      `Example "${ex.name}" recites decision grid row(s) (${[...argsByGrid.keys()].sort().join(', ')}) with ${expects.length} ground expect assertions.`,
      'Decision grids are already checked exhaustively; remove the recitation or embed it in prose with @["..."].',
      config,
      severity,
    );
  }
}

/** Checks 5A, 5B, and 6A (`W532`) for a single area. */
export function checkAreaExtendedExampleBloat(
  area: AreaEnv,
  irArea: IrArea,
  program: ProgramEnv,
  config: CanonConfig,
  severity: 'warning' | 'error',
  proseEmbedded: ReadonlySet<string>,
  lawBacked: ReadonlySet<string>,
  diags: Diagnostic[],
): void {
  const ruleDecls = new Map<string, RuleDecl>();
  const gridNames = new Set<string>();
  const astExamples = new Map<string, ExampleDecl>();
  for (const d of area.spec.decls) {
    if (d.kind === 'RuleDecl') ruleDecls.set(d.name.name, d);
    else if (d.kind === 'GridDecl') gridNames.add(d.name.name);
    else if (d.kind === 'ExampleDecl') astExamples.set(d.name.value, d);
  }

  for (const ex of irArea.examples) {
    const stepCount = ex.stmts.filter(s => s.kind === 'step').length;
    const letCount = ex.stmts.filter(s => s.kind === 'let').length;
    const expectStmts = ex.stmts.filter(s => s.kind === 'expect');
    const isStateful =
      stepCount >= 1 ||
      ex.givens.some(g => g.kind === 'state' || g.kind === 'create' || (g.kind === 'typed' && unwrapType(g.type).kind === 'entity'));

    // Check 5A: mixed stateful example with >= 6 disconnected pure expects.
    if (isStateful) {
      const tainted = new Set<string>();
      for (const g of ex.givens) {
        if (g.kind === 'create' || (g.kind === 'typed' && unwrapType(g.type).kind === 'entity')) tainted.add(g.name);
        else if (g.kind === 'assigned' && (unwrapType(g.type).kind === 'entity' || exprHasStateOrTaint(g.value, tainted, irArea))) tainted.add(g.name);
      }
      let disconnected = 0;
      for (const s of ex.stmts) {
        if (s.kind === 'step') collectBindNames(s.bind, tainted);
        else if (s.kind === 'let') {
          if (exprHasStateOrTaint(s.value, tainted, irArea)) { tainted.add(s.name); collectBindNames(s.bind, tainted); }
        } else if (!exprHasStateOrTaint(s.expr, tainted, irArea)) {
          disconnected += 1;
        }
      }
      if (disconnected >= 6) {
        emitHygieneDiag(
          diags,
          'W532',
          area,
          ex.span,
          ex.name,
          'mixed_stateful_pure_dump',
          `Stateful example "${ex.name}" contains ${disconnected} disconnected pure expect assertion(s).`,
          'Move pure assertions into a law or a separate focused pure scenario.',
          config,
          severity,
        );
      }
    }

    // Check 5B: unbacked pure sweep or grab bag (skip prose-embedded).
    if (!proseEmbedded.has(ex.name)) {
      const callCounts = new Map<string, number>();
      const compositeCountByRule = new Map<string, number>();
      const orderNumsByRule = new Map<string, Set<string>>();
      const distinctLocalPure = new Set<string>();
      for (const s of expectStmts) {
        const rulesInExpect = new Set<string>();
        let hasCompositeWithNum = false;
        const orderNums = new Set<string>();
        walkIrExpr(s.expr, node => {
          if (isCompositeLit(node) && containsNumericLiteral(node)) hasCompositeWithNum = true;
          if (node.kind === 'binary' && ORDER_OPS.has(node.op)) {
            walkIrExpr(node, sub => {
              const k = numericLiteralKeyIfNonTrivial(sub);
              if (k !== null) orderNums.add(k);
            });
          }
          if (node.kind === 'call' && (node.target.kind === 'rule' || node.target.kind === 'grid')) {
            const tArea = node.target.area ?? area.areaName;
            if (tArea === area.areaName && (ruleDecls.has(node.target.name) || gridNames.has(node.target.name))) {
              const irR = irArea.rulesByName.get(node.target.name);
              if (irR !== undefined && irR.purity !== 'state_reader') {
                distinctLocalPure.add(node.target.name);
                rulesInExpect.add(node.target.name);
                callCounts.set(node.target.name, (callCounts.get(node.target.name) ?? 0) + 1);
              }
            }
          }
        });
        for (const rn of rulesInExpect) {
          if (hasCompositeWithNum) compositeCountByRule.set(rn, (compositeCountByRule.get(rn) ?? 0) + 1);
          if (orderNums.size > 0) {
            let set = orderNumsByRule.get(rn);
            if (set === undefined) { set = new Set(); orderNumsByRule.set(rn, set); }
            for (const k of orderNums) set.add(k);
          }
        }
      }

      let sweepTarget: string | undefined;
      for (const [rn, cnt] of callCounts) {
        if (cnt < 3 || !ruleDecls.has(rn) || lawBacked.has(`${area.areaName}::${rn}`)) continue;
        const irR = irArea.rulesByName.get(rn);
        if (irR === undefined || irR.params.length < 2 || !isNonFiniteRule(irR)) continue;
        const compHits = compositeCountByRule.get(rn) ?? 0;
        const ordHits = orderNumsByRule.get(rn)?.size ?? 0;
        if (compHits >= 3 || ordHits >= 4) { sweepTarget = rn; break; }
      }

      const unbackedCallees = [...distinctLocalPure].filter(n => !lawBacked.has(`${area.areaName}::${n}`));
      const hasUnbackedNonFiniteRule = unbackedCallees.some(n => {
        if (!ruleDecls.has(n)) return false;
        const irR = irArea.rulesByName.get(n);
        return irR !== undefined && isNonFiniteRule(irR);
      });
      const isGrabBag =
        stepCount === 0 &&
        letCount === 0 &&
        expectStmts.length >= 8 &&
        distinctLocalPure.size >= 4 &&
        (unbackedCallees.length >= 2 || hasUnbackedNonFiniteRule);

      if (sweepTarget !== undefined || isGrabBag) {
        const msg =
          sweepTarget !== undefined
            ? `Example "${ex.name}" sweeps unbacked pure rule "${sweepTarget}" instead of declaring a property law.`
            : `Example "${ex.name}" bundles ${expectStmts.length} expects across ${distinctLocalPure.size} local pure callables without backing laws.`;
        emitHygieneDiag(
          diags,
          'W532',
          area,
          ex.span,
          ex.name,
          'unbacked_pure_sweep_or_grab_bag',
          msg,
          'Replace hand-enumerated pure assertions with quantified laws or embed illustrative examples in prose.',
          config,
          severity,
        );
      }
    }

    // Check 6A: redundant defaults on `given x = create Entity { ... }`.
    const astEx = astExamples.get(ex.name);
    if (astEx === undefined) continue;
    for (const g of astEx.givens) {
      if (g.kind !== 'assigned' || g.value.kind !== 'CreateExpr') continue;
      const refName = g.value.entityRef.name.name;
      const resolved = resolveSemEntity(area, refName, g.value.entityRef.area?.name, program);
      if (resolved === undefined) continue;
      let matchCount = 0;
      for (const fi of g.value.fields) {
        const semField = resolved.fields.get(fi.name.name);
        if (semField?.defaultValue === undefined) continue;
        try {
          const ctx = { area, program, vars: new Map<string, SemType>() };
          const defCtx = { area: resolved.owner, program, vars: new Map<string, SemType>() };
          const loweredInit = lowerExpr(fi.value, ctx, semField.type);
          const loweredDef = lowerExpr(semField.defaultValue, defCtx, semField.type);
          if (canonicalExprKey(loweredInit) === canonicalExprKey(loweredDef)) matchCount += 1;
        } catch {
          // Ignore field initializers referencing prior locals or unsupported context.
        }
      }
      if (matchCount >= 3) {
        emitHygieneDiag(
          diags,
          'W532',
          area,
          g.span,
          ex.name,
          'redundant_given_defaults',
          `Given "${g.name.name}" in example "${ex.name}" repeats ${matchCount} default field value(s) of entity "${refName}".`,
          'Omit fields that already match their declared entity default values.',
          config,
          severity,
        );
      }
    }
  }
}

function resolveSemEntity(
  area: AreaEnv,
  entityName: string,
  qualifier: string | undefined,
  program: ProgramEnv,
): { readonly owner: AreaEnv; readonly fields: ReadonlyMap<string, { readonly type: SemType; readonly defaultValue?: Expr }> } | undefined {
  let owner: AreaEnv | undefined;
  let targetName = entityName;
  if (qualifier !== undefined) {
    owner = program.areas.get(qualifier);
  } else if (area.types.has(entityName)) {
    owner = area;
  } else {
    const imp = area.importedTypes.get(entityName);
    if (imp !== undefined) {
      owner = program.areas.get(imp.area);
      targetName = imp.name;
    }
  }
  const td = owner?.types.get(targetName);
  if (owner === undefined || td === undefined) return undefined;
  const u = unwrapType(td.semType);
  return u.kind === 'entity' ? { owner, fields: u.fields } : undefined;
}

export { analyzeCallableClosure, collectProseEmbeddedExamples };
