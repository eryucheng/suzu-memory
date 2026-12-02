import path from 'node:path';
import { createRetrievalQueryPlan } from './query-plan.mjs';
import { selectRetrievalContext } from './context-selection.mjs';
import { fuseCandidateLanes } from './candidate-selection.mjs';
export { fuseCandidateLanes } from './candidate-selection.mjs';
import { formatRecallCandidate, closedStateLabel, renderRecallOutput, createRecallPersonProjection } from './context-renderer.mjs';
import { createStateReadView, isProvisionalMemory as isProvisionalNode, reportedStateEvidenceAvailable,
  unavailableStructureSummaryIds, REAL_WORLD_COMPATIBLE_FRAMES, memoryWorldsCompatible,
  readRetrievalCacheStamp, eventSourceCalendarDate,
  ENTITY_KINDS, listPersonFacts, listObservedPersonNames, createPersonFactView, personEntity, boundActorEntity, worldActorIdentity,
  searchPersonLexical, memoryPersonText, projectIndexedParticipantTexts } from '@suzu-memory/core';
import { appendUsageEvent } from "@suzu-memory/usage-ledger";
import { createEventSourceView, DEFAULT_MEMORY_TIME_ZONE, withEventSourceExecution, MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";

import { normalizedBoundedOccurrences, normalizeOccurrenceTerm, planVectorQuery, prepareLexicalQuery, recallCorePhrases, personQueryNames, queryRoleMentions } from "./query.mjs";
import { buildOrdinarySeedCandidates, createSeedLexicalScorer, seedRoutingAudit } from "./seed-routes.mjs";
import { collectBm25SeedScores } from "./bm25-route.mjs";
import { memoryWithinCalendarWindow, rankTemporalCandidates, temporalOverviewCandidates } from './temporal-ranking.mjs';
import { prefilterCandidateIds } from './candidate-prefilter.mjs';
import { createNodeReader, createRecallEligibility } from './node-reader.mjs';
import { appliedPlasticityAudit, memoryAccessibilityAdjustment, normalizeAppliedPlasticityOptions } from "./plasticity-ranking.mjs";
import { affectiveBiasAudit, buildAffectiveCandidateAdjustments, normalizeAffectiveBiasOptions } from "./affective-ranking.mjs";
import { buildNaturalDecayAdjustments, naturalDecayAudit, normalizeNaturalDecayOptions } from "./natural-decay.mjs";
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

function dot(left, right) {
  if (left.length !== right.length) return Number.NEGATIVE_INFINITY;
  let value = 0;
  for (let index = 0; index < left.length; index += 1) value += left[index] * right[index];
  return value;
}

function loadPendingProvisionalNodes(repository, agentId) {
  if (typeof repository.listPendingProvisionalMemories !== "function") return [];
  return repository.listPendingProvisionalMemories(agentId, { limit: 5_000 })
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
  }).sort((left, right) => (
    right.score - left.score
    || right.node.importance - left.node.importance
    || Date.parse(right.node.recorded_at || "") - Date.parse(left.node.recorded_at || "")
  ));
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
  const authorities = new Map(), sourceDates = new Map();
  const ids = [...new Set(memoryIds.map(clean).filter(Boolean))];
  const result = { sourceAuthoritiesByMemoryId: authorities, sourceDatesByMemoryId: sourceDates };
  if (!ids.length) return result;
  const readSchemaVersion = () => database.prepare('PRAGMA schema_version').get().schema_version;
  if (!cachedRetrievalRead(sourceAuthoritySchemas, schemaKey, readSchemaVersion(), readSchemaVersion,
    () => hasSourceAuthoritySchema(database))) return result;
  const placeholders = ids.map(() => "?").join(", ");
  for (const row of database.prepare(`
    SELECT link.memory_id, link.source_id, link.authority, source.occurred_at,
           source.lifecycle, source.metadata_json, json_extract(memory.metadata_json, '$.eventTimeSourceId') AS time_source_id
    FROM memory_sources AS link
    JOIN memory_nodes AS memory ON memory.id = link.memory_id
    LEFT JOIN source_records AS source ON source.id = link.source_id AND source.agent_id = memory.agent_id
      AND memory.kind <> 'utterance'
    WHERE memory.agent_id = ? AND link.memory_id IN (${placeholders}) AND ${reportedStateEvidenceAvailable('link')}
    ORDER BY link.memory_id ASC, link.source_id ASC
  `).all(agentId, ...ids)) {
    if (allowsSource && !allowsSource(row.memory_id, row.source_id)) continue;
    if (!authorities.has(row.memory_id)) authorities.set(row.memory_id, []);
    const values = authorities.get(row.memory_id);
    const authority = clean(row.authority);
    if (authority && !values.includes(authority)) values.push(authority);
    if (!row.occurred_at) continue;
    const date = eventSourceCalendarDate({ ...row, metadata: parseJson(row.metadata_json) }, timeZone);
    if (!date) continue;
    if (!sourceDates.has(row.memory_id)) sourceDates.set(row.memory_id, { dates: new Set(), anchorDate: '' });
    const calendar = sourceDates.get(row.memory_id);
    calendar.dates.add(date);
    if (row.source_id === row.time_source_id) calendar.anchorDate = date;
  }
  return result;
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

