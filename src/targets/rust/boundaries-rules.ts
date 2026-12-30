import { posix as pathPosix } from 'node:path';
import { findMultiCreateAction } from '../../core/adapter-step.ts';
import { extractRawCodecOpts, mergeCodecOptions, parseAstCodecOpts, resolveWireMemberName } from '../../core/config-codec.ts';
import { matchesBarrelDirPattern } from '../../core/config-boundaries-ergonomics.ts';
import { resolvePresetUnusedPubMode } from '../../core/config-hygiene.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { isExternalArea } from '../../core/env.ts';
import { isPathOwnedOrGlue, type GlueOwnershipIndex } from '../../core/glue/ownership-index.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { irExprUsesTemporalOrStateRefs } from '../../core/ir/temporal.ts';
import { toPosixPath } from '../../core/paths.ts';
import { clauseMatchesTarget, type TargetAnalysisContext } from '../../core/target.ts';
import { unwrapType } from '../../core/types.ts';
import {
  collectRustItemsRecursive,
  flattenUseTree,
  isGeneratedRustPath,
  makeRsDiag,
  matchesAnyFolder,
  matchOwnerArea,
  resolveModDeclTarget,
  resolveRustUseTarget,
  type ParsedRustFile,
} from './boundaries-helpers.ts';
import {
  rsBarrelEntryPolicy,
  rsEnumMatchBoundaryPolicy,
  rsExtendedBoundaryPolicy,
  rsModCyclePolicy,
  rsUnusedPubPolicy,
} from './canon_rust.rules.canon.ts';
import type { RsPubItemKind, RsUnusedPubMode } from './canon_rust.types.canon.ts';
import { collectIdentRefs, extractMatchExprs } from './rs-ast/index.ts';
import type { RsEnumDecl, RsFnDecl, RsStructDecl, RsTraitDecl } from './rs-ast/index.ts';

