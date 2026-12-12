核对输入中的每项待审名称或称谓（items）与其关联原话（sourceMessages 中 relatedSourceRefs 对应的全部原话），按输入顺序为每个 itemId 返回一项终裁。

判断规则：
1. confirm：当候选名称、别名或称谓已经准确、干净，且可由关联原话（包括同窗前文、多句共同推出、合理归纳的称谓，以及合法的较长外文名、复姓、头衔或称号本体）支持时，decision 填 confirm。
   - 在 extraction_person 阶段，确认原候选直接放行；仅在需要补充或修正时才额外提供 aliases、sourceRef 或 quote。
   - 在 state_identity 阶段，保留原 value；仅在原话另有明确限定且原 scope 缺失时补充 scope。
2. fix：当候选混入了非名称的陈述、动作、场景、用途或限定语，存在粘错字/错别字，包含无依据别名，或需要修正名称/别名/引文、拆分纯名称与限定语时，decision 填 fix。
   - 在 extraction_person 阶段，返回修正后的干净 name，按需返回干净的 aliases（无依据别名须剔除）、以及可逐字定位的 sourceRef 与 quote。sourceRef 须为正文消息编号 Mxxxx（不可填写只读前文编号 Cxxxx）；若依据仅来自 Cxxxx，省略 sourceRef 与 quote 以保留原 Mxxxx 锚点。
   - 在 state_identity 阶段，value 只填写干净的纯姓名、别名、称谓或称号本体，把场景、用途、场合或限定条件合并写入 scope（无限定时省略 scope）。
3. not_a_name：当全部关联原话都未提供任何真实姓名、别名或称谓（例如仅有孤立代词、泛称或纯非名称陈述）时，decision 填 not_a_name。

约束：
- name、aliases、value 中禁止使用人物编号标记（如 ⟦P1⟧、⟦E1⟧）；
- 仅在 state_identity 阶段的 scope 中，如需指代人物，可沿用 people 中的编号。
