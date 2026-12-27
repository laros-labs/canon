/** Shared TypeScript codegen helper for post-state `acyclic` + `max_hops` cycle checks. */

export interface AcyclicCheckEmitOptions {
  readonly indent: string;
  readonly mapExpr: string;
  readonly entityName: string;
  readonly fieldName: string;
  readonly maxHops: number;
  readonly errorClass: string;
  readonly nextTagExpr?: string;
}

/** Appends a cycle and `max_hops` guard loop over an entity map. */
export function emitAcyclicFieldCheckLoop(lines: string[], opts: AcyclicCheckEmitOptions): void {
  const { indent: p, mapExpr, entityName, fieldName, maxHops, errorClass, nextTagExpr } = opts;
  const tag = nextTagExpr ?? '_cur';
  lines.push(`${p}for (const [_startH, _startRow] of ${mapExpr}) {`);
  lines.push(`${p}  const _vis = new Set<string>([_startH]);`);
  lines.push(`${p}  let _cur = _startRow.${fieldName};`);
  lines.push(`${p}  let _hops = 0;`);
  lines.push(`${p}  while (_cur !== null) {`);
  if (nextTagExpr !== undefined) lines.push(`${p}    const _nxtTag = ${nextTagExpr};`);
  lines.push(`${p}    _hops += 1;`);
  lines.push(
    `${p}    if (_vis.has(${nextTagExpr !== undefined ? '_nxtTag' : tag})) throw new ${errorClass}(\`Cycle detected on acyclic field "${entityName}.${fieldName}" starting at \${_startH}\`);`,
  );
  lines.push(
    `${p}    if (_hops > ${maxHops}) throw new ${errorClass}(\`Acyclic chain on "${entityName}.${fieldName}" starting at \${_startH} exceeds max_hops (${maxHops})\`);`,
  );
  lines.push(`${p}    _vis.add(${nextTagExpr !== undefined ? '_nxtTag' : tag});`);
  lines.push(`${p}    _cur = ${mapExpr}.get(${nextTagExpr !== undefined ? '_nxtTag' : tag})?.${fieldName} ?? null;`);
  lines.push(`${p}  }`);
  lines.push(`${p}}`);
}
