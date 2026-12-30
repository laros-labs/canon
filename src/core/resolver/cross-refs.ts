import type { CreateExpr, EffectStmt, Expr, Outcome, Pattern, PreEffectStmt, QualifiedName, TypeExpr, TypeRef } from '../ast.ts';
import { visitExpr, visitOutcome, visitPattern } from '../ast-visit.ts';
import type { AreaEnv } from '../env.ts';

function collectQualifiedTypeRefsFromTypeExpr(te: TypeExpr, out: TypeRef[]): void {
  if (te.kind === 'tuple') {
    for (const el of te.elems) collectQualifiedTypeRefsFromTypeExpr(el, out);
  } else if (te.kind === 'inline_record') {
    for (const f of te.fields) collectQualifiedTypeRefsFromTypeExpr(f.type, out);
  } else if (te.kind === 'inline_subset') {
    if (te.enumRef.area !== undefined) out.push(te.enumRef);
  } else {
    if (te.ref.area !== undefined) out.push(te.ref);
    for (const arg of te.typeArgs) collectQualifiedTypeRefsFromTypeExpr(arg, out);
  }
}

function collectQualifiedTypeRefsFromPattern(pat: Pattern, out: TypeRef[], qnames: QualifiedName[]): void {
  visitPattern(pat, node => {
    switch (node.kind) {
      case 'in_subset':
        if (node.subset.area !== undefined) out.push(node.subset);
        return;
      case 'binder':
        if (node.subset?.area !== undefined) out.push(node.subset);
        return;
      case 'record':
        if (node.typeRef.area !== undefined) out.push(node.typeRef);
        return;
      case 'variant':
        if (node.name.segments.length >= 2) qnames.push(node.name);
        return;
    }
  });
}

function visitCrossRefExprNode(node: Expr, out: TypeRef[], qnames: QualifiedName[]): boolean | void {
  switch (node.kind) {
    case 'ref':
      if (node.name.segments.length >= 2) qnames.push(node.name);
      return;
    case 'named_variant_lit':
      if (node.name.segments.length >= 2) qnames.push(node.name);
      return;
    case 'record_lit':
      if (node.typeRef?.area !== undefined) out.push(node.typeRef);
      if (node.typeArgs !== undefined) for (const a of node.typeArgs) collectQualifiedTypeRefsFromTypeExpr(a, out);
      return;
    case 'let':
      if (node.type !== undefined) collectQualifiedTypeRefsFromTypeExpr(node.type, out);
      return;
    case 'builtin':
      if (node.name === 'instances' && node.args[0]?.kind === 'ref' && node.args[0].name.segments.length === 2) {
        const segs = node.args[0].name.segments;
        out.push({ area: segs[0]!, name: segs[1]!, span: node.args[0].span });
      }
      return;
    case 'match':
      collectQualifiedTypeRefsFromExpr(node.scrutinee, out, qnames);
      for (const arm of node.arms) {
        collectQualifiedTypeRefsFromPattern(arm.pattern, out, qnames);
        collectQualifiedTypeRefsFromExpr(arm.expr, out, qnames);
      }
      return false;
  }
}

function collectQualifiedTypeRefsFromExpr(expr: Expr, out: TypeRef[], qnames: QualifiedName[]): void {
  visitExpr(expr, node => visitCrossRefExprNode(node, out, qnames));
}

function collectQualifiedTypeRefsFromOutcome(outcome: Outcome, out: TypeRef[], qnames: QualifiedName[]): void {
  visitOutcome(outcome, node => visitCrossRefExprNode(node, out, qnames));
}

function collectQualifiedTypeRefsFromCreateExpr(ce: CreateExpr, out: TypeRef[], qnames: QualifiedName[], includeEntityRef = false): void {
  if (includeEntityRef && ce.entityRef.area !== undefined) out.push(ce.entityRef);
  if (ce.when !== undefined) collectQualifiedTypeRefsFromExpr(ce.when, out, qnames);
  for (const f of ce.fields) collectQualifiedTypeRefsFromExpr(f.value, out, qnames);
}

function collectPreEffectsCrossRefs(preEffects: readonly PreEffectStmt[], refs: TypeRef[], qnames: QualifiedName[]): void {
  for (const pe of preEffects) {
    if (pe.kind === 'let') {
      const l = pe.stmt;
      if (l.type !== undefined) collectQualifiedTypeRefsFromTypeExpr(l.type, refs);
      if (l.value.kind === 'CreateExpr') {
        collectQualifiedTypeRefsFromCreateExpr(l.value, refs, qnames);
      } else if (l.value.kind === 'CreateEachExpr') {
        collectQualifiedTypeRefsFromExpr(l.value.iter, refs, qnames);
        for (const f of l.value.fields) collectQualifiedTypeRefsFromExpr(f.value, refs, qnames);
      } else if (l.value.kind === 'ChooseExpr') {
        if (l.value.domain.kind === 'type') collectQualifiedTypeRefsFromTypeExpr(l.value.domain.type, refs);
        else collectQualifiedTypeRefsFromExpr(l.value.domain.expr, refs, qnames);
        if (l.value.where !== undefined) collectQualifiedTypeRefsFromExpr(l.value.where, refs, qnames);
      } else {
        collectQualifiedTypeRefsFromExpr(l.value, refs, qnames);
      }
    } else if (pe.kind === 'refuse') {
      collectQualifiedTypeRefsFromExpr(pe.clause.condition, refs, qnames);
      collectQualifiedTypeRefsFromExpr(pe.clause.errorExpr, refs, qnames);
    } else {
      if (pe.target.segments.length >= 2) qnames.push(pe.target);
      for (const a of pe.args) collectQualifiedTypeRefsFromExpr(a, refs, qnames);
    }
  }
}

