import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeAfterTests } from '../../../test/support/suite-resources.mjs';
import {
  MemoryRepository,
  openMemoryDatabase,
  structureSummaryNeedsRefresh,
} from '@suzu-memory/core';
import { createMemoryService } from '@suzu-memory/service';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { modelOutputContract } from '../../../test/support/model-output-fields.mjs';
import {
  ORGANIZATION_SCHEMA_NAME,
  buildRelationGenerationInput,
  buildRelationSnapshot,
  buildStructureSnapshot,
  planMemoryConsolidation,
  proposeStructuresForBatch,
  runMemoryConsolidation,
} from '../src/index.mjs';
import { mergeGenerationMaterials, structureGenerationMaterial, withGenerationReferences } from '../src/generation-input.mjs';
import { creation, fixture, noContinuation } from './fixtures/planned-organization-helpers.mjs';

test('v4 creations accept set-level retrospective participation (history-first slot) and reject history-only or duplicate pairs', async t => {
  const f = fixture(t);
  // Add a second historical event so we can test a history-only pair with two distinct historical IDs.
  f.repository.upsertMemory({
    id: 'old-2',
    agentId: f.agentId,
    kind: 'event',
    layer: 'episodic',
    title: 'old-2',
    content: 'Lin bought tickets in advance.',
    subjectRole: 'user',
    subjectKey: 'lin',
  });
  f.repository.linkSource('old-2', f.source.id);
  f.repository.upsertEdge({
    agentId: f.agentId,
    fromMemoryId: 'closed',
    toMemoryId: 'old-2',
    relation: 'associated_with',
    weight: 1,
    confidence: 1,
  });

  const plan = planMemoryConsolidation({
    repository: f.repository,
    agentId: f.agentId,
    triggerMemoryIds: ['closed', 'cancelled'],
    organizeNewMemories: true,
  });

  let capturedPrompt = '';
  let capturedContract = '';
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      capturedPrompt = payload.messages[0].content;
      capturedContract = modelOutputContract(payload);
      const input = JSON.parse(payload.messages[1].content);
      assert.equal(input.selectionScope, undefined, 'Standard v4 batch omits selectionScope.');
      const memories = [...(input.historicalMaterial?.memories || []), ...input.memories];
      const id = title => memories.find(memory => memory.title === title).id;
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              structure: {
                creations: [
                  // History in firstMemberId, new memory in secondMemberId -> MUST SUCCEED.
                  {
                    kind: 'episode',
                    title: 'Museum outing',
                    content: 'Lin’s planned museum visit and closure.',
                    firstMemberId: id('old'),
                    secondMemberId: id('closed'),
                    confidence: 0.9,
                  },
                  // New memory placed in additionalMemberIds -> MUST SUCCEED.
                  {
                    kind: 'topic',
                    title: 'Museum ticketing',
                    content: 'Lin’s museum ticket planning and cancellations.',
                    firstMemberId: id('old'),
                    secondMemberId: id('old-2'),
                    additionalMemberIds: [id('cancelled')],
                    confidence: 0.85,
                  },
                  // All historical memories -> MUST BE REJECTED.
                  {
                    kind: 'episode',
                    title: 'History only',
                    content: 'Two historical events without any new memory.',
                    firstMemberId: id('old'),
                    secondMemberId: id('old-2'),
                    confidence: 0.8,
                  },
                  // Duplicate member slot -> MUST BE REJECTED.
                  {
                    kind: 'episode',
                    title: 'Duplicate slot',
                    content: 'Duplicate first and second member IDs.',
                    firstMemberId: id('closed'),
                    secondMemberId: id('closed'),
                    confidence: 0.8,
                  },
                ],
                attachments: [],
              },
              relations: { proposals: [] },
              ...(input.continuityEvents ? { continuity: noContinuation(input.continuityEvents) } : {}),
            }),
          },
        }],
      });
    },
  });

  const result = await runMemoryConsolidation({
    repository: f.repository,
    agentId: f.agentId,
    runId: plan.id,
    structureGenerator: generator,
    relationGenerator: generator,
  });

  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(
    result.structure.rejected.map(item => item.code),
    ['MEMORY_ORGANIZATION_INVALID_SELECTION', 'MEMORY_ORGANIZATION_INVALID_SELECTION'],
  );
  const proposals = f.repository.listStructureProposals(f.agentId);
  assert.equal(proposals.length, 2);
  assert.deepEqual(
    proposals.map(p => ({ title: p.title, members: [...p.memberIds].sort() })).sort((a, b) => a.title.localeCompare(b.title)),
    [
      { title: 'Museum outing', members: ['closed', 'old'] },
      { title: 'Museum ticketing', members: ['cancelled', 'old', 'old-2'] },
    ],
  );
  // Prompt and contract explain member fields and retrospective participation rules (en).
  assert.match(capturedPrompt, /firstMemberId.*secondMemberId.*additionalMemberIds/u);
  assert.match(capturedPrompt, /attachments.*memories/u);
  assert.match(capturedContract, /firstMemberId:.*memories/u);

  // Verify Chinese (zh) prompt and contract alignment as well.
  const zhDb = closeAfterTests(openMemoryDatabase(':memory:'));
  const zhRepo = new MemoryRepository(zhDb);
  const zhSrc = zhRepo.upsertSource({ agentId: 'owner', sourceKind: 'conversation', externalId: 'zh', content: '林晚计划周三去博物馆，后来博物馆闭馆取消了参观。' });
  for (const [id, text] of [['zh-old', '林晚计划周三去博物馆。'], ['zh-new', '博物馆闭馆，林晚取消参观。']]) {
    zhRepo.upsertMemory({ id, agentId: 'owner', kind: 'event', layer: 'episodic', title: id, content: text, subjectRole: 'user', subjectKey: 'lin' });
    zhRepo.linkSource(id, zhSrc.id);
  }
  zhRepo.upsertEdge({ agentId: 'owner', fromMemoryId: 'zh-new', toMemoryId: 'zh-old', relation: 'associated_with', weight: 1, confidence: 1 });
  const zhPlan = planMemoryConsolidation({ repository: zhRepo, agentId: 'owner', triggerMemoryIds: ['zh-new'], organizeNewMemories: true });
  let zhPrompt = '';
  let zhContract = '';
  const zhGenerator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const payload = JSON.parse(body);
      zhPrompt = payload.messages[0].content;
      zhContract = modelOutputContract(payload);
      const input = JSON.parse(payload.messages[1].content);
      const rows = [...(input.historicalMaterial?.memories || []), ...input.memories];
      const id = title => rows.find(memory => memory.title === title).id;
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              structure: {
                creations: [{
                  kind: 'episode',
                  title: '博物馆参观取消',
                  content: '林晚周三博物馆参观计划及因闭馆取消的事项。',
                  firstMemberId: id('zh-old'),
                  secondMemberId: id('zh-new'),
                  confidence: 0.9,
                }],
                attachments: [],
              },
              relations: { proposals: [] },
              ...(input.continuityEvents ? { continuity: noContinuation(input.continuityEvents) } : {}),
            }),
          },
        }],
      });
    },
  });
  const zhResult = await runMemoryConsolidation({ repository: zhRepo, agentId: 'owner', runId: zhPlan.id, structureGenerator: zhGenerator, relationGenerator: zhGenerator });
  assert.equal(zhResult.status, 'completed', zhResult.error);
  assert.match(zhPrompt, /firstMemberId.*secondMemberId.*additionalMemberIds/u);
  assert.match(zhPrompt, /attachments.*memories/u);
  assert.match(zhContract, /firstMemberId:.*memories/u);
  assert.equal(zhRepo.listStructureProposals('owner').length, 1);
});

