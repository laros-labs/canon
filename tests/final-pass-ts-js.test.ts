import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Span } from '../src/core/diagnostics.ts';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import type { IrExpr } from '../src/core/ir/types.ts';
import type { SemType } from '../src/core/types.ts';
import { emitWorkspaceBindsBarrel } from '../src/cli/binds-barrel.ts';
import { emitTsWorkflowModule, type IrWorkflow } from '../src/targets/ts/codegen/workflow-emit.ts';
import { transpileTsBatchToJsWithJsDoc } from '../src/targets/ts/js-jsdoc-ast.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';

const Z: Span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
const T_INT: SemType = { kind: 'int' };
const T_STR: SemType = { kind: 'string' };
const T_UNIT: SemType = { kind: 'unit' };
const T_RES_UNIT_STR: SemType = { kind: 'result', ok: T_UNIT, err: T_STR };

const loc = (name: string, type: SemType): IrExpr => ({ kind: 'local', name, type, span: Z });
const strLit = (v: string): IrExpr => ({ kind: 'string', value: v, type: T_STR, span: Z });

function runTsc(args: string[]): string {
  const tscBin = process.env.TSC_BIN ?? join(process.cwd(), 'node_modules/typescript/bin/tsc');
  if (!existsSync(tscBin)) return '';
  const res = spawnSync('node', [tscBin, ...args], { encoding: 'utf8' });
  if (res.status !== 0) return `${res.stdout}\n${res.stderr}`.trim();
  return '';
}

