# 记忆整理与模型接入

`runSemanticTaskMaintenance` 按整理的完整请求 token 预算领取并保存分组。默认 OpenAI-compatible generator 支持合并判断，已领取的分组原子交给持久化 consolidation run。`runSemanticMemoryMaintenance` 在同一轮继续执行该计划。

自动整理按记忆被知晓的顺序装入新记忆及其原话。默认以 24,000 token 为分批目标，计入系统提示词、JSON Schema、与本组相关的历史、512 token 模板余量和最多 6,144 token 的输出。下一条放不下时本组就绪。可选历史已移除且新记忆已无法再拆时，允许超过分批目标并记录诊断。未满的尾批留在队列，仍可正常召回。DSH 压缩对话、明确调用 `flushStructure: true` 和评测收尾时处理尾批。

后台整理为同批新记忆共用历史候选。程序沿已有直连、共同来源和同类两跳关系查找，并用全文和可用向量补充；事件延续额外保留少量近期事件。普通弱关联在整理时按相似性写入，模型从同批候选判断事件延续。确认延续后移除同一对记忆的自动弱边及反向重复线程边，已确认的延续独立于弱关联的数量预算。历史候选使用同一模型材料预算。历史很少时，剩余预算可分给新记忆；高相关历史可优先于末尾新记忆。较早一组的有效结果能够成为较晚一组的候选或归组目标。事件延续、归组和因果共用一次模型请求，记忆及原话按 ID 共享。

归组时，`episode` 与 `topic` 统一作为固定范围容器：新建分组均根据首批成员直接输出简短精准的 `title` 与一句话固定范围 `content`（`episode` 界定单一具体事项及关键主体或对象，`topic` 界定稳定主题领域与归属范围；具体日期、单步进展与最新状态留在成员记忆和事件延续链中）。符合已有容器范围的后续记忆可追加为成员，创建与后续追加分别记录和撤回。向已有 `episode` 或 `topic` 追加新成员统一走 `linkOnly`（只写成员关系边，对 `episode` 确定性扩展时间边界），不再调用摘要模型重算。`episode` 成员编辑、删除、争议或解绑均不触发摘要刷新；`topic` 仅在首批定义成员变更或解绑时触发有界范围刷新（从当前存活成员按定义成员优先截取至多 12 条）。升级前残留的未完成在途 `create` 计划如缺少范围说明，由摘要任务按固定范围补齐。

事件延续判断新事件是否与候选属于同一具体事项，以及是否完成、取消或纠正。合批请求中可比较同世界、有活跃原话的任一可见事件。模型判断两端关系，程序从两端绑定活跃原话，校验通过即更新事件身份与关系边。证据不足时保留原记忆和审核记录，同一事件对的双向不确定判断共用一次审核。漏项或结论自相矛盾时允许一次定向修复，复用原候选范围，其余有效结果继续原流程。事件编辑、删除、恢复或来源变更使旧判断失效时，把受影响的记忆交回整理队列。升级时仅转交尚未完成的旧延续任务。

因果分析是附加任务，识别关键经历、动机和条件对人物后续选择、目标、关系及持续反应的影响，返回发现的关系或空列表。它沿用本轮材料及合批入口。每个模型任务只接收本职语义判断所需的说明；字段和可选引用由 Schema 描述，去重、来源版本、保存与恢复由程序处理。

关系区分 `causes`（发生原因）、`reason_for`（决策理由）和 `condition_for`（适用条件），方向从原因、理由或条件指向受影响的记忆。`rationale` 是保留解释归属和确定程度的简短解释，`scope` 保存原话明确的适用范围。范围随提案的 `metadata.scope` 及拥有的边保存。召回为选中的记忆读取符合当前来源范围和关系强度阈值的解释，将说明和范围附在正文中；背景记忆不必占用另一条正文名额，其来源一并计入追溯。范围变化本身不执行目标或其他状态转换。

## 审核是事后管理

通过程序校验的整理结果自动生效，供召回和后续维护使用。审核台提供事后查看、确认、纠错和撤回；不打开审核台、不点击接受，不能阻断正常运行。`pending` 表示尚未人工复核，不表示结果不可使用；自动生效也不应把记录改成人工已接受。

