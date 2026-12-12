import { createHash } from 'node:crypto';
import { isPersonReference } from '@suzu-memory/core';

const clean = value => String(value ?? '').trim();
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const ENTITY_FIELDS = new Set(['ref', 'kind', 'name', 'aliases', 'evidence']);
const englishPossessivePrefix = /^(?:(?:my|your|his|her|its|our|their|the|a|an)|.+?(?:'s|s'))\s+/u;
const chinesePossessivePrefix = /^(?:我家的?|我们的?|咱们的?|我的?|你的?|您的?|他的?|她的?|他们的?|她们的?|.+?的)/u;

export function stripPossessivePrefix(labelKey) {
  const stripped = labelKey.replace(englishPossessivePrefix, '').replace(chinesePossessivePrefix, '').trim();
  return stripped || labelKey;
}

export function decodeExtractionEntities(entities) {
  if (!Array.isArray(entities)) return entities;
  return entities.map(entity => {
    if (!entity || typeof entity !== 'object' || Array.isArray(entity)) return entity;
    const decoded = Object.fromEntries(Object.entries(entity)
      .filter(([field, value]) => ENTITY_FIELDS.has(field) && (field !== 'evidence' || value != null)));
    if (decoded.aliases === null) {
      decoded.aliases = [];
    } else if (Array.isArray(decoded.aliases)) {
      decoded.aliases = decoded.aliases.flatMap(alias => {
        if (alias == null) return [];
        if (typeof alias !== 'string') return [alias];
        const trimmed = clean(alias);
        return trimmed ? [trimmed] : [];
      });
    }
    return decoded;
  });
}

export function deriveStateLabel(title, content, maxLength = 80) {
  const trimmedTitle = clean(title);
  if (trimmedTitle) return trimmedTitle;
  const trimmedContent = clean(content);
  if (!trimmedContent) return '';
  const chars = [...trimmedContent];
  if (chars.length <= maxLength) return trimmedContent;
  let truncated = chars.slice(0, maxLength).join('');
  const lastOpen = truncated.lastIndexOf('⟦');
  if (lastOpen >= 0 && truncated[lastOpen - 1] !== '\\' && truncated.indexOf('⟧', lastOpen) < 0) {
    const before = truncated.slice(0, lastOpen).trim();
    if (before) truncated = before;
  }
  return truncated.trim();
}

export function stripKnownPersonEntityRefs(draft, personModel, byRef) {
  if (!Array.isArray(draft.entityRefs) || !personModel || !draft.entityRefs.some(isPersonReference)) {
    return draft.entityRefs;
  }
  const evidence = Array.isArray(draft.sourceRefs) && byRef
    ? draft.sourceRefs.map(ref => byRef.get(ref)).filter(Boolean)
    : [];
  let scopeCodec = null;
  if (evidence.length) {
    try { scopeCodec = personModel.scope(draft, evidence); } catch { scopeCodec = null; }
  }
  const isKnownPersonRef = ref => {
    if (!isPersonReference(ref)) return false;
    if (scopeCodec) {
      try { return Boolean(scopeCodec.decodeEntity(ref)); } catch { return false; }
    }
    return Boolean(personModel.entityId(ref));
  };
  const seen = new Set();
  return draft.entityRefs.filter(ref => {
    if (isKnownPersonRef(ref)) return false;
    if (typeof ref === 'string') {
      if (seen.has(ref)) return false;
      seen.add(ref);
    }
    return true;
  });
}

export function extractionEntityScope(messages = []) {
  return createHash('sha256').update(JSON.stringify(messages.map(message => message.id || message.memoryRef))).digest('hex').slice(0, 24);
}

function textEntityReferences(value) {
  if (typeof value === 'string') {
    const refs = [];
    for (let cursor = 0; cursor < value.length;) {
      const char = value[cursor];
      if (char === '\\' && (value[cursor + 1] === '\\' || value[cursor + 1] === '⟦' || value[cursor + 1] === '⟧')) {
        cursor += 2;
        continue;
      }
      if (char === '⟦' && value[cursor + 1] === 'E' && value[cursor + 2] >= '1' && value[cursor + 2] <= '9') {
        let end = cursor + 3;
        while (value[end] >= '0' && value[end] <= '9') end++;
        if (value[end] === '⟧') {
          refs.push(value.slice(cursor + 1, end));
          cursor = end + 1;
          continue;
        }
      }
      cursor++;
    }
    return refs;
  }
  if (value && typeof value === 'object') {
    const spans = Array.isArray(value.personSpans)
      ? value.personSpans.map(span => typeof span?.entity_id === 'string' && span.entity_id.startsWith('extraction-declaration:')
        ? span.entity_id.slice('extraction-declaration:'.length) : '') : [];
    return value.draftWire ? spans : [...spans, ...textEntityReferences(value.text)];
  }
  return [];
}

export function extractionEntityReferences(candidate) {
  const target = candidate?.target ?? candidate?.classification?.target;
  const judgment = target?.judgment;
  const samePerson = judgment?.samePerson;
  return [...new Set([
    ...(Array.isArray(candidate?.entityRefs) ? candidate.entityRefs : []), candidate?.subject?.ref,
    ...(Array.isArray(candidate?.actors) ? candidate.actors.map(actor => actor?.person?.ref) : []),
    target?.ref,
    ...(isPlainObject(target) ? Object.values(target).map(value => value?.ref) : []),
    samePerson?.person?.ref, ...(Array.isArray(samePerson?.anchors) ? samePerson.anchors.map(anchor => anchor?.person?.ref) : []),
    ...textEntityReferences(candidate?.title),
    ...textEntityReferences(candidate?.content),
    ...textEntityReferences(candidate?.label),
    ...textEntityReferences(candidate?.classification?.label),
    ...textEntityReferences(candidate?.key),
    ...textEntityReferences(candidate?.classification?.key),
    ...textEntityReferences(candidate?.subject?.name),
    ...(Array.isArray(candidate?.actors) ? candidate.actors.flatMap(actor => textEntityReferences(actor?.person?.name)) : []),
    ...textEntityReferences(target?.name),
    ...textEntityReferences(target?.world),
    ...(isPlainObject(target) ? Object.values(target).flatMap(value => [...textEntityReferences(value?.name), ...textEntityReferences(value?.world)]) : []),
    ...textEntityReferences(samePerson?.person?.name),
    ...(Array.isArray(samePerson?.anchors) ? samePerson.anchors.flatMap(anchor => textEntityReferences(anchor?.person?.name)) : []),
    ...textEntityReferences(judgment?.value),
    ...textEntityReferences(judgment?.scope),
  ].filter(ref => typeof ref === 'string' && /^E[1-9][0-9]*$/u.test(ref)))];
}

export function extractionEntityDeclarationsFor(memories, entities, boundRefs) {
  if (entities == null) return [];
  const refs = new Set(memories.flatMap(extractionEntityReferences));
  if (!refs.size) return [];
  if (!Array.isArray(entities)) return entities;
  const byRef = new Map(entities.filter(entity => entity?.ref).map(entity => [entity.ref, entity]));
  for (const ref of refs) {
    const entity = byRef.get(ref);
    if (!entity) continue;
    for (const nested of [...textEntityReferences(entity.name), ...(Array.isArray(entity.aliases) ? entity.aliases.flatMap(textEntityReferences) : [])]) {
      refs.add(nested);
    }
  }
  return entities.filter(entity => refs.has(entity?.ref) && !boundRefs?.has(entity.ref));
}
