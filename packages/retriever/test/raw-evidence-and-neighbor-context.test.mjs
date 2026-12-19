import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MemoryRepository,
  UTTERANCE_EMBEDDING_MINIMUM_WEIGHT,
  materializeStateEvidenceMemory,
  openMemoryDatabase,
} from '@suzu-memory/core';
import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import { MemoryService } from '../../service/src/index.mjs';
import { createMemorySearchSession } from '../../service/src/search-session.mjs';
import {
  applyRawEvidencePolicy,
  fuseCandidateLanes,
  resolveRecallSlotQuota,
} from '../src/candidate-selection.mjs';
import { closeRetrievalWorker, retrieveMemories } from '../src/index.mjs';
import { renderRecallOutput } from '../src/context-renderer.mjs';

const AGENT_ID = 'raw-evidence-neighbor-agent';
const BASE_TIME = '2026-10-08T09:00:00Z';

function createFixture(t) {
  const directory = createTestDirectory(path.join(os.tmpdir(), 'suzu-raw-neighbor-'));
  const databasePath = path.join(directory, 'memory.db');
  const repository = new MemoryRepository(closeAfterTests(openMemoryDatabase(databasePath)));
  t.after(() => closeRetrievalWorker(databasePath));

  const embeddingProvider = Object.assign(
    async () => ({ model: 'test-embed', dimensions: 2, vector: [1, 0], usage: {} }),
    {
      model: 'test-embed',
      dimensions: 2,
      embedMany: async texts => ({
        model: 'test-embed',
        dimensions: 2,
        vectors: texts.map(() => [1, 0]),
        usage: {},
      }),
    },
  );

  function indexVector(memoryId, similarity, { sourceMemoryIds = [memoryId] } = {}) {
    const clamped = Math.max(-1, Math.min(1, Number(similarity)));
    repository.upsertEmbedding({
      memoryId,
      agentId: AGENT_ID,
      model: 'test-embed',
      dimensions: 2,
      vector: [clamped, Math.sqrt(Math.max(0, 1 - clamped * clamped))],
      textHash: memoryId,
      sourceMemoryIds,
    });
  }

  function addSource(externalId, content, { occurredAt = BASE_TIME, metadata = {} } = {}) {
    return repository.upsertSource({
      agentId: AGENT_ID,
      externalId,
      sourceKind: 'conversation',
      occurredAt,
      content,
      metadata,
    }).id;
  }

  function addMemory(id, content, {
    kind = 'event',
    layer,
    subjectRole = 'user',
    subjectKey = 'user-1',
    perspective = '',
    importance = 0.7,
    recordedAt = BASE_TIME,
    eventStart = BASE_TIME,
    eventDate = null,
    worldId,
    worldFrame,
    reality,
    metadata = {},
    sources = [],
    similarity = null,
  } = {}) {
    const isUtterance = kind === 'utterance';
    const node = repository.upsertMemory({
      agentId: AGENT_ID,
      id,
      kind,
      layer: layer || (isUtterance ? 'evidence' : 'episodic'),
      subjectRole,
      subjectKey,
      perspective,
      importance,
      recordedAt,
      eventStart,
      eventDate,
      ...(worldId !== undefined && { worldId }),
      ...(worldFrame !== undefined && { worldFrame }),
      ...(reality !== undefined && { reality }),
      content,
      metadata,
    });
    for (const sourceId of sources) {
      repository.linkSource(id, sourceId, isUtterance ? 'verbatim' : 'evidence');
    }
    if (similarity !== null) indexVector(id, similarity);
    return node;
  }

  function linkFollowedBy(fromMemoryId, toMemoryId, weight = 1) {
    repository.upsertEdge({
      agentId: AGENT_ID,
      fromMemoryId,
      toMemoryId,
      relation: 'followed_by',
      weight,
      confidence: 1,
    });
  }

  const recall = (query, options = {}, extra = {}) => retrieveMemories({
    databasePath,
    agentId: AGENT_ID,
    query,
    embeddingProvider,
    options: { execution: 'inline', ...options },
    ...extra,
  });

  return { databasePath, repository, addSource, addMemory, linkFollowedBy, indexVector, recall, embeddingProvider };
}

