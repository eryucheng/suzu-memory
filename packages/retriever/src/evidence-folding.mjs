import { BIG_NEURON_KINDS, memoryPersonText, readStructureSummaryMaterial, reportedStateEvidenceAvailable } from '@suzu-memory/core';
import { recallSubjectName, sanitizeRecallText } from './context-renderer.mjs';
import { lexicalScore } from './query.mjs';

export const EVIDENCE_FOLD_WINDOW = 40;
const DERIVED_KINDS = new Set(['event', 'episode', 'topic', 'fact', 'reflection']);
const STATEMENT_FAMILIES = new Set(['', 'not_applicable', 'unspecified']);
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const isDerived = node => node.status === 'active' && DERIVED_KINDS.has(node.kind)
  && STATEMENT_FAMILIES.has(node.state_family || '') && !node.metadata?.manuallyEdited
  && !node.metadata?.preferenceEvidence && !node.metadata?.stateEvidence
  && !node.metadata?.memoryDisputeSide && !node.metadata?.memoryDisputeAnchor;
const isQuotation = node => node.kind === 'utterance' && node.status === 'active' && !node.metadata?.manuallyEdited;
// An utterance records the act of speaking. Its account can have a different
// reality inside the same world and frame.
const speechSpace = node => JSON.stringify([node.world_id, node.world_frame]);
function isSubset(left, right) {
  if (!left?.size || !right || left.size > right.size) return false;
  for (const id of left) if (!right.has(id)) return false;
  return true;
}

