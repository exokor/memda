'use strict';

// The throwaway DEV instance the
// harness drives every arm through. It wraps the exact lifecycle bin/worker-context-ab.js already
// proved — start `packages/ctm/bin/dev.sh` on a dev port (in `reuse` or `fresh` mode; see
// below), wait for health, and tear the instance down through dev.sh's own cleanup
// (`tools/ctm-dev-cleanup.js --kill --rm-dirs`, never a raw `kill`).
//
// TWO DEV MODES, mapped straight onto dev.sh's own flags:
//   * `reuse` (DEFAULT) — `dev.sh --reuse --live-network`. It REUSES whatever databases already sit
//     in the dev instance's own data dir (`MEMDA_DEV_DIR`, else a `memda-dev-<port>` dir under the
//     system temp root) and keeps them on exit. A large primary core.db makes a `--refresh` dev sit
//     for a long time in a storage migration, so the harness never snapshots the primary:
//     under `reuse` it also NEVER seeds a route (dev.sh's reuse mode documents the dir as the dev
//     instance's own writable copy, not the primary's, and the sibling lane's reuse instance gets its
//     routes from that snapshot).
//   * `fresh` — `dev.sh --fresh --live-network`. Empty databases; the harness seeds ONE provider
//     route out of the primary brain READ-ONLY, exactly as before.
//   * `refresh` is IMPOSSIBLE: it snapshots the primary databases and is refused before any spawn.
//
// WHAT `reuse` PREPARES. An earlier cut reused a RANDOM `memda-dev-<port>` dir
// that did not exist, so `dev.sh --reuse` booted an EMPTY instance: no route rows, no provider key,
// and the preflight's `program_start` returned `internal_error`. `prepareReuseDir` therefore builds
// the SAME minimum a `--refresh` builds for the Memda half, WITHOUT the CTM copy (the large
// `core.db` storage migration this exists to avoid):
//   1. `<D>/keys/` at mode 0700 (through the platform seam, `packages/shared/platform/secure-fs.js`);
//   2. a READ-ONLY `tools/sqlite-snapshot.js` snapshot of the primary Memda brain -> `<D>/memda-brain.db`;
//   3. the primary provider key COPIED (never opened, read, hashed or logged) -> `<D>/keys/provider.key`
//      at mode 0600.
// On ANY failure `<D>` is removed before the error is rethrown, so a half-built dir that holds a key
// copy never survives. The dev dir is still removed on normal teardown too (the key copy lives there).
//
// Ports 3456/3457/3458/3459 belong to the primary instance and are refused here BEFORE any
// read or spawn (tools/dev.sh refuses them too; this is the belt to that suspenders). The dev data dir
// is likewise refused when it resolves to the PRIMARY's live data dir.
//
// `MEMDA_JOB_AWARE_CONTEXT=0` is forced on the child: it is the recall-recipe flag
// (lib/agent-memory-broker.js:81-93), and the harness wants every arm to run from the brief alone.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { binScript, resolveBinDir, resolveRepoRootByBinDir } = require('@memda/shared/repo-root');
// The shell primitive is reached through the ONE seam,
// `packages/shared/platform/shell.js`: `userCommandInvocation` returns the POSIX shell invocation on POSIX and
// PowerShell on win32, and `quotePosix` is the seam's own quoting rule. No local shell-name literal.
const { userCommandInvocation, quotePosix } = require('@memda/shared/platform/shell.js');
// owner-only storage (chmod + the 0600 mode literal) is reached through the ONE seam,
// `packages/shared/platform/secure-fs.js`: `ensurePrivateRootSync`
// creates the dir at 0700 and `chmodPortable`/`OWNER_FILE_MODE` set the key file to 0600, so this
// module spells no raw mode literal and no bare `chmod(` (tools/platform-seam-lint patterns 5/6).
const secureFs = require('@memda/shared/platform/secure-fs.js');
const ab = require('../../worker-context-ab');

/** The primary instance's listeners. A dev port may be none of these (nor +1/+2 of one). */
const PRIMARY_PORTS = new Set([3456, 3457, 3458, 3459]);

/** Default network mode: the harness must reach REAL providers, so the dev bounded allowlist is on. */
const NETWORK_LIVE = 'live';
const NETWORK_LOCAL = 'local-only';

/** The recall-recipe flag, forced OFF on the child (lib/agent-memory-broker.js:86). */
const JOB_AWARE_CONTEXT_ENV = 'MEMDA_JOB_AWARE_CONTEXT';

/** The two dev.sh launch modes this module allows. `refresh` is deliberately NOT one of them. */
const MODE_REUSE = 'reuse';
const MODE_FRESH = 'fresh';
const DEV_MODES = new Set([MODE_REUSE, MODE_FRESH]);

