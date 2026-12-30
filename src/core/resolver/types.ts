import type { IdentNode, TypeExpr } from '../ast.ts';
import { checkNumericEnumMember, checkRecordMixin } from '../canon_core.rules.canon.ts';
import { extractRawCodecOpts, parseAstCodecOpts } from '../config-codec.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, resolveNamedTypeRef, resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import { BUILTIN_FUNCTION_NAMES, BUILTIN_TYPE_NAMES, formatSemType, typeEquals, type SemEntityField, type SemType } from '../types.ts';
import { applyEntityMixinSpreads, resolveAreaMixins } from '../checker/mixins-check.ts';
import { withTypeParams } from './generics.ts';
import { createMixinResolutionState, expandNamedVariantMixins, resolveRecordDeclWithMixins } from './record-mixins.ts';

function resolveParams(
  area: AreaEnv,
  program: ProgramEnv,
  params: readonly { readonly name: IdentNode; readonly type: TypeExpr; readonly span: Span }[],
  diags: Diagnostic[],
) {
  const seen = new Set<string>();
  const out = [];
  for (const p of params) {
    if (seen.has(p.name.name)) {
      addDiag(diags, 'E202', fileForSpan(area, p.name.span), p.name.span, `Duplicate parameter name "${p.name.name}".`, {
        area: area.areaName,
      });
      continue;
    }
    if (BUILTIN_FUNCTION_NAMES.has(p.name.name) || BUILTIN_TYPE_NAMES.has(p.name.name)) {
      addDiag(diags, 'E203', fileForSpan(area, p.name.span), p.name.span, `Parameter "${p.name.name}" shadows built-in "${p.name.name}".`, {
        area: area.areaName,
      });
    }
    seen.add(p.name.name);
    const type = resolveTypeExpr(area, program, p.type, diags);
    out.push({ name: p.name.name, type, span: p.span });
  }
  return out;
}

export function resolveAreaAliases(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'TypeDecl' || decl.def.kind !== 'alias') continue;
    const entry = area.types.get(decl.name.name);
    if (entry === undefined || entry.semType.kind !== 'error') continue;
    const visited = new Set<string>([`${area.areaName}::${decl.name.name}`]);
    const def = decl.def;
    const base = withTypeParams(area, decl.typeParams, () => resolveTypeExpr(area, program, def.base, diags, visited));
    let stampedBase = base;
    if (entry.aliasWhere === undefined && base.kind === 'bytes') {
      const hasBindsSchema = area.bindsSchemaTargets.has(decl.name.name);
      if (entry.codecOpts !== undefined || hasBindsSchema || base.area === undefined) {
        stampedBase = { ...base, area: area.areaName, name: decl.name.name };
      }
    }
    entry.semType =
      entry.aliasWhere !== undefined && base.kind !== 'error'
        ? { kind: 'refined_alias', area: area.areaName, name: decl.name.name, base, where: entry.aliasWhere }
        : stampedBase;
  }
}

