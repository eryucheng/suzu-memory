import { isStructuredStateMemory as structuredStateNode, legacyGoalCalendarDate, modelTimestampLabel,
  MEMORY_EXPLANATORY_RELATIONS, createPersonTextAccessor, createPersonModelCodec, createPersonFactView,
  joinPersonText, normalizePersonText, memoryPersonText, personTextEntityIds, personWorldKey,
  renderPersonText, mergePersonModelTables, visiblePersonRoleLabels, personModelRoleLabel } from '@suzu-memory/core';
import { createHash } from 'node:crypto';
import { memoryCalendarRange, memoryRecordedCalendarDate } from './temporal-ranking.mjs';
const clean = value => String(value ?? '').trim();
const recallWording = {
  zh: {
    colon: '：', separator: '；', to: ' 至 ', unknownTime: '时间未知', speaker: { agent: '我', other: '对方' },
    reality: { dream: '梦境', fictional: '虚构', hypothetical: '假设', roleplay: '角色扮演', unknown: '现实属性未知' },
    closed: { interrupted: '已中断', completed: '已完成', cancelled: '已取消', ended: '已结束', retired: '不再适用' },
    kinds: { episode: '事件摘要', topic: '主题汇总' }, active: { in_progress: '进行中', paused: '已暂停' },
    reported: '自述', inferred: '推断', established: '已确立', behavior: '单次行为', hearsay: '转述',
    authorities: { subject_firsthand: '自述', participant_firsthand: '参与者陈述', direct_observation: '观察记录',
      external_record: '外部记录', verbatim_record: '逐字记录', hearsay: '转述' },
    evidenceSeparator: '、', about: name => '关于' + name, namedLabel: (label, name) => label + '（关于' + name + '）',
    selfReport: name => name + '自述', date: '日期', superseded: '已取代（旧版本）', disputed: '存在争议',
    range: '事件期间', month: '事件月份', year: '事件年份', week: '事件周', dates: '事件日期范围',
    eventDate: '事件日期', eventTime: '事件时间', sourceDate: '来源发言日', sourceDates: '多条来源的发言日期',
    relativeAnchor: '（相对时间的基准）', resolved: label => '已换算' + label, knownAt: '获知时间', recordedAt: '记录时间',
    stateDate: '状态记录日期', stateFrom: '状态生效时间', endedAt: '结束时间', status: '状态',
    exception: '适用范围：局部例外', evidence: '相关原话：', missing: '未找到与这条记忆直接关联的原话证据。',
    laterReport: '后续补充',
    record: '记忆编号', relation: MEMORY_EXPLANATORY_RELATIONS,
  },
  en: {
    colon: ': ', separator: '; ', to: ' to ', unknownTime: 'Time unknown', speaker: { agent: 'Agent', other: 'User' },
    reality: { dream: 'Dream', fictional: 'Fictional', hypothetical: 'Hypothetical', roleplay: 'Roleplay', unknown: 'Scope unknown' },
    closed: { interrupted: 'Interrupted', completed: 'Completed', cancelled: 'Cancelled', ended: 'Ended', retired: 'No longer applicable' },
    kinds: { episode: 'Event summary', topic: 'Topic summary' }, active: { in_progress: 'In progress', paused: 'Paused' },
    reported: 'Self-report', inferred: 'Inference', established: 'Established', behavior: 'Single observed action', hearsay: 'Secondhand account',
    authorities: { subject_firsthand: 'Self-report', participant_firsthand: 'Participant account', direct_observation: 'Direct observation',
      external_record: 'External record', verbatim_record: 'Verbatim record', hearsay: 'Secondhand account' },
    evidenceSeparator: ', ', about: name => 'About ' + name, namedLabel: (label, name) => label + ' about ' + name,
    selfReport: name => name ? 'Self-report by ' + name : 'Self-report', date: 'Date', superseded: 'Superseded', disputed: 'Disputed',
    range: 'Event duration', month: 'Event month', year: 'Event year', week: 'Event week', dates: 'Possible event dates',
    eventDate: 'Event date', eventTime: 'Event time', sourceDate: 'Source message date', sourceDates: 'Source message dates',
    relativeAnchor: ' (anchor for relative wording)', resolved: label => 'Resolved ' + label[0].toLowerCase() + label.slice(1),
    knownAt: 'Reported at', recordedAt: 'Recorded at',
    stateDate: 'State recorded on', stateFrom: 'State effective from', endedAt: 'Ended at', status: 'Status',
    exception: 'Scope: local exception', evidence: 'Related quotations:', missing: 'No directly linked quotation found.',
    laterReport: 'Later update',
    record: 'Memory reference', relation: { causes: 'Cause', reason_for: 'Reason for the decision', condition_for: 'Condition' },
  },
};
const wording = language => language === 'en' ? recallWording.en : recallWording.zh;
export const closedStateLabel = (phase, language) => wording(language).closed[phase] || '';

