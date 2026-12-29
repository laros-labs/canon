/**
 * Python Semantic Code Hygiene runner (`W534`–`W537`):
 * - Pillar 1 (`W534`): pure Python `def` bodies vs `.canon` spec policy e-graph.
 * - Pillar 2 (`W535`): adapter oracle echoes, hollow hooks, and boundary cast/decode bypasses.
 * - Pillar 3 (`W536`): dead/test-only `owns code` exports and record/revision shadow twins.
 * - Pillar 6 (`W537`): vacuous tests, self-mocks, bound-fn constant recitations, and unrolled test clones.
 *
 * Delegates all verdicts to the pure Core classifiers in `src/core/code-hygiene/*`.
 */

import type { CodeExportSymbol, CodeRecordKind, CodeRecordShape, CodeTestBlock } from '../../core/code-hygiene/code-ast.ts';
import { buildSpecPolicyEgraphIndex, matchCodeFnAgainstSpecPolicies } from '../../core/code-hygiene/code-egraph.ts';
import { collectAllowedW536Keys, hasValidCanonAllowPragma } from '../../core/code-hygiene/code-pragmas.ts';
import {
  formatPolicyShadowMessage,
  resolveCodeHygieneModes,
  runCodeHygienePipeline,
} from '../../core/code-hygiene/code-hygiene-pipeline.ts';
import {
  analyzeCodeTestBlocks,
  evaluateAdapterHonesty,
  evaluateCodeExportLiveness,
  findCodeRecordAndRevisionTwins,
} from '../../core/code-hygiene/code-twins-and-tests.ts';
import { type Diagnostic } from '../../core/diagnostics.ts';
import { matchesGlobPattern, matchesOwnedPathPattern, toPosixPath } from '../../core/paths.ts';
import { type TargetAnalysisContext } from '../../core/target.ts';
import { PY_AST_CODE_HYGIENE_SCRIPT } from './py-ast-code-hygiene.ts';
import {
  collectBoundContext,
  emitHygieneDiag,
  hydrateExpr,
  resolveImportCandidates,
  type PyCodeHygieneOut,
} from './py-code-hygiene-helpers.ts';
import { analyzePythonAdapterLints } from './py-code-hygiene-adapter-lints.ts';
import { resolvePythonTargetConfig, runPythonJson } from './py-exec.ts';

