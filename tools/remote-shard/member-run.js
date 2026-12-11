#!/usr/bin/env node
'use strict';

// The MEMBER side of a distributed shard.
//
// An integrator ships an incremental git bundle + a JSON manifest (see ./hub-transport.js) and starts
// this script INSIDE the checked-out worktree of the shipped commit:
//
//   node <worktree>/bin/remote-shard/member-run.js --manifest <path> --worktree <path>
//
//   manifest = { v:1, project, family, files:[<project-relative path>], expected:{tree, ...} }
//
// It: (1) refuses a worktree whose tree is not the manifest's tree; (2) provisions node_modules per
// dependency tree, lockfile-keyed, exactly like the local gate script's `provision_tree_node_modules`
// (`npm ci` only); (3) runs the requested files with the SAME runner the local side uses for that
// project; (4) computes the binding with receipt.computeBinding on ITS OWN worktree (so node,
// platform and runnerSha are the member's); and (5) prints `REMOTE_SHARD_RECEIPT <json>` as its LAST
// stdout line.
//
// Exit codes: 0 whenever a receipt was produced — INCLUDING when tests failed (the per-file verdicts
// are in the receipt, and the integrator decides). Non-zero (3) only on an INFRASTRUCTURE failure
// (bad manifest, tree mismatch, dependency provisioning failed, the runner produced no result), where
// there is no receipt: the integrator then re-runs those files locally.
//
// Per-file results come from the runner's own MACHINE-READABLE receipt
// (`<PROJECT>_TEST_RESULT_PATH`, written by tools/test-result-schema.js), never by parsing TAP text.
// The runner is invoked with `--no-cache` so no row is a CACHED verdict.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { binDirName } = require('../../packages/shared/repo-root.js');
const { computeBinding, buildReceipt } = require('./receipt.js');
const { RECEIPT_MARKER, shardRunner } = require('./hub-transport.js');
const platformLedger = require('./platform-ledger.js');

// The one infrastructure exit code (the gate's "no test verdict was reached" code).
const INFRA_EXIT = 3;
// `npm ci`'s own ceiling for one tree; a hung install must not hold the shard forever.
const NPM_CI_TIMEOUT_MS = 15 * 60 * 1000;
// The per-tree node_modules cache, shared across shards on this member.
const DEPS_CACHE_REL = path.join('.cache', 'remote-shard', 'deps');

/** An infrastructure failure: no receipt can be produced, so the caller re-runs locally. */
function infraError(message) {
  return Object.assign(new Error(message), { infra: true });
}

/** `--manifest <path> --worktree <path>` (both required). */
function parseArgs(argv) {
  const out = { manifest: '', worktree: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--manifest') { out.manifest = String(value == null ? '' : value); i += 1; }
    else if (flag === '--worktree') { out.worktree = String(value == null ? '' : value); i += 1; }
  }
  if (!out.manifest) throw infraError('member-run: --manifest <path> is required');
  if (!out.worktree) throw infraError('member-run: --worktree <path> is required');
  return out;
}

