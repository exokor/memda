//@provides: SEEN_PATH, SEEN_MIN_INTERVAL_MS, SEEN_TICK_MS, SEEN_MAX_ITEMS, seenItemsOf, seenFingerprint, createSeenReporter
// NO @needs line: everything here is declared in this file (an EMPTY `//@needs:` line is not recognised
// by bin/client-globals-lint.js — its `\s*` after the colon swallows the newline and the next line
// becomes a bogus name).
//
// The SEEN RECEIPT — the one place a surface says which asks it actually DREW.
//
// WHY IT EXISTS ("delivered is not displayed"). A WS frame arriving at a page is DELIVERY. What the
// design needs measured is DISPLAY: which asks were on screen, on which surface, and when. Nothing in
// the client recorded that, so "the owner saw it" was unmeasurable and an ask could sit unseen for hours
// while every delivery counter said it had arrived. This module is the client half: the surface reports
// the drawn set, the owning machine's ledger (lib/owner-ask-ledger.js `seen()`) records it, and
// `memda`'s `memda_owner_ask_status` reads `seen[{hubName, surface, lastAtIso}]` back out.
//
// THE RULES IT ENCODES:
//   * post ONLY while visible — `isVisible()` false means NO receipt, however many renders happen
//     (the seen-honesty test);
//   * post on a SET CHANGE, or on a tick while visible and the set is non-empty;
//   * at most ONE post per `SEEN_MIN_INTERVAL_MS` (15 s);
//   * at most `SEEN_MAX_ITEMS` (64) items per post;
//   * an EMPTY drawn set is never posted — a receipt with nothing in it names nothing (the fingerprint
//     is still remembered, so a surface that empties and refills the same set re-posts).
//
// RECEIPTS CARRY NO AUTHORITY: this module only ever POSTs a `{surface, items}` beacon. It
// decides nothing, dismisses nothing and changes no ask; an unknown id is a no-op on the server.
//
// PURE DI: `request` (a fetch-like `(url, options) -> Promise`), `surface`, `isVisible` and `now` all
// come in, so this file is unit-testable in node with a fake clock and a fake request — no DOM, no
// timers of its own. The MOUNT owns the `SEEN_TICK_MS` interval and calls `tick` ("called every
// SEEN_TICK_MS by the mount while visible"); `stop()` makes every later `rendered()`/`tick()` a no-op.
//
// Dual browser/node (the inbox's own pattern, public/js/core/owner-asks-outcome.js): a plain
// classic-<script> global in the browser, plus `module.exports` for the tests and the node callers.
// NOTE the module must be listed in index.html / public/m/index.html (and the phone's precache) BEFORE
// the inbox loads, exactly like the other core files.

'use strict';

/** The one receipts route — the same path on every machine. */
const SEEN_PATH = '/api/owner-asks/seen';
/** At most one post per 15 s, per surface. */
const SEEN_MIN_INTERVAL_MS = 15000;
/** The mount's re-post cadence while the page is visible. */
const SEEN_TICK_MS = 60000;
/** "max 64 items" — a bigger drawn set is truncated (the server re-checks the same bound). */
const SEEN_MAX_ITEMS = 64;

