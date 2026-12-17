import { isEventSourceSenderTemporary } from './event-source-contract.mjs';

export function isCurrentEvidenceSource(memory, source) {
  return memory?.status === 'active' && source?.lifecycle === 'active';
}

export function evidenceSourceSpeakerIdentity(source) {
  const metadata = source?.metadata;
  const event = metadata?.eventSource || metadata?.eventMetadata?.eventSource;
  if (isEventSourceSenderTemporary(event)) return null;
  return metadata?.speakerIdentity || (event?.sender?.id ? { actorKey: event.sender.id } : null);
}

export function evidenceSourceSpaceKind(source) {
  const metadata = source?.metadata;
  const event = metadata?.eventSource || metadata?.eventMetadata?.eventSource;
  return String(source?.spaceKind || event?.topology?.spaceKind || '').trim();
}

export function evidenceSpeakerMatchesSubject(identity, evidence, target) {
  if (identity?.actorKey) return identity.actorKey === target.subjectKey
    && (!identity.actorRole || identity.actorRole === target.subjectRole);
  const speakers = evidence.actorRoles.filter(role => role.role === 'speaker');
  if (speakers.length) return speakers.length === 1 && speakers[0].actorKey === target.subjectKey
    && speakers[0].actorRole === target.subjectRole;
  return evidence.kind !== 'utterance' && evidence.subjectKey === target.subjectKey
    && evidence.subjectRole === target.subjectRole;
}

export function evidenceUserReportsOtherSubject(identity, evidence, target, spaceKind = '') {
  if (target?.subjectRole !== 'other') return false;
  if (spaceKind && spaceKind !== 'direct') return false;
  if (identity?.actorRole) return identity.actorRole === 'user';
  const speakers = (evidence?.actorRoles || []).filter(role => role.role === 'speaker');
  if (speakers.length) return speakers.length === 1 && speakers[0].actorRole === 'user'
    && (!identity?.actorKey || speakers[0].actorKey === identity.actorKey);
  return !identity?.actorKey && evidence?.kind !== 'utterance' && evidence?.subjectRole === 'user';
}

export function evidenceSpeakerAuthorizesReportedState(identity, evidence, target, {
  spaceKind = '',
  allowUserReportAboutOther = false,
} = {}) {
  return evidenceSpeakerMatchesSubject(identity, evidence, target)
    || (allowUserReportAboutOther && evidenceUserReportsOtherSubject(identity, evidence, target, spaceKind));
}

export const reportedStateEvidenceAvailable = alias =>
  `COALESCE(json_extract(${alias}.metadata_json, '$.reportedStateEvidenceUnavailable'), 0) = 0`;