test('non-includeTriggerPairs retrospective scope requires both a trigger and a historical member in any slot order', () => {
  const baseSchema = { type: 'object', properties: { structure: { type: 'object' }, relations: { type: 'object' } } };
  const request = withGenerationReferences({
    schemaName: ORGANIZATION_SCHEMA_NAME,
    schema: baseSchema,
    combinedOutputs: ['structure'],
    input: JSON.stringify({
      memories: [
        { id: 'h1', kind: 'event', title: 'h1', content: 'H1', reality: 'real', worldId: 'primary', worldFrame: 'physical' },
        { id: 'h2', kind: 'event', title: 'h2', content: 'H2', reality: 'real', worldId: 'primary', worldFrame: 'physical' },
        { id: 'n1', kind: 'event', title: 'n1', content: 'N1', reality: 'real', worldId: 'primary', worldFrame: 'physical' },
        { id: 'n2', kind: 'event', title: 'n2', content: 'N2', reality: 'real', worldId: 'primary', worldFrame: 'physical' },
      ],
      candidateContainers: [],
      retrospectiveContext: { triggerMemoryIds: ['n1', 'n2'], historicalMemoryIds: ['h1', 'h2'], includeTriggerPairs: false },
      tasks: ['structure'],
    }),
  }, { historicalPrefix: true, sharedNewFirst: false });

  const wire = JSON.parse(request.modelInput);
  const h1 = wire.historicalMaterial.memories.find(m => m.title === 'h1').id;
  const h2 = wire.historicalMaterial.memories.find(m => m.title === 'h2').id;
  const n1 = wire.memories.find(m => m.title === 'n1').id;
  const n2 = wire.memories.find(m => m.title === 'n2').id;

  const decoded = request.decodeOutput({
    structure: {
      proposals: [
        { operation: 'create', kind: 'episode', title: 'Swapped ok', firstMemberId: h1, secondMemberId: n1, confidence: 0.9 },
        { operation: 'create', kind: 'episode', title: 'Trigger-only bad', firstMemberId: n1, secondMemberId: n2, confidence: 0.9 },
        { operation: 'create', kind: 'episode', title: 'History-only bad', firstMemberId: h1, secondMemberId: h2, confidence: 0.9 },
        { operation: 'create', kind: 'episode', title: 'History in additional ok', firstMemberId: n1, secondMemberId: n2, additionalMemberIds: [h1], confidence: 0.9 },
      ],
      creations: [
        { kind: 'episode', title: 'Swapped ok', firstMemberId: h1, secondMemberId: n1, confidence: 0.9 },
        { kind: 'episode', title: 'Trigger-only bad', firstMemberId: n1, secondMemberId: n2, confidence: 0.9 },
        { kind: 'episode', title: 'History-only bad', firstMemberId: h1, secondMemberId: h2, confidence: 0.9 },
        { kind: 'episode', title: 'History in additional ok', firstMemberId: n1, secondMemberId: n2, additionalMemberIds: [h1], confidence: 0.9 },
      ],
      attachments: [],
    },
  });

  assert.equal(decoded.structure.proposals[0].code, undefined);
  assert.equal(decoded.structure.proposals[1].code, 'MEMORY_ORGANIZATION_INVALID_SELECTION');
  assert.equal(decoded.structure.proposals[2].code, 'MEMORY_ORGANIZATION_INVALID_SELECTION');
  assert.equal(decoded.structure.proposals[3].code, undefined);
});

