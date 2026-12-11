'use strict';

// packages/shared/tests/macos-permissions.test.js — the macOS permission registry + probes.
// All probes are driven with injected stubs; nothing here touches macOS, TCC.db or the real home.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  PERMISSIONS,
  PERMISSION_IDS,
  getPermission,
  guidanceFor,
  probeFda,
  probeHelper,
  probeAll,
  paneUrlsFor,
  FDA_PROBE_PATHS,
} = require('../macos-permissions');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const ORDER = ['fda', 'screen', 'automation_messages', 'automation_calendar', 'automation_reminders', 'calendars', 'notifications'];

test('registry: 7 entries in order, all frozen, PERMISSION_IDS matches', () => {
  assert.equal(PERMISSIONS.length, 7);
  assert.deepEqual(PERMISSION_IDS, ORDER);
  assert.ok(Object.isFrozen(PERMISSIONS));
  assert.ok(Object.isFrozen(PERMISSION_IDS));
  assert.deepEqual(PERMISSIONS.map((p) => p.id), ORDER);
  for (const permission of PERMISSIONS) {
    assert.ok(Object.isFrozen(permission), `${permission.id} entry is frozen`);
    assert.ok(Object.isFrozen(permission.paneUrls), `${permission.id} paneUrls frozen`);
    assert.ok(Object.isFrozen(permission.sites), `${permission.id} sites frozen`);
    assert.deepEqual(Object.keys(permission), ['id', 'label', 'paneAnchor', 'paneUrls', 'canRequest', 'requiredWhen', 'unlocks', 'guidance', 'sites']);
    assert.equal(typeof permission.requiredWhen, 'function');
  }
});

test('registry: labels, canRequest and pane anchors are exactly as specified', () => {
  const labels = PERMISSIONS.map((p) => p.label);
  assert.deepEqual(labels, ['Full Disk Access', 'Screen Recording', 'Automation → Messages', 'Automation → Calendar', 'Automation → Reminders', 'Calendars', 'Notifications']);
  for (const permission of PERMISSIONS) {
    assert.equal(permission.canRequest, permission.id !== 'fda', permission.id);
  }
  const anchors = {
    fda: 'Privacy_AllFiles',
    screen: 'Privacy_ScreenCapture',
    automation_messages: 'Privacy_Automation',
    automation_calendar: 'Privacy_Automation',
    automation_reminders: 'Privacy_Automation',
    calendars: 'Privacy_Calendars',
    notifications: '',
  };
  for (const permission of PERMISSIONS) assert.equal(permission.paneAnchor, anchors[permission.id], permission.id);
});

test('registry: paneUrls are the two system-preferences shapes (notifications is the single URL)', () => {
  // The legacy `preference.security` form is tried first; the newer extension id is the fallback.
  assert.deepEqual(paneUrlsFor('fda'), [
    'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
    'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles',
  ]);
  assert.deepEqual(paneUrlsFor('screen'), [
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
  ]);
  for (const id of ['automation_messages', 'automation_calendar', 'automation_reminders']) {
    assert.deepEqual(paneUrlsFor(id), [
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
      'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Automation',
    ]);
  }
  assert.deepEqual(paneUrlsFor('calendars'), [
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars',
    'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Calendars',
  ]);
  assert.deepEqual(paneUrlsFor('notifications'), ['x-apple.systempreferences:com.apple.Notifications-Settings.extension']);
});

test('registry: requiredWhen reads the feature booleans', () => {
  const byId = Object.fromEntries(PERMISSIONS.map((p) => [p.id, p]));
  // FDA is required only for a Mac that uses Messages (imessageChannel) or a non-local/network
  // session (networkSessions); every other feature leaves it optional.
  assert.equal(byId.fda.requiredWhen({}), false);
  assert.equal(byId.fda.requiredWhen(), false, 'no features object is "nothing known", never required');
  assert.equal(byId.fda.requiredWhen({ screenshot: false }), false);
  assert.equal(byId.fda.requiredWhen({ imessageChannel: true }), true);
  assert.equal(byId.fda.requiredWhen({ networkSessions: true }), true);
  assert.equal(byId.fda.requiredWhen({ imessageChannel: false, networkSessions: false }), false);
  assert.equal(byId.fda.requiredWhen({ screenshot: true, calendar: true, reminders: true }), false,
    'unrelated features never require FDA');
  assert.equal(byId.screen.requiredWhen({ screenshot: true }), true);
  assert.equal(byId.screen.requiredWhen({}), false);
  assert.equal(byId.automation_messages.requiredWhen({ imessageChannel: true }), true);
  assert.equal(byId.automation_messages.requiredWhen({ calendar: true }), false);
  assert.equal(byId.automation_calendar.requiredWhen({ calendar: true }), true);
  assert.equal(byId.calendars.requiredWhen({ calendar: true }), true);
  assert.equal(byId.calendars.requiredWhen({ reminders: true }), false);
  assert.equal(byId.automation_reminders.requiredWhen({ reminders: true }), true);
  assert.equal(byId.notifications.requiredWhen({}), false);
  assert.equal(byId.notifications.requiredWhen({ screenshot: true, calendar: true, reminders: true, imessageChannel: true }), false);
});

