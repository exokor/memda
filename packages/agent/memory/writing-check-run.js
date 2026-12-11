'use strict';

// The `memda_writing_check` handler. It was MOVED here from memory/writing-pack.js, which is at its
// 1500-line file-size cap: the pack module keeps the pack (`buildVoicePack`) and re-exports this
// handler for its existing callers. The two modules are NOT a require cycle: writing-pack.js requires
// this one and hands it the pack helpers (`usePack`), so nothing here requires ./writing-pack back
// (see the note above `pack`).
//
// A call with no usable `draft` is an ERROR, not a verdict on the empty string. The
// schema marks `draft` required, but `tools/call` does not validate arguments, so 8 of 42 measured
// calls passed the text under the WRONG key (`text`) and were handed a pass/fail
// verdict about nothing. No alias is accepted.
//
// The voice result is built exactly as before, and then -- unless the caller passed
// `evidence: false` -- the draft is compared with what the CALLING SESSION's family read. The
// comparison arrives as an `evidence` block, and when it has a finding or a coverage gap its
// one-paragraph notice is returned as the FIRST key of the result (a client that hands the
// model only `structuredContent` still shows it).

const { callerSessionId } = require('../lib/agent-memory-tools');
const envFlags = require('../lib/env-flags');
// The check builds the same pack, so it waits for the off-thread AI-paste index first
// instead of triggering a synchronous main-thread build (lib/ai-shingle-index.js#ensureAiShingleIndex).
const aiShingleIndex = require('../lib/ai-shingle-index');
const { checkDraft } = require('../lib/writing-check');
const { evidenceNotice, PHASE_MIN_MS } = require('../lib/source-check');
// The deterministic revision diff.
// Pure, no I/O -- it measures what a revision changed unit by unit.
const { diffRevision } = require('../lib/revision-diff');
// The two cycle-free-leaf helpers the structure warnings are measured with. This module
// sits in `memory/`, so it MAY require `./writing-message-read` — `lib/writing-check.js` may not
// (dependency-lint's `shared-memda` ladder lets `packages/agent/lib` reach only `packages/shared/**` and
// `packages/agent/lib/**`). Passed per call as `structureApi` beside the profile (below).
const { structureFeatures, normalizeForm } = require('./writing-message-read');
const {
  runSourceCheck, evidenceForStatus, defaultFetchCorpus,
  // `runEvidencePhase` must ask the enable-flag BEFORE it
  // asks the budget. Imported, not re-derived, so the flag is read in exactly one place (`sourceCheckOn`).
  sourceCheckOn,
  // Reach fix (test-reach-lint largestCycle 59 > 58): the revision runner must NOT require this
  // module's hub cycle back, so the judge seam is read HERE — in a module already inside that cycle —
  // and handed down through `runRevisionCheck`'s deps (see `sharedDeps` in `withEvidence`).
  completeWithDeadline, defaultComplete, JUDGE_DEADLINE_MS, JUDGE_TIMEOUT_CODE,
} = require('./source-check-run');
// The revision judges. `runRevisionCheck` runs the scope and claim passes; it
// and `runSourceCheck` share ONE corpus fetch (memoised in `withEvidence`) and run concurrently.
const { runRevisionCheck, revisionCheckOn, revisionFromDiff } = require('./revision-check-run');
// The ONE renderer of a surface's rule lines, now a cycle-free leaf module
// (moved out of writing-pack.js) so this handler and the pack and the eval read one definition. It is
// required here, not injected: `writing-rules-render.js` requires nothing back, so there is no cycle.
const { renderedWritingRules } = require('./writing-rules-render');

// The pack helpers this handler runs on, INJECTED by memory/writing-pack.js at its load
// time (see the `usePack` call at the bottom of that file). The moved handler needs the one definition
// of the pack builder, the brain door, the pair-store flag, the default exemplar count and the pair
// instruction -- all of which live in writing-pack.js. Requiring ./writing-pack back from here would
// make the two modules a static require cycle, and dependency-lint's cycle ceiling is 0
// (packages/agent/lint/dependency-baseline.json). Laziness is unchanged: `pack` is null until writing-pack.js
// has loaded, and nothing is read from it before a check actually runs.
let pack = null;

/** Called once by memory/writing-pack.js: the pack helpers, so this module never requires it back. */
function usePack(injected) {
  pack = injected;
}

