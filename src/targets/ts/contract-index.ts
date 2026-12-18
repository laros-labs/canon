/**
 * Indexed metadata and symbol-scoped duplicate allowlist primitives for generated
 * TypeScript finite contracts (enums, subsets, and lattices).
 *
 * Uses generated types and decision grids from `canon_typescript` directly.
 */

import { toPosixPath } from '../../core/paths.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import {
  tsContractAllowlistEntryValid,
  tsContractCandidateVerdict,
} from './canon_typescript.rules.canon.ts';
import type {
  ContractCandidateVerdict,
  ContractMatchKind,
  GeneratedContractVisibility,
} from './canon_typescript.types.canon.ts';
import type { EnumCompanionNames } from './codegen/enum-companion-names.ts';

export const DEFAULT_CONTRACT_MIN_MEMBERS = 3;

export interface GeneratedContractEmission {
  readonly file: string;
  readonly typeExport: string;
  readonly membersExport?: string;
  readonly companions?: EnumCompanionNames;
  readonly isOwner: boolean;
  readonly outDir: string;
  readonly areaOfFile: string;
  readonly fileName: string;
}

export interface GeneratedFiniteContract {
  readonly typeKey: string;
  readonly area: string;
  readonly semanticName: string;
  readonly generatedName: string;
  readonly kind: 'enum' | 'subset' | 'lattice';
  readonly parentTypeKey?: string;
  readonly members: readonly string[];
  readonly membershipKey: string;
  readonly orderedKey: string;
  readonly visibility: GeneratedContractVisibility;
  readonly emissions: readonly GeneratedContractEmission[];
  readonly sourceFile: string;
}

export interface GeneratedContractIndex {
  readonly contracts: readonly GeneratedFiniteContract[];
  readonly byTypeKey: ReadonlyMap<string, GeneratedFiniteContract>;
  readonly byMembership: ReadonlyMap<string, readonly GeneratedFiniteContract[]>;
  readonly byOrdered: ReadonlyMap<string, readonly GeneratedFiniteContract[]>;
  readonly byMember: ReadonlyMap<string, readonly GeneratedFiniteContract[]>;
}

export interface ContractLookupResult {
  readonly matches: readonly GeneratedFiniteContract[];
  readonly matchKind: ContractMatchKind;
  readonly preferred: GeneratedFiniteContract | null;
}

export type ParsedContractAllowlistEntry =
  | {
      readonly declFile: string;
      readonly declSymbol: string;
      readonly contractArea: string;
      readonly contractType: string;
    }
  | { readonly error: string };

/** Computes the order-independent, deduplicated membership key for `members`. */
export function membershipKey(members: readonly string[]): string {
  const unique = Array.from(new Set(members)).sort(compareCodePoints);
  return unique.join('\u0000');
}

/** Computes the order-sensitive key for `members`. */
export function orderedKey(members: readonly string[]): string {
  return members.join('\u0000');
}

/** Builds an indexed lookup structure over `contracts` in `O(sum of members)` time. */
export function buildGeneratedContractIndex(
  contracts: readonly GeneratedFiniteContract[],
): GeneratedContractIndex {
  const sorted = [...contracts].sort((a, b) => compareCodePoints(a.typeKey, b.typeKey));
  const byTypeKey = new Map<string, GeneratedFiniteContract>();
  const byMembership = new Map<string, GeneratedFiniteContract[]>();
  const byOrdered = new Map<string, GeneratedFiniteContract[]>();
  const byMember = new Map<string, GeneratedFiniteContract[]>();

  const pushBucket = (map: Map<string, GeneratedFiniteContract[]>, key: string, c: GeneratedFiniteContract): void => {
    let list = map.get(key);
    if (list === undefined) {
      list = [];
      map.set(key, list);
    }
    list.push(c);
  };

  for (const c of sorted) {
    byTypeKey.set(c.typeKey, c);
    pushBucket(byMembership, c.membershipKey, c);
    pushBucket(byOrdered, c.orderedKey, c);
    const seenMembers = new Set<string>();
    for (const m of c.members) {
      if (seenMembers.has(m)) continue;
      seenMembers.add(m);
      pushBucket(byMember, m, c);
    }
  }

  return { contracts: sorted, byTypeKey, byMembership, byOrdered, byMember };
}

function splitIdentWords(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w.length > 0)
    .map((w) => w.toLowerCase());
}