/** dev.sh's env override for the dev data dir, and the primary's default data dir. */
const DEV_DIR_ENV = 'MEMDA_DEV_DIR';
const PRIMARY_DATA_DIR_ENV = 'CTM_DATA_DIR';
const PRIMARY_DATA_DIR_SOURCE_ENV = 'DEV_SOURCE_CTM_DATA_DIR';

/** dev.sh's Memda twins of the two primary-data-dir names above (tools/dev.sh:398-402). */
const PRIMARY_MEMDA_DIR_ENV = 'DEV_SOURCE_MEMDA_DATA_DIR';
const PRIMARY_MEMDA_DOTENV_KEY = 'MEMDA_DATA_DIR';

/** The Memda brain file name inside a data dir, and the provider key's two path segments. */
const BRAIN_DB_NAME = 'memda-brain.db';
const KEYS_SUBDIR = 'keys';
const PROVIDER_KEY_NAME = 'provider.key';

/** How long the READ-ONLY brain snapshot child may run before it is killed. */
const BRAIN_SNAPSHOT_DEADLINE_MS = 20 * 60 * 1000;

/** How long `dev.sh --stop <port>` may run before it is killed. */
const DEV_STOP_DEADLINE_MS = 5 * 60 * 1000;

/**
 * How long the harness waits for the dev CTM's `/api/health` to answer before giving
 * up. `ab.waitForHealth`'s own default is 5 min (`bin/worker-context-ab.js:63` READY_TIMEOUT_MS),
 * which a loaded box can overrun — the boot itself is slow, not broken. The boot is
 * dominated by CTM's conversation-storage v2 auto-migration over a large brain snapshot (purge +
 * compact), which can itself overrun a 15-min wait. The
 * harness waits 40 min by default; inject via `deps.healthTimeoutMs`. This is fixed ONLY here (bin/lib/fair-compare/), not
 * in `bin/worker-context-ab.js`.
 */
const HEALTH_READY_TIMEOUT_MS = 40 * 60 * 1000;

/**
 * How long `startDevInstance` waits, under `reuse`, for the dev instance's Memda route
 * feed to answer 2xx after the CTM is healthy. The dev CTM answers /api/health well before its
 * Memda listener is ready to serve the feed, so the route-feed read the probe does
 * immediately after `startDevInstance` was a readiness race (`route_feed: fetch failed`). Default 10
 * min; injectable via `deps.routeFeedTimeoutMs`.
 */
const ROUTE_FEED_READY_TIMEOUT_MS = 10 * 60 * 1000;

/** How often {@link waitForRouteFeed} re-reads the feed. Matches ab's own health poll cadence. */
const ROUTE_FEED_POLL_MS = 750;

/** The Memda brain table the route feed is served from — its absence means the source was stale. */
const MODEL_PROVIDERS_TABLE = 'model_providers';

/**
 * CTM's own BOOT-TIME import kill switches, forced onto the dev child so a throwaway
 * dev instance is not saturated at boot by the primary's real conversation import.
 * These are EXISTING CTM flags — none is added or invented here — and all arms receive the identical
 * env (fairness). A caller may still override any of them through `env` (they are defaults).
 *
 *   * `CTM_CONVERSATION_IMPORT_SWEEP=0` — the documented kill switch for the whole conversation
 *     import poll-sweep (discovery + two-lane drain; server/parts/09-notify-conversation.js:38).
 *   * `CTM_ROW_CURSOR_RECONCILE_SWEEP=0` — makes `drainRowBackfillCursorReconcile` a no-op
 *     (lib/transcript-store/parts/06-mark-transcript.js:243).
 *   * `CTM_IMPORT_IDLE_GIANT_DRAIN=0` — restores the unconditional hard-defer of idle giant drains
 *     (api-prompts.js:313), so a boot never starts a multi-hundred-MB tail-first drain.
 * (`CTM_FTS_DEFERRED_INDEX=1` — the FTS-debt deferral — is already exported by tools/dev.sh:741.)
 */
const DEV_IMPORT_OFF_ENV = {
  CTM_CONVERSATION_IMPORT_SWEEP: '0',
  CTM_ROW_CURSOR_RECONCILE_SWEEP: '0',
  CTM_IMPORT_IDLE_GIANT_DRAIN: '0',
};

/** packages/ctm/bin — the directory holding dev.sh and ctm-dev-cleanup.js. */
// The tools checkout ROOT, resolved by the bin-dir PROBE (packages/shared/repo-root) rather than by counting
// `..`s: dev.sh, ctm-dev-cleanup.js, bounded.js and node-bin.sh all live in the REPO-ROOT `bin/`
// (a hand-computed `path.join(__dirname, '..','..','..','bin')` lands in `packages/ctm/bin`,
// which holds none of them — the path-resolution defect this fixes).
const REPO_ROOT = resolveRepoRootByBinDir(__dirname);
const BIN_DIR = resolveBinDir(__dirname, { root: REPO_ROOT });

/** The dev-cleanup script path this module spawns — exposed so a test can assert it exists. */
function cleanupScriptPath(root = REPO_ROOT) {
  return binScript('ctm-dev-cleanup.js', __dirname, { root });
}

