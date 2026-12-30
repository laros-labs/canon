/**
 * Built-in readable, deterministic Markdown specification emitter (`--target markdown`, alias `md`).
 *
 * Consumes `pub` policy rules generated from `specs/canon_targets/canon_markdown.canon`
 * and `specs/canon_targets/canon_english.canon`, routes outputs via `resolveAreaDocPlan`,
 * and delegates pure AST planning, prose splicing, target-surface emission, and English
 * verbalization to `src/core/markdown/`.
 */

import {
  isExternalArea,
  type AreaEnv,
  type CanonConfig,
  type CanonEmitter,
  type CodegenConfig,
  type CodecOptions,
  type EmittedFile,
  type EmitterOptionResolution,
  type EmitterResolveContext,
  type EmitProgramInput,
  type MarkdownAudience,
  type MarkdownCodegenConfig,
  type MarkdownLangSetting,
  type MarkdownLangTarget,
  type ProgramEnv,
} from '../../core/emitter-sdk.ts';
import {
  resolveAreaDocPlan,
  type DocRoutingPolicy,
  type WorkspaceToolchainSnapshot,
} from '../../core/doc-routing.ts';
import {
  compileAreaToMarkdown,
  type DocTargetLangId,
  type EnglishAudience,
  type MdPolicy,
} from '../../core/markdown/index.ts';
import {
  classifyMarkdownExprStyle,
  classifyMarkdownLawRole,
  classifyMarkdownTypeLayout,
  docSurfaceVisibility,
  markdownChapterOrder,
  markdownChapterTitle,
  markdownShouldEmitChapter,
  selectRuleVerbalizationIdiom,
} from '../canon_targets.rules.canon.ts';
import { MARKDOWN_CHAPTER_MEMBERS, type DocAudienceMode, type MarkdownChapter } from '../canon_targets.types.canon.ts';

const VALID_AUDIENCES = new Set<string>(['dev', 'user', 'both']);
const VALID_LANG_SETTINGS = new Set<string>(['auto', 'ts', 'js', 'python', 'rust']);

function normalizeAudience(raw: unknown): MarkdownAudience | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  return VALID_AUDIENCES.has(lower) ? (lower as MarkdownAudience) : undefined;
}

function normalizeLangSetting(raw: unknown): MarkdownLangSetting | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'typescript') return 'ts';
  if (lower === 'javascript' || lower === 'jsdoc') return 'js';
  if (lower === 'py') return 'python';
  if (lower === 'rs') return 'rust';
  return VALID_LANG_SETTINGS.has(lower) ? (lower as MarkdownLangSetting) : undefined;
}

function asRecord(val: unknown): Record<string, unknown> {
  return typeof val === 'object' && val !== null ? (val as Record<string, unknown>) : {};
}

