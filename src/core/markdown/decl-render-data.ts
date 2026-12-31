/**
 * Shared render context, visibility rules, friendly user type labels, and data/state
 * declaration renderers (`const`, `state`, `entity`, `mixin`, `record`, `type`, `enum`,
 * `lattice`, `atom`) for Canon's readable Markdown compiler.
 *
 * Pure module: zero `node:` / `bun:` / `typescript` / runtime `targets/` imports.
 */

import type {
  AtomDecl,
  ConstDecl,
  Decl,
  EntityDecl,
  EntityField,
  EnumDecl,
  LatticeDecl,
  MixinDecl,
  RecordDecl,
  StateDecl,
  StateField,
  TypeDecl,
  TypeExpr,
} from '../ast.ts';
import {
  DEFAULT_CODEC_CONFIG,
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveWireMemberName,
} from '../config-codec.ts';
import { computeStrippedEnumVariants } from '../config-codegen.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { formatExpr, formatTypeExpr } from '../formatter/expr.ts';
import { formatTypeRef } from '../formatter/patterns.ts';
import {
  buildConstValues,
  formatIdent,
  humanizeIdent,
  verbalizeConstraint,
  verbalizeExpr,
  type EnglishAudience,
  type EnglishContext,
} from './english-expr.ts';
import {
  renderConstSurface,
  renderTypeSurface,
  resolveMixinFields,
  type DocTargetLangId,
  type ResolvedMixinField,
} from './target-surface.ts';
import {
  formatCodecOptsInline,
  formatProseRationale,
  formatRecNote,
  joinBlocks,
  mdInlineCode,
  mdTable,
  type AreaDocExtraction,
  type MdPolicy,
} from './types.ts';

export type ViewSourceDecl = EntityDecl | RecordDecl | MixinDecl;

export interface MdRenderContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly policy: MdPolicy;
  readonly audience: EnglishAudience;
  readonly targetLang: DocTargetLangId;
  readonly englishCtx: EnglishContext;
  readonly sourceDecls: ReadonlyMap<string, ViewSourceDecl>;
}

/** Formats a Markdown heading clamped to H1..H6. */
export function mdHeading(level: number, title: string): string {
  const clamped = Math.min(6, Math.max(1, level));
  return `${'#'.repeat(clamped)} ${title}`;
}

/** Checks visibility according to `policy.isSurfaceVisible` (defaulting to `pub && !hidden` in `user` mode). */
export function checkVisibility(policy: MdPolicy, audience: EnglishAudience, isPub: boolean, isHidden: boolean): boolean {
  if (policy.isSurfaceVisible !== undefined) return policy.isSurfaceVisible(isPub, isHidden);
  return audience === 'dev' ? true : isPub && !isHidden;
}

/** Collects constant values from the local area, imported consts, and visible cross-area modules. */
export function buildProgramConstValues(area: AreaEnv, program: ProgramEnv, orderedDecls: readonly Decl[]): Map<string, string> {
  const map = buildConstValues(orderedDecls);
  for (const [otherName, otherArea] of program.areas) {
    if (otherName === area.areaName) continue;
    const otherVals = buildConstValues(otherArea.spec.decls);
    for (const [k, v] of otherVals) map.set(`${otherName}::${k}`, v);
  }
  const impConsts = area.importedConsts;
  if (impConsts !== undefined) {
    for (const [name, info] of impConsts) {
      if (map.has(name)) continue;
      const qualVal = map.get(`${info.area}::${name}`);
      if (qualVal !== undefined) map.set(name, qualVal);
    }
  }
  return map;
}

