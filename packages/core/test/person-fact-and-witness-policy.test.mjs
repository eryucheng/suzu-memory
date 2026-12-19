import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  MemoryRepository,
  openMemoryDatabase,
  REPORTED_STATE_ACTIONS_BY_FAMILY,
  isReportedStateActionAllowedForFamily,
  listPersonFacts,
  createPersonFactView,
  createPersonModelCodec,
  materializeStateEvidenceMemory,
} from '../src/index.mjs';
import { GENERIC_PERSON_LABELS, stripRolePrefix } from '../src/person-equivalence.mjs';
import { isDisplayLabel, isObservedName } from '../src/person-view.mjs';
import { isMergeableHistoricalPersonName } from '../src/person-entity-dedup-rules.mjs';
import { linkPersonObservation } from './person-evidence-fixture.mjs';

const agentId = 'core-policy-agent';

function setup(t) {
  const database = openMemoryDatabase(':memory:');
  t.after(() => database.close());
  return new MemoryRepository(database);
}

function person(repository, id, canonicalName = id, aliases = [], metadata = {}) {
  return repository.upsertEntity({ id, agentId, canonicalName, aliases, kind: 'person', metadata });
}

function mention(text, label, id) {
  const start = text.indexOf(label);
  assert.ok(start >= 0, `expected "${label}" in "${text}"`);
  return { entity_id: id, start_utf16: start, end_utf16: start + label.length };
}

function publishReport(repository, { id, content, draft, subjectKey = 'owner', family = 'relationship', observationValue }) {
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: id, content });
  const memory = repository.upsertMemory({
    agentId,
    id,
    kind: family === 'relationship' ? 'relationship' : 'fact',
    layer: family === 'relationship' ? 'relational' : 'semantic',
    stateFamily: family,
    statePhase: 'active',
    representationLayer: 'reported',
    temporalState: 'current',
    subjectRole: 'user',
    subjectKey,
    canonicalKey: id,
    content,
    metadata: { reportedStateDraft: draft },
  });
  if (draft.samePerson || observationValue !== undefined) {
    linkPersonObservation(repository, memory, source, { value: observationValue ?? draft.relationshipView?.valueText ?? draft.identityClaim?.valueText });
  } else {
    repository.linkSource(memory.id, source.id);
  }
  return { source, memory };
}

