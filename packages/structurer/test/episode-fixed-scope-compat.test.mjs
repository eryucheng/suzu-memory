import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeAfterTests, createTestDirectory } from '../../../test/support/suite-resources.mjs';
import {
  MAX_SUMMARY_SCOPE_MEMBERS,
  MemoryRepository,
  isFixedScopeMaterial,
  openMemoryDatabase,
  proposeMemoryStructure,
  readStructureSummaryMaterial,
  resolveMemoryStructureProposal,
  selectBoundedSummaryMemberIds,
  structureSummaryNeedsRefresh,
} from '@suzu-memory/core';
import { retrieveMemories } from '@suzu-memory/retriever';
import {
  planMemoryConsolidation,
  proposeStructuresForBatch,
  refreshStructureSummary,
  runMemoryConsolidation,
} from '../src/index.mjs';
import { creation } from './fixtures/planned-organization-helpers.mjs';

test('topic refresh includes all eligible members under sufficient budget, prioritizes defining members, and updates batchId on re-edit', async t => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  const memberIds = [];
  for (let i = 0; i < 25; i++) {
    const id = `topic-m-${String(i).padStart(2, '0')}`;
    const day = String(i + 1).padStart(2, '0');
    repository.upsertMemory({
      id, agentId, kind: 'event', layer: 'episodic', title: id, content: `Topic observation ${i}.`,
      knownAt: `2026-07-${day}T08:00:00.000Z`,
    });
    memberIds.push(id);
  }
  // Defining members are the oldest 3 (00, 01, 02); later 22 are newer linkOnly additions.
  const defining = memberIds.slice(0, 3);
  const created = proposeMemoryStructure(repository, {
    agentId, kind: 'topic', fixedScope: true, title: 'Hobby log', content: 'Lin’s recurring hobby notes.',
    memberIds: defining,
  });
  const topicId = created.result_memory_id;
  proposeMemoryStructure(repository, {
    agentId, kind: 'topic', operation: 'attach', linkOnly: true,
    targetMemoryId: topicId, memberIds: memberIds.slice(3),
  });
  resolveMemoryStructureProposal(repository, { agentId, proposalId: created.id, action: 'accept' });

  // selectBoundedSummaryMemberIds defaults to all members while preserving explicit limit compatibility.
  const allOrdered = selectBoundedSummaryMemberIds(repository, agentId, repository.getMemory(topicId));
  assert.equal(allOrdered.length, 25);
  assert.deepEqual(allOrdered.slice(0, 3), ['topic-m-02', 'topic-m-01', 'topic-m-00']);
  assert.equal(selectBoundedSummaryMemberIds(repository, agentId, repository.getMemory(topicId), { limit: MAX_SUMMARY_SCOPE_MEMBERS }).length, 12);

  // Edit a defining member -> enqueues structure-summary refresh covering all members.
  repository.editMemoryManually({ agentId, memoryId: defining[0], patch: { content: 'Updated defining observation 0.' } });
  const pending1 = repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] });
  assert.equal(pending1.length, 1);
  const batchId1 = pending1[0].payload.batchId;

  let capturedInput = null;
  const refreshed = await refreshStructureSummary({
    repository,
    agentId,
    memoryId: topicId,
    expectedSummary: pending1[0].payload.expectedSummary,
    generator: async request => {
      assert.equal(request.schemaName, 'memory-structure-summary-v1');
      capturedInput = JSON.parse(request.input);
      return { output: { title: 'Hobby log', content: 'Lin’s ongoing hobby notes and updated records.' } };
    },
  });
  assert.equal(refreshed.status, 'completed');
  assert.equal(capturedInput.previousSummary, undefined);
  assert.equal(capturedInput.newMembers, undefined);
  assert.equal(capturedInput.members.length, 25);
  const sentTitles = capturedInput.members.map(m => m.title);
  assert.deepEqual(sentTitles.slice(0, 3), ['topic-m-02', 'topic-m-01', 'topic-m-00']);

  const material = readStructureSummaryMaterial(repository, repository.getMemory(topicId));
  assert.equal(material.fixedScope, true);
  assert.equal(material.topicScope, true);
  assert.deepEqual(material.memoryIds, memberIds.slice().sort());

  // Editing a defining member again produces a distinct batchId and queues a new refresh.
  repository.editMemoryManually({ agentId, memoryId: defining[1], patch: { content: 'Second defining edit.' } });
  const pending2 = repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] });
  const latestTask = pending2.find(task => task.payload.batchId !== batchId1);
  assert.ok(latestTask, 'Re-editing a defining member must generate a new batchId.');
});

