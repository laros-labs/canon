import { makeDiagnostic, makeSpan, type Diagnostic } from '../diagnostics.ts';
import type { CanonDiffReport } from '../diff.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { TargetReuseResult, TsReuseSuggestion } from '../target.ts';
import { compareCodePoints } from '../tokens.ts';
import { forEachSemType, someSemType } from '../type-walk.ts';
import { formatSemType, typeEquals, unwrapType, type SemType } from '../types.ts';
import { collectTaskReferencedAreas } from './resolve.ts';
import {
  alphaNormalizeIrRule,
  areFiniteRulesTruthTableEquivalent,
  collectCalledTargetsFromIr,
} from './reuse-ir.ts';
import type { TaskContractFile } from './types.ts';

export interface ReuseBriefSpecItem {
  readonly kind: 'rule' | 'grid' | 'check' | 'query' | 'binds_fn' | 'type';
  readonly area: string;
  readonly symbol: string;
  readonly signature: string;
  readonly useHint: string;
  readonly importHint?: string;
}

export interface TaskReuseBrief {
  readonly targetAreas: readonly string[];
  readonly domainTypes: readonly string[];
  readonly specItems: readonly ReuseBriefSpecItem[];
  readonly tsItems: readonly TsReuseSuggestion[];
  readonly text: string;
}

