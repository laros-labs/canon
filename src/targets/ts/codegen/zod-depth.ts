/**
 * Recursion-depth helper emitter for Zod 4 `rec` unions and records
 * (split from `zod-codec.ts` to keep files <= 400 lines).
 */

import { codecForTypeEntry, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveVariantCodecOptions, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { resolveUnionTagMeta, wireVariantTagLiteral } from './app-codec-wire.ts';
import { typeKey } from './names.ts';

function typeContainsTarget(t: SemType, targetKey: string, seen: Set<string> = new Set()): boolean {
  if (t.kind === 'refined_alias') return typeKey(t.area, t.name) === targetKey || typeContainsTarget(t.base, targetKey, seen);
  const u = unwrapType(t);
  if ('area' in u && 'name' in u && typeof u.area === 'string' && typeof u.name === 'string') {
    const k = typeKey(u.area, u.name);
    if (k === targetKey) return true;
    if (seen.has(k)) return false;
    seen.add(k);
  }
  switch (u.kind) {
    case 'option':
    case 'list':
    case 'set':
      return typeContainsTarget(u.elem, targetKey, seen);
    case 'result':
      return typeContainsTarget(u.ok, targetKey, seen) || typeContainsTarget(u.err, targetKey, seen);
    case 'tuple':
      return u.elems.some(e => typeContainsTarget(e, targetKey, seen));
    case 'map':
      return typeContainsTarget(u.key, targetKey, seen) || typeContainsTarget(u.value, targetKey, seen);
    case 'record':
      return [...u.fields.values()].some(ft => typeContainsTarget(ft, targetKey, seen));
    case 'union':
      return [...u.variants.entries()].some(([vn, ats]) =>
        (u.namedVariants?.get(vn)?.map(f => f.type) ?? ats).some(a => typeContainsTarget(a, targetKey, seen)),
      );
    default:
      return false;
  }
}

function dedupeMaxExpr(parts: readonly string[]): string | null {
  const unique = [...new Set(parts)];
  if (unique.length === 0) return null;
  return unique.length === 1 ? unique[0]! : `Math.max(${unique.join(', ')})`;
}

function emitRecordRestDepthExpr(
  objExpr: string,
  fixedWireKeys: readonly string[],
  rest: NonNullable<Extract<SemType, { kind: 'record' }>['restField']>,
  targetKey: string,
  depthFn: string,
  opts: CodecOptions,
  meta: AppCodecMeta,
  seen: ReadonlySet<string>,
): string | null {
  const valInner = emitDepthChildExpr('_ev', rest.valueType, targetKey, depthFn, opts, meta, seen);
  if (valInner === null) return null;
  const fixedLit = JSON.stringify(fixedWireKeys);
  const valsExpr =
    fixedWireKeys.length === 0
      ? 'Object.values(_ro)'
      : `Object.entries(_ro).filter(([_ek]) => !${fixedLit}.includes(_ek)).map(([, _ev]) => _ev)`;
  return `((_ro: unknown) => typeof _ro === "object" && _ro !== null && !Array.isArray(_ro) ? Math.max(cur, ...${valsExpr}.map((_ev: unknown) => ${valInner})) : cur)(${objExpr})`;
}

function emitDepthChildExpr(
  valExpr: string,
  t: SemType,
  targetKey: string,
  depthFn: string,
  opts: CodecOptions,
  meta: AppCodecMeta,
  seen: ReadonlySet<string> = new Set(),
): string | null {
  if (!typeContainsTarget(t, targetKey)) return null;
  if (t.kind === 'refined_alias')
    return typeKey(t.area, t.name) === targetKey
      ? `${depthFn}(${valExpr}, cur + 1)`
      : emitDepthChildExpr(valExpr, t.base, targetKey, depthFn, opts, meta, seen);
  const u = unwrapType(t);
  if ('area' in u && 'name' in u && typeof u.area === 'string' && typeof u.name === 'string') {
    const k = typeKey(u.area, u.name);
    if (k === targetKey) return `${depthFn}(${valExpr}, cur + 1)`;
    if (seen.has(k)) return null;
    seen = new Set([...seen, k]);
  }
  switch (u.kind) {
    case 'option': {
      const inner = emitDepthChildExpr(
        needsBoxedOption(u.elem) ? `(${valExpr} as { readonly value?: unknown })?.value` : valExpr,
        u.elem,
        targetKey,
        depthFn,
        opts,
        meta,
        seen,
      );
      if (inner === null) return null;
      return needsBoxedOption(u.elem)
        ? `((${valExpr} as { readonly tag?: unknown })?.tag === "some" ? ${inner} : cur)`
        : `(${valExpr} != null ? ${inner} : cur)`;
    }
    case 'list':
    case 'set': {
      const inner = emitDepthChildExpr('_el', u.elem, targetKey, depthFn, opts, meta, seen);
      return inner !== null
        ? `((_arr: unknown) => Array.isArray(_arr) ? Math.max(cur, ..._arr.map((_el: unknown) => ${inner})) : cur)(${valExpr})`
        : null;
    }
    case 'map': {
      const ki = emitDepthChildExpr('(Array.isArray(_pair) ? _pair[0] : undefined)', u.key, targetKey, depthFn, opts, meta, seen);
      const vi = emitDepthChildExpr('(Array.isArray(_pair) ? _pair[1] : undefined)', u.value, targetKey, depthFn, opts, meta, seen);
      const parts = [ki, vi].filter((x): x is string => x !== null);
      return parts.length > 0
        ? `((_arr: unknown) => Array.isArray(_arr) ? Math.max(cur, ..._arr.map((_pair: unknown) => ${parts.length === 1 ? parts[0]! : `Math.max(${parts.join(', ')})`})) : cur)(${valExpr})`
        : null;
    }
    case 'tuple': {
      const parts = u.elems
        .map((el, i) => emitDepthChildExpr(`(${valExpr} as readonly unknown[])?.[${i}]`, el, targetKey, depthFn, opts, meta, seen))
        .filter((x): x is string => x !== null);
      return dedupeMaxExpr(parts);
    }
    case 'record': {
      const rOpts =
        u.area !== undefined && u.name !== undefined
          ? codecForTypeEntry(u.area, u.name, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec)
          : opts;
      const rest = u.restField;
      const fixedEntries = [...u.fields.entries()].filter(([fn]) => rest === undefined || fn !== rest.name);
      const fixedWireKeys = fixedEntries.map(([fn]) => resolveWireFieldName(fn, rOpts));
      const parts = fixedEntries
        .map(([, ft], i) =>
          emitDepthChildExpr(
            `(${valExpr} as Record<string, unknown>)?.[${JSON.stringify(fixedWireKeys[i]!)}]`,
            ft,
            targetKey,
            depthFn,
            rOpts,
            meta,
            seen,
          ),
        )
        .filter((x): x is string => x !== null);
      if (rest !== undefined) {
        const restExpr = emitRecordRestDepthExpr(valExpr, fixedWireKeys, rest, targetKey, depthFn, rOpts, meta, seen);
        if (restExpr !== null) parts.push(restExpr);
      }
      return dedupeMaxExpr(parts);
    }
    case 'union': {
      const uOpts =
        u.area !== undefined && u.name !== undefined
          ? codecForTypeEntry(u.area, u.name, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec)
          : opts;
      const isUntagged = uOpts.union_style === 'untagged_exclusive' || uOpts.union_style === 'untagged';
      const parts: string[] = [];
      for (const [vn, argTs] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        if (nf !== undefined) {
          const vOpts = resolveVariantCodecOptions(
            uOpts,
            vn,
            nf.map(f => f.name),
          );
          for (const f of nf) {
            const expr = emitDepthChildExpr(
              `(${valExpr} as Record<string, unknown>)?.[${JSON.stringify(resolveWireFieldName(f.name, vOpts))}]`,
              f.type,
              targetKey,
              depthFn,
              vOpts,
              meta,
              seen,
            );
            if (expr !== null) parts.push(expr);
          }
        } else {
          argTs.forEach((at, i) => {
            const src = isUntagged
              ? argTs.length === 1
                ? valExpr
                : `(Array.isArray(${valExpr}) ? ${valExpr}[${i}] : undefined)`
              : `((${valExpr} as Record<string, unknown>)?.[${JSON.stringify(uOpts.content_field ?? 'args')}] as unknown[])?.[${i}]`;
            const expr = emitDepthChildExpr(src, at, targetKey, depthFn, uOpts, meta, seen);
            if (expr !== null) parts.push(expr);
          });
        }
      }
      return dedupeMaxExpr(parts);
    }
    default:
      return null;
  }
}

export function emitTypeDepthHelper(
  tsName: string,
  targetKey: string,
  u: Extract<SemType, { kind: 'union' | 'record' }>,
  opts: CodecOptions,
  meta: AppCodecMeta,
): string[] {
  const fnName = `_depth_${tsName}`;
  const bodyLines: string[] = [];
  if (u.kind === 'record') {
    const rest = u.restField;
    const fixedEntries = [...u.fields.entries()].filter(([fn]) => rest === undefined || fn !== rest.name);
    const fixedWireKeys: string[] = [];
    const seenLines = new Set<string>();
    const pushUnique = (stmt: string): void => {
      if (!seenLines.has(stmt)) {
        seenLines.add(stmt);
        bodyLines.push(`  ${stmt}`);
      }
    };
    for (const [fn, ft] of fixedEntries) {
      const wk = resolveWireFieldName(fn, opts);
      fixedWireKeys.push(wk);
      const expr = emitDepthChildExpr(`o[${JSON.stringify(wk)}]`, ft, targetKey, fnName, opts, meta, new Set([targetKey]));
      if (expr !== null) pushUnique(`m = Math.max(m, ${expr});`);
    }
    if (rest !== undefined) {
      const restExpr = emitRecordRestDepthExpr('o', fixedWireKeys, rest, targetKey, fnName, opts, meta, new Set([targetKey]));
      if (restExpr !== null) pushUnique(`m = Math.max(m, ${restExpr});`);
    }
  } else {
    const isUntagged = opts.union_style === 'untagged_exclusive' || opts.union_style === 'untagged';
    const untaggedChecks = new Set<string>();
    for (const [vn, argTs] of u.variants) {
      const nf = u.namedVariants?.get(vn);
      const { tagField, wireTag } = resolveUnionTagMeta(vn, u.namedVariants !== undefined && u.namedVariants.size > 0, opts);
      const checks: string[] = [];
      if (nf !== undefined) {
        const vOpts = resolveVariantCodecOptions(
          opts,
          vn,
          nf.map(f => f.name),
        );
        nf.forEach(f => {
          const wk = resolveWireFieldName(f.name, vOpts);
          const expr = emitDepthChildExpr(`o[${JSON.stringify(wk)}]`, f.type, targetKey, fnName, vOpts, meta, new Set([targetKey]));
          if (expr !== null) checks.push(`m = Math.max(m, ${expr});`);
        });
      } else {
        argTs.forEach((at, i) => {
          const src = isUntagged
            ? argTs.length === 1
              ? 'v'
              : `(Array.isArray(v) ? v[${i}] : undefined)`
            : `(o[${JSON.stringify(opts.content_field ?? 'args')}] as unknown[])?.[${i}]`;
          const expr = emitDepthChildExpr(src, at, targetKey, fnName, opts, meta, new Set([targetKey]));
          if (expr !== null) checks.push(`m = Math.max(m, ${expr});`);
        });
      }
      if (checks.length === 0) continue;
      if (isUntagged) {
        for (const c of checks) untaggedChecks.add(c);
      } else {
        const uniqueChecks = [...new Set(checks)];
        bodyLines.push(`  if (o[${JSON.stringify(tagField)}] === ${wireVariantTagLiteral(wireTag)}) { ${uniqueChecks.join(' ')} }`);
      }
    }
    for (const c of untaggedChecks) bodyLines.push(`  ${c}`);
  }
  const usesO = bodyLines.some(l => /\bo\b/.test(l));
  const out = [
    `function ${fnName}(v: unknown, cur = 1): number {`,
    '  if (typeof v !== "object" || v === null) return 0;',
    usesO ? '  const o = v as Record<string, unknown>; let m = cur;' : '  let m = cur;',
    ...bodyLines,
    '  return m;',
    '}',
  ];
  return out;
}
