import { readFileSync } from 'node:fs';
import {
  assertEventSourceExecutionCurrent,
  entityLabelKey,
  entityLabelOccurs,
  fitModelRequestContext,
  modelRequestFailureKind,
  modelRequestTokenBudget,
  personRoleCode,
  prepareModelRequest,
  splitModelRequestItems,
  stripJsonObjectTypeEcho,
} from '@suzu-memory/core';
import { stripPossessivePrefix } from './extraction-helpers.mjs';
import { extractionOutputLanguage } from './prompt.mjs';

const clean = value => String(value ?? '').trim();
const resource = name => readFileSync(new URL('../resources/' + name, import.meta.url), 'utf8').trim();
const reviewPrompt = resource('name-and-address-review-prompt.md');
const englishReviewPrompt = resource('name-and-address-review-prompt.en.md');

export const NAME_ADDRESS_REVIEW_SCHEMA_NAME = 'memory-name-address-review-v1';
export const NAME_ADDRESS_REVIEW_STAGES = Object.freeze(['extraction_person', 'state_identity']);
export const NAME_ADDRESS_REVIEW_DECISIONS = Object.freeze(['confirm', 'fix', 'not_a_name']);

const allowedItemFields = new Set(['itemId', 'decision', 'name', 'aliases', 'sourceRef', 'quote', 'value', 'scope']);

const suspiciousPunctuation = /[，,。；;：:！？!?（）()【】\[\]《》「」『』、\n\r]/u;
const suspiciousChinesePhrase = /(?:叫我|我叫|名叫|名为|名字是|姓名是|称呼|称为|改叫|仍叫|仍用|仍署|署名|落款|签名|不再用|不再叫|对外用|在.+?(?:叫|用|署|称)|的.+?(?:叫|用|署|称|名|号|款))/u;
const suspiciousEnglishPhrase = /\b(?:is called|called|named|known as|goes? by|signs? as|signed as|used (?:in|at|on|for)|my name is)\b/iu;
const trailingSentencePunctuation = /[。！？!?.\s]+$/u;

const freeze = value => {
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object' && !Object.isFrozen(child)) freeze(child);
  }
  return Object.freeze(value);
};

function buildWireSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['itemId', 'decision'],
          properties: {
            itemId: { type: 'string', minLength: 1 },
            decision: { type: 'string', enum: [...NAME_ADDRESS_REVIEW_DECISIONS] },
            name: { type: ['string', 'null'] },
            aliases: { type: ['array', 'null'], items: { type: ['string', 'null'] } },
            sourceRef: { type: ['string', 'null'] },
            quote: { type: ['string', 'null'] },
            value: { type: ['string', 'null'] },
            scope: { type: ['string', 'null'] },
          },
        },
      },
    },
  };
}

function buildStageModelSchema(language, stage) {
  const english = language === 'en';
  const baseProperties = {
    itemId: { type: 'string', minLength: 1 },
    decision: {
      type: 'string',
      enum: [...NAME_ADDRESS_REVIEW_DECISIONS],
      description: stage === 'extraction_person'
        ? (english
          ? 'Use confirm when the person name/aliases/form of address is supported by the related messages; fix to return cleaned name/aliases/quote; or not_a_name when no real name or form of address is present.'
          : '名称、别名或称谓准确且有全量关联原话依据填 confirm；需修正错字、名称、别名或引文填 fix；关联原话未提供真实姓名或称谓填 not_a_name。')
        : (english
          ? 'Use confirm for a pure name, alias, form of address, or title; fix to return the bare value and optional scope; or not_a_name when no real name is stated.'
          : '已是纯姓名、别名、称谓或称号本体填 confirm；需修正或拆出纯名称与限定语填 fix；无真实名称填 not_a_name。'),
    },
  };
  const stageProperties = stage === 'extraction_person'
    ? {
      name: {
        type: ['string', 'null'],
        description: english
          ? 'Cleaned person name or form of address (required for fix; omit or keep unchanged for confirm).'
          : '修正后的干净姓名或称谓（fix 必填；confirm 可省略）。',
      },
      aliases: {
        type: ['array', 'null'],
        items: { type: ['string', 'null'] },
        description: english
          ? 'Cleaned list of supported aliases without unsupported entries.'
          : '有关联原话依据的干净别名列表，剔除无依据别名。',
      },
      sourceRef: {
        type: ['string', 'null'],
        description: english
          ? 'Optional core message reference (Mxxxx) containing the verbatim quote.'
          : '可选，包含逐字引文的正文消息编号（Mxxxx）。',
      },
      quote: {
        type: ['string', 'null'],
        description: english
          ? 'Optional verbatim anchor wording from sourceRef.'
          : '可选，sourceRef 中逐字出现的原话锚点。',
      },
    }
    : {
      value: {
        type: ['string', 'null'],
        description: english
          ? 'Bare name, alias, form of address, or title without person tokens (required for fix; omit or keep unchanged for confirm; "" or omit for not_a_name).'
          : '纯姓名、别名、称谓或称号本体，不含人物编号（fix 必填；confirm 可省略；not_a_name 填 "" 或省略）。',
      },
      scope: {
        type: ['string', 'null'],
        description: english
          ? 'Explicit usage context, setting, or qualifier; omit when unstated or not_a_name.'
          : '明确的使用场景、用途或限定条件；无限定或 not_a_name 时省略。',
      },
    };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['itemId', 'decision'],
          properties: {
            ...baseProperties,
            ...stageProperties,
          },
        },
      },
    },
  };
}

