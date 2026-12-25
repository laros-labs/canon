import { describe, expect, test } from 'bun:test';
import { canonValToPyWire } from '../src/cli/task-repro-python-wire.ts';
import { DEFAULT_CANON_CONFIG } from '../src/core/config.ts';
import { evaluateTaskBlindReadTool } from '../src/core/hook-blind.ts';
import { findBashProtectedWriteTarget } from '../src/core/hook-rules.ts';
import { evaluateTaskEditTool, type TaskHookContext } from '../src/core/hook-task.ts';
import {
  checkProgram,
  collectBoundSchemaTargets,
  collectMatchingSchemaValues,
  parse,
  parseTaskContract,
  type CanonValue,
  type SemType,
} from '../src/core/index.ts';

function makeSpecProgram(source: string, path = 'specs/billing.canon') {
  const parsed = parse(source, path);
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked = checkProgram([{ file: path, ast: parsed.ast! }]);
  return { checked, path, source };
}

describe('Wave 2: canon hook pre-tool false-positive fixes + security controls', () => {
  const isProtected = (t: string): boolean => t === 'canon.toml' || t.startsWith('src/') || t.startsWith('specs/');
  const checkers = { isProtected, isFindTargetProtected: isProtected };

  test('1. inline scripts: allow read-only protected literal when write only targets non-protected literal, still block real/dynamic writes', () => {
    // False positives now allowed
    expect(
      findBashProtectedWriteTarget(
        `node -e "const s = fs.readFileSync('canon.toml', 'utf8'); fs.writeFileSync('/tmp/out.txt', s);"`,
        checkers,
      ),
    ).toBeNull();
    expect(
      findBashProtectedWriteTarget(`bun -e "const s = await Bun.file('canon.toml').text(); await Bun.write('/tmp/out.txt', s);"`, checkers),
    ).toBeNull();
    expect(
      findBashProtectedWriteTarget(`python3 -c "s = open('canon.toml').read(); open('/tmp/out.txt', 'w').write(s)"`, checkers),
    ).toBeNull();
    expect(
      findBashProtectedWriteTarget(
        `python3 -c "from pathlib import Path; x = Path('canon.toml').read_text(); Path('/tmp/out.txt').write_text(x)"`,
        checkers,
      ),
    ).toBeNull();

    // Security controls: real protected writes and dynamic targets still blocked
    expect(findBashProtectedWriteTarget(`node -e "fs.writeFileSync('canon.toml', 'bad')"`, checkers)).toBe('canon.toml');
    expect(findBashProtectedWriteTarget(`node -e "const p = 'canon.toml'; fs.writeFileSync(p, 'bad')"`, checkers)).toBe('canon.toml');
    expect(findBashProtectedWriteTarget(`python3 -c "open('canon.toml', 'w').write('bad')"`, checkers)).toBe('canon.toml');
    expect(
      findBashProtectedWriteTarget(`python3 -c "from pathlib import Path; p = Path('canon.toml'); p.write_text('bad')"`, checkers),
    ).toBe('canon.toml');
    expect(findBashProtectedWriteTarget(`python3 -c "import shutil; shutil.move('canon.toml', '/tmp/moved.toml')"`, checkers)).toBe(
      'canon.toml',
    );
  });

  test('2. git checkout/restore/reset: allow branch/ref operations while blocking real file writes', () => {
    const scopeProtected = (t: string): boolean => t !== 'allowed.ts';
    const gitCheckers = { isProtected: scopeProtected, isFindTargetProtected: scopeProtected };

    // False positives now allowed
    expect(findBashProtectedWriteTarget('git checkout -b feat/billing', gitCheckers)).toBeNull();
    expect(findBashProtectedWriteTarget('git checkout -B feat/billing origin/main', gitCheckers)).toBeNull();
    expect(findBashProtectedWriteTarget('git checkout main', gitCheckers)).toBeNull();
    expect(findBashProtectedWriteTarget('git reset HEAD', gitCheckers)).toBeNull();
    expect(findBashProtectedWriteTarget('git reset origin/main', gitCheckers)).toBeNull();

    // Security controls: real file mutations still blocked
    expect(findBashProtectedWriteTarget('git checkout -- src/foo.ts', gitCheckers)).toBe('src/foo.ts');
    expect(findBashProtectedWriteTarget('git checkout src/foo.ts', gitCheckers)).toBe('src/foo.ts');
    expect(findBashProtectedWriteTarget('git checkout canon.toml', gitCheckers)).toBe('canon.toml');
    expect(findBashProtectedWriteTarget('git restore src/foo.ts', gitCheckers)).toBe('src/foo.ts');
    expect(findBashProtectedWriteTarget('git restore --source HEAD src/foo.ts', gitCheckers)).toBe('src/foo.ts');
    expect(findBashProtectedWriteTarget('git reset HEAD -- src/foo.ts', gitCheckers)).toBe('src/foo.ts');
  });

  test('3-5. hook-blind: echo/printf/true/false, jq filter, git commit -m, rg -g/--iglob/-t, rg --, and git-only rev:path splitting', () => {
    const specSrc = `canon 0.9
area billing
  owns code "src/billing/**"

type Invoice = { id: String }
`;
    const { checked, path, source } = makeSpecProgram(specSrc);
    const taskRes = parseTaskContract(`canon task 0.9
task feature "Blind spec test" {
  base: "HEAD"
  phase: spec
  blind_spec_reads: true
  scope {
    allow_spec: [billing::Invoice]
    allow_code: [owns(billing)]
  }
}
`);
    expect(taskRes.ast).not.toBeNull();
    const ctx: TaskHookContext = {
      taskFile: '.canon/task.canon',
      contract: taskRes.ast!,
      config: DEFAULT_CANON_CONFIG,
      baseSpecFiles: [{ path, content: source }],
      headSpecFiles: [{ path, content: source }],
      headProgram: checked.program,
    };

    const evalBash = (cmd: string) => evaluateTaskBlindReadTool('bash', {}, cmd, ctx, checked.program, { workspaceRoot: '/workspace' });

    // False positives now allowed
    expect(evalBash('echo src/billing/invoice.ts')).toBeNull();
    expect(evalBash(`printf '%s\\n' .`)).toBeNull();
    expect(evalBash('true')).toBeNull();
    expect(evalBash('false')).toBeNull();
    expect(evalBash(`jq '.' /tmp/out.json`)).toBeNull();
    expect(evalBash(`jq --arg k v '.items[]' /tmp/out.json`)).toBeNull();
    expect(evalBash(`git commit -m "spec for src/billing/invoice.ts"`)).toBeNull();
    expect(evalBash(`git commit --message="update src/billing/invoice.ts spec"`)).toBeNull();
    expect(evalBash(`rg -g '**/*.canon' Invoice specs/`)).toBeNull();
    expect(evalBash(`rg --iglob '**/*.canon' Invoice specs/`)).toBeNull();
    expect(evalBash(`rg -t ts Invoice specs/`)).toBeNull();
    expect(evalBash(`rg -- -Invoice specs/`)).toBeNull();
    expect(evalBash(`curl http://localhost:8080/src/billing/invoice.ts`)).toBeNull();

    // Security controls: real owned-code reads still blocked
    expect(evalBash('cat src/billing/invoice.ts')?.code).toBe('BLIND_SPEC_READ_BLOCKED');
    expect(evalBash(`jq '.' src/billing/data.json`)?.code).toBe('BLIND_SPEC_READ_BLOCKED');
    expect(evalBash('echo hi < src/billing/invoice.ts')?.code).toBe('BLIND_SPEC_READ_BLOCKED');
    expect(evalBash('git commit -F src/billing/msg.txt')?.code).toBe('BLIND_SPEC_READ_BLOCKED');
    expect(evalBash(`rg -g '**/*.ts' Invoice src/billing`)?.code).toBe('BLIND_SPEC_READ_BLOCKED');
    expect(evalBash(`rg -f src/billing/patterns.txt specs/`)?.code).toBe('BLIND_SPEC_READ_BLOCKED');
    expect(evalBash(`rg -- -Invoice src/billing`)?.code).toBe('BLIND_SPEC_READ_BLOCKED');
    expect(evalBash(`rg -- -Invoice`)?.code).toBe('BLIND_SPEC_READ_BLOCKED');
    expect(evalBash('git show HEAD:src/billing/invoice.ts')?.code).toBe('BLIND_SPEC_READ_BLOCKED');
    expect(evalBash('git diff main:src/billing/invoice.ts')?.code).toBe('BLIND_SPEC_READ_BLOCKED');
  });

  test('6. hook-task: passes manifestCodec (config.codec) to checkProgram during spec edit validation', () => {
    const baseSpec = `canon 0.9
area payments

type Payment =
  | card { card_num: String }
  | bank { routing_num: String }
  codec with { union_style: "untagged_exclusive" }
`;
    const nextSpec = `canon 0.9
area payments

type Payment =
  | card { card_num: String }
  | bank { routing_num: String }
  | cash { other: String }
  codec with {
    union_style: "untagged_exclusive",
    variants: { cash: { fields: { other: "card_num" } } },
  }
`;
    const taskRes = parseTaskContract(`canon task 0.9
task feature "Untagged union check" {
  base: "HEAD"
  scope {
    allow_spec: [payments::Payment]
    allow_code: []
  }
}
`);
    expect(taskRes.ast).not.toBeNull();
    // With manifestCodec field_case: 'camel', card.card_num maps to "cardNum" while cash.other maps to "card_num",
    // so the untagged union is disjoint and evaluateTaskEditTool allows the edit cleanly.
    const camelCtx: TaskHookContext = {
      taskFile: '.canon/task.canon',
      contract: taskRes.ast!,
      config: { ...DEFAULT_CANON_CONFIG, codec: { ...DEFAULT_CANON_CONFIG.codec, field_case: 'camel' } },
      baseSpecFiles: [{ path: 'specs/payments.canon', content: baseSpec }],
      headSpecFiles: [{ path: 'specs/payments.canon', content: baseSpec }],
    };
    const camelRes = evaluateTaskEditTool(['specs/payments.canon'], { content: nextSpec }, camelCtx, {
      specsDir: 'specs',
      isProtectedSpec: p => p.endsWith('.canon'),
    });
    expect(camelRes?.allow).toBe(true);
  });
});

