import path from 'node:path';
import { createRetrievalQueryPlan } from './query-plan.mjs';
import { selectRetrievalContext } from './context-selection.mjs';
import { applyRawEvidencePolicy, compareCandidateRank, fuseCandidateLanes, hasExplicitScoreMultiplier,
  isPotentialNeighborBoostedUtterance, isRawEvidenceMemory } from './candidate-selection.mjs';
export { fuseCandidateLanes } from './candidate-selection.mjs';
import { boundedText, deliveredSources, renderRecallCandidate, closedStateLabel, renderRecallOutput, createRecallPersonProjection } from './context-renderer.mjs';
import { aggregateComparableSourceOrder, createStateReadView, isProvisionalMemory as isProvisionalNode, reportedStateEvidenceAvailable,
  readStructureAvailability, REAL_WORLD_COMPATIBLE_FRAMES, UTTERANCE_EMBEDDING_MINIMUM_WEIGHT,
  readRetrievalCacheStamp, resolveSearchReferenceTime, eventSourceCalendarDate,
  eventSourceOf, isEventSourceActorTemporary, isEventSourceSenderTemporary,
  createPersonFactView, boundActorEntity,
  memoryPersonText, projectIndexedParticipantTexts,
  createEventSourceView, DEFAULT_MEMORY_TIME_ZONE, MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';

import { prepareLexicalQuery, recallCorePhrases } from "./query.mjs";
import { buildOrdinarySeedCandidates, createSeedLexicalScorer, seedRoutingAudit } from "./seed-routes.mjs";
import { collectBm25SeedScores } from "./bm25-route.mjs";
import { entitySeedScores, isPersonEntity, prepareEntitySearchIndex } from './entity-route.mjs';
import { vectorScores } from './vector-route.mjs';
import { memoryWithinCalendarWindow, rankTemporalCandidates, temporalDueReminderCandidates, temporalOverviewCandidates } from './temporal-ranking.mjs';
import { prefilterCandidateIds } from './candidate-prefilter.mjs';
import { createNodeReader, createRecallEligibility } from './node-reader.mjs';
import { appliedPlasticityAudit, memoryAccessibilityAdjustment, normalizeAppliedPlasticityOptions } from "./plasticity-ranking.mjs";
import { affectiveBiasAudit, buildAffectiveCandidateAdjustments, normalizeAffectiveBiasOptions } from "./affective-ranking.mjs";
import { naturalDecayAudit, normalizeNaturalDecayOptions } from "./natural-decay.mjs";
import { buildRecallReactivationAdjustments, normalizeRecallReactivationOptions, recallReactivationAudit } from "./recall-reactivation.mjs";

const sourceAuthoritySchemas = new Map();
const entitySearchIndexes = new Map();
const MAX_RETRIEVAL_CACHE_ENTRIES = 16;

function cachedRetrievalRead(entries, key, version, readVersion, read) {
  if (key == null || version == null) return read();
  const cached = entries.get(key);
  if (cached?.version === version) {
    entries.delete(key);
    entries.set(key, cached);
    return cached.value;
  }
  const value = read();
  if (readVersion() === version) {
    entries.delete(key);
    if (entries.size >= MAX_RETRIEVAL_CACHE_ENTRIES) entries.delete(entries.keys().next().value);
    entries.set(key, { version, value });
  }
  return value;
}

export const DEFAULT_RETRIEVAL_OPTIONS = Object.freeze({
  timeZone: DEFAULT_MEMORY_TIME_ZONE,
  temporalWeight: 0.35,
  maximumCandidates: 20,
  maximumReturnedCandidates: 5,
  includeCandidateContext: false,
  maximumContextChars: 24_000,
  maximumContextMemories: 5,
  maximumChainDepth: 3,
  minimumChainPathScore: 0.3,
  minimumActivationContribution: 0.12,
  maximumActivationWork: 100,
  maximumConvergenceCandidates: 50,
  fanoutSuppressionExponent: 0.5,
  minimumVectorSimilarity: 0.42,
  strongVectorSimilarity: 0.5,
  minimumLexicalScore: 4,
  strongLexicalScore: 4,
  maximumBm25Queries: 8,
  maximumBm25ResultsPerQuery: 20,
  minimumBm25CorroborationScore: 0.55,
  strongBm25Score: 0.65,
  bm25ContributionWeight: 0.18,
  provisionalScoreMultiplier: 0.9,
  rawEvidenceScoreMultiplier: 0.8,
  companionUtteranceScoreMultiplier: 0.65,
  neighborBoostedUtteranceScoreMultiplier: 0.75,
  minimumDistilledMemories: null,
  maximumRawEvidenceMemories: null,
  sameEntitySiblingCosineThreshold: 0.84,
  recallReactivation: Object.freeze({ enabled: false }),
  naturalDecay: Object.freeze({ enabled: false }),
  heading: "",
  guidance: "",
});

function clean(value) {
  return String(value ?? "").trim();
}

function normalizeWorldScope(world = {}, allowCrossWorld = false) {
  const value = world && typeof world === "object" && !Array.isArray(world) ? world : {};
  const id = clean(value.id || value.worldId);
  const frame = clean(value.frame || value.worldFrame);
  return {
    id,
    frame,
    reality: clean(value.reality) || ((id || frame) && (!frame || REAL_WORLD_COMPATIBLE_FRAMES.includes(frame)) ? 'real' : ''),
    allowCrossWorld: Boolean(allowCrossWorld || value.allowCrossWorld),
  };
}

function parseJson(value, fallback = {}) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function retrievalTracePayload({
  agentId,
  query,
  resultStatus,
  retrievalMode = "",
  seedIds = [],
  selectedIds = [],
  paths = [],
  matchedEntities = [],
  context = "",
  candidateCount = 0,
  vectorStatus = "",
  metadata = {},
}) {
  return {
    agentId,
    queryText: query,
    resultStatus,
    retrievalMode,
    seedIds,
    selectedIds,
    paths,
    matchedEntityIds: matchedEntities.map((entity) => entity.entityId),
    contextChars: context.length,
    candidateCount,
    vectorStatus,
    metadata,
  };
}

function loadPendingProvisionalNodes(repository, agentId) {
  if (typeof repository.listPendingProvisionalMemories !== "function") return [];
  return repository.listPendingProvisionalMemories(agentId, { limit: Infinity })
    .map((node) => ({
      ...node,
      confidence: Number(node.confidence),
      importance: Number(node.importance),
      provisional: true,
      provisional_decision_id: clean(node.provisionalDecisionId),
      provisional_reason_codes: Array.isArray(node.provisionalReasonCodes)
        ? node.provisionalReasonCodes
        : [],
    }));
}

function provisionalCandidateReview(node, scoreMultiplier) {
  return isProvisionalNode(node) ? {
    reviewDecisionId: clean(node.provisional_decision_id), scoreMultiplier,
    epistemicStatus: clean(node.metadata?.epistemicStatus) || 'agent_impression',
  } : null;
}

function applyProvisionalCandidatePolicy(candidates, options) {
  const multiplier = Math.max(0, Math.min(
    1,
    Number(options.provisionalScoreMultiplier) || 0.9,
  ));
  return candidates.map((candidate) => {
    if (!isProvisionalNode(candidate.node)) return candidate;
    const before = Number(candidate.score || 0);
    const score = before * multiplier;
    return {
      ...candidate,
      score,
      provisional: provisionalCandidateReview(candidate.node, multiplier),
      routeContributions: {
        ...(candidate.routeContributions || {}),
        "provisional-review": score - before,
      },
    };
  }).sort(compareCandidateRank);
}

function loadAccessibilityAdjustments(repository, agentId, plasticityPolicy) {
  if (!plasticityPolicy?.enabled) return new Map();
  return new Map(repository.listMemoryAccessibilityStates(agentId, {
    policyVersions: plasticityPolicy.memory.allowedPolicyVersions,
  }).map((state) => [
    state.memory_id,
    memoryAccessibilityAdjustment(state, plasticityPolicy),
  ]).filter(([, adjustment]) => Boolean(adjustment)));
}

function hasSourceAuthoritySchema(database) {
  const tables = database.prepare(`SELECT COUNT(*) AS count FROM sqlite_schema
    WHERE type = 'table' AND name IN ('memory_nodes', 'memory_sources')`).get();
  return tables.count === 2 && database.prepare('PRAGMA table_info(memory_sources)').all().some(column => column.name === 'authority');
}

function loadRecallSources(database, schemaKey, agentId, memoryIds, allowsSource, timeZone) {
  const authorities = new Map(), sourceDates = new Map(), sourceOrderByMemoryId = new Map();
  const ids = [...new Set(memoryIds.map(clean).filter(Boolean))];
  const result = {
    sourceAuthoritiesByMemoryId: authorities,
    sourceDatesByMemoryId: sourceDates,
    sourceOrderByMemoryId,
  };
  if (!ids.length) return result;
  const readSchemaVersion = () => database.prepare('PRAGMA schema_version').get().schema_version;
  if (!cachedRetrievalRead(sourceAuthoritySchemas, schemaKey, readSchemaVersion(), readSchemaVersion,
    () => hasSourceAuthoritySchema(database))) return result;
  const placeholders = ids.map(() => "?").join(", ");
  const sourcesByMemoryId = new Map();
  for (const row of database.prepare(`
    SELECT link.memory_id, link.source_id, link.authority,
           memory.kind AS memory_kind,
           json_extract(memory.metadata_json, '$.eventTimeSourceId') AS event_time_source_id,
           source.occurred_at, source.known_at, source.lifecycle, source.metadata_json
    FROM memory_sources AS link
    JOIN memory_nodes AS memory ON memory.id = link.memory_id
    LEFT JOIN source_records AS source ON source.id = link.source_id AND source.agent_id = memory.agent_id
    WHERE memory.agent_id = ? AND link.memory_id IN (${placeholders}) AND ${reportedStateEvidenceAvailable('link')}
    ORDER BY link.memory_id ASC, link.source_id ASC
  `).all(agentId, ...ids)) {
    if (allowsSource && !allowsSource(row.memory_id, row.source_id)) continue;
    if (!authorities.has(row.memory_id)) authorities.set(row.memory_id, []);
    const values = authorities.get(row.memory_id);
    const authority = clean(row.authority);
    if (authority && !values.includes(authority)) values.push(authority);
    if (row.lifecycle === 'active') {
      const metadata = parseJson(row.metadata_json);
      if (!sourcesByMemoryId.has(row.memory_id)) sourcesByMemoryId.set(row.memory_id, []);
      sourcesByMemoryId.get(row.memory_id).push({
        id: row.source_id,
        lifecycle: row.lifecycle,
        occurred_at: row.occurred_at,
        known_at: row.known_at,
        metadata,
      });
      if (row.memory_kind === 'event' && row.source_id === row.event_time_source_id && row.occurred_at) {
        const date = eventSourceCalendarDate({ ...row, metadata }, timeZone);
        if (date) sourceDates.set(row.memory_id, date);
      }
    }
  }
  for (const [memoryId, sources] of sourcesByMemoryId) {
    const order = aggregateComparableSourceOrder(sources);
    if (order) sourceOrderByMemoryId.set(memoryId, order);
  }
  return result;
}

const RECALL_LINK_ORDER = Object.freeze({
  supersedes: 0,
  corrects: 1,
  completes: 2,
  cancels: 3,
  established_from: 4,
});

function sortRecallLinks(links) {
  return links.sort((left, right) => (
    (left.direction === 'outgoing' ? 0 : 1) - (right.direction === 'outgoing' ? 0 : 1)
    || (RECALL_LINK_ORDER[left.relation] ?? 9) - (RECALL_LINK_ORDER[right.relation] ?? 9)
    || left.targetMemoryId.localeCompare(right.targetMemoryId)
  ));
}

function loadRecallRelationLinks(database, agentId, memoryIds, visibleMemoryIds, prefetchMemoryIds, revisionEvidenceAvailable) {
  const revisionLinksByMemoryId = new Map();
  const provenanceLinksByMemoryId = new Map();
  const ids = [...new Set(memoryIds.map(clean).filter(Boolean))];
  if (!ids.length) return { revisionLinksByMemoryId, provenanceLinksByMemoryId };
  const idSet = new Set(ids);
  const rawEdges = database.prepare(`
    WITH targets(id) AS (SELECT value FROM json_each(?))
    SELECT edge.id, edge.from_memory_id, edge.to_memory_id, edge.relation, edge.metadata_json
    FROM targets
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_from
      ON edge.agent_id = ? AND edge.from_memory_id = targets.id
     AND edge.relation IN ('supersedes', 'corrects', 'completes', 'cancels', 'established_from')
    WHERE ${reportedStateEvidenceAvailable('edge')}
    UNION ALL
    SELECT edge.id, edge.from_memory_id, edge.to_memory_id, edge.relation, edge.metadata_json
    FROM targets
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_to
      ON edge.agent_id = ? AND edge.to_memory_id = targets.id
     AND edge.relation IN ('supersedes', 'corrects', 'completes', 'cancels', 'established_from')
    WHERE ${reportedStateEvidenceAvailable('edge')}
  `).all(JSON.stringify(ids), agentId, agentId);
  if (!rawEdges.length) return { revisionLinksByMemoryId, provenanceLinksByMemoryId };
  const edges = [...new Map(rawEdges.map(edge => [edge.id, edge])).values()];
  prefetchMemoryIds?.prefetch?.(edges.flatMap(edge => [edge.from_memory_id, edge.to_memory_id]));
  const seen = new Set();
  const push = (map, ownerId, entry) => {
    const key = `${ownerId}|${entry.relation}|${entry.direction}|${entry.targetMemoryId}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!map.has(ownerId)) map.set(ownerId, []);
    map.get(ownerId).push(entry);
  };
  for (const edge of edges) {
    if (revisionEvidenceAvailable && !revisionEvidenceAvailable(edge)) continue;
    if (visibleMemoryIds && (!visibleMemoryIds.has(edge.from_memory_id) || !visibleMemoryIds.has(edge.to_memory_id))) continue;
    const targetMap = edge.relation === 'established_from' ? provenanceLinksByMemoryId : revisionLinksByMemoryId;
    if (idSet.has(edge.from_memory_id)) {
      push(targetMap, edge.from_memory_id, {
        relation: edge.relation,
        direction: 'outgoing',
        targetMemoryId: edge.to_memory_id,
      });
    }
    if (idSet.has(edge.to_memory_id)) {
      push(targetMap, edge.to_memory_id, {
        relation: edge.relation,
        direction: 'incoming',
        targetMemoryId: edge.from_memory_id,
      });
    }
  }
  for (const links of revisionLinksByMemoryId.values()) sortRecallLinks(links);
  for (const links of provenanceLinksByMemoryId.values()) sortRecallLinks(links);
  return { revisionLinksByMemoryId, provenanceLinksByMemoryId };
}

function findUtteranceIdsWithFollowedByNeighbors(database, agentId, candidates, eligibleMemoryIds, options) {
  const targetById = new Map();
  for (const candidate of candidates) {
    if (isPotentialNeighborBoostedUtterance(candidate, options)) {
      targetById.set(candidate.node.id, candidate.node);
    }
  }
  const result = new Set();
  if (!targetById.size) return result;
  const rows = database.prepare(`
    WITH targets(id) AS (SELECT value FROM json_each(?))
    SELECT edge.from_memory_id AS target_id, neighbor.id AS neighbor_id,
           neighbor.world_id, neighbor.world_frame, neighbor.reality
    FROM targets
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_from
      ON edge.agent_id = ? AND edge.from_memory_id = targets.id
     AND edge.relation = 'followed_by' AND edge.weight >= ?
    CROSS JOIN memory_nodes AS neighbor
      ON neighbor.agent_id = edge.agent_id AND neighbor.id = edge.to_memory_id
    WHERE neighbor.kind = 'utterance' AND neighbor.status = 'active'
    UNION ALL
    SELECT edge.to_memory_id AS target_id, neighbor.id AS neighbor_id,
           neighbor.world_id, neighbor.world_frame, neighbor.reality
    FROM targets
    CROSS JOIN memory_edges AS edge INDEXED BY memory_edges_to
      ON edge.agent_id = ? AND edge.to_memory_id = targets.id
     AND edge.relation = 'followed_by' AND edge.weight >= ?
    CROSS JOIN memory_nodes AS neighbor
      ON neighbor.agent_id = edge.agent_id AND neighbor.id = edge.from_memory_id
    WHERE neighbor.kind = 'utterance' AND neighbor.status = 'active'
  `).all(
    JSON.stringify([...targetById.keys()]),
    agentId,
    UTTERANCE_EMBEDDING_MINIMUM_WEIGHT,
    agentId,
    UTTERANCE_EMBEDDING_MINIMUM_WEIGHT,
  );
  for (const row of rows) {
    if (result.has(row.target_id) || row.neighbor_id === row.target_id) continue;
    const target = targetById.get(row.target_id);
    if (!target) continue;
    if (row.world_id !== target.world_id || row.world_frame !== target.world_frame || row.reality !== target.reality) {
      continue;
    }
    if (eligibleMemoryIds && !eligibleMemoryIds.has(row.neighbor_id)) continue;
    result.add(row.target_id);
  }
  return result;
}

function collectUtteranceNeighborIds(neighborsById) {
  if (!neighborsById?.size) return [];
  return [...neighborsById.values()].flatMap(({ before = [], after = [] }) => (
    [...before, ...after].map(node => node.id)
  ));
}

function matchedRouteStatus(candidates, convergenceCandidates, route) {
  if (candidates.some((candidate) => (
    candidate.routeMatches?.some((match) => match.route === route)
  ))) return "matched";
  if (convergenceCandidates.some((candidate) => (
    candidate.routeMatches?.some((match) => match.route === route)
  ))) return "supporting-only";
  return "no-match";
}

export async function retrieveMemories({
  databasePath = ':memory:', agentId, query, time, anchorMemoryIds = [], now = new Date(), embeddingProvider = null,
  usageLedgerPath = '', queryPerspective = {}, world = {}, allowCrossWorld = false,
  sourceScope = null, signal = null, personEntityIds = [], options: overrides = {},
} = {}) {
  signal?.throwIfAborted();
  const normalizedAgentId = clean(agentId), normalizedQuery = clean(query);
  if (!normalizedAgentId) throw new Error('retrieveMemories 需要 agentId。');
  if (!normalizedQuery) throw new Error('retrieveMemories 需要 query。');
  const searchTime = resolveSearchReferenceTime(now, 'now');
  const executionTime = searchTime.value;
  const options = { ...DEFAULT_RETRIEVAL_OPTIONS, ...overrides };
  const companionUtteranceMultiplierExplicit = hasExplicitScoreMultiplier(overrides?.companionUtteranceScoreMultiplier);
  const worldScope = normalizeWorldScope(world, allowCrossWorld);
  const plasticityPolicy = normalizeAppliedPlasticityOptions(options.plasticity);
  const recallPolicy = normalizeRecallReactivationOptions(options.recallReactivation);
  const decayPolicy = normalizeNaturalDecayOptions(options.naturalDecay);
  const affectivePolicy = normalizeAffectiveBiasOptions(options.affectiveBias);
  const { retrievalQuery, temporal, calendarQuery, calendarWindow, calendarOverview, dueReminderWindow } = createRetrievalQueryPlan({
    query: normalizedQuery, time, now: executionTime, timeZone: options.timeZone, strictCalendar: options.strictCalendar });
  const requestedAnchors = [...new Set((Array.isArray(anchorMemoryIds) ? anchorMemoryIds : [])
    .map(clean).filter(Boolean))];
  const resolvedDatabasePath = databasePath === ':memory:' ? databasePath : path.resolve(databasePath);
  const database = openMemoryDatabase(resolvedDatabasePath, { readOnly: true });
  let sourceView = null, transaction = false;
  try {
    if (sourceScope) { database.exec('BEGIN'); transaction = true; }
    const base = new MemoryRepository(database);
    sourceView = sourceScope ? createEventSourceView(base, sourceScope, normalizedAgentId) : null;
    const repository = sourceView ? new Proxy(base, { get(target, key) {
      if (key === 'getCurrentCanonicalMemory') return (...args) => {
        const node = target[key](...args); return sourceView.allows(node) ? node : null;
      };
      if (key === 'expand') return (agent, ids, settings) => target.expand(agent, ids,
        { ...settings, allowedMemoryIds: sourceView.memoryIds });
      if (key === 'listEmbeddings') return (agent, model, settings) => target.listEmbeddings(agent, model, { ...settings, sourceView });
      const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
    } }) : base;
    const accessibility = loadAccessibilityAdjustments(repository, normalizedAgentId, plasticityPolicy);
    const recallStates = recallPolicy.enabled ? repository.listMemoryRecallReactivationStates(normalizedAgentId,
      { policyVersions: [recallPolicy.configurationVersion] }) : [];
    const reactivation = buildRecallReactivationAdjustments(recallStates, executionTime, recallPolicy, options.timeZone);
    const reader = createNodeReader(database, normalizedAgentId, options);
    if (!transaction) { database.exec('BEGIN'); transaction = true; }
    const { unavailable: unavailableSummaries, materials: structureMaterials } =
      readStructureAvailability(repository, normalizedAgentId, sourceView?.structureMaterials);
    const provisional = loadPendingProvisionalNodes(repository, normalizedAgentId);
    const eligible = createRecallEligibility(database, normalizedAgentId, { reader, provisional,
      unavailable: unavailableSummaries, sourceView, world: worldScope, cutoffDate: temporal.cutoffDate,
      anchors: requestedAnchors, timeZone: options.timeZone, calendarWindow });
    const { nodeById, disputes, laterReports } = eligible;
    const personWorld = !worldScope.allowCrossWorld && worldScope.reality
      ? { reality: worldScope.reality, ...(worldScope.id && { worldId: worldScope.id }),
        ...(worldScope.frame && { worldFrame: worldScope.frame }) } : undefined;
    const personAt = temporal.cutoffDate
      ? (searchTime.precision === 'timestamp'
        ? searchTime.date.getTime()
        : searchTime.precision === 'date'
          ? Date.parse(`${searchTime.value}T23:59:59.999Z`)
          : undefined)
      : undefined;
    const personView = { world: personWorld, sourceView, at: personAt };
    let personIds = null;
    if (personEntityIds.length) {
      const { people, facts } = createPersonFactView(repository, normalizedAgentId, personEntityIds, personView);
      const selected = new Set(personEntityIds.flatMap(id => people.get(id)?.memberIds || []));
      personIds = new Set(repository.listEntityMemoryReferences({ agentId: normalizedAgentId, entityIds: [...selected],
        statuses: ['active', 'superseded', 'disputed', 'archived'] }).map(ref => ref.memoryId));
      for (const fact of facts) personIds.add(fact.source_memory_id);
    }
    const eligibleMemoryIds = eligible.selection({ ids: personIds, window: calendarWindow });
    const affective = buildAffectiveCandidateAdjustments({ repository, agentId: normalizedAgentId, policy: affectivePolicy, eligibleMemoryIds });
    const routes = [{ name: calendarWindow ? 'calendar-topic' : 'original',
      query: calendarWindow && !eligibleMemoryIds.size ? '' : retrievalQuery, eligibleMemoryIds }];
    const calendar = calendarQuery && eligible.selection({ ids: personIds, window: calendarQuery });
    if (calendar?.size) routes.push({ name: 'calendar-topic', query: calendarQuery.text, eligibleMemoryIds: calendar });
    const vectors = await vectorScores({ repository, agentId: normalizedAgentId, routes,
      embeddingProvider, usageLedgerPath, now: searchTime.date || new Date(), eligibleMemoryIds,
      scopedEmbeddingIds: (calendarWindow && routes[0].query) || (sourceView && eligibleMemoryIds.size <= 256) ? eligibleMemoryIds.ids() : null,
      embeddingCache: options.embeddingCache !== false, embeddingCacheMaxBytes: options.embeddingCacheMaxBytes, signal });
    signal?.throwIfAborted();
    const readEntityStamp = () => readRetrievalCacheStamp(database, 'retrieval-entity-revision');
    const entityStamp = readEntityStamp();
    const databaseKey = entityStamp?.identity ? [resolvedDatabasePath, entityStamp.identity] : null;
    const entityIndex = cachedRetrievalRead(entitySearchIndexes, databaseKey && JSON.stringify([...databaseKey, normalizedAgentId]),
      entityStamp?.revision, () => readEntityStamp()?.revision, () => prepareEntitySearchIndex(repository, normalizedAgentId));
    const participantText = new Map();
    // Both queries use identical admission rules. The date branch changes
    // only its query and eligible records; scores are fused after admission.
    const searched = routes.map((route, index) => {
      const entities = entitySeedScores(repository, normalizedAgentId, route.query, entityIndex,
        { eligibleMemoryIds: route.eligibleMemoryIds, nodeById, queryPerspective, view: personView, personEntityIds });
      const personNames = [...(queryPerspective.speakerNames || []), ...(queryPerspective.addresseeNames || []),
        ...entities.resolvedPersonLabels];
      const preparedQuery = prepareLexicalQuery(entities.lexicalQuery, { personNames, roleNames: entities.roleLabels });
      const personOnlyIds = new Set(entities.matches.filter(isPersonEntity)
        .flatMap(match => [...match.directMemoryIds, ...match.actorMemoryIds]).filter(id => !entities.topicalIds.has(id)));
      const bm25 = collectBm25SeedScores({ repository, agentId: normalizedAgentId, query: entities.lexicalQuery, preparedQuery,
        entityLabels: entities.entityLabels,
        maximumQueries: options.maximumBm25Queries, maximumResultsPerQuery: options.maximumBm25ResultsPerQuery,
        eligibleMemoryIds: route.eligibleMemoryIds, worldId: worldScope.allowCrossWorld ? '' : worldScope.id,
        worldFrame: worldScope.allowCrossWorld ? '' : worldScope.frame });
      const vector = vectors[index];
      const scopedVectors = vector.scores;
      const coarse = prefilterCandidateIds(database, normalizedAgentId, preparedQuery,
        { bm25Scores: bm25.scores, vectorScores: scopedVectors, entityScores: entities.scores },
        { ...options, sqlPrefilterThreshold: options.sqlPrefilterThreshold ?? 0 }, route.eligibleMemoryIds.size, route.eligibleMemoryIds);
      const ids = coarse ? [...coarse, ...provisional.map(node => node.id), ...requestedAnchors] : undefined;
      const candidateNodes = eligible.load(route.eligibleMemoryIds, ids);
      reader.hydrate(candidateNodes);
      const conceptLabels = repository.listMemoryConceptLabels({ agentId: normalizedAgentId,
        memoryIds: candidateNodes.map(node => node.id) });
      projectIndexedParticipantTexts(repository, normalizedAgentId, candidateNodes, participantText);
      const scoreLexical = createSeedLexicalScorer(preparedQuery, { includeQuestions: true, conceptLabels, participantText });
      const specific = new Map();
      if (temporal.matched && temporal.precision === 'exact' && decayPolicy.enabled
        && recallCorePhrases(temporal.remainingQuery).length) {
        for (const node of candidateNodes) {
          if (['utterance', 'topic', 'reflection'].includes(node.kind) || !entities.scores.has(node.id)
            || !memoryWithinCalendarWindow(node, temporal, options.timeZone)) continue;
          const lexical = scoreLexical(node);
          if (lexical.exactPhrase || lexical.score >= Number(options.strongLexicalScore) && lexical.overlap >= 2) {
            specific.set(node.id, { time: true, entity: true, content: true });
          }
        }
      }
      const provisionalCandidates = applyProvisionalCandidatePolicy(buildOrdinarySeedCandidates({
        nodes: candidateNodes, query: route.query, preparedQuery, scoreLexical,
        bm25Scores: bm25.scores, vectorScores: scopedVectors, entityScores: entities.scores,
        entityRankingScores: preparedQuery.topicTerms.length && !preparedQuery.subjectOnly ? entities.topicalRankingScores : entities.rankingScores,
        subjectOnlyEntityMemoryIds: personOnlyIds, sparsePersonMemoryIds: entities.sparsePersonMemoryIds,
        namedSpeakerMemoryIds: entities.namedSpeakerMemoryIds, options, includeWeakLexical: true,
        accessibilityAdjustments: accessibility, recallReactivationAdjustments: reactivation,
        naturalDecayPolicy: decayPolicy, now: executionTime,
        naturalDecaySpecificityByMemory: specific, affectiveAdjustments: affective.adjustments,
      }), options);
      const neighborUtteranceIds = findUtteranceIdsWithFollowedByNeighbors(
        database,
        normalizedAgentId,
        provisionalCandidates,
        route.eligibleMemoryIds,
        options,
      );
      const candidates = applyRawEvidencePolicy(provisionalCandidates, {
        ...options,
        companionUtteranceMultiplierExplicit,
        neighborUtteranceIds,
      }).map(candidate => ({ ...candidate, queryRoute: route.name }));
      return { ...route, entities, preparedQuery, scoreLexical, bm25, vector, candidates };
    });
    const { preparedQuery, scoreLexical, bm25 } = searched[0];
    const entities = { matches: [...new Map(searched.flatMap(route => route.entities.matches)
      .map(match => [match.entityId, match])).values()] };
    const vectorIndex = Math.max(0, vectors.findIndex(result => result.status === 'ready'));
    const queryRoutes = searched.map(({ vector: { scores, vectors, ...vector }, ...route }) => ({ name: route.name, query: route.query,
      eligibleMemories: route.eligibleMemoryIds.size, candidateCount: route.candidates.length,
      vector,
      bm25: { status: route.bm25.status, audit: route.bm25.audit },
      ...(route.name === 'calendar-topic' ? { window: temporal.coreWindow } : {}) }));
    const vector = { ...queryRoutes[vectorIndex].vector,
      usageRecorded: vectors.some(result => result.usageRecorded),
      warning: [...new Set(vectors.map(result => result.warning).filter(Boolean))].join('；') };
    let convergenceCandidates = searched.flatMap(route => route.candidates);
    // Topicless calendar browsing can seed records without lexical or vector matches.
    const overview = calendarOverview && (calendarWindow ? eligibleMemoryIds : eligible.selection({ ids: personIds, window: temporal.toleranceWindow }));
    const dueReminder = !overview && dueReminderWindow
      ? (calendar || eligible.selection({ ids: personIds, window: dueReminderWindow })) : null;
    const dateCandidates = overview
      ? temporalOverviewCandidates(eligible.load(overview), temporal, options).slice(0, options.maximumCandidates)
        .map(candidate => ({ ...candidate, score: 0, temporalRanking: undefined }))
      : dueReminder
      ? temporalDueReminderCandidates(eligible.load(dueReminder), temporal, options).slice(0, options.maximumCandidates)
        .map(candidate => ({ ...candidate, score: 0, temporalRanking: undefined }))
      : [];
    reader.hydrate(dateCandidates.map(candidate => candidate.node));
    const anchors = requestedAnchors.filter(id => eligibleMemoryIds.has(id)).map(id => nodeById.get(id)).map(node => ({
      node, score: 1, admission: 'independent', continuationAnchor: true,
      provisional: provisionalCandidateReview(node, 1),
      lexical: { score: 0, overlap: 0, exactPhrase: false, matchedTerms: [], queryTerms: [] },
      routeMatches: [{ route: 'continuation', strength: 'exact', independentlyAdmissible: true,
        rawScore: 1, normalizedScore: 1, contribution: 1 }], routeContributions: { continuation: 1 },
    }));
    const ranked = values => rankTemporalCandidates(values, temporal, options);
    const excluded = new Set(Array.isArray(options.excludedMemoryIds) ? options.excludedMemoryIds : []);
    const included = candidate => !excluded.has(candidate.node.id);
    const freshAnchors = anchors.filter(included);
    const allCandidates = ranked(fuseCandidateLanes([...convergenceCandidates, ...dateCandidates], anchors, Number.MAX_SAFE_INTEGER));
    const convergenceLimit = Math.max(options.maximumCandidates, options.maximumConvergenceCandidates);
    const includedCandidates = allCandidates.filter(included);
    convergenceCandidates = includedCandidates.slice(0, convergenceLimit);
    const overflowDistilledLimit = Math.max(Math.trunc(Number(options.maximumContextMemories) || 0), 16);
    const overflowDistilledCandidates = includedCandidates
      .slice(convergenceLimit)
      .filter(candidate => candidate.admission !== 'convergence-only' && !isRawEvidenceMemory(candidate.node))
      .slice(0, overflowDistilledLimit);
    const candidates = convergenceCandidates.filter(candidate => candidate.admission !== 'convergence-only')
      .slice(0, options.maximumCandidates);
    const primaryCandidate = freshAnchors[0] || candidates[0];
    const traversalCandidates = [...new Map([...anchors, ...allCandidates.slice(0, convergenceLimit)]
      .map(candidate => [candidate.node.id, candidate])).values()];
    const contextMemoryIds = calendarOverview && temporal.source === 'tool-arguments'
      ? new Set([...dateCandidates, ...anchors].map(candidate => candidate.node.id)) : eligibleMemoryIds;
    const preferredMemoryId = temporal.ordering === 'latest'
      ? primaryCandidate?.node.id : undefined;
    const stateView = createStateReadView({ repository, agentId: normalizedAgentId,
      provisionalNodes: provisional, eligibleMemoryIds: contextMemoryIds, sourceView });
    const stateDisplay = {
      closureLabel: node => closedStateLabel(stateView.closurePhase(node), options.language),
      historicalStatusVisible: node => {
        if (!sourceView || !node.metadata?.reportedStateTransitionId || stateView.closurePhase(node)) return true;
        const current = stateView.current(node, { includeClosed: true });
        return Boolean(current && current.id !== node.id);
      },
    };
    const graphMemoryIds = {
      prefetch(ids) {
        const unique = [...new Set(ids)];
        contextMemoryIds.prefetch?.(unique);
        const visible = unique.filter(id => contextMemoryIds.has(id));
        for (let i = 0; i < visible.length; i += 256) reader.load(visible.slice(i, i + 256));
      },
      has(id) {
        if (!contextMemoryIds.has(id)) return false;
        const node = nodeById.get(id);
        return !isProvisionalNode(node) || node.metadata?.epistemicStatus === 'reported_state';
      },
    };
    const speakers = new Map();
    const speakerEntity = node => {
      if (!speakers.has(node.id)) {
        const source = eventSourceOf(node);
        const temporarySpeaker = isEventSourceSenderTemporary(source)
          || isEventSourceActorTemporary(source, node.subject_role, node.subject_key);
        speakers.set(node.id, temporarySpeaker
          ? undefined
          : boundActorEntity(repository, normalizedAgentId, node.subject_role, node.subject_key, node)?.id);
      }
      return speakers.get(node.id);
    };
    const requestedPeople = new Set(entities.matches.filter(match => isPersonEntity(match)).map(match => match.entityId));
    const actorNames = new Map([
      [queryPerspective.speakerKey, queryPerspective.speakerNames?.[0]],
      [queryPerspective.addresseeKey, queryPerspective.addresseeNames?.[0]],
    ].filter(([key, name]) => key && name));
    const chain = (traversalCandidates.some(candidate => candidate.admission !== 'convergence-only') || overflowDistilledCandidates.length > 0)
      ? selectRetrievalContext({ database, repository, reader, structureMaterials, agentId: normalizedAgentId,
      primaryCandidate, candidates, convergenceCandidates, overflowDistilledCandidates, traversalCandidates, graphMemoryIds,
      eligibleMemoryIds: contextMemoryIds, plasticityPolicy, calendarWindow,
      preparedQuery, scoreLexical, embeddingVectors: vectors[vectorIndex].vectors, stateView, preferredMemoryId, disputes, nodeById,
      eligibleSourceIds: sourceView?.sourceIds, allowsSource: sourceView?.allowsSource,
      cutoffDate: temporal.cutoffDate, requestedPeople, speakerEntity, actorNames,
      options: { ...options, companionUtteranceMultiplierExplicit, ...stateDisplay } })
      : { nodes: [], paths: [], activation: null, selection: null, seeds: { enabled: false, candidates: [], connections: [] } };
    signal?.throwIfAborted();
    const returnedCandidates = candidates.slice(0, options.maximumReturnedCandidates);
    const displayIds = [
      ...chain.nodes.map(node => node.id), ...(chain.unfoldedNodes || []).map(node => node.id),
      ...(chain.folded || []).map(({ node }) => node.id),
      ...collectUtteranceNeighborIds(chain.utteranceContextNeighborsById),
      ...collectUtteranceNeighborIds(chain.unfoldedUtteranceContextNeighborsById),
      ...(options.includeCandidateContext ? returnedCandidates.map(candidate => candidate.node.id) : []),
    ];
    const recallSources = loadRecallSources(
      database,
      databaseKey && JSON.stringify(databaseKey),
      normalizedAgentId,
      displayIds,
      sourceView?.allowsSource,
      options.timeZone,
    );
    const recallRelationLinks = loadRecallRelationLinks(
      database,
      normalizedAgentId,
      displayIds,
      {
        has: id => contextMemoryIds.has(id) || (options.includeCandidateContext && eligibleMemoryIds.has(id)),
      },
      eligibleMemoryIds,
      chain.revisionEvidenceAvailable,
    );
    const recallPresentation = { ...recallSources, ...recallRelationLinks };
    const speakerEntityId = boundActorEntity(repository, normalizedAgentId, queryPerspective.speakerRole, queryPerspective.speakerKey, personWorld)?.id;
    const projectPage = createRecallPersonProjection(repository, normalizedAgentId,
      { sourceView, at: personAt, speakerEntityId, language: options.language });
    const visibleField = (node, field) => {
      if (!node[field]) return node[field];
      return projectPage([{ record: { world: node }, value: memoryPersonText(repository, node, field) }]).texts[0];
    };
    const personOptions = { laterReports, personText: (node, field) => memoryPersonText(repository, node, field),
      speakerEntity, projectPage };
    const output = renderRecallOutput(chain, { ...options, ...stateDisplay, ...personOptions, ...recallPresentation,
      showRecallDate: true, actorNames });
    const displayedIds = output.records.map(record => record.memoryId), displayed = new Set(displayedIds);
    const selectedNodes = (output.usedUnfolded ? chain.unfoldedNodes : chain.nodes).filter(node => displayed.has(node.id));
    const selectedMemoryIds = selectedNodes.map(node => node.id);
    const contextSelection = output.usedUnfolded ? chain.unfoldedSelection : chain.selection;
    const folded = output.usedUnfolded ? [] : chain.folded || [];
    const foldedTo = new Map(folded.map(({ node, recipientId }) => [node.id, recipientId]));
    const relations = (chain.relations || []).flatMap(relation => {
      const id = foldedTo.get(relation.toMemoryId);
      if (id && displayed.has(id)) return [{ ...relation, displayMemoryId: id }];
      return displayed.has(relation.toMemoryId) ? [relation] : [];
    });
    const omittedExplanatoryRelations = {};
    for (const [memoryId, count] of chain.omittedRelationsByMemoryId || []) {
      const recipientId = foldedTo.get(memoryId);
      if (displayed.has(memoryId) || (recipientId && displayed.has(recipientId))) {
        omittedExplanatoryRelations[memoryId] = count;
      }
    }
    const hasOmittedExplanatoryRelations = Object.keys(omittedExplanatoryRelations).length > 0;
    const candidateContextMaximum = Math.max(1, Math.trunc(Number(options.maximumContextChars) || 1));
    const candidateContexts = options.includeCandidateContext ? returnedCandidates.map(candidate => {
      const header = options.language === 'en'
        ? `Memory status: ${candidate.node.status}; Reality: ${candidate.node.reality || 'unknown'}; Time status: ${candidate.node.temporal_state || 'unknown'}.\n`
        : `记忆状态：${candidate.node.status}；现实范围：${candidate.node.reality || 'unknown'}；时间性质：${candidate.node.temporal_state || 'unknown'}。\n`;
      if (header.length > candidateContextMaximum) {
        return {
          recallContext: boundedText(header, candidateContextMaximum),
          recallContextTruncated: true,
        };
      }
      const rendered = renderRecallCandidate(candidate.node, {
        ...options, ...personOptions, ...recallPresentation,
        maximumContextChars: Math.max(0, candidateContextMaximum - header.length),
        showRecallDate: laterReports.has(candidate.node.id),
      });
      return {
        recallContext: header + rendered.text,
        recallContextTruncated: rendered.truncated,
      };
    }) : null;
    const outputBudget = candidateContexts
      ? {
          ...output.outputBudget,
          candidateContextTruncationApplied: candidateContexts.some(item => item.recallContextTruncated),
          truncatedCandidateCount: candidateContexts.filter(item => item.recallContextTruncated).length,
        }
      : output.outputBudget;
    const recordsWithSources = records => records.map(({ document, ...record }) => {
      const evidenceSources = record.evidenceSources ?? deliveredSources({ ...record, document });
      return Object.defineProperty({ ...record, evidenceSources,
        ...(sourceView && { eventSources: sourceView.sourcesFor(evidenceSources.map(source => source.memoryId)) }) },
      'document', { value: document });
    });
    const records = recordsWithSources(output.records);
    const evidenceMemoryIds = [...new Set(records.flatMap(record => record.evidenceSources.map(source => source.memoryId)))];
    const explanationMemoryIds = [...new Set([...relations.map(relation => relation.fromMemoryId),
      ...output.records.flatMap(record => record.laterReportMemoryId ? [record.laterReportMemoryId] : [])])]
      .filter(id => !isProvisionalNode(nodeById.get(id)));
    const primary = selectedNodes[0];
    const status = primary ? 'ready' : 'no-match';
    const plannedRoutes = ['lexical', 'bm25', 'entity', ...(temporal.matched ? ['temporal'] : []),
      ...(embeddingProvider ? ['vector'] : []), ...(anchors.length ? ['continuation'] : [])];
    const seedRouting = seedRoutingAudit({ plannedRoutes,
      executedRoutes: plannedRoutes.filter(route => route !== 'bm25' || bm25.status === 'ready'),
      candidates, convergenceCandidates, fullCandidateAudit: options.fullCandidateAudit,
      primaryMemoryId: primary?.id || '', bm25Routing: bm25.audit,
      routeStatus: { lexical: matchedRouteStatus(candidates, convergenceCandidates, 'lexical'),
        bm25: bm25.status === 'ready' ? matchedRouteStatus(candidates, convergenceCandidates, 'bm25') : bm25.status,
        entity: entities.matches.length ? 'matched' : 'no-match',
        vector: vector.status === 'ready' ? matchedRouteStatus(candidates, convergenceCandidates, 'vector') : vector.status,
        ...(temporal.matched ? { temporal: convergenceCandidates.some(candidate => candidate.temporalRanking?.timeScore > 0)
          ? 'matched' : 'no-match' } : {}) } });
    const provisionalIds = selectedNodes.filter(isProvisionalNode).map(node => node.id);
    const paths = chain.paths.filter(path => displayed.has(path.memoryId));
    const retrievalMode = anchors.length ? 'continuation' : primary?.kind === 'utterance'
      ? vector.status === 'ready' ? 'episodic-hybrid' : 'episodic-lexical'
      : vector.status === 'ready' ? 'hybrid' : entities.matches.length ? 'entity-lexical' : 'lexical';
    const trace = retrievalTracePayload({ agentId: normalizedAgentId, query: normalizedQuery,
      resultStatus: status, retrievalMode, seedIds: chain.seeds.candidates.map(candidate => candidate.node.id),
      selectedIds: [...new Set([...selectedNodes.filter(node => !isProvisionalNode(node)).map(node => node.id), ...explanationMemoryIds])], paths,
      matchedEntities: entities.matches, context: output.context, candidateCount: returnedCandidates.length,
      vectorStatus: vector.status, metadata: {
        temporal, seedRouting, queryRoutes, displayedMemoryIds: displayedIds, evidenceMemoryIds, provisionalMemoryIds: provisionalIds,
        explanatoryRelations: relations,
        ...(hasOmittedExplanatoryRelations ? { omittedExplanatoryRelations } : {}),
        recalledMemoryIds: displayedIds.filter(id => !provisionalIds.includes(id)),
        focusMemoryId: primary?.id || '', continuationMemoryId: selectedNodes.at(-1)?.id || '',
        continuationAnchorIds: anchors.map(candidate => candidate.node.id),
        contextSelection, activationField: chain.activation, outputBudget,
        plasticity: { ...appliedPlasticityAudit(plasticityPolicy), loadedMemoryStateCount: accessibility.size,
          adjustedCandidateCount: candidates.filter(candidate => candidate.accessibility).length,
          adjustedEdgeTraversalCount: chain.activation?.plasticity?.adjustedEdgeTraversalCount || 0 },
        recallReactivation: recallReactivationAudit(recallPolicy, { loadedStateCount: reactivation.size,
          adjustedCandidateCount: candidates.filter(candidate => candidate.recallReactivation).length }),
        naturalDecay: naturalDecayAudit(decayPolicy, {
          adjustedCandidateCount: candidates.filter(candidate => candidate.naturalDecay?.scoreAdjustment).length,
          bypassedCandidateCount: candidates.filter(candidate => candidate.naturalDecay?.bypassed).length }),
        affectiveBias: affectiveBiasAudit(affectivePolicy, { ...affective,
          adjustedCandidateCount: candidates.filter(candidate => candidate.affectiveBias).length }),
      } });
    const result = { status, query: normalizedQuery, temporal, searchedMemories: eligibleMemoryIds.size, retrievalMode,
      candidates: returnedCandidates.map((candidate, index) => ({ memoryId: candidate.node.id,
        matchedMemoryId: candidate.node.id, kind: candidate.node.kind,
        title: visibleField(candidate.node, 'title'), content: visibleField(candidate.node, 'content'),
        score: candidate.score, lexicalScore: candidate.lexical?.score || 0,
        lexicalOverlap: candidate.lexical?.overlap || 0, exactPhrase: Boolean(candidate.lexical?.exactPhrase),
        vectorSimilarity: Number.isFinite(candidate.similarity) ? candidate.similarity : null,
        bm25Score: Number(candidate.bm25?.normalizedScore || 0), entityScore: candidate.entityScore || 0,
        admission: candidate.admission, routeMatches: candidate.routeMatches, queryRoute: candidate.queryRoute,
        retrievalLane: candidate.retrievalLane, laneRank: candidate.laneRank,
        bm25MatchedQueryCount: Number(candidate.bm25?.matchedQueryCount || 0),
        provisionalReview: candidate.provisional ? { reviewDecisionId: candidate.provisional.reviewDecisionId,
          epistemicStatus: candidate.provisional.epistemicStatus, scoreMultiplier: candidate.provisional.scoreMultiplier,
          reasonCodes: [...(candidate.node.provisional_reason_codes || [])] } : null,
        temporalRanking: candidate.temporalRanking, accessibility: candidate.accessibility,
        recallReactivation: candidate.recallReactivation || null,
        naturalDecay: candidate.naturalDecay ? { ...candidate.naturalDecay, bypassed: Boolean(candidate.naturalDecay.bypassed) } : null,
        affectiveBias: candidate.affectiveBias || null, provisional: Boolean(candidate.provisional),
        ...(candidate.neighborBoostedUtterance ? { neighborBoostedUtterance: true } : {}),
        ...(candidateContexts ? {
          ...candidateContexts[index],
          ...(recallSources.sourceOrderByMemoryId.get(candidate.node.id)
            ? { sourceOrder: recallSources.sourceOrderByMemoryId.get(candidate.node.id) } : {}),
          ...(recallRelationLinks.revisionLinksByMemoryId.get(candidate.node.id)?.length
            ? { revisionLinks: recallRelationLinks.revisionLinksByMemoryId.get(candidate.node.id) } : {}),
          ...(recallRelationLinks.provenanceLinksByMemoryId.get(candidate.node.id)?.length
            ? { provenanceLinks: recallRelationLinks.provenanceLinksByMemoryId.get(candidate.node.id) } : {}),
          ...(sourceView ? { eventSources: sourceView.sourcesFor([candidate.node.id, laterReports.get(candidate.node.id)?.id].filter(Boolean)) } : {}),
        } : {}),
      })),
      records,
      fragments: primary ? [{ memoryId: primary.id, memoryIds: displayedIds, memoryType: primary.kind,
        provisional: isProvisionalNode(primary), provisionalReviewDecisionId: primary.provisional_decision_id || '', text: output.text,
        evidenceIds: selectedNodes.filter(node => node.kind === 'utterance').map(node => node.id),
        ...(sourceView ? { eventSources: sourceView.sourcesFor(evidenceMemoryIds) } : {}) }] : [],
      context: output.context, personAt, speakerEntityId, language: options.language, guidance: options.guidance,
      outputBudget, matchedEntities: entities.matches,
      disclosureLevel: !primary ? 'none' : primary.kind === 'utterance' ? 'evidence'
        : selectedNodes.length > 1 ? 'related-memories' : 'conclusion', vector,
      bm25: { status: bm25.status, audit: bm25.audit }, trace, seedRouting, queryRoutes,
      graph: { seedId: chain.seeds.candidates[0]?.node.id || primaryCandidate?.node.id || '', nodeIds: selectedMemoryIds,
        relations,
        ...(hasOmittedExplanatoryRelations ? { omittedExplanatoryRelations } : {}),
        edgeIds: [...new Set(paths.flatMap(path => path.edges.map(edge => edge.edgeId)))],
        selectedMemoryIds, paths, activationField: chain.activation, contextSelection,
        evidenceMemoryIds: selectedNodes.filter(node => node.kind === 'utterance').map(node => node.id),
        convergedSeeds: chain.seeds.enabled ? { memoryIds: chain.seeds.candidates.map(candidate => candidate.node.id),
          connections: chain.seeds.connections } : null },
    };
    if (output.unfoldedRecords) Object.defineProperty(result, 'unfoldedRecords',
      { value: recordsWithSources(output.unfoldedRecords) });
    return result;
  } finally {
    if (transaction) database.exec('ROLLBACK');
    try { sourceView?.assertCurrent(); } finally { database.close(); }
  }
}