export const NAME_ADDRESS_REVIEW_SCHEMA = freeze(buildWireSchema());
const modelSchemas = Object.freeze({
  extraction_person: Object.freeze({
    zh: freeze(buildStageModelSchema('zh', 'extraction_person')),
    en: freeze(buildStageModelSchema('en', 'extraction_person')),
  }),
  state_identity: Object.freeze({
    zh: freeze(buildStageModelSchema('zh', 'state_identity')),
    en: freeze(buildStageModelSchema('en', 'state_identity')),
  }),
});

export function nameAddressReviewSchema(language, stage) {
  if (!stage || !NAME_ADDRESS_REVIEW_STAGES.includes(stage)) return NAME_ADDRESS_REVIEW_SCHEMA;
  return modelSchemas[stage][language === 'en' ? 'en' : 'zh'];
}

export function nameAddressReviewPrompt(language, _stage) {
  if (language === 'en') return englishReviewPrompt;
  return ['【输出语言：' + extractionOutputLanguage(language) + '】', reviewPrompt].join('\n\n');
}

export function invalidNameAddressReview(message, receipt) {
  return Object.assign(new Error(message), {
    code: 'NAME_ADDRESS_REVIEW_INVALID',
    retryReason: 'name-address-review-invalid',
    ...(receipt?.requestId && { requestId: receipt.requestId }),
    ...(receipt?.diagnostics && { diagnostics: receipt.diagnostics }),
  });
}

const optionalStringFields = ['name', 'sourceRef', 'quote', 'value', 'scope'];

export function parseNameAddressReviewItem(item, receipt) {
  if (!item || typeof item !== 'object' || Array.isArray(item)
    || Object.keys(item).some(key => !allowedItemFields.has(key))
    || typeof item.itemId !== 'string' || !item.itemId.length
    || !NAME_ADDRESS_REVIEW_DECISIONS.includes(item.decision)) {
    throw invalidNameAddressReview('Name and address review item violates its contract.', receipt);
  }
  const parsed = {
    itemId: item.itemId,
    decision: item.decision,
  };
  for (const field of optionalStringFields) {
    if (item[field] === undefined || item[field] === null) continue;
    if (typeof item[field] !== 'string') {
      throw invalidNameAddressReview('Name and address review item violates its contract.', receipt);
    }
    parsed[field] = item[field];
  }
  if (item.aliases !== undefined && item.aliases !== null) {
    if (!Array.isArray(item.aliases)) {
      throw invalidNameAddressReview('Name and address review item violates its contract.', receipt);
    }
    const cleanedAliases = [];
    for (const alias of item.aliases) {
      if (alias === undefined || alias === null) continue;
      if (typeof alias !== 'string') {
        throw invalidNameAddressReview('Name and address review item violates its contract.', receipt);
      }
      const trimmed = clean(alias);
      if (trimmed) cleanedAliases.push(trimmed);
    }
    parsed.aliases = cleanedAliases;
  }
  return parsed;
}

export function parseNameAddressReview(output) {
  if (typeof output === 'string') output = JSON.parse(output);
  output = stripJsonObjectTypeEcho(output);
  if (!output || typeof output !== 'object' || Array.isArray(output)
    || Object.keys(output).some(key => key !== 'items')
    || !Array.isArray(output.items)) {
    throw invalidNameAddressReview('Name and address review requires an object with an items array.');
  }
  return {
    items: output.items.map(item => parseNameAddressReviewItem(item)),
  };
}

