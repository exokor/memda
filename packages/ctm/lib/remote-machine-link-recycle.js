'use strict';

// The page-initiated viewer-link RECYCLE.
//
// On typed keys stopped reaching the box while box frames still reached the page. The hub
// could not see it, but the PAGE could: its acks went unconfirmed (`terminal_ack_gap`).
// So the page asks the hub to replace ONE viewer link — exactly what a reload does, minus the reload:
// the page keeps its state, the hub closes that page socket's link to the box and dials a fresh one.
// Nothing is replayed: the cue says the keys may not have arrived, and it never says they
// did.
//
// This module owns ALL of the logic and lives beside lib/remote-machine-link.js because that file is
// at its 1,500-line cap (tools/file-size-lint.js) — its call sites there are one-liners. The module
// never requires that file back: every helper it needs (the opener, the closer, the deps object, the
// per-socket reply path) arrives through `deps`, so lib/** stays acyclic.

const RECYCLE_TYPE = 'relay-recycle';
const RESULT_TYPE = 'relay-recycle-result';
const REPLY_REASON = 'terminal_ack_gap';
// the hub accepts at most one recycle per (machine, page socket) per 10 s. The PAGE keeps its own
// 30 s per-session throttle (public/js/relay-recycle.js); this one bounds the hub no matter who asks.
const THROTTLE_MS = 10000;

// Key `${machine}\u0000${clientId}:${socketGeneration}` -> the last accepted recycle's `now()`. Module
// state (like the other hub ledgers); `resetForTests()` is the one seam out of it.
const _lastRecycle = new Map();

/** The page socket's identity: the SAME (clientId, socketGeneration) pair `_viewerKey` keys a link by. */
function pageSocketIdentity(ctx) {
  const ws = ctx && ctx.ws;
  return `${String((ws && ws.clientId) || '')}:${Number(ws && ws.socketGeneration) || 0}`;
}

function throttleKey(machine, ctx) {
  return `${String(machine || '')}\u0000${pageSocketIdentity(ctx)}`;
}

/**
 * "flags default ON in source". `CTM_RELAY_PAGE_RECYCLE=0` disables the recycle on BOTH the hub
 * and the page, read from the INJECTED env (never `process.env` here — lib/env-flags.js and
 * tools/flag-lint.js own raw reads).
 */
function pageRecycleEnabled(d) {
  const env = (d && d.env) || {};
  return env.CTM_RELAY_PAGE_RECYCLE !== '0';
}

function stringOf(value, max) {
  const text = typeof value === 'string' ? value : (value == null ? '' : String(value));
  return text.slice(0, max);
}

