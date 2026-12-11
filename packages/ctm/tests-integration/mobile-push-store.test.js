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

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mobile-push-'));
  const db = tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: dbModule });
  authStore.ensureMobileAuthSchema(db);
  pushStore.ensureMobilePushSchema(db);
  return { db, dir };
}

function closeTempDb(dir) {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function issueDevice(db, scopes = ['read', 'respond'], label = 'Owner iPhone') {
  const claim = authStore.createDeviceClaim(db, {
    label,
    scopes,
    origin: 'https://example-host.tail0000.ts.net:3456',
  });
  return authStore.finishDeviceClaim(db, {
    claimId: claim.id,
    secret: claim.secret,
    rpId: 'example-host.tail0000.ts.net',
    origin: 'https://example-host.tail0000.ts.net:3456',
    credential: { id: `cred_${Math.random()}`, publicKey: Buffer.from('public-key'), counter: 0 },
  });
}

test('push subscriptions are stored per device and filtered by scope/revocation', () => {
  const { db, dir } = initTempDb();
  try {
    const issued = issueDevice(db, ['read', 'respond']);
    const readOnly = issueDevice(db, ['read'], 'Read-only iPad');
    const sub = pushStore.upsertPushSubscription(db, issued.device.id, {
      endpoint: 'https://push.example.test/owner',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    }, { userAgent: 'Mobile Safari' });
    pushStore.upsertPushSubscription(db, readOnly.device.id, {
      endpoint: 'https://push.example.test/read-only',
      keys: { p256dh: 'p256dh-key-2', auth: 'auth-key-2' },
    });

    assert.ok(sub.id);
    let deliverable = pushStore.listDeliverableSubscriptions(db);
    assert.equal(deliverable.length, 1);
    assert.equal(deliverable[0].deviceId, issued.device.id);
    assert.equal(deliverable[0].subscription.endpoint, 'https://push.example.test/owner');
    assert.equal(deliverable[0].settings.enabled, true);
    assert.equal(deliverable[0].settings.include_preview, false);

    pushStore.updatePushSettings(db, issued.device.id, { include_preview: true, quiet_start: '22:00' });
    deliverable = pushStore.listDeliverableSubscriptions(db);
    assert.equal(deliverable.length, 1);
    assert.equal(deliverable[0].settings.include_preview, true);
    assert.equal(deliverable[0].settings.quiet_start, '22:00');

    authStore.revokeDeviceToken(db, issued.device.id);
    deliverable = pushStore.listDeliverableSubscriptions(db);
    assert.equal(deliverable.length, 0);
  } finally {
    closeTempDb(dir);
  }
});

test('push settings validate quiet hours and preserve defaults', () => {
  const { db, dir } = initTempDb();
  try {
    const issued = issueDevice(db);
    const defaults = pushStore.getPushSettings(db, issued.device.id);
    assert.equal(defaults.enabled, true);
    assert.equal(defaults.include_preview, false);
    assert.equal(defaults.finished_min_runtime_ms, 5 * 60 * 1000);

    const updated = pushStore.updatePushSettings(db, issued.device.id, {
      include_preview: true,
      quiet_start: '22:30',
      quiet_end: '06:15',
      finished_min_runtime_ms: 1000,
    });
    assert.equal(updated.include_preview, true);
    assert.equal(pushStore.isQuietNow(updated, new Date('2026-05-05T23:00:00')), true);
    assert.equal(pushStore.isQuietNow(updated, new Date('2026-05-05T12:00:00')), false);
    assert.throws(
      () => pushStore.updatePushSettings(db, issued.device.id, { quiet_start: '99:99' }),
      /quiet_hours_invalid/,
    );
    assert.throws(
      () => pushStore.updatePushSettings(db, issued.device.id, { finished_min_runtime_ms: 'later' }),
      /finished_runtime_invalid/,
    );
  } finally {
    closeTempDb(dir);
  }
});

test('push delivery failures keep last failure metadata until success', () => {
  const { db, dir } = initTempDb();
  try {
    const issued = issueDevice(db);
    const sub = pushStore.upsertPushSubscription(db, issued.device.id, {
      endpoint: 'https://push.example.test/failure',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    });

    pushStore.recordPushFailure(db, sub.id, { statusCode: 410, message: 'Gone' }, 1234);
    let rows = pushStore.listDeviceSubscriptions(db, issued.device.id);
    assert.equal(rows[0].failure_count, 1);
    assert.equal(rows[0].last_failure, 1234);
    assert.match(rows[0].last_failure_reason, /HTTP 410/);
    assert.equal(rows[0].disabled_at, 1234);

    pushStore.recordPushSuccess(db, sub.id, 2000);
    rows = pushStore.listDeviceSubscriptions(db, issued.device.id);
    assert.equal(rows[0].failure_count, 0);
    assert.equal(rows[0].last_delivery, 2000);
    assert.equal(rows[0].last_failure, null);
    assert.equal(rows[0].last_failure_reason, '');
  } finally {
    closeTempDb(dir);
  }
});
