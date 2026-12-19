import assert from 'node:assert/strict';
import test from 'node:test';

import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createOpenAiCompatibleStructuredGenerator } from '@suzu-memory/providers';
import { appendCompanionEvents, processPendingCompanionEvents } from '../src/index.mjs';
import { generateCompanionEventBatch } from '../src/processing-stages.mjs';

const AGENT_ID = 'agent-truncation-safety';
const IDENTITY = {
  companionId: 'companion-suzu',
  companionName: 'Suzu',
  primaryUserId: 'user-lin',
  primaryUserName: 'Lin',
  relationshipLabel: 'friend',
};

function makeEvent(index, text) {
  return {
    eventId: `wrap-msg-${index}`,
    eventType: 'conversation.turn',
    occurredAt: `2026-08-10T02:0${index}:00.000Z`,
    actor: { role: 'user', id: IDENTITY.primaryUserId, name: IDENTITY.primaryUserName },
    content: { text },
  };
}

function wireEvent(ref, title, content) {
  return {
    category: 'event',
    title,
    content,
    subject: { ref: 'P2' },
    actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
    evidenceMode: 'explicit',
    temporalState: 'completed',
    confidence: 0.9,
    importance: 0.6,
    evidence: [ref],
  };
}

function wireReflection(ref, title, content) {
  return {
    category: 'reflection',
    title,
    content,
    subject: { ref: 'P2' },
    actors: [{ role: 'experiencer', person: { ref: 'P2' } }],
    evidenceMode: 'explicit',
    temporalState: 'current',
    confidence: 0.85,
    importance: 0.6,
    evidence: [ref],
  };
}

