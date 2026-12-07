import type {
  CreateExpr,
  EffectStmt,
  Expr,
  IdentNode,
  Outcome,
  Pattern,
  QualifiedName,
  SpecFile,
  TypeExpr,
  TypeRef,
} from './ast.ts';
import type { Diagnostic, Span } from './diagnostics.ts';
import {
  addDiag,
  checkBecause,
  lookupType,
  resolveNamedTypeRef,
  resolveTypeExpr,
  type AreaEnv,
  type CallableEntry,
  type CheckedFileInput,
  type CheckOptions,
  type ConstructorEntry,
  type PartitionArmInfo,
  type ProgramEnv,
  type TypeDeclEntry,
} from './env.ts';
import {
  checkExpr,
  checkOutcome,
  checkPattern,
  makeBaseContext,
  narrowCondition,
} from './expr.ts';
import {
  BUILTIN_FUNCTION_NAMES,
  BUILTIN_TYPE_NAMES,
  containsEntityType,
  formatSemType,
  type SemEntityField,
  type SemType,
} from './types.ts';

export * from './env.ts';

export type ResolveResult = {
  readonly program: ProgramEnv;
  readonly diagnostics: readonly Diagnostic[];
};

function normalizeFileInputs(
  files: readonly (SpecFile | CheckedFileInput)[],
): readonly CheckedFileInput[] {
  return files.map((item) =>
    'ast' in item
      ? item
      : { file: `${item.area.name.name}.canon`, ast: item },
  );
}

export function resolveProgram(
  files: readonly (SpecFile | CheckedFileInput)[],
  _options?: CheckOptions,
): ResolveResult {
  const inputs = normalizeFileInputs(files);
  const diags: Diagnostic[] = [];
  const areas = new Map<string, AreaEnv>();

  // Step 1: Create AreaEnvs & check duplicate area names
  for (const { file, ast: spec } of inputs) {
    const areaName = spec.area.name.name;
    if (areas.has(areaName)) {
      addDiag(
        diags,
        'E202',
        file,
        spec.area.name.span,
        `Duplicate area declaration "${areaName}".`,
        { area: areaName },
      );
      continue;
    }

    let importsOnly: Set<string> | null = null;
    const ownsEnums = new Set<string>();
    const bindsSchemaTargets = new Set<string>();
    const adapters = new Map<string, Span>();
    for (const c of spec.area.clauses) {
      if (c.kind === 'imports_only') {
        if (importsOnly === null) importsOnly = new Set<string>();
        for (const a of c.areas) {
          if (a.name === areaName) {
            addDiag(
              diags,
              'E504',
              file,
              a.span,
              `Area "${areaName}" cannot list itself in "imports only".`,
              { area: areaName },
            );
          } else if (importsOnly.has(a.name)) {
            addDiag(
              diags,
              'E202',
              file,
              a.span,
              `Duplicate area "${a.name}" in "imports only".`,
              { area: areaName },
            );
          } else {
            importsOnly.add(a.name);
          }
        }
      } else if (c.kind === 'owns_enum') {
        for (const e of c.enums) ownsEnums.add(e.name);
      } else if (c.kind === 'binds_schema') {
        if (c.target.area === undefined) {
          bindsSchemaTargets.add(c.target.name.name);
        }
      } else if (c.kind === 'binds_adapter') {
        if (adapters.has(c.name.name)) {
          addDiag(
            diags,
            'E202',
            file,
            c.name.span,
            `Duplicate adapter binding "${c.name.name}".`,
            { area: areaName },
          );
        } else {
          adapters.set(c.name.name, c.name.span);
        }
      }
    }

    areas.set(areaName, {
      file,
      spec,
      areaName,
      header: spec.area,
      types: new Map(),
      callables: new Map(),
      constructors: new Map(),
      qualifiedConstructors: new Map(),
      partitionsByEnum: new Map(),
      stateFields: new Map(),
      adapters,
      bindsSchemaTargets,
      importsOnly,
      ownsEnums,
      importedTypes: new Map(),
      importedTypeSpans: new Map(),
      importedCallables: new Map(),
      importedConstructors: new Map(),
      importedQualifiedConstructors: new Map(),
    });
  }

  // Step 2: Check area dependency graph & cycles (`E504`)
  const areaEdges = new Map<string, Set<string>>();
  for (const area of areas.values()) {
    const deps = new Set<string>();
    for (const u of area.spec.uses) {
      const target = u.area.name;
      if (target === area.areaName) {
        addDiag(
          diags,
          'E504',
          area.file,
          u.span,
          `Area "${area.areaName}" cannot import from itself.`,
          { area: area.areaName },
        );
        continue;
      }
      if (area.importsOnly !== null && !area.importsOnly.has(target)) {
        addDiag(
          diags,
          'E504',
          area.file,
          u.area.span,
          `Area "${area.areaName}" cannot import from "${target}" (not listed in "imports only").`,
          { area: area.areaName },
        );
      }
      if (areas.has(target)) {
        deps.add(target);
      }
    }
    if (area.importsOnly !== null) {
      for (const dep of area.importsOnly) {
        if (dep !== area.areaName && areas.has(dep)) {
          deps.add(dep);
        }
      }
    }
    const crossRefs = collectAreaCrossRefs(area);
    for (const r of crossRefs.refs) {
      if (r.area !== undefined && r.area.name !== area.areaName && areas.has(r.area.name)) {
        deps.add(r.area.name);
      }
    }
    for (const qn of crossRefs.qualifiedNames) {
      if (qn.segments.length >= 2) {
        const target = qn.segments[0]!.name;
        if (target !== area.areaName && areas.has(target)) {
          deps.add(target);
        }
      }
    }
    areaEdges.set(area.areaName, deps);
  }

  const areaOrder = topoSortAreas(areas, areaEdges, diags);
  const program: ProgramEnv = { areas, areaOrder };

  // Step 3: Populate skeleton declarations
  for (const area of areaOrder) {
    populateAreaSkeletons(area, diags);
  }

  // Step 4: Resolve `use` declarations across areas
  for (const area of areaOrder) {
    resolveUses(area, program, diags);
  }

  // Step 5: Resolve type aliases across all areas first, then field types, callable signatures,
  // state fields, binds schema, owns enum (mutating skeletons in place for forward/cross-area refs).
  for (const area of areaOrder) {
    resolveAreaAliases(area, program, diags);
  }
  for (const area of areaOrder) {
    resolveAreaTypesAndSigs(area, program, diags);
  }

  // Step 5b: Reject imported types & cross-area qualified TypeRefs that transitively contain entity references (`E220`)
  for (const area of areaOrder) {
    for (const [symName, typeEntry] of area.importedTypes) {
      if (containsEntityType(typeEntry.semType)) {
        const span = area.importedTypeSpans.get(symName) ?? typeEntry.span;
        addDiag(
          diags,
          'E220',
          area.file,
          span,
          `Cannot import type "${symName}" from area "${typeEntry.area}" because it references a stateful entity.`,
          { area: area.areaName },
        );
      }
    }
    checkCrossAreaQualifiedTypeRefs(area, program, diags);
  }

  // Step 6: Validate non-entity type cycles (E209), atom->entity (E223), rationale policy (E217)
  for (const area of areaOrder) {
    checkNonEntityCycles(area, program, diags);
    checkAtomEntities(area, diags);
    checkDeclRationales(area, diags);
  }

  // Step 7: Rule/grid DAG (E210), bottom-up Pure/StateReader classification, grid purity (E212),
  // binds fn purity (E507), and cross-area stateful import (E220).
  for (const area of areaOrder) {
    checkAreaRulesAndPurity(area, program, diags);
  }

  return { program, diagnostics: diags };
}

