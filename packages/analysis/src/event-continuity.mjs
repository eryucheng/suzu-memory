import { executionEventSourceView, eventSourceMaterial, assertEventSourceExecutionCurrent, memoryWorldsCompatible, REAL_WORLD_COMPATIBLE_FRAMES,
  recordEventContinuityReview, modelCalendarFields, withModelReferences, compactModelMemoryDefaults, compactModelSourceRecord, MODEL_TOKEN_BUDGETS,
  modelRequestTokenBudget, runModelRequestBatches, modelRequestFailureKind, isCurrentDisputeAnchor, bindEventContradictionRationale,
  createMemoryPersonModel, personModelTable, resolveModelOutput, truncatedModelReceipt, memoryTextLanguage, DIRECT_INGESTION_MEMORY_KINDS,
  isStatefulMemoryKind } from '@suzu-memory/core';
import { syncMemoryEmbeddings, prepareMemoryEmbeddingDocument } from '@suzu-memory/embedding-indexer';
import { lexicalScore, prepareLexicalQuery } from '@suzu-memory/retriever';
import { appendUsageEvent } from '@suzu-memory/usage-ledger';
import { stateAnalysisBudgetError } from './request-budget.mjs';
import { selectBoundedPeers, selectScopedEventCandidates, buildMemoryOrder, eventMemories } from './event-continuity-scoping.mjs';
import { MAXIMUM_HISTORY_MEMORIES, MINIMUM_HISTORY_SIMILARITY, isValidVector, cosineSimilarity, findDirectStrongLinks,
  filterHistoryCandidatesBySimilarity, findOrganizationHistoryCandidates } from './event-continuity-history.mjs';
import { extractBatchContradictionConflicts, resolveRepairedContradictionConflicts,
  orderEventContinuityDecisions } from './event-continuity-conflicts.mjs';
import { EVENT_CONTINUITY_RESOLUTIONS as resolutions, EVENT_CONTINUITY_RELATIONS as relations,
  EVENT_CONTINUITY_SCHEMA, EVENT_CONTINUITY_MODEL_SCHEMA, eventContinuityModelSchema, parseEventContinuity,
  eventContinuityDecisionPrompt as decisionPrompt, eventContinuitySystemPrompt as eventPrompt } from './event-continuity-contract.mjs';

export { EVENT_CONTINUITY_SCHEMA, EVENT_CONTINUITY_MODEL_SCHEMA, eventContinuityModelSchema, parseEventContinuity,
  MAXIMUM_HISTORY_MEMORIES, MINIMUM_HISTORY_SIMILARITY, filterHistoryCandidatesBySimilarity, findOrganizationHistoryCandidates };

const eventReferenceFields = new Set(['id', 'memoryId', 'candidateId', 'candidateIds', 'closedDisputeCandidateIds', 'canonicalKey']);

function withEventReferences(request, repository, agentId) {
  const rawMaterial = JSON.parse(request.input);
  const { memoryOwner, narrativePolicy, memories, ...dynamicInput } = rawMaterial;
  const prefixes = new Map(memories.map(memory => [memory.id, 'e']));
  for (const memory of memories) {
    for (const source of memory.sources) if (!prefixes.has(source.id)) prefixes.set(source.id, 's');
  }
  for (const { canonicalKey } of memories) if (canonicalKey && !prefixes.has(canonicalKey)) prefixes.set(canonicalKey, 'k');
  const buildPersonModel = (rows, sourceRows, language, options) => createMemoryPersonModel(repository, agentId, rows, { sourceRows, language, ...options });
  const personModel = buildPersonModel(memories, memories.flatMap(memory => memory.sources), request.promptLanguage);
  const stableHeader = {
    ...(memoryOwner !== undefined ? { memoryOwner } : {}),
    ...(narrativePolicy !== undefined ? { narrativePolicy } : {}),
  };
  const people = Object.keys(personModel.people).length ? personModelTable(personModel) : {};
  const material = {
    ...stableHeader,
    ...compactModelMemoryDefaults(memories.map(memory => ({
      ...personModel.row(memory.id), sources: memory.sources.map(source => compactModelSourceRecord(personModel.source(source))),
    }))),
    ...people,
    ...dynamicInput,
  };
  return withModelReferences({ ...request, rawMaterial, input: JSON.stringify({
    ...stableHeader,
    memories: memories.map(memory => personModel.row(memory.id)),
    ...people,
    ...dynamicInput,
  }), buildPersonModel, personModel },
    { material, fields: eventReferenceFields, ids: prefixes.keys(),
    referencePrefix: id => prefixes.get(id) });
}

