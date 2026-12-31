import type {
  ActionDecl,
  AreaHeader,
  CheckDecl,
  CodecOpts,
  ConstDecl,
  Decl,
  EffectDecl,
  Expr,
  GridDecl,
  MixinDecl,
  Outcome,
  QueryDecl,
  RuleDecl,
  SpecFile,
  StringNode,
  ViewDecl,
  WorkflowDecl,
} from './ast.ts';
import { crossPackageImportPolicy } from './canon_core.rules.canon.ts';
import type { AreaOrigin, CrossPackageImportVerdict, DepSymbolSurface } from './canon_core.types.canon.ts';
import type { CodecOptions } from './config-codec.ts';
import { makeDiagnostic, type Diagnostic, type DiagnosticCode, type Span } from './diagnostics.ts';
import { getSpanFile } from './span-files.ts';
import { containsEntityType, unwrapType, type SemEntityField, type SemType } from './types.ts';

export interface ConstInfo {
  readonly name: string;
  readonly area: string;
  readonly isPub: boolean;
  type: SemType;
  readonly decl: ConstDecl;
  resolvedValue?: unknown;
  intValue?: number;
}

export interface MixinInfo {
  readonly name: string;
  readonly area: string;
  readonly isPub: boolean;
  readonly decl: MixinDecl;
  readonly fields: Map<string, SemEntityField>;
}

export interface ViewInfo {
  readonly name: string;
  readonly area: string;
  readonly isPub: boolean;
  sourceType: SemType;
  params: readonly ParamInfo[];
  readonly outputFields: Map<string, SemType>;
  readonly wireNames: Map<string, string>;
  readonly declassifyExprs?: { readonly field: string; readonly because: string; readonly expr: Expr }[];
  readonly decl: ViewDecl;
}

export interface WorkflowSigInfo {
  readonly name: string;
  readonly area: string;
  readonly isPub: boolean;
  params: readonly ParamInfo[];
  returnType: SemType;
  readonly decl: WorkflowDecl;
}

export * from './env-lookup.ts';

export type CheckOptions = {
  readonly draft?: boolean;
  readonly codeAreas?: Readonly<Record<string, readonly string[]>>;
  readonly resolveRealPath?: (rawPath: string) => string;
};

export type CheckedFileInput = { readonly file: string; readonly ast: SpecFile };

export type PartitionArmInfo = { readonly name: string; readonly members: readonly string[] };

export type TypeDeclEntry = {
  readonly area: string;
  readonly name: string;
  semType: SemType;
  readonly span: Span;
  readonly decl: Decl | { readonly kind: 'enum_sub'; readonly parentEnum: string; readonly name: string; readonly span: Span };
  readonly codecOpts?: CodecOpts;
  readonly isAlias?: boolean;
  readonly aliasWhere?: Expr;
  readonly typeParams?: readonly string[];
  readonly isRec?: boolean;
  readonly maxDepth?: number;
};

export type ParamInfo = { readonly name: string; readonly type: SemType; readonly span: Span };

export type CallableEntry =
  | {
      readonly kind: 'rule';
      readonly area: string;
      readonly name: string;
      readonly isGhost?: boolean;
      readonly isRec?: boolean;
      maxDepth?: number;
      recScc?: readonly string[];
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
      readonly isExternFn?: boolean;
      readonly isPub?: boolean;
      readonly typeParams?: readonly string[];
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
  | { readonly kind: 'enum_member'; readonly area: string; readonly enumName: string; readonly name: string; readonly type: SemType }
  | { readonly kind: 'lattice_rung'; readonly area: string; readonly latticeName: string; readonly name: string; readonly type: SemType }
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
  readonly isGhost?: boolean;
  readonly mutability?: 'static' | 'var';
  readonly span: Span;
};

