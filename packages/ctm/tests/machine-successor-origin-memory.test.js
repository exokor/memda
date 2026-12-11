'use strict';

// tests/machine-successor-origin-memory.test.js — a successor re-key moves the member's REMEMBERED
// relay origins from the dead id onto the successor, so a re-minted member keeps the one off-LAN
// address the row may have lost.
//
// `rekeyMachineReferences` gains a THIRD cascade step (after the group table and the last-good catalog):
// it calls `rekeyRememberedOrigins(from, to, { dataDir })`, resolving `dataDir` exactly as step 2 does.
// A caller that names no world (no `dataDir`, no `db` path) re-keys NO store, so an unresolvable path
// never reaches a real `~/.memda` file.
//
// Tier: unit. A per-test temp data dir (`tempDataDir`, H-7 — nothing is written in-tree); no db, no
// server, no port. H-3: generic names only.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const machineSuccessor = require('../lib/machine-successor');
const memory = require('../lib/pool-uplink-origin-memory');
const { tempDataDir } = require('./helpers/lib-test-home');

// Generic fixtures only.
const OLD = 'coord-old';
const NEW = 'coord-new';
const RELAY = 'https://c.r.example.test';

test('rekeyMachineReferences moves A\'s remembered origins onto B', async (t) => {
  const dir = tempDataDir(t);
  memory.rememberOrigin(OLD, RELAY, { dataDir: dir, now: 1_000 });
  assert.deepEqual(memory.readRememberedOrigins(NEW, { dataDir: dir }), [], 'nothing remembered for B yet');

  const result = await machineSuccessor.rekeyMachineReferences({ dataDir: dir, fromId: OLD, toId: NEW });

  assert.equal(result.origins, 'rekeyed', 'the re-key reports the memory moved');
  assert.deepEqual(memory.readRememberedOrigins(NEW, { dataDir: dir }), [RELAY], 'B now holds A\'s origin');
  assert.deepEqual(memory.readRememberedOrigins(OLD, { dataDir: dir }), [], 'A no longer holds it');
});

test('the memory re-key preserves the successor\'s own origins first', async (t) => {
  const dir = tempDataDir(t);
  memory.rememberOrigin(OLD, RELAY, { dataDir: dir, now: 1_000 });
  memory.rememberOrigin(NEW, 'https://d.r.example.test', { dataDir: dir, now: 2_000 });

  await machineSuccessor.rekeyMachineReferences({ dataDir: dir, fromId: OLD, toId: NEW });

  assert.deepEqual(memory.readRememberedOrigins(NEW, { dataDir: dir }),
    ['https://d.r.example.test', RELAY], 'B\'s own entry stays first');
});

test('no world (no dataDir, no db path) re-keys no memory file (no real-home fallback)', async () => {
  const result = await machineSuccessor.rekeyMachineReferences({ fromId: OLD, toId: NEW });
  assert.equal(result.origins, 'absent', 'an unresolvable data dir moves nothing');
});

test('an id pair that is empty or equal is a no-op', async (t) => {
  const dir = tempDataDir(t);
  memory.rememberOrigin(OLD, RELAY, { dataDir: dir, now: 1_000 });
  const same = await machineSuccessor.rekeyMachineReferences({ dataDir: dir, fromId: OLD, toId: OLD });
  assert.equal(same.origins, 'absent');
  assert.deepEqual(memory.readRememberedOrigins(OLD, { dataDir: dir }), [RELAY], 'the entry is untouched');
  assert.equal(fs.existsSync(memory.filePath(dir)), true);
});
