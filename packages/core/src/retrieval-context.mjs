import { renderPersonText } from './person-text.mjs';
import { projectIndexedParticipantText, storedPersonText } from './person-storage.mjs';
import { createHash } from "node:crypto";
import { canonicalHash } from './canonical-hash.mjs';
import { eventCalendarRange, legacyGoalCalendarDate } from './calendar-time.mjs';
import { executionEventSourceView } from './event-source-execution.mjs';
import { memoryIdentitySearchLabels } from './search-index.mjs';
import { entityLabelKey, entityLabelOccurs } from './entity-identity.mjs';
import { detectTextLanguage } from './text-language.mjs';

export const UTTERANCE_EMBEDDING_MINIMUM_WEIGHT = 0.65;
const hanScript = /\p{Script=Han}/u;

function clean(value) {
  return String(value ?? "").trim();
}

function field(memory, snakeName, camelName = snakeName) {
  return memory?.[snakeName] ?? memory?.[camelName] ?? null;
}

export function buildMemoryRetrievalContextSource(memory = {}) {
  const range = eventCalendarRange(memory);
  return {
    schemaVersion: 1,
    memoryId: clean(field(memory, "id")),
    kind: clean(field(memory, "kind")),
    layer: clean(field(memory, "layer")),
    title: clean(field(memory, "title")),
    content: clean(field(memory, "content")),
    subjectRole: clean(field(memory, "subject_role", "subjectRole")),
    subjectKey: clean(field(memory, "subject_key", "subjectKey")),
    canonicalKey: clean(field(memory, "canonical_key", "canonicalKey")),
    stateFamily: clean(field(memory, "state_family", "stateFamily")),
    statePhase: clean(field(memory, "state_phase", "statePhase")),
    representationLayer: clean(field(memory, "representation_layer", "representationLayer")),
    stateScopeKey: clean(field(memory, "state_scope_key", "stateScopeKey")),
    temporalState: clean(field(memory, "temporal_state", "temporalState")),
    eventDate: clean(field(memory, "event_date", "eventDate")),
    eventStart: clean(field(memory, "event_start", "eventStart")),
    eventEnd: clean(field(memory, "event_end", "eventEnd")),
    ...(range ? { eventTimeRange: range } : {}),
    knownAt: clean(field(memory, "known_at", "knownAt")),
    validFrom: clean(field(memory, "valid_from", "validFrom")),
    validTo: clean(field(memory, "valid_to", "validTo")),
    reality: clean(field(memory, "reality")),
    perspective: clean(field(memory, "perspective")),
    evidenceMode: clean(field(memory, "evidence_mode", "evidenceMode")),
    status: clean(field(memory, "status")),
  };
}

export function memoryRetrievalContextSourceHash(memory = {}) {
  const source = buildMemoryRetrievalContextSource(memory);
  if (memory.metadata?.personTextRevision) source.personTextRevision = memory.metadata.personTextRevision;
  return canonicalHash(source);
}

function embeddingTextHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

function displayValue(value) {
  const result = clean(value && typeof value === 'object' ? renderPersonText(value, (_id, literal) => literal) : value);
  return result && result !== "unknown" && result !== "unspecified" && result !== "not_applicable"
    ? result
    : "";
}

export function hasMemoryEmbeddingContent(memory) {
  return Boolean(displayValue(memory?.content));
}

export function buildMemoryEmbeddingDocument(memory = {}, { retrievalContext = null, includeStateFields = true, language } = {}) {
  if (!hasMemoryEmbeddingContent(memory)) {
    throw new Error(`记忆 ${clean(memory.id) || "<unknown>"} 没有可索引正文。`);
  }
  const title = displayValue(memory.title);
  const content = displayValue(memory.content);
  const english = (language ?? detectTextLanguage(title + '\n' + content)) === 'en';
  const lines = [
    [english ? 'Title' : '标题', title],
    [english ? 'Content' : '内容', content],
    [english ? 'Retrieval context' : '检索上下文', displayValue(storedPersonText(retrievalContext?.context_text ?? retrievalContext?.contextText,
      retrievalContext?.metadata?.personSpans?.context))],
    [english ? 'Common queries' : '常见查询表达', Array.isArray(retrievalContext?.queryTerms)
      ? retrievalContext.queryTerms.map((term, index) =>
        displayValue(storedPersonText(term, retrievalContext.metadata?.personSpans?.queryTerms?.[index]))).filter(Boolean).join(english ? '; ' : '；')
      : ""],
  ].filter(([, value]) => value);
  if (includeStateFields) {
    const family = field(memory, 'state_family', 'stateFamily');
    const ownText = entityLabelKey(title + '\n' + content);
    const chinese = hanScript.test(ownText);
    const legacyDate = legacyGoalCalendarDate(memory);
    if (legacyDate && !ownText.includes(legacyDate)) lines.push([chinese ? '截止日期' : 'Deadline', legacyDate]);
    if (family === 'identity') {
      const label = memoryIdentitySearchLabels({ ...memory, state_family: family }).find(label => hanScript.test(label) === chinese);
      if (label && !entityLabelOccurs(ownText, entityLabelKey(label))) lines.push([chinese ? '身份类别' : 'Identity field', label]);
    }
  }
  const separator = english ? ': ' : '：';
  return lines.map(([label, value]) => label + separator + value).join('\n');
}

