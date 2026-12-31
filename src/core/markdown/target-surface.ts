/**
 * Pure Core multi-language API surface compiler for readable Markdown docs.
 * Emits idiomatic fenced code blocks in `ts`, `js` (+JSDoc), `python`, or `rust`
 * (never `canon` fences).
 *
 * Pure module: zero `node:*`, `bun:*`, `typescript`, or `../../targets/` imports.
 */

import type {
  ActionDecl, AtomDecl, CheckDecl, CodecOpts, ConstDecl, EffectDecl, EntityDecl,
  EnumDecl, ExternFnDecl, Expr, GridDecl, LatticeDecl, MixinDecl, PortDecl,
  QueryDecl, RecordDecl, RuleDecl, TypeDecl, TypeExpr, ViewDecl, WorkflowDecl,
} from '../ast.ts';
import { formatExpr } from '../formatter/expr.ts';
import { formatTypeRef } from '../formatter/patterns.ts';
import { snakeToPascal, toCamelFunctionName, toSnakeCase } from '../naming.ts';
import { mdCodeBlock } from './types.ts';

export type DocTargetLangId = 'ts' | 'js' | 'python' | 'rust';

export type MixinSourceDecl = EntityDecl | RecordDecl | MixinDecl;

export interface ResolvedMixinField {
  readonly name: string;
  readonly type: TypeExpr;
  readonly isGhost?: boolean;
  readonly isKey?: boolean;
  readonly mutability?: 'static' | 'var';
  readonly explicitMutability?: boolean;
  readonly defaultValue?: Expr;
}

/** Returns the Markdown code-fence language identifier for a documentation target. */
export function fenceLangForTarget(lang: DocTargetLangId): string {
  return lang;
}

function substituteTypeExpr(te: TypeExpr, subst: ReadonlyMap<string, TypeExpr>): TypeExpr {
  if (subst.size === 0) return te;
  if (te.kind === 'named') {
    if (te.ref.area === undefined && te.typeArgs.length === 0) {
      const rep = subst.get(te.ref.name.name);
      if (rep !== undefined) {
        return te.optional && !rep.optional && rep.kind !== 'inline_subset' ? { ...rep, optional: true } : rep;
      }
    }
    return te.typeArgs.length === 0 ? te : { ...te, typeArgs: te.typeArgs.map(a => substituteTypeExpr(a, subst)) };
  }
  if (te.kind === 'tuple') return { ...te, elems: te.elems.map(e => substituteTypeExpr(e, subst)) };
  if (te.kind === 'inline_record') return { ...te, fields: te.fields.map(f => ({ ...f, type: substituteTypeExpr(f.type, subst) })) };
  return te;
}

/** Resolves fields inherited via `...MixIn` references (generic substitution, transitive, cycle-safe). */
export function resolveMixinFields(
  mixins: readonly { readonly target: TypeExpr }[] | undefined,
  sourceDecls: ReadonlyMap<string, MixinSourceDecl> | undefined,
  outerSubst: ReadonlyMap<string, TypeExpr> = new Map(),
  visited: Set<string> = new Set(),
): ResolvedMixinField[] {
  if (mixins === undefined || mixins.length === 0 || sourceDecls === undefined) return [];
  const out: ResolvedMixinField[] = [];
  const seen = new Set<string>();
  const push = (f: ResolvedMixinField): void => {
    if (seen.has(f.name)) return;
    seen.add(f.name);
    out.push(f);
  };
  for (const m of mixins) {
    const resolvedTarget = substituteTypeExpr(m.target, outerSubst);
    if (resolvedTarget.kind !== 'named') continue;
    const refKey = formatTypeRef(resolvedTarget.ref);
    const decl = sourceDecls.get(refKey) ?? sourceDecls.get(resolvedTarget.ref.name.name);
    if (decl === undefined || visited.has(refKey)) continue;
    visited.add(refKey);
    const innerSubst = new Map<string, TypeExpr>();
    if (decl.kind === 'RecordDecl' && decl.typeParams !== undefined) {
      for (let i = 0; i < decl.typeParams.length && i < resolvedTarget.typeArgs.length; i++) {
        innerSubst.set(decl.typeParams[i]!.name, resolvedTarget.typeArgs[i]!);
      }
    }
    for (const inh of resolveMixinFields(decl.mixins, sourceDecls, innerSubst, visited)) push(inh);
    for (const f of decl.fields) {
      const entityField = 'mutability' in f ? f : undefined;
      const defaultValue = 'defaultValue' in f ? f.defaultValue : undefined;
      push({
        name: f.name.name,
        type: substituteTypeExpr(f.type, innerSubst),
        ...(entityField !== undefined
          ? {
              isGhost: entityField.isGhost,
              isKey: entityField.isKey,
              mutability: entityField.mutability,
              explicitMutability: entityField.explicitMutability,
            }
          : {}),
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      });
    }
    visited.delete(refKey);
  }
  return out;
}

