# 事件日历精度与无日期相对次序合同

本文档定义 Suzu Memory 在事件接入、分块归档、提取与检索展示中的原生时间合同：支持**无日历时间**、**纯日期（`YYYY-MM-DD`）**、**完整时间戳**三种来源精度，明确 `occurredAt` 与 `knownAt` 的组合语义，并在无日历场景下保留可验证的相对次序与关系方向，同时保持相关性排序独立。本合同复用现有表结构与主流程，不提升 SQLite `SCHEMA_VERSION`（保持 `v76`）。

---

## 1. 来源日历精度、独立获知时间与事项日期依据

### 1.1 两类正交时间维度与事项日期来源依据

系统严格区分以下两个互不替代的时间维度：

1. **来源日历精度（Source Calendar Provenance）**：表示来源事件本身是否具备可验证的日历锚点，由 `(sourceTimeKnown, sourceTimePrecision)` 表达，贯穿 `memory_input_events → source_records → memory_nodes`（以及 `known_at` 与状态 `valid_from`）。该维度唯一决定自然衰退（`naturalDecay`）资格、对话基准日与“获知时间”展示。
2. **事项明确日期（Explicit Stated Matter Time）**：表示记忆正文明确陈述的公历日期或区间（`event_date`、`event_start`、`event_end`、`eventTimeRange`、`expectedDate`、`expectedTimeRange`）。

**历史无依据占位日期与新提取明确事项日期的区分规则**：
- 历史归档存在同时带有 `sourceTimeKnown: false` 与占位时间戳（如占位 `event_start`、`event_date`、`expectedDate` 或区间）的存量行；旧合同已明确压制此类无依据日期。
- 因此，当节点标记 `sourceTimeKnown === false` 时，程序仅在节点携带由归档校验写入的明确依据标记 **`metadata.explicitEventTime === true`**（且非 `timelineOrder: 'synthetic-only'`）时，才信任其事项日期字段参与绝对日期检索、区间归并、模型材料投影（`modelCalendarFields` / `deriveEpisodeBoundary`）与上下文展示。
- 该依据标记**只能**在归档阶段对模型从原文提取并经程序校验为合法绝对公历日/区间的派生记忆写入，绝不写入话语节点、相对时间推测或合成时间戳。
- 由此同时满足两条约束：
  1. 仅有旧 `sourceTimeKnown: false` 标志而无 `explicitEventTime: true` 的历史存量行，其占位 `event_date` / `event_start` / `expectedDate` / 区间在归档读取、日历查询、模型材料与展示全链路继续被严格压制，绝不泄漏；
  2. 新归档的无日历来源明确事项日期记忆同时携带 `sourceTimeKnown: false`、`known_at: NULL` 与 `explicitEventTime: true`，既可被绝对日期搜索命中并在模型上下文中作为事项日期展示，又因来源日历未知而保持 `naturalDecay` 衰退为零且不泄漏来源发言日/获知时间。

### 1.2 `appendEventSources` 三态输入与 `knownAt` 合同

| 来源状态 | `sourceTimeKnown` | `sourceTimePrecision` | `occurredAt` 合法输入 | `knownAt` 合法输入与缺省规则 |
| --- | --- | --- | --- | --- |
| 无日历 | `false` | `'none'` | 省略、`null` 或 `""`（与非空 `occurredAt` 或 `'date'`/`'timestamp'` 冲突抛 `EVENT_SOURCE_INVALID`） | **必须省略、`null` 或 `""`**；无发生时间（含显式 `sourceTimeKnown: false` 或省略 `occurredAt`）却传入非空 `knownAt` 时，**显式抛 `EVENT_SOURCE_INVALID`**，绝不静默丢弃，也不以 `knownAt` 冒充 `occurredAt` |
| 纯日期 | `true` | `'date'` | 合法公历日 `YYYY-MM-DD`（拒绝 `2026-02-30` 等非法日），`sourceTimePrecision` 可省略或为 `'date'` | 省略/空值时默认继承 `occurredAt`（纯日期）；显式传入时独立校验，允许为合法 `YYYY-MM-DD` 或合法带时区/`Z` 的 ISO 8601 时刻，并保留 `knownAt` 自身精度 |
| 完整时间戳 | `true` | `'timestamp'` | 带时区偏移或 `Z` 的合法 ISO 8601 时刻，`sourceTimePrecision` 可省略或为 `'timestamp'` | 省略/空值时默认继承 `occurredAt`（完整时间戳）；显式传入时独立校验，允许为合法 ISO 8601 时刻或合法 `YYYY-MM-DD`，并保留 `knownAt` 自身精度 |

