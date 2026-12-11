'use strict';

// The OLD host's begin() must not let one session's wedged op chain hold the
// whole handoff past its deadline. Every paused session's seed serialize is issued concurrently (each keeps the
// 2 000 ms cap inside `serialize`), and every painted-seal is raced against HANDOFF_SEAL_TIMEOUT_MS, so a seal
// that never resolves costs a restart break in that session's painted rows, never the handoff itself.
//
// The harness drives createHandoff with a fake headless, fake sessions, a fake successor and an INJECTED seal
// clock -- the test fires the seal timer by hand, so there is no wall-clock dependence.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHandoff, HANDOFF_SEAL_TIMEOUT_MS } = require('../lib/host-handoff');
const { waitFor } = require('../../../tools/wait-for');

const SIX = ['sess-1', 'sess-2', 'sess-3', 'sess-4', 'sess-5', 'sess-6'];
const WEDGED = 'sess-4';

let root;
test.before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-handoff-bounded-')); });
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

// The injected seal clock. Each timer is a REAL Timeout handle (so the lib's own clearTimeout is meaningful and
// observable via Node's Timeout bookkeeping) that this test fires by hand: `fireLive()` runs exactly the timers
// the lib has NOT cleared, which is how "the timer is cleared on completion" is checked without a wall clock.
function sealClock() {
  const entries = [];
  const live = () => entries.filter((e) => !e.fired && e.handle._destroyed !== true);
  return {
    setTimer(fn, ms) {
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      entries.push({ fn, ms, handle, fired: false });
      return handle;
    },
    delays: () => entries.map((e) => e.ms),
    armed: () => entries.length,
    live,
    fireLive() {
      for (const entry of live()) { entry.fired = true; clearTimeout(entry.handle); entry.fn(); }
    },
  };
}