function mergeTargetFields(
  mixins: readonly { readonly target: TypeExpr }[] | undefined,
  direct: readonly { readonly name: { readonly name: string }; readonly type: TypeExpr; readonly isGhost?: boolean }[],
  lang: DocTargetLangId,
  sourceDecls: ReadonlyMap<string, MixinSourceDecl> | undefined,
  skipGhost: boolean,
): { readonly name: string; readonly type: string }[] {
  const out: { readonly name: string; readonly type: string }[] = [];
  const seen = new Set<string>();
  const add = (rawName: string, type: TypeExpr, isGhost?: boolean): void => {
    if ((skipGhost && isGhost) || seen.has(rawName)) return;
    seen.add(rawName);
    out.push({ name: fieldName(rawName, lang), type: renderTypeExprForTarget(type, lang) });
  };
  for (const inh of resolveMixinFields(mixins, sourceDecls)) add(inh.name, inh.type, inh.isGhost);
  for (const f of direct) add(f.name.name, f.type, f.isGhost);
  return out;
}

function typeParamSuffix(typeParams: readonly string[], lang: DocTargetLangId): string {
  return typeParams.length > 0 ? (lang === 'python' ? `[${typeParams.join(', ')}]` : `<${typeParams.join(', ')}>`) : '';
}

function readCodecStringOpt(opts: CodecOpts | undefined, key: string): string | undefined {
  const field = opts?.fields.find(f => f.name.name === key);
  return field?.value.kind === 'string' ? field.value.value : undefined;
}

function decimalParamSuffix(te: TypeExpr, lang: DocTargetLangId): string {
  if (te.kind !== 'named' || formatTypeRef(te.ref) !== 'Decimal') return '';
  if (te.decimalParams === undefined || te.decimalParams.length === 0) return '';
  const commentPrefix = lang === 'python' ? '#' : '//';
  return ` ${commentPrefix} Decimal(${te.decimalParams.map(p => formatExpr(p)).join(', ')})`;
}

function renderOpaqueType(name: string, lang: DocTargetLangId, typeParams: readonly string[] = []): string {
  const tp = typeParamSuffix(typeParams, lang);
  if (lang === 'ts') return `export type ${name}${tp} = string & { readonly __brand: ${JSON.stringify(name)} };`;
  if (lang === 'js') {
    return typeParams.length === 0
      ? `/** @typedef {string} ${name} */`
      : ['/**', ...typeParams.map(t => ` * @template ${t}`), ` * @typedef {string} ${name}`, ' */'].join('\n');
  }
  if (lang === 'python') return typeParams.length === 0 ? `${name} = NewType(${JSON.stringify(name)}, str)` : `type ${name}${tp} = Any`;
  const phantom = typeParams.length === 1 ? typeParams[0]! : `(${typeParams.join(', ')})`;
  const body = typeParams.length === 0 ? '(pub String);' : `${tp}(pub String, std::marker::PhantomData<${phantom}>);`;
  return `#[derive(Debug, Clone, PartialEq, Eq, Hash)]\npub struct ${name}${body}`;
}

function fnName(name: string, lang: DocTargetLangId): string {
  return lang === 'ts' || lang === 'js' ? toCamelFunctionName(name) : toSnakeCase(name);
}
const fieldName = fnName;

