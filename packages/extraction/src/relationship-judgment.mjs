import { createHash } from 'node:crypto';
import { personWorldKey, readReportedStateDraft, relationshipComparisonVersion } from '@suzu-memory/core';

const string = { type: 'string' };
const choices = values => ({ type: 'string', enum: values.split(' ') });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const personRef = object({ ref: { ...string, pattern: '^[PE][1-9][0-9]*$' } });
const witness = object({ person: personRef, sourceRef: string, anchors: {
  type: 'array', minItems: 2, maxItems: 2, items: object({ person: personRef, quote: string }),
} });

export const RELATIONSHIP_JUDGMENT = object({
  matchRef: { ...string, description: '同一关系的 R 编号。新增填空串，仍无法判定归属填 ambiguous。' },
  link: choices('none supports replaces conflicts narrows broadens'),
  change: choices('none start update clarify end correct_attribution narrow widen unknown'),
  verdict: choices('assertion evidence uncertain'),
  basis: choices('self_report report record observation inference quotation unknown'),
  stance: choices('affirm deny conditional uncertain'),
  direction: choices('holder_to_counterpart mutual_claim about_pair unknown'),
  duration: choices('ongoing temporary one_time ended unknown'),
  value: { ...string, description: '关系本身的称谓或主张。命名事实填写原话中的名称。' },
  scope: { ...string, description: '关系或更新适用的范围，无单独范围时填空串。' },
  namingType: choices('none counterpart_name same_person'),
  samePerson: { anyOf: [{ type: 'null' }, witness] },
});

export const RELATIONSHIP_JUDGMENT_GUIDANCE = '关系用原话确定视角和双方，亲属、同事、信任、边界和称谓约定都按同样步骤判断。subject 是谁的关系，counterpart 是另一方，basis 表示原话是谁说的、是自述还是转述。比如「小林是我妈的同事」里的同事是妈妈和小林。对方的姓名或别称用 naming 和 counterpart_name，value 写原话里的名称；本人自报名或别名用 identity。亲属角色用 role 和 roleCode。已有关系表的 R 编号供当前窗口匹配，判断是新增、加强、取代、冲突、缩窄、扩大或结束。匹配时看双方、关系含义和范围，明确结束用 change=end。same_person 填同一人的两个编号及同一条引用原话中的两个字面锚点，其他情况 samePerson 填 null。';

export function readExtractionRelationships(repository, agentId, worldKey, evidence, counterparts) {
  if (!repository) return [];
  const memories = new Map([...new Set(evidence.map(([id]) => id))].map(id => [id, repository.getMemory(id)]));
  for (const memory of repository.listDisputedRelationshipAnchors(agentId, counterparts)) {
    if (personWorldKey(memory) === worldKey) memories.set(memory.id, memory);
  }
  return [...memories.values()].flatMap(memory => {
    if (memory?.state_family !== 'relationship') return [];
    const { holderEntityId, counterpart, relationshipView: view } = readReportedStateDraft(memory);
    if (!view || !holderEntityId || !counterpart?.entityId) return [];
    return [{ memory, holder: holderEntityId, counterpart: counterpart.entityId, view }];
  });
}

export function extractionRelationshipComparison({ memory, holder, counterpart, view }, referenceFor) {
  const ref = 'R' + createHash('sha256').update(memory.id).digest('hex').slice(0, 12);
  return { memoryId: memory.id, canonicalKey: memory.canonical_key, scopeKey: memory.state_scope_key,
    state: relationshipComparisonVersion(memory), display: {
    ref, holder: referenceFor(holder), counterpart: referenceFor(counterpart),
    type: view.relationType, ...(view.roleCode && { roleCode: view.roleCode }), value: view.valueText || view.label,
    ...(view.namingType && { namingType: view.namingType }), ...(memory.status === 'disputed' && { status: memory.status }),
    direction: view.expressedDirection, polarity: view.polarity, ...(view.scopeLabel && { scope: view.scopeLabel }),
  } };
}

export function validateExtractionRelationshipJudgment(value, comparisons, sourceRefs) {
  const fail = () => { throw new Error('关系 judgment 须使用结构化字段，并引用本窗口内的已有关系和支持原话。'); };
  const fields = RELATIONSHIP_JUDGMENT.properties;
  if (!value || typeof value !== 'object' || Object.keys(value).length !== Object.keys(fields).length) fail();
  for (const [key, field] of Object.entries(fields)) {
    if (key === 'samePerson') continue;
    if (field.enum ? !field.enum.includes(value[key]) : typeof value[key] !== 'string') fail();
  }
  const matched = value.matchRef && value.matchRef !== 'ambiguous';
  if (matched ? !comparisons?.has(value.matchRef) || value.link === 'none' : value.link !== 'none') fail();
  const claim = value.samePerson;
  if (value.namingType !== 'same_person') { if (claim !== null) fail(); return; }
  if (!claim || !/^[PE][1-9][0-9]*$/u.test(claim.person?.ref) || !sourceRefs.includes(claim.sourceRef)
    || !Array.isArray(claim.anchors) || claim.anchors.length !== 2 || claim.anchors.some(anchor =>
      !/^[PE][1-9][0-9]*$/u.test(anchor?.person?.ref) || typeof anchor?.quote !== 'string' || !anchor.quote)) fail();
}

export function normalizeExtractionRelationshipJudgment(target, comparisons, person, decodeText) {
  const { judgment } = target;
  if (!judgment) return;
  const { display, ...comparison } = comparisons?.get(judgment.matchRef) || {};
  const { matchRef, value, scope, samePerson, ...fields } = judgment;
  const text = (field, input) => {
    if (field === 'value' && judgment.namingType === 'counterpart_name') return { value: input.trim() };
    const { text, personSpans } = decodeText(input.trim());
    return { [field]: text, ...(personSpans.length && { [field + 'PersonSpans']: personSpans }) };
  };
  return { ...fields, ...text('value', value), ...text('scope', scope),
    ...(comparison.memoryId && { comparison }),
    ...(matchRef === 'ambiguous' && { ambiguous: true }),
    ...(samePerson && { samePerson: { ...samePerson, person: person(samePerson.person.ref),
      anchors: samePerson.anchors.map(anchor => ({ ...anchor, person: person(anchor.person.ref) })) } }) };
}