test('applyRawEvidencePolicy enforces tiered multipliers, lexical/anchor exemptions, and lane fusion flags', () => {
  assert.equal(UTTERANCE_EMBEDDING_MINIMUM_WEIGHT, 0.65);

  const candidates = [
    { node: { id: 'dist-event', kind: 'event', importance: 0.7, recorded_at: BASE_TIME }, score: 1.0 },
    { node: { id: 'user-raw', kind: 'utterance', subject_role: 'user', importance: 0.7, recorded_at: BASE_TIME }, score: 1.0 },
    {
      node: {
        id: 'state-evidence-1',
        kind: 'fact',
        layer: 'evidence',
        metadata: { stateEvidence: { kind: 'statement', memoryId: 'user-raw' } },
        importance: 0.7,
        recorded_at: BASE_TIME,
      },
      score: 1.0,
    },
    {
      node: {
        id: 'preference-evidence-1',
        kind: 'fact',
        layer: 'evidence',
        metadata: { preferenceEvidence: { kind: 'statement', memoryId: 'user-raw' } },
        importance: 0.7,
        recorded_at: BASE_TIME,
      },
      score: 1.0,
    },
    { node: { id: 'companion-raw', kind: 'utterance', subject_role: 'agent', importance: 0.7, recorded_at: BASE_TIME }, score: 1.0 },
    {
      node: { id: 'anchor-user', kind: 'utterance', subject_role: 'user', importance: 0.7, recorded_at: BASE_TIME },
      score: 1.0,
      continuationAnchor: true,
    },
    {
      node: { id: 'anchor-agent', kind: 'utterance', subject_role: 'agent', importance: 0.7, recorded_at: BASE_TIME },
      score: 1.0,
      continuationAnchor: true,
    },
    {
      node: { id: 'exact-phrase-u', kind: 'utterance', subject_role: 'user', importance: 0.7, recorded_at: BASE_TIME },
      score: 1.0,
      lexical: { exactPhrase: true, overlap: 2, score: 10, admissionScore: 10, queryTerms: ['北山', '观景台'], matchedTerms: ['北山', '观景台'] },
    },
    {
      node: { id: 'exact-long-term-u', kind: 'utterance', subject_role: 'user', importance: 0.7, recorded_at: BASE_TIME },
      score: 1.0,
      lexical: { exactPhrase: true, overlap: 1, score: 11, admissionScore: 11, queryTerms: ['lighthouse'], matchedTerms: ['lighthouse'] },
    },
    {
      node: { id: 'exact-short-word-u', kind: 'utterance', subject_role: 'user', importance: 0.7, recorded_at: BASE_TIME },
      score: 1.0,
      lexical: { exactPhrase: true, overlap: 1, score: 9, admissionScore: 9, queryTerms: ['钥匙'], matchedTerms: ['钥匙'] },
    },
    {
      node: { id: 'high-coverage-u', kind: 'utterance', subject_role: 'user', importance: 0.7, recorded_at: BASE_TIME },
      score: 1.0,
      lexical: { exactPhrase: false, overlap: 3, coverage: 0.9, score: 8, admissionScore: 8, queryTerms: ['陶艺', '拉坯', '釉料'], matchedTerms: ['陶艺', '拉坯', '釉料'] },
    },
    {
      node: { id: 'companion-exact-u', kind: 'utterance', subject_role: 'agent', importance: 0.7, recorded_at: BASE_TIME },
      score: 1.0,
      lexical: { exactPhrase: true, overlap: 2, score: 12, admissionScore: 12, queryTerms: ['北山', '观景台'], matchedTerms: ['北山', '观景台'] },
    },
  ];

  const scaled = applyRawEvidencePolicy(candidates);
  const byId = new Map(scaled.map(item => [item.node.id, item]));

  assert.equal(byId.get('dist-event').score, 1.0);
  assert.equal(byId.get('anchor-user').score, 1.0);
  assert.equal(byId.get('anchor-agent').score, 1.0);
  assert.equal(byId.get('exact-phrase-u').score, 1.0);
  assert.equal(byId.get('exact-long-term-u').score, 1.0);
  assert.equal(byId.get('high-coverage-u').score, 1.0);

  assert.ok(Math.abs(byId.get('exact-short-word-u').score - 0.8) < 1e-9);
  assert.ok(Math.abs(byId.get('user-raw').score - 0.8) < 1e-9);
  assert.ok(Math.abs(byId.get('state-evidence-1').score - 0.8) < 1e-9);
  assert.ok(Math.abs(byId.get('preference-evidence-1').score - 0.8) < 1e-9);
  assert.ok(Math.abs(byId.get('user-raw').routeContributions['raw-evidence'] + 0.2) < 1e-9);

  assert.ok(Math.abs(byId.get('companion-raw').score - 0.65) < 1e-9);
  assert.ok(Math.abs(byId.get('companion-exact-u').score - 0.65) < 1e-9);
  assert.ok(Math.abs(byId.get('companion-raw').routeContributions['companion-utterance'] + 0.35) < 1e-9);

  // Lowering rawEvidenceScoreMultiplier below 0.65 cascades to companion unless explicitly overridden
  const stricter = applyRawEvidencePolicy([
    { node: { id: 'u', kind: 'utterance', subject_role: 'user', recorded_at: BASE_TIME }, score: 1.0 },
    { node: { id: 'a', kind: 'utterance', subject_role: 'agent', recorded_at: BASE_TIME }, score: 1.0 },
  ], { rawEvidenceScoreMultiplier: 0.5 });
  const stricterById = new Map(stricter.map(item => [item.node.id, item]));
  assert.ok(Math.abs(stricterById.get('u').score - 0.5) < 1e-9);
  assert.ok(Math.abs(stricterById.get('a').score - 0.5) < 1e-9);

  const explicitCompanion = applyRawEvidencePolicy([
    { node: { id: 'u', kind: 'utterance', subject_role: 'user', recorded_at: BASE_TIME }, score: 1.0 },
    { node: { id: 'a', kind: 'utterance', subject_role: 'agent', recorded_at: BASE_TIME }, score: 1.0 },
  ], { rawEvidenceScoreMultiplier: 0.5, companionUtteranceScoreMultiplier: 1 });
  const explicitById = new Map(explicitCompanion.map(item => [item.node.id, item]));
  assert.ok(Math.abs(explicitById.get('u').score - 0.5) < 1e-9);
  assert.equal(explicitById.get('a').score, 1.0);

  // fuseCandidateLanes preserves neighborBoostedUtterance when winner also has no direct self hit
  const fusedPreserved = fuseCandidateLanes(
    [{ node: { id: 'nb-u', kind: 'utterance', importance: 0.5, recorded_at: BASE_TIME }, score: 0.4, neighborBoostedUtterance: true }],
    [{ node: { id: 'nb-u', kind: 'utterance', importance: 0.5, recorded_at: BASE_TIME }, score: 0.7, admission: 'graph-linked' }],
    5,
  );
  assert.equal(fusedPreserved[0].neighborBoostedUtterance, true);

  const fusedClearedByDirectHit = fuseCandidateLanes(
    [{ node: { id: 'nb-u', kind: 'utterance', importance: 0.5, recorded_at: BASE_TIME }, score: 0.4, neighborBoostedUtterance: true }],
    [{
      node: { id: 'nb-u', kind: 'utterance', importance: 0.5, recorded_at: BASE_TIME },
      score: 0.9,
      lexical: { overlap: 2, exactPhrase: false },
    }],
    5,
  );
  assert.equal(fusedClearedByDirectHit[0].neighborBoostedUtterance, undefined);

  const fusedClearedByAnchor = fuseCandidateLanes(
    [{ node: { id: 'nb-u', kind: 'utterance', importance: 0.5, recorded_at: BASE_TIME }, score: 0.4, neighborBoostedUtterance: true }],
    [{ node: { id: 'nb-u', kind: 'utterance', importance: 0.5, recorded_at: BASE_TIME }, score: 1.0, continuationAnchor: true }],
    5,
  );
  assert.equal(fusedClearedByAnchor[0].neighborBoostedUtterance, undefined);
});