function mapScalarType(raw: string, lang: DocTargetLangId): string {
  switch (raw) {
    case 'Int':
      return lang === 'ts' || lang === 'js' ? 'number' : lang === 'python' ? 'int' : 'i64';
    case 'Bool':
      return lang === 'ts' || lang === 'js' ? 'boolean' : 'bool';
    case 'String':
      return lang === 'ts' || lang === 'js' ? 'string' : lang === 'python' ? 'str' : 'String';
    case 'Unit':
      return lang === 'ts' || lang === 'js' ? 'void' : lang === 'python' ? 'None' : '()';
    case 'Bytes':
      return lang === 'ts' || lang === 'js' ? 'Uint8Array' : lang === 'python' ? 'bytes' : 'Vec<u8>';
    case 'Decimal':
      return lang === 'ts' || lang === 'js' ? 'string' : lang === 'python' ? 'Decimal' : 'Decimal';
    case 'Timestamp':
    case 'Duration':
      return lang === 'ts' || lang === 'js' ? 'number' : lang === 'python' ? 'int' : 'i64';
    default:
      return raw.includes('::') ? raw.split('::').pop() ?? raw : raw;
  }
}

/** Renders a Canon `TypeExpr` in the idiomatic syntax of `lang`. */
export function renderTypeExprForTarget(te: TypeExpr, lang: DocTargetLangId): string {
  const wrapOpt = (base: string): string => {
    if (!te.optional) return base;
    if (lang === 'ts' || lang === 'js') return `${base} | null`;
    if (lang === 'python') return `${base} | None`;
    return `Option<${base}>`;
  };

  if (te.kind === 'tuple') {
    const elems = te.elems.map(e => renderTypeExprForTarget(e, lang));
    if (lang === 'ts' || lang === 'js') return wrapOpt(`readonly [${elems.join(', ')}]`);
    if (lang === 'python') return wrapOpt(`tuple[${elems.join(', ')}]`);
    return wrapOpt(`(${elems.join(', ')})`);
  }
  if (te.kind === 'inline_record') {
    const fs = te.fields.map(f => `${fieldName(f.name.name, lang)}: ${renderTypeExprForTarget(f.type, lang)}`);
    return wrapOpt(`{ ${fs.join(lang === 'ts' ? '; ' : ', ')} }`);
  }
  if (te.kind === 'inline_subset') {
    const members = te.members.map(m => JSON.stringify(m.name)).join(' | ');
    if (lang === 'ts' || lang === 'js') return wrapOpt(members);
    return wrapOpt(mapScalarType(formatTypeRef(te.enumRef), lang));
  }

  const ref = formatTypeRef(te.ref);
  const args = te.typeArgs.map(a => renderTypeExprForTarget(a, lang));
  if (ref === 'List' && args.length === 1) {
    return wrapOpt(lang === 'ts' || lang === 'js' ? `readonly ${args[0]}[]` : lang === 'python' ? `list[${args[0]}]` : `Vec<${args[0]}>`);
  }
  if (ref === 'Set' && args.length === 1) {
    return wrapOpt(lang === 'ts' || lang === 'js' ? `ReadonlySet<${args[0]}>` : lang === 'python' ? `frozenset[${args[0]}]` : `BTreeSet<${args[0]}>`);
  }
  if (ref === 'Map' && args.length === 2) {
    return wrapOpt(lang === 'ts' || lang === 'js' ? `ReadonlyMap<${args[0]}, ${args[1]}>` : lang === 'python' ? `dict[${args[0]}, ${args[1]}]` : `BTreeMap<${args[0]}, ${args[1]}>`);
  }
  if (ref === 'Result' && args.length === 2) {
    return wrapOpt(lang === 'python' ? `Result[${args[0]}, ${args[1]}]` : `Result<${args[0]}, ${args[1]}>`);
  }

  const base = mapScalarType(ref, lang);
  if (args.length === 0) return wrapOpt(base);
  return wrapOpt(lang === 'python' ? `${base}[${args.join(', ')}]` : `${base}<${args.join(', ')}>`);
}

function renderBytesLiteral(hex: string, lang: DocTargetLangId): string {
  const clean = hex.trim().toLowerCase();
  const bytes: string[] = [];
  for (let i = 0; i + 1 < clean.length; i += 2) bytes.push(`0x${clean.slice(i, i + 2)}`);
  return lang === 'python' ? `bytes.fromhex(${JSON.stringify(clean)})` : lang === 'rust' ? `&[${bytes.join(', ')}]` : `new Uint8Array([${bytes.join(', ')}])`;
}

