import { entityLabelMatches, entityNameKey, normalizedEntityName } from './entity-identity.mjs';
import { listPersonFacts, personRoleCode } from './person-facts.mjs';
import { GENERIC_PERSON_LABELS, stripRolePrefix } from './person-equivalence.mjs';
import { isNamedParticipantRole, personWorldKey, worldActorIdentity } from './person-storage.mjs';
import { createPersonFactView, isObservedName } from './person-view.mjs';
import { readReportedStateDraft } from './reported-state-policy.mjs';
import { clean, parseJson } from './repository-shared.mjs';
import { isPlainObject } from './person-entity-dedup-refs.mjs';

const INTERNAL_ACTOR_KEY_PATTERN = /^(?:entity:|unresolved-person-)/u;

const BARE_ROLE_DESIGNATIONS = new Set([
  '老板', '老板娘', '领导', '上司', '主管', '经理', '总监', '店长', '校长', '部长', '局长',
  '同事', '搭档', '合伙人', '客户', '甲方', '乙方', '客服', '前台', '助理', '秘书', '下属', '实习生',
  '老师', '班主任', '导师', '教授', '教练', '同学', '校友', '学长', '学姐', '学弟', '学妹',
  '师兄', '师姐', '师弟', '师妹', '医生', '大夫', '护士', '房东', '室友', '邻居', '朋友',
  '闺蜜', '发小', '司机', '保安', '服务员', '外卖员', '快递员', '律师', '咨询师',
  '对象', '伴侣', '爱人', '男友', '女友', '男朋友', '女朋友', '老公', '老婆', '丈夫', '妻子',
  '媳妇', '未婚夫', '未婚妻', '前任', '前男友', '前女友', '儿子', '女儿', '孩子', '小孩', '宝宝',
  '孙子', '孙女', '侄子', '侄女', '外甥', '外甥女', '叔叔', '阿姨', '舅舅', '舅妈', '姑姑', '姑父',
  '伯伯', '伯母', '婶婶', '姨妈', '姨夫', '堂哥', '堂弟', '堂姐', '堂妹', '嫂子', '姐夫', '妹夫',
  '弟媳', '公公', '婆婆', '岳父', '岳母',
  'boss', 'manager', 'leader', 'supervisor', 'director', 'owner', 'teacher', 'professor',
  'mentor', 'coach', 'doctor', 'nurse', 'landlord', 'coworker', 'colleague', 'friend',
  'classmate', 'roommate', 'neighbor', 'neighbour', 'client', 'customer', 'driver', 'partner',
  'spouse', 'husband', 'wife', 'boyfriend', 'girlfriend', 'fiance', 'fiancee', 'ex', 'son',
  'daughter', 'child', 'uncle', 'aunt', 'cousin', 'nephew', 'niece', 'parent', 'parents',
  'sibling', 'siblings', 'stranger', 'staff', 'clerk', 'waiter', 'waitress', 'chef', 'barber',
  'lawyer', 'therapist', 'counselor',
].map(entityNameKey));

const SINGLE_VALUE_IDENTITY_FIELDS = new Set([
  'name', 'birth_date', 'birth_year', 'gender', 'hometown',
  'nationality', 'relationship_status', 'occupation', 'employer',
]);

const RESERVED_METADATA_KEYS = new Set([
  'actorRole', 'actorKey', 'world', 'resolution', 'distinctNamesake',
]);

