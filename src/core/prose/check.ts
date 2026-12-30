import type { CreateExpr, Decl, ExampleDecl, Expr, Pattern, ProseDecl, TypeExpr } from '../ast.ts';
import { classifyProseRefAccess } from '../canon_guardrails.rules.canon.ts';
import type { ProseAudience, ProseRefTargetKind } from '../canon_guardrails.types.canon.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env-state.ts';
import { parseProseReferences, type ProseReference } from './refs.ts';

function isDeclPub(decl: Decl | { readonly kind: string; readonly isPub?: boolean }): boolean {
  return 'isPub' in decl && decl.isPub === true;
}

function isCallablePub(entry: CallableEntry): boolean {
  if ('isPub' in entry && entry.isPub === true) return true;
  if ('decl' in entry && isDeclPub(entry.decl)) return true;
  return false;
}

function isAreaVisible(sourceArea: AreaEnv, targetAreaName: string): boolean {
  if (sourceArea.areaName === targetAreaName) return true;
  if (sourceArea.readsAreas.has(targetAreaName) || sourceArea.transitiveReadsAreas.has(targetAreaName)) return true;
  return sourceArea.spec.uses.some(u => u.area.name === targetAreaName);
}

function findPortDecl(area: AreaEnv, name: string): Extract<Decl, { kind: 'PortDecl' }> | undefined {
  return area.spec.decls.find((d): d is Extract<Decl, { kind: 'PortDecl' }> => d.kind === 'PortDecl' && d.name.name === name);
}

function findExampleDecl(area: AreaEnv, title: string): ExampleDecl | undefined {
  return area.spec.decls.find((d): d is ExampleDecl => d.kind === 'ExampleDecl' && d.name.value === title);
}

function classifyMemberInArea(owner: string, member: string, area: AreaEnv): ProseRefTargetKind | undefined {
  if (owner === 'state') {
    const sf = area.stateFields.get(member);
    if (sf === undefined) return undefined;
    return sf.isGhost === true ? 'pref_ghost_symbol' : 'pref_private_symbol';
  }

  const viewInfo = area.views?.get(owner);
  if (viewInfo !== undefined) {
    for (const cl of viewInfo.decl.clauses) {
      if (cl.kind === 'drop' && cl.field.name === member) return 'pref_dropped_view_field';
      if (cl.kind === 'keep' && (cl.field.name === member || cl.wireAlias?.name === member)) {
        return viewInfo.isPub ? 'pref_pub_symbol' : 'pref_private_symbol';
      }
      if (cl.kind === 'redact' && cl.field.name === member) {
        return viewInfo.isPub ? 'pref_pub_symbol' : 'pref_private_symbol';
      }
      if (cl.kind === 'compute' && cl.name.name === member) {
        return viewInfo.isPub ? 'pref_pub_symbol' : 'pref_private_symbol';
      }
    }
    return undefined;
  }

  const portDecl = findPortDecl(area, owner);
  if (portDecl !== undefined) {
    return portDecl.ops.some(op => op.name.name === member)
      ? portDecl.isPub === true
        ? 'pref_pub_symbol'
        : 'pref_private_symbol'
      : undefined;
  }

  const mixinInfo = area.mixins?.get(owner);
  if (mixinInfo !== undefined) {
    const fDecl = mixinInfo.decl.fields.find(f => f.name.name === member);
    const fSem = mixinInfo.fields.get(member);
    if (fDecl !== undefined || fSem !== undefined) {
      if (fDecl?.isGhost === true || fSem?.isGhost === true) return 'pref_ghost_symbol';
      return mixinInfo.isPub ? 'pref_pub_symbol' : 'pref_private_symbol';
    }
    return undefined;
  }

  const typeEntry = area.types.get(owner);
  if (typeEntry !== undefined) {
    const pub = isDeclPub(typeEntry.decl);
    const d = typeEntry.decl;
    if (d.kind === 'RecordDecl') {
      const fDecl = d.fields.find(f => f.name.name === member);
      const fSem = typeEntry.semType.kind === 'record' ? typeEntry.semType.fields.get(member) : undefined;
      if (fDecl !== undefined || fSem !== undefined) {
        return pub ? 'pref_pub_symbol' : 'pref_private_symbol';
      }
    } else if (d.kind === 'EntityDecl') {
      const fDecl = d.fields.find(f => f.name.name === member);
      const fSem = typeEntry.semType.kind === 'entity' ? typeEntry.semType.fields.get(member) : undefined;
      if (fDecl !== undefined || fSem !== undefined) {
        if (fDecl?.isGhost === true || fSem?.isGhost === true) return 'pref_ghost_symbol';
        return pub ? 'pref_pub_symbol' : 'pref_private_symbol';
      }
    } else if (d.kind === 'AtomDecl') {
      if (d.fields.some(f => f.name.name === member)) return pub ? 'pref_pub_symbol' : 'pref_private_symbol';
    } else if (d.kind === 'EnumDecl') {
      if (d.variants.some(v => v.name === member)) return pub ? 'pref_pub_symbol' : 'pref_private_symbol';
    } else if (d.kind === 'TypeDecl' && d.def.kind === 'union') {
      if (d.def.variants.some(v => v.name.name === member)) return pub ? 'pref_pub_symbol' : 'pref_private_symbol';
    } else if (d.kind === 'LatticeDecl') {
      if (d.rungs.some(r => r.name === member)) {
        return pub ? 'pref_pub_symbol' : 'pref_private_symbol';
      }
    }
  }

  return undefined;
}

