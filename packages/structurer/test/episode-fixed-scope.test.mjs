import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeAfterTests } from '../../../test/support/suite-resources.mjs';
import {
  MemoryRepository,
  isFixedScopeMaterial,
  openMemoryDatabase,
  proposeMemoryStructure,
  readStructureSummaryMaterial,
  resolveMemoryStructureProposal,
  structureSummaryNeedsRefresh,
  unavailableStructureSummaryIds,
} from '@suzu-memory/core';
import { runSemanticTaskMaintenance } from '@suzu-memory/maintenance';
import { assertMemoryTaskRequest, createMemoryService, validateMemoryTaskOutput } from '@suzu-memory/service';
import {
  ORGANIZATION_SCHEMA_NAME,
  planMemoryConsolidation,
  runMemoryConsolidation,
} from '../src/index.mjs';
import { creation, fixture, noContinuation } from './fixtures/planned-organization-helpers.mjs';

test('creating episode and topic via v4 and membership schemas commits fixedScope containers with 0 summary LLM calls', async t => {
  for (const mode of ['v4', 'membership']) {
    await t.test(`mode=${mode}`, async t => {
      let person;
      const f = fixture(t, ':memory:', {
        eventFieldsById: {
          old: { eventStart: '2026-08-01T08:00:00.000Z' },
          closed: { eventStart: '2026-08-03T10:00:00.000Z' },
        },
        beforePlan(repository, agentId) {
          person = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'lin', displayName: '林晚' }).entity;
          repository.editMemoryManually({
            agentId,
            memoryId: 'closed',
            patch: {
              content: {
                text: '林晚看到博物馆闭馆通知。',
                personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: person.id }],
              },
            },
          });
        },
      });
      const calls = [];
      const generator = Object.assign(async request => {
        assertMemoryTaskRequest(request);
        calls.push(request.schemaName);
        assert.ok(!request.schemaName.startsWith('memory-structure-summary'), 'Must not call structure summary LLM.');
        const ep = creation(['old', 'closed'], '博物馆参观', '⟦P1⟧此次博物馆参观安排及闭馆相关事项。');
        const tp = { ...creation(['old', 'closed'], '博物馆出行', '⟦P1⟧围绕博物馆参观与展览安排的稳定主题。'), kind: 'topic' };
        if (mode === 'v4') {
          const input = JSON.parse(request.input);
          const output = {
            structure: { proposals: [ep, tp] },
            relations: { proposals: [] },
            continuity: noContinuation(input.continuityEvents || []),
          };
          validateMemoryTaskOutput(request, output);
          return { output };
        }
        const output = { proposals: [ep, tp] };
        validateMemoryTaskOutput(request, output);
        return { output };
      }, mode === 'v4'
        ? { supportsCombinedConsolidation: true, supportsPlannedOrganization: true }
        : {});

      const result = await runMemoryConsolidation({
        ...f,
        runId: f.plan.id,
        structureGenerator: generator,
        ...(mode === 'v4' ? { relationGenerator: generator } : {}),
      });
      assert.equal(result.status, 'completed', result.error);
      assert.deepEqual(calls, [mode === 'v4' ? ORGANIZATION_SCHEMA_NAME : 'memory-structure-memberships-v1']);

      const proposals = f.repository.listStructureProposals(f.agentId);
      assert.equal(proposals.length, 2);
      const episode = f.repository.getMemory(proposals.find(p => p.kind === 'episode').result_memory_id);
      const topic = f.repository.getMemory(proposals.find(p => p.kind === 'topic').result_memory_id);
      assert.equal(episode.status, 'active');
      assert.equal(topic.status, 'active');

      const epMaterial = readStructureSummaryMaterial(f.repository, episode);
      const tpMaterial = readStructureSummaryMaterial(f.repository, topic);
      assert.equal(epMaterial.fixedScope, true);
      assert.equal(epMaterial.topicScope, undefined);
      assert.equal(isFixedScopeMaterial(epMaterial), true);
      assert.deepEqual(epMaterial.memoryIds, ['closed', 'old']);
      assert.equal(tpMaterial.fixedScope, true);
      assert.equal(tpMaterial.topicScope, true);
      assert.equal(isFixedScopeMaterial(tpMaterial), true);
      assert.deepEqual(tpMaterial.memoryIds, ['closed', 'old']);

      assert.deepEqual(f.repository.listMemoryPersonSpans(episode.id).content.map(s => s.entity_id), [person.id]);
      assert.deepEqual(f.repository.listMemoryPersonSpans(topic.id).content.map(s => s.entity_id), [person.id]);
      assert.equal(episode.event_date, null);
      assert.equal(episode.event_start, '2026-08-01T08:00:00.000Z');
      assert.equal(episode.event_end, '2026-08-03T10:00:00.000Z');
    });
  }
});

