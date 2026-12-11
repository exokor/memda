'use strict';
// Acceptance: a recorded PASS for a tree is DURABLE.
//
// `recordVerdict` rewrites `verdicts/<tree>.json` on EVERY gate run, so a later load-shaped FAIL on the
// same tree used to delete the tree's cached PASS — the fence's only non-ref escape (`gatedTree`). A
// verifier FAIL recorded
//   {"verdict":"FAIL","jobId":"verify-main-…","reason":"gate_failed"}
// over a tree's verdict file, which may have PASSed before.
//
// The store is PURE over a scratch landing root (no git, no gate, no clock, no port): PASS/WRITE/
// READ/FAIL/READ/READ is the whole subject here, and the wiring (`runGate` -> `recordVerdict`) is the
// same call the existing suite already drives through a real sentinel gate (`tests/land-gate.test.js`).
//
//   PASS(tree) -> FAIL(tree) -> PASS(tree): `readCachedVerdict(root, tree, hash)` returns the
//          PASS record at every step after the first PASS.
//   A FAIL record is still readable where it is read today — the FAIL memo is a file of its own
//          and its counter/evidence are untouched by the sidecar (the memo suite, `land-gate.test.js`,
//          passes unchanged); `recordVerdict`'s FAIL/INCONCLUSIVE behaviour is unchanged.
//   A passFile whose gatesHash differs is not a hit.
//   A torn/unreadable sidecar is a miss, never a throw.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const gate = require('../lib/landing/gate');
const state = require('../lib/landing/state');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkTmp, cleanup, killChildren } = createWorldRegistry();

const HASH_A = 'aaaaaaaaaaaaaaaa';
const HASH_B = 'bbbbbbbbbbbbbbbb';
const TREE = 'f24bd28c0f6a1b2c3d4e5f60718293a4b5c6d7e8';

after(async () => {
  await killChildren();
  await cleanup();
});

// The record `runGate` writes, minus the shapes this file does not exercise (selection/execution).
function passEntry(extra = {}) {
  return {
    tree: TREE,
    verdict: 'PASS',
    gatesHash: HASH_A,
    at: '2026-11-12T00:00:00.000Z',
    seconds: 12.5,
    jobId: 'verify-main-1',
    logPath: '/tmp/gate.log',
    reason: null,
    ...extra,
  };
}

function failEntry(extra = {}) {
  return {
    tree: TREE,
    verdict: 'FAIL',
    gatesHash: HASH_A,
    at: '2026-11-12T01:00:00.000Z',
    seconds: 900,
    jobId: 'verify-main-2',
    logPath: '/tmp/gate.log',
    reason: 'gate_failed',
    ...extra,
  };
}

const readFile = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// ================================================================================================
// PASS, then FAIL, then PASS, and the cached PASS is never lost
// ================================================================================================

