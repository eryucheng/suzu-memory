import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase, stateScopeKeyFromScope, prepareMemoryEmbeddingDocument,
  proposeMemoryStructure, readOrganizationInput } from '@suzu-memory/core';
import { MemoryService } from '@suzu-memory/service';
import { closeRetrievalWorkers, collectBm25SeedScores, DEFAULT_RETRIEVAL_OPTIONS, lexicalScore, prepareLexicalQuery, retrieveMemories } from '../src/index.mjs';
import { buildOrdinarySeedCandidates, createSeedLexicalScorer } from '../src/seed-routes.mjs';
import { planBm25Queries } from '../src/bm25-route.mjs';
import { selectRankedContext } from '../src/ranked-context.mjs';
import { selectRetrievalContext } from '../src/context-selection.mjs';

for (const language of [
  { name: 'English', query: 'What personality traits might Melanie say Caroline has?',
    own: 'Melanie enjoys pottery classes.', other: 'Caroline supported Melanie during a difficult week.',
    mixedQuery: 'What activities does Melanie enjoy?', mixed: 'I signed up for a pottery class yesterday. Have you found any activities you enjoy?' },
  { name: 'Chinese', query: '苏苏会怎样评价阿林的性格？',
    own: '苏苏参加了陶艺班。', other: '阿林在苏苏遇到困难时耐心地支持了她。',
    mixedQuery: '苏苏喜欢什么活动？', mixed: '我昨天报名参加了陶艺班。你找到喜欢的活动了吗？' },
]) {
  test(`cross-person questions retain the other person's evidence: ${language.name}`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'own', language.own, { kind: 'preference' });
    add(repository, 'other', language.other, { kind: 'utterance', subjectRole: 'agent', subjectKey: 'relevance-agent',
      metadata: { speaker: language.name === 'English' ? 'Caroline' : '阿林' } });
    const result = await recall(databasePath, { maximumContextMemories: 5 }, language.query);
    assert.ok(result.records.some(record => record.memoryId === 'other'));
    assert.ok(result.context.includes(language.other));
    assert.ok(!result.seedRouting.subjectRouting);
  });

  test(`a mixed statement survives without a forward reply: ${language.name}`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'mixed', language.mixed, { kind: 'utterance', subjectRole: 'agent', subjectKey: 'relevance-agent' });
    const result = await recall(databasePath, { maximumContextMemories: 1 }, language.mixedQuery);
    assert.deepEqual(result.graph.selectedMemoryIds, ['mixed']);
    assert.ok(result.context.includes(language.mixed));
  });
}

for (const language of [
  { name: 'English', query: 'Which bread does Avery bake?', question: 'Sounds great! Which bread do you bake?',
    answer: 'Rye and sourdough.' },
  { name: 'Chinese', query: '小禾烤什么面包？', question: '真不错！你烤什么面包？', answer: '我会烤黑麦和酸面包。' },
]) {
  test(`a relevant question after a statement retains its forward answer: ${language.name}`, t => {
    const { repository } = fixture(t);
    add(repository, 'question', language.question, { kind: 'utterance' });
    add(repository, 'answer', language.answer, { kind: 'utterance', subjectRole: 'agent',
      subjectKey: 'relevance-agent', eventStart: '2026-10-20T08:00:01Z' });
    repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'question', toMemoryId: 'answer',
      relation: 'followed_by', weight: 1 });
    const preparedQuery = prepareLexicalQuery(language.query);
    const result = selectRankedContext({ database: repository.database, repository, agentId: 'relevance-agent',
      candidates: [{ node: repository.getMemory('question'), score: 1 }],
      eligibleMemoryIds: new Set(['question', 'answer']), preparedQuery,
      scoreLexical: createSeedLexicalScorer(preparedQuery, { includeQuestions: true }), maximum: 2 });
    assert.deepEqual(result.nodes.map(node => node.id), ['question', 'answer']);
    assert.equal(result.nodes[1].content, language.answer);
    assert.equal(result.audit.replyLookupCount, 1);
  });
}

const query = '赵齐让白羽岚称呼他为什么？A 大佬 B 军人 C sensei D 小齐';

test('a matched reply brings its preceding turn into the same context budget', t => {
  const { repository } = fixture(t);
  add(repository, 'prompt', 'The spare key is tucked behind the clock.', { kind: 'utterance' });
  add(repository, 'reply', 'I will use it before the class.', { kind: 'utterance', subjectRole: 'agent',
    subjectKey: 'relevance-agent', eventStart: '2026-10-20T08:00:01Z' });
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'prompt', toMemoryId: 'reply',
    relation: 'followed_by', weight: 1 });
  const preparedQuery = prepareLexicalQuery('before the class');
  const select = maximum => selectRankedContext({ database: repository.database, repository, agentId: 'relevance-agent',
    candidates: [{ node: repository.getMemory('reply'), score: 1 }], eligibleMemoryIds: new Set(['prompt', 'reply']),
    preparedQuery, scoreLexical: createSeedLexicalScorer(preparedQuery), maximum });
  assert.deepEqual(select(2).nodes.map(node => node.id), ['prompt', 'reply']);
  assert.deepEqual(select(1).nodes.map(node => node.id), ['reply']);
});

const personNames = ['赵齐', '白羽岚'];

test('overlapping query spans share credit even when a document repeats the same name', () => {
  const prepared = prepareLexicalQuery(query);
  const content = '赵齐为了不让白羽岚伤心，纠正说自己是军人。';
  const match = lexicalScore(prepared, content);
  assert.equal(match.score, 5);
  assert.deepEqual(new Set(match.matchedTerms), new Set(['赵齐', '让白羽岚', '军人']));
  assert.deepEqual(lexicalScore(prepared, content.repeat(10)), match);
  assert.ok(lexicalScore(prepared, '你可以称呼我为sensei。').score > match.score);
  assert.deepEqual(lexicalScore(query, content), match);
});

test('declared people retain candidate lookup terms while topic scoring excludes their name spans', () => {
  const prepared = prepareLexicalQuery(query, { personNames });
  assert.ok(prepared.queryTerms.includes('白羽岚'));
  const office = lexicalScore(prepared, '赵齐为了不让白羽岚伤心，说自己是军人。');
  assert.deepEqual(office.matchedTerms, ['军人']);
  assert.equal(office.score, 1);
  const quote = lexicalScore(prepared, '你可以称呼我为sensei。');
  assert.deepEqual(quote.matchedTerms, ['称呼', 'sensei']);
  assert.equal(quote.score, 6);
  assert.equal(lexicalScore(prepareLexicalQuery('Anna annual report', { personNames: ['Ann'] }), 'annual report').matchedTerms.includes('annual'), true);
  assert.ok(lexicalScore(prepareLexicalQuery('赵齐', { personNames }), '赵齐的工作记录。').exactPhrase);
  const question = lexicalScore(prepareLexicalQuery('赵齐和白羽岚一起发现了什么？', { personNames }), '赵齐当时在做什么？');
  assert.deepEqual(question.matchedTerms, []);
});

test('BM25 owns the text score even when literal evidence and independent routes also match', () => {
  const nodes = ['fts', 'other'].map(id => ({ id, kind: 'event', title: '', content: '整理旧资料。', status: 'active', importance: 0.5 }));
  const options = DEFAULT_RETRIEVAL_OPTIONS;
  const input = { nodes, query: 'university education', intent: 'auto', options,
    entityScores: new Map(nodes.map(node => [node.id, 0.8])), vectorScores: new Map(nodes.map(node => [node.id, 0.7])),
    bm25Scores: new Map([['fts', { normalizedScore: 0.9, bestSearchRank: -5 }]]) };
  const [fts, other] = buildOrdinarySeedCandidates(input);
  assert.equal(fts.node.id, 'fts');
  assert.ok(fts.routeContributions.bm25 > 0);
  assert.equal(fts.routeContributions.bm25, 0.9 * options.bm25ContributionWeight);
  assert.ok(fts.score > other.score);
  const [both] = buildOrdinarySeedCandidates({ ...input, nodes: [{ ...nodes[0], content: 'University education at the local college.' }] });
  const text = both.routeMatches.filter(route => ['lexical', 'bm25'].includes(route.route));
  assert.equal(text.filter(route => route.contribution > 0).length, 1);
  assert.equal(both.routeContributions.lexical, 0);
  assert.equal(both.routeContributions.bm25, 0.9 * options.bm25ContributionWeight);
  const [ftsWithLexical] = buildOrdinarySeedCandidates({ ...input, options: { ...options, strongLexicalScore: 100 },
    nodes: [{ ...nodes[0], content: 'education' }] });
  assert.ok(ftsWithLexical.routeContributions.bm25 > 0);
  assert.equal(ftsWithLexical.routeContributions.lexical, 0);
});

test('literal fallback scores coverage rather than the number of letters in a word', () => {
  const scores = [];
  for (const [text, content] of [['tea walk', 'tea'], ['activities partake', 'activities']]) {
    const [candidate] = buildOrdinarySeedCandidates({
      nodes: [{ id: 'match', kind: 'event', title: '', content, status: 'active', importance: 0.5 }],
      query: text, intent: 'auto', options: DEFAULT_RETRIEVAL_OPTIONS,
      entityScores: new Map([['match', 0.8]]),
    });
    assert.equal(candidate.routeContributions.lexical, DEFAULT_RETRIEVAL_OPTIONS.bm25ContributionWeight / 2);
    scores.push(candidate.score);
  }
  assert.equal(scores[0], scores[1]);
});

test('a literal match outside indexed results does not bypass BM25 ranking', () => {
  const nodes = ['indexed', 'outside'].map(id => ({ id, kind: 'event', title: '',
    content: 'University education', status: 'active', importance: 0.5 }));
  const result = buildOrdinarySeedCandidates({ nodes, query: 'university education', intent: 'auto',
    options: DEFAULT_RETRIEVAL_OPTIONS,
    bm25Scores: new Map([['indexed', { normalizedScore: 0.3, bestSearchRank: -1 }]]),
  });
  assert.equal(result.length, 2);
  assert.deepEqual(result.map(c => c.node.id), ['indexed', 'outside']);
  assert.ok(result[0].score > result[1].score);
  assert.equal(result[1].routeContributions.lexical, 0);
  assert.equal(result[1].routeContributions.bm25, undefined);
});

test('short Chinese terms retain a fallback when another query term has indexed matches', () => {
  const nodes = [
    { id: 'short', content: '咖啡' },
    { id: 'indexed', content: 'Museum' },
  ].map(n => ({ ...n, kind: 'event', title: '', status: 'active', importance: 0.5 }));
  const result = buildOrdinarySeedCandidates({ nodes, query: '咖啡 museum', intent: 'auto',
    options: DEFAULT_RETRIEVAL_OPTIONS, entityScores: new Map(nodes.map(n => [n.id, 0.8])),
    bm25Scores: new Map([['indexed', { normalizedScore: 0.8, bestSearchRank: -1 }]]),
  });
  const short = result.find(c => c.node.id === 'short');
  assert.ok(short.routeContributions.lexical > 0);
  assert.ok(short.routeContributions.lexical <= DEFAULT_RETRIEVAL_OPTIONS.bm25ContributionWeight);
  assert.equal(result.find(c => c.node.id === 'indexed').routeContributions.lexical, 0);
});

test('BM25 reuses the prepared topic terms instead of querying a configured person name alone', () => {
  const calls = [];
  const preparedQuery = prepareLexicalQuery('What did Melanie paint?', { personNames: ['Melanie'] });
  const result = collectBm25SeedScores({ query: 'What did Melanie paint?', preparedQuery, agentId: 'person-query',
    repository: { search(_agent, text) { calls.push(text); return []; } },
  });
  assert.ok(calls.length > 0);
  assert.ok(!calls.some(text => text.toLowerCase() === 'melanie'));
  assert.ok(calls.some(text => text.toLowerCase() === 'paint'));
  assert.equal(result.audit.queryCount, calls.length);
});

test('English BM25 fills valid slots beyond trigram fragments and stops at the accepted limit', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  for (let i = 0; i < 35; i++) repository.upsertMemory({ id: `fragment-${i}`, agentId: 'word-slots',
    kind: 'event', layer: 'episodic', content: 'Something sometime.', importance: 1 });
  const ids = [];
  for (let i = 0; i < 6; i++) {
    const id = `valid-${i}`; ids.push(id);
    repository.upsertMemory({ id, agentId: 'word-slots', kind: 'event', layer: 'episodic',
      content: `Nate met new people at a regional video game tournament and discussed games with them. Event ${i}.` });
  }
  const initial = repository.search('word-slots', 'met', { limit: 20 });
  assert.ok(initial.every(n => n.id.startsWith('fragment-')));
  const result = collectBm25SeedScores({ repository, agentId: 'word-slots', query: 'met', maximumResultsPerQuery: 3 });
  assert.equal(result.scores.size, 3);
  assert.ok([...result.scores.keys()].every(id => ids.includes(id)));
  assert.equal(result.audit.rejectedWordBoundaryCount, 35);
  assert.equal(result.audit.examinedFtsMatchCount, 38, 'Only the prefix needed for three valid matches is read.');
  assert.equal(collectBm25SeedScores({ repository, agentId: 'word-slots', query: 'met',
    eligibleMemoryIds: new Set([ids[5]]), maximumResultsPerQuery: 3 }).scores.has(ids[5]), true);
  database.prepare('SELECT 1').get(); // The stopped iterator releases its statement.
});

test('Chinese BM25 excludes archived and out-of-snapshot matches before spending result slots', t => {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  for (let i = 0; i < 25; i++) repository.upsertMemory({ id: `archived-${i}`, agentId: 'cn-slots',
    kind: 'event', layer: 'episodic', content: '科技馆', status: 'archived', importance: 1 });
  repository.upsertMemory({ id: 'outside', agentId: 'cn-slots', kind: 'event', layer: 'episodic', content: '科技馆', importance: 1 });
  repository.upsertMemory({ id: 'visible', agentId: 'cn-slots', kind: 'event', layer: 'episodic',
    content: '去年六月参观科技馆并参加机器人展和科普活动。' });
  for (const eligibleMemoryIds of [null, new Set(['visible'])]) {
    const result = collectBm25SeedScores({ repository, agentId: 'cn-slots', query: '科技馆',
      maximumResultsPerQuery: 1, eligibleMemoryIds });
    assert.deepEqual([...result.scores.keys()], eligibleMemoryIds ? ['visible'] : ['outside']);
    assert.equal(result.audit.rejectedWordBoundaryCount, 0);
  }
  const empty = collectBm25SeedScores({ repository, agentId: 'cn-slots', query: '科技馆', eligibleMemoryIds: new Set() });
  assert.equal(empty.scores.size, 0);
  assert.equal(empty.audit.examinedFtsMatchCount, 0);
});