test('distilled memories outrank user raw evidence and companion utterances across ordinary and graph paths', async t => {
  const { addSource, addMemory, recall } = createFixture(t);
  const srcEvent = addSource('s-event', '周末在青石书店整理旧画册。');
  const srcFact = addSource('s-fact', '青石书店二楼靠窗位置常放旧画册。');
  const srcUser = addSource('s-user', '周末去青石书店翻到了不少旧画册。');
  const srcState = addSource('s-state', '青石书店旧画册状态原话记录。');
  const srcPref = addSource('s-pref', '青石书店旧画册偏好原话记录。');
  const srcAgent = addSource('s-agent', '青石书店那批旧画册是不是绝版了？');

  addMemory('dist-event', '周末在青石书店整理了一批旧画册。', {
    kind: 'event', layer: 'episodic', sources: [srcEvent], similarity: 0.88, importance: 0.7,
  });
  addMemory('dist-fact', '青石书店二楼窗边长期陈列旧画册。', {
    kind: 'fact', layer: 'semantic', sources: [srcFact], similarity: 0.88, importance: 0.7,
  });
  addMemory('user-u', '周末去青石书店翻到了不少旧画册。', {
    kind: 'utterance', subjectRole: 'user', sources: [srcUser], similarity: 0.88, importance: 0.7,
  });
  addMemory('state-evidence-book', '青石书店旧画册相关的自述证据。', {
    kind: 'fact', layer: 'evidence', sources: [srcState], similarity: 0.88, importance: 0.7,
    metadata: { stateEvidence: { kind: 'statement', memoryId: 'missing-u-1' } },
  });
  addMemory('preference-evidence-book', '青石书店旧画册相关的偏好证据。', {
    kind: 'fact', layer: 'evidence', sources: [srcPref], similarity: 0.88, importance: 0.7,
    metadata: { preferenceEvidence: { kind: 'statement', memoryId: 'missing-u-2' } },
  });
  addMemory('agent-u', '青石书店那批旧画册是不是绝版了？', {
    kind: 'utterance', subjectRole: 'agent', subjectKey: AGENT_ID, sources: [srcAgent], similarity: 0.88, importance: 0.7,
  });

  const normal = await recall('青石书店 旧画册 整理', {
    maximumReturnedCandidates: 10,
    fullCandidateAudit: true,
  });
  const byId = new Map(normal.candidates.map(c => [c.memoryId, c]));
  assert.ok(byId.get('dist-event').score > byId.get('user-u').score);
  assert.ok(byId.get('dist-fact').score > byId.get('user-u').score);
  assert.ok(byId.get('dist-fact').score > byId.get('state-evidence-book').score);
  assert.ok(byId.get('dist-fact').score > byId.get('preference-evidence-book').score);
  assert.ok(byId.get('user-u').score > byId.get('agent-u').score);

  const auditById = new Map(normal.seedRouting.candidates.map(c => [c.memoryId, c]));
  assert.ok(auditById.get('user-u').routeContributions['raw-evidence'] < 0);
  assert.ok(auditById.get('state-evidence-book').routeContributions['raw-evidence'] < 0);
  assert.ok(auditById.get('preference-evidence-book').routeContributions['raw-evidence'] < 0);
  assert.ok(auditById.get('agent-u').routeContributions['companion-utterance'] < 0);
  assert.equal(auditById.get('dist-fact').routeContributions['raw-evidence'], undefined);

  // rawEvidenceScoreMultiplier: 1 turns off non-companion raw evidence downweighting
  const rawDisabled = await recall('青石书店 旧画册 整理', {
    maximumReturnedCandidates: 10,
    rawEvidenceScoreMultiplier: 1,
  });
  const rawDisabledById = new Map(rawDisabled.candidates.map(c => [c.memoryId, c]));
  assert.ok(Math.abs(byId.get('user-u').score - rawDisabledById.get('user-u').score * 0.8) < 1e-6);
  assert.ok(Math.abs(byId.get('state-evidence-book').score - rawDisabledById.get('state-evidence-book').score * 0.8) < 1e-6);
  assert.ok(Math.abs(byId.get('agent-u').score - rawDisabledById.get('agent-u').score) < 1e-6);

  // Graph-expanded distilled neighbor outranks graph-expanded user utterance under equal edge weights
  const graphFixture = createFixture(t);
  graphFixture.addMemory('seed-event', '在梧桐咖啡馆办了一场旧书交换会。', {
    kind: 'event', similarity: 0.98, importance: 0.9,
  });
  graphFixture.addMemory('graph-distilled', '活动结束后把剩余读物捐给了社区阅览室。', {
    kind: 'fact', layer: 'semantic', similarity: 0.1, importance: 0.5,
  });
  graphFixture.addMemory('graph-user-u', '当时顺手把多余的几本也打包带走了。', {
    kind: 'utterance', subjectRole: 'user', similarity: 0.1, importance: 0.5,
  });
  graphFixture.repository.upsertEdge({
    agentId: AGENT_ID, fromMemoryId: 'seed-event', toMemoryId: 'graph-distilled',
    relation: 'associated_with', weight: 1, confidence: 1,
  });
  graphFixture.repository.upsertEdge({
    agentId: AGENT_ID, fromMemoryId: 'seed-event', toMemoryId: 'graph-user-u',
    relation: 'supported_by', weight: 1, confidence: 1,
  });
  const graphResult = await graphFixture.recall('梧桐咖啡馆 旧书交换会', {
    maximumCandidates: 1,
    maximumContextMemories: 2,
  });
  assert.deepEqual(graphResult.records.map(r => r.memoryId), ['seed-event', 'graph-distilled']);
});

