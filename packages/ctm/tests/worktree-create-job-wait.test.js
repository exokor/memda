'use strict';

// The client half: `_wtCreateWithProgress`'s poll loop must ask the server to HOLD the job GET
// (`?waitMs=8000`) and, when the answer says the hold happened (`job.waited === true`), poll again
// at once instead of arming today's 850 ms timer. A box that predates the change ignores `waitMs`,
// answers immediately and carries no `waited`, so it keeps the 850 ms cadence -- the fallback is
// the whole point of keying the branch on `waited`, not on "we sent waitMs".
//
// The panel is loaded the way tests/worktrees-panel-landing-priority.test.js loads it: the real
// client file evaluated in a vm context (DOM from tests/helpers/mr-dom-shim.js). The vm's
// setTimeout/clearTimeout are a recorder here, so "polls immediately" vs "waits 850 ms" is an
// assertion about which delays were asked for, not a wall-clock race.
//
// Server half: `apiGetWorktreeCreateJob` is NOT reachable in isolation -- server.js boots its
// listeners as a require side effect, so a handler test needs a full server boot (tests-integration/
// worktree-create-job-log.test.js does that). Per the brief this file therefore covers the module
// (tests/worktree-job-waiters.test.js) + the client, and pins the server wiring STATICALLY below so
// the two call sites the module needs cannot silently disappear.
//
// The wiring lives in `server/parts/50-api-capabilities.js`: `server.js` is now a thin composition
// root that requires `server/parts/*.js` in order, so the text this file pins moved there (the
// waiters module itself is required as `../../../tools/lib/worktree-job-waiters`, one level deeper).

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { captureFrontendProgram, runFrontendProgram } = require('../bin/frontend-source');
const shim = require('./helpers/mr-dom-shim.js');

let panelProgram;
const SERVER_PART_FILE = path.join(__dirname, '..', 'server', 'parts', '50-api-capabilities.js');

let savedDocument;
let savedWindow;

test.before(async () => {
  panelProgram = await captureFrontendProgram('js/app/worktrees-panel.js');
  savedDocument = globalThis.document;
  savedWindow = globalThis.window;
  shim.installDocument();
});

test.after(() => {
  if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument;
  if (savedWindow === undefined) delete globalThis.window; else globalThis.window = savedWindow;
});

function createTimerRecorder() {
  let nextId = 1;
  const pending = new Map();
  const scheduled = [];
  return {
    scheduled,
    setTimeout(fn, ms) { const id = nextId++; pending.set(id, fn); scheduled.push({ id, ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    delays() { return scheduled.map((timer) => timer.ms); },
    fireDelay(ms) {
      const entry = scheduled.filter((timer) => timer.ms === ms && pending.has(timer.id))[0];
      if (!entry) return false;
      const fn = pending.get(entry.id);
      pending.delete(entry.id);
      fn();
      return true;
    },
  };
}

// Loads the real panel file into a vm context with just the page globals the create path touches
// (`state`, `closeModal`, `toast`, `PendingCreate`, the two index.html helpers) plus a recorder
// `fetch` that answers from `responses` in order.
function loadPanel({ responses, timers }) {
  const calls = [];
  const queue = responses.slice();
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), method: (options && options.method) || 'GET' });
    const body = queue.length > 0
      ? queue.shift()
      : { ok: true, jobId: 'job-1', status: 'succeeded', result: {} };
    return { ok: true, status: 200, json: async () => body };
  };
  const context = {
    console,
    document: globalThis.document,
    window: globalThis.window,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    AbortController,
    URL,
    fetch: fetchImpl,
    state: { token: 'tok-abc' },
    closeModal() {},
    toast() {},
    PendingCreate: { noteWorktree() {} },
    _wtCreateRequestId: () => 'req-test',
    _wtDelay: () => Promise.resolve(),
  };
  runFrontendProgram(panelProgram, context);
  return { panel: context, calls };
}

async function flushMicrotasks(times = 40) {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('a `waited` answer re-polls at once, and the poll URL carries waitMs=1000 + the machine', async () => {
  const timers = createTimerRecorder();
  const { panel, calls } = loadPanel({
    timers,
    responses: [
      { ok: true, jobId: 'job-1', status: 'running' },                                  // POST /create?async=1
      { ok: true, jobId: 'job-1', status: 'running', waited: true },                     // a HELD poll
      { ok: true, jobId: 'job-1', status: 'succeeded', result: { cwd: '/wt/feat' } },    // the winner
    ],
  });

  assert.equal(typeof panel._wtCreateWithProgress, 'function', 'the panel exposes _wtCreateWithProgress');
  const result = await panel._wtCreateWithProgress({ name: 'feat' }, { machine: 'box-1' });
  assert.deepEqual(result, { cwd: '/wt/feat' }, 'the terminal answer resolves the create');

  assert.equal(calls.length, 3, 'create + held poll + immediate re-poll');
  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[2].method, 'GET');
  for (const call of calls.slice(1)) {
    assert.ok(call.url.indexOf('/api/worktrees/create-jobs/job-1') !== -1, 'the poll targets the job: ' + call.url);
    assert.ok(call.url.indexOf('waitMs=1000') !== -1, 'the hold is requested: ' + call.url);
    assert.ok(call.url.indexOf('machine=box-1') !== -1, 'the machine routing survives the extra param: ' + call.url);
    assert.ok(call.url.indexOf('token=tok-abc') !== -1, 'the token routing survives too: ' + call.url);
  }

  // The proof that "immediately" is not the 850 ms timer: no such delay was ever armed, and the
  // third call happened without any timer firing.
  assert.equal(timers.delays().filter((ms) => ms === 850).length, 0, 'no 850 ms poll timer on the waited path');
});

