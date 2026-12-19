import assert from "node:assert/strict";
import test from "node:test";
import { withUsageRecorder } from '@suzu-memory/usage-ledger';

import {
  MemoryRepository,
  openMemoryDatabase,
} from "@suzu-memory/core";

import {
  buildPreferenceCounterMatchSnapshot,
  evaluatePreferenceCounterEvidence,
} from "../src/index.mjs";

const policy = Object.freeze({
  version: "preference-counter-test-v1",
  signalWeights: {
    active_choice: 1,
    repeated_behavior: 0.7,
    active_sharing: 0.6,
    counter_behavior: 1,
  },
  opportunityCostMultipliers: {
    none: 1,
    low: 1,
    medium: 1.2,
    high: 1.5,
    unknown: 1,
  },
  minimumConfidence: 0.6,
  minimumStableSupportScore: 2,
  minimumStableIndependentSupport: 2,
  minimumStableDistinctDays: 2,
  minimumStableDistinctContexts: 2,
  minimumChoiceEvidenceForStable: 1,
  minimumSelectionEvidence: 1,
  minimumSelectionContexts: 1,
  minimumToleranceEvidence: 1,
  minimumToleranceContexts: 1,
  maximumContributionPerDay: 2,
  maximumOppositionRatio: 0.5,
});

function setup({
  canonicalKey = "user:preference:puzzle-games",
  objectLabel = "解谜游戏",
  currentScope = { kind: "category", label: "解谜游戏", context: "" },
  currentValidFrom = "2026-07-10T00:00:00.000Z",
  evidenceContent = "用户明确说现在不喜欢解谜游戏。",
  sourceContent = "我现在不喜欢解谜游戏了。",
  evidenceAt = "2026-07-20T12:00:00.000Z",
} = {}) {
  const database = openMemoryDatabase(":memory:");
  const repository = new MemoryRepository(database);
  const current = repository.upsertMemory({
    id: "current-preference",
    agentId: "agent-test",
    kind: "preference",
    layer: "semantic",
    content: `用户当前喜欢${objectLabel}。`,
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey,
    stateFamily: "preference",
    statePhase: "active",
    reality: "real",
    evidenceMode: "explicit",
    temporalState: "current",
    knownAt: currentValidFrom,
    validFrom: currentValidFrom,
    status: "active",
    metadata: {
      preferenceStateLevel: "direct_preference",
      preferenceScope: currentScope,
      preferenceScopeLabel: currentScope.label || objectLabel,
    },
  });
  const source = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: "counter-source",
    occurredAt: evidenceAt,
    knownAt: evidenceAt,
    speaker: "User",
    content: sourceContent,
  });
  const evidence = repository.upsertMemory({
    id: "counter-memory",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: evidenceContent,
    subjectRole: "user",
    subjectKey: "user",
    reality: "real",
    evidenceMode: "explicit",
    temporalState: "current",
    eventStart: evidenceAt,
    knownAt: evidenceAt,
    actorRoles: [
      { role: "speaker", actorRole: "user", actorKey: "user", isPrimary: true },
      { role: "experiencer", actorRole: "user", actorKey: "user" },
      { role: "preference_holder", actorRole: "user", actorKey: "user" },
    ],
  });
  repository.linkSource(evidence.id, source.id, "evidence", {
    authority: "subject_firsthand",
    sourceTrust: 0.95,
    evidenceStrength: 1,
    provenance: "test",
  });
  return { database, repository, current, evidence, source, canonicalKey, objectLabel };
}

async function mergeCounter(fixture, options = {}) {
  const {
    targetMatch = 'exact', matchedLabel = fixture.objectLabel, expressionType = 'dislikes',
    directness = 'explicit_self_statement', behavior, stateTime = 'current', scopeKind = 'category',
    scopeLabel = fixture.objectLabel, contextLabel = '', revisionCue = 'none',
  } = options;
  const oppositional = expressionType==='dislikes' || behavior?.behaviorType==='avoidance';
  const qualification = oppositional?'unresolved':'excluded';
  const observation = fixture.repository.recordStateEvidenceObservation({
    agentId:'agent-test',stateFamily:'preference',subjectRole:'user',subjectKey:'user',canonicalKey:fixture.canonicalKey,
    memoryId:fixture.evidence.id,sourceIds:[fixture.source.id],evidenceGroupId:'counter-evidence',
    signal:expressionType==='dislikes'?'explicit_rejection':'counter_behavior',qualification,
    claimedDirection:oppositional?'opposition':'neutral',effectiveDirection:'neutral',confidence:0.94,
    origin:'imported',payloadSchemaVersion:'historical-counter-evidence',
    excludedReason:stateTime==='historical'?'explicit-expression-is-historical':qualification==='unresolved'?'counter-match-required':'historic-or-context-limited',
    payload:{objectGrounding:{targetMatch,matchedLabel},explicitExpression:{expressionType,directness},behaviorConditions:behavior,
      timeScope:{stateTime,scopeKind,scopeLabel,contextLabel,revisionCue}},
  });
  return {observations:[observation]};
}

