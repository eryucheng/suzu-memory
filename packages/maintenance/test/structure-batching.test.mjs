import { createTestDirectory, closeAfterTests } from '../../../test/support/suite-resources.mjs';
import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { MemoryRepository, openMemoryDatabase, proposeMemoryStructure, resolveMemoryStructureProposal } from "@suzu-memory/core";
import { runImmediateMemoryMaintenance, runSemanticMemoryMaintenance, runSemanticTaskMaintenance, inspectMaintenance,
  maintenanceWorkStatus } from "../src/index.mjs";
import { claimAccumulatedStructureTasks } from "../src/structure-batching.mjs";
import { retrieveMemories } from '../../retriever/src/index.mjs';
import { readUsageEvents } from '@suzu-memory/usage-ledger';
import { fixture } from "./fixtures/structure-batching-fixture.mjs";

test('dismissal sends only surviving evidence for summary repair, retries failures and preserves manual edits', async t => {
  const { repository, seed } = fixture(t);
  const members = ['Lin enjoys outdoor activities.', 'Lin went hiking.', 'Lin went kayaking.', 'Lin went climbing.']
    .map((content, index) => seed(index, { content }));
  const topic = repository.upsertTopic({ agentId: 'owner', title: 'Outdoors', content: 'Lin enjoys outdoor activities.',
    reality: members[0].reality, worldId: members[0].world_id, worldFrame: members[0].world_frame });
  repository.linkMemoryToTopic({ agentId: 'owner', topicId: topic.id, memoryId: members[0].id });
  const attach = (index, content) => proposeMemoryStructure(repository, { agentId: 'owner', operation: 'attach',
    kind: 'topic', targetMemoryId: topic.id, memberIds: [members[index].id], content });
  const first = attach(1, 'Lin enjoys hiking.');
  const second = attach(2, 'Lin enjoys hiking and kayaking.');
  const third = attach(3, 'Lin enjoys hiking, kayaking and climbing.');
  resolveMemoryStructureProposal(repository, { agentId: 'owner', proposalId: third.id, action: 'accept' });
  resolveMemoryStructureProposal(repository, { agentId: 'owner', proposalId: first.id, action: 'dismiss' });
  const initial = inspectMaintenance({ repository, agentId: 'owner' });
  const usageLedgerPath = path.join(createTestDirectory(path.join(os.tmpdir(), 'summary-usage-')), 'usage.jsonl');
  let calls = 0;
  const structureGenerator = async request => {
    calls++;
    assert.equal(request.schemaName, 'memory-structure-summary-v1');
    const input = JSON.parse(request.input);
    assert.ok(!input.members.some(memory => memory.content === members[1].content));
    assert.ok(input.members.some(memory => memory.content === members[2].content));
    assert.ok(input.members.some(memory => memory.content === members[3].content));
    const receipt = { model: 'fixture', requestId: calls === 1 ? 'failed-summary' : 'successful-summary',
      durationMs: 20, metadata: { schemaName: request.schemaName }, usage: { prompt_tokens: 25, completion_tokens: calls } };
    if (calls === 1) throw Object.assign(new Error('Temporary summary provider failure.'), receipt);
    return { ...receipt, output: { title: 'Outdoors', content: 'Lin enjoys kayaking and climbing.' } };
  };
  assert.ok(maintenanceWorkStatus(initial, { structureGenerator, retrievalContextGenerator: null }).total > 0);
  const run = () => runSemanticTaskMaintenance({ repository, agentId: 'owner', structureGenerator, usageLedgerPath });
  assert.equal((await run()).tasksRetried, 1);
  assert.equal((await run()).tasksFailed, 0);
  assert.equal(calls, 2);
  assert.equal(repository.getMemory(topic.id).content, 'Lin enjoys kayaking and climbing.');
  assert.equal(repository.getStructureProposal('owner', third.id).review_state, 'accepted');
  const { events } = await readUsageEvents(usageLedgerPath);
  assert.deepEqual(events.map(item => [item.requestId, item.feature, item.usage.prompt_tokens, item.usage.completion_tokens]), [
    ['failed-summary', 'memory-structure-summary', 25, 1], ['successful-summary', 'memory-structure-summary', 25, 2],
  ]);
  assert.ok(events.every(item => item.metadata.schemaName === 'memory-structure-summary-v1' && item.metadata.durationMs === 20));
  assert.ok(events[0].metadata.batchId && events[0].metadata.batchId === events[1].metadata.batchId);

  // A later dismissal must also invalidate a freshly regenerated summary.
  resolveMemoryStructureProposal(repository, { agentId: 'owner', proposalId: second.id, action: 'dismiss' });
  const pending = repository.listMaintenanceTasks('owner', { taskTypes: ['structure-summary'], statuses: ['pending'] });
  assert.ok(pending.length > 0);
  repository.editMemoryManually({ agentId: 'owner', memoryId: topic.id, patch: { content: 'My own revised summary.' } });
  await run();
  assert.equal(calls, 2);
  assert.equal(repository.getMemory(topic.id).content, 'My own revised summary.');
  assert.equal((await readUsageEvents(usageLedgerPath)).events.length, 2);
  assert.ok(pending.every(task => repository.getMaintenanceTask('owner', task.id).status === 'completed'));
});