export function boundedText(value, maximum) {
  const text = clean(value)
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/giu, "")
    .replace(/<local-command-(?:caveat|stdout)>[\s\S]*?<\/local-command-(?:caveat|stdout)>/giu, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, "")
    .split(/\r?\n/gu)
    .filter((line) => clean(line) !== "NO_REPLY")
    .join("\n")
    .trim();
  if (text.length <= maximum) return text;
  return `${text.slice(0, Math.max(1, maximum - 1)).trimEnd()}…`;
}

function sanitizeRecallText(value) {
  if (!value.personSpans.length) return boundedText(value.text, Infinity);
  const replacements = /<system-reminder>[\s\S]*?<\/system-reminder>|<local-command-(?:caveat|stdout)>[\s\S]*?<\/local-command-(?:caveat|stdout)>|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]|^[^\S\r\n]*NO_REPLY[^\S\r\n]*$|\r(?=\n)/gimu;
  const { text, personSpans } = value;
  const edits = [...text.matchAll(replacements)].map(match => ({ start: match.index, end: match.index + match[0].length }));
  let offset = 0, cleaned = '';
  for (const { start, end } of edits) {
    cleaned += text.slice(offset, start);
    offset = end;
  }
  cleaned += text.slice(offset);
  const leading = cleaned.length - cleaned.trimStart().length;
  const mapped = point => point - leading - edits.filter(edit => edit.end <= point)
    .reduce((total, { start, end }) => total + end - start, 0);
  return normalizePersonText({ text: cleaned.trim(), personSpans: personSpans.filter(span =>
    !edits.some(edit => edit.start < span.end_utf16 && span.start_utf16 < edit.end))
    .map(span => ({ ...span, start_utf16: mapped(span.start_utf16), end_utf16: mapped(span.end_utf16) }))
    .filter(span => span.start_utf16 >= 0 && span.end_utf16 <= cleaned.trim().length) });
}

export function joinBoundedSections(values, maximum) {
  const sections = values.map(clean).filter(Boolean);
  if (!sections.length) return "";
  const joined = sections.join("\n");
  const limit = Math.max(1, Math.trunc(Number(maximum) || 1));
  if (joined.length <= limit) return joined;
  const separatorChars = Math.max(0, sections.length - 1);
  const available = limit - separatorChars;
  if (available < sections.length) return boundedText(joined, limit);
  const limits = allocateTextLengths(sections.map(section => section.length), available);
  return sections.map((section, index) => boundedText(section, limits[index])).join("\n");
}

function allocateTextLengths(lengths, available) {
  const limits = new Array(lengths.length);
  const shortestFirst = lengths.map((length, index) => ({ length, index })).sort((a, b) => a.length - b.length);
  for (const [position, { length, index }] of shortestFirst.entries()) {
    const limit = Math.min(length, Math.floor(available / (lengths.length - position)));
    limits[index] = limit;
    available -= limit;
  }
  return limits;
}

function timestampLabel(timestamp, timeZone, language) {
  return modelTimestampLabel(timestamp, timeZone) || (language === 'en' ? 'Time unknown' : '时间不详');
}

function realityLabel(node, copy) {
  const label = copy.reality[node.world_frame === 'dream' ? 'dream' : node.reality];
  return label ? '[' + label + '] ' : '';
}

