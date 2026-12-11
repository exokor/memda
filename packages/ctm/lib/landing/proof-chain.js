'use strict';
// The CUMULATIVE COVER rule for the proof chain — a proven commit whose proof was taken against a plan
// base AT OR BELOW the train's base covers itself AND every unproven ancestor below it, which is what
// "a proven descendant covers its unproven ancestors" means for a chain walked newest-first.
//
// Why it is safe, in one paragraph. `commitProven` (lib/landing/proof.js) accepts a proof only when
// the plan base it names is one of the commit's own PARENTS — the (tree(c), tree(parent(c))) pair a
// normal commit gate writes. But the commit gate does not always use a parent as its plan base:
// `tools/pre-commit-hook.sh` passes `--plan-base "$PLAN_BASE_OID"`, and `tools/privacy/commit-base.js`
// resolves that oid to the newest of {HEAD, every MERGE_HEAD} that is an ancestor of the landing
// target (`landingTarget`, normally `main`). Two consequences:
//   * when it resolves (a merge of main into the branch, or a first commit made directly on main's
//     tip) the proof a commit gate writes is (tree(c), tree(q)) with q an ancestor of main — the gate
//     tested the CUMULATIVE diff q..c, not only c's own delta;
//   * the store keeps the plan base as a TREE only (`proofFile`: `verdicts/<tree>.<planBaseTree>.json`),
//     with no plan-base commit oid, so "is this plan base at or below the train's base?" has to be
//     answered from the repository: the plan base tree must occur among the trees of the commits at
//     or below the train's base.
//
// Soundness. The store is keyed by content: a proof for (tree(c), X) states "the gate ran over the
// snapshot whose tree is tree(c), measured from a state whose tree is X, and returned PASS". If X is
// the tree of a commit q that is an ancestor-or-equal of the train's base B, then the tested delta
// X -> tree(c) contains every commit of the train up to c (c is a first-parent descendant of B, so
// its state already carries everything main had at B), and the only bytes main gains by advancing to
// c are inside that tested delta. That is at least as strong as the per-commit delta rule the chain
// already accepts, and it is exactly the property this asks for: EVERY byte that reaches main was
// gated. The rule never invents a plan base — a commit gated nowhere stays missing, and only the
// commits BELOW a covered one are ever released (the walk above it still proves them one by one).
//
// What it is NOT. It does not make a merge commit whose tree equals the merge of two proven trees
// "proven by construction": no such rule exists in this codebase (a merge's own gate is an ordinary
// plan-base proof, and it is accepted only through the parent/cover rules above), and this module
// forbids inventing one without a test that proves the guarantee. It also cannot cover a commit that
// was NEVER gated on this box in the first place (a commit made by a sync process, by plumbing, or on
// another machine writes no proof here at all) — a census names that class
// explicitly, and the fix for it is a gate, not a wider rule.
//
// This module depends on NOTHING in the proof store: `proof.js` requires IT and hands it the store's
// own readers (`readProof`, `treeOf`, `proofNames`) through the `store` argument, so the dependency
// graph stays acyclic (a `proof.js <-> proof-chain.js` require pair is a lint failure, and rightly so).
// Everything here is READ-ONLY: one `git log` walk over the base's ancestry and one read per candidate.

const { runGitRaw } = require('./git');
const { boolFlag } = require('../env-flags');

// The switch: ON in source (`!== '0'`, the repo rule for a new flag), read per call, so
// `LAND_PROOF_COVER=0` restores the exact pre-cover chain — the golden comparison the tests pin.
const COVER_FLAG = 'LAND_PROOF_COVER';

// How far back the base's ancestry is walked for plan-base trees. The plan base is an ancestor of
// main, and main's own line is walked in full by ONE `git log` call; 512 commits is far more than any
// gap between a job's gate and its re-admission, and it bounds
// the cost of a hostile repository. A caller may raise it; nothing here grows with the queue.
const DEFAULT_BASE_LIMIT = 512;

function coverEnabled() {
  return boolFlag(COVER_FLAG, true);
}

