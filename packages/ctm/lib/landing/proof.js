'use strict';
// The proof store.
//
// A gate PASS is a PROOF, and it is keyed by the PAIR (tree, planBaseTree) plus the gates
// hash — not by the tree alone. The commit's own gate proves the delta against its parent (`bin/
// pre-commit-hook.sh` passes that parent as `--plan-base`), so a proof the author's commit gate
// produced is exactly as good as one the landing runner produced, and the queue can land the tip
// without re-running the identical gate (today the hook's PASS is checked and thrown away).
//
// The legacy tree-keyed store `verdicts/<tree>.json` (lib/landing/gate.js) stays readable and is
// still written by the runner; this file is the second, narrower key and never writes that one.
//
// Only PASS is ever written ("INCONCLUSIVE, FAIL and a PASS that contains a FLAKY line are
// never recorded as proofs"), and a proof is refused outright when the diff against its plan base
// touches a dependency manifest: the train gate symlinks the MAIN checkout's node_modules in
// (gate.js `linkCachePaths`), so a tree whose dependencies differ from the author's was tested
// against something the author never installed.
//
// Keyed entries live at `verdicts/<tree>.<planBaseTree>.json` under the landing state root — the
// same `<common-dir>/landing` directory `lib/landing/state.js` owns. Nothing here throws for a
// state file that is merely absent or torn: a missing proof is a cache miss, never a failure.

const fs = require('fs');
const path = require('path');

const state = require('./state');
// The metrics stream is the one append-only ledger `land stats` reads, and
// `queue.appendMetric` is its writer — a proof REFUSAL is an event row on it, never a second store.
const queue = require('./queue');
// The CUMULATIVE COVER rule the chain
// walk below consults — a proof taken against a plan base at or below the train's base covers the
// commit it proves and every unproven ancestor below it. The dependency is ONE-WAY (this module hands
// the rule its own readers), so no `proof.js <-> proof-chain.js` cycle exists to lint against.
const chainCover = require('./proof-chain');
// `treeOf` is hosted in `lib/landing/git.js` (the directory's leaf) and re-exported here
// under its long-standing name, so `proof.treeOf` stays the public spelling while
// `lib/landing/provenance.js` can reach the same implementation without the `proof -> queue ->
// 02-main-red -> provenance` require cycle a static `require('./proof')` there would close.
const { landingError, runGitRaw, isAncestor, treeOf } = require('./git');
// `bin/land.js` already holds THIS module, and the queued-cancel path needs the prober's
// write-side fragment there — re-exported rather than reached by a new require in the CLI, which is
// frozen at its line ceiling. One-way edge (`proof -> provenance`); `provenance.js` never requires
// `proof.js`, so no cycle (dependency-lint: cycles=0).
const provenance = require('./provenance');

// Git object names, both 40-hex (sha1) and 64-hex (sha256) repositories. The name is used as a
// path component, so it is validated rather than interpolated blindly.
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// The one terminal line `tools/test-gate.sh` prints on a green run (tools/lib-test-gate-summary.sh
// `print_gate_verdict`); the pre-commit hook greps it with `grep -Fqx`, so it is matched as a whole
// line here too.
const PASS_LINE = '[test-gate] VERDICT: PASS';

