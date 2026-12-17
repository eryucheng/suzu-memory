import { entityLabelKey, entityLabelOccurs, entityNameKey, executionEventSourceView, isCurrentDisputeAnchor,
  listObservedPersonNames, memoryWorldScope, memoryWorldsCompatible, reportedStateEvidenceAvailable, unavailableStructureSummaryIds } from '@suzu-memory/core';

const narrativeRealities = new Set(['fictional', 'dream', 'hypothetical', 'roleplay']);

// Use the name index without requiring Chinese names to line up with word boundaries.
function namePrefixes(text) {
  const variants = [text, text.replace(/['’]/gu, "'"), text.replace(/['’]/gu, '’')];
  const singles = new Set(), pairs = new Set();
  for (const variant of new Set(variants)) {
    const letters = [...entityNameKey(variant)];
    for (const [index, value] of letters.entries()) {
      singles.add(value);
      if (index + 1 < letters.length) pairs.add(value + letters[index + 1]);
    }
  }
  return [JSON.stringify([...singles]), JSON.stringify([...pairs])];
}

export function createExtractionEntityHintReader(repository, agentId) {
  const database = repository.database;
  const names = database.prepare(`WITH candidates AS (
    SELECT name.entity_id FROM json_each(?) AS prefix
    CROSS JOIN entity_names name ON name.agent_id=? AND name.name_key=prefix.value
    UNION
    SELECT name.entity_id FROM json_each(?) AS prefix
    CROSS JOIN entity_names name ON name.agent_id=? AND name.name_key>=prefix.value AND name.name_key<prefix.value||char(1114111)
  ) SELECT entity.id FROM candidates JOIN entities entity ON entity.id=candidates.entity_id
    ORDER BY entity.kind, entity.canonical_name, entity.id`);
  const spans = database.prepare(`SELECT span.memory_id AS id, span.start_utf16 AS start, span.end_utf16 AS end,
    CASE span.field WHEN 'title' THEN node.title ELSE node.content END AS text
    FROM memory_person_spans span CROSS JOIN memory_nodes node ON node.id=span.memory_id
    WHERE span.agent_id=? AND span.entity_id=? AND node.status IN ('active','disputed') AND node.layer<>'provisional'`);
  const liveSources = database.prepare(`WITH sources AS (
    SELECT source.lifecycle, COALESCE(json_extract(source.metadata_json,'$.eventSourceErased'),0) AS erased
    FROM memory_sources link CROSS JOIN source_records source ON source.id=link.source_id
    WHERE link.memory_id=? AND ${reportedStateEvidenceAvailable('link')}
  ) SELECT 1 WHERE EXISTS (SELECT 1 FROM sources) AND NOT EXISTS (
    SELECT 1 FROM sources WHERE lifecycle<>'active' OR erased<>0)`);
  const knownEntities = new Map(), matchingIds = new Map(), eligibleMemories = new Map(), witnesses = new Map();
  let view, unavailableSummaries;
  const currentView = () => (view === undefined ? (view = executionEventSourceView(repository, agentId)) : view);
  function eligible(id) {
    if (!eligibleMemories.has(id)) {
      const activeView = currentView();
      const memory = repository.getMemory(id);
      if (['topic', 'episode'].includes(memory?.kind)) unavailableSummaries ??= unavailableStructureSummaryIds(repository, agentId, activeView?.structureMaterials);
      const usable = (memory?.status === 'active' || memory?.state_family === 'relationship' && isCurrentDisputeAnchor(memory))
        && memory.kind !== 'utterance' && memory.layer !== 'provisional' && !memory.metadata.provisional
        && !memory.metadata.stateAnalysisDraft && !memory.metadata.eventSourceErased && !unavailableSummaries?.has(id)
        && (activeView ? activeView.allows(memory) : liveSources.get(id));
      eligibleMemories.set(id, usable ? memory : null);
    }
    return eligibleMemories.get(id);
  }
  const realityOf = memory => memory.reality === 'fictional' && memory.world_frame === 'dream' ? 'dream' : memory.reality;
  function findWitnesses(entity, label) {
    const key = JSON.stringify([entity.id, label]);
    if (witnesses.has(key)) return witnesses.get(key);
    const person = ['person', 'agent'].includes(entity.kind);
    const facts = [];
    if (person) for (const span of spans.iterate(agentId, entity.id)) {
      if (!entityLabelOccurs(entityLabelKey(span.text.slice(span.start, span.end)), label)) continue;
      const memory = eligible(span.id);
      if (!memory) continue;
      const world = memoryWorldScope(memory);
      if (!memoryWorldsCompatible(world, entity.metadata?.world || {}, { allowRealSpaces: true })) continue;
      facts.push({ id: memory.id, reality: realityOf(memory), person: { entityId: entity.id, world, memoryIds: [memory.id] } });
      break;
    }
    if (person && !facts.length) {
      const observed = listObservedPersonNames(repository, agentId, [entity], {
        names: [label],
        world: entity.metadata?.world,
        sourceView: currentView(),
        includeRoles: false,
        includeUtterances: false,
      });
      for (const { memory } of observed) {
        if (!eligible(memory.id)) continue;
        const world = memoryWorldScope(memory);
        if (!memoryWorldsCompatible(world, entity.metadata?.world || {}, { allowRealSpaces: true })) continue;
        facts.push({ id: memory.id, reality: realityOf(memory), person: { entityId: entity.id, world, memoryIds: [memory.id] } });
        break;
      }
    }
    // Older linked entities can supply story context without a typed person span.
    if (!facts.length && (!entity.metadata?.world || memoryWorldScope(entity.metadata.world).reality !== 'real')) {
      const refs = repository.listEntityMemoryReferences({ agentId, entityIds: [entity.id], statuses: ['active', 'disputed'] });
      for (const { memoryId } of refs) {
        const memory = eligible(memoryId);
        if (!memory || ![memory.title, memory.content].some(text => entityLabelOccurs(entityLabelKey(text), label))) continue;
        const reality = realityOf(memory);
        if (!facts.some(fact => fact.reality === reality)) facts.push({ id: memory.id, reality });
        if (entity.metadata?.world || facts.length > 1 || reality === 'real') break;
      }
    }
    witnesses.set(key, facts);
    return facts;
  }
  return (messages, participants, boundNames = new Map()) => {
    if (!messages.length) return [];
    const words = messages.map(message => entityLabelKey(message.text));
    const text = words.join('\n');
    if (!matchingIds.has(text)) {
      const [singles, prefixes] = namePrefixes(text);
      matchingIds.set(text, names.all(singles, agentId, prefixes, agentId));
    }
    const participantsNames = new Set(
      participants
        .filter(participant => !participant?.temporary)
        .flatMap(({ name, aliases = [] }) => [name, ...aliases].map(entityLabelKey)),
    );
    const matches = new Map();
    for (const { id } of matchingIds.get(text)) {
      if (!knownEntities.has(id)) knownEntities.set(id, repository.getEntity(agentId, id));
      const entity = knownEntities.get(id);
      for (const name of [entity.canonical_name, ...entity.aliases]) {
        const label = entityLabelKey(name);
        if (participantsNames.has(label) || !words.some(text => entityLabelOccurs(text, label))) continue;
        if (!matches.has(label)) matches.set(label, { name, facts: [], realBinding: false });
        const match = matches.get(label);
        if (boundNames.get(label)?.has(id)) match.realBinding ||= memoryWorldScope(entity.metadata?.world).reality === 'real';
        else match.facts.push(...findWitnesses(entity, label));
      }
    }
    return [...matches.values()].flatMap(({ name, facts, realBinding }) => {
      const reality = facts[0]?.reality;
      const narrative = !realBinding && narrativeRealities.has(reality) && facts.every(fact => fact.reality === reality);
      const people = facts.flatMap(fact => fact.person ? [fact.person] : []);
      return narrative || people.length ? [{ name, reality, narrative, people,
        memoryIds: narrative ? [...new Set(facts.map(fact => fact.id))] : [] }] : [];
    });
  };
}
