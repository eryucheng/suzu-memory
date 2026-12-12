import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createMemorySearchSession } from '@suzu-memory/service';
import { collectConversationEvidence } from '../src/memory-evidence.mjs';

test('passes the visible context to the tool planner and returns only delivered evidence', async () => {
  const messages = [{ role: 'user', content: '前文提到程砚。那个约定是什么？' }];
  const definition = { name: 'suzu_memory_search', parameters: { type: 'object' } };
  const args = { query: '程砚的约定' };
  const searchSession = {
    tool: definition, limits: { maximumSearches: 6 }, remaining: () => ({ searches: 6 }),
    formatToolError: message => message,
    async execute(input) {
      assert.deepEqual(input, args);
      return { text: 'R1：记得带书。', records: [{ memoryId: 'm1', text: '记得带书。' }] };
    },
  };
  const requests = [];
  const evidence = await collectConversationEvidence({ messages, searchSession, complete: async (history, options) => {
    requests.push(structuredClone(history));
    assert.equal(options.toolChoice, undefined);
    if (history.at(-1).role === 'user') {
      return { message: { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function',
        function: { name: definition.name, arguments: JSON.stringify(args) } }] } };
    }
    assert.deepEqual(history.at(-1), { role: 'tool', tool_call_id: 'c1', content: 'R1：记得带书。' });
    return { message: { role: 'assistant', content: '完成' } };
  } });
  assert.deepEqual(requests[0].slice(1), messages);
  assert.equal(evidence.context, '记得带书。');
  assert.deepEqual(evidence.memoryIds, ['m1']);
  assert.equal(evidence.status, 'ready');
  assert.equal(evidence.searches[0].delivered, 1);
});

test('allows a turn to finish without a search when the visible context is enough', async () => {
  const evidence = await collectConversationEvidence({
    messages: [{ role: 'user', content: '晚上好' }],
    searchSession: { tool: {}, limits: { maximumSearches: 6 }, remaining: () => ({ searches: 6 }),
      execute() { throw new Error('No tool call expected'); } },
    complete: async () => ({ message: { role: 'assistant', content: '完成' } }),
  });
  assert.equal(evidence.status, 'not-queried');
  assert.equal(evidence.context, '');
  assert.deepEqual(evidence.searches, []);
});

async function collect(t, memory, options = {}, args = { query: '北极星' }) {
  const searchSession = createMemorySearchSession({ memory, ...options });
  t.after(() => searchSession.close());
  return collectConversationEvidence({ messages: [{ role: 'user', content: args.query }], searchSession,
    complete: async history => ({ message: history.at(-1).role === 'tool'
      ? { role: 'assistant', content: '完成' }
      : { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function',
        function: { name: searchSession.tool.name, arguments: JSON.stringify(args) } }] } }) });
}

test('hands off only fitted evidence including independent people and relationships', async t => {
  const db = openMemoryDatabase();
  t.after(() => db.close());
  const repository = new MemoryRepository(db), agentId = 'test';
  const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'reader', displayName: '程砚' }).entity;
  const sister = repository.upsertEntity({ id: 'sister', agentId, kind: 'person', canonicalName: '程岚' });
  repository.bindActorEntity({ agentId, role: 'other', actorRole: 'other', actorKey: 'sister',
    entityId: sister.id, displayName: '程岚' });
  const at = '2026-03-05T08:00:00.000Z';
  const source = repository.upsertSource({ agentId, externalId: 'role', sourceKind: 'conversation_turn',
    content: '程岚是我的姐姐。', occurredAt: at, knownAt: at });
  repository.upsertMemory({ id: 'role', agentId, kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
    representationLayer: 'reported', temporalState: 'current', subjectRole: 'user', subjectKey: 'reader',
    content: '程岚是我的姐姐。', knownAt: at, recordedAt: at, validFrom: at, metadata: { reportedStateDraft: {
      holderEntityId: user.id, counterpart: { role: 'other', key: 'sister', entityId: sister.id, label: '程岚' },
      relationshipView: { relationType: 'role', roleCode: 'older_sister', label: '姐姐',
        expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' } } } });
  repository.linkSource('role', source.id, 'reported_state_create', { authority: 'subject_firsthand' });
  const document = { text: '程砚请程岚带书。', personSpans: [
    { start_utf16: 0, end_utf16: 2, entity_id: user.id }, { start_utf16: 3, end_utf16: 5, entity_id: sister.id }] };
  const memory = { agentId, withRepository: read => read(repository), search: () => ({
    status: 'ready', searchedMemories: 7, guidance: '工具说明', personAt: at, speakerEntityId: user.id,
    records: [{ memoryId: 'a', document, sourceTextLength: document.text.length, contextNeighborMemoryIds: ['b'], laterReportMemoryId: 'c' }],
  }) };
  const evidence = await collect(t, memory);
  assert.match(evidence.context, /⟦P1⟧请⟦P2⟧带书。/u);
  const table = JSON.parse(evidence.context.split('\n\n').at(-1));
  assert.ok(table.people.P1 && table.people.P2);
  assert.deepEqual(table.relationships, [['P1', 'older_sister', 'P2']]);
  assert.doesNotMatch(evidence.context, /工具说明|剩余检索次数/u);
  assert.deepEqual(new Set(evidence.memoryIds), new Set(['a', 'b', 'c', 'role']));
  assert.equal(evidence.searchedMemories, 7);
  assert.equal(evidence.retrievalMode, 'on-demand');
});

test('plain and structured records respect the same page budget', async t => {
  const text = '书'.repeat(299) + '尾';
  for (const document of [undefined, { text, personSpans: [] }]) {
    const evidence = await collect(t, { search: () => ({ status: 'ready', records: [{ memoryId: 'a', text, document }] }) },
      { maximumContextChars: 80 });
    assert.ok(evidence.context.length <= 80);
    assert.match(evidence.context, /书+…$/u);
    assert.doesNotMatch(evidence.context, /尾/u);
  }
});

test('distinguishes empty, invalid and transport failures', async t => {
  const empty = { search: () => ({ status: 'no-match', records: [], searchedMemories: 9 }) };
  assert.equal((await collect(t, empty)).status, 'no-match');
  const invalid = await collect(t, empty, {}, { query: '北极星', personRefs: ['P99'] });
  assert.equal(invalid.status, 'failed');
  assert.equal(invalid.searches[0].code, 'INVALID_MEMORY_QUERY');
  await assert.rejects(collect(t, { search() { throw new Error('search unavailable'); } }), /search unavailable/u);
});
