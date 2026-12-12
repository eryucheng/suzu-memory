import { isDeepStrictEqual } from 'node:util';
import { evidenceSpeakerMatchesSubject, evidenceUserReportsOtherSubject } from '@suzu-memory/core';

const clean = value => String(value ?? '').trim();
const unique = values => [...new Set(values)];
const personReference = /(?<![\p{Script=Latin}\p{N}_])P[1-9]\d*(?![\p{Script=Latin}\p{N}_])/gu;

function sourcesFor(refs, memory, scope) {
  const list = Array.isArray(refs) ? refs : [];
  const ids = list.length ? unique(list.map(id => scope.sourceToReal.get(id))) : memory.sourceIds.length === 1 ? memory.sourceIds : [];
  return ids.length && ids.every(id => id && memory.sourceIds.includes(id)) ? ids : null;
}

export const comparable = new Set(['exact', 'narrower']);
const present = row => row.time === 'current' || row.time === 'timeless';
const settingChanges = new Set(['start', 'update', 'narrow']);
export const ongoingSetting = (family, row) => row.time === 'future' && ['identity', 'relationship'].includes(family)
  && row.duration === 'ongoing' && settingChanges.has(row.change);

export function linkMatchesTarget(link, match) {
  return (match.predecessorId && link.to.predecessorId === match.predecessorId)
    || (link.to.candidate && link.to.candidate.anchor.id === match.candidate?.anchor.id);
}

function observationPriority(row) {
  if (row.verdict === 'protected') return 5;
  if (row.subjectMatch !== 'same' || !comparable.has(row.targetMatch)) return 0;
  return { assertion: 4, evidence: 3, uncertain: 2, irrelevant: 1 }[row.verdict] || 0;
}

// Each memory contributes at most one observation. Simultaneous incompatible
// assertions about the same scope cannot authorize either version.
function selectObservation(rows, family, target) {
  const singleSlot = family === 'identity' && target.fieldCardinality === 'single';
  const currentOrOngoing = row => present(row) || ongoingSetting(family, row);
  const scopes = new Map();
  const protectedRow = rows.find(row => row.verdict === 'protected');
  if (protectedRow) return protectedRow;
  let best = rows[0];
  for (const row of rows) {
    if (row.direct && row.verdict === 'assertion' && present(row) && comparable.has(row.targetMatch)
      && ['affirm', 'deny'].includes(row.stance)) {
      const key = JSON.stringify([row.targetMatch, clean(row.scopeKind), clean(row.scope), row.scopePersonSpans]);
      const prior = scopes.get(key);
      if (prior && (prior.stance !== row.stance || singleSlot && row.stance === 'affirm'
        && (prior.value !== row.value || !isDeepStrictEqual(prior.valuePersonSpans, row.valuePersonSpans)))) return null;
      scopes.set(key, row);
    }
    const rank = observationPriority(row) - observationPriority(best)
      || Number(currentOrOngoing(row)) - Number(currentOrOngoing(best))
      || Number(row.targetMatch === 'exact') - Number(best.targetMatch === 'exact')
      || row.confidence - best.confidence;
    if (rank > 0) best = row;
  }
  return best;
}

function findQuoteOccurrences(content, quote) {
  if (typeof content !== 'string' || typeof quote !== 'string' || !quote) return [];
  const spans = [];
  let from = 0;
  while (from <= content.length - quote.length) {
    const start = content.indexOf(quote, from);
    if (start < 0) break;
    spans.push({ start, end: start + quote.length });
    from = start + 1;
  }
  return spans;
}

function selectClosestNonOverlappingQuotePair(content, firstQuote, secondQuote) {
  const firstOccurrences = findQuoteOccurrences(content, firstQuote);
  const secondOccurrences = findQuoteOccurrences(content, secondQuote);
  if (!firstOccurrences.length || !secondOccurrences.length) {
    throw new RangeError('Ambiguous person evidence anchor.');
  }
  let best = null;
  const consider = (first, second, gap) => {
    const minStart = Math.min(first.start, second.start);
    const maxStart = Math.max(first.start, second.start);
    if (!best
      || gap < best.gap
      || (gap === best.gap && (minStart < best.minStart
        || (minStart === best.minStart && maxStart < best.maxStart)))) {
      best = { first, second, gap, minStart, maxStart };
    }
  };
  let firstIndex = -1;
  for (const second of secondOccurrences) {
    while (firstIndex + 1 < firstOccurrences.length && firstOccurrences[firstIndex + 1].end <= second.start) {
      firstIndex++;
    }
    if (firstIndex >= 0) {
      const first = firstOccurrences[firstIndex];
      consider(first, second, second.start - first.end);
    }
  }
  let secondIndex = -1;
  for (const first of firstOccurrences) {
    while (secondIndex + 1 < secondOccurrences.length && secondOccurrences[secondIndex + 1].end <= first.start) {
      secondIndex++;
    }
    if (secondIndex >= 0) {
      const second = secondOccurrences[secondIndex];
      consider(first, second, first.start - second.end);
    }
  }
  if (!best) throw new RangeError('Ambiguous person evidence anchor.');
  return [best.first, best.second];
}

