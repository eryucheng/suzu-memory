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

export { canonicalJsonValue, canonicalJson, canonicalHash } from "./canonical-hash.mjs";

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

export function normalizeEvidenceSource(row) {
  if (!row) return null;
  return {
    ...normalizeSource(row),
    source_trust: Number(row.source_trust),
    evidence_strength: Number(row.evidence_strength),
    evidenceMetadata: parseJson(row.link_metadata_json, {}),
  };
}

export function normalizeStructureProposal(row) {
  if (!row) return null;
  return {
    ...row,
    operation: clean(row.operation) || "create",
    targetMemoryId: clean(row.target_memory_id),
    memberIds: parseJson(row.member_ids_json, []),
    actorRoles: parseJson(row.actor_roles_json, []),
    confidence: Number(row.confidence),
    metadata: parseJson(row.metadata_json, {}),
  };
}

export function normalizeRelationProposal(row, evidence = []) {
  if (!row) return null;
  return {
    ...row,
    weight: Number(row.weight),
    confidence: Number(row.confidence),
    metadata: parseJson(row.metadata_json, {}),
    evidence: evidence.map((item) => ({
      ...normalizeSource(item),
      endpointCoverage: item.endpoint_coverage,
    })),
  };
}

export function nodeSnapshot(node) {
  if (!node) return {};
  const { metadata_json: _metadataJson, ...snapshot } = node;
  return snapshot;
}

export function normalizeInputEvent(row) {
  if (!row) return null;
  return {
    ...row,
    protocol_version: Number(row.protocol_version),
    participants: parseJson(row.participants_json, []),
    content: parseJson(row.content_json, {}),
    source: parseJson(row.source_json, {}),
    metadata: parseJson(row.metadata_json, {}),
  };
}

export function normalizeInputEventRevision(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.metadata_json, {}),
  };
}

export function normalizeTimeWindow(windowStart = "", windowEnd = "") {
  const rawStart = clean(windowStart);
  const rawEnd = clean(windowEnd);
  if (rawStart && !validTimestamp(rawStart)) throw new Error("windowStart is not a valid timestamp.");
  if (rawEnd && !validTimestamp(rawEnd)) throw new Error("windowEnd is not a valid timestamp.");
  const start = rawStart ? new Date(rawStart).toISOString() : "";
  const end = rawEnd ? new Date(rawEnd).toISOString() : "";
  if (start && end && start >= end) throw new Error("windowStart must be before windowEnd.");
  return { start, end };
}

export function sameNumericValue(left, right) {
  return Math.abs(Number(left) - Number(right)) <= 1e-12;
}

export function normalizeRecallReactivationState(row) {
  if (!row) return null;
  return {
    ...row,
    value: Number(row.value),
    activation_count: Number(row.activation_count),
  };
}
