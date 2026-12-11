'use strict';

// Memda pulls CTM's conversation change feed into
// conversation_projection_v2. CTM stays the only parser; Memda keeps CTM's stable_key
// verbatim and one cursor document that commits in the same brain transaction as the
// rows of the page it describes, so a crash can neither lose a page nor replay one against a
// moved cursor. Bootstrap is a resumable snapshot walk followed by the feed from the ids
// recorded at the walk's first page. Coordination is data only: no manager, no wall clock
// cursor.

const { strFlag } = require('../lib/env-flags');
const { brainWrite } = require('../loops/brain-write');
const { CONVERSATION_SUBSCRIBER_STATE_KEY } = require('../loops/brain-custom-writes');

const STATE_KEY = CONVERSATION_SUBSCRIBER_STATE_KEY;
const ACK_INTERVAL_MS = 10 * 60 * 1000;
const MAX_BOOTSTRAP_RESTARTS = 3;
const MAX_FINISH_CALLS = 10000;
// One tick holds the single brain writer for at most this many page commits / this much wall
// time. The cursor each page commits (state document, same transaction) is where the next tick resumes.
const MAX_PAGES_PER_TICK = 3;
const MAX_TICK_MS = 10 * 1000;

const _realBrain = require('../brain');
let running = false;

function _write(target, method, ...args) {
  return target === _realBrain ? brainWrite(method, ...args) : target[method](...args);
}

// The page's items in CTM's own wire shape — an item is a HUMAN prompt
// when its kind is `user_prompt` and its provenance is `human` (`memory/conversation-projection-v2.js`
// declares the kind and stores the provenance verbatim; the subscription asserts nothing about it).
function _holdsHumanPrompt(items) {
  return (Array.isArray(items) ? items : []).some(
    (item) => item && item.kind === 'user_prompt' && String(item.provenance || '') === 'human',
  );
}

/**
 * A stated-rule request waits as a `pending:` item in the brain's host-local kv
 * store until a RETAINED human prompt proves the owner's words, and INGESTION is the event that can
 * prove them. So a committed page that carried a human prompt is followed by one promotion pass: the
 * request becomes live with no further tool call. The pass is opportunistic maintenance — with an empty
 * pending list it is ONE kv read — and a failure is reported and never fails the ingest, because the
 * page (and its cursor) are already committed by the time this runs.
 */
async function _promoteAfterPage(items) {
  if (!_holdsHumanPrompt(items)) return;
  try {
    await require('./writing-rule-tool').promotePending();
  } catch (err) {
    // REPORT: promotion is maintenance, never part of the ingest's contract; the failure is logged and
    // the next page (or the tool itself) retries.
    console.warn(`[conversation-subscriber] pending rule promotion failed: ${err && err.message ? err.message : err}`);
  }
  try {
    // The SAME mechanism proves a stated
    // fact's owner words, so the same page that carried a human prompt is the event that makes a
    // stated fact live. Same disposition as the rule pass above — opportunistic maintenance whose
    // failure is logged, never an ingest failure.
    await require('../brain/running-facts').promotePendingFacts();
  } catch (err) {
    // REPORT: as above — the page is already committed, so a fault here is logged and retried by the
    // next page (or by the fact tool itself).
    console.warn(`[conversation-subscriber] pending fact promotion failed: ${err && err.message ? err.message : err}`);
  }
}

function _defaultState() {
  return {
    epoch: '',
    event_cursor: 0,
    delete_cursor: 0,
    bootstrap: { state: 'pending', after_key: '', started_event_id: 0, started_delete_id: 0 },
    pathb_cleanup_done: false,
    extract_from_ms: 0,
    last_ack_ms: 0,
    updated_at_ms: 0,
  };
}

function _num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function _normalizeState(raw) {
  const base = _defaultState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const boot = raw.bootstrap && typeof raw.bootstrap === 'object' ? raw.bootstrap : {};
  return {
    epoch: typeof raw.epoch === 'string' ? raw.epoch : '',
    event_cursor: _num(raw.event_cursor),
    delete_cursor: _num(raw.delete_cursor),
    bootstrap: {
      state: ['pending', 'walking', 'done'].includes(boot.state) ? boot.state : 'pending',
      after_key: typeof boot.after_key === 'string' ? boot.after_key : '',
      started_event_id: _num(boot.started_event_id),
      started_delete_id: _num(boot.started_delete_id),
    },
    pathb_cleanup_done: raw.pathb_cleanup_done === true,
    extract_from_ms: _num(raw.extract_from_ms),
    last_ack_ms: _num(raw.last_ack_ms),
    updated_at_ms: _num(raw.updated_at_ms),
  };
}

