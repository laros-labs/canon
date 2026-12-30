import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve as resolveFsPath } from 'node:path';
import ts from 'typescript';
import {
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../../core/config-codec.ts';
import { makeDiagnostic, type Diagnostic, type DiagnosticCode, type Severity, type Span } from '../../core/diagnostics.ts';
import { isExternalArea } from '../../core/env.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { SourceFileInput, TargetAnalysisContext } from '../../core/target.ts';
import { clauseMatchesTsFamilyTarget, type TsFamilyTargetFlavor } from './target-match.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { resolveImportCandidates, type TsTargetWorkspace } from './ts-program.ts';
import { checkZodFieldCompatibility, checkZodUnionShape, evalZodEnumMembers, evalZodObjectShape, scanZodRefinements } from './zod-deep.ts';

function formatSchemaKeyDiff(expected: readonly string[], actual: readonly string[]): string | null {
  const missing = expected.filter(k => !actual.includes(k));
  const extra = actual.filter(k => !expected.includes(k));
  if (missing.length === 0 && extra.length === 0) return null;
  return (missing.length > 0 ? ` (missing: ${missing.join(', ')})` : '') + (extra.length > 0 ? ` (extra: ${extra.join(', ')})` : '');
}

export interface ResolvedBoundExport {
  readonly found: boolean;
  readonly sf: ts.SourceFile;
  readonly normPath: string;
  readonly symbol?: ts.Symbol;
  readonly initializer?: ts.Expression;
  readonly localInits: ReadonlyMap<string, ts.Expression>;
}

interface AstExportInspectResult {
  readonly found: boolean;
  readonly initializer?: ts.Expression;
  readonly localInits: ReadonlyMap<string, ts.Expression>;
}

/** Loads a bound TypeScript/JavaScript module file from memory (`ctx.files`) or workspace disk. */
export function loadBoundModuleFile(
  moduleSpec: string,
  containingFile: string,
  ws: TsTargetWorkspace,
  fromSpec = false,
): SourceFileInput | null {
  const { absRoot, fileMap } = ws;
  let baseSpec = toPosixPath(moduleSpec);
  if (isAbsolute(moduleSpec) || /^[A-Za-z]:/.test(moduleSpec)) {
    const rel = ws.relInsideRoot(moduleSpec);
    if (rel === null) return null;
    baseSpec = rel;
  } else if (moduleSpec.startsWith('./') || moduleSpec.startsWith('../')) {
    const importerRel =
      isAbsolute(containingFile) || /^[A-Za-z]:/.test(containingFile)
        ? ws.relInsideRoot(containingFile)
        : ws.relInsideRoot(resolveFsPath(absRoot, containingFile));
    if (importerRel === null) return null;
    const resolved = ws.resolveModule(importerRel, moduleSpec, true);
    if (resolved === null) return null;
    baseSpec = resolved;
  } else {
    baseSpec = ws.resolveModule(containingFile, moduleSpec, true, fromSpec) ?? baseSpec;
  }
  const candidates = resolveImportCandidates(baseSpec);
  for (const cand of candidates) {
    const found = fileMap.get(cand);
    if (found !== undefined) return found;
  }
  for (const cand of candidates) {
    const abs = resolveFsPath(absRoot, cand);
    if (ws.relInsideRoot(abs) === null || !existsSync(abs)) continue;
    try {
      return { path: cand, content: readFileSync(abs, 'utf8') };
    } catch {
      return null;
    }
  }
  return null;
}

function collectLocalInits(sf: ts.SourceFile): Map<string, ts.Expression> {
  const localInits = new Map<string, ts.Expression>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer !== undefined) {
        localInits.set(decl.name.text, decl.initializer);
      }
    }
  }
  return localInits;
}

function resolveExportViaChecker(
  sf: ts.SourceFile,
  exportName: string,
  checker: ts.TypeChecker,
): { symbol: ts.Symbol; initializer?: ts.Expression; localInits: ReadonlyMap<string, ts.Expression> } | null {
  const modSym = checker.getSymbolAtLocation(sf);
  if (modSym === undefined) return null;
  const expSym = checker.getExportsOfModule(modSym).find(s => s.name === exportName);
  if (expSym === undefined) return null;
  const sym = (expSym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(expSym) : expSym;
  if (!sym.declarations?.length) return null;

  let initializer: ts.Expression | undefined;
  let ownerSf = sf;
  for (const decl of sym.declarations) {
    ownerSf = decl.getSourceFile();
    if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined) {
      initializer = decl.initializer;
      break;
    }
  }
  return { symbol: sym, ...(initializer !== undefined ? { initializer } : {}), localInits: collectLocalInits(ownerSf) };
}

