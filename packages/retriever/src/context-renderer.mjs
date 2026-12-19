import { eventCalendarTimeTrusted, hasExplicitEventTime, isStructuredStateMemory as structuredStateNode,
  legacyGoalCalendarDate, modelTimestampLabel, sourceCalendarTimeKnown,
  MEMORY_EXPLANATORY_RELATIONS, createPersonTextAccessor, createPersonModelCodec, createPersonFactView,
  joinPersonText, normalizePersonText, memoryPersonText, personTextEntityIds, personWorldKey, readReportedStateDraft,
  renderPersonText, mergePersonModelTables, visiblePersonRoleLabels, personModelRoleLabel } from '@suzu-memory/core';
import { createHash } from 'node:crypto';
import { isCompanionUtterance } from './candidate-selection.mjs';
import { attachClusterFields, createMountedRecordLayout, groupEpisodeChildren } from './episode-mounting.mjs';
import { memoryCalendarRange, memoryExpectedCalendarExtent, memoryRecordedCalendarDate } from './temporal-ranking.mjs';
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
    eventDate: '事件日期', eventTime: '事件时间', expectedDate: '预计日期', sourceDate: '来源发言日', knownAt: '获知时间', recordedAt: '记录时间',
    stateDate: '状态记录日期', stateFrom: '状态生效时间', endedAt: '结束时间', status: '状态',
    exception: '适用范围：局部例外', evidence: '相关原话：', missing: '未找到与这条记忆直接关联的原话证据。',
    laterReport: '后续补充',
    precedingContext: '相邻上文',
    followingContext: '相邻下文',
    episodeChild: '隶属子事件',
    companionUtterance: '助手当时猜测/建议（非用户确认事实）',
    record: '记忆编号', relation: MEMORY_EXPLANATORY_RELATIONS,
    revisionPrefix: '覆盖关系：',
    revisionOutgoing: { supersedes: '取代 ', corrects: '更正 ', completes: '完成 ', cancels: '取消 ' },
    revisionIncoming: { supersedes: ref => `已被 ${ref} 取代`, corrects: ref => `已被 ${ref} 更正`,
      completes: ref => `已被 ${ref} 完成`, cancels: ref => `已被 ${ref} 取消` },
    establishedFrom: ref => `建立依据：${ref}`,
    basisFor: ref => `作为 ${ref} 的建立依据`,
    omittedRelations: count => `另有 ${count} 条解释关系因条数上限未展示。`,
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
    eventDate: 'Event date', eventTime: 'Event time', expectedDate: 'Expected date', sourceDate: 'Source message date', knownAt: 'Reported at', recordedAt: 'Recorded at',
    stateDate: 'State recorded on', stateFrom: 'State effective from', endedAt: 'Ended at', status: 'Status',
    exception: 'Scope: local exception', evidence: 'Related quotations:', missing: 'No directly linked quotation found.',
    laterReport: 'Later update',
    precedingContext: 'Preceding context',
    followingContext: 'Following context',
    episodeChild: 'Sub-event',
    companionUtterance: "Assistant's prior guess/suggestion (not a user-confirmed fact)",
    record: 'Memory reference', relation: { causes: 'Cause', reason_for: 'Reason for the decision', condition_for: 'Condition' },
    revisionPrefix: 'Revision: ',
    revisionOutgoing: { supersedes: 'supersedes ', corrects: 'corrects ', completes: 'completes ', cancels: 'cancels ' },
    revisionIncoming: { supersedes: ref => `superseded by ${ref}`, corrects: ref => `corrected by ${ref}`,
      completes: ref => `completed by ${ref}`, cancels: ref => `cancelled by ${ref}` },
    establishedFrom: ref => `Established from: ${ref}`,
    basisFor: ref => `Basis for: ${ref}`,
    omittedRelations: count => `${count} additional explanatory ${count === 1 ? 'relation' : 'relations'} omitted by limit.`,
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

