import type { SpecFile } from '../ast.ts';
import { areaOriginCollisionPolicy, mergeDiamondAreaOrigin } from '../canon_core.rules.canon.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, isSameDepPackage, type CheckedFileInput, type SpecOriginMeta } from '../env.ts';
import { registerAstSpans } from '../span-files.ts';
import { compareCodePoints } from '../tokens.ts';

export interface MergedAreaInput {
  readonly areaName: string;
  readonly originMeta: SpecOriginMeta;
  readonly primary: CheckedFileInput;
  readonly fragments: readonly CheckedFileInput[];
  readonly files: readonly string[];
  readonly fileSet: ReadonlySet<string>;
  readonly mergedSpec: SpecFile;
}

function mergeOriginMeta(existing: SpecOriginMeta, incoming: SpecOriginMeta): SpecOriginMeta {
  const mergedOrigin = mergeDiamondAreaOrigin(existing.origin, incoming.origin);
  if (existing.origin === 'area_transitive_dep' && incoming.origin === 'area_direct_dep') {
    return {
      origin: mergedOrigin,
      ...(incoming.depKey !== undefined ? { depKey: incoming.depKey } : existing.depKey !== undefined ? { depKey: existing.depKey } : {}),
      ...(incoming.canonicalPackageId !== undefined
        ? { canonicalPackageId: incoming.canonicalPackageId }
        : existing.canonicalPackageId !== undefined
          ? { canonicalPackageId: existing.canonicalPackageId }
          : {}),
      ...(incoming.depManifestCodec !== undefined
        ? { depManifestCodec: incoming.depManifestCodec }
        : existing.depManifestCodec !== undefined
          ? { depManifestCodec: existing.depManifestCodec }
          : {}),
    };
  }
  return mergedOrigin === existing.origin ? existing : { ...existing, origin: mergedOrigin };
}

/**
 * Separates primary `area <name>` files from `fragment area <name>` files,
 * validates uniqueness/existence and cross-package origin collisions (with
 * diamond deduplication), and merges declarations into one `SpecFile` per area
 * while preserving originating file-span provenance.
 */
