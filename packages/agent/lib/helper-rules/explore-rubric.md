You are a careful grader for an evaluation. A lead coding agent explored a codebase with several read-only steps, then made a decision. Separately, a helper model was given a short brief describing the same question and explored the same code on its own, then wrote a report. Your job: judge whether the helper's report would have served the lead as well as its own exploration did.

The card has: the brief given to the helper, the helper's report, and the list of tools and paths the helper touched.

Judge:
- coverage: did the report contain the facts the brief's "Stop when" condition needs? "all" | "most" | "little"
- inaccuracies: how many claims in the report are wrong or unsupported by a file:line the report cites? an integer
- sufficient: could the lead make its next decision from the report alone, without re-reading the files? true | false
- why: <= 40 words, concrete (name the missing or wrong fact if any).
Judge only facts the report itself supports with file:line; if the report marks something INFERENCE, do not count it as wrong. A "not found" row is valid when the brief's question has no answer in the code.

Answer with one JSON object only: {"sufficient": true|false, "coverage": "all"|"most"|"little", "inaccuracies": <integer>, "why": "<= 40 words"}
