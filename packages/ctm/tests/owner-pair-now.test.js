'use strict';
// @test-inputs: ../public/js/core/owner-pair-now.js

// The
// in-page pairing module the owner-gate toast's "Pair now" button runs.
//
// Every seam is injected (fetch, both timers, the clock, the browser label), so the whole flow is driven
// here with no server, no port, no browser and no jsdom. The doors are the contract:
//   POST /api/auth/desktop-pairing/start                  {machine_label} -> {ok, request, presence?}
//   POST /api/auth/desktop-pairing/:id/presence-approve    {}            -> {ok, state} | 4xx/5xx {error}
//   POST /api/auth/desktop-pairing/:id/complete            {machine_label} -> {ok, state}
//
// The load-bearing rule here: the ONLY call that can raise a Touch ID prompt is
// `/:id/presence-approve`, and it must be reached only after /start answered with an ENROLLED presence
// key. Several tests below assert the ABSENCE of that call — that is the point of the file.

const test = require('node:test');
const assert = require('node:assert/strict');

const pairNow = require('../public/js/core/owner-pair-now.js');
const {
  CTM_OWNER_PAIR_POLL_MS, ownerPairStartUrl, ownerPairPresenceApproveUrl, ownerPairCompleteUrl,
  ownerPairPresenceOf, ownerPairLabel, ctmOwnerPairNow,
} = pairNow;

const flush = () => new Promise((resolve) => setImmediate(resolve));
const NOW = 1_700_000_000_000;
const START = ownerPairStartUrl();
const ID = 'req-1';
const APPROVE = ownerPairPresenceApproveUrl(ID);
const COMPLETE = ownerPairCompleteUrl(ID);

/** A URL-routed fetch double that records every call. `reply` may be a value or `(init, calls) => value`. */
function fakeFetch(handlers) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: url, init: init });
    const handler = handlers.find((h) => h.match(url, init, calls));
    if (!handler) throw new Error('unexpected url ' + url);
    const answer = typeof handler.reply === 'function' ? await handler.reply(init, calls) : handler.reply;
    if (answer && answer.throw) throw new Error(answer.throw);
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body };
  };
  impl.calls = calls;
  impl.urlCalls = (url) => calls.filter((c) => c.url === url);
  return impl;
}

/** The default happy start answer: an enrolled presence key on this Mac. */
function startAnswer(overrides) {
  const body = {
    ok: true,
    request: { id: ID, code: '123-456', expires_at: 1_700_000_600_000, machine_label: 'Chrome on macOS' },
    presence: { available: true, enrolled: true },
  };
  return { status: 200, body: Object.assign(body, overrides && overrides.body) };
}

/** Hand-driven timers, so "poll every 2000 ms" is a readable assertion rather than a real wait. */
function manualTimers() {
  const scheduled = [];
  return {
    scheduled: scheduled,
    setTimer: (fn, ms) => { const handle = { fn: fn, ms: ms, cleared: false }; scheduled.push(handle); return handle; },
    clearTimer: (handle) => { if (handle) handle.cleared = true; },
    pending: () => scheduled.filter((s) => !s.cleared).length,
    /** Run the oldest live timer's callback, and let the async tick it starts settle. */
    async fire() {
      const next = scheduled.find((s) => !s.cleared);
      if (!next) return false;
      next.cleared = true;
      next.fn();
      await flush(); await flush(); await flush();
      return true;
    },
  };
}

function runPair(handlers, options) {
  const fetchImpl = fakeFetch(handlers);
  const timers = manualTimers();
  const stages = [];
  const promise = ctmOwnerPairNow(Object.assign({
    fetchImpl: fetchImpl, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    onStage: (stage) => stages.push(stage),
    // A frozen clock: `startAnswer()`'s expires_at is ten minutes past NOW, so the wait is never
    // spuriously expired by the real wall clock (the expiry tests inject their own `now`).
    now: () => NOW,
  }, options));
  return { promise: promise, fetchImpl: fetchImpl, timers: timers, stages: stages };
}

// --- the URLs (the contract the server doors are mounted at) ---------------------------------------

