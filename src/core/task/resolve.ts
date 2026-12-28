import type { CanonConfig } from '../config.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { declKeyAndMeta } from '../diff/normalize.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { compareCodePoints } from '../tokens.ts';
import type { AllowSpecItem, TaskContractFile, TaskMode } from './types.ts';

/** Pure mode-shape predicate for task contracts (bound by `canon_task`). */
export function isValidTaskContractShape(mode: TaskMode, hasRepro: boolean, hasAllowSpec: boolean): boolean {
  if (mode === 'bugfix') return hasRepro;
  if (mode === 'refactor') return !hasRepro && !hasAllowSpec;
  return true;
}

/** Pure duplicate-severity classifier (bound by `canon_task`). */
export function classifyDuplicateSeverity(forbidReimplementation: boolean): 'E709' | 'W515' {
  return forbidReimplementation ? 'E709' : 'W515';
}

function areaHasSymbol(area: AreaEnv, symbol: string): boolean {
  if (symbol === 'area_header') return true;
  if (symbol === 'state' && area.stateFields.size > 0) return true;
  if (area.types.has(symbol) || area.callables.has(symbol)) return true;
  for (const decl of area.spec.decls) {
    const meta = declKeyAndMeta(decl);
    if (meta.name === symbol) return true;
  }
  return false;
}

function areaHasExample(area: AreaEnv, exampleName: string): boolean {
  return area.spec.decls.some(d => d.kind === 'ExampleDecl' && d.name.value === exampleName);
}

function areaHasLaw(area: AreaEnv, lawName: string): boolean {
  return area.spec.decls.some(d => d.kind === 'LawDecl' && d.name.name === lawName);
}

function isValidRelativeWitnessPath(raw: string): boolean {
  if (raw.trim().length === 0) return false;
  if (raw.startsWith('/') || raw.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(raw)) return false;
  const parts = raw.split(/[\\/]/);
  return parts.every(p => p !== '..');
}

function areaHasAdapter(area: AreaEnv, adapterId: string): boolean {
  return area.header.clauses.some(c => c.kind === 'binds_adapter' && c.name.name === adapterId);
}

/**
 * Computes all areas referenced directly in `task` (repro, allow_spec, owns(...), expect_diff,
 * and optionally verify.areas).
 */
export function collectTaskReferencedAreas(task: TaskContractFile, includeVerifyAreas = true): readonly string[] {
  const areas = new Set<string>();
  for (const r of task.repro) areas.add(r.area);
  for (const s of task.scope.allowSpec) areas.add(s.area);
  for (const c of task.scope.allowCode) {
    if (c.kind === 'owns' || c.kind === 'owns_glue' || c.kind === 'owns_all') areas.add(c.area);
  }
  for (const sym of [
    ...task.expectDiff.mustModify,
    ...task.expectDiff.mustAdd,
    ...task.expectDiff.mustReuse,
    ...task.expectDiff.allowWeaken,
  ]) {
    areas.add(sym.area);
  }
  if (includeVerifyAreas && task.verify.areas !== undefined) {
    for (const a of task.verify.areas) areas.add(a);
  }
  return [...areas].sort(compareCodePoints);
}

/**
 * Computes effective `allow_spec` items for `task` (for `bugfix`, automatically adds
 * `+example <area>` for every area referenced by `repro`, `scope`, or `verify`).
 */
export function getEffectiveAllowSpec(task: TaskContractFile): readonly AllowSpecItem[] {
  if (task.mode !== 'bugfix') return task.scope.allowSpec;
  const items: AllowSpecItem[] = [...task.scope.allowSpec];
  const existingAddExampleAreas = new Set(
    items
      .filter((i): i is Extract<AllowSpecItem, { kind: 'add_kind' }> => i.kind === 'add_kind' && i.declKind === 'example')
      .map(i => i.area),
  );
  for (const area of collectTaskReferencedAreas(task)) {
    if (!existingAddExampleAreas.has(area)) {
      existingAddExampleAreas.add(area);
      items.push({ kind: 'add_kind', declKind: 'example', area, span: task.scope.span ?? task.span });
    }
  }
  return items;
}

/**
 * Computes the transitive closure of areas to test (`verify.areas` if specified, otherwise
 * task-referenced areas plus any areas that transitively `reads` or `use` them).
 */
export function resolveTaskVerifyAreas(task: TaskContractFile, program: ProgramEnv): readonly string[] {
  if (task.verify.areas !== undefined) {
    return [...new Set(task.verify.areas)].filter(a => program.areas.has(a));
  }
  const seeds = new Set(collectTaskReferencedAreas(task).filter(a => program.areas.has(a)));
  const closure = new Set<string>(seeds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const area of program.areaOrder) {
      if (closure.has(area.areaName)) continue;
      const dependsOnImpacted = [...area.readsAreas].some(r => closure.has(r)) || area.spec.uses.some(u => closure.has(u.area.name));
      if (dependsOnImpacted) {
        closure.add(area.areaName);
        changed = true;
      }
    }
  }
  return program.areaOrder.map(a => a.areaName).filter(name => closure.has(name));
}

/**
 * Resolves a parsed `.task.canon` contract against `headProgram`, optional `baseProgram`,
 * and `config`, emitting `E703` for unknown areas, symbols, examples, or adapters.
 */