/** Indexes entity, record, and mixin declarations by name for accurate view projection surfaces. */
export function buildViewSourceDecls(area: AreaEnv, program: ProgramEnv): Map<string, ViewSourceDecl> {
  const map = new Map<string, ViewSourceDecl>();
  const addFrom = (targetArea: AreaEnv, prefix?: string): void => {
    for (const d of targetArea.spec.decls) {
      if (d.kind === 'EntityDecl' || d.kind === 'RecordDecl' || d.kind === 'MixinDecl') {
        map.set(prefix !== undefined ? `${prefix}::${d.name.name}` : d.name.name, d);
      }
    }
  };
  for (const [name, other] of program.areas) {
    if (name !== area.areaName) addFrom(other, name);
  }
  addFrom(area);
  return map;
}

/** Builds a map of canonical enum member names to stripped/wire display names for an area. */
function buildEnumMemberDisplayMap(area: AreaEnv, program: ProgramEnv, policy: MdPolicy): Map<string, string> {
  const map = new Map<string, string>();
  const manifestCodec = policy.codec ?? DEFAULT_CODEC_CONFIG;
  const collectFromArea = (targetArea: AreaEnv): void => {
    const areaCodecClause = targetArea.header.clauses.find(c => c.kind === 'codec');
    const areaCodec = mergeCodecOptions(manifestCodec, parseAstCodecOpts(extractRawCodecOpts(areaCodecClause)));
    for (const d of targetArea.spec.decls) {
      if (d.kind !== 'EnumDecl') continue;
      const declCodec = mergeCodecOptions(areaCodec, parseAstCodecOpts(d.codecOpts));
      const members = d.variants.map(v => v.name);
      const qualKey = `${targetArea.areaName}::${d.name.name}`;
      const explicitPrefix =
        policy.enumPrefixes !== undefined && Object.hasOwn(policy.enumPrefixes, qualKey)
          ? policy.enumPrefixes[qualKey]
          : policy.enumPrefixes !== undefined && Object.hasOwn(policy.enumPrefixes, d.name.name)
            ? policy.enumPrefixes[d.name.name]
            : undefined;
      const stripped = computeStrippedEnumVariants(members, explicitPrefix, policy.enumStripPrefix === true);
      for (const m of members) {
        const hasExplicit = declCodec.enum_variants !== undefined && Object.hasOwn(declCodec.enum_variants, m);
        const finalName = hasExplicit ? resolveWireMemberName(m, declCodec) : (stripped[m] ?? m);
        if (finalName !== m) {
          map.set(`${d.name.name}.${m}`, finalName);
          if (!map.has(m)) map.set(m, finalName);
        }
      }
    }
  };
  collectFromArea(area);
  for (const [otherName, otherArea] of program.areas) {
    if (otherName !== area.areaName) collectFromArea(otherArea);
  }
  return map;
}

/** Builds a shared {@link MdRenderContext} for a checked area and policy. */
export function createMdRenderContext(
  area: AreaEnv,
  program: ProgramEnv,
  policy: MdPolicy,
  docs: AreaDocExtraction,
): MdRenderContext {
  const audience: EnglishAudience = policy.audience ?? 'dev';
  const targetLang: DocTargetLangId = policy.targetLang ?? 'ts';
  const constValues = buildProgramConstValues(area, program, docs.orderedDecls);
  const enumMemberNames = buildEnumMemberDisplayMap(area, program, policy);
  const englishCtx: EnglishContext = {
    audience,
    constValues,
    ...(enumMemberNames.size > 0 ? { enumMemberNames } : {}),
    ...(policy.selectIdiom !== undefined ? { selectIdiom: policy.selectIdiom } : {}),
  };
  return {
    area,
    program,
    policy,
    audience,
    targetLang,
    englishCtx,
    sourceDecls: buildViewSourceDecls(area, program),
  };
}

