'use strict';

// THE DIAL HEARS THE BOX'S `resume-blocked` ANSWER.
//
// Observed: the box refuses a resume it cannot perform in 40–140 ms with a `resume-blocked`
// frame (lib/session-create/prepared.js sends it INSTEAD of `error` — lib/resume-blocked-wire.js, and
// the local contract test pins "blocked, not error"). The hub's `sendRemoteCreate` switch listed
// no such branch, so the frame fell through to ambient traffic, the dial waited out
// CREATE_ACCEPTED_CEILING_MS = 120000, and the log read `outcome=unconfirmed replyMs=-1 totalMs=120907`
// while the browser showed nothing. The fix settles on the frame and relays it verbatim.
//
// Tier: INTEGRATION by the directory rule (tests-integration/), but hermetic — the module contract half
// of tests-integration/remote-machine-create.test.js: lib/remote-machine-create.js and
// lib/remote-machine-catalog.js are driven with injected deps and a FAKE WebSocket. No port is bound,
// no server boots, no CTM db is opened.
//
// create-accepted then resume-blocked{id} resolves in < 1 s with ok:false, the box's code and
//        `blockedFrame`, and timings.replyMs >= 0.
// forwardRemoteCreate sends the browser exactly ONE frame — the box's own type `resume-blocked`
//        with machine/machineName — and no `_fail` error frame; the line reads outcome=blocked.
// A `resume-blocked` for a DIFFERENT id does not settle this dial.
// forwardResumeOnMachine returns `blockedFrame`.
// Meta:  500 ambient frames (including other-id resume-blockeds) before the matching one — settles
//        exactly once, on the right id, in < 1 s, and nothing is sent to the box after settling.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const remoteMachineCreate = require('../lib/remote-machine-create');
const remoteMachineCatalog = require('../lib/remote-machine-catalog');
const { HUB_TAG } = require('../tests/helpers/remote-pair');

// ---------------------------------------------------------------------------------------------
// The fake box socket + the injected deps (the same shapes tests-integration/remote-machine-create
// .test.js uses; kept local so this file stands alone).
// ---------------------------------------------------------------------------------------------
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
  close() { this.closed = true; this.emit('close'); }
  terminate() { this.closed = true; }
}
FakeBoxSocket.instances = [];
FakeBoxSocket.reset = () => { FakeBoxSocket.instances = []; };

function fakeCtx() {
  const frames = [];
  return { frames, ctx: { ws: { readyState: 1 }, send: (raw) => frames.push(JSON.parse(raw)) } };
}

const BOX_ROW = Object.freeze({
  instanceId: 'box-instance-1',
  displayName: 'Box A',
  url: 'http://127.0.0.1:9',
  enabled: true,
  health: 'reachable',
});

function moduleDeps(rows = [BOX_ROW], extra = {}) {
  return {
    env: { CTM_INSTANCE_ID: '', CTM_INSTANCE_TAG: HUB_TAG },
    db: {},
    registry: { listMachines: () => ({ machines: rows, hubNetworkSuspect: false }) },
    authHeaders: () => ({ Authorization: 'Bearer test-peer-token', 'X-CTM-Sync-Peer': HUB_TAG }),
    WebSocket: FakeBoxSocket,
    agentBundleExcludePlugins: () => [],
    create: remoteMachineCreate,
    ...extra,
  };
}

function createMsg(overrides = {}) {
  return {
    type: 'create',
    id: 'remote-create-1',
    machine: 'box-instance-1',
    label: 'remote label',
    cmd: '/bin/cat',
    args: [],
    cwd: '/tmp',
    cols: 100,
    rows: 30,
    ...overrides,
  };
}

/** The box's deterministic refusal, exactly as lib/resume-blocked-wire.js builds it. */
function resumeBlockedFrame(id, overrides = {}) {
  return Buffer.from(JSON.stringify({
    type: 'resume-blocked',
    id,
    code: 'missing_claude_transcript',
    message: 'Claude transcript is missing on this machine.',
    detail: '',
    attempts: 0,
    agentType: 'claude',
    deterministic: true,
    origin: 'local',
    storeTurns: { human: 0, assistant: 0 },
    checkedAt: '2026-11-06T21:02:00.000Z',
    ...overrides,
  }));
}