function topoSortAreas(
  areas: Map<string, AreaEnv>,
  edges: Map<string, Set<string>>,
  diags: Diagnostic[],
): AreaEnv[] {
  const state = new Map<string, 0 | 1 | 2>();
  const order: AreaEnv[] = [];
  const reportedCycle = new Set<string>();

  const dfs = (name: string, stack: string[]) => {
    const st = state.get(name) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      if (!reportedCycle.has(name)) {
        reportedCycle.add(name);
        const area = areas.get(name)!;
        const idx = stack.indexOf(name);
        const cycle = [...stack.slice(idx), name].join(' -> ');
        addDiag(
          diags,
          'E504',
          area.file,
          area.header.name.span,
          `Circular area import dependency detected: ${cycle}.`,
          { area: area.areaName },
        );
      }
      return;
    }
    state.set(name, 1);
    stack.push(name);
    for (const dep of edges.get(name) ?? []) {
      dfs(dep, stack);
    }
    stack.pop();
    state.set(name, 2);
    const a = areas.get(name);
    if (a !== undefined) order.push(a);
  };

  for (const name of areas.keys()) {
    dfs(name, []);
  }
  return order;
}

function registerConstructor(
  constructors: Map<string, ConstructorEntry[]>,
  qualified: Map<string, ConstructorEntry>,
  typeName: string,
  entry: ConstructorEntry,
): void {
  const list = constructors.get(entry.name) ?? [];
  list.push(entry);
  constructors.set(entry.name, list);
  qualified.set(`${typeName}::${entry.name}`, entry);
}