export type AreaEnv = {
  readonly file: string;
  readonly files: readonly string[];
  readonly fileSet: ReadonlySet<string>;
  readonly fragments: readonly CheckedFileInput[];
  readonly spec: SpecFile;
  readonly areaName: string;
  readonly origin: AreaOrigin;
  readonly depKey?: string;
  readonly canonicalPackageId?: string;
  readonly depManifestCodec?: CodecOptions;
  readonly header: AreaHeader;
  readonly types: Map<string, TypeDeclEntry>;
  readonly callables: Map<string, CallableEntry>;
  readonly constructors: Map<string, ConstructorEntry[]>;
  readonly qualifiedConstructors: Map<string, ConstructorEntry>;
  readonly partitionsByEnum: Map<string, (readonly PartitionArmInfo[])[]>;
  readonly stateFields: Map<string, StateFieldEntry>;
  readonly consts?: Map<string, ConstInfo>;
  readonly constInts?: Map<string, number>;
  readonly mixins?: Map<string, MixinInfo>;
  readonly views?: Map<string, ViewInfo>;
  readonly workflows: Map<string, WorkflowDecl>;
  readonly workflowSigs?: Map<string, WorkflowSigInfo>;
  readonly adapters: Map<string, Span>;
  readonly bindsSchemaTargets: Set<string>;
  readonly importsOnly: Set<string> | null;
  readonly readsAreas: Set<string>;
  readonly transitiveReadsAreas: Set<string>;
  readonly ownsEnums: Set<string>;
  readonly importedTypes: Map<string, TypeDeclEntry>;
  readonly importedTypeSpans: Map<string, Span>;
  readonly importedConsts?: Map<string, ConstInfo>;
  readonly importedMixins?: Map<string, MixinInfo>;
  readonly importedCallables: Map<string, CallableEntry>;
  readonly importedConstructors: Map<string, ConstructorEntry[]>;
  readonly importedQualifiedConstructors: Map<string, ConstructorEntry>;
  activeTypeParams?: ReadonlySet<string>;
};

