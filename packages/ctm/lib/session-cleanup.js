'use strict';

const Activity = require('../public/js/session-activity-utils');
const Search = require('../public/js/session-search-utils');

const DEFAULT_DAYS = 14;
const MAX_SELECTIONS = 200;
const MAX_PREVIEW = 200;
const MAX_DAYS = 3650;
const MAX_ID_LENGTH = 256;
const DAY_MS = 24 * 60 * 60 * 1000;

const IDLE_VERDICT_STATUSES = new Set(['idle', 'exited', 'parked']);
// Only the live statuses the server is known to emit for a non-working session;
// the guessed 'closed'/'stopped' aliases are removed.
const IDLE_LIVE_STATUSES = new Set(['idle', 'exited', 'parked']);
const COMPOSER_DRAFT_BLOCKING = 'text';
const REQUIRED_DEPS = ['listSessions', 'getSession', 'viewFor', 'verdictFor', 'closeSession'];

function invalidRequest(message) {
  const error = new Error(message);
  error.status = 400;
  error.code = 'invalid_request';
  return error;
}

function readPreviewQuery(rawQuery) {
  if (rawQuery === undefined) return '';
  if (typeof rawQuery !== 'string') throw invalidRequest('query must be a string');
  if (rawQuery.length > 256) throw invalidRequest('query must be at most 256 characters');
  return rawQuery.trim();
}

function unavailable(code) {
  const error = new Error(code);
  error.status = 503;
  error.code = code;
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeBody(body, allowUndefined) {
  if (body === undefined && allowUndefined) return {};
  if (!isPlainObject(body)) throw invalidRequest('request body must be a JSON object');
  return body;
}

function resolveDays(value, useDefault) {
  if (value === undefined) {
    if (useDefault) return DEFAULT_DAYS;
    throw invalidRequest('days is required');
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_DAYS) {
    throw invalidRequest('days must be an integer between 1 and ' + MAX_DAYS);
  }
  return value;
}

function resolveCleanupFilter(request, options) {
  const requireDays = Boolean(options && options.requireDays);
  const body = request && typeof request === 'object' ? request : {};
  const rawMode = body.mode;

  if (rawMode !== undefined && rawMode !== 'inactive' && rawMode !== 'all') {
    throw invalidRequest('mode must be inactive or all');
  }

  const mode = rawMode === undefined ? 'inactive' : rawMode;

  if (mode === 'all') {
    if (Object.prototype.hasOwnProperty.call(body, 'days')) {
      throw invalidRequest('days is not allowed when mode is all');
    }
    return { mode, days: null };
  }

  return { mode, days: resolveDays(body.days, !requireDays) };
}

function validateSelections(value) {
  if (!Array.isArray(value)) throw invalidRequest('selections must be an array');
  if (value.length < 1 || value.length > MAX_SELECTIONS) {
    throw invalidRequest('selections must hold between 1 and ' + MAX_SELECTIONS + ' entries');
  }
  const seen = new Set();
  for (const entry of value) {
    if (!isPlainObject(entry)) throw invalidRequest('each selection must be an object');
    const id = entry.id;
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_LENGTH) {
      throw invalidRequest('each selection id must be a non-empty string of at most ' + MAX_ID_LENGTH + ' characters');
    }
    if (seen.has(id)) throw invalidRequest('selection ids must be unique');
    seen.add(id);
    const atMs = entry.atMs;
    if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs <= 0) {
      throw invalidRequest('each selection atMs must be a positive finite number');
    }
  }
  return value;
}

// The shared Activity.sessionRecency is the single recency source; it returns
// { atMs, source, confidence } and is never reimplemented here.
function recencyOf(session, verdict, now) {
  const wrapped = {
    meta: session,
    _statusRow: { lastAgentOutputAt: verdict ? verdict.lastAgentOutputAt : undefined },
  };
  return Activity.sessionRecency(wrapped, now);
}

// A ledgerless (null or unknown) verdict may defer ONLY to raw session state
// the server itself proves: a real exit, a memda session whose live status is
// genuinely idle while no abortController is held (server.js:18203), or a deferred
// restore with no pty (lib/session-status-runtime.js:400/:607 + server.js:23978).
// These are authoritative state-machine facts about the session, not recency
// shortcuts, and none of them may override a known busy status.
function trustedLedgerlessState(session, view, allowChat = true) {
  if (!isPlainObject(view)) return false;
  const liveStatus = view.liveStatus;
  if (session._exited === true && (liveStatus === '' || liveStatus === 'exited')) return true;
  if (allowChat && session.type === 'memda' && liveStatus === 'idle' && !session.abortController) return true;
  if (session._restoreDeferred === true && !session.ptyProcess && liveStatus === 'parked') return true;
  return false;
}