function packHelpers() {
  if (!pack) {
    throw Object.assign(
      new Error('writing-check-run: memory/writing-pack.js has not registered the writing pack'),
      { code: 'writing_pack_unavailable' },
    );
  }
  return pack;
}

// The writing check must fit
// the budget its CALLER has left, not the sum of its own fixed ceilings. The caller's deadline arrives
// as `context.deadlineAt` (the daemon copies the proxy's `x-memda-deadline-at` header there); with
// no deadline the check gets this default budget. Every awaited phase is capped at what is left after
// holding back PHASE_RESERVE_MS for the reply, and a phase with less than PHASE_MIN_MS left is not
// started at all -- its name is recorded in `skipped_phases` instead. Without this, a corpus read
// capped at 30 s and a judge call capped at 45 s kept working for a caller that gave up at 30 s.
//
// The budget is carried as the ABSOLUTE instant `phaseDeadlineAt` (= the caller's deadline minus the
// reply reserve), never as a duration measured here: the evidence phase derives each of its own caps
// from that instant when the phase starts (memory/source-check-run.js#phaseCapMs), so a corpus read
// that spends most of the budget cannot hand a full remaining budget to the judge as well.
const DEFAULT_BUDGET_MS = 25000;
const PHASE_RESERVE_MS = 500;
// PHASE_MIN_MS is the shared floor (lib/source-check.js), beside JUDGE_DEADLINE_MS: this module's
// evidence phase and memory/source-check-run.js's two phases must agree on how little is too little.

/** `MEMDA_WRITING_CHECK_BUDGET=0` restores the old behaviour exactly (no cap, no new keys). */
function writingBudgetOn() {
  return envFlags.boolFlag('MEMDA_WRITING_CHECK_BUDGET', true);
}

/**
 * The caller's budget, resolved ONCE at the top of a check. `null` when the flag is off — then
 * every phase keeps its own ceiling and the result carries neither new key.
 */
function budgetFor(context, startedAt) {
  if (!writingBudgetOn()) return null;
  const deadlineAt = Number(context && context.deadlineAt);
  const hasDeadline = Number.isFinite(deadlineAt) && deadlineAt > 0;
  const until = hasDeadline ? deadlineAt : startedAt + DEFAULT_BUDGET_MS;
  const skipped = [];
  // The instant every phase must be done by, leaving PHASE_RESERVE_MS for the reply. `left()` is the
  // same instant read as a duration AT THE MOMENT it is called; `phaseDeadlineAt` travels as the
  // instant itself, so the evidence phase can re-derive the judge's cap after its corpus read.
  const phaseDeadlineAt = until - PHASE_RESERVE_MS;
  const left = () => phaseDeadlineAt - Date.now();
  return {
    ms: hasDeadline ? Math.max(0, deadlineAt - startedAt) : DEFAULT_BUDGET_MS,
    skipped,
    left,
    phaseDeadlineAt,
    tooLate: () => left() < PHASE_MIN_MS,
  };
}

/**
 * The `dont` rules a note list contributes to the checker — one per ACTIVE stated note with a
 * non-empty `avoid`, `{ kind:'dont', text:<summary>, avoid }`, which is exactly the shape
 * `lib/writing-check.js#ruleViolations` reads (`avoid` phrases are searched in the draft, and the note
 * summary is the rule text a violation names). A note with no phrases contributes nothing.
 */
function ruleDontsOf(notes) {
  const rules = [];
  for (const note of Array.isArray(notes) ? notes : []) {
    const avoid = Array.isArray(note && note.avoid)
      ? note.avoid.filter((phrase) => typeof phrase === 'string' && phrase.length > 0) : [];
    if (!avoid.length) continue;
    rules.push({ kind: 'dont', text: String((note && note.summary) || ''), avoid });
  }
  return rules;
}

/**
 * `memda_writing_check`: build the pack that carries the owner's band/rules/fact budget, then run
 * the deterministic check over the draft. The pack rides back in the result so the caller can see
 * which band the verdict was measured against.
 *
 * The budget the check measures against is the VENUE's own — the pack's fact budget is
 * handed over as it stands, so a document (whose anchors are unbounded, `null`) can never be
 * reported as over budget, and the venue-scoped forbid list travels with the verdict.
 *
 * The per-user register score is appended as a NOTE (`register_score` plus the
 * `register_below_baseline` / `register_score_unavailable` note) and never as a violation, never
 * changing `ok`: the score can be gamed, so it must never become the objective. Gated by
 * `MEMDA_WRITING_PAIRS` like the pairs; with the flag off the result is the earlier one, byte for
 * byte. `deps` is the test seam (`{embed, timeoutMs}`, plus the corpus/judge stubs
 * `{fetchCorpus, complete, deadlineMs}`; the judge seam's own definitions are supplied by this module
 * to `runRevisionCheck` through `sharedDeps`) — the tool arguments never carry it. `context` carries the
 * caller identity the source comparison is scoped to.
 */