function isPersonEntity(entity) {
  return entity.kind === 'person' || entity.kind === 'agent';
}

function entitySearchLabels(names) {
  return names.flatMap(({ label, nameEvidence }) => {
    label = String(label || '').normalize('NFKC').trim();
    const normalized = label.toLocaleLowerCase('zh-CN');
    if (normalized.length < 2) return [];
    const latin = /^[\p{Script=Latin}\p{N}\s'_’.-]+$/u.test(normalized);
    return [{ label, length: normalized.length, latin, text: latin ? normalizeOccurrenceTerm(normalized) : normalized, nameEvidence }];
  }).sort((left, right) => right.length - left.length);
}

function prepareEntitySearchIndex(repository, agentId) {
  const kinds = ENTITY_KINDS.filter(kind => !['person', 'agent'].includes(kind));
  return repository.listEntities(agentId, { kinds }).map(entity => ({
    entity, labels: entitySearchLabels([entity.canonical_name, ...entity.aliases].map(label => ({ label }))),
  }));
}

function entityLabelStarts(query, { text, latin }) {
  if (latin) return normalizedBoundedOccurrences(query.replace(/’/gu, "'"), text);
  const starts = [];
  for (let at = query.indexOf(text); at >= 0; at = query.indexOf(text, at + 1)) starts.push(at);
  return starts;
}

function personQueryMentions(repository, agentId, query, perspective, view, explicitIds) {
  const names = personQueryNames(query);
  const nameFacts = listPersonFacts(repository, agentId, { ...view, names });
  const hosts = ['user', 'agent'].flatMap(actorRole => repository.listActorEntityBindings(agentId, { actorRole }));
  const entities = new Map(), namesById = new Map();
  const entity = id => {
    if (!entities.has(id)) entities.set(id, personEntity(repository, agentId, id, view.world));
    return entities.get(id);
  };
  const addName = (id, label, nameEvidence) => {
    if (!label || !entity(id)) return;
    const names = namesById.get(id) || [];
    names.push({ label, nameEvidence });
    namesById.set(id, names);
  };
  for (const fact of nameFacts) addName(fact.holder_entity_id, fact.name_text, repository.getMemory(fact.source_memory_id));
  for (const host of hosts) addName(host.entity_id, host.display_name);
  const namedEntities = repository.findEntitiesByNames({ agentId, names }).filter(entity => {
    if (!worldActorIdentity(entity)) return true;
    addName(entity.id, entity.canonical_name);
    return false;
  });
  for (const { entityId, label, memory } of listObservedPersonNames(repository, agentId, namedEntities, { ...view, names })) {
    addName(entityId, label, memory);
  }
  const labelsById = new Map([...namesById].map(([id, labels]) => [id, entitySearchLabels(labels)]));

  const mentions = new Map(), holderSpans = [];
  const actor = owner => boundActorEntity(repository, agentId, perspective[owner + 'Role'], perspective[owner + 'Key'], view.world)?.id;
  const speaker = actor('speaker'), addressee = actor('addressee');
  const personIds = new Set([...namesById.keys(), ...explicitIds, ...[speaker, addressee].filter(Boolean)]);
  const persons = createPersonFactView(repository, agentId, personIds, view).people;
  const groupOf = id => persons.get(id)?.memberIds || [id];
  const add = (id, mention) => {
    if (!entity(id)) return;
    const list = mentions.get(id) || [];
    list.push({ ...mention, entityId: id });
    mentions.set(id, list);
  };
  const roleCache = new Map();
  const rolesFor = (id, code) => {
    if (!id) return [];
    const key = id + ':' + code;
    if (!roleCache.has(key)) roleCache.set(key, groupOf(id).flatMap(holderEntityId => listPersonFacts(repository, agentId,
      { ...view, world: entity(holderEntityId)?.metadata?.world || view.world || {}, holderEntityId, roleCode: code })));
    return roleCache.get(key);
  };
  for (const mention of queryRoleMentions(query)) {
    let holder, nameStart;
    if (mention.owner === 'speaker') holder = speaker;
    if (mention.owner === 'addressee') holder = addressee;
    if (mention.owner === 'bare') {
      const codes = ['爸妈', '父母'].includes(mention.lexicalLabel) ? ['father', 'mother'] : [mention.role];
      const fromSpeaker = codes.some(code => rolesFor(speaker, code).length);
      const fromAddressee = perspective.speakerRole === 'agent' && codes.some(code => rolesFor(addressee, code).length);
      if (fromSpeaker !== fromAddressee) holder = fromSpeaker ? speaker : addressee;
    }
    if (mention.owner === 'named') {
      const matches = [...labelsById].flatMap(([id, labels]) => labels.filter(label =>
        entityLabelStarts(mention.before, label).includes(mention.before.length - label.length))
        .map(({ length }) => ({ id, length }))).sort((left, right) => right.length - left.length);
      const longest = matches.filter(match => match.length === matches[0]?.length);
      const distinct = new Set(longest.map(({ id }) => persons.get(id)?.representative || id));
      if (distinct.size === 1) {
        holder = longest[0].id;
        const possessive = query.slice(0, mention.ownerEnd).match(/(?:的|['’]s)\s*$/u)?.[0] || '';
        nameStart = mention.ownerEnd - possessive.length - longest[0].length;
      }
    }
    const facts = rolesFor(holder, mention.role);
    if (facts.length && nameStart !== undefined) holderSpans.push({ start: nameStart, end: mention.ownerEnd });
    for (const fact of facts) {
      const relationship = repository.getMemory(fact.source_memory_id);
      const ref = fact.counterpart_entity_id;
      const scoped = createPersonFactView(repository, agentId, [ref], { ...view, world: relationship }).people;
      for (const id of scoped.get(ref)?.memberIds || [ref]) {
        if (scoped.has(id)) persons.set(id, scoped.get(id));
        add(id, { ...mention, relationship, referentId: scoped.get(ref)?.representative || ref });
      }
    }
  }
  for (const [id, labels] of labelsById) for (const label of labels) {
    for (const start of entityLabelStarts(query, label)) if (!holderSpans.some(span => start >= span.start && start + label.length <= span.end)) {
      for (const member of groupOf(id)) add(member, { label: label.label, start, end: start + label.length,
        nameEvidence: label.nameEvidence, referentId: persons.get(id)?.representative || id });
    }
  }
  for (const id of explicitIds) {
    const person = persons.get(id);
    for (const member of groupOf(id)) add(member, { label: person?.name || person?.role || '人物',
      start: -1, end: -1, referentId: person?.representative || id, selected: true });
  }
  return { holderSpans, mentions, person: id => persons.get(id), hostBindings: Map.groupBy(hosts, host => host.entity_id),
    rows: [...mentions.keys()].map(id => ({ entity: entity(id), labels: [] })) };
}

function entitySeedScores(repository, agentId, query, index, { eligibleMemoryIds, nodeById, queryPerspective, view, personEntityIds }) {
  const normalizedQuery = query.normalize("NFKC").toLocaleLowerCase("zh-CN");
  const scores = new Map(), rankingScores = new Map(), topicalRankingScores = new Map();
  const topicalIds = new Set(), sparsePersonMemoryIds = new Set(), namedSpeakerMemoryIds = new Set();
  const matches = [], named = [];
  const { mentions: people, holderSpans, rows, person, hostBindings } = personQueryMentions(
    repository, agentId, normalizedQuery, queryPerspective, view, personEntityIds);
  const roleLabels = [...new Set([...people.values()].flatMap(mentions => mentions.map(mention => mention.lexicalLabel).filter(Boolean)))];
  const lexicalQuery = holderSpans.reduce((text, { start, end }) =>
    text.slice(0, start) + ' '.repeat(end - start) + text.slice(end), normalizedQuery);
  for (const { entity, labels } of [...index, ...rows]) {
    const mentions = [...labels.flatMap(label => entityLabelStarts(normalizedQuery, label)
      .map(start => ({ label: label.label, start, end: start + label.length, entityId: entity.id }))),
    ...(people.get(entity.id) || [])];
    if (mentions.length) named.push({ entity, mentions });
  }
  const references = repository.listEntityMemoryReferences({ agentId, entityIds: named.map(item => item.entity.id),
    statuses: ['active', 'superseded', 'disputed', 'archived'] }).filter(ref => eligibleMemoryIds.has(ref.memoryId));
  const byEntity = new Map();
  for (const reference of references) {
    const links = byEntity.get(reference.entityId) || { direct: [], actor: [] };
    links[reference.source].push(reference.memoryId); byEntity.set(reference.entityId, links);
  }
  for (const { entity, mentions } of named) for (const mention of mentions) {
    const fact = mention.relationship || mention.nameEvidence;
    if (!fact || !eligibleMemoryIds.has(fact.id)) continue;
    const relevant = byEntity.get(entity.id) || { direct: [], actor: [] };
    relevant.direct.push(fact.id);
    byEntity.set(entity.id, relevant);
  }
  const eligible = named.filter(item => byEntity.has(item.entity.id));
  const mentions = eligible.filter(item => item.entity.kind !== 'concept').flatMap(item => item.mentions);
  // A longer declared name owns its mention; a short prefix is not another
  // resolved object. Shared or overlapping mentions retain all candidates.
  const maximalMentions = mentions.filter(mention => !mentions.some(other =>
    other.start <= mention.start && other.end >= mention.end && other.end - other.start > mention.end - mention.start));
  const resolved = maximalMentions.filter(mention => !maximalMentions.some(other => (other.referentId || other.entityId) !== (mention.referentId || mention.entityId)
    && other.start < mention.end && mention.start < other.end));
  const confidence = label => Math.min(1, 0.75 + label.length / Math.max(20, normalizedQuery.length) * 0.25);
  const resolvedByEntity = Map.groupBy(resolved, mention => mention.entityId);
  const entityLabels = new Set();
  for (const { entity, mentions } of eligible) {
    const resolvedMentions = resolvedByEntity.get(entity.id) || [];
    const explicit = mentions.find(mention => mention.selected || !isPersonEntity(entity) && !mention.relationship && !mention.nameEvidence);
    const visibleNames = resolvedMentions.length ? resolvedMentions : mentions.filter(mention => !mention.relationship);
    const match = explicit || visibleNames[0];
    if (!match) continue;
    const matchedLabel = match.label, score = confidence(matchedLabel);
    const scopedActor = worldActorIdentity(entity);
    const inWorld = (mention, id) => {
      const scope = mention.relationship || mention.nameEvidence;
      const world = scope || (isPersonEntity(entity) && (entity.metadata?.world || {}));
      const node = nodeById.get(id);
      if (!scope && scopedActor && node?.kind === 'utterance'
        && node.world_id === world.worldId && node.world_frame === world.worldFrame
        && node.subject_role === scopedActor.role && node.subject_key === scopedActor.key) return true;
      return !world || memoryWorldsCompatible(world, node, { allowRealSpaces: true });
    };
    const allowed = id => explicit && inWorld(explicit, id) || visibleNames.some(mention => inWorld(mention, id));
    const links = byEntity.get(entity.id);
    const directMemoryIds = links.direct.filter(allowed), actorMemoryIds = links.actor.filter(allowed);
    const memoryIds = [...new Set([...directMemoryIds, ...actorMemoryIds])];
    if (!memoryIds.length) continue;
    const host = ['用户', '助手'].includes(person(entity.id)?.role);
    const hostActors = scopedActor
      ? [{ actor_role: scopedActor.role, actor_key: scopedActor.key }] : hostBindings.get(entity.id) || [];
    const selectivity = isPersonEntity(entity)
      ? 1 - Math.log1p(memoryIds.length) / Math.log1p(eligibleMemoryIds.size + 1)
      : 1 / Math.sqrt(1 + Math.log2(1 + memoryIds.length));
    // An explicit concept label can guide the text search without having its
    // own entity route or contributing another score.
    const lexicalMentions = entity.kind === 'concept' ? mentions : resolvedMentions;
    if (!isPersonEntity(entity)) for (const mention of lexicalMentions) entityLabels.add(mention.label.toLocaleLowerCase('zh-CN'));
    for (const memoryId of memoryIds) {
      const ranking = Math.max(0, ...resolvedMentions.filter(mention => inWorld(mention, memoryId))
        .map(mention => confidence(mention.label)));
      if (entity.kind !== 'concept') scores.set(memoryId, Math.max(scores.get(memoryId) || 0, score));
      if (ranking) {
        const node = hostActors.length ? nodeById.get(memoryId) : null;
        const namedSpeaker = node?.kind === 'utterance' && hostActors.some(actor =>
          actor.actor_role === node.subject_role && actor.actor_key === node.subject_key);
        rankingScores.set(memoryId, Math.max(rankingScores.get(memoryId) || 0, ranking * selectivity));
        if (namedSpeaker) namedSpeakerMemoryIds.add(memoryId);
        if (!host) topicalRankingScores.set(memoryId, Math.max(topicalRankingScores.get(memoryId) || 0, ranking * selectivity));
        if (!isPersonEntity(entity)) topicalIds.add(memoryId);
        else if (!host && memoryIds.length <= 12) sparsePersonMemoryIds.add(memoryId);
      }
    }
    matches.push({
      entityId: entity.id,
      kind: entity.kind,
      canonicalName: isPersonEntity(entity) ? person(entity.id)?.name || matchedLabel : entity.canonical_name,
      matchedLabel,
      memoryIds,
      directMemoryIds,
      actorMemoryIds,
    });
  }
  return { scores, rankingScores, topicalRankingScores, matches, topicalIds, sparsePersonMemoryIds, namedSpeakerMemoryIds,
    roleLabels, lexicalQuery, entityLabels: [...entityLabels] };
}

function vectorScores(input) {
  return withEventSourceExecution(input.repository, () => vectorScoresInExecution(input), { signal: input.signal });
}

async function vectorScoresInExecution({
  repository,
  agentId,
  routes,
  embeddingProvider,
  usageLedgerPath,
  now,
  eligibleMemoryIds = null,
  scopedEmbeddingIds = null,
  embeddingCache = true,
  embeddingCacheMaxBytes,
  signal = null,
}) {
  const plans = routes.map(({ query, name, eligibleMemoryIds }) => ({ ...planVectorQuery(query), eligibleMemoryIds,
    ...(name === 'calendar-topic' ? { source: name } : {}) }));
  if (typeof embeddingProvider !== "function") {
    return plans.map(() => ({ status: "disabled", scores: new Map(), usageRecorded: false }));
  }
  const configuredModel = clean(embeddingProvider.model);
  const dimensions = Number(embeddingProvider.dimensions) || 0;
  const loaded = new Map();
  const vectorsByDimensions = model => {
    if (!loaded.has(model)) {
      const rows = repository.listEmbeddings(agentId, model, {
        includeArchived: true, excludeStateAnalysisDrafts: true, cache: embeddingCache, copy: false, cacheMaxBytes: embeddingCacheMaxBytes,
        memoryIds: scopedEmbeddingIds,
      });
      const allowed = eligibleMemoryIds && !scopedEmbeddingIds
        ? new Set(eligibleMemoryIds.ids(rows.map(row => row.memory_id))) : null;
      const scopedRows = allowed ? rows.filter(row => allowed.has(row.memory_id)) : rows;
      loaded.set(model, new Map([...Map.groupBy(scopedRows, row => row.dimensions)].map(([size, entries]) =>
        [size, new Map(entries.map(row => [row.memory_id, row.vector]))])));
    }
    return loaded.get(model);
  };
  const pending = [...new Map(plans.filter(plan => plan.text).map(plan => [plan.text, plan])).values()];
  const available = pending.length && scopedEmbeddingIds && configuredModel ? vectorsByDimensions(configuredModel) : null;
  if (available && !(dimensions ? available.has(dimensions) : available.size)) {
    return plans.map(plan => ({ status: plan.text ? 'missing-index' : 'not-run', scores: new Map(), usageRecorded: false,
      ...(plan.text && { queryText: plan.text, querySource: plan.source, indexedMemories: 0, model: configuredModel, dimensions }) }));
  }
  const received = new Map();
  async function request(group, batched) {
    let response, failure, usageRecorded = false, warning = '';
    try {
      signal?.throwIfAborted();
      response = await (batched ? embeddingProvider.embedMany(group.map(plan => plan.text), { signal })
        : embeddingProvider(group[0].text, { signal }));
      if (batched && (!Array.isArray(response.vectors) || response.vectors.length !== group.length)) {
        throw new Error('Embedding 批量结果与查询数量不一致。');
      }
    } catch (error) {
      failure = error;
      response ??= error;
    }
    if (usageLedgerPath && response.usage && Object.keys(response.usage).length) {
      try {
        await appendUsageEvent(usageLedgerPath, {
          timestamp: now.toISOString(), agentId,
          provider: response.metadata?.provider || '', model: response.model,
          source: 'memory-retriever', feature: 'memory-retrieval-embedding',
          requestId: response.requestId || '', usage: response.usage,
          metadata: { ...response.metadata, ...(batched ? { batchSize: group.length } : {}) },
        });
        usageRecorded = true;
      } catch (error) { warning = `费用流水写入失败：${error.message}`; }
    }
    for (const [index, plan] of group.entries()) {
      received.set(plan.text, { response, failure, usageRecorded, warning,
        vector: failure ? null : batched ? response.vectors[index] : response.vector });
    }
  }
  if (pending.length > 1 && typeof embeddingProvider.embedMany === 'function') await request(pending, true);
  else await Promise.all(pending.map(plan => request([plan], false)));
  signal?.throwIfAborted();
  return plans.map(plan => {
    if (!plan.text) return { status: 'not-run', scores: new Map(), usageRecorded: false };
    const { response, failure, vector, usageRecorded, warning } = received.get(plan.text);
    const metadata = { queryText: plan.text, querySource: plan.source, usageRecorded };
    if (failure) return { ...metadata, status: 'error', scores: new Map(),
      warning: [`Embedding 不可用，已退回文本检索：${failure.message}`, warning].filter(Boolean).join('；') };
    const model = available ? configuredModel : response.model;
    const vectors = vectorsByDimensions(model).get(vector.length) ?? new Map();
    const scoped = plan.eligibleMemoryIds === eligibleMemoryIds ? vectors
      : new Map(plan.eligibleMemoryIds.ids().filter(id => vectors.has(id)).map(id => [id, vectors.get(id)]));
    return { ...metadata, status: scoped.size ? 'ready' : 'missing-index',
      scores: new Map([...scoped].map(([id, embedding]) => [id, dot(vector, embedding)])),
      vectors: scoped, model: response.model, indexedMemories: scoped.size, dimensions: vector.length, warning };
  });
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
  const executionTime = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(executionTime.getTime())) throw new Error('now 不是有效时间。');
  const options = { ...DEFAULT_RETRIEVAL_OPTIONS, ...overrides };
  const worldScope = normalizeWorldScope(world, allowCrossWorld);
  const plasticityPolicy = normalizeAppliedPlasticityOptions(options.plasticity);
  const recallPolicy = normalizeRecallReactivationOptions(options.recallReactivation);
  const decayPolicy = normalizeNaturalDecayOptions(options.naturalDecay);
  const affectivePolicy = normalizeAffectiveBiasOptions(options.affectiveBias);
  const { retrievalQuery, temporal, calendarQuery, calendarWindow, calendarOverview } = createRetrievalQueryPlan({
    query: normalizedQuery, time, now: executionTime, timeZone: options.timeZone, strictCalendar: options.strictCalendar });
  const requestedAnchors = [...new Set((Array.isArray(anchorMemoryIds) ? anchorMemoryIds : [])
    .map(clean).filter(Boolean))].slice(0, 3);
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
    const reactivation = buildRecallReactivationAdjustments(recallStates, executionTime, recallPolicy);
    const reader = createNodeReader(database, normalizedAgentId, options);
    if (!transaction) { database.exec('BEGIN'); transaction = true; }
    const unavailableSummaries = unavailableStructureSummaryIds(repository, normalizedAgentId);
    const provisional = loadPendingProvisionalNodes(repository, normalizedAgentId);
    const eligible = createRecallEligibility(database, normalizedAgentId, { reader, provisional,
      unavailable: unavailableSummaries, sourceView, world: worldScope, cutoffDate: temporal.cutoffDate,
      anchors: requestedAnchors, timeZone: options.timeZone, calendarWindow });
    const { nodeById, disputes, laterReports } = eligible;
    const personWorld = !worldScope.allowCrossWorld && worldScope.reality
      ? { reality: worldScope.reality, ...(worldScope.id && { worldId: worldScope.id }),
        ...(worldScope.frame && { worldFrame: worldScope.frame }) } : undefined;
    const personAt = temporal.cutoffDate ? executionTime.getTime() : undefined;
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
      embeddingProvider, usageLedgerPath, now: executionTime, eligibleMemoryIds,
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
        ...entities.matches.filter(isPersonEntity).map(match => match.matchedLabel)];
      const preparedQuery = prepareLexicalQuery(entities.lexicalQuery, { personNames, roleNames: entities.roleLabels });
      const personOnlyIds = new Set(entities.matches.filter(isPersonEntity)
        .flatMap(match => [...match.directMemoryIds, ...match.actorMemoryIds]).filter(id => !entities.topicalIds.has(id)));
      const bm25 = collectBm25SeedScores({ repository, agentId: normalizedAgentId, query: entities.lexicalQuery, preparedQuery,
        entityLabels: entities.entityLabels,
        maximumQueries: options.maximumBm25Queries, maximumResultsPerQuery: options.maximumBm25ResultsPerQuery,
        eligibleMemoryIds: route.eligibleMemoryIds, worldId: worldScope.allowCrossWorld ? '' : worldScope.id,
        worldFrame: worldScope.allowCrossWorld ? '' : worldScope.frame });
      for (const match of entities.matches.filter(isPersonEntity)) {
        const admitted = new Set(match.memoryIds);
        for (const row of searchPersonLexical(repository, normalizedAgentId, match.matchedLabel, personView)) {
          if (admitted.has(row.memoryId)) entities.rankingScores.set(row.memoryId,
            Math.max(entities.rankingScores.get(row.memoryId) || 0, .05));
        }
      }
      const vector = vectors[index];
      const scopedVectors = vector.scores;
      const coarse = prefilterCandidateIds(database, normalizedAgentId, preparedQuery,
        { bm25Scores: bm25.scores, vectorScores: scopedVectors, entityScores: entities.scores },
        { ...options, sqlPrefilterThreshold: options.sqlPrefilterThreshold ?? 0 }, route.eligibleMemoryIds.size, route.eligibleMemoryIds);
      const ids = coarse ? [...coarse, ...provisional.map(node => node.id), ...requestedAnchors] : undefined;
      const candidateNodes = eligible.load(route.eligibleMemoryIds, ids);
      reader.hydrate(candidateNodes);
      const decay = buildNaturalDecayAdjustments(candidateNodes.filter(node => !isProvisionalNode(node)), executionTime, decayPolicy);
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
      const candidates = applyProvisionalCandidatePolicy(buildOrdinarySeedCandidates({
        nodes: candidateNodes, query: route.query, preparedQuery, scoreLexical,
        bm25Scores: bm25.scores, vectorScores: scopedVectors, entityScores: entities.scores,
        entityRankingScores: preparedQuery.topicTerms.length && !preparedQuery.subjectOnly ? entities.topicalRankingScores : entities.rankingScores,
        subjectOnlyEntityMemoryIds: personOnlyIds, sparsePersonMemoryIds: entities.sparsePersonMemoryIds,
        namedSpeakerMemoryIds: entities.namedSpeakerMemoryIds, options, includeWeakLexical: true,
        accessibilityAdjustments: accessibility, recallReactivationAdjustments: reactivation,
        naturalDecayAdjustments: decay, naturalDecayBypassMemoryIds: new Set(specific.keys()),
        naturalDecaySpecificityByMemory: specific, affectiveAdjustments: affective.adjustments,
      }), options).map(candidate => ({ ...candidate, queryRoute: route.name }));
      return { ...route, entities, preparedQuery, scoreLexical, bm25, vector, candidates };
    });
    const { preparedQuery, scoreLexical, bm25 } = searched[0];
    const entities = { matches: [...new Map(searched.flatMap(route => route.entities.matches)
      .map(match => [match.entityId, match])).values()] };
    const vector = { ...(vectors.find(result => result.status === 'ready') || vectors[0]),
      queryText: vectors[0].queryText, querySource: vectors[0].querySource,
      usageRecorded: vectors.some(result => result.usageRecorded),
      warning: [...new Set(vectors.map(result => result.warning).filter(Boolean))].join('；') };
    const queryRoutes = searched.map(route => ({ name: route.name, query: route.query,
      eligibleMemories: route.eligibleMemoryIds.size, candidateCount: route.candidates.length,
      vector: { ...route.vector, scores: undefined, vectors: undefined },
      bm25: { status: route.bm25.status, audit: route.bm25.audit },
      ...(route.name === 'calendar-topic' ? { window: temporal.coreWindow } : {}) }));
    let convergenceCandidates = searched.flatMap(route => route.candidates);
    // Topicless calendar browsing can seed records without lexical or vector matches.
    const overview = calendarOverview && (calendarWindow ? eligibleMemoryIds : eligible.selection({ ids: personIds, window: temporal.toleranceWindow }));
    const dateCandidates = overview ? temporalOverviewCandidates(eligible.load(overview), temporal,
      options).slice(0, options.maximumCandidates).map(candidate => ({
        ...candidate, score: 0, temporalRanking: undefined,
      })) : [];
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
    convergenceCandidates = allCandidates.filter(included).slice(0, convergenceLimit);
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
    const graphMemoryIds = { has(id) {
      if (!contextMemoryIds.has(id)) return false;
      const node = nodeById.get(id);
      return !isProvisionalNode(node) || node.metadata?.epistemicStatus === 'reported_state';
    } };
    const speakers = new Map();
    const speakerEntity = node => {
      if (!speakers.has(node.id)) speakers.set(node.id,
        boundActorEntity(repository, normalizedAgentId, node.subject_role, node.subject_key, node)?.id);
      return speakers.get(node.id);
    };
    const requestedPeople = new Set(entities.matches.filter(match => isPersonEntity(match)).map(match => match.entityId));
    const chain = traversalCandidates.some(candidate => candidate.admission !== 'convergence-only')
      ? selectRetrievalContext({ database, repository, agentId: normalizedAgentId,
      primaryCandidate, candidates, convergenceCandidates, traversalCandidates, graphMemoryIds,
      eligibleMemoryIds: contextMemoryIds, plasticityPolicy, calendarWindow,
      preparedQuery, scoreLexical, embeddingVectors: vector.vectors, stateView, preferredMemoryId, disputes, nodeById,
      eligibleSourceIds: sourceView?.sourceIds, allowsSource: sourceView?.allowsSource,
      cutoffDate: temporal.cutoffDate, requestedPeople, speakerEntity, options: { ...options, ...stateDisplay } })
      : { nodes: [], paths: [], activation: null, selection: null, seeds: { enabled: false, candidates: [], connections: [] } };
    signal?.throwIfAborted();
    const returnedCandidates = candidates.slice(0, options.maximumReturnedCandidates);
    const recallSources = loadRecallSources(database, databaseKey && JSON.stringify(databaseKey), normalizedAgentId, [
      ...chain.nodes.map(node => node.id), ...(chain.unfoldedNodes || []).map(node => node.id),
      ...(chain.folded || []).map(({ node }) => node.id),
      ...(options.includeCandidateContext ? returnedCandidates.map(candidate => candidate.node.id) : []),
    ].flatMap(id => [id, laterReports.get(id)?.id]), sourceView?.allowsSource, options.timeZone);
    const actorNames = new Map([
      [queryPerspective.speakerKey, queryPerspective.speakerNames?.[0]],
      [queryPerspective.addresseeKey, queryPerspective.addresseeNames?.[0]],
    ].filter(([key, name]) => key && name));
    const speakerEntityId = boundActorEntity(repository, normalizedAgentId, queryPerspective.speakerRole, queryPerspective.speakerKey, personWorld)?.id;
    const projectPage = createRecallPersonProjection(repository, normalizedAgentId,
      { sourceView, at: personAt, speakerEntityId, language: options.language });
    const visibleField = (node, field) => {
      if (!node[field]) return node[field];
      return projectPage([{ record: { world: node }, value: memoryPersonText(repository, node, field) }]).texts[0];
    };
    const personOptions = { laterReports, personText: (node, field) => memoryPersonText(repository, node, field),
      speakerEntity, projectPage };
    const output = renderRecallOutput(chain, { ...options, ...stateDisplay, ...personOptions, ...recallSources,
      showRecallDate: true, actorNames });
    const displayedIds = output.records.map(record => record.memoryId), displayed = new Set(displayedIds);
    const selectedNodes = (output.usedUnfolded ? chain.unfoldedNodes : chain.nodes).filter(node => displayed.has(node.id));
    const contextSelection = output.usedUnfolded ? chain.unfoldedSelection : chain.selection;
    const folded = output.usedUnfolded ? [] : chain.folded || [];
    const foldedTo = new Map(folded.map(({ node, recipientId }) => [node.id, recipientId]));
    const origins = Map.groupBy(folded, item => item.recipientId);
    const relations = (chain.relations || []).flatMap(relation => {
      const id = foldedTo.get(relation.toMemoryId);
      if (id && displayed.has(id)) return [{ ...relation, displayMemoryId: id }];
      return displayed.has(relation.toMemoryId) ? [relation] : [];
    });
    const recordsWithSources = (records, explanations, origins) => records.map(({ document, ...record }) =>
      Object.defineProperty({ ...record,
        ...(sourceView && { eventSources: sourceView.sourcesFor([record.memoryId,
          ...(record.laterReportMemoryId ? [record.laterReportMemoryId] : []),
          ...(origins?.get(record.memoryId) || []).map(({ node }) => node.id),
          ...explanations.filter(relation => (relation.displayMemoryId || relation.toMemoryId) === record.memoryId)
            .map(relation => relation.fromMemoryId)]) }) }, 'document', { value: document }));
    const explanationMemoryIds = [...new Set([...relations.map(relation => relation.fromMemoryId),
      ...output.records.flatMap(record => record.laterReportMemoryId ? [record.laterReportMemoryId] : [])])]
      .filter(id => !isProvisionalNode(nodeById.get(id)));
    const primary = selectedNodes[0];
    const status = primary ? 'ready' : 'no-match';
    const plannedRoutes = ['lexical', 'bm25', 'entity', ...(temporal.matched ? ['temporal'] : []),
      ...(embeddingProvider ? ['vector'] : []), ...(anchors.length ? ['continuation'] : [])];
    const seedRouting = seedRoutingAudit({ plannedRoutes,
      executedRoutes: plannedRoutes.filter(route => route !== 'bm25' || bm25.status === 'ready'),
      candidates, convergenceCandidates, primaryMemoryId: primary?.id || '', bm25Routing: bm25.audit,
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
        temporal, seedRouting, queryRoutes, displayedMemoryIds: displayedIds, provisionalMemoryIds: provisionalIds,
        explanatoryRelations: relations,
        recalledMemoryIds: displayedIds.filter(id => !provisionalIds.includes(id)),
        focusMemoryId: primary?.id || '', continuationMemoryId: selectedNodes.at(-1)?.id || '',
        continuationAnchorIds: anchors.map(candidate => candidate.node.id),
        contextSelection, activationField: chain.activation, outputBudget: output.outputBudget,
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
      candidates: returnedCandidates.map(candidate => ({ memoryId: candidate.node.id,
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
        ...(options.includeCandidateContext ? { recallContext: (options.language === 'en'
          ? `Memory status: ${candidate.node.status}; Reality: ${candidate.node.reality || 'unknown'}; Time status: ${candidate.node.temporal_state || 'unknown'}.\n`
          : `记忆状态：${candidate.node.status}；现实范围：${candidate.node.reality || 'unknown'}；时间性质：${candidate.node.temporal_state || 'unknown'}。\n`) + formatRecallCandidate(candidate.node,
          { ...options, ...personOptions, ...recallSources, maximumContextChars: 1000,
            showRecallDate: laterReports.has(candidate.node.id) }),
          ...(sourceView ? { eventSources: sourceView.sourcesFor([candidate.node.id, laterReports.get(candidate.node.id)?.id].filter(Boolean)) } : {}) } : {}),
      })),
      records: recordsWithSources(output.records, relations, origins),
      fragments: primary ? [{ memoryId: primary.id, memoryIds: displayedIds, memoryType: primary.kind,
        provisional: isProvisionalNode(primary), provisionalReviewDecisionId: primary.provisional_decision_id || '', text: output.text,
        evidenceIds: selectedNodes.filter(node => node.kind === 'utterance').map(node => node.id),
        ...(sourceView ? { eventSources: sourceView.sourcesFor([...displayedIds, ...explanationMemoryIds, ...foldedTo.keys()]) } : {}) }] : [],
      context: output.context, personAt, speakerEntityId, language: options.language, guidance: options.guidance,
      outputBudget: output.outputBudget, matchedEntities: entities.matches,
      disclosureLevel: !primary ? 'none' : primary.kind === 'utterance' ? 'evidence'
        : selectedNodes.length > 1 ? 'related-memories' : 'conclusion', vector: { ...vector, scores: undefined, vectors: undefined },
      bm25: { status: bm25.status, audit: bm25.audit }, trace, seedRouting, queryRoutes,
      graph: { seedId: chain.seeds.candidates[0]?.node.id || primaryCandidate?.node.id || '', nodeIds: displayedIds,
        relations,
        edgeIds: [...new Set(paths.flatMap(path => path.edges.map(edge => edge.edgeId)))],
        selectedMemoryIds: displayedIds, paths, activationField: chain.activation, contextSelection,
        evidenceMemoryIds: selectedNodes.filter(node => node.kind === 'utterance').map(node => node.id),
        convergedSeeds: chain.seeds.enabled ? { memoryIds: chain.seeds.candidates.map(candidate => candidate.node.id),
          connections: chain.seeds.connections } : null },
    };
    if (output.unfoldedRecords) Object.defineProperty(result, 'unfoldedRecords',
      { value: recordsWithSources(output.unfoldedRecords, chain.relations) });
    return result;
  } finally {
    if (transaction) database.exec('ROLLBACK');
    try { sourceView?.assertCurrent(); } finally { database.close(); }
  }
}
