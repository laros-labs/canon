import type {
  ActionDecl,
  AssumeDecl,
  Decl,
  EffectStmt,
  ExampleDecl,
  Expr,
  FieldInit,
  GridDecl,
  IdentNode,
  InvariantDecl,
  LawDecl,
  Pattern,
  QualifiedName,
  RuleDecl,
  SpecFile,
  StateDecl,
  SweepDecl,
  TypeDecl,
} from './ast.ts';
import {
  checkDecisions,
  type CollectedMatch,
} from './decision.ts';
import type { Diagnostic, Span } from './diagnostics.ts';
import {
  addDiag,
  extractConstInt,
  lookupCallable,
  resolveConstructor,
  resolveTypeExpr,
  type AreaEnv,
  type CheckedFileInput,
  type CheckOptions,
  type ProgramEnv,
} from './env.ts';
import {
  bindLocal,
  checkExpr,
  checkOutcome,
  checkPattern,
  checkRecordFields,
  cloneContext,
  diag,
  makeBaseContext,
  narrowCondition,
  qnameText,
  resolveNamedTypeRefForExpr,
  synthExpr,
  type CheckContext,
} from './expr.ts';
import { resolveProgram } from './resolver.ts';
import { checkDeadActions, verifyAreaExamples } from './runtime.ts';
import {
  containsNeverType,
  formatSemType,
  isFiniteType,
  isSubtype,
  lub,
  STD_TEXT_AXES,
  unwrapType,
  type SemType,
} from './types.ts';

export type CheckResult = {
  readonly program: ProgramEnv;
  readonly diagnostics: readonly Diagnostic[];
};

type OnMatchExpr = NonNullable<CheckContext['onMatchExpr']>;

export function checkProgram(
  files: readonly (SpecFile | CheckedFileInput)[],
  options?: CheckOptions,
): CheckResult {
  const { program, diagnostics: resolveDiags } = resolveProgram(files, options);
  const diags = [...resolveDiags];
  const collectedMatches: CollectedMatch[] = [];
  const seenMatchOffsets = new Set<string>();

  for (const area of program.areaOrder) {
    const onMatchExpr: OnMatchExpr = (expr, scrutineeType) => {
      const key = `${area.file}:${expr.span.start.offset}:${expr.span.end.offset}`;
      if (seenMatchOffsets.has(key)) return;
      seenMatchOffsets.add(key);
      collectedMatches.push({ expr, scrutineeType, area });
    };
    for (const decl of area.spec.decls) {
      checkDecl(decl, area, program, diags, onMatchExpr);
    }
  }

  const decisionDiags = checkDecisions(program, diags, collectedMatches);
  diags.push(...decisionDiags);

  const areaHasBlockingErrors = (area: AreaEnv): boolean =>
    diags.some(
      (d) =>
        d.severity === 'error' &&
        (d.area === area.areaName || d.file === area.file) &&
        !(options?.draft === true && d.code === 'E305'),
    );

  for (const area of program.areaOrder) {
    if (areaHasBlockingErrors(area)) continue;
    verifyAreaExamples(area, program, diags);
    checkDeadActions(area, program, diags);
  }

  const finalDiags =
    options?.draft === true ? diags.filter((d) => d.code !== 'E305') : diags;

  return { program, diagnostics: finalDiags };
}

export function checkFile(
  file: SpecFile | CheckedFileInput,
  options?: CheckOptions,
): CheckResult {
  return checkProgram([file], options);
}

function checkDecl(
  decl: Decl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  switch (decl.kind) {
    case 'TypeDecl':
      checkTypeAliasWhere(decl, area, program, diags, onMatchExpr);
      break;
    case 'StateDecl':
      checkStateDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'RuleDecl':
      checkRuleDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'GridDecl':
      checkGridDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'ActionDecl':
      checkActionDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'AssumeDecl':
      checkAssumeDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'InvariantDecl':
      checkInvariantDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'LawDecl':
      checkLawDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'SweepDecl':
      checkSweepDecl(decl, area, program, diags, onMatchExpr);
      break;
    case 'ExampleDecl':
      checkExampleDecl(decl, area, program, diags, onMatchExpr);
      break;
    default:
      break;
  }
}

function isDirectLinearIntBoundsPredicate(expr: Expr): boolean {
  const unwrap = (e: Expr): Expr => (e.kind === 'paren' ? unwrap(e.inner) : e);
  const e = unwrap(expr);
  if (e.kind === 'binary' && e.op === 'and') {
    return (
      isDirectLinearIntBoundsPredicate(e.left) &&
      isDirectLinearIntBoundsPredicate(e.right)
    );
  }
  if (
    e.kind === 'binary' &&
    (e.op === '<' || e.op === '<=' || e.op === '>' || e.op === '>=' || e.op === '==')
  ) {
    const l = unwrap(e.left);
    const r = unwrap(e.right);
    if (l.kind === 'self' && extractConstInt(r) !== null) return true;
    if (r.kind === 'self' && extractConstInt(l) !== null) return true;
  }
  return false;
}