function classifySymbolInArea(name: string, area: AreaEnv): ProseRefTargetKind | undefined {
  const c = area.consts?.get(name);
  if (c !== undefined) return c.isPub ? 'pref_pub_const' : 'pref_private_symbol';

  const v = area.views?.get(name);
  if (v !== undefined) return v.isPub ? 'pref_pub_symbol' : 'pref_private_symbol';

  const m = area.mixins?.get(name);
  if (m !== undefined) return m.isPub ? 'pref_pub_symbol' : 'pref_private_symbol';

  const p = findPortDecl(area, name);
  if (p !== undefined) return p.isPub === true ? 'pref_pub_symbol' : 'pref_private_symbol';

  const t = area.types.get(name);
  if (t !== undefined) return isDeclPub(t.decl) ? 'pref_pub_symbol' : 'pref_private_symbol';

  const fn = area.callables.get(name);
  if (fn !== undefined) {
    if (fn.kind === 'rule' && fn.isGhost === true) return 'pref_ghost_symbol';
    return isCallablePub(fn) ? 'pref_pub_symbol' : 'pref_private_symbol';
  }

  const wf = area.workflows?.get(name);
  if (wf !== undefined) return wf.isPub === true ? 'pref_pub_symbol' : 'pref_private_symbol';

  const inv = area.spec.decls.find(d => d.kind === 'InvariantDecl' && d.name.name === name);
  if (inv !== undefined) return 'pref_private_symbol';

  if (name === 'state' && area.stateFields.size > 0) return 'pref_private_symbol';

  return undefined;
}

interface ExampleTaint {
  ghost: boolean;
  priv: boolean;
}

function markFromTarget(taint: ExampleTaint, kind: ProseRefTargetKind | undefined): void {
  if (kind === 'pref_ghost_symbol' || kind === 'pref_ghost_example') taint.ghost = true;
  else if (kind === 'pref_private_symbol' || kind === 'pref_dropped_view_field' || kind === 'pref_private_example') taint.priv = true;
}

function scanTypeExpr(te: TypeExpr, area: AreaEnv, program: ProgramEnv, taint: ExampleTaint): void {
  switch (te.kind) {
    case 'named': {
      const targetArea = te.ref.area !== undefined ? program.areas.get(te.ref.area.name) : area;
      if (targetArea !== undefined) {
        const entry = targetArea.types.get(te.ref.name.name);
        if (entry !== undefined && !isDeclPub(entry.decl)) taint.priv = true;
      }
      for (const a of te.typeArgs) scanTypeExpr(a, area, program, taint);
      break;
    }
    case 'inline_record':
      for (const f of te.fields) scanTypeExpr(f.type, area, program, taint);
      break;
    case 'inline_subset': {
      const targetArea = te.enumRef.area !== undefined ? program.areas.get(te.enumRef.area.name) : area;
      if (targetArea !== undefined) {
        const entry = targetArea.types.get(te.enumRef.name.name);
        if (entry !== undefined && !isDeclPub(entry.decl)) taint.priv = true;
      }
      break;
    }
    case 'tuple':
      for (const el of te.elems) scanTypeExpr(el, area, program, taint);
      break;
  }
}

interface LocalEntityType {
  readonly area: AreaEnv;
  readonly typeName: string;
}

