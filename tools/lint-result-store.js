#!/usr/bin/env node
'use strict';

// The CONTENT-KEYED LINT RESULT STORE.
//
// Why this exists. Every `npm run lint`, commit-gate lint phase, landing admission and verifier
// re-ran every chain entry, even when nothing the entry reads had changed: a full
// serial lint of one chain costs minutes of CPU plus a host broker grant. The landing tree-keyed cache
// (packages/ctm/lib/landing/lint-cache.js) is keyed on the whole tree oid, and every commit
// changes the tree -- so one record per tree, zero hits. But a commit touches the traced
// inputs of only a fraction of entries on average, so the rest could
// be served from a store keyed on exactly what each script reads.
//
// The key is content, not time and not the tree:
//   key = sha256("lint-result/v2\0" + projectDir + "\0" + argv.join("\0") + "\0" + nodeMajor + "\0"
//                + closureDigest + "\0" + inputsDigest)
//   * projectDir -- WHERE the entry runs, repo-root relative (`packages/ctm`, `packages/agent`, `.`;
//     the absolute cwd outside the tree). It is part of the key because argv alone is not the entry:
//     the ctm, agent and shared chains run the SAME argv (`node ../../tools/file-size-lint.js --config
//     lint/file-size.config.json`) from their own directories, and when the entry's `inputs` cover the
//     whole tree -- `["**"]` is what the chain declares when it declares none -- the argv files it
//     names are already in the digest, so nothing in the key moved with the project and all three
//     replayed ONE record: the agent and shared chains
//     reprinted the ctm chain's findings, and their own verdicts were never measured.
//   * closureDigest -- the script file itself (the first argv element ending in `.js`, resolved
//     against the entry's cwd) plus its transitive static relative-require closure. The require
//     edges come from tools/test-impact-graph.js's own parser (`parseFile`), never from a second
//     require scanner.
//   * inputsDigest -- every repo file matching the entry's declared `inputs` globs (repo-root
//     relative; `["**"]` when the chain declares none), plus the files named after `--config`,
//     `--baseline` or `--project-root` in argv.
//   * blob ids -- ONE `git ls-files -s -z` plus ONE `git status --porcelain=v1 -z
//     --untracked-files=all` per run: the index blob id for a tracked, clean file; ONE
//     `git hash-object --stdin-paths` batch for the modified/untracked ones; `'deleted'` for a file
//     the status reports as gone. Outside a git work tree there is no key at all, and every entry
//     runs exactly as it did before this module existed.
//
// What is never stored: a run that timed out, was killed by a signal, failed to spawn, or FAILED on a
// module that could not be loaded (the host's install, not the tree) (a cached
// failure would be served as a real verdict later), and a run whose stdout or stderr would not fit
// MAX_OUTPUT_BYTES. An unreadable or unparseable record is a MISS and is overwritten.
//
// The record is `<git-common-dir>/lint-results/<key>.json`, written through a temp file in the same
// directory plus `fs.renameSync` (the atomicity rule: a reader sees the old record or the new one,
// never half of either). Retention is in this module too: every serve stamps the record's own
// ATIME as its hit mark (`stampHit`), `stats` reports the last-use histogram, and `pruneStore` evicts
// by `max(atime, mtime)` -- see the constants below for the measured reasoning.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseFile, globRe } = require('./test-impact-graph.js');
const { GIT_CONTEXT_ENV_KEYS } = require('./git-test-env.js');

const STORE_DIRNAME = 'lint-results';
// v1 -> v2: the key gained the entry's project directory. Every v1 record is stale by
// construction (the formula changed), so the namespace moves with it and no reader can mistake a v1
// record for a v2 one.
const KEY_NAMESPACE = 'lint-result/v2';
const STORE_VERSION = 1;
const DELETED = 'deleted';
// The chain entries whose argument names a file the entry READS: a change to any of them is a change
// to the entry's inputs even when no declared glob covers it.
const ARGV_FILE_FLAGS = Object.freeze(['--config', '--baseline', '--project-root']);
// The largest observed lint FAIL output is well under this cap. A record above it is not stored rather
// than stored truncated: a cut transcript would be replayed later as if it were the whole failure.
const MAX_OUTPUT_BYTES = 262144;

// --- retention: hits and pruning ----------------------------------------------------------------
//
// The store had no retention rule at all, and the mount's own atime is not a usable hit signal.
// With the volume mounted `relatime`, atime > mtime means "read at least once
// after the write", but many of those atimes arrive in a single bulk scan, so a mount atime is a scan
// artifact as often as a hit. The store therefore
// records its OWN hits: a serve moves the record's atime forward (never its mtime, which is the write
// time `stats` reports, and never its bytes), throttled to one stamp per record per hour.
//
// maxIdleMs -- every observed first hit arrived well within a working day of its write.
// 72 h covers that by a wide margin, a branch left untouched over a weekend, and the landing
// queue's p90 ETA many times over, while still bounding a record that is never served again.
const DEFAULT_MAX_IDLE_MS = 72 * 60 * 60 * 1000;
// maxBytes -- a few days of writes at the observed rate, so an unattended gate run keeps its
// records before the size cap has to evict anything.
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
// A hot entry served every minute costs one utimes per hour, not one per run.
const HIT_STAMP_THROTTLE_MS = 60 * 60 * 1000;
// This module's own names (`writeRecord`): `<64 hex>.json`, and the temp spelling
// `.<64 hex>.<pid>.<uuid>.tmp` a writer uses between `writeFileSync` and `renameSync`.
const RECORD_NAME_RE = /^[0-9a-f]{64}\.json$/;
const TEMP_NAME_RE = /^\.[0-9a-f]{64}\.\d+\.[0-9a-f-]{36}\.tmp$/;
// A temp file this old is a writer that died between its write and its rename.
const STALE_TEMP_MS = 60 * 60 * 1000;

