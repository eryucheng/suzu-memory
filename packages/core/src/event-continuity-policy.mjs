import { joinPersonText, normalizePersonText, createPersonTextAccessor } from './person-text.mjs';
import { createHash } from 'node:crypto';
import { executionEventSourceView } from './event-source-execution.mjs';
import {
  evidenceSourceSpaceKind,
  evidenceSourceSpeakerIdentity,
  evidenceSpeakerAuthorizesReportedState,
  reportedStateEvidenceAvailable,
} from './evidence-source-helpers.mjs';
import { memoryWorldScope, memoryWorldsCompatible } from './ontology.mjs';
import { reconcileReportedStateEvidence } from './reported-state-evidence.mjs';
import { ROOT_STATE_SCOPE_KEY } from './state-scope.mjs';
import { withEmbeddingInputMutation } from './embedding-invalidation.mjs';
import { MEMORY_DISPUTE_PROVENANCE } from './memory-dispute-predicates.mjs';
import { refreshMemoryDisputes } from './memory-disputes.mjs';
import {
  EVENT_CONTINUITY_MODEL_PROVENANCE as modelProvenance,
  EVENT_CONTINUITY_HUMAN_PROVENANCE as humanProvenance,
  EVENT_CONTINUITY_PROVENANCES as provenance,
  EVENT_CONTINUITY_TERMINAL_RELATIONS as terminalRelations,
  eventContinuityFingerprint,
  goalEvidenceHash,
  eventGoalEvidenceIsCurrent,
} from './event-continuity-evidence.mjs';

export { eventContinuityFingerprint, eventGoalEvidenceIsCurrent };

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function restoreEventContinuityEdges(repository) {
  const affected = repository.database.prepare(`
    SELECT origin.agent_id, origin.id, target.id AS target_id,
      json_extract(origin.metadata_json, '$.eventContinuity') AS decision,
      COALESCE(json_extract(origin.metadata_json, '$.eventContinuityRevision'), 0) AS revision
    FROM memory_nodes origin
    JOIN memory_nodes target ON target.agent_id = origin.agent_id AND target.id <> origin.id
      AND target.id = json_extract(origin.metadata_json, '$.eventContinuity.targetMemoryId')
    LEFT JOIN memory_edges edge ON edge.agent_id = origin.agent_id
      AND edge.from_memory_id = origin.id AND edge.to_memory_id = target.id AND edge.relation = 'same_thread'
    WHERE json_extract(origin.metadata_json, '$.eventContinuity.resolution') = 'matched'
      AND origin.kind = 'event' AND target.kind = 'event'
      AND origin.status IN ('active', 'superseded') AND target.status IN ('active', 'superseded')
      AND origin.layer <> 'provisional' AND target.layer <> 'provisional'
      AND origin.canonical_key <> '' AND origin.canonical_key = target.canonical_key
      AND origin.canonical_key = json_extract(origin.metadata_json, '$.eventIdentityKey')
      AND target.canonical_key = json_extract(target.metadata_json, '$.eventIdentityKey')
      AND memory_worlds_compatible(origin.reality, origin.world_id, origin.world_frame,
        target.reality, target.world_id, target.world_frame) = 1
      AND (edge.id IS NULL OR edge.provenance = 'association-builder-v1')
  `).all();
  const readSources = repository.database.prepare(`
    SELECT link.memory_id, source.id
    FROM memory_sources link JOIN source_records source ON source.id = link.source_id
    WHERE link.memory_id IN (?, ?) AND source.agent_id = ? AND source.lifecycle = 'active'
  `);
  const acceptedReview = repository.database.prepare(`
    SELECT 1 FROM memory_maintenance_tasks review
    WHERE review.agent_id = ? AND review.task_type = 'event-continuity-review' AND review.review_state = 'accepted'
      AND json_extract(review.payload_json, '$.memoryId') = ?
      AND json_extract(review.result_json, '$.contentHash') = ?
      AND COALESCE(json_extract(review.payload_json, '$.revision'), 0) = ?
      AND ? IN (SELECT value FROM json_each(review.payload_json, '$.candidateIds'))
    LIMIT 1
  `);
  for (const row of affected) {
    const { evidenceSourceIds, rationale, personSpans, contentHash } = JSON.parse(row.decision);
    if (!Array.isArray(evidenceSourceIds) || !evidenceSourceIds.length) continue;
    const evidence = new Set(evidenceSourceIds);
    const links = readSources.all(row.id, row.target_id, row.agent_id).filter(source => evidence.has(source.id));
    if (new Set(links.map(source => source.memory_id)).size !== 2
      || new Set(links.map(source => source.id)).size !== evidence.size) continue;

    const reviewed = acceptedReview.get(row.agent_id, row.id, contentHash || '', row.revision, row.target_id);
    repository.upsertEdge({
      agentId: row.agent_id, fromMemoryId: row.id, toMemoryId: row.target_id, relation: 'same_thread',
      direction: 'directed', weight: 1, confidence: 1, provenance: reviewed ? humanProvenance : modelProvenance,
      metadata: { evidenceSourceIds, rationale, ...(personSpans && { personSpans }) },
    });
  }
}