export function resolveTaskContract(
  task: TaskContractFile,
  headProgram: ProgramEnv,
  baseProgram?: ProgramEnv,
  config?: CanonConfig,
  file = '.canon/task.canon',
): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  const checkProgramKnownArea = (areaName: string): AreaEnv | undefined =>
    headProgram.areas.get(areaName) ?? baseProgram?.areas.get(areaName);

  for (const item of task.scope.allowSpec) {
    const areaEnv = checkProgramKnownArea(item.area);
    if (areaEnv === undefined) {
      diags.push(makeDiagnostic('E703', file, item.span, `Unknown spec area "${item.area}" in scope.allow_spec.`));
      continue;
    }
    if (item.kind === 'symbol' && !item.add) {
      const lookupArea = baseProgram?.areas.get(item.area) ?? areaEnv;
      if (!areaHasSymbol(lookupArea, item.symbol)) {
        diags.push(makeDiagnostic('E703', file, item.span, `Unknown symbol "${item.area}::${item.symbol}" in scope.allow_spec.`));
      }
    }
  }

  for (const c of task.scope.allowCode) {
    if (c.kind !== 'owns' && c.kind !== 'owns_glue' && c.kind !== 'owns_all') continue;
    const knownInProgram = headProgram.areas.has(c.area) || (baseProgram?.areas.has(c.area) ?? false);
    const knownInConfig = config !== undefined && Object.prototype.hasOwnProperty.call(config.code_areas, c.area);
    if (!knownInProgram && !knownInConfig) {
      diags.push(makeDiagnostic('E703', file, c.span, `Unknown area "${c.area}" in ${c.kind}(${c.area}).`));
    }
  }

  const seenLawRepros = new Set<string>();
  for (const r of task.repro) {
    const headArea = headProgram.areas.get(r.area);
    if (headArea === undefined) {
      diags.push(makeDiagnostic('E703', file, r.span, `Unknown spec area "${r.area}" in repro.`));
      continue;
    }
    if (r.kind === 'law') {
      if (!areaHasLaw(headArea, r.lawName)) {
        diags.push(makeDiagnostic('E703', file, r.span, `Repro law ${r.area}::${r.lawName} does not exist in HEAD specs.`));
      }
      if (!isValidRelativeWitnessPath(r.witnessPath)) {
        diags.push(
          makeDiagnostic(
            'E703',
            file,
            r.span,
            `Repro witness path "${r.witnessPath}" must be a non-empty relative path without ".." segments.`,
          ),
        );
      }
      const targetKey = r.target.kind === 'adapter' ? `adapter:${r.target.adapterId}` : r.target.kind;
      const dedupeKey = `${r.area}::${r.lawName}::${r.witnessPath}::${targetKey}`;
      if (seenLawRepros.has(dedupeKey)) {
        diags.push(
          makeDiagnostic(
            'E703',
            file,
            r.span,
            `Duplicate law repro entry ${r.area}::${r.lawName} witness "${r.witnessPath}" on ${targetKey}.`,
          ),
        );
      } else {
        seenLawRepros.add(dedupeKey);
      }
    } else if (!areaHasExample(headArea, r.exampleName)) {
      diags.push(makeDiagnostic('E703', file, r.span, `Repro example ${r.area}::"${r.exampleName}" does not exist in HEAD specs.`));
    }
    if (r.target.kind === 'adapter' && !areaHasAdapter(headArea, r.target.adapterId)) {
      diags.push(makeDiagnostic('E703', file, r.target.span, `Repro adapter "${r.target.adapterId}" is not bound in area "${r.area}".`));
    }
  }

  for (const sym of task.expectDiff.mustModify) {
    const areaEnv = baseProgram !== undefined ? baseProgram.areas.get(sym.area) : headProgram.areas.get(sym.area);
    if (areaEnv === undefined) {
      diags.push(makeDiagnostic('E703', file, sym.span, `Unknown area "${sym.area}" in expect_diff.must_modify.`));
    } else if (!areaHasSymbol(areaEnv, sym.symbol)) {
      diags.push(
        makeDiagnostic(
          'E703',
          file,
          sym.span,
          `Symbol "${sym.area}::${sym.symbol}" in expect_diff.must_modify does not exist${baseProgram !== undefined ? ' in base' : ''}.`,
        ),
      );
    }
  }

  for (const sym of task.expectDiff.mustAdd) {
    if (!headProgram.areas.has(sym.area)) {
      diags.push(makeDiagnostic('E703', file, sym.span, `Unknown area "${sym.area}" in expect_diff.must_add.`));
    }
  }

  for (const sym of task.expectDiff.mustReuse) {
    const headArea = headProgram.areas.get(sym.area);
    if (headArea === undefined) {
      diags.push(makeDiagnostic('E703', file, sym.span, `Unknown area "${sym.area}" in expect_diff.must_reuse.`));
    } else if (!areaHasSymbol(headArea, sym.symbol)) {
      diags.push(
        makeDiagnostic('E703', file, sym.span, `Symbol "${sym.area}::${sym.symbol}" in expect_diff.must_reuse does not exist in HEAD.`),
      );
    }
  }

  for (const sym of task.expectDiff.allowWeaken) {
    const areaEnv = baseProgram?.areas.get(sym.area) ?? headProgram.areas.get(sym.area);
    if (areaEnv === undefined || !areaHasSymbol(areaEnv, sym.symbol)) {
      diags.push(makeDiagnostic('E703', file, sym.span, `Unknown symbol "${sym.area}::${sym.symbol}" in expect_diff.allow_weaken.`));
    }
  }

  if (task.verify.areas !== undefined) {
    for (const areaName of task.verify.areas) {
      if (!headProgram.areas.has(areaName)) {
        diags.push(makeDiagnostic('E703', file, task.verify.span ?? task.span, `Unknown area "${areaName}" in verify.areas.`));
      }
    }
  }

  return diags;
}