for (const failure of ['provider', 'persistence']) test(`counter matching records each receipt before ${failure} failure and recovery`, async t => {
  const f = setup();
  t.after(() => f.database.close());
  const merged = await mergeCounter(f);
  const charges = [];
  let calls = 0;
  const record = f.repository.recordStateAnalysisRun.bind(f.repository);
  if (failure === 'persistence') f.repository.recordStateAnalysisRun = () => { throw new Error('counter storage failure'); };
  const run = () => withUsageRecorder(charge => charges.push(charge), () => evaluatePreferenceCounterEvidence({
    repository: f.repository, agentId: 'agent-test', subjectRole: 'user', subjectKey: 'user',
    canonicalKey: f.canonicalKey, objectLabel: f.objectLabel, observationIds: [merged.observations[0].id],
    usageLedgerPath: 'counter-owner-unused.jsonl', generator: async () => {
      const receipt = { model: 'fixture', requestId: `counter-${++calls}`, usage: { prompt_tokens: 7 } };
      if (failure === 'provider' && calls === 1) throw Object.assign(new Error('counter provider failure'), receipt);
      return { ...receipt, output: { analyses: [{ observationId: merged.observations[0].id,
        memoryId: f.evidence.id, sourceIds: [f.source.id], relation: 'same_scope_conflict', scopeOverlap: 'exact',
        temporalRelation: 'overlaps_current', confidence: 0.9, rationale: 'The source explicitly changes this preference.' }] } };
    } }));
  if (failure === 'persistence') await assert.rejects(run, /counter storage failure/);
  else assert.equal((await run()).status, 'incomplete');
  assert.deepEqual(charges.map(charge => charge.requestId), ['counter-1']);
  f.repository.recordStateAnalysisRun = record;
  assert.equal((await run()).status, 'matched');
  assert.deepEqual(charges.map(charge => charge.requestId), ['counter-1', 'counter-2']);
  assert.equal(charges.reduce((sum, charge) => sum + charge.usage.prompt_tokens, 0), 14);
});

test('counter matching accepts every supplied observation above forty and honors an explicit zero budget before generation', async t => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const observationIds = Array.from({ length: 41 }, (_, index) => {
    const memory = fixture.repository.upsertMemory({ id: `opposition-${index}`, agentId: 'agent-test', kind: 'event',
      layer: 'episodic', content: 'I no longer like puzzle games.', subjectRole: 'user', subjectKey: 'user',
      reality: 'real', evidenceMode: 'explicit', temporalState: 'current' });
    fixture.repository.linkSource(memory.id, fixture.source.id, 'evidence');
    return fixture.repository.recordStateEvidenceObservation({
      agentId: 'agent-test', stateFamily: 'preference', subjectRole: 'user', subjectKey: 'user', canonicalKey: fixture.canonicalKey,
      memoryId: memory.id, evidenceGroupId: `evidence-${index}`, signal: 'explicit_dislike', claimedDirection: 'opposition',
      effectiveDirection: 'neutral', qualification: 'unresolved', origin: 'manual', confidence: 0.9,
      payloadSchemaVersion: 'preference-merged-evidence-v1', excludedReason: 'counter-match-required', sourceIds: [fixture.source.id],
      observedAt: fixture.source.known_at,
    }).id;
  });
  let calls = 0;
  const options = { repository: fixture.repository, agentId: 'agent-test', subjectRole: 'user', subjectKey: 'user',
    canonicalKey: fixture.canonicalKey, objectLabel: fixture.objectLabel, observationIds,
    snapshotOptions: { maxCandidates: 41, maxSnapshotChars: 250000 }, generator: async request => {
      calls += 1;
      const snapshot = JSON.parse(request.input);
      assert.equal(request.input, JSON.stringify(snapshot));
      assert.equal(request.schema.properties.analyses.maxItems, 41);
      assert.equal(snapshot.candidates.length, 41);
      return { output: { analyses: snapshot.candidates.map(candidate => ({ observationId: candidate.observationId,
        memoryId: candidate.memoryId, sourceIds: candidate.sourceIds, relation: 'same_scope_conflict', scopeOverlap: 'exact',
        temporalRelation: 'overlaps_current', confidence: 0.9, rationale: 'An explicit change of preference within the current scope.' })) }, model: 'fixture' };
    } };
  const blocked = await evaluatePreferenceCounterEvidence({ ...options, maximumAnalyses: 0 });
  assert.equal(calls, 0);
  assert.equal(blocked.run.status, 'failed');
  assert.match(blocked.run.error_message, /maximumAnalyses/);
  const result = await evaluatePreferenceCounterEvidence(options);
  assert.equal(result.status, 'matched', result.reason);
  assert.equal(result.observations.length, 41);
  assert.equal(calls, 1);
});

