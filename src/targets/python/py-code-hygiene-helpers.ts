/**
 * Extracted AST-hydration, import-resolution, and bound-context helpers for
 * `py-code-hygiene.ts` (keeps both files well under the 600-line ceiling).
 */

import { posix as pathPosix } from 'node:path';
import type { CodeExprAst } from '../../core/code-hygiene/code-ast.ts';
import { recordCodeHygieneDiag } from '../../core/code-hygiene/code-hygiene-pipeline.ts';
import { isStrongRecitationLawBody } from '../../core/code-hygiene/code-twins-and-tests.ts';
import type { HygieneConfig } from '../../core/config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type Severity } from '../../core/diagnostics.ts';
import { isExternalArea } from '../../core/env.ts';
import { collectBoundAdapterCandidatePaths } from '../../core/hygiene-canon.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { unwrapTopImplies } from '../../core/ir/temporal.ts';
import { visitIrExpr } from '../../core/ir/visit.ts';
import { toPosixPath } from '../../core/paths.ts';
import { clauseMatchesTarget, type TargetAnalysisContext } from '../../core/target.ts';

export interface RawCodeExpr {
  readonly kind: string;
  readonly [key: string]: unknown;
}

export interface RawPyFn {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly paramNames: readonly string[];
  readonly body: RawCodeExpr;
  readonly referencedDomainTypes: readonly string[];
}

export interface RawPyHonesty {
  readonly importsOracle: boolean;
  readonly importsGenRules: boolean;
  readonly passthroughFns: readonly { readonly name: string; readonly line: number }[];
  readonly hollowHandlers: readonly { readonly kind: string; readonly line: number; readonly col: number; readonly name: string }[];
  readonly typeIgnores: readonly { readonly line: number; readonly col: number; readonly snippet: string }[];
  readonly rawJsonLoads: readonly { readonly line: number; readonly col: number; readonly name: string }[];
  readonly castBypasses: readonly { readonly line: number; readonly col: number; readonly name: string }[];
}

export interface RawPyExport {
  readonly name: string;
  readonly kind: string;
  readonly line: number;
  readonly endLine: number;
  readonly inDunderAll: boolean;
  readonly usedInternally: boolean;
  readonly isEntrypointDecorated: boolean;
  readonly isMetaValue: boolean;
}

export interface RawPyFileEntry {
  readonly path: string;
  readonly isTest: boolean;
  readonly exports: readonly RawPyExport[];
  readonly imports: readonly { readonly module: string; readonly level: number; readonly names: readonly string[] }[];
  readonly dunderAll: readonly string[];
  readonly honesty: RawPyHonesty | null;
}

export interface RawPyRecord {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly kind: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly baseNames: readonly string[];
}

export interface RawPyTest {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly assertionCount: number;
  readonly onlyTrivialAssertions: boolean;
  readonly mocksSubjectUnderTest: boolean;
  readonly calledFns: readonly string[];
  readonly constAssertFns: readonly string[];
  readonly allConstArgs: boolean;
  readonly normalizedSkeletonKey: string;
  readonly nodeCount: number;
}

export interface PyCodeHygieneOut {
  readonly files: readonly RawPyFileEntry[];
  readonly fns: readonly RawPyFn[];
  readonly records: readonly RawPyRecord[];
  readonly tests: readonly RawPyTest[];
}

export function emitHygieneDiag(
  diags: Diagnostic[],
  hygiene: HygieneConfig,
  code: 'W534' | 'W535' | 'W536' | 'W537',
  severity: Severity,
  file: string,
  symbol: string,
  line: number,
  col: number,
  endLine: number,
  message: string,
  ratchetSuffix: string,
  hint?: string,
): void {
  recordCodeHygieneDiag(diags, hygiene, code, file, symbol, ratchetSuffix, () => {
    const span = makeSpan({ line, col, offset: 0 }, { line: Math.max(line, endLine), col: Math.max(col + 1, 2), offset: 0 });
    return makeDiagnostic(code, file, span, message, { severity, ...(hint ? { hint } : {}) });
  });
}

export function hydrateExpr(raw: RawCodeExpr): CodeExprAst {
  switch (raw.kind) {
    case 'int':
      return { kind: 'int', value: BigInt(String(raw.value)) };
    case 'field':
      return { kind: 'field', target: hydrateExpr(raw.target as RawCodeExpr), name: String(raw.name) };
    case 'index':
      return { kind: 'index', target: hydrateExpr(raw.target as RawCodeExpr), index: hydrateExpr(raw.index as RawCodeExpr) };
    case 'unary':
      return { kind: 'unary', op: raw.op as 'not' | '-', operand: hydrateExpr(raw.operand as RawCodeExpr) };
    case 'binary':
      return {
        kind: 'binary',
        op: raw.op as Extract<CodeExprAst, { kind: 'binary' }>['op'],
        left: hydrateExpr(raw.left as RawCodeExpr),
        right: hydrateExpr(raw.right as RawCodeExpr),
      };
    case 'in_list':
      return {
        kind: 'in_list',
        negated: Boolean(raw.negated),
        target: hydrateExpr(raw.target as RawCodeExpr),
        items: (raw.items as RawCodeExpr[]).map(hydrateExpr),
      };
    case 'if_expr':
      return {
        kind: 'if_expr',
        cond: hydrateExpr(raw.cond as RawCodeExpr),
        thenExpr: hydrateExpr(raw.thenExpr as RawCodeExpr),
        elseExpr: hydrateExpr(raw.elseExpr as RawCodeExpr),
      };
    case 'switch_expr':
      return {
        kind: 'switch_expr',
        scrutinee: hydrateExpr(raw.scrutinee as RawCodeExpr),
        cases: (raw.cases as { values: RawCodeExpr[]; body: RawCodeExpr }[]).map(c => ({
          values: c.values.map(hydrateExpr),
          body: hydrateExpr(c.body),
        })),
        ...(raw.defaultExpr !== undefined ? { defaultExpr: hydrateExpr(raw.defaultExpr as RawCodeExpr) } : {}),
      };
    case 'list_quant':
      return {
        kind: 'list_quant',
        op: raw.op as 'any' | 'all',
        list: hydrateExpr(raw.list as RawCodeExpr),
        item: String(raw.item),
        predicate: hydrateExpr(raw.predicate as RawCodeExpr),
      };
    case 'call':
      return { kind: 'call', name: String(raw.name), args: (raw.args as RawCodeExpr[]).map(hydrateExpr) };
    default:
      return raw as unknown as CodeExprAst;
  }
}

