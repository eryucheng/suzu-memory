import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { selectEventContinuityCandidates, prepareEventContinuity, applyEventContinuity } from '@suzu-memory/analysis';
import { assertMemoryTaskRequest, validateMemoryTaskOutput } from '@suzu-memory/service';
import { runImmediateMemoryMaintenance } from '../../src/index.mjs';

export function fixture(t) {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const calls = [], embeddings = [];
  const embeddingProvider = Object.assign(async text => {
    embeddings.push(text);
    return { model: 'event-test', vector: [1, 0, 0] };
  }, { model: 'event-test', dimensions: 3 });
  let decide = ({ memory, candidates }) => ({ memoryId: memory.id, resolution: 'matched',
    candidateId: candidates[0].id, relation: 'completes',
    rationale: '原文明确完成此前约定的同一件事情。' });
  const generator = async request => {
    calls.push(request);
    assertMemoryTaskRequest(request);
    const input = JSON.parse(request.input), byId = new Map(input.memories.map(memory => [memory.id, memory]));
    const output = { matches: input.events.map(({ memoryId, candidateIds }) => decide({
      memory: byId.get(memoryId), candidates: candidateIds.map(id => byId.get(id)), request, input,
    })) };
    validateMemoryTaskOutput(request, output);
    return { output, model: 'test' };
  };
  function seed(id, { agentId = 'owner', worldId = 'room-a', reality = 'real', worldFrame = 'physical', queue = true,
    eventDate = null, title = '整理书单', content = `${id}：我和小明整理同一份书单。` } = {}) {
    const memory = repository.upsertMemory({ id, agentId, kind: 'event', layer: 'episodic',
      title, content, subjectRole: 'agent', subjectKey: agentId,
      canonicalKey: 'unreliable-model-key', reality, worldId, worldFrame, eventDate,
      knownAt: `2026-09-${String(Number(id.replace(/\D/g, '')) || 1).padStart(2, '0')}T08:00:00.000Z` });
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content: memory.content });
    repository.linkSource(memory.id, source.id);
    if (queue) runImmediateMemoryMaintenance({ repository, agentId, memoryIds: [id], batchId: id });
    return memory;
  }
  const prepare = async ({ memoryIds, ...options } = {}) => {
    const agentId = 'owner';
    const ids = memoryIds ?? repository.listMemories(agentId, { kinds: ['event'], statuses: ['active'] }).items.map(memory => memory.id);
    const selection = await selectEventContinuityCandidates({ repository, agentId, memoryIds: ids, embeddingProvider });
    return prepareEventContinuity({ repository, agentId, selection, generator, ...options });
  };
  const run = async (options = {}) => applyEventContinuity({ repository, agentId: 'owner',
    prepared: await prepare(options), generator, ...options });
  return { database, repository, calls, embeddings, embeddingProvider, generator, seed, prepare, run,
    setDecision: callback => { decide = callback; } };
}

export function matched(memory, candidate) {
  return { memoryId: memory.id, resolution: 'matched', candidateId: candidate.id, relation: 'same_thread',
    rationale: '两端原文明示同一件具体事项。' };
}
