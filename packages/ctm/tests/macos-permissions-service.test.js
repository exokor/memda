'use strict';

// Unit coverage for lib/macos-permissions-service.js — CTM's single owner of macOS permission
// state. Every probe / clock / platform / exec seam is injected, so this file never reads the real
// TCC state, never launches System Settings, and never runs the Swift helper.
//
// The service composes the shared registry (`@memda/shared/macos-permissions`) with the shared
// grant-identity ledger (`@memda/shared/macos-permissions-ledger`); the ledger cases below use the
// REAL ledger modules against a temp file, so the write-condition rules are exercised end to end.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createPermissionsService, SNAPSHOT_TTL_MS, IMESSAGE_CONFIG_TTL_MS, HELPER_ARGS,
  _normalizeHelperStatus, _parseHardwareUuid, _parseEnrollment,
  _defaultFeatures, _imessageEnabled, createImessageFeatureReader,
} = require('../lib/macos-permissions-service');

const sharedPermissions = require('@memda/shared/macos-permissions');
const permissionAsksLib = require('../lib/owner-asks-permission');
// The decline round-trip cases below use the REAL ledger module against a temp file, so the
// write/read path is exercised end to end rather than through a captured double.
const ledgerLib = require('@memda/shared/macos-permissions-ledger');

// A macOS home whose Messages chat.db denies (EPERM), every other FDA probe path absent — so
// the REAL shared probeAll reads the fda row as `denied` without touching this machine's filesystem.
const FDA_HOME = '/Users/example';
const FDA_CHAT_DB = sharedPermissions.FDA_PROBE_PATHS(FDA_HOME)[0];
function fdaDeniedProbeAll(opts) {
  const accessSync = (p) => {
    const code = p === FDA_CHAT_DB ? 'EPERM' : 'ENOENT';
    const err = new Error(code);
    err.code = code;
    throw err;
  };
  return sharedPermissions.probeAll({ ...opts, home: FDA_HOME, accessSync });
}

// A service wired to the REAL shared probeAll (so `requiredWhen` is the registry's own), platform darwin.
function makeRealProbeService(features) {
  return createPermissionsService({
    execFileHost: hostExecSilent,
    probeAll: fdaDeniedProbeAll,
    currentIdentity: () => IDENT,
    readLedger: () => null, writeLedger: () => '', diffLedger: () => [], dismissKey: () => 'k',
    getPermission: sharedPermissions.getPermission, paneUrlsFor: sharedPermissions.paneUrlsFor,
    features,
    helperPath: () => null,
    execFileHelper: (file, args, opts, cb) => cb(null, JSON.stringify({ status: 'denied' }), ''),
    ledgerFile: null,
    platform: 'darwin',
    fdaStaleGrants: () => [],
  });
}

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

// The host-facts exec seam. Every service gets a silent double so a test never runs a real
// `ioreg`/`profiles`; the host-fact cases below override it to script the observed output.
const hostExecSilent = (file, args, opts, cb) => cb(null, '', '');

const IDENT = {
  kind: 'path',
  clientId: '/opt/bin/node',
  path: '/opt/bin/node',
  teamId: null,
  tier: 3,
  designatedRequirement: 'cdhash H"abc"',
  fingerprint: 'fp-aaaaaaaaaaaaaa',
};

function row(id, status, extra = {}) {
  return { id, label: id, status, required: false, evidence: {}, ...extra };
}

function makeService(overrides = {}) {
  const calls = { probe: 0, written: [] };
  const svc = createPermissionsService({
    execFileHost: overrides.execFileHost || hostExecSilent,
    probeAll: async () => { calls.probe += 1; return overrides.rows || [row('fda', 'granted')]; },
    currentIdentity: () => overrides.identity || IDENT,
    readLedger: () => (overrides.prev === undefined ? null : overrides.prev),
    writeLedger: (file, obj) => { calls.written.push(obj); return file; },
    diffLedger: overrides.diffLedger || (() => overrides.losses || []),
    dismissKey: overrides.dismissKey || ((loss) => `perm-loss:${loss.permissionId}:${loss.toFingerprint || 'none'}`),
    getPermission: overrides.getPermission || (() => ({ id: 'screen', canRequest: true })),
    paneUrlsFor: overrides.paneUrlsFor || (() => []),
    features: overrides.features || (() => ({ screenshot: true, imessageChannel: false, calendar: false, reminders: false })),
    helperPath: overrides.helperPath || (() => null),
    execFileOpen: overrides.execFileOpen,
    execFileHelper: overrides.execFileHelper,
    ledgerFile: overrides.ledgerFile === undefined ? '/tmp/perm-ledger.json' : overrides.ledgerFile,
    now: overrides.now || (() => 1000),
    platform: overrides.platform || 'darwin',
    fdaStaleGrants: overrides.fdaStaleGrants || (() => []),
  });
  return { svc, calls };
}

describe('snapshot', () => {
  test('returns identity / tier / rows / losses / legacyClients / platform', async () => {
    const { svc } = makeService({
      rows: [row('fda', 'denied'), row('screen', 'granted')],
      fdaStaleGrants: () => [{ path: '/old/bin/node', reason: 'migrated-home' }],
    });
    const snap = await svc.snapshot();
    assert.deepEqual(snap.identity, IDENT);
    assert.equal(snap.tier, 3);
    assert.equal(snap.platform, 'darwin');
    assert.deepEqual(snap.rows.map((r) => r.id), ['fda', 'screen']);
    assert.deepEqual(snap.legacyClients, ['/old/bin/node'], 'stale-grant rows normalize to their paths');
    assert.ok(Array.isArray(snap.losses));
  });

  test('passes the resolved features / helper / platform / now through to probeAll', async () => {
    const seen = [];
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async (opts) => { seen.push(opts); return []; },
      currentIdentity: () => IDENT,
      readLedger: () => null,
      diffLedger: () => [],
      paneUrlsFor: () => [],
      features: { screenshot: true, imessageChannel: true },
      helperPath: '/bundle/Contents/Helpers/memda-perm',
      platform: 'darwin',
      now: () => 4242,
      ledgerFile: null,
    });
    await svc.snapshot({ fresh: true });
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].features, { screenshot: true, imessageChannel: true });
    assert.equal(seen[0].helperPath, '/bundle/Contents/Helpers/memda-perm');
    assert.equal(seen[0].platform, 'darwin');
    assert.equal(seen[0].now, 4242);
  });

  test('an id filters rows to that one permission', async () => {
    const { svc } = makeService({ rows: [row('fda', 'granted'), row('screen', 'denied')] });
    const snap = await svc.snapshot({ id: 'screen' });
    assert.deepEqual(snap.rows.map((r) => r.id), ['screen']);
  });

  test('losses carry a dismissKey and banner=true unless the cause is never_granted', async () => {
    const { svc } = makeService({
      rows: [row('fda', 'denied')],
      losses: [
        { permissionId: 'fda', cause: 'never_granted', fromFingerprint: null, toFingerprint: IDENT.fingerprint },
        { permissionId: 'screen', cause: 'revoked_or_reset', fromFingerprint: IDENT.fingerprint, toFingerprint: IDENT.fingerprint },
      ],
    });
    const snap = await svc.snapshot({ fresh: true });
    const byId = Object.fromEntries(snap.losses.map((l) => [l.permissionId, l]));
    assert.equal(byId.fda.banner, false, 'a permission never granted is not a banner-worthy loss');
    assert.equal(byId.fda.dismissKey, `perm-loss:fda:${IDENT.fingerprint}`);
    assert.equal(byId.screen.banner, true, 'a real loss is banner-worthy');
    assert.equal(byId.screen.dismissKey, `perm-loss:screen:${IDENT.fingerprint}`);
  });
});

