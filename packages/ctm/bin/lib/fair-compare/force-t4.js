'use strict';

// fair-compare (test-only harness): FORCE the takeover on a DL lane.
//
// WHY: the fresh-takeover worker is the thing fair-compare wants to
// measure live, but the fresh-takeover escalation (lib/program/escalation.js#escalationTrigger) only
// fires when the two NEWEST settled final reviews of a lane are BOTH `state:'done'` +
// `verdict:'request_changes'` — so a run has to spend two real `request_changes` review rounds before
// the takeover happens. This module writes ONE phantom `request_changes` row into the DEV instance's
// own `lane_final_reviews` BEFORE the lane's first real review, so a single real `request_changes`
// round trips the escalation (the newest real row plus the phantom). It is a HARNESS-ONLY seed:
// nothing under `lib/` changes, and the row is marked so the report can exclude it.
//
// IT IS STAMPED AT LANE CREATION, NOT AT H1 — this is load-bearing:
//   * the runner seeds ONCE, immediately after `driver.createLane` returns and the ticket id is known,
//     BEFORE it waits for the lane's first draft. Seeding later (after `ready`/H1) RACES the lead's own
//     review request: the lead requests its final review as soon as it is done, and H1 detection can land
//     after that row exists — the seed would then refuse (`force_t4_real_review_exists`) and waste the run.
//   * at lane creation no review head exists yet, so the phantom is stamped at the lane's BASE commit
//     (`task.base` resolved in the clone, else the clone HEAD — the same commit). That is safe: a review
//     needs a NON-EMPTY diff against the base, so a review's head can never EQUAL the base.
//   * the observation-timed caller may still pass `reviewHead`, and then the ANCESTOR rule below applies.
//
// THE ROW'S HEAD IS *NOT* A REVIEW HEAD — this is load-bearing:
//   * `head` = the lane's base commit (lane-start mode), or an ANCESTOR of the lane's review head (the
//     lane's merge base, or `HEAD^` as a fallback) in review-head mode — NEVER a review head itself.
//     `openReviewSlot` reads `readDoneFinalReviewForHead(head, slot)` FIRST and REUSES a `done` row at the
//     SAME head — so a seed at a review head would BE that lane's first correction (no reviewer
//     launched, the seed's empty findings ledger handed back as the verdict). A different head keeps the
//     phantom distinct, so the first real review is NOT reused: a real reviewer launches, and its own
//     `request_changes` sits on top of the seed.
//   * `round` = 1 (the phantom's own round — the baseline review of the base/merge base). The product's
//     round formula is `1 + settled rows at a DIFFERENT head`, so the phantom shifts the real numbering by
//     +1: the first real round is 2. `seedForcedRequestChanges` documents this; see its note.
//   * `state:'done'`, `verdict:'request_changes'`, zero findings, NO reviewer worker (so the first real
//     review picks `fresh` — there is no worker to resume).
//   * `reviewer_reason` = {@link FORCED_T4_MARKER} — the marker the report keys exclusion on.
//   * `requested_at`/`settled_at` strictly EARLIER than any real review (a 60 s back-dated buffer).
//
// It is IDEMPOTENT (a second call for the same ticket inserts nothing) and REFUSES (throws a typed
// error) when the ticket already carries any real review row — seeding after the first real review
// would break the "older than every real row" rule. It also REFUSES a `head` equal to a GIVEN review
// head (`force_t4_seed_head_is_review_head`): that is the defect this module exists to avoid.

const { DatabaseSync } = require('node:sqlite');

/** The free-text marker written into the phantom row's `reviewer_reason` (and its `id`). */
const FORCED_T4_MARKER = 'fair-compare-forced-t4';
/** How far BEFORE "now" the phantom row is stamped, so it predates every real review of the ticket. */
const SEED_BACKDATE_MS = 60_000;
/** A full 40-hex commit id (the shape the door's own `HEAD_RE` accepts). */
const HEAD_RE = /^[0-9a-f]{40}$/;

/** A typed refusal (a `code` the caller reports rather than a bare message). */
function refuse(code, detail) {
  const error = new Error(`${code}: ${String(detail)}`.slice(0, 400));
  error.code = code;
  error.detail = String(detail);
  return error;
}