test('the three door URLs are exactly the documented paths, id-escaped', () => {
  assert.equal(START, '/api/auth/desktop-pairing/start');
  assert.equal(ownerPairPresenceApproveUrl('a b/c'), '/api/auth/desktop-pairing/a%20b%2Fc/presence-approve');
  assert.equal(ownerPairCompleteUrl('a b/c'), '/api/auth/desktop-pairing/a%20b%2Fc/complete');
  assert.equal(ownerPairCompleteUrl(null), '/api/auth/desktop-pairing//complete');
});

// --- the happy path: start -> Touch ID -> complete ------------------------------------------------

test('an enrolled Mac goes start -> presence-approve -> complete and answers {ok:true}', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer() },
    { match: (url) => url === APPROVE, reply: { status: 200, body: { ok: true, state: 'approved' } } },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'approved' } } },
  ]);

  assert.deepEqual(await run.promise, { ok: true });
  assert.deepEqual(run.stages, ['starting', 'touch-id', 'finishing'], 'the stages the toast can narrate');
  assert.equal(run.fetchImpl.calls.length, 3, 'one call per door, and no polling on success');
  assert.deepEqual(run.fetchImpl.calls.map((c) => c.url), [START, APPROVE, COMPLETE]);
});

test('every door is a same-origin JSON POST, and each carries the body the door expects', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer() },
    { match: (url) => url === APPROVE, reply: { status: 200, body: { ok: true, state: 'approved' } } },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'approved' } } },
  ], { machineLabel: 'Chrome on macOS' });
  await run.promise;

  for (const call of run.fetchImpl.calls) {
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.credentials, 'same-origin', 'the pairing rides the browser session cookie');
    assert.equal(call.init.headers['Content-Type'], 'application/json');
    assert.equal(call.init.headers.Accept, 'application/json');
    assert.equal(typeof call.init.body, 'string');
  }
  assert.deepEqual(JSON.parse(run.fetchImpl.calls[0].init.body), { machine_label: 'Chrome on macOS' });
  assert.deepEqual(JSON.parse(run.fetchImpl.calls[1].init.body), {}, 'presence-approve takes an empty body');
  assert.deepEqual(JSON.parse(run.fetchImpl.calls[2].init.body), { machine_label: 'Chrome on macOS' });
});

test('the start body takes the caller\'s machine label, else one derived from the browser', async () => {
  const explicit = runPair([
    { match: (url) => url === START, reply: startAnswer() },
    { match: (url) => url === APPROVE, reply: { status: 200, body: { ok: true, state: 'approved' } } },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'approved' } } },
  ], { machineLabel: '   My Mac   ' });
  await explicit.promise;
  assert.deepEqual(JSON.parse(explicit.fetchImpl.calls[0].init.body), { machine_label: 'My Mac' }, 'trimmed');

  const derived = runPair([
    { match: (url) => url === START, reply: startAnswer() },
    { match: (url) => url === APPROVE, reply: { status: 200, body: { ok: true, state: 'approved' } } },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'approved' } } },
  ], { navigator: { userAgent: 'Mozilla/5.0 ... Chrome/120 Safari/537', platform: 'MacIntel' } });
  await derived.promise;
  assert.deepEqual(JSON.parse(derived.fetchImpl.calls[0].init.body), { machine_label: 'Chrome on macOS' });
});

// --- The presence-approve failures --------------------------------------------------------

test('409 presence_cancelled is `cancelled` — and no /complete is ever sent', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer() },
    { match: (url) => url === APPROVE, reply: { status: 409, body: { error: 'presence_cancelled' } } },
  ]);
  assert.deepEqual(await run.promise, { ok: false, error: 'cancelled' });
  assert.equal(run.fetchImpl.urlCalls(COMPLETE).length, 0, 'a cancelled Touch ID never completes');
  assert.deepEqual(run.stages, ['starting', 'touch-id']);
});

test('429 presence_busy is `busy`', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer() },
    { match: (url) => url === APPROVE, reply: { status: 429, body: { error: 'presence_busy' } } },
  ]);
  assert.deepEqual(await run.promise, { ok: false, error: 'busy' });
  assert.equal(run.fetchImpl.urlCalls(COMPLETE).length, 0);
});