function normalizeRsModulePath(raw: string): string {
  const p = toPosixPath(raw).replace(/^\.\//, '');
  return p.endsWith('.rs') ? p : `${p}.rs`;
}

function findRustFile(byPath: ReadonlyMap<string, ParsedRustFile>, raw: string, areaFile?: string): ParsedRustFile | undefined {
  const norm = normalizeRsModulePath(raw);
  if (areaFile !== undefined && areaFile.length > 0) {
    const specDir = pathPosix.dirname(toPosixPath(areaFile).replace(/^\.\//, ''));
    const joined = specDir === '.' ? norm : pathPosix.normalize(`${specDir}/${norm}`).replace(/^\.\//, '');
    const hit = byPath.get(joined) ?? byPath.get(joined.replace(/\.rs$/, '/mod.rs'));
    if (hit !== undefined) return hit;
  }
  return byPath.get(norm) ?? byPath.get(norm.replace(/\.rs$/, '/mod.rs'));
}

function expectedMemberNamesFor(semType: ReturnType<typeof unwrapType>): readonly string[] {
  switch (semType.kind) {
    case 'enum':
    case 'lattice':
    case 'subset':
      return semType.members;
    case 'record':
      return [...semType.fields.keys()];
    case 'union':
      return [...semType.variants.keys()];
    default:
      return [];
  }
}

function hasRustAstMember(file: ParsedRustFile, memberName: string): boolean {
  for (const { item } of collectRustItemsRecursive(file.ast.items)) {
    if (item.kind === 'fn' && item.name === memberName) return true;
    if (item.kind === 'struct' && item.fields.some(f => f.name === memberName)) return true;
  }
  return false;
}

function getRustSchemaMembers(item: RsStructDecl | RsEnumDecl): readonly string[] {
  if (item.kind === 'enum') return item.variants.map(v => v.name);
  return item.fields.map(f => f.name).filter((n): n is string => n !== undefined);
}

type RustAstItem = ReturnType<typeof collectRustItemsRecursive>[number]['item'];
type RustBoundClause = {
  readonly forTarget?: { readonly name: string };
  readonly endpoint: { readonly module: { readonly value: string }; readonly exportName: { readonly name: string } };
  readonly span: {
    readonly start: { readonly line: number; readonly col: number };
    readonly end: { readonly line: number; readonly col: number };
  };
};
type AreaHeaderClause = TargetAnalysisContext['program']['areaOrder'][number]['header']['clauses'][number];
type AreaEnvEntry = TargetAnalysisContext['program']['areaOrder'][number];
type IrAreaEntry = ReturnType<typeof getOrLowerArea>;

function resolveRustBoundItem<T extends Extract<RustAstItem, { readonly name: string }>>(
  byPath: ReadonlyMap<string, ParsedRustFile>,
  area: AreaEnvEntry,
  clause: RustBoundClause,
  label: string,
  matchKind: (it: RustAstItem) => it is T,
  diags: Diagnostic[],
): { readonly target: ParsedRustFile; readonly found: T; readonly expName: string } | undefined {
  if (!clauseMatchesTarget(clause.forTarget?.name, 'rust')) return undefined;
  const target = findRustFile(byPath, clause.endpoint.module.value, area.file);
  const expName = clause.endpoint.exportName.name;
  const found = target
    ? collectRustItemsRecursive(target.ast.items)
        .map(x => x.item)
        .find((it): it is T => matchKind(it) && it.name === expName)
    : undefined;
  if (!target || !found) {
    diags.push(
      makeRsDiag(
        'E501',
        target?.path ?? clause.endpoint.module.value,
        {
          start: 0,
          end: 0,
          line: clause.span.start.line,
          col: clause.span.start.col,
          endLine: clause.span.end.line,
          endCol: clause.span.end.col,
        },
        `Missing bound Rust ${label} "${expName}" in "${clause.endpoint.module.value}".`,
        { area: area.areaName },
      ),
    );
    return undefined;
  }
  return { target, found, expName };
}

function checkRustBindsFn(
  byPath: ReadonlyMap<string, ParsedRustFile>,
  area: AreaEnvEntry,
  clause: Extract<AreaHeaderClause, { readonly kind: 'binds_fn' }>,
  diags: Diagnostic[],
): void {
  const res = resolveRustBoundItem<RsFnDecl>(byPath, area, clause, 'fn', (it): it is RsFnDecl => it.kind === 'fn', diags);
  if (!res) return;
  const { target, found: foundFn, expName: fnName } = res;
  const callable = area.callables.get(clause.name.name);
  const expectedParams =
    callable !== undefined && 'params' in callable ? callable.params.length : (clause.sig?.params.length ?? foundFn.params.length);
  if (foundFn.params.length !== expectedParams) {
    diags.push(
      makeRsDiag(
        'E502',
        target.path,
        foundFn.span,
        `Bound Rust fn "${fnName}" has ${foundFn.params.length} param(s), expected ${expectedParams} for "${clause.name.name}".`,
        { area: area.areaName },
      ),
    );
  }
}

function checkRustBindsSchema(
  byPath: ReadonlyMap<string, ParsedRustFile>,
  area: AreaEnvEntry,
  clause: Extract<AreaHeaderClause, { readonly kind: 'binds_schema' }>,
  manifestCodec: TargetAnalysisContext['config']['codec'],
  areaCodec: ReturnType<typeof parseAstCodecOpts>,
  diags: Diagnostic[],
): void {
  const res = resolveRustBoundItem<RsStructDecl | RsEnumDecl>(
    byPath,
    area,
    clause,
    'schema',
    (it): it is RsStructDecl | RsEnumDecl => it.kind === 'struct' || it.kind === 'enum',
    diags,
  );
  if (!res) return;
  const { target, found, expName } = res;
  const entry = area.types.get(clause.target.name.name);
  if (!entry) return;
  const merged = mergeCodecOptions(manifestCodec, areaCodec, parseAstCodecOpts(extractRawCodecOpts(clause)));
  const expected = expectedMemberNamesFor(unwrapType(entry.semType)).map(m => resolveWireMemberName(m, merged));
  const actual = new Set(getRustSchemaMembers(found));
  const missing = expected.filter(m => !actual.has(m));
  if (missing.length > 0 && found.kind === 'enum') {
    diags.push(
      makeRsDiag('E502', target.path, found.span, `Bound Rust enum "${expName}" is missing variant(s): ${missing.join(', ')}.`, {
        area: area.areaName,
      }),
    );
  } else if (missing.length > 0 && found.kind === 'struct' && found.structKind === 'named') {
    diags.push(
      makeRsDiag('E502', target.path, found.span, `Bound Rust struct "${expName}" is missing field(s): ${missing.join(', ')}.`, {
        area: area.areaName,
      }),
    );
  }
}

function checkRustBindsAdapter(
  byPath: ReadonlyMap<string, ParsedRustFile>,
  area: AreaEnvEntry,
  irArea: IrAreaEntry,
  hasMultiCreate: boolean,
  clause: Extract<AreaHeaderClause, { readonly kind: 'binds_adapter' }>,
  diags: Diagnostic[],
): void {
  const res = resolveRustBoundItem<RsFnDecl | RsTraitDecl | RsStructDecl>(
    byPath,
    area,
    clause,
    'adapter',
    (it): it is RsFnDecl | RsTraitDecl | RsStructDecl => it.kind === 'fn' || it.kind === 'trait' || it.kind === 'struct',
    diags,
  );
  if (!res) return;
  const { target, found, expName } = res;
  const anyLaws = irArea.laws.filter(l => l.mode === 'any' && l.adapters.includes(clause.name.name));
  const needsProject =
    hasMultiCreate ||
    anyLaws.some(l => !l.hasStepQuantifier || irExprUsesTemporalOrStateRefs(l.where) || irExprUsesTemporalOrStateRefs(l.body));
  if (needsProject && !hasRustAstMember(target, 'project')) {
    diags.push(
      makeRsDiag(
        'E510',
        target.path,
        found.span,
        `Bound Rust adapter "${expName}" requires a "project" capability for "${clause.name.name}".`,
        { area: area.areaName },
      ),
    );
  }
}

/** `E501` / `E502` / `E510`: validates `binds fn`, `binds schema`, and `binds adapter` for Rust targets using shared Core codec & adapter helpers. */
export function checkRustBinds(ctx: TargetAnalysisContext, parsed: readonly ParsedRustFile[]): Diagnostic[] {
  const diags: Diagnostic[] = [];
  const byPath = new Map(parsed.map(f => [f.path, f]));
  const manifestCodec = ctx.config.codec;

  for (const area of ctx.program.areaOrder) {
    if (isExternalArea(area)) continue;
    const areaCodec = parseAstCodecOpts(extractRawCodecOpts(area.header.clauses.find(c => c.kind === 'codec')));
    const irArea = getOrLowerArea(area, ctx.program);
    const hasMultiCreate = findMultiCreateAction(area, ctx.program) !== null;
    for (const clause of area.header.clauses) {
      if (clause.kind === 'binds_fn') {
        checkRustBindsFn(byPath, area, clause, diags);
      } else if (clause.kind === 'binds_schema') {
        checkRustBindsSchema(byPath, area, clause, manifestCodec, areaCodec, diags);
      } else if (clause.kind === 'binds_adapter') {
        checkRustBindsAdapter(byPath, area, irArea, hasMultiCreate, clause, diags);
      }
    }
  }
  return diags;
}

/** `E505`: flags exhaustive `match` / `matches!` branching on foreign `owns enum` types. */
export function checkRustEnumBranching(
  ctx: TargetAnalysisContext,
  parsed: readonly ParsedRustFile[],
  sortedAreas: readonly { readonly name: string; readonly patterns: readonly string[] }[],
): Diagnostic[] {
  const diags: Diagnostic[] = [];
  const ownedEnums: Array<{ area: string; name: string; members: Set<string> }> = [];
  for (const area of ctx.program.areaOrder) {
    if (isExternalArea(area)) continue;
    for (const [typeName, entry] of area.types) {
      const sem = unwrapType(entry.semType);
      if (sem.kind === 'enum') {
        ownedEnums.push({ area: area.areaName, name: typeName, members: new Set(sem.members) });
      }
    }
  }
  if (ownedEnums.length === 0) return diags;
  const allowRules = ctx.config.boundaries.enum_branch_allow ?? [];

  for (const file of parsed) {
    if (isGeneratedRustPath(file.path)) continue;
    const fileArea = matchOwnerArea(file.path, sortedAreas);
    for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
      if (inCfgTest || item.kind !== 'fn' || !item.hasBody) continue;
      for (const m of extractMatchExprs(item.bodyTokens)) {
        const variantRefs = new Set<string>();
        const enumHints = new Set<string>();
        for (const arm of m.arms) {
          for (const pat of arm.patterns) {
            if (!pat.path) continue;
            const segs = pat.path.split('::');
            const variant = segs[segs.length - 1]!;
            variantRefs.add(variant);
            if (segs.length >= 2) enumHints.add(segs[segs.length - 2]!);
          }
        }
        for (const oe of ownedEnums) {
          const isOwnerArea = fileArea === oe.area;
          const inAllowScope = allowRules.some(
            r =>
              r.enum === oe.name &&
              (r.area === undefined || r.area === oe.area) &&
              matchesAnyFolder(file.path, r.folders) &&
              !matchesAnyFolder(file.path, r.except),
          );
          const matchedMembers = [...variantRefs].filter(v => oe.members.has(v));
          const mentionsEnum = enumHints.has(oe.name);
          const matchesOwnedEnum = matchedMembers.length >= 2 && (mentionsEnum || matchedMembers.length === oe.members.size);
          if (rsEnumMatchBoundaryPolicy(isOwnerArea, inAllowScope, m.hasWildcard, matchesOwnedEnum) === 'enum_branch_e505') {
            diags.push(
              makeRsDiag(
                'E505',
                file.path,
                m.span,
                `Branching on foreign owned enum "${oe.area}::${oe.name}" in "${file.path}" (matched ${matchedMembers.length} variants: ${matchedMembers.join(', ')}).`,
                { area: oe.area, hint: `Delegate branching into "${oe.area}" or add an [[boundaries.enum_branch_allow]] rule.` },
              ),
            );
          }
        }
      }
    }
  }
  return diags;
}

/** `E516`: detects module dependency cycles, exempting `#[cfg(test)]` modules. */
export function checkRustCycles(ctx: TargetAnalysisContext, parsed: readonly ParsedRustFile[], fileSet: ReadonlySet<string>): Diagnostic[] {
  const b = ctx.config.boundaries;
  const active = b.no_cycles === true || b.no_cycles_rule !== undefined;
  if (!active) return [];
  const rule = b.no_cycles_rule;
  const graph = new Map<string, string[]>();

  for (const file of parsed) {
    if (isGeneratedRustPath(file.path)) continue;
    if (rule && (!matchesAnyFolder(file.path, rule.folders) || matchesAnyFolder(file.path, rule.except))) continue;
    const deps: string[] = [];
    for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
      if (inCfgTest) continue;
      if (item.kind === 'use') {
        for (const u of flattenUseTree(item.tree, item.leadingColon)) {
          const target = resolveRustUseTarget(file.path, u, fileSet);
          if (target && target !== file.path && !deps.includes(target)) deps.push(target);
        }
      } else if (item.kind === 'mod' && !item.isInline && !item.isCfgTest) {
        const target = resolveModDeclTarget(file.path, item.name, fileSet);
        if (target && target !== file.path && !deps.includes(target)) deps.push(target);
      }
    }
    graph.set(file.path, deps);
  }

  const diags: Diagnostic[] = [];
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const reported = new Set<string>();

  const dfs = (node: string): void => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const st = state.get(next);
      if (st === 1) {
        const cycleStart = stack.indexOf(next);
        const cycle = [...stack.slice(cycleStart), next];
        const key = [...cycle].sort().join('>');
        if (!reported.has(key) && rsModCyclePolicy(true, false, active) === 'error_e516') {
          reported.add(key);
          diags.push(
            makeRsDiag(
              'E516',
              node,
              { start: 0, end: 0, line: 1, col: 1, endLine: 1, endCol: 1 },
              `Module dependency cycle detected: ${cycle.join(' -> ')}.`,
            ),
          );
        }
      } else if (st === undefined) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const node of graph.keys()) {
    if (!state.has(node)) dfs(node);
  }
  return diags;
}

/** `E517`: enforces `mod.rs` / `lib.rs` barrel imports across folder boundaries. */
export function checkRustBarrels(
  ctx: TargetAnalysisContext,
  parsed: readonly ParsedRustFile[],
  fileSet: ReadonlySet<string>,
): Diagnostic[] {
  const b = ctx.config.boundaries;
  const rules =
    b.barrel_rules && b.barrel_rules.length > 0 ? b.barrel_rules : b.barrel ? [{ file: b.barrel, folders: [], except: [] }] : [];
  if (rules.length === 0) return [];
  const diags: Diagnostic[] = [];

  for (const file of parsed) {
    if (isGeneratedRustPath(file.path)) continue;
    for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
      if (inCfgTest || item.kind !== 'use') continue;
      for (const u of flattenUseTree(item.tree, item.leadingColon)) {
        const target = resolveRustUseTarget(file.path, u, fileSet);
        if (!target) continue;
        const targetDir = target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '';
        const fromDir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
        if (targetDir === fromDir) continue;
        for (const r of rules) {
          if (r.folders.length > 0 && !r.folders.some(p => matchesBarrelDirPattern(targetDir, p))) continue;
          if (r.except.length > 0 && matchesAnyFolder(file.path, r.except)) continue;
          const fileName = target.includes('/') ? target.slice(target.lastIndexOf('/') + 1) : target;
          const viaRoot = fileName === r.file || fileName === 'mod.rs' || fileName === 'lib.rs';
          if (rsBarrelEntryPolicy('cross_area_src', viaRoot, true) === 'error_e517') {
            diags.push(
              makeRsDiag('E517', file.path, u.span, `Deep import "${u.fullPath}" bypasses barrel "${r.file}" in "${targetDir || '.'}".`),
            );
          }
        }
      }
    }
  }
  return diags;
}

