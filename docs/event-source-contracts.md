# Product Event 来源、检索范围与清理

本接口面向拥有正式 Event 存储的宿主。Memory 接收宿主提供的事件与来源范围，保留实际发送者、接收 Agent、互动空间和观察位置。入口位于 `@suzu-memory/service`，当前数据库为 schema v75。`initialize()` 沿既有迁移升级数据库，保留记忆、向量和激活状态。

来源范围支持按 Event 全局提交位置限定的 v1 格式，以及按 Agent 已接纳经历位置限定的 v2 格式。以下两种范围按宿主已有的坐标模型选用；现有 companion API 继续可用。

## 按来源读取输入

`memory.listEventSourceInputs({ owner, spaceId, commitSequence, offset: 0, limit: 100 })`
按所属 Agent 和原始 Event 的来源位置读取输入，返回 `{ items, total, offset, limit }`。
页大小为 1–500，offset 为非负整数。查询使用已有 Product Event 来源索引，
包括该来源的分片、修订及已撤回输入，供宿主执行来源撤回和恢复核对。
该维护接口不代替正常检索的来源有效性过滤。

## 消费已提交 Event

### Event 提交位置（v1）

```js
const scope = {
  owner: 'product-events', agentId: 'agent-a', eventUpperBound: 120,
  clears: [{ spaceId: 'direct-a', throughSequence: 90 }],
};
memory.appendEventSources({
  scope,
  events: [{
    occurredAt: '2026-09-06T03:00:00.000Z',
    content: { text: 'B 发来的实际内容。' },
    source: {
      version: 1, owner: 'product-events', recipientAgentId: 'agent-a',
      eventId: 'event-119', spaceId: 'shared-space', commitSequence: 119,
      eventType: 'message.created', sender: { kind: 'agent', id: 'agent-b' },
      topology: { kind: 'space', spaceKind: 'shared' },
    },
  }],
});
```

`source` 是不可变的 JSON 快照，必须有实际 owner、Event ID、Space ID、正整数提交序号、Event 类型、sender、接收 Agent 和 topology。`recipientAgentId` 由调用方的正式体验读取证明；只有上游确实提供完整接收集合时才填写可选 `recipientAgentIds`。额外的可读身份或内容 hash 随来源保留。

延后观察的来源可声明 `observation: { eventId, commitSequence, occurredAt }`，引用真实的观察事实；原始消息的 Event 身份、顺序和发生时间保持不变。观察顺序不得早于原消息，检索与维护同时要求消息和观察顺序处于 `eventUpperBound` 内。没有该字段的来源沿用原上界规则。

`topology.kind` 支持 `space` 和 `direct-user-agent-dm`。后者必须声明实际两个参与者 `{kind,id}`，包括接收 Agent 和一个本地用户；sender 必须是其中一个参与者。一般 Space 的 `participants` 可省略，不会补入假定用户或 Agent。自身 Agent、主要用户、其他 Agent/用户、system/world/unknown 的实际身份分别保留；原始发言的 speaker 和 participant 不再依赖固定双人模板。

内部使用 protocol 2 和既有分片、输入表、归档租约。稳定 external ID 为 `encodeURIComponent(owner) + ':' + encodeURIComponent(eventId)`。同一来源和材料重放复用原行，冲突材料被现有 input hash 拒绝。单次追加和 `progress.consumedThroughSequence` 同事务提交。调用方负责提供该固定上界内真实读取到的有效 Event；该进度表达调用方声明的消费覆盖，不替代上游体验存储的证明。

结果保留原追加 API 的 `accepted/inserted/reused/events`，增加 `progress` 和只含 Event ID 的 `cleared`。超过上界抛 `EVENT_SOURCE_FUTURE`，跨 Agent 抛 `EVENT_SOURCE_AGENT_CONFLICT`。清空范围必须包含已持久化的全部截止位置，否则抛 `EVENT_SOURCE_SCOPE_STALE`。已清来源重放不会恢复正文。

### Agent 经历位置（v2）

