import { unwrapType, type SemType } from './types.ts';

export type EnumLikeKind = 'enum_like_enum' | 'enum_like_subset' | 'enum_like_lattice';
export type CompanionNameChoice = 'companion_screaming' | 'companion_verbatim' | 'companion_suffixed';
export type LatticeOpStrategy = 'lattice_op_table' | 'lattice_op_ordinal' | 'lattice_op_omitted';

export interface EnumCompanionSet {
  readonly members: boolean;
  readonly ordinal: boolean;
  readonly bounds: boolean;
  readonly ops: boolean;
}

export interface EnumCompanionNames {
  readonly members: string;
  readonly ordinal?: string;
  readonly bottom?: string;
  readonly top?: string;
  readonly join?: string;
  readonly meet?: string;
  readonly leq?: string;
}

export interface EnumCompanionEntryInput {
  readonly areaName: string;
  readonly origName: string;
  readonly tsName: string;
  readonly isAlias: boolean;
  readonly semType: SemType;
}

export type CompanionNameChoiceFn = (screamingFree: boolean, verbatimFree: boolean) => CompanionNameChoice;
export type EnumCompanionSetFn = (kind: EnumLikeKind) => EnumCompanionSet;
export type LatticeOpStrategyFn = (hasMatrix: boolean, isPartial: boolean) => LatticeOpStrategy;

/** Converts a TypeScript type identifier (`HTTPMode`, `PrivacyTier`) to `SCREAMING_SNAKE_CASE`. */
export function screamingSnake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase();
}

function toEnumLikeKind(kind: 'enum' | 'subset' | 'lattice'): EnumLikeKind {
  if (kind === 'enum') return 'enum_like_enum';
  if (kind === 'subset') return 'enum_like_subset';
  return 'enum_like_lattice';
}

function allocConstCompanionName(
  screamingBase: string,
  verbatimBase: string,
  suffix: string,
  taken: Set<string>,
  choose: CompanionNameChoiceFn,
): string {
  const sCand = `${screamingBase}_${suffix}`;
  const vCand = `${verbatimBase}_${suffix}`;
  const choice = choose(!taken.has(sCand), !taken.has(vCand));
  let chosen: string;
  if (choice === 'companion_screaming') {
    chosen = sCand;
  } else if (choice === 'companion_verbatim') {
    chosen = vCand;
  } else {
    chosen = `${vCand}_`;
    while (taken.has(chosen)) chosen += '_';
  }
  taken.add(chosen);
  return chosen;
}

function allocFnCompanionName(baseName: string, taken: Set<string>): string {
  let chosen = baseName;
  while (taken.has(chosen)) chosen += '_';
  taken.add(chosen);
  return chosen;
}

/**
 * Computes collision-free public companion symbol names for all non-alias enum, subset,
 * and lattice entries in declaration order, updating `taken` with every assigned name.
 */
export function computeEnumCompanionNames(
  entries: readonly EnumCompanionEntryInput[],
  baseReserved: ReadonlySet<string>,
  choose: CompanionNameChoiceFn,
  companionSet: EnumCompanionSetFn,
  opStrategy?: LatticeOpStrategyFn,
): { readonly namesByKey: Map<string, EnumCompanionNames>; readonly taken: Set<string> } {
  const taken = new Set<string>(baseReserved);
  const namesByKey = new Map<string, EnumCompanionNames>();

  for (const td of entries) {
    if (td.isAlias) continue;
    const u = unwrapType(td.semType);
    if (u.kind !== 'enum' && u.kind !== 'subset' && u.kind !== 'lattice') continue;

    const spec = companionSet(toEnumLikeKind(u.kind));
    if (!spec.members) continue;

    const wName = td.tsName;
    const sBase = screamingSnake(wName);
    const members = allocConstCompanionName(sBase, wName, 'MEMBERS', taken, choose);

    let ordinal: string | undefined;
    let bottom: string | undefined;
    let top: string | undefined;
    let join: string | undefined;
    let meet: string | undefined;
    let leq: string | undefined;

    if (u.kind === 'lattice') {
      if (spec.ordinal) {
        ordinal = allocConstCompanionName(sBase, wName, 'ORDINAL', taken, choose);
      }
      if (spec.bounds) {
        bottom = allocConstCompanionName(sBase, wName, 'BOTTOM', taken, choose);
        top = allocConstCompanionName(sBase, wName, 'TOP', taken, choose);
      }
      if (spec.ops) {
        const isPartial = u.isPartial === true;
        const canEmit = (hasMatrix: boolean): boolean =>
          opStrategy === undefined || opStrategy(hasMatrix, isPartial) !== 'lattice_op_omitted';
        if (canEmit(u.joinMatrix !== undefined)) join = allocFnCompanionName(`join${wName}`, taken);
        if (canEmit(u.meetMatrix !== undefined)) meet = allocFnCompanionName(`meet${wName}`, taken);
        if (canEmit(u.leqMatrix !== undefined)) leq = allocFnCompanionName(`leq${wName}`, taken);
      }
    }

    namesByKey.set(`${td.areaName}::${td.origName}`, {
      members,
      ...(ordinal !== undefined ? { ordinal } : {}),
      ...(bottom !== undefined ? { bottom } : {}),
      ...(top !== undefined ? { top } : {}),
      ...(join !== undefined ? { join } : {}),
      ...(meet !== undefined ? { meet } : {}),
      ...(leq !== undefined ? { leq } : {}),
    });
  }

  return { namesByKey, taken };
}