describe('a recorded PASS survives a later FAIL', () => {
  test('PASS -> FAIL -> PASS: readCachedVerdict returns the PASS record at every step after the first', () => {
    const root = mkTmp('landing-gate-durable-pass-');

    // Nothing recorded yet: no hit, and a null/absent key is never a hit.
    assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_A), null, 'nothing recorded yet');
    assert.strictEqual(gate.readCachedVerdict(root, null, HASH_A), null);
    assert.strictEqual(gate.readCachedVerdict(root, TREE, null), null);

    // (1) PASS. The sidecar is a real, second file with the record's own shape.
    gate.recordVerdict(root, passEntry());
    const first = gate.readCachedVerdict(root, TREE, HASH_A);
    assert.ok(first, 'the PASS is a hit');
    assert.strictEqual(first.verdict, 'PASS');
    assert.strictEqual(first.tree, TREE, 'the record names its tree, as the validating readers require');
    assert.strictEqual(first.gatesHash, HASH_A);
    assert.strictEqual(first.logPath, '/tmp/gate.log');
    assert.notStrictEqual(gate.passFile(root, TREE), gate.verdictFile(root, TREE), 'the PASS is a file of its own');
    const sidecar = readFile(gate.passFile(root, TREE));
    assert.strictEqual(sidecar.contract, state.CONTRACT, 'the sidecar carries the state contract');
    assert.strictEqual(sidecar.verdict, 'PASS');

    // (2) FAIL on the same tree/hash — the observed load-shaped verdict. It rewrites the verdict record
    // (that is evidence, and stays readable) but the tree's PASS must not be deleted.
    gate.recordVerdict(root, failEntry());
    assert.strictEqual(readFile(gate.verdictFile(root, TREE)).verdict, 'FAIL', 'the FAIL verdict record is still written');
    const afterFail = gate.readCachedVerdict(root, TREE, HASH_A);
    assert.ok(afterFail, 'a later FAIL does not delete the tree’s cached PASS');
    assert.strictEqual(afterFail.verdict, 'PASS');
    assert.strictEqual(afterFail.seconds, 12.5, 'and it is the PASS that ran, not the FAIL that replaced it');
    assert.strictEqual(readFile(gate.passFile(root, TREE)).verdict, 'PASS', 'the sidecar is untouched by the FAIL');

    // (3) PASS again (a clean re-gate): both readings still say PASS.
    gate.recordVerdict(root, passEntry({ jobId: 'verify-main-3', seconds: 7 }));
    const again = gate.readCachedVerdict(root, TREE, HASH_A);
    assert.ok(again);
    assert.strictEqual(again.verdict, 'PASS');
    assert.strictEqual(again.jobId, 'verify-main-3', 'the newest PASS is the one replayed');
  });

  test('an INCONCLUSIVE (verdict null) record deletes nothing either — the PASS sidecar is never written by a non-PASS', () => {
    const root = mkTmp('landing-gate-durable-pass-');

    // A non-PASS run with no earlier PASS writes no sidecar at all…
    gate.recordVerdict(root, failEntry());
    assert.strictEqual(fs.existsSync(gate.passFile(root, TREE)), false, 'only a PASS writes the sidecar');
    assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_A), null);

    // …and an INCONCLUSIVE record (verdict null, the shape `runGate` writes for `gate_stopped`) is a
    // miss, not a throw, and does not create one afterwards.
    gate.recordVerdict(root, { tree: TREE, verdict: null, gatesHash: HASH_A, at: 'now', reason: 'gate_stopped' });
    assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_A), null, 'null is not a PASS');
    assert.strictEqual(fs.existsSync(gate.passFile(root, TREE)), false, 'still no sidecar');

    // A PASS after all of that is a hit, and a later FAIL still cannot take it away.
    gate.recordVerdict(root, passEntry());
    gate.recordVerdict(root, { tree: TREE, verdict: null, gatesHash: HASH_A, at: 'now', reason: 'gate_stopped' });
    assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_A).verdict, 'PASS');
  });
});

// ================================================================================================
// The FAIL memo keeps its own file and its own counter
// ================================================================================================

describe('the FAIL memo is unaffected by the PASS sidecar', () => {
  test('a PASS sidecar is never a FAIL memo, and the memo counter still rides its own file', () => {
    const root = mkTmp('landing-gate-durable-pass-');
    gate.recordVerdict(root, passEntry());
    assert.notStrictEqual(gate.passFile(root, TREE), gate.failMemoFile(root, TREE));
    assert.notStrictEqual(gate.passFile(root, TREE), gate.verdictFile(root, TREE));
    assert.strictEqual(gate.readFailMemo(root, TREE, HASH_A), null, 'a PASS sidecar is not a FAIL memo');

    // The bounded FAIL still counts on the memo and keeps the deciding run's evidence — with a durable
    // PASS sidecar sitting in the same directory.
    gate.bumpFailMemo(root, TREE, HASH_A, { reason: 'lint', dirtyPaths: ['a.js'] });
    gate.recordVerdict(root, failEntry());
    const second = gate.bumpFailMemo(root, TREE, HASH_A, null);
    assert.strictEqual(second.regates, 2, 'the counter is still the memo’s, not the verdict record’s');
    assert.deepStrictEqual(gate.readFailMemo(root, TREE, HASH_A).identities, { reason: 'lint', dirtyPaths: ['a.js'] });
    assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_A).verdict, 'PASS', 'and the PASS is still a hit');
    assert.strictEqual(gate.failMemoEnabled(), true, 'default ON in source');
    assert.strictEqual(gate.FAIL_MEMO_MAX_RUNS, 2, 'unchanged');
  });
});

