import type {
  ActionDecl,
  AreaHeader,
  Decl,
  Expr,
  FieldInit,
  GridDecl,
  Outcome,
  QualifiedName,
  RuleDecl,
  SpecFile,
  StringNode,
  TypeExpr,
  TypeRef,
} from './ast.ts';
import { makeDiagnostic, type Diagnostic, type DiagnosticCode, type Span } from './diagnostics.ts';
import {
  BUILTIN_TYPE_NAMES,
  formatSemType,
  type SemType,
  type StringAlphabet,
} from './types.ts';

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
};

export type ProgramEnv = {
  readonly areas: Map<string, AreaEnv>;
  readonly areaOrder: readonly AreaEnv[];
};

const VALID_ALPHABETS: ReadonlySet<string> = new Set([
  'ascii_printable',
  'utf8',
  'digits',
  'hex',
]);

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
  if (trimmed.length === 0) {
    addDiag(
      diags,
      'E217',
      file,
      because.span,
      `Rationale ("because") for "${contextName}" cannot be empty.`,
      { area: areaName },
    );
  } else if (trimmed.length < 3) {
    addDiag(
      diags,
      'E217',
      file,
      because.span,
      `Rationale ("because") for "${contextName}" is too short ("${trimmed}"); state why this rule or property exists.`,
      { area: areaName },
    );
  }

  if (decisions !== undefined) {
    const seen = new Set<string>();
    for (const d of decisions) {
      const id = d.value.trim();
      if (id.length === 0) {
        addDiag(
          diags,
          'E217',
          file,
          d.span,
          `Decision reference inside "because [...]" for "${contextName}" cannot be empty.`,
          { area: areaName },
        );
      } else if (seen.has(id)) {
        addDiag(
          diags,
          'E217',
          file,
          d.span,
          `Duplicate decision reference "${id}" on "${contextName}".`,
          { area: areaName },
        );
      } else {
        seen.add(id);
      }
    }
  }
}