test('multi-pass category wrap-around truncation never slices by max(sourceRefs) and safely half-splits with zero silent loss', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);

  const texts = [
    'Lin finished the studio report and realized early drafts reduce stress.',
    'Lin visited the river park and felt walking alone restores focus.',
    'Lin organized the archive shelf and noticed labeling saves hours.',
    'Lin baked sourdough bread and concluded slow fermentation improves flavor.',
  ];

  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: texts.map((text, index) => makeEvent(index, text)),
  });

  const seenBatches = [];
  const seenSchemas = [];
  let currentRequest;

  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, { body }) => {
      assert.equal(Object.hasOwn(currentRequest, 'allowPartialOutput'), false);
      seenSchemas.push(currentRequest.schemaName);
      const payload = JSON.parse(body);
      const userContent = payload.messages[1].content;
      const messages = [...userContent.matchAll(/^\[(M\d{4})\].*?Lin ([^\n]+)/gmu)];
      seenBatches.push(messages.length);

      if (messages.length > 2) {
        // Real-world multi-pass wrap-around: Pass 1 finishes all 4 events (M0001..M0004, so max ref is ALREADY M0004!),
        // then Pass 2 wraps back to M0001 for reflections and truncates mid-object.
        const pass1Events = messages.map(([, ref, clause], idx) => wireEvent(ref, `Event ${idx + 1}`, `Lin ${clause}`));
        const truncated = '{"memories":[' + pass1Events.map(item => JSON.stringify(item)).join(',')
          + ',{"category":"reflection","title":"Cut reflection","content":"Lin realized';
        return Response.json({
          id: 'wrap-trunc-1',
          model: 'fixture',
          usage: { prompt_tokens: 200, completion_tokens: 600 },
          choices: [{ finish_reason: 'length', message: { content: truncated } }],
        });
      }

      // After safe 2+2 half-split, both events and reflections are produced cleanly for every message.
      const memories = messages.flatMap(([, ref, clause], idx) => [
        wireEvent(ref, `Event ${seenBatches.length}-${idx}`, `Event: Lin ${clause}`),
        wireReflection(ref, `Reflection ${seenBatches.length}-${idx}`, `Reflection: Lin ${clause}`),
      ]);
      return Response.json({
        id: `wrap-ok-${seenBatches.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 120, completion_tokens: 240 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ memories }) } }],
      });
    },
  });

  const generator = request => {
    currentRequest = request;
    return native(request);
  };

  for (let pass = 0; pass < 2; pass++) {
    const result = await processPendingCompanionEvents({
      repository,
      agentId: AGENT_ID,
      identity: IDENTITY,
      generator,
      now: new Date(`2026-08-10T03:0${pass}:00.000Z`),
    });
    assert.equal(result.status, 'processed');
    assert.equal(result.partialWatermark, undefined);
    assert.equal(result.generationDiagnostics.degraded, false);
  }

  // Must half-split [4 -> 2, 2] and NEVER invoke extraction repair-v5 tail slicing.
  assert.deepEqual(seenBatches, [4, 2, 2]);
  assert.deepEqual(seenSchemas, [
    'long-term-memory-extraction-v4',
    'long-term-memory-extraction-v4',
    'long-term-memory-extraction-v4',
  ]);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['archived'] }).total, 4);
  const eventsStored = repository.listMemories(AGENT_ID, { kinds: ['event'], limit: 20 }).items;
  const reflectionsStored = repository.listMemories(AGENT_ID, { kinds: ['reflection'], limit: 20 }).items;
  assert.equal(eventsStored.length, 4);
  assert.equal(reflectionsStored.length, 4, 'All second-pass reflections for M0001..M0004 must be preserved with zero silent loss.');
});

test('injected generator returning metadata.outputTruncated also falls back to MAX_TOKENS half-split instead of flat tail slicing', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);

  const texts = ['Alpha note.', 'Beta note.', 'Gamma note.', 'Delta note.'];
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: texts.map((text, index) => makeEvent(index + 4, text)),
  });

  const batchSizes = [];
  const generator = async request => {
    assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
    const messages = [...request.modelInput.matchAll(/^\[(M\d{4})\].*?((?:Alpha|Beta|Gamma|Delta) note\.)/gmu)];
    batchSizes.push(messages.length);
    if (messages.length > 2) {
      return {
        output: { memories: [wireEvent('M0001', 'Alpha', 'Alpha note.'), wireEvent('M0004', 'Delta', 'Delta note.')] },
        metadata: { provider: 'host-injected', outputTruncated: true },
        usage: { prompt_tokens: 90, completion_tokens: 150 },
      };
    }
    return {
      output: { memories: messages.map(([, ref, text]) => wireEvent(ref, text, text)) },
      usage: { prompt_tokens: 60, completion_tokens: 80 },
    };
  };

  for (let pass = 0; pass < 2; pass++) {
    const result = await processPendingCompanionEvents({
      repository,
      agentId: AGENT_ID,
      identity: IDENTITY,
      generator,
      now: new Date(`2026-08-10T04:0${pass}:00.000Z`),
    });
    assert.equal(result.status, 'processed');
    assert.equal(result.partialWatermark, undefined);
  }

  assert.deepEqual(batchSizes, [4, 2, 2]);
  assert.deepEqual(
    repository.listMemories(AGENT_ID, { kinds: ['event'], limit: 20 }).items.map(item => item.content).sort(),
    texts.slice().sort(),
  );
});

function makeTurn(index, text, role = 'user') {
  return {
    eventId: `chunk-msg-${String(index).padStart(2, '0')}`,
    eventType: 'conversation.turn',
    occurredAt: `2026-08-12T04:${String(index).padStart(2, '0')}:00.000Z`,
    actor: role === 'companion'
      ? { role: 'companion', id: IDENTITY.companionId, name: IDENTITY.companionName }
      : { role: 'user', id: IDENTITY.primaryUserId, name: IDENTITY.primaryUserName },
    content: { text },
  };
}

function extractCoreMessages(userContent) {
  const section = userContent.split(/【待提取记忆的对话正文】|【Conversation evidence】/u)[1] || userContent;
  const body = section.split(/【只读的后文衔接】|【Later context】/u)[0] || section;
  return [...body.matchAll(/^\[(M\d{4})\][^\n]*?P\d+[：:]\s*(.+)$/gmu)].map(([, ref, text]) => ({
    ref,
    text: text.replace(/〔\d+〕/gu, '').trim(),
  }));
}

test('chunkPolicy flat memories[] MAX_TOKENS safely splits, carries previousContext, repacks split tail with new pending events, and restores full window', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);

  const initialTurns = [
    ['MsgA Lin visited the library.', 'user'],
    ['MsgB Suzu noted the library hours.', 'companion'],
    ['MsgC Lin repaired the bicycle chain.', 'user'],
    ['MsgD Suzu checked the spare tube.', 'companion'],
    ['MsgE Lin cooked tomato soup.', 'user'],
    ['MsgF Suzu washed the bowls.', 'companion'],
  ];
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: initialTurns.map(([text, role], index) => makeTurn(index + 1, text, role)),
  });

  const seenBatches = [];
  const seenPrevious = [];
  const seenSchemas = [];
  let currentRequest;

  const native = createOpenAiCompatibleStructuredGenerator({
    connection: { baseUrl: 'https://provider.test/v1', model: 'fixture', apiKey: 'secret' },
    fetchImpl: async (_url, { body }) => {
      assert.equal(Object.hasOwn(currentRequest, 'allowPartialOutput'), false);
      seenSchemas.push(currentRequest.schemaName);
      const payload = JSON.parse(body);
      const userContent = payload.messages[1].content;
      const core = extractCoreMessages(userContent);
      const prevSection = userContent.match(/【(?:只读的前文衔接|Earlier context)】([\s\S]*?)【(?:待提取记忆的对话正文|Conversation evidence)】/u)?.[1] || '';
      seenBatches.push(core.map(item => item.text.slice(0, 4)));
      seenPrevious.push(prevSection);

      if (seenBatches.length === 1) {
        // First pass of 6 messages hits MAX_TOKENS in flat memories[] format.
        const truncated = `{"memories":[${JSON.stringify(wireEvent('M0001', 'Library visit', 'MsgA Lin visited the library.'))},{"category":"event","title":"Cut`;
        return Response.json({
          id: 'chunk-trunc-1',
          model: 'fixture',
          usage: { prompt_tokens: 300, completion_tokens: 700 },
          choices: [{ finish_reason: 'length', message: { content: truncated } }],
        });
      }

      const memories = core.map(({ ref, text }) => wireEvent(ref, text.slice(0, 12), text));
      return Response.json({
        id: `chunk-ok-${seenBatches.length}`,
        model: 'fixture',
        usage: { prompt_tokens: 200, completion_tokens: 250 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ memories }) } }],
      });
    },
  });

  const generator = request => {
    currentRequest = request;
    return native(request);
  };

  const chunkPolicy = { maximumCoreMessages: 6, flush: true };
  const pass1 = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator,
    chunkPolicy,
    now: new Date('2026-08-12T05:00:00.000Z'),
  });
  assert.equal(pass1.status, 'processed');
  assert.equal(pass1.partialWatermark, undefined);
  assert.equal(pass1.messagesArchived, 2);
  assert.equal(pass1.generationDiagnostics.degraded, false);

  const archivedAfterPass1 = repository.listInputEvents(AGENT_ID, { statuses: ['archived'], limit: 20 }).items;
  assert.equal(archivedAfterPass1.length, 2);
  for (const row of archivedAfterPass1) {
    assert.equal(row.metadata?.suzuMemoryProcessing?.extractionMaximumMessages, undefined,
      'Archived split prefix must clear extractionMaximumMessages');
  }
  const pendingAfterPass1 = repository.listInputEvents(AGENT_ID, { statuses: ['pending'], limit: 20 }).items;
  assert.deepEqual(pendingAfterPass1.map(row => row.content.text.slice(0, 4)), ['MsgC', 'MsgD', 'MsgE', 'MsgF']);
  for (const row of pendingAfterPass1) {
    assert.equal(row.metadata?.suzuMemoryProcessing?.extractionMaximumMessages, 3,
      'Remaining split tail must persist extractionMaximumMessages=floor(6/2)=3');
  }

  // Append newly arrived pending turns G..M while split tail C..F is still queued at head.
  const followUpTurns = [
    ['MsgG Suzu put away the bowls.', 'companion'],
    ['MsgH Lin booked Friday train tickets.', 'user'],
    ['MsgI Suzu confirmed the station gate.', 'companion'],
    ['MsgJ Lin packed the rain jacket.', 'user'],
    ['MsgK Suzu checked the weather forecast.', 'companion'],
    ['MsgL Lin bought coffee beans.', 'user'],
    ['MsgM Suzu prepped the thermos.', 'companion'],
  ];
  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: followUpTurns.map(([text, role], index) => makeTurn(index + 7, text, role)),
  });

  // Pass 2: capped at 3 by MsgC's extractionMaximumMessages -> consumes [MsgC, MsgD] with [MsgA, MsgB] as previousContext.
  const pass2 = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator,
    chunkPolicy,
    now: new Date('2026-08-12T05:05:00.000Z'),
  });
  assert.equal(pass2.status, 'processed');
  assert.equal(pass2.partialWatermark, undefined);
  assert.equal(pass2.messagesArchived, 2);
  assert.equal(pass2.previousContextMessages, 2);

  // Pass 3: [MsgE, MsgF] (2 remaining split-tail events < cap 3) repacks with newly arrived MsgG under cap 3, with [MsgC, MsgD] as previousContext.
  const pass3 = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator,
    chunkPolicy,
    now: new Date('2026-08-12T05:10:00.000Z'),
  });
  assert.equal(pass3.status, 'processed');
  assert.equal(pass3.messagesArchived, 3);
  assert.equal(pass3.previousContextMessages, 2);

  // Pass 4: split tail fully archived; MsgH has no extractionMaximumMessages so full chunkPolicy window (6) restores and processes [MsgH..MsgM] in one batch.
  const pass4 = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator,
    chunkPolicy,
    now: new Date('2026-08-12T05:15:00.000Z'),
  });
  assert.equal(pass4.status, 'processed');
  assert.equal(pass4.messagesArchived, 6);
  assert.equal(pass4.previousContextMessages, 1);

  assert.deepEqual(seenBatches, [
    ['MsgA', 'MsgB', 'MsgC', 'MsgD', 'MsgE', 'MsgF'],
    ['MsgA', 'MsgB'],
    ['MsgC', 'MsgD'],
    ['MsgE', 'MsgF', 'MsgG'],
    ['MsgH', 'MsgI', 'MsgJ', 'MsgK', 'MsgL', 'MsgM'],
  ]);
  assert.match(seenPrevious[2], /MsgA[\s\S]*MsgB/u, 'Pass 2 must carry archived MsgA, MsgB as previousContextEvents');
  assert.match(seenPrevious[3], /MsgC[\s\S]*MsgD/u, 'Pass 3 must carry archived MsgC, MsgD as previousContextEvents');
  assert.match(seenPrevious[4], /MsgG/u, 'Pass 4 must carry archived MsgG as previousContextEvents');
  assert.deepEqual(seenSchemas, Array(5).fill('long-term-memory-extraction-v4'));
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['archived'] }).total, 13);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['pending'] }).total, 0);
  assert.equal(repository.listMaintenanceTasks(AGENT_ID, { taskTypes: ['long-term-extraction'] }).length, 0);
  assert.equal(repository.listMemories(AGENT_ID, { kinds: ['event'], limit: 20 }).items.length, 13);
});

