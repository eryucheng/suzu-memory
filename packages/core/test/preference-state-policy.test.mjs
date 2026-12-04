import { createDatabaseAt, seedLegacyPreferences } from './schema-fixture.mjs';
import assert from "node:assert/strict";
import os from 'node:os';
import path from 'node:path';
import test from "node:test";
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';

import {
  MemoryRepository,
  appliedPreferenceStateMemory,
  openMemoryDatabase,
  proposePreferenceState,
  resolvePreferenceStateProposal,
} from "../src/index.mjs";

function setup() {
  const database = openMemoryDatabase(":memory:");
  return { database, repository: new MemoryRepository(database) };
}

function evidenceMemory(repository, {
  id,
  content,
  source,
  occurredAt,
  world,
} = {}) {
  const sourceRecord = repository.upsertSource({
    agentId: "agent-test",
    sourceKind: "conversation",
    externalId: `source-${id}`,
    occurredAt,
    speaker: "User",
    content: source,
  });
  repository.upsertMemory({
    id,
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content,
    subjectRole: "user",
    subjectKey: "user",
    reality: "real",
    ...world,
    evidenceMode: "observed",
    temporalState: "historical",
    eventStart: occurredAt,
    knownAt: occurredAt,
  });
  repository.linkSource(id, sourceRecord.id, "evidence", {
    authority: "subject_firsthand",
    sourceTrust: 0.95,
    evidenceStrength: 1,
    provenance: "test",
  });
  return { memoryId: id, sourceId: sourceRecord.id };
}

function label(evidence, signal, direction, overrides = {}) {
  return {
    memoryId: evidence.memoryId,
    sourceIds: [evidence.sourceId],
    evidenceGroupId: `group:${evidence.memoryId}`,
    contextId: `context:${evidence.memoryId}`,
    signal,
    direction,
    confidence: 0.9,
    ...overrides,
  };
}

test('v63 preserves ownership and dismissal of a materialized inferred preference', () => {
  const filename = path.join(createTestDirectory(path.join(os.tmpdir(), 'preference-v63-')), 'memory.db');
  const database = closeAfterTests(createDatabaseAt(filename, 62));
  seedLegacyPreferences(database);
  const repository = new MemoryRepository(database);
  const agentId = 'agent-test';
  const choice = evidenceMemory(repository, { id: 'dusk-puzzle-choice', content: 'The character chose the astronomy puzzle.',
    source: 'I chose the astronomy puzzle.', occurredAt: '2026-07-10T12:00:00.000Z',
    world: { reality: 'fictional', worldId: 'novel', worldFrame: 'physical' } });
  const proposal = proposePreferenceState(repository, { agentId, subjectRole: 'user', subjectKey: 'user',
    canonicalKey: 'user:preference:astronomy-puzzles', subjectLabel: 'Player', objectLabel: 'Astronomy puzzles',
    proposedLevel: 'selection_tendency', previewStatus: 'selection-tendency', policyVersion: 'preference-test-v1',
    evidence: [label(choice, 'active_choice', 'support')] });
  assert.equal(appliedPreferenceStateMemory(repository, proposal)?.world_frame, 'physical');
  database.close();
  const repo = new MemoryRepository(closeAfterTests(openMemoryDatabase(filename)));
  const upgraded = repo.getPreferenceStateProposal(agentId, proposal.id);
  const result = appliedPreferenceStateMemory(repo, upgraded);
  assert.deepEqual([result?.id, result?.world_frame], [proposal.resultMemoryId, 'fictional']);
  resolvePreferenceStateProposal(repo, { agentId, proposalId: proposal.id, action: 'dismiss' });
  assert.equal(repo.getMemory(result.id).status, 'deleted');
});

function currentStablePreference(repository) {
  return repository.upsertMemory({
    id: "current-puzzle-preference",
    agentId: "agent-test",
    kind: "derived_hypothesis",
    layer: "semantic",
    title: "用户对解谜游戏的偏好认识",
    content: "用户对解谜游戏表现出稳定偏好。",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    reality: "real",
    evidenceMode: "inferred",
    representationLayer: "inferred",
    stateFamily: "preference",
    statePhase: "active",
    temporalState: "current",
    validFrom: "2026-07-01T00:00:00.000Z",
    knownAt: "2026-07-01T00:00:00.000Z",
    actorRoles: [{
      role: "preference_holder",
      actorRole: "user",
      actorKey: "user",
      isPrimary: true,
    }],
    metadata: { preferenceStateLevel: "stable_preference" },
  });
}