export function queueEventGoalEvaluations(repository, agentId, memory, target, relation, evidenceSourceIds) {
  if (!target || !terminalRelations.has(relation) || memory.status !== 'active' || memory.reality !== 'real'
    || !['user', 'agent', 'other'].includes(memory.subject_role) || !memory.subject_key
    || memory.subject_role !== target.subject_role || memory.subject_key !== target.subject_key
    || !memoryWorldsCompatible(memory, target, { allowRealSpaces: true })) return;
  const view = executionEventSourceView(repository, agentId);
  if (view && (!view.allows(memory) || !view.allows(target))) return;
  const proof = new Set(evidenceSourceIds);
  const sources = id => repository.listMemorySources(id).filter(source => source.relation === 'evidence'
    && source.lifecycle === 'active' && proof.has(source.id) && (!view || view.sourceIds.has(source.id)));
  const targetSources = sources(target.id);
  const completionRoles = repository.listMemoryRoles(memory.id).map(role => ({
    role: role.role, actorRole: role.actor_role, actorKey: role.actor_key,
  }));
  const completionEvidence = {
    kind: 'utterance', subjectRole: memory.subject_role, subjectKey: memory.subject_key, actorRoles: completionRoles,
  };
  const completionTarget = { subjectRole: memory.subject_role, subjectKey: memory.subject_key };
  const completionSources = sources(memory.id).filter(source => {
    const author = evidenceSourceSpeakerIdentity(source);
    if (!author && !completionRoles.some(role => role.role === 'speaker')) return false;
    return evidenceSpeakerAuthorizesReportedState(author, completionEvidence, completionTarget, {
      spaceKind: evidenceSourceSpaceKind(source),
      allowUserReportAboutOther: true,
    });
  });
  if (!targetSources.length || !completionSources.length) return;
  // Earlier versions can still hold the evidence that identifies the open goal.
  const rows = repository.database.prepare(`SELECT DISTINCT node.id, node.canonical_key FROM memory_sources link
    JOIN memory_nodes node ON node.id=link.memory_id
    WHERE node.agent_id=? AND node.subject_role=? AND node.subject_key=? AND node.reality='real'
      AND memory_worlds_compatible(node.reality, node.world_id, node.world_frame, ?, ?, ?)
      AND node.state_family='goal' AND node.representation_layer='reported' AND node.state_scope_key=?
      AND node.layer<>'provisional' AND (node.status IN ('active','superseded') OR (node.status='disputed'
        AND node.valid_to IS NULL AND json_extract(node.metadata_json, '$.memoryDisputeBase')=1))
      AND ${reportedStateEvidenceAvailable('link')}
      AND link.source_id IN (SELECT value FROM json_each(?))`).all(agentId, memory.subject_role, memory.subject_key,
    memory.reality, memory.world_id, memory.world_frame, ROOT_STATE_SCOPE_KEY, JSON.stringify(targetSources.map(source => source.id)));
  const goalKeys = new Set(rows.filter(row => !view || view.memoryIds.has(row.id)).map(row => row.canonical_key).filter(Boolean));
  if (!goalKeys.size) return;
  const evidence = { memoryId: memory.id, targetMemoryId: target.id, relation,
    revision: Number(memory.metadata.eventContinuityRevision || 0),
    sourceIds: [...new Set([...targetSources, ...completionSources].map(source => source.id))].sort(),
    evidenceHash: goalEvidenceHash(repository, agentId, memory.id, target.id) };
  const withdrawn = repository.database.prepare(`SELECT 1 FROM memory_state_analysis_requests request
    JOIN memory_reported_state_proposals proposal ON proposal.agent_id=request.agent_id
      AND proposal.id=json_extract(request.metadata_json,'$.proposalId')
    WHERE request.agent_id=? AND request.canonical_key=? AND proposal.review_state='dismissed'
      AND json_extract(request.metadata_json,'$.eventGoalEvidence.evidenceHash')=? LIMIT 1`);
  const existing = repository.database.prepare(`SELECT 1 FROM memory_state_analysis_requests
    WHERE agent_id=? AND batch_id=? AND candidate_index=0`);
  const knownAt = completionSources.map(source => source.known_at).filter(Boolean).sort().at(-1);
  for (const canonicalKey of goalKeys) {
    const batchId = 'event-goal-' + hash([canonicalKey, evidence]).slice(0,24);
    if (existing.get(agentId, batchId) || withdrawn.get(agentId, canonicalKey, evidence.evidenceHash)) continue;
    let current;
    try {
      current = repository.getCurrentCanonicalMemory({ ...memoryWorldScope(memory), agentId,
        subjectRole: memory.subject_role, subjectKey: memory.subject_key, canonicalKey,
        representationLayer: 'reported', stateFamily: 'goal', includeDisputed: true });
    } catch (error) {
      if (error.code !== 'EVENT_SOURCE_TASK_DEFERRED') throw error;
      continue;
    }
    if (!current || !memoryWorldsCompatible(memory, current, { allowRealSpaces: true }) || view && !view.allows(current)
      || Date.parse(knownAt) < Date.parse(current.valid_from)) continue;
    repository.recordStateAnalysisRequest({ agentId, batchId, candidateIndex: 0,
      stateFamily: 'goal', subjectRole: current.subject_role, subjectKey: current.subject_key, canonicalKey,
      targetLabel: current.title || current.content, evidenceMode: 'explicit', representationLayer: 'reported',
      memoryIds: [memory.id], sourceIds: completionSources.map(source => source.id), metadata: { eventGoalEvidence: evidence } });
  }
}

