'use strict';

// The PURE planner behind the hub relay's per-`view` reconcile.
//
// Why it exists: a hub browser socket declares the sessions it shows with a
// FULL-SET `view` frame on every tab change, but the relay never released the ids the browser
// stopped declaring and never forwarded the frame. The box therefore kept every session the hub
// socket had ever touched as an implied view, park read that union as `isActiveTab`, and a Resume
// was refused with `live_session_cap` while nothing was on screen. (That refusal code no longer
// exists: the live-session count limit was removed, so nothing is refused for count any more. The
// planner this file pins is still what keeps the box's implied view honest.)
//
// This file pins the planner alone: no module state, no socket, no timers, no db.js / server.js.
// The interceptRelay integration lives in
// tests/remote-machine-link-view-intercept.test.js.

const { describe, test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const { planViewReconcile, reassertViewOnStrayFrame, REASSERT_INTERVAL_MS } = require('../lib/remote-machine-link-view');
const { sessionIdsOf, upstreamAttachFrames, RELAY_TYPES, VIEW_TYPES } = require('../lib/remote-machine-link-helpers');
const relayDiag = require('../lib/relay-diagnostics');
// The hub relay's bootstrap-reply route: the RELAY'S OWN send path, so the delivery test measures a
// real write to `link.viewerCtx.ws` rather than trusting a stub. `_sendFrame(ctx, frame, d)` is what
// lib/remote-machine-link.js hands in (`_fanout`'s 5th argument).
const { _string, _frameSessionId, _toHubHop } = require('../lib/remote-machine-link-helpers');
const { createRelayDeliveryCounters } = require('../lib/remote-machine-link-delivery');
const { _sendFrame } = createRelayDeliveryCounters({ _string, _frameSessionId, _toHubHop });
// The box's own WS rule table + the REAL peer-principal resolver — the wake row's admission is
// measured here, never assumed.
const { getWsAuthRule, authorize } = require('../lib/auth-rules');
const { resolveAuthContext } = require('../lib/auth-context');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const link = require('../lib/remote-machine-link');
const linkUsage = require('../lib/remote-link-usage');
const { PREWARM_THROTTLE_MS } = require('../lib/remote-machine-link-view');
const prewarmPage = require('../public/js/core/relay-prewarm');

const M1 = 'machine-alpha';
const M2 = 'machine-beta';

/** A mirror lookup over `<id>@<machine>`-style fixtures: A/B/L are on M1, C is on M2. */
const ON_M1 = new Set(['A', 'B', 'D', 'E']);
const ON_M2 = new Set(['C', 'F']);
function mirrorFor(id) {
  if (ON_M1.has(id)) return { machineInstanceId: M1, machineName: 'Alpha' };
  if (ON_M2.has(id)) return { machineInstanceId: M2, machineName: 'Beta' };
  return null; // a LOCAL session
}

/** A viewer link for `machine` whose `viewers` map is given as `{ id: [ctxs] }`. */
function viewerLink(machine, viewers = {}) {
  const map = new Map();
  for (const [id, ctxs] of Object.entries(viewers)) map.set(id, new Set(ctxs));
  return { kind: 'viewer', machineInstanceId: machine, viewerCtx: null, viewers: map };
}

const CTX = { ws: { clientId: 'tab-1' } };

/** Only the fields the contract names, so an extra field cannot sneak into a pinned shape. */
function summarize(entries) {
  return entries.map((e) => ({
    machineInstanceId: e.machineInstanceId,
    hasLink: !!e.link,
    keep: e.keep,
    drop: e.drop,
    shown: e.shown,
    activeId: e.activeId,
  }));
}

// ---------------------------------------------------------------------------------------------
// The planner's decisions
// ---------------------------------------------------------------------------------------------

test('switching mirror A -> mirror B on the SAME machine keeps B and drops A (one entry)', () => {
  const link = viewerLink(M1, { A: [CTX] });
  const plan = planViewReconcile({ type: 'view', ids: ['B'], activeId: 'B' }, [link], mirrorFor, CTX);
  assert.deepEqual(summarize(plan), [
    { machineInstanceId: M1, hasLink: true, keep: ['B'], drop: ['A'], shown: null, activeId: 'B' },
  ]);
});

test('switching mirror A -> LOCAL L gives one entry, keep [] and drop [A] (the box is told nothing is shown)', () => {
  const link = viewerLink(M1, { A: [CTX] });
  const plan = planViewReconcile({ type: 'view', ids: ['L'], activeId: 'L' }, [link], mirrorFor, CTX);
  assert.deepEqual(summarize(plan), [
    { machineInstanceId: M1, hasLink: true, keep: [], drop: ['A'], shown: null, activeId: '' },
  ]);
});

test('a hidden window (ids:[], shownIds:[A]) keeps nothing and reports shown [A]', () => {
  const link = viewerLink(M1, { A: [CTX] });
  const plan = planViewReconcile({ type: 'view', ids: [], shownIds: ['A'] }, [link], mirrorFor, CTX);
  assert.deepEqual(summarize(plan), [
    { machineInstanceId: M1, hasLink: true, keep: [], drop: ['A'], shown: ['A'], activeId: '' },
  ]);
});

test('two machines yield one entry each, and the activeId lands only on its own machine', () => {
  const links = [viewerLink(M1, {}), viewerLink(M2, {})];
  const plan = planViewReconcile({ type: 'view', ids: ['A', 'C'], activeId: 'C' }, links, mirrorFor, CTX);
  assert.deepEqual(summarize(plan), [
    { machineInstanceId: M1, hasLink: true, keep: ['A'], drop: [], shown: null, activeId: '' },
    { machineInstanceId: M2, hasLink: true, keep: ['C'], drop: [], shown: null, activeId: 'C' },
  ]);
});

test('an id viewed by ANOTHER ctx on the same link never appears in this ctx\'s drop', () => {
  const other = { ws: { clientId: 'tab-2' } };
  const link = viewerLink(M1, { A: [other], B: [CTX, other] });
  const plan = planViewReconcile({ type: 'view', ids: ['D'], activeId: 'D' }, [link], mirrorFor, CTX);
  assert.deepEqual(summarize(plan), [
    { machineInstanceId: M1, hasLink: true, keep: ['D'], drop: ['B'], shown: null, activeId: 'D' },
  ]);
});

test('a machine that only a declared mirror names still yields an entry with link null (the caller opens it)', () => {
  const plan = planViewReconcile({ type: 'view', ids: ['C'], activeId: 'C' }, [], mirrorFor, CTX);
  assert.deepEqual(summarize(plan), [
    { machineInstanceId: M2, hasLink: false, keep: ['C'], drop: [], shown: null, activeId: 'C' },
  ]);
});

test('the declared set is deduped and capped at 64, exactly like sessionIdsOf', () => {
  const many = Array.from({ length: 70 }, () => 'A');
  const plan = planViewReconcile({ type: 'view', ids: many }, [], mirrorFor, CTX);
  assert.deepEqual(plan[0].keep, ['A'], 'deduped');
  const seq = Array.from({ length: 70 }, (_, i) => (i % 2 ? 'A' : 'B'));
  assert.equal(sessionIdsOf({ type: 'view', ids: seq }).length <= 64, true);
  assert.equal(planViewReconcile({ type: 'view', ids: seq }, [], mirrorFor, CTX)[0].keep.length, 2);
});

// ---------------------------------------------------------------------------------------------
// Meta-test — monotonic-growth regression, the failure today's code has.
//
// A declaration is a FULL SET. The invariant the fix must hold: after applying the plan for a
// declaration, the ids whose viewer set contains this ctx must be EXACTLY the ids just declared.
// The legacy model below is what today's `interceptRelay` does — it registers declared mirrors and
// never releases one — and it violates the invariant on the very same sequence.
// ---------------------------------------------------------------------------------------------

/** Deterministic PRNG (mulberry32), so a failure reproduces. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The 40 mirror ids of the meta-test: A0..A39, spread over 3 machines. */
const MACHINES = ['machine-0', 'machine-1', 'machine-2'];
const MIRRORS = Array.from({ length: 40 }, (_, i) => `A${i}`);
function metaMirrorFor(id) {
  const index = MIRRORS.indexOf(id);
  if (index < 0) return null;
  return { machineInstanceId: MACHINES[index % MACHINES.length] };
}

/** This ctx's viewer ids across every link, as a sorted array. */
function viewedIds(links, ctx) {
  const out = [];
  for (const l of links.values()) {
    for (const [id, viewers] of l.viewers) if (viewers.has(ctx)) out.push(id);
  }
  return [...new Set(out)].sort();
}

/** Apply one plan the way `_reconcileView` does, creating a link on the first declared mirror. */
function applyPlan(links, plan, ctx) {
  for (const e of plan) {
    let link = e.link;
    if (!link && (e.keep.length || (e.shown || []).length)) {
      link = { kind: 'viewer', machineInstanceId: e.machineInstanceId, viewerCtx: ctx, viewers: new Map() };
      links.set(e.machineInstanceId, link);
    }
    if (!link) continue;
    for (const id of e.drop) {
      const viewers = link.viewers.get(id);
      if (!viewers) continue;
      viewers.delete(ctx);
      if (viewers.size === 0) link.viewers.delete(id);
    }
    for (const id of e.keep) {
      let viewers = link.viewers.get(id);
      if (!viewers) { viewers = new Set(); link.viewers.set(id, viewers); }
      viewers.add(ctx);
    }
  }
}

/** One seeded declaration of the meta-test sequence (0..6 ids; sometimes a hidden window). */
function declaration(random) {
  const size = Math.floor(random() * 7);
  const ids = [];
  while (ids.length < size) {
    const id = MIRRORS[Math.floor(random() * MIRRORS.length)];
    if (!ids.includes(id)) ids.push(id);
  }
  const msg = { type: 'view', ids };
  msg.activeId = ids.length && random() >= 0.15 ? ids[0] : '';
  if (random() < 0.2) msg.shownIds = ids.slice(0, 1); // a hidden window styles: ids + shownIds
  return msg;
}

/** Today's behaviour: register every declared mirror; never release, never forward. */
function applyLegacy(links, msg, ctx, mirrorForFn) {
  for (const id of sessionIdsOf({ type: 'view', ids: msg.ids })) {
    const mirror = mirrorForFn(id);
    if (!mirror) continue;
    let link = links.get(mirror.machineInstanceId);
    if (!link) { link = { kind: 'viewer', machineInstanceId: mirror.machineInstanceId, viewerCtx: ctx, viewers: new Map() }; links.set(mirror.machineInstanceId, link); }
    let viewers = link.viewers.get(id);
    if (!viewers) { viewers = new Set(); link.viewers.set(id, viewers); }
    viewers.add(ctx);
  }
}

test('meta: 200 seeded declarations — the viewer set equals the last declared set exactly', () => {
  const random = seeded(20261109);
  const ctx = { ws: { clientId: 'meta' } };
  const links = new Map();
  for (let step = 0; step < 200; step += 1) {
    const msg = declaration(random);
    const owned = [...links.values()];
    applyPlan(links, planViewReconcile(msg, owned, metaMirrorFor, ctx), ctx);
    assert.deepEqual(viewedIds(links, ctx), [...new Set(msg.ids)].sort(),
      `declaration ${step} (ids=${JSON.stringify(msg.ids)}) left a stale viewer behind`);
  }
});

test('meta: the SAME sequence violates the invariant under today\'s register-only behaviour', () => {
  const random = seeded(20261109);
  const ctx = { ws: { clientId: 'meta' } };
  const links = new Map();
  let violations = 0;
  for (let step = 0; step < 200; step += 1) {
    const msg = declaration(random);
    applyLegacy(links, msg, ctx, metaMirrorFor);
    if (JSON.stringify(viewedIds(links, ctx)) !== JSON.stringify([...new Set(msg.ids)].sort())) violations += 1;
  }
  assert.ok(violations > 0, 'the pre-fix behaviour must leak viewers (it never releases)');
  assert.equal(viewedIds(links, ctx).length, 40, 'and it accumulates every mirror id the socket ever declared');
});

// ---------------------------------------------------------------------------------------------
// `reassertViewOnStrayFrame`: the box streamed a content frame for a session this link
// declares no viewer for, so it still believes the hub shows it. Count the stray frame and re-send
// the link's last full-set `view` at most once per REASSERT_INTERVAL_MS per link.
//
// Pure by injection: a plain link object, a plain deps object (`now` + the relay's `sendUpstream`),
// and the module's own relay-diagnostics counters. No socket, no timers, no wall clock.
// ---------------------------------------------------------------------------------------------

const MACHINE = 'machine-stray';
const VIEW = Object.freeze({ type: 'view', ids: ['A'], activeId: 'A', reason: 'hub-view' });

function strayHarness({ lastView = VIEW, now = 1000, sendOk = true } = {}) {
  const sent = [];
  const link = { kind: 'viewer', machineInstanceId: MACHINE, lastView };
  const d = {
    now: () => now,
    sendUpstream: (target, frame) => { sent.push({ target, frame }); return sendOk; },
  };
  return { link, d, sent, at: (ms) => { now = ms; } };
}

test('a content frame for an unviewed session re-sends lastView once and counts it', () => {
  relayDiag.resetRelayDiagnostics();
  const h = strayHarness();
  assert.equal(reassertViewOnStrayFrame(h.link, { type: 'frame', id: 'A', seq: 4 }, 'A', h.d), true);
  assert.deepEqual(h.sent, [{ target: h.link, frame: VIEW }], 'exactly the link\'s last full-set view went upstream');
  assert.equal(h.link.lastViewReassertAt, 1000, 'the per-link window is armed from d.now()');
  const { frameNoViewer } = relayDiag.relayDiagnostics();
  assert.deepEqual(frameNoViewer, { count: 1, reasserted: 1, last: { at: 1000, machineInstanceId: MACHINE, sessionId: 'A' } });
  relayDiag.resetRelayDiagnostics();
});

test('a second stray frame inside 2000 ms counts but sends nothing; the one after it sends again', () => {
  relayDiag.resetRelayDiagnostics();
  const h = strayHarness();
  reassertViewOnStrayFrame(h.link, { type: 'frame', id: 'A', seq: 1 }, 'A', h.d);

  h.at(1000 + REASSERT_INTERVAL_MS - 1);
  assert.equal(reassertViewOnStrayFrame(h.link, { type: 'frame', id: 'A', seq: 2 }, 'A', h.d), false);
  assert.equal(h.sent.length, 1, '1999 ms is inside the window');
  assert.equal(relayDiag.relayDiagnostics().frameNoViewer.count, 2, 'the stray frame is still counted');
  assert.equal(relayDiag.relayDiagnostics().frameNoViewer.reasserted, 1);

  h.at(1000 + REASSERT_INTERVAL_MS);
  assert.equal(reassertViewOnStrayFrame(h.link, { type: 'frame-v2', id: 'A', seq: 3 }, 'A', h.d), true);
  assert.equal(h.sent.length, 2, 'at exactly 2000 ms the next stray frame re-asserts');
  assert.equal(relayDiag.relayDiagnostics().frameNoViewer.reasserted, 2);
  relayDiag.resetRelayDiagnostics();
});

test('a NON-content type sends no view and is not counted as CONTENT (the stray family counts it by type instead)', () => {
  relayDiag.resetRelayDiagnostics();
  const h = strayHarness();
  for (const frame of [{ type: 'terminal-dirty', id: 'A' }, { type: 'resize-result', id: 'A' }, { type: 'sessions' }]) {
    assert.equal(reassertViewOnStrayFrame(h.link, frame, 'A', h.d), false);
  }
  assert.deepEqual(h.sent, [], 'only frame/frame-v2 mean "the box thinks you watch it"');
  assert.equal(relayDiag.relayDiagnostics().frameNoViewer.count, 0, 'the content counter is untouched');
  // `h.link` has no `viewerCtx` (a bare planner fixture), so nothing was delivered — but the
  // frames are no longer invisible: they are counted by type in the stray family.
  assert.deepEqual(relayDiag.relayDiagnostics().strayNoViewer,
    { count: 3, delivered: 0, byType: { 'terminal-dirty': 1, 'resize-result': 1, sessions: 1 }, last: { at: 1000, machineInstanceId: MACHINE, sessionId: 'A', type: 'sessions', delivered: false } });
  relayDiag.resetRelayDiagnostics();
});

test('with no lastView the stray frame is counted and nothing is re-sent', () => {
  relayDiag.resetRelayDiagnostics();
  const h = strayHarness({ lastView: null });
  assert.equal(reassertViewOnStrayFrame(h.link, { type: 'frame', id: 'A', seq: 1 }, 'A', h.d), false);
  assert.deepEqual(h.sent, []);
  assert.equal(relayDiag.relayDiagnostics().frameNoViewer.count, 1, 'the count is the contract');
  assert.equal(relayDiag.relayDiagnostics().frameNoViewer.reasserted, 0);
  relayDiag.resetRelayDiagnostics();
});

test('a re-assert that did NOT cross (link still dialing) is not counted and does not arm the window', () => {
  relayDiag.resetRelayDiagnostics();
  const h = strayHarness({ sendOk: false });
  assert.equal(reassertViewOnStrayFrame(h.link, { type: 'frame', id: 'A', seq: 1 }, 'A', h.d), false);
  assert.equal(h.link.lastViewReassertAt, undefined, 'nothing was sent, so no window was armed');
  assert.equal(relayDiag.relayDiagnostics().frameNoViewer.count, 1);
  assert.equal(relayDiag.relayDiagnostics().frameNoViewer.reasserted, 0);

  h.d.sendUpstream = () => { h.sent.push({}); return true; };
  assert.equal(reassertViewOnStrayFrame(h.link, { type: 'frame', id: 'A', seq: 2 }, 'A', h.d), true,
    'the very next stray frame retries, because no window was armed');
  assert.equal(relayDiag.relayDiagnostics().frameNoViewer.reasserted, 1);
  relayDiag.resetRelayDiagnostics();
});

beforeEach(() => {
  relayDiag.resetRelayDiagnostics();
});

// ---------------------------------------------------------------------------------------------
// Hub relay bootstrap-reply route — a terminal-bootstrap HANDSHAKE REPLY for a session this
// link declares no viewer for is DELIVERED to the link's own page socket, never dropped.
//
// The bug: a hub page switched tabs while a bootstrap was in flight, so
// its full-set `view` released s1's viewer entry; the box's reply — addressed to that very page
// socket — arrived after the release and `_fanout`'s no-viewer branch discarded it, leaving the
// page's terminal-bootstrap client in `await-ready` until its 12 s attempt deadline. The box sends
// these frames on the VIEWER link only (whose `viewerCtx` is exactly one hub page — see `_newLink` /
// `releaseSocket` in lib/remote-machine-link.js), so the relay can always deliver the one requestor's
// own reply. A CONTROL link is shared by many sockets and has no single owner.
//
// `hubCtx` below is the relay's REAL send path (`_sendFrame(ctx, frame, d)` from
// lib/remote-machine-link-delivery.js, the same function lib/remote-machine-link.js hands in), so
// the delivery test measures a write to `link.viewerCtx.ws` rather than trusting a stub.
// ---------------------------------------------------------------------------------------------

const BOOTSTRAP_MACHINE = 'machine-bootstrap';
// The box -> client bootstrap handshake replies (public/js/protocol.js:703-722, all `s2c`) plus the
// route-dead remedy `terminal-route-rebootstrap` (protocol.js:768), which the box unicasts to the ONE
// reporting socket (server/parts/36-image-delivery.js:139 `wsOutbound._wsSend(ws, …)`, called from
// lib/attachment-reconciler-wiring.js:262 with that socket) — the same class as the handshake replies.
const BOOTSTRAP_TYPES = Object.freeze([
  'terminal-bootstrap-result',
  'terminal-bootstrap-ready',
  'terminal-bootstrap-flush-complete',
  'terminal-bootstrap-failed',
  'terminal-route-rebootstrap',
]);

/** One hub page socket: `_sendToCtx` needs BOTH `ctx.send` and `ctx.ws.readyState === 1`. */
function pageSocket(clientId) {
  const writes = [];
  const ctx = { ws: { clientId, readyState: 1 }, send: (payload) => { writes.push(payload); return 'sent'; } };
  return { ctx, writes, frames: () => writes.map((p) => JSON.parse(p)) };
}

/** A stray-frame harness whose `viewers` map has NO entry for the session (the tab switch released it). */
function replyHarness({ kind = 'viewer', ownPage = true } = {}) {
  const page = pageSocket('tab-owner');
  const calls = [];
  const link = {
    kind,
    machineInstanceId: BOOTSTRAP_MACHINE,
    viewerCtx: ownPage ? page.ctx : null,
    viewers: new Map(),
    lastView: { type: 'view', ids: ['s9'], activeId: 's9', reason: 'hub-view' },
  };
  const sentUpstream = [];
  const d = { now: () => 500, sendUpstream: (target, frame) => { sentUpstream.push({ target, frame }); return true; } };
  // The relay's own send, recorded so the CALLED ctx and the WRITTEN payload are both checked.
  const sendFrame = (ctx, frame, d2) => { calls.push({ ctx, frame }); return _sendFrame(ctx, frame, d2); };
  return { link, page, d, calls, sendFrame, sentUpstream };
}

test('a bootstrap handshake reply reaches the viewer link\'s own page socket exactly once', () => {
  for (const type of BOOTSTRAP_TYPES) {
    relayDiag.resetRelayDiagnostics();
    const h = replyHarness();
    const frame = { type, id: 's1', baseSeq: 3 };
    assert.equal(reassertViewOnStrayFrame(h.link, frame, 's1', h.d, h.sendFrame), true, `${type}: the reply is delivered`);
    assert.equal(h.calls.length, 1, `${type}: the relay's send ran exactly once`);
    assert.equal(h.calls[0].ctx, h.page.ctx, `${type}: to link.viewerCtx — the one page that owns this viewer link`);
    assert.equal(h.page.writes.length, 1, `${type}: exactly one write to link.viewerCtx.ws`);
    assert.deepEqual(h.page.frames()[0], frame, `${type}: unchanged apart from what _sendFrame does`);
    assert.deepEqual(h.sentUpstream, [], `${type}: a handshake reply is not view content — nothing re-asserted`);
    const { strayNoViewer } = relayDiag.relayDiagnostics();
    assert.equal(strayNoViewer.count, 1, `${type}: counted`);
    assert.equal(strayNoViewer.delivered, 1, `${type}: as DELIVERED`);
    assert.deepEqual(strayNoViewer.byType, { [type]: 1 });
    assert.deepEqual(strayNoViewer.last,
      { at: 500, machineInstanceId: BOOTSTRAP_MACHINE, sessionId: 's1', type, delivered: true });
  }
  relayDiag.resetRelayDiagnostics();
});

test('a CONTROL link has no owner — the same reply is dropped, and the drop is counted', () => {
  relayDiag.resetRelayDiagnostics();
  const h = replyHarness({ kind: 'control', ownPage: false });
  assert.equal(reassertViewOnStrayFrame(h.link, { type: 'terminal-bootstrap-ready', id: 's1', baseSeq: 3 }, 's1', h.d, h.sendFrame), false);
  assert.deepEqual(h.calls, [], 'nothing was sent');
  assert.deepEqual(h.page.writes, []);
  const { strayNoViewer } = relayDiag.relayDiagnostics();
  assert.equal(strayNoViewer.count, 1, 'the drop is no longer invisible');
  assert.equal(strayNoViewer.delivered, 0);
  assert.deepEqual(strayNoViewer.byType, { 'terminal-bootstrap-ready': 1 });
  assert.deepEqual(strayNoViewer.last,
    { at: 500, machineInstanceId: BOOTSTRAP_MACHINE, sessionId: 's1', type: 'terminal-bootstrap-ready', delivered: false });
  relayDiag.resetRelayDiagnostics();
});

test('a non-content, non-handshake frame with no viewer is counted with its type and not sent', () => {
  relayDiag.resetRelayDiagnostics();
  const h = replyHarness();
  for (const frame of [{ type: 'terminal-dirty', id: 's1' }, { type: 'resize-result', id: 's1' }]) {
    assert.equal(reassertViewOnStrayFrame(h.link, frame, 's1', h.d, h.sendFrame), false);
  }
  assert.deepEqual(h.calls, [], 'only the bootstrap handshake replies route to the viewer link');
  const { strayNoViewer } = relayDiag.relayDiagnostics();
  assert.equal(strayNoViewer.count, 2);
  assert.equal(strayNoViewer.delivered, 0);
  assert.deepEqual(strayNoViewer.byType, { 'terminal-dirty': 1, 'resize-result': 1 });
  relayDiag.resetRelayDiagnostics();
});

test('a content frame with no viewer keeps today\'s behaviour — counted, re-asserted, never delivered', () => {
  relayDiag.resetRelayDiagnostics();
  const h = replyHarness();
  assert.equal(reassertViewOnStrayFrame(h.link, { type: 'frame', id: 's1', seq: 4 }, 's1', h.d, h.sendFrame), true);
  assert.deepEqual(h.calls, [], 'content never goes to the page through this path');
  assert.deepEqual(h.page.writes, []);
  assert.deepEqual(h.sentUpstream, [{ target: h.link, frame: h.link.lastView }]);
  const snap = relayDiag.relayDiagnostics();
  assert.equal(snap.frameNoViewer.count, 1, 'content keeps its own counter');
  assert.deepEqual(snap.strayNoViewer, { count: 0, delivered: 0, byType: {}, last: null }, 'and not the stray family');
  relayDiag.resetRelayDiagnostics();
});

test('guard: an upstream frame with no type is neither delivered nor counted', () => {
  relayDiag.resetRelayDiagnostics();
  const h = replyHarness();
  assert.equal(reassertViewOnStrayFrame(h.link, { id: 's1' }, 's1', h.d, h.sendFrame), false);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(relayDiag.relayDiagnostics().strayNoViewer, { count: 0, delivered: 0, byType: {}, last: null });
  relayDiag.resetRelayDiagnostics();
});

// ---------------------------------------------------------------------------------------------
// The viewer-link ATTACH BUNDLE, and the two membership questions this file
// settles by measurement rather than by guess:
//
//   * `wake` is ALREADY a RELAY_TYPES member — the allowlist needed no change (one emission
//     added; no box-side change). It is deliberately NOT a VIEW_TYPES member: a browser `wake` must
//     stay a plain verbatim forward (lib/remote-machine-link.js's forward path), and classifying it as
//     a view would synthesise a SECOND attach bundle beside the frame it is already carrying.
//   * `stepUp: 'remote'` on the wake row (lib/auth-rules/init/01.js:145) does NOT refuse the relay
//     socket: the `peerControl` early-ok (lib/auth-rules/parts/01-rule.js:127) returns before the
//     stepUp branch (:135), and the relay socket really is a peer-control principal — so the
//     fallback (carrying autoStartRestore on the synthesized attach) is NOT needed.
// ---------------------------------------------------------------------------------------------

const PEER_ID = 'hub-laptop-peer';
const PEER_TOKEN = 'peer-bearer-token';
const PEER_ENV = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [PEER_ID]: PEER_TOKEN }) };
// The relay leg: the box sees the SSH forward on 127.0.0.1 with the tunnel's forwarding markers, the
// shape packages/shared/request-provenance.js refuses to call loopback.
const RELAY_MARKERS = { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' };

function getAuthToken(req, url) {
  const header = String(req?.headers?.authorization || '');
  const bearer = /^bearer\s+(\S+)/i.exec(header);
  if (bearer) return bearer[1];
  return url?.searchParams?.get('token') || null;
}

/** The peer-control principal, minted by the REAL resolver (never a hand-built scope Set). */
function peerPrincipal() {
  return resolveAuthContext({
    method: 'GET',
    url: '/ws',
    headers: { host: 'box.example:3456', ...RELAY_MARKERS, authorization: `Bearer ${PEER_TOKEN}`, 'x-ctm-sync-peer': PEER_ID },
    socket: { remoteAddress: '127.0.0.1' },
  }, new URL('http://box.example:3456/ws'), {
    config: {}, env: PEER_ENV, getAuthToken, isLocalhost: isLoopbackRequest,
  });
}

test('the attach bundle is attach + keyframe-req + wake — the same session id, in that order', () => {
  const frames = upstreamAttachFrames('sess-1', 'hub-view');

  assert.deepEqual(frames.map((f) => f.type), ['attach', 'keyframe-req', 'wake'], 'order is the contract');
  assert.deepEqual(frames[0], { type: 'attach', id: 'sess-1' }, 'the bare attach is unchanged');
  assert.deepEqual(frames[2], { type: 'wake', id: 'sess-1' }, 'the wake the box resumes on');
  for (const frame of frames) assert.equal(frame.id, 'sess-1', 'all three name the one session');
  assert.equal(frames[1].requestToken, 'hub-link-sess-1', 'the keyframe request keeps its token shape');
  assert.equal(frames[1].reason, 'hub-view', 'and its reason is the caller’s');
  assert.equal(upstreamAttachFrames('s', '').at(1).reason, 'hub-link', 'an absent reason keeps the old default');
  assert.equal(upstreamAttachFrames('s', 'r'.repeat(80)).at(1).reason.length, 48, 'and it is still truncated to 48');
});

test('`wake` is already on RELAY_TYPES and deliberately NOT on VIEW_TYPES', () => {
  assert.equal(RELAY_TYPES.has('wake'), true, 'the relay already carried it — no allowlist change was needed');
  assert.equal(VIEW_TYPES.has('wake'), false,
    'a browser wake stays a verbatim forward; a view classification would synthesise a second bundle beside it');
  assert.equal(VIEW_TYPES.has('wake-resync'), true, 'its resync sibling is untouched');
  assert.equal(RELAY_TYPES.has('wake-resync'), true);
});

test('the wake row admits the relay socket — no passkey ceremony for any scoped caller', () => {
  const rule = getWsAuthRule('wake');
  assert.ok(rule, 'the box has a WS rule row for `wake` (lib/auth-rules/init/01.js:145)');
  assert.equal(rule.peerControl, true, 'the row is a peerControl row');
  assert.equal(rule.stepUp, 'remote', 'its retired stepUp field is kept for the rule-ledger diff');

  const peer = peerPrincipal();
  assert.equal(peer.authenticated, true, 'the relay bearer authenticates');
  assert.equal(peer.isLoopback, false, 'the relay shape is never loopback');
  assert.equal(peer.scopes.has('peer-control'), true, 'and it holds the peer-control capability');

  assert.equal(authorize(peer, rule, { enforceStepUp: true }).ok, true,
    'the wake frame is admitted: lib/auth-rules/parts/01-rule.js returns early for a peer-control holder');
  // Step-up retired: `options.enforceStepUp` is no longer consulted, so an admin
  // device token (no peer-control, no fresh step-up) that holds the row's `respond` scope is admitted too.
  const admin = authorize({ authenticated: true, isLoopback: false, scopes: new Set(['admin']), stepUpFresh: false }, rule,
    { enforceStepUp: true });
  assert.equal(admin.ok, true, 'no passkey ceremony: an admin device token is admitted');
  assert.equal(admin.code, undefined, 'and the retired code is never returned');
  // The row is still not simply open: a caller with neither `respond` nor `admin` is refused.
  const unscoped = authorize({ authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: true }, rule,
    { enforceStepUp: true });
  assert.equal(unscoped.ok, false, 'a caller without the row scope is still refused');
  assert.equal(unscoped.code, 'insufficient_scope', 'with the row-scope refusal, not a passkey one');
});

// =================================================================================================
// The former `remote-link-warm-hold` test file, folded in to stay under the test-file ceiling. Every case keeps its name;
// its fixtures and hooks are scoped to this describe.
// =================================================================================================
describe('remote-link-warm-hold', () => {
  // Hub desktop parity: a VIEWER link that loses its last viewer holds `warm` for 15 min
  // instead of closing at 60 s; a hidden window keeps that hold; a page→hub `relay-prewarm` dials the
  // box's viewer link ahead of the click; and the page sends at most one prewarm per box per 10 s.
  //
  // Hermetic, like tests/remote-machine-link-view-intercept.test.js: an injected WebSocket, an injected
  // fake clock (NO real sleep) and an injected mirror lookup — never db.js / server.js, never a socket.

  const M = 'box-a.example';
  const M2 = 'box-b';
  const MIN = 60_000;

  class FakeBoxSocket extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.sent = [];
      this.closed = false;
      FakeBoxSocket.instances.push(this);
    }

    send(raw) { this.sent.push(JSON.parse(raw)); }

    ping(data) { this.emit('pong', data); } // a live box answers every heartbeat, so the link never force-reconnects

    close() { this.closed = true; this.emit('close'); }

    terminate() {}

    hello() { this.emit('message', Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'e1' } }))); }
  }
  FakeBoxSocket.instances = [];

  /** A fake clock: timers fire in due order when `advance(ms)` moves time past them. */
  function fakeClock() {
    let now = 1_000_000;
    let seq = 0;
    const timers = new Map();
    const add = (fn, ms, interval) => { const id = ++seq; timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0), ms, interval }); return id; };
    const clear = (id) => { timers.delete(id); };
    return {
      now: () => now,
      setTimeoutFn: (fn, ms) => add(fn, ms, false),
      clearTimeoutFn: clear,
      setIntervalFn: (fn, ms) => add(fn, ms, true),
      clearIntervalFn: clear,
      advance(ms) {
        const target = now + ms;
        for (;;) {
          let next = null;
          for (const [id, t] of timers) if (t.at <= target && (!next || t.at < next[1].at)) next = [id, t];
          if (!next) break;
          const [id, t] = next;
          now = t.at;
          if (t.interval) t.at = now + Math.max(1, Number(t.ms) || 1); else timers.delete(id);
          t.fn();
        }
        now = target;
      },
    };
  }

  let _ctxSeq = 0;
  function fakeCtx(id) {
    _ctxSeq += 1;
    const ws = new EventEmitter();
    ws.readyState = 1;
    ws.clientId = `client-${id}`;
    ws.socketGeneration = _ctxSeq;
    ws.bufferedAmount = 0;
    ws.send = () => {};
    return { ws, send: () => {} };
  }

  /** `A`/`B` are box sessions on M, `C` on M2; `L` is a LOCAL session (no mirror). */
  function makeDeps(clock, env = {}) {
    const mirrors = new Map([
      ['A', { machineInstanceId: M, machineName: 'Box A' }],
      ['B', { machineInstanceId: M, machineName: 'Box A' }],
      ['C', { machineInstanceId: M2, machineName: 'Box B' }],
    ]);
    return {
      env: { CTM_INSTANCE_TAG: 'ctm-hub', ...env },
      random: () => 0.5,
      WebSocket: FakeBoxSocket,
      authHeaders: () => ({ Authorization: 'Bearer peer-token' }),
      machineRow: (id) => ([M, M2].includes(id) ? { instanceId: id, displayName: 'Box', url: 'http://127.0.0.1:9', enabled: true, health: 'reachable' } : null),
      mirrorFor: (id) => mirrors.get(id) || null,
      log: { warn() {} },
      ...clock,
    };
  }

  /** View `id` on this socket, finish the dial, and return the (ready) viewer link. */
  function viewAndReady(ctx, deps, id = 'A', machine = M) {
    link.interceptRelay(ctx, { type: 'view', ids: [id], activeId: id }, deps);
    FakeBoxSocket.instances[FakeBoxSocket.instances.length - 1].hello();
    return link.linkFor(machine, ctx);
  }

  beforeEach(() => {
    FakeBoxSocket.instances = [];
    link._resetForTests();
  });

  test('after the last viewer leaves the link is open at 60 s and at 14 min, and closed at 15 min + ε', () => {
    const clock = fakeClock();
    const deps = makeDeps(clock);
    const ctx = fakeCtx('t1');
    const l = viewAndReady(ctx, deps);
    link.interceptRelay(ctx, { type: 'view', ids: ['L'] }, deps); // switched to a local session
    assert.equal(linkUsage.hasViewers(l), false);
    assert.deepEqual(linkUsage.heldPurposes(l), ['warm']);
    clock.advance(MIN + 1);
    assert.equal(l.closed, false, 'the 60 s idle close no longer applies to a viewer link');
    clock.advance(13 * MIN);
    assert.equal(l.closed, false, 'still warm at 14 min');
    assert.equal(FakeBoxSocket.instances.length, 1, 'held on the ORIGINAL socket: no redial while warm');
    clock.advance(MIN + 5);
    assert.equal(l.closed, true, 'closed once the 15 min warm hold expires');
    assert.equal(linkUsage.VIEWER_WARM_IDLE_MS, 15 * MIN);
  });

  test('a view at 5 min reuses the SAME link object (no dial) and cancels the warm timer', () => {
    const clock = fakeClock();
    const deps = makeDeps(clock);
    const ctx = fakeCtx('t2');
    const l = viewAndReady(ctx, deps);
    link.interceptRelay(ctx, { type: 'view', ids: ['L'] }, deps);
    clock.advance(5 * MIN);
    const dials = FakeBoxSocket.instances.length;
    link.interceptRelay(ctx, { type: 'view', ids: ['B'], activeId: 'B' }, deps);
    assert.equal(FakeBoxSocket.instances.length, dials, 'no new dial');
    assert.equal(link.linkFor(M, ctx), l, 'the same link object');
    assert.equal(l.warmTimer, null, 'the warm timer is cancelled');
    assert.deepEqual(linkUsage.heldPurposes(l), [], 'the viewer is the user now');
    clock.advance(30 * MIN);
    assert.equal(l.closed, false, 'a viewed link never closes');
  });

  test('window-hidden with shownIds gives zero viewers and a warm hold; the view coming back at 10 min dials nothing', () => {
    const clock = fakeClock();
    const deps = makeDeps(clock);
    const ctx = fakeCtx('t3');
    const l = viewAndReady(ctx, deps, 'A');
    link.interceptRelay(ctx, { type: 'view', ids: [], shownIds: ['A'], reason: 'window-hidden' }, deps);
    assert.equal(linkUsage.hasViewers(l), false, 'no frames stream to a hidden page');
    assert.deepEqual(linkUsage.heldPurposes(l), ['warm']);
    clock.advance(10 * MIN);
    assert.equal(l.closed, false);
    const dials = FakeBoxSocket.instances.length;
    link.interceptRelay(ctx, { type: 'view', ids: ['A'], activeId: 'A', reason: 'window-visible' }, deps);
    assert.equal(FakeBoxSocket.instances.length, dials, 'no redial on return');
    assert.equal(link.linkFor(M, ctx), l);
    assert.equal(linkUsage.hasViewers(l), true);
  });

  test('repeated declarations do not extend the warm deadline of a box nobody views', () => {
    const clock = fakeClock();
    const deps = makeDeps(clock);
    const ctx = fakeCtx('t3b');
    const l = viewAndReady(ctx, deps, 'A');
    link.interceptRelay(ctx, { type: 'view', ids: ['L'] }, deps);
    for (let i = 0; i < 16; i += 1) {
      clock.advance(MIN);
      link.interceptRelay(ctx, { type: 'view', ids: ['L'] }, deps); // every tab switch re-touches the owned link
    }
    assert.equal(l.closed, true, 'the deadline counts from the last viewer leaving, not from the last declaration');
  });

  test('a socket close still closes its viewer link immediately (and drops the warm timer)', () => {
    const clock = fakeClock();
    const deps = makeDeps(clock);
    const ctx = fakeCtx('t4');
    const l = viewAndReady(ctx, deps);
    link.interceptRelay(ctx, { type: 'view', ids: ['L'] }, deps);
    assert.ok(l.warmTimer);
    ctx.ws.emit('close');
    assert.equal(l.closed, true);
    assert.equal(l.warmTimer, null);
    assert.deepEqual(linkUsage.heldPurposes(l), []);
  });

  test('with CTM_HUB_DESKTOP_PARITY=0 the close happens at 60 s', () => {
    const clock = fakeClock();
    const deps = makeDeps(clock, { CTM_HUB_DESKTOP_PARITY: '0' });
    const ctx = fakeCtx('t5');
    const l = viewAndReady(ctx, deps);
    link.interceptRelay(ctx, { type: 'view', ids: ['L'] }, deps);
    assert.deepEqual(linkUsage.heldPurposes(l), []);
    clock.advance(MIN - 10);
    assert.equal(l.closed, false);
    clock.advance(20);
    assert.equal(l.closed, true);
    assert.equal(linkUsage.parityEnabled({ CTM_HUB_DESKTOP_PARITY: '0' }), false);
    assert.equal(linkUsage.parityEnabled({}), true, 'default ON');
  });

  test('a control link (no per-socket identity) keeps the 60 s idle close', () => {
    const clock = fakeClock();
    const deps = makeDeps(clock);
    const control = link.openLink(M, deps);
    link.viewSession(control, 'A', null, deps);
    link.releaseViewer(control, 'A', null, deps);
    assert.deepEqual(linkUsage.heldPurposes(control), []);
    clock.advance(MIN + 1);
    assert.equal(control.closed, true);
  });

  test('lib/remote-machine-link.js stays within its 1,500-line cap', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', 'lib', 'remote-machine-link.js'), 'utf8');
    assert.ok(text.split('\n').length - (text.endsWith('\n') ? 1 : 0) <= 1500);
  });

  test('relay-prewarm for a box session with no link dials once and holds warm', () => {
    const clock = fakeClock();
    const deps = makeDeps(clock);
    const ctx = fakeCtx('p1');
    assert.equal(link.interceptRelay(ctx, { type: 'relay-prewarm', id: 'A' }, deps), true, 'claimed, never handed to the local handler');
    assert.equal(FakeBoxSocket.instances.length, 1, 'one dial');
    const l = link.linkFor(M, ctx);
    assert.ok(l && l.kind === 'viewer');
    assert.deepEqual(linkUsage.heldPurposes(l), ['warm']);
    FakeBoxSocket.instances[0].hello();
    assert.equal(FakeBoxSocket.instances[0].sent.some((f) => f.type === 'relay-prewarm'), false, 'never forwarded to the box');
    clock.advance(14 * MIN);
    assert.equal(l.closed, false);
    // The click that follows reuses the prewarmed link.
    link.interceptRelay(ctx, { type: 'view', ids: ['A'], activeId: 'A' }, deps);
    assert.equal(FakeBoxSocket.instances.length, 1, 'the click does not redial');
    assert.equal(link.linkFor(M, ctx), l);
  });

  test('a local session id (and a peer socket, and the flag off) is ignored', () => {
    const clock = fakeClock();
    const deps = makeDeps(clock);
    assert.equal(link.interceptRelay(fakeCtx('p2'), { type: 'relay-prewarm', id: 'L' }, deps), true);
    const peer = fakeCtx('p2-peer');
    peer.ws.peerLink = true;
    peer.ws.auth = { peerInstanceId: 'peer-A', scopes: new Set(['sync', 'peer-control']), source: 'sync-peer-token' };
    assert.equal(link.interceptRelay(peer, { type: 'relay-prewarm', id: 'A' }, deps), true);
    const off = makeDeps(clock, { CTM_HUB_DESKTOP_PARITY: '0' });
    assert.equal(link.interceptRelay(fakeCtx('p2-off'), { type: 'relay-prewarm', id: 'A' }, off), true);
    assert.equal(FakeBoxSocket.instances.length, 0, 'nothing dialled');
    assert.equal(link.listLinks().length, 0);
  });

  test('10 prewarms for one box within 5 s cause at most one ensure', () => {
    const clock = fakeClock();
    const deps = makeDeps(clock);
    const ctx = fakeCtx('p3');
    let ensures = 0;
    const { prewarmViewerLink } = require('../lib/remote-machine-link-view');
    const ensure = (mirror, c, d) => { ensures += 1; return link.interceptRelay(c, { type: 'wake', id: 'A' }, d) && link.linkFor(mirror.machineInstanceId, c); };
    for (let i = 0; i < 10; i += 1) {
      prewarmViewerLink(ctx, { type: 'relay-prewarm', id: i % 2 ? 'A' : 'B' }, deps, ensure);
      clock.advance(400);
    }
    assert.equal(ensures, 1);
    clock.advance(PREWARM_THROTTLE_MS);
    prewarmViewerLink(ctx, { type: 'relay-prewarm', id: 'A' }, deps, ensure);
    assert.equal(ensures, 2, 'the throttle window reopens after 5 s');
    prewarmViewerLink(ctx, { type: 'relay-prewarm', id: 'C' }, deps, ensure);
    assert.equal(ensures, 3, 'another box has its own window');
  });

  test('the page sends at most one prewarm per box per 10 s, and none for a local session', () => {
    let now = 0;
    const sent = [];
    const machines = { A: M, B: M, C: M2, L: '' };
    const p = prewarmPage.createPrewarmer({ now: () => now, send: (f) => { sent.push(f); return true; }, machineOf: (id) => machines[id] || '' });
    for (let i = 0; i < 20; i += 1) { p.onIntent(i % 2 ? 'A' : 'B'); now += 400; }
    assert.deepEqual(sent, [{ type: 'relay-prewarm', id: 'B' }], 'one frame for box M in 8 s');
    p.onIntent('L');
    p.onIntent('C');
    assert.deepEqual(sent.map((f) => f.id), ['B', 'C']);
    now = 10_000;
    p.onIntent('A');
    assert.deepEqual(sent.map((f) => f.id), ['B', 'C', 'A'], 'the window reopens at 10 s');
    assert.equal(prewarmPage.PAGE_THROTTLE_MS, 10_000);
  });

  test('attach delegates hover/focus on box rows and tabs to one prewarm, and skips a hidden page', () => {
    const listeners = {};
    const sent = [];
    const rows = new Map([['A', { meta: { machine: M } }], ['L', { meta: {} }]]);
    const page = {
      document: { hidden: false },
      _ws: { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) },
      _ctmState: { sessions: rows },
      sessionMachineFacts: (row) => ({ machine: String((row.meta && row.meta.machine) || ''), self: false }),
    };
    const api = prewarmPage.install(page);
    const root = { addEventListener: (type, fn) => { listeners[type] = fn; } };
    assert.equal(api.attach(root), true);
    assert.equal(api.attach(root), false, 'idempotent');
    const target = (id) => ({ closest: (sel) => (sel === prewarmPage.TARGET_SELECTOR ? { dataset: { sessionId: id } } : null) });
    listeners.mouseover({ target: target('L') });
    assert.equal(sent.length, 0, 'a local session is never prewarmed');
    page.document.hidden = true;
    listeners.focusin({ target: target('A') });
    assert.equal(sent.length, 0, 'a hidden page sends nothing');
    page.document.hidden = false;
    listeners.focusin({ target: target('A') });
    listeners.mouseover({ target: target('A') });
    assert.deepEqual(sent, [{ type: 'relay-prewarm', id: 'A' }]);
  });
});