function assertEventContinuityRequestBudget(request, generator, maximumRequestCharacters, phase = 'request') {
  if (maximumRequestCharacters !== Infinity) {
    // The provider measures short references, escaping and its complete payload.
    // Injected generators without a serializer retain the existing input check.
    const characters = generator?.measureRequest ? generator.measureRequest(request)
      : request.input.length + request.systemPrompt.length + JSON.stringify(request.schema).length;
    if (characters > maximumRequestCharacters) throw stateAnalysisBudgetError(
      `Complete event continuity ${phase} (${characters} characters) exceeds maximumRequestCharacters (${maximumRequestCharacters}).`,
    );
  }
  generator?.assertRequestBudget?.(request);
}

const fingerprint = detail => JSON.stringify(detail && [detail.memory, detail.sources, detail.roles]);
function view(memory, detail) {
  return { id: memory.id, title: memory.title, content: memory.content, layer: memory.layer,
    ...(memory.metadata?.eventIdentityKey ? { canonicalKey: memory.metadata.eventIdentityKey } : {}),
    reality: memory.reality, worldId: memory.world_id, worldFrame: memory.world_frame,
    temporalState: memory.temporal_state,
    ...(memory.evidence_mode === 'manual' ? { evidenceMode: 'manual' } : {}),
    ...modelCalendarFields(memory, ['eventDate', 'eventStart', 'eventEnd', 'eventTimeRange', 'expectedDate', 'expectedTimeRange', 'knownAt'], detail.sources),
    subjectRole: memory.subject_role, subjectKey: memory.subject_key,
    actorRoles: detail.roles.map(role => ({ role: role.role, actorRole: role.actor_role, actorKey: role.actor_key })),
    sources: detail.sources.map(source => ({ id: source.id, speaker: source.speaker, content: source.content,
      sourceKind: source.source_kind, ...modelCalendarFields(source, ['occurredAt', 'knownAt']) })),
  };
}

export async function selectEventContinuityCandidates({ repository, agentId, memoryIds, excludeMemoryIds = [], earlierMemoryIds = [],
  embeddingProvider, usageLedgerPath }) {
  const anchors = embeddingProvider ? memoryIds.filter(id => {
    const memory = repository.getMemory(id);
    return memory?.kind === 'event' && !memory.metadata?.eventContinuity;
  }) : [];
  if (anchors.length) await syncMemoryEmbeddings({ repository, agentId, memoryIds: anchors,
    embeddingProvider, ledgerPath: usageLedgerPath, continueOnError: true });
  return rankEventContinuityCandidates({ repository, agentId, memoryIds, excludeMemoryIds, earlierMemoryIds,
    embeddingModel: embeddingProvider?.model, embeddingDimensions: embeddingProvider?.dimensions });
}

export async function syncOrganizationCandidateEmbeddings({ repository, agentId, memoryIds, embeddingProvider, usageLedgerPath }) {
  if (typeof embeddingProvider !== 'function') return;
  const anchors = memoryIds.filter(id => {
    const memory = repository.getMemory(id);
    return memory?.status === 'active' && DIRECT_INGESTION_MEMORY_KINDS.includes(memory.kind) && !isStatefulMemoryKind(memory.kind);
  });
  if (anchors.length) return syncMemoryEmbeddings({ repository, agentId, memoryIds: anchors,
    embeddingProvider, ledgerPath: usageLedgerPath, continueOnError: true });
}