test('a custom structure generator can group new memories from compatible real spaces', async t => {
  const { repository, seed } = fixture(t), agentId = 'owner';
  const members = [
    seed(0, { world: 'studio', content: 'Lin attended a space exhibit.' }),
    seed(1, { world: 'group-chat', worldFrame: 'unknown', content: 'Lin told the group about the exhibit.' }),
  ];
  const labels = [];
  const structureGenerator = async request => {
    const { memories } = JSON.parse(request.input);
    labels.push(memories.map(memory => memory.id).sort());
    return { output: { proposals: [{ operation: 'create', kind: 'topic', title: 'Space exhibits',
      content: 'Lin visited and discussed the space exhibit.', memberIds: memories.map(memory => memory.id) }] } };
  };
  const result = await runSemanticTaskMaintenance({ repository, agentId, structureGenerator, flushStructure: true });
  assert.equal(result.status, 'completed');
  const memberIds = members.map(memory => memory.id).sort();
  assert.deepEqual(labels, [memberIds]);
  const [proposal] = repository.listStructureProposals(agentId);
  const topic = repository.getMemory(proposal.result_memory_id);
  assert.equal(proposal.review_state, 'pending');
  assert.deepEqual(repository.listTopicMembers({ agentId, topicId: topic.id }).map(memory => memory.id).sort(), memberIds);
});

test('stale container updates retry from fresh evidence without repeating a completed world part', async t => {
  const { repository, seed } = fixture(t);
  const groups = ['a', 'b'].map(world => Array.from({ length: 10 }, (_, index) => seed(index, {
    world, reality: 'fictional', worldFrame: 'fictional',
  })));
  const containers = groups.map((members, index) => {
    const topic = repository.upsertTopic({ agentId: 'owner', title: `Activities ${index}`, content: `Original ${index}`,
      reality: members[0].reality, worldId: members[0].world_id, worldFrame: members[0].world_frame });
    repository.linkMemoryToTopic({ agentId: 'owner', topicId: topic.id, memoryId: members[0].id });
    return topic;
  });
  const calls = [0, 0];
  const structureGenerator = async request => {
    const input = JSON.parse(request.input);
    const index = input.memories[0].worldId === 'a' ? 0 : 1;
    calls[index]++;
    const target = input.candidateContainers.find(memory => memory.id === containers[index].id);
    if (index === 1 && calls[index] === 1) repository.editMemoryManually({ agentId: 'owner', memoryId: target.id,
      patch: { content: 'Changed while generation was running.' } });
    if (index === 1 && calls[index] === 2) assert.equal(target.content, 'Changed while generation was running.');
    return { output: { proposals: [{ operation: 'attach', kind: 'topic', targetMemoryId: target.id,
      content: `Complete group ${index}`, memberIds: groups[index].slice(1).map(memory => memory.id) }] } };
  };
  const run = options => runSemanticTaskMaintenance({ repository, agentId: 'owner', structureGenerator, ...options });
  const first = await run({ flushStructure: true });
  assert.equal(first.status, 'partial-failure');
  assert.ok(first.tasksRetried > 0);
  assert.equal(repository.listTopicMembers({ agentId: 'owner', topicId: containers[0].id }).length, 10);
  assert.equal(repository.listTopicMembers({ agentId: 'owner', topicId: containers[1].id }).length, 1);
  assert.equal((await run()).status, 'completed');
  assert.deepEqual(calls, [1, 2]);
  assert.equal(repository.listTopicMembers({ agentId: 'owner', topicId: containers[1].id }).length, 10);
  assert.equal(repository.getMemory(containers[1].id).content, 'Complete group 1');
});

