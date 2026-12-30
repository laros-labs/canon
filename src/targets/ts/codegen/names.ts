import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { buildNameTables as buildCoreNameTables, sanitizeIdent, typeKey, type NameTables } from '../../../core/ir/name-tables.ts';
import type { IrArea } from '../../../core/ir/types.ts';
import type { SemType } from '../../../core/types.ts';

export {
  callableKey,
  sanitizeIdent,
  typeKey,
  type NameTables,
  type OrderedTypeEntry,
  type RuleToEmit,
} from '../../../core/ir/name-tables.ts';

export const RESERVED_EXPORT_NAMES = new Set([
  'EntityHandle',
  'CanonResult',
  'CanonOption',
  'canonSome',
  'canonNone',
  'ok',
  'err',
  'SpecRefinementError',
  'SpecDuplicateWriteError',
  'SpecDanglingReferenceError',
  'SpecChooseWitnessError',
  'SpecExecutionAbortError',
  '$isOk',
  '$isErr',
  'ACTION_META',
  'StepOutcome',
  'ImportedStates',
  'compareCodePoints',
  'compareHandles',
  'canonCompare',
  'canonEq',
  'canonSort',
  'canonSortEntries',
  'serializeCanonJson',
  'AreaOracleState',
  'ProjectedAreaState',
  'ActionCall',
  'ActionOutcome',
  'StepResult',
  'ActionRunResult',
  'QueryCall',
  'QueryOutcome',
  'canRunQuery',
  'runQuery',
  'arbQueryCall',
  'arbQueryByName',
  'canSampleQuery',
  'ConditionalLawInfo',
  'CONDITIONAL_LAWS',
  'LawFailure',
  'createInitialState',
  'canRunAction',
  'stepAction',
  'initLawMemory',
  'advanceLawMemory',
  'checkInitialLaws',
  'checkStepLaws',
  'diagnoseLaw',
  'arbitraries',
  'arbActionCall',
  'arbActionByName',
  'canSampleAction',
  'EvalCtx',
  'CANON_OPTION_BRAND',
  'CANON_RESULT_BRAND',
  'HANDLE_RE',
  'statesEqual',
  'checkRefinement',
  'checkStringFormat',
  'divInt',
  'modInt',
  'mapGet',
  'mapGetOpt',
  'mapPut',
  'mapRemove',
  'setUnion',
  'setInter',
  'setDiff',
  'setSubset',
  'setStrictSubset',
  'setSuperset',
  'setStrictSuperset',
  'minVal',
  'maxVal',
  'minOf',
  'maxOf',
  'canonClosure',
  'canonTerminal',
  'canonTerminalOpt',
  'CanonDecimal',
  'CanonDecimalError',
  'CanonRoundingMode',
  'CanonInterval',
  'Dec',
  'cmpCodePoint',
  'makeCanonDecimal',
  'parseCanonDecimalLiteral',
  'parseCanonDecimalFixed',
  'formatCanonDecimal',
  'cmpCanonDecimal',
  'addCanonDecimal',
  'subCanonDecimal',
  'mulCanonDecimal',
  'negCanonDecimal',
  'absCanonDecimal',
  'roundCanonDecimal',
  'divCanonDecimal',
  'fitCanonDecimal',
  'decimalFromInt',
  'sumCanonDecimals',
  'intervalOf',
  'intervalIsEmpty',
  'intervalOverlaps',
  'intervalContainsElem',
  'intervalContains',
  'intervalAdjacent',
  'intervalIntersect',
  'intervalSpanInt',
  'intervalSpanTimestamp',
  'intervalSpanDecimal',
  'list_map',
  'list_filter',
  'list_flat_map',
  'list_fold',
  'list_any',
  'list_all',
  'list_count',
  'list_find',
  'list_partition',
  'list_dedup_by',
  'list_group_by',
  'list_take',
  'list_sort_by',
  'list_min_by',
  'list_max_by',
  'fc',
  'eval',
  'arguments',
  'Record',
  'Readonly',
  'Partial',
  'Required',
  'Pick',
  'Omit',
  'Map',
  'Set',
  'ReadonlyArray',
  'ReadonlyMap',
  'ReadonlySet',
  'Array',
  'Object',
  'Error',
  'Promise',
  'Date',
  'RegExp',
  'Math',
  'JSON',
  'BigInt',
  'String',
  'Number',
  'Boolean',
  'Symbol',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'new',
  'null',
  'return',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'implements',
  'interface',
  'let',
  'package',
  'private',
  'protected',
  'public',
  'static',
  'yield',
  'await',
  'unknown',
  'never',
  'bigint',
  'string',
  'boolean',
  'number',
  'undefined',
  'Extract',
  'Exclude',
  'NonNullable',
  'ReturnType',
  'Parameters',
  'InstanceType',
  'ConstructorParameters',
  'Awaited',
]);

