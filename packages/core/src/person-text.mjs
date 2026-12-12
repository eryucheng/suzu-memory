const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const open = '⟦';
const close = '⟧';
const isEscapable = char => char === '\\' || char === open || char === close;
const isDigit = char => char >= '0' && char <= '9';

export function normalizePersonText(value) {
  const { text, personSpans = [] } = typeof value === 'string' ? { text: value } : value ?? {};
  if (typeof text !== 'string' || !text.isWellFormed() || !Array.isArray(personSpans)) {
    throw new TypeError('Person text requires a well-formed string and a list of person spans.');
  }
  if (!personSpans.length) return { text, personSpans: [] };
  const boundaries = new Set([...graphemes.segment(text)].map(item => item.index));
  boundaries.add(text.length);
  let previousEnd = 0;
  return { text, personSpans: personSpans.map(span => {
    const { start_utf16: start, end_utf16: end, entity_id: entity } = span ?? {};
    if (!boundaries.has(start) || !boundaries.has(end) || start < previousEnd || start >= end
      || typeof entity !== 'string' || !entity || entity !== entity.trim()) {
      throw new RangeError('Person spans require ordered, nonempty, disjoint grapheme ranges and a stable entity ID.');
    }
    previousEnd = end;
    return { start_utf16: start, end_utf16: end, entity_id: entity };
  }) };
}

export function createPersonTextAccessor(value) {
  const { text, personSpans } = normalizePersonText(value);
  const boundaries = [];
  let span = 0;
  for (const { index } of graphemes.segment(text)) {
    while (personSpans[span]?.end_utf16 <= index) span++;
    if (!personSpans[span] || index <= personSpans[span].start_utf16) boundaries.push(index);
  }
  boundaries.push(text.length);
  const offsets = new Set(boundaries);
  const checkOffset = offset => {
    if (!offsets.has(offset)) throw new RangeError('Person text offset must be a grapheme boundary outside person spans.');
  };
  const slice = (start, end = text.length) => {
    checkOffset(start);
    checkOffset(end);
    if (end < start) throw new RangeError('Person text slice ends before it starts.');
    return { text: text.slice(start, end), personSpans: personSpans
      .filter(item => item.start_utf16 >= start && item.end_utf16 <= end)
      .map(item => ({ ...item, start_utf16: item.start_utf16 - start, end_utf16: item.end_utf16 - start })) };
  };
  return { slice, boundaries, page(start, maxUtf16) {
    checkOffset(start);
    if (!Number.isSafeInteger(maxUtf16) || maxUtf16 < 0) throw new RangeError('Person text page budget must be a nonnegative integer.');
    const maximum = start + maxUtf16;
    let left = 0, right = boundaries.length;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (boundaries[middle] <= maximum) left = middle + 1;
      else right = middle;
    }
    const end = boundaries[left - 1];
    return { ...slice(start, end), nextOffset: end, done: end === text.length };
  } };
}

export function slicePersonText(value, start, end) {
  return createPersonTextAccessor(value).slice(start, end);
}

export function personTextEntityIds(value) {
  return [...new Set(normalizePersonText(value).personSpans.map(span => span.entity_id))];
}

export function joinPersonText(values, separator = '') {
  let text = '';
  const personSpans = [];
  for (const [index, value] of values.entries()) {
    if (index) text += separator;
    const part = normalizePersonText(value);
    for (const span of part.personSpans) personSpans.push({ ...span,
      start_utf16: span.start_utf16 + text.length, end_utf16: span.end_utf16 + text.length });
    text += part.text;
  }
  return { text, personSpans };
}

export function renderPersonText(value, labelFor) {
  const { text, personSpans } = normalizePersonText(value);
  let cursor = 0;
  let rendered = '';
  for (const { start_utf16: start, end_utf16: end, entity_id: id } of personSpans) {
    const literal = text.slice(start, end);
    rendered += text.slice(cursor, start) + (labelFor(id, literal) || literal);
    cursor = end;
  }
  return rendered + text.slice(cursor);
}

function escapeText(text) {
  let wire = '';
  for (const char of text) wire += isEscapable(char) ? '\\' + char : char;
  return wire;
}

export function isPersonReference(value) {
  return typeof value === 'string' && value[0] === 'P' && value[1] >= '1' && value[1] <= '9'
    && [...value.slice(2)].every(isDigit);
}

