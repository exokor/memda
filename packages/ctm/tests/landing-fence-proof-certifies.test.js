'use strict';
// A PASS PROOF certifies the origin portion, exactly as a local
// cached verdict does.
//
// Today `gatedTree` reads `gate.readCachedVerdict` (the tree-keyed verdict store) ONLY, so a PASS the
// author's own commit gate wrote — and that the pool link moved between boxes (`forward.acceptProofs`
// -> `proof.recordProof`, `verdicts/<tree>.<planBaseTree>.json`) — cannot certify the origin portion.
// The fleet already trusts those proofs for admission; the fence is the one reader that does
// not. The motivating case is a box whose tip's tree FAILed under load, which is exactly the tree that
// has a proof from somewhere else and no local verdict.
//
// The subject is the REAL decision on a REAL scratch repository (`mkWorld`), driven through the ONE
// public entry (`mergeFirst.fenceTip`) — never a private helper — so the AC is a statement about what
// a publisher sees. The proof key is computed HERE, independently, with git (`rev-list --parents`),
// never by calling the code under test.
//
//   `fenceTip` returns `{ok:true, mode:'gated'}` for a sha whose tree has a PASS proof with the
//          current `gatesHash` written by `recordProof({forwardedFrom:'other-box'})` and NO cached
//          verdict.
//   The same proof under a different `gatesHash` is refused (`unvalidated_tip`).
//   A proof record missing a valid `planBaseTree` or `tree` is not accepted and does not throw.
//   No code path writes, deletes or rewrites a proof or a ref — only reads.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mergeFirst = require('../lib/landing/merge-first');
const gate = require('../lib/landing/gate');
const proof = require('../lib/landing/proof');
const { loadTargetLandingConfig, gatesHash } = require('../lib/landing/config');

const { mkWorld, commitFile, runOk, cleanup, killChildren } = require('./helpers/landing-world')
  .createWorldRegistry();

after(async () => {
  await killChildren();
  await cleanup();
});

// Every switch is read from the environment on every call, so each case sets and restores it here
// — never at module scope. `null` means "unset", i.e. the source default (both fence switches default ON).
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// The fence's two switches, pinned to their source defaults, so a case measures the decision and not
// whatever the surrounding test process happens to export.
function withDefaults(fn) {
  return withEnv('LAND_VALIDATED_FENCE', null, () => withEnv('LAND_MERGE_FIRST', null, fn));
}

// One scratch world, already fenced at its base commit: `refs/landing/validated/main` = base, so a tip
// ahead of it is a genuine publish decision (not the prior bootstrap escape) and a refusal is a
// typed `unvalidated_tip`.
function fencedWorld() {
  const world = mkWorld();
  runOk(world.repo, ['update-ref', 'refs/landing/validated/main', world.base]);
  const config = loadTargetLandingConfig(world.repo);
  return {
    world,
    config,
    root: path.join(world.repo, '.git', 'landing'),
    hash: gatesHash(config.gates),
  };
}

// computed INDEPENDENTLY of the code under test: the (tree, planBaseTree) pair a commit's own
// commit gate proves — its tree against its FIRST parent's (`tools/pre-commit-hook.sh` passes that parent
// as `--plan-base`). This is what `forward.acceptProofs` records, so it is also the key a proof that
// arrived over the pool carries.
function proofKey(world, commit) {
  const tree = runOk(world.repo, ['rev-parse', `${commit}^{tree}`]).trim();
  const parents = runOk(world.repo, ['rev-list', '--parents', '-n', '1', commit]).trim().split(/\s+/).slice(1);
  assert.ok(parents.length, `the scratch commit ${commit.slice(0, 12)} has a parent`);
  return { tree, planBaseTree: runOk(world.repo, ['rev-parse', `${parents[0]}^{tree}`]).trim() };
}

// The record `forward.acceptProofs` writes for a proof that came from another box.
function forwardedProof(world, key, hash, extra = {}) {
  return proof.recordProof(world.root, {
    tree: key.tree,
    planBaseTree: key.planBaseTree,
    gatesHash: hash,
    verdict: 'PASS',
    source: 'commit',
    commit: null,
    seconds: 1.5,
    at: '2026-11-12T00:00:00.000Z',
    forwardedFrom: 'other-box',
    ...extra,
  });
}

function fenceFor(fenced, sha) {
  return withDefaults(() => mergeFirst.fenceTip({
    workdir: fenced.world.repo, root: fenced.root, config: fenced.config, sha,
  }));
}