describe('snapshot cache', () => {
  test('a bare snapshot is cached for SNAPSHOT_TTL_MS', async () => {
    let clock = 1000;
    const { svc, calls } = makeService({ now: () => clock });
    await svc.snapshot();
    await svc.snapshot();
    assert.equal(calls.probe, 1, 'second bare call within the TTL is served from cache');
    clock += SNAPSHOT_TTL_MS - 1;
    await svc.snapshot();
    assert.equal(calls.probe, 1, 'still inside the TTL');
    clock += 2;
    await svc.snapshot();
    assert.equal(calls.probe, 2, 'past the TTL re-probes');
  });

  test('fresh:true and an explicit id both bypass the cache', async () => {
    let clock = 1000;
    const { svc, calls } = makeService({ now: () => clock, rows: [row('fda', 'granted'), row('screen', 'denied')] });
    await svc.snapshot();
    assert.equal(calls.probe, 1);
    await svc.snapshot({ fresh: true });
    assert.equal(calls.probe, 2, 'fresh:true re-probes');
    await svc.snapshot({ id: 'fda' });
    assert.equal(calls.probe, 3, 'an id re-probes');
    await svc.snapshot();
    assert.equal(calls.probe, 3, 'the cached snapshot survived the fresh/id calls');
  });
});

describe('host facts', () => {
  // The observed shapes: a managed Mac enrolled via DEP, and a laptop with no MDM at all.
  const WORK_MAC = [
    'Enrolled via DEP: Yes',
    'MDM enrollment: Yes (User Approved)',
    'MDM server: https://example-mdm.invalid/x',
  ].join('\n');
  const LAPTOP_OUTPUT = ['Enrolled via DEP: No', 'MDM enrollment: No'].join('\n');
  const IOREG = '"IOPlatformUUID" = "A1B2C3D4-0000-1111-2222-333344445555"';

  /** Script the host-facts exec by command name; an Error value rejects that command. */
  function scriptingExec(script) {
    const calls = [];
    const exec = (file, args, opts, cb) => {
      calls.push({ file, args });
      const out = script[file];
      if (out instanceof Error) return cb(out);
      cb(null, typeof out === 'string' ? out : '', '');
    };
    return { exec, calls };
  }

  test('the Work-Mac output reads enrolled/viaAde true and the MDM server line never reaches the snapshot', async () => {
    const { exec, calls } = scriptingExec({ ioreg: IOREG, profiles: WORK_MAC });
    const { svc } = makeService({ execFileHost: exec });
    const snap = await svc.snapshot();
    assert.deepEqual(snap.host, {
      hardwareUuid: 'A1B2C3D4-0000-1111-2222-333344445555',
      mdm: { enrolled: true, viaAde: true },
    });
    const json = JSON.stringify(snap);
    assert.equal(json.includes('example-mdm'), false, 'the MDM server host is never stored');
    assert.equal(json.includes('://'), false, 'no URL survives into the snapshot');
    assert.deepEqual(calls.find((c) => c.file === 'ioreg').args, ['-rd1', '-c', 'IOPlatformExpertDevice']);
    assert.deepEqual(calls.find((c) => c.file === 'profiles').args, ['status', '-type', 'enrollment']);
  });

  test('the laptop output reads enrolled/viaAde false', async () => {
    const { exec } = scriptingExec({ ioreg: IOREG, profiles: LAPTOP_OUTPUT });
    const { svc } = makeService({ execFileHost: exec });
    const snap = await svc.snapshot();
    assert.equal(snap.host.mdm.enrolled, false);
    assert.equal(snap.host.mdm.viaAde, false);
    assert.equal(snap.host.hardwareUuid, 'A1B2C3D4-0000-1111-2222-333344445555');
  });

  test('an ioreg rejection is hardwareUuid:\'\', reported once across many snapshots, and asks still emitted', async () => {
    const warnings = [];
    const realWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    try {
      const { exec } = scriptingExec({ ioreg: Object.assign(new Error('ioreg boom'), { code: 'ENOENT' }), profiles: LAPTOP_OUTPUT });
      const { svc, calls } = makeService({
        execFileHost: exec,
        rows: [{ id: 'fda', label: 'Full Disk Access', status: 'denied', required: true, unlocks: 'u', paneUrls: [] }],
      });
      const first = await svc.snapshot({ fresh: true });
      const second = await svc.snapshot({ fresh: true });
      assert.equal(first.host.hardwareUuid, '', 'a failed ioreg reads as an empty uuid');
      assert.equal(first.host.mdm.enrolled, false, 'the profiles output still parses');
      assert.equal(second.host.hardwareUuid, '');
      assert.equal(warnings.length, 1, 'the failure is reported exactly once, not per snapshot');
      assert.match(warnings[0], /host facts probe failed: ioreg boom/);
      assert.equal(calls.probe, 2, 'the ask rows are still probed');
      assert.deepEqual(second.rows.map((r) => r.id), ['fda'], 'the ask is still emitted');
    } finally {
      console.warn = realWarn;
    }
  });

  test('the host facts are read once, and a fresh snapshot re-reads them only after HOST_FACTS_TTL_MS (spy count)', async () => {
    const { HOST_FACTS_TTL_MS } = require('../lib/macos-permissions-service');
    const { exec, calls } = scriptingExec({ ioreg: IOREG, profiles: LAPTOP_OUTPUT });
    let clock = 1000;
    const { svc } = makeService({ execFileHost: exec, now: () => clock });
    await svc.snapshot();
    assert.equal(calls.length, 2, 'the first snapshot reads ioreg + profiles');
    await svc.snapshot({ id: 'fda' });
    await svc.snapshot({ id: 'fda' });
    assert.equal(calls.length, 2, 'later non-fresh snapshots reuse the value');
    clock += 120000; // the open ask's 120 s fresh refresh
    await svc.snapshot({ fresh: true });
    assert.equal(calls.length, 2, 'a fresh snapshot inside the TTL does not re-run ioreg/profiles');
    clock += HOST_FACTS_TTL_MS;
    await svc.snapshot({ fresh: true });
    assert.equal(calls.length, 4, 'a fresh snapshot after the TTL re-reads the host facts');
  });

  test('a non-darwin host carries no host key at all', async () => {
    const { exec, calls } = scriptingExec({ ioreg: IOREG, profiles: WORK_MAC });
    const { svc } = makeService({ execFileHost: exec, platform: 'linux' });
    const snap = await svc.snapshot({ fresh: true });
    assert.equal('host' in snap, false, 'absent, not null');
    assert.deepEqual(calls, [], 'nothing is executed off macOS');
  });
});