function populateAreaSkeletons(area: AreaEnv, diags: Diagnostic[]): void {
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
            addDiag(
              diags,
              'E202',
              area.file,
              r.span,
              `Duplicate lattice rung "${r.name}" in lattice "${decl.name.name}".`,
              { area: area.areaName },
            );
            continue;
          }
          seenRungs.add(r.name);
          rungs.push(r.name);
        }
        const semType: SemType = {
          kind: 'lattice',
          area: area.areaName,
          name: decl.name.name,
          members: rungs,
        };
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

      case 'EnumDecl': {
        const seenMembers = new Set<string>();
        const members: string[] = [];
        for (const v of decl.variants) {
          if (seenMembers.has(v.name)) {
            addDiag(
              diags,
              'E202',
              area.file,
              v.span,
              `Duplicate enum variant "${v.name}" in enum "${decl.name.name}".`,
              { area: area.areaName },
            );
            continue;
          }
          seenMembers.add(v.name);
          members.push(v.name);
        }
        const enumType: SemType = {
          kind: 'enum',
          area: area.areaName,
          name: decl.name.name,
          members,
        };
        addType(decl.name.name, {
          area: area.areaName,
          name: decl.name.name,
          semType: enumType,
          span: decl.name.span,
          decl,
        });
        for (const m of members) {
          registerConstructor(area.constructors, area.qualifiedConstructors, decl.name.name, {
            kind: 'enum_member',
            area: area.areaName,
            enumName: decl.name.name,
            name: m,
            type: enumType,
          });
        }

        const registerSubset = (
          subName: IdentNode,
          rawMembers: readonly IdentNode[],
          span: Span,
        ): Set<string> => {
          const subSeen = new Set<string>();
          for (const m of rawMembers) {
            if (!seenMembers.has(m.name)) {
              addDiag(
                diags,
                'E222',
                area.file,
                m.span,
                `Unknown enum member "${m.name}" in subset "${subName.name}" of enum "${decl.name.name}".`,
                { area: area.areaName },
              );
              continue;
            }
            if (subSeen.has(m.name)) {
              addDiag(
                diags,
                'E222',
                area.file,
                m.span,
                `Duplicate member "${m.name}" in subset "${subName.name}".`,
                { area: area.areaName },
              );
              continue;
            }
            subSeen.add(m.name);
          }
          if (rawMembers.length === 0) {
            addDiag(
              diags,
              'E222',
              area.file,
              span,
              `Subset "${subName.name}" cannot be empty.`,
              { area: area.areaName },
            );
          }
          const orderedMembers = members.filter((m) => subSeen.has(m));
          const subType: SemType = {
            kind: 'subset',
            area: area.areaName,
            name: subName.name,
            parentEnum: { area: area.areaName, name: decl.name.name },
            members: orderedMembers,
            parentMembers: members,
          };
          addType(subName.name, {
            area: area.areaName,
            name: subName.name,
            semType: subType,
            span: subName.span,
            decl: {
              kind: 'enum_sub',
              parentEnum: decl.name.name,
              name: subName.name,
              span,
            },
          });
          return subSeen;
        };

        const partitionNames = new Set<string>();
        const enumPartList: PartitionArmInfo[][] = [];
        for (const sub of decl.subDecls) {
          if (sub.kind === 'subset') {
            registerSubset(sub.name, sub.members, sub.span);
          } else {
            if (partitionNames.has(sub.name.name)) {
              addDiag(
                diags,
                'E202',
                area.file,
                sub.name.span,
                `Duplicate partition "${sub.name.name}" on enum "${decl.name.name}".`,
                { area: area.areaName },
              );
            }
            partitionNames.add(sub.name.name);
            const covered = new Map<string, string>();
            const armInfos: PartitionArmInfo[] = [];
            for (const arm of sub.arms) {
              const armSet = registerSubset(arm.name, arm.members, arm.span);
              armInfos.push({
                name: arm.name.name,
                members: members.filter((m) => armSet.has(m)),
              });
              for (const m of armSet) {
                const prevArm = covered.get(m);
                if (prevArm !== undefined) {
                  addDiag(
                    diags,
                    'E207',
                    area.file,
                    arm.span,
                    `Partition "${sub.name.name}" overlaps on member "${m}" (already in "${prevArm}").`,
                    { area: area.areaName },
                  );
                } else {
                  covered.set(m, arm.name.name);
                }
              }
            }
            const missing = members.filter((m) => !covered.has(m));
            if (missing.length > 0) {
              addDiag(
                diags,
                'E206',
                area.file,
                sub.span,
                `Partition "${sub.name.name}" of enum "${decl.name.name}" omits member(s): ${missing.join(', ')}.`,
                { area: area.areaName },
              );
            }
            enumPartList.push(armInfos);
          }
        }
        if (enumPartList.length > 0) {
          area.partitionsByEnum.set(`${area.areaName}::${decl.name.name}`, enumPartList);
        }
        break;
      }

      case 'RecordDecl': {
        const semType: SemType = {
          kind: 'record',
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
        if (decl.def.kind === 'union') {
          const variants = new Map<string, readonly SemType[]>();
          const semType: SemType = {
            kind: 'union',
            area: area.areaName,
            name: decl.name.name,
            variants,
          };
          addType(decl.name.name, {
            area: area.areaName,
            name: decl.name.name,
            semType,
            span: decl.name.span,
            decl,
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
            ...(decl.def.where !== undefined ? { aliasWhere: decl.def.where } : {}),
          });
        }
        break;
      }

      case 'RuleDecl':
        addCallable(decl.name.name, {
          kind: 'rule',
          area: area.areaName,
          name: decl.name.name,
          params: [],
          returnType: { kind: 'error' },
          purity: 'pure',
          decl,
          span: decl.name.span,
        });
        break;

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

function resolveUses(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const seenImports = new Set<string>();
  for (const u of area.spec.uses) {
    const targetAreaName = u.area.name;
    const targetArea = program.areas.get(targetAreaName);
    if (targetArea === undefined) {
      addDiag(
        diags,
        'E201',
        area.file,
        u.area.span,
        `Unknown area "${targetAreaName}" in use declaration.`,
        { area: area.areaName },
      );
      continue;
    }

    for (const sym of u.symbols) {
      const key = `${targetAreaName}::${sym.name}`;
      if (seenImports.has(key)) {
        addDiag(
          diags,
          'E202',
          area.file,
          sym.span,
          `Duplicate import "${key}".`,
          { area: area.areaName },
        );
        continue;
      }
      seenImports.add(key);

      let resolvedAny = false;
      const typeEntry = targetArea.types.get(sym.name);
      if (typeEntry !== undefined) {
        resolvedAny = true;
        if (typeEntry.semType.kind === 'entity') {
          addDiag(
            diags,
            'E220',
            area.file,
            sym.span,
            `Cannot import stateful entity "${sym.name}" from area "${targetAreaName}"; cross-area imports must be pure values/types or pure rules/grids.`,
            { area: area.areaName },
          );
        } else if (area.types.has(sym.name) || area.importedTypes.has(sym.name)) {
          addDiag(
            diags,
            'E202',
            area.file,
            sym.span,
            `Imported type "${sym.name}" conflicts with an existing declaration in scope.`,
            { area: area.areaName },
          );
        } else {
          area.importedTypes.set(sym.name, typeEntry);
          area.importedTypeSpans.set(sym.name, sym.span);
          for (const [qKey, cEntry] of targetArea.qualifiedConstructors) {
            if (qKey.startsWith(`${sym.name}::`)) {
              area.importedQualifiedConstructors.set(qKey, cEntry);
              const list = area.importedConstructors.get(cEntry.name) ?? [];
              list.push(cEntry);
              area.importedConstructors.set(cEntry.name, list);
            }
          }
          if (typeEntry.decl.kind === 'EnumDecl') {
            const pKey = `${targetAreaName}::${sym.name}`;
            const partList = targetArea.partitionsByEnum.get(pKey);
            if (partList !== undefined) {
              area.partitionsByEnum.set(pKey, partList);
            }
            for (const sub of typeEntry.decl.subDecls) {
              if (sub.kind === 'subset') {
                const subEntry = targetArea.types.get(sub.name.name);
                if (
                  subEntry !== undefined &&
                  !area.types.has(sub.name.name) &&
                  !area.importedTypes.has(sub.name.name)
                ) {
                  area.importedTypes.set(sub.name.name, subEntry);
                  area.importedTypeSpans.set(sub.name.name, sym.span);
                }
              } else {
                for (const arm of sub.arms) {
                  const armEntry = targetArea.types.get(arm.name.name);
                  if (
                    armEntry !== undefined &&
                    !area.types.has(arm.name.name) &&
                    !area.importedTypes.has(arm.name.name)
                  ) {
                    area.importedTypes.set(arm.name.name, armEntry);
                    area.importedTypeSpans.set(arm.name.name, sym.span);
                  }
                }
              }
            }
          }
        }
      }

      const callEntry = targetArea.callables.get(sym.name);
      if (callEntry !== undefined) {
        resolvedAny = true;
        if (callEntry.kind === 'action') {
          addDiag(
            diags,
            'E220',
            area.file,
            sym.span,
            `Cannot import action "${sym.name}" from area "${targetAreaName}"; cross-area calls must be pure rules/grids.`,
            { area: area.areaName },
          );
        } else if (callEntry.kind === 'binds_fn') {
          addDiag(
            diags,
            'E220',
            area.file,
            sym.span,
            `Cannot import external binding "${sym.name}" from area "${targetAreaName}"; cross-area calls must be pure rules/grids.`,
            { area: area.areaName },
          );
        } else if (area.callables.has(sym.name) || area.importedCallables.has(sym.name)) {
          addDiag(
            diags,
            'E202',
            area.file,
            sym.span,
            `Imported callable "${sym.name}" conflicts with an existing declaration in scope.`,
            { area: area.areaName },
          );
        } else {
          area.importedCallables.set(sym.name, callEntry);
        }
      }

      if (targetArea.adapters.has(sym.name)) {
        resolvedAny = true;
        addDiag(
          diags,
          'E220',
          area.file,
          sym.span,
          `Cannot import adapter "${sym.name}" from area "${targetAreaName}"; use only imports types and pure rules/grids.`,
          { area: area.areaName },
        );
      }

      if (!resolvedAny) {
        addDiag(
          diags,
          'E201',
          area.file,
          sym.span,
          `Symbol "${sym.name}" does not exist in area "${targetAreaName}".`,
          { area: area.areaName },
        );
      }
    }
  }
}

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
      addDiag(
        diags,
        'E202',
        area.file,
        p.name.span,
        `Duplicate parameter name "${p.name.name}".`,
        { area: area.areaName },
      );
      continue;
    }
    if (BUILTIN_FUNCTION_NAMES.has(p.name.name) || BUILTIN_TYPE_NAMES.has(p.name.name)) {
      addDiag(
        diags,
        'E203',
        area.file,
        p.name.span,
        `Parameter "${p.name.name}" shadows built-in "${p.name.name}".`,
        { area: area.areaName },
      );
    }
    seen.add(p.name.name);
    const type = resolveTypeExpr(area, program, p.type, diags);
    out.push({ name: p.name.name, type, span: p.span });
  }
  return out;
}

function collectQualifiedTypeRefsFromTypeExpr(te: TypeExpr, out: TypeRef[]): void {
  if (te.kind === 'inline_record') {
    for (const f of te.fields) collectQualifiedTypeRefsFromTypeExpr(f.type, out);
  } else if (te.kind === 'inline_subset') {
    if (te.enumRef.area !== undefined) out.push(te.enumRef);
  } else {
    if (te.ref.area !== undefined) out.push(te.ref);
    for (const arg of te.typeArgs) collectQualifiedTypeRefsFromTypeExpr(arg, out);
  }
}

function collectQualifiedTypeRefsFromPattern(
  pat: Pattern,
  out: TypeRef[],
  qnames: QualifiedName[],
): void {
  if (pat.kind === 'any_of') {
    for (const item of pat.items) collectQualifiedTypeRefsFromPattern(item, out, qnames);
    return;
  }
  switch (pat.kind) {
    case 'paren':
    case 'some':
    case 'ok':
    case 'err':
      collectQualifiedTypeRefsFromPattern(pat.inner, out, qnames);
      return;
    case 'in_subset':
      if (pat.subset.area !== undefined) out.push(pat.subset);
      return;
    case 'binder':
      if (pat.subset?.area !== undefined) out.push(pat.subset);
      return;
    case 'record':
      if (pat.typeRef.area !== undefined) out.push(pat.typeRef);
      for (const f of pat.fields) collectQualifiedTypeRefsFromPattern(f.pattern, out, qnames);
      return;
    case 'variant':
      if (pat.name.segments.length >= 2) qnames.push(pat.name);
      for (const a of pat.args) collectQualifiedTypeRefsFromPattern(a, out, qnames);
      return;
    default:
      return;
  }
}

