'use strict';

// Local main vs origin/main, and the landing policy the owner-merge door needs — read WITHOUT
// blocking or forking the CTM server's main thread.
//
// The problem this replaces: lib/program/watchdog-wiring.js#mainDivergence called
// landing/config.js#loadLandingConfig (16 synchronous `git` children: a `check-ignore` per cachePath
// and an `ls-files` per regenerate/refresh glob) plus landing/sync.js#originStatus (4 more) from a
// 60 s setInterval. Each fork costs a measurable slice of main-thread time, so the loop froze for
// over a second every minute.
//
// The three moves:
//   * READ ONLY WHAT IS USED. The policy is reduced to {target, publish} by lib/landing/config.js's
//     PURE `landingTargetAndPublish` — no gate autodetect, no `check-ignore`, no `ls-files` — and the
//     parsed policy is cached by the `.ctm.json` (mtimeMs, size) pair, so an unchanged file is parsed
//     once per process.
//   * GO THROUGH THE BROKER. Every git call is `lib/process-launch.js` promisified execFile
//     (the boot-time spawn broker), so a multi-GB server neither blocks nor forks from its own address
//     space. Steady state is ONE child per read: a single `rev-list --left-right --count`.
//   * SEMANTICS ARE PRESERVED. The refs are the ones landing/sync.js#originStatus resolves, and
//     every failure — no publish block, a missing ref, a non-zero exit, an unreadable `.ctm.json` —
//     is `null` ("no evidence this tick"), never a rejection. An invalid policy is REPORTED once per
//     (mtimeMs, size) with `[program-watchdog] landing policy unreadable: …`.
//
// This module must NOT require lib/landing/git.js, and must not call loadLandingConfig, originStatus
// or gitRunner: those are the synchronous CLI library, and reaching them is exactly the defect.

const path = require('node:path');
const util = require('node:util');
const fsPromises = require('node:fs/promises');
const { FILE_NAME } = require('../project-config');
const { landingTargetAndPublish } = require('../landing/config');
const { publishOf, remoteRef, targetRef } = require('../landing/sync');

