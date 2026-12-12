import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '@suzu-memory/service';
import { generatePlannedStructureSummaries } from '../src/summary-service.mjs';
import { readUsageEvents } from "@suzu-memory/usage-ledger";
import { syncMemoryEmbeddings } from '@suzu-memory/embedding-indexer';
import { runSemanticTaskMaintenance } from '@suzu-memory/maintenance';
import { MemoryRepository, openMemoryDatabase, proposeMemoryStructure, resolveMemoryStructureProposal } from "@suzu-memory/core";
import {
  buildRelationSnapshot,
  buildRelationGenerationInput,
  buildStructureSnapshot,
  buildStructureGenerationInput,
  proposeStructuresForBatch,
  runMemoryConsolidation,
  prepareStructureGeneration,
  runBudgetedMemoryParts,
} from "../src/index.mjs";
import { fixture } from "./fixtures/memory-structurer-fixtures.mjs";

test('organization keeps stable people distinct across extraction requests and worlds', async t => {
  const { repository, database } = fixture();
  t.after(() => database.close());
  const agentId = 'agent-test';
  const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '来客' }).entity;
  const assistant = repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: 'assistant', displayName: '助手' }).entity;
  const world = { reality: 'fictional', worldId: 'story', worldFrame: 'fictional' };
  const character = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '来客', metadata: { world } });
  for (const [id, person, scope] of [['one', user, {}], ['two', assistant, {}], ['story', character, world]]) {
    repository.upsertMemory({ agentId, id, kind: 'event', layer: 'episodic', ...scope,
      content: { text: '人物收好了桌椅。P2-Max', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: person.id }] } });
  }
  const combined = JSON.parse(prepareStructureGeneration({ agentId, repository, memoryIds: ['one', 'two', 'story'],
    snapshotOptions: { discoverContainers: false } }).request.modelInput);
  const refs = combined.memories.map(row => row.content.match(/^⟦(P\d+)⟧收好了桌椅。P2-Max$/u)?.[1]);
  assert.equal(new Set(refs).size, 3);
  assert.ok(refs.every(ref => combined.people[ref]));
  assert.deepEqual(combined.relationships, []);
  const groups = ['episode', 'topic'].map(kind => ({ kind, memberIds: ['one', 'two'] }));
  const applied = [], failures = [];
  await generatePlannedStructureSummaries({ agentId, repository, groups, generator: async request => {
    const input = JSON.parse(request.modelInput);
    const [userRef, agentRef] = input.memories.map(row => row.content.match(/^⟦(P\d+)⟧/u)[1]);
    for (const group of input.groups) {
      assert.deepEqual(new Set(Object.keys(group.people)), new Set([userRef, agentRef]));
      assert.deepEqual(group.relationships, []);
    }
    return { output: { group1: { title: '收拾', content: '⟦' + userRef + '⟧和⟦' + agentRef + '⟧收拾了桌椅。' },
      group2: { title: '桌椅', content: '⟦' + userRef + '⟧负责桌椅。' } } };
  }, onSummary: (_group, summary) => applied.push(summary), onFailure: (_group, error) => failures.push(error) });
  assert.deepEqual(failures, []);
  assert.equal(applied.length, 2);
  assert.deepEqual(applied[0].content.personSpans.map(span => span.entity_id), [user.id, assistant.id]);
  assert.deepEqual(applied[1].content.personSpans.map(span => span.entity_id), [user.id]);
});