export function revalidateEventGoalEvaluations(repository, agentId, memoryIds) {
  const requests = repository.database.prepare(`SELECT id, status, metadata_json FROM memory_state_analysis_requests
    WHERE agent_id=? AND state_family='goal' AND status IN ('pending','completed')
      AND json_extract(metadata_json,'$.eventGoalEvidence.memoryId') IN (SELECT value FROM json_each(?))`)
    .all(agentId, JSON.stringify(memoryIds));
  const applied = new Set();
  for (const row of requests) {
    const { eventGoalEvidence, proposalId } = JSON.parse(row.metadata_json);
    if (eventGoalEvidenceIsCurrent(repository, agentId, eventGoalEvidence)) continue;
    if (row.status === 'pending') repository.resolveStateAnalysisRequest({ agentId, requestId: row.id, status: 'cancelled',
      errorMessage: 'event-continuity-evidence-changed' });
    else if (proposalId) applied.add(eventGoalEvidence.memoryId);
  }
  if (applied.size) reconcileReportedStateEvidence(repository, { agentId, memoryIds: [...applied] });
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const quoteMarks = [['「', '」'], ['“', '”'], ['"', '"']];
const quotePattern = /「([^」]+)」|“([^”]+)”|"([^"\n]+)"/gu;
const punctuation = { '，': ',', '。': '.', '！': '!', '？': '?', '；': ';', '：': ':' };
const wordCharacter = /[\p{Script=Latin}\p{N}_]/u;
const stripQuoteEnd = text => text.trim().replace(/[,.;:!?]+$/u, '').trimEnd();
const nonSentencePeriod = /\.{2,}|(?<=\d)\.(?=\d)|(?<![\p{Script=Latin}\p{N}_])(?:(?:dr|mr|ms|mrs|prof|sr|jr|st|vs)\.|e\.g\.|i\.e\.)/gu;

