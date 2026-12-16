import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import type { CanonDiffReport } from '../diff.ts';
import { declKeyAndMeta } from '../diff/normalize.ts';
import { fileForSpan, type ProgramEnv } from '../env.ts';
import type { TaskContractFile } from './types.ts';

/**
 * Enforces zero unresolved `?` holes (`E305`) inside task-scoped symbols (`must_modify`,
 * `must_add`, named `allow_spec`, and modified/added symbols) even when `--draft` / `verify.draft`
 * ignores untouched holes elsewhere in the workspace. Opt out via `verify { allow_holes: true }`.
 */
export function verifyScopedDraftHoles(
  contract: TaskContractFile,
  diff: CanonDiffReport,
  headProgram: ProgramEnv,
  draftHoles: readonly Diagnostic[],
): readonly Diagnostic[] {
  if (draftHoles.length === 0 || contract.verify.allowHoles === true) return [];

  const allowWeakenSet = new Set(
    contract.expectDiff.allowWeaken.map((w) => `${w.area}::${w.symbol}`),
  );
  const strictSymbols = new Set<string>();
  for (const req of [...contract.expectDiff.mustModify, ...contract.expectDiff.mustAdd]) {
    if (req.symbol !== 'area_header') strictSymbols.add(`${req.area}::${req.symbol}`);
  }
  for (const item of contract.scope.allowSpec) {
    if (item.kind === 'symbol' && item.symbol !== 'area_header') {
      strictSymbols.add(`${item.area}::${item.symbol}`);
    }
  }
  for (const sym of diff.changed_symbols) {
    if ((sym.change === 'added' || sym.change === 'modified') && sym.kind !== 'area_header') {
      strictSymbols.add(`${sym.area}::${sym.name}`);
    }
  }
  for (const k of allowWeakenSet) strictSymbols.delete(k);

  const diags: Diagnostic[] = [];
  const seen = new Set<string>();

  for (const key of strictSymbols) {
    const sep = key.indexOf('::');
    if (sep <= 0) continue;
    const areaName = key.slice(0, sep);
    const symName = key.slice(sep + 2);
    const area = headProgram.areas.get(areaName);
    if (area === undefined) continue;

    for (const decl of area.spec.decls) {
      const meta = declKeyAndMeta(decl);
      const matches = meta.name === symName || (symName === 'state' && decl.kind === 'StateDecl');
      if (!matches) continue;

      const declFile = fileForSpan(area, decl.span);
      for (const h of draftHoles) {
        if (h.file !== declFile) continue;
        if (h.span.start.offset < decl.span.start.offset || h.span.end.offset > decl.span.end.offset) {
          continue;
        }
        const dedupKey = `${h.file}:${h.span.start.offset}:${h.span.end.offset}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        diags.push(
          makeDiagnostic('E305', h.file, h.span, h.message, {
            area: areaName,
            hint: `Unresolved ? hole inside task-scoped symbol "${areaName}::${symName}" (resolve the hole or set "allow_holes: true" in verify { ... } when drafting stubs).`,
          }),
        );
      }
    }
  }

  return diags;
}
