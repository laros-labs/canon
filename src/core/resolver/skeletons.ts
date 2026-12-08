import type { IdentNode } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import {
  addDiag,
  type AreaEnv,
  type CallableEntry,
  type TypeDeclEntry,
} from '../env.ts';
import {
  BUILTIN_FUNCTION_NAMES,
  BUILTIN_TYPE_NAMES,
  type LatticeSemType,
  type SemType,
} from '../types.ts';
import { populateEnumSkeleton, registerConstructor } from './enum-skeleton.ts';
import { applyLatticeMatrices, buildAndValidateLatticeOrder } from './lattice-order.ts';

function extractTypeParams(
  area: AreaEnv,
  rawParams: readonly IdentNode[] | undefined,
  ownerLabel: string,
  diags: Diagnostic[],
): readonly string[] | undefined {
  if (rawParams === undefined || rawParams.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tp of rawParams) {
    if (BUILTIN_TYPE_NAMES.has(tp.name)) {
      addDiag(diags, 'E203', area.file, tp.span, `Type parameter "${tp.name}" on ${ownerLabel} shadows built-in type.`, { area: area.areaName });
    }
    if (seen.has(tp.name)) {
      addDiag(diags, 'E202', area.file, tp.span, `Duplicate type parameter "${tp.name}" on ${ownerLabel}.`, { area: area.areaName });
      continue;
    }
    seen.add(tp.name);
    out.push(tp.name);
  }
  return out;
}