function verdictBlocks(verdict, session, view) {
  if (isPlainObject(verdict)) {
    // Turn evidence outranks every status exception below; providerTurn is an
    // object|null (lib/session-status-ledger.js), so any truthy value is a turn.
    if (verdict.turnOpen === true || verdict.providerTurn) return true;
    if (isPlainObject(verdict.turn) && verdict.turn.open === true) return true;
    // Idle/exited/parked stay normally allowed and fall through to the view check.
    if (typeof verdict.status === 'string' && IDLE_VERDICT_STATUSES.has(verdict.status)) return false;
    // Only a missing ledger on a proven non-live runtime has an unknown exemption.
    // Busy, malformed and newly introduced status values remain protected.
    return verdict.status !== 'unknown' || !trustedLedgerlessState(session, view, false);
  }
  return !trustedLedgerlessState(session, view);
}

/**
 * WHY a session
 * is protected, NAMED — `isProtected` is this list's `length > 0` and nothing else, so the two can
 * never drift. The bare word `protected` sent an EM to the owner with the wrong cause ("every lane is
 * pinned") when no lane was pinned and the real blocker was something else entirely; a caller can now
 * say what it actually is.
 *
 * The names, in the order the conditions are evaluated (the enumerated vocabulary, verbatim):
 * `worker, closing, memda-generating, no-view, pinned, active-tab, approval, input, background-shell,
 * turn-open, restoring, queue, draft, live-status, verdict`.
 *
 * Short-circuit rule: a session whose view is missing/not an object stops at `no-view` — every later
 * condition reads a view field, and inventing one here would be exactly the false cause.
 * Every other condition is a plain read of a field the caller already passed, so all of them that
 * apply are reported (a worker that is also pinned answers ['worker','pinned']).
 *
 * @param {object} session the runtime session record
 * @param {object} view `viewFor(session, …)`'s lifecycle view
 * @param {object} verdict the status ledger's verdict
 * @returns {string[]} the protections that apply, in evaluation order
 */
function cleanupProtections(session, view, verdict) {
  const protections = [];
  if (session.agentRole === 'worker' || session.agent_role === 'worker') protections.push('worker');
  if (session._closing || session._userCloseAccepted || session._resumeLoading || session._wakeQueued) protections.push('closing');
  // Defensive: a memda session holding an abortController is generating, so it
  // stays protected even when its ledger is null and the view claims idle.
  if (session.type === 'memda' && session.abortController) protections.push('memda-generating');
  // A missing or non-object lifecycle view fails closed: queueDepth can only be
  // trusted when the view is present and reports exactly 0.
  if (!isPlainObject(view)) {
    protections.push('no-view');
    return protections;
  }
  if (view.pinned) protections.push('pinned');
  if (view.isActiveTab) protections.push('active-tab');
  if (view.hasPendingApproval) protections.push('approval');
  if (view.hasPendingInput) protections.push('input');
  if (view.hasBackgroundShell) protections.push('background-shell');
  if (view.providerTurnOpen) protections.push('turn-open');
  if (view.isRestoring) protections.push('restoring');
  if (view.queueDepth !== 0) protections.push('queue');
  // Only the explicit 'text' draft state blocks; 'unread'/'unknown' are the view's
  // normal non-text states and must not block an explicitly reviewed close.
  if (view.composerDraft === COMPOSER_DRAFT_BLOCKING) protections.push('draft');
  // An empty live status is a known state only for a raw exit; every other missing
  // or unrecognised live status stays protected.
  const liveStatus = view.liveStatus;
  if (typeof liveStatus !== 'string') protections.push('live-status');
  else if (liveStatus === '') {
    if (session._exited !== true) protections.push('live-status');
  } else if (!IDLE_LIVE_STATUSES.has(liveStatus)) {
    protections.push('live-status');
  }
  if (verdictBlocks(verdict, session, view)) protections.push('verdict');
  return protections;
}

function isProtected(session, view, verdict) {
  return cleanupProtections(session, view, verdict).length > 0;
}