// no-prompt env, built HERE as a pure function. lib/landing/sync.js#noPromptEnv layers the
// runner-node PATH on via childEnv -> withRunnerNode -> pinnedNodeDir, which forks `tools/node-bin.sh`
// SYNCHRONOUSLY — fine for a land-sync child, but a server-tick read (this reader, every 60 s) must
// never fork the main thread. The scrub list is the same seven GIT_* names
// lib/landing/git.js#SCRUBBED_ENV and tools/git-test-env.js carry; a git read needs no node on PATH,
// so omitting the pin changes nothing this reader uses.
const SCRUBBED_GIT_ENV = Object.freeze([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);
const NO_PROMPT_ENV = Object.freeze({
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
});
/** `process.env` minus the GIT_* list, plus the three no-prompt vars. Pure — spawns nothing. */
function noPromptEnv(extra) {
  const env = { ...process.env };
  for (const key of SCRUBBED_GIT_ENV) delete env[key];
  return Object.assign(env, NO_PROMPT_ENV, extra || {});
}

// one bounded read. A git read that takes longer than this is not evidence, it is a hang.
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 1024 * 1024;

// The injectable default: process-launch is a pass-through to node:child_process.execFile in any
// process that never called startBroker, so tests, the CLI and the workers all get native
// async execFile, unchanged.
function defaultExecFileAsync() {
  return util.promisify(require('../process-launch').execFile);
}

/**
 * The git runner: `(cwd, args) => Promise<string>` resolving to stdout.
 *
 * `--no-optional-locks` keeps a read from ever writing the index; `noPromptEnv()` keeps a credential
 * prompt from hanging a server tick; a non-zero exit REJECTS (node's execFile contract), which every
 * caller here turns into `null` or into a typed landing error.
 * @param {Function} execFileAsync promisified execFile — (file, args, options) => Promise<{stdout}>
 * @returns {Function} git(cwd, args) -> Promise<string>
 */
function createGitRunner(execFileAsync) {
  return async function git(cwd, args) {
    const res = await execFileAsync('git', ['--no-optional-locks', ...args], {
      cwd,
      env: noPromptEnv(),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: 'utf8',
    });
    return res && res.stdout !== undefined && res.stdout !== null ? String(res.stdout) : '';
  };
}

// `git rev-parse --verify --quiet <ref>`: exit 0 means the ref exists. Mirrors
// lib/landing/config.js#resolveMainBranch (107-111) asynchronously.
async function refExists(git, top, ref) {
  try {
    await git(top, ['rev-parse', '--verify', '--quiet', ref]);
    return true;
  } catch {
    /* expected: rev-parse --verify exits non-zero for a ref that does not exist — the caller tries
 its next candidate, and "no such ref" is a legitimate answer*/
    return false;
  }
}

/**
 * the default branch rule, asynchronous: `main`, then `master`, then `main` (the same order
 * lib/landing/config.js#resolveMainBranch and packages/ctm/git-utils.js use).
 * @param {string} top repository toplevel
 * @param {Function} execFileAsync the runner
 * @returns {Promise<string>} the branch name (never null: `main` is the documented fallback)
 */
async function resolveMainBranchAsync(top, execFileAsync) {
  const git = createGitRunner(execFileAsync);
  if (await refExists(git, top, 'refs/heads/main')) return 'main';
  if (await refExists(git, top, 'refs/heads/master')) return 'master';
  return 'main';
}

/**
 * The landing policy, reduced to the two facts a server-side reader uses.
 *
 * Reads `<top>.ctm.json`, takes its `.landing` object, and validates it with the PURE
 * landingTargetAndPublish — no git, no tracked/ignored-path checks. The result is cached under the
 * file's `(mtimeMs, size)` pair, so an unchanged file costs one `stat` per call.
 *
 * A repository with no `.ctm.json` has no landing policy: `{ target: null, publish: null }`, and
 * crucially NO git child (a publish block is required before any ref is ever resolved). An unreadable
 * or invalid policy is REPORTED once per (mtimeMs, size) key and then THROWN, so the watchdog can
 * answer `null` while the owner-merge door can answer a typed 502.
 *
 * @param {string} top repository toplevel
 * @param {object} [deps]
 * @param {Function} [deps.execFileAsync] the runner (default: brokered execFile)
 * @param {object} [deps.fsp] node:fs/promises-compatible reader
 * @param {{key?:string, policy?:object, warnedKey?:string}|null} [deps.cache] one cache per reader
 * @returns {Promise<{target: string|null, publish: object|null}>}
 */
async function readLandingPolicy(top, deps = {}) {
  const run = deps.execFileAsync || defaultExecFileAsync();
  const files = deps.fsp || fsPromises;
  const cache = deps.cache || null;
  const file = path.join(top, FILE_NAME);
  let stat = null;
  try {
    stat = await files.stat(file);
  } catch {
    /* expected: a repository with no .ctm.json has no landing policy — and the caller must not pay a
 git child to learn that*/
    return { target: null, publish: null };
  }
  const key = `${stat.mtimeMs}:${stat.size}`;
  if (cache && cache.key === key) return cache.policy;
  let policy = null;
  let failure = null;
  try {
    const text = await files.readFile(file, 'utf8');
    const data = JSON.parse(text);
    const raw = data && typeof data === 'object' ? data.landing : undefined;
    policy = landingTargetAndPublish(raw, top);
  } catch (error) {
    // HANDLE: the caller decides (the watchdog answers null, the owner-merge door a typed 502); the
    // disposition here is the once-per-key REPORT below, which is why this is not rethrown from here.
    failure = error;
  }
  if (failure) {
    // REPORT: a policy the server cannot read is worth exactly one line per (mtimeMs, size), not
    // one per 60 s tick. The cache remembers the key it warned about, so an unchanged broken file is
    // silent after the first read.
    if (!cache || cache.warnedKey !== key) {
      console.warn(`[program-watchdog] landing policy unreadable: ${(failure && failure.message) || failure}`);
      if (cache) cache.warnedKey = key;
    }
    throw failure;
  }
  if (policy.target === null) {
    policy = { ...policy, target: await resolveMainBranchAsync(top, run) };
  }
  if (cache) {
    cache.key = key;
    cache.policy = policy;
  }
  return policy;
}

/**
 * The program watchdog's divergence reader.
 *
 * `read()` resolves `{ ahead, behind, target, ref }` — local `<target>` ahead/behind
 * `<remote>/<branch>` — or `null` for "no evidence this tick". It never rejects.
 *
 * @param {object} [deps]
 * @param {string} [deps.ctmRoot] where to resolve the repository (watchdog-wiring passes CTM_ROOT)
 * @param {Function} [deps.execFileAsync] default: promisified lib/process-launch execFile
 * @param {object} [deps.fsp] default: node:fs/promises
 * @returns {{ read(): Promise<{ahead:number, behind:number, target:string, ref:string}|null> }}
 */
function createMainDivergenceReader({ ctmRoot, execFileAsync, fsp } = {}) {
  const run = execFileAsync || defaultExecFileAsync();
  const files = fsp || fsPromises;
  const cache = { key: null, policy: null, warnedKey: null };
  // `rev-parse --show-toplevel` cannot change while this process runs, so it is memoised: undefined =
  // not asked yet, null = not a repository. (Same shape as watchdog-wiring.js#repoRoot.)
  let topCache;

  async function toplevel() {
    if (topCache !== undefined) return topCache;
    const git = createGitRunner(run);
    try {
      const out = await git(ctmRoot, ['rev-parse', '--show-toplevel']);
      topCache = out.trim() || null;
    } catch {
      /* expected: a source tree that is not a git checkout has no local main to compare — the
 divergence check is silent there rather than wrong*/
      topCache = null;
    }
    return topCache;
  }

  async function read() {
    const top = await toplevel();
    if (!top) return null;
    let policy;
    try {
      policy = await readLandingPolicy(top, { execFileAsync: run, fsp: files, cache });
    } catch {
      /* expected: an unreadable or invalid policy is no evidence this tick (readLandingPolicy has
 already REPORTED it once per (mtimeMs, size)) — never a rejected promise on the watchdog*/
      return null;
    }
    const publish = publishOf(policy);
    if (!publish) return null; // no landing.publish block: this repository does not track origin
    const ref = remoteRef(publish.remote, publish.branch);
    const git = createGitRunner(run);
    let out;
    try {
      // ONE child for both counts: the same two refs originStatus resolves, compared in one
      // rev-list. A missing ref exits 128 → the catch below → null, exactly as originStatus's
      // `ahead: null` does.
      out = await git(top, ['rev-list', '--left-right', '--count', `${targetRef(policy.target)}...${ref}`]);
    } catch {
      /* expected: a missing target or remote ref (git exits 128) is "no evidence this tick" */
      return null;
    }
    const [ahead, behind] = String(out).trim().split(/\s+/).map(Number);
    if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return null;
    return { ahead, behind, target: policy.target, ref };
  }

  return { read };
}

module.exports = { createMainDivergenceReader, readLandingPolicy, resolveMainBranchAsync, createGitRunner };
