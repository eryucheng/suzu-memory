import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  MemoryRepository,
  materializeStateEvidenceMemory,
  openMemoryDatabase,
} from "../src/index.mjs";
import { stateEvidenceMayRestore } from "../src/state-evidence-memory.mjs";

function setup() {
  const database = openMemoryDatabase(":memory:");
  return { database, repository: new MemoryRepository(database) };
}

function evidenceMemory(repository, {
  agentId = "agent-test",
  id = "choice-puzzle",
  externalId = `source-${id}`,
  content = "用户在空闲时间主动选择了解谜游戏。",
  sourceContent = "我今晚还是想玩解谜游戏。",
  occurredAt = "2026-07-10T12:00:00.000Z",
} = {}) {
  const source = repository.upsertSource({
    agentId,
    sourceKind: "conversation",
    externalId,
    occurredAt,
    speaker: "User",
    content: sourceContent,
  });
  const memory = repository.upsertMemory({
    id,
    agentId,
    kind: "event",
    layer: "episodic",
    content,
    subjectRole: "user",
    subjectKey: "user",
    reality: "real",
    evidenceMode: "observed",
    temporalState: "historical",
    eventStart: occurredAt,
    knownAt: occurredAt,
  });
  repository.linkSource(memory.id, source.id, "evidence", {
    authority: "subject_firsthand",
    sourceTrust: 0.95,
    evidenceStrength: 1,
    provenance: "test",
  });
  return { memory, source };
}

function analysisRun(repository, evidence, overrides = {}) {
  return repository.recordStateAnalysisRun({
    id: "analysis-preference-1",
    agentId: "agent-test",
    batchId: "preference-batch-1",
    stateFamily: "preference",
    analyzerRole: "behavior-conditions",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    provider: "test-provider",
    model: "test-model",
    promptVersion: "preference-behavior-v1",
    schemaVersion: "preference-behavior-schema-v1",
    inputHash: createHash("sha256").update("bounded-snapshot").digest("hex"),
    status: "completed",
    memoryIds: [evidence.memory.id],
    sourceIds: [evidence.source.id],
    output: { agency: "active", alternatives: "present" },
    usage: { inputTokens: 120, outputTokens: 30 },
    costAmount: 0.001,
    costCurrency: "CNY",
    requestId: "request-1",
    durationMs: 320,
    ...overrides,
  });
}

