import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRepository, openMemoryDatabase, createPersonTextAccessor } from '@suzu-memory/core';
import { fitRecallRecords } from '@suzu-memory/retriever';
import { createMemorySearchSession } from '@suzu-memory/service';
import { answerWithMemoryTools } from '../src/memory-tool-answer.mjs';
import { createBenchmarkCompletion } from '../src/benchmark-completion.mjs';

const toolCall = (id, query, anchors) => ({ id, type: 'function',
  function: { name: 'suzu_memory_search', arguments: JSON.stringify({ query, ...(anchors ? { anchors } : {}) }) } });

for (const queries of [['Avery hobbies', 'Avery outdoor activities'], ['小明的爱好', '小明的户外活动']]) {
  test(`the reader can follow a full Top10 with another full search: ${queries[0]}`, async () => {
    const searches = [], prefixes = [];
    const session = createMemorySearchSession({ maximumContextChars: 1000,
      memory: { defaults: { retrieval: { maximumContextMemories: 10 } },
        async search(query, options) {
          searches.push(query);
          assert.equal(options.options.maximumContextMemories, 10);
          assert.equal(options.options.maximumContextChars, 1000);
          assert.deepEqual(options.anchors, query === queries[1] ? ['0-1'] : []);
          return { status: 'ready', records: Array.from({ length: 10 }, (_, index) => ({
            memoryId: `${queries.indexOf(query)}-${index}`, text: `${query}: fact ${index}.`,
          })) };
        } } });
    let step = 0;
    const result = await answerWithMemoryTools({ messages: [{ role: 'user', content: queries[0] }],
      searchSession: session, complete: async (messages, options) => {
        assert.equal(options.tools[0].function.name, 'suzu_memory_search');
        prefixes.push(structuredClone(messages));
        const query = queries[step++];
        return { message: query ? { role: 'assistant', content: null,
          tool_calls: [toolCall(`call-${step}`, query, step === 2 ? ['m2'] : undefined)] }
          : { role: 'assistant', content: 'The answer combines both searches.' } };
      } });
    assert.deepEqual(searches, queries);
    assert.equal(result.answer, 'The answer combines both searches.');
    assert.equal(result.search.emittedRecords, 20);
    const toolMessages = result.messages.filter(message => message.role === 'tool');
    assert.equal(toolMessages.length, 2);
    assert.match(toolMessages[0].content, /记忆编号：m2\n/u);
    assert.match(toolMessages[1].content, /记忆编号：m11\n/u);
    assert.deepEqual(prefixes[2].slice(0, prefixes[1].length), prefixes[1]);
  });
}

test('only the tool-call limit disables follow-up tools before the final reader call', async () => {
  const session = createMemorySearchSession({ maximumSearches: 2, maximumContextMemories: 1, maximumContextChars: 180,
    memory: { async search(query) {
      return { status: 'ready', records: [{ memoryId: query, text: 'Evidence. '.repeat(10) }] };
    } } });
  let calls = 0;
  const result = await answerWithMemoryTools({ messages: [], searchSession: session,
    complete: async (_messages, options) => {
      if (++calls <= 2) {
        assert.ok(options.tools);
        return { message: { role: 'assistant', tool_calls: [toolCall(`call-${calls}`, `query-${calls}`)] } };
      }
      assert.equal(options.tools, undefined);
      return { message: { role: 'assistant', content: 'The fact.' } };
    } });
  assert.equal(calls, 3);
  assert.equal(result.search.searches, 2);
  assert.equal(result.search.emittedRecords, 2);
  assert.ok(result.search.emittedChars > 180);
});

test('a batch of tool calls cannot exceed the search-call limit', async () => {
  let reads = 0, calls = 0;
  const session = createMemorySearchSession({ maximumSearches: 2,
    memory: { async search() { reads++; return { status: 'no-match', records: [] }; } } });
  const result = await answerWithMemoryTools({ messages: [], searchSession: session,
    complete: async (_messages, options) => ++calls === 1
      ? { message: { role: 'assistant', tool_calls: ['first', 'second', 'third'].map(id => toolCall(id, id)) } }
      : (assert.equal(options.tools, undefined), { message: { role: 'assistant', content: 'No evidence found.' } }) });
  assert.equal(reads, 2);
  assert.equal(result.search.calls, 2);
  assert.equal(result.messages.filter(message => message.role === 'tool').length, 3);
});

