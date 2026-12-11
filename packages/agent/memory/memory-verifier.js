'use strict';

// The per-note verifier.
//
// WHAT IT IS. The planner decides *whether* a turn needs memory; it never sees the notes.
// This module asks the owner's `background` role ONE bounded question — "which of these remembered
// notes, if any, would the agent actually use for THIS prompt?" — and keeps only the notes it names.
// The offline probe on the judged population showed this exact prompt keeps substantially more
// useful notes than the planner alone.
//
// The owner now counts the 80% target on
// RELEVANT-ONLY injected notes, and V-d's binary "would the agent use it" passes
// related-but-unneeded notes. A measurement of the judge's own
// three-way relevance rubric, run BLIND (prompt only — no reply and no next prompt), as a selector: it
// improves the relevant-only rate on the same held-out split.
// That selector becomes production: the verifier now labels each candidate note
// relevant / partial / irrelevant / stale_or_wrong from the prompt ALONE and keeps exactly the notes it
// labels `relevant` (see `VERIFIER_KEEP_LABELS`).
//
// v4 (MEMDA_MEMORY_VERIFIER_NEED_TEST): the verifier decides from the PROMPT alone, so a note
// that is merely on the same topic used to pass as `relevant` — the offline judge, which also sees the
// reply, grades about half the kept notes `partial` ("related but not needed", RELEVANCE_DEFINITIONS).
// The v4 prompt inserts ONE paragraph (`VERIFIER_NEED_TEST`) before the blind sentence, telling the model
// to label a note `relevant` ONLY when a correct answer would be worse without it. Measured offline on a
// stratified sample through this module's own production route, keeping only needed notes raised the
// relevant-only precision of the kept set substantially. `MEMDA_MEMORY_VERIFIER_NEED_TEST=0` restores the
// v3 text byte for byte (`VERIFIER_SYSTEM_V3`). The flag is default ON in source; no plist and no .env.
//
// v5 (ported from tools): the verifier
// rubric gains ONE currency rule — a note whose `newer:` line (the cross-note supersession render)
// contradicts the claim the turn depends on is `stale_or_wrong`, not `relevant`. The rule rides the SAME
// `..._NEED_TEST` flag as the need test, so `=0` still restores the v3 text byte for byte; it maps onto the
// existing label vocabulary (`memory-relevance-rubric.js`, not owned here) and adds no label.
//
// `MEMDA_MEMORY_VERIFIER_PROMPT_VERSION` selects the SYSTEM TEXT (3/4/5) so v4 and v5
// can be measured on the same turns. The SOURCE DEFAULT is 4 (`DEFAULT_PROMPT_VERSION`) — the currency rule
// is opt-in until the lead flips that one constant to 5. `VERIFIER_PROMPT_VERSION` reports the SELECTED
// version (a live getter), and the need-test flag still outranks the version flag (`=0` is always v3).
//
// v6: the need-test paragraph loses its last
// sentence ("When the prompt is self-contained …, most notes are partial."). Measured on the live ledger,
// the sentence made the verifier label far too few notes `relevant`; long, fully specified prompts (lane
// and worker briefs) trip it, so the model turned almost every note `partial`. A replay on a frozen sample
// (graded by the stored memory-judge labels) moved need-test recall up and improved relevant-only
// precision, and the delivered top-1 note was judge-relevant on more turns than before. The rest of the
// need test, the labels and the keep rule are unchanged. v6 carries
// no currency rule (v5 stays opt-in). `MEMDA_MEMORY_VERIFIER_PROMPT_VERSION=4` restores the v4 text byte
// for byte; `MEMDA_MEMORY_VERIFIER_NEED_TEST=0` still restores v3.
//
// THREE RULES ABOVE ALL.
//   1. FAIL CLOSED. A timeout, a provider error, an unparseable answer or "no room left"
//      keeps NOTHING: the turn renders no note, and every candidate becomes a shadow id so it is
//      still judged. A wrong note costs the agent more than a missing one — 83% of today's misses sit
//      on turns the judge says needed no memory.
//   2. ONE CALL, SHORT ANSWER. One `complete` call with every candidate; the answer is only
//      `{"labels":[…]}` — one label per note, in display order — at `maxTokens 512`, temperature 0
//      (v3: positional, so no note id is echoed back). No per-note reason strings: the
//      first probe's reason-bearing prompts produced reasoning bursts.
//   3. NO MODEL ID, EVER. The task names the role; `llm/model-roles.js` maps `memory-verifier`
//      -> `background`. The completion seam is CALLER-INJECTED (the `completeForRole` adapter the MCP
//      server's dependency bundle carries), exactly like the planner's — this module imports no model
//      layer.
//
// The context and prompt bounds are the planner's own (`_boundedContextTail`, `MAX_PROMPT_CHARS`), so
// the two calls can never disagree about what "the turn" is.

const { boolFlag, intFlag, registerFlag } = require('../lib/env-flags');
const { _boundedContextTail, MAX_PROMPT_CHARS, MAX_SHADOW_IDS } = require('./memory-planner');
// The relevance vocabulary and label definitions — the ONE source shared with the judge's RUBRIC,
// so the verifier's labels can never drift from the rubric that produced the offline measurement. It is
// required from the LEAF module (`memory-relevance-rubric.js`, no requires) rather than from
// `memory-judge.js`, which sits in the repo's largest require cycle: an edge to the judge would pull the
// verifier into that cycle and break the test-reach ratchet (tools/test-reach-lint.js).
const { RELEVANCE_LABELS, RELEVANCE_DEFINITIONS } = require('./memory-relevance-rubric');
// The verifier's note text is the SAME
// delivered record the agent receives — the one renderer, not a second builder. `agent-memory-briefing`
// is a leaf (no top-level require), so memory -> context adds no cycle.
const { deliveredNoteText } = require('../context/agent-memory-briefing');