for (const scenario of ['valid', 'missing-request', 'wrong-subject', 'wrong-canonical',
  'resolved-request', 'outside-memory', 'outside-source', 'not-verbatim', 'preference-family', 'condition-family', 'cross-agent']) {
  test(`third-person state observations require a complete request binding: ${scenario}`, t => {
    const { database, repository } = setup();
    t.after(() => database.close());
    const evidence = evidenceMemory(repository);
    database.prepare("UPDATE memory_nodes SET kind = 'utterance' WHERE id = ?").run(evidence.memory.id);
    if (scenario !== 'not-verbatim') repository.linkSource(evidence.memory.id, evidence.source.id, 'verbatim');
    const outside = evidenceMemory(repository, { id: 'outside-memory' });
    repository.linkSource(evidence.memory.id, outside.source.id, 'verbatim');
    const stateFamily = scenario === 'preference-family' ? 'preference' : scenario === 'condition-family' ? 'condition' : 'identity';
    const requestAgent = scenario === 'cross-agent' ? 'agent-other' : 'agent-test';
    const requestEvidence = requestAgent === 'agent-test' ? evidence
      : evidenceMemory(repository, { agentId: requestAgent, id: 'other-agent-memory' });
    const request = repository.recordStateAnalysisRequest({
      agentId: requestAgent, batchId: 'third-person-batch', candidateIndex: 0,
      stateFamily, subjectRole: 'other', subjectKey: scenario === 'wrong-subject' ? 'another-person' : 'third-person',
      canonicalKey: scenario === 'wrong-canonical' ? 'another-target' : 'identity-target', targetLabel: '人物身份',
      targetSpec: stateFamily === 'identity' ? { identityField: 'occupation', fieldCardinality: 'single' } : {},
      representationLayer: 'reported', evidenceMode: 'explicit',
      memoryIds: scenario === 'outside-memory' ? [outside.memory.id] : [requestEvidence.memory.id],
      sourceIds: scenario === 'outside-memory' || scenario === 'outside-source' ? [outside.source.id] : [requestEvidence.source.id],
    });
    if (scenario === 'resolved-request') repository.resolveStateAnalysisRequest({
      agentId: 'agent-test', requestId: request.id, status: 'completed' });
    const run = analysisRun(repository, evidence, { stateFamily, subjectRole: 'other', subjectKey: 'third-person',
      canonicalKey: 'identity-target', metadata: scenario === 'missing-request' ? {} : { stateAnalysisRequestId: request.id } });
    let requestReads = 0;
    const getRequest = repository.getStateAnalysisRequest.bind(repository);
    repository.getStateAnalysisRequest = (...args) => { requestReads++; return getRequest(...args); };
    const record = () => repository.recordStateEvidenceObservation({
      agentId: 'agent-test', stateFamily, subjectRole: 'other', subjectKey: 'third-person', canonicalKey: 'identity-target',
      memoryId: evidence.memory.id, evidenceGroupId: 'raw-source-group', signal: 'identity_assertion',
      claimedDirection: 'support', effectiveDirection: 'neutral', qualification: 'unresolved',
      payloadSchemaVersion: 'identity-merged-evidence-v1', sourceIds: [evidence.source.id], analysisRunIds: [run.id],
    });
    if (['valid', 'preference-family', 'condition-family'].includes(scenario)) {
      const observation = record();
      assert.equal(observation.subject_key, 'third-person');
      assert.equal(observation.effective_direction, 'neutral');
    } else {
      assert.throws(record, /does not identify the evaluated subject/);
      assert.equal(database.prepare('SELECT COUNT(*) AS count FROM memory_state_evidence_observations').get().count, 0);
    }
    assert.equal(requestReads, scenario === 'missing-request' ? 0 : 1,
      'only the referenced request may be loaded once per observation');
    assert.equal(repository.getMemory(evidence.memory.id).subject_key, 'user');
  });
}

test("stores state analysis and evidence outside autobiographical memory", () => {
  const { database, repository } = setup();
  const evidence = evidenceMemory(repository);
  const memoryCount = Number(database.prepare("SELECT COUNT(*) AS count FROM memory_nodes").get().count);
  const run = analysisRun(repository, evidence);
  assert.equal(run.wasInserted, true);
  assert.deepEqual(run.memoryIds, [evidence.memory.id]);
  assert.deepEqual(run.sourceIds, [evidence.source.id]);
  assert.equal(run.costAmount, 0.001);

  const observation = repository.recordStateEvidenceObservation({
    id: "observation-preference-1",
    agentId: "agent-test",
    batchId: "preference-batch-1",
    stateFamily: "preference",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    memoryId: evidence.memory.id,
    evidenceGroupId: "event:free-evening-1",
    contextId: "context:free-evening",
    signal: "active_choice",
    claimedDirection: "support",
    effectiveDirection: "support",
    qualification: "qualified",
    confidence: 0.88,
    origin: "llm",
    payloadSchemaVersion: "preference-merged-evidence-v1",
    payload: { agency: "active", alternatives: "present" },
    sourceIds: [evidence.source.id],
    analysisRunIds: [run.id],
  });
  assert.equal(observation.wasInserted, true);
  assert.equal(observation.qualification, "qualified");
  assert.deepEqual(observation.analysisRunIds, [run.id]);
  assert.deepEqual(observation.sourceIds, [evidence.source.id]);
  assert.equal(
    Number(database.prepare("SELECT COUNT(*) AS count FROM memory_nodes").get().count),
    memoryCount,
  );
  assert.equal(repository.listStateAnalysisRuns("agent-test", {
    stateFamily: "preference",
  }).length, 1);
  assert.equal(repository.listStateEvidenceObservations("agent-test", {
    stateFamily: "preference",
    canonicalKey: "user:preference:puzzle-games",
  }).length, 1);
  database.close();
});