function checkTypeAliasWhere(
  decl: TypeDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  if (decl.def.kind !== 'alias' || decl.def.where === undefined) return;
  const entry = area.types.get(decl.name.name);
  if (entry === undefined) return;
  const selfType = unwrapType(entry.semType);
  const ctx = makeBaseContext(area, program, diags, 'refinement', { selfType, onMatchExpr });

  checkExpr(decl.def.where, { kind: 'bool' }, ctx);

  const baseIsInt =
    selfType.kind === 'int' ||
    (selfType.kind === 'refined' && selfType.base === 'int');
  if (!baseIsInt || !isDirectLinearIntBoundsPredicate(decl.def.where)) {
    diag(
      ctx,
      'W309',
      decl.def.where.span,
      `Refinement predicate on "${decl.name.name}" falls back to filter sampling and may starve fast-check.`,
      'warning',
    );
  }
}

function checkStateDecl(
  decl: StateDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const ctx = makeBaseContext(area, program, diags, 'state_init', { onMatchExpr });
  for (const f of decl.fields) {
    const sf = area.stateFields.get(f.name.name);
    const expected = sf?.type ?? { kind: 'error' as const };
    checkExpr(f.init, expected, ctx);
  }
}

function checkRuleDecl(
  decl: RuleDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'rule') return;
  const ctx = makeBaseContext(
    area,
    program,
    diags,
    entry.purity === 'state_reader' ? 'state_rule' : 'pure_rule',
    { onMatchExpr },
  );
  for (const p of entry.params) {
    ctx.locals.set(p.name, p.type);
  }

  if (decl.body.kind === 'expr') {
    checkExpr(decl.body.expr, entry.returnType, ctx);
    return;
  }

  let curCtx = ctx;
  for (const sk of decl.body.skips) {
    checkExpr(sk.condition, { kind: 'bool' }, curCtx);
    curCtx = narrowCondition(sk.condition, curCtx).elseCtx;
  }
  for (const wh of decl.body.whens) {
    checkExpr(wh.condition, { kind: 'bool' }, curCtx);
    const { thenCtx, elseCtx } = narrowCondition(wh.condition, curCtx);
    checkOutcome(wh.outcome, entry.returnType, thenCtx);
    curCtx = elseCtx;
  }
  if (decl.body.otherwise !== undefined) {
    checkOutcome(decl.body.otherwise, entry.returnType, curCtx);
  }
}

function narrowGridPatternType(
  pat: Pattern,
  baseType: SemType,
  ctx: CheckContext,
): SemType | null {
  if (pat.kind === 'paren') {
    return narrowGridPatternType(pat.inner, baseType, ctx);
  }
  if (pat.kind === 'in_subset' || (pat.kind === 'binder' && pat.subset !== undefined)) {
    const ref = pat.kind === 'in_subset' ? pat.subset : pat.subset!;
    const resolved = resolveTypeExpr(
      ctx.area,
      ctx.program,
      { kind: 'named', ref, typeArgs: [], optional: false, span: ref.span },
      [],
    );
    return resolved.kind === 'subset' ? resolved : null;
  }
  if (pat.kind === 'variant') {
    const ub = unwrapType(baseType);
    const ctor = resolveConstructor(ctx.area, ctx.program, pat.name, ub);
    if (ctor.entry?.kind === 'enum_member') {
      const parentMembers =
        ub.kind === 'enum'
          ? ub.members
          : ub.kind === 'subset'
            ? ub.parentMembers
            : undefined;
      return {
        kind: 'subset',
        area: ctor.entry.area,
        name: `(${ctor.entry.name})`,
        parentEnum: { area: ctor.entry.area, name: ctor.entry.enumName },
        members: [ctor.entry.name],
        ...(parentMembers !== undefined ? { parentMembers } : {}),
        isInline: true,
      };
    }
    return null;
  }
  if (pat.kind === 'any_of' && pat.items.length > 0) {
    let acc: SemType | null = null;
    for (const item of pat.items) {
      const itemT = narrowGridPatternType(item, baseType, ctx);
      if (itemT === null) return null;
      acc = acc === null ? itemT : lub(acc, itemT);
      if (acc === null) return null;
    }
    return acc;
  }
  return null;
}

