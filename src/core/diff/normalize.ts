import type { Decl } from '../ast.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { formatAreaHeaderWithoutComments, formatDeclWithoutComments } from '../formatter.ts';
import { compareCodePoints } from '../tokens.ts';
import type { CanonDiffReport } from './types.ts';
import type { CitedDecisionRecord, IndexedDecl } from './types.ts';

export function extractDecisionsFromDecl(decl: Decl): readonly string[] {
  const raw: string[] = [];
  if ('decisions' in decl && decl.decisions !== undefined) {
    for (const d of decl.decisions) raw.push(d.value.trim());
  }
  if (decl.kind === 'RuleDecl' && decl.body.kind === 'cases') {
    for (const sk of decl.body.skips) {
      if (sk.decisions !== undefined) {
        for (const d of sk.decisions) raw.push(d.value.trim());
      }
    }
  } else if (decl.kind === 'GridDecl' || decl.kind === 'SweepDecl') {
    for (const sk of decl.skips) {
      if (sk.decisions !== undefined) {
        for (const d of sk.decisions) raw.push(d.value.trim());
      }
    }
  }
  return [...new Set(raw.filter(s => s.length > 0))];
}

export function declKeyAndMeta(decl: Decl): { readonly kind: string; readonly name: string; readonly isAsync?: boolean } {
  switch (decl.kind) {
    case 'LatticeDecl':
      return { kind: 'lattice', name: decl.name.name };
    case 'EnumDecl':
      return { kind: 'enum', name: decl.name.name };
    case 'RecordDecl':
      return { kind: 'record', name: decl.name.name };
    case 'TypeDecl':
      return { kind: 'type', name: decl.name.name };
    case 'AtomDecl':
      return { kind: 'atom', name: decl.name.name };
    case 'EntityDecl':
      return { kind: 'entity', name: decl.name.name };
    case 'ConstDecl':
      return { kind: 'const', name: decl.name.name };
    case 'ExternFnDecl':
      return { kind: 'extern_fn', name: decl.name.name, ...(decl.isAsync ? { isAsync: true } : {}) };
    case 'MixinDecl':
      return { kind: 'mixin', name: decl.name.name };
    case 'ViewDecl':
      return { kind: 'view', name: decl.name.name };
    case 'StateDecl':
      return { kind: 'state', name: 'state' };
    case 'AssumeDecl':
      return { kind: 'assume', name: decl.name.name };
    case 'InvariantDecl':
      return { kind: 'invariant', name: decl.name.name };
    case 'RuleDecl':
      return { kind: 'rule', name: decl.name.name };
    case 'GridDecl':
      return { kind: 'grid', name: decl.name.name };
    case 'CheckDecl':
      return { kind: 'check', name: decl.name.name };
    case 'EffectDecl':
      return { kind: 'effect', name: decl.name.name };
    case 'QueryDecl':
      return { kind: 'query', name: decl.name.name };
    case 'ActionDecl':
      return { kind: 'action', name: decl.name.name };
    case 'LawDecl':
      return { kind: 'law', name: decl.name.name };
    case 'SweepDecl':
      return { kind: 'sweep', name: decl.name.name };
    case 'ExampleDecl':
      return { kind: 'example', name: decl.name.value };
    case 'PortDecl':
      return { kind: 'port', name: decl.name.name };
    case 'WorkflowDecl':
      return { kind: 'workflow', name: decl.name.name };
    case 'SectionDecl':
      return { kind: 'section', name: decl.title };
    case 'ProseDecl':
      return { kind: 'prose', name: 'prose' };
  }
}