function sourceText(source) {
  if (typeof source === 'string') return source;
  if (!source || typeof source !== 'object') return '';
  return String(source.content ?? source.text ?? '');
}

export function isDirectPersonAnchorMatch(quote, label) {
  const quoteKey = entityLabelKey(quote);
  const labelKey = entityLabelKey(label);
  if (!quoteKey || !labelKey) return false;
  if (entityLabelOccurs(quoteKey, labelKey)) return true;
  const quoteCore = stripPossessivePrefix(quoteKey);
  const labelCore = stripPossessivePrefix(labelKey);
  if (!quoteCore || !labelCore) return false;
  if (quoteCore === labelCore) return true;
  const quoteRole = personRoleCode(quoteCore);
  const labelRole = personRoleCode(labelCore);
  return Boolean(quoteRole && labelRole && quoteRole === labelRole);
}

export function detectSuspiciousNameShape(value, citedSources = []) {
  const trimmed = clean(value);
  if (!trimmed) return [];
  const sources = Array.isArray(citedSources) ? citedSources : [];
  const clues = [];
  if (suspiciousPunctuation.test(trimmed)) clues.push('suspicious_punctuation');
  if (suspiciousChinesePhrase.test(trimmed) || suspiciousEnglishPhrase.test(trimmed)) {
    clues.push('suspicious_statement_phrase');
  }
  const hasMiddleDot = /[·•]/u.test(trimmed);
  const hanCount = (trimmed.replace(/[\s·•]+/gu, '').match(/\p{Script=Han}/gu) || []).length;
  const wordCount = trimmed.split(/\s+/u).filter(Boolean).length;
  let isLong = (!hasMiddleDot && hanCount >= 7) || (hasMiddleDot && hanCount >= 12) || wordCount >= 5;
  if (!isLong && (hanCount >= 5 || wordCount >= 4)) {
    const normalizedValue = entityLabelKey(trimmed.replace(trailingSentencePunctuation, ''));
    const matchesWholeSentence = sources.some(source => {
      const normalizedSource = entityLabelKey(clean(sourceText(source)).replace(trailingSentencePunctuation, ''));
      return normalizedSource !== '' && normalizedSource === normalizedValue;
    });
    if (matchesWholeSentence) isLong = true;
  }
  if (isLong) clues.push('long_phrase');
  return clues;
}

export function detectExtractionPersonReviewClues(declaration, citedSources = []) {
  const name = clean(declaration?.name);
  const aliases = Array.isArray(declaration?.aliases) ? declaration.aliases.map(clean).filter(Boolean) : [];
  const labels = [name, ...aliases].filter(Boolean);
  if (!labels.length) return [];
  const sources = Array.isArray(citedSources) ? citedSources : [];
  const clues = [];
  const quote = clean(declaration?.evidence?.quote);
  if (quote && !labels.some(label => isDirectPersonAnchorMatch(quote, label))) {
    clues.push('anchor_not_literal_name');
  }
  if (aliases.length && aliases.some(alias => {
    const aliasKey = entityLabelKey(alias);
    return !sources.some(source => entityLabelOccurs(entityLabelKey(sourceText(source)), aliasKey));
  })) {
    clues.push('alias_not_literal_in_source');
  }
  for (const label of labels) {
    for (const clue of detectSuspiciousNameShape(label, sources)) {
      if (!clues.includes(clue)) clues.push(clue);
    }
  }
  return clues;
}

export function detectIdentityValueReviewClues(value, citedSources = []) {
  const trimmed = clean(value);
  if (!trimmed) return [];
  const sources = Array.isArray(citedSources) ? citedSources : [];
  const clues = [];
  const labelKey = entityLabelKey(trimmed);
  const occursLiterally = sources.some(source => entityLabelOccurs(entityLabelKey(sourceText(source)), labelKey));
  if (!occursLiterally) clues.push('value_not_literal_in_source');
  for (const clue of detectSuspiciousNameShape(trimmed, sources)) {
    if (!clues.includes(clue)) clues.push(clue);
  }
  return clues;
}