/** ms since epoch from an injected `now` (a fn, a Date, an ISO string, or a number), else the wall clock. */
function msOf(now) {
  const value = typeof now === 'function' ? now() : (now === undefined ? Date.now() : now);
  if (value instanceof Date) return value.getTime();
  const n = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(n) ? n : Date.now();
}

/** Whether `table` exists on the caller's handle (a bare test handle may not have run the boot ladder). */
function tableExists(db, table) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  } catch {
    return false; // expected: an unreadable handle reads as "no table" (the caller refuses clearly)
  }
}

/** The deterministic id of a ticket's phantom row. */
function seedIdFor(ticketId) {
  return `${FORCED_T4_MARKER}:${String(ticketId)}`;
}

/** Is this raw `lane_final_reviews` row one of our phantom seeds? (its reason or its id carries the marker) */
function isForcedRow(row) {
  if (!row) return false;
  return String(row.reviewer_reason == null ? '' : row.reviewer_reason) === FORCED_T4_MARKER
    || String(row.id == null ? '' : row.id).startsWith(`${FORCED_T4_MARKER}:`);
}

/**
 * Insert ONE phantom settled `request_changes` final review for `ticketId`, stamped at an ANCESTOR head
 * that is NOT the review head, so the newest real `request_changes` round trips the product's takeover detector.
 *
 * THE `head` MUST DIFFER FROM THE REVIEW HEAD — WHENEVER ONE IS KNOWN. `openReviewSlot` calls
 * `readDoneFinalReviewForHead(head, slot)` FIRST and REUSES a settled `done` row at the same head — no
 * reviewer launched. A seed at a review head would therefore BE that lane's first correction (its empty
 * findings ledger handed back as the verdict), which is exactly the defect this module avoids. So when the
 * caller DOES know the review head (`reviewHead`, the observation-timed mode) the seed refuses it outright.
 *
 * `reviewHead` IS OPTIONAL, and the LANE-START caller omits it. The runner seeds IMMEDIATELY after
 * `createLane`, before the lane has produced its first draft, so no review head exists yet — and the seed
 * is then stamped at the lane's BASE commit. That is safe BY CONSTRUCTION, and here is why: a final review
 * only exists for a NON-EMPTY diff against the base (`openReviewSlot` reviews the lane's head, and a lane
 * with no change reports no head at all), so a review's head can never EQUAL the base commit. Its
 * same-head reuse therefore cannot match the phantom, whatever the lane does afterwards.
 *
 * TIMING IS THE POINT. Seeding after `ready`/H1 is UNSAFE: the lead requests its own final review as soon
 * as it is done, and H1 detection can land after that request — the seed would then answer
 * `force_t4_real_review_exists` and the run would be wasted. Seeding at lane creation is strictly earlier
 * than every real row of the lane, which is the precondition the refusal below enforces.
 *
 * THE `round` VALUE — 1. The product computes a round as
 * `1 + slotRows.filter((row) => row.state !== 'requested' && row.head !== head).length`
 * (`lib/lane-review/final-review.js#openReviewSlot`). Because this seed is stamped at a head DIFFERENT from
 * the reviewed head, it IS counted: the first real round becomes **2**, not 1. That +1 offset is the
 * documented consequence of the ancestor/base head — see `replay-report.js`, which reports `roundOffset: 1`.
 * The phantom's own `round` is 1 (it is the baseline review of the base); that reuse does not
 * apply, since the phantom's head never equals a later review head.
 *
 * @param {{db:object, ticketId:string, head:string, reviewHead?:string, now?:Function|Date|string|number}} args
 *   `db` is an ALREADY-OPEN handle on the DEV instance's core.db (the caller owns/opens/closes it);
 *   `reviewHead` is the lane's review head, WHEN ONE IS KNOWN (the observation-timed mode). Omit it from
 *   the lane-start path — see above for why the base head is then safe.
 * @returns {{seeded:boolean, reviewId?:string, reason?:string}} `{seeded:true, reviewId}` on insert;
 *   `{seeded:false, reason:'already_seeded', reviewId}` on a repeat call.
 * @throws {Error} `force_t4_no_db` / `force_t4_no_ticket` / `force_t4_no_head`
 *   / `force_t4_seed_head_is_review_head` (the seed head equals the given review head) / `force_t4_no_table` /
 *   `force_t4_real_review_exists` (a real review row already exists -> seeding would break the order rule).
 */
