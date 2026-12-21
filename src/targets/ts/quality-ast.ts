import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

export interface FileQualityReport {
  readonly file: string;
  readonly identityLambdas: readonly string[];
  readonly optionIifes: readonly string[];
  readonly maxParenDepth: number;
  readonly parenExamples: readonly string[];
  readonly boolEq: readonly string[];
  readonly directMatchIife: readonly string[];
  readonly canonEq: readonly string[];
  readonly leakedInternals: readonly string[];
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function walkAst(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, child => walkAst(child, visit));
}

function findIdentityLambdas(sf: ts.SourceFile): string[] {
  const hits: string[] = [];
  walkAst(sf, n => {
    if (!ts.isArrowFunction(n) || n.parameters.length !== 1) return;
    const p = n.parameters[0]!;
    if (p.dotDotDotToken !== undefined || !ts.isIdentifier(p.name)) return;
    const body =
      ts.isBlock(n.body) && n.body.statements.length === 1 && ts.isReturnStatement(n.body.statements[0]!)
        ? n.body.statements[0]!.expression
        : ts.isBlock(n.body)
          ? undefined
          : n.body;
    if (body !== undefined && ts.isIdentifier(body) && body.text === p.name.text) {
      hits.push(n.getText(sf));
    }
  });
  return hits;
}

function findSimpleOptionIifes(sf: ts.SourceFile): string[] {
  const hits: string[] = [];
  walkAst(sf, n => {
    if (!ts.isCallExpression(n)) return;
    const callee = unwrapParens(n.expression);
    if (!ts.isArrowFunction(callee) && !ts.isFunctionExpression(callee)) return;
    if (callee.parameters.length !== 1 || !ts.isIdentifier(callee.parameters[0]!.name)) return;
    const pName = callee.parameters[0]!.name.text;
    if (pName !== '_oi' && pName !== '_ow' && pName !== '_o') return;
    if (!ts.isBlock(callee.body) && ts.isConditionalExpression(unwrapParens(callee.body))) {
      hits.push(n.getText(sf));
    }
  });
  return hits;
}

function findCanonEqCalls(sf: ts.SourceFile): string[] {
  const hits: string[] = [];
  walkAst(sf, n => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'canonEq') {
      hits.push(n.getText(sf));
    }
  });
  return hits;
}

function findRedundantBoolEq(sf: ts.SourceFile): string[] {
  const hits: string[] = [];
  const isBoolLit = (e: ts.Expression): boolean => e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword;
  walkAst(sf, n => {
    if (!ts.isBinaryExpression(n)) return;
    const op = n.operatorToken.kind;
    if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return;
    if (isBoolLit(n.left) || isBoolLit(n.right)) hits.push(n.getText(sf));
  });
  return hits;
}

function maxParenDepth(sf: ts.SourceFile): { max: number; examples: string[] } {
  let max = 0;
  const examples: string[] = [];
  const visit = (node: ts.Node, depth: number): void => {
    const nextDepth = ts.isParenthesizedExpression(node) ? depth + 1 : 0;
    if (nextDepth > max) max = nextDepth;
    if (nextDepth > 1 && examples.length < 5) examples.push(node.getText(sf));
    ts.forEachChild(node, c => visit(c, nextDepth));
  };
  visit(sf, 0);
  return { max, examples };
}

function findDirectReturnMatchIifes(sf: ts.SourceFile): string[] {
  const hits: string[] = [];
  walkAst(sf, n => {
    if (!ts.isFunctionDeclaration(n) || n.body === undefined || n.body.statements.length !== 1) return;
    const st = n.body.statements[0]!;
    if (!ts.isReturnStatement(st) || st.expression === undefined) return;
    const expr = unwrapParens(st.expression);
    if (!ts.isCallExpression(expr)) return;
    const callee = unwrapParens(expr.expression);
    if (
      ts.isArrowFunction(callee) &&
      callee.parameters.length === 1 &&
      ts.isIdentifier(callee.parameters[0]!.name) &&
      callee.parameters[0]!.name.text.startsWith('_m')
    ) {
      hits.push(n.name?.text ?? '<anon>');
    }
  });
  return hits;
}

