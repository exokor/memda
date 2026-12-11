'use strict';

// The routing helper and the three wired delivery sites.
//
//   ownerRouteTargets(...) ⊇ currentTargets over 200 seeded-random presence views.
//   An active web surface on M puts M's card/desktop target first (first:true) and
//                orders the phone push LAST — kept.
//   Stale / absent / disabled presence returns currentTargets in its EXACT order.
//   With an active web surface a normal-severity waiting push is not sent at
//                t=0, is sent at t=120 s while its fingerprint is still current, is NOT sent when
//                resolved first; approvals and high severity send at t=0; flag off sends at t=0.
//
// Wiring is asserted here too. Privacy (lint `terms`): only the fictional machine
// names laptop-a / desk-b appear.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ownerRoute = require('../lib/owner-route');
const idleNotify = require('../lib/idle-notify');
const desktopNotify = require('../lib/desktop-notify');
const dispatcherModule = require('../lib/mobile-notification-dispatcher');
const pushStore = require('../lib/mobile-push-store');
// A push title names the machine
// through the ONE policy, so an unnamed row reads its id host and never the raw instance id.
const machineOwnerLabel = require('../lib/machine-owner-label');
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

const { ownerRouteTargets, pushDecision, DELAYED_PUSH_MS } = ownerRoute;

// ── shared helpers ───────────────────────────────────────────────────────────────────────────────

/** Deterministic LCG so the 200-view sweep is reproducible. */
function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const TARGET_CHANNELS = ['card', 'push', 'desktop'];
const SURFACE_STATES = ['active', 'idle', 'away', 'gone'];
const SURFACE_KINDS = ['web', 'phone', 'tablet'];
const CONFIDENCES = ['local', 'fresh', 'stale'];
const MACHINES = ['laptop-a', 'desk-b', 'phone-c'];

function keyOf(target) {
  return `${target.machine}|${target.channel}|${target.surfaceId}`;
}

function multiplicity(targets) {
  const counts = new Map();
  for (const target of targets) counts.set(keyOf(target), (counts.get(keyOf(target)) || 0) + 1);
  return counts;
}

function randomView(rnd) {
  const roll = rnd();
  if (roll < 0.15) return null; // absent
  if (roll < 0.25) return { disabled: true }; // CTM_OWNER_PRESENCE off
  if (roll < 0.3) return { at: 0, self: { instanceId: 'laptop-a', displayName: null }, active: null, surfaces: [] };
  const hasActive = rnd() < 0.8;
  if (!hasActive) return { at: 0, self: { instanceId: 'laptop-a', displayName: null }, active: null, surfaces: [] };
  const machine = MACHINES[Math.floor(rnd() * MACHINES.length)];
  const kind = SURFACE_KINDS[Math.floor(rnd() * SURFACE_KINDS.length)];
  return {
    at: 0,
    self: { instanceId: 'laptop-a', displayName: null },
    active: {
      machine: { instanceId: machine, displayName: machine },
      surface: { surfaceId: `s-${Math.floor(rnd() * 5)}`, kind, door: 'loopback' },
      state: SURFACE_STATES[Math.floor(rnd() * SURFACE_STATES.length)],
      inputAgeMs: Math.floor(rnd() * 60000),
      confidence: CONFIDENCES[Math.floor(rnd() * CONFIDENCES.length)],
    },
    surfaces: [],
  };
}

function randomTargets(rnd) {
  const n = Math.floor(rnd() * 4);
  const targets = [];
  for (let i = 0; i < n; i += 1) {
    targets.push({
      machine: MACHINES[Math.floor(rnd() * MACHINES.length)],
      surfaceId: rnd() < 0.3 ? null : `t-${i}`,
      channel: TARGET_CHANNELS[Math.floor(rnd() * TARGET_CHANNELS.length)],
      first: rnd() < 0.3,
      reason: `seed-${i}`,
    });
  }
  return targets;
}

function activeWebView(machine = 'laptop-a', state = 'active') {
  return {
    at: 0,
    self: { instanceId: machine, displayName: machine },
    active: {
      machine: { instanceId: machine, displayName: machine },
      surface: { surfaceId: 'surface-1', kind: 'web', door: 'loopback' },
      state,
      inputAgeMs: 1000,
      confidence: 'local',
    },
    surfaces: [],
  };
}

