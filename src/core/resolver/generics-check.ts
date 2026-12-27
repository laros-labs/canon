import type { TypeExpr } from '../ast.ts';
import { resolveConstIntValue } from '../checker/const-eval.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import type { SemType } from '../types.ts';

function astTypeExprContainsWrapping(te: TypeExpr, targetParams: ReadonlySet<string>): { usesParam: boolean; wrapsParam: boolean } {
  if (te.kind === 'tuple') {
    let uses = false;
    for (const el of te.elems) {
      if (astTypeExprContainsWrapping(el, targetParams).usesParam) uses = true;
    }
    return { usesParam: uses, wrapsParam: uses };
  }
  if (te.kind === 'inline_record') {
    let uses = false;
    for (const f of te.fields) {
      if (astTypeExprContainsWrapping(f.type, targetParams).usesParam) uses = true;
    }
    return { usesParam: uses, wrapsParam: uses };
  }
  if (te.kind === 'inline_subset') return { usesParam: false, wrapsParam: false };
  if (te.ref.area === undefined && te.typeArgs.length === 0 && targetParams.has(te.ref.name.name)) {
    return { usesParam: true, wrapsParam: te.optional };
  }
  let uses = false;
  for (const arg of te.typeArgs) {
    if (astTypeExprContainsWrapping(arg, targetParams).usesParam) uses = true;
  }
  return { usesParam: uses, wrapsParam: uses };
}

function collectGenericCallEdges(
  te: TypeExpr,
  ownerArea: AreaEnv,
  program: ProgramEnv,
  srcParams: ReadonlySet<string>,
  edges: { targetKey: string; expanding: boolean; span: Span }[],
): void {
  if (te.kind === 'tuple') {
    for (const el of te.elems) collectGenericCallEdges(el, ownerArea, program, srcParams, edges);
    return;
  }
  if (te.kind === 'inline_record') {
    for (const f of te.fields) collectGenericCallEdges(f.type, ownerArea, program, srcParams, edges);
    return;
  }
  if (te.kind === 'inline_subset') return;
  if (te.typeArgs.length > 0) {
    const targetEntry =
      te.ref.area !== undefined
        ? program.areas.get(te.ref.area.name)?.types.get(te.ref.name.name)
        : (ownerArea.types.get(te.ref.name.name) ?? ownerArea.importedTypes.get(te.ref.name.name));
    if (targetEntry !== undefined && targetEntry.typeParams !== undefined && targetEntry.typeParams.length > 0) {
      const expanding = te.typeArgs.some(arg => astTypeExprContainsWrapping(arg, srcParams).wrapsParam);
      edges.push({ targetKey: `${targetEntry.area}::${targetEntry.name}`, expanding, span: te.span });
    }
    for (const arg of te.typeArgs) collectGenericCallEdges(arg, ownerArea, program, srcParams, edges);
  }
}

/** Rejects expanding polymorphic recursion (`Box<List<T>>`, `E227`) across generic types. */
export function checkGenericExpandingCycles(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const edgesByKey = new Map<string, { targetKey: string; expanding: boolean; span: Span }[]>();
  const ownerAreas = new Map<string, AreaEnv>();

  for (const a of program.areaOrder) {
    for (const entry of a.types.values()) {
      if (entry.typeParams === undefined || entry.typeParams.length === 0) continue;
      const key = `${a.areaName}::${entry.name}`;
      ownerAreas.set(key, a);
      const paramSet = new Set(entry.typeParams);
      const list: { targetKey: string; expanding: boolean; span: Span }[] = [];
      const d = entry.decl;
      if (d.kind === 'RecordDecl') {
        for (const f of d.fields) collectGenericCallEdges(f.type, a, program, paramSet, list);
        for (const m of d.mixins ?? []) collectGenericCallEdges(m.target, a, program, paramSet, list);
        if (d.restField !== undefined) collectGenericCallEdges(d.restField.type, a, program, paramSet, list);
      } else if (d.kind === 'TypeDecl') {
        if (d.def.kind === 'alias') collectGenericCallEdges(d.def.base, a, program, paramSet, list);
        else if (d.def.kind === 'union') {
          for (const v of d.def.variants) {
            for (const m of v.mixins ?? []) collectGenericCallEdges(m.target, a, program, paramSet, list);
            for (const p of v.namedFields !== undefined ? v.namedFields.map(nf => nf.type) : v.payload) {
              collectGenericCallEdges(p, a, program, paramSet, list);
            }
          }
        }
      }
      edgesByKey.set(key, list);
    }
  }

  for (const entry of area.types.values()) {
    if (entry.typeParams === undefined || entry.typeParams.length === 0) continue;
    const startKey = `${area.areaName}::${entry.name}`;
    const q: { key: string; expanded: boolean }[] = [{ key: startKey, expanded: false }];
    const visitedNoExp = new Set<string>([startKey]);
    const visitedExp = new Set<string>();
    let flagged = false;
    while (q.length > 0 && !flagged) {
      const cur = q.shift()!;
      for (const e of edgesByKey.get(cur.key) ?? []) {
        const nextExp = cur.expanded || e.expanding;
        if (e.targetKey === startKey && nextExp) {
          addDiag(
            diags,
            'E227',
            fileForSpan(area, e.span),
            e.span,
            `Expanding polymorphic recursion on generic type "${entry.name}" cannot be monomorphized.`,
            { area: area.areaName },
          );
          flagged = true;
          break;
        }
        const vis = nextExp ? visitedExp : visitedNoExp;
        if (!vis.has(e.targetKey)) {
          vis.add(e.targetKey);
          q.push({ key: e.targetKey, expanded: nextExp });
        }
      }
    }
  }
}