function toStringMap(val: unknown): Record<string, string> {
  const src = asRecord(val);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function toLangMap(val: unknown): Record<string, MarkdownLangTarget> {
  const src = asRecord(val);
  const out: Record<string, MarkdownLangTarget> = Object.create(null) as Record<string, MarkdownLangTarget>;
  for (const [k, v] of Object.entries(src)) {
    const norm = normalizeLangSetting(v);
    if (norm !== undefined && norm !== 'auto') out[k] = norm;
  }
  return out;
}

const DEFAULT_PACKAGE_DOCS_DIR = 'docs';

function buildEffectiveCodegenConfig(options?: Readonly<Record<string, unknown>>): CodegenConfig {
  const full = asRecord(options?.fullCodegen) as Partial<CodegenConfig>;
  const codegenOpts = asRecord(options?.codegen);
  const rawMd = Object.keys(codegenOpts).length > 0 ? codegenOpts : asRecord(full.markdown);

  const audience = normalizeAudience(options?.audience) ?? normalizeAudience(rawMd.audience);
  const lang = normalizeLangSetting(options?.lang) ?? normalizeLangSetting(rawMd.lang);
  const layout = rawMd.layout === 'package' || rawMd.layout === 'repo' ? rawMd.layout : undefined;
  const outDir = typeof rawMd.out_dir === 'string' ? rawMd.out_dir : undefined;
  const userOutDir = typeof rawMd.user_out_dir === 'string' ? rawMd.user_out_dir : undefined;
  const pkgDocsDir =
    typeof rawMd.package_docs_dir === 'string' && rawMd.package_docs_dir.trim().length > 0
      ? rawMd.package_docs_dir
      : DEFAULT_PACKAGE_DOCS_DIR;
  const autoAreas = rawMd.auto_areas === true ? true : rawMd.auto_areas === false ? false : undefined;
  const includeEmpty = rawMd.include_empty === true ? true : rawMd.include_empty === false ? false : undefined;

  const mdCfg: MarkdownCodegenConfig = {
    ...(audience !== undefined ? { audience } : {}),
    ...(layout !== undefined ? { layout } : {}),
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    ...(userOutDir !== undefined ? { user_out_dir: userOutDir } : {}),
    package_docs_dir: pkgDocsDir,
    ...(autoAreas !== undefined ? { auto_areas: autoAreas } : {}),
    areas: toStringMap(rawMd.areas),
    user_areas: toStringMap(rawMd.user_areas),
    ...(lang !== undefined ? { lang } : {}),
    area_langs: toLangMap(rawMd.area_langs),
    ...(includeEmpty !== undefined ? { include_empty: includeEmpty } : {}),
  };

  return {
    ...full,
    markdown: mdCfg,
  };
}

function resolveDocPlanForArea(
  area: AreaEnv,
  program: ProgramEnv,
  options?: Readonly<Record<string, unknown>>,
) {
  const codegen = buildEffectiveCodegenConfig(options);
  const genDir =
    typeof options?.defaultOutDir === 'string'
      ? options.defaultOutDir
      : '';
  const usedCliOutDir = options?.usedCliOutDir === true;
  const cliOutDir = typeof options?.cliOutDir === 'string' ? options.cliOutDir : '';
  const projectDefaultTarget =
    typeof options?.projectDefaultTarget === 'string' ? options.projectDefaultTarget : undefined;
  const toolchain = options?.workspaceToolchainSnapshot as WorkspaceToolchainSnapshot | undefined;
  const policy = options?.docRoutingPolicy as DocRoutingPolicy<string> | undefined;

  return resolveAreaDocPlan(area, program, {
    codegen,
    ...(projectDefaultTarget !== undefined ? { projectDefaultTarget } : {}),
    genDir,
    usedCliOutDir,
    cliOutDir,
    ...(toolchain !== undefined ? { toolchain } : {}),
    ...(policy !== undefined ? { policy } : {}),
  });
}

/** Builds the canonical {@link MdPolicy} backed by `canon_targets` generated rules. */
export function createMarkdownPolicy(
  options?: Readonly<Record<string, unknown>>,
  overrides?: { readonly audience?: EnglishAudience; readonly targetLang?: DocTargetLangId },
): MdPolicy {
  const codegenOpts = asRecord(options?.codegen);
  const includeEmpty = options?.includeEmpty === true || codegenOpts.include_empty === true;
  const inlineExprCap =
    typeof options?.inlineExprCap === 'number'
      ? options.inlineExprCap
      : typeof codegenOpts.inline_expr_cap === 'number'
        ? codegenOpts.inline_expr_cap
        : undefined;

  const optAud = normalizeAudience(options?.audience) ?? normalizeAudience(codegenOpts.audience);
  const audience: EnglishAudience = overrides?.audience ?? (optAud === 'user' ? 'user' : 'dev');
  const audEnum: DocAudienceMode = audience === 'user' ? 'doc_aud_user' : 'doc_aud_dev';

  const optLang = normalizeLangSetting(options?.lang) ?? normalizeLangSetting(codegenOpts.lang);
  const targetLang: DocTargetLangId =
    overrides?.targetLang ?? (optLang !== undefined && optLang !== 'auto' ? optLang : 'ts');

  const fullCodegen = asRecord(options?.fullCodegen);
  const defaultCodegen = asRecord(fullCodegen.defaults);
  const langCodegen = asRecord(fullCodegen[targetLang]);
  const familyTables = (['ts', 'js', 'python', 'rust'] as const).map(k => asRecord(fullCodegen[k]));
  const codec = options?.codec as CodecOptions | undefined;
  const readOptBool = (val: unknown): boolean | undefined => (typeof val === 'boolean' ? val : undefined);
  const anyFamilyStrip = familyTables.some(t => t.enum_strip_prefix === true);
  const enumStripPrefix =
    readOptBool(codegenOpts.enum_strip_prefix) ??
    readOptBool(langCodegen.enum_strip_prefix) ??
    readOptBool(defaultCodegen.enum_strip_prefix) ??
    readOptBool(fullCodegen.enum_strip_prefix) ??
    anyFamilyStrip;
  const enumPrefixes: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const fam of familyTables) Object.assign(enumPrefixes, toStringMap(fam.enum_prefixes));
  Object.assign(
    enumPrefixes,
    toStringMap(defaultCodegen.enum_prefixes),
    toStringMap(fullCodegen.enum_prefixes),
    toStringMap(langCodegen.enum_prefixes),
    toStringMap(codegenOpts.enum_prefixes),
  );

  return {
    chapters: MARKDOWN_CHAPTER_MEMBERS,
    chapterOrder: ch => markdownChapterOrder(ch satisfies MarkdownChapter),
    chapterTitle: ch => markdownChapterTitle(ch satisfies MarkdownChapter),
    shouldEmitChapter: (itemCount, include) => markdownShouldEmitChapter(itemCount, include),
    classifyLawRole: (isPure, hasStep, callsBinds) => classifyMarkdownLawRole(isPure, hasStep, callsBinds),
    classifyTypeLayout: (isComposite, isPub, inDomain, inHarness) =>
      classifyMarkdownTypeLayout(isComposite, isPub, inDomain, inHarness),
    classifyExprStyle: (isMultiline, exceedsCap, isBranching) =>
      classifyMarkdownExprStyle(isMultiline, exceedsCap, isBranching),
    isSurfaceVisible: (isPubDecl, isGhostOrDropped) => docSurfaceVisibility(audEnum, isPubDecl, isGhostOrDropped),
    selectIdiom: flags =>
      selectRuleVerbalizationIdiom(
        flags.isClampPattern,
        flags.isGuardElseCall,
        flags.isFilterOrMapPipe,
        flags.isFoldAgg,
        flags.isTopMatch,
      ),
    audience,
    targetLang,
    includeEmpty: audience === 'user' ? false : includeEmpty,
    ...(inlineExprCap !== undefined ? { inlineExprCap } : {}),
    ...(codec !== undefined ? { codec } : {}),
    ...(enumStripPrefix ? { enumStripPrefix: true } : {}),
    ...(Object.keys(enumPrefixes).length > 0 ? { enumPrefixes } : {}),
  };
}