function intersectSubsetWithBase(
  base: SemType,
  narrowed: SemType,
): SemType {
  const ub = unwrapType(base);
  const un = unwrapType(narrowed);
  if (
    ub.kind === 'subset' &&
    un.kind === 'subset' &&
    ub.parentEnum.area === un.parentEnum.area &&
    ub.parentEnum.name === un.parentEnum.name
  ) {
    const allowed = new Set(ub.members);
    const inter = un.members.filter((m) => allowed.has(m));
    if (inter.length === un.members.length) return un;
    return {
      kind: 'subset',
      area: un.area,
      name: `(${inter.join(', ')})`,
      parentEnum: un.parentEnum,
      members: inter,
      ...(un.parentMembers !== undefined
        ? { parentMembers: un.parentMembers }
        : ub.parentMembers !== undefined
          ? { parentMembers: ub.parentMembers }
          : {}),
      isInline: true,
    };
  }
  return narrowed;
}

function checkGridDecl(
  decl: GridDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'grid') return;
  const ctx = makeBaseContext(area, program, diags, 'grid', { onMatchExpr });
  for (const p of entry.params) {
    if (p.type.kind !== 'error' && !isFiniteType(p.type)) {
      diag(
        ctx,
        'E301',
        p.span,
        `Grid parameter "${p.name}" has non-finite or oversized type ${formatSemType(p.type)}.`,
      );
    }
    ctx.locals.set(p.name, p.type);
  }

  let curCtx = ctx;
  for (const sk of decl.skips) {
    checkExpr(sk.condition, { kind: 'bool' }, curCtx);
    curCtx = narrowCondition(sk.condition, curCtx).elseCtx;
  }
  for (const row of decl.rows) {
    const rowCtx = cloneContext(curCtx);
    for (let i = 0; i < row.patterns.length; i++) {
      const p = entry.params[i];
      const pType = p?.type ?? { kind: 'error' as const };
      const pat = row.patterns[i]!;
      checkPattern(pat, pType, curCtx);
      if (p !== undefined) {
        const curParamT = curCtx.narrowedPaths.get(`v:${p.name}`) ?? pType;
        const patNarrowed = narrowGridPatternType(pat, curParamT, curCtx);
        if (patNarrowed !== null) {
          const finalType = intersectSubsetWithBase(curParamT, patNarrowed);
          rowCtx.locals.set(p.name, finalType);
          rowCtx.narrowedPaths.set(`v:${p.name}`, finalType);
        }
      }
    }
    checkOutcome(row.outcome, entry.returnType, rowCtx);
  }
}

function checkCreateExprType(
  entityName: IdentNode,
  fields: readonly FieldInit[],
  span: Span,
  ctx: CheckContext,
): SemType {
  const tEntry =
    ctx.area.types.get(entityName.name) ?? ctx.area.importedTypes.get(entityName.name);
  if (tEntry === undefined) {
    diag(ctx, 'E201', entityName.span, `Unknown entity "${entityName.name}" in "create".`);
    for (const f of fields) synthExpr(f.value, ctx);
    return { kind: 'error' };
  }
  const semEntity = unwrapType(tEntry.semType);
  if (semEntity.kind !== 'entity') {
    diag(
      ctx,
      'E205',
      entityName.span,
      `"create" requires an entity type, got ${formatSemType(tEntry.semType)}.`,
    );
    for (const f of fields) synthExpr(f.value, ctx);
    return { kind: 'error' };
  }
  if (tEntry.area !== ctx.area.areaName) {
    diag(
      ctx,
      'E216',
      span,
      `Cross-area mutation: cannot create entity "${tEntry.name}" owned by area "${tEntry.area}".`,
    );
  }
  const seen = new Set<string>();
  for (const f of fields) {
    if (seen.has(f.name.name)) {
      diag(ctx, 'E221', f.name.span, `Duplicate field "${f.name.name}" in create ${tEntry.name}.`);
      continue;
    }
    seen.add(f.name.name);
    const fInfo = semEntity.fields.get(f.name.name);
    if (fInfo === undefined) {
      diag(
        ctx,
        'E221',
        f.name.span,
        `Unknown field "${f.name.name}" on entity "${tEntry.name}".`,
      );
      synthExpr(f.value, ctx);
    } else {
      checkExpr(f.value, fInfo.type, ctx);
    }
  }
  for (const reqField of semEntity.fields.keys()) {
    if (!seen.has(reqField)) {
      diag(
        ctx,
        'E221',
        span,
        `Missing field "${reqField}" in create ${tEntry.name}.`,
      );
    }
  }
  return tEntry.semType;
}