function normalizeQuoteSegment(segment) {
  return segment
    .normalize('NFKC')
    .replace(/[“”„‟]/gu, '"')
    .replace(/[‘’‚‛]/gu, "'")
    .replace(/[，。！？；：]/gu, mark => punctuation[mark])
    .toLowerCase();
}

function normalizeQuoteBody(text) {
  let body = '';
  const starts = [];
  const ends = [];
  for (const { segment, index } of graphemes.segment(text)) {
    const segmentEnd = index + segment.length;
    const expanded = normalizeQuoteSegment(segment);
    for (const char of expanded) {
      if (/\s/u.test(char)) {
        if (body.endsWith(' ')) {
          ends[ends.length - 1] = segmentEnd;
        } else {
          body += ' ';
          starts.push(index);
          ends.push(segmentEnd);
        }
      } else {
        body += char;
        for (let i = 0; i < char.length; i++) {
          starts.push(index);
          ends.push(segmentEnd);
        }
      }
    }
  }
  return { text: body, starts, ends };
}

const normalizeQuoteText = text => normalizeQuoteBody(String(text ?? '')).text;

function quoteRange(text, quote) {
  if (typeof text !== 'string' || typeof quote !== 'string') return null;
  const { text: body, starts, ends } = normalizeQuoteBody(text);
  const normalized = normalizeQuoteText(quote);
  const find = (term, from) => {
    for (let start = body.indexOf(term, from); start >= 0; start = body.indexOf(term, start + 1)) {
      const end = start + term.length;
      if (start > 0 && starts[start] === starts[start - 1]) continue;
      if (end < body.length && ends[end - 1] === ends[end]) continue;
      if (wordCharacter.test(term[0]) && wordCharacter.test(body[start - 1] || '')) continue;
      if (wordCharacter.test(term.at(-1)) && wordCharacter.test(body[end] || '')) continue;
      return { start, end, origStart: starts[start], origEnd: ends[end - 1] };
    }
    return null;
  };
  const exact = stripQuoteEnd(normalized);
  if (!exact) return null;
  const literal = find(exact, 0);
  if (literal) return { start: literal.origStart, end: literal.origEnd };
  const terms = normalized.split(/…+|\.{3,}/u).map(stripQuoteEnd).filter(Boolean);
  if (!terms.length) return null;
  const maskedBody = terms.length > 1 ? body.replace(nonSentencePeriod, match => match.replace(/\./gu, ' ')) : body;
  for (let first = find(terms[0], 0); first; first = find(terms[0], first.start + 1)) {
    let current = first;
    for (const term of terms.slice(1)) {
      const next = find(term, current.end);
      if (!next || /[.!?;]/u.test(maskedBody.slice(current.end, next.start))
        || /[\r\n]/u.test(text.slice(current.origEnd, next.origStart))) {
        current = null;
        break;
      }
      current = next;
    }
    if (current) return { start: first.origStart, end: current.origEnd };
  }
  return null;
}

function bindQuote(quote, node, sources, model) {
  if ((node.evidence_mode ?? node.evidenceMode) === 'manual') {
    const wire = model?.wireView(node.id, 'content');
    const content = node.content;
    const text = wire?.text ?? (typeof content === 'string' ? content : content?.text);
    const range = quoteRange(text, quote);
    if (!range) return null;
    try {
      if (wire) return wire.slice(range.start, range.end);
      if (typeof content === 'string') return normalizePersonText(text.slice(range.start, range.end));
      return createPersonTextAccessor(content).slice(range.start, range.end);
    }
    catch (error) { if (error instanceof RangeError) return null; throw error; }
  }
  for (const source of sources) {
    const range = quoteRange(source.content, quote);
    if (range) return normalizePersonText(source.content.slice(range.start, range.end));
  }
  return null;
}