function seedForcedRequestChanges({ db, ticketId, head, reviewHead, now } = {}) {
  if (!db || typeof db.prepare !== 'function') throw refuse('force_t4_no_db', 'a database handle is required');
  const ticket = String(ticketId == null ? '' : ticketId).trim();
  if (!ticket) throw refuse('force_t4_no_ticket', 'a ticket id is required');
  const seedHead = String(head == null ? '' : head).trim();
  if (!seedHead) throw refuse('force_t4_no_head', 'the seed head is required');
  const review = String(reviewHead == null ? '' : reviewHead).trim();
  // THE DEFECT GUARD (review-head mode only): a seed at the review head would be REUSED and no
  // reviewer would launch. Absent a review head the caller is the lane-start path, where the same-head
  // collision is impossible (a review's head cannot equal the base — see the note above).
  if (review && seedHead === review) {
    throw refuse('force_t4_seed_head_is_review_head',
      `the seed head must not equal the review head (${review}); stamp it at the lane merge base`);
  }
  if (!tableExists(db, 'lane_final_reviews')) throw refuse('force_t4_no_table', 'lane_final_reviews is absent');

  const rows = db.prepare('SELECT id, reviewer_reason FROM lane_final_reviews WHERE ticket_id = ?').all(ticket);
  // Idempotence FIRST: a phantom row already present means this ticket was already seeded — insert nothing.
  const existing = rows.find((row) => isForcedRow(row));
  if (existing) return { seeded: false, reason: 'already_seeded', reviewId: String(existing.id) };
  // Refuse when a REAL review row already exists: the phantom must be OLDER than every real row, and that
  // is only true before the first real review opens.
  if (rows.length) {
    throw refuse('force_t4_real_review_exists',
      `ticket ${ticket} already has ${rows.length} review row(s); the seed must precede the first real review`);
  }

  const nowMs = msOf(now);
  const requestedAt = new Date(nowMs - SEED_BACKDATE_MS).toISOString();
  const settledAt = new Date(nowMs - Math.floor(SEED_BACKDATE_MS / 2)).toISOString();
  const id = seedIdFor(ticket);
  // `head`, `merge_base` and `patch_id` all name the SAME seed commit — a consistent row for that commit.
  db.prepare(
    `INSERT INTO lane_final_reviews
       (id, ticket_id, round, head, merge_base, patch_id, lead_model, worker_ctm_session_id, worker_generation,
        reviewer_mode, reviewer_reason, reviewer_model, reviewer_route, state, verdict, confidence,
        findings_count, invalid_reason, escalated_trigger, requested_at, settled_at)
     VALUES (?, ?, 1, ?, ?, ?, '', NULL, NULL, NULL, ?, '', '', 'done', 'request_changes', NULL, 0, NULL, NULL, ?, ?)`,
  ).run(id, ticket, seedHead, seedHead, seedHead, FORCED_T4_MARKER, requestedAt, settledAt);
  return { seeded: true, reviewId: id };
}

/** The DEV instance's own core.db path, from the runner's deps (never a primary path). */
function devCoreDbPathOf(deps = {}) {
  if (deps.coreDbPath) return String(deps.coreDbPath);
  if (deps.driver && deps.driver.coreDbPath) return String(deps.driver.coreDbPath);
  return '';
}