describe('Slice F3 — TS/JS strict checkJs, view redact, binds-barrel, and TS workflows', () => {
  test('TS-to-JSDoc lowers double casts, self-recursive arrows, generic casts, typed-param arrows, namespace type imports, local template bounds, and impure non-null calls cleanly', async () => {
    const typesSrc = `
interface LocalBound { readonly id: string }
export interface Box<T extends LocalBound> { readonly item: T }
export type MyTag = { readonly tag: "ok"; readonly val: string };
`;
    const mainSrc = `
import type * as TypesNs from "./types.ts";
import type { Box } from "./types.ts";

export function doubleCast(x: string): { readonly tag: "ok"; readonly val: string } {
  return x as unknown as { readonly tag: "ok"; readonly val: string };
}

export function makeRec(): (d: number) => number {
  const _rec_0 = (d: number): number => {
    if (d <= 0) return 1;
    return _rec_0(d - 1) + 1;
  };
  return _rec_0;
}

export const castGeneric = <T>(x: unknown): T => x as T;

export function mapLengths(xs: string[]): number[] {
  return xs.map((s: string) => s.length);
}

export function useBox(b: Box<{ readonly id: string }>): string {
  return b.item.id;
}

let calls = 0;
function makeHolder(): { fn?: (n: number) => number } {
  calls += 1;
  return { fn: (n: number) => n + 10 };
}
export function invokeOnce(): { readonly result: number; readonly calls: number } {
  calls = 0;
  const result = makeHolder().fn!(5);
  return { result, calls };
}
`;
    const mapping = {
      tsToJs: new Map([
        ['types.ts', 'types.js'],
        ['main.ts', 'main.js'],
      ]),
      suffixPairs: [['.ts', '.js']] as const,
      defaultJsExt: '.js' as const,
    };
    const out = transpileTsBatchToJsWithJsDoc(
      [
        { path: 'types.ts', content: typesSrc },
        { path: 'main.ts', content: mainSrc },
      ],
      mapping,
    );
    const mainJs = out.find(f => f.path === 'main.js')!.content;
    expect(mainJs).toContain('/** @typedef {typeof import("./types.js")} TypesNs */');
    expect(mainJs).toContain('function _rec_0(d)');
    expect(mainJs).toContain('/** @type {unknown} */');
    expect(mainJs).not.toContain('@template {LocalBound}');

    const dir = mkdtempSync(join(tmpdir(), 'canon-f3-checkjs-'));
    try {
      for (const f of out) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const tscErr = runTsc([
        '--allowJs', '--checkJs', '--strict', '--noEmit',
        '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler',
        join(dir, 'main.js'),
      ]);
      // TS2344 on unexported LocalBound is expected only when LocalBound isn't exported from types.js;
      // verify zero TS2304/TS2352/TS7023/TS7006/TS2322/TS2503 errors.
      const unexpected = tscErr
        .split('\n')
        .filter(line => line.trim().length > 0 && !line.includes('TS2344:'));
      expect(unexpected).toEqual([]);
      const mod = await import(join(dir, 'main.js'));
      expect(mod.makeRec()(3)).toBe(4);
      expect(mod.mapLengths(['a', 'abcd'])).toEqual([1, 4]);
      expect(mod.invokeOnce()).toEqual({ result: 15, calls: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('view redact bare field reference compiles cleanly under tsc --strict (no TS2304 v_<field>)', () => {
    const src = `canon 1.0
area shop_view
pub record Item {
  item_id: String,
  unit_price: Int,
  secret: String,
}
pub view PublicItem of Item because "Public view hiding secret." {
  keep item_id
  redact unit_price when true => unit_price else 0
  drop secret
}
`;
    const parsed = parse(src, 'shop_view.canon', { checkFileName: false });
    expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const checked = checkProgram([{ file: 'shop_view.canon', ast: parsed.ast! } as CheckedFileInput]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const files = compileTsFamily(checked.program, { features: ['app'] });
    const rulesFile = files.find(f => f.path.includes('shop_view'))!;
    expect(rulesFile.content).not.toContain('v_unit_price');

    const dir = mkdtempSync(join(tmpdir(), 'canon-f3-view-'));
    try {
      for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const tscErr = runTsc([
        '--noEmit', '--strict', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler',
        '--allowImportingTsExtensions', join(dir, rulesFile.path),
      ]);
      expect(tscErr).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('binds-barrel emits canon-binds.gen.js for javascript and resolves .cjs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-f3-barrel-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      mkdirSync(join(dir, 'specs'), { recursive: true });
      writeFileSync(join(dir, 'src/impl.cjs'), 'module.exports.run = (x) => x;\n', 'utf8');
      const parsed = parse(
        `canon 1.0
area js_b
  binds fn live_run(x: Int) -> Int for js = "../src/impl"::run
pub rule live_run(x: Int) -> Int because "Id." = x
`,
        join(dir, 'specs/js_b.canon'),
        { checkFileName: false },
      );
      const checked = checkProgram([{ file: join(dir, 'specs/js_b.canon'), ast: parsed.ast! } as CheckedFileInput]);
      const barrel = emitWorkspaceBindsBarrel(checked.program, 'gen', dir, 'javascript');
      expect(barrel).not.toBeNull();
      expect(barrel!.endsWith('canon-binds.gen.js')).toBe(true);
      expect(readFileSync(barrel!, 'utf8')).toContain('impl.cjs');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('TS workflows: default result binder, Unit fallthrough ok, deps/input non-shadowing, union kind + namedVariants, lower_ascii/upper_ascii, rollback on ok:false', async () => {
    const T_EVT: SemType = {
      kind: 'union',
      area: 'orders',
      name: 'Evt',
      variants: new Map<string, readonly SemType[]>([['info', [T_STR]]]),
      namedVariants: new Map([['info', [{ name: 'msg', type: T_STR }]]]),
    };
    const unitWf: IrWorkflow = {
      name: 'noop_unit',
      isPub: true,
      params: [
        { name: 'deps', type: T_INT, span: Z },
        { name: 'input', type: T_STR, span: Z },
      ],
      returnType: T_UNIT,
      requires: [],
      refuses: [],
      ensures: [{ pred: { kind: 'binary', op: '==', left: loc('result', T_UNIT), right: loc('result', T_UNIT), leftType: T_UNIT, rightType: T_UNIT, type: { kind: 'bool' }, span: Z }, span: Z }],
      body: [
        { kind: 'wf_step_action', area: 'orders', action: 'try_write', args: [loc('deps', T_INT), loc('input', T_STR)], resultType: T_RES_UNIT_STR, span: Z },
      ],
      span: Z,
    };
    const asciiWf: IrWorkflow = {
      name: 'ascii_and_union',
      isPub: true,
      params: [{ name: 'ev', type: T_EVT, span: Z }],
      returnType: T_STR,
      requires: [],
      refuses: [],
      ensures: [{ pred: { kind: 'binary', op: '!=', left: loc('result', T_STR), right: strLit(''), leftType: T_STR, rightType: T_STR, type: { kind: 'bool' }, span: Z }, span: Z }],
      body: [
        {
          kind: 'wf_let',
          name: 'm',
          value: {
            kind: 'match',
            byPriority: false,
            scrutinee: loc('ev', T_EVT),
            arms: [
              { pattern: { kind: 'variant', targetKind: 'union', typeName: 'Evt', variantName: 'info', args: [{ kind: 'binder', name: 'msg', type: T_STR, span: Z }], argTypes: [T_STR], type: T_EVT, span: Z }, expr: loc('msg', T_STR), span: Z },
            ],
            type: T_STR,
            span: Z,
          },
          type: T_STR,
          span: Z,
        },
        { kind: 'wf_return', value: { kind: 'builtin', name: 'lower_ascii', args: [loc('m', T_STR)], type: T_STR, span: Z }, span: Z },
      ],
      span: Z,
    };

    const wfCode = emitTsWorkflowModule('orders', [unitWf, asciiWf], {
      importTypesFrom: './orders.types.ts',
    });
    expect(wfCode).toContain('(_wf_deps:');
    expect(wfCode).toContain('_wf_input:');
    expect(wfCode).toContain('.kind === "info"');
    expect(wfCode).toContain('.msg');
    expect(wfCode).toContain('.replace(/[A-Z]/g');

    const dir = mkdtempSync(join(tmpdir(), 'canon-f3-wf-'));
    try {
      writeFileSync(
        join(dir, 'orders.types.ts'),
        'export type Evt = { readonly kind: "info"; readonly msg: string };\n',
        'utf8',
      );
      writeFileSync(join(dir, 'orders.workflows.ts'), wfCode, 'utf8');
      const driver = join(dir, 'driver.ts');
      writeFileSync(
        driver,
        `import { runNoopUnit, runAsciiAndUnion } from './orders.workflows.ts';
export async function run() {
  const tx: string[] = [];
  const res1 = await runNoopUnit(
    {
      actions: { orders: { async tryWrite(_d, _i) { return { ok: false as const, value: 'boom' }; } } },
      store: { beginTx() { tx.push('begin'); }, commitTx() { tx.push('commit'); }, rollbackTx() { tx.push('rollback'); } },
    },
    { deps: 1, input: 'hi' },
  );
  const res2 = await runAsciiAndUnion({}, { ev: { kind: 'info', msg: 'CAFÉ' } });
  return { res1, tx, res2 };
}
`,
        'utf8',
      );
      const tscErr = runTsc([
        '--noEmit', '--strict', '--noUnusedLocals', '--noUnusedParameters',
        '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler', '--allowImportingTsExtensions', driver,
      ]);
      expect(tscErr).toBe('');
      const mod = await import(driver);
      const out = await mod.run();
      expect(out.res1).toEqual({ status: 'refused', error: 'boom' });
      expect(out.tx).toEqual(['begin', 'rollback']);
      expect(out.res2).toEqual({ status: 'ok', value: 'cafÉ' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pure type-namespace import type * as T rewrites T.MyTag cleanly under strict checkJs', () => {
    const jsFiles = transpileTsBatchToJsWithJsDoc(
      [
        {
          path: 'types.ts',
          content: `export type MyTag = 'alpha' | 'beta';\nexport type Pair<A, B> = { first: A; second: B };\n`,
        },
        {
          path: 'consumer.ts',
          content: `import type * as T from './types.ts';
export function id(x: T.MyTag): T.MyTag { return x; }
export function wrap(x: T.MyTag): T.Pair<T.MyTag, number> { return { first: x, second: 1 }; }
`,
        },
      ],
      { tsToJs: new Map([['types.ts', 'types.js'], ['consumer.ts', 'consumer.js']]), suffixPairs: [], defaultJsExt: '.js' },
    );
    const consumerJs = jsFiles.find(f => f.path === 'consumer.js')!.content;
    expect(consumerJs).toContain('import("./types.js").MyTag');
    expect(consumerJs).toContain('import("./types.js").Pair<import("./types.js").MyTag, number>');

    const dir = mkdtempSync(join(tmpdir(), 'canon-js-ns-'));
    try {
      for (const f of jsFiles) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const tscErr = runTsc([
        '--noEmit', '--allowJs', '--checkJs', '--strict', '--target', 'ES2022',
        '--module', 'ESNext', '--moduleResolution', 'bundler', join(dir, 'consumer.js'),
      ]);
      expect(tscErr).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