export function createSourceMessageTable({ prefix = 'S', padLength = 0 } = {}) {
  const byKey = new Map();
  const ordered = [];
  let sequence = 0;
  return {
    add(key, { ref, speaker = '', content = '' } = {}) {
      const normalizedKey = String(key ?? '');
      if (byKey.has(normalizedKey)) return byKey.get(normalizedKey).ref;
      const assignedRef = clean(ref) || (prefix + (padLength ? String(++sequence).padStart(padLength, '0') : String(++sequence)));
      const cleanSpeaker = clean(speaker);
      const entry = {
        ref: assignedRef,
        ...(cleanSpeaker && { speaker: cleanSpeaker }),
        content: String(content ?? ''),
      };
      byKey.set(normalizedKey, entry);
      ordered.push(entry);
      return assignedRef;
    },
    has(key) {
      return byKey.has(String(key ?? ''));
    },
    refFor(key) {
      return byKey.get(String(key ?? ''))?.ref || '';
    },
    entries() {
      return ordered.map(entry => ({ ...entry }));
    },
    subset(refs) {
      const wanted = refs instanceof Set ? refs : new Set(refs);
      return ordered.filter(entry => wanted.has(entry.ref)).map(entry => ({ ...entry }));
    },
  };
}

function combinedUsage(receipts) {
  const usage = {};
  for (const receipt of receipts) {
    for (const [key, value] of Object.entries(receipt?.usage || {})) {
      if (Number.isFinite(Number(value))) usage[key] = (usage[key] || 0) + Number(value);
    }
  }
  return usage;
}

function buildBatchReviewRequest({ stage, language, items, sourceMessages, people, sourceMaterial }) {
  const referenced = new Set(items.flatMap(item => Array.isArray(item.relatedSourceRefs) ? item.relatedSourceRefs : []));
  const scopedSources = sourceMessages.filter(source => source?.omitted || referenced.has(source.ref));
  const hasPeople = people && Object.keys(people).length > 0;
  return {
    schemaName: NAME_ADDRESS_REVIEW_SCHEMA_NAME,
    reviewStage: stage,
    schema: NAME_ADDRESS_REVIEW_SCHEMA,
    modelSchema: nameAddressReviewSchema(language, stage),
    systemPrompt: nameAddressReviewPrompt(language, stage),
    promptLanguage: language,
    input: JSON.stringify({
      stage,
      sourceMessages: scopedSources,
      ...(hasPeople && { people }),
      items,
    }),
    ...(sourceMaterial && { sourceMaterial }),
  };
}

function formatBudgetTrimmedSummary(text, maxCodePoints, { language = 'zh' } = {}) {
  const chars = Array.from(clean(text));
  if (chars.length <= maxCodePoints) return chars.join('');
  const english = language === 'en';
  const total = chars.length;
  const markerFor = omitted => english
    ? ` ... (original length ${total} chars, truncated: omitted ${omitted} middle chars) ... `
    : `…（原长 ${total} 字，已截断，省略中间 ${omitted} 字）…`;
  const maxMarkerLen = Array.from(markerFor(total)).length;
  if (maxCodePoints <= maxMarkerLen) {
    return english
      ? `[omitted ${total} chars to fit token budget]`
      : `（因超出 token 预算，已省略原长 ${total} 字摘要）`;
  }
  const budgetChars = maxCodePoints - maxMarkerLen;
  const headLen = Math.ceil(budgetChars * 0.6);
  const tailLen = budgetChars - headLen;
  const omitted = total - headLen - tailLen;
  return `${chars.slice(0, headLen).join('')}${markerFor(omitted)}${tailLen > 0 ? chars.slice(total - tailLen).join('') : ''}`;
}

