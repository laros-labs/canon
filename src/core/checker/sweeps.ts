import type { QualifiedName, SweepDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import {
  addDiag,
  fileForSpan,
  lookupCallable,
  type AreaEnv,
  type ProgramEnv,
} from '../env.ts';
import {
  bindLocal,
  checkExpr,
  diag,
  makeBaseContext,
  qnameText,
} from '../expr.ts';
import { STD_TEXT_AXES, unwrapType, type SemType } from '../types.ts';
import type { OnMatchExpr } from './shared.ts';

function checkSweepAxis(
  axis: QualifiedName,
  areaName: string,
  file: string,
  diags: Diagnostic[],
): string | null {
  const segs = axis.segments;
  if (segs.length === 1) {
    const name = segs[0]!.name;
    if (!STD_TEXT_AXES.has(name)) {
      addDiag(
        diags,
        'E201',
        file,
        axis.span,
        `Unknown sweep perturbation axis "${name}".`,
        { area: areaName },
      );
      return null;
    }
    return name;
  }
  if (
    (segs.length === 3 && segs[0]!.name === 'std' && segs[1]!.name === 'text_axes') ||
    (segs.length === 2 && segs[0]!.name === 'text_axes')
  ) {
    const name = segs[segs.length - 1]!.name;
    if (!STD_TEXT_AXES.has(name)) {
      addDiag(
        diags,
        'E201',
        file,
        axis.span,
        `Unknown sweep perturbation axis "${qnameText(axis)}".`,
        { area: areaName },
      );
      return null;
    }
    return name;
  }
  addDiag(
    diags,
    'E201',
    file,
    axis.span,
    `Unknown sweep perturbation axis "${qnameText(axis)}".`,
    { area: areaName },
  );
  return null;
}

function isSweepStringParam(type: SemType): boolean {
  const u = unwrapType(type);
  const inner = u.kind === 'option' ? unwrapType(u.elem) : u;
  return inner.kind === 'string' || (inner.kind === 'refined' && inner.base === 'string');
}

export function checkSweepDecl(
  decl: SweepDecl,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  onMatchExpr: OnMatchExpr,
): void {
  const ctx = makeBaseContext(area, program, diags, 'sweep', { onMatchExpr });
  const tgtLookup = lookupCallable(area, program, decl.target);
  let returnType: SemType = { kind: 'error' };
  if (tgtLookup.entry === undefined) {
    diag(
      ctx,
      tgtLookup.code ?? 'E201',
      decl.target.span,
      tgtLookup.error ?? `Unknown sweep target "${qnameText(decl.target)}".`,
    );
  } else {
    const entry = tgtLookup.entry;
    if (entry.kind === 'action' || (entry.kind === 'rule' && entry.purity === 'state_reader')) {
      diag(
        ctx,
        'E205',
        decl.target.span,
        `Sweep target "${entry.name}" must be a Pure rule, grid, or binds fn.`,
      );
    }
    const hasStringParam = entry.params.some((p) => isSweepStringParam(p.type));
    if (!hasStringParam) {
      diag(
        ctx,
        'E205',
        decl.target.span,
        `Sweep target "${entry.name}" must accept at least one String or String? parameter.`,
      );
    }
    returnType = 'returnType' in entry ? entry.returnType : { kind: 'error' };
  }

  for (const seed of decl.seeds) {
    if (seed.value.length === 0) {
      diag(ctx, 'E205', seed.span, 'Sweep seed string cannot be empty.');
    }
  }

  const activeAxes = new Set<string>();
  for (const ax of decl.axes) {
    const resolved = checkSweepAxis(ax, area.areaName, fileForSpan(area, ax.span), diags);
    if (resolved !== null) {
      if (activeAxes.has(resolved)) {
        diag(ctx, 'E205', ax.span, `Duplicate axis "${resolved}" in sweep "${decl.name.name}".`);
      }
      activeAxes.add(resolved);
    }
  }
  for (const sk of decl.skips) {
    for (const ax of sk.axes) {
      const resolved = checkSweepAxis(ax, area.areaName, fileForSpan(area, ax.span), diags);
      if (resolved !== null && activeAxes.has(resolved)) {
        diag(
          ctx,
          'E205',
          ax.span,
          `Axis "${resolved}" cannot appear in both "axes" and "skips" of sweep "${decl.name.name}".`,
        );
      }
    }
  }

  const [pSeed, pVariant, pOut] = decl.expectParams;
  bindLocal(ctx, pSeed, { kind: 'string' }, 'Sweep expect parameter');
  bindLocal(ctx, pVariant, { kind: 'string' }, 'Sweep expect parameter');
  bindLocal(ctx, pOut, returnType, 'Sweep expect parameter');
  checkExpr(decl.expectExpr, { kind: 'bool' }, ctx);
}