test('single message hitting MAX_TOKENS isolates in 1 call via rawEvidenceFallback and unblocks the next message', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);

  appendCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [
      makeTurn(1, 'Poison single message.'),
      makeTurn(2, 'Healthy follow-up message.'),
    ],
  });

  let poisonCalls = 0;
  const generator = async request => {
    assert.equal(request.schemaName, 'long-term-memory-extraction-v4');
    const core = extractCoreMessages(request.modelInput);
    if (core.some(item => item.text.includes('Poison'))) {
      poisonCalls++;
      throw Object.assign(new Error('Single message output limit'), { code: 'MAX_TOKENS', partialOutput: null });
    }
    return { output: { memories: core.map(({ ref, text }) => wireEvent(ref, 'Healthy', text)) } };
  };

  const isolated = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    maximumEvents: 1,
    generator,
    now: new Date('2026-08-12T06:00:00.000Z'),
  });
  assert.equal(poisonCalls, 1, 'Single message MAX_TOKENS must exhaust in 1 attempt without retrying');
  assert.equal(isolated.status, 'processed');
  assert.equal(isolated.partialWatermark, undefined);
  assert.equal(isolated.generationDiagnostics.degraded, true);
  assert.equal(isolated.generationDiagnostics.errorCode, 'MAX_TOKENS');
  assert.ok(isolated.generationDiagnostics.failureReviewTaskId);
  assert.equal(repository.listMaintenanceTasks(AGENT_ID, { taskTypes: ['long-term-extraction'] }).length, 1);

  const followUp = await processPendingCompanionEvents({
    repository,
    agentId: AGENT_ID,
    identity: IDENTITY,
    generator,
    now: new Date('2026-08-12T06:05:00.000Z'),
  });
  assert.equal(followUp.status, 'processed');
  assert.equal(followUp.generationDiagnostics.degraded, false);
  assert.equal(repository.listInputEvents(AGENT_ID, { statuses: ['archived'] }).total, 2);
  assert.equal(repository.listMemories(AGENT_ID, { kinds: ['event'], limit: 10 }).items.length, 1);
});

