import assert from "node:assert/strict";
import test from "node:test";

import { processStateAnalysisRequest } from "@suzu-memory/analysis";
import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";
import { extractionModelFixture } from "../../../test/support/extraction-fixtures.mjs";
import { stateJudgmentFixture } from "../../analysis/test/state-judgment-fixture.mjs";
import { appendCompanionEvents, processPendingCompanionEvents } from "../src/index.mjs";
import { repairExtractionCandidates } from "../src/extraction-repair.mjs";
import { retryCompanionExtractionRepair } from "../src/processing-stages.mjs";

const AGENT_ID = "companion-test";
const IDENTITY = Object.freeze({
  spaceId: AGENT_ID,
  companionId: AGENT_ID,
  companionName: "Companion",
  primaryUserId: "user",
  primaryUserName: "User",
});

function event(overrides = {}) {
  return {
    protocolVersion: 1,
    eventId: "event-1",
    spaceId: AGENT_ID,
    eventType: "conversation.turn",
    occurredAt: "2026-08-04T02:00:00.000Z",
    knownAt: "2026-08-04T02:00:00.000Z",
    actor: { role: "user", id: "user", name: "User" },
    participants: [
      { role: "user", id: "user", name: "User" },
      { role: "companion", id: AGENT_ID, name: "Companion" },
    ],
    world: { id: "relationship", frame: "relational" },
    content: { text: "我们今天一起把记忆系统的事件入口定下来了。" },
    source: { kind: "test", locator: "test://conversation/1" },
    metadata: { channel: "direct-message" },
    ...overrides,
  };
}

function generatedEventCandidate(overrides = {}) {
  return {
    kind: "event",
    title: "共同完成事件入口设计",
    content: "User 和 Companion 共同确定了长期记忆事件入口的边界。",
    subjectRole: "shared",
    subjectName: "User 与 Companion",
    actorRoles: [
      { role: "experiencer", actorRole: "user", actorName: "User", confidence: 1 },
      { role: "experiencer", actorRole: "agent", actorName: "Companion", confidence: 1 },
    ],
    canonicalKey: "",
    stateFamily: "not_applicable",
    stateLabel: "",
    reality: "real",
    evidenceMode: "explicit",
    temporalState: "historical",
    revisionAction: "add",
    eventDate: "2026-08-04",
    eventStart: "2026-08-04T02:00:00.000Z",
    eventEnd: "",
    confidence: 0.95,
    importance: 0.75,
    sourceRefs: ["M0001", "M0002"],
    ...overrides,
  };
}

function repositoryFixture() {
  const database = openMemoryDatabase(":memory:");
  return { database, repository: new MemoryRepository(database) };
}

