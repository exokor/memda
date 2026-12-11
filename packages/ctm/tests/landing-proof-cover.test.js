'use strict';
// Acceptance: the CUMULATIVE COVER rule of the proof chain, on real scratch repositories.
//
// The acceptance case is "on a fixture built from the census classes, unproven_commits falls". The
// census report says the missing commits on a box fall into exactly two shapes that can be fixed here:
//   * a run of commits whose ONLY evidence is a cumulative proof taken against a base at or below the
//     train's base — the proof a commit gate writes when its plan base resolves to main's tip, and the
//     proof the runner records for a train that fast-forwards;
//   * and, below that proof, every ancestor it tested — the "proven descendant covers its unproven
//     ancestors" case.
// The other observed class — commits NO gate on this box ever saw (sync-process commits, plumbing
// commits, commits made on another machine) — has no proof at all, and NO rule can cover it: the case
// below asserts it stays missing, because admitting it would be the one thing the rule forbids.
//
// Nothing here spawns the gate, the suite or `bin/land.js`: a scratch repository, a proof written with
// the store's own writer, and the chain walk.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const proof = require('../lib/landing/proof');
const chainCover = require('../lib/landing/proof-chain');
const state = require('../lib/landing/state');

const { mkTmp, initRepo, runOk, commitFile, cleanup } = require('./helpers/landing-world').createWorldRegistry();

// The gates hash is opaque to the store — it only has to MATCH — so a case carries one literal and
// every proof it writes uses it.
const GATES = 'proof-cover-test-gates';

after(async () => {
  await cleanup();
});

// The switch is read per call, so a case sets it for its own duration and restores it itself.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

afterEach(() => {
  delete process.env.LAND_PROOF_COVER;
});

// A world with the shape the census describes: `main` advanced PAST the branch point, and a feature
// branch carries several commits that were never gated on this box. `main` is left checked out.
function worldWithBranch(prefix, commits) {
  const repo = mkTmp(prefix);
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'c0']);
  const base = runOk(repo, ['rev-parse', 'HEAD']).trim();
  // main moves on: the branch's plan base (c0) is now strictly BELOW main's tip.
  const mainTip = commitFile(repo, 'main.txt', 'main\n', 'main moves on');
  runOk(repo, ['checkout', '-q', '-b', 'feature', base]);
  const oids = commits.map((name, index) => commitFile(repo, `f${index}.txt`, `${index}\n`, name));
  runOk(repo, ['checkout', '-q', 'main']);
  return { repo, root: state.landingDir(repo), base, mainTip, tip: oids[oids.length - 1], oids };
}

function treeOf(repo, commit) {
  return runOk(repo, ['rev-parse', `${commit}^{tree}`]).trim();
}

// The store's own writer, so a case can never write a proof shape the reader would reject.
function record(repo, root, { tree, planBaseTree, gatesHash = GATES, commit = null }) {
  proof.recordProof(root, { tree, planBaseTree, gatesHash, verdict: 'PASS', source: 'train', commit, seconds: 1, at: new Date().toISOString() });
}