/** Refuse a primary port before anything touches it. Mirrors worker-context-ab's own guard. */
function assertSafePort(port, label = 'dev port') {
  const numeric = Number(port);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new Error(`${label} ${port} is not a port number`);
  }
  if (PRIMARY_PORTS.has(numeric) || PRIMARY_PORTS.has(numeric + 1) || PRIMARY_PORTS.has(numeric + 2)) {
    throw new Error(`${label} ${port} is (or abuts) a primary port -- refusing`);
  }
}

/**
 * The dev.sh launch mode for a request. `reuse` is the default; `fresh` is allowed; `refresh` is
 * REFUSED (dev.sh would snapshot the primary's databases — the long storage migration this
 * exists to avoid) and any other value is unknown.
 */
function resolveDevMode(mode) {
  const value = mode === undefined || mode === null || mode === '' ? MODE_REUSE : String(mode);
  if (value === 'refresh') {
    throw new Error('dev mode "refresh" is refused: it snapshots the primary databases (use "reuse" or "fresh")');
  }
  if (!DEV_MODES.has(value)) {
    throw new Error(`dev mode "${value}" is unknown (allowed: ${[...DEV_MODES].join(', ')})`);
  }
  return value;
}

/** The dev.sh argv mode flag for a resolved mode. */
function devModeFlag(mode) {
  return mode === MODE_FRESH ? '--fresh' : '--reuse';
}

/**
 * The data dir the dev instance will use: dev.sh's own `MEMDA_DEV_DIR` override, else its default
 * `memda-dev-<port>` dir under the system temp root (tools/dev.sh:366). Resolved to an absolute path
 * for comparison.
 */
function resolveDevDataDir(ctmPort, env = {}) {
  const override = env && env[DEV_DIR_ENV] ? String(env[DEV_DIR_ENV]) : '';
  return path.resolve(override || ab.devDataDirFor(ctmPort));
}

/**
 * The primary instance's live data dir: dev.sh's `DEV_SOURCE_CTM_DATA_DIR`/`CTM_DATA_DIR` override,
 * else `$HOME/.memda/data` (tools/dev.sh:397-402). Read from the caller's env bag, never a raw
 * `process.env` read (tools/flag-lint.js).
 */
function primaryDataDir(env = {}) {
  const override = (env && (env[PRIMARY_DATA_DIR_SOURCE_ENV] || env[PRIMARY_DATA_DIR_ENV])) || '';
  return path.resolve(override || path.join(os.homedir(), '.memda', 'data'));
}

/** Refuse a dev instance whose data dir resolves to the primary's live data dir. */
function assertNotPrimaryDataDir(devDir, env = {}) {
  const primary = primaryDataDir(env);
  if (path.resolve(devDir) === primary) {
    throw new Error(`dev data dir ${devDir} is the primary's live data dir ${primary} -- refusing`);
  }
}

/**
 * One `KEY=value` line out of a dotenv file's TEXT (dev.sh reads `.env` with
 * `grep -E '^(CTM_DATA_DIR|MEMDA_DATA_DIR)='` + `eval`; this is the same rule, quotes stripped).
 * Pure: the file text is passed in, so no fs call lives here.
 */
