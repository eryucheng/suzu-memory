export const ENTITY_KINDS = Object.freeze(['person', 'agent', 'place', 'organization', 'object', 'work', 'animal', 'concept']);
export const normalizedEntityName = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
export const entityNameKey = value => normalizedEntityName(value).toLocaleLowerCase('zh-CN');
export const entityNameKeys = entity => [...new Set([entity.canonical_name ?? entity.canonicalName, ...(entity.aliases || [])].map(entityNameKey).filter(Boolean))];

export const entityLabelKey = value => normalizedEntityName(value).toLowerCase().replace(/’/gu, "'");

export function* entityLabelMatches(text, label) {
  if (!label) return;
  const startsWithWord = /^[\p{Script=Latin}\p{N}_]/u.test(label);
  const endsWithWord = /[\p{Script=Latin}\p{N}_]$/u.test(label);
  const wordCharacter = /[\p{Script=Latin}\p{N}_]/u;
  for (let index = text.indexOf(label); index >= 0; index = text.indexOf(label, index + 1)) {
    const before = text[index - 1] || '';
    const after = text[index + label.length] || '';
    if ((!startsWithWord || !wordCharacter.test(before)) && (!endsWithWord || !wordCharacter.test(after))) {
      yield { start: index, end: index + label.length };
    }
  }
}

export const entityLabelOccurs = (text, label) => !entityLabelMatches(text, label).next().done;

const personWords = new Intl.Segmenter('zh', { granularity: 'word' });

export function personNameTerms(value) {
  const words = [...personWords.segment(normalizedEntityName(value))];
  const names = new Set();
  for (const [index, word] of words.entries()) if (word.isWordLike) {
    let name = word.segment;
    names.add(name);
    for (let next = index + 1; next < words.length && next < index + 9; next++) {
      if (!words[next].isWordLike && words[next].segment.trim()) break;
      name += words[next].segment;
      if (words[next].isWordLike) names.add(name);
    }
  }
  return [...names];
}
