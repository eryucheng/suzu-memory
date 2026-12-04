import { createHash } from 'node:crypto';

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalValue(value[key])]));
}

export function canonicalHash(value) {
  return createHash('sha256').update(JSON.stringify(canonicalValue(value))).digest('hex');
}
