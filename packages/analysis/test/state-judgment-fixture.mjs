import assert from 'node:assert/strict';

const defaultFields = {
  goal: { intent: 'plan', phase: 'active', responsibility: 'subject' },
  condition: { conditionKind: 'work', effect: 'constrains' },
  belief: {},
  habit: { pattern: 'habitual', regularity: 'weekly', constraint: 'none' },
  identity: { sensitivity: 'ordinary', values: [] },
  preference: { scopeKind: 'exact_object', signal: 'none' },
  relationship: { relationType: 'trust', direction: 'holder_to_counterpart', duration: 'ongoing' },
  disposition: { pattern: 'repeated_cross_context', constraint: 'none' },
  affective_association: { triggerType: 'place', emotion: '放松', valence: 'positive', intensity: 'medium', pattern: 'stable' },
  capability: { proficiency: 'competent', independence: 'independent', dependency: '', pattern: 'stable_claim' },
  self_concept: { conceptType: 'self_description', expression: 'stable_self_definition' },
  value: {},
};

export function stateJudgmentFixture(call, decide = () => ({})) {
  assert.equal(call.schemaName, 'memory-state-judgment-v1');
  const data = JSON.parse(call.input);
  data.candidates = data.candidates.map(candidate => Object.hasOwn(candidate, 'current')
    ? candidate : { ...candidate, current: candidate.anchor });
  return { model: 'state-judgment-test', output: { results: data.tasks.flatMap((task, index) => {
    const family = task.family ?? call.stateFamily;
    const outcome = decide(task, data, index);
    if (!outcome) return [];
    const { row = {}, matchRef = '', links = [], formation = [], observations } = outcome;
    return [{
      taskId: task.taskId, ...(task.family && { family }), matchRef, links, observations: observations || task.memoryIds.map(memoryId => {
        const memory = data.memories.find(item => item.id === memoryId);
        return {
          memoryId, sourceIds: memory.sourceIds.length === 1 ? [] : memory.sourceIds,
          verdict: 'assertion', targetMatch: 'exact', subjectMatch: 'same', basis: 'self_report',
          stance: 'affirm', time: 'current', change: 'none', value: task.target.stateLabel, scope: '',
          confidence: 0.98, reason: '固定主体的原话支持。', ...defaultFields[family], ...row,
        };
      }),
      ...(family === 'preference' && { formation }),
    }];
  }) } };
}

export function taskEvidence(task, data) {
  return task.sourceIds.map(id => data.sourceRecords.find(item => item.id === id));
}