export function sanitizeRecallText(value) {
  if (!value.personSpans.length) return { text: boundedText(value.text, Infinity), personSpans: [] };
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

function companionUtteranceLabel(node, copy) {
  return isCompanionUtterance(node) ? '[' + copy.companionUtterance + '] ' : '';
}

function utteranceTimeLabel(node, options, copy) {
  if (!sourceCalendarTimeKnown(node)) return copy.unknownTime;
  if (node.event_date && !node.event_start) return node.event_date;
  return timestampLabel(node.event_start || node.recorded_at, options.timeZone, options.language);
}

function formatUtterance(node, options) {
  const copy = wording(options.language);
  const speaker = node.metadata?.speaker || options.actorNames?.get(node.subject_key)
    || (node.subject_role === 'agent' ? copy.speaker.agent : copy.speaker.other);
  const time = utteranceTimeLabel(node, options, copy);
  return `${realityLabel(node, copy)}[${time}] ${companionUtteranceLabel(node, copy)}${speaker}${copy.colon}${boundedText(node.content, options.maximumMessageChars ?? options.maximumContextChars)}`;
}

function calendarRangeLabel(node, timeZone, copy) {
  const range = memoryCalendarRange(node, timeZone);
  if (!range) return '';
  if (range.spansRange) return copy.range + copy.colon + range.startDate + copy.to + range.endDate;
  if (range.precision === 'month') return copy.month + copy.colon + range.startDate.slice(0, 7);
  if (range.precision === 'year') return copy.year + copy.colon + range.startDate.slice(0, 4);
  return (range.precision === 'week' ? copy.week : copy.dates) + copy.colon + range.startDate + copy.to + range.endDate;
}

function expectedCalendarLabel(node, timeZone, copy) {
  const expected = memoryExpectedCalendarExtent(node, timeZone);
  if (!expected) return '';
  if (expected.precision) {
    const text = expected.precision === 'month' ? expected.startDate.slice(0, 7)
      : expected.precision === 'year' ? expected.startDate.slice(0, 4)
      : expected.startDate + copy.to + expected.endDate;
    return copy.expectedDate + copy.colon + text;
  }
  return copy.expectedDate + copy.colon + expected.startDate;
}

function eventCalendarLabel(node, options, copy) {
  if (!eventCalendarTimeTrusted(node)) return '';
  const range = calendarRangeLabel(node, options.timeZone, copy);
  const expected = expectedCalendarLabel(node, options.timeZone, copy);
  if (node.kind === 'episode' && range) return [range, expected].filter(Boolean).join(copy.separator);
  let base = '';
  if (node.event_date) base = copy.eventDate + copy.colon + node.event_date;
  else if (node.event_start) {
    const timestamp = value => timestampLabel(value, options.timeZone, options.language);
    base = copy.eventTime + copy.colon + timestamp(node.event_start) + (node.event_end ? copy.to + timestamp(node.event_end) : '');
  } else {
    base = range;
  }
  return [base, expected].filter(Boolean).join(copy.separator);
}

function formatEvidenceMemory(node, options) {
  if (node.kind === "utterance") return formatUtterance(node, options);
  const copy = wording(options.language);
  const time = !sourceCalendarTimeKnown(node)
    ? (hasExplicitEventTime(node) ? eventCalendarLabel(node, options, copy) || copy.unknownTime : copy.unknownTime)
    : calendarRangeLabel(node, options.timeZone, copy)
    || node.event_date || expectedCalendarLabel(node, options.timeZone, copy)
    || timestampLabel(node.event_start || node.recorded_at, options.timeZone, options.language);
  return `[${time}] ${formatStatement(node, options, options.maximumMessageChars ?? options.maximumContextChars)}`;
}

function isUserReportedState(node, options) {
  const authorities = options?.sourceAuthoritiesByMemoryId?.get(node.id) || [];
  if (authorities.includes('subject_firsthand')) return false;
  const draft = readReportedStateDraft(node);
  if (Object.values(draft).some(value => value && typeof value === 'object'
    && (value.holderStatementStatus === 'user-reported' || value.holderViewStatus === 'user-reported'))) {
    return true;
  }
  return authorities.includes('participant_firsthand');
}

function stateEvidenceNature(node, options, copy) {
  if (!node || ["not_applicable", "unspecified", ""].includes(clean(node.state_family))) {
    return "";
  }
  const layer = clean(node.representation_layer);
  if (layer === 'reported' && isUserReportedState(node, options)) {
    return copy.authorities.participant_firsthand;
  }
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
  const date = !eventCalendarTimeTrusted(node)
    ? legacyGoalCalendarDate(node)
    : node.event_start
      ? timestampLabel(node.event_start, options.timeZone, options.language)
      : node.event_date || legacyGoalCalendarDate(node);
  return calendarRangeLabel(node, options.timeZone, copy)
    || (date && !String(node.content).includes(date) ? copy.date + copy.colon + date : '');
}

function formatSequenceRange(range) {
  if (!range || range.min == null) return '';
  return range.min === range.max ? `#${range.min}` : `#${range.min}–#${range.max}`;
}

export function formatSourceOrderLine(sourceOrder, language) {
  if (!sourceOrder?.domain || !sourceOrder.commitSequence) return '';
  const english = language === 'en';
  const commit = formatSequenceRange(sourceOrder.commitSequence);
  if (sourceOrder.experienceSequence) {
    const prefix = `${sourceOrder.domain}/g${sourceOrder.agentGeneration}`;
    const experience = formatSequenceRange(sourceOrder.experienceSequence);
    const observation = sourceOrder.observationSequence ? formatSequenceRange(sourceOrder.observationSequence) : '';
    return english
      ? `Experience order: ${prefix}${experience}; Source commit order: ${commit}${observation ? `; Observation order: ${observation}` : ''} (submission and acceptance order within domain only, not event occurrence order)`
      : `经历序号：${prefix}${experience}；来源提交序号：${commit}${observation ? `；观察序号：${observation}` : ''}（仅表同域提交与接纳顺序，非事件发生顺序）`;
  }
  if (sourceOrder.observationSequence) {
    const observation = formatSequenceRange(sourceOrder.observationSequence);
    return english
      ? `Observation order: ${sourceOrder.domain}${observation}; Source commit order: ${commit} (submission and observation order within domain only, not event occurrence order)`
      : `观察序号：${sourceOrder.domain}${observation}；来源提交序号：${commit}（仅表同域提交与观察顺序，非事件发生顺序）`;
  }
  return english
    ? `Source commit order: ${sourceOrder.domain}${commit} (submission order within domain only, not event occurrence order)`
    : `来源提交序号：${sourceOrder.domain}${commit}（仅表同域提交顺序，非事件发生顺序）`;
}

export function formatRevisionLinksLine(links, language, mapRef = id => id) {
  if (!Array.isArray(links) || !links.length) return '';
  const copy = wording(language);
  const entries = links.map(link => {
    const ref = mapRef(link.targetMemoryId);
    if (link.direction === 'outgoing') return `${copy.revisionOutgoing[link.relation] || ''}${ref}`;
    const formatIncoming = copy.revisionIncoming[link.relation];
    return formatIncoming ? formatIncoming(ref) : '';
  }).filter(Boolean);
  return entries.length ? `${copy.revisionPrefix}${entries.join(copy.separator)}` : '';
}

export function formatProvenanceLinksLine(links, language, mapRef = id => id) {
  if (!Array.isArray(links) || !links.length) return '';
  const copy = wording(language);
  const entries = links.map(link => {
    const ref = mapRef(link.targetMemoryId);
    return link.direction === 'outgoing' ? copy.establishedFrom(ref) : copy.basisFor(ref);
  }).filter(Boolean);
  return entries.join(copy.separator);
}

export function remapRecallRecordLinks(record, mapRef, language) {
  const revisionLinks = record?.revisionLinks;
  const provenanceLinks = record?.provenanceLinks;
  if ((!revisionLinks?.length && !provenanceLinks?.length) || !record?.document) return record;
  const linkLines = [
    formatRevisionLinksLine(revisionLinks, language, mapRef),
    formatProvenanceLinksLine(provenanceLinks, language, mapRef),
  ].filter(Boolean);
  if (!linkLines.length || record.document.linkRangeStart == null) return record;
  const start = record.document.linkRangeStart;
  const baseText = record.document.text.slice(0, start);
  const nextText = baseText ? `${baseText}\n${linkLines.join('\n')}` : linkLines.join('\n');
  const primarySource = { kind: 'primary', memoryId: record.memoryId };
  const preservedRanges = (record.document.sourceRanges || []).filter(range => range.end <= start);
  let cursor = baseText ? start + 1 : 0;
  const linkRanges = linkLines.map(line => {
    const rangeStart = cursor;
    cursor += line.length + 1;
    return { start: rangeStart, end: cursor - 1, source: primarySource };
  });
  const nextDocument = {
    text: nextText,
    personSpans: record.document.personSpans,
    sourceRanges: [...preservedRanges, ...linkRanges],
    ...(record.document.quotations ? { quotations: record.document.quotations } : {}),
    linkRangeStart: start,
  };
  return {
    ...record,
    document: nextDocument,
    sourceTextLength: nextText.length,
  };
}

export function stateStatusLabel(node, showsHistory, language) {
  const copy = wording(language);
  if (node.status === 'superseded' && showsHistory) return copy.superseded;
  if (node.status === 'disputed') return copy.disputed;
  return node.status === 'active' ? copy.active[node.state_phase] || '' : '';
}

export const recallSubjectName = (node, actorNames) => clean(actorNames?.get(node.subject_key));

function formatStatement(node, options, maximum) {
  const copy = wording(options.language);
  const calendar = goalCalendarLabel(node, options);
  const statement = node.content;
  const text = calendar ? `${statement}\n${calendar}` : statement;
  const content = options.typed ? text : boundedText(text, maximum);
  const name = recallSubjectName(node, options.actorNames);
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const namesSubject = name && new RegExp(`(?<![\\p{Script=Latin}\\p{N}_])${escapedName}(?![\\p{Script=Latin}\\p{N}_])`, 'u').test(content);
  const subject = namesSubject ? '' : name;
  const nature = copy.kinds[node.kind] || stateEvidenceNature(node, options, copy) || sourceEvidenceNature(node, options, copy);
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
      const time = utteranceTimeLabel(node, options, copy);
      const who = options.speakerEntity?.(node);
      const label = who ? { text: speaker, personSpans: [{ start_utf16: 0, end_utf16: speaker.length, entity_id: who }] } : speaker;
      return joinPersonText([
        realityLabel(node, copy) + '[' + time + '] ' + companionUtteranceLabel(node, copy),
        label, copy.colon, boundedText(node.content, Infinity),
      ]);
    }
    return joinBoundedSections(
      messages.map((node) => formatEvidenceMemory(node, options)),
      options.maximumContextChars,
    );
  }
  const eventRecord = primary.kind === 'event' || primary.kind === 'episode';
  const revisionLinks = options.revisionLinksByMemoryId?.get(primary.id) || [];
  const provenanceLinks = options.provenanceLinksByMemoryId?.get(primary.id) || [];
  const establishedBasisOnly = primary.status === 'superseded'
    && provenanceLinks.some(link => link.direction === 'incoming')
    && !revisionLinks.some(link => link.direction === 'incoming'
      && (link.relation === 'supersedes' || link.relation === 'corrects'));
  const showsHistory = !establishedBasisOnly && (primary.status !== 'superseded' || (options.historicalStatusVisible?.(primary) ?? true));
  const validTo = showsHistory ? primary.valid_to : null;
  const sourceKnown = sourceCalendarTimeKnown(primary);
  const recordedDate = options.showRecallDate && structuredStateNode(primary)
    ? memoryRecordedCalendarDate(primary, options.timeZone) : '';
  const stateTime = sourceKnown && primary.valid_from
    ? tag(copy.stateFrom, timestamp(primary.valid_from) + (validTo ? copy.to + timestamp(validTo) : '')) : '';
  const time = !sourceKnown
    ? (hasExplicitEventTime(primary) ? eventCalendarLabel(primary, options, copy) || copy.unknownTime : copy.unknownTime)
    : recordedDate
    ? tag(copy.stateDate, recordedDate) + (stateTime ? copy.separator + stateTime : '')
    : structuredStateNode(primary) && primary.valid_from
    ? stateTime
    : eventCalendarLabel(primary, options, copy) || (eventRecord || primary.kind === 'topic'
    ? ""
    : primary.known_at
    ? tag(copy.knownAt, timestamp(primary.known_at))
    : tag(copy.recordedAt, timestamp(primary.recorded_at)));
  const closed = options.closureLabel?.(primary);
  const status = closed ? closed + (sourceKnown && primary.valid_to ? copy.separator + tag(copy.endedAt, timestamp(primary.valid_to)) : '')
    : stateStatusLabel(primary, showsHistory, options.language);
  const sourceDate = sourceKnown ? options.sourceDatesByMemoryId?.get(primary.id) : '';
  const sourceLine = sourceDate ? tag(copy.sourceDate, sourceDate) : '';
  const timePrefix = time ? '[' + time + ']' + (sourceLine ? '\n' : ' ') : '';
  const statementPrefix = timePrefix + (sourceLine ? sourceLine + '\n' : '');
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