function scanCreateExpr(
  expr: CreateExpr,
  area: AreaEnv,
  program: ProgramEnv,
  locals: ReadonlySet<string>,
  localTypes: ReadonlyMap<string, LocalEntityType>,
  taint: ExampleTaint,
): void {
  const targetArea = expr.entityRef.area !== undefined ? program.areas.get(expr.entityRef.area.name) : area;
  if (targetArea !== undefined) {
    markFromTarget(taint, classifySymbolInArea(expr.entityRef.name.name, targetArea));
    for (const f of expr.fields) {
      markFromTarget(taint, classifyMemberInArea(expr.entityRef.name.name, f.name.name, targetArea));
      scanExpr(f.value, area, program, locals, localTypes, taint);
    }
  }
  if (expr.when !== undefined) scanExpr(expr.when, area, program, locals, localTypes, taint);
}

function scanPattern(
  pat: Pattern,
  area: AreaEnv,
  program: ProgramEnv,
  locals: ReadonlySet<string>,
  binders: Set<string>,
  taint: ExampleTaint,
): void {
  switch (pat.kind) {
    case 'any_of':
      for (const item of pat.items) scanPattern(item, area, program, locals, binders, taint);
      break;
    case 'in_subset': {
      const targetArea = pat.subset.area !== undefined ? program.areas.get(pat.subset.area.name) : area;
      if (targetArea !== undefined) markFromTarget(taint, classifySymbolInArea(pat.subset.name.name, targetArea));
      break;
    }
    case 'paren':
    case 'some':
    case 'ok':
    case 'err':
      scanPattern(pat.inner, area, program, locals, binders, taint);
      break;
    case 'binder':
      binders.add(pat.name.name);
      if (pat.subset !== undefined) {
        const targetArea = pat.subset.area !== undefined ? program.areas.get(pat.subset.area.name) : area;
        if (targetArea !== undefined) markFromTarget(taint, classifySymbolInArea(pat.subset.name.name, targetArea));
      }
      break;
    case 'tuple':
      for (const el of pat.elements) scanPattern(el, area, program, locals, binders, taint);
      break;
    case 'record': {
      const targetArea = pat.typeRef.area !== undefined ? program.areas.get(pat.typeRef.area.name) : area;
      if (targetArea !== undefined) markFromTarget(taint, classifySymbolInArea(pat.typeRef.name.name, targetArea));
      for (const f of pat.fields) {
        if (targetArea !== undefined) markFromTarget(taint, classifyMemberInArea(pat.typeRef.name.name, f.name.name, targetArea));
        scanPattern(f.pattern, area, program, locals, binders, taint);
      }
      break;
    }
    case 'variant':
      scanRefSymbol(pat.name, area, program, locals, taint);
      for (const a of pat.args) scanPattern(a, area, program, locals, binders, taint);
      for (const nf of pat.namedFields ?? []) scanPattern(nf.pattern, area, program, locals, binders, taint);
      break;
    default:
      break;
  }
}

function scanRefSymbol(name: { readonly segments: readonly { readonly name: string }[] }, area: AreaEnv, program: ProgramEnv, locals: ReadonlySet<string>, taint: ExampleTaint): void {
  if (name.segments.length === 1) {
    const seg = name.segments[0]!.name;
    if (locals.has(seg)) return;
    const sym = classifySymbolInArea(seg, area);
    if (sym !== undefined) {
      markFromTarget(taint, sym);
      return;
    }
    const ctors = area.constructors.get(seg);
    if (ctors !== undefined && ctors.length > 0) {
      const c = ctors[0]!;
      const parentName = c.kind === 'enum_member' ? c.enumName : c.kind === 'lattice_rung' ? c.latticeName : c.unionName;
      const parent = area.types.get(parentName);
      if (parent !== undefined && !isDeclPub(parent.decl)) taint.priv = true;
    }
  } else if (name.segments.length >= 2) {
    const head = name.segments[0]!.name;
    const second = name.segments[1]!.name;
    const targetArea = program.areas.get(head);
    if (targetArea !== undefined) {
      if (name.segments.length >= 3) {
        markFromTarget(taint, classifyMemberInArea(second, name.segments[2]!.name, targetArea));
      } else {
        markFromTarget(taint, classifySymbolInArea(second, targetArea));
      }
      return;
    }
    if (!locals.has(head)) {
      markFromTarget(taint, classifyMemberInArea(head, second, area));
    }
  }
}