test('neighbor-boosted utterances are downweighted without hurting standalone semantic utterances, including speaker-only entity matches', async t => {
  const { repository, addSource, addMemory, linkFollowedBy, indexVector, recall } = createFixture(t);
  repository.ensureActorEntity({
    agentId: AGENT_ID, actorRole: 'user', actorKey: 'user-1', displayName: '林夏',
  });
  repository.ensureActorEntity({
    agentId: AGENT_ID, actorRole: 'agent', actorKey: AGENT_ID, displayName: '阿宁',
  });

  const sBefore = addSource('nb-before', '昨晚去北山观景台看了一整晚流星雨。', { occurredAt: '2026-10-08T10:00:00Z' });
  const sCenter = addSource('nb-center', '真的太震撼了，一直拍到手机快没电。', { occurredAt: '2026-10-08T10:01:00Z' });
  const sAfter = addSource('nb-after', '下个月想再带三脚架去北山观景台拍一次。', { occurredAt: '2026-10-08T10:02:00Z' });
  const sStandalone = addSource('nb-standalone', '昨晚在山顶仰望夜空，满天光点划过。', { occurredAt: '2026-10-08T10:03:00Z' });
  const sLowWeight = addSource('nb-low-center', '当时冷得直哆嗦但还是不想下山。', { occurredAt: '2026-10-08T10:04:00Z' });
  const sLowNeighbor = addSource('nb-low-prev', '北山观景台晚上风很大。', { occurredAt: '2026-10-08T10:03:30Z' });

  addMemory('u-before', '昨晚去北山观景台看了一整晚流星雨。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T10:00:00Z', recordedAt: '2026-10-08T10:00:00Z',
    sources: [sBefore], importance: 0.7,
  });
  addMemory('u-center', '真的太震撼了，一直拍到手机快没电。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T10:01:00Z', recordedAt: '2026-10-08T10:01:00Z',
    sources: [sCenter], importance: 0.7,
  });
  addMemory('u-after', '下个月想再带三脚架去北山观景台拍一次。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T10:02:00Z', recordedAt: '2026-10-08T10:02:00Z',
    sources: [sAfter], importance: 0.7,
  });
  linkFollowedBy('u-before', 'u-center', 0.9);
  linkFollowedBy('u-center', 'u-after', 0.9);
  indexVector('u-before', 0.2);
  indexVector('u-center', 0.88);
  indexVector('u-after', 0.2);

  // Standalone semantic paraphrase with NO followed_by neighbors
  addMemory('u-standalone', '昨晚在山顶仰望夜空，满天光点划过。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T10:03:00Z', recordedAt: '2026-10-08T10:03:00Z',
    sources: [sStandalone], similarity: 0.88, importance: 0.7,
  });

  // Utterance with only a sub-threshold followed_by edge (< 0.65)
  addMemory('u-low-prev', '北山观景台晚上风很大。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T10:03:30Z', recordedAt: '2026-10-08T10:03:30Z',
    sources: [sLowNeighbor], importance: 0.7,
  });
  addMemory('u-low-center', '当时冷得直哆嗦但还是不想下山。', {
    kind: 'utterance', subjectRole: 'user', subjectKey: 'user-1', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T10:04:00Z', recordedAt: '2026-10-08T10:04:00Z',
    sources: [sLowWeight], importance: 0.7,
  });
  linkFollowedBy('u-low-prev', 'u-low-center', 0.4);
  indexVector('u-low-prev', 0.2);
  indexVector('u-low-center', 0.88);

  // Query includes speaker "我" + topic "北山观景台 流星雨" -> triggers subjectWithTopic non-independent entity hit on u-center
  const result = await recall('我去北山观景台看流星雨的感受', {
    maximumReturnedCandidates: 10,
    maximumContextMemories: 5,
    fullCandidateAudit: true,
  }, {
    queryPerspective: { speakerRole: 'user', speakerKey: 'user-1', speakerNames: ['林夏'] },
  });

  const byId = new Map(result.candidates.map(c => [c.memoryId, c]));
  const auditById = new Map(result.seedRouting.candidates.map(c => [c.memoryId, c]));

  assert.equal(byId.get('u-center').neighborBoostedUtterance, true);
  assert.ok(auditById.get('u-center').routeContributions['neighbor-boosted-utterance'] < 0);
  assert.equal(byId.get('u-standalone').neighborBoostedUtterance, undefined);
  assert.equal(auditById.get('u-standalone').routeContributions['neighbor-boosted-utterance'], undefined);
  assert.equal(byId.get('u-low-center').neighborBoostedUtterance, undefined);
  assert.equal(auditById.get('u-low-center').routeContributions['neighbor-boosted-utterance'], undefined);

  assert.ok(byId.get('u-standalone').score > byId.get('u-center').score);
  assert.ok(Math.abs(byId.get('u-center').score - byId.get('u-standalone').score * 0.75) < 1e-6);

  // Turning off neighborBoostedUtteranceScoreMultiplier removes extra penalty while keeping context completion
  const noNeighborPenalty = await recall('我去北山观景台看流星雨的感受', {
    maximumReturnedCandidates: 10,
    maximumContextMemories: 5,
    neighborBoostedUtteranceScoreMultiplier: 1,
  }, {
    queryPerspective: { speakerRole: 'user', speakerKey: 'user-1', speakerNames: ['林夏'] },
  });
  const noPenaltyById = new Map(noNeighborPenalty.candidates.map(c => [c.memoryId, c]));
  assert.ok(Math.abs(noPenaltyById.get('u-center').score - noPenaltyById.get('u-standalone').score) < 1e-6);
});