function renderConstValueForTarget(expr: Expr, lang: DocTargetLangId): string {
  if (expr.kind === 'paren') return renderConstValueForTarget(expr.inner, lang);
  if (expr.kind === 'bool') return lang === 'python' ? (expr.value ? 'True' : 'False') : expr.value ? 'true' : 'false';
  if (expr.kind === 'string') return JSON.stringify(expr.value);
  if (expr.kind === 'int' || expr.kind === 'decimal') return expr.raw;
  if (expr.kind === 'none') return lang === 'python' ? 'None' : lang === 'rust' ? 'None' : 'null';
  const isBytesHex =
    (expr.kind === 'builtin' && expr.name === 'bytes_hex') ||
    (expr.kind === 'call' && expr.callee.kind === 'ref' && expr.callee.name.segments.length === 1 && expr.callee.name.segments[0]!.name === 'bytes_hex');
  if (isBytesHex && expr.args[0]?.kind === 'string') return renderBytesLiteral(expr.args[0].value, lang);
  return formatExpr(expr);
}

/** Renders a `const` declaration as a fenced target-language snippet. */
export function renderConstSurface(decl: ConstDecl, lang: DocTargetLangId): string {
  const name = decl.name.name;
  const val = renderConstValueForTarget(decl.value, lang);
  const typeStr = renderTypeExprForTarget(decl.type, lang);
  const isLit =
    decl.value.kind === 'int' || decl.value.kind === 'string' || decl.value.kind === 'bool';
  let code: string;
  switch (lang) {
    case 'ts':
      code = isLit ? `export const ${name} = ${val} as const;` : `export const ${name}: ${typeStr} = ${val};`;
      break;
    case 'js':
      code = `/** @type {${isLit ? val : typeStr}} */\nexport const ${name} = ${val};`;
      break;
    case 'python':
      code = `${name}: Final[${typeStr}] = ${val}`;
      break;
    case 'rust': {
      const rsType = decl.type.kind === 'named' && formatTypeRef(decl.type.ref) === 'String' ? '&str' : typeStr;
      code = `pub const ${name}: ${rsType} = ${val};`;
      break;
    }
  }
  return mdCodeBlock(code, fenceLangForTarget(lang));
}

function renderObjectFieldsBlock(
  name: string,
  fields: readonly { readonly name: string; readonly type: string; readonly optional?: boolean }[],
  lang: DocTargetLangId,
  typeParams: readonly string[] = [],
  rest?: { readonly name: string; readonly keyType: string; readonly valType: string; readonly fullType: string; readonly isMap: boolean },
): string {
  const tp = typeParams.length > 0 ? (lang === 'python' ? `[${typeParams.join(', ')}]` : `<${typeParams.join(', ')}>`) : '';
  switch (lang) {
    case 'ts': {
      const rows = fields.map(f => `  readonly ${f.name}${f.optional ? '?' : ''}: ${f.type};`);
      if (rest !== undefined) {
        const restType = rest.isMap ? `Readonly<Record<${rest.keyType}, ${rest.valType}>>` : rest.fullType;
        rows.push(`  readonly ${rest.name}: ${restType}; // ..${rest.name} catchall`);
      }
      if (rows.length === 0) return `export interface ${name}${tp} {}`;
      return `export interface ${name}${tp} {\n${rows.join('\n')}\n}`;
    }
    case 'js': {
      const lines = typeParams.length > 0
        ? ['/**', ...typeParams.map(t => ` * @template ${t}`), ` * @typedef {object} ${name}`]
        : [`/** @typedef {object} ${name}`];
      for (const f of fields) lines.push(` * @property {${f.type}} ${f.optional ? `[${f.name}]` : f.name}`);
      if (rest !== undefined) {
        lines.push(` * @property {${rest.isMap ? `Record<${rest.keyType}, ${rest.valType}>` : rest.fullType}} ${rest.name}`);
      }
      lines.push(' */');
      return lines.join('\n');
    }
    case 'python': {
      const rows = fields.map(f => `    ${f.name}: ${f.type}`);
      if (rest !== undefined) {
        rows.push(`    ${rest.name}: ${rest.isMap ? `dict[${rest.keyType}, ${rest.valType}]` : rest.fullType}`);
      }
      return `@dataclass(frozen=True)\nclass ${name}${tp}:\n${rows.length === 0 ? '    pass' : rows.join('\n')}`;
    }
    case 'rust': {
      const rows = fields.map(f => `    pub ${f.name}: ${f.type},`);
      if (rest !== undefined) {
        rows.push(`    pub ${rest.name}: ${rest.isMap ? `BTreeMap<${rest.keyType}, ${rest.valType}>` : rest.fullType},`);
      }
      const body = rows.length === 0 ? '' : `${rows.join('\n')}\n`;
      return `#[derive(Debug, Clone, PartialEq, Eq)]\npub struct ${name}${tp} {\n${body}}`;
    }
  }
}

