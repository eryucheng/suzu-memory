import { personWorldKey } from '@suzu-memory/core';

const boundaries = /[，,。？！!?；;\n]/u;
const brackets = new Map([['“', '”'], ['「', '」'], ['『', '』'], ['（', '）'], ['(', ')'], ['《', '》'], ['[', ']']]);
export const EXTRACTION_MODEL_SOURCE_REFERENCE = { type: 'string', pattern: '^M[0-9]{4}(?:\\.[1-9][0-9]*)?$' };
const evidenceReferencePattern = new RegExp(EXTRACTION_MODEL_SOURCE_REFERENCE.pattern, 'u');
export const isExtractionEvidenceReference = ref => typeof ref === 'string' && evidenceReferencePattern.test(ref);

export const EXTRACTION_MODEL_EVIDENCE = {
  type: 'array',
  minItems: 1,
  items: EXTRACTION_MODEL_SOURCE_REFERENCE,
  description: {
    zh: '首项为核心证据，后续为支持同一事项的其他正文消息编号。',
    en: 'List the primary evidence reference first, then the other source messages that support the same matter.',
  },
};
export const EXTRACTION_MODEL_DATE = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };

function splitEvidenceFragments(text) {
  const fragments = [];
  const closing = [];
  let start = 0;
  let hasText = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === closing.at(-1)) closing.pop();
    else if (brackets.has(char)) closing.push(brackets.get(char));
    const numericComma = char === ',' && /\d/u.test(text[index - 1] || '') && /\d/u.test(text[index + 1] || '');
    const spacedPeriod = char === '.' && /\s/u.test(text[index + 1] || '');
    if (!closing.length && hasText && (boundaries.test(char) || spacedPeriod)
      && !numericComma && index + 1 < text.length) {
      fragments.push(text.slice(start, index + 1));
      start = index + 1;
      hasText = false;
    } else if (!/\s/u.test(char)) hasText = true;
  }
  if (start < text.length) {
    const tail = text.slice(start);
    if (!tail.trim() && fragments.length) fragments[fragments.length - 1] += tail;
    else fragments.push(tail);
  }
  return fragments;
}

/** Add addresses to the model's view. Stored text retains its original spelling and spacing. */
export function formatExtractionEvidence(text, sourceRef, references) {
  references?.set(sourceRef, sourceRef);
  return splitEvidenceFragments(text).map((fragment, index) => {
    const ordinal = index + 1;
    references?.set(sourceRef + '.' + ordinal, sourceRef);
    return '〔' + ordinal + '〕' + fragment;
  }).join('');
}

export function locateExtractionEvidence(sourceRef, findMessage) {
  const [messageRef, ordinal] = sourceRef.split('.');
  const message = findMessage(messageRef);
  if (!message) return;
  const text = String(message.text);
  if (!ordinal) return { message, text, offset: 0 };
  const fragments = splitEvidenceFragments(text);
  const index = Number(ordinal) - 1;
  const fragment = fragments[index];
  if (fragment === undefined) return;
  const offset = fragments.slice(0, index).reduce((start, part) => start + part.length, 0);
  return { message, text: fragment, offset };
}

function normalizeSliceInput(value) {
  let norm = '';
  const origStart = [];
  const origEnd = [];
  let pendingSpaceStart = -1;
  let pendingSpaceEnd = -1;
  let index = 0;
  while (index < value.length) {
    const codePoint = value.codePointAt(index);
    const char = String.fromCodePoint(codePoint);
    const nextIndex = index + char.length;
    const normalized = char.normalize('NFKC').toLowerCase().replace(/[’‘]/gu, "'").replace(/[“”]/gu, '"');
    if (/^\s+$/u.test(normalized)) {
      if (norm.length > 0) {
        if (pendingSpaceStart < 0) pendingSpaceStart = index;
        pendingSpaceEnd = nextIndex;
      }
    } else {
      if (pendingSpaceStart >= 0) {
        norm += ' ';
        origStart.push(pendingSpaceStart);
        origEnd.push(pendingSpaceEnd);
        pendingSpaceStart = -1;
        pendingSpaceEnd = -1;
      }
      for (let k = 0; k < normalized.length; k++) {
        norm += normalized[k];
        origStart.push(index);
        origEnd.push(nextIndex);
      }
    }
    index = nextIndex;
  }
  return { norm, origStart, origEnd };
}

