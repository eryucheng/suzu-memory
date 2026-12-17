# 临时参与者接入合同

本文档定义 Suzu Memory 中**临时参与者（Temporary participant）**的通用接入合同与持久化边界，将三件事明确分离：

1. **可写入原始来源**：临时参与者作为事件发送者或拓扑成员时，原始事件、来源正文与话语证据完整保留，可追溯、可检索。
2. **可提及于事件叙述**：在属于持久主体、事件主体或世界对象的记忆标题与正文中，允许以字面名称自然提及临时参与者。
3. **不可建立持久人物身份**：在持久化之前及全部读回投影链路中，确定性排除临时参与者作为持久人物实体、记忆主体、结构化人物角色、状态/反思目标或可链接 `personSpans`。

本合同复用既有 Product Event 来源合同、人物身份模型与存储结构，保持 SQLite `SCHEMA_VERSION = 76`，不新增迁移，不修改或清理历史库。

---

## 1. 接入声明、规范化与兼容合同

### 1.1 声明字段与类型校验

宿主在 `appendEventSources` 的 `source.topology.participants[*]` 中声明可选布尔字段 `temporary`：

```js
// 中文示例
{
  topology: {
    kind: 'space',
    spaceKind: 'shared',
    participants: [
      { kind: 'agent', id: 'agent-lingyin', name: '铃音' },
      { kind: 'local-user', id: 'user-chengyan', name: '程砚' },
      { kind: 'agent', id: 'guest-xuzhao', name: '许昭', temporary: true },
    ],
  },
}

// English example
{
  topology: {
    kind: 'space',
    spaceKind: 'shared',
    participants: [
      { kind: 'agent', id: 'agent-suzu', name: 'Suzu' },
      { kind: 'local-user', id: 'user-owen', name: 'Owen' },
      { kind: 'agent', id: 'guest-miles', name: 'Miles', temporary: true },
    ],
  },
}
```

| `participant.temporary` | 入口行为与语义 |
| --- | --- |
| `true` | 声明该参与者在当前事件来源中为临时参与者（仅一次性出场，不建立持久人物身份）。 |
| `false` 或省略 | 持久参与者，完全维持既有行为；规范化后不保留冗余 `temporary: false`。 |
| 非布尔值（如 `'true'`、`1`、`null`、对象、数组） | 入口明确拒绝，抛 `EVENT_SOURCE_TOPOLOGY_INVALID`。 |
| 同事件拓扑中相同 `(kind, id)` 矛盾声明 | 同一 `topology.participants` 中对同一 `(kind, id)` 同时声明 `temporary: true` 与 `false`/省略时，抛 `EVENT_SOURCE_TOPOLOGY_INVALID`。 |

### 1.2 固定身份规范化、直连拓扑解耦与可盘查告警

- **固定主用户的实际生效配置**：服务默认启用主关系（`createPrimaryRelationship !== false`），此时省略或传入空 `primaryUserId` 会归一为固定主用户 `'user'`；仅当接入方显式配置 `createPrimaryRelationship: false` 且未提供非空 `primaryUserId` 时，生效的 `companionIdentity().primaryUserId` 才为空（无固定主用户）。显式提供非空 `primaryUserId` 时，该 ID 始终为固定主用户。
- **区分直连拓扑合法性与身份持久化资格**：`direct-user-agent-dm` 仍按既有合同校验实际两方（接收 Agent 与一个 `local-user`）及发送者归属，不因拓扑为直连而整类禁止 `temporary: true`。当生效 `primaryUserId` 为空（即配置 `createPrimaryRelationship: false` 且无非空 `primaryUserId`），或直连中的 `local-user` 与已配置固定主用户不同时，该 `local-user` 允许声明 `temporary: true` 并按来源临时隔离。
- **固定持久身份误标不报错阻断，规范化放行并记告警**：为避免上游误传参数卡死记忆同步队列，以下两种与记忆库既有固定身份职责冲突的声明不在入口报错打回，而是由入口**规范化移除该参与者的 `temporary: true` 标记**，按正常持久身份放行写入，并登记可盘查的告警/诊断记录：
  1. **接收 Agent 自身（记忆库拥有者）**：`participant.kind === 'agent' && participant.id === recipientAgentId` 且 `temporary === true`。
  2. **生效固定主用户**：生效 `primaryUserId` 非空，且 `participant.kind === 'local-user' && participant.id === primaryUserId` 且 `temporary === true`。