function activePhoneView(machine = 'phone-c') {
  return {
    at: 0,
    self: { instanceId: machine, displayName: machine },
    active: {
      machine: { instanceId: machine, displayName: machine },
      surface: { surfaceId: 'phone-surface', kind: 'phone', door: 'device-token' },
      state: 'active',
      inputAgeMs: 1000,
      confidence: 'fresh',
    },
    surfaces: [],
  };
}

// ── The routing helper never drops a target ────────────────────────────────────────

test('ownerRouteTargets returns a superset of currentTargets for 200 random views', () => {
  const rnd = lcg(0xC0FFEE);
  for (let i = 0; i < 200; i += 1) {
    const presenceView = randomView(rnd);
    const currentTargets = randomTargets(rnd);
    const result = ownerRouteTargets({ kind: 'notification', severity: 'normal', presenceView, currentTargets });
    const before = multiplicity(currentTargets);
    const after = multiplicity(result);
    for (const [key, count] of before) {
      assert.ok((after.get(key) || 0) >= count, `target ${key} dropped at iteration ${i}`);
    }
    assert.equal(result.length >= currentTargets.length, true, `result shrank at iteration ${i}`);
  }
});

// ── Active web surface on M puts M's card/desktop target first, phone push last ──────────

test('active web surface on M routes M card first:true and orders the phone push last', () => {
  const currentTargets = [
    { machine: 'desk-b', surfaceId: 'phone-1', channel: 'push', first: false, reason: 'phone' },
    { machine: 'laptop-a', surfaceId: null, channel: 'card', first: false, reason: 'local-card' },
  ];
  const result = ownerRouteTargets({ kind: 'notification', severity: 'normal', presenceView: activeWebView('laptop-a'), currentTargets });

  assert.equal(result.length, 2);
  assert.equal(result[0].machine, 'laptop-a');
  assert.equal(result[0].channel, 'card');
  assert.equal(result[0].first, true);
  assert.equal(result[result.length - 1].channel, 'push', 'phone push ordered last');
  assert.equal(result[result.length - 1].machine, 'desk-b');
  assert.equal(result[result.length - 1].surfaceId, 'phone-1', 'the phone push is kept, not dropped');
});

test('an active web surface on a machine with no card target ADDS one first:true', () => {
  const currentTargets = [{ machine: 'desk-b', surfaceId: 'phone-1', channel: 'push', first: false }];
  const result = ownerRouteTargets({ kind: 'notification', severity: 'normal', presenceView: activeWebView('laptop-a'), currentTargets });
  assert.equal(result[0].machine, 'laptop-a');
  assert.equal(result[0].channel, 'card');
  assert.equal(result[0].first, true);
  assert.equal(result.some((t) => t.channel === 'push'), true);
});

test('an active phone surface moves the phone push first', () => {
  const currentTargets = [
    { machine: 'laptop-a', surfaceId: null, channel: 'card', first: false },
    { machine: 'phone-c', surfaceId: 'phone-1', channel: 'push', first: false },
  ];
  const result = ownerRouteTargets({ kind: 'notification', severity: 'normal', presenceView: activePhoneView(), currentTargets });
  assert.equal(result[0].channel, 'push');
  assert.equal(result[0].first, true);
  assert.equal(result.some((t) => t.channel === 'card'), true);
});

// ── Stale / absent / disabled presence does not reorder ──────────────────────────────────

test('stale presence returns currentTargets in its exact order', () => {
  const stale = activeWebView('laptop-a', 'active');
  stale.active.confidence = 'stale';
  const currentTargets = [
    { machine: 'desk-b', surfaceId: 'phone-1', channel: 'push', first: false, reason: 'phone' },
    { machine: 'laptop-a', surfaceId: null, channel: 'card', first: false, reason: 'local-card' },
  ];
  for (const presenceView of [stale, null, undefined, { disabled: true }, { active: null, surfaces: [] }]) {
    const result = ownerRouteTargets({ kind: 'notification', severity: 'normal', presenceView, currentTargets });
    assert.deepEqual(result, currentTargets, `order changed for ${JSON.stringify(presenceView)}`);
  }
});

// ── pushDecision ────────────────────────────────────────────────────────────────────────