function findVerbatimSlice(text, needle) {
  if (!needle) return null;
  const exact = text.indexOf(needle);
  if (exact >= 0) {
    return { start: exact, end: exact + needle.length, text: needle, unique: text.indexOf(needle, exact + 1) < 0 };
  }
  const normalizedNeedle = normalizeSliceInput(needle).norm;
  if (!normalizedNeedle) return null;
  const { norm, origStart, origEnd } = normalizeSliceInput(text);
  const pos = norm.indexOf(normalizedNeedle);
  if (pos < 0) return null;
  const start = origStart[pos];
  const end = origEnd[pos + normalizedNeedle.length - 1];
  return {
    start,
    end,
    text: text.slice(start, end),
    unique: norm.indexOf(normalizedNeedle, pos + 1) < 0,
  };
}

/** Locate an entity quotation with formatting tolerance, returning the exact source slice. */
export function locateEntityEvidence(sourceRef, quote, findMessage) {
  const cleaned = String(quote ?? '').replace(/〔[1-9][0-9]*〕/gu, '').trim();
  if (!cleaned) return;
  const location = locateExtractionEvidence(sourceRef, findMessage);
  const direct = location && findVerbatimSlice(location.text, cleaned);
  if (direct) return { ...location, sourceRef, quote: direct.text };
  const [parentRef, ordinal] = sourceRef.split('.');
  if (!ordinal) return;
  const parent = locateExtractionEvidence(parentRef, findMessage);
  if (!parent) return;
  const match = findVerbatimSlice(parent.text, cleaned);
  if (!match) return;
  if (match.unique) {
    let offset = 0;
    for (const [index, text] of splitEvidenceFragments(parent.text).entries()) {
      if (match.start >= offset && match.end <= offset + text.length) {
        return { message: parent.message, text, offset, sourceRef: parentRef + '.' + (index + 1), quote: match.text };
      }
      offset += text.length;
    }
  }
  return { message: parent.message, text: parent.text, offset: 0, sourceRef: parentRef, quote: match.text };
}