function checkActionDecl(
  decl: ActionDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'action') return;
  let preCtx = makeBaseContext(area, program, diags, 'action_pre', { onMatchExpr });
  for (const p of entry.params) {
    preCtx.locals.set(p.name, p.type);
  }

  for (const req of decl.requires) {
    checkExpr(req, { kind: 'bool' }, preCtx);
    preCtx = narrowCondition(req, preCtx).thenCtx;
  }

  for (const l of decl.lets) {
    let valT: SemType;
    if (l.value.kind === 'CreateExpr') {
      const createdT = checkCreateExprType(
        l.value.entityName,
        l.value.fields,
        l.value.span,
        preCtx,
      );
      if (l.type !== undefined) {
        const annT = resolveTypeExpr(area, program, l.type, diags);
        if (annT.kind !== 'error' && createdT.kind !== 'error' && !isSubtype(createdT, annT)) {
          diag(
            preCtx,
            'E205',
            l.value.span,
            `Expected ${formatSemType(annT)}, got ${formatSemType(createdT)}.`,
          );
          valT = { kind: 'error' };
        } else {
          valT = annT;
        }
      } else {
        valT = createdT;
      }
    } else if (l.type !== undefined) {
      const annT = resolveTypeExpr(area, program, l.type, diags);
      checkExpr(l.value, annT, preCtx);
      valT = annT;
    } else {
      valT = synthExpr(l.value, preCtx);
      if (valT.kind !== 'error' && containsNeverType(valT)) {
        diag(
          preCtx,
          'E208',
          l.value.span,
          `Cannot infer type for "${l.name.name}" (${formatSemType(valT)}); add a type annotation.`,
        );
      }
    }
    const nextCtx = cloneContext(preCtx);
    bindLocal(nextCtx, l.name, valT, 'Local binding');
    preCtx = nextCtx;
  }

  for (const r of decl.refuses) {
    checkExpr(r.condition, { kind: 'bool' }, preCtx);
    if (entry.errorType.kind === 'never') {
      diag(
        preCtx,
        'E205',
        r.errorExpr.span,
        `Action "${decl.name.name}" uses "refuse" without declaring an error type ("! ErrorType").`,
      );
      synthExpr(r.errorExpr, preCtx);
    } else {
      checkExpr(r.errorExpr, entry.errorType, preCtx);
    }
    preCtx = narrowCondition(r.condition, preCtx).elseCtx;
  }

  const effectCtx = cloneContext(preCtx, { mode: 'action_effect' });
  const written = new Set<string>();
  checkEffectList(decl.effects, effectCtx, written, new Set());

  if (decl.returnExpr !== undefined) {
    if (decl.returnType === undefined) {
      diag(
        effectCtx,
        'E205',
        decl.returnExpr.span,
        `Action "${decl.name.name}" has a return statement without declaring a return type.`,
      );
      synthExpr(decl.returnExpr, effectCtx);
    } else {
      checkExpr(decl.returnExpr, entry.returnType, effectCtx);
    }
  } else if (decl.returnType !== undefined && entry.returnType.kind !== 'unit') {
    diag(
      effectCtx,
      'E205',
      decl.name.span,
      `Action "${decl.name.name}" declares return type ${formatSemType(entry.returnType)} but has no "return" statement.`,
    );
  }
}