test('mutual_claim relationships and naming directions (holder_to_counterpart / mutual_claim / about_pair) index and surface in createPersonFactView', t => {
  const repository = setup(t);
  const owner = person(repository, 'owner', '苏洛');
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: owner.id, entityId: owner.id, displayName: '苏洛' });
  const friend = person(repository, 'friend', '林知夏');
  const partner = person(repository, 'partner', '陆明川');
  const aliasEntity = person(repository, 'alias-entity', '老陆');

  // 1) mutual_claim relationship indexes and is visible in createPersonFactView + createPersonModelCodec
  publishReport(repository, {
    id: 'mutual-trust',
    content: '我和林知夏彼此非常信任。',
    draft: {
      counterpart: { role: 'other', key: `entity:${friend.id}`, entityId: friend.id, label: '林知夏' },
      relationshipView: {
        relationType: 'trust',
        polarity: 'affirmed',
        expressedDirection: 'mutual_claim',
        label: '彼此信任',
      },
    },
  });

  // 2) Legacy 'mutual' remains compatible
  publishReport(repository, {
    id: 'legacy-mutual-support',
    content: '我和陆明川互相支持。',
    draft: {
      counterpart: { role: 'other', key: `entity:${partner.id}`, entityId: partner.id, label: '陆明川' },
      relationshipView: {
        relationType: 'support',
        polarity: 'affirmed',
        expressedDirection: 'mutual',
        label: '互相支持',
      },
    },
  });

  // 3) counterpart_name with mutual_claim & about_pair indexes into person_fact_index
  publishReport(repository, {
    id: 'mutual-counterpart-name',
    content: '我和林知夏平时叫她小夏。',
    draft: {
      counterpart: { role: 'other', key: `entity:${friend.id}`, entityId: friend.id, label: '林知夏' },
      relationshipView: {
        relationType: 'naming',
        namingType: 'counterpart_name',
        polarity: 'affirmed',
        expressedDirection: 'mutual_claim',
        valueText: '小夏',
      },
    },
    observationValue: '小夏',
  });

  // 4) same_person with about_pair indexes into person_fact_index
  const sameContent = '陆明川和老陆是同一个人。';
  const sameSource = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'about-pair-same', content: sameContent });
  const sameMemory = repository.upsertMemory({
    agentId,
    id: 'about-pair-same',
    kind: 'relationship',
    layer: 'relational',
    stateFamily: 'relationship',
    statePhase: 'active',
    representationLayer: 'reported',
    temporalState: 'current',
    subjectRole: 'user',
    subjectKey: owner.id,
    canonicalKey: 'about-pair-same',
    content: sameContent,
    metadata: {
      reportedStateDraft: {
        counterpart: { role: 'other', key: `entity:${partner.id}`, entityId: partner.id, label: '陆明川' },
        relationshipView: {
          relationType: 'naming',
          namingType: 'same_person',
          polarity: 'affirmed',
          expressedDirection: 'about_pair',
          valueText: '老陆',
        },
        samePerson: {
          entityId: aliasEntity.id,
          sourceId: sameSource.id,
          anchors: [mention(sameContent, '陆明川', partner.id), mention(sameContent, '老陆', aliasEntity.id)],
        },
      },
    },
  });
  linkPersonObservation(repository, sameMemory, sameSource, { value: '老陆' });

  // 5) counterpart_to_holder naming remains excluded
  publishReport(repository, {
    id: 'reversed-counterpart-name',
    content: '对方叫我阿苏。',
    draft: {
      counterpart: { role: 'other', key: `entity:${friend.id}`, entityId: friend.id, label: '林知夏' },
      relationshipView: {
        relationType: 'naming',
        namingType: 'counterpart_name',
        polarity: 'affirmed',
        expressedDirection: 'counterpart_to_holder',
        valueText: '阿苏',
      },
    },
    observationValue: '阿苏',
  });

  const trustFacts = listPersonFacts(repository, agentId, { holderEntityId: owner.id, dimension: 'trust' });
  assert.equal(trustFacts.length, 1);
  assert.equal(trustFacts[0].counterpart_entity_id, friend.id);
  assert.equal(trustFacts[0].direction, 'mutual_claim');

  const supportFacts = listPersonFacts(repository, agentId, { holderEntityId: owner.id, dimension: 'support' });
  assert.equal(supportFacts.length, 1);
  assert.equal(supportFacts[0].direction, 'mutual');

  const view = createPersonFactView(repository, agentId, [owner.id, friend.id, partner.id, aliasEntity.id]);
  assert.ok(view.facts.some(fact => fact.fact_kind === 'relationship' && fact.dimension === 'trust' && fact.direction === 'mutual_claim'));
  assert.equal(view.people.get(friend.id)?.name, '小夏');
  assert.equal(view.people.get(partner.id)?.representative, view.people.get(aliasEntity.id)?.representative);
  assert.equal(listPersonFacts(repository, agentId, { name: '阿苏' }).length, 0);

  const codec = createPersonModelCodec({ repository, agentId, entityIds: [owner.id, friend.id] });
  assert.ok(codec.relationships.some(row => row[1] === 'trust' && row[3] === 'mutual_claim' && row[4] === 'affirmed'));
});