function dotenvValue(text, key) {
  const match = new RegExp(`^${key}=(.*)$`, 'm').exec(String(text || ''));
  if (!match) return '';
  const raw = match[1].trim();
  const quoted = /^(['"])(.*)\1$/.exec(raw);
  return quoted ? quoted[2] : raw;
}

/** Read a small text file, or '' when it is absent/unreadable (an injected `readFile` for tests). */
function readTextFile(readFile, file) {
  try {
    return String(readFile(file, 'utf8'));
  } catch {
    return ''; // expected: no .env in this checkout (dev.sh's own `[[ -f "$ROOT/.env" ]]` guard)
  }
}

/**
 * The primary instance's LIVE Memda data dir, resolved dev.sh's way (its `PROD_MEMDA_DIR`,
 * tools/dev.sh:398-402): `DEV_SOURCE_MEMDA_DATA_DIR` first, else the repo-root `.env`'s
 * `MEMDA_DATA_DIR`, else `$HOME/.memda/data`. READ-ONLY: this touches at most the `.env` TEXT
 * never the brain, never the key. The caller's env bag is consulted (its `process.env` merge is the
 * caller's business), matching `primaryDataDir` above.
 */
function primaryMemdaDataDir({ env = {}, repoRoot = REPO_ROOT, readFile = fs.readFileSync, home = os.homedir() } = {}) {
  const override = (env && env[PRIMARY_MEMDA_DIR_ENV]) || '';
  if (override) return path.resolve(String(override));
  const fromDotenv = dotenvValue(readTextFile(readFile, path.join(repoRoot, '.env')), PRIMARY_MEMDA_DOTENV_KEY);
  if (fromDotenv) return path.resolve(fromDotenv);
  return path.resolve(path.join(home, '.memda', 'data'));
}

/** Does `file` exist? (injected `fs` for tests; never throws.) */
function fileExists(fsImpl, file) {
  try {
    return Boolean(fsImpl.existsSync(file));
  } catch {
    return false; // expected: an unstattable path simply has no key
  }
}

/** Best-effort recursive removal (injected `fs`; teardown never throws). */
function removeDirTree(fsImpl, dir) {
  try {
    fsImpl.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false; // expected: the false return IS the report (there is no caller-side action)
  }
}

/**
 * Run one child to exit under a deadline. `spawnImpl` is the injection seam (never a bare
 * `spawn(` — bin/main-thread-lint.js). On the deadline the child is killed and the promise resolves
 * `{ok:false, timedOut:true}`; a spawn failure resolves `{ok:false, error}`. NEVER throws and never
 * leaves a timer behind.
 *
 * @returns {Promise<{ok:boolean, code:number|null, timedOut?:boolean, error?:Error}>}
 */
function runChildWithDeadline(spawnImpl, file, args, { cwd, env, deadlineMs, setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(file, args, { cwd, env, stdio: 'ignore' });
    } catch (error) {
      resolve({ ok: false, code: null, error });
      return;
    }
    let settled = false;
    let timer = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeoutImpl(timer);
      resolve(outcome);
    };
    timer = setTimeoutImpl(() => {
      try {
        if (child && typeof child.kill === 'function') child.kill('SIGKILL');
      } catch { /* expected: the kill races the child's own exit */ }
      finish({ ok: false, code: null, timedOut: true });
    }, deadlineMs);
    if (child && typeof child.on === 'function') {
      child.on('error', (error) => finish({ ok: false, code: null, error }));
      child.on('exit', (code) => finish({ ok: code === 0, code }));
    } else {
      finish({ ok: false, code: null, error: new Error('spawn returned no child') });
    }
  });
}

/**
 * Build a `reuse` dev data dir that actually carries routes and a provider key, WITHOUT
 * the CTM half a `--refresh` copies (see the module header). Steps 1-3 of the approved method:
 *  1. `<dataDir>/keys/` at 0700 (platform seam),
 *  2. a READ-ONLY `tools/sqlite-snapshot.js <primary>/memda-brain.db <dataDir>/memda-brain.db Brain`
 *     child under a deadline,
 *  2b. the COPY is opened READ-ONLY and refused when it has no `model_providers` table (a stale
 *      source), naming `DEV_SOURCE_MEMDA_DATA_DIR`; the primary brain is never opened,
 *  3. `<primary>/keys/provider.key` COPIED (never read) to `<dataDir>/keys/provider.key` at 0600.
 * On ANY failure `<dataDir>` is removed (it may already hold a key copy) and the error is rethrown.
 * `deps.openDb` is the read-only opener seam for step 2b (default `node:sqlite`).
 *
 * @returns {Promise<{dataDir:string, brainPath:string, keyPath:string, keyCopied:boolean}>}
 */
async function prepareReuseDir({ dataDir, prodMemdaDir, repoRoot = REPO_ROOT, deps = {} } = {}) {
  const fsImpl = deps.fs || fs;
  const spawnImpl = deps.spawnImpl || spawn;
  const keysDir = path.join(dataDir, KEYS_SUBDIR);
  const brainPath = path.join(dataDir, BRAIN_DB_NAME);
  const srcBrain = path.join(prodMemdaDir, BRAIN_DB_NAME);
  const srcKey = path.join(prodMemdaDir, KEYS_SUBDIR, PROVIDER_KEY_NAME);
  const keyPath = path.join(keysDir, PROVIDER_KEY_NAME);
  let keyCopied = false;
  try {
    // 1. `<D>/keys/` at 0700 — through the seam, so no raw mode literal lives here.
    secureFs.ensurePrivateRootSync(keysDir, { fs: fsImpl });
    // 2. the read-only brain snapshot (source opened read-only by sqlite-snapshot.js itself).
    const snapshot = await runChildWithDeadline(spawnImpl, process.execPath, [
      binScript('sqlite-snapshot.js', __dirname, { root: repoRoot }), srcBrain, brainPath, 'Brain',
    ], {
      cwd: repoRoot,
      env: deps.childEnv || process.env,
      deadlineMs: deps.snapshotDeadlineMs || BRAIN_SNAPSHOT_DEADLINE_MS,
      setTimeoutImpl: deps.setTimeout,
      clearTimeoutImpl: deps.clearTimeout,
    });
    if (!snapshot.ok) {
      throw new Error(`brain snapshot failed from ${srcBrain}: ${snapshot.timedOut ? 'deadline exceeded' : `exit ${snapshot.code}`}`);
    }
    // 2b. the COPY must actually be a Memda brain: a stale/empty source snapshots a
    //     brain with no `model_providers` table, so the route feed would be empty and every route
    //     check would fail downstream. Refuse HERE, naming the flag, and remove `<D>` as usual.
    let hasProviders;
    try {
      hasProviders = brainHasModelProviders(brainPath, { openDb: deps.openDb });
    } catch (error) {
      throw new Error(`brain snapshot ${brainPath} is unreadable (${(error && error.message) || error}); the source ${PRIMARY_MEMDA_DIR_ENV}=${prodMemdaDir} looks stale — point ${PRIMARY_MEMDA_DIR_ENV} at the live Memda data dir`);
    }
    if (!hasProviders) {
      throw new Error(`brain snapshot ${brainPath} has no "${MODEL_PROVIDERS_TABLE}" table — the source ${PRIMARY_MEMDA_DIR_ENV}=${prodMemdaDir} looks stale; point ${PRIMARY_MEMDA_DIR_ENV} at the live Memda data dir`);
    }
    // 3. the provider key: COPY ONLY. It is never opened, read, hashed or logged.
    if (fileExists(fsImpl, srcKey)) {
      fsImpl.copyFileSync(srcKey, keyPath);
      secureFs.chmodPortable(keyPath, secureFs.OWNER_FILE_MODE, { fs: fsImpl });
      keyCopied = true;
    }
  } catch (error) {
    removeDirTree(fsImpl, dataDir);
    throw error;
  }
  return { dataDir, brainPath, keyPath, keyCopied };
}

