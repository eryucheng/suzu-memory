import { isDeepStrictEqual } from 'node:util';

const invalid = message => Object.assign(new Error(message), { code: 'MEMORY_TASK_SCHEMA_INVALID' });

// Check the JSON Schema keywords used by the model requests.
export function validateWireShape(schema, value, path = 'output') {
  const fail = () => { throw invalid(`Memory task output violates its declared schema at ${path}.`); };
  if (schema === false) fail();
  if (schema === true) return;
  if (schema.anyOf && !schema.anyOf.some(branch => {
    try { validateWireShape(branch, value, path); return true; }
    catch (error) { if (error.code === 'MEMORY_TASK_SCHEMA_INVALID') return false; throw error; }
  })) fail();
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (schema.type !== undefined && !types.includes(type) && !(types.includes('integer') && Number.isInteger(value))) fail();
  if (schema.enum && !schema.enum.some(item => isDeepStrictEqual(item, value))) fail();
  if (type === 'object') {
    if ((schema.required || []).some(key => !Object.hasOwn(value, key))) fail();
    for (const [key, child] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties || {}, key)) { if (schema.additionalProperties === false) fail(); }
      else validateWireShape(schema.properties[key], child, `${path}.${key}`);
    }
  } else if (type === 'array') {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) fail();
    if (schema.uniqueItems && value.some((item, index) => value.slice(0, index).some(prior => isDeepStrictEqual(prior, item)))) fail();
    value.forEach((item, index) => validateWireShape(schema.items, item, `${path}[${index}]`));
  } else if (type === 'string') {
    const length = [...value].length;
    if (length < (schema.minLength ?? 0) || length > (schema.maxLength ?? Infinity)
      || (schema.pattern && !new RegExp(schema.pattern, 'u').test(value))) fail();
  } else if (type === 'number') {
    if (!Number.isFinite(value) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) fail();
  }
}