export function createEvidencePacker({ repository, database, agentId, eligibleMemoryIds, allowsSource,
  relationsFor, protectedIds, maximum, requestedPeople, speakerEntity, actorNames, preparedQuery, scoreLexical }) {
  const directSources = new Map(), verbatimSources = new Map(), summaryMembers = new Map();
  const personSpans = new Map(), statements = new Map();
  let readLinks;

  function bodyStatements(node) {
    if (!statements.has(node.id)) {
      const { text, personSpans: spans } = sanitizeRecallText(memoryPersonText(repository, node, 'content'));
      const binding = speakerEntity(node) || (node.subject_key ? [node.subject_role, node.subject_key] : null);
      const subject = [binding, recallSubjectName(node, actorNames)];
      const keys = new Set();
      for (const { segment, index } of sentences.segment(text)) {
        const people = spans.filter(span => span.start_utf16 < index + segment.length && span.end_utf16 > index)
          .map(span => [span.start_utf16 - index, span.end_utf16 - index, span.entity_id]);
        keys.add(JSON.stringify([subject, segment.trimEnd(), people]));
      }
      statements.set(node.id, keys);
    }
    return statements.get(node.id);
  }

  function peopleInStatement(node) {
    if (!requestedPeople?.size) return new Set();
    if (!personSpans.has(node.id)) {
      const ids = repository.listMemoryPersonSpans(node.id).content.map(span => span.entity_id);
      personSpans.set(node.id, new Set(ids.filter(id => requestedPeople.has(id))));
    }
    return personSpans.get(node.id);
  }

  function sourcesFor(nodes) {
    const roots = new Map(), leafIds = new Set(), visitedNodes = new Map(nodes.map(node => [node.id, node]));
    function visit(node, members) {
      if (!node || !eligibleMemoryIds.has(node.id)) return false;
      if (members.has(node.id)) return true;
      members.set(node.id, node);
      leafIds.add(node.id);
      if (!BIG_NEURON_KINDS.includes(node.kind)) return true;
      if (!summaryMembers.has(node.id)) {
        const material = readStructureSummaryMaterial(repository, node);
        summaryMembers.set(node.id, material?.memoryIds.filter(id => id !== node.id) || []);
      }
      const basis = summaryMembers.get(node.id);
      return basis.length > 0 && basis.every(id => {
        if (!visitedNodes.has(id)) visitedNodes.set(id, repository.getMemory(id));
        return visit(visitedNodes.get(id), members);
      });
    }
    for (const node of nodes) {
      const members = new Map();
      if (visit(node, members)) roots.set(node.id, members);
    }
    const missing = [...leafIds].filter(id => !directSources.has(id));
    if (missing.length) {
      readLinks ??= database.prepare(`
        SELECT link.memory_id, link.source_id, source.lifecycle,
          (link.relation = 'verbatim' AND memory.kind = 'utterance' AND memory.content = source.content) AS verbatim,
          ${reportedStateEvidenceAvailable('link')} AS available
        FROM json_each(?) requested
        CROSS JOIN memory_sources link ON link.memory_id = requested.value
        CROSS JOIN memory_nodes memory ON memory.id = link.memory_id
        CROSS JOIN source_records source ON source.id = link.source_id AND source.agent_id = ?
      `);
      for (const id of missing) {
        directSources.set(id, new Set());
        verbatimSources.set(id, new Set());
      }
      for (const row of readLinks.all(JSON.stringify(missing), agentId)) {
        if (row.lifecycle !== 'active' || !row.available || (allowsSource && !allowsSource(row.memory_id, row.source_id))) {
          directSources.set(row.memory_id, null);
          continue;
        }
        directSources.get(row.memory_id)?.add(row.source_id);
        if (row.verbatim) verbatimSources.get(row.memory_id).add(row.source_id);
      }
    }
    const sources = new Map();
    for (const [id, members] of roots) {
      const covered = new Set();
      const complete = [...members.values()].every(node => {
        const linked = directSources.get(node.id);
        if (!linked || (!linked.size && !BIG_NEURON_KINDS.includes(node.kind))) return false;
        for (const source of linked) covered.add(source);
        return true;
      });
      if (complete && covered.size) sources.set(id, covered);
    }
    return sources;
  }

  return function pack(ranked) {
    const window = ranked.slice(0, EVIDENCE_FOLD_WINDOW);
    const limit = Math.min(EVIDENCE_FOLD_WINDOW, maximum);
    const derived = window.filter(isDerived);
    const canDrop = node => isDerived(node) && !protectedIds.has(node.id);
    const rejected = new Set();
    if (!derived.some(canDrop) || (derived.length < 2 && !window.some(isQuotation))) {
      return { nodes: ranked.slice(0, maximum), folded: [] };
    }
    const sources = sourcesFor(window.filter(node => isDerived(node) || isQuotation(node)));
    const spaces = new Map(window.map(node => [node.id, speechSpace(node)]));
    const rawEvidence = new Map(), chosen = [];
    // A summary named in the query can contribute its own account even when
    // the supporting quotes have no match for that subject.
    const namedSummaries = new Set(derived.filter(node => BIG_NEURON_KINDS.includes(node.kind)
      && lexicalScore(preparedQuery, node.title).exactPhrase).map(node => node.id));
    const rawCovers = node => {
      const raw = rawEvidence.get(spaces.get(node.id)), basis = sources.get(node.id);
      if (!isSubset(basis, raw?.sources) || (namedSummaries.has(node.id) && basis.isDisjointFrom(raw.matches))) return false;
      for (const person of peopleInStatement(node)) {
        const references = raw.people.get(person);
        if (!references || basis.isDisjointFrom(references)) return false;
      }
      return true;
    };
    const sharesDerivedEvidence = (large, small) => isDerived(large) && large.reality === small.reality
      && spaces.get(large.id) === spaces.get(small.id)
      && isSubset(sources.get(small.id), sources.get(large.id))
      && peopleInStatement(small).isSubsetOf(peopleInStatement(large));
    // Provenance says where a summary came from. Only statements still present
    // in its rendered body can replace a derived record without losing details.
    const derivedCovers = (large, small) => sharesDerivedEvidence(large, small)
      && isSubset(bodyStatements(small), bodyStatements(large));
    // Two records tied by an applied explanation have distinct roles even
    // when their sources match. The original quotation can represent both.
    const byId = new Map(derived.map(node => [node.id, node]));
    const comparable = derived.filter(node => derived.some(other => other !== node
      && (sharesDerivedEvidence(other, node) || sharesDerivedEvidence(node, other))));
    const relationEndpoints = new Set();
    for (const { fromMemoryId, toMemoryId } of relationsFor(comparable)) {
      const from = byId.get(fromMemoryId), to = byId.get(toMemoryId);
      if (!from || from === to || !(sharesDerivedEvidence(to, from) || sharesDerivedEvidence(from, to))) continue;
      relationEndpoints.add(fromMemoryId);
      relationEndpoints.add(toMemoryId);
    }
    const canDropIntoDerived = node => canDrop(node) && !namedSummaries.has(node.id) && !relationEndpoints.has(node.id);
    for (const node of window) {
      if (chosen.length >= limit) break;
      if (isQuotation(node)) {
        const space = spaces.get(node.id);
        const ids = verbatimSources.get(node.id);
        if (ids?.size) {
          if (!rawEvidence.has(space)) rawEvidence.set(space, { sources: new Set(), people: new Map(), matches: new Set() });
          const raw = rawEvidence.get(space);
          const person = requestedPeople?.size && speakerEntity(node);
          if (person && !raw.people.has(person)) raw.people.set(person, new Set());
          const matches = namedSummaries.size && scoreLexical(node).exactPhrase;
          for (const id of ids) {
            raw.sources.add(id);
            if (person) raw.people.get(person).add(id);
            if (matches) raw.matches.add(id);
          }
        }
      } else if (canDrop(node) && (rawCovers(node)
        || (canDropIntoDerived(node) && chosen.some(other => derivedCovers(other, node))))) {
        rejected.add(node);
        continue;
      }
      for (let index = chosen.length - 1; index >= 0; index--) {
        const previous = chosen[index];
        if (!(isQuotation(node) ? canDrop(previous) && rawCovers(previous)
          : canDropIntoDerived(previous) && derivedCovers(node, previous))) continue;
        rejected.add(previous);
        chosen.splice(index, 1);
      }
      chosen.push(node);
    }
    // A later quotation or a larger summary can replace the first recipient.
    // Resolve recipients against the final pack so annotations follow it.
    const folded = [...rejected].map(node => {
      const ids = sources.get(node.id);
      const containing = rawCovers(node) ? chosen.filter(other => isQuotation(other) && spaces.get(other.id) === spaces.get(node.id)
        && [...(verbatimSources.get(other.id) || [])].some(id => ids.has(id))) : [];
      const anchor = node.metadata?.eventTimeSourceId;
      const recipient = containing.find(other => ids.has(anchor) && verbatimSources.get(other.id).has(anchor))
        || containing[0] || chosen.find(other => derivedCovers(other, node));
      return { node, recipientId: recipient.id };
    });
    return { nodes: [...chosen, ...ranked.slice(EVIDENCE_FOLD_WINDOW, maximum)], folded };
  };
}