test('organization refreshes approved topic summaries while retaining fixed-scope episodes and human rewrites', async t => {
  const databasePath = path.join(createTestDirectory(path.join(os.tmpdir(), 'summary-refresh-')), 'memory.db');
  const { repository, seed } = fixture(t, databasePath);
  const members = [seed(1, { content: 'Lin took a hiking trip.' }), seed(2, { content: 'Lin visited a museum.' })];
  const create = (kind, memberIds, content) => {
    const proposal = proposeMemoryStructure(repository, { agentId: 'owner', kind, memberIds, content, fixedScope: true });
    resolveMemoryStructureProposal(repository, { agentId: 'owner', proposalId: proposal.id, action: 'accept' });
    return repository.getMemory(proposal.result_memory_id);
  };
  const episode = create('episode', members.map(memory => memory.id), 'Lin’s outdoor trip and museum outing.');
  const topic = create('topic', members.map(memory => memory.id), 'Lin enjoys hiking and museums.');
  const manual = create('topic', members.map(memory => memory.id), 'Automatically proposed overview.');
  repository.editMemoryManually({ agentId: 'owner', memoryId: manual.id, patch: { content: 'My own interpretation of these events.' } });
  repository.editMemoryManually({ agentId: 'owner', memoryId: members[0].id, patch: { content: 'Correction: Lin went swimming, not hiking.' } });
  const search = () => retrieveMemories({ databasePath, agentId: 'owner', query: 'Lin went swimming and visited a museum',
    anchorMemoryIds: [episode.id, topic.id, members[0].id], now: new Date('2026-09-21T08:00:00.000Z') });
  const duringRefresh = await search();
  assert.ok(duringRefresh.graph.selectedMemoryIds.includes(members[0].id));
  assert.ok(duringRefresh.graph.selectedMemoryIds.includes(episode.id), 'Fixed-scope episode stays recallable when a member is edited.');
  assert.ok(!duringRefresh.graph.selectedMemoryIds.includes(topic.id));
  let calls = 0;
  const generator = async request => {
    if (request.schemaName !== 'memory-structure-summary-v1') return { output: { proposals: [] } };
    calls++;
    assert.match(request.input, /swimming/);
    return { output: { title: 'Updated activities', content: 'Lin enjoys swimming and museums.' } };
  };
  const run = () => runSemanticTaskMaintenance({ repository, agentId: 'owner', structureGenerator: generator });
  await run(); await run();
  assert.equal(calls, 1, 'Only the topic summary should refresh; the episode stays fixed-scope.');
  assert.equal(repository.getMemory(episode.id).content, 'Lin’s outdoor trip and museum outing.');
  assert.equal(repository.getMemory(topic.id).content, 'Lin enjoys swimming and museums.');
  assert.equal(repository.getMemory(manual.id).content, 'My own interpretation of these events.');
  assert.ok((await search()).graph.selectedMemoryIds.includes(topic.id));
  assert.ok([episode, topic, manual].every(memory => repository.getStructureProposal('owner', memory.metadata.structureProposalId).review_state === 'accepted'));
  const settledCalls = calls; await run(); assert.equal(calls, settledCalls);

  for (const memory of members) repository.setMemoryDeleted({ agentId: 'owner', memoryId: memory.id });
  const empty = await run();
  assert.ok(empty.tasksSentToReview > 0, 'An approved container with no remaining evidence needs review, not invented text.');
  assert.equal(calls, settledCalls, 'No model call can reconstruct a summary from zero evidence.');
  await run(); assert.equal(calls, settledCalls);
});

