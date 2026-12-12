import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stateJudgmentFixture, taskEvidence } from '../../../analysis/test/state-judgment-fixture.mjs';
import { extractionModelFixture } from '../../../../test/support/extraction-fixtures.mjs';
import { createMemoryService } from '../../src/index.mjs';

export const agentId = 'agent-a';
export const scope = { owner: 'test-events', agentId, eventUpperBound: 100, clears: [] };
export const occurredAt = '2026-09-21T08:00:00.000Z';

export function candidate(overrides = {}) {
  return { kind: 'event', title: '参观博物馆', content: 'Mio 今天参观了博物馆。', subjectRole: 'other', subjectName: 'Mio',
    actorRoles: [{ role: 'experiencer', actorRole: 'other', actorName: 'Mio', confidence: 1 }],
    canonicalKey: '', stateFamily: 'not_applicable', stateLabel: '',
    reality: 'real', evidenceMode: 'explicit', temporalState: 'historical', revisionAction: 'add', eventDate: '2026-09-21', eventStart: '', eventEnd: '', confidence: 0.95, importance: 0.5,
    sourceRefs: ['M0001'], ...overrides };
}

export function relationshipCandidate({ relationshipJudgment, ...overrides }) {
  return candidate({ kind: 'relationship', stateFamily: 'relationship', temporalState: 'current', ...overrides,
    relationshipJudgment: { matchRef: '', link: 'none', change: 'start', verdict: 'assertion', basis: 'self_report',
      stance: 'affirm', direction: 'holder_to_counterpart', duration: 'ongoing', value: '信任', scope: '',
      namingType: 'none', samePerson: null, ...relationshipJudgment } });
}

export function event(id, senderId, name, text, extra = {}) {
  return { occurredAt, content: { text }, source: { version: 1, owner: scope.owner, recipientAgentId: agentId,
    eventId: `event-${id}`, commitSequence: id, spaceId: 'group-only', eventType: 'group.message',
    sender: { kind: 'agent', id: senderId, name }, topology: { kind: 'space', spaceKind: 'group' },
    contentHash: 'INTERNAL_HASH_NOT_MODEL_CONTEXT', sourceRunId: 'INTERNAL_RUN_NOT_MODEL_CONTEXT', ...extra } };
}

export function fixture(t, defaults = {}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-extraction-'));
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  return createMemoryService({ dataRoot, agentId, defaults: { memoryOwner: 'Suzu', primaryUserId: 'absent-human',
    userName: 'Absent Human', createPrimaryRelationship: false, ...defaults } });
}

export function requestPeople(input) {
  const table = /【人物表】\r?\n([^\r\n]+)/u.exec(input);
  assert.ok(table);
  return JSON.parse(table[1]).people;
}

export async function process(memory, memories, entities, times) {
  let request;
  const result = await memory.processPendingEvents({ sourceScope: scope, generator: async value => {
    request = value;
    const output = extractionModelFixture({ memories, ...(entities ? { entities } : {}) });
    if (times) output.memories = output.memories.map(({ sourceRefs, ...draft }, index) => ({
      ...draft, evidence: sourceRefs, time: times[index] || null,
    }));
    return { output: times ? value.decodeOutput(output) : output, usage: {} };
  } });
  return { result, request };
}

export function directStateAnalysis(call) {
  return stateJudgmentFixture(call, (task, data) => {
    assert.equal(task.candidateIds.length, 0, 'Each personal target starts with its own state.');
    assert.ok(taskEvidence(task, data).every(source => source.content), 'Original source is available.');
    return { row: { value: call.stateFamily === 'relationship' ? '信任' : '整理书单' } };
  });
}
