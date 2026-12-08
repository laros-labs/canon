import ts from 'typescript';
import { resolveWireFieldName, resolveWireMemberName, type CodecOptions } from '../../core/config-codec.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { getDottedChain, unwrapTsExpr } from './ts-program.ts';
import { checkZodV06FieldCompatibility } from './zod-deep-v06.ts';

export const ZOD_PASSTHROUGH = new Set([
  'partial', 'deepPartial', 'required', 'readonly', 'describe',
  'strict', 'passthrough', 'strip', 'brand', 'refine', 'superRefine',
]);

function lookupIdentInit(
  ident: ts.Identifier, localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker,
): ts.Expression | undefined {
  const local = localInits.get(ident.text);
  if (local !== undefined) return local;
  const rawSym = checker.getSymbolAtLocation(ident);
  const sym = rawSym && (rawSym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(rawSym) : rawSym;
  return sym?.declarations?.find((d): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && d.initializer !== undefined)?.initializer;
}

function resolveIdentExpr(
  expr: ts.Expression, localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker, visited: Set<ts.Node>,
): { cur: ts.Expression; nextVisited: Set<ts.Node> } | null {
  let cur = unwrapTsExpr(expr);
  const nextVisited = new Set(visited);
  while (ts.isIdentifier(cur)) {
    if (nextVisited.has(cur)) return null;
    nextVisited.add(cur);
    const init = lookupIdentInit(cur, localInits, checker);
    if (init === undefined) return null;
    cur = unwrapTsExpr(init);
  }
  return { cur, nextVisited };
}

function resolveExprOrIdent(
  expr: ts.Expression, localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker, visited: Set<ts.Node>, onRefine?: () => void,
): { call: ts.CallExpression; callee: ts.PropertyAccessExpression; nextVisited: Set<ts.Node> } | null {
  const res = resolveIdentExpr(expr, localInits, checker, visited);
  if (res === null || !ts.isCallExpression(res.cur) || !ts.isPropertyAccessExpression(res.cur.expression)) return null;
  const callee = res.cur.expression;
  if (onRefine !== undefined && (callee.name.text === 'refine' || callee.name.text === 'superRefine')) onRefine();
  return { call: res.cur, callee, nextVisited: res.nextVisited };
}

/** Scans a Zod expression subtree for `.refine(...)` / `.superRefine(...)` chains. */
export function scanZodRefinements(
  expr: ts.Expression, localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker, onRefine: () => void,
  visited = new Set<ts.Node>(),
): void {
  const visit = (node: ts.Node): void => {
    if (visited.has(node)) return;
    visited.add(node);
    if (ts.isIdentifier(node)) {
      const init = lookupIdentInit(node, localInits, checker);
      if (init !== undefined) visit(init);
      return;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const m = node.expression.name.text;
      if (m === 'refine' || m === 'superRefine') onRefine();
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
}

function unwrapArrayArg(
  rawArg: ts.Expression | undefined, localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker, visited: Set<ts.Node>,
): ts.ArrayLiteralExpression | null {
  if (rawArg === undefined) return null;
  const res = resolveIdentExpr(rawArg, localInits, checker, visited);
  return res !== null && ts.isArrayLiteralExpression(res.cur) ? res.cur : null;
}

function extractLiteralStringOrBool(
  expr: ts.Expression, localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker, visited: Set<ts.Node>, onRefine?: () => void,
): string | boolean | null {
  const res = resolveExprOrIdent(expr, localInits, checker, visited, onRefine);
  if (res === null) return null;
  const { call, callee, nextVisited } = res;
  if (getDottedChain(callee) === 'z.literal') {
    const arg = call.arguments[0] !== undefined ? unwrapTsExpr(call.arguments[0]) : undefined;
    if (arg === undefined) return null;
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
    if (arg.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (arg.kind === ts.SyntaxKind.FalseKeyword) return false;
    return null;
  }
  return ZOD_PASSTHROUGH.has(callee.name.text)
    ? extractLiteralStringOrBool(callee.expression, localInits, checker, nextVisited, onRefine)
    : null;
}

/** Extracts string members from `z.enum([...])` or `z.union([z.literal(...), ...])`. */
export function evalZodEnumMembers(
  expr: ts.Expression, localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker, visited: Set<ts.Node>, onRefine?: () => void,
): string[] | null {
  const resolved = resolveExprOrIdent(expr, localInits, checker, visited, onRefine);
  if (resolved === null) return null;
  const { call, callee, nextVisited } = resolved;
  const dotted = getDottedChain(callee);
  if (dotted === 'z.enum') {
    const arr = unwrapArrayArg(call.arguments[0], localInits, checker, nextVisited);
    if (arr === null) return null;
    return arr.elements.map((e) => (ts.isExpression(e) ? unwrapTsExpr(e) : e)).filter((e): e is ts.StringLiteral => ts.isStringLiteral(e)).map((s) => s.text);
  }
  if (dotted === 'z.union') {
    const arr = unwrapArrayArg(call.arguments[0], localInits, checker, nextVisited);
    if (arr === null || arr.elements.length === 0) return null;
    const members: string[] = [];
    for (const el of arr.elements) {
      if (!ts.isExpression(el)) return null;
      const lit = extractLiteralStringOrBool(el, localInits, checker, nextVisited, onRefine);
      if (typeof lit !== 'string') return null;
      members.push(lit);
    }
    return members;
  }
  return ZOD_PASSTHROUGH.has(callee.name.text)
    ? evalZodEnumMembers(callee.expression, localInits, checker, nextVisited, onRefine)
    : null;
}

function extractObjFieldMap(obj: ts.ObjectLiteralExpression): Map<string, ts.Expression> {
  const fields = new Map<string, ts.Expression>();
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
      fields.set(prop.name.text, prop.initializer);
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      fields.set(prop.name.text, prop.name);
    }
  }
  return fields;
}

function extractObjBoolKeys(obj: ts.ObjectLiteralExpression): Set<string> | null {
  const keys = new Set<string>();
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop) || (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name))) return null;
    const val = unwrapTsExpr(prop.initializer);
    if (val.kind === ts.SyntaxKind.TrueKeyword) keys.add(prop.name.text);
    else if (val.kind !== ts.SyntaxKind.FalseKeyword) return null;
  }
  return keys;
}

