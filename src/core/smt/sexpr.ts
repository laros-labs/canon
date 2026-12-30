/**
 * Pure SMT-LIB2 S-expression printer, literal escaper, and Z3 model parser.
 *
 * Handles `(get-value ...)` responses (`((x 42) (y (- 5)) (s "hi"))`) as well as
 * `(define-fun x () Int 42)` model outputs.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

export type SExpr =
  | { readonly kind: 'atom'; readonly value: string }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'list'; readonly items: readonly SExpr[] };

const SIMPLE_SMT_SYMBOL_RE = /^[A-Za-z~!@$%^&*_+=<>.?/-][A-Za-z0-9~!@$%^&*_+=<>.?/-]*$/;
const SMT_RESERVED = new Set([
  'assert',
  'check-sat',
  'declare-const',
  'declare-fun',
  'define-fun',
  'exists',
  'forall',
  'get-model',
  'get-value',
  'let',
  'par',
  'set-logic',
  'set-option',
  'true',
  'false',
  'and',
  'or',
  'not',
  'ite',
  'div',
  'mod',
  'abs',
]);

/** Strips outer SMT-LIB2 `|...|` quoting from a symbol, if present. */
export function stripSmtPipes(sym: string): string {
  if (sym.length >= 2 && sym.startsWith('|') && sym.endsWith('|')) {
    return sym.slice(1, -1);
  }
  return sym;
}

/** Looks up a symbol in a parsed SMT model map, handling both raw and `|...|`-quoted identifiers. */
export function lookupSmtModelValue(model: ReadonlyMap<string, SExpr>, sym: string): SExpr | undefined {
  return model.get(sym) ?? model.get(stripSmtPipes(sym));
}

/** Formats an SMT-LIB2 symbol, pipe-quoting when needed. */
export function smtIdent(raw: string): string {
  if (raw.length > 0 && SIMPLE_SMT_SYMBOL_RE.test(raw) && !SMT_RESERVED.has(raw) && !raw.startsWith('-')) {
    return raw;
  }
  const safe = raw.replace(/[|\\]/g, '_');
  return `|${safe}|`;
}

/** Formats a signed `bigint` as a valid SMT-LIB2 integer literal (`(- 5)` for negatives). */
export function smtIntLit(value: bigint): string {
  if (value < 0n) return `(- ${(-value).toString()})`;
  return value.toString();
}

/** Formats a JS string as an SMT-LIB2 string literal using `""` doubling and `\u{hex}` escapes. */
export function smtStringLit(value: string): string {
  let out = '"';
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (ch === '"') {
      out += '""';
    } else if (ch === '\\') {
      out += '\\u{5c}';
    } else if (cp >= 0x20 && cp <= 0x7e) {
      out += ch;
    } else {
      out += `\\u{${cp.toString(16)}}`;
    }
  }
  return `${out}"`;
}

export function smtNot(e: string): string {
  return `(not ${e})`;
}

export function smtAnd(items: readonly string[]): string {
  if (items.length === 0) return 'true';
  if (items.length === 1) return items[0]!;
  return `(and ${items.join(' ')})`;
}

export function smtOr(items: readonly string[]): string {
  if (items.length === 0) return 'false';
  if (items.length === 1) return items[0]!;
  return `(or ${items.join(' ')})`;
}

export function smtEq(a: string, b: string): string {
  return `(= ${a} ${b})`;
}

export function smtImplies(a: string, b: string): string {
  return `(=> ${a} ${b})`;
}

export function smtIte(cond: string, t: string, f: string): string {
  return `(ite ${cond} ${t} ${f})`;
}

/** Sums boolean indicator terms as an SMT Int (`'0'` for empty, bare term for 1, `(+ ...)` for 2+). */
export function sumBoolTerms(terms: readonly string[]): string {
  if (terms.length === 0) return '0';
  const bits = terms.map(t => (t === 'true' ? '1' : t === 'false' ? '0' : smtIte(t, '1', '0')));
  return bits.length === 1 ? bits[0]! : `(+ ${bits.join(' ')})`;
}

export function printSExpr(expr: SExpr): string {
  if (expr.kind === 'atom') return expr.value;
  if (expr.kind === 'string') return smtStringLit(expr.value);
  return `(${expr.items.map(printSExpr).join(' ')})`;
}

function unescapeSmtString(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '"' && raw[i + 1] === '"') {
      out += '"';
      i += 2;
      continue;
    }
    if (raw[i] === '\\' && raw[i + 1] === 'u') {
      if (raw[i + 2] === '{') {
        const end = raw.indexOf('}', i + 3);
        if (end > i + 3) {
          const hex = raw.slice(i + 3, end);
          const cp = Number.parseInt(hex, 16);
          if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
            out += String.fromCodePoint(cp);
            i = end + 1;
            continue;
          }
        }
      } else if (i + 6 <= raw.length) {
        const hex = raw.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCodePoint(Number.parseInt(hex, 16));
          i += 6;
          continue;
        }
      }
    }
    out += raw[i]!;
    i += 1;
  }
  return out;
}

