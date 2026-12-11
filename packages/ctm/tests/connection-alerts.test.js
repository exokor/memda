'use strict';

// the connection watcher and the `connection_broken` push category.
//
// Unit tier: the health payload, the clock functions, both notifiers and the logger are injected,
// so nothing here opens a port, boots a server, reads the real health cache or touches the network.
// The one case that goes through the REAL dispatcher does so with a fake web-push sender and a
// lenient fake db, and asserts on the payload the sender received.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createConnectionAlerts } = require('../lib/connection-alerts');
const {
  CATEGORY_SEVERITY,
  createMobileNotificationDispatcher,
  normalizeNotification,
  payloadFor,
} = require('../lib/mobile-notification-dispatcher');

// A silent logger unless a test wants the lines: the watcher logs by design, and node:test would
// otherwise print every deliberate failure the suite provokes.
function recordingLog() {
  const warnings = [];
  return { warnings, log: { warn: (...args) => warnings.push(args.map(String).join(' ')) } };
}

// A controllable fake setInterval/clearInterval: captures the REAL production callback the watcher
// installs, so a test can fire it on demand. Handles are plain numbers (what the watcher's `.unref`
// guard has to tolerate).
function makeIntervals() {
  let nextId = 1;
  const handles = new Map();
  return {
    setInterval(fn, ms) {
      const id = nextId++;
      handles.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) { handles.delete(id); },
    size() { return handles.size; },
    ms(id) { return handles.get(id) && handles.get(id).ms; },
    fire(id) {
      const handle = handles.get(id);
      if (!handle) throw new Error(`no interval registered for handle ${id}`);
      handle.fn();
    },
  };
}