function collectQualifiedTypeRefsFromEffects(effects: readonly EffectStmt[], out: TypeRef[], qnames: QualifiedName[]): void {
  for (const stmt of effects) {
    switch (stmt.kind) {
      case 'assign':
        collectQualifiedTypeRefsFromExpr(stmt.value, out, qnames);
        break;
      case 'destroy':
        break;
      case 'effect_call':
        if (stmt.target.segments.length >= 2) qnames.push(stmt.target);
        for (const a of stmt.args) collectQualifiedTypeRefsFromExpr(a, out, qnames);
        break;
      case 'if':
        collectQualifiedTypeRefsFromExpr(stmt.condition, out, qnames);
        collectQualifiedTypeRefsFromEffects(stmt.thenEffects, out, qnames);
        if (stmt.elseEffects !== undefined) collectQualifiedTypeRefsFromEffects(stmt.elseEffects, out, qnames);
        break;
      case 'for_each':
        if (stmt.entityRef.area !== undefined) out.push(stmt.entityRef);
        if (stmt.where !== undefined) collectQualifiedTypeRefsFromExpr(stmt.where, out, qnames);
        collectQualifiedTypeRefsFromEffects(stmt.effects, out, qnames);
        break;
      case 'for_each_in':
        collectQualifiedTypeRefsFromExpr(stmt.iter, out, qnames);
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
    if (clause.kind === 'binds_schema' && clause.target.area !== undefined) refs.push(clause.target);
    else if (clause.kind === 'binds_fn' && clause.sig !== undefined) {
      for (const p of clause.sig.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
      collectQualifiedTypeRefsFromTypeExpr(clause.sig.returnType, refs);
    }
  }
  for (const decl of area.spec.decls) {
    switch (decl.kind) {
      case 'RecordDecl':
        for (const f of decl.fields) collectQualifiedTypeRefsFromTypeExpr(f.type, refs);
        if (decl.where !== undefined) collectQualifiedTypeRefsFromExpr(decl.where, refs, qualifiedNames);
        break;
      case 'AtomDecl':
        for (const f of decl.fields) collectQualifiedTypeRefsFromTypeExpr(f.type, refs);
        break;
      case 'EntityDecl':
        for (const m of decl.mixins ?? []) collectQualifiedTypeRefsFromTypeExpr(m.target, refs);
        for (const f of decl.fields) {
          collectQualifiedTypeRefsFromTypeExpr(f.type, refs);
          if (f.defaultValue !== undefined) collectQualifiedTypeRefsFromExpr(f.defaultValue, refs, qualifiedNames);
        }
        break;
      case 'MixinDecl':
        for (const m of decl.mixins ?? []) collectQualifiedTypeRefsFromTypeExpr(m.target, refs);
        for (const f of decl.fields) {
          collectQualifiedTypeRefsFromTypeExpr(f.type, refs);
          if (f.defaultValue !== undefined) collectQualifiedTypeRefsFromExpr(f.defaultValue, refs, qualifiedNames);
        }
        break;
      case 'ConstDecl':
        collectQualifiedTypeRefsFromTypeExpr(decl.type, refs);
        collectQualifiedTypeRefsFromExpr(decl.value, refs, qualifiedNames);
        break;
      case 'ViewDecl':
        if (decl.source.area !== undefined) refs.push(decl.source);
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        for (const cl of decl.clauses) {
          if (cl.kind === 'redact') {
            if (cl.outType !== undefined) collectQualifiedTypeRefsFromTypeExpr(cl.outType, refs);
            collectQualifiedTypeRefsFromExpr(cl.whenExpr, refs, qualifiedNames);
            if (cl.thenExpr !== undefined) collectQualifiedTypeRefsFromExpr(cl.thenExpr, refs, qualifiedNames);
            if (cl.elseExpr !== undefined) collectQualifiedTypeRefsFromExpr(cl.elseExpr, refs, qualifiedNames);
          } else if (cl.kind === 'compute') {
            collectQualifiedTypeRefsFromTypeExpr(cl.type, refs);
            collectQualifiedTypeRefsFromExpr(cl.expr, refs, qualifiedNames);
          }
        }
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
          if (decl.def.where !== undefined) collectQualifiedTypeRefsFromExpr(decl.def.where, refs, qualifiedNames);
        } else if (decl.def.kind === 'union') {
          for (const v of decl.def.variants) {
            if (v.namedFields !== undefined) {
              for (const nf of v.namedFields) {
                collectQualifiedTypeRefsFromTypeExpr(nf.type, refs);
                if (nf.defaultValue !== undefined) collectQualifiedTypeRefsFromExpr(nf.defaultValue, refs, qualifiedNames);
              }
            } else {
              for (const p of v.payload) collectQualifiedTypeRefsFromTypeExpr(p, refs);
            }
          }
        }
        break;
      case 'RuleDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        collectQualifiedTypeRefsFromTypeExpr(decl.returnType, refs);
        if (decl.body.kind === 'expr') {
          collectQualifiedTypeRefsFromExpr(decl.body.expr, refs, qualifiedNames);
        } else {
          for (const sk of decl.body.skips) collectQualifiedTypeRefsFromExpr(sk.condition, refs, qualifiedNames);
          for (const w of decl.body.whens) {
            collectQualifiedTypeRefsFromExpr(w.condition, refs, qualifiedNames);
            collectQualifiedTypeRefsFromOutcome(w.outcome, refs, qualifiedNames);
          }
          if (decl.body.otherwise !== undefined) collectQualifiedTypeRefsFromOutcome(decl.body.otherwise, refs, qualifiedNames);
        }
        break;
      case 'GridDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        collectQualifiedTypeRefsFromTypeExpr(decl.returnType, refs);
        for (const sk of decl.skips) collectQualifiedTypeRefsFromExpr(sk.condition, refs, qualifiedNames);
        for (const r of decl.rows) {
          for (const p of r.patterns) collectQualifiedTypeRefsFromPattern(p, refs, qualifiedNames);
          collectQualifiedTypeRefsFromOutcome(r.outcome, refs, qualifiedNames);
        }
        break;
      case 'CheckDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        collectQualifiedTypeRefsFromTypeExpr(decl.errorType, refs);
        collectPreEffectsCrossRefs(decl.preEffects, refs, qualifiedNames);
        break;
      case 'EffectDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        collectQualifiedTypeRefsFromEffects(decl.effects, refs, qualifiedNames);
        break;
      case 'QueryDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        if (decl.returnType !== undefined) collectQualifiedTypeRefsFromTypeExpr(decl.returnType, refs);
        if (decl.errorType !== undefined) collectQualifiedTypeRefsFromTypeExpr(decl.errorType, refs);
        for (const r of decl.requires) collectQualifiedTypeRefsFromExpr(r, refs, qualifiedNames);
        collectPreEffectsCrossRefs(decl.preEffects, refs, qualifiedNames);
        if (decl.returnExpr !== undefined) collectQualifiedTypeRefsFromExpr(decl.returnExpr, refs, qualifiedNames);
        break;
      case 'ActionDecl':
        for (const p of decl.params) collectQualifiedTypeRefsFromTypeExpr(p.type, refs);
        if (decl.returnType !== undefined) collectQualifiedTypeRefsFromTypeExpr(decl.returnType, refs);
        if (decl.errorType !== undefined) collectQualifiedTypeRefsFromTypeExpr(decl.errorType, refs);
        for (const r of decl.requires) collectQualifiedTypeRefsFromExpr(r, refs, qualifiedNames);
        collectPreEffectsCrossRefs(decl.preEffects, refs, qualifiedNames);
        collectQualifiedTypeRefsFromEffects(decl.effects, refs, qualifiedNames);
        if (decl.returnExpr !== undefined) collectQualifiedTypeRefsFromExpr(decl.returnExpr, refs, qualifiedNames);
        break;
      case 'LawDecl':
        for (const q of decl.quantifiers) {
          if (q.kind === 'vars' && q.domain.kind === 'type') collectQualifiedTypeRefsFromTypeExpr(q.domain.type, refs);
          if (q.kind === 'step' && q.stepParams !== undefined) {
            for (const sp of q.stepParams) if (sp.type !== undefined) collectQualifiedTypeRefsFromTypeExpr(sp.type, refs);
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
        for (const ax of decl.axes)
          if (ax.segments.length >= 2) {
            qualifiedNames.push(ax);
            sweepAxes.push(ax);
          }
        for (const sk of decl.skips)
          for (const ax of sk.axes)
            if (ax.segments.length >= 2) {
              qualifiedNames.push(ax);
              sweepAxes.push(ax);
            }
        collectQualifiedTypeRefsFromExpr(decl.expectExpr, refs, qualifiedNames);
        break;
      case 'ExampleDecl':
        for (const g of decl.givens) {
          if (g.kind === 'typed') {
            if (g.typeRef.area !== undefined) refs.push(g.typeRef);
            if (g.fields !== undefined) for (const f of g.fields) collectQualifiedTypeRefsFromExpr(f.value, refs, qualifiedNames);
          } else if (g.kind === 'state') {
            collectQualifiedTypeRefsFromExpr(g.value, refs, qualifiedNames);
          } else if (g.value.kind === 'CreateExpr') {
            collectQualifiedTypeRefsFromCreateExpr(g.value, refs, qualifiedNames, true);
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
      case 'SectionDecl':
      case 'ProseDecl':
      default:
        break;
    }
  }
  return { refs, qualifiedNames, sweepTargets, sweepAxes };
}
