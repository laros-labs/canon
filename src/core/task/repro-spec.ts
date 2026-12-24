/**
 * Spec example transplantation and baseline repro verification (`E703`/`E707`/`E708`).
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { ExampleDecl, SpecFile } from '../ast.ts';
import { taskReproKindValid } from '../canon_core.rules.canon.ts';
import { checkProgram } from '../checker.ts';
import type { CanonConfig } from '../config.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, type AreaEnv, type CheckedFileInput, type ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { parse } from '../parser.ts';
import { exampleUsesExternalBindsFn, verifySingleExample } from '../runtime/examples.ts';
import type { SourceFileInput } from '../target.ts';
import type { ReproExampleEntry, TaskContractFile } from './types.ts';

/** Adds missing cross-area `use` imports from HEAD into a base spec AST when transplanting a declaration. */
export function mergeMissingHeadUses(baseUses: SpecFile['uses'], headArea: AreaEnv, baseAreaNames: ReadonlySet<string>): SpecFile['uses'] {
  const existingPairs = new Set<string>();
  for (const bu of baseUses) for (const sym of bu.symbols) existingPairs.add(`${bu.area.name}::${sym.name}`);
  const mergedUses = [...baseUses];
  for (const hu of headArea.spec.uses) {
    if (!baseAreaNames.has(hu.area.name)) continue;
    const missing = hu.symbols.filter(s => !existingPairs.has(`${hu.area.name}::${s.name}`));
    if (missing.length === 0) continue;
    for (const s of missing) existingPairs.add(`${hu.area.name}::${s.name}`);
    mergedUses.push({ ...hu, symbols: missing, braced: hu.braced || missing.length > 1 });
  }
  return mergedUses;
}

/** Transplants a HEAD `ExampleDecl` and its missing cross-area `use` imports into parsed `baseSpecFiles`, isolating it from unrelated base examples. */
export function transplantHeadExampleIntoBase(
  entryArea: string,
  _exampleName: string,
  headArea: AreaEnv,
  headExampleAst: ExampleDecl,
  baseSpecFiles: readonly SourceFileInput[],
): {
  readonly transplanted: boolean;
  readonly targetFile?: string;
  readonly inputs: readonly CheckedFileInput[];
  readonly baseOnlyInputs: readonly CheckedFileInput[];
  readonly baseParseDiagnostics: readonly Diagnostic[];
} {
  const parsedList: { readonly file: string; readonly ast: SpecFile }[] = [];
  const baseAreaNames = new Set<string>();
  const baseParseDiagnostics: Diagnostic[] = [];
  for (const bf of baseSpecFiles) {
    const parsed = parse(bf.content, bf.path);
    baseParseDiagnostics.push(...parsed.diagnostics);
    if (parsed.ast === null) continue;
    parsedList.push({ file: bf.path, ast: parsed.ast });
    baseAreaNames.add(parsed.ast.area.name.name);
  }

  const inputs: CheckedFileInput[] = [];
  const baseOnlyInputs: CheckedFileInput[] = [];
  let transplanted = false;
  let targetFile: string | undefined;
  for (const item of parsedList) {
    const declsNoExamples = item.ast.decls.filter(d => d.kind !== 'ExampleDecl');
    baseOnlyInputs.push({ file: item.file, ast: { ...item.ast, decls: declsNoExamples } });
    if (item.ast.area.name.name === entryArea && !item.ast.area.isFragment) {
      transplanted = true;
      targetFile = item.file;
      const mergedUses = mergeMissingHeadUses(item.ast.uses, headArea, baseAreaNames);
      inputs.push({ file: item.file, ast: { ...item.ast, uses: mergedUses, decls: [...declsNoExamples, headExampleAst] } });
    } else {
      inputs.push({ file: item.file, ast: { ...item.ast, decls: declsNoExamples } });
    }
  }

  return { transplanted, ...(targetFile !== undefined ? { targetFile } : {}), inputs, baseOnlyInputs, baseParseDiagnostics };
}