const TASK = 'memory-verifier';
// The verifier's own measured tail sits inside the budget, which stays below the R
// leg's own RECALL_BUDGET_MS and inside the 6,000 ms chain planner-latency landed.
const VERIFIER_BUDGET_MS = 1500;
// Render + exit — the same reserve the planner keeps (PLANNER_RESERVE_MS).
const VERIFIER_RESERVE_MS = 150;
// Below the verifier's own p50 a call is not worth starting.
const VERIFIER_MIN_MS = 300;
// The output cap covers the reasoning burst at the ≤5-note candidate sets the
// live population actually carried. The worst CANDIDATE SET is the recall `limit` cap
// (lib/agent-memory-tools.js `MAX_LIMIT` = 10 notes), and the per-note entry echoed the note's own
// UUID: `{"id":"<uuid>","relevance":"stale_or_wrong"}` — that is what pushed a 10-note card past
// the 1500 ms budget.
// positional v3: the answer is `{"labels":["<label>", …]}` — ONE quoted label per note, in
// display order, with no id echoed. The longest label is `stale_or_wrong`, and the positional array is
// far smaller than the old id-echoing shape. 512 still covers it with ample head-room for the short reasoning burst
// measured.
const VERIFIER_MAX_TOKENS = 512;
// Per note, the bound the judge card puts on note text.
const NOTE_TEXT_MAX = 600;
// A prompt change MUST bump this: it is what makes "the shipped prompt is the measured prompt" visible
// (the probe's numbers are only valid for this text). v2 = the blind three-way rubric.
// This rule does NOT touch the prompt: it re-ran the
// SAME v2 text over a wider candidate card and a stricter keep rule, so the version stayed 2.
// v3: the answer is POSITIONAL. The system text now asks for `{"labels":[…]}` (one label per
// note, in display order) and the user content shows `[1] <text>`, `[2] <text>`, … instead of echoing
// each note's id — the old id-echoing shape was much larger and timed out at the
// 1500 ms budget. The prompt text changed, so the version moves to 3.
// v4 (MEMDA_MEMORY_VERIFIER_NEED_TEST): the system text gains the `VERIFIER_NEED_TEST`
// paragraph, so the version moves to 4.
// v5 (currency rule): the system text gains the
// `VERIFIER_CURRENCY_RULE` paragraph, so the version moves to 4 -> 5. It rides the SAME flag as the
// need test, so `MEMDA_MEMORY_VERIFIER_NEED_TEST=0` still restores the v3 text byte for byte.
//
// The SOURCE default version, in ONE place. Flip this single constant to 5 to ship the currency
// rule by default; nothing else in the module moves (the composer derives every text from a version).
// `MEMDA_MEMORY_VERIFIER_PROMPT_VERSION` overrides it per process (`=5` reaches the v5 text; `=4` the v4
// text; any other value falls back to this default). The EXPORTED `VERIFIER_PROMPT_VERSION` is the
// SELECTED version (a live getter), so a caller reads the value the process is actually using.
// v6: the default moves 4 -> 6 (need test without the
// self-contained sentence). `=4` is the kill switch back to the previous default text.
const DEFAULT_PROMPT_VERSION = 6;
// The versions `_composeVerifierSystem` can build when the need test is ON (v3 is the need-test-OFF text).
const COMPOSABLE_PROMPT_VERSIONS = Object.freeze([4, 5, 6]);

// The selector
// rule this module froze and measured: the planner's searches merged by id keeping the MAX score, the
// SAME v2 verifier judging the top TEN candidates in one card, and only the BEST-RANKED note it keeps
// actually injected.
//
//   * VERIFIER_CARD_SIZE — the card this rule judges: the recall legs ask for exactly this many candidates when
//     the turn VERIFIES (`verifiesTurn`), so the verifier sees the top 10 instead of the ≤ 5 the
//     automatic caller's own limit returned. Bounded by the recall wire's own MAX_LIMIT
//     (lib/agent-memory-tools.js#MAX_LIMIT = 10) — a leg cannot be asked for more than the contract can
//     return — and every other caller keeps its OWN `limit` byte for byte (`recallLegLimit`).
//   * VERIFIER_KEEP_MAX — the keep rule (k = 1): on the held-out TEST split it raised the relevant-only
//     rate above today's code and put a relevant note on more turns. Of the notes the verifier labels
//     `relevant`, only the FIRST in rank
//     order is injected; the rest join the withheld ids so the live judge still labels them.
const VERIFIER_CARD_SIZE = 10;
const VERIFIER_KEEP_MAX = 1;

// The verifier's OWN slot in the
// caller's deadline chain, sized from the verifier's measured tail latency on the live route plus the
// 300 ms offset. `executeRecall` reserves it from its window BEFORE the
// planner and the legs start, and every CTM layer above Memda is raised by the same V, so no upstream
// stage can spend it. It is a RESERVATION, not a cost: a turn with no candidates is only known after
// the legs, so the slot is taken whenever the turn COULD verify (see `verifierSlotMs`).
const VERIFIER_SLOT_MS = 1152;

// Default ON in source; `MEMDA_MEMORY_VERIFIER=0` (or false/no/off through the canonical
// accessor) is today's unverified render byte for byte. Declared through the ONE shared typed registry
// (lib/env-flags.js), never a raw process.env read, so flag-lint and stabilization-lint pass.
registerFlag('MEMDA_MEMORY_VERIFIER', {
  kind: 'bool',
  default: true,
  desc: 'Verify each '
    + 'automatically recalled note against the prompt before render; a withheld or unverified note is '
    + 'reported as a shadow id. Default ON; 0 restores today\'s unverified render.',
});