function collectQualifiedTypeRefsFromExpr(
  expr: Expr,
  out: TypeRef[],
  qnames: QualifiedName[],
): void {
  switch (expr.kind) {
    case 'ref':
      if (expr.name.segments.length >= 2) qnames.push(expr.name);
      return;
    case 'record_lit':
      if (expr.typeRef?.area !== undefined) out.push(expr.typeRef);
      for (const f of expr.fields) collectQualifiedTypeRefsFromExpr(f.value, out, qnames);
      return;
    case 'with':
      collectQualifiedTypeRefsFromExpr(expr.target, out, qnames);
      for (const f of expr.fields) collectQualifiedTypeRefsFromExpr(f.value, out, qnames);
      return;
    case 'let':
      if (expr.type !== undefined) collectQualifiedTypeRefsFromTypeExpr(expr.type, out);
      collectQualifiedTypeRefsFromExpr(expr.value, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.body, out, qnames);
      return;
    case 'builtin':
      if (expr.name === 'instances' && expr.args[0]?.kind === 'ref' && expr.args[0].name.segments.length === 2) {
        const segs = expr.args[0].name.segments;
        out.push({ area: segs[0]!, name: segs[1]!, span: expr.args[0].span });
      }
      for (const a of expr.args) collectQualifiedTypeRefsFromExpr(a, out, qnames);
      return;
    case 'if':
      collectQualifiedTypeRefsFromExpr(expr.cond, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.thenExpr, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.elseExpr, out, qnames);
      return;
    case 'match':
      collectQualifiedTypeRefsFromExpr(expr.scrutinee, out, qnames);
      for (const arm of expr.arms) {
        collectQualifiedTypeRefsFromPattern(arm.pattern, out, qnames);
        collectQualifiedTypeRefsFromExpr(arm.expr, out, qnames);
      }
      return;
    case 'binary':
      collectQualifiedTypeRefsFromExpr(expr.left, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.right, out, qnames);
      return;
    case 'unary':
      collectQualifiedTypeRefsFromExpr(expr.operand, out, qnames);
      return;
    case 'labeled':
      collectQualifiedTypeRefsFromExpr(expr.expr, out, qnames);
      return;
    case 'paren':
      collectQualifiedTypeRefsFromExpr(expr.inner, out, qnames);
      return;
    case 'field':
      collectQualifiedTypeRefsFromExpr(expr.target, out, qnames);
      return;
    case 'call':
      collectQualifiedTypeRefsFromExpr(expr.callee, out, qnames);
      for (const a of expr.args) collectQualifiedTypeRefsFromExpr(a, out, qnames);
      return;
    case 'map_of':
      for (const e of expr.entries) {
        collectQualifiedTypeRefsFromExpr(e.key, out, qnames);
        collectQualifiedTypeRefsFromExpr(e.value, out, qnames);
      }
      return;
    case 'set_lit':
    case 'list_lit':
      for (const el of expr.elements) collectQualifiedTypeRefsFromExpr(el, out, qnames);
      return;
    case 'list_comp':
      collectQualifiedTypeRefsFromExpr(expr.expr, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.iter, out, qnames);
      if (expr.where !== undefined) collectQualifiedTypeRefsFromExpr(expr.where, out, qnames);
      return;
    case 'quantified':
      collectQualifiedTypeRefsFromExpr(expr.iter, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.body, out, qnames);
      return;
    default:
      return;
  }
}

function collectQualifiedTypeRefsFromCreateExpr(
  ce: CreateExpr,
  out: TypeRef[],
  qnames: QualifiedName[],
): void {
  for (const f of ce.fields) collectQualifiedTypeRefsFromExpr(f.value, out, qnames);
}

function collectQualifiedTypeRefsFromEffects(
  effects: readonly EffectStmt[],
  out: TypeRef[],
  qnames: QualifiedName[],
): void {
  for (const stmt of effects) {
    switch (stmt.kind) {
      case 'assign':
        collectQualifiedTypeRefsFromExpr(stmt.value, out, qnames);
        break;
      case 'destroy':
        break;
      case 'if':
        collectQualifiedTypeRefsFromExpr(stmt.condition, out, qnames);
        collectQualifiedTypeRefsFromEffects(stmt.thenEffects, out, qnames);
        if (stmt.elseEffects !== undefined) {
          collectQualifiedTypeRefsFromEffects(stmt.elseEffects, out, qnames);
        }
        break;
      case 'for_each':
        if (stmt.entityRef.area !== undefined) out.push(stmt.entityRef);
        if (stmt.where !== undefined) collectQualifiedTypeRefsFromExpr(stmt.where, out, qnames);
        collectQualifiedTypeRefsFromEffects(stmt.effects, out, qnames);
        break;
    }
  }
}