function inspectBoundExportAst(
  sf: ts.SourceFile,
  filePath: string,
  exportName: string,
  ws: TsTargetWorkspace,
  visited: Set<string>,
): AstExportInspectResult {
  const normFile = toPosixPath(filePath);
  if (visited.has(normFile)) return { found: false, localInits: new Map() };
  visited.add(normFile);

  let found = false;
  let initializer: ts.Expression | undefined;
  let localName = exportName;
  const localInits = collectLocalInits(sf);
  const namedReexports: { mod: string; orig: string }[] = [];
  const starReexports: string[] = [];

  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExp = mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (isExp && ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === exportName) {
          found = true;
          initializer = decl.initializer;
        }
      }
    } else if (
      isExp &&
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name?.text === exportName
    ) {
      found = true;
    } else if (ts.isExportDeclaration(stmt)) {
      const m = stmt.moduleSpecifier;
      const modSpec = m !== undefined && (ts.isStringLiteral(m) || ts.isNoSubstitutionTemplateLiteral(m)) ? m.text : undefined;
      if (stmt.exportClause === undefined && modSpec !== undefined) {
        starReexports.push(modSpec);
      } else if (stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.name.text !== exportName) continue;
          const orig = spec.propertyName?.text ?? spec.name.text;
          if (modSpec !== undefined) namedReexports.push({ mod: modSpec, orig });
          else {
            found = true;
            localName = orig;
          }
        }
      }
    }
  }

  if (found) {
    initializer ??= localInits.get(localName);
    return { found: true, ...(initializer !== undefined ? { initializer } : {}), localInits };
  }

  const follow = (modSpec: string, target: string): AstExportInspectResult | null => {
    const sub = loadBoundModuleFile(modSpec, normFile, ws);
    if (sub === null) return null;
    const subPath = toPosixPath(sub.path);
    const subSf = ws.parsedCache.get(subPath) ?? ts.createSourceFile(subPath, sub.content, ts.ScriptTarget.Latest, true);
    ws.parsedCache.set(subPath, subSf);
    const res = inspectBoundExportAst(subSf, subPath, target, ws, visited);
    return res.found ? res : null;
  };

  for (const re of namedReexports) {
    const res = follow(re.mod, re.orig);
    if (res !== null) return res;
  }
  for (const modSpec of starReexports) {
    const res = follow(modSpec, exportName);
    if (res !== null) return res;
  }
  return { found: false, localInits };
}

/** Resolves a named export inside `boundFile` via `TypeChecker` with AST re-export fallback. */
export function resolveBoundExport(boundFile: SourceFileInput, exportName: string, ws: TsTargetWorkspace): ResolvedBoundExport {
  const normPath = toPosixPath(boundFile.path);
  const sf = ws.parsedCache.get(normPath) ?? ts.createSourceFile(normPath, boundFile.content, ts.ScriptTarget.Latest, true);
  ws.parsedCache.set(normPath, sf);

  const viaChecker = resolveExportViaChecker(sf, exportName, ws.checker);
  if (viaChecker !== null) {
    return {
      found: true,
      sf,
      normPath,
      symbol: viaChecker.symbol,
      ...(viaChecker.initializer !== undefined ? { initializer: viaChecker.initializer } : {}),
      localInits: viaChecker.localInits,
    };
  }
  const viaAst = inspectBoundExportAst(sf, normPath, exportName, ws, new Set());
  return {
    found: viaAst.found,
    sf,
    normPath,
    ...(viaAst.initializer !== undefined ? { initializer: viaAst.initializer } : {}),
    localInits: viaAst.localInits,
  };
}

/** Emits a TS target boundary/schema diagnostic. */
export function emitTargetDiag(
  diags: Diagnostic[],
  code: DiagnosticCode,
  file: string,
  span: Span,
  message: string,
  area: string,
  severity: Severity = 'error',
): void {
  diags.push(makeDiagnostic(code, file, span, message, { severity, area }));
}

function collectMatchingSchemaEntries(
  program: TargetAnalysisContext['program'],
  targetFlavor: TsFamilyTargetFlavor,
) {
  const entries: {
    readonly area: TargetAnalysisContext['program']['areaOrder'][number];
    readonly areaCodecLayer: CodecOptions;
    readonly clause: Extract<TargetAnalysisContext['program']['areaOrder'][number]['header']['clauses'][number], { kind: 'binds_schema' }>;
  }[] = [];
  for (const area of program.areaOrder) {
    if (isExternalArea(area)) continue;
    const areaCodecClause = area.header.clauses.find(c => (c as { kind: string }).kind === 'codec');
    const areaCodecLayer = parseAstCodecOpts(extractRawCodecOpts(areaCodecClause));
    for (const clause of area.header.clauses) {
      if (clause.kind === 'binds_schema' && clauseMatchesTsFamilyTarget(clause.forTarget?.name, targetFlavor)) {
        entries.push({ area, areaCodecLayer, clause });
      }
    }
  }
  return entries;
}