export function populateAreaSkeletons(area: AreaEnv, diags: Diagnostic[]): void {
  const addType = (name: string, entry: TypeDeclEntry) => {
    if (BUILTIN_TYPE_NAMES.has(name)) {
      addDiag(
        diags,
        'E203',
        area.file,
        entry.span,
        `Declaration "${name}" shadows built-in type "${name}".`,
        { area: area.areaName },
      );
    }
    if (area.types.has(name)) {
      addDiag(
        diags,
        'E202',
        area.file,
        entry.span,
        `Duplicate type declaration "${name}" in area "${area.areaName}".`,
        { area: area.areaName },
      );
      return false;
    }
    area.types.set(name, entry);
    return true;
  };

  const addCallable = (name: string, entry: CallableEntry) => {
    if (BUILTIN_FUNCTION_NAMES.has(name)) {
      addDiag(
        diags,
        'E203',
        area.file,
        entry.span,
        `Callable "${name}" shadows built-in function "${name}".`,
        { area: area.areaName },
      );
    }
    if (area.callables.has(name)) {
      addDiag(
        diags,
        'E202',
        area.file,
        entry.span,
        `Duplicate callable declaration "${name}" in area "${area.areaName}".`,
        { area: area.areaName },
      );
      return false;
    }
    area.callables.set(name, entry);
    return true;
  };

  for (const clause of area.header.clauses) {
    if (clause.kind === 'binds_fn' && clause.sig !== undefined) {
      addCallable(clause.name.name, {
        kind: 'binds_fn',
        area: area.areaName,
        name: clause.name.name,
        params: [],
        returnType: { kind: 'error' },
        purity: 'pure',
        external: true,
        span: clause.name.span,
      });
    }
  }

  for (const decl of area.spec.decls) {
    switch (decl.kind) {
      case 'LatticeDecl': {
        const seenRungs = new Set<string>();
        const rungs: string[] = [];
        for (const r of decl.rungs) {
          if (seenRungs.has(r.name)) {
            if (decl.chains === undefined) {
              addDiag(
                diags,
                'E202',
                area.file,
                r.span,
                `Duplicate lattice rung "${r.name}" in lattice "${decl.name.name}".`,
                { area: area.areaName },
              );
            }
            continue;
          }
          seenRungs.add(r.name);
          rungs.push(r.name);
        }
        let semType: LatticeSemType = {
          kind: 'lattice',
          area: area.areaName,
          name: decl.name.name,
          members: rungs,
        };
        const matrices = buildAndValidateLatticeOrder(decl, rungs, area, diags);
        if (matrices !== null) {
          semType = applyLatticeMatrices(semType, matrices);
        }
        addType(decl.name.name, {
          area: area.areaName,
          name: decl.name.name,
          semType,
          span: decl.name.span,
          decl,
        });
        for (const r of rungs) {
          registerConstructor(area.constructors, area.qualifiedConstructors, decl.name.name, {
            kind: 'lattice_rung',
            area: area.areaName,
            latticeName: decl.name.name,
            name: r,
            type: semType,
          });
        }
        break;
      }

      case 'EnumDecl':
        populateEnumSkeleton(area, decl, addType, diags);
        break;

      case 'RecordDecl': {
        const typeParams = extractTypeParams(area, decl.typeParams, `record "${decl.name.name}"`, diags);
        const maxDepth = decl.maxDepth?.value;
        const semType: SemType = {
          kind: 'record',
          area: area.areaName,
          name: decl.name.name,
          ...(decl.isRec ? { isRec: true } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
          fields: new Map(),
        };
        addType(decl.name.name, {
          area: area.areaName,
          name: decl.name.name,
          semType,
          span: decl.name.span,
          decl,
          ...(typeParams !== undefined ? { typeParams } : {}),
          ...(decl.isRec ? { isRec: true } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
        });
        break;
      }

      case 'AtomDecl': {
        const semType: SemType = {
          kind: 'atom',
          area: area.areaName,
          name: decl.name.name,
          fields: new Map(),
        };
        addType(decl.name.name, {
          area: area.areaName,
          name: decl.name.name,
          semType,
          span: decl.name.span,
          decl,
        });
        break;
      }

      case 'EntityDecl': {
        const semType: SemType = {
          kind: 'entity',
          area: area.areaName,
          name: decl.name.name,
          fields: new Map(),
        };
        addType(decl.name.name, {
          area: area.areaName,
          name: decl.name.name,
          semType,
          span: decl.name.span,
          decl,
        });
        break;
      }

      case 'TypeDecl': {
        if (decl.def.kind === 'opaque') {
          addType(decl.name.name, {
            area: area.areaName,
            name: decl.name.name,
            semType: { kind: 'opaque', area: area.areaName, name: decl.name.name },
            span: decl.name.span,
            decl,
          });
          break;
        }
        const typeParams = extractTypeParams(area, decl.typeParams, `type "${decl.name.name}"`, diags);
        const maxDepth = decl.maxDepth?.value;
        if (decl.def.kind === 'union') {
          const variants = new Map<string, readonly SemType[]>();
          const semType: SemType = {
            kind: 'union',
            area: area.areaName,
            name: decl.name.name,
            ...(decl.isRec ? { isRec: true } : {}),
            ...(maxDepth !== undefined ? { maxDepth } : {}),
            variants,
          };
          addType(decl.name.name, {
            area: area.areaName,
            name: decl.name.name,
            semType,
            span: decl.name.span,
            decl,
            ...(typeParams !== undefined ? { typeParams } : {}),
            ...(decl.isRec ? { isRec: true } : {}),
            ...(maxDepth !== undefined ? { maxDepth } : {}),
          });
          for (const v of decl.def.variants) {
            if (variants.has(v.name.name)) {
              addDiag(
                diags,
                'E202',
                area.file,
                v.name.span,
                `Duplicate variant "${v.name.name}" in union type "${decl.name.name}".`,
                { area: area.areaName },
              );
              continue;
            }
            variants.set(v.name.name, []);
            registerConstructor(area.constructors, area.qualifiedConstructors, decl.name.name, {
              kind: 'union_variant',
              area: area.areaName,
              unionName: decl.name.name,
              name: v.name.name,
              argTypes: [],
              unionType: semType,
            });
          }
        } else {
          addType(decl.name.name, {
            area: area.areaName,
            name: decl.name.name,
            semType: { kind: 'error' },
            span: decl.name.span,
            decl,
            isAlias: true,
            ...(typeParams !== undefined ? { typeParams } : {}),
            ...(decl.isRec ? { isRec: true } : {}),
            ...(maxDepth !== undefined ? { maxDepth } : {}),
            ...(decl.def.where !== undefined ? { aliasWhere: decl.def.where } : {}),
          });
        }
        break;
      }

      case 'RuleDecl': {
        const typeParams = extractTypeParams(area, decl.typeParams, `rule "${decl.name.name}"`, diags);
        addCallable(decl.name.name, {
          kind: 'rule',
          area: area.areaName,
          name: decl.name.name,
          ...(typeParams !== undefined ? { typeParams } : {}),
          params: [],
          returnType: { kind: 'error' },
          purity: 'pure',
          decl,
          span: decl.name.span,
        });
        break;
      }

      case 'GridDecl':
        addCallable(decl.name.name, {
          kind: 'grid',
          area: area.areaName,
          name: decl.name.name,
          params: [],
          returnType: { kind: 'error' },
          purity: 'pure',
          decl,
          span: decl.name.span,
        });
        break;

      case 'ActionDecl':
        addCallable(decl.name.name, {
          kind: 'action',
          area: area.areaName,
          name: decl.name.name,
          params: [],
          returnType: { kind: 'unit' },
          errorType: { kind: 'never' },
          decl,
          span: decl.name.span,
        });
        break;

      case 'StateDecl':
      case 'AssumeDecl':
      case 'InvariantDecl':
      case 'LawDecl':
      case 'SweepDecl':
      case 'ExampleDecl':
        break;
    }
  }
}
