import type { CanonConfig } from '../../core/config.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { CanonValue, StateReaderHooks } from '../../core/evaluator.ts';
import type { IrArea, IrExample } from '../../core/ir/types.ts';
import {
  collectBoundSchemaTargets,
  collectCalledBindsFnEndpointKeys,
  collectExampleEvaluatedValues,
  collectMatchingSchemaValues,
  exampleUsesBoundSchema,
} from '../../core/runtime.ts';
import type { SemType } from '../../core/types.ts';
import { canonValueToWire, resolveEffectiveCodecOptions, validateAgainstBoundSchema } from './codec-marshal.ts';
import { importBoundExport } from './oracle-loader.ts';
import { resolveTsTargetConfig } from './plugin.ts';

export { exampleUsesBoundSchema };

/** Validates `given`/`let`/`step` bound values of `binds schema` types against their live Zod/Standard Schema exports. */
export async function validateExampleBoundSchemas(params: {
  readonly irEx: IrExample;
  readonly irArea: IrArea;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly workspaceRoot: string;
  readonly callExternalFn?: StateReaderHooks['callExternalFn'];
  readonly fallbackProgram?: ProgramEnv;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
  const { irEx, irArea, area, program, config, workspaceRoot, callExternalFn, fallbackProgram } = params;
  const collected = collectExampleEvaluatedValues(irEx, irArea, area, program, callExternalFn);
  if (!collected.ok) return collected;

  const calledFnEndpoints = collectCalledBindsFnEndpointKeys(irEx, irArea, program, 'typescript');
  const loadedSchemas = new Map<string, unknown>();
  for (const item of collected.values) {
    for (const target of collectBoundSchemaTargets(item.type, program, fallbackProgram, 'typescript')) {
      const endpointKey = `${target.ownerArea.file}::${target.clause.endpoint.module.value}::${target.clause.endpoint.exportName.name}`;
      if (calledFnEndpoints.has(endpointKey)) continue;
      const cacheKey = `${target.ownerArea.areaName}::${target.typeName}`;
      if (!loadedSchemas.has(cacheKey)) {
        const loaded = await importBoundExport(
          target.clause.endpoint,
          target.ownerArea,
          workspaceRoot,
          resolveTsTargetConfig(config).tsconfig,
          'schema',
          target.typeName,
        );
        if (!loaded.ok) return { ok: false, message: loaded.diagnostic.message };
        loadedSchemas.set(cacheKey, loaded.value);
      }
      const matches: { readonly val: CanonValue; readonly type: SemType }[] = [];
      collectMatchingSchemaValues(item.val, item.type, target.ownerArea.areaName, target.typeName, matches);
      if (matches.length === 0) continue;
      const codecOpts = resolveEffectiveCodecOptions(config, target.ownerArea.header, target.clause);
      for (const m of matches) {
        const wireVal = canonValueToWire(m.val, m.type, codecOpts, target.ownerArea, program);
        const chk = await validateAgainstBoundSchema(loadedSchemas.get(cacheKey), wireVal);
        if (!chk.ok) {
          return {
            ok: false,
            message: `Bound schema "${target.clause.endpoint.exportName.name}" for "${target.typeName}" rejected value: ${chk.message}`,
          };
        }
      }
    }
  }

  return { ok: true };
}