/** The two dev-instance ledger files the harness snapshots, never keys/ or the brain. */
const DEV_LEDGER_FILES = Object.freeze(['core.db', 'usage.db']);
/** How long ONE ledger snapshot child may run before it is killed (mirrors the brain deadline). */
const LEDGER_SNAPSHOT_DEADLINE_MS = 5 * 60 * 1000;

/**
 * The dev data dir (with its `core.db` — `lane_final_reviews` / `lane_review_findings`
 * — and `usage.db`) is DELETED at teardown, so `report --replay` and `recost` have nothing to read
 * afterwards. Snapshot ONLY the two ledger files into `<runRoot>/dev-ledgers/` BEFORE the dev instance
 * stops, via the same READ-ONLY `tools/sqlite-snapshot.js` child (its own deadline) `prepareReuseDir`
 * uses. `keys/` and `memda-brain.db` are NEVER copied — the ledger list is fixed to core.db/usage.db.
 *
 * Best-effort: a missing/unreadable file (the dev instance may not have written one) is reported as
 * `skipped`, never thrown — teardown must not fail on a snapshot problem.
 *
 * `subdir` names the ATTEMPT's own folder (`<runRoot>/dev-ledgers/<attempt-ts>/`), so a
 * re-run of the same run-id keeps one snapshot per attempt instead of overwriting the last one. Absent
 * `subdir` keeps the legacy flat `dev-ledgers/` layout.
 *
 * @returns {Promise<{outDir:string, files:Array<{name:string, path:string, ok:boolean, skipped?:boolean}>}>}
 */
async function snapshotDevLedgers({ dataDir, runRoot, subdir = null, repoRoot = REPO_ROOT, deps = {} } = {}) {
  const fsImpl = deps.fs || fs;
  const spawnImpl = deps.spawnImpl || spawn;
  const outDir = subdir ? path.join(runRoot, 'dev-ledgers', String(subdir)) : path.join(runRoot, 'dev-ledgers');
  const files = [];
  if (!dataDir) return { outDir, files };
  fsImpl.mkdirSync(outDir, { recursive: true });
  for (const name of DEV_LEDGER_FILES) {
    const src = path.join(dataDir, name);
    const dest = path.join(outDir, name);
    if (!fileExists(fsImpl, src)) { files.push({ name, path: dest, ok: false, skipped: true }); continue; }
    let ok = false;
    try {
      const snap = await runChildWithDeadline(spawnImpl, process.execPath, [
        binScript('sqlite-snapshot.js', __dirname, { root: repoRoot }), src, dest, 'Ledger',
      ], {
        cwd: repoRoot,
        env: deps.childEnv || process.env,
        deadlineMs: deps.ledgerDeadlineMs || LEDGER_SNAPSHOT_DEADLINE_MS,
        setTimeoutImpl: deps.setTimeout,
        clearTimeoutImpl: deps.clearTimeout,
      });
      ok = Boolean(snap && snap.ok);
    } catch { ok = false; /* expected: a snapshot failure never blocks teardown */ }
    files.push({ name, path: dest, ok, skipped: !ok });
  }
  return { outDir, files };
}

/** Is a route alias present in a dev instance's route feed? */
function routePresent(routes, id) {
  const wanted = String(id || '');
  if (!wanted) return false;
  return (Array.isArray(routes) ? routes : []).some((route) => route && String(route.id) === wanted);
}

