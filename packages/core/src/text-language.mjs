/** Determine the default language from Han characters and English words. */
export function detectTextLanguage(value) {
  const text = String(value ?? '');
  const han = (text.match(/\p{Script=Han}/gu) || []).length;
  const latin = (text.match(/[A-Za-z]+/gu) || []).length;
  if (!han && !latin) return 'unknown';
  if (!han) return 'en';
  if (!latin) return 'zh';
  return Math.min(han, latin) / (han + latin) >= 0.25 ? 'mixed' : han > latin ? 'zh' : 'en';
}

export function memoryTextLanguage(memories) {
  return detectTextLanguage(memories.map(({ title, content }) =>
    [title?.text ?? title, content?.text ?? content].filter(Boolean).join('\n')).join('\n'));
}
