import type { Expr } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { RuntimeState } from '../runtime/types.ts';
import { matchesPattern, matchesStringFormat } from '../string-formats.ts';
import { getRecordWhereClauses, type SemType, type StringAlphabet } from '../types.ts';
import { fitsDecimalPrecision } from './decimal.ts';
import { compareCanonValues, formatCanonValue, isExternalCallAbort, type CanonValue, type StateReaderHooks } from './values.ts';

/** Callback used to evaluate a `where` predicate AST node for a `refined_alias` type. */
export type EvalRefinementExprFn = (
  expr: Expr,
  ownerArea: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue,
  stateReader?: StateReaderHooks,
) => CanonValue;

function checkCollectionLenBounds(
  label: 'List' | 'Map',
  length: number,
  lenBounds: { readonly min: number; readonly max: number } | undefined,
): { ok: false; message: string } | null {
  if (lenBounds === undefined) return null;
  if (length < lenBounds.min) return { ok: false, message: `${label} length ${length} is less than min ${lenBounds.min}.` };
  if (length > lenBounds.max) return { ok: false, message: `${label} length ${length} exceeds max ${lenBounds.max}.` };
  return null;
}

function matchesStringAlphabet(value: string, alphabet: StringAlphabet): boolean {
  if (alphabet === 'utf8') return true;
  if (alphabet === 'digits') {
    for (const ch of value) if (ch < '0' || ch > '9') return false;
    return true;
  }
  if (alphabet === 'hex') {
    for (const ch of value) {
      if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F'))) return false;
    }
    return true;
  }
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || cp > 0x7e) return false;
  }
  return true;
}