const SAME_NAME_IN_TEXT = /同名|重名|都叫|\bsame name\b|\bboth (?:named|called)\b/iu;
const NAMESAKE_BEFORE = /(?:另(?:外)?一[个位](?:同名的)?(?:\s*(?:名叫|叫))?|第[二2][个位]|\b(?:another|other|second)\s+(?:(?:person\s+)?(?:named|called)\s+)?)\s*[“"'「『]?$/iu;
const NAMESAKE_AFTER = /^\s*[（(]\s*(?:另(?:外)?一[个位](?:人|同名者)?|第[二2][个位]人?|(?:the\s+)?(?:other|second)(?:\s+(?:one|person))?)\s*[）)]/iu;

export function isMergeableHistoricalPersonName(canonicalName, entityId = '') {
  const key = entityNameKey(canonicalName);
  if (!key || (entityId && key === entityNameKey(entityId))) return false;
  const stripped = stripRolePrefix(key);
  if (!stripped || !isObservedName(key) || !isObservedName(stripped)) return false;
  if ([...stripped].length < 2) return false;
  return !BARE_ROLE_DESIGNATIONS.has(stripped);
}

export function parseEntityRow(row) {
  const metadata = parseJson(row.metadata_json, {});
  return {
    ...row,
    aliases: parseJson(row.aliases_json, []),
    metadata,
    worldKey: personWorldKey(metadata?.world || {}),
  };
}

export function isEntityLocallyEligible(entity) {
  const worldActor = worldActorIdentity(entity);
  if (worldActor && isNamedParticipantRole(worldActor.role)) return false;
  if (isNamedParticipantRole(entity.metadata?.actorRole)) return false;
  const metaActorKey = clean(entity.metadata?.actorKey);
  if (metaActorKey && !INTERNAL_ACTOR_KEY_PATTERN.test(metaActorKey)) return false;
  if (entity.metadata?.resolution === 'unresolved' || entity.metadata?.distinctNamesake === true) return false;
  return true;
}

export function loadBindingEligibility(database, agentId, entityIds) {
  const idsJson = JSON.stringify(entityIds);
  const bindings = database.prepare(`
    WITH target AS (SELECT value AS id FROM json_each(?))
    SELECT b.entity_id, b.actor_role, b.actor_key
    FROM target
    CROSS JOIN actor_entity_bindings AS b INDEXED BY actor_entity_bindings_entity
      ON b.agent_id = ? AND b.entity_id = target.id
  `).all(idsJson, agentId);
  const relMembers = database.prepare(`
    WITH target AS (SELECT value AS id FROM json_each(?))
    SELECT m.entity_id, m.member_role
    FROM target
    CROSS JOIN relationship_members AS m INDEXED BY relationship_members_entity
      ON m.agent_id = ? AND m.entity_id = target.id
  `).all(idsJson, agentId);

  const disqualified = new Set();
  const actorKeysByEntity = new Map();
  for (const row of bindings) {
    if (isNamedParticipantRole(row.actor_role) || !INTERNAL_ACTOR_KEY_PATTERN.test(String(row.actor_key || ''))) {
      disqualified.add(row.entity_id);
      continue;
    }
    const keys = actorKeysByEntity.get(row.entity_id) || new Set();
    keys.add(row.actor_key);
    actorKeysByEntity.set(row.entity_id, keys);
  }
  for (const row of relMembers) {
    if (isNamedParticipantRole(row.member_role)) disqualified.add(row.entity_id);
  }
  return { disqualified, actorKeysByEntity };
}

function hasNamesakeCue(text, canonicalName) {
  if (!text) return false;
  if (SAME_NAME_IN_TEXT.test(text)) return true;
  if (!canonicalName) return false;
  for (const { start, end } of entityLabelMatches(text, canonicalName)) {
    const before = text.slice(Math.max(0, start - 32), start);
    const after = text.slice(end, end + 32);
    if (NAMESAKE_BEFORE.test(before) || NAMESAKE_AFTER.test(after)) return true;
  }
  return false;
}

function extractIdentityValues(claim) {
  if (!isPlainObject(claim)) return [];
  const raw = Array.isArray(claim.values) && claim.values.length
    ? claim.values.map(item => (isPlainObject(item) ? (item.valueText ?? item.value ?? '') : (typeof item === 'string' ? item : '')))
    : [claim.valueText ?? claim.value ?? ''];
  return raw.map(v => entityNameKey(v)).filter(Boolean);
}

export function checkGroupConflicts(repository, agentId, entities, {
  isPathB,
  actorKeysByEntity,
  personStorageReady,
}) {
  const database = repository.database;
  const groupIds = entities.map(e => e.id);
  const groupSet = new Set(groupIds);
  const groupIdsJson = JSON.stringify(groupIds);
  const world = entities[0].metadata?.world || {};
  const worldScope = entities[0].worldKey;

  if (isPathB) {
    const roleCodes = new Set();
    for (const entity of entities) {
      for (const alias of entity.aliases || []) {
        const code = personRoleCode(stripRolePrefix(entityNameKey(alias)));
        if (code) roleCodes.add(code);
      }
    }
    if (roleCodes.size >= 2) return 'conflicting_kinship_aliases';
  }

  const keyToEntityId = new Map();
  for (const entity of entities) {
    keyToEntityId.set(`entity:${entity.id}`, entity.id);
    for (const key of actorKeysByEntity.get(entity.id) || []) keyToEntityId.set(key, entity.id);
  }
  const groupActorKeysJson = JSON.stringify([...keyToEntityId.keys()]);

  if (isPathB) {
    const refRows = database.prepare(`
      WITH target_ids AS (SELECT value AS id FROM json_each(?)),
           target_keys AS (SELECT value AS actor_key FROM json_each(?)),
           refs AS (
             SELECT link.entity_id, link.memory_id
             FROM target_ids
             CROSS JOIN memory_entities AS link INDEXED BY memory_entities_entity ON link.entity_id = target_ids.id
             ${personStorageReady ? `UNION
             SELECT span.entity_id, span.memory_id
             FROM target_ids
             CROSS JOIN memory_person_spans AS span INDEXED BY memory_person_spans_entity
               ON span.agent_id = ? AND span.entity_id = target_ids.id` : ''}
             UNION
             SELECT NULL AS entity_id, role.memory_id
             FROM target_keys
             CROSS JOIN memory_actor_roles AS role INDEXED BY memory_actor_roles_actor
               ON role.agent_id = ? AND role.actor_role = 'other' AND role.actor_key = target_keys.actor_key
           )
      SELECT DISTINCT refs.entity_id, refs.memory_id, node.kind, node.title, node.content,
        json_extract(node.metadata_json, '$.reportedStateDraft.relationshipView.namingType') AS naming_type
      FROM refs
      CROSS JOIN memory_nodes AS node INDEXED BY memory_nodes_id_agent
        ON node.id = refs.memory_id AND node.agent_id = ?
      WHERE node.status <> 'deleted'
    `).all(groupIdsJson, groupActorKeysJson, ...(personStorageReady ? [agentId] : []), agentId, agentId);

    const actorRoleRows = database.prepare(`
      WITH target_keys AS (SELECT value AS actor_key FROM json_each(?))
      SELECT role.actor_key, role.memory_id
      FROM target_keys
      CROSS JOIN memory_actor_roles AS role INDEXED BY memory_actor_roles_actor
        ON role.agent_id = ? AND role.actor_role = 'other' AND role.actor_key = target_keys.actor_key
    `).all(groupActorKeysJson, agentId);

    const memoryMeta = new Map();
    const memoryEntitiesMap = new Map();
    const recordRef = (memoryId, entityId) => {
      if (!entityId || !groupSet.has(entityId)) return;
      const set = memoryEntitiesMap.get(memoryId) || new Set();
      set.add(entityId);
      memoryEntitiesMap.set(memoryId, set);
    };
    for (const row of refRows) {
      if (!memoryMeta.has(row.memory_id)) {
        memoryMeta.set(row.memory_id, { kind: row.kind, title: row.title, content: row.content, namingType: row.naming_type });
      }
      if (row.entity_id) recordRef(row.memory_id, row.entity_id);
    }
    for (const row of actorRoleRows) {
      if (memoryMeta.has(row.memory_id)) recordRef(row.memory_id, keyToEntityId.get(row.actor_key));
    }

    for (const [memoryId, entitySet] of memoryEntitiesMap) {
      const meta = memoryMeta.get(memoryId);
      if (!meta || ['topic', 'episode', 'topic_or_episode'].includes(meta.kind) || meta.namingType === 'same_person') continue;
      if (entitySet.size >= 2) return 'co_occurring_in_atomic_memory';
    }

    const canonicalName = entities[0].canonical_name;
    for (const meta of memoryMeta.values()) {
      if (hasNamesakeCue(meta.title, canonicalName) || hasNamesakeCue(meta.content, canonicalName)) return 'explicit_namesake_cue';
    }
    if (memoryMeta.size) {
      const sources = database.prepare(`
        WITH mids AS (SELECT value AS memory_id FROM json_each(?))
        SELECT DISTINCT sr.content
        FROM mids
        CROSS JOIN memory_sources AS ms ON ms.memory_id = mids.memory_id
        CROSS JOIN source_records AS sr ON sr.id = ms.source_id AND sr.agent_id = ?
        WHERE sr.lifecycle = 'active'
      `).all(JSON.stringify([...memoryMeta.keys()]), agentId);
      for (const source of sources) {
        if (hasNamesakeCue(source.content, canonicalName)) return 'explicit_namesake_cue';
      }
    }
  }

  if (personStorageReady) {
    const facts = listPersonFacts(repository, agentId, { entityIds: groupIds, world, worldScope, sourceView: null });
    const roleByHolder = new Map();
    const formalNames = new Set();
    const counterpartNames = new Set();
    for (const fact of facts) {
      if (fact.fact_kind === 'relationship') {
        if (groupSet.has(fact.holder_entity_id) && groupSet.has(fact.counterpart_entity_id)
          && fact.holder_entity_id !== fact.counterpart_entity_id) {
          return 'mutual_relationship_within_group';
        }
        if (fact.dimension === 'role' && fact.polarity === 'affirmed'
          && fact.direction === 'holder_to_counterpart' && fact.role_code
          && groupSet.has(fact.counterpart_entity_id)) {
          const roles = roleByHolder.get(fact.holder_entity_id) || new Set();
          roles.add(fact.role_code);
          roleByHolder.set(fact.holder_entity_id, roles);
        }
      } else if (fact.fact_kind === 'name' && groupSet.has(fact.holder_entity_id)) {
        if (fact.dimension === 'name' && fact.name_key) formalNames.add(fact.name_key);
        if (fact.dimension === 'counterpart_name' && fact.name_key) counterpartNames.add(fact.name_key);
      }
    }
    for (const roles of roleByHolder.values()) if (roles.size >= 2) return 'conflicting_kinship_roles';
    if (formalNames.size >= 2 || (!formalNames.size && counterpartNames.size >= 2)) return 'conflicting_formal_names';

    const { people } = createPersonFactView(repository, agentId, groupIds, { world, sourceView: null });
    for (const id of groupIds) if (people.get(id)?.ambiguous) return 'person_fact_view_ambiguous';
  }

  const activeRelNodes = database.prepare(`
    WITH target_keys AS (SELECT value AS subject_key FROM json_each(?))
    SELECT node.subject_key, node.metadata_json
    FROM target_keys
    CROSS JOIN memory_nodes AS node INDEXED BY idx_nodes_agent_state_identity_recorded
      ON node.agent_id = ? AND node.subject_role = 'other' AND node.subject_key = target_keys.subject_key
     AND node.state_family = 'relationship' AND node.representation_layer = 'reported'
    WHERE node.status = 'active' AND node.valid_to IS NULL
  `).all(groupActorKeysJson, agentId);
  for (const row of activeRelNodes) {
    const draft = readReportedStateDraft({ metadata: parseJson(row.metadata_json, {}) });
    if (draft?.relationshipView?.namingType === 'same_person') continue;
    const holderId = draft?.holderEntityId || keyToEntityId.get(row.subject_key) || '';
    const counterpartId = draft?.counterpart?.entityId
      || (draft?.counterpart?.role === 'other' ? keyToEntityId.get(draft.counterpart.key) : '') || '';
    if (holderId && counterpartId && holderId !== counterpartId && groupSet.has(holderId) && groupSet.has(counterpartId)) {
      return 'mutual_relationship_within_group';
    }
  }

  const identityNodes = database.prepare(`
    WITH target_keys AS (SELECT value AS subject_key FROM json_each(?))
    SELECT node.subject_key, node.metadata_json
    FROM target_keys
    CROSS JOIN memory_nodes AS node INDEXED BY idx_nodes_agent_state_identity_recorded
      ON node.agent_id = ? AND node.subject_role = 'other' AND node.subject_key = target_keys.subject_key
     AND node.state_family = 'identity' AND node.representation_layer = 'reported'
    WHERE node.status = 'active' AND node.valid_to IS NULL
  `).all(groupActorKeysJson, agentId);
  const valuesByField = new Map();
  for (const row of identityNodes) {
    const entityId = keyToEntityId.get(row.subject_key);
    if (!entityId) continue;
    const metadata = parseJson(row.metadata_json, {});
    const claim = readReportedStateDraft({ metadata }).identityClaim;
    const field = clean(claim?.identityField || metadata?.stateTarget?.identityField);
    const cardinality = clean(claim?.fieldCardinality || metadata?.stateTarget?.fieldCardinality);
    if (!field || (cardinality !== 'single' && !SINGLE_VALUE_IDENTITY_FIELDS.has(field))) continue;
    const values = extractIdentityValues(claim);
    if (!values.length) continue;
    const byEntity = valuesByField.get(field) || new Map();
    const set = byEntity.get(entityId) || new Set();
    for (const v of values) set.add(v);
    byEntity.set(entityId, set);
    valuesByField.set(field, byEntity);
  }
  for (const byEntity of valuesByField.values()) {
    if (byEntity.size < 2) continue;
    const entries = [...byEntity.entries()];
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        for (const lv of entries[i][1]) {
          for (const rv of entries[j][1]) {
            if (lv !== rv) return 'conflicting_identity_state';
          }
        }
      }
    }
  }

  return '';
}