export function rankEventContinuityCandidates({ repository, agentId, memoryIds, excludeMemoryIds = [], earlierMemoryIds = [],
  embeddingModel, embeddingDimensions, history, minimumSimilarity = MINIMUM_HISTORY_SIMILARITY, protectedIds = null }) {
  const sourceView = executionEventSourceView(repository, agentId);
  const eligibility = `n.agent_id = ? AND n.kind = 'event'
    AND (n.status IN ('active','superseded') OR (n.status = 'disputed' AND json_extract(n.metadata_json, '$.memoryDisputeBase') = 1))
    AND n.layer <> 'provisional'
    AND EXISTS (SELECT 1 FROM memory_sources link WHERE link.memory_id = n.id)
    AND NOT EXISTS (SELECT 1 FROM memory_sources link JOIN source_records source ON source.id = link.source_id
      WHERE link.memory_id = n.id AND source.lifecycle <> 'active')
    ${sourceView ? 'AND n.id IN (SELECT value FROM json_each(?))' : ''}`;
  const parameters = [agentId, ...(sourceView ? [JSON.stringify([...sourceView.memoryIds])] : [])];
  const origins = repository.database.prepare(`SELECT n.id, n.rowid AS storageOrder FROM memory_nodes n
    WHERE ${eligibility} AND n.id IN (SELECT value FROM json_each(?)) ORDER BY n.rowid`)
    .all(...parameters, JSON.stringify([...new Set(memoryIds)]));
  const originMemories = origins.map(row => repository.getMemory(row.id)).filter(Boolean);
  const memories = originMemories.filter(memory => !memory.metadata?.eventContinuity);
  if (!memories.length) return { origins: [], candidateIds: [] };
  assertEventSourceExecutionCurrent();
  // Rank the shared history and retain recent events for short, indirect updates.
  const worldParameters = [];
  const worlds = [...new Map(memories.map(memory => [JSON.stringify([memory.reality, memory.world_id, memory.world_frame]), memory])).values()];
  const worldClause = (memory, values) => {
    values.push(memory.reality);
    if (memory.reality === 'real' && REAL_WORLD_COMPATIBLE_FRAMES.includes(memory.world_frame)) {
      values.push(...REAL_WORLD_COMPATIBLE_FRAMES);
      return `(n.reality = ? AND n.world_frame IN (${REAL_WORLD_COMPATIBLE_FRAMES.map(() => '?').join(',')}))`;
    }
    values.push(memory.world_id, memory.world_frame);
    return '(n.reality = ? AND n.world_id = ? AND n.world_frame = ?)';
  };
  const worldClauses = worlds.map(memory => worldClause(memory, worldParameters));
  const earlier = new Set(earlierMemoryIds);
  const earlierJson = JSON.stringify(earlierMemoryIds), excludedJson = JSON.stringify(excludeMemoryIds);
  const { candidateIds: historyIds, embeddings } = history ?? findOrganizationHistoryCandidates({ repository, agentId,
    memoryIds, excludeMemoryIds, earlierMemoryIds, includeContinuity: true, embeddingModel, minimumSimilarity });
  const selected = new Set([...memoryIds, ...earlierMemoryIds, ...historyIds]);
  const order = new Map(origins.map(row => [row.id, row.storageOrder]));
  for (const memory of memories) {
    const world = [];
    for (const { id } of repository.database.prepare(`SELECT n.id FROM memory_nodes n
      WHERE ${eligibility} AND (n.rowid < ? OR n.id IN (SELECT value FROM json_each(?)))
        AND ${worldClause(memory, world)} AND n.id NOT IN (SELECT value FROM json_each(?))
      ORDER BY n.rowid DESC LIMIT 2`).all(...parameters, order.get(memory.id), earlierJson, ...world, excludedJson)) selected.add(id);
  }
  const rows = repository.database.prepare(`SELECT n.id, n.rowid AS storageOrder FROM memory_nodes n
    WHERE ${eligibility} AND (n.rowid <= ? OR n.id IN (SELECT value FROM json_each(?))) AND (${worldClauses.join(' OR ')})
      AND n.id NOT IN (SELECT value FROM json_each(?)) AND n.id IN (SELECT value FROM json_each(?)) ORDER BY n.rowid DESC`)
    .all(...parameters, Math.max(...origins.map(row => row.storageOrder)), earlierJson,
      ...worldParameters, excludedJson, JSON.stringify([...selected]));
  const positions = new Map(rows.map(row => [row.id, row.storageOrder]));
  const stored = [];
  for (let offset = 0; offset < rows.length; offset += 200) {
    stored.push(...repository.listMemories(agentId, { statuses: ['active', 'superseded', 'disputed'],
      memoryIds: rows.slice(offset, offset + 200).map(row => row.id), limit: 200 }).items);
  }
  stored.sort((a, b) => positions.get(b.id) - positions.get(a.id));
  const anchorIds = new Set(memoryIds);
  const directProtected = protectedIds ? new Set(protectedIds) : new Set();
  const belowThresholdIds = [];
  for (const memory of memories) {
    const anchor = embeddings.get(memory.id);
    const vector = isValidVector(anchor) && (!embeddingDimensions || anchor.length === embeddingDimensions) ? anchor : null;
    if (!vector) continue;
    for (const candidate of stored) {
      if (anchorIds.has(candidate.id) || directProtected.has(candidate.id)) continue;
      if (!(earlier.has(candidate.id) || positions.get(candidate.id) < positions.get(memory.id))) continue;
      if (!memoryWorldsCompatible(memory, candidate, { allowRealSpaces: true })) continue;
      const other = embeddings.get(candidate.id);
      const similarity = isValidVector(other) && other.length === vector.length ? cosineSimilarity(vector, other) : null;
      if (similarity !== null && similarity < minimumSimilarity) belowThresholdIds.push(candidate.id);
    }
  }
  if (belowThresholdIds.length) {
    for (const id of findDirectStrongLinks({
      repository, agentId, anchorIds: memories.map(memory => memory.id),
      candidateIds: [...new Set(belowThresholdIds)], sourceView,
    })) directProtected.add(id);
  }
  const originOrder = new Map(originMemories.map((memory, index) => [memory.id, index]));
  const rankings = memories.map(memory => {
    const anchor = embeddings.get(memory.id);
    const vector = isValidVector(anchor) && (!embeddingDimensions || anchor.length === embeddingDimensions) ? anchor : null;
    const query = prepareLexicalQuery(`${memory.title}\n${memory.content}`);
    const title = prepareLexicalQuery(memory.title);
    const ranked = stored.filter(candidate => (earlier.has(candidate.id) || positions.get(candidate.id) < positions.get(memory.id))
      && memoryWorldsCompatible(memory, candidate, { allowRealSpaces: true })).flatMap(candidate => {
      const other = embeddings.get(candidate.id);
      const similarity = vector && isValidVector(other) && other.length === vector.length
        ? cosineSimilarity(vector, other) : null;
      if (similarity !== null && similarity < minimumSimilarity && !anchorIds.has(candidate.id) && !directProtected.has(candidate.id)) {
        return [];
      }
      const score = similarity ?? -1;
      const lexical = lexicalScore(query, `${candidate.title}\n${candidate.content}`);
      // Only strong matching signals make a cut material to coverage. A
      // recent fallback with no evidence of relevance should not mark it.
      return [{ memory: candidate, score, lexical: lexical.score,
        strong: lexical.exactPhrase || lexicalScore(title, candidate.title).exactPhrase || score >= 0.82 }];
    });
    const candidates = [...new Map([
      ...[...ranked].sort((a, b) => b.score - a.score || b.lexical - a.lexical).slice(0, 6),
      ...[...ranked].sort((a, b) => b.lexical - a.lexical || b.score - a.score).slice(0, 2), ...ranked.slice(0, 2),
    ].map(item => [item.memory.id, item])).values()];
    const compatiblePeers = originMemories.filter(candidate => candidate.id !== memory.id
      && memoryWorldsCompatible(memory, candidate, { allowRealSpaces: true }));
    const peerCandidateIds = selectBoundedPeers(memory, compatiblePeers, {
      memoryIndex: originOrder.get(memory.id) ?? 0, peerIndex: originOrder, vector, embeddings, query,
    }).map(candidate => candidate.id);
    return { memory, candidates, peerCandidateIds };
  });
  // Give each event's strongest candidates a place before lower ranked ones.
  const candidateIds = new Set();
  for (let rank = 0; rankings.some(item => rank < item.candidates.length); rank++) {
    for (const { candidates } of rankings) {
      const id = candidates[rank]?.memory.id;
      if (id && !anchorIds.has(id)) candidateIds.add(id);
    }
  }
  return { anchorMemoryIds: memoryIds, candidateIds: [...candidateIds], origins: rankings.map(({ memory, candidates, peerCandidateIds }) => {
    const historical = candidates.filter(candidate => !anchorIds.has(candidate.memory.id));
    return { memoryId: memory.id, candidateIds: historical.map(candidate => candidate.memory.id),
      leadingCandidateId: historical.find(candidate => candidate.lexical > 0 || candidate.score >= minimumSimilarity)?.memory.id,
      strongCandidateIds: historical.filter(candidate => candidate.strong).map(candidate => candidate.memory.id),
      ...(peerCandidateIds.length ? { peerCandidateIds } : {}) };
  }) };
}

