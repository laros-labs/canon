import type { Expr, GridDecl, RuleDecl } from './ast.ts';
import type { Diagnostic, Span } from './diagnostics.ts';
import { addDiag, type AreaEnv, type ProgramEnv } from './env.ts';
import {
  enumerateFiniteValues,
  evalPureExpr,
  EvalAbortError,
  formatCanonValue,
  matchPattern,
  type CanonValue,
} from './evaluator.ts';
import { formatSemType, type SemType } from './types.ts';

export const MAX_PRODUCT_DOMAIN = 65_536;
const MAX_WITNESS_SAMPLES = 5;

export type CollectedMatch = {
  readonly expr: Extract<Expr, { kind: 'match' }>;
  readonly scrutineeType: SemType;
  readonly area: AreaEnv;
};

function spansOverlap(a: Span, b: Span): boolean {
  return a.start.offset < b.end.offset && b.start.offset < a.end.offset;
}

function hasPriorErrorInSpan(
  span: Span,
  file: string,
  existingDiags: readonly Diagnostic[],
): boolean {
  for (const d of existingDiags) {
    if (d.file !== file) continue;
    if (d.severity !== 'error') continue;
    if (d.code === 'E305') continue;
    if (spansOverlap(d.span, span)) return true;
  }
  return false;
}

function formatTupleWitness(
  paramNames: readonly string[],
  tuple: readonly CanonValue[],
): string {
  const parts: string[] = [];
  for (let i = 0; i < paramNames.length; i++) {
    parts.push(`${paramNames[i]!} = ${formatCanonValue(tuple[i]!)}`);
  }
  return `(${parts.join(', ')})`;
}

/**
 * Iterates the Cartesian product of `domains` without allocating an array of
 * all combinations in memory. Returns `false` if product exceeds `MAX_PRODUCT_DOMAIN`.
 */
function forEachTuple(
  domains: readonly (readonly CanonValue[])[],
  callback: (tuple: readonly CanonValue[]) => boolean | void,
): boolean {
  let prod = 1;
  for (const dom of domains) {
    prod *= dom.length;
    if (prod > MAX_PRODUCT_DOMAIN) return false;
  }
  if (prod === 0) return true;

  const k = domains.length;
  const indices = new Array<number>(k).fill(0);
  const current = domains.map((d) => d[0]!);

  while (true) {
    if (callback(current) === false) return true;
    let pos = k - 1;
    while (pos >= 0) {
      indices[pos]! += 1;
      if (indices[pos]! < domains[pos]!.length) {
        current[pos] = domains[pos]![indices[pos]!]!;
        break;
      }
      indices[pos] = 0;
      current[pos] = domains[pos]![0]!;
      pos -= 1;
    }
    if (pos < 0) break;
  }
  return true;
}

export function checkDecisions(
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  matches: readonly CollectedMatch[],
): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];

  for (const area of program.areaOrder) {
    for (const decl of area.spec.decls) {
      if (decl.kind === 'GridDecl') {
        checkGridDecision(decl, area, program, existingDiags, diags);
      } else if (decl.kind === 'RuleDecl' && decl.body.kind === 'cases') {
        checkRuleDecision(decl, area, program, existingDiags, diags);
      }
    }
  }

  for (const m of matches) {
    checkMatchDecision(m, program, existingDiags, diags);
  }

  return diags;
}

