import type { Pattern, SinglePattern } from '../ast.ts';
import { lookupType, resolveConstructor, resolveNamedTypeRef, type AreaEnv, type ProgramEnv } from '../env.ts';
import { unwrapType, type SemType } from '../types.ts';
import { resolveGenericRecordInst, resolveGenericUnionInst, resolveTypeInCtx, type ProgramMonoState } from './monomorphize.ts';
import type { IrPat } from './types.ts';

export interface PatternLowerCtx {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly typeSubst?: ReadonlyMap<string, SemType>;
  readonly monoState?: ProgramMonoState;
}

function mergeInto(dst: Map<string, SemType>, src: ReadonlyMap<string, SemType>): void {
  for (const [k, v] of src) dst.set(k, v);
}

/** Lowers a pattern AST node into an `IrPat` with resolved types and extracts bindings. */
export function lowerPattern(
  pat: Pattern,
  scrType: SemType,
  ctx: PatternLowerCtx,
): { readonly irPat: IrPat; readonly bindings: ReadonlyMap<string, SemType> } {
  if (pat.kind === 'any_of') {
    let bindings: ReadonlyMap<string, SemType> = new Map();
    const items = pat.items.map((item, i) => {
      const res = lowerSinglePattern(item, scrType, ctx);
      if (i === 0) bindings = res.bindings;
      return res.irPat;
    });
    return { irPat: { kind: 'any_of', items, type: scrType, span: pat.span }, bindings };
  }
  return lowerSinglePattern(pat, scrType, ctx);
}

function lowerSinglePattern(
  pat: SinglePattern,
  scrType: SemType,
  ctx: PatternLowerCtx,
): { readonly irPat: IrPat; readonly bindings: ReadonlyMap<string, SemType> } {
  const u = unwrapType(scrType);
  const empty = new Map<string, SemType>();
  switch (pat.kind) {
    case 'wildcard':
    case 'none':
      return { irPat: { kind: pat.kind, type: scrType, span: pat.span }, bindings: empty };
    case 'bool':
      return { irPat: { kind: 'bool', value: pat.value, type: scrType, span: pat.span }, bindings: empty };
    case 'paren': {
      const inner = lowerPattern(pat.inner, scrType, ctx);
      return { irPat: { kind: 'paren', inner: inner.irPat, type: inner.irPat.type, span: pat.span }, bindings: inner.bindings };
    }
    case 'in_subset':
      return {
        irPat: {
          kind: 'in_subset',
          subset: resolveTypeInCtx(resolveNamedTypeRef(ctx.area, ctx.program, pat.subset, []), ctx.typeSubst, ctx.monoState),
          type: scrType,
          span: pat.span,
        },
        bindings: empty,
      };
    case 'binder': {
      const subset =
        pat.subset !== undefined
          ? resolveTypeInCtx(resolveNamedTypeRef(ctx.area, ctx.program, pat.subset, []), ctx.typeSubst, ctx.monoState)
          : undefined;
      const boundType = subset ?? scrType;
      return {
        irPat: { kind: 'binder', name: pat.name.name, ...(subset !== undefined ? { subset } : {}), type: boundType, span: pat.span },
        bindings: new Map([[pat.name.name, boundType]]),
      };
    }
    case 'some':
    case 'ok':
    case 'err': {
      const innerT =
        pat.kind === 'some'
          ? u.kind === 'option'
            ? u.elem
            : { kind: 'error' as const }
          : pat.kind === 'ok'
            ? u.kind === 'result'
              ? u.ok
              : { kind: 'error' as const }
            : u.kind === 'result'
              ? u.err
              : { kind: 'error' as const };
      const inner = lowerPattern(pat.inner, innerT, ctx);
      return { irPat: { kind: pat.kind, inner: inner.irPat, type: scrType, span: pat.span }, bindings: inner.bindings };
    }
    case 'set':
      return {
        irPat: {
          kind: 'set',
          items: pat.items.map(i => i.name),
          elemType: u.kind === 'set' ? u.elem : { kind: 'error' },
          type: scrType,
          span: pat.span,
        },
        bindings: empty,
      };
    case 'tuple': {
      const elemTypes = u.kind === 'tuple' ? u.elems : pat.elements.map((): SemType => ({ kind: 'error' }));
      const bindings = new Map<string, SemType>();
      const elements = pat.elements.map((el, i) => {
        const sub = lowerPattern(el, elemTypes[i] ?? { kind: 'error' }, ctx);
        mergeInto(bindings, sub.bindings);
        return sub.irPat;
      });
      return { irPat: { kind: 'tuple', elements, elemTypes, type: scrType, span: pat.span }, bindings };
    }
    case 'record': {
      const tEntry =
        pat.typeRef.area !== undefined
          ? ctx.program.areas.get(pat.typeRef.area.name)?.types.get(pat.typeRef.name.name)
          : lookupType(ctx.area, pat.typeRef.name.name);
      const genInst =
        tEntry !== undefined ? resolveGenericRecordInst(tEntry, undefined, scrType, [], [], ctx.program, ctx.monoState) : null;
      const recRes = genInst ?? resolveTypeInCtx(resolveNamedTypeRef(ctx.area, ctx.program, pat.typeRef, []), ctx.typeSubst, ctx.monoState);
      const recU = unwrapType(recRes);
      const fields: ReadonlyMap<string, SemType> = recU.kind === 'record' ? recU.fields : u.kind === 'record' ? u.fields : new Map();
      const typeName = recU.kind === 'record' ? recU.name : u.kind === 'record' ? u.name : pat.typeRef.name.name;
      const bindings = new Map<string, SemType>();
      const fieldPats = pat.fields.map(fp => {
        const ft = fields.get(fp.name.name) ?? { kind: 'error' as const },
          sub = lowerSinglePattern(fp.pattern, ft, ctx);
        mergeInto(bindings, sub.bindings);
        return { name: fp.name.name, pattern: sub.irPat, fieldType: ft, span: fp.span };
      });
      return {
        irPat: {
          kind: 'record',
          ...(typeName !== undefined ? { typeName } : {}),
          fields,
          fieldPats,
          type: recU.kind === 'record' ? recRes : scrType,
          span: pat.span,
        },
        bindings,
      };
    }
    case 'variant':
      return lowerVariantPattern(pat, scrType, u, ctx);
  }
}