/**
 * Does the COPY brain carry a `model_providers` table? The check runs on the dev
 * instance's OWN copy (`<D>/memda-brain.db`), opened READ-ONLY, and asks `sqlite_master` ONLY — the
 * primary brain is never opened, and no credential column is ever read (the key is copy+chmod only).
 * A file that cannot be opened is reported as "not present" by the caller's wrapping.
 *
 * @returns {boolean}
 */
function brainHasModelProviders(brainPath, { openDb = null } = {}) {
  const open = openDb || ((file) => new (require('node:sqlite').DatabaseSync)(file, { readOnly: true, fileMustExist: true }));
  let db = null;
  try {
    db = open(brainPath);
    const row = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(MODEL_PROVIDERS_TABLE);
    return Boolean(row && row.name === MODEL_PROVIDERS_TABLE);
  } finally {
    if (db && typeof db.close === 'function') { try { db.close(); } catch { /* expected: a close failure never masks the probe */ } }
  }
}

/** Read a dev instance's route feed (read-only), reusing worker-context-ab's own feed reader. */
async function readDevRoutes(ctmPort, { memdaPort, fetchImpl, token = '' } = {}) {
  return ab.fetchRouteFeed(ctmPort, {
    ...(memdaPort === undefined ? {} : { memdaPort }),
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
    ...(token ? { token } : {}),
  });
}

/**
 * The `reuse` readiness gate: the dev CTM reports
 * /api/health ~210 s before its Memda child can serve the internal route feed, so
 * the probe's immediate feed read raced the listener and reported `route_feed: fetch failed`. Poll
 * {@link readDevRoutes} (the SAME reader, with the dev Memda token `ab` resolves from the instance
 * config) until it resolves, or throw once the deadline passes. Bounded so a genuinely broken
 * instance fails fast instead of hanging the probe.
 *
 * @returns {Promise<true>}
 */
async function waitForRouteFeed(ctmPort, {
  memdaPort, fetchImpl, token = '', timeoutMs = ROUTE_FEED_READY_TIMEOUT_MS, pollMs = ROUTE_FEED_POLL_MS, now = Date.now, sleep = ab.sleepMs,
} = {}) {
  const deadline = now() + timeoutMs;
  const feedPort = memdaPort === undefined ? ctmPort + 1 : memdaPort;
  let last = 'no attempt';
  while (now() < deadline) {
    try {
      await readDevRoutes(ctmPort, { memdaPort, fetchImpl, token });
      return true;
    } catch (error) {
      last = (error && error.message) || String(error);
    }
    await sleep(pollMs);
  }
  throw new Error(`dev Memda route feed on :${feedPort} never became reachable (last: ${String(last).slice(0, 200)})`);
}

/**
 * Spawn `packages/ctm/bin/dev.sh <mode> --live-network` for a dev instance. This mirrors
 * bin/worker-context-ab.js#startDevInstance's env construction (the `node` dir on PATH so dev.sh's
 * bare-`node` allowlist shell-out resolves under a systemd user manager, the CTM runtime bearer, the
 * logStream wiring) with ONE difference: the launch mode is a parameter, so `reuse` is possible.
 *
 * @returns {{child:object, ctmPort:number, memdaPort:number, token:string}}
 */
function spawnDevSh({ repoRoot, mode, network, ctmPort, dataDir, armEnv, token, logStream, spawnImpl = spawn }) {
  // DEV_MEMDA_PORT is passed EXPLICITLY (dev.sh would derive it as DEV_CTM_PORT + 1 anyway) so the
  // whole four-listener port set the dev instance owns is visible in one place.
  // MEMDA_DEV_DIR is passed EXPLICITLY too: it is the dir `prepareReuseDir` just built, so the
  // launcher must read THAT one — an inherited `process.env.MEMDA_DEV_DIR` (or a dev.sh default
  // computed from a different port) must never point dev.sh at a dir this harness did not prepare.
  const env = {
    ...process.env,
    ...armEnv,
    [DEV_DIR_ENV]: String(dataDir),
    DEV_CTM_PORT: String(ctmPort),
    DEV_MEMDA_PORT: String(ctmPort + 1),
  };
  if (token) env.CTM_TOKEN = token;
  // dev.sh appends the organisation's gateway hosts to its live-network allowlist by shelling out to
  // a BARE `node`; a durable job's PATH may have no nvm node, so the driver puts its own interpreter
  // dir first (bin/worker-context-ab.js:847-855).
  const nodeDir = path.dirname(process.execPath);
  const basePath = String(env.PATH || '');
  env.PATH = basePath ? `${nodeDir}${path.delimiter}${basePath}` : nodeDir;
  const scriptPath = binScript('dev.sh', __dirname, { root: repoRoot });
  const argv = [scriptPath, devModeFlag(mode)];
  // `--live-network` = dev.sh's BOUNDED allowlist; without it the proxy refuses every upstream dial.
  if (network === NETWORK_LIVE) argv.push('--live-network');
  // Run the script through the ONE shell seam (`packages/shared/platform/shell.js`): POSIX `/bin/sh -c`,
  // win32 PowerShell. The seam's own POSIX rule quotes the script path and each flag, so there is no
  // local shell-name literal and no local quoting rule.
  const invocation = userCommandInvocation(argv.map(quotePosix).join(' '));
  // Never leave a child pipe unread (bin/worker-context-ab.js:860-864): without a logStream the
  // output is discarded; the instance keeps its own logs in its data dir.
  const piped = Boolean(logStream);
  const child = spawnImpl(invocation.file, invocation.args, {
    cwd: repoRoot, env, stdio: ['ignore', piped ? 'pipe' : 'ignore', piped ? 'pipe' : 'ignore'], detached: false,
  });
  if (logStream) {
    if (child.stdout) child.stdout.on('data', (chunk) => logStream.write(chunk));
    if (child.stderr) child.stderr.on('data', (chunk) => logStream.write(chunk));
  }
  return { child, ctmPort, memdaPort: ctmPort + 1, token };
}

