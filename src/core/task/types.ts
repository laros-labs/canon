import type { GlueRoleAst } from '../ast.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import type { Comment } from '../lexer.ts';
import type { TaskMode } from './canon_task.types.canon.ts';

export type { TaskMode };

export type TaskPhase = 'spec' | 'code';

export type TaskSpecDeclKind =
  | 'example'
  | 'rule'
  | 'action'
  | 'grid'
  | 'check'
  | 'query'
  | 'effect'
  | 'type'
  | 'record'
  | 'enum'
  | 'lattice'
  | 'atom'
  | 'entity'
  | 'state'
  | 'assume'
  | 'law'
  | 'invariant'
  | 'sweep'
  | 'area_header';

export const TASK_DECL_KINDS: ReadonlySet<string> = new Set<TaskSpecDeclKind>([
  'example',
  'rule',
  'action',
  'grid',
  'check',
  'query',
  'effect',
  'type',
  'record',
  'enum',
  'lattice',
  'atom',
  'entity',
  'state',
  'assume',
  'law',
  'invariant',
  'sweep',
  'area_header',
]);

export type AllowSpecItem =
  | {
      readonly kind: 'symbol';
      readonly add: boolean;
      readonly declKind?: TaskSpecDeclKind;
      readonly area: string;
      readonly symbol: string;
      readonly isQuotedName: boolean;
      readonly span: Span;
    }
  | { readonly kind: 'add_kind'; readonly declKind: TaskSpecDeclKind; readonly area: string; readonly span: Span };

export type AllowCodeItem =
  | { readonly kind: 'owns'; readonly area: string; readonly span: Span }
  | { readonly kind: 'owns_glue'; readonly area: string; readonly role?: GlueRoleAst; readonly span: Span }
  | { readonly kind: 'owns_all'; readonly area: string; readonly span: Span }
  | { readonly kind: 'pattern'; readonly pattern: string; readonly span: Span };

export interface TaskSymbolRef {
  readonly area: string;
  readonly symbol: string;
  readonly isQuotedName: boolean;
  readonly span: Span;
}

export type ReproTarget =
  | { readonly kind: 'spec' }
  | { readonly kind: 'binds'; readonly span: Span }
  | { readonly kind: 'adapter'; readonly adapterId: string; readonly span: Span };

export interface ReproExampleEntry {
  readonly kind?: 'example';
  readonly area: string;
  readonly exampleName: string;
  readonly target: ReproTarget;
  readonly span: Span;
}

export interface ReproLawWitnessEntry {
  readonly kind: 'law';
  readonly area: string;
  readonly lawName: string;
  readonly witnessPath: string;
  readonly target: ReproTarget;
  readonly span: Span;
}

export type ReproEntry = ReproExampleEntry | ReproLawWitnessEntry;

export interface TaskScopeBlock {
  readonly allowSpecExplicit: boolean;
  readonly allowSpec: readonly AllowSpecItem[];
  readonly allowCode: readonly AllowCodeItem[];
  readonly span?: Span;
}

export interface TaskExpectDiffBlock {
  readonly mustModify: readonly TaskSymbolRef[];
  readonly mustAdd: readonly TaskSymbolRef[];
  readonly mustReuse: readonly TaskSymbolRef[];
  readonly preserveLaws: boolean;
  readonly preserveInvariants: boolean;
  readonly preserveExamples: boolean;
  readonly noWildcardAbsorptions: boolean;
  readonly forbidReimplementation: boolean;
  readonly allowWeaken: readonly TaskSymbolRef[];
  readonly span?: Span;
}

export interface TaskVerifyBlock {
  readonly areas?: readonly string[];
  readonly concurrency: boolean;
  readonly draft?: boolean;
  readonly allowHoles?: boolean;
  readonly span?: Span;
}

export interface TaskContractFile {
  readonly version: { readonly major: string; readonly minor: string; readonly span: Span };
  readonly mode: TaskMode;
  readonly phase?: TaskPhase;
  readonly phaseSpan?: Span;
  readonly blindSpecReads?: boolean;
  readonly title: string;
  readonly base: string;
  readonly baseSpan?: Span;
  readonly decision?: string;
  readonly decisionSpan?: Span;
  readonly scope: TaskScopeBlock;
  readonly repro: readonly ReproEntry[];
  readonly reproSpan?: Span;
  readonly expectDiff: TaskExpectDiffBlock;
  readonly verify: TaskVerifyBlock;
  readonly comments: readonly Comment[];
  readonly span: Span;
}

export interface TaskParseResult {
  readonly ast: TaskContractFile | null;
  readonly diagnostics: readonly Diagnostic[];
}

export const DEFAULT_EXPECT_DIFF: TaskExpectDiffBlock = {
  mustModify: [],
  mustAdd: [],
  mustReuse: [],
  preserveLaws: true,
  preserveInvariants: true,
  preserveExamples: true,
  noWildcardAbsorptions: true,
  forbidReimplementation: true,
  allowWeaken: [],
};
