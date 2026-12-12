import { extractionModelFixture } from '../../../test/support/extraction-fixtures.mjs';
import { modelOutputContract, modelOutputFields } from '../../../test/support/model-output-fields.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createMemoryServiceFromConfig } from '@suzu-memory/config';
import { runMemoryBenchmark as runNativeMemoryBenchmark, normalizeMemoryBenchmarkDataset, createBenchmarkCompletion,
  buildMemoryBenchmarkMessages } from '../src/benchmark.mjs';
import { createMemoryBenchmarkProgress } from '../src/benchmark-progress.mjs';
import { runMemoryBenchmarkCli } from '../src/benchmark-cli.mjs';
import { benchmarkRedactor, createBenchmarkLimiter } from '../src/benchmark-support.mjs';

test('benchmark redaction keeps report types and JSON syntax intact for short or escaped header values', () => {
  const redact = benchmarkRedactor({ providers: { generation: { apiKey: 'secret"\\key',
    extraHeaders: { 'X-Route': '1' } } } }, {});
  const result = redact({ usage: { prompt_tokens: 11 }, success: true, note: 'Credential secret"\\key; route 1', nested: [null, 1] });
  assert.deepEqual(result, { usage: { prompt_tokens: 11 }, success: true,
    note: 'Credential [REDACTED]; route [REDACTED]', nested: [null, 1] });
});

const sha = value => createHash('sha256').update(value).digest('hex');
const now = '2026-10-01T12:00:00.000Z';
const fixture = () => ({ version: 1, name: 'Fixture', answerInstruction: 'Answer A or B.', samples: [{ id: 'first',
  identity: { primaryUserId: 'avery', primaryUserName: 'Avery', companionId: 'robin', companionName: 'Robin' },
  turns: [1, 2, 3].map(n => ({ recordedAt: `2026-10-01T0${n}:00:00.000Z`,
    userMessage: { text: `Cedar picnic ${n}.` }, assistantMessage: { text: `Recorded picnic ${n}.` } })),
  questions: [
    { id: 'q1', question: 'Cedar picnic?', cutoff: 1, now, reference: 'A' },
    { id: 'q2', question: 'Cedar picnic where?', cutoff: 1, now, reference: 'A' },
    { id: 'q3', question: 'Cedar picnic plans?', cutoff: 3, now, reference: 'A' },
  ] }] });
const config = { agentId: 'fixture', providers: { generation: { baseUrl: 'https://generation.test/v1', model: 'fixture-extraction', apiKey: 'fixture-key' } },
  defaults: { retrieval: { maximumContextMemories: 10, maximumContextChars: 2000 } } };
const fixtureFetch = async () => new Response(JSON.stringify({ model: 'fixture-extraction', choices: [{ message: { content: '{"memories":[]}' } }] }));
const runMemoryBenchmark = options => runNativeMemoryBenchmark({ fetchImpl: fixtureFetch, ...options });
function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-benchmark-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const searchCall = () => ({ role: 'assistant', content: null, tool_calls: [{ id: 'lookup', type: 'function',
  function: { name: 'suzu_memory_search', arguments: '{"query":"Cedar picnic"}' } }] });
const answer = content => ({ message: { role: 'assistant', content }, usage: { prompt_tokens: 20, completion_tokens: 1 } });