```js
const experienceScope = {
  version: 2, owner: 'product-events', agentId: 'agent-a',
  agentGeneration: 1,
  experienceUpperBound: 2,
  globalEventUpperBound: 2000,
  clearedThroughExperienceSequence: 0,
  contentRevision: 0,
};
memory.appendEventSources({
  scope: experienceScope,
  events: [{
    occurredAt: '2026-10-06T00:00:00.000Z',
    content: { text: 'B 在群里的发言。' },
    source: {
      version: 2, owner: 'product-events', recipientAgentId: 'agent-a',
      agentGeneration: 1,
      eventId: 'group-event-10', spaceId: 'shared-space',
      commitSequence: 10, eventType: 'message.created',
      sender: { kind: 'agent', id: 'agent-b' },
      topology: { kind: 'space', spaceKind: 'shared' },
      experienceRef: {
        experienceId: 'experience-2', experienceSequence: 2,
        itemIndex: 0, sourceEventId: 'group-event-10',
      },
      observation: {
        eventId: 'observation-2000', commitSequence: 2000,
        occurredAt: '2026-10-06T01:00:00.000Z',
      },
    },
  }],
});
```

`experienceRef` 引用宿主实际保存的经历条目，`sourceEventId` 必须与原 `eventId` 相同。`experienceSequence` 为正整数，`itemIndex` 为非负整数；来源与 scope 的 `agentGeneration` 必须一致。示例中的旧群消息保持原提交位置 10，在后来观察并接纳为经历 2 时进入该 Agent 的消费范围。

v2 范围同时要求经历位置在 `(clearedThroughExperienceSequence, experienceUpperBound]` 内，原消息和可选观察的提交位置不超过 `globalEventUpperBound`。消费进度使用 `progress.consumedThroughExperienceSequence`；Event 全局序号不代替 Agent 的经历进度。`getEventSourceProgress({ scope: experienceScope })` 返回该范围的持久消费状态。

宿主提供当前代次、内容修订号和清空经历截止位置。清空或来源修订后使用更新的范围；已经持久化的清空门禁不能通过重放旧来源撤回。v2 的 `eraseEventSources` 使用同一范围合同，按所属 Agent 的经历截止位置清理。

离线转换可通过 `adoptExperienceSourceEvidence({ scope, resolveSource, consumedThroughExperienceSequence })` 为既有 Event 来源补齐经历坐标。调用方必须提供已经确认的对应关系，转换保留原来源身份、正文、图节点、提取状态和历史模型材料。

## 有来源范围的检索

```js
const result = await memory.search(query, { sourceScope: scope, persistTrace: false });
// result.fragments[*].eventSources：本次实际物化记忆与证据的真实 Event 来源。
```

范围在候选装载、图扩展、当前状态补全、embedding 候选和最终物化中生效。输入必须为有效 protocol 2，来源字段与实际输入类型、sender 一致。归档从同组输入生成来源正文和分片 ID，旧数据导入在绑定时核对正文。检索按分片 ID 和记忆引用检查全部来源是否有效。未知来源、未来 Event、撤回/清空来源及混合失效来源的派生节点被排除；独立的有效原文和记忆仍参与原有 RAG。

主题范围按定义时记录的输入记忆追溯来源。后来加入的成员按各自来源参与检索和清理。事件概述和历史概述同时按保存的输入记忆及成员关系追溯，支持事件再归入主题。移除定义或概述曾引用的成员时，相关文字仍需刷新。刷新任务按可用成员范围认领，向量化和检索按已存文字的来源筛选。来源清理沿相同依赖删除派生内容，普通关联边不构成来源依赖。

`scoped_exception_to` 的宽泛状态→局部例外、局部例外→宽泛状态两个方向，均使用同一读快照的 eligible memory IDs。补全先排除不合格来源，再按原顺序选择；较新的失效根不会挡住后面的有效根。没有有效补全时保留原有效节点，正文、选中节点与片段来源保持一致。

有范围检索的全部数据库读取使用同一 SQLite 读事务，跨 embedding await 的并发归档不会替换最终证据正文。返回前释放读事务，再读取当前 epoch 和截止位置验证；清理或 v2 来源修订可以否定在途旧快照。新的有效 Event 保留在库中，供后续上界读取。

scoring、候选融合、衰减、主体/时间/现实条件、证据选择策略保持原实现。最终片段返回来源数组，应用无需再次遍历图并丢弃整份结果。embedding 记录其文档引用的 memory IDs；有范围检索只使用依赖全部可验证的向量。迁移前没有依赖信息的向量仍可供旧 API 使用，有范围检索等待正常重建向量。

