import type {
  ActionDecl, AreaHeader, CheckDecl, Decl, EffectDecl, Expr, GridDecl,
  Outcome, QueryDecl, RuleDecl, SpecFile, StringNode,
} from './ast.ts';
import { makeDiagnostic, type Diagnostic, type DiagnosticCode, type Span } from './diagnostics.ts';
import { getSpanFile } from './span-files.ts';
import type { SemType } from './types.ts';

export * from './env-lookup.ts';

export type CheckOptions = {
  readonly draft?: boolean;
};

export type CheckedFileInput = {
  readonly file: string;
  readonly ast: SpecFile;
};

export type PartitionArmInfo = {
  readonly name: string;
  readonly members: readonly string[];
};

export type TypeDeclEntry = {
  readonly area: string;
  readonly name: string;
  semType: SemType;
  readonly span: Span;
  readonly decl:
    | Decl
    | {
        readonly kind: 'enum_sub';
        readonly parentEnum: string;
        readonly name: string;
        readonly span: Span;
      };
  readonly isAlias?: boolean;
  readonly aliasWhere?: Expr;
  readonly typeParams?: readonly string[];
  readonly isRec?: boolean;
  readonly maxDepth?: number;
};

export type ParamInfo = {
  readonly name: string;
  readonly type: SemType;
  readonly span: Span;
};

export type CallableEntry =
  | {
      readonly kind: 'rule';
      readonly area: string;
      readonly name: string;
      readonly typeParams?: readonly string[];
      params: readonly ParamInfo[];
      returnType: SemType;
      purity: 'pure' | 'state_reader';
      readonly decl: RuleDecl;
      readonly span: Span;
    }
  | {
      readonly kind: 'grid';
      readonly area: string;
      readonly name: string;
      params: readonly ParamInfo[];
      returnType: SemType;
      purity: 'pure' | 'state_reader';
      readonly decl: GridDecl;
      readonly span: Span;
    }
  | {
      readonly kind: 'binds_fn';
      readonly area: string;
      readonly name: string;
      params: readonly ParamInfo[];
      returnType: SemType;
      readonly purity: 'pure';
      readonly external: true;
      readonly span: Span;
    }
  | {
      readonly kind: 'check';
      readonly area: string;
      readonly name: string;
      params: readonly ParamInfo[];
      errorType: SemType;
      purity: 'pure' | 'state_reader';
      readonly decl: CheckDecl;
      readonly span: Span;
    }
  | {
      readonly kind: 'effect';
      readonly area: string;
      readonly name: string;
      params: readonly ParamInfo[];
      readonly decl: EffectDecl;
      readonly span: Span;
    }
  | {
      readonly kind: 'query';
      readonly area: string;
      readonly name: string;
      readonly tags: readonly string[];
      params: readonly ParamInfo[];
      returnType: SemType;
      errorType: SemType;
      readonly decl: QueryDecl;
      readonly span: Span;
    }
  | {
      readonly kind: 'action';
      readonly area: string;
      readonly name: string;
      readonly isEnv: boolean;
      readonly tags: readonly string[];
      params: readonly ParamInfo[];
      returnType: SemType;
      errorType: SemType;
      readonly decl: ActionDecl;
      readonly span: Span;
    };

export type ConstructorEntry =
  | {
      readonly kind: 'enum_member';
      readonly area: string;
      readonly enumName: string;
      readonly name: string;
      readonly type: SemType;
    }
  | {
      readonly kind: 'lattice_rung';
      readonly area: string;
      readonly latticeName: string;
      readonly name: string;
      readonly type: SemType;
    }
  | {
      readonly kind: 'union_variant';
      readonly area: string;
      readonly unionName: string;
      readonly name: string;
      argTypes: readonly SemType[];
      unionType: SemType;
    };

export type StateFieldEntry = {
  readonly name: string;
  type: SemType;
  readonly init: Expr;
  readonly span: Span;
};

