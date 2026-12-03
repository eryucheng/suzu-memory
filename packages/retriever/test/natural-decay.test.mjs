import assert from "node:assert/strict";
import test from "node:test";

import {
  naturalDecayAdjustment,
  normalizeNaturalDecayOptions,
} from "../src/natural-decay.mjs";
import { DEFAULT_RETRIEVAL_OPTIONS } from "../src/retriever.mjs";
import { buildOrdinarySeedCandidates } from "../src/seed-routes.mjs";

const policy = normalizeNaturalDecayOptions({
  enabled: true,
  configurationVersion: "test-natural-decay-v3",
  floor: 0.88,
  scaleDays: 30,
  decayExponent: 0.5,
  maximumScoreReduction: 0.04,
});
const now = new Date("2027-01-01T00:00:00.000Z");

test("natural decay follows a bounded power-law curve with a long tail", () => {
  const at = (recorded_at, relevance) => naturalDecayAdjustment({ recorded_at }, now, policy, relevance);
  const fresh = at("2027-01-01T00:00:00.000Z", 0.5);
  const halfLife = at("2026-10-03T00:00:00.000Z", 0.5);
  const old = at("2020-01-01T00:00:00.000Z", 0.5);
  assert.equal(fresh.value, 1);
  assert.equal(fresh.scoreAdjustment, 0);
  assert.equal(halfLife.retention, 0.5);
  assert.ok(Math.abs(halfLife.value - 0.94) < 1e-12);
  assert.ok(Math.abs(halfLife.scoreAdjustment + 0.03) < 1e-12);
  assert.equal(halfLife.model, "shifted-power-law");
  assert.equal(halfLife.equivalentHalfLifeDays, 90);
  assert.ok(old.value >= 0.88);
  assert.equal(old.scoreAdjustment, -0.04);
  assert.ok(Math.abs(at("2026-10-03T00:00:00.000Z", 0.25).scoreAdjustment + 0.015) < 1e-12);
});

test("natural decay starts when the Agent learned the memory, not when it was stored", () => {
  const node = {
    known_at: "2026-12-31T00:00:00.000Z",
    recorded_at: "2020-01-01T00:00:00.000Z",
  };
  const adjustment = naturalDecayAdjustment(node, now, policy, 0.2);

  assert.equal(adjustment.ageDays, 1);
  assert.equal(adjustment.timeBasis, "known_at");
  assert.equal(adjustment.referenceTime, "2026-12-31T00:00:00.000Z");
  const fallback = naturalDecayAdjustment({ ...node, known_at: "not-a-time" }, now, policy, 0.2);
  assert.equal(fallback.timeBasis, "recorded_at");
  assert.equal(fallback.referenceTime, node.recorded_at);
  assert.ok(fallback.scoreAdjustment < adjustment.scoreAdjustment);
});

test("power-law calibration drops faster early and preserves more long-term access than exponential decay", () => {
  const month = naturalDecayAdjustment({ recorded_at: "2026-12-02" }, now, policy, 0.2);
  const year = naturalDecayAdjustment({ recorded_at: "2026-01-01" }, now, policy, 0.2);
  assert.ok(month.retention < 0.5 ** (30 / 90));
  assert.ok(year.retention > 0.5 ** (365 / 90));
});

test("the configured relevance floor controls the deduction", () => {
  const stronger = normalizeNaturalDecayOptions({ ...policy, floor: 0.76 });
  const node = { recorded_at: "2026-10-03" };
  const regular = naturalDecayAdjustment(node, now, policy, 0.25);
  const doubled = naturalDecayAdjustment(node, now, stronger, 0.25);
  assert.equal(doubled.scoreAdjustment, 2 * regular.scoreAdjustment);
  assert.throws(() => normalizeNaturalDecayOptions({ ...policy, floor: 1 }), /naturalDecay\.floor/);
  assert.throws(() => normalizeNaturalDecayOptions({ ...policy, floor: -0.1 }), /naturalDecay\.floor/);
});

test("natural decay ignores invalid timestamps and can be disabled independently", () => {
  assert.equal(naturalDecayAdjustment({ recorded_at: "not-a-time" }, now, policy, 0.2), null);
  assert.equal(naturalDecayAdjustment(
    { recorded_at: "2026-01-01" }, now, normalizeNaturalDecayOptions({ enabled: false }), 0.2,
  ), null);
});

function event(id, recorded_at, content) {
  return { id, recorded_at, content, kind: "event", status: "active", importance: 0.5 };
}

test("the newer memory wins when both candidates have similar query relevance", () => {
  const input = {
    nodes: [
      event("old", "2026-07-05", "Visited the science museum in summer."),
      event("new", "2026-12-29", "Revisited the museum exhibit last week."),
    ],
    query: "robotics demonstration",
    vectorScores: new Map([["old", 0.72], ["new", 0.70]]),
    options: DEFAULT_RETRIEVAL_OPTIONS,
    now,
  };

  const withoutDecay = buildOrdinarySeedCandidates(input);
  const withDecay = buildOrdinarySeedCandidates({ ...input, naturalDecayPolicy: policy });
  assert.deepEqual(withoutDecay.map(candidate => candidate.node.id), ["old", "new"]);
  assert.deepEqual(withDecay.map(candidate => candidate.node.id), ["new", "old"]);
  assert.ok(withDecay[1].naturalDecay.scoreAdjustment < withDecay[0].naturalDecay.scoreAdjustment);
});

test("strong old text evidence outranks one-day-old chatter with zero or weak relevance", () => {
  const candidates = buildOrdinarySeedCandidates({
    nodes: [
      event("zero", "2026-12-31", "Tournament advice? Thanks for asking!"),
      event("weak", "2026-12-31", "Tournament advice? That sounds fun!"),
      event("old", "2026-05-28", "Tournament advice: put team success first."),
    ],
    query: "tournament advice",
    bm25Scores: new Map([
      ["old", { normalizedScore: 0.0553 / 0.18, bestSearchRank: -5 }],
      ["weak", { normalizedScore: 0.02 / 0.18, bestSearchRank: -1 }],
    ]),
    options: DEFAULT_RETRIEVAL_OPTIONS,
    naturalDecayPolicy: policy,
    now,
  });

  assert.deepEqual(candidates.map(candidate => candidate.node.id), ["old", "weak", "zero"]);
  const [old, weak, zero] = candidates;
  assert.equal(zero.score, zero.routeContributions.prior);
  assert.equal(zero.naturalDecay.scoreAdjustment, 0);
  for (const candidate of [old, weak]) {
    const { prior, bm25, "natural-decay": adjustment } = candidate.routeContributions;
    assert.ok(Math.abs(adjustment + 0.12 * bm25 * (1 - candidate.naturalDecay.retention)) < 1e-12);
    assert.ok(Math.abs(candidate.score - (prior + bm25 + adjustment)) < 1e-12);
    assert.ok(adjustment < 0);
  }
});