人工确认只记录复核结论，不重复生成或应用结果。驳回、撤回须移除该提案仍然拥有的结果，保护后续修改和其他有效结果，并保留可追溯记录。重试、重启和重复生成不得复活已撤回结果。

格式、引用、主体与世界范围、原始证据和来源版本仍由程序校验。未满足这些条件属于数据或分析尚未完成，须保留明确的失败与自动恢复路径；不能仅因尚未人工复核而停用有效结果。生成、保存、召回和历史数据恢复遵守同一合同。

符合直接自述规则的非偏好状态在完成分析的同一事务写入正式结果及其归属，审核继续显示待复核。确认沿用已写入的结果，撤回按记录清除该次状态版本或补证及其证据清单。原话编辑或软删除后，相应证据退出使用。失去全部依据的状态暂时退出召回，恢复同版原话可恢复仍归原提案所有的结果。可写服务启动时，旧版系统代确认的记录恢复为待复核，并保留原自动操作的审计信息。历史分析已完成但尚未应用的结果仍按当前程序校验恢复。

已应用的状态变更同时记录新版本及其对旧版本的截止。人工撤回或原始依据失效时，撤回仍归该变更所有的截止，沿已记录的版本恢复最近仍有效的旧状态。恢复原话时核对旧状态的版本和当前归属。只有已生效待审记录的旧库也按来源恢复。人工撤回及后续修改保留其优先级，审核台和实际写入沿用同一撤回条件。

本人明确表达的偏好在同一事务保存分析结果和实际写入。新建、补证、替换和场合例外均可在待复核时供正常召回使用。确认只记录审核。撤回按这次写入的归属处理偏好版本、历史截止时间和补充证据。软删除原话会让受影响的结论停止生效，观察保留供复查和恢复。恢复同版原话后，由原始观察和来源快照校验恢复原结论。软删除补证原话时，仅暂停使用该补证，其余有效证据继续支持原结论。恢复同版原话即可继续使用补证，人工撤回会解除补证关系。新版结论、人工撤回和已改写的来源优先。明确改口沿用同一事项的匹配结果及范围判断。评估工具可另行比较行为反证、局部拒绝和暂时条件。

从行为形成的推断偏好复用已完成的分析，按当前有效证据形成带版本的状态。状态在待复核时自动生效，确认只记录审核，撤回按所属版本回退。编辑、删除、恢复原话或清除来源后，复用当前有效证据重新累计，证据中的会话标识用于区分场景。历史版本升级保留审核记录，失去证据依据的结果退役，有效版本按写入归属恢复。跨层晋升核对当前生效的推断版本、规范审核快照及专用政策。

有明确对象和范围的第三方转述，以及已发生的单次选择、接受或回避，保存为可检索的证据记忆。记录保留说话人、原话和证据版本，可通过记忆管理单条撤回。证据记忆独立于主体的当前偏好，来源失效时相应记录退役。启动时可复用历史分析恢复仍有效的记录。

因果关系的 `proposeMemoryRelation` 在同一事务内保存提案和有效边，返回的 `pending` 记录带有 `result_edge_id`。`resolveMemoryRelationProposal` 的 `accept` 记录确认，`dismiss` 撤回仍由该提案拥有的边；`revokeMemoryRelationProposal` 可撤回尚未复核或已经确认的有效结果。后续改写拥有独立版本，旧提案不能撤销它。关系的有效性跟踪两端的语义和实际引用的原话。追加未引用的新证据可保留当前有效边。端点或引用已经失效时，程序回收仍由原提案拥有的旧边，并保留历史审核记录。

可写的 `MemoryService.initialize()` 自动恢复尚未应用的历史因果提案。仅使用 core 的接入方在升级或启动恢复阶段调用 `materializePendingMemoryRelationProposals`；该函数按页处理全部待恢复记录。保存的来源版本有效时直接补建边；旧版缺少版本但保留了原始证据检查点时，核对证据和未改动的端点后恢复。无法确认当前有效性的材料交给现有维护队列重新分析，失效端点对应的旧结果退役。恢复保留人工审核状态，不自动标为已接受；只读服务不执行恢复写入。