const USER_ROLE_LABELS = new Set(['用户', 'user']);
const isUserRoleLabel = value => USER_ROLE_LABELS.has(clean(value).toLowerCase());

function formatPrimaryUserLabel(person, resolved, language) {
  const roleLabel = personModelRoleLabel('用户', language);
  const alias = !person.ambiguous
    ? (person.aliases || []).map(clean).find(item => item && !isUserRoleLabel(item))
    : '';
  const name = clean(resolved && !isUserRoleLabel(resolved) ? resolved : alias);
  if (!name || isUserRoleLabel(name)) return roleLabel;
  return language === 'en' ? `${roleLabel} (${name})` : `${roleLabel}（${name}）`;
}

export function createRecallPersonProjection(repository, agentId, { sourceView, at, speakerEntityId, references, language, bindUserRole = true } = {}) {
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
      const scoped = pages.map(({ record }) => codec.forGroup(personWorldKey(record.world || {})));
      return { texts: pages.map(({ value }, i) => scoped[i].encodeText(value)),
        renderEvidence: index => scoped[index].renderEvidence(pages[index].value),
        table, people, relationships, references: codec.references,
        personMemoryIds: [...new Set(codecs.flatMap(group => group.evidence.map(([id]) => id)))] };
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
        const resolved = person.name || roles.get(person.representative) || person.observedName;
        if (bindUserRole && person.role === '用户') return formatPrimaryUserLabel(person, resolved, language);
        if (resolved) return resolved;
        if (person.role === '人物' && clean(literal) && literal !== person.role) return literal;
        return personModelRoleLabel(person.role, language);
      });
    }), table: '' };
  };
}