export type EvaluatedBaseReproResult =
  | { readonly kind: 'baseline_error'; readonly diagnostic: Diagnostic }
  | { readonly kind: 'example_static_fail' }
  | {
      readonly kind: 'ready';
      readonly program: ProgramEnv;
      readonly area: AreaEnv;
      readonly irArea: ReturnType<typeof getOrLowerArea>;
      readonly irEx: ReturnType<typeof getOrLowerArea>['examples'][number];
    };

/** Evaluates isolated transplanted `entry` against `baseSpecFiles`, surfacing baseline parse/check failures as `E703`. */
export function evaluateTransplantedBaseRepro(params: {
  readonly entry: ReproExampleEntry;
  readonly headArea: AreaEnv;
  readonly headExampleAst: ExampleDecl;
  readonly baseSpecFiles: readonly SourceFileInput[];
  readonly baseSha: string;
  readonly taskFile: string;
  readonly draft?: boolean;
}): EvaluatedBaseReproResult {
  const { entry, headArea, headExampleAst, baseSpecFiles, baseSha, taskFile, draft } = params;
  const shortSha = baseSha.slice(0, 7);
  if (baseSpecFiles.length === 0) {
    return {
      kind: 'baseline_error',
      diagnostic: makeDiagnostic(
        'E703',
        taskFile,
        entry.span,
        `Baseline specs at "${shortSha}" are unavailable for repro ${entry.area}::"${entry.exampleName}".`,
        { area: entry.area },
      ),
    };
  }
  const tx = transplantHeadExampleIntoBase(entry.area, entry.exampleName, headArea, headExampleAst, baseSpecFiles);
  const parseErrs = tx.baseParseDiagnostics.filter(d => d.severity === 'error');
  if (parseErrs.length > 0) {
    return {
      kind: 'baseline_error',
      diagnostic: makeDiagnostic(
        'E703',
        taskFile,
        entry.span,
        `Baseline spec parse error at "${shortSha}" prevents evaluating repro ${entry.area}::"${entry.exampleName}": ${parseErrs.map(d => d.message).join('; ')}`,
        { area: entry.area },
      ),
    };
  }
  const baseOnly = checkProgram(tx.baseOnlyInputs, { draft });
  const baseStaticErrs = baseOnly.diagnostics.filter(d => d.severity === 'error' && !d.code.startsWith('E4'));
  if (baseStaticErrs.length > 0) {
    return {
      kind: 'baseline_error',
      diagnostic: makeDiagnostic(
        'E703',
        taskFile,
        entry.span,
        `Baseline spec check error at "${shortSha}" prevents evaluating repro ${entry.area}::"${entry.exampleName}": ${baseStaticErrs.map(d => d.message).join('; ')}`,
        { area: entry.area },
      ),
    };
  }
  if (!tx.transplanted) return { kind: 'example_static_fail' };
  const txChecked = checkProgram(tx.inputs, { draft });
  if (
    txChecked.diagnostics.some(
      d => d.severity === 'error' && !d.code.startsWith('E4') && (d.area === entry.area || d.file === tx.targetFile),
    )
  ) {
    return { kind: 'example_static_fail' };
  }
  const baseArea = txChecked.program.areas.get(entry.area);
  const baseIr = baseArea !== undefined ? getOrLowerArea(baseArea, txChecked.program) : undefined;
  const baseIrEx = baseIr?.examples.find(e => e.name === entry.exampleName);
  if (baseArea === undefined || baseIr === undefined || baseIrEx === undefined) return { kind: 'example_static_fail' };
  return { kind: 'ready', program: txChecked.program, area: baseArea, irArea: baseIr, irEx: baseIrEx };
}