test('attaching to legacy 220-member unflagged episode is linkOnly with 0 summary LLM calls, bounded organizationInput, and exact calendar boundaries', async t => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  // Legacy unflagged episode (no fixedScope marker) with 220 existing members.
  const legacyEpisode = repository.upsertEpisode({
    agentId,
    title: 'Long-running project launch',
    content: 'Legacy episode covering the launch.',
    subjectRole: 'user',
    subjectKey: 'lin',
    knownAt: '2026-03-01T00:00:00.000Z',
    eventStart: '2026-03-01T08:00:00.000Z',
    metadata: { structureProposalId: 'legacy-create-prop' },
  });
  const seedMember = (id, fields = {}) => {
    const src = repository.upsertSource({
      agentId,
      sourceKind: 'conversation',
      externalId: `src-${id}`,
      content: fields.content || `Record ${id}.`,
    });
    const mem = repository.upsertMemory({
      id,
      agentId,
      kind: fields.kind || 'event',
      layer: 'episodic',
      title: id,
      content: fields.content || `Record ${id}.`,
      subjectRole: 'user',
      subjectKey: 'lin',
      knownAt: fields.knownAt || '2026-03-05T00:00:00.000Z',
      ...fields,
    });
    repository.linkSource(id, src.id);
    return mem;
  };
  for (let i = 0; i < 220; i++) {
    const id = `legacy-m-${String(i).padStart(3, '0')}`;
    seedMember(id, { eventDate: '2026-03-10' });
    repository.linkMemoryToEpisode({ agentId, episodeId: legacyEpisode.id, memoryId: id });
  }
  assert.equal(readStructureSummaryMaterial(repository, repository.getMemory(legacyEpisode.id)), null);

  // Prepare diverse new members to attach across rounds:
  // 1) ordinary event
  const evOrdinary = seedMember('new-event', { eventStart: '2026-03-15T09:00:00.000Z' });
  // 2) event with eventTimeRange week
  const evWeek = seedMember('new-week', {
    metadata: { eventTimeRange: { startDate: '2026-03-20', endDate: '2026-03-26', precision: 'week' } },
  });
  // 3) plan with expectedDate / expectedTimeRange (ignored while occurred events exist, verified separately on plan-only episode below)
  const planExpected = seedMember('new-plan', {
    kind: 'plan',
    temporalState: 'planned',
    metadata: { expectedDate: '2026-04-01' },
  });
  // 4) top-level sourceTimeKnown: false & timelineOrder: 'synthetic-only' (must NEVER leak 2029 date!)
  const syntheticTop = seedMember('new-synthetic-top', {
    eventDate: '2029-12-31',
    metadata: { sourceTimeKnown: false, timelineOrder: 'synthetic-only' },
  });
  // 5) eventMetadata.sourceTimeKnown: false & eventMetadata.timelineOrder: 'synthetic-only' (must NEVER leak 2030 date!)
  const syntheticNested = seedMember('new-synthetic-nested', {
    eventDate: '2030-06-15',
    metadata: { eventMetadata: { sourceTimeKnown: false, timelineOrder: 'synthetic-only' } },
  });

  const attachViaConsolidation = async memberIds => {
    for (const id of memberIds) {
      repository.upsertEdge({ agentId, fromMemoryId: id, toMemoryId: 'legacy-m-000', relation: 'associated_with', weight: 1 });
    }
    const plan = planMemoryConsolidation({ repository, agentId, triggerMemoryIds: memberIds, organizeNewMemories: true });
    let llmCalls = 0;
    const result = await runMemoryConsolidation({
      repository,
      agentId,
      runId: plan.id,
      structureGenerator: async request => {
        llmCalls++;
        assert.equal(request.schemaName, 'memory-structure-memberships-v1', 'Must never call structure summary LLM.');
        return {
          output: {
            proposals: [{ operation: 'attach', targetMemoryId: legacyEpisode.id, memberIds, confidence: 0.92 }],
          },
        };
      },
    });
    assert.equal(result.status, 'completed', result.error);
    assert.equal(llmCalls, 1);
    return result.structure.proposed[0];
  };

  // Round 1: attach evOrdinary + syntheticTop
  const attach1 = await attachViaConsolidation([evOrdinary.id, syntheticTop.id]);
  assert.equal(attach1.metadata.linkOnly, true);
  assert.deepEqual(attach1.metadata.organizationInput.memories.map(m => m.id).sort(), [evOrdinary.id, syntheticTop.id].sort(),
    'organizationInput must contain only newly attached members, never the 220 existing members.');
  let ep = repository.getMemory(legacyEpisode.id);
  assert.equal(ep.title, legacyEpisode.title);
  assert.equal(ep.content, legacyEpisode.content);
  assert.equal(ep.known_at, legacyEpisode.known_at);
  assert.equal(ep.event_start, '2026-03-10');
  assert.equal(ep.event_end, '2026-03-15', 'Top-level sourceTimeKnown:false synthetic date 2029-12-31 must not leak.');

  // Mutate existing members between rounds (edit, delete, source edit) -> still 0 summary refreshes!
  repository.editMemoryManually({ agentId, memoryId: 'legacy-m-001', patch: { content: 'Edited existing member.' } });
  repository.setMemoryDeleted({ agentId, memoryId: 'legacy-m-002' });
  repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'src-legacy-m-003', content: 'Updated source text.' });
  assert.deepEqual(repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] }), []);

  // Round 2: attach evWeek + planExpected + syntheticNested
  const attach2 = await attachViaConsolidation([evWeek.id, planExpected.id, syntheticNested.id]);
  assert.equal(attach2.metadata.linkOnly, true);
  assert.deepEqual(attach2.metadata.organizationInput.memories.map(m => m.id).sort(), [evWeek.id, planExpected.id, syntheticNested.id].sort());
  ep = repository.getMemory(legacyEpisode.id);
  assert.equal(ep.content, legacyEpisode.content);
  assert.equal(ep.event_start, '2026-03-10');
  assert.equal(ep.event_end, '2026-03-26', 'eventTimeRange endDate must apply, while syntheticNested 2030-06-15 must not leak.');

  // Dismiss Round 2 -> removes only Round 2 edges and recalculates boundary back to 2026-03-15.
  resolveMemoryStructureProposal(repository, { agentId, proposalId: attach2.id, action: 'dismiss' });
  ep = repository.getMemory(legacyEpisode.id);
  assert.equal(ep.content, legacyEpisode.content);
  assert.equal(ep.event_start, '2026-03-10');
  assert.equal(ep.event_end, '2026-03-15');
  assert.deepEqual(repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'], statuses: ['pending'] }), []);

  // Verify plan/open_loop expectedDate & expectedTimeRange + SQLite false restoration on a plan-only fixed-scope episode.
  const p1 = seedMember('plan-1', { kind: 'plan', temporalState: 'planned', metadata: { expectedDate: '2026-05-02' } });
  const p2 = seedMember('plan-2', { kind: 'open_loop', temporalState: 'planned', metadata: { expectedTimeRange: { startDate: '2026-05-05', endDate: '2026-05-08', precision: 'range' } } });
  const p3 = seedMember('plan-3', { kind: 'plan', temporalState: 'planned', metadata: { expectedDate: '2026-05-20' } });
  const pSynth = seedMember('plan-synth', { kind: 'plan', temporalState: 'planned', metadata: { expectedDate: '2031-01-01', eventMetadata: { sourceTimeKnown: false } } });
  const createdPlanEp = proposeMemoryStructure(repository, {
    agentId, kind: 'episode', title: 'Upcoming workshop', content: 'Lin’s upcoming workshop plans.',
    memberIds: [p1.id, p2.id], fixedScope: true, eventStart: '2026-05-02', eventEnd: '2026-05-08',
  });
  const planAttach = proposeMemoryStructure(repository, {
    agentId, kind: 'episode', operation: 'attach', targetMemoryId: createdPlanEp.result_memory_id,
    memberIds: [p3.id, pSynth.id], linkOnly: true,
  });
  let planEp = repository.getMemory(createdPlanEp.result_memory_id);
  assert.equal(planEp.event_start, '2026-05-02');
  assert.equal(planEp.event_end, '2026-05-20', 'expectedDate/expectedTimeRange must apply and eventMetadata.sourceTimeKnown:false must not leak.');
  resolveMemoryStructureProposal(repository, { agentId, proposalId: planAttach.id, action: 'dismiss' });
  planEp = repository.getMemory(createdPlanEp.result_memory_id);
  assert.equal(planEp.event_start, '2026-05-02');
  assert.equal(planEp.event_end, '2026-05-08');
});