async function runWritingCheck(args = {}, deps = {}, context = {}) {
  // A missing, non-string or whitespace-only draft is an error naming the argument.
  if (typeof args.draft !== 'string' || !args.draft.trim()) {
    throw Object.assign(new Error('memda_writing_check needs the text to check in `draft`.'), { code: 'draft_required' });
  }
  // The owner's feedback is only meaningful against a previous draft, so feedback without one
  // is refused the same way a missing draft is.
  const previousDraft = typeof args.previous_draft === 'string' ? args.previous_draft : '';
  const feedback = typeof args.feedback === 'string' ? args.feedback : '';
  if (feedback && !previousDraft) {
    throw Object.assign(
      new Error('memda_writing_check needs `previous_draft` when `feedback` is passed.'),
      { code: 'previous_draft_required' },
    );
  }
  // A dispute the owner (or agent) cannot state in a sentence is not a dispute.
  for (const item of Array.isArray(args.disputed) ? args.disputed : []) {
    if (String(item?.reason ?? '').length < 20) {
      throw Object.assign(
        new Error('A `disputed` entry needs a `reason` of at least 20 characters.'),
        { code: 'dispute_reason_required' },
      );
    }
  }

  // The caller's budget, resolved once here so every phase is measured against the SAME deadline
  // (`budget_ms` is what the caller had when the check started, not what is left at the last phase).
  const startedAt = Date.now();
  const budget = budgetFor(context, startedAt);

  const {
    buildVoicePack, openDb, writingPairsOn, makePrivateQuoteLookup, DEFAULT_K, PAIRS_INSTRUCTION,
    writingRulesOn, ruleSurfaceOf,
  } = packHelpers();

  const genre = String(args.genre || '').trim();
  const surface = String(args.surface || '').trim();
  const venue = args.venue ? String(args.venue) : null;
  // Wait for the first AI-paste index (off-thread, non-blocking) before the pack reads it.
  const indexWait = aiShingleIndex.aiShingleIndexWait(); if (indexWait) await indexWait; // no await when ready
  const pack = buildVoicePack({ genre, surface, venue, k: DEFAULT_K });
  const db = openDb();
  const factBudget = pack.fact_budget || {};
  // With the note store ON a pack rule is a writing NOTE carrying the
  // owner's `avoid` phrases (a stated rule's learned prohibition), so each note with a non-empty
  // `avoid` is handed to the checker in the shape `lib/writing-check.js#ruleViolations` expects
  // (`{ kind:'dont', text, avoid }`) — the owner's own prohibition stays enforced. A note
  // with no `avoid` contributes no rule; a `disputed`/removed note is not in `pack.rules` at all
  // (`selectNoteRules` lists `active` only). Flag off, the stored rule rows are handed over verbatim.
  const checkRules = writingRulesOn() ? ruleDontsOf(pack.rules) : pack.rules;
  const result = checkDraft(String(args.draft ?? ''), {
    genre,
    surface,
    venue,
    band: pack.band,
    rules: checkRules,
    maxAnchors: pack.fact_budget ? factBudget.max_anchors : null,
    forbid: factBudget.forbid || null,
    privateQuoteLookup: makePrivateQuoteLookup(),
    // The structure profile reaches the check only when the surface's serve record
    // allowed it, so the warnings appear only where the profile was served. The leaf
    // helpers travel beside it (see the note at the leaf require above).
    structure: pack.structure || null,
    structureApi: { structureFeatures, normalizeForm },
  });
  const checked = { ...result, band: pack.band, coverage: pack.coverage };
  // The check result CARRIES the rules, as the same rendered lines the
  // pack renders, stated first — this is what makes CTM's send refusal useful (the agent runs the
  // check and reads the rules for the destination). Both keys appear only while the note store is on,
  // so the flag-off result is byte-for-byte the earlier one, and a surface no rule can govern
  // lists NOTHING (`rule_surface: null`) rather than silently widening to a default surface.
  if (writingRulesOn()) {
    checked.rule_surface = ruleSurfaceOf(surface);
    checked.rules = checked.rule_surface ? renderedWritingRules(pack.rules) : [];
  }
  // A first-draft check carries NO `revision` key at all, so every field of a first draft is
  // byte-identical to the earlier JSON. With `previous_draft`, `withEvidence` attaches it --
  // the deterministic diff always, and the two judge passes when `MEMDA_REVISION_CHECK` is on.
  if (!writingPairsOn()) return withEvidence(checked, args, deps, context, budget);

  // LAZY: memory/writing-scorer.js is a leaf, so the pack's own readers never pull the scorer in.
  // The report carries the score note only -- it is kept out of `violations` and out of `ok`.
  const scorer = require('./writing-scorer');
  // The scorer keeps its own ceiling (3,000 ms, or the `deps.timeoutMs` seam) unless the
  // caller's budget leaves less; with PHASE_MIN_MS or less left the phase is not started at all.
  if (budget && budget.tooLate()) {
    budget.skipped.push('register_score', 'rewrite');
  } else {
    const report = await scorer.registerScoreReport({
      text: String(args.draft ?? ''),
      register: pack.register,
      embed: deps.embed,
      timeoutMs: budget ? Math.min(scorerCeilingMs(deps), budget.left()) : deps.timeoutMs,
    });
    checked.register_score = report.register_score;
    if (report.note) checked.notes = [...checked.notes, report.note];
    // A failing check hands back the rewrite material itself -- the owner's own pairs, ranked
    // per low paragraph. The pool is read HERE: writing-pairs.js requires the scorer for the weekly job,
    // so reading the store from writing-scorer.js would close a dependency cycle.
    if (!checked.ok || report.note?.code === 'register_below_baseline') {
      if (budget && budget.tooLate()) {
        budget.skipped.push('rewrite');
      } else {
        const rewrite = await scorer.rewriteMaterial({
          text: String(args.draft ?? ''), register: pack.register, surface, instruction: PAIRS_INSTRUCTION,
          lowParagraphs: report.register_score?.low_paragraphs, violations: result.violations, k: 3,
          embed: deps.embed, pairs: db ? require('./writing-pairs').selectPackPairs(db, pack.register, surface).pairs : [],
        });
        if (rewrite) checked.rewrite = rewrite;
      }
    }
  }
  return withEvidence(checked, args, deps, context, budget);
}

