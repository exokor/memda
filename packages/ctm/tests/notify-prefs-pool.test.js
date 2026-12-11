'use strict';

// @test-inputs: ../db.js ../db/parts/14-record-sync.js ../lib/notify-prefs-pool.js ../lib/auth-rules.js ../lib/brand-window-control.js ../lib/pool-config-registry.js

// Every local-intent CTM setting is FENCED out of the generic settings sync. The
// notification pref `ui_notify_prefs` is one such key: its replication now lives on the generic
// pool-config registers (see tests/pool-config-notify-prefs.test.js), so this file keeps only the
// FENCE assertions that `lib/notify-prefs-pool.js#isLocalIntentSettingKey` still owns.
//
//   With sync configured, a local write of a fenced key enqueues no sync outbox row (and the
//   same write of a NON-fenced key still does, which is what proves sync was configured),
//   while a sync entry FOR the key is refused by the applier and leaves the settings row
//   untouched. Driven against a REAL cloned temp DB and the REAL db.js producer/applier.
//
// Tier: UNIT. A real cloned temp DB (tests/helpers/temp-db.js, H-4: one initDb per file) is driven
// in-process; the db.js specifier is built with path.join(__dirname, ...) — a planner-followable
// specifier — so this file never carries a bare heavy `require('../db')` (the same shape
// tests/recent-scan-orphan-rename.test.js documents for a unit-tier file that drives real db.js).
// No port is bound, no child process is spawned and no real interval is created.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDb = require('./helpers/temp-db');
const { isLocalIntentSettingKey, SETTING_KEY, BRAND_WINDOW_SETTING_KEY } = require('../lib/notify-prefs-pool');
// The brand-window record key's OWNER (lib/brand-window-control.js#BRAND_WINDOW_SETTING). Required
// here in the TEST only — the fence module cannot require it (that closes a cycle), so this pins the
// literal to the owner so the two cannot drift silently.
const { BRAND_WINDOW_SETTING } = require('../lib/brand-window-control');
// The fence reads this registry for the CTM-settings pool keys; the test pins the fence to it.
const poolConfigRegistry = require('../lib/pool-config-registry');
const db = require(path.join(__dirname, '..', 'db.js'));

const PEER = 'ctm-notify-prefs-peer';
const FENCED_SIBLING = 'ui_remote_tab_owners';
const CONTROL_KEY = 'ui_notify_prefs_pool_test_control';

let dir = null;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-notify-prefs-pool-'));
  tempDb.cloneDb(dir, { dbModule: db });
});

after(() => {
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup */ }
});

function outboxRowsFor(key) {
  return db.dbFor('sync_outbox')
    .prepare('SELECT seq, entity_type, entity_id FROM sync_outbox WHERE entity_type = ? AND entity_id = ?')
    .all('setting', key);
}

function syncEntryFor(key, value, seq = 1) {
  return {
    seq,
    operationId: `${PEER}-${key}-${seq}`,
    entityType: 'setting',
    entityId: key,
    op: 'upsert',
    payload: { key, value },
    originInstanceId: PEER,
    currentOwnerInstanceId: PEER,
  };
}

// Sets CTM_SYNC_PEERS for the duration of `fn` — `_maybeEnqueueDomainOutbox` reads it per call, so
// the producer is genuinely "sync configured" inside this window and genuinely off outside it.
function withSyncConfigured(fn) {
  const previous = process.env.CTM_SYNC_PEERS;
  process.env.CTM_SYNC_PEERS = `${PEER}=http://127.0.0.1:9`;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_SYNC_PEERS;
    else process.env.CTM_SYNC_PEERS = previous;
  }
}

// --- The local-intent fence, against the real producer and applier ------------------

test('a local ui_notify_prefs write enqueues no sync outbox row', () => {
  withSyncConfigured(() => {
    db.setSetting(SETTING_KEY, { sounds: false, notifications: true, rev: 1000 });
    db.setSetting(FENCED_SIBLING, { v: 1 });
    // Control: the SAME producer, in the SAME window, still enqueues an ordinary settings key — so a
    // zero count above is the fence, not a sync that happened to be switched off.
    db.setSetting(CONTROL_KEY, 'x');
    assert.equal(outboxRowsFor(CONTROL_KEY).length, 1, 'sync is configured in this window (control key enqueued)');
    assert.deepEqual(outboxRowsFor(SETTING_KEY), [], 'ui_notify_prefs must never enter the generic settings sync');
    assert.deepEqual(outboxRowsFor(FENCED_SIBLING), [], 'the fence still holds for ui_remote_tab_owners');
  });
  // Outside the window the producer is off altogether — the control proves the window was the reason.
  db.setSetting(CONTROL_KEY, 'y');
  assert.equal(outboxRowsFor(CONTROL_KEY).length, 1, 'no sync configured outside the window: still one row');
});