test('legacy repair tasks strip requireRelationshipJudgment while preserving relationshipCandidates', async t => {
  const { database, repository } = repositoryFixture();
  t.after(() => database.close());

  // Seed an active reported relationship through the real pipeline so personModel.relationshipComparisons produces relationshipCandidates.
  const options = { repository, agentId: AGENT_ID, identity: IDENTITY };
  appendCompanionEvents({ ...options, events: event({ eventId: 'legacy-repair-seed', content: { text: '林青是我的大学同学。' } }) });
  const seeded = await processPendingCompanionEvents({ ...options, generator: async () => ({
    output: {
      entities: [{ ref: 'E1', kind: 'person', name: '林青', aliases: [], evidence: { sourceRef: 'M0001', quote: '林青' } }],
      memories: [{
        title: '林青是同学', content: '林青是⟦P2⟧的大学同学。',
        classification: { category: 'relationship', target: { counterpart: { ref: 'E1' }, dimension: 'other' } },
        subject: { ref: 'P2' }, actors: [], entityRefs: ['E1'],
        reality: 'real', evidenceMode: 'explicit', temporalState: 'current', time: null,
        confidence: 1, importance: 0.8, evidence: ['M0001'],
      }],
    },
  }) });
  const seedRequestId = seeded.candidateResults?.[0]?.stateAnalysisRequestId;
  assert.ok(seedRequestId);
  const judged = await processStateAnalysisRequest({ ...options, requestId: seedRequestId, generator: async request =>
    stateJudgmentFixture(request, () => ({
      matchRef: '',
      row: { relationType: 'other', direction: 'holder_to_counterpart', value: '大学同学', duration: 'ongoing' },
    })) });
  assert.equal(judged.proposal?.action, 'create', judged.reason);

  const messages = [{
    id: 'm1', memoryRef: 'M0001', role: 'user', speaker: IDENTITY.primaryUserName,
    timestamp: '2026-08-04T09:00:00Z', text: '林青现在成了我的合伙人，另外我明天要去上海。',
  }];
  const participants = [
    { actorRole: 'agent', actorKey: AGENT_ID, name: IDENTITY.companionName, aliases: [] },
    { actorRole: 'user', actorKey: IDENTITY.primaryUserId, name: IDENTITY.primaryUserName, aliases: [] },
  ];
  const validRelationshipDraft = {
    category: 'relationship',
    title: '林青是合伙人',
    content: '林青是⟦P2⟧的合伙人。',
    subject: { ref: 'P2' },
    actors: [],
    target: { counterpart: { ref: 'E1' }, dimension: 'other' },
    entityRefs: ['E1'],
    reality: 'real',
    evidenceMode: 'explicit',
    temporalState: 'current',
    revisionAction: null,
    time: null,
    confidence: 0.9,
    importance: 0.6,
    sourceRefs: ['M0001'],
  };
  const linqingDecl = [{ ref: 'E1', kind: 'person', name: '林青', aliases: [], evidence: { sourceRef: 'M0001', quote: '林青' } }];

  // resumeSavedDrafts recovers a legacy relationship draft (omitting judgment/roleCode) without calling the model.
  let resumeCalls = 0;
  const resumed = await repairExtractionCandidates({
    repository,
    resumeSavedDrafts: true,
    state: {
      agentId: AGENT_ID,
      messages,
      participants,
      requireRelationshipJudgment: true,
      candidates: [{
        index: 0,
        evidenceSourceRefs: ['M0001'],
        reason: 'Legacy missing judgment.',
        draft: { memories: [validRelationshipDraft], entities: linqingDecl },
      }],
    },
    generator: async () => { resumeCalls++; return { output: { results: [] } }; },
  });
  assert.equal(resumeCalls, 0);
  assert.equal(resumed.memories.length, 1);
  assert.equal(resumed.memories[0].stateFamily, 'relationship');
  assert.equal(resumed.state, null);

  // active model repair strips relationshipJudgmentGuidance, keeps relationshipCandidates, accepts judgment-free output, and drops requireRelationshipJudgment from returned state.
  let seenRequest = null;
  const repaired = await repairExtractionCandidates({
    repository,
    state: {
      agentId: AGENT_ID,
      messages,
      participants,
      requireRelationshipJudgment: true,
      candidates: [
        {
          index: 0,
          evidenceSourceRefs: ['M0001'],
          reason: 'Missing entity declaration for E1.',
          draft: { memories: [validRelationshipDraft] },
        },
        {
          index: 1,
          evidenceSourceRefs: ['M0001'],
          reason: 'Needs follow-up.',
          draft: { memories: [{ ...validRelationshipDraft, content: '林青明天去上海。', confidence: -1 }] },
        },
      ],
    },
    generator: async request => {
      seenRequest = request;
      return {
        output: {
          entities: linqingDecl,
          results: [
            { candidateIndex: 0, status: 'repaired', memories: [validRelationshipDraft] },
            { candidateIndex: 1, status: 'pending', reason: 'Still ambiguous.' },
          ],
        },
      };
    },
  });
  assert.ok(seenRequest);
  assert.doesNotMatch(seenRequest.systemPrompt, /same_person|roleCode|target\.judgment/u);
  const parsedInput = JSON.parse(seenRequest.input);
  assert.ok(Array.isArray(parsedInput.relationshipCandidates) && parsedInput.relationshipCandidates.length >= 1);
  assert.equal(repaired.memories.length, 1);
  assert.equal(repaired.memories[0].stateFamily, 'relationship');
  assert.ok(repaired.state);
  assert.equal(Object.hasOwn(repaired.state, 'requireRelationshipJudgment'), false);

  // retryCompanionExtractionRepair strips legacy requireRelationshipJudgment before re-persisting unfinished candidates.
  const occurredAt = '2026-08-04T09:00:00.000Z';
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: event({ occurredAt, knownAt: occurredAt, content: { text: '林青明天去开会。' } }),
  });
  const first = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator: async request => ({
      output: extractionModelFixture(request.schemaName === 'long-term-memory-extraction-v4'
        ? { memories: [generatedEventCandidate({ sourceRefs: ['M0001'], content: '林青去开会。', confidence: -1 })] }
        : { results: [] }),
    }),
  });
  const task = repository.getMaintenanceTask(AGENT_ID, first.generationDiagnostics.failureReviewTaskId);
  const legacyTask = {
    ...task,
    payload: {
      ...task.payload,
      extractionRepair: {
        ...task.payload.extractionRepair,
        requireRelationshipJudgment: true,
      },
    },
  };
  let retryPrompt = '';
  const retried = await retryCompanionExtractionRepair({
    repository,
    agentId: AGENT_ID,
    task: legacyTask,
    identity: IDENTITY,
    completedAt: '2026-08-05T09:00:00.000Z',
    generator: async request => {
      retryPrompt = request.systemPrompt;
      return { output: { results: [{ candidateIndex: legacyTask.payload.extractionRepair.candidates[0].index, status: 'pending', reason: 'Still needs detail.' }] } };
    },
  });
  assert.doesNotMatch(retryPrompt, /same_person|roleCode|target\.judgment/u);
  assert.ok(retried.failureReviewTask);
  const persistedRepair = repository.getMaintenanceTask(AGENT_ID, retried.failureReviewTask.id).payload.extractionRepair;
  assert.ok(persistedRepair);
  assert.equal(Object.hasOwn(persistedRepair, 'requireRelationshipJudgment'), false);
});
