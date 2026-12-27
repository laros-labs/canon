/**
 * Python Semantic Code Hygiene runner (`W534`–`W537`):
 * - Pillar 1 (`W534`): pure Python `def` bodies vs `.canon` spec policy e-graph.
 * - Pillar 2 (`W535`): adapter oracle echoes, hollow hooks, and boundary cast/decode bypasses.
 * - Pillar 3 (`W536`): dead/test-only `owns code` exports and record/revision shadow twins.
 * - Pillar 6 (`W537`): vacuous tests, self-mocks, bound-fn constant recitations, and unrolled test clones.
 *
 * Delegates all verdicts to the pure Core classifiers in `src/core/code-hygiene/*`.
 */

import { posix as pathPosix } from 'node:path';
import type {
  CodeExportSymbol,
  CodeExprAst,
  CodeRecordKind,
  CodeRecordShape,
  CodeTestBlock,
} from '../../core/code-hygiene/code-ast.ts';
import { buildSpecPolicyEgraphIndex, matchCodeFnAgainstSpecPolicies } from '../../core/code-hygiene/code-egraph.ts';
import {
  analyzeCodeTestBlocks,
  evaluateAdapterHonesty,
  evaluateCodeExportLiveness,
  findCodeRecordAndRevisionTwins,
  isStrongRecitationLawBody,
} from '../../core/code-hygiene/code-twins-and-tests.ts';
import type { SpecHygieneMode } from '../../core/canon_guardrails.types.canon.ts';
import { effectiveCodeHygieneMode, isCodeHygieneAllowlisted } from '../../core/config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic, type DiagnosticCode, type Severity } from '../../core/diagnostics.ts';
import { isExternalArea } from '../../core/env.ts';
import { collectBoundAdapterCandidatePaths } from '../../core/hygiene-canon.ts';
import { attachCodeHygieneRatchetKey } from '../../core/hygiene-ratchet.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { unwrapTopImplies } from '../../core/ir/temporal.ts';
import { visitIrExpr } from '../../core/ir/visit.ts';
import { matchesGlobPattern, matchesOwnedPathPattern, toPosixPath } from '../../core/paths.ts';
import { clauseMatchesTarget, type TargetAnalysisContext } from '../../core/target.ts';
import { PY_AST_CODE_HYGIENE_SCRIPT } from './py-ast-code-hygiene.ts';
import { resolvePythonTargetConfig, runPythonJson } from './py-exec.ts';

interface RawCodeExpr {
  readonly kind: string;
  readonly [key: string]: unknown;
}

interface RawPyFn {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly paramNames: readonly string[];
  readonly body: RawCodeExpr;
  readonly referencedDomainTypes: readonly string[];
}

interface RawPyHonesty {
  readonly importsOracle: boolean;
  readonly importsGenRules: boolean;
  readonly passthroughFns: readonly { readonly name: string; readonly line: number }[];
  readonly hollowHandlers: readonly { readonly kind: string; readonly line: number; readonly col: number; readonly name: string }[];
  readonly typeIgnores: readonly { readonly line: number; readonly col: number; readonly snippet: string }[];
  readonly rawJsonLoads: readonly { readonly line: number; readonly col: number; readonly name: string }[];
  readonly castBypasses: readonly { readonly line: number; readonly col: number; readonly name: string }[];
}

interface RawPyExport {
  readonly name: string;
  readonly kind: string;
  readonly line: number;
  readonly endLine: number;
  readonly inDunderAll: boolean;
  readonly usedInternally: boolean;
  readonly isEntrypointDecorated: boolean;
  readonly isMetaValue: boolean;
}

interface RawPyFileEntry {
  readonly path: string;
  readonly isTest: boolean;
  readonly exports: readonly RawPyExport[];
  readonly imports: readonly { readonly module: string; readonly level: number; readonly names: readonly string[] }[];
  readonly dunderAll: readonly string[];
  readonly honesty: RawPyHonesty | null;
}

interface RawPyRecord {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly kind: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly baseNames: readonly string[];
}

