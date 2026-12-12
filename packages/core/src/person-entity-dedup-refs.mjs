const ENTITY_ID_KEYS = new Set([
  'entity_id', 'entityId', 'holderEntityId', 'counterpartEntityId',
  'objectEntityId', 'triggerEntityId', 'subjectEntityId',
]);

const ACTOR_KEY_KEYS = new Set([
  'actorKey', 'subjectKey', 'counterpartKey', 'objectKey', 'triggerKey', 'describedSubjectKey',
]);

const NESTED_ACTOR_PARENTS = new Set(['counterpart', 'propositionTarget', 'trigger']);

export function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function remapActorKey(value, loserToKeeper) {
  if (typeof value !== 'string' || !value) return value;
  if (value.startsWith('entity:')) {
    const keeper = loserToKeeper.get(value.slice(7));
    return keeper ? `entity:${keeper}` : value;
  }
  if (value.startsWith('shared:')) {
    const rawParts = value.slice(7).split('|');
    let changed = false;
    const mapped = [];
    for (const part of rawParts) {
      if (part.startsWith('other:')) {
        const encoded = part.slice(6);
        let decoded = '';
        try { decoded = decodeURIComponent(encoded); } catch { decoded = encoded; }
        if (decoded.startsWith('entity:')) {
          const keeper = loserToKeeper.get(decoded.slice(7));
          if (keeper) {
            mapped.push(`other:${encodeURIComponent(`entity:${keeper}`)}`);
            changed = true;
            continue;
          }
        }
      }
      mapped.push(part);
    }
    if (!changed) return value;
    return `shared:${[...new Set(mapped)].sort().join('|')}`;
  }
  return value;
}

function dedupeActorRolesArray(items) {
  const byKey = new Map();
  const order = [];
  for (const item of items) {
    if (!isPlainObject(item) || !item.role || !item.actorRole) {
      order.push({ raw: true, value: item });
      continue;
    }
    const key = `${item.role}\u001f${item.actorRole}\u001f${item.actorKey ?? ''}`;
    const existing = byKey.get(key);
    if (!existing) {
      const entry = { raw: false, value: item };
      byKey.set(key, entry);
      order.push(entry);
    } else if (item.isPrimary && !existing.value.isPrimary) {
      existing.value = { ...existing.value, isPrimary: true };
    }
  }
  return order.map(entry => entry.value);
}

export function remapStructuredEntityRefs(value, loserToKeeper, parentKey = '') {
  if (Array.isArray(value)) {
    if (parentKey === 'entityIds') {
      let changed = false;
      const seen = new Set();
      const result = [];
      for (const item of value) {
        const mapped = typeof item === 'string' && loserToKeeper.has(item)
          ? loserToKeeper.get(item)
          : item;
        if (mapped !== item) changed = true;
        const key = typeof mapped === 'string' ? `s:${mapped}` : null;
        if (key !== null) {
          if (seen.has(key)) { changed = true; continue; }
          seen.add(key);
        }
        result.push(mapped);
      }
      return { value: changed ? result : value, changed };
    }
    let changed = false;
    const itemParentKey = parentKey === 'samePerson.anchors' ? 'samePerson.anchor' : '';
    const mapped = value.map(item => {
      const next = remapStructuredEntityRefs(item, loserToKeeper, itemParentKey);
      if (next.changed) changed = true;
      return next.value;
    });
    if (!changed) return { value, changed: false };
    if (parentKey === 'actorRoles') {
      return { value: dedupeActorRolesArray(mapped), changed: true };
    }
    return { value: mapped, changed: true };
  }
  if (!isPlainObject(value)) return { value, changed: false };

  let changed = false;
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    if (ENTITY_ID_KEYS.has(key) && typeof child === 'string') {
      const next = loserToKeeper.get(child) ?? child;
      if (next !== child) changed = true;
      output[key] = next;
      continue;
    }
    if ((parentKey === 'samePerson' || parentKey === 'samePerson.anchor') && key === 'person' && typeof child === 'string') {
      const next = loserToKeeper.get(child) ?? child;
      if (next !== child) changed = true;
      output[key] = next;
      continue;
    }
    if (ACTOR_KEY_KEYS.has(key) && typeof child === 'string') {
      const next = remapActorKey(child, loserToKeeper);
      if (next !== child) changed = true;
      output[key] = next;
      continue;
    }
    if (key === 'key' && typeof child === 'string'
      && (NESTED_ACTOR_PARENTS.has(parentKey) || ['other', 'shared'].includes(value.role))) {
      const next = remapActorKey(child, loserToKeeper);
      if (next !== child) changed = true;
      output[key] = next;
      continue;
    }
    const childParentKey = parentKey === 'samePerson' && key === 'anchors' ? 'samePerson.anchors' : key;
    const next = remapStructuredEntityRefs(child, loserToKeeper, childParentKey);
    if (next.changed) changed = true;
    output[key] = next.value;
  }
  return { value: changed ? output : value, changed };
}

export function remapSharesEntityMetadata(metadata, loserToKeeper) {
  if (!Array.isArray(metadata?.entities)) return { metadata, changed: false };
  let changed = false;
  const byId = new Map();
  for (const item of metadata.entities) {
    if (!isPlainObject(item)) continue;
    const nextId = typeof item.entityId === 'string' && loserToKeeper.has(item.entityId)
      ? loserToKeeper.get(item.entityId)
      : item.entityId;
    if (nextId !== item.entityId) changed = true;
    if (!byId.has(nextId)) {
      byId.set(nextId, nextId === item.entityId ? item : { ...item, entityId: nextId });
    } else {
      changed = true;
    }
  }
  if (!changed) return { metadata, changed: false };
  const entities = [...byId.values()].sort((left, right) =>
    Buffer.compare(Buffer.from(String(left.entityId || '')), Buffer.from(String(right.entityId || ''))));
  return { metadata: { ...metadata, entities }, changed: true };
}