function singularizeWord(w: string): string {
  if (w.length > 3 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (
    w.endsWith('ses') ||
    w.endsWith('xes') ||
    w.endsWith('zes') ||
    w.endsWith('ches') ||
    w.endsWith('shes')
  ) {
    return w.slice(0, -2);
  }
  if (w.length > 1 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

function normalizeContractNameWords(raw: string): readonly string[] {
  const words = splitIdentWords(raw);
  if (words[0] === 'all') words.shift();
  const last = words[words.length - 1];
  if (last === 'members' || last === 'values' || last === 'list') words.pop();
  if (words.length > 0) {
    words[words.length - 1] = singularizeWord(words[words.length - 1]!);
  }
  return words;
}

/**
 * Returns `true` when `handwritten` and `generatedOrSemantic` share the same normalized,
 * singularized word sequence (after stripping leading `ALL_` and trailing `_MEMBERS`/`_VALUES`/`_LIST`).
 */
export function contractNameAffinity(handwritten: string, generatedOrSemantic: string): boolean {
  const left = normalizeContractNameWords(handwritten);
  const right = normalizeContractNameWords(generatedOrSemantic);
  if (left.length === 0 || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/** Looks up exact contract matches by `members` (ordered or set) via pre-built hash buckets. */
export function lookupContractsByMembers(
  index: GeneratedContractIndex,
  members: readonly string[],
  ordered: boolean,
  handwrittenName?: string,
): ContractLookupResult {
  const oKey = orderedKey(members);
  const matches = ordered
    ? (index.byOrdered.get(oKey) ?? [])
    : (index.byMembership.get(membershipKey(members)) ?? []);

  let matchKind: ContractMatchKind = 'match_none';
  if (matches.length > 0) {
    if (ordered || matches.some((c) => c.orderedKey === oKey)) {
      matchKind = 'match_exact_ordered';
    } else {
      matchKind = 'match_exact_set';
    }
  }

  let preferred: GeneratedFiniteContract | null = null;
  if (handwrittenName !== undefined && matches.length > 0) {
    const aff = matches.filter(
      (c) => contractNameAffinity(handwrittenName, c.generatedName) || contractNameAffinity(handwrittenName, c.semanticName),
    );
    if (aff.length === 1) preferred = aff[0]!;
  }

  return { matches, matchKind, preferred };
}

/** Evaluates whether a matched candidate should be reported, allowlisted, or ignored. */
export function classifyContractCandidate(
  kind: ContractMatchKind,
  memberCount: number,
  minMembers: number,
  affinity: boolean,
  allowlisted: boolean,
): ContractCandidateVerdict {
  return tsContractCandidateVerdict(kind, memberCount >= minMembers, affinity, allowlisted);
}

/** Parses and validates a `"<file>::<Symbol>|<area>::<Type>"` contract allowlist entry. */
export function parseContractAllowlistEntry(raw: string): ParsedContractAllowlistEntry {
  const trimmed = raw.trim();
  const pipeParts = trimmed.split('|');
  if (pipeParts.length !== 2) {
    tsContractAllowlistEntryValid(false, false, false, false);
    return { error: `Invalid contract_allowlist entry "${raw}": expected "<file>::<Symbol>|<area>::<Type>".` };
  }
  const [declPart, contractPart] = pipeParts as [string, string];
  const declCols = declPart.split('::');
  const contractCols = contractPart.split('::');

  const declFileRaw = declCols.length === 2 ? toPosixPath(declCols[0]!.trim()).replace(/^(?:\.\/)+/, '') : '';
  const declSymbol = declCols.length === 2 ? declCols[1]!.trim() : '';
  const contractArea = contractCols.length === 2 ? contractCols[0]!.trim() : '';
  const contractType = contractCols.length === 2 ? contractCols[1]!.trim() : '';

  const hasValidShape =
    declCols.length === 2 &&
    contractCols.length === 2 &&
    !declFileRaw.includes('*') &&
    !declSymbol.includes('*') &&
    !contractArea.includes('*') &&
    !contractType.includes('*');

  const valid =
    hasValidShape &&
    tsContractAllowlistEntryValid(
      declFileRaw.length > 0,
      declSymbol.length > 0,
      contractArea.length > 0,
      contractType.length > 0,
    );
  if (!valid) {
    return {
      error: `Invalid contract_allowlist entry "${raw}": must specify non-empty "<file>::<Symbol>|<area>::<Type>" without wildcards.`,
    };
  }
  return { declFile: declFileRaw, declSymbol, contractArea, contractType };
}

/** Builds a normalized exact-pair allowlist lookup set from valid entries. */
export function buildContractAllowlist(entries: readonly string[]): ReadonlySet<string> {
  const set = new Set<string>();
  for (const raw of entries) {
    const parsed = parseContractAllowlistEntry(raw);
    if ('error' in parsed) continue;
    set.add(`${parsed.declFile}::${parsed.declSymbol}|${parsed.contractArea}::${parsed.contractType}`);
  }
  return set;
}

/** Returns `true` iff `(declFile, declSymbol, contractTypeKey)` is explicitly allowlisted. */
export function isContractDuplicateAllowed(
  allowSet: ReadonlySet<string>,
  declFile: string,
  declSymbol: string,
  contractTypeKey: string,
): boolean {
  const normFile = toPosixPath(declFile).replace(/^(?:\.\/)+/, '');
  return allowSet.has(`${normFile}::${declSymbol}|${contractTypeKey}`);
}