- **告警/诊断可盘查契约**：
  - `appendEventSources` 在发生上述规范化去标时返回结构化 `warnings` 数组，每项包含 `code: 'EVENT_SOURCE_TEMPORARY_NORMALIZED'`、`eventId`、`participantKind`、`participantId` 与 `reason`（`'recipient-agent-cannot-be-temporary'` 或 `'primary-user-cannot-be-temporary'`）；无误标时省略 `warnings`，不改变既有返回形态。
  - 同时在对应输入事件的 `metadata.eventSourceDiagnostics.warnings` 中持久化相同诊断记录，可通过既有来源查询接口 `listEventSourceInputs` 盘查。
  - 对既有输入事件（包括已归档行）重放时若新出现固定身份误标，入口按幂等去重方式合并诊断记录，不改变 `input_hash`、规范化 `eventSource` 快照与输入处理状态；诊断元数据不参与内容哈希，不升库版本。

### 1.3 来源快照与哈希兼容

- **单一真相源**：规范化后的不可变 `eventSource` 快照随输入事件持久化，作为下游提取、归档、修复与读回判定临时参与者的唯一依据；输入事件的 `participants` 列表维持既有形态，不追加冗余字段。
- **幂等与既有机制兼容**：
  - 对未传 `temporary` 的事件，规范化后的 `inputEventContentHash` 与既有来源合同完全一致，旧事件原样重放幂等复用，不触发 `INPUT_EVENT_CONFLICT`；传入 `temporary: false` 与省略 `temporary` 产出完全一致的规范化快照与内容哈希。
  - 对同一事件变更有效 `temporary` 语义重放时，因不可变来源快照变化而正常触发 `INPUT_EVENT_CONFLICT`；被规范化去标的固定身份误标在重放或上游修正去标后均产出相同规范化输入哈希，保持幂等不冲突。
  - 备份重绑（`importDatabaseAsAgent`）与离线来源升级（`adoptExperienceSourceEvidence`）按既有规则改写来源并重算哈希，保留已声明的 `temporary: true` 标记，不额外修改缺省字段。

---

## 2. 身份、来源、世界与读回投影边界

临时参与者约束按**稳定身份 + 引用来源 + 已有世界边界**执行，复用现有人物身份合同，不靠模型自律，也不建立全局姓名黑名单：

### 2.1 来源与世界隔离、同名防误伤与防错绑

- `temporary: true` 仅对声明了该标记的事件来源（及其所属世界）生效；同一参与者在当前事件作为发送者发言时继承同事件拓扑的 `temporary: true` 状态。跨不含该临时参与者的来源、归档窗口或世界，临时标记完全不生效；绝不删除、改写或全局封禁库中已存在的任何历史人物实体。
- 临时参与者不屏蔽库中已存在的同名持久人物提示；同场或同世界并存的同名持久人物与临时参与者，在提取人物表中各自拥有独立编号并清晰区分。
- 对持久人物编号的引用与记忆生成不受同名临时参与者影响；当模型未使用明确持久编号而给出同名声明或字面名称、且同一来源作用域内与持久人物发生同名冲突时，程序不得将其静默归并或错绑到持久人物，也不得为临时参与者新建持久实体。

### 2.2 原始来源发言事实与 `utterance` 持久身份边界

必须严格区分**原始发言事实**与**可关联的持久主体/角色**：

| 存储与复用点 | 原始发言事实（保留） | 持久主体与可绑定角色（隔离临时身份） |
| --- | --- | --- |
| `memory_input_events` | 保留实际发送者 `(actor_role, actor_key)` 与不可变 `eventSource` 快照（维持来源资格校验）。 | 不创建实体或绑定。 |
| `source_records` | 保留原文正文、真实 `speaker` 显示名与不可变 `eventSource` 快照。 | 临时发言人不写入可绑定的持久 `speakerIdentity`（置空），防止来源投影反查持久实体。 |
| `memory_nodes(kind='utterance')` 与 `memory_actor_roles` | 保留原文正文、`metadata.speaker` 与不可变 `metadata.eventSource`，原话始终可按正文、语义与来源范围检索。 | **临时参与者发言时**：`subject_role = 'unknown'`、`subject_key = ''`，不写入临时参与者的 `subject` 或 `speaker` 角色行（若为直连且对端为持久接收 Agent，仅保留接收 Agent 的 `participant` 角色）。<br>**接收 Agent 或持久方在含临时对方的直连中发言时**：正常记录该持久发言人的 `subject` 与 `speaker` 角色，但**不写入**临时对方的 `participant` 角色行。 |
| 已归档原话证据复用（修复/重试） | 核对原文正文、时间精度、世界、说话人显示名与来源快照未变。 | 采用与归档写入完全一致的临时发言人判定口径：持久发言人核对原 `(subject_role, subject_key)`；临时发言人核对 `subject_role === 'unknown'` 且 `subject_key === ''`，确保修复与重试复用不失败、不重绑。 |