test('withdrawing a structure keeps valid surviving evidence recallable while its fuller summary is queued', async t => {
  const databasePath = path.join(createTestDirectory(path.join(os.tmpdir(), 'surviving-summary-')), 'memory.db');
  const { repository, seed } = fixture(t, databasePath);
  const initial = [seed(1, { content: 'Lin took a hiking trip.' }), seed(2, { content: 'Lin visited a museum.' })];
  const survivors = [seed(3, { content: 'Lin bought some clay.' }), seed(4, { content: 'Lin made a clay sculpture.' })];
  const proposal = proposeMemoryStructure(repository, { agentId: 'owner', kind: 'topic',
    memberIds: initial.map(memory => memory.id), content: 'A hiking trip and a museum visit.' });
  const topicId = proposal.result_memory_id;
  for (const member of survivors) repository.linkMemoryToTopic({ agentId: 'owner', topicId, memoryId: member.id, provenance: 'human' });
  const withdrawn = resolveMemoryStructureProposal(repository, { agentId: 'owner', proposalId: proposal.id, action: 'dismiss' });
  assert.ok(survivors.some(member => member.content === withdrawn.memory.content));
  assert.ok(repository.listMaintenanceTasks('owner', { taskTypes: ['structure-summary'], statuses: ['pending'] })
    .some(task => task.payload.memoryIds.includes(topicId)));
  const recall = await retrieveMemories({ databasePath, agentId: 'owner', query: 'Lin clay sculpture', anchorMemoryIds: [topicId],
    now: new Date('2026-09-21T08:00:00.000Z') });
  assert.ok(recall.graph.selectedMemoryIds.includes(topicId));
});

test('an older generator also keeps twenty short memories queued until an explicit flush', async t => {
  const f = fixture(t);
  for (let i = 0; i < 20; i += 1) f.seed(i);
  for (let i = 0; i < 3; i += 1) {
    const report = await f.run();
    assert.equal(report.semanticTasks.status, "accumulating");
    assert.equal(report.semanticTasks.pendingMemoryCount, 20);
    assert.equal(f.calls.length, 0);
  }
  assert.ok(f.repository.listMaintenanceTasks("owner", { taskTypes: ["structure-proposal"] }).every(task => task.attempt_count === 0));
  await f.run({ flushStructure: true });
  assert.equal(f.calls.length, 1);
  const snapshot = JSON.parse(f.calls[0].input);
  assert.equal(snapshot.memories.length, 20);
  await f.run();
  assert.equal(f.calls.length, 1);
});

test('token organization waits on twenty short memories and can explicitly flush across database claim pages', async t => {
  const f = fixture(t);
  f.generator.supportsPlannedOrganization = true;
  for (let index = 0; index < 20; index++) f.seed(index);
  const status = inspectMaintenance({ repository: f.repository, agentId: 'owner' });
  assert.equal(status.structureQueue.accumulatingTaskCount, 20);
  assert.equal((await f.run()).semanticTasks.status, 'accumulating');
  assert.equal(f.calls.length, 0);
  for (let index = 20; index < 105; index++) f.seed(index);
  assert.equal((await f.run({ flushStructure: true })).status, 'completed');
  const [plan, ...others] = f.repository.listConsolidationRuns('owner');
  assert.equal(others.length, 0);
  assert.equal(plan.triggerIds.length, 105);
  assert.equal(f.calls.length, plan.metadata.organizationProgress.parts.length);
  assert.equal(f.calls.flatMap(call => JSON.parse(call.modelInput).memories).length, 105);
  assert.ok(f.repository.listMaintenanceTasks('owner', { taskTypes: ['structure-proposal'], limit: 200 })
    .every(task => task.status === 'completed' && task.result.consolidationRunId));
});