/** Returns whether a top-level declaration is visible in the current audience (`dev` vs `user`). */
export function isDeclVisibleInAudience(decl: Decl, ctx: MdRenderContext): boolean {
  if (decl.kind === 'SectionDecl' || decl.kind === 'ProseDecl') return true;
  if (ctx.audience === 'dev') return true;
  switch (decl.kind) {
    case 'ConstDecl':
    case 'EnumDecl':
    case 'LatticeDecl':
    case 'RecordDecl':
    case 'TypeDecl':
    case 'AtomDecl':
    case 'EntityDecl':
    case 'MixinDecl':
    case 'GridDecl':
    case 'ActionDecl':
    case 'WorkflowDecl':
    case 'QueryDecl':
    case 'ViewDecl':
    case 'PortDecl':
    case 'ExternFnDecl':
      return checkVisibility(ctx.policy, ctx.audience, decl.isPub === true, false);
    case 'RuleDecl':
      return checkVisibility(ctx.policy, ctx.audience, decl.isPub === true, decl.isGhost === true);
    case 'StateDecl':
    case 'CheckDecl':
    case 'EffectDecl':
    case 'AssumeDecl':
    case 'InvariantDecl':
    case 'LawDecl':
    case 'SweepDecl':
    case 'ExampleDecl':
      return false;
  }
}

/** Computes a human- or developer-friendly heading text for a declaration. */
export function declDisplayTitle(decl: Decl, audience: EnglishAudience): string {
  switch (decl.kind) {
    case 'ConstDecl':
    case 'EnumDecl':
    case 'LatticeDecl':
    case 'RecordDecl':
    case 'TypeDecl':
    case 'AtomDecl':
    case 'EntityDecl':
    case 'ExternFnDecl':
    case 'GridDecl':
    case 'RuleDecl':
    case 'ActionDecl':
    case 'WorkflowDecl':
    case 'QueryDecl':
    case 'CheckDecl':
    case 'EffectDecl':
    case 'AssumeDecl':
    case 'InvariantDecl':
    case 'LawDecl':
      return audience === 'user' ? humanizeIdent(decl.name.name) : decl.name.name;
    case 'MixinDecl':
      return audience === 'user' ? humanizeIdent(decl.name.name) : `Mixin: ${decl.name.name}`;
    case 'ViewDecl':
      return audience === 'user' ? humanizeIdent(decl.name.name) : `View: ${decl.name.name}`;
    case 'PortDecl':
      return audience === 'user' ? humanizeIdent(decl.name.name) : `Port: ${decl.name.name}`;
    case 'SweepDecl':
      return audience === 'user' ? `Sweep: ${humanizeIdent(decl.name.name)}` : `Sweep: ${decl.name.name}`;
    case 'ExampleDecl':
      return `Scenario: ${decl.name.value}`;
    case 'StateDecl':
      return 'Area State';
    case 'SectionDecl':
      return decl.title;
    case 'ProseDecl':
      return '';
  }
}

/** Renders a non-technical type label for `user` mode tables (zero code syntax). */
export function friendlyUserType(te: TypeExpr, enumMemberNames?: ReadonlyMap<string, string>): string {
  const wrapOpt = (base: string): string => (te.optional ? `optional ${base}` : base);
  if (te.kind === 'tuple') return wrapOpt(`pair/tuple of ${te.elems.map(el => friendlyUserType(el, enumMemberNames)).join(', ')}`);
  if (te.kind === 'inline_record') return wrapOpt(`group (${te.fields.map(f => humanizeIdent(f.name.name)).join(', ')})`);
  if (te.kind === 'inline_subset') {
    const enumName = te.enumRef.name.name;
    return wrapOpt(
      te.members
        .map(m => humanizeIdent(enumMemberNames?.get(`${enumName}.${m.name}`) ?? enumMemberNames?.get(m.name) ?? m.name))
        .join(' or '),
    );
  }
  const ref = formatTypeRef(te.ref);
  const args = te.typeArgs.map(a => friendlyUserType(a, enumMemberNames));
  switch (ref) {
    case 'Int': return wrapOpt('whole number');
    case 'Bool': return wrapOpt('yes/no');
    case 'String': return wrapOpt('text');
    case 'Decimal': return wrapOpt('decimal amount');
    case 'Timestamp': return wrapOpt('timestamp');
    case 'Duration': return wrapOpt('duration');
    case 'Bytes': return wrapOpt('binary data');
    case 'Unit': return wrapOpt('none');
    case 'List': return wrapOpt(args.length === 1 ? `list of ${args[0]}` : 'list');
    case 'Set': return wrapOpt(args.length === 1 ? `set of ${args[0]}` : 'set');
    case 'Map': return wrapOpt(args.length === 2 ? `mapping from ${args[0]} to ${args[1]}` : 'mapping');
    case 'Result': return wrapOpt(args.length === 2 ? `${args[0]} or error` : 'result');
    default: return wrapOpt(humanizeIdent(ref));
  }
}

