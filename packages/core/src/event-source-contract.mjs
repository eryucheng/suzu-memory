import { createHash } from 'node:crypto';

export const EVENT_SOURCE_VERSION = 1;
export const EVENT_SOURCE_PROTOCOL_VERSION = 2;
export function eventSourceError(code, message) { return Object.assign(new Error(message), { code }); }
export function sourceSnapshot(value) {
  if (value === null || ['string', 'boolean'].includes(typeof value)) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return Object.freeze(value.map(sourceSnapshot));
  if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.freeze(Object.fromEntries(Object.keys(value).sort().map(key => [key, sourceSnapshot(value[key])])));
  }
  throw eventSourceError('EVENT_SOURCE_INVALID', 'Event source materials must be lossless JSON.');
}
export const sourceHash = value => createHash('sha256').update(JSON.stringify(sourceSnapshot(value))).digest('hex');
const required = (value, name) => {
  if (typeof value !== 'string' || !value.trim()) throw eventSourceError('EVENT_SOURCE_INVALID', `${name} is required.`);
  return value;
};
const sequence = (value, name) => {
  if (!Number.isSafeInteger(value) || value < 0) throw eventSourceError('EVENT_SOURCE_INVALID', `${name} must be a nonnegative integer.`);
  return value;
};
export function normalizeEventSourceScope(value, agentId) {
  const input = sourceSnapshot(value);
  if (!input || Array.isArray(input) || typeof input !== 'object') throw eventSourceError('EVENT_SOURCE_INVALID', 'Source scope must be an object.');
  if (input.agentId !== agentId) throw eventSourceError('EVENT_SOURCE_AGENT_CONFLICT', 'Source scope belongs to another Agent.');
  required(input.owner, 'owner');
  if (input.version===2) {
    for (const key of ['agentGeneration','experienceUpperBound','globalEventUpperBound','clearedThroughExperienceSequence','contentRevision']) sequence(input[key],key);
    if (!input.agentGeneration || input.clearedThroughExperienceSequence>input.experienceUpperBound) throw eventSourceError('EVENT_SOURCE_INVALID','Experience source bounds are inconsistent.');
    return sourceSnapshot({ version: 2,owner: input.owner,agentId,agentGeneration: input.agentGeneration,experienceUpperBound: input.experienceUpperBound,
      globalEventUpperBound: input.globalEventUpperBound,clearedThroughExperienceSequence: input.clearedThroughExperienceSequence,contentRevision: input.contentRevision });
  }
  sequence(input.eventUpperBound, 'eventUpperBound');
  if (!Array.isArray(input.clears)) throw eventSourceError('EVENT_SOURCE_INVALID', 'clears must be an array.');
  const clears = new Map();
  for (const clear of input.clears) {
    required(clear.spaceId, 'clear.spaceId'); sequence(clear.throughSequence, 'clear.throughSequence');
    clears.set(clear.spaceId, Math.max(clears.get(clear.spaceId) || 0, clear.throughSequence));
  }
  return sourceSnapshot({ owner: input.owner, agentId, eventUpperBound: input.eventUpperBound,
    clears: [...clears].sort(([a], [b]) => a.localeCompare(b)).map(([spaceId, throughSequence]) => ({ spaceId, throughSequence })) });
}
export function normalizeEventSourceWithDiagnostics(value, agentId, { primaryUserId = '' } = {}) {
  const input = sourceSnapshot(value);
  if (!input || Array.isArray(input) || typeof input !== 'object') throw eventSourceError('EVENT_SOURCE_INVALID', 'Event source must be an object.');
  if (![EVENT_SOURCE_VERSION,2].includes(input.version) || input.recipientAgentId !== agentId) {
    throw eventSourceError('EVENT_SOURCE_AGENT_CONFLICT', 'The Event must explicitly name this receiving Agent.');
  }
  for (const key of ['owner', 'eventId', 'spaceId', 'eventType']) required(input[key], key);
  if (input.version===2) {
    sequence(input.agentGeneration,'agentGeneration');
    required(input.experienceRef?.experienceId,'experienceRef.experienceId');
    sequence(input.experienceRef?.experienceSequence,'experienceRef.experienceSequence'); sequence(input.experienceRef?.itemIndex,'experienceRef.itemIndex');
    if (!input.agentGeneration || !input.experienceRef.experienceSequence || input.experienceRef.sourceEventId!==input.eventId) {
      throw eventSourceError('EVENT_SOURCE_INVALID','Experience provenance must identify the actual retained source.');
    }
  }
  sequence(input.commitSequence, 'commitSequence');
  if (input.observation !== undefined) {
    required(input.observation.eventId, 'observation.eventId');
    sequence(input.observation.commitSequence, 'observation.commitSequence');
    if (input.observation.commitSequence < input.commitSequence) throw eventSourceError('EVENT_SOURCE_INVALID', 'Observation cannot precede its source Event.');
  }
  if (input.commitSequence === 0) throw eventSourceError('EVENT_SOURCE_INVALID', 'Committed Events start at sequence 1.');
  required(input.sender?.kind, 'sender.kind'); required(input.sender?.id, 'sender.id');
  if (input.recipientAgentIds !== undefined && (!Array.isArray(input.recipientAgentIds) || !input.recipientAgentIds.includes(agentId))) {
    throw eventSourceError('EVENT_SOURCE_AGENT_CONFLICT', 'The Event recipient set must contain this Agent.');
  }
  for (const id of input.recipientAgentIds || []) required(id, 'recipientAgentIds item');
  if (input.topology?.participants !== undefined && !Array.isArray(input.topology.participants)) {
    throw eventSourceError('EVENT_SOURCE_TOPOLOGY_INVALID', 'Topology participants must be explicit identities.');
  }
  const declaredTemporary = new Map();
  for (const participant of input.topology?.participants || []) {
    required(participant.id, 'participant.id'); required(participant.kind, 'participant.kind');
    if (participant.temporary !== undefined && typeof participant.temporary !== 'boolean') {
      throw eventSourceError('EVENT_SOURCE_TOPOLOGY_INVALID', 'Participant temporary status must be a boolean.');
    }
    const key = `${participant.kind}\u001f${participant.id}`;
    const isTemporary = participant.temporary === true;
    if (declaredTemporary.has(key) && declaredTemporary.get(key) !== isTemporary) {
      throw eventSourceError('EVENT_SOURCE_TOPOLOGY_INVALID', 'Topology participants cannot declare conflicting temporary flags for the same identity.');
    }
    declaredTemporary.set(key, isTemporary);
  }
  if (!['direct-user-agent-dm', 'space'].includes(input.topology?.kind)) {
    throw eventSourceError('EVENT_SOURCE_TOPOLOGY_REQUIRED', 'The product must declare the actual Event topology.');
  }
  if (input.topology.kind === 'direct-user-agent-dm') {
    const members = input.topology.participants;
    if (!Array.isArray(members) || members.length !== 2
      || members.filter(member => member.kind === 'agent' && member.id === agentId).length !== 1
      || members.filter(member => member.kind === 'local-user').length !== 1
      || !members.some(member => member.kind === input.sender.kind && member.id === input.sender.id)) {
      throw eventSourceError('EVENT_SOURCE_TOPOLOGY_INVALID', 'Direct topology must prove the actual two participants and sender.');
    }
  }
  const fixedPrimaryUserId = typeof primaryUserId === 'string' ? primaryUserId.trim() : '';
  const warnings = [];
  const warningKeys = new Set();
  let modifiedParticipants = false;
  const normalizedParticipants = Array.isArray(input.topology.participants)
    ? input.topology.participants.map(participant => {
      if (participant.temporary === undefined) return participant;
      if (participant.temporary === false) {
        modifiedParticipants = true;
        const { temporary: _temporary, ...rest } = participant;
        return rest;
      }
      let reason = '';
      if (participant.kind === 'agent' && participant.id === agentId) {
        reason = 'recipient-agent-cannot-be-temporary';
      } else if (fixedPrimaryUserId && participant.kind === 'local-user' && participant.id === fixedPrimaryUserId) {
        reason = 'primary-user-cannot-be-temporary';
      }
      if (!reason) return participant;
      modifiedParticipants = true;
      const warnKey = `${input.eventId}\u001f${participant.kind}\u001f${participant.id}\u001f${reason}`;
      if (!warningKeys.has(warnKey)) {
        warningKeys.add(warnKey);
        warnings.push({
          code: 'EVENT_SOURCE_TEMPORARY_NORMALIZED',
          eventId: input.eventId,
          participantKind: participant.kind,
          participantId: participant.id,
          reason,
        });
      }
      const { temporary: _temporary, ...rest } = participant;
      return rest;
    })
    : input.topology.participants;
  const source = modifiedParticipants
    ? sourceSnapshot({
      ...input,
      topology: {
        ...input.topology,
        participants: normalizedParticipants,
      },
    })
    : input;
  return { source, warnings };
}
export function normalizeEventSource(value, agentId, options) {
  return normalizeEventSourceWithDiagnostics(value, agentId, options).source;
}

