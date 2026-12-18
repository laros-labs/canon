import ts from 'typescript';
import { toPosixPath } from '../../core/paths.ts';

export interface TsSourceCache {
  get(filePath: string, content: string): ts.SourceFile;
}

/** Creates a per-run memoized `ts.SourceFile` cache (parsed with `setParentNodes = true`). */
export function createTsSourceCache(): TsSourceCache {
  const entries = new Map<string, { readonly content: string; readonly sf: ts.SourceFile }>();
  return {
    get(filePath: string, content: string): ts.SourceFile {
      const key = toPosixPath(filePath);
      const cached = entries.get(key);
      if (cached !== undefined && cached.content === content) {
        return cached.sf;
      }
      const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
      entries.set(key, { content, sf });
      return sf;
    },
  };
}
