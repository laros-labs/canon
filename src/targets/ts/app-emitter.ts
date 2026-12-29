import { validateTsAppBigintTypes } from '../../core/app-codec.ts';
import { DEFAULT_TS_APP_FILE_SUFFIX, type TsFamilyCodegenConfig } from '../../core/config-codegen.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { IrExpr, IrProgram } from '../../core/ir/types.ts';
import type { IrView } from '../../core/ir/types-v010.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { collectReferencedIdents } from './codegen/context.ts';
import { emitPreambleCompare } from './codegen/preamble-compare.ts';
import { emitPreambleCore, emitPreambleHelpers } from './codegen/preamble.ts';
import { emitAppCodecDecls as emitAppWireDecls } from './codegen/app-codec-decls.ts';
import { buildCodecHelperBlocks, emitAppContracts, type NamedHelperBlock } from './codegen/app-contracts.ts';
import { emitTsConstDecls, emitTsCrossAreaViewDecls, emitTsViewDecls } from './codegen/const-view-emit.ts';
import { resolveInlineAreaSurface, resolveInlineEmittedAreas } from './codegen/app-inline-surface.ts';
import { emitTsAppProgram, treeShakeInternalBlocks } from './codegen/app-modular.ts';
import { splitOracleStatefulBlocksSafe } from './codegen/app-rewrite.ts';
import { buildTsAppRuntime } from './codegen/app-runtime.ts';
import { METIOR_TYPE_IMPORT_LINE, METIOR_VALUE_IMPORT_LINE } from './codegen/metior-runtime.ts';
import { buildSharedTemporalHelperBlocks } from './shared/temporal.ts';

/** Splits top-level declarations using lexer-aware scanning (`splitOracleStatefulBlocksSafe`). */
function splitOracleStatefulBlocks(lines: readonly string[]): {
  readonly keepLines: readonly string[];
  readonly fnBlocks: readonly NamedHelperBlock[];
} {
  return splitOracleStatefulBlocksSafe(lines);
}

function collectCrossAreaViewsForInline(
  area: AreaEnv,
  program: ProgramEnv,
  irProgram: IrProgram,
  localViews: readonly IrView[] | undefined,
): { readonly keys: ReadonlySet<string>; readonly entries: readonly { readonly view: IrView; readonly includeFnProject: boolean }[] } {
  const keys = new Set<string>();
  const called = new Set<string>();
  const entries: { readonly view: IrView; readonly includeFnProject: boolean }[] = [];
  if (localViews === undefined || localViews.length === 0) return { keys, entries };

  const lookupCrossView = (aName: string, vName: string): IrView | undefined => {
    if (aName === area.areaName) return undefined;
    return irProgram.areas.get(aName)?.views?.find(v => v.name === vName);
  };
  const visitType = (t: SemType): void => {
    const u = unwrapType(t);
    if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'interval') {
      visitType(u.elem);
    } else if (u.kind === 'map') {
      visitType(u.key);
      visitType(u.value);
    } else if (u.kind === 'tuple') {
      for (const et of u.elems) visitType(et);
    } else if (u.kind === 'result') {
      visitType(u.ok);
      visitType(u.err);
    } else if (u.kind === 'record') {
      if (u.area !== undefined && u.name !== undefined && u.area !== area.areaName) {
        const cv = lookupCrossView(u.area, u.name);
        if (cv !== undefined) {
          const k = `${u.area}::${u.name}`;
          if (!keys.has(k)) {
            keys.add(k);
            for (const cl of cv.clauses) {
              if (cl.kind === 'drop') continue;
              visitType(cl.kind === 'keep' ? cl.type : cl.kind === 'redact' ? cl.outType : cl.type);
            }
            entries.push({ view: cv, includeFnProject: false });
          }
          return;
        }
      }
      for (const ft of u.fields.values()) visitType(ft);
    }
  };
  const visitExpr = (e: IrExpr): void => {
    switch (e.kind) {
      case 'call':
        if (e.target.kind === 'unresolved') {
          const vn = e.target.name.startsWith('project_') ? e.target.name.slice('project_'.length) : e.target.name;
          const an = e.target.area ?? area.importedTypes.get(vn)?.area;
          if (an !== undefined && an !== area.areaName && program.areas.get(an)?.views?.has(vn)) {
            called.add(`${an}::${vn}`);
          }
        }
        for (const a of e.args) visitExpr(a);
        return;
      case 'field':
      case 'tuple_proj':
        visitExpr(e.target);
        return;
      case 'unary':
        visitExpr(e.operand);
        return;
      case 'binary':
        visitExpr(e.left);
        visitExpr(e.right);
        return;
      case 'if':
        visitExpr(e.cond);
        visitExpr(e.thenExpr);
        visitExpr(e.elseExpr);
        return;
      case 'paren':
        visitExpr(e.inner);
        return;
      case 'labeled':
        visitExpr(e.expr);
        return;
      case 'builtin':
        for (const a of e.args) visitExpr(a);
        return;
      case 'let':
        visitExpr(e.value);
        visitExpr(e.body);
        return;
      case 'match':
        visitExpr(e.scrutinee);
        for (const a of e.arms) visitExpr(a.expr);
        return;
      case 'list_lit':
      case 'set_lit':
      case 'tuple_lit':
        for (const el of e.elements) visitExpr(el);
        return;
      case 'record_lit':
        for (const f of e.fields) visitExpr(f.value);
        return;
      case 'record_update':
        visitExpr(e.target);
        for (const f of e.fields) visitExpr(f.value);
        return;
      case 'map_of':
        for (const entry of e.entries) {
          visitExpr(entry.key);
          visitExpr(entry.value);
        }
        if (e.comp !== undefined) {
          visitExpr(e.comp.key);
          visitExpr(e.comp.value);
          visitExpr(e.comp.iter);
          if (e.comp.where !== undefined) visitExpr(e.comp.where);
        }
        return;
      case 'set_comp':
      case 'list_comp':
        visitExpr(e.expr);
        visitExpr(e.iter);
        if (e.where !== undefined) visitExpr(e.where);
        return;
      case 'closure':
        visitExpr(e.roots);
        visitExpr(e.step);
        return;
      case 'terminal':
        visitExpr(e.start);
        visitExpr(e.step);
        return;
      case 'join_over':
      case 'quantified':
        visitExpr(e.iter);
        visitExpr(e.body);
        return;
      case 'combinator':
        visitExpr(e.list);
        if (e.init !== undefined) visitExpr(e.init);
        visitExpr(e.body);
        if (e.sortKeys !== undefined) {
          for (const sk of e.sortKeys) visitExpr(sk.expr);
        }
        return;
      case 'unit':
      case 'bool':
      case 'int':
      case 'decimal':
      case 'string':
      case 'none':
      case 'local':
      case 'self':
      case 'state_field':
      case 'unchanged_all':
      case 'ctor_ref':
      case 'type_ref':
      case 'unresolved':
      case 'hole':
        return;
      default: {
        const _exhaustive: never = e;
        void _exhaustive;
      }
    }
  };
  for (const v of localViews) {
    for (const cl of v.clauses) {
      if (cl.kind === 'drop') continue;
      visitType(cl.kind === 'keep' ? cl.type : cl.kind === 'redact' ? cl.outType : cl.type);
      if (cl.kind === 'compute') visitExpr(cl.expr);
      else if (cl.kind === 'redact') {
        visitExpr(cl.whenExpr);
        visitExpr(cl.thenExpr);
        visitExpr(cl.elseExpr);
      }
    }
  }
  return { keys, entries: entries.map(e => ({ view: e.view, includeFnProject: called.has(`${e.view.area}::${e.view.name}`) })) };
}