function checkEffectList(
  stmts: readonly EffectStmt[],
  ctx: CheckContext,
  written: Set<string>,
  loopVars: ReadonlySet<string>,
): void {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'assign': {
        if (stmt.target.root === 'state') {
          if (loopVars.size > 0) {
            diag(
              ctx,
              'E215',
              stmt.target.span,
              `Cannot mutate state field "state.${stmt.target.field.name}" inside a "for each" loop (write-once per step).`,
            );
          }
          const sf = ctx.area.stateFields.get(stmt.target.field.name);
          if (sf === undefined) {
            diag(
              ctx,
              'E201',
              stmt.target.field.span,
              `Unknown state field "${stmt.target.field.name}".`,
            );
            synthExpr(stmt.value, ctx);
          } else {
            const key = `state.${stmt.target.field.name}`;
            if (written.has(key)) {
              diag(
                ctx,
                'E215',
                stmt.target.span,
                `Field "state.${stmt.target.field.name}" can be assigned at most once per action path.`,
              );
            }
            written.add(key);
            checkExpr(stmt.value, sf.type, ctx);
          }
        } else {
          const rootName = stmt.target.root.name;
          const rawRootT = ctx.locals.get(rootName);
          if (rawRootT === undefined) {
            diag(ctx, 'E201', stmt.target.root.span, `Unknown entity variable "${rootName}".`);
            synthExpr(stmt.value, ctx);
            break;
          }
          const rootT = unwrapType(rawRootT);
          if (rootT.kind !== 'entity') {
            if (rootT.kind !== 'error') {
              diag(
                ctx,
                'E205',
                stmt.target.root.span,
                `Field assignment target "${rootName}" must be an entity, got ${formatSemType(rawRootT)}.`,
              );
            }
            synthExpr(stmt.value, ctx);
            break;
          }
          if (rootT.area !== ctx.area.areaName) {
            diag(
              ctx,
              'E216',
              stmt.target.span,
              `Cross-area mutation: cannot modify entity "${rootT.name}" owned by area "${rootT.area}".`,
            );
          }
          const fInfo = rootT.fields.get(stmt.target.field.name);
          if (fInfo === undefined) {
            diag(
              ctx,
              'E201',
              stmt.target.field.span,
              `Unknown field "${stmt.target.field.name}" on entity "${rootT.name}".`,
            );
            synthExpr(stmt.value, ctx);
            break;
          }
          if (fInfo.mutability === 'static') {
            diag(
              ctx,
              'E211',
              stmt.target.field.span,
              `Cannot mutate static field "${stmt.target.field.name}" on entity "${rootT.name}".`,
            );
          }
          const key = `var:${rootName}.${stmt.target.field.name}`;
          if (written.has(key) || (loopVars.size > 0 && !loopVars.has(rootName))) {
            diag(
              ctx,
              'E215',
              stmt.target.span,
              `Field "${rootName}.${stmt.target.field.name}" can be assigned at most once per action path.`,
            );
          }
          written.add(key);
          checkExpr(stmt.value, fInfo.type, ctx);
        }
        break;
      }

      case 'destroy': {
        const rawTgtT = ctx.locals.get(stmt.target.name);
        if (rawTgtT === undefined) {
          diag(ctx, 'E201', stmt.target.span, `Unknown variable "${stmt.target.name}" in "destroy".`);
          break;
        }
        const tgtT = unwrapType(rawTgtT);
        if (tgtT.kind !== 'entity') {
          if (tgtT.kind !== 'error') {
            diag(ctx, 'E205', stmt.target.span, `"destroy" requires an entity, got ${formatSemType(rawTgtT)}.`);
          }
          break;
        }
        if (tgtT.area !== ctx.area.areaName) {
          diag(
            ctx,
            'E216',
            stmt.span,
            `Cross-area mutation: cannot destroy entity "${tgtT.name}" owned by area "${tgtT.area}".`,
          );
        }
        break;
      }

      case 'if': {
        checkExpr(stmt.condition, { kind: 'bool' }, ctx);
        const { thenCtx, elseCtx } = narrowCondition(stmt.condition, ctx);
        const thenWritten = new Set(written);
        const elseWritten = new Set(written);
        checkEffectList(stmt.thenEffects, thenCtx, thenWritten, loopVars);
        if (stmt.elseEffects !== undefined) {
          checkEffectList(stmt.elseEffects, elseCtx, elseWritten, loopVars);
        }
        for (const k of thenWritten) written.add(k);
        for (const k of elseWritten) written.add(k);
        break;
      }

      case 'for_each': {
        const rawEntT = resolveNamedTypeRefForExpr(ctx, stmt.entityRef);
        const entT = unwrapType(rawEntT);
        if (entT.kind !== 'error' && entT.kind !== 'entity') {
          diag(
            ctx,
            'E205',
            stmt.entityRef.span,
            `"for each" target must be an entity type, got ${formatSemType(rawEntT)}.`,
          );
        }
        const loopCtx = cloneContext(ctx);
        bindLocal(loopCtx, stmt.item, rawEntT, 'Loop variable');
        let bodyCtx = loopCtx;
        if (stmt.where !== undefined) {
          checkExpr(stmt.where, { kind: 'bool' }, loopCtx);
          bodyCtx = narrowCondition(stmt.where, loopCtx).thenCtx;
        }
        const loopWritten = new Set(written);
        const nextLoopVars = new Set(loopVars);
        nextLoopVars.add(stmt.item.name);
        checkEffectList(stmt.effects, bodyCtx, loopWritten, nextLoopVars);
        break;
      }
    }
  }
}

function checkAssumeDecl(
  decl: AssumeDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const ctx = makeBaseContext(area, program, diags, 'assume', { onMatchExpr });
  checkExpr(decl.expr, { kind: 'bool' }, ctx);
}

function checkInvariantDecl(
  decl: InvariantDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const ctx = makeBaseContext(area, program, diags, 'invariant', { onMatchExpr });
  checkExpr(decl.expr, { kind: 'bool' }, ctx);
}