function memoryVerifierEnabled() {
  return boolFlag('MEMDA_MEMORY_VERIFIER', true);
}

// v4: the "need test" — label a note `relevant` ONLY when a correct answer would be worse
// without it. Default ON in source; `MEMDA_MEMORY_VERIFIER_NEED_TEST=0` (or false/no/off through the
// canonical accessor) restores the v3 `VERIFIER_SYSTEM_V3` text byte for byte. Declared through the ONE
// shared typed registry (lib/env-flags.js), never a raw process.env read, so flag-lint passes.
registerFlag('MEMDA_MEMORY_VERIFIER_NEED_TEST', {
  kind: 'bool',
  default: true,
  desc: 'v4 (memory-verifier): label a note relevant ONLY when a correct answer to the prompt would be '
    + 'worse without it — a merely related note is partial. Measured offline: the kept-note relevant '
    + 'precision rises substantially. Default ON; 0 restores the v3 prompt text byte for byte.',
});

function memoryVerifierNeedTest() {
  return boolFlag('MEMDA_MEMORY_VERIFIER_NEED_TEST', true);
}

// The prompt-version seam (ported from tools). The need test and the
// currency rule are independent rubric paragraphs, so a caller that wants the v4 text (need test, no
// currency rule) — e.g. to measure v4 against v5 on the same turns — selects the SYSTEM TEXT by version,
// not just on/off. Declared through the ONE shared typed registry (lib/env-flags.js), never a raw
// process.env read, so flag-lint passes. Default `DEFAULT_PROMPT_VERSION` in source; `=5` sends the v5
// text (currency rule + need test); `=4` the v4 text byte for byte; every other value falls back to the
// default. IGNORED while `MEMDA_MEMORY_VERIFIER_NEED_TEST=0`, which always sends the v3 text.
registerFlag('MEMDA_MEMORY_VERIFIER_PROMPT_VERSION', {
  kind: 'int',
  default: DEFAULT_PROMPT_VERSION,
  desc: 'Select the verifier system prompt by version. 6 sends the '
    + 'v6 text (need test without the self-contained sentence, no currency rule); 5 sends the v5 text '
    + '(currency rule + need test); 4 sends the v4 text (need-test paragraph, no currency rule) '
    + 'byte for byte; unset or any other value uses the source default '
    + `(${DEFAULT_PROMPT_VERSION}). Ignored when MEMDA_MEMORY_VERIFIER_NEED_TEST=0, which always sends `
    + 'the v3 text.',
});

function verifierPromptVersionFlag() {
  return intFlag('MEMDA_MEMORY_VERIFIER_PROMPT_VERSION', DEFAULT_PROMPT_VERSION);
}

// The ORDERING kill
// switch. The delivered note should be the verifier's best, not retrieval's first, so `applyVerifier`
// orders the kept notes by `verdict.rankIds` before the `VERIFIER_KEEP_MAX` cap. Default ON in source;
// `MEMDA_MEMORY_VERIFIER_RANK_ORDER=0` (or false/no/off through the canonical accessor) restores today's
// retrieval-order delivery byte for byte, whether or not a verdict carries a rank. Declared through the
// ONE shared typed registry (lib/env-flags.js), never a raw process.env read, so flag-lint passes.
registerFlag('MEMDA_MEMORY_VERIFIER_RANK_ORDER', {
  kind: 'bool',
  default: true,
  desc: 'Order the verifier-kept notes by the verifier\'s '
    + 'own rank before the keep cap, so the note it ranks first is the one delivered. Default ON; '
    + '0 restores retrieval-order delivery.',
});

function memoryVerifierRankOrder() {
  return boolFlag('MEMDA_MEMORY_VERIFIER_RANK_ORDER', true);
}

// The label set the verifier KEEPS — the whole point: the
// 80% target counts relevant-only injected notes, and a measurement showed that a
// prompt-only selector improves the relevant-only rate on the held-out split. A note labelled
// `partial`/`irrelevant`/`stale_or_wrong`, and a note the
// model omits, are withheld.
const VERIFIER_KEEP_LABELS = Object.freeze(['relevant']);

// v2 / v3 (positional) — the blind three-way verifier prompt, composed from the shared
// pieces so it cannot drift:
//   * one role sentence;
//   * the judge's OWN label definitions (`memory-judge.js` `RELEVANCE_DEFINITIONS`, the ONE source);
//   * the blind sentence (the reply and next prompt are not available at injection time);
//   * a short "decide quickly" line (kept — the reasoning bursts came from reason-bearing
//     prompts, not from this one);
//   * the output contract, whose label list is built from `RELEVANCE_LABELS` and now asks for a
//     POSITIONAL `{"labels":[…]}` array (one label per note, in display order) — the note ids are no
//     longer echoed in the prompt text at all.
// No `usage` / `needed` fields: neither is knowable before the agent answers. No few-shot examples:
// The measurement was run without them, so the shipped text stays the measured text.
//
// v4 (MEMDA_MEMORY_VERIFIER_NEED_TEST): ONE paragraph inserted between `RELEVANCE_DEFINITIONS`
// and the blind sentence. Without it a note merely on the same topic passes as `relevant`; the paragraph
// states the need test the offline judge applies when it has the reply. It is a constant so the shipped
// text stays the measured text, and `_composeVerifierSystem` keeps the v3 (flag-off) text reachable
// byte for byte.
//
// v6: `VERIFIER_NEED_TEST_V6` is the same paragraph WITHOUT its
// last sentence (`VERIFIER_SELF_CONTAINED_SENTENCE`). The v4 text is rebuilt from the two pieces, so it
// stays byte for byte what v4 shipped (pinned by sha256 in tests/memory-verifier.test.js).
const VERIFIER_NEED_TEST_V6 = 'Label a note relevant ONLY if a correct answer to THIS prompt would be worse without it: the note\n'
  + 'supplies a decision, rule, preference, fact or constraint the answer needs and the prompt and context\n'
  + 'do not already state. A note on the same topic, project or tool that the answer does not need is\n'
  + 'partial, however closely related.';