/** Generates standalone, zero-test-dependency TypeScript application contracts, decisions, and state transitions. */
export function generateTsAppCode(
  area: AreaEnv,
  program: ProgramEnv,
  manifestCodec?: CodecOptions,
  functionCase: 'snake' | 'camel' = 'snake',
  tsAppCfg?: TsFamilyCodegenConfig,
): string {
  validateTsAppBigintTypes(program, tsAppCfg);
  const {
    irProgram,
    irArea,
    tables,
    orderedTypes,
    oracleTsNameByKey,
    wireCtx,
    oracleCtx,
    localAtoms,
    localEntities,
    meta,
    pubSurface,
    isFiltered,
    includeStatefulPublic,
    allowedRules,
    reservedPublicNames,
    companions,
    shouldEmitType,
  } = resolveInlineAreaSurface(area, program, manifestCodec, tsAppCfg);

  const crossViews = collectCrossAreaViewsForInline(area, program, irProgram, irArea.views);
  const codecOut = emitAppWireDecls(orderedTypes, wireCtx, oracleCtx, oracleTsNameByKey, meta, area.areaName, {
    ...(isFiltered ? { shouldEmitType } : {}),
    companionNames: companions,
    ...(crossViews.keys.size > 0 ? { skipCrossAreaViewKeys: crossViews.keys } : {}),
  });
  const contractLines: string[] = [];
  emitAppContracts(
    contractLines,
    area.areaName,
    includeStatefulPublic ? irArea.actions : [],
    includeStatefulPublic ? irArea.queries : [],
    wireCtx,
    meta,
    isFiltered,
  );
  const rtOut = buildTsAppRuntime(
    area,
    program,
    irArea,
    tables,
    wireCtx,
    oracleCtx,
    localAtoms,
    localEntities,
    meta,
    reservedPublicNames,
    functionCase,
    allowedRules,
    includeStatefulPublic,
    isFiltered ? pubSurface.pubTypes : undefined,
  );
  const typeSplit = splitOracleStatefulBlocks(rtOut.oracleTypeLines);
  const stateSplit = splitOracleStatefulBlocks(rtOut.statefulInternalLines);

  const constLines = emitTsConstDecls(irArea.consts, wireCtx, allowedRules, meta, meta.areaCodec);
  const crossViewLines = emitTsCrossAreaViewDecls(crossViews.entries, wireCtx, oracleCtx, meta, meta.areaCodec);
  const viewLines = [
    ...crossViewLines,
    ...emitTsViewDecls(irArea.views, wireCtx, functionCase, isFiltered ? pubSurface.pubTypes : undefined, {
      oracleCtx,
      meta,
      baseOpts: meta.areaCodec,
    }),
  ];

  const rootLines = [
    ...codecOut.publicLines,
    ...contractLines,
    ...constLines,
    ...viewLines,
    ...rtOut.publicRuntimeLines,
    ...typeSplit.keepLines,
    ...stateSplit.keepLines,
  ];
  const allBlocks: NamedHelperBlock[] = [
    ...buildCodecHelperBlocks(),
    ...buildSharedTemporalHelperBlocks(),
    ...codecOut.internalCodecBlocks,
    ...typeSplit.fnBlocks,
    ...rtOut.internalFnBlocks,
    ...[...(oracleCtx.refinementHelpers?.values() ?? [])],
    ...stateSplit.fnBlocks,
  ];
  const keptHelpers = treeShakeInternalBlocks(rootLines.join('\n'), allBlocks);

  const bodyNoHelpers = [
    '// Generated by Canon — Application Contracts, Pure Decisions, and State Transitions (do not edit).',
    '',
    ...typeSplit.keepLines,
    ...stateSplit.keepLines,
    ...codecOut.publicLines,
    ...contractLines,
    ...constLines,
    ...viewLines,
    ...rtOut.publicRuntimeLines,
    ...keptHelpers,
  ];
  const stateHelpers = rtOut.emitStatefulHelpersForIdents(collectReferencedIdents(bodyNoHelpers.join('\n')));
  const bodyLines = [...bodyNoHelpers, ...stateHelpers];

  const decimalRuntime = tsAppCfg?.decimal_runtime ?? 'builtin';
  const preambleLines: string[] = [];
  emitPreambleCore(preambleLines);
  emitPreambleCompare(preambleLines, decimalRuntime);
  emitPreambleHelpers(preambleLines, collectReferencedIdents(bodyLines.join('\n')), decimalRuntime);
  const fullPreamble = preambleLines.join('\n');
  const metiorImports: string[] = [];
  if (decimalRuntime === 'metior') {
    if (/\bDec\b/.test(bodyLines.join('\n') + '\n' + fullPreamble)) metiorImports.push(METIOR_TYPE_IMPORT_LINE);
    if (/\b(toDec|formatDec|_mAdd|_mSub|_mMul|_mNeg|_mAbs|_mCmp|_mRatio|_mRound)\b/.test(fullPreamble)) {
      metiorImports.push(METIOR_VALUE_IMPORT_LINE);
    }
    if (metiorImports.length > 0) metiorImports.push('');
  }

  return [bodyLines[0]!, bodyLines[1]!, ...metiorImports, ...preambleLines, ...bodyLines.slice(2)].join('\n');
}