function scanExpr(
  expr: Expr,
  area: AreaEnv,
  program: ProgramEnv,
  locals: ReadonlySet<string>,
  localTypes: ReadonlyMap<string, LocalEntityType>,
  taint: ExampleTaint,
): void {
  switch (expr.kind) {
    case 'state_field': {
      const targetArea = expr.area !== undefined ? program.areas.get(expr.area.name) : area;
      if (targetArea !== undefined) {
        markFromTarget(taint, classifyMemberInArea('state', expr.field.name, targetArea));
      }
      break;
    }
    case 'ref':
      scanRefSymbol(expr.name, area, program, locals, taint);
      break;
    case 'field': {
      scanExpr(expr.target, area, program, locals, localTypes, taint);
      if (expr.target.kind === 'ref' && expr.target.name.segments.length === 1) {
        const owner = expr.target.name.segments[0]!.name;
        if (!locals.has(owner)) {
          markFromTarget(taint, classifyMemberInArea(owner, expr.field.name, area));
        } else {
          const lt = localTypes.get(owner);
          if (lt !== undefined) {
            markFromTarget(taint, classifyMemberInArea(lt.typeName, expr.field.name, lt.area));
          }
        }
      }
      break;
    }
    case 'tuple_proj':
    case 'paren':
    case 'labeled':
      scanExpr(expr.kind === 'paren' ? expr.inner : expr.kind === 'labeled' ? expr.expr : expr.target, area, program, locals, localTypes, taint);
      break;
    case 'call':
      scanExpr(expr.callee, area, program, locals, localTypes, taint);
      for (const a of expr.args) scanExpr(a, area, program, locals, localTypes, taint);
      break;
    case 'builtin':
      for (const a of expr.args) scanExpr(a, area, program, locals, localTypes, taint);
      break;
    case 'binary':
      scanExpr(expr.left, area, program, locals, localTypes, taint);
      scanExpr(expr.right, area, program, locals, localTypes, taint);
      break;
    case 'unary':
      scanExpr(expr.operand, area, program, locals, localTypes, taint);
      break;
    case 'if':
      scanExpr(expr.cond, area, program, locals, localTypes, taint);
      scanExpr(expr.thenExpr, area, program, locals, localTypes, taint);
      scanExpr(expr.elseExpr, area, program, locals, localTypes, taint);
      break;
    case 'let': {
      if (expr.type !== undefined) scanTypeExpr(expr.type, area, program, taint);
      scanExpr(expr.value, area, program, locals, localTypes, taint);
      const next = new Set(locals);
      next.add(expr.name.name);
      scanExpr(expr.body, area, program, next, localTypes, taint);
      break;
    }
    case 'match':
      scanExpr(expr.scrutinee, area, program, locals, localTypes, taint);
      for (const arm of expr.arms) {
        const armBinders = new Set<string>();
        scanPattern(arm.pattern, area, program, locals, armBinders, taint);
        const next = armBinders.size > 0 ? new Set([...locals, ...armBinders]) : locals;
        scanExpr(arm.expr, area, program, next, localTypes, taint);
      }
      break;
    case 'quantified':
    case 'join_over': {
      scanExpr(expr.iter, area, program, locals, localTypes, taint);
      const next = new Set(locals);
      next.add(expr.item.name);
      scanExpr(expr.body, area, program, next, localTypes, taint);
      break;
    }
    case 'list_comp':
    case 'set_comp': {
      scanExpr(expr.iter, area, program, locals, localTypes, taint);
      const next = new Set(locals);
      next.add(expr.item.name);
      scanExpr(expr.expr, area, program, next, localTypes, taint);
      if (expr.where !== undefined) scanExpr(expr.where, area, program, next, localTypes, taint);
      break;
    }
    case 'closure': {
      scanExpr(expr.roots, area, program, locals, localTypes, taint);
      const next = new Set(locals);
      next.add(expr.item.name);
      scanExpr(expr.step, area, program, next, localTypes, taint);
      break;
    }
    case 'terminal': {
      scanExpr(expr.start, area, program, locals, localTypes, taint);
      const next = new Set(locals);
      next.add(expr.item.name);
      scanExpr(expr.step, area, program, next, localTypes, taint);
      break;
    }
    case 'lambda': {
      const next = new Set(locals);
      for (const p of expr.params) next.add(p.name.name);
      scanExpr(expr.body, area, program, next, localTypes, taint);
      break;
    }
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      for (const el of expr.elements) scanExpr(el, area, program, locals, localTypes, taint);
      break;
    case 'record_lit':
    case 'named_variant_lit':
    case 'with':
      if (expr.kind === 'with') scanExpr(expr.target, area, program, locals, localTypes, taint);
      if (expr.kind === 'named_variant_lit') scanRefSymbol(expr.name, area, program, locals, taint);
      if (expr.kind === 'record_lit' && expr.typeRef !== undefined) {
        const targetArea = expr.typeRef.area !== undefined ? program.areas.get(expr.typeRef.area.name) : area;
        if (targetArea !== undefined) markFromTarget(taint, classifySymbolInArea(expr.typeRef.name.name, targetArea));
      }
      for (const f of expr.fields) scanExpr(f.value, area, program, locals, localTypes, taint);
      break;
    case 'map_of':
      for (const e of expr.entries) {
        scanExpr(e.key, area, program, locals, localTypes, taint);
        scanExpr(e.value, area, program, locals, localTypes, taint);
      }
      if (expr.comp !== undefined) {
        scanExpr(expr.comp.iter, area, program, locals, localTypes, taint);
        const next = new Set(locals);
        next.add(expr.comp.item.name);
        scanExpr(expr.comp.key, area, program, next, localTypes, taint);
        scanExpr(expr.comp.value, area, program, next, localTypes, taint);
        if (expr.comp.where !== undefined) scanExpr(expr.comp.where, area, program, next, localTypes, taint);
      }
      break;
    default:
      break;
  }
}