/** The scorer's own ceiling — the `deps.timeoutMs` seam when a test set one, else its constant. */
function scorerCeilingMs(deps) {
  return Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
    ? deps.timeoutMs
    : require('./writing-scorer').SCORER_TIMEOUT_MS;
}

/**
 * Attach the source comparison to a FULLY BUILT voice result. Every existing key keeps its
 * value (the voice verdict `ok` is never changed by evidence); `evidence: false` records the
 * `skipped` status and makes no corpus call; and when the notice is non-empty it becomes the FIRST
 * key of the returned object.
 *
 * `budget` is the caller's remaining allowance (`null` with the flag off). The ABSOLUTE instant
 * `budget.phaseDeadlineAt` travels to runSourceCheck, which derives each of its own caps from it when
 * that phase starts (`Math.min(<its own 30 s / 45 s ceiling>, that instant - now)`); a phase with less
 * than PHASE_MIN_MS left is not started at all, reported as `skipped_budget` and named in
 * `skipped_phases`.
 *
 * When `previous_draft` is set and `MEMDA_REVISION_CHECK` is on, the revision
 * check runs CONCURRENTLY with the source check and the two share exactly ONE corpus fetch (the
 * memoised `fetchCorpus` below carries `owner_turns`/`owner_verify_text`). `evidence: false` makes no
 * corpus call at all, so the revision runs on the previous and feedback pools only. The top-level `ok`
 * is then ANDed with "no undisputed blocking revision finding".
 */
