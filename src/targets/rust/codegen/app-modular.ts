/**
 * Modular split emitter for `split = ["types", "rules", "transitions", "machine"]`.
 */

import type { EmittedFile } from '../../../core/emitter.ts';
import { joinDir } from '../../../core/target.ts';
import { emitRustPreamble } from './preamble.ts';
import type { RustSplitPart } from './context.ts';

export interface SplitSections {
  readonly typesLines: readonly string[];
  readonly rulesLines: readonly string[];
  readonly transitionsLines: readonly string[];
  readonly machineLines: readonly string[];
}

/** Emits separate `<area>.<part>.canon.rs` files according to the configured `split` list. */
export function emitRustModularFiles(
  dir: string,
  stem: string,
  fileSuffix: string,
  parts: readonly RustSplitPart[],
  runtimeModPath: string,
  sections: SplitSections,
  depUseLines?: readonly string[],
): readonly EmittedFile[] {
  const files: EmittedFile[] = [];
  const wanted = new Set(parts);
  const partSuffix = (p: RustSplitPart) => `${stem}.${p}${fileSuffix}`;

  const emitPart = (
    part: RustSplitPart,
    title: string,
    bodyLines: readonly string[],
    extraUses?: readonly string[],
    leadLines?: readonly string[],
  ): void => {
    if (!wanted.has(part)) return;
    const lines: string[] = [];
    const bodyText = [...(leadLines ?? []), ...bodyLines].join('\n');
    emitRustPreamble(lines, { title: `${stem} ${title}`, runtimeModPath, bodyText, ...(extraUses ? { extraUses } : {}) });
    if (leadLines && leadLines.length > 0) lines.push(...leadLines, '');
    lines.push(...bodyLines);
    files.push({ path: joinDir(dir, partSuffix(part)), content: lines.join('\n') });
  };

  emitPart('types', 'types & wire codecs', sections.typesLines, undefined, depUseLines);
  emitPart('rules', 'pure rules & queries', sections.rulesLines, [`super::${stem}_types::*`]);
  emitPart('transitions', 'state transitions', sections.transitionsLines, [`super::${stem}_types::*`, `super::${stem}_rules::*`]);
  emitPart('machine', 'machine facade', sections.machineLines, [`super::${stem}_types::*`, `super::${stem}_rules::*`, `super::${stem}_transitions::*`]);
  return files;
}
