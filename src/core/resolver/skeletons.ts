import { canonicalTargetId } from '../target.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv } from '../env.ts';
import type { LatticeSemType, SemType } from '../types.ts';
import { populateEnumSkeleton, registerConstructor } from './enum-skeleton.ts';
import { applyLatticeMatrices, buildAndValidateLatticeOrder } from './lattice-order.ts';
import { collectUniqueTags, createSkeletonRegistrars, extractTypeParams } from './skeleton-helpers.ts';

export function populateAreaSkeletons(area: AreaEnv, diags: Diagnostic[]): void {
  const { addType, addCallable } = createSkeletonRegistrars(area, diags);

  const bindsFnTargets = new Map<string, Set<string>>();
  for (const clause of area.header.clauses) {
    if (clause.kind === 'binds_fn' && clause.sig !== undefined) {
      const tKey = clause.forTarget !== undefined ? canonicalTargetId(clause.forTarget.name) : '*';
      const seen = bindsFnTargets.get(clause.name.name);
      if (seen !== undefined && !seen.has('*') && tKey !== '*' && !seen.has(tKey)) {
        seen.add(tKey);
        continue;
      }
      bindsFnTargets.set(clause.name.name, new Set([tKey]));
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
                fileForSpan(area, r.span),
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
        let semType: LatticeSemType = { kind: 'lattice', area: area.areaName, name: decl.name.name, members: rungs };
        const matrices = buildAndValidateLatticeOrder(decl, rungs, area, diags);
        if (matrices !== null) {
          semType = applyLatticeMatrices(semType, matrices);
        }
        addType(decl.name.name, { area: area.areaName, name: decl.name.name, semType, span: decl.name.span, decl });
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
          ...(decl.codecOpts !== undefined ? { codecOpts: decl.codecOpts } : {}),
          ...(typeParams !== undefined ? { typeParams } : {}),
          ...(decl.isRec ? { isRec: true } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
        });
        break;
      }

      case 'AtomDecl': {
        const semType: SemType = { kind: 'atom', area: area.areaName, name: decl.name.name, fields: new Map() };
        addType(decl.name.name, { area: area.areaName, name: decl.name.name, semType, span: decl.name.span, decl });
        break;
      }

      case 'EntityDecl': {
        const semType: SemType = { kind: 'entity', area: area.areaName, name: decl.name.name, fields: new Map() };
        addType(decl.name.name, { area: area.areaName, name: decl.name.name, semType, span: decl.name.span, decl });
        break;
      }

      case 'ConstDecl': {
        if (area.consts?.has(decl.name.name)) {
          addDiag(diags, 'E202', fileForSpan(area, decl.name.span), decl.name.span, `Duplicate const "${decl.name.name}".`, {
            area: area.areaName,
          });
          break;
        }
        area.consts?.set(decl.name.name, {
          name: decl.name.name,
          area: area.areaName,
          isPub: decl.isPub === true,
          type: { kind: 'error' },
          decl,
        });
        break;
      }

      case 'MixinDecl': {
        if (area.mixins?.has(decl.name.name)) {
          addDiag(diags, 'E202', fileForSpan(area, decl.name.span), decl.name.span, `Duplicate mixin "${decl.name.name}".`, {
            area: area.areaName,
          });
          break;
        }
        area.mixins?.set(decl.name.name, {
          name: decl.name.name,
          area: area.areaName,
          isPub: decl.isPub === true,
          decl,
          fields: new Map(),
        });
        break;
      }

      case 'ViewDecl': {
        if (area.views?.has(decl.name.name)) {
          addDiag(diags, 'E202', fileForSpan(area, decl.name.span), decl.name.span, `Duplicate view "${decl.name.name}".`, {
            area: area.areaName,
          });
          break;
        }
        const outputFields = new Map<string, SemType>();
        area.views?.set(decl.name.name, {
          name: decl.name.name,
          area: area.areaName,
          isPub: decl.isPub === true,
          sourceType: { kind: 'error' },
          params: [],
          outputFields,
          wireNames: new Map(),
          decl,
        });
        addType(decl.name.name, {
          area: area.areaName,
          name: decl.name.name,
          semType: { kind: 'record', area: area.areaName, name: decl.name.name, fields: outputFields },
          span: decl.name.span,
          decl,
        });
        break;
      }

      case 'WorkflowDecl': {
        if (area.workflows.has(decl.name.name) || area.callables.has(decl.name.name)) {
          addDiag(diags, 'E202', fileForSpan(area, decl.name.span), decl.name.span, `Duplicate workflow "${decl.name.name}".`, {
            area: area.areaName,
          });
          break;
        }
        area.workflows.set(decl.name.name, decl);
        area.workflowSigs?.set(decl.name.name, {
          name: decl.name.name,
          area: area.areaName,
          isPub: decl.isPub === true,
          params: [],
          returnType: { kind: 'error' },
          decl,
        });
        break;
      }

      case 'TypeDecl': {
        if (decl.def.kind === 'opaque') {
          const typeParams = extractTypeParams(area, decl.typeParams, `opaque type "${decl.name.name}"`, diags);
          addType(decl.name.name, {
            area: area.areaName,
            name: decl.name.name,
            semType: { kind: 'opaque', area: area.areaName, name: decl.name.name },
            span: decl.name.span,
            decl,
            ...(typeParams !== undefined ? { typeParams } : {}),
          });
          break;
        }
        const typeParams = extractTypeParams(area, decl.typeParams, `type "${decl.name.name}"`, diags);
        const maxDepth = decl.maxDepth?.value;
        if (decl.def.kind === 'union') {
          const variants = new Map<string, readonly SemType[]>();
          const namedVariants = new Map<string, readonly import('../types.ts').NamedVariantField[]>();
          const semType: SemType = {
            kind: 'union',
            area: area.areaName,
            name: decl.name.name,
            ...(decl.isRec ? { isRec: true } : {}),
            ...(maxDepth !== undefined ? { maxDepth } : {}),
            variants,
            namedVariants,
          };
          addType(decl.name.name, {
            area: area.areaName,
            name: decl.name.name,
            semType,
            span: decl.name.span,
            decl,
            ...(decl.codecOpts !== undefined ? { codecOpts: decl.codecOpts } : {}),
            ...(typeParams !== undefined ? { typeParams } : {}),
            ...(decl.isRec ? { isRec: true } : {}),
            ...(maxDepth !== undefined ? { maxDepth } : {}),
          });
          for (const v of decl.def.variants) {
            if (variants.has(v.name.name)) {
              addDiag(
                diags,
                'E202',
                fileForSpan(area, v.name.span),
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
            ...(decl.codecOpts !== undefined ? { codecOpts: decl.codecOpts } : {}),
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
          ...(decl.isGhost ? { isGhost: true } : {}),
          ...(decl.isRec ? { isRec: true } : {}),
          ...(decl.maxDepth !== undefined ? { maxDepth: decl.maxDepth.value } : {}),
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

      case 'CheckDecl':
        addCallable(decl.name.name, {
          kind: 'check',
          area: area.areaName,
          name: decl.name.name,
          params: [],
          errorType: { kind: 'never' },
          purity: 'pure',
          decl,
          span: decl.name.span,
        });
        break;

      case 'EffectDecl':
        addCallable(decl.name.name, { kind: 'effect', area: area.areaName, name: decl.name.name, params: [], decl, span: decl.name.span });
        break;

      case 'QueryDecl':
        addCallable(decl.name.name, {
          kind: 'query',
          area: area.areaName,
          name: decl.name.name,
          tags: collectUniqueTags(area, decl.tags, `query "${decl.name.name}"`, diags),
          params: [],
          returnType: { kind: 'unit' },
          errorType: { kind: 'never' },
          decl,
          span: decl.name.span,
        });
        break;

      case 'ActionDecl':
        addCallable(decl.name.name, {
          kind: 'action',
          area: area.areaName,
          name: decl.name.name,
          isEnv: decl.isEnv,
          tags: collectUniqueTags(area, decl.tags, `action "${decl.name.name}"`, diags),
          params: [],
          returnType: { kind: 'unit' },
          errorType: { kind: 'never' },
          decl,
          span: decl.name.span,
        });
        break;

      case 'ExternFnDecl': {
        const typeParams = extractTypeParams(area, decl.typeParams, `extern fn "${decl.name.name}"`, diags);
        addCallable(decl.name.name, {
          kind: 'binds_fn',
          area: area.areaName,
          name: decl.name.name,
          isExternFn: true,
          ...(decl.isPub === true ? { isPub: true } : {}),
          ...(typeParams !== undefined ? { typeParams } : {}),
          params: [],
          returnType: { kind: 'error' },
          purity: 'pure',
          external: true,
          span: decl.name.span,
        });
        break;
      }

      case 'StateDecl':
      case 'AssumeDecl':
      case 'InvariantDecl':
      case 'LawDecl':
      case 'SweepDecl':
      case 'ExampleDecl':
      case 'SectionDecl':
      case 'ProseDecl':
        break;
    }
  }
}