test('the provider receives the instructions, search tool and labels in the selected benchmark language', async t => {
  const root = temporary(t), dataset = fixture(), [original] = dataset.samples;
  const inputs = [
    { id: 'en', question: 'Where was the cedar picnic?', quote: 'We had the cedar picnic at Lake Hill.', query: 'cedar picnic', expected: 'Lake Hill' },
    { id: 'zh', question: '雪松野餐在哪里？', quote: '我们在湖山举行了雪松野餐。', query: '雪松野餐', expected: '湖山' },
  ];
  dataset.samples = inputs.map(({ id, question, quote, expected }) => ({
    ...original, id, turns: [{ recordedAt: now, userMessage: { text: quote } }],
    questions: [{ id: 'q1', question, reference: expected, cutoff: 1, now }],
  }));
  const extractionCalls = new Map(), memoryCalls = new Map();
  for (const { id: language } of inputs) {
    const result = await runNativeMemoryBenchmark({ dataset: { ...dataset, answerInstruction: '',
      samples: dataset.samples.filter(sample => sample.id === language) }, language, config, maximumSearches: 1,
    outputDirectory: path.join(root, language),
    fetchImpl: async (_url, { body: raw }) => {
      const { messages, tools, tool_choice: toolChoice } = JSON.parse(raw);
      const item = inputs.find(input => messages.some(message => message.role === 'user' && message.content.includes(input.question)));
      if (!item) {
        const source = messages.find(message => message.role === 'user')?.content || '';
        const item = inputs.find(input => source.includes(input.quote));
        if (item) extractionCalls.set(item.id, messages[0].content);
        return fixtureFetch();
      }
      const previous = messages.at(-1);
      const calls = memoryCalls.get(item.id) || [];
      calls.push({ instructions: messages[0].content, question: messages[1].content,
        tool: tools?.[0].function, toolChoice, result: previous.role === 'tool' ? previous.content : '' });
      memoryCalls.set(item.id, calls);
      const args = { query: item.query, date: '2026-10', topic: item.query };
      const message = calls.length === 2 ? answer(item.expected).message : {
        ...searchCall(), tool_calls: [{ id: 'lookup', type: 'function', function: {
          name: 'suzu_memory_search', arguments: JSON.stringify(args) } }],
      };
      return Response.json({ model: 'fixture', choices: [{ finish_reason: 'stop', message }] });
    } });
    assert.equal(result.summary.correct, 1, JSON.stringify(result.rows.map(row => row.failure)));
  }
  const [enTool, enResult] = memoryCalls.get('en');
  const [zhTool, zhResult] = memoryCalls.get('zh');
  assert.match(extractionCalls.get('en'), /0day/u);
  assert.doesNotMatch(extractionCalls.get('en'), /\p{Script=Han}/u);
  assert.match(extractionCalls.get('zh'), /0day/u);
  const outputShape = language => modelOutputContract({ system: extractionCalls.get(language) })
    .replace(/\/\*[^]*?\*\//gu, '').replace(/[\s,]+/gu, '');
  assert.equal(outputShape('en'), outputShape('zh'));
  assert.match(enTool.instructions, /Answer the question/u);
  assert.match(enTool.question, /^Current time: /u);
  assert.match(zhTool.instructions, /根据已有的对话证据简洁作答/u);
  assert.match(zhTool.question, /^当前时间：/u);
  for (const [first, final, instruction] of [[enTool, enResult, /evidence available so far/u],
    [zhTool, zhResult, /根据已经获得的证据/u]]) {
    assert.match(first.instructions, /suzu_memory_search/u);
    assert.equal(first.toolChoice.function.name, 'suzu_memory_search');
    assert.equal(final.tool, undefined);
    assert.equal(final.toolChoice, undefined);
    assert.doesNotMatch(final.instructions, /suzu_memory_search/u);
    assert.match(final.instructions, instruction);
  }
  assert.match(enTool.tool.parameters.properties.date.description, /2023-05\.\.2023-07/u);
  assert.doesNotMatch(JSON.stringify(enTool.tool) + enResult.result, /\p{Script=Han}/u);
  assert.match(enResult.result, /Memory reference: m1[\s\S]*We had the cedar picnic at Lake Hill\./u);
  assert.match(zhTool.tool.parameters.properties.date.description, /2023-05\.\.2023-07/u);
  assert.match(zhResult.result, /记忆编号：m1[\s\S]*我们在湖山举行了雪松野餐。/u);
});

test('English benchmark preparation and answering send no Chinese instructions or generated labels', async t => {
  const root = temporary(t), dataset = fixture(), [sample] = dataset.samples;
  const quote = 'I bought apples for the cedar picnic and booked the picnic shelter. I love apples.';
  sample.turns = [{ recordedAt: now, userMessage: { text: quote } }];
  sample.questions = [{ id: 'q1', question: 'What did Avery buy for the cedar picnic?', reference: 'Apples', cutoff: 1, now }];
  const benchmarkConfig = { ...config, providers: { ...config.providers,
    embedding: { baseUrl: 'https://embedding.test/v1', model: 'fixture-vectors', dimensions: 2, apiKey: 'fixture-key' } } };
  const event = (title, content) => ({ title, content, classification: { category: 'event' },
    subject: { name: 'Avery' }, actors: [], reality: 'real', evidenceMode: 'explicit', temporalState: 'historical',
    revisionAction: 'add', evidence: ['M0001'], time: null, confidence: 0.98, importance: 0.8 });
  const apples = event('Buy apples', 'Avery bought apples for the cedar picnic.');
  const shelter = event('Book picnic shelter', 'Avery booked the picnic shelter.');
  const preference = { ...apples, title: 'Likes apples', content: 'Avery loves apples.',
    classification: { category: 'preference', key: 'likes-apples', label: 'apples' }, temporalState: 'current' };
  const calls = [], violations = [];
  const result = await runNativeMemoryBenchmark({ dataset, config: benchmarkConfig, outputDirectory: path.join(root, 'run'),
    fetchImpl: async (url, init) => {
      const request = JSON.parse(init.body);
      const system = request.messages?.[0]?.content || '';
      const fields = modelOutputFields(request);
      const input = request.messages?.at(-1)?.content;
      let phase, output;
      if (new URL(url).pathname.endsWith('/embeddings')) {
        phase = 'embedding';
        output = { model: request.model, data: request.input.map((_, index) => ({ index, embedding: [0.6, 0.8] })) };
      } else if (request.tools?.length) {
        phase = 'answer';
        output = request.messages.at(-1).role === 'tool' ? answer('Apples').message : searchCall();
      } else if (fields.has('memories')) {
        phase = 'extraction';
        output = { memories: [apples, { ...shelter, subject: { ref: 'P99' } }, preference] };
      } else if (fields.has('structure')) {
        phase = 'organization';
        const material = JSON.parse(input);
        const [firstMemberId, secondMemberId] = material.memories.filter(row => row.kind === 'event').map(row => row.id);
        output = { structure: { creations: firstMemberId && secondMemberId ? [{ kind: 'episode',
          title: 'Cedar picnic preparation', content: 'Avery’s preparation for the cedar picnic.', firstMemberId, secondMemberId, additionalMemberIds: [],
          confidence: 0.98, rationale: 'Both actions prepared the same picnic.', subjectRole: 'user', subjectKey: 'avery', actorRoles: [] }] : [], attachments: [] },
        relations: { proposals: [] }, continuity: { matches: [] } };
      } else if (fields.has('results') && system.includes('validationError')) {
        phase = 'repair';
        const { candidates } = JSON.parse(input);
        output = { results: candidates.map(({ candidateIndex }) => ({ candidateIndex, status: 'repaired', memories: [shelter] })) };
      } else if (fields.has('results')) {
        phase = 'state';
        const { tasks } = JSON.parse(input);
        output = { results: tasks.map(({ taskId, memoryIds }) => ({ taskId, matchRef: '', links: [], formation: [],
          observations: memoryIds.map(memoryId => ({ memoryId, sourceIds: [], verdict: 'assertion', targetMatch: 'exact',
            subjectMatch: 'same', basis: 'self_report', stance: 'affirm', time: 'current', change: 'none',
            value: 'Avery loves apples.', scope: '', confidence: 0.98, reason: 'Direct statement.',
            scopeKind: 'exact_object', signal: 'none' })) })) };
      } else if (fields.has('title') && fields.has('content')) {
        phase = 'summary';
        output = { title: 'Cedar picnic preparation', content: 'Avery bought apples and booked the shelter for the cedar picnic.' };
      } else {
        throw new Error('The test provider received an unhandled request.');
      }
      calls.push(phase);
      const chinese = JSON.stringify(request).match(/.{0,40}\p{Script=Han}.{0,40}/u);
      if (chinese) violations.push([phase, chinese[0]]);
      if (phase === 'embedding') return Response.json(output);
      const message = phase === 'answer' ? output : { role: 'assistant', content: JSON.stringify(output) };
      return Response.json({ model: request.model, choices: [{ finish_reason: 'stop', message }] });
    } });
  assert.deepEqual(violations, []);
  assert.equal(result.summary.correct, 1, JSON.stringify(result.rows.map(row => row.failure)));
  for (const phase of ['extraction', 'repair', 'state', 'organization', 'embedding', 'answer']) {
    assert.ok(calls.includes(phase), `Missing provider request for ${phase}: ${calls.join(', ')}`);
  }
  assert.ok(!calls.includes('summary'), `Fixed-scope episode creation must not send summary request: ${calls.join(', ')}`);
  assert.ok(result.rows[0].retrievals.some(page => page.records.some(record => record.text.includes('cedar picnic'))));
  const reader = createMemoryServiceFromConfig(benchmarkConfig, { overrides: {
    dataRoot: path.join(root, 'run', 'samples', sha(sample.id), 'memory'), agentId: 'benchmark', readOnly: true } });
  try {
    const { items } = reader.listMemories({ kinds: ['episode'] });
    assert.ok(items.some(memory => memory.content === 'Avery’s preparation for the cedar picnic.'));
    const [{ traceId }] = result.rows[0].retrievals;
    assert.ok(traceId);
    const trace = reader.withRepository(repository => repository.getRetrievalTrace(reader.agentId, traceId));
    assert.equal(trace.query_text, 'Cedar picnic');
    assert.equal(trace.vector_status, 'ready');
    const { seedRouting } = trace.metadata;
    assert.ok(seedRouting.executedRoutes.includes('vector'));
    assert.ok(seedRouting.candidates.some(candidate => candidate.vectorSimilarity > 0 && candidate.bm25Score > 0));
    assert.ok(seedRouting.candidates.some(candidate => typeof candidate.entityScore === 'number'
      && typeof candidate.naturalDecay?.scoreAdjustment === 'number'));
    assert.equal(seedRouting.omittedConvergenceCandidateCount, 0);
  } finally { await reader.close(); }
});

test('benchmark links empty searches to SQLite by default and supports disabling trace writes', async t => {
  const root = temporary(t), dataset = fixture(), [sample] = dataset.samples;
  sample.questions = sample.questions.slice(0, 2);
  for (const persistTrace of [undefined, false]) {
    const outputDirectory = path.join(root, persistTrace === false ? 'disabled' : 'default');
    const report = await runMemoryBenchmark({ dataset, config, outputDirectory, persistTrace,
      complete: async messages => messages.at(-1).role === 'tool' ? answer('A') : { message: {
        ...searchCall(), tool_calls: [{ id: 'empty', type: 'function', function: { name: 'suzu_memory_search',
          arguments: '{"query":"Cedar picnic","date":"1900-01","topic":""}' } }],
      } } });
    const enabled = persistTrace !== false;
    assert.equal(report.summary.correct, 2);
    assert.equal(report.settings.persistTrace, enabled);
    const pages = report.rows.flatMap(row => row.retrievals);
    assert.equal(pages.length, 2);
    assert.ok(pages.every(page => page.status === 'no-match' && !page.records.length));
    const reader = createMemoryServiceFromConfig(config, { overrides: {
      dataRoot: path.join(outputDirectory, 'samples', sha(sample.id), 'memory'), agentId: 'benchmark', readOnly: true } });
    try {
      const traces = reader.withRepository(repository => repository.listRetrievalTraces(reader.agentId));
      assert.equal(traces.length, enabled ? 2 : 0);
      if (enabled) {
        assert.deepEqual(pages.map(page => page.traceId).sort(), traces.map(trace => trace.id).sort());
        assert.ok(traces.every(trace => trace.result_status === 'no-match'
          && trace.metadata.seedRouting.plannedRoutes.includes('temporal')));
      } else assert.ok(pages.every(page => page.traceId === undefined));
    } finally { await reader.close(); }
  }
});

test('trace-free checkpoint readers run concurrently without database writes, future history, or gold answers; resume makes no calls', async t => {
  const root = temporary(t), output = path.join(root, 'run'), snapshots = [], ids = [], hashes = new Map();
  let active = 0, peak = 0;
  const dataset = fixture();
  for (const question of dataset.samples[0].questions) question.reference = 'PRIVATE_GOLD';
  const complete = async (messages, options) => {
    assert.ok(!JSON.stringify(messages).includes('PRIVATE_GOLD'));
    const question = messages.at(-1)?.role === 'user';
    active++; peak = Math.max(peak, active);
    try {
      await new Promise(resolve => setTimeout(resolve, 15));
      const state = JSON.parse(fs.readFileSync(path.join(output, 'samples', sha('first'), 'state.json')));
      const memory = createMemoryServiceFromConfig(config, { overrides: {
        dataRoot: path.join(output, 'samples', sha('first'), 'memory'), agentId: 'benchmark', readOnly: true } });
      try {
        const events = memory.listInputEvents({ statuses: [], limit: 100 }).items;
        assert.equal(events.length, state.preparedCutoff * 2);
        assert.equal(memory.defaults.retrieval.maximumContextMemories, 10);
        ids.push(memory.paths.databasePath);
        const hash = sha(fs.readFileSync(memory.paths.databasePath));
        if (hashes.has(state.preparedCutoff)) assert.equal(hash, hashes.get(state.preparedCutoff));
        else hashes.set(state.preparedCutoff, hash);
      } finally { await memory.close(); }
      if (question) { assert.equal(options.toolChoice.function.name, 'suzu_memory_search'); return { message: searchCall() }; }
      return answer('A');
    } finally { active--; }
  };
  const result = await runMemoryBenchmark({ dataset, config, outputDirectory: output, concurrency: 2, persistTrace: false, complete,
    grade: () => ({ correct: true }), graderId: 'fixture-v1', onProgress: event => snapshots.push(event) });
  assert.equal(result.status, 'completed', JSON.stringify(result.failure));
  assert.equal(result.summary.correct, 3, JSON.stringify(result.rows.map(row => row.failure)));
  assert.equal(peak, 2);
  assert.equal(new Set(ids).size, 1);
  assert.equal(result.rows.reduce((sum, row) => sum + row.search.searches, 0), 3);
  assert.ok(result.rows.every(row => row.search.calls === 1));
  assert.ok(!fs.existsSync(path.join(output, 'snapshots')));
  assert.ok(!fs.existsSync(path.join(output, 'run.lock')));
  assert.ok(snapshots.some(event => event.requests.active === 2));
  assert.ok(snapshots.some(event => event.requests.inFlight.some(request =>
    request.operation === 'long-term-memory-extraction-v4' && Number.isFinite(Date.parse(request.startedAt)))),
  'The viewer must identify the preparation request while it is waiting for the provider.');
  assert.ok(snapshots.some(event => event.active.some(job => job.preparation?.pending.inputEvents > 0)),
    'Imported conversation must not be presented as fully prepared memory.');
  const finalProgress = snapshots.at(-1);
  assert.deepEqual(finalProgress.requests.inFlight, []);
  assert.equal(Object.values(finalProgress.requests.byPhase).reduce((sum, phase) => sum + phase.completed, 0), result.requests.length);
  assert.equal(Object.values(finalProgress.requests.byPhase).reduce((sum, phase) => sum + phase.inputTokens, 0),
    result.requests.reduce((sum, request) => sum + Number(request.usage?.prompt_tokens || 0), 0));
  const resumed = await runMemoryBenchmark({ dataset, config, outputDirectory: output, concurrency: 2, persistTrace: false, resume: true,
    complete: () => { throw new Error('must not call a model on completed resume'); },
    grade: () => ({ correct: true }), graderId: 'fixture-v1' });
  assert.equal(resumed.summary.correct, 3);
  assert.equal(resumed.requests.length, result.requests.length);
  await assert.rejects(runMemoryBenchmark({ dataset, config, outputDirectory: output, concurrency: 1, persistTrace: false, resume: true, complete }), /changed/u);
});

test('incremental checkpoints retain extracted memory and send each core source to extraction once', async t => {
  const root = temporary(t), output = path.join(root, 'run'), dataset = fixture(), extracted = [];
  dataset.samples[0].questions[1].cutoff = 2;
  dataset.samples[0].questions.push({ ...dataset.samples[0].questions[2], id: 'q4' });
  const report = await runMemoryBenchmark({ dataset, config, outputDirectory: output,
    fetchImpl: async (_url, init) => {
      const request = JSON.parse(init.body);
      assert.ok(modelOutputFields(request).has('memories'), 'The request carries the extraction contract.');
      const sources = [...request.messages.at(-1).content.matchAll(/^\[M\d+\] (.+)$/gmu)].map(match => match[1]);
      assert.ok(sources.length, request.messages.at(-1).content.slice(0, 1600));
      extracted.push(...sources);
      const memories = extracted.length === sources.length ? [{ kind: 'event', title: 'Avery recorded Cedar picnic',
        content: 'Avery recorded Cedar picnic 1.', subjectRole: 'user', subjectName: 'Avery', actorRoles: [],
        canonicalKey: '', stateFamily: 'not_applicable', stateLabel: '', reality: 'real', evidenceMode: 'explicit',
        temporalState: 'current', revisionAction: 'add', eventDate: '', eventStart: '', eventEnd: '', confidence: 0.98, importance: 0.8, sourceRefs: ['M0001'] }] : [];
      const content = JSON.stringify(extractionModelFixture({ memories }));
      return Response.json({ model: request.model, choices: [{ message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 } });
    }, complete: async messages => messages.at(-1).role === 'tool' ? answer('A') : { message: searchCall() } });
  assert.equal(report.status, 'completed', JSON.stringify(report.failure));
  assert.equal(report.summary.correct, 4, JSON.stringify(report.rows.map(row => row.failure)));
  assert.ok(report.requests.every(row => !row.failure), JSON.stringify(report.requests.filter(row => row.failure).map(row => row.failure.message)));
  assert.equal(extracted.length, 6);
  assert.equal(new Set(extracted).size, 6, 'Previously extracted core sources were sent again.');
  assert.ok(report.rows.every(row => row.retrievals[0].records.some(record => record.text.includes('Cedar picnic 1'))));
  assert.ok(report.requests.filter(row => row.phase === 'maintenance')
    .every(row => row.operation === 'long-term-memory-extraction-v4'));
  assert.ok(!fs.existsSync(path.join(output, 'snapshots')));
  const resumed = await runMemoryBenchmark({ dataset, config, outputDirectory: output, resume: true,
    fetchImpl: () => { throw new Error('Completed preparation must be reused.'); },
    complete: () => { throw new Error('Completed answers must be reused.'); } });
  assert.equal(resumed.summary.correct, 4);
  assert.equal(resumed.requests.length, report.requests.length);
});

test('grading interruption resumes the saved answer without preparing, retrieving or answering again', async t => {
  for (const mode of ['memory', 'no-memory', 'full-history']) await t.test(mode, async t => {
    const root = temporary(t), output = path.join(root, 'run'), controller = new AbortController(), dataset = fixture();
    dataset.samples[0].questions = dataset.samples[0].questions.slice(0, 1);
    const grade = async ({ answer: value, complete, signal }) => {
      assert.equal(value, 'A');
      const judgment = await complete([{ role: 'user', content: 'Grade the saved answer.' }], { signal });
      return { correct: judgment.message.content === 'correct' };
    };
    const stopped = await runMemoryBenchmark({ dataset, config, outputDirectory: output, modes: [mode],
      grade, graderId: 'resume-grading-v1', signal: controller.signal,
      complete: async messages => {
        if (messages.at(-1).content === 'Grade the saved answer.') {
          controller.abort(new Error('Stopped during grading.')); throw controller.signal.reason;
        }
        return mode === 'memory' && messages.at(-1).role !== 'tool' ? { message: searchCall() } : answer('A');
      } });
    assert.equal(stopped.status, 'aborted');
    assert.equal(stopped.summary.finished, 0);
    const pending = fs.readdirSync(path.join(output, 'responses'));
    assert.equal(pending.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(output, 'responses', pending[0]), 'utf8'));
    assert.equal(saved.status, 'answered'); assert.equal(saved.answer, 'A');
    let calls = 0;
    const resumed = await runMemoryBenchmark({ dataset, config, outputDirectory: output, modes: [mode],
      grade, graderId: 'resume-grading-v1', resume: true,
      fetchImpl: () => { throw new Error('Saved answers must not prepare or retrieve again.'); },
      complete: async messages => {
        calls++; assert.equal(messages.at(-1).content, 'Grade the saved answer.'); return answer('correct');
      } });
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed.failure));
    assert.equal(resumed.summary.correct, 1);
    assert.equal(calls, 1);
    assert.equal(resumed.requests.length, stopped.requests.length + 1);
    assert.equal(resumed.requests.at(-1).phase, 'grading');
    assert.equal(resumed.requests.at(-1).operation, 'grading');
    assert.ok(Number.isFinite(Date.parse(resumed.requests.at(-1).at)));
    assert.equal(resumed.rows[0].search?.searches, mode === 'memory' ? 1 : undefined);
    assert.deepEqual(fs.readdirSync(path.join(output, 'responses')), []);
  });
});