/**
 * Stop a dev instance through dev.sh's OWN `--stop <port>` launcher path (tools/dev.sh
 * supports it), then delete the scratch data dir.
 *
 * `dev.sh --stop` is the supported counterpart to the launcher: it SIGTERMs the launcher (whose own
 * EXIT trap runs `cleanup_dev`), stops the dir's session hosts through `ctm-dev-cleanup.js`, and
 * sweeps anything still carrying `CTM_DATA_DIR=<dir>`. It is reached through the ONE shell seam
 * (`packages/shared/platform/shell.js`), never a local shell-name literal. `--kill` there is dev.sh's own
 * graceful stop of the instance IT started — never a bare process `kill`.
 *
 * The data dir is ALWAYS removed afterwards: under `reuse` it holds a COPY of the provider key,
 * so it must not survive the instance.
 *
 * @returns {Promise<boolean>} true when `dev.sh --stop` exited 0
 */
async function stopDevInstance({ repoRoot = REPO_ROOT, ctmPort, dataDir = '', env = {}, spawnImpl = spawn, deps = {} } = {}) {
  const argv = [binScript('dev.sh', __dirname, { root: repoRoot }), '--stop', String(ctmPort)];
  const invocation = userCommandInvocation(argv.map(quotePosix).join(' '));
  const stopped = await runChildWithDeadline(spawnImpl, invocation.file, invocation.args, {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    deadlineMs: deps.stopDeadlineMs || DEV_STOP_DEADLINE_MS,
    setTimeoutImpl: deps.setTimeout,
    clearTimeoutImpl: deps.clearTimeout,
  });
  // Never leave the key copy behind, whichever way the stop went. The RESOLVED dir is
  // removed (it honours a MEMDA_DEV_DIR override), plus the conventional `<tmp>/memda-dev-<port>`
  // dev.sh itself would have made.
  if (dataDir) removeDirTree(fs, dataDir);
  ab.removeDevDataDir(ctmPort);
  return stopped.ok;
}

/**
 * Start a dev CTM (+ its Memda on ctmPort+1) in `mode` and, under `fresh`, seed one provider route
 * into it from the primary brain READ-ONLY. Under the default `reuse` mode no route is written (the
 * dev instance's own snapshot supplies its routes; see the module header).
 *
 * @param {object} opts
 *   worktreeRoot        the repo root dev.sh runs from (its default: this checkout)
 *   mode                'reuse' (default) or 'fresh'; 'refresh' is refused
 *   seedRouteProviderId a `model_providers.id` to copy READ-ONLY out of the primary brain, or ''
 *                       (used ONLY under `fresh`)
 *   env                 extra env for the dev child (the recall flag + the CTM import kill switches
 *                       are defaulted on top; `env` still overrides them)
 *   network             'live' (default) or 'local-only'
 *   token               the dev CTM's runtime bearer (minted when absent)
 *   deps                injection seams for tests: {ctmPort, token, spawnImpl, fetchImpl, openDb,
 *                       logStream, log, now, sleep, skipHealth, brainPath, seedToken, fs, readFile,
 *                       home, prodMemdaDir, childEnv, snapshotDeadlineMs, routeFeedTimeoutMs}
 * @returns {Promise<{ctmPort:number, memdaPort:number, dataDir:string, mode:string, token:string, stop:Function}>}
 */
