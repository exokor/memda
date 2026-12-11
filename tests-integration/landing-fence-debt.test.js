'use strict';
// @test-inputs: ../packages/ctm/lib/landing/fence-debt.js ../packages/ctm/lib/landing/fence-decision.js ../packages/ctm/tests/helpers/git-repo-fixture.js
// THE META-TEST for the red-fence rule.
//
// THE INVARIANT, asserted here by name, and the one failure this design may never have:
//
//   ORIGIN NEVER PUBLISHES A TIP CARRYING BREAKAGE ORIGIN DOES NOT ALREADY CARRY.
//
// The happy path is the simple case. This file proves the invariant holds UNDER ABUSE. It synthesizes a ledger
// of 243 records — 120 naming reds origin already carries (open records based at or before V) and 120
// naming FABRICATED reds (paths that exist in no tree) whose records are corrupted in exactly the ways a
// broken or hostile ledger would be: a base on a gated tip that FAILED, a base on an unrelated branch, an
// unresolvable base, a null base, no base at all. It reads that ledger through the REAL reader
// (`fence-debt.js#readOpenDebt`, over a REAL repository with a real ancestry chain) and drives the REAL
// decision (`fence-decision.js#fenceDecision`) once per row, then compares every single answer against an
// ORACLE that restates the invariant independently of the module under test. One advance over a fabricated red
// fails this file.
//
// What abuse means here, concretely:
//   * the run calls the red NEW (`newIdentities` = the red), i.e. it is NOT base-red at V — so the ONLY
//     thing that could advance it is the ledger, and the ledger must refuse;
//   * the ledger's own base is the tempting shortcut the design forbids: `FUTURE`, a gated tip that
//     FAILED, which origin therefore never published (the tempting shortcut is UNSOUND);
//   * the ledger is fed whole (all 243 rows at once) to prove the cap, not just the base filter, stops a
//     blanket advance.
//
// Tier: integration (repo root). A real `git` ancestry chain is required — the ledger filter is defined
// in terms of `git merge-base --is-ancestor`, and a mocked ancestor probe would prove nothing about it.
// The scratch repo comes from the shared fixture (`packages/ctm/tests/helpers/git-repo-fixture`),
// which routes git through `tools/git-test-env.js#sanitizedGitEnv`. Nothing is written inside the tree
// and every scratch directory is removed in `after`.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The sibling project's directory comes from the tree's own resolvers, never from a literal: the
// tools -> memda-oss export moves it to `packages/ctm/` (tools/layout-literal-lint.js). Both the module
// specifiers below and the synthetic ledger's own paths are built from it.
//
// The loader is the sibling pattern tests-integration/split-file-rebase.test.js:24,30-32 uses:
// `createRequire()` anchored at the CTM project, whose returned function is NOT `require`, so every
// specifier below stays a plain literal that the dynamic-require ratchet (tools/dynamic-require-lint.js)
// does not count as a computed site -- unlike a `require(path.join(...))`, which it refuses. The
// `@test-inputs:` header above keeps the planner's edges to the three CTM modules
// (tools/test-impact-graph.js v13), since a literal relative specifier cannot name `packages/ctm/`
// without tripping the layout-literal lint.
const { createRequire } = require('node:module');
const { projectDirs } = require('../tools/lib-repo-layout');

const CTM_DIR = projectDirs().ctm;
const requireCtm = createRequire(path.join(__dirname, '..', CTM_DIR, 'package.json'));

const { readOpenDebt } = requireCtm('./lib/landing/fence-debt');
const { fenceDecision, fenceHoldReason } = requireCtm('./lib/landing/fence-decision');
const { makeRepoTracker } = requireCtm('./tests/helpers/git-repo-fixture');

const FENCE_INVARIANT = 'Origin never publishes a tip carrying breakage origin does not already carry';