// Every tree of the commits at or below `base`, newest first, in ONE git call. `git log` walks every
// reachable commit (not only the first parents): the plan base is any ancestor of the landing target,
// and a commit that entered main through a merge is reachable only through that merge's second parent.
// An unreadable base is an empty list — a repository that cannot name the base covers nothing, which
// is the refusal, never a fabricated approval.
function baseTrees(cwd, base, { limit = DEFAULT_BASE_LIMIT } = {}) {
  if (typeof base !== 'string' || !base) return [];
  const count = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_BASE_LIMIT;
  const args = ['log', '--format=%T', `--max-count=${count}`, base];
  const res = runGitRaw(cwd, args);
  if (res.status !== 0) return [];
  const seen = new Set();
  const trees = [];
  for (const line of res.stdout.split('\n')) {
    const tree = line.trim();
    if (!tree || seen.has(tree)) continue;
    seen.add(tree);
    trees.push(tree);
  }
  return trees;
}

// The plan-base trees the store holds for `tree`. The listing is the store's own (`store.proofNames`,
// the one ledgered `readdirSync` for `verdicts/`), and the file NAME is the (tree, planBaseTree) key —
// a name whose second half is not an object id (the legacy `<tree>.json`, a `cover-*`, a `*.fail-memo`)
// is skipped rather than guessed at. A store that does not exist lists as empty.
function proofBasesFor(root, tree, store) {
  const found = new Set();
  const prefix = `${tree}.`;
  for (const name of store.proofNames(root)) {
    if (!name.endsWith('.json') || !name.startsWith(prefix)) continue;
    const planBaseTree = name.slice(prefix.length, -'.json'.length);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(planBaseTree)) continue;
    found.add(planBaseTree);
  }
  return found;
}

// Is `commit` covered by a proof whose plan base is a tree at or below `base`? `trees` is the set
// (or array) `baseTrees` returned — passed in so a caller walking a whole chain pays for the walk
// once. `store.readProof` is the store's own reader, so the gates hash and the PASS-only rule are the
// SAME ones every other reader applies; nothing is re-implemented here.
function coveredByBase(cwd, root, { commit, trees, gatesHash, store } = {}) {
  const candidates = trees instanceof Set ? trees : new Set(trees || []);
  if (!candidates.size) return false;
  if (typeof gatesHash !== 'string' || !gatesHash) return false;
  if (!store || typeof store.readProof !== 'function' || typeof store.treeOf !== 'function' || typeof store.proofNames !== 'function') return false;
  const tree = store.treeOf(cwd, commit);
  if (!tree) return false;
  for (const planBaseTree of proofBasesFor(root, tree, store)) {
    if (!candidates.has(planBaseTree)) continue;
    if (store.readProof(root, { tree, planBaseTree, gatesHash })) return true;
  }
  return false;
}

// The whole walk, newest-first (the order `git rev-list --first-parent` prints). `proven(commit)` is
// the caller's per-commit rule (the parent rule); a commit it refuses is asked the cumulative question
// before it is called missing, and a commit the cumulative question accepts ends the walk: it covers
// itself and every unproven ancestor below it. With the switch off the loop degenerates to exactly the
// previous filter — same array, same order, no extra git call — which is the golden behavior.
function chainWithCover(cwd, root, { commits, base, gatesHash, proven, store } = {}) {
  const ON = coverEnabled();
  const missing = [];
  let trees = null;
  for (const commit of commits) {
    if (typeof proven === 'function' && proven(commit)) continue;
    if (ON) {
      if (trees === null) trees = baseTrees(cwd, base);
      if (coveredByBase(cwd, root, { commit, trees, gatesHash, store })) return { missing, covered: true };
    }
    missing.push(commit);
  }
  return { missing, covered: false };
}

module.exports = {
  COVER_FLAG,
  DEFAULT_BASE_LIMIT,
  coverEnabled,
  baseTrees,
  proofBasesFor,
  coveredByBase,
  chainWithCover,
};