export interface NameLookupCtx {
  readonly area: AreaEnv;
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly decimalRuntime?: 'builtin' | 'metior';
}

export function vName(name: string): string {
  return `v_${sanitizeIdent(name)}`;
}

/** Resolves a Canon `SemType` to its emitted TypeScript type expression. */
export function resolveTypeNameTS(t: SemType, ctx: NameLookupCtx): string {
  switch (t.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return 'boolean';
    case 'int':
    case 'timestamp':
    case 'duration':
      return 'bigint';
    case 'decimal':
      return ctx.decimalRuntime === 'metior' ? 'Dec' : 'CanonDecimal';
    case 'interval':
      return `CanonInterval<${resolveTypeNameTS(t.elem, ctx)}>`;
    case 'string':
      return 'string';
    case 'bytes':
      return 'Uint8Array';
    case 'never':
      return 'never';
    case 'error':
    case 'type_param':
    case 'any_result':
      return 'unknown';
    case 'tuple':
      return `readonly [${t.elems.map(e => resolveTypeNameTS(e, ctx)).join(', ')}]`;
    case 'opaque':
      return ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
    case 'state':
      return 'AreaOracleState';
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'record':
    case 'union': {
      if (t.name !== undefined) {
        return ctx.tsNameByKey.get(typeKey(t.area ?? ctx.area.areaName, t.name)) ?? sanitizeIdent(t.name);
      }
      if (t.kind === 'record') {
        const fields = [...t.fields.entries()].map(([k, vt]) => `readonly ${k}: ${resolveTypeNameTS(vt, ctx)}`).join('; ');
        return `{ ${fields} }`;
      }
      return 'unknown';
    }
    case 'atom':
    case 'entity':
      return `EntityHandle<'${t.name}'>`;
    case 'refined':
      return resolveTypeNameTS({ kind: t.base }, ctx);
    case 'refined_alias':
      return ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? resolveTypeNameTS(t.base, ctx);
    case 'option':
      return needsBoxedOption(t.elem) ? `CanonOption<${resolveTypeNameTS(t.elem, ctx)}>` : `${resolveTypeNameTS(t.elem, ctx)} | null`;
    case 'result':
      return `CanonResult<${resolveTypeNameTS(t.ok, ctx)}, ${resolveTypeNameTS(t.err, ctx)}>`;
    case 'list':
    case 'set':
      return `readonly (${resolveTypeNameTS(t.elem, ctx)})[]`;
    case 'map':
      return `readonly (readonly [${resolveTypeNameTS(t.key, ctx)}, ${resolveTypeNameTS(t.value, ctx)}])[]`;
  }
}

/** Builds collision-free TypeScript identifier tables for types and rules in `area`. */
export function buildNameTables(area: AreaEnv, program: ProgramEnv, irArea: IrArea): NameTables {
  return buildCoreNameTables(area, program, irArea, RESERVED_EXPORT_NAMES);
}
