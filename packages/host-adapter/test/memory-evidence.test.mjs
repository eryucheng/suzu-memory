import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { createMemorySearchSession } from '@suzu-memory/service';
import { collectConversationEvidence } from '../src/memory-evidence.mjs';
import { answerWithMemoryTools } from '../src/memory-tool-dialogue.mjs';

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

test('hands off readable evidence while keeping person references and relationships in the tool dialogue', async t => {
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
  assert.equal(evidence.context, '记忆编号：m1\n程砚请姐姐带书。');
  assert.deepEqual(new Set(evidence.memoryIds), new Set(['a', 'b', 'c', 'role']));
  assert.equal(evidence.searchedMemories, 7);
  assert.equal(evidence.retrievalMode, 'on-demand');

  const assistant = repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: 'assistant', displayName: '铃音' }).entity;
  const calls = [];
  const session = createMemorySearchSession({ memory: { ...memory, search(query, options) {
    calls.push(options.personEntityIds);
    const result = memory.search();
    result.records[0].memoryId = query;
    if (calls.length === 2) {
      result.records[0].document = { ...document, text: '程砚向程岚还书。' };
      result.records.push({ memoryId: 'reminder', sourceTextLength: 7,
        document: { text: '助手提醒带书。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: assistant.id }] } });
    }
    return result;
  } } });
  t.after(() => session.close());
  const merged = await collectConversationEvidence({ messages: [{ role: 'user', content: '带书的约定' }],
    searchSession: session, complete: async history => {
      const tools = history.filter(message => message.role === 'tool');
      if (tools.length) {
        const reply = tools.at(-1).content;
        assert.ok(reply.includes(tools.length === 1 ? '⟦P1⟧请⟦P2⟧带书。' : '⟦P1⟧向⟦P2⟧还书。'));
        const table = JSON.parse(reply.split('\n\n').at(-1).split('\n')[0]);
        assert.deepEqual(Object.keys(table.people), tools.length === 1 ? ['P1', 'P2'] : ['P1', 'P2', 'P3']);
        assert.deepEqual(table.relationships, [['P1', 'older_sister', 'P2']]);
      }
      if (tools.length === 2) return { message: { role: 'assistant', content: '完成' } };
      const args = { query: tools.length ? '程岚带书' : '带书', personRefs: ['P2'] };
      return { message: { role: 'assistant', tool_calls: [{ id: String(tools.length), type: 'function',
        function: { name: session.tool.name, arguments: JSON.stringify(args) } }] } };
    } });
  assert.deepEqual(calls, [[], [sister.id]]);
  assert.equal(merged.context, '记忆编号：m1\n程砚请姐姐带书。\n\n记忆编号：m2\n程砚向姐姐还书。\n\n记忆编号：m3\n铃音提醒带书。');
  await assert.rejects(session.execute({ query: '带书', personRefs: ['P99'] }), { code: 'INVALID_MEMORY_QUERY' });

  const changed = createMemorySearchSession({ memory });
  t.after(() => changed.close());
  await assert.rejects(collectConversationEvidence({ messages: [{ role: 'user', content: '带书' }],
    searchSession: changed, complete: async history => {
      if (history.at(-1).role === 'user') return { message: { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function',
        function: { name: changed.tool.name, arguments: '{"query":"带书"}' } }] } };
      repository.setMemoryDeleted({ agentId, memoryId: 'role' });
      return { message: { role: 'assistant', content: '完成' } };
    } }), { code: 'MEMORY_PERSON_VIEW_CHANGED' });
});

test('handing off evidence adds no SQL beyond the validated tool dialogue as people increase', async t => {
  const db = openMemoryDatabase();
  t.after(() => db.close());
  let executions = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    const statement = prepare(sql);
    for (const method of ['get', 'all', 'iterate', 'run']) {
      const execute = statement[method].bind(statement);
      statement[method] = (...args) => { executions++; return execute(...args); };
    }
    return statement;
  };
  const repository = new MemoryRepository(db), agentId = 'test';
  const names = ['程砚', '铃音', '顾言', '沈柚', '顾清', '许昭', '秦川', '程岚'];
  const people = names.map((displayName, index) => repository.ensureActorEntity({
    agentId, actorRole: index ? 'agent' : 'user', actorKey: 'actor-' + index, displayName,
  }).entity);
  for (const count of [2, 8]) {
    const text = names.slice(0, count).join('、');
    const document = { text, personSpans: people.slice(0, count).map(({ id }, index) => ({
      start_utf16: index * 3, end_utf16: index * 3 + 2, entity_id: id,
    })) };
    const memory = { agentId, withRepository: read => read(repository), search: () => ({
      status: 'ready', records: [{ memoryId: 'participants', document, sourceTextLength: text.length }],
    }) };
    async function run(dialogue) {
      const searchSession = createMemorySearchSession({ memory });
      t.after(() => searchSession.close());
      executions = 0;
      const result = await dialogue({ searchSession, language: 'zh', messages: [{ role: 'user', content: '谁参加？' }],
        complete: async history => ({ message: history.at(-1).role === 'tool'
          ? { role: 'assistant', content: '完成' }
          : { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function',
            function: { name: searchSession.tool.name, arguments: '{"query":"参加"}' } }] } }) });
      return { executions, result };
    }
    const baseline = await run(answerWithMemoryTools);
    const handoff = await run(collectConversationEvidence);
    assert.equal(handoff.result.context, '记忆编号：m1\n' + text);
    assert.ok(baseline.executions > 0);
    assert.equal(handoff.executions, baseline.executions);
  }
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
  assert.equal((await collect(t, empty, {}, { query: '北极星', personRefs: ['P99'] })).status, 'no-match');
  const invalid = await collect(t, empty, {}, { query: '北极星', personRefs: ['m1'] });
  assert.equal(invalid.status, 'failed');
  assert.equal(invalid.searches[0].code, 'INVALID_MEMORY_QUERY');
  await assert.rejects(collect(t, { search() { throw new Error('search unavailable'); } }), /search unavailable/u);
});
