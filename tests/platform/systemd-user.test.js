'use strict';

// Seam test for packages/shared/platform/systemd-user.js.
//
// The seam exists so `tools/fleet-apply.js` (systemctl) and `packages/agent/bin/wedge-census.js` (journalctl)
// never spell the service-manager program: the `--user` selector, the bounded wait and the stdio shape
// are the seam's, and the caller passes only the verb part of the argv. EVERY case below injects
// `spawnSyncImpl`, so this file never launches a real `systemctl`/`journalctl` and never touches a real
// service manager.

const test = require('node:test');
const assert = require('node:assert/strict');

const { systemctlUser, journalctlUser } = require('../../packages/shared/platform/systemd-user.js');

/** A stand-in that records the call it was handed and answers `result` — no process is ever launched. */
function recorder(result = { status: 0, stdout: '', stderr: '' }) {
  const calls = [];
  const spawnSyncImpl = (cmd, args, options) => { calls.push({ cmd, args, options }); return result; };
  return { calls, spawnSyncImpl };
}

test('systemctlUser runs `systemctl --user <args>` and hands back the raw spawnSync result', () => {
  const spawn = recorder({ status: 0, stdout: 'ok\n', stderr: '' });
  const result = systemctlUser(['daemon-reload'], { spawnSyncImpl: spawn.spawnSyncImpl, timeoutMs: 1234 });

  assert.deepEqual(result, { status: 0, stdout: 'ok\n', stderr: '' }, 'the seam returns the result verbatim');
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].cmd, 'systemctl');
  assert.deepEqual(spawn.calls[0].args, ['--user', 'daemon-reload'], 'the seam owns the --user selector');
  // The one spawn shape every caller relies on: utf8 stdout/stderr, a bounded wait, and no inherited fd.
  assert.equal(spawn.calls[0].options.encoding, 'utf8');
  assert.equal(spawn.calls[0].options.timeout, 1234);
  assert.deepEqual(spawn.calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
});

test('systemctlUser passes a multi-word argv through untouched and defaults the wait to 5 s', () => {
  const spawn = recorder({ status: 0 });
  systemctlUser(['set-property', '--runtime', 'ctm.service', 'MemorySwapMax=0'], { spawnSyncImpl: spawn.spawnSyncImpl });

  assert.deepEqual(spawn.calls[0].args, ['--user', 'set-property', '--runtime', 'ctm.service', 'MemorySwapMax=0']);
  assert.equal(spawn.calls[0].options.timeout, 5000, 'the default cap is the 5 s the caller would otherwise set');
});

test('systemctlUser reports a non-zero exit and an unlaunchable manager as data, never as a throw', () => {
  const refused = recorder({ status: 1, stdout: '', stderr: 'Failed to set unit properties: No such unit' });
  const failed = systemctlUser(['set-property', '--runtime', 'ctm.service', 'MemorySwapMax=0'], {
    spawnSyncImpl: refused.spawnSyncImpl,
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /No such unit/);

  const missing = systemctlUser(['daemon-reload'], {
    spawnSyncImpl: () => ({ error: Object.assign(new Error('spawnSync systemctl ENOENT'), { code: 'ENOENT' }) }),
  });
  assert.equal(missing.status, undefined);
  assert.match(String(missing.error && missing.error.message), /ENOENT/);
});

test('journalctlUser runs `journalctl --user <args>` with the bounded journal wait and buffer', () => {
  const journal = { status: 0, stdout: 'backup_in_progress started 2026-01-01T00:00:00Z deadline 2026-01-01T00:01:00Z\n', stderr: '' };
  const spawn = recorder(journal);
  const result = journalctlUser(['-o', 'cat', '--grep', 'backup_in_progress'], { spawnSyncImpl: spawn.spawnSyncImpl });

  assert.deepEqual(result, journal, 'the seam returns the result verbatim');
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].cmd, 'journalctl', 'the seam owns the program name');
  assert.deepEqual(spawn.calls[0].args, ['--user', '-o', 'cat', '--grep', 'backup_in_progress'], 'the seam owns the --user selector');
  assert.equal(spawn.calls[0].options.encoding, 'utf8');
  // A journal grep is a read, not a control call: its own (longer) bounded wait and a bounded buffer.
  assert.equal(spawn.calls[0].options.timeout, 30000);
  assert.equal(spawn.calls[0].options.maxBuffer, 64 * 1024 * 1024);
  assert.deepEqual(spawn.calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
});

test('journalctlUser passes timeoutMs/maxBuffer through and reports a non-zero exit as data, never a throw', () => {
  const spawn = recorder({ status: 1, stdout: '', stderr: '' });
  const noMatch = journalctlUser(['-o', 'cat', '--grep', 'backup_in_progress'], {
    spawnSyncImpl: spawn.spawnSyncImpl,
    timeoutMs: 1234,
    maxBuffer: 4096,
  });
  assert.equal(spawn.calls[0].options.timeout, 1234);
  assert.equal(spawn.calls[0].options.maxBuffer, 4096);
  assert.equal(noMatch.status, 1, 'a --grep miss exits 1 and is handed back, not thrown');

  const missing = journalctlUser(['-o', 'cat'], {
    spawnSyncImpl: () => ({ error: Object.assign(new Error('spawnSync journalctl ENOENT'), { code: 'ENOENT' }) }),
  });
  assert.equal(missing.status, undefined);
  assert.match(String(missing.error && missing.error.message), /ENOENT/);
});
