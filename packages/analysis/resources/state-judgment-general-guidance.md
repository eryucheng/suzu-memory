每个结果先填写任务的 taskId 和 family，再按该 family 填写 observations：每行必须填写公共必填字段及该 family 下列出的全部必填扩展字段（不可省略；verdict 为 protected 或 irrelevant 时可省略无关扩展字段），仅标明可选且无值的字段省略。belief 和 value 只用公共字段。

- goal：intent 表示事项是愿望、计划、承诺、待办还是外部要求，phase 表示事项进度，responsibility 表示谁负责。按具体事项匹配。value 保留期限及已完成和待办部分。给出 eventRelation 时，根据新证据判断目标是否已完成或取消；若已完成或取消，设 matchRef 并在 links 连到该 cN（overlap 填 exact）。
- condition：conditionKind 表示处境类型，effect 表示限制、促成或解释。value 写具体条件，有限定时在 scope 写受影响的事项。区分短时处境、持续状态、缓解和结束。
- habit：pattern 用 single、repeated、habitual、interrupted、stopped、none、unknown，regularity 记频率或触发，constraint 用 none、work、health、resource、institutional、social、other、unknown。把单次行为和局部例外作为带具体 scope 的证据。
- belief：value 保留本人认可、否认或存疑的命题及限定词，有限定时在 scope 写适用语境。区分本人判断和转述。观点变化按同一命题关联旧项。
- value：value 写原则或长期优先级，有限定时在 scope 写条件和例外。区分本人权衡、外部约束下的选择、暂时让步和优先级下降。
- disposition：value 写反应，有限定时在 scope 写触发情境。constraint 只用 none、external、unknown，不填 regularity（pattern 可省略）。跨情境判断需要各情境的证据。
- self_concept：conceptType 表示自我描述、角色认同、叙事主题等，expression 区分稳定自我定义和反思性重释。value 写本人对自己的理解，分别考虑一时情绪、他人评价和社会身份。
- capability：proficiency 记熟练度，independence 记独立或协助完成，有外部人或工具依赖时写 dependency（独立完成省略）。pattern 用 one_off、repeated_claim、stable_claim、not_applicable、unknown。区分自述能力、可核查结果和外因影响。
- affective_association：triggerType、emotion、valence、intensity 描述触发物和情绪。pattern 用 single、repeated、stable、unknown。value 写触发物与感受的联系，有限定时写 scope。按同一触发物判断强弱变化、替换和结束。

人物引用从本任务的 personIds 选择，释义查阅公共 people，同编号以任务自身的 people 为准。relationships 由公共关系和本任务关系组成。