test("keeps exclusions neutral and versions a later analysis without deleting history", () => {
  const { database, repository } = setup();
  const evidence = evidenceMemory(repository, {
    content: "用户每天因工作要求加班。",
    sourceContent: "最近项目要求我每天都得加班。",
  });
  const firstRun = analysisRun(repository, evidence, {
    canonicalKey: "user:preference:overtime",
    output: { constraint: "work", agency: "constrained" },
  });
  const excluded = repository.recordStateEvidenceObservation({
    id: "observation-overtime-1",
    agentId: "agent-test",
    stateFamily: "preference",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:overtime",
    memoryId: evidence.memory.id,
    evidenceGroupId: "event:overtime",
    signal: "repeated_behavior",
    claimedDirection: "support",
    effectiveDirection: "neutral",
    qualification: "excluded",
    confidence: 0.95,
    origin: "llm",
    payloadSchemaVersion: "preference-merged-evidence-v1",
    payload: { constraint: "work", agency: "constrained" },
    excludedReason: "external-constraint",
    sourceIds: [evidence.source.id],
    analysisRunIds: [firstRun.id],
  });
  const replay = repository.recordStateEvidenceObservation({
    id: "ignored-new-id-for-exact-replay",
    agentId: "agent-test",
    stateFamily: "preference",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:overtime",
    memoryId: evidence.memory.id,
    evidenceGroupId: "event:overtime",
    signal: "repeated_behavior",
    claimedDirection: "support",
    effectiveDirection: "neutral",
    qualification: "excluded",
    confidence: 0.95,
    origin: "llm",
    payloadSchemaVersion: "preference-merged-evidence-v1",
    payload: { agency: "constrained", constraint: "work" },
    excludedReason: "external-constraint",
    sourceIds: [evidence.source.id],
    analysisRunIds: [firstRun.id],
  });
  assert.equal(replay.id, excluded.id);
  assert.equal(replay.wasInserted, false);

  const secondRun = analysisRun(repository, evidence, {
    id: "analysis-preference-2",
    canonicalKey: "user:preference:overtime",
    requestId: "request-2",
    inputHash: createHash("sha256").update("corrected-snapshot").digest("hex"),
    output: { constraint: "none", agency: "active" },
  });
  const corrected = repository.recordStateEvidenceObservation({
    id: "observation-overtime-2",
    agentId: "agent-test",
    stateFamily: "preference",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:overtime",
    memoryId: evidence.memory.id,
    evidenceGroupId: "event:overtime",
    signal: "active_choice",
    claimedDirection: "support",
    effectiveDirection: "support",
    qualification: "qualified",
    confidence: 0.7,
    origin: "llm",
    payloadSchemaVersion: "preference-merged-evidence-v1",
    payload: { constraint: "none", agency: "active" },
    sourceIds: [evidence.source.id],
    analysisRunIds: [secondRun.id],
  });
  assert.equal(corrected.supersedesObservationId, excluded.id);
  assert.equal(repository.getStateEvidenceObservation("agent-test", excluded.id).lifecycle, "superseded");
  assert.equal(repository.listStateEvidenceObservations("agent-test", {
    canonicalKey: "user:preference:overtime",
  })[0].id, corrected.id);
  assert.equal(repository.listStateEvidenceObservations("agent-test", {
    canonicalKey: "user:preference:overtime",
    lifecycles: ["current", "superseded"],
  }).length, 2);
  database.close();
});

