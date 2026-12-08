import { resolveWireFieldName } from '../../src/core/config-codec.ts';

export interface WireFieldSpecInput {
  readonly fieldCase: 'preserve' | 'camel';
  readonly overrideName?: string;
}

/**
 * Real implementation bound by `canon_core::resolve_wire_field` with
 * `CodecOptions` (`field_case: "camel"`, `option: "undefined"`).
 */
export function resolveWireFieldCamel(canonField: string, spec: WireFieldSpecInput): string {
  return resolveWireFieldName(canonField, {
    field_case: spec.fieldCase,
    ...(spec.overrideName !== undefined ? { fields: { [canonField]: spec.overrideName } } : {}),
  });
}