const literalProjection = pages => ({ texts: pages.map(part => part.value.text), table: '' });

// Offsets refer to the unprojected document, before person references change the text length.
export function deliveredSources(record, end = record.document?.text.length) {
  const ranges = record.document?.sourceRanges;
  if (!ranges) return record.evidenceSources;
  return [...new Set(ranges.filter(range => range.start < end && range.end > (record.textOffset || 0))
    .map(range => range.source))];
}

// Each quote is delivered from the beginning, even when the enclosing record
// changes. Runs end at quote-relative UTF-16 offsets and identify the pages' anchors.
function quotationPointer(runs, from) {
  const refs = new Set(runs.filter(run => run.end > from).map(run => run.reference));
  return '↪ ' + [...refs].join(', ');
}

function extendQuotation(runs, end, reference) {
  const previous = runs.at(-1);
  if (previous?.reference === reference) return [...runs.slice(0, -1), { end, reference }];
  return [...runs, { end, reference }];
}

// Plan one owner for new text on this page. Later occurrences cost a pointer,
// but their actual progress depends on the owner's accepted cut.
function planQuotations(record, offset, delivered, planned) {
  const quotes = [];
  for (const quote of record.document?.quotations || []) {
    if (quote.end <= offset) continue;
    const runs = planned.get(quote.key) ?? delivered?.get(quote.key) ?? [];
    const through = runs.at(-1)?.end ?? 0;
    const start = Math.max(offset, quote.start);
    const covered = quote.start + through;
    const pointer = covered > start ? quotationPointer(runs, start - quote.start) : '';
    quotes.push({ ...quote, covered, pointer });
    if (covered < quote.end) planned.set(quote.key, extendQuotation(runs, quote.end - quote.start, record.memoryId));
  }
  return quotes;
}