// --- v46: the brand-window record key joins the fence ----------------------------------------------

test('a local brand_window write enqueues no sync outbox row (the real db.js producer)', () => {
  // The literal fence constant is pinned to its owner so the two cannot drift silently.
  assert.equal(BRAND_WINDOW_SETTING_KEY, 'brand_window', 'the fence key literal is the brand-window record key');
  assert.equal(BRAND_WINDOW_SETTING_KEY, BRAND_WINDOW_SETTING, 'the fence literal matches lib/brand-window-control.js#BRAND_WINDOW_SETTING');
  withSyncConfigured(() => {
    db.setSetting(BRAND_WINDOW_SETTING_KEY, { state: 'closed' });
    // Control: the SAME producer, in the SAME window, still enqueues an ordinary key — so a zero
    // count above is the fence, not a sync that happened to be switched off. A key unique to THIS
    // test, so an earlier test's outbox rows for the shared control key cannot pad the count.
    const controlKey = 'ui_notify_prefs_pool_test_control_bw';
    db.setSetting(controlKey, 'x');
    assert.equal(outboxRowsFor(controlKey).length, 1, 'sync is configured in this window (control key enqueued)');
    assert.deepEqual(outboxRowsFor(BRAND_WINDOW_SETTING_KEY), [], 'brand_window must never enter the generic settings sync');
  });
});

test('the fence still holds the other local-intent keys and nothing else', () => {
  assert.equal(isLocalIntentSettingKey(BRAND_WINDOW_SETTING_KEY), true);
  assert.equal(isLocalIntentSettingKey('brand_window'), true, 'the literal record key is fenced');
  assert.equal(isLocalIntentSettingKey(SETTING_KEY), true);
  assert.equal(isLocalIntentSettingKey(FENCED_SIBLING), true);
  for (const other of ['theme', 'ui_tab_order', 'brand_window ', 'brandwindow', 'brand_window_x', '', null, undefined]) {
    assert.equal(isLocalIntentSettingKey(other), false, `${String(other)} is not a local-intent key`);
  }
});

test('a sync entry for ui_notify_prefs is refused by the applier and the settings row is unchanged', () => {
  withSyncConfigured(() => {
    db.setSetting(SETTING_KEY, { sounds: false, notifications: true, rev: 1000 });
    const before = db.getSetting(SETTING_KEY, null);
    const applied = db.applySyncEntries({
      sourceInstanceId: PEER,
      entries: [syncEntryFor(SETTING_KEY, { sounds: true, notifications: true, rev: 999999 })],
    });
    const row = applied.results[0];
    assert.equal(row.localOnly, true, 'the applier reports the key as local-intent');
    assert.equal(row.materialized, false, 'nothing was materialized');
    assert.deepEqual(db.getSetting(SETTING_KEY, null), before, 'the stale sync entry never overwrites the local value');
    assert.deepEqual(outboxRowsFor(SETTING_KEY), [], 'a refused apply must not re-enqueue it either');

    // Control: the same batch shape for an ordinary key IS materialized — the refusal above is the
    // fence, not a batch the validator rejected.
    const control = db.applySyncEntries({
      sourceInstanceId: PEER,
      entries: [syncEntryFor(CONTROL_KEY, 'from-peer', 2)],
    });
    assert.equal(control.results[0].applied, true);
    assert.deepEqual(db.getSetting(CONTROL_KEY, null), 'from-peer');
  });
});

// --- The fence predicate itself --------------------------------------------------------------------

test('isLocalIntentSettingKey: both local-intent keys, nothing else', () => {
  assert.equal(isLocalIntentSettingKey(SETTING_KEY), true);
  assert.equal(isLocalIntentSettingKey(FENCED_SIBLING), true);
  for (const other of ['ui_tab_order', 'ui_notify_prefs ', 'editor_theme', '', null, undefined]) {
    assert.equal(isLocalIntentSettingKey(other), false, `${String(other)} is not a local-intent key`);
  }
});

// --- The CTM-settings pool keys join the fence -----------------------------------------------------