test('equal BM25 scores remain equal regardless of index return order', () => {
  const rows = ['older', 'newer'].map(id => ({ id, content: 'Museum', search_rank: -2 }));
  const score = values => collectBm25SeedScores({ query: 'museum', agentId: 'ties',
    repository: { search() { return values; } },
  });
  const forward = score(rows), backward = score([...rows].reverse());
  assert.equal(forward.scores.get('older').normalizedScore, forward.scores.get('newer').normalizedScore);
  assert.deepEqual(forward.scores.get('older'), backward.scores.get('older'));
  assert.deepEqual(forward.scores.get('newer'), backward.scores.get('newer'));
});

test('configured person names in a phrase do not invalidate its matching topic words', () => {
  const query = 'Melanie pottery class';
  const result = collectBm25SeedScores({ query, agentId: 'phrase-person',
    preparedQuery: prepareLexicalQuery(query, { personNames: ['Melanie'] }),
    repository: { search() { return [{ id: 'pottery', content: query, search_rank: -2 }]; } },
  });
  assert.equal(result.scores.has('pottery'), true);
  assert.equal(result.audit.rejectedWordBoundaryCount, 0);
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-relevance-'));
  const databasePath = path.join(root, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  const repository = new MemoryRepository(database);
  t.after(async () => { database.close(); await closeRetrievalWorkers(); fs.rmSync(root, { recursive: true, force: true }); });
  return { databasePath, repository };
}

function add(repository, id, content, { kind = 'event', similarity = 0.8, ...extra } = {}) {
  const node = repository.upsertMemory({ id, agentId: 'relevance-agent', kind, layer: kind === 'utterance' ? 'evidence' : 'episodic',
    content, importance: 0.5, subjectRole: 'user', subjectKey: 'user', worldId: 'story', worldFrame: 'fictional',
    recordedAt: '2026-10-20T08:00:00Z', eventStart: '2026-10-20T08:00:00Z', metadata: { speaker: '赵齐' }, ...extra });
  if (similarity !== null) indexFixtureVector(repository, id, similarity);
  return node;
}

function indexFixtureVector(repository, memoryId, similarity) {
  repository.upsertEmbedding({ memoryId, model: 'fixture', vector: [similarity, Math.sqrt(1 - similarity ** 2)] });
}

function recall(databasePath, options = {}, text = query, extra = {}) {
  return retrieveMemories({ databasePath, agentId: 'relevance-agent', query: text, now: new Date('2026-10-25T00:00:00Z'),
    world: { id: 'story', frame: 'fictional' },
    queryPerspective: { speakerNames: ['赵齐'], addresseeNames: ['白羽岚'] }, options,
    embeddingProvider: async () => ({ model: 'fixture', vector: new Float32Array([1, 0]) }), ...extra });
}

test('BM25 keeps Chinese proper names, dates and hyphenated terms intact', () => {
  for (const [query, term] of [
    ['沈知夏以前住在哪里？', '沈知夏'], ['半坡酒馆的招牌菜是什么？', '半坡酒馆'],
    ['中央大街附近有什么书店？', '中央大街'], ['2026-07-01有什么安排？', '2026-07-01'],
    ['API 接口的 check-in 参数是什么？', 'check-in'],
  ]) assert.ok(planBm25Queries(query).some(entry => entry.text === term), query);
  const ai = lexicalScore(prepareLexicalQuery('AI research progress'), 'AI is growing fast');
  assert.equal(ai.coverage, 1 / 3);
  assert.equal(ai.shortCoverage, 1 / 3);
  const date = lexicalScore(prepareLexicalQuery('2026 budget'), '2026 plan');
  assert.equal(date.coverage, 1 / 2);
});

test('a complete short request on its own line still recalls a known field', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'full-name', '她说名字是林小北。', { kind: 'fact', layer: 'semantic', similarity: 0.45, stateFamily: 'identity',
    metadata: { stateTarget: { identityField: 'name' } } });
  assert.equal((await recall(databasePath, {}, '填表\n全名怎么写？')).candidates[0]?.memoryId, 'full-name');
  assert.equal((await recall(databasePath, {}, '那只狗的全名怎么写？')).status, 'no-match');
});

const realPersonWorld = { reality: 'real', worldId: 'home', worldFrame: 'physical' };
const storyPersonWorld = { reality: 'fictional', worldId: 'story', worldFrame: 'fictional' };

function personBinding(repository, id, actorRole, displayName, world = storyPersonWorld, actorKey = id) {
  const agentId = 'relevance-agent';
  const entity = repository.upsertEntity({ agentId, id, kind: actorRole === 'agent' ? 'agent' : 'person',
    canonicalName: displayName, metadata: { world } });
  repository.bindActorEntity({ agentId, actorRole, actorKey, entityId: entity.id, displayName });
  return entity;
}

function nameFact(repository, id, name, actorRole, actorKey, world = storyPersonWorld, identityField = 'name') {
  const agentId = 'relevance-agent';
  const content = '我的称名是 ' + name + '。';
  const source = repository.upsertSource({ agentId, ...world, sourceKind: 'transcript-message', externalId: id, content });
  const memory = add(repository, id, content, { ...world, kind: 'fact', layer: 'semantic', similarity: null, subjectRole: actorRole,
    subjectKey: actorKey, stateFamily: 'identity', representationLayer: 'reported', temporalState: 'current',
    metadata: { reportedStateDraft: { identityClaim: { identityField, valueText: name, sensitivity: 'ordinary' } } } });
  repository.linkSource(memory.id, source.id, 'reported_state_create', { authority: 'subject_firsthand' });
  return memory;
}

function referenceText(text, entity, label) {
  const at = text.indexOf(label);
  return { text, personSpans: [{ start_utf16: at, end_utf16: at + label.length, entity_id: entity.id }] };
}

test('current kinship roles resolve to their scoped entities and retain the topic admission rule', async t => {
  const { databasePath, repository } = fixture(t);
  const agentId = 'relevance-agent';
  personBinding(repository, 'holder-in-story', 'user', '赵齐', storyPersonWorld, 'user');
  personBinding(repository, 'other-in-story', 'user', '另一人', storyPersonWorld, 'a-different-person');
  const addPerson = (id, canonicalName, content, aliases = []) => {
    const entity = repository.upsertEntity({ agentId, id: 'person-' + id, kind: 'person', canonicalName, aliases, metadata: { world: storyPersonWorld } });
    add(repository, id, content, { kind: 'fact', layer: 'evidence', stateFamily: 'identity', subjectRole: 'other',
      subjectKey: 'entity:' + entity.id, reality: 'fictional', similarity: 0.44,
      metadata: { stateTarget: { identityField: 'occupation' } } });
    repository.linkMemoryEntity({ memoryId: id, entityId: entity.id });
    return entity;
  };
  const mother = addPerson('mother', '方梅', '方梅退休前是测绘工程师。', ['我妈']);
  const father = addPerson('father', '何明', '何明退休前在车站做调度员。');
  const another = addPerson('other-mother', '方梅', '另一位方梅是印刷工。');
  const role = (id, counterpart, label, subjectKey = 'user', roleCode = 'mother') => {
    const source = repository.upsertSource({ agentId, sourceKind: 'transcript-message', externalId: id,
      speaker: '赵齐', content: label, ...storyPersonWorld });
    add(repository, id, label, { kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
      representationLayer: 'reported', temporalState: 'current', subjectKey, reality: 'fictional', similarity: 0.44,
      metadata: { reportedStateDraft: { counterpart: { role: 'other', key: 'entity:' + counterpart.id, label: counterpart.canonical_name },
        relationshipView: { relationType: 'role', roleCode, expressedDirection: 'holder_to_counterpart', polarity: 'affirmed', label } } } });
    repository.linkSource(id, source.id, 'reported_state_create', { authority: 'subject_firsthand' });
  };
  role('mother-role', mother, '我妈方梅');
  role('father-role', father, '父亲', 'user', 'father');
  role('unrelated-holder-role', another, '母亲', 'a-different-person');
  const perspective = { speakerRole: 'user', speakerKey: 'user', speakerNames: ['赵齐'] };
  const lookup = (text, embeddingProvider = null) => recall(databasePath, {}, text,
    { queryPerspective: perspective, embeddingProvider });
  for (const query of ['妈退休前的职业是什么？', '我妈退休前的职业是什么？', '母亲退休前的职业是什么？']) {
    const result = await lookup(query);
    assert.deepEqual(result.trace.matchedEntityIds, [mother.id], query);
    assert.ok(result.graph.selectedMemoryIds.includes('mother'), result.context);
    assert.ok(result.seedRouting.candidates.some(item => item.memoryId === 'mother' && item.routes.some(route => route.route === 'entity')));
  }
  const both = await lookup('爸妈退休前的职业分别是什么？');
  assert.deepEqual(new Set(both.trace.matchedEntityIds), new Set([mother.id, father.id]));
  assert.ok(both.graph.selectedMemoryIds.includes('mother') && both.graph.selectedMemoryIds.includes('father'), both.context);
  const otherOwner = await lookup('我朋友的妈妈是什么职业？');
  assert.ok(!otherOwner.trace.matchedEntityIds.includes(mother.id));
  for (const provider of [null, async () => ({ model: 'fixture', vector: new Float32Array([1, 0]) })]) {
    assert.equal((await lookup('我妈喜欢什么音乐？', provider)).status, 'no-match');
  }

  role('ambiguous-role', another, '母亲');
  assert.deepEqual((await lookup('母亲退休前的职业是什么？')).trace.matchedEntityIds, []);
  repository.setMemoryDeleted({ agentId, memoryId: 'ambiguous-role' });
  assert.deepEqual((await lookup('母亲退休前的职业是什么？')).trace.matchedEntityIds, [mother.id]);
  repository.setMemoryDeleted({ agentId, memoryId: 'mother-role' });
  assert.deepEqual((await lookup('我妈退休前的职业是什么？')).trace.matchedEntityIds, []);

  const sister = addPerson('sister', '赵岚', '赵岚设计建筑。');
  ['姐姐', '用户的姐姐', '赵齐的姐姐'].map((label, i) =>
    addPerson('sister-alias-' + i, label, '她会绘制园林图纸。'));
  role('sister-role', sister, '赵岚是赵齐的姐姐（用户称「我姐」）', 'user', 'older_sister');
  assert.deepEqual(new Set((await lookup('我姐做什么工作？')).trace.matchedEntityIds),
    new Set([sister.id]));
  assert.deepEqual((await lookup('她的姐姐做什么工作？')).trace.matchedEntityIds, []);
  repository.setMemoryDeleted({ agentId, memoryId: 'sister-role' });
  assert.deepEqual((await lookup('我姐做什么工作？')).trace.matchedEntityIds, []);
});

test('an agent-held generic sister relation cannot override the user-qualified sister and her aliases', async t => {
  const { databasePath, repository } = fixture(t);
  const agentId = 'relevance-agent';
  const world = { reality: 'real', worldId: 'home', worldFrame: 'physical' };
  repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '祁野' });
  repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: agentId, displayName: '小禾' });
  const person = (id, canonicalName, aliases, content, scope = world, similarity = 0.44) => {
    const entity = repository.upsertEntity({ agentId, id: 'person-' + id, kind: 'person', canonicalName, aliases,
      metadata: { world: scope } });
    add(repository, id, content, { ...scope, kind: 'fact', layer: 'evidence', stateFamily: 'identity',
      subjectRole: 'other', subjectKey: 'entity:' + entity.id, similarity,
      metadata: { stateTarget: { identityField: 'occupation' } } });
    repository.linkMemoryEntity({ memoryId: id, entityId: entity.id });
    return entity;
  };
  const sister = person('sister-drink', '祁野的姐姐', ['姐姐', '我姐'], '美式加双份奶，吃辣就胃疼。', world, 0.48);
  const split = person('generic-sister', '姐姐', [], '姐姐喜欢奶茶和麻辣火锅。');
  const fictionalWorld = { reality: 'fictional', worldId: 'story', worldFrame: 'fictional' };
  person('fictional-sister', '祁野的姐姐', ['我姐'], '梦里的姐姐喝拿铁。', fictionalWorld);
  const addRelation = (id, role, key, counterpart = split) => {
    const source = repository.upsertSource({ agentId, sourceKind: 'transcript-message', externalId: id,
      speaker: role === 'agent' ? '小禾' : '祁野', content: '姐姐', ...world });
    add(repository, id, '姐姐', { ...world, kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
      representationLayer: 'reported', temporalState: 'current', subjectRole: role, subjectKey: key, similarity: 0.44,
      metadata: { reportedStateDraft: { counterpart: { role: 'other', key: 'entity:' + counterpart.id, label: '姐姐' },
        relationshipView: { relationType: 'role', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed', label: '姐姐' } } } });
    repository.linkSource(id, source.id, 'reported_state_create', { authority: 'subject_firsthand' });
  };
  addRelation('agent-sister-role', 'agent', agentId);
  const lookup = question => recall(databasePath, {}, question, { world: { id: 'home', frame: 'physical' },
    queryPerspective: { speakerRole: 'user', speakerKey: 'user', speakerNames: ['祁野'],
      addresseeRole: 'agent', addresseeKey: agentId, addresseeNames: ['小禾'] } });
  for (const query of ['我姐平时喝咖啡是什么口味？', '祁野的姐姐平时喝咖啡是什么口味？']) {
    const result = await lookup(query);
    assert.deepEqual(result.trace.matchedEntityIds, [], query);
    assert.ok(!result.graph.selectedMemoryIds.includes('fictional-sister'));
  }
  assert.ok((await lookup('双份奶')).graph.selectedMemoryIds.includes('sister-drink'));
  addRelation('user-sister-role', 'user', 'user', sister);
  const linked = await lookup('我姐平时喝咖啡是什么口味？');
  assert.deepEqual(linked.trace.matchedEntityIds, [sister.id]);
  assert.ok(linked.graph.selectedMemoryIds.includes('sister-drink'), linked.context);
  const candidate = linked.candidates.find(item => item.memoryId === 'sister-drink');
  assert.ok(candidate.routeMatches.some(route => route.route === 'entity'));
  repository.setMemoryDeleted({ agentId, memoryId: 'user-sister-role' });
  person('ambiguous-sister', '祁野姐姐别名本', ['祁野的姐姐', '姐姐', '我姐'], '这一位喝茶。');
  assert.deepEqual((await lookup('我姐平时喝咖啡是什么口味？')).trace.matchedEntityIds, []);
});

test('confirmed names find numbered records via actor links and update the rendered table without changing stored vectors', async t => {
  const { databasePath, repository } = fixture(t), agentId = 'relevance-agent';
  const world = { reality: 'real', worldId: 'home', worldFrame: 'physical' };
  const person = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '用户' });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'user', entityId: person.id });
  const assistant = repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: agentId, displayName: '助手' }).entity;
  const actor = { actorRole: 'user', actorKey: 'user' };
  const assist = { actorRole: 'agent', actorKey: agentId };
  for (const [id, role, scope, content] of [
    ['numbered-coffee', actor, world, 'P2 点了一杯加双份燕麦奶的咖啡。'],
    ['same-code-assistant', assist, world, 'P2 点了一杯加肉桂的咖啡。'],
    ['same-code-story', actor, { reality: 'fictional', worldId: 'story', worldFrame: 'fictional' }, 'P2 测试虚构咖啡。'],
    ['plain-coffee', actor, world, '常温咖啡已经送到。'],
  ]) {
    const value = content.startsWith('P2') && scope.reality === 'real'
      ? referenceText(content.replace('P2', '人物'), role.actorRole === 'user' ? person : assistant, '人物') : content;
    add(repository, id, value, { ...scope, subjectRole: role.actorRole, subjectKey: role.actorKey, similarity: 0.8,
      actorRoles: [{ role: 'subject', ...role }] });
  }
  const embed = () => repository.listEmbeddings(agentId, 'fixture', { memoryIds: ['numbered-coffee'], dimensions: 2 })[0];
  const expectedHash = () => prepareMemoryEmbeddingDocument(repository, repository.getMemory('numbered-coffee')).contentHash;
  repository.upsertEmbedding({ memoryId: 'numbered-coffee', model: 'fixture', vector: [0.8, 0.6], contentHash: expectedHash() });
  const vector = embed();
  const reportName = (id, name) => nameFact(repository, id, name, 'user', 'user', world);
  const lookup = (query, scope = { id: 'home', frame: 'physical' }) => recall(databasePath, {}, query,
    { world: scope, embeddingProvider: null });
  assert.ok(!(await lookup('祁野')).trace.matchedEntityIds.includes(person.id));
  reportName('name-qi', '祁野');
  const named = await lookup('祁野');
  assert.ok(named.trace.matchedEntityIds.includes(person.id));
  assert.ok(named.graph.selectedMemoryIds.includes('numbered-coffee'), named.context);
  assert.match(named.records.find(record => record.memoryId === 'numbered-coffee').text, /2026-10-20 16:00 \+08:00/u);
  const pacific = await recall(databasePath, { timeZone: 'America/Los_Angeles' }, '咖啡',
    { world: { id: 'home', frame: 'physical' }, embeddingProvider: null });
  assert.match(pacific.records.find(record => record.memoryId === 'numbered-coffee').text, /2026-10-20 01:00 -07:00/u);
  const all = await lookup('咖啡');
  assert.match(all.records.find(record => record.memoryId === 'numbered-coffee').text, /祁野 点了/u);
  assert.match(all.records.find(record => record.memoryId === 'same-code-assistant').text, /助手 点了/u);
  assert.ok(!all.records.find(record => record.memoryId === 'same-code-assistant').text.includes('祁野'));
  assert.ok(!all.records.find(record => record.memoryId === 'plain-coffee').text.includes('人物对照'));
  assert.ok(!(await lookup('咖啡', { id: 'story', frame: 'fictional' })).context.includes('祁野'));

  repository.setMemoryDeleted({ agentId, memoryId: 'name-qi' });
  reportName('name-xu', '许原');
  const updated = await lookup('咖啡');
  assert.match(updated.records.find(record => record.memoryId === 'numbered-coffee').text, /许原 点了/u);
  assert.ok(!updated.context.includes('祁野'));
  repository.setMemoryDeleted({ agentId, memoryId: 'name-xu' });
  const withdrawn = await lookup('咖啡');
  assert.match(withdrawn.records.find(record => record.memoryId === 'numbered-coffee').text, /用户 点了/u);
  assert.ok(!withdrawn.context.includes('许原'));
  assert.equal(repository.getMemory('numbered-coffee').content, '人物 点了一杯加双份燕麦奶的咖啡。');
  assert.equal(vector.content_hash, expectedHash());
  assert.deepEqual(embed(), vector);
});