function lowerVariantPattern(
  pat: Extract<SinglePattern, { kind: 'variant' }>,
  scrType: SemType,
  u: SemType,
  ctx: PatternLowerCtx,
): { readonly irPat: IrPat; readonly bindings: ReadonlyMap<string, SemType> } {
  const variantName = pat.name.segments[pat.name.segments.length - 1]!.name;
  const empty = new Map<string, SemType>();
  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    const ord = (u.kind === 'subset' ? (u.parentMembers ?? u.members) : u.members).indexOf(variantName);
    return {
      irPat: {
        kind: 'variant',
        targetKind: 'enum',
        typeName: u.kind === 'subset' ? u.parentEnum.name : u.name,
        variantName,
        args: [],
        argTypes: [],
        ...(ord >= 0 ? { ordinal: ord } : {}),
        type: scrType,
        span: pat.span,
      },
      bindings: empty,
    };
  }
  const ctor = u.kind === 'union' ? undefined : resolveConstructor(ctx.area, ctx.program, pat.name, scrType).entry;
  let unionSem = u.kind === 'union' ? u : ctor?.kind === 'union_variant' ? unwrapType(ctor.unionType) : undefined;
  if (ctor?.kind === 'union_variant') {
    const genInst = resolveGenericUnionInst(ctor, scrType, undefined, ctx.program, ctx.monoState);
    if (genInst !== null && unwrapType(genInst).kind === 'union') {
      unionSem = unwrapType(genInst) as Extract<SemType, { kind: 'union' }>;
    }
  }
  if (unionSem?.kind === 'union') {
    const argTypes = unionSem.variants.get(variantName) ?? [];
    const ord = [...unionSem.variants.keys()].indexOf(variantName);
    const bindings = new Map<string, SemType>();
    let args: IrPat[];
    if (pat.namedFields !== undefined) {
      const namedSchema = unionSem.namedVariants?.get(variantName) ?? [];
      const patMap = new Map(pat.namedFields.map(fp => [fp.name.name, fp.pattern] as const));
      args = namedSchema.map(nf => {
        const subPat = patMap.get(nf.name);
        if (subPat === undefined) return { kind: 'wildcard', type: nf.type, span: pat.span };
        const sub = lowerSinglePattern(subPat, nf.type, ctx);
        mergeInto(bindings, sub.bindings);
        return sub.irPat;
      });
    } else {
      args = pat.args.map((a, i) => {
        const sub = lowerSinglePattern(a, argTypes[i] ?? { kind: 'error' }, ctx);
        mergeInto(bindings, sub.bindings);
        return sub.irPat;
      });
    }
    return {
      irPat: {
        kind: 'variant',
        targetKind: 'union',
        typeName: unionSem.name,
        variantName,
        args,
        argTypes,
        ...(ord >= 0 ? { ordinal: ord } : {}),
        type: scrType,
        span: pat.span,
      },
      bindings,
    };
  }
  if (ctor !== undefined && ctor.kind !== 'union_variant') {
    const cu = unwrapType(ctor.type),
      ord = cu.kind === 'enum' || cu.kind === 'lattice' ? cu.members.indexOf(variantName) : -1;
    return {
      irPat: {
        kind: 'variant',
        targetKind: 'enum',
        typeName: ctor.kind === 'enum_member' ? ctor.enumName : ctor.latticeName,
        variantName,
        args: [],
        argTypes: [],
        ...(ord >= 0 ? { ordinal: ord } : {}),
        type: ctor.type,
        span: pat.span,
      },
      bindings: empty,
    };
  }
  const bindings = new Map<string, SemType>();
  const args = pat.args.map(a => {
    const sub = lowerSinglePattern(a, { kind: 'error' }, ctx);
    mergeInto(bindings, sub.bindings);
    return sub.irPat;
  });
  return { irPat: { kind: 'variant', targetKind: 'unknown', variantName, args, argTypes: [], type: scrType, span: pat.span }, bindings };
}
