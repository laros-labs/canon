import type { CanonConfig } from '../config.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type Span } from '../diagnostics.ts';
import { diffPrograms, type CanonDiffReport, type ChangedSymbolDiff } from '../diff.ts';
import { declKeyAndMeta, findCrossAreaIdenticalMoves } from '../diff/normalize.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { formatAreaHeaderWithoutComments } from '../formatter.ts';
import { matchesOwnedPathPattern, toPosixPath } from '../paths.ts';
import { getEffectiveAllowSpec } from './resolve.ts';
import type { AllowSpecItem, TaskContractFile } from './types.ts';

export interface VerifyTaskSpecDiffOptions {
  /** When false (live hook partial edits), skips `must_modify` / `must_add` completeness (`E706`). */
  readonly checkCompleteness?: boolean;
  /** Optional path to the task contract file for diagnostics. */
  readonly taskFile?: string;
}

export interface VerifyTaskSpecDiffResult {
  readonly diff: CanonDiffReport;
  readonly diagnostics: readonly Diagnostic[];
}

function findDeclSpan(area: AreaEnv | undefined, kind: string, name: string): Span {
  if (area === undefined) {
    return makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
  }
  if (kind === 'area_header') return area.header.span;
  for (const decl of area.spec.decls) {
    const meta = declKeyAndMeta(decl);
    if (meta.kind === kind && meta.name === name) return decl.span;
  }
  return area.header.span;
}

function isPureUseImportHeaderChange(
  areaName: string,
  baseArea: AreaEnv | undefined,
  headArea: AreaEnv | undefined,
  effectiveAllowSpec: readonly AllowSpecItem[],
): boolean {
  if (baseArea === undefined || headArea === undefined) return false;
  if (formatAreaHeaderWithoutComments(baseArea.header) !== formatAreaHeaderWithoutComments(headArea.header)) {
    return false;
  }
  return effectiveAllowSpec.some((item) => item.area === areaName);
}

function symbolMatchesDiff(taskSymbol: string, sym: ChangedSymbolDiff): boolean {
  return taskSymbol === sym.name || (sym.kind === 'area_header' && taskSymbol === 'area_header');
}

