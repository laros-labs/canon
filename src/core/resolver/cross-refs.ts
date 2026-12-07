import type {
  CreateExpr,
  EffectStmt,
  Expr,
  Pattern,
  QualifiedName,
  TypeExpr,
  TypeRef,
} from '../ast.ts';
import type { AreaEnv } from '../env.ts';

function collectQualifiedTypeRefsFromTypeExpr(te: TypeExpr, out: TypeRef[]): void {
  if (te.kind === 'inline_record') {
    for (const f of te.fields) collectQualifiedTypeRefsFromTypeExpr(f.type, out);
  } else if (te.kind === 'inline_subset') {
    if (te.enumRef.area !== undefined) out.push(te.enumRef);
  } else {
    if (te.ref.area !== undefined) out.push(te.ref);
    for (const arg of te.typeArgs) collectQualifiedTypeRefsFromTypeExpr(arg, out);
  }
}

function collectQualifiedTypeRefsFromPattern(
  pat: Pattern,
  out: TypeRef[],
  qnames: QualifiedName[],
): void {
  if (pat.kind === 'any_of') {
    for (const item of pat.items) collectQualifiedTypeRefsFromPattern(item, out, qnames);
    return;
  }
  switch (pat.kind) {
    case 'paren':
    case 'some':
    case 'ok':
    case 'err':
      collectQualifiedTypeRefsFromPattern(pat.inner, out, qnames);
      return;
    case 'in_subset':
      if (pat.subset.area !== undefined) out.push(pat.subset);
      return;
    case 'binder':
      if (pat.subset?.area !== undefined) out.push(pat.subset);
      return;
    case 'record':
      if (pat.typeRef.area !== undefined) out.push(pat.typeRef);
      for (const f of pat.fields) collectQualifiedTypeRefsFromPattern(f.pattern, out, qnames);
      return;
    case 'variant':
      if (pat.name.segments.length >= 2) qnames.push(pat.name);
      for (const a of pat.args) collectQualifiedTypeRefsFromPattern(a, out, qnames);
      return;
    default:
      return;
  }
}

function collectQualifiedTypeRefsFromExpr(
  expr: Expr,
  out: TypeRef[],
  qnames: QualifiedName[],
): void {
  switch (expr.kind) {
    case 'ref':
      if (expr.name.segments.length >= 2) qnames.push(expr.name);
      return;
    case 'record_lit':
      if (expr.typeRef?.area !== undefined) out.push(expr.typeRef);
      for (const f of expr.fields) collectQualifiedTypeRefsFromExpr(f.value, out, qnames);
      return;
    case 'with':
      collectQualifiedTypeRefsFromExpr(expr.target, out, qnames);
      for (const f of expr.fields) collectQualifiedTypeRefsFromExpr(f.value, out, qnames);
      return;
    case 'let':
      if (expr.type !== undefined) collectQualifiedTypeRefsFromTypeExpr(expr.type, out);
      collectQualifiedTypeRefsFromExpr(expr.value, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.body, out, qnames);
      return;
    case 'builtin':
      if (expr.name === 'instances' && expr.args[0]?.kind === 'ref' && expr.args[0].name.segments.length === 2) {
        const segs = expr.args[0].name.segments;
        out.push({ area: segs[0]!, name: segs[1]!, span: expr.args[0].span });
      }
      for (const a of expr.args) collectQualifiedTypeRefsFromExpr(a, out, qnames);
      return;
    case 'if':
      collectQualifiedTypeRefsFromExpr(expr.cond, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.thenExpr, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.elseExpr, out, qnames);
      return;
    case 'match':
      collectQualifiedTypeRefsFromExpr(expr.scrutinee, out, qnames);
      for (const arm of expr.arms) {
        collectQualifiedTypeRefsFromPattern(arm.pattern, out, qnames);
        collectQualifiedTypeRefsFromExpr(arm.expr, out, qnames);
      }
      return;
    case 'binary':
      collectQualifiedTypeRefsFromExpr(expr.left, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.right, out, qnames);
      return;
    case 'unary':
      collectQualifiedTypeRefsFromExpr(expr.operand, out, qnames);
      return;
    case 'labeled':
      collectQualifiedTypeRefsFromExpr(expr.expr, out, qnames);
      return;
    case 'paren':
      collectQualifiedTypeRefsFromExpr(expr.inner, out, qnames);
      return;
    case 'field':
      collectQualifiedTypeRefsFromExpr(expr.target, out, qnames);
      return;
    case 'call':
      collectQualifiedTypeRefsFromExpr(expr.callee, out, qnames);
      for (const a of expr.args) collectQualifiedTypeRefsFromExpr(a, out, qnames);
      return;
    case 'map_of':
      for (const e of expr.entries) {
        collectQualifiedTypeRefsFromExpr(e.key, out, qnames);
        collectQualifiedTypeRefsFromExpr(e.value, out, qnames);
      }
      return;
    case 'set_lit':
    case 'list_lit':
      for (const el of expr.elements) collectQualifiedTypeRefsFromExpr(el, out, qnames);
      return;
    case 'list_comp':
      collectQualifiedTypeRefsFromExpr(expr.expr, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.iter, out, qnames);
      if (expr.where !== undefined) collectQualifiedTypeRefsFromExpr(expr.where, out, qnames);
      return;
    case 'quantified':
      collectQualifiedTypeRefsFromExpr(expr.iter, out, qnames);
      collectQualifiedTypeRefsFromExpr(expr.body, out, qnames);
      return;
    default:
      return;
  }
}