function checkGridDecision(
  decl: GridDecl,
  area: AreaEnv,
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  diags: Diagnostic[],
): void {
  if (hasPriorErrorInSpan(decl.span, area.file, existingDiags)) return;

  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'grid') return;
  if (entry.params.length === 0 || decl.rows.length === 0) return;

  const domains: (readonly CanonValue[])[] = [];
  for (const p of entry.params) {
    const vals = enumerateFiniteValues(p.type, area, program, {
      maxSize: MAX_PRODUCT_DOMAIN,
    });
    if (vals === null) {
      addDiag(
        diags,
        'E306',
        area.file,
        p.span,
        `Cannot enumerate finite domain for grid parameter "${p.name}" of "${decl.name.name}".`,
        { area: area.areaName },
      );
      return;
    }
    domains.push(vals);
  }

  let productSize = 1;
  for (const dom of domains) {
    productSize *= dom.length;
    if (productSize > MAX_PRODUCT_DOMAIN) {
      addDiag(
        diags,
        'E301',
        area.file,
        decl.name.span,
        `Grid "${decl.name.name}" parameter product exceeds ${MAX_PRODUCT_DOMAIN} finite combinations.`,
        { area: area.areaName },
      );
      return;
    }
  }

  const paramNames = entry.params.map((p) => p.name);
  const skipHits = new Array<number>(decl.skips.length).fill(0);
  const rowHits = new Array<number>(decl.rows.length).fill(0);
  let uncoveredCount = 0;
  const uncoveredSamples: string[] = [];
  const overlapWitnesses = new Map<string, { readonly r1: number; readonly r2: number; readonly witness: string }>();

  let aborted = false;
  forEachTuple(domains, (tuple) => {
    const env = new Map<string, CanonValue>();
    for (let i = 0; i < paramNames.length; i++) {
      env.set(paramNames[i]!, tuple[i]!);
    }

    let skipped = false;
    for (let i = 0; i < decl.skips.length; i++) {
      try {
        const res = evalPureExpr(decl.skips[i]!.condition, env, area, program);
        if (res.kind === 'bool' && res.value) {
          skipHits[i]! += 1;
          skipped = true;
          break;
        }
      } catch (e) {
        if (e instanceof EvalAbortError) {
          addDiag(
            diags,
            'E306',
            area.file,
            decl.skips[i]!.condition.span,
            `Cannot decide grid "${decl.name.name}" skip condition on ${formatTupleWitness(paramNames, tuple)}: ${e.message}`,
            { area: area.areaName },
          );
          aborted = true;
          return false;
        }
        throw e;
      }
    }
    if (skipped) return;

    const matched: number[] = [];
    for (let rIdx = 0; rIdx < decl.rows.length; rIdx++) {
      const row = decl.rows[rIdx]!;
      let allMatch = true;
      for (let col = 0; col < row.patterns.length; col++) {
        if (matchPattern(row.patterns[col]!, tuple[col]!, area, program) === null) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        matched.push(rIdx);
        rowHits[rIdx]! += 1;
      }
    }

    if (matched.length === 0) {
      uncoveredCount += 1;
      if (uncoveredSamples.length < MAX_WITNESS_SAMPLES) {
        uncoveredSamples.push(formatTupleWitness(paramNames, tuple));
      }
    } else if (matched.length >= 2) {
      for (let a = 0; a < matched.length; a++) {
        for (let b = a + 1; b < matched.length; b++) {
          const r1 = matched[a]!;
          const r2 = matched[b]!;
          const key = `${r1}:${r2}`;
          if (!overlapWitnesses.has(key)) {
            overlapWitnesses.set(key, {
              r1,
              r2,
              witness: formatTupleWitness(paramNames, tuple),
            });
          }
        }
      }
    }
    return;
  });

  if (aborted) return;

  if (uncoveredCount > 0) {
    const suffix = uncoveredCount > uncoveredSamples.length ? `, ... (${uncoveredCount} total)` : '';
    addDiag(
      diags,
      'E302',
      area.file,
      decl.name.span,
      `Grid "${decl.name.name}" does not cover all domain combinations; missing: ${uncoveredSamples.join(', ')}${suffix}.`,
      { area: area.areaName },
    );
  }

  for (const ov of overlapWitnesses.values()) {
    addDiag(
      diags,
      'E303',
      area.file,
      decl.rows[ov.r2]!.span,
      `Grid row ${ov.r2 + 1} overlaps with row ${ov.r1 + 1} in "${decl.name.name}" on ${ov.witness}.`,
      { area: area.areaName },
    );
  }

  for (let i = 0; i < decl.skips.length; i++) {
    if (skipHits[i] === 0) {
      addDiag(
        diags,
        'E304',
        area.file,
        decl.skips[i]!.span,
        `Dead "skip when" clause in grid "${decl.name.name}": condition matches no non-skipped input.`,
        { area: area.areaName },
      );
    }
  }

  for (let rIdx = 0; rIdx < decl.rows.length; rIdx++) {
    if (rowHits[rIdx] === 0) {
      addDiag(
        diags,
        'E304',
        area.file,
        decl.rows[rIdx]!.span,
        `Dead row ${rIdx + 1} in grid "${decl.name.name}": matches no non-skipped input.`,
        { area: area.areaName },
      );
    }
  }
}