/** Resolve the two quotations into the stored evidence's coordinates. */
export function bindEventContradictionRationale(rationale, memory, target, memorySources, targetSources, model, codec, sourceQuotes) {
  const value = normalizePersonText(rationale ?? '');
  const { text } = value;
  const quotations = sourceQuotes === undefined ? [...text.matchAll(quotePattern)] : [];
  const phrases = sourceQuotes ?? quotations.map(match => match[1] ?? match[2] ?? match[3]);
  if (!Array.isArray(phrases) || phrases.length !== 2 || phrases.some(phrase => typeof phrase !== 'string' || !phrase.trim())) return null;
  if (stripQuoteEnd(normalizeQuoteText(phrases[0])) === stripQuoteEnd(normalizeQuoteText(phrases[1]))) return null;
  const evidence = [[memory, memorySources], [target, targetSources]];
  const excerpts = phrases.map((phrase, i) => bindQuote(phrase, ...evidence[i], model));
  if (excerpts.some(excerpt => !excerpt)
    || stripQuoteEnd(normalizeQuoteText(excerpts[0].text)) === stripQuoteEnd(normalizeQuoteText(excerpts[1].text))) return null;
  const marks = excerpts.map(excerpt => quoteMarks.find(([, end]) => !excerpt.text.includes(end)));
  if (sourceQuotes !== undefined) {
    const summary = codec ? codec.decodeText(text) : value;
    const wrapped = excerpts.map((excerpt, index) => {
      const [start, end] = marks[index] ?? quoteMarks[0];
      return joinPersonText([start, excerpt, end]);
    });
    const parts = summary.text.trim() ? [wrapped[0], ' / ', wrapped[1], ' ', summary] : [wrapped[0], ' / ', wrapped[1]];
    return { ...joinPersonText(parts),
      summary, sourceQuotes: excerpts.map(excerpt => excerpt.text) };
  }
  if (marks.some(pair => !pair)) return null;
  const [first, second] = quotations;
  if (!codec && value.personSpans.length) return value;
  const accessor = createPersonTextAccessor(value);
  const literal = (start, end) => codec ? codec.decodeText(text.slice(start, end)) : accessor.slice(start, end);
  const wrapped = excerpts.map((excerpt, index) => joinPersonText([marks[index][0], excerpt, marks[index][1]]));
  const bound = joinPersonText([literal(0, first.index), wrapped[0], literal(first.index + first[0].length, second.index),
    wrapped[1], literal(second.index + second[0].length, text.length)]);
  return codec || bound.personSpans.length ? bound : bound.text;
}

export function eventContradictionIsGrounded(...args) {
  return Boolean(bindEventContradictionRationale(...args));
}

// Use the existing durable maintenance store; the analysis is complete and its
// uncertain identity decision awaits review, so it must never be claimed again.
export function recordEventContinuityReview(repository, { agentId, memoryId, candidateIds, rationale, contentHash, diagnostics }) {
  const memoryIds = [...new Set([memoryId, ...candidateIds])];
  const fingerprints = Object.fromEntries(memoryIds.map(id => [id, eventContinuityFingerprint(repository, agentId, id)]));
  const revision = Number(repository.getMemory(memoryId)?.metadata?.eventContinuityRevision || 0);
  const task = repository.enqueueMaintenanceTask({ agentId, lane: 'semantic', taskType: 'event-continuity-review',
    payload: { memoryIds, memoryId, candidateIds, fingerprints, revision }, maxAttempts: 1 });
  if (task.wasInserted) repository.database.prepare(`UPDATE memory_maintenance_tasks SET status = 'completed',
    review_state = 'pending', result_json = ?, completed_at = updated_at WHERE agent_id = ? AND id = ?`)
    .run(JSON.stringify({ rationale, contentHash, ...(diagnostics ? { diagnostics } : {}) }), agentId, task.id);
  return repository.getMaintenanceTask(agentId, task.id);
}

