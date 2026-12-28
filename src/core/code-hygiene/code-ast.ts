/**
 * Language-neutral AST and analysis input types for the Semantic Code Hygiene
 * engine (`W534`–`W537` + semantic `W515`). Pure module: zero host imports.
 */

export type CodeUnaryOp = 'not' | '-';

export type CodeBinaryOp = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'and' | 'or' | 'implies' | '+' | '-' | '*';

export interface CodeSwitchCase {
  readonly values: readonly CodeExprAst[];
  readonly body: CodeExprAst;
}

export type CodeExprAst =
  | { readonly kind: 'var'; readonly name: string }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'int'; readonly value: bigint }
  | { readonly kind: 'str'; readonly value: string }
  | { readonly kind: 'null' }
  | { readonly kind: 'field'; readonly target: CodeExprAst; readonly name: string }
  | { readonly kind: 'index'; readonly target: CodeExprAst; readonly index: CodeExprAst }
  | { readonly kind: 'unary'; readonly op: CodeUnaryOp; readonly operand: CodeExprAst }
  | { readonly kind: 'binary'; readonly op: CodeBinaryOp; readonly left: CodeExprAst; readonly right: CodeExprAst }
  | { readonly kind: 'in_list'; readonly negated: boolean; readonly target: CodeExprAst; readonly items: readonly CodeExprAst[] }
  | { readonly kind: 'if_expr'; readonly cond: CodeExprAst; readonly thenExpr: CodeExprAst; readonly elseExpr: CodeExprAst }
  | {
      readonly kind: 'switch_expr';
      readonly scrutinee: CodeExprAst;
      readonly cases: readonly CodeSwitchCase[];
      readonly defaultExpr?: CodeExprAst;
    }
  | {
      readonly kind: 'list_quant';
      readonly op: 'any' | 'all';
      readonly list: CodeExprAst;
      readonly item: string;
      readonly predicate: CodeExprAst;
    }
  | { readonly kind: 'call'; readonly name: string; readonly args: readonly CodeExprAst[] };

export interface CodeFnInput {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly paramNames: readonly string[];
  readonly body: CodeExprAst;
  readonly referencedDomainTypes: readonly string[];
  readonly isBoundTarget: boolean;
  readonly isGenerated: boolean;
}

export type CodeRecordKind = 'interface' | 'type' | 'class' | 'dataclass' | 'struct' | 'model';

export interface CodeRecordShape {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly kind: CodeRecordKind;
  readonly fields: ReadonlyMap<string, string>;
  readonly baseNames: readonly string[];
  readonly extendsBaseNames?: readonly string[];
}

export interface CodeExportSymbol {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly kind: string;
  readonly isEntrypoint: boolean;
  readonly isBoundTarget: boolean;
  readonly isReexported: boolean;
  readonly hasNonTestCaller: boolean;
}

export interface CodeTestBlock {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly assertionCount: number;
  readonly onlyTrivialAssertions: boolean;
  readonly mocksSubjectUnderTest: boolean;
  readonly recitesExhaustiveBoundFn: boolean;
  readonly calledBoundFns: readonly string[];
  readonly normalizedSkeletonKey: string;
  readonly nodeCount: number;
}