function bindRelationshipObservation(row, scope, target, sourceIds, sources) {
  const { samePerson, ...fields } = row;
  const holderEntityId = scope.targetPeople?.holder || target.holderEntityId;
  const counterpartEntityId = scope.targetPeople?.counterpart || target.counterpartEntityId;
  const roleCode = row.relationType === 'role' ? row.roleCode || '' : '';
  const namingType = row.relationType === 'naming' && ['counterpart_name', 'same_person'].includes(row.namingType)
    ? row.namingType : undefined;
  let witness;
  if (samePerson?.length) {
    const [claim] = samePerson;
    const sourceId = scope.sourceToReal.get(claim.sourceId);
    const source = sources.get(sourceId);
    if (!namingType || samePerson.length !== 1 || !sourceIds.includes(sourceId) || !source || claim.anchors.length !== 2) {
      throw new RangeError('Same-person evidence requires one cited source and two anchors.');
    }
    const decodePerson = scope.decodePerson || scope.codec.decodeEntity;
    const entityId = decodePerson(claim.person);
    const [firstAnchor, secondAnchor] = claim.anchors;
    const [firstSpan, secondSpan] = selectClosestNonOverlappingQuotePair(
      source.content, firstAnchor.quote, secondAnchor.quote,
    );
    const anchors = [
      { entity_id: decodePerson(firstAnchor.person), start_utf16: firstSpan.start, end_utf16: firstSpan.end },
      { entity_id: decodePerson(secondAnchor.person), start_utf16: secondSpan.start, end_utf16: secondSpan.end },
    ].sort((left, right) => left.start_utf16 - right.start_utf16);
    const ends = new Set(anchors.map(anchor => anchor.entity_id));
    if (!counterpartEntityId || !entityId || entityId === holderEntityId || entityId === counterpartEntityId || !ends.has(entityId)
      || !ends.has(counterpartEntityId) || anchors[0].end_utf16 > anchors[1].start_utf16) throw new RangeError('Invalid same-person endpoints.');
    witness = { entityId, sourceId, anchors };
  }
  if (namingType === 'same_person' && !witness) throw new RangeError('Same-person claims need anchored evidence.');
  return { ...fields, roleCode, ...(namingType && { namingType }), ...(witness && { samePerson: witness }),
    ...(holderEntityId && { holderEntityId }), ...(counterpartEntityId && { counterpartEntityId }) };
}

function decodeObservation(row, family, scope, target, sourceIds, sources) {
  const value = family === 'relationship' ? bindRelationshipObservation(row, scope, target, sourceIds, sources) : row;
  const literalName = family === 'identity' && ['name', 'alias'].includes(target.identityField)
    || value.namingType === 'counterpart_name';
  let literals;
  const markPerson = (reference, index, text) => {
    if (text[index - 1] === '⟦' || text[index - 1] === '\\' || text[index + reference.length] === '⟧'
      || !Object.hasOwn(scope.codec.people, reference)) return reference;
    literals ??= new Set(sourceIds.flatMap(id => sources.get(id)?.content?.match(personReference) || []));
    return literals.has(reference) ? reference : `⟦${reference}⟧`;
  };
  const decode = (row, fields) => {
    if (!scope.codec) return row;
    const result = { ...row };
    for (const field of fields) {
      if (typeof row[field] !== 'string') continue;
      const wire = clean(row[field]);
      const prose = value.basis !== 'quotation' && (field === 'scope' || field === 'value' && !literalName);
      const text = scope.codec.decodeText(prose ? wire.replace(personReference, markPerson) : wire);
      if (text.personSpans.length && literalName && field === 'value') {
        throw new RangeError('Names require the literal text in the cited evidence.');
      }
      result[field] = text.text;
      if (text.personSpans.length) result[field + 'PersonSpans'] = text.personSpans;
    }
    return result;
  };
  const decoded = decode(value, ['value', 'scope', 'reason', 'emotion', 'dependency']);
  if (value.values?.length) decoded.values = value.values.map(item => decode(item, ['value', 'scope']));
  return decoded;
}

