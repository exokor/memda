'use strict';
const assert = require('assert');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ch = require('../lib/connection-health');
// --- the tunnel egress ledger.
// Folded into this file from tests/tunnel-egress-ledger.test.js per the test-file-count
// house rule (new tests go into existing files). The ledger core is fully
// dependency-injected — no real timers, no live tunnel; fs injections write to a
// per-test tmpdir. The boot load is async (ledger.ready), so tests that assert loaded
// state await `ready` first. ---------------------------------------------------------------

const {
  createTunnelEgressLedger,
  majorityHostSeen,
  routeClass,
  formatTunnelBytes,
  TUNNEL_BANDWIDTH_QUOTA_BYTES,
  LEDGER_FLUSH_MS,
  LEDGER_RETENTION_HOURS,
  WITNESS_MAX,
  WS_SAMPLE_MS,
} = require('../lib/tunnel-egress-ledger');
// --- The tunnel lane
// governor + the mobile broadcast diet. Same dependency-injected core shape as the ledger above:
// fake clock, fake interval fns, a recording `send`. ---
const {
  createTunnelLaneGovernor,
  MOBILE_DROPPED_CHANNELS,
  MOBILE_ACTIVITY_INTERVAL_MS,
  TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR,
  TUNNEL_ECONOMY_INTERVAL_MS,
  TUNNEL_ECONOMY_EXIT_RATIO,
  GOVERNOR_SAMPLE_MS,
} = require('../lib/tunnel-lane-governor');
const HOUR_MS = 3600_000;
// 2026-10-12T00:00:00Z — a stable hour boundary so hour keys are predictable.
const BASE_MS = Date.UTC(2026, 9, 12, 0, 0, 0);
function fakeReqRes({ url = '/m/', startBytes = 0, host = 'abc123-3456.usw2.devtunnels.ms' } = {}) {
  const req = new EventEmitter();
  req.url = url;
  req.headers = { host };
  req.socket = { bytesWritten: startBytes };
  const res = new EventEmitter();
  return { req, res };
}
// A manual interval harness: every setIntervalFn call is recorded and tickable on demand.
function fakeTimers() {
  const timers = [];
  const cleared = new Set();
  const setIntervalFn = (fn, ms) => {
    const handle = { fn, ms, unref() { this.unrefd = true; } };
    timers.push(handle);
    return handle;
  };
  const clearIntervalFn = (handle) => cleared.add(handle);
  const tickAll = () => { for (const t of timers) t.fn(); };
  const tick = (index) => timers[index].fn();
  return { timers, cleared, setIntervalFn, clearIntervalFn, tickAll, tick };
}
// --- the vendor meter, the vendor
// quota window, the pace projection, and the reconciliation of Microsoft's own number against
// this ledger. Pure + injected: no CLI, no timers, no filesystem. -------------------------------

const {
  ACCOUNT_QUOTA_BYTES,
  QUOTA_WINDOW_FALLBACK_MS,
  parseDevtunnelShow,
  quotaWindow,
  quotaPace,
} = require('../lib/devtunnel-edge-limit');
// --- Tunnel lane governor + mobile broadcast diet ---------------------------------

