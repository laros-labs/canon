import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { EMBEDDED_DOC_PAGES, type EmbeddedDocPage } from './embedded-docs-pages.ts';
import { EMBEDDED_LLMS_MD } from './embedded-llms.ts';
import { EMBEDDED_REVIEW_MD } from './embedded-review.ts';
import { EMBEDDED_SKILL_MD } from './embedded-skill.ts';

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
    '  canon skill [print | install [--global] [--dir <path>]]',
    '',
    'Commands:',
    '  print        Print the embedded SKILL.md (default)',
    '  install      Write SKILL.md into .agents/skills/canon/ and .claude/skills/canon/',
    '',
    'Options:',
    '  --global     Install into ~/.agents/skills/ and ~/.claude/skills/',
    '  --dir <path> Install into <path>/canon/SKILL.md',
    '  -h, --help   Show this help message',
  ].join('\n');
}

function writeOutText(text: string): void {
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

/** Handles `canon docs [--full | --list | --skill | --review | <page>]` and alias `canon llms`. */
export function runDocs(argv: readonly string[]): number {
  let mode: 'llms' | 'full' | 'list' | 'skill' | 'review' | 'page' | null = null;
  let pageQuery: string | null = null;
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      console.log(docsUsage());
      return 0;
    }
    if (arg === '--skill' || arg === '--review' || arg === '--full' || arg === '--all' || arg === '--list') {
      const nextMode = arg === '--skill' ? 'skill' : arg === '--review' ? 'review' : arg === '--list' ? 'list' : 'full';
      if (mode !== null && mode !== nextMode) {
        console.error(`canon docs: options and page arguments cannot be combined\n${docsUsage()}`);
        return 2;
      }
      mode = nextMode;
      continue;
    }
    if (arg.startsWith('-')) {
      console.error(`canon docs: unknown option "${arg}"\n${docsUsage()}`);
      return 2;
    }
    if (mode !== null) {
      console.error(`canon docs: options and page arguments cannot be combined\n${docsUsage()}`);
      return 2;
    }
    mode = 'page';
    pageQuery = arg;
  }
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
    const found = findDocPage(pageQuery!);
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

/** Handles `canon skill [print | install [--global] [--dir <path>]]`. */
export function runSkill(argv: readonly string[]): number {
  const sub = argv[0];
  if (sub === '--help' || sub === '-h') {
    console.log(skillUsage());
    return 0;
  }
  if (sub === undefined || sub === 'print') {
    for (const extra of argv.slice(sub === undefined ? 0 : 1)) {
      if (extra === '--help' || extra === '-h') {
        console.log(skillUsage());
        return 0;
      }
      console.error(`canon skill: unknown option "${extra}"\n${skillUsage()}`);
      return 2;
    }
    writeOutText(EMBEDDED_SKILL_MD);
    return 0;
  }
  if (sub !== 'install') {
    console.error(`canon skill: unknown subcommand "${sub}"\n${skillUsage()}`);
    return 2;
  }

  let globalInstall = false;
  let customDir: string | null = null;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      console.log(skillUsage());
      return 0;
    }
    if (arg === '--global' || arg === '-g') {
      globalInstall = true;
      continue;
    }
    if (arg === '--dir') {
      const nextVal = argv[++i];
      if (nextVal === undefined || nextVal.length === 0) {
        console.error(`canon skill install: "--dir" requires a path\n${skillUsage()}`);
        return 2;
      }
      customDir = nextVal;
      continue;
    }
    if (arg.startsWith('--dir=')) {
      const val = arg.slice('--dir='.length);
      if (val.length === 0) {
        console.error(`canon skill install: "--dir=" requires a path\n${skillUsage()}`);
        return 2;
      }
      customDir = val;
      continue;
    }
    console.error(`canon skill install: unknown option "${arg}"\n${skillUsage()}`);
    return 2;
  }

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
