import { createHash } from 'node:crypto';
const clean = value => String(value ?? '').trim();
export const extractionParticipantNameKey = value => clean(value).normalize('NFKC').toLowerCase().replace(/’/gu, "'");

export function scanExtractionWireReferences(value) {
  if (typeof value !== 'string' || !value.includes('⟦')) return [];
  const refs = [];
  for (let cursor = 0; cursor < value.length;) {
    const char = value[cursor];
    if (char === '\\' && (value[cursor + 1] === '\\' || value[cursor + 1] === '⟦' || value[cursor + 1] === '⟧')) {
      cursor += 2;
      continue;
    }
    const prefix = value[cursor + 1];
    if (char === '⟦' && (prefix === 'P' || prefix === 'E') && value[cursor + 2] >= '0' && value[cursor + 2] <= '9') {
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

/** Host identities, not conversational guesses. Product inputs never add an
 * absent primary user; legacy two-party inputs retain their declared actors. */
export function collectExtractionActors(messages, identity = {}) {
  const records = new Map();
  const product = messages.some(message => message.eventSource);
  const ownerId = clean(identity.companionId || identity.agentId
    || messages.find(message => message.eventSource)?.eventSource.recipientAgentId || (!product ? 'agent' : ''));
  function add(actorRole, actorKey, name, aliases = []) {
    if (!actorKey || !['user', 'agent', 'other'].includes(actorRole)) return;
    const key = `${actorRole}\u001f${actorKey}`;
    const record = records.get(key) || { actorRole, actorKey, name: '', aliases: [] };
    if (!record.name) record.name = clean(name);
    record.aliases = [...new Set([...record.aliases, clean(name), ...aliases.map(clean)].filter(Boolean))];
    records.set(key, record);
  }
  add('agent', ownerId, identity.companionName || identity.memoryOwner);
  for (const message of messages) {
    if (message.eventSource) {
      const source = message.eventSource;
      for (const actor of [source.sender, ...(source.topology?.participants || [])]) {
        const role = actor.kind === 'agent' && actor.id === ownerId ? 'agent'
          : actor.kind === 'local-user' && actor.id === identity.primaryUserId ? 'user'
            : ['system', 'world', 'unknown'].includes(actor.kind) ? '' : 'other';
        const configuredName = role === 'agent' ? identity.companionName : role === 'user' ? identity.primaryUserName : '';
        add(role, actor.id, actor.name || configuredName, [configuredName]);
      }
    } else {
      const role = message.role === 'assistant' ? 'agent' : message.role === 'user' ? 'user' : '';
      add(role, role === 'agent' ? ownerId : clean(identity.primaryUserId ?? 'user'),
        message.speaker || (role === 'agent' ? identity.companionName : identity.primaryUserName));
    }
  }
  if (!product) {
    add('agent', ownerId, identity.companionName);
    add('user', clean(identity.primaryUserId), identity.primaryUserName);
  }
  return [...records.values()].map(participant => ({ ...participant, name: participant.name || '未命名人物' }));
}

export function resolveExtractionParticipant(name, participants = []) {
  const selected = extractionParticipantNameKey(name);
  if (!selected) return { status: 'unknown' };
  const matches = participants.filter(participant => [participant.name, ...(participant.aliases || [])]
    .some(alias => extractionParticipantNameKey(alias) === selected));
  return matches.length === 1 ? { status: 'known', participant: matches[0] }
    : { status: matches.length ? 'ambiguous' : 'unknown', matches };
}

export function resolveExtractionSpeaker(message, participants) {
  const actorKey = message.eventSource?.sender.id || message.speakerIdentity?.actorKey;
  const matches = actorKey ? participants.filter(participant => participant.actorKey === actorKey)
    : participants.filter(participant => participant.actorRole === (message.role === 'assistant' ? 'agent' : 'user')
      && (!message.speaker || [participant.name, ...participant.aliases].includes(message.speaker)));
  return matches.length === 1 ? matches[0]
    : matches.find(participant => participant.actorRole === message.speakerIdentity?.actorRole);
}

/** Resolve only an unbound reference. Fixed keys are checked against the
 * captured host identities; display names cannot override them. */
export function resolveExtractionActor({ ref, role, key, name, status }, identity = {}) {
  const participants = identity.participants || [];
  if (ref) {
    if (!identity.personModel) throw new RangeError(identity.promptLanguage === 'en'
      ? 'Unknown person reference. Use this request’s people table.' : '未知人物引用。请使用该请求的 people 表。');
    return identity.personModel.actor(ref);
  }
  let resolvedName = clean(name);
  const wireRefs = scanExtractionWireReferences(resolvedName);
  if (wireRefs.length) {
    if (!identity.personModel?.decodeReadableText || wireRefs.some(token => !token.startsWith('P'))) {
      throw new RangeError(identity.promptLanguage === 'en'
        ? `Unresolved placeholder in person name: ⟦${wireRefs[0]}⟧.`
        : `人物名称包含无法解码的占位符：⟦${wireRefs[0]}⟧。`);
    }
    resolvedName = clean(identity.personModel.decodeReadableText(resolvedName).text);
    if (!resolvedName || scanExtractionWireReferences(resolvedName).length) {
      throw new RangeError(identity.promptLanguage === 'en'
        ? `Unresolved placeholder in person name: ⟦${wireRefs[0]}⟧.`
        : `人物名称包含无法解码的占位符：⟦${wireRefs[0]}⟧。`);
    }
  }
  if (role === 'world' || role === 'unknown') return { role, key: '', name: resolvedName, status: 'scope' };
  if (role === 'shared') return { role, key: clean(key) || (!identity.eventSourceIdentity && identity.primaryUserId
    ? `shared:${identity.companionId || identity.agentId}:${identity.primaryUserId}` : ''), name: resolvedName, status: 'scope' };
  if (clean(key)) {
    const known = participants.find(person => person.actorRole === role && person.actorKey === key);
    const provisional = role === 'other' && (/^(?:unresolved-person-|entity:)/u.test(key));
    if (identity.eventSourceIdentity && !known && !provisional) return { role, key: '', name: resolvedName, status: 'conflict' };
    return { role, key: clean(key), name: resolvedName || known?.name || '', status: status || 'bound' };
  }
  if (status === 'entity') return { role: role || 'other', key: '', name: resolvedName, status };
  if (status === 'ambiguous' || status === 'conflict') return { role: role || 'other', key: '', name: resolvedName, status };
  if (status !== 'unresolved') {
    const resolved = resolveExtractionParticipant(resolvedName, participants);
    if (resolved.status === 'known') {
      const person = resolved.participant;
      return role && role !== person.actorRole
        ? { role, key: '', name: resolvedName, status: 'conflict' }
        : { role: person.actorRole, key: person.actorKey, name: resolvedName || person.name, status: 'bound' };
    }
    if (resolved.status === 'ambiguous') return { role: role || 'other', key: '', name: resolvedName, status: 'ambiguous' };
  }
  const selectedRole = role || 'other';
  if (!identity.eventSourceIdentity && ['user', 'agent'].includes(selectedRole)) {
    return { role: selectedRole, key: clean(selectedRole === 'user' ? identity.primaryUserId ?? 'user' : identity.companionId || identity.agentId), name: resolvedName, status: 'bound' };
  }
  const actorKey = selectedRole === 'other' && resolvedName && identity.unresolvedActorScope
    ? 'unresolved-person-' + createHash('sha256').update([identity.agentId, identity.unresolvedActorScope, extractionParticipantNameKey(resolvedName)].map(clean).join('\u001f')).digest('hex').slice(0, 24) : '';
  return { role: selectedRole, key: actorKey, name: resolvedName, status: 'unresolved' };
}