export function resolveEventContinuityReview(repository, { agentId, taskId, action, candidateMemoryId = '', actor = 'human', reason = '' }) {
  return repository.transaction(() => {
    const task = repository.getMaintenanceTask(agentId, taskId);
    if (!task || task.task_type !== 'event-continuity-review' || task.review_state !== 'pending') throw new Error('Event continuity is not awaiting review.');
    if (!['accept', 'dismiss'].includes(action)) throw new Error('Unknown event continuity review action.');
    const { memoryId, candidateIds, fingerprints } = task.payload;
    let memory = repository.getMemory(memoryId);
    if (action === 'accept') {
      if (!candidateIds.includes(candidateMemoryId)) throw new Error('Choose an event from the reviewed candidates.');
      for (const id of [memoryId, candidateMemoryId]) {
        if (!fingerprints[id] || fingerprints[id] !== eventContinuityFingerprint(repository, agentId, id)) {
          throw new Error('Event review evidence changed; refresh the association before accepting.');
        }
      }
      const evidenceSourceIds = [...new Set([memoryId, candidateMemoryId].flatMap(id => {
        const detail = repository.getMemoryDetail(agentId, id);
        if (!detail.sources.length || detail.sources.some(source => source.lifecycle !== 'active')) throw new Error('Event review needs active evidence at both endpoints.');
        return detail.sources.map(source => source.id);
      }))];
      memory = repository.bindEventContinuity({ agentId, memoryId, resolution: 'matched', candidateId: candidateMemoryId,
        relation: 'same_thread', contentHash: task.result.contentHash, rationale: reason || task.result.rationale,
        candidateIds, evidenceSourceIds, provenance: humanProvenance });
    } else if (memory && fingerprints[memoryId] === eventContinuityFingerprint(repository, agentId, memoryId)
      && memory.metadata?.eventContinuity?.resolution === 'ambiguous') {
      memory = repository.bindEventContinuity({ agentId, memoryId, resolution: 'new', contentHash: task.result.contentHash,
        rationale: reason || '人工选择保持事件独立。', candidateIds });
    }
    repository.database.prepare(`UPDATE memory_maintenance_tasks SET review_state = ?, reviewed_by = ?, review_note = ?,
      reviewed_at = ?, updated_at = ? WHERE agent_id = ? AND id = ? AND review_state = 'pending'`)
      .run(action === 'accept' ? 'accepted' : 'dismissed', actor, reason, new Date().toISOString(), new Date().toISOString(), agentId, task.id);
    return { status: action === 'accept' ? 'accepted' : 'dismissed', memory, task: repository.getMaintenanceTask(agentId, task.id) };
  });
}