test('fixed-scope episode works end-to-end with retrieveMemories parent-child mounting, cluster-decay, and member edits', async t => {
  const dir = createTestDirectory(path.join(os.tmpdir(), 'suzu-ep-retrieve-'));
  const databasePath = path.join(dir, 'memory.db');
  const database = closeAfterTests(openMemoryDatabase(databasePath));
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  const seed = (id, title, content, eventStart) => {
    const src = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content, occurredAt: eventStart });
    repository.upsertMemory({
      id, agentId, kind: 'event', layer: 'episodic', title, content,
      eventStart, knownAt: eventStart, subjectRole: 'user', subjectKey: 'lin',
    });
    repository.linkSource(id, src.id);
  };
  seed('camp-1', '露营筹备', '林晚准备去青城山露营，买了帐篷。', '2026-08-01T08:00:00.000Z');
  seed('camp-2', '露营出发', '林晚出发去青城山露营，带了睡袋。', '2026-08-02T08:00:00.000Z');
  seed('camp-3', '露营搭帐篷', '林晚在青城山露营地搭好了帐篷。', '2026-08-02T12:00:00.000Z');
  seed('camp-4', '露营做饭', '林晚在青城山露营地用卡式炉煮了晚饭。', '2026-08-02T18:00:00.000Z');
  seed('camp-5', '露营收尾', '林晚结束青城山露营，收拾帐篷回家。', '2026-08-03T09:00:00.000Z');
  seed('indep-1', '青城山露营装备店', '林晚常在城南的青城山露营装备店买户外用品。', '2026-08-04T09:00:00.000Z');

  // Create fixed-scope episode via consolidation, then linkOnly attach remaining 3 members.
  const plan1 = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['camp-1', 'camp-2'], organizeNewMemories: true });
  const r1 = await runMemoryConsolidation({
    repository, agentId, runId: plan1.id,
    structureGenerator: async request => {
      assert.equal(request.schemaName, 'memory-structure-memberships-v1');
      return {
        output: {
          proposals: [creation(['camp-1', 'camp-2'], '青城山露营', '林晚这次青城山露营活动的筹备与行程。')],
        },
      };
    },
  });
  assert.equal(r1.status, 'completed', r1.error);
  const episodeId = r1.structure.proposed[0].result_memory_id;

  repository.upsertEdge({ agentId, fromMemoryId: 'camp-3', toMemoryId: 'camp-1', relation: 'associated_with', weight: 1 });
  const plan2 = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: ['camp-3', 'camp-4', 'camp-5'], organizeNewMemories: true });
  const r2 = await runMemoryConsolidation({
    repository, agentId, runId: plan2.id,
    structureGenerator: async request => {
      assert.equal(request.schemaName, 'memory-structure-memberships-v1');
      return {
        output: {
          proposals: [{ operation: 'attach', targetMemoryId: episodeId, memberIds: ['camp-3', 'camp-4', 'camp-5'], confidence: 0.92 }],
        },
      };
    },
  });
  assert.equal(r2.status, 'completed', r2.error);
  assert.equal(r2.structure.proposed[0].metadata.linkOnly, true);

  // Edit a member; fixed-scope episode must NOT be hidden from recall.
  repository.editMemoryManually({ agentId, memoryId: 'camp-3', patch: { content: '林晚在青城山露营地搭好了双人帐篷。' } });

  const recalled = await retrieveMemories({
    databasePath,
    agentId,
    query: '青城山露营 帐篷',
    anchorMemoryIds: [episodeId],
    now: new Date('2026-08-05T08:00:00.000Z'),
  });
  const epRec = recalled.records.find(row => row.memoryId === episodeId);
  assert.ok(epRec, 'Fixed-scope episode must be recalled even after member edit.');
  assert.equal(epRec.clusterRootId, episodeId);
  const mountedChildren = recalled.records.filter(row => row.parentEpisodeId === episodeId);
  assert.ok(mountedChildren.length >= 1, 'Members linked via part_of_episode must mount under the episode.');
  assert.ok(recalled.graph.contextSelection.clusterDecayedCount >= 1, 'Same-episode siblings must trigger cluster-decay.');
});