const VERIFIER_SELF_CONTAINED_SENTENCE = 'When the prompt is self-contained (its instructions, data and\n'
  + 'constraints are all shown), most notes are partial.';
const VERIFIER_NEED_TEST = `${VERIFIER_NEED_TEST_V6} ${VERIFIER_SELF_CONTAINED_SENTENCE}`;

// v5 (ported from tools): the CURRENCY rule. A note
// whose `newer:` line (the cross-note supersession render) contradicts the claim the turn depends on is
// NOT relevant — it bears on the prompt but its fact has been superseded. The note is "stale",
// and the shared vocabulary already carries the exact label for that: `stale_or_wrong` ("bears on the
// prompt but is outdated or contradicted by the prompt/reply"). So the rule names that EXISTING label; it
// adds no label and special-cases no entity or unit. It is a constant so the shipped text stays the
// measured text, and `_composeVerifierSystem` keeps the v3/v4 (flag/version) texts reachable byte for byte.
const VERIFIER_CURRENCY_RULE = 'A note whose newer: line reports a value that contradicts the claim the prompt depends on is\n'
  + 'stale_or_wrong, not relevant: the note bears on the prompt but its fact has been superseded by the newer one.';

// The ONE composer for all texts, so no version can drift from another by more than the paragraphs each
// adds: v3 has neither paragraph, v4 adds the need test, v5 adds the currency rule AND the need test, v6
// is v4's need test without the self-contained sentence and without the currency rule (v5's rule was never
// measured together with v6's paragraph, so it is not carried forward).
function _composeVerifierSystem(version) {
  const currency = version === 5;
  const needTest = version >= 4;
  const needText = version >= 6 ? VERIFIER_NEED_TEST_V6 : VERIFIER_NEED_TEST;
  return [
    'You grade remembered notes as candidates to show a coding agent before it answers the user\'s PROMPT,',
    'keeping only the notes that are relevant to it.',
    '',
    RELEVANCE_DEFINITIONS,
    '',
    // v5: the currency rule sits between the shared definitions and the need-test paragraph, so the
    // need-test paragraph stays immediately before the blind sentence (the v4 structural pin). v4 carries
    // the need test alone; v3 carries neither.
    ...(needTest ? [...(currency ? [VERIFIER_CURRENCY_RULE, ''] : []), needText, ''] : []),
    'Judge from the prompt alone; the reply and next prompt are not available.',
    'Decide quickly; do not deliberate at length.',
    'Return STRICT JSON only, no prose:',
    `{"labels":["${RELEVANCE_LABELS.join('|')}", ...]}`,
    'One label per note, in the order the notes are shown: labels[0] is note [1], labels[1] is note [2],',
    'and so on — exactly as many labels as notes.',
  ].join('\n');
}

// VERIFIER_SYSTEM is the DEFAULT text (`DEFAULT_PROMPT_VERSION`, v6 today); VERIFIER_SYSTEM_V6 drops the
// self-contained sentence, VERIFIER_SYSTEM_V5 adds the
// currency rule, VERIFIER_SYSTEM_V4 is main's recorded v4 text, and VERIFIER_SYSTEM_V3 the older text. Each
// is kept reachable so a flag value yields its recorded bytes exactly (AC: byte-equality checks against the
// recorded v3/v4/v5 texts).
const VERIFIER_SYSTEM = _composeVerifierSystem(DEFAULT_PROMPT_VERSION);
const VERIFIER_SYSTEM_V6 = _composeVerifierSystem(6);
const VERIFIER_SYSTEM_V5 = _composeVerifierSystem(5);
const VERIFIER_SYSTEM_V4 = _composeVerifierSystem(4);
const VERIFIER_SYSTEM_V3 = _composeVerifierSystem(3);

// The SELECTED prompt version — the version of the text `verifierSystemPrompt()` would send. The
// need-test flag outranks the version flag (unchanged behaviour): OFF is always v3. Otherwise the version
// flag picks its value when it is a version this module can compose (4, 5 or 6); every other value (unset,
// blank, non-numeric, or a number this module does not carry) falls back to `DEFAULT_PROMPT_VERSION`.
function verifierPromptVersion() {
  if (!memoryVerifierNeedTest()) return 3;
  const selected = verifierPromptVersionFlag();
  return COMPOSABLE_PROMPT_VERSIONS.includes(selected) ? selected : DEFAULT_PROMPT_VERSION;
}

// Chosen per call, exactly as `memoryVerifierEnabled()` reads its flag per call (lib/env-flags.js does not
// memoise), so a test that sets the env in `before`/`after` sees the value it set.
function verifierSystemPrompt() {
  const version = verifierPromptVersion();
  if (version === 6) return VERIFIER_SYSTEM_V6;
  if (version === 5) return VERIFIER_SYSTEM_V5;
  if (version === 4) return VERIFIER_SYSTEM_V4;
  return VERIFIER_SYSTEM_V3;
}