function formatUtterance(node, options) {
  const copy = wording(options.language);
  const speaker = node.metadata?.speaker || options.actorNames?.get(node.subject_key)
    || (node.subject_role === 'agent' ? copy.speaker.agent : copy.speaker.other);
  const time = node.metadata?.sourceTimeKnown === false ? copy.unknownTime
    : timestampLabel(node.event_start || node.recorded_at, options.timeZone, options.language);
  return `${realityLabel(node, copy)}[${time}] ${speaker}${copy.colon}${boundedText(node.content, options.maximumMessageChars ?? options.maximumContextChars)}`;
}

function calendarRangeLabel(node, timeZone, copy) {
  const range = memoryCalendarRange(node, timeZone);
  if (!range) return '';
  if (range.spansRange) return copy.range + copy.colon + range.startDate + copy.to + range.endDate;
  if (range.precision === 'month') return copy.month + copy.colon + range.startDate.slice(0, 7);
  if (range.precision === 'year') return copy.year + copy.colon + range.startDate.slice(0, 4);
  return (range.precision === 'week' ? copy.week : copy.dates) + copy.colon + range.startDate + copy.to + range.endDate;
}

function eventCalendarLabel(node, options, copy) {
  if (node.metadata?.sourceTimeKnown === false) return '';
  const range = calendarRangeLabel(node, options.timeZone, copy);
  if (node.kind === 'episode' && range) return range;
  if (node.event_date) return copy.eventDate + copy.colon + node.event_date;
  if (node.event_start) {
    const timestamp = value => timestampLabel(value, options.timeZone, options.language);
    return copy.eventTime + copy.colon + timestamp(node.event_start) + (node.event_end ? copy.to + timestamp(node.event_end) : '');
  }
  return range;
}

function recallCalendarLabels(node, options, copy) {
  const calendar = eventCalendarLabel(node, options, copy);
  const source = options.sourceDatesByMemoryId?.get(node.id);
  if (!source) return { calendar, sourceLine: '' };
  const resolved = calendar ? copy.resolved(calendar) : '';
  if (source.anchorDate) return {
    calendar: resolved,
    sourceLine: copy.sourceDate + copy.colon + source.anchorDate + (calendar ? copy.relativeAnchor : ''),
  };
  const label = source.dates.size === 1 ? copy.sourceDate : copy.sourceDates;
  return { calendar: resolved, sourceLine: label + copy.colon + [...source.dates].sort().join(copy.evidenceSeparator) };
}

function formatEvidenceMemory(node, options) {
  if (node.kind === "utterance") return formatUtterance(node, options);
  const copy = wording(options.language);
  const time = node.metadata?.sourceTimeKnown === false ? copy.unknownTime : calendarRangeLabel(node, options.timeZone, copy)
    || node.event_date || timestampLabel(node.event_start || node.recorded_at, options.timeZone, options.language);
  return `[${time}] ${formatStatement(node, options, options.maximumMessageChars ?? options.maximumContextChars)}`;
}

function stateEvidenceNature(node, copy) {
  if (!node || ["not_applicable", "unspecified", ""].includes(clean(node.state_family))) {
    return "";
  }
  const layer = clean(node.representation_layer);
  return ['reported', 'inferred', 'established'].includes(layer) ? copy[layer] : '';
}

function sourceEvidenceNature(node, options, copy) {
  if (!node || node.kind === "utterance") return "";
  if (node.metadata?.preferenceEvidence?.kind === "single_behavior") return copy.behavior;
  if (node.metadata?.stateEvidence?.kind === "report" || node.metadata?.preferenceEvidence?.kind === "report") return copy.hearsay;
  const authorities = new Set(
    options.sourceAuthoritiesByMemoryId?.get(node.id) || [],
  );
  if (node.evidence_mode === "inferred" || authorities.has("model_inference")) {
    return copy.inferred;
  }
  return Object.entries(copy.authorities).filter(([kind]) => authorities.has(kind))
    .map(([, label]) => label).join(copy.evidenceSeparator);
}

export function goalCalendarLabel(node, options) {
  if (node.state_family !== 'goal') return '';
  const copy = wording(options.language);
  const date = node.event_start
    ? timestampLabel(node.event_start, options.timeZone, options.language)
    : node.event_date || legacyGoalCalendarDate(node);
  const calendar = calendarRangeLabel(node, options.timeZone, copy)
    || (date && !String(node.content).includes(date) ? copy.date + copy.colon + date : '');
  return calendar && options.sourceDatesByMemoryId?.has(node.id) ? copy.resolved(calendar) : calendar;
}

