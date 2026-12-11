'use strict';

//
// the BOX-WIDE unlanded-work sweep — "the owner sees unowned unlanded work".
//
// lane-end refusal (lib/program/program-ops.js#laneEnd + lib/program/lane-unlanded.js)
// stops ONE door: a lane ended over commits that are not on its target. It cannot reach the work that is
// NOT a lane — a session sitting in a git worktree of a repo with a landing config, whose branch is ahead
// of its target, whose session has had no live lead for half an hour. That is exactly the
// work nobody was told about. It has one owner: this sweep.
//
// ONCE PER PASS (default every 15 min)
//   * for every CTM session whose cwd is a git worktree of a repo with a landing config
//   * whose branch is ahead of its landing target with NO landing job carrying the tip (the lane rule's own reading,
//     lib/program/lane-unlanded.js#worktreeUnlandedWork — never a second reading),
//   * where the session has had no live lead for at least LEAD_GONE_MS (exited, closed or absent),
//   * raise ONE owner attention item per `{repo, branch, tip}`.
//
// item's deterministic id (lib/attention.js#attentionId) is keyed on
// `{repo}#{branch}` with the TIP as its `cause`, so a dismissal of that item holds until the tip changes —
// a branch that moves is a new item and shows again, and a branch that does not is never re-shown.
//
// The followup-sweep shape. Every reader is INJECTED — sessions, the worktree reading
// the lead-gone stamp, the raiser and the dismissal store — each with a production default built from
// `S`/`store`. A unit test drives a whole life cycle over fakes and an injected clock without a
// timer, a server or a real repository.

const { buildAttention, attentionText, attentionId, ATTENTION_PROGRAM_ID } = require('./attention');