export function encodePersonText(value, referenceFor, coordinates, acceptsReference = isPersonReference) {
  const { text, personSpans } = normalizePersonText(value);
  let cursor = 0;
  let wire = '';
  let replacement = '';
  const replacementSpans = [];
  const appendLiteral = (start, end) => {
    if (!coordinates) { wire += escapeText(text.slice(start, end)); return; }
    for (let offset = start; offset < end; offset++) {
      const char = text[offset];
      if (isEscapable(char)) coordinates.push({ wireStart: wire.length, wireEnd: wire.length + 2, start: offset, end: offset + 1 });
      wire += isEscapable(char) ? '\\' + char : char;
    }
  };
  for (const { start_utf16: start, end_utf16: end, entity_id: entity } of personSpans) {
    const reference = referenceFor(entity);
    if (!acceptsReference(reference)) throw new RangeError('Unassigned person entity: ' + entity);
    const literal = text.slice(cursor, start);
    appendLiteral(cursor, start);
    const token = open + reference + close;
    coordinates?.push({ wireStart: wire.length, wireEnd: wire.length + token.length, start, end });
    wire += token;
    replacement += literal;
    replacementSpans.push({ start_utf16: replacement.length, end_utf16: replacement.length + 1, entity_id: entity });
    replacement += '人';
    cursor = end;
  }
  // A valid source range can cover a separator that kept a combining mark apart.
  // Require the surrounding literal to keep its boundary with an ordinary person label.
  if (replacementSpans.length) {
    try { normalizePersonText({ text: replacement + text.slice(cursor), personSpans: replacementSpans }); }
    catch { throw new RangeError('A person reference would change the surrounding grapheme boundaries.'); }
  }
  appendLiteral(cursor, text.length);
  return wire;
}

export function personTextWireView(value, referenceFor) {
  const coordinates = [];
  const text = encodePersonText(value, referenceFor, coordinates);
  const accessor = createPersonTextAccessor(value);
  const originalOffset = offset => {
    let delta = 0;
    for (const span of coordinates) {
      if (offset <= span.wireStart) break;
      if (offset < span.wireEnd) return -1;
      delta = span.end - span.wireEnd;
    }
    return offset + delta;
  };
  return { text, slice(start, end) { return accessor.slice(originalOffset(start), originalOffset(end)); } };
}

export function decodePersonText(wire, entityFor, labelFor = () => '人物', declarationFor) {
  if (typeof wire !== 'string' || !wire.isWellFormed()) throw new TypeError('Model person text must be a well-formed string.');
  let text = '';
  const personSpans = [];
  for (let cursor = 0; cursor < wire.length;) {
    const char = wire[cursor];
    if (char === '\\' && isEscapable(wire[cursor + 1])) {
      text += wire[cursor + 1];
      cursor += 2;
      continue;
    }
    const prefix = wire[cursor + 1];
    if (char === open && (prefix === 'P' && entityFor || prefix === 'E' && declarationFor) && isDigit(wire[cursor + 2])) {
      let end = cursor + 3;
      while (isDigit(wire[end])) end++;
      if (wire[end] === close) {
        const reference = wire.slice(cursor + 1, end);
        const declaration = prefix === 'E' && reference[1] !== '0' && declarationFor(reference);
        if (prefix === 'E' && !declaration) {
          text += wire.slice(cursor, end + 1);
          cursor = end + 1;
          continue;
        }
        if (declaration) {
          const label = declaration.name;
          if (typeof label !== 'string' || !label.trim()) throw new TypeError('Person references require nonempty readable labels.');
          const start = text.length;
          text += label;
          if (declaration.entityId != null) {
            if (typeof declaration.entityId !== 'string' || !declaration.entityId) {
              throw new RangeError('Unassigned person reference: ' + reference);
            }
            personSpans.push({ start_utf16: start, end_utf16: text.length, entity_id: declaration.entityId });
          }
          cursor = end + 1;
          continue;
        }
        const entity = isPersonReference(reference) && entityFor(reference);
        if (typeof entity !== 'string' || !entity) throw new RangeError('Unassigned person reference: ' + reference);
        const start = text.length;
        const label = labelFor(entity);
        if (typeof label !== 'string' || !label.trim()) throw new TypeError('Person references require nonempty readable labels.');
        text += label;
        personSpans.push({ start_utf16: start, end_utf16: text.length, entity_id: entity });
        cursor = end + 1;
        continue;
      }
    }
    text += char;
    cursor++;
  }
  return normalizePersonText({ text, personSpans });
}
