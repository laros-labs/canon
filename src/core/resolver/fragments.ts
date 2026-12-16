import type { SpecFile } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type CheckedFileInput } from '../env.ts';
import { registerAstSpans } from '../span-files.ts';
import { compareCodePoints } from '../tokens.ts';

export interface MergedAreaInput {
  readonly areaName: string;
  readonly primary: CheckedFileInput;
  readonly fragments: readonly CheckedFileInput[];
  readonly files: readonly string[];
  readonly fileSet: ReadonlySet<string>;
  readonly mergedSpec: SpecFile;
}

/**
 * Separates primary `area <name>` files from `fragment area <name>` files,
 * validates uniqueness/existence, and merges declarations into one `SpecFile`
 * per area while preserving originating file-span provenance.
 */
export function partitionAndMergeAreaFiles(
  inputs: readonly CheckedFileInput[],
  diags: Diagnostic[],
): readonly MergedAreaInput[] {
  const primaries = new Map<string, CheckedFileInput>();
  const fragmentsByArea = new Map<string, CheckedFileInput[]>();

  for (const item of inputs) {
    registerAstSpans(item.ast, item.file);
    const areaName = item.ast.area.name.name;
    if (item.ast.area.isFragment) {
      let list = fragmentsByArea.get(areaName);
      if (list === undefined) {
        list = [];
        fragmentsByArea.set(areaName, list);
      }
      list.push(item);
      continue;
    }

    if (primaries.has(areaName)) {
      addDiag(
        diags,
        'E202',
        item.file,
        item.ast.area.name.span,
        `Duplicate area declaration "${areaName}".`,
        {
          area: areaName,
          hint: `Use "fragment area ${areaName}" to contribute declarations from another file to area "${areaName}".`,
        },
      );
      continue;
    }
    primaries.set(areaName, item);
  }

  for (const [areaName, frags] of fragmentsByArea) {
    if (primaries.has(areaName)) continue;
    for (const frag of frags) {
      addDiag(
        diags,
        'E201',
        frag.file,
        frag.ast.area.name.span,
        `Unknown area "${areaName}" in fragment declaration (no primary "area ${areaName}" file found).`,
        { area: areaName },
      );
    }
  }

  const out: MergedAreaInput[] = [];
  for (const [areaName, primary] of primaries) {
    const frags = [...(fragmentsByArea.get(areaName) ?? [])].sort((a, b) =>
      compareCodePoints(a.file, b.file),
    );
    const files = [primary.file, ...frags.map((f) => f.file)];
    const mergedSpec: SpecFile =
      frags.length === 0
        ? primary.ast
        : {
            ...primary.ast,
            uses: [...primary.ast.uses, ...frags.flatMap((f) => f.ast.uses)],
            decls: [...primary.ast.decls, ...frags.flatMap((f) => f.ast.decls)],
          };
    out.push({
      areaName,
      primary,
      fragments: frags,
      files,
      fileSet: new Set(files),
      mergedSpec,
    });
  }
  return out;
}