describe('_parseHardwareUuid / _parseEnrollment (probe shapes)', () => {
  test('_parseHardwareUuid: reads the UUID, else \'\'', () => {
    assert.equal(_parseHardwareUuid('"IOPlatformUUID" = "ABCD-1234"'), 'ABCD-1234');
    assert.equal(_parseHardwareUuid('"IOPlatformUUID"="ABCD"'), 'ABCD');
    assert.equal(_parseHardwareUuid('no uuid here'), '');
    assert.equal(_parseHardwareUuid(''), '');
    assert.equal(_parseHardwareUuid(null), '');
  });

  test('_parseEnrollment: yes/no booleans, missing line null, and the MDM server line is ignored', () => {
    assert.deepEqual(_parseEnrollment('MDM enrollment: Yes (User Approved)\nEnrolled via DEP: Yes'),
      { enrolled: true, viaAde: true });
    assert.deepEqual(_parseEnrollment('MDM enrollment: No\nEnrolled via DEP: No'), { enrolled: false, viaAde: false });
    assert.deepEqual(_parseEnrollment('MDM enrollment: Yes\nMDM server: https://example-mdm.invalid/x'),
      { enrolled: true, viaAde: null });
    assert.deepEqual(_parseEnrollment('nothing to see'), { enrolled: null, viaAde: null });
    assert.deepEqual(_parseEnrollment(''), { enrolled: null, viaAde: null });
    assert.deepEqual(_parseEnrollment(null), { enrolled: null, viaAde: null });
  });
});

describe('identity', () => {
  test('presentation of the cached identity is stable across calls', () => {
    let built = 0;
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [],
      currentIdentity: () => { built += 1; return IDENT; },
      readLedger: () => null, diffLedger: () => [], paneUrlsFor: () => [],
    });
    assert.equal(svc.identity(), svc.identity());
    assert.equal(built, 1, 'the identity is computed once per process');
  });
});

describe('recordVerified', () => {
  test('writes the ledger when at least one row is granted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-svc-'));
    const file = path.join(dir, 'permissions-ledger.json');
    try {
      // The real ledger modules, so the persisted shape is the real one.
      const svc = createPermissionsService({
        execFileHost: hostExecSilent,
        probeAll: async () => [row('fda', 'granted'), row('screen', 'denied')],
        currentIdentity: () => IDENT,
        paneUrlsFor: () => [],
        helperPath: () => null,
        ledgerFile: file,
        now: () => 1700000000000,
      });
      const result = await svc.recordVerified();
      assert.equal(result.written, true);
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(written.grants.fda.status, 'granted');
      assert.ok(!written.grants.screen, 'a denied row is never recorded as a grant');
      assert.equal(written.identity.fingerprint, IDENT.fingerprint);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('does not write when every row is denied and the identity is unchanged', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-svc-'));
    const file = path.join(dir, 'permissions-ledger.json');
    try {
      const prev = {
        schema: 1,
        identity: IDENT,
        grants: { fda: { status: 'granted', verifiedAt: '2020-01-01T00:00:00.000Z' } },
        legacyClients: [],
        updatedAt: '2020-01-01T00:00:00.000Z',
      };
      fs.writeFileSync(file, `${JSON.stringify(prev)}\n`);
      const svc = createPermissionsService({
        execFileHost: hostExecSilent,
        probeAll: async () => [row('fda', 'denied')],
        currentIdentity: () => IDENT,
        paneUrlsFor: () => [],
        ledgerFile: file,
        now: () => 1700000000000,
      });
      const result = await svc.recordVerified();
      assert.equal(result.written, false, 'no grant and no identity change ⇒ nothing to record');
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), prev, 'the ledger file is untouched');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('writes when the identity fingerprint changed, even with every row denied', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-svc-'));
    const file = path.join(dir, 'permissions-ledger.json');
    try {
      const prev = { schema: 1, identity: { ...IDENT, fingerprint: 'fp-old00000000000' }, grants: {}, legacyClients: [], updatedAt: '2020-01-01T00:00:00.000Z' };
      fs.writeFileSync(file, `${JSON.stringify(prev)}\n`);
      const svc = createPermissionsService({
        execFileHost: hostExecSilent,
        probeAll: async () => [row('fda', 'denied')],
        currentIdentity: () => IDENT,
        paneUrlsFor: () => [],
        ledgerFile: file,
        now: () => 1700000000000,
      });
      const result = await svc.recordVerified();
      assert.equal(result.written, true, 'a changed identity is itself evidence worth recording');
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(written.identity.fingerprint, IDENT.fingerprint);
      assert.equal(written.previous.identity.fingerprint, 'fp-old00000000000');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('no ledger file configured ⇒ never writes', async () => {
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [row('fda', 'granted')],
      currentIdentity: () => IDENT,
      paneUrlsFor: () => [],
      ledgerFile: null,
    });
    const result = await svc.recordVerified();
    assert.equal(result.written, false);
    assert.equal(result.reason, 'no_ledger_file');
  });
});

describe('open', () => {
  test('open("fda") opens ONLY the pane URL — never a -R reveal', async () => {
    const cmds = [];
    const execFileOpen = (cmd, args, opts, cb) => { cmds.push(args); cb(null, '', ''); };
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
      paneUrlsFor: () => ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'],
      execFileOpen,
    });
    const result = await svc.open('fda');
    assert.deepEqual(
      cmds,
      [['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles']],
      'exactly one call, the pane URL',
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.opened, ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles']);
    assert.deepEqual(result.failed, []);
    for (const args of cmds) assert.ok(!args.includes('-R'), 'open never runs a Finder reveal');
  });

  test('open falls through to the next pane and reports the first failure', async () => {
    const cmds = [];
    let n = 0;
    const execFileOpen = (cmd, args, opts, cb) => {
      cmds.push(args[0]);
      n += 1;
      if (n === 1) return cb(Object.assign(new Error('boom'), { code: 1 }));
      cb(null, '', '');
    };
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
      paneUrlsFor: () => ['url-one', 'url-two'],
      execFileOpen,
    });
    const result = await svc.open('screen');
    assert.deepEqual(cmds, ['url-one', 'url-two'], 'tried each pane in order');
    assert.equal(result.ok, true);
    assert.deepEqual(result.opened, ['url-two'], 'only the pane that actually opened is reported');
    assert.deepEqual(result.failed, [{ url: 'url-one', code: 1 }], 'the failed URL is returned');
  });

  test('open reports ok:false, no opened urls and every failure when each pane fails', async () => {
    const cmds = [];
    const execFileOpen = (cmd, args, opts, cb) => { cmds.push(args); cb(Object.assign(new Error('nope'), { code: 1 })); };
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
      paneUrlsFor: () => ['url-one', 'url-two'],
      execFileOpen,
    });
    const result = await svc.open('fda');
    assert.equal(result.ok, false);
    assert.deepEqual(result.opened, []);
    assert.deepEqual(result.failed, [{ url: 'url-one', code: 1 }, { url: 'url-two', code: 1 }]);
    for (const args of cmds) assert.ok(!args.includes('-R'), 'a failed open never falls back to a reveal');
  });
});