describe('a proof at or below the base covers the unproven ancestors below it', () => {
  test('a cumulative proof at main\'s OLD tip admits the run of commits under it', () => {
    const world = worldWithBranch('cover-', ['c1', 'c2']);
    const tree = treeOf(world.repo, world.tip);
    // BEFORE the fix: every commit in base..tip is called unproven (no per-commit proof exists).
    const before = proof.proofChain(world.repo, world.root, { base: world.mainTip, tip: world.tip, gatesHash: GATES });
    assert.strictEqual(before.ok, false, 'the old rule refuses a chain with no per-commit proof');
    assert.deepStrictEqual(before.missing, [world.oids[1], world.oids[0]], 'newest first, both commits');

    // The cumulative proof: the tip's tree, measured from the branch point — a base strictly BELOW the
    // train's base. This is the pair a commit gate writes when `--plan-base` resolves to main's tip,
    // and the one the runner records for a train that fast-forwards.
    record(world.repo, world.root, { tree, planBaseTree: treeOf(world.repo, world.base), commit: world.tip });

    withEnv('LAND_PROOF_COVER', null, () => {
      const after = proof.proofChain(world.repo, world.root, { base: world.mainTip, tip: world.tip, gatesHash: GATES });
      assert.strictEqual(after.ok, true, 'the covered run is admitted as proven');
      assert.deepStrictEqual(after.missing, []);
      assert.strictEqual(after.checked, 2, 'the walk still reports the whole range it looked at');
      assert.strictEqual(after.via, 'commits', 'a covered chain is the same chain proof — never a second kind');
    });
  });

  test('golden: with the switch off the chain is byte-identical to the pre-change answer', () => {
    const world = worldWithBranch('cover-off-', ['c1', 'c2']);
    record(world.repo, world.root, { tree: treeOf(world.repo, world.tip), planBaseTree: treeOf(world.repo, world.base), commit: world.tip });
    withEnv('LAND_PROOF_COVER', '0', () => {
      const off = proof.proofChain(world.repo, world.root, { base: world.mainTip, tip: world.tip, gatesHash: GATES });
      assert.strictEqual(off.ok, false);
      assert.deepStrictEqual(off.missing, [world.oids[1], world.oids[0]]);
    });
    withEnv('LAND_PROOF_COVER', '0', () => {
      assert.strictEqual(chainCover.coverEnabled(), false, 'the switch is read per call');
    });
    withEnv('LAND_PROOF_COVER', null, () => {
      assert.strictEqual(chainCover.coverEnabled(), true, 'and it is ON in source (`!== \'0\'`)');
    });
  });

  test('only the commits BELOW a covered commit are released — the walk is newest-first', () => {
    const world = worldWithBranch('cover-above-', ['c1', 'c2', 'c3']);
    // The proof covers c2 (and therefore c1); c3 — above it — has nothing.
    record(world.repo, world.root, { tree: treeOf(world.repo, world.oids[1]), planBaseTree: treeOf(world.repo, world.base), commit: world.oids[1] });
    withEnv('LAND_PROOF_COVER', null, () => {
      const chain = proof.proofChain(world.repo, world.root, { base: world.mainTip, tip: world.tip, gatesHash: GATES });
      assert.strictEqual(chain.ok, false, 'a commit above the covered one is still missing');
      assert.deepStrictEqual(chain.missing, [world.oids[2]], 'exactly the newest commit, and nothing below it');
    });
  });

  test('a proof against a tree at or above the base, or from another branch, covers nothing', () => {
    const world = worldWithBranch('cover-outside-', ['c1', 'c2']);
    // A commit that is NOT an ancestor of the train's base: an unrelated line, exactly the shape a
    // proof from another box's branch would have.
    runOk(world.repo, ['checkout', '-q', '-b', 'other', world.base]);
    const other = commitFile(world.repo, 'other.txt', 'other\n', 'other line');
    runOk(world.repo, ['checkout', '-q', 'main']);
    record(world.repo, world.root, { tree: treeOf(world.repo, world.tip), planBaseTree: treeOf(world.repo, other), commit: world.tip });
    withEnv('LAND_PROOF_COVER', null, () => {
      const chain = proof.proofChain(world.repo, world.root, { base: world.mainTip, tip: world.tip, gatesHash: GATES });
      assert.strictEqual(chain.ok, false, 'a plan base outside the base\'s ancestry is not a cumulative proof');
      assert.deepStrictEqual(chain.missing, [world.oids[1], world.oids[0]]);
    });
  });

  test('a proof recorded under another gates hash covers nothing', () => {
    const world = worldWithBranch('cover-gates-', ['c1', 'c2']);
    record(world.repo, world.root, { tree: treeOf(world.repo, world.tip), planBaseTree: treeOf(world.repo, world.base), gatesHash: 'a-different-gates-hash', commit: world.tip });
    withEnv('LAND_PROOF_COVER', null, () => {
      const chain = proof.proofChain(world.repo, world.root, { base: world.mainTip, tip: world.tip, gatesHash: GATES });
      assert.strictEqual(chain.ok, false, 'changing gates invalidates every proof — the cover rule included');
    });
  });

  test('the census\'s dominant class — commits no gate on this box ever saw — stays missing', () => {
    const world = worldWithBranch('cover-ungated-', ['c1', 'c2']);
    withEnv('LAND_PROOF_COVER', null, () => {
      const chain = proof.proofChain(world.repo, world.root, { base: world.mainTip, tip: world.tip, gatesHash: GATES });
      assert.strictEqual(chain.ok, false, 'no proof, no cover: the rule never invents a plan base');
      assert.deepStrictEqual(chain.missing, [world.oids[1], world.oids[0]]);
    });
    // An empty store is not a licence either: the walk refuses every commit and reports them all.
    assert.deepStrictEqual(chainCover.baseTrees(world.repo, world.mainTip).length > 0, true, 'the base ancestry is readable');
    assert.strictEqual(proof.treeHasProof(world.root, { tree: treeOf(world.repo, world.tip), gatesHash: GATES }), null);
  });

  test('the merge-of-main case is unchanged: the per-commit parent rule still admits it', () => {
    const repo = mkTmp('cover-merge-');
    initRepo(repo);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
    runOk(repo, ['add', '-A']);
    runOk(repo, ['commit', '-qm', 'c0']);
    const base = runOk(repo, ['rev-parse', 'HEAD']).trim();
    const mainTip = commitFile(repo, 'main.txt', 'main\n', 'main moves on');
    runOk(repo, ['checkout', '-q', '-b', 'feature', base]);
    const c1 = commitFile(repo, 'f1.txt', '1\n', 'c1');
    runOk(repo, ['merge', '-q', '--no-ff', '-m', 'merge main', mainTip]);
    const merge = runOk(repo, ['rev-parse', 'HEAD']).trim();
    runOk(repo, ['checkout', '-q', 'main']);
    const root = state.landingDir(repo);
    // c1's own commit gate: plan base = HEAD (c0), its first parent — the ordinary delta proof.
    record(repo, root, { tree: treeOf(repo, c1), planBaseTree: treeOf(repo, base), commit: c1 });
    // And the author's merge-of-main gate: plan base = MERGE_HEAD (main's tip), which IS an ancestor of
    // the train's base — the case `commitProven`'s second-parent branch has always accepted.
    record(repo, root, { tree: treeOf(repo, merge), planBaseTree: treeOf(repo, mainTip), commit: merge });
    withEnv('LAND_PROOF_COVER', '0', () => {
      const chain = proof.proofChain(repo, root, { base: mainTip, tip: merge, gatesHash: GATES });
      assert.strictEqual(chain.ok, true, 'the earlier rule already covers a merge of main — the cover rule adds nothing here');
    });
  });
});

