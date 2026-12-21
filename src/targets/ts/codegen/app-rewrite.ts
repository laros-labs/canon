import { sanitizeIdent } from './names.ts';

const TS_PARAM_KEYWORDS = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'null',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  'await',
  'arguments',
  'eval',
]);

const VALID_TS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export const APP_CONTRACT_RESERVED_NAMES = [
  'DecodeError',
  'DecodeResult',
  'ActionInput',
  'ActionOutcome',
  'QueryInput',
  'QueryOutcome',
] as const;

export const ORACLE_RENAME_SYMBOLS = new Set([
  'AreaOracleState',
  'ImportedStates',
  'ActionCall',
  'ActionOutcome',
  'ACTION_META',
  'StepResult',
  'StepOutcome',
  'ActionRunResult',
  'canRunAction',
  'stepAction',
  'createInitialState',
  'createImportedStates',
  'createStateSnapshot',
]);

/** Escapes parameter identifiers that collide with JavaScript/TypeScript keywords. */
export function safeTsParamIdent(name: string): string {
  const s = sanitizeIdent(name);
  return TS_PARAM_KEYWORDS.has(s) ? `${s}_` : s;
}

/**
 * Allocates unique, keyword-safe parameter identifiers for a batch of Canon parameter names.
 * Keyword-escaped idents yield to sibling verbatim clean names (appending `_` until free) so
 * e.g. `["class", "class_"]` never collide after escaping.
 */
export function allocateUniqueTsParamIdents(rawNames: readonly string[], reserved: ReadonlySet<string> = new Set()): readonly string[] {
  const cleanNames = rawNames.map(n => sanitizeIdent(n));
  const used = new Set<string>(reserved);
  const out: string[] = [];
  for (let i = 0; i < rawNames.length; i += 1) {
    const escaped = safeTsParamIdent(rawNames[i]!);
    const siblingClean = new Set(cleanNames.filter((_, j) => j !== i));
    let ident = reserved.has(escaped) ? `${escaped}_` : escaped;
    while (used.has(ident) || (ident !== cleanNames[i] && siblingClean.has(ident))) {
      ident = `${ident}_`;
    }
    used.add(ident);
    out.push(ident);
  }
  return out;
}

/** Formats a property key for TS interfaces/type literals. */
export function tsTypePropKey(key: string): string {
  return VALID_TS_IDENT_RE.test(key) && key !== '__proto__' ? key : JSON.stringify(key);
}

/** Formats a property key for TS object literals (`{ ... }`), guarding `__proto__`. */
export function tsObjPropKey(key: string): string {
  if (key === '__proto__') return '["__proto__"]';
  return VALID_TS_IDENT_RE.test(key) ? key : JSON.stringify(key);
}

/** Formats a safe property read expression (`obj.k` or `obj["k"]`). */
export function tsPropAccess(objExpr: string, key: string): string {
  return VALID_TS_IDENT_RE.test(key) && key !== '__proto__' ? `${objExpr}.${key}` : `${objExpr}[${JSON.stringify(key)}]`;
}

/** Formats an own-property existence check before reading `obj[key]`. */
export function tsHasOwnProp(objExpr: string, key: string): string {
  return `Object.prototype.hasOwnProperty.call(${objExpr}, ${JSON.stringify(key)})`;
}

export interface NamedTsHelperBlock {
  readonly name: string;
  readonly lines: readonly string[];
}

interface ScanState {
  inBlockComment: boolean;
  quote: "'" | '"' | '`' | null;
}

function scanTsLine(line: string, state: ScanState, renameOracleIds: boolean): { readonly braceDelta: number; readonly rewritten: string } {
  let braceDelta = 0;
  let out = '';
  let i = 0;

  while (i < line.length) {
    const ch = line[i]!;
    const nxt = line[i + 1] ?? '';

    if (state.inBlockComment) {
      out += ch;
      if (ch === '*' && nxt === '/') {
        out += '/';
        state.inBlockComment = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (state.quote !== null) {
      out += ch;
      if (ch === '\\' && i + 1 < line.length) {
        out += nxt;
        i += 2;
        continue;
      }
      if (ch === state.quote) {
        state.quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === '/' && nxt === '/') {
      out += line.slice(i);
      break;
    }
    if (ch === '/' && nxt === '*') {
      state.inBlockComment = true;
      out += '/*';
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      state.quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '{') {
      braceDelta += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDelta -= 1;
      out += ch;
      i += 1;
      continue;
    }
    if (renameOracleIds && /[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j]!)) j += 1;
      const ident = line.slice(i, j);
      out += ORACLE_RENAME_SYMBOLS.has(ident) ? `_O_${ident}` : ident;
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { braceDelta, rewritten: out };
}

/** Rewrites non-string, non-comment internal oracle identifiers to `_O_*` and strips `export `. */
export function rewriteOracleLinesSafe(lines: readonly string[]): readonly string[] {
  const st: ScanState = { inBlockComment: false, quote: null };
  return lines.map(ln => scanTsLine(ln.replace(/^export /, ''), st, true).rewritten);
}

/** Splits top-level non-exported `type`/`interface`/`const`/`function` blocks using comment/string-aware braces. */
export function splitOracleStatefulBlocksSafe(lines: readonly string[]): {
  readonly keepLines: readonly string[];
  readonly fnBlocks: readonly NamedTsHelperBlock[];
} {
  const keepLines: string[] = [];
  const fnBlocks: NamedTsHelperBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const ln = lines[i]!;
    const declMatch = /^(?:export )?(?:function|const|type|interface) ([A-Za-z0-9_$]+)\b/.exec(ln);
    if (declMatch !== null) {
      const name = declMatch[1]!;
      const isMultiType = ln.replace(/^export /, '').startsWith('type ') && !ln.trimEnd().endsWith(';');
      const blockLines: string[] = [ln];
      const st: ScanState = { inBlockComment: false, quote: null };
      let depth = scanTsLine(ln, st, false).braceDelta;
      let done = isMultiType ? ln.trimEnd().endsWith(';') : depth <= 0 && !ln.trimEnd().endsWith('=') && !ln.trimEnd().endsWith('{');
      i += 1;
      while (i < lines.length && (!done || depth > 0 || st.inBlockComment || st.quote !== null)) {
        const cur = lines[i]!;
        blockLines.push(cur);
        depth += scanTsLine(cur, st, false).braceDelta;
        if (!st.inBlockComment && st.quote === null) {
          if (isMultiType) {
            if (depth <= 0 && cur.trimEnd().endsWith(';')) done = true;
          } else if (depth <= 0) {
            done = true;
          }
        }
        i += 1;
      }
      fnBlocks.push({ name, lines: blockLines });
      continue;
    }
    keepLines.push(ln);
    i += 1;
  }
  return { keepLines, fnBlocks };
}
