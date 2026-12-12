import { entityLabelMatches } from '@suzu-memory/core';

const clean = value => String(value ?? '').trim();
const WIRE_PERSON_TOKEN_SPLIT = /(⟦[PE][0-9]+⟧)/gu;
const HAN_CHAR = /\p{Script=Han}/u;
const zhWordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const singleHanFollowingSuffix = /^(?:阿姨|叔叔|大叔|大爷|大妈|奶奶|爷爷|哥哥|姐姐|弟弟|妹妹|老师|医生|大夫|师傅|老板|主任|经理|先生|女士|小姐|同学|哥|姐|弟|妹|总|董|局|长|们)/u;

export function replaceNameSafely(text, oldName, newName) {
  if (typeof text !== 'string' || !oldName || oldName === newName || !text.includes(oldName)) return text;
  const oldChars = [...oldName];
  const hasHan = HAN_CHAR.test(oldName);
  const isSingleHan = oldChars.length === 1 && hasHan;
  const isMultiHan = oldChars.length > 1 && hasHan;
  const checkExistingNew = Boolean(newName && newName.includes(oldName));
  const oldEndsWithPlural = oldName.endsWith('们');

  const parts = text.split(WIRE_PERSON_TOKEN_SPLIT);
  let changed = false;
  for (let p = 0; p < parts.length; p += 2) {
    const seg = parts[p];
    if (!seg || !seg.includes(oldName)) continue;

    let existingNewSpans = null;
    if (checkExistingNew) {
      existingNewSpans = [];
      for (let idx = seg.indexOf(newName); idx >= 0; idx = seg.indexOf(newName, idx + 1)) {
        existingNewSpans.push([idx, idx + newName.length]);
      }
    }

    let wordStarts = null, wordEnds = null, multiCharWords = null;
    if (hasHan) {
      wordStarts = new Set();
      wordEnds = new Set();
      multiCharWords = [];
      for (const piece of zhWordSegmenter.segment(seg)) {
        const wStart = piece.index;
        const wEnd = wStart + piece.segment.length;
        wordStarts.add(wStart);
        wordEnds.add(wEnd);
        if ([...piece.segment].length > 1) multiCharWords.push([wStart, wEnd]);
      }
    }

    let result = '';
    let cursor = 0;
    let segChanged = false;
    for (const { start, end } of entityLabelMatches(seg, oldName)) {
      if (start < cursor) continue;
      if (existingNewSpans?.some(([ns, ne]) => start >= ns && end <= ne)) continue;
      if (isSingleHan) {
        if (!wordStarts.has(start) || !wordEnds.has(end)) continue;
        if (singleHanFollowingSuffix.test(seg.slice(end))) continue;
      } else if (isMultiHan) {
        if (multiCharWords.some(([ws, we]) => ws < start && start < we)) continue;
        if (!oldEndsWithPlural && seg[end] === '们') continue;
      }
      result += seg.slice(cursor, start) + newName;
      cursor = end;
      segChanged = true;
    }
    if (segChanged) {
      parts[p] = result + seg.slice(cursor);
      changed = true;
    }
  }
  return changed ? parts.join('') : text;
}

function replacePersonField(person, oldName, newName) {
  if (!person || typeof person !== 'object' || Array.isArray(person) || typeof person.name !== 'string') return person;
  if (clean(person.name) === clean(oldName)) return person.name === newName ? person : { ...person, name: newName };
  const replaced = replaceNameSafely(person.name, oldName, newName);
  return replaced === person.name ? person : { ...person, name: replaced };
}

export function replaceDraftName(draft, oldName, newName) {
  if (!draft || typeof draft !== 'object' || !oldName || oldName === newName) return draft;
  const next = { ...draft };
  for (const field of ['title', 'content', 'label']) {
    if (typeof next[field] === 'string') next[field] = replaceNameSafely(next[field], oldName, newName);
  }
  if (next.subject) next.subject = replacePersonField(next.subject, oldName, newName);
  if (Array.isArray(next.actors)) {
    next.actors = next.actors.map(actor => {
      if (!actor?.person) return actor;
      const person = replacePersonField(actor.person, oldName, newName);
      return person === actor.person ? actor : { ...actor, person };
    });
  }
  if (next.target && typeof next.target === 'object' && !Array.isArray(next.target)) {
    let target = replacePersonField(next.target, oldName, newName);
    if (target.counterpart) {
      const counterpart = replacePersonField(target.counterpart, oldName, newName);
      if (counterpart !== target.counterpart) target = { ...target, counterpart };
    }
    if (target.judgment?.samePerson) {
      const claim = target.judgment.samePerson;
      const claimPerson = replacePersonField(claim.person, oldName, newName);
      const anchors = Array.isArray(claim.anchors)
        ? claim.anchors.map(a => { const p = replacePersonField(a?.person, oldName, newName); return p === a?.person ? a : { ...a, person: p }; })
        : claim.anchors;
      if (claimPerson !== claim.person || anchors !== claim.anchors) {
        target = { ...target, judgment: { ...target.judgment, samePerson: { ...claim, person: claimPerson, anchors } } };
      }
    }
    next.target = target;
  }
  return next;
}
