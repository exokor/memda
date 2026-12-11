'use strict';

// The runner half of the revision check. It takes the deterministic diff
// (lib/revision-diff.js), runs the TWO revision judges (lib/revision-judge.js) each under
// `completeWithDeadline(JUDGE_DEADLINE_MS)` in `Promise.all`, verifies every quote with CODE, and
// returns the `revision` block. Every classification and verification rule lives in the two pure
// lib modules; this file only wires them to the judge seam and the corpus result it is HANDED.
//
// The judge seam and the corpus reader are CALLER-INJECTED (`memory/writing-check-run.js` hands down
// `completeWithDeadline` / `defaultComplete` / `JUDGE_DEADLINE_MS` / `JUDGE_TIMEOUT_CODE`, read from
// memory/source-check-run.js). This module therefore requires nothing but `packages/agent/lib/**`: requiring
// `./source-check-run` back put it inside the repository's largest import cycle (test-reach-lint
// largestCycle 59 > 58), and the lint's own remedy is the caller-injected value. With NO seam injected
// -- a direct caller that passes neither `deps.complete` nor `deps.defaultComplete` -- both passes
// report `judge_unavailable` and nothing throws.
//
// A judge that times out or cannot be read never blocks -- the deterministic diff still returns,
// the pass's status says `judge_timeout` / `judge_unavailable`, and `notice` names the pass that did
// not run. A claim clears only when the judge says `supported: true` AND the quote verifies in the
// pool it NAMED. When the caller's `feedback` is not verbatim in the owner's own turns
// (`corpus.owner_text_found === false`), every scope finding is demoted to `advisory`.
//
// A `previous_draft` equal to `draft` after normalisation is a no-op revision -- the
// deterministic diff is returned with NO judge call at all (both statuses `no_changes`).
//
// The flag is resolved lazily and only through lib/env-flags.js, so this module stays loadable in a
// process that never checks a revision (and so a test can inject `deps` without a brain).

const envFlags = require('../lib/env-flags');
const { diffRevision, scopeFindings } = require('../lib/revision-diff');
const {
  buildScopePrompt,
  buildClaimPrompt,
  parseScope,
  parseClaims,
  CLAIM_SEVERITY,
  quoteIn,
} = require('../lib/revision-judge');
const { JUDGE_DEADLINE_MS, normaliseClaim } = require('../lib/source-check');

// The timer race's rejection code, so a timeout is told apart from a provider failure by CODE only.
// The value is memory/source-check-run.js's `JUDGE_TIMEOUT_CODE` (its `completeWithDeadline` throws
// it); the caller injects that constant, and this is the fallback for a caller that does not.
const JUDGE_TIMEOUT_CODE = 'source_check_judge_timeout';

// Default ON; `MEMDA_REVISION_CHECK=0` turns the two judges off (statuses `off`).
function revisionCheckOn() {
  return envFlags.boolFlag('MEMDA_REVISION_CHECK', true);
}