清理改变持久 epoch。持有旧 SQLite Repository 的提取、embedding、维护或检索执行在写回或返回时失败；当前 search 不会把失效期间生成的 trace 写回。产品 Event 的 usage ledger 只保留路由标识与数值计量，不写 provider 回显正文。该机制不撤销清空前已经发送给外部 provider 的请求，产品 Host 应同时停止和等待其在途执行。

## 候选预览、轨迹与激活

```js
const result = await memory.search(query, {
  sourceScope: scope,
  persistTrace: false,
  reactivate: false,
  options: { includeCandidateContext: true, maximumReturnedCandidates: 5 },
});
// result.candidates[*].memoryId：候选记忆 ID。
// result.candidates[*].recallContext：按 maximumContextChars 预算渲染的可读预览。
// result.candidates[*].recallContextTruncated：该候选预览是否因预算被截断。
// 使用 sourceScope 时，候选预览同时保留 eventSources。
```

`includeCandidateContext` 默认关闭，开启后为每个返回候选附加可读材料及状态、现实范围和时间性质。候选保持各自的主体和来源，主焦点的证据展开位于 `fragments`。已有记忆 ID 可通过 `search(query, { anchors: memoryIds, sourceScope: scope })` 用于关联查询。旧请求携带的 `anchorSelection` 字段会被忽略。

| 选项或方法 | 行为 |
| --- | --- |
| `persistTrace` | 默认 `true`，控制详细检索轨迹的持久化。关闭时返回结果仍可包含用于解释检索的 `trace` 字段。 |
| `reactivate` | 默认 `false`，控制本次搜索是否写入召回激活。它与轨迹保存分别控制；排序仍可读取已有激活状态。 |
| `activationId` | 稳定使用身份。`reactivate: true` 且 `persistTrace: false` 时必须提供；保存轨迹的激活也可沿用轨迹身份。 |
| `reactivateRecall({ activationId, memoryIds, sourceScope })` | 独立记录一组有效记忆的激活，要求稳定 `activationId`，并检查所属 Agent、活跃状态与可选来源范围。 |

schema 44 的持久回执使同一使用身份的重试不会重复增加激活值。调用方为新的使用指定新的身份；激活状态与回执在同一事务内保存。

## 可恢复的按范围物理清理

```js
const job = memory.eraseEventSources({ id: 'stable-product-cleanup-id', scope });
// { id, agentId, owner, requestHash, scope, phase, complete, result }
memory.getEventSourceCleanup(job.id);
memory.recoverEventSourceCleanups();
```

`id` 与规范化 scope 固定绑定；不同材料复用 ID 抛 `EVENT_SOURCE_CLEANUP_CONFLICT`。可选同步 `onProgress(job)` 在持久阶段后报告进度，回调失败会留下可恢复状态。`initialize()` 在物化待处理结构前自动恢复未完成清理。

| 持久阶段 | 实际处理 |
| --- | --- |
| `fenced` | 同事务保存来源截止位置、清理请求和新的写入 epoch。新调用不能退回旧范围。 |
| `database-cleaned` | 同事务清掉命中的全部输入分片正文、原始来源正文、混合或专属派生记忆、FTS、相关向量、修订/提取/维护/检索快照与其真实引用；校验所有外键。 |
| `complete` | 清理 Memory 管理的备份及 import/restore 暂存数据库、更新备份 hash，移除可视化缓存并净化本 Agent 的 usage 诊断正文。仍需重算的偏好保存在 `result.pendingPreferenceTargets`，可在启动时继续处理。 |

重试清理用原请求核对任务 ID 和物理清理范围。派生偏好重算遵循当前已提交的清理边界，读取继续受原任务的可见上限约束。遇到已切换协议或 Agent 世代的旧任务时，保留重算目标供库级恢复处理。

清理依据输入 ID、source links、memory links、辅助记录的外键和结构化快照引用，不通过正文关键字猜测归属。混合派生节点及混合批次/分析快照被移除；有效来源、原文、独立派生记忆及其审计保留。同批的有效 processing 输入重新变为 pending，继续走原租约机制。实体名称和别名只保留可由剩余来源验证的部分，已配置的 Agent/用户身份不被清除。

