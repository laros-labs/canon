import { describe, expect, test } from 'bun:test';
import {
  checkProgram,
  collectAllowedW536Keys,
  findCodeRecordAndRevisionTwins,
  hasValidCanonAllowPragma,
  inspectCanonAllowPragma,
  parse,
  parseCanonAllowCommentText,
  parseCanonConfig,
} from '../src/core/index.ts';
import type { Diagnostic } from '../src/core/diagnostics.ts';
import { analyzeRustCodeHygiene } from '../src/targets/rust/code-hygiene.ts';
import { parseRustFile } from '../src/targets/rust/rs-ast/index.ts';
import { analyzeTsCodeIslands } from '../src/targets/ts/code-hygiene-islands.ts';
import { createTsSourceCache } from '../src/targets/ts/ts-source-cache.ts';

function buildProgram(spec: string, file = 'specs/ui.canon') {
  const parsed = parse(spec, file);
  expect(parsed.diagnostics).toEqual([]);
  return checkProgram([{ file, ast: parsed.ast! }]).program;
}

describe('Wave 4: Core @canon-allow pragma parser (hardened)', () => {
  test('accepts line, single-line JSDoc, multi-line JSDoc (with embedded /*), inline leading block, and multi-code pragmas', () => {
    const srcLine = `// canon-allow: W536 intentional distinct read vs write DTO\nexport interface ReadInputs {}\n`;
    expect(inspectCanonAllowPragma(srcLine, 2, 'W536')).toEqual({ allowed: true, reason: 'intentional distinct read vs write DTO' });
    expect(hasValidCanonAllowPragma(srcLine, 2, 'W536')).toBe(true);

    const srcDoc = `/** @canon-allow W536 distinct wire envelope */\nexport interface ReadAnswers {}\n`;
    expect(inspectCanonAllowPragma(srcDoc, 2, 'W536')).toEqual({ allowed: true, reason: 'distinct wire envelope' });

    const srcMultiWithGlob = [
      '/**',
      ' * @canon-allow W536 intentionally mirrors ReadInputs fields',
      ' * Matches glob src/* without breaking block scanner.',
      ' */',
      'export interface ReadReply {}',
    ].join('\n');
    expect(inspectCanonAllowPragma(srcMultiWithGlob, 5, 'W536')).toEqual({
      allowed: true,
      reason: 'intentionally mirrors ReadInputs fields',
    });

    const srcInlineLeading = `/* @canon-allow W536 inline reason */ export interface InlineDto {}\n`;
    const col = srcInlineLeading.indexOf('export');
    expect(inspectCanonAllowPragma(srcInlineLeading, 1, 'W536', col)).toEqual({ allowed: true, reason: 'inline reason' });

    const srcMultiCode = `// canon-allow: W536, W537 shared intentional DTO\nexport interface MultiCodeDto {}\n`;
    expect(inspectCanonAllowPragma(srcMultiCode, 2, 'W536').allowed).toBe(true);
    expect(inspectCanonAllowPragma(srcMultiCode, 2, 'W537').allowed).toBe(true);
    expect(inspectCanonAllowPragma(srcMultiCode, 2, 'W535').allowed).toBe(false);
  });

  test('rejects bare reason-less pragmas, code-boundary/reason/prose bypasses, and cross-statement leakage', () => {
    expect(inspectCanonAllowPragma(`// canon-allow: W536\nexport interface Foo {}\n`, 2, 'W536')).toEqual({
      allowed: false,
      missingReason: true,
    });
    expect(inspectCanonAllowPragma(`/** @canon-allow W536 */\nexport interface Foo {}\n`, 2, 'W536')).toEqual({
      allowed: false,
      missingReason: true,
    });
    expect(inspectCanonAllowPragma(`// canon-allow: W537 wrong diagnostic code\nexport interface Foo {}\n`, 2, 'W536')).toEqual({
      allowed: false,
    });
    expect(inspectCanonAllowPragma(`// canon-allow: W536 attached to Other\nconst x = 1;\nexport interface Foo {}\n`, 3, 'W536')).toEqual({
      allowed: false,
    });

    // Cross-statement leakage & trailing comment bypasses
    const leaked = `// canon-allow: W536 for earlier decl\nconst unrelated = 1; /* harmless note */\nexport interface Foo {}\n`;
    expect(inspectCanonAllowPragma(leaked, 3, 'W536')).toEqual({ allowed: false });

    const trailingBypass = `const x = 1; /* @canon-allow W536 reason */\nexport interface Foo {}\n`;
    expect(inspectCanonAllowPragma(trailingBypass, 2, 'W536')).toEqual({ allowed: false });

    const trailingCodeAfterClose = `/** @canon-allow W536 */ // x\nexport interface Foo {}\n`;
    expect(inspectCanonAllowPragma(trailingCodeAfterClose, 2, 'W536')).toEqual({ allowed: false });
    expect(parseCanonAllowCommentText(`/** @canon-allow W536 */ // x`, 'W536')).toEqual({ allowed: false, missingReason: true });

    // Code boundary, prose mention, and punctuation-padded reasons
    expect(inspectCanonAllowPragma(`// canon-allow: W536000\nexport interface Foo {}\n`, 2, 'W536')).toEqual({ allowed: false });
    expect(inspectCanonAllowPragma(`// canon-allow: W536abc\nexport interface Foo {}\n`, 2, 'W536')).toEqual({ allowed: false });
    expect(inspectCanonAllowPragma(`/* Example: @canon-allow W536 reason */\nexport interface Foo {}\n`, 2, 'W536')).toEqual({
      allowed: false,
    });
    expect(inspectCanonAllowPragma(`// canon-allow: W536 a--\nexport interface Foo {}\n`, 2, 'W536')).toEqual({
      allowed: false,
      missingReason: true,
    });
    expect(inspectCanonAllowPragma(`// canon-allow: W536 ..a\nexport interface Foo {}\n`, 2, 'W536')).toEqual({
      allowed: false,
      missingReason: true,
    });
  });

  test('twin suppression is symmetric and does not starve lower-similarity bands in progressive mode', () => {
    const program = buildProgram(
      `
canon 1.0
area sym
  owns code "src/sym/"

pub rule is_ready() -> Bool
  because "Placeholder area rule."
= true
`,
      'specs/sym.canon',
    );
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"
[hygiene]
preset = "progressive"
[hygiene.code]
code_islands = "warn"
`);
    const baseFields = new Map([
      ['a', 'string'],
      ['b', 'string'],
      ['c', 'string'],
      ['d', 'string'],
      ['e', 'string'],
      ['f', 'string'],
    ]);
    const nearFields = new Map([
      ['a', 'string'],
      ['b', 'string'],
      ['c', 'string'],
      ['d', 'string'],
      ['e', 'string'],
      ['f', 'string'],
      ['extra1', 'string'],
    ]);
    const records = [
      // 100% twin pair where pragma is placed on the SMALLER/FIRST partner (A)
      { file: 'src/sym/t.ts', name: 'ReadInputs', line: 1, endLine: 6, kind: 'interface' as const, fields: baseFields, baseNames: [] },
      { file: 'src/sym/t.ts', name: 'ReadAnswers', line: 8, endLine: 13, kind: 'interface' as const, fields: baseFields, baseNames: [] },
      // Unsuppressed lower-similarity twin pair (80% Jaccard)
      { file: 'src/sym/u.ts', name: 'Alpha', line: 1, endLine: 6, kind: 'interface' as const, fields: baseFields, baseNames: [] },
      { file: 'src/sym/u.ts', name: 'Beta', line: 8, endLine: 13, kind: 'interface' as const, fields: nearFields, baseNames: [] },
    ];
    // Suppress ONLY the first partner ReadInputs (normally ReadAnswers would be blamed!)
    const allowed = collectAllowedW536Keys(new Map(), []);
    allowed.add('src/sym/t.ts::ReadInputs');

    const twins = findCodeRecordAndRevisionTwins(records, program, config, allowed);
    expect(twins.some(t => t.record.name === 'ReadAnswers' || t.record.name === 'ReadInputs')).toBe(false);
    // Lower-similarity unsuppressed pair MUST still be reported (no progressive-band starvation)
    expect(twins.some(t => t.record.name === 'Beta' && t.twinName === 'Alpha')).toBe(true);
  });
});

describe('Wave 4: TS W536 custom-element entrypoints, pragma scoping & Rust parity', () => {
  test('recognizes decorators, define (incl. export {}/export const/self), subclasses, mixins; rejects implements HTMLElement', () => {
    const program = buildProgram(`
canon 1.0
area ui
  owns code "src/ui/"

pub rule is_ready() -> Bool
  because "Placeholder area rule."
= true
`);
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"
[hygiene]
preset = "strict"
[hygiene.code]
code_islands = "warn"
`);
    const diags: Diagnostic[] = [];
    analyzeTsCodeIslands(
      {
        program,
        config,
        workspaceRoot: '/tmp/ws-w4-ce',
        files: [
          {
            path: 'src/ui/elements.ts',
            content: `
function customElement(_tag: string) { return (_target: unknown) => {}; }
function ThemeMixin<T>(base: T): T { return base; }
class LitElement {}
class HTMLElement {}

@customElement('my-card')
export class MyCard {}

export class BaseEl extends LitElement {}
export class ChildEl extends BaseEl {}

export class MixinEl extends ThemeMixin(LitElement) {}

export class NativeEl extends HTMLElement {}

class ReexportedEl extends LitElement {}
export { ReexportedEl };

export const ConstDefinedEl = class extends HTMLElement {};
self.customElements.define('const-defined-el', ConstDefinedEl);

export class FakeImplements implements HTMLElement {}

export class DeadWidget {}
`,
          },
        ],
      },
      [],
      null,
      createTsSourceCache(),
      diags,
    );

    const w536 = diags.filter(d => d.code === 'W536');
    const flagged = (name: string) => w536.some(d => d.message.includes(`"${name}"`));
    expect(flagged('MyCard')).toBe(false);
    expect(flagged('BaseEl')).toBe(false);
    expect(flagged('ChildEl')).toBe(false);
    expect(flagged('MixinEl')).toBe(false);
    expect(flagged('NativeEl')).toBe(false);
    expect(flagged('ReexportedEl')).toBe(false);
    expect(flagged('ConstDefinedEl')).toBe(false);
    expect(flagged('FakeImplements')).toBe(true);
    expect(flagged('DeadWidget')).toBe(true);
  });

  test('scopes pragmas on multi-declarator export const, aliased export {}, and asymmetric twins', () => {
    const program = buildProgram(
      `
canon 1.0
area dto
  owns code "src/dto/"

pub rule is_ready() -> Bool
  because "Placeholder area rule."
= true
`,
      'specs/dto.canon',
    );
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"
[hygiene]
preset = "strict"
[hygiene.code]
code_islands = "warn"
`);
    const diags: Diagnostic[] = [];
    analyzeTsCodeIslands(
      {
        program,
        config,
        workspaceRoot: '/tmp/ws-w4-twins',
        files: [
          {
            path: 'src/dto/shapes.ts',
            content: `
export interface ReadInputs {
  tenantId: string;
  actorId: string;
  scopeKey: string;
  versionTag: string;
}

// canon-allow: W536 intentional distinct read answer envelope
export interface ReadAnswers {
  tenantId: string;
  actorId: string;
  scopeKey: string;
  versionTag: string;
}

interface LocalTwin {
  tenantId: string;
  actorId: string;
  scopeKey: string;
  versionTag: string;
}
// canon-allow: W536 aliased public twin kept intentionally
export { LocalTwin as PublicTwin };

export const
  // canon-allow: W536 intentional standalone constant A
  MultiA = 1,
  MultiB = 2;

// canon-allow: W536
export interface BareSuppressedTwin {
  tenantId: string;
  actorId: string;
  scopeKey: string;
  versionTag: string;
}
`,
          },
          {
            path: 'src/index.ts',
            content: `export { type ReadInputs, type ReadAnswers, type PublicTwin, type BareSuppressedTwin } from './dto/shapes.ts';\n`,
          },
        ],
      },
      [],
      null,
      createTsSourceCache(),
      diags,
    );

    const w536 = diags.filter(d => d.code === 'W536');
    const isFor = (name: string) =>
      w536.some(
        d =>
          d.message.startsWith(`Code declaration "${name}"`) ||
          d.message.startsWith(`Record "${name}"`) ||
          d.message.startsWith(`Exported const "${name}"`),
      );
    expect(isFor('ReadAnswers')).toBe(false);
    expect(isFor('LocalTwin')).toBe(false);
    expect(isFor('PublicTwin')).toBe(false);
    expect(isFor('MultiA')).toBe(false);
    expect(isFor('MultiB')).toBe(true);
    expect(isFor('BareSuppressedTwin')).toBe(true);
  });

  test('Rust W536 honors /// canon-allow: W536 <reason> via shared Core parser', () => {
    const program = buildProgram(
      `
canon 1.0
area rsdto
  owns code "src/"

pub rule is_ready() -> Bool
  because "Placeholder area rule."
= true
`,
      'specs/rsdto.canon',
    );
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"
[hygiene]
preset = "strict"
[hygiene.code]
code_islands = "warn"
`);
    const rsContent = `
/// canon-allow: W536 exposed via FFI entry
pub struct AllowedStruct {
    pub a: String,
    pub b: String,
    pub c: String,
    pub d: String,
}

pub struct DeadStruct {
    pub x: String,
    pub y: String,
    pub z: String,
    pub w: String,
}
`;
    const diags = analyzeRustCodeHygiene(
      { program, config, workspaceRoot: '/tmp/ws-w4-rs', files: [{ path: 'src/dto.rs', content: rsContent }] },
      [{ path: 'src/dto.rs', content: rsContent, lines: rsContent.split('\n').length, ast: parseRustFile(rsContent, 'src/dto.rs') }],
      [],
      null,
    );
    const w536 = diags.filter(d => d.code === 'W536');
    expect(w536.some(d => d.message.includes('"AllowedStruct"'))).toBe(false);
    expect(w536.some(d => d.message.includes('"DeadStruct"'))).toBe(true);
  });

  test('class implementing a Canon record shape or local TS shape interface is not flagged as a W536 twin', () => {
    const program = buildProgram(
      `
canon 1.0
area refusal
  owns code "src/refusal/"

pub record RefusalShape {
  code: String,
  message: String,
  retryable: Bool,
  detail: String
}

pub rule is_ready() -> Bool
  because "Placeholder area rule."
= true
`,
      'specs/refusal.canon',
    );
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"
[hygiene]
preset = "strict"
[hygiene.code]
code_islands = "warn"
`);
    const diags: Diagnostic[] = [];
    analyzeTsCodeIslands(
      {
        program,
        config,
        workspaceRoot: '/tmp/ws-w4-refusal',
        files: [
          {
            path: 'src/refusal/refusal.ts',
            content: `
import type { RefusalShape } from '../gen/refusal.types.canon.ts';

export class Refusal extends Error implements RefusalShape {
  readonly code: string;
  readonly retryable: boolean;
  readonly detail: string;
  constructor(code: string, message: string, retryable: boolean, detail: string) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.detail = detail;
  }
}

export interface LocalRefusalShape {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly detail: string;
}

export class LocalRefusal implements LocalRefusalShape {
  readonly code = 'E1';
  readonly message = 'm';
  readonly retryable = false;
  readonly detail = 'd';
}
`,
          },
          { path: 'src/index.ts', content: `export { Refusal, LocalRefusal, type LocalRefusalShape } from './refusal/refusal.ts';\n` },
        ],
      },
      [],
      null,
      createTsSourceCache(),
      diags,
    );
    const w536 = diags.filter(d => d.code === 'W536');
    expect(w536.some(d => d.message.includes('"Refusal"'))).toBe(false);
    expect(w536.some(d => d.message.includes('"LocalRefusal"'))).toBe(false);
  });
});
