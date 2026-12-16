import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { EMBEDDED_LLMS_MD } from './embedded-llms.ts';
import { EMBEDDED_REVIEW_MD } from './embedded-review.ts';
import { EMBEDDED_SKILL_MD } from './embedded-skill.ts';

function docsUsage(): string {
  return [
    'Usage:',
    '  canon docs [--skill | --review]',
    '',
    'Options:',
    '  --skill      Print SKILL.md instead of LLMS.md',
    '  --review     Print SPEC_REVIEW.md (spec-reviewer checklist) instead of LLMS.md',
    '  -h, --help   Show this help message',
  ].join('\n');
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

/** Handles `canon docs [--skill | --review]` and alias `canon llms`. */
export function runDocs(argv: readonly string[]): number {
  let mode: 'llms' | 'skill' | 'review' | null = null;
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      console.log(docsUsage());
      return 0;
    }
    if (arg === '--skill' || arg === '--review') {
      const nextMode = arg === '--skill' ? 'skill' : 'review';
      if (mode !== null && mode !== nextMode) {
        console.error(`canon docs: "--skill" and "--review" cannot be combined\n${docsUsage()}`);
        return 2;
      }
      mode = nextMode;
      continue;
    }
    console.error(`canon docs: unknown option "${arg}"\n${docsUsage()}`);
    return 2;
  }
  const text =
    mode === 'skill' ? EMBEDDED_SKILL_MD : mode === 'review' ? EMBEDDED_REVIEW_MD : EMBEDDED_LLMS_MD;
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
      : [
          join(baseRoot, '.agents', 'skills', 'canon', 'SKILL.md'),
          join(baseRoot, '.claude', 'skills', 'canon', 'SKILL.md'),
        ];

  const skillText = EMBEDDED_SKILL_MD.endsWith('\n') ? EMBEDDED_SKILL_MD : `${EMBEDDED_SKILL_MD}\n`;
  for (const filePath of targetFiles) {
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, skillText, 'utf8');
    console.log(`Installed ${filePath}`);
  }
  return 0;
}