export function chooseKeeperAndMergeFields(group) {
  const sorted = group.slice().sort((left, right) => {
    const leftNamed = Number(isMergeableHistoricalPersonName(left.canonical_name, left.id));
    const rightNamed = Number(isMergeableHistoricalPersonName(right.canonical_name, right.id));
    if (leftNamed !== rightNamed) return rightNamed - leftNamed;
    return left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id);
  });
  const [keeper, ...losers] = sorted;
  const memberIdKeys = new Set(sorted.map(entity => entityNameKey(entity.id)));
  const keeperNameKey = entityNameKey(keeper.canonical_name);

  const mergedAliases = [];
  const seenAliasKeys = new Set();
  const candidates = [
    ...(Array.isArray(keeper.aliases) ? keeper.aliases : []),
    ...losers.flatMap(loser => [loser.canonical_name, ...(Array.isArray(loser.aliases) ? loser.aliases : [])]),
  ];
  for (const raw of candidates) {
    const label = normalizedEntityName(raw);
    const key = entityNameKey(label);
    if (!label || !key || key === keeperNameKey || memberIdKeys.has(key) || GENERIC_PERSON_LABELS.has(key) || seenAliasKeys.has(key)) continue;
    seenAliasKeys.add(key);
    mergedAliases.push(label);
  }

  const mergedMetadata = { ...(keeper.metadata || {}) };
  for (const loser of losers) {
    for (const [key, value] of Object.entries(loser.metadata || {})) {
      if (RESERVED_METADATA_KEYS.has(key)) continue;
      const current = mergedMetadata[key];
      if (!Object.hasOwn(mergedMetadata, key) || current === undefined || current === null || current === '') {
        if (value !== undefined && value !== null && value !== '') mergedMetadata[key] = value;
      }
    }
  }
  return { keeper, losers, mergedAliases, mergedMetadata };
}
