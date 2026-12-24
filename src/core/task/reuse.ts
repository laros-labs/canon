import { buildTokenShingles, multisetJaccard } from '../clone-groups.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../diagnostics.ts';
import type { CanonDiffReport } from '../diff.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { TargetReuseResult } from '../target.ts';
import { forEachSemType, someSemType } from '../type-walk.ts';
import { typeEquals, unwrapType, type SemType } from '../types.ts';
import { collectTaskReferencedAreas } from './resolve.ts';
import {
  alphaNormalizeIrActionOrQuery,
  alphaNormalizeIrRule,
  areFiniteRulesTruthTableEquivalent,
  collectCalledTargetsFromIr,
} from './reuse-ir.ts';
import type { TaskContractFile } from './types.ts';

/** Collects named domain `SemType` keys (`area::name`) and simple names from `t`. */
export function collectDomainTypeKeys(t: SemType, keys: Set<string>, names: Set<string>): void {
  forEachSemType(t, n => {
    switch (n.kind) {
      case 'enum':
      case 'subset':
      case 'lattice':
      case 'opaque':
      case 'atom':
      case 'entity':
      case 'refined_alias':
      case 'union':
        keys.add(`${n.area}::${n.name}`);
        names.add(n.name);
        break;
      case 'record':
        if (n.name !== undefined) {
          keys.add(`${n.area ?? ''}::${n.name}`);
          names.add(n.name);
        }
        break;
      default:
        break;
    }
  });
}

/** Returns `true` when `t` transitively mentions any `area::name` in `keys`. */
export function typeMentionsAnyDomainKey(t: SemType, keys: ReadonlySet<string>): boolean {
  return someSemType(t, n => {
    if (
      n.kind === 'enum' ||
      n.kind === 'subset' ||
      n.kind === 'lattice' ||
      n.kind === 'opaque' ||
      n.kind === 'atom' ||
      n.kind === 'entity' ||
      n.kind === 'refined_alias' ||
      n.kind === 'union'
    ) {
      return keys.has(`${n.area}::${n.name}`);
    }
    if (n.kind === 'record' && n.name !== undefined) {
      return keys.has(`${n.area ?? ''}::${n.name}`);
    }
    return false;
  });
}

/** Returns `true` when `depArea` can legally be imported (and optionally read) by any target area. */
export function isAreaImportLegalForAny(depArea: string, targetAreas: readonly AreaEnv[], isStateReader: boolean): boolean {
  return targetAreas.some(ta => {
    if (ta.areaName === depArea) return true;
    const importOk = ta.importsOnly === null || ta.importsOnly.has(depArea);
    if (!importOk) return false;
    return !isStateReader || ta.readsAreas.has(depArea);
  });
}

/** Collects domain `SemType` names referenced in the task's target areas and `allow_spec` symbols. */
export function collectTaskDomainTypes(
  contract: TaskContractFile,
  program: ProgramEnv,
): { readonly keys: Set<string>; readonly names: Set<string>; readonly targetAreas: readonly AreaEnv[] } {
  const areaNames = new Set(collectTaskReferencedAreas(contract));
  const targetAreas = [...areaNames].map(n => program.areas.get(n)).filter((a): a is AreaEnv => a !== undefined);
  const keys = new Set<string>();
  const names = new Set<string>();

  for (const item of contract.scope.allowSpec) {
    const area = program.areas.get(item.area);
    if (area === undefined || item.kind !== 'symbol') continue;
    const c = area.callables.get(item.symbol);
    if (c !== undefined) {
      for (const p of c.params) collectDomainTypeKeys(p.type, keys, names);
      if ('returnType' in c) collectDomainTypeKeys(c.returnType, keys, names);
      if ('errorType' in c && c.errorType.kind !== 'never') collectDomainTypeKeys(c.errorType, keys, names);
    }
    const te = area.types.get(item.symbol);
    if (te !== undefined) collectDomainTypeKeys(te.semType, keys, names);
  }
  for (const ta of targetAreas) {
    for (const te of ta.types.values()) collectDomainTypeKeys(te.semType, keys, names);
    for (const sf of ta.stateFields.values()) collectDomainTypeKeys(sf.type, keys, names);
  }
  return { keys, names, targetAreas };
}

