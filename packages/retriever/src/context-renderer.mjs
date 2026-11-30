import { isStructuredStateMemory as structuredStateNode, readReportedStateDraft, modelTimestampLabel,
  MEMORY_EXPLANATORY_RELATIONS, createPersonTextAccessor, createPersonModelCodec, createPersonFactView,
  joinPersonText, normalizePersonText, memoryPersonText, personTextEntityIds, personWorldKey,
  renderPersonText, mergePersonModelTables, visiblePersonRoleLabels } from '@suzu-memory/core';
import { createHash } from 'node:crypto';
import { memoryCalendarRange, memoryRecordedCalendarDate } from './temporal-ranking.mjs';
const clean = value => String(value ?? '').trim();
const CLOSED_REPORTED_STATE_LABELS = Object.freeze({
  interrupted: "已中断", completed: "已完成", cancelled: "已取消", ended: "已结束", retired: "不再适用",
});
export const closedStateLabel = phase => CLOSED_REPORTED_STATE_LABELS[phase] || '';
const STRUCTURE_LABELS = { episode: '事件摘要', topic: '主题汇总' };
const ACTIVE_PHASE_LABELS = { in_progress: '进行中', paused: '已暂停' };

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

function timestampLabel(timestamp, timeZone) {
  return modelTimestampLabel(timestamp, timeZone) || '时间不详';
}

function realityLabel(node) {
  if (node.world_frame === 'dream') return '[梦境] ';
  return ({ fictional: '[虚构] ', hypothetical: '[假设] ', roleplay: '[角色扮演] ', unknown: '[现实属性未知] ' })[node.reality] || '';
}

function formatUtterance(node, options) {
  const speaker = node.metadata?.speaker || options.actorNames?.get(node.subject_key)
    || (node.subject_role === "agent" ? "我" : "对方");
  const time = node.metadata?.sourceTimeKnown === false ? "时间未知" : timestampLabel(node.event_start || node.recorded_at, options.timeZone);
  return `${realityLabel(node)}[${time}] ${speaker}：${boundedText(node.content, options.maximumMessageChars ?? options.maximumContextChars)}`;
}

function calendarRangeLabel(node, timeZone) {
  const range = memoryCalendarRange(node, timeZone);
  if (!range) return '';
  if (range.spansRange) return '事件期间：' + range.startDate + ' 至 ' + range.endDate;
  if (range.precision === 'month') return '事件月份：' + range.startDate.slice(0, 7);
  if (range.precision === 'year') return '事件年份：' + range.startDate.slice(0, 4);
  return (range.precision === 'week' ? '事件周：' : '事件日期范围：') + range.startDate + ' 至 ' + range.endDate;
}

function formatEvidenceMemory(node, options) {
  if (node.kind === "utterance") return formatUtterance(node, options);
  const time = node.metadata?.sourceTimeKnown === false ? "时间未知" : calendarRangeLabel(node, options.timeZone)
    || node.event_date || timestampLabel(node.event_start || node.recorded_at, options.timeZone);
  return `[${time}] ${formatStatement(node, options, options.maximumMessageChars ?? options.maximumContextChars)}`;
}

function stateEvidenceNature(node) {
  if (!node || ["not_applicable", "unspecified", ""].includes(clean(node.state_family))) {
    return "";
  }
  return {
    reported: "自述",
    inferred: "推断",
    established: "已确立",
  }[clean(node.representation_layer)] || "";
}

function sourceEvidenceNature(node, options) {
  if (!node || node.kind === "utterance") return "";
  if (node.metadata?.preferenceEvidence?.kind === "single_behavior") return "单次行为";
  if (node.metadata?.stateEvidence?.kind === "report" || node.metadata?.preferenceEvidence?.kind === "report") return "转述";
  const authorities = new Set(
    options.sourceAuthoritiesByMemoryId?.get(node.id) || [],
  );
  if (node.evidence_mode === "inferred" || authorities.has("model_inference")) {
    return "推断";
  }
  const labels = [];
  if (authorities.has("subject_firsthand")) labels.push("自述");
  if (authorities.has("participant_firsthand")) labels.push("参与者陈述");
  if (authorities.has("direct_observation")) labels.push("观察记录");
  if (authorities.has("external_record")) labels.push("外部记录");
  if (authorities.has("verbatim_record")) labels.push("逐字记录");
  if (authorities.has("hearsay")) labels.push("转述");
  return labels.join("、");
}

export function goalDeadlineText(node) {
  if (node.state_family !== 'goal') return '';
  const goal = readReportedStateDraft(node).goalClaim;
  if (!goal?.deadlineDate || String(node.content).includes(goal.deadlineDate)) return '';
  const reference = String(goal.timeReference || '');
  return reference.includes(goal.deadlineDate) ? reference : `截止日期 ${goal.deadlineDate}`;
}

export function stateStatusLabel(node, showsHistory) {
  if (node.status === 'superseded' && showsHistory) return '已取代（旧版本）';
  if (node.status === 'disputed') return '存在争议';
  return node.status === 'active' ? ACTIVE_PHASE_LABELS[node.state_phase] || '' : '';
}

