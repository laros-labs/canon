import type { Pattern } from '../ast.ts';
import { ctorType, resolveConstructor } from '../env.ts';
import {
  formatSemType,
  isSubtype,
  lub,
  unwrapType,
  type SemType,
} from '../types.ts';
import {
  checkBuiltinShadowing,
  diag,
  qnameText,
  resolveNamedTypeRefForExpr,
  type CheckContext,
} from './context.ts';
import { shareParentEnum } from './helpers.ts';

export function checkPattern(
  pat: Pattern,
  rawScrutineeType: SemType,
  ctx: CheckContext,
): Map<string, SemType> {
  const scrutineeType = unwrapType(rawScrutineeType);
  if (pat.kind === 'any_of') {
    if (pat.items.length === 0) return new Map();
    const firstMap = checkPattern(pat.items[0]!, rawScrutineeType, ctx);
    for (let i = 1; i < pat.items.length; i++) {
      const nextMap = checkPattern(pat.items[i]!, rawScrutineeType, ctx);
      if (nextMap.size !== firstMap.size) {
        diag(
          ctx,
          'E224',
          pat.items[i]!.span,
          'Disjunction pattern branches must bind the exact same variable names and types.',
        );
        continue;
      }
      for (const [k, ft] of firstMap) {
        const nt = nextMap.get(k);
        if (nt === undefined) {
          diag(
            ctx,
            'E224',
            pat.items[i]!.span,
            `Disjunction pattern branch omits variable "${k}".`,
          );
        } else if (lub(ft, nt) === null) {
          diag(
            ctx,
            'E224',
            pat.items[i]!.span,
            `Disjunction pattern binds "${k}" with incompatible types: ${formatSemType(ft)} vs ${formatSemType(nt)}.`,
          );
        } else {
          const joined = lub(ft, nt);
          if (joined !== null) firstMap.set(k, joined);
        }
      }
    }
    return firstMap;
  }

  const out = new Map<string, SemType>();
  switch (pat.kind) {
    case 'wildcard':
      return out;

    case 'paren':
      return checkPattern(pat.inner, rawScrutineeType, ctx);

    case 'in_subset': {
      const subT = resolveNamedTypeRefForExpr(ctx, pat.subset);
      if (subT.kind === 'error') return out;
      if (subT.kind !== 'subset') {
        diag(
          ctx,
          'E205',
          pat.subset.span,
          `"in ${pat.subset.name.name}" pattern requires a subset type, got ${formatSemType(subT)}.`,
        );
        return out;
      }
      if (scrutineeType.kind !== 'error' && !shareParentEnum(scrutineeType, subT)) {
        diag(
          ctx,
          'E205',
          pat.span,
          `Subset pattern "in ${subT.name}" cannot match ${formatSemType(rawScrutineeType)}.`,
        );
      }
      return out;
    }

    case 'bool': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'bool') {
        diag(
          ctx,
          'E205',
          pat.span,
          `Boolean pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
      }
      return out;
    }

    case 'none': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'option') {
        diag(
          ctx,
          'E205',
          pat.span,
          `"none" pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
      }
      return out;
    }

    case 'some': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'option') {
        diag(
          ctx,
          'E205',
          pat.span,
          `"some(...)" pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
        return checkPattern(pat.inner, { kind: 'error' }, ctx);
      }
      return checkPattern(
        pat.inner,
        scrutineeType.kind === 'option' ? scrutineeType.elem : { kind: 'error' },
        ctx,
      );
    }

    case 'ok': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'result') {
        diag(
          ctx,
          'E205',
          pat.span,
          `"ok(...)" pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
        return checkPattern(pat.inner, { kind: 'error' }, ctx);
      }
      return checkPattern(
        pat.inner,
        scrutineeType.kind === 'result' ? scrutineeType.ok : { kind: 'error' },
        ctx,
      );
    }

    case 'err': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'result') {
        diag(
          ctx,
          'E205',
          pat.span,
          `"err(...)" pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
        return checkPattern(pat.inner, { kind: 'error' }, ctx);
      }
      return checkPattern(
        pat.inner,
        scrutineeType.kind === 'result' ? scrutineeType.err : { kind: 'error' },
        ctx,
      );
    }

    case 'binder': {
      let bindT = rawScrutineeType;
      if (pat.subset !== undefined) {
        const subT = resolveNamedTypeRefForExpr(ctx, pat.subset);
        if (subT.kind !== 'error') {
          if (subT.kind !== 'subset' && subT.kind !== 'enum') {
            diag(
              ctx,
              'E205',
              pat.subset.span,
              `"let ${pat.name.name} in ..." requires an enum subset, got ${formatSemType(subT)}.`,
            );
          } else if (scrutineeType.kind !== 'error' && !shareParentEnum(scrutineeType, subT)) {
            diag(
              ctx,
              'E205',
              pat.span,
              `Pattern subset ${formatSemType(subT)} does not match ${formatSemType(rawScrutineeType)}.`,
            );
          } else {
            bindT = subT;
          }
        }
      }
      checkBuiltinShadowing(ctx, pat.name, 'Pattern variable');
      out.set(pat.name.name, bindT);
      return out;
    }

    case 'set': {
      if (scrutineeType.kind !== 'error' && scrutineeType.kind !== 'set') {
        diag(
          ctx,
          'E205',
          pat.span,
          `Set pattern cannot match ${formatSemType(rawScrutineeType)}.`,
        );
        return out;
      }
      const elemT = scrutineeType.kind === 'set' ? scrutineeType.elem : { kind: 'error' as const };
      for (const item of pat.items) {
        const c = resolveConstructor(
          ctx.area,
          ctx.program,
          { segments: [item], span: item.span },
          elemT,
        );
        if (c.entry === undefined) {
          diag(
            ctx,
            c.code ?? (c.ambiguous ? 'E204' : 'E201'),
            item.span,
            c.error ?? `Unknown set pattern member "${item.name}".`,
          );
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

    case 'record': {
      const recRaw = resolveNamedTypeRefForExpr(ctx, pat.typeRef);
      if (recRaw.kind === 'error') return out;
      const recT = unwrapType(recRaw);
      if (recT.kind !== 'record' && recT.kind !== 'atom') {
        diag(
          ctx,
          'E205',
          pat.typeRef.span,
          `Record pattern expects a record or atom type, got ${formatSemType(recRaw)}.`,
        );
        return out;
      }
      if (scrutineeType.kind !== 'error' && !isSubtype(recRaw, rawScrutineeType)) {
        diag(
          ctx,
          'E205',
          pat.span,
          `Record pattern ${formatSemType(recRaw)} cannot match ${formatSemType(rawScrutineeType)}.`,
        );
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
          diag(
            ctx,
            'E221',
            f.name.span,
            `Unknown field "${f.name.name}" on ${formatSemType(recRaw)}.`,
          );
        } else {
          const subMap = checkPattern(f.pattern, fT, ctx);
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

    case 'variant': {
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
        if (pat.args.length > 0) {
          diag(
            ctx,
            'E205',
            pat.span,
            `Enum/lattice member "${c.name}" does not accept payload patterns.`,
          );
        }
        if (scrutineeType.kind !== 'error') {
          if (
            c.kind === 'enum_member' &&
            scrutineeType.kind === 'subset' &&
            scrutineeType.parentEnum.area === c.area &&
            scrutineeType.parentEnum.name === c.enumName
          ) {
            if (!scrutineeType.members.includes(c.name)) {
              diag(
                ctx,
                'E205',
                pat.span,
                `Enum member "${c.name}" is outside subset ${formatSemType(scrutineeType)}.`,
              );
            }
          } else if (!isSubtype(c.type, scrutineeType)) {
            diag(
              ctx,
              'E205',
              pat.span,
              `Pattern "${c.name}" (${formatSemType(c.type)}) cannot match ${formatSemType(rawScrutineeType)}.`,
            );
          }
        }
        return out;
      }

      if (scrutineeType.kind !== 'error' && !isSubtype(c.unionType, scrutineeType)) {
        diag(
          ctx,
          'E205',
          pat.span,
          `Variant "${c.name}" (${formatSemType(c.unionType)}) cannot match ${formatSemType(rawScrutineeType)}.`,
        );
      }
      if (pat.args.length !== c.argTypes.length) {
        diag(
          ctx,
          'E205',
          pat.span,
          `Variant "${c.name}" expects ${c.argTypes.length} argument pattern(s), got ${pat.args.length}.`,
        );
      }
      for (let i = 0; i < pat.args.length; i++) {
        const argT = c.argTypes[i] ?? { kind: 'error' };
        const subMap = checkPattern(pat.args[i]!, argT, ctx);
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
  }
}
