/**
 * Pure SMT-LIB2 S-expression parser and SAT model decoder for Z3-BMC.
 *
 * Reconstructs typed `CanonValue`s from flattened scalar symbols in both
 * `(get-value ((sym val) ...))` and `(model (define-fun sym () Sort val) ...)` formats.
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { makeCanonSet, type CanonValue } from '../eval/values.ts';
import type { BmcDecodeResult, BmcPlan, BmcSExpr, BmcTypeLayout } from './bmc-types.ts';
import {
  evalSExprBigInt,
  evalSExprBool,
  evalSExprString,
  lookupSmtModelValue,
  parseSExprs,
  parseSmtModelValues,
} from './sexpr.ts';

/** Parses a string containing one or more SMT-LIB2 S-expressions (delegating to `./sexpr.ts`). */
export function parseSmtSExprs(input: string): BmcSExpr[] {
  return [...parseSExprs(input)];
}

/** Extracts a flat `symbol -> SExpr` map from `(get-value ...)` or `(model (define-fun ...))` output. */
export function extractSmtModelBindings(modelText: string): Map<string, BmcSExpr> {
  return new Map(parseSmtModelValues(modelText));
}

/** Recursively decodes a flattened variable stem into a typed {@link CanonValue}. */
export function decodeLayoutValue(
  stem: string,
  layout: BmcTypeLayout,
  bindings: ReadonlyMap<string, BmcSExpr>,
): { readonly ok: true; readonly value: CanonValue } | { readonly ok: false; readonly reason: string } {
  switch (layout.kind) {
    case 'unit':
      return { ok: true, value: { kind: 'unit' } };
    case 'bool': {
      const b = evalSExprBool(lookupSmtModelValue(bindings, stem));
      return b === null ? { ok: false, reason: `Missing/invalid Bool for "${stem}".` } : { ok: true, value: { kind: 'bool', value: b } };
    }
    case 'int': {
      const n = evalSExprBigInt(lookupSmtModelValue(bindings, stem));
      return n === null ? { ok: false, reason: `Missing/invalid Int for "${stem}".` } : { ok: true, value: { kind: 'int', value: n } };
    }
    case 'decimal': {
      const n = evalSExprBigInt(lookupSmtModelValue(bindings, stem));
      if (n === null) return { ok: false, reason: `Missing/invalid Decimal mantissa for "${stem}".` };
      return { ok: true, value: { kind: 'decimal', mantissa: n === 0n ? 0n : n, scale: layout.scale } };
    }
    case 'timestamp': {
      const n = evalSExprBigInt(lookupSmtModelValue(bindings, stem));
      return n === null
        ? { ok: false, reason: `Missing/invalid Timestamp for "${stem}".` }
        : { ok: true, value: { kind: 'timestamp', ticks: n } };
    }
    case 'duration': {
      const n = evalSExprBigInt(lookupSmtModelValue(bindings, stem));
      return n === null
        ? { ok: false, reason: `Missing/invalid Duration for "${stem}".` }
        : { ok: true, value: { kind: 'duration', ticks: n } };
    }
    case 'string': {
      const s = evalSExprString(lookupSmtModelValue(bindings, stem));
      return s === null ? { ok: false, reason: `Missing/invalid String for "${stem}".` } : { ok: true, value: { kind: 'string', value: s } };
    }
    case 'enum': {
      const n = evalSExprBigInt(lookupSmtModelValue(bindings, stem));
      if (n === null) return { ok: false, reason: `Missing/invalid Enum ordinal for "${stem}".` };
      const ord = Number(n);
      const member = layout.members[ord];
      if (member === undefined) return { ok: false, reason: `Enum ordinal ${ord} out of range for "${layout.name}".` };
      const intValue = layout.intValues?.get(member);
      return {
        ok: true,
        value: {
          kind: 'enum',
          area: layout.area,
          name: layout.name,
          member,
          ordinal: ord,
          ...(intValue !== undefined ? { intValue } : {}),
        },
      };
    }
    case 'lattice': {
      const n = evalSExprBigInt(lookupSmtModelValue(bindings, stem));
      if (n === null) return { ok: false, reason: `Missing/invalid Lattice ordinal for "${stem}".` };
      const ord = Number(n);
      const member = layout.members[ord];
      if (member === undefined) return { ok: false, reason: `Lattice ordinal ${ord} out of range for "${layout.name}".` };
      return { ok: true, value: { kind: 'lattice', area: layout.area, name: layout.name, member, ordinal: ord } };
    }
    case 'entity':
    case 'atom': {
      const n = evalSExprBigInt(lookupSmtModelValue(bindings, stem));
      if (n === null) return { ok: false, reason: `Missing/invalid handle id for "${stem}".` };
      const id = Number(n);
      if (!Number.isInteger(id) || id < 1 || id > layout.bound) {
        return { ok: false, reason: `Handle id ${id} out of range [1, ${layout.bound}] for "${layout.name}".` };
      }
      return { ok: true, value: { kind: 'handle', entityKind: layout.name, id } };
    }
    case 'option': {
      const isSome = evalSExprBool(lookupSmtModelValue(bindings, `${stem}__some`));
      if (isSome === null) return { ok: false, reason: `Missing/invalid Option tag for "${stem}".` };
      if (!isSome) return { ok: true, value: { kind: 'option', value: null } };
      const elem = decodeLayoutValue(`${stem}__val`, layout.elem, bindings);
      if (!elem.ok) return elem;
      return { ok: true, value: { kind: 'option', value: elem.value } };
    }
    case 'interval': {
      const lo = decodeLayoutValue(`${stem}__lo`, layout.elem, bindings);
      if (!lo.ok) return lo;
      const hi = decodeLayoutValue(`${stem}__hi`, layout.elem, bindings);
      if (!hi.ok) return hi;
      return { ok: true, value: { kind: 'interval', start: lo.value, end: hi.value } };
    }
    case 'tuple': {
      const elements: CanonValue[] = [];
      for (let i = 0; i < layout.elems.length; i++) {
        const res = decodeLayoutValue(`${stem}__t${i}`, layout.elems[i]!, bindings);
        if (!res.ok) return res;
        elements.push(res.value);
      }
      return { ok: true, value: { kind: 'tuple', elements } };
    }
    case 'record': {
      const fields: { name: string; value: CanonValue }[] = [];
      for (const f of layout.fields) {
        const res = decodeLayoutValue(`${stem}__f_${f.name}`, f.layout, bindings);
        if (!res.ok) return res;
        fields.push({ name: f.name, value: res.value });
      }
      return {
        ok: true,
        value: { kind: 'record', ...(layout.typeName !== undefined ? { typeName: layout.typeName } : {}), fields },
      };
    }
    case 'set_enum': {
      const elements: CanonValue[] = [];
      for (let i = 0; i < layout.members.length; i++) {
        const bit = evalSExprBool(lookupSmtModelValue(bindings, `${stem}__b${i}`));
        if (bit === null) return { ok: false, reason: `Missing/invalid Set bit for "${stem}__b${i}".` };
        if (bit) {
          const member = layout.members[i]!;
          const intValue = layout.intValues?.get(member);
          elements.push({
            kind: 'enum',
            area: layout.area,
            name: layout.name,
            member,
            ordinal: i,
            ...(intValue !== undefined ? { intValue } : {}),
          });
        }
      }
      return { ok: true, value: makeCanonSet(elements) };
    }
  }
}