test('group summaries reject another group’s number and repair only that group in a fresh scope', async t => {
  const { repository, database } = fixture(), agentId = 'agent-test';
  t.after(() => database.close());
  const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '读者' }).entity;
  const assistant = repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: agentId, displayName: '助手' }).entity;
  const remember = (id, suffix, entity) => repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic',
    content: { text: '人物' + suffix, personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: entity.id }] } });
  remember('booking', '订了票。', user);
  remember('check-in', '去取票。', user);
  remember('device', '记录了商品 P20、P2P、P2-Max、P2‑Max。', assistant);
  remember('product', '整理了说明。', assistant);
  const groups = [{ kind: 'episode', memberIds: ['booking', 'check-in'] }, { kind: 'topic', memberIds: ['device', 'product'] }];
  const completed = new Map(), failures = [], calls = [];
  await generatePlannedStructureSummaries({ repository, agentId, groups, generator: async request => {
    calls.push(request.schemaName);
    const input = JSON.parse(request.modelInput ?? request.input);
    if (input.groups) {
      assert.equal(input.memories.find(row => row.content.includes('商品')).content, '⟦P2⟧记录了商品 P20、P2P、P2-Max、P2‑Max。');
      return { output: {
        group1: { title: '取票', content: '⟦P2⟧去取票。' },
        group2: { title: '商品说明', content: '⟦P2⟧记录商品 P20、P2P、P2-Max。' },
      } };
    }
    assert.match(input.previousResultProblem, /P2/u);
    assert.deepEqual(input.members.map(row => row.content), ['⟦P1⟧订了票。', '⟦P1⟧去取票。']);
    return { output: { title: '取票', content: '⟦P1⟧取到了票。' } };
  }, onSummary: (group, summary) => completed.set(group.kind, summary), onFailure: (_group, error) => failures.push(error) });
  assert.deepEqual(failures, []);
  assert.deepEqual(calls, ['memory-structure-summary-batch-v1', 'memory-structure-summary-v1']);
  assert.equal(completed.get('episode').content.text, '用户取到了票。');
  assert.deepEqual(completed.get('episode').content.personSpans.map(span => span.entity_id), [user.id]);
  assert.equal(completed.get('topic').content.text, '助手记录商品 P20、P2P、P2-Max。');
  assert.deepEqual(completed.get('topic').content.personSpans.map(span => span.entity_id), [assistant.id]);
});

test('attachment repair sends surviving evidence and completes the superseded background task', async t => {
  const { database, repository, topic } = fixture();
  t.after(() => database.close());
  for (const [id, content] of [['retained', 'They shared space news.'], ['incoming', 'They watched a rocket launch.']]) {
    repository.upsertMemory({ id, agentId: 'agent-test', kind: 'event', layer: 'episodic', content });
  }
  const attach = (id, content) => proposeMemoryStructure(repository, { agentId: 'agent-test', operation: 'attach',
    kind: 'topic', targetMemoryId: topic.id, memberIds: [id], content });
  const removed = attach('batch-dinner', 'Museum visits and dinner.');
  const retained = attach('retained', 'Museum visits, dinner and space news.');
  resolveMemoryStructureProposal(repository, { agentId: 'agent-test', proposalId: retained.id, action: 'accept' });
  resolveMemoryStructureProposal(repository, { agentId: 'agent-test', proposalId: removed.id, action: 'dismiss' });
  const repair = repository.listMaintenanceTasks('agent-test', { taskTypes: ['structure-summary'], statuses: ['pending'] })[0];
  assert.ok(repair);
  const noOp = await proposeStructuresForBatch({ repository, agentId: 'agent-test', memoryIds: ['retained', 'incoming'],
    nearbyContainerIds: [topic.id], generator: async request => {
      assert.notEqual(request.schemaName, 'memory-structure-summary-v1', 'An unchanged membership must not trigger a paid summary.');
      return { output: { proposals: [{ operation: 'attach', targetMemoryId: topic.id,
        memberIds: ['retained'], content: 'An update without any new evidence.' }] } };
    } });
  assert.equal(noOp.rejected.length, 1);
  assert.match(noOp.rejected[0].error, /at least one new member/);
  const result = await proposeStructuresForBatch({ repository, agentId: 'agent-test', memoryIds: ['incoming'],
    nearbyContainerIds: [topic.id], generator: async request => {
      if (request.schemaName === 'memory-structure-summary-v1') {
        assertMemoryTaskRequest(request);
        const input = JSON.parse(request.input);
        assert.ok(input.members.some(memory => memory.content === 'They shared space news.'));
        assert.ok(input.members.some(memory => memory.content === 'They watched a rocket launch.'));
        assert.ok(!input.members.some(memory => memory.content === repository.getMemory('batch-dinner').content));
        return { output: { title: 'Exploring space', content: 'They explore space through museum visits, news and launches.' } };
      }
      return { output: { proposals: [{ operation: 'attach', targetMemoryId: topic.id, kind: 'topic',
        memberIds: ['incoming'], content: 'An incomplete update based on the safe older summary.' }] } };
    } });
  assert.deepEqual(result.rejected, []);
  assert.equal(repository.getMemory(topic.id).content, 'They explore space through museum visits, news and launches.');
  await runSemanticTaskMaintenance({ repository, agentId: 'agent-test',
    structureGenerator: async () => { throw new Error('Superseded work must not generate.'); } });
  assert.equal(repository.getMaintenanceTask('agent-test', repair.id).status, 'completed');
  assert.equal(repository.getMemory(topic.id).content, 'They explore space through museum visits, news and launches.');
});

