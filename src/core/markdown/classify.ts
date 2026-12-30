/**
 * Pure semantic classifier separating domain declarations from internal host-binding
 * test-harness types and conformance laws, and indexing cited decision IDs.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` / `targets/` imports).
 */

import type {
  AtomDecl,
  Decl,
  EffectStmt,
  EnumDecl,
  Expr,
  LatticeDecl,
  LawDecl,
  PreEffectStmt,
  RecordDecl,
  StringNode,
  TypeDecl,
  TypeExpr,
} from '../ast.ts';
import type { AreaEnv } from '../env.ts';
import { compareCodePoints } from '../tokens.ts';
import type { MdDecisionCitation, MdLawRole, MdPolicy, MdTypeLayout } from './types.ts';

export type TypeDeclaration = EnumDecl | LatticeDecl | RecordDecl | TypeDecl | AtomDecl;

export interface AreaClassification {
  readonly internalBindsFns: ReadonlySet<string>;
  readonly lawRoles: ReadonlyMap<LawDecl, MdLawRole>;
  readonly lawBoundCalls: ReadonlyMap<LawDecl, readonly string[]>;
  readonly typeLayouts: ReadonlyMap<TypeDeclaration, MdTypeLayout>;
  readonly citations: readonly MdDecisionCitation[];
}

function isTypeDecl(d: Decl): d is TypeDeclaration {
  return (
    d.kind === 'EnumDecl' ||
    d.kind === 'LatticeDecl' ||
    d.kind === 'RecordDecl' ||
    d.kind === 'TypeDecl' ||
    d.kind === 'AtomDecl'
  );
}

function collectTypeNamesFromTypeExpr(te: TypeExpr | undefined, out: Set<string>): void {
  if (te === undefined) return;
  if (te.kind === 'tuple') {
    for (const e of te.elems) collectTypeNamesFromTypeExpr(e, out);
  } else if (te.kind === 'inline_record') {
    for (const f of te.fields) collectTypeNamesFromTypeExpr(f.type, out);
  } else if (te.kind === 'inline_subset') {
    if (te.enumRef.area === undefined) out.add(te.enumRef.name.name);
  } else {
    if (te.ref.area === undefined) out.add(te.ref.name.name);
    for (const a of te.typeArgs) collectTypeNamesFromTypeExpr(a, out);
    if (te.bounds !== undefined) {
      for (const b of te.bounds) collectExprRefs(b.value, out, undefined);
    }
    if (te.decimalParams !== undefined) {
      for (const dp of te.decimalParams) collectExprRefs(dp, out, undefined);
    }
  }
}