test("defers new opposition while a current preference exists and activates only an exact current conflict", async () => {
  const fixture = setup();
  const merged = await mergeCounter(fixture);
  assert.equal(merged.observations[0].qualification, "unresolved");
  assert.equal(merged.observations[0].effective_direction, "neutral");
  assert.equal(merged.observations[0].excluded_reason, "counter-match-required");

  const result = await evaluatePreferenceCounterEvidence({
    repository: fixture.repository,
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: fixture.canonicalKey,
    objectLabel: fixture.objectLabel,
    observationIds: [merged.observations[0].id],
    generator: async () => ({
      output: { analyses: [{
        observationId: merged.observations[0].id,
        memoryId: fixture.evidence.id,
        sourceIds: [fixture.source.id],
        relation: "same_scope_conflict",
        scopeOverlap: "exact",
        temporalRelation: "overlaps_current",
        confidence: 0.93,
        rationale: "当前明确表达与当前同范围偏好相反",
      }] },
      model: "counter-test",
      metadata: { provider: "test" },
    }),
  });
  assert.equal(result.status, "matched");
  assert.equal(result.observations[0].qualification, "qualified");
  assert.equal(result.observations[0].effective_direction, "opposition");
  assert.equal(result.observations[0].payload.counterMatch.currentStateId, fixture.current.id);
  assert.equal(
    fixture.repository.getStateEvidenceObservation("agent-test", merged.observations[0].id).lifecycle,
    "superseded",
  );
  fixture.database.close();
});

test("keeps a disliked fish subcategory as a local exception instead of challenging the broad state", async () => {
  const fixture = setup({
    canonicalKey: "user:preference:fish",
    objectLabel: "鱼类食物",
    currentScope: { kind: "category", label: "鱼类食物", context: "" },
    evidenceContent: "用户表示不喜欢清蒸鲫鱼。",
    sourceContent: "我不喜欢清蒸鲫鱼。",
  });
  const merged = await mergeCounter(fixture, {
    targetMatch: "subcategory",
    matchedLabel: "清蒸鲫鱼",
    scopeKind: "subcategory",
    scopeLabel: "清蒸鲫鱼",
  });
  const result = await evaluatePreferenceCounterEvidence({
    repository: fixture.repository,
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: fixture.canonicalKey,
    objectLabel: fixture.objectLabel,
    observationIds: [merged.observations[0].id],
    generator: async () => ({ output: { analyses: [{
      observationId: merged.observations[0].id,
      memoryId: fixture.evidence.id,
      sourceIds: [fixture.source.id],
      relation: "subcategory_exception",
      scopeOverlap: "subset",
      temporalRelation: "overlaps_current",
      confidence: 0.96,
      rationale: "只否定鱼类中的一个具体菜品",
    }] } }),
  });
  assert.equal(result.status, "matched");
  assert.equal(result.observations[0].qualification, "excluded");
  assert.equal(result.observations[0].effective_direction, "neutral");
  assert.equal(result.observations[0].excluded_reason, "counter-subcategory_exception");
  fixture.database.close();
});

test("keeps temporary inability to play as a condition rather than preference opposition", async () => {
  const fixture = setup({
    evidenceContent: "用户今天头疼，所以没有玩解谜游戏。",
    sourceContent: "今天头疼，不玩解谜了。",
  });
  const merged = await mergeCounter(fixture, {
    expressionType: null,
    behavior: {
      behaviorType: "avoidance",
      agency: "self_initiated",
      constraint: "none",
      alternatives: "available",
      instrumentalGoal: "none",
      opportunityCost: "low",
      canDecline: "yes",
    },
    scopeKind: "context_only",
    contextLabel: "身体不适",
  });
  const result = await evaluatePreferenceCounterEvidence({
    repository: fixture.repository,
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: fixture.canonicalKey,
    objectLabel: fixture.objectLabel,
    observationIds: [merged.observations[0].id],
    generator: async () => ({ output: { analyses: [{
      observationId: merged.observations[0].id,
      memoryId: fixture.evidence.id,
      sourceIds: [fixture.source.id],
      relation: "temporary_condition",
      scopeOverlap: "partial",
      temporalRelation: "overlaps_current",
      confidence: 0.91,
      rationale: "本次没有参与由临时身体状态解释",
    }] } }),
  });
  assert.equal(result.observations[0].qualification, "excluded");
  assert.equal(result.observations[0].excluded_reason, "counter-temporary_condition");
  assert.equal(result.observations[0].effective_direction, "neutral");
  fixture.database.close();
});