function formatStatement(node, options, maximum) {
  const deadline = goalDeadlineText(node);
  const statement = node.content;
  const text = deadline ? `${statement}\n${deadline}` : statement;
  const content = options.typed ? text : boundedText(text, maximum);
  const name = clean(options.actorNames?.get(node.subject_key));
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const namesSubject = name && new RegExp(`(?<![\\p{Script=Latin}\\p{N}_])${escapedName}(?![\\p{Script=Latin}\\p{N}_])`, 'u').test(content);
  const subject = namesSubject ? '' : name;
  const nature = STRUCTURE_LABELS[node.kind] || stateEvidenceNature(node) || sourceEvidenceNature(node, options);
  if (options.typed) {
    const prefix = nature === '自述' ? realityLabel(node) + subject + '自述：'
      : realityLabel(node) + (nature ? nature + (subject ? '（关于' + subject + '）' : '') + '：' : subject ? '关于' + subject + '：' : '');
    const body = sanitizeRecallText(options.personText(node, 'content'));
    return joinPersonText([prefix, body, ...(deadline ? ['\n' + deadline] : [])]);
  }
  if (nature === '自述') return `${realityLabel(node)}${subject}自述：${content}`;
  const label = nature ? `${nature}${subject ? `（关于${subject}）` : ''}` : subject ? `关于${subject}` : '';
  return `${realityLabel(node)}${label ? `${label}：${content}` : content}`;
}

export function formatPrimary(primary, evidence, options, {
  evidenceRequested = false,
  evidenceHeading = "相关原话：",
  missingEvidenceText = "未找到与这条记忆直接关联的原话证据。",
} = {}) {
  if (primary.kind === "utterance") {
    const messages = evidence.length ? evidence : [primary];
    if (options.typed) {
      const node = messages[0];
      const speaker = node.metadata?.speaker || options.actorNames?.get(node.subject_key)
        || (node.subject_role === 'agent' ? '我' : '对方');
      const time = node.metadata?.sourceTimeKnown === false ? '时间未知' : timestampLabel(node.event_start || node.recorded_at, options.timeZone);
      const who = options.speakerEntity?.(node);
      const label = who ? { text: speaker, personSpans: [{ start_utf16: 0, end_utf16: speaker.length, entity_id: who }] } : speaker;
      return joinPersonText([realityLabel(node) + '[' + time + '] ', label, '：', boundedText(node.content, Infinity)]);
    }
    return joinBoundedSections(
      messages.map((node) => formatEvidenceMemory(node, options)),
      options.maximumContextChars,
    );
  }
  const rangeLabel = calendarRangeLabel(primary, options.timeZone);
  const showsHistory = primary.status !== 'superseded' || (options.historicalStatusVisible?.(primary) ?? true);
  const validTo = showsHistory ? primary.valid_to : null;
  const recordedDate = options.showRecallDate && structuredStateNode(primary)
    ? memoryRecordedCalendarDate(primary, options.timeZone) : '';
  const time = primary.metadata?.sourceTimeKnown === false ? "时间未知"
    : recordedDate
    ? `状态记录日期：${recordedDate}${primary.valid_from
      ? `；状态生效时间：${timestampLabel(primary.valid_from, options.timeZone)}${validTo
        ? ` 至 ${timestampLabel(validTo, options.timeZone)}` : ''}` : ''}`
    : structuredStateNode(primary) && primary.valid_from
    ? `状态生效时间：${timestampLabel(primary.valid_from, options.timeZone)}${validTo
      ? ` 至 ${timestampLabel(validTo, options.timeZone)}`
      : ""}`
    : primary.kind === 'episode' && rangeLabel
    ? rangeLabel
    : primary.event_date
    ? `事件日期：${primary.event_date}${primary.known_at
      ? `；获知时间：${timestampLabel(primary.known_at, options.timeZone)}` : ""}`
    : primary.event_start
    ? `事件时间：${timestampLabel(primary.event_start, options.timeZone)}${primary.event_end
      ? ` 至 ${timestampLabel(primary.event_end, options.timeZone)}`
      : ""}`
    : rangeLabel
    ? rangeLabel
    : primary.kind === "topic"
    ? ""
    : primary.known_at
    ? `获知时间：${timestampLabel(primary.known_at, options.timeZone)}`
    : `记录时间：${timestampLabel(primary.recorded_at, options.timeZone)}`;
  const closed = options.closureLabel?.(primary);
  const status = closed ? `${closed}；结束时间：${timestampLabel(primary.valid_to, options.timeZone)}`
    : stateStatusLabel(primary, showsHistory);
  if (options.typed) {
    const prefix = [status ? '状态：' + status + '\n' : '', options.scopedException ? '适用范围：局部例外\n' : '',
      time ? '[' + time + '] ' : ''].join('');
    return joinPersonText([prefix, formatStatement(primary, options, Infinity)]);
  }
  const primarySection = [
    status ? `状态：${status}` : '',
    options.scopedException ? '适用范围：局部例外' : '',
    `${time ? `[${time}] ` : ''}${formatStatement(primary, options, options.maximumContextChars)}`,
  ].filter(Boolean).join("\n");
  const sections = [primarySection];
  if (evidence.length) {
    sections.push(...evidence.map((node, index) => [
      index === 0 ? evidenceHeading : "",
      formatEvidenceMemory(node, options),
    ].filter(Boolean).join("\n")));
  } else if (evidenceRequested) {
    sections.push(missingEvidenceText);
  }
  return joinBoundedSections(sections, options.maximumContextChars);
}