test('same_person witness validates real utterances without personSpans (name-to-name, kinship on other, and person_fact_index alias)', t => {
  const repository = setup(t);
  const owner = person(repository, 'owner', '苏洛');
  repository.bindActorEntity({ agentId, actorRole: 'user', actorKey: owner.id, entityId: owner.id, displayName: '苏洛' });

  // Case A: name-to-name where relationshipView.valueText equals other's name (previously blocked by L38)
  const zhouFull = person(repository, 'zhou-full', '周明远');
  const zhouNick = person(repository, 'zhou-nick', '阿周');
  const textA = '周明远和阿周其实是同一个人。';
  const sourceA = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'same-a', content: textA });
  const memA = repository.upsertMemory({
    agentId, id: 'same-a', kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
    statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: owner.id, canonicalKey: 'same-a', content: textA,
    metadata: {
      reportedStateDraft: {
        counterpart: { role: 'other', key: `entity:${zhouFull.id}`, entityId: zhouFull.id, label: '周明远' },
        relationshipView: {
          relationType: 'naming', namingType: 'same_person', polarity: 'affirmed',
          expressedDirection: 'holder_to_counterpart', valueText: '阿周',
        },
        samePerson: {
          entityId: zhouNick.id,
          sourceId: sourceA.id,
          anchors: [mention(textA, '周明远', zhouFull.id), mention(textA, '阿周', zhouNick.id)],
        },
      },
    },
  });
  linkPersonObservation(repository, memA, sourceA, { value: '阿周' });
  const viewA = createPersonFactView(repository, agentId, [zhouFull.id, zhouNick.id]);
  assert.equal(viewA.people.get(zhouFull.id)?.representative, viewA.people.get(zhouNick.id)?.representative);

  // Case B: kinship designation on `other` side with extended possessive prefix ("我家姐姐")
  const namedSister = person(repository, 'named-sister', '祁岚');
  const roleSister = person(repository, 'role-sister', '姐姐');
  publishReport(repository, {
    id: 'sister-role-fact',
    content: '我姐平时在杭州工作。',
    draft: {
      counterpart: { role: 'other', key: `entity:${roleSister.id}`, entityId: roleSister.id, label: '姐姐' },
      relationshipView: { relationType: 'role', roleCode: 'older_sister', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' },
    },
  });
  const textB = '祁岚就是我家姐姐。';
  const sourceB = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'same-b', content: textB });
  const memB = repository.upsertMemory({
    agentId, id: 'same-b', kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
    statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: owner.id, canonicalKey: 'same-b', content: textB,
    metadata: {
      reportedStateDraft: {
        counterpart: { role: 'other', key: `entity:${namedSister.id}`, entityId: namedSister.id, label: '祁岚' },
        relationshipView: {
          relationType: 'naming', namingType: 'same_person', polarity: 'affirmed',
          expressedDirection: 'holder_to_counterpart', valueText: '我家姐姐',
        },
        samePerson: {
          entityId: roleSister.id,
          sourceId: sourceB.id,
          anchors: [mention(textB, '祁岚', namedSister.id), mention(textB, '我家姐姐', roleSister.id)],
        },
      },
    },
  });
  linkPersonObservation(repository, memB, sourceB, { value: '我家姐姐' });
  const viewB = createPersonFactView(repository, agentId, [namedSister.id, roleSister.id]);
  assert.equal(viewB.people.get(namedSister.id)?.representative, viewB.people.get(roleSister.id)?.representative);

  // Case B-guard: ambiguous kinship role (two entities hold younger_brother) must be rejected
  const bro1 = person(repository, 'bro-1', '弟弟');
  const bro2 = person(repository, 'bro-2', '小弟');
  const namedBro = person(repository, 'named-bro', '程宇');
  for (const [idx, bro] of [bro1, bro2].entries()) {
    publishReport(repository, {
      id: `bro-role-${idx}`,
      content: `这是我弟弟${idx + 1}。`,
      draft: {
        counterpart: { role: 'other', key: `entity:${bro.id}`, entityId: bro.id, label: '弟弟' },
        relationshipView: { relationType: 'role', roleCode: 'younger_brother', polarity: 'affirmed', expressedDirection: 'holder_to_counterpart' },
      },
    });
  }
  const textBAmb = '程宇就是咱弟弟。';
  const sourceBAmb = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'same-b-amb', content: textBAmb });
  const memBAmb = repository.upsertMemory({
    agentId, id: 'same-b-amb', kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
    statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: owner.id, canonicalKey: 'same-b-amb', content: textBAmb,
    metadata: {
      reportedStateDraft: {
        counterpart: { role: 'other', key: `entity:${namedBro.id}`, entityId: namedBro.id, label: '程宇' },
        relationshipView: {
          relationType: 'naming', namingType: 'same_person', polarity: 'affirmed',
          expressedDirection: 'holder_to_counterpart', valueText: '咱弟弟',
        },
        samePerson: {
          entityId: bro1.id,
          sourceId: sourceBAmb.id,
          anchors: [mention(textBAmb, '程宇', namedBro.id), mention(textBAmb, '咱弟弟', bro1.id)],
        },
      },
    },
  });
  linkPersonObservation(repository, memBAmb, sourceBAmb, { value: '咱弟弟' });
  const viewBAmb = createPersonFactView(repository, agentId, [namedBro.id, bro1.id]);
  assert.notEqual(viewBAmb.people.get(namedBro.id)?.representative, viewBAmb.people.get(bro1.id)?.representative);

  // Case C: entity only known by a published alias in person_fact_index (not in entities.canonical_name / aliases)
  const rawPerson = person(repository, 'raw-person', 'unnamed-raw-person');
  const knownColleague = person(repository, 'known-colleague', '沈思源');
  publishReport(repository, {
    id: 'raw-person-counterpart-name',
    content: '大家习惯叫他阿源。',
    draft: {
      counterpart: { role: 'other', key: `entity:${rawPerson.id}`, entityId: rawPerson.id, label: '同事' },
      relationshipView: {
        relationType: 'naming', namingType: 'counterpart_name', polarity: 'affirmed',
        expressedDirection: 'holder_to_counterpart', valueText: '阿源',
      },
    },
    observationValue: '阿源',
  });
  assert.equal(listPersonFacts(repository, agentId, { name: '阿源' }).length, 1);

  const textC = '沈思源和阿源是同一个人。';
  const sourceC = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'same-c', content: textC });
  const memC = repository.upsertMemory({
    agentId, id: 'same-c', kind: 'relationship', layer: 'relational', stateFamily: 'relationship',
    statePhase: 'active', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'user', subjectKey: owner.id, canonicalKey: 'same-c', content: textC,
    metadata: {
      reportedStateDraft: {
        counterpart: { role: 'other', key: `entity:${knownColleague.id}`, entityId: knownColleague.id, label: '沈思源' },
        relationshipView: {
          relationType: 'naming', namingType: 'same_person', polarity: 'affirmed',
          expressedDirection: 'holder_to_counterpart', valueText: '阿源',
        },
        samePerson: {
          entityId: rawPerson.id,
          sourceId: sourceC.id,
          anchors: [mention(textC, '沈思源', knownColleague.id), mention(textC, '阿源', rawPerson.id)],
        },
      },
    },
  });
  linkPersonObservation(repository, memC, sourceC, { value: '阿源' });
  const viewC = createPersonFactView(repository, agentId, [knownColleague.id, rawPerson.id]);
  assert.equal(viewC.people.get(knownColleague.id)?.representative, viewC.people.get(rawPerson.id)?.representative);
});

