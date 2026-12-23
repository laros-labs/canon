import type { Pattern, SinglePattern } from '../ast.ts';
import { ctorType, lookupType, resolveConstructor } from '../env.ts';
import { formatSemType, isSubtype, unwrapType, type SemType } from '../types.ts';
import { instantiateGenericType } from '../resolver/generics.ts';
import { diag, qnameText, resolveNamedTypeRefForExpr, type CheckContext } from './context.ts';

export type SubPatternChecker = (pat: Pattern, rawScrutineeType: SemType, ctx: CheckContext) => Map<string, SemType>;

export function checkSetPattern(
  pat: Extract<SinglePattern, { kind: 'set' }>,
  rawScrutineeType: SemType,
  scrutineeType: SemType,
  ctx: CheckContext,
): Map<string, SemType> {
  const out = new Map<string, SemType>();
  if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'set') {
    diag(ctx, 'E205', pat.span, `Set pattern cannot match ${formatSemType(rawScrutineeType)}.`);
    return out;
  }
  const elemT = scrutineeType.kind === 'set' ? scrutineeType.elem : { kind: 'error' as const };
  for (const item of pat.items) {
    const c = resolveConstructor(ctx.area, ctx.program, { segments: [item], span: item.span }, elemT);
    if (c.entry === undefined) {
      diag(ctx, c.code ?? (c.ambiguous ? 'E204' : 'E201'), item.span, c.error ?? `Unknown set pattern member "${item.name}".`);
    } else if (elemT.kind !== 'error' && !isSubtype(ctorType(c.entry), elemT)) {
      diag(
        ctx,
        'E205',
        item.span,
        `Set pattern member "${item.name}" has type ${formatSemType(ctorType(c.entry))}, expected ${formatSemType(elemT)}.`,
      );
    }
  }
  return out;
}

export function checkTuplePattern(
  pat: Extract<SinglePattern, { kind: 'tuple' }>,
  rawScrutineeType: SemType,
  scrutineeType: SemType,
  ctx: CheckContext,
  checkSub: SubPatternChecker,
): Map<string, SemType> {
  const out = new Map<string, SemType>();
  if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'tuple') {
    diag(ctx, 'E205', pat.span, `Tuple pattern cannot match ${formatSemType(rawScrutineeType)}.`);
    return out;
  }
  if (scrutineeType.kind === 'tuple' && pat.elements.length !== scrutineeType.elems.length) {
    diag(ctx, 'E205', pat.span, `Tuple pattern has ${pat.elements.length} element(s), expected ${scrutineeType.elems.length}.`);
  }
  for (let i = 0; i < pat.elements.length; i++) {
    const elT = scrutineeType.kind === 'tuple' ? (scrutineeType.elems[i] ?? { kind: 'error' }) : { kind: 'error' as const };
    const subMap = checkSub(pat.elements[i]!, elT, ctx);
    for (const [k, v] of subMap) {
      if (out.has(k)) {
        diag(ctx, 'E202', pat.elements[i]!.span, `Duplicate pattern variable binding "${k}".`);
      } else {
        out.set(k, v);
      }
    }
  }
  return out;
}

export function checkRecordPattern(
  pat: Extract<SinglePattern, { kind: 'record' }>,
  rawScrutineeType: SemType,
  scrutineeType: SemType,
  ctx: CheckContext,
  checkSub: SubPatternChecker,
): Map<string, SemType> {
  const out = new Map<string, SemType>();
  let recRaw = resolveNamedTypeRefForExpr(ctx, pat.typeRef);
  if (recRaw.kind === 'error') return out;
  const tDecl =
    pat.typeRef.area !== undefined
      ? ctx.program.areas.get(pat.typeRef.area.name)?.types.get(pat.typeRef.name.name)
      : lookupType(ctx.area, pat.typeRef.name.name);
  if (tDecl?.typeParams !== undefined && tDecl.typeParams.length > 0) {
    if (
      scrutineeType.kind === 'record' &&
      scrutineeType.area === tDecl.area &&
      (scrutineeType.genericBaseName ?? scrutineeType.name) === tDecl.name &&
      scrutineeType.typeArgs !== undefined
    ) {
      const owner = ctx.program.areas.get(tDecl.area) ?? ctx.area;
      recRaw = instantiateGenericType(tDecl, scrutineeType.typeArgs, owner, ctx.program, pat.span, ctx.diags);
    }
  }
  const recT = unwrapType(recRaw);
  if (recT.kind !== 'record' && recT.kind !== 'atom') {
    diag(ctx, 'E205', pat.typeRef.span, `Record pattern expects a record or atom type, got ${formatSemType(recRaw)}.`);
    return out;
  }
  if (scrutineeType.kind !== 'error' && !isSubtype(recRaw, rawScrutineeType)) {
    diag(ctx, 'E205', pat.span, `Record pattern ${formatSemType(recRaw)} cannot match ${formatSemType(rawScrutineeType)}.`);
  }
  const seenFields = new Set<string>();
  for (const f of pat.fields) {
    if (seenFields.has(f.name.name)) {
      diag(ctx, 'E221', f.name.span, `Duplicate field "${f.name.name}" in record pattern.`);
      continue;
    }
    seenFields.add(f.name.name);
    const fT = recT.fields.get(f.name.name);
    if (fT === undefined) {
      diag(ctx, 'E221', f.name.span, `Unknown field "${f.name.name}" on ${formatSemType(recRaw)}.`);
    } else {
      const subMap = checkSub(f.pattern, fT, ctx);
      for (const [k, v] of subMap) {
        if (out.has(k)) {
          diag(ctx, 'E202', f.span, `Duplicate pattern variable binding "${k}".`);
        } else {
          out.set(k, v);
        }
      }
    }
  }
  return out;
}