describe('reveal', () => {
  test('reveal("fda") runs open -R on the running binary', async () => {
    const prevBundle = process.env.MEMDA_APP_BUNDLE;
    delete process.env.MEMDA_APP_BUNDLE;
    try {
      const cmds = [];
      const execFileOpen = (cmd, args, opts, cb) => { cmds.push(args); cb(null, '', ''); };
      const svc = createPermissionsService({
        execFileHost: hostExecSilent,
        probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
        paneUrlsFor: () => [],
        execFileOpen,
      });
      const result = await svc.reveal('fda');
      assert.deepEqual(cmds, [['-R', process.execPath]]);
      assert.deepEqual(result, { ok: true, target: process.execPath, code: 0 });
    } finally {
      if (prevBundle === undefined) delete process.env.MEMDA_APP_BUNDLE; else process.env.MEMDA_APP_BUNDLE = prevBundle;
    }
  });

  test('reveal("fda") prefers MEMDA_APP_BUNDLE when set', async () => {
    const prevBundle = process.env.MEMDA_APP_BUNDLE;
    process.env.MEMDA_APP_BUNDLE = '/Applications/Memda.app';
    try {
      const cmds = [];
      const execFileOpen = (cmd, args, opts, cb) => { cmds.push(args); cb(null, '', ''); };
      const svc = createPermissionsService({
        execFileHost: hostExecSilent,
        probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
        paneUrlsFor: () => [],
        execFileOpen,
      });
      const result = await svc.reveal('fda');
      assert.deepEqual(cmds, [['-R', '/Applications/Memda.app']]);
      assert.deepEqual(result, { ok: true, target: '/Applications/Memda.app', code: 0 });
    } finally {
      if (prevBundle === undefined) delete process.env.MEMDA_APP_BUNDLE; else process.env.MEMDA_APP_BUNDLE = prevBundle;
    }
  });

  test('reveal on any non-fda id is refused with no launch', async () => {
    const cmds = [];
    const execFileOpen = (cmd, args, opts, cb) => { cmds.push(args); cb(null, '', ''); };
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
      paneUrlsFor: () => [],
      execFileOpen,
    });
    const result = await svc.reveal('screen');
    assert.deepEqual(result, { ok: false, error: 'unsupported' });
    assert.deepEqual(cmds, [], 'nothing is launched for a non-fda id');
  });

  test('reveal reports ok:false and the exit code when the opener fails', async () => {
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
      paneUrlsFor: () => [],
      execFileOpen: (cmd, args, opts, cb) => cb(Object.assign(new Error('nope'), { code: 1 })),
    });
    const result = await svc.reveal('fda');
    assert.equal(result.ok, false);
    assert.equal(result.code, 1);
    assert.equal(result.target, process.execPath);
  });
});

describe('launcherSwitch', () => {
  function svcFor(overrides = {}) {
    return createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [],
      currentIdentity: () => overrides.identity || { ...IDENT, kind: 'path' },
      readLedger: () => null, diffLedger: () => [], paneUrlsFor: () => [],
      platform: overrides.platform || 'darwin',
      repoRoot: overrides.repoRoot, port: overrides.port,
      ledgerFile: null,
    });
  }

  test('a path identity on darwin carries launcherSwitch, composed from the running checkout + port', async () => {
    const snap = await svcFor({ repoRoot: '/Users/example/checkout', port: () => 4567 }).snapshot({ fresh: true });
    assert.deepEqual(snap.launcherSwitch, {
      command: 'node /Users/example/checkout/packages/installer/bin/create-memda.js service --checkout /Users/example/checkout --port 4567 --build-memda-app',
    });
  });

  test('two different checkouts/ports produce two different commands (no path is baked into source)', async () => {
    const a = await svcFor({ repoRoot: '/Users/example/one', port: () => 1111 }).snapshot({ fresh: true });
    const b = await svcFor({ repoRoot: '/Users/example/two', port: () => 2222 }).snapshot({ fresh: true });
    assert.notEqual(a.launcherSwitch.command, b.launcherSwitch.command);
    assert.ok(a.launcherSwitch.command.includes('/Users/example/one/packages/installer/bin/create-memda.js'));
    assert.ok(b.launcherSwitch.command.includes('/Users/example/two/packages/installer/bin/create-memda.js'));
    assert.ok(a.launcherSwitch.command.endsWith('--port 1111 --build-memda-app'));
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'macos-permissions-service.js'), 'utf8');
    assert.equal(/\/Users\//.test(source), false, 'no absolute user path is hard-coded in the service source');
    assert.equal(/\/Applications\//.test(source), false, 'no /Applications path is hard-coded in the service source');
  });

  test('with no injected deps the command follows this checkout and the CTM_PORT default', async () => {
    const snap = await svcFor({}).snapshot({ fresh: true });
    assert.match(snap.launcherSwitch.command, /^node .*\/packages\/installer\/bin\/create-memda\.js service --checkout .* --port \d+ --build-memda-app$/);
  });

  test('a bundle identity has no launcherSwitch key at all', async () => {
    const snap = await svcFor({ identity: { ...IDENT, kind: 'bundle' } }).snapshot({ fresh: true });
    assert.equal('launcherSwitch' in snap, false, 'absent, not null');
  });

  test('a non-darwin host has no launcherSwitch even for a path identity', async () => {
    const snap = await svcFor({ platform: 'linux' }).snapshot({ fresh: true });
    assert.equal('launcherSwitch' in snap, false);
  });
});

describe('the /reveal API gate and route', () => {
  // The part is required directly (its `../state` is a plain object; it binds no listener and opens no
  // DB — the same pattern tests/fda-banner-target.test.js uses). `handleMemda.sendJsonResponse` is a
  // module property read at call time, so a local override captures the status/body.
  const S = require('../server/state');
  const capmod = require('../server/parts/50-api-capabilities');
  const handleMemda = require('../server/parts/04-handle-memda');

  function withPlatform(value, fn) {
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value, configurable: true });
    try { return fn(); } finally { Object.defineProperty(process, 'platform', desc); }
  }

  function captureResponses(fn) {
    const out = [];
    const orig = handleMemda.sendJsonResponse;
    handleMemda.sendJsonResponse = (res, status, payload) => { out.push({ status, payload }); return res; };
    return Promise.resolve()
      .then(() => fn(out))
      .finally(() => { handleMemda.sendJsonResponse = orig; });
  }

  test('a non-darwin host answers the same 400 refusal as /open', async () => {
    await captureResponses(async (out) => {
      await withPlatform('linux', () => capmod.apiPermissionsReveal({}, {}, 'fda'));
      assert.deepEqual(out, [{ status: 400, payload: { ok: false, error: 'macOS only' } }]);
    });
  });

  test('an unknown id answers 404 without launching anything', async () => {
    let revealed = 0;
    S.permissionsService = { reveal: async () => { revealed += 1; return { ok: true, target: '/x', code: 0 }; } };
    try {
      await captureResponses(async (out) => {
        await withPlatform('darwin', () => capmod.apiPermissionsReveal({}, {}, 'made_up'));
        assert.deepEqual(out, [{ status: 404, payload: { ok: false, error: 'unknown permission id' } }]);
        assert.equal(revealed, 0, 'an unknown id never reaches the service');
      });
    } finally { delete S.permissionsService; }
  });

  test('a known id resolves through the service and answers 200', async () => {
    let seen = null;
    S.permissionsService = { reveal: async (id) => { seen = id; return { ok: true, target: '/x/node', code: 0 }; } };
    try {
      await captureResponses(async (out) => {
        await withPlatform('darwin', () => capmod.apiPermissionsReveal({}, {}, 'fda'));
        assert.deepEqual(out, [{ status: 200, payload: { ok: true, target: '/x/node', code: 0 } }]);
        assert.equal(seen, 'fda');
      });
    } finally { delete S.permissionsService; }
  });

  test('the /reveal route is recorded in the checked-in route golden', () => {
    const golden = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lint', 'route-golden.json'), 'utf8'));
    assert.ok(golden.union.includes('^\\/api\\/permissions\\/([^/]+)\\/reveal$'), 'the reveal route is in the golden union');
  });
});