const INTERNAL_EXPORT_RE =
  /^(fn_|_toI_|_fromI_|_dec_|_mapTo_|_mapFrom_|_O_|(?:MEMBERS|ORDINAL|BOTTOM|TOP|LATTICE_(?:LEQ|JOIN|MEET))__O_|is_|wf_)/;

function collectExportedInternals(sf: ts.SourceFile): { readonly name: string; readonly isType: boolean }[] {
  const out: { readonly name: string; readonly isType: boolean }[] = [];
  const hasExportMod = (n: ts.Node): boolean =>
    ts.canHaveModifiers(n) && (ts.getModifiers(n)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
  for (const st of sf.statements) {
    if (!hasExportMod(st)) continue;
    if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) {
      if (INTERNAL_EXPORT_RE.test(st.name.text)) out.push({ name: st.name.text, isType: true });
    } else if (ts.isFunctionDeclaration(st)) {
      if (st.name !== undefined && INTERNAL_EXPORT_RE.test(st.name.text)) out.push({ name: st.name.text, isType: false });
    } else if (ts.isVariableStatement(st)) {
      for (const decl of st.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && INTERNAL_EXPORT_RE.test(decl.name.text)) {
          out.push({ name: decl.name.text, isType: false });
        }
      }
    }
  }
  return out;
}

function collectSameFileExportTypeRefs(sf: ts.SourceFile): Set<string> {
  const refs = new Set<string>();
  const hasExportMod = (n: ts.Node): boolean =>
    ts.canHaveModifiers(n) && (ts.getModifiers(n)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
  const addTypeRefs = (node: ts.Node | undefined, selfName?: string): void => {
    if (node === undefined) return;
    walkAst(node, n => {
      if (ts.isIdentifier(n) && n.text !== selfName) refs.add(n.text);
    });
  };
  for (const st of sf.statements) {
    if (!hasExportMod(st)) continue;
    if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) {
      addTypeRefs(st, st.name.text);
    } else if (ts.isFunctionDeclaration(st)) {
      for (const p of st.parameters) addTypeRefs(p.type);
      addTypeRefs(st.type);
    }
  }
  return refs;
}

function collectImportedByTargetFile(genDir: string, relFiles: readonly string[]): Map<string, Set<string>> {
  const imported = new Map<string, Set<string>>();
  const genRoot = resolve(genDir);
  for (const rel of relFiles) {
    const abs = join(genDir, rel);
    const sf = ts.createSourceFile(abs, readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true);
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const spec = st.moduleSpecifier.text;
      if (!spec.startsWith('.')) continue;
      const targetRel = relative(genRoot, resolve(dirname(abs), spec)).replace(/\\/g, '/');
      const set = imported.get(targetRel) ?? new Set<string>();
      const nb = st.importClause?.namedBindings;
      if (nb !== undefined && ts.isNamedImports(nb)) {
        for (const el of nb.elements) set.add((el.propertyName ?? el.name).text);
      }
      imported.set(targetRel, set);
    }
  }
  return imported;
}

/** Inspects emitted TypeScript files for AST smells and leaked internal exports. */
export function inspectGeneratedTsQuality(genDir: string, relFiles: readonly string[]): FileQualityReport[] {
  const importedByFile = collectImportedByTargetFile(genDir, relFiles);
  return relFiles.map(rel => {
    const sf = ts.createSourceFile(rel, readFileSync(join(genDir, rel), 'utf8'), ts.ScriptTarget.Latest, true);
    const parens = maxParenDepth(sf);
    const importedHere = importedByFile.get(rel) ?? new Set<string>();
    const sameFileTypeRefs = collectSameFileExportTypeRefs(sf);
    const leaked = collectExportedInternals(sf)
      .filter(sym => !(importedHere.has(sym.name) || (sym.isType && sameFileTypeRefs.has(sym.name))))
      .map(sym => sym.name);
    return {
      file: rel,
      identityLambdas: findIdentityLambdas(sf),
      optionIifes: findSimpleOptionIifes(sf),
      maxParenDepth: parens.max,
      parenExamples: parens.examples,
      boolEq: findRedundantBoolEq(sf),
      directMatchIife: findDirectReturnMatchIifes(sf),
      canonEq: findCanonEqCalls(sf),
      leakedInternals: leaked,
    };
  });
}
