import type { CargoDepSection, CargoDependency, CargoManifestInfo } from './types.ts';

interface MutableDep {
  alias: string;
  packageName: string;
  version?: string;
  workspace?: boolean;
  path?: string;
  git?: string;
  optional?: boolean;
  section: CargoDepSection;
}

function stripTomlComment(line: string): string {
  let inBasic = false;
  let inLiteral = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inBasic) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inBasic = false;
    } else if (inLiteral) {
      if (ch === "'") inLiteral = false;
    } else {
      if (ch === '"') inBasic = true;
      else if (ch === "'") inLiteral = true;
      else if (ch === '#') return line.slice(0, i);
    }
  }
  return line;
}

function splitKeySegments(key: string): string[] {
  const segs: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < key.length; i++) {
    const ch = key[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let brace = 0;
  let bracket = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === '\\' && i + 1 < input.length) {
        cur += input[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '{') { brace++; cur += ch; continue; }
    if (ch === '}') { brace--; cur += ch; continue; }
    if (ch === '[') { bracket++; cur += ch; continue; }
    if (ch === ']') { bracket--; cur += ch; continue; }
    if (ch === sep && brace === 0 && bracket === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function unquote(val: string): string {
  const t = val.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseSectionKind(headerSegs: readonly string[]): { section: CargoDepSection; subDep?: string } | null {
  const joined = headerSegs.join('.');
  if (joined === 'dependencies' || (headerSegs[0] === 'target' && headerSegs[2] === 'dependencies')) {
    return { section: 'dependencies', subDep: headerSegs[0] === 'target' ? headerSegs[3] : undefined };
  }
  if (joined === 'dev-dependencies' || (headerSegs[0] === 'target' && headerSegs[2] === 'dev-dependencies')) {
    return { section: 'dev-dependencies', subDep: headerSegs[0] === 'target' ? headerSegs[3] : undefined };
  }
  if (joined === 'build-dependencies' || (headerSegs[0] === 'target' && headerSegs[2] === 'build-dependencies')) {
    return { section: 'build-dependencies', subDep: headerSegs[0] === 'target' ? headerSegs[3] : undefined };
  }
  if (headerSegs[0] === 'workspace' && headerSegs[1] === 'dependencies') {
    return { section: 'workspace.dependencies', subDep: headerSegs[2] };
  }
  if (headerSegs.length === 2 && (headerSegs[0] === 'dependencies' || headerSegs[0] === 'dev-dependencies' || headerSegs[0] === 'build-dependencies')) {
    return { section: headerSegs[0], subDep: headerSegs[1] };
  }
  return null;
}

function applyDepField(dep: MutableDep, field: string, rawVal: string): void {
  const val = rawVal.trim();
  if (field === 'package') dep.packageName = unquote(val);
  else if (field === 'version') dep.version = unquote(val);
  else if (field === 'path') dep.path = unquote(val);
  else if (field === 'git') dep.git = unquote(val);
  else if (field === 'workspace') dep.workspace = val === 'true';
  else if (field === 'optional') dep.optional = val === 'true';
}

function findFirstEquals(line: string): number {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '=') {
      return i;
    }
  }
  return -1;
}

function parseStringArray(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  return splitTopLevel(inner, ',')
    .map(item => unquote(item))
    .filter(s => s.length > 0);
}

/**
 * Parses a `Cargo.toml` manifest to extract package metadata, workspace members,
 * and dependencies across `[dependencies]`, `[dev-dependencies]`,
 * `[build-dependencies]`, and `[workspace.dependencies]`.
 */
export function parseCargoToml(content: string): CargoManifestInfo {
  const lines = content.split(/\r?\n/);
  let packageName: string | undefined;
  let edition: string | undefined;
  const workspaceMembers: string[] = [];
  const depsBySection: Record<CargoDepSection, Map<string, MutableDep>> = {
    dependencies: new Map(),
    'dev-dependencies': new Map(),
    'build-dependencies': new Map(),
    'workspace.dependencies': new Map(),
  };

  let currentHeader: string[] = [];

  const getOrCreateDep = (section: CargoDepSection, alias: string): MutableDep => {
    const map = depsBySection[section];
    let dep = map.get(alias);
    if (!dep) {
      dep = { alias, packageName: alias, section };
      map.set(alias, dep);
    }
    return dep;
  };

  for (let i = 0; i < lines.length; i++) {
    const cleaned = stripTomlComment(lines[i]!).trim();
    if (!cleaned) continue;

    if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
      const inner = cleaned.startsWith('[[') && cleaned.endsWith(']]')
        ? cleaned.slice(2, -2).trim()
        : cleaned.slice(1, -1).trim();
      currentHeader = splitKeySegments(inner);
      const sec = parseSectionKind(currentHeader);
      if (sec?.subDep) getOrCreateDep(sec.section, sec.subDep);
      continue;
    }

    const eqIdx = findFirstEquals(cleaned);
    if (eqIdx === -1) continue;
    const keySegs = splitKeySegments(cleaned.slice(0, eqIdx));
    let rawVal = cleaned.slice(eqIdx + 1).trim();

    // Handle multi-line arrays and multi-line inline tables
    while (
      i + 1 < lines.length &&
      ((rawVal.startsWith('[') && !rawVal.includes(']')) ||
        (rawVal.startsWith('{') && !rawVal.includes('}')))
    ) {
      i++;
      const nextLine = stripTomlComment(lines[i]!).trim();
      if (nextLine) rawVal += ' ' + nextLine;
    }

    const headerKey = currentHeader.join('.');
    if (headerKey === 'package' && keySegs.length === 1) {
      if (keySegs[0] === 'name') packageName = unquote(rawVal);
      else if (keySegs[0] === 'edition') edition = unquote(rawVal);
      continue;
    }
    if (headerKey === 'workspace' && keySegs[0] === 'members') {
      workspaceMembers.push(...parseStringArray(rawVal));
      continue;
    }

    const sec = parseSectionKind(currentHeader);
    if (!sec) continue;

    const alias = sec.subDep ?? keySegs[0];
    if (!alias) continue;
    const dep = getOrCreateDep(sec.section, alias);

    if (sec.subDep && keySegs[0]) {
      applyDepField(dep, keySegs[0], rawVal);
    } else if (keySegs.length >= 2) {
      applyDepField(dep, keySegs[1]!, rawVal);
    } else if (rawVal.startsWith('{') && rawVal.endsWith('}')) {
      const inner = rawVal.slice(1, -1).trim();
      for (const pair of splitTopLevel(inner, ',')) {
        const peq = findFirstEquals(pair);
        if (peq === -1) continue;
        applyDepField(dep, pair.slice(0, peq).trim(), pair.slice(peq + 1).trim());
      }
    } else if (rawVal.startsWith('"') || rawVal.startsWith("'")) {
      dep.version = unquote(rawVal);
    }
  }

  const freeze = (map: Map<string, MutableDep>): CargoDependency[] =>
    [...map.values()].map(d => ({ ...d }));

  return {
    ...(packageName !== undefined ? { packageName } : {}),
    ...(edition !== undefined ? { edition } : {}),
    workspaceMembers,
    dependencies: freeze(depsBySection.dependencies),
    devDependencies: freeze(depsBySection['dev-dependencies']),
    buildDependencies: freeze(depsBySection['build-dependencies']),
    workspaceDependencies: freeze(depsBySection['workspace.dependencies']),
  };
}
