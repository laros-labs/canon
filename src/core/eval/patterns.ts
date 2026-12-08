import type { Pattern, TypeRef } from '../ast.ts';
import { resolveNamedTypeRef, type AreaEnv, type ProgramEnv } from '../env.ts';
import type { IrPat } from '../ir/types.ts';
import { compareCodePoints } from '../tokens.ts';
import { unwrapType, type SemType } from '../types.ts';
import { formatCanonValue, type CanonValue } from './values.ts';

function matchesSemEnumOrSubset(subT: SemType, value: CanonValue): boolean {
  if (value.kind !== 'enum') return false;
  const u = unwrapType(subT);
  if (u.kind === 'enum') {
    return u.area === value.area && u.name === value.name;
  }
  if (u.kind === 'subset') {
    return (
      u.parentEnum.area === value.area &&
      u.parentEnum.name === value.name &&
      u.members.includes(value.member)
    );
  }
  return false;
}

function matchesEnumOrSubsetRef(
  ref: TypeRef,
  value: CanonValue,
  area: AreaEnv,
  program: ProgramEnv,
): boolean {
  if (value.kind !== 'enum') return false;
  return matchesSemEnumOrSubset(resolveNamedTypeRef(area, program, ref, []), value);
}

function matchSetMembers(expectedMembers: readonly string[], value: CanonValue): boolean {
  if (value.kind !== 'set' || value.elements.length !== expectedMembers.length) return false;
  const actualMembers = value.elements.map((el) =>
    el.kind === 'enum' || el.kind === 'lattice' ? el.member : formatCanonValue(el),
  );
  const sortedExp = [...expectedMembers].sort(compareCodePoints);
  const sortedAct = [...actualMembers].sort(compareCodePoints);
  for (let i = 0; i < sortedExp.length; i++) {
    if (sortedExp[i] !== sortedAct[i]) return false;
  }
  return true;
}

function mergeBindings(dst: Map<string, CanonValue>, src: ReadonlyMap<string, CanonValue>): void {
  for (const [k, v] of src) dst.set(k, v);
}

/** Matches an AST `Pattern` against `value`, returning variable bindings or `null`. */
export function matchPattern(
  pat: Pattern,
  value: CanonValue,
  area: AreaEnv,
  program: ProgramEnv,
): Map<string, CanonValue> | null {
  if (pat.kind === 'any_of') {
    for (const item of pat.items) {
      const bindings = matchPattern(item, value, area, program);
      if (bindings !== null) return bindings;
    }
    return null;
  }

  switch (pat.kind) {
    case 'wildcard':
      return new Map();
    case 'paren':
      return matchPattern(pat.inner, value, area, program);
    case 'in_subset':
      return matchesEnumOrSubsetRef(pat.subset, value, area, program) ? new Map() : null;
    case 'bool':
      return value.kind === 'bool' && value.value === pat.value ? new Map() : null;
    case 'none':
      return value.kind === 'option' && value.value === null ? new Map() : null;
    case 'some':
      return value.kind === 'option' && value.value !== null
        ? matchPattern(pat.inner, value.value, area, program)
        : null;
    case 'ok':
      return value.kind === 'result' && value.ok
        ? matchPattern(pat.inner, value.value, area, program)
        : null;
    case 'err':
      return value.kind === 'result' && !value.ok
        ? matchPattern(pat.inner, value.value, area, program)
        : null;
    case 'binder':
      if (pat.subset !== undefined && !matchesEnumOrSubsetRef(pat.subset, value, area, program)) {
        return null;
      }
      return new Map([[pat.name.name, value]]);
    case 'set':
      return matchSetMembers(
        pat.items.map((i) => i.name),
        value,
      )
        ? new Map()
        : null;
    case 'tuple': {
      if (value.kind !== 'tuple' || value.elements.length !== pat.elements.length) return null;
      const out = new Map<string, CanonValue>();
      for (let i = 0; i < pat.elements.length; i++) {
        const sub = matchPattern(pat.elements[i]!, value.elements[i]!, area, program);
        if (sub === null) return null;
        mergeBindings(out, sub);
      }
      return out;
    }
    case 'record': {
      if (value.kind !== 'record') return null;
      const out = new Map<string, CanonValue>();
      for (const fPat of pat.fields) {
        const fEntry = value.fields.find((f) => f.name === fPat.name.name);
        if (fEntry === undefined) return null;
        const sub = matchPattern(fPat.pattern, fEntry.value, area, program);
        if (sub === null) return null;
        mergeBindings(out, sub);
      }
      return out;
    }
    case 'variant': {
      const segs = pat.name.segments;
      const targetName = segs[segs.length - 1]!.name;
      if (value.kind === 'enum' || value.kind === 'lattice') {
        if (pat.args.length > 0 || value.member !== targetName) return null;
        if (segs.length === 2) {
          const qual = segs[0]!.name;
          if (qual !== value.name && qual !== value.area) return null;
        } else if (segs.length === 3) {
          if (segs[0]!.name !== value.area || segs[1]!.name !== value.name) return null;
        }
        return new Map();
      }
      if (value.kind === 'union') {
        if (value.variant !== targetName || pat.args.length !== value.args.length) return null;
        const out = new Map<string, CanonValue>();
        for (let i = 0; i < pat.args.length; i++) {
          const sub = matchPattern(pat.args[i]!, value.args[i]!, area, program);
          if (sub === null) return null;
          mergeBindings(out, sub);
        }
        return out;
      }
      return null;
    }
  }
}