/** Formats attached doc comment, `because` prose, and decision tags per audience. */
export function formatDeclRationale(
  because: { readonly value: string } | undefined,
  decisions: readonly { readonly value: string }[] | undefined,
  doc: string | undefined,
  audience: EnglishAudience,
): string | undefined {
  if (audience === 'user') {
    const parts: string[] = [];
    const docClean = doc?.trim() ?? '';
    const becClean = because?.value.trim() ?? '';
    if (docClean.length > 0) parts.push(docClean);
    if (becClean.length > 0 && becClean !== docClean) parts.push(becClean);
    return parts.length > 0 ? parts.join('\n\n') : undefined;
  }
  return formatProseRationale(
    because as Parameters<typeof formatProseRationale>[0],
    decisions as Parameters<typeof formatProseRationale>[1],
    doc,
  );
}

function formatEntityFieldDetailsDev(f: EntityField | ResolvedMixinField): string {
  const parts: string[] = [];
  if (f.isKey) parts.push('primary `key`');
  else if (f.explicitMutability && f.mutability !== undefined) parts.push(mdInlineCode(f.mutability));
  if (f.isGhost) parts.push('`ghost`');
  if (f.defaultValue !== undefined) parts.push(`default ${mdInlineCode(formatExpr(f.defaultValue))}`);
  return parts.length > 0 ? parts.join(', ') : '—';
}

function hasNonTrivialEntityModifier(f: EntityField | ResolvedMixinField): boolean {
  return (
    f.isKey === true ||
    f.isGhost === true ||
    (f.explicitMutability === true && f.mutability === 'static') ||
    f.defaultValue !== undefined
  );
}

function formatRestFieldUserType(restType: TypeExpr): string {
  if (restType.kind === 'named' && formatTypeRef(restType.ref) === 'Map' && restType.typeArgs.length === 2) {
    return `map of ${friendlyUserType(restType.typeArgs[0]!)} to ${friendlyUserType(restType.typeArgs[1]!)}`;
  }
  return friendlyUserType(restType);
}

function formatStateFieldNotesDev(f: StateField): string {
  const parts: string[] = [];
  if (f.isGhost) parts.push('`ghost`');
  if (f.explicitMutability && f.mutability !== undefined) parts.push(mdInlineCode(f.mutability));
  return parts.length > 0 ? parts.join(', ') : '—';
}

export function renderConstBlock(decl: ConstDecl, doc: string | undefined, ctx: MdRenderContext, level: number): string {
  if (ctx.audience === 'user') {
    const val = ctx.englishCtx.constValues.get(decl.name.name) ?? formatExpr(decl.value);
    const spliced = ctx.englishCtx.constValues.has(decl.name.name) ? formatIdent(decl.name.name, ctx.englishCtx) : val;
    const rat = formatDeclRationale(decl.because, undefined, doc, 'user');
    return joinBlocks([mdHeading(level, humanizeIdent(decl.name.name)), `Value: **${spliced}**`, rat]);
  }
  return joinBlocks([
    mdHeading(level, decl.name.name),
    formatDeclRationale(decl.because, undefined, doc, 'dev'),
    renderConstSurface(decl, ctx.targetLang),
  ]);
}

