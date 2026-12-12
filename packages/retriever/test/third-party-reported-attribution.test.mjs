import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryRepository, openMemoryDatabase } from '@suzu-memory/core';
import { retrieveMemories } from '../src/index.mjs';
import { DEFAULT_RETRIEVAL_OPTIONS } from '../src/retriever.mjs';
import { renderRecallOutput } from '../src/context-renderer.mjs';

test('third-party reported states render participant account instead of self-report while preserving subject self-reports', async t => {
  const draftNodes = [
    {
      id: 'pet-identity', kind: 'fact', layer: 'semantic', status: 'active',
      state_family: 'identity', representation_layer: 'reported', temporal_state: 'current',
      subject_role: 'other', subject_key: 'entity:xiaoju',
      content: '小橘是一只橘猫。',
      metadata: { reportedStateDraft: { identityClaim: { identityField: 'species', holderStatementStatus: 'user-reported' } } },
    },
    {
      id: 'third-party-goal', kind: 'open_loop', layer: 'prospective', status: 'active',
      state_family: 'goal', representation_layer: 'reported', temporal_state: 'current',
      subject_role: 'other', subject_key: 'entity:zhaomin',
      content: '计划本周五去复查。',
      metadata: { reportedStateDraft: { goalClaim: { holderStatementStatus: 'user-reported' } } },
    },
    {
      id: 'third-party-condition', kind: 'fact', layer: 'semantic', status: 'active',
      state_family: 'condition', representation_layer: 'reported', temporal_state: 'current',
      subject_role: 'other', subject_key: 'entity:laohan',
      content: '老韩最近膝盖不太舒服。',
      metadata: { reportedStateDraft: { conditionClaim: { holderStatementStatus: 'user-reported' } } },
    },
    {
      id: 'third-party-rel', kind: 'relationship', layer: 'relational', status: 'active',
      state_family: 'relationship', representation_layer: 'reported', temporal_state: 'current',
      subject_role: 'other', subject_key: 'entity:zhaomin',
      content: '赵敏和老韩是邻居。',
      metadata: { reportedStateDraft: { relationshipView: { holderViewStatus: 'user-reported' } } },
    },
    {
      id: 'user-self-report', kind: 'fact', layer: 'semantic', status: 'active',
      state_family: 'condition', representation_layer: 'reported', temporal_state: 'current',
      subject_role: 'user', subject_key: 'user-1',
      content: '最近睡眠质量不错。',
      metadata: { reportedStateDraft: { conditionClaim: { holderStatementStatus: 'directly-reported' } } },
    },
  ];
  const actorNames = new Map([['entity:zhaomin', '赵敏']]);
  const zhRendered = renderRecallOutput({ nodes: draftNodes }, { ...DEFAULT_RETRIEVAL_OPTIONS, language: 'zh', actorNames });
  assert.match(zhRendered.records.find(r => r.memoryId === 'pet-identity').text, /参与者陈述：小橘是一只橘猫。/u);
  assert.doesNotMatch(zhRendered.records.find(r => r.memoryId === 'pet-identity').text, /自述/u);
  assert.match(zhRendered.records.find(r => r.memoryId === 'third-party-goal').text, /参与者陈述（关于赵敏）：计划本周五去复查。/u);
  assert.doesNotMatch(zhRendered.records.find(r => r.memoryId === 'third-party-goal').text, /自述/u);
  assert.match(zhRendered.records.find(r => r.memoryId === 'third-party-condition').text, /参与者陈述：老韩最近膝盖不太舒服。/u);
  assert.match(zhRendered.records.find(r => r.memoryId === 'third-party-rel').text, /参与者陈述：赵敏和老韩是邻居。/u);
  assert.match(zhRendered.records.find(r => r.memoryId === 'user-self-report').text, /自述：最近睡眠质量不错。/u);

  const enRendered = renderRecallOutput({
    nodes: [
      { ...draftNodes[0], content: 'Xiaoju is an orange tabby cat.' },
      { ...draftNodes[1], content: 'Plans to have a checkup on Friday.' },
      { ...draftNodes[4], content: 'Sleeping well recently.' },
    ],
  }, { ...DEFAULT_RETRIEVAL_OPTIONS, language: 'en', actorNames: new Map([['entity:zhaomin', 'Zhaomin']]) });
  assert.match(enRendered.records.find(r => r.memoryId === 'pet-identity').text, /Participant account: Xiaoju is an orange tabby cat\./u);
  assert.doesNotMatch(enRendered.records.find(r => r.memoryId === 'pet-identity').text, /Self-report/u);
  assert.match(enRendered.records.find(r => r.memoryId === 'third-party-goal').text, /Participant account about Zhaomin: Plans to have a checkup on Friday\./u);
  assert.doesNotMatch(enRendered.records.find(r => r.memoryId === 'third-party-goal').text, /Self-report/u);
  assert.match(enRendered.records.find(r => r.memoryId === 'user-self-report').text, /Self-report: Sleeping well recently\./u);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suzu-third-party-reported-'));
  const databasePath = path.join(root, 'memory.db');
  const database = openMemoryDatabase(databasePath);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = new MemoryRepository(database);
  const agentId = 'agent-test';
  const s1 = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'pet-src', content: '小橘是一只很粘人的橘猫。' });
  const s2 = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'confirm-src', content: '我确实对芒果过敏。' });
  const s3 = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'participant-src', content: '他提到自己对芒果过敏。' });

  repository.upsertMemory({
    id: 'e2e-pet-state', agentId, kind: 'fact', layer: 'semantic', status: 'active',
    stateFamily: 'identity', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'other', subjectKey: 'entity:xiaoju', content: '小橘是一只很粘人的橘猫。',
  });
  repository.linkSource('e2e-pet-state', s1.id, 'evidence', { authority: 'participant_firsthand' });

  repository.upsertMemory({
    id: 'e2e-confirmed-state', agentId, kind: 'fact', layer: 'semantic', status: 'active',
    stateFamily: 'condition', representationLayer: 'reported', temporalState: 'current',
    subjectRole: 'other', subjectKey: 'entity:friend', content: '朋友对芒果过敏。',
    metadata: { reportedStateDraft: { conditionClaim: { holderStatementStatus: 'user-reported' } } },
  });
  repository.linkSource('e2e-confirmed-state', s3.id, 'evidence', { authority: 'participant_firsthand' });
  repository.linkSource('e2e-confirmed-state', s2.id, 'evidence', { authority: 'subject_firsthand' });
  database.close();

  const petZh = await retrieveMemories({ databasePath, agentId, query: '小橘 橘猫', options: { execution: 'inline', language: 'zh' } });
  assert.match(petZh.records.find(r => r.memoryId === 'e2e-pet-state').text, /参与者陈述：小橘是一只很粘人的橘猫。/u);
  assert.doesNotMatch(petZh.records.find(r => r.memoryId === 'e2e-pet-state').text, /自述/u);

  const petEn = await retrieveMemories({ databasePath, agentId, query: '小橘 橘猫', options: { execution: 'inline', language: 'en' } });
  assert.match(petEn.records.find(r => r.memoryId === 'e2e-pet-state').text, /Participant account: 小橘是一只很粘人的橘猫。/u);
  assert.doesNotMatch(petEn.records.find(r => r.memoryId === 'e2e-pet-state').text, /Self-report/u);

  const confirmedZh = await retrieveMemories({ databasePath, agentId, query: '芒果过敏', options: { execution: 'inline', language: 'zh' } });
  assert.match(confirmedZh.records.find(r => r.memoryId === 'e2e-confirmed-state').text, /自述：朋友对芒果过敏。/u);
  const confirmedEn = await retrieveMemories({ databasePath, agentId, query: '芒果过敏', options: { execution: 'inline', language: 'en' } });
  assert.match(confirmedEn.records.find(r => r.memoryId === 'e2e-confirmed-state').text, /Self-report: 朋友对芒果过敏。/u);
});