test('failed combined-attachment summary is billed and retry preserves one complete membership update', async t => {
  const { database, repository, topic } = fixture(); t.after(() => database.close());
  repository.upsertMemory({ id: 'later', agentId: 'agent-test', kind: 'event', layer: 'episodic', content: 'They discussed a rocket launch.' });
  const usageLedgerPath = path.join(createTestDirectory(path.join(os.tmpdir(), 'suzu-summary-usage-')), 'usage.jsonl');
  let summaryAttempts = 0;
  const generator = async request => {
    if (request.schemaName === 'memory-structure-summary-v1') {
      summaryAttempts++;
      if (summaryAttempts === 1) throw Object.assign(new Error('Summary connection failed after a paid response.'), {
        model: 'fixture', usage: { prompt_tokens: 57, completion_tokens: 9 }, requestId: 'failed-summary',
      });
      return { output: { title: 'Exploring space', content: 'They share an interest in space through museum visits and rocket launches.' },
        model: 'fixture', usage: { prompt_tokens: 59, completion_tokens: 11 }, requestId: 'successful-summary' };
    }
    return { output: { proposals: ['batch-dinner', 'later'].map(id => ({ operation: 'attach', targetMemoryId: topic.id,
      content: 'Shared space activities.', memberIds: [id] })) }, model: 'fixture',
      usage: { prompt_tokens: 12, completion_tokens: 8 }, requestId: `grouping-${summaryAttempts}` };
  };
  const args = { repository, agentId: 'agent-test', memoryIds: ['batch-dinner', 'later'], nearbyContainerIds: [topic.id], generator, usageLedgerPath };
  assert.equal((await proposeStructuresForBatch(args)).status, 'partial-failure');
  assert.deepEqual(repository.listTopicMembers({ agentId: 'agent-test', topicId: topic.id }).map(row => row.id), ['batch-museum']);
  const first = await readUsageEvents(usageLedgerPath);
  assert.equal(first.events.length, 2);
  assert.equal(first.events.filter(row => row.requestId === 'failed-summary').length, 1);
  assert.equal(first.events.find(row => row.requestId === 'failed-summary').feature, 'memory-structure-summary');
  assert.equal(first.events.reduce((sum, row) => sum + row.usage.prompt_tokens, 0), 69);
  const result = await proposeStructuresForBatch(args);
  assert.equal(result.status, 'proposed'); assert.equal(result.proposed.length, 1);
  assert.deepEqual(repository.listTopicMembers({ agentId: 'agent-test', topicId: topic.id }).map(row => row.id).sort(), ['batch-dinner', 'batch-museum', 'later']);
  assert.match(repository.getMemory(topic.id).content, /rocket launches/);
  const { events } = await readUsageEvents(usageLedgerPath);
  assert.equal(events.length, 4);
  assert.deepEqual(events.filter(row => row.feature === 'memory-structure-summary').map(row => row.requestId), ['failed-summary', 'successful-summary']);
  assert.deepEqual(events.filter(row => row.feature === 'memory-structure-proposal').map(row => row.requestId), ['grouping-0', 'grouping-1']);
});