export function renderEntityOrMixinBlock(
  decl: EntityDecl | MixinDecl,
  doc: string | undefined,
  ctx: MdRenderContext,
  level: number,
): string {
  const isEntity = decl.kind === 'EntityDecl';
  const title = declDisplayTitle(decl, ctx.audience);
  const seen = new Set<string>();
  const allFields: (EntityField | ResolvedMixinField)[] = [];
  const fieldRawName = (f: EntityField | ResolvedMixinField): string =>
    typeof f.name === 'string' ? f.name : f.name.name;
  const pushField = (f: EntityField | ResolvedMixinField): void => {
    const fname = fieldRawName(f);
    if (seen.has(fname)) return;
    seen.add(fname);
    if (ctx.audience === 'user' && f.isGhost) return;
    allFields.push(f);
  };
  for (const inh of resolveMixinFields(decl.mixins, ctx.sourceDecls)) pushField(inh);
  for (const f of [...(isEntity ? decl.keys ?? [] : []), ...decl.fields]) pushField(f);

  if (ctx.audience === 'user') {
    const table =
      allFields.length > 0
        ? mdTable(
            ['Field', 'Type', 'Default'],
            allFields.map(f => [
              humanizeIdent(fieldRawName(f)),
              friendlyUserType(f.type),
              f.defaultValue !== undefined ? verbalizeExpr(f.defaultValue, ctx.englishCtx) : '—',
            ]),
          )
        : undefined;
    return joinBlocks([mdHeading(level, title), doc, table]);
  }

  const notes: string[] = [isEntity ? (decl.isPub ? 'Public entity' : 'Entity') : decl.isPub ? 'Public mixin' : 'Mixin'];
  if (isEntity && decl.bound !== undefined) notes.push(`bound ${mdInlineCode(decl.bound.raw)}`);
  else if (isEntity && decl.boundRef !== undefined) notes.push(`bound ${mdInlineCode(decl.boundRef.name)}`);
  if (decl.mixins !== undefined && decl.mixins.length > 0) {
    notes.push(`includes ${decl.mixins.map(m => mdInlineCode(formatTypeExpr(m.target))).join(', ')}`);
  }
  const constraints: string[] = [];
  if (isEntity) {
    for (const idx of decl.indexes ?? []) {
      const label = idx.kind === 'unique' ? 'Unique' : 'Index';
      constraints.push(`- **${label}** ${mdInlineCode(idx.name.name)}: (${idx.fields.map(f => mdInlineCode(f.name)).join(', ')})`);
    }
    for (const ac of decl.acyclics ?? []) {
      const neg = ac.isNegative ? 'Not acyclic' : 'Acyclic';
      const hops =
        ac.maxHops !== undefined
          ? ` (max hops: ${mdInlineCode(ac.maxHops.raw)})`
          : ac.maxHopsRef !== undefined
            ? ` (max hops: ${mdInlineCode(ac.maxHopsRef.name)})`
            : '';
      constraints.push(`- **${neg}:** ${mdInlineCode(ac.field.name)}${hops}`);
    }
  }
  const detailsTable =
    allFields.some(hasNonTrivialEntityModifier)
      ? mdTable(['Field', 'Details'], allFields.map(f => [mdInlineCode(fieldRawName(f)), formatEntityFieldDetailsDev(f)]))
      : undefined;

  return joinBlocks([
    mdHeading(level, title),
    doc,
    `${notes.join(' · ')}.`,
    renderTypeSurface(decl, ctx.targetLang, ctx.sourceDecls),
    detailsTable,
    constraints.length > 0 ? constraints.join('\n') : undefined,
  ]);
}