const recordLabel = memoryId => '记忆编号：' + memoryId + '\n';

export function createRecallPersonProjection(repository, agentId, { sourceView, at, speakerEntityId, references } = {}) {
  return pages => {
    const groups = Map.groupBy(pages, ({ record }) => personWorldKey(record.world || {}));
    const material = [...groups].map(([id, parts]) => ({ id, world: parts[0].record.world,
      texts: parts.map(part => part.value) }));
    if (references) {
      const codec = createPersonModelCodec({ repository, agentId, groups: material, sourceView, at, references,
        speakerEntityId, includeObservedNames: true });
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
      return [id, { people: factView.people, roles: visiblePersonRoleLabels(factView, speakerEntityId) }];
    }));
    return { texts: pages.map(({ record, value }) => {
      const { people, roles } = views.get(personWorldKey(record.world || {}));
      return renderPersonText(value, (id, literal) => {
        const person = people.get(id);
        if (!person) return literal;
        return person.name || roles.get(person.representative) || person.observedName || person.role;
      });
    }), table: '' };
  };
}

const literalProjection = pages => ({ texts: pages.map(part => part.value.text), table: '' });

export function fitRecallRecords(sections, maximum, project = literalProjection) {
  const available = Math.max(0, Math.trunc(Number(maximum) || 0));
  const parts = sections.map(record => {
    const label = recordLabel(record.memoryId);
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
    if (wanted.text.length <= available) return { ...wanted, requiredTextChars: wanted.text.length,
      sectionTruncationApplied: wanted.records.some(record => record.nextOffset !== null) };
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

function recallRecord(node, primary, explanations, options) {
  const document = joinPersonText([primary, ...explanations], '\n');
  const textVersion = createHash('sha256').update(JSON.stringify(document)).digest('hex');
  const position = options.recordOffsets?.[node.id];
  const requestedOffset = position?.textVersion === textVersion ? position.offset : 0;
  const offset = createPersonTextAccessor(document).boundaries.includes(requestedOffset) ? requestedOffset : 0;
  const messageLimit = node.kind === 'utterance' && Number.isFinite(options.maximumMessageChars) && options.maximumMessageChars > 0
    ? Math.trunc(options.maximumMessageChars) : null;
  return { memoryId: node.id, kind: node.kind, textVersion, textOffset: offset, sourceTextLength: document.text.length,
    document, world: { reality: node.reality, worldId: node.world_id, worldFrame: node.world_frame },
    ...(messageLimit !== null && { maximumBodyChars: messageLimit }) };
}

const fullBody = (node, options) => formatPrimary(node, [], { ...options, typed: true,
  personText: options.personText || ((node, field) => normalizePersonText(node[field])) });

export function formatRecallCandidate(node, options) {
  const record = recallRecord(node, fullBody(node, options), [], { ...options, recordOffsets: undefined });
  const label = recordLabel(node.id);
  const fitted = fitRecallRecords([record], label.length + options.maximumContextChars, options.projectPage);
  return fitted.text.slice(label.length);
}

export function renderRecallOutput({ nodes, relations = [], scopedExceptionIds }, options) {
  const maximum = Math.max(1, Math.trunc(Number(options.maximumContextChars) || 1));
  const intro = [options.heading, options.guidance].map(clean).filter(Boolean).join('\n');
  const prefix = intro ? intro + '\n\n' : '';
  const available = Math.max(0, maximum - prefix.length);
  const sections = nodes.map(node => {
    const explanations = relations.filter(relation => relation.toMemoryId === node.id).map(relation => {
      const scope = { text: relation.scope || '', personSpans: relation.personSpans?.scope };
      const rationale = { text: relation.rationale, personSpans: relation.personSpans?.rationale };
      return joinPersonText([MEMORY_EXPLANATORY_RELATIONS[relation.relation], ...(scope.text ? ['（', scope, '）'] : []), '：', rationale]);
    });
    const primary = fullBody(node, { ...options, scopedException: scopedExceptionIds?.has(node.id) });
    return recallRecord(node, primary, explanations, options);
  });
  if (options.deferRecordRendering) return { text: '', records: sections, context: '',
    outputBudget: { maximumContextChars: maximum, availableTextChars: available, finalTextChars: 0 } };
  const output = fitRecallRecords(sections, available, options.projectPage);
  return { text: output.text, records: output.records, context: output.text ? prefix + output.text : '', outputBudget: {
    maximumContextChars: maximum, availableTextChars: available, requiredTextChars: output.requiredTextChars,
    budgetedTextChars: output.text.length, finalTextChars: output.text.length,
    sectionTruncationApplied: output.sectionTruncationApplied, safetyTruncationApplied: false } };
}