function classifyExample(ex: ExampleDecl, area: AreaEnv, program: ProgramEnv): ProseRefTargetKind {
  const taint: ExampleTaint = { ghost: false, priv: false };
  const locals = new Set<string>();
  const localTypes = new Map<string, LocalEntityType>();

  for (const g of ex.givens) {
    if (g.kind === 'typed') {
      const targetArea = g.typeRef.area !== undefined ? program.areas.get(g.typeRef.area.name) : area;
      if (targetArea !== undefined) {
        markFromTarget(taint, classifySymbolInArea(g.typeRef.name.name, targetArea));
        localTypes.set(g.name.name, { area: targetArea, typeName: g.typeRef.name.name });
        if (g.fields !== undefined) {
          for (const f of g.fields) {
            markFromTarget(taint, classifyMemberInArea(g.typeRef.name.name, f.name.name, targetArea));
            scanExpr(f.value, area, program, locals, localTypes, taint);
          }
        }
      }
      locals.add(g.name.name);
    } else if (g.kind === 'state') {
      const targetArea = g.area !== undefined ? program.areas.get(g.area.name) : area;
      if (targetArea !== undefined) {
        markFromTarget(taint, classifyMemberInArea('state', g.field.name, targetArea));
      }
      scanExpr(g.value, area, program, locals, localTypes, taint);
    } else if (g.kind === 'assigned') {
      if (g.value.kind === 'CreateExpr') {
        scanCreateExpr(g.value, area, program, locals, localTypes, taint);
        const targetArea = g.value.entityRef.area !== undefined ? program.areas.get(g.value.entityRef.area.name) : area;
        if (targetArea !== undefined) {
          localTypes.set(g.name.name, { area: targetArea, typeName: g.value.entityRef.name.name });
        }
      } else {
        scanExpr(g.value, area, program, locals, localTypes, taint);
      }
      locals.add(g.name.name);
    } else if (g.kind === 'given_fn') {
      scanRefSymbol(g.target, area, program, locals, taint);
      for (const a of g.args) scanExpr(a, area, program, locals, localTypes, taint);
      scanExpr(g.value, area, program, locals, localTypes, taint);
    }
  }

  for (const st of ex.stmts) {
    if (st.kind === 'let') {
      if (st.type !== undefined) {
        scanTypeExpr(st.type, area, program, taint);
        if (st.type.kind === 'named') {
          const targetArea = st.type.ref.area !== undefined ? program.areas.get(st.type.ref.area.name) : area;
          if (targetArea !== undefined) localTypes.set(st.name.name, { area: targetArea, typeName: st.type.ref.name.name });
        }
      } else if (st.value.kind === 'call' && st.value.callee.kind === 'ref' && st.value.callee.name.segments.length === 1) {
        const fn = area.callables.get(st.value.callee.name.segments[0]!.name);
        if (fn !== undefined && 'returnType' in fn && fn.returnType.kind === 'entity') {
          const targetArea = program.areas.get(fn.returnType.area);
          if (targetArea !== undefined) localTypes.set(st.name.name, { area: targetArea, typeName: fn.returnType.name });
        }
      }
      scanExpr(st.value, area, program, locals, localTypes, taint);
      locals.add(st.name.name);
    } else if (st.kind === 'step') {
      markFromTarget(taint, classifySymbolInArea(st.action.name, area));
      for (const a of st.args) scanExpr(a, area, program, locals, localTypes, taint);
    } else if (st.kind === 'expect') {
      scanExpr(st.expr, area, program, locals, localTypes, taint);
    }
  }

  if (taint.ghost) return 'pref_ghost_example';
  if (taint.priv) return 'pref_private_example';
  return 'pref_pub_safe_example';
}