// Keep original continuation offsets while counting each pointer as one atomic step.
function pageEndings(boundaries, start, quotes, maximum = Infinity) {
  const offset = boundaries[start];
  const replacements = quotes.filter(quote => quote.pointer);
  if (!replacements.length && maximum === Infinity) return boundaries.slice(start + 1);
  const endings = [];
  let saved = 0, next = 0;
  for (let index = start + 1; index < boundaries.length; index++) {
    const end = boundaries[index], quote = replacements[next];
    if (quote && end > quote.start) {
      if (end < quote.covered) continue;
      saved += quote.covered - Math.max(quote.start, offset) - quote.pointer.length;
      next++;
    }
    if (endings.length && end - offset - saved > maximum) break;
    endings.push(end);
  }
  return endings;
}

function pageValue({ record, accessor, offset, base, quotes }, end, delivered, additions) {
  let cursor = offset;
  const parts = [];
  for (const quote of quotes) {
    if (quote.start >= end) break;
    const runs = additions.get(quote.key) ?? delivered?.get(quote.key) ?? [];
    const covered = quote.start + (runs.at(-1)?.end ?? 0);
    const start = Math.max(offset, quote.start);
    // A competing record cannot skip a suffix the first record has not sent.
    if (covered < quote.covered) end = Math.min(end, covered);
    if (covered > start) {
      parts.push(accessor.slice(cursor, start), quotationPointer(runs, start - quote.start));
      cursor = covered;
    }
    const through = Math.min(end, quote.end);
    if (through > covered) {
      additions.set(quote.key, extendQuotation(runs, through - quote.start, record.memoryId));
    }
  }
  const tail = accessor.slice(cursor - base, end - base);
  return { record, value: parts.length ? joinPersonText([...parts, tail]) : tail, end };
}

export function fitRecallRecords(sections, maximum, project = literalProjection, language, unfoldedSections, quotations) {
  const available = Math.max(0, Math.trunc(Number(maximum) || 0));
  const layout = createMountedRecordLayout(wording(language).episodeChild);
  const planned = new Map();
  const parts = sections.map(record => {
    const label = recallRecordLabel(record.memoryId, language);
    const raw = record.text?.startsWith(label) ? record.text.slice(label.length) : record.text || '';
    const base = record.document ? 0 : record.textOffset || 0;
    const document = record.document || normalizePersonText(raw.slice(0, (record.nextOffset ?? record.sourceTextLength ?? base + raw.length) - base));
    const accessor = createPersonTextAccessor(document);
    const offset = record.textOffset || 0;
    const start = accessor.boundaries.indexOf(offset - base);
    if (start < 0) throw new RangeError('Invalid recall record offset.');
    const quotes = planQuotations(record, offset, quotations, planned);
    const endings = pageEndings(accessor.boundaries, start, quotes, record.maximumBodyChars);
    const part = { record, label, accessor, offset, base, endings, quotes,
      sourceLength: record.sourceTextLength ?? base + document.text.length };
    part.valueAt = (end, additions) => pageValue(part, end, quotations, additions);
    return part;
  }).filter(part => part.endings.length);

  function render(candidates, counts) {
    if (!candidates.length) return { text: '', records: [] };
    // Trials and discarded folded layouts must not reserve quotation references.
    const newQuotations = new Map(), pages = [], selected = [];
    candidates.forEach((part, index) => {
      const end = part.endings[counts[index] - 1] + part.base;
      const page = part.valueAt(end, newQuotations);
      // A continuation waiting for its owner to reach the quote has no evidence yet.
      if (page.end === part.offset) return;
      pages.push(page);
      selected.push(part);
    });
    const { renderEvidence, ...projection } = project(pages);
    const seenRoots = new Set();
    const mountedFlags = [];
    const records = pages.map(({ record, end }, index) => {
      const part = selected[index];
      const nextOffset = end < part.sourceLength ? end : null;
      const { maximumBodyChars, ...fields } = record;
      const body = projection.texts[index] + (nextOffset === null ? '' : '…');
      const { text, mounted } = layout.formatRecordText(record, part.label, body, seenRoots);
      mountedFlags.push(mounted);
      const evidenceSources = deliveredSources(record, end);
      return { ...fields, ...(evidenceSources && { evidenceSources }),
        ...(record.document && { document: record.document }), sourceTextLength: part.sourceLength, nextOffset, text };
    });
    const body = layout.joinRecords(records, selected, mountedFlags);
    return { ...projection, newQuotations, text: body + projection.table, records,
      // Only the accepted cut needs a readable copy, using its own scoped person snapshot.
      get evidenceBody() {
        if (!renderEvidence) return body;
        const readable = records.map(({ nextOffset }, i) => ({
          text: layout.formatBody(selected[i].label, renderEvidence(i) + (nextOffset === null ? '' : '…'), mountedFlags[i]),
        }));
        return layout.joinRecords(readable, selected, mountedFlags);
      },
    };
  }

  const capped = parts.map(part => part.endings.length);
  const required = layout.measureRequiredChars(parts);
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
    return { ...fitRecallRecords(unfoldedSections, maximum, project, language, undefined, quotations), usedUnfolded: true };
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
    const caps = capped.slice(0, selected.length);
    const capacities = caps.map(cap => cap - 1);
    const maxExtra = capacities.reduce((total, capacity) => total + capacity, 0);
    const ellipses = fitted.records.filter(record => record.nextOffset !== null).length;
    let low = 0, high = Math.min(maxExtra, available - fitted.text.length + ellipses) + 1;
    while (low < high - 1) {
      const middle = Math.floor((low + high) / 2);
      const counts = allocateTextLengths(capacities, middle).map(extra => 1 + extra);
      const trial = render(selected, counts);
      if (trial.text.length <= available) { low = middle; fitted = trial; }
      else high = middle;
    }
  }
  return { ...fitted, requiredTextChars: Math.max(required, fitted.text.length + 1), sectionTruncationApplied: true };
}