function readSubscriberState(brain = _realBrain) {
  const raw = brain.getKv(STATE_KEY);
  if (!raw) return _defaultState();
  try {
    return _normalizeState(JSON.parse(raw));
  } catch (err) {
    console.warn(`[conversation-subscriber] unreadable state document, restarting bootstrap: ${err.message}`);
    return _defaultState();
  }
}

function _pendingBootstrap(state) {
  return { ...state, bootstrap: { state: 'pending', after_key: '', started_event_id: 0, started_delete_id: 0 } };
}

// Repair entry point: the next tick walks the snapshot again and prunes what CTM no longer holds.
async function resetSubscriberBootstrap({ brain = _realBrain } = {}) {
  const next = _pendingBootstrap(readSubscriberState(brain));
  await _write(brain, 'setKv', STATE_KEY, JSON.stringify(next));
  return next;
}

function _isDeferred(response) {
  return !!response && (response.deferred === true || response.reason === 'ctm_session_context_deferred');
}

// Resolves { ok: true, response } or { ok: false, reason } and never throws.
async function _call(fn, args) {
  let response;
  try {
    response = await fn(args);
  } catch (err) {
    console.warn(`[conversation-subscriber] CTM call threw: ${err.message}`);
    return { ok: false, reason: 'ctm_unreachable' };
  }
  if (response && response.ok === true) return { ok: true, response };
  return { ok: false, reason: _isDeferred(response) ? 'ctm_deferred' : 'ctm_unreachable' };
}

async function runConversationSubscriberOnce({
  brain = _realBrain, client = require('./ctm-context-client'), nowMs = Date.now(),
  maxPages = MAX_PAGES_PER_TICK, maxTickMs = MAX_TICK_MS, clock = Date.now, pageLimit = 200, signal = null,
} = {}) {
  if (strFlag('MEMDA_CONVERSATION_SUBSCRIBER', '') === '0') {
    return { applied: 0, deleted: 0, pages: 0, bootstrapped: false, state: 'skipped', reason: 'disabled' };
  }
  if (running) {
    return { applied: 0, deleted: 0, pages: 0, bootstrapped: false, state: 'skipped', reason: 'overlap' };
  }
  running = true;
  try {
    return await _tick({ brain, client, nowMs, maxPages, maxTickMs, clock, pageLimit, signal });
  } finally {
    running = false;
  }
}

