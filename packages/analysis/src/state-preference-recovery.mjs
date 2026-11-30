import { materializePreferenceEvidenceMemory, recoverPreferenceStateProposal, proposePreferenceState,
  preferenceEvidenceSnapshot, PreferenceStateValidationError, commonMemoryWorld, memoryWorldsCompatible,
  currentEstablishedPreference, reconcilePreferenceEstablishedPromotion, recoverEndedPreferencePromotion } from '@suzu-memory/core';
import { preferenceProofCounts, satisfiesPreferenceProof } from './preference-proof.mjs';
import { stateJudgmentHash } from './state-judgment-storage.mjs';
import { currentPreferenceBehavior, preferenceObservationProof } from './preference-snapshot.mjs';

function survivingProof(repository, proposal, observations) {
  const { agent_id: agentId } = proposal;
  const byId = new Map(observations.map(item=>[item.id,item]));
  const byMemory = new Map(proposal.evidence.map(item=>[item.memoryId,item]));
  const proof = (proposal.metadata.observationHashes || []).flatMap(({id,hash})=>{
    const observation=byId.get(id);
    const prior=observation && byMemory.get(observation.memory_id);
    if (observation?.observation_hash!==hash || observation.effective_direction!=='support' || !prior
      || !currentPreferenceBehavior(repository, observation)) return [];
    const detail=repository.getMemoryDetail(agentId,prior.memoryId);
    if (!detail || detail.memory.status!=='active'
      || preferenceEvidenceSnapshot(detail,prior)!==prior.evidenceSnapshotHash) return [];
    return [observation];
  });
  if (proposal.evidence.some(item=>item.direction==='opposition')) return null;
  const metrics=preferenceProofCounts(proof.map(item=>preferenceObservationProof(repository,item)),repository.timeZone);
  const preferred=proposal.proposed_level;
  const level=satisfiesPreferenceProof(preferred,metrics)?preferred
    : preferred==='stable_preference'&&satisfiesPreferenceProof('selection_tendency',metrics)?'selection_tendency':'';
  return level&&proof.length?{proof,metrics,level}:null;
}

function retainSupportedPreference(repository, proposal, observations) {
  if (proposal.metrics?.evidenceProofVersion!==1 || !proposal.metadata.preferenceApplication?.invalidated
    || !['selection_tendency','stable_preference','situational_tolerance'].includes(proposal.proposed_level)) return null;
  const retained=survivingProof(repository,proposal,observations);
  if(!retained)return null;
  const {proof,metrics,level}=retained, agentId=proposal.agent_id;
  const subjectRole=proposal.subject_role,subjectKey=proposal.subject_key,canonicalKey=proposal.canonical_key;
  if (currentEstablishedPreference(repository, { ...proof[0].world, agentId, subjectRole, subjectKey, canonicalKey })) return null;
  if (repository.getCurrentCanonicalMemory({ ...proof[0].world, agentId,subjectRole,subjectKey,canonicalKey,
    stateFamily:'preference',representationLayer:'inferred',stateScopeKey:proposal.state_scope_key })) return null;
  const observationHashes=proof.map(item=>({id:item.id,hash:item.observation_hash}));
  const formed=proposePreferenceState(repository,{agentId,subjectRole,subjectKey,canonicalKey,
    subjectLabel:proposal.subject_label,objectLabel:proposal.object_label,scopeLabel:proposal.scope_label,scope:proposal.scope,
    proposedLevel:level,evidenceReviewMode:'full_canonical',policyVersion:'state-judgment-v1',
    previewStatus:level,rationale:proposal.rationale,metrics:{...metrics,evidenceProofVersion:1},
    evidence:proof.map(item=>({memoryId:item.memory_id,observationId:item.id,...preferenceObservationProof(repository,item),
      confidence:item.confidence,direction:item.effective_direction})),
    metadata:{accumulatedPreference:true,observationIds:proof.map(item=>item.id),observationHashes,
      accumulationHash:stateJudgmentHash([level,observationHashes]),previousInferenceId:proposal.id},
  });
  return {status:'proposal-pending',proposal:formed,memory:repository.getMemory(formed.resultMemoryId)};
}