function nonNegativeInteger(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/** Resolve the deps object the caller handed us: either a factory (production `_d`) or the object. */
function resolveDeps(deps) {
  if (deps && typeof deps.getDeps === 'function') {
    try {
      return deps.getDeps() || {};
    } catch {
      // expected: a deps-factory fault degrades to an empty object; the caller's `ok:false` reply
      // still lands and no box frame is ever involved.
      return {};
    }
  }
  return deps || {};
}

/** step 6: the reply goes to THAT page socket ONLY, through the same send helper relay answers use. */
function answer(ctx, deps, id, ok, code) {
  const d = resolveDeps(deps);
  try {
    if (deps && typeof deps.sendFrame === 'function') {
      deps.sendFrame(ctx, { type: RESULT_TYPE, id, ok, code }, d);
      return;
    }
    if (ctx && typeof ctx.send === 'function') ctx.send(JSON.stringify({ type: RESULT_TYPE, id, ok, code }));
  } catch {
    // expected: the page socket died mid-recycle, so the reply reached nobody. The recycle itself
    // already happened and the caller keeps `{ok, code}`; the page's own 15 s cue timeout is the
    // backstop, and there is nothing left to report to (the sink is what just threw).
  }
}

/**
 * Handle one page→hub `relay-recycle`. ALWAYS replies to the asking page socket with
 * `{type:'relay-recycle-result', id, ok, code}` and returns `{ok, code}`.
 *
 *  1. resolve the session's machine (`d.mirrorFor`) — none ⇒ `not-mirrored`;
 *  2. throttle per (machine, page socket) 10 s ⇒ `throttled`;
 *  3. `CTM_RELAY_PAGE_RECYCLE === '0'` ⇒ `disabled`;
 *  4. close THIS page socket's viewer link for that machine and open a fresh one (the SAME opener a
 *     first view uses) — other pages' links and the control link are never touched;
 *  5. record `relay-recycle {machine, gapMs, priorLinkAgeMs, code}`.
 */
function recycleViewerLink(ctx, msg, deps) {
  const d = resolveDeps(deps);
  const id = stringOf(msg && (msg.id || msg.sessionId), 200);
  const gapMs = nonNegativeInteger(msg && msg.gapMs);
  const reason = stringOf(msg && msg.reason, 40) || REPLY_REASON;

  const mirrorFor = deps && typeof deps.mirrorFor === 'function' ? deps.mirrorFor : (d && d.mirrorFor);
  const mirror = id && typeof mirrorFor === 'function' ? mirrorFor(id) : null;
  if (!id || !mirror) return finish(ctx, deps, id, false, 'not-mirrored', {});

  const machine = stringOf(mirror.machineInstanceId, 160);
  const now = Number(typeof d.now === 'function' ? d.now() : Date.now());
  const key = throttleKey(machine, ctx);
  const last = _lastRecycle.get(key);
  if (last != null && (now - last) < THROTTLE_MS) return finish(ctx, deps, id, false, 'throttled', { machine, gapMs });

  if (!pageRecycleEnabled(d)) return finish(ctx, deps, id, false, 'disabled', { machine, gapMs });

  const existing = typeof deps.linkFor === 'function' ? deps.linkFor(machine, ctx) : null;
  const priorLinkAgeMs = existing && Number.isFinite(Number(existing.openedAt))
    ? Math.max(0, now - Number(existing.openedAt)) : 0;
  // closeLink retires the old socket in lib/relay-socket-retirement.js, so the box can tell a
  // supersede from a second viewer — the reload path with no reload.
  if (existing && typeof deps.closeLink === 'function') deps.closeLink(existing, d);
  if (typeof deps.ensureViewerLink === 'function') deps.ensureViewerLink(mirror, ctx, d);
  _lastRecycle.set(key, now);

  return finish(ctx, deps, id, true, 'recycled', { machine, gapMs, reason, priorLinkAgeMs });
}

/** Steps 5-6: record the outcome, reply to the asking page socket, return `{ok, code}`. */
function finish(ctx, deps, id, ok, code, details) {
  const d = resolveDeps(deps);
  try {
    // No id ⇒ no session to file the row under (the page sent a frame naming nothing).
    if (id && typeof d.recordDiagnostic === 'function') {
      d.recordDiagnostic(id, 'relay-recycle', { ...details, code });
    }
  } catch {
    // expected: a diagnostics-sink fault must never break the recycle reply
  }
  answer(ctx, deps, id, ok, code);
  return { ok, code };
}

/**
 * The pre-dispatch hook body registered from `installIntercept()` (lib/remote-machine-link.js). It
 * claims ONE type — `relay-recycle` — and returns false for every other frame untouched, so a local
 * keystroke pays nothing. `relay-recycle` is deliberately NOT in `RELAY_TYPES`
 * (lib/remote-machine-link-helpers.js): it is a page→hub request and must never reach `forward()` or
 * a box.
 */
function interceptRecycle(ctx, msg, deps) {
  if (!msg || typeof msg !== 'object' || msg.type !== RECYCLE_TYPE) return false;
  try {
    recycleViewerLink(ctx, msg, deps);
  } catch (error) {
    // REPORT, then stay handled: the type is ours either way — falling through would hand a
    // page→hub control frame to the local handler, which knows nothing about it.
    try {
      const d = resolveDeps(deps);
      if (d.log && typeof d.log.warn === 'function') d.log.warn(`[machine-link] relay-recycle failed: ${error && error.message}`);
    } catch { /* expected: the log itself may be the thing that is gone */ }
    answer(ctx, deps, stringOf(msg && msg.id, 200), false, 'error');
  }
  return true;
}

/** Test seam: the throttle ledger is process-lifetime state. */
function resetForTests() {
  _lastRecycle.clear();
}

module.exports = {
  RECYCLE_TYPE,
  RESULT_TYPE,
  THROTTLE_MS,
  pageRecycleEnabled,
  pageSocketIdentity,
  recycleViewerLink,
  interceptRecycle,
  resetForTests,
};
