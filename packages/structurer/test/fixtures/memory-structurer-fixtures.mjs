import { closeAfterTests } from '../../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";

export function fixture() {
  const database = closeAfterTests(openMemoryDatabase(":memory:"));
  const repository = new MemoryRepository(database);
  for (const [id, content, eventStart] of [
    ["batch-museum", "用户去了科技馆并参观航天展。", "2026-07-11T03:00:00.000Z"],
    ["batch-dinner", "两人从科技馆离开后一起吃晚饭。", "2026-07-11T10:00:00.000Z"],
  ]) {
    repository.upsertMemory({
      id,
      agentId: "agent-test",
      kind: "event",
      layer: "episodic",
      content,
      eventStart,
      metadata: { forbiddenRawPath: "C:/private/transcript.jsonl" },
    });
  }
  repository.upsertMemory({
    id: "raw-utterance",
    agentId: "agent-test",
    kind: "utterance",
    layer: "evidence",
    content: "绝不能发送给结构生成器的逐字原话。",
  });
  repository.upsertMemory({
    id: "outside-current-batch",
    agentId: "agent-test",
    kind: "event",
    layer: "episodic",
    content: "存在于数据库但不属于当前批次。",
    eventStart: "2026-07-10T03:00:00.000Z",
  });
  const topic = repository.upsertTopic({
    id: "topic-space",
    agentId: "agent-test",
    title: "航天兴趣",
    content: "围绕航天展览和航天内容形成的兴趣主题。",
  });
  repository.linkMemoryToTopic({
    agentId: "agent-test",
    memoryId: "batch-museum",
    topicId: topic.id,
  });
  return { database, repository, topic };
}