test('planned consolidation retries fulfilled structure stale-input partial-failure without replaying completed siblings', async t => {
  const f = fixture(t);
  let mutated = false;
  const taskHistory = [];

  const generator = Object.assign(async request => {
    assert.equal(request.schemaName, ORGANIZATION_SCHEMA_NAME);
    const input = JSON.parse(request.input);
    taskHistory.push([...input.tasks]);
    if (!mutated) {
      mutated = true;
      // Mutate historical memory 'old' while the model call is in flight:
      // trigger memories remain unchanged so inputsCurrent() stays true,
      // while stageStructureMemberships hits stale-input on ['old', 'closed'] and returns fulfilled partial-failure.
      f.repository.editMemoryManually({
        agentId: f.agentId,
        memoryId: 'old',
        patch: { content: 'Lin planned a museum visit for Wednesday afternoon.' },
      });
    }
    return {
      output: {
        ...(input.tasks.includes('structure') ? { structure: { proposals: [creation(['old', 'closed'], 'Museum visit')] } } : {}),
        ...(input.tasks.includes('relations') ? { relations: { proposals: [{
          relation: 'causes', fromMemoryId: 'closed', toMemoryId: 'cancelled',
          evidenceSourceIds: [f.source.id], confidence: 0.9, rationale: 'Museum closure caused cancellation.',
        }] } } : {}),
        ...(input.tasks.includes('continuity') ? { continuity: noContinuation(input.continuityEvents || []) } : {}),
      },
    };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });

  const run = () => runMemoryConsolidation({
    repository: f.repository,
    agentId: f.agentId,
    runId: f.plan.id,
    structureGenerator: generator,
    relationGenerator: generator,
  });

  const first = await run();
  assert.equal(first.status, 'retry-pending', first.error);
  assert.equal(first.run.status, 'planned');
  assert.deepEqual(first.run.failureHistory[0].details.staleParts[0].staleOutputs, ['structure']);
  const partAfterFirst = first.run.metadata.organizationProgress.parts[0];
  assert.ok(!partAfterFirst.completedOutputs.includes('structure'), 'Stale partial-failure output must not be marked completed.');
  assert.ok(partAfterFirst.completedOutputs.includes('relations'));
  assert.ok(partAfterFirst.completedOutputs.includes('continuity'));
  assert.equal(f.repository.listRelationProposals(f.agentId).length, 1);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 0);

  const second = await run();
  assert.equal(second.status, 'completed', second.error);
  assert.deepEqual(taskHistory, [
    ['structure', 'relations', 'continuity'],
    ['structure'],
  ]);
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
  assert.equal(f.repository.listRelationProposals(f.agentId).length, 1);
});