function checkLawDecl(
  decl: LawDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  for (const a of decl.adapters) {
    if (!area.adapters.has(a.name)) {
      addDiag(
        diags,
        'E201',
        area.file,
        a.span,
        `Unknown adapter "${a.name}" in law "${decl.name.name}".`,
        { area: area.areaName },
      );
    }
  }

  const lawMode: CheckContext['mode'] =
    decl.mode === 'pure'
      ? 'law_pure'
      : decl.mode === 'any'
        ? 'law_any'
        : 'law_reachable';

  let hasStep = false;
  let hasStateParam = false;
  for (const q of decl.quantifiers) {
    if (q.kind === 'step') hasStep = true;
    if (q.kind === 'vars' && q.domain.kind === 'state') hasStateParam = true;
  }

  if (decl.mode === 'pure' && hasStep) {
    addDiag(
      diags,
      'E213',
      area.file,
      decl.name.span,
      `Pure law "${decl.name.name}" cannot quantify over "step".`,
      { area: area.areaName },
    );
  }
  if (decl.mode === 'pure' && hasStateParam) {
    addDiag(
      diags,
      'E212',
      area.file,
      decl.name.span,
      `Pure law "${decl.name.name}" cannot quantify over "state".`,
      { area: area.areaName },
    );
  }
  if (decl.mode === 'reachable' && hasStateParam) {
    addDiag(
      diags,
      'E205',
      area.file,
      decl.name.span,
      `Reachable law "${decl.name.name}" cannot quantify explicitly over "state" variables; use [any].`,
      { area: area.areaName },
    );
  }

  const ctx = cloneContext(
    makeBaseContext(area, program, diags, lawMode, { onMatchExpr }),
    {
      hasStepQuantifier: hasStep,
      hasExplicitStateParam: hasStateParam,
    },
  );

  for (const q of decl.quantifiers) {
    if (q.kind === 'vars') {
      let varT: SemType = { kind: 'error' };
      if (q.domain.kind === 'state') {
        varT = { kind: 'state' };
      } else if (q.domain.kind === 'permutation') {
        const permT = unwrapType(synthExpr(q.domain.expr, ctx));
        if (permT.kind === 'list' || permT.kind === 'set') {
          varT = { kind: 'list', elem: permT.elem };
        } else if (permT.kind !== 'error') {
          diag(
            ctx,
            'E205',
            q.domain.expr.span,
            `"permutation(...)" requires a List or Set, got ${formatSemType(permT)}.`,
          );
        }
      } else {
        varT = resolveTypeExpr(area, program, q.domain.type, diags);
        if (decl.mode === 'pure' && unwrapType(varT).kind === 'entity') {
          diag(
            ctx,
            'E212',
            q.domain.type.span,
            `Pure law cannot quantify over live entity "${formatSemType(varT)}".`,
          );
        }
      }
      for (const n of q.names) {
        bindLocal(ctx, n, varT, 'Law quantifier');
      }
    } else {
      if (q.action !== undefined) {
        const actEntry =
          area.callables.get(q.action.name) ?? area.importedCallables.get(q.action.name);
        if (actEntry === undefined) {
          diag(ctx, 'E201', q.action.span, `Unknown action "${q.action.name}" in law step.`);
        } else if (actEntry.kind !== 'action') {
          diag(ctx, 'E205', q.action.span, `"step" target "${q.action.name}" must be an action.`);
        } else {
          const argNodes = q.args ?? [];
          if (argNodes.length !== actEntry.params.length) {
            diag(
              ctx,
              'E205',
              q.span,
              `Action "${actEntry.name}" expects ${actEntry.params.length} argument(s), got ${argNodes.length}.`,
            );
          }
          for (let i = 0; i < argNodes.length; i++) {
            const pType = actEntry.params[i]?.type ?? { kind: 'error' as const };
            bindLocal(ctx, argNodes[i]!, pType, 'Step argument');
          }
          if (q.resultVar !== undefined) {
            const resType: SemType =
              actEntry.errorType.kind !== 'never'
                ? { kind: 'result', ok: actEntry.returnType, err: actEntry.errorType }
                : actEntry.returnType;
            bindLocal(ctx, q.resultVar, resType, 'Step result');
          }
        }
      } else if (q.resultVar !== undefined) {
        bindLocal(ctx, q.resultVar, { kind: 'any_result' }, 'Step result');
      }
    }
  }

  let bodyCtx = ctx;
  if (decl.where !== undefined) {
    checkExpr(decl.where, { kind: 'bool' }, ctx);
    bodyCtx = narrowCondition(decl.where, ctx).thenCtx;
  }
  checkExpr(decl.body, { kind: 'bool' }, bodyCtx);
}

