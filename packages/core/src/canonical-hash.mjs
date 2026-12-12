import { createHash } from 'node:crypto';

export function canonicalJsonValue(value) {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, canonicalJsonValue(value[key])]),
  );
}

export function canonicalJson(value, fallback) {
  return JSON.stringify(canonicalJsonValue(value ?? fallback));
}

export function canonicalHash(value) {
  return createHash('sha256').update(canonicalJson(value, {})).digest('hex');
}
