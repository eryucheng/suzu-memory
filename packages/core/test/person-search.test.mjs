import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryRepository, listPersonFacts, openMemoryDatabase, searchPersonLexical } from '../src/index.mjs';

test('person search and reverse lookup reflect source-backed facts and late actor bindings', t => {
  const database = openMemoryDatabase();
  t.after(() => database.close());
  const repo = new MemoryRepository(database);
  const agentId = 'query-plan-agent';
  const world = { reality: 'real', worldId: 'primary', worldFrame: 'physical' };
  const holder = repo.ensureActorEntity({ agentId, actorRole: 'user', actorKey: 'reader', displayName: '读者' }).entity;
  const other = repo.upsertEntity({ agentId, kind: 'person', canonicalName: '姐姐' });
  const factInput = { agentId, subjectRole: 'user', subjectKey: 'reader', temporalState: 'current', statePhase: 'active', representationLayer: 'reported', ...world };
  const role = repo.upsertMemory({ ...factInput, id: 'sister', kind: 'relationship', layer: 'relational', stateFamily: 'relationship', content: '她是我姐',
    metadata: { reportedStateDraft: { counterpart: { role: 'other', key: 'entity:' + other.id, entityId: other.id },
      relationshipView: { relationType: 'role', roleCode: 'older_sister', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' } } } });
  const name = repo.upsertMemory({ ...factInput, id: 'name', kind: 'fact', layer: 'semantic', stateFamily: 'identity', content: '我叫读者',
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: '读者' } } } });
  for (const record of [role, name]) repo.linkSource(record.id, repo.upsertSource({ agentId, sourceKind: 'conversation',
    externalId: record.id, content: record.content, ...world }).id);
  const typed = { text: '人物在冲洗胶卷。', personSpans: [{ start_utf16: 0, end_utf16: 2, entity_id: other.id }] };
  repo.upsertMemory({ agentId, id: 'ref', kind: 'event', layer: 'episodic', content: typed, ...world });
  const outsider = repo.upsertEntity({ agentId, kind: 'person', canonicalName: '白雀' });
  const actor = { agentId, actorRole: 'other', actorKey: 'group-speaker', entityId: outsider.id };
  const unboundName = repo.upsertMemory({ ...factInput, id: 'unbound-name', kind: 'fact', layer: 'semantic', stateFamily: 'identity',
    subjectRole: actor.actorRole, subjectKey: actor.actorKey, content: '我叫白雀。',
    metadata: { reportedStateDraft: { identityClaim: { identityField: 'name', valueText: '白雀' } } } });
  const unboundRole = repo.upsertMemory({ ...factInput, id: 'unbound-role', kind: 'relationship', layer: 'relational',
    stateFamily: 'relationship', content: '白雀是我妹妹。', metadata: { reportedStateDraft: {
      counterpart: { role: actor.actorRole, key: actor.actorKey },
      relationshipView: { relationType: 'role', roleCode: 'younger_sister', expressedDirection: 'holder_to_counterpart', polarity: 'affirmed' },
    } } });
  for (const record of [unboundName, unboundRole]) repo.linkSource(record.id, repo.upsertSource({ agentId, sourceKind: 'conversation',
    externalId: record.id, content: record.content, ...world }).id);

  for (const scope of [world, undefined]) {
    const relatives = listPersonFacts(repo, agentId, { holderEntityId: holder.id, roleCode: 'older_sister', world: scope });
    assert.deepEqual(relatives.map(fact => fact.counterpart_entity_id), [other.id]);
  }
  assert.deepEqual(listPersonFacts(repo, agentId, { name: '读者', world }).map(fact => fact.holder_entity_id), [holder.id]);
  assert.ok(repo.listEntityMemoryReferences({ agentId, entityIds: [other.id] }).some(row => row.memoryId === 'ref'));
  const find = text => searchPersonLexical(repo, agentId, text, { world, limit: 1 }).map(row => row.memoryId);
  assert.deepEqual(find('读者的姐姐'), ['ref']);
  assert.deepEqual(find('姐'), ['ref']);
  assert.deepEqual(find('读者的姐姐从没去过'), []);
  repo.editMemoryManually({ agentId, memoryId: 'ref', patch: { content: { ...typed, text: '人物开始冲洗。' } } });
  assert.deepEqual(find('读者的姐姐'), ['ref']);
  const outsiderFacts = () => listPersonFacts(repo, agentId, { entityIds: [outsider.id], world });
  assert.deepEqual(outsiderFacts(), []);
  repo.bindActorEntity(actor);
  assert.deepEqual(outsiderFacts().map(row => [row.source_memory_id, row.holder_entity_id, row.counterpart_entity_id]),
    [[unboundName.id, outsider.id, null], [unboundRole.id, holder.id, outsider.id]]);
});