async function _tick({ brain, client, nowMs, maxPages, maxTickMs, clock, pageLimit, signal }) {
  const tickStartMs = clock();
  const startState = readSubscriberState(brain);
  let state = startState;
  const out = { applied: 0, deleted: 0, pages: 0, bootstrapped: false, state: 'feed' };
  let restarts = 0;
  let skipReason = null;

  while (out.pages < maxPages && clock() - tickStartMs < maxTickMs && !(signal && signal.aborted)) {
    if (state.bootstrap.state === 'done') {
      const fetched = await _call((args) => client.getConversationChanges(args), {
        afterEventId: state.event_cursor, afterDeleteId: state.delete_cursor, limit: pageLimit,
      });
      if (!fetched.ok) { skipReason = fetched.reason; break; }
      const page = fetched.response;
      if (page.epoch !== state.epoch || _num(page.max_event_id) < state.event_cursor) {
        // CTM's store was replaced or rolled back under our cursor: walk it again.
        state = _pendingBootstrap(state);
        await _write(brain, 'setKv', STATE_KEY, JSON.stringify(state));
        continue;
      }
      const events = Array.isArray(page.events) ? page.events : [];
      const deletes = Array.isArray(page.deletes) ? page.deletes : [];
      const nextEvent = _num(page.next_event_id);
      const nextDelete = _num(page.next_delete_id);
      const advanced = nextEvent !== state.event_cursor || nextDelete !== state.delete_cursor;
      if (advanced || events.length || deletes.length) {
        const nextState = { ...state, event_cursor: nextEvent, delete_cursor: nextDelete, updated_at_ms: nowMs };
// The page's own custody flag travels with the page, as the
        // LITERAL integer 1 or 0. It says only how the closed owner operation should read each item's
        // `authority` string (1 = the CTM store had its custody column when this page was built) — it is
        // never authentication: the trust is this configured-client fetch plus the closed operation, and
        // no label, actor, role or provider on the wire is ever consulted for proof.
        const result = await _write(brain, 'applyConversationFeedPage', {
          deletes, events, state: nextState, originSchema: page.origin_schema === 1 ? 1 : 0,
        });
        out.applied += _num(result && result.applied);
        out.deleted += _num(result && result.deleted);
        state = nextState;
        // This page is committed; if it carried the owner's own prompt, a stated-rule
        // request waiting on it can now be proved.
        await _promoteAfterPage(events.map((event) => event.item).filter(Boolean));
      }
      out.pages += 1;
      if (page.has_more !== true) break;
      continue;
    }

    // Bootstrap: snapshot walk by stable_key, resumable from bootstrap.after_key.
    const first = state.bootstrap.state === 'pending';
    const fetched = await _call((args) => client.getConversationItems(args), {
      afterKey: first ? '' : state.bootstrap.after_key, limit: pageLimit,
    });
    if (!fetched.ok) { skipReason = fetched.reason; break; }
    const page = fetched.response;
    if (!first && page.epoch !== state.epoch) {
      // The store changed identity mid-walk: restart from the top.
      if (restarts >= MAX_BOOTSTRAP_RESTARTS) { skipReason = 'ctm_unreachable'; break; }
      restarts += 1;
      state = _pendingBootstrap(state);
      await _write(brain, 'setKv', STATE_KEY, JSON.stringify(state));
      continue;
    }
    const items = Array.isArray(page.items) ? page.items : [];
    const nextState = {
      ...state,
      epoch: first ? String(page.epoch) : state.epoch,
      extract_from_ms: state.extract_from_ms || nowMs,
      updated_at_ms: nowMs,
      bootstrap: {
        state: 'walking',
        after_key: typeof page.next_after_key === 'string' ? page.next_after_key : state.bootstrap.after_key,
        started_event_id: first ? _num(page.max_event_id) : state.bootstrap.started_event_id,
        started_delete_id: first ? _num(page.max_delete_id) : state.bootstrap.started_delete_id,
      },
    };
    // Same custody flag on the snapshot path: a bootstrap walk reads custody exactly like the feed, and an
    // old store that reports 0 downgrades every item to unknown. Authenticated cross-host sync is a later
    // package and is NOT proved by anything here.
    const result = await _write(brain, 'applyConversationSnapshotPage', {
      items, state: nextState, firstPage: first, originSchema: page.origin_schema === 1 ? 1 : 0,
    });
    out.applied += _num(result && result.applied);
    out.pages += 1;
    state = nextState;
    // The snapshot page is committed; a human prompt it carried can now prove a pending
    // stated-rule request (see `_promoteAfterPage`).
    await _promoteAfterPage(items);
    if (page.has_more === true) continue;

    // Walk complete: prune what CTM no longer holds, then path-B rows, then the feed
    // starts from the ids recorded at the first page.
    const doneState = {
      ...state,
      event_cursor: state.bootstrap.started_event_id,
      delete_cursor: state.bootstrap.started_delete_id,
      bootstrap: { ...state.bootstrap, state: 'done', after_key: '' },
    };
    let finished = null;
    for (let calls = 0; calls < MAX_FINISH_CALLS; calls += 1) {
      finished = await _write(brain, 'finishConversationBootstrap', { state: doneState });
      if (finished && finished.done) break;
    }
    if (!(finished && finished.done)) {
      throw new Error('conversation subscriber: bootstrap prune did not converge');
    }
    state = { ...doneState, pathb_cleanup_done: true };
    out.bootstrapped = true;
  }

  if (skipReason) {
    if (out.pages === 0 && !out.bootstrapped) {
      return { applied: 0, deleted: 0, pages: 0, bootstrapped: false, state: 'skipped', reason: skipReason };
    }
    out.state = 'skipped';
    out.reason = skipReason;
  } else if (state.bootstrap.state !== 'done') {
    out.state = 'bootstrap';
  }

  await _maybeAck({ brain, client, nowMs, startState, state });
  return out;
}

// After a tick that advanced either committed cursor, at most once per ACK_INTERVAL_MS. A
// failed ack is logged and retried next tick; it never blocks applying pages.
async function _maybeAck({ brain, client, nowMs, startState, state }) {
  if (state.bootstrap.state !== 'done') return;
  const advanced = state.event_cursor !== startState.event_cursor || state.delete_cursor !== startState.delete_cursor;
  if (!advanced || nowMs - state.last_ack_ms < ACK_INTERVAL_MS) return;
  try {
    const acked = await client.ackConversationChanges({ eventId: state.event_cursor, deleteId: state.delete_cursor });
    if (!acked || acked.ok !== true) {
      console.warn(`[conversation-subscriber] ack not accepted (${acked && acked.reason}); will retry next tick`);
      return;
    }
    await _write(brain, 'setKv', STATE_KEY, JSON.stringify({ ...state, last_ack_ms: nowMs }));
  } catch (err) {
    console.warn(`[conversation-subscriber] ack failed; will retry next tick: ${err.message}`);
  }
}

module.exports = {
  runConversationSubscriberOnce, readSubscriberState, resetSubscriberBootstrap, STATE_KEY,
  // Exported so a unit test can drive the promotion hook (the writing-rule pass and the
  // running-facts pass) without a full CTM page walk.
  _promoteAfterPage,
};