function queueAffectedPreference(repository, agentId, target, observations) {
  const available=observations.filter(item=>currentPreferenceBehavior(repository,item));
  const groups=[];
  for(const item of available){
    const group=groups.find(rows=>memoryWorldsCompatible(rows[0].world,item.world,{allowRealSpaces:true}));
    if(group)group.push(item);
    else groups.push([item]);
  }
  for (const items of groups) {
    const world=commonMemoryWorld(items.map(item=>item.world)) || items[0].world;
    if (currentEstablishedPreference(repository, { ...world, ...target, agentId })) continue;
    if (repository.getCurrentCanonicalMemory({ ...world,...target,agentId,stateFamily:'preference',
      representationLayer:'inferred' })) continue;
    const proof=preferenceProofCounts(items.filter(item=>item.effective_direction==='support')
      .map(item=>preferenceObservationProof(repository,item)),repository.timeZone);
    if (!satisfiesPreferenceProof('selection_tendency',proof)) continue;
    const previous=items.map(item=>item.payload.analysisRequest?.id).filter(Boolean)
      .map(id=>repository.getStateAnalysisRequest(agentId,id)).find(Boolean);
    const persisted=items.map(item=>item.payload.preferenceTarget).find(item=>item?.label);
    const label=persisted?.label || previous?.target_label;
    const subjectLabel=persisted?.subjectLabel || previous?.metadata?.subjectName || target.subjectKey;
    if (!label) continue;
    const sourceIds=[...new Set(items.flatMap(item=>item.sourceIds))];
    const memoryIds=[...new Set(items.map(item=>item.memory_id))];
    const batchId='preference-recheck-'+stateJudgmentHash(items.map(item=>item.observation_hash).sort()).slice(0,24);
    const queued=repository.recordStateAnalysisRequest({ agentId,batchId,candidateIndex:0,...target,stateFamily:'preference',
      targetLabel:label,representationLayer:'inferred',evidenceMode:'inferred',sourceIds,memoryIds,
      metadata:{stateJudgmentRecovery:{world},subjectName:subjectLabel},
    });
    if(queued.wasInserted)repository.recordIngestionDecision({agentId,batchId,candidateIndex:0,decision:'store',resultStatus:'analysis_pending',
      sourceRefs:sourceIds,sourceIds,knownAt:items[0].observed_at,candidate:{kind:'preference',title:label,
        content:label,stateFamily:'preference',stateLabel:label,subjectRole:target.subjectRole,
        subjectKey:target.subjectKey,canonicalKey:target.canonicalKey,...world,evidenceMode:'inferred',temporalState:'unknown',
        confidence:0.5,importance:0.5,actorRoles:[]},
    });
  }
}

export function reconcileInferredPreferences({ repository, agentId, targets }) {
  const selected = targets || repository.database.prepare(
    "SELECT DISTINCT subject_role AS subjectRole, subject_key AS subjectKey, canonical_key AS canonicalKey FROM memory_state_evidence_observations WHERE agent_id=? AND state_family='preference'"
  ).all(agentId);
  const results=[];
  for(const target of selected){
    try{
      results.push(...repository.transaction(()=>{
        const observations = repository.listStateEvidenceObservations(agentId, { ...target, stateFamily: 'preference',
          lifecycles: ['current'], limit: 1000 });
        for (const observation of observations) materializePreferenceEvidenceMemory(repository, observation);
        const proposals=()=>repository.listPreferenceStateProposals(agentId, { canonicalKey: target.canonicalKey,
          reviewStates: ['pending','accepted'], limit: 500 }).filter(proposal =>
          proposal.subject_role === target.subjectRole && proposal.subject_key === target.subjectKey
          && proposal.metadata?.accumulatedPreference);
        const recovered=[];
        for (const proposal of proposals()) {
          const resolution = recoverPreferenceStateProposal(repository, proposal);
          if (resolution) recovered.push({ status: resolution.status, proposal: resolution.proposal, memory: resolution.memory });
        }
        const worlds = new Map(observations.map(item => [JSON.stringify(item.world), item.world]));
        if (targets) for (const world of worlds.values()) {
          recoverEndedPreferencePromotion(repository, { ...world, ...target, agentId });
        }
        for(const proposal of proposals()){
          const supported=retainSupportedPreference(repository,proposal,observations);
          if(supported)recovered.push(supported);
        }
        for (const world of worlds.values()) {
          const promotion = reconcilePreferenceEstablishedPromotion(repository, { ...world, ...target, agentId });
          if (promotion?.status === 'established') recovered.push(promotion);
        }
        if (targets) queueAffectedPreference(repository,agentId,target,observations);
        return recovered;
      }));
    }catch(error){
      if(!(error instanceof PreferenceStateValidationError))throw error;
      results.push({status:'review-required',failure:{target,code:error.code,error:error.message}});
    }
  }
  return results;
}