test('ontology action table aligns goal/relationship correct_attribution and self_concept retire', () => {
  assert.ok(REPORTED_STATE_ACTIONS_BY_FAMILY.goal.includes('correct_attribution'));
  assert.ok(REPORTED_STATE_ACTIONS_BY_FAMILY.relationship.includes('correct_attribution'));
  assert.ok(REPORTED_STATE_ACTIONS_BY_FAMILY.self_concept.includes('retire'));
  assert.equal(isReportedStateActionAllowedForFamily('correct_attribution', 'goal'), true);
  assert.equal(isReportedStateActionAllowedForFamily('correct_attribution', 'relationship'), true);
  assert.equal(isReportedStateActionAllowedForFamily('retire', 'self_concept'), true);
});

test('state-evidence-memory preserves full verbatim text for oversized single sentence and many observations', t => {
  const repository = setup(t);
  const occurredAt = '2026-09-10T10:00:00.000Z';
  const pad = '这段超长单句没有任何句号分隔符只是持续记录了大量日常背景细节与讨论安排'.repeat(10);
  const singleSentence = `${pad}林岚明确提到她最喜欢的茶是桂花乌龙茶以及常去青岚茶室${pad}但是如果晚上超过八点就不喝茶改为只喝温水`;
  assert.ok(singleSentence.length > 400);

  const source = repository.upsertSource({
    agentId, sourceKind: 'conversation', externalId: 'single-long-1', occurredAt, speaker: 'Mio', content: singleSentence,
    metadata: { speakerIdentity: { actorRole: 'other', actorKey: 'mio' } },
  });
  const utterance = repository.upsertMemory({
    id: 'utt-single-long-1', agentId, kind: 'utterance', layer: 'evidence', content: singleSentence,
    subjectRole: 'other', subjectKey: 'mio', reality: 'real', evidenceMode: 'imported',
    temporalState: 'historical', eventStart: occurredAt, knownAt: occurredAt,
    actorRoles: [{ role: 'speaker', actorRole: 'other', actorKey: 'mio', isPrimary: true, confidence: 1 }],
  });
  repository.linkSource(utterance.id, source.id, 'verbatim', { authority: 'verbatim_record', sourceTrust: 1, evidenceStrength: 1 });

  const makeObs = (index, family, key, label, value, scope = '') => {
    const req = repository.recordStateAnalysisRequest({
      agentId, batchId: 'single-long-batch', candidateIndex: index,
      stateFamily: family, subjectRole: 'other', subjectKey: 'entity:linlan',
      canonicalKey: key, targetLabel: label, targetSpec: {},
      representationLayer: 'reported', evidenceMode: 'explicit',
      memoryIds: [utterance.id], sourceIds: [source.id], metadata: { subjectName: '林岚' },
    });
    const run = repository.recordStateAnalysisRun({
      id: `run-single-${index}`, agentId, batchId: 'single-long-batch', stateFamily: family,
      analyzerRole: 'state-judgment', subjectRole: 'other', subjectKey: 'entity:linlan',
      canonicalKey: key, provider: 'test', model: 'test', promptVersion: 'v1', schemaVersion: 'v1',
      inputHash: createHash('sha256').update(`single-${index}`).digest('hex'),
      status: 'completed', memoryIds: [utterance.id], sourceIds: [source.id],
      output: {}, metadata: { stateAnalysisRequestId: req.id },
    });
    return repository.recordStateEvidenceObservation({
      id: `obs-single-${index}`, agentId, batchId: 'single-long-batch', stateFamily: family,
      subjectRole: 'other', subjectKey: 'entity:linlan', canonicalKey: key,
      memoryId: utterance.id, evidenceGroupId: 'single-group', signal: 'evidence',
      claimedDirection: 'support', effectiveDirection: 'support', qualification: 'qualified',
      confidence: 0.9, origin: 'llm', payloadSchemaVersion: 'state-judgment-v1',
      payload: {
        analysisRequest: { id: req.id },
        stateJudgment: {
          verdict: 'evidence', basis: 'report', direct: false, subjectMatch: 'same',
          targetMatch: 'exact', stance: 'affirm', time: 'current', value, scope, sourceIds: [source.id],
        },
      },
      sourceIds: [source.id], analysisRunIds: [run.id],
    });
  };

  // Single oversized sentence keeps full verbatim text (including trailing exception past 240 chars) and never forges "value（scope）"
  const obs1 = makeObs(0, 'habit', 'linlan:tea', '桂花乌龙茶', '桂花乌龙茶', '平时喝茶');
  const node1 = materializeStateEvidenceMemory(repository, obs1)?.memory;
  assert.ok(node1);
  assert.doesNotMatch(node1.content, /桂花乌龙茶（平时喝茶）/u);
  assert.equal(node1.content, `Mio：${singleSentence}`);
  assert.match(node1.content, /但是如果晚上超过八点就不喝茶改为只喝温水/u);

  // Single oversized sentence even with paraphrased value still preserves full verbatim text
  const obs2 = makeObs(1, 'habit', 'linlan:drink', '饮茶习惯', '坚持每日品茗', '午后');
  repository.withdrawStateEvidenceObservation({ agentId, observationId: obs1.id });
  const node2 = materializeStateEvidenceMemory(repository, obs2)?.memory;
  assert.ok(node2);
  assert.doesNotMatch(node2.content, /坚持每日品茗（午后）/u);
  assert.equal(node2.content, `Mio：${singleSentence}`);

  // Many (>10) distinct evidence sentences in one long message are all retained without silent drop
  const manySentences = Array.from({ length: 12 }, (_, i) => `第${i + 1}条独立记录提到林岚关注专题标签代号K${String(i + 1).padStart(2, '0')}的详细安排。`).join('');
  const manySource = repository.upsertSource({
    agentId, sourceKind: 'conversation', externalId: 'many-ev-1', occurredAt, speaker: 'Mio', content: manySentences,
    metadata: { speakerIdentity: { actorRole: 'other', actorKey: 'mio' } },
  });
  const manyUtt = repository.upsertMemory({
    id: 'utt-many-ev-1', agentId, kind: 'utterance', layer: 'evidence', content: manySentences,
    subjectRole: 'other', subjectKey: 'mio', reality: 'real', evidenceMode: 'imported',
    temporalState: 'historical', eventStart: occurredAt, knownAt: occurredAt,
    actorRoles: [{ role: 'speaker', actorRole: 'other', actorKey: 'mio', isPrimary: true, confidence: 1 }],
  });
  repository.linkSource(manyUtt.id, manySource.id, 'verbatim', { authority: 'verbatim_record', sourceTrust: 1, evidenceStrength: 1 });
  let lastNode;
  for (let i = 0; i < 12; i++) {
    const tag = `代号K${String(i + 1).padStart(2, '0')}`;
    const req = repository.recordStateAnalysisRequest({
      agentId, batchId: 'many-ev-batch', candidateIndex: i,
      stateFamily: 'habit', subjectRole: 'other', subjectKey: 'entity:linlan',
      canonicalKey: `linlan:tag:${i}`, targetLabel: tag, targetSpec: {},
      representationLayer: 'reported', evidenceMode: 'explicit',
      memoryIds: [manyUtt.id], sourceIds: [manySource.id], metadata: { subjectName: '林岚' },
    });
    const run = repository.recordStateAnalysisRun({
      id: `run-many-${i}`, agentId, batchId: 'many-ev-batch', stateFamily: 'habit',
      analyzerRole: 'state-judgment', subjectRole: 'other', subjectKey: 'entity:linlan',
      canonicalKey: `linlan:tag:${i}`, provider: 'test', model: 'test', promptVersion: 'v1', schemaVersion: 'v1',
      inputHash: createHash('sha256').update(`many-${i}`).digest('hex'),
      status: 'completed', memoryIds: [manyUtt.id], sourceIds: [manySource.id],
      output: {}, metadata: { stateAnalysisRequestId: req.id },
    });
    const obs = repository.recordStateEvidenceObservation({
      id: `obs-many-${i}`, agentId, batchId: 'many-ev-batch', stateFamily: 'habit',
      subjectRole: 'other', subjectKey: 'entity:linlan', canonicalKey: `linlan:tag:${i}`,
      memoryId: manyUtt.id, evidenceGroupId: 'many-group', signal: 'evidence',
      claimedDirection: 'support', effectiveDirection: 'support', qualification: 'qualified',
      confidence: 0.9, origin: 'llm', payloadSchemaVersion: 'state-judgment-v1',
      payload: {
        analysisRequest: { id: req.id },
        stateJudgment: {
          verdict: 'evidence', basis: 'report', direct: false, subjectMatch: 'same',
          targetMatch: 'exact', stance: 'affirm', time: 'current', value: tag, sourceIds: [manySource.id],
        },
      },
      sourceIds: [manySource.id], analysisRunIds: [run.id],
    });
    lastNode = materializeStateEvidenceMemory(repository, obs)?.memory;
  }
  assert.ok(lastNode);
  assert.equal(lastNode.content, `Mio：${manySentences}`);
  assert.ok(lastNode.title.length > 80, `expected untruncated multi-object title > 80 chars, got ${lastNode.title.length}`);
  assert.ok(!lastNode.title.endsWith('…'));
  for (let i = 0; i < 12; i++) {
    const tag = `代号K${String(i + 1).padStart(2, '0')}`;
    assert.ok(lastNode.content.includes(tag), `expected ${tag} in materialized content: ${lastNode.content}`);
    assert.ok(lastNode.title.includes(tag), `expected ${tag} in materialized title: ${lastNode.title}`);
  }
});

test('stripRolePrefix and GENERIC_PERSON_LABELS act as single source of truth across core person rules', () => {
  for (const [input, expected] of [
    ['我妈', '妈'], ['我的妈', '妈'], ['我家姐姐', '姐姐'], ['咱哥', '哥'], ['咱们的哥', '哥'],
    ['你的姐', '姐'], ['他的爸', '爸'], ['她的妈', '妈'],
    ['my mother', 'mother'], ['your dad', 'dad'], ['his father', 'father'],
    ['her mom', 'mom'], ['their mum', 'mum'],
  ]) {
    assert.equal(stripRolePrefix(input), expected);
    assert.equal(isObservedName(input), false);
    assert.equal(isMergeableHistoricalPersonName(input), false);
  }
  assert.equal(stripRolePrefix('your sister'), 'sister');
  assert.equal(stripRolePrefix('her brother'), 'brother');
  assert.ok(GENERIC_PERSON_LABELS.has('人物'));
  assert.equal(isDisplayLabel('我家人物'), false);
  assert.equal(isDisplayLabel('林知夏'), true);
  assert.equal(isObservedName('林知夏'), true);
  assert.equal(isMergeableHistoricalPersonName('林知夏'), true);
});