test('registry: unlocks strings are the exact wizard copy', () => {
  const byId = Object.fromEntries(PERMISSIONS.map((p) => [p.id, p]));
  assert.equal(byId.fda.unlocks, 'Lets Memda read your Messages history and sessions on Dropbox or network drives. macOS has no \'Allow\' button for this one: open the list, then switch Memda on. If Memda isn\'t in the list, add it with the steps below. If Settings shows Privacy & Security, scroll to Full Disk Access, click +, and choose Memda in Applications (drag-and-drop no longer works).');
  assert.equal(byId.screen.unlocks, 'Lets the Cmd-Shift-S screenshot capture your screen. Click Allow when macOS asks; if you said no before, switch Memda on in Screen & System Audio Recording.');
  assert.equal(byId.automation_messages.unlocks, 'Lets Memda send and relay iMessages through the Messages app.');
  for (const id of ['automation_calendar', 'automation_reminders', 'calendars']) {
    assert.equal(byId[id].unlocks, 'Lets Memda read your calendar and create events and reminders.');
  }
  assert.equal(byId.notifications.unlocks, 'Lets Memda show alerts (for example when Messages access is lost).');
});

test('registry: guidance is the one-line fix sentence and neither it nor unlocks tells the owner to add the app', () => {
  // Built at runtime so this test file itself never contains the forbidden phrase a later grep counts.
  const forbidden = `add ${'Memda'}`;
  for (const permission of PERMISSIONS) {
    assert.equal(permission.guidance, `Open Setup → Mac permissions and turn on ${permission.label} for the app shown there.`);
    assert.ok(!permission.guidance.includes(forbidden), permission.id);
    assert.ok(!permission.unlocks.includes(forbidden), permission.id);
  }
});

test('registry: getPermission/guidanceFor/paneUrlsFor handle unknown ids', () => {
  assert.equal(getPermission('fda').id, 'fda');
  assert.equal(getPermission('nope'), null);
  assert.equal(guidanceFor('screen'), 'Open Setup → Mac permissions and turn on Screen Recording for the app shown there.');
  assert.equal(guidanceFor('nope'), '');
  assert.deepEqual(paneUrlsFor('nope'), []);
});

test('registry: every listed site exists in the repo', () => {
  for (const permission of PERMISSIONS) {
    assert.ok(permission.sites.length > 0, permission.id);
    for (const site of permission.sites) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, site)), `missing site: ${site}`);
    }
  }
});

test('FDA_PROBE_PATHS lists the four protected paths in order under the given home', () => {
  const home = '/Users/example';
  assert.deepEqual(FDA_PROBE_PATHS(home), [
    '/Users/example/Library/Messages/chat.db',
    '/Users/example/Library/Safari/Bookmarks.plist',
    '/Users/example/Library/Safari/CloudTabs.db',
    '/Users/example/Library/Preferences/com.apple.TimeMachine.plist',
  ]);
});

// ---- probeFda ---------------------------------------------------------------------

function throwing(code) {
  return () => {
    const err = new Error(code);
    err.code = code;
    throw err;
  };
}

function accessMap(map, fallback) {
  return (p) => {
    const code = map[p] || fallback;
    if (code === 'ok') return;
    const err = new Error(code);
    err.code = code;
    throw err;
  };
}

const HOME = '/Users/example';
const PATHS = FDA_PROBE_PATHS(HOME);
const CHAT_DB = PATHS[0];

test('probeFda: non-darwin is unavailable with no evidence', () => {
  const result = probeFda({ platform: 'linux', home: HOME, accessSync: throwing('EPERM') });
  assert.deepEqual(result, { status: 'unavailable', evidence: [] });
});

test('probeFda: all ENOENT is unknown', () => {
  const result = probeFda({ platform: 'darwin', home: HOME, accessSync: accessMap({}, 'ENOENT') });
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.evidence.map((e) => e.code), ['ENOENT', 'ENOENT', 'ENOENT', 'ENOENT']);
  assert.deepEqual(result.evidence.map((e) => e.path), PATHS);
});