describe('request', () => {
  test('fda is not requestable (macOS has no Allow button for Full Disk Access)', async () => {
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
      paneUrlsFor: () => [],
      getPermission: (id) => (id === 'fda' ? { id: 'fda', canRequest: false } : { id, canRequest: true }),
      helperPath: () => '/h/memda-perm',
    });
    const result = await svc.request('fda');
    assert.deepEqual(result, { ok: false, error: 'not_requestable' });
  });

  test('a missing helper reads unavailable, never denied', async () => {
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
      paneUrlsFor: () => [],
      getPermission: () => ({ id: 'screen', canRequest: true }),
      helperPath: () => null,
    });
    const result = await svc.request('screen');
    assert.deepEqual(result, { ok: false, status: 'unavailable', error: 'helper_missing' });
  });

  test('runs `<helper> request <kind> [target]` and maps an authorized reply to ok:true', async () => {
    const invocations = [];
    const execFileHelper = (helper, args, opts, cb) => { invocations.push({ helper, args }); cb(null, JSON.stringify({ status: 'authorized' }), ''); };
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
      paneUrlsFor: () => [],
      getPermission: () => ({ id: 'automation_messages', canRequest: true }),
      helperPath: () => '/h/memda-perm',
      execFileHelper,
    });
    const result = await svc.request('automation_messages');
    assert.deepEqual(invocations, [{ helper: '/h/memda-perm', args: ['request', 'automation', 'com.apple.MobileSMS'] }]);
    assert.deepEqual(result, { ok: true, status: 'granted' });
  });

  test('a helper ENOENT maps to unavailable, not denied', async () => {
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
      paneUrlsFor: () => [],
      getPermission: () => ({ id: 'screen', canRequest: true }),
      helperPath: () => '/h/memda-perm',
      execFileHelper: (helper, args, opts, cb) => cb(Object.assign(new Error('missing'), { code: 'ENOENT' })),
    });
    const result = await svc.request('screen');
    assert.deepEqual(result, { ok: false, status: 'unavailable' });
  });

  // An Automation consent request blocks
  // on the macOS dialog, so it gets a 120 s bound; every other kind keeps the 15 s one. The helper JSON's
  // own `error` string rides back so the card can name the honest next step.
  const requestService = (execFileHelper) => createPermissionsService({
    execFileHost: hostExecSilent,
    probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
    paneUrlsFor: () => [],
    getPermission: () => ({ id: 'x', canRequest: true }),
    helperPath: () => '/h/memda-perm',
    execFileHelper,
  });

  test('an automation request waits 120000 ms, others 15000 ms, and the helper error passes through', async () => {
    const seen = [];
    const svc = requestService((helper, args, opts, cb) => {
      seen.push({ helper, args, timeout: opts.timeout });
      cb(null, JSON.stringify({ status: 'unknown', error: 'app_not_running' }), '');
    });
    const auto = await svc.request('automation_messages');
    assert.deepEqual(seen[0], { helper: '/h/memda-perm', args: ['request', 'automation', 'com.apple.MobileSMS'], timeout: 120000 });
    assert.deepEqual(auto, { ok: false, status: 'unknown', error: 'app_not_running' });

    const screen = await svc.request('screen');
    assert.deepEqual(seen[1], { helper: '/h/memda-perm', args: ['request', 'screen'], timeout: 15000 });
    assert.deepEqual(screen, { ok: false, status: 'unknown', error: 'app_not_running' });
  });

  test('a JSON reply with no `error` keeps the exact pre-change {ok,status} shape', async () => {
    const svc = requestService((helper, args, opts, cb) => cb(null, JSON.stringify({ status: 'authorized' }), ''));
    assert.deepEqual(await svc.request('automation_calendar'), { ok: true, status: 'granted' });
    const enoent = requestService((helper, args, opts, cb) => cb(Object.assign(new Error('missing'), { code: 'ENOENT' })));
    assert.deepEqual(await enoent.request('automation_messages'), { ok: false, status: 'unavailable' });
  });
});

describe('features / helperPath', () => {
  test('features() and helperPath() surface the injected readers', () => {
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => [], currentIdentity: () => IDENT, readLedger: () => null, diffLedger: () => [],
      paneUrlsFor: () => [],
      features: () => ({ screenshot: true, imessageChannel: true, calendar: false, reminders: false }),
      helperPath: () => '/bundle/Contents/Helpers/memda-perm',
    });
    assert.deepEqual(svc.features(), { screenshot: true, imessageChannel: true, calendar: false, reminders: false });
    assert.equal(svc.helperPath(), '/bundle/Contents/Helpers/memda-perm');
  });

  test('HELPER_ARGS covers every requestable id and never fda', () => {
    for (const id of ['screen', 'automation_messages', 'automation_calendar', 'automation_reminders', 'calendars', 'notifications']) {
      assert.ok(HELPER_ARGS[id], `${id} has a helper invocation`);
    }
    assert.equal(HELPER_ARGS.fda, undefined, 'fda is never requested through the helper');
  });

  test('_normalizeHelperStatus maps the Swift helper vocabulary', () => {
    assert.equal(_normalizeHelperStatus('authorized'), 'granted');
    assert.equal(_normalizeHelperStatus('notDetermined'), 'not_determined');
    assert.equal(_normalizeHelperStatus('denied'), 'denied');
    assert.equal(_normalizeHelperStatus('garbage'), 'unknown');
    assert.equal(_normalizeHelperStatus(null), 'unknown');
  });
});

describe('the screenshot preflight answers 503 when the helper is not built', () => {
  // Without a compiled helper there is no user grant that could fix the capture, so the route must
  // not hand back the 403 "grant Screen Recording" payload whose remedy can never work.
  //
  // Reads the BUILT entry (`api-prompts.js`), not the source section: the test runner blanks a
  // `// @a4-section` file read from a test on purpose, so a section read would silently assert
  // against ''. The entry is the artifact that actually ships.
  test('api-prompts.js returns 503 screen_helper_unavailable for verdict=unavailable, and keeps 403 for denied', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'api-prompts.js'), 'utf8');
    assert.ok(source.length > 1000, 'the built entry is non-empty');
    assert.match(source, /access\.verdict === 'unavailable'/, 'keys the branch on the unavailable verdict');
    assert.match(source, /status: 503/, 'answers 503 for a missing helper');
    assert.match(source, /code: 'screen_helper_unavailable'/, 'names the machine-readable reason');
    assert.match(source, /status: 403/, 'a real denial still answers 403 with the grant payload');
  });
});