test('planned consolidation retries continuity partial-failure with expiredMemoryIds without replaying structure or relations', async t => {
  const f = fixture(t);
  let mutated = false;
  const taskHistory = [];

  const generator = Object.assign(async request => {
    assert.equal(request.schemaName, ORGANIZATION_SCHEMA_NAME);
    const input = JSON.parse(request.input);
    taskHistory.push([...input.tasks]);
    if (!mutated) {
      mutated = true;
      // Mutate historical candidate 'old' while the call is in flight so applyEventContinuity marks matched 'cancelled' expired.
      f.repository.editMemoryManually({
        agentId: f.agentId,
        memoryId: 'old',
        patch: { content: 'Lin booked a Wednesday museum visit.' },
      });
    }
    return {
      output: {
        ...(input.tasks.includes('structure') ? { structure: { proposals: [creation(['closed', 'cancelled'], 'Museum closure')] } } : {}),
        ...(input.tasks.includes('relations') ? { relations: { proposals: [] } } : {}),
        ...(input.tasks.includes('continuity') ? {
          continuity: {
            matches: (input.continuityEvents || []).map(({ memoryId }) => (
              memoryId === 'cancelled'
                ? { memoryId, resolution: 'matched', candidateId: 'old', relation: 'cancels', rationale: 'Lin cancelled the visit.' }
                : { memoryId, resolution: 'new', candidateId: '', relation: '', rationale: 'Independent.' }
            )),
          },
        } : {}),
      },
    };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });

  const run = () => runMemoryConsolidation({
    repository: f.repository,
    agentId: f.agentId,
    runId: f.plan.id,
    structureGenerator: generator,
    relationGenerator: generator,
  });

  const first = await run();
  assert.equal(first.status, 'retry-pending', first.error);
  assert.deepEqual(first.run.failureHistory[0].details.staleParts[0].staleOutputs, ['continuity']);
  const partAfterFirst = first.run.metadata.organizationProgress.parts[0];
  assert.ok(!partAfterFirst.completedOutputs.includes('continuity'), 'Expired continuity output must not be marked completed.');
  assert.ok(partAfterFirst.completedOutputs.includes('structure'));
  assert.ok(partAfterFirst.completedOutputs.includes('relations'));
  assert.equal(f.repository.getMemory('cancelled').metadata?.eventContinuity, undefined);

  const second = await run();
  assert.equal(second.status, 'completed', second.error);
  assert.deepEqual(taskHistory, [
    ['structure', 'relations', 'continuity'],
    ['continuity'],
  ]);
  assert.equal(f.repository.getMemory('cancelled').metadata?.eventContinuity?.resolution, 'matched');
  assert.equal(f.repository.getMemory('cancelled').metadata?.eventContinuity?.relation, 'cancels');
  assert.equal(f.repository.listStructureProposals(f.agentId).length, 1);
});