test("rejects cross-Agent sources and analysis runs before writing evidence", () => {
  const { database, repository } = setup();
  const evidence = evidenceMemory(repository);
  const other = evidenceMemory(repository, {
    agentId: "agent-other",
    id: "other-memory",
    externalId: "other-source",
  });
  assert.throws(() => repository.recordStateAnalysisRun({
    id: "cross-agent-run",
    agentId: "agent-test",
    stateFamily: "preference",
    analyzerRole: "behavior-conditions",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    promptVersion: "v1",
    schemaVersion: "v1",
    inputHash: "input-hash",
    status: "completed",
    memoryIds: [evidence.memory.id],
    sourceIds: [other.source.id],
  }), /source must support/u);
  const run = analysisRun(repository, evidence);
  assert.throws(() => repository.recordStateEvidenceObservation({
    id: "cross-agent-observation",
    agentId: "agent-other",
    stateFamily: "preference",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    memoryId: other.memory.id,
    evidenceGroupId: "group:other",
    signal: "active_choice",
    claimedDirection: "support",
    effectiveDirection: "support",
    qualification: "qualified",
    origin: "llm",
    payloadSchemaVersion: "v1",
    sourceIds: [other.source.id],
    analysisRunIds: [run.id],
  }), /analysis run does not cover/u);
  assert.equal(
    Number(database.prepare("SELECT COUNT(*) AS count FROM memory_state_evidence_observations").get().count),
    0,
  );
  database.close();
});

function createLongLetter(repository, {
  agentId = "agent-test",
  externalId,
  utteranceId,
  occurredAt,
  content,
}) {
  const source = repository.upsertSource({
    agentId, sourceKind: "conversation", externalId, occurredAt, speaker: "Mio", content,
    metadata: { speakerIdentity: { actorRole: "other", actorKey: "mio" } },
  });
  const utterance = repository.upsertMemory({
    id: utteranceId, agentId, kind: "utterance", layer: "evidence", content,
    subjectRole: "other", subjectKey: "mio", reality: "real", evidenceMode: "imported",
    temporalState: "historical", eventStart: occurredAt, knownAt: occurredAt,
    actorRoles: [{ role: "speaker", actorRole: "other", actorKey: "mio", isPrimary: true, confidence: 1 }],
  });
  repository.linkSource(utterance.id, source.id, "verbatim", { authority: "verbatim_record", sourceTrust: 1, evidenceStrength: 1 });
  return { source, utterance };
}

function recordLetterObservation(repository, { source, utterance }, {
  agentId = "agent-test",
  batchId,
  groupId,
  prefix,
  index,
  family,
  subjectKey = "entity:linlan",
  subjectName = "林岚",
  key,
  label,
  value,
  targetSpec = {},
}) {
  const req = repository.recordStateAnalysisRequest({
    agentId, batchId, candidateIndex: index,
    stateFamily: family, subjectRole: "other", subjectKey,
    canonicalKey: key, targetLabel: label, targetSpec,
    representationLayer: "reported", evidenceMode: "explicit",
    memoryIds: [utterance.id], sourceIds: [source.id],
    metadata: { subjectName },
  });
  const run = analysisRun(repository, { memory: utterance, source }, {
    id: `run-${prefix}-${index}`, batchId, stateFamily: family,
    subjectRole: "other", subjectKey, canonicalKey: key,
    metadata: { stateAnalysisRequestId: req.id },
  });
  return repository.recordStateEvidenceObservation({
    id: `obs-${prefix}-${index}`, agentId, batchId, stateFamily: family,
    subjectRole: "other", subjectKey, canonicalKey: key,
    memoryId: utterance.id, evidenceGroupId: groupId, signal: "evidence",
    claimedDirection: "support", effectiveDirection: "support", qualification: "qualified",
    confidence: 0.9, origin: "llm", payloadSchemaVersion: "state-judgment-v1",
    payload: {
      analysisRequest: { id: req.id },
      stateJudgment: {
        verdict: "evidence", basis: "report", direct: false, subjectMatch: "same",
        targetMatch: "exact", stance: "affirm", time: "current", value, sourceIds: [source.id],
      },
    },
    sourceIds: [source.id], analysisRunIds: [run.id],
  });
}