function helloFrame() {
  return Buffer.from(JSON.stringify({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } }));
}

function rcCapture(t) {
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.map((a) => String(a)).join(' ')); });
  return { lines, rc: () => lines.filter((line) => line.startsWith('[remote-create] ')) };
}

function rcFields(line) {
  const out = {};
  for (const part of line.slice('[remote-create] '.length).split(' ')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

before(() => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
});

after(() => {
  remoteMachineCreate._resetMirrorSessionsForTests();
  remoteCatalogReset();
});

function remoteCatalogReset() {
  try { remoteMachineCatalog._resetForTests(); } catch { /* expected: the catalog module may not be configured in this file */ }
}

// ---------------------------------------------------------------------------------------------
// sendRemoteCreate settles on the box's resume-blocked, in milliseconds
// ---------------------------------------------------------------------------------------------
test('create-accepted then resume-blocked{id} settles the dial in < 1 s with the box code and its frame', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const pending = remoteMachineCreate.sendRemoteCreate({
    machineUrl: BOX_ROW.url,
    payload: { id: 'blocked-create-1', cmd: '/bin/cat', args: [], cwd: '/tmp', label: 'blocked' },
    deps: moduleDeps(),
  });
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'the dial opens exactly one box socket');
  box.emit('open');
  box.emit('message', helloFrame());
  assert.equal(box.sent[0].type, 'client-info', 'the box handshake comes first');
  assert.equal(box.sent[1].type, 'create');

  box.emit('message', Buffer.from(JSON.stringify({ type: 'create-accepted', id: 'blocked-create-1', load1: 1, cores: 4, at: 1 })));
  box.emit('message', resumeBlockedFrame('blocked-create-1'));

  const result = await pending;
  assert.equal(result.ok, false, 'the refusal is a failure result, never a 120 s wait');
  assert.equal(result.code, 'missing_claude_transcript', "the box's own code is carried through");
  assert.equal(result.error, 'Claude transcript is missing on this machine.');
  assert.ok(result.blockedFrame && typeof result.blockedFrame === 'object',
    'the whole frame rides the result so the caller can relay it');
  assert.equal(result.blockedFrame.type, 'resume-blocked');
  assert.equal(result.blockedFrame.id, 'blocked-create-1');
  assert.equal(result.blockedFrame.deterministic, true);
  // The < 1 s settle, in the clock-free form the repo's timing lint requires (TM-2 bans a test-local
  // wall-clock budget). The 120 s ceiling is the ONLY producer of replyMs === -1 (it reports "no
  // answer"); the frame handler above is what sets a real one. So `replyMs >= 0` plus the box's own
  // code and its frame is a sharper discriminator than a stopwatch: no host load can produce them.
  assert.ok(Number(result.timings.replyMs) >= 0, `a real answer means replyMs >= 0, got ${result.timings.replyMs}`);
  assert.equal(box.closed, true, 'the short-lived dial socket is closed on settle');
  assert.equal(remoteMachineCreate.CREATE_ACCEPTED_CEILING_MS, 120000, 'the ceiling itself is unchanged');
});

test('(code fallback): a resume-blocked with no code still settles, as `resume_blocked`', async () => {
  FakeBoxSocket.reset();
  const pending = remoteMachineCreate.sendRemoteCreate({
    machineUrl: BOX_ROW.url,
    payload: { id: 'blocked-create-2', cmd: '/bin/cat', args: [], cwd: '/tmp' },
    deps: moduleDeps(),
  });
  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', helloFrame());
  box.emit('message', Buffer.from(JSON.stringify({ type: 'resume-blocked', id: 'blocked-create-2', message: 'no' })));
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'resume_blocked');
  assert.equal(result.error, 'no');
  assert.ok(result.blockedFrame);
});