test('an unsearched final answer fails only that memory question; controls cannot receive tools', async t => {
  const root = temporary(t), choices = [];
  const dataset = fixture(); dataset.samples[0].questions = dataset.samples[0].questions.slice(0, 1);
  const result = await runMemoryBenchmark({ dataset, config, outputDirectory: path.join(root, 'run'),
    modes: ['memory', 'no-memory', 'full-history'], complete: async (messages, options) => {
      choices.push({ messages, options }); return answer('A');
    } });
  assert.equal(result.summary.failures, 1);
  assert.equal(result.rows.find(row => row.mode === 'memory').failure.code, 'MEMORY_SEARCH_REQUIRED');
  assert.equal(result.rows.find(row => row.mode === 'memory').search.searches, 0);
  assert.equal(result.summary.byMode.memory.accuracy, 0);
  assert.equal(result.summary.byMode['no-memory'].accuracy, 1);
  assert.equal(result.summary.byMode['full-history'].accuracy, 1);
  assert.equal(choices.filter(call => call.options.tools).length, 1);
  assert.equal(choices.find(call => call.messages.length === 2).options.tools, undefined);
});

test('contract rejects future histories and duplicate identities, and never forwards grading metadata to ingestion', () => {
  for (const edit of [
    data => { data.samples[0].questions[0].now = '2026-09-01T00:00:00Z'; },
    data => { data.samples[0].questions[0].cutoff = 4; },
    data => { data.samples[0].turns[0].recordedAt = '2026-10-01T00:00:00'; },
    data => { data.samples[0].questions.push(data.samples[0].questions[0]); },
  ]) { const data = fixture(); edit(data); assert.throws(() => normalizeMemoryBenchmarkDataset(data)); }
  const data = fixture(); data.samples[0].turns[0].metadata = { answer: 'PRIVATE_GOLD' };
  const normalized = normalizeMemoryBenchmarkDataset(data);
  assert.ok(!JSON.stringify(normalized.samples[0].turns).includes('PRIVATE_GOLD'));
  const sample = normalized.samples[0], question = sample.questions[0];
  question.reference = 'UNIQUE_REFERENCE_ONLY_FOR_GRADING';
  for (const mode of ['memory', 'no-memory', 'full-history']) {
    const messages = buildMemoryBenchmarkMessages({ sample, question, mode, recentTurns: 1 });
    assert.ok(!JSON.stringify(messages).includes('picnic 2'));
    assert.ok(!JSON.stringify(messages).includes(question.reference));
    assert.deepEqual(messages.at(-1), { role: 'user', content: `Current time: 2026-10-01 20:00:00 +08:00.\n\n${question.question}` });
    if (mode !== 'no-memory') assert.match(messages[1].content, /^\[2026-10-01 09:00:00 \+08:00\]/u);
    const followUp = { ...question, now: '2026-11-03T00:00:00Z', question: 'What happened next?' };
    const next = buildMemoryBenchmarkMessages({ sample, question: followUp, mode, recentTurns: 1 });
    assert.deepEqual(next.slice(0, -1), messages.slice(0, -1));
    assert.ok(!JSON.stringify(messages.slice(0, -1)).includes('Current time:'));
  }
});