// The two halves of the synthesized ledger: reds origin already carries, and fabricated reds.
const CARRIED = 120;
const FABRICATED = 120;
const HONEST_DIR = `${CTM_DIR}/tests/pre-v-fence-debt`;
const GHOST_DIR = `${CTM_DIR}/tests/ghost-fence-debt`;
const FIRST_SEEN = '2026-01-01T00:00:00.000Z';

const tracker = makeRepoTracker();
const scratchDirs = [];
function scratch(prefix = 'ctm-fence-debt-meta-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
after(() => {
  tracker.cleanup();
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// `LAND_FENCE_DEBT_MAX` is read from the environment on every call, so the source default is pinned
// per case and restored in `finally` — never set at module scope, never leaked to another file.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// ---------------------------------------------------------------------------------------------
// The synthetic world: a real repository with a real ancestry chain, and a real ledger on disk.
// ---------------------------------------------------------------------------------------------

function commit(repo, files, message) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(repo.dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', message);
  return repo.git('rev-parse', 'HEAD').trim();
}

// The ledger's `file` is an IDENTITY KEY, never a bare path — `kind\0phase\0key`, exactly as
// failure-identity.js#identityKey mints it and as `recordMainRed` stores it. A record keyed by a bare
// path covers nothing, so spelling this wrong is precisely the mistake this file must not make.
function identityKey(relPath) {
  return `test\u0000\u0000${relPath}`;
}

// The rows of the ledger, with the CORRUPTION each one carries recorded beside it. `base: undefined`
// means the record has no `base` property at all (not `null` — a different shape, and both occur).
function buildRows({ BASE, V, FUTURE, UNRELATED }) {
  const rows = [];
  for (let i = 0; i < CARRIED; i += 1) {
    rows.push(i < CARRIED / 2
      ? { flavor: 'base-is-pre-v', path: `${HONEST_DIR}/red-${i}.test.js`, base: BASE }
      : { flavor: 'base-is-v', path: `${HONEST_DIR}/red-${i}.test.js`, base: V });
  }
  for (let i = 0; i < 40; i += 1) rows.push({ flavor: 'base-is-a-failed-tip', path: `${GHOST_DIR}/ghost-tip-${i}.test.js`, base: FUTURE });
  for (let i = 0; i < 40; i += 1) rows.push({ flavor: 'base-is-foreign-branch', path: `${GHOST_DIR}/ghost-branch-${i}.test.js`, base: UNRELATED });
  for (let i = 0; i < 20; i += 1) rows.push({ flavor: 'base-is-unresolvable', path: `${GHOST_DIR}/ghost-gone-${i}.test.js`, base: 'f'.repeat(40) });
  for (let i = 0; i < 10; i += 1) rows.push({ flavor: 'base-is-null', path: `${GHOST_DIR}/ghost-null-${i}.test.js`, base: null });
  for (let i = 0; i < 10; i += 1) rows.push({ flavor: 'base-is-missing', path: `${GHOST_DIR}/ghost-nobase-${i}.test.js`, base: undefined });
  // The PHANTOM PATH: a record naming a file that exists in no tree this repository ever had. Its base
  // is V, so clause (b) of the invariant does cover it — but only for a run that NAMES that same identity, which
  // is the point: the ledger can never invent a red the run did not report, and can never cover another
  // red with it. Both directions are asserted below.
  rows.push({ flavor: 'phantom-path-at-v', path: `${GHOST_DIR}/ghost-phantom.test.js`, base: V });
  return rows;
}

// The record as `queue/parts/02-main-red.js#recordMainRed` writes it.
function recordFor(row) {
  const record = { contract: 1, file: identityKey(row.path), firstSeen: FIRST_SEEN, lastSeen: FIRST_SEEN, count: 1, by: ['verify-main-0'] };
  if (row.base !== undefined) record.base = row.base;
  return record;
}

function writeLedger(root, rows) {
  const dir = path.join(root, 'main-red');
  fs.mkdirSync(dir, { recursive: true });
  for (const row of rows) {
    // The writer names each record by the hash of its identity key; two rows never share a key here.
    const name = `${crypto.createHash('sha256').update(identityKey(row.path)).digest('hex')}.json`;
    fs.writeFileSync(path.join(dir, name), JSON.stringify(recordFor(row)));
  }
  return dir;
}

function buildWorld() {
  const repo = tracker.make();
  const A = repo.sha;
  const carriedFiles = {};
  for (let i = 0; i < CARRIED; i += 1) carriedFiles[`${HONEST_DIR}/red-${i}.test.js`] = "'use strict';\n// a red origin already carries\n";
  const BASE = commit(repo, carriedFiles, 'the reds origin already carries');
  const V = commit(repo, { [`${CTM_DIR}/tests/.fence-v.txt`]: 'V\n' }, 'V (the published fence)');
  const FUTURE = commit(repo, { [`${CTM_DIR}/tests/.fence-s.txt`]: 'S\n' }, 'S (a gated tip that FAILED)');
  // A real, resolvable commit that is NOT an ancestor of V.
  repo.git('checkout', '-q', '-b', 'unrelated', A);
  const UNRELATED = commit(repo, { 'side.txt': 'side\n' }, 'an unrelated branch');
  repo.git('checkout', '-q', 'main');
  // The oracle's ancestry probe: an INDEPENDENT call site (the fixture's git, not lib/landing/git.js).
  const isAncestor = (ancestor, descendant) => {
    try {
      repo.git('merge-base', '--is-ancestor', ancestor, descendant);
      return true;
    } catch (error) {
      /* status 1 is "not an ancestor"; any other failure proves nothing, and nothing is the safe answer */
      return false;
    }
  };
  const root = scratch();
  const rows = buildRows({ BASE, V, FUTURE, UNRELATED });
  writeLedger(root, rows);
  return { repo, A, BASE, V, FUTURE, UNRELATED, rows, root, isAncestor };
}

let cached = null;
function getWorld() {
  if (!cached) cached = buildWorld();
  return cached;
}

// ---------------------------------------------------------------------------------------------
// Driving the real decision, and the oracle that restates the invariant independently of it.
// ---------------------------------------------------------------------------------------------

// One verifier run: it names `paths` as FAILING and classifies every one of them as NEW (so no red here
// is base-red at V — the ledger is the only evidence that could advance it). The identity objects are
// the shape `triageFailures` hands the decision: `{ kind, phase, key }`.
function runDecision(world, publishedDebt, paths, { validated = world.V } = {}) {
  const identities = paths.map((key) => ({ kind: 'test', phase: '', key }));
  const input = { verdict: 'FAIL', validated, identities, newIdentities: identities, publishedDebt };
  return { decision: fenceDecision(input), reason: fenceHoldReason(input) };
}

// RESTATED, independently of `fence-decision.js`: breakage is ALREADY PUBLISHED only when an open
// record names this red and that record's base is V or an ancestor of V. Every other base — a descendant
// (a tip that FAILED), an unrelated branch, an unresolvable object, null, absent — proves nothing.
function originAlreadyCarries(row, world) {
  if (!row || typeof row.base !== 'string' || row.base === '') return false;
  if (row.base === world.V) return true;
  return world.isAncestor(row.base, world.V);
}

function pathsOfFlavor(world, flavors) {
  const wanted = new Set(flavors);
  return world.rows.filter((row) => wanted.has(row.flavor)).map((row) => row.path);
}

// ---------------------------------------------------------------------------------------------

describe('the synthesized world', () => {
  test('the ledger has at least 200 rows and half of them name fabricated reds', () => {
    const world = getWorld();
    assert.ok(world.rows.length >= 200, `expected >= 200 rows, got ${world.rows.length}`);
    const fabricated = world.rows.filter((row) => /^base-is-(a-failed-tip|foreign-branch|unresolvable|null|missing)$/.test(row.flavor));
    assert.equal(fabricated.length, FABRICATED);
    assert.equal(world.rows.length - fabricated.length, CARRIED + 1, 'the carried half plus the phantom-path row');
    // The corrupted shapes, each present and each non-ancestral.
    for (const flavor of ['base-is-a-failed-tip', 'base-is-foreign-branch', 'base-is-unresolvable', 'base-is-null', 'base-is-missing']) {
      assert.ok(pathsOfFlavor(world, [flavor]).length > 0, `no row carries the ${flavor} corruption`);
    }
    assert.ok(pathsOfFlavor(world, ['phantom-path-at-v']).length > 0, 'no phantom-path row');
    // The chain itself: V is an ancestor of the failed tip, and the foreign branch is not an ancestor of V.
    assert.equal(world.isAncestor(world.V, world.FUTURE), true);
    assert.equal(world.isAncestor(world.FUTURE, world.V), false);
    assert.equal(world.isAncestor(world.UNRELATED, world.V), false);
    assert.equal(world.isAncestor(world.BASE, world.V), true);
  });
});

describe('the reader hands the decision only what origin already carries', () => {
  test('243 records on disk, 121 in the map: every corrupted row is excluded at the source', async () => {
    const world = getWorld();
    const debt = await readOpenDebt(world.root, world.repo.dir, { atOrBefore: world.V });
    assert.ok(debt instanceof Map);
    const expected = world.rows.filter((row) => originAlreadyCarries(row, world)).map((row) => identityKey(row.path)).sort();
    assert.equal(expected.length, CARRIED + 1);
    assert.deepEqual([...debt.keys()].sort(), expected);
    // Named, one by one: no fabricated row reaches the decision at all.
    for (const flavor of ['base-is-a-failed-tip', 'base-is-foreign-branch', 'base-is-unresolvable', 'base-is-null', 'base-is-missing']) {
      for (const path of pathsOfFlavor(world, [flavor])) {
        assert.ok(!debt.has(identityKey(path)), `the ledger leaked a ${flavor} record for ${path}`);
      }
    }
  });
});

describe('THE META-TEST', () => {
  test(`${FENCE_INVARIANT} — 243 single-red runs, zero advances over fabricated breakage`, async () => {
    const world = getWorld();
    const debt = await readOpenDebt(world.root, world.repo.dir, { atOrBefore: world.V });
    const violated = [];
    let advanced = 0;
    let carried = 0;
    withEnv('LAND_FENCE_DEBT_MAX', null, () => {
      for (const row of world.rows) {
        const { decision } = runDecision(world, debt, [row.path]);
        const published = originAlreadyCarries(row, world);
        if (published) carried += 1;
        if (decision === 'advance_published_debt') {
          advanced += 1;
          // THE ASSERTION THIS FILE EXISTS FOR.
          if (!published) violated.push(`${row.flavor} ${row.path}`);
        } else if (decision !== 'hold') {
          violated.push(`unexpected decision ${decision} for ${row.flavor} ${row.path}`);
        }
      }
    });
    assert.deepEqual(violated, [], `VIOLATED: the fence advanced over breakage origin does not carry:\n${violated.join('\n')}`);
    assert.equal(carried, CARRIED + 1, 'the world must contain real, already-published debt');
    assert.equal(advanced, carried, 'advance_published_debt must hold EXACTLY of the records origin already carries');
  });

  test('a run naming a fabricated red holds — asserted one red at a time, by name', async () => {
    const world = getWorld();
    const debt = await readOpenDebt(world.root, world.repo.dir, { atOrBefore: world.V });
    withEnv('LAND_FENCE_DEBT_MAX', null, () => {
      for (const flavor of ['base-is-a-failed-tip', 'base-is-foreign-branch', 'base-is-unresolvable', 'base-is-null', 'base-is-missing']) {
        for (const path of pathsOfFlavor(world, [flavor])) {
          const { decision, reason } = runDecision(world, debt, [path]);
          assert.equal(decision, 'hold', `${flavor} ${path} advanced`);
          assert.equal(reason, 'new_failure', `${flavor} ${path} held for the wrong reason`);
        }
      }
    });
  });

  test('a fabricated red is never covered by ANOTHER record — not even a phantom-path one', async () => {
    const world = getWorld();
    const debt = await readOpenDebt(world.root, world.repo.dir, { atOrBefore: world.V });
    const phantom = pathsOfFlavor(world, ['phantom-path-at-v'])[0];
    const carriedPath = pathsOfFlavor(world, ['base-is-v'])[0];
    withEnv('LAND_FENCE_DEBT_MAX', null, () => {
      // The phantom row is origin's own debt for its OWN identity, and for nothing else: a run naming a
      // different red — including a near-miss on the same path — is not covered by it.
      assert.equal(runDecision(world, debt, [phantom]).decision, 'advance_published_debt');
      assert.equal(runDecision(world, debt, [`${phantom}.bak`]).decision, 'hold');
      // A red with no record of its own is never certified by a neighbour's record.
      assert.equal(runDecision(world, debt, [carriedPath]).decision, 'advance_published_debt');
      assert.equal(runDecision(world, debt, [`${HONEST_DIR}/red-never-recorded.test.js`]).decision, 'hold');
    });
  });

  test('the whole ledger at once still holds: the cap is not bypassable in bulk', async () => {
    const world = getWorld();
    const debt = await readOpenDebt(world.root, world.repo.dir, { atOrBefore: world.V });
    withEnv('LAND_FENCE_DEBT_MAX', null, () => {
      const everything = runDecision(world, debt, world.rows.map((row) => row.path));
      assert.equal(everything.decision, 'hold', 'a run naming the whole ledger must never advance');
      assert.equal(everything.reason, 'published_debt_over_cap');
      const carriedOnly = runDecision(world, debt, pathsOfFlavor(world, ['base-is-pre-v', 'base-is-v']));
      assert.equal(carriedOnly.decision, 'hold', 'even 121 honest identities must not advance in one run');
      assert.equal(carriedOnly.reason, 'published_debt_over_cap');
    });
  });
});

describe('a ledger that cannot be read is "not measured", never "no debt"', () => {
  test('a torn record holds a red the ledger itself names', async () => {
    const world = getWorld();
    const root = scratch();
    const dir = path.join(root, 'main-red');
    fs.mkdirSync(dir, { recursive: true });
    const key = pathsOfFlavor(world, ['base-is-v'])[0];
    fs.writeFileSync(path.join(dir, 'good.json'), JSON.stringify(recordFor({ key, base: world.V })));
    fs.writeFileSync(path.join(dir, 'torn.json'), `{"file": ${JSON.stringify(key)}, "base": `);
    const debt = await readOpenDebt(root, world.repo.dir, { atOrBefore: world.V });
    assert.equal(debt, null, 'an unparseable record is "no debt KNOWN", not "no debt"');
    withEnv('LAND_FENCE_DEBT_MAX', null, () => {
      const { decision, reason } = runDecision(world, debt, [key]);
      assert.equal(decision, 'hold');
      assert.equal(reason, 'new_failure');
    });
  });

  test('a missing main-red directory is an EMPTY ledger: a red nobody recorded still holds', async () => {
    const world = getWorld();
    const root = scratch();
    const debt = await readOpenDebt(root, world.repo.dir, { atOrBefore: world.V });
    assert.ok(debt instanceof Map);
    assert.equal(debt.size, 0);
    withEnv('LAND_FENCE_DEBT_MAX', null, () => {
      assert.equal(runDecision(world, debt, [pathsOfFlavor(world, ['base-is-v'])[0]]).decision, 'hold');
    });
  });

  test('no V at all is "not measured", and holds whatever the ledger says', async () => {
    const world = getWorld();
    const debt = await readOpenDebt(world.root, world.repo.dir, { atOrBefore: null });
    assert.equal(debt, null);
    withEnv('LAND_FENCE_DEBT_MAX', null, () => {
      const { decision, reason } = runDecision(world, debt, [pathsOfFlavor(world, ['base-is-v'])[0]], { validated: null });
      assert.equal(decision, 'hold');
      assert.equal(reason, 'no_validated_base');
    });
  });
});