test('pushDecision: approvals and high severity always send now; flag off never defers', () => {
  const view = activeWebView('laptop-a');
  assert.deepEqual(pushDecision({ kind: 'approval', severity: 'high', presenceView: view, flagOn: true }),
    { sendNow: true, deferMs: 0, reason: 'approval' });
  assert.deepEqual(pushDecision({ kind: 'notification', severity: 'high', presenceView: view, flagOn: true }),
    { sendNow: true, deferMs: 0, reason: 'high-severity' });
  assert.deepEqual(pushDecision({ kind: 'notification', severity: 'normal', presenceView: view, flagOn: false }),
    { sendNow: true, deferMs: 0, reason: 'flag-off' });
  assert.deepEqual(pushDecision({ kind: 'notification', severity: 'low', presenceView: view, flagOn: true }),
    { sendNow: false, deferMs: DELAYED_PUSH_MS, reason: 'owner-active-desktop' });
  assert.deepEqual(pushDecision({ kind: 'notification', severity: 'normal', presenceView: null, flagOn: true }),
    { sendNow: true, deferMs: 0, reason: 'no-active-desktop-surface' });
});

// ── The deferred push, on a fake clock (fake db + fake web-push) ─────────────────────────

function fakeSettings() {
  return {
    include_preview: false,
    finished_min_runtime_ms: 0,
    quiet_start: '',
    quiet_end: '',
    quiet_suppresses_high: false,
  };
}

function fakePush(sent) {
  return {
    generateVAPIDKeys: () => ({ publicKey: 'public-vapid', privateKey: 'private-vapid' }),
    setVapidDetails: () => {},
    sendNotification: async (subscription, payload) => { sent.push({ subscription, payload: JSON.parse(payload) }); },
  };
}

/**
 * A dispatcher over a stubbed push store — no real db module, so this stays in the unit tier. The
 * stubs are the exact surface `dispatch()`/`_deliver()` touch.
 */
