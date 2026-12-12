import { entityNameKey } from './entity-identity.mjs';
import { MemoryRepository } from './repository.mjs';
import { clean } from './repository-shared.mjs';
import { applyAgentMerges } from './person-entity-dedup-remap.mjs';
import {
  checkGroupConflicts,
  chooseKeeperAndMergeFields,
  isEntityLocallyEligible,
  isMergeableHistoricalPersonName,
  loadBindingEligibility,
  parseEntityRow,
} from './person-entity-dedup-rules.mjs';

export { isMergeableHistoricalPersonName };

function planAgentMerges(repository, agentId, agentEntities, personStorageReady) {
  const database = repository.database;
  const byId = new Map(agentEntities.map(e => [e.id, e]));

  const rawSamePersonEdges = personStorageReady
    ? database.prepare(`
      SELECT fact.holder_entity_id, fact.counterpart_entity_id
      FROM person_fact_index AS fact
      JOIN memory_nodes AS node INDEXED BY memory_nodes_id_agent
        ON node.id = fact.source_memory_id AND node.agent_id = fact.agent_id
      WHERE fact.agent_id = ? AND fact.fact_kind = 'same_person'
        AND node.status = 'active' AND node.valid_to IS NULL AND node.temporal_state IN ('current', 'timeless')
    `).all(agentId)
    : [];

  const localEligible = agentEntities.filter(isEntityLocallyEligible);
  const localEligibleIds = new Set(localEligible.map(e => e.id));

  const pathBRawBuckets = new Map();
  for (const entity of localEligible) {
    if (!isMergeableHistoricalPersonName(entity.canonical_name, entity.id)) continue;
    const bucketKey = `${entity.kind}\u001f${entity.worldKey}\u001f${entityNameKey(entity.canonical_name)}`;
    const list = pathBRawBuckets.get(bucketKey) || [];
    list.push(entity);
    pathBRawBuckets.set(bucketKey, list);
  }

  const candidateIds = new Set();
  const validRawSamePerson = [];
  for (const edge of rawSamePersonEdges) {
    const u = byId.get(edge.holder_entity_id);
    const v = byId.get(edge.counterpart_entity_id);
    if (!u || !v || u.id === v.id) continue;
    if (!localEligibleIds.has(u.id) || !localEligibleIds.has(v.id)) continue;
    if (u.kind !== v.kind || u.worldKey !== v.worldKey) continue;
    validRawSamePerson.push([u.id, v.id]);
    candidateIds.add(u.id);
    candidateIds.add(v.id);
  }
  const rawBuckets = [];
  for (const bucket of pathBRawBuckets.values()) {
    if (bucket.length < 2) continue;
    rawBuckets.push(bucket);
    for (const entity of bucket) candidateIds.add(entity.id);
  }

  if (!candidateIds.size) return { merges: [], skipped: [] };

  const { disqualified, actorKeysByEntity } = loadBindingEligibility(database, agentId, [...candidateIds]);
  const isEligible = id => localEligibleIds.has(id) && !disqualified.has(id);

  const skipped = [];
  const parent = new Map();
  const find = id => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    let curr = id;
    while (curr !== root) {
      const next = parent.get(curr);
      parent.set(curr, root);
      curr = next;
    }
    return root;
  };
  const union = (a, b) => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const pathBApprovedBucketKeys = new Set();
  for (const bucket of rawBuckets) {
    const eligible = bucket.filter(e => isEligible(e.id));
    if (eligible.length < 2) continue;
    const reason = checkGroupConflicts(repository, agentId, eligible, {
      isPathB: true, actorKeysByEntity, personStorageReady,
    });
    if (reason) {
      skipped.push({
        agentId, reason, source: 'same_name',
        canonicalName: eligible[0].canonical_name, entityIds: eligible.map(e => e.id),
      });
      continue;
    }
    for (let i = 1; i < eligible.length; i++) union(eligible[0].id, eligible[i].id);
    pathBApprovedBucketKeys.add(eligible.map(e => e.id).sort().join('\u001f'));
  }

  const pathAEntities = new Set();
  for (const [uId, vId] of validRawSamePerson) {
    if (!isEligible(uId) || !isEligible(vId)) continue;
    union(uId, vId);
    pathAEntities.add(uId);
    pathAEntities.add(vId);
  }

  const components = new Map();
  for (const id of parent.keys()) {
    const root = find(id);
    const list = components.get(root) || [];
    list.push(byId.get(id));
    components.set(root, list);
  }

  const merges = [];
  for (const group of components.values()) {
    if (group.length < 2) continue;
    const signature = group.map(e => e.id).sort().join('\u001f');
    const alreadyCheckedPurePathB = pathBApprovedBucketKeys.has(signature)
      && group.every(e => !pathAEntities.has(e.id));
    if (!alreadyCheckedPurePathB) {
      const reason = checkGroupConflicts(repository, agentId, group, {
        isPathB: false, actorKeysByEntity, personStorageReady,
      });
      if (reason) {
        skipped.push({
          agentId, reason, source: 'component',
          canonicalName: group[0].canonical_name, entityIds: group.map(e => e.id),
        });
        continue;
      }
    }
    merges.push(chooseKeeperAndMergeFields(group));
  }

  return { merges, skipped };
}