test('numbered recall exposes only participant names within the requested event source scope', async t => {
  const { databasePath, repository } = fixture(t), agentId = 'relevance-agent';
  const memory = new MemoryService({ databasePath, agentId, defaults: { createPrimaryRelationship: false } });
  t.after(() => memory.close());
  const scope = (eventUpperBound, clears = []) => ({ owner: 'participant-scope', agentId, eventUpperBound, clears });
  const records = [
    { id: 'visit-event', sequence: 1, spaceId: 'visit', content: '订了一张博物馆门票。' },
    { id: 'name-event', sequence: 2, spaceId: 'identity', content: '我叫祁野。' },
  ];
  const world = { reality: 'real', worldId: 'home', worldFrame: 'physical' };
  const { events } = memory.appendEventSources({ scope: scope(2), events: records.map(({ id, sequence, spaceId, content }) => ({
    occurredAt: `2026-10-20T08:0${sequence}:00Z`, content: { text: content },
    source: { version: 1, owner: 'participant-scope', eventId: id, commitSequence: sequence, spaceId,
      eventType: 'message.created', recipientAgentId: agentId, sender: { kind: 'local-user', id: 'user' }, topology: { kind: 'space' } },
  })) });
  const actor = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '用户' }).entity;
  add(repository, 'visit', referenceText('用户订了一张博物馆门票。', actor, '用户'), { ...world, similarity: null });
  add(repository, 'name', '我叫祁野。', { ...world, kind: 'fact', layer: 'semantic', similarity: null,
    stateFamily: 'identity', representationLayer: 'reported', temporalState: 'current',
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: '祁野', sensitivity: 'ordinary' } } } });
  for (const [index, id] of ['visit', 'name'].entries()) {
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: records[index].id,
      content: records[index].content, ...world, metadata: { inputEventIds: [events[index].id] } });
    repository.linkSource(id, source.id);
  }
  const lookup = sourceScope => recall(databasePath, {}, '博物馆门票', {
    world: { id: 'home', frame: 'physical' }, embeddingProvider: null, sourceScope });
  const visible = await lookup(scope(2));
  assert.match(visible.context, /祁野订了一张/u);
  for (const hiddenScope of [scope(1), scope(2, [{ spaceId: 'identity', throughSequence: 2 }])]) {
    const hidden = await lookup(hiddenScope);
    assert.ok(hidden.graph.selectedMemoryIds.includes('visit'));
    assert.match(hidden.context, /用户订了一张/u);
    assert.doesNotMatch(hidden.context, /祁野/u);
  }
});

test('typed summary text renders a withdrawn name as a role at every retrieval outlet', async t => {
  const { databasePath, repository } = fixture(t), agentId = 'relevance-agent';
  const world = { reality: 'real', worldId: 'home', worldFrame: 'physical' };
  add(repository, 'visit-first', '上午参观博物馆。', { ...world, similarity: null });
  add(repository, 'visit-second', '中午领取博物馆门票。', { ...world, similarity: null });
  const { result_memory_id: id } = proposeMemoryStructure(repository, { agentId, kind: 'episode',
    title: '博物馆门票', content: '博物馆参观和购票经过。', memberIds: ['visit-first', 'visit-second'],
    subjectRole: 'user', subjectKey: 'user' });
  const actor = repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '用户' }).entity;
  const name = nameFact(repository, 'legacy-name', 'Lin An', 'user', 'user', world);
  const title = 'LIN AN 的博物馆门票';
  const content = 'ＬＩＮ　ＡＮ中午领了博物馆门票。Lin Anne 上午到场。';
  repository.updateStructureSummary({ agentId, memoryId: id, title: referenceText(title, actor, 'LIN AN'),
    content: referenceText(content, actor, 'ＬＩＮ　ＡＮ') });
  const hash = () => prepareMemoryEmbeddingDocument(repository, repository.getMemory(id)).contentHash;
  const originalHash = hash();
  repository.upsertEmbedding({ memoryId: id, model: 'fixture', vector: [0.8, 0.6], contentHash: originalHash });
  repository.setMemoryDeleted({ agentId, memoryId: name.id });
  for (const includeCandidateContext of [false, true]) {
    const result = await recall(databasePath, { includeCandidateContext }, '博物馆门票', {
      world: { id: 'home', frame: 'physical' }, embeddingProvider: null, anchorMemoryIds: [id] });
    const summary = result.candidates.find(candidate => candidate.memoryId === id);
    assert.equal(summary.title, '用户 的博物馆门票');
    assert.equal(summary.content, '用户中午领了博物馆门票。Lin Anne 上午到场。');
    assert.match(result.context, /用户中午领了博物馆门票/u);
    assert.doesNotMatch(JSON.stringify(result), /LIN AN|ＬＩＮ　ＡＮ/u);
    if (includeCandidateContext) assert.match(summary.recallContext, /用户中午领了博物馆门票/u);
  }
  const stored = repository.getMemory(id);
  assert.equal(stored.title, title);
  assert.equal(stored.content, content);
  assert.equal(hash(), originalHash);
  assert.equal(repository.listEmbeddings(agentId, 'fixture', { memoryIds: [id] })[0].content_hash, originalHash);
});

test('person names render on the page containing their reference', async t => {
  const { databasePath, repository } = fixture(t), agentId = 'relevance-agent';
  const world = { reality: 'real', worldId: 'home', worldFrame: 'physical' };
  const participant = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '用户' });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: 'user', entityId: participant.id });
  add(repository, 'battery-note', '相机电池充满了。', { ...world, similarity: null });
  add(repository, 'film-note', referenceText('胶片冲洗。' + '清水清洗并晾干。'.repeat(146) + '人物把底片带回家。', participant, '人物'),
    { ...world, similarity: null });
  nameFact(repository, 'name-note', '案宁', 'user', 'user', world);
  const query = (text, options) => recall(databasePath, { execution: 'inline', ...options }, text,
    { world: { id: 'home', frame: 'physical' }, embeddingProvider: null });
  assert.match((await query('相机电池')).context, /相机电池充满了/u);
  const options = { maximumContextMemories: 1, maximumContextChars: 1000, includeCandidateContext: true };
  const first = await query('胶片冲洗', options);
  const page = first.records.find(record => record.memoryId === 'film-note');
  assert.ok(page?.nextOffset);
  assert.ok(first.candidates.find(candidate => candidate.memoryId === 'film-note').content.includes('案宁'));
  assert.doesNotMatch(first.context, /案宁|人物对照/u);
  const next = await query('胶片冲洗', { ...options,
    recordOffsets: { 'film-note': { offset: page.nextOffset, textVersion: page.textVersion } } });
  assert.match(next.context, /案宁把底片/u);
  assert.ok((await query('案宁')).trace.matchedEntityIds.includes(participant.id));
});

