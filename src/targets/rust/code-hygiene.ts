/**
 * Rust Semantic Code Hygiene engine (Pillars 1, 2, 3, 6):
 * - `W534` (`chk_policy_shadow`): pure Rust fn bodies matching `.canon` rules/grids via Core e-graph
 * - `W535` (`chk_adapter_honesty`): adapter/binds_fn oracle echoes, hollow hooks, `serde_json` domain bypasses
 * - `W536` (`chk_code_islands`): revision/field struct twins & dead/test-only `pub` exports in `owns code`
 * - `W537` (`chk_test_hygiene`): vacuous `#[test]`, bound-rule recitations, and per-group unrolled test clones
 */

import type { SpecHygieneMode } from '../../core/canon_guardrails.types.canon.ts';
import type { CodeExportSymbol, CodeFnInput, CodeRecordShape, CodeTestBlock } from '../../core/code-hygiene/code-ast.ts';
import { buildSpecPolicyEgraphIndex, matchCodeFnAgainstSpecPolicies } from '../../core/code-hygiene/code-egraph.ts';
import {
  analyzeCodeTestBlocks,
  evaluateAdapterHonesty,
  evaluateCodeExportLiveness,
  findCodeRecordAndRevisionTwins,
} from '../../core/code-hygiene/code-twins-and-tests.ts';
import { effectiveCodeHygieneMode, isCodeHygieneAllowlisted } from '../../core/config-hygiene.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { collectBoundAdapterCandidatePaths } from '../../core/hygiene-canon.ts';
import { attachCodeHygieneRatchetKey } from '../../core/hygiene-ratchet.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import {
  collectRustItemsRecursive,
  flattenUseTree,
  isGeneratedExempt,
  isTestRustFile,
  makeRsDiag,
  type ParsedRustFile,
} from './boundaries-helpers.ts';
import { liftRustExprTokens } from './code-hygiene-expr.ts';
import {
  buildTestSkeletonWithCallees,
  classifyRustUseImport,
  collectDomainAndBoundInfo,
  collectOwnedPatterns,
  computeLivePubExports,
  countTestAssertionsWithHelpers,
  countTopLevelStatements,
  findConstBoundFnRecitations,
  findReferencedDomainTypes,
  findSerdeDomainBypass,
  hasShouldPanicAttr,
  hasSwallowedErrOrHollowHook,
  isDirectRulePassthrough,
  isOwnedProdFile,
  isTestFn,
} from './code-hygiene-helpers.ts';
import { collectIdentRefs, type RsFnDecl } from './rs-ast/index.ts';

function severityFor(mode: SpecHygieneMode): 'warning' | 'error' {
  return mode === 'hygiene_error' ? 'error' : 'warning';
}