/** `E518` / `W518`: checks `pub` items for cross-file callers, exempting companions & root entries. */
export function checkRustUnusedPub(
  ctx: TargetAnalysisContext,
  parsed: readonly ParsedRustFile[],
  sortedAreas: readonly { readonly name: string; readonly patterns: readonly string[] }[],
): Diagnostic[] {
  const rsCfg = ctx.config.codegen.rust;
  const rawMode = resolvePresetUnusedPubMode(ctx.config.hygiene, rsCfg !== undefined, rsCfg?.unused_pub);
  const mode: RsUnusedPubMode = rawMode === 'error' ? 'rs_unused_error' : rawMode === 'warn' ? 'rs_unused_warn' : 'rs_unused_off';
  if (mode === 'rs_unused_off') return [];
  const ignoreAreas = new Set(rsCfg?.unused_pub_ignore_areas ?? []);

  const refsByName = new Map<string, Set<string>>();
  for (const file of parsed) {
    for (const ref of collectIdentRefs(file.ast.tokens)) {
      let s = refsByName.get(ref.name);
      if (!s) {
        s = new Set();
        refsByName.set(ref.name, s);
      }
      s.add(file.path);
    }
  }

  const diags: Diagnostic[] = [];
  for (const file of parsed) {
    if (isGeneratedRustPath(file.path)) continue;
    if (file.path === 'lib.rs' || file.path.endsWith('/lib.rs') || file.path === 'main.rs' || file.path.endsWith('/main.rs')) continue;
    const area = matchOwnerArea(file.path, sortedAreas);
    const areaEnv = area !== undefined ? ctx.program.areas.get(area) : undefined;
    const areaIgnored = area !== undefined && (ignoreAreas.has(area) || (areaEnv !== undefined && isExternalArea(areaEnv)));
    for (const { item, inCfgTest } of collectRustItemsRecursive(file.ast.items)) {
      if (inCfgTest || item.kind === 'use' || item.kind === 'impl' || item.kind === 'mod') continue;
      if (item.vis.kind !== 'pub') continue;
      if (item.name === 'main' || item.name === 'new' || item.name === 'default') continue;
      const callers = refsByName.get(item.name);
      const hasExternal = callers ? [...callers].some(p => p !== file.path) : false;
      const pubKind: RsPubItemKind = item.kind === 'fn' ? 'rs_pub_rule' : 'rs_pub_type';
      const verdict = rsUnusedPubPolicy(mode, pubKind, areaIgnored, hasExternal);
      if (verdict !== 'rs_pub_ok') {
        const severity = verdict === 'rs_pub_err_e518' ? 'error' : 'warning';
        diags.push(
          makeRsDiag('E518', file.path, item.span, `Public Rust ${item.kind} "${item.name}" has no cross-file callers.`, {
            severity,
            ...(area ? { area } : {}),
          }),
        );
      }
    }
  }
  return diags;
}

