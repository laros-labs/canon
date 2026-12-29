/**
 * Pure recursive `Bytes` defensive-copy expression generator shared across TS, Python, and Rust
 * `extern fn` and `port` `op` runtime guards (`G02`).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { typeContainsBytes, typeContainsRawBytesOrTypeParam } from './contracts.ts';
import type { SemType } from '../types.ts';

export interface TsDeepCopyBytesOptions {
  readonly resultErrKey?: 'value' | 'error';
  readonly bytesEncoding?: 'raw' | 'hex' | 'base64' | 'base64url';
  readonly resolveBytesEncoding?: (t: SemType) => 'raw' | 'hex' | 'base64' | 'base64url';
  readonly resolveFieldName?: (canonField: string, ownerType?: SemType) => string;
}

/** Generates a deep immutable-snapshot expression for `valueExpr` in TypeScript. */
export function tsDeepCopyBytesExpr(
  t: SemType,
  valueExpr: string,
  resultErrKeyOrOpts: 'value' | 'error' | TsDeepCopyBytesOptions = 'error',
): string {
  const opts: TsDeepCopyBytesOptions = typeof resultErrKeyOrOpts === 'string' ? { resultErrKey: resultErrKeyOrOpts } : resultErrKeyOrOpts;
  const encFor = (st: SemType): 'raw' | 'hex' | 'base64' | 'base64url' =>
    opts.resolveBytesEncoding !== undefined ? opts.resolveBytesEncoding(st) : (opts.bytesEncoding ?? 'base64');
  const isRawBytes = (st: SemType): boolean => encFor(st) === 'raw';
  if (!typeContainsRawBytesOrTypeParam(t, isRawBytes)) return valueExpr;
  if (!typeContainsBytes(t)) return valueExpr;
  const resultErrKey = opts.resultErrKey ?? 'error';
  const fieldName = (k: string, owner?: SemType): string => (opts.resolveFieldName !== undefined ? opts.resolveFieldName(k, owner) : k);
  switch (t.kind) {
    case 'bytes':
      return isRawBytes(t) ? `new Uint8Array(${valueExpr})` : valueExpr;
    case 'option':
      return `(${valueExpr} === null || ${valueExpr} === undefined ? ${valueExpr} : ${tsDeepCopyBytesExpr(t.elem, valueExpr, opts)})`;
    case 'list':
    case 'set':
      return `(${valueExpr}).map((_b) => ${tsDeepCopyBytesExpr(t.elem, '_b', opts)})`;
    case 'map':
      return `new Map([...(${valueExpr}).entries()].map(([_k, _v]) => [${tsDeepCopyBytesExpr(t.key, '_k', opts)}, ${tsDeepCopyBytesExpr(t.value, '_v', opts)}]))`;
    case 'tuple':
      return `[${t.elems.map((el, i) => tsDeepCopyBytesExpr(el, `(${valueExpr})[${i}]`, opts)).join(', ')}] as const`;
    case 'result':
      return `((_r) => (_r.ok ? { ok: true as const, value: ${tsDeepCopyBytesExpr(t.ok, '_r.value', opts)} } : { ok: false as const, ${resultErrKey}: ${tsDeepCopyBytesExpr(t.err, `_r.${resultErrKey}`, opts)} }))(${valueExpr})`;
    case 'record': {
      const entries = [...t.fields.entries()].map(([k, ft]) => {
        const wf = fieldName(k, t);
        return `${JSON.stringify(wf)}: ${tsDeepCopyBytesExpr(ft, `(${valueExpr})[${JSON.stringify(wf)}]`, opts)}`;
      });
      return `{ ${entries.join(', ')} }`;
    }
    case 'refined_alias':
      if (t.base.kind === 'bytes') return isRawBytes(t) ? `new Uint8Array(${valueExpr})` : valueExpr;
      return tsDeepCopyBytesExpr(t.base, valueExpr, opts);
    case 'union': {
      // Tagged/named union variants fall back to deep recursive clone over variant payloads & named fields.
      const arms: string[] = [];
      for (const [vName, argTypes] of t.variants.entries()) {
        if (!argTypes.some(a => typeContainsBytes(a))) continue;
        arms.push(`(_u.tag === ${JSON.stringify(vName)} || _u.kind === ${JSON.stringify(vName)}) ? _deepCopyBytes(_u)`);
      }
      if (t.namedVariants !== undefined) {
        for (const [vName, fields] of t.namedVariants.entries()) {
          if (!fields.some(f => typeContainsBytes(f.type))) continue;
          const copied = fields
            .map(f => {
              const wf = fieldName(f.name, t);
              return `${JSON.stringify(wf)}: ${tsDeepCopyBytesExpr(f.type, `_u[${JSON.stringify(wf)}]`, opts)}`;
            })
            .join(', ');
          arms.push(`(_u.tag === ${JSON.stringify(vName)} || _u.kind === ${JSON.stringify(vName)}) ? { ..._u, ${copied} }`);
        }
      }
      return arms.length > 0 ? `((_u) => _deepCopyBytes(_u))(${valueExpr})` : valueExpr;
    }
    default:
      return `_deepCopyBytes(${valueExpr})`;
  }
}