- **矛盾与非法输入拒绝**：`sourceTimeKnown: true` 但缺有效 `occurredAt`、显式 `sourceTimePrecision` 与 `occurredAt` 形态不符、`knownAt` 格式非法，或无发生时间却提供 `knownAt`，统一抛 `EVENT_SOURCE_INVALID`。
- **审计墙钟隔离**：`recordedAt`（省略时取当前写入墙钟）仅作审计与存储写入时间，不进入 `input_hash`，绝不回填为发生时间、获知时间、对话参考日或排序依据。同一无日历事件在不同系统墙钟下重放，产生相同 `input_hash` 并幂等复用。

### 1.3 既有完整时间戳兼容与共享哈希合同

- **零冲突重放合同**：升级前已入库的完整时间戳事件在 `memory_input_events.metadata` 中不含 `sourceTimeKnown` / `sourceTimePrecision`。为保证既有宿主以原调用重放升级前存量行时不触发 `INPUT_EVENT_CONFLICT`：
  - 默认完整时间戳状态（`occurredAt` 为完整时间戳）在 `memory_input_events.metadata` 中**不额外写入**冗余默认精度标志；仅对非默认 `occurredAt` 状态（`none` / `date`）持久化精度标志。
  - `inputEventContentHash` 在计算哈希前对默认完整时间戳标志执行等价归一化（当 `occurred_at` 为合法完整时间戳且语义为默认时间戳时，省略默认 `sourceTimeKnown: true` / `sourceTimePrecision: 'timestamp'`），使省略标志与显式传默认时间戳标志的重放产出与升级前存量行完全一致的 `input_hash`。
  - `known_at` 直接参与 `inputEventContentHash`：省略 `knownAt` 与显式传入与 `occurredAt` 等价的 `knownAt` 产出一致哈希；改变 `occurredAt`、`knownAt` 的值或其精度（如纯日期与完整时刻互换）、或变更正文内容，均产生不同 `input_hash` 并正常抛 `INPUT_EVENT_CONFLICT`。
- **跨链路哈希一致**：备份恢复的 Agent 重绑（`importDatabaseAsAgent`）与离线来源升级（`adoptExperienceSourceEvidence`）与 `appendEventSources` 共用同一 `inputEventContentHash` 归一化规则。
- **历史存量识别**：缺少新标志的既有记录沿用既有 `sourceTimeKnown` 判定（非 `false` 且非 `synthetic-only` 视为已知），`occurred_at` 与 `known_at` 各自按已存列值形态识别精度（合法 `YYYY-MM-DD` → `'date'`，完整 ISO 时刻 → `'timestamp'`，空值或 `'unknown'` → `'none'`）。旧入口 `appendEvents` / `appendCompanionEvents` 继续兼容历史 `metadata.sourceTimeKnown === false` 写法。

### 1.4 零迁移存储映射（`SCHEMA_VERSION = 76`）