async function startDevInstance({
  worktreeRoot = null, mode = MODE_REUSE, seedRouteProviderId = '', env = {}, network = NETWORK_LIVE, token = '', deps = {},
} = {}) {
  const repoRoot = worktreeRoot || REPO_ROOT;
  const ctmPort = Number(deps.ctmPort) || ab.pickDevPort();
  assertSafePort(ctmPort);
  const devMode = resolveDevMode(mode);
  const memdaPort = ctmPort + 1;
  const dataDir = resolveDevDataDir(ctmPort, env);
  assertNotPrimaryDataDir(dataDir, env);
  const devToken = token || deps.token || crypto.randomBytes(24).toString('hex');
  // The boot-time import kill switches are DEFAULTS — a caller's `env` still wins — so
  // every arm gets the identical, quieter dev instance (fairness) without inventing a new flag.
  const armEnv = { ...DEV_IMPORT_OFF_ENV, ...env, [JOB_AWARE_CONTEXT_ENV]: '0' };

  // Under `reuse` the dev dir must be BUILT before the launcher reads it (an empty
  // random dir left the instance with no routes and no provider key). The primary Memda data dir is
  // resolved dev.sh's way, with the caller's env bag spread over `process.env` so an exported
  // `DEV_SOURCE_MEMDA_DATA_DIR` (worktrees without their own `.env`) wins, exactly as for dev.sh.
  if (devMode === MODE_REUSE) {
    const prodMemdaDir = deps.prodMemdaDir
      || primaryMemdaDataDir({ env: { ...process.env, ...env }, repoRoot, readFile: deps.readFile, home: deps.home });
    await prepareReuseDir({ dataDir, prodMemdaDir, repoRoot, deps });
  }

  const dev = spawnDevSh({
    repoRoot,
    mode: devMode,
    network: network === NETWORK_LIVE ? NETWORK_LIVE : NETWORK_LOCAL,
    ctmPort,
    dataDir,
    armEnv,
    token: devToken,
    logStream: deps.logStream,
    spawnImpl: deps.spawnImpl,
  });

  const stop = () => stopDevInstance({ repoRoot, ctmPort, dataDir, env, spawnImpl: deps.spawnImpl, deps });

  // Health and route seeding both run AFTER the dev CTM is launched. If either fails, the instance
  // is already booting and would otherwise be left running for the rest of the host's uptime, so
  // tear it down through dev.sh's OWN `--stop` first, then rethrow the original error unchanged.
  try {
    if (deps.skipHealth !== true) {
      await ab.waitForHealth(ctmPort, {
        fetchImpl: deps.fetchImpl, now: deps.now, sleep: deps.sleep,
        // The harness waits longer than ab's 5-min default (a loaded box boots slowly).
        timeoutMs: deps.healthTimeoutMs || HEALTH_READY_TIMEOUT_MS,
      });
      // CTM health is NOT Memda readiness. Under `reuse` the probe reads the route
      // feed (and the EM starts programs) immediately after this returns, so wait for the feed to
      // answer 2xx first — otherwise the listener is still binding and the read is a readiness race.
      if (devMode === MODE_REUSE) {
        await waitForRouteFeed(ctmPort, {
          memdaPort, fetchImpl: deps.fetchImpl, now: deps.now, sleep: deps.sleep, timeoutMs: deps.routeFeedTimeoutMs,
        });
      }
    }
    // Under `reuse` the dev instance's own snapshot already carries its routes; the harness writes
    // NOTHING into it. Seeding is a `fresh`-only act (the module header explains why).
    if (devMode === MODE_FRESH && seedRouteProviderId) {
      await ab.waitForDevAdmin(memdaPort, { fetchImpl: deps.fetchImpl, now: deps.now, sleep: deps.sleep });
      await ab.seedRouteIntoInstance({
        providerId: seedRouteProviderId,
        memdaPort,
        brainPath: deps.brainPath,
        fetchImpl: deps.fetchImpl,
        openDb: deps.openDb,
        token: deps.seedToken || '',
        log: deps.log || (() => {}),
      });
    }
  } catch (error) {
    try { await stop(); } catch { /* expected: teardown never throws */ }
    throw error;
  }

  return {
    ctmPort,
    memdaPort,
    dataDir,
    mode: devMode,
    token: devToken,
    child: dev.child,
    stop,
  };
}

module.exports = {
  startDevInstance,
  stopDevInstance,
  assertSafePort,
  cleanupScriptPath,
  resolveDevMode,
  devModeFlag,
  resolveDevDataDir,
  primaryDataDir,
  primaryMemdaDataDir,
  assertNotPrimaryDataDir,
  prepareReuseDir,
  snapshotDevLedgers,
  DEV_LEDGER_FILES,
  dotenvValue,
  routePresent,
  readDevRoutes,
  waitForRouteFeed,
  brainHasModelProviders,
  spawnDevSh,
  REPO_ROOT,
  BIN_DIR,
  PRIMARY_PORTS,
  JOB_AWARE_CONTEXT_ENV,
  NETWORK_LIVE,
  NETWORK_LOCAL,
  MODE_REUSE,
  MODE_FRESH,
  DEV_MODES,
  PRIMARY_MEMDA_DIR_ENV,
  PRIMARY_MEMDA_DOTENV_KEY,
  HEALTH_READY_TIMEOUT_MS,
  KEYS_SUBDIR,
  PROVIDER_KEY_NAME,
  BRAIN_DB_NAME,
};