test('kinship alias uniqueness counts only evidence in the selected source range and world', async t => {
  const { databasePath, repository } = fixture(t), agentId = 'relevance-agent';
  const service = new MemoryService({ databasePath, agentId, defaults: { createPrimaryRelationship: false } });
  t.after(() => service.close());
  const scope = (eventUpperBound, clears = []) => ({ owner: 'sister-scope', agentId, eventUpperBound, clears });
  const home = { reality: 'real', worldId: 'home', worldFrame: 'physical' };
  const story = { reality: 'fictional', worldId: 'story', worldFrame: 'fictional' };
  const data = [
    ['姐姐', 'home'], ['她喜欢喝美式咖啡。', 'home'],
    ['另一位喜欢喝茶。', 'conflict'], ['故事里的姐姐喝拿铁。', 'story'],
  ];
  const { events } = service.appendEventSources({ scope: scope(data.length), events: data.map(([text, spaceId], index) => ({
    occurredAt: `2026-10-20T08:0${index}:00Z`, content: { text },
    source: { version: 1, owner: 'sister-scope', eventId: 'sister-' + index, commitSequence: index + 1,
      spaceId, eventType: 'message.created', recipientAgentId: agentId,
      sender: { kind: 'local-user', id: 'user' }, topology: { kind: 'space' } },
  })) });
  const attach = (id, index, world) => {
    const source = repository.upsertSource({ agentId, ...world, sourceKind: 'conversation', externalId: 'sister-src-' + index,
      content: data[index][0], metadata: { inputEventIds: [events[index].id] } });
    repository.linkSource(id, source.id, 'reported_state_create', { authority: 'subject_firsthand' });
  };
  repository.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'user', displayName: '林安' });
  repository.ensureActorEntity({ agentId, actorRole: 'agent', actorKey: agentId, displayName: '助手' });
  const generic = repository.upsertEntity({ agentId, id: 'sister-generic', kind: 'person', canonicalName: '姐姐', metadata: { world: home } });
  add(repository, 'agent-sister', '姐姐', { ...home, kind: 'relationship', layer: 'relational',
    stateFamily: 'relationship', representationLayer: 'reported', temporalState: 'current', subjectRole: 'agent', subjectKey: agentId,
    similarity: null, metadata: { reportedStateDraft: { counterpart: { role: 'other', key: 'entity:' + generic.id, label: '姐姐' },
      relationshipView: { relationType: 'role', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed', label: '姐姐' } } } });
  attach('agent-sister', 0, home);
  for (const [id, name, aliases, index, world] of [
    ['qualified-sister', '林安的姐姐', ['我姐'], 1, home],
    ['different-person', '另一位', ['林安的姐姐'], 2, home],
    ['different-world', '故事人物', ['林安的姐姐'], 3, story],
  ]) {
    const entity = repository.upsertEntity({ agentId, id, kind: 'person', canonicalName: name, aliases, metadata: { world } });
    const memoryId = 'sister-note-' + index;
    add(repository, memoryId, data[index][0], { ...world, subjectRole: 'other', subjectKey: 'entity:' + id, similarity: null });
    attach(memoryId, index, world);
    repository.linkMemoryEntity({ memoryId, entityId: entity.id });
    if (world === home) {
      const roleId = 'user-sister-role-' + index;
      add(repository, roleId, '这是我的姐姐。', { ...world, kind: 'relationship', layer: 'relational',
        stateFamily: 'relationship', representationLayer: 'reported', temporalState: 'current', similarity: null,
        metadata: { reportedStateDraft: { counterpart: { role: 'other', key: 'entity:' + id, label: '姐姐' },
          relationshipView: { relationType: 'role', roleCode: 'older_sister', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' } } } });
      attach(roleId, index, world);
    }
  }
  const lookup = sourceScope => recall(databasePath, { allowCrossWorld: true }, '我姐平时喝什么咖啡？', {
    world: { allowCrossWorld: true }, sourceScope, embeddingProvider: null,
    queryPerspective: { speakerRole: 'user', speakerKey: 'user', speakerNames: ['林安'],
      addresseeRole: 'agent', addresseeKey: agentId },
  });
  assert.deepEqual((await lookup(scope(2))).trace.matchedEntityIds, ['qualified-sister']);
  assert.deepEqual((await lookup(scope(3))).trace.matchedEntityIds, []);
  const cleared = [{ spaceId: 'conflict', throughSequence: 3 }];
  assert.deepEqual((await lookup(scope(4, cleared))).trace.matchedEntityIds, ['qualified-sister']);
  repository.setMemoryDeleted({ agentId, memoryId: 'user-sister-role-2' });
  assert.deepEqual((await lookup(scope(4))).trace.matchedEntityIds, ['qualified-sister']);
});

test('a named participant keeps their reported alias for a historical full-sentence relationship', async t => {
  const { databasePath, repository } = fixture(t);
  const agentId = 'relevance-agent', userKey = 'user';
  const world = { reality: 'real', worldId: 'primary', worldFrame: 'physical' };
  const user = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '江岑' });
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: userKey, entityId: user.id });
  const mother = repository.upsertEntity({ agentId, kind: 'person', canonicalName: '陈慧' });
  nameFact(repository, 'reported-alias', '小北', 'user', userKey, world, 'alias');
  const claim = '陈慧是小北的母亲';
  add(repository, 'legacy-mother', claim, { kind: 'relationship', layer: 'relational', subjectRole: 'user', subjectKey: userKey,
    stateFamily: 'relationship', representationLayer: 'reported', temporalState: 'current', ...world,
    metadata: { reportedStateDraft: { counterpart: { role: 'other', key: 'entity:' + mother.id, label: mother.canonical_name },
      relationshipView: { relationType: 'role', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed', label: claim, roleCode: 'mother' } } } });
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'mother', content: claim });
  repository.linkSource('legacy-mother', source.id, 'reported_state_create', { authority: 'subject_firsthand' });
  add(repository, 'mother-checkup', '陈慧前几天在市二院体检，昨天做了肺部复查。', {
    kind: 'fact', layer: 'evidence', subjectRole: 'other', subjectKey: 'entity:' + mother.id, ...world });
  repository.linkMemoryEntity({ memoryId: 'mother-checkup', entityId: mother.id });
  const search = () => retrieveMemories({ databasePath, agentId, query: '小北的妈妈 复查',
    queryPerspective: { speakerRole: 'agent', speakerKey: agentId, addresseeRole: 'user', addresseeKey: userKey, addresseeNames: ['江岑'] },
    options: { execution: 'inline' } });
  const result = await search();
  assert.ok(result.trace.matchedEntityIds.includes(mother.id));
  assert.ok(result.graph.selectedMemoryIds.includes('mother-checkup'));
  repository.setMemoryDeleted({ agentId, memoryId: 'reported-alias' });
  assert.ok(!(await search()).trace.matchedEntityIds.includes(mother.id));
});

test('host assistant queries resolve named and unambiguous kinship to the right holder', async t => {
  const { databasePath, repository } = fixture(t);
  const agentId = 'relevance-agent';
  const memory = new MemoryService({ databasePath, agentId, defaults: { userName: 'User', memoryOwner: 'Suzu',
    primaryUserId: 'user', companionId: agentId, createPrimaryRelationship: false } });
  t.after(() => memory.close());
  const user = personBinding(repository, 'main-user', 'user', 'User', storyPersonWorld, 'user');
  personBinding(repository, 'story-agent', 'agent', 'Suzu', storyPersonWorld, agentId);
  nameFact(repository, 'name-zh', '秦渡', 'user', 'user', storyPersonWorld, 'alias');
  nameFact(repository, 'name-en', 'Alice', 'user', 'user', storyPersonWorld, 'alias');
  const person = (id, name) => repository.upsertEntity({ agentId, id: 'person-' + id, kind: 'person',
    canonicalName: name, metadata: { world: storyPersonWorld } });
  const mother = person('mother', '陈慧'), father = person('father', '周刚'), agentMother = person('agent-mother', '明琴');
  function fact(id, subject, content) {
    add(repository, id, content, { kind: 'fact', layer: 'evidence', reality: 'fictional', subjectRole: 'other',
      subjectKey: 'entity:' + subject.id, similarity: 0.44 });
    repository.linkMemoryEntity({ memoryId: id, entityId: subject.id });
  }
  function role(id, parent, label, holderRole, holderKey) {
    const source = repository.upsertSource({ agentId, sourceKind: 'transcript-message', externalId: id,
      content: parent.canonical_name + '是我的' + label + '。', ...storyPersonWorld });
    add(repository, id, source.content, { kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
      representationLayer: 'reported', temporalState: 'current', reality: 'fictional', subjectRole: holderRole,
      subjectKey: holderKey, similarity: 0.44,
      metadata: { reportedStateDraft: { counterpart: { role: 'other', key: 'entity:' + parent.id, label: parent.canonical_name },
        relationshipView: { relationType: 'role', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed', label } } } });
    repository.linkSource(id, source.id, 'reported_state_create', { authority: 'subject_firsthand' });
  }
  role('mother-role', mother, '母亲', 'user', 'user');
  role('father-role', father, '父亲', 'user', 'user');
  fact('followup', mother, '陈慧前几天在社区医院体检，昨天做了肺部复查。');
  fact('checkup', mother, 'Chen Hui completed her follow-up checkup at the hospital.');
  fact('mother-work', mother, '陈慧退休前的职业是测绘工程师。');
  fact('father-work', father, '周刚退休前在车站当调度员。');
  const queryPerspective = { speakerRole: 'agent', speakerKey: agentId, addresseeRole: 'user', addresseeKey: 'user' };
  const lookup = (query, embeddingProvider = null) => memory.search(query, { persistTrace: false, queryPerspective,
    options: { execution: 'inline' }, world: { id: 'story', frame: 'fictional' }, embeddingProvider });
  for (const [query, expected] of [
    ['User的妈妈 复查', 'followup'], ['秦渡的妈妈 职业', 'mother-work'], ['妈妈 体检', 'followup'],
    ['Alice’s mother checkup', 'checkup'], ['你妈妈 复查', 'followup'],
  ]) {
    const result = await lookup(query);
    assert.deepEqual(result.trace.matchedEntityIds, [mother.id], query);
    assert.ok(result.graph.selectedMemoryIds.includes(expected), query + '\n' + result.context);
  }
  const parents = await lookup('爸妈退休前');
  assert.deepEqual(new Set(parents.trace.matchedEntityIds), new Set([father.id, mother.id]));
  assert.ok(parents.graph.selectedMemoryIds.includes('mother-work') && parents.graph.selectedMemoryIds.includes('father-work'), parents.context);
  for (const provider of [null, async () => ({ model: 'fixture', vector: new Float32Array([1, 0]) })]) {
    for (const query of ['我妈喜欢什么音乐？', 'User的妈妈 喜欢什么音乐？']) assert.equal((await lookup(query, provider)).status, 'no-match');
  }

  role('agent-mother-role', agentMother, '母亲', 'agent', agentId);
  fact('agent-mother-health', agentMother, '明琴昨天在另一家医院复查。');
  assert.deepEqual((await lookup('妈妈复查')).trace.matchedEntityIds, []);
  assert.deepEqual((await lookup('爸妈退休前')).trace.matchedEntityIds, []);
  assert.deepEqual((await lookup('我妈 复查')).trace.matchedEntityIds, [agentMother.id]);
  assert.deepEqual((await lookup('你妈妈 复查')).trace.matchedEntityIds, [mother.id]);
  assert.deepEqual((await lookup('User的妈妈 复查')).trace.matchedEntityIds, [mother.id]);
  assert.deepEqual((await lookup('他的妈妈 复查')).trace.matchedEntityIds, []);
  const namesake = person('other-user', '秦渡');
  repository.bindActorEntity({ agentId, actorRole: 'other', actorKey: 'entity:' + namesake.id, entityId: namesake.id });
  nameFact(repository, 'namesake-name', '秦渡', 'other', 'entity:' + namesake.id);
  role('other-user-mother-role', agentMother, '母亲', 'other', 'entity:' + namesake.id);
  const ambiguous = await lookup('秦渡的妈妈 职业');
  assert.ok(ambiguous.trace.matchedEntityIds.every(id => id !== mother.id && id !== agentMother.id));
});

test('relationship dimensions provide their own text index terms', async t => {
  const { databasePath, repository } = fixture(t);
  for (const [id, content] of [['naming', '以后叫我阿简。'], ['boundary', '箱子那件事只在咱俩之间。']]) {
    add(repository, id, content, { kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
      representationLayer: 'reported', metadata: { reportedStateDraft: { relationshipView: { relationType: id } } } });
  }
  for (const [id, query] of [['naming', '改口称呼'], ['boundary', '保密边界']]) {
    const result = await recall(databasePath, {}, query, { embeddingProvider: null });
    assert.equal(result.status, 'ready', query);
    assert.deepEqual(result.graph.selectedMemoryIds, [id]);
    assert.ok(result.seedRouting.candidates[0].routes.some(route => route.route === 'bm25'));
  }
});

test('retrieval uses an existing vector from a different document template', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'legacy-vector', 'The key is under the blue flowerpot.');
  repository.upsertEmbedding({ memoryId: 'legacy-vector', model: 'fixture',
    vector: [1, 0], contentHash: 'legacy-template-hash' });
  const result = await recall(databasePath, {}, 'Where is the spare key hidden?');
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.graph.selectedMemoryIds, ['legacy-vector']);
  assert.ok(result.seedRouting.candidates[0].routes.some(route => route.route === 'vector' && route.strength === 'strong'));
});

test('isolated common short words and weak vectors cannot answer unrelated questions', async t => {
  const { databasePath, repository } = fixture(t);
  repository.transaction(() => {
    for (let index = 0; index < 64; index++) add(repository, 'background-'+index,
      '散步经过卖菜的街道，顺便把纸箱带去回收。', { similarity: 0.44 });
    add(repository, 'likes', '李四很喜欢到公园里写生。', { similarity: 0.44 });
    add(repository, 'friend', '老朋友王五搬到成都。', { similarity: 0.44 });
    add(repository, 'age', '赵齐今年二十八岁。', { kind: 'fact', layer: 'semantic', similarity: 0.44,
      stateFamily: 'identity', metadata: { stateTarget: { identityField: 'age' } } });
    add(repository, 'work', '张三在建筑事务所上班。', { similarity: 0.44 });
    add(repository, 'today', '今天寄出了续租合同。', { similarity: 0.44 });
    const person = repository.upsertEntity({ agentId: 'relevance-agent', kind: 'person', canonicalName: '张三' });
    repository.linkMemoryEntity({ memoryId: 'work', entityId: person.id });
  });
  for (const distribution of ['flat', 'one lower background', 'spread', 'weak plateau']) {
    if (distribution === 'one lower background') add(repository, 'rain', '夜里下过一场小雨。', { similarity: 0.12 });
    if (distribution === 'spread' || distribution === 'weak plateau') {
      for (let i = 0; i < 64; i++) indexFixtureVector(repository, 'background-' + i,
        distribution === 'spread' ? 0.10 + 0.34 * i / 63 : 0.12);
    }
    for (const text of ['这只狗多大？', '我朋友的新手机是什么牌子？', '张三喜欢什么？',
      '今天喜欢什么音乐？', '今天。喜欢什么音乐？', '那只狗的全名怎么写？',
      '张三的手机是什么牌子？', '赵齐的雇主叫什么？', '你的车牌号是多少？']) {
      for (const extra of distribution === 'flat' ? [{}, { embeddingProvider: null }] : [{}]) {
        const result = await recall(databasePath, {}, text, extra);
        assert.equal(result.status, 'no-match', [distribution, text].join(' / '));
        assert.deepEqual(result.records, []);
        assert.deepEqual(result.trace.selectedIds, []);
      }
    }
  }
});

test('a specific two-character indexed term and a supporting vector can jointly admit a record', async t => {
  const { databasePath, repository } = fixture(t);
  for (let i = 0; i < 32; i++) add(repository, 'background-' + i, '水库旁边建了一座观景亭。', { similarity: 0.12 });
  add(repository, 'migration', '研究员长期监测鱼群的洄游。', { similarity: 0.45 });
  const query = '关于洄游和栖息地，调查数据在哪里？';
  const plain = await recall(databasePath, {}, query, { embeddingProvider: null });
  assert.equal(plain.status, 'no-match');
  const result = await recall(databasePath, {}, query);
  assert.deepEqual(result.records.map(record => record.memoryId), ['migration']);
  assert.equal(result.seedRouting.candidates[0].admission, 'corroborated');
});

test('a high-IDF short word still needs a qualifying BM25 score with a marginal vector', () => {
  const nodes = [{ id: 'hit', content: '鱼群沿河洄游。' }, { id: 'other', content: '屋顶换了新瓦。' }]
    .map(node => ({ ...node, kind: 'event', title: '', status: 'active', importance: 0.5 }));
  const retrieve = score => buildOrdinarySeedCandidates({ nodes, query: '关于洄游和栖息地，调查数据在哪里？',
    options: DEFAULT_RETRIEVAL_OPTIONS, vectorScores: new Map([['hit', 0.44], ['other', 0.12]]),
    bm25Scores: new Map([['hit', { shortOnly: true, normalizedScore: score, bestSearchRank: 0,
      hits: [{ query: '洄游', source: 'short-term', specificity: 0.9 }] }]]) });
  assert.deepEqual(retrieve(0.3), []);
  assert.deepEqual(retrieve(0.6).map(item => item.node.id), ['hit']);
});

test('one indexed record can corroborate a short topic with its vector', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'migration', '研究员长期监测鱼群的洄游。', { similarity: 0.45 });
  const result = await recall(databasePath, {}, '关于洄游和栖息地，调查数据在哪里？');
  assert.deepEqual(result.records.map(record => record.memoryId), ['migration']);
  assert.equal(result.seedRouting.candidates[0].admission, 'corroborated');
});

test('a third party can supply topical evidence in a corpus entirely about that person', async t => {
  const { databasePath, repository } = fixture(t);
  const person = personBinding(repository, 'person-a-mei', 'other', '阿梅', storyPersonWorld, 'entity:person-a-mei');
  nameFact(repository, 'a-mei-name', '阿梅', 'other', 'entity:person-a-mei');
  for (const [id, content, similarity] of [['job', '阿梅在城南做包装设计。', 0.47], ['visit', '阿梅顺路来坐了会儿。', 0.15]]) {
    add(repository, id, content, { ...storyPersonWorld, similarity });
    repository.linkMemoryEntity({ memoryId: id, entityId: person.id });
  }
  const result = await recall(databasePath, {}, '我在核对联系人备注：之前说阿梅是做哪一行的？');
  assert.deepEqual(result.records.map(record => record.memoryId), ['job']);
  assert.ok(result.candidates[0].routeMatches.find(route => route.route === 'entity').contribution > 0);
});

test('unstated subjects in mixed-pronoun questions do not produce a speaker ranking adjustment', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'user-birthday', '生日是四月十二日。', { kind: 'fact', subjectRole: 'user', subjectKey: 'user' });
  add(repository, 'agent-birthday', '生日是八月十六日。', { kind: 'fact', subjectRole: 'agent', subjectKey: 'relevance-agent' });
  for (const query of ['你还记得我的生日吗？', '我帮他买的生日礼物是什么？']) {
    const plain = await recall(databasePath, {}, query, { queryPerspective: {} });
    const attributed = await recall(databasePath, {}, query, {
      queryPerspective: { speakerRole: 'user', speakerKey: 'user', addresseeRole: 'agent', addresseeKey: 'relevance-agent' },
    });
    const rank = result => result.candidates.map(({ memoryId, score, routeMatches }) => ({ memoryId, score, routeMatches }));
    assert.equal(plain.candidates.length, 2);
    assert.deepEqual(rank(attributed), rank(plain));
  }
});

for (const language of [
  { name: 'English', person: 'Avery', query: 'Which musical artists has Avery seen?',
    concert: 'Avery attended a Theo Reed concert.', unrelated: 'Avery paints landscapes.',
    quote: 'It was Theo Reed. His songs were amazing.', organization: 'Harbor Music',
    topicalQuery: 'Which musical artists has Avery seen at Harbor Music?' },
  { name: 'Chinese', person: '小禾', query: '小禾看过哪些歌手的演出？',
    concert: '小禾去看了林舟的演唱会。', unrelated: '小禾经常画山水画。',
    quote: '唱歌的是林舟，歌声很棒。', organization: '海湾音乐节',
    topicalQuery: '小禾在海湾音乐节看过哪些歌手？' },
]) {
  for (const actorRole of ['user', 'agent']) {
    test(`person entity lookup is neutral to topic ranking for ${actorRole}: ${language.name}`, async t => {
      const { databasePath, repository } = fixture(t);
      const actorKey = actorRole === 'agent' ? 'relevance-agent' : 'user';
      personBinding(repository, 'story-' + actorRole, actorRole, language.person, storyPersonWorld, actorKey);
      for (const [id, content, kind] of [
        ['concert', language.concert, 'event'], ['unrelated', language.unrelated, 'event'],
        ['quote', language.quote, 'utterance'],
      ]) add(repository, id, content, { ...storyPersonWorld, kind, subjectRole: actorRole, subjectKey: actorKey });

      add(repository, 'weather', '山里正在下雨。', { subjectRole: 'world', subjectKey: '', similarity: 0.12 });
      const result = await recall(databasePath, {}, language.query);
      const withoutName = await recall(databasePath, {}, language.query.replace(language.person, ''));
      assert.equal(result.matchedEntities.length, 1);
      assert.equal(result.matchedEntities[0].kind, actorRole === 'agent' ? 'agent' : 'person');
      for (const id of ['concert', 'unrelated', 'quote']) {
        const candidate = result.candidates.find(value => value.memoryId === id);
        assert.ok(candidate, `${id} remains eligible through identity lookup`);
        const entity = candidate.routeMatches.find(route => route.route === 'entity');
        assert.ok(entity);
        assert.equal(entity.contribution, 0);
        assert.equal(candidate.score, withoutName.candidates.find(value => value.memoryId === id).score,
          `${id} must not gain topical credit from the actor name`);
        assert.equal(candidate.lexicalOverlap,
          withoutName.candidates.find(value => value.memoryId === id).lexicalOverlap);
      }

      const organization = repository.upsertEntity({ agentId: 'relevance-agent', kind: 'organization',
        canonicalName: language.organization });
      repository.linkMemoryEntity({ memoryId: 'concert', entityId: organization.id, role: 'participant' });
      const topical = await recall(databasePath, {}, language.topicalQuery);
      assert.ok(topical.candidates.find(value => value.memoryId === 'concert').score
        > result.candidates.find(value => value.memoryId === 'concert').score);
      assert.equal(topical.candidates.find(value => value.memoryId === 'unrelated').score,
        result.candidates.find(value => value.memoryId === 'unrelated').score);
    });
  }
}

for (const language of [
  { name: 'English', query: 'When did Avery attend a workshop about ceramics?',
    direct: 'Avery attended the ceramics workshop on Saturday.', broad: 'Avery enjoys ceramics and buys handmade bowls.',
    specificConcept: 'ceramics workshop', broadConcept: 'ceramics',
    labelQuery: 'animal shelter', label: 'volunteering at an animal shelter', alias: 'pet rescue',
    implicit: 'Avery helped there every Sunday.' },
  { name: 'Chinese', query: '小禾什么时候上的陶艺课？',
    direct: '小禾周六参加了陶艺课程。', broad: '小禾喜欢陶艺，还买了许多手工碗。',
    specificConcept: '陶艺课程', broadConcept: '陶艺',
    labelQuery: '烹饪', label: '家常烹饪', alias: '做饭', implicit: '小禾每周末都会参加那项活动。' },
]) {
  test(`optional concept annotations do not displace the more relevant fact: ${language.name}`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'direct', language.direct, { similarity: 0.82 });
    add(repository, 'broad', language.broad, { similarity: 0.68 });
    const before = await recall(databasePath, { maximumContextMemories: 1 }, language.query);
    for (const [memoryId, name] of [['direct', language.specificConcept], ['broad', language.broadConcept]]) {
      const entity = repository.upsertEntity({ agentId: 'relevance-agent', kind: 'concept', canonicalName: name });
      repository.linkMemoryEntity({ memoryId, entityId: entity.id });
    }
    const result = await recall(databasePath, { maximumContextMemories: 1 }, language.query);
    assert.deepEqual(result.records.map(record => record.memoryId), ['direct']);
    for (const candidate of result.candidates) {
      assert.equal(candidate.score, before.candidates.find(previous => previous.memoryId === candidate.memoryId).score,
        'a concept already stated in the record adds no independent ranking evidence');
    }
  });

  test(`concept names and aliases recall implicit records through indexed and short-term text matching: ${language.name}`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'implicit', language.implicit, { similarity: 0.1 });
    const concept = repository.upsertEntity({ agentId: 'relevance-agent', kind: 'concept', canonicalName: language.label, aliases: [language.alias] });
    repository.linkMemoryEntity({ memoryId: 'implicit', entityId: concept.id });
    for (const query of [language.labelQuery, language.alias]) {
      const result = await recall(databasePath, { maximumContextMemories: 1, sqlPrefilterThreshold: 1 }, query);
      assert.deepEqual(result.records.map(record => record.memoryId), ['implicit']);
      assert.equal(repository.getMemory('implicit').content, language.implicit);
      assert.ok(result.candidates[0].routeMatches.some(route => ['lexical', 'bm25'].includes(route.route) && route.contribution > 0));
      assert.equal(result.candidates[0].routeMatches.find(route => route.route === 'entity')?.contribution || 0, 0);
    }
  });
}

for (const language of [
  { name: 'English', person: 'Paris', alias: 'Paris Reed', cityAlias: 'City of Paris', query: 'What did Paris paint?',
    aliasQuery: 'What did Paris Reed paint?', cityQuery: 'What is in the City of Paris?',
    direct: 'Paris painted a watercolour seascape.', city: 'Paris has art shops and famous galleries.' },
  { name: 'Chinese', person: '长安', alias: '画家长安', cityAlias: '长安城', query: '长安画了什么？',
    aliasQuery: '画家长安画了什么？', cityQuery: '长安城有什么？',
    direct: '长安昨天画了一幅海景水彩画。', city: '长安有很多美术馆和画廊。' },
]) {
  test(`a homonymous place cannot displace a person's direct fact, while unique aliases still resolve: ${language.name}`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'person-fact', language.direct, { ...storyPersonWorld, similarity: 0.8 });
    add(repository, 'city-fact', language.city, { ...storyPersonWorld, similarity: 0.7 });
    for (const [memoryId, kind, alias] of [['person-fact', 'person', language.alias], ['city-fact', 'place', language.cityAlias]]) {
      const entity = repository.upsertEntity({ agentId: 'relevance-agent', kind, canonicalName: language.person, aliases: [alias] });
      repository.linkMemoryEntity({ memoryId, entityId: entity.id });
      if (kind === 'person') {
        repository.upsertEntity({ agentId: 'relevance-agent', id: entity.id, kind, canonicalName: language.person,
          metadata: { world: storyPersonWorld } });
        const actorKey = 'entity:' + entity.id;
        repository.bindActorEntity({ agentId: 'relevance-agent', actorRole: 'other', actorKey, entityId: entity.id });
        nameFact(repository, 'person-name', language.person, 'other', actorKey);
        nameFact(repository, 'person-alias', language.alias, 'other', actorKey, storyPersonWorld, 'alias');
      }
    }
    const ambiguous = await recall(databasePath, { maximumContextMemories: 1 }, language.query);
    assert.deepEqual(ambiguous.records.map(record => record.memoryId), ['person-fact']);
    assert.equal(ambiguous.matchedEntities.length, 2, 'both identities remain available as candidates');
    assert.ok(ambiguous.candidates.every(candidate => candidate.routeMatches.find(route => route.route === 'entity').contribution === 0));
    const namedPerson = await recall(databasePath, { maximumContextMemories: 1 }, language.aliasQuery);
    assert.deepEqual(namedPerson.records.map(record => record.memoryId), ['person-fact']);
    assert.equal(namedPerson.candidates.find(candidate => candidate.memoryId === 'city-fact').routeMatches
      .find(route => route.route === 'entity').contribution, 0, 'a short name inside the full name is not a resolved city');
    const namedPlace = await recall(databasePath, { maximumContextMemories: 1 }, language.cityQuery);
    assert.deepEqual(namedPlace.records.map(record => record.memoryId), ['city-fact']);
    assert.ok(namedPlace.candidates.find(candidate => candidate.memoryId === 'city-fact').routeMatches
      .some(route => route.route === 'entity' && route.contribution > 0), 'a unique place alias retains identity evidence');
  });
}

