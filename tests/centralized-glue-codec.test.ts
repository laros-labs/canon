import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  checkProgram,
  collectCodegenOutputDirs,
  parse,
  parseCanonConfig,
  pascalAreaName,
  snakeToCamel,
  snakeToPascal,
  toCamelFunctionName,
  toSnakeCase,
  TS_GENERATED_COMPANION_KINDS,
} from '../src/core/index.ts';
import { formatPortSymbols } from '../src/core/glue/port-codegen-plan.ts';
import { resolveAreaAppCodec } from '../src/core/app-codec.ts';
import { applyExternCodecPlanToValue, planExternCodecNode } from '../src/core/glue/extern-codec-plan.ts';
import { tsEqShapeLiteral } from '../src/core/glue/extern-types.ts';
import { createGlueCodecContext } from '../src/core/glue/glue-codec-context.ts';
import { canonValueToWire, wireToCanonValue } from '../src/targets/ts/codec-marshal.ts';

const CLI_BIN = resolve(import.meta.dir, '..', 'dist', 'cli', 'bin.js');

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

describe('Centralized Core naming, companion suffixes, port symbols, and auto_areas', () => {
  test('naming helpers preserve exact case semantics', () => {
    expect(snakeToCamel('model_provider_id')).toBe('modelProviderId');
    expect(snakeToCamel('_leading_key')).toBe('_leadingKey');
    expect(snakeToPascal('model_provider')).toBe('ModelProvider');
    expect(snakeToPascal('flow-events')).toBe('FlowEvents');
    expect(toCamelFunctionName('_helper_fn_')).toBe('_helperFn_');
    expect(toSnakeCase('ModelProvider')).toBe('model_provider');
    expect(pascalAreaName('flow_engine')).toBe('FlowEngine');
  });

  test('companion kinds and port symbols stay single-sourced', () => {
    expect(TS_GENERATED_COMPANION_KINDS).toContain('ports');
    expect(TS_GENERATED_COMPANION_KINDS).toContain('externs');
    const syms = formatPortSymbols('ModelProviderPort');
    expect(syms.interfaceName).toBe('ModelProviderPort');
    expect(syms.guardFn).toBe('guardModelProviderPort');
    expect(syms.fakeFn).toBe('createFakeModelProviderPort');
    const syms2 = formatPortSymbols('WorkflowEffect');
    expect(syms2.interfaceName).toBe('WorkflowEffectPort');
    expect(syms2.guardFn).toBe('guardWorkflowEffectPort');
  });

  test('collectCodegenOutputDirs resolves auto_areas when given ProgramEnv', () => {
    const p = parse(`canon 1.0\narea billing\n  owns code "src/billing/"\n`, 'specs/billing.canon');
    const checked = checkProgram([{ file: 'specs/billing.canon', ast: p.ast! }]);
    const config = parseCanonConfig(`[project]\nspec_version = "1.0"\n[codegen.ts]\nfeatures = ["app"]\nauto_areas = true\n`);
    expect(collectCodegenOutputDirs(config, checked.program)).toContain('src/billing');
  });
});

