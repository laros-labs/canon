/**
 * Pure helper lowering Canon builtins, membership (`in` / `not in`), and `Result`/`Option`
 * constructors (`ok`, `err`, `some`, `none`) inside `extern fn` and `port op` contract guards
 * across TypeScript, Python, and Rust.
 *
 * Extracted from `contract-expr-emit.ts` to keep both files well under the 600-line limit.
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { unwrapType, type SemType } from '../types.ts';

export type ContractBuiltinDialect = 'ts' | 'python' | 'rust';

export interface ContractBuiltinEmitOptions {
  readonly resultErrKey?: 'value' | 'error';
  readonly optionMode?: 'null' | 'undefined' | 'omit' | 'nullish';
  readonly intMode?: 'bigint' | 'number';
  readonly bytesEncoding?: 'raw' | 'hex' | 'base64' | 'base64url';
  readonly resolveBytesEncoding?: (t: SemType) => 'raw' | 'hex' | 'base64' | 'base64url';
  readonly flags?: { usesDecimal: boolean; usesTypedEq: boolean };
}

/** Resolves effective `Bytes` encoding for a type in contract/guard emitters (TS defaults to `'base64'`). */
export function resolveContractBytesEncoding(
  t: SemType | undefined,
  dialect: ContractBuiltinDialect,
  opts?: Pick<ContractBuiltinEmitOptions, 'bytesEncoding' | 'resolveBytesEncoding'>,
): 'raw' | 'hex' | 'base64' | 'base64url' {
  if (dialect !== 'ts') return 'raw';
  if (opts?.resolveBytesEncoding !== undefined && t !== undefined) return opts.resolveBytesEncoding(t);
  return opts?.bytesEncoding ?? 'base64';
}

function isRustStringLit(code: string): boolean {
  return code.length >= 2 && code.startsWith('"') && code.endsWith('"');
}

function isRustNonCopyType(t: SemType | undefined): boolean {
  if (t === undefined) return false;
  const u = unwrapType(t);
  switch (u.kind) {
    case 'string':
    case 'decimal':
    case 'list':
    case 'set':
    case 'map':
    case 'record':
    case 'bytes':
    case 'union':
    case 'option':
    case 'result':
    case 'tuple':
    case 'type_param':
      return true;
    default:
      return false;
  }
}

function rsOwnedArg(code: string, type: SemType | undefined): string {
  if (isRustStringLit(code)) return `${code}.to_string()`;
  if (isRustNonCopyType(type)) return `(${code}).clone()`;
  return code;
}

/** Emits target code for an unboxed wire/extern `none` literal honoring `optionMode`. */
export function emitContractNoneLiteral(dialect: ContractBuiltinDialect, opts?: ContractBuiltinEmitOptions): string {
  if (dialect === 'rust') return 'None';
  if (dialect === 'python') return 'None';
  return opts?.optionMode === 'undefined' || opts?.optionMode === 'omit' ? 'undefined' : 'null';
}

/** Emits target code for `item in container` / `item not in container`. */
export function emitContractMembershipExpr(
  op: 'in' | 'not in',
  itemCode: string,
  containerCode: string,
  containerType: SemType | undefined,
  dialect: ContractBuiltinDialect,
): string {
  const u = containerType !== undefined ? unwrapType(containerType) : undefined;
  let positive: string;
  if (u?.kind === 'string') {
    positive =
      dialect === 'ts'
        ? `${containerCode}.includes(${itemCode})`
        : dialect === 'python'
          ? `(${itemCode} in ${containerCode})`
          : `${containerCode}.contains(${isRustStringLit(itemCode) ? itemCode : `&${itemCode}`})`;
  } else if (u?.kind === 'map') {
    positive =
      dialect === 'ts'
        ? `${containerCode}.has(${itemCode})`
        : dialect === 'python'
          ? `(${itemCode} in ${containerCode})`
          : `${containerCode}.contains_key(${isRustStringLit(itemCode) ? itemCode : `&${itemCode}`})`;
  } else {
    // list / set / fallback
    positive =
      dialect === 'ts'
        ? `${containerCode}.some((_el) => _canonEq(_el, ${itemCode}))`
        : dialect === 'python'
          ? `(${itemCode} in ${containerCode})`
          : isRustStringLit(itemCode)
            ? `${containerCode}.iter().any(|_el| _el == ${itemCode})`
            : `${containerCode}.contains(&${itemCode})`;
  }
  if (op === 'in') return positive;
  return dialect === 'python' ? `(not (${positive}))` : `(!(${positive}))`;
}