function fitSingleItemReviewRequest({
  stage,
  language,
  item,
  sourceMessages,
  people,
  sourceMaterial,
  anchorSourceRefs,
  budget,
  estimatedOutputTokens,
}) {
  const fullRequest = buildBatchReviewRequest({ stage, language, items: [item], sourceMessages, people, sourceMaterial });
  const fullPacket = prepareModelRequest(fullRequest, budget, estimatedOutputTokens);
  if (!fullPacket.budgetFailure && !fullPacket.budgetOverflow) {
    return fullPacket.request;
  }

  const referenced = new Set(Array.isArray(item.relatedSourceRefs) ? item.relatedSourceRefs : []);
  const scopedSources = sourceMessages.filter(source => referenced.has(source.ref));

  const buildTrimmedSourcesAndRefs = selectedSet => {
    const trimmedSources = [];
    const keptRefs = [];
    let gapStart = -1;
    const flushGap = gapEnd => {
      if (gapStart < 0) return;
      const count = gapEnd - gapStart + 1;
      const startRef = scopedSources[gapStart].ref;
      const endRef = scopedSources[gapEnd].ref;
      const omittedRange = count === 1 ? startRef : `${startRef}..${endRef}`;
      trimmedSources.push({
        omitted: true,
        omittedCount: count,
        omittedRange,
        note: language === 'en'
          ? `Omitted ${count} ${count === 1 ? 'message' : 'messages'} (${omittedRange}) to fit the token budget.`
          : `因超出 token 预算，已省略 ${omittedRange} 共 ${count} 条消息。`,
      });
      gapStart = -1;
    };
    for (let i = 0; i < scopedSources.length; i++) {
      if (selectedSet.has(i)) {
        flushGap(i - 1);
        trimmedSources.push(scopedSources[i]);
        keptRefs.push(scopedSources[i].ref);
      } else if (gapStart < 0) {
        gapStart = i;
      }
    }
    flushGap(scopedSources.length - 1);
    return { trimmedSources, keptRefs };
  };

  const buildPacketForItem = (candidateItem, selectedSet) => {
    const { trimmedSources, keptRefs } = buildTrimmedSourcesAndRefs(selectedSet);
    const trimmedItem = { ...candidateItem, relatedSourceRefs: keptRefs };
    const req = buildBatchReviewRequest({
      stage, language, items: [trimmedItem], sourceMessages: trimmedSources, people, sourceMaterial,
    });
    return prepareModelRequest(req, budget, estimatedOutputTokens);
  };

  const fitSummaryForSelection = selectedSet => {
    if (typeof item.contextSummary !== 'string' || !clean(item.contextSummary)) return null;
    const summaryChars = Array.from(clean(item.contextSummary));
    const emptySummaryPacket = buildPacketForItem(
      { ...item, contextSummary: formatBudgetTrimmedSummary(item.contextSummary, 0, { language }) },
      selectedSet,
    );
    if (emptySummaryPacket.budgetFailure || emptySummaryPacket.budgetOverflow) return null;
    let low = 0;
    let high = summaryChars.length - 1;
    let bestPacket = emptySummaryPacket;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const trial = buildPacketForItem(
        { ...item, contextSummary: formatBudgetTrimmedSummary(item.contextSummary, mid, { language }) },
        selectedSet,
      );
      if (!trial.budgetFailure && !trial.budgetOverflow) {
        low = mid;
        bestPacket = trial;
      } else {
        high = mid - 1;
      }
    }
    return bestPacket;
  };

  if (!scopedSources.length) {
    return fitSummaryForSelection(new Set())?.request || fullPacket.request;
  }

  const primaryEvidenceRef = clean(item.evidence?.sourceRef).split('.')[0];
  const anchorRefs = new Set();
  if (primaryEvidenceRef) anchorRefs.add(primaryEvidenceRef);
  if (anchorSourceRefs) {
    for (const ref of anchorSourceRefs) {
      const base = clean(ref).split('.')[0];
      if (base) anchorRefs.add(base);
    }
  }

  let primaryIndex = primaryEvidenceRef
    ? scopedSources.findIndex(source => source.ref === primaryEvidenceRef)
    : -1;
  if (primaryIndex < 0 && anchorRefs.size) {
    primaryIndex = scopedSources.findIndex(source => anchorRefs.has(source.ref));
  }
  if (primaryIndex < 0) {
    primaryIndex = stage === 'state_identity' ? 0 : scopedSources.length - 1;
  }

  const anchorIndices = [];
  for (let i = 0; i < scopedSources.length; i++) {
    if (i === primaryIndex || anchorRefs.has(scopedSources[i].ref)) anchorIndices.push(i);
  }
  const anchorIndexSet = new Set(anchorIndices);
  const otherAnchorIndices = anchorIndices.filter(i => i !== primaryIndex);

  const labels = (stage === 'state_identity'
    ? [item.value]
    : [item.name, ...(Array.isArray(item.aliases) ? item.aliases : [])]
  ).filter(Boolean).map(entityLabelKey).filter(Boolean);

  const minAnchorDistance = index => {
    let bestDist = Infinity;
    let beforeAnchor = false;
    for (const anchor of anchorIndices) {
      const dist = Math.abs(index - anchor);
      if (dist < bestDist || (dist === bestDist && index < anchor && !beforeAnchor)) {
        bestDist = dist;
        beforeAnchor = index < anchor;
      }
    }
    return { bestDist, beforeAnchor };
  };

  const compareByProximity = (left, right) => {
    const l = minAnchorDistance(left);
    const r = minAnchorDistance(right);
    if (l.bestDist !== r.bestDist) return l.bestDist - r.bestDist;
    if (l.beforeAnchor !== r.beforeAnchor) return l.beforeAnchor ? -1 : 1;
    return right - left;
  };

  const labelMatchIndices = [];
  const contextIndices = [];
  for (let i = 0; i < scopedSources.length; i++) {
    if (anchorIndexSet.has(i)) continue;
    const textKey = entityLabelKey(scopedSources[i].content);
    if (labels.some(labelKey => entityLabelOccurs(textKey, labelKey))) {
      labelMatchIndices.push(i);
    } else {
      contextIndices.push(i);
    }
  }
  otherAnchorIndices.sort(compareByProximity);
  labelMatchIndices.sort(compareByProximity);
  contextIndices.sort(compareByProximity);

  const requiredIndices = [primaryIndex];
  const optionalIndices = [...otherAnchorIndices, ...labelMatchIndices, ...contextIndices];

  const { packet } = fitModelRequestContext(
    requiredIndices,
    optionalIndices,
    (reqIdx, chosenIdx) => buildPacketForItem(item, new Set([...reqIdx, ...chosenIdx])),
  );
  if (!packet.budgetFailure && !packet.budgetOverflow) {
    return packet.request;
  }

  return fitSummaryForSelection(new Set(requiredIndices))?.request || packet.request;
}