// The sweep's own slow cadence (the watchdog tick is 60 s; this is its 15-minute sibling).
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;
// "no live lead for at least 30 minutes".
const LEAD_GONE_MS = 30 * 60 * 1000;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function text(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** The item identity — one per branch; the tip rides the attention id's `cause`. */
function itemKeyOf(repo, branch) {
  return `${text(repo)}#${text(branch)}`;
}

/** The deterministic attention id, `{repo}#{branch}` item + `tip` cause. */
function unlandedAttentionId(repo, branch, tip) {
  return attentionId({ source: 'unlanded', item: itemKeyOf(repo, branch), reason: 'unlanded_work', cause: text(tip) });
}

/**
 * Build the record a raiser delivers. PURE — no I/O; the caller supplies what it read.
 *
 * `item.target` is the base the count ran against —
 * `worktreeUnlandedWork` fills it with the sweep's LABEL (`origin/main`, or `main or origin/main`), so the
 * notice names the ref a reader could check, never a target name the count never used.
 * @param {{repo:string, branch:string, tip:string, target:string, ahead:number, sessionId:string, at:number}} item
 * @returns {object} a lib/attention.js record
 */
function unlandedAttention(item) {
  const ahead = Number(item && item.ahead) || 0;
  return buildAttention({
    session: text(item && item.sessionId),
    source: 'unlanded',
    item: itemKeyOf(item && item.repo, item && item.branch),
    reason: 'unlanded_work',
    cause: text(item && item.tip),
    detail: `${ahead} commit(s) on ${text(item && item.branch)} at ${text(item && item.repo)} are not on `
      + `${text(item && item.target)}, and no landing job carries them.`,
    next_step: 'land them (memda_landing_submit from that worktree), or end the owning lane with '
      + 'unlanded_ack:{followup:"…"} / {discard:"…"}',
    continues_when: 'the commits land or the branch moves',
    now: Number(item && item.at) || Date.now(),
  });
}

/** A read that never throws the tick down: a faulting reader answers `fallback`. */
function safe(read, fallback) {
  try {
    return read();
  } catch {
    // HANDLE: one unreadable session/worktree must never abort the pass over the others.
    return fallback;
  }
}

/**
 * The sweep.
 * @param {object} [deps]
 * @param {() => Iterable<object>} [deps.listSessions] the CTM sessions (`{id, cwd, _exited, ...}`)
 * @param {(session:object) => Promise<object|null>} [deps.worktreeOf] `cwd` -> an unlanded reading
 *   (`lib/program/lane-unlanded.js#worktreeUnlandedWork`) — `null`/`checked:false` skips the session
 * @param {(session:object) => number|null} [deps.leadGoneAt] when the session's lead went away (epoch ms),
 *   or null while a lead is live
 * @param {(item:object) => Promise<any>} [deps.raiseItem] deliver ONE item (production: an `attention`
 *   program-event to the session, through `lib/attention.js`)
 * @param {{load?:Function, save?:Function}|null} [deps.dismissStore] persistence for the dismissal set
 * @param {() => number} [deps.now] the clock (injected: a test drives the whole life cycle)
 * @param {number} [deps.leadGoneMs] override LEAD_GONE_MS (the dismissal test uses the default: 29 vs 31 minutes)
 * @param {(message:string) => void} [deps.log]
 * @returns {{tick:Function, collect:Function, dismiss:Function, isDismissed:Function, dismissedCount:Function}}
 */
function createUnlandedWorkSweep(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const leadGoneMs = Number.isFinite(deps.leadGoneMs) ? Number(deps.leadGoneMs) : LEAD_GONE_MS;
  const listSessions = typeof deps.listSessions === 'function' ? deps.listSessions : () => [];
  const worktreeOf = typeof deps.worktreeOf === 'function' ? deps.worktreeOf : async () => null;
  const leadGoneAt = typeof deps.leadGoneAt === 'function' ? deps.leadGoneAt : () => null;
  const log = typeof deps.log === 'function' ? deps.log : (message) => console.warn(message);
  const raiseItem = typeof deps.raiseItem === 'function' ? deps.raiseItem : async (item) => log(`[unlanded-sweep] ${attentionText(unlandedAttention(item))}`);
  const dismissStore = deps.dismissStore && typeof deps.dismissStore === 'object' ? deps.dismissStore : null;

  // The dismissal set — `{repo}#{branch}` -> the TIP it was dismissed at. In-memory by default
  // (a unit test drives it directly); a persistent store, when wired, is loaded once and saved on change.
  const dismissed = new Map();

  function _persist() {
    if (!dismissStore || typeof dismissStore.save !== 'function') return;
    const rows = [...dismissed.values()].map((row) => ({ key: row.key, tip: row.tip, at: row.at }));
    try {
      const pending = dismissStore.save(rows);
      if (pending && typeof pending.then === 'function') pending.then(undefined, (error) => log(`[unlanded-sweep] dismissal save failed: ${(error && error.message) || error}`));
    } catch (error) {
      // REPORT: persistence is best-effort — the in-memory dismissal still holds this boot.
      log(`[unlanded-sweep] dismissal save failed: ${(error && error.message) || error}`);
    }
  }

  function _mergeStored(rows) {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row !== 'object' || !nonEmptyString(row.key)) continue;
      dismissed.set(String(row.key), { key: String(row.key), tip: text(row.tip), at: Number(row.at) || 0 });
    }
  }

  if (dismissStore && typeof dismissStore.load === 'function') {
    const rows = safe(() => dismissStore.load(), []);
    if (rows && typeof rows.then === 'function') {
      rows.then(_mergeStored, (error) => log(`[unlanded-sweep] dismissal load failed: ${(error && error.message) || error}`));
    } else {
      _mergeStored(rows);
    }
  }

  /** Is this item hidden? A dismissal holds only while the tip is unchanged. */
  function isDismissed(repo, branch, tip) {
    const row = dismissed.get(itemKeyOf(repo, branch));
    return Boolean(row) && text(row.tip) === text(tip);
  }

  /** The owner dismissed this item at its current tip. */
  function dismiss(repo, branch, tip) {
    const key = itemKeyOf(repo, branch);
    dismissed.set(key, { key, tip: text(tip), at: Number(now()) || 0 });
    _persist();
    return true;
  }

  function dismissedCount() {
    return dismissed.size;
  }

  /**
   * ONE pass: the items to raise, oldest session first. Nothing is written here (a test collects without
   * a raiser); `tick` is what delivers.
   * @returns {Promise<Array<object>>}
   */
  async function collect() {
    const at = Number(now()) || 0;
    const items = [];
    const seen = new Set();
    for (const session of safe(() => [...(listSessions() || [])], [])) {
      if (!session || !nonEmptyString(session.id)) continue;
      const sessionId = String(session.id);
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      const reading = await safeAsync(() => worktreeOf(session));
      if (!reading || reading.checked !== true) continue;           // "cannot check" never raises
      if (!nonEmptyString(reading.repo) || !nonEmptyString(reading.branch) || !nonEmptyString(reading.tip)) continue;
      if (!(Number(reading.ahead) > 0) || reading.carriedBy) continue; // Only ahead AND uncarried
      // No live lead for at least LEAD_GONE_MS. A missing/unreadable stamp is "a lead is live"
      // (we never raise about a session we cannot age) — the same "cannot check never refuses" polarity.
      const goneAt = Number(leadGoneAt(session));
      if (!Number.isFinite(goneAt) || at - goneAt < leadGoneMs) continue;
      const repo = String(reading.repo).trim();
      const branch = String(reading.branch).trim();
      const tip = String(reading.tip).trim();
      if (isDismissed(repo, branch, tip)) continue;                  // Hidden until the tip changes
      items.push({
        id: unlandedAttentionId(repo, branch, tip),
        repo,
        branch,
        tip,
        target: text(reading.target),
        ahead: Number(reading.ahead),
        sessionId,
        at,
      });
    }
    return items;
  }

  /** Deliver every item this pass found, through the injected raiser. @returns {Promise<Array<object>>} */
  async function tick() {
    const items = await collect();
    for (const item of items) await safeAsync(() => raiseItem(item));
    return items;
  }

  return Object.freeze({ tick, collect, dismiss, isDismissed, dismissedCount, unlandedAttention });
}

