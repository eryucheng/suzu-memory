import { isDeepStrictEqual } from 'node:util';
import { boundActorEntity, readReportedStateDraft, relationshipComparisonVersion } from '@suzu-memory/core';
import { bindStateJudgment } from './state-judgment-engine.mjs';
import { stateJudgmentHash } from './state-judgment-storage.mjs';

const timeByState = { current: 'current', timeless: 'timeless', planned: 'future', historical: 'past' };

function relationshipSlot(type, roleCode, namingType, direction, value, scope, valueSpans, scopeSpans, samePerson) {
  return [type, roleCode || '', namingType || 'none', direction, roleCode ? '' : value || '', scope || '',
    valueSpans || [], scopeSpans || [], samePerson || ''];
}

export function prepareExtractedRelationship(repository, request, snapshot) {
  const read = request.metadata.relationshipJudgment;
  const { comparison, ambiguous, link, temporalState, samePerson, ...observation } = read;
  const target = snapshot.target;
  const slot = relationshipSlot(target.relationshipDimension, target.roleCode, read.namingType, read.direction,
    read.value, read.scope, read.valuePersonSpans, read.scopePersonSpans, samePerson?.person);
  const canonicalKey = 'relationship-' + stateJudgmentHash([
    target.counterpartEntityId || [target.counterpartRole, target.counterpartKey], slot,
  ]).slice(0, 24);
  // Two archives can finish before either publishes. An identical assertion can
  // attach its own sources to the state already written under this key.
  const current = !comparison && !ambiguous && read.verdict === 'assertion' && ['start', 'none'].includes(read.change)
    ? repository.getCurrentCanonicalMemory({ ...snapshot.world, agentId: request.agent_id, subjectRole: request.subject_role,
      subjectKey: request.subject_key, canonicalKey, stateFamily: 'relationship', representationLayer: 'reported', includeDisputed: true }) : null;
  const draft = current && readReportedStateDraft(current);
  const view = draft?.relationshipView;
  const existingSlot = view && relationshipSlot(view.relationType, view.roleCode, view.namingType, view.expressedDirection,
    view.valueText || view.label, view.scopeLabel, view.labelPersonSpans, view.scopePersonSpans, draft.samePerson?.entityId);
  const repeated = view && current.status === 'active' && !current.valid_to
    && view.polarity === ({ affirm: 'affirmed', deny: 'denied', conditional: 'conditional' })[read.stance]
    && view.duration === read.duration && isDeepStrictEqual(existingSlot, slot);
  const picked = comparison || (repeated && { memoryId: current.id, canonicalKey: current.canonical_key,
    scopeKey: current.state_scope_key, state: relationshipComparisonVersion(current) });
  const matchRef = picked?.memoryId || (ambiguous || current ? 'ambiguous' : '');
  const candidates = picked ? [{ anchor: { id: matchRef }, extractedComparison: picked }] : [];
  const observations = snapshot.memories.flatMap(memory => {
    if (samePerson && !memory.sourceIds.includes(samePerson.sourceId)) return [];
    const sourceIds = samePerson ? [samePerson.sourceId] : memory.sourceIds;
    return [{ ...observation, memoryId: memory.id, sourceIds, reason: '',
      relationType: target.relationshipDimension, roleCode: target.roleCode,
      ...(samePerson && { samePerson: [samePerson] }), subjectMatch: 'same', targetMatch: 'exact',
      time: timeByState[temporalState] || 'unknown' }];
  });
  const links = picked ? observations.map(({ memoryId }) => ({ from: memoryId,
    to: matchRef, relation: repeated ? 'supports' : link, overlap: ['narrows', 'broadens'].includes(link) ? 'partial' : 'exact' })) : [];
  const currentMemories = new Map(snapshot.memories.map(memory => [memory.id, memory]));
  const sourceToReal = new Map(snapshot.sourceRecords.map(source => [source.id, source.id]));
  const holder = boundActorEntity(repository, request.agent_id, request.subject_role, request.subject_key, snapshot.world)?.id;
  const scope = { currentMemories, sourceToReal, memoryToReal: new Map([...currentMemories.keys()].map(id => [id, id])),
    candidates: new Map(candidates.map(candidate => [candidate.anchor.id, candidate])),
    earlier: new Map(), valueToReal: new Map(),
    targetPeople: { holder, counterpart: snapshot.target.counterpartEntityId }, decodePerson: id => id };
  const inputHash = stateJudgmentHash([request.input_hash, read, snapshot.sourceRecords]);
  const judgment = bindStateJudgment({ matchRef, observations, links }, scope, snapshot, inputHash, 'relationship');
  return { judgment, canonicalKey, candidates };
}