function collectAreaCrossRefs(area: AreaEnv): {
  readonly refs: TypeRef[];
  readonly qualifiedNames: QualifiedName[];
  readonly sweepTargets: QualifiedName[];
  readonly sweepAxes: QualifiedName[];
} {
  const refs: TypeRef[] = [];
  const qualifiedNames: QualifiedName[] = [];
  const sweepTargets: QualifiedName[] = [];
  const sweepAxes: QualifiedName[] = [];
  for (const clause of area.header.clauses) {
    if (clause.kind === 'binds_schema' && clause.target.area !== undefined) {
      refs.push(clause.target);
    } else if (clause.kind === 'binds_fn' && clause.sig !== undefined) {
      for (const p of clause.sig.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
      collectQualifiedTypeRefsFromTypeExpr(clause.sig.returnType, refs);
    }
  }
  for (const decl of area.spec.decls) {
    switch (decl.kind) {
      case 'RecordDecl':
      case 'AtomDecl':
      case 'EntityDecl':
        for (const f of decl.fields) collectQualifiedTypeRefsFromTypeExpr(f.type, refs);
        break;
      case 'StateDecl':
        for (const f of decl.fields) {
          collectQualifiedTypeRefsFromTypeExpr(f.type, refs);
          collectQualifiedTypeRefsFromExpr(f.init, refs, qualifiedNames);
        }
        break;
      case 'TypeDecl':
        if (decl.def.kind === 'alias') {
          collectQualifiedTypeRefsFromTypeExpr(decl.def.base, refs);
          if (decl.def.where !== undefined) {
            collectQualifiedTypeRefsFromExpr(decl.def.where, refs, qualifiedNames);
          }
        } else {
          for (const v of decl.def.variants) {
            for (const p of v.payload) collectQualifiedTypeRefsFromTypeExpr(p, refs);
          }
        }
        break;
      case 'RuleDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        collectQualifiedTypeRefsFromTypeExpr(decl.returnType, refs);
        if (decl.body.kind === 'expr') {
          collectQualifiedTypeRefsFromExpr(decl.body.expr, refs, qualifiedNames);
        } else {
          for (const sk of decl.body.skips) {
            collectQualifiedTypeRefsFromExpr(sk.condition, refs, qualifiedNames);
          }
          for (const w of decl.body.whens) {
            collectQualifiedTypeRefsFromExpr(w.condition, refs, qualifiedNames);
            if (w.outcome.kind === 'expr') {
              collectQualifiedTypeRefsFromExpr(w.outcome.expr, refs, qualifiedNames);
            }
          }
          if (decl.body.otherwise?.kind === 'expr') {
            collectQualifiedTypeRefsFromExpr(decl.body.otherwise.expr, refs, qualifiedNames);
          }
        }
        break;
      case 'GridDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        collectQualifiedTypeRefsFromTypeExpr(decl.returnType, refs);
        for (const sk of decl.skips) {
          collectQualifiedTypeRefsFromExpr(sk.condition, refs, qualifiedNames);
        }
        for (const r of decl.rows) {
          for (const p of r.patterns) collectQualifiedTypeRefsFromPattern(p, refs, qualifiedNames);
          if (r.outcome.kind === 'expr') {
            collectQualifiedTypeRefsFromExpr(r.outcome.expr, refs, qualifiedNames);
          }
        }
        break;
      case 'ActionDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        if (decl.returnType !== undefined) collectQualifiedTypeRefsFromTypeExpr(decl.returnType, refs);
        if (decl.errorType !== undefined) collectQualifiedTypeRefsFromTypeExpr(decl.errorType, refs);
        for (const r of decl.requires) collectQualifiedTypeRefsFromExpr(r, refs, qualifiedNames);
        for (const l of decl.lets) {
          if (l.type !== undefined) collectQualifiedTypeRefsFromTypeExpr(l.type, refs);
          if (l.value.kind === 'CreateExpr') {
            collectQualifiedTypeRefsFromCreateExpr(l.value, refs, qualifiedNames);
          } else {
            collectQualifiedTypeRefsFromExpr(l.value, refs, qualifiedNames);
          }
        }
        for (const r of decl.refuses) {
          collectQualifiedTypeRefsFromExpr(r.condition, refs, qualifiedNames);
          collectQualifiedTypeRefsFromExpr(r.errorExpr, refs, qualifiedNames);
        }
        collectQualifiedTypeRefsFromEffects(decl.effects, refs, qualifiedNames);
        if (decl.returnExpr !== undefined) {
          collectQualifiedTypeRefsFromExpr(decl.returnExpr, refs, qualifiedNames);
        }
        break;
      case 'LawDecl':
        for (const q of decl.quantifiers) {
          if (q.kind === 'vars' && q.domain.kind === 'type') {
            collectQualifiedTypeRefsFromTypeExpr(q.domain.type, refs);
          }
        }
        if (decl.where !== undefined) collectQualifiedTypeRefsFromExpr(decl.where, refs, qualifiedNames);
        collectQualifiedTypeRefsFromExpr(decl.body, refs, qualifiedNames);
        break;
      case 'AssumeDecl':
      case 'InvariantDecl':
        collectQualifiedTypeRefsFromExpr(decl.expr, refs, qualifiedNames);
        break;
      case 'SweepDecl':
        if (decl.target.segments.length >= 2) {
          qualifiedNames.push(decl.target);
          sweepTargets.push(decl.target);
        }
        for (const ax of decl.axes) {
          if (ax.segments.length >= 2) {
            qualifiedNames.push(ax);
            sweepAxes.push(ax);
          }
        }
        for (const sk of decl.skips) {
          for (const ax of sk.axes) {
            if (ax.segments.length >= 2) {
              qualifiedNames.push(ax);
              sweepAxes.push(ax);
            }
          }
        }
        collectQualifiedTypeRefsFromExpr(decl.expectExpr, refs, qualifiedNames);
        break;
      case 'ExampleDecl':
        for (const g of decl.givens) {
          if (g.kind === 'typed') {
            if (g.typeRef.area !== undefined) refs.push(g.typeRef);
            if (g.fields !== undefined) {
              for (const f of g.fields) collectQualifiedTypeRefsFromExpr(f.value, refs, qualifiedNames);
            }
          } else if (g.value.kind === 'CreateExpr') {
            collectQualifiedTypeRefsFromCreateExpr(g.value, refs, qualifiedNames);
          } else {
            collectQualifiedTypeRefsFromExpr(g.value, refs, qualifiedNames);
          }
        }
        for (const s of decl.stmts) {
          if (s.kind === 'let') {
            if (s.type !== undefined) collectQualifiedTypeRefsFromTypeExpr(s.type, refs);
            collectQualifiedTypeRefsFromExpr(s.value, refs, qualifiedNames);
          } else if (s.kind === 'step') {
            for (const a of s.args) collectQualifiedTypeRefsFromExpr(a, refs, qualifiedNames);
          } else if (s.kind === 'expect') {
            collectQualifiedTypeRefsFromExpr(s.expr, refs, qualifiedNames);
          }
        }
        break;
      default:
        break;
    }
  }
  return { refs, qualifiedNames, sweepTargets, sweepAxes };
}

function callableContainsEntityType(entry: CallableEntry): boolean {
  if (entry.kind === 'action') return true;
  if (containsEntityType(entry.returnType)) return true;
  return entry.params.some((p) => containsEntityType(p.type));
}

function checkCrossAreaQualifiedTypeRefs(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
  const { refs, qualifiedNames, sweepTargets, sweepAxes } = collectAreaCrossRefs(area);
  for (const qn of qualifiedNames) {
    if (qn.segments.length >= 3) {
      refs.push({ area: qn.segments[0]!, name: qn.segments[1]!, span: qn.span });
    }
  }
  for (const ax of sweepAxes) {
    if (ax.segments.length >= 2) {
      refs.push({ area: ax.segments[0]!, name: ax.segments[1]!, span: ax.span });
    }
  }
  for (const tgt of sweepTargets) {
    if (tgt.segments.length >= 2) {
      const targetAreaName = tgt.segments[0]!.name;
      if (targetAreaName !== area.areaName) {
        const targetArea = program.areas.get(targetAreaName);
        if (tgt.segments.length === 2) {
          const symName = tgt.segments[1]!.name;
          const typeEntry = targetArea?.types.get(symName);
          if (typeEntry !== undefined && containsEntityType(typeEntry.semType)) {
            refs.push({ area: tgt.segments[0]!, name: tgt.segments[1]!, span: tgt.span });
          }
          const callEntry = targetArea?.callables.get(symName);
          if (callEntry !== undefined && callableContainsEntityType(callEntry)) {
            addDiag(
              diags,
              'E220',
              area.file,
              tgt.span,
              `Cannot reference callable "${targetAreaName}::${symName}" across area boundaries because it involves stateful entities.`,
              { area: area.areaName },
            );
          }
        }
      }
    }
  }

  for (const r of refs) {
    if (r.area === undefined || r.area.name === area.areaName) continue;
    const targetArea = program.areas.get(r.area.name);
    const targetEntry = targetArea?.types.get(r.name.name);
    if (targetEntry !== undefined && containsEntityType(targetEntry.semType)) {
      addDiag(
        diags,
        'E220',
        area.file,
        r.span,
        `Cannot reference stateful entity type "${r.area.name}::${r.name.name}" across area boundaries.`,
        { area: area.areaName },
      );
    }
  }
}

function resolveAreaAliases(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'TypeDecl' || decl.def.kind !== 'alias') continue;
    const entry = area.types.get(decl.name.name);
    if (entry === undefined || entry.semType.kind !== 'error') continue;
    const visited = new Set<string>([`${area.areaName}::${decl.name.name}`]);
    const base = resolveTypeExpr(area, program, decl.def.base, diags, visited);
    entry.semType =
      entry.aliasWhere !== undefined && base.kind !== 'error'
        ? {
            kind: 'refined_alias',
            area: area.areaName,
            name: decl.name.name,
            base,
            where: entry.aliasWhere,
          }
        : base;
  }
}