function eventInput({ memory, candidates, disputeCandidateIds, limited }) {
  const candidateIds = candidates.map(candidate => candidate.id);
  const closedDisputeCandidateIds = candidateIds.filter(id => !disputeCandidateIds.includes(id));
  return { memoryId: memory.id, candidateIds,
    ...(closedDisputeCandidateIds.length && { closedDisputeCandidateIds }),
    ...(limited && { candidateCoverage: 'limited' }) };
}
export function prepareEventContinuity({ repository, agentId, selection, historyMemoryIds = selection.candidateIds,
  generator, maximumRequestCharacters = Infinity, promptLanguage }) {
  const snapshots = new Map(), views = new Map();
  const sourceView = executionEventSourceView(repository, agentId);
  const anchorIds = new Set(selection.anchorMemoryIds || selection.origins.map(origin => origin.memoryId));
  const visible = [...new Set([...anchorIds, ...historyMemoryIds])].map(id => repository.getMemory(id))
    .filter(memory => memory?.agent_id === agentId && memory.kind === 'event' && memory.layer !== 'provisional'
      && (['active', 'superseded'].includes(memory.status) || isCurrentDisputeAnchor(memory))
      && (!sourceView || sourceView.memoryIds.has(memory.id)));
  const remember = id => {
    if (!views.has(id)) {
      const detail = repository.getMemoryDetail(agentId, id);
      const active = detail?.sources.length && detail.sources.every(source => source.agent_id === agentId && source.lifecycle === 'active'
        && (!sourceView || sourceView.sourceIds.has(source.id)));
      if (active) snapshots.set(id, fingerprint(detail));
      views.set(id, active ? view(detail.memory, detail) : null);
    }
    return views.get(id);
  };
  const byId = new Map(visible.map(memory => [memory.id, memory]));
  const visibleIndex = new Map(visible.map((memory, index) => [memory.id, index]));
  const visibleAnchors = visible.filter(memory => anchorIds.has(memory.id));
  const visibleHistory = visible.filter(memory => !anchorIds.has(memory.id));
  const visibleAnchorIndex = new Map(visibleAnchors.map((memory, index) => [memory.id, index]));
  const items = selection.origins.flatMap(({ memoryId, candidateIds = [], leadingCandidateId, strongCandidateIds = [], peerCandidateIds }) => {
    const memory = byId.get(memoryId);
    if (!memory || memory.metadata?.eventContinuity || !remember(memoryId)) return [];
    const candidates = selectScopedEventCandidates({
      memory, memoryId, candidateIds, leadingCandidateId, strongCandidateIds, peerCandidateIds,
      byId, anchorIds, visibleAnchors, visibleHistory, visibleAnchorIndex,
    }).map(candidate => remember(candidate.id)).filter(Boolean);
    const available = new Set(candidates.map(candidate => candidate.id));
    const limited = candidateIds.length > 0 && !candidateIds.some(id => available.has(id))
      || Boolean(leadingCandidateId && !available.has(leadingCandidateId))
      || strongCandidateIds.some(id => !available.has(id));
    return [{ memory: remember(memoryId), candidates, limited,
      disputeCandidateIds: isCurrentDisputeAnchor(memory) ? [] : candidates.filter(candidate => {
        const node = byId.get(candidate.id);
        return node.status === 'active' || isCurrentDisputeAnchor(node);
      }).map(candidate => candidate.id),
      reviewCandidateIds: [...new Set([...available, ...candidateIds])],
      contentHash: prepareMemoryEmbeddingDocument(repository, memory).contentHash }];
  });
  const inputs = items.filter(item => item.candidates.length);
  promptLanguage ??= memoryTextLanguage(items.map(item => item.memory));
  const english = promptLanguage === 'en';
  const narrativePolicy = english ? 'First person in a memory refers to its owner. First person in a source or quotation refers to its actual speaker.'
    : '记忆中的“我”属于记忆拥有者。原文及引语中的“我”属于实际说话者。';
  const material = eventSourceMaterial(repository, agentId, [...snapshots.keys()]);
  const memoryCompare = buildMemoryOrder(inputs, anchorIds, visibleIndex);
  const request = inputs.length ? withEventReferences({ schemaName: 'memory-event-continuity-v2', schema: EVENT_CONTINUITY_SCHEMA,
    modelSchema: eventContinuityModelSchema(promptLanguage), systemPrompt: eventPrompt(promptLanguage), promptLanguage,
    organizationPrompt: [decisionPrompt('continuityEvents', promptLanguage), narrativePolicy,
      english ? 'Find the quotations for both ends by sourceIds.' : '两端原话按 sourceIds 查询。'].join(' '),
    input: JSON.stringify({ memoryOwner: { actorRole: 'agent', actorKey: agentId },
      narrativePolicy,
      memories: eventMemories(inputs, memoryCompare),
      events: inputs.map(eventInput) }),
    ...(material ? { sourceMaterial: material } : {}),
  }, repository, agentId) : null;
  if (request) assertEventContinuityRequestBudget(request, generator, maximumRequestCharacters);
  return { items, request, snapshots, maximumRequestCharacters, anchorMemoryIds: [...anchorIds] };
}