// its evidence: every file under the landing root, with its bytes and its mtime — so a write, a
// rewrite or a delete is visible, not just a changed name.
function snapshotTree(dir) {
  const out = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else out.push(`${path.relative(dir, full)} ${stat.mtimeMs} ${fs.readFileSync(full, 'utf8')}`);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

// ================================================================================================
// a fleet PASS certifies the origin portion
// ================================================================================================

describe('a forwarded PASS proof certifies the tree with no cached verdict', () => {
  test('before the proof the tip is unvalidated; after recordProof({forwardedFrom}) it is gated', () => {
    const fenced = fencedWorld();
    const tip = commitFile(fenced.world.repo, 'tip.txt', 'tip\n', 'tip: add tip.txt');
    const key = proofKey(fenced.world, tip);

    // The pre-condition names: NO cached verdict for this tree on this box.
    assert.strictEqual(gate.readCachedVerdict(fenced.root, key.tree, fenced.hash), null,
      'nothing has been gated on this box, so the verdict store cannot certify the tree');
    const before = fenceFor(fenced, tip);
    assert.strictEqual(before.ok, false, 'with neither store holding a PASS the fence refuses');
    assert.strictEqual(before.code, 'unvalidated_tip');

    // The proof the author's own commit gate wrote, as the pool link moves it (forward.acceptProofs).
    forwardedProof(fenced, key, fenced.hash);
    assert.ok(proof.readProof(fenced.root, { ...key, gatesHash: fenced.hash }), 'the proof is in the store');
    assert.strictEqual(gate.readCachedVerdict(fenced.root, key.tree, fenced.hash), null,
      'and it is NOT a cached verdict — the proof store is the only evidence');

    const after = fenceFor(fenced, tip);
    assert.strictEqual(after.ok, true, 'the proof certifies the origin portion');
    assert.strictEqual(after.mode, 'gated');
    assert.strictEqual(after.sha, tip);
  });

  test('a proof against another plan base still certifies the TREE (the base is not this reader’s guess)', () => {
    const fenced = fencedWorld();
    const tip = commitFile(fenced.world.repo, 'tip.txt', 'tip\n', 'tip: add tip.txt');
    const key = proofKey(fenced.world, tip);
    // A base the reader cannot have derived from the commit: a box reading only the record's own key
    // must not have to reconstruct the commit's parent to accept the proof.
    const otherBase = 'c'.repeat(40);
    assert.notStrictEqual(otherBase, key.planBaseTree, 'the two bases are distinct object ids');
    proof.recordProof(fenced.root, {
      tree: key.tree,
      planBaseTree: otherBase,
      gatesHash: fenced.hash,
      verdict: 'PASS',
      source: 'commit',
      forwardedFrom: 'other-box',
    });
    const fence = fenceFor(fenced, tip);
    assert.strictEqual(fence.ok, true);
    assert.strictEqual(fence.mode, 'gated');
  });
});

// ================================================================================================
// the gates hash still decides (changing `gates` invalidates every proof)
// ================================================================================================

describe('a proof under another gatesHash is refused', () => {
  test('the same (tree, planBaseTree) key under a stale hash is unvalidated_tip; under the current one, gated', () => {
    const fenced = fencedWorld();
    const tip = commitFile(fenced.world.repo, 'tip.txt', 'tip\n', 'tip: add tip.txt');
    const key = proofKey(fenced.world, tip);
    const stale = 'f'.repeat(40);
    assert.notStrictEqual(stale, fenced.hash, 'the stale hash really differs from the current one');

    // Same FILE (`verdicts/<tree>.<planBaseTree>.json`), different recorded hash.
    forwardedProof(fenced, key, stale);
    const refused = fenceFor(fenced, tip);
    assert.strictEqual(refused.ok, false, 'a proof the current gate list never produced is not a proof');
    assert.strictEqual(refused.code, 'unvalidated_tip');
    assert.strictEqual(refused.validated, fenced.world.base, 'and the refusal names the fence it is behind');

    // Control: the identical record under the current hash certifies the tip (so the refusal above is
    // about the hash and nothing else).
    forwardedProof(fenced, key, fenced.hash);
    const gated = fenceFor(fenced, tip);
    assert.strictEqual(gated.ok, true);
    assert.strictEqual(gated.mode, 'gated');
  });
});

// ================================================================================================
// a malformed proof record is a miss, never a crash
// ================================================================================================

describe('a proof record missing a valid planBaseTree or tree is not accepted', () => {
  // Each case writes ONE store entry, on a world fenced at its base, and asks the fence about a tip
  // whose tree the entry names. "Not accepted" is asserted through the public decision; "does not
  // throw" is asserted by capturing the call's own result.
  function malformedCase(name, { fileName, body }) {
    test(name, () => {
      const fenced = fencedWorld();
      const tip = commitFile(fenced.world.repo, 'tip.txt', 'tip\n', 'tip: add tip.txt');
      const key = proofKey(fenced.world, tip);
      const verdicts = path.join(fenced.root, 'verdicts');
      fs.mkdirSync(verdicts, { recursive: true });
      const file = path.join(verdicts, fileName(key));
      fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body(key, fenced.hash)));

      let fence = null;
      assert.doesNotThrow(() => { fence = fenceFor(fenced, tip); }, `${name}: the fence never throws`);
      assert.strictEqual(fence.ok, false, `${name}: the entry is a miss`);
      assert.strictEqual(fence.code, 'unvalidated_tip', `${name}: refusal is the ordinary one`);
    });
  }

  // The record's own `planBaseTree` field is missing (its KEY is a valid pair — proofFile wrote it).
  malformedCase('a record with no planBaseTree field', {
    fileName: (key) => `${key.tree}.${key.planBaseTree}.json`,
    body: (key, hash) => ({ contract: 2, tree: key.tree, verdict: 'PASS', gatesHash: hash }),
  });

  // The record's own `tree` field is missing.
  malformedCase('a record with no tree field', {
    fileName: (key) => `${key.tree}.${key.planBaseTree}.json`,
    body: (key, hash) => ({ contract: 2, planBaseTree: key.planBaseTree, verdict: 'PASS', gatesHash: hash }),
  });

  // The record's `planBaseTree` is not an object id at all.
  malformedCase('a record whose planBaseTree is not an object id', {
    fileName: (key) => `${key.tree}.${key.planBaseTree}.json`,
    body: (key, hash) => ({ contract: 2, tree: key.tree, planBaseTree: 'main', verdict: 'PASS', gatesHash: hash }),
  });

  // The record's `planBaseTree` does not match the base encoded in its own file name.
  malformedCase('a record whose planBaseTree does not match its key', {
    fileName: (key) => `${key.tree}.${key.planBaseTree}.json`,
    body: (key, hash) => ({
      contract: 2, tree: key.tree, planBaseTree: 'b'.repeat(40), verdict: 'PASS', gatesHash: hash,
    }),
  });

  // A name that is not a `<tree>.<planBaseTree>.json` pair (and not the legacy verdict file either).
  malformedCase('a file name that is not a proof key', {
    fileName: (key) => `${key.tree}.main.json`,
    body: (key, hash) => ({ contract: 2, tree: key.tree, planBaseTree: key.planBaseTree, verdict: 'PASS', gatesHash: hash }),
  });

  // A torn write (the reader must never see a half-written record as a proof).
  malformedCase('a torn record', {
    fileName: (key) => `${key.tree}.${key.planBaseTree}.json`,
    body: () => '{"contract":2,"tree":"f24',
  });
});

