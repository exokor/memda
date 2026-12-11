'use strict';

// tools/privacy/git-plumbing.js — the git plumbing the PRIVACY ENGINE itself reads objects with.
//
// Why this file exists (the export ships tools/privacy/** and the commit
// hooks, and the export routing registry routes personal, so the export tooling is never exported): the
// engine's git sources (`--repo/--rev`, `--staged`, `--history`) used to be reached through
// the export's git module, which does not exist in a destination tree -- so `scan --staged` in a
// destination threw ScanError('git-unavailable') and the pre-commit hook refused EVERY commit.
// tools/privacy/** routes `oss`, so this module ships wherever the engine ships; the export's own
// plumbing module re-exports these functions, and every export-only writer (`showBlob`,
// `fastImportSnapshot`, `mergeTree`, `diffNameStatus`, ...) stays there, in tools.
//
// Everything here reads objects directly (ls-tree / cat-file --batch), so no tools checkout is
// touched and nothing is ever pushed.

const cp = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
// The engine is self-contained (it ships, alone, wherever tools/privacy/** goes -- including the npm
// release surface, which does not carry tools/git-test-env.js): the git-context scrub is inlined here and
// tests/privacy-scan.test.js pins it to tools/git-test-env.js's own key list so the two never drift.
const GIT_CONTEXT_ENV_KEYS = Object.freeze([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);
// Mirrors tools/git-test-env.js exactly (pinned by tests/privacy-scan.test.js): no detached
// `git maintenance run --auto` / auto gc from the git commands this engine spawns.
const NO_BACKGROUND_GIT_CONFIG = Object.freeze([['maintenance.auto', 'false'], ['gc.auto', '0']]);
function sanitizedGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of GIT_CONTEXT_ENV_KEYS) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = '1';
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT || '0', 10);
  let count = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  const present = new Set();
  for (let index = 0; index < count; index += 1) present.add(`${env[`GIT_CONFIG_KEY_${index}`]}=${env[`GIT_CONFIG_VALUE_${index}`]}`);
  for (const [key, value] of NO_BACKGROUND_GIT_CONFIG) {
    if (present.has(`${key}=${value}`)) continue;
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}

const MAX = 2 ** 31 - 1;

// `git grep` defaults to one worker thread per LOGICAL CORE (`grep.threads` unset = cores). Left
// uncapped, the pre-commit privacy/oss-isolation scan can run a thread per core and starve the
// host's main thread. Cap the fan-out at a QUARTER of the cores, so a commit on one box cannot
// starve the box's main thread. This is the ONE read
// every privacy/oss-isolation grep goes through (the export's git module re-exports `git`), so the one
// edit covers every caller.
const GREP_THREADS = Math.max(
  1,
  Math.floor((os.availableParallelism ? os.availableParallelism() : os.cpus().length) / 4),
);

/**
 * The GIT_INDEX_FILE an index-reading call should use, or null for the repo's own `.git/index`.
 *
 * git resolves a RELATIVE GIT_INDEX_FILE against the CWD of the git process. Every call in this
 * module is `git -C <repo> ...`, and `-C` chdirs before anything reads the index (verified on
 * git 2.52: `GIT_INDEX_FILE=rel.index git -C <repo> read-tree HEAD` writes `<repo>/rel.index` even
 * when the caller's CWD is `/`), so that CWD IS `<repo>`: a relative value is resolved against the
 * repo root, exactly what a plain `git commit` run in that repo does with the same value. An
 * absolute value is used as given. Anything else (absent, null, `undefined`, or the empty string,
 * which git itself reads as "the repo's own index") means no alternate index.
 */
function resolveIndexFile(repo, indexFile) {
  if (typeof indexFile !== 'string' || indexFile === '') return null;
  return path.isAbsolute(indexFile) ? indexFile : path.resolve(repo, indexFile);
}

