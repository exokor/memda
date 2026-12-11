'use strict';
// The TREE-KEYED LINT CACHE:
//
// "A lint-chain run on tree X with chain digest D is stored at
// .git/landing/lint-cache/<X>-<D>.json as {phase -> {status, identities}}. D = sha256 over the chain
// config bytes plus the blob ids of every script listed in the chain, so a lint change invalidates the
// cache. Admission checks the cache before running a chain."
//
// The model is `gate.js`'s verdict cache (`verdicts/<tree>.json`, readJsonSafe/writeJsonAtomic) — the
// same "content-addressed verdict, cheap to look up, safe to lose" shape, one directory over. The
// difference is the DIGEST: a gate verdict is keyed by (tree, gatesHash), and a lint result is keyed by
// (tree, chainDigest). The tree oid alone is already sound — a tree is its content, so the same tree
// lints the same way — and the digest is what makes a lint SCRIPT change invalidate it instead of
// silently serving the old verdict.
//
// Where the cache is consulted:
//   * the merged-tree run of an admission (`merge-first.js#mergedTreeLints`): the train tree is looked
//     up before any process is spawned;
//   * the base check (`merge-first.js#classifyLintFailures`): the previous admission's merged tree IS
//     the next admission's base, so that run is a hit;
//   * the prefix culprit scan (`culprit.js#evaluatesOn`), which lints one phase per prefix tree
//     (step 3 of the culprit scan).
//
// What is deliberately NOT cached: a run that timed out, errored, or exited with the gate's
// INCONCLUSIVE code (`triage.isInconclusiveStatus`, rc 3 — an admission slot wait that expired). None
// reached a verdict about the tree, so `phasesOfRuns` drops them and a phase the record does not carry
// is a MISS — the chain runs again rather than serving "unknown" as "green" (or as a red).
//
// Main-thread-lint: lib/ is scanned for `fs.*Sync`/`spawnSync` call sites, so the config bytes are read
// with `fs.promises` and the blob ids come from `git.runGitRaw` (git.js's own, already-ledgered entry
// point); the two synchronous writers this module uses (`state.readJsonSafe`, `state.writeJsonAtomic`)
// are calls into `state.js`, not `fs` call sites here.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const state = require('./state');
const failureIdentity = require('./failure-identity');
// `triage.runKey`: the ONE key a `rerunLintsInWorktree` run map is keyed by (the entry's PHASE, not its
// command — see `phasesOfRuns`). `triage` requires no landing module that requires this one, so this is
// not a cycle; `merge-first.js` and `culprit.js`, this module's only callers, already require it.
const triage = require('./triage');
const { runGitRaw } = require('./git');
const { boolFlag } = require('../env-flags');

const fsp = fs.promises;
const CACHE_DIRNAME = 'lint-cache';
// The gate's own chain file, per project directory (`lint-chain-tree.js#LINT_CHAIN_FILE` spells the same).
const CHAIN_FILE = path.join('lint', 'lint-chain.json');
// The scripts a chain config lists, as they are written: `["node", "bin/x-lint.js", "--config", …]`.
const SCRIPT_RE = /\.(?:c|m)?js$/;

// On in source, off only when the operator says so (`LAND_LINT_CACHE=0`), read per call so a
// long-lived runner and a test in the same process both see the environment their run was started with.
function cacheEnabled() {
  return boolFlag('LAND_LINT_CACHE', true);
}

// The run-map key every stored record was produced under (`triage.runKey`: the chain entry's phase).
const RUN_KEY = 'phase';

function cacheDir(root) {
  return path.join(root, CACHE_DIRNAME);
}

// `<landing root>/lint-cache/<tree>-<digest>.json`.
function cacheFile(root, tree, digest) {
  return path.join(cacheDir(root), `${tree}-${digest}.json`);
}

// The script paths a chain config lists, relative to the project directory it lives in. A config that
// cannot be read or parsed contributes no scripts — but its BYTES are still hashed by the caller, so a
// corrupt config is a digest change, never a silent hit.
function scriptPaths(configText) {
  let parsed;
  try {
    parsed = JSON.parse(configText);
  } catch (error) {
    /* expected: an unparseable chain config has no script list to hash; the caller hashes its bytes */
    return [];
  }
  const list = parsed && Array.isArray(parsed.scripts) ? parsed.scripts : [];
  const out = [];
  for (const entry of list) {
    const argv = Array.isArray(entry) ? entry : [entry];
    const file = argv.find((token) => typeof token === 'string' && SCRIPT_RE.test(token));
    if (file) out.push(file);
  }
  return out;
}

// `git hash-object -- <path>` in the project directory: the blob id of the bytes ON DISK (so an
// untracked lint script counts too, and a modified one counts as a change). A missing or unreadable
// script is a marker rather than a throw — the digest only ever has to CHANGE when the chain does.
function blobId(project, rel) {
  try {
    const res = runGitRaw(project, ['hash-object', '--', rel]);
    if (res.status === 0) return res.stdout.trim();
    return `absent:${res.status}`;
  } catch (error) {
    /* REPORT: a project directory that cannot be read is a digest worth changing, never a throw out of
       a cache lookup — the lint itself will report the real problem when it runs */
    return 'unreadable';
  }
}