function boundedPersonText(value, maximum) {
  const normalized = normalizePersonText(value);
  const limit = Math.max(1, Math.trunc(Number(maximum) || 1));
  if (normalized.text.length <= limit) return normalized;
  if (limit === 1) return normalizePersonText('…');
  const sliced = createPersonTextAccessor(normalized).page(0, limit - 1);
  if (!sliced.text.length) return normalizePersonText('…');
  return joinPersonText([sliced, '…']);
}

function formatUtteranceNeighbors(utteranceNeighbors, options, { precedingContext, followingContext, colon, messageLimit }) {
  const beforeNodes = Array.isArray(utteranceNeighbors?.before) ? utteranceNeighbors.before : [];
  const afterNodes = Array.isArray(utteranceNeighbors?.after) ? utteranceNeighbors.after : [];
  if (!beforeNodes.length && !afterNodes.length) {
    return { beforeParts: [], afterParts: [], neighborIds: [] };
  }
  const items = [
    ...beforeNodes.map(neighbor => ({ node: neighbor, label: precedingContext })),
    ...afterNodes.map(neighbor => ({ node: neighbor, label: followingContext })),
  ];
  const parts = items.map(({ node, label }) => {
    const raw = joinPersonText([label + colon, fullBody(node, options)]);
    return messageLimit !== null ? boundedPersonText(raw, messageLimit) : raw;
  });
  const beforeCount = beforeNodes.length;
  const neighbors = parts.map((text, index) => ({ text, node: items[index].node,
    source: { kind: 'neighbor', memoryId: items[index].node.id } }));
  return {
    beforeParts: neighbors.slice(0, beforeCount),
    afterParts: neighbors.slice(beforeCount),
    neighborIds: items.map(({ node }) => node.id),
  };
}

function sameUtteranceNeighbors(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  const key = entry => [
    ...(entry.before || []).map(item => item.id),
    '|',
    ...(entry.after || []).map(item => item.id),
  ].join('\u001f');
  return key(left) === key(right);
}

// State and preference witnesses store the source speaker before the verbatim text.
// Only index intact literal bodies; excerpts and clipped neighbors cannot stand in for a turn.
function quotationRange(node, part, end) {
  const witness = node.metadata?.stateEvidence ?? node.metadata?.preferenceEvidence;
  const id = node.kind === 'utterance' ? node.id : witness?.memoryId;
  if (!id) return;
  const content = boundedText(node.content, Infinity);
  const body = witness ? content.replace(/^[^\n：:]+(?:：|: )/u, '') : content;
  if (!body || !part.text.endsWith(body) || part.personSpans.some(span => span.end_utf16 > part.text.length - body.length)) return;
  return { start: end - body.length, end, key: id + ':' + createHash('sha256').update(body).digest('hex') };
}

