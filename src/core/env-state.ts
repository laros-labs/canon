import type {
  ActionDecl, AreaHeader, Decl, Expr, GridDecl,
  Outcome, QualifiedName, RuleDecl, SpecFile, StringNode,
} from './ast.ts';
import { makeDiagnostic, type Diagnostic, type DiagnosticCode, type Span } from './diagnostics.ts';
import type { SemType } from './types.ts';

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
      readonly kind: 'action';
      readonly area: string;
      readonly name: string;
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

export function ctorType(c: ConstructorEntry): SemType {
  return c.kind === 'union_variant' ? c.unionType : c.type;
}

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

export function lookupType(
  area: AreaEnv,
  name: string,
): TypeDeclEntry | undefined {
  return area.types.get(name) ?? area.importedTypes.get(name);
}

export function lookupCallable(
  area: AreaEnv,
  program: ProgramEnv,
  qname: QualifiedName,
): { entry?: CallableEntry; error?: string; code?: DiagnosticCode } {
  const segs = qname.segments;
  if (segs.length === 1) {
    const name = segs[0]!.name;
    const entry = area.callables.get(name) ?? area.importedCallables.get(name);
    return entry !== undefined ? { entry } : { error: `Unknown callable "${name}".` };
  }
  if (segs.length === 2) {
    const areaQualifier = segs[0]!.name;
    const name = segs[1]!.name;
    const targetArea = program.areas.get(areaQualifier);
    if (targetArea === undefined) {
      return { error: `Unknown area "${areaQualifier}".`, code: 'E201' };
    }
    const importErr = checkAreaImportAllowed(area, areaQualifier);
    if (importErr !== null) {
      return { error: importErr, code: 'E504' };
    }
    const entry = targetArea.callables.get(name);
    return entry !== undefined
      ? { entry }
      : { error: `Unknown callable "${name}" in area "${areaQualifier}".`, code: 'E201' };
  }
  return { error: `Invalid callable reference "${segs.map((s) => s.name).join('::')}".` };
}

export function resolveConstructor(
  area: AreaEnv,
  program: ProgramEnv,
  qname: QualifiedName,
  expectedType?: SemType,
): { entry?: ConstructorEntry; ambiguous?: boolean; error?: string; code?: DiagnosticCode } {
  const segs = qname.segments;
  if (segs.length === 1) {
    const name = segs[0]!.name;
    const all = [
      ...(area.constructors.get(name) ?? []),
      ...(area.importedConstructors.get(name) ?? []),
    ];
    if (all.length === 0) {
      return { error: `Unknown identifier or constructor "${name}".` };
    }
    if (all.length === 1) {
      return { entry: all[0]! };
    }
    if (expectedType !== undefined && expectedType.kind !== 'error' && expectedType.kind !== 'never') {
      const narrowed = all.filter((c) => matchesExpectedConstructor(c, expectedType));
      if (narrowed.length === 1) return { entry: narrowed[0]! };
    }
    return {
      ambiguous: true,
      code: 'E204',
      error: `Ambiguous variant/constructor "${name}"; qualify it as TypeName::${name}.`,
    };
  }

  if (segs.length === 2) {
    const left = segs[0]!.name;
    const right = segs[1]!.name;
    const key = `${left}::${right}`;
    const qEntry =
      area.qualifiedConstructors.get(key) ?? area.importedQualifiedConstructors.get(key);
    if (qEntry !== undefined) return { entry: qEntry };
    const targetArea = program.areas.get(left);
    if (targetArea !== undefined) {
      const importErr = checkAreaImportAllowed(area, left);
      if (importErr !== null) return { code: 'E504', error: importErr };
      const list = targetArea.constructors.get(right) ?? [];
      if (list.length === 1) return { entry: list[0]! };
      if (list.length > 1) {
        if (expectedType !== undefined) {
          const narrowed = list.filter((c) => matchesExpectedConstructor(c, expectedType));
          if (narrowed.length === 1) return { entry: narrowed[0]! };
        }
        return {
          ambiguous: true,
          code: 'E204',
          error: `Ambiguous constructor "${left}::${right}"; qualify it as ${left}::TypeName::${right}.`,
        };
      }
      return { code: 'E201', error: `Unknown constructor "${right}" in area "${left}".` };
    }
    return { code: 'E201', error: `Unknown qualified constructor "${left}::${right}".` };
  }

  if (segs.length === 3) {
    const [areaName, typeName, member] = [segs[0]!.name, segs[1]!.name, segs[2]!.name];
    const targetArea = program.areas.get(areaName);
    if (targetArea === undefined) {
      return { code: 'E201', error: `Unknown area "${areaName}".` };
    }
    const importErr = checkAreaImportAllowed(area, areaName);
    if (importErr !== null) return { code: 'E504', error: importErr };
    const qEntry = targetArea.qualifiedConstructors.get(`${typeName}::${member}`);
    if (qEntry === undefined) {
      return { code: 'E201', error: `Unknown constructor "${areaName}::${typeName}::${member}".` };
    }
    return { entry: qEntry };
  }

  return { code: 'E201', error: `Invalid qualified name "${segs.map((s) => s.name).join('::')}".` };
}

function matchesExpectedConstructor(c: ConstructorEntry, expected: SemType): boolean {
  if (expected.kind === 'refined_alias') {
    return matchesExpectedConstructor(c, expected.base);
  }
  if (expected.kind === 'option' || expected.kind === 'set' || expected.kind === 'list') {
    return matchesExpectedConstructor(c, expected.elem);
  }
  switch (c.kind) {
    case 'enum_member':
      if (expected.kind === 'enum') {
        return expected.area === c.area && expected.name === c.enumName;
      }
      if (expected.kind === 'subset') {
        return (
          expected.parentEnum.area === c.area &&
          expected.parentEnum.name === c.enumName &&
          expected.members.includes(c.name)
        );
      }
      return false;
    case 'lattice_rung':
      return expected.kind === 'lattice' && expected.area === c.area && expected.name === c.latticeName;
    case 'union_variant':
      return expected.kind === 'union' && expected.area === c.area && (expected.genericBaseName ?? expected.name) === c.unionName;
  }
}

export function collectOutcomeCallTargets(
  outcome: Outcome,
  collectExprCalls: (expr: Expr) => void,
): void {
  if (outcome.kind === 'expr') {
    collectExprCalls(outcome.expr);
  }
}