// The FLAKY evidence lines the runners actually print, verbatim, case-sensitively:
//   tools/test-runner-adapter.js:869        `[test-suite] FLAKY (passed on isolated rerun): …`
//                                         `[run-hermetic] FLAKY (passed on isolated rerun): …`
//   tools/test-browser-selection-rerun.js:260 `[browser-selection] FLAKY (rerun passed alone): …`
//   tools/test-browser-selection.js:793     `[browser-selection] VERDICT: PASS (with N FLAKY file(s), …)`
// The boundary is CONTROL syntax, not a tag plus free text: each alternative below is one writer's
// exact control line, anchored at line start with tag and phrase adjacent.
//   `[test-suite] FLAKY (passed on isolated rerun):`          tools/test-runner-adapter.js:869 (label:850)
//   `[run-hermetic] FLAKY (passed on isolated rerun):`        the same writer, the memda lane
//   `[test-gate] FLAKY (passed on isolated rerun):`           the legacy fixture wrapper
//   `[browser-selection] FLAKY (rerun passed alone):`         tools/test-browser-selection-rerun.js:260
//   `[browser-selection] VERDICT: PASS (with N FLAKY file(s)` tools/test-browser-selection.js:793
// TAP output that merely QUOTES one of these — a `#` comment, a nested `# Subtest:` name, a top-level
// `ok N - …` title — is self-test DATA, not flake evidence, and must not refuse a green gate.
const FLAKY_RE = /^(?:\[(?:test-suite|run-hermetic|test-gate)\] FLAKY \(passed on isolated rerun\):|\[browser-selection\] FLAKY \(rerun passed alone\):|\[browser-selection\] VERDICT: PASS \(with \d+ FLAKY file\(s\))/m;

// "Dependency installs differ between the author's worktree and the train's symlinked
// node_modules". Manifest and lock files, at the repository root or in a package subdirectory.
const DEPENDENCY_RE = /(^|\/)(?:package(?:-lock)?|npm-shrinkwrap)\.json$/;

function isOid(value) {
  return typeof value === 'string' && OID_RE.test(value);
}

// The proof file for the exact pair. Both names must be object ids — they are path
// components, so a caller that hands over a revision like `main` or `../../etc/passwd` is a bug,
// never a path traversal.
function proofFile(root, tree, planBaseTree) {
  if (!isOid(tree) || !isOid(planBaseTree)) {
    throw landingError('proof_invalid', `a proof is keyed by two object ids, got tree=${JSON.stringify(tree)} planBaseTree=${JSON.stringify(planBaseTree)}`, { tree, planBaseTree, root });
  }
  return path.join(root, 'verdicts', `${tree}.${planBaseTree}.json`);
}

// The recorded proof for exactly this (tree, planBaseTree, gatesHash), or null. Null covers every
// "not a proof" case on purpose: absent file, unreadable/torn JSON, a different tree or base, a
// different gates hash (changing `gates` invalidates every proof), and a non-PASS record.
function readProof(root, { tree, planBaseTree, gatesHash } = {}) {
  if (!isOid(tree) || !isOid(planBaseTree) || typeof gatesHash !== 'string' || !gatesHash) return null;
  const raw = state.readJsonSafe(proofFile(root, tree, planBaseTree));
  if (!raw || raw.tree !== tree || raw.planBaseTree !== planBaseTree) return null;
  if (raw.gatesHash !== gatesHash) return null;
  if (raw.verdict !== 'PASS') return null;
  return raw;
}

// entry: { contract, tree, planBaseTree, gatesHash, verdict: 'PASS', source: 'commit'|'train',
// commit, seconds, at, logPath, selection }. Written tmp+rename (state.writeJsonAtomic), so a
// reader never sees a half-written proof. Only PASS is a proof; anything else throws.
function recordProof(root, entry) {
  const record = entry || {};
  if (record.verdict !== 'PASS') {
    throw landingError('proof_not_pass', `refusing to record a ${JSON.stringify(record.verdict === undefined ? null : record.verdict)} proof (only PASS is a proof)`, {
      tree: record.tree === undefined ? null : record.tree,
      planBaseTree: record.planBaseTree === undefined ? null : record.planBaseTree,
    });
  }
  const file = proofFile(root, record.tree, record.planBaseTree);
  state.writeJsonAtomic(file, { contract: state.CONTRACT, ...record });
  return file;
}

// Every proof file name in the store, sorted (readdir order is filesystem-dependent, so a reader
// that picks the first match must sort first to be deterministic). A store that does not exist yet is
// an empty store: `verdicts/` is created lazily by the first write.
function proofNames(root) {
  try {
    return fs.readdirSync(path.join(root, 'verdicts')).sort();
  } catch (error) {
    /* expected: nothing has ever been proved in this repository — an empty store, not an error */
    return [];
  }
}

// Is there ANY proof for this tree, against any plan base? The base side of a merge
// (tree(B)) is not proved against `P` — it is proved against whatever its own commit gate used — so
// the question is "has this tree ever passed a gate under these gates", not "is this exact
// pair recorded". Both layouts count: the legacy tree-keyed `verdicts/<tree>.json` ("stays
// readable, never written") and the pair-keyed `verdicts/<tree>.<planBaseTree>.json`. The gates hash
// must still match (changing `gates` invalidates every proof) and only PASS is a proof.
function treeHasProof(root, { tree, gatesHash } = {}) {
  if (!isOid(tree) || typeof gatesHash !== 'string' || !gatesHash) return null;
  for (const name of proofNames(root)) {
    if (name !== `${tree}.json` && !name.startsWith(`${tree}.`)) continue;
    const raw = state.readJsonSafe(path.join(root, 'verdicts', name));
    if (!raw || raw.tree !== tree) continue;
    if (raw.gatesHash !== gatesHash) continue;
    if (raw.verdict !== 'PASS') continue;
    return raw;
  }
  return null;
}

// The `<tree>.<planBaseTree>.json` file name (`proofFile`), parsed back — both components are object
// ids, so a name that is not a pair is not a proof key. The name is the reader's only source for the
// base: it is never derived from the commit, because the base a proof was recorded against is a fact
// about the box that WROTE it (`source: 'commit'` keeps the author's own `--plan-base`; `'train'` keeps
// the train's), and a reader on another box need not be able to reconstruct it.
const PAIR_RE = /^([0-9a-f]{40}|[0-9a-f]{64})\.([0-9a-f]{40}|[0-9a-f]{64})\.json$/;

// The PASS proof for a TREE, against WHATEVER plan base it was
// proved against. This is the question `gatedTree` asks — "is this tree proved under these gates?" —
// for a tree whose proof may have arrived over the pool (`forward.acceptProofs` → `recordProof` →
// `verdicts/<tree>.<planBaseTree>.json`, `forwardedFrom` stamped) rather than from a local gate run.
//
// It is `treeHasProof` restricted to the PAIR-keyed layout, because the two callers ask different
// questions: the treeHasProof question also counts the legacy `verdicts/<tree>.json` (read by `readCachedVerdict`,
// which `gatedTree` already consults), while a "proof" here must carry a readable `planBaseTree`
// — "a proof without a readable planBaseTree is not accepted" — so the base is read from the file
// name itself and the record is validated by `readProof`, unchanged. Null covers every "not a proof"
// case on purpose, and nothing here throws for an absent store, a torn record or a name that is not a
// key: a missing proof is a cache miss, never a failure.
function readTreeProof(root, { tree, gatesHash } = {}) {
  if (!isOid(tree) || typeof gatesHash !== 'string' || !gatesHash) return null;
  for (const name of proofNames(root)) {
    const match = PAIR_RE.exec(name);
    if (!match || match[1] !== tree) continue;
    // `readProof` re-validates the record against the key it was found under — its own `tree` and
    // `planBaseTree` must equal the name's, the gates hash must match and the verdict must be PASS —
    // so a hand-written or half-torn record at a valid-looking name is still a miss.
    const hit = readProof(root, { tree, planBaseTree: match[2], gatesHash });
    if (hit) return hit;
  }
  return null;
}

// --- the chain -----------------------------------------------------------------

// `git rev-list --first-parent <base>..<tip>` — the commits a fast-forward of `base` to `tip`
// would add, oldest-history-last (order is irrelevant here: each commit is decided on its own).
function firstParentRange(cwd, base, tip) {
  const args = ['rev-list', '--first-parent', `${base}..${tip}`];
  const res = runGitRaw(cwd, args);
  if (res.status !== 0) {
    throw landingError('git_failed', `git ${args.join(' ')} exited ${res.status}: ${String(res.stderr || '').trim()}`, { cwd, args, status: res.status });
  }
  return res.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

// The parent oids of ONE commit, first parent first (`git rev-list --parents -n 1 <c>` prints
// `<c> <p1> <p2> …`).
function parentsOf(cwd, commit) {
  const args = ['rev-list', '--parents', '-n', '1', commit];
  const res = runGitRaw(cwd, args);
  if (res.status !== 0) {
    throw landingError('git_failed', `git ${args.join(' ')} exited ${res.status}: ${String(res.stderr || '').trim()}`, { cwd, args, status: res.status });
  }
  const tokens = res.stdout.split('\n')[0].trim().split(/\s+/).filter(Boolean);
  return tokens.slice(1);
}

// Read for ONE commit: the (tree, planBaseTree) pair that commit's own gate proves — its tree
// against its FIRST parent's. It is cited on the landed record so a reader gets back exactly the
// key `readProof` takes, instead of re-deriving the pair (and getting the parent order wrong) at the
// call site. `null` when git cannot name the commit or it has no parent (a root commit proves
// nothing against a base).
function commitProofKey(cwd, commit) {
  const tree = treeOf(cwd, commit);
  if (!tree) return null;
  const parents = parentsOf(cwd, commit);
  if (!parents.length) return null;
  const planBaseTree = treeOf(cwd, parents[0]);
  if (!planBaseTree) return null;
  return { tree, planBaseTree };
}

// One commit's link in the chain: it holds iff some parent `p` has a proof for (tree(c), tree(p)).
// `p` qualifies when it is c's FIRST parent — which, walking first-parents, is either the next
// commit on the chain or (for the oldest one) an ancestor of `base` — or when it is an ancestor of
// `base` itself. That second case is what makes an author's merge-of-main commit provable: its
// second parent IS the target, so the proof the hook recorded for it is accepted.
function commitProven(cwd, root, commit, base, gatesHash) {
  const tree = treeOf(cwd, commit);
  if (!tree) return false;
  const parents = parentsOf(cwd, commit);
  for (let index = 0; index < parents.length; index += 1) {
    const parent = parents[index];
    if (index > 0 && !isAncestor(cwd, parent, base)) continue;
    if (readProof(root, { tree, planBaseTree: treeOf(cwd, parent), gatesHash })) return true;
  }
  return false;
}

// Generalized to the per-commit induction. `base` is the target commit
// the fast-forward starts from, `tip` the commit being landed. The chain holds iff EVERY commit
// `base..tip` (first-parent order) has a proof against a qualifying parent; `missing` lists the
// commits that do not. An empty range is trivially proven — nothing is being added.
//
// `checked` is the number of commits walked (0 for an empty range): the one-commit case and the
// runner's own progress line both need it, and recomputing the range outside would be a second git
// call for a number this walk already knows.
//
// `jobId` asks the COVER question first. A gate-first train PASSes as ONE run over a
// merged tree no member's own commits were gated on, so the members of that train are exactly the ones
// whose per-commit chain is missing — when a cover for this (jobId, tip, gatesHash) exists and the base
// it was proved against is an ancestor of the base being admitted onto, the chain HOLDS and `via` says
// so. The members then re-enter admission on the moved target and pay one lint pass and one CAS, never a
// second gate (the decision table). `via` is `'commits'` for every other answer (a failed one
// included), so a caller can tell the two proofs apart without reading the store twice.
//
// The walk itself lives in `lib/landing/proof-chain.js` — the range is
// walked NEWEST FIRST, the per-commit parent rule is asked first, and the first commit it refuses is
// asked the CUMULATIVE question: does a proof exist whose plan base is a tree at or below `base`? When
// it does, that commit's gate tested the cumulative diff from a base inside main, so it covers itself
// AND every unproven ancestor below it, and the walk stops there ("a proven descendant
// covers its unproven ancestors"). Commits ABOVE it still have to be proven one by one, which is why
// the walk is newest-first rather than a filter. `missing` therefore stays exactly what it was — the
// newest-first run of commits no proof covers — and with `LAND_PROOF_COVER=0` the walk is the
// pre-change filter, byte for byte. `via` stays `'commits'`: this is the same chain proof by a
// stronger rule, not a second kind of proof.
function proofChain(cwd, root, { base, tip, gatesHash, jobId } = {}) {
  if (!base || !tip) return { ok: false, missing: [], checked: 0, via: null };
  const cover = jobId ? readCover(root, { jobId, tip, gatesHash }) : null;
  if (cover && cover.base && isAncestor(cwd, cover.base, base)) return { ok: true, missing: [], checked: 0, via: 'cover' };
  const commits = firstParentRange(cwd, base, tip);
  const { missing } = chainCover.chainWithCover(cwd, root, {
    commits,
    base,
    gatesHash,
    proven: (commit) => commitProven(cwd, root, commit, base, gatesHash),
    store: { readProof, treeOf, proofNames },
  });
  return { ok: missing.length === 0, missing, checked: commits.length, via: 'commits' };
}

// --- the cover -----------------------------------------------------------------

// A cover is the proof a gate-first TRAIN leaves for each of its members: the train proved the member's
// tip against the train's base, which is not the (tree, planBaseTree) pair that member's own commit gate
// ever wrote — so it cannot live in the pair-keyed store, and it gets its own file keyed by the job and
// the tip it was proved for. `<jobId>` is a path component, so it is validated like the oids are.
const COVER_JOB_RE = /^[A-Za-z0-9_.-]+$/;

function coverFile(root, jobId, tip) {
  if (typeof jobId !== 'string' || !COVER_JOB_RE.test(jobId) || !isOid(tip)) {
    throw landingError('proof_invalid', `a cover is keyed by a job id and a commit, got jobId=${JSON.stringify(jobId)} tip=${JSON.stringify(tip)}`, { jobId, tip, root });
  }
  return path.join(root, 'verdicts', `cover-${jobId}-${tip}.json`);
}

// The cover for exactly this (jobId, tip, gatesHash), or null — every "not a proof" case again:
// absent file, torn JSON, another job or tip, another gates hash, a non-PASS record.
function readCover(root, { jobId, tip, gatesHash } = {}) {
  if (typeof jobId !== 'string' || !COVER_JOB_RE.test(jobId) || !isOid(tip) || typeof gatesHash !== 'string' || !gatesHash) return null;
  const raw = state.readJsonSafe(coverFile(root, jobId, tip));
  if (!raw || raw.jobId !== jobId || raw.tip !== tip) return null;
  if (raw.gatesHash !== gatesHash) return null;
  if (raw.verdict !== 'PASS') return null;
  return raw;
}

// entry: { contract, jobId, tip, train, base, baseTree, gatesHash, verdict: 'PASS',
// source: 'train-cover', at, seconds, logPath }. Written tmp+rename like every other proof; only PASS
// is a proof.
function recordCover(root, entry) {
  const record = entry || {};
  if (record.verdict !== 'PASS') {
    throw landingError('proof_not_pass', `refusing to record a ${JSON.stringify(record.verdict === undefined ? null : record.verdict)} cover (only PASS is a proof)`, {
      jobId: record.jobId === undefined ? null : record.jobId,
      tip: record.tip === undefined ? null : record.tip,
    });
  }
  const file = coverFile(root, record.jobId, record.tip);
  state.writeJsonAtomic(file, { contract: state.CONTRACT, ...record });
  return file;
}

// --- the refusal ledger ------------------------------------------------------------------

// WHY a gate log was not recorded as a proof, as one metrics row. A refusal used
// to be a stderr line in one session (`bin/land.js record-proof`, and the pre-commit hook that calls
// it); the reason is what the merge-delta data needs, so it is written where `land stats` already reads
// (`metrics/<day>.jsonl`, the same append-only stream every other event row uses).
//
// Best effort by construction: a refusal is a statement about a LOG, and a host that cannot append to
// its metrics file must not turn "this proof is not a proof" into a crash of the commit hook. A row
// that could not be written returns null, and the caller's own refusal stands.
//
// `host` is the box that refused, and only the CALLER can name it: `entry.host`, or null. This
// module used to ask `lib/instance-identity-access.js`'s `{ required: false }` accessor itself, but
// the one production caller (`land record-proof`, run by the commit hook) never opens CTM's DB, so
// that accessor always answered null, after loading packages/ctm/db.js and its whole forward
// closure into the hook. The require also made db.js part of every landing test's import graph
// (test-reach `hubFilesOver25Pct`, lint/test-reach-baseline.json). A refusal attributed to no box
// is still better than one attributed to the wrong box, so there is no hostname fallback.
function recordRefusal(root, entry = {}) {
  const row = {
    event: 'proof_refused',
    reason: entry.reason === undefined ? null : entry.reason,
    commit: entry.commit === undefined ? null : entry.commit,
    tree: entry.tree === undefined ? null : entry.tree,
    planBaseTree: entry.planBaseTree === undefined ? null : entry.planBaseTree,
    host: entry.host === undefined ? null : entry.host,
    at: new Date().toISOString(),
  };
  try {
    queue.appendMetric(root, { contract: 2, ...row });
    return row;
  } catch (error) {
    /* HANDLE: the ledger row is evidence ABOUT a refusal, never the refusal itself — a host that
       cannot append (a read-only landing root, a directory torn down underneath) still refuses the
       proof, and the caller reports the reason it already had */
    return null;
  }
}

// `recordRefusal` for a caller holding only the CWD it was run in — the shape
// `land record-proof` has. TOTAL, and deliberately so: the verb refuses a proof outside a repository
// too (its exit code is the refusal's), so a cwd git cannot name yields no row instead of an exit 1
// from a state path this module only wanted for a ledger entry.
function recordRefusalFor(cwd, entry = {}) {
  let root;
  try {
    root = state.landingDir(cwd);
  } catch (error) {
    /* expected: not a git repository — there is no landing root to append to, and the caller's own
       refusal (a non-zero exit and one stderr line) is already the whole answer */
    return null;
  }
  return recordRefusal(root, entry);
}

// --- the refusal ------------------------------------------------------------------

// Why a gate log is NOT a proof, in the order that decides it. `null` means "recordable".
//   'no_pass'           — no line exactly `[test-gate] VERDICT: PASS`
//   'flaky'             — the log carries a runner's FLAKY evidence line (FLAKY_RE)
//   'dependency_change' — `git diff --name-only <planBase> <tree>` touches a dependency manifest
// The dependency check is skipped when either side is unreadable: a caller that cannot name both
// sides has nothing to diff, and the ledger check must never be the thing that fabricates a refusal.
function proofRefusal(cwd, { planBase, tree, logText } = {}) {
  const text = String(logText === undefined || logText === null ? '' : logText);
  const green = text.split('\n').map((line) => line.replace(/\r$/, '')).some((line) => line === PASS_LINE);
  if (!green) return 'no_pass';
  if (FLAKY_RE.test(text)) return 'flaky';
  if (!planBase || !tree) return null;
  const args = ['diff', '--name-only', planBase, tree];
  const res = runGitRaw(cwd, args);
  if (res.status !== 0) {
    throw landingError('git_failed', `git ${args.join(' ')} exited ${res.status}: ${String(res.stderr || '').trim()}`, { cwd, args, status: res.status });
  }
  const touched = res.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  if (touched.some((file) => DEPENDENCY_RE.test(file))) return 'dependency_change';
  return null;
}

module.exports = {
  PASS_LINE,
  FLAKY_RE,
  DEPENDENCY_RE,
  proofFile,
  readProof,
  recordProof,
  // The train's per-member cover proof, and the refusal ledger row.
  coverFile,
  readCover,
  recordCover,
  recordRefusal,
  recordRefusalFor,
  treeHasProof,
  // The same question for the FENCE, restricted to the pair-keyed store — a tree the
  // fleet proved, under whatever base, is a tree that passed a gate under these `gates`.
  readTreeProof,
  proofChain,
  proofRefusal,
  // The chain walk's own primitives, exported for `lib/landing/proof-chain.js` (which
  // cannot require them back at load time — its header says why) and for the acceptance tests.
  treeOf,
  proofNames,
  // The destination-pointer fragment for a terminal write (`{}` when nothing is proven), so
  // the queued-cancel path in `bin/land.js` writes `landedAs` without a second copy of the rule.
  landedAsPatch: provenance.landedAsPatch,
  // The (tree, planBase) pair of ONE commit, for the admission record.
  commitProofKey,
};