function _seenText(value) {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * One drawn ask -> the wire shape `{machine, id}`, or null when either half is empty. The surface
 * reports ROWS, never a whole ask: nothing the owner typed ever leaves the page in a receipt.
 *
 * @param {{machine?: string, id?: string}} item
 * @returns {{machine: string, id: string}|null}
 */
function seenItemOf(item) {
  if (!item || typeof item !== 'object') return null;
  const machine = _seenText(item.machine).trim().slice(0, 160);
  const id = _seenText(item.id).trim().slice(0, 200);
  if (!machine || !id) return null;
  return { machine: machine, id: id };
}

/**
 * The drawn set as a stable, deduped, capped list: same asks in, same array out, whatever order the
 * renderer walked them. Sorted by `machine` then `id` so two surfaces that drew the same rows produce
 * the SAME fingerprint (one receipt, not two).
 *
 * @param {Array<{machine?: string, id?: string}>} items
 * @returns {Array<{machine: string, id: string}>}
 */
function seenItemsOf(items) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(items) ? items : []) {
    const item = seenItemOf(raw);
    if (!item) continue;
    const key = item.machine + '/' + item.id;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  out.sort((left, right) => (left.machine === right.machine
    ? (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    : (left.machine < right.machine ? -1 : 1)));
  return out.slice(0, SEEN_MAX_ITEMS);
}

/**
 * The identity of a drawn set, surface included: `pill|box-a1/approval:x|box-a1/grant:y`. Comparing it
 * with the last one is what turns "render again" into "post again" — an identical re-render inside the
 * throttle window posts nothing.
 *
 * @param {string} surface
 * @param {Array<{machine: string, id: string}>} items already normalised by `seenItemsOf`
 * @returns {string}
 */
function seenFingerprint(surface, items) {
  const list = Array.isArray(items) ? items : [];
  return _seenText(surface).trim() + '|' + list.map((item) => item.machine + '/' + item.id).join('|');
}

/**
 * The one surface reporter. See the file header for the rules it enforces.
 *
 * @param {object} opts
 * @param {Function} [opts.request] a fetch-like `(url, options) -> Promise`, already carrying this
 *   page's credentials (the desktop's token fetch, the phone's `api()`); absent = the reporter computes
 *   the set but posts nothing (a caller that wants the honest set without a transport).
 * @param {string} opts.surface `'pill'` | `'panel'` | `'phone'` — the surface the owner is looking at.
 * @param {Function} [opts.isVisible] defaults to the document's own visibility.
 * @param {Function} [opts.now] the clock, in ms; defaults to `Date.now`.
 * @returns {{rendered: Function, tick: Function, stop: Function, tickMs: number}}
 */
function createSeenReporter(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const request = typeof o.request === 'function' ? o.request : null;
  const surface = _seenText(o.surface).trim();
  const isVisible = typeof o.isVisible === 'function'
    ? o.isVisible
    : () => typeof document !== 'undefined' && document.visibilityState === 'visible';
  const now = typeof o.now === 'function' ? o.now : Date.now;
  // The last set this surface DREW (not the last one it posted): a change inside the throttle window is
  // still the set the next tick re-posts.
  let drawn = [];
  let fingerprint = '';
  let postedAt = Number.NEGATIVE_INFINITY;
  let stopped = false;

  /** The injected clock, as a finite ms — one number for the throttle. */
  function clockMs() {
    const at = Number(now());
    return Number.isFinite(at) ? at : Date.now();
  }

  /** A page that is not visible has displayed nothing; a throwing probe counts as hidden. */
  function visible() {
    try {
      return isVisible() === true;
    } catch {
      // HANDLE: an unreadable visibility probe is not evidence of display — post nothing.
      return false;
    }
  }

  /** REPORT, never throw: a receipt is bookkeeping, so a failed post must not disturb the render path. */
  function reportPostFailure(error) {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[owner-asks] seen receipt failed:', _seenText(error && error.message) || 'unknown');
    }
  }

  /** The one POST: the drawn set, capped, for this surface. Fire-and-forget; never throws. */
  function post(items) {
    postedAt = clockMs();
    if (!request || !surface || !items.length) return;
    const body = JSON.stringify({ surface: surface, items: items });
    try {
      const answer = request(SEEN_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
      });
      if (answer && typeof answer.catch === 'function') answer.catch(reportPostFailure);
    } catch (error) {
      reportPostFailure(error);
    }
  }

  /** The throttle — at most one post per SEEN_MIN_INTERVAL_MS. */
  function due() {
    return clockMs() - postedAt >= SEEN_MIN_INTERVAL_MS;
  }

  /**
   * Called after EVERY render with what was drawn. Posts when the set changed (and the surface is
   * visible and the throttle allows it); an identical re-render posts nothing.
   *
   * @param {Array<{machine?: string, id?: string}>} items
   * @returns {boolean} true when a receipt was posted
   */
  function rendered(items) {
    if (stopped) return false;
    const list = seenItemsOf(items);
    const next = seenFingerprint(surface, list);
    const changed = next !== fingerprint;
    fingerprint = next;
    drawn = list;
    if (!changed) return false;
    if (!list.length) return false;   // nothing drawn: a receipt would name nothing
    if (!visible()) return false;
    if (!due()) return false;         // throttled: the next tick re-posts this set
    post(list);
    return true;
  }

  /**
   * The mount's tick. While visible and the drawn set is non-empty, re-post it — that is what turns
   * "still on screen, still unseen" into a fresh `lastAt` the unseen-alarm sweep can read.
   *
   * @returns {boolean} true when a receipt was posted
   */
  function tick() {
    if (stopped) return false;
    if (!drawn.length) return false;
    if (!visible()) return false;
    if (!due()) return false;
    post(drawn);
    return true;
  }

  /** The mount's unmount — nothing after this posts, whatever calls `rendered()`/`tick()` next. */
  function stop() {
    stopped = true;
  }

  return { rendered: rendered, tick: tick, stop: stop, tickMs: SEEN_TICK_MS };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    SEEN_PATH,
    SEEN_MIN_INTERVAL_MS,
    SEEN_TICK_MS,
    SEEN_MAX_ITEMS,
    seenItemOf,
    seenItemsOf,
    seenFingerprint,
    createSeenReporter,
  };
}
