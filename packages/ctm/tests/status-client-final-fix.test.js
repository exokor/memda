'use strict';
// Client pieces of the status work that run without a browser: the Sending pill and the
// no-sidebar-class writes in onAuthoritativeStatus. The browser-level cases live in
// tests/rendering/scenarios/session-status-parity.spec.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SELECTORS = fs.readFileSync(path.join(ROOT, 'public/js/core/session-selectors.js'), 'utf8');
const SessionPhase = require('../public/js/session-phase');

// session-selectors.js as the browser loads it, with the few cross-file globals stubbed.
function loadSelectors(mockTimers) {
  const refreshed = [];
  const ctx = vm.createContext({
    console,
    setTimeout: (...a) => setTimeout(...a),
    clearTimeout: (...a) => clearTimeout(...a),
    Date: mockTimers ? Date : Date,
    window: {},
    document: {},
    state: { _lastStatusFrameAt: 0 },
    SessionPhase,
    refreshSessionStatusTags: (opts) => refreshed.push(opts),
    statusAfterAttentionDismissal: (_s, st) => st,
    _applyBackgroundBadge: (_s, st) => st,
    _applyLoopingBadge: (_s, st) => st,
  });
  vm.runInContext(SELECTORS, ctx);
  return { ctx, refreshed };
}

test('the Sending pill expires after 3 s by its own timer, not the next sweep', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { ctx, refreshed } = loadSelectors(true);
  const s = { id: 's1', _statusRow: { status: 'idle', verdictAt: 999_000, receivedAt: 999_000 } };
  ctx.markSessionSending(s);
  assert.equal(ctx.getSessionStatus(s).text, 'Sending…');
  const afterMark = refreshed.length;
  t.mock.timers.tick(2999);
  assert.equal(ctx.getSessionStatus(s).sending, true, 'still showing at 2999 ms');
  assert.equal(refreshed.length, afterMark, 'no refresh before expiry');
  t.mock.timers.tick(2);
  assert.notEqual(ctx.getSessionStatus(s).sending, true, 'gone at 3 s');
  assert.equal(refreshed.length, afterMark + 1, 'the tag is repainted when the pill expires');
});

test('a row computed before the Enter does not clear the pill; a newer verdict does', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { ctx } = loadSelectors(true);
  const s = { id: 's1', _statusRow: { status: 'running', verdictAt: 990_000, receivedAt: 990_000 } };
  ctx.markSessionSending(s); // Enter at 1_000_000
  t.mock.timers.tick(500);
  // A heartbeat that repeats the pre-Enter verdict (verdictAt older than the Enter).
  ctx.applyStatusRow(s, { status: 'running', verdictAt: 990_000 });
  assert.equal(ctx.getSessionStatus(s).sending, true, 'stale-verdict heartbeat keeps the pill');
  // The first verdict computed after the Enter.
  ctx.applyStatusRow(s, { status: 'running', verdictAt: 1_000_400 });
  assert.notEqual(ctx.getSessionStatus(s).sending, true, 'a verdict newer than the Enter clears the pill');
});

test('a second Enter re-arms the timer and the first timer cannot expire the second pill', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { ctx } = loadSelectors(true);
  const s = { id: 's1', _statusRow: { status: 'idle', verdictAt: 999_000, receivedAt: 999_000 } };
  ctx.markSessionSending(s);
  t.mock.timers.tick(2000);
  ctx.markSessionSending(s);
  t.mock.timers.tick(1500); // first timer's 3 s has passed, second's has not
  assert.equal(ctx.getSessionStatus(s).sending, true);
  t.mock.timers.tick(1600);
  assert.notEqual(ctx.getSessionStatus(s).sending, true);
});