test('indivisible single long message hitting MAX_TOKENS salvages completed memories from partialOutput and rawOutput without wiping to empty', async t => {
  // Part 1: partialOutput with 2 complete memories, tail repair leaves remainder pending -> 2 salvaged memories still archive!
  const db1 = openMemoryDatabase(':memory:');
  t.after(() => db1.close());
  const repo1 = new MemoryRepository(db1);
  appendCompanionEvents({
    repository: repo1,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [makeTurn(1, 'Long single message covering museum visit, bicycle repair, and cooking plans.')],
  });

  const schemas1 = [];
  const res1 = await processPendingCompanionEvents({
    repository: repo1,
    agentId: AGENT_ID,
    identity: IDENTITY,
    maximumEvents: 1,
    generator: async request => {
      schemas1.push(request.schemaName);
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        throw Object.assign(new Error('Single message output truncated'), {
          code: 'MAX_TOKENS',
          model: 'extract-model',
          requestId: 'trunc-single-1',
          usage: { inputTokens: 300, outputTokens: 800, totalTokens: 1100 },
          durationMs: 90,
          partialOutput: {
            memories: [
              wireEvent('M0001', 'Museum visit', 'Lin visited the museum.'),
              wireEvent('M0001', 'Bicycle repair', 'Lin repaired the bicycle.'),
            ],
          },
        });
      }
      assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
      const repairInput = JSON.parse(request.input);
      assert.equal(repairInput.candidates.length, 1);
      assert.equal(repairInput.candidates[0].draft.rebuildFromEvidence, true);
      assert.equal(repairInput.candidates[0].acceptedMemories.length, 2);
      return {
        model: 'repair-model',
        requestId: 'rep-single-1',
        output: { results: [{ candidateIndex: repairInput.candidates[0].candidateIndex, status: 'pending', reason: 'Tail needs manual check.' }] },
      };
    },
    now: new Date('2026-08-12T07:00:00.000Z'),
  });

  assert.equal(res1.status, 'processed');
  assert.equal(schemas1[0], 'long-term-memory-extraction-v4');
  assert.equal(schemas1.filter(s => s === 'long-term-memory-extraction-v4').length, 1);
  assert.ok(schemas1.includes('long-term-memory-extraction-repair-v5'));
  assert.equal(res1.generationDiagnostics.salvaged, true);
  assert.equal(res1.generationDiagnostics.initialValidCandidateCount, 2);
  assert.equal(res1.generationDiagnostics.candidateValidationIncomplete, true);
  assert.ok(res1.generationDiagnostics.failureReviewTaskId);
  assert.equal(res1.memoriesStored, 2);
  const stored1 = repo1.listMemories(AGENT_ID, { kinds: ['event'], limit: 10 }).items.map(m => m.content).sort();
  assert.deepEqual(stored1, ['Lin repaired the bicycle.', 'Lin visited the museum.']);
  assert.equal(repo1.listMaintenanceTasks(AGENT_ID, { taskTypes: ['long-term-extraction'] }).length, 1);

  // Part 2: truncated rawOutput string with 2 complete memories + cut 3rd object -> repair completes tail -> all 3 archive!
  const db2 = openMemoryDatabase(':memory:');
  t.after(() => db2.close());
  const repo2 = new MemoryRepository(db2);
  appendCompanionEvents({
    repository: repo2,
    agentId: AGENT_ID,
    identity: IDENTITY,
    events: [makeTurn(2, 'Second long message covering library visit, sourdough bread, and rain jacket.')],
  });

  const res2 = await processPendingCompanionEvents({
    repository: repo2,
    agentId: AGENT_ID,
    identity: IDENTITY,
    maximumEvents: 1,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        const rawOutput = '{"memories":['
          + JSON.stringify(wireEvent('M0001', 'Library visit', 'Lin visited the library.')) + ','
          + JSON.stringify(wireEvent('M0001', 'Sourdough bread', 'Lin baked sourdough bread.'))
          + ',{"category":"event","title":"Cut tail","content":"Lin packed';
        throw Object.assign(new Error('Output truncated mid-JSON'), {
          code: 'MAX_TOKENS',
          model: 'extract-model',
          requestId: 'trunc-single-2',
          rawOutput,
        });
      }
      assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
      const repairInput = JSON.parse(request.input);
      return {
        model: 'repair-model',
        requestId: 'rep-single-2',
        output: {
          results: [{
            candidateIndex: repairInput.candidates[0].candidateIndex,
            status: 'repaired',
            memories: [{
              category: 'event',
              title: 'Rain jacket',
              content: 'Lin packed the rain jacket.',
              subject: { ref: 'P2' },
              actors: [],
              evidenceMode: 'explicit',
              temporalState: 'completed',
              confidence: 0.9,
              importance: 0.6,
              sourceRefs: ['M0001'],
            }],
          }],
        },
      };
    },
    now: new Date('2026-08-12T07:05:00.000Z'),
  });

  assert.equal(res2.status, 'processed');
  assert.equal(res2.generationDiagnostics.salvaged, true);
  assert.equal(res2.generationDiagnostics.initialValidCandidateCount, 2);
  assert.equal(res2.generationDiagnostics.repaired, true);
  assert.equal(res2.generationDiagnostics.candidateValidationIncomplete, false);
  assert.equal(res2.memoriesStored, 3);
  const stored2 = repo2.listMemories(AGENT_ID, { kinds: ['event'], limit: 10 }).items.map(m => m.content).sort();
  assert.deepEqual(stored2, [
    'Lin baked sourdough bread.',
    'Lin packed the rain jacket.',
    'Lin visited the library.',
  ]);
  assert.equal(repo2.listMaintenanceTasks(AGENT_ID, { taskTypes: ['long-term-extraction'] }).length, 0);
});