async function withEvidence(checked, args, deps, context, budget) {
  const sessionId = callerSessionId(args, context);
  const draft = String(args.draft ?? '');
  const previousDraft = typeof args.previous_draft === 'string' ? args.previous_draft : '';
  const feedback = typeof args.feedback === 'string' ? args.feedback : '';
  const skipEvidence = args.evidence === false;
  const revisionMode = Boolean(previousDraft) && revisionCheckOn();

  // The evidence phase respects the caller's budget — a phase with under PHASE_MIN_MS left is not
  // started (`skipped_budget`, named in `skipped_phases`), and otherwise the ABSOLUTE instant travels
  // DOWN so runSourceCheck derives each of its own caps from it when the phase starts. `phaseDeps` is
  // the caller's own seam on the plain path, or `sharedDeps` (below) in revision mode.
  const runEvidencePhase = (phaseDeps) => {
    if (skipEvidence) return Promise.resolve(evidenceForStatus('skipped', sessionId));
    // A DISABLED source check is not a phase the budget can skip — it was never going to run — so
    // `off` outranks every budget outcome. This is the same `sourceCheckOn()` predicate runSourceCheck
    // itself branches on, so the flag still has ONE reader; this is an ordering fix, not a second read.
    if (!sourceCheckOn()) return Promise.resolve(evidenceForStatus('off', sessionId));
    if (budget && budget.tooLate()) return Promise.resolve(evidenceForStatus('skipped_budget', sessionId));
    return runSourceCheck({
      draft,
      callerSessionId: sessionId,
      disputed: args.disputed || null,
      phaseDeadlineAt: budget ? budget.phaseDeadlineAt : null,
      deps: phaseDeps,
    });
  };
  // The phase is named whenever it did not run to its own conclusion for budget — whether it was
  // never started or its corpus read was cut by the cap it was handed.
  const nameEvidenceIfSkipped = (evidence) => {
    if (budget && evidence.status === 'skipped_budget') budget.skipped.push('evidence');
  };
  const addBudgetKeys = () => {
    if (!budget) return;
    checked.budget_ms = budget.ms;
    checked.skipped_phases = [...budget.skipped];
  };

  if (!revisionMode) {
    const evidence = await runEvidencePhase(deps);
    nameEvidenceIfSkipped(evidence);
    checked.evidence = evidence;
    // `previous_draft` with the flag off (or a judge-free path) still carries the diff.
    if (previousDraft) checked.revision = revisionFromDiff(diffRevision(previousDraft, draft));
    addBudgetKeys();
    const notice = evidenceNotice(evidence);
    return notice ? { evidence_notice: notice, ...checked } : checked;
  }

  // One corpus read, shared: the FIRST call wins and every later call gets the same promise. No caller
  // session, or `evidence: false`, resolves to null so no fetch leaves the process.
  const canFetch = !skipEvidence && Boolean(sessionId);
  const baseFetch = typeof deps.fetchCorpus === 'function' ? deps.fetchCorpus : defaultFetchCorpus;
  let corpusPromise = null;
  const fetchCorpus = () => {
    if (!canFetch) return Promise.resolve(null);
    if (!corpusPromise) {
      const request = { ctmSessionId: sessionId, draft, budgetChars: deps.budgetChars, ownerTurns: true };
      if (feedback) request.ownerVerifyText = feedback;
      corpusPromise = Promise.resolve().then(() => baseFetch(request));
    }
    return corpusPromise;
  };
  // Reach fix: the judge seam (source-check-run.js's `completeWithDeadline` / `defaultComplete` /
  // deadline / timeout code) travels DOWN through deps, so `revision-check-run.js` needs no require of
  // this module's hub cycle. `deps` is the seam, so a caller-supplied value wins over these defaults;
  // the memoised `fetchCorpus` is always ours. `runSourceCheck` reads only the keys it knows from here.
  const sharedDeps = {
    completeWithDeadline, defaultComplete, judgeDeadlineMs: JUDGE_DEADLINE_MS, judgeTimeoutCode: JUDGE_TIMEOUT_CODE,
    ...deps,
    fetchCorpus,
  };

  const [evidence, revision] = await Promise.all([
    runEvidencePhase(sharedDeps),
    runRevisionCheck({ draft, previousDraft, feedback, disputed: args.disputed || null, deps: sharedDeps }),
  ]);
  nameEvidenceIfSkipped(evidence);
  checked.evidence = evidence;
  checked.revision = revision;
  // A blocking revision finding the caller did not dispute holds the whole check.
  if (revision.findings.some((finding) => finding.severity === 'blocking' && !finding.disputed)) checked.ok = false;
  addBudgetKeys();
  const notice = evidenceNotice(evidence);
  return notice ? { evidence_notice: notice, ...checked } : checked;
}

module.exports = { runWritingCheck, usePack };