| 存储表 | `none`（无日历） | `date`（纯日期发生时间） | `timestamp`（完整时间戳发生时间） |
| --- | --- | --- | --- |
| `memory_input_events` | `occurred_at = 'unknown'`，`known_at = 'unknown'`，`recorded_at = 审计墙钟`；`metadata` 写入 `sourceTimeKnown: false, sourceTimePrecision: 'none'` | `occurred_at = 'YYYY-MM-DD'`，`known_at` 保留其自身合法精度（`'YYYY-MM-DD'` 或 UTC ISO）；`metadata` 写入 `sourceTimeKnown: true, sourceTimePrecision: 'date'` | `occurred_at = UTC ISO`，`known_at` 保留其自身合法精度（UTC ISO 或 `'YYYY-MM-DD'`）；`metadata` 不追加冗余默认标志 |
| `source_records` | `occurred_at = NULL`，`known_at = NULL`（不回退 `recorded_at`），携带 `none` 精度元数据 | `occurred_at = 'YYYY-MM-DD'`，`known_at` 保留自身合法精度（`'YYYY-MM-DD'` 或 UTC ISO），携带 `date` 精度元数据 | `occurred_at = UTC ISO`，`known_at` 保留自身合法精度（UTC ISO 或 `'YYYY-MM-DD'`） |
| `memory_nodes`（话语） | `event_date = NULL, event_start = NULL, known_at = NULL` | `event_date = 'YYYY-MM-DD', event_start = NULL`，`known_at` 保留自身合法精度（`'YYYY-MM-DD'` 或 UTC ISO） | `event_date = NULL, event_start = UTC ISO`，`known_at` 保留自身合法精度（UTC ISO 或 `'YYYY-MM-DD'`） |
| `memory_nodes`（派生记忆） | 当支撑来源均无日历时：`known_at = NULL`，状态 `valid_from = NULL`，节点标记 `sourceTimeKnown: false`；仅当原文自述合法公历日时保留 `event_date` 等并写入 `explicitEventTime: true` | `known_at` 保留关联来源 `known_at` 自身精度（`'YYYY-MM-DD'` 不补时刻，UTC ISO 保持时刻） | 保持既有行为，保留关联来源 `known_at` 自身精度 |

> 状态观察表与提案表中的非空审计时间列仅作执行审计，下游凡涉及日历比较、模型展示或衰退计算，均以来源与节点的 `sourceTimeKnown` 及有效日历字段为准，绝不把审计时间当作日历事实。

---

## 2. 端到端链路语义

### 2.1 统一来源序、分块预选、历史上下文与认领索引合同

当存在 `sourceScope`（Product Event 执行范围）时，**分块预选（`pending`）→ 前序处理中检查（`processing`）→ 已归档上下文读取（`archived` 逆序）→ 最终认领（`claimPendingInputEvents`）→ 归档窗口与无 `knownAt` 状态批处理**，全部使用同一套可验证来源序与游标合同，杜绝上下游口径割裂：

- **统一来源序与游标键**：
  - **v2 经历范围**：`(experienceSequence, itemIndex, commitSequence, fragmentIndex, external_id)`。
  - **v1 Event 范围**：`(effectiveCommitSequence, commitSequence, fragmentIndex, external_id)`，其中 `effectiveCommitSequence` 在存在延后观察时取 `observation.commitSequence`，否则取 `commitSequence`。
  - **非 Product Event 无日历事件**：保持输入/提交顺序，不按 `recorded_at` 重排。
- **零迁移统一局部索引（不升 `SCHEMA_VERSION`）**：
  - 在可写打开数据库的幂等投影初始化阶段（与既有运行期局部索引同机制，保持 `v76`），为 `memory_input_events` 上 `lifecycle = 'active' AND protocol_version = 2` 的 Product Event 建立两个覆盖全部状态（`pending` / `processing` / `archived`）的局部索引：
    1. **v2 来源序索引**：过滤前缀 `(agent_id, status, owner, agentGeneration)`，有序范围与排序键 `(experienceSequence, itemIndex, commitSequence, fragmentIndex, external_id)`。
    2. **v1 来源序索引**：过滤前缀 `(agent_id, status, owner)`，有序范围与排序键 `(effectiveCommitSequence, commitSequence, fragmentIndex, external_id)`。
  - 上述四条读取路径在有 `sourceScope` 时必须显式带出局部索引谓词（`lifecycle = 'active'`、`protocol_version = 2`、来源版本与 `owner`/`agentGeneration`）及索引区间边界（v2 为 `experienceSequence > clearedThroughExperienceSequence AND experienceSequence <= experienceUpperBound`，v1 为 `effectiveCommitSequence <= eventUpperBound`），使 SQLite 直接命中局部索引并在索引层裁除越界未来记录与 v2 已清理记录，彻底消除全表扫描与临时排序。