function checkRuleDecision(
  decl: RuleDecl,
  area: AreaEnv,
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  diags: Diagnostic[],
): void {
  if (decl.body.kind !== 'cases') return;
  if (hasPriorErrorInSpan(decl.span, area.file, existingDiags)) return;

  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'rule') return;

  const body = decl.body;
  if (entry.purity !== 'pure') {
    if (!(decl.byPriority && body.otherwise !== undefined)) {
      addDiag(
        diags,
        'E306',
        area.file,
        decl.name.span,
        `StateReader rule "${decl.name.name}" cannot be finitely enumerated and must use "by priority" with an "otherwise" fallback.`,
        { area: area.areaName },
      );
    }
    return;
  }
  const domains: (readonly CanonValue[])[] = [];
  let finite = true;
  let productSize = 1;

  for (const p of entry.params) {
    const vals = enumerateFiniteValues(p.type, area, program, {
      maxSize: MAX_PRODUCT_DOMAIN,
    });
    if (vals === null) {
      finite = false;
      break;
    }
    productSize *= vals.length;
    if (productSize > MAX_PRODUCT_DOMAIN) {
      finite = false;
      break;
    }
    domains.push(vals);
  }

  if (!finite) {
    if (!(decl.byPriority && body.otherwise !== undefined)) {
      addDiag(
        diags,
        'E306',
        area.file,
        decl.name.span,
        `Rule "${decl.name.name}" has a non-finite or unbounded parameter domain and must use "by priority" with an "otherwise" fallback.`,
        { area: area.areaName },
      );
    }
    return;
  }

  const paramNames = entry.params.map((p) => p.name);
  const skipHits = new Array<number>(body.skips.length).fill(0);
  const whenHits = new Array<number>(body.whens.length).fill(0);
  let otherwiseHits = 0;
  let uncoveredCount = 0;
  const uncoveredSamples: string[] = [];
  const overlapWitnesses = new Map<string, { readonly w1: number; readonly w2: number; readonly witness: string }>();

  let aborted = false;
  forEachTuple(domains, (tuple) => {
    const env = new Map<string, CanonValue>();
    for (let i = 0; i < paramNames.length; i++) {
      env.set(paramNames[i]!, tuple[i]!);
    }

    let skipped = false;
    for (let i = 0; i < body.skips.length; i++) {
      try {
        const res = evalPureExpr(body.skips[i]!.condition, env, area, program);
        if (res.kind === 'bool' && res.value) {
          skipHits[i]! += 1;
          skipped = true;
          break;
        }
      } catch (e) {
        if (e instanceof EvalAbortError) {
          addDiag(
            diags,
            'E306',
            area.file,
            body.skips[i]!.condition.span,
            `Cannot statically decide rule "${decl.name.name}" on ${formatTupleWitness(paramNames, tuple)}: ${e.message}`,
            { area: area.areaName },
          );
          aborted = true;
          return false;
        }
        throw e;
      }
    }
    if (skipped) return;

    if (decl.byPriority) {
      let hit = false;
      for (let wIdx = 0; wIdx < body.whens.length; wIdx++) {
        try {
          const cond = evalPureExpr(body.whens[wIdx]!.condition, env, area, program);
          if (cond.kind === 'bool' && cond.value) {
            whenHits[wIdx]! += 1;
            hit = true;
            break;
          }
        } catch (e) {
          if (e instanceof EvalAbortError) {
            addDiag(
              diags,
              'E306',
              area.file,
              body.whens[wIdx]!.condition.span,
              `Cannot statically decide rule "${decl.name.name}" on ${formatTupleWitness(paramNames, tuple)}: ${e.message}`,
              { area: area.areaName },
            );
            aborted = true;
            return false;
          }
          throw e;
        }
      }
      if (!hit) {
        if (body.otherwise !== undefined) {
          otherwiseHits += 1;
        } else {
          uncoveredCount += 1;
          if (uncoveredSamples.length < MAX_WITNESS_SAMPLES) {
            uncoveredSamples.push(formatTupleWitness(paramNames, tuple));
          }
        }
      }
      return;
    }

    // Non-priority rule: evaluate all clauses to check totality + overlap
    const matched: number[] = [];
    for (let wIdx = 0; wIdx < body.whens.length; wIdx++) {
      try {
        const cond = evalPureExpr(body.whens[wIdx]!.condition, env, area, program);
        if (cond.kind === 'bool' && cond.value) {
          matched.push(wIdx);
          whenHits[wIdx]! += 1;
        }
      } catch (e) {
        if (e instanceof EvalAbortError) {
          addDiag(
            diags,
            'E306',
            area.file,
            body.whens[wIdx]!.condition.span,
            `Cannot statically decide rule "${decl.name.name}" on ${formatTupleWitness(paramNames, tuple)}: ${e.message}`,
            { area: area.areaName },
          );
          aborted = true;
          return false;
        }
        throw e;
      }
    }

    if (matched.length === 0) {
      uncoveredCount += 1;
      if (uncoveredSamples.length < MAX_WITNESS_SAMPLES) {
        uncoveredSamples.push(formatTupleWitness(paramNames, tuple));
      }
    } else if (matched.length >= 2) {
      for (let a = 0; a < matched.length; a++) {
        for (let b = a + 1; b < matched.length; b++) {
          const w1 = matched[a]!;
          const w2 = matched[b]!;
          const key = `${w1}:${w2}`;
          if (!overlapWitnesses.has(key)) {
            overlapWitnesses.set(key, {
              w1,
              w2,
              witness: formatTupleWitness(paramNames, tuple),
            });
          }
        }
      }
    }
    return;
  });

  if (aborted) return;

  if (uncoveredCount > 0) {
    const suffix = uncoveredCount > uncoveredSamples.length ? `, ... (${uncoveredCount} total)` : '';
    addDiag(
      diags,
      'E302',
      area.file,
      decl.name.span,
      `Rule "${decl.name.name}" does not cover all domain combinations; missing: ${uncoveredSamples.join(', ')}${suffix}.`,
      { area: area.areaName },
    );
  }

  for (const ov of overlapWitnesses.values()) {
    addDiag(
      diags,
      'E303',
      area.file,
      body.whens[ov.w2]!.span,
      `Clause ${ov.w2 + 1} overlaps with clause ${ov.w1 + 1} in rule "${decl.name.name}" on ${ov.witness}; reorder or declare "by priority".`,
      { area: area.areaName },
    );
  }

  for (let i = 0; i < body.skips.length; i++) {
    if (skipHits[i] === 0) {
      addDiag(
        diags,
        'E304',
        area.file,
        body.skips[i]!.span,
        `Dead "skip when" clause in rule "${decl.name.name}": condition matches no non-skipped input.`,
        { area: area.areaName },
      );
    }
  }

  for (let wIdx = 0; wIdx < body.whens.length; wIdx++) {
    if (whenHits[wIdx] === 0) {
      addDiag(
        diags,
        'E304',
        area.file,
        body.whens[wIdx]!.span,
        `Dead "when" clause ${wIdx + 1} in rule "${decl.name.name}": reachable inputs are already handled or excluded.`,
        { area: area.areaName },
      );
    }
  }

  if (decl.byPriority && body.otherwise !== undefined && otherwiseHits === 0) {
    addDiag(
      diags,
      'E304',
      area.file,
      body.otherwise.span,
      `Dead "otherwise" clause in rule "${decl.name.name}": earlier "when" clauses already cover all remaining inputs.`,
      { area: area.areaName },
    );
  }
}