export type AreaEnv = {
  readonly file: string;
  readonly files: readonly string[];
  readonly fileSet: ReadonlySet<string>;
  readonly fragments: readonly CheckedFileInput[];
  readonly spec: SpecFile;
  readonly areaName: string;
  readonly header: AreaHeader;
  readonly types: Map<string, TypeDeclEntry>;
  readonly callables: Map<string, CallableEntry>;
  readonly constructors: Map<string, ConstructorEntry[]>;
  readonly qualifiedConstructors: Map<string, ConstructorEntry>;
  readonly partitionsByEnum: Map<string, (readonly PartitionArmInfo[])[]>;
  readonly stateFields: Map<string, StateFieldEntry>;
  readonly adapters: Map<string, Span>;
  readonly bindsSchemaTargets: Set<string>;
  readonly importsOnly: Set<string> | null;
  readonly readsAreas: Set<string>;
  readonly transitiveReadsAreas: Set<string>;
  readonly ownsEnums: Set<string>;
  readonly importedTypes: Map<string, TypeDeclEntry>;
  readonly importedTypeSpans: Map<string, Span>;
  readonly importedCallables: Map<string, CallableEntry>;
  readonly importedConstructors: Map<string, ConstructorEntry[]>;
  readonly importedQualifiedConstructors: Map<string, ConstructorEntry>;
  activeTypeParams?: ReadonlySet<string>;
};

export type ProgramEnv = {
  readonly areas: Map<string, AreaEnv>;
  readonly areaOrder: readonly AreaEnv[];
};

export function addDiag(
  diags: Diagnostic[],
  code: DiagnosticCode,
  file: string,
  span: Span,
  message: string,
  options?: { severity?: 'error' | 'warning'; area?: string; because?: string; hint?: string },
): void {
  diags.push(makeDiagnostic(code, file, span, message, options));
}

export function checkBecause(
  because: StringNode,
  contextName: string,
  file: string,
  areaName: string,
  diags: Diagnostic[],
  decisions?: readonly StringNode[],
): void {
  const trimmed = because.value.trim();
  const emit = (span: Span, msg: string) =>
    addDiag(diags, 'E217', file, span, msg, { area: areaName });

  if (trimmed.length === 0) {
    emit(because.span, `Rationale ("because") for "${contextName}" cannot be empty.`);
  } else if (trimmed.length < 3) {
    emit(
      because.span,
      `Rationale ("because") for "${contextName}" is too short ("${trimmed}"); state why this rule or property exists.`,
    );
  }

  if (decisions !== undefined) {
    const seen = new Set<string>();
    for (const d of decisions) {
      const id = d.value.trim();
      if (id.length === 0) {
        emit(d.span, `Decision reference inside "because [...]" for "${contextName}" cannot be empty.`);
      } else if (seen.has(id)) {
        emit(d.span, `Duplicate decision reference "${id}" on "${contextName}".`);
      } else {
        seen.add(id);
      }
    }
  }
}

export function checkAreaImportAllowed(
  area: AreaEnv,
  targetAreaName: string,
): string | null {
  if (
    targetAreaName !== area.areaName &&
    area.importsOnly !== null &&
    !area.importsOnly.has(targetAreaName)
  ) {
    return `Area "${area.areaName}" cannot reference "${targetAreaName}" (not listed in "imports only").`;
  }
  return null;
}

export function fileForSpan(area: AreaEnv, span?: Span): string {
  if (span !== undefined) {
    const f = getSpanFile(span);
    if (f !== undefined && area.fileSet.has(f)) return f;
  }
  return area.file;
}

export function lookupType(
  area: AreaEnv,
  name: string,
): TypeDeclEntry | undefined {
  return area.types.get(name) ?? area.importedTypes.get(name);
}

export function collectOutcomeCallTargets(
  outcome: Outcome,
  collectExprCalls: (expr: Expr) => void,
): void {
  if (outcome.kind === 'expr') {
    collectExprCalls(outcome.expr);
  }
}