test("applies a selection tendency before its audit confirmation", () => {
  const { database, repository } = setup();
  const choice = evidenceMemory(repository, {
    id: "choice-puzzle",
    content: "用户在空闲晚上主动选择了解谜游戏。",
    source: "我今晚还是想玩解谜游戏。",
    occurredAt: "2026-07-10T12:00:00.000Z",
  });
  const proposal = proposePreferenceState(repository, {
    agentId: "agent-test",
    batchId: "preference-batch-1",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    subjectLabel: "用户",
    objectLabel: "解谜游戏",
    proposedLevel: "selection_tendency",
    previewStatus: "selection-tendency",
    policyVersion: "preference-test-v1",
    evidence: [label(choice, "active_choice", "support")],
  });
  assert.equal(proposal.review_state, "pending");
  assert.equal(proposal.transition, "create");
  assert.equal(proposal.proposed_kind, "derived_hypothesis");
  const applied = repository.getMemory(proposal.resultMemoryId);
  assert.equal(applied.status, 'active');

  const accepted = resolvePreferenceStateProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    action: "accept",
    resolvedBy: "human:test",
  });
  assert.equal(accepted.status, "create");
  assert.deepEqual(accepted.memory, applied);
  assert.equal(accepted.memory.kind, "derived_hypothesis");
  assert.equal(accepted.memory.evidence_mode, "inferred");
  assert.equal(accepted.memory.metadata.preferenceStateLevel, "selection_tendency");
  assert.equal(accepted.memory.confidence <= 0.65, true);
  assert.equal(
    repository.listMemoryRoles(accepted.memory.id)
      .some((role) => role.role === "preference_holder" && role.actor_key === "user"),
    true,
  );
  assert.equal(repository.findEdge({
    agentId: "agent-test",
    fromMemoryId: accepted.memory.id,
    toMemoryId: choice.memoryId,
    relation: "supported_by",
  }).relation, "supported_by");
  assert.equal(
    repository.getMemoryDetail("agent-test", accepted.memory.id).sources[0].id,
    choice.sourceId,
  );
  database.close();
});

test("keeps bounded counter-evidence as a challenge without downgrading current preference", () => {
  const { database, repository } = setup();
  const current = currentStablePreference(repository);
  const counter = evidenceMemory(repository, {
    id: "counter-puzzle",
    content: "用户有空时主动选择不玩解谜游戏。",
    source: "今天有空，但我不想玩解谜游戏。",
    occurredAt: "2026-07-20T12:00:00.000Z",
  });
  const proposal = proposePreferenceState(repository, {
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    subjectLabel: "用户",
    objectLabel: "解谜游戏",
    proposedLevel: "stable_preference",
    previewStatus: "behavioral-opposition",
    policyVersion: "preference-test-v1",
    evidenceReviewMode: "bounded",
    evidence: [label(counter, "counter_behavior", "opposition")],
  });
  assert.equal(proposal.transition, "challenge");
  const accepted = resolvePreferenceStateProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    action: "accept",
  });
  assert.equal(accepted.status, "challenge-accepted");
  assert.equal(accepted.memory.id, current.id);
  assert.equal(repository.getMemory(current.id).status, "active");
  assert.equal(repository.findEdge({
    agentId: "agent-test",
    fromMemoryId: current.id,
    toMemoryId: counter.memoryId,
    relation: "challenged_by",
  }).relation, "challenged_by");
  assert.equal(
    Number(database.prepare(`
      SELECT COUNT(*) AS count FROM memory_nodes
      WHERE canonical_key = 'user:preference:puzzle-games'
    `).get().count),
    1,
  );
  database.close();
});

test("promotes a reviewed selection tendency while preserving its earlier state", () => {
  const { database, repository } = setup();
  const current = repository.upsertMemory({
    id: "current-selection-tendency",
    agentId: "agent-test",
    kind: "derived_hypothesis",
    layer: "semantic",
    content: "用户表现出对解谜游戏的选择倾向。",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    reality: "real",
    evidenceMode: "inferred",
    representationLayer: "inferred",
    stateFamily: "preference",
    statePhase: "active",
    temporalState: "current",
    validFrom: "2026-07-01T00:00:00.000Z",
    knownAt: "2026-07-01T00:00:00.000Z",
    metadata: { preferenceStateLevel: "selection_tendency" },
  });
  const choice = evidenceMemory(repository, {
    id: "choice-puzzle-stable",
    content: "用户持续主动投入空闲时间玩解谜游戏。",
    source: "我最近有空的时候还是会主动找新的解谜游戏。",
    occurredAt: "2026-07-18T12:00:00.000Z",
  });
  const proposal = proposePreferenceState(repository, {
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    subjectLabel: "用户",
    objectLabel: "解谜游戏",
    proposedLevel: "stable_preference",
    previewStatus: "stable-preference-review",
    policyVersion: "preference-test-v1",
    evidence: [label(choice, "active_choice", "support")],
  });
  assert.equal(proposal.transition, "promote");
  const accepted = resolvePreferenceStateProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    action: "accept",
  });
  assert.equal(accepted.status, "promote");
  assert.equal(accepted.memory.metadata.preferenceStateLevel, "stable_preference");
  assert.equal(repository.getMemory(current.id).status, "superseded");
  assert.equal(repository.findEdge({
    agentId: "agent-test",
    fromMemoryId: accepted.memory.id,
    toMemoryId: current.id,
    relation: "supersedes",
  }).relation, "supersedes");
  database.close();
});

