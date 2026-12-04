import { isDeepStrictEqual } from 'node:util';
import { enqueueMemoryMaintenanceTasks, MAINTENANCE_TASK_TYPES } from './maintenance-tasks.mjs';
import { hasMemoryEmbeddingContent, prepareMemoryEmbeddingDocument, UTTERANCE_EMBEDDING_MINIMUM_WEIGHT } from './retrieval-context.mjs';

function embeddingInput(repository, memory) {
  if (memory?.status === 'deleted' || !hasMemoryEmbeddingContent(memory)) return null;
  const { contentHash, retrievalContext } = prepareMemoryEmbeddingDocument(repository, memory, { sourceView: null });
  return { contentHash, sourceIds: [...(retrievalContext?.sourceMemoryIds || [memory.id])].sort() };
}

export function enqueueMemoryEmbeddingRefresh(repository, memories) {
  const searchable = memories.filter(memory => ['active', 'superseded', 'disputed'].includes(memory?.status)
    && hasMemoryEmbeddingContent(memory));
  if (!searchable.length) return;
  const revision = repository.database.prepare("SELECT value FROM memory_meta WHERE key='retrieval-revision'").get().value;
  for (const memory of searchable) enqueueMemoryMaintenanceTasks({
    repository, agentId: memory.agent_id, batchId: 'embedding-input:' + revision, memoryIds: [memory.id],
    taskTypes: [MAINTENANCE_TASK_TYPES.memoryEmbedding],
  });
}

export function withParticipantIndexUpdate(repository, agentId, entityId, mutation) {
  if (!repository.personStorageEnabled()) return mutation();
  const ids = repository.database.prepare(`SELECT DISTINCT memory_id FROM memory_person_spans
    WHERE agent_id=? AND entity_id=?`).all(agentId, entityId).map(row => row.memory_id);
  if (!ids.length) return mutation();
  return withEmbeddingInputMutation(repository, ids, () => {
    const result = mutation();
    for (const id of ids) repository.syncSearch(id);
    return result;
  });
}

// Compare the same projection on both sides of a write. A stored row may
// have been produced by an older template and is valid until its inputs move.
export function withEmbeddingInputMutation(repository, memoryIds, mutation, {
  utteranceNeighbors = false, writesUtterance = false, trackRemovals = false,
} = {}) {
  return repository.transaction(() => {
    // The old kind determines the embedding inputs and must be read with the write lock.
    const includeNeighbors = writesUtterance
      || (utteranceNeighbors && memoryIds.some(id => repository.getMemory(id)?.kind === 'utterance'));
    const previous = repository.database.prepare('WITH changed AS (SELECT value AS id FROM json_each(?)), watched AS ('
      + 'SELECT id FROM changed'
      + (includeNeighbors ? `
        UNION
        SELECT node.id FROM memory_edges edge JOIN memory_nodes node ON node.id=edge.from_memory_id
          WHERE edge.to_memory_id IN changed AND edge.relation='followed_by' AND edge.weight >= ? AND node.kind='utterance'
        UNION
        SELECT node.id FROM memory_edges edge JOIN memory_nodes node ON node.id=edge.to_memory_id
          WHERE edge.from_memory_id IN changed AND edge.relation='followed_by' AND edge.weight >= ? AND node.kind='utterance'
      ` : '')
      + ') SELECT memory_id, count(*) AS count FROM memory_embeddings WHERE memory_id IN watched GROUP BY memory_id')
      .all(JSON.stringify(memoryIds), ...(includeNeighbors ? [UTTERANCE_EMBEDDING_MINIMUM_WEIGHT, UTTERANCE_EMBEDDING_MINIMUM_WEIGHT] : []))
      .map(row => ({ ...row, input: embeddingInput(repository, repository.getMemory(row.memory_id)) }));
    const result = mutation();
    const refresh = [];
    for (const { memory_id: id, count, input } of previous) {
      const memory = repository.getMemory(id);
      const changed = !isDeepStrictEqual(input, embeddingInput(repository, memory));
      const removed = changed && repository.database.prepare('DELETE FROM memory_embeddings WHERE memory_id=?').run(id).changes > 0;
      const purged = trackRemovals && repository.database.prepare('SELECT count(*) AS count FROM memory_embeddings WHERE memory_id=?')
        .get(id).count < count;
      if (removed || purged) refresh.push(memory);
    }
    enqueueMemoryEmbeddingRefresh(repository, refresh);
    return result;
  }, { savepoint: true });
}
