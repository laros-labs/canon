import type { ExampleDecl, SpecFile } from '../ast.ts';
import { checkProgram } from '../checker.ts';
import type { CanonConfig } from '../config.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../diagnostics.ts';
import type { AreaEnv, CheckedFileInput, ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue } from '../eval/enumerate.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { isExternalCallAbort, type CanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrExample } from '../ir/types.ts';
import { parse } from '../parser.ts';
import { exampleUsesExternalBindsFn, verifySingleExample } from '../runtime/examples.ts';
import {
  cloneRuntimeState,
  createRuntimeInitialState,
  evalIrCreateExpr,
  validatePostState,
} from '../runtime/state.ts';
import { runRuntimeAction, stepRuntimeQuery } from '../runtime/step.ts';
import { makeStateReaderHooks } from '../runtime/types.ts';
import type { CanonicalTrace, CanonicalTraceStep } from '../runtime/witness-replay.ts';
import type { SourceFileInput } from '../target.ts';
import { unwrapType, type SemType } from '../types.ts';
import { canonValueToTraceWire } from './repro-wire.ts';
import type { ReproEntry, TaskContractFile } from './types.ts';

/**
 * Converts a HEAD `ExampleDecl` (`IrExample`) into a deterministic `CanonicalTrace`
 * for `on adapter("<id>")` replay against HEAD and cached `base` worktrees.
 */
