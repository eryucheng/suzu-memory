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

/** Correct a fragment address only when its parent contains one exact occurrence. */
export function locateEntityEvidence(sourceRef, quote, findMessage) {
  const location = locateExtractionEvidence(sourceRef, findMessage);
  if (location?.text.includes(quote)) return { ...location, sourceRef };
  const [parentRef, ordinal] = sourceRef.split('.');
  if (!ordinal) return;
  const parent = locateExtractionEvidence(parentRef, findMessage);
  if (!parent) return;
  const start = parent.text.indexOf(quote);
  if (start < 0 || parent.text.indexOf(quote, start + 1) !== -1) return;
  let offset = 0;
  for (const [index, text] of splitEvidenceFragments(parent.text).entries()) {
    if (start >= offset && start + quote.length <= offset + text.length) {
      return { message: parent.message, text, offset, sourceRef: parentRef + '.' + (index + 1) };
    }
    offset += text.length;
  }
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