/** Built-in Canon emitter producing zero-test-dependency TypeScript application contracts (`ts-app`). */
export const tsAppEmitter: CanonEmitter = {
  id: 'ts-app',
  aliases: ['ts-contract', 'ts-contracts', 'typescript-app'],
  description: 'TypeScript application contracts, strict wire decoders, pure decisions, and immutable state transitions',
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    const manifestCodec = options?.codec as CodecOptions | undefined;
    const codegenCfg = options?.codegen as TsFamilyCodegenConfig | undefined;
    validateTsAppBigintTypes(program, codegenCfg);
    const fallbackOutDir = typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '';
    const skipRuntimeShake = options?.skipRuntimeShake === true;
    const ensureCanonResultForRoots = options?.ensureCanonResultForRoots as ReadonlySet<string> | undefined;
    if (codegenCfg !== undefined && codegenCfg.runtime !== 'inline') {
      return emitTsAppProgram(program, manifestCodec, codegenCfg, fallbackOutDir, skipRuntimeShake, ensureCanonResultForRoots);
    }
    const fnCase = codegenCfg?.function_case ?? 'snake';
    const defaultDir = codegenCfg?.out_dir ?? fallbackOutDir;
    const inlineAreas = resolveInlineEmittedAreas(program, codegenCfg);
    return inlineAreas.map(area => {
      const dir = codegenCfg?.areas?.[area.areaName] ?? defaultDir;
      const file = `${area.areaName}.contract${codegenCfg?.file_suffix ?? DEFAULT_TS_APP_FILE_SUFFIX}`;
      return {
        path: dir.length > 0 ? `${dir}/${file}` : file,
        content: generateTsAppCode(area, program, manifestCodec, fnCase, codegenCfg),
      };
    });
  },
};