function participantMatchesActor(participant, actorRole, actorKey, recipientAgentId = '') {
  if (!participant || participant.id !== actorKey) return false;
  if (!actorRole) return true;
  if (actorRole === 'agent' || actorRole === 'companion') return participant.kind === 'agent';
  if (actorRole === 'user') return participant.kind === 'local-user';
  if (actorRole === 'other') {
    if (['system', 'world', 'unknown'].includes(participant.kind)) return false;
    if (recipientAgentId && participant.kind === 'agent' && participant.id === recipientAgentId) return false;
    return true;
  }
  return participant.kind === actorRole;
}

export function eventSourceTemporaryParticipants(eventSource) {
  const participants = eventSource?.topology?.participants;
  return Array.isArray(participants) ? participants.filter(participant => participant?.temporary === true) : [];
}

export function isEventSourceSenderTemporary(eventSource) {
  const sender = eventSource?.sender;
  const participants = eventSource?.topology?.participants;
  if (!sender?.id || !Array.isArray(participants)) return false;
  return participants.some(participant => participant?.temporary === true
    && participant.kind === sender.kind && participant.id === sender.id);
}

export function isEventSourceActorTemporary(eventSource, actorRole, actorKey) {
  const key = typeof actorKey === 'string' ? actorKey.trim() : '';
  const participants = eventSource?.topology?.participants;
  if (!key || !Array.isArray(participants)) return false;
  const recipientAgentId = typeof eventSource.recipientAgentId === 'string' ? eventSource.recipientAgentId : '';
  return participants.some(participant => participant?.temporary === true
    && participantMatchesActor(participant, actorRole, key, recipientAgentId));
}