describe('Centralized GlueCodecContext, tsEqShapeLiteral, and Bytes encoding parity', () => {
  test('tsEqShapeLiteral and GlueCodecContext honor field_case = "camel" and per-record overrides', () => {
    const p = parse(
      `
canon 1.0
area billing

pub record CamelRec {
  unit_price: Decimal(10, 2),
  tag_set: Set<String>
}

pub record CustomRec {
  raw_id: String,
  unit_price: Decimal(10, 2)
}
  codec with {
    field_case: "preserve",
    fields: { raw_id: "customWireId" }
  }
`,
      'specs/billing.canon',
    );
    expect(p.diagnostics).toEqual([]);
    const checked = checkProgram([{ file: 'specs/billing.canon', ast: p.ast! }]);
    const area = checked.program.areas.get('billing')!;
    const camelRec = area.types.get('CamelRec')!.semType;
    const customRec = area.types.get('CustomRec')!.semType;
    const areaMeta = resolveAreaAppCodec(area, { field_case: 'camel' }, 'typescript', checked.program, {
      runtime_roots: [],
      areas: {},
      imports: {},
    });
    const gctx = createGlueCodecContext({ area, program: checked.program, areaMeta });

    expect(gctx.resolveFieldName('unit_price', camelRec)).toBe('unitPrice');
    expect(gctx.resolveFieldName('raw_id', customRec)).toBe('customWireId');
    expect(gctx.resolveFieldName('unit_price', customRec)).toBe('unit_price');

    const camelShape = tsEqShapeLiteral(camelRec, undefined, gctx.resolveFieldName);
    expect(camelShape).toContain('"unitPrice": "dec"');
    expect(camelShape).toContain('"tagSet": "set"');
    expect(camelShape).not.toContain('"unit_price"');

    const customShape = tsEqShapeLiteral(customRec, undefined, gctx.resolveFieldName);
    expect(customShape).toContain('"customWireId": null');
    expect(customShape).toContain('"unit_price": "dec"');
  });

  test('canonValueToWire / wireToCanonValue match extern-codec-plan for hex/base64/base64url Bytes', () => {
    const p = parse(`canon 1.0\narea bin\n\npub rule noop() -> Bool\n  because "Noop."\n= true\n`, 'specs/bin.canon');
    const checked = checkProgram([{ file: 'specs/bin.canon', ast: p.ast! }]);
    const area = checked.program.areas.get('bin')!;
    const bytesType = { kind: 'bytes' as const };
    const sample = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0xfb]);

    for (const enc of ['hex', 'base64', 'base64url'] as const) {
      const opts = { bytes_encoding: enc };
      const meta = resolveAreaAppCodec(area, opts, 'typescript', checked.program, { runtime_roots: [], areas: {}, imports: {} });
      const planned = applyExternCodecPlanToValue(sample, planExternCodecNode(bytesType, meta), 'to_extern', 'standalone_glue');
      const wire = canonValueToWire({ kind: 'bytes', value: sample }, bytesType, opts, area, checked.program, meta);
      expect(wire).toBe(planned);
      const back = wireToCanonValue(wire, bytesType, opts, area, checked.program, false, meta);
      expect(back).toEqual({ kind: 'bytes', value: sample });
    }
  });

  test('end-to-end IDEM_CONFLICT under field_case = "camel" with per-record renamed idempotency field', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-central-idem-'));
    try {
      writeFiles(tmp, {
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codec]
field_case = "camel"

[codegen.ts]
features = ["app", "port"]
out_dir = "src/gen"
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules"]
`,
        'specs/models.canon': `
canon 1.0
area models

pub record RenamedReq {
  idempotency_key: String,
  prompt_body: String
}
  codec with {
    fields: { idempotency_key: "customKey" }
  }

pub port RenamedPort
  because "Idempotent port with renamed key field." ["RP-01"]
{
  @idempotent
  op send(req: RenamedReq) -> Result<String, String>
    because "Uses customKey wire field for idempotency." ["RP-02"]
}
`,
      });
      const cg = spawnSync(process.execPath, [CLI_BIN, 'codegen', '--target', 'ts'], { cwd: tmp, encoding: 'utf8', timeout: 60_000 });
      expect(cg.status, cg.stdout + cg.stderr).toBe(0);
      const portCode = readFileSync(join(tmp, 'src/gen/models.ports.canon.ts'), 'utf8');
      expect(portCode).toContain('req.customKey');

      const res = spawnSync(process.execPath, [CLI_BIN, 'test', '--area', 'models', '--json'], {
        cwd: tmp,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(res.status, res.stdout + res.stderr).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        readonly diagnostics: readonly unknown[];
        readonly portResults: readonly { readonly ok: boolean; readonly schedulesPassed: readonly string[] }[];
      };
      expect(parsed.diagnostics).toEqual([]);
      expect(parsed.portResults[0]!.ok).toBe(true);
      expect(parsed.portResults[0]!.schedulesPassed).toContain('duplicate_delivery');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