function indexMatches(matches, items, { allowImplicitNew = false } = {}) {
  const byId = Map.groupBy(matches, match => match?.memoryId);
  const expectedIds = new Set(items.map(item => item.memory.id));
  const missingMemoryIds = allowImplicitNew ? [] : [...expectedIds].filter(id => !byId.has(id));
  const unexpectedMemoryIds = [...byId.keys()].filter(id => !expectedIds.has(id));
  const duplicateMemoryIds = [...byId.keys()].filter(id => byId.get(id).length > 1);
  const diagnostics = missingMemoryIds.length || unexpectedMemoryIds.length || duplicateMemoryIds.length
    ? { expectedCount: items.length, returnedCount: matches.length, missingMemoryIds, unexpectedMemoryIds, duplicateMemoryIds }
    : null;
  return { byId, diagnostics };
}

function inspectDecision(item, matches = [], model) {
  if (matches.length !== 1) return { match: null, problems: [matches.length ? 'duplicate-decision' : 'missing-decision'] };
  let [match] = matches;
  const problems = [];
  const candidateId = match?.candidateId == null ? '' : typeof match.candidateId === 'string' ? match.candidateId.trim() : null;
  const relation = match?.relation == null ? '' : typeof match.relation === 'string' ? match.relation.trim() : null;
  const rationaleText = match?.rationale == null ? '' : typeof match.rationale === 'string' ? match.rationale.trim() : null;
  if (!match || match.memoryId !== item.memory.id || !resolutions.includes(match.resolution)
    || candidateId === null || relation === null || rationaleText === null) {
    return { match, problems: ['invalid-decision-shape'] };
  }
  match = { ...match, candidateId, relation, rationale: rationaleText };
  const target = item.candidates.find(candidate => candidate.id === match.candidateId);
  if (match.resolution !== 'matched') {
    if (match.candidateId || match.relation) problems.push('non-matched-decision-has-link');
  } else {
    if (!target) problems.push('candidate-is-not-available-for-this-event');
    if (!relations.includes(match.relation)) problems.push('invalid-relation');
    if (target && match.relation === 'contradicts' && !item.disputeCandidateIds.includes(match.candidateId)) {
      problems.push('event-contradiction-requires-open-target');
    }
  }
  if (!problems.length) {
    if (model && !model.isCurrent({ displayNames: false })) {
      return { match, problems, personStale: true };
    }
    try {
      const codec = model?.scope([item.memory.id, ...item.candidates.map(candidate => candidate.id)]);
      if (target && match.relation === 'contradicts') {
        const sourceQuotes = Object.hasOwn(match, 'newQuote') || Object.hasOwn(match, 'oldQuote') ? [match.newQuote, match.oldQuote] : undefined;
        const rationale = bindEventContradictionRationale(rationaleText, item.memory, target, item.memory.sources, target.sources, model, codec, sourceQuotes);
        if (!rationale) problems.push('event-contradiction-requires-two-source-quotes');
        else match = { ...match, rationale };
      } else if (codec && rationaleText) match = { ...match, rationale: codec.decodeText(rationaleText) };
    } catch { problems.push('event-person-reference-invalid'); }
  }
  if (match.wireRejection && !problems.length) problems.push('invalid-decision-shape');

  return { match, problems, personStale: false };
}

