import type { AppCodecMeta } from '../../../core/app-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import type { AreaExternDepPlan } from '../../../core/glue/extern-deps.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey } from './names.ts';

export interface LocalAtomInfo {
  readonly name: string;
  readonly bound: number;
  readonly sem: Extract<SemType, { kind: 'atom' }>;
  readonly tsName: string;
}

export interface LocalEntityInfo {
  readonly name: string;
  readonly bound: number;
  readonly sem: Extract<SemType, { kind: 'entity' }>;
  readonly tsName: string;
}

export type { TemporalEntry } from '../../../core/ir/temporal.ts';

export interface CompileContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly ctxVar: string;
  readonly vars: Map<string, string>;
  readonly varTypes: Map<string, SemType>;
  readonly nextCtxVar?: string;
  readonly memVar?: string;
  readonly readEntityFn?: string;
  readonly readerCallCtxExpr?: string;
  readonly selfType?: SemType;
  readonly temporalSlots: Map<IrExpr, number>;
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly ruleFnByKey: ReadonlyMap<string, string>;
  readonly isReaderByKey: ReadonlyMap<string, boolean>;
  readonly tmpCounter: { value: number };
  readonly decimalRuntime?: 'builtin' | 'metior';
  readonly stripGhost?: boolean;
  readonly refinementHelpers?: Map<string, { readonly name: string; readonly lines: readonly string[] }>;
  readonly externDepPlan?: AreaExternDepPlan;
  readonly externCodecMeta?: AppCodecMeta;
  readonly activeExternVar?: string;
  readonly activeExternOwners?: readonly string[];
  readonly activeRecScc?: ReadonlySet<string>;
}

/** Formats the `ctx` parameter declaration for a `StateReader` rule or query in `ownerAreaName`. */
export function formatAreaReaderCtxParam(ownerAreaName: string, baseCtx: CompileContext): string {
  if (ownerAreaName === baseCtx.area.areaName) return 'ctx: EvalCtx';
  const ownerArea = baseCtx.program.areas.get(ownerAreaName);
  const needed = [ownerAreaName, ...(ownerArea ? [...ownerArea.transitiveReadsAreas] : [])];
  const pickKeys = needed.map(a => JSON.stringify(a)).join(' | ');
  return `ctx: { readonly state: { readonly imported: Pick<ImportedStates, ${pickKeys}> }; readonly tentative?: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>; readonly tentativeArea?: string }`;
}

export function cloneCompileCtx(
  ctx: CompileContext,
  overrides?: Partial<{
    area: AreaEnv;
    ctxVar: string;
    vars: Map<string, string>;
    varTypes: Map<string, SemType>;
    nextCtxVar: string | undefined;
    memVar: string;
    readEntityFn: string | undefined;
    readerCallCtxExpr: string | undefined;
    selfType: SemType | undefined;
    decimalRuntime: 'builtin' | 'metior' | undefined;
    stripGhost: boolean | undefined;
    activeExternVar: string | undefined;
    activeExternOwners: readonly string[] | undefined;
    activeRecScc: ReadonlySet<string> | undefined;
  }>,
): CompileContext {
  return {
    area: overrides?.area ?? ctx.area,
    program: ctx.program,
    ctxVar: overrides?.ctxVar ?? ctx.ctxVar,
    vars: overrides?.vars ?? new Map(ctx.vars),
    varTypes: overrides?.varTypes ?? new Map(ctx.varTypes),
    nextCtxVar: overrides !== undefined && 'nextCtxVar' in overrides ? overrides.nextCtxVar : ctx.nextCtxVar,
    memVar: overrides?.memVar ?? ctx.memVar,
    readEntityFn: overrides !== undefined && 'readEntityFn' in overrides ? overrides.readEntityFn : ctx.readEntityFn,
    readerCallCtxExpr: overrides !== undefined && 'readerCallCtxExpr' in overrides ? overrides.readerCallCtxExpr : ctx.readerCallCtxExpr,
    selfType: overrides !== undefined && 'selfType' in overrides ? overrides.selfType : ctx.selfType,
    temporalSlots: ctx.temporalSlots,
    tsNameByKey: ctx.tsNameByKey,
    ruleFnByKey: ctx.ruleFnByKey,
    isReaderByKey: ctx.isReaderByKey,
    tmpCounter: ctx.tmpCounter,
    decimalRuntime: overrides !== undefined && 'decimalRuntime' in overrides ? overrides.decimalRuntime : ctx.decimalRuntime,
    stripGhost: overrides !== undefined && 'stripGhost' in overrides ? overrides.stripGhost : ctx.stripGhost,
    refinementHelpers: ctx.refinementHelpers,
    ...(ctx.externDepPlan !== undefined ? { externDepPlan: ctx.externDepPlan } : {}),
    ...(ctx.externCodecMeta !== undefined ? { externCodecMeta: ctx.externCodecMeta } : {}),
    ...(overrides !== undefined && 'activeExternVar' in overrides
      ? overrides.activeExternVar !== undefined
        ? { activeExternVar: overrides.activeExternVar }
        : {}
      : ctx.activeExternVar !== undefined
        ? { activeExternVar: ctx.activeExternVar }
        : {}),
    ...(overrides !== undefined && 'activeRecScc' in overrides
      ? overrides.activeRecScc !== undefined
        ? { activeRecScc: overrides.activeRecScc }
        : {}
      : ctx.activeRecScc !== undefined
        ? { activeRecScc: ctx.activeRecScc }
        : {}),
    ...(overrides !== undefined && 'activeExternOwners' in overrides
      ? overrides.activeExternOwners !== undefined
        ? { activeExternOwners: overrides.activeExternOwners }
        : {}
      : ctx.activeExternOwners !== undefined
        ? { activeExternOwners: ctx.activeExternOwners }
        : {}),
  };
}