test("allows a full canonical review to downgrade while preserving the old state", () => {
  const { database, repository } = setup();
  const current = currentStablePreference(repository);
  const counter = evidenceMemory(repository, {
    id: "counter-puzzle-full",
    content: "长期复核中，用户多次在可自由选择时不再选择解谜游戏。",
    source: "这段时间有空我也不想再玩解谜游戏了。",
    occurredAt: "2026-07-25T12:00:00.000Z",
  });
  const proposal = proposePreferenceState(repository, {
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    subjectLabel: "用户",
    objectLabel: "解谜游戏",
    proposedLevel: "no_conclusion",
    previewStatus: "behavioral-opposition",
    policyVersion: "preference-test-v1",
    evidenceReviewMode: "full_canonical",
    evidence: [label(counter, "counter_behavior", "opposition")],
  });
  assert.equal(proposal.transition, "downgrade");
  const accepted = resolvePreferenceStateProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    action: "accept",
  });
  assert.equal(accepted.status, "downgrade");
  assert.equal(accepted.memory.metadata.preferenceStateLevel, "no_conclusion");
  assert.equal(accepted.memory.status, "active");
  const historical = repository.getMemory(current.id);
  assert.equal(historical.status, "superseded");
  assert.equal(historical.temporal_state, "historical");
  assert.equal(historical.valid_to, proposal.valid_from);
  assert.equal(repository.findEdge({
    agentId: "agent-test",
    fromMemoryId: accepted.memory.id,
    toMemoryId: current.id,
    relation: "supersedes",
  }).relation, "supersedes");
  assert.equal(repository.findEdge({
    agentId: "agent-test",
    fromMemoryId: accepted.memory.id,
    toMemoryId: counter.memoryId,
    relation: "challenged_by",
  }).relation, "challenged_by");
  assert.deepEqual(
    repository.listCanonicalStateHistory({
      agentId: "agent-test",
      subjectRole: "user",
      subjectKey: "user",
      canonicalKey: "user:preference:puzzle-games",
    }).map((memory) => memory.id),
    [accepted.memory.id, current.id],
  );
  database.close();
});

test("confirming a historical preference records its audit while preserving the newer current state", () => {
  const { database, repository } = setup();
  currentStablePreference(repository);
  const choice = evidenceMemory(repository, {
    id: "choice-puzzle-new",
    content: "用户继续主动选择解谜游戏。",
    source: "我还是选解谜游戏。",
    occurredAt: "2026-07-21T12:00:00.000Z",
  });
  const proposal = proposePreferenceState(repository, {
    agentId: "agent-test",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    subjectLabel: "用户",
    objectLabel: "解谜游戏",
    proposedLevel: "stable_preference",
    previewStatus: "stable-preference-review",
    policyVersion: "preference-test-v1",
    evidence: [label(choice, "active_choice", "support")],
  });
  repository.updateMemoryStatus("current-puzzle-preference", "superseded");
  repository.upsertMemory({
    id: "newer-current",
    agentId: "agent-test",
    kind: "derived_hypothesis",
    layer: "semantic",
    content: "用户后来明确表示喜欢解谜游戏。",
    subjectRole: "user",
    subjectKey: "user",
    canonicalKey: "user:preference:puzzle-games",
    evidenceMode: "inferred",
    representationLayer: "inferred",
    stateFamily: "preference",
    statePhase: "active",
    temporalState: "current",
    status: "active",
    metadata: { preferenceStateLevel: "stable_preference" },
  });
  resolvePreferenceStateProposal(repository, {
    agentId: "agent-test",
    proposalId: proposal.id,
    action: "accept",
  });
  assert.equal(repository.getPreferenceStateProposal("agent-test", proposal.id).review_state, "accepted");
  assert.equal(repository.getMemory('newer-current').status, 'active');
  database.close();
});