function collectDomainTypeKeys(t: SemType, keys: Set<string>, names: Set<string>): void {
  forEachSemType(t, (n) => {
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

function typeMentionsAnyDomainKey(t: SemType, keys: ReadonlySet<string>): boolean {
  return someSemType(t, (n) => {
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

function isAreaImportLegalForAny(
  depArea: string,
  targetAreas: readonly AreaEnv[],
  isStateReader: boolean,
): boolean {
  return targetAreas.some((ta) => {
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
  const targetAreas = [...areaNames]
    .map((n) => program.areas.get(n))
    .filter((a): a is AreaEnv => a !== undefined);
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

/** Builds a type-directed Hoogle-style Reuse Brief from `ProgramEnv` and optional TS target results. */
export function buildTaskReuseBrief(
  contract: TaskContractFile,
  program: ProgramEnv,
  tsItems: readonly TsReuseSuggestion[] = [],
): TaskReuseBrief {
  const { keys, names, targetAreas } = collectTaskDomainTypes(contract, program);
  const specItems: ReuseBriefSpecItem[] = [];
  const seen = new Set<string>();

  for (const area of program.areaOrder) {
    for (const te of area.types.values()) {
      if (!isAreaImportLegalForAny(area.areaName, targetAreas, false)) continue;
      const k = `${area.areaName}::${te.name}`;
      if (!keys.has(k) && !typeMentionsAnyDomainKey(te.semType, keys)) continue;
      if (seen.has(`type:${k}`)) continue;
      seen.add(`type:${k}`);
      specItems.push({
        kind: 'type',
        area: area.areaName,
        symbol: te.name,
        signature: `${te.semType.kind} ${te.name}`,
        useHint: `use ${area.areaName}::${te.name}`,
      });
    }

    const bindsByFn = new Map<string, { readonly module: string; readonly exportName: string }>();
    for (const cl of area.header.clauses) {
      if (cl.kind === 'binds_fn') {
        bindsByFn.set(cl.name.name, { module: cl.endpoint.module.value, exportName: cl.endpoint.exportName.name });
      }
    }

    for (const c of area.callables.values()) {
      if (c.kind === 'action' || c.kind === 'effect') continue;
      const isStateReader = c.kind === 'query' || (c.purity === 'state_reader');
      if (!isAreaImportLegalForAny(area.areaName, targetAreas, isStateReader)) continue;
      const retType: SemType =
        'returnType' in c
          ? c.returnType
          : { kind: 'result', ok: { kind: 'unit' }, err: c.errorType };
      const mentions =
        keys.size === 0 ||
        c.params.some((p) => typeMentionsAnyDomainKey(p.type, keys)) ||
        typeMentionsAnyDomainKey(retType, keys);
      if (!mentions) continue;
      const key = `${area.areaName}::${c.name}`;
      if (seen.has(`call:${key}`)) continue;
      seen.add(`call:${key}`);
      const sigParams = c.params.map((p) => `${p.name}: ${formatSemType(p.type)}`).join(', ');
      const sig = `${c.name}(${sigParams}) -> ${formatSemType(retType)}`;
      const bound = bindsByFn.get(c.name);
      specItems.push({
        kind: c.kind === 'binds_fn' ? 'binds_fn' : c.kind,
        area: area.areaName,
        symbol: c.name,
        signature: sig,
        useHint: `use ${area.areaName}::${c.name}`,
        ...(bound !== undefined ? { importHint: `import { ${bound.exportName} } from "${bound.module}"` } : {}),
      });
    }
  }

  specItems.sort((a, b) => compareCodePoints(a.area, b.area) || compareCodePoints(a.symbol, b.symbol));
  const lines: string[] = [`Reuse Brief for "${contract.title}" (${contract.mode}):`];
  lines.push(`  Target areas: ${targetAreas.map((a) => a.areaName).join(', ') || '(none)'}`);
  lines.push(`  Domain types: ${[...names].sort(compareCodePoints).join(', ') || '(none)'}`);
  if (specItems.length > 0) {
    lines.push('  Spec symbols:');
    for (const item of specItems) {
      const imp = item.importHint !== undefined ? ` | ${item.importHint}` : '';
      lines.push(`    - ${item.useHint}: ${item.signature}${imp}`);
    }
  }
  if (tsItems.length > 0) {
    lines.push('  TypeScript exports:');
    for (const tsItem of tsItems) {
      lines.push(`    - import { ${tsItem.exportName} } from "${tsItem.file}": ${tsItem.signature}`);
    }
  }

  return {
    targetAreas: targetAreas.map((a) => a.areaName),
    domainTypes: [...names].sort(compareCodePoints),
    specItems,
    tsItems,
    text: lines.join('\n'),
  };
}

/** Collects all `area::symbol` targets genuinely called in modified/added Canon IR declarations. */
export function collectProgramReuseCallsInChangedDecls(
  diff: CanonDiffReport,
  headProgram: ProgramEnv,
): ReadonlySet<string> {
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
      if (!names.has(r.name)) continue;
      if (r.body.kind === 'expr') collectCalledTargetsFromIr(areaName, called, { exprs: [r.body.expr] });
      else {
        collectCalledTargetsFromIr(areaName, called, {
          exprs: [
            ...r.body.skips.map((s) => s.condition),
            ...r.body.branches.flatMap((b) => (b.condition !== undefined ? [b.condition] : [])),
          ],
          outcomes: [
            ...r.body.branches.map((b) => b.outcome),
            ...(r.body.otherwise !== undefined ? [r.body.otherwise] : []),
          ],
        });
      }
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
        collectCalledTargetsFromIr(areaName, called, {
          exprs: [law.body, ...(law.where !== undefined ? [law.where] : [])],
        });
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

/** Detects newly added `rule`/`check`/`grid` declarations reimplementing existing import-legal symbols (`E709`). */
export function checkIrReimplementation(
  diff: CanonDiffReport,
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
): readonly Diagnostic[] {
  const addedRuleKeys = new Set(
    diff.changed_symbols
      .filter((s) => s.change === 'added' && (s.kind === 'rule' || s.kind === 'check' || s.kind === 'grid'))
      .map((s) => `${s.area}::${s.name}`),
  );
  if (addedRuleKeys.size === 0) return [];

  const existingEntries: {
    readonly key: string;
    readonly area: AreaEnv;
    readonly irArea: ReturnType<typeof getOrLowerArea>;
    readonly rule: ReturnType<typeof getOrLowerArea>['rules'][number];
    readonly alpha: ReturnType<typeof alphaNormalizeIrRule>;
  }[] = [];

  for (const area of headProgram.areaOrder) {
    const baseArea = baseProgram.areas.get(area.areaName);
    if (baseArea === undefined) continue;
    const irArea = getOrLowerArea(area, headProgram);
    for (const rule of irArea.rules) {
      const key = `${area.areaName}::${rule.name}`;
      if (addedRuleKeys.has(key)) continue;
      if (!baseArea.callables.has(rule.name)) continue;
      existingEntries.push({ key, area, irArea, rule, alpha: alphaNormalizeIrRule(rule) });
    }
  }

  const diags: Diagnostic[] = [];
  for (const symKey of addedRuleKeys) {
    const [areaName, ruleName] = symKey.split('::') as [string, string];
    const headArea = headProgram.areas.get(areaName);
    if (headArea === undefined) continue;
    const irArea = getOrLowerArea(headArea, headProgram);
    const newRule = irArea.rulesByName.get(ruleName);
    if (newRule === undefined) continue;
    const newAlpha = alphaNormalizeIrRule(newRule);

    for (const ex of existingEntries) {
      if (headArea.importsOnly !== null && !headArea.importsOnly.has(ex.area.areaName) && ex.area.areaName !== areaName) {
        continue;
      }
      if (newRule.params.length !== ex.rule.params.length) continue;
      if (!typeEquals(unwrapType(newRule.returnType), unwrapType(ex.rule.returnType))) continue;
      const paramsMatch = newRule.params.every((p, i) =>
        typeEquals(unwrapType(p.type), unwrapType(ex.rule.params[i]!.type)),
      );
      if (!paramsMatch) continue;

      const alphaMatch = newAlpha.nodes >= 4 && newAlpha.key === ex.alpha.key;
      const finiteMatch =
        !alphaMatch &&
        areFiniteRulesTruthTableEquivalent(newRule, headArea, irArea, ex.rule, ex.area, ex.irArea, headProgram);

      if (alphaMatch || finiteMatch) {
        diags.push(
          makeDiagnostic(
            'E709',
            headArea.file,
            newRule.span,
            `${newRule.sourceKind} "${symKey}" reimplements existing "${ex.key}" (${alphaMatch ? 'equivalent IR' : 'identical finite truth table'}).`,
            {
              area: areaName,
              hint: `Reuse existing symbol via "use ${ex.key}" instead of reimplementing.`,
            },
          ),
        );
        break;
      }
    }
  }
  return diags;
}

export function zeroSpanFallback() {
  return makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
}