function collectQualifiedTypeRefsFromCreateExpr(
  ce: CreateExpr,
  out: TypeRef[],
  qnames: QualifiedName[],
): void {
  for (const f of ce.fields) collectQualifiedTypeRefsFromExpr(f.value, out, qnames);
}

function collectQualifiedTypeRefsFromEffects(
  effects: readonly EffectStmt[],
  out: TypeRef[],
  qnames: QualifiedName[],
): void {
  for (const stmt of effects) {
    switch (stmt.kind) {
      case 'assign':
        collectQualifiedTypeRefsFromExpr(stmt.value, out, qnames);
        break;
      case 'destroy':
        break;
      case 'if':
        collectQualifiedTypeRefsFromExpr(stmt.condition, out, qnames);
        collectQualifiedTypeRefsFromEffects(stmt.thenEffects, out, qnames);
        if (stmt.elseEffects !== undefined) {
          collectQualifiedTypeRefsFromEffects(stmt.elseEffects, out, qnames);
        }
        break;
      case 'for_each':
        if (stmt.entityRef.area !== undefined) out.push(stmt.entityRef);
        if (stmt.where !== undefined) collectQualifiedTypeRefsFromExpr(stmt.where, out, qnames);
        collectQualifiedTypeRefsFromEffects(stmt.effects, out, qnames);
        break;
    }
  }
}