export function stateStatusLabel(node, showsHistory, language) {
  const copy = wording(language);
  if (node.status === 'superseded' && showsHistory) return copy.superseded;
  if (node.status === 'disputed') return copy.disputed;
  return node.status === 'active' ? copy.active[node.state_phase] || '' : '';
}

function formatStatement(node, options, maximum) {
  const copy = wording(options.language);
  const calendar = goalCalendarLabel(node, options);
  const statement = node.content;
  const text = calendar ? `${statement}\n${calendar}` : statement;
  const content = options.typed ? text : boundedText(text, maximum);
  const name = clean(options.actorNames?.get(node.subject_key));
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const namesSubject = name && new RegExp(`(?<![\\p{Script=Latin}\\p{N}_])${escapedName}(?![\\p{Script=Latin}\\p{N}_])`, 'u').test(content);
  const subject = namesSubject ? '' : name;
  const nature = copy.kinds[node.kind] || stateEvidenceNature(node, copy) || sourceEvidenceNature(node, options, copy);
  const label = nature === copy.reported && node.kind !== 'event' ? copy.selfReport(subject)
    : nature ? subject ? copy.namedLabel(nature, subject) : nature : subject ? copy.about(subject) : '';
  const prefix = realityLabel(node, copy) + (label ? label + copy.colon : '');
  if (options.typed) {
    const body = sanitizeRecallText(options.personText(node, 'content'));
    return joinPersonText([prefix, body, ...(calendar ? ['\n' + calendar] : [])]);
  }
  return prefix + content;
}

export function formatPrimary(primary, evidence, options, {
  evidenceRequested = false,
  evidenceHeading,
  missingEvidenceText,
} = {}) {
  const copy = wording(options.language);
  const timestamp = value => timestampLabel(value, options.timeZone, options.language);
  const tag = (label, value) => label + copy.colon + value;
  if (primary.kind === "utterance") {
    const messages = evidence.length ? evidence : [primary];
    if (options.typed) {
      const node = messages[0];
      const speaker = node.metadata?.speaker || options.actorNames?.get(node.subject_key)
        || (node.subject_role === 'agent' ? copy.speaker.agent : copy.speaker.other);
      const time = node.metadata?.sourceTimeKnown === false ? copy.unknownTime : timestamp(node.event_start || node.recorded_at);
      const who = options.speakerEntity?.(node);
      const label = who ? { text: speaker, personSpans: [{ start_utf16: 0, end_utf16: speaker.length, entity_id: who }] } : speaker;
      return joinPersonText([realityLabel(node, copy) + '[' + time + '] ', label, copy.colon, boundedText(node.content, Infinity)]);
    }
    return joinBoundedSections(
      messages.map((node) => formatEvidenceMemory(node, options)),
      options.maximumContextChars,
    );
  }
  const eventRecord = primary.kind === 'event' || primary.kind === 'episode';
  const showsHistory = primary.status !== 'superseded' || (options.historicalStatusVisible?.(primary) ?? true);
  const validTo = showsHistory ? primary.valid_to : null;
  const recordedDate = options.showRecallDate && structuredStateNode(primary)
    ? memoryRecordedCalendarDate(primary, options.timeZone) : '';
  const stateTime = primary.valid_from
    ? tag(copy.stateFrom, timestamp(primary.valid_from) + (validTo ? copy.to + timestamp(validTo) : '')) : '';
  const { calendar, sourceLine } = recallCalendarLabels(primary, options, copy);
  const time = primary.metadata?.sourceTimeKnown === false ? copy.unknownTime
    : recordedDate
    ? tag(copy.stateDate, recordedDate) + (stateTime ? copy.separator + stateTime : '')
    : structuredStateNode(primary) && primary.valid_from
    ? stateTime
    : calendar || (eventRecord || primary.kind === 'topic'
    ? ""
    : primary.known_at
    ? tag(copy.knownAt, timestamp(primary.known_at))
    : tag(copy.recordedAt, timestamp(primary.recorded_at)));
  const closed = options.closureLabel?.(primary);
  const status = closed ? closed + copy.separator + tag(copy.endedAt, timestamp(primary.valid_to))
    : stateStatusLabel(primary, showsHistory, options.language);
  const timePrefix = time ? '[' + time + ']' + (sourceLine ? '\n' : ' ') : '';
  const statementPrefix = (sourceLine ? sourceLine + '\n' : '') + timePrefix;
  if (options.typed) {
    const prefix = [status ? tag(copy.status, status) + '\n' : '', options.scopedException ? copy.exception + '\n' : '',
      statementPrefix].join('');
    return joinPersonText([prefix, formatStatement(primary, options, Infinity)]);
  }
  const primarySection = [
    status ? tag(copy.status, status) : '',
    options.scopedException ? copy.exception : '',
    statementPrefix + formatStatement(primary, options, options.maximumContextChars),
  ].filter(Boolean).join("\n");
  const sections = [primarySection];
  if (evidence.length) {
    sections.push(...evidence.map((node, index) => [
      index === 0 ? evidenceHeading ?? copy.evidence : '',
      formatEvidenceMemory(node, options),
    ].filter(Boolean).join("\n")));
  } else if (evidenceRequested) {
    sections.push(missingEvidenceText ?? copy.missing);
  }
  return joinBoundedSections(sections, options.maximumContextChars);
}

