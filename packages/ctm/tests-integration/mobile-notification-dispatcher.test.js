'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const authStore = require('../lib/mobile-auth-store');
const pushStore = require('../lib/mobile-push-store');
const tempDb = require('../tests/helpers/temp-db');
const {
  CATEGORY_SEVERITY,
  createMobileNotificationDispatcher,
  ensureVapidKeys,
} = require('../lib/mobile-notification-dispatcher');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mobile-notify-'));
  const db = tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
  authStore.ensureMobileAuthSchema(db);
  pushStore.ensureMobilePushSchema(db);
  return { db, dir };
}

function closeTempDb(dir) {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function issueDevice(db) {
  const claim = authStore.createDeviceClaim(db, {
    label: 'Owner iPhone',
    scopes: ['read', 'respond'],
    origin: 'https://example-host.example:3456',
  });
  return authStore.finishDeviceClaim(db, {
    claimId: claim.id,
    secret: claim.secret,
    rpId: 'example-host.example',
    origin: 'https://example-host.example:3456',
    credential: { id: `cred_${Math.random()}`, publicKey: Buffer.from('public-key'), counter: 0 },
  });
}

function fakeWebPush(sent) {
  return {
    generateVAPIDKeys: () => ({ publicKey: 'public-vapid', privateKey: 'private-vapid' }),
    setVapidDetails: (subject, publicKey, privateKey) => {
      sent.vapid = { subject, publicKey, privateKey };
    },
    sendNotification: async (subscription, payload, options) => {
      sent.push({ subscription, payload: JSON.parse(payload), options });
    },
  };
}

test('VAPID keys are generated once and persisted with private file mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-vapid-'));
  const sent = [];
  try {
    const first = ensureVapidKeys(dir, { webPush: fakeWebPush(sent) });
    fs.chmodSync(path.join(dir, 'vapid.json'), 0o644);
    const second = ensureVapidKeys(dir, { webPush: fakeWebPush(sent) });
    assert.equal(first.publicKey, 'public-vapid');
    assert.deepEqual(second.publicKey, first.publicKey);
    const stat = fs.statSync(path.join(dir, 'vapid.json'));
    assert.equal(stat.mode & 0o077, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dispatcher sends generic lock-screen payloads unless preview is enabled', async () => {
  const { db, dir } = initTempDb();
  const sent = [];
  try {
    const issued = issueDevice(db);
    pushStore.upsertPushSubscription(db, issued.device.id, {
      endpoint: 'https://push.example.test/sub',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    });
    const dispatcher = createMobileNotificationDispatcher({
      db,
      configDir: dir,
      webPush: fakeWebPush(sent),
      now: () => Date.parse('2026-05-05T12:00:00Z'),
      logger: { warn() {} },
    });

    const result = await dispatcher.dispatch({
      category: 'waiting',
      source: 'test',
      sessionId: 'session-1',
      privatePreview: 'SECRET approval prompt text',
      createdAt: Date.parse('2026-05-05T12:00:00Z'),
    });
    assert.equal(result.sent, 1);
    assert.equal(sent[0].payload.title, 'CTM agent waiting');
    assert.equal(sent[0].payload.body, 'An agent is waiting for your response.');
    assert.equal(JSON.stringify(sent[0].payload).includes('SECRET'), false);
    assert.equal(sent[0].payload.web_push, 8030);
    assert.equal(sent[0].payload.notification.title, 'CTM agent waiting');
    assert.equal(sent[0].payload.notification.body, 'An agent is waiting for your response.');
    assert.equal(sent[0].payload.notification.navigate, '/m/#agent/session-1');
    assert.equal(sent[0].payload.notification.app_badge, 1);
    assert.equal(sent[0].payload.badgeCount, 1);
    assert.equal(sent[0].payload.data.deepLink, '/m/#agent/session-1');

    pushStore.updatePushSettings(db, issued.device.id, { include_preview: true });
    await dispatcher.dispatch({
      category: 'waiting',
      source: 'test',
      sessionId: 'session-1',
      privatePreview: 'SECRET approval prompt text',
      createdAt: Date.parse('2026-05-05T12:01:00Z'),
    }, { force: true });
    assert.equal(sent[1].payload.body, 'SECRET approval prompt text');
  } finally {
    closeTempDb(dir);
  }
});