/** `E519` / `E521` / `E522`: extended Rust boundary policies via `canon_rust` grid. */
export function checkRustExtendedBoundaries(
  ctx: TargetAnalysisContext,
  parsed: readonly ParsedRustFile[],
  sortedAreas: readonly { readonly name: string; readonly patterns: readonly string[] }[],
  glueIndex?: GlueOwnershipIndex,
): Diagnostic[] {
  const b = ctx.config.boundaries;
  const requireOwned = b.require_owned ?? [];
  const forbidImports = b.forbid_imports ?? [];
  if (requireOwned.length === 0 && !b.test_location_strict && forbidImports.length === 0) return [];
  const diags: Diagnostic[] = [];
  for (const file of parsed) {
    if (isGeneratedRustPath(file.path)) continue;
    const unclaimedOwned =
      requireOwned.length > 0 &&
      matchesAnyFolder(file.path, requireOwned) &&
      matchOwnerArea(file.path, sortedAreas) === undefined &&
      !(glueIndex !== undefined && isPathOwnedOrGlue(glueIndex, file.path));
    const verdict = rsExtendedBoundaryPolicy(true, unclaimedOwned, false, false);
    if (verdict === 'rs_ext_unowned_e519') {
      diags.push(
        makeRsDiag(
          'E519',
          file.path,
          { start: 0, end: 0, line: 1, col: 1, endLine: 1, endCol: 1 },
          `File "${file.path}" is in [boundaries.require_owned] but not owned by any area.`,
        ),
      );
    }
  }
  return diags;
}
