'use strict';
// The CERTIFIED ENGINE PIN.
//
// An ENROLLED (v2 control) repository must not execute whatever `main` happens to contain: the rule says
// "a red local-main move cannot schedule/apply primary code; loaded engine is pinned to validated
// revision". This module is that pin — one durable record naming the exact commit whose landing code
// a runner is allowed to execute, materialized once as a DETACHED worktree under
// `<landing>/runtime/<oid>` so later moves of main cannot change the code the runner runs.
//
// What the pin is NOT: it is ENGINE BOOTSTRAP PROOF, not a publication certificate. A stored PASS
// verdict proves the pinned TREE passed this policy's gates; it does not certify a publication, and
// nothing here authorizes a push, a main update or a primary restart. The publication layer owns exact certificate
// promotion and service runtime selection; ancestry of the target is a NECESSARY condition here and
// is never read as certification.
//
// Three properties this module is built around:
//   1. PREPARATION IS EXPLICIT. Nothing is materialized by a read: `readRuntimePin`/
//      `resolveRuntimePin` only ever look at what already exists. `prepareRuntimePin` is the one
//      writer, and it records the pin only after every check has passed.
//   2. FAIL CLOSED. A missing, malformed, tampered or unproven pin is a TYPED REFUSAL
//      (`runtime_pin_invalid`, `runtime_pin_unproven`, `engine_revision_unknown`,
//      `runtime_pin_cas_drift`, `runtime_pin_write_failed`) — never a silent fall back to main's
//      code, and never a repaired-on-read record.
//   3. NO NEW PRIMITIVES. Git plumbing is lib/landing/git.js, serialization is lib/landing/state.js's
//      mutex plus lib/landing/publication-store.js's durable JSON write, the proof lookup is
//      lib/landing/gate.js's verdict cache, and cache-path linking is lib/landing/train.js's one
//      implementation. No async, network or gate execution happens while the state mutex is held.
//
// Two distinctions this module refuses to blur:
//   * VISIBILITY IS NOT DURABILITY. A record that a re-read can see may still be an un-fsynced
//     directory entry, so a failed write is reported as `pinState: 'visible'|'unknown'` with
//     `durability: 'unknown'` — never as "committed", and never as a rollback. Re-preparing a pin
//     therefore re-establishes the record durably instead of trusting that it is already there.
//   * A PIN IS NOT A DISPOSABLE ARTEFACT. The checkout a pin names may be executing right now, so a
//     corrupt one is a TYPED REFUSAL that an operator clears deliberately — never something a later
//     prepare silently deletes and rebuilds.

const fs = require('fs');
const path = require('path');

const { landingError, runGitRaw } = require('./git');
const state = require('./state');
const publicationStore = require('./publication-store');
const gate = require('./gate');
const train = require('./train');
const { gatesHash } = require('./config');

const PIN_CONTRACT = 1;
const PIN_FILENAME = 'runtime-pin.json';
const RUNTIME_DIRNAME = 'runtime';

// Exact keys. `engineRevision` is `<landing-lib-tree>:<cli-blob>` — the same spelling
// lib/landing/runner-code.js already answers for "which landing code is this" — and `relativeCli` is
// the CLI's path INSIDE the checkout, so the record alone is enough to locate the script.
const PIN_KEYS = Object.freeze(['contract', 'oid', 'tree', 'engineRevision', 'relativeCli', 'gatesHash', 'proofLogPath']);
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

// This project's directory INSIDE its repository, walked from this file's own `__dirname`
// (`landing/` -> `lib/` -> the project -> the root) exactly as its sibling
// lib/landing/runner-code.js does: `packages/ctm`, from the repo-root candidates.
// export. NOT tools/lib-repo-layout.js (absent from the packed payload, so a relative load of it is
// refused by the public runtime closure walk) and never the literal project name.
const LAYOUT_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const PROJECT_DIR = path.relative(LAYOUT_ROOT, path.resolve(__dirname, '..', '..')).split(path.sep).join('/');
const LANDING_LIB_REL = `${PROJECT_DIR}/lib/landing`;
// The CLI as the repository-root-relative path a checkout materializes it at. Derived from this
// module's own layout, never hard-coded.
const RELATIVE_CLI = path.relative(LAYOUT_ROOT, path.resolve(__dirname, '..', '..', 'bin', 'land.js')).split(path.sep).join('/');