export function buildCanonicalTraceFromExample(
  ex: IrExample,
  area: AreaEnv,
  program: ProgramEnv,
): { readonly ok: true; readonly trace: CanonicalTrace } | { readonly ok: false; readonly message: string } {
  const irArea = getOrLowerArea(area, program);
  const init = createRuntimeInitialState(area, program);
  if ('error' in init) return { ok: false, message: init.error.message };
  const state = cloneRuntimeState(init.state, true, true);
  const env = new Map<string, CanonValue>();
  const atomCursor = new Map<string, number>();
  let hasCustomInitial = false;

  for (const g of ex.givens) {
    const hooks = makeStateReaderHooks(state, area);
    if (g.kind === 'typed') {
      const u = unwrapType(g.type);
      if (u.kind === 'atom') {
        const idx = atomCursor.get(u.name) ?? 1;
        atomCursor.set(u.name, idx + 1);
        const list = state.atoms.get(u.name) ?? [];
        if (idx > list.length) return { ok: false, message: `Given exceeds atom bound for "${u.name}".` };
        if (g.fields !== undefined && g.fields.length > 0) {
          hasCustomInitial = true;
          const customFields = new Map(state.atomFields.get(u.name)?.get(idx) ?? []);
          for (const fInit of g.fields) {
            customFields.set(
              fInit.name,
              evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, u.fields.get(fInit.name)),
            );
          }
          state.atomFields.get(u.name)?.set(idx, customFields);
        }
        env.set(g.name, list[idx - 1]!);
      } else if (u.kind === 'entity') {
        hasCustomInitial = true;
        const pool = state.entities.get(u.name);
        if (pool === undefined || pool.live.size >= pool.bound) {
          return { ok: false, message: `Given exceeds entity bound for "${u.name}".` };
        }
        const id = pool.nextId++;
        const fields = new Map<string, CanonValue>();
        const initMap = new Map((g.fields ?? []).map((f) => [f.name, f] as const));
        for (const [fName, fInfo] of u.fields) {
          const fInit = initMap.get(fName);
          const fv =
            fInit !== undefined
              ? evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, fInfo.type)
              : defaultPlaceholderValue(fInfo.type, area, program, state);
          if (fv === null) return { ok: false, message: `Cannot initialize field "${fName}" of "${u.name}".` };
          fields.set(fName, fv);
        }
        pool.live.set(id, fields);
        env.set(g.name, { kind: 'handle', entityKind: u.name, id });
      } else {
        const v = defaultPlaceholderValue(g.type, area, program, state);
        if (v === null) return { ok: false, message: `Cannot synthesize given "${g.name}".` };
        env.set(g.name, v);
      }
    } else if (g.kind === 'create') {
      hasCustomInitial = true;
      const pool = state.entities.get(g.entityName);
      if (pool === undefined || pool.live.size >= pool.bound) {
        return { ok: false, message: `Given exceeds entity bound for "${g.entityName}".` };
      }
      const res = evalIrCreateExpr(g.entityName, g.fields, g.span, new Map(), env, irArea, area, program, state, hooks);
      if ('error' in res) return { ok: false, message: res.error };
      pool.live.set(res.instance.id, res.instance.fields);
      pool.nextId = res.instance.id + 1;
      env.set(g.name, { kind: 'handle', entityKind: res.instance.entityKind, id: res.instance.id });
    } else {
      env.set(g.name, evalIrExpr(g.value, env, irArea, area, program, undefined, 0, hooks));
    }
  }

  const validInit = validatePostState(state, area, program);
  if (!validInit.ok) return { ok: false, message: validInit.message };

  const initialEntities: Record<string, Record<string, Record<string, unknown>>> = {};
  const nextEntityIds: Record<string, number> = {};
  for (const [eName, pool] of state.entities) {
    nextEntityIds[eName] = pool.nextId;
    if (pool.live.size === 0) continue;
    const rows: Record<string, Record<string, unknown>> = {};
    const entSem = area.types.get(eName)?.semType;
    for (const [id, fMap] of pool.live) {
      const row: Record<string, unknown> = {};
      for (const [fn, fv] of fMap) {
        const ft = entSem?.kind === 'entity' ? entSem.fields.get(fn)?.type : undefined;
        row[fn] = canonValueToTraceWire(fv, ft);
      }
      rows[`${eName}#${id}`] = row;
    }
    initialEntities[eName] = rows;
  }

  let curState = state;
  const steps: CanonicalTraceStep[] = [];
  for (const stmt of ex.stmts) {
    const hooks = makeStateReaderHooks(curState, area);
    if (stmt.kind === 'let') {
      env.set(stmt.name, evalIrExpr(stmt.value, env, irArea, area, program, undefined, 0, hooks, stmt.declaredType));
    } else if (stmt.kind === 'step') {
      const targetArea = stmt.actionArea !== undefined ? (program.areas.get(stmt.actionArea) ?? area) : area;
      const callEntry = targetArea.callables.get(stmt.actionName) ?? area.callables.get(stmt.actionName);
      if (callEntry === undefined || (callEntry.kind !== 'action' && callEntry.kind !== 'query')) {
        return { ok: false, message: `Unknown step target "${stmt.actionName}".` };
      }
      let argVals: CanonValue[];
      try {
        argVals = stmt.args.map((a, i) =>
          evalIrExpr(a, env, irArea, area, program, undefined, 0, hooks, callEntry.params[i]?.type),
        );
      } catch (err) {
        if (isExternalCallAbort(err)) return { ok: false, message: 'Example calls external binds fn.' };
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
      const res =
        callEntry.kind === 'query'
          ? stepRuntimeQuery(callEntry, argVals, curState, area, program)
          : runRuntimeAction(callEntry, argVals, curState, area, program);
      if (res.status === 'error') return { ok: false, message: res.message };
      if (res.status === 'disabled') return { ok: false, message: `Step "${callEntry.name}" is disabled: ${res.detail}` };

      const fallible = callEntry.errorType.kind !== 'never';
      const outcomeVal: CanonValue = fallible
        ? res.status === 'ok'
          ? { kind: 'result', ok: true, value: res.value }
          : { kind: 'result', ok: false, value: res.error }
        : res.status === 'ok' ? res.value : res.error;
      if (stmt.bind !== undefined) {
        if (stmt.bind.kind === 'plain') env.set(stmt.bind.name, outcomeVal);
        else if (stmt.bind.kind === 'ok') {
          if (res.status === 'refused') return { ok: false, message: `Step "${callEntry.name}" refused.` };
          env.set(stmt.bind.name, res.value);
        } else {
          if (res.status === 'ok') return { ok: false, message: `Step "${callEntry.name}" unexpectedly succeeded.` };
          env.set(stmt.bind.name, res.error);
        }
      }

      const argsObj: Record<string, unknown> = {};
      callEntry.params.forEach((p, i) => {
        argsObj[p.name] = canonValueToTraceWire(argVals[i]!, p.type);
      });
      const resType: SemType = fallible
        ? { kind: 'result', ok: callEntry.returnType, err: callEntry.errorType }
        : callEntry.returnType;
      const expectedOutcome =
        callEntry.kind === 'query'
          ? { query: callEntry.name, result: canonValueToTraceWire(outcomeVal, resType) }
          : { action: callEntry.name, result: canonValueToTraceWire(outcomeVal, resType) };
      steps.push({
        kind: callEntry.kind,
        ...(callEntry.kind === 'query' ? { query: callEntry.name } : { action: callEntry.name }),
        args: argsObj,
        expectedOutcome,
      });
      curState = res.nextState;
    } else if (stmt.kind === 'expect') {
      const checkRes = evalIrExpr(stmt.expr, env, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
      if (checkRes.kind !== 'bool' || !checkRes.value) {
        return { ok: false, message: `Example "${ex.name}" assertion failed on HEAD.` };
      }
    }
  }

  return {
    ok: true,
    trace: {
      area: area.areaName,
      ...(hasCustomInitial ? { initialState: { entities: initialEntities, nextEntityIds } } : {}),
      steps,
    },
  };
}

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
  options?: { readonly deferExternalBinds?: boolean },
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
  options?: { readonly deferExternalBinds?: boolean },
): void {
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
  const traceRes = verifySingleExample(headIrEx, headIr, headArea, headProgram, headExDiags);
  if (traceRes.skippedW411) {
    diags.push(makeDiagnostic('E708', headArea.file, headExampleAst.span,
      `Repro example ${entry.area}::"${entry.exampleName}" calls external "binds fn" and cannot be verified in pure spec-only mode.`,
      { area: entry.area }));
    return;
  }
  if (headExDiags.some((d) => d.severity === 'error')) {
    diags.push(makeDiagnostic('E708', headArea.file, headExampleAst.span,
      `Repro example ${entry.area}::"${entry.exampleName}" fails on HEAD: ${headExDiags.map((d) => d.message).join('; ')}`,
      { area: entry.area }));
    return;
  }

  const tx = transplantHeadExampleIntoBase(entry.area, entry.exampleName, headArea, headExampleAst, baseSpecFiles);
  if (!tx.transplanted) return;
  const baseRes = checkProgram(tx.inputs);
  const baseFailed = baseRes.diagnostics.some(
    (d) => d.severity === 'error' && (d.area === entry.area || d.file === tx.targetFile),
  );
  if (!baseFailed) {
    diags.push(makeDiagnostic('E707', taskFile, entry.span,
      `Repro example ${entry.area}::"${entry.exampleName}" already passes on base (expected failure on base, pass on HEAD).`,
      { area: entry.area }));
  }
}

export function makeZeroReproSpan() {
  return makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });
}