/** Compiles a single checked Canon area to readable, deterministic Markdown. */
export function generateMarkdownForArea(
  area: AreaEnv,
  program: ProgramEnv,
  options?: Readonly<Record<string, unknown>>,
): string {
  const plan = resolveDocPlanForArea(area, program, options);
  const rawAud = normalizeAudience(options?.audience) ?? normalizeAudience(asRecord(options?.codegen).audience);
  const audience: EnglishAudience = rawAud === 'user' ? 'user' : 'dev';
  return compileAreaToMarkdown(area, program, createMarkdownPolicy(options, { audience, targetLang: plan.targetLang }));
}

export type MarkdownEmitOptions = Readonly<Record<string, unknown>>;

/** Built-in Canon emitter producing `<area>.md` (and optional user guide) specification docs (`--target markdown`, alias `md`). */
export const markdownEmitter: CanonEmitter<MarkdownEmitOptions> = {
  id: 'markdown',
  aliases: ['md'],
  kind: 'emitter_docs',
  manifestKey: 'markdown',
  description: 'Readable deterministic Markdown specification compiler for checked Canon specs',
  isConfigured: (cfg: CanonConfig): boolean => cfg.codegen.markdown !== undefined,
  resolveOptions: (ctx: EmitterResolveContext): EmitterOptionResolution<MarkdownEmitOptions> => {
    const usedExplicitOutDir = ctx.usedExplicitOutDir === true;
    const rawMd = ctx.config.codegen.markdown;
    const baseMd =
      rawMd !== undefined && usedExplicitOutDir
        ? {
            ...rawMd,
            layout: 'repo' as const,
            out_dir: undefined,
            user_out_dir: undefined,
            auto_areas: false,
            areas: {},
            user_areas: {},
          }
        : rawMd;

    const cliAudience = normalizeAudience(ctx.cliOverrides?.audience);
    const cliLang = normalizeLangSetting(ctx.cliOverrides?.docLang ?? ctx.cliOverrides?.lang);
    const mdCodegen =
      baseMd !== undefined || cliAudience !== undefined || cliLang !== undefined
        ? {
            ...(baseMd ?? {}),
            ...(cliAudience !== undefined ? { audience: cliAudience } : {}),
            ...(cliLang !== undefined ? { lang: cliLang } : {}),
          }
        : undefined;

    const routedToWorkspace =
      !usedExplicitOutDir &&
      mdCodegen !== undefined &&
      (mdCodegen.layout === 'package' ||
        mdCodegen.out_dir !== undefined ||
        mdCodegen.user_out_dir !== undefined ||
        Object.keys(mdCodegen.areas ?? {}).length > 0 ||
        Object.keys(mdCodegen.user_areas ?? {}).length > 0 ||
        mdCodegen.auto_areas === true);

    const defaultOutDir = routedToWorkspace ? (ctx.defaultOutDir ?? ctx.config.project.gen_dir) : undefined;
    const workspaceToolchainSnapshot = !usedExplicitOutDir
      ? (ctx.hostData?.workspaceToolchainSnapshot as WorkspaceToolchainSnapshot | undefined)
      : undefined;
    const docRoutingPolicy = ctx.hostData?.docRoutingPolicy as DocRoutingPolicy<string> | undefined;

    const options: MarkdownEmitOptions = {
      codec: ctx.config.codec,
      ...(mdCodegen !== undefined ? { codegen: mdCodegen } : {}),
      ...(cliAudience !== undefined ? { audience: cliAudience } : {}),
      ...(cliLang !== undefined ? { lang: cliLang } : {}),
      fullCodegen: ctx.config.codegen,
      ...(defaultOutDir !== undefined ? { defaultOutDir } : {}),
      projectDefaultTarget: ctx.config.project.target,
      usedCliOutDir: usedExplicitOutDir,
      ...(!usedExplicitOutDir && ctx.cliOutDir !== undefined ? { cliOutDir: ctx.cliOutDir } : {}),
      ...(workspaceToolchainSnapshot !== undefined ? { workspaceToolchainSnapshot } : {}),
      ...(docRoutingPolicy !== undefined ? { docRoutingPolicy } : {}),
    };

    return {
      options,
      routedToWorkspace,
      lockKey: 'markdown',
    };
  },
  getOutputDirs: (options: MarkdownEmitOptions, program?: ProgramEnv): readonly string[] => {
    const dirs = new Set<string>();
    const addDirFromPath = (relPath: string | undefined): void => {
      if (relPath === undefined) return;
      const idx = relPath.lastIndexOf('/');
      dirs.add(idx >= 0 ? relPath.slice(0, idx) : '.');
    };
    if (program !== undefined) {
      for (const area of program.areaOrder) {
        if (isExternalArea(area)) continue;
        const plan = resolveDocPlanForArea(area, program, options);
        addDirFromPath(plan.devPath);
        addDirFromPath(plan.userPath);
      }
      return [...dirs];
    }
    const cg = asRecord(options.codegen);
    for (const key of ['out_dir', 'user_out_dir'] as const) {
      if (typeof cg[key] === 'string' && cg[key].length > 0) dirs.add(cg[key]);
    }
    for (const mapKey of ['areas', 'user_areas'] as const) {
      for (const dir of Object.values(toStringMap(cg[mapKey]))) {
        if (dir.length > 0) dirs.add(dir);
      }
    }
    if (dirs.size === 0 && typeof options.defaultOutDir === 'string' && options.defaultOutDir.length > 0) {
      dirs.add(options.defaultOutDir);
    }
    return [...dirs];
  },
  emitProgram: (input: EmitProgramInput<MarkdownEmitOptions>): readonly EmittedFile[] => {
    const { program } = input.bundle;
    const options = input.options;
    const files: EmittedFile[] = [];
    for (const area of program.areaOrder) {
      if (isExternalArea(area)) continue;
      const plan = resolveDocPlanForArea(area, program, options);
      if (plan.devPath !== undefined) {
        files.push({
          path: plan.devPath,
          content: compileAreaToMarkdown(
            area,
            program,
            createMarkdownPolicy(options, { audience: 'dev', targetLang: plan.targetLang }),
          ),
        });
      }
      if (plan.userPath !== undefined) {
        files.push({
          path: plan.userPath,
          content: compileAreaToMarkdown(
            area,
            program,
            createMarkdownPolicy(options, { audience: 'user', targetLang: plan.targetLang }),
          ),
        });
      }
    }
    return files;
  },
};