function fakeGovernorWs({ bytesWritten = 0, surface = 'desktop' } = {}) {
  const ws = new EventEmitter();
  ws._socket = { bytesWritten };
  ws.readyState = 1;
  ws.clientBuild = { surface };
  return ws;
}
// A governor + ws already over the trailing-hour budget, with the recording `send` in hand.
function economyGovernor() {
  const timers = fakeTimers();
  const sends = [];
  let clock = BASE_MS;
  const governor = createTunnelLaneGovernor({
    now: () => clock,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    send: (ws, payload) => sends.push({ ws, msg: JSON.parse(payload) }),
  });
  const ws = fakeGovernorWs();
  governor.track(ws);
  clock = BASE_MS + 1_000;
  ws._socket.bytesWritten = 16 * 1024 * 1024;
  timers.tick(0); // the first sample: 16 MiB inside the trailing hour → economy
  return { timers, sends, governor, ws, at: () => clock, setClock: (ms) => { clock = ms; } };
}
test('attachTunnelEgressTruth composes the egress truth onto the payload', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-truth-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const timers = fakeTimers();
  const windowStart = Date.UTC(2026, 9, 16, 3, 37); // resets_at − 1 calendar month
  const resetsAt = Date.UTC(2026, 10, 16, 3, 37);   // → a 31-day window
  let clock = windowStart;
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => clock,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  await ledger.ready;
  const track = (atMs, bytes) => {
    clock = atMs;
    const { req, res } = fakeReqRes({ startBytes: 0 });
    ledger.trackHttp(req, res);
    req.socket.bytesWritten = bytes;
    res.emit('finish');
  };
  track(Date.UTC(2026, 9, 10, 0, 0, 0), 5e6);   // before the window opens — must not appear
  track(windowStart, 5e6);                      // the window's first hour
  track(Date.UTC(2026, 9, 20, 11, 0, 0), 42e6); // ten days in, inside the trailing 24 h
  clock = Date.UTC(2026, 9, 20, 12, 0, 0);

  const payload = {
    tunnel_account_usage: { percent: 60, resets_at: new Date(resetsAt).toISOString() },
    tunnel_vendor_meter: {
      download_bytes: 3e9,
      upload_bytes: 12e6,
      checked_at: new Date(clock).toISOString(),
    },
  };
  assert.equal(ch.attachTunnelEgressTruth(payload, ledger, clock), payload,
    'the composer mutates and returns the caller payload');
  // The snapshot window comes from the VENDOR reset, not the UTC month start.
  assert.equal(payload.tunnel_egress.period_start, new Date(Date.UTC(2026, 9, 16, 3)).toISOString());
  assert.equal(payload.tunnel_egress.period_bytes, 5e6 + 42e6, 'the pre-window hour is outside the snapshot');
  assert.equal(payload.tunnel_egress.last_24h_bytes, 42e6);
  assert.equal(payload.tunnel_egress.vendor_samples, 1, 'this tick\'s vendor read became one sample');
  assert.ok(payload.tunnel_egress_pace.projected_bytes > ACCOUNT_QUOTA_BYTES, '60% after 10 of 31 days is over pace');
  assert.equal(payload.tunnel_egress_pace.last24h_bytes, 42e6);
  assert.equal(typeof payload.tunnel_egress_pace_note, 'string');
  assert.ok(payload.tunnel_egress_pace_note.startsWith('On pace to exhaust on '));
  assert.equal(payload.tunnel_egress_unaccounted, null, 'one sample proves nothing yet');
  assert.equal(payload.tunnel_egress_unaccounted_note, '');

  // The 10 s health cache re-composes the same payload: recordVendorSample dedupes by checked_at.
  ch.attachTunnelEgressTruth(payload, ledger, clock);
  assert.equal(payload.tunnel_egress.vendor_samples, 1, 'the same read is never counted twice');

  // The server's catch path (no ledger) resets all five fields and still returns the payload.
  const bare = { tunnel_account_usage: null, tunnel_vendor_meter: null };
  assert.equal(ch.attachTunnelEgressTruth(bare, null, clock), bare);
  assert.deepEqual(bare, {
    tunnel_account_usage: null,
    tunnel_vendor_meter: null,
    tunnel_egress: null,
    tunnel_egress_unaccounted: null,
    tunnel_egress_unaccounted_note: '',
    tunnel_egress_pace: null,
    tunnel_egress_pace_note: '',
  });
  assert.equal(ch.attachTunnelEgressTruth({}, undefined).tunnel_egress_pace_note, '', 'an absent ledger too');

  ledger.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('16 MiB inside the trailing hour enters economy exactly once, with one tunnel-economy frame', () => {
  const timers = fakeTimers();
  const sends = [];
  let clock = BASE_MS;
  const governor = createTunnelLaneGovernor({
    now: () => clock,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    send: (ws, payload) => sends.push({ ws, msg: JSON.parse(payload) }),
  });
  const ws = fakeGovernorWs();
  governor.track(ws);
  assert.equal(timers.timers.length, 1, 'tracking arms exactly one sample timer');
  assert.equal(timers.timers[0].ms, GOVERNOR_SAMPLE_MS);
  assert.equal(timers.timers[0].unrefd, true, 'the sample timer never holds the process open');
  assert.deepEqual(governor.stateOf(ws), { economy: false, hourBytes: 0, budgetBytes: TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR });
  assert.equal(sends.length, 0, 'an idle socket emits nothing');

  clock = BASE_MS + 1_000;
  ws._socket.bytesWritten = 16 * 1024 * 1024;
  timers.tick(0);
  assert.deepEqual(governor.stateOf(ws), {
    economy: true, hourBytes: 16 * 1024 * 1024, budgetBytes: TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR,
  });
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].msg, {
    type: 'tunnel-economy', active: true, reason: 'budget',
    hourBytes: 16 * 1024 * 1024, budgetBytes: TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR,
  });
  assert.equal(timers.timers[1].ms, TUNNEL_ECONOMY_INTERVAL_MS, 'entering economy arms the 5 s flush tick');

  // Still over budget on the next sample: no second frame, the flush tick is not re-armed.
  clock = BASE_MS + 11_000;
  timers.tick(0);
  assert.equal(sends.length, 1, 'the entry frame is emitted exactly once');
  assert.equal(timers.timers.length, 2, 'no duplicate flush timer');
  // Tracking is idempotent per socket.
  governor.track(ws);
  assert.equal(timers.timers.length, 2);
});
test('in economy 50 terminal-tail payloads for one session coalesce to the newest on the 5 s tick', () => {
  const { timers, sends, governor, ws, setClock } = economyGovernor();
  assert.equal(sends.length, 1);
  let clock = BASE_MS + 1_000;
  for (let seq = 0; seq < 50; seq += 1) {
    clock += 80; // 50 payloads over 4 s, all inside one 5 s tick
    setClock(clock);
    const payload = JSON.stringify({ type: 'terminal-tail', id: 's1', seq });
    assert.equal(governor.admit(ws, 'terminal-tail', payload, 's1'), 'coalesce', `payload ${seq} coalesces`);
  }
  assert.equal(sends.length, 1, 'nothing is flushed before the tick');
  timers.tick(1); // the flush tick
  assert.equal(sends.length, 2, 'the tick flushes exactly one payload for one session');
  assert.equal(sends[1].msg.seq, 49, 'the newest payload is the one that is kept');
  timers.tick(1);
  assert.equal(sends.length, 2, 'a flush with nothing pending sends nothing');

  // Two sessionIds keep one newest each, and a non-stream class in economy is still sent inline.
  setClock(clock + 100);
  assert.equal(governor.admit(ws, 'terminal-tail', JSON.stringify({ type: 'terminal-tail', id: 's1', seq: 100 }), 's1'), 'coalesce');
  assert.equal(governor.admit(ws, 'terminal-tail', JSON.stringify({ type: 'terminal-tail', id: 's2', seq: 200 }), 's2'), 'coalesce');
  const beforeInteractive = sends.length;
  assert.equal(governor.admit(ws, 'session.status', JSON.stringify({ type: 'session.status', sessionId: 's1', mtime: 7 }), 's1'), 'send',
    'an interactive-class channel is never coalesced');
  assert.equal(sends.length, beforeInteractive, 'the governor never queues or emits a non-stream payload itself');
  timers.tick(1);
  assert.deepEqual(sends.slice(2).map((s) => s.msg.seq), [100, 200], 'one payload per session, newest-only');

  // The live-status heartbeat sends session-activity as `{ class: 'stream', channel: 'heartbeat' }`:
  // the caller's already-resolved class is the authority, so its payload coalesces like any other
  // stream one — and an explicitly bulk class never does.
  assert.equal(governor.admit(ws, 'heartbeat', JSON.stringify({ type: 'session-activity', rows: ['newest'] }), 's3', 'stream'), 'coalesce',
    'an explicitly-resolved stream class coalesces even under a heartbeat channel');
  assert.equal(governor.admit(ws, 'heartbeat', JSON.stringify({ type: 'session-activity', rows: ['bulk'] }), 's3', 'bulk'), 'send',
    'an explicitly-resolved bulk class never coalesces');
  timers.tick(1);
  assert.equal(sends[sends.length - 1].msg.rows[0], 'newest', 'the stream-class heartbeat payload flushed newest-only');
});
test('the trailing hour falling under the exit ratio leaves economy, flushes pending, and emits one active:false', () => {
  const { timers, sends, governor, ws, setClock } = economyGovernor();
  setClock(BASE_MS + 2_000);
  assert.equal(governor.admit(ws, 'terminal-tail', JSON.stringify({ type: 'terminal-tail', id: 's1', seq: 1 }), 's1'), 'coalesce');
  assert.equal(sends.length, 1, 'pending, not sent');

  // An hour later the socket's own big sample has aged out of the window: the trailing hour reads
  // 23 MiB − 16 MiB = 7 MiB, below TUNNEL_ECONOMY_EXIT_RATIO (0.5) of the 15 MiB budget.
  setClock(BASE_MS + HOUR_MS);
  timers.tick(0);
  assert.equal(governor.stateOf(ws).economy, true, '16 MiB in the window is still over budget');
  setClock(BASE_MS + HOUR_MS + 1_000);
  ws._socket.bytesWritten = 23 * 1024 * 1024;
  timers.tick(0);
  assert.deepEqual(governor.stateOf(ws), {
    economy: false, hourBytes: 7 * 1024 * 1024, budgetBytes: TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR,
  });
  const frames = sends.filter((s) => s.msg.type === 'tunnel-economy');
  assert.equal(frames.length, 2, 'exactly one entry and one exit frame');
  assert.deepEqual(frames[1].msg, {
    type: 'tunnel-economy', active: false, reason: 'budget',
    hourBytes: 7 * 1024 * 1024, budgetBytes: TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR,
  });
  assert.equal(sends.length, 3, 'the pending payload is flushed on the way out, then the exit frame');
  assert.equal(sends[1].msg.seq, 1, 'leaving economy flushes the pending payload immediately');
  assert.ok(TUNNEL_ECONOMY_EXIT_RATIO === 0.5 && 7 * 1024 * 1024 < TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR * TUNNEL_ECONOMY_EXIT_RATIO);

  // Out of economy, admission is inline again.
  setClock(BASE_MS + HOUR_MS + 2_000);
  assert.equal(governor.admit(ws, 'terminal-tail', JSON.stringify({ type: 'terminal-tail', id: 's1', seq: 2 }), 's1'), 'send');
});
test('a closed socket stops sampling, drops its pending map, and reads untracked', () => {
  const { timers, sends, governor, ws, setClock } = economyGovernor();
  setClock(BASE_MS + 2_000);
  governor.admit(ws, 'terminal-tail', JSON.stringify({ type: 'terminal-tail', id: 's1', seq: 1 }), 's1');
  const sampleTimer = timers.timers[0];
  const flushTimer = timers.timers[1];
  ws.emit('close');
  assert.ok(timers.cleared.has(sampleTimer) && timers.cleared.has(flushTimer), 'both timers are cleared');
  assert.deepEqual(governor.stateOf(ws), { economy: false, hourBytes: 0, budgetBytes: TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR });
  assert.equal(governor.admit(ws, 'terminal-tail', '{}', 's1'), 'send', 'a forgotten socket is never coalesced');
  timers.tick(1);
  assert.equal(sends.length, 1, 'the pending payload of a closed socket is dropped, never flushed');
});
test('an untracked socket is never coalesced and never counted', () => {
  const timers = fakeTimers();
  const sends = [];
  const governor = createTunnelLaneGovernor({
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    send: (ws, payload) => sends.push(payload),
  });
  const ws = fakeGovernorWs();
  assert.equal(governor.admit(ws, 'terminal-tail', '{"type":"terminal-tail"}', 's1'), 'send');
  assert.deepEqual(governor.stateOf(ws), { economy: false, hourBytes: 0, budgetBytes: TUNNEL_SOCKET_BUDGET_BYTES_PER_HOUR });
  assert.equal(timers.timers.length, 0, 'an untracked socket has no timers');
  assert.equal(sends.length, 0);
});
test('the mobile diet predicate drops exactly the channels the phone has no handler for', () => {
  const governor = createTunnelLaneGovernor({ now: () => BASE_MS, send: () => {} });
  const mobile = fakeGovernorWs({ surface: 'mobile' });
  const desktop = fakeGovernorWs({ surface: 'desktop' });
  assert.deepEqual([...MOBILE_DROPPED_CHANNELS].sort(), [
    'lifecycle-pressure', 'review-projects-updated', 'session.needsSetup', 'session.sessionToken',
    'stream-status', 'subagent', 'terminal.capture',
  ]);
  for (const channel of MOBILE_DROPPED_CHANNELS) {
    assert.equal(governor.isMobileDroppedChannel(mobile, channel), true, `${channel} is dropped for mobile`);
    assert.equal(governor.isMobileDroppedChannel(desktop, channel), false, `${channel} still reaches desktop`);
  }
  // The phone DOES handle these: the diet must never swallow them.
  for (const channel of ['session.status', 'session-activity', 'sessions', 'data-changed', 'terminal-tail', 'memda-response']) {
    assert.equal(governor.isMobileDroppedChannel(mobile, channel), false, `${channel} is handled on the phone`);
  }
  assert.equal(governor.isMobileDroppedChannel(undefined, 'stream-status'), false, 'a missing socket is never "mobile"');
  assert.equal(governor.isMobileDroppedChannel({}, 'stream-status'), false, 'no client-info → no surface → no diet');
  assert.deepEqual(governor.dropCounters(), Object.fromEntries([...MOBILE_DROPPED_CHANNELS].map((c) => [c, 1])),
    'drops are counted per channel for diagnostics');
  assert.equal(MOBILE_ACTIVITY_INTERVAL_MS, 15_000, 'heartbeat cadence');
});
// The governor used to classify from
// a synthetic `{ type: channel }` object, which threw away the lifecycle fields that make a
// memda-transcript-append opener a control notification (server.js _recordMemdaTranscriptAppend
// emits recordType=user/assistant and partType=turn_terminal). In economy that let progress
// replace a queued opener, so source call order proved neither delivery nor completeness. The
// governor now delegates the real payload plus the caller's class and channel to the one
// classifyWsPayload authority: lifecycle notifications return 'send' (never queued), ordinary
// parts and progress still coalesce newest-only, and the queue/thresholds/timers are unmoved.
test('in economy a lifecycle transcript-append and the user echo return send while ordinary parts and progress still coalesce newest-only', () => {
  const { timers, sends, governor, ws, setClock } = economyGovernor();
  setClock(BASE_MS + 2_000);
  const userOpener = JSON.stringify({
    type: 'memda-transcript-append', id: 's1', sessionId: 's1', recordType: 'user', partType: '',
  });

  // Lifecycle notifications: encoded JSON and object payloads, mixed case, turn_terminal.
  assert.equal(governor.admit(ws, 'memda-transcript-append', userOpener, 's1'), 'send',
    'the durable user opener is a control notification, never a replaceable stream sample');
  assert.equal(governor.admit(ws, 'memda-transcript-append',
    { type: 'memda-transcript-append', id: 's1', recordType: 'Assistant' }, 's1'), 'send',
    'an object payload carrying the assistant record is a control notification');
  assert.equal(governor.admit(ws, 'memda-transcript-append',
    JSON.stringify({ type: 'memda-transcript-append', id: 's1', recordType: 'memda_part', partType: 'Turn_Terminal' }), 's1'), 'send',
    'the bare turn_terminal part is a control notification');
  assert.equal(governor.admit(ws, 'memda-user',
    JSON.stringify({ type: 'memda-user', id: 's1', content: 'hi', messageUuid: 'umsg-1' }), 's1'), 'send',
    'the interactive user echo is untouched');
  assert.equal(sends.length, 1, 'the governor itself never emits or queues an inline send');

  // The caller's resolved channel wins: a lifecycle record delivered on a stream channel is still
  // a replaceable sample, and a valid explicit class keeps its own authority.
  assert.equal(governor.admit(ws, 'memda-progress',
    JSON.stringify({ type: 'memda-transcript-append', id: 's1', recordType: 'user' }), 's1'), 'coalesce',
    'an explicit non-transcript channel keeps the stream lane');
  assert.equal(governor.admit(ws, 'memda-transcript-append', userOpener, 's1', 'stream'), 'coalesce',
    'a valid explicit stream class still wins over the payload');
  assert.equal(governor.admit(ws, 'memda-transcript-append', userOpener, 's1', 'bulk'), 'send',
    'a valid explicit non-stream class is never coalesced');

  // Ordinary parts and progress keep coalescing newest-only under the same session key.
  assert.equal(governor.admit(ws, 'memda-transcript-append',
    JSON.stringify({ type: 'memda-transcript-append', id: 's1', recordType: 'memda_part', partType: 'text', seq: 1 }), 's1'), 'coalesce');
  assert.equal(governor.admit(ws, 'memda-progress',
    JSON.stringify({ type: 'memda-progress', id: 's1', event: { type: 'thinking' }, seq: 2 }), 's1'), 'coalesce');
  assert.equal(sends.length, 1, 'no lifecycle send was queued behind the ordinary samples');

  timers.tick(1); // the 5 s economy flush
  assert.equal(sends.length, 2, 'exactly one payload is flushed for the session');
  assert.equal(sends[1].msg.seq, 2, 'progress still replaces the queued ordinary part (newest-only)');
  assert.equal(sends[1].msg.type, 'memda-progress', 'the lifecycle notifications were never in the queue');
});
