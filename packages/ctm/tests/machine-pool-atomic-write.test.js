'use strict';

// @test-inputs: ../lib/machine-pool.js

// Moved out of tests/machine-pool.test.js (file-size cap): a failed atomic write of
// machine-pool.json must not orphan the temp file that holds the pool secret. Runs against a
// mkdtemp'd CTM_DATA_DIR this file owns (set in before(), restored in after()).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createMachinePool } = require('../lib/machine-pool');

const T0 = 1_700_000_000_000;
let tmpDir = '';
let savedDataDir;

function poolFile() {
  return path.join(tmpDir, 'machine-pool.json');
}

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-machine-pool-atomic-'));
  savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = tmpDir;
});

test.after(() => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

test('a FAILED atomic write leaves no `.machine-pool.json.<pid>.<uuid>.tmp` holding the pool secret behind', async () => {
  // The house writer is `open` -> `writeFile` -> `sync` -> `close` -> `rename` (lib/machine-pool.js
  // `_defaultWriteAtomic`). Only the rename can be made to fail deterministically here — make the
  // destination path a NON-EMPTY directory, so `rename(tmp, file)` throws (EISDIR/ENOTEMPTY) AFTER
  // the temp file already exists with the live token in it. Before the fix that file was orphaned.
  fs.rmSync(poolFile(), { recursive: true, force: true });
  fs.mkdirSync(poolFile());
  fs.writeFileSync(path.join(poolFile(), 'keep'), 'x'); // non-empty so the rename cannot replace it
  const mine = createMachinePool({ now: () => T0 });
  await assert.rejects(mine.ensurePool(), 'a write that cannot land must surface, not be swallowed');
  const leftovers = fs.readdirSync(tmpDir).filter((name) => name.includes('.tmp'));
  assert.deepEqual(leftovers, [], `no atomic temp file survives a failed write: ${JSON.stringify(leftovers)}`);
  fs.rmSync(poolFile(), { recursive: true, force: true });
});
