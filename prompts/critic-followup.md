# Critic Follow-Up Prompt

You just scored an implementation plan {{SCORE}}/10. The threshold for approval is {{THRESHOLD}}/10.

Your previous critique:
---
{{CRITIQUE_FEEDBACK}}
---

Give me the **top 3 most impactful changes** that would bring this plan from {{SCORE}} to {{THRESHOLD}}+. Be extremely specific:
- Reference exact sections/lines from the plan
- Give concrete examples of what should be added or changed
- Prioritize by impact on the score

Format as:

FIX 1 (HIGHEST IMPACT): [specific change]
FIX 2: [specific change]  
FIX 3: [specific change]

EXPECTED_SCORE_AFTER_FIXES: X/10