function checkSweepAxis(
  axis: QualifiedName,
  areaName: string,
  file: string,
  diags: Diagnostic[],
): string | null {
  const segs = axis.segments;
  if (segs.length === 1) {
    const name = segs[0]!.name;
    if (!STD_TEXT_AXES.has(name)) {
      addDiag(
        diags,
        'E201',
        file,
        axis.span,
        `Unknown sweep perturbation axis "${name}".`,
        { area: areaName },
      );
      return null;
    }
    return name;
  }
  if (
    (segs.length === 3 && segs[0]!.name === 'std' && segs[1]!.name === 'text_axes') ||
    (segs.length === 2 && segs[0]!.name === 'text_axes')
  ) {
    const name = segs[segs.length - 1]!.name;
    if (!STD_TEXT_AXES.has(name)) {
      addDiag(
        diags,
        'E201',
        file,
        axis.span,
        `Unknown sweep perturbation axis "${qnameText(axis)}".`,
        { area: areaName },
      );
      return null;
    }
    return name;
  }
  addDiag(
    diags,
    'E201',
    file,
    axis.span,
    `Unknown sweep perturbation axis "${qnameText(axis)}".`,
    { area: areaName },
  );
  return null;
}

function checkSweepDecl(
  decl: SweepDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const ctx = makeBaseContext(area, program, diags, 'sweep', { onMatchExpr });
  const tgtLookup = lookupCallable(area, program, decl.target);
  let returnType: SemType = { kind: 'error' };
  if (tgtLookup.entry === undefined) {
    diag(
      ctx,
      tgtLookup.code ?? 'E201',
      decl.target.span,
      tgtLookup.error ?? `Unknown sweep target "${qnameText(decl.target)}".`,
    );
  } else {
    const entry = tgtLookup.entry;
    if (entry.kind === 'action' || (entry.kind === 'rule' && entry.purity === 'state_reader')) {
      diag(
        ctx,
        'E205',
        decl.target.span,
        `Sweep target "${entry.name}" must be a Pure rule, grid, or binds fn.`,
      );
    }
    const hasStringParam = entry.params.some((p) => {
      const u = unwrapType(p.type);
      return u.kind === 'string' || (u.kind === 'refined' && u.base === 'string');
    });
    if (!hasStringParam) {
      diag(
        ctx,
        'E205',
        decl.target.span,
        `Sweep target "${entry.name}" must accept at least one String parameter.`,
      );
    }
    returnType = entry.returnType;
  }

  for (const seed of decl.seeds) {
    if (seed.value.length === 0) {
      diag(ctx, 'E205', seed.span, 'Sweep seed string cannot be empty.');
    }
  }

  const activeAxes = new Set<string>();
  for (const ax of decl.axes) {
    const resolved = checkSweepAxis(ax, area.areaName, area.file, diags);
    if (resolved !== null) {
      if (activeAxes.has(resolved)) {
        diag(ctx, 'E205', ax.span, `Duplicate axis "${resolved}" in sweep "${decl.name.name}".`);
      }
      activeAxes.add(resolved);
    }
  }
  for (const sk of decl.skips) {
    for (const ax of sk.axes) {
      const resolved = checkSweepAxis(ax, area.areaName, area.file, diags);
      if (resolved !== null && activeAxes.has(resolved)) {
        diag(
          ctx,
          'E205',
          ax.span,
          `Axis "${resolved}" cannot appear in both "axes" and "skips" of sweep "${decl.name.name}".`,
        );
      }
    }
  }

  const [pSeed, pVariant, pOut] = decl.expectParams;
  bindLocal(ctx, pSeed, { kind: 'string' }, 'Sweep expect parameter');
  bindLocal(ctx, pVariant, { kind: 'string' }, 'Sweep expect parameter');
  bindLocal(ctx, pOut, returnType, 'Sweep expect parameter');
  checkExpr(decl.expectExpr, { kind: 'bool' }, ctx);
}