// ---------------------------------------------------------------------------------------------
// A page that RE-ATTACHES
// (a hub restart, a socket reconnect) is handed the link's CURRENT frame on the spot, instead of
// waiting for the next state/tier edge with "<box> unreachable since …" still on screen. `viewSession`
// is the ONE place a viewer ctx joins a link, so the snapshot rides its `viewers.add(ctx)` line.
// ---------------------------------------------------------------------------------------------
describe('remote-link re-attach snapshot', () => {
  const SNAP_MACHINE = 'box-snapshot';
  const linkState = require('../lib/relay-link-state');
  const linkQuality = require('../lib/link-quality');

  /** A hub page socket: OPEN, with the EventEmitter `close` seam `_hookSocketClose` wants. */
  function snapshotCtx(id) {
    const ws = new EventEmitter();
    ws.readyState = 1;
    ws.clientId = `snap-${id}`;
    ws.socketGeneration = 77;
    ws.bufferedAmount = 0;
    ws.send = () => {};
    return { ws, send: () => {} };
  }

  test('the socket that just attached is sent the current frame exactly once; an already-attached one gets nothing', () => {
    const sent = [];
    const deps = { now: () => 1_000_000, sendFrame: (ctx, frame, d) => { sent.push({ ctx, frame, d }); } };
    const l = {
      kind: 'viewer', machineInstanceId: SNAP_MACHINE, machineName: 'Box Snapshot',
      url: 'http://127.0.0.1:9', viewerCtx: null, closed: false, ready: false, dialing: false,
      viewers: new Map(), pingMisses: 0, attempts: 0, generation: 0,
    };
    // The link is mid-outage — exactly the "kept <box> unreachable since …" page this pins.
    linkState.noteState(l, { state: linkState.LINK_STATE.SILENT, silentForMs: 4_200 }, deps);
    assert.equal(sent.length, 0, 'a note with no viewer attached sends nothing');
    const st = l.relayLinkState;
    assert.equal(st.state, linkState.LINK_STATE.SILENT);
    assert.notEqual(st.tier, linkQuality.TIER.DOWN, 'fixture: the estimator is not claiming the box is gone');

    const alreadyThere = snapshotCtx('already');
    l.viewers.set('sess-1', new Set([alreadyThere]));

    const attaching = snapshotCtx('attach');
    assert.equal(link.viewSession(l, 'sess-1', attaching, deps), false, 'sess-1 already had a viewer');

    assert.equal(sent.length, 1, 'exactly ONE frame, to the socket that just attached');
    assert.equal(sent[0].ctx, attaching);
    assert.equal(sent[0].frame.type, 'relay-link-state');
    assert.equal(sent[0].frame.machine, SNAP_MACHINE);
    assert.equal(sent[0].frame.state, st.state, "the frame carries the link's CURRENT state");
    assert.equal(sent[0].frame.tier, st.tier, "the frame carries the link's CURRENT tier");
    assert.equal(sent.some(({ ctx }) => ctx === alreadyThere), false, 'an already-attached viewer is not re-sent');
  });
});