/** Parses a sequence of SMT-LIB2 S-expressions from solver output text. Rejects truncated/unclosed tokens. */
export function parseSExprs(input: string): readonly SExpr[] {
  let idx = 0;
  let syntaxError = false;
  const n = input.length;

  const skipWs = (): void => {
    while (idx < n) {
      const ch = input[idx]!;
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        idx += 1;
      } else if (ch === ';') {
        while (idx < n && input[idx] !== '\n') idx += 1;
      } else {
        break;
      }
    }
  };

  const readOne = (): SExpr | null => {
    skipWs();
    if (idx >= n) return null;
    const ch = input[idx]!;
    if (ch === '(') {
      idx += 1;
      const items: SExpr[] = [];
      while (idx < n) {
        skipWs();
        if (idx >= n) {
          syntaxError = true;
          return null;
        }
        if (input[idx] === ')') {
          idx += 1;
          return { kind: 'list', items };
        }
        const sub = readOne();
        if (sub === null) {
          syntaxError = true;
          return null;
        }
        items.push(sub);
      }
      syntaxError = true;
      return null;
    }
    if (ch === ')') {
      syntaxError = true;
      idx += 1;
      return null;
    }
    if (ch === '"') {
      idx += 1;
      let raw = '';
      let closed = false;
      while (idx < n) {
        if (input[idx] === '"') {
          if (input[idx + 1] === '"') {
            raw += '""';
            idx += 2;
            continue;
          }
          idx += 1;
          closed = true;
          break;
        }
        raw += input[idx]!;
        idx += 1;
      }
      if (!closed) {
        syntaxError = true;
        return null;
      }
      return { kind: 'string', value: unescapeSmtString(raw) };
    }
    if (ch === '|') {
      idx += 1;
      const start = idx;
      while (idx < n && input[idx] !== '|') idx += 1;
      if (idx >= n || input[idx] !== '|') {
        syntaxError = true;
        return null;
      }
      const sym = input.slice(start, idx);
      idx += 1;
      return { kind: 'atom', value: sym };
    }
    const start = idx;
    while (idx < n) {
      const c = input[idx]!;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '(' || c === ')' || c === ';') break;
      idx += 1;
    }
    return { kind: 'atom', value: input.slice(start, idx) };
  };

  const out: SExpr[] = [];
  while (idx < n && !syntaxError) {
    skipWs();
    if (idx >= n) break;
    const expr = readOne();
    if (expr !== null) out.push(expr);
  }
  return syntaxError ? [] : out;
}

/**
 * Extracts variable -> value bindings from Z3 `(get-value ...)` output `((x 42) (y (- 5)))`
 * or `(model (define-fun x () Int 42) ...)` output.
 */
export function parseSmtModelValues(modelText: string): ReadonlyMap<string, SExpr> {
  const out = new Map<string, SExpr>();
  const forms = parseSExprs(modelText);

  const visitDefineFuns = (items: readonly SExpr[]): void => {
    for (const item of items) {
      if (item.kind !== 'list' || item.items.length < 5) continue;
      const head = item.items[0];
      const name = item.items[1];
      const params = item.items[2];
      if (head?.kind === 'atom' && head.value === 'define-fun' && name?.kind === 'atom' && params?.kind === 'list' && params.items.length === 0) {
        out.set(name.value, item.items[4]!);
      }
    }
  };

  for (const form of forms) {
    if (form.kind !== 'list' || form.items.length === 0) continue;
    const first = form.items[0]!;
    if (first.kind === 'atom' && first.value === 'model') {
      visitDefineFuns(form.items.slice(1));
      continue;
    }
    if (first.kind === 'atom' && first.value === 'define-fun') {
      visitDefineFuns([form]);
      continue;
    }
    // Check `(get-value ...)` list of `(var val)` pairs
    let allPairs = true;
    for (const pair of form.items) {
      if (pair.kind !== 'list' || pair.items.length !== 2 || pair.items[0]?.kind !== 'atom') {
        allPairs = false;
        break;
      }
    }
    if (allPairs) {
      for (const pair of form.items) {
        if (pair.kind === 'list' && pair.items[0]?.kind === 'atom') {
          out.set(pair.items[0].value, pair.items[1]!);
        }
      }
    } else {
      visitDefineFuns(form.items);
    }
  }

  return out;
}

/** Evaluates a constant SMT-LIB2 boolean S-expression. */
export function evalSExprBool(expr: SExpr | undefined): boolean | null {
  if (expr === undefined || expr.kind !== 'atom') return null;
  if (expr.value === 'true') return true;
  if (expr.value === 'false') return false;
  return null;
}

/** Evaluates a constant SMT-LIB2 integer S-expression (`42`, `(- 5)`, `(+ 1 2)`). */
export function evalSExprBigInt(expr: SExpr | undefined): bigint | null {
  if (expr === undefined) return null;
  if (expr.kind === 'atom') {
    if (/^-?[0-9]+$/.test(expr.value)) return BigInt(expr.value);
    return null;
  }
  if (expr.kind === 'list' && expr.items.length === 2 && expr.items[0]?.kind === 'atom' && expr.items[0].value === '-') {
    const inner = evalSExprBigInt(expr.items[1]);
    return inner !== null ? -inner : null;
  }
  return null;
}

/** Evaluates a constant SMT-LIB2 string S-expression. */
export function evalSExprString(expr: SExpr | undefined): string | null {
  if (expr === undefined) return null;
  if (expr.kind === 'string') return expr.value;
  return null;
}