function resolveAreaTypesAndSigs(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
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
            addDiag(
              diags,
              'E201',
              area.file,
              e.span,
              `Unknown enum or lattice "${e.name}" in "owns enum".`,
              { area: area.areaName },
            );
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
          addDiag(
            diags,
            'E508',
            area.file,
            e.span,
            `Owned enum "${e.name}" requires a matching "binds schema ${e.name} = ..." binding.`,
            { area: area.areaName },
          );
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
        t.kind !== 'union' &&
        t.kind !== 'subset'
      ) {
        addDiag(
          diags,
          'E508',
          area.file,
          clause.target.span,
          `Invalid "binds schema" target "${clause.target.name.name}".`,
          { area: area.areaName },
        );
      }
    } else if (clause.kind === 'binds_fn' && clause.sig !== undefined) {
      const entry = area.callables.get(clause.name.name);
      if (entry !== undefined && entry.kind === 'binds_fn') {
        entry.params = resolveParams(area, program, clause.sig.params, diags);
        entry.returnType = resolveTypeExpr(area, program, clause.sig.returnType, diags);
      }
    }
  }

  for (const decl of area.spec.decls) {
    switch (decl.kind) {
      case 'RecordDecl': {
        const entry = area.types.get(decl.name.name);
        if (entry === undefined || entry.semType.kind !== 'record') break;
        const fields = entry.semType.fields as Map<string, SemType>;
        for (const f of decl.fields) {
          if (fields.has(f.name.name)) {
            addDiag(
              diags,
              'E202',
              area.file,
              f.name.span,
              `Duplicate field "${f.name.name}" in record "${decl.name.name}".`,
              { area: area.areaName },
            );
            continue;
          }
          fields.set(f.name.name, resolveTypeExpr(area, program, f.type, diags));
        }
        break;
      }

      case 'AtomDecl': {
        const entry = area.types.get(decl.name.name);
        if (entry === undefined || entry.semType.kind !== 'atom') break;
        const fields = entry.semType.fields as Map<string, SemType>;
        for (const f of decl.fields) {
          if (fields.has(f.name.name)) {
            addDiag(
              diags,
              'E202',
              area.file,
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
        for (const f of decl.fields) {
          if (fields.has(f.name.name)) {
            addDiag(
              diags,
              'E202',
              area.file,
              f.name.span,
              `Duplicate field "${f.name.name}" in entity "${decl.name.name}".`,
              { area: area.areaName },
            );
            continue;
          }
          fields.set(f.name.name, {
            mutability: f.mutability,
            type: resolveTypeExpr(area, program, f.type, diags),
          });
        }
        break;
      }

      case 'TypeDecl': {
        const entry = area.types.get(decl.name.name);
        if (entry === undefined) break;
        if (decl.def.kind === 'union' && entry.semType.kind === 'union') {
          const variants = entry.semType.variants as Map<string, readonly SemType[]>;
          const seenVariants = new Set<string>();
          for (const v of decl.def.variants) {
            if (seenVariants.has(v.name.name)) continue;
            seenVariants.add(v.name.name);
            const argTypes = v.payload.map((p) => resolveTypeExpr(area, program, p, diags));
            variants.set(v.name.name, argTypes);
            const qCtor = area.qualifiedConstructors.get(`${decl.name.name}::${v.name.name}`);
            if (qCtor !== undefined && qCtor.kind === 'union_variant') {
              qCtor.argTypes = argTypes;
              qCtor.unionType = entry.semType;
            }
          }
        } else if (decl.def.kind === 'alias' && entry.semType.kind === 'error') {
          const visited = new Set<string>([`${area.areaName}::${decl.name.name}`]);
          const base = resolveTypeExpr(area, program, decl.def.base, diags, visited);
          entry.semType =
            entry.aliasWhere !== undefined && base.kind !== 'error'
              ? {
                  kind: 'refined_alias',
                  area: area.areaName,
                  name: decl.name.name,
                  base,
                  where: entry.aliasWhere,
                }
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
              area.file,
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
            span: f.name.span,
          });
        }
        break;
      }

      case 'RuleDecl': {
        const entry = area.callables.get(decl.name.name);
        if (entry !== undefined && entry.kind === 'rule') {
          entry.params = resolveParams(area, program, decl.params, diags);
          entry.returnType = resolveTypeExpr(area, program, decl.returnType, diags);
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

      case 'ActionDecl': {
        const entry = area.callables.get(decl.name.name);
        if (entry !== undefined && entry.kind === 'action') {
          entry.params = resolveParams(area, program, decl.params, diags);
          entry.returnType =
            decl.returnType !== undefined
              ? resolveTypeExpr(area, program, decl.returnType, diags)
              : { kind: 'unit' };
          entry.errorType =
            decl.errorType !== undefined
              ? resolveTypeExpr(area, program, decl.errorType, diags)
              : { kind: 'never' };
        }
        break;
      }

      default:
        break;
    }
  }
}

function collectTypeExprRefs(te: TypeExpr, out: Set<string>, area: AreaEnv): void {
  if (te.kind === 'inline_record') {
    for (const f of te.fields) collectTypeExprRefs(f.type, out, area);
    return;
  }
  if (te.kind === 'inline_subset') {
    const a =
      te.enumRef.area?.name ??
      area.types.get(te.enumRef.name.name)?.area ??
      area.importedTypes.get(te.enumRef.name.name)?.area;
    if (a !== undefined) out.add(`${a}::${te.enumRef.name.name}`);
    return;
  }
  if (te.ref.area === undefined && BUILTIN_TYPE_NAMES.has(te.ref.name.name)) {
    for (const arg of te.typeArgs) collectTypeExprRefs(arg, out, area);
    return;
  }
  const targetArea =
    te.ref.area?.name ??
    area.types.get(te.ref.name.name)?.area ??
    area.importedTypes.get(te.ref.name.name)?.area;
  if (targetArea !== undefined) {
    out.add(`${targetArea}::${te.ref.name.name}`);
  }
}

function checkNonEntityCycles(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
  const isNonEntityType = (key: string): boolean => {
    const [aName, tName] = key.split('::');
    if (aName === undefined || tName === undefined) return false;
    const t = program.areas.get(aName)?.types.get(tName);
    if (t === undefined) return false;
    return (
      t.decl.kind === 'RecordDecl' ||
      t.decl.kind === 'TypeDecl' ||
      t.decl.kind === 'AtomDecl'
    );
  };

  const getDeps = (key: string): Set<string> => {
    const [aName, tName] = key.split('::');
    const deps = new Set<string>();
    if (aName === undefined || tName === undefined) return deps;
    const owner = program.areas.get(aName);
    const entry = owner?.types.get(tName);
    if (owner === undefined || entry === undefined) return deps;
    const d = entry.decl;
    if (d.kind === 'RecordDecl' || d.kind === 'AtomDecl') {
      for (const f of d.fields) collectTypeExprRefs(f.type, deps, owner);
    } else if (d.kind === 'TypeDecl') {
      if (d.def.kind === 'alias') {
        collectTypeExprRefs(d.def.base, deps, owner);
      } else {
        for (const v of d.def.variants) {
          for (const p of v.payload) collectTypeExprRefs(p, deps, owner);
        }
      }
    }
    for (const k of [...deps]) {
      if (!isNonEntityType(k)) deps.delete(k);
    }
    return deps;
  };

  const state = new Map<string, 0 | 1 | 2>();
  const reported = new Set<string>();

  const dfs = (key: string, stack: string[]) => {
    const st = state.get(key) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      if (!reported.has(key)) {
        reported.add(key);
        const [aName, tName] = key.split('::');
        const entry =
          aName !== undefined && tName !== undefined
            ? program.areas.get(aName)?.types.get(tName)
            : undefined;
        if (entry !== undefined && aName === area.areaName) {
          const idx = stack.indexOf(key);
          const cycle = [...stack.slice(idx), key].map((k) => k.split('::')[1] ?? k).join(' -> ');
          addDiag(
            diags,
            'E209',
            area.file,
            entry.span,
            `Recursive non-entity type definition: ${cycle}.`,
            { area: area.areaName },
          );
        }
      }
      return;
    }
    state.set(key, 1);
    stack.push(key);
    for (const dep of getDeps(key)) {
      dfs(dep, stack);
    }
    stack.pop();
    state.set(key, 2);
  };

  for (const entry of area.types.values()) {
    const key = `${area.areaName}::${entry.name}`;
    if (isNonEntityType(key)) {
      dfs(key, []);
    }
  }
}

function checkAtomEntities(area: AreaEnv, diags: Diagnostic[]): void {
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'AtomDecl') continue;
    const entry = area.types.get(decl.name.name);
    if (entry === undefined || entry.semType.kind !== 'atom') continue;
    for (const f of decl.fields) {
      const fType = entry.semType.fields.get(f.name.name);
      if (fType !== undefined && containsEntityType(fType)) {
        addDiag(
          diags,
          'E223',
          area.file,
          f.span,
          `Atom "${decl.name.name}" cannot contain entity reference in field "${f.name.name}".`,
          { area: area.areaName },
        );
      }
    }
  }
}