test('benchmark questions use the configured offset at each instant across a daylight-saving change', () => {
  const data = fixture();
  data.samples[0].turns[0].recordedAt = '2026-09-30T02:25:13Z';
  const [sample] = normalizeMemoryBenchmarkDataset(data).samples;
  const question = { ...sample.questions[0], now: '2026-11-29T02:25:13Z' };
  const messages = buildMemoryBenchmarkMessages({ sample, question, mode: 'full-history', timeZone: 'America/New_York' });
  assert.match(messages[1].content, /^\[2026-09-29 22:25:13 -04:00\]/u);
  assert.equal(messages.at(-1).content, `Current time: 2026-11-28 21:25:13 -05:00.\n\n${question.question}`);
});

test('completion honors the normalized model settings, uses the shared endpoint, forces first tool choice and cancels retries', async () => {
  const requests = [], connection = { baseUrl: 'https://provider.test/v1/chat/completions', model: 'configured-model',
    apiKey: 'fixture-key', extraHeaders: {}, extraBody: { thinking: { type: 'disabled' }, temperature: 0.4 },
    maxOutputTokens: 24680, timeoutMs: 1000, transportRetryDelayMs: 0 };
  const complete = createBenchmarkCompletion({ providers: { generation: connection } }, { fetchImpl: async (url, request) => {
    assert.equal(url, connection.baseUrl); requests.push(JSON.parse(request.body));
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'A' } }] }));
  } });
  await complete([], { tools: [{ type: 'function', function: { name: 'search' } }], toolChoice: { type: 'function', function: { name: 'search' } } });
  assert.equal(requests[0].model, connection.model); assert.equal(requests[0].max_tokens, 24680);
  assert.deepEqual(requests[0].thinking, { type: 'disabled' }); assert.equal(requests[0].temperature, 0.4);
  assert.equal(requests[0].tool_choice.function.name, 'search');
  const controller = new AbortController(); controller.abort(new Error('user stopped'));
  await assert.rejects(complete([], { signal: controller.signal }), /user stopped/u);
  assert.equal(requests.length, 1);
});

