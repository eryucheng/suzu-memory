import { createHash } from 'node:crypto';
import { calendarDateKey, dateKeyInTimeZone, modelCalendarFields, sourceCalendarTimeKnown } from './calendar-time.mjs';
import { isCurrentEvidenceSource } from './evidence-source-helpers.mjs';
import { PREFERENCE_BEHAVIOR_SIGNALS } from './state-evidence-memory.mjs';

function stableSourceGroup(sourceIds) {
  const signature = [...sourceIds].sort().join("\u001f");
  return `sources:${createHash("sha256").update(signature).digest("hex").slice(0, 24)}`;
}

function archivedConversationAnchor(repository, source, sourceView) {
  const allowed = column => sourceView ? `AND ${column} IN eligible` : '';
  const scope = sourceView ? 'eligible(id) AS (SELECT value FROM json_each($eligible)), ' : '';
  const parameters = { agent: source.agent_id, source: source.id,
    ...(sourceView && { eligible: JSON.stringify([...sourceView.maintenanceMemoryIds]) }) };
  return repository.database.prepare(`WITH RECURSIVE ${scope}conversation(id) AS (
    SELECT node.id FROM memory_sources link JOIN memory_nodes node ON node.id = link.memory_id
    WHERE link.source_id = $source AND link.relation = 'verbatim' AND node.agent_id = $agent
      AND node.kind = 'utterance' ${allowed('node.id')}
    UNION
    SELECT edge.to_memory_id FROM conversation JOIN memory_edges edge ON edge.from_memory_id = conversation.id
    WHERE edge.agent_id = $agent AND edge.relation = 'followed_by'
      AND edge.provenance = 'suzu-memory-extraction-v1' ${allowed('edge.to_memory_id')}
    UNION
    SELECT edge.from_memory_id FROM conversation JOIN memory_edges edge ON edge.to_memory_id = conversation.id
    WHERE edge.agent_id = $agent AND edge.relation = 'followed_by'
      AND edge.provenance = 'suzu-memory-extraction-v1' ${allowed('edge.from_memory_id')}
  )
  SELECT node.id FROM conversation JOIN memory_nodes node ON node.id = conversation.id
  ORDER BY node.event_start, node.id LIMIT 1`).get(parameters)?.id;
}

function sourceContext(repository, source, sourceView) {
  const { metadata = {} } = source;
  const event = metadata.eventMetadata || {};
  const product = metadata.eventSource || event.eventSource;
  if (product?.experienceRef?.experienceId) return ['experience', product.owner, product.experienceRef.experienceId];
  // An unpartitioned shared space is a recurring setting. The ingest worker
  // can read it in different chunks without creating independent settings.
  if (product?.topology?.kind === 'space' && product.spaceId) return ['space', product.owner, product.spaceId];
  if ((product?.topology?.kind === 'direct-user-agent-dm' || event.host?.sessionId || event.memoryWindow?.id)
    && source.occurred_at && sourceCalendarTimeKnown(source)) {
    const anchor = archivedConversationAnchor(repository, source, sourceView);
    if (anchor) return ['conversation', anchor];
  }
  return null;
}

export function preferenceEvidenceContext(repository, memory, sources, episodeIds, { timeZone = repository.timeZone, sourceView = null } = {}) {
  if (episodeIds.length) {
    const id = `episode:${episodeIds[0]}`;
    return { evidenceGroupId: id, contextId: id, contextBasis: "reviewed-episode" };
  }
  const sourceIds = sources.map((source) => source.id).sort();
  const evidenceGroupId = sourceIds.length ? stableSourceGroup(sourceIds) : `memory:${memory.id}`;
  const contexts = sources.map(source => sourceContext(repository, source, sourceView));
  const signatures = new Set(contexts.filter(Boolean).map(value => JSON.stringify(value)));
  if (contexts.every(Boolean) && signatures.size === 1) {
    const [signature] = signatures;
    const [basis] = contexts[0];
    const key = createHash('sha256').update(signature).digest('hex').slice(0, 24);
    return { evidenceGroupId, contextId: `${basis}:${key}`, contextBasis: basis };
  }
  const memoryTime = modelCalendarFields(memory, ['eventDate', 'eventStart'], sources);
  const sourceTimes = sources.map(source => modelCalendarFields(source, ['occurredAt', 'knownAt']));
  const contextDay = calendarDateKey(
    memoryTime.eventDate || memoryTime.eventStart
      || sourceTimes.find(source => source.occurredAt)?.occurredAt
      || sourceTimes.find(source => source.knownAt)?.knownAt,
    timeZone,
  );
  return {
    evidenceGroupId,
    contextId: contextDay ? `day:${contextDay}` : "",
    contextBasis: contextDay ? "natural-day" : "unknown",
  };
}