/** Decodes a raw Z3 model response into concrete `ActionTraceWitness` `steps` and `bindings`. */
export function decodeBmcModel(plan: BmcPlan, modelText: string): BmcDecodeResult {
  const modelMap = extractSmtModelBindings(modelText);
  if (modelMap.size === 0 && (plan.horizon > 0 || plan.quantifiers.length > 0)) {
    return { ok: false, reason: 'Solver returned SAT with an empty or unparseable model.' };
  }

  const steps: {
    action: string;
    args: Record<string, CanonValue>;
    witnesses?: Record<string, CanonValue>;
  }[] = [];

  for (let t = 0; t < plan.horizon; t++) {
    const actOrd = evalSExprBigInt(lookupSmtModelValue(modelMap, `act__${t}`));
    if (actOrd === null) return { ok: false, reason: `Missing/invalid action selector "act__${t}".` };
    const action = plan.actions[Number(actOrd)];
    if (!action) return { ok: false, reason: `Action id ${actOrd} out of range at step ${t}.` };

    const args: Record<string, CanonValue> = {};
    for (const p of action.params) {
      const res = decodeLayoutValue(`${p.stem}__${t}`, p.layout, modelMap);
      if (!res.ok) return res;
      args[p.name] = res.value;
    }

    let witnesses: Record<string, CanonValue> | undefined;
    if (action.witnesses.length > 0) {
      witnesses = {};
      for (const w of action.witnesses) {
        const res = decodeLayoutValue(`${w.stem}__${t}`, w.layout, modelMap);
        if (!res.ok) return res;
        witnesses[w.name] = res.value;
      }
    }

    steps.push({ action: action.name, args, ...(witnesses !== undefined ? { witnesses } : {}) });
  }

  const bindings: Record<string, CanonValue> = {};
  for (const q of plan.quantifiers) {
    const res = decodeLayoutValue(q.stem, q.layout, modelMap);
    if (!res.ok) return res;
    bindings[q.name] = res.value;
  }

  return { ok: true, steps, bindings };
}