function canInhabitAtDepth1(t: SemType, visiting: Set<string>): boolean {
  switch (t.kind) {
    case 'error':
    case 'never':
    case 'unit':
    case 'bool':
    case 'int':
    case 'decimal':
    case 'timestamp':
    case 'duration':
    case 'string':
    case 'bytes':
    case 'refined':
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'opaque':
    case 'atom':
    case 'entity':
    case 'type_param':
    case 'option':
    case 'set':
    case 'state':
    case 'any_result':
      return true;
    case 'map':
      return (t.lenBounds?.min ?? 0) === 0 || (canInhabitAtDepth1(t.key, visiting) && canInhabitAtDepth1(t.value, visiting));
    case 'interval':
      return canInhabitAtDepth1(t.elem, visiting);
    case 'list':
      return (t.lenBounds?.min ?? 0) === 0 || canInhabitAtDepth1(t.elem, visiting);
    case 'result':
      return canInhabitAtDepth1(t.ok, visiting) || canInhabitAtDepth1(t.err, visiting);
    case 'tuple':
      return t.elems.every(e => canInhabitAtDepth1(e, visiting));
    case 'refined_alias':
      return canInhabitAtDepth1(t.base, visiting);
    case 'record': {
      const key = t.name !== undefined ? `rec:${t.area ?? ''}::${t.genericBaseName ?? t.name}` : undefined;
      if (key !== undefined) {
        if (visiting.has(key)) return false;
        visiting.add(key);
      }
      const restOk =
        t.restField === undefined ||
        (t.restField.lenBounds?.min ?? 0) === 0 ||
        (canInhabitAtDepth1(t.restField.keyType, visiting) && canInhabitAtDepth1(t.restField.valueType, visiting));
      const ok = restOk && [...t.fields.values()].every(ft => canInhabitAtDepth1(ft, visiting));
      if (key !== undefined) visiting.delete(key);
      return ok;
    }
    case 'union': {
      const key = `union:${t.area}::${t.genericBaseName ?? t.name}`;
      if (visiting.has(key)) return false;
      visiting.add(key);
      const ok = [...t.variants.values()].some(args => args.every(at => canInhabitAtDepth1(at, visiting)));
      visiting.delete(key);
      return ok;
    }
  }
}

/** Resolves `rec ... depth CONST` references onto `entry.maxDepth` and `entry.semType.maxDepth` before type/generic resolution. */
export function resolveRecTypeMaxDepths(area: AreaEnv, program: ProgramEnv): void {
  for (const entry of area.types.values()) {
    if (!entry.isRec || entry.maxDepth !== undefined) continue;
    if (entry.decl.kind !== 'RecordDecl' && entry.decl.kind !== 'TypeDecl') continue;
    const depthRef = entry.decl.maxDepthRef;
    if (depthRef === undefined) continue;
    const resolved = resolveConstIntValue(area, program, depthRef.name);
    if (resolved === undefined) continue;
    (entry as { maxDepth?: number }).maxDepth = resolved;
    if (entry.semType.kind === 'record' || entry.semType.kind === 'union') {
      (entry.semType as { maxDepth?: number }).maxDepth = resolved;
    }
  }
}

/** Validates `rec ... depth N` ADTs (`N >= 1` and inhabited `depth 1` base case, `E227`). */
export function checkRecTypes(area: AreaEnv, diags: Diagnostic[]): void {
  for (const entry of area.types.values()) {
    if (!entry.isRec) continue;
    if ((entry.maxDepth ?? 0) < 1) {
      addDiag(diags, 'E227', fileForSpan(area, entry.span), entry.span, `Recursive type "${entry.name}" requires "depth N" with N >= 1.`, {
        area: area.areaName,
      });
    }
    if (!canInhabitAtDepth1(entry.semType, new Set())) {
      addDiag(
        diags,
        'E227',
        fileForSpan(area, entry.span),
        entry.span,
        `Recursive type "${entry.name}" has no inhabited base case at depth 1.`,
        { area: area.areaName },
      );
    }
  }
}