export function isPreferenceBehaviorObservation(observation, sourceView = null) {
  return observation?.state_family === 'preference' && observation.lifecycle === 'current'
    && observation.qualification === 'qualified' && observation.scope.currentRepresentationLayer === 'inferred'
    && PREFERENCE_BEHAVIOR_SIGNALS.includes(observation.signal) && observation.sourceIds.length > 0
    && (!sourceView || sourceView.observationIds.has(observation.id)
      && observation.sourceIds.every(id => sourceView.sourceIds.has(id)));
}

export function currentPreferenceBehavior(repository, observation, sourceView = null, memory = undefined) {
  if (!isPreferenceBehaviorObservation(observation, sourceView)) return false;
  if (memory === undefined) memory = repository.getMemory(observation.memory_id);
  if (memory?.status !== 'active') return false;
  const sources = new Map(repository.listMemorySources(memory.id).map(source => [source.id, source]));
  return observation.sourceIds.every(id => {
    const source = sources.get(id);
    return isCurrentEvidenceSource(memory, source)
      && (memory.kind !== 'utterance' || source.content === memory.content);
  });
}

export function preferenceObservationProof(repository, observation, sourceView = null) {
  const persisted = { evidenceGroupId: observation.evidence_group_id, contextId: observation.context_id };
  // Reproject source-derived contexts from the current archive. Audit records
  // retain their original hashes and reviewed episode identities.
  const sourceContextId = !persisted.contextId || /^(day|space|unit|batch|conversation|experience):/u.test(persisted.contextId);
  const identity = sourceContextId && observation.sourceIds.length
    ? preferenceEvidenceContext(repository, repository.getMemory(observation.memory_id),
      observation.sourceIds.map(id => repository.getSource(id)).filter(Boolean), [], { sourceView }) : persisted;
  return { ...identity, sourceIds: observation.sourceIds, observedAt: observation.observed_at, signal: observation.signal };
}

export function preferenceProofCounts(support, timeZone) {
  const distinct = values => new Set(values.filter(Boolean)).size;
  const parent = support.map((_, index) => index);
  const root = index => {
    while (parent[index] !== index) index = parent[index];
    return index;
  };
  const known = new Map();
  for (const [index, item] of support.entries()) {
    if (!item.evidenceGroupId) continue;
    const keys = [`group:${item.evidenceGroupId}`, ...(item.sourceIds || []).map(id => `source:${id}`)];
    for (const key of keys) {
      if (known.has(key)) parent[root(index)] = root(known.get(key));
      else known.set(key, index);
    }
  }
  const groups = [...Map.groupBy(support.map((item, index) => ({ item, root: root(index) }))
    .filter(({ item }) => item.evidenceGroupId), row => row.root).values()];
  const representatives = groups.map(group => group.find(({ item }) => item.contextId)?.item || group[0].item);
  return {
    independentSupport: groups.length,
    distinctSupportContexts: distinct(representatives.map(item => item.contextId)),
    distinctSupportDays: distinct(representatives.map(item => dateKeyInTimeZone(item.observedAt, timeZone))),
    choiceEvidenceCount: groups.filter(group => group.some(({ item }) => item.signal === 'active_choice')).length,
  };
}

export function satisfiesPreferenceProof(level, proof, minimum = {}) {
  const { independentSupport, distinctSupportContexts, distinctSupportDays, choiceEvidenceCount } = proof;
  if (level === 'stable_preference') {
    return independentSupport>=(minimum.minimumStableIndependentSupport??3)
      && distinctSupportContexts>=(minimum.minimumStableDistinctContexts??2)
      && distinctSupportDays>=(minimum.minimumStableDistinctDays??2)
      && choiceEvidenceCount>=(minimum.minimumChoiceEvidenceForStable??1);
  }
  if (level === 'selection_tendency') return independentSupport>=(minimum.minimumSelectionEvidence??2)
    && distinctSupportContexts>=(minimum.minimumSelectionContexts??2);
  if (level === 'situational_tolerance') return independentSupport>=(minimum.minimumToleranceEvidence??2)
    && distinctSupportContexts>=(minimum.minimumToleranceContexts??2);
  return true;
}