test('limiter caps active requests and immediately drops canceled queued work', async () => {
  const limit = createBenchmarkLimiter(2), controller = new AbortController();
  let active = 0, peak = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const jobs = [1, 2].map(() => limit(async () => { active++; peak = Math.max(peak, active); await gate; active--; }));
  const canceled = limit(() => { throw new Error('queued work started'); }, { signal: controller.signal });
  controller.abort(new Error('canceled')); await assert.rejects(canceled, /canceled/u);
  release(); await Promise.all(jobs); assert.equal(peak, 2); assert.equal(active, 0);
});

test('progress is token-gated, streams changes without page reloads and releases its port', async () => {
  const progress = await createMemoryBenchmarkProgress();
  try {
    assert.equal((await fetch(progress.url.replace(/\?token=.*/u, ''))).status, 403);
    const page = await (await fetch(progress.url)).text();
    assert.match(page, /EventSource/u); assert.ok(!page.includes('location.reload'));
    const stream = await fetch(progress.url.replace('/?', '/events?'));
    const reader = stream.body.getReader();
    await reader.read();
    progress.update({ status: 'completed', summary: { correct: 1 } });
    const update = new TextDecoder().decode((await reader.read()).value);
    assert.match(update, /"correct":1/u); await reader.cancel();
  } finally { await progress.close(); }
  await assert.rejects(fetch(progress.url));
});