test('one batch updates a shared container from all new members, or keeps rejected work pending', async t => {
  const { database, repository, topic } = fixture();
  t.after(() => database.close());
  repository.upsertMemory({ id: 'later', agentId: 'agent-test', kind: 'event', layer: 'episodic', content: 'They discussed the space exhibit again.' });
  const members = ['batch-dinner', 'later'];
  const overall = 'Their shared exploration of space includes museum visits and later conversations.';
  const generator = async request => {
    if (request.schemaName === 'memory-structure-summary-v1') {
      const input = JSON.parse(request.input);
      assert.ok(input.members.some(memory => memory.content === 'They discussed the space exhibit again.'));
      assert.ok(input.members.some(memory => memory.content === repository.getMemory('batch-dinner').content));
      assert.ok(input.members.every(memory => !Object.hasOwn(memory, 'id') && !Object.hasOwn(memory, 'subjectKey')));
      return { output: { title: 'Exploring space', content: overall } };
    }
    return { output: { proposals: members.map(id => ({ operation: 'attach', targetMemoryId: topic.id,
      kind: 'topic', title: '', content: repository.getMemory(id).content, memberIds: [id] })) } };
  };
  const args = { repository, agentId: 'agent-test', memoryIds: members, nearbyContainerIds: [topic.id], generator };
  const parts = [{ id: 'shared-target', memoryIds: members, status: 'pending' }];
  await runBudgetedMemoryParts({ parts, prepare: () => prepareStructureGeneration(args),
    execute: (_part, preparedGeneration) => proposeStructuresForBatch({ ...args, preparedGeneration }), checkpoint() {} });
  assert.equal(parts[0].status, 'completed');
  assert.deepEqual(parts[0].result.rejected, []);
  assert.equal(repository.getMemory(topic.id).content, overall);
  assert.ok(members.every(id => repository.listTopicMembers({ agentId: 'agent-test', topicId: topic.id }).some(memory => memory.id === id)));

  repository.upsertMemory({ id: 'unwritten', agentId: 'agent-test', kind: 'event', layer: 'episodic', content: 'A later space visit.' });
  const staleArgs = { ...args, memoryIds: ['unwritten'] };
  const pending = [{ id: 'stale-update', memoryIds: ['unwritten'], status: 'pending' }];
  await assert.rejects(runBudgetedMemoryParts({ parts: pending, prepare: () => prepareStructureGeneration(staleArgs),
    execute: (_part, preparedGeneration) => proposeStructuresForBatch({ ...staleArgs, preparedGeneration,
      generator: async () => {
        repository.editMemoryManually({ agentId: 'agent-test', memoryId: topic.id, patch: { content: 'Manual revision.' } });
        return { output: { proposals: [{ operation: 'attach', kind: 'topic', targetMemoryId: topic.id,
          memberIds: ['unwritten'], content: 'Stale update.' }] } };
      } }), checkpoint() {} }),
  { code: 'MEMORY_STRUCTURE_PARTIAL_FAILURE' });
  assert.equal(pending[0].status, 'pending');
  assert.equal(repository.getMemory(topic.id).content, 'Manual revision.');
});

test('structure generation groups undated evidence and evidence with only one known date in either language', async () => {
  for (const language of ['zh', 'en']) for (const timed of [false, true]) for (const kind of ['episode', 'topic']) {
    const database = closeAfterTests(openMemoryDatabase(':memory:'));
    try {
      const repository = new MemoryRepository(database);
      const ids = ['first', 'second'];
      for (const [index, id] of ids.entries()) repository.upsertMemory({id, agentId: 'grouping', kind: 'event', layer: 'episodic',
        content: language === 'zh' ? ['林准备了旅行装备。', '林预订了这次旅行的营地。'][index]
          : ['Lin packed for a hiking trip.', 'Lin booked the campsite for that trip.'][index],
        knownAt: '2026-11-01T08:00:00Z', eventDate: timed && !index ? '2026-10-20' : null });
      let calls = 0;
      const result = await proposeStructuresForBatch({repository, agentId: 'grouping', memoryIds: ids,
        generator: async request => {
          calls++;
          assertMemoryTaskRequest(request);
          const material = JSON.parse(request.modelInput);
          assert.equal(request.modelSchema.properties.attachments.type, 'null');
          const ids = material.memories.map(memory => memory.id);
          assert.deepEqual(material.selectionScope.creations, { memberIds: ids });
          for (const id of ids) assert.ok(!JSON.stringify(request.modelSchema).includes(JSON.stringify(id)));
          const output = request.decodeOutput({ creations: [{ kind, title: 'Trip',
            content: language === 'zh' ? '林为徒步旅行准备装备并预订营地。' : 'Lin prepared equipment and booked a campsite for the hiking trip.',
            subjectRole: 'unknown', subjectKey: '',
            firstMemberId: material.memories[0].id, secondMemberId: material.memories[1].id, additionalMemberIds: [],
            actorRoles: [], confidence: 0.9, rationale: 'The records describe the same trip.' }], attachments: null });
          validateMemoryTaskOutput(request, output);
          return {output};
        }});
      assert.equal(calls, 1);
      assert.equal(result.proposed.length, 1, JSON.stringify(result.rejected));
      const saved = repository.getMemory(result.proposed[0].result_memory_id);
      assert.equal(saved.event_date, kind === 'episode' && timed ? '2026-10-20' : null);
      assert.equal(saved.event_start, null);
    } finally { database.close(); }
  }
});