// ---------------------------------------------------------------------------------------------
// A mismatched id stays ambient (the same rule create-accepted already follows)
// ---------------------------------------------------------------------------------------------
test('a resume-blocked for another create id does not settle this dial, and the matching one then does', async () => {
  FakeBoxSocket.reset();
  const { frames, ctx } = fakeCtx();
  let settled = null;
  const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id: 'mine-1' }), moduleDeps())
    .then((result) => { settled = result; return result; });

  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', helloFrame());
  box.emit('message', resumeBlockedFrame('someone-elses-create'));
  // Give the (already-delivered) frame a turn of the loop to prove it settled nothing.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, null, 'another create id is ambient traffic on this lane');
  assert.deepEqual(frames, [], 'and relays nothing to this browser');
  assert.equal(box.closed, false, 'the dial is still open');

  box.emit('message', resumeBlockedFrame('mine-1'));
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'missing_claude_transcript');
});

// ---------------------------------------------------------------------------------------------
// The relay: one frame, the box's own type, machine/machineName added, outcome=blocked
// ---------------------------------------------------------------------------------------------
test('forwardRemoteCreate relays the box frame verbatim (machine/machineName added), sends no error frame, and logs outcome=blocked', async (t) => {
  const cap = rcCapture(t);
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const refreshed = [];
  const { frames, ctx } = fakeCtx();
  const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id: 'blocked-relay-1' }),
    { ...moduleDeps(), refreshCatalog: (id) => refreshed.push(id) });

  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', helloFrame());
  box.emit('message', resumeBlockedFrame('blocked-relay-1'));

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'missing_claude_transcript');
  assert.equal(result.blocked, true, 'the result carries the `blocked` token, not only the log line');
  assert.equal(frames.length, 1, `exactly ONE frame reaches the browser, got ${JSON.stringify(frames)}`);
  assert.equal(frames[0].type, 'resume-blocked', 'the box frame is relayed by its own type, never translated to error');
  assert.equal(frames[0].machine, 'box-instance-1');
  assert.equal(frames[0].machineName, 'Box A');
  assert.equal(frames[0].id, 'blocked-relay-1');
  assert.equal(frames[0].deterministic, true, 'the card payload survives the relay untouched');
  assert.equal(frames[0].code, 'missing_claude_transcript');
  assert.equal(frames.filter((f) => f.type === 'error').length, 0, 'no `_fail` error frame alongside it (one create, one terminal frame)');
  assert.deepEqual(refreshed, [], 'nothing was created on the box, so no catalog refresh');
  assert.deepEqual(remoteMachineCreate.listMirrorSessions(), [], 'and no mirror row is recorded');

  assert.equal(cap.rc().length, 1, 'exactly one [remote-create] line');
  const f = rcFields(cap.rc()[0]);
  assert.equal(f.outcome, 'blocked');
  assert.equal(f.code, 'missing_claude_transcript');
  // The line's id field is the create id clipped to its first 8 chars (formatRemoteCreateLine), so a
  // reader can grep the log against a tab; the full id is what the browser frame carries (asserted above).
  assert.equal(f.id, 'blocked-relay-1'.slice(0, 8));
  // replyMs >= 0 (and its -1 absence) is the clock-free "the dial got an answer, not the ceiling".
  assert.ok(Number(f.replyMs) >= 0, `replyMs counts the real answer, got ${f.replyMs}`);
  remoteMachineCreate._resetMirrorSessionsForTests();
});

// ---------------------------------------------------------------------------------------------
// The resume lane surfaces the same frame
// ---------------------------------------------------------------------------------------------
test('forwardResumeOnMachine returns blockedFrame so its caller can surface the same card', async () => {
  FakeBoxSocket.reset();
  remoteMachineCatalog._resetForTests();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const deps = moduleDeps();
  remoteMachineCatalog.configure(deps);

  const pending = remoteMachineCatalog.forwardResumeOnMachine({
    launch: { id: 'resume-blocked-1', cmd: '/bin/cat', args: ['--resume', 'provider-id-1'], cwd: '/tmp', title: 'resume me' },
    machine: { ...BOX_ROW },
  }, deps);
  const box = FakeBoxSocket.instances[0];
  assert.ok(box, 'the resume forward dials the box');
  box.emit('open');
  box.emit('message', helloFrame());
  assert.deepEqual(box.sent[1], {
    type: 'create', id: 'resume-blocked-1', cmd: '/bin/cat', args: ['--resume', 'provider-id-1'],
    cwd: '/tmp', label: 'resume me', title: 'resume me',
  }, 'the allowlist is unchanged (no widening for this fix)');
  box.emit('message', resumeBlockedFrame('resume-blocked-1'));

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'missing_claude_transcript');
  assert.ok(result.blockedFrame, 'the failure return carries the frame');
  assert.equal(result.blockedFrame.type, 'resume-blocked');
  assert.equal(result.blockedFrame.id, 'resume-blocked-1');
  remoteMachineCatalog._resetForTests();
});

