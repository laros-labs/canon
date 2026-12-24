import type { Decl, IdentNode } from '../ast.ts';
import { checkNumericEnumMember } from '../canon_core.rules.canon.ts';
import { parseAstCodecOpts } from '../config-codec.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ConstructorEntry, type PartitionArmInfo, type TypeDeclEntry } from '../env.ts';
import type { SemType } from '../types.ts';

type EnumDecl = Extract<Decl, { kind: 'EnumDecl' }>;

export function registerConstructor(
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

export function populateEnumSkeleton(
  area: AreaEnv,
  decl: EnumDecl,
  addType: (name: string, entry: TypeDeclEntry) => boolean,
  diags: Diagnostic[],
): void {
  const isIntBacked = decl.backingType === 'Int';
  const parsedCodec = decl.codecOpts !== undefined ? parseAstCodecOpts(decl.codecOpts) : undefined;
  const hasStringCodec = parsedCodec?.enum_variants !== undefined || parsedCodec?.strip_prefix !== undefined;
  const seenMembers = new Set<string>();
  const seenIntVals = new Set<number>();
  const intValues = isIntBacked ? new Map<string, number>() : undefined;
  const members: string[] = [];
  let reportedStringCodec = false;
  for (let i = 0; i < decl.variants.length; i++) {
    const v = decl.variants[i]!;
    if (seenMembers.has(v.name)) {
      addDiag(diags, 'E202', fileForSpan(area, v.span), v.span, `Duplicate enum variant "${v.name}" in enum "${decl.name.name}".`, {
        area: area.areaName,
      });
      continue;
    }
    seenMembers.add(v.name);
    members.push(v.name);

    const rawVal = decl.variantValues?.[i];
    const hasExplicitInt = rawVal !== undefined;
    const isDupInt = hasExplicitInt && seenIntVals.has(rawVal);
    const verdict = checkNumericEnumMember(isIntBacked, hasExplicitInt, isDupInt, hasStringCodec);
    if (verdict === 'num_enum_reject_value_on_string') {
      addDiag(
        diags,
        'E334',
        fileForSpan(area, v.span),
        v.span,
        `String enum "${decl.name.name}" cannot assign integer value "${rawVal}" to member "${v.name}"; add ": Int" backing type.`,
        { area: area.areaName },
      );
    } else if (verdict === 'num_enum_reject_missing_value') {
      addDiag(
        diags,
        'E335',
        fileForSpan(area, v.span),
        v.span,
        `Numeric enum "${decl.name.name}" requires an explicit integer value for member "${v.name}".`,
        { area: area.areaName },
      );
    } else if (verdict === 'num_enum_reject_duplicate_value') {
      addDiag(
        diags,
        'E336',
        fileForSpan(area, v.span),
        v.span,
        `Duplicate integer value "${rawVal}" for member "${v.name}" in numeric enum "${decl.name.name}".`,
        { area: area.areaName },
      );
    } else if (verdict === 'num_enum_reject_string_codec' && !reportedStringCodec) {
      reportedStringCodec = true;
      const errSpan = decl.codecOpts?.span ?? decl.name.span;
      addDiag(
        diags,
        'E337',
        fileForSpan(area, errSpan),
        errSpan,
        `Numeric enum "${decl.name.name}" cannot use string codec options ("enum_variants" or "strip_prefix").`,
        { area: area.areaName },
      );
    }
    if (hasExplicitInt) {
      seenIntVals.add(rawVal);
      intValues?.set(v.name, rawVal);
    }
  }
  const enumType: SemType = {
    kind: 'enum',
    area: area.areaName,
    name: decl.name.name,
    members,
    ...(intValues !== undefined ? { intValues } : {}),
  };
  addType(decl.name.name, {
    area: area.areaName,
    name: decl.name.name,
    semType: enumType,
    span: decl.name.span,
    decl,
    ...(decl.codecOpts !== undefined ? { codecOpts: decl.codecOpts } : {}),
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

  const registerSubset = (subName: IdentNode, rawMembers: readonly IdentNode[], span: Span): Set<string> => {
    const subSeen = new Set<string>();
    for (const m of rawMembers) {
      if (!seenMembers.has(m.name)) {
        addDiag(
          diags,
          'E222',
          fileForSpan(area, m.span),
          m.span,
          `Unknown enum member "${m.name}" in subset "${subName.name}" of enum "${decl.name.name}".`,
          { area: area.areaName },
        );
        continue;
      }
      if (subSeen.has(m.name)) {
        addDiag(diags, 'E222', fileForSpan(area, m.span), m.span, `Duplicate member "${m.name}" in subset "${subName.name}".`, {
          area: area.areaName,
        });
        continue;
      }
      subSeen.add(m.name);
    }
    if (rawMembers.length === 0) {
      addDiag(diags, 'E222', fileForSpan(area, span), span, `Subset "${subName.name}" cannot be empty.`, { area: area.areaName });
    }
    const orderedMembers = members.filter(m => subSeen.has(m));
    const subIntValues =
      intValues !== undefined
        ? new Map(orderedMembers.flatMap(m => (intValues.has(m) ? [[m, intValues.get(m)!] as const] : [])))
        : undefined;
    const subType: SemType = {
      kind: 'subset',
      area: area.areaName,
      name: subName.name,
      parentEnum: { area: area.areaName, name: decl.name.name },
      members: orderedMembers,
      parentMembers: members,
      ...(subIntValues !== undefined ? { intValues: subIntValues } : {}),
    };
    addType(subName.name, {
      area: area.areaName,
      name: subName.name,
      semType: subType,
      span: subName.span,
      decl: { kind: 'enum_sub', parentEnum: decl.name.name, name: subName.name, span },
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
          fileForSpan(area, sub.name.span),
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
        armInfos.push({ name: arm.name.name, members: members.filter(m => armSet.has(m)) });
        for (const m of armSet) {
          const prevArm = covered.get(m);
          if (prevArm !== undefined) {
            addDiag(
              diags,
              'E207',
              fileForSpan(area, arm.span),
              arm.span,
              `Partition "${sub.name.name}" overlaps on member "${m}" (already in "${prevArm}").`,
              { area: area.areaName },
            );
          } else {
            covered.set(m, arm.name.name);
          }
        }
      }
      const missing = members.filter(m => !covered.has(m));
      if (missing.length > 0) {
        addDiag(
          diags,
          'E206',
          fileForSpan(area, sub.span),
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
}
