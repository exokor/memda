'use strict';

// When _shutdownOrphanHost refuses a
// record ('foreign' / 'pid-reused') no signal was sent, so no ledger may call that host "killed";
// and a recovery successor record must carry its OWN pid start time, never the predecessor's.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createHostHealthLedger } = require('../lib/host-health-ledger');
const { createReviveUnresponsiveHost } = require('../lib/host-health-revive');
const { killHostsForCrashCap } = require('../lib/restart-outcome-truth');
const { stampHostRecordOwnership, readProcessStartTime } = require('../lib/host-registry');

for (const refusal of ['foreign', 'pid-reused']) {
  test(`crash cap: a '${refusal}' refusal is removed but never ledgered or returned as killed`, async () => {
    const killedLedger = [];
    const removed = [];
    const killed = await killHostsForCrashCap({
      records: [{ hostId: 'pool-9', pid: 9 }],
      rollup: { recordHostKilled: (id, why) => killedLedger.push([id, why]) },
      isAlive: () => true,
      shutdownHost: async () => refusal,
      removeRecord: async (r) => { removed.push(r.hostId); },
      errorSink: { report: () => {} },
    });
    assert.deepEqual(killed, []);
    assert.deepEqual(killedLedger, []);
    assert.deepEqual(removed, ['pool-9']);
  });

  test(`host-health revive: a '${refusal}' refusal returns the refusal, logs it, and still forgets the host`, async () => {
    const logs = [];
    const diagnostics = [];
    const hostHealth = createHostHealthLedger();
    const forgotten = [];
    const realForget = hostHealth.forgetHost.bind(hostHealth);
    hostHealth.forgetHost = (id) => { forgotten.push(id); return realForget(id); };
    const revive = createReviveUnresponsiveHost({
      hostHealth,
      hostRecordForId: () => ({ hostId: 'pool-7', kind: 'pool', pid: 7, socketPath: '/tmp/x', sessionIds: ['s1'] }),
      readHostCrashes: async () => [],
      recordHostCrash: async () => {},
      isCrashCapTripped: () => false,
      shutdownHost: async () => refusal,
      recordSessionDiagnostic: (sid, event) => diagnostics.push({ sid, event }),
      log: (m) => logs.push(m),
      now: () => 0,
    });
    assert.equal(await revive('pool-7', { misses: 2 }), refusal);
    assert.ok(logs.some((l) => l.includes(`verdict=unresponsive-refused(${refusal})`)), logs.join('\n'));
    assert.deepEqual(forgotten, ['pool-7']);
    assert.deepEqual(diagnostics, [{ sid: 's1', event: 'host-unresponsive-refused' }]);
  });
}

test('crash cap: a real shutdown is still ledgered and returned as killed (control)', async () => {
  const killedLedger = [];
  const killed = await killHostsForCrashCap({
    records: [{ hostId: 'pool-8', pid: 8 }],
    rollup: { recordHostKilled: (id, why) => killedLedger.push([id, why]) },
    isAlive: () => true,
    shutdownHost: async () => true,
    removeRecord: async () => {},
    errorSink: { report: () => {} },
  });
  assert.equal(killed.length, 1);
  assert.deepEqual(killedLedger, [['pool-8', 'crash-cap']]);
});

test('recovery successor restamp: the predecessor pidStartedAt is replaced by the successor pid own start time', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'succ-stamp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const inherited = { hostId: `pool-${process.pid}`, pid: process.pid, pidStartedAt: 'Mon Jan  1 00:00:00 2001', dataDir: '/elsewhere' };
  // The exact call lib/recovery-host-upgrade.js makes before writeHostRecord.
  const stamped = await stampHostRecordOwnership(dir, { ...inherited, pidStartedAt: undefined });
  const live = await readProcessStartTime(process.pid);
  assert.ok(live, 'ps must report this process start time');
  assert.equal(stamped.pidStartedAt, live);
  assert.notEqual(stamped.pidStartedAt, inherited.pidStartedAt);
  assert.equal(stamped.dataDir, fs.realpathSync(dir));
});

test('recovery-host-upgrade writes the successor through stampHostRecordOwnership', () => {
  const src = fs.readFileSync(path.join(__dirname, '../lib/recovery-host-upgrade.js'), 'utf8');
  assert.match(src, /writeHostRecord\(dataDir, await stampHostRecordOwnership\(dataDir, \{ \.\.\.handoff\.record, pidStartedAt: undefined \}\)\)/);
});