export function nextTmp(ctx: CompileContext, prefix = '_t'): string {
  return `${prefix}${++ctx.tmpCounter.value}`;
}

/** Scans TypeScript/JS code invoking `onIdent(start, end)` for every identifier outside strings, comments, and templates. */
export function scanTsCodeIdentifiers(code: string, onIdent: (start: number, end: number) => void): void {
  const n = code.length;
  const tplBraceStack: number[] = [];
  let i = 0;
  let inTemplateText = false;

  const isIdentStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  const isIdentPart = (c: number): boolean => isIdentStart(c) || (c >= 48 && c <= 57);

  while (i < n) {
    if (inTemplateText) {
      const ch = code.charCodeAt(i);
      if (ch === 92) {
        i += 2;
        continue;
      }
      if (ch === 96) {
        inTemplateText = false;
        i++;
        continue;
      }
      if (ch === 36 && i + 1 < n && code.charCodeAt(i + 1) === 123) {
        inTemplateText = false;
        tplBraceStack.push(1);
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    const ch = code.charCodeAt(i);
    if (ch === 47 && i + 1 < n && code.charCodeAt(i + 1) === 47) {
      while (i < n && code.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (ch === 47 && i + 1 < n && code.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i + 1 < n && !(code.charCodeAt(i) === 42 && code.charCodeAt(i + 1) === 47)) i++;
      i += 2;
      continue;
    }
    if (ch === 39 || ch === 34) {
      const q = ch;
      i++;
      while (i < n) {
        const sc = code.charCodeAt(i);
        if (sc === 92) {
          i += 2;
          continue;
        }
        i++;
        if (sc === q) break;
      }
      continue;
    }
    if (ch === 96) {
      inTemplateText = true;
      i++;
      continue;
    }
    if (tplBraceStack.length > 0) {
      if (ch === 123) {
        tplBraceStack[tplBraceStack.length - 1]!++;
        i++;
        continue;
      }
      if (ch === 125) {
        const top = tplBraceStack[tplBraceStack.length - 1]! - 1;
        if (top === 0) {
          tplBraceStack.pop();
          inTemplateText = true;
        } else {
          tplBraceStack[tplBraceStack.length - 1] = top;
        }
        i++;
        continue;
      }
    }
    if (isIdentStart(ch)) {
      const start = i++;
      while (i < n && isIdentPart(code.charCodeAt(i))) i++;
      onIdent(start, i);
      continue;
    }
    i++;
  }
}

export function collectReferencedIdents(code: string): Set<string> {
  const out = new Set<string>();
  scanTsCodeIdentifiers(code, (start, end) => {
    let p = start - 1;
    while (p >= 0 && (code.charCodeAt(p) === 32 || code.charCodeAt(p) === 9)) p--;
    const isMemberAccess = p >= 0 && code.charCodeAt(p) === 46 && (p - 1 < 0 || code.charCodeAt(p - 1) !== 46);
    if (!isMemberAccess) {
      out.add(code.slice(start, end));
    }
  });
  return out;
}

/** Returns `true` if `ident` is referenced in `code` outside strings, comments, and `.prop` accesses. */
export function hasIdentUsage(code: string, ident: string): boolean {
  return collectReferencedIdents(code).has(ident);
}

/** Emits a deterministic, type-directed TypeScript comparator expression for `t`. */
export function compareFnExprForType(t: SemType, ctx: CompileContext, depth = 0): string {
  if (depth > 6) return 'canonCompare';
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'lattice') {
    const tsName = ctx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
    return `((x: ${tsName}, y: ${tsName}) => ORDINAL_${tsName}[x] - ORDINAL_${tsName}[y])`;
  }
  if (u.kind === 'union') {
    const tsName = ctx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
    const armChecks: string[] = [];
    for (const [vn, argTs] of u.variants) {
      if (argTs.length === 0) continue;
      const cmpParts = argTs.map(
        (at, i) =>
          `const c${i} = (${compareFnExprForType(at, ctx, depth + 1)})((x as { readonly args: readonly unknown[] }).args[${i}] as never, (y as { readonly args: readonly unknown[] }).args[${i}] as never); if (c${i} !== 0) return c${i};`,
      );
      armChecks.push(`if (x.kind === ${JSON.stringify(vn)}) { ${cmpParts.join(' ')} return 0; }`);
    }
    return `((x: ${tsName}, y: ${tsName}): number => { const ko = ORDINAL_${tsName}[x.kind] - ORDINAL_${tsName}[y.kind]; if (ko !== 0) return ko; ${armChecks.join(' ')} return 0; })`;
  }
  if (u.kind === 'subset') {
    const parentKey = typeKey(u.parentEnum.area, u.parentEnum.name);
    const parentName = ctx.tsNameByKey.get(parentKey) ?? sanitizeIdent(u.parentEnum.name);
    return `((x: ${parentName}, y: ${parentName}) => ORDINAL_${parentName}[x] - ORDINAL_${parentName}[y])`;
  }
  if (u.kind === 'string' || u.kind === 'opaque') return 'compareCodePoints';
  if (u.kind === 'bytes') return 'cmpBytes';
  if (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration') return 'compareBigInt';
  if (u.kind === 'decimal') return 'cmpCanonDecimal';
  if (u.kind === 'interval') {
    const tsName = resolveTypeNameTS(u, ctx);
    const elCmp = compareFnExprForType(u.elem, ctx, depth + 1);
    return `((x: ${tsName}, y: ${tsName}): number => { const cs = (${elCmp})(x.start, y.start); return cs !== 0 ? cs : (${elCmp})(x.end, y.end); })`;
  }
  if (u.kind === 'atom' || u.kind === 'entity') return 'compareHandles';
  if (u.kind === 'tuple') {
    const tsName = resolveTypeNameTS(u, ctx);
    const steps = u.elems.map(
      (et, i) => `{ const c = (${compareFnExprForType(et, ctx, depth + 1)})(x[${i}], y[${i}]); if (c !== 0) return c; }`,
    );
    return `((x: ${tsName}, y: ${tsName}): number => { ${steps.join(' ')} return 0; })`;
  }
  if (u.kind === 'record') {
    const tsName = resolveTypeNameTS(u, ctx);
    const steps: string[] = [];
    for (const [fn, ft] of u.fields) {
      const fCmp = compareFnExprForType(ft, ctx, depth + 1);
      steps.push(`{ const c = (${fCmp})(x.${fn}, y.${fn}); if (c !== 0) return c; }`);
    }
    return `((x: ${tsName}, y: ${tsName}): number => { ${steps.join(' ')} return 0; })`;
  }
  if (u.kind === 'option') {
    const tsName = resolveTypeNameTS(u, ctx);
    const elemCmp = compareFnExprForType(u.elem, ctx, depth + 1);
    if (needsBoxedOption(u.elem)) {
      return `((x: ${tsName}, y: ${tsName}): number => { if (x.tag !== y.tag) return x.tag === 'none' ? -1 : 1; if (x.tag === 'none') return 0; return (${elemCmp})((x as { readonly value: never }).value, (y as { readonly value: never }).value); })`;
    }
    return `((x: ${tsName}, y: ${tsName}): number => { if (x === null && y === null) return 0; if (x === null) return -1; if (y === null) return 1; return (${elemCmp})(x as never, y as never); })`;
  }
  if (u.kind === 'result') {
    const tsName = resolveTypeNameTS(u, ctx);
    const okCmp = compareFnExprForType(u.ok, ctx, depth + 1);
    const errCmp = compareFnExprForType(u.err, ctx, depth + 1);
    return `((x: ${tsName}, y: ${tsName}): number => { if (x.ok !== y.ok) return (x.ok ? 1 : 0) - (y.ok ? 1 : 0); return x.ok ? (${okCmp})(x.value as never, y.value as never) : (${errCmp})(x.value as never, y.value as never); })`;
  }
  if (u.kind === 'list' || u.kind === 'set') {
    const tsName = resolveTypeNameTS(u, ctx);
    const elCmp = compareFnExprForType(u.elem, ctx, depth + 1);
    return `((x: ${tsName}, y: ${tsName}): number => { const n = Math.min(x.length, y.length); for (let i = 0; i < n; i++) { const c = (${elCmp})(x[i]!, y[i]!); if (c !== 0) return c; } return x.length - y.length; })`;
  }
  if (u.kind === 'map') {
    const tsName = resolveTypeNameTS(u, ctx);
    const kCmp = compareFnExprForType(u.key, ctx, depth + 1);
    const vCmp = compareFnExprForType(u.value, ctx, depth + 1);
    return `((x: ${tsName}, y: ${tsName}): number => { const n = Math.min(x.length, y.length); for (let i = 0; i < n; i++) { const kc = (${kCmp})(x[i]![0], y[i]![0]); if (kc !== 0) return kc; const vc = (${vCmp})(x[i]![1], y[i]![1]); if (vc !== 0) return vc; } return x.length - y.length; })`;
  }
  return 'canonCompare';
}