test('selected neighbor-boosted utterances attach bidirectional neighbors in order, preserve bilingual/session rendering, and track eventSources', async t => {
  const { databasePath, repository, addMemory, linkFollowedBy, indexVector, recall } = createFixture(t);
  const service = new MemoryService({ databasePath, agentId: AGENT_ID, defaults: { createPrimaryRelationship: false } });
  t.after(() => service.close());
  repository.ensureActorEntity({
    agentId: AGENT_ID, actorRole: 'user', actorKey: 'user-1', displayName: '林夏',
  });
  repository.ensureActorEntity({
    agentId: AGENT_ID, actorRole: 'agent', actorKey: AGENT_ID, displayName: '阿宁',
  });

  const owner = 'scope-owner-1';
  const sourceScope = { owner, agentId: AGENT_ID, eventUpperBound: 10, clears: [] };
  const world = { reality: 'real', worldId: 'home', worldFrame: 'physical' };
  const scopedItems = [
    { seq: 1, externalId: 'src-prev-0', content: '早些时候在研究周末天气预报。', occurredAt: '2026-10-08T11:00:00Z' },
    { seq: 2, externalId: 'src-prev-1', content: '下午去陶艺工作坊试了拉坯机。', occurredAt: '2026-10-08T11:01:00Z' },
    { seq: 3, externalId: 'src-prev-2', content: '听起来陶艺工作坊的拉坯挺考验手稳的？', occurredAt: '2026-10-08T11:02:00Z' },
    { seq: 4, externalId: 'src-center', content: '没错，一开始歪了好几次差点放弃。', occurredAt: '2026-10-08T11:03:00Z' },
    { seq: 5, externalId: 'src-next-1', content: '后来师傅帮忙调慢转速才做出了一个小茶杯。', occurredAt: '2026-10-08T11:04:00Z' },
    { seq: 6, externalId: 'src-next-2', content: '成品下周烧好后可以去陶艺工作坊自取。', occurredAt: '2026-10-08T11:05:00Z' },
    { seq: 7, externalId: 'src-next-3', content: '晚上顺路去买了点水果回家。', occurredAt: '2026-10-08T11:06:00Z' },
  ];
  const { events } = service.appendEventSources({
    scope: sourceScope,
    events: scopedItems.map(item => ({
      occurredAt: item.occurredAt,
      content: { text: item.content },
      source: {
        version: 1,
        owner,
        eventId: `evt-${item.seq}`,
        commitSequence: item.seq,
        spaceId: 'workshop',
        eventType: 'message.created',
        recipientAgentId: AGENT_ID,
        sender: { kind: 'local-user', id: 'user-1' },
        topology: { kind: 'space' },
      },
    })),
  });
  const [sPrevOld, sPrev1, sPrev2, sCenter, sNext1, sNext2, sNextFar] = scopedItems.map((item, index) => (
    repository.upsertSource({
      agentId: AGENT_ID,
      externalId: item.externalId,
      sourceKind: 'conversation',
      occurredAt: item.occurredAt,
      content: item.content,
      ...world,
      metadata: { inputEventIds: [events[index].id] },
    }).id
  ));

  addMemory('nb-prev-0', '早些时候在研究周末天气预报。', {
    ...world, kind: 'utterance', subjectRole: 'user', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T11:00:00Z', recordedAt: '2026-10-08T11:00:00Z', sources: [sPrevOld],
  });
  addMemory('nb-prev-1', '下午去陶艺工作坊试了拉坯机。', {
    ...world, kind: 'utterance', subjectRole: 'user', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T11:01:00Z', recordedAt: '2026-10-08T11:01:00Z', sources: [sPrev1],
  });
  addMemory('nb-prev-2', '听起来陶艺工作坊的拉坯挺考验手稳的？', {
    ...world, kind: 'utterance', subjectRole: 'agent', subjectKey: AGENT_ID, metadata: { speaker: '阿宁' },
    eventStart: '2026-10-08T11:02:00Z', recordedAt: '2026-10-08T11:02:00Z', sources: [sPrev2],
  });
  addMemory('nb-center', '没错，一开始歪了好几次差点放弃。', {
    ...world, kind: 'utterance', subjectRole: 'user', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T11:03:00Z', recordedAt: '2026-10-08T11:03:00Z', sources: [sCenter],
  });
  addMemory('nb-next-1', '后来师傅帮忙调慢转速才做出了一个小茶杯。', {
    ...world, kind: 'utterance', subjectRole: 'user', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T11:04:00Z', recordedAt: '2026-10-08T11:04:00Z', sources: [sNext1],
  });
  addMemory('nb-next-2', '成品下周烧好后可以去陶艺工作坊自取。', {
    ...world, kind: 'utterance', subjectRole: 'user', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T11:05:00Z', recordedAt: '2026-10-08T11:05:00Z', sources: [sNext2],
  });
  addMemory('nb-next-3', '晚上顺路去买了点水果回家。', {
    ...world, kind: 'utterance', subjectRole: 'user', metadata: { speaker: '林夏' },
    eventStart: '2026-10-08T11:06:00Z', recordedAt: '2026-10-08T11:06:00Z', sources: [sNextFar],
  });

  // 3 incoming edges & 3 outgoing edges: only closest 2 per direction should attach, in chronological order
  linkFollowedBy('nb-prev-0', 'nb-center', 0.9);
  linkFollowedBy('nb-prev-1', 'nb-center', 0.9);
  linkFollowedBy('nb-prev-2', 'nb-center', 0.9);
  linkFollowedBy('nb-center', 'nb-next-1', 0.9);
  linkFollowedBy('nb-center', 'nb-next-2', 0.9);
  linkFollowedBy('nb-center', 'nb-next-3', 0.9);
  indexVector('nb-prev-0', 0.1);
  indexVector('nb-prev-1', 0.1);
  indexVector('nb-prev-2', 0.1);
  indexVector('nb-center', 0.95);
  indexVector('nb-next-1', 0.1);
  indexVector('nb-next-2', 0.1);
  indexVector('nb-next-3', 0.1);

  const inline = await recall('手作泥塑杯子体验', {
    maximumContextMemories: 1,
    language: 'zh',
    execution: 'inline',
  }, { world: { id: 'home', frame: 'physical' }, sourceScope });
  const worker = await recall('手作泥塑杯子体验', {
    maximumContextMemories: 1,
    language: 'zh',
    execution: 'worker',
  }, { world: { id: 'home', frame: 'physical' }, sourceScope });

  assert.equal(inline.records.length, 1);
  assert.equal(worker.context, inline.context);
  assert.deepEqual(worker.records.map(r => r.contextNeighborMemoryIds), inline.records.map(r => r.contextNeighborMemoryIds));

  const record = inline.records[0];
  assert.equal(record.memoryId, 'nb-center');
  assert.deepEqual(new Set(worker.trace.metadata.evidenceMemoryIds),
    new Set([record.memoryId, 'nb-prev-1', 'nb-prev-2', 'nb-next-1', 'nb-next-2']));
  assert.deepEqual(record.contextNeighborMemoryIds, ['nb-prev-1', 'nb-prev-2', 'nb-next-1', 'nb-next-2']);

  // Chronological order: preceding neighbors -> primary -> following neighbors
  const idxPrev1 = record.text.indexOf('相邻上文：');
  const idxPrev2 = record.text.indexOf('听起来陶艺工作坊的拉坯挺考验手稳的？');
  const idxPrimary = record.text.indexOf('没错，一开始歪了好几次差点放弃。');
  const idxNext1 = record.text.indexOf('相邻下文：');
  const idxNext2 = record.text.indexOf('成品下周烧好后可以去陶艺工作坊自取。');
  assert.ok(idxPrev1 >= 0 && idxPrev1 < idxPrev2 && idxPrev2 < idxPrimary && idxPrimary < idxNext1 && idxNext1 < idxNext2);
  // Companion neighbor keeps its non-fact warning label and scoped person projection
  assert.match(record.text, /相邻上文：\[[^\]]+\] \[助手当时猜测\/建议（非用户确认事实）\] (?:阿宁|记忆拥有者)：听起来陶艺工作坊/u);
  assert.match(record.text, /相邻上文：\[[^\]]+\] 用户（林夏）：下午去陶艺工作坊试了拉坯机。/u);
  // Distant 3rd neighbors outside closest-2 cap are excluded
  assert.doesNotMatch(record.text, /周末天气预报|顺路去买了点水果/u);

  // Event source provenance includes center + all 4 attached neighbors in both record and fragment
  const recordEventIds = new Set(record.eventSources.map(source => source.eventId));
  const fragmentEventIds = new Set(inline.fragments[0].eventSources.map(source => source.eventId));
  for (const expected of ['evt-2', 'evt-3', 'evt-4', 'evt-5', 'evt-6']) {
    assert.ok(recordEventIds.has(expected), `missing ${expected} in record.eventSources`);
    assert.ok(fragmentEventIds.has(expected), `missing ${expected} in fragment.eventSources`);
  }

  // Search session person projection encodes speakers inside attached neighbors and decodes cleanly
  const memory = {
    agentId: AGENT_ID,
    withRepository: read => read(repository),
    search: (query, { anchors, options, signal }) => recall(query, { ...options, execution: 'inline' }, {
      anchorMemoryIds: anchors, signal, world: { id: 'home', frame: 'physical' }, sourceScope,
    }),
  };
  const session = createMemorySearchSession({
    memory,
    language: 'zh',
    maximumSearches: Infinity,
    maximumContextMemories: 1,
    searchOptions: { sourceScope },
  });
  t.after(() => session.close());
  const sessionResult = await session.execute({ query: '手作泥塑杯子体验' });
  const encodedAgent = sessionResult.text.match(/相邻上文：\[[^\]]+\] \[助手当时猜测\/建议（非用户确认事实）\] (⟦P\d+⟧)：听起来陶艺工作坊/u);
  assert.ok(encodedAgent, `expected encoded speaker in neighbor line, got:\n${sessionResult.text}`);
  const encodedUser = sessionResult.text.match(/相邻上文：\[[^\]]+\] (⟦P\d+⟧)：下午去陶艺工作坊试了拉坯机。/u);
  assert.ok(encodedUser, `expected encoded user speaker in neighbor line, got:\n${sessionResult.text}`);
  const followUp = await session.execute({ query: scopedItems[1].content });
  assert.deepEqual(followUp.memoryIds, ['nb-prev-1']);
  assert.ok(followUp.text.includes(encodedUser[1] + '：↪ m1'));
  assert.ok(!followUp.text.includes(scopedItems[1].content));
  assert.equal(session.decodeReply(`${encodedUser[1]}提到过拉坯机。`), '林夏提到过拉坯机。');

  // English rendering uses English labels with zero Han characters
  const enFixture = createFixture(t);
  enFixture.addMemory('en-prev', 'We tried throwing clay bowls at the pottery studio.', {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: 'Alice' },
    eventStart: '2026-10-08T12:00:00Z', recordedAt: '2026-10-08T12:00:00Z',
  });
  enFixture.addMemory('en-mid', 'Yeah, my first two collapsed right away.', {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: 'Alice' },
    eventStart: '2026-10-08T12:01:00Z', recordedAt: '2026-10-08T12:01:00Z',
  });
  enFixture.addMemory('en-next', 'The instructor slowed the wheel and the third cup worked.', {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: 'Alice' },
    eventStart: '2026-10-08T12:02:00Z', recordedAt: '2026-10-08T12:02:00Z',
  });
  enFixture.linkFollowedBy('en-prev', 'en-mid', 0.9);
  enFixture.linkFollowedBy('en-mid', 'en-next', 0.9);
  enFixture.indexVector('en-prev', 0.1);
  enFixture.indexVector('en-mid', 0.95);
  enFixture.indexVector('en-next', 0.1);

  const enResult = await enFixture.recall('handmade ceramic vessel class', {
    maximumContextMemories: 1,
    language: 'en',
  });
  assert.equal(enResult.records.length, 1);
  assert.deepEqual(enResult.records[0].contextNeighborMemoryIds, ['en-prev', 'en-next']);
  assert.match(enResult.context, /Preceding context: \[[^\]]+\] Alice: We tried throwing clay bowls/u);
  assert.match(enResult.context, /Following context: \[[^\]]+\] Alice: The instructor slowed the wheel/u);
  assert.doesNotMatch(enResult.context, /[\p{Script=Han}]/u);
});

