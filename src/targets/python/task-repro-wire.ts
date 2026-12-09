import {
  collectBoundSchemaTargets,
  collectExampleBoundSchemaItems,
  extractRawCodecOpts,
  getOrLowerArea,
  mergeCodecOptions,
  parseAstCodecOpts,
  unwrapType,
  type AreaEnv,
  type CanonConfig,
  type CanonValue,
  type CodecOptions,
  type ProgramEnv,
  type SemType,
} from '../../core/index.ts';

function resolveWireField(name: string, opts: CodecOptions): string {
  const renamed = opts.fields?.[name];
  if (renamed !== undefined) return renamed;
  if (opts.field_case === 'camel') return name.replace(/_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
  return name;
}

export function canonValueToPyJsonWire(val: CanonValue, type: SemType, opts: CodecOptions): unknown {
  if (val.kind === 'option') {
    const ut = unwrapType(type);
    return val.value === null ? null : canonValueToPyJsonWire(val.value, ut.kind === 'option' ? ut.elem : type, opts);
  }
  const u = unwrapType(type);
  switch (u.kind) {
    case 'unit': return null;
    case 'bool': case 'string': case 'refined': case 'opaque':
      return val.kind === 'bool' || val.kind === 'string' ? val.value : val.kind === 'opaque_val' ? val.id : null;
    case 'int': return val.kind === 'int' ? { $int: val.value.toString() } : null;
    case 'timestamp': case 'duration':
      return val.kind === 'timestamp' || val.kind === 'duration' ? { $int: val.ticks.toString() } : null;
    case 'enum': case 'lattice': case 'subset':
      return val.kind === 'enum' || val.kind === 'lattice' ? (opts.enum_variants?.[val.member] ?? val.member) : null;
    case 'result':
      return val.kind === 'result'
        ? { ok: val.ok, value: canonValueToPyJsonWire(val.value, val.ok ? u.ok : u.err, opts) }
        : null;
    case 'list': case 'set':
      return val.kind === 'list' || val.kind === 'set' ? val.elements.map((e) => canonValueToPyJsonWire(e, u.elem, opts)) : [];
    case 'tuple':
      return val.kind === 'tuple' ? val.elements.map((e, i) => canonValueToPyJsonWire(e, u.elems[i] ?? { kind: 'unit' }, opts)) : [];
    case 'map':
      return val.kind === 'map'
        ? val.entries.map((e) => [canonValueToPyJsonWire(e.key, u.key, opts), canonValueToPyJsonWire(e.value, u.value, opts)])
        : [];
    case 'record': {
      if (val.kind !== 'record') return {};
      const out: Record<string, unknown> = {};
      for (const [fn, ft] of u.fields) {
        const f = val.fields.find((x) => x.name === fn);
        if (f === undefined) continue;
        if (unwrapType(ft).kind === 'option' && f.value.kind === 'option' && f.value.value === null) {
          const wf = resolveWireField(fn, opts);
          const fOpt = opts.field_options?.[fn] ?? opts.field_options?.[wf] ?? opts.option;
          if (fOpt === 'omit' || fOpt === 'undefined') continue;
        }
        out[resolveWireField(fn, opts)] = canonValueToPyJsonWire(f.value, ft, opts);
      }
      return out;
    }
    case 'union': {
      if (val.kind !== 'union') return {};
      const argTs = u.variants.get(val.variant) ?? [];
      const vc = opts.variants?.[val.variant];
      if (vc !== undefined) {
        const out: Record<string, unknown> = { [vc.tag_field]: vc.tag };
        for (let i = 0; i < val.args.length && i < argTs.length; i++) {
          out[vc.fields?.[i] ?? resolveWireField(`arg${i}`, opts)] = canonValueToPyJsonWire(val.args[i]!, argTs[i]!, opts);
        }
        return out;
      }
      return val.args.length === 0
        ? { kind: val.variant }
        : { kind: val.variant, args: val.args.map((a, i) => canonValueToPyJsonWire(a, argTs[i]!, opts)) };
    }
    default: return null;
  }
}

export function collectPythonSchemaReproSamples(
  irEx: ReturnType<typeof getOrLowerArea>['examples'][number],
  irArea: ReturnType<typeof getOrLowerArea>,
  area: AreaEnv,
  program: ProgramEnv,
  config: CanonConfig,
  fallbackProgram?: ProgramEnv,
): { readonly ok: true; readonly samples: readonly Record<string, unknown>[] } | { readonly ok: false; readonly message: string } {
  const res = collectExampleBoundSchemaItems({ irEx, irArea, area, program });
  if (!res.ok) return res;
  const samples: Record<string, unknown>[] = [];
  for (const item of res.items) {
    for (const target of collectBoundSchemaTargets(item.type, program, fallbackProgram)) {
      const areaCodec = parseAstCodecOpts(extractRawCodecOpts(target.ownerArea.header.clauses.find((c) => c.kind === 'codec')));
      const clauseCodec = parseAstCodecOpts(extractRawCodecOpts(target.clause));
      const codecOpts = mergeCodecOptions(config.codec, areaCodec, clauseCodec);
      samples.push({
        targetName: target.typeName,
        modulePath: target.clause.endpoint.module.value,
        exportName: target.clause.endpoint.exportName.name,
        span: target.clause.span,
        wireVal: canonValueToPyJsonWire(item.val, item.type, codecOpts),
      });
    }
  }
  return { ok: true, samples };
}
