/**
 * Direct target-independent JSON Schema Draft 2020-12 emitter (`--target json-schema`).
 */

import { resolveAreaAppCodec } from '../../core/app-codec.ts';
import {
  DEFAULT_CODEC_CONFIG,
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveWireFieldName,
  type CodecOptions,
} from '../../core/config-codec.ts';
import type { CanonEmitter, EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type AreaEnv, type ProgramEnv } from '../../core/env.ts';
import { resolveWirePlan } from '../../core/ir/wire-plan/index.ts';
import type { JsonSchemaStrictMode } from '../canon_targets.types.canon.ts';
import { lowerTypeToJsonSchema, type JsonSchemaEmitContext } from './types.ts';
import { additionalPropertiesForCodec, isFieldRequired, withCodec } from './types-wire.ts';

function resolveJsonSchemaOptions(
  area: AreaEnv,
  options?: Readonly<Record<string, unknown>>,
): {
  readonly manifestCodec: CodecOptions;
  readonly codec: CodecOptions;
  readonly mode: JsonSchemaStrictMode;
  readonly explicitCyclic: boolean;
} {
  const manifestCodec = (options?.codec as CodecOptions | undefined) ?? DEFAULT_CODEC_CONFIG;
  const areaCodecClause = area.header.clauses.find(c => c.kind === 'codec');
  const areaRaw = parseAstCodecOpts(extractRawCodecOpts(areaCodecClause));
  const codec = mergeCodecOptions(manifestCodec, areaRaw);
  const codegenOpts = (typeof options?.codegen === 'object' && options.codegen !== null ? options.codegen : {}) as Record<string, unknown>;
  const rawMode =
    (options?.json_schema as string | undefined) ??
    (codegenOpts.json_schema as string | undefined) ??
    areaRaw.json_schema ??
    manifestCodec.json_schema;
  const rawRec =
    (options?.json_schema_recursion as string | undefined) ??
    (codegenOpts.json_schema_recursion as string | undefined) ??
    areaRaw.json_schema_recursion ??
    manifestCodec.json_schema_recursion;
  return {
    manifestCodec,
    codec,
    mode: rawMode === 'strict' ? 'js_mode_strict' : 'js_mode_best_effort',
    explicitCyclic: rawRec === 'cyclic_ref',
  };
}

/** Generates a Draft 2020-12 JSON Schema document for a single Canon area. */
export function generateJsonSchemaForArea(
  area: AreaEnv,
  program: ProgramEnv,
  options?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const { manifestCodec, mode, explicitCyclic } = resolveJsonSchemaOptions(area, options);
  const wirePlan = resolveWirePlan(area, program, manifestCodec, 'json-schema');
  const wireEdges = new Map((wirePlan.edges ?? []).map(edge => [edge.symbol, edge]));
  const meta = resolveAreaAppCodec(area, manifestCodec, 'json-schema', program);
  const defs: Record<string, Record<string, unknown>> = {};
  const ctx: JsonSchemaEmitContext = {
    area,
    program,
    areaCodec: meta.areaCodec,
    codec: meta.areaCodec,
    wirePlan,
    wireEdges,
    meta,
    mode,
    explicitCyclic,
    defs,
    emittedDefs: new Set(),
    visiting: new Set(),
    defNameByKey: new Map(),
    defOwnerByName: new Map([...area.types.keys()].map(n => [n, area.areaName])),
  };
  if (area.views !== undefined) {
    for (const [viewName, viewInfo] of area.views) {
      if (viewInfo.area !== area.areaName || !viewInfo.isPub || ctx.emittedDefs.has(viewName)) continue;
      const viewCodec = mergeCodecOptions(ctx.areaCodec, parseAstCodecOpts(viewInfo.decl.codecOpts));
      const viewCtx = withCodec(ctx, viewCodec);
      const wireAliases = new Map<string, string>();
      for (const cl of viewInfo.decl.clauses) {
        if (cl.kind === 'keep' && cl.wireAlias !== undefined) {
          wireAliases.set(cl.field.name, cl.wireAlias.name);
        }
      }
      const properties: Record<string, Record<string, unknown>> = {};
      const required: string[] = [];
      for (const [fn, ft] of viewInfo.outputFields) {
        const wk = wireAliases.get(fn) ?? resolveWireFieldName(fn, viewCodec);
        properties[wk] = lowerTypeToJsonSchema(ft, viewCtx);
        if (isFieldRequired(fn, wk, ft, viewCodec)) required.push(wk);
      }
      const schema: Record<string, unknown> = {
        type: 'object',
        properties,
        additionalProperties: additionalPropertiesForCodec(viewCodec),
      };
      if (required.length > 0) schema.required = required;
      ctx.defs[viewName] = schema;
      ctx.emittedDefs.add(viewName);
    }
  }
  for (const [name, td] of area.types) {
    if (td.area !== area.areaName) continue;
    if (td.decl.kind === 'ViewDecl') continue;
    if (td.semType.kind === 'atom' || td.semType.kind === 'entity') continue;
    if (ctx.emittedDefs.has(name)) continue;
    const refOrInline = lowerTypeToJsonSchema(td.semType, ctx);
    if (!('$ref' in refOrInline) && !ctx.emittedDefs.has(name)) {
      ctx.defs[name] = refOrInline;
      ctx.emittedDefs.add(name);
    }
  }
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `${area.areaName}.schema.json`,
    title: area.areaName,
    $defs: defs,
  };
}

/** Built-in Canon emitter producing Draft 2020-12 JSON Schema files (`--target json-schema`). */
export const jsonSchemaEmitter: CanonEmitter = {
  id: 'json-schema',
  aliases: ['jsonschema'],
  description: 'Direct target-independent JSON Schema Draft 2020-12 emitter',
  emitProgram: (program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] => {
    const codegenOpts = (typeof options?.codegen === 'object' && options.codegen !== null ? options.codegen : {}) as Record<
      string,
      unknown
    >;
    const defaultDir =
      typeof codegenOpts.out_dir === 'string'
        ? codegenOpts.out_dir
        : typeof options?.defaultOutDir === 'string'
          ? options.defaultOutDir
          : '';
    const areasMap = (typeof codegenOpts.areas === 'object' && codegenOpts.areas !== null ? codegenOpts.areas : {}) as Record<
      string,
      string
    >;
    return program.areaOrder
      .filter(area => !isExternalArea(area))
      .map(area => {
        const dir = (Object.hasOwn(areasMap, area.areaName) ? areasMap[area.areaName]! : defaultDir)
          .replace(/\\/g, '/')
          .replace(/\/+$/g, '');
        const doc = generateJsonSchemaForArea(area, program, options);
        const file = `${area.areaName}.schema.json`;
        return { path: dir.length > 0 ? `${dir}/${file}` : file, content: `${JSON.stringify(doc, null, 2)}\n` };
      });
  },
};
