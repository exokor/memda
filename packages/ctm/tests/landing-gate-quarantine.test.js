'use strict';
// Acceptance:
// evidence-gated quarantine, from the landing gate's side.
//
// What the gate does with quarantine today: the runners it spawns already honour
// `tests/quarantine.json` through the shared `tools/quarantine-lib.js`, so the SKIP is not missing —
// the RECORD is. These cases pin the record and the three rules:
//
//   A quarantined identity is recorded at most ONCE per run, with its identity.
//   An expired entry stops quarantining (it is reported as expired, never as a skip).
//   No quarantine without a non-empty evidence string (the entry is REJECTED).
//
// anti-goal: nothing here auto-quarantines on a flake count — only a ledger entry can, and every
// ledger below is a scratch file in a fresh tmpdir.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gate = require('../lib/landing/gate');
const state = require('../lib/landing/state');
const landingTrain = require('../lib/landing/train');
const quarantineLib = require('../../../tools/quarantine-lib');
// The shared fixture world's sanitized-env git spawn, so this file never requires child_process itself.
const { mkTmp, initRepo, runOk } = require('./helpers/landing-world').createWorldRegistry();

const NOW = new Date('2026-11-13T12:00:00.000Z');
const FUTURE = '2027-01-01T00:00:00.000Z';
const PAST = '2026-01-01T00:00:00.000Z';

// A repo-relative evidence path, spelled without this repository's own layout name (the ledger is data,
// and a test that spells the layout literally goes red in the OSS export).
const EVIDENCE = 'tests/.deflake/known-flaky-20261112.json';

function entry(overrides = {}) {
  return {
    file: 'tests/known-flaky.test.js',
    test: 'a known-flaky case',
    evidence: EVIDENCE,
    owner: 'maintainer',
    created: '2026-11-12T00:00:00.000Z',
    expires: FUTURE,
    ...overrides,
  };
}

function mkRoot(t, prefix = 'landing-gate-quarantine-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeLedger(dir, entries) {
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  const file = path.join(dir, 'tests', 'quarantine.json');
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
  return file;
}

// `runGate` ends with the dirt check (`git status --porcelain` against the train worktree), so the
// end-to-end case below needs a train directory that IS a clean repository: the ledger is committed, so
// the gate's own status is empty and the verdict is a PASS.
function gitTrainDir(dir, entries) {
  writeLedger(dir, entries);
  initRepo(dir);
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'train']);
  return dir;
}

// --- The identity, once per run -----------------------------------------------------------

describe('the run’s quarantine record', () => {
  test('one row per distinct identity, even when the ledger names it twice', async (t) => {
    const dir = mkRoot(t);
    writeLedger(dir, [
      entry(),
      entry({ evidence: 'tests/.deflake/known-flaky-20261112b.json' }),
      entry({ file: 'tests/other.test.js' }),
    ]);
    const record = await gate.readGateQuarantine(dir, { now: NOW });
    assert.deepStrictEqual(record.errors, []);
    assert.deepStrictEqual(record.skipped.map((row) => row.identity), [
      'tests/known-flaky.test.js :: a known-flaky case',
      'tests/other.test.js :: a known-flaky case',
    ]);
    assert.strictEqual(record.skipped.length, 2, 'the repeated identity is recorded once');
    assert.strictEqual(record.expired.length, 0);
  });

  test('the run writes ONE job-log line naming each identity', () => {
    const lines = [];
    gate.writeQuarantineRecord((line) => lines.push(line), {
      ledgers: ['/w/train/tests/quarantine.json'],
      skipped: [{ identity: 'tests/a.test.js :: x' }, { identity: 'tests/b.test.js :: y' }],
      expired: [],
      errors: [],
    });
    assert.strictEqual(lines.length, 1, 'one line per run, not one per identity');
    const record = JSON.parse(lines[0].slice('[gate] quarantine: '.length));
    assert.deepStrictEqual(record.skipped.map((row) => row.identity), ['tests/a.test.js :: x', 'tests/b.test.js :: y']);
  });

  test('the recorded identity set is bounded (a ledger is repository data, and the log is not the place for it)', () => {
    const many = Array.from({ length: gate.QUARANTINE_MAX_IDENTITIES + 5 }, (_, i) => ({ identity: `tests/f${i}.test.js :: t` }));
    const lines = [];
    gate.writeQuarantineRecord((line) => lines.push(line), { ledgers: ['/w/l.json'], skipped: many, expired: [], errors: [] });
    const record = JSON.parse(lines[0].slice('[gate] quarantine: '.length));
    assert.strictEqual(record.skipped.length, gate.QUARANTINE_MAX_IDENTITIES);
    assert.strictEqual(record.skippedOmitted, 5);
  });

  test('nothing quarantined reads as nothing at all: no ledger, no line, no error', async (t) => {
    const dir = mkRoot(t);
    const record = await gate.readGateQuarantine(dir, { now: NOW });
    assert.deepStrictEqual(record.skipped, []);
    assert.deepStrictEqual(record.errors, []);
    const lines = [];
    gate.writeQuarantineRecord((line) => lines.push(line), record);
    assert.deepStrictEqual(lines, []);
  });
});