test('missing state title/label routes colliding-prefix stateful candidates to repair and archives distinct state requests', async t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const identity = {
    spaceId: 'agent-state-label-repair',
    companionId: 'agent-state-label-repair',
    companionName: '铃音',
    primaryUserId: 'chengyan',
    primaryUserName: '程砚',
  };
  const sharedPrefix = '程砚在青港的周末书房时间里，总会先整理完北极星项目的待办清单，再按照自己多年不变的习惯安排安静的放松活动，具体偏好是：';
  const fullPrefix = `${sharedPrefix}${'细水长流的静谧时光安排——'.repeat(2)}`;
  assert.ok(Array.from(fullPrefix).length > 80);

  appendCompanionEvents({
    repository,
    agentId: identity.companionId,
    identity,
    events: [{
      eventId: 'state-prefix-1',
      eventType: 'conversation.turn',
      occurredAt: '2026-09-12T08:00:00.000Z',
      actor: { role: 'user', id: identity.primaryUserId, name: identity.primaryUserName },
      content: { text: '我在青港的周末整理完北极星清单后，喜欢先泡热乌龙茶看书，也喜欢听黑胶唱片陪核桃打盹。' },
    }],
  });

  let repairInput = null;
  const result = await processPendingCompanionEvents({
    repository,
    agentId: identity.companionId,
    identity,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          requestId: 'ext-missing-label',
          output: {
            memories: [
              {
                category: 'preference',
                title: '',
                content: `${fullPrefix}⟦P2⟧喜欢泡热乌龙茶看书。`,
                subject: { ref: 'P2' },
                temporalState: 'current',
                confidence: 0.9,
                importance: 0.6,
                evidence: ['M0001'],
              },
              {
                category: 'preference',
                title: '',
                content: `${fullPrefix}⟦P2⟧喜欢听黑胶唱片陪核桃打盹。`,
                subject: { ref: 'P2' },
                temporalState: 'current',
                confidence: 0.9,
                importance: 0.6,
                evidence: ['M0001'],
              },
            ],
          },
        };
      }
      assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
      repairInput = JSON.parse(request.input);
      return {
        model: 'repair-model',
        requestId: 'rep-missing-label',
        output: {
          results: [
            {
              candidateIndex: 0,
              status: 'repaired',
              memories: [{
                category: 'preference',
                title: '周末偏好泡热乌龙茶看书',
                content: `${fullPrefix}⟦P2⟧喜欢泡热乌龙茶看书。`,
                subject: { ref: 'P2' },
                temporalState: 'current',
                confidence: 0.9,
                importance: 0.6,
                sourceRefs: ['M0001'],
              }],
            },
            {
              candidateIndex: 1,
              status: 'repaired',
              memories: [{
                category: 'preference',
                title: '周末偏好听黑胶唱片陪核桃打盹',
                content: `${fullPrefix}⟦P2⟧喜欢听黑胶唱片陪核桃打盹。`,
                subject: { ref: 'P2' },
                temporalState: 'current',
                confidence: 0.9,
                importance: 0.6,
                sourceRefs: ['M0001'],
              }],
            },
          ],
        },
      };
    },
  });

  assert.equal(result.status, 'processed');
  assert.ok(repairInput);
  assert.equal(repairInput.candidates.length, 2);
  assert.notEqual(repairInput.candidates[0].draft.memories[0].key, repairInput.candidates[1].draft.memories[0].key);
  assert.equal(repairInput.candidates[0].draft.memories[0].label, '');
  assert.equal(repairInput.candidates[1].draft.memories[0].label, '');
  assert.match(repairInput.candidates[0].validationError, /label.*title|title.*label/u);
  const queued = repository.listStateAnalysisRequests(identity.companionId, { statuses: ['pending'] });
  assert.equal(queued.length, 2);
  assert.deepEqual(
    queued.map(item => item.target_label).sort(),
    ['周末偏好听黑胶唱片陪核桃打盹', '周末偏好泡热乌龙茶看书'],
  );
  assert.notEqual(queued[0].canonical_key, queued[1].canonical_key);
});