/** Runs Python Semantic Code Hygiene Pillars 1, 2, 3, and 6 (`W534`–`W537`). */
export function analyzePythonCodeHygiene(
  ctx: TargetAnalysisContext,
  nonGenFiles: readonly { readonly path: string; readonly content: string }[],
): readonly Diagnostic[] {
  const hy = ctx.config.hygiene;
  const modes = resolveCodeHygieneModes(hy);
  if (!modes.anyActive) return [];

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
        return { path: norm, content: f.content, isTest: hy.test_patterns.some(pat => matchesGlobPattern(norm, pat)) };
      }),
      domainTypes,
      run: {
        policy: modes.sevPolicy !== null,
        honesty: modes.sevHonesty !== null,
        islands: modes.sevIslands !== null,
        tests: modes.sevTests !== null,
      },
    },
    120_000,
    pyBin,
  );
  if (!extracted.ok) return [];

  const isOwned = (fp: string) => ownedPatterns.some(pat => matchesOwnedPathPattern(fp, pat));
  const pyContentByNorm = new Map(pyFiles.map(f => [toPosixPath(f.path), f.content] as const));

  const pipelineDiags = runCodeHygienePipeline(hy, {
    runPolicy: (sevPolicy, diags) => {
      const index = buildSpecPolicyEgraphIndex(ctx.program, ctx.config);
      if (index.entries.length === 0) return;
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
          const src = pyContentByNorm.get(toPosixPath(fn.file));
          if (src !== undefined && hasValidCanonAllowPragma(src, fn.line, 'W534')) continue;
          emitHygieneDiag(
            diags,
            hy,
            'W534',
            sevPolicy,
            fn.file,
            fn.name,
            fn.line,
            1,
            fn.endLine,
            formatPolicyShadowMessage('Python', fn.name, match.verdict, match.matchedRule, match.similarity),
            match.matchedRule ?? match.verdict,
            'Reuse the generated Canon rule or bind this function via `binds fn`.',
          );
        }
      }
    },

    runHonesty: (sevHonesty, diags) => {
      const check = (
        flag: Parameters<typeof evaluateAdapterHonesty>[0],
        file: string,
        sym: string,
        line: number,
        col: number,
        msg: string,
        suffix: string,
        hint: string,
      ) => {
        const v = evaluateAdapterHonesty(flag);
        if (v !== 'adapter_honesty_ok') {
          const src = pyContentByNorm.get(toPosixPath(file));
          if (src !== undefined && hasValidCanonAllowPragma(src, line, 'W535')) return;
          emitHygieneDiag(diags, hy, 'W535', sevHonesty, file, sym, line, col, line, `${msg} (${v}).`, suffix, hint);
        }
      };
      const adFlag = {
        inAdapterOrBindsFile: true,
        importsGeneratedOracleOrRules: false,
        hasHollowHookOrSwallowedErr: false,
        inOwnedProdFile: false,
        hasDomainCastOrUncheckedParse: false,
      };
      const owFlag = {
        inAdapterOrBindsFile: false,
        importsGeneratedOracleOrRules: false,
        hasHollowHookOrSwallowedErr: false,
        inOwnedProdFile: true,
        hasDomainCastOrUncheckedParse: true,
      };
      for (const fe of extracted.data.files) {
        if (fe.honesty === null) continue;
        const inAdapter = adapterFiles.has(fe.path);
        const inBound = boundFiles.has(fe.path);
        const inOwned = !fe.isTest && isOwned(fe.path);
        const h = fe.honesty;
        const nonOwnedBindsEcho = inBound && !inAdapter && !inOwned && h.importsGenRules;
        if (inAdapter && (h.importsOracle || h.importsGenRules)) {
          check(
            { ...adFlag, importsGeneratedOracleOrRules: true },
            fe.path,
            'imports_oracle',
            1,
            1,
            `Adapter file "${fe.path}" imports generated Canon oracle/rules`,
            'oracle_echo',
            'Test adapters against real system behavior instead of echoing generated rules.',
          );
        } else if ((inBound && !inAdapter && h.importsOracle) || nonOwnedBindsEcho) {
          check(
            { ...adFlag, importsGeneratedOracleOrRules: true },
            fe.path,
            'imports_oracle',
            1,
            1,
            `Bound file "${fe.path}" imports generated Canon oracle/rules`,
            'oracle_echo',
            'Keep bound functions independent from generated Canon rules/oracles.',
          );
        } else if (inBound && !inAdapter && inOwned) {
          for (const pf of h.passthroughFns) {
            if (!boundExportKeys.has(`${fe.path}::${pf.name}`)) continue;
            check(
              { ...adFlag, importsGeneratedOracleOrRules: true },
              fe.path,
              pf.name,
              pf.line,
              1,
              `Bound function "${pf.name}" in "${fe.path}" is a direct passthrough to a generated Canon rule`,
              `passthrough|${pf.name}`,
              'Implement or bind the underlying logic instead of wrapping the generated rule.',
            );
          }
        }
        if (inAdapter) {
          for (const hh of h.hollowHandlers) {
            const what = hh.kind === 'except_pass' ? 'except: pass handler' : `method "${hh.name}" ignoring driver`;
            check(
              { ...adFlag, hasHollowHookOrSwallowedErr: true },
              fe.path,
              hh.name,
              hh.line,
              hh.col,
              `Adapter/bound file "${fe.path}" contains hollow ${what}`,
              `hollow|${hh.kind}|${hh.name}`,
              'Propagate errors or use the driver parameter directly.',
            );
          }
        }
        if (inOwned) {
          for (const ti of h.typeIgnores) {
            check(
              owFlag,
              fe.path,
              'type_ignore',
              ti.line,
              ti.col,
              `Production file "${fe.path}" suppresses domain typing with "# type: ignore"`,
              `type_ignore|${ti.line}`,
              'Fix the domain type mismatch or decode with the generated Canon validator.',
            );
          }
          for (const jl of h.rawJsonLoads) {
            check(
              owFlag,
              fe.path,
              jl.name,
              jl.line,
              jl.col,
              `Production file "${fe.path}" calls raw json.loads(...) in domain-typed "${jl.name}"`,
              `json_loads|${jl.name}`,
              'Validate untrusted JSON via generated Canon decoders/Pydantic models.',
            );
          }
          for (const cb of h.castBypasses) {
            check(
              owFlag,
              fe.path,
              cb.name,
              cb.line,
              cb.col,
              `Production file "${fe.path}" erases or bypasses domain typing with typing.cast(...) in "${cb.name}"`,
              `cast|${cb.name}`,
              'Decode or convert domain values explicitly instead of calling typing.cast.',
            );
          }
        }
      }
    },

    runIslands: (sevIslands, diags) => {
      const fileSet = new Set(extracted.data.files.map(f => f.path));
      const initEdges = new Map<string, Set<string>>();
      const initEdgesByFile = new Map<string, Set<string>>();
      const addEdge = (from: string, to: string) => {
        const s = initEdges.get(from) ?? new Set<string>();
        s.add(to);
        initEdges.set(from, s);
        const fk = from.slice(0, from.indexOf('::'));
        const fs = initEdgesByFile.get(fk) ?? new Set<string>();
        fs.add(to);
        initEdgesByFile.set(fk, fs);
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
      const pushQ = (t: string) => {
        reexported.add(t);
        if (!seenQ.has(t)) {
          seenQ.add(t);
          queue.push(t);
        }
      };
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

      const fileContents = new Map(ctx.files.map(f => [toPosixPath(f.path), f.content]));
      const allowedW536Keys = collectAllowedW536Keys(fileContents, [...exports, ...records]);
      const twins = findCodeRecordAndRevisionTwins(records, ctx.program, ctx.config, allowedW536Keys);
      const liveness = evaluateCodeExportLiveness(exports, twins, allowedW536Keys);
      const reportedTwins = new Set<string>();

      for (const res of liveness) {
        if (res.verdict === 'code_decl_live_ok') continue;
        const sym = res.symbol;
        if (res.twin !== undefined) {
          reportedTwins.add(`${sym.file}::${sym.name}`);
          emitHygieneDiag(
            diags,
            hy,
            'W536',
            sevIslands,
            sym.file,
            sym.name,
            sym.line,
            1,
            sym.endLine,
            `Record "${sym.name}" in "${sym.file}" is a shadow twin of "${res.twin.twinName}" in "${res.twin.twinFile}" (${res.twin.reason}, ${Math.round(res.twin.similarity * 100)}%).`,
            'twin',
            'Consolidate the duplicate shape or inherit from the shared base model.',
          );
        } else {
          emitHygieneDiag(
            diags,
            hy,
            'W536',
            sevIslands,
            sym.file,
            sym.name,
            sym.line,
            1,
            sym.endLine,
            `Exported ${sym.kind} "${sym.name}" in "${sym.file}" has no non-test callers (${res.verdict}).`,
            'island',
            'Remove dead code, wire a production caller, or add to code_hygiene_allowlist.',
          );
        }
      }

      for (const t of twins) {
        if (reportedTwins.has(`${t.record.file}::${t.record.name}`)) continue;
        emitHygieneDiag(
          diags,
          hy,
          'W536',
          sevIslands,
          t.record.file,
          t.record.name,
          t.record.line,
          1,
          t.record.endLine,
          `Record "${t.record.name}" in "${t.record.file}" is a shadow twin of "${t.twinName}" in "${t.twinFile}" (${t.reason}, ${Math.round(t.similarity * 100)}%).`,
          'twin',
          'Consolidate the duplicate shape or inherit from the shared base model.',
        );
      }
    },

    runTests: (sevTests, diags) => {
      if (extracted.data.tests.length === 0) return;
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
        const src = pyContentByNorm.get(toPosixPath(t.file));
        if (src !== undefined && hasValidCanonAllowPragma(src, t.line, 'W537')) continue;
        if (res.verdict === 'test_unrolled_clone_group_w537' && res.unrolledGroupMembers !== undefined) {
          const csv = res.unrolledGroupMembers.join(',');
          if (seenUnrolled.has(`${t.file}|${csv}`)) continue;
          seenUnrolled.add(`${t.file}|${csv}`);
          emitHygieneDiag(
            diags,
            hy,
            'W537',
            sevTests,
            t.file,
            t.name,
            t.line,
            1,
            t.endLine,
            `Unrolled duplicate tests in "${t.file}": [${res.unrolledGroupMembers.join(', ')}] share the same literal-erased AST skeleton.`,
            `unrolled|${csv}`,
            'Collapse repetitive tests into @pytest.mark.parametrize or a Canon law.',
          );
        } else {
          emitHygieneDiag(
            diags,
            hy,
            'W537',
            sevTests,
            t.file,
            t.name,
            t.line,
            1,
            t.endLine,
            `Test "${t.name}" in "${t.file}" flagged by test hygiene (${res.verdict}).`,
            res.verdict,
            'Add meaningful assertions, avoid mocking the SUT, or cover via a `.canon` law.',
          );
        }
      }
    },
  });
  const out = [...pipelineDiags];
  analyzePythonAdapterLints(ctx, pyFiles, out);
  return out;
}