export const recallRecordLabel = (memoryId, language) => {
  const copy = wording(language);
  return copy.record + copy.colon + memoryId + '\n';
};

export function createRecallPersonProjection(repository, agentId, { sourceView, at, speakerEntityId, references, language } = {}) {
  return pages => {
    const groups = Map.groupBy(pages, ({ record }) => personWorldKey(record.world || {}));
    const material = [...groups].map(([id, parts]) => ({ id, world: parts[0].record.world,
      texts: parts.map(part => part.value) }));
    if (references) {
      const codec = createPersonModelCodec({ repository, agentId, groups: material, sourceView, at, references,
        speakerEntityId, includeObservedNames: true, language });
      const codecs = material.map(group => codec.forGroup(group.id));
      const { people, relationships } = mergePersonModelTables(codecs);
      const table = Object.keys(people).length ? '\n\n' + JSON.stringify({ people, relationships }) : '';
      return { texts: pages.map(({ record, value }) => codec.forGroup(personWorldKey(record.world || {})).encodeText(value)),
        table, people, relationships, references: codec.references };
    }
    const views = new Map(material.map(({ id, world, texts }) => {
      const ids = texts.flatMap(personTextEntityIds);
      const view = { sourceView, world, at, includeObservedNames: true };
      const factView = createPersonFactView(repository, agentId, ids, view);
      return [id, { people: factView.people, roles: visiblePersonRoleLabels(factView, speakerEntityId, language) }];
    }));
    return { texts: pages.map(({ record, value }) => {
      const { people, roles } = views.get(personWorldKey(record.world || {}));
      return renderPersonText(value, (id, literal) => {
        const person = people.get(id);
        if (!person) return literal;
        return person.name || roles.get(person.representative) || person.observedName || personModelRoleLabel(person.role, language);
      });
    }), table: '' };
  };
}

const literalProjection = pages => ({ texts: pages.map(part => part.value.text), table: '' });