/** Validates a runtime `CanonValue` against `type` (including dynamic refinements & live entities). */
export function checkValueMatchesType(
  val: CanonValue,
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  stateReader?: StateReaderHooks,
  state?: RuntimeState,
  evalRefinementExpr?: EvalRefinementExprFn,
): { ok: true } | { ok: false; message: string } {
  const check = (curVal: CanonValue, curType: SemType): { ok: true } | { ok: false; message: string } => {
    if (curType.kind === 'error' || curType.kind === 'any_result' || curType.kind === 'state') return { ok: true };
    if (curType.kind === 'never') return { ok: false, message: 'No value inhabits Never.' };

    if (curType.kind === 'refined') {
      const baseRes = check(curVal, { kind: curType.base });
      if (!baseRes.ok) return baseRes;
      if (curType.base === 'int' && curVal.kind === 'int') {
        if (curVal.value < BigInt(curType.min) || curVal.value > BigInt(curType.max)) {
          return { ok: false, message: `Int ${curVal.value} outside bounds ${curType.min}..${curType.max}.` };
        }
      }
      if (curType.base === 'string' && curVal.kind === 'string') {
        const len = [...curVal.value].length;
        if (len < curType.min) return { ok: false, message: `String length ${len} is less than min ${curType.min}.` };
        if (len > curType.max) return { ok: false, message: `String length ${len} exceeds max ${curType.max}.` };
        if (curType.alphabet !== undefined && !matchesStringAlphabet(curVal.value, curType.alphabet)) {
          return { ok: false, message: `String fails alphabet "${curType.alphabet}".` };
        }
        if (curType.format !== undefined && !matchesStringFormat(curVal.value, curType.format)) {
          return { ok: false, message: `String fails format "${curType.format}".` };
        }
        if (curType.pattern !== undefined && !matchesPattern(curVal.value, curType.pattern)) {
          return { ok: false, message: `String fails pattern ${JSON.stringify(curType.pattern)}.` };
        }
      }
      return { ok: true };
    }

    if (curType.kind === 'refined_alias') {
      const baseRes = check(curVal, curType.base);
      if (!baseRes.ok) return baseRes;
      if (evalRefinementExpr === undefined) {
        return { ok: false, message: `Refinement evaluation error: missing evaluator for "${curType.name}".` };
      }
      try {
        const ownerArea = program.areas.get(curType.area) ?? area;
        const passed = evalRefinementExpr(curType.where, ownerArea, program, curVal, stateReader);
        if (passed.kind !== 'bool' || !passed.value) {
          return { ok: false, message: `Value ${formatCanonValue(curVal)} violates refinement on "${curType.name}".` };
        }
      } catch (err) {
        if (isExternalCallAbort(err)) return { ok: true };
        return { ok: false, message: `Refinement evaluation error: ${err instanceof Error ? err.message : String(err)}` };
      }
      return { ok: true };
    }

    switch (curType.kind) {
      case 'unit':
        return curVal.kind === 'unit' ? { ok: true } : { ok: false, message: `Expected Unit, got ${curVal.kind}.` };
      case 'bool':
        return curVal.kind === 'bool' ? { ok: true } : { ok: false, message: `Expected Bool, got ${curVal.kind}.` };
      case 'int':
        return curVal.kind === 'int' ? { ok: true } : { ok: false, message: `Expected Int, got ${curVal.kind}.` };
      case 'decimal': {
        if (curVal.kind !== 'decimal') return { ok: false, message: `Expected Decimal, got ${curVal.kind}.` };
        if (curVal.scale !== curType.scale) {
          return { ok: false, message: `Expected Decimal scale ${curType.scale}, got ${curVal.scale}.` };
        }
        if (!fitsDecimalPrecision(curVal, curType.precision)) {
          return { ok: false, message: `Decimal ${formatCanonValue(curVal)} exceeds precision ${curType.precision}.` };
        }
        return { ok: true };
      }
      case 'interval': {
        if (curVal.kind !== 'interval') return { ok: false, message: `Expected Interval, got ${curVal.kind}.` };
        const sRes = check(curVal.start, curType.elem);
        if (!sRes.ok) return sRes;
        const eRes = check(curVal.end, curType.elem);
        if (!eRes.ok) return eRes;
        if (compareCanonValues(curVal.start, curVal.end) > 0) {
          return {
            ok: false,
            message: `Invalid Interval: start (${formatCanonValue(curVal.start)}) must be <= end (${formatCanonValue(curVal.end)}).`,
          };
        }
        return { ok: true };
      }
      case 'timestamp':
        return curVal.kind === 'timestamp' ? { ok: true } : { ok: false, message: `Expected Timestamp, got ${curVal.kind}.` };
      case 'bytes':
        return curVal.kind === 'bytes' &&
          (curType.lenBounds === undefined ||
            (curVal.value.length >= curType.lenBounds.min && curVal.value.length <= curType.lenBounds.max))
          ? { ok: true }
          : { ok: false, message: `Expected Bytes${curType.lenBounds ? `(len: ${curType.lenBounds.min}..${curType.lenBounds.max})` : ''}, got ${formatCanonValue(curVal)}.` };
      case 'duration':
        return curVal.kind === 'duration' ? { ok: true } : { ok: false, message: `Expected Duration, got ${curVal.kind}.` };
      case 'opaque':
        return curVal.kind === 'opaque_val' && curVal.area === curType.area && curVal.typeName === curType.name
          ? { ok: true }
          : { ok: false, message: `Expected ${curType.name}, got ${formatCanonValue(curVal)}.` };
      case 'type_param':
        return { ok: true };
      case 'tuple': {
        if (curVal.kind !== 'tuple' || curVal.elements.length !== curType.elems.length) {
          return { ok: false, message: `Expected ${curType.elems.length}-tuple, got ${formatCanonValue(curVal)}.` };
        }
        for (let i = 0; i < curType.elems.length; i++) {
          const eRes = check(curVal.elements[i]!, curType.elems[i]!);
          if (!eRes.ok) return eRes;
        }
        return { ok: true };
      }
      case 'string':
        return curVal.kind === 'string' ? { ok: true } : { ok: false, message: `Expected String, got ${curVal.kind}.` };
      case 'enum':
        return curVal.kind === 'enum' && curVal.name === curType.name && curType.members.includes(curVal.member)
          ? { ok: true }
          : { ok: false, message: `Expected ${curType.name}, got ${formatCanonValue(curVal)}.` };
      case 'subset':
        return curVal.kind === 'enum' && curVal.name === curType.parentEnum.name && curType.members.includes(curVal.member)
          ? { ok: true }
          : { ok: false, message: `Expected ${curType.name}, got ${formatCanonValue(curVal)}.` };
      case 'lattice':
        return curVal.kind === 'lattice' && curVal.name === curType.name && curType.members.includes(curVal.member)
          ? { ok: true }
          : { ok: false, message: `Expected ${curType.name}, got ${formatCanonValue(curVal)}.` };
      case 'atom':
        return curVal.kind === 'handle' && curVal.entityKind === curType.name
          ? { ok: true }
          : { ok: false, message: `Expected atom ${curType.name}, got ${formatCanonValue(curVal)}.` };
      case 'entity':
        if (curVal.kind !== 'handle' || curVal.entityKind !== curType.name) {
          return { ok: false, message: `Expected entity ${curType.name}, got ${formatCanonValue(curVal)}.` };
        }
        if (stateReader !== undefined && !stateReader.isLive(curVal, curType.area)) {
          return { ok: false, message: `Dangling entity reference ${formatCanonValue(curVal)}.` };
        }
        if (state !== undefined) {
          const targetState = curType.area === area.areaName ? state : state.imported?.get(curType.area);
          if (!(targetState?.entities.get(curType.name)?.live.has(curVal.id) ?? false)) {
            return { ok: false, message: `Dangling entity reference ${formatCanonValue(curVal)}.` };
          }
        }
        return { ok: true };
      case 'option':
        if (curVal.kind !== 'option') return { ok: false, message: `Expected Option, got ${curVal.kind}.` };
        return curVal.value === null ? { ok: true } : check(curVal.value, curType.elem);
      case 'result':
        if (curVal.kind !== 'result') return { ok: false, message: `Expected Result, got ${curVal.kind}.` };
        return check(curVal.value, curVal.ok ? curType.ok : curType.err);
      case 'list': {
        if (curVal.kind !== 'list') return { ok: false, message: `Expected List, got ${curVal.kind}.` };
        const lenErr = checkCollectionLenBounds('List', curVal.elements.length, curType.lenBounds);
        if (lenErr !== null) return lenErr;
        for (const el of curVal.elements) {
          const res = check(el, curType.elem);
          if (!res.ok) return res;
        }
        return { ok: true };
      }
      case 'set':
        if (curVal.kind !== 'set') return { ok: false, message: `Expected Set, got ${curVal.kind}.` };
        for (const el of curVal.elements) {
          const res = check(el, curType.elem);
          if (!res.ok) return res;
        }
        return { ok: true };
      case 'map': {
        if (curVal.kind !== 'map') return { ok: false, message: `Expected Map, got ${curVal.kind}.` };
        const lenErr = checkCollectionLenBounds('Map', curVal.entries.length, curType.lenBounds);
        if (lenErr !== null) return lenErr;
        for (const entry of curVal.entries) {
          const kRes = check(entry.key, curType.key);
          if (!kRes.ok) return kRes;
          const vRes = check(entry.value, curType.value);
          if (!vRes.ok) return vRes;
        }
        return { ok: true };
      }
      case 'record':
        if (curVal.kind !== 'record') return { ok: false, message: `Expected Record, got ${curVal.kind}.` };
        for (const [fName, fType] of curType.fields) {
          const fVal = curVal.fields.find(f => f.name === fName)?.value;
          if (fVal === undefined) return { ok: false, message: `Missing field "${fName}" in record.` };
          const fRes = check(fVal, fType);
          if (!fRes.ok) return fRes;
        }
        if (evalRefinementExpr !== undefined) {
          const clauses = getRecordWhereClauses(curType);
          const toEval =
            clauses !== undefined && clauses.length > 0
              ? clauses
              : curType.where !== undefined
                ? [{ expr: curType.where, ownerArea: curType.area ?? area.areaName }]
                : [];
          for (const clause of toEval) {
            try {
              const ownerArea = program.areas.get(clause.ownerArea) ?? area;
              const passed = evalRefinementExpr(clause.expr, ownerArea, program, curVal, stateReader);
              if (passed.kind !== 'bool' || !passed.value) {
                return {
                  ok: false,
                  message: `Value ${formatCanonValue(curVal)} violates where invariant on "${curType.name ?? 'record'}".`,
                };
              }
            } catch (err) {
              if (!isExternalCallAbort(err)) {
                return { ok: false, message: `Record invariant evaluation error: ${err instanceof Error ? err.message : String(err)}` };
              }
            }
          }
        }
        return { ok: true };
      case 'union': {
        if (curVal.kind !== 'union' || curVal.typeName !== curType.name) {
          return { ok: false, message: `Expected ${curType.name}, got ${formatCanonValue(curVal)}.` };
        }
        const argTypes = curType.variants.get(curVal.variant);
        if (argTypes === undefined || argTypes.length !== curVal.args.length) {
          return { ok: false, message: `Invalid variant "${curVal.variant}" for ${curType.name}.` };
        }
        for (let i = 0; i < argTypes.length; i++) {
          const aRes = check(curVal.args[i]!, argTypes[i]!);
          if (!aRes.ok) return aRes;
        }
        return { ok: true };
      }
    }
  };
  return check(val, type);
}