/** Runs Rust Semantic Code Hygiene Pillars 1, 2, 3, and 6 (`W534`–`W537`). */
export function analyzeRustCodeHygiene(
  ctx: TargetAnalysisContext,
  parsed: readonly ParsedRustFile[],
  genDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
): readonly Diagnostic[] {
  const hygiene = ctx.config.hygiene;
  const m534 = effectiveCodeHygieneMode(hygiene, 'chk_policy_shadow', 'W534');
  const m535 = effectiveCodeHygieneMode(hygiene, 'chk_adapter_honesty', 'W535');
  const m536 = effectiveCodeHygieneMode(hygiene, 'chk_code_islands', 'W536');
  const m537 = effectiveCodeHygieneMode(hygiene, 'chk_test_hygiene', 'W537');
  if (m534 === 'hygiene_off' && m535 === 'hygiene_off' && m536 === 'hygiene_off' && m537 === 'hygiene_off') return [];

  const diags: Diagnostic[] = [];
  const allow = hygiene.code_hygiene_allowlist;
  const testPatterns = hygiene.test_patterns;
  const adapterPaths = new Set(collectBoundAdapterCandidatePaths(ctx.program, 'rust'));
  const ownedPatterns = collectOwnedPatterns(ctx);
  const info = collectDomainAndBoundInfo(ctx);
  for (const bp of info.bindsAdapterFilePaths) adapterPaths.add(bp);

  // Pillar 1: W534 policy shadows (skip async/unsafe fns)
  if (m534 !== 'hygiene_off') {
    const specIdx = buildSpecPolicyEgraphIndex(ctx.program, ctx.config);
    for (const file of parsed) {
      if (isGeneratedExempt(file.path, file.content, genDirs, lockMap)) continue;
      if (isTestRustFile(file.path, testPatterns)) continue;
      for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
        if (inCfgTest || item.kind !== 'fn' || !item.hasBody) continue;
        if (item.modifiers.isAsync || item.modifiers.isUnsafe) continue;
        if (isCodeHygieneAllowlisted(allow, file.path, item.name, 'W534')) continue;
        const body = liftRustExprTokens(item.bodyTokens);
        if (!body) continue;
        const normPath = toPosixPath(file.path);
        const codeFn: CodeFnInput = {
          file: file.path,
          name: item.name,
          line: item.span.line,
          endLine: item.span.endLine,
          paramNames: item.params.flatMap(p => p.localNames),
          body,
          referencedDomainTypes: findReferencedDomainTypes(item, info.domainTypeNames),
          isBoundTarget: info.bindsFnExportsByFile.get(normPath)?.has(item.name) === true,
          isGenerated: false,
        };
        const match = matchCodeFnAgainstSpecPolicies(codeFn, specIdx);
        if (match.verdict === 'policy_shadow_ok') continue;
        const pct = Math.round(match.similarity * 100);
        const msg =
          match.verdict === 'policy_exact_egraph_shadow_w534'
            ? `Rust function "${item.name}" duplicates Canon policy "${match.matchedRule ?? 'spec'}" (exact e-graph match).`
            : `Rust function "${item.name}" shadows Canon policy "${match.matchedRule ?? 'spec'}" (${pct}% overlap over shared domain types).`;
        const dg = makeRsDiag('W534', file.path, item.span, msg, {
          severity: severityFor(m534),
          hint: 'Call the generated .canon.rs rule instead of re-implementing policy logic in Rust.',
        });
        diags.push(attachCodeHygieneRatchetKey(dg, `W534|${file.path}|${item.name}|${match.matchedRule ?? 'shadow'}`));
      }
    }
  }

  // Pillar 2: W535 adapter/binds_fn honesty & serde_json domain bypass
  if (m535 !== 'hygiene_off') {
    for (const file of parsed) {
      if (isGeneratedExempt(file.path, file.content, genDirs, lockMap)) continue;
      const normPath = toPosixPath(file.path);
      const inAdapter = adapterPaths.has(normPath);
      const inBindsFnOnly = !inAdapter && info.bindsFnFilePaths.has(normPath);
      const inAnyBind = inAdapter || inBindsFnOnly;
      if (!inAnyBind && isTestRustFile(file.path, testPatterns)) continue;
      const inOwned = isOwnedProdFile(file.path, ownedPatterns);
      if (!inAnyBind && !inOwned) continue;

      let importsOracle = false;
      let importsRules = false;
      let hasSerdeJsonImport = false;
      for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
        if (inCfgTest || item.kind !== 'use') continue;
        for (const u of flattenUseTree(item.tree, item.leadingColon)) {
          const cls = classifyRustUseImport(u.fullPath, u.name, info.areaOracleModules, info.areaCanonModules);
          if (cls.isOracle) importsOracle = true;
          if (cls.isRules) importsRules = true;
          if (
            u.fullPath.startsWith('serde_json::') &&
            (u.isGlob || u.name === 'from_str' || u.name === 'from_value' || u.name === 'from_slice')
          ) {
            hasSerdeJsonImport = true;
          }
        }
      }
      const bindsFnNonOwned = inBindsFnOnly && !inOwned;
      const hasFlaggedImport = inAdapter ? (importsOracle || importsRules) : bindsFnNonOwned ? (importsOracle || importsRules) : (inBindsFnOnly && importsOracle);
      if (inAnyBind && hasFlaggedImport && !isCodeHygieneAllowlisted(allow, file.path, file.path.split('/').pop() ?? '*', 'W535')) {
        const verdict = evaluateAdapterHonesty({
          inAdapterOrBindsFile: true,
          importsGeneratedOracleOrRules: true,
          hasHollowHookOrSwallowedErr: false,
          inOwnedProdFile: inOwned,
          hasDomainCastOrUncheckedParse: false,
        });
        if (verdict === 'adapter_oracle_echo_w535') {
          const label = inAdapter || bindsFnNonOwned ? 'oracle/rules' : 'oracle';
          const dg = makeRsDiag('W535', file.path, { start: 0, end: 0, line: 1, col: 1, endLine: 1, endCol: 1 }, `Adapter file "${file.path}" imports generated Canon ${label} (oracle echo).`, {
            severity: severityFor(m535),
            hint: 'Drive the real system under test instead of echoing generated Canon rules.',
          });
          diags.push(attachCodeHygieneRatchetKey(dg, `W535|${file.path}|oracle_echo|adapter_oracle_echo_w535`));
        }
      }
      const boundExportsHere = info.bindsFnExportsByFile.get(normPath);
      for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
        if (inCfgTest || item.kind !== 'fn' || !item.hasBody) continue;
        if (isCodeHygieneAllowlisted(allow, file.path, item.name, 'W535')) continue;
        const hollow = inAdapter && hasSwallowedErrOrHollowHook(item.bodyTokens);
        const bypassType = inOwned ? findSerdeDomainBypass(item.bodyTokens, info.domainTypeNames, hasSerdeJsonImport) : undefined;
        const passthroughTarget =
          inBindsFnOnly && inOwned && boundExportsHere?.has(item.name) && importsRules
            ? isDirectRulePassthrough(item.bodyTokens, info.generatedRuleNames)
            : undefined;
        if (passthroughTarget !== undefined) {
          const dg = makeRsDiag('W535', file.path, item.span, `Bound function "${item.name}" is a direct 1-call passthrough to generated rule "${passthroughTarget}" (oracle echo).`, {
            severity: severityFor(m535),
          });
          diags.push(attachCodeHygieneRatchetKey(dg, `W535|${file.path}|${item.name}|adapter_oracle_echo_w535`));
        }
        const verdict = evaluateAdapterHonesty({
          inAdapterOrBindsFile: inAdapter,
          importsGeneratedOracleOrRules: false,
          hasHollowHookOrSwallowedErr: hollow,
          inOwnedProdFile: inOwned,
          hasDomainCastOrUncheckedParse: bypassType !== undefined,
        });
        if (verdict === 'adapter_honesty_ok') continue;
        const msg =
          verdict === 'adapter_hollow_hook_w535'
            ? `Adapter function "${item.name}" contains a hollow hook or swallowed error.`
            : `Production function "${item.name}" deserializes domain type "${bypassType}" directly via serde_json instead of from_json_*/from_wire_*.`;
        const dg = makeRsDiag('W535', file.path, item.span, msg, { severity: severityFor(m535) });
        diags.push(attachCodeHygieneRatchetKey(dg, `W535|${file.path}|${item.name}|${verdict}`));
      }
    }
  }

  // Pillar 3: W536 code islands & struct/revision twins
  if (m536 !== 'hygiene_off') {
    const records: CodeRecordShape[] = [];
    const exports: CodeExportSymbol[] = [];
    const refsByFile = new Map<string, Set<string>>();
    const livePubExports = computeLivePubExports(parsed, genDirs, lockMap, isGeneratedExempt, testPatterns);
    for (const file of parsed) {
      if (isGeneratedExempt(file.path, file.content, genDirs, lockMap)) continue;
      if (isTestRustFile(file.path, testPatterns)) continue;
      const refs = new Set<string>();
      for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
        if (inCfgTest) continue;
        if (item.kind === 'fn' && item.hasBody) {
          for (const r of collectIdentRefs(item.bodyTokens)) refs.add(r.name);
        } else if (item.kind === 'use' && item.vis.kind !== 'pub') {
          for (const u of flattenUseTree(item.tree, item.leadingColon)) {
            if (u.name) refs.add(u.name);
            if (u.alias) refs.add(u.alias);
          }
        } else if (item.kind === 'struct') {
          for (const f of item.fields) {
            for (const m of f.typeText.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) refs.add(m[0]);
          }
        } else if (item.kind === 'const' || item.kind === 'static') {
          for (const m of `${item.typeText} ${item.valueText ?? ''}`.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) refs.add(m[0]);
        }
      }
      refsByFile.set(file.path, refs);
    }

    for (const file of parsed) {
      if (isGeneratedExempt(file.path, file.content, genDirs, lockMap)) continue;
      if (isTestRustFile(file.path, testPatterns)) continue;
      const isCrateRoot = file.path === 'src/lib.rs' || file.path === 'src/main.rs' || file.path.endsWith('/src/lib.rs') || file.path.endsWith('/src/main.rs');
      const inOwned = isOwnedProdFile(file.path, ownedPatterns);
      for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
        if (inCfgTest) continue;
        if (item.kind === 'struct' && item.structKind === 'named' && item.fields.length >= 2) {
          const fields = new Map<string, string>();
          for (const f of item.fields) if (f.name) fields.set(f.name, f.typeText);
          records.push({ file: file.path, name: item.name, line: item.span.line, endLine: item.span.endLine, kind: 'struct', fields, baseNames: [] });
        }
        if (inOwned && (item.kind === 'fn' || item.kind === 'struct' || item.kind === 'enum') && item.vis.kind === 'pub') {
          let hasNonTestCaller = false;
          for (const [otherPath, refs] of refsByFile) {
            if (otherPath === file.path || isTestRustFile(otherPath, testPatterns)) continue;
            if (refs.has(item.name)) { hasNonTestCaller = true; break; }
          }
          exports.push({
            file: file.path,
            name: item.name,
            line: item.span.line,
            endLine: item.span.endLine,
            kind: item.kind,
            isEntrypoint: isCrateRoot,
            isBoundTarget: info.bindsFnExportsByFile.get(toPosixPath(file.path))?.has(item.name) === true,
            isReexported: isCrateRoot || livePubExports.has(item.name),
            hasNonTestCaller,
          });
        }
      }
    }

    const twins = findCodeRecordAndRevisionTwins(records, ctx.program, ctx.config);
    for (const tw of twins) {
      if (isCodeHygieneAllowlisted(allow, tw.record.file, tw.record.name, 'W536')) continue;
      const dg = makeRsDiag(
        'W536',
        tw.record.file,
        { start: 0, end: 0, line: tw.record.line, col: 1, endLine: tw.record.endLine, endCol: 1 },
        `Rust struct "${tw.record.name}" duplicates "${tw.twinName}" (${tw.reason}, ${Math.round(tw.similarity * 100)}% overlap).`,
        { severity: severityFor(m536) },
      );
      diags.push(attachCodeHygieneRatchetKey(dg, `W536|${tw.record.file}|twin|${tw.record.name}`));
    }
    for (const res of evaluateCodeExportLiveness(exports, twins)) {
      if (res.verdict !== 'code_test_only_or_dead_export_w536') continue;
      if (isCodeHygieneAllowlisted(allow, res.symbol.file, res.symbol.name, 'W536')) continue;
      const dg = makeRsDiag(
        'W536',
        res.symbol.file,
        { start: 0, end: 0, line: res.symbol.line, col: 1, endLine: res.symbol.endLine, endCol: 1 },
        `Public Rust ${res.symbol.kind} "${res.symbol.name}" has no non-test callers outside its file.`,
        { severity: severityFor(m536) },
      );
      diags.push(attachCodeHygieneRatchetKey(dg, `W536|${res.symbol.file}|island|${res.symbol.name}`));
    }
  }

  // Pillar 6: W537 test hygiene (per-group unrolled clones + const-arg/assertion-level recitations)
  if (m537 !== 'hygiene_off') {
    const blocks: CodeTestBlock[] = [];
    for (const file of parsed) {
      if (isGeneratedExempt(file.path, file.content, genDirs, lockMap)) continue;
      const allItems = collectRustItemsRecursive(file.ast.items);
      const localFns = new Map<string, RsFnDecl>();
      for (const { item } of allItems) {
        if (item.kind === 'fn' && item.hasBody) localFns.set(item.name, item);
      }
      for (const { item, inCfgTest } of allItems) {
        if (item.kind !== 'fn' || !item.hasBody || !isTestFn(item, inCfgTest)) continue;
        const counted = countTestAssertionsWithHelpers(item.bodyTokens, localFns, 0, new Set([item.name]));
        const shouldPanic = hasShouldPanicAttr(item);
        const total = counted.total + (shouldPanic ? 1 : 0);
        const onlyTrivial = !shouldPanic && counted.onlyTrivial;
        const hasLoop = item.bodyTokens.some(t => t.kind === 'keyword' && (t.value === 'for' || t.value === 'while' || t.value === 'loop'));
        const stmtCount = countTopLevelStatements(item.bodyTokens);
        const recites = findConstBoundFnRecitations(item.bodyTokens, info.boundExhaustiveFns);
        const isSmallRecitation = recites.allCallsConst.length > 0 && !hasLoop && stmtCount <= 15 && total > 0;
        const isAssertRecitation = recites.assertionLevelCalls.length > 0;
        const calledBoundFns = [...new Set([...(isSmallRecitation ? recites.allCallsConst : []), ...recites.assertionLevelCalls])];
        const recitesExhaustiveBoundFn = isSmallRecitation || isAssertRecitation;
        const normToks = buildTestSkeletonWithCallees(item.bodyTokens);
        blocks.push({
          file: file.path,
          name: item.name,
          line: item.span.line,
          endLine: item.span.endLine,
          assertionCount: total,
          onlyTrivialAssertions: onlyTrivial,
          mocksSubjectUnderTest: false,
          recitesExhaustiveBoundFn,
          calledBoundFns,
          normalizedSkeletonKey: normToks.join('|'),
          nodeCount: normToks.length,
        });
      }
    }
    const results = analyzeCodeTestBlocks(blocks, info.boundExhaustiveFns);
    const unrolledByGroup = new Map<string, CodeTestBlock[]>();
    for (const res of results) {
      if (res.verdict === 'test_hygiene_ok') continue;
      if (isCodeHygieneAllowlisted(allow, res.test.file, res.test.name, 'W537')) continue;
      if (res.verdict === 'test_unrolled_clone_group_w537') {
        const gk = `${res.test.file}|${res.test.normalizedSkeletonKey}`;
        const list = unrolledByGroup.get(gk) ?? [];
        list.push(res.test);
        unrolledByGroup.set(gk, list);
        continue;
      }
      const msg =
        res.verdict === 'test_vacuous_or_self_mock_w537'
          ? `Rust test "${res.test.name}" has zero or only trivial assertions.`
          : `Rust test "${res.test.name}" recites exhaustively bound rule(s) (${res.test.calledBoundFns.join(', ')}).`;
      const dg = makeRsDiag(
        'W537',
        res.test.file,
        { start: 0, end: 0, line: res.test.line, col: 1, endLine: res.test.endLine, endCol: 1 },
        msg,
        { severity: severityFor(m537) },
      );
      diags.push(attachCodeHygieneRatchetKey(dg, `W537|${res.test.file}|${res.test.name}|${res.verdict}`));
    }
    for (const list of unrolledByGroup.values()) {
      const anchor = list[0]!;
      const csv = list.map(t => t.name).sort().join(',');
      const dg = makeRsDiag(
        'W537',
        anchor.file,
        { start: 0, end: 0, line: anchor.line, col: 1, endLine: anchor.endLine, endCol: 1 },
        `${list.length} Rust tests in "${anchor.file}" share an identical unrolled skeleton (${csv}); parameterize or bind as a Canon law.`,
        { severity: severityFor(m537) },
      );
      diags.push(attachCodeHygieneRatchetKey(dg, `W537|${anchor.file}|unrolled|${csv}`));
    }
  }

  return diags;
}