export function resolveProseRefTargetKind(ref: ProseReference, area: AreaEnv, program: ProgramEnv): ProseRefTargetKind {
  let targetArea: AreaEnv | undefined = area;
  if (ref.area !== undefined) {
    if (!isAreaVisible(area, ref.area)) return 'pref_unresolved';
    targetArea = program.areas.get(ref.area);
    if (targetArea === undefined) return 'pref_unresolved';
  }

  if (ref.isExampleTitle) {
    const ex = findExampleDecl(targetArea, ref.name);
    return ex !== undefined ? classifyExample(ex, targetArea, program) : 'pref_unresolved';
  }

  if (ref.owner !== undefined) {
    const direct = classifyMemberInArea(ref.owner, ref.name, targetArea);
    if (direct !== undefined) return direct;
    if (ref.area === undefined) {
      const imp = area.importedTypes.get(ref.owner);
      const ownerArea = imp !== undefined ? program.areas.get(imp.area) : undefined;
      if (ownerArea !== undefined) {
        const res = classifyMemberInArea(ref.owner, ref.name, ownerArea);
        if (res !== undefined) return res;
      }
      const impMix = area.importedMixins?.get(ref.owner);
      const mixArea = impMix !== undefined ? program.areas.get(impMix.area) : undefined;
      if (mixArea !== undefined) {
        const res = classifyMemberInArea(ref.owner, ref.name, mixArea);
        if (res !== undefined) return res;
      }
    }
    return 'pref_unresolved';
  }

  const sym = classifySymbolInArea(ref.name, targetArea);
  if (sym !== undefined) return sym;

  const ex = findExampleDecl(targetArea, ref.name);
  if (ex !== undefined) return classifyExample(ex, targetArea, program);

  if (ref.area === undefined) {
    const impConst = area.importedConsts?.get(ref.name);
    if (impConst !== undefined) return impConst.isPub ? 'pref_pub_const' : 'pref_private_symbol';
    const impMix = area.importedMixins?.get(ref.name);
    if (impMix !== undefined) return impMix.isPub ? 'pref_pub_symbol' : 'pref_private_symbol';
    const impType = area.importedTypes.get(ref.name);
    if (impType !== undefined) return isDeclPub(impType.decl) ? 'pref_pub_symbol' : 'pref_private_symbol';
    const impFn = area.importedCallables.get(ref.name);
    if (impFn !== undefined) {
      if (impFn.kind === 'rule' && impFn.isGhost === true) return 'pref_ghost_symbol';
      return isCallablePub(impFn) ? 'pref_pub_symbol' : 'pref_private_symbol';
    }
  }

  return 'pref_unresolved';
}

export function checkProseDecl(decl: ProseDecl, area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const audience: ProseAudience = decl.isPub === true ? 'prose_pub_user' : 'prose_dev_internal';
  const file = fileForSpan(area, decl.span);
  for (const ref of parseProseReferences(decl.markdown, decl.span)) {
    const target = resolveProseRefTargetKind(ref, area, program);
    const verdict = classifyProseRefAccess(audience, target);
    if (verdict === 'pref_error_unresolved_e201') {
      addDiag(diags, 'E201', file, ref.span, `Unresolved prose reference "${ref.raw}".`, { area: area.areaName });
    } else if (verdict === 'pref_error_ghost_leak_e320') {
      addDiag(diags, 'E320', file, ref.span, `Public prose block cannot reference ghost target "${ref.raw}".`, {
        area: area.areaName,
      });
    } else if (verdict === 'pref_error_private_leak_e343') {
      addDiag(diags, 'E343', file, ref.span, `Public prose block cannot reference non-public target "${ref.raw}".`, {
        area: area.areaName,
      });
    }
  }
}