test('extraction validation errors >500 chars pass through verbatim to repair LLM, rejectedCandidates, and initialFailureReasons, while >4000-char errors preserve tail root cause with explicit truncation annotation', async () => {
  const identity = {
    spaceId: 'agent-long-error-passthrough',
    companionId: 'agent-long-error-passthrough',
    companionName: '铃音',
    primaryUserId: 'chengyan',
    primaryUserName: '程砚',
  };
  const turnEvent = {
    id: 'ev-err-1',
    eventId: 'ev-err-1',
    eventType: 'conversation.turn',
    occurredAt: '2026-09-12T08:10:00.000Z',
    knownAt: '2026-09-12T08:10:00.000Z',
    actor: { role: 'user', id: identity.primaryUserId, name: identity.primaryUserName },
    content: { text: '顾言和沈柚今天在青港核对了北极星上线清单。' },
    source: { kind: 'chat', locator: 'chat://ev-err-1' },
  };

  // Part 1: Two ~800-char validation errors sharing the first 300 chars and differing in trailing root cause
  const sharedMissingRefs = Array.from({ length: 65 }, (_, i) => `M${String(2000 + i).padStart(4, '0')}`);
  const tailRefsA = Array.from({ length: 45 }, (_, i) => `M${String(3100 + i).padStart(4, '0')}`);
  const tailRefsB = Array.from({ length: 45 }, (_, i) => `M${String(4100 + i).padStart(4, '0')}`);
  const baseEvent = (title, content, sourceRefs) => ({
    category: 'event',
    title,
    content,
    subject: { name: '程砚' },
    actors: [],
    evidenceMode: 'explicit',
    temporalState: 'completed',
    confidence: 0.9,
    importance: 0.6,
    sourceRefs,
  });

  let repairInputLong = null;
  const generatedLong = await generateCompanionEventBatch({
    events: [turnEvent],
    identity,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          requestId: 'ext-long-err',
          output: {
            memories: [
              baseEvent('清单核对A', '顾言今天在青港核对了北极星接口清单。', [...sharedMissingRefs, ...tailRefsA]),
              baseEvent('清单核对B', '沈柚今天在青港核对了北极星部署清单。', [...sharedMissingRefs, ...tailRefsB]),
            ],
          },
        };
      }
      assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
      repairInputLong = JSON.parse(request.input);
      return {
        model: 'repair-model',
        requestId: 'rep-long-err',
        output: {
          results: [
            { candidateIndex: 0, status: 'repaired', sourceRefs: ['M0001'] },
            { candidateIndex: 1, status: 'repaired', sourceRefs: ['M0001'] },
          ],
        },
      };
    },
  });

  assert.ok(repairInputLong);
  assert.equal(repairInputLong.candidates.length, 2);
  const errA = repairInputLong.candidates[0].validationError;
  const errB = repairInputLong.candidates[1].validationError;
  assert.ok(errA.length > 600, `Expected full validation error >600 chars, got ${errA.length}: ${errA}`);
  assert.ok(errB.length > 600, `Expected full validation error >600 chars, got ${errB.length}: ${errB}`);
  assert.ok(errA.includes('M3144'), 'Must preserve full tail of >500-char validation error for repair LLM');
  assert.ok(errB.includes('M4144'), 'Must preserve full tail of >500-char validation error for repair LLM');
  assert.equal(generatedLong.generation.metadata.rejectedCandidates[0].reason, errA);
  assert.equal(generatedLong.generation.metadata.rejectedCandidates[1].reason, errB);
  assert.equal(
    generatedLong.generation.metadata.initialFailureReasons.length,
    2,
    'initialFailureReasons must not collapse distinct >240-char errors by bare slicing',
  );
  assert.ok(generatedLong.generation.metadata.initialFailureReasons.some(item => item.reason.includes('M3144') && item.count === 1));
  assert.ok(generatedLong.generation.metadata.initialFailureReasons.some(item => item.reason.includes('M4144') && item.count === 1));

  // Part 2: Huge >4000-char error gets bounded with explicit original length + truncation notice while preserving trailing root cause and grouping identical memories[i] errors
  const hugeMissingRefs = Array.from({ length: 720 }, (_, i) => `M${String(5000 + i).padStart(4, '0')}`);
  let repairInputHuge = null;
  const generatedHuge = await generateCompanionEventBatch({
    events: [turnEvent],
    identity,
    generator: async request => {
      if (request.schemaName === 'long-term-memory-extraction-v4') {
        return {
          model: 'extract-model',
          requestId: 'ext-huge-err',
          output: {
            memories: [
              baseEvent('超长错误A', '顾言在青港完成了北极星压测复核。', hugeMissingRefs),
              baseEvent('超长错误B', '沈柚在青港完成了北极星回滚演练。', hugeMissingRefs),
            ],
          },
        };
      }
      assert.equal(request.schemaName, 'long-term-memory-extraction-repair-v5');
      repairInputHuge = JSON.parse(request.input);
      return {
        model: 'repair-model',
        requestId: 'rep-huge-err',
        output: {
          results: [
            { candidateIndex: 0, status: 'repaired', sourceRefs: ['M0001'] },
            { candidateIndex: 1, status: 'repaired', sourceRefs: ['M0001'] },
          ],
        },
      };
    },
  });

  assert.ok(repairInputHuge);
  const hugeReason = repairInputHuge.candidates[0].validationError;
  assert.ok(Array.from(hugeReason).length <= 4000);
  assert.ok(hugeReason.includes('M5000'), 'Must keep head of truncated error');
  assert.ok(hugeReason.includes('M5719'), 'Must keep trailing root cause of truncated error');
  assert.match(hugeReason, /原长 \d+ 字，已截断/u);
  assert.equal(generatedHuge.generation.metadata.rejectedCandidates[0].reason, hugeReason);
  assert.equal(generatedHuge.generation.metadata.initialFailureReasons.length, 1);
  assert.equal(generatedHuge.generation.metadata.initialFailureReasons[0].count, 2);
  assert.match(generatedHuge.generation.metadata.initialFailureReasons[0].reason, /原长 \d+ 字，已截断/u);
  assert.ok(generatedHuge.generation.metadata.initialFailureReasons[0].reason.includes('M5719'));
});
