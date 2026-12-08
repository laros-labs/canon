import type { ExampleDecl, SpecFile } from '../ast.ts';
import { checkProgram } from '../checker.ts';
import type { CanonConfig } from '../config.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../diagnostics.ts';
import type { AreaEnv, CheckedFileInput, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { parse } from '../parser.ts';
import { exampleUsesExternalBindsFn, verifySingleExample } from '../runtime/examples.ts';
import type { SourceFileInput } from '../target.ts';
import { buildCanonicalTraceFromExample } from './repro-trace.ts';
import type { ReproEntry, TaskContractFile } from './types.ts';

export { buildCanonicalTraceFromExample };

/** Transplants a HEAD `ExampleDecl` and its missing cross-area `use` imports into parsed `baseSpecFiles`. */
export function transplantHeadExampleIntoBase(
  entryArea: string,
  exampleName: string,
  headArea: AreaEnv,
  headExampleAst: ExampleDecl,
  baseSpecFiles: readonly SourceFileInput[],
): {
  readonly transplanted: boolean;
  readonly targetFile?: string;
  readonly inputs: readonly CheckedFileInput[];
} {
  const parsedList: { readonly file: string; readonly ast: SpecFile }[] = [];
  const baseAreaNames = new Set<string>();
  for (const bf of baseSpecFiles) {
    const parsed = parse(bf.content, bf.path);
    if (parsed.ast === null) continue;
    parsedList.push({ file: bf.path, ast: parsed.ast });
    baseAreaNames.add(parsed.ast.area.name.name);
  }

  const inputs: CheckedFileInput[] = [];
  let transplanted = false;
  let targetFile: string | undefined;
  for (const item of parsedList) {
    if (item.ast.area.name.name === entryArea) {
      transplanted = true;
      targetFile = item.file;
      const existingPairs = new Set<string>();
      for (const bu of item.ast.uses) {
        for (const sym of bu.symbols) existingPairs.add(`${bu.area.name}::${sym.name}`);
      }
      const mergedUses = [...item.ast.uses];
      for (const hu of headArea.spec.uses) {
        if (!baseAreaNames.has(hu.area.name)) continue;
        const missing = hu.symbols.filter((s) => !existingPairs.has(`${hu.area.name}::${s.name}`));
        if (missing.length === 0) continue;
        for (const s of missing) existingPairs.add(`${hu.area.name}::${s.name}`);
        mergedUses.push({ ...hu, symbols: missing, braced: hu.braced || missing.length > 1 });
      }
      const filteredDecls = item.ast.decls.filter(
        (d) => !(d.kind === 'ExampleDecl' && d.name.value === exampleName),
      );
      inputs.push({
        file: item.file,
        ast: { ...item.ast, uses: mergedUses, decls: [...filteredDecls, headExampleAst] },
      });
    } else {
      inputs.push({ file: item.file, ast: item.ast });
    }
  }

  return { transplanted, ...(targetFile !== undefined ? { targetFile } : {}), inputs };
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
    if (entry.target.kind === 'spec') {
      runSingleSpecRepro(entry, headProgram, baseSpecFiles, taskFile, diags, options);
    }
  }
  return diags;
}

function runSingleSpecRepro(
  entry: ReproEntry,
  headProgram: ProgramEnv,
  baseSpecFiles: readonly SourceFileInput[],
  taskFile: string,
  diags: Diagnostic[],
  options?: { readonly deferExternalBinds?: boolean; readonly draft?: boolean },
): void {
  const draft = options?.draft === true;
  const headArea = headProgram.areas.get(entry.area);
  const headExampleAst = headArea?.spec.decls.find(
    (d): d is ExampleDecl => d.kind === 'ExampleDecl' && d.name.value === entry.exampleName,
  );
  if (headArea === undefined || headExampleAst === undefined) {
    diags.push(makeDiagnostic('E703', taskFile, entry.span,
      `Repro example ${entry.area}::"${entry.exampleName}" not found in HEAD.`, { area: entry.area }));
    return;
  }

  const headIr = getOrLowerArea(headArea, headProgram);
  const headIrEx = headIr.examples.find((e) => e.name === entry.exampleName);
  if (headIrEx === undefined) {
    diags.push(makeDiagnostic('E708', headArea.file, headExampleAst.span,
      `Repro example "${entry.exampleName}" could not be lowered on HEAD.`, { area: entry.area }));
    return;
  }
  if (options?.deferExternalBinds === true && exampleUsesExternalBindsFn(headIrEx, headIr, headProgram)) {
    return;
  }

  const headExDiags: Diagnostic[] = [];
  const traceRes = verifySingleExample(headIrEx, headIr, headArea, headProgram, headExDiags, undefined, { draft });
  if (traceRes.skippedW411) {
    diags.push(makeDiagnostic('E708', headArea.file, headExampleAst.span,
      `Repro example ${entry.area}::"${entry.exampleName}" calls external "binds fn" and cannot be verified in pure spec-only mode.`,
      { area: entry.area }));
    return;
  }
  if (!traceRes.ok || headExDiags.some((d) => d.severity === 'error')) {
    const detail = headExDiags.map((d) => d.message).join('; ') || 'example failed';
    diags.push(makeDiagnostic('E708', headArea.file, headExampleAst.span,
      `Repro example ${entry.area}::"${entry.exampleName}" fails on HEAD: ${detail}`,
      { area: entry.area }));
    return;
  }

  const tx = transplantHeadExampleIntoBase(entry.area, entry.exampleName, headArea, headExampleAst, baseSpecFiles);
  if (!tx.transplanted) return;
  const baseRes = checkProgram(tx.inputs, { draft });
  const hasStaticError = baseRes.diagnostics.some(
    (d) => d.severity === 'error' && !d.code.startsWith('E4') && (d.area === entry.area || d.file === tx.targetFile),
  );
  let baseFailed = hasStaticError;
  if (!baseFailed) {
    const baseArea = baseRes.program.areas.get(entry.area);
    const baseIr = baseArea !== undefined ? getOrLowerArea(baseArea, baseRes.program) : undefined;
    const baseIrEx = baseIr?.examples.find((e) => e.name === entry.exampleName);
    if (baseArea === undefined || baseIr === undefined || baseIrEx === undefined) {
      baseFailed = true;
    } else {
      const baseExDiags: Diagnostic[] = [];
      const baseTrace = verifySingleExample(baseIrEx, baseIr, baseArea, baseRes.program, baseExDiags, undefined, { draft });
      baseFailed = !baseTrace.ok || baseExDiags.some((d) => d.severity === 'error');
    }
  }
  if (!baseFailed) {
    diags.push(makeDiagnostic('E707', taskFile, entry.span,
      `Repro example ${entry.area}::"${entry.exampleName}" already passes on base (expected failure on base, pass on HEAD).`,
      { area: entry.area }));
  }
}

export function makeZeroReproSpan() {
  return makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
}