/**
 * `chainDigest(workdir, chain)` — the sha256 of the chain's own material: every entry's phase, its
 * project directory, its command, the BYTES of the config it runs, and the blob id of every script that
 * config lists. Any change to any of those is a different digest, so the cached verdicts under the old
 * one are never served.
 *
 * @param {string} workdir  the repository the chain is resolved in
 * @param {Array<{phase: string, dir: string, cmd: string}>} chain
 * @returns {Promise<string>} 64 hex characters
 */
async function chainDigest(workdir, chain) {
  const hash = crypto.createHash('sha256');
  for (const entry of chain) {
    const dir = entry.dir || '.';
    const project = dir === '.' ? workdir : path.join(workdir, dir);
    const file = path.join(project, CHAIN_FILE);
    let raw = null;
    try {
      raw = await fsp.readFile(file, 'utf8'); // eslint-disable-line no-await-in-loop -- one config per phase, in chain order
    } catch (error) {
      /* expected: a project with no chain config hashes as absent — the entry itself is what says which
         phase this is, and a chain entry without its config is a digest change, not a cache hit */
      raw = null;
    }
    hash.update(`phase=${entry.phase}\ndir=${dir}\ncmd=${entry.cmd}\nconfig=${raw === null ? '\u0000absent' : raw}\n`);
    for (const script of scriptPaths(raw)) {
      hash.update(`script=${script}\nblob=${blobId(project, script)}\n`);
    }
  }
  return hash.digest('hex');
}

/**
 * The stored record for `(tree, digest)`, or `null` when this build may not cache, nothing is
 * stored, or the file is torn/unreadable (a torn stamp is a MISS, never a wrong verdict).
 *
 * @returns {null | {phases: Object<string, {status: number, identities: string[]}>}}
 */
function readLintCache(root, tree, digest) {
  if (!cacheEnabled() || !root || !tree || !digest) return null;
  const record = state.readJsonSafe(cacheFile(root, tree, digest));
  if (!record || typeof record !== 'object') return null;
  if (!record.phases || typeof record.phases !== 'object') return null;
  // A record written before the phase run key may hold memda-lint's PASS under
  // ctm-lint: it is not evidence, so it reads as a miss and the chain runs again.
  if (record.runKey !== RUN_KEY) return null;
  return { phases: record.phases };
}

/**
 * Store one run's phase results for `(tree, digest)`. The write MERGES into whatever the record
 * already carries: the same tree can be linted one phase at a time (the culprit scan does exactly
 * that), and a later partial run must never erase an earlier phase's verdict. Atomic
 * (`state.writeJsonAtomic`), so a reader sees the old record or the new one, never half of either.
 *
 * A phase whose run reached no verdict (timed out, errored, or never ran) is not stored at all — see
 * `phasesOfRuns`.
 */
function writeLintCache(root, tree, digest, result) {
  if (!cacheEnabled() || !root || !tree || !digest) return null;
  const phases = result && result.phases && typeof result.phases === 'object' ? result.phases : {};
  if (!Object.keys(phases).length) return null;
  const file = cacheFile(root, tree, digest);
  const existing = state.readJsonSafe(file);
  // Merge only into a record keyed the same way: a pre-fix record's phases are dropped, never kept.
  const prior = existing && existing.runKey === RUN_KEY && existing.phases ? existing.phases : {};
  const merged = { ...prior, ...phases };
  return state.writeJsonAtomic(file, { tree, digest, runKey: RUN_KEY, phases: merged, updated: new Date().toISOString() });
}

// --- run <-> record ---------------------------------------------------------------------------------

// The violation lines a run printed, in the record's own spelling. `violationLines` is the same reader
// `lintIdentity` uses, so a cached identity is the identity the run would have produced.
function identitiesOf(run) {
  return failureIdentity.violationLines(run && typeof run.output === 'string' ? run.output : '');
}

// A completed run -> its phase record. `null` for a run that reached no verdict (never started, timed
// out, or errored): caching "we do not know" as a phase status is how a slow host would freeze a green
// tree into a red one.
//
// The INCONCLUSIVE exit code (`triage.isInconclusiveStatus`, rc 3) reached no verdict either — an
// admission slot wait that expired runs no lint and prints no violation — so it is never stored. A
// stored 3 is what replayed the live `<sha>…` record as "introduced lint" on a re-tip with an
// unchanged tree; the readers below refuse such a record too, so an old one reads as absent.
//
// A phase whose run has some scripts that crashed on missing deps (`run.depsCrashed`,
// triage.js#markDepsCrashes) judged only PART of the tree. Its verdict stands for this job, but a stored
// record would carry no `depsCrashed` and be replayed as a whole-tree reading, so it is never stored.
function phaseOfRun(run) {
  if (!run || run.timedOut || run.error || typeof run.status !== 'number') return null;
  if (triage.isInconclusiveStatus(run.status)) return null;
  if (Array.isArray(run.depsCrashed) && run.depsCrashed.length) return null;
  return { status: run.status, identities: identitiesOf(run) };
}