test('attachment uses the same structure call to refresh its summary and rejects a stale generated update', async t => {
  const {database, repository, topic} = fixture();
  t.after(() => database.close());
  const next = '参观航天展并在晚餐中交流，是两人共同探索航天的经历。';
  let calls = 0;
  const generate = async request => {
    calls++;
    const input = JSON.parse(request.input);
    assert.equal(input.candidateContainers[0].content, topic.content);
    const output = {proposals: [{operation: 'attach', targetMemoryId: topic.id, title: '', content: next,
      memberIds: ['batch-dinner'], confidence: 0.9, rationale: 'Shared space exploration.'}]};
    validateMemoryTaskOutput(request, output);
    return {output};
  };
  const result = await proposeStructuresForBatch({repository, agentId: 'agent-test', memoryIds: ['batch-dinner'],
    nearbyContainerIds: [topic.id], generator: generate});
  assert.equal(calls, 1);
  assert.equal(result.proposed.length, 1, JSON.stringify(result.rejected));
  assert.equal(repository.getMemory(topic.id).content, next);
  const embedded = [];
  const embeddingProvider = Object.assign(async text => {
    embedded.push(text);
    return {model:'fixture',vector:[1,0]};
  }, {model:'fixture',dimensions:2});
  const indexing = {repository,agentId:'agent-test',embeddingProvider,memoryIds:[topic.id]};
  await syncMemoryEmbeddings(indexing);
  assert.equal(embedded.length,1);
  assert.ok(embedded[0].includes(next));
  assert.ok(!embedded[0].includes(topic.content));
  assert.equal(repository.listEmbeddings('agent-test','fixture').length,1);
  await syncMemoryEmbeddings(indexing);
  assert.equal(embedded.length,1,'Unchanged summary reuses its stored vector.');
  repository.upsertMemory({id: 'new-member', agentId: 'agent-test', kind: 'event', layer: 'episodic', content: '后来又分享了航天新闻。'});
  const stale = await proposeStructuresForBatch({repository, agentId: 'agent-test', memoryIds: ['new-member'],
    nearbyContainerIds: [topic.id], generator: async () => {
      repository.editMemoryManually({agentId: 'agent-test', memoryId: topic.id, patch: {content: '用户修订的主题概述。'}});
      return {output: {proposals: [{operation: 'attach', targetMemoryId: topic.id, kind: 'topic', title: '', content: '过时的生成结果。',
        subjectRole: 'unknown', subjectKey: '', memberIds: ['new-member'], actorRoles: [], confidence: 0.9, rationale: 'stale'}]}};
    }});
  assert.equal(stale.proposed.length, 0);
  assert.equal(stale.rejected[0].category, 'stale-input');
  assert.equal(repository.getMemory(topic.id).content, '用户修订的主题概述。');
  assert.equal(repository.listTopicMembers({agentId: 'agent-test', topicId: topic.id}).length, 2);
});

test('organization requests keep semantic material and leave local bookkeeping in their snapshots', t => {
  const { database, repository } = fixture();
  t.after(() => database.close());
  for (const [build, render] of [[buildStructureSnapshot, buildStructureGenerationInput],
    [buildRelationSnapshot, buildRelationGenerationInput]]) {
    const snapshot = build({ repository, agentId: 'agent-test', batchId: 'local-audit-batch',
      memoryIds: ['batch-museum', 'batch-dinner'] });
    const original = JSON.stringify(snapshot);
    const material = JSON.parse(render(snapshot));
    for (const key of ['schemaVersion', 'batchId', 'inputPolicy', 'omitted', 'sourceMaterial']) {
      assert.equal(Object.hasOwn(material, key), false, key);
    }
    for (const [key, value] of Object.entries(snapshot)) {
      if (['schemaVersion', 'batchId', 'inputPolicy', 'omitted', 'sourceMaterial'].includes(key)) continue;
      if (key === 'candidateContainers') {
        for (const container of value) {
          const modelContainer = material.candidateContainers.find(item => item.id === container.id);
          assert.equal(modelContainer.content, container.content);
          assert.equal(modelContainer.memberCount, container.memberIds.length);
          for (const memory of material.memories) {
            assert.equal(modelContainer.memberIds.includes(memory.id), container.memberIds.includes(memory.id));
            assert.equal(modelContainer.addableMemberIds.includes(memory.id), !container.memberIds.includes(memory.id));
          }
        }
        continue;
      }
      assert.deepEqual(material[key === 'currentMemories' ? 'memories' : key], value, key);
    }
    assert.equal(snapshot.batchId, 'local-audit-batch');
    assert.equal(JSON.stringify(snapshot), original);
  }
});