/** Verifies all `repro { ... on spec }` entries in `contract` (`E707` / `E708`). */
export function verifySpecReproEntries(
  contract: TaskContractFile,
  headProgram: ProgramEnv,
  baseSpecFiles: readonly SourceFileInput[],
  _config?: CanonConfig,
  taskFile = '.canon/task.canon',
  options?: { readonly deferExternalBinds?: boolean; readonly draft?: boolean },
): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  for (const entry of contract.repro) {
    const isLaw = entry.kind === 'law';
    if (!taskReproKindValid(!isLaw, isLaw, isLaw && entry.witnessPath.length > 0)) continue;
    if (!isLaw && entry.target.kind === 'spec') runSingleSpecRepro(entry, headProgram, baseSpecFiles, taskFile, diags, options);
  }
  return diags;
}

function runSingleSpecRepro(
  entry: ReproExampleEntry,
  headProgram: ProgramEnv,
  baseSpecFiles: readonly SourceFileInput[],
  taskFile: string,
  diags: Diagnostic[],
  options?: { readonly deferExternalBinds?: boolean; readonly draft?: boolean },
): void {
  const draft = options?.draft === true;
  const headArea = headProgram.areas.get(entry.area);
  const headExampleAst = headArea?.spec.decls.find((d): d is ExampleDecl => d.kind === 'ExampleDecl' && d.name.value === entry.exampleName);
  if (headArea === undefined || headExampleAst === undefined) {
    diags.push(
      makeDiagnostic('E703', taskFile, entry.span, `Repro example ${entry.area}::"${entry.exampleName}" not found in HEAD.`, {
        area: entry.area,
      }),
    );
    return;
  }

  const headExFile = fileForSpan(headArea, headExampleAst.span);
  const headIr = getOrLowerArea(headArea, headProgram);
  const headIrEx = headIr.examples.find(e => e.name === entry.exampleName);
  if (headIrEx === undefined) {
    diags.push(
      makeDiagnostic('E708', headExFile, headExampleAst.span, `Repro example "${entry.exampleName}" could not be lowered on HEAD.`, {
        area: entry.area,
      }),
    );
    return;
  }
  if (options?.deferExternalBinds === true && exampleUsesExternalBindsFn(headIrEx, headIr, headProgram)) {
    return;
  }

  const headExDiags: Diagnostic[] = [];
  const traceRes = verifySingleExample(headIrEx, headIr, headArea, headProgram, headExDiags, undefined, { draft });
  if (traceRes.skippedW411) {
    diags.push(
      makeDiagnostic(
        'E708',
        headExFile,
        headExampleAst.span,
        `Repro example ${entry.area}::"${entry.exampleName}" calls external "binds fn" and cannot be verified in pure spec-only mode.`,
        { area: entry.area },
      ),
    );
    return;
  }
  if (!traceRes.ok || headExDiags.some(d => d.severity === 'error')) {
    const detail = headExDiags.map(d => d.message).join('; ') || 'example failed';
    diags.push(
      makeDiagnostic(
        'E708',
        headExFile,
        headExampleAst.span,
        `Repro example ${entry.area}::"${entry.exampleName}" fails on HEAD: ${detail}`,
        { area: entry.area },
      ),
    );
    return;
  }

  const baseEval = evaluateTransplantedBaseRepro({ entry, headArea, headExampleAst, baseSpecFiles, baseSha: 'base', taskFile, draft });
  if (baseEval.kind === 'baseline_error') {
    diags.push(baseEval.diagnostic);
    return;
  }
  let baseFailed = baseEval.kind === 'example_static_fail';
  if (baseEval.kind === 'ready') {
    const baseExDiags: Diagnostic[] = [];
    const baseTrace = verifySingleExample(baseEval.irEx, baseEval.irArea, baseEval.area, baseEval.program, baseExDiags, undefined, {
      draft,
    });
    baseFailed = !baseTrace.ok || baseExDiags.some(d => d.severity === 'error');
  }
  if (!baseFailed) {
    diags.push(
      makeDiagnostic(
        'E707',
        taskFile,
        entry.span,
        `Repro example ${entry.area}::"${entry.exampleName}" already passes on base (expected failure on base, pass on HEAD).`,
        { area: entry.area },
      ),
    );
  }
}