test("state-evidence deduplicates by source_id, preserves full verbatim long-letter text, and tracks observation lifecycle", t => {
  const { database, repository } = setup();
  t.after(() => database.close());
  const agentId = "agent-test";
  const filler = "这是一段很长的家书背景寒暄内容，讲述最近天气、花园里的桂花、邻里琐事和日常买菜安排。".repeat(20);
  const trailingClause = "不过她最后特别补充说，雨雪天绝对不去合唱团排练，也不再接测绘顾问的活。";
  const longLetter = `${filler}另外林岚说她退休前是测绘工程师。她还提到每周二晚上固定去合唱团排练。排练的时候她必须随身带便携制氧机。${filler}${trailingClause}`;
  assert.ok(longLetter.length > 900);
  const occurredAt = "2026-09-05T10:00:00.000Z";
  const letter = createLongLetter(repository, {
    agentId, externalId: "long-letter-1", utteranceId: "utterance-long-letter", occurredAt, content: longLetter,
  });
  const specs = [
    { family: "identity", key: "linlan:occupation", label: "测绘工程师", value: "测绘工程师",
      targetSpec: { identityField: "occupation", fieldCardinality: "single" } },
    { family: "habit", key: "linlan:choir", label: "周二合唱", value: "每周二晚上去合唱团排练" },
    { family: "condition", key: "linlan:oxygen", label: "便携制氧机", value: "随身带便携制氧机" },
  ];
  const observations = specs.map((spec, index) => recordLetterObservation(repository, letter, {
    agentId, batchId: "long-letter-batch", groupId: "long-letter-group", prefix: "long", index, ...spec,
  }));

  const materialized = observations.map(obs => materializeStateEvidenceMemory(repository, obs));
  assert.ok(materialized.every(item => item?.memory));
  assert.equal(new Set(materialized.map(item => item.memory.id)).size, 1);

  const activeEvidence = repository.listMemories(agentId, { statuses: ["active"], limit: 50 }).items
    .filter(node => node.metadata?.stateEvidence);
  assert.equal(activeEvidence.length, 1);
  const [node] = activeEvidence;
  assert.deepEqual(node.metadata.stateEvidence.observationIds, observations.map(obs => obs.id));
  assert.equal(node.content, `Mio：${longLetter}`);
  assert.ok(node.content.includes(trailingClause));
  assert.match(node.content, /测绘工程师/u);
  assert.match(node.content, /合唱团排练/u);
  assert.match(node.content, /便携制氧机/u);

  // Withdrawing 1 of 3 observations keeps the deduplicated node active, removes withdrawn label from title, and retains full verbatim content.
  repository.withdrawStateEvidenceObservation({ agentId, observationId: observations[0].id });
  const afterWithdrawOne = repository.getMemory(node.id);
  assert.equal(afterWithdrawOne.status, "active");
  assert.deepEqual(afterWithdrawOne.metadata.stateEvidence.observationIds, [observations[1].id, observations[2].id]);
  assert.ok(!afterWithdrawOne.title.includes("测绘工程师"), `stale title: ${afterWithdrawOne.title}`);
  assert.equal(afterWithdrawOne.content, `Mio：${longLetter}`);
  assert.ok(repository.search(agentId, "合唱团排练").some(hit => hit.id === node.id));
  assert.ok(repository.search(agentId, "便携制氧机").some(hit => hit.id === node.id));

  // Deleting the utterance archives the node; restoring recovers it.
  repository.setMemoryDeleted({ agentId, memoryId: letter.utterance.id, deleted: true });
  assert.equal(repository.getMemory(node.id).status, "archived");
  repository.setMemoryDeleted({ agentId, memoryId: letter.utterance.id, deleted: false });
  assert.equal(repository.getMemory(node.id).status, "active");

  // Editing the source content invalidates and archives the node immediately.
  repository.upsertSource({
    agentId, sourceKind: "conversation", externalId: "long-letter-1", occurredAt, speaker: "Mio",
    content: "家书内容已修改。", metadata: { speakerIdentity: { actorRole: "other", actorKey: "mio" } },
  });
  assert.equal(repository.getMemory(node.id).status, "archived");
});