test("builds a bounded proposal snapshot without raw evidence or metadata", () => {
  const { database, repository, topic } = fixture();
  const snapshot = buildStructureSnapshot({
    repository,
    agentId: "agent-test",
    batchId: "batch-1",
    memoryIds: ["batch-museum", "batch-dinner", "raw-utterance"],
    nearbyContainerIds: [topic.id],
  });
  assert.deepEqual(snapshot.currentMemories.map((memory) => memory.id), [
    "batch-museum",
    "batch-dinner",
  ]);
  assert.equal(snapshot.candidateContainers.length, 1);
  assert.equal(snapshot.candidateContainers[0].id, topic.id);
  assert.match(JSON.stringify(snapshot), /航天兴趣/u);
  assert.doesNotMatch(JSON.stringify(snapshot), /绝不能发送/u);
  assert.doesNotMatch(JSON.stringify(snapshot), /private\/transcript/u);
  assert.throws(() => buildStructureSnapshot({
    repository,
    agentId: "agent-test",
    memoryIds: ["missing-memory"],
  }), /must exist for the same Agent/u);
  database.close();
});

test('conflicting primary subjects are rejected before persistence without retrying valid siblings', async t => {
  const { database, repository } = fixture(); t.after(() => database.close());
  const valid = { operation: 'create', kind: 'episode', title: 'Museum visit and dinner', content: 'The pair visited the museum and ate dinner.',
    memberIds: ['batch-museum', 'batch-dinner'], subjectRole: 'shared', subjectKey: 'agent-test:user', actorRoles: [],
    confidence: 0.9, rationale: 'The same outing.' };
  const conflicting = { ...valid, actorRoles: [{ role: 'subject', actorRole: 'user', actorKey: 'user', isPrimary: true, confidence: 1 }] };
  assert.throws(() => proposeMemoryStructure(repository, { ...conflicting, agentId: 'agent-test' }),
    { code: 'MEMORY_STRUCTURE_INVALID_SUBJECT' });
  const report = await proposeStructuresForBatch({ repository, agentId: 'agent-test', memoryIds: valid.memberIds,
    generator: async () => ({ output: { proposals: [conflicting, valid] } }) });
  assert.equal(report.status, 'proposed'); assert.equal(report.proposed.length, 1);
  assert.equal(report.rejected.length, 1); assert.ok(!report.rejected[0].retryable);
  assert.doesNotMatch(report.rejected[0].error, /UNIQUE constraint/);
  assert.equal(repository.listStructureProposals('agent-test').length, 1);
});