interface RawPyTest {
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

interface PyCodeHygieneOut {
  readonly files: readonly RawPyFileEntry[];
  readonly fns: readonly RawPyFn[];
  readonly records: readonly RawPyRecord[];
  readonly tests: readonly RawPyTest[];
}

function emitHygieneDiag(
  diags: Diagnostic[],
  allowlist: readonly string[] | undefined,
  code: DiagnosticCode,
  severity: Severity,
  file: string,
  symbol: string,
  line: number,
  col: number,
  endLine: number,
  message: string,
  ratchetKey: string,
  hint?: string,
): void {
  if (isCodeHygieneAllowlisted(allowlist, file, symbol, code)) return;
  const span = makeSpan({ line, col, offset: 0 }, { line: Math.max(line, endLine), col: Math.max(col + 1, 2), offset: 0 });
  diags.push(attachCodeHygieneRatchetKey(makeDiagnostic(code, file, span, message, { severity, ...(hint ? { hint } : {}) }), ratchetKey));
}

function hydrateExpr(raw: RawCodeExpr): CodeExprAst {
  switch (raw.kind) {
    case 'int': return { kind: 'int', value: BigInt(String(raw.value)) };
    case 'field': return { kind: 'field', target: hydrateExpr(raw.target as RawCodeExpr), name: String(raw.name) };
    case 'index': return { kind: 'index', target: hydrateExpr(raw.target as RawCodeExpr), index: hydrateExpr(raw.index as RawCodeExpr) };
    case 'unary': return { kind: 'unary', op: raw.op as 'not' | '-', operand: hydrateExpr(raw.operand as RawCodeExpr) };
    case 'binary':
      return { kind: 'binary', op: raw.op as Extract<CodeExprAst, { kind: 'binary' }>['op'], left: hydrateExpr(raw.left as RawCodeExpr), right: hydrateExpr(raw.right as RawCodeExpr) };
    case 'in_list':
      return { kind: 'in_list', negated: Boolean(raw.negated), target: hydrateExpr(raw.target as RawCodeExpr), items: (raw.items as RawCodeExpr[]).map(hydrateExpr) };
    case 'if_expr':
      return { kind: 'if_expr', cond: hydrateExpr(raw.cond as RawCodeExpr), thenExpr: hydrateExpr(raw.thenExpr as RawCodeExpr), elseExpr: hydrateExpr(raw.elseExpr as RawCodeExpr) };
    case 'switch_expr':
      return {
        kind: 'switch_expr',
        scrutinee: hydrateExpr(raw.scrutinee as RawCodeExpr),
        cases: (raw.cases as { values: RawCodeExpr[]; body: RawCodeExpr }[]).map(c => ({ values: c.values.map(hydrateExpr), body: hydrateExpr(c.body) })),
        ...(raw.defaultExpr !== undefined ? { defaultExpr: hydrateExpr(raw.defaultExpr as RawCodeExpr) } : {}),
      };
    case 'list_quant':
      return { kind: 'list_quant', op: raw.op as 'any' | 'all', list: hydrateExpr(raw.list as RawCodeExpr), item: String(raw.item), predicate: hydrateExpr(raw.predicate as RawCodeExpr) };
    case 'call':
      return { kind: 'call', name: String(raw.name), args: (raw.args as RawCodeExpr[]).map(hydrateExpr) };
    default:
      return raw as unknown as CodeExprAst;
  }
}

function resolveImportCandidates(fromFile: string, mod: string, level: number): readonly string[] {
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

const modeToSeverity = (m: SpecHygieneMode): Severity | null => (m === 'hygiene_error' ? 'error' : m === 'hygiene_warn' ? 'warning' : null);

function resolveBindCandidates(areaFile: string, mod: string): readonly string[] {
  const normMod = toPosixPath(mod).replace(/^\.\//, '');
  if (toPosixPath(mod).startsWith('.')) {
    const joined = pathPosix.normalize(pathPosix.join(pathPosix.dirname(toPosixPath(areaFile)), toPosixPath(mod)));
    return joined.endsWith('.py') ? [joined] : [joined, `${joined}.py`, `${joined}/__init__.py`];
  }
  return normMod.endsWith('.py') ? [normMod] : [...resolveImportCandidates('', normMod, 0), normMod];
}

const PY_BUILTIN_TYPES: ReadonlySet<string> = new Set([
  'dict', 'list', 'set', 'tuple', 'str', 'int', 'float', 'bool', 'bytes', 'object', 'Any',
]);

function collectBoundContext(ctx: TargetAnalysisContext): {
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
      if (law.mode !== 'pure' || law.where !== undefined || unwrapTopImplies(law.body) !== null || !isStrongRecitationLawBody(law.body)) continue;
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

/** Runs Python Semantic Code Hygiene Pillars 1, 2, 3, and 6 (`W534`–`W537`). */
export function analyzePythonCodeHygiene(
  ctx: TargetAnalysisContext,
  nonGenFiles: readonly { readonly path: string; readonly content: string }[],
): readonly Diagnostic[] {
  const hy = ctx.config.hygiene;
  const mPolicy = effectiveCodeHygieneMode(hy, 'chk_policy_shadow', 'W534');
  const mHonesty = effectiveCodeHygieneMode(hy, 'chk_adapter_honesty', 'W535');
  const mIslands = effectiveCodeHygieneMode(hy, 'chk_code_islands', 'W536');
  const mTests = effectiveCodeHygieneMode(hy, 'chk_test_hygiene', 'W537');

  const sevPolicy = modeToSeverity(mPolicy);
  const sevHonesty = modeToSeverity(mHonesty);
  const sevIslands = modeToSeverity(mIslands);
  const sevTests = modeToSeverity(mTests);
  if (sevPolicy === null && sevHonesty === null && sevIslands === null && sevTests === null) return [];

  const pyFiles = nonGenFiles.filter(f => toPosixPath(f.path).endsWith('.py'));
  if (pyFiles.length === 0) return [];

  const { adapterFiles, boundFiles, boundExportKeys, exhaustiveBoundFns, ownedPatterns, domainTypes } = collectBoundContext(ctx);
  const pyBin = resolvePythonTargetConfig(ctx.config).python;
  const extracted = runPythonJson<Record<string, unknown>, PyCodeHygieneOut>(
    ctx.workspaceRoot,
    PY_AST_CODE_HYGIENE_SCRIPT,
    {
      files: pyFiles.map(f => {
        const norm = toPosixPath(f.path);
        return {
          path: norm,
          content: f.content,
          isTest: hy.test_patterns.some(pat => matchesGlobPattern(norm, pat)),
        };
      }),
      domainTypes,
      run: {
        policy: sevPolicy !== null,
        honesty: sevHonesty !== null,
        islands: sevIslands !== null,
        tests: sevTests !== null,
      },
    },
    120_000,
    pyBin,
  );
  if (!extracted.ok) return [];

  const diags: Diagnostic[] = [];
  const allowlist = hy.code_hygiene_allowlist;
  const isOwned = (fp: string) => ownedPatterns.some(pat => matchesOwnedPathPattern(fp, pat));

  // Pillar 1: W534 — Policy shadows against `.canon` e-graph
  if (sevPolicy !== null) {
    const index = buildSpecPolicyEgraphIndex(ctx.program, ctx.config);
    if (index.entries.length > 0) {
      for (const fn of extracted.data.fns) {
        const leafName = fn.name.includes('.') ? fn.name.slice(fn.name.lastIndexOf('.') + 1) : fn.name;
        const match = matchCodeFnAgainstSpecPolicies(
          {
            file: fn.file,
            name: leafName,
            line: fn.line,
            endLine: fn.endLine,
            paramNames: fn.paramNames,
            body: hydrateExpr(fn.body),
            referencedDomainTypes: fn.referencedDomainTypes,
            isBoundTarget: boundExportKeys.has(`${fn.file}::${leafName}`) || boundExportKeys.has(`${fn.file}::${fn.name}`),
            isGenerated: false,
          },
          index,
        );
        if (match.verdict !== 'policy_shadow_ok') {
          const pct = Math.round(match.similarity * 100);
          emitHygieneDiag(
            diags,
            allowlist,
            'W534',
            sevPolicy,
            fn.file,
            fn.name,
            fn.line,
            1,
            fn.endLine,
            `Function "${fn.name}" shadows spec policy "${match.matchedRule ?? 'unknown'}" (${pct}% match, ${match.verdict}).`,
            `W534|${fn.file}|${fn.name}|${match.matchedRule ?? match.verdict}`,
            'Reuse the generated Canon rule or bind this function via `binds fn`.',
          );
        }
      }
    }
  }

  // Pillar 2: W535 — Adapter honesty & boundary cast bypasses
  if (sevHonesty !== null) {
    const check = (flag: Parameters<typeof evaluateAdapterHonesty>[0], file: string, sym: string, line: number, col: number, msg: string, rkey: string, hint: string) => {
      const v = evaluateAdapterHonesty(flag);
      if (v !== 'adapter_honesty_ok') emitHygieneDiag(diags, allowlist, 'W535', sevHonesty, file, sym, line, col, line, `${msg} (${v}).`, rkey, hint);
    };
    const adFlag = { inAdapterOrBindsFile: true, importsGeneratedOracleOrRules: false, hasHollowHookOrSwallowedErr: false, inOwnedProdFile: false, hasDomainCastOrUncheckedParse: false };
    const owFlag = { inAdapterOrBindsFile: false, importsGeneratedOracleOrRules: false, hasHollowHookOrSwallowedErr: false, inOwnedProdFile: true, hasDomainCastOrUncheckedParse: true };
    for (const fe of extracted.data.files) {
      if (fe.honesty === null) continue;
      const inAdapter = adapterFiles.has(fe.path);
      const inBound = boundFiles.has(fe.path);
      const inOwned = !fe.isTest && isOwned(fe.path);
      const h = fe.honesty;
      const nonOwnedBindsEcho = inBound && !inAdapter && !inOwned && h.importsGenRules;
      if (inAdapter && (h.importsOracle || h.importsGenRules)) {
        check({ ...adFlag, importsGeneratedOracleOrRules: true }, fe.path, 'imports_oracle', 1, 1, `Adapter file "${fe.path}" imports generated Canon oracle/rules`, `W535|${fe.path}|oracle_echo`, 'Test adapters against real system behavior instead of echoing generated rules.');
      } else if ((inBound && !inAdapter && h.importsOracle) || nonOwnedBindsEcho) {
        check({ ...adFlag, importsGeneratedOracleOrRules: true }, fe.path, 'imports_oracle', 1, 1, `Bound file "${fe.path}" imports generated Canon oracle/rules`, `W535|${fe.path}|oracle_echo`, 'Keep bound functions independent from generated Canon rules/oracles.');
      } else if (inBound && !inAdapter && inOwned) {
        for (const pf of h.passthroughFns) {
          if (!boundExportKeys.has(`${fe.path}::${pf.name}`)) continue;
          check({ ...adFlag, importsGeneratedOracleOrRules: true }, fe.path, pf.name, pf.line, 1, `Bound function "${pf.name}" in "${fe.path}" is a direct passthrough to a generated Canon rule`, `W535|${fe.path}|passthrough|${pf.name}`, 'Implement or bind the underlying logic instead of wrapping the generated rule.');
        }
      }
      if (inAdapter) {
        for (const hh of h.hollowHandlers) {
          const what = hh.kind === 'except_pass' ? 'except: pass handler' : `method "${hh.name}" ignoring driver`;
          check({ ...adFlag, hasHollowHookOrSwallowedErr: true }, fe.path, hh.name, hh.line, hh.col, `Adapter/bound file "${fe.path}" contains hollow ${what}`, `W535|${fe.path}|hollow|${hh.kind}|${hh.name}`, 'Propagate errors or use the driver parameter directly.');
        }
      }
      if (inOwned) {
        for (const ti of h.typeIgnores) {
          check(owFlag, fe.path, 'type_ignore', ti.line, ti.col, `Production file "${fe.path}" suppresses domain typing with "# type: ignore"`, `W535|${fe.path}|type_ignore|${ti.line}`, 'Fix the domain type mismatch or decode with the generated Canon validator.');
        }
        for (const jl of h.rawJsonLoads) {
          check(owFlag, fe.path, jl.name, jl.line, jl.col, `Production file "${fe.path}" calls raw json.loads(...) in domain-typed "${jl.name}"`, `W535|${fe.path}|json_loads|${jl.name}`, 'Validate untrusted JSON via generated Canon decoders/Pydantic models.');
        }
        for (const cb of h.castBypasses) {
          check(owFlag, fe.path, cb.name, cb.line, cb.col, `Production file "${fe.path}" erases or bypasses domain typing with typing.cast(...) in "${cb.name}"`, `W535|${fe.path}|cast|${cb.name}`, 'Decode or convert domain values explicitly instead of calling typing.cast.');
        }
      }
    }
  }

  // Pillar 3: W536 — Export liveness & record/revision shadow twins
  if (sevIslands !== null) {
    const fileSet = new Set(extracted.data.files.map(f => f.path));
    const initEdges = new Map<string, Set<string>>();
    const initEdgesByFile = new Map<string, Set<string>>();
    const addEdge = (from: string, to: string) => {
      const s = initEdges.get(from) ?? new Set<string>();
      s.add(to); initEdges.set(from, s);
      const fk = from.slice(0, from.indexOf('::'));
      const fs = initEdgesByFile.get(fk) ?? new Set<string>();
      fs.add(to); initEdgesByFile.set(fk, fs);
    };
    const nonTestCallers = new Set<string>();
    const wildcardFiles = new Set<string>();
    for (const fe of extracted.data.files) {
      if (fe.isTest) continue;
      const isInit = fe.path.endsWith('/__init__.py') || fe.path === '__init__.py';
      for (const imp of fe.imports) {
        const hit = resolveImportCandidates(fe.path, imp.module, imp.level).find(c => fileSet.has(c));
        for (const nm of imp.names) {
          if (nm !== '*') {
            const subHit = resolveImportCandidates(fe.path, imp.module ? `${imp.module}.${nm}` : nm, imp.level).find(c => fileSet.has(c));
            if (subHit !== undefined) {
              if (isInit) addEdge(`${fe.path}::${nm}`, `${subHit}::*`);
              else wildcardFiles.add(subHit);
            }
          }
          if (hit === undefined) continue;
          if (nm === '*') {
            if (isInit) addEdge(`${fe.path}::*`, `${hit}::*`);
            else wildcardFiles.add(hit);
          } else {
            if (isInit && (fe.dunderAll.length === 0 || fe.dunderAll.includes(nm))) addEdge(`${fe.path}::${nm}`, `${hit}::${nm}`);
            if (!isInit) nonTestCallers.add(`${hit}::${nm}`);
          }
        }
      }
    }
    const reexported = new Set<string>();
    const queue = [...nonTestCallers, ...[...wildcardFiles].map(wf => `${wf}::*`)];
    const seenQ = new Set<string>(queue);
    const pushQ = (t: string) => { reexported.add(t); if (!seenQ.has(t)) { seenQ.add(t); queue.push(t); } };
    while (queue.length > 0) {
      const cur = queue.pop()!;
      const sep = cur.indexOf('::');
      const fk = cur.slice(0, sep);
      const sym = cur.slice(sep + 2);
      if (sym === '*') {
        for (const t of initEdgesByFile.get(fk) ?? []) pushQ(t);
      } else {
        for (const t of initEdges.get(cur) ?? []) pushQ(t);
        for (const t of initEdges.get(`${fk}::*`) ?? []) pushQ(t);
      }
    }

    const exports: CodeExportSymbol[] = [];
    for (const fe of extracted.data.files) {
      if (fe.isTest || !isOwned(fe.path)) continue;
      const isEntry = fe.path.endsWith('__main__.py') || fe.path.endsWith('/main.py') || fe.path === 'main.py';
      for (const ex of fe.exports) {
        if (!ex.inDunderAll && (ex.usedInternally || ex.isMetaValue)) continue;
        const key = `${fe.path}::${ex.name}`;
        exports.push({
          file: fe.path,
          name: ex.name,
          line: ex.line,
          endLine: ex.endLine,
          kind: ex.kind,
          isEntrypoint: isEntry || ex.isEntrypointDecorated,
          isBoundTarget: boundExportKeys.has(key),
          isReexported: reexported.has(key) || reexported.has(`${fe.path}::*`),
          hasNonTestCaller: nonTestCallers.has(key) || wildcardFiles.has(fe.path),
        });
      }
    }

    const records: CodeRecordShape[] = extracted.data.records.map(r => ({
      file: r.file,
      name: r.name,
      line: r.line,
      endLine: r.endLine,
      kind: r.kind as CodeRecordKind,
      fields: new Map(Object.entries(r.fields)),
      baseNames: r.baseNames,
    }));

    const twins = findCodeRecordAndRevisionTwins(records, ctx.program, ctx.config);
    const liveness = evaluateCodeExportLiveness(exports, twins);
    const reportedTwins = new Set<string>();

    for (const res of liveness) {
      if (res.verdict === 'code_decl_live_ok') continue;
      const sym = res.symbol;
      if (res.twin !== undefined) {
        reportedTwins.add(`${sym.file}::${sym.name}`);
        emitHygieneDiag(
          diags,
          allowlist,
          'W536',
          sevIslands,
          sym.file,
          sym.name,
          sym.line,
          1,
          sym.endLine,
          `Record "${sym.name}" in "${sym.file}" is a shadow twin of "${res.twin.twinName}" in "${res.twin.twinFile}" (${res.twin.reason}, ${Math.round(res.twin.similarity * 100)}%).`,
          `W536|${sym.file}|twin|${sym.name}`,
          'Consolidate the duplicate shape or inherit from the shared base model.',
        );
      } else {
        emitHygieneDiag(
          diags,
          allowlist,
          'W536',
          sevIslands,
          sym.file,
          sym.name,
          sym.line,
          1,
          sym.endLine,
          `Exported ${sym.kind} "${sym.name}" in "${sym.file}" has no non-test callers (${res.verdict}).`,
          `W536|${sym.file}|island|${sym.name}`,
          'Remove dead code, wire a production caller, or add to code_hygiene_allowlist.',
        );
      }
    }

    for (const t of twins) {
      if (reportedTwins.has(`${t.record.file}::${t.record.name}`)) continue;
      emitHygieneDiag(diags, allowlist, 'W536', sevIslands, t.record.file, t.record.name, t.record.line, 1, t.record.endLine, `Record "${t.record.name}" in "${t.record.file}" is a shadow twin of "${t.twinName}" in "${t.twinFile}" (${t.reason}, ${Math.round(t.similarity * 100)}%).`, `W536|${t.record.file}|twin|${t.record.name}`, 'Consolidate the duplicate shape or inherit from the shared base model.');
    }
  }

  // Pillar 6: W537 — Test hygiene
  if (sevTests !== null && extracted.data.tests.length > 0) {
    const testBlocks: CodeTestBlock[] = extracted.data.tests.map(t => ({
      file: t.file,
      name: t.name,
      line: t.line,
      endLine: t.endLine,
      assertionCount: t.assertionCount,
      onlyTrivialAssertions: t.onlyTrivialAssertions,
      mocksSubjectUnderTest: t.mocksSubjectUnderTest,
      recitesExhaustiveBoundFn:
        (t.allConstArgs && t.calledFns.length > 0 && t.calledFns.every(fn => exhaustiveBoundFns.has(fn))) ||
        t.constAssertFns.some(fn => exhaustiveBoundFns.has(fn)),
      calledBoundFns: t.calledFns,
      normalizedSkeletonKey: t.normalizedSkeletonKey,
      nodeCount: t.nodeCount,
    }));
    const results = analyzeCodeTestBlocks(testBlocks, exhaustiveBoundFns);
    const seenUnrolled = new Set<string>();
  for (const res of results) {
    if (res.verdict === 'test_hygiene_ok') continue;
    const t = res.test;
    if (res.verdict === 'test_unrolled_clone_group_w537' && res.unrolledGroupMembers !== undefined) {
      const csv = res.unrolledGroupMembers.join(',');
      if (seenUnrolled.has(`${t.file}|${csv}`)) continue;
      seenUnrolled.add(`${t.file}|${csv}`);
      emitHygieneDiag(diags, allowlist, 'W537', sevTests, t.file, t.name, t.line, 1, t.endLine, `Unrolled duplicate tests in "${t.file}": [${res.unrolledGroupMembers.join(', ')}] share the same literal-erased AST skeleton.`, `W537|${t.file}|unrolled|${csv}`, 'Collapse repetitive tests into @pytest.mark.parametrize or a Canon law.');
    } else {
      emitHygieneDiag(diags, allowlist, 'W537', sevTests, t.file, t.name, t.line, 1, t.endLine, `Test "${t.name}" in "${t.file}" flagged by test hygiene (${res.verdict}).`, `W537|${t.file}|${t.name}|${res.verdict}`, 'Add meaningful assertions, avoid mocking the SUT, or cover via a `.canon` law.');
    }
  }
  }

  return diags;
}
