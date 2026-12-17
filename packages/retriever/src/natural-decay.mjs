import {
  ACCESS_DECAY_MODEL,
  calendarAgeDays,
  DEFAULT_MEMORY_TIME_ZONE,
  shiftedPowerLawHalfLifeDays,
  shiftedPowerLawRetention,
  sourceCalendarTimeKnown,
} from "@suzu-memory/core";

function clean(value) {
  return String(value ?? "").trim();
}

function finite(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${label} 必须是有限数字。`);
  return number;
}

function unit(value, label) {
  const number = finite(value, label);
  if (number < 0 || number > 1) throw new Error(`${label} 必须在 0 到 1 之间。`);
  return number;
}

function positive(value, label) {
  const number = finite(value, label);
  if (number <= 0) throw new Error(`${label} 必须大于 0。`);
  return number;
}

export function normalizeNaturalDecayOptions(value) {
  if (!value || value.enabled !== true) {
    return Object.freeze({ enabled: false, configurationVersion: "" });
  }
  const configurationVersion = clean(value.configurationVersion);
  if (!configurationVersion) throw new Error("自然衰退需要明确的 configurationVersion。");
  const floor = unit(value.floor, "naturalDecay.floor");
  if (floor >= 1) throw new Error("naturalDecay.floor 必须小于 1。");
  const scaleDays = positive(value.scaleDays, "naturalDecay.scaleDays");
  const decayExponent = positive(value.decayExponent, "naturalDecay.decayExponent");
  return Object.freeze({
    enabled: true,
    configurationVersion,
    model: ACCESS_DECAY_MODEL,
    floor,
    scaleDays,
    decayExponent,
    equivalentHalfLifeDays: shiftedPowerLawHalfLifeDays({ scaleDays, decayExponent }),
    maximumScoreReduction: unit(
      value.maximumScoreReduction,
      "naturalDecay.maximumScoreReduction",
    ),
  });
}

function bypassedNaturalDecay(policy, bypassReason) {
  return Object.freeze({
    value: 1,
    retention: 1,
    ageDays: null,
    referenceTime: null,
    timeBasis: "none",
    floor: policy.floor,
    model: policy.model,
    scaleDays: policy.scaleDays,
    decayExponent: policy.decayExponent,
    equivalentHalfLifeDays: policy.equivalentHalfLifeDays,
    configurationVersion: policy.configurationVersion,
    scoreAdjustment: 0,
    bypassed: true,
    bypassReason,
  });
}

function ageFromNode(node, now, timeZone) {
  const candidates = [
    ["known_at", node?.known_at],
    ["recorded_at", node?.recorded_at],
  ];
  for (const [timeBasis, value] of candidates) {
    if (!value) continue;
    const computed = calendarAgeDays(value, now, timeZone);
    if (!computed) continue;
    return Object.freeze({
      ageDays: computed.ageDays,
      referenceTime: computed.referenceTime,
      timeBasis,
    });
  }
  return null;
}

export function naturalDecayAdjustment(
  node,
  now,
  policy,
  relevance,
  specificity,
  timeZone = DEFAULT_MEMORY_TIME_ZONE,
) {
  if (!policy?.enabled) return null;
  if (!sourceCalendarTimeKnown(node)) {
    return bypassedNaturalDecay(policy, "unknown-source-time");
  }
  if (now === null) {
    return bypassedNaturalDecay(policy, "unknown-query-time");
  }
  const age = ageFromNode(node, now, timeZone);
  if (!age) return null;
  const retention = shiftedPowerLawRetention(age.ageDays, policy);
  const relevanceRatio = 1 - policy.floor;
  const scoreReduction = specificity ? 0 : Math.min(
    policy.maximumScoreReduction,
    relevanceRatio * relevance * (1 - retention),
  );
  return Object.freeze({
    value: policy.floor + relevanceRatio * retention,
    retention,
    ...age,
    floor: policy.floor,
    model: policy.model,
    scaleDays: policy.scaleDays,
    decayExponent: policy.decayExponent,
    equivalentHalfLifeDays: policy.equivalentHalfLifeDays,
    configurationVersion: policy.configurationVersion,
    scoreAdjustment: scoreReduction === 0 ? 0 : -scoreReduction,
    ...(specificity ? { bypassed: true, bypassReason: "high-specificity-match", specificity } : {}),
  });
}

export function naturalDecayAudit(policy, {
  adjustedCandidateCount = 0,
  bypassedCandidateCount = 0,
} = {}) {
  if (!policy?.enabled) return Object.freeze({ enabled: false });
  return Object.freeze({
    enabled: true,
    configurationVersion: policy.configurationVersion,
    model: policy.model,
    floor: policy.floor,
    scaleDays: policy.scaleDays,
    decayExponent: policy.decayExponent,
    equivalentHalfLifeDays: policy.equivalentHalfLifeDays,
    maximumScoreReduction: policy.maximumScoreReduction,
    adjustedCandidateCount: Math.max(0, Math.trunc(Number(adjustedCandidateCount) || 0)),
    bypassedCandidateCount: Math.max(0, Math.trunc(Number(bypassedCandidateCount) || 0)),
  });
}
