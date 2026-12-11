'use strict';

// @test-inputs: ../lib/access-methods-forwards.js ../lib/access-methods/launch-agents.js ../lib/access-methods-apply.js

// The ownership fence:
// the ssh-forward adapter's ownership fence.
//
// - on a fake launchctl, switching a -L forward OFF issues exactly `bootout gui/<uid>/<label>`
//   then renames, and switching it back ON renames then issues `bootstrap gui/<uid> <file>`;
//   the reverse happens again on rollback.
// - the adapter refuses `-R`/`-D`/`-W`/`RemoteForward` plists and `com.ctm.*` /
//   `com.<legacy brand>.*` / `com.memda.*` labels, and it only EVER calls launchctl with
//   `bootout`/`bootstrap`.
//
// Tier: UNIT. The fake launcher records argv and answers `plutil` from an in-memory map, so nothing
// spawns, no launchd is touched and no real home directory is read or written (a temp dir is `dir`).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createForwardsAdapter, LAUNCHCTL_VERBS } = require('../lib/access-methods-forwards');
const { createAccessMethodsApply } = require('../lib/access-methods-apply');
// The old label domain (`com.<legacy brand>.*`) comes from the module under test, never a literal.
const { LEGACY_LABEL_DOMAIN } = require('../lib/access-methods/launch-agents');

const UID = 501;
const LEGACY_LABEL = `com.${LEGACY_LABEL_DOMAIN}.x`;

/** The fixture plists: one switchable -L, one of every refusal, and a non-ssh plist. */
const PLISTS = {
  'local.ok.plist': { Label: 'local.ok', ProgramArguments: ['ssh', '-N', '-L', '8080:localhost:80', 'peer'] },
  'local.r.plist': { Label: 'local.r', ProgramArguments: ['ssh', '-N', '-R', '8080:localhost:80', 'peer'] },
  'local.d.plist': { Label: 'local.d', ProgramArguments: ['ssh', '-N', '-D', '1080', 'peer'] },
  'local.w.plist': { Label: 'local.w', ProgramArguments: ['ssh', '-N', '-W', 'host:22', 'peer'] },
  'local.rf.plist': { Label: 'local.rf', ProgramArguments: ['ssh', '-N', '-o', 'RemoteForward=8080:localhost:80', 'peer'] },
  'com.ctm.agent.plist': { Label: 'com.ctm.agent', ProgramArguments: ['ssh', '-N', '-L', '8080:localhost:80', 'peer'] },
  [`${LEGACY_LABEL}.plist`]: { Label: LEGACY_LABEL, ProgramArguments: ['ssh', '-N', '-L', '8080:localhost:80', 'peer'] },
  'com.memda.y.plist': { Label: 'com.memda.y', ProgramArguments: ['ssh', '-N', '-L', '8080:localhost:80', 'peer'] },
  'other.plist': { Label: 'other', ProgramArguments: ['/bin/sh', '-c', 'true'] },
};
const REFUSED = ['local.r', 'local.d', 'local.w', 'local.rf', 'com.ctm.agent', LEGACY_LABEL, 'com.memda.y'];

function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-access-methods-forward-'));
  for (const [name, plist] of Object.entries(PLISTS)) fs.writeFileSync(path.join(dir, name), JSON.stringify(plist));
  return dir;
}

/** A fake launcher that answers `plutil` from the map and RECORDS every argv. */
function makeExec() {
  const calls = [];
  const execFile = (file, args, options, cb) => {
    calls.push({ file, args: [...args] });
    void options;
    if (file === 'plutil') {
      const target = args[args.length - 1];
      // A disabled file is `${name}.plist.disabled`; plutil reads it the same as the live file.
      const parsed = PLISTS[path.basename(target).replace(/\.disabled$/, '')];
      if (!parsed) { process.nextTick(() => cb(Object.assign(new Error('plutil failed'), { code: 1 }), '', '')); return; }
      process.nextTick(() => cb(null, JSON.stringify(parsed), ''));
      return;
    }
    if (file === 'launchctl') { process.nextTick(() => cb(null, '', '')); return; }
    process.nextTick(() => cb(new Error(`unexpected launcher ${file}`), '', ''));
  };
  return { calls, execFile };
}

function launchctlCalls(calls) {
  return calls.filter((call) => call.file === 'launchctl').map((call) => call.args);
}

test('switching a -L forward off boots it out then renames; on renames then bootstraps', async () => {
  const dir = makeDir();
  const { calls, execFile } = makeExec();
  const adapter = createForwardsAdapter({ execFile, platform: 'darwin', dir, uid: UID });

  const listed = await adapter.list();
  assert.equal(listed.length, Object.keys(PLISTS).length - 1, 'the non-ssh plist is not a forward');
  assert.deepEqual(listed.filter((row) => row.changeable).map((row) => row.label), ['local.ok']);

  const off = await adapter.set('local.ok', false);
  assert.equal(off.ok, true);
  assert.deepEqual(launchctlCalls(calls), [['bootout', `gui/${UID}/local.ok`]], 'exactly bootout gui/<uid>/<label>');
  assert.equal(fs.existsSync(path.join(dir, 'local.ok.plist')), false);
  assert.equal(fs.existsSync(path.join(dir, 'local.ok.plist.disabled')), true, 'off renames to .disabled');
  assert.equal(await adapter.isEnabled('local.ok'), 'off');

  const on = await adapter.set('local.ok', true);
  assert.equal(on.ok, true);
  const verbCalls = launchctlCalls(calls);
  assert.equal(verbCalls.length, 2);
  assert.deepEqual(verbCalls[1], ['bootstrap', `gui/${UID}`, path.join(dir, 'local.ok.plist')], 'bootstrap gui/<uid> <file>');
  assert.equal(fs.existsSync(path.join(dir, 'local.ok.plist')), true, 'on renames back');
  assert.equal(fs.existsSync(path.join(dir, 'local.ok.plist.disabled')), false);
  assert.equal(await adapter.isEnabled('local.ok'), 'on');
});