test('distinct works sharing a title keep both candidates and resolve a longer unique title', async t => {
  const { databasePath, repository } = fixture(t);
  for (const [id, content, alias] of [['portrait', 'The portrait uses blue and gold.', 'Dawn Portrait'],
    ['landscape', 'The landscape uses green and grey.', 'Dawn Landscape']]) {
    add(repository, id, content);
    const entity = repository.upsertEntity({ agentId: 'relevance-agent', kind: 'work', canonicalName: 'Dawn', aliases: [alias] });
    repository.linkMemoryEntity({ memoryId: id, entityId: entity.id });
  }
  const ambiguous = await recall(databasePath, { maximumContextMemories: 2 }, 'What colors are in Dawn?');
  assert.deepEqual(new Set(ambiguous.records.map(record => record.memoryId)), new Set(['portrait', 'landscape']));
  assert.ok(ambiguous.candidates.every(candidate => candidate.routeMatches.find(route => route.route === 'entity').contribution === 0));
  const resolved = await recall(databasePath, { maximumContextMemories: 1 }, 'What colors are in Dawn Portrait?');
  assert.deepEqual(resolved.records.map(record => record.memoryId), ['portrait']);
  assert.ok(resolved.candidates.find(candidate => candidate.memoryId === 'portrait').routeMatches
    .some(route => route.route === 'entity' && route.contribution > 0));
  assert.equal(resolved.candidates.find(candidate => candidate.memoryId === 'landscape').routeMatches
    .find(route => route.route === 'entity').contribution, 0);
});

for (const kind of ['event', 'utterance']) {
  test(`ordinary matching can fill its shared budget with five ${kind} records`, async t => {
    const { databasePath, repository } = fixture(t);
    for (let index = 0; index < 6; index++) {
      add(repository, `rank-${index}`, `量子航海记录，独立片段${index}。`, {
        kind, similarity: 1 - index * 0.06, importance: 1 - index * 0.05,
      });
    }
    const expansions = [];
    const expand = MemoryRepository.prototype.expand;
    MemoryRepository.prototype.expand = function (agentId, ids, options) {
      const result = expand.call(this, agentId, ids, options);
      expansions.push({ ids, depth: options.maxDepth, maximum: options.maxNodes, returned: result.nodes.length });
      return result;
    };
    let result;
    try { result = await recall(databasePath, { maximumContextMemories: 5, maximumContextChars: 2000 }, '量子航海记录'); }
    finally { MemoryRepository.prototype.expand = expand; }
    assert.equal(result.graph.selectedMemoryIds[0], 'rank-0');
    assert.deepEqual(new Set(result.graph.selectedMemoryIds), new Set(['rank-0', 'rank-1', 'rank-2', 'rank-3', 'rank-4']));
    for (let index = 0; index < 5; index++) assert.ok(result.context.includes(`独立片段${index}`));
    assert.ok(!result.context.includes('独立片段5'));
    assert.equal(new Set(result.graph.selectedMemoryIds).size, 5);
    assert.ok(result.context.length <= 2000);
    assert.ok(expansions.length <= 4);
    assert.ok(expansions.every(value => value.depth <= 1 && value.maximum <= 20 && value.returned <= 20));
    assert.equal(new Set(expansions.flatMap(value => value.ids)).size, expansions.length);
    if (kind === 'event') assert.equal(expansions.length, 0);
  });
}

test('ordinary mixed records share relevance and novelty selection without a category reservation', async t => {
  const { databasePath, repository } = fixture(t);
  for (const [index, kind] of ['utterance', 'event', 'utterance', 'fact', 'event', 'utterance'].entries()) {
    add(repository, `mixed-${index}`, `量子航海记录，资料编号${index}。`, {
      kind, similarity: 1 - index * 0.06, importance: 1 - index * 0.05,
    });
  }
  const result = await recall(databasePath, { maximumContextMemories: 4, maximumContextChars: 2000 }, '量子航海记录');
  assert.equal(result.graph.selectedMemoryIds[0], 'mixed-0');
  assert.deepEqual(new Set(result.graph.selectedMemoryIds), new Set(['mixed-0', 'mixed-1', 'mixed-2', 'mixed-3']));
  assert.ok(!result.context.includes('资料编号4'));
  for (let index = 0; index < 4; index++) assert.equal(result.context.split(`资料编号${index}`).length - 1, 1);
});

