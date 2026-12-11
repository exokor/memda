'use strict';

// A push claim that times out
// in the DB-owner worker must be REPORTED, never left to become an unhandled rejection.
//
// A timed-out claim surfaces as an unhandled rejection, which is how the loop was noticed.
// The push was the boot-time connection alert: `lib/connection-alerts.js` `_alert()` → the
// `dispatchMobile` closure `server/init/05.js` installs → the catching wrapper in
// `server/parts/07-dispatch-mobile.js` `dispatchMobileNotification()` → the dispatcher
// (`lib/mobile-notification-dispatcher.js` `notifyConnectionBroken` → `dispatch` →
// `await pushStore.claimNotification(...)`), whose claim rides the store-owner bridge in
// `server/parts/06-run-ctm.js` (`_installStoreMutationBridges`) onto the DB-owner worker request that
// times out 30 s later.
//
// Every link above LOOKS handled. This test drives that exact chain — the REAL watcher, the REAL
// wiring closure read out of `server/init/05.js`, the REAL `07-dispatch-mobile` wrapper and the REAL
// dispatcher — with one faked boundary: `claimNotification`, which production replaces with the
// DB-owner worker request. It listens for `unhandledRejection`, because that is the observable the
// incident died of.

const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TIMEOUT_MESSAGE = 'DB owner worker request timed out: runStoreMutation';
const DETAIL = 'Phone access via box-b.relay.example.test is down: the relay client has not reported for 3 min.';
const INIT_05 = path.join(__dirname, '..', 'server', 'init', '05.js');

// --- the one faked boundary: the store-owner bridge -------------------------
// Production REPLACES `S.mobilePushStore.claimNotification` with a DB-owner worker request
// (server/parts/06-run-ctm.js `_installStoreMutationBridges`), i.e. the call returns a promise that
// resolves when the worker answers and rejects when its own timer expires
// (lib/db-owner-worker-client.js:885). This overlay reproduces exactly that and nothing else: every
// other store call below is the real one.
const PUSH_STORE_PATH = require.resolve('../lib/mobile-push-store');
const realPushStore = require('../lib/mobile-push-store');

/** Set before a tick: what the bridge hands `dispatch()` for this request. */
let claimSeam = null;

require.cache[PUSH_STORE_PATH] = {
  id: PUSH_STORE_PATH,
  filename: PUSH_STORE_PATH,
  loaded: true,
  exports: {
    ...realPushStore,
    claimNotification: (db, notification, atMs) => claimSeam(db, notification, atMs),
  },
};

const { createMobileNotificationDispatcher } = require('../lib/mobile-notification-dispatcher');
const { createConnectionAlerts } = require('../lib/connection-alerts');
const dispatchMobileModule = require('../server/parts/07-dispatch-mobile');
const S = require('../server/state');

/**
 * The production wiring, read out of `server/init/05.js` and EVALUATED here. The boot module cannot
 * be imported by a unit test (it is one top-level side effect after another), so the arrow it really
 * installs into the watcher is taken from its source text: a copy of the wiring would have passed
 * before the fix, which is the bug under test.
 */
function productionWiring() {
  const source = fs.readFileSync(INIT_05, 'utf8');
  const match = /\bdispatchMobile:\s*((?:\([^)]*\)|\w+)\s*=>[^\n]*)\n/.exec(source);
  assert.ok(match, 'server/init/05.js must install a `dispatchMobile:` closure into the watcher');
  const expression = match[1].trim().replace(/,$/, '');
  // The read production text is executed (never merely asserted on).
  return new Function('S', 'dispatchMobile', `return (${expression});`);
}

/** The DB-owner worker request: pending until the test fires the 30 s timeout. No test sleeps. */
function timeoutSeam() {
  const pending = [];
  const error = new Error(TIMEOUT_MESSAGE);
  return {
    error,
    pendingCount: () => pending.length,
    fire() {
      for (const reject of pending.splice(0)) reject(error);
    },
    claim() {
      const request = new Promise((resolve, reject) => { pending.push(reject); });
      // The rollup catch the real bridge attaches (server/parts/06-run-ctm.js:585-587): the REQUEST
      // is reported there, so the promise left for the caller is the dispatcher's own.
      /* expected: mirrors the bridge's own rollup catch — the point of the case is that the request
         promise is ALREADY handled, so only the dispatcher's promise can be the unhandled one. */
      request.catch(() => {});
      return request;
    },
  };
}