// On in source, off only when the operator says so. Read per call, so a long-lived runner and
// a test in the same process each see the environment their own run was started with.
function cacheEnabled(env = process.env) {
  return env.LINT_RESULT_CACHE !== '0';
}

// git exports GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE/... into everything it spawns, including the
// commit gate's hook chain, and `git -C <dir>` with an inherited GIT_DIR describes a DIFFERENT
// repository than the caller named (tools/git-test-env.js documents the incident). The
// snapshot and the store must always describe the tree the caller handed in, so every plumbing call
// here runs with the git context environment removed.
function gitEnv(base = process.env) {
  const env = { ...base };
  for (const key of GIT_CONTEXT_ENV_KEYS) delete env[key];
  return env;
}

function git(dir, args, options = {}) {
  return spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: gitEnv(), ...options,
  });
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    /* expected: a path the store cannot stat is simply not a file it can hash */
    return false;
  }
}

/** The repository root `dir` is inside, or null outside a git work tree. */
function repoTopLevel(dir) {
  const res = git(dir, ['rev-parse', '--show-toplevel']);
  if (res.error || res.status !== 0) return null;
  const root = String(res.stdout || '').trim();
  return root || null;
}

/** `git rev-parse --git-common-dir`, absolute; null when git cannot answer. */
function gitCommonDir(repoRoot) {
  const absolute = git(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!absolute.error && absolute.status === 0) {
    const value = String(absolute.stdout || '').trim();
    if (value) return value;
  }
  // Pre-2.31 git has no --path-format: the same answer, resolved by hand against the root it was
  // asked about (git prints either an absolute path or one relative to the working directory).
  const plain = git(repoRoot, ['rev-parse', '--git-common-dir']);
  if (plain.error || plain.status !== 0) return null;
  const value = String(plain.stdout || '').trim();
  return value ? path.resolve(repoRoot, value) : null;
}

/** The store directory for a repository (`<git-common-dir>/lint-results`), or null outside a tree. */
function storeDir(repoRoot) {
  const common = gitCommonDir(repoRoot);
  return common ? path.join(common, STORE_DIRNAME) : null;
}

// --- the START-ORDER history index ---------------------------------------------------------------
//
// A store record is keyed by CONTENT, so a new tree's key misses and no record can ever say "this
// entry is the slow one". The worker pool therefore needs a second, content-INDEPENDENT index:
// `<store>/durations.json`, keyed by the entry's command (`argv.join(' ')`) and holding the LAST
// measured wall time of each entry (`{ ms, at }`). tools/lint-parallel.js reads it before dispatch to
// start its longest entry first, then merges this run's live times back in.
//
// It is a HINT, never a verdict: a missing or unreadable file is simply "no history", a corrupt one
// is reported ONCE on stderr, and neither can change a run's exit code. The store directory has one
// owner, so these helpers live here beside `storeDir`.
const DURATIONS_FILENAME = 'durations.json';

function durationsPath(dir) {
  return path.join(dir, DURATIONS_FILENAME);
}

// Report corruption once per PROCESS, on the reasoning `hitStampFailureReported` uses: a run reads
// the index once, so this keeps a long-lived process from flooding stderr over one broken file.
let durationsCorruptReported = false;

function reportCorruptDurations(file, detail) {
  if (durationsCorruptReported) return;
  durationsCorruptReported = true;
  /* REPORT: the start-order hint is dropped; the run's own verdict is untouched */
  console.error(`[lint-result-store] ignoring corrupt durations index ${file}: ${detail}`);
}

/**
 * The durations index at `<dir>/durations.json`: `{ "<argv joined by ' '>": { ms, at } }`. A missing
 * file is `{}` (silently, the first run of a store has no history); an unreadable, unparseable or
 * non-object one is `{}` and ONE stderr line. Never throws.
 */
function readDurations(dir) {
  if (!dir) return {};
  const file = durationsPath(dir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    /* expected: a store with no history yet */
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    reportCorruptDurations(file, (error && error.message) || 'unparseable');
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    reportCorruptDurations(file, 'not a JSON object');
    return {};
  }
  return parsed;
}

/**
 * `existing` with every LIVE result's wall time merged in. `live` is an array of raw run results
 * (`{ argv, ms }`); a run served from the result store never reached the pool and is simply not
 * passed here, so a cached result cannot rewrite the history it did not measure. Pure.
 */