test('a non-terminal answer WITHOUT `waited` keeps today\'s 850 ms cadence', async () => {
  const timers = createTimerRecorder();
  const { panel, calls } = loadPanel({
    timers,
    responses: [
      { ok: true, jobId: 'job-1', status: 'running' },                        // POST /create?async=1
      { ok: true, jobId: 'job-1', status: 'running' },                        // an older box: no `waited`
      { ok: true, jobId: 'job-1', status: 'succeeded', result: { cwd: '/wt/old' } },
    ],
  });

  const pending = panel._wtCreateWithProgress({ name: 'feat' }, { machine: 'box-1' });
  await flushMicrotasks();
  assert.equal(calls.length, 2, 'a non-terminal, unwaited answer does not re-poll on its own');

  assert.ok(timers.delays().indexOf(850) !== -1, 'the fallback poll is armed at 850 ms');
  assert.equal(timers.fireDelay(850), true, 'firing it issues the next poll');

  assert.deepEqual(await pending, { cwd: '/wt/old' });
  assert.equal(calls.length, 3);
  assert.ok(calls[2].url.indexOf('waitMs=1000') !== -1, 'the fallback poll still asks for the hold');
});

test('a terminal answer never re-polls, waited or not', async () => {
  const timers = createTimerRecorder();
  const { panel, calls } = loadPanel({
    timers,
    responses: [
      { ok: true, jobId: 'job-1', status: 'running' },
      { ok: true, jobId: 'job-1', status: 'succeeded', waited: true, result: { cwd: '/wt/done' } },
    ],
  });

  assert.deepEqual(await panel._wtCreateWithProgress({ name: 'feat' }, { machine: 'box-1' }), { cwd: '/wt/done' });
  assert.equal(calls.length, 2, 'the terminal poll ends the loop');
  assert.equal(timers.delays().filter((ms) => ms === 850).length, 0);
});

// Server half, pinned statically (see the file header: reaching the handler needs a boot).
test('wiring: the job chokepoint wakes waiters and the GET clamps waitMs / reports `waited`', () => {
  const source = fs.readFileSync(SERVER_PART_FILE, 'utf8');

  const chokepointStart = source.indexOf('function _recordWorktreeCreateJobProgress(');
  assert.ok(chokepointStart > 0, 'the job progress chokepoint is in server/parts/50-api-capabilities.js');
  const chokepoint = source.slice(chokepointStart, source.indexOf('\nfunction _pruneWorktreeCreateJobs', chokepointStart));

  // The wake must sit INSIDE the existing (stage, status) transition branch. A checkout streams
  // many output-only progress writes (same stage+status); waking on those would answer a held GET
  // per output line, so the client would re-poll once per relay round trip per line.
  const branchStart = chokepoint.indexOf('if (job._loggedStage !== progress.stage || job._loggedStatus !== progress.status) {');
  const eventsStart = chokepoint.indexOf('job.events.push({');
  assert.ok(branchStart > 0 && eventsStart > branchStart, 'the (stage, status) transition branch is in the chokepoint');
  assert.ok(/_worktreeJobWaiters\.wake\(job\.id\)/.test(chokepoint.slice(branchStart, eventsStart)),
    'a held GET is released on a (stage, status) TRANSITION, not on every write');
  assert.equal((chokepoint.match(/_worktreeJobWaiters\.wake\(/g) || []).length, 1, 'the chokepoint wakes waiters in exactly one place');
  assert.ok(!/_worktreeJobWaiters\.wake\(/.test(chokepoint.slice(eventsStart)),
    'nothing releases waiters after the transition branch (output-only writes do not)');

  const handlerStart = source.indexOf('function apiGetWorktreeCreateJob(');
  assert.ok(handlerStart > 0, 'the job GET handler is in server/parts/50-api-capabilities.js');
  const handler = source.slice(handlerStart, source.indexOf('\nfunction apiCancelWorktreeCreateJob', handlerStart));
  assert.ok(/clampWaitMs\(reqUrl\.searchParams\.get\('waitMs'\)\)/.test(handler), 'waitMs is parsed and clamped');
  assert.ok(/_worktreeJobWaiters\.wait\(job\.id, waitMs, \{ signal: waitAbort\.signal \}\)/.test(handler), 'the hold is awaited with the disconnect signal');
  assert.ok(/req\.on\('close', \(\) => waitAbort\.abort\(\)\)/.test(handler), 'a client disconnect releases the waiter');
  assert.ok(/waited: true/.test(handler), 'a held answer is marked `waited: true`');
  // The no-wait answer must stay exactly today's payload.
  assert.ok(/: S\._publicWorktreeCreateJob\(job\)\)\)/.test(handler), 'waitMs=0 answers the unmodified job payload');
});