/** An awaited read that never throws the tick down (the async twin of `safe`). */
async function safeAsync(read) {
  try {
    return await read();
  } catch {
    // HANDLE: one unreadable session/worktree must never abort the pass over the others.
    return null;
  }
}

/** The production "when did this session's lead go away" — the session's own exit stamp while it is
 *  exited/closed, else null (a live lead is not gone). Unknown stamps read as "not gone". */
function productionLeadGoneAt(session) {
  if (!session || session._exited !== true) return null;
  const stamp = Number(session._parkExitedAt || session._exitedAt || session.lastPtyActivity);
  return Number.isFinite(stamp) && stamp > 0 ? stamp : null;
}

/** The sessions on this box, from the server state's own map (`server-state.js`). */
function sessionsOf(S) {
  if (S && S.sessions && typeof S.sessions.values === 'function') return [...S.sessions.values()];
  if (S && typeof S.listSessions === 'function') return [...S.listSessions()].map((row) => (Array.isArray(row) ? row[1] : row));
  return [];
}

/**
 * The production readers, built from the same surfaces the watchdog is handed. `router` is the program
 * event router (lib/program/events.js) whose `raiseAttention` is the ONE deduped attention door;
 * `store` is the program store's owner mutation, the fallback writer when no router was handed in.
 * @param {{S?:object, router?:object, store?:Function, log?:Function}} deps
 */
function productionUnlandedDeps({ S, router, store, log } = {}) {
  const { worktreeUnlandedWork } = require('./program/lane-unlanded');
  return {
    listSessions: () => sessionsOf(S),
    worktreeOf: (session) => worktreeUnlandedWork({ cwd: session && session.cwd }),
    leadGoneAt: productionLeadGoneAt,
    // The owner sees it as an `attention` row under the notices program, built by
    // lib/attention.js (the ONE record every holder uses) and delivered through the router's own
    // `raiseAttention` (lib/program/events.js -> lib/program/attention-sweeps.js#createAttentionStore).
    // That door dedupes on the record's DETERMINISTIC id (`hasAttention`), so the same `{repo, branch,
    // tip}` is enqueued ONCE and survives a CTM restart — which is exactly the rule "a dismissal holds
    // until the tip changes" — and a moved tip (a new id) is raised afresh. The raw store write is kept
    // only for a caller that has no router.
    raiseItem: async (item) => {
      const attention = unlandedAttention(item);
      if (router && typeof router.raiseAttention === 'function') return router.raiseAttention(attention);
      if (typeof store !== 'function') return null;
      return store('programEventEnqueue', {
        programId: ATTENTION_PROGRAM_ID,
        targetCtmSessionId: item.sessionId,
        kind: 'attention',
        payloadJson: JSON.stringify(attention),
        nextRetryAtMs: item.at,
        createdAtMs: item.at,
      });
    },
    log,
  };
}

/**
 * Build AND start the sweep on its own interval (the `startFollowupSweep` shape). Accepts either the
 * fully-injected deps or `{S, router, store, log}` (the production wiring in
 * lib/program/watchdog-wiring.js).
 * @param {object} [deps]
 * @param {number} [deps.intervalMs] override SWEEP_INTERVAL_MS
 * @returns {{tick:Function, stop:Function, sweep:object}}
 */
function startUnlandedWorkSweep(deps = {}) {
  const sweep = createUnlandedWorkSweep(
    deps.listSessions || deps.S || deps.router || deps.store ? { ...productionUnlandedDeps(deps), ...deps } : deps,
  );
  const intervalMs = Number.isFinite(deps.intervalMs) ? Number(deps.intervalMs) : SWEEP_INTERVAL_MS;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweep.tick()
      .catch((error) => { if (typeof deps.onError === 'function') deps.onError(error); })
      .finally(() => { running = false; });
  }, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return { tick: sweep.tick, stop: () => clearInterval(timer), sweep };
}

module.exports = {
  SWEEP_INTERVAL_MS,
  LEAD_GONE_MS,
  itemKeyOf,
  unlandedAttentionId,
  unlandedAttention,
  createUnlandedWorkSweep,
  startUnlandedWorkSweep,
  productionUnlandedDeps,
  productionLeadGoneAt,
  sessionsOf,
};