function readManifest(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw infraError(`member-run: cannot read manifest ${file}: ${(error && error.message) || error}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw infraError('member-run: manifest is not an object');
  if (!Array.isArray(parsed.files)) throw infraError('member-run: manifest.files must be an array');
  if (!parsed.expected || typeof parsed.expected !== 'object') throw infraError('member-run: manifest.expected is missing');
  return parsed;
}

function gitTreeOf(worktree) {
  return String(execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' })).trim();
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** `cp -R --reflink=auto` on Linux, `cp -cR` on macOS (the local gate's own copy rule). */
function cloneTree(src, dst, platform = process.platform, spawn = spawnSync) {
  fs.rmSync(dst, { recursive: true, force: true });
  const args = platform === 'darwin' ? ['-cR', src, dst] : ['-R', '--reflink=auto', src, dst];
  const res = spawn('cp', args, { encoding: 'utf8' });
  if (res.error) throw infraError(`member-run: cp failed: ${res.error.message}`);
  if (res.status !== 0) throw infraError(`member-run: cp ${args.join(' ')} exited ${res.status}: ${(res.stderr || '').trim()}`);
}

/**
 * The ONE list of dependency trees is the shipped `tools/deps-doctor.js`'s exported TREE_SUBS, READ rather
 * than copied (tools/lib-tree-subs.sh learned this the hard way: three hand-kept copies had drifted). It
 * is read through a child `node -e`, exactly as tools/lib-tree-subs.sh reads it, so this file carries no
 * computed `require` of its own (the dynamic-require ratchet).
 */
const TREE_SUBS_READER = 'process.stdout.write(JSON.stringify(require(process.argv[1]).TREE_SUBS))';

function readTreeSubs(worktree, spawn = spawnSync) {
  // `<bin dir>/deps-doctor.js` — the name comes from the tree's own resolver (this module lives in
  // that tree, so its bin dir is the worktree's), never a literal: the OSS export renames `tools/`.
  const doctor = path.join(worktree, binDirName(__dirname), 'deps-doctor.js');
  const res = spawn(process.execPath, ['-e', TREE_SUBS_READER, doctor], { encoding: 'utf8' });
  if (res.error) throw infraError(`member-run: cannot read the dependency tree list: ${res.error.message}`);
  if (res.status !== 0) throw infraError(`member-run: cannot read the dependency tree list: ${String(res.stderr || '').trim()}`);
  let subs;
  try {
    subs = JSON.parse(String(res.stdout || ''));
  } catch (error) {
    throw infraError(`member-run: dependency tree list is not JSON: ${(error && error.message) || error}`);
  }
  if (!Array.isArray(subs) || subs.length === 0) throw infraError('member-run: dependency tree list is empty');
  return subs;
}

/**
 * Provision every dependency tree the runner needs, lockfile-keyed, `npm ci` only — a reimplementation
 * of the local gate script's `provision_tree_node_modules` in node. A tree with no lockfile is skipped, and a
 * failed `npm ci` is an infrastructure failure (no receipt).
 */
function provisionTreeModules(worktree, { log = () => {}, platform = process.platform, spawn = spawnSync, cacheRoot = path.join(os.homedir(), DEPS_CACHE_REL) } = {}) {
  const subs = readTreeSubs(worktree, spawn);
  for (const sub of subs) {
    const dir = sub ? path.join(worktree, sub) : worktree;
    const lock = path.join(dir, 'package-lock.json');
    if (!fs.existsSync(lock)) continue;
    const sha = sha256File(lock);
    const cache = path.join(cacheRoot, sha, 'node_modules');
    const target = path.join(dir, 'node_modules');
    if (fs.existsSync(cache)) {
      log(`member-run: ${sub || '.'} node_modules from cache ${sha.slice(0, 12)}`);
      cloneTree(cache, target, platform, spawn);
      continue;
    }
    log(`member-run: npm ci in ${sub || '.'} (cache miss ${sha.slice(0, 12)})`);
    const res = spawn('npm', ['ci'], { cwd: dir, encoding: 'utf8', timeout: NPM_CI_TIMEOUT_MS, stdio: 'inherit' });
    if (res.error) throw infraError(`member-run: npm ci failed in ${dir}: ${res.error.message}`);
    if (res.status !== 0) throw infraError(`member-run: npm ci exited ${res.status} in ${dir}`);
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.rmSync(cache, { recursive: true, force: true });
    cloneTree(target, cache, platform, spawn);
  }
}

function secondsFromRow(row) {
  const attempts = row && Array.isArray(row.attempts) ? row.attempts : [];
  let ms = 0;
  for (const attempt of attempts) {
    const d = attempt && Number(attempt.durationMs);
    if (Number.isFinite(d) && d > 0) ms += d;
  }
  return Math.round(ms / 100) / 10;
}

/**
 * Run the requested files with the project's own runner, then read its machine-readable per-file
 * result. Returns `[{ file, verdict:'pass'|'fail', attempts, seconds }]` in the REQUESTED order and
 * with the REQUESTED names (so the integrator's receipt compares byte-for-byte). A missing row for a
 * requested file is an infrastructure failure.
 */
function runFiles({ project, worktree, files, log = () => {}, spawn = spawnSync }) {
  const spec = shardRunner(project);
  const runnerAbs = path.join(worktree, spec.runnerRel);
  if (!fs.existsSync(runnerAbs)) throw infraError(`member-run: runner not found at ${runnerAbs}`);
  // The runner resolves its positional args against ITS OWN project directory
  // (packages/ctm/bin/run-test-suite.js: `path.resolve(ROOT, raw)` with ROOT = the project
  // dir; packages/agent/tests/run-hermetic.js: `path.resolve(root, file)`), which is exactly what the LOCAL
  // shard path hands it (packages/ctm/bin/lib/changed-shards.js passes project-relative
  // names). A manifest file is therefore PROJECT-relative: resolve it under the project dir the
  // runner runs in, never the repo root. A repo-root-relative spelling (the older form) still
  // resolves when it is the only one on disk, so that form is not broken either.
  const runnerRoot = path.join(worktree, spec.projectDirRel);
  const resolveRequested = (file) => {
    if (path.isAbsolute(file)) return path.normalize(file);
    const underProject = path.join(runnerRoot, file);
    return fs.existsSync(underProject) ? underProject : path.join(worktree, file);
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-shard-run-'));
  const resultPath = path.join(tmp, 'result.json');
  const absFiles = files.map(resolveRequested);
  const env = { ...process.env, [spec.resultEnv]: resultPath };
  try {
    log(`member-run: ${spec.runnerRel} --no-cache ${files.length} file(s)`);
    const res = spawn(process.execPath, [runnerAbs, '--no-cache', ...absFiles], { cwd: worktree, env, stdio: 'inherit' });
    if (res.error) throw infraError(`member-run: runner could not start: ${res.error.message}`);
    let receipt = null;
    try {
      receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    } catch (error) {
      throw infraError(`member-run: runner wrote no usable result (${(error && error.message) || error})`);
    }
    // The runner records `tests[].file` relative to ITS OWN project root (e.g. `tests/a.test.js` for
    // ctm — the same key packages/ctm/lib/landing/warm.js looks rows up by), while the files in
    // the manifest are project-relative too. Normalize both to an absolute path under the worktree,
    // and accept either spelling (project-relative, repo-root-relative, or an absolute echo of the
    // path we passed), so a form difference degrades to a match instead of a bogus "no result row".
    const keysFor = (file) => (path.isAbsolute(file)
      ? [path.normalize(file)]
      : [path.resolve(runnerRoot, file), path.resolve(worktree, file)]);
    const byAbs = new Map();
    for (const row of Array.isArray(receipt.tests) ? receipt.tests : []) {
      if (!row || typeof row.file !== 'string') continue;
      for (const key of keysFor(row.file)) byAbs.set(key, row);
    }
    const out = [];
    for (const file of files) {
      const row = byAbs.get(resolveRequested(file));
      if (!row) throw infraError(`member-run: runner produced no result row for ${file}`);
      out.push({
        file,
        // A PASS counts only as PASS; FLAKY/QUARANTINED/SKIPPED/CANCELLED/INCONCLUSIVE all re-run
        // locally, where the local verdict decides. `--no-cache` keeps CACHED out of the picture.
        verdict: row.verdict === 'PASS' ? 'pass' : 'fail',
        attempts: Array.isArray(row.attempts) && row.attempts.length ? row.attempts.length : 1,
        seconds: secondsFromRow(row),
      });
    }
    return out;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The per-file input digests for a shard, computed on the MEMBER's OWN worktree (the shipped tree)
 * so the coordinator can compare them against its own digests for the same files. Best effort: any
 * failure yields a null digest for the affected files and is REPORTED -- a missing digest only means
 * the file cannot be accepted by platform neutrality, and the coordinator re-runs it locally.
 */
function memberDigests({ project, worktree, files, log = () => {} }) {
  const spec = shardRunner(project);
  try {
    return platformLedger.fileDigests(files, {
      repoRoot: worktree,
      projectRoot: path.join(worktree, spec.projectDirRel),
      project,
      log,
    });
  } catch (error) {
    // REPORT: best-effort by design; every file simply stays unproven.
    log(`member-run: digest computation failed: ${(error && error.message) || error}`);
    return null;
  }
}

/** The whole member run: returns the receipt to print, or throws an infra error (no receipt). */
function runMemberShard({ manifestFile, worktree, log = () => {}, provision = provisionTreeModules, run = runFiles, digests = memberDigests } = {}) {
  const manifest = readManifest(manifestFile);
  const spec = shardRunner(manifest.project);

  // (1) The worktree MUST be the shipped tree, or nothing about the result is bound to the request.
  const tree = gitTreeOf(worktree);
  if (tree !== manifest.expected.tree) {
    throw infraError(`member-run: worktree tree ${tree} is not the manifest tree ${manifest.expected.tree}`);
  }

  provision(worktree, { log });

  const files = manifest.files.slice();
  const rows = files.length ? run({ project: manifest.project, worktree, files, log }) : [];

  // Attach the per-file input digest the coordinator compares inputs by. A row whose digest cannot
  // be established carries NO `inputDigest` field at all (it reads as "unproven" on the coordinator
  // side, which refuses it); a resolvable digest is attached verbatim. verifyReceipt ignores this
  // field, so the receipt binding is unchanged.
  if (rows.length && typeof digests === 'function') {
    const map = digests({ project: manifest.project, worktree, files, log });
    if (map && typeof map.get === 'function') {
      for (const row of rows) {
        const digest = map.get(row.file);
        if (typeof digest === 'string' && digest) row.inputDigest = digest;
      }
    }
  }

  // The binding is computed on THIS worktree, so node/platform are the member's own.
  const binding = computeBinding({
    repoRoot: worktree,
    tree,
    runnerPath: spec.runnerRel,
    projects: spec.lockProjects,
  });
  return buildReceipt(binding, rows);
}

function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${(error && error.message) || error}\n`);
    return INFRA_EXIT;
  }
  const log = (line) => process.stderr.write(`${line}\n`);
  let receipt;
  try {
    receipt = runMemberShard({ manifestFile: args.manifest, worktree: args.worktree, log });
  } catch (error) {
    process.stderr.write(`member-run: ${(error && error.message) || error}\n`);
    return INFRA_EXIT;
  }
  // The marker line MUST be the last line on stdout.
  process.stdout.write(`${RECEIPT_MARKER}${JSON.stringify(receipt)}\n`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  INFRA_EXIT,
  TREE_SUBS_READER,
  parseArgs,
  readManifest,
  gitTreeOf,
  sha256File,
  cloneTree,
  readTreeSubs,
  provisionTreeModules,
  runFiles,
  memberDigests,
  runMemberShard,
  main,
};