const planQuote = '北极星的约定。' + '书单'.repeat(90) + '周五在青港见面。';

function pagedPlan(t, maximumContextChars) {
  const turn = { id: 'turn', kind: 'utterance', event_start: BASE_TIME,
    metadata: { speaker: '程砚' }, content: planQuote };
  const witness = { id: 'report', kind: 'fact', known_at: BASE_TIME, content: '程砚：' + planQuote,
    metadata: { preferenceEvidence: { kind: 'report', memoryId: turn.id } } };
  const extra = { ...turn, id: 'extra', content: '记得带书。' };
  const session = createMemorySearchSession({ maximumContextChars, maximumSearches: Infinity, memory: {
    search(query, { options, anchors }) {
      const nodes = { 原话: [turn], 转述: [witness, extra], 一起: [turn, witness], 追查: [extra] }[query];
      if (query === '追查') assert.deepEqual(anchors, ['report', 'turn']);
      return { status: 'ready', ...renderRecallOutput({
        nodes: nodes.filter(node => !options.excludedMemoryIds.includes(node.id)),
      }, options) };
    },
  } });
  t.after(() => session.close());
  return async (query, anchors) => {
    const page = await session.execute({ query, anchors });
    assert.ok(page.text.length <= maximumContextChars);
    return page;
  };
}

test('a quotation completed across two pages is cited by a subsequent witness', async t => {
  const read = pagedPlan(t, 160);
  const first = await read('原话'), second = await read('原话');
  assert.ok(first.records[0].nextOffset > 0);
  assert.equal(second.records[0].textOffset, first.records[0].nextOffset);
  assert.equal(second.records[0].nextOffset, null);
  assert.ok((first.text.slice(0, -1) + second.text.split('\n')[1]).endsWith(planQuote));
  const third = await read('转述');
  assert.match(third.text, /↪ m1/u);
  assert.doesNotMatch(third.text, /北极星|书单|周五/u);
  assert.ok(third.text.includes('记得带书。'));
});

test('competing records share one paged quotation and retain their own references and sources', async t => {
  const read = pagedPlan(t, 230);
  const first = await read('一起'), second = await read('一起');
  assert.deepEqual(first.memoryIds, ['turn', 'report']);
  assert.deepEqual(first.records.map(record => record.evidenceSources[0].memoryId), first.memoryIds);
  assert.deepEqual(second.memoryIds, first.memoryIds);
  assert.deepEqual(second.records.map(record => record.textOffset), first.records.map(record => record.nextOffset));
  assert.deepEqual(second.records.map(record => record.nextOffset), [null, null]);
  const original = first.records[0].text.replace(/…$/u, '') + second.records[0].text.replace(/^记忆编号：m1\n/u, '');
  assert.ok(original.endsWith(planQuote));
  for (const page of [first, second]) {
    assert.match(page.records[1].text, /↪ m1/u);
    assert.doesNotMatch(page.records[1].text, /北极星|书|单|周五/u);
  }
  assert.ok((await read('追查', ['m1', 'm2'])).text.includes('记得带书。'));
});

test('switching to a witness mid-quote cites only the delivered prefix and preserves the suffix', async t => {
  const read = pagedPlan(t, 160);
  const first = await read('原话'), witness = await read('转述'), last = await read('原话');
  assert.ok(witness.text.includes('记得带书。'));
  const prefix = first.text.slice(first.text.indexOf('北极星'), -1);
  const middle = witness.records[0].text.split('↪ m1')[1].replace(/…$/u, '');
  const suffix = last.text.split('↪ m2')[1];
  assert.equal(prefix + middle + suffix, planQuote);
});

test('a compact neighbor advances the original continuation offset when the new message still needs paging', async t => {
  const previous = { id: 'previous', kind: 'utterance', event_start: BASE_TIME,
    metadata: { speaker: '程砚' }, content: '北极星安排。'.repeat(20) };
  const current = { ...previous, id: 'current', content: '周五在青港见面。'.repeat(25) + '记得带书。' };
  const maximumContextChars = 200;
  const session = createMemorySearchSession({ maximumContextChars, maximumSearches: Infinity, memory: {
    search(query, { options }) {
      const first = query === '安排';
      return { status: 'ready', ...renderRecallOutput({ nodes: [first ? previous : current],
        utteranceContextNeighborsById: new Map([[current.id, { before: [previous] }]]) }, options) };
    },
  } });
  t.after(() => session.close());
  assert.ok((await session.execute({ query: '安排' })).text.includes(previous.content));
  const page = await session.execute({ query: '见面' });
  const continuation = await session.execute({ query: '见面' });
  assert.ok(page.text.length <= maximumContextChars && continuation.text.length <= maximumContextChars);
  assert.ok(page.records[0].nextOffset > maximumContextChars);
  assert.equal(continuation.records[0].textOffset, page.records[0].nextOffset);
  const joined = page.text.replace(/…$/u, '') + continuation.text.replace(/^记忆编号：m2\n/u, '');
  assert.doesNotMatch(joined, /北极星/u);
  assert.match(joined, /↪ m1/u);
  assert.ok(joined.endsWith(current.content));
});

