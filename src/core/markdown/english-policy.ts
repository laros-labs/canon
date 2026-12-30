/**
 * Thin policy bridge binding `canon_targets` generated English/surface policy rules
 * (`selectRuleVerbalizationIdiom`, `docSurfaceVisibility`) to the pure verbalizer
 * and target-surface modules (`english-expr.ts`, `english-decls.ts`, `target-surface.ts`).
 */

import { docSurfaceVisibility, selectRuleVerbalizationIdiom } from '../../targets/canon_targets.rules.canon.ts';
import type { DocAudienceMode, DocTargetLang, RuleIdiomKind } from '../../targets/canon_targets.types.canon.ts';
import type { EnglishAudience, EnglishContext, RuleIdiomFlags } from './english-expr.ts';
import type { DocTargetLangId } from './target-surface.ts';

/** Maps a generated `DocTargetLang` enum value to a code-fence target identifier. */
export function docTargetLangToId(lang: DocTargetLang): DocTargetLangId {
  switch (lang) {
    case 'doc_lang_ts':
      return 'ts';
    case 'doc_lang_js':
      return 'js';
    case 'doc_lang_python':
      return 'python';
    case 'doc_lang_rust':
      return 'rust';
  }
}

/** Maps a generated `DocAudienceMode` enum value to an `EnglishAudience`. */
export function docAudienceModeToEnglish(aud: DocAudienceMode): EnglishAudience {
  return aud === 'doc_aud_user' ? 'user' : 'dev';
}

/** Builds an `EnglishContext` backed by the `canon_targets::select_rule_verbalization_idiom` grid. */
export function createEnglishPolicyContext(
  aud: DocAudienceMode,
  constValues: ReadonlyMap<string, string>,
): EnglishContext {
  return {
    audience: docAudienceModeToEnglish(aud),
    constValues,
    selectIdiom: (flags: RuleIdiomFlags): RuleIdiomKind =>
      selectRuleVerbalizationIdiom(
        flags.isClampPattern,
        flags.isGuardElseCall,
        flags.isFilterOrMapPipe,
        flags.isFoldAgg,
        flags.isTopMatch,
      ),
  };
}

/** Delegates declaration/field visibility checks to `canon_targets::doc_surface_visibility`. */
export function isDocSurfaceVisible(aud: DocAudienceMode, isPubDecl: boolean, isGhostOrDropped: boolean): boolean {
  return docSurfaceVisibility(aud, isPubDecl, isGhostOrDropped);
}