/** Extracts field Zod expression map from `z.object` / `z.strictObject` / `z.looseObject` chains. */
export function evalZodObjectShape(
  expr: ts.Expression, localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker, visited: Set<ts.Node>, onRefine?: () => void,
): Map<string, ts.Expression> | null {
  const resolved = resolveExprOrIdent(expr, localInits, checker, visited, onRefine);
  if (resolved === null) return null;
  const { call, callee, nextVisited } = resolved;
  const rawArg = call.arguments[0], dotted = getDottedChain(callee);
  if (dotted === 'z.object' || dotted === 'z.strictObject' || dotted === 'z.looseObject') {
    const arg = rawArg !== undefined ? unwrapTsExpr(rawArg) : undefined;
    return arg !== undefined && ts.isObjectLiteralExpression(arg) ? extractObjFieldMap(arg) : null;
  }
  const method = callee.name.text;
  const baseFields = evalZodObjectShape(callee.expression, localInits, checker, nextVisited, onRefine);
  if (baseFields === null) return null;

  if (method === 'extend' && rawArg !== undefined) {
    const arg = unwrapTsExpr(rawArg);
    if (!ts.isObjectLiteralExpression(arg)) return null;
    const merged = new Map(baseFields);
    for (const [k, v] of extractObjFieldMap(arg)) merged.set(k, v);
    return merged;
  }
  if (method === 'merge' && rawArg !== undefined) {
    const other = evalZodObjectShape(rawArg, localInits, checker, nextVisited, onRefine);
    if (other === null) return null;
    const merged = new Map(baseFields);
    for (const [k, v] of other) merged.set(k, v);
    return merged;
  }
  if ((method === 'pick' || method === 'omit') && rawArg !== undefined) {
    const arg = unwrapTsExpr(rawArg);
    const keys = ts.isObjectLiteralExpression(arg) ? extractObjBoolKeys(arg) : null;
    if (keys === null) return null;
    const filtered = new Map<string, ts.Expression>();
    for (const [k, v] of baseFields) if (method === 'pick' ? keys.has(k) : !keys.has(k)) filtered.set(k, v);
    return filtered;
  }
  return ZOD_PASSTHROUGH.has(method) ? baseFields : null;
}