test('SQL hot paths use memory_edges_to and primary key indexes without full table scans', t => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'owner';
  const ep = repository.upsertEpisode({ agentId, title: 'Ep', content: 'Scope.' });
  const m = repository.upsertMemory({ id: 'm1', agentId, kind: 'event', layer: 'episodic', content: 'Event.' });
  repository.linkMemoryToEpisode({ agentId, episodeId: ep.id, memoryId: m.id });

  const explain = (sql, ...params) => database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail);
  const assertIndexed = (label, details) => {
    const joined = details.join(' | ');
    assert.match(joined, /USING INDEX memory_edges_to/u, `${label} must use memory_edges_to: ${joined}`);
    assert.doesNotMatch(joined, /\bSCAN (?:edge|member)\b/u, `${label} must not full-scan tables: ${joined}`);
  };

  // 1. listContainerMemberIds
  assertIndexed('listContainerMemberIds', explain(`
    SELECT edge.from_memory_id AS id
    FROM memory_edges AS edge INDEXED BY memory_edges_to
    JOIN memory_nodes AS member ON member.id = edge.from_memory_id AND member.agent_id = edge.agent_id
    WHERE edge.agent_id = ? AND edge.to_memory_id = ? AND edge.relation = ? AND member.status IN ('active')
    ORDER BY edge.weight DESC, member.recorded_at DESC, member.id ASC
  `, agentId, ep.id, 'part_of_episode'));

  // 2. listContainerMembers
  assertIndexed('listContainerMembers', explain(`
    SELECT member.*, edge.id AS edge_id
    FROM memory_edges AS edge INDEXED BY memory_edges_to
    JOIN memory_nodes AS member ON member.id = edge.from_memory_id AND member.agent_id = edge.agent_id
    WHERE edge.agent_id = ? AND edge.to_memory_id = ? AND edge.relation = ? AND member.status IN ('active')
    ORDER BY COALESCE(member.event_start, member.event_date, member.recorded_at) ASC, member.id ASC
  `, agentId, ep.id, 'part_of_episode'));

  // 3. expandEpisodeToMemories scalar query
  assertIndexed('expandEpisodeToMemories', explain(`
    SELECT member.id, member.kind, member.event_date, member.event_start, member.event_end
    FROM memory_edges AS edge INDEXED BY memory_edges_to
    JOIN memory_nodes AS member ON member.id = edge.from_memory_id AND member.agent_id = edge.agent_id
    WHERE edge.agent_id = ? AND edge.to_memory_id = ? AND edge.relation = 'part_of_episode'
      AND member.status IN ('active', 'superseded', 'disputed', 'archived')
  `, agentId, ep.id));

  // 4. selectBoundedSummaryMemberIds
  assertIndexed('selectBoundedSummaryMemberIds', explain(`
    SELECT member.id, member.known_at, member.recorded_at
    FROM memory_edges AS edge INDEXED BY memory_edges_to
    JOIN memory_nodes AS member ON member.id = edge.from_memory_id AND member.agent_id = edge.agent_id
    WHERE edge.agent_id = ? AND edge.to_memory_id = ? AND edge.relation = ?
      AND member.status IN ('active', 'superseded', 'disputed', 'archived')
  `, agentId, ep.id, 'part_of_episode'));
  assert.deepEqual(selectBoundedSummaryMemberIds(repository, agentId, ep), [m.id]);

  // 5. summaryRefreshTargets (uses memory_maintenance_tasks_type + node PK, filters node.kind = 'topic')
  const refreshPlan = explain(`
    SELECT DISTINCT node.id
    FROM memory_maintenance_tasks task
    JOIN memory_nodes node ON node.agent_id = task.agent_id AND node.id = json_extract(task.payload_json, '$.memoryIds[0]')
    WHERE task.agent_id = ? AND task.lane = 'semantic' AND task.task_type = 'structure-summary'
      AND node.kind = 'topic'
  `, agentId).join(' | ');
  assert.match(refreshPlan, /USING INDEX (?:memory_maintenance_tasks_type|sqlite_autoindex_memory_maintenance_tasks_2)/u, `summaryRefreshTargets must use task index: ${refreshPlan}`);
  assert.doesNotMatch(refreshPlan, /\bSCAN (?:task|node)\b/u, `summaryRefreshTargets must not full-scan: ${refreshPlan}`);
});