function createSessionCleanup(injected) {
  const deps = injected || {};
  // Data-world accessors are mandatory: a missing one must fail loudly at wiring
  // time rather than silently degrade into an empty or no-op world.
  for (const key of REQUIRED_DEPS) {
    if (typeof deps[key] !== 'function') throw new TypeError('createSessionCleanup requires a ' + key + ' function');
  }
  const listSessions = deps.listSessions;
  const getSession = deps.getSession;
  const viewFor = deps.viewFor;
  const verdictFor = deps.verdictFor;
  const closeSession = deps.closeSession;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const recoveryAdmission = typeof deps.recoveryAdmission === 'function' ? deps.recoveryAdmission : () => null;
  const presentationFor = typeof deps.presentationFor === 'function' ? deps.presentationFor : null;

  function currentTime() {
    const value = now();
    return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
  }

  function pendingRecoveryCode() {
    const admission = recoveryAdmission();
    if (isPlainObject(admission) && typeof admission.code === 'string' && admission.code) return admission.code;
    return null;
  }

  function assertNotRecovering() {
    const code = pendingRecoveryCode();
    if (code) throw unavailable(code);
  }

  async function preview(body) {
    const request = normalizeBody(body, true);
    const filter = resolveCleanupFilter(request, { requireDays: false });
    const query = readPreviewQuery(request.query);
    const days = filter.days;
    const mode = filter.mode;
    assertNotRecovering();
    const at = currentTime();
    const cutoffAt = mode === 'all' ? null : at - days * DAY_MS;
    const candidates = [];
    const sessionMap = new Map();
    // Kept rows: every open session that is NOT a candidate, with the reason it
    // was kept. The dialog filters this list in the browser with the Active Sessions
    // predicate, so the query is deliberately NOT applied here — the server
    // keeps the whole inventory and the client decides what the searcher sees.
    const kept = [];
    const keptSessionMap = new Map();
    let protectedCount = 0;
    const keep = (session, atMs, reason) => {
      kept.push({
        id: session.id,
        label: Activity.sessionLabel(session.id, session),
        cwd: typeof session.cwd === 'string' ? session.cwd : '',
        atMs: Number.isFinite(atMs) ? atMs : null,
        reason,
      });
      keptSessionMap.set(session.id, session);
    };
    for (const session of listSessions()) {
      if (!isPlainObject(session) || typeof session.id !== 'string' || session.id.length === 0) {
        // No usable id: counted, never listed (nothing can be searched for it later).
        protectedCount += 1;
        continue;
      }
      let verdict;
      let view;
      try {
        verdict = verdictFor(session, at);
        view = viewFor(session, { now: at, mruIds: new Set() });
      } catch (error) {
        // Forcing protection here is deliberate, not a swallowed error: a session
        // whose lifecycle view or verdict cannot be computed is never offered as a
        // cleanup candidate.
        protectedCount += 1;
        keep(session, null, 'unreadable');
        continue;
      }
      if (isProtected(session, view, verdict)) {
        protectedCount += 1;
        keep(session, null, 'protected');
        continue;
      }
      const recency = recencyOf(session, verdict, at);
      if (!Number.isFinite(recency.atMs) || recency.atMs <= 0 || recency.atMs > at) {
        protectedCount += 1;
        keep(session, null, 'unreadable');
        continue;
      }
      if (mode !== 'all' && !(recency.atMs < cutoffAt)) {
        keep(session, recency.atMs, 'recent');
        continue;
      }
      const row = {
        id: session.id,
        label: Activity.sessionLabel(session.id, session),
        cwd: typeof session.cwd === 'string' ? session.cwd : '',
        atMs: recency.atMs,
        source: recency.source,
      };
      // Keep the complete available record for the shared Recent matcher, so
      // linked IDs and future metadata fields are not lost to a second allowlist.
      // Only runtime schema aliases are adapted; no history or Git reads occur.
      if (query && !Search.sessionMatchesRecentSearchQuery({
        ...session,
        sessionId: row.id,
        // Match the public payload's observed-ID fallback and cached linked IDs.
        // The shared extractor owns optional-field, format and dedup rules.
        agentSessionIds: Search.getSearchableSessionIds(session).concat(
          Search.getSearchableSessionIds({
            agentSessionId: session._claudeSessionId,
            agentSessions: session._agentSessionsPayloadCache?.value,
          })
        ),
        project: row.cwd,
        gitBranch: session.branch || session.gitBranch,
      }, query, row.label)) continue;
      candidates.push(row);
      sessionMap.set(session.id, session);
    }
    candidates.sort((left, right) => (left.atMs - right.atMs) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    // Newest first, so the truncation keeps what the owner most recently worked on;
    // rows whose recency could not be read sort last.
    kept.sort((left, right) => {
      const leftMs = left.atMs === null ? -1 : left.atMs;
      const rightMs = right.atMs === null ? -1 : right.atMs;
      return (rightMs - leftMs) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    });
    const total = candidates.length;
    const truncated = total > MAX_PREVIEW;
    const keptTruncated = kept.length > MAX_PREVIEW;
    return {
      query,
      mode,
      days,
      cutoffAt,
      candidates: (truncated ? candidates.slice(0, MAX_PREVIEW) : candidates).map((row) => {
        if (!presentationFor) return { ...row, presentation: null };
        try {
          return { ...row, presentation: presentationFor(sessionMap.get(row.id)) };
        } catch (err) {
          // Metadata failure is shown as unavailable; eligibility stays unchanged.
          return { ...row, presentation: null };
        }
      }),
      kept: (keptTruncated ? kept.slice(0, MAX_PREVIEW) : kept).map((row) => {
        if (!presentationFor) return { ...row, presentation: null };
        try {
          return { ...row, presentation: presentationFor(keptSessionMap.get(row.id)) };
        } catch (err) {
          // Same rule as candidates: unreadable metadata is shown as unavailable and
          // never changes why the session is kept.
          return { ...row, presentation: null };
        }
      }),
      keptTruncated,
      total,
      protectedCount,
      truncated,
      scope: 'local',
    };
  }

  async function close(body) {
    const request = normalizeBody(body, false);
    const filter = resolveCleanupFilter(request, { requireDays: true });
    const days = filter.days;
    const mode = filter.mode;
    const selections = validateSelections(request.selections);
    assertNotRecovering();
    const closed = [];
    const skipped = [];
    const failed = [];
    for (const selection of selections) {
      if (pendingRecoveryCode()) {
        skipped.push({ id: selection.id, reason: 'recovery_pending' });
        continue;
      }
      const at = currentTime();
      const session = getSession(selection.id);
      if (!isPlainObject(session)) {
        skipped.push({ id: selection.id, reason: 'missing' });
        continue;
      }
      let verdict;
      let view;
      try {
        verdict = verdictFor(session, at);
        view = viewFor(session, { now: at, mruIds: new Set() });
      } catch (error) {
        // Skipping this row is deliberate, not a swallowed error: re-classification
        // failed at close time, so the session is left untouched. The protections are
        // named from what DID classify: a view that never arrived answers
        // ['no-view'], and a view that arrived still names its own blockers.
        const protections = cleanupProtections(session, view, verdict);
        skipped.push({ id: selection.id, reason: 'protected', protections: protections.length ? protections : ['no-view'] });
        continue;
      }
      if (isProtected(session, view, verdict)) {
        // A protected skip NAMES its protections, so a caller never has to guess why.
        skipped.push({ id: selection.id, reason: 'protected', protections: cleanupProtections(session, view, verdict) });
        continue;
      }
      const recency = recencyOf(session, verdict, at);
      if (recency.atMs !== selection.atMs) {
        skipped.push({ id: selection.id, reason: 'stale' });
        continue;
      }
      if (!Number.isFinite(recency.atMs) || recency.atMs <= 0 || (mode === 'all' ? recency.atMs > at : !(recency.atMs < at - days * DAY_MS))) {
        skipped.push({ id: selection.id, reason: 'stale' });
        continue;
      }
      let invoked;
      try {
        // This sweep names itself in the accepted-close record (the frame is unchanged).
        invoked = closeSession(null, { id: selection.id }, { source: 'session-cleanup' });
      } catch (error) {
        // closeSession threw synchronously: recorded as a per-row failure, the
        // remaining selections still run. No retry and no lifecycle flag reset.
        failed.push({ id: selection.id, reason: 'close_failed' });
        continue;
      }
      try {
        await invoked;
      } catch (error) {
        // closeSession rejected: recorded as a per-row failure, the remaining
        // selections still run. No retry and no lifecycle flag reset.
        failed.push({ id: selection.id, reason: 'close_failed' });
        continue;
      }
      const accepted = session._closing === true
        || session._userCloseAccepted === true
        || !getSession(selection.id);
      if (accepted) closed.push(selection.id);
      else failed.push({ id: selection.id, reason: 'close_not_accepted' });
    }
    return { mode, days, closed, skipped, failed };
  }

  return { preview, close };
}

// `isProtected` is exported beside `cleanupProtections` so the equivalence is testable
// directly, not only through the service: it is `cleanupProtections(...).length > 0` and nothing else.
module.exports = { createSessionCleanup, isProtected, cleanupProtections, DEFAULT_DAYS, MAX_SELECTIONS };