export async function runNameAddressBatchReview({
  stage,
  language = 'zh',
  items = [],
  sourceMessages = [],
  people = null,
  sourceMaterial = null,
  anchorSourceRefsByItemId = null,
  generator,
  onReceipt,
}) {
  if (!NAME_ADDRESS_REVIEW_STAGES.includes(stage)) {
    throw new RangeError(`Unsupported name/address review stage: ${stage}`);
  }
  if (!items.length) {
    return { items: [], byItemId: new Map(), errorsByItemId: new Map(), receipts: [], usage: {}, durationMs: 0, requestId: '' };
  }
  if (typeof generator !== 'function') {
    throw new Error('Name and address review requires a generator.');
  }

  const budget = modelRequestTokenBudget(generator);
  const receipts = [];
  const byItemId = new Map();
  const errorsByItemId = new Map();

  async function executeChunk(chunkItems, { allowItemRetry = true } = {}) {
    const estimatedOutputTokens = Math.min(budget.maximumReservedOutputTokens, Math.max(256, chunkItems.length * 128));
    let request;
    if (chunkItems.length > 1) {
      const candidateRequest = buildBatchReviewRequest({ stage, language, items: chunkItems, sourceMessages, people, sourceMaterial });
      const packet = prepareModelRequest(candidateRequest, budget, estimatedOutputTokens);
      if (packet.budgetFailure || packet.budgetOverflow) {
        const [left, right] = splitModelRequestItems(chunkItems);
        await executeChunk(left, { allowItemRetry });
        await executeChunk(right, { allowItemRetry });
        return;
      }
      request = packet.request;
    } else {
      request = fitSingleItemReviewRequest({
        stage,
        language,
        item: chunkItems[0],
        sourceMessages,
        people,
        sourceMaterial,
        anchorSourceRefs: anchorSourceRefsByItemId?.get(chunkItems[0].itemId),
        budget,
        estimatedOutputTokens,
      });
    }

    let receipt;
    let usageReceipt = null;
    let generatorInvoked = false;
    try {
      generator.assertRequestBudget?.(request);
      generatorInvoked = true;
      receipt = await generator(request);
      usageReceipt = receipt;
      if (receipt?.metadata?.outputTruncated) {
        throw Object.assign(new Error('Name and address review output was truncated at the output token limit.'), {
          ...receipt,
          code: 'MAX_TOKENS',
          outputTruncated: true,
        });
      }
    } catch (error) {
      usageReceipt ??= error;
      const hasReceiptMetrics = usageReceipt !== error
        || Boolean(error?.model || (error?.usage && typeof error.usage === 'object')
          || (typeof error?.durationMs === 'number' && Number.isFinite(error.durationMs)));
      if (generatorInvoked && usageReceipt) {
        await onReceipt?.(usageReceipt, chunkItems);
      }
      assertEventSourceExecutionCurrent();
      if (error?.code === 'EVENT_SOURCE_MATERIAL_INELIGIBLE' || error?.name === 'AbortError') {
        throw error;
      }
      const failureKind = modelRequestFailureKind(error);
      if (chunkItems.length > 1 && ['input', 'output'].includes(failureKind)) {
        if (hasReceiptMetrics) receipts.push(usageReceipt);
        const [left, right] = splitModelRequestItems(chunkItems);
        await executeChunk(left, { allowItemRetry });
        await executeChunk(right, { allowItemRetry });
        return;
      }
      if (!allowItemRetry || byItemId.size > 0) {
        if (hasReceiptMetrics) receipts.push(usageReceipt);
        for (const item of chunkItems) {
          if (!byItemId.has(item.itemId)) errorsByItemId.set(item.itemId, error);
        }
        return;
      }
      throw error;
    }

    if (usageReceipt) await onReceipt?.(usageReceipt, chunkItems);
    receipts.push(receipt);

    const expectedIds = new Set(chunkItems.map(item => item.itemId));
    const chunkValid = new Map();
    const chunkErrors = new Map();

    let rawOutput = receipt?.output;
    let containerError = null;
    try {
      if (typeof rawOutput === 'string') rawOutput = JSON.parse(rawOutput);
      rawOutput = stripJsonObjectTypeEcho(rawOutput);
      if (!rawOutput || typeof rawOutput !== 'object' || Array.isArray(rawOutput)
        || Object.keys(rawOutput).some(key => key !== 'items')
        || !Array.isArray(rawOutput.items)) {
        containerError = invalidNameAddressReview('Name and address review requires an object with an items array.', receipt);
      }
    } catch (error) {
      containerError = invalidNameAddressReview(error.message || 'Name and address review returned malformed output.', receipt);
    }

    if (containerError) {
      for (const item of chunkItems) chunkErrors.set(item.itemId, containerError);
    } else {
      const idCounts = new Map();
      for (const rawItem of rawOutput.items) {
        const id = typeof rawItem?.itemId === 'string' ? rawItem.itemId : '';
        if (id && expectedIds.has(id)) idCounts.set(id, (idCounts.get(id) || 0) + 1);
      }
      for (const rawItem of rawOutput.items) {
        const id = typeof rawItem?.itemId === 'string' ? rawItem.itemId : '';
        if (!id || !expectedIds.has(id)) continue;
        if (idCounts.get(id) > 1) {
          if (!chunkErrors.has(id)) {
            chunkErrors.set(id, invalidNameAddressReview(`Name and address review returned duplicate itemId ${id}.`, receipt));
          }
          continue;
        }
        try {
          chunkValid.set(id, parseNameAddressReviewItem(rawItem, receipt));
        } catch (error) {
          chunkErrors.set(id, error?.code === 'NAME_ADDRESS_REVIEW_INVALID'
            ? error
            : invalidNameAddressReview(error?.message || `Name and address review item ${id} violates its contract.`, receipt));
        }
      }
      for (const item of chunkItems) {
        if (!chunkValid.has(item.itemId) && !chunkErrors.has(item.itemId)) {
          chunkErrors.set(item.itemId, invalidNameAddressReview(`Name and address review omitted ${item.itemId}.`, receipt));
        }
      }
    }

    for (const item of chunkItems) {
      const validItem = chunkValid.get(item.itemId);
      if (validItem) {
        byItemId.set(item.itemId, validItem);
        errorsByItemId.delete(item.itemId);
      }
    }

    if (chunkErrors.size > 0) {
      if (allowItemRetry) {
        const failedChunkItems = chunkItems.filter(item => chunkErrors.has(item.itemId));
        await executeChunk(failedChunkItems, { allowItemRetry: false });
      } else {
        for (const [id, err] of chunkErrors) {
          if (!byItemId.has(id)) errorsByItemId.set(id, err);
        }
      }
    }
  }

  await executeChunk(items);

  const orderedItems = items.map(item => byItemId.get(item.itemId)).filter(Boolean);

  return {
    items: orderedItems,
    byItemId,
    errorsByItemId,
    receipts,
    usage: combinedUsage(receipts),
    durationMs: receipts.reduce((sum, receipt) => sum + Number(receipt?.durationMs || 0), 0),
    requestId: receipts.findLast(receipt => receipt?.requestId)?.requestId || '',
  };
}