test("records only pending create and attach proposals with metered fake generation", async () => {
  const { database, repository, topic } = fixture();
  const directory = createTestDirectory(path.join(os.tmpdir(), "suzu-structurer-"));
  const ledgerPath = path.join(directory, "cost-ledger", "events.jsonl");
  let received = null;
  const generator = async (request) => {
    received = request;
    return {
      output: {
        proposals: [
          {
            operation: "attach",
            targetMemoryId: topic.id,
            kind: "topic",
            title: "",
            content: "围绕航天展览、参观及同行讨论形成的兴趣主题。",
            subjectRole: "unknown",
            subjectKey: "",
            eventDate: null,
            eventStart: null,
            eventEnd: null,
            memberIds: ["batch-museum", "batch-dinner"],
            actorRoles: [],
            confidence: 0.81,
            rationale: "晚饭事件仍属于同一次航天兴趣讨论。",
          },
          {
            operation: "create",
            targetMemoryId: "",
            kind: "episode",
            title: "科技馆之行",
            content: "参观科技馆并在离开后一起吃饭的连续经历。",
            subjectRole: "shared",
            subjectKey: "agent-test:user",
            eventDate: "2026-07-11",
            eventStart: "2026-07-11T03:00:00.000Z",
            eventEnd: "2026-07-11T10:00:00.000Z",
            memberIds: ["batch-museum", "batch-dinner"],
            actorRoles: [],
            confidence: 0.9,
            rationale: "时间连续并且属于同一次出行。",
          },
          {
            operation: "attach",
            targetMemoryId: topic.id,
            kind: "topic",
            title: "",
            content: "",
            subjectRole: "unknown",
            subjectKey: "",
            eventDate: null,
            eventStart: null,
            eventEnd: null,
            memberIds: ["invented-memory-id"],
            actorRoles: [],
            confidence: 0.2,
            rationale: "非法 ID 应被拒绝。",
          },
          {
            operation: "create",
            targetMemoryId: "",
            kind: "episode",
            title: "越界候选",
            content: "不能读取当前批次以外的节点来拼结构。",
            subjectRole: "shared",
            subjectKey: "agent-test:user",
            eventDate: "2026-07-10",
            eventStart: "2026-07-10T03:00:00.000Z",
            eventEnd: "2026-07-11T03:00:00.000Z",
            memberIds: ["outside-current-batch", "batch-museum"],
            actorRoles: [],
            confidence: 0.7,
            rationale: "已知但越界的成员仍应被拒绝。",
          },
        ],
      },
      model: "fake-structure-model",
      usage: { input_tokens: 120, output_tokens: 80 },
      requestId: "fake-request-1",
      durationMs: 25,
      metadata: { provider: "test-provider" },
    };
  };
  const result = await proposeStructuresForBatch({
    repository,
    agentId: "agent-test",
    batchId: "batch-1",
    memoryIds: ["batch-museum", "batch-dinner", "raw-utterance"],
    nearbyContainerIds: [topic.id],
    generator,
    usageLedgerPath: ledgerPath,
  });
  assert.equal(result.status, "proposed");
  assert.equal(result.proposed.length, 2);
  assert.equal(result.duplicates.length, 0);
  assert.equal(result.rejected.length, 2);
  assert.match(result.rejected[0].error, /currentMemories/u);
  assert.match(result.rejected[1].error, /currentMemories/u);
  assert.equal(result.usageRecorded, true);
  assert.equal(repository.listStructureProposals("agent-test", {
    reviewStates: ["pending"],
  }).length, 2);
  assert.equal(repository.listMemories("agent-test", { kinds: ["episode"] }).total, 1);
  assert.equal(repository.getMemory(result.proposed.find((proposal) => proposal.kind === "episode").result_memory_id).metadata.structureReviewState, "pending");
  assert.equal(repository.listTopicMembers({
    agentId: "agent-test",
    topicId: topic.id,
  }).length, 2);
  assert.equal(received.schemaName, "memory-structure-proposals-v2");
  assert.equal(received.schema.type, "object");
  assert.doesNotMatch(received.input, /绝不能发送/u);

  const duplicateResult = await proposeStructuresForBatch({
    repository,
    agentId: "agent-test",
    batchId: "batch-2",
    memoryIds: ["batch-museum", "batch-dinner"],
    nearbyContainerIds: [topic.id],
    generator,
  });
  assert.equal(duplicateResult.proposed.length, 0);
  assert.equal(duplicateResult.duplicates.length, 1);
  // The previously pending topic attachment is now an actual, pending node
  // relationship. On replay, only its already-linked museum member is
  // filtered; dinner is already linked as well, so the attach candidate is
  // rejected as a no-op while the episode remains a hash duplicate.
  assert.equal(duplicateResult.rejected.length, 3);
  const ledger = await readUsageEvents(ledgerPath);
  assert.equal(ledger.events.length, 1);
  assert.equal(ledger.events[0].feature, "memory-structure-proposal");
  database.close();
});

test("does not write proposals when generation fails", async () => {
  const { database, repository, topic } = fixture();
  await assert.rejects(() => proposeStructuresForBatch({
    repository,
    agentId: "agent-test",
    memoryIds: ["batch-museum", "batch-dinner"],
    nearbyContainerIds: [topic.id],
    generator: async () => {
      throw new Error("simulated provider failure");
    },
  }), /simulated provider failure/u);
  assert.equal(repository.listStructureProposals("agent-test").length, 0);
  database.close();
});