/**
 * Resolve the SEED head: a 40-hex commit in `clone`, never a review head (see `seedForcedRequestChanges`).
 * Two modes, selected by whether a review head is known:
 *
 *  * LANE-START mode (`reviewHead` ABSENT — the runner's `--force-t4` call site, right after `createLane`):
 *    the lane's BASE commit — `task.base` resolved in the clone (`git rev-parse <base>`), else the clone's
 *    own HEAD (`git rev-parse HEAD`), which IS that same commit (the clone is created at the base). No
 *    review head exists yet, and a review's head can never equal the base (a review needs a non-empty
 *    diff), so the phantom can never be reused. NB: resolve the BASE, never `branch` — the lane branch's
 *    tip moves as the lead drafts, so it is not the base.
 *  * REVIEW-HEAD mode (`reviewHead` given — the observation-timed caller): a real ANCESTOR of the review
 *    head — the lane's merge base (`git merge-base <base> <branch>`) when reachable, else the review
 *    head's first parent (`git rev-parse <branch>^`). Never the review head itself.
 *
 * @param {{deps:object, clone:string, branch?:string, base?:string, reviewHead?:string}} args
 * @returns {Promise<string>} a 40-hex commit id, or '' when no suitable commit could be resolved.
 */
async function resolveSeedHead({ deps = {}, clone, branch, base, reviewHead } = {}) {
  const git = deps.git;
  if (typeof git !== 'function' || !clone) return '';
  const review = String(reviewHead == null ? '' : reviewHead).trim();
  const ref = branch || 'HEAD';
  const candidates = review
    ? (base ? [['merge-base', String(base), ref]] : []).concat([['rev-parse', `${ref}^`]])
    : (base ? [['rev-parse', String(base)]] : []).concat([['rev-parse', 'HEAD']]);
  for (const args of candidates) {
    try {
      const out = String(await git(args, { cwd: clone })).trim();
      if (HEAD_RE.test(out) && out !== review) return out;
    } catch {
      // expected: an unresolvable base/first-parent/HEAD falls through to the next candidate
    }
  }
  return '';
}

/**
 * The runner's call site for the force-t4 seed. A no-op unless the run asked for it (`enabled`); the
 * caller gates on the flag. It resolves the DEV instance's core.db from the runner's deps (the dev
 * driver exposes `coreDbPath`) and NEVER a primary path, computes the SEED head, opens the db, seeds
 * ONCE, and closes it.
 *
 * CALL IT AT LANE CREATION (the runner passes `base: task.base` and NO `reviewHead`): that is the only
 * instant guaranteed earlier than every real row of the lane, so the phantom cannot trip the
 * `force_t4_real_review_exists` refusal. An observation-timed caller may still pass `reviewHead` and gets
 * the ancestor rule.
 *
 * `deps.forceT4Seeder` is the test seam: when present it replaces the dev-db open entirely (so a focused
 * test can SPY on the call without a real dev instance). Every failure is returned as
 * `{seeded:false, reason}` — the run records it and continues rather than dying.
 *
 * @param {{deps:object, ticketId:string, reviewHead?:string, clone?:string, branch?:string, base?:string,
 *   enabled?:boolean, now?:Function}} args
 * @returns {Promise<{seeded:boolean, reviewId?:string, reason?:string}|null>} null when not enabled.
 */
async function runForceT4Seed({ deps = {}, ticketId, reviewHead, clone, branch, base, enabled = true, now } = {}) {
  if (!enabled) return null;
  // The test seam (a spy): the caller supplies the whole seeding behaviour.
  if (typeof deps.forceT4Seeder === 'function') return deps.forceT4Seeder({ ticketId, reviewHead, clone, branch, base });
  const coreDbPath = devCoreDbPathOf(deps);
  if (!coreDbPath) return { seeded: false, reason: 'no_dev_db' };
  const head = await resolveSeedHead({ deps, clone, branch, base, reviewHead });
  if (!head) return { seeded: false, reason: 'no_seed_head' };
  let db = null;
  try {
    db = new DatabaseSync(coreDbPath);
    try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* expected: an engine without the pragma still works */ }
    return seedForcedRequestChanges({ db, ticketId, head, reviewHead, now: now || deps.clock });
  } catch (error) {
    return { seeded: false, reason: String((error && error.code) || (error && error.message) || error) };
  } finally {
    if (db) { try { db.close(); } catch { /* expected: a failed close is not the seed result */ } }
  }
}

module.exports = {
  FORCED_T4_MARKER,
  FORCED_T4_MARKER_ID_PREFIX: `${FORCED_T4_MARKER}:`,
  SEED_BACKDATE_MS,
  seedForcedRequestChanges,
  runForceT4Seed,
  resolveSeedHead,
  seedIdFor,
  isForcedRow,
};
