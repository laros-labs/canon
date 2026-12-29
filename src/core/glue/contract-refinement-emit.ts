/**
 * Recursive, predicate-aware refinement guard emitter shared across TypeScript,
 * Python, and Rust `extern fn` (and Slice C `port` `op`) runtime checks (`E506`).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Expr } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { SemType } from '../types.ts';
import { unwrapRefinedAlias } from './extern-types.ts';

export type RefinementDialect = 'ts' | 'python' | 'rust';

export interface RefinementCheck {
  readonly cond: string;
  readonly msg: string;
}

export interface RefinementEmitContext {
  readonly emitPredicate: (
    expr: Expr,
    dialect: RefinementDialect,
    options?: { readonly selfExpr?: string; readonly selfType?: SemType },
  ) => string | null;
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly unsupported: string[];
  readonly resultErrKey?: 'value' | 'error';
  readonly intMode?: 'bigint' | 'number';
  readonly optionMode?: 'null' | 'undefined' | 'omit' | 'nullish';
  readonly resolveFieldName?: (name: string, ownerType?: SemType) => string;
  readonly bytesEncoding?: 'raw' | 'hex' | 'base64' | 'base64url';
  readonly resolveBytesEncoding?: (t: SemType) => 'raw' | 'hex' | 'base64' | 'base64url';
  readonly unionTagKey?: 'kind' | 'tag';
}

function andAll(conds: readonly string[], dialect: RefinementDialect): string {
  if (conds.length === 0) return dialect === 'python' ? 'True' : 'true';
  if (conds.length === 1) return conds[0]!;
  const op = dialect === 'python' ? ' and ' : ' && ';
  return `(${conds.join(op)})`;
}

function rsValExpr(valueExpr: string, isRef: boolean, t: SemType): string {
  if (!isRef) return valueExpr;
  const u = unwrapRefinedAlias(t);
  if (u.kind === 'int' || u.kind === 'bool' || (u.kind === 'refined' && u.base === 'int')) {
    return `(*${valueExpr})`;
  }
  return valueExpr;
}

/**
 * Recursively emits refinement & `where` predicate checks for scalar, alias,
 * `List`, `Set`, `Map`, `Option`, `Tuple`, `Record`, and `Result` values.
 * Pushes to `ctx.unsupported` instead of silently dropping unlowerable `where` predicates.
 */
