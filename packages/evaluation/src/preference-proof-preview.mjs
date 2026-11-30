import { preferenceProofCounts, satisfiesPreferenceProof } from '@suzu-memory/analysis';

const behavior = new Set(['active_choice','active_sharing','repeated_behavior']);

// Explicit evaluation previews expose verified evidence sufficiency for the
// review model. Production judgments supply the actual formation decision.
export function previewPreferenceEvidence({ subjectRole, subjectKey, canonicalKey, evidence, timeZone, policy }) {
  const rows = evidence.map(item=>({...item,observedAt:item.eventTime||item.observedAt}))
    .filter(item=>item.subjectRole===subjectRole&&item.subjectKey===subjectKey);
  const decoded=rows.map(row=>{
    if (!['active_choice','repeated_behavior','active_sharing','voluntary_acceptance'].includes(row.signal)) return row;
    if (row.constraint && row.constraint !== 'none') return {...row,ignoredReason:row.ignoredReason||'blocked-by-'+row.constraint+'-constraint'};
    if (row.alternatives && row.alternatives !== 'available' && row.signal==='active_choice') return {...row,ignoredReason:row.ignoredReason||'no-verified-alternative-choice'};
    return row;
  });
  const usable=decoded.filter(row=>!row.ignoredReason);
  const support=usable.filter(row=>behavior.has(row.signal));
  const opposition=usable.filter(row=>row.signal==='counter_behavior');
  const tolerance=usable.filter(row=>row.signal==='voluntary_acceptance');
  const proof=preferenceProofCounts(support,timeZone);
  const positive=usable.some(item=>item.signal==='explicit_preference');
  const negative=usable.some(item=>item.signal==='explicit_rejection');
  let status='behavior-only';
  if(positive&&negative)status='state-change-review-required';
  else if(positive)status='direct-preference';
  else if(negative)status='direct-rejection';
  else if(satisfiesPreferenceProof('stable_preference',proof,policy))status='stable-preference-review';
  else if(satisfiesPreferenceProof('selection_tendency',proof,policy))status='selection-tendency';
  else if(satisfiesPreferenceProof('situational_tolerance',preferenceProofCounts(tolerance,timeZone),policy))status='situational-tolerance';
  else if(opposition.length)status=support.length?'conflicting-evidence':'behavioral-opposition';
  const proposedKind=positive||negative?'preference':status==='behavior-only'?'':'derived_hypothesis';
  return {subjectRole,subjectKey,canonicalKey,policyVersion:policy?.version||'state-judgment-v1',status,proposedKind,reasons:[status],
    evidence:decoded,...proof,evidenceProofVersion:1,selectionEvidenceCount:support.length,toleranceEvidenceCount:tolerance.length,
    supportContributions:support,oppositionContributions:opposition,toleranceContributions:tolerance,
    ignoredEvidence:decoded.filter(item=>item.ignoredReason),automaticMemoryWriteAllowed:false,
    automaticPreferencePromotionAllowed:false};
}
