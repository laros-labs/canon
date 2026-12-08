import type { Decl } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { formatAreaHeaderWithoutComments, formatDeclWithoutComments } from '../formatter.ts';
import { compareCodePoints } from '../tokens.ts';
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
  return [...new Set(raw.filter((s) => s.length > 0))];
}

export function declKeyAndMeta(decl: Decl): { readonly kind: string; readonly name: string } {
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
  }
}

export function indexAreaDecls(area: AreaEnv): Map<string, IndexedDecl> {
  const out = new Map<string, IndexedDecl>();
  for (const decl of area.spec.decls) {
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
  return out;
}

export function normalizeAreaHeader(area: AreaEnv | undefined): string | undefined {
  if (area === undefined || (area.header.clauses.length === 0 && area.spec.uses.length === 0)) {
    return undefined;
  }
  const imports = area.spec.uses.flatMap((use) =>
    use.symbols.map((symbol) => `use ${use.area.name}::${symbol.name}`),
  ).sort(compareCodePoints);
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
          file: area.file,
          span: decl.span,
        });
      }
    }
  }
  return records;
}