for (const combined of [true, false]) test(`queued token organization chooses current history at execution (combined ${combined})`, async t => {
  const f = fixture(t), { repository } = f, agentId = 'owner';
  f.generator.supportsPlannedOrganization = true;
  f.generator.supportsCombinedConsolidation = combined;
  const recent = f.seed(1, { content: 'Lin made a second visit to the museum.' });
  const earlier = f.seed(2, { enqueue: false, content: 'Lin first visited the museum in May.' });
  for (const memory of [recent, earlier]) {
    const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: memory.id, content: memory.content });
    repository.linkSource(memory.id, source.id);
  }
  repository.upsertEdge({ agentId, fromMemoryId: recent.id, toMemoryId: earlier.id,
    relation: 'same_thread', weight: 1, confidence: 1 });
  await runSemanticTaskMaintenance({ repository, agentId, structureGenerator: f.generator, flushStructure: true });
  const [plan] = repository.listConsolidationRuns(agentId);
  assert.equal(f.calls.length, 0);

  // The earlier record is still a good candidate. An edit before it is selected
  // should be seen by the provider without cancelling or replacing the queued work.
  const correction = 'Lin first visited the museum in June.';
  repository.editMemoryManually({ agentId, memoryId: earlier.id, patch: { content: correction } });
  await f.run();
  assert.deepEqual(f.calls.map(request => request.schemaName).sort(), combined
    ? ['memory-organization-decisions-v4'] : ['memory-relation-proposals-v2', 'memory-structure-memberships-v1']);
  assert.ok(f.calls.every(request => JSON.parse(request.input).memories
    .some(memory => memory.id === earlier.id && memory.content === correction)));
  const [finished, ...otherPlans] = repository.listConsolidationRuns(agentId);
  assert.equal(finished.id, plan.id);
  assert.equal(finished.status, 'no_proposals');
  assert.deepEqual(otherPlans, []);
  assert.ok(repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-proposal'], statuses: ['completed'] })
    .every(task => task.result.structureBatch.parts === undefined));
});

test('token organization claims a full group below twenty and leaves a shared archive tail waiting across a retry', async t => {
  const f = fixture(t);
  f.generator.supportsPlannedOrganization = true;
  const { repository } = f, agentId = 'owner';
  const source = repository.upsertSource({ agentId, sourceKind: 'conversation', externalId: 'visit',
    content: 'Lin boarded the train and arrived at the museum.' });
  const memoryIds = Array.from({ length: 10 }, (_, index) => {
    const memory = f.seed(index, { enqueue: false, content: ' Lin boarded the train.'.repeat(index < 9 ? 316 : 145) });
    repository.linkSource(memory.id, source.id);
    return memory.id;
  });
  const tail = memoryIds.at(-1);
  runImmediateMemoryMaintenance({ repository, agentId, batchId: 'one-archive', memoryIds });
  const inspect = () => inspectMaintenance({ repository, agentId });
  const pending = () => repository.listMaintenanceTasks(agentId, { taskTypes: ['structure-proposal'], statuses: ['pending'] });
  assert.equal(inspect().structureQueue.accumulatingTaskCount, 0);

  const record = repository.recordConsolidationRun.bind(repository);
  repository.recordConsolidationRun = () => { throw new Error('Planning storage unavailable.'); };
  assert.equal((await f.run()).semanticTasks.tasksRetried, 1);
  assert.equal(f.calls.length, 0);
  assert.equal(pending().filter(task => !task.result.structureBatch).length, 1);
  assert.deepEqual(pending().find(task => !task.result.structureBatch).payload.memoryIds, [tail]);
  repository.recordConsolidationRun = record;

  assert.equal((await f.run()).status, 'completed');
  const first = JSON.parse(f.calls[0].input);
  assert.deepEqual(first.relationContext.anchorMemoryIds, memoryIds.slice(0, -1));
  assert.ok(!first.memories.some(memory => memory.id === tail), 'The waiting tail cannot be introduced as history.');
  assert.equal(inspect().structureQueue.accumulatingTaskCount, 1);
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(pending().map(task => task.payload.memoryIds), [[tail]]);

  await f.run({ flushStructure: true });
  assert.equal(f.calls.length, 2);
  const second = JSON.parse(f.calls[1].input).relationContext;
  assert.deepEqual(second.anchorMemoryIds, [tail]);
  assert.ok(second.candidateMemoryIds.length && second.candidateMemoryIds.every(id => memoryIds.slice(0, -1).includes(id)));
  assert.deepEqual(pending(), []);
});