// =================================================================================================
// The former tests/remote-machine-link-shown-keyframes.test.js, folded in to stay under the test-file
// ceiling. Every case keeps its name; its fixtures and hooks are scoped to this describe.
//
// On (re)connect, `keyframe-req` and `wake` are written ONLY for the ids the view
// marks SHOWN; every DECLARED id still gets `attach`. A later `view` that makes a declared id shown
// writes its `keyframe-req`+`wake` then — once per id per link generation.
//
// The regression this pins: a browser `view` frame is a FULL SET (up to 64
// declared ids) but the on-screen window is much smaller. Before the fix every reconnect wrote the
// `attach`+`keyframe-req`+`wake` bundle for EVERY declared id
// (lib/remote-machine-link-helpers.js upstreamAttachFrames), so a reconnect re-triggered a keyframe
// storm for sessions nobody was looking at.
//
// Hermetic by construction: an injected WebSocket, injected timers and an injected mirror lookup
// (tests/helpers/remote-machine-link-fixtures.js), so this describe never loads db.js / server.js and
// never opens a socket.
// =================================================================================================
describe('remote-machine-link shown-keyframes', () => {
  const { BOX, FakeBoxSocket, makeDeps, fakeCtx } = require('./helpers/remote-machine-link-fixtures');

  const ids = (n) => Array.from({ length: n }, (_, i) => `s${i}`);
  const countType = (sent, type) => sent.filter((f) => f.type === type).length;
  const idsOfType = (sent, type) => sent.filter((f) => f.type === type).map((f) => f.id);

  function setup(declaredIds) {
    const h = makeDeps();
    for (const id of declaredIds) h.mirrors.set(id, { machineInstanceId: BOX, machineName: 'Box A' });
    return { h, tab: fakeCtx('tab') };
  }

  beforeEach(() => {
    FakeBoxSocket.reset();
    link._resetForTests();
  });

  test('a reconnect with 10 declared / 2 shown writes 10 attach, 2 keyframe-req, 2 wake', () => {
    const ten = ids(10);
    const { h, tab } = setup(ten);

    // The hub socket declares all ten on the box (its viewer link is still dialing, so nothing is sent yet).
    assert.equal(link.interceptRelay(tab.ctx, { type: 'view', ids: ten, activeId: ten[0], shownIds: [ten[0], ten[1]] }, h.deps), true, 'the declaration is relayed');
    const socket = FakeBoxSocket.last();
    assert.ok(socket, 'a viewer link was dialled for the machine');

    socket.sent.length = 0; // drop the dial-time frames; observe the handshake only
    socket.hello();

    assert.equal(countType(socket.sent, 'attach'), 10, 'every declared id is attached');
    assert.equal(countType(socket.sent, 'keyframe-req'), 2, 'only the two shown ids ask for a keyframe');
    assert.equal(countType(socket.sent, 'wake'), 2, 'and only those two are woken');
    assert.deepEqual(idsOfType(socket.sent, 'keyframe-req').sort(), [ten[0], ten[1]].sort());
    assert.deepEqual(idsOfType(socket.sent, 'wake').sort(), [ten[0], ten[1]].sort());
  });

  test('a later view that shows a declared id emits its keyframe-req exactly once per generation', () => {
    const two = ids(2);
    const { h, tab } = setup(two);

    link.interceptRelay(tab.ctx, { type: 'view', ids: two, activeId: two[0], shownIds: [] }, h.deps);
    const socket = FakeBoxSocket.last();
    socket.sent.length = 0;
    socket.hello();
    assert.equal(countType(socket.sent, 'attach'), 2, 'both declared ids are attached');
    assert.equal(countType(socket.sent, 'keyframe-req'), 0, 'nothing is shown yet: attach only');

    // A later view shows s0 — exactly one keyframe-req+wake for it.
    socket.sent.length = 0;
    link.interceptRelay(tab.ctx, { type: 'view', ids: two, activeId: two[0], shownIds: [two[0]] }, h.deps);
    assert.equal(countType(socket.sent, 'keyframe-req'), 1, 'the just-shown id asks once');
    assert.equal(countType(socket.sent, 'wake'), 1);
    assert.equal(idsOfType(socket.sent, 'keyframe-req')[0], two[0]);

    // A repeat view that still shows s0 emits NOTHING new.
    socket.sent.length = 0;
    link.interceptRelay(tab.ctx, { type: 'view', ids: two, activeId: two[0], shownIds: [two[0]] }, h.deps);
    assert.equal(countType(socket.sent, 'keyframe-req'), 0, 'once per id per link generation');
    assert.equal(countType(socket.sent, 'wake'), 0);

    // Showing s1 as well emits s1 only — s0 was already keyframed this generation.
    socket.sent.length = 0;
    link.interceptRelay(tab.ctx, { type: 'view', ids: two, activeId: two[1], shownIds: [two[0], two[1]] }, h.deps);
    assert.equal(countType(socket.sent, 'keyframe-req'), 1, 'only the newly-shown id');
    assert.equal(idsOfType(socket.sent, 'keyframe-req')[0], two[1]);
    assert.equal(countType(socket.sent, 'wake'), 1);

    // A reconnect is a NEW generation: every shown id is keyframed again.
    socket.sent.length = 0;
    socket.hello();
    assert.equal(countType(socket.sent, 'attach'), 2, 'attach for every declared id again');
    assert.equal(countType(socket.sent, 'keyframe-req'), 2, 'and the shown window is re-keyframed');
    assert.equal(countType(socket.sent, 'wake'), 2);
  });

  test('a visible window that names no shownIds is the earlier full set — every declared id is keyframed', () => {
    const three = ids(3);
    const { h, tab } = setup(three);

    link.interceptRelay(tab.ctx, { type: 'view', ids: three, activeId: three[0] }, h.deps); // no shownIds
    const socket = FakeBoxSocket.last();
    socket.sent.length = 0;
    socket.hello();

    assert.equal(countType(socket.sent, 'attach'), 3);
    assert.equal(countType(socket.sent, 'keyframe-req'), 3, 'absence of shownIds means "all declared are shown"');
    assert.equal(countType(socket.sent, 'wake'), 3);
  });

  test('a hidden window (shownIds, no ids) declares nothing at all — no attach and no keyframe on reconnect', () => {
    const two = ids(2);
    const { h, tab } = setup(two);

    // The client's hidden-window frame: `{ type: 'view', ids: [], activeId: '', shownIds: [...] }`.
    // The rule's domain is the DECLARED set ∩ the shown set; with no declared ids the socket views
    // nothing on this link, so a reconnect writes neither an attach nor a keyframe for those ids.
    link.interceptRelay(tab.ctx, { type: 'view', ids: [], activeId: '', shownIds: two }, h.deps);
    const socket = FakeBoxSocket.last();
    assert.ok(socket, 'the named machine is still dialled so the view can be relayed');
    socket.sent.length = 0;
    socket.hello();

    assert.equal(countType(socket.sent, 'attach'), 0, 'no id was declared');
    assert.equal(countType(socket.sent, 'keyframe-req'), 0, 'and none is keyframed by the reconnect');
  });
});