/** The same boundary when the worker answers: the real store, against the fake db below. */
function resolvingSeam() {
  return { claim: (db, notification, atMs) => realPushStore.claimNotification(db, notification, atMs) };
}

/** A broken record with its own `since`, so each tick is a fresh break (the watcher's dedupe key). */
function brokenPayload(seconds) {
  const since = `2026-11-16T15:20:${String(seconds).padStart(2, '0')}.000Z`;
  return {
    ok: true,
    checked_at: since,
    methods: [{ method: 'memda', state: 'error', detail: DETAIL, origin: 'https://box-b.relay.example.test', since, checked_at: since }],
    transitions: [],
  };
}

/** Fire-and-forget plumbing needs its event-loop turn before an observable is read. */
async function settle() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Build the real chain: real dispatcher (fake web-push, fake db), the real `07-dispatch-mobile`
 * wrapper reached through the production wiring, and the real watcher. Returns the observables the
 * assertions read plus `tick()`, so a case can drive several watcher passes.
 */
function buildRun({ seam }) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-push-claim-'));
  const sent = [];
  const desktops = [];
  const errors = [];
  const warnings = [];
  const pushed = [];
  const real = createMobileNotificationDispatcher({
    db: fakePushDb([deviceRow()]),
    configDir,
    webPush: fakeWebPush(sent),
    now: () => Date.parse('2026-11-16T15:21:00Z'),
    logger: { warn() {} },
  });
  // The real dispatcher, with its promise recorded: the wiring only needs `notifyConnectionBroken`,
  // and the recording lets a case await the result of a successful dispatch.
  S.mobileNotifications = {
    notifyConnectionBroken: (event) => {
      const promise = real.notifyConnectionBroken(event);
      pushed.push(promise);
      return promise;
    },
  };
  claimSeam = (db, notification, atMs) => seam.claim(db, notification, atMs);

  let tickIndex = 0;
  const alerts = createConnectionAlerts({
    getHealth: async () => brokenPayload(tickIndex++),
    dispatchMobile: productionWiring()(S, dispatchMobileModule),
    notifyDesktop: (title, body) => desktops.push({ title, body }),
    setInterval: () => 0,
    clearInterval: () => {},
    log: { warn: (...args) => warnings.push(args.map(String).join(' ')) },
  });

  const realError = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  return {
    sent, desktops, errors, warnings, pushed,
    tick: () => alerts.tick(),
    cleanup() {
      console.error = realError;
      fs.rmSync(configDir, { recursive: true, force: true });
    },
  };
}

describe('a timed-out push claim is reported, never an unhandled rejection', () => {
  const rejections = [];
  const record = (reason) => rejections.push(reason);

  before(() => { process.on('unhandledRejection', record); });
  after(() => { process.removeListener('unhandledRejection', record); });
  afterEach(() => { rejections.length = 0; });

  test('the connection alert\'s claim timing out is reported once, not rejected unhandled', async () => {
    const seam = timeoutSeam();
    const run = buildRun({ seam });
    try {
      await run.tick();
      assert.strictEqual(seam.pendingCount(), 1, 'the alert started exactly one claim request');

      // The request's timer expires 30 s later (waitedMs=30000 in the incident log).
      seam.fire();
      await settle();

      assert.deepStrictEqual(rejections.map((reason) => String(reason && reason.message)), [],
        'the dispatcher promise is handled: no unhandled rejection may reach the process');
      assert.deepStrictEqual(run.desktops, [{ title: 'CTM: phone access is down', body: DETAIL }],
        '_alert still fires the desktop notice exactly once');
      const dispatchErrors = run.errors.filter((line) => line.includes('notification dispatch error'));
      assert.strictEqual(dispatchErrors.length, 1, `the timeout is reported once: ${run.errors.join(' | ')}`);
      assert.ok(dispatchErrors[0].includes(TIMEOUT_MESSAGE), `the report names the timed-out op: ${dispatchErrors[0]}`);
      assert.deepStrictEqual(run.warnings, [], 'the wiring itself no longer throws');
    } finally {
      run.cleanup();
    }
  });

  test('two timed-out claims are two reports, and still nothing unhandled', async () => {
    const seam = timeoutSeam();
    const run = buildRun({ seam });
    try {
      await run.tick();
      await run.tick();
      assert.strictEqual(seam.pendingCount(), 2, 'two distinct breaks, two claims');
      seam.fire();
      await settle();

      assert.deepStrictEqual(rejections, [], 'no unhandled rejection, however many claims time out');
      assert.strictEqual(run.errors.filter((line) => line.includes('notification dispatch error')).length, 2);
      assert.strictEqual(run.desktops.length, 2);
    } finally {
      run.cleanup();
    }
  });

  test('a claim that resolves true dispatches as before (no regression)', async () => {
    const seam = resolvingSeam();
    const run = buildRun({ seam });
    try {
      await run.tick();
      assert.strictEqual(run.pushed.length, 1, 'one claim was attempted');
      const result = await run.pushed[0];
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.sent, 1, 'the push went out');
      assert.strictEqual(run.sent.length, 1);
      assert.strictEqual(run.sent[0].payload.category, 'connection_broken');
      assert.strictEqual(run.sent[0].payload.data.deepLink, '/m/#more');
      assert.deepStrictEqual(rejections, [], 'a successful dispatch rejects nothing');
      assert.deepStrictEqual(run.errors, [], 'and reports nothing');
      assert.deepStrictEqual(run.desktops, [{ title: 'CTM: phone access is down', body: DETAIL }]);
    } finally {
      run.cleanup();
    }
  });
});