- **有界读取与消除分块 `COUNT(*)`**：
  - **分块预选（`pending` 正序）**：沿索引正序有界读取最多单页窗口（如 500 条合资格行），仅多探 1 条合资格行以返回 `hasMore`（供分块策略判断队列是否满窗），**不再对全表或全量历史执行 `COUNT(*)`**。
  - **前序处理检查（`processing`）**：沿同一索引定位 `status = 'processing'` 且统一游标 `< 当前首条待处理事件` 的首条合资格记录，命中 1 条即停，无 `COUNT(*)`。
  - **已归档上下文（`archived` 逆序）**：沿同一索引对 `status = 'archived'` 且统一游标 `< 当前首条待处理事件` 执行逆序有界扫描，收满上下文上限即停，无全量历史解析与 `COUNT(*)`。
  - **最终认领**：未指定候选 ID 时沿同一 `pending` 索引游标有界推进（跳过区间内残余不合资格行如 v1 空间级 `clears` 或 v2 `commitSequence > globalEventUpperBound`），直至凑满单批配额（事件数、token 预算与分片/同轮完整性）或到达上界；由分块预选传入有界 `candidateEventIds`（≤ 500）时复用同一统一来源序。保留 `listInputEvents` 对既有需要 `total` 调用方的兼容。

### 2.2 提取提示词、时间校验与归档

提示词修改遵循正向聚焦与职责分离原则：结构性时间精度转换、边界校验与来源元数据由程序处理，自然语言语义理解交由模型，不以关键词表或正则替代语义判断。

- **实际发送给模型的消息头三态**（初抽与修复请求统一口径）：
  - `none`：消息头显示 `[unknown]`（无星期、无 `获知时间`/`Known at`、无写入墙钟）。
  - `date`：消息头显示 `[YYYY-MM-DD (Day)]`（星期由字面日期计算，不补时分秒与时区偏移，跨时区不漂移）。
  - `timestamp`：保持现有带时区偏移与星期的完整时刻格式。
  - **独立 `knownAt` 展示**：当来源有日历且 `knownAt` 与 `occurredAt` 不同时，附加 `[获知时间=<formatted>]` / `[Known at=<formatted>]`，按 `knownAt` 自身精度格式化（纯日期输出字面 `YYYY-MM-DD`，完整时刻按配置时区输出带偏移时刻）。
- **提示词说明**（`packages/extraction/resources/system-prompt.md`、`system-prompt.en.md` 及动态批次输入头）：
  - 按本批消息实际出现的精度给出简明正向说明：`YYYY-MM-DD` 表示仅知公历日期（无具体时刻）；`unknown` 表示消息无日历基准，未给出公历日的相对时间留在正文并留空结构化时间字段，原文明确陈述的绝对公历日期仍提取为结构化日期。
- **解析与归档行为**：
  - 基准日提取（以 `occurredAt` 为对话基准日）与日期比较均按字面日期键处理，消除负偏移时区下纯日期前漂一天的问题。
  - `clock: "now"` 对完整时间戳保持既有行为；对纯日期仅落 `event_date`、不生成 `event_start`；对无日历返回空值。
  - 无日历消息中模型从原文提取的合法绝对公历日/区间允许入库为事项日期，同时程序为该派生记忆写入 `sourceTimeKnown: false`、`known_at: NULL` 与 `explicitEventTime: true`。
  - 跨批短时间间隔话语连边仅适用于完整时间戳；同批连续话语沿认领后的统一来源序建立 `followed_by`。

### 2.3 检索、自然衰退与无日历查询

- **查询参考时间 `now` 三态**（覆盖 `MemoryService.search`、`retrieveMemories`、`createMemorySearchSession`、`POST /v1/search` 及搜索工具包装层）：
  - `now === undefined`：沿用当前默认墙钟，保持既有调用兼容。
  - `now === null`（显式无日历参考）：**不抛错、不回填今天**。显式绝对日期或区间问句仍正常解析匹配；依赖“今天”的相对表达（如“昨天”“最近”“上周”、无年份月日、`offset`）不抛错且不补今天，回退普通语义/词法/实体检索（结构化 `offset` 工具参数返回明确非法查询错误）；召回重激活安全跳过墙钟年龄计算。
  - `now` 为合法 `YYYY-MM-DD`：按字面日期作为查询参考日，跨时区不漂移。非法非空值继续报错。