test('onAuthoritativeStatus writes no sidebar class', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const start = html.indexOf('function onAuthoritativeStatus(msg) {');
  assert.ok(start > 0, 'function found');
  const end = html.indexOf('\nfunction ', start + 10);
  const body = html.slice(start, end);
  assert.doesNotMatch(body, /classList\.(toggle|add|remove)\(/, 'no classList writes');
  assert.doesNotMatch(body, /\.session-item\[data-session-id/, 'no sidebar row lookup');
});

test('the age badge is skew-proof: serverNow - lastAgentOutputAt + (clientNow - receivedAt)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const SessionActivityUtils = require('../public/js/session-activity-utils');
  const { ctx } = loadSelectors(true);
  const s = { id: 's1' };
  // The server clock runs 10 minutes AHEAD of this browser; the agent last spoke 5 server-minutes ago.
  const serverNow = 1_000_000 + 10 * 60_000;
  ctx.applyStatusRow(s, { status: 'idle', statusTimestamp: serverNow, lastAgentOutputAt: serverNow - 5 * 60_000 });
  const age = () => SessionActivityUtils.formatRecency(SessionActivityUtils.sessionRecency(s, Date.now()).atMs, Date.now());
  assert.equal(age(), '5m', 'read against the server clock, not the browser clock');
  assert.equal(ctx.getSessionStatus(s).stale, false);
  t.mock.timers.tick(2 * 60_000);
  assert.equal(age(), '7m', 'grows with browser time since the frame arrived');
  assert.equal(SessionPhase.renderFromRow(s._statusRow, Date.now()).ageLabel, '7m', 'same clock in the phase model');
  // A keepalive-style frame-level serverNow is honoured too.
  const s2 = { id: 's2' };
  ctx.applyStatusRow(s2, { status: 'idle', lastAgentOutputAt: serverNow - 3 * 60_000 }, { serverNow: serverNow + 2 * 60_000 });
  assert.equal(SessionActivityUtils.formatRecency(SessionActivityUtils.sessionRecency(s2, Date.now()).atMs, Date.now()), '5m');
});

test('a sessions-list row is translated with its liveStatusAt, like a heartbeat row', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const SessionActivityUtils = require('../public/js/session-activity-utils');
  const { ctx } = loadSelectors(true);
  const s = { id: 's1' };
  const serverNow = 1_000_000 + 10 * 60_000; // server clock 10 min ahead
  ctx.applyStatusRow(s, { liveStatus: 'idle', liveStatusAt: serverNow, lastAgentOutputAt: serverNow - 5 * 60_000 }, { list: true });
  const age = () => SessionActivityUtils.formatRecency(SessionActivityUtils.sessionRecency(s, Date.now()).atMs, Date.now());
  assert.equal(age(), '5m');
  t.mock.timers.tick(60_000);
  assert.equal(age(), '6m');
});

test('status verdict ordering: only equal or newer valid server stamps replace a stamped verdict', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { ctx } = loadSelectors(true);
  const s = { id: 'ordered' };
  assert.equal(ctx.applyStatusRow(s, { status: 'running', verdictAt: 1000, statusReason: 'first' }), true);
  assert.equal(ctx.applyStatusRow(s, { status: 'waiting', verdictAt: 1000, statusReason: 'equal' }), true);
  assert.equal(s._statusRow.status, 'waiting');
  assert.equal(ctx.applyStatusRow(s, { status: 'idle', verdictAt: 999, statusReason: 'old' }), false);
  assert.deepEqual({ status: s._statusRow.status, reason: s._statusRow.reason, verdictAt: s._statusRow.verdictAt }, {
    status: 'waiting', reason: 'equal', verdictAt: 1000,
  });
  assert.equal(s._statusRow.receivedAt, Date.now(), 'receipt freshness advances independently');
  assert.equal(s._statusRow.fromList, false);
});

test('status verdict ordering: delayed list and heartbeat rows both preserve the greatest verdict', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { ctx } = loadSelectors(true);
  const fromHeartbeat = { id: 'heartbeat-first' };
  assert.equal(ctx.applyStatusRow(fromHeartbeat, { status: 'running', verdictAt: 7000 }), true);
  assert.equal(ctx.applyStatusRow(fromHeartbeat, { liveStatus: 'exited', verdictAt: 6000 }, { list: true }), false);
  assert.equal(fromHeartbeat._statusRow.status, 'running');
  assert.equal(fromHeartbeat._statusRow.verdictAt, 7000);
  assert.equal(fromHeartbeat._statusRow.fromList, true, 'list receipt provenance still advances');

  const fromList = { id: 'list-first' };
  assert.equal(ctx.applyStatusRow(fromList, { liveStatus: 'waiting', verdictAt: 8000 }, { list: true }), true);
  assert.equal(ctx.applyStatusRow(fromList, { status: 'idle', verdictAt: 7500 }), false);
  assert.equal(fromList._statusRow.status, 'waiting');
  assert.equal(fromList._statusRow.verdictAt, 8000);
  assert.equal(fromList._statusRow.fromList, false, 'heartbeat receipt provenance still advances');
});

