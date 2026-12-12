import { closeAfterTests } from '../../../../test/support/suite-resources.mjs';
import { MemoryRepository, openMemoryDatabase } from "@suzu-memory/core";
import { runImmediateMemoryMaintenance, runSemanticMemoryMaintenance } from "../../src/index.mjs";

export function fixture(t, databasePath = ":memory:") {
  const database = closeAfterTests(openMemoryDatabase(databasePath));
  t.after(() => database.close());
  const repository = new MemoryRepository(database);
  const calls = [];
  const generator = async request => {
    calls.push(request);
    const { continuityEvents } = JSON.parse(request.input);
    return { output: request.combinedOutputs ? { structure: { proposals: [] }, relations: { proposals: [] },
      ...(continuityEvents ? { continuity: { matches: continuityEvents.map(({ memoryId }) => ({ memoryId,
        resolution: 'new', candidateId: '', relation: '', memorySourceIds: [], candidateSourceIds: [], rationale: '不同事件。' })) } } : {}) }
      : { proposals: [] } };
  };
  generator.supportsCombinedConsolidation = true;
  const run = options => runSemanticMemoryMaintenance({ repository, agentId: "owner", structureGenerator: generator, ...options });
  function seed(index, { owner = "owner", world = "primary", reality = 'real', worldFrame = 'physical',
    content = `第 ${index} 次的完整经历。`, enqueue = true } = {}) {
    const memory = repository.upsertMemory({ id: `${owner}-${world}-${index}`, agentId: owner, kind: "event",
      layer: "episodic", content, subjectRole: "agent", subjectKey: owner,
      worldId: world, reality, worldFrame, eventStart: "2026-09-20T08:00:00.000Z" });
    if (enqueue) runImmediateMemoryMaintenance({ repository, agentId: owner, batchId: `batch-${index}-${world}`, memoryIds: [memory.id] });
    return memory;
  }
  return { database, repository, calls, generator, seed, run };
}