待审或已确认的结构提案均可撤回。撤回按版本归属移除提案写入的内容，保留原确认记录、人工改写的主题和后来独立加入的成员。同一证据版本下重复提交已撤回的分组会沿用撤回决定。旧版已经生效的结构可根据现有结果和已链接成员完成确认。首次应用结构仍需原输入版本。

已写入固定范围容器（`episode` 与 `topic`）的来源由首批定义成员决定。后续 `linkOnly` 成员按各自的来源独立参与召回与擦除。`topic` 定义依据变更或撤回时触发有界范围刷新；`episode` 永不触发摘要刷新，历史遗留的 `episode` 摘要刷新任务在维护时直接跳过并恢复可召回。撤回更新过概述的历史提案时，只有证据版本仍对应原快照，旧概述才可回放。召回跳过等待刷新的 `topic` 概述及其派生内容，仍可检索有效成员。刷新失败任务关闭后继续等待有效版本。启动恢复从尚未应用的结构提案分页处理。

## Generator 合同

所有自动整理共用 token 领取规则。自定义 generator 实现成员判断和摘要任务时，可声明 `supportsPlannedOrganization: true`。使用原结构提案合同的 generator 仍接收该格式。已开始执行的任务按保存的检查点续跑。

| schemaName | 程序侧输出 |
| --- | --- |
| `memory-structure-proposals-v2` | `{ proposals: [...] }`；原结构提案合同，create 须给出完整 `title`、`content`、`memberIds`、`confidence`，可选 `subjectRole`、`subjectKey`、`actorRoles`、`rationale`；attach 须给出 `targetMemoryId`、`memberIds`、`confidence`，`title`、`content`、`rationale` 可选。 |
| `memory-structure-memberships-v1` | `{ proposals: [...] }`；create 必填 `operation`、`kind`、`title`、`content`（`episode` 与 `topic` 均必填一句话固定范围说明）、`memberIds`（至少 2 项）、`confidence`，`subjectRole`、`subjectKey`、`actorRoles`、`rationale` 可选（省略主体与角色时由程序按成员推导）；attach 必填 `operation`、`targetMemoryId`、`memberIds`（至少 1 项）、`confidence`，`rationale` 可选。 |
| `memory-organization-decisions-v2` | `{ structure, relations }`；structure 使用成员合同（`memory-structure-memberships-v1`），relations 使用 v2 关系合同。仅当同一 generator 同时声明 `supportsCombinedConsolidation` 时合并调用。 |
| `memory-organization-decisions-v3` | 非固定子集合同，按 `combinedOutputs` 包含 `continuity` 以及可选的 `structure`、`relations`，各分支分别使用事件延续、成员与 v2 关系合同。 |
| `memory-organization-decisions-v4` | 固定包含 `structure`、`relations`、`continuity` 三个顶层键，适用于同时声明 `supportsPlannedOrganization` 与 `supportsCombinedConsolidation` 的 generator。按正文中的 `tasks` 判断实际任务，未要求的分支返回空列表。模型侧 `continuity.matches` 仅返回 `matched` 或 `ambiguous` 条目（独立新事件直接省略、全部独立时返回 `[]`，不含 `rationale`；`contradicts` 须提供 `newQuote` 与 `oldQuote`），程序侧及定向修复允许 `resolution: "new"` 与可选 `rationale`。程序从模型的 JSON 回复中解码并校验各分支字段及证据。 |
| `memory-relation-proposals-v2` | `{ proposals: [...] }`；每项必填 `relation`、`fromMemoryId`、`toMemoryId`、`confidence`、`rationale`，可选 `evidenceSourceIds`（两端各有唯一来源时可省略，任一端有多个来源时须填）与 `scope`（原话未限定时省略）。使用摘录输入时顶层另含布尔字段 `needsFullEvidence`。 |
| `memory-consolidation-combined-v2` | `{ structure, relations }`；structure 使用原结构提案合同（`memory-structure-proposals-v2`），relations 使用 v2 关系合同。 |
| `memory-structure-summary-v1` | `{ title, content }`。 |
| `memory-structure-summary-batch-v1` | 按请求中各组 `key`（`group1`、`group2`……，至少 2 组）返回顶层键值对象 `{ group1: { title, content }, group2: { title, content }, ... }`。每组只概括自己的成员。 |

