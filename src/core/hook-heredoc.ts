/**
 * Quote-aware shell heredoc extractor and inline script helpers for pre-tool
 * hook inspection (zero `node:` / `bun:` imports).
 */

export interface ExtractedHeredocs {
  readonly stripped: string;
  readonly bodies: readonly string[];
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly lines: string[];
}

export const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
export const INLINE_RUNTIME_RE = /^(?:node|bun|python(?:\d+(?:\.\d+)*)?|perl|ruby)$/;

/** Check whether an inline runtime script body invokes git hook bypass flags or `HUSKY=0`. */
export function hasInlineRuntimeNoVerify(body: string): boolean {
  return (
    /\bgit\b[\s\S]{0,120}(?:--no-ver(?:i(?:f(?:y)?)?)?|core\.hookspath|\bcommit\b[\s\S]{0,80}(?:['"]-n['"]|\s-n\b))/i.test(body) ||
    /\bHUSKY['"]?\s*[:=]\s*['"]?0\b/.test(body)
  );
}

function readHeredocDelimiter(
  line: string,
  startIdx: number,
): { readonly delimiter: string; readonly stripTabs: boolean; readonly nextIdx: number } {
  let j = startIdx;
  const stripTabs = line[j] === '-';
  if (stripTabs) j++;
  while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
  let delimiter = '';
  let quote: "'" | '"' | null = null;
  let escape = false;
  for (; j < line.length; j++) {
    const c = line[j]!;
    if (escape) {
      delimiter += c;
      escape = false;
    } else if (quote === "'") {
      if (c === "'") quote = null;
      else delimiter += c;
    } else if (quote === '"') {
      if (c === '\\' && /["\\$`]/.test(line[j + 1] ?? '')) escape = true;
      else if (c === '"') quote = null;
      else delimiter += c;
    } else if (c === '\\') escape = true;
    else if (c === "'" || c === '"') quote = c;
    else if (/[\s;|&<>()]/.test(c)) break;
    else delimiter += c;
  }
  return { delimiter, stripTabs, nextIdx: j };
}

/**
 * Separate shell heredoc body lines (`<<EOF`, `<<'EOF'`, `<<-EOF`, etc.) from
 * command lines while preserving redirections and command text on the header line.
 */
export function extractShellHeredocs(command: string): ExtractedHeredocs {
  if (!command.includes('<<')) return { stripped: command, bodies: [] };
  const strippedLines: string[] = [];
  const bodies: string[] = [];
  const pending: PendingHeredoc[] = [];
  let quote: "'" | '"' | null = null;
  let escape = false;
  let sawHeredoc = false;

  for (const line of command.split(/\r?\n/)) {
    if (pending.length > 0) {
      const cur = pending[0]!;
      const normalized = cur.stripTabs ? line.replace(/^\t+/, '') : line;
      if (normalized === cur.delimiter) {
        bodies.push(cur.lines.join('\n'));
        pending.shift();
      } else {
        cur.lines.push(normalized);
      }
      continue;
    }
    strippedLines.push(line);
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (escape) {
        escape = false;
        continue;
      }
      if (quote !== "'" && ch === '\\') {
        escape = true;
        continue;
      }
      if (quote !== '"' && ch === "'") {
        quote = quote === "'" ? null : "'";
        continue;
      }
      if (quote !== "'" && ch === '"') {
        quote = quote === '"' ? null : '"';
        continue;
      }
      if (quote !== null) continue;
      if (ch === '#' && (i === 0 || /[\s;|&(]/.test(line[i - 1]!))) break;
      if (ch === '<' && line[i + 1] === '<') {
        if (line[i + 2] === '<') {
          i += 2;
          continue;
        }
        const op = readHeredocDelimiter(line, i + 2);
        if (op.delimiter.length > 0) {
          pending.push({ delimiter: op.delimiter, stripTabs: op.stripTabs, lines: [] });
          sawHeredoc = true;
        }
        i = op.nextIdx - 1;
      }
    }
    if (escape) escape = false;
  }
  while (pending.length > 0) bodies.push(pending.shift()!.lines.join('\n'));
  return sawHeredoc ? { stripped: strippedLines.join('\n'), bodies } : { stripped: command, bodies: [] };
}