// One chain's runs -> the failures that blame the tree and the phases that reached no verdict, from the
// ONE reading of a run's exit status. A run that did not finish — killed at the bound, a spawn error, or
// the INCONCLUSIVE exit — is `inconclusive`; every other non-zero status is a failure. A run the caller
// cannot produce is neither (it never ran). `runFor(entry)` returns the run (or undefined).
function splitChainRuns(entries, runFor) {
  const failures = [];
  const inconclusive = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const run = runFor(entry);
    if (!run) continue;
    if (run.timedOut || run.error || triage.isInconclusiveStatus(run.status)) { inconclusive.push(entry.phase); continue; }
    if (run.status !== 0) failures.push({ entry, run });
  }
  return { failures, inconclusive };
}

// The phase records of one multi-phase run (`{ phase: record }`), skipping the phases with no verdict.
// The run map is read through `triage.runKey` — the PHASE — exactly like every other reader: keyed by
// command, the ctm-lint and memda-lint entries (one shared command string, two projects) would collapse
// into a single record and a red ctm-lint would be stored as memda-lint's green.
function phasesOfRuns(entries, runs) {
  const phases = {};
  for (const entry of entries) {
    const record = phaseOfRun(runs && runs.get ? runs.get(triage.runKey(entry)) : null);
    if (record) phases[entry.phase] = record;
  }
  return phases;
}

// Store the phases of `[{ phase, run }]` that reached a verdict, and nothing for the ones that did not.
// The one writer both callers use, so "a timed-out run is not a stored verdict" is stated once.
function storePhases(root, tree, digest, pairs) {
  const phases = {};
  for (const { phase, run } of Array.isArray(pairs) ? pairs : []) {
    const record = phaseOfRun(run);
    if (record) phases[phase] = record;
  }
  return writeLintCache(root, tree, digest, { phases });
}

// A phase record -> the run-shaped object `triage.lintClassification` and `lintIdentity` read. The
// output is rebuilt in the spelling `failure-identity.violationLines` parses, so a cached red base
// classifies exactly as the live run did and a cached green one has no lines to match.
function runFromPhase(phase) {
  const identities = phase && Array.isArray(phase.identities) ? phase.identities : [];
  return {
    status: phase && typeof phase.status === 'number' ? phase.status : 0,
    timedOut: false,
    error: null,
    output: identities.map((line) => `  - ${line}`).join('\n'),
  };
}

// Does this record cover EVERY phase of the chain? A record written by a culprit probe carries one
// phase; serving it as the whole chain's verdict would skip the phases it never ran, so a partial
// record is a miss for the merged-tree run and a hit for the phase it does carry.
//
// A phase carrying the INCONCLUSIVE exit code is NOT a verdict — it judged nothing — so it does not
// cover the chain any more than a missing phase does. A record written before this rule (such as the
// live `<sha>…` one) therefore reads as absent and the chain runs again rather than replaying "we do
// not know" as a red.
function coversChain(chain, cached) {
  if (!cached || !cached.phases) return false;
  const entries = Array.isArray(chain) ? chain : [];
  if (!entries.length) return false;
  return entries.every((entry) => {
    const phase = cached.phases[entry.phase];
    return Boolean(phase) && typeof phase.status === 'number' && !triage.isInconclusiveStatus(phase.status);
  });
}

// The record's phase entry for one phase, or null. An INCONCLUSIVE phase is `null` for the same reason
// it is not stored: it is not a verdict.
function cachedPhase(root, tree, digest, phase) {
  if (!tree || !phase) return null;
  const cached = readLintCache(root, tree, digest);
  if (!cached) return null;
  const record = cached.phases[phase];
  return record && typeof record.status === 'number' && !triage.isInconclusiveStatus(record.status) ? record : null;
}

// The tree oid of a commit, or null when git cannot name it (a cache lookup with no tree is no lookup).
function treeOf(workdir, commit) {
  if (!workdir || !commit) return null;
  try {
    const res = runGitRaw(workdir, ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`]);
    return res.status === 0 ? (res.stdout.trim() || null) : null;
  } catch (error) {
    /* expected: an unresolvable commit means there is nothing to key a verdict by — the caller runs the
       chain exactly as it would with a cold cache */
    return null;
  }
}

module.exports = {
  CACHE_DIRNAME,
  cacheEnabled,
  cacheDir,
  cacheFile,
  scriptPaths,
  chainDigest,
  readLintCache,
  writeLintCache,
  phaseOfRun,
  phasesOfRuns,
  storePhases,
  runFromPhase,
  splitChainRuns,
  coversChain,
  cachedPhase,
  isInconclusiveStatus: triage.isInconclusiveStatus,
  treeOf,
};
