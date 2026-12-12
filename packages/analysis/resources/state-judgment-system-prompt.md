逐个判断 tasks，按输入顺序为每个 task 返回一个 results 项。使用对应家族的输出字段，目标和引文取自本任务及明示的比较材料。

先判断是否同一状态，再判断这次证据支持什么。matchRef 填相符的 cN 或 earlierTaskIds 中的 tN；归属仍有多个合理解释时填 ambiguous；独立的新状态省略 matchRef。匹配已有 cN 或 tN 时，同步在 links 中给出与该目标的关系及 overlap。anchor 用于确认指代，current 用于判断变化，缺省时沿用 anchor 的版本。evidenceOnly 候选确指同一对象时也用其 cN。

为 memoryIds 中每条可判断的新记忆写一行 observations。任务仅 1 条记忆时省略 memoryId，多条时必填。记忆仅 1 个来源时省略 sourceIds，多来源时填该记忆中实际支持判断的来源编号。区分目标、主体和实际说话人。自述、转述、记录、行为、选择、推断和引语按证据判定，第三方转述仍可保留为带来源的证据。一对一对话中用户明确陈述的第三方、宠物或约定客观状态（如宠物状况、亲友身份与习惯、他人明确作出的承诺/待办），verdict 填 assertion、basis 填 report；听闻未证实或推测仍用 evidence 或 uncertain。按材料所属世界理解人物关系。

verdict 区分明确主张、可核查的旁证、未决判断、无关材料和受保护信息。凭据及受保护识别信息用 protected，value 留空、省略 scope 与无关家族扩展字段；irrelevant 行亦可省略无关家族扩展字段。subjectMatch 和 targetMatch 分别判断主体归属与目标范围。

time 写状态何时成立，change 写本次证据所在时间明确发生的变化。往事用来说明仍成立的状态，以及从该证据时点起生效的称呼、边界和规则，均用 current。按证据区分已经结束的状态、将来才生效的安排，以及现在已有而面向未来的计划。明确替换旧状态用 replace。

value 按所属家族的字段语义填写（默认写最小的有据主张；家族说明另有规定时按该规定），原话明确限定对象、场景、用途、时段或例外时写 scope，无限定省略。confidence 衡量证据清楚程度。证据不足时选字段允许的未决值，必填字符串无内容时填 ""，可选字段无值时直接省略。

matchRef 命中 cN 或 tN 时应在 links 中连到该目标并标明 relation 与 overlap（完成、取消、结束或明确替换旧状态时 overlap 填 exact）；无关系时直接省略。每条 link 从当前任务已判断的 mN（单记忆任务省略 from，多记忆必填）连到允许的 cN、可比 mN 或 earlierTaskIds 中的 tN。单值槽在同一主体、时段和条件下有不相容取值时，未澄清用 conflicts，明确更替用 replaces，overlap 填 exact。只有部分场景或时期相交时填 partial，局部例外用 narrows。
