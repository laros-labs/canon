import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { formatCliUsageError, hasHelpFlag, parseCliWithNodeUtil } from './args.ts';
import { EMBEDDED_DOC_PAGES, type EmbeddedDocPage } from './embedded-docs-pages.ts';
import { EMBEDDED_LLMS_MD } from './embedded-llms.ts';
import { EMBEDDED_REVIEW_MD } from './embedded-review.ts';
import { EMBEDDED_SKILL_MD } from './embedded-skill.ts';
import { DOCS_CLI_OPTIONS, SKILL_INSTALL_CLI_OPTIONS } from './option-schemas.ts';

function docsUsage(): string {
  return [
    'Usage:',
    '  canon docs [--full | --list | --skill | --review | <page>]',
    '',
    'Options:',
    '  --full, --all  Print LLMS.md followed by all embedded docs/ pages',
    '  --list         List available embedded documentation page slugs',
    '  --skill        Print SKILL.md instead of LLMS.md',
    '  --review       Print SPEC_REVIEW.md (spec-reviewer checklist) instead of LLMS.md',
    '  -h, --help     Show this help message',
  ].join('\n');
}

function findDocPage(query: string): EmbeddedDocPage | undefined {
  const exact = EMBEDDED_DOC_PAGES.find(p => p.slug === query);
  if (exact !== undefined) return exact;
  const lower = query.toLowerCase();
  const ci = EMBEDDED_DOC_PAGES.find(p => p.slug.toLowerCase() === lower);
  if (ci !== undefined) return ci;
  return EMBEDDED_DOC_PAGES.find(p => {
    const slash = p.slug.lastIndexOf('/');
    const base = slash >= 0 ? p.slug.slice(slash + 1) : p.slug;
    return base.toLowerCase() === lower;
  });
}

function skillUsage(): string {
  return [
    'Usage:',
    '  canon skill [print | install [--global] [--out-dir <path>]]',
    '',
    'Commands:',
    '  print            Print the embedded SKILL.md (default)',
    '  install          Write SKILL.md into .agents/skills/canon/ and .claude/skills/canon/',
    '',
    'Options:',
    '  -g, --global     Install into ~/.agents/skills/ and ~/.claude/skills/',
    '  --out-dir <path> Install into <path>/canon/SKILL.md',
    '  -h, --help       Show this help message',
  ].join('\n');
}

function writeOutText(text: string): void {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

/** Handles `canon docs [--full | --list | --skill | --review | <page>]`. */
export function runDocs(argv: readonly string[]): number {
  if (hasHelpFlag(argv)) {
    console.log(docsUsage());
    return 0;
  }
  const parsed = parseCliWithNodeUtil('docs', argv, DOCS_CLI_OPTIONS);
  if (parsed === null) return 2;

  const modes: ('full' | 'list' | 'skill' | 'review' | 'page')[] = [];
  if (parsed.values.full === true || parsed.values.all === true) modes.push('full');
  if (parsed.values.list === true) modes.push('list');
  if (parsed.values.skill === true) modes.push('skill');
  if (parsed.values.review === true) modes.push('review');
  if (parsed.positionals.length > 0) modes.push('page');

  if (modes.length > 1 || parsed.positionals.length > 1) {
    console.error(`canon docs: options and page arguments cannot be combined\n${docsUsage()}`);
    return 2;
  }

  const mode = modes[0] ?? 'llms';
  if (mode === 'list') {
    writeOutText(EMBEDDED_DOC_PAGES.map(p => `${p.slug} — ${p.label}`).join('\n'));
    return 0;
  }
  if (mode === 'full') {
    const sections = [EMBEDDED_LLMS_MD.trimEnd(), ...EMBEDDED_DOC_PAGES.map(p => p.content.trimEnd())];
    writeOutText(sections.join('\n\n---\n\n'));
    return 0;
  }
  if (mode === 'page') {
    const pageQuery = parsed.positionals[0]!;
    const found = findDocPage(pageQuery);
    if (found === undefined) {
      console.error(`canon docs: unknown page "${pageQuery}". Run "canon docs --list" to see available pages.`);
      return 2;
    }
    writeOutText(found.content);
    return 0;
  }
  const text = mode === 'skill' ? EMBEDDED_SKILL_MD : mode === 'review' ? EMBEDDED_REVIEW_MD : EMBEDDED_LLMS_MD;
  writeOutText(text);
  return 0;
}

/** Handles `canon skill [print | install [--global] [--out-dir <path>]]`. */
export function runSkill(argv: readonly string[]): number {
  const sub = argv[0];
  if (sub === '--help' || sub === '-h') {
    console.log(skillUsage());
    return 0;
  }
  if (sub === undefined || sub === 'print') {
    const rest = sub === undefined ? argv : argv.slice(1);
    if (hasHelpFlag(rest)) {
      console.log(skillUsage());
      return 0;
    }
    const parsed = parseCliWithNodeUtil('skill', rest, {});
    if (parsed === null) return 2;
    if (parsed.positionals.length > 0) {
      console.error(formatCliUsageError('skill', `unexpected argument "${parsed.positionals[0]}"`));
      return 2;
    }
    writeOutText(EMBEDDED_SKILL_MD);
    return 0;
  }
  if (sub !== 'install') {
    console.error(`canon skill: unknown subcommand "${sub}"\n${skillUsage()}`);
    return 2;
  }

  const installArgs = argv.slice(1);
  if (hasHelpFlag(installArgs)) {
    console.log(skillUsage());
    return 0;
  }
  const parsed = parseCliWithNodeUtil('skill install', installArgs, SKILL_INSTALL_CLI_OPTIONS);
  if (parsed === null) return 2;
  if (parsed.positionals.length > 0) {
    console.error(formatCliUsageError('skill install', `unexpected argument "${parsed.positionals[0]}"`));
    return 2;
  }

  const globalInstall = parsed.values.global === true;
  const rawOutDir = parsed.values['out-dir'];
  if (typeof rawOutDir === 'string' && rawOutDir.trim().length === 0) {
    console.error(`canon skill install: "--out-dir" requires a non-empty path\n${skillUsage()}`);
    return 2;
  }
  const customDir = typeof rawOutDir === 'string' ? rawOutDir : null;

  const baseRoot = globalInstall ? homedir() : process.cwd();
  const targetFiles =
    customDir !== null
      ? [join(resolve(customDir), 'canon', 'SKILL.md')]
      : [join(baseRoot, '.agents', 'skills', 'canon', 'SKILL.md'), join(baseRoot, '.claude', 'skills', 'canon', 'SKILL.md')];

  const skillText = EMBEDDED_SKILL_MD.endsWith('\n') ? EMBEDDED_SKILL_MD : `${EMBEDDED_SKILL_MD}\n`;
  for (const filePath of targetFiles) {
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, skillText, 'utf8');
    console.log(`Installed ${filePath}`);
  }
  return 0;
}