### 2.3 同世界同稳定键双源（持久 + 临时）合同

当同一世界下相同稳定键同时存在持久来源与临时来源（无论同批还是跨批历史实体已存在）时：

1. **人物表与发言人可区分**：同一提取或修复请求内同时出现该稳定键的持久出场与临时出场时，人物表中保留**两个独立条目**，分配互不重叠的编号（临时条目附带临时标签，持久条目保持持久身份），与两条来源在批次中的先后顺序无关。每条源消息的发言人引用严格按**该消息自身来源**的持久/临时资格绑定对应编号；修复请求构造人物表与发言人引用遵守同一规则。仅含临时来源的批次不会为同键历史持久实体额外暴露可误用的持久编号。
2. **候选来源归属与混合引用规则**：
   - 仅引用持久来源的候选：按持久身份正常归档（若模型误用临时编号，仍按临时身份拦截/剥离）。
   - 仅引用临时来源的候选：按临时身份严格隔离，即使同批其他消息或历史库中该稳定键存在持久实体，模型借用其持久编号时仍按临时身份拒绝/剥离，不得转为持久人物。
   - 同时引用持久来源与临时来源的混合候选：显式引用临时编号时仍按临时拦截/剥离；仅当该稳定键在**候选实际引用的至少一条持久来源中具备持久参与者身份**且候选引用其持久身份时，才允许作为持久人物保留。
3. **顺序无关性**：交换批次内持久来源与临时来源的排列顺序，持久候选与临时候选的归档结论必须完全一致。

### 2.4 全链路读回与投影隔离

凡归属于临时来源的发言人或参与者，不得在任何读回、索引或投影路径中通过 `(actor_role, actor_key)` 自动关联到同世界已有或后续建立的同键持久实体——涵盖模型材料人物投影（`createMemoryPersonModel` 的记忆行与来源行）、检索发言人实体解析、实体记忆引用查询、人物词法索引、观察人名见证及人物投影同步。同世界同稳定键并存且关闭重开后，临时原话仍可正常检索且不被投影为该持久实体，持久来源的记忆、实体与检索完全正常。

---

## 3. 提取提示词、Schema 与持久化前确定性约束

### 3.1 中英文提取输入、系统提示词与 Schema 一致性

严格遵循职责分离：**人物表仅提供客观事实标签，行为控制规则放在系统指令（`system`），输出 Schema 字段描述与系统指令保持完全一致**，消除请求内部指令冲突；不包含临时参与者的批次保持原有系统提示词与 Schema 不变：

- **人物表事实标签**：在提取与修复请求的人物表中，为临时参与者附加标签 **`临时参与者`**（中文）或 **`Temporary participant`**（英文），例如 `["人物", "许昭", "临时参与者"]` / `["Person", "Miles", "Temporary participant"]`；显示名称不受该元数据标签覆盖。
- **系统提示词与字段描述统一口径**（覆盖首抽默认中英文系统提示词、修复请求系统提示词及输出 Schema 中 `title`、`content`、`subject`、`actors`、`entities` 的字段说明）：
  - 明确 `⟦P*⟧` 正文人物引用、结构化 `P*` 人物字段以及“说话人自报姓名或别名时以其编号作为 `subject`”均**仅适用于持久（非临时）人物**。
  - **中文规则口径**：
    > 人物表中标为「临时参与者」的角色仅在当前情境一次性出场。事件叙述（title、content）中需要提及该角色时直接写其字面名称，不使用 ⟦P*⟧；仅为持久人物、事件主体或世界对象建立记忆，不将临时参与者用作 subject（即使其主动发言或自报姓名）、actors、target 或 entities 中的实体声明。
  - **英文规则口径**：
    > People labeled "Temporary participant" in the people table appear only once in this setting. Mention them by literal name in title or content when relevant without using ⟦P*⟧. Keep memory subjects (even when a temporary participant speaks or states their own name), structured actors, targets, and entities declarations for persistent people or non-temporary targets.