test('proposeStructuresForBatch commits merged and refresh-pending attachments to legacy >12-member non-fixedScope topics without stale-input error', async () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  const topic = repository.upsertTopic({
    id: 'legacy-large-topic',
    agentId,
    title: 'Legacy craft notes',
    content: 'Ongoing notes about woodworking and tool care.',
    subjectRole: 'user',
    subjectKey: 'user-1',
    reality: 'real',
    evidenceMode: 'inferred',
    knownAt: '2026-06-15T10:00:00.000Z',
  });
  for (let i = 0; i < 15; i++) {
    const day = String(i + 1).padStart(2, '0');
    const member = repository.upsertMemory({
      id: `legacy-tm-${day}`,
      agentId,
      kind: 'event',
      layer: 'episodic',
      title: `Craft entry ${day}`,
      content: `Worked on bench project step ${day}.`,
      subjectRole: 'user',
      subjectKey: 'user-1',
      reality: 'real',
      evidenceMode: 'explicit',
      eventDate: `2026-06-${day}`,
      knownAt: `2026-06-${day}T09:00:00.000Z`,
    });
    repository.linkMemoryToTopic({ agentId, memoryId: member.id, topicId: topic.id });
  }
  assert.equal(isFixedScopeMaterial(readStructureSummaryMaterial(repository, repository.getMemory(topic.id))), false);
  assert.equal(repository.listTopicMembers({ agentId, topicId: topic.id }).length, 15);

  const newA = repository.upsertMemory({
    id: 'legacy-tm-new-a',
    agentId,
    kind: 'event',
    layer: 'episodic',
    title: 'Sharpened chisels',
    content: 'Sharpened all bench chisels before cutting dovetails.',
    subjectRole: 'user',
    subjectKey: 'user-1',
    reality: 'real',
    evidenceMode: 'explicit',
    eventDate: '2026-06-16',
    knownAt: '2026-06-16T09:00:00.000Z',
  });
  const newB = repository.upsertMemory({
    id: 'legacy-tm-new-b',
    agentId,
    kind: 'event',
    layer: 'episodic',
    title: 'Oiled plane sole',
    content: 'Applied camellia oil to the hand plane sole.',
    subjectRole: 'user',
    subjectKey: 'user-1',
    reality: 'real',
    evidenceMode: 'explicit',
    eventDate: '2026-06-17',
    knownAt: '2026-06-17T09:00:00.000Z',
  });

  // 1. Merged attachment (group.length > 1) onto a >12-member legacy non-fixedScope topic.
  let mergedSummaryMembers = 0;
  const mergedResult = await proposeStructuresForBatch({
    repository,
    agentId,
    memoryIds: [newA.id, newB.id],
    nearbyContainerIds: [topic.id],
    generator: async request => {
      if (request.schemaName === 'memory-structure-summary-v1') {
        const summaryInput = JSON.parse(request.input);
        mergedSummaryMembers = summaryInput.members.length;
        return { output: { title: 'Legacy craft notes', content: 'Ongoing woodworking, chisel sharpening, and hand-tool care.' } };
      }
      return {
        output: {
          proposals: [
            { operation: 'attach', kind: 'topic', targetMemoryId: topic.id, memberIds: [newA.id], content: 'Woodworking and chisel care.', confidence: 0.9 },
            { operation: 'attach', kind: 'topic', targetMemoryId: topic.id, memberIds: [newB.id], content: 'Woodworking and plane care.', confidence: 0.9 },
          ],
        },
      };
    },
  });

  assert.equal(mergedResult.status, 'proposed');
  assert.equal(mergedResult.rejected.length, 0);
  assert.equal(mergedResult.proposed.length, 1);
  assert.equal(mergedSummaryMembers, 17);
  assert.equal(repository.getMemory(topic.id).content, 'Ongoing woodworking, chisel sharpening, and hand-tool care.');
  const membersAfterMerge = new Set(repository.listTopicMembers({ agentId, topicId: topic.id }).map(m => m.id));
  assert.ok(membersAfterMerge.has(newA.id) && membersAfterMerge.has(newB.id));
  assert.equal(membersAfterMerge.size, 17);

  // 2. Refresh-pending single attachment onto the same >12-member legacy non-fixedScope topic.
  const currentTopic = repository.getMemory(topic.id);
  repository.enqueueMaintenanceTask({
    agentId,
    lane: 'semantic',
    taskType: 'structure-summary',
    payload: {
      batchId: 'pending-legacy-topic-refresh',
      memoryIds: [topic.id],
      expectedSummary: {
        title: currentTopic.title,
        content: currentTopic.content,
        revision: currentTopic.metadata?.structureSummaryRevision ?? 0,
      },
    },
  });
  assert.equal(structureSummaryNeedsRefresh(repository, agentId, topic.id), true);

  const newC = repository.upsertMemory({
    id: 'legacy-tm-new-c',
    agentId,
    kind: 'event',
    layer: 'episodic',
    title: 'Tuned saw teeth',
    content: 'Filed the dovetail saw teeth for cleaner crosscuts.',
    subjectRole: 'user',
    subjectKey: 'user-1',
    reality: 'real',
    evidenceMode: 'explicit',
    eventDate: '2026-06-18',
    knownAt: '2026-06-18T09:00:00.000Z',
  });

  let refreshSummaryMembers = 0;
  const refreshResult = await proposeStructuresForBatch({
    repository,
    agentId,
    memoryIds: [newC.id],
    nearbyContainerIds: [topic.id],
    generator: async request => {
      if (request.schemaName === 'memory-structure-summary-v1') {
        const summaryInput = JSON.parse(request.input);
        refreshSummaryMembers = summaryInput.members.length;
        return { output: { title: 'Legacy craft notes', content: 'Ongoing woodworking, hand-tool care, and saw tuning.' } };
      }
      return {
        output: {
          proposals: [
            { operation: 'attach', kind: 'topic', targetMemoryId: topic.id, memberIds: [newC.id], content: 'Woodworking and saw maintenance.', confidence: 0.9 },
          ],
        },
      };
    },
  });

  assert.equal(refreshResult.status, 'proposed');
  assert.equal(refreshResult.rejected.length, 0);
  assert.equal(refreshResult.proposed.length, 1);
  assert.equal(refreshSummaryMembers, 18);
  assert.equal(repository.getMemory(topic.id).content, 'Ongoing woodworking, hand-tool care, and saw tuning.');
  const membersAfterRefresh = new Set(repository.listTopicMembers({ agentId, topicId: topic.id }).map(m => m.id));
  assert.ok(membersAfterRefresh.has(newC.id));
  assert.equal(membersAfterRefresh.size, 18);
});