function mergeDurations(existing, live, now = Date.now()) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const merged = { ...base };
  const at = new Date(now).toISOString();
  for (const result of Array.isArray(live) ? live : []) {
    if (!result || !Array.isArray(result.argv) || !result.argv.length) continue;
    const ms = result.ms;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) continue;
    merged[result.argv.join(' ')] = { ms, at };
  }
  return merged;
}

/**
 * Write the durations index atomically: a temp file in the same directory plus ONE `fs.renameSync`,
 * the rule `writeRecord` uses. The temp name is deliberately NOT the record temp spelling, so the
 * store's own pruning never mistakes it for a record it may remove. Best-effort by design -- losing
 * the hint costs a future run its start order, never this run's verdict.
 */
function writeDurations(dir, durations) {
  if (!dir) return false;
  const tmp = path.join(dir, `.${DURATIONS_FILENAME}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(durations)}\n`);
    fs.renameSync(tmp, durationsPath(dir));
    return true;
  } catch {
    /* expected: best-effort hint -- a lost ordering hint costs a future start order, never a verdict */
    try { fs.unlinkSync(tmp); } catch { /* expected: the temp file may never have existed */ }
    return false;
  }
}

/**
 * One `git ls-files -s -z` + one `git status --porcelain=v1 -z --untracked-files=all`, shared by
 * every entry of a run: `{ root, blobs: Map<relPath, blobId|'deleted'> }`, or null outside a git
 * work tree (where there is no key and every script runs as today).
 *
 * @param {string} dir  any directory inside the tree being linted
 */
function treeSnapshot(dir) {
  const root = repoTopLevel(dir);
  if (!root) return null;
  const listed = git(root, ['ls-files', '-s', '-z']);
  if (listed.error || listed.status !== 0) return null;
  const blobs = new Map();
  for (const record of String(listed.stdout || '').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    const rel = record.slice(tab + 1);
    if (!rel || !meta[1]) continue;
    blobs.set(rel, meta[1]);
  }
  const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status.error || status.status !== 0) return null;
  const dirty = [];
  const records = String(status.stdout || '').split('\0');
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.length < 4) continue;
    const head = record[0];
    const worktree = record[1];
    const rel = record.slice(3);
    // `-z` puts a rename/copy's ORIGINAL path in the next NUL-terminated field; it is not an entry.
    if (head === 'R' || head === 'C') index += 1;
    if (!rel) continue;
    if (head === 'D' || worktree === 'D') { blobs.set(rel, DELETED); continue; }
    // An untracked directory (a nested repository) is reported with a trailing slash: not a file.
    if (head === '?') { if (!rel.endsWith('/')) dirty.push(rel); continue; }
    // The worktree bytes differ from the index blob (`y` is M/T). An index-only change (x = M/A/T)
    // already has the right content in `ls-files`.
    if (worktree === 'M' || worktree === 'T') dirty.push(rel);
  }
  const hashed = dirty.filter((rel) => isFile(path.join(root, rel)));
  if (hashed.length) {
    const batch = git(root, ['hash-object', '--stdin-paths'], { input: `${hashed.join('\n')}\n` });
    const ids = batch.error || batch.status !== 0 ? [] : String(batch.stdout || '').split('\n');
    hashed.forEach((rel, index) => {
      const id = String(ids[index] || '').trim();
      blobs.set(rel, id || 'unknown');
    });
  }
  return { root, blobs };
}

/**
 * The snapshot of a COMMIT TREE -- one `git ls-tree -r -z <rev>` and nothing else. A
 * commit tree has no dirty files and no deletions, so the index pass and the status pass
 * `treeSnapshot` needs would both be no-ops here; this is the cheaper, stricter source for the base
 * side of the differential verdict (`tools/lint-parallel.js --base`). The result is the same
 * `{ root, blobs: Map<relPath, blobId> }` shape `entryKey` consumes, so a base result and a head
 * result of one entry are keyed by exactly the same rule.
 *
 * `dir` is any directory inside the repository that holds `rev` (the materialized base checkout), so
 * the store directory -- `<git-common-dir>/lint-results` -- is the SAME store the head run keyed in.
 *
 * @param {string} dir  any directory inside the tree whose repository holds `rev`
 * @param {string} rev  a commit-ish (a resolved sha, `HEAD~1`, ...); its tree is what is read
 * @returns {{root: string, blobs: Map<string, string>}|null} null outside a git work tree, or when
 *          git cannot list the tree -- callers must treat that as "no base result", never as green.
 */
function treeSnapshotForRev(dir, rev) {
  const root = repoTopLevel(dir);
  if (!root) return null;
  const listed = git(root, ['ls-tree', '-r', '-z', String(rev)]);
  if (listed.error || listed.status !== 0) return null;
  const blobs = new Map();
  for (const record of String(listed.stdout || '').split('\0')) {
    if (!record) continue;
    // `<mode> SP <type> SP <oid> TAB <path>`; only blobs are files an entry's inputs can match (a
    // gitlink names a submodule's commit, which this tree does not contain).
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    const rel = record.slice(tab + 1);
    if (!rel || meta[1] !== 'blob' || !meta[2]) continue;
    blobs.set(rel, meta[2]);
  }
  return { root, blobs };
}