function recallRecord(node, primary, explanations, options, headers = [], utteranceNeighbors = null) {
  const report = options.laterReports?.get(node.id);
  const { laterReport, precedingContext, followingContext, colon } = wording(options.language);
  const messageLimit = node.kind === 'utterance' && Number.isFinite(options.maximumMessageChars) && options.maximumMessageChars > 0
    ? Math.trunc(options.maximumMessageChars) : null;
  const { beforeParts, afterParts, neighborIds } = formatUtteranceNeighbors(
    utteranceNeighbors,
    { ...options, showRecallDate: true, scopedException: false },
    { precedingContext, followingContext, colon, messageLimit },
  );
  const primaryPart = neighborIds.length && messageLimit !== null
    ? boundedPersonText(primary, messageLimit)
    : primary;
  const later = report ? [joinPersonText([laterReport + colon,
    fullBody(report, { ...options, showRecallDate: true, scopedException: false })])] : [];
  const primarySource = { kind: 'primary', memoryId: node.id };
  const sourceOrder = options.sourceOrderByMemoryId?.get(node.id) || null;
  const revisionLinks = options.revisionLinksByMemoryId?.get(node.id) || [];
  const provenanceLinks = options.provenanceLinksByMemoryId?.get(node.id) || [];
  const sourceOrderLine = sourceOrder && !sourceCalendarTimeKnown(node)
    ? formatSourceOrderLine(sourceOrder, options.language) : '';
  const linkLines = [
    formatRevisionLinksLine(revisionLinks, options.language),
    formatProvenanceLinksLine(provenanceLinks, options.language),
  ].filter(Boolean);
  const bodyParts = [
    ...headers.map(text => ({ text, source: primarySource })),
    ...beforeParts,
    { text: primaryPart, source: primarySource, node },
    ...afterParts,
    ...later.map(text => ({ text, source: { kind: 'later-report', memoryId: report.id } })),
    ...explanations,
    ...(sourceOrderLine ? [{ text: normalizePersonText(sourceOrderLine), source: primarySource }] : []),
  ];
  const linkParts = linkLines.map(line => ({ text: normalizePersonText(line), source: primarySource }));
  const parts = [...bodyParts, ...linkParts];
  const document = joinPersonText(parts.map(part => part.text), '\n');
  const textVersion = createHash('sha256').update(JSON.stringify(document)).digest('hex');
  let cursor = 0;
  let linkRangeStart = null;
  document.sourceRanges = parts.map(({ text: value, source, node }, index) => {
    const start = cursor;
    if (linkParts.length && index === bodyParts.length) {
      linkRangeStart = bodyParts.length ? start - 1 : 0;
    }
    cursor += value.text.length + 1;
    if (options.deferRecordRendering && node) {
      const quote = quotationRange(node, value, cursor - 1);
      if (quote) (document.quotations ??= []).push(quote);
    }
    return { start, end: cursor - 1, source };
  });
  if (linkRangeStart !== null) document.linkRangeStart = linkRangeStart;
  const position = options.recordOffsets?.[node.id];
  const requestedOffset = position?.textVersion === textVersion ? position.offset : 0;
  const offset = createPersonTextAccessor(document).boundaries.includes(requestedOffset) ? requestedOffset : 0;
  return { memoryId: node.id, kind: node.kind, textVersion, textOffset: offset, sourceTextLength: document.text.length,
    document, world: { reality: node.reality, worldId: node.world_id, worldFrame: node.world_frame },
    ...(sourceOrder ? { sourceOrder } : {}),
    ...(revisionLinks.length ? { revisionLinks } : {}),
    ...(provenanceLinks.length ? { provenanceLinks } : {}),
    ...(report && { laterReportMemoryId: report.id }),
    ...(neighborIds.length && { contextNeighborMemoryIds: neighborIds }),
    ...(messageLimit !== null && !neighborIds.length && { maximumBodyChars: messageLimit }) };
}

const fullBody = (node, options) => formatPrimary(node, [], { ...options, typed: true,
  personText: options.personText || ((node, field) => normalizePersonText(node[field])) });

export function renderRecallCandidate(node, options) {
  const record = recallRecord(node, fullBody(node, options), [], { ...options, recordOffsets: undefined });
  const label = recallRecordLabel(node.id, options.language);
  const available = Math.max(0, Math.trunc(Number(options.maximumContextChars) || 0));
  const fitted = fitRecallRecords([record], label.length + available, options.projectPage, options.language);
  const text = fitted.text.startsWith(label) ? fitted.text.slice(label.length) : fitted.text;
  const truncated = Boolean(fitted.sectionTruncationApplied);
  const requiredTextChars = fitted.requiredTextChars != null
    ? Math.max(0, fitted.requiredTextChars - label.length)
    : record.sourceTextLength;
  return {
    text,
    truncated,
    sectionTruncationApplied: truncated,
    availableTextChars: available,
    requiredTextChars,
    finalTextChars: text.length,
    nextOffset: fitted.records[0] ? fitted.records[0].nextOffset : (record.sourceTextLength > 0 ? 0 : null),
  };
}

export function formatRecallCandidate(node, options) {
  return renderRecallCandidate(node, options).text;
}