// =================================================================================================
// The former tests/peer-link-deflate.test.js, folded in to stay under the test-file ceiling. Every
// case keeps its name; its fixtures and hooks are scoped to this describe.
//
// Does the hub's PEER control-link dial negotiate permessage-deflate with the box?
//
// The box's `WebSocketServer` is configured with `TUNNEL_WS_PER_MESSAGE_DEFLATE`
// (server/init/07.js) and its upgrade admission KEEPS a peer link's offer
// (`admitTunnelCompressionOffer(req, () => tc.kind !== 'local' || !!peerLink)`, server/parts/
// 27-state-sync.js:951-952; `lib/tunnel-ws-compression.js`). The question this block settles is the
// DIALER's half: the hub's peer dial is `new dial.WebSocketImpl(url, { headers, ...wsOptions })`
// (lib/remote-machine-create/parts/02-peer-credential.js). This block drives that exact prologue
// against the exact server options through a REAL HTTP upgrade and reads the negotiated extension.
//
// Tier: unit. The ws server owns its own bind (`new WebSocketServer({ host, port: 0 })` — no in-file
// `listen(`), every byte stays on loopback, and the `upgrade` tap runs the REAL admission in front of
// the REAL `wss.handleUpgrade` (the box's reduced-to-loopback predicate: `classifyTunnelRequest`
// reports `local` for a loopback dial, so `tc.kind !== 'local' || !!peerLink` is exactly `!!peerLink`).
// =================================================================================================
describe('peer-link permessage-deflate dial', () => {
  const { WebSocketServer } = require('ws');
  const tc = require('../lib/tunnel-ws-compression');
  const remoteMachineCreate = require('../lib/remote-machine-create');

  const LOOPBACK = '127.0.0.1';
  const HUB_PEER = { Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' };

  const boxes = [];

  /** A box listener with the REAL server deflate options and the REAL admission in front of handleUpgrade. */
  function startBox() {
    return new Promise((resolve) => {
      const wss = new WebSocketServer({ host: LOOPBACK, port: 0, perMessageDeflate: { ...tc.TUNNEL_WS_PER_MESSAGE_DEFLATE } });
      boxes.push(wss);
      // Runs BEFORE ws's own upgrade listener (registered in the constructor) so the admission mutates
      // req.headers exactly where the real server does it.
      wss._server.prependListener('upgrade', (req) => tc.admitTunnelCompressionOffer(req, () => !!tc.peerLinkOf(req)));
      const accepted = [];
      wss.on('connection', (ws) => accepted.push(ws.extensions));
      wss.once('listening', () => resolve({ wss, accepted, port: wss.address().port }));
    });
  }

  /** Dial through the REAL hub dial prologue and resolve with the negotiated extension string. */
  function dialOnce(box, depsOverride = {}) {
    return new Promise((resolve, reject) => {
      const dial = remoteMachineCreate.preparePeerDial(`http://${LOOPBACK}:${box.port}`, {
        authHeaders: () => HUB_PEER,
        linkKind: 'control',
        instanceId: 'box-x',
        ...depsOverride,
      });
      if (!dial.ok) return reject(new Error(`preparePeerDial refused the dial: ${JSON.stringify(dial)}`));
      const client = new dial.WebSocketImpl(dial.url, { headers: dial.headers, ...(dial.wsOptions || {}) });
      client.once('open', () => resolve(client));
      client.once('error', reject);
      setTimeout(() => reject(new Error('dial timed out')), 5000).unref?.();
    });
  }

  after(async () => {
    for (const wss of boxes) {
      for (const client of wss.clients) client.terminate();
      await new Promise((r) => wss.close(r));
    }
  });

  test('the hub peer CONTROL dial negotiates permessage-deflate with the box', async () => {
    const box = await startBox();
    const client = await dialOnce(box);
    assert.match(String(client.extensions), /permessage-deflate/, 'the client offer survived the box admission for a peer link');
    assert.match(String(box.accepted.at(-1)), /permessage-deflate/, 'and the box accepted it');
    client.terminate();
  });

  test('a peer VIEWER dial negotiates it too (the role is advisory, both kinds are cross-machine)', async () => {
    const box = await startBox();
    const client = await dialOnce(box, { linkKind: 'viewer' });
    assert.match(String(client.extensions), /permessage-deflate/);
    assert.match(String(box.accepted.at(-1)), /permessage-deflate/);
    client.terminate();
  });

  test('(negative control): an untagged dial is refused the offer — the admission predicate is what gates it', async () => {
    const box = await startBox();
    // No `linkKind`: `preparePeerDial` adds no `x-ctm-peer-link` header, so this is a plain local dial.
    const client = await dialOnce(box, { linkKind: undefined });
    assert.equal(String(client.extensions), '', 'no role header: the box deleted the offer before handleUpgrade');
    assert.equal(String(box.accepted.at(-1)), '', 'and negotiated nothing');
    client.terminate();
  });

  test('the dial prologue does not opt out of compression (no perMessageDeflate: false in its wsOptions)', async () => {
    const box = await startBox();
    const dial = remoteMachineCreate.preparePeerDial(`http://${LOOPBACK}:${box.port}`, {
      authHeaders: () => HUB_PEER,
      linkKind: 'control',
      instanceId: 'box-x',
    });
    assert.equal(dial.ok, true);
    assert.ok(!('perMessageDeflate' in (dial.wsOptions || {})), 'the dial leaves the ws client default (offers deflate) intact');
  });
});
