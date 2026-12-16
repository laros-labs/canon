import type { TypeExpr } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, checkBecause, fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { BUILTIN_TYPE_NAMES, containsEntityType } from '../types.ts';

function collectTypeExprRefs(te: TypeExpr, out: Set<string>, area: AreaEnv): void {
  if (te.kind === 'tuple') {
    for (const el of te.elems) collectTypeExprRefs(el, out, area);
    return;
  }
  if (te.kind === 'inline_record') {
    for (const f of te.fields) collectTypeExprRefs(f.type, out, area);
    return;
  }
  if (te.kind === 'inline_subset') {
    const a =
      te.enumRef.area?.name ??
      area.types.get(te.enumRef.name.name)?.area ??
      area.importedTypes.get(te.enumRef.name.name)?.area;
    if (a !== undefined) out.add(`${a}::${te.enumRef.name.name}`);
    return;
  }
  if (te.ref.area === undefined && BUILTIN_TYPE_NAMES.has(te.ref.name.name)) {
    for (const arg of te.typeArgs) collectTypeExprRefs(arg, out, area);
    return;
  }
  for (const arg of te.typeArgs) collectTypeExprRefs(arg, out, area);
  const targetArea =
    te.ref.area?.name ??
    area.types.get(te.ref.name.name)?.area ??
    area.importedTypes.get(te.ref.name.name)?.area;
  if (targetArea !== undefined) {
    out.add(`${targetArea}::${te.ref.name.name}`);
  }
}

export function checkNonEntityCycles(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
  const isNonEntityType = (key: string): boolean => {
    const [aName, tName] = key.split('::');
    if (aName === undefined || tName === undefined) return false;
    const t = program.areas.get(aName)?.types.get(tName);
    if (t === undefined || t.isRec) return false;
    return (
      t.decl.kind === 'RecordDecl' ||
      t.decl.kind === 'TypeDecl' ||
      t.decl.kind === 'AtomDecl'
    );
  };

  const getDeps = (key: string): Set<string> => {
    const [aName, tName] = key.split('::');
    const deps = new Set<string>();
    if (aName === undefined || tName === undefined) return deps;
    const owner = program.areas.get(aName);
    const entry = owner?.types.get(tName);
    if (owner === undefined || entry === undefined) return deps;
    const d = entry.decl;
    if (d.kind === 'RecordDecl' || d.kind === 'AtomDecl') {
      for (const f of d.fields) collectTypeExprRefs(f.type, deps, owner);
    } else if (d.kind === 'TypeDecl') {
      if (d.def.kind === 'alias') {
        collectTypeExprRefs(d.def.base, deps, owner);
      } else if (d.def.kind === 'union') {
        for (const v of d.def.variants) {
          for (const p of v.payload) collectTypeExprRefs(p, deps, owner);
        }
      }
    }
    for (const k of [...deps]) {
      if (!isNonEntityType(k)) deps.delete(k);
    }
    return deps;
  };

  const state = new Map<string, 0 | 1 | 2>();
  const reported = new Set<string>();

  const dfs = (key: string, stack: string[]) => {
    const st = state.get(key) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      if (!reported.has(key)) {
        reported.add(key);
        const [aName, tName] = key.split('::');
        const entry =
          aName !== undefined && tName !== undefined
            ? program.areas.get(aName)?.types.get(tName)
            : undefined;
        if (entry !== undefined && aName === area.areaName) {
          const idx = stack.indexOf(key);
          const cycle = [...stack.slice(idx), key].map((k) => k.split('::')[1] ?? k).join(' -> ');
          addDiag(
            diags,
            'E209',
            fileForSpan(area, entry.span),
            entry.span,
            `Recursive non-entity type definition: ${cycle}.`,
            { area: area.areaName },
          );
        }
      }
      return;
    }
    state.set(key, 1);
    stack.push(key);
    for (const dep of getDeps(key)) {
      dfs(dep, stack);
    }
    stack.pop();
    state.set(key, 2);
  };

  for (const entry of area.types.values()) {
    const key = `${area.areaName}::${entry.name}`;
    if (isNonEntityType(key)) {
      dfs(key, []);
    }
  }
}

export function checkAtomEntities(area: AreaEnv, diags: Diagnostic[]): void {
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'AtomDecl') continue;
    const entry = area.types.get(decl.name.name);
    if (entry === undefined || entry.semType.kind !== 'atom') continue;
    for (const f of decl.fields) {
      const fType = entry.semType.fields.get(f.name.name);
      if (fType !== undefined && containsEntityType(fType)) {
        addDiag(
          diags,
          'E223',
          fileForSpan(area, f.span),
          f.span,
          `Atom "${decl.name.name}" cannot contain entity reference in field "${f.name.name}".`,
          { area: area.areaName },
        );
      }
    }
  }
}

export function checkDeclRationales(area: AreaEnv, diags: Diagnostic[]): void {
  for (const decl of area.spec.decls) {
    const f = fileForSpan(area, decl.span);
    switch (decl.kind) {
      case 'RuleDecl':
        checkBecause(decl.because, decl.name.name, f, area.areaName, diags, decl.decisions);
        if (decl.body.kind === 'cases') {
          for (const sk of decl.body.skips) {
            checkBecause(sk.because, `${decl.name.name} skip`, fileForSpan(area, sk.because.span), area.areaName, diags, sk.decisions);
          }
        }
        break;
      case 'GridDecl':
        checkBecause(decl.because, decl.name.name, f, area.areaName, diags, decl.decisions);
        for (const sk of decl.skips) {
          checkBecause(sk.because, `${decl.name.name} skip`, fileForSpan(area, sk.because.span), area.areaName, diags, sk.decisions);
        }
        break;
      case 'CheckDecl':
      case 'EffectDecl':
      case 'QueryDecl':
      case 'ActionDecl':
        checkBecause(decl.because, decl.name.name, f, area.areaName, diags, decl.decisions);
        break;
      case 'AssumeDecl':
        checkBecause(decl.because, decl.name.name, f, area.areaName, diags, decl.decisions);
        break;
      case 'InvariantDecl':
        checkBecause(decl.because, decl.name.name, f, area.areaName, diags, decl.decisions);
        break;
      case 'LawDecl':
        checkBecause(decl.because, decl.name.name, f, area.areaName, diags, decl.decisions);
        break;
      case 'SweepDecl':
        checkBecause(decl.because, decl.name.name, f, area.areaName, diags, decl.decisions);
        for (const sk of decl.skips) {
          checkBecause(sk.because, `${decl.name.name} skip`, fileForSpan(area, sk.because.span), area.areaName, diags, sk.decisions);
        }
        break;
      case 'ExampleDecl':
        checkBecause(decl.because, decl.name.value, f, area.areaName, diags, decl.decisions);
        break;
      default:
        break;
    }
  }
}