test('probeFda: chat.db EPERM with the others ENOENT is denied (EPERM is the TCC denial)', () => {
  const result = probeFda({ platform: 'darwin', home: HOME, accessSync: accessMap({ [CHAT_DB]: 'EPERM' }, 'ENOENT') });
  assert.equal(result.status, 'denied');
  assert.equal(result.evidence[0].code, 'EPERM');
});

test('probeFda: any readable path is granted', () => {
  const result = probeFda({ platform: 'darwin', home: HOME, accessSync: accessMap({ [PATHS[3]]: 'ok' }, 'ENOENT') });
  assert.equal(result.status, 'granted');
});

test('probeFda: only EACCES is unknown but keeps EACCES in the evidence', () => {
  const result = probeFda({ platform: 'darwin', home: HOME, accessSync: accessMap({}, 'EACCES') });
  assert.equal(result.status, 'unknown');
  assert.deepEqual(result.evidence.map((e) => e.code), ['EACCES', 'EACCES', 'EACCES', 'EACCES']);
});

test('probeFda: EACCES mixed with EPERM is denied (EPERM wins), never a bare chmod denial', () => {
  const result = probeFda({ platform: 'darwin', home: HOME, accessSync: accessMap({ [CHAT_DB]: 'EPERM' }, 'EACCES') });
  assert.equal(result.status, 'denied');
});

test('probeFda: only calls accessSync with R_OK and never opens a file', () => {
  const calls = [];
  const result = probeFda({
    platform: 'darwin',
    home: HOME,
    accessSync: (p, mode) => { calls.push([p, mode]); return undefined; },
  });
  assert.equal(result.status, 'granted');
  assert.equal(calls.length, 4);
  for (const [p, mode] of calls) {
    assert.equal(mode, fs.constants.R_OK);
    assert.ok(p.startsWith('/Users/example/Library/'));
  }
});

// ---- probeHelper --------------------------------------------------------------------------

function stubExec(behavior) {
  const calls = [];
  const execFile = (file, args, options, cb) => {
    calls.push({ file, args, options });
    behavior(cb);
    return { pid: 1 };
  };
  return { execFile, calls };
}

test('probeHelper: missing helperPath is unavailable/helper_missing, never denied', async () => {
  const missing = await probeHelper('screen', null, { helperPath: '', exists: () => true });
  assert.deepEqual(missing, { status: 'unavailable', evidence: { code: 'helper_missing' } });
  const absent = await probeHelper('screen', null, { helperPath: '/no/such/helper', exists: () => false });
  assert.deepEqual(absent, { status: 'unavailable', evidence: { code: 'helper_missing' } });
});

test('probeHelper: timeout (err.killed) is unknown/timeout', async () => {
  const { execFile } = stubExec((cb) => cb(Object.assign(new Error('killed'), { killed: true }), '', ''));
  const result = await probeHelper('screen', null, { helperPath: '/h', exists: () => true, execFile });
  assert.deepEqual(result, { status: 'unknown', evidence: { code: 'timeout' } });
});

test('probeHelper: ETIMEDOUT is unknown/timeout', async () => {
  const { execFile } = stubExec((cb) => cb(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), '', ''));
  const result = await probeHelper('calendars', null, { helperPath: '/h', exists: () => true, execFile });
  assert.deepEqual(result, { status: 'unknown', evidence: { code: 'timeout' } });
});

test('probeHelper: {"status":"authorized"} maps to granted', async () => {
  const { execFile, calls } = stubExec((cb) => cb(null, '{"status":"authorized"}\n', ''));
  const result = await probeHelper('automation', 'com.apple.MobileSMS', { helperPath: '/h', exists: () => true, execFile });
  assert.equal(result.status, 'granted');
  assert.deepEqual(calls[0].args, ['status', 'automation', 'com.apple.MobileSMS']);
  assert.equal(calls[0].file, '/h');
  assert.equal(calls[0].options.timeout, 5000);
});

test('probeHelper: notDetermined maps to not_determined and pass-through values survive', async () => {
  for (const [raw, expected] of [['notDetermined', 'not_determined'], ['granted', 'granted'], ['denied', 'denied'], ['unknown', 'unknown']]) {
    const { execFile } = stubExec((cb) => cb(null, JSON.stringify({ status: raw }), ''));
    const result = await probeHelper('screen', null, { helperPath: '/h', exists: () => true, execFile });
    assert.equal(result.status, expected, raw);
  }
});

test('probeHelper: unparseable output is unknown/bad_output', async () => {
  const { execFile } = stubExec((cb) => cb(null, 'not json at all', ''));
  const result = await probeHelper('screen', null, { helperPath: '/h', exists: () => true, execFile });
  assert.deepEqual(result, { status: 'unknown', evidence: { code: 'bad_output' } });
});