辅助 join 记录通过真实外键命中的父记录，其自身 ID 也进入清理闭包。因此 `recordStateAnalysisRun` 使用默认空 `batchId`、`output` 只含自然语言时，仍会根据 memory/source join 删除受影响的分析正文，并继续清理依赖该分析的观察记录。live 数据库与受管备份使用同一闭包；独立分析和原有效证据保留，文件阶段结束后才返回 `complete`。

闭包按 `(table, id)` 保存依赖。父记录自身命中、向父记录传播和对子记录的 FK 检查均保留 schema 声明的目标表。JSON 使用既有命名引用的所属类型，例如 `selectedIds` 指向 memory、`analysisRunIds` 指向分析运行；普通说明文字、provider request ID 和裸对象 ID 不建立依赖。不同表的合法主键相同，不会使独立 trace、feedback、分析或观察继承另一张表的清理。

保留无正文 input/source/memory tombstone、原 hash、最小来源 ID/序号、单调进度和清理阶段以保证幂等；数据库触发器阻止 fresh Repository 恢复已擦除的正文、向量或来源链接。数据库事务完成时再次推进 epoch，覆盖持久 fence 建立后才打开的在途 Repository。多个 Agent 共用测试数据库时保留其他 Agent 的行；生产布局仍是每个 Agent 一个库。

清理覆盖 SQLite 可读取记录和本 owner 管理的派生文件，不承诺磁盘空闲页、系统快照或介质上的取证级擦除。用户选择到 owner 目录外的导出文件属于另行管理的导出材料。清理路径必须在该 Agent 的显式数据根下，且每个祖先、目标和备份子树均不得通过 symlink/junction 重定向；无法确认文件归属或完成文件阶段时不返回 complete。

已交付 Suzu Lives v1 的 `metadata.suzuLives + metadata.host.id='suzu-lives-events'` 输入可按其真实 Event/Space/Agent/序号清理。这个兼容读取只用于擦除，不把旧的不完整来源升级成可检索的 v2 证据。

## 提取校验与验证

`@suzu-memory/service` 导出 `validateMemoryExtractionOutput(request, output)`，支持 `long-term-memory-extraction-v4` 和 `long-term-memory-extraction-repair-v5`，拒绝未知 schema。首抽将 `modelInput` 和 `modelSchema` 发送给模型。首抽和修复使用同一套字段还原与候选校验。已知的完整消息编号和片段编号统一还原为 `sourceRefs`，日期字符串还原为时间对象。每条记忆在顶层直接声明 `category`、`target`、`revisionAction` 和 `key`，并兼容解码历史带 `classification` 外壳及旧 `target.object`/`target.trigger` 包装的输入。事件动作留空时，程序按已明确的时间状态填 `cancel` 或默认 `add`，保留显式动作。状态候选使用提取标题和程序生成的稳定草稿键，后续状态分析决定最终动作。旧标签和键仍可读取。身份维度、关系对象等实际目标须提供。已声明的动物或组织可以作为参与者，原话的发言人从事件身份读取。

模型在 `reality` 标记每条语义记忆。原话和来源保留输入事件的世界，一条原话可以同时支持现实和叙事内容。有明确叙事框架的输入沿用其 `world_frame`。从普通对话提取时，虚构和角色扮演使用 `fictional` 框架并保留各自的 `reality`，假设使用 `hypothetical`，梦中情节 `dream` 存为 `reality: fictional` 与 `world_frame: dream`。语义记忆及派生状态继承来源的世界 ID。接入方可为独立叙事提供不同的 `world.id`；非现实状态、实体和整理以 `reality`、框架与 ID 一起限定范围。偏好判断可以引用固定证据边界内的原话，并按该任务的叙事世界比较语义材料。默认搜索按可用来源和查询相关度召回各世界，显式 `world` 可以限定结果。

模型判断每条记忆的时间归属。程序核对来源以及日期、时刻字段的格式和一致性。时间缺失、无效或互相矛盾时，事件仍可按正常证据规则入库，时间字段按可确定的精度保存。独立新增的事件可以保留未知时间状态，进行中的约定可以带明确的截止时间。旧修复草稿仍可读取，续修先校验已保存的草稿。