- **`naturalDecay` 豁免合同**：
  - 当候选记忆 `sourceTimeKnown === false`（无论是否携带 `explicitEventTime: true` 的事项日期），或查询 `now === null` 时，自然衰退必须豁免：`naturalDecay.scoreAdjustment === 0`，统计归入豁免计数而非调整计数。
  - 对无日历记忆，在不同系统墙钟下执行相同检索，相关性分数与排名必须完全一致；完整保留既有语义、词法、实体、事件相关性与可见范围/资格限制。
  - 对 `sourceTimeKnown === true`（含纯日期与完整时间戳）且 `now` 有效时，保持既有正常衰退行为；纯日期 `known_at` 按配置时区的日历日差计算年龄，完整时间戳 `known_at` 按精确时差计算，跨时区不漂移。
- **剥离审计墙钟干扰**：
  - 候选召回、同分决胜、日历范围读取与修订链追踪中，凡涉及 `sourceTimeKnown === false` 的记录，一律不得回退或比较 `recorded_at`。
  - 绝对日期查询与日期排序对 `sourceTimeKnown === false` 的节点，仅在具备 `explicitEventTime === true`（且非 `synthetic-only`）时读取其明确事项日期，历史无依据占位日期继续严格屏蔽。

---

## 3. 无日历场景下的可验证相对次序与关系语义

### 3.1 相关性榜与展示次序分离

- **绝不为展示把相关性榜改成时间榜**：`result.candidates` 与 `result.records` 继续按相关性与效用排序（保留既有版本配对与父子挂载）。
- 相对次序、状态覆盖方向与证据依据通过每条记录的结构化字段与模型可见文本显式呈现，不以召回排名、写入墙钟、行号或陈述先后充当事实发生顺序。

### 3.2 可比来源域与证据边界

仅从已验证的 `source_records` 元数据链提取结构化来源坐标，严格限定可比范围：

| 来源类型 | 可比域 | 可验证序号 | 不可比边界 |
| --- | --- | --- | --- |
| Product Event v1 | `(v1, owner)` | `commitSequence`（延后观察时另列 `observationSequence`，不覆盖原 `commitSequence`） | 跨 `owner` 不可比 |
| Product Event v2 | `(v2, owner, agentId, agentGeneration)` | `experienceSequence`（含 `itemIndex` 细序）与 `commitSequence` 分别保留 | 跨 `owner` 或跨 `agentGeneration` 不可比 |
| 多来源派生记忆 | 仅当全部有效来源同属一可比域 | 输出区间 `[min..max]`（单值显示 `#n`，多值显示 `#min–#max`） | 重叠区间无严格全序；跨多域来源不输出单域序号 |
| 无 `eventSource` 的普通/历史记忆 | 无 | 不输出来源序号 | 严禁以 `recorded_at`、ID 或行号伪造全序 |

- **迟报边界**：来源提交序号仅证明同域提交顺序，经历序号仅证明 Agent 的接纳顺序，**均不等同于现实事件发生顺序**（后提交消息可能迟报更早发生的事件）。
- **延后观察双序冲突未决规则**：当同域无日历状态出现延后观察，导致原提交序（`commitSequence`）与经历接纳/观察序（`experienceSequence` / `observationSequence`）方向相反，且**缺少显式修订/覆盖边**时：
  - 两种顺序必须**分别展示**，不以其中任一序覆盖另一序；
  - 保留未决语义（不自动将任一方标为已被取代，不仅凭单边序号自动替代当前生效状态）。

### 3.3 关系边分类：覆盖、生命周期终止与建立依据

检索层仅读取满足当前可见范围与状态证据资格的有效有向边，严格区分三类语义：

1. **覆盖 / 修订关系（`supersedes`、`corrects`）**：明确的版本替代或更正。仅当存在该类有效边（或受有效覆盖证据支撑的 `superseded` 状态）时，才将目标标注为旧版本/被取代/被更正并标明覆盖者。
2. **生命周期终止关系（`completes`、`cancels`）**：对目标/计划的完成或取消。明确展示为完成/已被完成或取消/已被取消，不混作“取代”。
3. **确立依据关系（`established_from`）**：方向为 `已确立状态 (established) → 支撑来源/推断状态 (inferred)`，仅表达状态晋升的**建立依据**，**绝不**凭该边认定目标失效或将其标为“已被取代（旧版本）”。