/** Matches a Core IR `IrPat` against `value`, returning variable bindings or `null`. */
export function matchIrPattern(pat: IrPat, value: CanonValue): Map<string, CanonValue> | null {
  switch (pat.kind) {
    case 'any_of': {
      for (const item of pat.items) {
        const bindings = matchIrPattern(item, value);
        if (bindings !== null) return bindings;
      }
      return null;
    }
    case 'wildcard':
      return new Map();
    case 'paren':
      return matchIrPattern(pat.inner, value);
    case 'in_subset':
      return matchesSemEnumOrSubset(pat.subset, value) ? new Map() : null;
    case 'bool':
      return value.kind === 'bool' && value.value === pat.value ? new Map() : null;
    case 'none':
      return value.kind === 'option' && value.value === null ? new Map() : null;
    case 'some':
      return value.kind === 'option' && value.value !== null
        ? matchIrPattern(pat.inner, value.value)
        : null;
    case 'ok':
      return value.kind === 'result' && value.ok
        ? matchIrPattern(pat.inner, value.value)
        : null;
    case 'err':
      return value.kind === 'result' && !value.ok
        ? matchIrPattern(pat.inner, value.value)
        : null;
    case 'binder':
      if (pat.subset !== undefined && !matchesSemEnumOrSubset(pat.subset, value)) {
        return null;
      }
      return new Map([[pat.name, value]]);
    case 'set':
      return matchSetMembers(pat.items, value) ? new Map() : null;
    case 'tuple': {
      if (value.kind !== 'tuple' || value.elements.length !== pat.elements.length) return null;
      const out = new Map<string, CanonValue>();
      for (let i = 0; i < pat.elements.length; i++) {
        const sub = matchIrPattern(pat.elements[i]!, value.elements[i]!);
        if (sub === null) return null;
        mergeBindings(out, sub);
      }
      return out;
    }
    case 'record': {
      if (value.kind !== 'record') return null;
      const out = new Map<string, CanonValue>();
      for (const fPat of pat.fieldPats) {
        const fEntry = value.fields.find((f) => f.name === fPat.name);
        if (fEntry === undefined) return null;
        const sub = matchIrPattern(fPat.pattern, fEntry.value);
        if (sub === null) return null;
        mergeBindings(out, sub);
      }
      return out;
    }
    case 'variant': {
      if (value.kind === 'enum' || value.kind === 'lattice') {
        if (pat.args.length > 0 || value.member !== pat.variantName) return null;
        if (pat.typeName !== undefined && pat.typeName !== value.name) return null;
        const pu = unwrapType(pat.type);
        if (
          (pu.kind === 'enum' || pu.kind === 'lattice') &&
          (pu.area !== value.area || pu.name !== value.name)
        ) {
          return null;
        }
        if (pu.kind === 'subset' && (pu.parentEnum.area !== value.area || pu.parentEnum.name !== value.name)) {
          return null;
        }
        return new Map();
      }
      if (value.kind === 'union') {
        if (value.variant !== pat.variantName || pat.args.length !== value.args.length) return null;
        if (pat.typeName !== undefined && value.typeName !== pat.typeName) return null;
        const out = new Map<string, CanonValue>();
        for (let i = 0; i < pat.args.length; i++) {
          const sub = matchIrPattern(pat.args[i]!, value.args[i]!);
          if (sub === null) return null;
          mergeBindings(out, sub);
        }
        return out;
      }
      return null;
    }
  }
}

/** Returns `true` if `pat` matches `value`. */
export function irPatMatchesValue(pat: IrPat, value: CanonValue): boolean {
  return matchIrPattern(pat, value) !== null;
}