export function bindStateJudgment(result, scope, snapshot, inputHash, family) {
  const { target } = snapshot;
  const sources = new Map(snapshot.sourceRecords.map(source => [source.id, source]));
  const soleMemoryId = scope.currentMemories.size === 1 ? scope.currentMemories.keys().next().value : '';
  const matchRef = clean(result.matchRef);
  const rawLinks = Array.isArray(result.links) ? result.links : [];
  const bound = [];
  const rejected = { unboundMemory: 0, duplicateMemory: 0, invalidCitation: 0 };
  for (let row of result.observations) {
    const memoryRef = clean(row.memoryId) || soleMemoryId;
    const evidence = scope.currentMemories.get(memoryRef);
    if (!evidence) { rejected.unboundMemory++; continue; }
    const sourceIds = sourcesFor(row.sourceIds, evidence, scope);
    if (!sourceIds) { rejected.invalidCitation++; continue; }
    const rawValues = Array.isArray(row.values) ? row.values : [];
    row = {
      ...row,
      memoryId: memoryRef,
      sourceIds: Array.isArray(row.sourceIds) ? row.sourceIds : [],
      value: row.value ?? '',
      scope: row.scope ?? '',
      reason: row.reason ?? '',
      ...(family === 'identity' && { values: rawValues.map(item => ({
        ...item,
        scope: item.scope ?? '',
        sourceIds: Array.isArray(item.sourceIds) ? item.sourceIds : [],
        priorValueRef: clean(item.priorValueRef),
      })) }),
      ...(family === 'preference' && { signal: row.signal || 'none' }),
      ...(family === 'capability' && { dependency: row.dependency ?? '' }),
    };
    const speakerEvidence = { kind: evidence.kind, subjectRole: evidence.storedSubjectRole,
      subjectKey: evidence.storedSubjectKey, actorRoles: evidence.actorRoles };
    const selfDirect = row.basis === 'self_report' && row.subjectMatch === 'same'
      && sourceIds.every(id => evidenceSpeakerMatchesSubject(sources.get(id)?.speakerIdentity, speakerEvidence, target));
    const userReportedOther = !selfDirect && row.verdict === 'assertion'
      && ['self_report', 'report'].includes(row.basis) && row.subjectMatch === 'same'
      && sourceIds.every(id => {
        const source = sources.get(id);
        return evidenceUserReportsOtherSubject(source?.speakerIdentity, speakerEvidence, target, source?.spaceKind);
      });
    const direct = selfDirect || userReportedOther;
    const protectedEvidence = row.verdict === 'protected' || row.sensitivity === 'credential';
    if (protectedEvidence) {
      bound.push({ memoryId: evidence.id, sourceIds, verdict: 'protected',
        modelBasis: row.basis, modelVerdict: row.verdict,
        targetMatch: row.targetMatch, subjectMatch: row.subjectMatch, confidence: row.confidence, reason: 'protected-identity-evidence' });
      continue;
    }
    try { row = decodeObservation(row, family, scope, target, sourceIds, sources); }
    catch { rejected.invalidCitation++; continue; }
    const value = clean(row.value);
    const basis = row.basis === 'self_report' && !selfDirect ? 'report' : row.basis;
    const verdict = row.verdict === 'assertion' && !direct ? 'evidence' : row.verdict;
    // Expand a single affirmative value before checking item references. An
    // explicit list with rejected entries must still follow list validation.
    const singleIdentityValue = family === 'identity' && target.fieldCardinality === 'multi_item'
      && !row.values.length && value && row.stance === 'affirm'
      && (matchRef === '' || rawLinks.some(link => (clean(link.from) || soleMemoryId) === memoryRef
        && link.to === matchRef && link.relation === 'adds_value'));
    const items = singleIdentityValue ? [{ value, scope: row.scope, stance: row.stance, sourceIds: row.sourceIds,
      ...(row.valuePersonSpans && { valuePersonSpans: row.valuePersonSpans }),
      ...(row.scopePersonSpans && { scopePersonSpans: row.scopePersonSpans }),
      change: 'add', priorValueRef: '' }] : row.values;
    const values = items?.flatMap(value => {
      const sourceIdsForValue = sourcesFor(value.sourceIds, evidence, scope);
      if (!sourceIdsForValue || !sourceIdsForValue.every(id => sourceIds.includes(id))) return [];
      const reference = scope.valueToReal.get(value.priorValueRef);
      const predecessor = /^(t[1-9][0-9]*)\.v([1-9][0-9]*)$/u.exec(value.priorValueRef);
      const previousRequestId = predecessor && scope.earlier.get(predecessor[1]);
      return [{ ...value, sourceIds: sourceIdsForValue,
        priorValueRef: reference || (previousRequestId ? { previousRequestId, position: Number(predecessor[2])-1 } : null) }];
    });
    bound.push({ ...row, memoryId: evidence.id, sourceIds, value, verdict, basis, direct,
      ...(userReportedOther ? { userReportedOther: true } : {}),
      modelBasis: row.basis, modelVerdict: row.verdict,
      change: row.change === 'replace' ? 'update' : row.change,
      ...(row.values && { values }) });
  }
  const observations = [];
  let conflicting = false;
  for (const rows of Map.groupBy(bound, row => row.memoryId).values()) {
    rejected.duplicateMemory += rows.length - 1;
    const choice = selectObservation(rows, family, target);
    if (choice) observations.push(choice);
    else conflicting = true;
  }
  const accepted = new Set(observations.filter(row => row.verdict !== 'protected').map(row => row.memoryId));
  const reference = value => scope.candidates.has(value) ? { candidate: scope.candidates.get(value) }
    : scope.earlier.has(value) ? { predecessorId: scope.earlier.get(value) }
    : scope.memoryToReal.has(value) ? { memoryId: scope.memoryToReal.get(value) } : null;
  const links = rawLinks.flatMap(link => {
    const from = scope.memoryToReal.get(clean(link.from) || soleMemoryId);
    const to = reference(link.to);
    return accepted.has(from) && to && to.memoryId !== from ? [{ ...link, from, to }] : [];
  });
  let formation = Array.isArray(result.formation) && result.formation.length === 1 ? result.formation[0] : null;
  if (formation) {
    const rawReason = clean(formation.reason);
    if (scope.codec && rawReason) {
      try {
        const reason = scope.codec.decodeText(rawReason);
        formation = { ...formation, reason: reason.text, ...(reason.personSpans.length && { reasonPersonSpans: reason.personSpans }) };
      } catch { formation = null; }
    } else {
      formation = { ...formation, reason: rawReason };
    }
  }
  const targetRef = reference(matchRef);
  const modelTarget = matchRef === '' ? 'new' : matchRef === 'ambiguous' ? 'ambiguous'
    : targetRef && !targetRef.memoryId ? 'matched' : 'unbound';
  const returnedObservations = result.observations.length;
  const diagnostics = { modelTarget, returnedObservations, rejected };
  let match = modelTarget === 'matched' ? { resolution: 'matched', ...targetRef }
    : { resolution: modelTarget === 'new' ? 'new' : 'ambiguous' };
  if (conflicting) {
    match = { resolution: 'ambiguous', reasonCode: 'conflicting-duplicate-memory-observations' };
  } else if (returnedObservations && !observations.length) {
    // Keep the evidence fallback when none of the returned citations can be bound.
    const reasonCode = rejected.invalidCitation === returnedObservations ? 'all-observations-dropped-invalid-citation'
      : rejected.unboundMemory === returnedObservations ? 'all-observations-dropped-unbound-memory'
        : 'all-observations-dropped-binding';
    match = { resolution: 'ambiguous', reasonCode };
  } else if (modelTarget === 'ambiguous') match.reasonCode = 'model-target-ambiguous';
  else if (!returnedObservations) match.reasonCode = 'model-returned-no-observations';
  else if (modelTarget === 'unbound') match.reasonCode = 'model-target-reference-unbound';
  const independentRelation = family === 'goal' ? 'complements' : family === 'habit' ? 'narrows' : '';
  if (independentRelation && match.resolution === 'matched'
    && observations.every(row => ['none', 'start', 'unknown'].includes(row.change))) {
    const matchingLinks = links.filter(link => linkMatchesTarget(link, match));
    if (matchingLinks.length && matchingLinks.every(link => link.relation === independentRelation && link.overlap === 'partial')) {
      match = { resolution: 'new' };
    }
  }
  return {
    inputHash, observations, links, match, diagnostics,
    formation: formation && { ...formation,
      supportIds: unique((Array.isArray(formation.supportIds) ? formation.supportIds : []).map(id => scope.memoryToReal.get(id) || scope.earlierMemories?.get(id)).filter(Boolean)),
      oppositionIds: unique((Array.isArray(formation.oppositionIds) ? formation.oppositionIds : []).map(id => scope.memoryToReal.get(id) || scope.earlierMemories?.get(id)).filter(Boolean)) },
  };
}
