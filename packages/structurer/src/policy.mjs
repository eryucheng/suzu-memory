import { DEFAULT_MEMORY_TIME_ZONE, MEMORY_ACTOR_ROLES, SUBJECT_ROLES, deriveEpisodeBoundary, memoryWorldsCompatible, OrganizationCandidateError } from '@suzu-memory/core';

const INDIVIDUAL_SUBJECT_ROLES = new Set(['user', 'agent', 'other']);

function clean(value) {
  return String(value ?? "").trim();
}

export { deriveEpisodeBoundary };

export function deriveStructureSubjectAndActors(members, explicit = {}) {
  let subjectRole = clean(explicit.subjectRole);
  let subjectKey = clean(explicit.subjectKey);
  if (!subjectRole) {
    const validSubjects = new Map();
    for (const member of members) {
      const role = clean(member?.subjectRole);
      const key = clean(member?.subjectKey);
      if (!role || role === 'unknown' || !SUBJECT_ROLES.includes(role)) continue;
      if (role !== 'world' && !key) continue;
      const normalizedKey = role === 'world' ? '' : key;
      validSubjects.set(`${role}\u001f${normalizedKey}`, { subjectRole: role, subjectKey: normalizedKey });
    }
    const uniqueSubjects = [...validSubjects.values()];
    if (!uniqueSubjects.length) {
      subjectRole = 'unknown';
      subjectKey = '';
    } else if (uniqueSubjects.length === 1) {
      ({ subjectRole, subjectKey } = uniqueSubjects[0]);
    } else {
      const individuals = new Map();
      const addIndividual = (actorRole, actorKey) => {
        if (!INDIVIDUAL_SUBJECT_ROLES.has(actorRole) || !actorKey) return;
        individuals.set(`${actorRole}\u001f${actorKey}`, { actorRole, actorKey });
      };
      for (const subject of uniqueSubjects) {
        addIndividual(subject.subjectRole, subject.subjectKey);
      }
      for (const member of members) {
        if (clean(member?.subjectRole) === 'shared') {
          for (const actor of Array.isArray(member.actorRoles) ? member.actorRoles : []) {
            addIndividual(clean(actor?.actorRole ?? actor?.actor_role), clean(actor?.actorKey ?? actor?.actor_key));
          }
        }
      }
      const individualList = [...individuals.values()];
      if (individualList.length >= 2) {
        const encoded = individualList
          .map(actor => `${actor.actorRole}:${encodeURIComponent(actor.actorKey)}`)
          .sort();
        subjectRole = 'shared';
        subjectKey = `shared:${encoded.join('|')}`;
      } else if (individualList.length === 1) {
        subjectRole = individualList[0].actorRole;
        subjectKey = individualList[0].actorKey;
      } else {
        subjectRole = 'world';
        subjectKey = '';
      }
    }
  }

  let actorRoles;
  if (Array.isArray(explicit.actorRoles)) {
    actorRoles = explicit.actorRoles;
  } else {
    const byKey = new Map();
    const upsert = (role, actorRole, actorKey, isPrimary, confidence) => {
      if (!MEMORY_ACTOR_ROLES.includes(role) || !SUBJECT_ROLES.includes(actorRole)) return;
      if (!['world', 'unknown'].includes(actorRole) && !actorKey) return;
      const normalizedKey = ['world', 'unknown'].includes(actorRole) ? '' : actorKey;
      const numericConfidence = Number.isFinite(Number(confidence)) ? Math.min(1, Math.max(0, Number(confidence))) : 1;
      const mapKey = `${role}\u001f${actorRole}\u001f${normalizedKey}`;
      const existing = byKey.get(mapKey);
      if (existing) {
        existing.isPrimary = existing.isPrimary || Boolean(isPrimary);
        existing.confidence = Math.max(existing.confidence, numericConfidence);
      } else {
        byKey.set(mapKey, {
          role,
          actorRole,
          actorKey: normalizedKey,
          isPrimary: Boolean(isPrimary),
          confidence: numericConfidence,
        });
      }
    };

    for (const member of members) {
      for (const actor of Array.isArray(member?.actorRoles) ? member.actorRoles : []) {
        let role = clean(actor?.role);
        const actorRole = clean(actor?.actorRole ?? actor?.actor_role);
        const actorKey = clean(actor?.actorKey ?? actor?.actor_key);
        let isPrimary = Boolean(actor?.isPrimary ?? actor?.is_primary);
        if (role === 'subject' && isPrimary && (actorRole !== subjectRole || actorKey !== subjectKey)) {
          role = 'participant';
          isPrimary = false;
        }
        upsert(role, actorRole, actorKey, isPrimary, actor?.confidence ?? 1);
      }
    }

    if (INDIVIDUAL_SUBJECT_ROLES.has(subjectRole) && subjectKey) {
      const hasPrimarySubject = [...byKey.values()].some(
        actor => actor.role === 'subject' && actor.isPrimary && actor.actorRole === subjectRole && actor.actorKey === subjectKey,
      );
      if (!hasPrimarySubject) {
        upsert('subject', subjectRole, subjectKey, true, 1);
      }
    }

    const existingIndividuals = new Set(
      [...byKey.values()]
        .filter(actor => INDIVIDUAL_SUBJECT_ROLES.has(actor.actorRole) && actor.actorKey)
        .map(actor => `${actor.actorRole}\u001f${actor.actorKey}`),
    );
    for (const member of members) {
      const mRole = clean(member?.subjectRole);
      const mKey = clean(member?.subjectKey);
      if (!INDIVIDUAL_SUBJECT_ROLES.has(mRole) || !mKey) continue;
      if (mRole === subjectRole && mKey === subjectKey) continue;
      if (!existingIndividuals.has(`${mRole}\u001f${mKey}`)) {
        upsert('participant', mRole, mKey, false, member?.confidence ?? 1);
        existingIndividuals.add(`${mRole}\u001f${mKey}`);
      }
    }

    actorRoles = [...byKey.values()].sort((left, right) => (
      left.role.localeCompare(right.role)
      || left.actorRole.localeCompare(right.actorRole)
      || left.actorKey.localeCompare(right.actorKey)
    ));
  }

  return { subjectRole, subjectKey, actorRoles };
}