test('standalone proposeStructuresForBatch accepts attach without title/content for episode, fixed-scope topic, and refreshes legacy dynamic topic', async t => {
  // 1) Existing episode + fixed-scope topic omitting title/content -> 0 summary calls, linkOnly persisted, no rejections.
  const { database, repository, topic: legacyTopic } = fixture();
  t.after(() => database.close());
  const agentId = 'agent-test';
  repository.upsertMemory({
    id: 'seed-launch', agentId, kind: 'event', layer: 'episodic',
    title: '航天科普讲座', content: '两人参加了航天科普讲座。',
  });
  const createdEpisode = proposeMemoryStructure(repository, {
    agentId, batchId: 'seed-containers', operation: 'create', kind: 'episode',
    title: '博物馆之行', content: '两人一起参观航天博物馆的具体行程。',
    memberIds: ['batch-museum', 'seed-launch'], confidence: 0.9, fixedScope: true,
  });
  const existingEpisode = repository.getMemory(createdEpisode.result_memory_id);
  const createdFixedTopic = proposeMemoryStructure(repository, {
    agentId, batchId: 'seed-containers', operation: 'create', kind: 'topic',
    title: '航天科普主题', content: '围绕航天展览、科普与航天新闻的稳定兴趣主题。',
    memberIds: ['batch-museum', 'seed-launch'], confidence: 0.9, fixedScope: true, topicScope: true,
  });
  const fixedTopic = repository.getMemory(createdFixedTopic.result_memory_id);

  let linkOnlyCalls = 0;
  const linkOnlyResult = await proposeStructuresForBatch({
    repository, agentId, memoryIds: ['batch-dinner'],
    nearbyContainerIds: [existingEpisode.id, fixedTopic.id],
    generator: async request => {
      linkOnlyCalls++;
      const material = JSON.parse(request.modelInput);
      const episodeRef = material.candidateContainers.find(container => container.title === existingEpisode.title).id;
      const topicRef = material.candidateContainers.find(container => container.title === fixedTopic.title).id;
      const dinnerRef = material.memories[0].id;
      const output = request.decodeOutput({
        creations: null,
        attachments: [
          { targetMemoryId: episodeRef, memberIds: [dinnerRef], confidence: 0.9 },
          { targetMemoryId: topicRef, title: null, content: null, memberIds: [dinnerRef], confidence: 0.85 },
        ],
      });
      validateMemoryTaskOutput(request, output);
      return { output };
    },
  });
  assert.equal(linkOnlyCalls, 1, 'Episode and fixed-scope topic attachments must not trigger summary generation.');
  assert.deepEqual(linkOnlyResult.rejected, []);
  assert.equal(linkOnlyResult.proposed.length, 2);
  assert.ok(linkOnlyResult.proposed.every(proposal => proposal.metadata?.linkOnly === true));
  assert.equal(repository.getMemory(existingEpisode.id).content, existingEpisode.content);
  assert.equal(repository.getMemory(fixedTopic.id).content, fixedTopic.content);
  assert.ok(repository.listEpisodeMembers({ agentId, episodeId: existingEpisode.id }).some(member => member.id === 'batch-dinner'));
  assert.ok(repository.listTopicMembers({ agentId, topicId: fixedTopic.id }).some(member => member.id === 'batch-dinner'));

  // 2) Legacy dynamic-scope topic omitting content -> automatically triggers generateStructureSummary fallback.
  const legacySchemas = [];
  const legacyResult = await proposeStructuresForBatch({
    repository, agentId, memoryIds: ['batch-dinner'],
    nearbyContainerIds: [legacyTopic.id],
    generator: async request => {
      legacySchemas.push(request.schemaName);
      if (request.schemaName === 'memory-structure-proposals-v2') {
        const material = JSON.parse(request.modelInput);
        const topicRef = material.candidateContainers[0].id;
        const dinnerRef = material.memories[0].id;
        const output = request.decodeOutput({
          creations: null,
          attachments: [{ targetMemoryId: topicRef, memberIds: [dinnerRef], confidence: 0.9 }],
        });
        validateMemoryTaskOutput(request, output);
        return { output };
      }
      return { output: { title: '航天探索交流', content: '共同参观航天展并在晚餐中继续交流航天话题。' } };
    },
  });
  assert.deepEqual(legacySchemas, ['memory-structure-proposals-v2', 'memory-structure-summary-v1']);
  assert.deepEqual(legacyResult.rejected, []);
  assert.equal(legacyResult.proposed.length, 1);
  assert.equal(repository.getMemory(legacyTopic.id).content, '共同参观航天展并在晚餐中继续交流航天话题。');
});