test('CLI completes a control run and closes progress service without leaving a lock', async t => {
  const root = temporary(t), file = path.join(root, 'dataset.json'), configuration = path.join(root, 'config.json'), output = [];
  const data = fixture(); data.samples[0].questions = data.samples[0].questions.slice(0, 1);
  fs.writeFileSync(file, JSON.stringify(data)); fs.writeFileSync(configuration, JSON.stringify(config));
  const result = await runMemoryBenchmarkCli({ args: ['--dataset', file, '--config', configuration,
    '--output', path.join(root, 'run'), '--language', 'zh', '--modes', 'no-memory', '--progress', '--no-trace'],
    complete: async () => answer('A'), stdout: { write: text => output.push(text) } });
  assert.equal(result.summary.correct, 1);
  assert.equal(result.settings.language, 'zh');
  assert.equal(result.settings.persistTrace, false);
  const url = output.find(text => text.startsWith('进度：')).trim().slice(3);
  await assert.rejects(fetch(url));
  assert.ok(!fs.existsSync(path.join(root, 'run', 'run.lock')));
});

test('cancellation saves partial usage, leaves the interrupted question pending, and resumes without rebuilding history', async t => {
  const root = temporary(t), output = path.join(root, 'run'), controller = new AbortController();
  const dataset = fixture(); dataset.samples[0].questions = dataset.samples[0].questions.slice(0, 1);
  let first = true;
  const stopped = await runMemoryBenchmark({ dataset, config, outputDirectory: output, signal: controller.signal,
    complete: async () => { if (first) { first = false; controller.abort(new Error('user stopped')); } return { message: searchCall() }; } });
  assert.equal(stopped.status, 'aborted'); assert.equal(stopped.summary.finished, 0); assert.equal(stopped.summary.pending, 1);
  assert.equal(stopped.summary.failures, 0); assert.ok(stopped.requests.length >= 1);
  const stateFile = path.join(output, 'samples', sha('first'), 'state.json');
  const stateBefore = fs.readFileSync(stateFile, 'utf8');
  const resumed = await runMemoryBenchmark({ dataset, config, outputDirectory: output, resume: true,
    complete: async messages => messages.at(-1).role === 'tool' ? answer('A') : { message: searchCall() } });
  assert.equal(resumed.summary.correct, 1); assert.equal(resumed.status, 'completed');
  assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBefore);
  assert.equal(resumed.requests.length, stopped.requests.length + 2);
});

