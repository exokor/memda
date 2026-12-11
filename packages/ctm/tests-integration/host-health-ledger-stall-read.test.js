'use strict';

// The ledger's
// default readStall hook (readStallFromDataDir) against a REAL stall
// file on a real tmpdir -- split out of tests/host-health-ledger.test.js
// (the tier lint classifies a real mkdtemp fixture as integration, not unit;
// every OTHER ledger behavior is pure/in-memory and stays in the unit file).

const { describe, it } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const { hostStallFilePath, ensureHostRegistryDir, hostRegistryDir, writeHostRecord } = require('../lib/host-registry');
const { readStallFromDataDir } = require('../lib/host-health-ledger');

describe('host-health-ledger readStallFromDataDir (real fs)', () => {
  it('reads hostStallFilePath(dataDir, hostId) JSON when dataDir is supplied', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-health-ledger-'));
    const dir = await ensureHostRegistryDir(dataDir);
    const stallFile = hostStallFilePath(dataDir, 'host-9');
    const stall = {
      pid: 123, role: 'session-host', stallStartAt: 1, durationMs: 40000, cpuFrac: 1,
      op: 'serialize', sessionId8: 'deadbeef', opStartedAt: 1,
    };
    fs.writeFileSync(stallFile, JSON.stringify(stall));
    const read = readStallFromDataDir(dataDir, 'host-9');
    assert.strictEqual(read.durationMs, 40000);
    assert.strictEqual(dir.endsWith('session-hosts'), true);
  });

  it('returns null for a missing stall file', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-health-ledger-'));
    assert.strictEqual(readStallFromDataDir(dataDir, 'never-wrote'), null);
  });
});

it('same-process same-clock registry publications never share a staging inode', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-registry-publication-'));
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const realWriteFile = fs.promises.writeFile.bind(fs.promises);
  let entered = 0, opened = 0, releaseOpened, releaseLongWrite;
  const bothOpened = new Promise((resolve) => { releaseOpened = resolve; });
  const longWritten = new Promise((resolve) => { releaseLongWrite = resolve; });
  const temporaryPaths = [];
  try {
    await ensureHostRegistryDir(dataDir);
    t.mock.method(fs.promises, 'writeFile', async (file, contents, options) => {
      if (!String(file).startsWith(hostRegistryDir(dataDir)) || !String(file).endsWith('.tmp')) return realWriteFile(file, contents, options);
      const ordinal = ++entered;
      temporaryPaths.push(file);
      const handle = await fs.promises.open(file, options.flag || 'w', options.mode);
      opened++;
      if (opened === 2) releaseOpened();
      try {
        await bothOpened;
        if (ordinal === 2) await longWritten;
        await handle.writeFile(contents);
        if (ordinal === 1) releaseLongWrite();
      } finally { await handle.close(); }
    });
    const long = { hostId: 'shared-predecessor', pid: 1234, kind: 'pool', sessionIds: ['long-sibling-name'], serverBootId: 'prior-boot' };
    const short = { ...long, sessionIds: ['a'] };
    const publications = await Promise.allSettled([writeHostRecord(dataDir, long), writeHostRecord(dataDir, short)]);
    const text = await fs.promises.readFile(path.join(hostRegistryDir(dataDir), 'shared-predecessor.json'), 'utf8');
    const observed = JSON.parse(text);
    assert.equal(new Set(temporaryPaths).size, 2, 'independent publishers must own independent temporary paths');
    assert.ok(publications.every((result) => result.status === 'fulfilled'), 'neither publisher may lose its temporary path to the other rename');
    assert.ok(JSON.stringify(observed) === JSON.stringify(long) || JSON.stringify(observed) === JSON.stringify(short), 'visible record is one complete snapshot, never mixed bytes');
    assert.deepEqual((await fs.promises.readdir(hostRegistryDir(dataDir))).sort(), ['shared-predecessor.json']);
  } finally {
    t.mock.restoreAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});