test('409 presence_not_enrolled falls back to the phone rather than failing', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer() },
    { match: (url) => url === APPROVE, reply: { status: 409, body: { error: 'presence_not_enrolled' } } },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'pending' } } },
  ], { pollMs: 2000 });
  const answer = await run.promise;
  assert.equal(answer.ok, false);
  assert.equal(answer.fallback, 'phone', 'no key here, so the phone approval is the way');
  assert.equal(answer.code, '123-456');
  assert.equal(typeof answer.done.then, 'function');
  assert.equal(run.stages.at(-1), 'waiting-phone');
  await run.timers.fire(); // the first poll lands and settles the flow; nothing else must hang
  assert.equal(run.fetchImpl.urlCalls(APPROVE).length, 1, 'presence-approve is attempted exactly once');
});

test('503 presence_unavailable falls back to the phone', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer() },
    { match: (url) => url === APPROVE, reply: { status: 503, body: { error: 'presence_unavailable' } } },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'pending' } } },
  ], { onStage: () => {} });
  const answer = await run.promise;
  assert.equal(answer.fallback, 'phone');
  await run.timers.fire();
  answer.done.then(() => {}, () => {});
});

test('any other presence-approve refusal (a 502 coordinator code, or a transport fault) falls back to the phone', async () => {
  for (const reply of [{ status: 502, body: { error: 'coordinator_unreachable' } }, { throw: 'socket hang up' }]) {
    const run = runPair([
      { match: (url) => url === START, reply: startAnswer() },
      { match: (url) => url === APPROVE, reply: reply },
      { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'pending' } } },
    ]);
    const answer = await run.promise;
    assert.equal(answer.fallback, 'phone', JSON.stringify(reply) + ' -> phone fallback');
    await run.timers.fire();
  }
});

// --- No enrolled key -> NO Touch ID call at all ---------------------------------------------

test('`presence.enrolled:false` shows the code and never touches the key', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer({ body: { presence: { available: true, enrolled: false } } }) },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'pending' } } },
  ]);
  const answer = await run.promise;
  assert.equal(answer.fallback, 'phone');
  assert.equal(run.fetchImpl.urlCalls(APPROVE).length, 0, 'no presence-approve call when not enrolled');
  assert.deepEqual(run.stages, ['starting', 'waiting-phone']);
  await run.timers.fire();
});

test('a start answer with NO presence block (an older server) falls back without a key call', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: { status: 200, body: { ok: true, request: { id: ID, code: '000-111', expires_at: 0 } } } },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'pending' } } },
  ]);
  const answer = await run.promise;
  assert.equal(answer.fallback, 'phone');
  assert.equal(answer.code, '000-111');
  assert.equal(run.fetchImpl.urlCalls(APPROVE).length, 0, 'a missing block is never read as "has a key"');
  await run.timers.fire();
});

test('`presence.available:false` also falls back, whatever `enrolled` claims', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer({ body: { presence: { available: false, enrolled: true, reason: 'no_secure_enclave' } } }) },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'pending' } } },
  ]);
  const answer = await run.promise;
  assert.equal(answer.fallback, 'phone');
  assert.equal(run.fetchImpl.urlCalls(APPROVE).length, 0);
  await run.timers.fire();
});

// --- the phone wait: poll every pollMs, settle once ------------------------------------------------

test('the phone wait polls /complete every pollMs and settles on the first approving answer', async () => {
  let completes = 0;
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer({ body: { presence: { available: false, enrolled: false } } }) },
    {
      match: (url) => url === COMPLETE,
      reply: () => {
        completes += 1;
        return completes < 3 ? { status: 200, body: { ok: true, state: 'pending' } } : { status: 200, body: { ok: true, state: 'approved' } };
      },
    },
  ]);

  const answer = await run.promise;
  assert.equal(answer.fallback, 'phone');
  await flush(); await flush(); await flush(); // the first poll, fired immediately
  assert.equal(completes, 1, 'the first poll does not wait for the interval');
  assert.equal(run.timers.scheduled[0].ms, CTM_OWNER_PAIR_POLL_MS, 'the interval is the module constant');
  assert.equal(CTM_OWNER_PAIR_POLL_MS, 2000);

  await run.timers.fire();
  assert.equal(completes, 2, 'pending keeps asking');
  assert.equal(run.timers.pending(), 1, 'exactly one timer is armed at a time');

  await run.timers.fire();
  assert.equal(completes, 3);
  assert.deepEqual(await answer.done, { ok: true, state: 'approved' });
  assert.equal(run.timers.pending(), 0, 'an approved wait stops polling');
});