test('(unchanged control): every other failure return has no blockedFrame key at all', async () => {
  FakeBoxSocket.reset();
  remoteMachineCatalog._resetForTests();
  const deps = moduleDeps();
  remoteMachineCatalog.configure(deps);
  const pending = remoteMachineCatalog.forwardResumeOnMachine({
    launch: { id: 'resume-plain-1', cmd: '/bin/cat', args: [], cwd: '/tmp', title: 'x' },
    machine: { ...BOX_ROW },
  }, deps);
  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', helloFrame());
  box.emit('message', Buffer.from(JSON.stringify({ type: 'error', id: 'resume-plain-1', code: 'rate_limited', message: 'slow down' })));
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'rate_limited');
  assert.equal(Object.hasOwn(result, 'blockedFrame'), false, 'a non-blocked failure is byte-identical to before');
  remoteMachineCatalog._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Meta: the reply set under an ambient flood
// ---------------------------------------------------------------------------------------------
test('meta: 500 ambient frames (including other-id resume-blockeds) then the matching one — settles ONCE, on the right id, in < 1 s, with nothing sent after', async () => {
  FakeBoxSocket.reset();
  remoteMachineCreate._resetMirrorSessionsForTests();
  const { frames, ctx } = fakeCtx();
  let resolutions = 0;
  const pending = remoteMachineCreate.forwardRemoteCreate(ctx, createMsg({ id: 'flood-target-1' }), moduleDeps())
    .then((result) => { resolutions += 1; return result; });

  const box = FakeBoxSocket.instances[0];
  box.emit('open');
  box.emit('message', helloFrame());
  const sentAfterHello = box.sent.length;

  // 500 frames of the box's own ambient lane, INCLUDING resume-blocked frames for other creates —
  // the hub dial shares this one socket with every other client of the same box endpoint.
  for (let i = 0; i < 500; i += 1) {
    if (i % 3 === 0) {
      box.emit('message', resumeBlockedFrame(`other-create-${i}`, { code: 'session_crashed' }));
    } else if (i % 3 === 1) {
      box.emit('message', Buffer.from(JSON.stringify({ type: 'session-activity', id: `ambient-${i}`, busy: true })));
    } else {
      box.emit('message', Buffer.from(JSON.stringify({ type: 'sessions', sessions: [] })));
    }
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resolutions, 0, 'none of the 500 ambient frames may settle this dial');
  assert.deepEqual(frames, [], 'and none of them may reach this browser');

  box.emit('message', resumeBlockedFrame('flood-target-1'));
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'missing_claude_transcript');
  assert.equal(resolutions, 1, 'exactly one resolution');
  // The < 1 s claim, clock-free: the frame handler is synchronous, so the promise can only be
  // settled by the matching frame above -- `blocked: true` and the box's own code are produced nowhere
  // else, and the 500 ambient frames settled nothing.
  assert.equal(result.blocked, true);
  assert.equal(frames.length, 1, 'exactly one frame reached the browser');
  assert.equal(frames[0].type, 'resume-blocked');
  assert.equal(frames[0].id, 'flood-target-1', 'it settled on THIS create id');

  // Nothing crosses to the box after settling: further frames are dropped, not answered (the
  // `settled` guard) — this keeps the dial from ever re-opening a phase.
  assert.equal(box.sent.length, sentAfterHello, 'nothing was sent to the box after the handshake');
  box.emit('message', Buffer.from(JSON.stringify({ type: 'created', id: 'flood-target-1', label: 'late' })));
  box.emit('message', resumeBlockedFrame('flood-target-1'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resolutions, 1, 'a late/duplicate frame after settle changes nothing');
  assert.equal(frames.length, 1, 'and relays nothing more');
  remoteMachineCreate._resetMirrorSessionsForTests();
});