export function extractConstInt(expr: Expr): number | null {
  if (expr.kind === 'int') {
    const n = Number(expr.value);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (expr.kind === 'unary' && expr.op === '-' && expr.operand.kind === 'int') {
    const n = -Number(expr.operand.value);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (expr.kind === 'paren') {
    return extractConstInt(expr.inner);
  }
  return null;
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
    const localList = area.constructors.get(name) ?? [];
    const importedList = area.importedConstructors.get(name) ?? [];
    const all = [...localList, ...importedList];
    if (all.length === 0) {
      return { error: `Unknown identifier or constructor "${name}".` };
    }
    if (all.length === 1) {
      return { entry: all[0]! };
    }
    if (expectedType !== undefined && expectedType.kind !== 'error' && expectedType.kind !== 'never') {
      const narrowed = all.filter((c) => matchesExpectedConstructor(c, expectedType));
      if (narrowed.length === 1) {
        return { entry: narrowed[0]! };
      }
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
    if (qEntry !== undefined) {
      return { entry: qEntry };
    }
    const targetArea = program.areas.get(left);
    if (targetArea !== undefined) {
      const importErr = checkAreaImportAllowed(area, left);
      if (importErr !== null) {
        return { code: 'E504', error: importErr };
      }
      const list = targetArea.constructors.get(right) ?? [];
      if (list.length === 1) {
        return { entry: list[0]! };
      }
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
    const areaName = segs[0]!.name;
    const typeName = segs[1]!.name;
    const member = segs[2]!.name;
    const targetArea = program.areas.get(areaName);
    if (targetArea === undefined) {
      return { code: 'E201', error: `Unknown area "${areaName}".` };
    }
    const importErr = checkAreaImportAllowed(area, areaName);
    if (importErr !== null) {
      return { code: 'E504', error: importErr };
    }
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
  if (
    expected.kind === 'option' ||
    expected.kind === 'set' ||
    expected.kind === 'list'
  ) {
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
      return (
        expected.kind === 'lattice' &&
        expected.area === c.area &&
        expected.name === c.latticeName
      );
    case 'union_variant':
      return (
        expected.kind === 'union' &&
        expected.area === c.area &&
        expected.name === c.unionName
      );
  }
}

export function resolveTypeExpr(
  area: AreaEnv,
  program: ProgramEnv,
  te: TypeExpr,
  diags: Diagnostic[],
  seenAliasSet?: Set<string>,
): SemType {
  const wrapOptional = (t: SemType, optional: boolean): SemType =>
    optional && t.kind !== 'error' ? { kind: 'option', elem: t } : t;

  if (te.kind === 'inline_record') {
    const fields = new Map<string, SemType>();
    for (const f of te.fields) {
      if (fields.has(f.name.name)) {
        addDiag(
          diags,
          'E202',
          area.file,
          f.name.span,
          `Duplicate field "${f.name.name}" in inline record type.`,
          { area: area.areaName },
        );
        continue;
      }
      fields.set(f.name.name, resolveTypeExpr(area, program, f.type, diags, seenAliasSet));
    }
    return wrapOptional({ kind: 'record', fields }, te.optional);
  }

  if (te.kind === 'inline_subset') {
    const parentType = resolveNamedTypeRef(area, program, te.enumRef, diags);
    if (parentType.kind === 'error') {
      return { kind: 'error' };
    }
    if (parentType.kind !== 'enum') {
      addDiag(
        diags,
        'E205',
        area.file,
        te.enumRef.span,
        `Inline subset requires an enum type, got ${formatSemType(parentType)}.`,
        { area: area.areaName },
      );
      return { kind: 'error' };
    }
    const parentSet = new Set(parentType.members);
    const seen = new Set<string>();
    for (const m of te.members) {
      if (!parentSet.has(m.name)) {
        addDiag(
          diags,
          'E222',
          area.file,
          m.span,
          `Unknown enum member "${m.name}" for enum "${parentType.name}".`,
          { area: area.areaName },
        );
        continue;
      }
      if (seen.has(m.name)) {
        addDiag(
          diags,
          'E222',
          area.file,
          m.span,
          `Duplicate member "${m.name}" in inline subset.`,
          { area: area.areaName },
        );
        continue;
      }
      seen.add(m.name);
    }
    const ordered = parentType.members.filter((m) => seen.has(m));
    return {
      kind: 'subset',
      area: parentType.area,
      name: `(${ordered.join(', ')})`,
      parentEnum: { area: parentType.area, name: parentType.name },
      members: ordered,
      parentMembers: parentType.members,
      isInline: true,
    };
  }

  const name = te.ref.name.name;
  if (name === '__error__') {
    return { kind: 'error' };
  }

  if (te.ref.area === undefined && BUILTIN_TYPE_NAMES.has(name)) {
    const resolved = resolveBuiltinType(
      area,
      program,
      name,
      te.typeArgs,
      te.bounds,
      te.span,
      diags,
      seenAliasSet,
    );
    return wrapOptional(resolved, te.optional);
  }

  if (te.typeArgs.length > 0) {
    addDiag(
      diags,
      'E205',
      area.file,
      te.span,
      `Type "${name}" does not take type arguments.`,
      { area: area.areaName },
    );
  }
  if (te.bounds !== undefined && te.bounds.length > 0) {
    addDiag(
      diags,
      'E205',
      area.file,
      te.span,
      `Type "${name}" does not support refinement bounds.`,
      { area: area.areaName },
    );
  }

  const base = resolveNamedTypeRef(area, program, te.ref, diags, seenAliasSet);
  return wrapOptional(base, te.optional);
}

function parseLenRange(
  area: AreaEnv,
  b: FieldInit,
  ownerLabel: string,
  diags: Diagnostic[],
): { min: number; max: number } | null {
  if (b.value.kind === 'binary' && b.value.op === '..') {
    const lo = extractConstInt(b.value.left);
    const hi = extractConstInt(b.value.right);
    if (lo === null || hi === null || lo < 0 || lo > hi) {
      addDiag(
        diags,
        'E205',
        area.file,
        b.value.span,
        `${ownerLabel} "len" range must be non-negative integer bounds low..high with low <= high.`,
        { area: area.areaName },
      );
      return null;
    }
    return { min: lo, max: hi };
  }
  const n = extractConstInt(b.value);
  if (n === null || n < 0) {
    addDiag(
      diags,
      'E205',
      area.file,
      b.value.span,
      `${ownerLabel} "len" bound must be a non-negative integer or range lo..hi.`,
      { area: area.areaName },
    );
    return null;
  }
  return { min: n, max: n };
}

function resolveBuiltinType(
  area: AreaEnv,
  program: ProgramEnv,
  name: string,
  typeArgs: readonly TypeExpr[],
  bounds: readonly FieldInit[] | undefined,
  span: Span,
  diags: Diagnostic[],
  seenAliasSet?: Set<string>,
): SemType {
  const checkNoBounds = () => {
    if (bounds !== undefined && bounds.length > 0) {
      addDiag(
        diags,
        'E205',
        area.file,
        span,
        `Type "${name}" does not support bounds.`,
        { area: area.areaName },
      );
    }
  };
  const checkArgCount = (expected: number): boolean => {
    if (typeArgs.length !== expected) {
      addDiag(
        diags,
        'E205',
        area.file,
        span,
        `Built-in type "${name}" expects ${expected} type argument(s), got ${typeArgs.length}.`,
        { area: area.areaName },
      );
      return false;
    }
    return true;
  };

  switch (name) {
    case 'Unit':
      checkArgCount(0);
      checkNoBounds();
      return { kind: 'unit' };
    case 'Bool':
      checkArgCount(0);
      checkNoBounds();
      return { kind: 'bool' };
    case 'AnyResult':
      checkArgCount(0);
      checkNoBounds();
      return { kind: 'any_result' };
    case 'Option': {
      checkNoBounds();
      if (!checkArgCount(1)) return { kind: 'error' };
      const elem = resolveTypeExpr(area, program, typeArgs[0]!, diags, seenAliasSet);
      return { kind: 'option', elem };
    }
    case 'Result': {
      checkNoBounds();
      if (!checkArgCount(2)) return { kind: 'error' };
      const ok = resolveTypeExpr(area, program, typeArgs[0]!, diags, seenAliasSet);
      const err = resolveTypeExpr(area, program, typeArgs[1]!, diags, seenAliasSet);
      return { kind: 'result', ok, err };
    }
    case 'Set': {
      checkNoBounds();
      if (!checkArgCount(1)) return { kind: 'error' };
      const elem = resolveTypeExpr(area, program, typeArgs[0]!, diags, seenAliasSet);
      return { kind: 'set', elem };
    }
    case 'List': {
      if (!checkArgCount(1)) return { kind: 'error' };
      const elem = resolveTypeExpr(area, program, typeArgs[0]!, diags, seenAliasSet);
      if (bounds === undefined || bounds.length === 0) {
        return { kind: 'list', elem };
      }
      let lenBounds: { readonly min: number; readonly max: number } | undefined;
      const seenKeys = new Set<string>();
      for (const b of bounds) {
        const key = b.name.name;
        if (seenKeys.has(key)) {
          addDiag(diags, 'E205', area.file, b.span, `Duplicate List bound "${key}".`, {
            area: area.areaName,
          });
          continue;
        }
        seenKeys.add(key);
        if (key === 'len') {
          const parsed = parseLenRange(area, b, 'List', diags);
          if (parsed !== null) lenBounds = parsed;
        } else {
          addDiag(
            diags,
            'E205',
            area.file,
            b.span,
            `Unknown List bound "${key}"; expected "len".`,
            { area: area.areaName },
          );
        }
      }
      return lenBounds !== undefined ? { kind: 'list', elem, lenBounds } : { kind: 'list', elem };
    }
    case 'Map': {
      checkNoBounds();
      if (!checkArgCount(2)) return { kind: 'error' };
      const key = resolveTypeExpr(area, program, typeArgs[0]!, diags, seenAliasSet);
      const value = resolveTypeExpr(area, program, typeArgs[1]!, diags, seenAliasSet);
      return { kind: 'map', key, value };
    }
    case 'Int': {
      checkArgCount(0);
      if (bounds === undefined || bounds.length === 0) {
        return { kind: 'int' };
      }
      let min: number | undefined;
      let max: number | undefined;
      const seenKeys = new Set<string>();
      for (const b of bounds) {
        const key = b.name.name;
        if (seenKeys.has(key)) {
          addDiag(diags, 'E205', area.file, b.span, `Duplicate Int bound "${key}".`, {
            area: area.areaName,
          });
          continue;
        }
        seenKeys.add(key);
        if (key === 'min') {
          const val = extractConstInt(b.value);
          if (val === null) {
            addDiag(
              diags,
              'E205',
              area.file,
              b.value.span,
              'Int "min" bound must be an integer literal.',
              { area: area.areaName },
            );
          } else {
            min = val;
          }
        } else if (key === 'max') {
          const val = extractConstInt(b.value);
          if (val === null) {
            addDiag(
              diags,
              'E205',
              area.file,
              b.value.span,
              'Int "max" bound must be an integer literal.',
              { area: area.areaName },
            );
          } else {
            max = val;
          }
        } else if (key === 'range' && b.value.kind === 'binary' && b.value.op === '..') {
          const lo = extractConstInt(b.value.left);
          const hi = extractConstInt(b.value.right);
          if (lo === null || hi === null) {
            addDiag(
              diags,
              'E205',
              area.file,
              b.value.span,
              'Int "range" bounds must be integer literals.',
              { area: area.areaName },
            );
          } else {
            min = lo;
            max = hi;
          }
        } else {
          addDiag(
            diags,
            'E205',
            area.file,
            b.span,
            `Unknown Int bound "${key}"; expected "min", "max", or "range".`,
            { area: area.areaName },
          );
        }
      }
      const effMin = min ?? Number.MIN_SAFE_INTEGER;
      const effMax = max ?? Number.MAX_SAFE_INTEGER;
      if (effMin > effMax) {
        addDiag(
          diags,
          'E205',
          area.file,
          span,
          `Invalid Int bounds: min (${effMin}) cannot exceed max (${effMax}).`,
          { area: area.areaName },
        );
      }
      return { kind: 'refined', base: 'int', min: effMin, max: effMax };
    }
    case 'String': {
      checkArgCount(0);
      if (bounds === undefined || bounds.length === 0) {
        return { kind: 'string' };
      }
      let minLen = 0;
      let maxLen = Number.MAX_SAFE_INTEGER;
      let alphabet: StringAlphabet | undefined;
      const seenKeys = new Set<string>();
      for (const b of bounds) {
        const key = b.name.name;
        if (seenKeys.has(key)) {
          addDiag(diags, 'E205', area.file, b.span, `Duplicate String bound "${key}".`, {
            area: area.areaName,
          });
          continue;
        }
        seenKeys.add(key);
        if (key === 'len') {
          const parsed = parseLenRange(area, b, 'String', diags);
          if (parsed !== null) {
            minLen = parsed.min;
            maxLen = parsed.max;
          }
        } else if (key === 'alphabet') {
          if (
            b.value.kind === 'ref' &&
            b.value.name.segments.length === 1 &&
            VALID_ALPHABETS.has(b.value.name.segments[0]!.name)
          ) {
            alphabet = b.value.name.segments[0]!.name as StringAlphabet;
          } else {
            addDiag(
              diags,
              'E205',
              area.file,
              b.value.span,
              'Invalid String alphabet; expected one of ascii_printable, utf8, digits, or hex.',
              { area: area.areaName },
            );
          }
        } else {
          addDiag(
            diags,
            'E205',
            area.file,
            b.span,
            `Unknown String bound "${key}"; expected "len" or "alphabet".`,
            { area: area.areaName },
          );
        }
      }
      return {
        kind: 'refined',
        base: 'string',
        min: minLen,
        max: maxLen,
        ...(alphabet !== undefined ? { alphabet } : {}),
      };
    }
    default:
      return { kind: 'error' };
  }
}

export function resolveNamedTypeRef(
  area: AreaEnv,
  program: ProgramEnv,
  ref: TypeRef,
  diags: Diagnostic[],
  seenAliasSet?: Set<string>,
): SemType {
  let entry: TypeDeclEntry | undefined;
  if (ref.area !== undefined) {
    const targetArea = program.areas.get(ref.area.name);
    if (targetArea === undefined) {
      addDiag(
        diags,
        'E201',
        area.file,
        ref.area.span,
        `Unknown area "${ref.area.name}" in type reference "${ref.area.name}::${ref.name.name}".`,
        { area: area.areaName },
      );
      return { kind: 'error' };
    }
    const importErr = checkAreaImportAllowed(area, ref.area.name);
    if (importErr !== null) {
      addDiag(diags, 'E504', area.file, ref.span, importErr, { area: area.areaName });
    }
    entry = targetArea.types.get(ref.name.name);
    if (entry === undefined) {
      addDiag(
        diags,
        'E201',
        area.file,
        ref.span,
        `Unknown type "${ref.name.name}" in area "${ref.area.name}".`,
        { area: area.areaName },
      );
      return { kind: 'error' };
    }
  } else {
    entry = lookupType(area, ref.name.name);
    if (entry === undefined) {
      addDiag(
        diags,
        'E201',
        area.file,
        ref.span,
        `Unknown type "${ref.name.name}".`,
        { area: area.areaName },
      );
      return { kind: 'error' };
    }
  }

  if (entry.isAlias && entry.decl.kind === 'TypeDecl' && entry.decl.def.kind === 'alias') {
    const key = `${entry.area}::${entry.name}`;
    const visited = seenAliasSet ?? new Set<string>();
    if (visited.has(key)) {
      return { kind: 'error' };
    }
    if (entry.semType.kind === 'error') {
      visited.add(key);
      const ownerArea = program.areas.get(entry.area) ?? area;
      const base = resolveTypeExpr(ownerArea, program, entry.decl.def.base, diags, visited);
      visited.delete(key);
      entry.semType =
        entry.aliasWhere !== undefined && base.kind !== 'error'
          ? {
              kind: 'refined_alias',
              area: entry.area,
              name: entry.name,
              base,
              where: entry.aliasWhere,
            }
          : base;
    }
  }

  return entry.semType;
}

export function collectOutcomeCallTargets(
  outcome: Outcome,
  collectExprCalls: (expr: Expr) => void,
): void {
  if (outcome.kind === 'expr') {
    collectExprCalls(outcome.expr);
  }
}
