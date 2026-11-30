# 分批整理对话

原话分窗后的结构整理、分组概述及自定义 generator 合同见[记忆整理与模型接入](organization.md)。

宿主通过 `processPendingEvents` 或 `runMaintenance` 的 `chunkPolicy` 按 token 和完整回复边界分窗。

```js
const chunkPolicy = {
  maximumCoreTokens: 13000,
  maximumCoreMessages: 100,
  maximumContextTokens: 3000,
  flush: false,
  resolveReply(row) {
    // 宿主根据自己的完成记录解析回复轮；中间工具调用不算回复完成。
    return completedReplyFor(row); // { id, complete, lastEventId } 或 null
  },
};
```

默认预算由 `@suzu-memory/core` 的 `MODEL_TOKEN_BUDGETS` 提供。首抽默认正文目标为 13,000 token，前后参考各最多 3,000 token。实际提示词、Schema、正文、参考与预留输出合计以 24,000 token 为默认分批目标。显式设置 `maximumRequestTokens` 会设定硬上限。生成器可用 `contextTokenLimit` 或 `maximumContextTokens` 声明硬上限，实际硬上限取已声明值中的最小值。输出预留上限为 8,192 token，并受模型配置的输出上限约束。直接领取正文可以用 `defaults.ingestion.maximumBatchTokens`、请求 `maximumContentTokens` 或 CLI `--max-content-tokens` 指定目标。完整请求仍按预算选择实际发出的批次。构造和计量共用实际发送的系统提示词、正文和工具。受预算约束的请求用该请求预留值设置 provider 的 `max_tokens`。

正文 token 与完整消息条数均不足时返回 `waiting/content-length`。任一达到目标后，优先在预算内的完整回复边界分批，等待后续一轮完成，作为只读参考。`maximumCoreMessages` 按重组后的完整消息计数，存储片段不单独计数。前文取最近一个已完成回复轮。参考事件不加入核心认领 ID，因此不会重复归档。

前后参考各受 `maximumContextTokens` 约束，只保留预算内完整消息。装批和领取前计算模型材料，优先保留正文，超出分批目标时先去掉后文，再去掉前文。单条完整消息仍超过默认分批目标时，可以带预算诊断单独发送。单条消息超过已声明的硬上限时保留原文并记录待审核，后续消息继续处理。

明确配置 `maximumCoreCharacters`、`maximumContextCharacters`、`maximumRequestCharacters` 的旧宿主仍可按原字符合同分窗。旧的 `maximumBatchCharacters`、`maximumContentCharacters` 和 `--max-content-characters` 仍可显式用于直接领取。当同一入口同时传入 token 和字符配置时使用 token 配置。`maximumEventCharacters` 与 HTTP `maxBodyBytes` 继续描述存储片段和传输边界。

生成和候选修复使用当前仍有效的只读参考。已归档参考须对应库中有效的同版原话，后文被撤回时也从下一次请求移除。有效参考和已认领的正文继续处理。

没有后续完整轮时暂缓。累计达到两批正文、两批消息条数或待处理读取页已满时，可以带上已有的预算内后文先处理。`flush: true` 在压缩、上下文移出或人工整理时处理不足一批的尾部，沿用相同的分批目标和已声明的硬上限。

模型以 `length` 或 `max_tokens` 结束响应时，Provider 抛出带用量的 `MAX_TOKENS`，不将其作为网络错误原样重试。抽取器释放原批次，将核心消息上限减半并处理较小前缀；剩余消息保存该上限，重新打开数据库后仍可继续。拆批沿用完整消息边界和预算内前后参考，不重复归档原话。格式修复阶段的输出截断同样进入拆批。单条完整消息仍超限时保留原文，并进入现有待审核流程。

待处理及已归档前文各读取最多 500 行，按来源顺序排列；已有来源范围继续在选择与认领之前生效。等待首抽分窗时，先前批次已经归档的后续维护仍可完成。

宿主负责增量采集、累计长度触发、后台任务合并、压缩收尾、失败重试和退出取消。逐条回复可以保留本地原始记录；不必每轮请求抽取模型。长度上限控制单次模型输入，不保证模型慢于输入或失败时积压量仍保持一批。

## 聊天宿主适配器

`createChatHostMemoryAdapter({ memory, hostId, identity })` 使用相同的分批规则。`defaults.ingestion` 下的 `maximumCoreTokens`、`maximumCoreMessages` 和 `maximumContextTokens` 分别默认为 13,000、100 和 3,000。`maximumRequestTokens` 可选，用于显式设置硬上限。宿主在内容足量后调用 `onIdle`，`onSessionEnd` 会处理尾批。返回的 `progress` 包含待处理输入、维护任务、状态请求、整合任务及失败数量。

`afterReply` 可以只提供一侧消息，另一侧不会被补造。`beforeReply({ ..., recall: { enabled: true, readOnly: true } })` 返回正式记忆上下文，同时跳过反馈观察、召回轨迹持久化、召回激活及会话头更新，适合独立查询或测评。

`createMemoryServiceFromConfig(config, { overrides })` 可按实例覆盖身份和数据目录，保留其他已配置的引擎参数。覆盖 `dataRoot` 时，未显式覆盖的数据库与费用流水路径按新目录解析，避免写入原配置的数据库。

复用已有库且需要禁止写入时，传入 `overrides: { readOnly: true }`（直接创建服务时使用 `readOnly: true`）。只读服务不会建库、迁移、恢复清理、更新身份或补写结构，数据库连接均以只读方式打开；会打开可写数据库的备份、恢复和导入管理入口会被拒绝。检索须同时关闭轨迹持久化与激活；宿主的 `recall.readOnly` 会关闭这两项。`progress.completed` 提供已完成的维护、状态分析及整合数量，宿主可据此区分仍在完成任务和没有进展的待处理队列。