test("state-evidence isolates multiple subjects in one long letter and preserves each subject on withdrawal", t => {
  const { database, repository } = setup();
  t.after(() => database.close());
  const agentId = "agent-test";
  const laoHan = repository.upsertEntity({ id: "laohan", agentId, kind: "person", canonicalName: "老韩" });
  const luQing = repository.upsertEntity({ id: "luqing", agentId, kind: "person", canonicalName: "陆青" });
  const filler = "这段长信里先聊了小区修剪梧桐树、梅雨季晾晒衣物和周末去菜场买藕的琐碎安排。".repeat(16);
  const longLetter = `${filler}老韩平时特别爱喝普洱熟茶。${filler}陆青这周因为项目上线最近加班到很晚。${filler}`;
  assert.ok(longLetter.length > 900);
  const letter = createLongLetter(repository, {
    agentId, externalId: "multi-subject-letter-1", utteranceId: "utterance-multi-subject",
    occurredAt: "2026-09-06T10:00:00.000Z", content: longLetter,
  });
  const observations = [
    { index: 0, family: "habit", subjectKey: "entity:laohan", subjectName: "老韩", key: "laohan:puer", label: "喝普洱", value: "爱喝普洱" },
    { index: 1, family: "condition", subjectKey: "entity:luqing", subjectName: "陆青", key: "luqing:overtime", label: "加班", value: "最近加班" },
  ].map(spec => recordLetterObservation(repository, letter, {
    agentId, batchId: "multi-subject-batch", groupId: "multi-subject-group", prefix: "multi", ...spec,
  }));

  const [hanRes, qingRes] = observations.map(obs => materializeStateEvidenceMemory(repository, obs));
  assert.ok(hanRes?.memory && qingRes?.memory);
  assert.notEqual(hanRes.memory.id, qingRes.memory.id);
  assert.equal(repository.listMemories(agentId, { statuses: ["active"], limit: 50 }).items
    .filter(node => node.metadata?.stateEvidence).length, 2);

  const hanNode = repository.getMemory(hanRes.memory.id);
  const qingNode = repository.getMemory(qingRes.memory.id);
  assert.equal(hanNode.subject_key, "entity:laohan");
  assert.equal(qingNode.subject_key, "entity:luqing");
  assert.deepEqual(repository.listMemoryEntities(hanNode.id).map(e => e.id), [laoHan.id]);
  assert.deepEqual(repository.listMemoryEntities(qingNode.id).map(e => e.id), [luQing.id]);
  assert.equal(hanNode.content, `Mio：${longLetter}`);
  assert.equal(qingNode.content, `Mio：${longLetter}`);
  assert.match(hanNode.title, /老韩/u);
  assert.match(qingNode.title, /陆青/u);

  // Withdrawing subject A archives only subject A; subject B remains intact.
  repository.withdrawStateEvidenceObservation({ agentId, observationId: observations[0].id });
  assert.equal(repository.getMemory(hanNode.id).status, "archived");
  const qingAfter = repository.getMemory(qingNode.id);
  assert.equal(qingAfter.status, "active");
  assert.equal(qingAfter.title, qingNode.title);
  assert.equal(qingAfter.content, qingNode.content);
});