export type ProgramEnv = { readonly areas: Map<string, AreaEnv>; readonly areaOrder: readonly AreaEnv[] };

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
  const emit = (span: Span, msg: string) => addDiag(diags, 'E217', file, span, msg, { area: areaName });

  if (trimmed.length === 0) {
    emit(because.span, `Rationale ("because") for "${contextName}" cannot be empty.`);
  } else if (trimmed.length < 3) {
    emit(because.span, `Rationale ("because") for "${contextName}" is too short ("${trimmed}"); state why this rule or property exists.`);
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

export function checkAreaImportAllowed(area: AreaEnv, targetAreaName: string): string | null {
  if (targetAreaName !== area.areaName && area.importsOnly !== null && !area.importsOnly.has(targetAreaName)) {
    return `Area "${area.areaName}" cannot reference "${targetAreaName}" (not listed in "imports only").`;
  }
  return null;
}

export function isSameDepPackage(
  a: { readonly origin: AreaOrigin; readonly canonicalPackageId?: string },
  b: { readonly origin: AreaOrigin; readonly canonicalPackageId?: string },
): boolean {
  return (
    a.origin !== 'area_local' &&
    b.origin !== 'area_local' &&
    a.canonicalPackageId !== undefined &&
    a.canonicalPackageId === b.canonicalPackageId
  );
}

export function isCrossPackageRef(consumer: AreaEnv, provider: AreaEnv): boolean {
  if (consumer.areaName === provider.areaName) return false;
  if (consumer.origin === 'area_local' && provider.origin === 'area_local') return false;
  return !isSameDepPackage(consumer, provider);
}

export function classifyTypeDepSurface(entry: TypeDeclEntry, provider: AreaEnv): DepSymbolSurface {
  let isPub: boolean;
  if (entry.decl.kind === 'enum_sub') {
    const parent = provider.types.get(entry.decl.parentEnum);
    isPub = parent !== undefined && parent.decl.kind !== 'enum_sub' && 'isPub' in parent.decl && parent.decl.isPub === true;
  } else {
    isPub = 'isPub' in entry.decl && entry.decl.isPub === true;
  }
  if (!isPub) return 'dep_sym_private';
  if (
    entry.decl.kind === 'AtomDecl' ||
    entry.decl.kind === 'EntityDecl' ||
    containsEntityType(entry.semType) ||
    unwrapType(entry.semType).kind === 'atom'
  ) {
    return 'dep_sym_stateful_type';
  }
  return 'dep_sym_pub_value_type';
}

export function classifyCallableDepSurface(entry: CallableEntry): DepSymbolSurface {
  if (entry.kind === 'binds_fn') {
    if (entry.isExternFn !== true) return 'dep_sym_stateful_callable';
    if (entry.isPub !== true) return 'dep_sym_private';
    if (containsEntityType(entry.returnType)) return 'dep_sym_stateful_callable';
    if (entry.params.some(p => containsEntityType(p.type))) return 'dep_sym_stateful_callable';
    return 'dep_sym_pub_pure_callable';
  }
  if (entry.kind === 'action' || entry.kind === 'effect' || entry.kind === 'query') return 'dep_sym_stateful_callable';
  if (!('isPub' in entry.decl) || entry.decl.isPub !== true) return 'dep_sym_private';
  if ((entry.kind === 'rule' || entry.kind === 'grid' || entry.kind === 'check') && entry.purity === 'state_reader') {
    return 'dep_sym_stateful_callable';
  }
  if ('returnType' in entry && containsEntityType(entry.returnType)) return 'dep_sym_stateful_callable';
  if ('errorType' in entry && containsEntityType(entry.errorType)) return 'dep_sym_stateful_callable';
  if (entry.params.some(p => containsEntityType(p.type))) return 'dep_sym_stateful_callable';
  return 'dep_sym_pub_pure_callable';
}

export function formatCrossPackageVerdict(
  verdict: CrossPackageImportVerdict,
  consumer: AreaEnv,
  provider: AreaEnv,
  symbolLabel: string,
): { readonly code: DiagnosticCode; readonly message: string } | null {
  switch (verdict) {
    case 'dep_import_ok':
      return null;
    case 'dep_reject_transitive_not_direct':
      return {
        code: 'E201',
        message:
          consumer.origin === 'area_local' && provider.origin === 'area_transitive_dep'
            ? `Area "${consumer.areaName}" cannot reference transitive dependency area "${provider.areaName}" directly; declare its package in [dependencies].`
            : `External dependency area "${consumer.areaName}" cannot reference local area "${provider.areaName}".`,
      };
    case 'dep_reject_reads_clause':
      return {
        code: 'E220',
        message: `Area "${consumer.areaName}" cannot declare "reads ${provider.areaName}" across package boundaries; [dependencies] are strictly read-only.`,
      };
    case 'dep_reject_private_symbol':
      return {
        code: 'E220',
        message: `Cannot reference private symbol "${symbolLabel}" from external dependency area "${provider.areaName}"; only "pub" symbols may cross package boundaries.`,
      };
    case 'dep_reject_stateful_surface':
      return {
        code: 'E220',
        message: `Cannot reference stateful symbol "${symbolLabel}" from external dependency area "${provider.areaName}"; only pure value types and pure callables may cross package boundaries.`,
      };
  }
}

export function checkCrossPackageAreaRef(
  consumer: AreaEnv,
  provider: AreaEnv,
  isReadsClause = false,
): { readonly code: DiagnosticCode; readonly message: string } | null {
  if (!isCrossPackageRef(consumer, provider)) return null;
  const verdict = crossPackageImportPolicy(
    consumer.origin,
    provider.origin,
    isSameDepPackage(consumer, provider),
    isReadsClause,
    'dep_sym_pub_value_type',
  );
  return formatCrossPackageVerdict(verdict, consumer, provider, provider.areaName);
}

export function checkCrossPackageTypeRef(
  consumer: AreaEnv,
  provider: AreaEnv,
  entry: TypeDeclEntry,
  symbolLabel = `${provider.areaName}::${entry.name}`,
): { readonly code: DiagnosticCode; readonly message: string } | null {
  if (!isCrossPackageRef(consumer, provider)) return null;
  const verdict = crossPackageImportPolicy(
    consumer.origin,
    provider.origin,
    isSameDepPackage(consumer, provider),
    false,
    classifyTypeDepSurface(entry, provider),
  );
  return formatCrossPackageVerdict(verdict, consumer, provider, symbolLabel);
}

export function checkCrossPackageCallableRef(
  consumer: AreaEnv,
  provider: AreaEnv,
  entry: CallableEntry,
  symbolLabel = `${provider.areaName}::${entry.name}`,
): { readonly code: DiagnosticCode; readonly message: string } | null {
  if (!isCrossPackageRef(consumer, provider)) return null;
  const verdict = crossPackageImportPolicy(
    consumer.origin,
    provider.origin,
    isSameDepPackage(consumer, provider),
    false,
    classifyCallableDepSurface(entry),
  );
  return formatCrossPackageVerdict(verdict, consumer, provider, symbolLabel);
}

export function checkCrossPackageCtorRef(
  consumer: AreaEnv,
  provider: AreaEnv,
  ctor: ConstructorEntry,
  symbolLabel: string,
): { readonly code: DiagnosticCode; readonly message: string } | null {
  if (!isCrossPackageRef(consumer, provider)) return null;
  const ownerTypeName = ctor.kind === 'enum_member' ? ctor.enumName : ctor.kind === 'lattice_rung' ? ctor.latticeName : ctor.unionName;
  const typeEntry = provider.types.get(ownerTypeName);
  if (typeEntry !== undefined) {
    return checkCrossPackageTypeRef(consumer, provider, typeEntry, symbolLabel);
  }
  return checkCrossPackageAreaRef(consumer, provider, false);
}

export function fileForSpan(area: AreaEnv, span?: Span): string {
  if (span !== undefined) {
    const f = getSpanFile(span);
    if (f !== undefined && area.fileSet.has(f)) return f;
  }
  return area.file;
}

export function lookupType(area: AreaEnv, name: string): TypeDeclEntry | undefined {
  return area.types.get(name) ?? area.importedTypes.get(name);
}

export function collectOutcomeCallTargets(outcome: Outcome, collectExprCalls: (expr: Expr) => void): void {
  if (outcome.kind === 'expr') {
    collectExprCalls(outcome.expr);
  }
}
