'use strict';

// The orphan-parent set over a fake /proc, plus one real read on this host.

const test = require('node:test');
const assert = require('node:assert/strict');

const { orphanParentPids, MAX_ANCESTRY_STEPS } = require('../orphan-parents');

// A fake /proc: { pid: { ppid, comm } }; any other path throws ENOENT like a gone process.
function fakeProc(table) {
  return (file) => {
    const m = /^\/proc\/(\d+)\/(status|comm)$/.exec(file);
    const row = m && table[m[1]];
    if (!row) { const error = new Error(`ENOENT: ${file}`); error.code = 'ENOENT'; throw error; }
    return m[2] === 'status' ? `Name:\t${row.comm}\nPPid:\t${row.ppid}\n` : `${row.comm}\n`;
  };
}

test('a systemd --user ancestor joins pid 1; other ancestors do not', () => {
  const readFileSync = fakeProc({
    500: { ppid: 400, comm: 'node' },
    400: { ppid: 2177, comm: 'bash' },
    2177: { ppid: 1, comm: 'systemd' },
  });
  assert.deepEqual([...orphanParentPids({ platform: 'linux', pid: 500, readFileSync })].sort((a, b) => a - b), [1, 2177]);
});

test('no subreaper ancestor, an unreadable /proc, and a cycle all leave exactly {1}', () => {
  const plain = fakeProc({ 500: { ppid: 400, comm: 'node' }, 400: { ppid: 1, comm: 'bash' } });
  assert.deepEqual([...orphanParentPids({ platform: 'linux', pid: 500, readFileSync: plain })], [1]);
  assert.deepEqual([...orphanParentPids({ platform: 'linux', pid: 500, readFileSync: fakeProc({}) })], [1]);
  const cycle = fakeProc({ 500: { ppid: 600, comm: 'node' }, 600: { ppid: 500, comm: 'node' } });
  assert.deepEqual([...orphanParentPids({ platform: 'linux', pid: 500, readFileSync: cycle })], [1]);
});

test('the walk is bounded', () => {
  let reads = 0;
  const endless = (file) => {
    reads += 1;
    const pid = Number(/^\/proc\/(\d+)\//.exec(file)[1]);
    return file.endsWith('/status') ? `PPid:\t${pid + 1}\n` : 'node\n';
  };
  orphanParentPids({ platform: 'linux', pid: 1000, readFileSync: endless });
  assert.ok(reads <= MAX_ANCESTRY_STEPS * 2, `reads=${reads}`);
});

test('off Linux the set is exactly {1} and /proc is never read', () => {
  const readFileSync = () => { throw new Error('must not read /proc off Linux'); };
  assert.deepEqual([...orphanParentPids({ platform: 'darwin', readFileSync })], [1]);
});

test('the real set on this host always holds pid 1', () => {
  assert.ok(orphanParentPids().has(1));
});
