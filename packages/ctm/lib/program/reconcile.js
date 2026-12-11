'use strict';

// The
// reconciler — the half of the adopt saga and of the claim that survives a lost answer, a sleeping
// laptop and a rename that happened while nobody was listening.
//
// VERBATIM (every rule below is one clause of it): "Reconciler, every 60 s on each machine (on the
// existing watchdog tick), digest-then-diff
// * Home: each `joining` lane older than 120 s is re-sent `program.join` with the SAME `delivery_id`.
// After 10 failed attempts across at least 30 min, it compensates to `join_failed`.
//   * Member: for each home with claims, it sends `program.claims_digest` {home, entries:[{ticket_id,
//     member_revision}]} with a TL as caller. The home answers per ticket: `active` + newer fields
//     (label, charter repos, lane slug) when its revision is higher; `ended`; or `unknown`.
//   * The member drops claims answered `ended`/`unknown`. It keeps all claims while the home is
//     unreachable."
//
// EVERY FAILURE BRANCH HERE HAS THIS SHAPE: "Unreachable is unknown, not gone… No lane ends and no
// claim drops because a machine is down." An unreachable machine therefore leaves the lane `joining`
// (until the compensation window) and leaves every claim untouched — it NEVER compensates and never
// drops on silence.
//
// NO NEW COLUMNS. the attempt history lives where the announcement already lives: the lane's
// `program.join` outbox row, whose `attempt_count` this module owns ('s drain deliberately does not
// count a join row — see lib/program/events.js#deferEvents) and whose `created_at_ms` is the first
// attempt's time. The `delivery_id` is NOT stored: it is `<self instanceId>:join:<outbox row id>`
// exactly as lib/program/program-ops.js#adoptOnMemberMachine minted it, so re-deriving it here can
// never mint a second one.
//
// WHY THE LABEL DRIFT IS DETECTED ON THE DIGEST. `member_revision` is
// bumped "when label/charter repos/slug/ended change". Three of those four are lane writes this
// repository already routes through the program store; the fourth — the program LABEL — is a session
// title, written by the
// session-rename door, which is not a program write at all. Rather than add a second writer to that
// door, the HOME diffs the fields the member reports in its digest against the fields that are true
// NOW, and bumps the revision in the same round trip that discovers the drift (see
// lib/program/peer-handlers.js#claimsDigestHandler). The member's own claim row is the durable record
// of what it was last told, so nothing extra has to be stored and a restart cannot lose the drift.

const { programPoolEnabled } = require('./pool-flag');
// The ONE function that turns a box's launch receipt into home writes
// shared with the inline path, so a lost answer and a live one can never apply differently.
const { applyLaunchReceipt, LAUNCH_RESEND_AFTER_MS, REMOTE_LAUNCH_DEADLINE_MS } = require('./lane-create-remote');
// The owner-facing label of the machine a launch was re-sent to, so a
// refusal message carries a NAME and never the raw instance id. This module already reaches
// lib/machine-owner-label.js transitively, so the require adds no new hub (tools/test-reach-lint.js).
const { ownerNameOf } = require('../machine-owner-label');

/** The four numbers, in one frozen block. */
const RECONCILE = Object.freeze({
  joinResendAfterMs: 2 * 60_000,     // A `joining` lane older than 120 s is re-sent
  joinMaxAttempts: 10,               // "after 10 failed attempts…"
  joinTimeoutMs: 30 * 60_000,        // "…across at least 30 min, it compensates"
  inboxRetentionMs: 30 * 24 * 60 * 60_000, // "rows older than 30 days are deleted"
  inboxPruneLimit: 500,              // one bounded DELETE per tick (never an unbounded sweep)
  // A `dispatched` lane's `program.lane_launch` row is re-sent on the SAME backoff as a
  // join — the box is idempotent by `delivery_id`, so a resend is free until the window closes.
  launchResendAfterMs: LAUNCH_RESEND_AFTER_MS,
  launchMaxAttempts: 10,
  launchTimeoutMs: 30 * 60_000,
  launchDeadlineMs: REMOTE_LAUNCH_DEADLINE_MS,
  // After the saga is over the announcement row is a dead letter: the lane is `join_failed`, so nothing
  // re-sends it, and the drain must stop cycling it (its claim query reads `next_retry_at_ms`). A year
  // is "never, in this deployment" without inventing a 'dead' event state the CHECK list does not have.
  parkedRetryMs: 365 * 24 * 60 * 60_000,
  // A buffered report forward is re-sent on the same 2-minute backoff as a join/launch. The
  // home's inbox dedupes by the STORED delivery_id, so an already-landed report is answered, not appended.
  forwardResendAfterMs: 2 * 60_000,
  // One bounded chunk per tick, so a long-neglected buffer drains without a single unbounded pass.
  forwardDrainLimit: 20,
});