const pinFile = (root) => path.join(root, PIN_FILENAME);
const runtimeRoot = (root) => path.join(root, RUNTIME_DIRNAME);
const runtimeCheckout = (root, oid) => path.join(runtimeRoot(root), oid);
// `relativeCli` is stored POSIX-spelled (it comes off the layout walk); a checkout path is native.
const toNative = (rel) => rel.split('/').join(path.sep);

// Trimmed stdout of a read-only git probe, or null when git failed (or is not installed). Callers
// pass a cwd that exists, so a spawn error can only mean "git is missing".
function gitOut(cwd, args) {
  let res;
  try {
    res = runGitRaw(cwd, args);
  } catch (error) {
    return null;
  }
  return res.status === 0 ? res.stdout.replace(/\s+$/, '') : null;
}

// The one filesystem probe this module needs: a symlink-aware stat whose ENOENT is "absent" and
// whose every other failure is a typed refusal (never "absent"). One site, used for the pin record,
// the landing root, the runtime directory, the checkout and the CLI inside it.
function lstatOrNull(fsImpl, target) {
  try {
    return fsImpl.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw landingError('runtime_pin_invalid', `cannot stat ${target}: ${error.message}`, { path: target, cause: error });
  }
}

function pinInvalid(message, extra) {
  return landingError('runtime_pin_invalid', message, extra);
}

function isOid(value) {
  return typeof value === 'string' && OID_RE.test(value) && !/^0+$/.test(value);
}

// A relative POSIX path with no traversal, no empty segment and no separator confusion: the only
// shapes `relativeCli` may have.
function isSafeRelativePath(value) {
  if (typeof value !== 'string' || value === '' || value.includes('\u0000') || value.includes('\\')) return false;
  if (value.startsWith('/')) return false;
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

// `<landing-lib-tree>:<cli-blob>`, or null when the value is not that shape (both halves Git OIDs of
// the same width).
function engineRevisionParts(revision) {
  if (typeof revision !== 'string') return null;
  const parts = revision.split(':');
  if (parts.length !== 2) return null;
  const [lib, cli] = parts;
  if (!isOid(lib) || !isOid(cli) || lib.length !== cli.length) return null;
  return { lib, cli };
}

// Exact own keys, no unknown fields, every field checked. Throws `runtime_pin_invalid`.
function assertRuntimePin(record, meta = {}) {
  const invalid = (message) => {
    throw pinInvalid(message, { ...meta, record });
  };
  if (!record || typeof record !== 'object' || Array.isArray(record)) invalid('the runtime pin must be a JSON object');
  const keys = Object.keys(record);
  if (keys.length !== PIN_KEYS.length || !PIN_KEYS.every((key) => Object.prototype.hasOwnProperty.call(record, key))) {
    invalid(`runtime pin fields must be exactly ${PIN_KEYS.join(', ')}`);
  }
  if (record.contract !== PIN_CONTRACT) {
    invalid(`runtime pin contract ${JSON.stringify(record.contract)} is not supported (this build writes ${PIN_CONTRACT})`);
  }
  if (!isOid(record.oid) || !isOid(record.tree)) invalid('runtime pin oid and tree must be non-zero Git object ids');
  if (record.oid.length !== record.tree.length) invalid('runtime pin oid and tree must have the same width');
  if (engineRevisionParts(record.engineRevision) === null) {
    invalid('runtime pin engineRevision must be "<landing-lib-tree>:<cli-blob>"');
  }
  if (!isSafeRelativePath(record.relativeCli)) {
    invalid('runtime pin relativeCli must be a relative path with no traversal');
  }
  if (typeof record.gatesHash !== 'string' || !DIGEST_RE.test(record.gatesHash)) {
    invalid('runtime pin gatesHash must be a sha256 digest');
  }
  if (typeof record.proofLogPath !== 'string' || record.proofLogPath === '' || record.proofLogPath.includes('\u0000')) {
    invalid('runtime pin proofLogPath must be a non-empty path');
  }
  return record;
}

// The stored pin, or null when this root has never been pinned. A present-but-unreadable,
// non-regular, symlinked or malformed record is `runtime_pin_invalid` — damage is never "absent".
function readRuntimePin(root, options = {}) {
  const fsImpl = options.fsImpl || fs;
  if (typeof root !== 'string' || root === '') throw pinInvalid('runtime pin needs a landing root');
  const rootStat = lstatOrNull(fsImpl, root);
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    throw pinInvalid(`runtime pin root ${root} is not a real directory`, { root });
  }
  const file = pinFile(root);
  const stat = lstatOrNull(fsImpl, file);
  if (stat === null) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) throw pinInvalid(`${file} is not a regular file`, { path: file });
  let parsed;
  try {
    parsed = state.readJson(file);
  } catch (error) {
    throw pinInvalid(`cannot read the runtime pin at ${file}: ${error.message}`, { path: file, cause: error });
  }
  if (parsed === null) throw pinInvalid(`${file} disappeared while it was being read`, { path: file });
  return assertRuntimePin(parsed, { path: file });
}

