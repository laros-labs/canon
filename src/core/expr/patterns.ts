import type { Pattern } from '../ast.ts';
import {
  formatSemType,
  lub,
  unwrapType,
  type SemType,
} from '../types.ts';
import {
  checkBuiltinShadowing,
  diag,
  resolveNamedTypeRefForExpr,
  type CheckContext,
} from './context.ts';
import { shareParentEnum } from './helpers.ts';
import {
  checkRecordPattern,
  checkSetPattern,
  checkTuplePattern,
  checkVariantPattern,
} from './patterns-complex.ts';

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

    case 'set':
      return checkSetPattern(pat, rawScrutineeType, scrutineeType, ctx);

    case 'tuple':
      return checkTuplePattern(pat, rawScrutineeType, scrutineeType, ctx, checkPattern);

    case 'record':
      return checkRecordPattern(pat, rawScrutineeType, scrutineeType, ctx, checkPattern);

    case 'variant':
      return checkVariantPattern(pat, rawScrutineeType, scrutineeType, ctx, checkPattern);
  }
}
