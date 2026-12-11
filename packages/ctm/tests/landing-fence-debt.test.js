'use strict';
// The OPEN
// main-red ledger reader — the fence's second provenance source.
//
// The record shape is the writer's (`queue/parts/02-main-red.js#recordMainRed`), asserted here from the
// real fields: `{ contract, file, base, firstSeen, lastSeen, count, by }`, where `file` is an identity
// key (`kind\0phase\0key`) and `base` is the commit the red was observed at (nullable).
//
//   * only records whose `base` is V or an ANCESTOR of V count;
//   * a record in `main-red-closed/` is PAID debt and never counts (closing MOVES it out of
//     `main-red/`);
//   * a MALFORMED ledger is "no debt KNOWN" (`null`), never an empty map — the `null !== []` rule
//     `newIdentities` already follows;
//   * a missing `main-red/` directory is a genuinely empty ledger (nothing has ever been recorded red).
//
// Tier: unit. The pure half takes its ancestry probe injected; the fs half runs against a scratch
// repository (nothing under this tree is written) through the shared git fixture.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openDebtFromRecords, readOpenDebt } = require('../lib/landing/fence-debt');
const { makeRepoTracker } = require('./helpers/git-repo-fixture');
// The layout name comes from the tree's own resolver, never from a literal: the tools -> memda-oss
// export moves this project to `packages/ctm/` (tools/layout-literal-lint.js). It is DATA here (an
// identity key), not a path this file reads.
const { projectDirs } = require('../../../tools/lib-repo-layout');

const tracker = makeRepoTracker();
after(async () => {
  await tracker.cleanup();
});

// The CTM project directory as THIS tree spells it (derived from the layout table, so it differs
// between this checkout and the OSS export).
const CTM_DIR = projectDirs().ctm;
const V = 'b'.repeat(40);
const A = 'a'.repeat(40);
const DESCENDANT = 'c'.repeat(40);
// `kind\0phase\0key` as `identityKey` mints it: the NUL pair is literal, the key is the project's.
const TEST_KEY = `test\u0000\u0000${CTM_DIR}/tests/other.test.js`;

// A record as `recordMainRed` writes it, with only the two fields this reader reads.
function record(file, base, extra = {}) {
  return { contract: 1, file, base, firstSeen: '2026-11-14T00:00:00.000Z', lastSeen: '2026-11-14T00:00:00.000Z', count: 1, by: ['verify-main-x'], ...extra };
}

const ledgerDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fence-debt-'));
const dirs = [];
function scratchDir() {
  const dir = ledgerDir();
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

// A three-commit chain reused by both fs describes: A (root) -> V -> DESCENDANT (a tip that FAILED, so
// origin never published it).
function chain() {
  const repo = tracker.make();
  const root = repo.sha;
  fs.writeFileSync(path.join(repo.dir, 'second.txt'), 'second\n');
  repo.git('add', 'second.txt');
  repo.git('commit', '-q', '-m', 'V');
  const v = repo.git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(repo.dir, 'third.txt'), 'third\n');
  repo.git('add', 'third.txt');
  repo.git('commit', '-q', '-m', 'future');
  const future = repo.git('rev-parse', 'HEAD').trim();
  return { repo, root, v, future };
}

