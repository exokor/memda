'use strict';

// A live host whose LOADED code differs from the files on disk now is
// predicted as a handoff, not an adopt -- the next boot adopts it as upgrade-pending and hands it off.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeRestartPreflight } = require('../lib/restart-preflight');
const { SessionHostManager } = require('../lib/session-host-manager');
const { hashClosureFiles } = require('../lib/host-closure-hash');

describe('computeRestartPreflight hostCodeDiffers', () => {
  const manager = {
    hostCompatibility: new Map([
      ['h-live', { reason: 'compatible' }],
      ['h-up', { reason: 'upgrade-pending' }],
      ['h-stale', { reason: 'compatible', staleHost: true }],
      ['h-dead', { reason: 'compatible' }],
    ]),
    hostIdForSession: (id) => ({ a1: 'h-live', a2: 'h-live', b: 'h-up', c: 'h-stale', d: 'h-dead' })[id] || null,
    hostRecordForId: () => null,
  };
  const hostRecords = [{ hostId: 'h-live', pid: 1 }, { hostId: 'h-up', pid: 2 }, { hostId: 'h-stale', pid: 3 }, { hostId: 'h-dead', pid: 999 }];
  const sessions = ['a1', 'a2', 'b', 'c', 'd'].map((id) => ({ id }));
  const run = (hostCodeDiffers) => computeRestartPreflight({
    sessions, sessionHostManager: manager, hostRecords, isProcessAlive: (pid) => pid !== 999, hostCodeDiffers,
  });
  const revive = [{ sessionId: 'c', reason: 'stale-host' }, { sessionId: 'd', reason: 'host-dead' }];

  it('code differs -> willHandoff; asked once per host, with the host record', () => {
    const calls = [];
    const p = run((hostId, record) => { calls.push([hostId, record && record.pid]); return true; });
    assert.deepEqual(p.willHandoff, ['a1', 'a2', 'b']);
    assert.deepEqual(p.willAdopt, []);
    assert.deepEqual(p.willRevive, revive);
    assert.deepEqual(calls.filter(([id]) => id === 'h-live'), [['h-live', 1]]);
  });

  it('code same -> willAdopt; upgrade-pending compat still -> willHandoff; stale/dead unchanged', () => {
    for (const p of [run(() => false), run(undefined)]) {
      assert.deepEqual(p.willAdopt, ['a1', 'a2']);
      assert.deepEqual(p.willHandoff, ['b']);
      assert.deepEqual(p.willRevive, revive);
    }
  });
});

describe('computeRestartPreflight proxy surface', () => {
  const args = { sessions: [], sessionHostManager: { hostIdForSession: () => null }, hostRecords: [] };

  it('no proxy input -> the default object; a caller-supplied one is returned by identity', () => {
  // The three arrays are the contract and are asserted byte-for-byte here as well: the proxy key is
  // an ADDITION to the preflight, never a rewrite of it.
    const bare = computeRestartPreflight(args);
    assert.deepEqual(bare.proxy, { action: 'none', pid: null, openStreams: null, closureDiffers: null });
    assert.deepEqual(Object.keys(bare).sort(), ['proxy', 'willAdopt', 'willHandoff', 'willRevive']);
    assert.deepEqual([bare.willAdopt, bare.willHandoff, bare.willRevive], [[], [], []]);
    assert.equal(computeRestartPreflight({ ...args, proxy: null }).proxy.action, 'none', 'an explicit null is the same as no input');

    const proxy = { action: 'handoff', pid: 7, openStreams: 3, closureDiffers: true };
    const supplied = computeRestartPreflight({ ...args, proxy });
    assert.equal(supplied.proxy, proxy, 'the caller keeps ownership of the object it passed');
    assert.deepEqual(
      [supplied.willAdopt, supplied.willHandoff, supplied.willRevive],
      [bare.willAdopt, bare.willHandoff, bare.willRevive],
      'the three arrays are unchanged by the proxy surface',
    );
  });
});

describe('SessionHostManager.hostCodeDiffersFromDisk', () => {
  const files = ['packages/ctm/lib/restart-preflight.js'];
  const differs = (entries, hostId) => SessionHostManager.prototype.hostCodeDiffersFromDisk.call({ hostClosures: new Map(entries) }, hostId);

  it('same hash as disk -> false; different loaded hash -> true; unknown host or file list -> false', () => {
    assert.equal(differs([['h', { closureHash: hashClosureFiles(files), closureFiles: files }]], 'h'), false);
    assert.equal(differs([['h', { closureHash: 'f'.repeat(64), closureFiles: files }]], 'h'), true);
    assert.equal(differs([], 'h'), false);
    assert.equal(differs([['h', { closureHash: 'f'.repeat(64), closureFiles: null }]], 'h'), false);
  });

  it('_recordHostClosure keeps a known file list when a later frame carries only the hash', () => {
    const self = { hostClosures: new Map() };
    const record = SessionHostManager.prototype._recordHostClosure;
    record.call(self, 'h', 'abc', files);
    record.call(self, 'h', 'def', null);
    assert.deepEqual(self.hostClosures.get('h'), { closureHash: 'def', closureFiles: files });
  });
});
