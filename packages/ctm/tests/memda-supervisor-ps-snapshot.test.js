'use strict';

// A FAILED `ps`
// snapshot must never read as "no Memda process".
//
// The incident: the full `ps -axo pid=,ppid=,command=` table is large on a busy host
// (each claude CLI carries a large inline --mcp-config), so the 1 MiB execFileText() cap made execFile
// fail with ERR_CHILD_PROCESS_STDIO_MAXBUFFER; execFileText()
// mapped that to '', parsePsWithPpid('') returned [], and getStatus()/collectManagedPids()/
// reapOrphanMemdaProcesses() all concluded "no Memda running" (an empty array is valid data,
// so their !Array.isArray(rows) failure branches never fired). A survivor of a restart held
// its port while CTM spawned replacements that each exited 98.
//
// All processOps below are injected fakes: this file never reads the real ps table and never
// signals a real process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isOwnedRow } = require('../lib/memda-kill-authority');
const { createMemdaSupervisor, psSnapshotRows, PS_SNAPSHOT_MAX_BUFFER } = require('../lib/memda-supervisor');

// A port nothing listens on, so waitForPortFree()'s connect() fails fast. Never 3456/3457.
const IDLE_PORT = 49876;

function makeConfigDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memda-ps-snapshot-${label}-`));
}

// Mirrors the harness in tests/memda-supervisor-async-pid-read.test.js (temp configDir,
// injected processOps, no real monitors).
function buildSupervisor({ configDir, listPidsWithPpid, kill, memdaPort = IDLE_PORT }) {
  return createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort,
    mcpMonitorIntervalMs: 0,
    mcpReadyTimeoutMs: 0,
    nativeDeps: {
      async check() { return { ok: true, code: 'ok', message: 'ok' }; },
      async rebuild() { return { ok: true }; },
      shouldRebuild() { return false; },
    },
    processOps: {
      pid: 1000,
      kill,
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      listPidsWithPpid,
    },
  });
}

function captureWarn(fn) {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  return Promise.resolve()
    .then(fn)
    .then(
      (value) => { console.warn = original; return { value, lines }; },
      (error) => { console.warn = original; throw error; },
    );
}

test('psSnapshotRows treats a failed or empty snapshot as null, a real table as rows', () => {
  assert.equal(
    psSnapshotRows(Object.assign(new Error('maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), '1 0 launchd\n'),
    null,
    'an execFile error (stdout may even be a partial table) must never read as a valid snapshot',
  );
  assert.equal(psSnapshotRows({ killed: true, signal: 'SIGTERM' }, ''), null, 'a timeout-shaped error is a failure');
  assert.equal(psSnapshotRows(null, ''), null, 'empty stdout is not a real ps table');
  assert.equal(psSnapshotRows(null, '   \n\n'), null, 'whitespace-only stdout parses to zero rows -> null');

  const rows = psSnapshotRows(null, '1 0 /sbin/launchd\n4242 1 Memda\n');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { pid: 1, ppid: 0, command: '/sbin/launchd' });
  assert.deepEqual(rows[1], { pid: 4242, ppid: 1, command: 'Memda' });
});

test('the ps snapshot buffer clears the old 1 MiB cap with room to spare', () => {
  assert.ok(
    PS_SNAPSHOT_MAX_BUFFER >= 16 * 1024 * 1024,
    `PS_SNAPSHOT_MAX_BUFFER ${PS_SNAPSHOT_MAX_BUFFER} must be >= 16 MiB (the retired cap was 1 MiB)`,
  );
});

test('a null snapshot -> getStatus reports ps_snapshot_failed and killAll signals nothing', async () => {
  const configDir = makeConfigDir('null-snapshot');
  const kills = [];
  const supervisor = buildSupervisor({
    configDir,
    listPidsWithPpid: async () => null,
    kill(pid, signal) { kills.push([pid, signal]); throw new Error('ESRCH'); },
  });

  const status = await supervisor.getStatus();
  assert.equal(status.running, false, 'a failed snapshot must never be reported as a running daemon');
  assert.equal(status.ps_snapshot_failed, true, 'the failed probe must be visible in the status object');

  const { lines } = await captureWarn(() => supervisor.killAll(200));
  assert.ok(
    lines.some(line => line.includes('ps snapshot failed — signalling own child only')),
    `killAll must log the ps-snapshot failure warning; got: ${JSON.stringify(lines)}`,
  );
  assert.deepEqual(kills, [], 'no pid may be signalled off a failed snapshot');
});

test('incident regression — killAll SIGTERMs the reparented Memda row (ppid 1)', async () => {
  const configDir = makeConfigDir('incident');
  const alive = new Set([4242]);
  const kills = [];
  const supervisor = buildSupervisor({
    configDir,
    listPidsWithPpid: async () => [
      { pid: 1, ppid: 0, command: '/sbin/launchd' },
      { pid: 4242, ppid: 1, command: 'Memda' },
    ],
    kill(pid, signal) {
      if (signal === 0 || signal === undefined) {
        if (!alive.has(pid)) throw new Error('ESRCH');
        return;
      }
      kills.push([pid, signal]);
      if (signal === 'SIGTERM') alive.delete(pid);
    },
  });

  await supervisor.killAll(200);
  assert.deepEqual(kills, [[4242, 'SIGTERM']], 'the orphaned Memda (ppid 1, our title) must be signalled');
});

// Orphan-parent set instead of ppid === 1.
const ownTitles = new Set(['Memda']);
const ownRow = (ppid, command = 'Memda') => ({ pid: 900, ppid, command });

test('injected orphan set {1, 2177}: subreaper-parented title match is owned, foreign ppid is not', () => {
  const orphanParents = new Set([1, 2177]);
  assert.equal(isOwnedRow(ownRow(2177), { titles: ownTitles, myPid: 50, orphanParents }), true);
  assert.equal(isOwnedRow(ownRow(1), { titles: ownTitles, myPid: 50, orphanParents }), true);
  assert.equal(isOwnedRow(ownRow(50), { titles: ownTitles, myPid: 50, orphanParents }), true);
  assert.equal(isOwnedRow(ownRow(4242), { titles: ownTitles, myPid: 50, orphanParents }), false);
  assert.equal(isOwnedRow(ownRow(2177, 'other'), { titles: ownTitles, myPid: 50, orphanParents }), false);
});

test('option omitted: ppid 1 is owned, 2177 is not (back-compat)', () => {
  assert.equal(isOwnedRow(ownRow(1), { titles: ownTitles, myPid: 50 }), true);
  assert.equal(isOwnedRow(ownRow(2177), { titles: ownTitles, myPid: 50 }), false);
  assert.equal(isOwnedRow(null, { titles: ownTitles, myPid: 50 }), false);
});

async function reapWith(orphanSet, rows) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-orphan-parents-'));
  const alive = new Set(rows.map((r) => r.pid));
  const kills = [];
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: IDLE_PORT,
    mcpMonitorIntervalMs: 0,
    mcpReadyTimeoutMs: 0,
    orphanReapGraceMs: 0,
    nativeDeps: {
      async check() { return { ok: true, code: 'ok', message: 'ok' }; },
      async rebuild() { return { ok: true }; },
      shouldRebuild() { return false; },
    },
    processOps: {
      pid: 1000,
      orphanParentPids: () => orphanSet,
      kill(pid, signal) {
        if (signal === 0 || signal === undefined) {
          if (!alive.has(pid)) throw new Error('ESRCH');
          return;
        }
        kills.push([pid, signal]);
        alive.delete(pid);
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return rows.filter((r) => alive.has(r.pid)); },
    },
  });
  await supervisor.reapOrphans('test');
  return kills;
}

const orphanRows = [
  { pid: 4242, ppid: 2177, command: 'Memda' },
  { pid: 4343, ppid: 9999, command: 'Memda' },
];

test("set {1, 2177} reaps the ppid-2177 title match and skips the foreign-ppid row", async () => {
  const kills = await reapWith(new Set([1, 2177]), orphanRows);
  assert.ok(kills.some(([pid, sig]) => pid === 4242 && sig === 'SIGTERM'), JSON.stringify(kills));
  assert.ok(!kills.some(([pid]) => pid === 4343), 'foreign ppid must not be signalled');
});

test('set {1} leaves the ppid-2177 row alone (macOS meaning)', async () => {
  const kills = await reapWith(new Set([1]), orphanRows);
  assert.deepEqual(kills, []);
});
