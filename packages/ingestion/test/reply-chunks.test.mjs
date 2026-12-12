import test from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_TOKEN_BUDGETS, modelRequestTokenBudget } from '@suzu-memory/core';
import { planReplyChunk } from '../src/reply-chunks.mjs';
import { measureCompanionExtractionRequest } from '../src/processing-stages.mjs';

function rounds(from, through) {
  return Array.from({ length: through - from + 1 }, (_, n) => n + from).flatMap(round =>
    ['user', 'other-agent', 'bubble-1', 'bubble-2'].map(kind => ({
      id: `${round}-${kind}`, content: { text: `${round}-${kind}` },
      metadata: { eventSource: { eventId: `${round}-${kind}`, sourceRunId: `run-${round}`,
        sender: { kind: kind.startsWith('bubble') ? 'agent' : kind, id: kind.startsWith('bubble') ? 'self' : kind },
        spaceId: `space-${round % 3}` } },
    })));
}
const resolveReply = row => row.metadata.eventSource.sender.id === 'self'
  ? { id: row.metadata.eventSource.sourceRunId, complete: true,
    lastEventId: row.id.replace(/bubble-\d/u, 'bubble-2') } : null;
const plan = options => planReplyChunk({ resolveReply, ...options });
const ids = rows => rows.map(row => row.id);

const chars = selection => Object.values(selection).flat().reduce((sum, row) => sum + row.content.text.length, 0);
const lengthPlan = options => plan({ maximumCoreCharacters: 80, maximumContextCharacters: 80,
  maximumRequestCharacters: 240, measure: chars, ...options });

test('dense short messages trigger a bounded batch even below the character target', async () => {
  const result = await lengthPlan({ pending: rounds(1, 30), maximumCoreCharacters: 12000,
    maximumCoreMessages: 100, maximumRequestCharacters: 64000 });
  assert.equal(result.status, 'ready');
  assert.equal(result.coreMessages, 100);
  assert.deepEqual(ids(result.events), ids(rounds(1, 25)));
  assert.deepEqual(ids(result.continuationGuidanceEvents), ids(rounds(26, 26)));
});

test('message cap counts an indivisible fragment group as one complete source', async () => {
  const group = [1, 2, 3].map(index => ({ id: `fragment-${index}`, content: { text: 'part' },
    metadata: { suzuMemoryFragment: { parentEventId: 'original', index, count: 3 } } }));
  const result = await lengthPlan({ pending: [...group, ...rounds(1, 2)], maximumCoreCharacters: 12000,
    maximumCoreMessages: 1, maximumRequestCharacters: 64000, flush: true, resolveReply: () => null });
  assert.deepEqual(ids(result.events), ids(group));
  assert.equal(result.coreMessages, 1);
});

test('character batching waits for length and one following completed round', async () => {
  const first = rounds(1, 1);
  assert.equal((await lengthPlan({ pending: first })).reason, 'content-length');
  const two = rounds(1, 2);
  const size = chars({ events: two });
  assert.equal((await lengthPlan({ pending: two, maximumCoreCharacters: size })).reason, 'following-round');
  const result = await lengthPlan({ pending: rounds(1, 3), maximumCoreCharacters: size });
  assert.deepEqual(ids(result.events), ids(two));
  assert.deepEqual(ids(result.continuationGuidanceEvents), ids(rounds(3, 3)));
  assert.equal(result.previousContextEvents.length, 0);
  const next = await lengthPlan({ pending: rounds(3, 5), previous: two, maximumCoreCharacters: size });
  assert.deepEqual(ids(next.previousContextEvents), ids(rounds(2, 2)));
  assert.deepEqual(ids(next.events), ids(rounds(3, 4)));
  assert.deepEqual(ids(next.continuationGuidanceEvents), ids(rounds(5, 5)));
});

test('flush processes short tails and large backlogs stay in bounded non-overlapping batches', async () => {
  const all = rounds(1, 20), archived = [], seen = [];
  let pending = all;
  while (pending.length) {
    const result = await lengthPlan({ pending, previous: archived.slice(-12), flush: true });
    assert.equal(result.status, 'ready');
    assert.ok(result.coreCharacters <= 80);
    assert.ok(result.estimatedRequestCharacters <= 240);
    seen.push(...ids(result.events)); archived.push(...result.events);
    pending = pending.slice(result.events.length);
  }
  assert.deepEqual(seen, ids(all));
  assert.equal(new Set(seen).size, all.length);
  assert.equal((await lengthPlan({ pending: rounds(1, 1), flush: true })).status, 'ready');
});

test('an unfinished following round cannot grow the waiting tail without bound', async () => {
  const result = await lengthPlan({ pending: rounds(1, 6), resolveReply: () => null });
  assert.equal(result.status, 'ready');
  assert.ok(result.coreCharacters <= 80);
});