- **修复与复核一致性**：提取修复请求沿用同一人物表标签与系统规则，且不将临时声明沉淀为批次已确立的持久实体绑定；人名/称谓复核流程不得因临时参与者声明而误拒包含独立有效记忆的候选。

### 3.2 持久化前集中确定性约束

所有提取落库入口（首抽归档、修复归档及直接调用归档接口）在写入任何持久实体、实体绑定、实体链接、人物跨度、记忆节点或状态分析请求**之前**，集中执行同一套确定性约束：

| 模型输出试图将临时参与者用于 | 确定性处置与持久化不变量 |
| --- | --- |
| **记忆主体（`subject`）**（无论以人物表编号、表外实体声明或命中临时参与者的字面名引用） | 拒绝该候选（`status: 'reject'`，`reasons: ['temporary-participant-memory']`）；不创建实体、不写入记忆、不入队状态分析；同批其他有效候选正常处理。 |
| **状态或反思目标（`target` / `stateTarget`）**（含 `relationship.counterpart`、`belief.object`、`affective_association.trigger`、`reflection.object` 及关系同人判定引用） | 同上，确定性拒绝该候选（`status: 'reject'`，`reasons: ['temporary-participant-memory']`）。 |
| **结构化人物角色（`actors[]`）** | 剥离临时参与者条目，保留整条有效记忆及持久参与者的角色，绝不因临时参与者在场而丢弃整场事件。 |
| **共享主体（`subject.scope === 'shared'`）** | 先剥离临时参与者再计算共享主体：剩余有效持久参与者 ≥ 2 人时正常落库且主体键不含临时身份；剩余 < 2 人时按既有共享主体不足约束阻止落库，不用空外键或错绑单人主体代替。 |
| **实体声明（`entities`）与跨世界来源人物引用** | 剥离指向作用域内临时参与者的声明与引用；不写入 `entities`、`actor_entity_bindings`、`memory_entities`（含回写话语的实体链接），可视化图快照不产生临时人物节点。 |
| **标题与正文 `personSpans`**（模型误写临时 `⟦P*⟧` 或临时 `E` 引用） | 在标题与正文中保留可读的字面名称，剥离全部指向临时参与者的跨度，不写入 `memory_person_spans`。 |
| **仅出现在发言头的临时参与者** | 即使临时参与者仅作为发言人出现（正文未逐字出现其姓名）且模型尝试对其进行实体声明，也不得因此破坏同批/同条有效事件记忆的归档。 |
| **审核台身份消歧** | 同名歧义审核选项排除临时参与者，防止人工复核误将持久记忆绑定给临时身份。 |

---

## 4. 三态时间、来源次序与使用限制

### 4.1 三态时间与来源次序兼容

- **三态时间完整保留**：含 `temporary: true` 的事件在无日历（`none`）、纯日期（`YYYY-MM-DD`，含独立 `knownAt`）和完整时间戳三种模式下严格遵守 [event-time-semantics.md](./event-time-semantics.md)：不借用系统墙钟、不补齐时分秒、不产生跨时区日期漂移、无日历记录 `naturalDecay` 保持豁免。
- **来源次序不变**：v1/v2 来源序索引、事件分块顺序与检索 `sourceOrder` 展示不受 `temporary` 标记影响；临时参与者话语按真实来源坐标排序并可追溯来源。

### 4.2 数据访问与存储兼容限制

- **写入源头隔离优先**：遵循 §2.2，临时来源不向 `utterance` 写入可绑定持久 `subject_key`、不向 `memory_actor_roles` 写入临时角色、不向 `source_records` 写入持久 `speakerIdentity`，使依赖角色与实体绑定联结的实体引用、人物词法索引、观察人名见证与人物投影热路径天然不命中临时记录。
- **直接复用当前行快照**：检索发言人实体解析及已加载完整记忆行/来源行的模型材料投影，直接依据当前行的主体/角色字段与行内元数据判定资格，不发起额外回查。
- **集合级批量读取与既有索引覆盖**：凡需按候选记忆或来源集合核验来源资格的读取与索引同步路径（实体记忆引用、人物词法索引同步、检索展示集合加载），统一以当次有限候选集合为界，复用既有索引（`memory_actor_roles_actor`、`memory_sources` 主键及 `memory_sources_source`、`source_records` 主键 `id` / `source_records_id_agent`）执行批量查询，不逐条 N+1 回查，不做无索引全表扫描。
- **存储与历史库边界**：保持 SQLite `SCHEMA_VERSION = 76`，不新增迁移脚本，不修改或回溯改写历史数据库记录。