test('configured vector indexing and query embeddings use the same provider and bounded request transport', async t => {
  const root = temporary(t), dataset = fixture(); dataset.samples[0].questions = dataset.samples[0].questions.slice(0, 2);
  const requests = [];
  const vectorConfig = { ...config, providers: { generation: { baseUrl: 'https://generation.test/v1', model: 'fixture-extraction', apiKey: 'GENERATION_KEY_NOT_EXPORTED' },
    embedding: { baseUrl: 'https://embedding.test/v1', model: 'fixture-vector',
    apiKey: 'DO_NOT_EXPORT_THIS_KEY', dimensions: 3 } } };
  const result = await runMemoryBenchmark({ dataset, config: vectorConfig, outputDirectory: path.join(root, 'run'), concurrency: 2,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body); requests.push(body);
      if (body.model === 'fixture-extraction') return new Response(JSON.stringify({ model: body.model,
        choices: [{ message: { content: '{"memories":[]}' } }] }));
      assert.equal(body.model, 'fixture-vector');
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(JSON.stringify({ model: body.model,
        data: inputs.map((_, index) => ({ index, embedding: [1, 0, 0] })), usage: { prompt_tokens: 4 } }));
    }, complete: async messages => messages.at(-1).role === 'tool' ? answer('A') : { message: searchCall() } });
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(result.summary.correct, 2, JSON.stringify(result.rows.map(row => row.failure)));
  assert.ok(requests.length >= 2); assert.ok(result.requests.some(request => request.phase === 'query-embedding'), JSON.stringify({ requests: result.requests, vectors: result.rows.map(row => row.retrievals.map(item => item.vector)) }));
  assert.ok(result.rows.every(row => row.retrievals.length === 1));
  assert.ok(result.rows.every(row => row.retrievals[0].vector.status === 'ready'), JSON.stringify(result.rows.map(row => row.retrievals[0].vector)));
  assert.ok(!JSON.stringify(result).includes('DO_NOT_EXPORT_THIS_KEY'));
});