test('non-retryable invalid-candidate rejections settle without entering a retry loop', async t => {
  const f = fixture(t);
  let calls = 0;
  const generator = Object.assign(async request => {
    calls += 1;
    const input = JSON.parse(request.input);
    return {
      output: {
        structure: { proposals: [{ operation: 'create', kind: 'episode', title: 'Bad', content: 'Bad.', memberIds: ['missing-id'], confidence: 0.9 }] },
        relations: { proposals: [{ relation: 'causes', fromMemoryId: 'closed', toMemoryId: 'closed', evidenceSourceIds: [f.source.id], confidence: 0.9, rationale: 'Self loop.' }] },
        continuity: noContinuation(input.continuityEvents || []),
      },
    };
  }, { supportsCombinedConsolidation: true, supportsPlannedOrganization: true });

  const result = await runMemoryConsolidation({
    repository: f.repository,
    agentId: f.agentId,
    runId: f.plan.id,
    structureGenerator: generator,
    relationGenerator: generator,
  });
  assert.equal(calls, 1);
  assert.equal(result.status, 'no-proposals');
  assert.equal(result.run.status, 'no_proposals');
  assert.equal(result.structure.rejected[0].retryable, false);
  assert.equal(result.relations.rejected[0].retryable, false);
});

test('continuityWireRejection preserves newQuote and oldQuote so extra-property contradicts is diagnosed as invalid-decision-shape, not missing quotes', async t => {
  const f = fixture(t, ':memory:', {
    content: 'The museum was closed, and later Lin heard it was open.',
    eventFieldsById: {
      closed: { content: 'The museum was closed.' },
      cancelled: { content: 'Lin heard it was open.' },
    },
  });

  let repairProblems = null;
  let repairEvents = null;
  const generator = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test', apiKey: 'fixture', model: 'fixture' },
    fetchImpl: async (_url, { body }) => {
      const input = JSON.parse(JSON.parse(body).messages[1].content);
      if (input.continuityEvents) {
        const rows = [...(input.historicalMaterial?.memories || []), ...input.memories];
        const id = title => rows.find(memory => memory.title === title).id;
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                structure: { creations: [], attachments: [] },
                relations: { proposals: [] },
                continuity: {
                  matches: [{
                    memoryId: id('cancelled'),
                    resolution: 'matched',
                    candidateId: id('closed'),
                    relation: 'contradicts',
                    newQuote: 'it was open',
                    oldQuote: 'The museum was closed',
                    extraUnknownField: 'triggers wire rejection',
                  }],
                },
              }),
            },
          }],
        });
      }
      const rows = input.memories || [];
      const titleById = new Map(rows.map(memory => [memory.id, memory.title]));
      repairEvents = input.events.map(event => titleById.get(event.memoryId));
      repairProblems = input.validationErrors.flatMap(entry => entry.problems);
      const id = title => rows.find(memory => memory.title === title)?.id;
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              matches: [{
                memoryId: id('cancelled'),
                resolution: 'matched',
                candidateId: id('closed'),
                relation: 'contradicts',
                newQuote: 'it was open',
                oldQuote: 'The museum was closed',
              }],
            }),
          },
        }],
      });
    },
  });

  await runMemoryConsolidation({
    repository: f.repository,
    agentId: f.agentId,
    runId: f.plan.id,
    structureGenerator: generator,
    relationGenerator: generator,
  });

  assert.deepEqual(repairEvents, ['cancelled']);
  assert.deepEqual(repairProblems, ['invalid-decision-shape']);
  assert.ok(f.repository.findEdge({ agentId: f.agentId, fromMemoryId: 'cancelled', toMemoryId: 'closed', relation: 'contradicts' }));
  assert.equal(f.repository.getMemory('closed').status, 'disputed');
  assert.equal(f.repository.getMemory('cancelled').status, 'disputed');
});