function matchesAllowSpec(sym: ChangedSymbolDiff, allowSpec: readonly AllowSpecItem[]): boolean {
  for (const item of allowSpec) {
    if (item.area !== sym.area) continue;
    if (sym.change === 'added') {
      if (item.kind === 'add_kind' && item.declKind === sym.kind) return true;
      if (
        item.kind === 'symbol' &&
        item.add &&
        symbolMatchesDiff(item.symbol, sym) &&
        (item.declKind === undefined || item.declKind === sym.kind)
      ) {
        return true;
      }
    } else {
      if (
        item.kind === 'symbol' &&
        !item.add &&
        symbolMatchesDiff(item.symbol, sym) &&
        (item.declKind === undefined || item.declKind === sym.kind)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Verifies spec changes between `baseProgram` and `headProgram` against `contract`
 * (`E704` scope, `E705` anti-weakening & promoted `W307`, and `E706` completeness).
 */
export function verifyTaskSpecDiff(
  contract: TaskContractFile,
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
  _config?: CanonConfig,
  options?: VerifyTaskSpecDiffOptions,
): VerifyTaskSpecDiffResult {
  const diff = diffPrograms(baseProgram, headProgram, contract.base);
  const diags: Diagnostic[] = [];
  const taskFile = options?.taskFile ?? '.canon/task.canon';
  const checkCompleteness = options?.checkCompleteness ?? true;
  const effectiveAllowSpec = getEffectiveAllowSpec(contract);
  const allowWeakenSet = new Set(
    contract.expectDiff.allowWeaken.map((w) => `${w.area}::${w.symbol}`),
  );
  const crossMoves = findCrossAreaIdenticalMoves(diff, baseProgram, headProgram);
  const isCrossMoveUseHeader = (sym: ChangedSymbolDiff): boolean => {
    if (sym.kind !== 'area_header' || !crossMoves.areas.has(sym.area)) return false;
    const baseA = baseProgram.areas.get(sym.area);
    const headA = headProgram.areas.get(sym.area);
    return baseA !== undefined && headA !== undefined &&
      formatAreaHeaderWithoutComments(baseA.header) === formatAreaHeaderWithoutComments(headA.header);
  };

  const symLocation = (sym: ChangedSymbolDiff): { readonly file: string; readonly span: Span } => {
    const areaEnv =
      sym.change === 'removed' ? baseProgram.areas.get(sym.area) : headProgram.areas.get(sym.area);
    const span = findDeclSpan(areaEnv, sym.kind, sym.name);
    return {
      file: areaEnv !== undefined ? fileForSpan(areaEnv, span) : taskFile,
      span,
    };
  };

  if (contract.mode === 'refactor') {
    for (const sym of diff.changed_symbols) {
      if (crossMoves.keys.has(`${sym.area}::${sym.kind}::${sym.name}::${sym.change}`)) continue;
      if (isCrossMoveUseHeader(sym)) continue;
      const loc = symLocation(sym);
      diags.push(
        makeDiagnostic(
          'E704',
          loc.file,
          loc.span,
          `Task refactor forbids semantic spec changes (${sym.change} ${sym.area}::${sym.name}).`,
          { area: sym.area },
        ),
      );
    }
    if (contract.expectDiff.noWildcardAbsorptions) {
      for (const wa of diff.wildcard_absorptions) {
        if (allowWeakenSet.has(`${wa.area}::${wa.grid}`)) continue;
        const headArea = headProgram.areas.get(wa.area);
        const span = findDeclSpan(headArea, 'grid', wa.grid);
        diags.push(
          makeDiagnostic(
            'E705',
            headArea !== undefined ? fileForSpan(headArea, span) : taskFile,
            span,
            `Wildcard absorption W307 in "${wa.area}::${wa.grid}" is promoted to E705 under task contract.`,
            { area: wa.area },
          ),
        );
      }
    }
    return { diff, diagnostics: diags };
  }

  // Anti-weakening checks (E705)
  const weakenedKeys = new Set<string>();
  for (const sym of diff.changed_symbols) {
    if (sym.change !== 'modified' && sym.change !== 'removed') continue;
    if (sym.change === 'removed' && crossMoves.keys.has(`${sym.area}::${sym.kind}::${sym.name}::removed`)) continue;
    const key = `${sym.area}::${sym.kind}::${sym.name}`;
    const refKey = `${sym.area}::${sym.name}`;
    const isExempt = allowWeakenSet.has(refKey);
    const shouldPreserve =
      (sym.kind === 'law' && contract.expectDiff.preserveLaws) ||
      (sym.kind === 'invariant' && contract.expectDiff.preserveInvariants) ||
      (sym.kind === 'example' && contract.expectDiff.preserveExamples);
    if (shouldPreserve && !isExempt) {
      weakenedKeys.add(key);
      const loc = symLocation(sym);
      diags.push(
        makeDiagnostic(
          'E705',
          loc.file,
          loc.span,
          `Cannot ${sym.change === 'removed' ? 'remove' : 'modify'} existing ${sym.kind} "${refKey}" (exempt via expect_diff.allow_weaken if intentional).`,
          { area: sym.area },
        ),
      );
    }
  }

  if (contract.expectDiff.noWildcardAbsorptions) {
    for (const wa of diff.wildcard_absorptions) {
      const refKey = `${wa.area}::${wa.grid}`;
      if (allowWeakenSet.has(refKey)) continue;
      const headArea = headProgram.areas.get(wa.area);
      const span = findDeclSpan(headArea, 'grid', wa.grid);
      diags.push(
        makeDiagnostic(
          'E705',
          headArea !== undefined ? fileForSpan(headArea, span) : taskFile,
          span,
          `Wildcard "_" in "${refKey}" absorbed newly added variant(s) [${wa.new_variants.join(', ')}] (W307 promoted to E705).`,
          { area: wa.area },
        ),
      );
    }
  }

  // Scope check (E704)
  for (const sym of diff.changed_symbols) {
    if (crossMoves.keys.has(`${sym.area}::${sym.kind}::${sym.name}::${sym.change}`)) continue;
    const key = `${sym.area}::${sym.kind}::${sym.name}`;
    if (weakenedKeys.has(key)) continue;

    if (sym.kind === 'area_header') {
      if (
        isCrossMoveUseHeader(sym) ||
        isPureUseImportHeaderChange(
          sym.area,
          baseProgram.areas.get(sym.area),
          headProgram.areas.get(sym.area),
          effectiveAllowSpec,
        )
      ) {
        continue;
      }
      if (matchesAllowSpec(sym, effectiveAllowSpec)) continue;
      const loc = symLocation(sym);
      diags.push(
        makeDiagnostic(
          'E704',
          loc.file,
          loc.span,
          `Area header change in "${sym.area}" is outside task scope.allow_spec (add "${sym.area}::area_header" to allow_spec; pure "use" additions are auto-allowed only when the area has an allowed spec change).`,
          { area: sym.area },
        ),
      );
      continue;
    }

    if (
      (sym.kind === 'law' || sym.kind === 'invariant' || sym.kind === 'example') &&
      (sym.change === 'modified' || sym.change === 'removed') &&
      allowWeakenSet.has(`${sym.area}::${sym.name}`)
    ) {
      continue;
    }

    if (!matchesAllowSpec(sym, effectiveAllowSpec)) {
      const loc = symLocation(sym);
      diags.push(
        makeDiagnostic(
          'E704',
          loc.file,
          loc.span,
          `Spec ${sym.change} on "${sym.area}::${sym.name}" (${sym.kind}) is outside task scope.allow_spec.`,
          { area: sym.area },
        ),
      );
    }
  }

  // Completeness check (E706)
  if (checkCompleteness) {
    for (const req of contract.expectDiff.mustModify) {
      const hit = diff.changed_symbols.some(
        (s) => s.area === req.area && symbolMatchesDiff(req.symbol, s) && s.change === 'modified',
      );
      if (!hit) {
        diags.push(
          makeDiagnostic(
            'E706',
            taskFile,
            req.span,
            `Expected modification of "${req.area}::${req.symbol}" (expect_diff.must_modify) did not occur.`,
            { area: req.area },
          ),
        );
      }
    }
    for (const req of contract.expectDiff.mustAdd) {
      const hit = diff.changed_symbols.some(
        (s) => s.area === req.area && symbolMatchesDiff(req.symbol, s) && s.change === 'added',
      );
      if (!hit) {
        diags.push(
          makeDiagnostic(
            'E706',
            taskFile,
            req.span,
            `Expected addition of "${req.area}::${req.symbol}" (expect_diff.must_add) did not occur.`,
            { area: req.area },
          ),
        );
      }
    }
  }

  return { diff, diagnostics: diags };
}

/** Expands `scope.allow_code` (`owns(area)` and glob/prefix patterns) into concrete matchers. */
export function expandAllowCodeMatchers(
  contract: TaskContractFile,
  headProgram: ProgramEnv,
  config?: CanonConfig,
): readonly ((filePath: string) => boolean)[] {
  const matchers: ((filePath: string) => boolean)[] = [];
  for (const item of contract.scope.allowCode) {
    if (item.kind === 'owns') {
      const area = headProgram.areas.get(item.area);
      const prefixes: string[] = [];
      if (area !== undefined) {
        for (const c of area.header.clauses) {
          if (c.kind === 'owns_code') {
            for (const p of c.paths) prefixes.push(p.value);
          }
        }
      }
      const cfgPaths = config?.code_areas[item.area];
      if (cfgPaths !== undefined) prefixes.push(...cfgPaths);
      for (const prefix of prefixes) {
        matchers.push((fp) => matchesOwnedPathPattern(fp, prefix));
      }
    } else {
      const pat = item.pattern;
      matchers.push((fp) => matchesOwnedPathPattern(fp, pat));
    }
  }
  return matchers;
}

/**
 * Verifies changed non-spec file paths against expanded `scope.allow_code` (`E704`).
 */
export function verifyTaskCodeScope(
  contract: TaskContractFile,
  changedCodePaths: readonly string[],
  headProgram: ProgramEnv,
  config?: CanonConfig,
  taskFile = '.canon/task.canon',
): readonly Diagnostic[] {
  const matchers = expandAllowCodeMatchers(contract, headProgram, config);
  const specsPrefix = toPosixPath(config?.project.specs_dir ?? 'specs').replace(/\/+$/, '');
  const taskPosix = toPosixPath(taskFile);
  const zeroSpan = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
  const diags: Diagnostic[] = [];

  for (const rawPath of changedCodePaths) {
    const p = toPosixPath(rawPath);
    if (p === taskPosix || p.endsWith('.task.canon')) continue;
    if (p.endsWith('.canon') && (specsPrefix === '' || specsPrefix === '.' || p.startsWith(`${specsPrefix}/`))) {
      continue;
    }
    if (contract.phase === 'spec') {
      diags.push(
        makeDiagnostic(
          'E704',
          p,
          zeroSpan,
          `Changed file "${p}" is locked while task is in "phase: spec" (run "canon task lock-spec" after finalizing specs).`,
        ),
      );
      continue;
    }
    const allowed = matchers.some((m) => m(p));
    if (!allowed) {
      diags.push(
        makeDiagnostic(
          'E704',
          p,
          zeroSpan,
          `Changed file "${p}" is outside task scope.allow_code.`,
        ),
      );
    }
  }
  return diags;
}