export function deduplicateHistoricalPersonEntities(repository, { agentId = '', dryRun = false } = {}) {
  if (!repository?.database) {
    throw new Error('Historical person entity deduplication requires a MemoryRepository.');
  }
  const normalizedAgentId = clean(agentId);
  const database = repository.database;
  const personStorageReady = repository.personStorageEnabled();

  const readPlan = () => {
    const rows = normalizedAgentId
      ? database.prepare(`
        SELECT id, agent_id, kind, canonical_name, aliases_json, metadata_json, created_at, updated_at
        FROM entities WHERE agent_id = ? AND kind IN ('person', 'agent') ORDER BY agent_id, created_at, id
      `).all(normalizedAgentId)
      : database.prepare(`
        SELECT id, agent_id, kind, canonical_name, aliases_json, metadata_json, created_at, updated_at
        FROM entities WHERE kind IN ('person', 'agent') ORDER BY agent_id, created_at, id
      `).all();
    if (rows.length < 2) return { perAgent: [], skipped: [] };

    const byAgent = Map.groupBy(rows.map(parseEntityRow), row => row.agent_id);
    const perAgent = [];
    const skipped = [];
    for (const [currentAgentId, entities] of byAgent) {
      if (entities.length < 2) continue;
      const planned = planAgentMerges(repository, currentAgentId, entities, personStorageReady);
      if (planned.merges.length) perAgent.push({ agentId: currentAgentId, merges: planned.merges });
      if (planned.skipped.length) skipped.push(...planned.skipped);
    }
    return { perAgent, skipped };
  };

  const formatResult = (perAgent, skipped) => {
    const merges = perAgent.flatMap(({ agentId: currentAgentId, merges: agentMerges }) =>
      agentMerges.map(({ keeper, losers, mergedAliases }) => ({
        agentId: currentAgentId,
        keeperId: keeper.id,
        canonicalName: keeper.canonical_name,
        loserIds: losers.map(loser => loser.id),
        aliases: mergedAliases,
      })));
    return {
      mergedGroups: merges.length,
      mergedEntityCount: merges.reduce((sum, item) => sum + item.loserIds.length, 0),
      skippedGroups: skipped.length,
      merges,
      skipped,
    };
  };

  if (dryRun) {
    const { perAgent, skipped } = readPlan();
    return formatResult(perAgent, skipped);
  }

  return repository.transaction(() => {
    const { perAgent, skipped } = readPlan();
    if (!perAgent.length) return formatResult(perAgent, skipped);

    for (const { agentId: currentAgentId, merges } of perAgent) {
      applyAgentMerges(repository, currentAgentId, merges, personStorageReady);
    }

    const fkViolations = database.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length) {
      throw new Error(`Historical person entity deduplication broke foreign keys: ${JSON.stringify(fkViolations.slice(0, 5))}`);
    }

    return formatResult(perAgent, skipped);
  });
}

export const HISTORICAL_PERSON_ENTITY_DEDUP_MIGRATION = {
  version: 75,
  name: 'deduplicate-historical-person-entities',
  apply(database) {
    const repository = new MemoryRepository(database);
    const result = deduplicateHistoricalPersonEntities(repository);
    if (result.mergedEntityCount > 0) {
      database.prepare('INSERT OR REPLACE INTO memory_meta (key, value) VALUES (?, ?)')
        .run('person-entity-dedup-v75', JSON.stringify({
          mergedGroups: result.mergedGroups,
          mergedEntityCount: result.mergedEntityCount,
          skippedGroups: result.skippedGroups,
        }));
    }
  },
};