### 3.4 公开返回契约与模型可见文本

1. **结构化返回**（`result.records[*]`，以及开启 `includeCandidateContext` 时的 `result.candidates[*]`）：
   - `sourceOrder`（仅当存在可验证同域坐标时出现，否则省略）：
     ```json
     {
       "domain": "product-events",
       "version": 2,
       "agentGeneration": 1,
       "commitSequence": { "min": 10, "max": 10 },
       "observationSequence": null,
       "experienceSequence": { "min": 2, "max": 2 }
     }
     ```
   - `revisionLinks`（仅含 `supersedes` | `corrects` | `completes` | `cancels`，无有效边时省略）：
     `[{ "relation": "supersedes", "direction": "outgoing" | "incoming", "targetMemoryId": "mem-..." }]`
   - `provenanceLinks`（仅含 `established_from`，无有效边时省略）：
     `[{ "relation": "established_from", "direction": "outgoing" | "incoming", "targetMemoryId": "mem-..." }]`
2. **模型可见文本**（`result.records[*].text`、`result.fragments[*].text`、`result.context`、`searchSession.execute().text`）：
   - 保持 `result.context` 由各条记录文本拼接的既有契约；`createMemorySearchSession` 中引用标识按会话页短编号（如 `m1`、`m2`）映射，直查返回记忆 ID。
   - **时间标注三态**：
     - `none` 且无经校验的 `explicitEventTime`：`[时间未知]` / `[Time unknown]`；
     - `none` 且具 `explicitEventTime: true`：展示明确事项日期（如 `[事件日期：2025-05-01]`），不伪造来源发言日或获知时间；
     - `date`：`[2026-09-06]` 或 `[事件日期：2026-09-06]`（无时分秒、无时区偏移）；
     - `timestamp`：保持既有完整时刻格式。
   - **同域无日历来源序标注**（仅存在可验证 `sourceOrder` 且涉无日历展示时输出）：
     - 中文：`来源提交序号：product-events#2（仅表同域提交顺序，非事件发生顺序）`；存在延后观察双序时同时列出：`经历序号：product-events/g1#2；来源提交序号：#10（仅表同域提交与接纳顺序，非事件发生顺序）`。
     - 英文：`Source commit order: product-events#2 (submission order within domain only, not event occurrence order)`（延后观察时同时列出 `Experience order` 与 `Source commit order`）。
   - **覆盖与依据标注**：
     - 覆盖/生命周期（来自 `revisionLinks`）：中文 `覆盖关系：取代 <ref>` / `已被 <ref> 取代`（`corrects`→`更正`，`completes`→`完成`，`cancels`→`取消`）；英文 `Revision: supersedes <ref>` / `superseded by <ref>`。
     - 建立依据（来自 `provenanceLinks`）：中文 `建立依据：<ref>`（出边）/ `作为 <ref> 的建立依据`（入边）；英文 `Established from: <ref>` / `Basis for: <ref>`。
   - **无日历相邻话语**：按 `followed_by` 边方向与可比来源序排列，不使用 `recorded_at`。

---

## 4. 性能与查询边界

- **输入管道统一索引覆盖**：v1/v2 来源序局部索引覆盖 `pending` 分块预选与认领、`processing` 前序检查与 `archived` 逆序上下文四条热路径，索引前缀收窄范围并消除临时排序；分块路径通过 `limit + 1` 探测 `hasMore`，彻底消除全量 `COUNT(*)` 与历史逐行资格解析。
- **检索元信息与关系读取**：来源坐标与覆盖/依据边按**实际检索展示集合**（包含最终选中/展开/折叠记录、挂载的话语上下文邻居，以及开启 `includeCandidateContext` 时的返回候选集）执行批量查询，禁止逐条 N+1 查询；读取来源坐标时只读取元数据与时间列，禁止拉取 `source_records.content` 正文大字段。
- **日历检索剪枝**：纯日期话语复用现有 `event_date` 索引范围查询；无依据的 `sourceTimeKnown === false` 历史占位行在日历读取前剪枝排除。