test('textual tool calls do not become answers when the reader has used its search budget', async t => {
  const session = createMemorySearchSession({ maximumSearches: 1, language: 'en',
    memory: { async search() {
      return { status: 'ready', records: [{ memoryId: 'picnic', text: 'The picnic is on June 12.' }] };
    } } });
  t.after(() => session.close());
  const toolText = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="suzu_memory_search">\n'
    + '<｜｜DSML｜｜ parameter name="query" string="true">picnic date</｜｜DSML｜｜ parameter>\n'
    + '</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
  const responses = [{ role: 'assistant', tool_calls: [toolCall('picnic-date', 'picnic')] },
    { role: 'assistant', content: toolText }, { role: 'assistant', content: 'June 12.' }];
  const requests = [];
  const complete = createBenchmarkCompletion({ providers: { generation: {
    model: 'fixture', apiKey: 'fixture', baseUrl: 'https://provider.test/v1', maxOutputTokens: 100, timeoutMs: 5000, extraBody: {},
  } } }, { fetchImpl: async (_url, request) => {
    requests.push(JSON.parse(request.body));
    return new Response(JSON.stringify({ choices: [{ message: responses.shift() }] }));
  } });
  const answerSystemPrompt = 'Give the date in one sentence.';
  const result = await answerWithMemoryTools({ messages: [{ role: 'system', content: `Search for evidence.\n\n${answerSystemPrompt}` },
    { role: 'user', content: 'When is the picnic?' }], searchSession: session, requireSearch: true, answerSystemPrompt, complete });
  assert.equal(result.answer, 'June 12.');
  assert.equal(result.search.searches, 1);
  assert.equal(requests.length, 3);
  assert.match(requests[1].messages[0].content, /Answer the question using the evidence available so far/u);
  assert.match(requests[2].messages[0].content, /Give the final answer directly in plain language/u);
  for (const request of requests.slice(1)) {
    assert.equal(request.tools, undefined);
    assert.ok(request.messages[0].content.startsWith(answerSystemPrompt));
    assert.doesNotMatch(request.messages[0].content, /Search for evidence/u);
    assert.ok(request.messages.some(message => message.role === 'tool' && message.content.includes('June 12')));
    assert.ok(request.messages.every(message => message.content !== toolText));
  }
});

function pagingFixture(t) {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database), agentId = 'page-test';
  const user = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'reader', displayName: '读者甲' }).entity;
  const companion = repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: 'agent', displayName: '助手乙' }).entity;
  return { repository, agentId, user, companion };
}

test('tool paging keeps a stable number domain, and each page only includes visible people', async t => {
  const { repository, agentId, user, companion } = pagingFixture(t);
  const prefix = '人物甲订了票。' + '甲'.repeat(46);
  const text = prefix + '人物乙办理了退款。';
  const document = { text, personSpans: [{ start_utf16: 0, end_utf16: 3, entity_id: user.id },
    { start_utf16: prefix.length, end_utf16: prefix.length + 3, entity_id: companion.id }] };
  const offsets = [];
  const memory = { agentId, withRepository: read => read(repository), async search(_, options) {
    offsets.push(options.options.recordOffsets.ticket?.offset || 0);
    return { status: 'ready', records: [{ memoryId: 'ticket', textVersion: '1', sourceTextLength: text.length,
      textOffset: offsets.at(-1), document }] };
  } };
  const session = createMemorySearchSession({ maximumContextChars: 112, maximumSearches: 6, memory });
  t.after(() => session.close());
  const first = await session.execute({ query: '门票' });
  assert.match(first.text, /⟦P1⟧订了票/u);
  assert.match(first.text, /"P1":\["用户","读者甲"\]/u);
  assert.doesNotMatch(first.text, /助手乙/u);
  const pages = [];
  for (let index = 0; index < 5; index++) {
    const page = await session.execute({ query: '门票', anchors: ['m1'] });
    assert.ok(page.text.length <= 112);
    pages.push(page);
    if (page.records[0]?.nextOffset === null) break;
  }
  const last = pages.at(-1);
  assert.match(last.text, /⟦P2⟧办理了退款/u);
  assert.match(last.text, /"P2":\["助手","助手乙"\]/u);
  assert.doesNotMatch(last.text, /读者甲/u);
  assert.equal(session.decodeReply('⟦P2⟧帮⟦P1⟧退款。P20、P2-Max、\\⟦P1\\⟧'), '助手乙帮读者甲退款。P20、P2-Max、⟦P1⟧');
  assert.ok(offsets[1] > 0 && first.text.length <= 112);
  const fresh = createMemorySearchSession({ maximumContextChars: 112, memory });
  assert.match((await fresh.execute({ query: '门票' })).text, /⟦P1⟧/u);
  fresh.close();
});

test('record paging splits ordinary graphemes and treats a declared person range as one atom', () => {
  const prefix = 'P2-Max、P20、⟦、👩🏽‍🔧、';
  const text = prefix + '未命名人物办理退款。';
  const end = prefix.length + '未命名人物'.length;
  const document = { text, personSpans: [{ start_utf16: prefix.length, end_utf16: end, entity_id: 'target' }] };
  const label = '记忆编号：ticket\n';
  const accessor = createPersonTextAccessor(document);
  for (let budget = 0; budget <= text.length + 2; budget++) {
    const fitted = fitRecallRecords([{ memoryId: 'ticket', document }], label.length + budget);
    assert.ok(fitted.text.length <= label.length + budget);
    if (!fitted.records.length) continue;
    const offset = fitted.records[0].nextOffset ?? text.length;
    assert.ok(accessor.boundaries.includes(offset));
    assert.equal(fitted.text.slice(label.length).replace(/…$/u, ''), text.slice(0, offset));
  }
  const cut = fitRecallRecords([{ memoryId: 'ticket', document }], label.length + prefix.length + 3);
  assert.equal(cut.records[0].nextOffset, prefix.length);
  assert.equal(cut.text, label + prefix + '…');
});
