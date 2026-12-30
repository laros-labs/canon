import type { LawVacuityCoverage } from './law-coverage.ts';

export interface Position {
  readonly line: number;
  readonly col: number;
  readonly offset: number;
}

export interface Span {
  readonly start: Position;
  readonly end: Position;
}

export type Severity = 'error' | 'warning';

export type DiagnosticCode =
  | 'E101'
  | 'E102'
  | 'E103'
  | 'E104'
  | 'E105'
  | 'E106'
  | 'E107'
  | 'E108'
  | 'E109'
  | 'E201'
  | 'E202'
  | 'E203'
  | 'E204'
  | 'E205'
  | 'E206'
  | 'E207'
  | 'E208'
  | 'E209'
  | 'E210'
  | 'E211'
  | 'E212'
  | 'E213'
  | 'E214'
  | 'E215'
  | 'E216'
  | 'E217'
  | 'E218'
  | 'E219'
  | 'E220'
  | 'E221'
  | 'E222'
  | 'E223'
  | 'E224'
  | 'E225'
  | 'E226'
  | 'E227'
  | 'E228'
  | 'E229'
  | 'W230'
  | 'E231'
  | 'E301'
  | 'E302'
  | 'E303'
  | 'E304'
  | 'E305'
  | 'E306'
  | 'W307'
  | 'W308'
  | 'W309'
  | 'E310'
  | 'E311'
  | 'E312'
  | 'E313'
  | 'E314'
  | 'E315'
  | 'E320'
  | 'E322'
  | 'E323'
  | 'E324'
  | 'E325'
  | 'E326'
  | 'E327'
  | 'E328'
  | 'E329'
  | 'E330'
  | 'E331'
  | 'E332'
  | 'E333'
  | 'E334'
  | 'E335'
  | 'E336'
  | 'E337'
  | 'E338'
  | 'W339'
  | 'E341'
  | 'E342'
  | 'E343'
  | 'E352'
  | 'E401'
  | 'E402'
  | 'E403'
  | 'W404'
  | 'E405'
  | 'W406'
  | 'E407'
  | 'E408'
  | 'W409'
  | 'E410'
  | 'W411'
  | 'W412'
  | 'W413'
  | 'E420'
  | 'E421'
  | 'W421'
  | 'E422'
  | 'W422'
  | 'E423'
  | 'E424'
  | 'E425'
  | 'E426'
  | 'E427'
  | 'W431'
  | 'E501'
  | 'E502'
  | 'W503'
  | 'E504'
  | 'E505'
  | 'E506'
  | 'E507'
  | 'E508'
  | 'E509'
  | 'E510'
  | 'E511'
  | 'E512'
  | 'E513'
  | 'W514'
  | 'W515'
  | 'E516'
  | 'E517'
  | 'W518'
  | 'E518'
  | 'E519'
  | 'E520'
  | 'E521'
  | 'E522'
  | 'E523'
  | 'W524'
  | 'W525'
  | 'W526'
  | 'E527'
  | 'W528'
  | 'W529'
  | 'W530'
  | 'W531'
  | 'W532'
  | 'W533'
  | 'W534'
  | 'W535'
  | 'W536'
  | 'W537'
  | 'W538'
  | 'E701'
  | 'W702'
  | 'E703'
  | 'E704'
  | 'E705'
  | 'E706'
  | 'E707'
  | 'E708'
  | 'E709'
  | 'E820'
  | 'E821'
  | 'E822'
  | 'E823'
  | 'E824'
  | 'E825'
  | 'E826'
  | 'E827'
  | 'E828'
  | 'W829'
  | 'W830'
  | 'W831'
  | 'E832';

export interface Diagnostic {
  readonly code: DiagnosticCode;
  readonly severity: Severity;
  readonly area?: string;
  readonly file: string;
  readonly span: Span;
  readonly message: string;
  readonly because?: string;
  readonly hint?: string;
  readonly coverage?: LawVacuityCoverage;
}

export function makeSpan(start: Position, end: Position): Span {
  return { start, end };
}

export function makeDiagnostic(
  code: DiagnosticCode,
  file: string,
  span: Span,
  message: string,
  options?: {
    readonly severity?: Severity;
    readonly area?: string;
    readonly because?: string;
    readonly hint?: string;
    readonly coverage?: LawVacuityCoverage;
  },
): Diagnostic {
  return {
    code,
    severity: options?.severity ?? (code.startsWith('W') ? 'warning' : 'error'),
    ...(options?.area !== undefined ? { area: options.area } : {}),
    file,
    span,
    message,
    ...(options?.because !== undefined ? { because: options.because } : {}),
    ...(options?.hint !== undefined ? { hint: options.hint } : {}),
    ...(options?.coverage !== undefined ? { coverage: options.coverage } : {}),
  };
}

export function formatDiagnosticsJson(diagnostics: readonly Diagnostic[]): string {
  return JSON.stringify(diagnostics, null, 2);
}

export function formatDiagnosticsHuman(diagnostics: readonly Diagnostic[], sources?: ReadonlyMap<string, string>): string {
  if (diagnostics.length === 0) return '';
  const lineCache = new Map<string, readonly string[]>();
  const lines: string[] = [];
  for (const d of diagnostics) {
    lines.push(`${d.file}:${d.span.start.line}:${d.span.start.col}: ${d.severity} ${d.code}: ${d.message}`);
    // Never echo raw source lines for E527 secret-scan findings even if the file is already loaded.
    const src = d.code === 'E527' ? undefined : sources?.get(d.file);
    if (src !== undefined) {
      let srcLines = lineCache.get(d.file);
      if (srcLines === undefined) {
        const normalizedSrc = src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
        srcLines = normalizedSrc.split(/\r\n|\r|\n/);
        lineCache.set(d.file, srcLines);
      }
      const lineText = srcLines[d.span.start.line - 1];
      if (lineText !== undefined) {
        const lineNum = String(d.span.start.line);
        const pad = ' '.repeat(lineNum.length);
        const caretOffset = Math.max(0, d.span.start.col - 1);
        const caretLen = d.span.start.line === d.span.end.line ? Math.max(1, d.span.end.col - d.span.start.col) : 1;
        const lineChars = Array.from(lineText);
        let caretPrefix = '';
        for (let i = 0; i < caretOffset; i++) {
          caretPrefix += lineChars[i] === '\t' ? '\t' : ' ';
        }
        lines.push(`  ${lineNum} | ${lineText}`);
        lines.push(`  ${pad} | ${caretPrefix}${'^'.repeat(caretLen)}`);
      }
    }
    if (d.because !== undefined) {
      lines.push(`  because: ${d.because}`);
    }
    if (d.hint !== undefined) {
      lines.push(`  hint: ${d.hint}`);
    }
  }
  return lines.join('\n');
}