for (const failure of ['planning', 'handoff']) test(`capable providers transfer accumulated memories atomically and recover failed ${failure}`, async t => {
  const f = fixture(t), members = [f.seed(1), f.seed(2)];
  const calls = [];
  const generator = Object.assign(async request => {
    calls.push(request.schemaName);
    assert.equal(request.schemaName, 'memory-organization-decisions-v4');
    return { output: { structure: { proposals: [{ operation: 'create', kind: 'episode',
      title: 'Shared experience', content: 'Two stages of the same outing.', memberIds: members.map(memory => memory.id), subjectRole: 'agent', subjectKey: 'owner',
      actorRoles: [], confidence: 0.9, rationale: 'Same outing.' }] }, relations: { proposals: [] } } };
  }, { supportsPlannedOrganization: true, supportsCombinedConsolidation: true });
  const record = f.repository.recordConsolidationRun.bind(f.repository);
  const finish = f.repository.finishMaintenanceTask.bind(f.repository);
  if (failure === 'planning') f.repository.recordConsolidationRun = () => { throw new Error('Planning storage unavailable.'); };
  else {
    let finished = 0;
    f.repository.finishMaintenanceTask = input => {
      if (input.result?.structureBatch && ++finished === 2) throw new Error('Handoff storage unavailable.');
      return finish(input);
    };
  }
  const options = { repository: f.repository, agentId: 'owner', structureGenerator: generator, flushStructure: true };
  const first = await runSemanticTaskMaintenance(options);
  assert.equal(first.tasksRetried, 2);
  assert.equal(calls.length, 0);
  assert.ok(f.repository.listMaintenanceTasks('owner', { taskTypes: ['structure-proposal'] }).every(task => task.status === 'pending' && !task.lease_owner));
  assert.ok(f.repository.listMaintenanceTasks('owner', { taskTypes: ['structure-proposal'] }).every(task => !task.result.structureBatch.organizationRunId));
  f.repository.recordConsolidationRun = record;
  f.repository.finishMaintenanceTask = finish;
  const report = await runSemanticMemoryMaintenance(options);
  assert.equal(report.status, 'completed');
  assert.deepEqual(calls, ['memory-organization-decisions-v4']);
  assert.equal(f.repository.listStructureProposals('owner').length, 1);
  await runSemanticMemoryMaintenance(options);
  assert.equal(calls.length, 1, 'Completed queue handoff and organization are not repeated.');
});

test('maintenance inspection uses the token queue without claiming or modifying tasks', async t => {
  const f = fixture(t);
  for (let index = 0; index < 19; index++) f.seed(index);
  const snapshot = () => JSON.stringify(f.database.prepare('SELECT * FROM memory_maintenance_tasks ORDER BY id').all());
  const before = snapshot();
  let probes = 0;
  const generator = Object.assign(async () => assert.fail('Progress does not generate.'), {
    measureInputTokens() { probes++; return 0; },
  });
  const inspect = () => inspectMaintenance({ repository: f.repository, agentId: 'owner', limit: 1, structureGenerator: generator });
  const waiting = inspect();
  assert.equal(waiting.tasks.length, 1);
  assert.equal(waiting.structureQueue.accumulatingTaskCount, 19);
  assert.equal(waiting.structureQueue.pendingMemoryCount, 19);
  assert.equal(snapshot(), before);
  const measured = probes;
  assert.ok(measured > 0);
  assert.deepEqual(inspect().structureQueue, waiting.structureQueue);
  assert.equal(probes, measured);
  f.seed(19);
  assert.equal(inspect().structureQueue.accumulatingTaskCount, 20);
  assert.ok(probes > measured);
  await f.run({ flushStructure: true });
  assert.equal(f.calls.length, 1);
  assert.equal(inspectMaintenance({ repository: f.repository, agentId: 'owner', limit: 1 }).structureQueue.pendingMemoryCount, 0);
});

test('terminal partial organization remains visible in workload health on a fresh connection', async t => {
  const filename = path.join(createTestDirectory(path.join(os.tmpdir(), 'suzu-partial-organization-')), 'memory.db');
  const f = fixture(t, filename);
  f.seed(0);
  f.seed(1);
  const structureGenerator = Object.assign(async () => {
    throw Object.assign(new Error('Model output was truncated.'), { code: 'MAX_TOKENS' });
  }, { supportsPlannedOrganization: true, supportsCombinedConsolidation: true });
  const result = await runSemanticMemoryMaintenance({ repository: f.repository, agentId: 'owner',
    structureGenerator, flushStructure: true });
  assert.equal(result.status, 'completed-with-failures');
  assert.match(result.consolidation.results[0].error, /incomplete work/u);

  const reopened = closeAfterTests(openMemoryDatabase(filename, { readOnly: true }));
  const status = inspectMaintenance({ repository: new MemoryRepository(reopened), agentId: 'owner' });
  assert.equal(status.consolidationRuns.incomplete, 1);
  assert.equal(status.consolidationRuns.failed, 0);
  const progress = maintenanceWorkStatus(status, { structureGenerator });
  assert.equal(progress.total, 0);
  assert.equal(progress.failures, 1);
});