test('a denied completion ends the wait as not-ok and stops polling', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer({ body: { presence: { available: false, enrolled: false } } }) },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'denied' } } },
  ]);
  const answer = await run.promise;
  assert.deepEqual(await answer.done, { ok: false, state: 'denied' });
  assert.equal(run.timers.pending(), 0);
});

test('a request whose expires_at has passed ends the wait as expired without polling', async () => {
  let completes = 0;
  const run = runPair([
    {
      match: (url) => url === START,
      reply: { status: 200, body: { ok: true, request: { id: ID, code: '123-456', expires_at: 1_000 }, presence: { available: false, enrolled: false } } },
    },
    { match: (url) => url === COMPLETE, reply: () => { completes += 1; return { status: 200, body: { ok: true, state: 'pending' } }; } },
  ], { now: () => 2_000 });
  const answer = await run.promise;
  assert.deepEqual(await answer.done, { ok: false, state: 'expired' });
  assert.equal(completes, 0, 'an expired request is never polled');
  assert.equal(run.timers.pending(), 0);
});

test('an ISO expires_at is read the same way as an epoch number', async () => {
  const run = runPair([
    {
      match: (url) => url === START,
      reply: { status: 200, body: { ok: true, request: { id: ID, code: '123-456', expires_at: '2023-11-14T22:20:00.000Z' }, presence: { available: false, enrolled: false } } },
    },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'pending' } } },
  ], { now: () => 1_700_000_600_000 });
  const answer = await run.promise;
  assert.deepEqual(await answer.done, { ok: false, state: 'expired' });
});

test('a failed /complete read is "pending" — the wait keeps asking rather than giving up', async () => {
  let completes = 0;
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer({ body: { presence: { available: false, enrolled: false } } }) },
    {
      match: (url) => url === COMPLETE,
      reply: () => {
        completes += 1;
        if (completes === 1) return { throw: 'network down' };
        if (completes === 2) return { status: 500, body: { error: 'coordinator_down' } };
        return { status: 200, body: { ok: true, state: 'approved' } };
      },
    },
  ]);
  const answer = await run.promise;
  await flush(); await flush(); await flush();
  await run.timers.fire();
  await run.timers.fire();
  assert.deepEqual(await answer.done, { ok: true, state: 'approved' });
  assert.equal(completes, 3);
});

test('after Touch ID the pairing is not done until /complete lands the cookie', async () => {
  let completes = 0;
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer() },
    { match: (url) => url === APPROVE, reply: { status: 200, body: { ok: true, state: 'approved' } } },
    {
      match: (url) => url === COMPLETE,
      reply: () => {
        completes += 1;
        return completes === 1 ? { status: 200, body: { ok: true, state: 'pending' } } : { status: 200, body: { ok: true, state: 'approved' } };
      },
    },
  ]);
  const answer = await run.promise;
  assert.equal(answer.fallback, 'phone', 'a pending /complete keeps the owner in the wait');
  await run.timers.fire();
  assert.deepEqual(await answer.done, { ok: true, state: 'approved' });
  assert.deepEqual(run.stages, ['starting', 'touch-id', 'finishing', 'waiting-phone']);
});

test('Touch ID followed by a denied /complete is `failed`, not a phone wait', async () => {
  const run = runPair([
    { match: (url) => url === START, reply: startAnswer() },
    { match: (url) => url === APPROVE, reply: { status: 200, body: { ok: true, state: 'approved' } } },
    { match: (url) => url === COMPLETE, reply: { status: 200, body: { ok: true, state: 'denied' } } },
  ]);
  assert.deepEqual(await run.promise, { ok: false, error: 'failed' });
});

