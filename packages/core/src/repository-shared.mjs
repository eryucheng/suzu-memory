import { createHash } from "node:crypto";

export function clean(value) {
  return String(value ?? "").trim();
}

export function nowIso() {
  return new Date().toISOString();
}

export function json(value, fallback) {
  return JSON.stringify(value ?? fallback);
}

export function canonicalJsonValue(value) {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, canonicalJsonValue(value[key])]),
  );
}

export function canonicalJson(value, fallback) {
  return JSON.stringify(canonicalJsonValue(value ?? fallback));
}

export function canonicalHash(value) {
  return createHash("sha256").update(canonicalJson(value, {})).digest("hex");
}

export function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function bounded(value, fallback, minimum = 0, maximum = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, number));
}

export function unitInterval(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw new Error(`${name} must be between 0 and 1.`);
  }
  return number;
}

export function cleanStringList(values) {
  return [...new Set(
    (Array.isArray(values) ? values : []).map(clean).filter(Boolean),
  )];
}

export function stableId(prefix, ...parts) {
  const hash = createHash("sha256")
    .update(parts.map((part) => clean(part)).join("\u001f"))
    .digest("hex")
    .slice(0, 24);
  return `${prefix}-${hash}`;
}

export function normalizeNode(row) {
  if (!row) return null;
  return {
    ...row,
    confidence: Number(row.confidence),
    importance: Number(row.importance),
    metadata: parseJson(row.metadata_json, {}),
  };
}

export function validTimestamp(value) {
  return Number.isFinite(Date.parse(clean(value)));
}

export function normalizeSource(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.metadata_json, {}),
  };
}

export function normalizeEdge(row) {
  if (!row) return null;
  return {
    ...row,
    weight: Number(row.weight),
    confidence: Number(row.confidence),
    metadata: parseJson(row.metadata_json, {}),
  };
}