// ================================================================================================
// the fence only reads
// ================================================================================================

describe('no proof and no ref is written, rewritten or deleted', () => {
  test('the accepting path and the refusing path both leave the store and every ref byte-identical', () => {
    const fenced = fencedWorld();
    const tip = commitFile(fenced.world.repo, 'tip.txt', 'tip\n', 'tip: add tip.txt');
    const key = proofKey(fenced.world, tip);
    forwardedProof(fenced, key, fenced.hash);
    // The second tip is committed BEFORE the snapshot, so the ref comparison below measures the fence
    // decision and not this test's own commit.
    const ungated = commitFile(fenced.world.repo, 'other.txt', 'other\n', 'other: add other.txt');

    const storeBefore = snapshotTree(fenced.root);
    const refsBefore = runOk(fenced.world.repo, ['for-each-ref', '--format=%(refname) %(objectname)']);

    const gated = fenceFor(fenced, tip);
    assert.strictEqual(gated.mode, 'gated', 'the accepting path ran');
    const refused = fenceFor(fenced, ungated);
    assert.strictEqual(refused.ok, false, 'the refusing path ran');
    assert.strictEqual(refused.code, 'unvalidated_tip');

    assert.deepStrictEqual(snapshotTree(fenced.root), storeBefore, 'the proof store is byte-identical');
    assert.strictEqual(runOk(fenced.world.repo, ['for-each-ref', '--format=%(refname) %(objectname)']), refsBefore,
      'and no ref moved');
  });

  test('a repository with no proof store is a miss, and the store is not created by asking', () => {
    const fenced = fencedWorld();
    const tip = commitFile(fenced.world.repo, 'tip.txt', 'tip\n', 'tip: add tip.txt');
    assert.strictEqual(fs.existsSync(path.join(fenced.root, 'verdicts')), false, 'nothing has been proved yet');
    const fence = fenceFor(fenced, tip);
    assert.strictEqual(fence.ok, false);
    assert.strictEqual(fence.code, 'unvalidated_tip', 'an empty proof store does not certify anything');
    assert.strictEqual(fs.existsSync(path.join(fenced.root, 'verdicts')), false, 'and it was not created by reading');
  });
});