// Turn the event loop a fixed number of times (microtasks + immediates). Every assertion below is reached with
// no timing assumption beyond "these turns happened".
async function turns(n) {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// One handoff over `ids`. `wedged` lists the sessions whose painted-seal never resolves (the dead-op-chain shape).
function harness({ ids, wedged = [], serialize, clock, childPid = 4242 }) {
  const events = [];
  const trace = []; // flush/serialize issuance order
  const replies = [];
  const sent = [];
  const manifestPath = path.join(root, `manifest-${ids.join('-')}-${wedged.join('_') || 'none'}.json`);
  const headless = {
    handleMessage(msg) {
      events.push(`${msg.type}:${msg.sessionId}`);
      if (msg.type === 'painted-seal') {
        if (wedged.includes(msg.sessionId)) return new Promise(() => {}); // the op chain never comes back
        return new Promise((resolve) => setImmediate(() => { events.push(`painted-seal-resolved:${msg.sessionId}`); resolve(); }));
      }
      return new Promise((resolve) => setImmediate(() => { events.push(`${msg.type}-resolved:${msg.sessionId}`); resolve(); }));
    },
  };
  const sessions = ids.map((sessionId, i) => ({
    sessionId, cols: 80, rows: 24, seq: 0,
    mirrorFeed: { flush: () => trace.push(`flush:${sessionId}`) },
    ptyProcess: { pid: 9000 + i, fd: 30 + i, pause: () => events.push(`pause:${sessionId}`), resume: () => events.push(`resume:${sessionId}`) },
  }));
  let child = null;
  const handoff = createHandoff({
    hostId: 'host-test', workerPath: '/nonexistent/worker.js', controlSocketPath: path.join(root, 'control.sock'),
    listSessions: () => sessions,
    serialize: async (sessionId) => {
      trace.push(`serialize:${sessionId}`);
      return serialize ? serialize(sessionId) : { data: '', cols: 80, rows: 24 };
    },
    headless,
    send: (m) => sent.push(m),
    setTimer: clock.setTimer,
    spawnSuccessor: (opts) => {
      events.push(`spawn:manifest=${fs.existsSync(opts.manifestPath)}`);
      child = new EventEmitter();
      child.pid = childPid;
      return child;
    },
  });
  const reply = (m) => replies.push(m);
  return { events, trace, replies, sent, manifestPath, handoff, reply, child: () => child, clock };
}

// Drop the fake successor's pid before aborting (abort SIGKILLs a live pid otherwise).
function tidy(h, handoffId) {
  h.child().pid = 0;
  h.handoff.intercept({ type: 'handoff-abort', handoffId, reason: 'test-done' }, h.reply);
}

test('one session whose seal never resolves cannot hold the handoff — the 1 000 ms seal race releases it, and only it is reported', async () => {
  const clock = sealClock();
  const h = harness({ ids: SIX, wedged: [WEDGED], clock });
  assert.equal(h.handoff.intercept({
    type: 'handoff', handoffId: 'h-a', successorSocketPath: path.join(root, 'succ-a.sock'), manifestPath: h.manifestPath, deadlineMs: 60_000,
  }, h.reply), true);
  await turns(12);

  assert.equal(h.replies.length, 0, 'still inside begin(): the wedged seal owns the handoff until its timer fires');
  assert.equal(h.clock.armed(), 6, 'every seal raced a timer (without one, a wedged op chain owns the handoff forever)');
  assert.equal(HANDOFF_SEAL_TIMEOUT_MS, 1000, 'the bound is 1 000 ms');
  assert.deepEqual([...new Set(h.clock.delays())], [HANDOFF_SEAL_TIMEOUT_MS], 'each raced exactly HANDOFF_SEAL_TIMEOUT_MS');
  assert.equal(h.clock.live().length, 1, 'the five healthy seals cleared their timer on completion; only the wedged session keeps one');
  assert.equal(h.events.filter((e) => e.startsWith('painted-seal:')).length, 6, 'all six seals were queued before either loop waited');
  assert.equal(h.sent.filter((m) => m.event === 'host-handoff-seal-timeout').length, 0, 'nothing is reported before the race is lost');

  h.clock.fireLive(); // the wedged session's timer, 1 000 ms of handoff time

  await waitFor(() => h.replies.some((m) => m.type === 'handoff-spawned'), { intervalMs: 5, label: 'handoff-spawned' });
  const spawned = h.replies.find((m) => m.type === 'handoff-spawned');
  assert.deepEqual(spawned.sessionIds, SIX, 'the handoff still carries every session, including the wedged one');

  const timeouts = h.sent.filter((m) => m.event === 'host-handoff-seal-timeout');
  assert.equal(timeouts.length, 1, 'exactly one seal-timeout diagnostic');
  assert.equal(timeouts[0].type, 'host-diagnostic');
  assert.equal(timeouts[0].sessionId, WEDGED, 'for the wedged session only');
  assert.deepEqual(timeouts[0].details, { timeoutMs: HANDOFF_SEAL_TIMEOUT_MS, oldHostId: 'host-test' });
  assert.equal(h.sent.filter((m) => m.event === 'host-handoff-mirror-seed').length, 6, 'one seed diagnostic per session, unchanged');
  assert.equal(h.sent.filter((m) => m.type === 'host-error').length, 0);

  tidy(h, 'h-a');
});

test('every session\'s serialize is issued before the first one resolves', async () => {
  const clock = sealClock();
  const issued = [];
  let releaseSeeds;
  const gate = new Promise((resolve) => { releaseSeeds = resolve; });
  const h = harness({
    ids: SIX, clock,
    serialize: (sessionId) => { issued.push(sessionId); return gate.then(() => ({ data: '', cols: 80, rows: 24 })); },
  });
  h.handoff.intercept({ type: 'handoff', handoffId: 'h-b', successorSocketPath: path.join(root, 'succ-b.sock'), manifestPath: h.manifestPath, deadlineMs: 60_000 }, h.reply);
  await turns(4);
  try {
    assert.deepEqual(issued, SIX, 'all six serializes were issued before any of them resolved');
    assert.equal(h.replies.length, 0, 'the handoff is still waiting on the seeds');
    for (const sessionId of SIX) {
      assert.ok(h.trace.indexOf(`flush:${sessionId}`) < h.trace.indexOf(`serialize:${sessionId}`),
        `mirrorFeed flushed for ${sessionId} before its serialize was issued`);
    }
  } finally { releaseSeeds(); }

  await waitFor(() => h.replies.some((m) => m.type === 'handoff-spawned'), { intervalMs: 5, label: 'handoff-spawned' });
  assert.deepEqual(h.replies.find((m) => m.type === 'handoff-spawned').sessionIds, SIX);
  tidy(h, 'h-b');
});

test('an abort that lands mid-seal reopens every id listed in cur.sealed, before that session\'s PTY reads resume', async () => {
  const clock = sealClock();
  const h = harness({ ids: SIX.slice(0, 3), wedged: SIX.slice(0, 3), clock });
  h.handoff.intercept({ type: 'handoff', handoffId: 'h-c', successorSocketPath: path.join(root, 'succ-c.sock'), manifestPath: h.manifestPath, deadlineMs: 60_000 }, h.reply);
  await turns(12);
  assert.equal(h.events.filter((e) => e.startsWith('painted-seal:')).length, 3, 'all three seals are in flight');

  h.handoff.intercept({ type: 'handoff-abort', handoffId: 'h-c', reason: 'mid-seal-abort' }, h.reply);
  await turns(2);

  const ids = SIX.slice(0, 3);
  assert.deepEqual(h.events.filter((e) => e.startsWith('painted-reopen:')), ids.map((id) => `painted-reopen:${id}`),
    'every id in cur.sealed is reopened, not just the one whose seal was queued first');
  const lastReopen = h.events.map((e, i) => (e.startsWith('painted-reopen:') ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  for (const id of ids) {
    const resume = h.events.indexOf(`resume:${id}`);
    assert.ok(resume > lastReopen, `${id}: the reopens are queued before any PTY read resumes`);
  }
  assert.equal(h.replies.find((m) => m.type === 'handoff-aborted').reason, 'mid-seal-abort');
  assert.equal(fs.existsSync(h.manifestPath), false, 'nothing was spawned and no manifest survives');
  assert.equal(h.events.includes('spawn:manifest=false'), false);
});