export function collectAreaCrossRefs(area: AreaEnv): {
  readonly refs: TypeRef[];
  readonly qualifiedNames: QualifiedName[];
  readonly sweepTargets: QualifiedName[];
  readonly sweepAxes: QualifiedName[];
} {
  const refs: TypeRef[] = [];
  const qualifiedNames: QualifiedName[] = [];
  const sweepTargets: QualifiedName[] = [];
  const sweepAxes: QualifiedName[] = [];
  for (const clause of area.header.clauses) {
    if (clause.kind === 'binds_schema' && clause.target.area !== undefined) {
      refs.push(clause.target);
    } else if (clause.kind === 'binds_fn' && clause.sig !== undefined) {
      for (const p of clause.sig.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
      collectQualifiedTypeRefsFromTypeExpr(clause.sig.returnType, refs);
    }
  }
  for (const decl of area.spec.decls) {
    switch (decl.kind) {
      case 'RecordDecl':
      case 'AtomDecl':
      case 'EntityDecl':
        for (const f of decl.fields) collectQualifiedTypeRefsFromTypeExpr(f.type, refs);
        break;
      case 'StateDecl':
        for (const f of decl.fields) {
          collectQualifiedTypeRefsFromTypeExpr(f.type, refs);
          collectQualifiedTypeRefsFromExpr(f.init, refs, qualifiedNames);
        }
        break;
      case 'TypeDecl':
        if (decl.def.kind === 'alias') {
          collectQualifiedTypeRefsFromTypeExpr(decl.def.base, refs);
          if (decl.def.where !== undefined) {
            collectQualifiedTypeRefsFromExpr(decl.def.where, refs, qualifiedNames);
          }
        } else {
          for (const v of decl.def.variants) {
            for (const p of v.payload) collectQualifiedTypeRefsFromTypeExpr(p, refs);
          }
        }
        break;
      case 'RuleDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        collectQualifiedTypeRefsFromTypeExpr(decl.returnType, refs);
        if (decl.body.kind === 'expr') {
          collectQualifiedTypeRefsFromExpr(decl.body.expr, refs, qualifiedNames);
        } else {
          for (const sk of decl.body.skips) {
            collectQualifiedTypeRefsFromExpr(sk.condition, refs, qualifiedNames);
          }
          for (const w of decl.body.whens) {
            collectQualifiedTypeRefsFromExpr(w.condition, refs, qualifiedNames);
            if (w.outcome.kind === 'expr') {
              collectQualifiedTypeRefsFromExpr(w.outcome.expr, refs, qualifiedNames);
            }
          }
          if (decl.body.otherwise?.kind === 'expr') {
            collectQualifiedTypeRefsFromExpr(decl.body.otherwise.expr, refs, qualifiedNames);
          }
        }
        break;
      case 'GridDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        collectQualifiedTypeRefsFromTypeExpr(decl.returnType, refs);
        for (const sk of decl.skips) {
          collectQualifiedTypeRefsFromExpr(sk.condition, refs, qualifiedNames);
        }
        for (const r of decl.rows) {
          for (const p of r.patterns) collectQualifiedTypeRefsFromPattern(p, refs, qualifiedNames);
          if (r.outcome.kind === 'expr') {
            collectQualifiedTypeRefsFromExpr(r.outcome.expr, refs, qualifiedNames);
          }
        }
        break;
      case 'ActionDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        if (decl.returnType !== undefined) collectQualifiedTypeRefsFromTypeExpr(decl.returnType, refs);
        if (decl.errorType !== undefined) collectQualifiedTypeRefsFromTypeExpr(decl.errorType, refs);
        for (const r of decl.requires) collectQualifiedTypeRefsFromExpr(r, refs, qualifiedNames);
        for (const l of decl.lets) {
          if (l.type !== undefined) collectQualifiedTypeRefsFromTypeExpr(l.type, refs);
          if (l.value.kind === 'CreateExpr') {
            collectQualifiedTypeRefsFromCreateExpr(l.value, refs, qualifiedNames);
          } else {
            collectQualifiedTypeRefsFromExpr(l.value, refs, qualifiedNames);
          }
        }
        for (const r of decl.refuses) {
          collectQualifiedTypeRefsFromExpr(r.condition, refs, qualifiedNames);
          collectQualifiedTypeRefsFromExpr(r.errorExpr, refs, qualifiedNames);
        }
        collectQualifiedTypeRefsFromEffects(decl.effects, refs, qualifiedNames);
        if (decl.returnExpr !== undefined) {
          collectQualifiedTypeRefsFromExpr(decl.returnExpr, refs, qualifiedNames);
        }
        break;
      case 'LawDecl':
        for (const q of decl.quantifiers) {
          if (q.kind === 'vars' && q.domain.kind === 'type') {
            collectQualifiedTypeRefsFromTypeExpr(q.domain.type, refs);
          }
        }
        if (decl.where !== undefined) collectQualifiedTypeRefsFromExpr(decl.where, refs, qualifiedNames);
        collectQualifiedTypeRefsFromExpr(decl.body, refs, qualifiedNames);
        break;
      case 'AssumeDecl':
      case 'InvariantDecl':
        collectQualifiedTypeRefsFromExpr(decl.expr, refs, qualifiedNames);
        break;
      case 'SweepDecl':
        if (decl.target.segments.length >= 2) {
          qualifiedNames.push(decl.target);
          sweepTargets.push(decl.target);
        }
        for (const ax of decl.axes) {
          if (ax.segments.length >= 2) {
            qualifiedNames.push(ax);
            sweepAxes.push(ax);
          }
        }
        for (const sk of decl.skips) {
          for (const ax of sk.axes) {
            if (ax.segments.length >= 2) {
              qualifiedNames.push(ax);
              sweepAxes.push(ax);
            }
          }
        }
        collectQualifiedTypeRefsFromExpr(decl.expectExpr, refs, qualifiedNames);
        break;
      case 'ExampleDecl':
        for (const g of decl.givens) {
          if (g.kind === 'typed') {
            if (g.typeRef.area !== undefined) refs.push(g.typeRef);
            if (g.fields !== undefined) {
              for (const f of g.fields) collectQualifiedTypeRefsFromExpr(f.value, refs, qualifiedNames);
            }
          } else if (g.value.kind === 'CreateExpr') {
            collectQualifiedTypeRefsFromCreateExpr(g.value, refs, qualifiedNames);
          } else {
            collectQualifiedTypeRefsFromExpr(g.value, refs, qualifiedNames);
          }
        }
        for (const s of decl.stmts) {
          if (s.kind === 'let') {
            if (s.type !== undefined) collectQualifiedTypeRefsFromTypeExpr(s.type, refs);
            collectQualifiedTypeRefsFromExpr(s.value, refs, qualifiedNames);
          } else if (s.kind === 'step') {
            for (const a of s.args) collectQualifiedTypeRefsFromExpr(a, refs, qualifiedNames);
          } else if (s.kind === 'expect') {
            collectQualifiedTypeRefsFromExpr(s.expr, refs, qualifiedNames);
          }
        }
        break;
      default:
        break;
    }
  }
  return { refs, qualifiedNames, sweepTargets, sweepAxes };
}