test('member mutations and legacy pending/failed episode structure-summary tasks never block recall and skip with 0 LLM calls', async t => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  const m1 = repository.upsertMemory({ id: 'e-1', agentId, kind: 'event', layer: 'episodic', content: 'Lin booked a museum ticket.' });
  const m2 = repository.upsertMemory({ id: 'e-2', agentId, kind: 'event', layer: 'episodic', content: 'Lin checked opening hours.' });
  const created = proposeMemoryStructure(repository, {
    agentId, kind: 'episode', title: 'Museum outing', content: 'Lin’s museum outing.',
    memberIds: [m1.id, m2.id], fixedScope: true,
  });
  const episodeId = created.result_memory_id;
  const episode = repository.getMemory(episodeId);

  // Member edits, soft delete, unlink -> 0 episode structure-summary tasks queued.
  repository.editMemoryManually({ agentId, memoryId: m1.id, patch: { content: 'Lin booked two museum tickets.' } });
  repository.unlinkMemoryFromEpisode({ agentId, memoryId: m2.id, episodeId });
  repository.setMemoryDeleted({ agentId, memoryId: m2.id });
  assert.deepEqual(repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-summary'] }), []);

  // Seed legacy pending AND failed episode structure-summary tasks (simulating pre-upgrade DB).
  const legacyPending = repository.enqueueMaintenanceTask({
    agentId,
    lane: 'semantic',
    taskType: 'structure-summary',
    payload: {
      batchId: 'legacy-pending-ep',
      memoryIds: [episodeId],
      expectedSummary: { title: episode.title, content: episode.content, revision: 0 },
    },
  });
  const legacyFailed = repository.enqueueMaintenanceTask({
    agentId,
    lane: 'semantic',
    taskType: 'structure-summary',
    payload: {
      batchId: 'legacy-failed-ep',
      memoryIds: [episodeId],
      expectedSummary: { title: episode.title, content: episode.content, revision: 0 },
    },
  });
  database.prepare("UPDATE memory_maintenance_tasks SET status = 'failed' WHERE id = ?").run(legacyFailed.id);

  // Immediately excluded from unavailableStructureSummaryIds & structureSummaryNeedsRefresh.
  assert.equal(structureSummaryNeedsRefresh(repository, agentId, episodeId), false);
  assert.equal(unavailableStructureSummaryIds(repository, agentId).has(episodeId), false);

  // Maintenance claims the legacy pending task and settles it with 0 LLM calls.
  let llmCalls = 0;
  await runSemanticTaskMaintenance({
    repository,
    agentId,
    structureGenerator: async () => {
      llmCalls++;
      throw new Error('Legacy episode summary task must not invoke LLM.');
    },
  });
  assert.equal(llmCalls, 0);
  const settled = repository.getMaintenanceTask(agentId, legacyPending.id);
  assert.equal(settled.status, 'completed');
  assert.equal(settled.result.status, 'skipped');
  assert.equal(settled.result.reason, 'episode-fixed-scope');
});