`request.schema` 是精确的程序侧合同，应以实际请求为准。发给模型时使用 `modelInput ?? input`、`modelSchema ?? schema` 和 `systemPrompt`，返回值通过 `decodeOutput` 还原后交给领域处理。成员判断在模型侧使用 `creations`、`attachments` 及受限短 ID：`creations` 每项用 `firstMemberId`、`secondMemberId` 和可选 `additionalMemberIds` 选择成员（新建 `episode` 与 `topic` 均必填一句话固定范围 `content`），且 `modelSchema` 不下发 `subjectRole`、`subjectKey`、`actorRoles`、`rationale`（由程序根据成员推导；程序侧仍兼容旧显式字段并保留冲突校验）；`attachments` 只列有新成员的目标，每个目标一项，直接提供 `{ targetMemoryId, memberIds, confidence }`（旧 `memory-structure-proposals-v2` 另允许可选的 `title`、`content`），其中 `memberIds` 须为非空数组。程序将 `creations` 与 `attachments` 还原为程序侧 `{ proposals: [...] }`；在 `memory-organization-decisions-v4` 的 `json-object` 模式下，省略或为 `null` 的空 sibling 列表会自动补为空数组 `[]`。

单组范围刷新请求包含 `members`（已有 `topic` 按定义成员优先有界截取至多 12 条）。合批（`memory-structure-summary-batch-v1`）时每组用 `key`（`group1`、`group2`……）标识，并以 `memberIds` 指向共享 `memories`，结果以各组 `key` 作为顶层字段返回 `{ title, content }`。程序保存选中成员的证据版本，即使模型沿用了同样的标题和范围说明。撤回能安全还原的历史摘要版本时复用已存结果，不再为 `episode` 入队摘要重算。

有可用成员的活跃事件簇与主题在发布摘要和向量维护时更新关联。程序用摘要词法和已有向量比较兼容世界的容器，默认每个容器最多保留三条 `associated_with`。已有 `part_of_episode` 或 `supports_topic` 的节点对只走成员关系。摘要失效时停用旧关联，摘要发布和向量就绪后各按当前材料计算。召回沿现有图扩展和来源约束使用这些边。整理候选仍按直接记忆、证据和成员关系选择。

附带历史材料的归组请求在顶层 `memories` 提供本批记忆，在 `historicalMaterial.memories` 提供历史参考，两部分原话通过 `sourceIds` 共用。`eventContinuity` 只引用本次提供正文的记忆。

默认 token 预算由 `@suzu-memory/core` 的 `MODEL_TOKEN_BUDGETS` 定义，使用随包提供的 DeepSeek V4.1 分词器。

| 入口 | 默认预算 |
| --- | --- |
| 首抽、抽取修复、状态首段、结构摘要、独立结构或关系判断 | 默认分批目标 24,000 token，输出预留至多 8,192 token，受生成器配置的上限约束 |
| 首抽原话窗口 | 正文目标 8,000 token，前后参考各 3,000 token |
| 自动整理合并判断 | 默认分批目标 24,000 token，含 512 token 模板余量和最多 6,144 token 输出 |

旧自动整理计划在恢复时沿用已完成的检查点，并按完整请求预算重新装未完成的工作。自定义 generator 单独调用结构或关系判断时，可显式指定该任务的候选条数、提案数或字符预算。

关系在模型侧和程序侧都用 `fromMemoryId` 指向原因、理由或条件，用 `toMemoryId` 指向受影响的行动、决定或状态。存在分批候选范围时，两端均须是选中的记忆，且至少一端属于本批。独立关系或存在额外范围限制时，`selectionScope.relations` 用 `currentMemoryIds`、`historicalMemoryIds` 和 `includeCurrentPairs` 描述候选资格；`memory-organization-decisions-v4` 在默认标准范围下会省略 `selectionScope` 中无额外限制的分支。送模时刻按记忆库时区显示：全部时间戳共用同一偏移时，顶层附 `timeZone` 与 `utcOffset`、各字段省去偏移后缀；存在不同偏移时逐项附偏移。实际时序和影响依据由模型参考事项时间、获知时间和原话判断。