test('a nearby answer consumes the same total context budget as ranked memories', async t => {
  const { databasePath, repository } = fixture(t);
  const text = '量子航海记录里的帆船叫什么名字？';
  add(repository, 'question', text, { kind: 'utterance', similarity: null, importance: 1 });
  add(repository, 'reply', '叫逐浪号。', { kind: 'utterance', similarity: null,
    subjectRole: 'agent', subjectKey: 'relevance-agent', eventStart: '2026-10-20T08:00:01Z' });
  add(repository, 'other', '量子航海记录里还讲了帆船的名字。', { similarity: 0.8, importance: 0.1 });
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'question', toMemoryId: 'reply',
    relation: 'followed_by', weight: 1, confidence: 1 });
  indexFixtureVector(repository, 'question', 1);
  indexFixtureVector(repository, 'reply', 0.1);
  const result = await recall(databasePath, { maximumContextMemories: 2 }, text);
  assert.deepEqual(result.graph.selectedMemoryIds, ['question', 'reply']);
  assert.ok(result.context.includes('叫逐浪号'));
  assert.ok(!result.context.includes('里还讲了'));
  assert.equal(result.context.split('叫逐浪号').length - 1, 1);
  const single = await recall(databasePath, { maximumContextMemories: 1 }, text);
  assert.deepEqual(single.graph.selectedMemoryIds, ['reply']);
  assert.ok(single.context.includes('叫逐浪号'));
});

test('independently matched vector evidence needs no lexical overlap with the question', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'question', '量子航海记录里问起了帆船名字。', { similarity: 1, importance: 1 });
  add(repository, 'answer', '逐浪号。', { kind: 'utterance', similarity: 0.99, importance: 0.9 });
  const result = await recall(databasePath, { maximumContextMemories: 2 }, '量子航海记录里的帆船叫什么？');
  assert.ok(result.graph.selectedMemoryIds.includes('answer'));
  assert.ok(result.context.includes('逐浪号'));
});

test('ranked quotes and their nearby reply preserve world and agent boundaries', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'office', '赵齐为了不让白羽岚伤心，说自己是军人。', { importance: 1, similarity: 1 });
  add(repository, 'address', '你可以称呼我为sensei。', { kind: 'utterance', similarity: null, importance: 0.1 });
  add(repository, 'reply', '好的，sensei。', { kind: 'utterance', similarity: null, subjectRole: 'agent', subjectKey: 'relevance-agent',
    eventStart: '2026-10-20T08:00:01Z', metadata: { speaker: '白羽岚' } });
  add(repository, 'garden', '赵齐和白羽岚在院子吃饭。', { similarity: 0.95 });
  add(repository, 'other-world', '你可以称呼我为FORBIDDEN_WORLD。', { kind: 'utterance', similarity: 1, worldId: 'other-story' });
  add(repository, 'other-agent', '你可以称呼我为FORBIDDEN_AGENT。', { kind: 'utterance', similarity: 1, agentId: 'other-agent' });
  const person = repository.upsertEntity({ agentId: 'relevance-agent', kind: 'person', canonicalName: '赵齐' });
  for (const id of ['office', 'address', 'garden']) repository.linkMemoryEntity({ memoryId: id, entityId: person.id, role: 'participant' });
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'address', toMemoryId: 'reply', relation: 'followed_by', weight: 1, confidence: 1 });
  indexFixtureVector(repository, 'address', 0.5);
  indexFixtureVector(repository, 'reply', 0.5);
  const expansions = [];
  const expand = MemoryRepository.prototype.expand;
  MemoryRepository.prototype.expand = function (agentId, ids, options) {
    expansions.push({ ids, maxNodes: options.maxNodes });
    return expand.call(this, agentId, ids, options);
  };
  let result;
  try { result = await recall(databasePath); }
  finally { MemoryRepository.prototype.expand = expand; }
  assert.ok(expansions.length <= 2);
  assert.equal(expansions.filter(value => value.ids.includes('address')).length, 0,
    'A self-contained statement does not require reading its adjacent acknowledgement.');
  assert.ok(expansions.every(value => value.maxNodes <= 100));
  assert.equal(result.status, 'ready');
  assert.equal(result.seedRouting.primaryMemoryId, 'office');
  assert.match(result.context, /赵齐：你可以称呼我为sensei/u);
  assert.match(result.context, /白羽岚：好的，sensei/u);
  assert.doesNotMatch(result.context, /FORBIDDEN/u);
  assert.ok(result.candidates.find(value => value.memoryId === 'garden').score
    > result.candidates.find(value => value.memoryId === 'address').score);
  assert.match(result.context, /院子吃饭/u);
  assert.ok(result.graph.selectedMemoryIds.includes('address'));
  assert.equal(result.graph.paths.some(value => value.memoryId === 'address'), false);
  assert.deepEqual(result.graph.convergedSeeds.connections, []);
  assert.equal(new Set(result.graph.evidenceMemoryIds).size, result.graph.evidenceMemoryIds.length);
  assert.ok(result.graph.evidenceMemoryIds.length <= 2);
  assert.equal((result.context.match(/你可以称呼我为sensei/gu) || []).length, 1);
});

for (const scenario of [
  {
    name: 'the answer to an already recalled question',
    query: '小宁喜欢什么性别的小孩？ A 儿子 B 女儿 C 双胞胎 D 不喜欢小孩',
    primary: '你喜欢儿子还是女儿呢', primaryKind: 'utterance',
    answer: '谈到孩子时，双方明确说喜欢女儿。', answerKind: 'event',
  },
  {
    name: 'a negative reply sharing words with the preceding positive preference',
    query: '微符不喜欢看什么类型的书？ A 小说 B 历史和科学书籍 C 漫画 D 传记',
    primary: '我喜欢阅读，尤其是关于历史和科学的书籍。', primaryKind: 'utterance',
    answer: '我跟你相反，不喜欢看有关这些看了会想睡觉的书', answerKind: 'utterance',
  },
  {
    name: 'a completed action sharing words with an unrelated offer of help',
    query: '叶安宁帮李鱼做了什么？ A 找工作 B 找女朋友 C 找房子 D 找猫',
    primary: '叶安宁询问李鱼工作困难并表示或许能帮忙，李鱼说女朋友已经解决了。', primaryKind: 'event',
    answer: '叶安宁答应帮李鱼找女朋友，挑出几位女孩并打电话约她们过来。', answerKind: 'event',
  },
]) {
  test(`retains ${scenario.name} without requiring a new query term`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'primary', scenario.primary, { kind: scenario.primaryKind, similarity: 1, importance: 1 });
    add(repository, 'answer', scenario.answer, { kind: scenario.answerKind, similarity: 0.99, importance: 0.5 });
    const result = await recall(databasePath, {}, scenario.query);
    assert.ok(result.candidates.some(candidate => candidate.memoryId === 'answer'));
    assert.ok(result.graph.selectedMemoryIds.includes('answer'));
    assert.ok(result.context.includes(scenario.answer));
    assert.equal(result.context.split(scenario.answer).length - 1, 1);
    assert.ok(result.graph.selectedMemoryIds.length <= DEFAULT_RETRIEVAL_OPTIONS.maximumContextMemories);
    assert.ok(result.graph.evidenceMemoryIds.length <= DEFAULT_RETRIEVAL_OPTIONS.maximumContextMemories);
    assert.ok(result.context.length <= DEFAULT_RETRIEVAL_OPTIONS.maximumContextChars);
  });
}

test('a nearby answer remains in context when another independent quote shares the total budget', async t => {
  const { databasePath, repository } = fixture(t);
  const question = '小宁喜欢什么性别的小孩？ A 儿子 B 女儿 C 双胞胎 D 不喜欢小孩';
  add(repository, 'question', '你喜欢儿子还是女儿呢', { kind: 'utterance', similarity: null, importance: 1,
    subjectRole: 'agent', subjectKey: 'relevance-agent' });
  add(repository, 'answer', '很巧我也喜欢女儿', { kind: 'utterance', similarity: null, importance: 0.9,
    eventStart: '2026-10-20T08:00:01Z' });
  add(repository, 'other-quote', '孩子性别的问题我也喜欢讨论', { kind: 'utterance', similarity: 0.85, importance: 0.3 });
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'question', toMemoryId: 'answer',
    relation: 'followed_by', weight: 1, confidence: 1 });
  indexFixtureVector(repository, 'question', 1);
  indexFixtureVector(repository, 'answer', 0.99);
  const result = await recall(databasePath, {}, question);
  assert.equal(result.seedRouting.primaryMemoryId, 'question');
  assert.ok(result.context.includes('很巧我也喜欢女儿'));
  assert.equal(result.context.split('很巧我也喜欢女儿').length - 1, 1);
  assert.ok(result.graph.selectedMemoryIds.length <= DEFAULT_RETRIEVAL_OPTIONS.maximumContextMemories);
});

test('a matched source exchange shares the total budget with an independent quote', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'summary', '赵齐让白羽岚称呼自己为sensei，白羽岚答应了。', { similarity: 1, importance: 1 });
  add(repository, 'source', '你可以称呼我为sensei。', { kind: 'utterance', similarity: null, importance: 0.1 });
  add(repository, 'source-reply', '好的，sensei。', { kind: 'utterance', similarity: null,
    subjectRole: 'agent', subjectKey: 'relevance-agent', eventStart: '2026-10-20T08:00:01Z' });
  add(repository, 'other-quote', '军人有时候也用小齐这个称呼。', { kind: 'utterance', similarity: null, importance: 0.8 });
  add(repository, 'other-reply', '是这样的。', { kind: 'utterance', similarity: null,
    subjectRole: 'agent', subjectKey: 'relevance-agent', eventStart: '2026-10-20T08:00:02Z' });
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'summary', toMemoryId: 'source',
    relation: 'supported_by', weight: 1, confidence: 1 });
  for (const [fromMemoryId, toMemoryId] of [['source', 'source-reply'], ['other-quote', 'other-reply']]) {
    repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId, toMemoryId, relation: 'followed_by', weight: 1, confidence: 1 });
  }
  for (const [id, similarity] of [['source', 0.5], ['source-reply', 0.5], ['other-quote', 0.95], ['other-reply', 0.5]]) {
    indexFixtureVector(repository, id, similarity);
  }
  const result = await recall(databasePath);
  assert.ok(result.graph.selectedMemoryIds.includes('other-quote'));
  assert.deepEqual(new Set(result.graph.selectedMemoryIds), new Set(['summary', 'other-quote', 'other-reply', 'source', 'source-reply']));
  assert.deepEqual(new Set(result.graph.evidenceMemoryIds), new Set(['other-quote', 'other-reply', 'source', 'source-reply']));
  assert.equal(result.context.split('你可以称呼我为sensei。').length - 1, 1);
  assert.ok(result.context.includes('好的，sensei。'));
  assert.ok(result.graph.selectedMemoryIds.length <= DEFAULT_RETRIEVAL_OPTIONS.maximumContextMemories);
  assert.ok(result.context.length <= DEFAULT_RETRIEVAL_OPTIONS.maximumContextChars);
});

test('ordinary selection respects the shared record and character limits', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'office', '赵齐为了不让白羽岚伤心，说自己是军人。', { importance: 1, similarity: 1 });
  add(repository, 'address', '你可以称呼我为sensei。', { kind: 'utterance', similarity: 0.9 });
  add(repository, 'another-quote', '赵齐说小齐这个称呼也有人使用。', { kind: 'utterance', similarity: 0.85 });
  const result = await recall(databasePath, { maximumContextMemories: 2, maximumContextChars: 450 });
  assert.ok(result.context.length <= 450);
  assert.ok(result.graph.selectedMemoryIds.length <= 2);
  assert.ok(result.graph.evidenceMemoryIds.length <= 2);
  const single = await recall(databasePath, { maximumContextMemories: 1 });
  assert.deepEqual(single.graph.selectedMemoryIds, [single.seedRouting.primaryMemoryId]);
});

test('source exchange selection ranks question relevance ahead of the earliest attached exchange', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'summary', '赵齐让白羽岚称呼自己为sensei，白羽岚答应了。', { similarity: 1, importance: 1 });
  for (const [id, text, role, second] of [
    ['old-user', '今天去院子转一转。', 'user', '00'], ['old-agent', '好呀。', 'agent', '01'],
    ['new-user', '你可以称呼我为sensei。', 'user', '10'], ['new-agent', '好的，sensei。', 'agent', '11'],
  ]) {
    add(repository, id, text, { kind: 'utterance', similarity: 0.5, subjectRole: role, eventStart: `2026-10-20T08:00:${second}Z` });
    repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'summary', toMemoryId: id, relation: 'supported_by', weight: 1, confidence: 1 });
  }
  for (const [fromMemoryId, toMemoryId] of [['old-user', 'old-agent'], ['new-user', 'new-agent']]) {
    repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId, toMemoryId, relation: 'followed_by', weight: 1, confidence: 1 });
  }
  const result = await recall(databasePath, { maximumContextMemories: 3 });
  assert.equal(result.seedRouting.primaryMemoryId, 'summary');
  assert.deepEqual(new Set(result.graph.evidenceMemoryIds), new Set(['new-user', 'new-agent']));
  assert.doesNotMatch(result.context, /院子转一转/u);
});

test('an incidental state seed does not block independent event evidence for an event question', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'incidental-state', '赵齐说自己是军人。', { kind: 'fact', similarity: 1, importance: 1,
    canonicalKey: 'user:identity:occupation', stateFamily: 'identity', statePhase: 'active', stateScopeKey: 'root',
    representationLayer: 'reported', temporalState: 'current' });
  add(repository, 'address', '赵齐让白羽岚称呼自己为sensei。', { kind: 'event', similarity: 0.5, importance: 0.1 });
  const result = await recall(databasePath);
  assert.equal(result.seedRouting.primaryMemoryId, 'incidental-state');
  assert.match(result.context, /称呼自己为sensei/u);
  assert.ok(result.graph.selectedMemoryIds.includes('address'));
  assert.deepEqual(result.graph.convergedSeeds.connections, []);
});

test('an unconnected weak text clue requires independent admission before it can enter context', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'museum', '用户去了科技馆。');
  add(repository, 'dinner', '后来一起吃了晚饭。');
  const input = { databasePath, agentId: 'relevance-agent', query: '还记得科技馆和那顿晚饭吗',
    options: { strongBm25Score: 1 }, world: { id: 'story', frame: 'fictional' } };
  const result = await retrieveMemories(input);
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.graph.selectedMemoryIds, ['museum']);
  assert.doesNotMatch(result.context, /吃了晚饭/u);
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'museum', toMemoryId: 'dinner', relation: 'timeline_next', weight: 1, confidence: 1 });
  const connected = await retrieveMemories(input);
  assert.match(connected.context, /吃了晚饭/u);
  assert.equal(connected.graph.convergedSeeds.connections[0].relation, 'timeline_next');
});

