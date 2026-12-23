import type { Pattern, PatternAtom, QualifiedName, SinglePattern, TypeRef } from '../ast.ts';

export function formatTypeRef(ref: TypeRef): string {
  return ref.area !== undefined ? `${ref.area.name}::${ref.name.name}` : ref.name.name;
}

export function formatQualifiedName(qn: QualifiedName): string {
  return qn.segments.map(s => s.name).join('::');
}

function formatPatternAtom(atom: PatternAtom): string {
  switch (atom.kind) {
    case 'bool':
      return atom.value ? 'true' : 'false';
    case 'none':
      return 'none';
    case 'binder':
      return atom.subset !== undefined ? `let ${atom.name.name} in ${formatTypeRef(atom.subset)}` : `let ${atom.name.name}`;
    case 'some':
      return `some(${formatPattern(atom.inner)})`;
    case 'ok':
      return `ok(${formatPattern(atom.inner)})`;
    case 'err':
      return `err(${formatPattern(atom.inner)})`;
    case 'set':
      return atom.items.length === 0 ? '{}' : `{${atom.items.map(i => i.name).join(', ')}}`;
    case 'tuple':
      return `tuple(${atom.elements.map(formatPattern).join(', ')})`;
    case 'record': {
      const fs = atom.fields.map(f => `${f.name.name}: ${formatSinglePattern(f.pattern)}`).join(', ');
      return fs.length === 0 ? `${formatTypeRef(atom.typeRef)} {}` : `${formatTypeRef(atom.typeRef)} { ${fs} }`;
    }
    case 'variant': {
      const base = formatQualifiedName(atom.name);
      if (atom.namedFields !== undefined) {
        const parts = atom.namedFields.map(f =>
          f.pattern.kind === 'binder' && f.pattern.subset === undefined && f.pattern.name.name === f.name.name
            ? `let ${f.name.name}`
            : `${f.name.name}: ${formatSinglePattern(f.pattern)}`,
        );
        if (atom.hasRest) parts.push('..');
        return parts.length === 0 ? `${base} {}` : `${base} { ${parts.join(', ')} }`;
      }
      return atom.args.length === 0 ? base : `${base}(${atom.args.map(formatSinglePattern).join(', ')})`;
    }
  }
}

function formatSinglePattern(pat: SinglePattern): string {
  switch (pat.kind) {
    case 'wildcard':
      return '_';
    case 'in_subset':
      return `in ${formatTypeRef(pat.subset)}`;
    case 'paren':
      return `(${formatPattern(pat.inner)})`;
    default:
      return formatPatternAtom(pat);
  }
}

export function formatPattern(pat: Pattern): string {
  if (pat.kind === 'any_of') {
    return pat.items.map(formatSinglePattern).join(', ');
  }
  return formatSinglePattern(pat);
}
