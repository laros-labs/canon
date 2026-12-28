import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix as pathPosix, relative, resolve } from 'node:path';
import {
  extractRawCodecOpts,
  findMultiCreateAction,
  isExternalArea,
  mergeCodecOptions,
  parseAstCodecOpts,
  toPosixPath,
  type CanonConfig,
  type ProgramEnv,
  type SemType,
} from '../core/index.ts';
import { getRecordWhereClauses } from '../core/types.ts';

const SKIP_CACHE_WALK_DIRS = new Set(['node_modules', '.git', '.canon']);
const EXTRA_TS_EXT_RE = /(?:\.d\.ts|\.(?:js|mjs|cjs))$/;
const TSCONFIG_NAME_RE = /^tsconfig.*\.json$/i;
const BIND_CANDIDATE_EXTS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.d.ts',
  '.js',
  '.mjs',
  '.cjs',
  '.py',
  '.rs',
  '/index.ts',
  '/index.d.ts',
  '/index.js',
  '/__init__.py',
  '/mod.rs',
];

function stripSpanJson(value: unknown): string {
  return JSON.stringify(value, (k, v) => (k === 'span' ? undefined : v));
}

function serializeIntValues(intValues?: ReadonlyMap<string, number>): string {
  if (intValues === undefined || intValues.size === 0) return '';
  return [...intValues.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
}

/** Cycle-safe structural serializer covering every `SemType` variant for boundary cache keys. */
export function serializeSemTypeStructural(t: SemType, seen: Set<string> = new Set()): string {
  switch (t.kind) {
    case 'error':
    case 'never':
    case 'unit':
    case 'bool':
    case 'int':
    case 'timestamp':
    case 'duration':
    case 'string':
    case 'state':
    case 'any_result':
      return t.kind;
    case 'decimal':
      return `decimal(${t.precision},${t.scale})`;
    case 'bytes':
      return t.lenBounds !== undefined ? `bytes(${t.lenBounds.min}..${t.lenBounds.max})` : 'bytes';
    case 'type_param':
      return `type_param(${t.name})`;
    case 'opaque':
      return `opaque(${t.area}::${t.name})`;
    case 'tuple':
      return `tuple(${t.elems.map(e => serializeSemTypeStructural(e, seen)).join(',')})`;
    case 'option':
      return `option(${serializeSemTypeStructural(t.elem, seen)})`;
    case 'result':
      return `result(${serializeSemTypeStructural(t.ok, seen)},${serializeSemTypeStructural(t.err, seen)})`;
    case 'set':
      return `set(${serializeSemTypeStructural(t.elem, seen)})`;
    case 'list':
      return `list(${serializeSemTypeStructural(t.elem, seen)}${t.lenBounds ? `,len=${t.lenBounds.min}..${t.lenBounds.max}` : ''})`;
    case 'interval':
      return `interval(${serializeSemTypeStructural(t.elem, seen)})`;
    case 'map':
      return `map(${serializeSemTypeStructural(t.key, seen)},${serializeSemTypeStructural(t.value, seen)}${t.lenBounds ? `,len=${t.lenBounds.min}..${t.lenBounds.max}` : ''})`;
    case 'refined':
      return `refined(${JSON.stringify({
        base: t.base,
        min: t.min,
        max: t.max,
        alphabet: t.alphabet ?? null,
        format: t.format ?? null,
        pattern: t.pattern ?? null,
        sample: t.sample ?? null,
      })})`;
    case 'enum':
      return `enum(${t.area}::${t.name},[${t.members.join(',')}],int=[${serializeIntValues(t.intValues)}])`;
    case 'subset':
      return `subset(${t.area}::${t.name},parent=${t.parentEnum.area}::${t.parentEnum.name},[${t.members.join(',')}],pm=[${(t.parentMembers ?? []).join(',')}],inline=${t.isInline ? 1 : 0},int=[${serializeIntValues(t.intValues)}])`;
    case 'lattice':
      return `lattice(${t.area}::${t.name},[${t.members.join(',')}],int=[${serializeIntValues(t.intValues)}],partial=${t.isPartial ? 1 : 0},bot=${t.bottomOrdinal ?? ''},top=${t.topOrdinal ?? ''},leq=${JSON.stringify(t.leqMatrix ?? null)},join=${JSON.stringify(t.joinMatrix ?? null)},meet=${JSON.stringify(t.meetMatrix ?? null)})`;
    case 'refined_alias': {
      const key = `refined_alias:${t.area}::${t.name}`;
      if (seen.has(key)) return `cycle(${key})`;
      seen.add(key);
      try {
        return `refined_alias(${t.area}::${t.name},base=${serializeSemTypeStructural(t.base, seen)},where=${stripSpanJson(t.where)})`;
      } finally {
        seen.delete(key);
      }
    }
    case 'record': {
      const key = t.name !== undefined ? `record:${t.area ?? ''}::${t.name}` : undefined;
      if (key !== undefined) {
        if (seen.has(key)) return `cycle(${key})`;
        seen.add(key);
      }
      try {
        const fields = [...t.fields.entries()]
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([k, v]) => `${k}:${serializeSemTypeStructural(v, seen)}`)
          .join(',');
        const rest =
          t.restField !== undefined
            ? `,rest=${t.restField.name}:${serializeSemTypeStructural(t.restField.keyType, seen)}->${serializeSemTypeStructural(t.restField.valueType, seen)}${t.restField.lenBounds ? `,len=${t.restField.lenBounds.min}..${t.restField.lenBounds.max}` : ''}`
            : '';
        const typeArgs =
          t.typeArgs !== undefined && t.typeArgs.length > 0
            ? `,args=[${t.typeArgs.map(a => serializeSemTypeStructural(a, seen)).join(',')}]`
            : '';
        const where = t.where !== undefined ? `,where=${stripSpanJson(t.where)}` : '';
        const whereClauses = getRecordWhereClauses(t);
        const wcs = whereClauses !== undefined && whereClauses.length > 0 ? `,whereClauses=${stripSpanJson(whereClauses)}` : '';
        return `record(${t.area ?? ''}::${t.name ?? ''},disp=${t.displayName ?? ''},gen=${t.genericBaseName ?? ''},rec=${t.isRec ? 1 : 0},depth=${t.maxDepth ?? ''}${typeArgs},{${fields}}${rest}${where}${wcs})`;
      } finally {
        if (key !== undefined) seen.delete(key);
      }
    }
    case 'union': {
      const key = `union:${t.area}::${t.name}`;
      if (seen.has(key)) return `cycle(${key})`;
      seen.add(key);
      try {
        const variants = [...t.variants.entries()]
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([k, elems]) => `${k}(${elems.map(e => serializeSemTypeStructural(e, seen)).join(',')})`)
          .join('|');
        const named =
          t.namedVariants !== undefined
            ? [...t.namedVariants.entries()]
                .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
                .map(
                  ([k, fields]) =>
                    `${k}{${fields.map(f => `${f.name}:${serializeSemTypeStructural(f.type, seen)}${f.defaultValue !== undefined ? `=${stripSpanJson(f.defaultValue)}` : ''}`).join(',')}}`,
                )
                .join('|')
            : '';
        const typeArgs =
          t.typeArgs !== undefined && t.typeArgs.length > 0
            ? `,args=[${t.typeArgs.map(a => serializeSemTypeStructural(a, seen)).join(',')}]`
            : '';
        const unionWhere = (t as { readonly where?: unknown }).where;
        const where = unionWhere !== undefined ? `,where=${stripSpanJson(unionWhere)}` : '';
        return `union(${t.area}::${t.name},disp=${t.displayName ?? ''},gen=${t.genericBaseName ?? ''},rec=${t.isRec ? 1 : 0},depth=${t.maxDepth ?? ''}${typeArgs},v=[${variants}],nv=[${named}]${where})`;
      } finally {
        seen.delete(key);
      }
    }
    case 'atom': {
      const key = `atom:${t.area}::${t.name}`;
      if (seen.has(key)) return `cycle(${key})`;
      seen.add(key);
      try {
        const fields = [...t.fields.entries()]
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([k, v]) => `${k}:${serializeSemTypeStructural(v, seen)}`)
          .join(',');
        return `atom(${t.area}::${t.name},{${fields}})`;
      } finally {
        seen.delete(key);
      }
    }
    case 'entity': {
      const key = `entity:${t.area}::${t.name}`;
      if (seen.has(key)) return `cycle(${key})`;
      seen.add(key);
      try {
        const fields = [...t.fields.entries()]
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(
            ([k, fi]) =>
              `${k}:${fi.mutability}:${fi.isGhost ? 'g' : ''}${fi.isKey ? 'k' : ''}:${serializeSemTypeStructural(fi.type, seen)}${fi.defaultValue !== undefined ? `=${stripSpanJson(fi.defaultValue)}` : ''}`,
          )
          .join(',');
        return `entity(${t.area}::${t.name},key=${t.keyField ?? ''},{${fields}},idx=${JSON.stringify(t.indexes ?? null)},acyc=${JSON.stringify(t.acyclics ?? null)})`;
      } finally {
        seen.delete(key);
      }
    }
    default: {
      const _exhaustive: never = t;
      return String(_exhaustive);
    }
  }
}