// Same value as readRuntimePin, but damage reads as null. Used ONLY on the failure path of a durable
// write, where "what does the file hold now?" must never throw a second time.
function readRuntimePinSafe(root, options = {}) {
  try {
    return readRuntimePin(root, options);
  } catch (error) {
    return null;
  }
}

// Field-for-field equality over the WHOLE record. Every comparison that decides whether two pins are
// "the same pin" goes through here: an oid-only comparison would call two records equal while the
// proof, the engine revision or the CLI path had moved underneath them.
function samePin(a, b) {
  if (!a || !b) return false;
  return PIN_KEYS.every((key) => a[key] === b[key]);
}

// `null` is "no pin recorded"; a missing pin is equal to another missing pin and to nothing else.
function pinsEqual(a, b) {
  if (a === null || b === null) return a === b;
  return samePin(a, b);
}

// The engine revision a checkout at `dir` carries, or null when it does not carry one at all: the
// landing library must be a TREE and the CLI a BLOB at `relativeCli`, under this module's own layout.
// `rev-parse <rev>:<path>` returns whatever object is at that path and does NOT vouch for its type
// (`<rev>:<path>^{tree}` would be read as a file literally named `...^{tree}`), so the type comes
// from git itself, one `cat-file -t` per path.
function objectAt(cwd, rev, rel, type) {
  const value = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${rev}:${rel}`]);
  if (!value) return null;
  return gitOut(cwd, ['cat-file', '-t', `${rev}:${rel}`]) === type ? value : null;
}

function engineRevisionAt(dir, relativeCli) {
  const libTree = objectAt(dir, 'HEAD', LANDING_LIB_REL, 'tree');
  const cliBlob = objectAt(dir, 'HEAD', relativeCli, 'blob');
  return libTree && cliBlob ? `${libTree}:${cliBlob}` : null;
}

// Every property the pin claims about its checkout, verified against the checkout itself: it exists
// (and neither it nor `runtime/` is a symlink), HEAD is exactly the pinned commit, it is DETACHED,
// its tree is the pinned tree, it still carries the pinned engine revision and CLI, and no TRACKED
// file has been touched. Returns `{ dir, script }`.
function inspectRuntimeCheckout(root, pin, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const shared = { root, oid: pin.oid };
  const runtimeStat = lstatOrNull(fsImpl, runtimeRoot(root));
  if (runtimeStat && (runtimeStat.isSymbolicLink() || !runtimeStat.isDirectory())) {
    throw pinInvalid(`runtime root ${runtimeRoot(root)} is not a real directory`, shared);
  }
  const dir = runtimeCheckout(root, pin.oid);
  const dirStat = lstatOrNull(fsImpl, dir);
  if (dirStat === null) {
    throw landingError('runtime_pin_unproven', `the pinned engine checkout ${dir} is missing`, { ...shared, dir });
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw pinInvalid(`the pinned engine checkout ${dir} is not a real directory`, { ...shared, dir });
  }
  const head = gitOut(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head !== pin.oid) {
    throw pinInvalid(`the engine checkout HEAD ${head || '(unknown)'} is not the pinned commit ${pin.oid}`, { ...shared, dir });
  }
  if (gitOut(dir, ['symbolic-ref', '--quiet', 'HEAD']) !== null) {
    throw pinInvalid(`the engine checkout ${dir} is not detached`, { ...shared, dir });
  }
  const tree = gitOut(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']);
  if (tree !== pin.tree) {
    throw pinInvalid(`the engine checkout tree ${tree || '(unknown)'} is not the pinned tree ${pin.tree}`, { ...shared, dir });
  }
  const revision = engineRevisionAt(dir, pin.relativeCli);
  if (revision === null) {
    throw landingError('engine_revision_unknown', `the engine checkout ${dir} does not carry ${LANDING_LIB_REL} and ${pin.relativeCli}`, { ...shared, dir });
  }
  if (revision !== pin.engineRevision) {
    throw landingError('engine_revision_unknown', `the engine checkout ${dir} carries revision ${revision}, the pin records ${pin.engineRevision}`, { ...shared, dir, revision });
  }
  const cliPath = path.join(dir, toNative(pin.relativeCli));
  const cliStat = lstatOrNull(fsImpl, cliPath);
  if (cliStat === null) {
    throw landingError('engine_revision_unknown', `the pinned CLI ${pin.relativeCli} is missing from ${dir}`, { ...shared, dir });
  }
  if (cliStat.isSymbolicLink() || !cliStat.isFile()) {
    throw pinInvalid(`the pinned CLI ${cliPath} is not a regular file`, { ...shared, dir });
  }
  const dirt = gitOut(dir, ['status', '--porcelain', '--untracked-files=no']);
  if (dirt === null) throw pinInvalid(`cannot read the status of the engine checkout ${dir}`, { ...shared, dir });
  if (dirt !== '') {
    throw pinInvalid(`the engine checkout ${dir} has tracked changes`, { ...shared, dir, paths: dirt.split('\n').map((line) => line.slice(3)) });
  }
  return { dir, script: cliPath };
}

// The pinned engine as it exists on disk right now: the record, its verified checkout directory and
// the script path inside it. Every failure is a typed refusal; this never falls back to main.
function resolveRuntimePin(ctx = {}, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const root = ctx.root || (ctx.cwd ? state.landingDir(ctx.cwd) : null);
  if (typeof root !== 'string' || root === '') throw pinInvalid('resolveRuntimePin needs ctx.root or ctx.cwd');
  const pin = readRuntimePin(root, { fsImpl });
  if (pin === null) {
    throw landingError('runtime_pin_unproven', `no runtime pin is recorded at ${pinFile(root)}`, { root });
  }
  const checkout = inspectRuntimeCheckout(root, pin, { fsImpl });
  // Re-proven, not just remembered, and by the SAME validator `prepareRuntimePin` uses: the verdict
  // cache is the proof, a pin whose proof is gone is unproven even though its bytes are intact, and the
  // proof must be the one THIS pin names (a valid verdict for the same tree recorded under a different
  // gate log is not this pin's evidence).
  const proof = proofFor(root, pin.tree, pin.gatesHash, { fsImpl });
  if (!proof) {
    throw landingError('runtime_pin_unproven', `no stored PASS verdict for tree ${pin.tree} under gates ${pin.gatesHash}`, { root, tree: pin.tree, gatesHash: pin.gatesHash });
  }
  if (proof.logPath !== pin.proofLogPath) {
    throw landingError('runtime_pin_unproven', `the stored verdict for tree ${pin.tree} names gate log ${proof.logPath}, the pin records ${pin.proofLogPath}`, { root, tree: pin.tree, expected: pin.proofLogPath, found: proof.logPath });
  }
  return { pin, dir: checkout.dir, script: checkout.script };
}

// `null` is "the caller asserts nothing is pinned"; an oid is "the caller asserts the pin based on that
// commit"; a record is "the caller asserts this exact pin, field for field". `undefined` means the
// caller makes no assertion at all. Anything else is a caller error, not a CAS outcome.
function assertExpectedPriorShape(expectedPrior) {
  if (expectedPrior === null) return;
  if (typeof expectedPrior === 'string' && isOid(expectedPrior)) return;
  const exact = expectedPrior && typeof expectedPrior === 'object' && !Array.isArray(expectedPrior)
    && Object.keys(expectedPrior).length === PIN_KEYS.length
    && PIN_KEYS.every((key) => Object.prototype.hasOwnProperty.call(expectedPrior, key));
  if (!exact) {
    throw pinInvalid(`expectedPrior must be null, a commit id, or a complete pin record (${PIN_KEYS.join(', ')})`);
  }
}

// Is `current` (null when nothing is pinned) the prior pin the caller asserted?
function expectedPriorMatches(current, expectedPrior) {
  if (expectedPrior === null) return current === null;
  if (typeof expectedPrior === 'string') return current !== null && current.oid === expectedPrior;
  return current !== null && samePin(current, expectedPrior);
}

function casDrift(message, extra) {
  return landingError('runtime_pin_cas_drift', message, extra);
}

// A durable write that fails must never be reported as a rollback: writeDurableJson can throw AFTER its
// rename landed, so the previous bytes are not necessarily still there. The re-read below proves
// VISIBILITY only — an un-fsynced directory entry can be visible and still be lost by a crash — so the
// error carries `pinState` ('visible' when the file now holds exactly this record, 'unknown' otherwise)
// and `durability: 'unknown'`. There is no 'committed' value and no 'rolled-back' value, because this
// module cannot prove either.
function writePin(root, record, options = {}) {
  try {
    publicationStore.writeDurableJson(pinFile(root), record, options.fsImpl ? { fsImpl: options.fsImpl } : {});
    return;
  } catch (error) {
    const reread = readRuntimePinSafe(root, options);
    throw landingError('runtime_pin_write_failed', `cannot record the runtime pin at ${pinFile(root)}: ${error.message}`, {
      path: pinFile(root),
      pinState: samePin(reread, record) ? 'visible' : 'unknown',
      durability: 'unknown',
      cause: error,
    });
  }
}

// Clear whatever is at the runtime path before materializing: a leftover directory from a killed
// prepare, or a checkout registered at a commit no recorded pin names. Only this pin's own runtime
// directory is touched, and a directory this call cannot clear is a refusal, never a recursive delete.
// Callers must already have ruled out the case this function must never touch (see `materializeRuntime`).
function clearRuntimeDir(cwd, root, oid, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const dir = runtimeCheckout(root, oid);
  if (lstatOrNull(fsImpl, dir) === null) return false;
  runGitRaw(cwd, ['worktree', 'prune']);
  const res = runGitRaw(cwd, ['worktree', 'remove', '--force', '--force', dir]);
  if (res.status !== 0 && lstatOrNull(fsImpl, dir) !== null) {
    throw pinInvalid(`cannot clear the stale runtime checkout ${dir}: ${String(res.stderr || res.stdout || '').trim()}`, { dir });
  }
  return true;
}

// Materialize `root/runtime/<oid>` as a DETACHED, LOCKED worktree of the pinned commit, reusing an
// existing checkout that already sits at exactly that commit, then verify it and link in ONLY the
// policy's declared `landing.cachePaths` (the one implementation, lib/landing/train.js's). Main is
// never reset, checked out or otherwise moved: `git worktree add` writes into the runtime directory
// only. Linking runs AFTER verification, so what is verified is the checkout the commit describes.
//
// `prior` is the pin this call read BEFORE it started, and it decides one thing: when it names THIS
// oid, the directory belongs to a pin that is live on disk and a runner may be executing it right now.
// Such a directory is never removed, never repaired and never rebuilt — a corrupt one is a typed
// refusal that names the deliberate remedy. The `runtime/` directory itself is reviewed for symlinks
// before anything is created or removed, so a redirected runtime root can never be written through.
function materializeRuntime(ctx, record, config, prior, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const shared = { root: ctx.root, oid: record.oid };
  const dir = runtimeCheckout(ctx.root, record.oid);
  const runtimeStat = lstatOrNull(fsImpl, runtimeRoot(ctx.root));
  if (runtimeStat && (runtimeStat.isSymbolicLink() || !runtimeStat.isDirectory())) {
    throw pinInvalid(`runtime root ${runtimeRoot(ctx.root)} is not a real directory`, shared);
  }
  const pinnedNow = prior !== null && prior !== undefined && prior.oid === record.oid;
  const existing = gitOut(ctx.cwd, ['-C', dir, 'rev-parse', '--verify', '--quiet', 'HEAD']);
  if (existing !== record.oid) {
    if (pinnedNow && lstatOrNull(fsImpl, dir) !== null) {
      throw pinInvalid(
        `the engine checkout ${dir} named by the recorded pin is not at ${record.oid}; it may be running, so this call will not remove it — clear it deliberately with \`git worktree remove --force --force ${dir}\` and prepare again`,
        { ...shared, dir, head: existing },
      );
    }
    clearRuntimeDir(ctx.cwd, ctx.root, record.oid, options);
    const args = ['worktree', 'add', '--detach', '--lock', '--reason', `land runtime ${record.oid}`, dir, record.oid];
    const res = runGitRaw(ctx.cwd, args);
    if (res.status !== 0) {
      throw landingError('runtime_pin_unproven', `cannot materialize the pinned engine checkout at ${dir}: ${String(res.stderr || res.stdout || '').trim()}`, { dir, oid: record.oid });
    }
  }
  const checkout = inspectRuntimeCheckout(ctx.root, record, options);
  train.linkCachePaths(dir, ctx.cwd, Array.isArray(config.cachePaths) ? config.cachePaths : []);
  return checkout;
}