for (const language of [
  { name: 'English', query: 'What musical artist did Avery see?',
    statement: "It was Theo Reed. His songs were amazing. What have you been up to?",
    question: 'What musical artist did you see?',
    topic: 'Avery remembers a concert and a conversation about music.',
    source: 'Theo Reed performed that night.',
    activities: 'What activities does Avery enjoy?',
    first: 'Avery attends drawing classes and paints landscapes.',
    repeated: 'Avery paints landscapes and takes drawing classes.',
    distinct: 'Avery kayaks with cousins on weekends.' },
  { name: 'Chinese', query: '小禾看过哪位歌手的演出？',
    statement: '唱歌的是林舟，歌声很棒。你最近怎么样？',
    question: '你看过哪位歌手的演出？',
    topic: '小禾记得一场演唱会，以及关于音乐的交谈。',
    source: '那晚登台表演的歌手是林舟。',
    activities: '小禾喜欢哪些活动？',
    first: '小禾参加绘画课，画山水画。',
    repeated: '小禾画山水画，也参加绘画课。',
    distinct: '小禾周末会与表亲划皮艇。' },
]) {
  test(`mixed factual statements need no first-person pronoun: ${language.name}`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'statement', language.statement, { kind: 'utterance', similarity: 0.9 });
    const result = await recall(databasePath, { maximumContextMemories: 1 }, language.query);
    assert.deepEqual(result.graph.selectedMemoryIds, ['statement']);
    assert.ok(result.context.includes(language.statement));
    assert.equal(result.graph.contextSelection.replyLookupCount, 0);
  });

  test(`question wording remains available as attributed evidence: ${language.name}`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'question', language.question, { kind: 'utterance', similarity: 0.99 });
    const result = await recall(databasePath, {}, language.query);
    assert.equal(result.status, 'ready');
    assert.ok(result.context.includes(language.question));
    const quoted = await recall(databasePath, {}, language.name === 'English'
      ? 'What did I say about music?' : '我说过的关于歌手的原话是什么？');
    assert.equal(quoted.status, 'ready');
    assert.ok(quoted.context.includes(language.question));
  });

  test(`overlapping summaries leave room for another fact: ${language.name}`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'first', language.first, { kind: 'topic', similarity: 0.99, importance: 0.9 });
    add(repository, 'repeated', language.repeated, { kind: 'event', similarity: 0.98, importance: 0.8 });
    add(repository, 'distinct', language.distinct, { kind: 'utterance', similarity: 0.95, importance: 0.7 });
    const source = repository.upsertSource({ agentId: 'relevance-agent', sourceKind: 'conversation',
      externalId: 'drawing', content: language.first, worldId: 'story', worldFrame: 'fictional' });
    for (const id of ['first', 'repeated']) repository.linkSource(id, source.id, 'evidence');
    const result = await recall(databasePath, { maximumContextMemories: 2 }, language.activities);
    assert.equal(result.graph.selectedMemoryIds.filter(id => ['first', 'repeated'].includes(id)).length, 1);
    assert.ok(result.graph.selectedMemoryIds.includes('distinct'));
    assert.ok(result.context.includes(language.distinct));
  });

  test(`graph discovery and source evidence are independent of output slots: ${language.name}`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'topic', language.topic, { similarity: 0.99 });
    add(repository, 'source', language.source, { kind: 'utterance', similarity: 0.1 });
    add(repository, 'foreign-world', 'FORBIDDEN_WORLD', { similarity: 0.1, worldId: 'other-story' });
    add(repository, 'foreign-agent', 'FORBIDDEN_AGENT', { similarity: 0.1, agentId: 'other-agent' });
    for (const id of ['source', 'foreign-world']) repository.upsertEdge({
      agentId: 'relevance-agent', fromMemoryId: 'topic', toMemoryId: id,
      relation: 'supported_by', weight: 1, confidence: 1,
    });
    assert.throws(() => repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'topic',
      toMemoryId: 'foreign-agent', relation: 'supported_by', weight: 1 }), /same Agent/u);
    const result = await recall(databasePath, { maximumCandidates: 1, maximumContextMemories: 2,
      maximumActivationWork: 4 }, language.query);
    assert.ok(!result.candidates.some(candidate => candidate.memoryId === 'source'));
    assert.deepEqual(new Set(result.graph.selectedMemoryIds), new Set(['topic', 'source']));
    assert.ok(result.graph.paths.some(value => value.memoryId === 'source'));
    assert.ok(result.graph.activationField.processedStates <= 4);
    assert.ok(result.context.includes(language.source));
    assert.doesNotMatch(result.context, /FORBIDDEN/u);
    assert.equal(result.graph.contextSelection.replyLookupCount, 0);
  });
}

function selectWithScores(repository, entries, { maximum = 2, eligibleMemoryIds, ...options } = {}) {
  const candidates = entries.map(([id, score]) => ({ node: repository.getMemory(id), score }));
  return selectRankedContext({ database: repository.database, repository, agentId: 'relevance-agent', candidates,
    eligibleMemoryIds: eligibleMemoryIds || new Set(repository.database.prepare('SELECT id FROM memory_nodes').all().map(row => row.id)),
    preparedQuery: prepareLexicalQuery('activities'),
    embeddingVectors: new Map(candidates.map(candidate => [candidate.node.id, new Float32Array([1, 0])])),
    maximum, options: { maximumChainDepth: 3, maximumActivationWork: 100, ...options } });
}

test('previously returned memories leave the result slots available for new evidence', t => {
  const { repository } = fixture(t);
  add(repository, 'seen', 'Avery paints landscapes.');
  add(repository, 'new', 'Avery kayaks with cousins.');
  const result = selectWithScores(repository, [['seen', 1], ['new', 0.5]],
    { maximum: 1, excludedMemoryIds: ['seen'] });
  assert.deepEqual(result.nodes.map(node => node.id), ['new']);
});

for (const route of ['membership', 'direct']) {
  test(`redundancy reads complete ${route} provenance beyond the former row caps`, t => {
    const { repository } = fixture(t);
    repository.transaction(() => {
      add(repository, 'first', 'Avery paints landscapes and attends drawing classes.', { kind: 'topic' });
      add(repository, 'repeated', 'Avery attends drawing classes and paints landscapes.', { kind: 'topic' });
      add(repository, 'distinct', 'Avery kayaks with cousins on weekends.');
      for (let index = 0; index < (route === 'membership' ? 105 : 405); index++) {
        const source = repository.upsertSource({ agentId: 'relevance-agent', sourceKind: 'conversation',
          externalId: 'drawing-' + index, content: 'Avery paints landscapes.', worldId: 'story', worldFrame: 'fictional' });
        if (route === 'direct') {
          for (const id of ['first', 'repeated']) repository.linkSource(id, source.id);
        } else {
          const id = 'member-' + index;
          add(repository, id, 'Avery paints landscapes.');
          repository.linkSource(id, source.id);
          for (const topicId of ['first', 'repeated']) repository.linkMemoryToTopic({
            agentId: 'relevance-agent', memoryId: id, topicId });
        }
      }
    });
    const result = selectWithScores(repository, [['first', 1], ['repeated', 0.99], ['distinct', 0.9]]);
    assert.deepEqual(result.nodes.map(node => node.id), ['first', 'distinct']);
    assert.equal(result.audit.coverageSourceRows, route === 'direct' ? 810 : 105);
    assert.equal(result.audit.coverageEdgeRows, route === 'membership' ? 210 : 0);
  });
}

test('a selected utterance folds an identical report only when it contains the whole state', t => {
  const { repository } = fixture(t);
  const content = '我准备在 2026-10-24 写初稿。';
  add(repository, 'quote', content, { kind: 'utterance', similarity: null });
  for (const [id, fields, eventDate, keep] of [
    ['ordinary', {}, '', false],
    ['cancelled', { status: 'superseded', statePhase: 'cancelled', validTo: '2026-10-22T08:00:00Z' }, '', true],
    ['in-progress', { statePhase: 'in_progress' }, '', true],
    ['paused', { statePhase: 'paused' }, '', true],
    ['disputed', { status: 'disputed' }, '', true],
    ['superseded', { status: 'superseded' }, '', true],
    ['scoped', { kind: 'preference', stateFamily: 'preference',
      stateScopeKey: stateScopeKeyFromScope({ kind: 'context_only', label: '交稿', context: '周末' }) }, '', true],
    ['additional-date', {}, '2026-10-25', true],
    ['quoted-date', {}, '2026-10-24', false],
  ]) {
    add(repository, id, content, { kind: 'plan', layer: 'semantic', stateFamily: 'goal', representationLayer: 'reported',
      similarity: null, eventStart: null, eventDate, ...fields, metadata: { reportedStateDraft: { evidenceMemoryIds: ['quote'] } } });
    const selected = selectWithScores(repository, [['quote', 1], [id, 0.9]]);
    assert.deepEqual(selected.nodes.map(node => node.id), keep ? ['quote', id] : ['quote'], id);
    const stateFirst = selectWithScores(repository, [[id, 1], ['quote', 0.9]]);
    assert.deepEqual(stateFirst.nodes.map(node => node.id), [id], id);
  }
});

test('copies from the same utterance give their places to other sources', t => {
  const { repository } = fixture(t);
  const agentId = 'relevance-agent', quote = '我先看了两家店的设计，价格还没出来。';
  const raw = add(repository, 'quoted', quote, { kind: 'utterance', metadata: { speaker: '用户' } });
  const original = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'original', content: quote });
  const candidates = [];
  for (const [i, family] of ['preference', 'habit', 'goal'].entries()) {
    const evidence = { kind: 'report', memoryId: raw.id };
    const node = add(repository, 'copy-' + family, '用户：' + quote, { kind: { preference: 'fact', habit: 'belief_state', goal: 'plan' }[family],
      ...(family !== 'preference' && { stateFamily: family }), layer: 'evidence', eventStart: null,
      metadata: family === 'preference' ? { preferenceEvidence: evidence } : { stateEvidence: evidence } });
    repository.linkSource(node.id, original.id);
    candidates.push({ node, score: 1 - i * 0.01 });
  }
  repository.linkSource(raw.id, original.id);
  for (const [id, content, score] of [['progress', '报价到了，还没开始制作。', 0.72], ['other', '另一家改了尺寸。', 0.62]]) {
    const node = add(repository, id, content);
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content });
    repository.linkSource(node.id, source.id);
    candidates.push({ node, score });
  }
  const nodeById = new Map([raw, ...candidates.map(c => c.node)].map(node => [node.id, node]));
  const result = selectRankedContext({ database: repository.database, repository, agentId, candidates, nodeById,
    eligibleMemoryIds: new Set(nodeById.keys()), maximum: 3, preparedQuery: prepareLexicalQuery('设计后来怎样了？') });
  assert.deepEqual(result.nodes.map(node => node.id), ['quoted', 'progress', 'other']);
});

test('a third-party report keeps its own recall record and shares one slot with its verbatim source', async t => {
  const { databasePath, repository } = fixture(t);
  const agentId = 'relevance-agent', content = '林岚说她排练结束后喜欢喝冰豆浆。';
  const quote = add(repository, 'report-utterance', content, { kind: 'utterance', similarity: 1 });
  const report = add(repository, 'drink-report', '赵齐：' + content, { kind: 'fact', layer: 'evidence',
    subjectRole: 'other', subjectKey: 'linlan', similarity: 0.96,
    metadata: { preferenceEvidence: { kind: 'report', memoryId: quote.id } } });
  const update = add(repository, 'drink-update', '排练结束后，楼下的店也开始卖冰豆浆。', { similarity: 0.85 });
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: quote.id, content,
    worldId: 'story', worldFrame: 'fictional' });
  repository.linkSource(quote.id, source.id, 'verbatim');
  repository.linkSource(report.id, source.id, 'evidence', { authority: 'hearsay' });
  repository.upsertEdge({ agentId, fromMemoryId: report.id, toMemoryId: quote.id, relation: 'supported_by' });
  const updateSource = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: update.id, content: update.content,
    worldId: 'story', worldFrame: 'fictional' });
  repository.linkSource(update.id, updateSource.id);

  const result = await recall(databasePath, { maximumContextMemories: 2 }, '排练结束后 冰豆浆');
  assert.deepEqual(new Set(result.graph.selectedMemoryIds), new Set([report.id, update.id]), result.context);
  assert.match(result.records.find(record => record.memoryId === report.id).text, /转述：赵齐：林岚/u);
});

test('source reads are deferred, cached, and limited to candidates that can still win a round', t => {
  const { repository } = fixture(t);
  for (const [id, content] of [
    ['first', 'Avery paints landscapes and attends drawing classes.'],
    ['repeated', 'Avery attends drawing classes and paints landscapes.'],
    ['next', 'Avery kayaks with cousins on weekends.'], ['tie', 'Avery swims with friends.'],
  ]) add(repository, id, content);
  const source = repository.upsertSource({ agentId: 'relevance-agent', sourceKind: 'conversation',
    externalId: 'drawing', content: 'Avery paints landscapes.', worldId: 'story', worldFrame: 'fictional' });
  for (const id of ['first', 'repeated']) repository.linkSource(id, source.id);
  const entries = [['first', 1], ['repeated', 0.95], ['next', 0.8], ['tie', 0.8]];
  for (let index = 0; index < 20; index++) {
    const id = 'low-' + index;
    add(repository, id, 'Avery collects postcards.');
    entries.push([id, 0.1]);
  }
  const single = selectWithScores(repository, entries, { maximum: 1 });
  assert.deepEqual(single.nodes.map(node => node.id), ['first']);
  assert.equal(single.audit.coverageQueries, 0);
  const result = selectWithScores(repository, entries, { maximum: 4 });
  assert.deepEqual(result.nodes.map(node => node.id), ['first', 'next', 'tie', 'repeated']);
  assert.equal(result.audit.coverageRootCount, 4);
  assert.equal(result.audit.coverageMemoryCount, 4);
  assert.equal(result.audit.coverageSourceRows, 2);
  assert.ok(result.audit.prunedComparisons >= 20);
});

test('provenance follows eligible evidence through cycles without importing hidden sources', t => {
  const { repository } = fixture(t);
  for (const [id, content] of [
    ['first', 'Avery paints landscapes.'], ['repeated', 'Avery paints mountain landscapes.'],
    ['distinct', 'Avery kayaks with cousins.'], ['bridge', 'The trip journal.'],
    ['hidden', 'A private conversation.'],
  ]) add(repository, id, content);
  const hidden = repository.upsertSource({ agentId: 'relevance-agent', sourceKind: 'conversation',
    externalId: 'hidden', content: 'Avery paints landscapes.', worldId: 'story', worldFrame: 'fictional' });
  repository.linkSource('hidden', hidden.id);
  for (const [fromMemoryId, toMemoryId] of [['first', 'bridge'], ['bridge', 'first'],
    ['bridge', 'hidden'], ['repeated', 'hidden']]) repository.upsertEdge({
      agentId: 'relevance-agent', fromMemoryId, toMemoryId, relation: 'supported_by' });
  const result = selectWithScores(repository, [['first', 1], ['repeated', 0.99], ['distinct', 0.9]],
    { eligibleMemoryIds: new Set(['first', 'repeated', 'distinct', 'bridge']) });
  assert.deepEqual(result.nodes.map(node => node.id), ['first', 'repeated']);
  assert.equal(result.audit.coverageSourceRows, 0);
  assert.equal(result.audit.coverageMemoryCount, 3);
  assert.equal(result.audit.coverageEdgeRows, 4);
});