test('topic refresh with >12 members uses hierarchical summarization under narrow token budget and discloses omissions when unsplittable', async t => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'chengyan', displayName: '程砚' }).entity;
  const topic = repository.upsertTopic({
    id: 'northstar-topic',
    agentId,
    title: '北极星项目记录',
    content: '程砚推进北极星项目的阶段记录。',
    subjectRole: 'user',
    subjectKey: 'chengyan',
  });
  const memberIds = [];
  for (let i = 0; i < 22; i++) {
    const id = `ns-m-${String(i).padStart(2, '0')}`;
    const day = String(i + 1).padStart(2, '0');
    repository.upsertMemory({
      id,
      agentId,
      kind: 'event',
      layer: 'episodic',
      title: id,
      content: {
        text: `人物在青港完成北极星里程碑 ${id}，并记录了核桃陪伴下的详细核对步骤。`,
        personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: user.id }],
      },
      subjectRole: 'user',
      subjectKey: 'chengyan',
      knownAt: `2026-07-${day}T09:00:00.000Z`,
    });
    repository.linkMemoryToTopic({ agentId, topicId: topic.id, memoryId: id });
    memberIds.push(id);
  }

  // 1. Hierarchical summarization: narrow budget fits ~8 members per call, merges partials to cover all 22 members.
  const hierarchicalCalls = [];
  const billed = [];
  const hierarchicalGenerator = Object.assign(async request => {
    const parsed = JSON.parse(request.input);
    hierarchicalCalls.push(parsed);
    const hasPartials = parsed.members.some(member => member.partialSummary);
    const userRef = Object.keys(parsed.people)[0];
    return {
      model: 'summary-fixture',
      requestId: `hier-${hierarchicalCalls.length}`,
      usage: { prompt_tokens: 100, completion_tokens: 40 },
      output: hasPartials
        ? { title: '北极星项目记录', content: `⟦${userRef}⟧在青港持续推进北极星项目的全部 22 项里程碑记录。` }
        : { title: `分段记录 ${hierarchicalCalls.length}`, content: `⟦${userRef}⟧完成了 ${parsed.members.map(m => m.title).join('、')}。` },
    };
  }, {
    measureInputTokens: request => {
      const parsed = JSON.parse(request.input);
      const base = 300;
      const memberCost = parsed.members.reduce((sum, member) => sum + (member.partialSummary ? 120 : 180), 0);
      return base + memberCost;
    },
    contextTokenLimit: 2_400,
  });

  const hierarchicalResult = await refreshStructureSummary({
    repository,
    agentId,
    memoryId: topic.id,
    generator: hierarchicalGenerator,
    recordUsage: receipt => { billed.push(receipt.requestId); },
  });
  assert.equal(hierarchicalResult.status, 'completed');
  assert.ok(hierarchicalCalls.length >= 3, 'Expected multiple chunk calls plus a merge call.');
  const leafSentTitles = hierarchicalCalls
    .filter(call => call.members.every(member => !member.partialSummary))
    .flatMap(call => call.members.map(member => member.title));
  const mergeCall = hierarchicalCalls.at(-1);
  assert.ok(mergeCall.members.some(member => member.partialSummary), 'Final call must merge partial summaries.');
  const carriedLeafTitles = mergeCall.members.filter(member => !member.partialSummary).map(member => member.title);
  assert.deepEqual([...leafSentTitles, ...carriedLeafTitles].sort(), memberIds.slice().sort());
  assert.equal(billed.length, hierarchicalCalls.length);
  const materialAfterHierarchical = readStructureSummaryMaterial(repository, repository.getMemory(topic.id));
  assert.deepEqual(materialAfterHierarchical.memoryIds, memberIds.slice().sort());
  assert.deepEqual(repository.listMemoryPersonSpans(topic.id).content.map(span => span.entity_id), [user.id]);

  // Editing member #18 (beyond old 12-member cap) generates a distinct refresh batchId.
  repository.editMemoryManually({ agentId, memoryId: 'ns-m-18', patch: { content: '程砚更新了青港北极星第 18 条里程碑。' } });
  const taskAfter18 = repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] })
    .filter(task => task.payload.memoryIds.includes(topic.id));
  assert.equal(taskAfter18.length, 1);
  const batchAfter18 = taskAfter18[0].payload.batchId;
  repository.editMemoryManually({ agentId, memoryId: 'ns-m-19', patch: { content: '程砚更新了青港北极星第 19 条里程碑。' } });
  const taskAfter19 = repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] })
    .filter(task => task.payload.memoryIds.includes(topic.id));
  assert.ok(taskAfter19.some(task => task.payload.batchId !== batchAfter18), 'Editing member #19 must change the summary refresh batchId.');

  // 2. Unsplittable tight budget (an individually oversized member prevents complete hierarchical coverage):
  // discloses totalMemberCount and omittedMemberCount explicitly instead of silent truncation.
  const disclosedCalls = [];
  const tightGenerator = Object.assign(async request => {
    const parsed = JSON.parse(request.input);
    disclosedCalls.push(parsed);
    return {
      model: 'summary-fixture',
      output: { title: '北极星项目记录', content: '程砚在青港推进北极星项目的核心记录。' },
    };
  }, {
    measureInputTokens: request => {
      const parsed = JSON.parse(request.input);
      const memberCost = parsed.members.reduce((sum, member) => sum + (member.title === 'ns-m-05' ? 3_000 : 120), 0);
      return 300 + memberCost + (parsed.omittedMemberCount ? 40 : 0);
    },
    contextTokenLimit: 2_200,
  });

  const disclosedResult = await refreshStructureSummary({
    repository,
    agentId,
    memoryId: topic.id,
    generator: tightGenerator,
  });
  assert.equal(disclosedResult.status, 'completed');
  assert.equal(disclosedCalls.length, 1);
  assert.equal(disclosedCalls[0].totalMemberCount, 22);
  assert.equal(disclosedCalls[0].omittedMemberCount, 22 - disclosedCalls[0].members.length);
  assert.ok(disclosedCalls[0].omittedMemberCount >= 1);
  assert.ok(disclosedCalls[0].members.every(member => member.title !== 'ns-m-05'));
  const materialAfterDisclosed = readStructureSummaryMaterial(repository, repository.getMemory(topic.id));
  assert.deepEqual(
    materialAfterDisclosed.memoryIds,
    disclosedCalls[0].members.map(member => member.title).sort(),
  );
});