// Does `oid` name a commit reachable from the configured target branch? Ancestry is NECESSARY here
// (the engine must be code the target actually holds) and is never read as certification.
function isAncestorOfTarget(cwd, oid, target) {
  const args = ['merge-base', '--is-ancestor', oid, target];
  const res = runGitRaw(cwd, args);
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  throw landingError('runtime_pin_unproven', `cannot compare ${oid} with ${target}: ${String(res.stderr || '').trim()}`, { oid, target, status: res.status });
}

// The stored PASS verdict for (tree, gatesHash), or null.
//
// `gate.readCachedVerdict` keys the lookup by the tree's own file name and checks the recorded gatesHash
// and verdict, but it does NOT check the record's embedded `tree` (a verdict file copied from another
// tree would pass it) and it says nothing about the gate log. This is the ONE validator, used by
// `prepareRuntimePin` and `resolveRuntimePin` alike, and it checks the whole proof:
//   contract, the embedded `tree`, the embedded `gatesHash`, verdict === 'PASS',
//   a non-empty `logPath`, and that the log is a REAL REGULAR FILE (never a symlink, never absent).
function proofFor(root, tree, hash, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const verdict = gate.readCachedVerdict(root, tree, hash);
  if (!verdict) return null;
  if (verdict.contract !== state.CONTRACT) return null;
  if (verdict.tree !== tree) return null;
  if (verdict.gatesHash !== hash) return null;
  if (verdict.verdict !== 'PASS') return null;
  if (typeof verdict.logPath !== 'string' || verdict.logPath === '') return null;
  const logStat = lstatOrNull(fsImpl, verdict.logPath);
  if (logStat === null || logStat.isSymbolicLink() || !logStat.isFile()) return null;
  return verdict;
}