interface ZodChainInfo {
  readonly baseDotted?: string;
  readonly baseCall?: ts.CallExpression;
  readonly baseExpr: ts.Expression;
  readonly isOptional: boolean;
  readonly isNullable: boolean;
  readonly hasTransform: boolean;
}

function inspectZodChain(
  expr: ts.Expression, localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker, visited: Set<ts.Node>, onRefine?: () => void,
): ZodChainInfo {
  let cur = unwrapTsExpr(expr), isOptional = false, isNullable = false;
  const seen = new Set(visited);
  while (true) {
    const r = resolveIdentExpr(cur, localInits, checker, seen);
    if (r === null) return { baseExpr: cur, isOptional, isNullable, hasTransform: false };
    cur = r.cur;
    if (!ts.isCallExpression(cur) || !ts.isPropertyAccessExpression(cur.expression)) {
      return { baseExpr: cur, isOptional, isNullable, hasTransform: false };
    }
    const callee = cur.expression, dotted = getDottedChain(callee);
    if ((dotted === 'z.optional' || dotted === 'z.nullable' || dotted === 'z.nullish') && cur.arguments[0] !== undefined) {
      if (dotted === 'z.optional' || dotted === 'z.nullish') isOptional = true;
      if (dotted === 'z.nullable' || dotted === 'z.nullish') isNullable = true;
      cur = unwrapTsExpr(cur.arguments[0]);
      continue;
    }
    if (dotted !== null && dotted.startsWith('z.')) {
      return { baseDotted: dotted, baseCall: cur, baseExpr: cur, isOptional, isNullable, hasTransform: false };
    }
    const m = callee.name.text;
    if (m === 'refine' || m === 'superRefine') onRefine?.();
    if (m === 'optional' || m === 'default' || m === 'prefault') isOptional = true;
    else if (m === 'nullable') isNullable = true;
    else if (m === 'nullish') { isOptional = true; isNullable = true; }
    else if (m === 'transform' || m === 'pipe' || m === 'preprocess') return { baseExpr: cur, isOptional, isNullable, hasTransform: true };
    else if (!ZOD_PASSTHROUGH.has(m)) return { baseExpr: cur, isOptional, isNullable, hasTransform: false };
    cur = unwrapTsExpr(callee.expression);
  }
}

const PRIMITIVE_COMPAT: Record<string, ReadonlySet<string>> = {
  int: new Set(['z.bigint', 'z.number', 'z.literal']),
  string: new Set(['z.string', 'z.literal']),
  bool: new Set(['z.boolean', 'z.literal']),
  unit: new Set(['z.undefined', 'z.void', 'z.null']),
};
const KNOWN_ZOD_BASES = new Set([
  'z.string', 'z.number', 'z.bigint', 'z.boolean', 'z.date', 'z.undefined', 'z.void', 'z.null',
  'z.array', 'z.tuple', 'z.set', 'z.map', 'z.record', 'z.object', 'z.strictObject', 'z.looseObject',
  'z.enum', 'z.union', 'z.discriminatedUnion', 'z.literal',
]);