function checkExampleDecl(
  decl: ExampleDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const ctx = makeBaseContext(area, program, diags, 'example', { onMatchExpr });
  const atomGivenCounts = new Map<string, number>();

  for (const g of decl.givens) {
    if (g.kind === 'typed') {
      const rawT = resolveNamedTypeRefForExpr(ctx, g.typeRef);
      const t = unwrapType(rawT);
      if (t.kind === 'atom') {
        const key = `${t.area}::${t.name}`;
        const nextCount = (atomGivenCounts.get(key) ?? 0) + 1;
        atomGivenCounts.set(key, nextCount);
        const ownerArea = program.areas.get(t.area);
        const atomDecl = ownerArea?.types.get(t.name)?.decl;
        if (atomDecl !== undefined && atomDecl.kind === 'AtomDecl' && atomDecl.bound !== undefined) {
          const boundVal = Number(atomDecl.bound.value);
          if (Number.isSafeInteger(boundVal) && nextCount > boundVal) {
            diag(
              ctx,
              'E410',
              g.span,
              `Example "${decl.name.value}" declares ${nextCount} given instance(s) of atom "${t.name}", exceeding bound ${boundVal}.`,
            );
          }
        }
      }
      if (g.fields !== undefined) {
        if (t.kind === 'entity') {
          checkCreateExprType(g.typeRef.name, g.fields, g.span, ctx);
        } else if (t.kind === 'record' || t.kind === 'atom') {
          checkRecordFields(g.fields, t.fields, rawT, g.span, ctx);
        } else if (t.kind !== 'error') {
          diag(
            ctx,
            'E205',
            g.span,
            `Cannot initialize "${formatSemType(rawT)}" with field block in "given".`,
          );
        }
      }
      bindLocal(ctx, g.name, rawT, 'Given binding');
    } else if (g.value.kind === 'CreateExpr') {
      const entT = checkCreateExprType(g.value.entityName, g.value.fields, g.value.span, ctx);
      bindLocal(ctx, g.name, entT, 'Given binding');
    } else {
      const valT = synthExpr(g.value, ctx);
      if (valT.kind !== 'error' && containsNeverType(valT)) {
        diag(
          ctx,
          'E208',
          g.value.span,
          `Cannot infer complete type for given "${g.name.name}" (${formatSemType(valT)}).`,
        );
      }
      bindLocal(ctx, g.name, valT, 'Given binding');
    }
  }

  let hasExpect = false;
  for (const s of decl.stmts) {
    if (s.kind === 'let') {
      let valT: SemType;
      if (s.type !== undefined) {
        const annT = resolveTypeExpr(area, program, s.type, diags);
        checkExpr(s.value, annT, ctx);
        valT = annT;
      } else {
        valT = synthExpr(s.value, ctx);
        if (valT.kind !== 'error' && containsNeverType(valT)) {
          diag(
            ctx,
            'E208',
            s.value.span,
            `Cannot infer complete type for "${s.name.name}" (${formatSemType(valT)}).`,
          );
        }
      }
      bindLocal(ctx, s.name, valT, 'Local binding');
    } else if (s.kind === 'step') {
      const actEntry =
        area.callables.get(s.action.name) ?? area.importedCallables.get(s.action.name);
      if (actEntry === undefined) {
        diag(ctx, 'E201', s.action.span, `Unknown action "${s.action.name}" in example step.`);
        for (const a of s.args) synthExpr(a, ctx);
        if (s.bind !== undefined) {
          bindLocal(ctx, s.bind.name, { kind: 'error' }, 'Step binding');
        }
        continue;
      }
      if (actEntry.kind !== 'action') {
        diag(
          ctx,
          'E205',
          s.action.span,
          `"step" in example must invoke an action, got ${actEntry.kind} "${actEntry.name}".`,
        );
        for (const a of s.args) synthExpr(a, ctx);
        if (s.bind !== undefined) {
          bindLocal(ctx, s.bind.name, { kind: 'error' }, 'Step binding');
        }
        continue;
      }
      if (s.args.length !== actEntry.params.length) {
        diag(
          ctx,
          'E205',
          s.span,
          `Action "${actEntry.name}" expects ${actEntry.params.length} argument(s), got ${s.args.length}.`,
        );
      }
      for (let i = 0; i < s.args.length; i++) {
        const p = actEntry.params[i];
        if (p !== undefined) {
          checkExpr(s.args[i]!, p.type, ctx);
        } else {
          synthExpr(s.args[i]!, ctx);
        }
      }
      if (s.bind !== undefined) {
        const hasErr = actEntry.errorType.kind !== 'never';
        const fullResult: SemType = hasErr
          ? { kind: 'result', ok: actEntry.returnType, err: actEntry.errorType }
          : actEntry.returnType;
        if (s.bind.kind === 'plain') {
          bindLocal(ctx, s.bind.name, fullResult, 'Step binding');
        } else if (s.bind.kind === 'ok') {
          if (fullResult.kind === 'result') {
            bindLocal(ctx, s.bind.name, fullResult.ok, 'Step ok binding');
          } else {
            diag(
              ctx,
              'E205',
              s.bind.name.span,
              `Cannot destructure "ok(...)" from non-Result return type ${formatSemType(fullResult)}.`,
            );
            bindLocal(ctx, s.bind.name, { kind: 'error' }, 'Step ok binding');
          }
        } else {
          if (fullResult.kind === 'result') {
            bindLocal(ctx, s.bind.name, fullResult.err, 'Step err binding');
          } else {
            diag(
              ctx,
              'E205',
              s.bind.name.span,
              `Cannot destructure "err(...)" from non-Result return type ${formatSemType(fullResult)}.`,
            );
            bindLocal(ctx, s.bind.name, { kind: 'error' }, 'Step err binding');
          }
        }
      }
    } else if (s.kind === 'expect') {
      hasExpect = true;
      checkExpr(s.expr, { kind: 'bool' }, ctx);
    }
  }

  if (!hasExpect) {
    diag(
      ctx,
      'E205',
      decl.name.span,
      `Example "${decl.name.value}" must contain at least one "expect" assertion.`,
    );
  }
}