/** A JSON column read that degrades to null (the store-read.js rule: a hand-edited row is not a crash). */
function safeJson(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null; // expected: a corrupt payload column is "no payload", never a throw
  }
}

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function toIso(ms) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/** The member's `charter_repos_json` as the array the digest reports (strings, deduped, in order). */
function reposOf(raw) {
  const parsed = safeJson(raw);
  const list = Array.isArray(parsed) ? parsed : [];
  const out = [];
  for (const entry of list) {
    const root = typeof entry === 'string' ? entry.trim() : '';
    if (root && !out.includes(root)) out.push(root);
  }
  return out;
}

/**
 * The home's per-ticket answers, keyed by ticket id. The home MAY answer with a bare array (the shape
 * describes) or `{answers:[…]}`; anything else is "no answer", which the member reads as
 * "keep the claim".
 */
function answersByTicket(result) {
  const raw = Array.isArray(result) ? result : (result && Array.isArray(result.answers) ? result.answers : []);
  const map = new Map();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const ticketId = String(entry.ticket_id == null ? '' : entry.ticket_id).trim();
    if (ticketId) map.set(ticketId, entry);
  }
  return map;
}

/**
 * Build the reconciler over injected deps. Like the watchdog it rides on, this module performs no I/O
 * of its own: the handle, the ONE owner mutation, the transport and the clock are all injected, so the
 * tests drive both directions of the saga in-process with a fake clock and no port.
 *
 * @param {object} deps
 * @param {object|Function} deps.db a handle (or getter) holding the program tables
 * @param {Function} deps.mutate the program store's single owner mutation: `mutate(op, args)`
 * @param {Function} [deps.sendToMachine] `(req) => Promise<{ok:true,result}|{ok:false,code,retryable}>`
 * (lib/program/peer-transport.js#sendToMachine with the box lane); the real one when absent
 * @param {Function|string} [deps.selfInstanceId] this machine's pool instance id (a peer is its
 * instanceId). Absent → '' — the delivery id is still unique through its random tail (`:join:<row>`)
 * @param {Function} [deps.now] => Date|epoch ms
 * @param {Function} [deps.poolEnabled] the flag reader (defaults to lib/program/pool-flag.js)
 */
