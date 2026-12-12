// Only domain differences belong here. Evidence ownership and transitions use
// the repository's common state and source contracts.
const current = ['current', 'timeless'];

export function stateJudgmentLayer(request) {
  return request.state_family === 'preference' ? request.representation_layer : 'reported';
}

export const STATE_FAMILY_POLICY = Object.freeze({
  goal: { claim: 'goalClaim', kind: 'plan', times: [...current, 'future'], end: 'cancel' },
  condition: { claim: 'conditionClaim', kind: 'fact', times: [...current, 'temporary'], end: 'end' },
  belief: { claim: 'proposition', kind: 'belief_state', times: current, otherStances: ['uncertain'] },
  habit: { claim: 'habitClaim', kind: 'belief_state', times: current, end: 'stop' },
  identity: { claim: 'identityClaim', kind: 'fact', times: current, end: 'retire' },
  preference: { claim: 'preferenceClaim', kind: 'preference', times: [...current, 'temporary'] },
  relationship: { claim: 'relationshipView', kind: 'relationship', times: current, end: 'revoke' },
  disposition: { claim: 'dispositionClaim', kind: 'belief_state', times: current },
  affective_association: { claim: 'affectiveClaim', kind: 'belief_state', times: current, end: 'retire' },
  capability: { claim: 'capabilityClaim', kind: 'fact', times: current, end: 'retire' },
  self_concept: { claim: 'selfUnderstanding', kind: 'belief_state', times: current, end: 'retire' },
  value: { claim: 'valueClaim', kind: 'belief_state', times: current },
});

export function hasKnownRelationshipType(row) {
  return row.relationType !== 'unknown' && (row.relationType !== 'role' || Boolean(row.roleCode));
}
