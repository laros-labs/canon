function extractSimpleStringLiteral(rawArg: string): string | null {
  const trimmed = rawArg.trim();
  if (trimmed.length < 2) return null;
  const q = trimmed[0];
  if ((q === "'" || q === '"') && trimmed[trimmed.length - 1] === q) {
    const inner = trimmed.slice(1, -1);
    if (!inner.includes(q)) return inner;
  }
  if (q === '`' && trimmed[trimmed.length - 1] === '`') {
    const inner = trimmed.slice(1, -1);
    if (!inner.includes('`') && !inner.includes('${')) return inner;
  }
  return null;
}

function extractCallArgs(src: string, openParenIdx: number): { readonly args: string[]; readonly closeIdx: number } | null {
  if (src[openParenIdx] !== '(') return null;
  const args: string[] = [];
  let cur = '';
  let depth = 1;
  let quote: "'" | '"' | '`' | null = null;
  let escape = false;
  for (let i = openParenIdx + 1; i < src.length; i++) {
    const ch = src[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (quote !== null) {
      cur += ch;
      if (ch === '\\') escape = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      cur += ch;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        if (ch !== ')') return null;
        if (cur.trim().length > 0) args.push(cur.trim());
        return { args, closeIdx: i };
      }
      cur += ch;
      continue;
    }
    if (ch === ',' && depth === 1) {
      args.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  return null;
}

const BUN_WRITE = ['Bun', 'write'].join('.');

function inspectJsInlineWriteCalls(
  scriptBody: string,
  isProtected: (target: string) => boolean,
): 'safe' | 'dynamic' | { readonly blocked: string } {
  const jsWriteRe = new RegExp(
    `\\b(?:${BUN_WRITE.replace('.', '\\.')}|(?:fs\\.(?:promises\\.)?)?(writeFile|writeFileSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|appendFile|appendFileSync|truncate|truncateSync|createWriteStream|rmdir|rmdirSync))\\b`,
    'g',
  );
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = jsWriteRe.exec(scriptBody)) !== null) {
    matched = true;
    let openIdx = m.index + m[0].length;
    while (openIdx < scriptBody.length && /\s/.test(scriptBody[openIdx]!)) openIdx++;
    const call = extractCallArgs(scriptBody, openIdx);
    if (call === null) return 'dynamic';
    const fnName = m[1] ?? BUN_WRITE;
    const targetIndices =
      fnName === 'rename' || fnName === 'renameSync' ? [0, 1] : fnName === 'copyFile' || fnName === 'copyFileSync' ? [1] : [0];
    for (const idx of targetIndices) {
      const lit = call.args[idx] !== undefined ? extractSimpleStringLiteral(call.args[idx]!) : null;
      if (lit === null) return 'dynamic';
      if (isProtected(lit)) return { blocked: lit };
    }
  }
  return matched ? 'safe' : 'dynamic';
}

function isPyOpenModeWrite(args: readonly string[], trailing: string): boolean {
  const modeKw = args.find(a => /^mode\s*=/.test(a));
  const modeArg = modeKw !== undefined ? modeKw.replace(/^mode\s*=\s*/, '') : args[1];
  if (modeArg !== undefined && !modeArg.includes('=')) {
    const lit = extractSimpleStringLiteral(modeArg);
    if (lit === null || /[wax+]/.test(lit)) return true;
  }
  return /^\s*\.\s*(?:write|writelines|truncate)\s*\(/.test(trailing);
}

function inspectPyInlineWriteCalls(
  scriptBody: string,
  isProtected: (target: string) => boolean,
): 'safe' | 'dynamic' | { readonly blocked: string } {
  let matched = false;
  let hasDynamic = false;
  const checkArg = (rawArg: string | undefined): string | null => {
    const lit = rawArg !== undefined ? extractSimpleStringLiteral(rawArg.replace(/^[a-zA-Z_]+\s*=\s*/, '')) : null;
    if (lit === null) {
      hasDynamic = true;
      return null;
    }
    return isProtected(lit) ? lit : null;
  };

  const handledPathMethodOffsets = new Set<number>();
  for (const pm of scriptBody.matchAll(/\bPath\s*\(/g)) {
    const pCall = extractCallArgs(scriptBody, scriptBody.indexOf('(', pm.index));
    if (pCall === null) {
      hasDynamic = true;
      continue;
    }
    const afterPath = scriptBody.slice(pCall.closeIdx + 1);
    const methM = /^\s*\.\s*(write_text|write_bytes|unlink|rename|replace|touch|chmod|rmdir|open)\s*\(/.exec(afterPath);
    if (methM === null) continue;
    const mCall = extractCallArgs(scriptBody, pCall.closeIdx + 1 + methM[0].length - 1);
    if (mCall === null) {
      hasDynamic = true;
      continue;
    }
    handledPathMethodOffsets.add(pCall.closeIdx + 1 + afterPath.indexOf('.'));
    if (methM[1] === 'open' && !isPyOpenModeWrite(['', ...mCall.args], scriptBody.slice(mCall.closeIdx + 1))) continue;
    matched = true;
    const hit = pCall.args.length === 1 ? checkArg(pCall.args[0]) : ((hasDynamic = true), null);
    if (hit !== null) return { blocked: hit };
    if (methM[1] === 'rename' || methM[1] === 'replace') {
      const destHit = checkArg(mCall.args[0]);
      if (destHit !== null) return { blocked: destHit };
    }
  }
  for (const sm of scriptBody.matchAll(/\.\s*(?:write_text|write_bytes|unlink|rename|replace|touch|chmod|rmdir)\s*\(/g)) {
    if (!handledPathMethodOffsets.has(sm.index)) hasDynamic = true;
  }
  for (const om of scriptBody.matchAll(/(?<![.\w])open\s*\(/g)) {
    const call = extractCallArgs(scriptBody, scriptBody.indexOf('(', om.index));
    if (call === null) {
      hasDynamic = true;
      continue;
    }
    if (!isPyOpenModeWrite(call.args, scriptBody.slice(call.closeIdx + 1))) continue;
    matched = true;
    const hit = checkArg(call.args[0]);
    if (hit !== null) return { blocked: hit };
  }
  for (const osm of scriptBody.matchAll(/\b(?:os\.(remove|unlink|rename|replace)|shutil\.([A-Za-z_][A-Za-z0-9_]*))\s*\(/g)) {
    matched = true;
    const call = extractCallArgs(scriptBody, scriptBody.indexOf('(', osm.index));
    const [osFn, shFn] = [osm[1], osm[2]];
    const indices =
      osFn === 'remove' || osFn === 'unlink' || shFn === 'rmtree'
        ? [0]
        : osFn === 'rename' || osFn === 'replace' || shFn === 'move'
          ? [0, 1]
          : shFn !== undefined && /^copy(?:2|file|tree)?$/.test(shFn)
            ? [1]
            : null;
    if (call === null || indices === null) {
      hasDynamic = true;
      continue;
    }
    for (const idx of indices) {
      const hit = checkArg(call.args[idx]);
      if (hit !== null) return { blocked: hit };
    }
  }
  return matched && !hasDynamic ? 'safe' : 'dynamic';
}

export function inspectInlineWriteCalls(
  kind: 'js' | 'py',
  scriptBody: string,
  isProtected: (target: string) => boolean,
): 'safe' | 'dynamic' | { readonly blocked: string } {
  return kind === 'js' ? inspectJsInlineWriteCalls(scriptBody, isProtected) : inspectPyInlineWriteCalls(scriptBody, isProtected);
}