describe('Wave 2: P1 on binds structural record alias & Python wire encoding', () => {
  test('collectBoundSchemaTargets & collectMatchingSchemaValues match structural type Foo = { ... } record aliases', () => {
    const specSrc = `canon 0.9
area billing
  binds schema InvoicePayload = "./schemas.py"::InvoicePayload

type InvoicePayload = {
  id: String,
  total: Decimal(10, 2),
}
`;
    const { checked } = makeSpecProgram(specSrc);
    const area = checked.program.areas.get('billing')!;
    const aliasType = area.types.get('InvoicePayload')!.semType;
    expect(aliasType.kind).toBe('record');

    const targets = collectBoundSchemaTargets(aliasType, checked.program, undefined, 'python');
    expect(targets.map(t => `${t.ownerArea.areaName}::${t.typeName}`)).toEqual(['billing::InvoicePayload']);

    const val: CanonValue = {
      kind: 'record',
      fields: [
        { name: 'id', value: { kind: 'string', value: 'inv-1' } },
        { name: 'total', value: { kind: 'decimal', mantissa: 1250n, scale: 2 } },
      ],
    };
    const matches: { readonly val: CanonValue; readonly type: SemType }[] = [];
    collectMatchingSchemaValues(val, aliasType, 'billing', 'InvoicePayload', matches, checked.program);
    expect(matches.length).toBe(1);
    expect(matches[0]!.val).toBe(val);
  });

  test('canonValToPyWire encodes Decimal, Interval, and named union variants with CodecOptions', () => {
    const decType: SemType = { kind: 'decimal', precision: 10, scale: 2 };
    const decVal: CanonValue = { kind: 'decimal', mantissa: 1250n, scale: 2 };
    expect(canonValToPyWire(decVal, decType, {})).toBe('12.50');
    expect(canonValToPyWire(decVal, decType, { decimal: 'number' })).toBe(12.5);

    const intvType: SemType = { kind: 'interval', elem: decType };
    const intvVal: CanonValue = {
      kind: 'interval',
      start: { kind: 'decimal', mantissa: 100n, scale: 2 },
      end: { kind: 'decimal', mantissa: 250n, scale: 2 },
    };
    expect(canonValToPyWire(intvVal, intvType, {})).toEqual({ start: '1.00', end: '2.50' });
    expect(canonValToPyWire(intvVal, intvType, { decimal: 'number' })).toEqual({ start: 1, end: 2.5 });

    const unionType: SemType = {
      kind: 'union',
      area: 'billing',
      name: 'Charge',
      variants: new Map([
        ['Card', [{ kind: 'string' }, { kind: 'option', elem: { kind: 'string' } }]],
        ['Free', []],
      ]),
      namedVariants: new Map([
        [
          'Card',
          [
            { name: 'card_id', type: { kind: 'string' } },
            { name: 'note', type: { kind: 'option', elem: { kind: 'string' } } },
          ],
        ],
      ]),
    };
    const cardVal: CanonValue = {
      kind: 'union',
      typeName: 'Charge',
      variant: 'Card',
      ordinal: 0,
      args: [
        { kind: 'string', value: 'c_1' },
        { kind: 'option', value: null },
      ],
    };
    expect(canonValToPyWire(cardVal, unionType, { field_case: 'camel', option: 'omit' })).toEqual({ tag: 'Card', cardId: 'c_1' });
    expect(canonValToPyWire(cardVal, unionType, { union_style: 'untagged_exclusive', option: 'null' })).toEqual({
      card_id: 'c_1',
      note: null,
    });
  });
});

describe('Wave 2: P2 canon task 0.9 header support', () => {
  test('accepts both canon task 0.8 and canon task 0.9, rejects unsupported versions', () => {
    const body = `
task feature "Header test" {
  base: "HEAD"
  scope {
    allow_spec: []
    allow_code: []
  }
}
`;
    const r08 = parseTaskContract(`canon task 0.8${body}`);
    expect(r08.diagnostics).toEqual([]);
    expect(r08.ast?.version).toMatchObject({ major: '0', minor: '8' });

    const r09 = parseTaskContract(`canon task 0.9${body}`);
    expect(r09.diagnostics).toEqual([]);
    expect(r09.ast?.version).toMatchObject({ major: '0', minor: '9' });

    const r07 = parseTaskContract(`canon task 0.7${body}`);
    expect(r07.ast).toBeNull();
    expect(r07.diagnostics.some(d => d.message.includes('Unsupported task contract version'))).toBe(true);
  });
});