test("a fictional preference and its closure leave the real preference current", t => {
  const { database, repository } = setup(); t.after(() => database.close());
  const real = currentStablePreference(repository);
  const evidence = evidenceMemory(repository, { id: 'fiction-choice', content: 'A story character chooses a puzzle.', source: 'Choose a puzzle.', occurredAt: '2026-07-21T12:00:00Z' });
  const counter = evidenceMemory(repository, { id: 'fiction-counter', content: 'The character stops choosing puzzles.', source: 'Stop choosing puzzles.', occurredAt: '2026-07-22T12:00:00Z' });
  for (const item of [evidence, counter]) database.prepare("UPDATE memory_nodes SET reality='fictional',world_id='story',world_frame='fictional' WHERE id=?").run(item.memoryId);
  const args = { agentId: 'agent-test', subjectRole: 'user', subjectKey: 'user', canonicalKey: 'user:preference:puzzle-games',
    subjectLabel: 'User', objectLabel: 'Puzzles', policyVersion: 'world-test' };
  const proposal = proposePreferenceState(repository, { ...args, proposedLevel: 'stable_preference', previewStatus: 'stable-preference-review',
    evidence: [label(evidence, 'active_choice', 'support')] });
  assert.equal(proposal.transition, 'create'); assert.equal(proposal.previousMemoryId, '');
  const fictional = resolvePreferenceStateProposal(repository, { agentId: 'agent-test', proposalId: proposal.id, action: 'accept' }).memory;
  const closing = proposePreferenceState(repository, { ...args, proposedLevel: 'no_conclusion', previewStatus: 'behavioral-opposition', evidenceReviewMode: 'full_canonical',
    evidence: [label(counter, 'counter_behavior', 'opposition')] });
  assert.equal(closing.previousMemoryId, fictional.id);
  resolvePreferenceStateProposal(repository, { agentId: 'agent-test', proposalId: closing.id, action: 'accept' });
  assert.equal(repository.getMemory(fictional.id).status, 'superseded');
  assert.equal(repository.getMemory(real.id).status, 'active');
});

test('revoking an upgraded accepted preference walks past a withdrawn legacy version', t => {
  const { database, repository } = setup(); t.after(() => database.close());
  const evidence = [1, 2, 3, 4].map(index => label(evidenceMemory(repository, {
    id: `legacy-choice-${index}`, content: '用户主动选择了解谜游戏。', source: '我还是选解谜游戏。',
    occurredAt: `2026-07-${10 + index}T12:00:00.000Z`,
  }), 'active_choice', 'support'));
  const args = { agentId: 'agent-test', subjectRole: 'user', subjectKey: 'user',
    canonicalKey: 'user:preference:puzzle-games', subjectLabel: '用户', objectLabel: '解谜游戏',
    policyVersion: 'preference-test-v1', evidenceReviewMode: 'full_canonical', metadata: { accumulatedPreference: true } };
  function accepted(level, count) {
    const proposal = proposePreferenceState(repository, { ...args, proposedLevel: level,
      previewStatus: level === 'selection_tendency' ? 'selection-tendency' : 'stable-preference-review', evidence: evidence.slice(0, count) });
    resolvePreferenceStateProposal(repository, { agentId: args.agentId, proposalId: proposal.id, action: 'accept' });
    return repository.getPreferenceStateProposal(args.agentId, proposal.id);
  }
  const first = accepted('selection_tendency', 2);
  const previous = accepted('stable_preference', 3);
  // The shipped implementation saved accepted versions and supersedes edges without application receipts.
  for (const proposal of [first, previous]) database.prepare(`UPDATE memory_preference_state_proposals
    SET metadata_json=json_remove(metadata_json, '$.preferenceApplication') WHERE id=?`).run(proposal.id);
  database.prepare("UPDATE memory_nodes SET metadata_json=json_remove(metadata_json, '$.reportedStateTransitionId') WHERE id=?")
    .run(first.resultMemoryId);
  const latest = proposePreferenceState(repository, { ...args, proposedLevel: 'stable_preference',
    previewStatus: 'stable-preference-review', evidence: evidence });
  resolvePreferenceStateProposal(repository, { agentId: args.agentId, proposalId: previous.id, action: 'dismiss' });
  assert.equal(repository.getMemory(latest.resultMemoryId).status, 'active');
  resolvePreferenceStateProposal(repository, { agentId: args.agentId, proposalId: latest.id, action: 'dismiss' });
  const current = repository.getCurrentCanonicalMemory({ ...args, stateFamily: 'preference', representationLayer: 'inferred' });
  assert.equal(current?.id, first.resultMemoryId);
  assert.equal(current.metadata.preferenceStateLevel, 'selection_tendency');
  assert.equal(repository.getPreferenceStateProposal(args.agentId, first.id).review_state, 'accepted');
  assert.equal(repository.getMemory(previous.resultMemoryId).status, 'deleted');
});