export function canProposeStructure(snapshot) {
  const memories = snapshot.currentMemories;
  return memories.length >= 2 || snapshot.candidateContainers.some(container =>
    memories.some(memory => !container.memberIds.includes(memory.id)));
}

export function enforceStructureCandidatePolicy(candidate, snapshot, {
  timeZone = DEFAULT_MEMORY_TIME_ZONE,
  requiredTriggerMemoryIds = [],
  requiredHistoricalMemoryIds = [],
  requireRetrospectiveParticipation = false,
  includeTriggerPairs = false,
  requireSummary = true,
} = {}) {
  const currentById = new Map(snapshot.currentMemories.map((memory) => [memory.id, memory]));
  const containerById = new Map(snapshot.candidateContainers.map((memory) => [memory.id, memory]));
  const memberIds = [...new Set(
    (Array.isArray(candidate.memberIds) ? candidate.memberIds : []).map(clean).filter(Boolean),
  )];
  if (!memberIds.length || memberIds.some((id) => !currentById.has(id))) {
    throw new OrganizationCandidateError("Every structure member must come from currentMemories in this bounded snapshot.");
  }
  const scopedMembers = memberIds.map(id => currentById.get(id));
  if (scopedMembers.some(memory => !memoryWorldsCompatible(scopedMembers[0], memory, { allowRealSpaces: true }))) {
    throw new OrganizationCandidateError("Structure members must share their reality and world scope.");
  }
  const operation = clean(candidate.operation);
  const kind = clean(candidate.kind);
  const enforceRetrospectiveParticipation = (value) => {
    if (!requireRetrospectiveParticipation) return value;
    const members = new Set([...value.memberIds, ...(value.expectedTarget?.memberIds || [])]);
    const triggerIds = new Set(
      (Array.isArray(requiredTriggerMemoryIds) ? requiredTriggerMemoryIds : []).map(clean).filter(Boolean),
    );
    const historicalIds = new Set(
      (Array.isArray(requiredHistoricalMemoryIds) ? requiredHistoricalMemoryIds : []).map(clean).filter(Boolean),
    );
    if (!triggerIds.size || (!includeTriggerPairs && !historicalIds.size)) {
      throw new Error("Retrospective structure policy requires trigger and historical partitions.");
    }
    if (![...triggerIds].some((id) => members.has(id))) {
      throw new OrganizationCandidateError("Retrospective structure proposal must include a trigger memory.");
    }
    if (value.operation === "create" && !includeTriggerPairs && ![...historicalIds].some((id) => members.has(id))) {
      throw new OrganizationCandidateError("Retrospective structure creation must include a historical memory.");
    }
    return value;
  };
  if (operation === "attach") {
    const target = containerById.get(clean(candidate.targetMemoryId));
    if (!target || (kind && target.kind !== kind)) {
      throw new OrganizationCandidateError("Attach target must be a matching candidateContainer in this bounded snapshot.");
    }
    if (!memoryWorldsCompatible(target, scopedMembers[0], { allowRealSpaces: true })) throw new OrganizationCandidateError("Structure target is outside its members' world scope.");
    const additions = memberIds.filter(id => !target.memberIds.includes(id));
    if (!additions.length) throw new OrganizationCandidateError('Attach proposal must add at least one new member.', 'MEMORY_STRUCTURE_NO_NEW_MEMBERS');
    if (requireSummary && !clean(candidate.content)) throw new OrganizationCandidateError('Structure attachment requires an updated overall summary.');
    return enforceRetrospectiveParticipation({ ...candidate, kind: target.kind, memberIds: additions,
      expectedTarget: { title: target.title, content: target.content, memberIds: target.memberIds } });
  }
  if (operation !== "create") {
    throw new OrganizationCandidateError("Structure operation must be create or attach.");
  }
  if (clean(candidate.targetMemoryId)) {
    throw new OrganizationCandidateError("Create proposal cannot name a targetMemoryId.");
  }
  if (memberIds.length < 2) {
    throw new OrganizationCandidateError("Create proposal requires at least two current memories.");
  }
  const members = memberIds.map((id) => currentById.get(id));
  const attribution = deriveStructureSubjectAndActors(members, candidate);
  if (kind === "episode") {
    return enforceRetrospectiveParticipation({
      ...candidate,
      ...attribution,
      memberIds,
      ...deriveEpisodeBoundary(members, timeZone),
    });
  }
  if (kind === "topic") {
    return enforceRetrospectiveParticipation({
      ...candidate,
      ...attribution,
      memberIds,
      eventDate: null,
      eventStart: null,
      eventEnd: null,
    });
  }
  throw new OrganizationCandidateError("Structure kind must be episode or topic.");
}