export function renderRecallOutput({ nodes, relations = [], omittedRelationsByMemoryId, scopedExceptionIds, episodeParentByChildId,
  utteranceContextNeighborsById, folded, unfoldedNodes, unfoldedEpisodeParentByChildId,
  unfoldedUtteranceContextNeighborsById }, options) {
  const copy = wording(options.language);
  const maximum = Math.max(1, Math.trunc(Number(options.maximumContextChars) || 1));
  const intro = [options.heading, options.guidance].map(clean).filter(Boolean).join('\n');
  const prefix = intro ? intro + '\n\n' : '';
  const available = Math.max(0, maximum - prefix.length);
  const explanations = Map.groupBy(relations, relation => relation.toMemoryId);
  const explanationSource = relation => ({ kind: 'explanation', memoryId: relation.fromMemoryId,
    sourceIds: relation.evidenceSourceIds });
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
      const calendar = eventCalendarLabel(origin, options, copy);
      const sourceDate = options.sourceDatesByMemoryId?.get(origin.id);
      const notes = (explanations.get(origin.id) || []).map(formatExplanation);
      const omitted = omittedRelationsByMemoryId?.get(origin.id) || 0;
      if (omitted > 0) notes.push(normalizePersonText(copy.omittedRelations(omitted)));
      const differentWorld = personWorldKey(node) !== personWorldKey(origin);
      const reality = realityLabel(origin, copy);
      if (!calendar && !sourceDate && !notes.length && !(differentWorld && reality)) continue;
      const title = origin.title === node.content ? '' : origin.title || '';
      const identity = joinPersonText([reality, ...(title
        ? [sanitizeRecallText(options.personText?.(origin, 'title') ?? normalizePersonText(title))] : [])]);
      const heading = joinPersonText([identity, ...(calendar ? ['[' + calendar + ']'] : [])].filter(part => part.text ?? part), ' ');
      let label = joinPersonText([...(heading.text ? [heading] : []),
        ...(sourceDate ? [copy.sourceDate + copy.colon + sourceDate] : []), ...notes], '\n');
      if (differentWorld && label.personSpans.length) {
        label = normalizePersonText((options.projectPage ?? literalProjection)(
          [{ record: { world: origin }, value: label }]).texts[0]);
      }
      unique.set(JSON.stringify(label), label);
    }
    return [...unique.values()];
  }
  const recordFor = (node, header = [], utteranceNeighbors = null) => {
    const primary = fullBody(node, { ...options, scopedException: scopedExceptionIds?.has(node.id) });
    const notes = (explanations.get(node.id) || []).map(relation => ({ text: formatExplanation(relation),
      source: explanationSource(relation) }));
    const omitted = omittedRelationsByMemoryId?.get(node.id) || 0;
    if (omitted > 0) {
      notes.push({ text: normalizePersonText(copy.omittedRelations(omitted)), source: { kind: 'primary', memoryId: node.id } });
    }
    const record = recallRecord(node, primary, notes, options, header, utteranceNeighbors);
    return omitted > 0 ? { ...record, omittedExplanatoryRelationCount: omitted } : record;
  };
  const skipGrouping = Object.keys(options.recordOffsets || {}).length > 0;
  const unfoldedGrouped = unfoldedNodes
    ? groupEpisodeChildren(unfoldedNodes, unfoldedEpisodeParentByChildId, skipGrouping)
    : null;
  const unfoldedSections = unfoldedGrouped?.orderedNodes.map(node => attachClusterFields(
    recordFor(node, [], unfoldedUtteranceContextNeighborsById?.get(node.id)),
    node.id, unfoldedGrouped.mountedParentIds, unfoldedGrouped.parentIdByChildId,
  ));
  const unfoldedBaseById = unfoldedSections && new Map(unfoldedSections.map(record => {
    const { clusterRootId, parentEpisodeId, ...base } = record;
    return [record.memoryId, base];
  }));
  const grouped = groupEpisodeChildren(nodes, episodeParentByChildId, skipGrouping);
  const sections = grouped.orderedNodes.map(node => {
    const header = headers(node);
    const utteranceNeighbors = utteranceContextNeighborsById?.get(node.id);
    const unfoldedNeighbors = unfoldedUtteranceContextNeighborsById?.get(node.id);
    const base = (header.length === 0
      && sameUtteranceNeighbors(utteranceNeighbors, unfoldedNeighbors)
      && unfoldedBaseById?.get(node.id))
      || recordFor(node, header, utteranceNeighbors);
    // A folded record is delivered whole or replaced by the unfolded layout.
    const origins = lifted?.get(node.id);
    if (origins) {
      const extra = origins.flatMap(({ node }) => [{ kind: 'folded', memoryId: node.id },
        ...(explanations.get(node.id) || []).map(explanationSource)]);
      const document = { ...base.document, sourceRanges: [...base.document.sourceRanges,
        ...extra.map(source => ({ start: 0, end: base.document.text.length, source }))] };
      return attachClusterFields({ ...base, document }, node.id, grouped.mountedParentIds, grouped.parentIdByChildId);
    }
    return attachClusterFields(base, node.id, grouped.mountedParentIds, grouped.parentIdByChildId);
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
