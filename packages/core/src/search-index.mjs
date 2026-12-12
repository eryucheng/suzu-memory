import { entityLabelKey, entityLabelOccurs } from './entity-identity.mjs';
import { legacyGoalCalendarDate } from './calendar-time.mjs';
import { readReportedStateDraft } from './reported-state-evidence-review.mjs';

export function normalizedSearchDocument(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}

const leadingDialogueReference = /^(?:(?:对|嗯|啊|哦)[，,。\s]*)?(?:(?:这|那)(?:个|件|次|段|些|种|里|边|时候|句话|回事)|(?:他|她|它)(?:当时|后来|之前|之后|又|也|就|才|说|做|觉得))|^(?:(?:yes|well|right|oh)[,\s]+)?(?:this|that|these|those|it|he|she|they|there|then)\b/iu;
export const hasLeadingDialogueReference = value => leadingDialogueReference.test(String(value || '').trim());

export function withSearchTransaction(database, operation) {
  database.exec('SAVEPOINT memory_search_sync');
  try {
    const result = operation();
    database.exec('RELEASE memory_search_sync');
    return result;
  } catch (error) {
    database.exec('ROLLBACK TO memory_search_sync');
    database.exec('RELEASE memory_search_sync');
    throw error;
  }
}

export function memoryConceptLabels(database, agentId, memoryIds) {
  const labels = new Map();
  if (!memoryIds.length) return labels;
  const rows = database.prepare(`SELECT DISTINCT link.memory_id, entity.canonical_name, entity.aliases_json
    FROM memory_entities link JOIN entities entity ON entity.id = link.entity_id
    WHERE link.memory_id IN (SELECT value FROM json_each(?)) AND entity.agent_id = ? AND entity.kind = 'concept'
    ORDER BY link.memory_id, entity.canonical_name, entity.id`).all(JSON.stringify(memoryIds), agentId);
  for (const row of rows) {
    const names = labels.get(row.memory_id) || new Set();
    for (const name of [row.canonical_name, ...JSON.parse(row.aliases_json)]) names.add(name);
    labels.set(row.memory_id, names);
  }
  return labels;
}

// Names already present in the record are the same textual evidence, not
// another occurrence to reward. Keep missing names/aliases searchable.
export function conceptSearchText(text, labels = []) {
  let document = entityLabelKey(text);
  const additions = [];
  for (const label of [...labels].sort((left, right) => right.length - left.length)) {
    const value = entityLabelKey(label);
    if (!value) continue;
    if (!entityLabelOccurs(document, value)) { additions.push(label); document += `\n${value}`; }
  }
  return additions.join('\n');
}

const identitySearchLabels = Object.freeze({
  name: ['姓名', '全名', 'full name'], alias: ['别名', '昵称', 'alias', 'nickname'],
  birth_date: ['生日', '出生日期', 'birthday'], birth_year: ['出生年份', 'birth year'],
  age: ['年龄', 'age'], gender: ['性别', 'gender'], pronouns: ['称谓', 'pronouns'],
  occupation: ['职业', 'occupation', '工作'], employer: ['雇主', '工作单位', 'employer'],
  education: ['学历', '教育', 'education', '专业'], residence: ['住址', '住所', 'residence'],
  hometown: ['家乡', 'hometown'], nationality: ['国籍', 'nationality'],
  relationship_status: ['婚恋状态', 'relationship status'], biography: ['个人经历', 'biography'],
});
const relationshipSearchLabels = Object.freeze({
  naming: ['称呼', '改口', 'form of address'],
  boundary: ['边界', '保密', 'boundary', 'confidentiality'],
});

function searchableIdentity(memory, identityClaim) {
  return identityClaim || (memory.state_family === 'identity' ? memory.metadata?.stateTarget : null);
}

export function memoryIdentitySearchLabels(memory) {
  const identity = searchableIdentity(memory, readReportedStateDraft(memory).identityClaim);
  return identitySearchLabels[identity?.identityField]?.slice() || [];
}

/** Shared textual projection for indexing and direct lexical evidence. */
export function buildMemorySearchDocument(memory, { content = memory.content, conceptLabels = [] } = {}) {
  const title = String(memory.title || '').trim();
  const body = String(content || '').trim();
  const { identityClaim, relationshipView } = readReportedStateDraft(memory);
  const identity = searchableIdentity(memory, identityClaim);
  const labels = [...conceptLabels];
  if (memory.state_family === 'goal') labels.push(memory.event_date, legacyGoalCalendarDate(memory));
  if (identity) labels.push(...(identitySearchLabels[identity.identityField] || []), identity.scope?.valueScope);
  if (memory.state_family === 'relationship') {
    const dimension = relationshipView?.relationType || memory.metadata?.stateTarget?.relationshipDimension;
    labels.push(...(relationshipSearchLabels[dimension] || []));
  }
  const extra = conceptSearchText(`${title}\n${body}`, new Set(labels.filter(value => typeof value === 'string' && value.trim())));
  return { title, content: [body, extra].filter(Boolean).join('\n') };
}

export function removeSearchRows(database, memoryId) {
  const people = database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts_people'").get();
  if (people && database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_fts_people_terms'").get()) {
    database.prepare('DELETE FROM memory_fts_people_terms WHERE memory_id=?').run(memoryId);
  }
  // Old caller-created databases without migrations keep the established path.
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_fts_rows'").get()) {
    if (people) database.prepare('DELETE FROM memory_fts_people WHERE memory_id=?').run(memoryId);
    database.prepare('DELETE FROM memory_fts WHERE memory_id=?').run(memoryId);
    return;
  }
  const rows = database.prepare('SELECT fts_rowid FROM memory_fts_rows WHERE memory_id=?').all(memoryId);
  const remove = database.prepare('DELETE FROM memory_fts WHERE rowid=?');
  const removePeople = people && database.prepare('DELETE FROM memory_fts_people WHERE rowid=?');
  for (const row of rows) {
    removePeople?.run(row.fts_rowid);
    remove.run(row.fts_rowid);
  }
  database.prepare('DELETE FROM memory_fts_rows WHERE memory_id=?').run(memoryId);
}