/** The repo-root-relative, `/`-separated name of an absolute path, or null when it is outside. */
function toRel(abs, repoRoot) {
  const rel = path.relative(repoRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

// A file the snapshot does not describe (outside the tree, or gitignored): its git blob id, computed
// from the bytes on disk. Only a change DETECTOR -- `inputsDigest` never needs git's own object
// format, only a value that moves when the bytes move.
function contentBlobId(abs) {
  try {
    const buf = fs.readFileSync(abs);
    return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
  } catch {
    /* REPORT: an unreadable file is a marker in the key, never a throw out of a cache lookup */
    return 'unreadable';
  }
}

function blobFor(abs, repoRoot, snapshot) {
  const rel = toRel(abs, repoRoot);
  if (rel !== null && snapshot.blobs.has(rel)) return snapshot.blobs.get(rel);
  return isFile(abs) ? contentBlobId(abs) : 'missing';
}

// The script's own path: the FIRST argv element ending in `.js`, resolved against the entry's cwd.
// A command with no `.js` token has no closure, and that is a key over zero files, not a miss.
function scriptPathOf(argv, cwd) {
  for (const token of argv) {
    if (typeof token === 'string' && token.endsWith('.js')) return path.resolve(cwd, token);
  }
  return null;
}

// A relative require specifier resolved inside the repo: the module itself, then its `.js`/`.cjs`/
// `.mjs`/`.json` spellings, then its `index.js`. A bare specifier (a package or a builtin) is not a
// repo file and is not followed -- `parseFile`'s edges are unresolved, exactly as the graph uses them.
function resolveRelativeRequire(fromAbs, spec, repoRoot) {
  if (typeof spec !== 'string' || !spec) return null;
  if (!(spec.startsWith('./') || spec.startsWith('../'))) return resolveWorkspaceRequire(fromAbs, spec, repoRoot);
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.json`, path.join(base, 'index.js')];
  for (const candidate of candidates) {
    if (toRel(candidate, repoRoot) === null) continue;
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * A BARE specifier that names one of this repository's own workspace packages (`@memda/shared/x` in
 * the OSS export, where packages/shared is linked into node_modules): the file it resolves to, real
 * path, when that file is inside the repository and outside every node_modules/ directory. A
 * third-party dependency (its real path is under node_modules/) and a builtin are not the script's
 * source and answer null, exactly as before. Without this the export's closure stopped at the
 * package-name require that replaces the tools checkout's `../../shared/x`, so the closure -- and the
 * store's key -- missed a file the entry runs (caught by the lint-input-honesty test).
 */
function resolveWorkspaceRequire(fromAbs, spec, repoRoot) {
  if (spec.startsWith('node:') || path.isAbsolute(spec)) return null;
  let resolved;
  try {
    resolved = require.resolve(spec, { paths: [path.dirname(fromAbs)] });
  } catch {
    /* expected: an optional or absent dependency resolves to nothing, which adds no closure member */
    return null;
  }
  if (!path.isAbsolute(resolved)) return null; // HANDLE: a builtin module name resolves to itself
  let real;
  let realRoot;
  try {
    real = fs.realpathSync(resolved);
    realRoot = fs.realpathSync(repoRoot);
  } catch {
    /* expected: a path that vanished between resolve and realpath is not a closure member */
    return null;
  }
  const rel = toRel(real, realRoot);
  if (rel === null || rel.split('/').includes('node_modules')) return null;
  return isFile(real) ? real : null;
}

/**
 * The script file and its transitive static relative-require closure, as absolute paths. The require
 * edges come from tools/test-impact-graph.js's parser, so this module never grows a second scanner.
 */
function scriptClosure(scriptAbs, repoRoot) {
  const closure = new Set();
  if (!scriptAbs || !isFile(scriptAbs)) return closure;
  const queue = [scriptAbs];
  while (queue.length) {
    const file = queue.shift();
    if (closure.has(file)) continue;
    closure.add(file);
    // Only a JS file has require edges to follow; a `.json` closure member is a leaf.
    if (path.extname(file) !== '.js') continue;
    let source;
    try {
      source = fs.readFileSync(file, 'utf8');
    } catch {
      /* expected: a file that vanished mid-run contributes its name and stops the walk */
      continue;
    }
    let parsed;
    try {
      parsed = parseFile(path.relative(repoRoot, file), source);
    } catch (error) {
      /* REPORT: a parse failure has no edges; the file's own bytes are still in the digest */
      parsed = { edges: [] };
    }
    for (const spec of parsed.edges || []) {
      const resolved = resolveRelativeRequire(file, spec, repoRoot);
      if (resolved && !closure.has(resolved)) queue.push(resolved);
    }
  }
  return closure;
}

/** The files named after `--config`/`--baseline`/`--project-root` in argv, resolved against cwd. */
function argvFiles(argv, cwd) {
  const files = [];
  for (let index = 0; index < argv.length - 1; index += 1) {
    if (!ARGV_FILE_FLAGS.includes(argv[index])) continue;
    const value = argv[index + 1];
    if (typeof value !== 'string' || !value || value.startsWith('--')) continue;
    const abs = path.resolve(cwd, value);
    try {
      if (fs.statSync(abs).isDirectory()) continue;
    } catch {
      /* expected: a missing file is still a key input, named by its path */
    }
    files.push(abs);
  }
  return files;
}

// `(path, blobId)` pairs, sorted by path -- the one serialization both digests use.
function digestPairs(pairs) {
  const hash = crypto.createHash('sha256');
  const sorted = [...pairs].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [rel, blob] of sorted) hash.update(`${rel}\0${blob}\n`);
  return hash.digest('hex');
}

function closureDigestFor(argv, cwd, repoRoot, snapshot) {
  const script = scriptPathOf(argv, cwd);
  const closure = scriptClosure(script, repoRoot);
  return digestPairs([...closure].map((abs) => [toRel(abs, repoRoot) || abs, blobFor(abs, repoRoot, snapshot)]));
}

function inputsDigestFor({ argv, cwd, repoRoot, inputs, snapshot }) {
  const globs = (Array.isArray(inputs) && inputs.length ? inputs : ['**'])
    .filter((glob) => typeof glob === 'string' && glob)
    .map((glob) => globRe(glob));
  const pairs = new Map();
  for (const [rel, blob] of snapshot.blobs) {
    if (globs.some((re) => re.test(rel))) pairs.set(rel, blob);
  }
  for (const abs of argvFiles(argv, cwd)) {
    pairs.set(toRel(abs, repoRoot) || abs, blobFor(abs, repoRoot, snapshot));
  }
  return digestPairs([...pairs.entries()]);
}

/**
 * The directory an entry RUNS IN, as the key records it: repo-root relative and `/`-separated when
 * the directory is inside the tree (the root itself is `.`), the absolute path otherwise. Two chains
 * in one repository run the same argv from two directories, and the pairs they digest are not the
 * same entry -- see the header.
 */
function projectDirOf(cwd, repoRoot) {
  const abs = path.resolve(cwd);
  const root = path.resolve(repoRoot);
  if (abs === root) return '.';
  return toRel(abs, root) || abs;
}

/** The key formula from the header: the sha256 of the namespace, the entry's project directory, the argv, the node
 * major and the two digests. */
function resultKey({ argv, projectDir, nodeMajor, closureDigest, inputsDigest }) {
  const hash = crypto.createHash('sha256');
  hash.update(KEY_NAMESPACE);
  hash.update('\0');
  // Always written, empty string included: the component is positional, so a caller that cannot name
  // its directory still produces the same SHAPE of key every other caller produces.
  hash.update(typeof projectDir === 'string' ? projectDir : '');
  hash.update('\0');
  hash.update(argv.join('\0'));
  hash.update('\0');
  hash.update(String(nodeMajor));
  hash.update('\0');
  hash.update(closureDigest);
  hash.update('\0');
  hash.update(inputsDigest);
  return hash.digest('hex');
}

/**
 * The key of one chain entry in one tree, or null when there is no snapshot to key against (outside
 * a git work tree). Pure given its arguments: the same entry IN THE SAME DIRECTORY, with the same
 * `inputs` and the same tree bytes, always produces the same key.
 */
function entryKey({ argv, cwd, repoRoot, inputs, snapshot }) {
  if (!snapshot) return null;
  const root = repoRoot || snapshot.root;
  return resultKey({
    argv,
    projectDir: projectDirOf(cwd, root),
    nodeMajor: process.versions.node.split('.')[0],
    closureDigest: closureDigestFor(argv, cwd, root, snapshot),
    inputsDigest: inputsDigestFor({ argv, cwd, repoRoot: root, inputs, snapshot }),
  });
}

function recordPath(dir, key) {
  return path.join(dir, `${key}.json`);
}

// A hit that cannot be stamped is still a hit. Report the FIRST failure of this process once, never
// once per record: a store this process may not write would otherwise print a line per entry per run.
let hitStampFailureReported = false;

/**
 * Record that the record at `<dir>/<key>.json` was SERVED. The atime moves to `now`; the mtime (the
 * write time `stats` reports) and the bytes stay exactly as they were, so a hit never rewrites a
 * record and never changes a run's result. Throttled: a record whose atime is already inside the last
 * hour is left alone. Returns whether the file's times were actually written.
 */
function stampHit(dir, key, now = Date.now()) {
  if (!dir || !key) return false;
  const file = recordPath(dir, key);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    /* expected: the record vanished (another process pruned it) between the read and the stamp */
    return false;
  }
  // A symlink or a directory is not a record this store wrote, so its times are not ours to move.
  if (!stat.isFile()) return false;
  if (now - Number(stat.atimeMs || 0) < HIT_STAMP_THROTTLE_MS) return false;
  try {
    // Seconds as a Number, not a Date: a Date floors mtimeMs to a whole millisecond, so on a
    // filesystem with sub-millisecond times (APFS) the stamp would move the write time ~1 ms back.
    fs.utimesSync(file, now / 1000, stat.mtimeMs / 1000);
    return true;
  } catch (error) {
    /* REPORT: one line per process; the run's own result is already decided and never changes */
    if (!hitStampFailureReported) {
      hitStampFailureReported = true;
      console.error(`[lint-result-store] could not stamp hit on ${file}: ${error && error.message}`);
    }
    return false;
  }
}

/** The last time a record was written OR served: the one ordering pruning uses. Pure. */
function lastUse(stat) {
  return Math.max(Number(stat.atimeMs) || 0, Number(stat.mtimeMs) || 0);
}

/**
 * The stored record for `key`, or null: missing, unreadable, unparseable, written by another store
 * version or keyed differently -- every one of those is a MISS, and the next successful run
 * overwrites the file.
 */
function readRecord(dir, key) {
  if (!dir || !key) return null;
  let raw;
  try {
    raw = fs.readFileSync(recordPath(dir, key), 'utf8');
  } catch {
    /* expected: nothing stored under this key yet */
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* REPORT: a torn record is a miss, never a verdict; the next run rewrites it */
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.v !== STORE_VERSION || parsed.key !== key) return null;
  if (typeof parsed.status !== 'number' || !Number.isInteger(parsed.status)) return null;
  if (typeof parsed.stdout !== 'string' || typeof parsed.stderr !== 'string') return null;
  // A record written before the env-crash refusal existed is a miss, never a cached FAIL.
  if (isEnvCrash(parsed)) return null;
  // This record is about to be SERVED, so this is the moment a hit is recorded (throttled, and
  // never fatal -- see `stampHit`).
  stampHit(dir, key);
  return parsed;
}

/**
 * Store one result atomically: a temp file in the same directory plus `fs.renameSync`, so two
 * concurrent writers of the same key can never produce a half-written record. Best-effort
 * by design -- a store directory that cannot be written loses a cache hit, never a lint verdict.
 */
function writeRecord(dir, key, record) {
  if (!dir || !key) return false;
  const tmp = path.join(dir, `.${key}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({ v: STORE_VERSION, key, ...record })}\n`);
    fs.renameSync(tmp, recordPath(dir, key));
    return true;
  } catch (error) {
    /* REPORT: the run's own result is already reported; losing the store write is not a lint failure */
    try { fs.unlinkSync(tmp); } catch { /* expected: the temp file may never have existed */ }
    return false;
  }
}

/**
 * Can this run's result be stored at all? A run that timed out, was killed by a signal, failed to
 * spawn or reached no numeric exit status proves nothing about the tree, and a transcript above
 * MAX_OUTPUT_BYTES would be replayed truncated. Both are MISSES forever rather than cached verdicts.
 */
// A FAIL whose transcript says a module could not be
// loaded is the host's install, not the tree. Landing worktrees with no `node_modules` stored
// `Cannot find module 'acorn-walk'` and `acorn/acorn-walk is not installed in …node_modules` FAILs,
// and later runs on a healthy tree served them as cached verdicts. Such a run is never
// stored, and a record that already holds one is a miss. Refusing to cache costs one re-run; a
// genuine missing-module bug in the tree then simply fails live every time.
const ENV_CRASH = /\bMODULE_NOT_FOUND\b|\bERR_MODULE_NOT_FOUND\b|Cannot find module '|Cannot find package '|is not installed in \S*node_modules/;

function isEnvCrash(result) {
  if (!result || typeof result !== 'object' || result.status === 0) return false;
  return ENV_CRASH.test(`${result.stdout || ''}\n${result.stderr || ''}`);
}

function isStorable(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.timedOut || result.signal || result.error || result.killed || result.spawnFailed) return false;
  if (typeof result.status !== 'number' || !Number.isInteger(result.status)) return false;
  if (isEnvCrash(result)) return false;
  if (Buffer.byteLength(String(result.stdout || ''), 'utf8') > MAX_OUTPUT_BYTES) return false;
  if (Buffer.byteLength(String(result.stderr || ''), 'utf8') > MAX_OUTPUT_BYTES) return false;
  return true;
}

/**
 * The single entry point that executes or serves one chain entry: gate-base-red.js's base lint
 * calls this so a stored result for the base tree is used without spawning, and a miss is run by the
 * caller's own runner (which keeps its own timeout) and stored when it qualifies.
 *
 * @param {object}   o
 * @param {string[]} o.argv      the entry's command argv (the key's argv)
 * @param {string}   o.cwd       the directory the entry runs in
 * @param {object}   o.snapshot  treeSnapshot(repoRoot) for the tree the entry runs against
 * @param {string}   o.dir       the store directory (null: run as today, store nothing)
 * @param {string[]} [o.inputs]  the entry's declared globs; default ['**']
 * @param {Function} o.run       async () => the raw run result to store on a miss
 * @returns {Promise<{status:number, ms:number, stdout:string, stderr:string, cached:boolean, key:string|null}>}
 *          plus whatever the raw run result carried (`error`/`signal`/`timedOut`) on a miss.
 */
async function lintResult({ argv, cwd, snapshot, dir, inputs, run }) {
  const key = cacheEnabled() && snapshot && dir
    ? entryKey({ argv, cwd, repoRoot: snapshot.root, inputs, snapshot })
    : null;
  if (key) {
    const record = readRecord(dir, key);
    if (record) {
      return { status: record.status, ms: record.ms, stdout: record.stdout, stderr: record.stderr, cached: true, key };
    }
  }
  const result = (await run()) || {};
  if (key && isStorable(result)) {
    writeRecord(dir, key, {
      argv,
      status: result.status,
      ms: typeof result.ms === 'number' ? result.ms : 0,
      stdout: String(result.stdout || ''),
      stderr: String(result.stderr || ''),
      at: new Date().toISOString(),
    });
  }
  return { ...result, cached: false, key: key || null };
}

/**
 * The store's own inventory. `buckets` is the WRITE age histogram (<1 d, 1-7 d, >7 d) by the record
 * file's own mtime; `lastUseBuckets` is the same histogram by `max(atime, mtime)` -- how long ago the
 * record was last WRITTEN OR SERVED -- which is the age `pruneStore` evicts on; `hitStamped` counts
 * the records this store itself served (atime more than a second past mtime, so a mount's relatime
 * artifact alone does not qualify it). Both histograms and the hit share are how retention is decided
 * from data instead of guessed.
 */
function statsFor(dir, now = Date.now()) {
  const buckets = { '<1d': 0, '1-7d': 0, '>7d': 0 };
  const lastUseBuckets = { '<1h': 0, '1-6h': 0, '6-24h': 0, '1-3d': 0, '>3d': 0 };
  let records = 0;
  let bytes = 0;
  let hitStamped = 0;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* expected: a store that was never written has no records */
    names = [];
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let stat;
    try {
      stat = fs.statSync(path.join(dir, name));
    } catch {
      /* expected: a record removed between the listing and the stat is simply not counted */
      continue;
    }
    if (!stat.isFile()) continue;
    records += 1;
    bytes += stat.size;
    const age = now - Number(stat.mtimeMs || 0);
    if (age < 86400000) buckets['<1d'] += 1;
    else if (age < 7 * 86400000) buckets['1-7d'] += 1;
    else buckets['>7d'] += 1;
    const idle = now - lastUse(stat);
    if (idle < 3600000) lastUseBuckets['<1h'] += 1;
    else if (idle < 6 * 3600000) lastUseBuckets['1-6h'] += 1;
    else if (idle < 86400000) lastUseBuckets['6-24h'] += 1;
    else if (idle < 3 * 86400000) lastUseBuckets['1-3d'] += 1;
    else lastUseBuckets['>3d'] += 1;
    if (Number(stat.atimeMs || 0) > Number(stat.mtimeMs || 0) + 1000) hitStamped += 1;
  }
  return { dir, records, bytes, buckets, lastUseBuckets, hitStamped, hitStampedShare: records ? hitStamped / records : 0 };
}

// --- pruning ------------------------------------------------------------------------------------

/** The prune limits in force: the constants above, overridden by the two POSITIVE env knobs. */
function pruneLimits(env = process.env) {
  const hours = Number(env.LINT_RESULT_MAX_IDLE_HOURS);
  const mb = Number(env.LINT_RESULT_MAX_MB);
  return {
    maxIdleMs: Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : DEFAULT_MAX_IDLE_MS,
    maxBytes: Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : DEFAULT_MAX_BYTES,
  };
}

function positiveOr(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

// One line per process for a record this process may not remove, on the same reasoning as
// `hitStampFailureReported`: pruning must never turn into a stderr flood.
let removalFailureReported = false;

function removeRecord(abs, dryRun) {
  if (dryRun) return true;
  try {
    fs.unlinkSync(abs);
    return true;
  } catch (error) {
    /* REPORT: a record that cannot be removed stays counted as present, never as removed */
    if (error && error.code !== 'ENOENT' && !removalFailureReported) {
      removalFailureReported = true;
      console.error(`[lint-result-store] could not remove ${abs}: ${error.message}`);
    }
    return false;
  }
}

/**
 * Evict what nobody will use again: first every record idle longer than `maxIdleMs`, then -- if what
 * is left is still above `maxBytes` -- the least-recently-used records until it is not. Only this
 * module's own names are ever considered (`<64 hex>.json` records, plus its own stale temp files),
 * nothing is followed through a symlink, and a file another process removed mid-prune is expected,
 * not an error. `dryRun` reports exactly what a real prune would do and deletes nothing.
 *
 * `scanned` counts the record files examined; the byte totals are the record files' bytes, before and
 * after (a stale temp file this prune removed is bookkeeping, not store size).
 *
 * @param {string}  dir
 * @param {number} [options.maxIdleMs]  default `DEFAULT_MAX_IDLE_MS` (env-overridable)
 * @param {number} [options.maxBytes]   default `DEFAULT_MAX_BYTES` (env-overridable)
 * @param {number} [options.now]
 * @param {boolean} [options.dryRun]
 * @returns {{scanned:number, removedIdle:number, removedForSize:number, bytesBefore:number, bytesAfter:number}}
 */
function pruneStore(dir, { maxIdleMs, maxBytes, now = Date.now(), dryRun = false } = {}) {
  const limits = pruneLimits();
  const idleLimit = positiveOr(maxIdleMs, limits.maxIdleMs);
  const sizeLimit = positiveOr(maxBytes, limits.maxBytes);
  const result = { scanned: 0, removedIdle: 0, removedForSize: 0, bytesBefore: 0, bytesAfter: 0 };
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* expected: a store that was never written has no directory and so nothing to prune */
    return result;
  }
  const records = [];
  for (const name of names) {
    const abs = path.join(dir, name);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      /* expected: an entry another process removed between the listing and the stat */
      continue;
    }
    if (TEMP_NAME_RE.test(name)) {
      if (stat.isFile() && now - Number(stat.mtimeMs || 0) > STALE_TEMP_MS) removeRecord(abs, dryRun);
      continue;
    }
    // A record is exactly one of ours: a symlink, a directory or any other name is never touched.
    if (!RECORD_NAME_RE.test(name) || !stat.isFile()) continue;
    result.scanned += 1;
    result.bytesBefore += stat.size;
    records.push({ abs, size: stat.size, used: lastUse(stat) });
  }
  const kept = [];
  for (const record of records) {
    if (now - record.used > idleLimit) {
      if (removeRecord(record.abs, dryRun)) result.removedIdle += 1;
      continue;
    }
    kept.push(record);
  }
  let remaining = kept.reduce((sum, record) => sum + record.size, 0);
  if (remaining > sizeLimit) {
    kept.sort((a, b) => a.used - b.used);
    for (const record of kept) {
      if (remaining <= sizeLimit) break;
      if (removeRecord(record.abs, dryRun)) {
        result.removedForSize += 1;
        remaining -= record.size;
      }
    }
  }
  result.bytesAfter = remaining;
  return result;
}

/** `--max-idle-hours N` / `--max-mb N`: the value when it is a positive number, else undefined. */
function numberFlag(argv, flag) {
  const index = argv.indexOf(flag);
  if (index < 0) return undefined;
  const value = Number(argv[index + 1]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function runCli(argv) {
  const command = argv[0];
  if (command !== 'stats' && command !== 'prune') {
    console.error('usage: lint-result-store.js <stats|prune> [--json] [--dry-run] [--max-idle-hours N] [--max-mb N]');
    return 1;
  }
  const root = repoTopLevel(process.cwd());
  const dir = root ? storeDir(root) : null;
  if (!dir) {
    console.error('[lint-result-store] not inside a git work tree: there is no store here');
    return 1;
  }
  if (command === 'prune') {
    const hours = numberFlag(argv, '--max-idle-hours');
    const mb = numberFlag(argv, '--max-mb');
    const result = pruneStore(dir, {
      dryRun: argv.includes('--dry-run'),
      maxIdleMs: hours === undefined ? undefined : hours * 60 * 60 * 1000,
      maxBytes: mb === undefined ? undefined : mb * 1024 * 1024,
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  const stats = statsFor(dir);
  if (argv.includes('--json')) {
    console.log(JSON.stringify(stats, null, 2));
    return 0;
  }
  console.log(`[lint-result-store] ${stats.dir}`);
  console.log(`  records: ${stats.records}`);
  console.log(`  bytes:   ${stats.bytes}`);
  console.log(`  age:     <1d ${stats.buckets['<1d']}, 1-7d ${stats.buckets['1-7d']}, >7d ${stats.buckets['>7d']}`);
  console.log(`  lastUse: <1h ${stats.lastUseBuckets['<1h']}, 1-6h ${stats.lastUseBuckets['1-6h']}, 6-24h ${stats.lastUseBuckets['6-24h']}, 1-3d ${stats.lastUseBuckets['1-3d']}, >3d ${stats.lastUseBuckets['>3d']}`);
  console.log(`  hit-stamped: ${stats.hitStamped} (${(stats.hitStampedShare * 100).toFixed(1)}%)`);
  return 0;
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}

module.exports = {
  STORE_DIRNAME,
  KEY_NAMESPACE,
  STORE_VERSION,
  MAX_OUTPUT_BYTES,
  DEFAULT_MAX_IDLE_MS,
  DEFAULT_MAX_BYTES,
  HIT_STAMP_THROTTLE_MS,
  DURATIONS_FILENAME,
  cacheEnabled,
  repoTopLevel,
  gitCommonDir,
  storeDir,
  durationsPath,
  readDurations,
  mergeDurations,
  writeDurations,
  treeSnapshot,
  treeSnapshotForRev,
  scriptPathOf,
  scriptClosure,
  argvFiles,
  projectDirOf,
  resultKey,
  entryKey,
  recordPath,
  readRecord,
  writeRecord,
  stampHit,
  lastUse,
  isStorable,
  isEnvCrash,
  lintResult,
  statsFor,
  pruneLimits,
  pruneStore,
  runCli,
};
