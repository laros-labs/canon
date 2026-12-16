import type { Span } from './diagnostics.ts';

const spanFiles = new WeakMap<Span, string>();

function isPos(val: unknown): boolean {
  if (val === null || typeof val !== 'object') return false;
  const r = val as Record<string, unknown>;
  return typeof r.line === 'number' && typeof r.col === 'number' && typeof r.offset === 'number';
}

function isSpanObj(val: unknown): val is Span {
  if (val === null || typeof val !== 'object') return false;
  const r = val as Record<string, unknown>;
  return isPos(r.start) && isPos(r.end);
}

/** Associates `span` with its originating `.canon` source file. */
export function registerSpanFile(span: Span, file: string): void {
  if (!spanFiles.has(span)) {
    spanFiles.set(span, file);
  }
}

/** Returns the recorded `.canon` file for `span`, if registered. */
export function getSpanFile(span: Span): string | undefined {
  return spanFiles.get(span);
}

/** Walks an AST node/tree and tags all contained `Span` objects with `file`. */
export function registerAstSpans(root: unknown, file: string): void {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (const item of cur) {
        if (item !== null && typeof item === 'object') stack.push(item);
      }
      continue;
    }
    if (isSpanObj(cur)) {
      registerSpanFile(cur, file);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      const child = obj[key];
      if (child !== null && typeof child === 'object') stack.push(child);
    }
  }
}