对于以发言日为基准的相对日期，模型在同一次回包的 `time` 中填写 `ref` 和 `offset`，例如 `"0day"` 表示发言当天，`"1month"` 表示下个月。事项就在消息发出时发生，用 `ref` 和 `clock: "now"` 取消息时间戳。明确的相对区间填写起点和 `through`，事件持续整个区间时填写 `spansRange: true`。抽取层以本条证据中的发言时间和配置时区换算，也是初抽、修复和通用校验接口处理 `time` 的同一个入口。日期基准或参数不可用时，保留正文与其他有效字段。读取历史修复稿时丢弃已退役的 `timeEvidence`，继续使用已有的有效日期。范围存于 `metadata.eventTimeRange`。日期未定的范围须被查询日期完整覆盖，明确持续的事件按重叠日期匹配。范围和计算得到的具体日期都绑定原始时间来源。

抽取模型输出在每条记忆顶层用 `category` 选择语义类别，按类别填写 `target`、`revisionAction` 与 `key`，`subject` 和 `actors[].person` 引用本批人物表中的 `P` 编号，表外人物使用明确名称，`time` 保存已知日期或时刻，未知时为 `null`。类别对应的状态目标由同一合同限定，解码层兼容历史 `classification` 外壳。

`parseGeneratedLongTermExtraction` 校验模型输出；`normalizeGeneratedLongTermExtraction(output, built)` 使用 `buildLongTermExtractionInput` 返回的人物表，将其转换成归档所需的主体、人物角色和状态目标。正常事件处理入口已完成这一步；直接调用 `archiveLongTermEvidence` 的接入方传入转换后的 `memories`。人物引用只在所属批次解析，真实身份及存储键由程序处理。

抽取修复请求的每个 `candidates[]` 项包含固定的 `candidateIndex`、最新 `draft` 和对应的 `validationError`。有窗口标识时，`sourceWindows` 列出该候选从初始引用确定的可用窗口。引用无法定位时采用原批次材料。首抽、修复和归档校验消息引用，单条记忆的证据须来自同一窗口。

首抽和抽取修复按完整模型输入与预留输出以 24,000 token 为默认分批目标，输出预留最多 8,192 token，并受生成器的输出上限限制。首抽依次去掉可选后文和前文，再按完整消息拆批。抽取修复按候选草稿拆批，保留各批候选对应的 `contextWindows`。单条原话或单项修复仍超过分批目标时，带着预算诊断送模。首抽配置里的 `maximumRequestTokens` 是显式硬上限，即使设置值恰好为 24,000 也按硬上限处理。生成器可声明 `contextTokenLimit` 或 `maximumContextTokens`。超硬上限时保留原文或待修草稿，其余项目继续。响应截断时各子批继承剩余修复次数，重试只发送尚未解决的草稿。

`draft` 保留待修的拆分条目及其实体声明。首抽和修复回包都先在本地还原确定的 JSON 边界，完整候选逐条校验。剩余无法读取的片段使用 `draft.rawOutput` 和 `draft.partial: true`，整份回包无法恢复时只保留 `draft.rawOutput`。只需核对证据的候选带 `repairField: "sourceRefs"`，模型返回 `candidateIndex`、`status: "repaired"` 和 `sourceRefs`，程序更新原草稿的引用并重新校验。涉及重新提取事实的修复仍可返回 `memories`，支持逐条保留有效结果。

`responseFeedback` 记录上一轮回包问题，草稿自身的校验错误另存。顶层 `entities` 保存已确立的绑定，修复可复用这些引用或为新对象分配新编号。已通过的拆分条目和相关实体及时保留。截断时拆小待修范围，继续使用本轮预算。未完成草稿随维护失败任务保存，沿用原人物表和实体作用域。旧版单候选任务由同一入口读取。

续修时按条核对仍有效的原话和窗口。来源已撤回或原话版本变化时，终止依赖它的草稿，继续处理原话仍有效的草稿。本次范围以外的草稿等待合格范围。模型只接收当前有资格使用的正文和上下文，归档前再核对实际引用。原始 Event 修订与既有库启动会清理引用失效来源的临时回退结果和事件关联。

仅保留原话的整批重试读取已归档的证据版本，只追加通过校验的候选。删改过的原档从当前重试退出，生成后提交前核对仍可用的引用。按逐条归档或撤回回执结算，拆批后只完成一段时返回 `retry-partial` 并保留原任务。来源撤回和启动恢复使用同一结算规则。重开后从后续段继续，已完成段沿用原回执。重试仍产生待修结果时，保留对应的新失败记录。