export function resolveImportCandidates(fromFile: string, mod: string, level: number): readonly string[] {
  let base: string;
  if (level > 0) {
    const dir = pathPosix.dirname(toPosixPath(fromFile));
    const parts = dir === '.' ? [] : dir.split('/').filter(Boolean);
    const up = level - 1;
    if (up > parts.length) return [];
    const relParts = [...parts.slice(0, parts.length - up), ...(mod ? mod.split('.').filter(Boolean) : [])];
    base = relParts.join('/');
  } else {
    base = mod.replace(/\./g, '/');
  }
  const clean = base.replace(/^\/+|\/+$/g, '');
  if (clean.length === 0) return [];
  const out = [`${clean}.py`, `${clean}/__init__.py`];
  if (!clean.startsWith('src/')) {
    out.push(`src/${clean}.py`, `src/${clean}/__init__.py`);
  }
  return out;
}

function resolveBindCandidates(areaFile: string, mod: string): readonly string[] {
  const normMod = toPosixPath(mod).replace(/^\.\//, '');
  if (toPosixPath(mod).startsWith('.')) {
    const joined = pathPosix.normalize(pathPosix.join(pathPosix.dirname(toPosixPath(areaFile)), toPosixPath(mod)));
    return joined.endsWith('.py') ? [joined] : [joined, `${joined}.py`, `${joined}/__init__.py`];
  }
  return normMod.endsWith('.py') ? [normMod] : [...resolveImportCandidates('', normMod, 0), normMod];
}

const PY_BUILTIN_TYPES: ReadonlySet<string> = new Set([
  'dict',
  'list',
  'set',
  'tuple',
  'str',
  'int',
  'float',
  'bool',
  'bytes',
  'object',
  'Any',
]);

export function collectBoundContext(ctx: TargetAnalysisContext): {
  readonly adapterFiles: ReadonlySet<string>;
  readonly boundFiles: ReadonlySet<string>;
  readonly boundExportKeys: ReadonlySet<string>;
  readonly exhaustiveBoundFns: ReadonlySet<string>;
  readonly ownedPatterns: readonly string[];
  readonly domainTypes: readonly string[];
} {
  const adapterFiles = new Set<string>(collectBoundAdapterCandidatePaths(ctx.program, true));
  const boundFiles = new Set<string>(adapterFiles);
  const boundExportKeys = new Set<string>();
  const exhaustiveBoundFns = new Set<string>();
  const ownedPatterns: string[] = [];
  const domainTypes = new Set<string>();

  for (const area of ctx.program.areaOrder) {
    if (isExternalArea(area)) continue;
    for (const td of area.types.values()) {
      if (!PY_BUILTIN_TYPES.has(td.name)) domainTypes.add(td.name);
    }
    for (const pat of ctx.config.code_areas[area.areaName] ?? []) ownedPatterns.push(pat);
    const irArea = getOrLowerArea(area, ctx.program);
    const exhaustiveLawRefs = new Set<string>();
    for (const law of irArea.laws) {
      if (law.mode !== 'pure' || law.where !== undefined || unwrapTopImplies(law.body) !== null || !isStrongRecitationLawBody(law.body))
        continue;
      visitIrExpr(law.body, node => {
        if (node.kind === 'call' && (node.target.kind === 'binds_fn' || node.target.kind === 'rule')) {
          exhaustiveLawRefs.add(node.target.name);
        }
      });
    }
    for (const cl of area.header.clauses) {
      if (cl.kind === 'owns_code') {
        for (const p of cl.paths) ownedPatterns.push(p.value);
      } else if (cl.kind === 'binds_fn' || cl.kind === 'binds_schema' || cl.kind === 'binds_adapter') {
        if (!clauseMatchesTarget(cl.forTarget?.name, 'python')) continue;
        const expName = cl.endpoint.exportName.name;
        for (const c of resolveBindCandidates(area.file, cl.endpoint.module.value)) {
          if (cl.kind !== 'binds_schema') boundFiles.add(c);
          if (cl.kind === 'binds_adapter') adapterFiles.add(c);
          boundExportKeys.add(`${c}::${expName}`);
        }
        if (cl.kind === 'binds_fn' && exhaustiveLawRefs.has(cl.name.name)) {
          exhaustiveBoundFns.add(expName);
          exhaustiveBoundFns.add(cl.name.name);
        }
      }
    }
  }
  return { adapterFiles, boundFiles, boundExportKeys, exhaustiveBoundFns, ownedPatterns, domainTypes: [...domainTypes] };
}