test('buildStructureSnapshot filters memoryView sources by sourceView so knownAt agrees with buildRelationSnapshot during mergeGenerationMaterials', async t => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-scope-check-'));
  const agentId = 'scope-owner';
  const scope = (upper = 2, clears = []) => ({ owner: 'product-events', agentId, eventUpperBound: upper, clears });
  const memory = createMemoryService({ dataRoot, agentId, defaults: { primaryUserId: 'user-a', userName: 'User', memoryOwner: 'A' } });
  t.after(async () => { await memory.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });

  memory.appendEventSources({
    scope: scope(2),
    events: [
      {
        occurredAt: '2026-09-01T08:00:00.000Z',
        content: { text: 'FIRST_REPORT' },
        source: {
          version: 1, owner: 'product-events', recipientAgentId: agentId, eventId: 'ev-1', commitSequence: 1,
          spaceId: 'direct-a', eventType: 'message.created', sender: { kind: 'local-user', id: 'user-a' }, topology: { kind: 'space' },
        },
      },
      {
        occurredAt: '2026-09-05T08:00:00.000Z',
        content: { text: 'LATER_REPORT' },
        source: {
          version: 1, owner: 'product-events', recipientAgentId: agentId, eventId: 'ev-2', commitSequence: 2,
          spaceId: 'direct-a', eventType: 'message.created', sender: { kind: 'local-user', id: 'user-a' }, topology: { kind: 'space' },
        },
      },
    ],
  });
  for (let n = 1; n <= 2; n++) await memory.processPendingEvents({ maximumEvents: 1, memoriesOverride: [] });

  const utterances = memory.listMemories({ kinds: ['utterance'] }).items;
  memory.withRepository(repository => {
    const u1 = utterances.find(item => item.content === 'FIRST_REPORT');
    const u2 = utterances.find(item => item.content === 'LATER_REPORT');
    const s1 = repository.getMemoryDetail(agentId, u1.id).sources[0];
    const s2 = repository.getMemoryDetail(agentId, u2.id).sources[0];
    // Mark s1 as synthetic/unknown time while s2 has a known timestamp.
    repository.database.prepare('UPDATE source_records SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...s1.metadata, sourceTimeKnown: false }), s1.id);
    repository.upsertMemory({
      id: 'rel-1',
      agentId,
      kind: 'relationship',
      layer: 'semantic',
      stateFamily: 'relationship',
      representationLayer: 'reported',
      title: 'Friends',
      content: 'User and Alex are friends.',
      knownAt: '2026-09-01T08:00:00.000Z',
      metadata: { reportedStateProposalId: 'prop-1' },
    });
    repository.linkSource('rel-1', s1.id, 'evidence', { metadata: { reportedStateProposalId: 'prop-1' } });
    // Later sameStateConfirmation source s2 is outside scope(1), while rel-1 remains eligible via s1.
    repository.linkSource('rel-1', s2.id, 'reported_state_reinforce', {
      metadata: {
        sameStateConfirmation: true,
        observationId: 'obs-2',
      },
    });
  });

  // Under sourceScope cutoff=1, rel-1 is visible via s1 (sourceTimeKnown: false), while s2 is outside sourceView.sourceIds.
  const merged = memory.withRepository(repository => {
    const structSnap = buildStructureSnapshot({ repository, agentId, memoryIds: ['rel-1'] });
    const relSnap = buildRelationSnapshot({ repository, agentId, memoryIds: ['rel-1'] });
    assert.equal(structSnap.currentMemories.length, 1);
    assert.equal(relSnap.memories.length, 1);
    assert.equal(structSnap.currentMemories[0].knownAt, relSnap.memories[0].knownAt);
    assert.equal(structSnap.currentMemories[0].sourceTimeKnown, false);
    assert.equal(relSnap.memories[0].sourceTimeKnown, false);
    return mergeGenerationMaterials([
      structureGenerationMaterial(structSnap),
      JSON.parse(buildRelationGenerationInput(relSnap)),
    ]);
  }, { sourceScope: scope(1) });

  assert.equal(merged.memories.length, 1);
  assert.equal(merged.memories[0].knownAt, null);
});