// --- Expiry stops the quarantine -----------------------------------------------------------

describe('an expired entry stops quarantining', () => {
  test('the expired entry is reported as expired and is NOT in the skip set', async (t) => {
    const dir = mkRoot(t);
    writeLedger(dir, [entry({ file: 'tests/active.test.js' }), entry({ file: 'tests/lapsed.test.js', expires: PAST })]);
    const record = await gate.readGateQuarantine(dir, { now: NOW });
    assert.deepStrictEqual(record.skipped.map((row) => row.file), ['tests/active.test.js']);
    assert.deepStrictEqual(record.expired.map((row) => row.file), ['tests/lapsed.test.js']);
  });

  test('expiry is judged against the injected clock, not the wall clock', async (t) => {
    const dir = mkRoot(t);
    writeLedger(dir, [entry({ expires: '2026-11-13T00:00:00.000Z' })]);
    assert.strictEqual((await gate.readGateQuarantine(dir, { now: new Date('2026-11-12T23:59:59.000Z') })).skipped.length, 1);
    assert.strictEqual((await gate.readGateQuarantine(dir, { now: new Date('2026-11-13T00:00:01.000Z') })).skipped.length, 0);
  });
});

// --- No evidence, no quarantine ------------------------------------------------------------

describe('no quarantine without a non-empty evidence string', () => {
  test('an entry whose evidence is absent or empty is REJECTED (nothing is quarantined)', async (t) => {
    for (const bad of [undefined, '']) {
      const dir = mkRoot(t);
      const row = entry();
      if (bad === undefined) delete row.evidence;
      else row.evidence = bad;
      writeLedger(dir, [row]);
      const record = await gate.readGateQuarantine(dir, { now: NOW });
      assert.strictEqual(record.skipped.length, 0, `evidence=${JSON.stringify(bad)} must quarantine nothing`);
      assert.strictEqual(record.errors.length, 1, 'the rejection is reported, not swallowed');
      assert.match(record.errors[0], /evidence/, 'the reason names the rejected field');
    }
  });

  test('the rejection is the shared lib’s own — one schema, not two', (t) => {
    const dir = mkRoot(t);
    const file = writeLedger(dir, [entry({ evidence: '' })]);
    assert.throws(() => quarantineLib.loadQuarantine(file, { now: NOW }), /evidence/);
  });

  test('a well-formed entry with real evidence IS quarantined (positive control)', async (t) => {
    const dir = mkRoot(t);
    writeLedger(dir, [entry()]);
    const record = await gate.readGateQuarantine(dir, { now: NOW });
    assert.deepStrictEqual(record.errors, []);
    assert.deepStrictEqual(record.skipped.map((row) => row.identity), ['tests/known-flaky.test.js :: a known-flaky case']);
  });

  test('a malformed ledger never wedges the gate: the record carries the reason and the run continues', async (t) => {
    const dir = mkRoot(t);
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', 'quarantine.json'), '{ not json');
    const record = await gate.readGateQuarantine(dir, { now: NOW });
    assert.deepStrictEqual(record.skipped, []);
    assert.strictEqual(record.errors.length, 1);
    assert.match(record.errors[0], /quarantine\.json/);
  });
});

// --- which ledgers a run reports -------------------------------------------------------------------

describe('the ledger discovery is bounded to the worktree root and one level below it', () => {
  test('a workspace tree’s per-project ledgers are all found, and an identity shared by two is recorded once', async (t) => {
    const dir = mkRoot(t);
    writeLedger(dir, [entry({ file: 'tests/root.test.js' })]);
    writeLedger(path.join(dir, 'ctm-project'), [entry(), entry({ file: 'tests/a.test.js' })]);
    writeLedger(path.join(dir, 'agent-project'), [entry()]);
    // Neither a dot-directory nor node_modules may be walked into.
    writeLedger(path.join(dir, '.git'), [entry({ file: 'tests/hidden.test.js' })]);
    writeLedger(path.join(dir, 'node_modules'), [entry({ file: 'tests/vendored.test.js' })]);

    assert.deepStrictEqual(await gate.discoverQuarantineLedgers(dir), [
      path.join(dir, 'tests', 'quarantine.json'),
      path.join(dir, 'agent-project', 'tests', 'quarantine.json'),
      path.join(dir, 'ctm-project', 'tests', 'quarantine.json'),
    ]);

    const record = await gate.readGateQuarantine(dir, { now: NOW });
    // `tests/known-flaky.test.js :: a known-flaky case` is in two ledgers; it is recorded once.
    assert.deepStrictEqual(record.skipped.map((row) => row.identity), [
      'tests/a.test.js :: a known-flaky case',
      'tests/known-flaky.test.js :: a known-flaky case',
      'tests/root.test.js :: a known-flaky case',
    ]);
    assert.strictEqual(record.skipped.find((row) => row.file === 'tests/known-flaky.test.js').ledger,
      path.join(dir, 'agent-project', 'tests', 'quarantine.json'), 'the first ledger that named it wins');
  });

  test('a tree with no ledger at either level reports an empty, error-free record', async (t) => {
    assert.deepStrictEqual(await gate.readGateQuarantine(mkRoot(t), { now: NOW }), {
      ledgers: [], skipped: [], expired: [], errors: [],
    });
  });
});

// --- the run itself --------------------------------------------------------------------------------

describe('runGate records the quarantine set for the tree it ran', () => {
  test('the gate’s job log carries the run’s quarantine line and the result carries the record', async (t) => {
    const saved = {
      runShell: landingTrain.runShell,
      addTrainWorktree: landingTrain.addTrainWorktree,
      removeTrainWorktree: landingTrain.removeTrainWorktree,
      linkCachePaths: landingTrain.linkCachePaths,
    };
    landingTrain.runShell = async () => ({ status: 0, signal: null });
    landingTrain.addTrainWorktree = () => {};
    landingTrain.removeTrainWorktree = () => ({ removed: true });
    landingTrain.linkCachePaths = () => [];
    try {
      const root = mkRoot(t);
      state.ensureDirs(root);
      const dir = gitTrainDir(path.join(root, 'train'), [entry(), entry({ file: 'tests/lapsed.test.js', expires: PAST })]);
      const logFile = path.join(root, 'logs', 'job-1.log');
      const config = { gates: [{ name: 'stub', run: 'true', timeoutSeconds: 5 }], cachePaths: [] };
      const result = await gate.runGate({
        cwd: root, dir, config, job: { id: 'job-1', tip: 'tip-1' },
        built: { train: 'train-1', base: 'base-1', tree: 'tree-1' },
        token: 'tok', root, logFile, sourceDir: root,
      });
      assert.strictEqual(result.verdict, 'PASS');
      assert.deepStrictEqual(result.quarantine.skipped.map((row) => row.identity), ['tests/known-flaky.test.js :: a known-flaky case']);
      assert.deepStrictEqual(result.quarantine.expired.map((row) => row.identity), ['tests/lapsed.test.js :: a known-flaky case']);
      const log = fs.readFileSync(logFile, 'utf8');
      assert.strictEqual(log.split('[gate] quarantine:').length - 1, 1, 'exactly one quarantine line for the run');
      assert.match(log, /tests\/known-flaky\.test\.js :: a known-flaky case/);
    } finally {
      Object.assign(landingTrain, saved);
    }
  });
});
