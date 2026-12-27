/**
 * Minimal Draft 2020-12 JSON Schema subset validator & canonical JSON serializer
 * for `examples/polyglot-matrix/run-matrix.mjs`.
 */

export function canonicalizeJson(v) {
  if (Array.isArray(v)) return v.map(canonicalizeJson);
  if (v !== null && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonicalizeJson(v[k]);
    return out;
  }
  return v;
}

export function validateJsonSchemaSubset(schema, defs, value, path = '$') {
  if (schema === true || schema === undefined) return [];
  if (schema.$ref) return validateJsonSchemaSubset(defs[schema.$ref.replace('#/$defs/', '')], defs, value, path);
  if (schema.anyOf) {
    return schema.anyOf.some(alt => validateJsonSchemaSubset(alt, defs, value, path).length === 0) ? [] : [`${path}: failed anyOf`];
  }
  if (schema.oneOf) {
    const matches = schema.oneOf.filter(alt => validateJsonSchemaSubset(alt, defs, value, path).length === 0).length;
    return matches === 1 ? [] : [`${path}: failed oneOf (matched ${matches})`];
  }
  if (schema.const !== undefined) return value === schema.const ? [] : [`${path}: expected const ${JSON.stringify(schema.const)}`];
  if (schema.type === 'null') return value === null ? [] : [`${path}: expected null`];
  if (schema.type === 'boolean') return typeof value === 'boolean' ? [] : [`${path}: expected boolean`];
  if (schema.type === 'integer') return Number.isInteger(value) ? [] : [`${path}: expected integer`];
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return [`${path}: expected array`];
    const errs = [];
    if (schema.minItems !== undefined && value.length < schema.minItems) errs.push(`${path}: too few items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errs.push(`${path}: too many items`);
    if (schema.prefixItems) {
      schema.prefixItems.forEach((ps, i) => errs.push(...validateJsonSchemaSubset(ps, defs, value[i], `${path}[${i}]`)));
    }
    return errs;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return [`${path}: expected string`];
    if (schema.enum && !schema.enum.includes(value)) return [`${path}: invalid enum ${value}`];
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return [`${path}: pattern mismatch ${value}`];
    if (schema.minLength !== undefined && value.length < schema.minLength) return [`${path}: too short`];
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return [`${path}: too long`];
    return [];
  }
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${path}: expected object`];
    const errs = [];
    for (const req of schema.required ?? []) if (!(req in value)) errs.push(`${path}.${req}: missing required field`);
    for (const [k, v] of Object.entries(value)) {
      const propSchema = schema.properties?.[k];
      if (propSchema) errs.push(...validateJsonSchemaSubset(propSchema, defs, v, `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k}: unexpected extra property`);
    }
    return errs;
  }
  return [];
}
