'use strict';

// "CTM: start
// nothing without work". This file pins the profile-driven behaviour of the pieces that are unit
// addressable, IN PROCESS
//
// lib/read-pool-client.js — the constructor's `initialSize` option and the profile default
// `start` booting only `initialSize` slots, and lazy growth to `size` on demand.
// lib/read-pool-client.js + lib/env-flags.js — the idle-retire keep is the profile's
// `ctmReadPoolKeepIdle` unless the env flag is set, and the env flag wins. lib/env-flags.js
// owns only the raw CTM_READPOOL_IDLE_KEEP read plus the `idleRetireKeepIsSet` predicate; the
//        profile default is applied by lib/read-pool-client.js. That split is deliberate: env-flags.js
//        is a ~50 %-reach hub (tools/test-reach-lint.js), so importing packages/shared/memory-profile.js there
//        would tip the `hubFilesOver25Pct` ratchet, whereas read-pool-client.js is already a profile
// consumer at ~22 % reach. Behaviour is identical either way — the test's accessor-value
// contract (tests-integration/flag-lint-meta.test.js) is unchanged.
// lib/session-host-manager.js — the lazy legacy-headless-worker facade: no worker until a
// real (non-status) message, a status probe answers without forking, terminate is safe when
// the worker was never created.
//
// This file spawns NO child process. The profile is read through `getMemoryProfile`, the same
// memoized call the client makes, so the expectations hold under either profile without a
// second interpreter — and the file stays in the unit tier (tools/tier-placement-lint.js classifies a
// child-process test as integration). The small profile's END-TO-END proof (a real small-profile
// boot with readPool.size === 2 and no boot-time worker forks) is the census case in
// tests-integration/server-boot-smoke.test.js, which is where a child-process test belongs.

const test = require('node:test');
const assert = require('node:assert/strict');

const { getMemoryProfile } = require('@memda/shared/memory-profile');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { createLazyLegacyHeadlessWorker } = require('../lib/session-host-manager');
const { EventEmitter } = require('node:events');