// One bounded line per reason, per PROCESS, error class only (memory/task-router.js's pattern).
const _loggedReasons = new Set();
function logCatchOnce(reason, error) {
  if (_loggedReasons.has(reason)) return;
  _loggedReasons.add(reason);
  const cls = error && (error.code || error.name) ? String(error.code || error.name).slice(0, 40) : 'Error';
  console.error(`[revision-check] catch (reason=${reason} class=${cls})`);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * The `revision` block with the deterministic diff only. The output WITHOUT
 * `previous_draft`, or with the `MEMDA_REVISION_CHECK` flag `'0'`, is byte-for-byte this (both
 * statuses the default `'off'`). The normalised-identical case reuses it with both statuses
 * `'no_changes'`: nothing changed, so neither pass had anything to judge.
 */
function revisionFromDiff(diff, { scopeStatus = 'off', claimsStatus = 'off' } = {}) {
  return {
    units_before: diff.before.length,
    units_after: diff.after.length,
    kept: diff.counts.kept,
    edited: diff.counts.edited,
    removed: diff.counts.removed,
    added: diff.counts.added,
    moved: diff.counts.moved,
    changes: diff.changes,
    scope_status: scopeStatus,
    claims_status: claimsStatus,
    feedback_verified: null,
    targets: [],
    global: [],
    adds: 0,
    findings: [],
    notice: '',
  };
}

/** The sentence a non-`ran` pass contributes, modelled on lib/source-check.js's STATUS_SENTENCE. */
const SCOPE_FAILURE_SENTENCE = Object.freeze({
  judge_timeout: 'The revision scope pass ran out of time, so only the deterministic diff was reported.',
  judge_unavailable: 'The revision scope pass did not run or could not be read, so only the deterministic diff was reported.',
});
const CLAIM_FAILURE_SENTENCE = Object.freeze({
  judge_timeout: 'The revision claim pass ran out of time.',
  judge_unavailable: 'The revision claim pass did not run or could not be read.',
});

/** The notice names each pass that did not run; '' when both ran (or had nothing to do). */
function revisionNotice(scopeStatus, claimsStatus) {
  return [
    SCOPE_FAILURE_SENTENCE[scopeStatus],
    CLAIM_FAILURE_SENTENCE[claimsStatus],
  ].filter(Boolean).join(' ');
}

/** The texts of a corpus pool, accepting `[{text}]` (the route's shape) or bare strings. */
function poolTexts(list) {
  return asArray(list).map((entry) => {
    const text = entry && typeof entry === 'object' ? entry.text : entry;
    return String(text == null ? '' : text);
  });
}

/**
 * Run the revision check for one revision.
 *
 * @param {{draft?:string, previousDraft?:string, feedback?:string, corpus?:object|null,
 *   disputed?:Array<{claim:string, reason:string}>|null,
 *   deps?:{fetchCorpus?:Function, complete?:Function, defaultComplete?:Function,
 *     completeWithDeadline?:Function, deadlineMs?:number, judgeDeadlineMs?:number,
 *     judgeTimeoutCode?:string}}} args
 *   `corpus` is an already-resolved corpus body (a test may pass one); when it is `undefined` the
 *   corpus is read through `deps.fetchCorpus`, and with no reader injected this pass simply runs on
 *   the previous and feedback pools. `deps` is the TEST SEAM and is never read from tool arguments.
 *
 *   The judge seam is INJECTED, never required (see the header): `deps.complete` is the test's own
 *   function, else `deps.defaultComplete` is the caller's model client; `deps.completeWithDeadline`
 *   is the caller's timer race (`memory/source-check-run.js`'s), `deps.deadlineMs` the caller's
 *   budget (else `deps.judgeDeadlineMs`, else this module's local 45 s), and `deps.judgeTimeoutCode`
 *   the race's rejection code. A DIRECT call that injects no `complete`/`defaultComplete` (or no
 *   `completeWithDeadline`) does not throw: both passes report `judge_unavailable` and the
 *   deterministic diff is returned.
 * @returns {Promise<object>} the `revision` block.
 */
async function runRevisionCheck({
  draft = '', previousDraft = '', feedback = '', corpus, disputed = null, deps = {},
} = {}) {
  const diff = diffRevision(previousDraft, draft);
  if (!revisionCheckOn()) return revisionFromDiff(diff);

  // "A `previous_draft` equal to `draft` after normalisation returns `revision` with every
  // unit kept and no judge call." Nothing changed, so neither pass has anything to judge: no scope
  // judge, no claim judge and no corpus read. The deterministic diff is the whole answer, and both
  // statuses take the "nothing to do" value (`feedback_verified` stays null -- the owner-turn pool is
  // never consulted on this path).
  if (diff.changes.length === 0) {
    return revisionFromDiff(diff, { scopeStatus: 'no_changes', claimsStatus: 'no_changes' });
  }

  const before = diff.before;
  const after = diff.after;
  const text = String(feedback == null ? '' : feedback);

  // One corpus read (the caller shares the SAME memoised fetch with runSourceCheck, so this is the
  // one fetch per check). `evidence: false` / no caller session -> the caller passes a fetch that
  // resolves null, and with NO reader injected at all there is no fetch to make: either way the
  // revision runs on the previous and feedback pools alone.
  let fetched = corpus;
  if (fetched === undefined) {
    fetched = null;
    const fetchCorpus = typeof deps.fetchCorpus === 'function' ? deps.fetchCorpus : null;
    if (fetchCorpus) {
      try {
        fetched = await fetchCorpus({ draft });
      } catch (error) {
        // REPORT: a corpus read that throws is a transport failure, not an empty corpus; the judges
        // still run on the previous and feedback pools.
        logCatchOnce('revision_corpus_failed', error);
        fetched = null;
      }
    }
  }
  const view = fetched && typeof fetched === 'object' && fetched.ok !== false ? fetched : null;

  // `true`/`false` only when the route actually answered the verbatim question; otherwise
  // null (corpus unavailable, `evidence: false`, or the field missing).
  const feedbackVerified = view && typeof view.owner_text_found === 'boolean' ? view.owner_text_found : null;
  const ownerPassages = [text, ...poolTexts(view && view.owner_passages)];
  const sourcePassages = poolTexts(view && view.passages);
  const pools = { previous: [previousDraft], owner: ownerPassages, source: sourcePassages };

  // The judge seam is INJECTED (see the header), never required back from memory/source-check-run.js:
  // the caller hands down its `completeWithDeadline` / `defaultComplete` / deadline / timeout code.
  // A test's own `deps.complete` still wins over the injected `defaultComplete`. With neither -- a
  // direct call -- `judge` is null and BOTH passes report `judge_unavailable`: the caller gets
  // the deterministic diff and no throw.
  const complete = typeof deps.complete === 'function' ? deps.complete : deps.defaultComplete;
  const completeWithDeadline = typeof deps.completeWithDeadline === 'function' ? deps.completeWithDeadline : null;
  const judge = typeof complete === 'function' && completeWithDeadline
    ? {
      complete,
      completeWithDeadline,
      deadlineMs: Number.isFinite(deps.deadlineMs) && deps.deadlineMs > 0
        ? deps.deadlineMs
        : (Number.isFinite(deps.judgeDeadlineMs) && deps.judgeDeadlineMs > 0 ? deps.judgeDeadlineMs : JUDGE_DEADLINE_MS),
      timeoutCode: typeof deps.judgeTimeoutCode === 'string' ? deps.judgeTimeoutCode : JUDGE_TIMEOUT_CODE,
    }
    : null;

  const hasFeedback = text.trim() !== '';
  // The judge sees the added and edited AFTER-units, exactly as the harness selected them.
  const changedUnits = [];
  for (const change of diff.changes) {
    if (change.op === 'added' || change.op === 'edited') changedUnits.push({ unit: change.after, text: after[change.after] });
  }

  // Both judges run concurrently under one Promise.all: the scope pass is skipped entirely
  // when there is no feedback, the claim pass when no unit was added or edited. Each helper itself
  // returns `judge_unavailable` when no seam was injected (`judge === null`).
  const [scopeOut, claimOut] = await Promise.all([
    hasFeedback
      ? judgeScope({ before, feedback: text, judge })
      : Promise.resolve({ status: 'no_feedback', parsed: null }),
    changedUnits.length
      ? judgeClaims({ changedUnits, previousDraft, ownerPassages, sourcePassages, count: after.length, judge })
      : Promise.resolve({ status: 'no_changes', parsed: null }),
  ]);

  const findings = [];
  // The scope judge's verified targets drive scopeFindings' allow table (lib/revision-diff.js).
  if (scopeOut.status === 'ran') {
    for (const finding of scopeFindings({
      before, changes: diff.changes, targets: scopeOut.parsed.targets, global: scopeOut.parsed.global, adds: scopeOut.parsed.adds,
    })) {
      // The text a disputer names: the after-unit for an edit/move/add, the previous text for a delete.
      finding.claim = finding.unit_after != null ? String(after[finding.unit_after] ?? '') : finding.previous_text;
      findings.push(finding);
    }
  }
  // A claim clears only when the judge said `supported: true` AND its quote verifies in the pool
  // it NAMED; every other added/edited unit raises `claim_unsupported`.
  if (claimOut.status === 'ran') {
    const byUnit = new Map();
    for (const claim of claimOut.parsed.claims) {
      if (!Number.isInteger(claim.unit) || claim.unit < 0 || claim.unit >= after.length) continue;
      if (!byUnit.has(claim.unit)) byUnit.set(claim.unit, claim);
    }
    for (const unit of changedUnits) {
      const claim = byUnit.get(unit.unit);
      const quote = claim ? claim.quote : '';
      const verified = claim ? quoteIn(quote, pools[claim.pool] || []) : false;
      if (claim && claim.supported === true && verified) continue;
      findings.push({
        code: 'claim_unsupported',
        severity: CLAIM_SEVERITY,
        unit_before: null,
        unit_after: unit.unit,
        previous_text: '',
        claim: String(unit.text == null ? '' : unit.text),
        nearest_quote: quote,
        quote_verified: verified,
        disputed: false,
      });
    }
  }

  // An unverified feedback still scopes, but its findings are advisory.
  if (feedbackVerified === false) {
    for (const finding of findings) if (finding.code === 'revision_out_of_scope') finding.severity = 'advisory';
  }
  // The comparison is reused: a dispute matches a finding by EXACT normalised claim text.
  const disputedClaims = new Set(asArray(disputed).map((entry) => normaliseClaim(entry && entry.claim)).filter((claim) => claim !== ''));
  for (const finding of findings) finding.disputed = disputedClaims.has(normaliseClaim(finding.claim));

  return {
    units_before: before.length,
    units_after: after.length,
    kept: diff.counts.kept,
    edited: diff.counts.edited,
    removed: diff.counts.removed,
    added: diff.counts.added,
    moved: diff.counts.moved,
    changes: diff.changes,
    scope_status: scopeOut.status,
    claims_status: claimOut.status,
    feedback_verified: feedbackVerified,
    targets: scopeOut.parsed ? scopeOut.parsed.targets : [],
    global: scopeOut.parsed ? scopeOut.parsed.global : [],
    adds: scopeOut.parsed ? scopeOut.parsed.adds : 0,
    findings,
    notice: revisionNotice(scopeOut.status, claimOut.status),
  };
}

/** The scope pass: one judge call, its reply parsed and quote-verified by lib/revision-judge.js. */
async function judgeScope({ before, feedback, judge }) {
  // No injected seam is not a failure of the caller's request -- it is a pass that did not run.
  if (!judge) return { status: 'judge_unavailable', parsed: null };
  try {
    const reply = await judge.completeWithDeadline(buildScopePrompt({ units: before, feedback }), judge.complete, judge.deadlineMs);
    const parsed = parseScope(reply, before.length, feedback);
    return { status: parsed ? 'ran' : 'judge_unavailable', parsed };
  } catch (error) {
    // REPORT: a judge failure is never a throw out of the runner.
    const timedOut = error && error.code === judge.timeoutCode;
    logCatchOnce(timedOut ? 'revision_scope_timeout' : 'revision_scope_failed', error);
    return { status: timedOut ? 'judge_timeout' : 'judge_unavailable', parsed: null };
  }
}

/** The claim pass: one judge call over the changed units and the three labelled pools. */
async function judgeClaims({ changedUnits, previousDraft, ownerPassages, sourcePassages, count, judge }) {
  // No injected seam is not a failure of the caller's request -- it is a pass that did not run.
  if (!judge) return { status: 'judge_unavailable', parsed: null };
  try {
    const reply = await judge.completeWithDeadline(
      buildClaimPrompt({ changedUnits, previousDraft, ownerPassages, sourcePassages }), judge.complete, judge.deadlineMs,
    );
    const parsed = parseClaims(reply, count);
    return { status: parsed ? 'ran' : 'judge_unavailable', parsed };
  } catch (error) {
    // REPORT: a judge failure is never a throw out of the runner.
    const timedOut = error && error.code === judge.timeoutCode;
    logCatchOnce(timedOut ? 'revision_claim_timeout' : 'revision_claim_failed', error);
    return { status: timedOut ? 'judge_timeout' : 'judge_unavailable', parsed: null };
  }
}

module.exports = {
  runRevisionCheck,
  revisionCheckOn,
  revisionFromDiff,
};