export function resolveAreaTypesAndSigs(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const seenExternalBindFns = new Set<string>();
  const mixinState = createMixinResolutionState();
  for (const clause of area.header.clauses) {
    if (clause.kind === 'owns_enum') {
      for (const e of clause.enums) {
        const entry = area.types.get(e.name);
        if (entry === undefined) {
          const imported = area.importedTypes.get(e.name);
          if (imported !== undefined) {
            addDiag(
              diags,
              'E508',
              area.file,
              e.span,
              `"owns enum" cannot claim "${e.name}" because it is imported from area "${imported.area}".`,
              { area: area.areaName },
            );
          } else {
            addDiag(diags, 'E201', area.file, e.span, `Unknown enum or lattice "${e.name}" in "owns enum".`, { area: area.areaName });
          }
        } else if (entry.semType.kind !== 'enum' && entry.semType.kind !== 'lattice') {
          addDiag(
            diags,
            'E508',
            area.file,
            e.span,
            `"owns enum" target "${e.name}" must be an enum or lattice, got ${formatSemType(entry.semType)}.`,
            { area: area.areaName },
          );
        } else if (!area.bindsSchemaTargets.has(e.name)) {
          addDiag(diags, 'E508', area.file, e.span, `Owned enum "${e.name}" requires a matching "binds schema ${e.name} = ..." binding.`, {
            area: area.areaName,
          });
        }
      }
    } else if (clause.kind === 'binds_schema') {
      const t = resolveNamedTypeRef(area, program, clause.target, diags);
      if (
        t.kind !== 'error' &&
        t.kind !== 'record' &&
        t.kind !== 'entity' &&
        t.kind !== 'atom' &&
        t.kind !== 'enum' &&
        t.kind !== 'lattice' &&
        t.kind !== 'opaque' &&
        t.kind !== 'union' &&
        t.kind !== 'subset'
      ) {
        addDiag(diags, 'E508', area.file, clause.target.span, `Invalid "binds schema" target "${clause.target.name.name}".`, {
          area: area.areaName,
        });
      } else if (t.kind === 'enum' && t.intValues !== undefined) {
        const raw = extractRawCodecOpts(clause);
        const parsed = raw !== undefined ? parseAstCodecOpts(raw) : undefined;
        const hasStr = parsed?.enum_variants !== undefined || parsed?.strip_prefix !== undefined;
        if (hasStr && checkNumericEnumMember(true, true, false, true) === 'num_enum_reject_string_codec') {
          addDiag(
            diags,
            'E337',
            area.file,
            raw?.span ?? clause.span,
            `Numeric enum "${clause.target.name.name}" cannot use string codec options ("enum_variants" or "strip_prefix").`,
            { area: area.areaName },
          );
        }
      }
    } else if (clause.kind === 'binds_fn' && clause.sig !== undefined) {
      const entry = area.callables.get(clause.name.name);
      if (entry !== undefined && entry.kind === 'binds_fn') {
        const nextParams = resolveParams(area, program, clause.sig.params, diags);
        const nextRet = resolveTypeExpr(area, program, clause.sig.returnType, diags);
        if (seenExternalBindFns.has(clause.name.name)) {
          const matches =
            nextParams.length === entry.params.length &&
            typeEquals(nextRet, entry.returnType) &&
            nextParams.every((p, i) => typeEquals(p.type, entry.params[i]!.type));
          if (!matches) {
            addDiag(diags, 'E205', area.file, clause.span, `Conflicting "binds fn" signatures for "${clause.name.name}" across targets.`, {
              area: area.areaName,
            });
          }
        } else {
          seenExternalBindFns.add(clause.name.name);
          entry.params = nextParams;
          entry.returnType = nextRet;
        }
      }
    }
  }

  // Pass 1: resolve all records first (lazily resolves pure mixins referenced by records, sharing cycle state).
  for (const decl of area.spec.decls) {
    if (decl.kind === 'RecordDecl') {
      resolveRecordDeclWithMixins(area, program, decl, mixinState, diags);
    } else if (decl.kind === 'ExternFnDecl') {
      const entry = area.callables.get(decl.name.name);
      if (entry !== undefined && entry.kind === 'binds_fn' && entry.isExternFn === true) {
        const prevTypeParams = area.activeTypeParams;
        if (entry.typeParams !== undefined && entry.typeParams.length > 0) {
          area.activeTypeParams = new Set(entry.typeParams);
        }
        try {
          entry.params = resolveParams(area, program, decl.params, diags);
          entry.returnType = resolveTypeExpr(area, program, decl.returnType, diags);
        } finally {
          area.activeTypeParams = prevTypeParams;
        }
      }
    }
  }
  // Pass 2: resolve all mixins now that record fields are populated (detects record<->mixin cycles and E333 collisions).
  resolveAreaMixins(area, program, (te, ds) => resolveTypeExpr(area, program, te, ds), diags, mixinState);

  for (const decl of area.spec.decls) {
    switch (decl.kind) {
      case 'ConstDecl': {
        const info = area.consts?.get(decl.name.name);
        if (info !== undefined) {
          info.type = resolveTypeExpr(area, program, decl.type, diags);
        }
        break;
      }
      case 'MixinDecl':
        break;
      case 'ViewDecl': {
        const info = area.views?.get(decl.name.name);
        if (info !== undefined) {
          info.params = resolveParams(area, program, decl.params, diags);
        }
        break;
      }
      case 'WorkflowDecl': {
        const info = area.workflowSigs?.get(decl.name.name);
        if (info !== undefined) {
          info.params = resolveParams(area, program, decl.params, diags);
          info.returnType = resolveTypeExpr(area, program, decl.returnType, diags);
        }
        break;
      }
      case 'RecordDecl':
        break;

      case 'AtomDecl': {
        const entry = area.types.get(decl.name.name);
        if (entry === undefined || entry.semType.kind !== 'atom') break;
        const fields = entry.semType.fields as Map<string, SemType>;
        for (const f of decl.fields) {
          if (fields.has(f.name.name)) {
            addDiag(
              diags,
              'E202',
              fileForSpan(area, f.name.span),
              f.name.span,
              `Duplicate field "${f.name.name}" in atom "${decl.name.name}".`,
              { area: area.areaName },
            );
            continue;
          }
          fields.set(f.name.name, resolveTypeExpr(area, program, f.type, diags));
        }
        break;
      }

      case 'EntityDecl': {
        const entry = area.types.get(decl.name.name);
        if (entry === undefined || entry.semType.kind !== 'entity') break;
        const fields = entry.semType.fields as Map<string, SemEntityField>;
        const entityMeta = entry.semType as {
          keyField?: string;
          indexes?: readonly { readonly kind: 'index' | 'unique'; readonly name: string; readonly fields: readonly string[] }[];
          acyclics?: readonly { readonly field: string; readonly maxHops: number }[];
        };
        for (const f of decl.fields) {
          if (fields.has(f.name.name)) {
            addDiag(
              diags,
              'E202',
              fileForSpan(area, f.name.span),
              f.name.span,
              `Duplicate field "${f.name.name}" in entity "${decl.name.name}".`,
              { area: area.areaName },
            );
            continue;
          }
          fields.set(f.name.name, {
            ...(f.isGhost ? { isGhost: true } : {}),
            ...(f.isKey ? { isKey: true } : {}),
            mutability: f.mutability,
            type: resolveTypeExpr(area, program, f.type, diags),
            ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
          });
          if (f.isKey && entityMeta.keyField === undefined) {
            entityMeta.keyField = f.name.name;
          }
        }
        applyEntityMixinSpreads(decl.name.name, decl.mixins, fields, area, program, 'spread_host_entity', diags);
        if (decl.indexes !== undefined && decl.indexes.length > 0) {
          entityMeta.indexes = decl.indexes.map(idx => ({ kind: idx.kind, name: idx.name.name, fields: idx.fields.map(f => f.name) }));
        }
        if (decl.acyclics !== undefined && decl.acyclics.length > 0) {
          entityMeta.acyclics = decl.acyclics.map(ac => ({
            field: ac.field.name,
            maxHops:
              ac.maxHops !== undefined
                ? ac.isNegative
                  ? -Number(ac.maxHops.value)
                  : Number(ac.maxHops.value)
                : ac.maxHopsRef !== undefined
                  ? (area.constInts?.get(ac.maxHopsRef.name) ?? 32)
                  : 32,
          }));
        }
        break;
      }

      case 'TypeDecl': {
        const entry = area.types.get(decl.name.name);
        if (entry === undefined) break;
        if (decl.def.kind === 'union' && entry.semType.kind === 'union') {
          const variants = entry.semType.variants as Map<string, readonly SemType[]>;
          const namedVariants = entry.semType.namedVariants as Map<string, readonly import('../types.ts').NamedVariantField[]> | undefined;
          const seenVariants = new Set<string>();
          withTypeParams(area, decl.typeParams, () => {
            for (const v of decl.def.kind === 'union' ? decl.def.variants : []) {
              if (seenVariants.has(v.name.name)) continue;
              seenVariants.add(v.name.name);
              let argTypes: readonly SemType[];
              if (v.namedFields !== undefined || (v.mixins !== undefined && v.mixins.length > 0)) {
                const seenFields = new Set<string>();
                const mixedInFields = new Set<string>();
                const nFields: import('../types.ts').NamedVariantField[] = [];
                if (v.mixins !== undefined && v.mixins.length > 0) {
                  expandNamedVariantMixins(
                    area,
                    program,
                    v.mixins,
                    `variant "${v.name.name}" of union "${decl.name.name}"`,
                    mixinState,
                    seenFields,
                    mixedInFields,
                    nFields,
                    diags,
                  );
                }
                for (const nf of v.namedFields ?? []) {
                  if (seenFields.has(nf.name.name)) {
                    const isMixDup =
                      mixedInFields.has(nf.name.name) && checkRecordMixin(true, false, true) === 'mixin_reject_duplicate_field';
                    addDiag(
                      diags,
                      isMixDup ? 'E333' : 'E202',
                      fileForSpan(area, nf.name.span),
                      nf.name.span,
                      isMixDup
                        ? `Field "${nf.name.name}" in variant "${v.name.name}" of union "${decl.name.name}" duplicates a mixed-in field.`
                        : `Duplicate field "${nf.name.name}" in variant "${v.name.name}" of union "${decl.name.name}".`,
                      { area: area.areaName },
                    );
                    continue;
                  }
                  seenFields.add(nf.name.name);
                  nFields.push({
                    name: nf.name.name,
                    type: resolveTypeExpr(area, program, nf.type, diags),
                    ...(nf.defaultValue !== undefined ? { defaultValue: nf.defaultValue } : {}),
                  });
                }
                namedVariants?.set(v.name.name, nFields);
                argTypes = nFields.map(nf => nf.type);
              } else {
                argTypes = v.payload.map(p => resolveTypeExpr(area, program, p, diags));
              }
              variants.set(v.name.name, argTypes);
              const qCtor = area.qualifiedConstructors.get(`${decl.name.name}::${v.name.name}`);
              if (qCtor !== undefined && qCtor.kind === 'union_variant') {
                qCtor.argTypes = argTypes;
                qCtor.unionType = entry.semType;
              }
            }
          });
        } else if (decl.def.kind === 'alias' && entry.semType.kind === 'error') {
          const visited = new Set<string>([`${area.areaName}::${decl.name.name}`]);
          const base = withTypeParams(area, decl.typeParams, () =>
            resolveTypeExpr(area, program, decl.def.kind === 'alias' ? decl.def.base : (decl.def as never), diags, visited),
          );
          entry.semType =
            entry.aliasWhere !== undefined && base.kind !== 'error'
              ? { kind: 'refined_alias', area: area.areaName, name: decl.name.name, base, where: entry.aliasWhere }
              : base;
        }
        break;
      }

      case 'StateDecl': {
        for (const f of decl.fields) {
          if (area.stateFields.has(f.name.name)) {
            addDiag(
              diags,
              'E202',
              fileForSpan(area, f.name.span),
              f.name.span,
              `Duplicate state field "${f.name.name}" in area "${area.areaName}".`,
              { area: area.areaName },
            );
            continue;
          }
          const type = resolveTypeExpr(area, program, f.type, diags);
          area.stateFields.set(f.name.name, {
            name: f.name.name,
            type,
            init: f.init,
            ...(f.isGhost ? { isGhost: true } : {}),
            ...(f.mutability !== undefined ? { mutability: f.mutability } : {}),
            span: f.name.span,
          });
        }
        break;
      }

      case 'RuleDecl': {
        const entry = area.callables.get(decl.name.name);
        if (entry !== undefined && entry.kind === 'rule') {
          withTypeParams(area, decl.typeParams, () => {
            entry.params = resolveParams(area, program, decl.params, diags);
            entry.returnType = resolveTypeExpr(area, program, decl.returnType, diags);
          });
        }
        break;
      }

      case 'GridDecl': {
        const entry = area.callables.get(decl.name.name);
        if (entry !== undefined && entry.kind === 'grid') {
          entry.params = resolveParams(area, program, decl.params, diags);
          entry.returnType = resolveTypeExpr(area, program, decl.returnType, diags);
        }
        break;
      }

      case 'CheckDecl': {
        const entry = area.callables.get(decl.name.name);
        if (entry !== undefined && entry.kind === 'check') {
          entry.params = resolveParams(area, program, decl.params, diags);
          entry.errorType = resolveTypeExpr(area, program, decl.errorType, diags);
        }
        break;
      }

      case 'EffectDecl': {
        const entry = area.callables.get(decl.name.name);
        if (entry !== undefined && entry.kind === 'effect') {
          entry.params = resolveParams(area, program, decl.params, diags);
        }
        break;
      }

      case 'QueryDecl':
      case 'ActionDecl': {
        const entry = area.callables.get(decl.name.name);
        if (entry !== undefined && (entry.kind === 'action' || entry.kind === 'query')) {
          entry.params = resolveParams(area, program, decl.params, diags);
          entry.returnType = decl.returnType !== undefined ? resolveTypeExpr(area, program, decl.returnType, diags) : { kind: 'unit' };
          entry.errorType = decl.errorType !== undefined ? resolveTypeExpr(area, program, decl.errorType, diags) : { kind: 'never' };
        }
        break;
      }

      default:
        break;
    }
  }
}