// ================================================================================================
// A changed gates hash invalidates the cache, sidecar included
// ================================================================================================

describe('the sidecar is bound to the gates hash', () => {
  test('a passFile whose gatesHash differs is not a hit', () => {
    const root = mkTmp('landing-gate-durable-pass-');
    gate.recordVerdict(root, passEntry({ gatesHash: HASH_A }));

    assert.ok(gate.readCachedVerdict(root, TREE, HASH_A), 'the hash it was gated under is a hit');
    assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_B), null, 'a changed gate list invalidates the cache');

    // The stale sidecar is NOT deleted (nothing deletes a PASS) — it is simply not a hit under the
    // new list, and a FAIL recorded under the new list does not resurrect it.
    assert.strictEqual(readFile(gate.passFile(root, TREE)).gatesHash, HASH_A);
    gate.recordVerdict(root, failEntry({ gatesHash: HASH_B }));
    assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_B), null, 'a FAIL under the new list is not a PASS');
    assert.ok(gate.readCachedVerdict(root, TREE, HASH_A), 'the old question’s PASS record is still readable by its own hash');

    // A PASS under the new list is its own hit, with no trace of the old one.
    gate.recordVerdict(root, passEntry({ gatesHash: HASH_B, jobId: 'verify-main-b' }));
    assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_B).jobId, 'verify-main-b');
  });

  test('a missing hash is never a hit, for either store', () => {
    const root = mkTmp('landing-gate-durable-pass-');
    gate.recordVerdict(root, passEntry());
    for (const hash of [null, undefined, '', 0]) {
      assert.strictEqual(gate.readCachedVerdict(root, TREE, hash), null, `hash ${JSON.stringify(hash)} is not a hit`);
    }
  });
});

// ================================================================================================
// "crash policy": a torn/unreadable sidecar is a miss, never a throw
// ================================================================================================

describe('a torn or unreadable sidecar is a miss, never a throw', () => {
  test('torn JSON, truncated bytes, an empty file and a directory at the sidecar path all read as "no hit"', () => {
    const root = mkTmp('landing-gate-durable-pass-');
    fs.mkdirSync(path.join(root, 'verdicts'), { recursive: true });

    // A half-written sidecar (the atomic writer makes this unreachable in practice; the reader still
    // has to survive it) must fall through to the verdict record rather than throw.
    for (const content of ['{"tree":"f24bd28c","verdict":"PAS', '', 'not json at all\n', '[]', 'null', '"PASS"']) {
      fs.writeFileSync(gate.passFile(root, TREE), content);
      assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_A), null, `torn sidecar ${JSON.stringify(content)} is a miss`);
    }

    // A good verdict record beside a torn sidecar is still reachable: the reader prefers the sidecar but
    // does not depend on it.
    gate.recordVerdict(root, passEntry({ jobId: 'verify-main-current' }));
    fs.writeFileSync(gate.passFile(root, TREE), '{"tree":');
    const raw = gate.readCachedVerdict(root, TREE, HASH_A);
    assert.ok(raw, 'the verdict record still answers');
    assert.strictEqual(raw.jobId, 'verify-main-current');

    // A directory where the sidecar file belongs (EISDIR) is also just a miss.
    fs.rmSync(gate.passFile(root, TREE));
    fs.mkdirSync(gate.passFile(root, TREE));
    assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_A).jobId, 'verify-main-current');

    // …and with nothing readable at all, the answer is null rather than an exception.
    fs.rmSync(gate.verdictFile(root, TREE));
    assert.strictEqual(gate.readCachedVerdict(root, TREE, HASH_A), null);
  });
});