function checkDeclRationales(area: AreaEnv, diags: Diagnostic[]): void {
  for (const decl of area.spec.decls) {
    switch (decl.kind) {
      case 'RuleDecl':
        checkBecause(decl.because, decl.name.name, area.file, area.areaName, diags, decl.decisions);
        if (decl.body.kind === 'cases') {
          for (const sk of decl.body.skips) {
            checkBecause(sk.because, `${decl.name.name} skip`, area.file, area.areaName, diags, sk.decisions);
          }
        }
        break;
      case 'GridDecl':
        checkBecause(decl.because, decl.name.name, area.file, area.areaName, diags, decl.decisions);
        for (const sk of decl.skips) {
          checkBecause(sk.because, `${decl.name.name} skip`, area.file, area.areaName, diags, sk.decisions);
        }
        break;
      case 'ActionDecl':
        checkBecause(decl.because, decl.name.name, area.file, area.areaName, diags, decl.decisions);
        break;
      case 'AssumeDecl':
        checkBecause(decl.because, decl.name.name, area.file, area.areaName, diags, decl.decisions);
        break;
      case 'InvariantDecl':
        checkBecause(decl.because, decl.name.name, area.file, area.areaName, diags, decl.decisions);
        break;
      case 'LawDecl':
        checkBecause(decl.because, decl.name.name, area.file, area.areaName, diags, decl.decisions);
        break;
      case 'SweepDecl':
        checkBecause(decl.because, decl.name.name, area.file, area.areaName, diags, decl.decisions);
        for (const sk of decl.skips) {
          checkBecause(sk.because, `${decl.name.name} skip`, area.file, area.areaName, diags, sk.decisions);
        }
        break;
      case 'ExampleDecl':
        checkBecause(decl.because, decl.name.value, area.file, area.areaName, diags, decl.decisions);
        break;
      default:
        break;
    }
  }
}

function collectRuleCallsInExpr(expr: Expr, out: Set<string>, area: AreaEnv): void {
  switch (expr.kind) {
    case 'int':
    case 'string':
    case 'bool':
    case 'unit':
    case 'none':
    case 'self':
    case 'unchanged_all':
    case 'state_field':
    case 'ref':
      return;
    case 'builtin':
      for (const a of expr.args) collectRuleCallsInExpr(a, out, area);
      return;
    case 'map_of':
      for (const e of expr.entries) {
        collectRuleCallsInExpr(e.key, out, area);
        collectRuleCallsInExpr(e.value, out, area);
      }
      return;
    case 'record_lit':
      for (const f of expr.fields) collectRuleCallsInExpr(f.value, out, area);
      return;
    case 'set_lit':
    case 'list_lit':
      for (const el of expr.elements) collectRuleCallsInExpr(el, out, area);
      return;
    case 'list_comp':
      collectRuleCallsInExpr(expr.expr, out, area);
      collectRuleCallsInExpr(expr.iter, out, area);
      if (expr.where !== undefined) collectRuleCallsInExpr(expr.where, out, area);
      return;
    case 'paren':
      collectRuleCallsInExpr(expr.inner, out, area);
      return;
    case 'field':
      collectRuleCallsInExpr(expr.target, out, area);
      return;
    case 'call': {
      if (expr.callee.kind === 'ref') {
        const segs = expr.callee.name.segments;
        const name =
          segs.length === 1
            ? segs[0]!.name
            : segs.length === 2 && segs[0]!.name === area.areaName
              ? segs[1]!.name
              : null;
        if (name !== null) {
          const c = area.callables.get(name);
          if (c !== undefined && (c.kind === 'rule' || c.kind === 'grid')) {
            out.add(name);
          }
        }
      }
      collectRuleCallsInExpr(expr.callee, out, area);
      for (const a of expr.args) collectRuleCallsInExpr(a, out, area);
      return;
    }
    case 'with':
      collectRuleCallsInExpr(expr.target, out, area);
      for (const f of expr.fields) collectRuleCallsInExpr(f.value, out, area);
      return;
    case 'unary':
      collectRuleCallsInExpr(expr.operand, out, area);
      return;
    case 'labeled':
      collectRuleCallsInExpr(expr.expr, out, area);
      return;
    case 'binary':
      collectRuleCallsInExpr(expr.left, out, area);
      collectRuleCallsInExpr(expr.right, out, area);
      return;
    case 'quantified':
      collectRuleCallsInExpr(expr.iter, out, area);
      collectRuleCallsInExpr(expr.body, out, area);
      return;
    case 'if':
      collectRuleCallsInExpr(expr.cond, out, area);
      collectRuleCallsInExpr(expr.thenExpr, out, area);
      collectRuleCallsInExpr(expr.elseExpr, out, area);
      return;
    case 'let':
      collectRuleCallsInExpr(expr.value, out, area);
      collectRuleCallsInExpr(expr.body, out, area);
      return;
    case 'match':
      collectRuleCallsInExpr(expr.scrutinee, out, area);
      for (const arm of expr.arms) {
        collectRuleCallsInExpr(arm.expr, out, area);
      }
      return;
  }
}