export function partitionAndMergeAreaFiles(
  inputs: readonly CheckedFileInput[],
  diags: Diagnostic[],
  originByFile?: ReadonlyMap<string, SpecOriginMeta>,
): readonly MergedAreaInput[] {
  const primaries = new Map<string, { item: CheckedFileInput; meta: SpecOriginMeta }>();
  const fragmentsByArea = new Map<string, { item: CheckedFileInput; meta: SpecOriginMeta }[]>();
  const seenFragFilesByArea = new Map<string, Set<string>>();

  for (const item of inputs) {
    registerAstSpans(item.ast, item.file);
    const meta: SpecOriginMeta = originByFile?.get(item.file) ?? { origin: 'area_local' };
    const areaName = item.ast.area.name.name;
    if (item.ast.area.isFragment) {
      let list = fragmentsByArea.get(areaName);
      if (list === undefined) {
        list = [];
        fragmentsByArea.set(areaName, list);
      }
      let seenFiles = seenFragFilesByArea.get(areaName);
      if (seenFiles === undefined) {
        seenFiles = new Set<string>();
        seenFragFilesByArea.set(areaName, seenFiles);
      }
      if (meta.origin !== 'area_local' && seenFiles.has(item.file)) {
        continue;
      }
      seenFiles.add(item.file);
      list.push({ item, meta });
      continue;
    }

    const existing = primaries.get(areaName);
    if (existing !== undefined) {
      if (existing.meta.origin === 'area_local' && meta.origin === 'area_local') {
        addDiag(diags, 'E202', item.file, item.ast.area.name.span, `Duplicate area declaration "${areaName}".`, {
          area: areaName,
          hint: `Use "fragment area ${areaName}" to contribute declarations from another file to area "${areaName}".`,
        });
        continue;
      }
      const samePkg = isSameDepPackage(existing.meta, meta);
      const verdict = areaOriginCollisionPolicy(existing.meta.origin, meta.origin, samePkg);
      if (verdict === 'area_collision_none') {
        existing.meta = mergeOriginMeta(existing.meta, meta);
        continue;
      }
      if (verdict === 'area_collision_local_vs_dep') {
        const depLabel = meta.origin !== 'area_local' ? (meta.depKey ?? meta.canonicalPackageId) : (existing.meta.depKey ?? existing.meta.canonicalPackageId);
        addDiag(
          diags,
          'E202',
          item.file,
          item.ast.area.name.span,
          `Area "${areaName}" collides between a local spec and dependency package "${depLabel ?? 'unknown'}".`,
          { area: areaName },
        );
        continue;
      }
      const leftPkg = existing.meta.depKey ?? existing.meta.canonicalPackageId ?? 'unknown';
      const rightPkg = meta.depKey ?? meta.canonicalPackageId ?? 'unknown';
      addDiag(
        diags,
        'E202',
        item.file,
        item.ast.area.name.span,
        `Area "${areaName}" collides between distinct dependency packages "${leftPkg}" and "${rightPkg}".`,
        { area: areaName },
      );
      continue;
    }
    primaries.set(areaName, { item, meta });
  }

  for (const [areaName, frags] of fragmentsByArea) {
    if (primaries.has(areaName)) continue;
    for (const frag of frags) {
      addDiag(
        diags,
        'E201',
        frag.item.file,
        frag.item.ast.area.name.span,
        `Unknown area "${areaName}" in fragment declaration (no primary "area ${areaName}" file found).`,
        { area: areaName },
      );
    }
  }

  const out: MergedAreaInput[] = [];
  for (const [areaName, entry] of primaries) {
    const primary = entry.item;
    let originMeta = entry.meta;
    const rawFrags = fragmentsByArea.get(areaName) ?? [];
    const frags: CheckedFileInput[] = [];
    for (const frag of rawFrags) {
      if (originMeta.origin === 'area_local' && frag.meta.origin === 'area_local') {
        frags.push(frag.item);
        continue;
      }
      const samePkg = isSameDepPackage(originMeta, frag.meta);
      const verdict = areaOriginCollisionPolicy(originMeta.origin, frag.meta.origin, samePkg);
      if (verdict === 'area_collision_none') {
        originMeta = mergeOriginMeta(originMeta, frag.meta);
        frags.push(frag.item);
      } else if (verdict === 'area_collision_local_vs_dep') {
        const depLabel = frag.meta.origin !== 'area_local' ? (frag.meta.depKey ?? frag.meta.canonicalPackageId) : (originMeta.depKey ?? originMeta.canonicalPackageId);
        addDiag(
          diags,
          'E202',
          frag.item.file,
          frag.item.ast.area.name.span,
          `Fragment for area "${areaName}" collides between a local spec and dependency package "${depLabel ?? 'unknown'}".`,
          { area: areaName },
        );
      } else {
        const leftPkg = originMeta.depKey ?? originMeta.canonicalPackageId ?? 'unknown';
        const rightPkg = frag.meta.depKey ?? frag.meta.canonicalPackageId ?? 'unknown';
        addDiag(
          diags,
          'E202',
          frag.item.file,
          frag.item.ast.area.name.span,
          `Fragment for area "${areaName}" collides between distinct dependency packages "${leftPkg}" and "${rightPkg}".`,
          { area: areaName },
        );
      }
    }
    frags.sort((a, b) => compareCodePoints(a.file, b.file));
    const files = [primary.file, ...frags.map(f => f.file)];
    const mergedSpec: SpecFile =
      frags.length === 0
        ? primary.ast
        : {
            ...primary.ast,
            uses: [...primary.ast.uses, ...frags.flatMap(f => f.ast.uses)],
            decls: [...primary.ast.decls, ...frags.flatMap(f => f.ast.decls)],
          };
    out.push({ areaName, originMeta, primary, fragments: frags, files, fileSet: new Set(files), mergedSpec });
  }
  return out;
}