describe('the fda row is required only when this Mac uses Messages or a network session', () => {
  test('real features {imessageChannel:false, networkSessions:false} + fda denied ⇒ required false', async () => {
    const svc = makeRealProbeService(() => ({ imessageChannel: false, networkSessions: false }));
    const snap = await svc.snapshot({ fresh: true });
    const fda = snap.rows.find((r) => r.id === 'fda');
    assert.equal(fda.status, 'denied', 'the real shared probe reads the denied chat.db');
    assert.equal(fda.required, false, 'neither use is on, so FDA is optional');
  });

  test('networkSessions:true ⇒ fda required true; imessageChannel:true ⇒ required true', async () => {
    for (const features of [{ imessageChannel: false, networkSessions: true }, { imessageChannel: true, networkSessions: false }]) {
      const svc = makeRealProbeService(() => features);
      const snap = await svc.snapshot({ fresh: true });
      assert.equal(snap.rows.find((r) => r.id === 'fda').required, true, JSON.stringify(features));
    }
  });

  test('permissionAsks emits no fda item for the required:false case, and one for the true case', async () => {
    const off = makeRealProbeService(() => ({ imessageChannel: false, networkSessions: false }));
    await off.snapshot({ fresh: true });
    assert.deepEqual(
      permissionAsksLib.permissionAsks({ service: off, machine: 'box', machineName: 'Box' }),
      [],
      'a not-required fda row never produces an owner-ask',
    );

    const on = makeRealProbeService(() => ({ imessageChannel: false, networkSessions: true }));
    await on.snapshot({ fresh: true });
    const asks = permissionAsksLib.permissionAsks({ service: on, machine: 'box', machineName: 'Box' });
    assert.equal(asks.length, 1, 'a required + denied fda row still asks');
    assert.equal(asks[0].ref.rowId, 'fda');
  });

  test('probe: a features() that throws degrades to {} — fda required false, snapshot still succeeds', async () => {
    const svc = makeRealProbeService(() => { throw new Error('features boom'); });
    const snap = await svc.snapshot({ fresh: true });
    assert.equal(snap.rows.find((r) => r.id === 'fda').required, false);
    assert.deepEqual(svc.features(), {}, '_callFeatures catches a throwing reader');
  });

  test('probe: _defaultFeatures carries networkSessions:false so an un-probed Mac never requires FDA', () => {
    assert.deepEqual(_defaultFeatures(), {
      screenshot: false, imessageChannel: false, calendar: false, reminders: false,
      networkSessions: false, networkSessionCount: 0, networkSessionPaths: [],
    });
  });
});