test("state-evidence preserves full verbatim content and untruncated multi-object titles across long sentences", t => {
  const { database, repository } = setup();
  t.after(() => database.close());
  const agentId = "agent-test";
  const filler = "家书里详细描述了秋游路线、车票预订、沿途风景和民宿早餐安排。".repeat(16);
  const occurredAt = "2026-09-07T10:00:00.000Z";
  const paraLetter = createLongLetter(repository, {
    agentId, externalId: "paraphrase-letter-1", utteranceId: "utterance-paraphrase", occurredAt,
    content: `${filler}另外林岚说她退休前是测绘工程师。她还提到每周二晚上固定去合唱团排练。${filler}`,
  });
  const obs0 = recordLetterObservation(repository, paraLetter, {
    agentId, batchId: "paraphrase-batch", groupId: "paraphrase-group", prefix: "para", index: 0,
    family: "identity", key: "linlan:occupation", label: "测绘工程师", value: "测绘工程师",
    targetSpec: { identityField: "occupation", fieldCardinality: "single" },
  });
  const obs1 = recordLetterObservation(repository, paraLetter, {
    agentId, batchId: "paraphrase-batch", groupId: "paraphrase-group", prefix: "para", index: 1,
    family: "habit", key: "linlan:vocal", label: "声乐活动", value: "固定参加声乐活动",
  });
  materializeStateEvidenceMemory(repository, obs0);
  const merged = materializeStateEvidenceMemory(repository, obs1);
  assert.ok(merged?.memory);
  repository.withdrawStateEvidenceObservation({ agentId, observationId: obs0.id });
  const after = repository.getMemory(merged.memory.id);
  assert.equal(after.status, "active");
  assert.equal(after.content, `Mio：${paraLetter.source.content}`);
  assert.ok(!after.title.includes("测绘工程师"), `withdrawn title persisted: ${after.title}`);

  // Multiple long quoted objects preserve full title (> 80 chars) and full verbatim text (> 240 chars).
  const pad = "补充记录了很多现场细节与沿途所见以及时间地点安排说明内容".repeat(5);
  const objectA = "青港北极星天文观测与星图整理长期专项计划第一阶段";
  const objectB = "青港北极星海岸植物标本采样与风干归档专项计划第二阶段";
  const objectC = "青港北极星潮汐记录与港口灯塔巡检备忘专项计划第三阶段";
  const fullDualContent = `${filler}前半段${pad}${objectA}${pad}结束。后半段${pad}${objectB}${pad}${objectC}，但冬季封航期间不安排出海。${filler}`;
  const dualLetter = createLongLetter(repository, {
    agentId, externalId: "dual-long-sentence-1", utteranceId: "utterance-dual-long", occurredAt,
    content: fullDualContent,
  });
  const dualObs = [
    { index: 0, key: "linlan:astro", label: objectA, value: objectA },
    { index: 1, key: "linlan:botany", label: objectB, value: objectB },
    { index: 2, key: "linlan:tide", label: objectC, value: objectC },
  ].map(item => recordLetterObservation(repository, dualLetter, {
    agentId, batchId: "dual-long-batch", groupId: "dual-long-group", prefix: "dual", family: "habit", ...item,
  }));
  for (const obs of dualObs) materializeStateEvidenceMemory(repository, obs);
  const dualNode = materializeStateEvidenceMemory(repository, dualObs[2]).memory;
  assert.equal(dualNode.content, `Mio：${fullDualContent}`);
  assert.ok(dualNode.content.includes("但冬季封航期间不安排出海"));
  assert.ok(dualNode.title.length > 80, `expected untruncated title > 80 chars, got ${dualNode.title.length}`);
  assert.ok(!dualNode.title.endsWith("…"));
  assert.ok(dualNode.title.includes(objectA));
  assert.ok(dualNode.title.includes(objectB));
  assert.ok(dualNode.title.includes(objectC));
});

test("preference-evidence preserves full long-letter verbatim text including trailing negation and exceptions", t => {
  const { database, repository } = setup();
  t.after(() => database.close());
  const agentId = "agent-test";
  const filler = "这封长信先聊了最近青港天气转凉、阳台上绿植长势和邻居家装修进度等闲话。".repeat(20);
  const exceptionClause = "不过她只喝无糖的桂花乌龙茶，绝对不喝加奶精的奶茶版本。";
  const longLetter = `${filler}程岚跟我提过她最喜欢喝桂花乌龙茶。${filler}${exceptionClause}`;
  assert.ok(longLetter.length > 900);
  const letter = createLongLetter(repository, {
    agentId, externalId: "pref-long-letter-1", utteranceId: "utterance-pref-long",
    occurredAt: "2026-09-08T10:00:00.000Z", content: longLetter,
  });
  const obs = recordLetterObservation(repository, letter, {
    agentId, batchId: "pref-long-batch", groupId: "pref-long-group", prefix: "pref-long", index: 0,
    subjectKey: "entity:chenglan", subjectName: "程岚",
    family: "preference", key: "chenglan:pref:osmanthus-oolong", label: "桂花乌龙茶", value: "桂花乌龙茶",
  });
  const prefNode = materializeStateEvidenceMemory(repository, obs)?.memory;
  assert.ok(prefNode);
  assert.ok(prefNode.id.startsWith("preference-evidence-"));
  assert.equal(prefNode.content, `Mio：${longLetter}`);
  assert.ok(prefNode.content.includes(exceptionClause));
});