test('status verdict ordering: invalid explicit stamps cannot fall back or replace a stamped verdict', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { ctx } = loadSelectors(true);
  const s = { id: 'invalid-stamps' };
  ctx.applyStatusRow(s, { status: 'running', verdictAt: 2000 });
  for (const invalid of [0, NaN, Infinity, -1]) {
    assert.equal(ctx.applyStatusRow(s, { status: 'idle', verdictAt: invalid, statusTimestamp: 3000 }), false);
    assert.equal(s._statusRow.status, 'running');
    assert.equal(s._statusRow.verdictAt, 2000);
  }
  assert.equal(ctx.applyStatusRow(s, { status: 'idle' }), false, 'unstamped rows cannot replace a stamped verdict');
  assert.equal(s._statusRow.status, 'running');
});

test('status verdict ordering: legacy unstamped rows work only before the first stamped verdict', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { ctx } = loadSelectors(true);
  const s = { id: 'legacy' };
  assert.equal(ctx.applyStatusRow(s, { status: 'idle' }), true);
  assert.equal(s._statusRow.verdictAt, undefined, 'browser receipt time is not a server verdict');
  assert.equal(ctx.applyStatusRow(s, { status: 'running', verdictAt: 123 }), true);
  assert.equal(ctx.applyStatusRow(s, { status: 'idle' }), false);
  assert.equal(s._statusRow.status, 'running');
});

test('status verdict ordering: output age, lease, and loop flags advance independently of verdict acceptance', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { ctx } = loadSelectors(true);
  const s = { id: 'independent' };
  ctx.applyStatusRow(s, {
    status: 'running', verdictAt: 5000, evidenceAges: { hook: 2 }, turnSource: 'hook',
    stalled: true, backgroundWork: { active: true }, phaseReason: 'old', loopingUntil: 7000,
    leaseUntil: 8000, lastAgentOutputAt: 4000,
  });
  ctx.applyStatusRow(s, {
    status: 'idle', verdictAt: 4000, evidenceAges: { hook: 99 }, turnSource: 'old', stalled: false,
    backgroundWork: { active: false }, phaseReason: 'old-frame', loopingUntil: 9000, leaseUntil: 10000,
    lastAgentOutputAt: 6000,
  });
  assert.equal(s._statusRow.status, 'running');
  assert.deepEqual(s._statusRow.evidenceAges, { hook: 2 });
  assert.equal(s._statusRow.turnSource, 'hook');
  assert.equal(s._statusRow.stalled, true);
  assert.deepEqual(s._statusRow.backgroundWork, { active: true });
  assert.equal(s._statusRow.phaseReason, 'old');
  assert.equal(s._statusRow.loopingUntil, 9000);
  assert.equal(s._statusRow.leaseUntil, 10000);
  assert.equal(s._statusRow.lastAgentOutputAt, 6000);
});

test('status verdict ordering: skewed server clocks cannot clear Sending from an older row', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const { ctx } = loadSelectors(true);
  const s = { id: 'sending-order', _statusRow: { status: 'idle', verdictAt: 990_000, receivedAt: 990_000 } };
  ctx.markSessionSending(s);
  t.mock.timers.tick(500);
  assert.equal(ctx.applyStatusRow(s, { status: 'idle', verdictAt: 989_000, serverNow: 900_000 }), false);
  assert.equal(ctx.getSessionStatus(s).sending, true, 'a rejected older stamp cannot clear Sending via skew translation');
  assert.equal(ctx.applyStatusRow(s, { status: 'idle', serverNow: 800_000 }), false);
  assert.equal(ctx.getSessionStatus(s).sending, true, 'a rejected missing stamp cannot clear Sending via serverNow');
  assert.equal(s._statusRow.verdictAt, 990_000);
  assert.equal(ctx.applyStatusRow(s, { status: 'running', verdictAt: 999_000, serverNow: 1_010_000 }), true);
  assert.equal(ctx.getSessionStatus(s).sending, true, 'server-clock translation older than Enter retains the pill');
  assert.equal(ctx.applyStatusRow(s, { status: 'running', verdictAt: 1_011_100, serverNow: 1_010_700 }), true);
  assert.notEqual(ctx.getSessionStatus(s).sending, true, 'accepted verdict translated after Enter clears the pill');
});