/** Serializes the full structural spec boundary surface used for target boundary cache keys. */
export function serializeSpecBoundarySurface(program: ProgramEnv, config: CanonConfig): string {
  const parts: string[] = [];
  for (const area of program.areaOrder) {
    const areaCodec = parseAstCodecOpts(extractRawCodecOpts(area.header.clauses.find(c => c.kind === 'codec')));
    const depCodecTag = isExternalArea(area) ? `:dep=${area.origin}:${JSON.stringify(area.depManifestCodec ?? null)}` : '';
    parts.push(`area:${area.areaName}:${toPosixPath(area.file)}:codec=${JSON.stringify(areaCodec)}${depCodecTag}`);
    const multiCreate = findMultiCreateAction(area, program);
    if (multiCreate !== null) {
      parts.push(`multi_create:${multiCreate.actionName}:${multiCreate.entityName}:${multiCreate.count}`);
    }
    for (const c of area.header.clauses) {
      if (c.kind === 'owns_code' || c.kind === 'guarded') {
        parts.push(`${c.kind}:${c.paths.map(p => p.value).join(',')}`);
      } else if (c.kind === 'owns_glue') {
        const roles = c.roles.map(r => (r.target !== undefined ? `${r.kind}(${r.target})` : r.kind)).join(',');
        parts.push(`owns_glue:${c.paths.map(p => p.value).join(',')}:implements:${roles}`);
      } else if (c.kind === 'owns_enum') {
        parts.push(`owns_enum:${c.enums.map(e => e.name).join(',')}`);
      } else if (c.kind === 'imports_only' || c.kind === 'imports_code' || c.kind === 'reads') {
        parts.push(`${c.kind}:${c.areas.map(a => a.name).join(',')}`);
      } else if (c.kind === 'binds_schema') {
        const t = area.types.get(c.target.name.name);
        const merged = mergeCodecOptions(config.codec, areaCodec, parseAstCodecOpts(extractRawCodecOpts(c)));
        parts.push(
          `binds_schema:${c.span.start.line}:${c.span.start.col}:${c.target.name.name}:${c.forTarget?.name ?? '*'}:${c.endpoint.module.value}::${c.endpoint.exportName.name}:${t ? serializeSemTypeStructural(t.semType) : ''}:${JSON.stringify(merged)}`,
        );
      } else if (c.kind === 'binds_fn') {
        const fn = area.callables.get(c.name.name);
        const merged = mergeCodecOptions(config.codec, areaCodec, parseAstCodecOpts(extractRawCodecOpts(c)));
        const sig =
          fn && 'params' in fn && 'returnType' in fn
            ? `${fn.params.map(p => `${p.name}:${serializeSemTypeStructural(p.type)}`).join(',')}=>${serializeSemTypeStructural(fn.returnType)}`
            : '';
        parts.push(
          `binds_fn:${c.span.start.line}:${c.span.start.col}:${c.name.name}:${c.forTarget?.name ?? '*'}:${c.endpoint.module.value}::${c.endpoint.exportName.name}:${sig}:${JSON.stringify(merged)}`,
        );
      } else if (c.kind === 'binds_adapter') {
        const merged = mergeCodecOptions(config.codec, areaCodec, parseAstCodecOpts(extractRawCodecOpts(c)));
        parts.push(
          `binds_adapter:${c.span.start.line}:${c.span.start.col}:${c.name.name}:${c.forTarget?.name ?? '*'}:${c.endpoint.module.value}::${c.endpoint.exportName.name}:${JSON.stringify(merged)}`,
        );
      }
    }
    for (const decl of area.spec.decls) {
      if (decl.kind === 'LawDecl' && decl.mode === 'any') {
        const bodyKey = stripSpanJson({ q: decl.quantifiers, w: decl.where, b: decl.body });
        parts.push(`any_law:${decl.name.name}:${decl.adapters.map(a => a.name).join(',')}:${bodyKey}`);
      }
    }
    for (const enumName of [...area.ownsEnums].sort()) {
      const t = area.types.get(enumName);
      parts.push(`enum:${enumName}:${t ? serializeSemTypeStructural(t.semType) : ''}`);
    }
    for (const [tName, tEntry] of [...area.types.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      parts.push(`type:${tName}:${serializeSemTypeStructural(tEntry.semType)}`);
    }
  }
  return parts.join('\n');
}

function readOptionalFile(absPath: string): string | null {
  try {
    return existsSync(absPath) && statSync(absPath).isFile() ? readFileSync(absPath, 'utf8') : null;
  } catch {
    return null;
  }
}

function stripJsonc(raw: string): string {
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function parseTsconfigExtends(raw: string): readonly string[] {
  try {
    const parsed = JSON.parse(stripJsonc(raw)) as { extends?: unknown };
    if (typeof parsed.extends === 'string') return [parsed.extends];
    if (Array.isArray(parsed.extends)) return parsed.extends.filter((x): x is string => typeof x === 'string');
  } catch {
    // Ignore malformed tsconfig; raw text is still hashed.
  }
  return [];
}

function resolveTsconfigExtendsPath(fromFile: string, workspaceRoot: string, spec: string): string | null {
  const bases =
    spec.startsWith('.') || spec.startsWith('/') ? [resolve(dirname(fromFile), spec)] : [join(workspaceRoot, 'node_modules', spec)];
  for (const base of bases) {
    const cands = base.endsWith('.json') ? [base] : [base, `${base}.json`, join(base, 'tsconfig.json')];
    for (const c of cands) {
      if (existsSync(c)) {
        try {
          if (statSync(c).isFile()) return c;
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

function resolveBoundModuleFile(workspaceRoot: string, rawMod: string): string | null {
  const clean = rawMod.trim();
  if (clean.length === 0) return null;
  const base = resolve(workspaceRoot, clean);
  const candidates = [base];
  const jsMatch = /\.(mjs|cjs|js)$/.exec(base);
  if (jsMatch !== null) {
    const stem = base.slice(0, -jsMatch[0].length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, `${stem}.d.ts`);
  }
  for (const ext of BIND_CANDIDATE_EXTS) candidates.push(`${base}${ext}`);
  for (const c of candidates) {
    if (existsSync(c)) {
      try {
        if (statSync(c).isFile()) return c;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

/**
 * Collects additional boundary cache inputs not covered by `collectWorkspaceTargetFiles`:
 * - `.d.ts`/`.js`/`.mjs`/`.cjs` workspace files outside `node_modules`/`.git`/`.canon`
 * - `gen_dir` (and workspace) files referenced by `binds` clauses
 * - all nested `tsconfig*.json` files plus `extends`-resolved `tsconfig` files
 */
export function collectExtraBoundaryCacheInputs(
  workspaceRoot: string,
  config: CanonConfig,
  program: ProgramEnv,
  targetId: string,
  configuredTsConfigs: readonly string[],
): readonly string[] {
  const normId = targetId.trim().toLowerCase();
  const isPython = normId === 'python' || normId === 'py';
  const isRust = normId === 'rust' || normId === 'rs';
  const extraFiles = new Map<string, string>();
  const tsconfigQueue: string[] = [];

  for (const rel of configuredTsConfigs) {
    tsconfigQueue.push(resolve(workspaceRoot, rel));
  }

  if (!isPython && !isRust) {
    const walk = (absDir: string, relDir: string): void => {
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const entry of entries) {
        if (SKIP_CACHE_WALK_DIRS.has(entry.name) || entry.name.startsWith('.tmp-')) continue;
        const abs = join(absDir, entry.name);
        const rel = relDir === '' ? entry.name : pathPosix.join(relDir, entry.name);
        if (entry.isDirectory()) {
          if (existsSync(join(abs, 'canon.toml'))) continue;
          walk(abs, rel);
        } else if (entry.isFile()) {
          if (TSCONFIG_NAME_RE.test(entry.name)) {
            tsconfigQueue.push(abs);
          } else if (EXTRA_TS_EXT_RE.test(entry.name)) {
            const text = readOptionalFile(abs);
            if (text !== null) extraFiles.set(`extra:${rel}`, text);
          }
        }
      }
    };
    walk(workspaceRoot, '');

    const visitedTsconfigs = new Set<string>();
    while (tsconfigQueue.length > 0) {
      const absCfg = resolve(tsconfigQueue.shift()!);
      if (visitedTsconfigs.has(absCfg)) continue;
      visitedTsconfigs.add(absCfg);
      const text = readOptionalFile(absCfg);
      if (text === null) continue;
      const key = `tsconfig:${toPosixPath(relative(workspaceRoot, absCfg))}`;
      extraFiles.set(key, text);
      for (const ext of parseTsconfigExtends(text)) {
        const resolved = resolveTsconfigExtendsPath(absCfg, workspaceRoot, ext);
        if (resolved !== null && !visitedTsconfigs.has(resolve(resolved))) {
          tsconfigQueue.push(resolved);
        }
      }
    }
  }

  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    for (const c of area.header.clauses) {
      if (c.kind !== 'binds_schema' && c.kind !== 'binds_fn' && c.kind !== 'binds_adapter') continue;
      const absBound = resolveBoundModuleFile(workspaceRoot, c.endpoint.module.value);
      if (absBound === null) continue;
      const text = readOptionalFile(absBound);
      if (text !== null) {
        extraFiles.set(`bound:${toPosixPath(relative(workspaceRoot, absBound))}`, text);
      }
    }
  }

  return [...extraFiles.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k, v]) => `${k}\0${v}`);
}