/** Verifies Canon `binds schema` endpoints and deep Zod enum/lattice/subset/record/union shapes (`E501`, `E502`, `W503`). */
export function checkBindsSchemas(
  ctx: TargetAnalysisContext,
  ws: TsTargetWorkspace,
  diags: Diagnostic[],
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): void {
  const manifestLayer: CodecOptions = {
    field_case: ctx.config.codec.field_case,
    option: ctx.config.codec.option,
    int: ctx.config.codec.int,
  };

  for (const { area, areaCodecLayer, clause } of collectMatchingSchemaEntries(ctx.program, targetFlavor)) {
      const modSpec = clause.endpoint.module.value;
      const exportName = clause.endpoint.exportName.name;
      const boundFile = loadBoundModuleFile(modSpec, area.file, ws, true);
      if (boundFile === null) {
        emitTargetDiag(
          diags,
          'E501',
          area.file,
          clause.endpoint.module.span,
          `Bound schema module "${modSpec}" not found for "${clause.target.name.name}".`,
          area.areaName,
        );
        continue;
      }

      const resolved = resolveBoundExport(boundFile, exportName, ws);
      if (!resolved.found) {
        emitTargetDiag(
          diags,
          'E501',
          area.file,
          clause.endpoint.exportName.span,
          `Bound export "${exportName}" not found in "${modSpec}".`,
          area.areaName,
        );
        continue;
      }

      const targetEntry = area.types.get(clause.target.name.name);
      if (targetEntry === undefined || resolved.initializer === undefined) continue;
      const codecOpts = mergeCodecOptions(manifestLayer, areaCodecLayer, parseAstCodecOpts(extractRawCodecOpts(clause)));

      let emittedW503 = false;
      const onRefine = (): void => {
        if (emittedW503) return;
        emittedW503 = true;
        emitTargetDiag(
          diags,
          'W503',
          area.file,
          clause.span,
          `Zod schema for "${area.areaName}::${clause.target.name.name}" uses .refine()/.superRefine() predicates not statically verified by Canon.`,
          area.areaName,
          'warning',
        );
      };
      scanZodRefinements(resolved.initializer, resolved.localInits, ws.checker, onRefine);

      const u = unwrapType(targetEntry.semType);
      const qTarget = `${area.areaName}::${clause.target.name.name}`;
      if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
        const members = evalZodEnumMembers(resolved.initializer, resolved.localInits, ws.checker, new Set(), onRefine);
        if (members === null) {
          const litErr = checkZodFieldCompatibility(
            u,
            resolved.initializer,
            codecOpts,
            resolved.localInits,
            ws.checker,
            new Set(),
            onRefine,
          );
          if (litErr !== null)
            emitTargetDiag(
              diags,
              'E502',
              area.file,
              clause.span,
              `Zod schema for "${qTarget}" mismatches Canon ${u.kind}: ${litErr}.`,
              area.areaName,
            );
          continue;
        }
        const wireMembers = u.members.map(k => resolveWireMemberName(k, codecOpts));
        const diff = formatSchemaKeyDiff(wireMembers, members);
        if (diff !== null) {
          emitTargetDiag(
            diags,
            'E502',
            area.file,
            clause.span,
            `Zod schema for "${qTarget}" mismatches Canon ${u.kind} members${diff}.`,
            area.areaName,
          );
        }
      } else if (u.kind === 'record') {
        const fields = evalZodObjectShape(resolved.initializer, resolved.localInits, ws.checker, new Set(), onRefine);
        if (fields === null) continue;
        const canonWire = new Map<string, SemType>();
        for (const [fn, ft] of u.fields) canonWire.set(resolveWireFieldName(fn, codecOpts), ft);
        const diff = formatSchemaKeyDiff([...canonWire.keys()], [...fields.keys()]);
        if (diff !== null) {
          emitTargetDiag(
            diags,
            'E502',
            area.file,
            clause.span,
            `Zod object schema for "${qTarget}" mismatches Canon record fields${diff}.`,
            area.areaName,
          );
          continue;
        }
        for (const [wk, ft] of canonWire) {
          const fieldErr = checkZodFieldCompatibility(ft, fields.get(wk)!, codecOpts, resolved.localInits, ws.checker, new Set(), onRefine);
          if (fieldErr !== null) {
            emitTargetDiag(
              diags,
              'E502',
              area.file,
              clause.span,
              `Zod schema for "${qTarget}" field "${wk}" is incompatible: ${fieldErr}.`,
              area.areaName,
            );
            break;
          }
        }
      } else if (u.kind === 'union') {
        const unionErr = checkZodUnionShape(u, resolved.initializer, codecOpts, resolved.localInits, ws.checker, new Set(), onRefine);
        if (unionErr !== null) {
          emitTargetDiag(
            diags,
            'E502',
            area.file,
            clause.span,
            `Zod union schema for "${qTarget}" mismatches Canon union: ${unionErr}.`,
            area.areaName,
          );
        }
      }
  }
}