describe('the fda row names its EVIDENCE, and this Mac’s decline sticks', () => {
  const tempRoots = [];
  after(() => { for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true }); });
  const fdaRows = () => [row('fda', 'denied', { required: true, label: 'Full Disk Access', unlocks: 'u' }), row('screen', 'denied')];

  /** A service on the REAL shared ledger module, so a decline round-trips through the file on disk. */
  function makeLedgerService({ features = () => ({}), file = null, rows = fdaRows, readSyncedDeclines = null } = {}) {
    const calls = { probe: 0 };
    const svc = createPermissionsService({
      execFileHost: hostExecSilent,
      probeAll: async () => { calls.probe += 1; return rows(); },
      currentIdentity: () => IDENT,
      readSyncedDeclines,
      readLedger: ledgerLib.readLedger,
      writeLedger: ledgerLib.writeLedger,
      diffLedger: () => [],
      dismissKey: () => 'k',
      getPermission: sharedPermissions.getPermission,
      paneUrlsFor: () => [],
      features,
      helperPath: () => null,
      execFileHelper: (f, a, o, cb) => cb(null, '{}', ''),
      ledgerFile: file,
      now: () => Date.parse('2026-12-05T00:00:00.000Z'),
      platform: 'darwin',
      fdaStaleGrants: () => [],
    });
    return { svc, calls };
  }

  function tempLedger(label) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `perm-svc-${label}-`));
    tempRoots.push(dir);
    return path.join(dir, 'permissions-ledger.json');
  }

  test('an imessageChannel Mac gets the Messages evidence text on the fda row', async () => {
    const { svc } = makeLedgerService({ features: () => ({ imessageChannel: true }) });
    const snap = await svc.snapshot({ fresh: true });
    const fda = snap.rows.find((r) => r.id === 'fda');
    assert.deepEqual(fda.needs, [{
      kind: 'imessage',
      text: "Memda's Messages reader is on, and macOS blocks it from ~/Library/Messages.",
    }]);
    assert.equal(snap.rows.find((r) => r.id === 'screen').needs, undefined, 'only fda has needs today');
    assert.equal(fda.required, true);
  });

  test('a network-session Mac gets the count sentence, and both needs appear together', async () => {
    const { svc } = makeLedgerService({
      features: () => ({ imessageChannel: true, networkSessions: true, networkSessionCount: 3, networkSessionPaths: ['~/Library/CloudStorage/Dropbox/a', '~/Library/CloudStorage/Dropbox/b'] }),
    });
    const snap = await svc.snapshot({ fresh: true });
    const fda = snap.rows.find((r) => r.id === 'fda');
    assert.deepEqual(fda.needs.map((n) => n.kind), ['imessage', 'network_sessions']);
    assert.equal(fda.needs[1].text, '3 session(s) work in folders on a network or cloud drive (e.g. ~/Library/CloudStorage/Dropbox/…).');
  });

  // NB: this case pins the COPY for a required row that happens to carry no evidence; the ask GATE for a
  // Mac with no needs is the next test (through the real `requiredWhen`).
  test('no evidence ⇒ no `needs` key, and the ask copy keeps its exact pre-change wording', async () => {
    const { svc } = makeLedgerService({ features: () => ({ imessageChannel: false, networkSessions: false }) });
    await svc.snapshot({ fresh: true });
    const [item] = permissionAsksLib.permissionAsks({ service: svc, machine: 'box', machineName: 'Box' });
    assert.equal('needs' in (svc.lastSnapshot().value.rows.find((r) => r.id === 'fda')), false);
    assert.match(item.detail, /^Full Disk Access is off for node \(\/opt\/bin\/node\)/);
    assert.doesNotMatch(item.detail, /Needed because/);
  });

  test('no evidence ⇒ NO ask is emitted — the row is not `required`, through the REAL registry', async () => {
    // The production gate is the registry's own `requiredWhen(features)`: the fda row is required exactly
    // when one of the features that raises a need is on, so "no needs" and "no ask" are one condition.
    // A stub row that hardcodes `required: true` is not the real shape — this case runs the real probeAll.
    const dark = makeRealProbeService(() => ({ imessageChannel: false, networkSessions: false }));
    const darkRow = (await dark.snapshot({ fresh: true })).rows.find((r) => r.id === 'fda');
    assert.equal(darkRow.required, false, 'no evidence ⇒ the fda row is not required');
    assert.equal('needs' in darkRow, false);
    assert.deepEqual(permissionAsksLib.permissionAsks({ service: dark, machine: 'box', machineName: 'Box' }), []);

    const lit = makeRealProbeService(() => ({ imessageChannel: true, networkSessions: false }));
    const litRow = (await lit.snapshot({ fresh: true })).rows.find((r) => r.id === 'fda');
    assert.equal(litRow.required, true, 'one need kind on ⇒ required');
    const [item] = permissionAsksLib.permissionAsks({ service: lit, machine: 'box', machineName: 'Box' });
    assert.match(item.detail, /^Needed because: Memda's Messages reader is on/);
  });

  test('with evidence the ask body STARTS with "Needed because: …"', async () => {
    const { svc } = makeLedgerService({ features: () => ({ imessageChannel: true }) });
    await svc.snapshot({ fresh: true });
    const [item] = permissionAsksLib.permissionAsks({ service: svc, machine: 'box', machineName: 'Box' });
    assert.match(item.detail, /^Needed because: Memda's Messages reader is on, and macOS blocks it from ~\/Library\/Messages\. /);
  });

  test('decline() persists the need kinds on THIS Mac’s ledger and silences the ask', async () => {
    const file = tempLedger('decline');
    const { svc } = makeLedgerService({ features: () => ({ imessageChannel: true }), file });
    const result = await svc.decline('fda');
    assert.equal(result.ok, true);
    assert.equal(result.rowId, 'fda');
    assert.deepEqual(result.needKinds, ['imessage']);
    assert.equal(result.at, '2026-12-05T00:00:00.000Z');
    // Round-trip through the file (not a captured double): the decline is a persisted fact.
    assert.deepEqual(ledgerLib.declinedFor(ledgerLib.readLedger(file), 'fda'), { at: '2026-12-05T00:00:00.000Z', needKinds: ['imessage'] });
    // A fresh snapshot carries it on the row, and the producer stays silent.
    const snap = await svc.snapshot({ fresh: true });
    assert.deepEqual(snap.rows.find((r) => r.id === 'fda').declined, { at: '2026-12-05T00:00:00.000Z', needKinds: ['imessage'] });
    assert.deepEqual(permissionAsksLib.permissionAsks({ service: svc, machine: 'box', machineName: 'Box' }), []);
  });

  test('a NEW need kind re-raises the ask, and undecline() restores it', async () => {
    const file = tempLedger('reraise');
    let features = () => ({ imessageChannel: true });
    const { svc } = makeLedgerService({ features: () => features(), file });
    await svc.decline('fda');
    assert.deepEqual(permissionAsksLib.permissionAsks({ service: svc, machine: 'box', machineName: 'Box' }), []);
    // New evidence the decline never saw: the ask comes back with the new sentence. The producer reads
    // the last snapshot, so the new evidence has to be probed — exactly as the next tick would.
    features = () => ({ imessageChannel: true, networkSessions: true, networkSessionCount: 1 });
    await svc.snapshot({ fresh: true });
    const raised = permissionAsksLib.permissionAsks({ service: svc, machine: 'box', machineName: 'Box' });
    assert.equal(raised.length, 1);
    assert.match(raised[0].detail, /^Needed because: .*1 session\(s\) work in folders on a network or cloud drive/);
    // The owner changes their mind: the decline is gone for good.
    assert.deepEqual(await svc.undecline('fda'), { ok: true, rowId: 'fda' });
    assert.equal(ledgerLib.declinedFor(ledgerLib.readLedger(file), 'fda'), null);
    assert.equal(permissionAsksLib.permissionAsks({ service: svc, machine: 'box', machineName: 'Box' }).length, 1);
  });

  test('probe (unlisted shapes): an unknown row, a missing ledger file, and a decline with NO open ask', async () => {
    const file = tempLedger('probe');
    const { svc } = makeLedgerService({ features: () => ({ imessageChannel: true }), file });
    assert.deepEqual(await svc.decline('nope'), { ok: false, error: 'unknown_permission' });
    assert.deepEqual(await svc.decline(''), { ok: false, error: 'unknown_permission' });
    assert.deepEqual(await svc.decline(null), { ok: false, error: 'unknown_permission' });
    assert.equal(ledgerLib.readLedger(file), null, 'a refused decline writes nothing');
    assert.deepEqual(await svc.undecline(''), { ok: false, error: 'unknown_permission' });

    const noFile = makeLedgerService({ file: null }).svc;
    assert.deepEqual(await noFile.decline('fda'), { ok: false, error: 'no_ledger_file' });
    assert.deepEqual(await noFile.undecline('fda'), { ok: false, error: 'no_ledger_file' });

    // The row is ALREADY granted (no ask is open): declining is still a fact, and it is recorded.
    const granted = makeLedgerService({ features: () => ({ imessageChannel: true }), file, rows: () => [row('fda', 'granted', { required: true })] }).svc;
    assert.deepEqual(permissionAsksLib.permissionAsks({ service: granted, machine: 'box', machineName: 'Box' }), []);
    assert.deepEqual((await granted.decline('fda')).ok, true);
    assert.deepEqual(ledgerLib.declinedFor(ledgerLib.readLedger(file), 'fda').needKinds, ['imessage']);
    assert.deepEqual(permissionAsksLib.permissionNotes({ service: granted, machine: 'box' }), [], 'a granted row shows no note (the note would be a lie)');
  });

  test('probe (unlisted shapes): a corrupt `declined` field in the ledger never breaks a snapshot', async () => {
    const file = tempLedger('corrupt');
    fs.writeFileSync(file, JSON.stringify({ schema: 1, identity: IDENT, grants: {}, declined: { fda: 'nope' } }));
    const { svc } = makeLedgerService({ features: () => ({ imessageChannel: true }), file });
    const snap = await svc.snapshot({ fresh: true });
    assert.equal('declined' in snap.rows.find((r) => r.id === 'fda'), false, 'garbage is not a decline');
    assert.equal(permissionAsksLib.permissionAsks({ service: svc, machine: 'box', machineName: 'Box' }).length, 1);
    // ... and the write path replaces the garbage rather than inheriting it.
    assert.equal((await svc.decline('fda')).ok, true);
    assert.deepEqual(ledgerLib.declinedFor(ledgerLib.readLedger(file), 'fda').needKinds, ['imessage']);
  });

  test('a hub-synced register entry for THIS Mac marks fda declined with NO local ledger', async () => {
    const file = tempLedger('synced-read'); // never written: the register is the only source of the decline
    const selfId = 'instance-box-0002';
    const at = '2026-12-06T00:00:00.000Z';
    const register = { [selfId]: { rows: { fda: { at, needKinds: ['imessage'], reason: 'not on the managed Mac' } } } };
    const { svc } = makeLedgerService({
      features: () => ({ imessageChannel: true }), file,
      // Exactly the production wiring: this Mac reads its OWN slice out of the shared register.
      readSyncedDeclines: () => ledgerLib.declinedRowsFor(register, selfId),
    });

    const snap = await svc.snapshot({ fresh: true });
    const fda = snap.rows.find((r) => r.id === 'fda');
    assert.deepEqual(fda.declined, { at, needKinds: ['imessage'], reason: 'not on the managed Mac' }, 'the register entry decorates the row');
    assert.equal(ledgerLib.readLedger(file), null, 'nothing was written locally — the register is the whole source');
    assert.deepEqual(permissionAsksLib.permissionAsks({ service: svc, machine: selfId, machineName: 'Box' }), [],
      'the hub-recorded decline silences the ask on this Mac with no call to it');
    assert.deepEqual(permissionAsksLib.permissionNotes({ service: svc, machine: selfId }),
      [{ machine: selfId, rowId: 'fda', text: permissionAsksLib.PERMISSION_NOTE_TEXT }], 'and the quiet line is present');

    // ANOTHER machine's id in the same register is NOT this Mac's slice: nothing changes here.
    const foreign = { 'instance-other-0009': { rows: { fda: { at, needKinds: ['imessage'], reason: 'x' } } } };
    assert.deepEqual(ledgerLib.declinedRowsFor(foreign, selfId), {}, 'a foreign machine’s slice is empty for this id');
    const other = makeLedgerService({
      features: () => ({ imessageChannel: true }), file,
      readSyncedDeclines: () => ledgerLib.declinedRowsFor(foreign, selfId),
    });
    assert.equal('declined' in (await other.svc.snapshot({ fresh: true })).rows.find((r) => r.id === 'fda'), false);
    assert.equal(permissionAsksLib.permissionAsks({ service: other.svc, machine: selfId, machineName: 'Box' }).length, 1,
      'another machine’s decline never silences this Mac');

    // A BLANK self id resolves no slice at all (the wiring's `_selfMachineId()` before the hub bridge
    // settles): the row stays undeclined rather than matching a ''-keyed register entry.
    assert.deepEqual(ledgerLib.declinedRowsFor({ '': { rows: { fda: { at, needKinds: [] } } } }, ''), {});
    assert.deepEqual(ledgerLib.declinedRowsFor(register, null), {});
  });

  test('the register slice UNIONS with the local ledger, so either decline holds', async () => {
    const file = tempLedger('synced-union');
    const selfId = 'instance-box-0002';
    const { svc } = makeLedgerService({
      features: () => ({ imessageChannel: true, networkSessions: true, networkSessionCount: 1 }), file,
      // Local ledger says nothing; the register carries the OLD single need kind. The row now has TWO
      // needs, so the union (`imessage`) does not cover `network_sessions` — the ask re-raises.
      readSyncedDeclines: () => ({ fda: { at: 't0', needKinds: ['imessage'] } }),
    });
    await svc.snapshot({ fresh: true });
    const raised = permissionAsksLib.permissionAsks({ service: svc, machine: selfId, machineName: 'Box' });
    assert.equal(raised.length, 1, 'a need kind the register decline never saw re-raises the ask');
    assert.equal(ledgerLib.readLedger(file), null, 'still no local write');

    // A reader that THROWS degrades to the local ledger and never breaks the snapshot.
    const warn = console.warn; const logs = []; console.warn = (...a) => logs.push(a.join(' '));
    try {
      const brittle = makeLedgerService({
        features: () => ({ imessageChannel: true }), file,
        readSyncedDeclines: () => { throw new Error('register unreadable'); },
      });
      const snap = await brittle.svc.snapshot({ fresh: true });
      assert.equal('declined' in snap.rows.find((r) => r.id === 'fda'), false, 'a throw is "no synced declines"');
      assert.equal(permissionAsksLib.permissionAsks({ service: brittle.svc, machine: selfId, machineName: 'Box' }).length, 1);
      assert.ok(logs.some((l) => l.includes('synced decline read failed')), 'and it is reported once');
    } finally { console.warn = warn; }

    // A garbage reader (a string / an array) is not a map either.
    for (const garbage of ['nope', [], 42]) {
      const odd = makeLedgerService({ features: () => ({ imessageChannel: true }), file, readSyncedDeclines: () => garbage });
      const snap = await odd.svc.snapshot({ fresh: true });
      assert.equal('declined' in snap.rows.find((r) => r.id === 'fda'), false, `garbage reader ${JSON.stringify(garbage)}`);
    }
  });
});