test('every ctmSetting/ctmUiSetting pool key is fenced out of the generic settings sync', () => {
  // The three literals the acceptance criterion names.
  assert.equal(isLocalIntentSettingKey('program_lane_suggestion'), true);
  assert.equal(isLocalIntentSettingKey('ui_theme_mode'), true);
  assert.equal(isLocalIntentSettingKey('backup_dir'), false, 'not a pool key -> not fenced');

  // ...and the predicate is exactly the registry's ctmSetting/ctmUiSetting args, so a pool key cannot
  // join the registry without the fence covering it (the fence reads the registry, never a copy).
  const fenced = poolConfigRegistry.poolKeys()
    .filter((e) => e.adapter === 'ctmSetting' || e.adapter === 'ctmUiSetting')
    .map((e) => e.arg);
  assert.ok(fenced.length >= 9, `expected the CTM-settings pool keys, saw ${fenced.length}`);
  // The notification pref is one of them (it is the 17th registry row).
  assert.ok(fenced.includes('ui_notify_prefs'), 'the notify-prefs key is fenced too');
  for (const arg of fenced) assert.equal(isLocalIntentSettingKey(arg), true, `${arg} must be fenced`);
  for (const other of ['backup_dir', 'ui_tab_order', 'theme', 'staffing_default']) {
    assert.equal(isLocalIntentSettingKey(other), false, `${other} is not a pool key`);
  }
});

test('a local write of a pool CTM setting enqueues no sync outbox row (the real db.js producer)', () => {
  withSyncConfigured(() => {
    for (const key of ['program_lane_suggestion', 'ui_theme_mode']) {
      db.setSetting(key, 'pool-owned');
      assert.deepEqual(outboxRowsFor(key), [], `${key} must never enter the generic settings sync`);
    }
    // Control: the SAME producer, SAME window, still enqueues an ordinary key — so the zero counts
    // above are the fence, not a sync that happened to be switched off.
    const control = 'ui_notify_prefs_pool_test_control_r15';
    db.setSetting(control, 'x');
    assert.equal(outboxRowsFor(control).length, 1, 'sync is configured in this window (control key enqueued)');
  });
});

// --- The settings DELETE verb --------------------------------------------------
// db.setSetting's DELETE sibling, added so a pool clear can be a real row delete instead of a stored
// ''. It mirrors setSetting EXACTLY — same transaction, same shadow write, and the same generic
// producer (`op: 'delete'`, which the applier already handles) — so these two cases pin that symmetry.

function outboxOpsFor(key) {
  return db.dbFor('sync_outbox')
    .prepare('SELECT seq, op FROM sync_outbox WHERE entity_type = ? AND entity_id = ? ORDER BY seq')
    .all('setting', key);
}

test("db.deleteSetting removes the row and enqueues exactly one delete op", () => {
  const key = 'ui_notify_prefs_pool_test_delete';
  withSyncConfigured(() => {
    db.setSetting(key, { v: 1 });
    assert.deepEqual(db.getSetting(key, 'MISSING'), { v: 1 }, 'the row is there to begin with');
    assert.equal(outboxOpsFor(key).length, 1, 'the upsert producer enqueued the write (sync is configured)');

    db.deleteSetting(key);

    assert.equal(db.getSetting(key, 'MISSING'), 'MISSING', 'the row is GONE, not set to ""');
    const ops = outboxOpsFor(key);
    assert.equal(ops.length, 2, 'the upsert plus exactly one delete — no extra op');
    assert.deepEqual(ops.map((row) => row.op), ['upsert', 'delete'], 'the delete op is enqueued');
  });
});

test('a peer delete op deletes the local row (the apply side already handles op delete)', () => {
  const key = 'ui_notify_prefs_pool_test_delete_apply';
  withSyncConfigured(() => {
    db.setSetting(key, 'x');
    assert.equal(db.getSetting(key, 'MISSING'), 'x', 'the row is there to begin with');
    const applied = db.applySyncEntries({
      sourceInstanceId: PEER,
      entries: [{
        seq: 1,
        operationId: `${PEER}-${key}-delete`,
        entityType: 'setting',
        entityId: key,
        op: 'delete',
        payload: { key },
        originInstanceId: PEER,
        currentOwnerInstanceId: PEER,
      }],
    });
    assert.equal(applied.results[0].deleted, true, 'the applier reports the delete as materialized');
    assert.equal(db.getSetting(key, 'MISSING'), 'MISSING', 'the peer delete removed the local row');
  });
});

test('deleteSetting on a local-intent pool key deletes locally and enqueues nothing', () => {
  withSyncConfigured(() => {
    db.setSetting(SETTING_KEY, { sounds: true, notifications: true, rev: 5 });
    db.deleteSetting(SETTING_KEY);
    assert.equal(db.getSetting(SETTING_KEY, 'MISSING'), 'MISSING', 'the row is gone');
    assert.deepEqual(outboxOpsFor(SETTING_KEY), [], 'a pool clear never enters the generic settings sync');
    // Control: the SAME verb, SAME window, enqueues an ordinary key — so the empty list above is the
    // fence, not a delete that silently did nothing.
    const control = 'ui_notify_prefs_pool_test_delete_control';
    db.setSetting(control, 'x');
    db.deleteSetting(control);
    assert.deepEqual(outboxOpsFor(control).map((row) => row.op), ['upsert', 'delete'], 'sync is configured in this window');
  });
});