function collectExprRefs(expr: Expr | undefined, typeOut: Set<string> | undefined, callOut: Set<string> | undefined): void {
  if (expr === undefined) return;
  switch (expr.kind) {
    case 'ref':
      if (expr.name.segments.length === 1 && typeOut !== undefined) typeOut.add(expr.name.segments[0]!.name);
      break;
    case 'call':
      if (expr.callee.kind === 'ref' && expr.callee.name.segments.length === 1 && callOut !== undefined) {
        callOut.add(expr.callee.name.segments[0]!.name);
      }
      collectExprRefs(expr.callee, typeOut, callOut);
      for (const a of expr.args) collectExprRefs(a, typeOut, callOut);
      break;
    case 'builtin':
      for (const a of expr.args) collectExprRefs(a, typeOut, callOut);
      break;
    case 'binary':
      collectExprRefs(expr.left, typeOut, callOut);
      collectExprRefs(expr.right, typeOut, callOut);
      break;
    case 'unary':
      collectExprRefs(expr.operand, typeOut, callOut);
      break;
    case 'paren':
    case 'labeled':
    case 'field':
    case 'tuple_proj':
      collectExprRefs(expr.kind === 'paren' ? expr.inner : expr.kind === 'labeled' ? expr.expr : expr.target, typeOut, callOut);
      break;
    case 'if':
      collectExprRefs(expr.cond, typeOut, callOut);
      collectExprRefs(expr.thenExpr, typeOut, callOut);
      collectExprRefs(expr.elseExpr, typeOut, callOut);
      break;
    case 'let':
      if (typeOut !== undefined) collectTypeNamesFromTypeExpr(expr.type, typeOut);
      collectExprRefs(expr.value, typeOut, callOut);
      collectExprRefs(expr.body, typeOut, callOut);
      break;
    case 'match':
      collectExprRefs(expr.scrutinee, typeOut, callOut);
      for (const arm of expr.arms) collectExprRefs(arm.expr, typeOut, callOut);
      break;
    case 'lambda':
      for (const p of expr.params) {
        if (typeOut !== undefined) collectTypeNamesFromTypeExpr(p.type, typeOut);
      }
      collectExprRefs(expr.body, typeOut, callOut);
      break;
    case 'quantified':
      collectExprRefs(expr.iter, typeOut, callOut);
      collectExprRefs(expr.body, typeOut, callOut);
      break;
    case 'record_lit':
      if (expr.typeRef !== undefined && expr.typeRef.area === undefined && typeOut !== undefined) typeOut.add(expr.typeRef.name.name);
      if (expr.typeArgs !== undefined && typeOut !== undefined) {
        for (const ta of expr.typeArgs) collectTypeNamesFromTypeExpr(ta, typeOut);
      }
      for (const f of expr.fields) collectExprRefs(f.value, typeOut, callOut);
      break;
    case 'named_variant_lit':
      if (expr.name.segments.length === 1 && typeOut !== undefined) typeOut.add(expr.name.segments[0]!.name);
      for (const f of expr.fields) collectExprRefs(f.value, typeOut, callOut);
      break;
    case 'with':
      collectExprRefs(expr.target, typeOut, callOut);
      for (const f of expr.fields) collectExprRefs(f.value, typeOut, callOut);
      break;
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      for (const e of expr.elements) collectExprRefs(e, typeOut, callOut);
      break;
    case 'map_of':
      for (const en of expr.entries) {
        collectExprRefs(en.key, typeOut, callOut);
        collectExprRefs(en.value, typeOut, callOut);
      }
      if (expr.comp !== undefined) {
        collectExprRefs(expr.comp.key, typeOut, callOut);
        collectExprRefs(expr.comp.value, typeOut, callOut);
        collectExprRefs(expr.comp.iter, typeOut, callOut);
        collectExprRefs(expr.comp.where, typeOut, callOut);
      }
      break;
    case 'set_comp':
    case 'list_comp':
      collectExprRefs(expr.expr, typeOut, callOut);
      collectExprRefs(expr.iter, typeOut, callOut);
      collectExprRefs(expr.where, typeOut, callOut);
      break;
    case 'closure':
      collectExprRefs(expr.roots, typeOut, callOut);
      collectExprRefs(expr.step, typeOut, callOut);
      break;
    case 'terminal':
      collectExprRefs(expr.start, typeOut, callOut);
      collectExprRefs(expr.step, typeOut, callOut);
      break;
    case 'join_over':
      collectExprRefs(expr.iter, typeOut, callOut);
      collectExprRefs(expr.body, typeOut, callOut);
      break;
    default:
      break;
  }
}

function collectPreEffectRefs(stmts: readonly PreEffectStmt[], typeOut: Set<string>): void {
  for (const st of stmts) {
    if (st.kind === 'let') {
      collectTypeNamesFromTypeExpr(st.stmt.type, typeOut);
      const val = st.stmt.value;
      if (val.kind === 'CreateExpr') {
        if (val.entityRef.area === undefined) typeOut.add(val.entityRef.name.name);
        for (const f of val.fields) collectExprRefs(f.value, typeOut, undefined);
        collectExprRefs(val.when, typeOut, undefined);
      } else if (val.kind === 'CreateEachExpr') {
        if (val.entityRef.area === undefined) typeOut.add(val.entityRef.name.name);
        collectExprRefs(val.iter, typeOut, undefined);
        for (const f of val.fields) collectExprRefs(f.value, typeOut, undefined);
      } else if (val.kind === 'ChooseExpr') {
        if (val.domain.kind === 'type') collectTypeNamesFromTypeExpr(val.domain.type, typeOut);
        else collectExprRefs(val.domain.expr, typeOut, undefined);
        collectExprRefs(val.where, typeOut, undefined);
      } else {
        collectExprRefs(val, typeOut, undefined);
      }
    } else if (st.kind === 'refuse') {
      collectExprRefs(st.clause.condition, typeOut, undefined);
      collectExprRefs(st.clause.errorExpr, typeOut, undefined);
    } else {
      for (const a of st.args) collectExprRefs(a, typeOut, undefined);
    }
  }
}