// --- the state object the wiring closes over --------------------------------

test('server/state has no `dispatchMobileNotification` — the wiring must use the module', () => {
  // The incident's premise, made explicit: `server/init/05.js` called `S.dispatchMobileNotification`,
  // a property nothing ever assigns (server/state.js is an empty object; server/init/03.js lifts only
  // `createMobileNotificationDispatcher`). That call threw a TypeError INSIDE `_alert`'s try/catch —
  // so the throw was reported and swallowed — while the promise created a moment earlier by
  // `S.mobileNotifications.notifyConnectionBroken(n)` was left with no handler at all.
  assert.strictEqual(S.dispatchMobileNotification, undefined,
    'if this ever becomes a real property, the wiring assertion below must be revisited');
  const source = fs.readFileSync(INIT_05, 'utf8');
  const match = /\bdispatchMobile:\s*([^\n]*)\n/.exec(source);
  assert.ok(match, 'the watcher wiring is still in server/init/05.js');
  assert.ok(!/S\.dispatchMobileNotification\s*\(/.test(match[1]),
    `the watcher wiring must call the catching wrapper, not a nonexistent state property: ${match[1]}`);
  assert.ok(/dispatchMobile\.dispatchMobileNotification\s*\(/.test(match[1]),
    `the watcher wiring routes through server/parts/07-dispatch-mobile.js: ${match[1]}`);
});

// --- fakes for the real dispatcher -----------------------------------------

function fakePushDb(subscriptionRows = []) {
  // Stateful only where the dispatcher's contract depends on it: `INSERT OR IGNORE` into the dedupe
  // table reports 0 changes for an id already claimed (one broken edge = one notification).
  const claimed = new Set();
  return {
    exec() {},
    prepare(sql) {
      const statement = String(sql);
      if (statement.includes('FROM ctm_push_subs')) {
        return { all: () => subscriptionRows, get: () => subscriptionRows[0], run: () => ({ changes: 1 }) };
      }
      if (statement.includes('INSERT OR IGNORE INTO ctm_push_dedupe')) {
        return {
          run: (id) => {
            const fresh = !claimed.has(String(id));
            claimed.add(String(id));
            return { changes: fresh ? 1 : 0 };
          },
        };
      }
      return { all: () => [], get: () => undefined, run: () => ({ changes: 1 }) };
    },
  };
}

function deviceRow() {
  return {
    id: 'sub-1',
    device_token_id: 'dev-1',
    device_label: 'Phone',
    device_scopes: '["respond"]',
    endpoint: 'https://push.example.test/sub',
    p256dh: 'p256dh-key',
    auth: 'auth-key',
    settings_updated_at: null,
  };
}

function fakeWebPush(sent) {
  return {
    generateVAPIDKeys: () => ({ publicKey: 'public-vapid', privateKey: 'private-vapid' }),
    setVapidDetails: () => {},
    sendNotification: async (subscription, payload, options) => {
      sent.push({ subscription, payload: JSON.parse(payload), options });
    },
  };
}

// =============================================================================================
// The
// deliverable-subscription count is a CACHE, not a query. The frame builder and the status read run
// inside the request zone, where a synchronous main-DB read is exactly what lib/main-db-census.js
// refuses (and, in production mode, throws on). So `subscriptionCount()` is a pure cache read; the DB
// read happens only in `refreshSubscriptionCount()`, off the request path, at boot and every 60 s.
//
// `subscriptionCount()` never touches the DB, and is `null` (UNKNOWN) before the first fill.
// One unref'd 60 s timer, created once, cleared by `stop()`.
// =============================================================================================

/** A db whose every method throws: any reader that touches it is caught in the act. */
function poisonedDb() {
  const boom = () => { throw new Error('the cached count must never touch the DB'); };
  return { exec: boom, prepare: boom, pragma: boom };
}

/** A dispatcher on a throwaway config dir with the web-push seam faked (no VAPID work, no network). */
function countDispatcher(db, logger = { warn() {} }) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-subcount-'));
  return {
    configDir,
    dispatcher: createMobileNotificationDispatcher({
      db, configDir, webPush: fakeWebPush([]), now: () => 1_700_000_000_000, logger,
    }),
  };
}

test('subscriptionCount() is a cache read — it NEVER touches the DB', () => {
  const { dispatcher, configDir } = countDispatcher(poisonedDb());
  try {
    assert.strictEqual(dispatcher.subscriptionCount(), null, 'UNKNOWN before the first fill — never a fabricated 0');
    // Read it as hard as a frame-per-request path would: not one call may reach the db.
    for (let i = 0; i < 100; i += 1) assert.strictEqual(dispatcher.subscriptionCount(), null);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('refreshSubscriptionCount() is the ONLY DB reader — null before the fill, the count after', () => {
  const { dispatcher, configDir } = countDispatcher(fakePushDb([deviceRow(), deviceRow()]));
  try {
    assert.strictEqual(dispatcher.subscriptionCount(), null, 'a fresh dispatcher knows nothing yet');
    assert.strictEqual(dispatcher.refreshSubscriptionCount(), 2, 'the one method that reads returns what it cached');
    assert.strictEqual(dispatcher.subscriptionCount(), 2, 'and the cheap reader now answers from the cache');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('an unreadable push store is UNKNOWN — the cache is left alone, never reset to 0', () => {
  const warned = [];
  let fail = false;
  const flaky = {
    exec() {},
    prepare() {
      if (fail) throw new Error('push store down');
      return { all: () => [deviceRow(), deviceRow(), deviceRow()], get: () => undefined, run: () => ({ changes: 1 }) };
    },
  };
  const { dispatcher, configDir } = countDispatcher(flaky, { warn: (message) => warned.push(String(message)) });
  try {
    assert.strictEqual(dispatcher.refreshSubscriptionCount(), 3);
    assert.strictEqual(dispatcher.subscriptionCount(), 3);

    fail = true;
    assert.strictEqual(dispatcher.refreshSubscriptionCount(), null, 'a failed read reports UNKNOWN');
    assert.strictEqual(dispatcher.subscriptionCount(), 3,
      'a read FAULT is not evidence of absence: the last known count stays, never 0');
    assert.strictEqual(warned.length, 1, 'the failure is REPORTed exactly once');
    assert.match(warned[0], /\[mobile-push\] subscription count failed: push store down/);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('start() fills the cache and arms ONE unref\'d 60 s refresh; stop() clears it', () => {
  const intervals = [];
  const cleared = [];
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  global.setInterval = (fn, ms) => {
    const handle = { fn, ms, unrefCalled: false, cleared: false, unref() { this.unrefCalled = true; return this; } };
    intervals.push(handle);
    return handle;
  };
  global.clearInterval = (handle) => { cleared.push(handle); };
  const { dispatcher, configDir } = countDispatcher(fakePushDb([deviceRow()]));
  try {
    assert.strictEqual(dispatcher.start(), 1, 'boot fills the cache, outside any request zone');
    assert.strictEqual(dispatcher.subscriptionCount(), 1, 'and the request-path reader answers from it');
    assert.strictEqual(intervals.length, 1, 'exactly one refresh timer');
    assert.strictEqual(intervals[0].ms, 60000, 'the staleness bound is 60 s');
    assert.strictEqual(intervals[0].unrefCalled, true, 'unref\'d, so a process waiting on sockets still exits');
    assert.strictEqual(typeof intervals[0].fn, 'function');

    dispatcher.start();
    assert.strictEqual(intervals.length, 1, 'a second start() never stacks another timer');

    dispatcher.stop();
    assert.deepStrictEqual(cleared, [intervals[0]], 'stop() clears the timer it owns');
    assert.strictEqual(dispatcher._subCountTimer, null, 'and holds none afterwards');
  } finally {
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
