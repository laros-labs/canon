/**
 * Default atom-field initializers for TS oracle codegen
 * (split from `types-state.ts` to keep files ≤ 400 lines).
 */

import { extractLinearIntBounds, needsBoxedOption } from '../../../core/ir/canonical.ts';
import { resolveStringSamplePool } from '../../../core/string-formats.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import type { CompileContext } from './context.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey } from './names.ts';

export function compileAtomDefaultField(t: SemType, ctx: CompileContext, indexExpr: string, atomPrefix = 'atoms_'): string {
  if (t.kind === 'refined') {
    if (t.base === 'int') {
      const span = Math.min(16, Math.max(1, t.max - t.min + 1));
      return `(BigInt(${t.min}) + BigInt(((${indexExpr}) - 1) % ${span}))`;
    }
    const pool = resolveStringSamplePool(t);
    if (pool !== undefined && pool.length > 0) return JSON.stringify(pool[0]!);
    const len = Math.max(0, t.min);
    const ch = t.alphabet === 'digits' || t.alphabet === 'hex' ? '0' : 'a';
    return JSON.stringify(ch.repeat(len));
  }
  if (t.kind === 'refined_alias') {
    const bk = unwrapType(t.base).kind;
    if (bk === 'int' || bk === 'timestamp' || bk === 'duration') {
      const { min, max } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
      if (min <= max) {
        const range = max - min + 1n;
        const span = Number(range > 16n ? 16n : range);
        return `(${min}n + BigInt(((${indexExpr}) - 1) % ${span}))`;
      }
    }
    return compileAtomDefaultField(t.base, ctx, indexExpr);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return `((((${indexExpr}) - 1) % 2) === 1)`;
    case 'int':
    case 'timestamp':
    case 'duration':
      return '0n';
    case 'decimal':
      return ctx.decimalRuntime === 'metior' ? `decimalFromInt(0n, ${u.scale})` : `makeCanonDecimal(0n, ${u.scale})`;
    case 'interval': {
      const elDef = compileAtomDefaultField(u.elem, ctx, indexExpr, atomPrefix);
      return `{ start: ${elDef}, end: ${elDef} }`;
    }
    case 'string':
      return JSON.stringify('');
    case 'opaque': {
      const tsName = resolveTypeNameTS(u, ctx);
      return `(${JSON.stringify(`${u.name}#1`)} as ${tsName})`;
    }
    case 'tuple':
      return `[${u.elems.map(e => compileAtomDefaultField(e, ctx, indexExpr)).join(', ')}] as const`;
    case 'enum':
    case 'lattice':
    case 'subset': {
      const tsName = ctx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
      return `MEMBERS_${tsName}[((${indexExpr}) - 1) % MEMBERS_${tsName}.length]!`;
    }
    case 'atom':
      return `${atomPrefix}${u.name}[(((${indexExpr}) - 1) % ${atomPrefix}${u.name}.length)]!`;
    case 'option':
      return needsBoxedOption(u.elem) ? 'canonNone()' : 'null';
    case 'list':
    case 'set':
    case 'map':
      return '[]';
    case 'record':
      return `{ ${[...u.fields.entries()].map(([k, ft]) => `${k}: ${compileAtomDefaultField(ft, ctx, indexExpr)}`).join(', ')} }`;
    case 'union': {
      const entries = [...u.variants.entries()];
      const leaf = entries.find(([, ats]) => ats.length === 0) ?? entries[0]!;
      if (leaf[1].length === 0) return `{ kind: ${JSON.stringify(leaf[0])} as const }`;
      return `{ kind: ${JSON.stringify(leaf[0])} as const, args: [${leaf[1].map(at => compileAtomDefaultField(at, ctx, indexExpr)).join(', ')}] as const }`;
    }
    default:
      return 'undefined as never';
  }
}
