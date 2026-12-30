/**
 * Manifest `[codegen.markdown]` and `[codegen.js]` schema parsers and defaults.
 *
 * Pure module (zero `node:*`, `bun:*`, or `typescript` imports).
 */

import {
  parseAreasTable,
  parseEnumOption,
  validateSafeRelDir,
} from './config-codegen-schemas.ts';
import {
  DEFAULT_JS_ADAPTER_FILE_SUFFIX,
  DEFAULT_JS_FILE_SUFFIX,
  DEFAULT_JS_STORE_FILE_SUFFIX,
  DEFAULT_JS_ZOD_CODEC_FILE_SUFFIX,
  DEFAULT_JS_ZOD_FILE_SUFFIX,
  JS_FEATURE_NAMES,
  parseJsFamilyCodegenConfig,
  type JsFamilyCodegenConfig,
  type JsFeatureName,
} from './config-codegen-js.ts';
import { asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import { CanonConfigError, type TomlValue } from './toml.ts';

export {
  DEFAULT_JS_ADAPTER_FILE_SUFFIX,
  DEFAULT_JS_FILE_SUFFIX,
  DEFAULT_JS_STORE_FILE_SUFFIX,
  DEFAULT_JS_ZOD_CODEC_FILE_SUFFIX,
  DEFAULT_JS_ZOD_FILE_SUFFIX,
  JS_FEATURE_NAMES,
  parseJsFamilyCodegenConfig,
  type JsFamilyCodegenConfig,
  type JsFeatureName,
};

export type MarkdownAudience = 'dev' | 'user' | 'both';
export type MarkdownLayout = 'repo' | 'package';
export type MarkdownLangTarget = 'ts' | 'js' | 'python' | 'rust';
export type MarkdownLangSetting = 'auto' | MarkdownLangTarget;

export const DEFAULT_MARKDOWN_PACKAGE_DOCS_DIR = 'docs';

const VALID_MARKDOWN_LANG_TARGETS = new Set<string>(['ts', 'js', 'python', 'rust']);

export interface MarkdownCodegenConfig {
  readonly audience?: MarkdownAudience;
  readonly layout?: MarkdownLayout;
  readonly out_dir?: string;
  readonly user_out_dir?: string;
  readonly package_docs_dir: string;
  readonly auto_areas?: boolean;
  readonly areas: Readonly<Record<string, string>>;
  readonly user_areas: Readonly<Record<string, string>>;
  readonly lang?: MarkdownLangSetting;
  readonly area_langs: Readonly<Record<string, MarkdownLangTarget>>;
  readonly include_empty?: boolean;
}

const ALLOWED_MARKDOWN_KEYS = new Set([
  'audience',
  'layout',
  'out_dir',
  'user_out_dir',
  'package_docs_dir',
  'auto_areas',
  'areas',
  'user_areas',
  'lang',
  'area_langs',
  'include_empty',
]);

function readOptBool(t: Readonly<Record<string, TomlValue>>, section: string, key: string): boolean | undefined {
  return t[key] !== undefined ? readTomlScalar(t[key], `${section}.${key}`, 'boolean', false) : undefined;
}

function readOptRelDir(t: Readonly<Record<string, TomlValue>>, section: string, key: string): string | undefined {
  const raw = readTomlScalar(t[key], `${section}.${key}`, 'opt_string');
  return raw !== undefined ? validateSafeRelDir(raw, `${section}.${key}`) : undefined;
}

function parseAreaLangsTable(raw: TomlValue | undefined, keyPath: string): Record<string, MarkdownLangTarget> {
  const table = asTable(raw, keyPath);
  const out: Record<string, MarkdownLangTarget> = Object.create(null) as Record<string, MarkdownLangTarget>;
  for (const [areaName, langVal] of Object.entries(table)) {
    const cleanArea = areaName.trim();
    if (cleanArea.length === 0) {
      throw new CanonConfigError(`Expected non-empty area name in "${keyPath}".`);
    }
    if (typeof langVal !== 'string' || !VALID_MARKDOWN_LANG_TARGETS.has(langVal.trim())) {
      throw new CanonConfigError(
        `Invalid "${keyPath}.${cleanArea} = ${JSON.stringify(langVal)}": expected one of "ts", "js", "python", "rust".`,
      );
    }
    out[cleanArea] = langVal.trim() as MarkdownLangTarget;
  }
  return out;
}

/** Parses and validates `[codegen.markdown]` in `canon.toml`. */
export function parseMarkdownCodegenConfig(raw: TomlValue): MarkdownCodegenConfig {
  const section = 'codegen.markdown';
  const t = asTable(raw, section);
  assertKnownKeys(t, ALLOWED_MARKDOWN_KEYS, section);

  const audience = parseEnumOption(t, section, 'audience', ['dev', 'user', 'both'] as const);
  const layout = parseEnumOption(t, section, 'layout', ['repo', 'package'] as const);
  const outDir = readOptRelDir(t, section, 'out_dir');
  const userOutDir = readOptRelDir(t, section, 'user_out_dir');
  const rawPkgDocsDir = readOptRelDir(t, section, 'package_docs_dir');
  const autoAreas = readOptBool(t, section, 'auto_areas');
  const areas = parseAreasTable(t.areas, `${section}.areas`);
  const userAreas = parseAreasTable(t.user_areas, `${section}.user_areas`);
  const lang = parseEnumOption(t, section, 'lang', ['auto', 'ts', 'js', 'python', 'rust'] as const);
  const areaLangs = parseAreaLangsTable(t.area_langs, `${section}.area_langs`);
  const includeEmpty = readOptBool(t, section, 'include_empty');

  return {
    ...(audience !== undefined ? { audience } : {}),
    ...(layout !== undefined ? { layout } : {}),
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    ...(userOutDir !== undefined ? { user_out_dir: userOutDir } : {}),
    package_docs_dir: rawPkgDocsDir ?? DEFAULT_MARKDOWN_PACKAGE_DOCS_DIR,
    ...(autoAreas !== undefined ? { auto_areas: autoAreas } : {}),
    areas,
    user_areas: userAreas,
    ...(lang !== undefined ? { lang } : {}),
    area_langs: areaLangs,
    ...(includeEmpty !== undefined ? { include_empty: includeEmpty } : {}),
  };
}