test('fence: every refusal writes nothing on disk and runs no launchd verb', async () => {
  const dir = makeDir();
  const { calls, execFile } = makeExec();
  const adapter = createForwardsAdapter({ execFile, platform: 'darwin', dir, uid: UID });
  const before = fs.readdirSync(dir).sort();

  for (const label of REFUSED) {
    for (const enabled of [false, true]) {
      const result = await adapter.set(label, enabled);
      assert.equal(result.ok, false, `${label} must be refused`);
      assert.equal(result.error, 'managed_outside_ctm');
      assert.equal(result.status, 409);
    }
  }
  assert.deepEqual(launchctlCalls(calls), [], 'a refused plist never reaches launchctl');
  assert.deepEqual(fs.readdirSync(dir).sort(), before, 'a refused plist is never renamed');

  // A label that is not an ssh forward at all is not found, and still touches nothing.
  const missing = await adapter.set('other', false);
  assert.equal(missing.status, 404);
  assert.equal(missing.error, 'forward_not_found');
  assert.deepEqual(launchctlCalls(calls), []);
});

test('fence: the adapter only ever names the bootout/bootstrap verbs', async () => {
  const dir = makeDir();
  const { calls, execFile } = makeExec();
  const adapter = createForwardsAdapter({ execFile, platform: 'darwin', dir, uid: UID });
  await adapter.set('local.ok', false);
  await adapter.set('local.ok', true);
  await adapter.set('local.r', false).catch(() => {});
  const verbs = launchctlCalls(calls).map((args) => args[0]);
  assert.ok(verbs.length > 0);
  for (const verb of verbs) assert.ok(LAUNCHCTL_VERBS.includes(verb), `${verb} is not a verb`);
});

test('non-darwin refuses without touching anything', async () => {
  const { calls, execFile } = makeExec();
  const adapter = createForwardsAdapter({ execFile, platform: 'linux', dir: os.tmpdir(), uid: UID });
  const result = await adapter.set('local.ok', false);
  assert.equal(result.status, 409);
  assert.equal(result.error, 'platform_unsupported');
  assert.deepEqual(calls, [], 'no launcher runs off darwin');
  assert.deepEqual(await adapter.list(), []);
});

test('rollback replays the forward through the same adapter (the reverse rename + bootstrap)', async () => {
  const dir = makeDir();
  const { calls, execFile } = makeExec();
  const forwards = createForwardsAdapter({ execFile, platform: 'darwin', dir, uid: UID });

  const rows = [];
  const prefs = {
    get: () => null,
    set: () => { throw new Error('ssh_forward is not a pref'); },
    recordChange(row) { const id = `c${rows.length + 1}`; rows.push({ id, ...row }); return id; },
    listChanges: () => rows.slice().reverse(),
    pendingReverts: () => [],
    markConfirmed: () => true,
    markReverted: () => true,
  };
  const buildAccessMethods = async () => ({
    schema: 1,
    methods: [{
      id: 'ssh_forward:local.ok', label: 'Forward to peer', kind: 'switch', state: 'on', reason: null,
      blockedBy: null, changeable: true, exposes: { audience: 'this_machine', sentence: 'x' },
      apply: 'live', pendingRestart: false, source: { kind: 'launchagent', where: 'LaunchAgent local.ok' },
      detail: { forwards: [{ localPort: 8080, remotePort: 80 }] }, lastChange: null,
    }],
    conflicts: [],
    changes: [],
    outboundOnly: false,
  });
  const apply = createAccessMethodsApply({
    prefs,
    writeEnvTransportConfig: () => {},
    devTunnel: null,
    relay: null,
    forwards,
    buildAccessMethods,
    now: () => 1_000_000,
    setTimer: () => 0,
    clearTimer: () => {},
  });

  const applied = await apply.apply({ socket: { localAddress: '127.0.0.1' }, headers: {} }, { method: 'ssh_forward:local.ok', enabled: false });
  assert.equal(applied.ok, true);
  assert.equal(fs.existsSync(path.join(dir, 'local.ok.plist.disabled')), true);

  const rolled = await apply.rollback(applied.changeIds[0]);
  assert.equal(rolled.ok, true);
  assert.equal(fs.existsSync(path.join(dir, 'local.ok.plist')), true, 'rollback renames back');
  const verbs = launchctlCalls(calls).map((args) => args[0]);
  assert.deepEqual(verbs, ['bootout', 'bootstrap'], 'the reverse is bootstrap; nothing else is ever run');
  assert.equal(rows[1].reverts, applied.changeIds[0]);
});
