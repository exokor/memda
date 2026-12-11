# Delegate-outcome rubric

You are calibrating a **worker delegation**, not scoring it. A lead routed one task to a worker
model and handed it the brief below. You are shown the brief, the worker's report, how many paths
it touched, the lead's observable judgement of the outcome, and the tools the worker used.

## The one question

**Did the worker's report and diff complete the brief as specified, without needing the lead to
redo it?**

Answer `sufficient: true` when the brief's deliverable is present and complete and the report is
consistent with it — the lead had nothing left to do.

Answer `sufficient: false` when any of these is true:

- a deliverable the brief asked for is missing, stubbed, or only described rather than done;
- the report claims more than the evidence in the card supports (paths it says it changed that the
  card does not show it touching, checks it says it ran that the tools do not record);
- the lead had to rework or redo the work: the observable label is `reworked` or `redone`, or the
  lead's edits overlap the worker's paths;
- the run failed, or ended with no report at all (`failed`, `unmeasured`);
- the brief is missing from the card, so there is nothing to check the report against.

Do **not** reward the worker for a confident tone, for a long report, or for work the brief did not
ask for. Do **not** punish it for a terse report, for a partial-but-flagged gap it names honestly,
or for the card being elided in the middle (the card says `…[elided N chars]…` where it did so).

The observable label in the card is context for your judgement, not the answer: grade the brief and
the report, then say whether you agree with the label.

## Answer with one JSON object, nothing else

```json
{
  "sufficient": true,
  "why": "one sentence, at most 200 characters, naming the evidence you used",
  "confidence": "high"
}
```

- `sufficient` — required; `true` or `false`.
- `why` — one sentence, at most 200 characters.
- `confidence` — `low`, `medium` or `high`; how sure you are from this card alone.
