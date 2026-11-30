export function extractionJsonText(value) {
  const text = String(value ?? '').trim();
  return (text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu)?.[1] ?? text).trim();
}

function readJson(text) {
  try { return JSON.parse(text); }
  catch { return undefined; }
}

// Recover complete drafts and the boundary of a single unclosed object. Native
// JSON parsing and the normal extraction validator still own the recovered data.
export function recoverStructuredDraft(value, field) {
  if (typeof value !== 'string') return null;
  const text = extractionJsonText(value);
  const fieldName = JSON.stringify(field);
  const stringToken = /"(?:[^"\\]|\\.)*"/suy;
  const stack = [], itemEnds = [];
  let arrayStart = -1, arrayEnd = -1, missingBrace = -1;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      stringToken.lastIndex = index;
      const token = stringToken.exec(text);
      if (!token) break;
      if (arrayStart < 0 && stack.length === 1 && stack[0] === '{' && token[0] === fieldName) {
        const opening = /^\s*:\s*\[/u.exec(text.slice(stringToken.lastIndex));
        if (opening) arrayStart = stringToken.lastIndex + opening[0].length - 1;
      }
      index = stringToken.lastIndex - 1;
      continue;
    }
    if (char === '[' || char === '{') {
      stack.push(char);
      continue;
    }
    if (char !== ']' && char !== '}') continue;
    const inDrafts = arrayStart >= 0 && index > arrayStart && arrayEnd < 0;
    if (char === ']' && inDrafts && stack.at(-1) === '{' && stack.at(-2) === '[' && missingBrace < 0) {
      missingBrace = index;
      stack.pop();
    }
    if (stack.pop() !== (char === ']' ? '[' : '{')) break;
    if (inDrafts && char === '}' && stack.length === 2) itemEnds.push(index + 1);
    if (inDrafts && char === ']' && stack.length === 1) arrayEnd = index;
  }
  if (missingBrace >= 0) {
    const output = readJson(text.slice(0, missingBrace) + '}' + text.slice(missingBrace));
    if (Array.isArray(output?.[field])) return { output };
  }
  if (!itemEnds.length) return null;
  const output = readJson(text.slice(0, arrayStart) + '[]}');
  if (!output || !Array.isArray(output[field])) return null;
  let cursor = arrayStart + 1;
  const separator = /\s*,\s*/uy;
  for (const end of itemEnds) {
    const item = readJson(text.slice(cursor, end));
    if (!item || Array.isArray(item) || typeof item !== 'object') break;
    output[field].push(item);
    cursor = end;
    separator.lastIndex = cursor;
    if (!separator.exec(text)) break;
    cursor = separator.lastIndex;
  }
  if (!output[field].length) return null;
  const remainder = text.slice(cursor, arrayEnd < 0 ? undefined : arrayEnd).trim();
  return { output, ...(remainder && { remainder }) };
}
