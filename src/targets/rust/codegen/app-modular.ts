/**
 * Modular split emitter for `split = ["types", "rules", "transitions", "machine"]`.
 */

import type { EmittedFile } from '../../../core/emitter.ts';
import { emitRustPreamble } from './preamble.ts';
import type { RustSplitPart } from './context.ts';

export interface SplitSections {
  readonly typesLines: readonly string[];
  readonly rulesLines: readonly string[];
  readonly transitionsLines: readonly string[];
  readonly machineLines: readonly string[];
}

function joinDir(dir: string, file: string): string {
  const clean = dir.replace(/\/+$/, '');
  return clean.length > 0 ? `${clean}/${file}` : file;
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

  if (wanted.has('types')) {
    const lines: string[] = [];
    emitRustPreamble(lines, { title: `${stem} types & wire codecs`, runtimeModPath });
    if (depUseLines && depUseLines.length > 0) lines.push(...depUseLines, '');
    lines.push(...sections.typesLines);
    files.push({ path: joinDir(dir, partSuffix('types')), content: lines.join('\n') });
  }
  if (wanted.has('rules')) {
    const lines: string[] = [];
    emitRustPreamble(lines, { title: `${stem} pure rules & queries`, runtimeModPath, extraUses: [`super::${stem}_types::*`] });
    lines.push(...sections.rulesLines);
    files.push({ path: joinDir(dir, partSuffix('rules')), content: lines.join('\n') });
  }
  if (wanted.has('transitions')) {
    const lines: string[] = [];
    emitRustPreamble(lines, { title: `${stem} state transitions`, runtimeModPath, extraUses: [`super::${stem}_types::*`, `super::${stem}_rules::*`] });
    lines.push(...sections.transitionsLines);
    files.push({ path: joinDir(dir, partSuffix('transitions')), content: lines.join('\n') });
  }
  if (wanted.has('machine')) {
    const lines: string[] = [];
    emitRustPreamble(lines, { title: `${stem} machine facade`, runtimeModPath, extraUses: [`super::${stem}_types::*`, `super::${stem}_rules::*`, `super::${stem}_transitions::*`] });
    lines.push(...sections.machineLines);
    files.push({ path: joinDir(dir, partSuffix('machine')), content: lines.join('\n') });
  }
  return files;
}