describe('the primitives', () => {
  test('baseTrees walks the base\'s ancestry, newest first, once', () => {
    const world = worldWithBranch('trees-', ['c1']);
    const trees = chainCover.baseTrees(world.repo, world.mainTip);
    assert.strictEqual(trees[0], treeOf(world.repo, world.mainTip), 'the base itself is in the set');
    assert.ok(trees.includes(treeOf(world.repo, world.base)), 'and so is every ancestor');
    assert.ok(!trees.includes(treeOf(world.repo, world.tip)), 'a commit off the base is not');
    assert.strictEqual(new Set(trees).size, trees.length, 'no tree is listed twice');
  });

  test('baseTrees of an unreadable base is empty, never a throw', () => {
    const world = worldWithBranch('trees-bad-', ['c1']);
    assert.deepStrictEqual(chainCover.baseTrees(world.repo, 'no-such-rev'), []);
    assert.deepStrictEqual(chainCover.baseTrees(world.repo, ''), []);
  });

  test('coveredByBase needs a gates hash, a commit, a candidate tree and the store', () => {
    const world = worldWithBranch('covered-args-', ['c1']);
    const trees = chainCover.baseTrees(world.repo, world.mainTip);
    const store = { readProof: proof.readProof, treeOf: proof.treeOf, proofNames: proof.proofNames };
    assert.strictEqual(chainCover.coveredByBase(world.repo, world.root, { commit: world.tip, trees, gatesHash: '', store }), false);
    assert.strictEqual(chainCover.coveredByBase(world.repo, world.root, { commit: world.tip, trees: [], gatesHash: GATES, store }), false);
    assert.strictEqual(chainCover.coveredByBase(world.repo, world.root, { commit: 'no-such-rev', trees, gatesHash: GATES, store }), false);
    assert.strictEqual(chainCover.coveredByBase(world.repo, world.root, { commit: world.tip, trees, gatesHash: GATES }), false, 'no store, no answer');
  });

  test('the dependency is one-way: proof.js requires proof-chain.js, never the reverse', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'landing', 'proof-chain.js'), 'utf8');
    assert.ok(!/require\(['"]\.\/proof['"]\)/.test(source), 'proof-chain.js must not require proof.js back');
    assert.match(source, /require\(['"]\.\/git['"]\)/, 'and it works from the git plumbing it is handed');
  });
});