// The candidate ids this call reasons over: non-empty strings, de-duplicated, in rank order. An entry
// the caller could not identify (no id) is not a note the verifier may keep or withhold.
function _idsOf(notes) {
  const seen = new Set();
  const ids = [];
  for (const note of Array.isArray(notes) ? notes : []) {
    const id = note && typeof note.id === 'string' ? note.id : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * The note text the verifier sees: the SAME delivered record the agent receives —
 * `context/agent-memory-briefing.js#renderNoteRecord` (`_block`), the WHOLE canonical assertion for an
 * `owner_assertion` note and the `summary`/`why`/`how_to_apply` record for every other — bounded to
 * NOTE_TEXT_MAX (latency is output-bound). Deliberately NOT the knowledge row's raw
 * subject/predicate/object text: the verifier grades the delivered object, exactly as the judge does,
 * so the producer sees what the renderer shows.
 */
function noteTextForVerifier(note) {
  return deliveredNoteText(note).slice(0, NOTE_TEXT_MAX);
}

/** The user content: the bounded conversation tail, the prompt, then the candidates. */
function buildUserContent({ prompt, contextTail, notes }) {
  const ids = _idsOf(notes);
  const list = Array.isArray(notes) ? notes : [];
  const lines = [
    'RECENT CONTEXT (oldest first):',
    _boundedContextTail(contextTail) || '(none)',
    '',
    'PROMPT:',
    prompt.slice(0, MAX_PROMPT_CHARS) || '(empty)',
    '',
    'NOTES:',
  ];
  if (!ids.length) lines.push('(none)');
  // v3: positions over the SAME de-duplicated id list `_idsOf` builds, so position i ↔
  // `ids[i-1]` and the answer's `labels[i-1]` maps straight back to that id. Note ids are never echoed
  // in the prompt text. A candidate with no usable id (a hostile or malformed record) is not something
  // the call can be asked about: it is skipped and never takes a position, so the positions stay
  // contiguous `[1]…[N]`.
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i];
    const note = list.find((entry) => entry && typeof entry === 'object' && entry.id === id);
    lines.push(`[${i + 1}] ${noteTextForVerifier(note) || '(empty)'}`);
  }
  return lines.join('\n');
}

function _stripFence(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

/**
 * STRICT parse (v3 — POSITIONAL). The WHOLE answer (or its fenced body, or the outermost
 * `{..}` it contains) must parse to a JSON object carrying a `labels` ARRAY whose length EQUALS
 * `shownIds.length`, every element a string in `RELEVANCE_LABELS`. Position i is `shownIds[i]`, exactly
 * as the user content showed `[i+1]`. Anything else — short or long array, a non-string or unknown
 * label, the OLD `{"notes":[…]}` shape, not JSON — is null: never a partial read, never a heuristic
 * extraction, and the caller then withholds every note (fail closed).
 *
 * @returns {Map<string, string>|null} id -> relevance label, or null when the answer is malformed
 */
function _parseDecisions(content, shownIds) {
  if (typeof content !== 'string' || !content.trim()) return null;
  const fenced = _stripFence(content);
  const candidates = [fenced];
  const first = fenced.indexOf('{');
  const last = fenced.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(fenced.slice(first, last + 1));
  let value = null;
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { value = parsed; break; }
    } catch {
      // expected: a non-JSON candidate is the NEXT candidate's problem; the null result below is the
      // verifier_parse outcome and never an exception out of verifyNotes
    }
  }
  if (!value || !Array.isArray(value.labels)) return null;
  // One label per shown note, no more and no fewer: a short array (the model omitted a note) and a long
  // one (it invented one) both fail closed rather than being read positionally against the wrong id.
  if (value.labels.length !== shownIds.length) return null;
  const decisions = new Map();
  for (let i = 0; i < value.labels.length; i += 1) {
    const label = value.labels[i];
    if (typeof label !== 'string' || !RELEVANCE_LABELS.includes(label)) return null;
    decisions.set(shownIds[i], label);
  }
  return decisions;
}

// The one log line per verified turn: fixed counts and a closed outcome code, never an id, a
// note body, a prompt or an exception string.
function emitVerifierLog(verdict) {
  if (!verdict) return;
  console.log('[memory-verifier]'
    + ` outcome=${verdict.outcome} ms=${verdict.ms}`
    + ` kept=${verdict.keepIds.length} withheld=${verdict.withheldIds.length}`);
}

/**
 * One bounded verification call. Never throws.
 *
 * @param {{prompt?: string, contextTail?: string|null, notes?: Array<{id?: string}>, remainingMs?: number|null,
 *           complete?: Function|null, signal?: AbortSignal, now?: Function}} input
 *   `now` — the elapsed-time seam for `ms`. Defaults to `Date.now`; a test injects a fake clock so
 *   `ms` is deterministic instead of a real sleep (behaviour-neutral in production).
 * @returns {Promise<{outcome: string, keepIds: string[], withheldIds: string[], labels: Array<{id: string, label: string}>, rankIds: string[], ms: number}>}
 *   `verified`: keepIds ∪ withheldIds = the caller's ids, disjoint. `labels` = one `{id, label}` per shown
 *   note, in display order; it is `[]` on every non-`verified` outcome and on `verifier_off`.
 *   `rankIds` = the ids the verifier returned in its OWN output order. The current positional
 *   answer carries no order of its own, so it is `[]` on every outcome — never a copy of the retrieval
 *   order. Every other outcome but `verifier_off` keeps NOTHING (`keepIds = []`, `withheldIds` = all ids) —
 *   fail closed, and its `labels` is `[]` (nothing was labelled).
 */
