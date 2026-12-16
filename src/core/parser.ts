import type { SpecFile } from './ast.ts';
import type { Diagnostic } from './diagnostics.ts';
import { lex } from './lexer.ts';
import {
  parseArgList,
  parseExpr,
  parseFieldInit,
  parseFieldInitList,
  parseMapEntry,
} from './parser/expr.ts';
import { parseSpecFile } from './parser/spec.ts';
import { ParserCursor, type ParserHooks } from './parser/state.ts';
import { registerAstSpans } from './span-files.ts';

export interface ParseOptions {
  readonly checkFileName?: boolean;
}

export interface ParseResult {
  readonly ast: SpecFile | null;
  readonly diagnostics: readonly Diagnostic[];
}

const PARSER_HOOKS: ParserHooks = {
  parseExpr,
  parseArgList,
  parseFieldInit,
  parseFieldInitList,
  parseMapEntry,
};

/**
 * Lexes and parses a Canon specification file into an AST and diagnostics list.
 */
export function parse(source: string, file: string, options?: ParseOptions): ParseResult {
  const { tokens, comments, diagnostics: lexDiags } = lex(source, file);
  const checkFileName = options?.checkFileName ?? file.endsWith('.canon');
  const cursor = new ParserCursor(tokens, comments, file, lexDiags, PARSER_HOOKS);
  const ast = parseSpecFile(cursor, checkFileName);
  if (ast !== null) {
    registerAstSpans(ast, file);
  }
  return {
    ast,
    diagnostics: cursor.diagnostics,
  };
}