test("legacy excerpted state-evidence and preference-evidence nodes remain readable, version-matched, restorable, and invalidatable", t => {
  const { database, repository } = setup();
  t.after(() => database.close());
  const agentId = "agent-test";
  const occurredAt = "2026-09-09T10:00:00.000Z";
  const filler = "程砚在青港北极星项目周报里记录了大量场地布置和物资采购明细。".repeat(12);
  const longText = `${filler}程岚说她平时喜欢去青港书局看书，但在雨天只待在家里不外出。${filler}`;
  const letter = createLongLetter(repository, {
    agentId, externalId: "legacy-letter-1", utteranceId: "utterance-legacy-1",
    occurredAt, content: longText,
  });
  const stateObs = recordLetterObservation(repository, letter, {
    agentId, batchId: "legacy-batch", groupId: "legacy-group", prefix: "legacy-state", index: 0,
    subjectKey: "entity:chenglan", subjectName: "程岚",
    family: "habit", key: "chenglan:reading", label: "青港书局", value: "青港书局看书",
  });
  const prefObs = recordLetterObservation(repository, letter, {
    agentId, batchId: "legacy-batch", groupId: "legacy-group", prefix: "legacy-pref", index: 1,
    subjectKey: "entity:chenglan", subjectName: "程岚",
    family: "preference", key: "chenglan:pref:bookstore", label: "青港书局", value: "青港书局",
  });
  const freshState = materializeStateEvidenceMemory(repository, stateObs).memory;
  const freshPref = materializeStateEvidenceMemory(repository, prefObs).memory;

  // Simulate legacy DB rows that had 240-char excerpted content and 80-char truncated titles.
  const legacyExcerpt = "Mio：…程岚说她平时喜欢去青港书局看书…";
  const legacyTitle = "关于程岚的转述 · 青港书局…";
  database.prepare("UPDATE memory_nodes SET title = ?, content = ? WHERE id IN (?, ?)")
    .run(legacyTitle, legacyExcerpt, freshState.id, freshPref.id);

  const oldState = repository.getMemory(freshState.id);
  const oldPref = repository.getMemory(freshPref.id);
  assert.equal(oldState.content, legacyExcerpt);
  assert.equal(oldPref.content, legacyExcerpt);
  assert.equal(stateEvidenceMayRestore(repository, oldState), true);
  assert.equal(stateEvidenceMayRestore(repository, oldPref), true);

  // Re-materializing same observation recognizes matching version and keeps existing active node cleanly.
  assert.equal(materializeStateEvidenceMemory(repository, stateObs).memory.id, oldState.id);
  assert.equal(materializeStateEvidenceMemory(repository, prefObs).memory.id, oldPref.id);

  // Utterance delete & restore cycle works on legacy nodes.
  repository.setMemoryDeleted({ agentId, memoryId: letter.utterance.id, deleted: true });
  assert.equal(repository.getMemory(oldState.id).status, "archived");
  assert.equal(repository.getMemory(oldPref.id).status, "archived");
  repository.setMemoryDeleted({ agentId, memoryId: letter.utterance.id, deleted: false });
  assert.equal(repository.getMemory(oldState.id).status, "active");
  assert.equal(repository.getMemory(oldPref.id).status, "active");

  // Withdrawing the observation archives the legacy state node; editing the source invalidates the legacy preference node.
  repository.withdrawStateEvidenceObservation({ agentId, observationId: stateObs.id });
  assert.equal(repository.getMemory(oldState.id).status, "archived");
  assert.equal(stateEvidenceMayRestore(repository, oldState), false);

  repository.upsertSource({
    agentId, sourceKind: "conversation", externalId: "legacy-letter-1", occurredAt, speaker: "Mio",
    content: "青港书局周报已更正。", metadata: { speakerIdentity: { actorRole: "other", actorKey: "mio" } },
  });
  assert.equal(repository.getMemory(oldPref.id).status, "archived");
  assert.equal(stateEvidenceMayRestore(repository, oldPref), false);
});
