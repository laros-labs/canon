/**
 * Collects and emits standalone `pub enum` declarations (with `ordinal()` and `as_wire_str()`)
 * referenced by compiled pure laws and pure rule helpers inside `<area>.oracle.canon.rs`.
 */

import type { ProgramEnv } from '../../../core/env.ts';
import { typeKey } from '../../../core/ir/name-tables.ts';
import type { IrExpr, IrRule } from '../../../core/ir/types.ts';
import { visitIrExpr } from '../../../core/ir/visit.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsPascalName, rsStrLit, type RsCompileContext } from './context.ts';
import { rsVariantName } from './types-state.ts';

export interface OracleEnumInfo {
  readonly rsName: string;
  readonly members: readonly string[];
}

export function registerOracleEnum(
  u: Extract<SemType, { kind: 'enum' | 'subset' | 'lattice' }>,
  ctx: RsCompileContext,
  program: ProgramEnv,
  oracleEnums: Map<string, OracleEnumInfo>,
): { readonly rsName: string; readonly variantByMember: ReadonlyMap<string, string> } {
  const area = u.kind === 'subset' ? u.parentEnum.area : u.area;
  const name = u.kind === 'subset' ? u.parentEnum.name : u.name;
  const key = typeKey(area, name);
  let info = oracleEnums.get(key);
  if (info === undefined) {
    const parentSem = program.areas.get(area)?.types.get(name)?.semType;
    const parentU = parentSem !== undefined ? unwrapType(parentSem) : u;
    const allMembers =
      parentU.kind === 'enum' || parentU.kind === 'lattice' ? parentU.members : u.members;
    const rsName = ctx.rsNameByKey.get(key) ?? rsPascalName(name);
    info = { rsName, members: allMembers };
    oracleEnums.set(key, info);
  }
  const used = new Set<string>();
  const variantByMember = new Map<string, string>();
  for (const m of info.members) variantByMember.set(m, rsVariantName(m, used));
  return { rsName: info.rsName, variantByMember };
}

function collectSemTypeOracleEnums(
  t: SemType | undefined,
  ctx: RsCompileContext,
  program: ProgramEnv,
  oracleEnums: Map<string, OracleEnumInfo>,
  seen = new Set<SemType>(),
): void {
  if (t === undefined || seen.has(t)) return;
  seen.add(t);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'enum':
    case 'subset':
    case 'lattice':
      registerOracleEnum(u, ctx, program, oracleEnums);
      return;
    case 'option':
    case 'list':
    case 'set':
    case 'interval':
      collectSemTypeOracleEnums(u.elem, ctx, program, oracleEnums, seen);
      return;
    case 'map':
      collectSemTypeOracleEnums(u.key, ctx, program, oracleEnums, seen);
      collectSemTypeOracleEnums(u.value, ctx, program, oracleEnums, seen);
      return;
    case 'result':
      collectSemTypeOracleEnums(u.ok, ctx, program, oracleEnums, seen);
      collectSemTypeOracleEnums(u.err, ctx, program, oracleEnums, seen);
      return;
    case 'tuple':
      for (const el of u.elems) collectSemTypeOracleEnums(el, ctx, program, oracleEnums, seen);
      return;
    case 'record':
      for (const ft of u.fields.values()) collectSemTypeOracleEnums(ft, ctx, program, oracleEnums, seen);
      if (u.restField) {
        collectSemTypeOracleEnums(u.restField.keyType, ctx, program, oracleEnums, seen);
        collectSemTypeOracleEnums(u.restField.valueType, ctx, program, oracleEnums, seen);
      }
      return;
    case 'union':
      for (const args of u.variants.values()) {
        for (const a of args) collectSemTypeOracleEnums(a, ctx, program, oracleEnums, seen);
      }
      if (u.namedVariants) {
        for (const fields of u.namedVariants.values()) {
          for (const f of fields) collectSemTypeOracleEnums(f.type, ctx, program, oracleEnums, seen);
        }
      }
      return;
    default:
      return;
  }
}

export function collectExprOracleEnums(
  expr: IrExpr,
  ctx: RsCompileContext,
  program: ProgramEnv,
  oracleEnums: Map<string, OracleEnumInfo>,
): void {
  visitIrExpr(expr, node => {
    collectSemTypeOracleEnums(node.type, ctx, program, oracleEnums);
    if (node.kind === 'let' && node.declaredType) {
      collectSemTypeOracleEnums(node.declaredType, ctx, program, oracleEnums);
    } else if (node.kind === 'quantified') {
      collectSemTypeOracleEnums(node.itemType, ctx, program, oracleEnums);
    } else if (node.kind === 'list_comp' || node.kind === 'set_comp' || node.kind === 'join_over') {
      collectSemTypeOracleEnums(node.itemType, ctx, program, oracleEnums);
    } else if (node.kind === 'combinator') {
      collectSemTypeOracleEnums(node.elemType, ctx, program, oracleEnums);
    } else if (node.kind === 'map_of' && node.comp) {
      collectSemTypeOracleEnums(node.comp.itemType, ctx, program, oracleEnums);
    }
  });
}

/** Collects enum declarations referenced in pure rule helpers emitted into `<area>.oracle.canon.rs`. */
export function collectRuleOracleEnums(
  rule: IrRule,
  ctx: RsCompileContext,
  program: ProgramEnv,
  oracleEnums: Map<string, OracleEnumInfo>,
): void {
  for (const p of rule.params) collectSemTypeOracleEnums(p.type, ctx, program, oracleEnums);
  collectSemTypeOracleEnums(rule.returnType, ctx, program, oracleEnums);
  if (rule.body.kind === 'expr') {
    collectExprOracleEnums(rule.body.expr, ctx, program, oracleEnums);
  } else {
    for (const s of rule.body.skips) collectExprOracleEnums(s.condition, ctx, program, oracleEnums);
    for (const b of rule.body.branches) {
      if (b.condition) collectExprOracleEnums(b.condition, ctx, program, oracleEnums);
      if (b.outcome.kind === 'expr') collectExprOracleEnums(b.outcome.expr, ctx, program, oracleEnums);
    }
    if (rule.body.otherwise?.kind === 'expr') collectExprOracleEnums(rule.body.otherwise.expr, ctx, program, oracleEnums);
  }
}

/** Emits standalone `pub enum` declarations with `ordinal()` and `as_wire_str()` for compiled pure oracle laws. */
export function emitOracleEnumDecls(oracleEnums: ReadonlyMap<string, OracleEnumInfo>): string[] {
  const lines: string[] = [];
  for (const { rsName, members } of oracleEnums.values()) {
    const used = new Set<string>();
    const vars = members.map((m, idx) => ({ m, rv: rsVariantName(m, used), idx }));
    lines.push(
      '#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]',
      `pub enum ${rsName} {`,
      ...vars.map(v => `    ${v.rv},`),
      '}',
      `impl ${rsName} {`,
      '    pub const fn ordinal(&self) -> usize {',
      '        match self {',
      ...vars.map(v => `            Self::${v.rv} => ${v.idx},`),
      '        }',
      '    }',
      "    pub fn as_wire_str(&self) -> &'static str {",
      '        match self {',
      ...vars.map(v => `            Self::${v.rv} => ${rsStrLit(v.m)},`),
      '        }',
      '    }',
      '}',
      '',
    );
  }
  return lines;
}