export function renderMergedStateBlock(decls: readonly StateDecl[], ctx: MdRenderContext, level: number): string | undefined {
  const seen = new Set<string>();
  const fields: StateField[] = [];
  for (const d of decls) {
    for (const f of d.fields) {
      if (seen.has(f.name.name)) continue;
      seen.add(f.name.name);
      fields.push(f);
    }
  }
  if (fields.length === 0) return undefined;
  return joinBlocks([
    mdHeading(level, 'Area State'),
    mdTable(
      ['Variable', 'Initial', 'Notes'],
      fields.map(f => [mdInlineCode(f.name.name), verbalizeExpr(f.init, ctx.englishCtx), formatStateFieldNotesDev(f)]),
    ),
  ]);
}

export function renderStateBlock(decl: StateDecl, ctx: MdRenderContext, level: number): string {
  return renderMergedStateBlock([decl], ctx, level) ?? mdHeading(level, 'Area State');
}

export function renderTypeCardBlock(
  decl: RecordDecl | TypeDecl | EnumDecl | LatticeDecl | AtomDecl,
  doc: string | undefined,
  ctx: MdRenderContext,
  level: number,
): string {
  const baseTitle = declDisplayTitle(decl, ctx.audience);
  const title =
    ctx.audience === 'dev' && decl.kind === 'TypeDecl' && decl.def.kind === 'opaque' && decl.typeParams !== undefined && decl.typeParams.length > 0
      ? `${baseTitle}<${decl.typeParams.map(t => t.name).join(', ')}>`
      : baseTitle;

  if (ctx.audience === 'user') {
    if (decl.kind === 'RecordDecl') {
      const seen = new Set<string>();
      const rows: string[][] = [];
      const addRow = (n: string, t: TypeExpr): void => {
        if (seen.has(n)) return;
        seen.add(n);
        rows.push([humanizeIdent(n), friendlyUserType(t)]);
      };
      for (const inh of resolveMixinFields(decl.mixins, ctx.sourceDecls)) {
        if (!inh.isGhost) addRow(inh.name, inh.type);
      }
      for (const f of decl.fields) addRow(f.name.name, f.type);
      if (decl.restField !== undefined) {
        rows.push([`${humanizeIdent(decl.restField.name.name)} (additional fields)`, formatRestFieldUserType(decl.restField.type)]);
      }
      return joinBlocks([
        mdHeading(level, title),
        doc,
        rows.length > 0 ? mdTable(['Field', 'Type'], rows) : undefined,
        decl.where !== undefined ? `Constraint: ${verbalizeConstraint(decl.where, ctx.englishCtx, 'record')}` : undefined,
      ]);
    }
    if (decl.kind === 'EnumDecl') {
      const enumNames = ctx.englishCtx.enumMemberNames;
      const memberLabel = (m: string): string => humanizeIdent(enumNames?.get(`${decl.name.name}.${m}`) ?? enumNames?.get(m) ?? m);
      if (decl.backingType === 'Int') {
        const rows = decl.variants.map((v, i) => [
          memberLabel(v.name),
          decl.variantValues?.[i] !== undefined ? String(decl.variantValues[i]) : '—',
        ]);
        return joinBlocks([mdHeading(level, title), doc, mdTable(['Option', 'Value'], rows)]);
      }
      const vals = decl.variants.map(v => `**${memberLabel(v.name)}**`).join(', ');
      return joinBlocks([mdHeading(level, title), doc, `Allowed values: ${vals}.`]);
    }
    if (decl.kind === 'LatticeDecl') {
      return joinBlocks([mdHeading(level, title), doc, `Ordering: ${decl.rungs.map(r => humanizeIdent(r.name)).join(' < ')}.`]);
    }
    if (decl.kind === 'AtomDecl') {
      const rows = decl.fields.map(f => [humanizeIdent(f.name.name), friendlyUserType(f.type)]);
      return joinBlocks([mdHeading(level, title), doc, rows.length > 0 ? mdTable(['Field', 'Type'], rows) : undefined]);
    }
    if (decl.def.kind === 'alias') {
      const decParams =
        decl.def.base.kind === 'named' &&
        formatTypeRef(decl.def.base.ref) === 'Decimal' &&
        decl.def.base.decimalParams !== undefined &&
        decl.def.base.decimalParams.length > 0
          ? ` (${decl.def.base.decimalParams.map(p => formatExpr(p)).join(', ')})`
          : '';
      return joinBlocks([
        mdHeading(level, title),
        doc,
        `Type: ${friendlyUserType(decl.def.base)}${decParams}.`,
        decl.def.where !== undefined ? `Constraint: ${verbalizeConstraint(decl.def.where, ctx.englishCtx, 'scalar')}` : undefined,
      ]);
    }
    if (decl.def.kind === 'opaque') return joinBlocks([mdHeading(level, title), doc]);
    const rows = decl.def.variants.map(v => {
      const seen = new Set<string>();
      const namedParts: string[] = [];
      for (const f of resolveMixinFields(v.mixins, ctx.sourceDecls)) {
        if (f.isGhost || seen.has(f.name)) continue;
        seen.add(f.name);
        namedParts.push(`${humanizeIdent(f.name)} (${friendlyUserType(f.type)})`);
      }
      for (const nf of v.namedFields ?? []) {
        if (seen.has(nf.name.name)) continue;
        seen.add(nf.name.name);
        namedParts.push(`${humanizeIdent(nf.name.name)} (${friendlyUserType(nf.type)})`);
      }
      const details = namedParts.length > 0
        ? namedParts.join(', ')
        : v.payload.length > 0
          ? v.payload.map(p => friendlyUserType(p, ctx.englishCtx.enumMemberNames)).join(', ')
          : '—';
      return [humanizeIdent(v.name.name), details];
    });
    return joinBlocks([mdHeading(level, title), doc, mdTable(['Case', 'Details'], rows)]);
  }

  const notes: string[] = [];
  if (decl.isPub) notes.push('Public');
  if ((decl.kind === 'RecordDecl' || decl.kind === 'TypeDecl') && decl.isRec) {
    const rec = formatRecNote(decl.isRec, decl.maxDepth, decl.maxDepthRef);
    if (rec !== undefined) notes.push(rec);
  }
  const codec = 'codecOpts' in decl ? formatCodecOptsInline(decl.codecOpts) : undefined;
  if (codec !== undefined) notes.push(`codec ${mdInlineCode(codec)}`);

  const extra: (string | undefined)[] = [];
  if (decl.kind === 'RecordDecl' && decl.where !== undefined) {
    extra.push(`Invariant: ${verbalizeConstraint(decl.where, ctx.englishCtx, 'record')}`);
  }
  if (decl.kind === 'TypeDecl' && decl.def.kind === 'alias' && decl.def.where !== undefined) {
    extra.push(`Constraint: ${verbalizeConstraint(decl.def.where, ctx.englishCtx, 'scalar')}`);
  }
  if (decl.kind === 'EnumDecl') {
    for (const s of decl.subDecls) {
      if (s.kind === 'subset') {
        extra.push(`Subset ${mdInlineCode(s.name.name)}: {${s.members.map(m => mdInlineCode(m.name)).join(', ')}}`);
      } else {
        const arms = s.arms.map(a => `${mdInlineCode(a.name.name)} (${a.members.map(m => mdInlineCode(m.name)).join(', ')})`).join('; ');
        extra.push(`Partition ${mdInlineCode(s.name.name)}: ${arms}`);
      }
    }
  }
  if (decl.kind === 'LatticeDecl') {
    extra.push(`Ordering: ${decl.rungs.map(r => mdInlineCode(r.name)).join(' < ')}.`);
  }

  return joinBlocks([
    mdHeading(level, title),
    doc,
    notes.length > 0 ? `${notes.join(' · ')}.` : undefined,
    renderTypeSurface(decl, ctx.targetLang, ctx.sourceDecls),
    ...extra,
  ]);
}