// --- the failure paths ------------------------------------------------------------------------------

test('a start door that refuses, or is unreachable, is `failed` — never a throw', async () => {
  const refused = runPair([{ match: (url) => url === START, reply: { status: 500, body: { error: 'boom' } } }]);
  assert.deepEqual(await refused.promise, { ok: false, error: 'failed' });

  const offline = runPair([{ match: (url) => url === START, reply: { throw: 'ECONNREFUSED' } }]);
  assert.deepEqual(await offline.promise, { ok: false, error: 'failed' });

  const notOk = runPair([{ match: (url) => url === START, reply: { status: 200, body: { ok: false } } }]);
  assert.deepEqual(await notOk.promise, { ok: false, error: 'failed' });

  const noId = runPair([{ match: (url) => url === START, reply: { status: 200, body: { ok: true, request: { code: '123-456' } } } }]);
  assert.deepEqual(await noId.promise, { ok: false, error: 'failed' }, 'a request with no id cannot be completed');
});

test('a non-JSON body is "no answer", not a fault the owner sees', async () => {
  const run = runPair([{ match: (url) => url === START, reply: { status: 200, body: null } }]);
  assert.deepEqual(await run.promise, { ok: false, error: 'failed' });
});

test('no fetch at all answers `failed` rather than hanging', async () => {
  const answer = await ctmOwnerPairNow({ fetchImpl: null, onStage: () => {} });
  assert.deepEqual(answer, { ok: false, error: 'failed' });
});

// --- the presence block + the label helpers --------------------------------------------------------

test('ownerPairPresenceOf never reads a malformed block as "this Mac has a key"', () => {
  assert.deepEqual(ownerPairPresenceOf(null), { available: false, enrolled: false, reason: '' });
  assert.deepEqual(ownerPairPresenceOf({}), { available: false, enrolled: false, reason: '' });
  assert.deepEqual(ownerPairPresenceOf({ presence: null }), { available: false, enrolled: false, reason: '' });
  assert.deepEqual(ownerPairPresenceOf({ presence: 'yes' }), { available: false, enrolled: false, reason: '' });
  assert.deepEqual(ownerPairPresenceOf({ presence: {} }), { available: false, enrolled: false, reason: '' });
  assert.deepEqual(ownerPairPresenceOf({ presence: { available: true } }), { available: true, enrolled: false, reason: '' });
  assert.deepEqual(ownerPairPresenceOf({ presence: { available: false, enrolled: true } }), { available: false, enrolled: false, reason: '' });
  assert.deepEqual(ownerPairPresenceOf({ presence: { available: true, enrolled: true, reason: ' ok ' } }), { available: true, enrolled: true, reason: 'ok' });
});

test('ownerPairLabel names the browser and the OS in plain words — never the raw UA string', () => {
  assert.equal(ownerPairLabel({ userAgent: 'Mozilla/5.0 Chrome/120 Safari/537', platform: 'MacIntel' }), 'Chrome on macOS');
  assert.equal(ownerPairLabel({ userAgent: 'Mozilla/5.0 Firefox/121', platform: 'Win32' }), 'Firefox on Windows');
  assert.equal(ownerPairLabel({ userAgent: 'Mozilla/5.0 Version/17 Safari/605', platform: 'iPhone' }), 'Safari on iOS');
  assert.equal(ownerPairLabel({ userAgent: 'Mozilla/5.0 Edg/120' }), 'Edge on this computer');
  assert.equal(ownerPairLabel({}), 'Browser on this computer');
});

test('module.exports carries the page globals the classic <script> load declares', () => {
  for (const name of ['CTM_OWNER_PAIR_POLL_MS', 'ownerPairStartUrl', 'ownerPairPresenceApproveUrl', 'ownerPairCompleteUrl', 'ownerPairPresenceOf', 'ownerPairLabel', 'ctmOwnerPairNow']) {
    assert.ok(name in pairNow, name + ' is exported');
  }
});