export function fitRecallRecords(sections, maximum, project = literalProjection, language, unfoldedSections) {
  const available = Math.max(0, Math.trunc(Number(maximum) || 0));
  const parts = sections.map(record => {
    const label = recallRecordLabel(record.memoryId, language);
    const raw = record.text?.startsWith(label) ? record.text.slice(label.length) : record.text || '';
    const base = record.document ? 0 : record.textOffset || 0;
    const document = record.document || normalizePersonText(raw.slice(0, (record.nextOffset ?? record.sourceTextLength ?? base + raw.length) - base));
    const accessor = createPersonTextAccessor(document);
    const offset = record.textOffset || 0;
    const start = accessor.boundaries.indexOf(offset - base);
    if (start < 0) throw new RangeError('Invalid recall record offset.');
    const endings = accessor.boundaries.slice(start + 1);
    return { record, label, accessor, offset, base, endings,
      sourceLength: record.sourceTextLength ?? base + document.text.length };
  }).filter(part => part.endings.length);

  function render(selected, counts) {
    if (!selected.length) return { text: '', records: [] };
    const pages = selected.map((part, index) => {
      const end = part.endings[counts[index] - 1] + part.base;
      return { record: part.record, value: part.accessor.slice(part.offset - part.base, end - part.base), end };
    });
    const projection = project(pages);
    const records = pages.map(({ record, end }, index) => {
      const part = selected[index];
      const nextOffset = end < part.sourceLength ? end : null;
      const { maximumBodyChars, ...fields } = record;
      return { ...fields, ...(record.document && { document: record.document }), sourceTextLength: part.sourceLength, nextOffset,
        text: part.label + projection.texts[index] + (nextOffset === null ? '' : '…') };
    });
    return { ...projection, text: records.map(record => record.text).join('\n\n') + projection.table, records };
  }

  const capped = parts.map(part => {
    const maximum = part.record.maximumBodyChars ?? Infinity;
    const cap = part.endings.findIndex(end => end + part.base - part.offset > maximum);
    return cap < 0 ? part.endings.length : Math.max(1, cap);
  });
  const required = parts.reduce((length, part, index) =>
    length + part.label.length + part.endings[capped[index] - 1] + part.base - part.offset
      + Number(part.endings[capped[index] - 1] + part.base < part.sourceLength), Math.max(0, parts.length - 1) * 2);
  if (required <= available) {
    const wanted = render(parts, capped);
    const truncated = wanted.records.some(record => record.nextOffset !== null);
    if (wanted.text.length <= available && (!unfoldedSections || (!truncated && wanted.records.length === sections.length))) {
      return { ...wanted, requiredTextChars: wanted.text.length, sectionTruncationApplied: truncated };
    }
  }
  if (unfoldedSections) {
    // Folding relies on the content actually reaching the reader. A cut record
    // can lose the original evidence or its lifted annotations.
    return { ...fitRecallRecords(unfoldedSections, maximum, project, language), usedUnfolded: true };
  }
  const selected = [];
  let fitted = render([], []);
  for (const part of parts) {
    const trial = [...selected, part];
    const minimum = render(trial, trial.map(() => 1));
    if (minimum.text.length > available) break;
    selected.push(part);
    fitted = minimum;
  }
  if (selected.length) {
    let low = 0, high = available - fitted.text.length + 1;
    while (low < high - 1) {
      const middle = Math.floor((low + high) / 2);
      const caps = capped.slice(0, selected.length);
      const counts = allocateTextLengths(caps.map(cap => cap - 1), middle).map(extra => 1 + extra);
      const trial = render(selected, counts);
      if (trial.text.length <= available) { low = middle; fitted = trial; }
      else high = middle;
    }
  }
  return { ...fitted, requiredTextChars: Math.max(required, fitted.text.length + 1), sectionTruncationApplied: true };
}

function recallRecord(node, primary, explanations, options, headers = []) {
  const report = options.laterReports?.get(node.id);
  const { laterReport, colon } = wording(options.language);
  const later = report ? [joinPersonText([laterReport + colon,
    fullBody(report, { ...options, showRecallDate: true, scopedException: false })])] : [];
  const document = joinPersonText([...headers, primary, ...later, ...explanations], '\n');
  const textVersion = createHash('sha256').update(JSON.stringify(document)).digest('hex');
  const position = options.recordOffsets?.[node.id];
  const requestedOffset = position?.textVersion === textVersion ? position.offset : 0;
  const offset = createPersonTextAccessor(document).boundaries.includes(requestedOffset) ? requestedOffset : 0;
  const messageLimit = node.kind === 'utterance' && Number.isFinite(options.maximumMessageChars) && options.maximumMessageChars > 0
    ? Math.trunc(options.maximumMessageChars) : null;
  return { memoryId: node.id, kind: node.kind, textVersion, textOffset: offset, sourceTextLength: document.text.length,
    document, world: { reality: node.reality, worldId: node.world_id, worldFrame: node.world_frame },
    ...(report && { laterReportMemoryId: report.id }),
    ...(messageLimit !== null && { maximumBodyChars: messageLimit }) };
}

const fullBody = (node, options) => formatPrimary(node, [], { ...options, typed: true,
  personText: options.personText || ((node, field) => normalizePersonText(node[field])) });