/** Checks a Zod union (`z.discriminatedUnion` / `z.union`) against a Canon tagged `union` type. */
export function checkZodUnionShape(
  semType: Extract<SemType, { kind: 'union' }>, expr: ts.Expression, codecOpts: CodecOptions,
  localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker, visited: Set<ts.Node>, onRefine?: () => void,
): string | null {
  const info = inspectZodChain(expr, localInits, checker, visited, onRefine);
  if (info.hasTransform || info.baseCall === undefined) return null;
  const dotted = info.baseDotted;
  if (dotted !== 'z.discriminatedUnion' && dotted !== 'z.union') return null;

  let discKey: string | undefined;
  let rawArms: ts.Expression | undefined = info.baseCall.arguments[0];
  if (dotted === 'z.discriminatedUnion') {
    const dk = rawArms !== undefined ? unwrapTsExpr(rawArms) : undefined;
    if (dk !== undefined && ts.isStringLiteral(dk)) discKey = dk.text;
    rawArms = info.baseCall.arguments[1];
  }
  const arms = unwrapArrayArg(rawArms, localInits, checker, visited);
  if (arms === null) return null;

  const expectedByTagKey = new Map<string, { vName: string; tagField: string; fields?: readonly string[] }>();
  for (const [vName] of semType.variants) {
    const vc = codecOpts.variants?.[vName];
    const tagField = vc?.tag_field ?? discKey ?? 'kind';
    const tagVal = vc !== undefined ? vc.tag : vName;
    if (discKey !== undefined && vc?.tag_field !== undefined && vc.tag_field !== discKey) {
      return `discriminatedUnion key "${discKey}" mismatches CodecOptions tag_field "${vc.tag_field}" on variant "${vName}"`;
    }
    expectedByTagKey.set(`${tagField}:${String(tagVal)}`, { vName, tagField, ...(vc?.fields !== undefined ? { fields: vc.fields } : {}) });
  }

  const matched = new Set<string>(), extraTags: string[] = [];
  for (const arm of arms.elements) {
    if (!ts.isExpression(arm)) return null;
    const armFields = evalZodObjectShape(arm, localInits, checker, visited, onRefine);
    if (armFields === null) return null;
    let foundTag: { field: string; val: string | boolean } | undefined;
    for (const exp of expectedByTagKey.values()) {
      const fExpr = armFields.get(exp.tagField);
      if (fExpr !== undefined) {
        const lit = extractLiteralStringOrBool(fExpr, localInits, checker, visited, onRefine);
        if (lit !== null) { foundTag = { field: exp.tagField, val: lit }; break; }
      }
    }
    if (foundTag === undefined) {
      const fExpr = armFields.get(discKey ?? 'kind');
      const lit = fExpr !== undefined ? extractLiteralStringOrBool(fExpr, localInits, checker, visited, onRefine) : null;
      if (lit === null) return null;
      extraTags.push(String(lit));
      continue;
    }
    const hit = expectedByTagKey.get(`${foundTag.field}:${String(foundTag.val)}`);
    if (hit === undefined) { extraTags.push(String(foundTag.val)); continue; }
    matched.add(hit.vName);
    if (hit.fields !== undefined) {
      for (const reqField of hit.fields) {
        if (!armFields.has(reqField) && !armFields.has(resolveWireFieldName(reqField, codecOpts))) {
          return `variant "${hit.vName}" missing expected payload field "${reqField}"`;
        }
      }
    }
  }

  const missing = [...semType.variants.keys()].filter((v) => !matched.has(v));
  if (missing.length > 0 || extraTags.length > 0) {
    return (missing.length > 0 ? `missing variants: ${missing.join(', ')}` : '') +
      (extraTags.length > 0 ? `${missing.length > 0 ? '; ' : ''}extra variants: ${extraTags.join(', ')}` : '');
  }
  return null;
}