describe('the iMessage feature reader', () => {
  test('a failing config read is false, reported once, and never thrown', async () => {
    const warns = [];
    const reader = createImessageFeatureReader({
      configPath: '/no/such/memda-config.json',
      readFile: async () => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); },
      warn: (...args) => warns.push(args.join(' ')),
    });
    assert.equal(reader(), false, 'a missing config reads as imessageChannel:false');
    await reader.refresh();
    await reader.refresh();
    await reader.refresh();
    assert.equal(reader(), false);
    assert.equal(warns.length, 1, 'reported exactly once however many refreshes run');
    assert.match(warns[0], /imessage adapter config read failed/);
  });

  test('probe: enabled true ⇒ true; enabled false, enabled absent, no adapters, malformed JSON ⇒ false', async () => {
    const cfgReader = (value) => createImessageFeatureReader({ configPath: 'x', readFile: async () => JSON.stringify(value), warn: () => {} });
    const readers = {
      on: cfgReader({ adapters: { imessage: { enabled: true } } }),
      off: cfgReader({ adapters: { imessage: { enabled: false } } }),
      enabledAbsent: cfgReader({ adapters: { imessage: { services: ['iMessage'] } } }),
      noAdapters: cfgReader({}),
      malformed: createImessageFeatureReader({ configPath: 'x', readFile: async () => 'not json', warn: () => {} }),
    };
    for (const reader of Object.values(readers)) await reader.refresh();
    assert.equal(readers.on(), true, 'the one truthy enable');
    for (const [name, reader] of Object.entries(readers)) {
      if (name === 'on') continue;
      assert.equal(reader(), false, name);
    }
    // Only a literal boolean true counts (admin-api.js validates `enabled` must be a boolean).
    assert.equal(_imessageEnabled({ adapters: { imessage: { enabled: 'true' } } }), false);
    assert.equal(_imessageEnabled({ adapters: { imessage: { enabled: 1 } } }), false);
    assert.equal(_imessageEnabled(null), false);
  });

  test('the reader caches, and a stale burst kicks exactly one background refresh', async () => {
    let reads = 0;
    let clock = 1000;
    const reader = createImessageFeatureReader({
      configPath: 'x',
      readFile: async () => { reads += 1; return JSON.stringify({ adapters: { imessage: { enabled: true } } }); },
      warn: () => {},
      now: () => clock,
      ttlMs: IMESSAGE_CONFIG_TTL_MS,
    });
    assert.equal(reader(), false, 'nothing cached yet, and the first read starts the refresh');
    await flush();
    assert.equal(reads, 1);
    assert.equal(reader(), true, 'the resolved value is then served');
    clock += IMESSAGE_CONFIG_TTL_MS - 1;
    assert.equal(reader(), true, 'inside the TTL: cached, no new read');
    await flush();
    assert.equal(reads, 1);
    clock += 2; // now stale
    reader(); reader(); reader();
    await flush();
    assert.equal(reads, 2, 'a burst of stale reads starts exactly one refresh');
  });
});

describe('CTM wiring: the service features reader inside 50-api-capabilities.js', () => {
  // Captured at load, before the block above mutates then deletes S.permissionsService.
  const built = require('../server/state').permissionsService;

  test('features() exposes networkSessions + imessageChannel and keeps the unknowable surfaces false', () => {
    assert.ok(built && typeof built.features === 'function');
    const features = built.features();
    assert.equal(typeof features.networkSessions, 'boolean');
    assert.equal(typeof features.imessageChannel, 'boolean');
    assert.equal(features.screenshot, false);
    assert.equal(features.calendar, false);
    assert.equal(features.reminders, false);
  });

  test('features() also carries the EVIDENCE — the count and the non-local folders', () => {
    assert.ok(built && typeof built.features === 'function');
    const features = built.features();
    assert.equal(typeof features.networkSessionCount, 'number');
    assert.ok(Array.isArray(features.networkSessionPaths), 'the paths are always an array');
    assert.ok(features.networkSessionPaths.length <= 3, 'at most three folders are named');
    // The boolean is derived from the count, never read separately: they cannot disagree.
    assert.equal(features.networkSessions, features.networkSessionCount > 0);
    // A home-prefixed path only (this reader never prints a full /Users/<name> path).
    for (const entry of features.networkSessionPaths) {
      assert.equal(typeof entry, 'string');
      assert.ok(entry.startsWith('~') || !entry.startsWith('/Users/'), `home-prefixed, saw ${entry}`);
    }
  });
});