function createReconciler(deps = {}) {
  if (typeof deps.mutate !== 'function') throw new TypeError('program/reconcile: deps.mutate is required');
  if (deps.db === undefined || deps.db === null) throw new TypeError('program/reconcile: deps.db is required');
  const mutate = deps.mutate;
  const poolEnabled = typeof deps.poolEnabled === 'function' ? deps.poolEnabled : programPoolEnabled;

  function handle() {
    try {
      return typeof deps.db === 'function' ? deps.db() : deps.db;
    } catch {
      return null; // expected: a handle that cannot be resolved is "no program tables", never a throw
    }
  }

  function now() {
    if (typeof deps.now !== 'function') return Date.now();
    const value = deps.now();
    if (value instanceof Date) return value.getTime();
    return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
  }

  function self() {
    try {
      if (typeof deps.selfInstanceId === 'function') return String(deps.selfInstanceId() || '');
      if (typeof deps.selfInstanceId === 'string') return deps.selfInstanceId;
    } catch {
      return ''; // REPORT: no identity yet -> '' (the id stays unique through the outbox row number)
    }
    return '';
  }

  /** The transport, defaulting to the production bundle's own send so a
   * reconciler send and an adopt send can never drift apart. */
  async function send(req) {
    if (typeof deps.sendToMachine === 'function') return deps.sendToMachine(req);
    return require('./peer-handlers').productionPeerDeps().sendToMachine(req);
  }

  /** The program's EM session — step 3 sends the join "with the EM as caller", and the hub's
   * check needs a session of the CALLING machine, i.e. the EM, who runs on the home. */
  function emSessionIdOf(db, programId) {
    try {
      const row = db.prepare('SELECT em_ctm_session_id FROM programs WHERE id = ?').get(String(programId));
      return row ? String(row.em_ctm_session_id || '') : '';
    } catch {
      return ''; // expected: no programs table -> '' (the frame is still addressed to a named machine)
    }
  }

  /** The lane's announcement row — the home's ONE durable record of this lane's join. */
  function joinEventFor(db, lane) {
    try {
      return db.prepare(`SELECT id, payload_json, attempt_count, next_retry_at_ms, created_at_ms FROM program_events
          WHERE kind = 'program.join' AND program_id = ? AND target_ctm_session_id = ?
          ORDER BY id ASC LIMIT 1`).get(String(lane.program_id), String(lane.ctm_session_id)) || null;
    } catch {
      return null; // expected: no program_events table -> nothing to re-send
    }
  }

  /** The whole saga for ONE `joining` lane: re-send, or settle it. */
  async function reconcileJoiningLane(db, lane, at, summary) {
    const ticketId = String(lane.ticket_id);
    const machineId = String(lane.machine_id == null ? '' : lane.machine_id);
    // A lane with no machine on it never joins over the wire.
    if (!machineId) return;
    const event = joinEventFor(db, lane);
    // No announcement row: there is no delivery id to re-use, and minting one here would be exactly the
    // second id forbids. The adopt writes the row in the same transaction as the lane, so this is
    // only reachable on a hand-edited database.
    if (!event) return;
    const firstMs = toInt(event.created_at_ms, at);
    if (at - firstMs < RECONCILE.joinResendAfterMs) return; // the adopt's own send is still open
    // the window: 10 failed attempts AND at least 30 min of silence. Both are required — a fast loop
    // of ten deadline-expiries must not end a saga 20 min old. It is evaluated BEFORE this row's own
    // retry clock, because the window closes on the wall clock, not on the backoff: the tenth attempt
    // lands at 20 min and schedules the eleventh tick for 22 min, so a sibling check that waited for
    // `next_retry_at_ms` would leave the lane `joining` up to two minutes past the own deadline.
    const attempts = toInt(event.attempt_count, 0);
    if (attempts >= RECONCILE.joinMaxAttempts && at - firstMs >= RECONCILE.joinTimeoutMs) {
      await compensate(ticketId, 'join_timeout', at, event, summary);
      summary.timedOut += 1;
      return;
    }
    const nextAt = toInt(event.next_retry_at_ms, 0);
    if (nextAt && at < nextAt) return;                     // this row's own retry clock
    const payload = safeJson(event.payload_json) || {};
    const peer = await send({
      machineInstanceId: machineId,
      callerSessionId: emSessionIdOf(db, lane.program_id),
      op: 'program.join',
      args: {
        delivery_id: `${self()}:join:${event.id}`,
        program_id: String(lane.program_id),
        ticket_id: ticketId,
        target: String(lane.ctm_session_id),
        lane_slug: String(payload.lane_slug || lane.slug || ''),
        label: String(payload.label == null ? '' : payload.label),
        charter_repos: Array.isArray(payload.charter_repos) ? payload.charter_repos.map((repo) => String(repo)) : [],
        brief_text: String(payload.brief_text == null ? '' : payload.brief_text),
        home_instance_id: self(),
        member_revision: toInt(lane.member_revision, 1),
      },
    });
    summary.resent += 1;

    // step 4: the member's claim is the membership — the saga's success end.
    if (peer && peer.ok === true && peer.result && peer.result.joined === true) {
      await mutate('programLaneJoinState', { ticketId, joinState: 'active', updatedAt: toIso(at) });
      await mutate('programEventSettle', { id: String(event.id), state: 'delivered', nowMs: at });
      summary.activated += 1;
      return;
    }
    // The member answered no. A refusal is terminal — resending the same request changes nothing.
    if (peer && peer.ok === true) {
      await compensate(ticketId, String((peer.result && peer.result.code) || 'op_failed'), at, event, summary);
      summary.refused += 1;
      return;
    }
    const code = String((peer && peer.code) || 'op_failed');
    if (peer && peer.retryable === false) {
      // The transport's own doctrine (lib/program/peer-transport.js): a request-shaped refusal
      // (`peer_without_program_pool`, `caller_not_verified`, `args_too_large`) is not worth a resend.
      await compensate(ticketId, code, at, event, summary);
      summary.refused += 1;
      return;
    }
    // Count the attempt ON the announcement row ("attempts/first-attempt time live on the outbox
    // row") and move its own retry clock forward.
    await mutate('programEventSettle', {
      id: String(event.id),
      state: 'pending',
      nextRetryAtMs: at + RECONCILE.joinResendAfterMs,
      lastError: code,
      nowMs: at,
    });
  }

  /** The compensating half, then park the announcement row so the drain stops cycling a dead saga. */
  async function compensate(ticketId, code, at, event, _summary) {
    await mutate('programAdoptCompensate', { ticketId, code, updatedAt: toIso(at) });
    await mutate('programEventReleaseLease', { id: String(event.id), nextRetryAtMs: at + RECONCILE.parkedRetryMs });
  }

  // --- the LAUNCH saga ---------------------------------------------------
  //
  // A `program.lane_launch` outstanding row is the home's durable record that a box was asked to create
  // a lane and has not confirmed. There are exactly three ends, and NONE of them is "the box is quiet"
  // * the box answers `launched` -> the receipt is applied (row, binding, member, outbox) and the
  // row settles `delivered`
  //   * the box answers a refusal   -> the home lane is ENDED with that code (a stored answer is
  //     terminal: resending changes nothing) and the row settles `delivered`;
  // * nobody answers for 10 attempts across 30 min -> the lane is NOT ended. Its
  // `placement_json.remote.state` becomes `unknown` and the row parks, because "unreachable is
  // unknown, not gone" — a box that comes back is the watchdog's business, not a silent end.
  //
  // The `delivery_id` is the one the home already wrote into the payload (`'launch:' + ticket_id`), so
  // the resend is byte-for-byte the first request and the box answers its STORED receipt.

  /** The lane's outstanding launch rows. */
  function launchEvents(db) {
    try {
      return db.prepare(`SELECT id, program_id, target_ctm_session_id, payload_json, attempt_count, next_retry_at_ms, created_at_ms
          FROM program_events WHERE kind = 'program.lane_launch' AND state = 'pending' ORDER BY id ASC`).all();
    } catch {
      return []; // expected: no program_events table -> nothing to re-send
    }
  }

  /** The remote block the lane row already carries (for its machine name and its own state). */
  function remoteOf(db, ticketId) {
    try {
      const row = db.prepare('SELECT placement_json FROM program_lanes WHERE ticket_id = ?').get(String(ticketId));
      return row ? (safeJson(row.placement_json) || {}) : {};
    } catch {
      return {}; // expected: no program_lanes -> no remote block to read
    }
  }

  /** The end: the box is UNKNOWN — record it on the row, never end the lane. */
  async function markRemoteUnknown(db, ticketId, at) {
    const placement = remoteOf(db, ticketId);
    if (!placement || typeof placement !== 'object') return;
    const remote = { ...(placement.remote || {}), state: 'unknown', last_error: 'launch_timeout', last_contact_at: toIso(at) };
    await mutate('programLaneUpdate', { ticketId, placementJson: JSON.stringify({ ...placement, remote }), updatedAt: toIso(at) });
  }

  /** The whole saga for ONE outstanding launch row: re-send, then apply the receipt (or park). */
  async function reconcileLaunchRow(db, event, at, summary) {
    const machineId = String(event.target_ctm_session_id == null ? '' : event.target_ctm_session_id);
    const payload = safeJson(event.payload_json) || {};
    const ticketId = String(payload.ticket_id == null ? '' : payload.ticket_id);
    if (!machineId || !ticketId) return;
    const firstMs = toInt(event.created_at_ms, at);
    const attempts = toInt(event.attempt_count, 0);
    if (attempts >= RECONCILE.launchMaxAttempts && at - firstMs >= RECONCILE.launchTimeoutMs) {
      await markRemoteUnknown(db, ticketId, at);
      await mutate('programEventSettle', {
        id: String(event.id), state: 'target_gone', nextRetryAtMs: at + RECONCILE.parkedRetryMs, lastError: 'launch_timeout', nowMs: at,
      });
      summary.unknown += 1;
      return;
    }
    const nextAt = toInt(event.next_retry_at_ms, 0);
    if (nextAt && at < nextAt) return; // this row's own retry clock
    summary.lanes += 1;
    const peer = await send({
      machineInstanceId: machineId,
      callerSessionId: emSessionIdOf(db, String(payload.program_id || event.program_id || '')),
      op: 'program.lane_launch',
      args: payload,
      deadlineMs: RECONCILE.launchDeadlineMs,
    });
    summary.resent += 1;
    try {
      const outcome = await applyLaunchReceipt({
        db, mutate, now: () => at, ticketId, machineId, eventId: event.id,
        programId: String(payload.program_id || event.program_id || ''),
        machineName: ownerNameOf({ machine_name: (remoteOf(db, ticketId).remote || {}).machine_name, instanceId: machineId }),
        peer,
      });
      if (outcome.state === 'launched') summary.launched += 1;
      else summary.pending += 1;
    } catch (error) {
      // A STORED refusal: the lane was ended with the box's own code inside `applyLaunchReceipt`.
      summary.refused += 1;
      void error;
    }
  }

  /**
   * Every outstanding remote launch is re-sent with the SAME `delivery_id` and
   * its receipt applied exactly as the inline path applies it.
   * @returns {Promise<{lanes:number, resent:number, launched:number, refused:number, pending:number, unknown:number}>}
   */
  async function reconcileLaunch() {
    const summary = { lanes: 0, resent: 0, launched: 0, refused: 0, pending: 0, unknown: 0 };
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return summary;
    const at = now();
    for (const event of launchEvents(db)) {
      try {
        await reconcileLaunchRow(db, event, at, summary);
      } catch (error) {
        // REPORT: one lane's failed write must not cost the others their tick; the fact is
        // level-triggered, so the next tick re-derives it.
        console.error('[program-reconcile] launch lane failed:', (error && error.message) || error);
      }
    }
    return summary;
  }

  /**
   * home side: every `joining` lane older than the resend window is re-sent its join with the
   * SAME delivery id; the saga ends `active` (the member joined), `join_failed` (the member refused, or
   * the window closed) — never on silence alone before the window.
   * @returns {Promise<{lanes:number, resent:number, activated:number, refused:number, timedOut:number}>}
   */
  async function reconcileHome() {
    const summary = { lanes: 0, resent: 0, activated: 0, refused: 0, timedOut: 0 };
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return summary;
    let lanes = [];
    try {
      lanes = db.prepare("SELECT * FROM program_lanes WHERE join_state = 'joining'").all();
    } catch {
      return summary; // expected: a database that never ran a program has no lanes to reconcile
    }
    const at = now();
    for (const lane of lanes) {
      summary.lanes += 1;
      try {
        await reconcileJoiningLane(db, lane, at, summary);
      } catch (error) {
        // REPORT: one lane's failed write must not cost the others their tick; the fact is
        // level-triggered, so the next tick re-derives it.
        console.error('[program-reconcile] join lane failed:', (error && error.message) || error);
      }
    }
    return summary;
  }

  /** The claims that live here, grouped by the home they belong to. */
  function claimsByHome(db) {
    const byHome = new Map();
    let rows = [];
    try {
      rows = db.prepare("SELECT * FROM program_member_claims WHERE state = 'active' ORDER BY updated_at_ms ASC").all();
    } catch {
      return byHome; // expected: no claims table yet -> nothing to reconcile
    }
    for (const row of rows) {
      const home = String(row.home_instance_id == null ? '' : row.home_instance_id);
      if (!home) continue; // a claim with no home names nobody to ask; it is kept untouched
      if (!byHome.has(home)) byHome.set(home, []);
      byHome.get(home).push(row);
    }
    return byHome;
  }

  /** The digest entries — the member's own index of what it holds. */
  function digestEntries(claims) {
    return claims.map((claim) => ({
      ticket_id: String(claim.ticket_id),
      member_revision: toInt(claim.member_revision, 1),
      // The two fields the home diffs to notice a label/lane-slug/charter change that no revision bump
      // announced. A home that ignores them still reconciles by revision alone.
      label: String(claim.label == null ? '' : claim.label),
      lane_slug: String(claim.lane_slug == null ? '' : claim.lane_slug),
      charter_repos: reposOf(claim.charter_repos_json),
    }));
  }

  /** One home's answers applied to this machine's claims. A ticket the home did not answer is KEPT. */
  function planDigest(claims, result) {
    const answers = answersByTicket(result);
    const updates = [];
    const releases = [];
    for (const claim of claims) {
      const ticketId = String(claim.ticket_id);
      const answer = answers.get(ticketId);
      if (!answer) continue; // No answer is not a "gone"
      const state = String(answer.state == null ? '' : answer.state);
      if (state === 'ended' || state === 'unknown') {
        releases.push(String(claim.ctm_session_id));
        continue;
      }
      if (state !== 'active') continue;
      const mine = toInt(claim.member_revision, 1);
      const theirs = toInt(answer.member_revision, 0);
      if (theirs <= mine) continue; // equal = nothing newer to learn
      updates.push({
        ctmSessionId: String(claim.ctm_session_id),
        label: String(answer.label == null ? '' : answer.label),
        laneSlug: String(answer.lane_slug == null ? '' : answer.lane_slug),
        charterRepos: Array.isArray(answer.charter_repos) ? answer.charter_repos.map((repo) => String(repo)) : [],
        memberRevision: theirs,
      });
    }
    return { updates, releases };
  }

  /**
   * member side: one `program.claims_digest` per home this machine holds claims for, sent with a
   * TL of that home as caller. Newer fields are applied, `ended`/`unknown` claims are dropped, and an
   * unreachable home keeps EVERY claim untouched.
   * @returns {Promise<{homes:number, claims:number, updated:number, released:number, unreachable:number}>}
   */
  async function reconcileClaims() {
    const summary = { homes: 0, claims: 0, updated: 0, released: 0, unreachable: 0 };
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return summary;
    const byHome = claimsByHome(db);
    const at = now();
    for (const [home, claims] of byHome) {
      summary.homes += 1;
      summary.claims += claims.length;
      let peer = null;
      try {
        peer = await send({
          machineInstanceId: home,
          // "with a TL as caller" — the session whose claim this is (it is LOCAL here, so the
          // hub's check on the calling machine holds for it).
          callerSessionId: String(claims[0].ctm_session_id),
          op: 'program.claims_digest',
          args: { home, entries: digestEntries(claims) },
        });
      } catch (error) {
        // REPORT: the transport is documented never to reject; a reject is still just "no answer".
        console.error('[program-reconcile] claims digest failed:', (error && error.message) || error);
        peer = null;
      }
      if (!peer || peer.ok !== true) {
        summary.unreachable += 1;
        continue; // The home is unknown, not gone — every claim stays exactly as it is
      }
      const plan = planDigest(claims, peer.result);
      if (!plan.updates.length && !plan.releases.length) continue;
      try {
        const outcome = await mutate('programClaimDigestApply', { nowMs: at, updates: plan.updates, releases: plan.releases });
        summary.updated += toInt(outcome && outcome.updated, 0);
        summary.released += toInt(outcome && outcome.released, 0);
      } catch (error) {
        // REPORT: the claims stay as they were; the next digest re-derives the same diff.
        console.error('[program-reconcile] claims apply failed:', (error && error.message) || error);
      }
    }
    return summary;
  }

  // --- the CONTROL saga -----------------------------------------------------------
  //
  // A `program.lane_control` (action end) row is the home's durable record that it ended a LAUNCHED
  // remote lane while the box was unreachable (`remote.end_pending_remote = true`,
  // lib/program/lane-remote-lifecycle.js#remoteLaneEnd). Unlike a launch the home lane is ALREADY ended:
  // the row exists only so the box eventually closes its session and releases its claim. It rides the
  // SAME backoff as a launch, and on delivery the row settles and `end_pending_remote` clears.

  /** The home's outstanding control rows (one `end` per unreachable box). */
  function controlEvents(db) {
    try {
      return db.prepare(`SELECT id, program_id, target_ctm_session_id, payload_json, attempt_count, next_retry_at_ms, created_at_ms
          FROM program_events WHERE kind = 'program.lane_control' AND state = 'pending' ORDER BY id ASC`).all();
    } catch {
      return []; // expected: no program_events table -> nothing to re-send
    }
  }

  /** delivery: the box closed the lane, so the pending flag on the home row comes off. */
  async function clearEndPending(db, ticketId, at) {
    const placement = remoteOf(db, ticketId);
    if (!placement || typeof placement !== 'object') return;
    const remote = { ...(placement.remote || {}), end_pending_remote: false, state: 'ended', last_contact_at: toIso(at) };
    await mutate('programLaneUpdate', { ticketId, placementJson: JSON.stringify({ ...placement, remote }), updatedAt: toIso(at) });
  }

  /** The whole saga for ONE outstanding control row: re-send the end, then settle (or back off). */
  async function reconcileControlRow(db, event, at, summary) {
    const machineId = String(event.target_ctm_session_id == null ? '' : event.target_ctm_session_id);
    const payload = safeJson(event.payload_json) || {};
    const ticketId = String(payload.ticket_id == null ? '' : payload.ticket_id);
    // Only an `end` needs re-sending today (resume is inline, liveness is never stored).
    if (!machineId || !ticketId || String(payload.action || '') !== 'end') return;
    const firstMs = toInt(event.created_at_ms, at);
    const attempts = toInt(event.attempt_count, 0);
    if (attempts >= RECONCILE.launchMaxAttempts && at - firstMs >= RECONCILE.launchTimeoutMs) {
      // The box is unknown, not gone — the row parks (no more cycles) and the lane's flag stays
      // because a box that comes back is the next deployment's business, never a silent "nothing to do".
      await mutate('programEventSettle', {
        id: String(event.id), state: 'target_gone', nextRetryAtMs: at + RECONCILE.parkedRetryMs, lastError: 'control_timeout', nowMs: at,
      });
      summary.unknown += 1;
      return;
    }
    const nextAt = toInt(event.next_retry_at_ms, 0);
    if (nextAt && at < nextAt) return; // this row's own retry clock
    summary.lanes += 1;
    const peer = await send({
      machineInstanceId: machineId,
      callerSessionId: emSessionIdOf(db, String(payload.program_id || event.program_id || '')),
      op: 'program.lane_control',
      args: payload,
      deadlineMs: RECONCILE.launchDeadlineMs,
    });
    summary.resent += 1;
    if (peer && peer.ok === true && peer.result && peer.result.ok === true) {
      await clearEndPending(db, ticketId, at);
      await mutate('programEventSettle', { id: String(event.id), state: 'delivered', nowMs: at });
      summary.delivered += 1;
      return;
    }
    await mutate('programEventSettle', {
      id: String(event.id), state: 'pending', nextRetryAtMs: at + RECONCILE.launchResendAfterMs,
      lastError: String((peer && peer.code) || 'no_answer'), nowMs: at,
    });
    summary.pending += 1;
  }

  /**
   * Every outstanding control row is re-sent with the SAME `delivery_id` and, on
   * delivery, clears the home row's `end_pending_remote`.
   * @returns {Promise<{lanes:number, resent:number, delivered:number, pending:number, unknown:number}>}
   */
  async function reconcileControl() {
    const summary = { lanes: 0, resent: 0, delivered: 0, pending: 0, unknown: 0 };
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return summary;
    const at = now();
    for (const event of controlEvents(db)) {
      try {
        await reconcileControlRow(db, event, at, summary);
      } catch (error) {
        // REPORT: one lane's failed write must not cost the others their tick; the fact is
        // level-triggered, so the next tick re-derives it.
        console.error('[program-reconcile] control lane failed:', (error && error.message) || error);
      }
    }
    return summary;
  }

  // --- the report-forward drain --------------------------------------------------------
  //
  // A `program_forward_outbox` row is the BOX's durable record that a TL report could not reach its home
  // (lib/program/tl-forward.js#forwardCall buffered it and answered `queued:true`). The home remains the
  // only writer of reports: the row is a DELIVERY BUFFER, and the drain re-sends the ORIGINAL
  // `program.call` with its stored `delivery_id`, so the home's `program_inbox` answers its stored result
  // (dedupe) rather than appending a second report. On `ok:true` the row is deleted; on any other answer
  // its attempt count and retry clock move forward, exactly like every other outbox row here.

  /**
   * Replay every buffered report forward that is due, oldest first, in ONE bounded chunk.
   * @returns {Promise<{pending:number, replayed:number, delivered:number}>}
   */
  async function reconcileForwardOutbox() {
    const summary = { pending: 0, replayed: 0, delivered: 0 };
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return summary;
    const store = require('../storage/program-forward-outbox-store');
    const at = now();
    const rows = store.listForwardOutbox(db, { nowMs: at, limit: RECONCILE.forwardDrainLimit });
    summary.pending = rows.length;
    for (const row of rows) {
      summary.replayed += 1;
      let peer = null;
      try {
        peer = await send({
          machineInstanceId: String(row.home_instance_id),
          callerSessionId: String(row.caller_session_id),
          op: 'program.call',
          args: {
            delivery_id: String(row.delivery_id),
            method: String(row.method),
            path: String(row.path),
            query: {},
            body: row.body && typeof row.body === 'object' ? row.body : {},
          },
        });
      } catch (error) {
        // REPORT: the transport is documented never to reject; a reject is still just "no answer".
        console.error('[program-reconcile] report forward failed:', (error && error.message) || error);
        peer = null;
      }
      const status = peer && peer.ok === true && peer.result && Number(peer.result.status);
      if (peer && peer.ok === true && Number.isFinite(status) && status >= 200 && status < 300) {
        store.deleteForwardOutbox(db, row.delivery_id);
        summary.delivered += 1;
        continue;
      }
      store.bumpForwardOutboxAttempt(db, {
        deliveryId: row.delivery_id,
        nextRetryAtMs: at + RECONCILE.forwardResendAfterMs,
      });
    }
    return summary;
  }

  /**
   * "rows older than 30 days are deleted" — one BOUNDED delete per tick, so a long-neglected
   * inbox is swept in chunks rather than in one unbounded statement.
   * @returns {Promise<{pruned:number}>}
   */
  async function pruneInbox() {
    const at = now();
    try {
      const outcome = await mutate('programInboxPrune', {
        beforeMs: at - RECONCILE.inboxRetentionMs,
        limit: RECONCILE.inboxPruneLimit,
        nowMs: at,
      });
      return { pruned: toInt(outcome && outcome.deleted, 0) };
    } catch (error) {
      // REPORT: a failed sweep leaves the rows for the next tick; nothing else depends on it.
      console.error('[program-reconcile] inbox prune failed:', (error && error.message) || error);
      return { pruned: 0 };
    }
  }

  /**
   * One tick's worth of reconciling, in the order: the home's joins, the member's claims, then the
   * inbox sweep. is read FIRST (like lib/program/peer-transport.js) so a disabled pool never
   * touches a link.
   * @returns {Promise<{enabled:boolean, home:object, claims:object, prune:{pruned:number}}>}
   */
  async function reconcileOnce() {
    if (poolEnabled() !== true) {
      const home = { lanes: 0, resent: 0, activated: 0, refused: 0, timedOut: 0 };
      return {
        enabled: false,
        home,
        launch: { lanes: 0, resent: 0, launched: 0, refused: 0, pending: 0, unknown: 0 },
        control: { lanes: 0, resent: 0, delivered: 0, pending: 0, unknown: 0 },
        claims: { homes: 0, claims: 0, updated: 0, released: 0, unreachable: 0 },
        forwards: { pending: 0, replayed: 0, delivered: 0 },
        prune: { pruned: 0 },
      };
    }
    const home = await reconcileHome();
    const launch = await reconcileLaunch();
    const control = await reconcileControl();
    const claims = await reconcileClaims();
    const forwards = await reconcileForwardOutbox();
    const prune = await pruneInbox();
    return { enabled: true, home, launch, control, claims, forwards, prune };
  }

  return { reconcileOnce, reconcileHome, reconcileLaunch, reconcileControl, reconcileClaims, reconcileForwardOutbox, pruneInbox };
}

module.exports = { createReconciler, RECONCILE };