test("historical explicit rejection is stopped before counter matching", async () => {
  const fixture = setup({
    evidenceContent: "用户回忆小时候不喜欢解谜游戏。",
    sourceContent: "我小时候其实不喜欢解谜游戏。",
    evidenceAt: "2026-07-20T12:00:00.000Z",
  });
  const merged = await mergeCounter(fixture, { stateTime: "historical" });
  assert.equal(merged.observations[0].qualification, "unresolved");
  assert.equal(merged.observations[0].effective_direction, "neutral");
  assert.equal(merged.observations[0].excluded_reason, "explicit-expression-is-historical");
  assert.equal(
    fixture.repository.getStateEvidenceObservation("another-agent", merged.observations[0].id),
    null,
  );
  fixture.database.close();
});

test("refuses an exact conflict claim when the stored current scope is unknown", async () => {
  const fixture = setup({ currentScope: {} });
  const merged = await mergeCounter(fixture);
  const result = await evaluatePreferenceCounterEvidence({
    repository: fixture.repository,
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: fixture.canonicalKey,
    objectLabel: fixture.objectLabel,
    observationIds: [merged.observations[0].id],
    generator: async () => ({ output: { analyses: [{
      observationId: merged.observations[0].id,
      memoryId: fixture.evidence.id,
      sourceIds: [fixture.source.id],
      relation: "same_scope_conflict",
      scopeOverlap: "exact",
      temporalRelation: "overlaps_current",
      confidence: 0.99,
      rationale: "模型声称同范围",
    }] } }),
  });
  assert.equal(result.status, "incomplete");
  assert.equal(result.run.status, "rejected");
  assert.match(result.rejected[0].error, /scope is unknown/u);
  const unchanged = fixture.repository.getStateEvidenceObservation(
    "agent-test",
    merged.observations[0].id,
  );
  assert.equal(unchanged.lifecycle, "current");
  assert.equal(unchanged.qualification, "unresolved");
  fixture.database.close();
});

test("preference counter snapshot preserves complete >1200-char texts within aggregate budget and throws explicitly on overflow", async (t) => {
  const longCurrent = `程砚当前喜欢解谜游戏。${"在青港和沈柚一起解谜的长期记录。".repeat(75)}末尾条件：仅限非熬夜时段。`;
  const longMemory = `程砚提到最近不想玩解谜游戏。${"因为北极星项目上线前连续加班。".repeat(75)}末尾结论：只是临时太累。`;
  const longSource = `铃音，这周先不玩解谜游戏了。${"北极星项目排期太满，下周空下来再玩。".repeat(80)}原话结尾：并不是讨厌解谜。`;
  assert.ok(longCurrent.length > 1_000);
  assert.ok(longMemory.length > 900);
  assert.ok(longSource.length > 1_200);

  const fixture = setup({
    evidenceContent: longMemory,
    sourceContent: longSource,
  });
  t.after(() => fixture.database.close());
  fixture.repository.editMemoryManually({
    agentId: "agent-test",
    memoryId: fixture.current.id,
    patch: { content: longCurrent },
  });
  const merged = await mergeCounter(fixture);

  const built = buildPreferenceCounterMatchSnapshot({
    repository: fixture.repository,
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: fixture.canonicalKey,
    objectLabel: fixture.objectLabel,
    observationIds: [merged.observations[0].id],
  });
  assert.equal(built.status, "ready");
  assert.equal(built.snapshot.inputPolicy.silentlyTruncated, false);
  assert.equal(built.snapshot.currentState.content, longCurrent);
  assert.equal(built.snapshot.candidates[0].memory.content, longMemory);
  assert.equal(built.snapshot.candidates[0].sources[0].content, longSource);

  const baseArgs = {
    repository: fixture.repository,
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: fixture.canonicalKey,
    objectLabel: fixture.objectLabel,
    observationIds: [merged.observations[0].id],
  };
  assert.throws(
    () => buildPreferenceCounterMatchSnapshot({ ...baseArgs, maxCurrentStateContentChars: 1_000 }),
    /Current state .* complete 1000-character budget/u,
  );
  assert.throws(
    () => buildPreferenceCounterMatchSnapshot({ ...baseArgs, maxMemoryContentChars: 900 }),
    /Memory .* complete 900-character budget/u,
  );
  assert.throws(
    () => buildPreferenceCounterMatchSnapshot({ ...baseArgs, maxSourceContentChars: 1_200 }),
    /Source .* complete 1200-character budget/u,
  );
  assert.throws(
    () => buildPreferenceCounterMatchSnapshot({ ...baseArgs, maxSnapshotChars: 4_000 }),
    /Preference counter snapshot exceeds the complete 4000-character budget/u,
  );
});