同一事项的进展和明确更正由事件延续表达。未核实的不同说法按各自的来源保留。独立关系和自定义合批生成器使用对应的当前合同。已有提案、证据、人工撤回及恢复检查点沿用保存的程序侧方向。

程序使用与正式提案相同的 `validateStructureMembership` 校验主体、世界和成员范围，在生成概述前排除非法成员计划。日期边界、来源版本、合并成员、费用归属和恢复状态由程序维护；具体事项是否相同、是否应该归组以及因果关系仍由模型判断。

## 恢复和费用

成员判断、完成的关系及事件延续判断、概述和已落库提案都保存在同一 consolidation run 的检查点中，沿用同一租约。有效子结果独立落库。局部失败不阻塞可发布的分组。概述部分成功时，可以先提交成功的容器；重新打开数据库后复用其余已完成判断。容器或成员来源变化时重新规划，旧执行者失去租约后不能提交。

结构摘要对实际发送的材料去重，连同提示词、Schema 和每个结构约 384 token 的预留输出一起装批。调用方可用 `structureOptions.summaryTokenBudget` 调整 `maximumRequestTokens` 和 `maximumReservedOutputTokens`。单个结构超限时保留其来源与失败状态，其余组继续提交。输出截断时只拆未完成的摘要。缺少有效摘要的组可单独再试一次。

输入超过默认分批目标时优先减少低优先级历史，再按待办新记忆拆批。不可再拆的完整工作可以超过该目标，发送时记录估计总 token 和分批目标。超过显式请求硬上限时记录原因，其余项目继续。输出截断时，已完整返回且通过校验的结果先提交，剩余任务缩小范围重试。回复无法解析时，按失败任务重试。原始记忆仍可正常召回。模型调用失败或返回后材料失效，其已发生用量仍记账。共享回执只记一次。成员阶段的费用 feature 为 `memory-organization-membership`，最终概述为 `memory-structure-summary`，回执 metadata 保留实际 schemaName。

`assertMemoryTaskRequest`、`validateMemoryTaskOutput` 注册上述合同。状态、整理和摘要的分批协议先检查各自的请求和响应容器，各领域分别接收与诊断子结果。独立任务按其完整合同检查。

## 人物引用与宿主接入

人物写入以 `entities.id` 为准。记忆标题和正文保留可读底文，人物位置存为 UTF-16 字素边界上的 `personSpans`。原话来源保留当时的字面文字。当前姓名、称谓和同人关系由合格的状态证据提供，按来源范围、时间和世界读取。

全文索引和向量输入按人物区间使用对应世界中由宿主提供的参与者姓名。宿主更名时刷新涉及该人物的索引。

模型请求的 `people` 和 `relationships` 对照表属于当次请求。正文是字符串，其中 `⟦P1⟧` 指称表内人物，结构化人物字段填 `P1`。字面围栏和反斜线前加反斜线。新人物声明用 `E#`，附原话编号和可定位的姓名或称谓。宿主自定义生成器可发送 `modelInput` 与 `modelSchema`，并将模型结果交回同一次请求对应的调用。程序保存可读底文、人物区间和稳定实体 ID。

`beforeReply` 的 `memoryContext.content` 提供自然姓名。直接对接作答模型时，用 `prepareModelReply()` 取得同次的 `context`、`instruction`、`decode` 和 `close`。宿主发送材料和引导后，用 `decode` 恢复最终答复中的人物名称，再归档答复。`executeChatTurn` 已处理这条路径。工具查询可用 `personRefs` 传递该轮 `people` 中的人物编号。每页只附该页出现的人物与关系，字素和人物区间完整续读，同一轮内编号稳定。

人物引用存储自 Schema v67 起引入（当前数据库为 Schema v75）。升级前建议保留数据库备份，回退时从该备份恢复。姓名与亲属展示由读取视图更新，已存有效向量继续按现有来源和模型合同复用。