function collectEffectRefs(stmts: readonly EffectStmt[], typeOut: Set<string>): void {
  for (const eff of stmts) {
    if (eff.kind === 'assign') collectExprRefs(eff.value, typeOut, undefined);
    else if (eff.kind === 'effect_call') {
      for (const a of eff.args) collectExprRefs(a, typeOut, undefined);
    } else if (eff.kind === 'if') {
      collectExprRefs(eff.condition, typeOut, undefined);
      collectEffectRefs(eff.thenEffects, typeOut);
      if (eff.elseEffects !== undefined) collectEffectRefs(eff.elseEffects, typeOut);
    } else if (eff.kind === 'for_each') {
      if (eff.entityRef.area === undefined) typeOut.add(eff.entityRef.name.name);
      collectExprRefs(eff.where, typeOut, undefined);
      collectEffectRefs(eff.effects, typeOut);
    } else if (eff.kind === 'for_each_in') {
      collectExprRefs(eff.iter, typeOut, undefined);
      collectEffectRefs(eff.effects, typeOut);
    } else if (eff.kind === 'ghost_block') {
      collectEffectRefs(eff.effects, typeOut);
    }
  }
}

function collectTypeDeclRefs(decl: TypeDeclaration, out: Set<string>): void {
  if (decl.kind === 'RecordDecl') {
    for (const m of decl.mixins ?? []) collectTypeNamesFromTypeExpr(m.target, out);
    for (const f of decl.fields) collectTypeNamesFromTypeExpr(f.type, out);
    if (decl.restField !== undefined) collectTypeNamesFromTypeExpr(decl.restField.type, out);
    collectExprRefs(decl.where, out, undefined);
  } else if (decl.kind === 'TypeDecl') {
    if (decl.def.kind === 'alias') {
      collectTypeNamesFromTypeExpr(decl.def.base, out);
      collectExprRefs(decl.def.where, out, undefined);
    } else if (decl.def.kind === 'union') {
      for (const v of decl.def.variants) {
        for (const m of v.mixins ?? []) collectTypeNamesFromTypeExpr(m.target, out);
        for (const p of v.payload) collectTypeNamesFromTypeExpr(p, out);
        for (const nf of v.namedFields ?? []) {
          collectTypeNamesFromTypeExpr(nf.type, out);
          collectExprRefs(nf.defaultValue, out, undefined);
        }
      }
    }
  } else if (decl.kind === 'AtomDecl') {
    for (const f of decl.fields) collectTypeNamesFromTypeExpr(f.type, out);
  }
}

function pushCitations(
  out: MdDecisionCitation[],
  decisions: readonly StringNode[] | undefined,
  construct: string,
  declaration: string,
  because: StringNode | undefined,
): void {
  if (decisions === undefined || decisions.length === 0) return;
  const rationale = because?.value.trim().replace(/\s+/g, ' ') ?? '';
  for (const d of decisions) {
    const id = d.value.trim();
    if (id.length > 0) out.push({ decisionId: id, construct, declaration, rationale });
  }
}

function propagateTypeRefs(target: Set<string>, typeByName: ReadonlyMap<string, TypeDeclaration>): void {
  const queue = [...target];
  while (queue.length > 0) {
    const name = queue.pop()!;
    const td = typeByName.get(name);
    if (td === undefined) continue;
    const refs = new Set<string>();
    collectTypeDeclRefs(td, refs);
    for (const r of refs) {
      if (!target.has(r)) {
        target.add(r);
        queue.push(r);
      }
    }
  }
}