function decision(item, match) {
  const target = match.resolution === 'matched' ? item.candidates.find(candidate => candidate.id === match.candidateId) : null;
  const sourceQuotes = match.rationale?.sourceQuotes;
  return { memoryId: item.memory.id, resolution: match.resolution, candidateId: target?.id || '',
    relation: target ? match.relation : '', rationale: sourceQuotes ? match.rationale.summary : match.rationale,
    ...(sourceQuotes && { sourceQuotes }), contentHash: item.contentHash,
    candidateIds: item.reviewCandidateIds,
    evidenceSourceIds: target ? [...new Set([item.memory, target].flatMap(memory => memory.sources.map(source => source.id)))] : [] };
}

export async function applyEventContinuity({ repository, agentId, prepared, generator, repairGenerator = generator, usageLedgerPath,
  settlePartial = false }) {
  const { items, request, snapshots, maximumRequestCharacters = Infinity } = prepared;
  if (!items.length) return { status: 'skipped', results: [] };
  const warnings = [];
  const generate = async (request, feature, invoke = generator) => {
    let observed;
    try { observed = await invoke(request); assertEventSourceExecutionCurrent(); return observed; }
    catch (error) { observed ||= error; assertEventSourceExecutionCurrent(); throw error; }
    finally {
      if (usageLedgerPath && observed?.usage) try {
        await appendUsageEvent(usageLedgerPath, { timestamp: new Date().toISOString(), agentId,
          provider: observed.metadata?.provider || '', model: observed.model, requestId: observed.requestId || '',
          source: 'memory-analysis', feature, usage: observed.usage });
      } catch (error) { warnings.push(`Usage ledger write failed: ${error.message}`); }
    }
  };
  const isCurrent = id => snapshots.get(id) === fingerprint(repository.getMemoryDetail(agentId, id));
  const checkSnapshots = () => {
    if ([...snapshots.keys()].some(id => !isCurrent(id))) throw new Error('Event continuity evidence changed during analysis.');
  };
  let generation = null;
  if (request) {
    try { generation = await generate(request, 'event-continuity'); }
    catch (error) {
      generation = truncatedModelReceipt(request, error, { allowEmpty: true });
      if (!generation) throw error;
    }
  }
  const requested = items.filter(item => item.candidates.length);
  let matches = [], parseError = '';
  if (generation) {
    if (generation.output == null && generation.metadata?.outputTruncated) {
      parseError = generation.message || 'Event continuity output was truncated.';
    } else {
      try { matches = parseEventContinuity(resolveModelOutput(request, generation)).matches; }
      catch (error) { parseError = error.message; }
    }
  }
  const expectedIds = new Set(requested.map(item => item.memory.id));
  const hasMalformedMatch = matches.some(match => !match || typeof match !== 'object' || Array.isArray(match)
    || typeof match.memoryId !== 'string' || !match.memoryId.trim()
    || (match.wireRejection && !expectedIds.has(match.memoryId)));
  const allowImplicitNew = !parseError && !generation?.metadata?.outputTruncated && !hasMalformedMatch;
  const { byId, diagnostics } = indexMatches(matches, requested, { allowImplicitNew });
  const coverage = diagnostics || parseError ? { initial: { ...diagnostics, ...(parseError ? { parseError } : {}) } } : {};
  const accepted = new Map(), invalid = [], reviews = new Map();
  const expired = [];
  const itemById = new Map(items.map(item => [item.memory.id, item]));
  const order = new Map(items.map(({ memory }, index) => [memory.id, index]));
  for (const item of items) {
    const matches = item.candidates.length
      ? (byId.get(item.memory.id) ?? (allowImplicitNew ? [{
        memoryId: item.memory.id, resolution: 'new', candidateId: '', relation: '', rationale: '',
      }] : undefined))
      : [{
        memoryId: item.memory.id, resolution: item.limited ? 'ambiguous' : 'new',
        rationale: item.limited ? '相关候选超出本组材料预算，暂未判断是否延续。' : '没有可用的事件候选。',
      }];
    const { match, problems, personStale } = inspectDecision(item, matches, generation?.personModel ?? request?.personModel);
    if (personStale) {
      if (settlePartial) {
        expired.push(item.memory.id);
        continue;
      }
      throw Object.assign(new Error('Person evidence changed during event continuity.'), { code: 'EVENT_CONTINUITY_INPUT_CHANGED' });
    }
    if (settlePartial && (!isCurrent(item.memory.id) || (match?.resolution === 'matched'
      && item.candidates.some(candidate => candidate.id === match.candidateId) && !isCurrent(match.candidateId)))) {
      expired.push(item.memory.id);
      continue;
    }
    if (problems.length) invalid.push({ item, match, problems });
    else accepted.set(item.memory.id, decision(item, match));
  }
  invalid.push(...extractBatchContradictionConflicts({ accepted, itemById, order, makeDecision: decision }));
  const lockedIds = new Set(accepted.keys());
  if (invalid.length) {
    if (!settlePartial) checkSnapshots();
    const originalInput = JSON.parse(request.input);
    const { maximumReservedOutputTokens, templateTokens } = MODEL_TOKEN_BUDGETS.organization;
    const budget = modelRequestTokenBudget(repairGenerator, { maximumReservedOutputTokens, templateTokens });
    const anchorIds = new Set(prepared.anchorMemoryIds || items.map(item => item.memory.id));
    const baseOrder = new Map(originalInput.memories.map((memory, index) => [memory.id, index]));
    const memoryCompare = buildMemoryOrder(invalid.map(({ item }) => item), anchorIds, baseOrder);
    const prepare = batch => {
      const focused = batch.map(({ item }) => item);
      const materials = eventMemories(focused, memoryCompare);
      const repairRequest = withEventReferences({ ...request,
        modelSchema: eventContinuityModelSchema(request.promptLanguage, { repair: true }),
        systemPrompt: eventPrompt(request.promptLanguage, { repair: true }),
        input: JSON.stringify({ memoryOwner: originalInput.memoryOwner, narrativePolicy: originalInput.narrativePolicy,
          memories: materials,
          events: focused.map(eventInput),
          validationErrors: batch.map(({ item, match, problems }) => ({ memoryId: item.memory.id,
            ...(match ? { previousDecision: { resolution: match.resolution, candidateId: match.candidateId, relation: match.relation } } : {}),
            problems })) }),
        ...(request.sourceMaterial ? { sourceMaterial: eventSourceMaterial(repository, agentId, materials.map(memory => memory.id)) } : {}),
      }, repository, agentId);
      return { request: repairRequest, focused };
    };
    const repaired = new Map(), repairErrors = new Map(), repairCoverage = [];
    await runModelRequestBatches(invalid, {
      budget,
      prepare,
      itemKey: entry => entry.item.memory.id,
      async send(packet) {
        let response, truncatedError = null;
        try {
          assertEventContinuityRequestBudget(packet.request, repairGenerator, maximumRequestCharacters, 'repair');
          response = await generate(packet.request, 'event-continuity-repair', repairGenerator);
        } catch (error) {
          assertEventSourceExecutionCurrent();
          if (modelRequestFailureKind(error) === 'input') throw error;
          if (modelRequestFailureKind(error) === 'output') {
            const partialReceipt = truncatedModelReceipt(packet.request, error);
            if (partialReceipt) {
              truncatedError = error;
              response = partialReceipt;
            } else {
              return { committed: 0, remaining: packet.items, reason: 'output-truncated', error };
            }
          } else {
            for (const item of packet.focused) repairErrors.set(item.memory.id, error.message);
            return { remaining: [] };
          }
        }
        const truncated = Boolean(truncatedError || response?.metadata?.outputTruncated);
        const maxTokensFailure = message => truncatedError || Object.assign(new Error(message),
          { code: 'MAX_TOKENS', requestId: response?.requestId, metadata: response?.metadata });
        let parsed;
        try {
          parsed = parseEventContinuity(resolveModelOutput(packet.request, response));
        } catch (error) {
          if (truncated) {
            return { committed: 0, remaining: packet.items, reason: 'output-truncated',
              error: maxTokensFailure(error.message || 'Event continuity repair output was truncated.') };
          }
          for (const item of packet.focused) repairErrors.set(item.memory.id, error.message);
          return { remaining: [] };
        }
        const indexed = indexMatches(parsed.matches, packet.focused);
        if (indexed.diagnostics) repairCoverage.push(indexed.diagnostics);
        const omitted = [];
        let committed = 0;
        for (let index = 0; index < packet.focused.length; index++) {
          const item = packet.focused[index];
          if (truncated && !indexed.byId.has(item.memory.id)) {
            omitted.push(packet.items[index]);
            continue;
          }
          const inspected = inspectDecision(item, indexed.byId.get(item.memory.id), response.personModel ?? packet.request.personModel);
          if (inspected.personStale) {
            if (settlePartial) {
              expired.push(item.memory.id);
              continue;
            }
            throw Object.assign(new Error('Person evidence changed during event continuity.'), { code: 'EVENT_CONTINUITY_INPUT_CHANGED' });
          }
          repaired.set(item.memory.id, inspected);
          if (!inspected.problems.length) committed += 1;
        }
        if (truncated && omitted.length) {
          return { committed, remaining: omitted, reason: 'output-truncated',
            error: maxTokensFailure('Event continuity repair output was truncated.') };
        }
        return { remaining: [] };
      },
      onFailure(failedEntries, failure) {
        assertEventSourceExecutionCurrent();
        if (failure?.code === 'EVENT_CONTINUITY_INPUT_CHANGED') throw failure;
        const reason = typeof failure === 'string' ? failure : failure?.message || '';
        for (const { item } of failedEntries) repairErrors.set(item.memory.id, reason);
      },
    });
    if (repairCoverage.length === 1) [coverage.repair] = repairCoverage;
    if (repairCoverage.length > 1) coverage.repairBatches = repairCoverage;
    const repairedEntries = new Map();
    const expiredSet = new Set(expired);
    for (const entry of invalid) {
      if (expiredSet.has(entry.item.memory.id)) continue;
      const { match, problems } = repaired.get(entry.item.memory.id) ?? inspectDecision(entry.item);
      if (!problems.length) {
        accepted.set(entry.item.memory.id, decision(entry.item, match));
        repairedEntries.set(entry.item.memory.id, { entry, match });
      } else {
        const rationale = '自动事件关联未通过校验，已停止重试并转人工审核。';
        accepted.set(entry.item.memory.id, decision(entry.item, { resolution: 'ambiguous', rationale }));
        reviews.set(entry.item.memory.id, { origin: 'validation', originalDecision: entry.match && { resolution: entry.match.resolution, candidateId: entry.match.candidateId, relation: entry.match.relation },
          originalProblems: entry.problems, repairDecision: match && { resolution: match.resolution, candidateId: match.candidateId, relation: match.relation }, repairProblems: problems,
          repairError: repairErrors.get(entry.item.memory.id) || '' });
      }
    }
    resolveRepairedContradictionConflicts({
      accepted, itemById, order, lockedIds, repairedEntries, repairErrors, reviews, makeDecision: decision,
    });
  }
  const reviewTasks = [];
  const results = repository.transaction(() => {
    if (!settlePartial) checkSnapshots();
    const decisions = [...accepted.values()].filter(decision => {
      if (!settlePartial || isCurrent(decision.memoryId) && (!decision.candidateId || isCurrent(decision.candidateId))) return true;
      expired.push(decision.memoryId);
      return false;
    });
    const storedById = new Map(orderEventContinuityDecisions(decisions)
      .map(decision => [decision.memoryId, repository.bindEventContinuity({ agentId, ...decision })]));
    const stored = decisions.map(decision => storedById.get(decision.memoryId));
    const ambiguous = new Map(decisions.filter(decision => decision.resolution === 'ambiguous')
      .map(decision => [decision.memoryId, new Set(decision.candidateIds)]));
    for (const decision of decisions) if (decision.resolution === 'ambiguous') {
      const diagnostics = reviews.get(decision.memoryId);
      // A reciprocal uncertain pair has one review, owned by the later origin.
      // Other candidates and any invalid model decision retain their records.
      const candidateIds = decision.candidateIds.filter(id => !ambiguous.get(id)?.has(decision.memoryId)
        || order.get(decision.memoryId) > order.get(id));
      if (!candidateIds.length && decision.candidateIds.length && !diagnostics) continue;
      const task = recordEventContinuityReview(repository, { agentId, ...decision, candidateIds, diagnostics });
      reviewTasks.push({ memoryId: decision.memoryId, taskId: task.id, reason: reviews.has(decision.memoryId) ? 'validation-failed' : 'ambiguous' });
    }
    return stored;
  });
  return { status: expired.length ? 'partial-failure' : 'completed', warnings, reviews: reviewTasks,
    ...(expired.length ? { expiredMemoryIds: expired } : {}),
    repair: { requested: invalid.length, repaired: invalid.length - reviews.size, sentToReview: reviews.size },
    ...(invalid.length ? { repairReasons: Object.fromEntries([...Map.groupBy(invalid.flatMap(item => item.problems), reason => reason)]
      .map(([reason, occurrences]) => [reason, occurrences.length])) } : {}),
    ...(Object.keys(coverage).length ? { coverage } : {}),
    results: results.map(memory => ({ memoryId: memory.id, ...memory.metadata.eventContinuity })) };
}