function renderEnumLike(
  name: string,
  variants: readonly { readonly name: string; readonly value?: number }[],
  isIntBacked: boolean,
  lang: DocTargetLangId,
): string {
  switch (lang) {
    case 'ts': {
      if (isIntBacked) {
        const entries = variants.map(v => `${v.name}: ${v.value ?? 0}`).join(', ');
        const vals = variants.map(v => String(v.value ?? 0)).join(' | ');
        return `export const ${name} = { ${entries} } as const;\nexport type ${name} = (typeof ${name})[keyof typeof ${name}]; // ${vals}`;
      }
      return `export type ${name} = ${variants.map(v => JSON.stringify(v.name)).join(' | ')};`;
    }
    case 'js': {
      if (isIntBacked) {
        const entries = variants.map(v => `${v.name}: ${v.value ?? 0}`).join(', ');
        const vals = variants.map(v => String(v.value ?? 0)).join(' | ');
        return `export const ${name} = /** @type {const} */ ({ ${entries} });\n/** @typedef {${vals}} ${name} */`;
      }
      return `/** @typedef {${variants.map(v => JSON.stringify(v.name)).join(' | ')}} ${name} */`;
    }
    case 'python': {
      const base = isIntBacked ? 'IntEnum' : 'StrEnum';
      const body = variants.map(v => {
        const key = v.name.toUpperCase();
        const val = isIntBacked && v.value !== undefined ? String(v.value) : JSON.stringify(v.name);
        return `    ${key} = ${val}`;
      }).join('\n');
      return `class ${name}(${base}):\n${body}`;
    }
    case 'rust': {
      const repr = isIntBacked ? '#[repr(i64)]\n' : '';
      const body = variants.map(v => {
        const key = snakeToPascal(v.name);
        return isIntBacked && v.value !== undefined ? `    ${key} = ${v.value},` : `    ${key},`;
      }).join('\n');
      return `${repr}#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]\npub enum ${name} {\n${body}\n}`;
    }
  }
}