const namesakeBefore = /(?:另(?:外)?一[个位](?:同名的)?(?:\s*(?:名叫|叫))?|第[二2][个位]|(?:(?:两|二|2|多|几|好几|那[两二2])[个位名]?)?(?:同名|重名)(?:的)?(?:\s*(?:名叫|叫))?|都叫|\b(?:another|other|second)\s+(?:(?:person\s+)?(?:named|called)\s+)?|\b(?:two|both|several|multiple)\s+(?:(?:people|persons|friends|colleagues|guys|men|women)\s+)?(?:named|called)\s+|\bboth\s+(?:named|called)\s+|\bnamesake\s+)\s*[“"'「『]?$/iu;
const namesakeAfter = /^\s*[（(]\s*(?:另(?:外)?一[个位](?:人|同名者)?|第[二2][个位]人?|(?:the\s+)?(?:other|second)(?:\s+(?:one|person))?)\s*[）)]/iu;

export function hasAdjacentNamesakeCue(text, start, end) {
  const value = String(text ?? '');
  return namesakeBefore.test(value.slice(0, start)) || namesakeAfter.test(value.slice(end));
}

export function hasAdjacentNamesakeCueForQuote(text, quote, name = '') {
  const value = String(text ?? '');
  const cleaned = String(quote ?? '').replace(/〔[1-9][0-9]*〕/gu, '').trim();
  if (!cleaned) return false;
  const targetName = String(name ?? '').trim();
  const checkSpan = (start, end) => {
    if (hasAdjacentNamesakeCue(value, start, end)) return true;
    if (targetName && targetName !== cleaned) {
      const slice = value.slice(start, end);
      for (let inner = slice.indexOf(targetName); inner >= 0; inner = slice.indexOf(targetName, inner + 1)) {
        if (hasAdjacentNamesakeCue(value, start + inner, start + inner + targetName.length)) return true;
      }
    }
    return false;
  };
  let matched = false;
  for (let index = value.indexOf(cleaned); index >= 0; index = value.indexOf(cleaned, index + 1)) {
    matched = true;
    if (checkSpan(index, index + cleaned.length)) return true;
  }
  if (!matched) {
    const slice = findVerbatimSlice(value, cleaned);
    if (slice && checkSpan(slice.start, slice.end)) return true;
  }
  return false;
}

/** Validate and resolve entity declaration evidence, tolerating optional non-person evidence and same-window siblings. */
export function resolveEntityEvidence(evidence, { isPerson, findMessage, messages, english = false, validateFields } = {}) {
  if (evidence == null) return { evidence, location: undefined };
  if (!isPerson) {
    try {
      validateFields?.(evidence, ['sourceRef', 'quote'], [], 'entities.evidence', english);
      const { sourceRef, quote } = evidence;
      if (!isExtractionEvidenceReference(sourceRef) || typeof quote !== 'string' || !quote.trim()) {
        return { evidence: undefined, location: undefined };
      }
      if (!findMessage) return { evidence, location: undefined };
      const location = locateEntityEvidence(sourceRef, quote, findMessage);
      return location
        ? { evidence: { sourceRef: location.sourceRef, quote: location.quote ?? quote }, location }
        : { evidence: undefined, location: undefined };
    } catch {
      return { evidence: undefined, location: undefined };
    }
  }
  if (validateFields) validateFields(evidence, ['sourceRef', 'quote'], [], 'entities.evidence', english);
  else if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new Error(english ? 'Entity evidence requires a valid source reference and quotation.' : '实体原话锚点无效。');
  }
  const { sourceRef, quote } = evidence;
  if (!isExtractionEvidenceReference(sourceRef) || typeof quote !== 'string' || !quote.trim()) {
    throw new Error(english ? 'Entity evidence requires a valid source reference and quotation.' : '实体原话锚点无效。');
  }
  if (!findMessage) return { evidence, location: undefined };
  let location = locateEntityEvidence(sourceRef, quote, findMessage);
  if (!location && Array.isArray(messages)) {
    const cited = findMessage(sourceRef.split('.')[0]);
    if (cited) {
      const citedWindow = String(cited.archiveWindowId ?? '').trim();
      const citedWorld = personWorldKey(cited);
      const siblingHits = [];
      for (const msg of messages) {
        if (msg === cited || String(msg.archiveWindowId ?? '').trim() !== citedWindow || personWorldKey(msg) !== citedWorld) continue;
        const found = locateEntityEvidence(msg.memoryRef, quote, findMessage);
        if (found) siblingHits.push(found);
      }
      if (siblingHits.length === 1 || (siblingHits.length > 1 && !siblingHits.some(hit => hasAdjacentNamesakeCueForQuote(hit.message.text, hit.quote)))) {
        location = siblingHits[0];
      }
    }
  }
  if (!location) {
    throw new Error(english ? `The entity quotation must appear verbatim in ${sourceRef}.` : `实体引文应逐字出现在所引用的 ${sourceRef} 中。`);
  }
  return { evidence: { sourceRef: location.sourceRef, quote: location.quote ?? quote }, location };
}

/** Resolve whole-message and fragment references to the same archived source. */
export function decodeExtractionEvidence(candidate, references) {
  if (!references || !Object.hasOwn(candidate, 'evidence')) return candidate;
  const { evidence, sourceRefs: suppliedSourceRefs, ...rest } = candidate;
  const listed = Array.isArray(evidence);
  const support = Array.isArray(evidence?.support) ? evidence.support : [];
  const supplied = listed ? evidence : [evidence?.primary, ...support];
  const sourceRefs = [...new Set(supplied.flatMap(ref => {
    if (typeof ref !== 'string') return [];
    const sourceRef = references.get(ref) || ref.split('.')[0];
    return references.has(sourceRef) ? [sourceRef] : [];
  }))];
  const validShape = listed ? supplied.length > 0 : evidence && typeof evidence === 'object'
    && Object.keys(evidence).length === 2 && Object.hasOwn(evidence, 'primary')
    && Object.hasOwn(evidence, 'support') && Array.isArray(evidence.support);
  const sameSources = !Object.hasOwn(candidate, 'sourceRefs') || (Array.isArray(suppliedSourceRefs)
    && suppliedSourceRefs.length === sourceRefs.length && suppliedSourceRefs.every((ref, index) => ref === sourceRefs[index]));
  if (!validShape || !sameSources || !supplied.every(ref => references.has(ref))) {
    // Old failed drafts also carry the known message IDs for source tracking.
    // Preserve a conflicting list so a second decode cannot hide the conflict.
    return { ...candidate, sourceRefs: Object.hasOwn(candidate, 'sourceRefs') ? suppliedSourceRefs : sourceRefs };
  }
  return { ...rest, sourceRefs };
}