function checkMatchDecision(
  item: CollectedMatch,
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  diags: Diagnostic[],
): void {
  const { expr, scrutineeType, area } = item;
  if (hasPriorErrorInSpan(expr.span, area.file, existingDiags)) return;

  const domain = enumerateFiniteValues(scrutineeType, area, program, {
    allowOpaqueLeaf: true,
    maxSize: MAX_PRODUCT_DOMAIN,
  });
  if (domain === null) {
    const lastArm = expr.arms[expr.arms.length - 1];
    const hasCatchAll =
      expr.byPriority &&
      lastArm !== undefined &&
      (lastArm.pattern.kind === 'wildcard' ||
        (lastArm.pattern.kind === 'binder' && lastArm.pattern.subset === undefined));
    if (!hasCatchAll) {
      addDiag(
        diags,
        'E306',
        area.file,
        expr.span,
        `Non-finite match scrutinee (${formatSemType(scrutineeType)}) cannot be exhaustively verified; use "match by priority" with a trailing "_" arm.`,
        { area: area.areaName },
      );
    }
    return;
  }

  const armHits = new Array<number>(expr.arms.length).fill(0);
  let uncoveredCount = 0;
  const uncoveredSamples: string[] = [];
  const overlapWitnesses = new Map<string, { readonly a1: number; readonly a2: number; readonly witness: string }>();

  for (const val of domain) {
    if (expr.byPriority) {
      let matchedAny = false;
      for (let i = 0; i < expr.arms.length; i++) {
        if (matchPattern(expr.arms[i]!.pattern, val, area, program) !== null) {
          armHits[i]! += 1;
          matchedAny = true;
          break;
        }
      }
      if (!matchedAny) {
        uncoveredCount += 1;
        if (uncoveredSamples.length < MAX_WITNESS_SAMPLES) {
          uncoveredSamples.push(formatCanonValue(val));
        }
      }
      continue;
    }

    const matched: number[] = [];
    for (let i = 0; i < expr.arms.length; i++) {
      if (matchPattern(expr.arms[i]!.pattern, val, area, program) !== null) {
        matched.push(i);
        armHits[i]! += 1;
      }
    }
    if (matched.length === 0) {
      uncoveredCount += 1;
      if (uncoveredSamples.length < MAX_WITNESS_SAMPLES) {
        uncoveredSamples.push(formatCanonValue(val));
      }
    } else if (matched.length >= 2) {
      for (let a = 0; a < matched.length; a++) {
        for (let b = a + 1; b < matched.length; b++) {
          const a1 = matched[a]!;
          const a2 = matched[b]!;
          const key = `${a1}:${a2}`;
          if (!overlapWitnesses.has(key)) {
            overlapWitnesses.set(key, {
              a1,
              a2,
              witness: formatCanonValue(val),
            });
          }
        }
      }
    }
  }

  if (uncoveredCount > 0) {
    const suffix = uncoveredCount > uncoveredSamples.length ? `, ... (${uncoveredCount} total)` : '';
    addDiag(
      diags,
      'E302',
      area.file,
      expr.span,
      `Non-exhaustive match expression; uncovered case(s): ${uncoveredSamples.join(', ')}${suffix}.`,
      { area: area.areaName },
    );
  }

  for (const ov of overlapWitnesses.values()) {
    addDiag(
      diags,
      'E303',
      area.file,
      expr.arms[ov.a2]!.span,
      `Match arm ${ov.a2 + 1} overlaps with arm ${ov.a1 + 1} on ${ov.witness}; use disjoint patterns or "match by priority".`,
      { area: area.areaName },
    );
  }

  for (let i = 0; i < expr.arms.length; i++) {
    if (armHits[i] === 0) {
      addDiag(
        diags,
        'E304',
        area.file,
        expr.arms[i]!.span,
        `Dead match arm ${i + 1}: matches no remaining case.`,
        { area: area.areaName },
      );
    }
  }
}