export function indexAreaDecls(area: AreaEnv): Map<string, IndexedDecl> {
  const out = new Map<string, IndexedDecl>();
  const stateDecls: Extract<Decl, { kind: 'StateDecl' }>[] = [];
  for (const decl of area.spec.decls) {
    if (decl.kind === 'SectionDecl' || decl.kind === 'ProseDecl') {
      continue;
    }
    if (decl.kind === 'StateDecl') {
      stateDecls.push(decl);
      continue;
    }
    const meta = declKeyAndMeta(decl);
    const key = `${meta.kind}::${meta.name}`;
    out.set(key, {
      key,
      kind: meta.kind,
      name: meta.name,
      decl,
      normalized: formatDeclWithoutComments(decl),
      decisions: extractDecisionsFromDecl(decl),
    });
  }
  if (stateDecls.length > 0) {
    const mergedFields = stateDecls.flatMap(sd => sd.fields).sort((a, b) => compareCodePoints(a.name.name, b.name.name));
    const syntheticState: Extract<Decl, { kind: 'StateDecl' }> = { ...stateDecls[0]!, fields: mergedFields };
    out.set('state::state', {
      key: 'state::state',
      kind: 'state',
      name: 'state',
      decl: syntheticState,
      normalized: formatDeclWithoutComments(syntheticState),
      decisions: [],
    });
  }
  return out;
}

/** Matches identical AST declarations moved cleanly between two different areas across a baseline/head diff. */
export function findCrossAreaIdenticalMoves(
  diff: CanonDiffReport,
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
): { readonly keys: ReadonlySet<string>; readonly areas: ReadonlySet<string> } {
  const removed = diff.changed_symbols.filter(s => s.change === 'removed' && s.kind !== 'area_header');
  const added = diff.changed_symbols.filter(s => s.change === 'added' && s.kind !== 'area_header');
  const findFmt = (prog: ProgramEnv, areaName: string, kind: string, name: string): string | null => {
    const decl = prog.areas.get(areaName)?.spec.decls.find(d => {
      const m = declKeyAndMeta(d);
      return m.kind === kind && m.name === name;
    });
    return decl !== undefined ? formatDeclWithoutComments(decl) : null;
  };
  const keys = new Set<string>();
  const areas = new Set<string>();
  const usedAdds = new Set<number>();
  for (const rm of removed) {
    const rmFmt = findFmt(baseProgram, rm.area, rm.kind, rm.name);
    if (rmFmt === null) continue;
    const addIdx = added.findIndex(
      (ad, i) =>
        !usedAdds.has(i) &&
        ad.kind === rm.kind &&
        ad.name === rm.name &&
        ad.area !== rm.area &&
        findFmt(headProgram, ad.area, ad.kind, ad.name) === rmFmt,
    );
    if (addIdx >= 0) {
      usedAdds.add(addIdx);
      const ad = added[addIdx]!;
      keys.add(`${rm.area}::${rm.kind}::${rm.name}::removed`);
      keys.add(`${ad.area}::${ad.kind}::${ad.name}::added`);
      areas.add(rm.area);
      areas.add(ad.area);
    }
  }
  return { keys, areas };
}

export function normalizeAreaHeader(area: AreaEnv | undefined): string | undefined {
  if (area === undefined || (area.header.clauses.length === 0 && area.spec.uses.length === 0)) {
    return undefined;
  }
  const imports = [...new Set(area.spec.uses.flatMap(use => use.symbols.map(symbol => `use ${use.area.name}::${symbol.name}`)))].sort(
    compareCodePoints,
  );
  return [formatAreaHeaderWithoutComments(area.header), ...imports].join('\n');
}

/**
 * Collects all `@decision(...)` citations attached to declarations across `program`.
 */
export function collectCitedDecisions(program: ProgramEnv): readonly CitedDecisionRecord[] {
  const records: CitedDecisionRecord[] = [];
  for (const area of program.areaOrder) {
    for (const decl of area.spec.decls) {
      const decisions = extractDecisionsFromDecl(decl);
      if (decisions.length > 0) {
        const meta = declKeyAndMeta(decl);
        records.push({
          area: area.areaName,
          kind: meta.kind,
          name: meta.name,
          decisions,
          file: fileForSpan(area, decl.span),
          span: decl.span,
        });
      }
    }
  }
  return records;
}