describe('openDebtFromRecords (pure, ancestry injected)', () => {
  test('a record based AT V counts without consulting the probe', () => {
    let calls = 0;
    const debt = openDebtFromRecords([record(TEST_KEY, V)], { atOrBefore: V, isAncestor: () => { calls += 1; return false; } });
    assert.equal(debt.size, 1);
    assert.ok(debt.has(TEST_KEY));
    assert.equal(calls, 0, 'base === V is its own ancestor: the probe is not needed');
  });

  test('a record whose base the probe proves an ANCESTOR counts; a descendant does not', () => {
    const ancestor = record('test\u0000\u0000a.test.js', A);
    const descendant = record('test\u0000\u0000c.test.js', DESCENDANT);
    const probe = (base, descendantSha) => base === A && descendantSha === V;
    const debt = openDebtFromRecords([ancestor, descendant], { atOrBefore: V, isAncestor: probe });
    assert.deepEqual([...debt.keys()], ['test\u0000\u0000a.test.js']);
    assert.equal(debt.get('test\u0000\u0000a.test.js').base, A);
  });

  test('a null / missing base is never debt (the probe is not even asked)', () => {
    let calls = 0;
    const probe = () => { calls += 1; return true; };
    const debt = openDebtFromRecords([record('test\u0000\u0000n.test.js', null), { file: 'test\u0000\u0000m.test.js' }], { atOrBefore: V, isAncestor: probe });
    assert.equal(debt.size, 0);
    assert.equal(calls, 0);
  });

  test('records with no identity key are skipped', () => {
    const debt = openDebtFromRecords([record('', V), null, 'nonsense'], { atOrBefore: V });
    assert.equal(debt.size, 0);
  });

  test('a throwing probe proves no ancestry and never propagates', () => {
    const debt = openDebtFromRecords([record(TEST_KEY, A)], { atOrBefore: V, isAncestor: () => { throw new Error('bad object'); } });
    assert.equal(debt.size, 0);
  });

  test('with no probe injected only an exact V base counts (conservative)', () => {
    const debt = openDebtFromRecords([record(TEST_KEY, A), record('test\u0000\u0000v.test.js', V)], { atOrBefore: V });
    assert.deepEqual([...debt.keys()], ['test\u0000\u0000v.test.js']);
  });

  test('no atOrBefore and a non-array records list are "not measured" (null)', () => {
    assert.equal(openDebtFromRecords([record(TEST_KEY, V)], {}), null);
    assert.equal(openDebtFromRecords([record(TEST_KEY, V)], { atOrBefore: null }), null);
    assert.equal(openDebtFromRecords(null, { atOrBefore: V }), null);
  });
});

describe('readOpenDebt (filesystem + git ancestry)', () => {
  test('a missing main-red/ directory is an EMPTY ledger, not an error', async () => {
    const root = scratchDir();
    const { repo } = chain();
    const debt = await readOpenDebt(root, repo.dir, { atOrBefore: repo.git('rev-parse', 'HEAD').trim() });
    assert.ok(debt instanceof Map);
    assert.equal(debt.size, 0);
  });

  test('only base <= V counts, and main-red-closed/ never counts', async () => {
    const { repo, root: commitA, v, future } = chain();
    const root = scratchDir();
    const open = path.join(root, 'main-red');
    const closed = path.join(root, 'main-red-closed');
    fs.mkdirSync(open, { recursive: true });
    fs.mkdirSync(closed, { recursive: true });
    const atV = record('test\u0000\u0000at-v.test.js', v);
    const beforeV = record('test\u0000\u0000before-v.test.js', commitA);
    const afterV = record('test\u0000\u0000after-v.test.js', future);
    const noBase = record('test\u0000\u0000no-base.test.js', null);
    const paid = record('test\u0000\u0000paid.test.js', commitA, { closedAt: '2026-11-15T00:00:00.000Z', closedBy: 'verify-main-y', evidence: '[test-gate] PASS' });
    fs.writeFileSync(path.join(open, 'at-v.json'), JSON.stringify(atV));
    fs.writeFileSync(path.join(open, 'before-v.json'), JSON.stringify(beforeV));
    fs.writeFileSync(path.join(open, 'after-v.json'), JSON.stringify(afterV));
    fs.writeFileSync(path.join(open, 'no-base.json'), JSON.stringify(noBase));
    // The SAME filename the open record would have used, in the CLOSED directory: paid debt.
    fs.writeFileSync(path.join(closed, 'at-v.json'), JSON.stringify({ ...atV, closedAt: 'x' }));
    fs.writeFileSync(path.join(closed, 'paid.json'), JSON.stringify(paid));

    const debt = await readOpenDebt(root, repo.dir, { atOrBefore: v });
    assert.deepEqual([...debt.keys()].sort(), ['test\u0000\u0000at-v.test.js', 'test\u0000\u0000before-v.test.js']);
    assert.equal(debt.get('test\u0000\u0000before-v.test.js').base, commitA);
  });

  test('a malformed record makes the whole ledger "not measured" (null), never an empty map', async () => {
    const { repo, v } = chain();
    const root = scratchDir();
    fs.mkdirSync(path.join(root, 'main-red'), { recursive: true });
    fs.writeFileSync(path.join(root, 'main-red', 'good.json'), JSON.stringify(record(TEST_KEY, v)));
    fs.writeFileSync(path.join(root, 'main-red', 'torn.json'), '{"file": "test\\u0000\\u0000x.test.js", "base": ');
    const debt = await readOpenDebt(root, repo.dir, { atOrBefore: v });
    assert.equal(debt, null, 'an unparseable record means "no debt KNOWN" — which holds the fence');
  });

  test('no atOrBefore (no V) is "not measured"', async () => {
    const { repo, v } = chain();
    const root = scratchDir();
    fs.mkdirSync(path.join(root, 'main-red'), { recursive: true });
    fs.writeFileSync(path.join(root, 'main-red', 'good.json'), JSON.stringify(record(TEST_KEY, v)));
    assert.equal(await readOpenDebt(root, repo.dir, { atOrBefore: null }), null);
  });
});