// Every git call gets an env without GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE: when this tool runs
// from inside a git hook, an inherited GIT_DIR would silently redirect `git -C <repo>` to the
// hook's repository (tools/git-test-env.js documents the case).
//
// `indexFile` is the ONE GIT_* value a caller may put back: a staged scan must read
// the index the caller is committing (`GIT_INDEX_FILE=<file> git commit`, which `git commit -a`/
// `--only`, partial commits and some hook runners all use). sanitizedGitEnv strips it, so it is
// re-applied per call, and no OTHER GIT_* variable is ever passed through.
function git(repo, args, { input, allowFail = false, indexFile = null } = {}) {
  const env = sanitizedGitEnv();
  const index = resolveIndexFile(repo, indexFile);
  if (index !== null) env.GIT_INDEX_FILE = index;
  // ONLY `grep` is special-cased. It is the one command here that fans out across
  // cores, so its argv carries `-c grep.threads=<cores/4>` and, on POSIX, the child runs under
  // `nice -n 10` (lower priority) so the box's main thread wins the core. Every other verb keeps the
  // EXACT `['-C', repo, ...args]` argv it had, and the output handling below is byte-for-byte
  // unchanged (status/stdout/stderr still come off the one spawnSync, whichever binary was spawned).
  const isGrep = Array.isArray(args) && args[0] === 'grep';
  const argv = isGrep ? ['-C', repo, '-c', `grep.threads=${GREP_THREADS}`, ...args] : ['-C', repo, ...args];
  const options = { input, maxBuffer: MAX, env };
  const r = isGrep && process.platform !== 'win32'
    ? cp.spawnSync('nice', ['-n', '10', 'git', ...argv], options)
    : cp.spawnSync('git', argv, options);
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} (in ${repo}) exited ${r.status}: ${r.stderr.toString().trim()}`);
  }
  return allowFail ? r : r.stdout;
}

const gitText = (repo, args, opts) => git(repo, args, opts).toString();

function revParse(repo, rev) {
  return gitText(repo, ['rev-parse', '--verify', `${rev}^{commit}`]).trim();
}

// Map<path, {mode, oid}> of every blob/symlink/gitlink at rev.
function lsTree(repo, rev) {
  const out = new Map();
  for (const rec of gitText(repo, ['ls-tree', '-r', '-z', '--full-tree', rev]).split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [mode, type, oid] = rec.slice(0, tab).split(' ');
    if (type === 'blob' || type === 'commit') out.set(rec.slice(tab + 1), { mode, oid });
  }
  return out;
}

/** The index mode of a gitlink: a POINTER to a commit, with no blob of its own. */
const GITLINK_MODE = '160000';

/**
 * `{stage, path}` for an explicit INDEX spec -- `:<path>` (stage 0) or `:<stage>:<path>` (stages 0..3),
 * the two forms the engine feeds `cat-file --batch` for a staged source -- or null when the spec is not
 * one. Those two are the only forms whose `missing` answer this module is allowed to classify.
 *
 * The parse is EXPLICIT, never a pattern that can backtrack: once a spec has named an explicit stage
 * prefix (`:[0-3]:`), its remainder IS the path, empty or not. `:1:` (stage 1 of the empty path) and
 * `:0:` are therefore NOT index specs -- an empty path is not an index entry, and re-reading the
 * remainder as a DEFAULT-stage path (`:1:` -> path `1:`) is exactly how an empty-stage request would be
 * excused as a gitlink that happens to be called `1:`. git's other colon forms (`:/<regex>`,
 * `:^{<type>}`) are not index paths either: nothing after a leading `/` is one. A spec this returns
 * null for reaches git unclassified, and its `missing` answer throws -- never a skip.
 */
function indexSpecOf(spec) {
  if (typeof spec !== 'string' || spec[0] !== ':') return null;
  const rest = spec.slice(1);
  if (rest === '' || rest[0] === '/') return null;
  if (rest[1] === ':' && rest[0] >= '0' && rest[0] <= '3') {
    const path = rest.slice(2);
    return path === '' ? null : { stage: rest[0], path };
  }
  return { stage: '0', path: rest };
}

/**
 * Map<`<stage>:<path>`, mode> of ONE `ls-files --stage -z` listing (the gitlink classification below).
 *
 * `-z` keeps a path with a space, a tab or a newline intact: record boundaries are NUL and only the
 * FIRST tab separates the header from the path, never whitespace. A record that cannot be parsed as
 * `<mode> <oid> <stage>\t<path>` is a metadata read this module cannot trust, so it THROWS -- a
 * degraded answer here is what would silently stop protecting a gitlink path. The key carries the
 * STAGE as well as the path, so only the exact `<stage>:<path>` a spec asked for can ever match.
 */
function indexModes(listing, repo) {
  const modes = new Map();
  for (const record of listing.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) throw new Error(`ls-files --stage: a record has no path separator in ${repo}`);
    const [mode, oid, stage] = record.slice(0, tab).split(' ');
    if (!/^[0-7]{6}$/.test(mode) || !/^[0-9a-f]{40,64}$/.test(oid) || !/^[0-3]$/.test(stage)) {
      throw new Error(`ls-files --stage: a malformed index record in ${repo}`);
    }
    modes.set(`${stage}:${record.slice(tab + 1)}`, mode);
  }
  return modes;
}

/**
 * Map<spec, Buffer> for the given object specs (one cat-file --batch process).
 *
 * git-cat-file(1) BATCH OUTPUT is one record per input spec, and the parse is STRICT on purpose:
 *   `<oid> <type> <integer size>\n<size bytes>\n`   a real object
 *   `<oid> missing\n`                               a spec git cannot resolve
 *   `<oid> submodule\n`                             a GITLINK spec (`:<path>` of a 160000 index
 *                                                   entry whose commit is not in this object
 *                                                   store): NO size field and NO content
 *                                                   (git >= ~2.48; older git, e.g. 2.43 on Linux,
 *                                                   answers the same spec `missing` -- below)
 *   `<spec> ambiguous\n`                            a short object id matching several objects
 *
 * The strictness is load-bearing: on a `submodule` header `hdr[2]` is undefined,
 * `Number(undefined)` is NaN and `off = nl + 1 + NaN + 1` is NaN, so every LATER spec in the same
 * batch was parsed from a garbage offset and came back as an empty buffer -- staged content that was
 * never scanned. So: only an integer size reads content; a `submodule` header advances past its own
 * line and stores NOTHING (there is no blob to store); `missing` and every other malformed header
 * (too few fields, a non-integer size, `ambiguous`, a batch that ends mid-record) THROW, naming the
 * spec index -- a read that cannot be trusted is never answered with something that looks like a
 * blob.
 *
 * A `missing` line carries no content and is NOT decided here: it is collected and classified after
 * the batch (throwUnlessGitlinks), against the caller's own index. That is what keeps an ordinary
 * staged scan -- every blob readable -- at the cost of the one batch and no index listing at all,
 * while a gitlink spec, whose batch answer is not portable across git versions, still resolves from
 * the index's own metadata.
 */
function catBlobs(repo, oids, { indexFile = null } = {}) {
  const uniq = [...new Set(oids)];
  const res = new Map();
  if (!uniq.length) return res;
  const buf = git(repo, ['cat-file', '--batch'], { input: `${uniq.join('\n')}\n`, indexFile });
  let off = 0;
  const missing = [];
  for (let i = 0; i < uniq.length; i += 1) {
    const oid = uniq[i];
    const nl = buf.indexOf(10, off);
    if (nl === -1) throw new Error(`cat-file: spec ${i} (${oid}) has no header in the batch from ${repo}`);
    const hdr = buf.slice(off, nl).toString().split(' ');
    if (hdr[1] === 'missing') {
      // A `missing` line is one line with no content: keep parsing, decide after the batch.
      missing.push(oid);
      off = nl + 1;
      continue;
    }
    if (hdr.length === 2 && hdr[1] === 'submodule') {
      off = nl + 1;
      continue;
    }
    const size = Number(hdr[2]);
    if (hdr.length < 3 || !Number.isInteger(size) || size < 0) {
      throw new Error(`cat-file: spec ${i} (${oid}) has a malformed header in the batch from ${repo}`);
    }
    const end = nl + 1 + size;
    if (end + 1 > buf.length) {
      throw new Error(`cat-file: spec ${i} (${oid}) is truncated in the batch from ${repo}`);
    }
    res.set(oid, buf.slice(nl + 1, end));
    off = end + 1;
  }
  if (missing.length) throwUnlessGitlinks(repo, missing, indexFile);
  return res;
}

/**
 * The specs git answered `missing`: skip ONLY the ones the caller's own index confirms as a 160000
 * entry, and read that index LAZILY -- nothing is queried unless a reply actually came back `missing`.
 * A gitlink is a POINTER to a commit, with no blob of its own, exactly as for a `--rev`
 * source's gitlink: git's `missing` answer for one is a path with nothing to read, not a vanished
 * blob. Every other `missing` -- a regular entry, a stage the index does not hold, a bare object id --
 * is a read this module cannot perform, and it throws.
 *
 * Three rules keep the exception from becoming a blanket skip:
 *
 *   * the metadata comes from the SAME `indexFile` the bytes came from -- an index spec resolved
 *     against another index could skip a real blob (or read one the caller's index does not hold);
 *   * the match is the EXACT `<stage>:<path>` the spec names: `:1:vendor/sub` is NOT skipped because
 *     stage 0 happens to be a gitlink there, and a path or stage the index does not hold is not a
 *     gitlink at all;
 *   * one `ls-files --stage -z` batch over LITERAL pathspecs (a user filename is never glob-expanded),
 *     and a spec that is not an explicit index spec -- a bare object id or rev, or an empty-path form
 *     like `:1:` -- throws BEFORE any index data is consulted.
 *
 * A confirmed gitlink whose commit object IS in the object store is answered by git as that object
 * rather than `missing`/`submodule`, and is stored like any other read; the engine's own callers
 * pre-filter 160000 entries (`tools/privacy/scan.js` stagedEntries, the export snapshot),
 * so this is the defence-in-depth path for a direct `:<path>` call.
 */
function throwUnlessGitlinks(repo, missing, indexFile) {
  const wanted = missing.map((spec) => ({ spec, index: indexSpecOf(spec) }));
  const notIndex = wanted.find(({ index }) => index === null);
  if (notIndex !== undefined) throw new Error(`cat-file: ${notIndex.spec} missing in ${repo}`);
  const paths = [...new Set(wanted.map(({ index }) => index.path))];
  const listing = gitText(repo, ['ls-files', '--stage', '-z', '--', ...paths.map((p) => `:(literal)${p}`)], { indexFile });
  const modes = indexModes(listing, repo);
  const real = wanted.find(({ index }) => modes.get(`${index.stage}:${index.path}`) !== GITLINK_MODE);
  if (real !== undefined) throw new Error(`cat-file: ${real.spec} missing in ${repo}`);
}

// `MAX` stays PRIVATE (it was private in the export's git module too): the engine calls
// git/gitText/revParse/lsTree/catBlobs, and those five names are the module's surface.
//
// `resolveIndexFile` is the SIXTH, and the one exception to "private": the company gate's `--staged`
// surface has to ask whether the index a caller NAMED (GIT_INDEX_FILE) is even there -- git reads a
// missing GIT_INDEX_FILE as an empty index and answers `git diff --cached` with no paths, which would
// let the gate report clean for an index it never read (a check that cannot run is never a pass). It
// exports the ONE resolution rule this module already applies rather than a second copy of it.
module.exports = {
  git, gitText, revParse, lsTree, catBlobs, resolveIndexFile, GIT_CONTEXT_ENV_KEYS, sanitizedGitEnv,
};