export function formatRecallCandidate(node, options) {
  const record = recallRecord(node, fullBody(node, options), [], { ...options, recordOffsets: undefined });
  const label = recallRecordLabel(node.id, options.language);
  const fitted = fitRecallRecords([record], label.length + options.maximumContextChars, options.projectPage, options.language);
  return fitted.text.slice(label.length);
}

export function renderRecallOutput({ nodes, relations = [], scopedExceptionIds, folded, unfoldedNodes }, options) {
  const copy = wording(options.language);
  const maximum = Math.max(1, Math.trunc(Number(options.maximumContextChars) || 1));
  const intro = [options.heading, options.guidance].map(clean).filter(Boolean).join('\n');
  const prefix = intro ? intro + '\n\n' : '';
  const available = Math.max(0, maximum - prefix.length);
  const explanations = Map.groupBy(relations, relation => relation.toMemoryId);
  const formatExplanation = relation => {
    const scope = { text: relation.scope || '', personSpans: relation.personSpans?.scope };
    const rationale = { text: relation.rationale, personSpans: relation.personSpans?.rationale };
    return joinPersonText([copy.relation[relation.relation],
      ...(scope.text ? [options.language === 'en' ? ' (' : '（', scope, options.language === 'en' ? ')' : '）'] : []), copy.colon, rationale]);
  };
  const lifted = folded && Map.groupBy(folded, item => item.recipientId);
  function headers(node) {
    const unique = new Map();
    for (const { node: origin } of lifted?.get(node.id) || []) {
      const { calendar, sourceLine } = recallCalendarLabels(origin, options, copy);
      const notes = (explanations.get(origin.id) || []).map(formatExplanation);
      const differentWorld = personWorldKey(node) !== personWorldKey(origin);
      const reality = realityLabel(origin, copy);
      if (!calendar && !notes.length && !(differentWorld && reality)) continue;
      const title = origin.title === node.content ? '' : origin.title || '';
      const identity = joinPersonText([reality, ...(title
        ? [sanitizeRecallText(options.personText?.(origin, 'title') ?? normalizePersonText(title))] : [])]);
      const heading = joinPersonText([identity, ...(calendar ? ['[' + calendar + ']'] : [])].filter(part => part.text ?? part), ' ');
      let label = joinPersonText([...(calendar && sourceLine ? [sourceLine] : []), ...(heading.text ? [heading] : []), ...notes], '\n');
      if (differentWorld && label.personSpans.length) {
        label = normalizePersonText((options.projectPage ?? literalProjection)(
          [{ record: { world: origin }, value: label }]).texts[0]);
      }
      unique.set(JSON.stringify(label), label);
    }
    return [...unique.values()];
  }
  const recordFor = (node, header = []) => {
    const primary = fullBody(node, { ...options, scopedException: scopedExceptionIds?.has(node.id) });
    return recallRecord(node, primary, (explanations.get(node.id) || []).map(formatExplanation), options, header);
  };
  const unfoldedSections = unfoldedNodes?.map(node => recordFor(node));
  const unfoldedById = unfoldedSections && new Map(unfoldedSections.map(record => [record.memoryId, record]));
  const sections = nodes.map(node => {
    const header = headers(node);
    return (header.length === 0 && unfoldedById?.get(node.id)) || recordFor(node, header);
  });
  if (options.deferRecordRendering) return { text: '', records: sections, context: '',
    ...(unfoldedSections && { unfoldedRecords: unfoldedSections }),
    outputBudget: { maximumContextChars: maximum, availableTextChars: available, finalTextChars: 0 } };
  const output = fitRecallRecords(sections, available, options.projectPage, options.language, unfoldedSections);
  return { text: output.text, records: output.records, usedUnfolded: output.usedUnfolded,
    ...(unfoldedSections && !output.usedUnfolded && { unfoldedRecords: unfoldedSections }),
    context: output.text ? prefix + output.text : '', outputBudget: {
    maximumContextChars: maximum, availableTextChars: available, requiredTextChars: output.requiredTextChars,
    budgetedTextChars: output.text.length, finalTextChars: output.text.length,
    sectionTruncationApplied: output.sectionTruncationApplied, safetyTruncationApplied: false } };
}