test('malformed planned organization stays queued across maintenance passes until it recovers or exhausts retries', async t => {
  const filename = path.join(createTestDirectory(path.join(os.tmpdir(), 'suzu-malformed-organization-')), 'memory.db');
  const f = fixture(t, filename);
  f.seed(0);
  f.seed(1);
  let calls = 0;
  const structureGenerator = Object.assign(async () => {
    calls++;
    throw Object.assign(new Error('Organization returned invalid JSON.'), { code: 'MEMORY_PROVIDER_INVALID_STRUCTURED_OUTPUT' });
  }, { supportsPlannedOrganization: true, supportsCombinedConsolidation: true });
  const inspect = () => {
    const reopened = closeAfterTests(openMemoryDatabase(filename, { readOnly: true }));
    const status = inspectMaintenance({ repository: new MemoryRepository(reopened), agentId: 'owner' });
    return { status, progress: maintenanceWorkStatus(status, { structureGenerator }) };
  };

  const first = await runSemanticMemoryMaintenance({ repository: f.repository, agentId: 'owner',
    structureGenerator, flushStructure: true });
  assert.equal(first.status, 'completed');
  assert.equal(first.consolidation.results[0].status, 'retry-pending');
  assert.equal(inspect().status.consolidationRuns.planned, 1);
  assert.equal(inspect().progress.total, 1);
  assert.equal(inspect().progress.failures, 0);

  const second = await runSemanticMemoryMaintenance({ repository: f.repository, agentId: 'owner', structureGenerator });
  assert.equal(second.status, 'completed');
  assert.equal(second.consolidation.results[0].status, 'retry-pending');
  assert.equal(inspect().status.consolidationRuns.planned, 1);

  const third = await runSemanticMemoryMaintenance({ repository: f.repository, agentId: 'owner', structureGenerator });
  assert.equal(third.status, 'completed-with-failures');
  assert.equal(third.consolidation.results[0].status, 'failed');
  const terminal = inspect();
  assert.equal(terminal.status.consolidationRuns.planned, 0);
  assert.equal(terminal.status.consolidationRuns.failed, 1);
  assert.equal(terminal.progress.total, 0);
  assert.equal(terminal.progress.failures, 1);

  const callsAtLimit = calls;
  const fourth = await runSemanticMemoryMaintenance({ repository: f.repository, agentId: 'owner', structureGenerator });
  assert.equal(fourth.consolidation.selected, 0);
  assert.equal(calls, callsAtLimit);
});

test('an added history link makes the queue ready immediately across database connections', t => {
  const filename = path.join(createTestDirectory(path.join(os.tmpdir(), 'suzu-inspect-')), 'memory.db');
  const f = fixture(t, filename);
  const agentId = 'owner';
  const current = f.seed(1, { content: '小明去了美术馆。' });
  const generator = Object.assign(async () => assert.fail('Queue inspection never calls the generator.'), {
    measureInputTokens(request) {
      const input = JSON.parse(request.input);
      const includesOld = (input.historicalMaterial?.memories?.length || 0) > 0 || input.memories.length > 1;
      return includesOld ? 17_344 : 1_000;
    },
  });
  const work = () => maintenanceWorkStatus(inspectMaintenance({ repository: f.repository, agentId,
    structureGenerator: generator }), { structureGenerator: generator }).pending.tasks;
  assert.equal(work(), 0);

  const history = closeAfterTests(openMemoryDatabase(filename));
  const writer = new MemoryRepository(history);
  writer.upsertMemory({ id: 'prior-visit', agentId, kind: 'event', layer: 'episodic', subjectRole: 'agent',
    subjectKey: 'owner', worldFrame: 'physical', content: '小明约好去美术馆。', knownAt: '2026-09-01T08:00:00.000Z' });
  writer.upsertEdge({ agentId, fromMemoryId: current.id, toMemoryId: 'prior-visit', relation: 'associated_with',
    weight: 0.9, provenance: 'association-builder-v1' });
  assert.equal(work(), 1);
  history.close();
});