/** Run `fn` with `names` removed from process.env, restoring the previous values afterwards. */
function withEnv(names, fn) {
  const saved = names.map((name) => [name, process.env[name]]);
  for (const name of names) delete process.env[name];
  try {
    return fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** The keep a fresh client resolves under `env` for CTM_READPOOL_IDLE_KEEP (`undefined` = unset). */
async function keepForEnv(value) {
  return withEnv(['CTM_READPOOL_IDLE_KEEP'], async () => {
    if (value !== undefined) process.env.CTM_READPOOL_IDLE_KEEP = value;
    const client = createReadPoolClient({ size: 2 });
    try {
      return client._idleRetireKeep;
    } finally {
      await client.close();
    }
  });
}

// ── sizing ────────────────────────────────────────────────────────────────────────────────

test('an explicit initialSize is clamped to [1, size]', () => {
  const three = createReadPoolClient({ size: 5, initialSize: 3 });
  const over = createReadPoolClient({ size: 5, initialSize: 99 });
  const zero = createReadPoolClient({ size: 5, initialSize: 0 });
  assert.deepEqual([three.size, three.initialSize], [5, 3]);
  assert.deepEqual([over.size, over.initialSize], [5, 5]);
  assert.deepEqual([zero.size, zero.initialSize], [5, 1]);
});

test('the default initialSize is the profile\'s ctmReadPoolInitial (never more than size)', () => {
  const profile = getMemoryProfile();
  // An explicit `size` keeps the profile's boot count; only the standard profile boots every slot.
  const client = createReadPoolClient({ size: 12 });
  const expected = profile.class === 'small' ? profile.sizes.ctmReadPoolInitial : 12;
  assert.equal(client.size, 12);
  assert.equal(client.initialSize, expected, `profile ${profile.class} boots ${expected} of 12`);
  assert.ok(client.initialSize >= 1 && client.initialSize <= client.size);
  assert.equal(client._workers.length, 12, 'every slot exists; only initialSize is started');
});

test('start() boots only initialSize slots; concurrency lazily grows the pool to size', async () => {
  const pool = createReadPoolClient({ size: 3, initialSize: 1 });
  try {
    await pool.start();
    assert.deepEqual(
      { live: pool.liveSize, ready: pool._workers.filter((w) => w.ready).length },
      { live: 1, ready: 1 },
      'start() boots exactly initialSize thread(s)',
    );
    await pool.request('ping', { ts: 1 });
    assert.equal(pool.liveSize, 1, 'a single in-flight request reuses the booted slot');
    await Promise.all([pool.request('ping', { ts: 2 }), pool.request('ping', { ts: 3 })]);
    assert.deepEqual(
      { live: pool.liveSize, ready: pool._workers.filter((w) => w.ready).length },
      { live: 2, ready: 2 },
      'concurrent work lazily grows the pool, still bounded by size',
    );
  } finally {
    await pool.close();
  }
});

// ── the idle-retire keep ──────────────────────────────────────────────────────────────────

test('with the env flag unset the keep comes from the profile', async () => {
  const profile = getMemoryProfile();
  assert.equal(await keepForEnv(undefined), profile.sizes.ctmReadPoolKeepIdle);
});

test('the env flag wins over the profile keep (and keeps the min-1 floor)', async () => {
  assert.equal(await keepForEnv('5'), 5);
  assert.equal(await keepForEnv('0'), 2, "'0' collapses to the 2-worker default, not a zero keep");
  assert.equal(await keepForEnv('abc'), 2, 'garbage collapses to the 2-worker default');
});

// ── the lazy legacy-headless-worker facade ────────────────────────────────────────────────
// init/05.js hands the router a createLazyLegacyHeadlessWorker( => S.getLegacyHeadlessWorker)
// handle, so the 42.5 MB worker thread is forked on first real use, never at boot. These assertions
// exercise the facade directly (the module itself has boot side effects and is not require-able in
// isolation).

function makeFakeWorker() {
  const worker = new EventEmitter();
  worker.posted = [];
  worker.terminated = 0;
  worker.postMessage = (m) => worker.posted.push(m);
  worker.terminate = async () => { worker.terminated += 1; return 0; };
  return worker;
}

test('the facade forks nothing until a real message arrives', () => {
  let created = 0;
  const fake = makeFakeWorker();
  const lazy = createLazyLegacyHeadlessWorker(() => { created += 1; return fake; });
  assert.equal(lazy.created, false);
  assert.equal(created, 0, 'constructing the facade must not fork the worker');
});

test('a get-status probe is answered WITHOUT forking the worker', async () => {
  let created = 0;
  const lazy = createLazyLegacyHeadlessWorker(() => { created += 1; return makeFakeWorker(); });
  const message = new Promise((resolve) => lazy.once('message', resolve));
  lazy.postMessage({ type: 'get-status', requestId: 42 });
  const reply = await message;
  assert.deepEqual(reply, { type: 'headless-status', requestId: 42, stats: null });
  assert.equal(created, 0, 'a status probe must never pay the fork');
  assert.equal(lazy.created, false);
});

test('the first real message forks the worker exactly once and forwards events', () => {
  let created = 0;
  const fake = makeFakeWorker();
  const lazy = createLazyLegacyHeadlessWorker(() => { created += 1; return fake; });
  lazy.postMessage({ type: 'destroy', sessionId: 's1' });
  lazy.postMessage({ type: 'destroy', sessionId: 's2' });
  assert.equal(created, 1, 'the worker is a lazy singleton');
  assert.equal(lazy.created, true);
  assert.deepEqual(fake.posted, [{ type: 'destroy', sessionId: 's1' }, { type: 'destroy', sessionId: 's2' }]);

  const seen = [];
  lazy.on('message', (m) => seen.push(['message', m]));
  lazy.on('exit', (code) => seen.push(['exit', code]));
  fake.emit('message', { type: 'destroyed' });
  fake.emit('exit', 0);
  assert.deepEqual(seen, [['message', { type: 'destroyed' }], ['exit', 0]], 'events are re-emitted from the worker');
});

test('terminate is safe on a never-created facade and delegates once created', async () => {
  let created = 0;
  const fake = makeFakeWorker();
  const lazy = createLazyLegacyHeadlessWorker(() => { created += 1; return fake; });
  assert.equal(await lazy.terminate(), 0, 'teardown of a never-created worker resolves 0');
  assert.equal(created, 0, 'terminate must not fork a worker just to close it');

  lazy.postMessage({ type: 'destroy', sessionId: 's1' });
  await lazy.terminate();
  assert.equal(fake.terminated, 1, 'once created, terminate delegates to the worker');
});