`packages/service/test/event-source-contracts.test.mjs` 使用真实 SQLite、既有提取/检索/embedding API、备份和外键校验。覆盖 v41 有数据迁移、其他 Agent/本地用户/Space、长分片和修订正文、混合来源、同批恢复、跨 Agent 保留、范围检索、迟到提取/embedding 写回。两个子进程分别停在持久 `fenced` 和 `database-cleaned` 阶段，由父进程 SIGKILL 后重开真实数据库恢复。其他延迟 provider 和回调异常是注入故障，分别标明，不冒充远端服务中断。

`packages/service/test/event-source-repair.test.mjs` 另外覆盖双向状态补全的未来/清空/未知来源、双向有效补全、跳过较新未知根，以及空 batch 分析父记录和间接观察在 live/backup 中的清理、独立分析保留与重启幂等。

`packages/service/test/event-source-id-scope.test.mjs` 验证 live/backup 中跨表同 ID 的自身命中、SQL FK、batch/provider 标识和 JSON 引用区分，同时检查真实派生记录删除、有效 source 保留、外键完整性和重启幂等。

## 固定来源范围内的维护与模型材料

`runMaintenance`、`runSemanticMaintenance` 和 `runEmbeddingMaintenance` 接收 `{sourceScope, signal}`。已有 Event 来源的数据库要求显式 scope；缺少时抛 `EVENT_SOURCE_SCOPE_REQUIRED`。未接入 Event 的旧数据库仍支持原 API。`processPendingEvents/syncEmbeddings/analyzePendingState/processConsolidation/search` 也接收该范围与取消信号，嵌套调用由 `withRepository(callback,{sourceScope,signal})` 传播，复用原 Repository、队列和租约。

HTTP SDK 的 `processPendingEvents`、`runMaintenance` 和 `search` 同样通过选项传入 `sourceScope`；HTTP 层将它交给同一 Service 校验。

状态分析在原请求行上持久认领，并按 Agent 串行推进身份匹配与状态形成；多个 Service 实例不会同时购买同一分析。默认租约为 15 分钟，过期后可重新认领，显式 `recoverRunningMaintenance({force:true})` 也会回收状态分析认领。已被接管的执行不能写入迟到结果。分析等待期间证据或比较状态变化时返回 `deferred`，保留后续处理机会；该变化不算模型失败，不立即自动重试。已完成的模型调用仍记入费用流水。

原有 input、maintenance、state request 和 consolidation 选择在 SQL LIMIT 前筛选来源；带未来、未知或混合失效来源的任务不认领、不增加 attempt，不制造失败审核。范围内任务继续按原顺序处理，后续合格上界可处理先前等待任务。已有当前 canonical state 若不合格，相关分析请求等待，不将它解释成“没有当前状态”。scope 只是调用选择，不改变已消费的其他有效 Event。

执行结束时关闭该 ALS 范围的有效期；在执行期间建立的长期 Host/异步回调不能把已结束的旧 scope 带到后续调用。仍在执行的嵌套调用继续继承 scope 和 signal。

结构/关系快照、状态分析原文与来源、当前状态比较、图扩展及 utterance 向量相邻上下文均使用 `createEventSourceView` 的同一范围。每次材料或 claim 边界刷新视图，允许使用本次执行刚提交的合格派生节点。ALS 同时检查 signal 和持久 epoch；模型返回后、异常降级前和数据库写入前再次检查，取消后的迟到响应不能写回成功、失败或审核行。未完成任务保留既有租约，由原过期恢复方法回收。

内核传给真实 generator 的 request 增加 `sourceMaterial`：

```js
{
  version: 1,
  sourceScope: scope,
  memoryIds: [], sourceIds: [], inputEventIds: [],
  eventSources: [],
}
```

它来自实际 typed snapshot/input builder，并通过原输入→source→memory 链验证。结构和关系 prompt 的序列化省略这项追溯元数据；组合调用合并子请求来源；抽取修复继承原抽取来源。embedding 函数与 embedMany 的第二参数也带 `{sourceMaterial,signal,model,dimensions}`；旧 provider 可以忽略新增参数。`createOpenAiCompatibleEmbeddingProvider.describeRequest(texts)` 与实际 HTTP 共用构造器，返回不含授权头的 URL/body，便于 Host 在发送前保存准确请求。