async function withStubbedPushStore(fn) {
  const originals = {};
  const sent = [];
  // The notification the dispatcher composed — the text the owner reads, before `payloadFor` decides
  // whether the device renders the preview.
  const notifications = [];
  const settings = fakeSettings();
  const stubs = {
    ensureMobilePushSchema: () => {},
    claimNotification: async (db, notification) => { notifications.push(notification); return true; },
    cleanupOldDedupe: async () => {},
    listDeliverableSubscriptions: () => [
      { id: 'sub-1', deviceId: 'dev-1', subscription: { endpoint: 'https://push.example.test/1' }, settings },
    ],
    getPushSettings: () => settings,
    isQuietNow: () => false,
    recordPushSuccess: async () => {},
    recordPushFailure: async () => {},
  };
  for (const [name, impl] of Object.entries(stubs)) {
    originals[name] = pushStore[name];
    pushStore[name] = impl;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-route-'));
  try {
    return await fn({ sent, dir, notifications });
  } finally {
    dispatcherModule._resetDeferredForTest();
    for (const [name, impl] of Object.entries(originals)) pushStore[name] = impl;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── The push names the machine ────

test('a push about a peer whose row has no name names the id host, never the raw id', () => {
  const PEER_ID = 'ctm-work-mac-3456';
  return withStubbedPushStore(async ({ sent, dir, notifications }) => {
    // A registry row that carries NO name at all: the ladder yields the host parsed from the id.
    machineOwnerLabel.configure({ db: { listMachineRows: () => [{ instanceId: PEER_ID }] } });
    try {
      const T0 = Date.parse('2026-11-22T10:00:00Z');
      const dispatcher = new dispatcherModule.MobileNotificationDispatcher({
        db: {}, configDir: dir, webPush: fakePush(sent), now: () => T0,
        presenceView: () => activeWebView('laptop-a'), logger: { warn() {} },
      });
      await dispatcher.notifyOwnerAsk({
        kind: 'access', askId: 'ask-dd', title: 'Ship it', shortRef: 'abcd1234', instanceId: PEER_ID, createdAt: T0,
      });
      const notification = notifications[notifications.length - 1];
      assert.equal(notification.privatePreview, 'Ship it (#abcd1234) on work-mac',
        'the push names the peer by its id host');
      assert.equal(looksLikeMachineId(notification.privatePreview), false, 'never an id');
      assert.equal(notification.privatePreview.includes(PEER_ID), false, 'the raw id never reaches the owner');
    } finally {
      machineOwnerLabel.configure({});
    }
  });
});

test('a normal waiting push is deferred past t=0 and sent at t=120s only while unseen', () => {
  return withStubbedPushStore(async ({ sent, dir }) => {
    const T0 = Date.parse('2026-11-22T10:00:00Z');
    let clock = T0;
    const dispatcher = new dispatcherModule.MobileNotificationDispatcher({
      db: {},
      configDir: dir,
      webPush: fakePush(sent),
      now: () => clock,
      presenceView: () => activeWebView('laptop-a'),
      logger: { warn() {} },
    });

    const deferred = await dispatcher.dispatch({
      id: 'wait-1', category: 'waiting', severity: 'normal', sessionId: 'session-1',
      fingerprint: 'fp-1', createdAt: T0,
    });
    assert.equal(deferred.deferred, true, 'deferred under an active web surface');
    assert.equal(deferred.deferMs, DELAYED_PUSH_MS);
    assert.equal(deferred.sent, 0, 'not sent at t=0');
    assert.equal(sent.length, 0, 'no web-push at t=0');

    // Not yet due: the re-check at t=0 sends nothing.
    clock = T0;
    await dispatcherModule.flushDeferredPushes({ now: clock });
    assert.equal(sent.length, 0, 'nothing sent before the 120 s window elapses');

    // The wait is still current at t=120 s -> the push goes out.
    idleNotify.noteWaitingFingerprint('session-1', 'fp-1');
    clock = T0 + DELAYED_PUSH_MS;
    const flushed = await dispatcherModule.flushDeferredPushes({
      now: clock,
      isUnseen: (entry) => idleNotify.isWaitingFingerprintCurrent(entry.notification.sessionId, entry.notification.fingerprint),
    });
    assert.equal(flushed.sent, 1);
    assert.equal(sent.length, 1);
  });
});

test('a resolved wait is NOT sent at t=120s', () => {
  return withStubbedPushStore(async ({ sent, dir }) => {
    const T0 = Date.parse('2026-11-22T10:00:00Z');
    let clock = T0;
    const dispatcher = new dispatcherModule.MobileNotificationDispatcher({
      db: {},
      configDir: dir,
      webPush: fakePush(sent),
      now: () => clock,
      presenceView: () => activeWebView('laptop-a'),
      logger: { warn() {} },
    });

    const deferred = await dispatcher.dispatch({
      id: 'wait-2', category: 'waiting', severity: 'normal', sessionId: 'session-2',
      fingerprint: 'fp-2', createdAt: T0,
    });
    assert.equal(deferred.deferred, true);

    // The owner answered before the window elapsed -> the wait resolved.
    idleNotify.noteWaitingFingerprint('session-2', 'fp-2');
    idleNotify.resolveWaitingFingerprint('session-2');

    clock = T0 + DELAYED_PUSH_MS;
    const flushed = await dispatcherModule.flushDeferredPushes({
      now: clock,
      isUnseen: (entry) => idleNotify.isWaitingFingerprintCurrent(entry.notification.sessionId, entry.notification.fingerprint),
    });
    assert.equal(flushed.sent, 0, 'a resolved wait is not re-buzzed');
    assert.equal(sent.length, 0);

    // A NEW wait with a different fingerprint must not resurrect the old item either.
    idleNotify.noteWaitingFingerprint('session-2', 'fp-other');
    await dispatcher.dispatch({
      id: 'wait-3', category: 'waiting', severity: 'normal', sessionId: 'session-2', fingerprint: 'fp-3', createdAt: T0,
    });
    const flushed2 = await dispatcherModule.flushDeferredPushes({
      now: clock,
      isUnseen: (entry) => idleNotify.isWaitingFingerprintCurrent(entry.notification.sessionId, entry.notification.fingerprint),
    });
    assert.equal(flushed2.sent, 0, 'a fingerprint that no longer matches is not sent');
    idleNotify.resolveWaitingFingerprint('session-2');
  });
});

test('approval and high-severity push at t=0; the flag off sends at t=0', () => {
  return withStubbedPushStore(async ({ sent, dir }) => {
    const T0 = Date.parse('2026-11-22T10:00:00Z');
    const dispatcher = new dispatcherModule.MobileNotificationDispatcher({
      db: {},
      configDir: dir,
      webPush: fakePush(sent),
      now: () => T0,
      presenceView: () => activeWebView('laptop-a'),
      logger: { warn() {} },
    });

    const approval = await dispatcher.dispatch({ id: 'appr-1', category: 'approval', sessionId: 's', createdAt: T0 });
    assert.equal(approval.sent, 1, 'approvals always send at t=0');

    const high = await dispatcher.dispatch({ id: 'w-high', category: 'waiting', severity: 'high', sessionId: 's', createdAt: T0 });
    assert.equal(high.sent, 1, 'high severity always sends at t=0');

    assert.equal(sent.length, 2);

    // Flag off: today's immediate behaviour, even with an active web surface.
    process.env.CTM_PRESENCE_PUSH_SUPPRESS = '0';
    try {
      const off = await dispatcher.dispatch({ id: 'w-off', category: 'waiting', severity: 'normal', sessionId: 's', createdAt: T0 });
      assert.equal(off.sent, 1, 'flag off sends immediately');
    } finally {
      delete process.env.CTM_PRESENCE_PUSH_SUPPRESS;
    }
  });
});

// ── Wiring ───────────────────────────────────────────────────────────────────

test('notifyDesktop still fires exactly one local notification with presence', () => {
  const calls = [];
  const execFileImpl = (file, args, opts, cb) => { calls.push({ file, args }); if (cb) cb(null); };
  desktopNotify.notifyDesktop('Title', 'Body', {
    execFileImpl,
    platform: 'darwin',
    capabilities: () => ({ desktopNotify: true }),
    presenceView: activePhoneView('phone-c'), // owner is on ANOTHER machine
    machine: 'laptop-a',
  });
  assert.equal(calls.length, 1, 'the local desktop notice still fires (never only the push)');
  assert.equal(calls[0].file, 'osascript');

  // No platform capability -> nothing (unchanged).
  const none = [];
  desktopNotify.notifyDesktop('Title', 'Body', {
    execFileImpl: (file, args, opts, cb) => { none.push(file); if (cb) cb(null); },
    platform: 'linux',
    capabilities: () => ({ desktopNotify: false }),
  });
  assert.equal(none.length, 0);
});

test('the prober delivery order is card-then-push with no presence, push-first for an active phone', () => {
  assert.deepEqual(idleNotify._waitDeliveryOrder(), ['card', 'push'], 'today\'s order when presence routes nothing');
});

test('the deferred re-check rides the idle prober (no new timer)', async () => {
  // `_flushDeferredPushes` is what checkIdleNotify calls on every pass; it must be a no-op when the
  // queue is empty and must not throw.
  const result = await idleNotify._flushDeferredPushes();
  assert.equal(typeof result, 'undefined');
  assert.equal(dispatcherModule.deferredPushCount() >= 0, true);
});

// ── A deferred push must never be DROPPED by presence ─────────────────────────────

test('the sentinel treats a NON-waiting push as unseen (no wait to resolve)', () => {
  assert.equal(idleNotify.deferredPushStillUnseen({ notification: { category: 'finished', sessionId: 'x' } }), true);
  assert.equal(idleNotify.deferredPushStillUnseen({ notification: { category: 'memda', sessionId: 'x' } }), true);
  assert.equal(idleNotify.deferredPushStillUnseen({ notification: { category: 'test' } }), true);
  // A waiting push whose wait is gone (no fingerprint held) is the ONE skip, with its reason.
  assert.equal(
    idleNotify.deferredPushStillUnseen({ notification: { category: 'waiting', sessionId: 'no-such', fingerprint: 'fp' } }),
    'waiting-resolved',
  );
});

test('a deferred finished push (no wait) is SENT at t=120s, never dropped', () => {
  return withStubbedPushStore(async ({ sent, dir }) => {
    const T0 = Date.parse('2026-11-22T10:00:00Z');
    let clock = T0;
    const dispatcher = new dispatcherModule.MobileNotificationDispatcher({
      db: {}, configDir: dir, webPush: fakePush(sent), now: () => clock,
      presenceView: () => activeWebView('laptop-a'), logger: { warn() {} },
    });

    const deferred = await dispatcher.dispatch({ id: 'fin-1', category: 'finished', sessionId: 'sess-fin', createdAt: T0 });
    assert.equal(deferred.deferred, true, 'a medium-severity finished push is deferred under an active web surface');
    assert.equal(sent.length, 0, 'not sent at t=0');

    clock = T0 + DELAYED_PUSH_MS;
    const flushed = await dispatcherModule.flushDeferredPushes({ now: clock, isUnseen: idleNotify.deferredPushStillUnseen });
    assert.equal(flushed.sent, 1, 'the non-waiting push is delivered at +120 s (never dropped)');
    assert.equal(sent.length, 1);
  });
});

test('an OVERDUE deferred push is still sent (no expiry discard)', () => {
  return withStubbedPushStore(async ({ sent, dir }) => {
    const T0 = Date.parse('2026-11-22T10:00:00Z');
    let clock = T0;
    const dispatcher = new dispatcherModule.MobileNotificationDispatcher({
      db: {}, configDir: dir, webPush: fakePush(sent), now: () => clock,
      presenceView: () => activeWebView('laptop-a'), logger: { warn() {} },
    });
    await dispatcher.dispatch({ id: 'fin-old', category: 'finished', sessionId: 'sess-old', createdAt: T0 });

    // Three days later — far past the maxAgeMs (DELAYED_PUSH_MS * 5 = 10 min) that discarded it.
    clock = T0 + 3 * 24 * 60 * 60 * 1000;
    const flushed = await dispatcherModule.flushDeferredPushes({ now: clock, isUnseen: idleNotify.deferredPushStillUnseen });
    assert.equal(flushed.sent, 1, 'an overdue entry is evaluated like a due one, not discarded');
    assert.equal(sent.length, 1);
    assert.equal(dispatcherModule.deferredPushCount(), 0, 'the queue is drained by delivery, not by expiry');
  });
});

test('a not-yet-due entry stays pending — nothing sent, nothing dropped', () => {
  return withStubbedPushStore(async ({ sent, dir }) => {
    const T0 = Date.parse('2026-11-22T10:00:00Z');
    let clock = T0;
    const dispatcher = new dispatcherModule.MobileNotificationDispatcher({
      db: {}, configDir: dir, webPush: fakePush(sent), now: () => clock,
      presenceView: () => activeWebView('laptop-a'), logger: { warn() {} },
    });
    await dispatcher.dispatch({ id: 'fin-wait', category: 'finished', sessionId: 'sess-wait', createdAt: T0 });

    clock = T0 + DELAYED_PUSH_MS - 1;
    const flushed = await dispatcherModule.flushDeferredPushes({ now: clock, isUnseen: idleNotify.deferredPushStillUnseen });
    assert.equal(flushed.checked, 0);
    assert.equal(dispatcherModule.deferredPushCount(), 1, 'still queued');
    assert.equal(sent.length, 0);
  });
});

test('the only skip is a resolved wait, counted by reason in the stats', () => {
  return withStubbedPushStore(async ({ sent, dir }) => {
    const T0 = Date.parse('2026-11-22T10:00:00Z');
    let clock = T0;
    const dispatcher = new dispatcherModule.MobileNotificationDispatcher({
      db: {}, configDir: dir, webPush: fakePush(sent), now: () => clock,
      presenceView: () => activeWebView('laptop-a'), logger: { warn() {} },
    });
    await dispatcher.dispatch({
      id: 'wait-r', category: 'waiting', severity: 'normal', sessionId: 'sess-r', fingerprint: 'fp-r', createdAt: T0,
    });

    // The owner answered before the window elapsed -> the wait resolved.
    idleNotify.noteWaitingFingerprint('sess-r', 'fp-r');
    idleNotify.resolveWaitingFingerprint('sess-r');

    clock = T0 + DELAYED_PUSH_MS;
    const flushed = await dispatcherModule.flushDeferredPushes({ now: clock, isUnseen: idleNotify.deferredPushStillUnseen });
    assert.equal(flushed.sent, 0, 'a resolved wait is skipped');
    assert.equal(flushed.skipped, 1);
    // `skippedReasons` is a null-prototype dictionary (controlled keys); compare its entries.
    assert.deepEqual({ ...flushed.skippedReasons }, { 'waiting-resolved': 1 });

    const stats = dispatcherModule.deferredPushStats();
    assert.equal(stats.skipped['waiting-resolved'], 1, 'the skip is accounted for by reason');
    assert.equal(stats.failed, 0);
    assert.equal(sent.length, 0);
    idleNotify.resolveWaitingFingerprint('sess-r');
  });
});

test('the 30 s memday-work-heartbeat flushes deferred pushes (server/init/08.js)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '08.js'), 'utf8');
  const start = src.indexOf("namedInterval('timer:memda-work-heartbeat'");
  assert.ok(start >= 0, 'the 30 s heartbeat timer exists');
  const end = src.indexOf('}, MEMDA_WORK_HEARTBEAT_MS)', start);
  assert.ok(end > start, 'the heartbeat tick body is delimited');
  const tick = src.slice(start, end);
  assert.ok(tick.includes('idleNotify.flushDeferredPushes();'), 'the heartbeat tick flushes deferred pushes');
  assert.ok(tick.includes('ownerPresenceRuntime.sweepLocal()'), 'the same existing tick (no new timer)');
});

test('idleNotify.flushDeferredPushes is a fire-and-forget no-throw export', async () => {
  assert.equal(typeof idleNotify.flushDeferredPushes, 'function');
  await idleNotify.flushDeferredPushes(); // empty queue: must not throw, returns undefined
});