export function memoryEmbeddingContentHash(memory, options = {}) {
  return embeddingTextHash(buildMemoryEmbeddingDocument(memory, options));
}

function prepareEmbeddingDocument(repository, memory, {
  sourceView = executionEventSourceView(repository, memory.agent_id),
  includeStateFields = true,
  includeParticipantNames = true,
} = {}, includeUtteranceOrigin = false) {
  let retrievalContext = memory.kind === "utterance"
    ? utteranceRetrievalContext(repository, memory.agent_id, memory, sourceView, includeUtteranceOrigin)
    : repository.getCurrentMemoryRetrievalContext?.(memory.id) || null;
  if (sourceView && retrievalContext?.sourceMemoryIds?.some(id => !sourceView.memoryIds.has(id))) retrievalContext = null;
  const participantText = includeParticipantNames && !includeUtteranceOrigin && projectIndexedParticipantText(repository, memory);
  const material = participantText ? { ...memory, ...participantText } : memory;
  const text = buildMemoryEmbeddingDocument(material, { retrievalContext, includeStateFields,
    ...(includeUtteranceOrigin && { language: 'zh' }) });
  return { text, contentHash: embeddingTextHash(text), retrievalContext };
}

export function prepareMemoryEmbeddingDocument(repository, memory, options) {
  return prepareEmbeddingDocument(repository, memory, options);
}

export function prepareSchema59MemoryEmbeddingDocument(repository, memory, options) {
  return prepareEmbeddingDocument(repository, memory, { ...options, includeStateFields: false }, true);
}

function utteranceRetrievalContext(repository, agentId, memory, sourceView, includeUtteranceOrigin) {
  if (memory.kind !== "utterance" || typeof repository.expand !== "function") return null;
  const expanded = repository.expand(agentId, [memory.id], {
    maxDepth: 1,
    maxNodes: 5,
    minimumWeight: UTTERANCE_EMBEDDING_MINIMUM_WEIGHT,
    relations: ["followed_by"],
    traversal: "both",
    allowedMemoryIds: sourceView?.memoryIds,
  });
  const utterances = expanded.nodes
    .filter((node) => node.kind === "utterance")
    .sort((left, right) => (
      Date.parse(left.event_start || left.recorded_at || "")
      - Date.parse(right.event_start || right.recorded_at || "")
      || left.id.localeCompare(right.id)
    ));
  if (!utterances.length) return null;
  return {
    contextText: utterances.filter(node => includeUtteranceOrigin || node.id !== memory.id).map((node) => {
      const speaker = clean(node.metadata?.speaker)
        || (node.subject_role === "agent" ? "Agent" : "User");
      return `${speaker}：${clean(node.content)}`;
    }).join("\n").slice(0, 2_000),
    queryTerms: [],
    sourceMemoryIds: [...new Set([...utterances.map(node => node.id), memory.id])],
  };
}

// Only aliases declared by this provider identify the same vector space.
export function resolveEmbeddingModel(provider, receipt, expected = provider.model) {
  const declared = clean(provider.model);
  const label = clean(receipt);
  const model = clean(expected) || label;
  if (!model) throw new Error('Embedding 缺少模型身份。');
  const alias = declared === model && Array.isArray(provider.modelAliases) && provider.modelAliases.includes(label);
  const mismatch = declared && declared !== model ? declared : label && label !== model && !alias ? label : '';
  if (mismatch) throw new Error(`Embedding 模型发生变化：预期 ${model}，实际 ${mismatch}。`);
  return model;
}