export function checkVariantPattern(
  pat: Extract<SinglePattern, { kind: 'variant' }>,
  rawScrutineeType: SemType,
  scrutineeType: SemType,
  ctx: CheckContext,
  checkSub: SubPatternChecker,
): Map<string, SemType> {
  const out = new Map<string, SemType>();
  const ctor = resolveConstructor(ctx.area, ctx.program, pat.name, scrutineeType);
  if (ctor.entry === undefined) {
    diag(
      ctx,
      ctor.code ?? (ctor.ambiguous ? 'E204' : 'E201'),
      pat.name.span,
      ctor.error ?? `Unknown pattern constructor "${qnameText(pat.name)}".`,
    );
    return out;
  }
  const c = ctor.entry;
  if (c.kind === 'enum_member' || c.kind === 'lattice_rung') {
    if (pat.args.length > 0 || pat.namedFields !== undefined) {
      diag(ctx, 'E205', pat.span, `Enum/lattice member "${c.name}" does not accept payload patterns.`);
    }
    if (scrutineeType.kind !== 'error') {
      if (
        c.kind === 'enum_member' &&
        scrutineeType.kind === 'subset' &&
        scrutineeType.parentEnum.area === c.area &&
        scrutineeType.parentEnum.name === c.enumName
      ) {
        if (!scrutineeType.members.includes(c.name)) {
          diag(ctx, 'E205', pat.span, `Enum member "${c.name}" is outside subset ${formatSemType(scrutineeType)}.`);
        }
      } else if (!isSubtype(c.type, scrutineeType)) {
        diag(ctx, 'E205', pat.span, `Pattern "${c.name}" (${formatSemType(c.type)}) cannot match ${formatSemType(rawScrutineeType)}.`);
      }
    }
    return out;
  }

  let unionType: SemType = c.unionType;
  let argTypes: readonly SemType[] = c.argTypes;
  const tDecl = ctx.program.areas.get(c.area)?.types.get(c.unionName);
  if (tDecl?.typeParams !== undefined && tDecl.typeParams.length > 0) {
    if (
      scrutineeType.kind === 'union' &&
      scrutineeType.area === c.area &&
      (scrutineeType.genericBaseName ?? scrutineeType.name) === c.unionName &&
      scrutineeType.typeArgs !== undefined
    ) {
      const owner = ctx.program.areas.get(c.area) ?? ctx.area;
      unionType = instantiateGenericType(tDecl, scrutineeType.typeArgs, owner, ctx.program, pat.span, ctx.diags);
      const uInst = unwrapType(unionType);
      if (uInst.kind === 'union') argTypes = uInst.variants.get(c.name) ?? c.argTypes;
    }
  }
  if (scrutineeType.kind !== 'error' && !isSubtype(unionType, scrutineeType)) {
    diag(ctx, 'E205', pat.span, `Variant "${c.name}" (${formatSemType(unionType)}) cannot match ${formatSemType(rawScrutineeType)}.`);
  }
  if (pat.namedFields !== undefined) {
    const uInst = unwrapType(unionType);
    const namedSchema = uInst.kind === 'union' ? uInst.namedVariants?.get(c.name) : undefined;
    if (namedSchema === undefined) {
      diag(ctx, 'E205', pat.span, `Variant "${c.name}" is not a named-field variant; use positional pattern syntax.`);
      return out;
    }
    const schemaMap = new Map(namedSchema.map(f => [f.name, f.type] as const));
    const seen = new Set<string>();
    for (const fp of pat.namedFields) {
      if (seen.has(fp.name.name)) {
        diag(ctx, 'E221', fp.name.span, `Duplicate field "${fp.name.name}" in variant "${c.name}" pattern.`);
        continue;
      }
      seen.add(fp.name.name);
      const ft = schemaMap.get(fp.name.name);
      if (ft === undefined) {
        diag(ctx, 'E221', fp.name.span, `Unknown field "${fp.name.name}" on variant "${c.name}" of ${formatSemType(unionType)}.`);
        continue;
      }
      const subMap = checkSub(fp.pattern, ft, ctx);
      for (const [k, v] of subMap) {
        if (out.has(k)) {
          diag(ctx, 'E202', fp.span, `Duplicate pattern variable binding "${k}".`);
        } else {
          out.set(k, v);
        }
      }
    }
    if (!pat.hasRest) {
      for (const nf of namedSchema) {
        if (!seen.has(nf.name)) {
          diag(ctx, 'E221', pat.span, `Missing field "${nf.name}" in variant "${c.name}" pattern (add ", .." to ignore omitted fields).`);
        }
      }
    }
    return out;
  }
  const uCheck = unwrapType(unionType);
  if (uCheck.kind === 'union' && uCheck.namedVariants?.has(c.name)) {
    diag(ctx, 'E205', pat.span, `Variant "${c.name}" declares named fields; use "${c.name} { ... }" pattern syntax.`);
    return out;
  }
  if (pat.args.length !== argTypes.length) {
    diag(ctx, 'E205', pat.span, `Variant "${c.name}" expects ${argTypes.length} argument pattern(s), got ${pat.args.length}.`);
  }
  for (let i = 0; i < pat.args.length; i++) {
    const argT = argTypes[i] ?? { kind: 'error' };
    const subMap = checkSub(pat.args[i]!, argT, ctx);
    for (const [k, v] of subMap) {
      if (out.has(k)) {
        diag(ctx, 'E202', pat.args[i]!.span, `Duplicate pattern variable binding "${k}".`);
      } else {
        out.set(k, v);
      }
    }
  }
  return out;
}