export function invalidateEventContinuity(repository, { agentId, memoryId, sourceIds, reason = '事件材料已修改，原关联判断失效。' }) {
  const memory = repository.getMemory(memoryId);
  if (!memory || memory.agent_id !== agentId) return [];
  return repository.transaction(() => {
    const changedSources = sourceIds && new Set(sourceIds);
    const affectedEvidence = evidence => !changedSources || memory.status === 'deleted'
      || !evidence?.length || evidence.some(id => changedSources.has(id));
    const edges = repository.database.prepare(`SELECT * FROM memory_edges WHERE agent_id = ?
      AND provenance IN (?, ?) AND (from_memory_id = ? OR to_memory_id = ?)`)
      .all(agentId, ...provenance, memoryId, memoryId)
      .filter(edge => affectedEvidence(JSON.parse(edge.metadata_json).evidenceSourceIds));
    const affected = new Set(edges.map(edge => edge.from_memory_id));
    if (affectedEvidence(memory.metadata?.eventContinuity?.evidenceSourceIds)) affected.add(memoryId);
    const reviews = repository.database.prepare(`SELECT payload_json FROM memory_maintenance_tasks
      WHERE agent_id = ? AND task_type = 'event-continuity-review' AND review_state = 'pending'
        AND EXISTS (SELECT 1 FROM json_each(payload_json, '$.memoryIds') WHERE value = ?)`)
      .all(agentId, memoryId);
    for (const review of reviews) affected.add(JSON.parse(review.payload_json).memoryId);
    if (!affected.size) return [];
    const disputes = repository.database.prepare(`SELECT id, from_memory_id, to_memory_id FROM memory_edges
      WHERE agent_id = ? AND relation = 'contradicts' AND provenance = ?
        AND from_memory_id IN (SELECT value FROM json_each(?))`)
      .all(agentId, MEMORY_DISPUTE_PROVENANCE, JSON.stringify([...affected]));
    const unboundSides = new Set(disputes.map(edge => edge.from_memory_id));
    const group = memory.metadata?.eventIdentityKey
      ? repository.database.prepare(`SELECT id FROM memory_nodes WHERE agent_id = ?
          AND json_extract(metadata_json, '$.eventIdentityKey') = ? ORDER BY rowid`).all(agentId, memory.metadata.eventIdentityKey).map(row => row.id)
      : [memoryId];
    repository.database.prepare(`DELETE FROM memory_edges WHERE agent_id = ?
      AND id IN (SELECT value FROM json_each(?))`).run(agentId, JSON.stringify([...edges, ...disputes].map(edge => edge.id)));
    const remaining = repository.database.prepare(`SELECT from_memory_id, to_memory_id FROM memory_edges WHERE agent_id = ?
      AND provenance IN (?, ?) AND relation = 'same_thread'`).all(agentId, ...provenance);
    const unvisited = new Set(group);
    for (const root of group) {
      if (!unvisited.has(root)) continue;
      const component = [root]; unvisited.delete(root);
      for (let index = 0; index < component.length; index++) for (const edge of remaining) {
        const next = edge.from_memory_id === component[index] ? edge.to_memory_id : edge.to_memory_id === component[index] ? edge.from_memory_id : null;
        if (unvisited.delete(next)) component.push(next);
      }
      const key = `event-${createHash('sha256').update(['event', agentId, root].join('\u001f')).digest('hex').slice(0, 24)}`;
      for (const id of component) {
        const node = repository.getMemory(id);
        const metadata = { ...node.metadata, eventIdentityKey: key };
        const timestamp = new Date(Math.max(Date.now(), Date.parse(node.updated_at) + 1)).toISOString();
        withEmbeddingInputMutation(repository, [id], () => repository.database.prepare(
          'UPDATE memory_nodes SET canonical_key = ?, metadata_json = ?, updated_at = ? WHERE agent_id = ? AND id = ?')
          .run(key, JSON.stringify(metadata), timestamp, agentId, id));
        repository.syncSearch(id);
      }
    }
    // An ambiguous decision has no edge yet, so its owner can be outside the
    // edited event's identity component. It still needs fresh candidate analysis.
    for (const id of affected) {
      const node = repository.getMemory(id);
      if (!node || node.agent_id !== agentId) continue;
      const metadata = { ...node.metadata, eventContinuityRevision: Number(node.metadata?.eventContinuityRevision || 0) + 1 };
      delete metadata.eventContinuity;
      if (unboundSides.has(id)) delete metadata.memoryDisputeSide;
      const timestamp = new Date(Math.max(Date.now(), Date.parse(node.updated_at) + 1)).toISOString();
      repository.database.prepare('UPDATE memory_nodes SET metadata_json = ?, updated_at = ? WHERE agent_id = ? AND id = ?')
        .run(JSON.stringify(metadata), timestamp, agentId, id);
      if (unboundSides.has(id) && node.status !== 'deleted' && !node.metadata.manuallyEdited) {
        repository.updateMemoryStatus(id, 'active', { refreshDisputes: false });
      }
    }
    if (disputes.length) refreshMemoryDisputes(repository, agentId, [...affected, ...disputes.map(edge => edge.to_memory_id)]);
    revalidateEventGoalEvaluations(repository, agentId, [...affected]);
    repository.database.prepare(`UPDATE memory_maintenance_tasks SET review_state = 'dismissed', reviewed_by = 'system:memory-invalidation',
      review_note = ?, reviewed_at = ?, updated_at = ?
      WHERE agent_id = ? AND task_type = 'event-continuity-review' AND review_state = 'pending'
        AND EXISTS (SELECT 1 FROM json_each(payload_json, '$.memoryIds') WHERE value = ?)`)
      .run(reason, new Date().toISOString(), new Date().toISOString(), agentId, memoryId);
    return [...affected];
  });
}