/** Renders a Canon type/data declaration (`Record`, `Enum`, `Lattice`, `Type`, `Entity`, `Mixin`, `Atom`) in `lang`. */
export function renderTypeSurface(
  decl: RecordDecl | EnumDecl | LatticeDecl | TypeDecl | EntityDecl | MixinDecl | AtomDecl,
  lang: DocTargetLangId,
  sourceDecls?: ReadonlyMap<string, MixinSourceDecl>,
): string {
  const name = decl.name.name;
  let code: string;
  switch (decl.kind) {
    case 'EnumDecl':
      code = renderEnumLike(name, decl.variants.map((v, i) => ({ name: v.name, value: decl.variantValues?.[i] })), decl.backingType === 'Int', lang);
      break;
    case 'LatticeDecl':
      code = renderEnumLike(name, decl.rungs.map(r => ({ name: r.name })), false, lang);
      break;
    case 'AtomDecl':
      code = decl.fields.length === 0 ? renderOpaqueType(name, lang) : renderObjectFieldsBlock(name, mergeTargetFields(undefined, decl.fields, lang, sourceDecls, false), lang);
      break;
    case 'RecordDecl': {
      const tps = decl.typeParams?.map(t => t.name) ?? [];
      const rf = decl.restField;
      const isMap = rf !== undefined && rf.type.kind === 'named' && formatTypeRef(rf.type.ref) === 'Map' && rf.type.typeArgs.length === 2;
      const rest = rf !== undefined
        ? {
            name: fieldName(rf.name.name, lang),
            keyType: isMap && rf.type.kind === 'named' ? renderTypeExprForTarget(rf.type.typeArgs[0]!, lang) : 'string',
            valType: isMap && rf.type.kind === 'named' ? renderTypeExprForTarget(rf.type.typeArgs[1]!, lang) : renderTypeExprForTarget(rf.type, lang),
            fullType: renderTypeExprForTarget(rf.type, lang),
            isMap,
          }
        : undefined;
      code = renderObjectFieldsBlock(name, mergeTargetFields(decl.mixins, decl.fields, lang, sourceDecls, false), lang, tps, rest);
      break;
    }
    case 'EntityDecl':
    case 'MixinDecl':
      code = renderObjectFieldsBlock(name, mergeTargetFields(decl.mixins, decl.fields, lang, sourceDecls, true), lang);
      break;
    case 'TypeDecl': {
      const tps = decl.typeParams?.map(t => t.name) ?? [];
      const tp = typeParamSuffix(tps, lang);
      if (decl.def.kind === 'alias') {
        const base = renderTypeExprForTarget(decl.def.base, lang);
        const suffix = decimalParamSuffix(decl.def.base, lang);
        code = lang === 'ts' ? `export type ${name}${tp} = ${base};${suffix}` : lang === 'js' ? `/** @typedef {${base}} ${name} */${suffix}` : lang === 'python' ? `type ${name}${tp} = ${base}` : `pub type ${name}${tp} = ${base};`;
      } else if (decl.def.kind === 'opaque') {
        code = renderOpaqueType(name, lang, tps);
      } else {
        code = renderUnionType(name, decl.def.variants, lang, tps, decl.codecOpts, sourceDecls);
      }
      break;
    }
  }
  return mdCodeBlock(code, fenceLangForTarget(lang));
}

function renderUnionType(
  name: string,
  variants: Extract<TypeDecl['def'], { kind: 'union' }>['variants'],
  lang: DocTargetLangId,
  typeParams: readonly string[],
  codecOpts?: CodecOpts,
  sourceDecls?: ReadonlyMap<string, MixinSourceDecl>,
): string {
  const tp = typeParamSuffix(typeParams, lang);
  const unionStyle = readCodecStringOpt(codecOpts, 'union_style');
  const isUntagged = unionStyle === 'untagged' || unionStyle === 'untagged_exclusive';
  const allSingle = variants.length > 0 && variants.every(v => v.namedFields === undefined && (v.mixins?.length ?? 0) === 0 && v.payload.length === 1);
  if (isUntagged && allSingle && lang !== 'rust') {
    const types = variants.map(v => renderTypeExprForTarget(v.payload[0]!, lang)).join(' | ');
    return lang === 'ts' ? `export type ${name}${tp} = ${types};` : lang === 'js' ? `/** @typedef {${types}} ${name} */` : `type ${name}${tp} = ${types}`;
  }
  const fieldsFor = (v: typeof variants[number]) =>
    v.namedFields === undefined && (v.mixins?.length ?? 0) === 0 ? undefined : mergeTargetFields(v.mixins, v.namedFields ?? [], lang, sourceDecls, true);
  if (lang === 'ts' || lang === 'js') {
    const arms = variants.map(v => {
      const nfs = fieldsFor(v);
      const tag = `tag: ${JSON.stringify(v.name.name)}`;
      if (nfs !== undefined) return `{ ${(isUntagged ? nfs : [tag, ...nfs.map(f => `${f.name}: ${f.type}`)]).map(x => (typeof x === 'string' ? x : `${x.name}: ${x.type}`)).join('; ')} }`;
      if (v.payload.length === 0) return isUntagged ? 'null' : `{ ${tag} }`;
      const vs = v.payload.map(p => renderTypeExprForTarget(p, lang));
      const payload = vs.length === 1 ? vs[0]! : `readonly [${vs.join(', ')}]`;
      return isUntagged ? payload : `{ ${tag}; value: ${payload} }`;
    });
    return lang === 'ts' ? `export type ${name}${tp} =\n${arms.map(a => `  | ${a}`).join('\n')};` : `/** @typedef {${arms.join(' | ')}} ${name} */`;
  }
  if (lang === 'python') {
    const armNames = variants.map(v => `${name}${snakeToPascal(v.name.name)}`);
    const classes = variants.map((v, i) => {
      const nfs = fieldsFor(v);
      const fs = nfs !== undefined ? nfs.map(f => `    ${f.name}: ${f.type}`) : v.payload.length === 1 ? [`    value: ${renderTypeExprForTarget(v.payload[0]!, lang)}`] : v.payload.map((p, idx) => `    v${idx}: ${renderTypeExprForTarget(p, lang)}`);
      return `@dataclass(frozen=True)\nclass ${armNames[i]}:\n${fs.length > 0 ? fs.join('\n') : '    pass'}`;
    });
    return `${classes.join('\n\n')}\n\ntype ${name}${tp} = ${armNames.join(' | ')}`;
  }
  const arms = variants.map(v => {
    const vName = snakeToPascal(v.name.name);
    const nfs = fieldsFor(v);
    if (nfs !== undefined) return `    ${vName} { ${nfs.map(f => `${f.name}: ${f.type}`).join(', ')} },`;
    return v.payload.length === 0 ? `    ${vName},` : `    ${vName}(${v.payload.map(p => renderTypeExprForTarget(p, lang)).join(', ')}),`;
  });
  return `#[derive(Debug, Clone, PartialEq, Eq)]\n${isUntagged ? '#[serde(untagged)]\n' : ''}pub enum ${name}${tp} {\n${arms.join('\n')}\n}`;
}

