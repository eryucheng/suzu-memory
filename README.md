<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/hero-mobile.svg">
    <img src="docs/assets/hero.svg" alt="Suzu Memory：让记忆跟得上相处。连接共同经历、人物认识、原话证据与主题关联。" width="1120">
  </picture>
</p>

<p align="center">
  <a href="#记忆评测"><img src="https://img.shields.io/badge/LoCoMo-92.53%25-9365cb?style=for-the-badge" alt="LoCoMo 准确率 92.53%"></a>
  <a href="#记忆评测"><img src="https://img.shields.io/badge/%E5%A4%A7%E8%82%A5%E9%B1%BC_v1-96.50%25-b07fd8?style=for-the-badge" alt="大肥鱼 v1 准确率 96.50%"></a>
  <a href="https://github.com/eryucheng/suzu-memory/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/eryucheng/suzu-memory/ci.yml?branch=main&amp;style=for-the-badge&amp;label=CI&amp;logo=github" alt="CI 构建状态"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-%E2%89%A522.5-5FA04E?style=for-the-badge&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ≥22.5"></a>
  <a href="https://www.sqlite.org/"><img src="https://img.shields.io/badge/SQLite-local--first-8074C5?style=for-the-badge&amp;logo=sqlite&amp;logoColor=white" alt="SQLite · 本地优先"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-9B7DD4?style=for-the-badge" alt="Apache License 2.0"></a>
</p>

<p align="center">
  <a href="#为什么不一样"><strong>为什么不一样</strong></a> ·
  <a href="#记忆评测"><strong>记忆评测</strong></a> ·
  <a href="#工作方式"><strong>工作方式</strong></a> ·
  <a href="#人物心智建模"><strong>人物心智建模</strong></a> ·
  <a href="#按需召回"><strong>按需召回</strong></a> ·
  <a href="#快速开始"><strong>快速开始</strong></a> ·
  <a href="#系统架构与包结构"><strong>系统架构</strong></a> ·
  <a href="#数据库迁移与兼容性"><strong>迁移与兼容</strong></a> ·
  <a href="#接入资料"><strong>接入资料</strong></a>
</p>

**Suzu Memory** 是面向持续陪伴型 Agent 的本地优先长期记忆引擎。它不把对话压成几行摘要，也不只是堆一份事实清单：先保存每一句原话和出处，再在后台整理成经历，并把“这个人是怎样的人”拆成 **十二个维度** 逐条建模。召回时按需取回相关记忆，每一条都能指回当时的原话。

<table>
<tr>
<td width="50%" valign="top">

**每条记忆都有出处**<br>
保留原话、实际发言者、接收的 Agent、互动空间和时间。别人转述的情况和本人亲口说的分开记录，多人、多 Agent 场景下每件事归属到实际的参与者。

</td>
<td width="50%" valign="top">

**十二维人物建模，「1 + 3」状态分析**<br>
身份、偏好、关系、习惯、目标、价值……十二个维度各有判断标准，由一条通用通道加身份、偏好、关系三条专线分析。模型给出结构化判断，程序校验后才写入。

</td>
</tr>
<tr>
<td valign="top">

**认识会变，历史留着**<br>
新证据可以补充、纠正、缩小范围或取代旧认识；原来的状态、支持与反对证据都保留。拿不准的变化进入审核，不悄悄覆盖。

</td>
<td valign="top">

**听得懂时间**<br>
解析“前几天”“两周前”“last time”这类中英文表达，按精度调整排序。日期对不上的相关记忆不会因此被排除。

</td>
</tr>
<tr>
<td valign="top">

**让 Agent 自己查**<br>
提供 `suzu_memory_search` 检索工具。模型自己决定查什么、要不要换个问法补查；同一次回答内自动去重并限制次数，每次检索都有条数和字符上限，对话再长，注入的内容也不会跟着膨胀。

</td>
<td valign="top">

**本地优先，删得干净**<br>
数据保存在本地 SQLite。按来源清理时，原文、索引、向量和受管备份一起删除；清理中途中断，重启后可以继续完成。

</td>
</tr>
</table>

## 为什么不一样

常见的向量记忆把对话切块、压成摘要，再按语义相似度召回。Suzu Memory 以**原话为根**重新组织这件事：

| | 常见的向量记忆 | Suzu Memory |
| --- | --- | --- |
| 存什么 | 摘要或文本切块 | 先存原话与出处，再派生事件、事实与人物认识，每一层都指回原话 |
| 怎么理解一个人 | 一份事实列表 | 十二个维度，每个维度有自己的证据标准和状态变化规则 |
| 认识怎么变 | 新旧并存或直接覆盖 | 补充、纠正、取代都留下状态历史与正反证据 |
| 谁说了什么 | 通常不区分 | 保留实际发言者、接收的 Agent、互动空间与时间，转述与本人表达分开 |
| 怎么找 | 以向量相似度为主 | 词法、BM25、实体、时间与关联多路并用，向量可选；不配置 Embedding 也能检索 |
| 谁决定怎么查 | 通常由宿主固定 Top-K | 宿主统一召回，或把检索做成工具交给模型，条数与字符上限始终有界 |
| 数据在哪 | 取决于具体实现 | 本地 SQLite，按来源清理时原文、索引、向量与备份一起删除 |