test('supplemented replies participate in provenance-based redundancy before selection', t => {
  const { repository } = fixture(t);
  add(repository, 'summary', 'Avery paints landscapes.');
  add(repository, 'question', 'What does Avery paint?', { kind: 'utterance' });
  add(repository, 'reply', 'Avery paints landscapes.', { kind: 'utterance',
    subjectRole: 'agent', subjectKey: 'relevance-agent', eventStart: '2026-10-20T08:00:01Z' });
  add(repository, 'other', 'Avery kayaks with cousins.');
  add(repository, 'third', 'Avery swims with friends.');
  const source = repository.upsertSource({ agentId: 'relevance-agent', sourceKind: 'conversation',
    externalId: 'drawing', content: 'Avery paints landscapes.', worldId: 'story', worldFrame: 'fictional' });
  for (const id of ['summary', 'reply']) repository.linkSource(id, source.id);
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'question', toMemoryId: 'reply',
    relation: 'followed_by', weight: 1 });
  const result = selectWithScores(repository, [['summary', 1], ['question', 0.95], ['other', 0.8], ['third', 0.79]],
    { maximum: 3 });
  assert.deepEqual(result.nodes.map(node => node.id), ['summary', 'other', 'third']);
  assert.equal(result.audit.replyLookupCount, 1);
  assert.equal(result.audit.coverageSourceRows, 2);
});

test('a reply competes with its own relevance after its previous turn was already selected', t => {
  const { repository } = fixture(t);
  add(repository, 'prior', '北京出差方案已经定了。', { kind: 'utterance' });
  add(repository, 'reply', '好的，我知道了。', { kind: 'utterance', subjectRole: 'agent', subjectKey: 'relevance-agent',
    eventStart: '2026-10-20T08:00:01Z' });
  add(repository, 'fact', '北京出差时住国贸酒店。');
  add(repository, 'other', '下一次出差打算改坐火车。');
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'prior', toMemoryId: 'reply',
    relation: 'followed_by', weight: 1 });
  const separate = selectWithScores(repository, [['prior', 0.95], ['fact', 0.85], ['reply', 0.20]]);
  assert.deepEqual(separate.nodes.map(node => node.id), ['prior', 'fact']);
  const lastSlot = selectWithScores(repository, [['fact', 0.95], ['reply', 0.90], ['other', 0.30]]);
  assert.deepEqual(lastSlot.nodes.map(node => node.id), ['fact', 'reply']);
  assert.equal(lastSlot.audit.decisions[1].relevance, 0.90);
});

test('a low-scoring reply cannot use a redundant previous turn to crowd out an independent fact', t => {
  const { repository } = fixture(t);
  const agentId = 'relevance-agent';
  const prior = '我下周去外地参加展会，住在会场旁边的旅馆。';
  add(repository, 'summary', '展会期间住在会场旁的旅馆。');
  add(repository, 'prior', prior, { kind: 'utterance' });
  add(repository, 'reply', '收到，祝你一路顺风。', { kind: 'utterance', subjectRole: 'agent', subjectKey: agentId,
    eventStart: '2026-10-20T08:00:01Z' });
  add(repository, 'fact', '参展时要带样品和备用电池。');
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'lodging-turn',
    content: prior, worldId: 'story', worldFrame: 'fictional' });
  for (const id of ['summary', 'prior']) repository.linkSource(id, source.id);
  repository.upsertEdge({ agentId, fromMemoryId: 'prior', toMemoryId: 'reply', relation: 'followed_by', weight: 1 });

  const result = selectWithScores(repository, [['summary', 0.95], ['prior', 0.85], ['fact', 0.60], ['reply', 0.40]],
    { maximum: 3 });
  assert.deepEqual(result.nodes.map(node => node.id), ['summary', 'fact', 'prior']);
});

test('latest recall can return the preceding turn when its anchored reply was already shown', async t => {
  const { databasePath, repository } = fixture(t);
  const agentId = 'relevance-agent';
  add(repository, 'prior', '我去外地参加展会，住在会场旁边的旅馆。', { kind: 'utterance' });
  add(repository, 'reply', '收到，祝你一路顺风。', { kind: 'utterance', subjectRole: 'agent', subjectKey: agentId,
    eventStart: '2026-10-20T08:00:01Z' });
  repository.upsertEdge({ agentId, fromMemoryId: 'prior', toMemoryId: 'reply', relation: 'followed_by', weight: 1 });

  const result = await recall(databasePath, { maximumContextMemories: 3, excludedMemoryIds: ['reply'] }, '会场旁边的旅馆', {
    time: { order: 'latest' }, anchorMemoryIds: ['reply'],
  });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.records.map(record => record.memoryId), ['prior']);
});

test('a same-source paraphrase at cosine 0.85 does not crowd out a different clue', t => {
  const { repository } = fixture(t);
  add(repository, 'first', '用户非常喜欢早上喝手冲浅烘咖啡。');
  add(repository, 'repeated', '用户偏好清晨饮用浅烘焙手冲咖啡。');
  add(repository, 'other', '用户周末常去胡同里的小众咖啡馆。');
  const source = repository.upsertSource({ agentId: 'relevance-agent', sourceKind: 'conversation',
    externalId: 'coffee', content: '早上手冲浅烘咖啡很香。', worldId: 'story', worldFrame: 'fictional' });
  for (const id of ['first', 'repeated']) repository.linkSource(id, source.id);
  const result = selectRankedContext({ database: repository.database, repository, agentId: 'relevance-agent',
    candidates: [['first', 0.95], ['repeated', 0.92], ['other', 0.88]].map(([id, score]) => ({ node: repository.getMemory(id), score })),
    eligibleMemoryIds: new Set(['first', 'repeated', 'other']), preparedQuery: prepareLexicalQuery('咖啡'),
    embeddingVectors: new Map([['first', [1, 0]], ['repeated', [0.85, Math.sqrt(1 - 0.85 ** 2)]]]), maximum: 2 });
  assert.deepEqual(result.nodes.map(node => node.id), ['first', 'other']);
});

test('provenance depth is independent of shared caches and other candidate roots', t => {
  const { repository } = fixture(t);
  for (const id of ['first', 'repeated', 'bridge', 'leaf', 'deeper', 'deepest']) {
    add(repository, id, 'Avery paints landscapes.', { eventStart: id === 'repeated'
      ? '2026-10-21T08:00:00Z' : '2026-10-20T08:00:00Z' });
  }
  add(repository, 'other', 'Avery kayaks with cousins.');
  for (const [fromMemoryId, toMemoryId] of [['first', 'bridge'], ['bridge', 'leaf'],
    ['repeated', 'leaf'], ['leaf', 'deeper'], ['deeper', 'deepest']]) repository.upsertEdge({
      agentId: 'relevance-agent', fromMemoryId, toMemoryId, relation: 'supported_by' });
  for (const id of ['leaf', 'deepest']) {
    const source = repository.upsertSource({ agentId: 'relevance-agent', sourceKind: 'conversation',
      externalId: id, content: 'Avery paints landscapes.', worldId: 'story', worldFrame: 'fictional' });
    repository.linkSource(id, source.id);
  }
  const result = selectWithScores(repository, [['first', 1], ['repeated', 0.9], ['other', 0.7]], { maximum: 3 });
  assert.deepEqual(result.nodes.map(node => node.id), ['first', 'other', 'repeated']);
  assert.equal(result.audit.decisions[2].redundancy, 0.5);
  assert.equal(result.audit.decisions[2].utility, 0.675);
  assert.equal(result.audit.coverageSourceRows, 2);
});

test('graph discovery reaches a new fact through more than one association', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'start', '量子航海记录里提到一座灯塔。', { similarity: 0.99 });
  add(repository, 'bridge', '港口曾经改过名字。', { similarity: 0.1 });
  add(repository, 'destination', '改名后的港口叫银湾。', { similarity: 0.1 });
  for (const [fromMemoryId, toMemoryId] of [['start', 'bridge'], ['bridge', 'destination'], ['destination', 'start']]) {
    repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId, toMemoryId,
      relation: 'associated_with', weight: 1, confidence: 1 });
  }
  const result = await recall(databasePath, { maximumCandidates: 1, maximumContextMemories: 3,
    maximumActivationWork: 8, fanoutSuppressionExponent: 0 }, '量子航海记录');
  assert.ok(result.graph.selectedMemoryIds.includes('destination'));
  assert.ok(result.graph.activationField.processedStates <= 8);
  assert.ok(result.context.includes('银湾'));
  assert.ok(result.graph.selectedMemoryIds.length <= 3);
  const continued = await recall(databasePath, { maximumCandidates: 1, maximumContextMemories: 3,
    maximumActivationWork: 8, fanoutSuppressionExponent: 0, excludedMemoryIds: ['start', 'bridge'] }, '量子航海记录');
  assert.deepEqual(continued.records.map(record => record.memoryId), ['destination']);
  assert.ok(continued.candidates.every(candidate => !['start', 'bridge'].includes(candidate.memoryId)));
  assert.ok(continued.graph.activationField.processedStates <= 8);
  add(repository, 'distraction', '上周看过一场电影。', { similarity: 0.80 });
  for (const extra of [{}, { anchorMemoryIds: ['start'] }]) {
    const result = await recall(databasePath, { maximumCandidates: 1, maximumContextMemories: 3,
      maximumActivationWork: 8, fanoutSuppressionExponent: 0, excludedMemoryIds: ['start', 'bridge'] }, '量子航海记录', extra);
    assert.ok(result.graph.paths.some(value => value.memoryId === 'destination'));
    assert.ok(result.records.some(value => value.memoryId === 'destination'));
    assert.ok(result.records.every(value => !['start', 'bridge'].includes(value.memoryId)));
    assert.ok(result.candidates.every(value => !['start', 'bridge'].includes(value.memoryId)));
  }
});

test('a pending agent impression cannot learn, outrank a comparable fact, or propagate to a weak clue', async t => {
  const { databasePath, repository } = fixture(t);
  add(repository, 'guess', '助手猜测用户小时候学过星象学。', { kind: 'fact', layer: 'provisional', status: 'archived',
    similarity: 0, importance: 0.9, metadata: { provisional: true, epistemicStatus: 'agent_impression' } });
  repository.recordIngestionDecision({ agentId: 'relevance-agent', batchId: 'guess', candidateIndex: 0,
    decision: 'review', reviewState: 'pending', resultStatus: 'pending-review',
    candidate: { kind: 'fact', content: '用户小时候学过星象学。' }, provisionalMemoryId: 'guess' });
  add(repository, 'fact', '用户确认自己从未学过星象学。', { kind: 'fact', similarity: 0, importance: 0.4 });
  add(repository, 'weak', '屋顶望远镜和星象有关。', { kind: 'fact', similarity: 0 });
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'guess', toMemoryId: 'weak',
    relation: 'shares_entity', weight: 1, confidence: 1 });
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'fact', toMemoryId: 'guess',
    relation: 'associated_with', weight: 1, confidence: 1 });
  const result = await recall(databasePath, {}, '用户小时候学过星象学吗？', { embeddingProvider: null });
  assert.equal(result.candidates[0]?.memoryId, 'fact');
  assert.ok(result.candidates.some(candidate => candidate.memoryId === 'guess'));
  assert.ok(!result.records.some(record => record.memoryId === 'weak'));
  assert.deepEqual(result.trace.selectedIds, ['fact']);
});

test('a reachable weak match competes with its measured query relevance', t => {
  const { repository } = fixture(t);
  const seed = { node: add(repository, 'seed', '林曾在剧场当值。'), score: 0.8, admission: 'independent' };
  const distraction = { node: add(repository, 'other', '剧场旁边是面包店。'), score: 0.55, admission: 'independent' };
  const weak = { node: add(repository, 'weak', '那场演出换到周日下午。'), score: 0.62, admission: 'convergence-only' };
  const unsupported = { node: add(repository, 'unsupported', '另一场演出在周六。'), score: 0.7, admission: 'convergence-only' };
  const eligibleMemoryIds = new Set([seed, distraction, weak, unsupported].map(candidate => candidate.node.id));
  const inputs = [seed, unsupported, weak, distraction];
  const options = { ...DEFAULT_RETRIEVAL_OPTIONS, maximumCandidates: 1, maximumContextMemories: 2 };
  const select = () => selectRetrievalContext({ database: repository.database, repository, agentId: 'relevance-agent',
    primaryCandidate: seed, candidates: [seed, distraction], traversalCandidates: inputs, convergenceCandidates: inputs,
    eligibleMemoryIds, graphMemoryIds: eligibleMemoryIds, preparedQuery: prepareLexicalQuery('剧场的演出安排'), options });
  assert.deepEqual(select().nodes.map(node => node.id), ['seed', 'other']);
  repository.upsertEdge({ agentId: 'relevance-agent', fromMemoryId: 'seed', toMemoryId: 'weak',
    relation: 'associated_with', weight: 0.5, confidence: 1 });
  const result = select();
  assert.deepEqual(result.nodes.map(node => node.id), ['seed', 'weak']);
  assert.equal(result.selection.decisions[1].relevance, weak.score);
  assert.ok(result.paths.some(path => path.memoryId === 'weak'));
});

for (const content of ['I like coffee.', '我喜欢咖啡。']) {
  test(`identical words retain different speakers and occurrence times: ${content}`, async t => {
    const { databasePath, repository } = fixture(t);
    add(repository, 'speaker-one', content, { kind: 'utterance', similarity: 0.99,
      subjectRole: 'unknown', subjectKey: '', metadata: { speaker: 'Avery' } });
    add(repository, 'speaker-two', content, { kind: 'utterance', similarity: 0.98,
      subjectRole: 'unknown', subjectKey: '', metadata: { speaker: 'Blair' } });
    add(repository, 'another-time', content, { kind: 'utterance', similarity: 0.97,
      subjectRole: 'unknown', subjectKey: '', metadata: { speaker: 'Avery' }, eventStart: '2026-10-21T08:00:00Z' });
    const result = await recall(databasePath, { maximumContextMemories: 3 }, 'coffee 咖啡');
    assert.deepEqual(new Set(result.graph.selectedMemoryIds), new Set(['speaker-one', 'speaker-two', 'another-time']));
  });
}