/** Recursively checks compatibility of a Canon `SemType` against a Zod schema expression. */
export function checkZodFieldCompatibility(
  semType: SemType, expr: ts.Expression, codecOpts: CodecOptions,
  localInits: ReadonlyMap<string, ts.Expression>, checker: ts.TypeChecker, visited: Set<ts.Node>, onRefine?: () => void,
): string | null {
  const info = inspectZodChain(expr, localInits, checker, visited, onRefine);
  if (info.hasTransform) return null;
  const u = unwrapType(semType);

  if (u.kind === 'option') {
    const unionAllowsNil = info.baseDotted === 'z.union' && info.baseCall !== undefined && (unwrapArrayArg(info.baseCall.arguments[0], localInits, checker, visited)?.elements.some((e) => ts.isExpression(e) && ['z.null', 'z.undefined'].includes(inspectZodChain(e, localInits, checker, visited, onRefine).baseDotted ?? '')) ?? false);
    if (!info.isOptional && !info.isNullable && !unionAllowsNil && info.baseDotted !== undefined && KNOWN_ZOD_BASES.has(info.baseDotted)) {
      return 'expected .optional() or .nullable() for Option type';
    }
    if (info.baseCall === undefined || info.baseDotted === 'z.union') return null;
    return checkZodFieldCompatibility(u.elem, info.baseCall, codecOpts, localInits, checker, visited, onRefine);
  }

  if (u.kind === 'record') {
    const objFields = evalZodObjectShape(info.baseExpr, localInits, checker, visited, onRefine);
    if (objFields !== null) {
      const canonWire = new Map<string, SemType>();
      for (const [k, ft] of u.fields) canonWire.set(resolveWireFieldName(k, codecOpts), ft);
      const missing = [...canonWire.keys()].filter((k) => !objFields.has(k));
      const extra = [...objFields.keys()].filter((k) => !canonWire.has(k));
      if (missing.length > 0 || extra.length > 0) {
        return `nested record fields mismatch${missing.length ? ` (missing: ${missing.join(', ')})` : ''}${extra.length ? ` (extra: ${extra.join(', ')})` : ''}`;
      }
      for (const [wk, ft] of canonWire) {
        const subErr = checkZodFieldCompatibility(ft, objFields.get(wk)!, codecOpts, localInits, checker, visited, onRefine);
        if (subErr !== null) return `field "${wk}": ${subErr}`;
      }
      return null;
    }
  }

  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    const members = evalZodEnumMembers(info.baseExpr, localInits, checker, visited, onRefine);
    if (members !== null) {
      const wireMembers = u.members.map((m) => resolveWireMemberName(m, codecOpts));
      const missing = wireMembers.filter((m) => !members.includes(m));
      const extra = members.filter((m) => !wireMembers.includes(m));
      if (missing.length > 0 || extra.length > 0) {
        return `enum members mismatch${missing.length ? ` (missing: ${missing.join(', ')})` : ''}${extra.length ? ` (extra: ${extra.join(', ')})` : ''}`;
      }
      return null;
    }
  }

  if (u.kind === 'union') {
    const uErr = checkZodUnionShape(u, info.baseExpr, codecOpts, localInits, checker, visited, onRefine);
    if (uErr !== null) return uErr;
  }

  if (info.baseDotted === undefined || !KNOWN_ZOD_BASES.has(info.baseDotted)) return null;
  if (u.kind === 'int' || u.kind === 'string' || u.kind === 'bool' || u.kind === 'unit') {
    return PRIMITIVE_COMPAT[u.kind]!.has(info.baseDotted) ? null : `Canon ${u.kind} is incompatible with ${info.baseDotted}()`;
  }
  const v06Err = checkZodV06FieldCompatibility(
    u, info.baseDotted, info.baseCall, codecOpts, localInits, checker, visited, unwrapArrayArg, checkZodFieldCompatibility, onRefine,
  );
  if (v06Err !== undefined) return v06Err;
  if (u.kind === 'list' || u.kind === 'set') {
    if (info.baseDotted !== 'z.array' && info.baseDotted !== 'z.set') return `Canon ${u.kind} is incompatible with ${info.baseDotted}()`;
    const elemArg = info.baseCall?.arguments[0];
    return elemArg !== undefined ? checkZodFieldCompatibility(u.elem, elemArg, codecOpts, localInits, checker, visited, onRefine) : null;
  }
  if (u.kind === 'map') {
    return (info.baseDotted === 'z.record' || info.baseDotted === 'z.map' || info.baseDotted === 'z.array') ? null : `Canon map is incompatible with ${info.baseDotted}()`;
  }
  if (u.kind === 'record' && info.baseDotted !== 'z.object' && info.baseDotted !== 'z.strictObject' && info.baseDotted !== 'z.looseObject') {
    return `Canon record is incompatible with ${info.baseDotted}()`;
  }
  if ((u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') &&
      info.baseDotted !== 'z.enum' && info.baseDotted !== 'z.string' && info.baseDotted !== 'z.union') {
    return `Canon ${u.kind} is incompatible with ${info.baseDotted}()`;
  }
  return null;
}