// ================================================================================================
// The UNBOUNDED read: the accounted source drops the at-or-before-V bound
// ================================================================================================
// The accounted rule asks a different question from the advance rule: "does an OPEN record NAME
// this identity at all?", not "was the red already served at V?". So the read skips the ancestry probe
// entirely — a record with a future base, a null base, or a base this repository cannot resolve still
// names its red. The DEFAULT (no `unbounded`) is unchanged: a bare `readOpenDebt(root, workdir)` with no
// bound is still `null` ("not measured").
describe('readOpenDebt({unbounded:true}) names every OPEN record', () => {
  test('pure: every record with a file counts, whatever its base — including a null or future base', () => {
    const records = [record('test\u0000\u0000at-v.test.js', V), record('test\u0000\u0000future.test.js', DESCENDANT), record('test\u0000\u0000no-base.test.js', null)];
    const all = openDebtFromRecords(records, { unbounded: true });
    assert.deepEqual([...all.keys()].sort(), ['test\u0000\u0000at-v.test.js', 'test\u0000\u0000future.test.js', 'test\u0000\u0000no-base.test.js']);
    // A record with no identity key, or a non-object, still names nothing.
    assert.deepEqual([...openDebtFromRecords([record('', V), null, 'nonsense'], { unbounded: true }).keys()], []);
    // A non-array records list is "not measured" even unbounded (the `null !== []` rule holds).
    assert.equal(openDebtFromRecords(null, { unbounded: true }), null);
  });

  test('fs: the unbounded read returns records the bounded read drops (future base, null base)', async () => {
    const { repo, root: commitA, v, future } = chain();
    const root = scratchDir();
    const open = path.join(root, 'main-red');
    fs.mkdirSync(open, { recursive: true });
    fs.writeFileSync(path.join(open, 'at-v.json'), JSON.stringify(record('test\u0000\u0000at-v.test.js', v)));
    fs.writeFileSync(path.join(open, 'future.json'), JSON.stringify(record('test\u0000\u0000future.test.js', future)));
    fs.writeFileSync(path.join(open, 'no-base.json'), JSON.stringify(record('test\u0000\u0000no-base.test.js', null)));
    fs.writeFileSync(path.join(open, 'before-v.json'), JSON.stringify(record('test\u0000\u0000before-v.test.js', commitA)));

    const bounded = await readOpenDebt(root, repo.dir, { atOrBefore: v });
    assert.deepEqual([...bounded.keys()].sort(), ['test\u0000\u0000at-v.test.js', 'test\u0000\u0000before-v.test.js']);
    const all = await readOpenDebt(root, repo.dir, { unbounded: true });
    assert.deepEqual([...all.keys()].sort(), ['test\u0000\u0000at-v.test.js', 'test\u0000\u0000before-v.test.js', 'test\u0000\u0000future.test.js', 'test\u0000\u0000no-base.test.js']);
  });

  test('fs: the unbounded read needs no V at all, and a missing main-red/ is still empty', async () => {
    const { repo } = chain();
    const root = scratchDir();
    fs.mkdirSync(path.join(root, 'main-red'), { recursive: true });
    fs.writeFileSync(path.join(root, 'main-red', 'future.json'), JSON.stringify(record(TEST_KEY, DESCENDANT)));
    const all = await readOpenDebt(root, repo.dir, { unbounded: true });
    assert.deepEqual([...all.keys()], [TEST_KEY]);
    // A bare call (no bound, no unbounded) stays "not measured".
    assert.equal(await readOpenDebt(root, repo.dir), null);
    // A repository that never recorded a red is an EMPTY ledger, not "not measured".
    const empty = scratchDir();
    assert.equal((await readOpenDebt(empty, repo.dir, { unbounded: true })).size, 0);
  });
});