test('buildStructureSnapshot excludes pending legacy dynamic topics by default while proposeStructuresForBatch opts in', async () => {
  const database = closeAfterTests(openMemoryDatabase(':memory:'));
  const repository = new MemoryRepository(database);
  const agentId = 'owner';

  const legacyTopic = repository.upsertTopic({
    id: 'legacy-dynamic-topic',
    agentId,
    title: 'Woodworking notes',
    content: 'Old summary pending refresh.',
    subjectRole: 'user',
    subjectKey: 'lin',
  });
  const m1 = repository.upsertMemory({
    id: 'm1', agentId, kind: 'event', layer: 'episodic', title: 'Sawing', content: 'Cut dovetails.',
    subjectRole: 'user', subjectKey: 'lin',
  });
  const m2 = repository.upsertMemory({
    id: 'm2', agentId, kind: 'event', layer: 'episodic', title: 'Planing', content: 'Planed the tabletop.',
    subjectRole: 'user', subjectKey: 'lin',
  });
  repository.linkMemoryToTopic({ agentId, memoryId: m1.id, topicId: legacyTopic.id });

  // Mark legacy dynamic topic as awaiting structure-summary refresh (unavailable).
  repository.enqueueMaintenanceTask({
    agentId,
    lane: 'semantic',
    taskType: 'structure-summary',
    payload: {
      batchId: 'pending-dynamic-refresh',
      memoryIds: [legacyTopic.id],
      expectedSummary: {
        title: legacyTopic.title,
        content: legacyTopic.content,
        revision: legacyTopic.metadata?.structureSummaryRevision ?? 0,
      },
    },
  });
  assert.equal(structureSummaryNeedsRefresh(repository, agentId, legacyTopic.id), true);

  // Default buildStructureSnapshot (used by v4 linkOnly pipeline & planner) excludes the stale dynamic topic.
  const defaultSnap = buildStructureSnapshot({
    repository,
    agentId,
    memoryIds: [m1.id, m2.id],
    nearbyContainerIds: [legacyTopic.id],
  });
  assert.deepEqual(defaultSnap.candidateContainers, []);

  // Explicit opt-in includes it.
  const optInSnap = buildStructureSnapshot({
    repository,
    agentId,
    memoryIds: [m1.id, m2.id],
    nearbyContainerIds: [legacyTopic.id],
    includePendingLegacyDynamicTopics: true,
  });
  assert.deepEqual(optInSnap.candidateContainers.map(c => c.id), [legacyTopic.id]);

  // Standalone proposeStructuresForBatch opts in and refreshes the topic summary on attach.
  let summaryCalled = false;
  const result = await proposeStructuresForBatch({
    repository,
    agentId,
    memoryIds: [m2.id],
    nearbyContainerIds: [legacyTopic.id],
    generator: async request => {
      if (request.schemaName === 'memory-structure-summary-v1') {
        summaryCalled = true;
        return { output: { title: 'Woodworking notes', content: 'Updated woodworking notes covering sawing and planing.' } };
      }
      return {
        output: {
          proposals: [{ operation: 'attach', kind: 'topic', targetMemoryId: legacyTopic.id, memberIds: [m2.id], content: 'Updated.', confidence: 0.9 }],
        },
      };
    },
  });
  assert.equal(result.status, 'proposed');
  assert.equal(summaryCalled, true);
  assert.equal(repository.getMemory(legacyTopic.id).content, 'Updated woodworking notes covering sawing and planing.');
});