test('neighbor completion deduplicates already-selected records, shared neighbors, excluded IDs, and enforces budgets without changing rawCap', async t => {
  // 1. Strict dedup: already-selected neighbor & shared unselected neighbor between two sibling utterances
  const dedup = createFixture(t);
  dedup.addMemory('d-selected-prev', '周末去植物园温室拍兰花照片。', {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: '方宁' },
    eventStart: '2026-10-09T08:00:00Z', recordedAt: '2026-10-09T08:00:00Z',
  });
  dedup.addMemory('d-first', '光线刚好特别柔和，拍得很顺手。', {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: '方宁' },
    eventStart: '2026-10-09T08:01:00Z', recordedAt: '2026-10-09T08:01:00Z',
  });
  dedup.addMemory('d-shared', '后来还在门口买了两株迷你蕨类。', {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: '方宁' },
    eventStart: '2026-10-09T08:02:00Z', recordedAt: '2026-10-09T08:02:00Z',
  });
  dedup.addMemory('d-second', '确实挺小巧的，摆窗台刚好。', {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: '方宁' },
    eventStart: '2026-10-09T08:03:00Z', recordedAt: '2026-10-09T08:03:00Z',
  });
  dedup.addMemory('d-excluded-after', '顺便约定下月初再来温室逛逛。', {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: '方宁' },
    eventStart: '2026-10-09T08:04:00Z', recordedAt: '2026-10-09T08:04:00Z',
  });
  dedup.linkFollowedBy('d-selected-prev', 'd-first', 0.9);
  dedup.linkFollowedBy('d-first', 'd-shared', 0.9);
  dedup.linkFollowedBy('d-shared', 'd-second', 0.9);
  dedup.linkFollowedBy('d-second', 'd-excluded-after', 0.9);
  dedup.indexVector('d-selected-prev', 0.96);
  dedup.indexVector('d-first', 0.76);
  dedup.indexVector('d-shared', 0.1);
  dedup.indexVector('d-second', 0.68);
  dedup.indexVector('d-excluded-after', 0.1);

  const dedupResult = await dedup.recall('植物园 温室 兰花', {
    maximumContextMemories: 3,
    excludedMemoryIds: ['d-excluded-after'],
  });
  const byId = new Map(dedupResult.records.map(r => [r.memoryId, r]));
  assert.ok(byId.has('d-selected-prev') && byId.has('d-first') && byId.has('d-second'));

  // d-selected-prev is already in records -> must NOT be attached to d-first
  // d-shared is attached to d-first -> must NOT be duplicated on d-second
  // d-excluded-after is excluded -> must NOT be attached to d-second
  assert.deepEqual(byId.get('d-first').contextNeighborMemoryIds, ['d-shared']);
  assert.equal(byId.get('d-second').contextNeighborMemoryIds, undefined);
  assert.equal(dedupResult.context.split('买了两株迷你蕨类').length - 1, 1);
  assert.equal(dedupResult.context.split('拍兰花照片').length - 1, 1);
  assert.doesNotMatch(dedupResult.context, /下月初再来温室逛逛/u);

  // 2. Budget control: oversized neighbors (>2000 chars) are not pre-clipped; roomy budget keeps full text,
  // narrow budget defers to fitRecallRecords with sectionTruncationApplied + nextOffset pagination,
  // and explicit maximumMessageChars still bounds each line.
  const budget = createFixture(t);
  const beforeTail = '青港北极星前置收尾确认。';
  const afterTail = '青港北极星后续收尾例外：周日不排期。';
  const longBefore = '前置背景描述' + '甲'.repeat(1_800) + beforeTail;
  const longAfter = '后续补充说明' + '乙'.repeat(1_800) + afterTail;
  budget.addMemory('b-prev', longBefore, {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: '程砚' },
    eventStart: '2026-10-09T09:00:00Z', recordedAt: '2026-10-09T09:00:00Z',
  });
  budget.addMemory('b-center', '好的，那就按这个节奏推进吧。', {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: '程砚' },
    eventStart: '2026-10-09T09:01:00Z', recordedAt: '2026-10-09T09:01:00Z',
  });
  budget.addMemory('b-next', longAfter, {
    kind: 'utterance', subjectRole: 'user', metadata: { speaker: '程砚' },
    eventStart: '2026-10-09T09:02:00Z', recordedAt: '2026-10-09T09:02:00Z',
  });
  budget.linkFollowedBy('b-prev', 'b-center', 0.9);
  budget.linkFollowedBy('b-center', 'b-next', 0.9);
  budget.indexVector('b-prev', 0.1);
  budget.indexVector('b-center', 0.95);
  budget.indexVector('b-next', 0.1);

  const roomy = await budget.recall('项目 排期 规划', {
    maximumContextMemories: 1,
    maximumContextChars: 5_000,
  });
  assert.equal(roomy.records.length, 1);
  assert.deepEqual(roomy.records[0].contextNeighborMemoryIds, ['b-prev', 'b-next']);
  assert.equal(roomy.outputBudget.sectionTruncationApplied, false);
  assert.equal(roomy.records[0].nextOffset, null);
  assert.ok(roomy.records[0].text.length > 3_600, `expected untruncated neighbors > 3600 chars, got ${roomy.records[0].text.length}`);
  assert.ok(roomy.records[0].text.includes(longBefore));
  assert.ok(roomy.records[0].text.includes('好的，那就按这个节奏推进吧。'));
  assert.ok(roomy.records[0].text.includes(longAfter));

  // Narrow budget triggers outer fitRecallRecords pagination and recovers full text across pages
  const pages = [];
  let recordOffsets;
  for (let step = 0; step < 6; step++) {
    const page = await budget.recall('项目 排期 规划', {
      maximumContextMemories: 1,
      maximumContextChars: 1_500,
      ...(recordOffsets ? { recordOffsets } : {}),
    });
    assert.ok(page.context.length <= 1_500);
    const rec = page.records[0];
    if (step === 0) {
      assert.equal(page.outputBudget.sectionTruncationApplied, true);
      assert.ok(rec.nextOffset > 0);
    }
    pages.push(rec.text.replace(/^记忆编号：b-center\n/u, '').replace(/…$/u, ''));
    if (rec.nextOffset === null) break;
    recordOffsets = { [rec.memoryId]: { offset: rec.nextOffset, textVersion: rec.textVersion } };
  }
  const stitched = pages.join('');
  assert.ok(pages.length >= 3);
  assert.ok(stitched.includes(longBefore));
  assert.ok(stitched.includes('好的，那就按这个节奏推进吧。'));
  assert.ok(stitched.includes(longAfter));

  const msgCapped = await budget.recall('项目 排期 规划', {
    maximumContextMemories: 1,
    maximumMessageChars: 80,
    maximumContextChars: 4_000,
  });
  const lines = msgCapped.records[0].text.split('\n').slice(1);
  assert.equal(lines.length, 3);
  for (const line of lines) {
    assert.ok(line.length <= 80, `expected each line <= 80 chars, got ${line.length}: ${line}`);
  }

  const tightContext = await budget.recall('项目 排期 规划', {
    maximumContextMemories: 1,
    maximumContextChars: 180,
  });
  assert.ok(tightContext.context.length <= 180);
  assert.equal(tightContext.outputBudget.sectionTruncationApplied, true);
  assert.ok(tightContext.records[0].nextOffset > 0);

  // 3. resolveRecallSlotQuota hard caps remain unchanged
  assert.deepEqual(resolveRecallSlotQuota(5), { maximum: 5, distilledFloor: 3, rawCap: 2 });
  assert.deepEqual(resolveRecallSlotQuota(8), { maximum: 8, distilledFloor: 6, rawCap: 2 });
  assert.deepEqual(resolveRecallSlotQuota(10), { maximum: 10, distilledFloor: 7, rawCap: 3 });
});