export function isEventSourceActorPersistent(eventSource, actorRole, actorKey) {
  const key = typeof actorKey === 'string' ? actorKey.trim() : '';
  if (!key || !eventSource || typeof eventSource !== 'object') return false;
  const recipientAgentId = typeof eventSource.recipientAgentId === 'string' ? eventSource.recipientAgentId : '';
  const participants = Array.isArray(eventSource.topology?.participants) ? eventSource.topology.participants : [];
  if (participants.some(participant => !participant?.temporary
    && participantMatchesActor(participant, actorRole, key, recipientAgentId))) {
    return true;
  }
  const sender = eventSource.sender;
  if (sender && participantMatchesActor(sender, actorRole, key, recipientAgentId)) {
    return !isEventSourceSenderTemporary(eventSource);
  }
  return false;
}

export function isActorTemporaryForEventSources(eventSources, actorRole, actorKey) {
  if (!Array.isArray(eventSources) || !eventSources.length) return false;
  if (!eventSources.some(source => isEventSourceActorTemporary(source, actorRole, actorKey))) return false;
  return !eventSources.some(source => isEventSourceActorPersistent(source, actorRole, actorKey));
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/** Bounded indexed batch check for whether an actor role belongs only to temporary event sources. */
export function loadMemoryTemporaryActorChecker(database, agentId, memoryIds) {
  const ids = [...new Set([...(memoryIds || [])].map(id => String(id ?? '').trim()).filter(Boolean))];
  if (!ids.length) return () => false;
  const flagged = database.prepare(`
    WITH requested AS (SELECT value AS memory_id FROM json_each(?))
    SELECT DISTINCT requested.memory_id
    FROM requested
    CROSS JOIN memory_nodes node INDEXED BY memory_nodes_id_agent
      ON node.id = requested.memory_id AND node.agent_id = ?
    LEFT JOIN memory_sources link ON link.memory_id = node.id
    LEFT JOIN source_records source INDEXED BY source_records_id_agent
      ON source.id = link.source_id AND source.agent_id = node.agent_id
    WHERE instr(node.metadata_json, '"temporary"') > 0
       OR instr(source.metadata_json, '"temporary"') > 0
  `).all(JSON.stringify(ids), agentId).map(row => row.memory_id);
  if (!flagged.length) return () => false;
  const rows = database.prepare(`
    WITH requested AS (SELECT value AS memory_id FROM json_each(?))
    SELECT requested.memory_id,
           json_extract(node.metadata_json, '$.eventSource') AS node_event_source,
           source.lifecycle AS source_lifecycle,
           COALESCE(
             json_extract(source.metadata_json, '$.eventSource'),
             json_extract(source.metadata_json, '$.eventMetadata.eventSource')
           ) AS source_event_source
    FROM requested
    CROSS JOIN memory_nodes node INDEXED BY memory_nodes_id_agent
      ON node.id = requested.memory_id AND node.agent_id = ?
    LEFT JOIN memory_sources link ON link.memory_id = node.id
    LEFT JOIN source_records source INDEXED BY source_records_id_agent
      ON source.id = link.source_id AND source.agent_id = node.agent_id
  `).all(JSON.stringify(flagged), agentId);
  const byMemory = new Map();
  for (const row of rows) {
    let entry = byMemory.get(row.memory_id);
    if (!entry) {
      entry = { nodeSource: parseJsonSafe(row.node_event_source), activeSources: [], allSources: [] };
      byMemory.set(row.memory_id, entry);
    }
    const sourceEvent = parseJsonSafe(row.source_event_source);
    if (sourceEvent) {
      entry.allSources.push(sourceEvent);
      if (row.source_lifecycle === 'active') entry.activeSources.push(sourceEvent);
    }
  }
  const resolved = new Map();
  for (const [memoryId, entry] of byMemory) {
    const list = entry.activeSources.length ? [...entry.activeSources] : [...entry.allSources];
    if (entry.nodeSource) list.push(entry.nodeSource);
    resolved.set(memoryId, list);
  }
  return (memoryId, actorRole, actorKey) => {
    const sources = resolved.get(memoryId);
    return sources ? isActorTemporaryForEventSources(sources, actorRole, actorKey) : false;
  };
}
export function eventSourceEligible(source, scope) {
  try { normalizeEventSource(source, scope.agentId); } catch { return false; }
  if (scope.version===2) return source.version===2 && source.owner===scope.owner && source.recipientAgentId===scope.agentId
    && source.agentGeneration===scope.agentGeneration && source.experienceRef.experienceSequence>scope.clearedThroughExperienceSequence
    && source.experienceRef.experienceSequence<=scope.experienceUpperBound && source.commitSequence<=scope.globalEventUpperBound
    && (!source.observation || source.observation.commitSequence<=scope.globalEventUpperBound);
  return source?.version === EVENT_SOURCE_VERSION && source.owner === scope.owner
    && source.recipientAgentId === scope.agentId && Number.isSafeInteger(source.commitSequence)
    && source.commitSequence <= scope.eventUpperBound
    && (!source.observation || source.observation.commitSequence <= scope.eventUpperBound)
    && !scope.clears.some(clear => clear.spaceId === source.spaceId && source.commitSequence <= clear.throughSequence);
}
/** Eligibility for one stored input; shared by indexed input reads and provenance views. */
export function eventSourceInputEligible(input, scope) {
  return input.protocol_version === 2 && input.lifecycle === 'active' && !input.metadata?.eventSourceErased
    && input.metadata?.eventSource?.eventType === input.event_type
    && input.metadata?.eventSource?.sender?.id === input.actor_key
    && eventSourceEligible(input.metadata?.eventSource, scope);
}

export const eventSourceOf = row => row?.metadata?.eventSource || row?.metadata?.eventMetadata?.eventSource;

export const INPUT_EVENTS_SOURCE_ORDER_V2_INDEX = 'memory_input_events_source_order_v2';
export const INPUT_EVENTS_SOURCE_ORDER_V1_INDEX = 'memory_input_events_source_order_v1';

export const CREATE_INPUT_EVENTS_SOURCE_ORDER_V2_INDEX = `
  CREATE INDEX IF NOT EXISTS ${INPUT_EVENTS_SOURCE_ORDER_V2_INDEX}
  ON memory_input_events (
    agent_id,
    status,
    json_extract(metadata_json, '$.eventSource.owner'),
    json_extract(metadata_json, '$.eventSource.agentGeneration'),
    json_extract(metadata_json, '$.eventSource.experienceRef.experienceSequence'),
    json_extract(metadata_json, '$.eventSource.experienceRef.itemIndex'),
    json_extract(metadata_json, '$.eventSource.commitSequence'),
    COALESCE(json_extract(metadata_json, '$.suzuMemoryFragment.index'), 0),
    external_id
  )
  WHERE lifecycle = 'active'
    AND protocol_version = 2
    AND json_extract(metadata_json, '$.eventSource.version') = 2
`;

export const CREATE_INPUT_EVENTS_SOURCE_ORDER_V1_INDEX = `
  CREATE INDEX IF NOT EXISTS ${INPUT_EVENTS_SOURCE_ORDER_V1_INDEX}
  ON memory_input_events (
    agent_id,
    status,
    json_extract(metadata_json, '$.eventSource.owner'),
    COALESCE(json_extract(metadata_json, '$.eventSource.observation.commitSequence'), json_extract(metadata_json, '$.eventSource.commitSequence')),
    json_extract(metadata_json, '$.eventSource.commitSequence'),
    COALESCE(json_extract(metadata_json, '$.suzuMemoryFragment.index'), 0),
    external_id
  )
  WHERE lifecycle = 'active'
    AND protocol_version = 2
    AND json_extract(metadata_json, '$.eventSource.version') = 1
`;

export function eventSourceCoordinate(row) {
  const source = row?.commitSequence ? row : eventSourceOf(row);
  if (!source || typeof source !== 'object') return null;
  const version = Number(source.version);
  const owner = typeof source.owner === 'string' ? source.owner.trim() : '';
  const commitSequence = source.commitSequence;
  if (!owner || !Number.isSafeInteger(commitSequence) || commitSequence < 1) return null;
  const observationSequence = Number.isSafeInteger(source.observation?.commitSequence) && source.observation.commitSequence >= commitSequence
    ? source.observation.commitSequence : null;
  const fragmentIndex = Number.isSafeInteger(row?.metadata?.suzuMemoryFragment?.index) ? row.metadata.suzuMemoryFragment.index : 0;
  const externalId = String(row?.external_id ?? row?.externalId ?? source.eventId ?? '');
  if (version === 2) {
    const agentGeneration = source.agentGeneration;
    const recipientAgentId = typeof source.recipientAgentId === 'string' ? source.recipientAgentId.trim() : '';
    const experienceSequence = source.experienceRef?.experienceSequence;
    const itemIndex = source.experienceRef?.itemIndex;
    if (!recipientAgentId || !Number.isSafeInteger(agentGeneration) || agentGeneration < 1
      || !Number.isSafeInteger(experienceSequence) || experienceSequence < 1
      || !Number.isSafeInteger(itemIndex) || itemIndex < 0) return null;
    return {
      version: 2,
      domain: owner,
      recipientAgentId,
      agentGeneration,
      domainKey: `v2\u001f${owner}\u001f${recipientAgentId}\u001f${agentGeneration}`,
      experienceSequence,
      itemIndex,
      commitSequence,
      observationSequence,
      effectiveCommitSequence: observationSequence ?? commitSequence,
      fragmentIndex,
      externalId,
    };
  }
  if (version === EVENT_SOURCE_VERSION) {
    return {
      version: 1,
      domain: owner,
      recipientAgentId: typeof source.recipientAgentId === 'string' ? source.recipientAgentId.trim() : '',
      agentGeneration: null,
      domainKey: `v1\u001f${owner}`,
      experienceSequence: null,
      itemIndex: 0,
      commitSequence,
      observationSequence,
      effectiveCommitSequence: observationSequence ?? commitSequence,
      fragmentIndex,
      externalId,
    };
  }
  return null;
}

export function compareEventSourceCoordinates(left, right) {
  if (!left && !right) return 0;
  if (!left) return 1;
  if (!right) return -1;
  if (left.version === 2 && right.version === 2) {
    return (left.experienceSequence - right.experienceSequence)
      || (left.itemIndex - right.itemIndex)
      || (left.commitSequence - right.commitSequence)
      || (left.fragmentIndex - right.fragmentIndex)
      || left.externalId.localeCompare(right.externalId);
  }
  return (left.effectiveCommitSequence - right.effectiveCommitSequence)
    || (left.commitSequence - right.commitSequence)
    || (left.fragmentIndex - right.fragmentIndex)
    || left.externalId.localeCompare(right.externalId);
}

export function aggregateComparableSourceOrder(sources) {
  if (!Array.isArray(sources) || !sources.length) return null;
  const coordinates = sources.map(eventSourceCoordinate);
  if (coordinates.some(item => !item)) return null;
  const first = coordinates[0];
  if (coordinates.some(item => item.domainKey !== first.domainKey)) return null;
  const commits = coordinates.map(item => item.commitSequence);
  const observations = coordinates.map(item => item.observationSequence).filter(value => value !== null);
  const experiences = coordinates.map(item => item.experienceSequence).filter(value => value !== null);
  return {
    domain: first.domain,
    version: first.version,
    agentGeneration: first.agentGeneration,
    commitSequence: { min: Math.min(...commits), max: Math.max(...commits) },
    observationSequence: observations.length ? { min: Math.min(...observations), max: Math.max(...observations) } : null,
    experienceSequence: experiences.length ? { min: Math.min(...experiences), max: Math.max(...experiences) } : null,
  };
}

function compareSequenceRange(left, right) {
  if (!left || !right) return 0;
  if (left.max < right.min) return -1;
  if (left.min > right.max) return 1;
  return 0;
}

export function compareSourceOrders(left, right) {
  if (!left || !right) return null;
  if (left.version !== right.version || left.domain !== right.domain || left.agentGeneration !== right.agentGeneration) return null;
  const commitDir = compareSequenceRange(left.commitSequence, right.commitSequence);
  const secondaryLeft = left.version === 2 ? left.experienceSequence : (left.observationSequence || left.commitSequence);
  const secondaryRight = right.version === 2 ? right.experienceSequence : (right.observationSequence || right.commitSequence);
  const secondaryDir = compareSequenceRange(secondaryLeft, secondaryRight);
  if (commitDir !== 0 && secondaryDir !== 0 && commitDir !== secondaryDir) return 'conflict';
  return secondaryDir || commitDir;
}