// Record the CERTIFIED ENGINE PIN for one commit.
//
//   prepareRuntimePin(ctx, { oid, gatesHash }, { expectedPrior?, fsImpl? })
//
// `ctx` is `{ cwd, root, config }` — the source checkout, the landing root and the loaded landing
// policy. The pin is written ONLY after every check below has passed.
//   1. `gatesHash` must be the hash of `ctx.config.gates` itself: a caller cannot pin proof recorded
//      under another policy.
//   2. `oid` must resolve to exactly that commit, be an ancestor of the configured target, and carry
//      a landing library TREE and a CLI BLOB (else `engine_revision_unknown`).
//   3. the tree must have a stored, FULLY VALIDATED proof under that gates hash: a PASS verdict whose
//      own record names this tree and carries a real gate log (`proofFor`) — else `runtime_pin_unproven`.
//   4. the SOURCE checkout must have no tracked changes.
//   5. the checkout is materialized and verified (HEAD, detached, tree, engine revision, clean).
//   6. the record is written under the state mutex, which checks the caller's `expectedPrior`
//      precondition FIRST and then re-checks the pin it read before materializing: a pin that moved
//      while this call worked is `runtime_pin_cas_drift` (compared field for field, never by oid alone).
//      Re-preparing the pin that is already recorded writes no new content but still RE-ESTABLISHES its
//      durability — a record that is merely visible, after a failed fsync, is never treated as
//      authorization to return.
//
// Failure semantics, deliberately narrow: a failure BEFORE the write (every check above, and the
// materialization) leaves the previous record byte-identical. A failure INSIDE the write does not — it is
// `runtime_pin_write_failed` with `pinState: 'visible'|'unknown'` and `durability: 'unknown'`, and the
// caller must re-read rather than assume the previous pin survived.
function prepareRuntimePin(ctx = {}, request = {}, options = {}) {
  const cwd = ctx.cwd;
  const root = ctx.root || (cwd ? state.landingDir(cwd) : null);
  const config = ctx.config;
  if (typeof cwd !== 'string' || cwd === '' || typeof root !== 'string' || root === '') {
    throw pinInvalid('prepareRuntimePin needs ctx.cwd and ctx.root');
  }
  if (!config || typeof config !== 'object' || !Array.isArray(config.gates) || typeof config.target !== 'string' || config.target === '') {
    throw pinInvalid('prepareRuntimePin needs ctx.config with a target branch and a gates array');
  }
  const oid = request.oid;
  if (!isOid(oid)) throw pinInvalid('oid must be a non-zero Git commit id', { oid });
  const hash = gatesHash(config.gates);
  if (request.gatesHash !== hash) {
    throw landingError('runtime_pin_unproven', 'gatesHash does not match this policy\'s gates hash', { expected: hash, got: request.gatesHash });
  }
  // A caller-argument check, not a CAS outcome: an unusable precondition is refused before any work.
  if (options.expectedPrior !== undefined) assertExpectedPriorShape(options.expectedPrior);
  const targetRef = `refs/heads/${config.target}`;
  const commit = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${oid}^{commit}`]);
  if (commit !== oid) throw pinInvalid(`${oid} does not resolve to exactly that commit`, { oid, commit });
  const tree = gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${oid}^{tree}`]);
  if (!tree) throw pinInvalid(`${oid} has no tree`, { oid });
  if (!isAncestorOfTarget(cwd, oid, targetRef)) {
    throw landingError('runtime_pin_unproven', `${oid} is not an ancestor of ${targetRef}`, { oid, target: targetRef });
  }
  const libTree = objectAt(cwd, oid, LANDING_LIB_REL, 'tree');
  const cliBlob = objectAt(cwd, oid, RELATIVE_CLI, 'blob');
  if (!libTree || !cliBlob) {
    throw landingError('engine_revision_unknown', `${oid} does not carry ${LANDING_LIB_REL} and ${RELATIVE_CLI}`, { oid });
  }
  const verdict = proofFor(root, tree, hash, options);
  if (!verdict) {
    throw landingError('runtime_pin_unproven', `no stored PASS verdict for tree ${tree} under gates ${hash}, with its gate log present`, { tree, gatesHash: hash });
  }
  const sourceDirt = gitOut(cwd, ['status', '--porcelain', '--untracked-files=no']);
  if (sourceDirt === null) throw pinInvalid(`cannot read the source status in ${cwd}`, { cwd });
  if (sourceDirt !== '') {
    throw pinInvalid(`the source checkout ${cwd} has tracked changes; the engine is pinned from a clean tree`, {
      cwd,
      paths: sourceDirt.split('\n').map((line) => line.slice(3)),
    });
  }
  const record = {
    contract: PIN_CONTRACT,
    oid,
    tree,
    engineRevision: `${libTree}:${cliBlob}`,
    relativeCli: RELATIVE_CLI,
    gatesHash: hash,
    proofLogPath: verdict.logPath,
  };
  // Read BEFORE the materialization, so the write below can prove nothing moved underneath it.
  const prior = readRuntimePin(root, options);
  const checkout = materializeRuntime({ cwd, root }, record, config, prior, options);
  const outcome = state.withMutex(root, () => {
    const current = readRuntimePin(root, options);
    // (1) The caller's precondition, FIRST: a stale `expectedPrior` must never be rescued by the record
    // already being the one we would write (that is exactly the "it happens to match" hole).
    if (options.expectedPrior !== undefined && !expectedPriorMatches(current, options.expectedPrior)) {
      throw casDrift('the runtime pin is not the prior pin the caller expected', {
        expected: typeof options.expectedPrior === 'string' ? options.expectedPrior : (options.expectedPrior === null ? null : 'record'),
        current: current === null ? null : current.oid,
        intended: record.oid,
      });
    }
    // (2) The pin we read before materializing must still be the pin on disk, compared field for field:
    // a concurrent writer that changed the proof, the revision or the CLI path moved it just as surely as
    // one that changed the oid.
    if (!pinsEqual(current, prior)) {
      throw casDrift('the runtime pin changed while this pin was being prepared', {
        prior: prior === null ? null : prior.oid,
        current: current === null ? null : current.oid,
        intended: record.oid,
      });
    }
    // (3) Already recorded: no content change, but durability is re-established below rather than
    // assumed — the record may be visible only because a previous write's fsync failed.
    const alreadyRecorded = samePin(current, record);
    writePin(root, record, options);
    return { written: !alreadyRecorded };
  });
  return {
    pin: record,
    dir: checkout.dir,
    script: checkout.script,
    written: outcome.written,
    idempotent: !outcome.written,
    durability: 'established',
  };
}

module.exports = {
  PIN_CONTRACT,
  PIN_FILENAME,
  PIN_KEYS,
  RUNTIME_DIRNAME,
  LAYOUT_ROOT,
  PROJECT_DIR,
  LANDING_LIB_REL,
  RELATIVE_CLI,
  readRuntimePin,
  resolveRuntimePin,
  prepareRuntimePin,
  runtimeRoot,
  runtimeCheckout,
  pinFile,
};