/** Generates a deep immutable-snapshot expression for `valueExpr` in Python. */
export function pyDeepCopyBytesExpr(t: SemType, valueExpr: string): string {
  if (!typeContainsBytes(t)) return valueExpr;
  switch (t.kind) {
    case 'bytes':
      return `bytes(${valueExpr})`;
    case 'option':
      return `(None if (${valueExpr}) is None else ${pyDeepCopyBytesExpr(t.elem, valueExpr)})`;
    case 'list':
      return `[${pyDeepCopyBytesExpr(t.elem, '_b')} for _b in (${valueExpr})]`;
    case 'set':
      return `frozenset(${pyDeepCopyBytesExpr(t.elem, '_b')} for _b in (${valueExpr}))`;
    case 'map':
      return `{${pyDeepCopyBytesExpr(t.key, '_k')}: ${pyDeepCopyBytesExpr(t.value, '_v')} for _k, _v in (${valueExpr}).items()}`;
    case 'tuple':
      return `(${t.elems.map((el, i) => pyDeepCopyBytesExpr(el, `(${valueExpr})[${i}]`)).join(', ')}${t.elems.length === 1 ? ',' : ''})`;
    case 'record': {
      const entries = [...t.fields.entries()].map(
        ([k, ft]) => `${JSON.stringify(k)}: ${pyDeepCopyBytesExpr(ft, `(${valueExpr})[${JSON.stringify(k)}]`)}`,
      );
      return `{${entries.join(', ')}}`;
    }
    case 'refined_alias':
      return pyDeepCopyBytesExpr(t.base, valueExpr);
    case 'union':
      return `_deep_copy_bytes(${valueExpr})`;
    default:
      return `_deep_copy_bytes(${valueExpr})`;
  }
}

/** Generates a deep owned-clone expression for `valueExpr` in Rust (Edition 2024). */
export function rsDeepCopyBytesExpr(t: SemType, valueExpr: string, byRef = false): string {
  if (!typeContainsBytes(t)) return byRef ? `(${valueExpr}).clone()` : valueExpr;
  switch (t.kind) {
    case 'bytes':
      return `(${valueExpr}).to_vec()`;
    case 'option':
      return `(${valueExpr}).as_ref().map(|_b| ${rsDeepCopyBytesExpr(t.elem, '_b', true)})`;
    case 'list':
    case 'set':
      return `(${valueExpr}).iter().map(|_b| ${rsDeepCopyBytesExpr(t.elem, '_b', true)}).collect()`;
    case 'result':
      return `match &(${valueExpr}) { Ok(_v) => Ok(${rsDeepCopyBytesExpr(t.ok, '_v', true)}), Err(_e) => Err(${rsDeepCopyBytesExpr(t.err, '_e', true)}) }`;
    case 'tuple':
      return `(${t.elems.map((el, i) => rsDeepCopyBytesExpr(el, `(${valueExpr}).${i}`, byRef)).join(', ')}${t.elems.length === 1 ? ',' : ''})`;
    case 'map':
      return `(${valueExpr}).iter().map(|(_k, _v)| (${rsDeepCopyBytesExpr(t.key, '_k', true)}, ${rsDeepCopyBytesExpr(t.value, '_v', true)})).collect()`;
    case 'refined_alias':
      return rsDeepCopyBytesExpr(t.base, valueExpr, byRef);
    case 'union': {
      const renderArm = (
        vName: string,
        items: readonly { readonly bind: string; readonly type: SemType; readonly label?: string }[],
        braces: boolean,
      ): string => {
        if (items.length === 0) {
          return braces ? `${t.name}::${vName} {} => ${t.name}::${vName} {}` : `${t.name}::${vName} => ${t.name}::${vName}`;
        }
        const pats = items.map(it => it.bind).join(', ');
        const vals = items
          .map(it => {
            const expr = rsDeepCopyBytesExpr(it.type, it.bind, true);
            return it.label !== undefined ? `${it.label}: ${expr}` : expr;
          })
          .join(', ');
        const open = braces ? ' { ' : '(';
        const close = braces ? ' }' : ')';
        return `${t.name}::${vName}${open}${pats}${close} => ${t.name}::${vName}${open}${vals}${close}`;
      };
      const named = t.namedVariants ?? new Map();
      const arms: string[] = [];
      for (const [v, ts] of t.variants.entries()) {
        const nf = named.get(v);
        if (nf !== undefined) {
          arms.push(
            renderArm(
              v,
              nf.map((f: { readonly name: string; readonly type: SemType }) => ({ bind: f.name, type: f.type, label: f.name })),
              true,
            ),
          );
        } else {
          arms.push(
            renderArm(
              v,
              ts.map((at, i) => ({ bind: `_a${i}`, type: at })),
              false,
            ),
          );
        }
      }
      for (const [v, nf] of named.entries()) {
        if (t.variants.has(v)) continue;
        arms.push(
          renderArm(
            v,
            nf.map((f: { readonly name: string; readonly type: SemType }) => ({ bind: f.name, type: f.type, label: f.name })),
            true,
          ),
        );
      }
      return arms.length > 0 ? `match &(${valueExpr}) { ${arms.join(', ')} }` : `(${valueExpr}).clone()`;
    }
    default:
      return `(${valueExpr}).clone()`;
  }
}