/** Classifies law roles, type layouts, and decision traceability citations for an area. */
export function classifyAreaDecls(area: AreaEnv, orderedDecls: readonly Decl[], policy: MdPolicy): AreaClassification {
  const externFnNames = new Set<string>();
  for (const d of orderedDecls) {
    if (d.kind === 'ExternFnDecl') externFnNames.add(d.name.name);
  }
  const internalBindsFns = new Set<string>();
  for (const cl of area.header.clauses) {
    if (cl.kind === 'binds_fn' && !externFnNames.has(cl.name.name)) {
      internalBindsFns.add(cl.name.name);
    }
  }

  const lawRoles = new Map<LawDecl, MdLawRole>();
  const lawBoundCalls = new Map<LawDecl, readonly string[]>();
  const domainTypeRefs = new Set<string>();
  const harnessTypeRefs = new Set<string>();
  const citations: MdDecisionCitation[] = [];

  for (const cl of area.header.clauses) {
    if (cl.kind === 'binds_schema' && cl.target.area === undefined) {
      harnessTypeRefs.add(cl.target.name.name);
    } else if (cl.kind === 'binds_fn' && !externFnNames.has(cl.name.name) && cl.sig !== undefined) {
      for (const p of cl.sig.params) collectTypeNamesFromTypeExpr(p.type, harnessTypeRefs);
      collectTypeNamesFromTypeExpr(cl.sig.returnType, harnessTypeRefs);
    }
  }

  for (const decl of orderedDecls) {
    if (decl.kind === 'LawDecl') {
      const calls = new Set<string>();
      const localTypeRefs = new Set<string>();
      for (const q of decl.quantifiers) {
        if (q.kind === 'step') {
          for (const sp of q.stepParams ?? []) collectTypeNamesFromTypeExpr(sp.type, localTypeRefs);
        } else if (q.domain.kind === 'type') {
          collectTypeNamesFromTypeExpr(q.domain.type, localTypeRefs);
        } else if (q.domain.kind === 'permutation') {
          collectExprRefs(q.domain.expr, localTypeRefs, calls);
        }
      }
      collectExprRefs(decl.where, localTypeRefs, calls);
      collectExprRefs(decl.body, localTypeRefs, calls);
      const matchedBinds = [...calls].filter(c => internalBindsFns.has(c)).sort(compareCodePoints);
      const role = policy.classifyLawRole(
        decl.mode === 'pure',
        decl.quantifiers.some(q => q.kind === 'step'),
        matchedBinds.length > 0,
      );
      lawRoles.set(decl, role);
      if (matchedBinds.length > 0) lawBoundCalls.set(decl, matchedBinds);
      const targetSet = role === 'md_law_host_conformance' ? harnessTypeRefs : domainTypeRefs;
      for (const t of localTypeRefs) targetSet.add(t);
      pushCitations(citations, decl.decisions, 'law', decl.name.name, decl.because);
      continue;
    }

    switch (decl.kind) {
      case 'ConstDecl':
        collectTypeNamesFromTypeExpr(decl.type, domainTypeRefs);
        collectExprRefs(decl.value, domainTypeRefs, undefined);
        break;
      case 'StateDecl':
        for (const f of decl.fields) {
          collectTypeNamesFromTypeExpr(f.type, domainTypeRefs);
          collectExprRefs(f.init, domainTypeRefs, undefined);
        }
        break;
      case 'MixinDecl':
        for (const m of decl.mixins ?? []) collectTypeNamesFromTypeExpr(m.target, domainTypeRefs);
        for (const f of decl.fields) {
          collectTypeNamesFromTypeExpr(f.type, domainTypeRefs);
          collectExprRefs(f.defaultValue, domainTypeRefs, undefined);
        }
        break;
      case 'EntityDecl':
        for (const m of decl.mixins ?? []) collectTypeNamesFromTypeExpr(m.target, domainTypeRefs);
        for (const f of [...(decl.keys ?? []), ...decl.fields]) {
          collectTypeNamesFromTypeExpr(f.type, domainTypeRefs);
          collectExprRefs(f.defaultValue, domainTypeRefs, undefined);
        }
        break;
      case 'GridDecl':
        for (const p of decl.params) collectTypeNamesFromTypeExpr(p.type, domainTypeRefs);
        collectTypeNamesFromTypeExpr(decl.returnType, domainTypeRefs);
        for (const s of decl.skips) {
          collectExprRefs(s.condition, domainTypeRefs, undefined);
          pushCitations(citations, s.decisions, 'skip', decl.name.name, s.because);
        }
        for (const r of decl.rows) {
          if (r.outcome.kind === 'expr') collectExprRefs(r.outcome.expr, domainTypeRefs, undefined);
        }
        pushCitations(citations, decl.decisions, 'grid', decl.name.name, decl.because);
        break;
      case 'RuleDecl':
        for (const p of decl.params) collectTypeNamesFromTypeExpr(p.type, domainTypeRefs);
        collectTypeNamesFromTypeExpr(decl.returnType, domainTypeRefs);
        if (decl.body.kind === 'expr') collectExprRefs(decl.body.expr, domainTypeRefs, undefined);
        else {
          for (const s of decl.body.skips) {
            collectExprRefs(s.condition, domainTypeRefs, undefined);
            pushCitations(citations, s.decisions, 'skip', decl.name.name, s.because);
          }
          for (const w of decl.body.whens) {
            collectExprRefs(w.condition, domainTypeRefs, undefined);
            if (w.outcome.kind === 'expr') collectExprRefs(w.outcome.expr, domainTypeRefs, undefined);
          }
          if (decl.body.otherwise?.kind === 'expr') collectExprRefs(decl.body.otherwise.expr, domainTypeRefs, undefined);
        }
        pushCitations(citations, decl.decisions, 'rule', decl.name.name, decl.because);
        break;
      case 'CheckDecl':
        for (const p of decl.params) collectTypeNamesFromTypeExpr(p.type, domainTypeRefs);
        collectTypeNamesFromTypeExpr(decl.errorType, domainTypeRefs);
        collectPreEffectRefs(decl.preEffects, domainTypeRefs);
        pushCitations(citations, decl.decisions, 'check', decl.name.name, decl.because);
        break;
      case 'EffectDecl':
        for (const p of decl.params) collectTypeNamesFromTypeExpr(p.type, domainTypeRefs);
        collectEffectRefs(decl.effects, domainTypeRefs);
        pushCitations(citations, decl.decisions, 'effect', decl.name.name, decl.because);
        break;
      case 'QueryDecl':
      case 'ActionDecl':
        for (const p of decl.params) collectTypeNamesFromTypeExpr(p.type, domainTypeRefs);
        collectTypeNamesFromTypeExpr(decl.returnType, domainTypeRefs);
        collectTypeNamesFromTypeExpr(decl.errorType, domainTypeRefs);
        for (const r of decl.requires) collectExprRefs(r, domainTypeRefs, undefined);
        collectPreEffectRefs(decl.preEffects, domainTypeRefs);
        if (decl.kind === 'ActionDecl') collectEffectRefs(decl.effects, domainTypeRefs);
        collectExprRefs(decl.returnExpr, domainTypeRefs, undefined);
        pushCitations(citations, decl.decisions, decl.kind === 'ActionDecl' ? 'action' : 'query', decl.name.name, decl.because);
        break;
      case 'ViewDecl':
        if (decl.source.area === undefined) domainTypeRefs.add(decl.source.name.name);
        for (const p of decl.params) collectTypeNamesFromTypeExpr(p.type, domainTypeRefs);
        for (const cl of decl.clauses) {
          if (cl.kind === 'redact') {
            collectTypeNamesFromTypeExpr(cl.outType, domainTypeRefs);
            collectExprRefs(cl.whenExpr, domainTypeRefs, undefined);
            collectExprRefs(cl.thenExpr, domainTypeRefs, undefined);
            collectExprRefs(cl.elseExpr, domainTypeRefs, undefined);
          } else if (cl.kind === 'compute') {
            collectTypeNamesFromTypeExpr(cl.type, domainTypeRefs);
            collectExprRefs(cl.expr, domainTypeRefs, undefined);
          }
        }
        pushCitations(citations, decl.decisions, 'view', decl.name.name, decl.because);
        break;
      case 'PortDecl':
        for (const op of decl.ops) {
          for (const p of op.params) collectTypeNamesFromTypeExpr(p.type, domainTypeRefs);
          collectTypeNamesFromTypeExpr(op.returnType, domainTypeRefs);
          for (const c of op.contracts) collectExprRefs(c.expr, domainTypeRefs, undefined);
          pushCitations(citations, op.decisions, 'port_op', `${decl.name.name}.${op.name.name}`, op.because);
        }
        pushCitations(citations, decl.decisions, 'port', decl.name.name, decl.because);
        break;
      case 'ExternFnDecl':
        for (const p of decl.params) collectTypeNamesFromTypeExpr(p.type, domainTypeRefs);
        collectTypeNamesFromTypeExpr(decl.returnType, domainTypeRefs);
        for (const c of decl.contracts) collectExprRefs(c.expr, domainTypeRefs, undefined);
        pushCitations(citations, decl.decisions, 'extern_fn', decl.name.name, decl.because);
        break;
      case 'AssumeDecl':
      case 'InvariantDecl':
        collectExprRefs(decl.expr, domainTypeRefs, undefined);
        pushCitations(citations, decl.decisions, decl.kind === 'AssumeDecl' ? 'assume' : 'invariant', decl.name.name, decl.because);
        break;
      case 'SweepDecl':
        for (const sk of decl.skips) pushCitations(citations, sk.decisions, 'skip', decl.name.name, sk.because);
        collectExprRefs(decl.expectExpr, domainTypeRefs, undefined);
        pushCitations(citations, decl.decisions, 'sweep', decl.name.name, decl.because);
        break;
      case 'ExampleDecl':
        for (const g of decl.givens) {
          if (g.kind === 'typed' && g.typeRef.area === undefined) harnessTypeRefs.add(g.typeRef.name.name);
          else if (g.kind === 'assigned') {
            if (g.value.kind === 'CreateExpr') {
              if (g.value.entityRef.area === undefined) harnessTypeRefs.add(g.value.entityRef.name.name);
              for (const f of g.value.fields) collectExprRefs(f.value, harnessTypeRefs, undefined);
            } else collectExprRefs(g.value, harnessTypeRefs, undefined);
          } else if (g.kind === 'state') {
            collectExprRefs(g.value, harnessTypeRefs, undefined);
          } else if (g.kind === 'given_fn') {
            for (const a of g.args) collectExprRefs(a, harnessTypeRefs, undefined);
            collectExprRefs(g.value, harnessTypeRefs, undefined);
          }
        }
        for (const st of decl.stmts) {
          if (st.kind === 'let') {
            collectTypeNamesFromTypeExpr(st.type, harnessTypeRefs);
            collectExprRefs(st.value, harnessTypeRefs, undefined);
          } else if (st.kind === 'step') {
            for (const a of st.args) collectExprRefs(a, harnessTypeRefs, undefined);
          } else collectExprRefs(st.expr, harnessTypeRefs, undefined);
        }
        pushCitations(citations, decl.decisions, 'example', decl.name.value, decl.because);
        break;
      default:
        break;
    }
  }

  // Fixpoint: transitively close type references for both domain and harness sets.
  const typeByName = new Map<string, TypeDeclaration>();
  for (const decl of orderedDecls) {
    if (isTypeDecl(decl)) {
      typeByName.set(decl.name.name, decl);
      if (decl.isPub === true) domainTypeRefs.add(decl.name.name);
    }
  }
  propagateTypeRefs(domainTypeRefs, typeByName);
  propagateTypeRefs(harnessTypeRefs, typeByName);

  const typeLayouts = new Map<TypeDeclaration, MdTypeLayout>();
  for (const decl of orderedDecls) {
    if (!isTypeDecl(decl)) continue;
    const isComposite = decl.kind === 'RecordDecl' || (decl.kind === 'TypeDecl' && decl.def.kind === 'union');
    const isPub = decl.isPub === true;
    typeLayouts.set(
      decl,
      policy.classifyTypeLayout(isComposite, isPub, domainTypeRefs.has(decl.name.name), harnessTypeRefs.has(decl.name.name)),
    );
  }

  citations.sort(
    (a, b) =>
      compareCodePoints(a.decisionId, b.decisionId) ||
      compareCodePoints(a.construct, b.construct) ||
      compareCodePoints(a.declaration, b.declaration) ||
      compareCodePoints(a.rationale, b.rationale),
  );

  return { internalBindsFns, lawRoles, lawBoundCalls, typeLayouts, citations };
}