function emitOptionPresentCheck(
  optCode: string,
  wantSome: boolean,
  dialect: ContractBuiltinDialect,
  opts?: ContractBuiltinEmitOptions,
): string {
  if (dialect === 'rust') return wantSome ? `${optCode}.is_some()` : `${optCode}.is_none()`;
  if (dialect === 'python') return wantSome ? `(${optCode} is not None)` : `(${optCode} is None)`;
  const mode = opts?.optionMode ?? 'null';
  if (mode === 'undefined' || mode === 'omit') return wantSome ? `(${optCode} !== undefined)` : `(${optCode} === undefined)`;
  if (mode === 'nullish') {
    return wantSome ? `(${optCode} !== null && ${optCode} !== undefined)` : `(${optCode} === null || ${optCode} === undefined)`;
  }
  return wantSome ? `(${optCode} !== null)` : `(${optCode} === null)`;
}

/** Set of builtin function / constructor names directly lowerable inside contract guards. */
export const CONTRACT_LOWERABLE_BUILTINS: ReadonlySet<string> = new Set([
  'len',
  'byte_len',
  'is_empty',
  'trim',
  'lower',
  'upper',
  'abs',
  'min',
  'max',
  'is_ok',
  'is_err',
  'is_some',
  'is_none',
  'unwrap_or',
  'starts_with',
  'ends_with',
  'contains',
  'ok',
  'err',
  'some',
]);

/** Lowers extended string/collection/Option/Result contract builtins across TS, Python, and Rust. */
export function emitContractExtendedBuiltin(
  fnName: string,
  args: readonly string[],
  argTypes: readonly (SemType | undefined)[],
  dialect: ContractBuiltinDialect,
  opts?: ContractBuiltinEmitOptions,
): string | null {
  const a0 = args[0];
  const a1 = args[1];
  const t0 = argTypes[0];
  const t1 = argTypes[1];
  switch (fnName) {
    case 'starts_with':
      if (a0 === undefined || a1 === undefined) return null;
      return dialect === 'ts'
        ? `${a0}.startsWith(${a1})`
        : dialect === 'python'
          ? `${a0}.startswith(${a1})`
          : `${a0}.starts_with(${isRustStringLit(a1) ? a1 : `&${a1}`})`;
    case 'ends_with':
      if (a0 === undefined || a1 === undefined) return null;
      return dialect === 'ts'
        ? `${a0}.endsWith(${a1})`
        : dialect === 'python'
          ? `${a0}.endswith(${a1})`
          : `${a0}.ends_with(${isRustStringLit(a1) ? a1 : `&${a1}`})`;
    case 'contains':
      if (a0 === undefined || a1 === undefined) return null;
      return emitContractMembershipExpr('in', a1, a0, t0, dialect);
    case 'ok':
      if (a0 === undefined) return null;
      return dialect === 'ts'
        ? `{ ok: true, value: ${a0} }`
        : dialect === 'python'
          ? `{"ok": True, "value": ${a0}}`
          : `Ok(${rsOwnedArg(a0, t0)})`;
    case 'err': {
      if (a0 === undefined) return null;
      const errKey = opts?.resultErrKey ?? 'value';
      return dialect === 'ts'
        ? `{ ok: false, ${errKey}: ${a0} }`
        : dialect === 'python'
          ? `{"ok": False, ${JSON.stringify(errKey)}: ${a0}}`
          : `Err(${rsOwnedArg(a0, t0)})`;
    }
    case 'some': {
      if (a0 === undefined) return null;
      if (dialect === 'rust') return `Some(${rsOwnedArg(a0, t0)})`;
      return `(${a0})`;
    }
    case 'is_some':
      if (a0 === undefined) return null;
      return emitOptionPresentCheck(a0, true, dialect, opts);
    case 'is_none':
      if (a0 === undefined) return null;
      return emitOptionPresentCheck(a0, false, dialect, opts);
    case 'unwrap_or': {
      if (a0 === undefined || a1 === undefined) return null;
      if (dialect === 'rust') return `(${a0}).clone().unwrap_or(${rsOwnedArg(a1, t1)})`;
      if (dialect === 'python') return `(lambda _o: _o if _o is not None else (${a1}))(${a0})`;
      const mode = opts?.optionMode ?? 'null';
      const check =
        mode === 'undefined' || mode === 'omit'
          ? '_o !== undefined'
          : mode === 'nullish'
            ? '_o !== null && _o !== undefined'
            : '_o !== null';
      return `((_o) => ${check} ? _o : (${a1}))(${a0})`;
    }
    default:
      return null;
  }
}