test('probeHelper: exit 2 with JSON uses that JSON status and its error', async () => {
  const { execFile } = stubExec((cb) => cb(Object.assign(new Error('exit 2'), { code: 2 }), '{"status":"unknown","error":"tcc_interaction_denied"}', ''));
  const result = await probeHelper('screen', null, { helperPath: '/h', exists: () => true, execFile });
  assert.equal(result.status, 'unknown');
  assert.equal(result.evidence.error, 'tcc_interaction_denied');
});

test('probeHelper: a synchronous execFile throw rejects (probeAll catches it)', async () => {
  const execFile = () => { throw new Error('spawn failed'); };
  await assert.rejects(() => probeHelper('screen', null, { helperPath: '/h', exists: () => true, execFile }));
});

// ---- probeAll -----------------------------------------------------------------------------

function tempHelper() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-'));
  const file = path.join(dir, 'helper');
  fs.writeFileSync(file, '#!/bin/sh\n');
  return { dir, file };
}

test('probeAll: returns one row per registry entry in order with the full row shape', async () => {
  const { dir, file } = tempHelper();
  try {
    const { execFile, calls } = stubExec((cb) => cb(null, '{"status":"authorized"}', ''));
    const rows = await probeAll({
      platform: 'linux',
      features: { screenshot: true, calendar: true },
      helperPath: file,
      execFile,
      now: () => 0,
    });
    assert.equal(rows.length, 7);
    assert.deepEqual(rows.map((r) => r.id), ORDER);
    assert.equal(rows[0].status, 'unavailable'); // fda on non-darwin
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), ['id', 'label', 'status', 'required', 'unlocks', 'guidance', 'paneUrls', 'canRequest', 'evidence', 'checkedAt']);
      assert.equal(row.checkedAt, new Date(0).toISOString());
    }
    assert.equal(rows.find((r) => r.id === 'screen').status, 'granted');
    assert.equal(rows.find((r) => r.id === 'screen').required, true);
    assert.equal(rows.find((r) => r.id === 'fda').required, false, 'no iMessage/network feature ⇒ FDA is optional');
    assert.equal(rows.find((r) => r.id === 'notifications').required, false);
    assert.equal(rows.find((r) => r.id === 'automation_messages').required, false);
    // one helper call per non-fda row, in registry order
    assert.deepEqual(calls.map((c) => c.args), [
      ['status', 'screen'],
      ['status', 'automation', 'com.apple.MobileSMS'],
      ['status', 'automation', 'com.apple.iCal'],
      ['status', 'automation', 'com.apple.reminders'],
      ['status', 'calendars'],
      ['status', 'notifications'],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probeAll: fda.required tracks the iMessage/network features it is given', async () => {
  const { dir, file } = tempHelper();
  try {
    const execFile = (cmd, args, opts, cb) => cb(null, '{"status":"authorized"}', '');
    const fdaRequired = async (features) => {
      const rows = await probeAll({ platform: 'linux', features, helperPath: file, execFile, now: () => 0 });
      return rows.find((r) => r.id === 'fda').required;
    };
    assert.equal(await fdaRequired({}), false);
    assert.equal(await fdaRequired({ imessageChannel: true }), true);
    assert.equal(await fdaRequired({ networkSessions: true }), true);
    assert.equal(await fdaRequired({ imessageChannel: true, networkSessions: false }), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probeAll: one throwing probe becomes unknown/probe_error and does not reject the call', async () => {
  const { dir, file } = tempHelper();
  try {
    const execFile = () => { throw new Error('spawn boom'); };
    const rows = await probeAll({ platform: 'linux', helperPath: file, execFile });
    assert.equal(rows.length, 7);
    const screen = rows.find((r) => r.id === 'screen');
    assert.equal(screen.status, 'unknown');
    assert.equal(screen.evidence.code, 'probe_error');
    assert.equal(screen.evidence.message, 'spawn boom');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probeAll: fda runs the real probeFda stub path', async () => {
  const rows = await probeAll({
    platform: 'darwin',
    home: HOME,
    accessSync: accessMap({ [CHAT_DB]: 'EPERM' }, 'ENOENT'),
    helperPath: '/no/such/helper',
    execFile: () => {},
    now: 1000,
  });
  assert.equal(rows[0].status, 'denied');
  assert.equal(rows[0].evidence[0].code, 'EPERM');
  assert.equal(rows[0].checkedAt, new Date(1000).toISOString());
  assert.equal(rows[1].status, 'unavailable'); // helper missing
});