function collectRuleCalls(areaName: string, rule: ReturnType<typeof getOrLowerArea>['rules'][number], out: Set<string>): void {
  if (rule.body.kind === 'expr') {
    collectCalledTargetsFromIr(areaName, out, { exprs: [rule.body.expr] });
    return;
  }
  collectCalledTargetsFromIr(areaName, out, {
    exprs: [
      ...rule.body.skips.map(s => s.condition),
      ...rule.body.branches.flatMap(b => (b.condition !== undefined ? [b.condition] : [])),
    ],
    outcomes: [...rule.body.branches.map(b => b.outcome), ...(rule.body.otherwise !== undefined ? [rule.body.otherwise] : [])],
  });
}

/** Collects all `area::symbol` targets genuinely called in modified/added Canon IR declarations. */
export function collectProgramReuseCallsInChangedDecls(diff: CanonDiffReport, headProgram: ProgramEnv): ReadonlySet<string> {
  const called = new Set<string>();
  const changedByArea = new Map<string, Set<string>>();
  for (const s of diff.changed_symbols) {
    if (s.change !== 'added' && s.change !== 'modified') continue;
    if (s.kind === 'example' || s.kind === 'area_header') continue;
    const set = changedByArea.get(s.area) ?? new Set<string>();
    set.add(s.name);
    changedByArea.set(s.area, set);
  }

  for (const [areaName, names] of changedByArea) {
    const area = headProgram.areas.get(areaName);
    if (area === undefined) continue;
    const ir = getOrLowerArea(area, headProgram);
    for (const r of ir.rules) {
      if (names.has(r.name)) collectRuleCalls(areaName, r, called);
    }
    for (const q of ir.queries) {
      if (!names.has(q.name)) continue;
      collectCalledTargetsFromIr(areaName, called, {
        exprs: [...q.requires, ...(q.returnExpr !== undefined ? [q.returnExpr] : [])],
        preEffects: q.preEffects,
      });
    }
    for (const a of ir.actions) {
      if (!names.has(a.name)) continue;
      collectCalledTargetsFromIr(areaName, called, {
        exprs: [...a.requires, ...(a.returnExpr !== undefined ? [a.returnExpr] : [])],
        preEffects: a.preEffects,
        effects: a.effects,
      });
    }
    for (const inv of ir.invariants) {
      if (names.has(inv.name)) collectCalledTargetsFromIr(areaName, called, { exprs: [inv.expr] });
    }
    for (const law of ir.laws) {
      if (names.has(law.name)) {
        collectCalledTargetsFromIr(areaName, called, { exprs: [law.body, ...(law.where !== undefined ? [law.where] : [])] });
      }
    }
  }
  return called;
}

/** Verifies `expect_diff.must_reuse` via resolved Canon IR calls and optional TS call-graph hits (`E706`). */
export function verifyMustReuseCalls(
  contract: TaskContractFile,
  diff: CanonDiffReport,
  headProgram: ProgramEnv,
  tsReuse?: TargetReuseResult,
  taskFile = '.canon/task.canon',
): readonly Diagnostic[] {
  if (contract.expectDiff.mustReuse.length === 0) return [];
  const irCalls = collectProgramReuseCallsInChangedDecls(diff, headProgram);
  const tsCalls = new Set(tsReuse?.satisfiedMustReuseKeys ?? []);
  const diags: Diagnostic[] = [];

  for (const ref of contract.expectDiff.mustReuse) {
    const key = `${ref.area}::${ref.symbol}`;
    if (irCalls.has(key) || tsCalls.has(key)) continue;
    diags.push(
      makeDiagnostic(
        'E706',
        taskFile,
        ref.span,
        `Required reuse symbol "${key}" (expect_diff.must_reuse) is never called in modified declarations or changed code.`,
        { area: ref.area },
      ),
    );
  }
  return diags;
}

function areaTransitivelyDependsOn(fromArea: AreaEnv, targetName: string, program: ProgramEnv): boolean {
  const seen = new Set<string>([fromArea.areaName]);
  const queue: AreaEnv[] = [fromArea];
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i]!;
    const deps = [...cur.spec.uses.map(u => u.area.name), ...cur.readsAreas, ...cur.transitiveReadsAreas];
    for (const d of deps) {
      if (d === targetName) return true;
      if (seen.has(d)) continue;
      seen.add(d);
      const next = program.areas.get(d);
      if (next !== undefined) queue.push(next);
    }
  }
  return false;
}