状态分析 run 将材料存到原 `metadata_json.eventSourceMaterial`，不升级数据库 schema。范围内 canonical review 只读取依赖全部可验证的 observation/run。迁移前没有这份实际材料的历史 analysis run 不被当成范围内模型证据，仍保留在库供旧 API/人工检查；此边界不通过猜测旧 prompt 重建来源。

生成请求的 `input` 与 `schema` 声明发送材料和结果合同。其他任务可用 `modelInput`、`modelSchema` 及 `decodeOutput` 处理短引用。状态分析使用 `memory-state-judgment-v1`，每个家族有一份静态 Schema。`sourceRecords`、`memories`、`candidates` 复用同一版本的材料，原文与记忆正文一致时使用 `contentSourceId` 引用。候选包含识别用的历史锚点及当时可比较的当前版本。

事件延续和归组、因果共用整理请求的记忆、原话表及新旧材料预算，每条待判断事件通过 `candidateIds` 列出其允许候选。整理与定向修复可用 `memoryDefaults` 保存共同元数据，单条记忆字段覆盖默认值。定向修复仅带有问题的事件、对应候选与 `validationErrors`，模型在修复模式下可对独立事件返回 `resolution: "new"`；正文与来源保持完整，程序侧 `input` 仍使用逐项合同。

状态判断请求按同一抽取批、Agent、主体、世界、家族、语言及时区组装。默认维护轮最多领取 500 项，可用 `maximumStateRequests` 或 `maxRequests` 限制领取数。完整输入与输出预留以 24,000 token 为默认分批目标，输出按供应商上限预留最多 8,192 token。每次请求的 `stateAnalysisTasks` 声明原任务 ID 和短编号，`input.tasks` 列出各任务可以引用的材料。输出 `results` 中的每项都含 `taskId`、`matchRef`、`observations` 和 `links`。程序按证据顺序应用，更早任务的 tN 只能指向其实际提交的可用版本。可解析响应的缺项、重复项或形状错误各自处理。

模型从本任务的材料选择短引用，程序还原并检查证据与候选归属。只有一个原话来源时，模型的公共 `sourceIds` 填 `[]`，程序绑定该来源。身份任务由程序绑定请求中的身份字段，模型负责判断原话是否符合该字段。送模的原话和状态时间按记忆库时区显示，日期和已有证据记录按原精度保存。

`analyzePendingState` 和批处理入口的 `firstStageBatchOptions` 接受 `maximumRequestTokens` 和 `maximumReservedOutputTokens`。显式给出的 `maximumRequestTokens` 同时是请求硬上限。装批用 DeepSeek V4.1 分词器计量模型材料、提示词和 Schema，使用配置的输出预留。单个完整状态任务可以超过默认分批目标。输出截断时缩小批次。`matchRef` 和 `links` 在同一次调用完成目标识别和新旧状态比较。

一组任务在原请求表中由同一执行者原子领取，并分别校验租约、输入及候选版本。通过领域校验的模型结果保存在各自任务的恢复点，写入失败或重启后，在材料、提示词及合同一致时复用。任务完成时移除恢复点。缺失或无效的子结果只重试对应任务。共享模型回执在分发结果前记账一次，各任务关联同一回执。来源变化或租约被接管使结果失效时，已收到的费用回执仍保留。

`@suzu-memory/service` 新导出 `assertMemoryTaskRequest(request)` 和 `validateMemoryTaskOutput(request,output)`。前者检查注册版本和精确 schema，后者先检查声明的 wire 形状，再调用既有 extraction/repair、structure/relation、检索上下文 proposal/critic 及状态判断的领域解码。状态分析按 request.stateFamily 校验静态工具，并在可解析的响应里保留有效项。组合巩固分别检查子域，未知 schema 拒绝。`managementStatus()` 返回真实数据库路径与计数，不执行生成；既有管理、审核和 staging 备份 API 可继续复用。

`event-source-maintenance.test.mjs` 覆盖 LIMIT 前等待、混合/未知来源、快照与 embedding 实际输入、当前状态、抽取上下文、取消及租约恢复；`model-task-validation.test.mjs` 调用实际组合请求构造器验证各角色和子 schema。`event-source-experience.test.mjs` 覆盖 v2 经历进度、延后观察、清空门禁及受管备份。
