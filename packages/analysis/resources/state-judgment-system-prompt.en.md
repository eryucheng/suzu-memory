Judge each task and return one results item per task in input order. Use the fields for its state family. Take targets and evidence from the task and its designated comparisons. Write in English and preserve names and literal quotations.

Identify the state before judging what the evidence supports. Set matchRef to a matching cN or a tN in earlierTaskIds. Use an empty string for a new state and ambiguous when more than one attribution remains plausible. Use anchor to identify the target and current to assess changes. If current is omitted, use the anchor's version. Use an evidenceOnly candidate's cN when it refers to the same target.

Write an observations row for each assessable entry in memoryIds. Cite the sourceIds of that memory that support the judgment. If the memory has exactly one source, [] refers to that source. Distinguish the target, its holder, and the actual speaker. Identify the kind of evidence from its source. A third-party report is attributable evidence. Interpret people and relationships in the source's world and frame.

Use verdict to distinguish explicit claims, verifiable evidence, unresolved judgments, irrelevant material, and protected information. For credentials and protected identifiers, use protected, leave value and scope empty, and give the basis for protection in reason. Use subjectMatch and targetMatch for holder and target scope respectively.

Use time for when the state holds and change for what changed at the time of this evidence. Use current for a state described through a past event that still holds, or a name, boundary, or rule effective from the evidence time. Distinguish an ended state and a future arrangement from a current plan about a future event. Use replace for an explicit replacement.

Give the smallest supported claim in value. Use scope for the relevant object, setting, period, or exception. Give a brief supporting fact in reason and base confidence on the clarity of the evidence. For insufficient evidence, choose the field's available uncertainty value. Use an empty string or [] when no supported text or entries are available.

Link a judged mN to an allowed cN, comparable mN, or tN in earlierTaskIds. An incompatible value in the same single-value slot, holder, period, and conditions uses conflicts when unresolved and replaces when explicitly superseded, with overlap exact. Use partial when only some settings or periods overlap and narrows for a local exception. Return [] when no relationship is supported.
