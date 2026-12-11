'use strict';

// ensureDb() exists specifically to close the "initDb-order
// hazard" -- callers outside true boot entrypoints (skills, scheduler jobs,
// scripts/eval entrypoints) used to call bare `brain.initDb()` just to
// guarantee a live connection before doing real work. That is hazardous:
// initDb()'s own `if (db && currentDbPath !== dbPath) closeDb(true)` branch
// means a bare call (which defaults dbPath to DEFAULT_DB_PATH) silently
// closes and reopens the ONE shared singleton connection against a
// DIFFERENT path out from under whoever opened it first -- e.g.
// skill-planner sharing the singleton with a bundled skill's run.js that
// assumes the connection it inherited stays open at the path the daemon
// booted with.
//
// This test is the red-first proof: it demonstrates the hazard exists on
// the raw initDb() call (first block) and then proves ensureDb() -- the
// fix -- never triggers it (second block). Delete the ensureDb() function
// in brain.js (or revert it to `return initDb()` unconditionally) and the
// second block fails, naming the clobbered path.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let brain;
let dirA;
let dirB;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  brain = require('../brain.js');
  dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ensuredb-a-'));
  dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ensuredb-b-'));
});

test.after(() => {
  try { brain.closeDb(true); } catch { /* expected: may already be closed */ }
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  fs.rmSync(dirA, { recursive: true, force: true });
  fs.rmSync(dirB, { recursive: true, force: true });
});

test('hazard proof: a bare initDb() call silently reopens the singleton at a DIFFERENT path when one is already open', () => {
  const pathA = path.join(dirA, 'brain.db');
  brain.closeDb(true);
  brain.initDb(pathA);
  assert.equal(brain.getDbPath(), pathA);

  // The hazard: calling initDb() with NO argument (the pattern skill-planner,
  // bundled skills, and scripts/eval entrypoints) defaults
  // dbPath to DEFAULT_DB_PATH and silently swaps the shared connection.
  brain.initDb();
  assert.notEqual(
    brain.getDbPath(), pathA,
    'demonstrates the hazard: bare initDb() closed+reopened the singleton away from pathA',
  );
});

test('fix: ensureDb() never reopens an already-open connection at a different path', () => {
  const pathA = path.join(dirA, 'brain.db');
  brain.closeDb(true);
  brain.initDb(pathA);
  assert.equal(brain.getDbPath(), pathA);

  const handleBefore = brain.getDb();
  // Simulate a second, unrelated caller (skill-planner, a bundled skill,
  // a scheduler job) just wanting "make sure it's open" -- must be a no-op
  // when a connection already exists, regardless of path.
  const returned = brain.ensureDb();
  assert.equal(brain.getDbPath(), pathA, 'ensureDb() must not clobber an already-open path');
  assert.equal(returned, handleBefore, 'ensureDb() must return the SAME open handle, not a new one');
  assert.equal(returned, brain.getDb());
});

test('ensureDb() opens a fresh connection when none is open (initDb path)', () => {
  brain.closeDb(true);
  assert.equal(brain.isDbOpen(), false);
  const handle = brain.ensureDb();
  assert.ok(handle);
  assert.equal(brain.isDbOpen(), true);
});

test('ensureDb({ readonly: true }) opens via initReadonlyDb when none is open', () => {
  const pathA = path.join(dirA, 'brain.db');
  brain.closeDb(true);
  brain.initDb(pathA); // create the file so a readonly open has something to attach to
  brain.closeDb(true);

  const originalDbPath = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = dirA;
  try {
    const handle = brain.ensureDb({ readonly: true });
    assert.ok(handle);
    assert.equal(brain.isDbOpen(), true);
  } finally {
    if (originalDbPath === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = originalDbPath;
  }
});

test('ensureDb() is idempotent across repeated calls (no reopen churn)', () => {
  const pathB = path.join(dirB, 'brain.db');
  brain.closeDb(true);
  brain.initDb(pathB);
  const h1 = brain.ensureDb();
  const h2 = brain.ensureDb();
  const h3 = brain.ensureDb();
  assert.equal(h1, h2);
  assert.equal(h2, h3);
  assert.equal(brain.getDbPath(), pathB);
});