test('character request guard includes context and retains an oversized complete source for review', async () => {
  const result = await lengthPlan({ pending: rounds(3, 8), previous: rounds(1, 2), maximumRequestCharacters: 60 });
  assert.equal(result.status, 'ready');
  assert.ok(result.estimatedRequestCharacters <= 60);
  const source = [{ id: 'huge', content: { text: '全文'.repeat(100) } }];
  const blocked = await lengthPlan({ pending: source, flush: true, resolveReply: () => null });
  assert.equal(blocked.status, 'ready'); // Larger than core target, still fits the whole-request cap.
  const rejected = await lengthPlan({ pending: source, maximumRequestCharacters: 100, flush: true, resolveReply: () => null });
  assert.equal(rejected.status, 'blocked');
  assert.equal(rejected.reason, 'input-event-exceeds-character-limit');
  assert.equal(source[0].content.text.length, 200);
});

test('default token chunking bounds dense long messages within safe core budget and keeps boundary context', async () => {
  const longMessage = (round, role) => ({
    id: `m-${round}-${role}`,
    external_id: `m-${round}-${role}`,
    actor_role: role,
    actor_key: role === 'companion' ? 'assistant' : 'user',
    occurred_at: new Date(Date.UTC(2026, 7, 8, 0, round, role === 'companion' ? 30 : 0)).toISOString(),
    known_at: new Date(Date.UTC(2026, 7, 8, 0, round, role === 'companion' ? 30 : 0)).toISOString(),
    event_type: 'message',
    content: {
      text: `第${round}轮${role === 'companion' ? '回复' : '来信'}：今天在城西旧书店和老周整理完一批地方志和装帧样本，顺路把下周三下午三点去档案馆核对照片目录的安排记进了日程。`
        + '下午回工作室后继续核对胶片清单，确认了两箱底片的编号、保存湿度和借阅日期，顺便把下个月要寄给编辑部的样书名单也重新排了一遍顺序。'
        + '晚饭后又核对了一遍各章节的注释和人名索引，把缺失页码的条目逐一标记出来，准备明天上午先发给校对同事确认后再定稿。'
        + '另外，档案馆管理员提醒我们把借阅函和展陈授权表的原件一并带去复核，如果下周四之前能补齐剩余五张老照片的拍摄年份与捐赠者信息，就可以赶在月底印厂排期前把整本图录的附录部分一起送校。'
        + '我把目前查到的口述记录、旧报剪贴和书信摘抄都按年份归进了同一个文件夹，等明天和老周碰面后再逐条对照原件编号，确认没有遗漏任何一处地名变更或人物别名。',
    },
    metadata: { host: { turnId: `turn-${round}` } },
  });
  const stream = Array.from({ length: 45 }, (_, index) => [
    longMessage(index + 1, 'user'),
    longMessage(index + 1, 'companion'),
  ]).flat();
  const identity = {
    agentId: 'dense-agent', spaceId: 'dense-agent',
    primaryUserId: 'user', primaryUserName: '林',
    companionId: 'assistant', companionName: '周',
  };
  const budget = modelRequestTokenBudget(null);
  const measure = selection => measureCompanionExtractionRequest({ ...selection, identity, budget, useCharacters: false });

  assert.equal(MODEL_TOKEN_BUDGETS.archive.coreTokens, 8_000);
  const first = await planReplyChunk({ pending: stream, measure, requestBudget: budget });
  assert.equal(first.status, 'ready');
  assert.equal(first.maximumCoreTokens, MODEL_TOKEN_BUDGETS.archive.coreTokens);
  assert.ok(first.coreTokens <= MODEL_TOKEN_BUDGETS.archive.coreTokens, `expected <= ${MODEL_TOKEN_BUDGETS.archive.coreTokens}, got ${first.coreTokens}`);
  assert.ok(first.coreTokens > 4_000, `expected 8K default budget to hold more than 4,000 tokens, got ${first.coreTokens}`);
  assert.ok(first.estimatedRequestTokens <= MODEL_TOKEN_BUDGETS.request.maximumRequestTokens);
  assert.ok(first.continuationGuidanceEvents.length > 0, 'boundary continuation context should stay intact');
  assert.ok(first.coreMessages < 80, `dense long messages should split below 80 messages, got ${first.coreMessages}`);

  const second = await planReplyChunk({
    pending: stream.slice(first.events.length),
    previous: first.events,
    measure,
    requestBudget: budget,
  });
  assert.equal(second.status, 'ready');
  assert.ok(second.coreTokens <= MODEL_TOKEN_BUDGETS.archive.coreTokens);
  assert.ok(second.previousContextEvents.length > 0, 'boundary previous context should stay intact');
  assert.ok(second.continuationGuidanceEvents.length > 0, 'boundary continuation context should stay intact');
});