test('invalid grading data fails preflight before writing data or calling models', async t => {
  const root = temporary(t), output = path.join(root, 'run'), dataset = fixture();
  delete dataset.samples[0].questions[0].reference;
  await assert.rejects(runMemoryBenchmark({ dataset, config, outputDirectory: output, complete: () => { throw new Error('must not call'); } }), /reference/u);
  assert.ok(!fs.existsSync(output));
  await assert.rejects(runMemoryBenchmark({ dataset: fixture(), config: { agentId: 'missing-generator' }, outputDirectory: output,
    complete: () => { throw new Error('must not call'); } }), /Generation provider is required/u);
  assert.ok(!fs.existsSync(output));
});

test('concurrent runs cannot overwrite the directory manifest or start a second model call', async t => {
  const root = temporary(t), output = path.join(root, 'run'), dataset = fixture();
  dataset.samples[0].questions = dataset.samples[0].questions.slice(0, 1);
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const first = runMemoryBenchmark({ dataset, config, outputDirectory: output, modes: ['no-memory'],
    complete: async () => { entered(); await gate; return answer('A'); } });
  await started;
  try {
    const manifest = fs.readFileSync(path.join(output, 'run.json'), 'utf8');
    await assert.rejects(runMemoryBenchmark({ dataset, config, outputDirectory: output, modes: ['no-memory'], resume: true,
      complete: () => { throw new Error('second run started a model'); } }), /locked/u);
    assert.equal(fs.readFileSync(path.join(output, 'run.json'), 'utf8'), manifest);
  } finally { release(); }
  assert.equal((await first).summary.correct, 1);
  assert.ok(!fs.existsSync(path.join(output, 'run.lock')));
});

test('deep output directories can create and reopen the native SQLite library', async t => {
  const root = temporary(t), output = path.join(root, 'nested-' + 'x'.repeat(65)), dataset = fixture();
  dataset.samples[0].questions = dataset.samples[0].questions.slice(0, 1);
  const report = await runMemoryBenchmark({ dataset, config, outputDirectory: output,
    complete: async messages => messages.at(-1).role === 'tool' ? answer('A') : { message: searchCall() } });
  assert.equal(report.status, 'completed', JSON.stringify(report.failure));
  assert.equal(report.summary.correct, 1, JSON.stringify(report.rows.map(row => row.failure)));
});