test('long materialized state-evidence preserves verbatim quote for exact dedup and quotation pointers across pages', async t => {
  const { databasePath, repository } = createFixture(t);
  const occurredAt = '2026-10-10T09:00:00Z';
  const filler = '沈柚在青港北极星活动筹备会上详细记录了灯光、海报与路线安排。'.repeat(12);
  const trailing = '但程岚特别强调，周末有大风预警就绝对不安排海边夜跑。';
  const fullQuote = `${filler}程岚说她平时晚上习惯在青港海滨步道慢跑。${trailing}`;
  assert.ok(fullQuote.length > 350);

  const source = repository.upsertSource({
    agentId: AGENT_ID, sourceKind: 'conversation', externalId: 'long-witness-quote',
    occurredAt, speaker: '沈柚', content: fullQuote,
    metadata: { speakerIdentity: { actorRole: 'other', actorKey: 'shenyou' } },
  });
  const turn = repository.upsertMemory({
    id: 'utt-long-witness', agentId: AGENT_ID, kind: 'utterance', layer: 'evidence',
    content: fullQuote, subjectRole: 'other', subjectKey: 'shenyou',
    reality: 'real', evidenceMode: 'imported', temporalState: 'historical',
    eventStart: occurredAt, knownAt: occurredAt, metadata: { speaker: '沈柚' },
    actorRoles: [{ role: 'speaker', actorRole: 'other', actorKey: 'shenyou', isPrimary: true, confidence: 1 }],
  });
  repository.linkSource(turn.id, source.id, 'verbatim', { authority: 'verbatim_record', sourceTrust: 1, evidenceStrength: 1 });

  const req = repository.recordStateAnalysisRequest({
    agentId: AGENT_ID, batchId: 'long-witness-batch', candidateIndex: 0,
    stateFamily: 'habit', subjectRole: 'other', subjectKey: 'entity:chenglan',
    canonicalKey: 'chenglan:jogging', targetLabel: '海滨慢跑', targetSpec: {},
    representationLayer: 'reported', evidenceMode: 'explicit',
    memoryIds: [turn.id], sourceIds: [source.id], metadata: { subjectName: '程岚' },
  });
  const run = repository.recordStateAnalysisRun({
    id: 'run-long-witness', agentId: AGENT_ID, batchId: 'long-witness-batch', stateFamily: 'habit',
    analyzerRole: 'state-judgment', subjectRole: 'other', subjectKey: 'entity:chenglan',
    canonicalKey: 'chenglan:jogging', provider: 'test', model: 'test', promptVersion: 'v1', schemaVersion: 'v1',
    inputHash: 'hash-long-witness', status: 'completed', memoryIds: [turn.id], sourceIds: [source.id],
    output: {}, metadata: { stateAnalysisRequestId: req.id },
  });
  const obs = repository.recordStateEvidenceObservation({
    id: 'obs-long-witness', agentId: AGENT_ID, batchId: 'long-witness-batch', stateFamily: 'habit',
    subjectRole: 'other', subjectKey: 'entity:chenglan', canonicalKey: 'chenglan:jogging',
    memoryId: turn.id, evidenceGroupId: 'grp-long-witness', signal: 'evidence',
    claimedDirection: 'support', effectiveDirection: 'support', qualification: 'qualified',
    confidence: 0.9, origin: 'llm', payloadSchemaVersion: 'state-judgment-v1',
    payload: {
      analysisRequest: { id: req.id },
      stateJudgment: {
        verdict: 'evidence', basis: 'report', direct: false, subjectMatch: 'same',
        targetMatch: 'exact', stance: 'affirm', time: 'current', value: '青港海滨步道慢跑', sourceIds: [source.id],
      },
    },
    sourceIds: [source.id], analysisRunIds: [run.id],
  });
  const witness = materializeStateEvidenceMemory(repository, obs)?.memory;
  assert.ok(witness);
  assert.equal(witness.content, `沈柚：${fullQuote}`);

  // Exact verbatim match lets ranked-context deduplicate utterance and witness when querying directly,
  // and lets search-session cite the already-delivered quote via pointer instead of repeating >350 chars.
  const direct = await retrieveMemories({
    databasePath, agentId: AGENT_ID, query: '程岚 青港海滨步道慢跑',
    options: { execution: 'inline', maximumContextMemories: 5, maximumContextChars: 12_000 },
  });
  assert.deepEqual(direct.records.map(r => r.memoryId), [witness.id]);
  assert.ok(direct.context.includes(trailing));

  const session = createMemorySearchSession({
    maximumContextChars: 2_000,
    maximumSearches: Infinity,
    memory: {
      search(query, { options }) {
        const nodes = query === '原话' ? [turn] : [witness];
        return {
          status: 'ready',
          ...renderRecallOutput({
            nodes: nodes.filter(node => !options.excludedMemoryIds.includes(node.id)),
          }, options),
        };
      },
    },
  });
  t.after(() => session.close());
  const first = await session.execute({ query: '原话' });
  assert.ok(first.text.includes(fullQuote));
  const second = await session.execute({ query: '转述' });
  assert.match(second.text, /↪ m1/u);
  assert.ok(!second.text.includes(trailing));
});