/** Detects newly added `rule`/`check`/`grid`/`action`/`query` declarations reimplementing existing import-legal symbols (`E709`). */
export function checkIrReimplementation(diff: CanonDiffReport, baseProgram: ProgramEnv, headProgram: ProgramEnv): readonly Diagnostic[] {
  const addedRuleKeys = new Set(
    diff.changed_symbols
      .filter(s => s.change === 'added' && (s.kind === 'rule' || s.kind === 'check' || s.kind === 'grid'))
      .map(s => `${s.area}::${s.name}`),
  );
  const addedAqKeys = new Set(
    diff.changed_symbols.filter(s => s.change === 'added' && (s.kind === 'action' || s.kind === 'query')).map(s => `${s.area}::${s.name}`),
  );
  if (addedRuleKeys.size === 0 && addedAqKeys.size === 0) return [];

  const diags: Diagnostic[] = [];
  if (addedRuleKeys.size > 0) {
    const existingRules: {
      readonly key: string;
      readonly area: AreaEnv;
      readonly irArea: ReturnType<typeof getOrLowerArea>;
      readonly rule: ReturnType<typeof getOrLowerArea>['rules'][number];
      readonly alpha: ReturnType<typeof alphaNormalizeIrRule>;
      readonly shingles: ReadonlyMap<string, number>;
    }[] = [];

    for (const area of headProgram.areaOrder) {
      const baseArea = baseProgram.areas.get(area.areaName);
      if (baseArea === undefined) continue;
      const irArea = getOrLowerArea(area, headProgram);
      for (const rule of irArea.rules) {
        const key = `${area.areaName}::${rule.name}`;
        if (addedRuleKeys.has(key) || !baseArea.callables.has(rule.name)) continue;
        const alpha = alphaNormalizeIrRule(rule);
        existingRules.push({ key, area, irArea, rule, alpha, shingles: buildTokenShingles(alpha.tokens) });
      }
    }

    for (const symKey of addedRuleKeys) {
      const [areaName, ruleName] = symKey.split('::') as [string, string];
      const headArea = headProgram.areas.get(areaName);
      if (headArea === undefined) continue;
      const irArea = getOrLowerArea(headArea, headProgram);
      const newRule = irArea.rulesByName.get(ruleName);
      if (newRule === undefined) continue;
      const newAlpha = alphaNormalizeIrRule(newRule);
      const newShingles = buildTokenShingles(newAlpha.tokens);
      const newRuleCalls = new Set<string>();
      collectRuleCalls(areaName, newRule, newRuleCalls);

      for (const ex of existingRules) {
        if (headArea.importsOnly !== null && !headArea.importsOnly.has(ex.area.areaName) && ex.area.areaName !== areaName) {
          continue;
        }
        if (ex.area.areaName !== areaName && areaTransitivelyDependsOn(ex.area, areaName, headProgram)) continue;
        if (newRuleCalls.has(ex.key)) continue;
        if (newRule.params.length !== ex.rule.params.length) continue;
        if (!typeEquals(unwrapType(newRule.returnType), unwrapType(ex.rule.returnType))) continue;
        if (!newRule.params.every((p, i) => typeEquals(unwrapType(p.type), unwrapType(ex.rule.params[i]!.type)))) continue;

        const alphaMatch = newAlpha.nodes >= 4 && newAlpha.key === ex.alpha.key;
        const nearMatch =
          !alphaMatch && newAlpha.tokens.length >= 12 && ex.alpha.tokens.length >= 12 && multisetJaccard(newShingles, ex.shingles) >= 0.85;
        const finiteMatch =
          !alphaMatch &&
          !nearMatch &&
          areFiniteRulesTruthTableEquivalent(newRule, headArea, irArea, ex.rule, ex.area, ex.irArea, headProgram);

        if (alphaMatch || nearMatch || finiteMatch) {
          const reason = alphaMatch ? 'equivalent IR' : nearMatch ? 'near-duplicate IR' : 'identical finite truth table';
          diags.push(
            makeDiagnostic(
              'E709',
              fileForSpan(headArea, newRule.span),
              newRule.span,
              `${newRule.sourceKind} "${symKey}" reimplements existing "${ex.key}" (${reason}).`,
              { area: areaName, hint: `Reuse existing symbol via "use ${ex.key}" instead of reimplementing.` },
            ),
          );
          break;
        }
      }
    }
  }

  if (addedAqKeys.size > 0) {
    const existingAq: {
      readonly key: string;
      readonly kind: 'action' | 'query';
      readonly area: AreaEnv;
      readonly decl: ReturnType<typeof getOrLowerArea>['actions'][number] | ReturnType<typeof getOrLowerArea>['queries'][number];
      readonly alpha: ReturnType<typeof alphaNormalizeIrActionOrQuery>;
      readonly shingles: ReadonlyMap<string, number>;
    }[] = [];
    for (const area of headProgram.areaOrder) {
      const baseArea = baseProgram.areas.get(area.areaName);
      if (baseArea === undefined) continue;
      const irArea = getOrLowerArea(area, headProgram);
      for (const q of irArea.queries) {
        const key = `${area.areaName}::${q.name}`;
        if (addedAqKeys.has(key) || !baseArea.callables.has(q.name)) continue;
        const alpha = alphaNormalizeIrActionOrQuery(q, 'query');
        existingAq.push({ key, kind: 'query', area, decl: q, alpha, shingles: buildTokenShingles(alpha.tokens) });
      }
      for (const a of irArea.actions) {
        const key = `${area.areaName}::${a.name}`;
        if (addedAqKeys.has(key) || !baseArea.callables.has(a.name)) continue;
        const alpha = alphaNormalizeIrActionOrQuery(a, 'action');
        existingAq.push({ key, kind: 'action', area, decl: a, alpha, shingles: buildTokenShingles(alpha.tokens) });
      }
    }
    for (const symKey of addedAqKeys) {
      const [areaName, name] = symKey.split('::') as [string, string];
      const headArea = headProgram.areas.get(areaName);
      if (headArea === undefined) continue;
      const irArea = getOrLowerArea(headArea, headProgram);
      const q = irArea.queriesByName.get(name);
      const act = q === undefined ? irArea.actions.find(a => a.name === name) : undefined;
      const decl = q ?? act;
      const kind: 'action' | 'query' | null = q !== undefined ? 'query' : act !== undefined ? 'action' : null;
      if (decl === undefined || kind === null) continue;
      const newAlpha = alphaNormalizeIrActionOrQuery(decl, kind);
      const newShingles = buildTokenShingles(newAlpha.tokens);
      for (const ex of existingAq) {
        if (ex.kind !== kind) continue;
        if (kind === 'action' && ex.area.areaName !== areaName) continue;
        if (headArea.importsOnly !== null && !headArea.importsOnly.has(ex.area.areaName) && ex.area.areaName !== areaName) continue;
        if (ex.area.areaName !== areaName && areaTransitivelyDependsOn(ex.area, areaName, headProgram)) continue;
        if (decl.params.length !== ex.decl.params.length) continue;
        if (!typeEquals(unwrapType(decl.returnType), unwrapType(ex.decl.returnType))) continue;
        if (!decl.params.every((p, i) => typeEquals(unwrapType(p.type), unwrapType(ex.decl.params[i]!.type)))) continue;
        const alphaMatch = newAlpha.nodes >= 8 && newAlpha.key === ex.alpha.key;
        const nearMatch = !alphaMatch && newAlpha.nodes >= 12 && ex.alpha.nodes >= 12 && multisetJaccard(newShingles, ex.shingles) >= 0.85;
        if (alphaMatch || nearMatch) {
          diags.push(
            makeDiagnostic(
              'E709',
              fileForSpan(headArea, decl.span),
              decl.span,
              `${kind} "${symKey}" duplicates existing "${ex.key}" (${alphaMatch ? 'equivalent IR' : 'near-duplicate IR'}).`,
              { area: areaName },
            ),
          );
          break;
        }
      }
    }
  }
  return diags;
}

export function zeroSpanFallback() {
  return makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
}