## 记忆评测

| 基准 | 评测范围 | 答对 / 总题数 | 准确率 |
| --- | --- | ---: | ---: |
| [LoCoMo（勘误版）](benchmarks/locomo/README.md) | 10 组英文长对话，类别 1–4 | 1,425 / 1,540 | **92.53%** |
| [大肥鱼 v1](https://github.com/Ornn8/chat-memory-benchmark)（`natural-timegrid-20261101-v2`） | 6 个人设 | 689 / 714 | **96.50%** |

LoCoMo（勘误版）分项成绩（评测口径见 [`benchmarks/locomo/`](benchmarks/locomo/README.md)：`deepseek-v4-flash`，关闭思考，温度 `0`，每题最多检索 6 次，Mem0 二元 LLM 裁判）：

| 类别 | 单跳 | 时间 | 多跳 | 开放域 | **合计** |
| --- | ---: | ---: | ---: | ---: | ---: |
| 答对 / 总题数 | 809 / 841 | 304 / 321 | 241 / 282 | 71 / 96 | **1,425 / 1,540** |
| 准确率 | 96.20% | 94.70% | 85.46% | 73.96% | **92.53%** |

大肥鱼 v1 分人设成绩：

| 人设 | P01 | P12 | P14 | P16 | P17 | P20 | **合计** |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 答对 / 总题数 | 86 / 88 | 75 / 79 | 78 / 82 | 117 / 123 | 166 / 172 | 167 / 170 | **689 / 714** |
| 准确率 | 97.73% | 94.94% | 95.12% | 95.12% | 96.51% | 98.24% | **96.50%** |

<details>
<summary>LoCoMo 原题三组对照（2026-11-01 发布报告）</summary>

下面是 2026-11-01 在 LoCoMo 原题上的三组对照，用来说明按需检索相对完整对话的准确率与输入用量。在 [LoCoMo](https://github.com/snap-research/locomo/tree/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376) 的全部 10 组英文长对话、1540 道问答题（类别 1–4）上，用同一个作答模型比较三种做法：不提供历史、提供完整对话，以及让模型通过 Suzu Memory 按需检索。

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/locomo-2026-11-01-overview-mobile.svg">
    <img src="docs/assets/locomo-2026-11-01-overview.svg" alt="LoCoMo 对照评测：无历史 0.39%，Suzu Memory 89.87%（每题累计 4,375 token），完整对话 93.51%（每题 21,490 token，随对话增长）。Suzu Memory 达到完整对话准确率的 96.1%，各组对话的每题输入保持在 4,033–4,664 token，时间类问题高于完整对话 0.93 个百分点。" width="1120">
  </picture>
</p>

| 类别 | 题数 | 无历史 | Suzu Memory | 完整对话 |
| --- | ---: | ---: | ---: | ---: |
| 单跳 | 841 | 0.00% | 94.17% | 96.91% |
| 时间 | 321 | 0.00% | **90.34%** | 89.41% |
| 多跳 | 282 | 0.71% | 84.40% | 93.97% |
| 开放域 | 96 | 4.17% | 66.67% | 76.04% |
| **总体** | **1540** | **0.39%** | **89.87%** | **93.51%** |
| 每题作答输入 | | 212 token | 4,375 token（累计） | 21,490 token（随对话增长） |

**输入不随对话变长。** 完整对话的输入跟着对话长度一起增长；Suzu Memory 的输入由检索预算决定，每次检索最多返回 10 条记忆、10,976 字符，每题最多检索 6 次。LoCoMo 的 10 组对话从 5.3 万字符到 10.7 万字符，完整对话组的每题输入从 12,990 涨到 24,533 token，记忆组一直在 4,033–4,664 token 之间。

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/locomo-2026-11-01-input-mobile.svg">
    <img src="docs/assets/locomo-2026-11-01-input.svg" alt="作答输入与对话长度：10 组对话从 52,707 到 106,835 字符。完整对话组每题输入从 12,990 增至 24,533 token，与长度的相关系数为 0.99；Suzu Memory 每题输入保持在 4,033–4,664 token，相关系数为 0.09。" width="1120">
  </picture>
</p>

- **结论**：Suzu Memory 达到完整对话准确率的 96.1%，每题平均输入约 4 千 token，而且不随对话变长。时间类问题的准确率还高于直接阅读完整对话。不提供历史时几乎答不出来（0.39%），说明这些题确实依赖对话中的信息。
- **对照条件**：三组使用相同的作答提示词、裁判提示词和模型（`deepseek-v4-flash`，关闭思考，温度 `0`）。对照组每题直接作答一次，不提供工具。完整对话组包含全部会话的日期、发言者、正文和图片描述，不做截断。
- **评分**：采用 [Mem0 评测实现](https://github.com/mem0ai/mem0/tree/393a4fd5a6cfeb754857a2229726f567a9fadf36)的二元 LLM 裁判，按题微平均，执行失败按错计。类别 5（对抗题）不纳入计分。
- **用量口径**：记忆组统计的是每题全部作答请求的累计输入，平均每题检索 2.28 次，包含工具定义和重发的历史；建库、向量化和裁判调用不计在内。完整对话组 97.8% 的输入命中了服务商的前缀缓存，在这个长度下实际费用差距小于 token 差距；但完整对话的输入受模型上下文窗口限制，历史更长时无法整段放入。

**[2026-11-01 完整评测报告 →](benchmarks/locomo/2026-11-01/README.md)** 包含三组的逐题回答与裁判标签、分类和逐样本成绩、提示词、完整参数，以及不调用模型的离线复核脚本。

</details>

## 工作方式

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/pipeline-mobile.svg">
    <img src="docs/assets/pipeline.svg" alt="Suzu Memory 工作方式：记录经历时保留原话、发言者、接收者、空间、时间与来源，只写本地；后台整理按长度分批，抽取事件与事实，分析十二类人物认识，追踪事件延续与状态变化；按需召回组合多路检索，按时间调整排序，展开原话与正反证据，按预算返回。底层提供本地 SQLite、审核台、备份恢复、按来源范围清理与只读模式。" width="1120">
  </picture>
</p>

**记录经历** `appendEvents` → **后台整理** `runMaintenance` → **按需召回** `search`

宿主写入对话与活动时，Suzu Memory 先把原话和来源存进本地数据库，这一步不调用模型。后台整理分四步：

1. **抽取**：按完整模型请求的 token 分批，抽取事件、事实与原话证据，同时为带状态的记忆给出所属维度与目标的初判。
2. **状态分析**：用「1 + 3」四条通道复核每一条人物认识，决定它是新状态、旧状态的补充，还是对旧状态的修正或取代。
3. **结构整理**：形成主题结构与记忆巩固，追踪事件的延续与收尾。
4. **建索引**：同步全文索引与可选的向量索引。

写入、整理和查询的时机由宿主决定。默认分批目标为 24,000 token，单项无法再拆时可超过该目标，仍受显式硬上限约束。

## 人物心智建模

事实清单能记下“他在上海工作”“他喜欢咖啡”，却回答不了：他是自己说喜欢，还是只是常点？这是一贯如此，还是只在加班时？是他本人的想法，还是别人转述的？Suzu Memory 把一个人的状态拆成十二个维度，每个维度有自己的证据标准，并用统一的结构化判断记录依据、范围、时间与变化。

### 十二个维度

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/portrait-mobile.svg">
    <img src="docs/assets/portrait.svg" alt="十二类人物认识：身份与生平、观念与看法、喜好与厌恶、习惯与生活规律、气质与应对倾向、价值与优先级、目标与未完事项、能力与熟练度、关系角色与边界、情绪联结、自我认识、现实条件与约束。" width="1120">
  </picture>
</p>

| 维度 | 标识 | 记录什么 | 判断时额外要回答 | 通道 |
| --- | --- | --- | --- | --- |
| 身份与生平 | `identity` | 姓名、别名、身份、生平事实、本人婚恋状态 | 字段是单值、多值还是有序；敏感程度；是否持续有效 | 专线 |
| 观念与看法 | `belief` | 对命题的肯定、否定与存疑 | 命题的适用语境；本人相信还是转述他人 | 通用 |
| 喜好与厌恶 | `preference` | 对对象、活动、情境的喜欢、回避与权衡 | 作用范围；行为信号；证据够不够形成偏好 | 专线 |
| 习惯与生活规律 | `habit` | 有条件的重复行为 | 单次、重复、习惯、中断还是停止；频率与触发；情境限制 | 通用 |
| 气质与应对倾向 | `disposition` | 跨情境的交流、决策与应对倾向 | 单次、单情境重复还是跨情境重复；是否外因所致 | 通用 |
| 价值与优先级 | `value` | 原则与持续优先级 | 重视、反对、临时让步还是降低优先级 | 通用 |
| 目标与未完事项 | `goal` | 愿望、意图、计划、承诺与待办 | 意图类型；进度阶段；由谁负责 | 通用 |
| 能力与熟练度 | `capability` | 会做什么，做到什么程度 | 熟练度；独立完成还是需要协助、依赖什么 | 通用 |
| 关系、角色与边界 | `relationship` | 有方向的角色、称呼、信任、边界、许可、期待、亲近、认同与支持 | 谁对谁；属于哪种关系；亲属角色；姓名与同一人指认 | 专线 |
| 情绪联结 | `affective_association` | 触发物与情绪之间的联系 | 触发类型、情绪、效价、强度与是否稳定 | 通用 |
| 自我认识 | `self_concept` | 本人对自己的定义、角色理解与叙事 | 自我描述还是反思性重释 | 通用 |
| 现实条件与约束 | `condition` | 资源、工作、健康、时间、制度、社交与环境条件 | 条件类型；限制、促成还是解释了什么 | 通用 |

维度清单见 [`MEMORY_STATE_FAMILIES`](packages/core/src/ontology.mjs)，各维度的判断提示词在 [`state-judgment-family-guidance.json`](packages/analysis/resources/state-judgment-family-guidance.json) 与 [`state-judgment-general-guidance.md`](packages/analysis/resources/state-judgment-general-guidance.md)。

### 「1 + 3」状态分析架构

十二个维度不是各开一套流程，也不是混在一份提示词里：**一条通用通道**承载九个维度，**三条专线**分别负责身份、偏好、关系。同一批状态分析请求按通道分流，每条通道有自己的提示词和输出格式。

```mermaid
flowchart LR
    A["抽取：事件、事实、原话证据与维度初判"] --> B{{"状态分析请求，按维度分流"}}
    B -->|"1 条通用通道"| G["九个维度"]
    B -->|"专线"| I["identity 身份"]
    B -->|"专线"| P["preference 偏好"]
    B -->|"专线"| R["relationship 关系"]
    G --> J["结构化判断"]
    I --> J
    P --> J
    R --> J
    J --> V["程序裁决：绑定原话、校验、选择状态动作"]
    V --> S[("当前状态 + 状态历史 + 正反证据")]
```

- **通用通道（1）**：`belief`、`habit`、`disposition`、`value`、`goal`、`capability`、`affective_association`、`self_concept`、`condition` 共用一套提示词和输出格式。同一批请求里的不同维度一起判断；每个任务声明自己的维度，程序按该维度检查必填字段和取值范围。
- **身份专线**：身份字段分单值、多值和有序三类。多值字段逐项给出保留、新增、替换或移除，并指向被替换的旧值；凭据、密钥等受保护信息只记录“受保护”，不写入内容。
- **偏好专线**：同时处理本人明确表态和由行为推断的偏好。作用范围区分具体对象、子类、类别和只限场景；多条旁证由模型提出结论，再由程序按证据数量、情境与日期核对（见下文“偏好：从行为到稳定偏好”）。
- **关系专线**：关系有方向，要分清谁对谁、属于角色、称呼、信任、边界、许可、期待、亲近、认同或支持中的哪一种。亲属角色用固定编码；“这两个人是同一个人”必须附带两段逐字引文，缺一不可。

同一主体、同一维度的请求按时间顺序判断，后一条可以引用前一条的结论；不同主体的请求并行处理。判断失败只重试出问题的那一条任务，重试用尽后退回审核流程，不写入未经校验的内容。通道、请求与结果合同见 [`state-judgment-contract.mjs`](packages/analysis/src/state-judgment-contract.mjs) 和 [`state-judgment-batch.mjs`](packages/analysis/src/state-judgment-batch.mjs)。

### 一次判断要回答什么

每条待分析的记忆，模型要按同一套骨架回答：

| 问题 | 取值 |
| --- | --- |
| 是不是已有的某个状态？ | 对到某个历史状态、独立的新状态，或归属有歧义 |
| 这条材料算什么？ | 明确主张、旁证、未决、无关、受保护 |
| 依据从哪来？ | 本人自述、他人转述、记录、观察、行为选择、推断、引语 |
| 说的是谁、哪个目标？ | 主体是否同一人；目标与已有状态精确相同、范围更窄、更宽或只是语境相关 |
| 什么时候成立、发生了什么？ | 当前、过去、将来、暂时、不限时；开始、更新、取代、澄清、缩小、暂停、恢复、完成、取消、结束、更正归属 |
| 和旧认识什么关系？ | 等价、支持、补充、缩小、放宽、冲突、取代、无关 |

先判断“是不是同一个状态”，再判断“这次证据支持什么”。别人转述的情况可以保留为带来源的证据，但不会当成本人的表达。

### 模型判断，程序裁决

模型只输出结构化判断，不直接改写记忆。判断回到程序后，要依次通过：

- **格式与引用**：输出必须符合当前通道的 Schema；引用的记忆、来源与候选必须是任务里给出的那一批；任务缺失、重复或不合格的，单独重试。
- **归属与目标**：主体不是同一个人、目标不属于同一个状态的材料，不会进入该状态。同一条记忆里出现互相矛盾的断言时，两边都不被采纳。
- **状态动作**：判断被映射成一组封闭的动作——创建、强化、缩小范围、增加局部例外、取代、暂停、恢复、更新进度、完成、取消、结束、退役、中断、停止、撤销、更正归属、争议。每个维度只允许其中适用的几种：目标可以暂停、恢复、完成或取消，价值只能创建、强化、缩小范围或被取代。
- **冲突不覆盖**：对同一状态给出不相容取值、又没有明确更替依据时，记为争议，新旧两个版本都保留。

动作定义见 [`REPORTED_STATE_ACTIONS_BY_FAMILY`](packages/core/src/ontology.mjs)，判断到状态变化的转换见 [`state-judgment-engine.mjs`](packages/analysis/src/state-judgment-engine.mjs)。

### 偏好：从行为到稳定偏好

偏好有三层表示：本人明确表态（`reported`）、由行为推断（`inferred`）、证据足够后确立（`established`）。本人明确表态一次即可记录；仅凭行为推断，要靠证据一级级累积，且级别由程序按证据核对，模型提出的级别不达标就不会生效：

| 级别 | 含义 | 默认门槛 |
| --- | --- | --- |
| 明确偏好 / 明确拒绝 | 本人直接表态 | 一条明确原话 |
| 情境容忍 / 选择倾向 | 愿意接受，或可选择时有倾向 | 至少 2 条独立证据，来自至少 2 个情境 |
| 稳定偏好 | 反复、跨情境、含主动选择 | 至少 3 条独立证据、2 个情境、2 个不同日期，其中至少 1 次主动选择 |
| 确立 | 自动升格为确立的偏好 | 至少 4 条独立证据、3 个情境、3 个不同日期、2 次主动选择，置信度不低于 0.6，没有反证，也没有明确拒绝或争议 |

来自同一原话或同一证据组的材料只算一条独立证据；明确拒绝和反向行为计为反证。证据变化后，已确立的偏好会自动复核，不再达标时退回。门槛见 [`preference-behavior-proof.mjs`](packages/core/src/preference-behavior-proof.mjs) 与 [`state-promotion-policy.mjs`](packages/core/src/state-promotion-policy.mjs)。

### 状态演化与来源追溯

新的交流可以补充、纠正或取代已有认识，原始经历和状态历史仍可追溯。涉及多人时，记忆保留实际参与者及来源空间，同一件事中的不同主体保持各自的归属。

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/lifecycle-mobile.svg">
    <img src="docs/assets/lifecycle.svg" alt="记忆机制示意：状态更新保留历史，认识关联支持和反对证据，记录实际参与者与来源。可配置自然衰减和召回再激活来调整排序，保留原始内容。" width="1120">
  </picture>
</p>

- **宽泛与例外并存**：一条普遍的认识和它在特定情境下的例外可以同时成立，召回当前状态时两者都会考虑。
- **事件会接上**：后来提到的进展、完成、取消或更正，会接回原来那件事；拿不准是不是同一件事时，交给人工确认。
- **常用的更容易想起**：自然衰减和召回再激活可配置，分别参与排序，不会删改原始内容。激活使用稳定的使用身份去重，重试不会重复累加。

## 按需召回

### 多路检索与证据展开

一个名字、一句原话、一个话题，或相近的表达，都可能帮助找回同一段经历。普通查询组合**词法、BM25、实体与可选向量**线索寻找候选，再结合来源、主体与状态约束组织结果。

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/retrieval-mobile.svg">
    <img src="docs/assets/retrieval.svg" alt="多路检索示意：普通查询组合词法、BM25、实体和可选向量线索，经过门控、融合及关系与证据展开，按意图和预算返回有界上下文。" width="1120">
  </picture>
</p>

- **按相关性挑选与槽位配额**：普通召回按综合相关性排序，同时在 3 槽及以上自适应为提炼记忆保底、限制原始 `utterance` 与 `state-evidence-*` 占槽上限（Top-8 默认提炼记忆保底 6 槽、原始证据 `≤ 2` 槽，可通过 `minimumDistilledMemories` / `maximumRawEvidenceMemories` 显式覆盖；候选池无提炼记忆时自动回退不限，合格候选不够时也不硬凑）。同一轮次已命中或等待入选提炼记忆时不再重复占槽塞入该轮原话副本，同叙事簇及高相似同实体兄弟节点按边际衰减让出多余槽位；命中一句原话时，在配额与去重允许范围内可以补入同一段短问答。
- **原始证据层级降权与前后文补全**：非助手原始证据（用户 `utterance`、`state-evidence-*`、`preference-evidence-*`）默认按 `rawEvidenceScoreMultiplier`（默认 `0.8`，范围 `0`–`1`，设为 `1` 关闭；续聊锚点与精确原话强词法命中免降权）降权；助手原始 `utterance` 默认按 `companionUtteranceScoreMultiplier`（默认 `0.65`，范围 `0`–`1`，设为 `1` 关闭）降权并在渲染中显式标注为助手当时猜测/建议（非用户确认事实）；本体无词法/BM25/独立实体命中、仅凭向量与 `followed_by` 邻居得分的 `utterance` 叠乘 `neighborBoostedUtteranceScoreMultiplier`（默认 `0.75`，设为 `1` 关闭），入选后自动双向补齐未入选的相邻上文与相邻下文。
- **按需展开**：时间线、因果、当前状态、关系和反证类的查询，会沿关联补充事件上下文、原话和支持或反对证据。传入已有记忆的 ID 作为锚点，可以围绕它继续查。
- **库大了也不慢**：有效记录达到 1000 条后，SQL 预筛只排除不可能命中的记录，不按初步排名截断，检索转到独立线程执行。向量按数据库修订号缓存，5 万条 1024 维向量约占 220 MiB，可以放进默认 256 MiB 的缓存预算。大库先读取筛选所需的字段，正文按需读取。

调用选项见[接口文档](docs/event-source-contracts.md)，线程与缓存见[检索执行](docs/retrieval-execution.md)，算法实现见[检索器](packages/retriever/src/retriever.mjs)。

### 交给 Agent 的检索工具

除了由宿主在回复前统一召回，也可以把检索做成工具交给模型。模型决定查什么，证据不够时可以换一种问法，或者用 `m1`、`m2` 这样的记忆编号沿已有记忆继续查。LoCoMo 评测中的记忆组就是这样作答的。

```js
import { createMemorySearchSession } from '@suzu-memory/service';

// 每次回答新建一个会话：共享检索次数上限，并跳过已经返回过的记忆
const session = createMemorySearchSession({ memory, maximumSearches: 6 });

// 将 session.tool 作为函数工具提供给模型，模型发起调用时执行：
const { text } = await session.execute(JSON.parse(call.function.arguments));
```

每次调用最多返回 10 条记忆，并受字符上限约束。检索次数用完后，工具会提示模型根据已有记录作答。工具定义与参数校验见[检索会话](packages/service/src/search-session.mjs)。

### 听得懂时间

查询里的时间表达会被解析成核心窗口和容忍窗口，再按精度决定怎么使用：

| 精度 | 例子 | 召回方式 |
| --- | --- | --- |
| 明确 | “上周”“这个月”“去年十二月” | 有话题时正常召回，范围内的记忆固定加分 |
| 近似 | “两周前”“半个月前”“2 weeks ago” | 先按话题召回，再按时间窗口加权 |
| 模糊 | “最近”“前几天”“上次”“last time” | 按窗口加权、覆盖不同时期，或选出最新的一条 |

时间只调整排序，不能单独让一条记忆入选；日期不符或缺失的相关记忆仍然保留。没有话题的“最近聊了什么”按日期浏览；“以前”会在不同时期之间取样，避免近期密集的对话占满名额。每个候选都附带实际日期、话题分和时间分，排序结果可以核对。规则与窗口见[时间召回](docs/temporal-recall.md)。

## 整理、来源与可靠性

- **攒够再整理**：对话先存在本地，正文累计到约 8,000 token 或 100 条完整消息再分批整理，不必每轮都调用模型。会话压缩或结束时，用 `flush` 处理不足一批的尾部。
- **带着上下文抽取**：每批附带前一轮和后一轮作参考，参考内容不会被重复归档。
- **不静默截断**：模型输出被截断时，自动把批次缩小一半再处理，进度在重启后仍然保留。单条放不进请求的超长消息保留原文，交给审核处理。
- **按范围检索**：宿主可以声明本次允许使用的来源范围，候选、向量和证据都在范围内校验。失效、撤回或尚未提交的来源不会混进结果。
- **删除是真的删除**：按来源范围清理时，原文、派生记忆、全文索引、向量和受管备份一起处理。清理分阶段持久化，进程中断后可以恢复；清理之后，旧任务的迟到结果无法再写回。
- **只读模式**：只读服务以只读方式打开数据库，不建库、不迁移、不写入，适合复用已有记忆做查询或评测。
- **模型输出要过校验**：每类模型任务都有固定的 Schema 和领域解析器，格式不对的结果不会写入记忆。
- **费用可查**：模型与向量调用记入本地费用流水，可以按价格表估算费用。

分批规则见[输入分批](docs/input-batching.md)。

## 界面预览

内置记忆审核台随 HTTP 服务提供，可以核对候选内容、组成记忆和原话证据，按需进行人工复核，也可以查看处理状态与备份健康。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/console-review.png">
    <img src="docs/assets/console-review-light.png" alt="Suzu Memory 内置审核台：查看候选、组成记忆与原话来源。使用虚构演示数据。" width="1440">
  </picture>
</p>

<details>
<summary><strong>可视化接入示例：Suzu Lives 三维记忆网络</strong></summary>

Memory 输出人物、主题、事件与状态的结构化网络和三维布局。下面的示例使用 **Suzu Lives 现有的记忆网络渲染器**，展示旋转、缩放、节点定位，以及记忆与原话证据的展开。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/suzu-lives-brain.png">
    <img src="docs/assets/suzu-lives-brain-light.png" alt="Suzu Lives 渲染器接入示例：使用虚构数据呈现 Suzu Memory 生成的人物、主题、事件与状态网络。" width="1440">
  </picture>
</p>

**定位一条记忆，查看它的原话来源：**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/suzu-lives-brain-focus.png">
    <img src="docs/assets/suzu-lives-brain-focus-light.png" alt="在 Suzu Lives 渲染器接入示例中定位一条记忆，并查看其原话来源。使用虚构演示数据。" width="1440">
  </picture>
</p>

</details>

上述截图均使用独立的虚构演示数据。

## 快速开始

需要 **Node.js ≥22.5.0**。

### 安装与配置

```sh
git clone https://github.com/eryucheng/suzu-memory.git
cd suzu-memory
npm ci
cp suzu-memory.example.json suzu-memory.local.json
```

在 `suzu-memory.local.json` 中配置分析模型与 Embedding Provider，并设置 `apiKeyEnv` 指向的密钥环境变量。各字段见[配置示例](suzu-memory.example.json)。

记忆、原始证据与备份保存在本地数据目录；分析和向量化使用你配置的 Provider。不配置 Embedding 时，词法、BM25、实体、时间与关联检索照常可用。

### 运行基础示例

```sh
node examples/basic-host/basic-host.mjs --config ./suzu-memory.local.json
```

示例写入一段虚构对话，执行记忆维护，再查询相关经历。输出包括导入、维护和检索结果，完整调用见[基础示例](examples/basic-host/basic-host.mjs)。

### 使用命令行

```sh
node packages/cli/bin/suzu-memory.mjs init --agent-id suzu --data-root ./runtime/data
node packages/cli/bin/suzu-memory.mjs search "上次聊到的旅行" --agent-id suzu --data-root ./runtime/data
```

`suzu-memory <command> --agent-id <id> [--data-root <path>]` 覆盖初始化、写入、维护、审核、检索、备份与恢复，`suzu-memory --help` 列出全部命令。

### 在聊天应用中接入

聊天类宿主可以使用适配器，在每轮对话前后各调用一次：

```js
import { createMemoryServiceFromConfig } from '@suzu-memory/config';
import { createChatHostMemoryAdapter } from '@suzu-memory/host-adapter';

const memory = createMemoryServiceFromConfig('./suzu-memory.local.json');
const adapter = createChatHostMemoryAdapter({
  memory, hostId: 'my-app',
  identity: { spaceId: 'dm-alice', companionId: 'suzu', companionName: 'Suzu',
    primaryUserId: 'alice', primaryUserName: 'Alice' },
});

// 回复前：取回与这句话相关的记忆，放进模型上下文
const { memoryContext } = await adapter.beforeReply({ sessionId, turnId, userText });

// 回复后：记录这一轮，只写本地，不调用模型
await adapter.afterReply({ sessionId, turnId, userMessage, assistantMessage });

// 空闲时整理积累的内容；会话结束时处理尾批
await adapter.onIdle({ sessionId });
await adapter.onSessionEnd();
```

完整的一轮调用见[聊天宿主示例](examples/chat-host/chat-turn.mjs)。

### 启动审核台

```sh
node packages/server/bin/suzu-memory-server.mjs --config ./suzu-memory.local.json
```

默认打开 <http://127.0.0.1:37779/console/>。如果配置了服务 API Key，在页面的“连接设置”中填写。审核台随系统的深浅主题切换。

### 运行测试与评测

```sh
npm run check:syntax   # 语法检查
npm test               # 全部 workspace 的测试，CI 使用同样的命令
npm run test:core      # 仅存储与迁移；另有 test:retrieval、test:evaluation
```

统一的题库运行器复用原配置建库、按历史时点只读答题，支持并发、断点续跑、三组对照和实时进度窗口，记忆组默认必须检索后作答。题库格式与评分器接入见[评测接口](docs/benchmark.md)：

```sh
node packages/evaluation/src/benchmark-cli.mjs --dataset ./examples/benchmark/dataset.json --config ./suzu-memory.local.json --output ./runtime/benchmark-example --open-progress
```

## 系统架构与包结构

项目是 npm workspaces 组成的 monorepo（`packages/*`，共 20 个包，包名统一为 `@suzu-memory/<目录名>`），纯 ESM，运行在 Node.js ≥22.5 内置的 `node:sqlite` 之上。

| 层次 | 包 | 作用 |
| --- | --- | --- |
| 存储 | [`core`](packages/core) | SQLite 存储与迁移、十二维本体与状态策略、记忆图、来源范围与清理 |
| 写入与整理 | [`ingestion`](packages/ingestion) | 事件协议、输入分批与归档 |
| | [`extraction`](packages/extraction) | 抽取事件、事实与原话证据，给出维度与目标的初判，处理格式修复 |
| | [`analysis`](packages/analysis) | 「1 + 3」状态分析：判断请求、通道合同、证据绑定与状态动作，事件延续追踪 |
| | [`structurer`](packages/structurer) | 主题结构与记忆巩固 |
| | [`maintenance`](packages/maintenance) | 后台维护任务的调度与执行 |
| | [`embedding-indexer`](packages/embedding-indexer) | 向量化与索引同步 |
| 召回 | [`retriever`](packages/retriever) | 多路检索、时间排序与上下文组织 |
| 服务与接入 | [`service`](packages/service) | 对外服务入口与检索工具 |
| | [`host-adapter`](packages/host-adapter) | 聊天宿主适配器 |
| | [`server`](packages/server) · [`console`](packages/console) | HTTP 服务与审核台 |
| | [`sdk`](packages/sdk) · [`cli`](packages/cli) | 进程内与 HTTP 客户端、命令行 |
| | [`visualization`](packages/visualization) | 记忆网络与三维布局 |
| 基础设施 | [`config`](packages/config) · [`providers`](packages/providers) | 配置加载，以及兼容 OpenAI 接口的模型与向量服务 |
| | [`usage-ledger`](packages/usage-ledger) | 费用流水与价格表 |
| | [`runtime`](packages/runtime) | 数据目录与 Agent 身份解析 |
| 评测 | [`evaluation`](packages/evaluation) | 题库运行器与离线评测工具 |

包内提供四个命令行入口：

| 命令 | 入口 | 用途 |
| --- | --- | --- |
| `suzu-memory` | [`packages/cli/bin/suzu-memory.mjs`](packages/cli/bin/suzu-memory.mjs) | 初始化、写入、维护、审核、检索、备份与恢复 |
| `suzu-memory-server` | [`packages/server/bin/suzu-memory-server.mjs`](packages/server/bin/suzu-memory-server.mjs) | HTTP 服务与审核台 |
| `suzu-memory-benchmark` | [`packages/evaluation/src/benchmark-cli.mjs`](packages/evaluation/src/benchmark-cli.mjs) | 题库运行器（LoCoMo、大肥鱼 v1 等） |
| `suzu-memory-eval` | [`packages/evaluation/src/cli.mjs`](packages/evaluation/src/cli.mjs) | 对已有记忆库做离线召回评测 |

## 数据库迁移与兼容性

记忆库是单个 SQLite 文件，当前 schema 为 **v76**。可写打开时自动执行增量迁移，不需要手动操作。

- **基线**：v1–v51 的历史迁移已压成一份基线 [`schema-baseline-v51.sql`](packages/core/src/schema-baseline-v51.sql)，新库直接从 v51 起步，增量迁移覆盖 **v52–v76**（[`schema-migrations-v52-74.mjs`](packages/core/src/schema-migrations-v52-74.mjs)）。
- **可升级范围**：v48 至 v75 的库都能直接升级，包含 Suzu Lives 正式版 v0.6.3（schema v51）与 v0.6.4（schema v55）写出的库。历史库保留从 v1 开始的迁移记录；v48–v50 先执行剩余的[历史迁移](packages/core/src/schema-migrations-v49-51.mjs)，再沿用 v52 起的升级路径。只读打开不执行迁移。
- **更早的库**：低于 v48 的库会在打开时以 `MEMORY_SCHEMA_TOO_OLD` 报错并保持原样。按报错提示，先备份整个目录（含 `-wal` / `-shm`），用支持该版本的历史 Memory 引擎把副本升级到 v48，再用当前版本打开。
- **更新的库**：高于 v76 的库以 `MEMORY_SCHEMA_TOO_NEW` 拒绝打开，需要使用更新的引擎。
- **只读预览**：只读服务不迁移、不写入，旧版本库保持原状，适合查询与评测。

## 接入资料

- **宿主接入**：[基础示例](examples/basic-host/basic-host.mjs)演示完整调用，[聊天宿主示例](examples/chat-host/chat-turn.mjs)演示轮次适配。
- **事件与召回合同**：[Event 来源契约](docs/event-source-contracts.md)说明事件范围、Agent 经历、来源校验、检索选项与清理接口。
- **时间召回**：[日期、模糊时间与排序窗口](docs/temporal-recall.md)说明时区、解析精度、窗口边界与时间权重。
- **输入分批与结构整理**：[内容长度、前后文与尾批处理](docs/input-batching.md)说明如何累计对话后分批抽取，以及压缩时的收尾调用；[记忆整理与模型接入](docs/organization.md)说明归组、因果、事件延续与摘要的 Generator 合同。
- **检索执行**：[线程、候选预筛与索引缓存](docs/retrieval-execution.md)说明执行选项、索引迁移与资源释放。
- **检索工具**：[检索会话](packages/service/src/search-session.mjs)提供 `suzu_memory_search` 工具定义，以及单次回答内的调用上限、记忆去重与编号引用。
- **服务能力**：[服务入口](packages/service/src/index.mjs)提供事件追加、维护、检索、审核、备份与恢复。
- **状态分析**：[通道合同](packages/analysis/src/state-judgment-contract.mjs)、[判断引擎](packages/analysis/src/state-judgment-engine.mjs)与[各维度提示词](packages/analysis/resources/state-judgment-family-guidance.json)。
- **界面接入**：[审核台页面](packages/console/web/index.html)用于查看候选与运行状态，[可视化数据接口](packages/visualization/src/brain-layout.mjs)提供结构化网络、人物归属和三维布局。
- **数据库迁移**：[迁移基线](packages/core/src/schema-baseline-v51.sql)与[增量迁移](packages/core/src/schema-migrations-v52-74.mjs)。
- **评测**：[LoCoMo 题库勘误](benchmarks/locomo/README.md)、[2026-11-01 完整报告](benchmarks/locomo/2026-11-01/README.md)与[题库运行器接口](docs/benchmark.md)。

---

[Apache License 2.0](LICENSE) · 作者：儿玉诚也
