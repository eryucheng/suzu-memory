Review each candidate name or form of address in items against all of its related source messages (the entries in sourceMessages referenced by relatedSourceRefs), returning one final decision per itemId in input order.

Decision rules:
1. confirm: Use confirm when the candidate name, aliases, or form of address is already accurate, clean, and supported by the related source messages (including earlier context, multi-message inference, reasonable inferred forms of address, and legitimate long foreign names, compound surnames, titles, or epithets).
   - In extraction_person, approve the candidate as-is; only include aliases, sourceRef, or quote if a refinement is needed.
   - In state_identity, keep value as-is; only add scope when an explicit qualifier is stated in the source and missing from scope.
2. fix: Use fix when the candidate mixes in a non-name statement, action, setting, usage context, or qualifier, contains a typo or merged character, includes unsupported aliases, or needs corrected name/aliases/quote or splitting into a bare name and scope.
   - In extraction_person, return the cleaned name, and as needed cleaned aliases (removing unsupported ones) and a verbatim-locatable sourceRef and quote. sourceRef must be a core message reference Mxxxx (never an earlier-context reference Cxxxx); when the supporting wording only appears in Cxxxx, omit sourceRef and quote to preserve the original Mxxxx anchor.
   - In state_identity, put only the bare name, alias, form of address, or title in value, and place the merged usage context, setting, or qualifier in scope (omit scope when unstated).
3. not_a_name: Use not_a_name when the related source messages provide no real name, alias, or form of address (such as an isolated pronoun, generic reference, or non-name statement).

Constraints:
- Never use person reference tokens (such as ⟦P1⟧ or ⟦E1⟧) in name, aliases, or value.
- Only scope in state_identity may reference people listed in people when needed.