async function verifyNotes(input = {}) {
  const {
    prompt = '', contextTail = null, notes = [], remainingMs = null, complete = null, signal = undefined,
    now = Date.now,
  } = input;
  const ids = _idsOf(notes);
  const started = now();
  const ms = () => Math.max(0, now() - started);
  // A fail-closed outcome labels nothing — `labels: []`, never the labels the malformed
  // answer happened to carry, so the ledger's per-note verdict is either the whole card's or absent.
  // A fail-closed outcome also carries no rank — `rankIds: []`, never a copy of the retrieval
  // order dressed up as a verifier rank.
  const all = (outcome) => ({ outcome, keepIds: [], withheldIds: ids.slice(), labels: [], rankIds: [], ms: ms() });
  if (!memoryVerifierEnabled()) return { outcome: 'verifier_off', keepIds: ids.slice(), withheldIds: [], labels: [], rankIds: [], ms: ms() };
  if (!ids.length) return { outcome: 'verified', keepIds: [], withheldIds: [], labels: [], rankIds: [], ms: ms() };
  // No candidate can be kept without a model seam: that is a failure of this call, not a silent pass
  // (`_plannerSeam`'s `planner_unavailable`, with the verifier's own fail-closed vocabulary).
  if (typeof complete !== 'function') return all('verifier_error');
  const budget = Math.min(VERIFIER_BUDGET_MS, remainingMs === null ? VERIFIER_BUDGET_MS : remainingMs - VERIFIER_RESERVE_MS);
  if (!Number.isFinite(budget) || budget < VERIFIER_MIN_MS) return all('verifier_no_room');

  // The abort authority: the caller's signal (the executor aborts a scope refusal) combined with this
  // module's own deadline, so a hung provider request is cancelled AND never awaited past budget. The
  // deadline promise makes the race protective even against a `complete` seam that ignores its signal.
  const control = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => control.abort();
  if (signal) {
    if (signal.aborted) return all('verifier_timeout');
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timeoutSignal = AbortSignal.timeout(budget);
  timeoutSignal.addEventListener('abort', () => { timedOut = true; }, { once: true });
  const abortSignal = signal
    ? AbortSignal.any([control.signal, timeoutSignal, signal])
    : AbortSignal.any([control.signal, timeoutSignal]);
  const deadline = new Promise((resolve) => {
    timeoutSignal.addEventListener('abort', () => resolve('__timeout__'), { once: true });
  });
  try {
    const content = buildUserContent({
      prompt: typeof prompt === 'string' ? prompt : '', contextTail, notes,
    });
    const call = (async () => {
      try {
        const response = await complete({
          task: TASK,
          system: verifierSystemPrompt(),
          messages: [{ role: 'user', content }],
          temperature: 0,
          maxTokens: VERIFIER_MAX_TOKENS,
          signal: abortSignal,
          // Change (b): a call that hits this verifier's own 1500 ms deadline used to
          // leave NO `model_usage_ledger` row, so the abort rate was only visible by scraping
          // logs. `recordAbort: true` writes exactly one `status: 'aborted'` row on the seam (the
          // production `verifyComplete` in mcp-server/init/01.js spreads these opts into
          // `completeForRole`), and never changes what the call throws.
          recordAbort: true,
        });
        return { response };
      } catch (error) {
        return { error };
      }
    })();
    const winner = await Promise.race([call, deadline]);
    // A caller abort ends the turn (the executor aborts a scope refusal), so even an answer that raced
    // in behind it is discarded: this is the fail-closed path, and it reports the timeout literal.
    if (winner === '__timeout__' || timedOut || control.signal.aborted) return all('verifier_timeout');
    if (winner.error) throw winner.error;
    const decisions = _parseDecisions(winner.response && winner.response.content, ids);
    if (!decisions) return all('verifier_parse');
    const keepIds = ids.filter((id) => VERIFIER_KEEP_LABELS.includes(decisions.get(id)));
    const withheldIds = ids.filter((id) => !VERIFIER_KEEP_LABELS.includes(decisions.get(id)));
    // The parsed labels the era-B code threw away now travel — one `{id, label}` per
    // SHOWN note, in display order (the same `ids` order the parser mapped positions onto). The log line
    // (emitVerifierLog) stays counts-only; the labels ride the RESULT, never the log.
    const labels = ids.map((id) => ({ id, label: decisions.get(id) }));
    // `rankIds` is the ids the verifier returned in ITS OWN output order. The v3 answer is
    // POSITIONAL (`{"labels":[…]}` — one label per note, in display order; `_parseDecisions` maps position
    // i onto `ids[i]`), so it carries NO order of its own and there is nothing to expose: `rankIds` is
    // `[]`, never a copy of the retrieval order dressed up as a verifier rank. This is the seam a caller needs
    // (the answer schema is verifier-prompt-v5's to extend); with the current schema it is inert live.
    return { outcome: 'verified', keepIds, withheldIds, labels, rankIds: [], ms: ms() };
  } catch (error) {
    if (timedOut || (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'))) {
      return all('verifier_timeout');
    }
    return all('verifier_error');
  } finally {
    if (signal) signal.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * The ONE "would this turn actually call the verifier model?" predicate: the AUTOMATIC surface,
 * the flag ON, and a model seam wired. `applyVerifier` and `verifierSlotMs` both read it, so the two can
 * never disagree about which turns cost a call. Candidates are deliberately NOT consulted here — a turn
 * with no notes is only known after the legs, and the slot is a reservation, not a cost.
 */
function verifiesTurn({ surface = null, complete = null } = {}) {
  return surface === 'automatic' && memoryVerifierEnabled() && typeof complete === 'function';
}

/**
 * The time to reserve for the verifier inside the caller's window: `VERIFIER_SLOT_MS` when this
 * turn would verify, else 0 (an explicit caller, no model seam, or the flag off — every pass-through).
 */
function verifierSlotMs({ surface = null, complete = null } = {}) {
  return verifiesTurn({ surface, complete }) ? VERIFIER_SLOT_MS : 0;
}

/**
 * The recall `limit` a turn asks its legs for. The SAME
 * `verifiesTurn` predicate decides it: a turn that VERIFIES reads a full card (`VERIFIER_CARD_SIZE`), so
 * the verifier can judge the top ten rather than the ≤ 5 the automatic caller's own limit returned; every
 * other caller keeps its OWN `requested` limit byte for byte. `requested` is resolved and clamped by the
 * caller (lib/agent-memory-tools.js#_resolveLimit), so this helper only ever WIDENS a verifying turn.
 */
function recallLegLimit({ surface = null, complete = null, requested = null } = {}) {
  return verifiesTurn({ surface, complete }) ? VERIFIER_CARD_SIZE : requested;
}

/**
 * Order the verifier-KEPT notes by
 * the verifier's own rank before the keep cap, so the delivered note is the one the verifier ranks first
 * rather than the one retrieval ranked first. PURE: it never mutates its input and never calls a model.
 *
 *   * a note whose id is in `rankIds` comes first, in `rankIds` order;
 *   * every other note follows, in its ORIGINAL (retrieval) order;
 *   * an id in `rankIds` that no kept note matches is IGNORED (never invented), and a repeated id is
 *     honoured once (its first position wins);
 *   * an empty/absent/unusable `rankIds` returns the input array UNCHANGED — the SAME array in the SAME
 *     order, so a verdict that carries no rank is byte-identical to today.
 *
 * @param {Array} keptNotes the verifier-kept notes, in retrieval order
 * @param {string[]|null|undefined} rankIds the verifier's own output order, or empty/absent for none
 * @returns {Array} the notes, reordered (a new array) or the input array unchanged when there is no rank
 */
function orderByVerifierRank(keptNotes, rankIds) {
  const notes = Array.isArray(keptNotes) ? keptNotes : [];
  const rank = Array.isArray(rankIds) ? rankIds : [];
  // Each usable id's FIRST position in the verifier's order; a repeat is ignored (first position wins).
  const position = new Map();
  for (const id of rank) {
    if (typeof id === 'string' && id && !position.has(id)) position.set(id, position.size);
  }
  // No usable rank id at all (empty, absent, or only non-string/blank entries): today's order, untouched.
  if (!position.size) return keptNotes;
  const ranked = [];
  const rest = [];
  for (const note of notes) {
    const id = note && typeof note.id === 'string' ? note.id : '';
    if (id && position.has(id)) ranked.push({ note, at: position.get(id) });
    else rest.push(note);
  }
  // Stable: notes sharing an id keep their relative order; the ranked block leads, the rest follows.
  ranked.sort((a, b) => a.at - b.at);
  return [...ranked.map((entry) => entry.note), ...rest];
}

/**
 * The verify-before-render step `executeRecall` runs on the AUTOMATIC surface, as the ONE call
 * that function can afford (it is at its own-size budget; the recall legs live behind `_recallLegs` for
 * the same reason). Runs `verifyNotes` over the candidates as they came back from the legs, emits the
 * ONE `[memory-verifier]` log line, and returns everything the response needs. TOTAL: it never returns
 * null and never throws, so the call site is a single destructuring statement.
 *
 * A turn this must NOT verify — an explicit caller, no candidates, no seam wired, or the flag off — is
 * returned as the pass-through below: `kept` is the caller's OWN array (the same reference) and
 * `shadowIds` the caller's holdout ids unchanged, so such a turn renders byte for byte as it did before
 * the verifier was added.
 *
 * @param {{surface: string|null, notes: Array, prompt: string, contextTail: string|null,
 *          remainingMs: number|null, signal: AbortSignal, complete: Function|null,
 *          shadowIds: string[]|null, standingWithheldIds?: string[]|null, now?: Function|null,
 *          verify?: Function}} input
 *   `standingWithheldIds` — the ids the standing rule skipped in the recall walk, which the
 *   verifier never sees as notes. They are appended LAST, after the holdout ids and the verifier's own
 *   withheld ids, inside the SAME `MAX_SHADOW_IDS` bound, so a note the standing rule stood down keeps
 *   being graded on the shadow arm. Absent/`null` is today's behaviour, byte for byte.
 *   `verify` — the injected verdict seam; defaults to this module's own `verifyNotes`, so production
 *   callers never name it. A test injects a verdict that carries a `rankIds` order the current answer
 *   schema cannot express.
 * @returns {Promise<{kept: Array, shadowIds: string[]|null, withheldEmpty: boolean,
 *                    withheldIds: string[], verdict: object|null}>}
 *   `kept` = (k = 1): AT MOST the first note the verifier labelled `relevant`; the kept notes are ordered
 *   by the verifier's own rank first (the flag's `'0'` and a rank-less verdict keep the
 *   retrieval order, and the pass-through keeps the caller's own array); `shadowIds` = the union of the
 *   holdout plan's ids,
 *   every withheld/labelled-beyond-cap one and the standing-withheld ids, de-duplicated and bounded to
 *   the planner's MAX_SHADOW_IDS, or `null` when the turn has none — a turn with nothing to judge keeps
 *   its old response shape; `withheldEmpty` = a verifier RAN and kept nothing (the fail-closed turn
 *   whose empty reason is `verifier_withheld`); `verdict` = the raw `verifyNotes` result, or null when
 *   none applied.
 */
async function applyVerifier(input) {
  const { surface, notes, prompt, contextTail, remainingMs, signal, complete, shadowIds, standingWithheldIds = null, now, verify = verifyNotes } = input;
  const prior = (Array.isArray(shadowIds) ? shadowIds : []).slice(0, MAX_SHADOW_IDS);
  // The standing rule's skips, appended after the verifier's own withheld ids (below). The
  // EARLY return unions them too, so a turn whose every candidate was stood down still records a shadow
  // row for them. A caller that names none is today's behaviour, byte for byte.
  const standing = Array.isArray(standingWithheldIds) ? standingWithheldIds : [];
  const passUnion = [...new Set([...prior, ...standing])].slice(0, MAX_SHADOW_IDS);
  const pass = { kept: notes, shadowIds: passUnion.length ? passUnion : null, withheldEmpty: false, withheldIds: [], verdict: null };
  if (!Array.isArray(notes) || !notes.length || !verifiesTurn({ surface, complete })) return pass;
  // `verify` is an injected verdict seam (defaults to this module's own `verifyNotes`): a caller that
  // supplies none gets production behaviour, and a test can drive a verdict that carries a rank the
  // current positional answer schema cannot express.
  const verdict = await verify({ prompt, contextTail, notes, remainingMs, complete, signal, now });
  emitVerifierLog(verdict);
  const keep = new Set(verdict.keepIds);
  const labeled = notes.filter((note) => keep.has(note && note.id));
  // (k = 1): inject only the BEST-RANKED kept note. The
  // verifier's own rank decides which one that is — `orderByVerifierRank` puts the ids `verdict.rankIds`
  // names first (in that order), the rest in retrieval order; with no rank it returns `labeled` untouched,
  // so a rank-less verdict keeps the retrieval-order behaviour byte for byte. Every further kept note
  // id joins the withheld ids — and so `shadowIds` below — so the live judge still labels it,
  // exactly as it labels a note the verifier itself withheld. The flag is the kill switch.
  const ordered = memoryVerifierRankOrder() ? orderByVerifierRank(labeled, verdict.rankIds) : labeled;
  const kept = ordered.slice(0, VERIFIER_KEEP_MAX);
  const keptIds = new Set(kept.map((note) => note && note.id));
  // `withheldIds` is built in the NOTES' RANK ORDER (not "the verifier's withheld set, then the keeps
  // beyond the cap"): `shadowIds` is bounded by MAX_SHADOW_IDS, so appending the beyond-cap keeps last
  // would let that bound cut exactly the notes the verifier labelled `relevant` — the ones the live judge
  // most needs to see. Fail-closed is unchanged: a timeout/error verdict withholds every candidate id, so
  // this filter reproduces the whole card in rank order.
  const withheldSet = new Set(verdict.withheldIds);
  const withheldIds = notes
    .map((note) => (note && note.id))
    .filter((id) => typeof id === 'string' && id && (withheldSet.has(id) || (keep.has(id) && !keptIds.has(id))));
  // Every id the turn must still be judged by — the holdout plan's and every withheld candidate,
  // in rank order and bounded exactly as `holdoutShadowIds` bounds them.
  const union = [...new Set([...prior, ...withheldIds, ...standing])].slice(0, MAX_SHADOW_IDS);
  return { kept, shadowIds: union.length ? union : null, withheldEmpty: kept.length === 0, withheldIds, verdict };
}

/**
 * The recall result's
 * own TOP-LEVEL fields the tool layer adds from this turn's verdict. It lives HERE rather than inline in
 * `executeRecall` because that file (`lib/agent-memory-tools.js`) sits exactly at its 1500-line cap, so
 * the caller is a single `Object.assign` line while the bounds and the guard stay in one place.
 *
 *   * `shadow_ids` — present ONLY for a truthy `shadowIds`, carrying the SAME reference the inline write
 *     carried (identical key-presence rule: no id, no key).
 *   * `verifier_labels` — present ONLY when a verdict ran, `verdict.labels` capped at
 *     `VERIFIER_CARD_SIZE`. A verdict whose `labels` is missing/undefined yields `[]` rather than
 *     throwing, so a labels-less verdict can never break the recall it rides on.
 *
 * @param {string[]|null|undefined} shadowIds
 * @param {{labels?: Array<{id: string, label: string}>}|null|undefined} verdict
 * @returns {{shadow_ids?: string[], verifier_labels?: Array<{id: string, label: string}>}}
 */
function recallVerdictFields(shadowIds, verdict) {
  const out = {};
  if (shadowIds) out.shadow_ids = shadowIds;
  if (verdict) out.verifier_labels = (verdict.labels || []).slice(0, VERIFIER_CARD_SIZE);
  return out;
}

module.exports = {
  verifyNotes,
  applyVerifier,
  orderByVerifierRank,
  recallVerdictFields,
  verifiesTurn,
  verifierSlotMs,
  recallLegLimit,
  memoryVerifierEnabled,
  memoryVerifierNeedTest,
  memoryVerifierRankOrder,
  verifierPromptVersionFlag,
  verifierPromptVersion,
  verifierSystemPrompt,
  emitVerifierLog,
  noteTextForVerifier,
  buildUserContent,
  VERIFIER_SLOT_MS,
  VERIFIER_BUDGET_MS,
  VERIFIER_RESERVE_MS,
  VERIFIER_MIN_MS,
  VERIFIER_MAX_TOKENS,
  NOTE_TEXT_MAX,
  DEFAULT_PROMPT_VERSION,
  VERIFIER_SYSTEM,
  VERIFIER_SYSTEM_V6,
  VERIFIER_SYSTEM_V5,
  VERIFIER_SYSTEM_V4,
  VERIFIER_SYSTEM_V3,
  VERIFIER_NEED_TEST,
  VERIFIER_NEED_TEST_V6,
  VERIFIER_SELF_CONTAINED_SENTENCE,
  VERIFIER_CURRENCY_RULE,
  VERIFIER_KEEP_LABELS,
  VERIFIER_CARD_SIZE,
  VERIFIER_KEEP_MAX,
  TASK,
};

// `VERIFIER_PROMPT_VERSION` is the SELECTED version (3/4/5), not a frozen number — the export a
// caller reads to report "which prompt shipped". It is a live getter so it tracks the per-call flag read,
// exactly as `verifierSystemPrompt()` does; with no flags set it is the source default (4 today), so
// existing consumers that compared it to 4 keep working.
Object.defineProperty(module.exports, 'VERIFIER_PROMPT_VERSION', {
  enumerable: true,
  configurable: true,
  get: verifierPromptVersion,
});