export function emitRecursiveRefinementChecks(
  t: SemType,
  valueExpr: string,
  dialect: RefinementDialect,
  label: string,
  ctx: RefinementEmitContext,
  depth = 0,
  isRustRef = false,
): readonly RefinementCheck[] {
  const out: RefinementCheck[] = [];

  if (t.kind === 'refined_alias') {
    out.push(...emitRecursiveRefinementChecks(t.base, valueExpr, dialect, label, ctx, depth, isRustRef));
    const selfExpr = dialect === 'rust' ? rsValExpr(valueExpr, isRustRef, t.base) : valueExpr;
    const predCond = ctx.emitPredicate(t.where, dialect, { selfExpr, selfType: t.base });
    if (predCond === null) {
      ctx.unsupported.push(`where predicate on ${label} (${t.name})`);
    } else {
      out.push({ cond: `(${predCond})`, msg: `E506: ${label} violates refinement ${t.name}.` });
    }
    return out;
  }

  if (t.kind === 'refined') {
    if (t.base === 'int') {
      const v = dialect === 'rust' ? rsValExpr(valueExpr, isRustRef, t) : valueExpr;
      const useBigInt = dialect === 'ts' && ctx.intMode !== 'number';
      if (Number.isFinite(t.min)) {
        const minLit = useBigInt ? `${t.min}n` : String(t.min);
        out.push({ cond: `(${v} >= ${minLit})`, msg: `E506: ${label} must be >= ${t.min}.` });
      }
      if (Number.isFinite(t.max)) {
        const maxLit = useBigInt ? `${t.max}n` : String(t.max);
        out.push({ cond: `(${v} <= ${maxLit})`, msg: `E506: ${label} must be <= ${t.max}.` });
      }
    } else if (t.base === 'string') {
      const lenExpr =
        dialect === 'ts' ? `${valueExpr}.length` : dialect === 'python' ? `len(${valueExpr})` : `${valueExpr}.chars().count()`;
      if (Number.isFinite(t.min)) {
        out.push({ cond: `(${lenExpr} >= ${t.min})`, msg: `E506: ${label} length must be >= ${t.min}.` });
      }
      if (Number.isFinite(t.max)) {
        out.push({ cond: `(${lenExpr} <= ${t.max})`, msg: `E506: ${label} length must be <= ${t.max}.` });
      }
      if (t.alphabet === 'digits') {
        const c =
          dialect === 'ts'
            ? `/^[0-9]*$/.test(${valueExpr})`
            : dialect === 'python'
              ? `all(ch.isascii() and ch.isdigit() for ch in ${valueExpr})`
              : `${valueExpr}.chars().all(|ch| ch.is_ascii_digit())`;
        out.push({ cond: `(${c})`, msg: `E506: ${label} must contain only digits.` });
      } else if (t.alphabet === 'hex') {
        const c =
          dialect === 'ts'
            ? `/^[0-9a-fA-F]*$/.test(${valueExpr})`
            : dialect === 'python'
              ? `all(ch in "0123456789abcdefABCDEF" for ch in ${valueExpr})`
              : `${valueExpr}.chars().all(|ch| ch.is_ascii_hexdigit())`;
        out.push({ cond: `(${c})`, msg: `E506: ${label} must contain only hex characters.` });
      } else if (t.alphabet === 'ascii_printable') {
        const c =
          dialect === 'ts'
            ? `/^[\\x20-\\x7E]*$/.test(${valueExpr})`
            : dialect === 'python'
              ? `all(32 <= ord(ch) <= 126 for ch in ${valueExpr})`
              : `${valueExpr}.chars().all(|ch| ('\\x20'..='\\x7e').contains(&ch))`;
        out.push({ cond: `(${c})`, msg: `E506: ${label} must be printable ASCII.` });
      }
    }
    return out;
  }

  if (t.kind === 'bytes' && t.lenBounds !== undefined) {
    const enc = dialect === 'ts' ? (ctx.resolveBytesEncoding ? ctx.resolveBytesEncoding(t) : (ctx.bytesEncoding ?? 'base64')) : 'raw';
    const lenExpr =
      enc === 'hex'
        ? dialect === 'ts'
          ? `Math.floor(${valueExpr}.length / 2)`
          : dialect === 'python'
            ? `(len(${valueExpr}) // 2)`
            : `(${valueExpr}.len() / 2)`
        : enc === 'base64' || enc === 'base64url'
          ? dialect === 'ts'
            ? `Math.floor((${valueExpr}.replace(/=+$/, "").length * 3) / 4)`
            : dialect === 'python'
              ? `((len(${valueExpr}.rstrip("=")) * 3) // 4)`
              : `((${valueExpr}.trim_end_matches('=').len() * 3) / 4)`
          : dialect === 'ts'
            ? `${valueExpr}.byteLength`
            : dialect === 'python'
              ? `len(${valueExpr})`
              : `${valueExpr}.len()`;
    const andOp = dialect === 'python' ? 'and' : '&&';
    out.push({
      cond: `(${lenExpr} >= ${t.lenBounds.min} ${andOp} ${lenExpr} <= ${t.lenBounds.max})`,
      msg: `E506: ${label} byte length out of bounds.`,
    });
    return out;
  }

  if (t.kind === 'list' || t.kind === 'set') {
    const binder = `_el${depth}`;
    const inner = emitRecursiveRefinementChecks(t.elem, binder, dialect, `${label}[]`, ctx, depth + 1, true);
    if (inner.length === 0) return out;
    const joined = andAll(
      inner.map(c => c.cond),
      dialect,
    );
    const cond =
      dialect === 'ts'
        ? `${valueExpr}.every((${binder}) => ${joined})`
        : dialect === 'python'
          ? `all(${joined} for ${binder} in ${valueExpr})`
          : `${valueExpr}.iter().all(|${binder}| ${joined})`;
    out.push({ cond: `(${cond})`, msg: `E506: ${label} element failed refinement check.` });
    return out;
  }

  if (t.kind === 'map') {
    const kb = `_mk${depth}`;
    const vb = `_mv${depth}`;
    const kChecks = emitRecursiveRefinementChecks(t.key, kb, dialect, `${label}.key`, ctx, depth + 1, true);
    const vChecks = emitRecursiveRefinementChecks(t.value, vb, dialect, `${label}.value`, ctx, depth + 1, true);
    if (kChecks.length === 0 && vChecks.length === 0) return out;
    const joined = andAll(
      [...kChecks, ...vChecks].map(c => c.cond),
      dialect,
    );
    const cond =
      dialect === 'ts'
        ? `(Array.isArray(${valueExpr}) ? ${valueExpr} : [...${valueExpr}.entries()]).every(([${kb}, ${vb}]) => ${joined})`
        : dialect === 'python'
          ? `all(${joined} for ${kb}, ${vb} in ${valueExpr}.items())`
          : `${valueExpr}.iter().all(|(${kb}, ${vb})| ${joined})`;
    out.push({ cond: `(${cond})`, msg: `E506: ${label} map entry failed refinement check.` });
    return out;
  }

  if (t.kind === 'option') {
    const ob = `_opt${depth}`;
    const inner = emitRecursiveRefinementChecks(
      t.elem,
      dialect === 'ts' ? valueExpr : dialect === 'python' ? valueExpr : ob,
      dialect,
      `${label}?`,
      ctx,
      depth + 1,
      dialect === 'rust',
    );
    if (inner.length === 0) return out;
    const joined = andAll(
      inner.map(c => c.cond),
      dialect,
    );
    const optNullCheck =
      ctx.optionMode === 'nullish'
        ? `${valueExpr} === null || ${valueExpr} === undefined`
        : `${valueExpr} === ${ctx.optionMode === 'undefined' || ctx.optionMode === 'omit' ? 'undefined' : 'null'}`;
    const cond =
      dialect === 'ts'
        ? `(${optNullCheck} || ${joined})`
        : dialect === 'python'
          ? `(${valueExpr} is None or ${joined})`
          : `${valueExpr}.as_ref().map_or(true, |${ob}| ${joined})`;
    out.push({ cond: `(${cond})`, msg: `E506: ${label} option payload failed refinement check.` });
    return out;
  }

  if (t.kind === 'tuple') {
    for (let i = 0; i < t.elems.length; i++) {
      const elemExpr = dialect === 'rust' ? `(${valueExpr}.${i})` : `${valueExpr}[${i}]`;
      out.push(...emitRecursiveRefinementChecks(t.elems[i]!, elemExpr, dialect, `${label}.${i}`, ctx, depth + 1, isRustRef));
    }
    return out;
  }

  if (t.kind === 'record') {
    for (const [fName, fType] of t.fields.entries()) {
      if (t.restField !== undefined && fName === t.restField.name) continue;
      const wireField = dialect === 'ts' && ctx.resolveFieldName !== undefined ? ctx.resolveFieldName(fName, t) : fName;
      const fieldExpr = dialect === 'python' ? `${valueExpr}[${JSON.stringify(fName)}]` : `${valueExpr}.${wireField}`;
      out.push(...emitRecursiveRefinementChecks(fType, fieldExpr, dialect, `${label}.${fName}`, ctx, depth + 1, isRustRef));
    }
    if (t.where !== undefined) {
      const predCond = ctx.emitPredicate(t.where, dialect, { selfExpr: valueExpr, selfType: t });
      if (predCond === null) {
        ctx.unsupported.push(`where predicate on record ${label}`);
      } else {
        out.push({ cond: `(${predCond})`, msg: `E506: ${label} violates record invariant.` });
      }
    }
    return out;
  }

  if (t.kind === 'result') {
    const errKey = ctx.resultErrKey ?? 'error';
    if (dialect === 'ts') {
      out.push({
        cond: `(${valueExpr} !== null && typeof ${valueExpr} === "object" && typeof ${valueExpr}.ok === "boolean" && (${valueExpr}.ok ? "value" in ${valueExpr} : ${JSON.stringify(errKey)} in ${valueExpr}))`,
        msg: `E506: ${label} returned malformed Result discriminant/payload.`,
      });
    } else if (dialect === 'python') {
      out.push({
        cond: `(isinstance(${valueExpr}, dict) and isinstance(${valueExpr}.get("ok"), bool) and (("value" in ${valueExpr}) if ${valueExpr}["ok"] else ("error" in ${valueExpr})))`,
        msg: `E506: ${label} returned malformed Result discriminant/payload.`,
      });
    }
    const okVar = dialect === 'rust' ? `_ok${depth}` : dialect === 'python' ? `${valueExpr}["value"]` : `${valueExpr}.value`;
    const errVar = dialect === 'rust' ? `_er${depth}` : dialect === 'python' ? `${valueExpr}["error"]` : `${valueExpr}.${errKey}`;
    const okChecks = emitRecursiveRefinementChecks(t.ok, okVar, dialect, `${label}.ok`, ctx, depth + 1, dialect === 'rust');
    const errChecks = emitRecursiveRefinementChecks(t.err, errVar, dialect, `${label}.err`, ctx, depth + 1, dialect === 'rust');
    if (okChecks.length === 0 && errChecks.length === 0) return out;
    const okCond = andAll(
      okChecks.map(c => c.cond),
      dialect,
    );
    const errCond = andAll(
      errChecks.map(c => c.cond),
      dialect,
    );
    const cond =
      dialect === 'ts'
        ? `(${valueExpr}.ok ? ${okCond} : ${errCond})`
        : dialect === 'python'
          ? `(${okCond} if ${valueExpr}.get("ok") is True else ${errCond})`
          : `(match &${valueExpr} { Ok(${okVar}) => ${okCond}, Err(${errVar}) => ${errCond} })`;
    out.push({ cond: `(${cond})`, msg: `E506: ${label} Result payload failed refinement check.` });
    return out;
  }

  if (t.kind === 'union') {
    const armsTs: string[] = [];
    const armsPy: string[] = [];
    const armsRs: string[] = [];
    const toPascal = (s: string): string =>
      s
        .split(/[_-]/)
        .filter(p => p.length > 0)
        .map(p => p[0]!.toUpperCase() + p.slice(1))
        .join('');
    let hasAnyCheck = false;
    const tagKey = ctx.unionTagKey ?? 'tag';

    for (const [vName, posArgs] of t.variants.entries()) {
      const namedF = t.namedVariants?.get(vName);
      if (namedF !== undefined && namedF.length > 0) {
        const checksTs: RefinementCheck[] = [];
        const checksPy: RefinementCheck[] = [];
        const checksRs: RefinementCheck[] = [];
        const rsFieldNames: string[] = [];
        for (const f of namedF) {
          rsFieldNames.push(f.name);
          const wireField = ctx.resolveFieldName !== undefined ? ctx.resolveFieldName(f.name, t) : f.name;
          checksTs.push(
            ...emitRecursiveRefinementChecks(
              f.type,
              `${valueExpr}.${wireField}`,
              'ts',
              `${label}.${vName}.${f.name}`,
              ctx,
              depth + 1,
              false,
            ),
          );
          checksPy.push(
            ...emitRecursiveRefinementChecks(
              f.type,
              `${valueExpr}[${JSON.stringify(f.name)}]`,
              'python',
              `${label}.${vName}.${f.name}`,
              ctx,
              depth + 1,
              false,
            ),
          );
          checksRs.push(...emitRecursiveRefinementChecks(f.type, f.name, 'rust', `${label}.${vName}.${f.name}`, ctx, depth + 1, true));
        }
        if (checksTs.length > 0 || checksPy.length > 0 || checksRs.length > 0) hasAnyCheck = true;
        armsTs.push(
          `(${valueExpr}.${tagKey} !== ${JSON.stringify(vName)} || ${andAll(
            checksTs.map(c => c.cond),
            'ts',
          )})`,
        );
        armsPy.push(
          `(${valueExpr}.get(${JSON.stringify(tagKey)}) != ${JSON.stringify(vName)} or ${andAll(
            checksPy.map(c => c.cond),
            'python',
          )})`,
        );
        armsRs.push(
          `${t.name}::${toPascal(vName)} { ${rsFieldNames.join(', ')} } => ${andAll(
            checksRs.map(c => c.cond),
            'rust',
          )}`,
        );
      } else if (posArgs.length === 1) {
        const pVar = `_uv${depth}_0`;
        const checksTs = emitRecursiveRefinementChecks(posArgs[0]!, `${valueExpr}.value`, 'ts', `${label}.${vName}`, ctx, depth + 1, false);
        const checksPy = emitRecursiveRefinementChecks(
          posArgs[0]!,
          `${valueExpr}["value"]`,
          'python',
          `${label}.${vName}`,
          ctx,
          depth + 1,
          false,
        );
        const checksRs = emitRecursiveRefinementChecks(posArgs[0]!, pVar, 'rust', `${label}.${vName}`, ctx, depth + 1, true);
        if (checksTs.length > 0 || checksPy.length > 0 || checksRs.length > 0) hasAnyCheck = true;
        armsTs.push(
          `(${valueExpr}.${tagKey} !== ${JSON.stringify(vName)} || ${andAll(
            checksTs.map(c => c.cond),
            'ts',
          )})`,
        );
        armsPy.push(
          `(${valueExpr}.get(${JSON.stringify(tagKey)}) != ${JSON.stringify(vName)} or ${andAll(
            checksPy.map(c => c.cond),
            'python',
          )})`,
        );
        armsRs.push(
          `${t.name}::${toPascal(vName)}(${pVar}) => ${andAll(
            checksRs.map(c => c.cond),
            'rust',
          )}`,
        );
      } else if (posArgs.length > 1) {
        const checksTs: RefinementCheck[] = [];
        const checksPy: RefinementCheck[] = [];
        const checksRs: RefinementCheck[] = [];
        const rsBinds: string[] = [];
        for (let i = 0; i < posArgs.length; i++) {
          const pv = `_uv${depth}_${i}`;
          rsBinds.push(pv);
          checksTs.push(
            ...emitRecursiveRefinementChecks(
              posArgs[i]!,
              `${valueExpr}.values[${i}]`,
              'ts',
              `${label}.${vName}.${i}`,
              ctx,
              depth + 1,
              false,
            ),
          );
          checksPy.push(
            ...emitRecursiveRefinementChecks(
              posArgs[i]!,
              `${valueExpr}["values"][${i}]`,
              'python',
              `${label}.${vName}.${i}`,
              ctx,
              depth + 1,
              false,
            ),
          );
          checksRs.push(...emitRecursiveRefinementChecks(posArgs[i]!, pv, 'rust', `${label}.${vName}.${i}`, ctx, depth + 1, true));
        }
        if (checksTs.length > 0 || checksPy.length > 0 || checksRs.length > 0) hasAnyCheck = true;
        armsTs.push(
          `(${valueExpr}.${tagKey} !== ${JSON.stringify(vName)} || ${andAll(
            checksTs.map(c => c.cond),
            'ts',
          )})`,
        );
        armsPy.push(
          `(${valueExpr}.get(${JSON.stringify(tagKey)}) != ${JSON.stringify(vName)} or ${andAll(
            checksPy.map(c => c.cond),
            'python',
          )})`,
        );
        armsRs.push(
          `${t.name}::${toPascal(vName)}(${rsBinds.join(', ')}) => ${andAll(
            checksRs.map(c => c.cond),
            'rust',
          )}`,
        );
      } else {
        armsRs.push(`${t.name}::${toPascal(vName)} => true`);
      }
    }
    if (!hasAnyCheck) return out;
    const cond =
      dialect === 'ts'
        ? andAll(armsTs, 'ts')
        : dialect === 'python'
          ? andAll(armsPy, 'python')
          : `(match &${valueExpr} { ${armsRs.join(', ')} })`;
    out.push({ cond: `(${cond})`, msg: `E506: ${label} union variant payload failed refinement check.` });
    return out;
  }

  return out;
}