/** Renders a `view` projection surface in `lang`, omitting all `drop`ped and `ghost` fields. */
export function renderViewSurface(
  decl: ViewDecl,
  lang: DocTargetLangId,
  sourceDecl?: EntityDecl | RecordDecl | MixinDecl,
  sourceDecls?: ReadonlyMap<string, MixinSourceDecl>,
): string {
  const sourceFields = new Map<string, { type: TypeExpr; isGhost: boolean }>();
  if (sourceDecl !== undefined) {
    if ('mixins' in sourceDecl) {
      for (const inh of resolveMixinFields(sourceDecl.mixins, sourceDecls)) {
        sourceFields.set(inh.name, { type: inh.type, isGhost: inh.isGhost === true });
      }
    }
    for (const f of sourceDecl.fields) {
      const isGhost = 'isGhost' in f && f.isGhost === true;
      sourceFields.set(f.name.name, { type: f.type, isGhost });
    }
  }
  const dropped = new Set<string>();
  const fields: { name: string; type: string }[] = [];
  for (const cl of decl.clauses) {
    if (cl.kind === 'drop') {
      dropped.add(cl.field.name);
    } else if (cl.kind === 'keep') {
      const src = sourceFields.get(cl.field.name);
      if (src?.isGhost) continue;
      const outName = cl.wireAlias?.name ?? cl.field.name;
      const typeStr = src !== undefined ? renderTypeExprForTarget(src.type, lang) : mapScalarType('String', lang);
      fields.push({ name: fieldName(outName, lang), type: typeStr });
    } else if (cl.kind === 'redact') {
      const src = sourceFields.get(cl.field.name);
      if (src?.isGhost) continue;
      const typeExpr = cl.outType ?? src?.type;
      const typeStr = typeExpr !== undefined ? renderTypeExprForTarget(typeExpr, lang) : mapScalarType('String', lang);
      fields.push({ name: fieldName(cl.field.name, lang), type: typeStr });
    } else if (cl.kind === 'compute') {
      fields.push({ name: fieldName(cl.name.name, lang), type: renderTypeExprForTarget(cl.type, lang) });
    }
  }
  const filtered = fields.filter(f => !dropped.has(f.name));
  return mdCodeBlock(renderObjectFieldsBlock(decl.name.name, filtered, lang), fenceLangForTarget(lang));
}

