import type { AppCodecMeta } from '../../../core/app-codec.ts';
import type { Expr } from '../../../core/ast.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import type { SemType } from '../../../core/types.ts';
import { compilePyClosedDefault } from './default-value.ts';

const PY_ORACLE_RENAME_SYMBOLS = new Set([
  'AreaOracleState',
  'ImportedStates',
  'ActionCall',
  'ActionOutcome',
  'QueryCall',
  'QueryOutcome',
  'StepResult',
  'ACTION_META',
  'create_initial_state',
  'create_imported_states',
  'can_run_action',
  'step_action',
  'can_run_query',
  'run_query',
  'createInitialState',
  'canRunAction',
  'stepAction',
]);

/** Emits a Python literal for string or boolean variant tags. */
export function pyLit(val: string | boolean): string {
  return typeof val === 'boolean' ? (val ? 'True' : 'False') : JSON.stringify(val);
}

/** Rewrites non-string, non-comment internal Python oracle symbols to `_O_*`. */
export function rewritePyOracleLinesSafe(lines: readonly string[]): string[] {
  let quote: string | null = null;
  return lines.map(ln => {
    let out = '';
    let i = 0;
    while (i < ln.length) {
      if (quote !== null) {
        if (ln.startsWith(quote, i)) {
          out += quote;
          i += quote.length;
          quote = null;
          continue;
        }
        if (ln[i] === '\\' && quote.length === 1 && i + 1 < ln.length) {
          out += ln.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += ln[i]!;
        i += 1;
        continue;
      }
      const ch = ln[i]!;
      if (ch === '#') {
        const nl = ln.indexOf('\n', i);
        if (nl < 0) {
          out += ln.slice(i);
          break;
        }
        out += ln.slice(i, nl);
        i = nl;
        continue;
      }
      if (ln.startsWith("'''", i) || ln.startsWith('"""', i)) {
        quote = ln.slice(i, i + 3);
        out += quote;
        i += 3;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
        i += 1;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i + 1;
        while (j < ln.length && /[A-Za-z0-9_]/.test(ln[j]!)) j += 1;
        const id = ln.slice(i, j);
        const afterDot = i > 0 && ln[i - 1] === '.';
        let k = j;
        while (k < ln.length && (ln[k] === ' ' || ln[k] === '\t')) k += 1;
        const nextCh = ln[k];
        const isLowerFieldOrKwarg = /^[a-z_]/.test(id) && (nextCh === ':' || (nextCh === '=' && ln[k + 1] !== '='));
        out += !afterDot && !isLowerFieldOrKwarg && PY_ORACLE_RENAME_SYMBOLS.has(id) ? `_O_${id}` : id;
        i = j;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  });
}

/**
 * Compiles a Canon constant default expression into a Python wire literal via Core's
 * `ClosedDefaultEntry` evaluator (`default-value.ts`, zero independent AST evaluator).
 */
export function compilePyDefaultWireExpr(
  expr: Expr,
  t: SemType,
  ctx: { readonly opts: CodecOptions; readonly meta: AppCodecMeta },
): string {
  return compilePyClosedDefault(expr, t, ctx.opts, ctx.meta, 'wire_expr');
}