// The waiting push carries the owner-waiting rule's ACTION. When lib/idle-notify
// supplies it, the generic body says what to do ("Approve or deny: …") instead of the bare sentence; a
// caller that supplies none keeps the category's own sentence (the lock-screen test above).
test('notifyWaitingInput uses the rule action as the generic body when given', async () => {
  const { db, dir } = initTempDb();
  const sent = [];
  try {
    const issued = issueDevice(db);
    pushStore.upsertPushSubscription(db, issued.device.id, {
      endpoint: 'https://push.example.test/sub',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    });
    const dispatcher = createMobileNotificationDispatcher({
      db,
      configDir: dir,
      webPush: fakeWebPush(sent),
      now: () => Date.parse('2026-05-05T12:00:00Z'),
      logger: { warn() {} },
    });

    const action = 'Approve or deny: git push origin main';
    const withAction = await dispatcher.notifyWaitingInput({ sessionId: 'session-1', action });
    assert.equal(withAction.sent, 1);
    assert.equal(sent[0].payload.category, 'waiting');
    assert.equal(sent[0].payload.body, action, 'the body is the rule action, not the bare sentence');
    assert.equal(sent[0].payload.notification.body, action);

    const withoutAction = await dispatcher.notifyWaitingInput({ sessionId: 'session-2' });
    assert.equal(withoutAction.sent, 1);
    assert.equal(sent[1].payload.body, 'An agent is waiting for your response.', 'no action → the category sentence');
  } finally {
    closeTempDb(dir);
  }
});

test('dispatcher dedupes repeated events and respects quiet-hour severity rules', async () => {
  const { db, dir } = initTempDb();
  const sent = [];
  try {
    const issued = issueDevice(db);
    pushStore.upsertPushSubscription(db, issued.device.id, {
      endpoint: 'https://push.example.test/sub',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    });
    pushStore.updatePushSettings(db, issued.device.id, {
      quiet_start: '09:00',
      quiet_end: '17:00',
      finished_min_runtime_ms: 0,
    });
    const dispatcher = createMobileNotificationDispatcher({
      db,
      configDir: dir,
      webPush: fakeWebPush(sent),
      now: () => Date.parse('2026-05-05T12:00:00'),
      logger: { warn() {} },
    });

    const first = await dispatcher.dispatch({ id: 'same', category: 'waiting', sessionId: 's1' });
    const second = await dispatcher.dispatch({ id: 'same', category: 'waiting', sessionId: 's1' });
    assert.equal(first.sent, 1);
    assert.equal(second.skipped, 'dedupe');

    const finished = await dispatcher.dispatch({ id: 'finished', category: 'finished', sessionId: 's1', runtimeMs: 10_000 });
    assert.equal(finished.sent, 0);
    assert.equal(finished.skipped, 1);
  } finally {
    closeTempDb(dir);
  }
});

// The new `tool_unavailable` category — medium severity, the caller's per-code words (title/body), and
// the CTM root as the tap target. `notifyToolUnavailable` is the shape lib/local-browser/need-notify.js
// calls through the shared dispatcher.
test('dispatcher accepts category tool_unavailable and carries the title/body', async () => {
  const { db, dir } = initTempDb();
  const sent = [];
  try {
    assert.equal(CATEGORY_SEVERITY.tool_unavailable, 'medium', 'medium: not a quiet-hours waker');
    const issued = issueDevice(db);
    pushStore.upsertPushSubscription(db, issued.device.id, {
      endpoint: 'https://push.example.test/sub',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    });
    const dispatcher = createMobileNotificationDispatcher({
      db,
      configDir: dir,
      webPush: fakeWebPush(sent),
      now: () => Date.parse('2026-05-05T12:00:00Z'),
      logger: { warn() {} },
    });

    const title = 'Screenshots unavailable on box-test-1';
    const body = 'No Chrome or Chromium found for agent screenshots. Fix: install Google Chrome, or run npx playwright install chromium.';
    const result = await dispatcher.notifyToolUnavailable({
      code: 'local_browser_missing',
      title,
      body,
      sessionId: 'session-1',
      source: 'door',
    });

    assert.equal(result.sent, 1);
    assert.equal(sent[0].payload.category, 'tool_unavailable');
    assert.equal(sent[0].payload.severity, 'medium');
    assert.equal(sent[0].payload.title, title);
    assert.equal(sent[0].payload.body, body);
    assert.equal(sent[0].payload.notification.navigate, '/m/');
    assert.equal(sent[0].payload.data.category, 'tool_unavailable');
  } finally {
    closeTempDb(dir);
  }
});