// Let every already-resolved promise in a fired tick drain (a fired interval callback returns
// nothing, so the test cannot await it directly).
async function settle() {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

const MEMDA_DETAIL = 'Phone access via box-b.relay.example.test is down: the relay client has not reported for 3 min.';

/** A payload shaped exactly like `lib/connection-health.js#getConnectionHealth`. */
function healthPayload({ method = 'memda', state = 'error', detail = MEMDA_DETAIL, since = '2026-11-15T10:00:00.000Z' } = {}) {
  return {
    ok: true,
    checked_at: since,
    methods: [{ method, state, detail, origin: 'https://box-b.relay.example.test', since, checked_at: since }],
    // The edge as the FIRST caller to notice it would see it. Most cases below pass the record
    // state that matters; this array must not decide anything (the stolen-edge case proves it).
    transitions: [{ method, from: 'ok', to: state }],
  };
}

/** A healthy record for the same method: what a recovered connection looks like. */
function okPayload({ method = 'memda', since = '2026-11-15T11:00:00.000Z' } = {}) {
  return {
    ok: true,
    checked_at: since,
    methods: [{ method, state: 'ok', detail: `Relay connected as ${method}.`, origin: 'https://box-b.relay.example.test', since, checked_at: since }],
    transitions: [],
  };
}

/** The same payload with the edge already consumed — what a tick that is still broken sees. */
function consumedPayload(payload) {
  return { ...payload, transitions: [] };
}

function makeWatcher({ payloads, onPush, onDesktop, log }) {
  const intervals = makeIntervals();
  const pushes = [];
  const desktops = [];
  let index = 0;
  const alerts = createConnectionAlerts({
    getHealth: async () => {
      const payload = payloads[Math.min(index, payloads.length - 1)];
      index += 1;
      return payload;
    },
    dispatchMobile: (notification) => {
      pushes.push(notification);
      if (onPush) onPush(notification);
    },
    notifyDesktop: (title, body) => {
      desktops.push({ title, body });
      if (onDesktop) onDesktop(title, body);
    },
    setInterval: intervals.setInterval,
    clearInterval: intervals.clearInterval,
    intervalMs: 60_000,
    log: log || { warn() {} },
  });
  return { alerts, intervals, pushes, desktops };
}

describe('connection alerts', () => {
  test('one broken record is exactly one push and one desktop notice', async () => {
    const broken = healthPayload();
    const { alerts, pushes, desktops } = makeWatcher({ payloads: [broken] });

    await alerts.tick();

    assert.deepStrictEqual(pushes, [{
      category: 'connection_broken',
      stateKey: 'connection-broken:memda:2026-11-15T10:00:00.000Z',
      privatePreview: MEMDA_DETAIL,
      deepLink: '/m/#more',
    }]);
    assert.deepStrictEqual(desktops, [{ title: 'CTM: phone access is down', body: MEMDA_DETAIL }]);
  });

  test('a second tick that is still broken pushes nothing', async () => {
    const broken = healthPayload();
    const { alerts, pushes, desktops } = makeWatcher({ payloads: [broken, consumedPayload(broken)] });

    await alerts.tick();
    await alerts.tick();

    assert.strictEqual(pushes.length, 1, 'one break, one push');
    assert.strictEqual(desktops.length, 1, 'one break, one desktop notice');
  });

  // The whole reason this watcher reads RECORDS and not `payload.transitions`: the transition cache
  // in lib/connection-health.js is shared with client requests, so a phone polling at the wrong
  // moment consumes the ok→error edge (transitions: []) and the watcher would never see it.
  test('a stolen edge (transitions empty, record broken) still alerts exactly once', async () => {
    const stolen = consumedPayload(healthPayload());
    assert.deepStrictEqual(stolen.transitions, [], 'the edge this payload no longer carries');
    const { alerts, pushes, desktops } = makeWatcher({ payloads: [stolen, stolen] });

    await alerts.tick();
    await alerts.tick();

    assert.strictEqual(pushes.length, 1, 'the record state alerts even with no transition');
    assert.strictEqual(pushes[0].stateKey, 'connection-broken:memda:2026-11-15T10:00:00.000Z');
    assert.strictEqual(desktops.length, 1);
  });

  test('a payload with no records alerts nothing, whatever its transitions say', async () => {
    const payload = { ok: true, checked_at: '2026-11-15T10:00:00.000Z', methods: [], transitions: [{ method: 'memda', from: 'ok', to: 'error' }] };
    const { alerts, pushes, desktops } = makeWatcher({ payloads: [payload] });

    await alerts.tick();

    assert.deepStrictEqual(pushes, [], 'transitions alone are not evidence of a broken record');
    assert.deepStrictEqual(desktops, []);
  });

  test('error→ok→error is a second push with a different stateKey', async () => {
    const first = healthPayload({ since: '2026-11-15T10:00:00.000Z' });
    const second = healthPayload({ since: '2026-11-15T12:30:00.000Z' });
    const { alerts, pushes } = makeWatcher({
      payloads: [
        first,                     // broken
        consumedPayload(first),    // still broken
        okPayload(),               // recovered — clears the method's keys
        second,                    // broken again
      ],
    });

    await alerts.tick();
    await alerts.tick();
    await alerts.tick();
    await alerts.tick();

    assert.strictEqual(pushes.length, 2, 'each break is its own alert');
    assert.strictEqual(pushes[0].stateKey, 'connection-broken:memda:2026-11-15T10:00:00.000Z');
    assert.strictEqual(pushes[1].stateKey, 'connection-broken:memda:2026-11-15T12:30:00.000Z');
    assert.notStrictEqual(pushes[1].stateKey, pushes[0].stateKey, 'the key names the state change, so the dispatcher cannot dedupe them together');
  });

  test('a healthy record clears the method, so the SAME key alerts again after recovery', async () => {
    const broken = healthPayload({ since: '2026-11-15T10:00:00.000Z' });
    const { alerts, pushes } = makeWatcher({
      payloads: [broken, okPayload(), broken],
    });

    await alerts.tick();
    await alerts.tick();
    await alerts.tick();

    assert.strictEqual(pushes.length, 2, 'recovery in between makes the next break alertable again');
    assert.strictEqual(pushes[1].stateKey, pushes[0].stateKey, 'the same (method, since) pair is only silenced WHILE it is still broken');
  });

  test('a non-relay method says which connection is down', async () => {
    const broken = healthPayload({ method: 'microsoft', detail: 'Tunnel is offline.' });
    const { alerts, pushes, desktops } = makeWatcher({ payloads: [broken] });

    await alerts.tick();

    assert.strictEqual(pushes.length, 1);
    assert.strictEqual(pushes[0].stateKey, 'connection-broken:microsoft:2026-11-15T10:00:00.000Z');
    assert.deepStrictEqual(desktops, [{ title: 'CTM: microsoft connection is down', body: 'Tunnel is offline.' }]);
  });

  test('every BROKEN state alerts; degraded and not_configured do not', async () => {
    for (const state of ['expired', 'offline', 'error']) {
      const { alerts, pushes } = makeWatcher({ payloads: [healthPayload({ state })] });
      await alerts.tick();
      assert.strictEqual(pushes.length, 1, `${state} is broken`);
    }
    for (const state of ['degraded', 'warning', 'ok', 'not_configured']) {
      const { alerts, pushes } = makeWatcher({ payloads: [healthPayload({ state })] });
      await alerts.tick();
      assert.strictEqual(pushes.length, 0, `${state} is not broken`);
    }
  });
});

describe('connection alerts — the watcher never dies', () => {
  test('a throwing dispatchMobile is logged and the next tick still works', async () => {
    const { warnings, log } = recordingLog();
    let pushAttempts = 0;
    const intervals = makeIntervals();
    const desktops = [];
    let index = 0;
    const payloads = [
      healthPayload({ since: '2026-11-15T10:00:00.000Z' }),
      healthPayload({ since: '2026-11-15T11:00:00.000Z' }),
      healthPayload({ since: '2026-11-15T12:00:00.000Z' }),
    ];
    const alerts = createConnectionAlerts({
      // Three distinct breaks (distinct `since`), so each tick is a fresh alert to throw from.
      getHealth: async () => payloads[Math.min(index++, payloads.length - 1)],
      dispatchMobile: () => {
        pushAttempts += 1;
        throw new Error('push exploded');
      },
      notifyDesktop: (title) => desktops.push(title),
      setInterval: intervals.setInterval,
      clearInterval: intervals.clearInterval,
      log,
    });

    alerts.start();
    assert.strictEqual(intervals.size(), 1, 'start() installed exactly one timer');

    await alerts.tick();
    assert.strictEqual(pushAttempts, 1);
    assert.ok(warnings.some((line) => line.includes('mobile dispatch failed') && line.includes('push exploded')),
      `the throw is reported: ${warnings.join(' | ')}`);
    assert.deepStrictEqual(desktops, ['CTM: phone access is down'], 'the desktop notice still fires');

    await alerts.tick();
    assert.strictEqual(pushAttempts, 2, 'the next tick still runs');
    assert.strictEqual(intervals.size(), 1, 'the timer is still installed');

    // The installed timer runs the very same tick.
    intervals.fire(1);
    await settle();
    assert.strictEqual(pushAttempts, 3, 'firing the timer runs another tick');
  });

  test('a throwing notifyDesktop is logged and does not stop the push', async () => {
    const { warnings, log } = recordingLog();
    const { alerts, pushes } = makeWatcher({
      payloads: [healthPayload()],
      onDesktop: () => { throw new Error('osascript refused'); },
      log,
    });

    await alerts.tick();

    assert.strictEqual(pushes.length, 1);
    assert.ok(warnings.some((line) => line.includes('desktop notice failed') && line.includes('osascript refused')),
      `the throw is reported: ${warnings.join(' | ')}`);
  });

  test('a throwing getHealth is logged and never rejects', async () => {
    const { warnings, log } = recordingLog();
    const intervals = makeIntervals();
    const alerts = createConnectionAlerts({
      getHealth: async () => { throw new Error('probe exploded'); },
      dispatchMobile: () => { throw new Error('never called'); },
      notifyDesktop: () => { throw new Error('never called'); },
      setInterval: intervals.setInterval,
      clearInterval: intervals.clearInterval,
      log,
    });

    await alerts.tick();

    assert.ok(warnings.some((line) => line.includes('health probe failed') && line.includes('probe exploded')),
      `the throw is reported: ${warnings.join(' | ')}`);
  });

  test('start() is idempotent, unrefs the timer, and stop() clears it', () => {
    const intervals = makeIntervals();
    let unrefd = 0;
    const alerts = createConnectionAlerts({
      getHealth: async () => consumedPayload(healthPayload()),
      dispatchMobile: () => {},
      notifyDesktop: () => {},
      setInterval: (fn, ms) => {
        const id = intervals.setInterval(fn, ms);
        return { id, unref() { unrefd += 1; } };
      },
      clearInterval: (handle) => intervals.clearInterval(handle.id),
      intervalMs: 60_000,
      log: { warn() {} },
    });

    alerts.start();
    alerts.start();
    assert.strictEqual(intervals.size(), 1, 'a second start() is a no-op');
    assert.strictEqual(intervals.ms(1), 60_000);
    assert.strictEqual(unrefd, 1, 'the watcher never keeps the process alive');

    alerts.stop();
    assert.strictEqual(intervals.size(), 0);
    alerts.stop();
  });
});

describe('connection_broken notifications', () => {
  test('normalizeNotification accepts the category at high severity', () => {
    assert.strictEqual(CATEGORY_SEVERITY.connection_broken, 'high');
    const notification = normalizeNotification({ category: 'connection_broken', stateKey: 'connection-broken:memda:T' });
    assert.strictEqual(notification.category, 'connection_broken');
    assert.strictEqual(notification.severity, 'high');
    const payload = payloadFor(notification);
    assert.strictEqual(payload.title, 'CTM: phone access is down');
    assert.strictEqual(payload.body, 'Phone access is down. Open CTM on the Mac for connection details.');
    assert.strictEqual(payload.severity, 'high');
    assert.strictEqual(payload.renotify, true, 'a high-severity notice renotifies');
  });

  test('notifyConnectionBroken pushes the category through the real dispatcher', async () => {
    const sent = [];
    const tmpDirs = [];
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-connection-alerts-'));
    tmpDirs.push(configDir);
    try {
      const dispatcher = createMobileNotificationDispatcher({
        db: fakePushDb([deviceRow()]),
        configDir,
        webPush: fakeWebPush(sent),
        now: () => Date.parse('2026-11-15T10:00:00Z'),
        logger: { warn() {} },
      });

      const result = await dispatcher.notifyConnectionBroken({
        method: 'memda',
        stateKey: 'connection-broken:memda:2026-11-15T10:00:00.000Z',
        privatePreview: MEMDA_DETAIL,
      });

      assert.strictEqual(result.sent, 1, 'one push went out');
      assert.strictEqual(sent[0].payload.category, 'connection_broken');
      assert.strictEqual(sent[0].payload.severity, 'high');
      assert.strictEqual(sent[0].payload.data.category, 'connection_broken');
      assert.strictEqual(sent[0].payload.data.deepLink, '/m/#more');
      assert.strictEqual(sent[0].options.urgency, 'high');
      assert.strictEqual(sent[0].options.TTL, 60);

      // The dispatcher's own dedupe is what makes a re-alert on the same edge impossible.
      const second = await dispatcher.notifyConnectionBroken({
        stateKey: 'connection-broken:memda:2026-11-15T10:00:00.000Z',
      });
      assert.strictEqual(second.skipped, 'dedupe');
    } finally {
      for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- fakes for the real-dispatcher case ------------------------------------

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