test('fixed-scope episode respects sourceScope cutoffs and eraseEventSources on defining vs linkOnly members', async t => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-ep-scope-'));
  const agentId = 'scope-agent';
  const at = '2026-09-06T00:00:00.000Z';
  const scope = (upper = 3, clears = []) => ({ owner: 'product-events', agentId, eventUpperBound: upper, clears });
  const memory = createMemoryService({ dataRoot, agentId, defaults: { primaryUserId: 'user-a', userName: 'User', memoryOwner: 'A' } });
  t.after(async () => { await memory.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });

  memory.appendEventSources({
    scope: scope(3),
    events: [1, 2, 3].map(n => ({
      occurredAt: at,
      content: { text: `MUSEUM_STEP_${n}` },
      source: {
        version: 1, owner: 'product-events', recipientAgentId: agentId, eventId: `ev-${n}`, commitSequence: n,
        spaceId: n === 3 ? 'direct-b' : 'direct-a', eventType: 'message.created', sender: { kind: 'local-user', id: 'user-a' }, topology: { kind: 'space' },
      },
    })),
  });
  for (let n = 1; n <= 3; n++) await memory.processPendingEvents({ maximumEvents: 1, memoriesOverride: [] });
  const utterances = memory.listMemories({ kinds: ['utterance'] }).items;
  const nodes = memory.withRepository(repository => Object.fromEntries([1, 2, 3].map(n => {
    const u = utterances.find(item => item.content === `MUSEUM_STEP_${n}`);
    const src = repository.getMemoryDetail(agentId, u.id).sources[0];
    const node = repository.upsertMemory({
      id: `step-${n}`, agentId, kind: 'event', layer: 'long_term', title: `step-${n}`, content: `MUSEUM_STEP_${n}`,
      subjectRole: 'user', subjectKey: 'user-a', reality: 'real', evidenceMode: 'explicit', recordedAt: at, eventStart: at,
    });
    repository.linkSource(node.id, src.id);
    return [n, node];
  })));

  const episodeTitle = 'Fixed museum outing';
  const episodeContent = 'User’s museum outing from planning to visit.';
  const episodeId = memory.withRepository(repository => {
    const created = proposeMemoryStructure(repository, {
      agentId, kind: 'episode', fixedScope: true, title: episodeTitle, content: episodeContent,
      memberIds: [nodes[1].id, nodes[2].id],
    });
    proposeMemoryStructure(repository, {
      agentId, kind: 'episode', operation: 'attach', linkOnly: true,
      targetMemoryId: created.result_memory_id, memberIds: [nodes[3].id],
    });
    return created.result_memory_id;
  }, { sourceScope: scope(3) });

  // At cutoff=2 (before linkOnly step-3), episode is recallable and traces only ev-1 & ev-2.
  const earlier = await memory.search(episodeTitle, { sourceScope: scope(2), anchors: [episodeId], persistTrace: false, options: { execution: 'inline' } });
  const epRecord = earlier.records.find(row => row.memoryId === episodeId);
  assert.ok(epRecord, 'Episode must remain recallable in earlier sourceScope.');
  assert.deepEqual(epRecord.eventSources.map(s => s.eventId).sort(), ['ev-1', 'ev-2']);

  // Erasing later linkOnly member (ev-3 in direct-b) removes only its edge and keeps episode content intact.
  const clearLater = memory.eraseEventSources({ id: 'clear-later', scope: scope(3, [{ spaceId: 'direct-b', throughSequence: 3 }]) });
  assert.equal(clearLater.complete, true);
  assert.equal(memory.getMemory(episodeId).memory.status, 'active');
  assert.equal(memory.getMemory(episodeId).memory.content, episodeContent);
  assert.deepEqual(
    memory.withRepository(r => r.listEpisodeMembers({ agentId, episodeId }).map(m => m.id).sort()),
    [nodes[1].id, nodes[2].id].sort(),
  );

  // Erasing a defining member (ev-1 in direct-a) deletes the fixed-scope episode.
  const clearDefining = memory.eraseEventSources({
    id: 'clear-defining',
    scope: scope(3, [{ spaceId: 'direct-b', throughSequence: 3 }, { spaceId: 'direct-a', throughSequence: 1 }]),
  });
  assert.equal(clearDefining.complete, true);
  assert.equal(memory.getMemory(episodeId).memory.status, 'deleted');
});