function collectRuleCallsInOutcome(outcome: Outcome, out: Set<string>, area: AreaEnv): void {
  if (outcome.kind === 'expr') {
    collectRuleCallsInExpr(outcome.expr, out, area);
  }
}

function checkAreaRulesAndPurity(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
  const ruleNames: string[] = [];
  const edges = new Map<string, Set<string>>();
  for (const [name, c] of area.callables) {
    if (c.kind !== 'rule' && c.kind !== 'grid') continue;
    ruleNames.push(name);
    const deps = new Set<string>();
    if (c.kind === 'rule') {
      if (c.decl.body.kind === 'expr') {
        collectRuleCallsInExpr(c.decl.body.expr, deps, area);
      } else {
        for (const sk of c.decl.body.skips) collectRuleCallsInExpr(sk.condition, deps, area);
        for (const wh of c.decl.body.whens) {
          collectRuleCallsInExpr(wh.condition, deps, area);
          collectRuleCallsInOutcome(wh.outcome, deps, area);
        }
        if (c.decl.body.otherwise !== undefined) {
          collectRuleCallsInOutcome(c.decl.body.otherwise, deps, area);
        }
      }
    } else {
      for (const sk of c.decl.skips) collectRuleCallsInExpr(sk.condition, deps, area);
      for (const row of c.decl.rows) collectRuleCallsInOutcome(row.outcome, deps, area);
    }
    edges.set(name, deps);
  }

  const state = new Map<string, 0 | 1 | 2>();
  const topoOrder: string[] = [];
  const reportedCycle = new Set<string>();

  const dfs = (name: string, stack: string[]) => {
    const st = state.get(name) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      if (!reportedCycle.has(name)) {
        reportedCycle.add(name);
        const entry = area.callables.get(name);
        if (entry !== undefined) {
          const idx = stack.indexOf(name);
          const cycle = [...stack.slice(idx), name].join(' -> ');
          addDiag(
            diags,
            'E210',
            area.file,
            entry.span,
            `Recursive rule/grid call cycle: ${cycle}.`,
            { area: area.areaName },
          );
        }
      }
      return;
    }
    state.set(name, 1);
    stack.push(name);
    for (const dep of edges.get(name) ?? []) {
      dfs(dep, stack);
    }
    stack.pop();
    state.set(name, 2);
    topoOrder.push(name);
  };

  for (const name of ruleNames) {
    dfs(name, []);
  }

  // Classify each rule/grid bottom-up via the canonical `expr.ts` checker
  // so every built-in (`unwrap_or`, `get`, `put`, `remove`, `min`, etc.) and narrowing rule matches.
  for (const name of topoOrder) {
    const entry = area.callables.get(name);
    if (entry === undefined || (entry.kind !== 'rule' && entry.kind !== 'grid')) continue;
    let readsState = false;
    const silentDiags: Diagnostic[] = [];
    const ctx = makeBaseContext(area, program, silentDiags, 'state_rule', {
      onStateRead: () => {
        readsState = true;
      },
    });
    for (const p of entry.params) {
      ctx.locals.set(p.name, p.type);
    }

    if (entry.kind === 'rule') {
      if (entry.decl.body.kind === 'expr') {
        checkExpr(entry.decl.body.expr, entry.returnType, ctx);
      } else {
        let curCtx = ctx;
        for (const sk of entry.decl.body.skips) {
          checkExpr(sk.condition, { kind: 'bool' }, curCtx);
          curCtx = narrowCondition(sk.condition, curCtx).elseCtx;
        }
        for (const wh of entry.decl.body.whens) {
          checkExpr(wh.condition, { kind: 'bool' }, curCtx);
          const { thenCtx, elseCtx } = narrowCondition(wh.condition, curCtx);
          checkOutcome(wh.outcome, entry.returnType, thenCtx);
          curCtx = elseCtx;
        }
        if (entry.decl.body.otherwise !== undefined) {
          checkOutcome(entry.decl.body.otherwise, entry.returnType, curCtx);
        }
      }
      entry.purity = readsState ? 'state_reader' : 'pure';
    } else {
      for (const sk of entry.decl.skips) {
        checkExpr(sk.condition, { kind: 'bool' }, ctx);
      }
      for (const row of entry.decl.rows) {
        for (let i = 0; i < row.patterns.length; i++) {
          const pType = entry.params[i]?.type ?? { kind: 'error' as const };
          checkPattern(row.patterns[i]!, pType, ctx);
        }
        checkOutcome(row.outcome, entry.returnType, ctx);
      }
      if (readsState) {
        entry.purity = 'state_reader';
        addDiag(
          diags,
          'E212',
          area.file,
          entry.decl.name.span,
          `Grid "${entry.name}" cannot read mutable state or call StateReader rules.`,
          { area: area.areaName },
        );
      } else {
        entry.purity = 'pure';
      }
    }
  }

  const seenBareBindFns = new Set<string>();
  for (const clause of area.header.clauses) {
    if (clause.kind !== 'binds_fn' || clause.sig !== undefined) continue;
    const fnName = clause.name.name;
    if (seenBareBindFns.has(fnName)) {
      addDiag(
        diags,
        'E202',
        area.file,
        clause.name.span,
        `Duplicate "binds fn" declaration for "${fnName}".`,
        { area: area.areaName },
      );
      continue;
    }
    seenBareBindFns.add(fnName);
    const target = area.callables.get(fnName);
    if (target === undefined) {
      addDiag(
        diags,
        'E201',
        area.file,
        clause.name.span,
        `"binds fn ${fnName}" does not match any rule or grid in area "${area.areaName}".`,
        { area: area.areaName },
      );
    } else if (target.kind !== 'rule' && target.kind !== 'grid') {
      addDiag(
        diags,
        'E507',
        area.file,
        clause.name.span,
        `"binds fn ${fnName}" can only bind a pure rule or grid, not a ${target.kind}.`,
        { area: area.areaName },
      );
    } else if (target.purity === 'state_reader') {
      addDiag(
        diags,
        'E507',
        area.file,
        clause.name.span,
        `"binds fn ${fnName}" cannot bind StateReader rule "${fnName}".`,
        { area: area.areaName },
      );
    }
  }

  for (const u of area.spec.uses) {
    for (const sym of u.symbols) {
      const imp = area.importedCallables.get(sym.name);
      if (imp === undefined || imp.area !== u.area.name) continue;
      if (imp.kind === 'rule' && imp.purity === 'state_reader') {
        addDiag(
          diags,
          'E220',
          area.file,
          sym.span,
          `Cannot import StateReader rule "${sym.name}" from area "${imp.area}"; cross-area calls must be pure.`,
          { area: area.areaName },
        );
      } else if (callableContainsEntityType(imp)) {
        addDiag(
          diags,
          'E220',
          area.file,
          sym.span,
          `Cannot import ${imp.kind} "${sym.name}" from area "${imp.area}" because its signature references a stateful entity.`,
          { area: area.areaName },
        );
      }
    }
  }
}