function renderSignatureCode(
  name: string,
  params: readonly { readonly name: { readonly name: string }; readonly type: TypeExpr }[],
  returnType: TypeExpr | undefined,
  errorType: TypeExpr | undefined,
  lang: DocTargetLangId,
  typeParams: readonly string[] = [],
  isMethod = false,
): string {
  const fn = fnName(name, lang);
  const ps = params.map(p => ({ name: fieldName(p.name.name, lang), type: renderTypeExprForTarget(p.type, lang) }));
  const retBase = returnType !== undefined ? renderTypeExprForTarget(returnType, lang) : mapScalarType('Unit', lang);
  const errStr = errorType !== undefined ? renderTypeExprForTarget(errorType, lang) : undefined;
  const ret = errStr !== undefined
    ? (lang === 'python' ? `Result[${retBase}, ${errStr}]` : `Result<${retBase}, ${errStr}>`)
    : retBase;
  const tp = typeParams.length > 0 ? (lang === 'python' ? `[${typeParams.join(', ')}]` : `<${typeParams.join(', ')}>`) : '';

  switch (lang) {
    case 'ts':
      return isMethod
        ? `${fn}${tp}(${ps.map(p => `${p.name}: ${p.type}`).join(', ')}): ${ret};`
        : `export function ${fn}${tp}(${ps.map(p => `${p.name}: ${p.type}`).join(', ')}): ${ret};`;
    case 'js': {
      const jsdoc = [
        '/**',
        ...ps.map(p => ` * @param {${p.type}} ${p.name}`),
        ` * @returns {${ret}}`,
        ' */',
      ].join('\n');
      return `${jsdoc}\nexport function ${fn}(${ps.map(p => p.name).join(', ')}) {}`;
    }
    case 'python': {
      const selfPrefix = isMethod ? (ps.length > 0 ? 'self, ' : 'self') : '';
      return `def ${fn}${tp}(${selfPrefix}${ps.map(p => `${p.name}: ${p.type}`).join(', ')}) -> ${ret}: ...`;
    }
    case 'rust': {
      const selfPrefix = isMethod ? (ps.length > 0 ? '&self, ' : '&self') : '';
      const prefix = isMethod ? 'fn' : 'pub fn';
      return `${prefix} ${fn}${tp}(${selfPrefix}${ps.map(p => `${p.name}: ${p.type}`).join(', ')}) -> ${ret}`;
    }
  }
}

/** Renders a callable signature (`rule`, `grid`, `action`, `query`, `check`, `effect`, `extern fn`) in `lang`. */
export function renderCallableSignatureSurface(
  decl: RuleDecl | GridDecl | ActionDecl | QueryDecl | CheckDecl | EffectDecl | ExternFnDecl | WorkflowDecl,
  lang: DocTargetLangId,
): string {
  const tps = 'typeParams' in decl && decl.typeParams !== undefined ? decl.typeParams.map(t => t.name) : [];
  const ret = 'returnType' in decl ? decl.returnType : undefined;
  const err = 'errorType' in decl ? decl.errorType : undefined;
  const code = renderSignatureCode(decl.name.name, decl.params, ret, err, lang, tps);
  return mdCodeBlock(code, fenceLangForTarget(lang));
}

/** Renders a `port` boundary interface/protocol/trait in `lang`. */
export function renderPortSurface(decl: PortDecl, lang: DocTargetLangId): string {
  const name = decl.name.name;
  let code: string;
  switch (lang) {
    case 'ts': {
      const methods = decl.ops.map(op => `  ${renderSignatureCode(op.name.name, op.params, op.returnType, undefined, lang, [], true)}`);
      code = `export interface ${name} {\n${methods.join('\n')}\n}`;
      break;
    }
    case 'js': {
      const methods = decl.ops.map(op => {
        const ps = op.params.map(p => `${fieldName(p.name.name, lang)}: ${renderTypeExprForTarget(p.type, lang)}`).join(', ');
        return ` * @property {(${ps}) => ${renderTypeExprForTarget(op.returnType, lang)}} ${fnName(op.name.name, lang)}`;
      });
      code = `/** @typedef {object} ${name}\n${methods.join('\n')}\n */`;
      break;
    }
    case 'python': {
      const methods = decl.ops.map(op => `    ${renderSignatureCode(op.name.name, op.params, op.returnType, undefined, lang, [], true)}`);
      code = `class ${name}(Protocol):\n${methods.length > 0 ? methods.join('\n') : '    ...'}`;
      break;
    }
    case 'rust': {
      const methods = decl.ops.map(op => `    ${renderSignatureCode(op.name.name, op.params, op.returnType, undefined, lang, [], true)};`);
      code = `pub trait ${name} {\n${methods.join('\n')}\n}`;
      break;
    }
  }
  return mdCodeBlock(code, fenceLangForTarget(lang));
}
