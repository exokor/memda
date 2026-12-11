'use strict';

// Every CHILD of a `land` process runs with a
// data home under os.tmpdir(), never the owner's live one.
//
// the gate and verifier processes the landing runner starts inherited
// `CTM_DATA_DIR=~/.memda/data` -- the live data home -- through /proc/<pid>/environ. A verifier run
// wrote five `ctm-pre-v17-*.db` fixture backups into the live `backups/` folder and ran a keep-2
// prune there; one earlier test actually deleted the live data. The fix covered only the
// hermetic TEST children (tools/lib-test-env.js#DATA_HOME_ENV_KEYS) -- the landing queue was left
// inheriting whatever the `land` process was started with.
//
// Why this module exists at all, and why it PINS rather than DELETES:
//   * BOTH landing env builders copy `process.env` and scrub only GIT_* --
//     lib/landing/git.js#childEnv (the runner's own children: the train gate through
//     lib/landing/train.js#runShell, the verifier in lib/landing/merge-first.js, refresh/regenerate,
//     triage, the warm child, owner-merge, the successor probe) and lib/api/landing.js#cliEnv (the
//     CLI the server spawns) -- so a key present on `land` reaches every one of them, and the sites
//     that pass no `env:` at all (lib/landing/lease.js, integrator.js, forward.js) inherit it just the
//     same. One pin on the way IN covers all of them; twenty per-site fixes would not have to be
//     revisited when the next child is added.
//   * DELETING the keys is not enough. lib/data-dir.js#getDataDir() falls back to `~/.memda/data`
//     when CTM_DATA_DIR/MEMDA_DATA_DIR are unset -- the live home on this box -- so an unset key is
//     the same hazard wearing a different hat. Every key is therefore POINTED at scratch.
//
// What is pinned (DATA_HOME_DIR_KEYS) and what is deleted (DATA_HOME_DELETE_KEYS) is the
// packages/shared/primary-state-env.js#PRIMARY_STATE_ENV family, plus CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE
// (lib/main-db-census.js reads the previous-boot DB-guard record from it at module load, miss -> []),
// plus CTM_TEST_CHILD_DATA_DIR, whose presence is what packages/shared/live-data-guard.js#isPrimaryProcess
// reads to say "not the primary".
//
// NODE OPTIONS: the pinned process also carries the live-data SHIELD preload
// (packages/shared/live-data-shield.cjs) so the destructive `fs` entry points refuse a marked live directory in
// every descendant, no matter how it was started. Absent shield file -> no preload, never a throw.
//
// LIFETIME: the scratch directory is per `land` PROCESS -- each runner, including a hand-off
// successor, gets its own. A dead owner's directory is pruned by the NEXT start, but ONLY when its
// name carries OUR pid namespace (`<pid>-<ns>-XXXXXX`, the inode of /proc/self/ns/pid) and the
// directory is at least MIN_PRUNE_AGE_MS old. Both conditions exist because the pid alone proves
// nothing: a `land` inside a sandbox with its own PID namespace (Codex bwrap on Linux) sees every
// host pid as dead, and a detached descendant (owner-merge's durable post-merge job, a fleet-apply
// helper) deliberately outlives the `land` that started it -- each of them would otherwise reap a
// RUNNING process's scratch mid-run. Everything else -- a legacy `<pid>-XXXXXX` name, another
// namespace, a young directory -- is left alone: a leak in /tmp until reboot, never a deletion.
//
// The pin also remembers the values it REPLACED, in-process and on disk, and exports
// `liveEnv()` to restore them. Exactly one consumer may use it (the restart scheduling in
// lib/landing/sync.js), because the fleet-apply helper it launches keeps its lock, state and log
// under the LIVE `<CTM_DATA_DIR>/fleet/` -- a helper pinned to scratch means no mutual exclusion,
// state nobody reads, and a scratch the next `land` start may prune while the helper waits for idle.
//
// The record must also survive a RUNNER HAND-OFF, and the file alone did not.
// Since the hand-off every landing logged `primary not updated ...: post-land apply disabled on
// this box` (sync-cli.js `no_env`): the successor runner (spawned by its predecessor through
// lib/landing/runner-launch.js, so its env IS the predecessor's pinned env) found its ancestor's
// `.live-home.json` saying `{"keys":{}}` -- the chain had started at an earlier runner whose legacy
// `<pid>-XXXXXX` scratch had no record, an unknown original reads as unset, and every successor copied
// that empty record forward. So the hand-off now carries the live home EXPLICITLY: `withLiveHome(env)`
// (called by runner-launch for the env the successor starts with) adds LIVE_HOME_ENV, the JSON record
// of THIS process's originals, bound to THIS process's scratch dir; the successor's pin consumes it
// and DELETES it, so no gate, verifier or test child ever inherits it. A carrier is honoured only
// while the env's CTM_DATA_DIR is still the scratch it was bound to (a harness that re-pointed the
// data home gets nothing from a stray carrier), and its values pass the same scratch scrub as
// everything else: a process whose only value is a scratch path still has NO original, and the
// restart guard still refuses `no_env`. The `.live-home.json` read stays as the fallback for a
// predecessor that predates the carrier and for the lkg re-exec.
//
// There is deliberately NO env-var escape hatch: this is the live-data isolation work's design rule,
// and an opt-out would be inherited by exactly the children it exists to protect.
//
// NODE BUILTINS ONLY (fs, os, path), by construction -- the same rule lib/landing/lkg-exec.js
// documents: this file is required from `bin/land.js` line 2, BEFORE anything else in `lib/landing/`
// is loaded, so it must load and run when a syntax error, a throwing require or a missing dependency
// anywhere else in the landing library would stop the CLI.
//
// The ONE command that must stay unpinned is the fleet walk: lib/landing/fleet-sync.js reads
// `<dataDir>/fleet-sync.json` (getDataDir(), the owner's ordered repo list, plus `os.homedir()` to
// expand `~`). Its REAL spelling is `land sync --fleet` -- that is what the fleet-sync skill runs and
// what bin/land.js's flag parser (`--fleet` is a boolean flag) routes to cmdFleetSync; `fleet-sync` is
// kept as the accepted alias spelling so the rule is the verb's identity, not one argv layout. Every
// other verb is pinned; pinProcess() returns null and changes nothing for these two.

const fs = require('fs');
const os = require('os');
const path = require('path');

/** The one directory every scratch data home is created under, inside os.tmpdir(). */
const SCRATCH_DIRNAME = 'ctm-land-data-home';

/** The alias spelling of the fleet walk, whose own data-dir read is legitimate. */
const FLEET_SYNC_VERB = 'fleet-sync';

/** The real spelling of the same command: `land sync --fleet` (bin/land.js's `sync` case). */
const FLEET_SYNC_VERB_REAL = 'sync';

/** The boolean flag that turns `sync` into the fleet walk. */
const FLEET_FLAG = '--fleet';

/** The shield preload, resolved relative to this file: <repo>/shared/live-data-shield.cjs. */
const DEFAULT_SHIELD_PATH = path.resolve(__dirname, '..', '..', '..', 'shared', 'live-data-shield.cjs');

/** The four scratch directories every pin creates (mkdir -p). */
const SCRATCH_SUBDIRS = Object.freeze(['ctm-data', 'memda-data', 'ctm-backups', 'memda-backups']);

/** Keys POINTED at scratch, with the path under the scratch dir each one takes. */
const DATA_HOME_DIR_KEYS = Object.freeze({
  CTM_DATA_DIR: 'ctm-data',
  MEMDA_DATA_DIR: 'memda-data',
  CTM_BACKUP_DIR: 'ctm-backups',
  MEMDA_BACKUP_DIR: 'memda-backups',
  // lib/main-db-census.js#REQUEST_VIOLATIONS_FILE: the previous-boot DB-guard record, read at module
  // load by the route-golden generator through derived-fresh; a missing file reads as [].
  CTM_MAIN_DB_REQUEST_VIOLATIONS_FILE: 'ctm-data/db-census-violations.json',
  // "This process is not the primary" for packages/shared/live-data-guard.js#isPrimaryProcess.
  CTM_TEST_CHILD_DATA_DIR: 'ctm-data',
});

/** Keys DELETED: each one names a live/primary location, and none has a scratch equivalent. */
const DATA_HOME_DELETE_KEYS = Object.freeze([
  'CTM_INSTANCE_ID',
  'CTM_PRIMARY_DATA_DIR',
  'CTM_PRODUCTION_DATA_DIR',
  'MEMDA_PRIMARY_DATA_DIR',
]);

/** A scratch directory's name: `<pid>-<pid-namespace>-XXXXXX` (the mkdtemp suffix is the random tail). */
const SCRATCH_OWNER_RE = /^(\d+)-(\d+)-/;

/** Bound on one prune pass, so a pathological scratch root cannot turn a `land` start into a scan. */
const MAX_PRUNE_PER_CALL = 64;

/** A dead owner's scratch dir is only reaped once it is this old: a detached descendant can outlive us. */
const MIN_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;

/** The pid namespace as it cannot be read (macOS, a kernel with no /proc): "not provably ours". */
const NS_FALLBACK = '0';

/** The file inside every scratch dir that records the values the pin replaced (mode 0600). */
const LIVE_HOME_FILE = '.live-home.json';

/** Its format marker: a reader that does not know this number treats the file as unreadable. */
const LIVE_HOME_FORMAT = 1;

/** The env key a runner hand-off carries the live-home record in. Never inherited past a pin. */
const LIVE_HOME_ENV = 'LAND_LIVE_HOME';

/** Every key a pin may replace: the two families above, plus NODE_OPTIONS (the shield preload). */
const LIVE_HOME_KEYS = Object.freeze([
  ...Object.keys(DATA_HOME_DIR_KEYS),
  ...DATA_HOME_DELETE_KEYS,
  'NODE_OPTIONS',
]);

/**
 * The pre-pin values for THIS process, `{<key>: <string>}` for the keys that were set (an absent key
 * was absent before the pin, so restoring it means deleting it). `null` until a pin runs: a process
 * that was never pinned has nothing to restore.
 */
let originals = null;

/** The scratch dir THIS process's pin pointed CTM_DATA_DIR into (the binding a carrier names), or null. */
let pinnedScratch = null;

const fsImplOf = (options) => (options && options.fs) || fs;
const killOf = (options) => (options && options.kill) || process.kill;

function ownerPid(options) {
  const pid = options ? options.pid : undefined;
  return Number.isSafeInteger(pid) && pid > 0 ? pid : process.pid;
}

/**
 * This process's PID namespace inode as a string -- the digits of `fs.readlinkSync('/proc/self/ns/pid')`
 * (`pid:[4026531836]`), or NS_FALLBACK when it cannot be read (macOS, a kernel without /proc, a
 * sandbox that hides it). Two `land` processes can only reason about each other's pids when this
 * matches, because `kill(pid, 0)` — the prune's liveness probe — is answered in the CALLER's
 * namespace: a process in another namespace looks provably dead while running happily next to us.
 */
function nsIdOf(options = {}) {
  const injected = options ? options.nsId : undefined;
  if (Number.isSafeInteger(injected) && injected >= 0) return String(injected);
  if (typeof injected === 'string' && injected) return injected;
  try {
    const link = String(fs.readlinkSync('/proc/self/ns/pid')).trim();
    const match = /^pid:\[(\d+)\]$/.exec(link);
    return match ? match[1] : NS_FALLBACK;
  } catch (error) {
    /* expected: no /proc on this host (macOS) -- every scratch dir there is ours to judge, and '0'
       reads as "same namespace" for exactly that reason */
    return NS_FALLBACK;
  }
}

/**
 * True for a path inside ANY scratch root (`…/ctm-land-data-home/…`), whatever tmpdir it was made
 * under: an ancestor `land` may have run with a different TMPDIR than this one, so comparing against
 * this process's own scratchRoot() alone would let an ancestor's scratch path pass as "live".
 */
function isScratchPath(value, scratch) {
  const resolved = path.resolve(value);
  if (resolved.startsWith(`${path.resolve(scratch)}${path.sep}`)) return true;
  return resolved.split(path.sep).includes(SCRATCH_DIRNAME);
}

/** Drop any value that names a path under a scratch root: those are pin artifacts, never a live home. */
function scrubOriginals(values, scratch) {
  const out = {};
  if (!values || typeof values !== 'object') return out;
  for (const key of LIVE_HOME_KEYS) {
    const value = values[key];
    if (typeof value !== 'string' || !value) continue;
    if (key !== 'NODE_OPTIONS' && isScratchPath(value, scratch)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * The ancestor's scratch dir that `ctmDataDir` belongs to, when it is exactly
 * `<some tmpdir>/ctm-land-data-home/<name>/ctm-data` — the shape a `land` pinned by an ANCESTOR `land`
 * carries (the ancestor's TMPDIR may differ from ours). Null for anything else (a live dir, a
 * hand-written path).
 */
function pinnedScratchOwner(ctmDataDir) {
  if (typeof ctmDataDir !== 'string' || !ctmDataDir) return null;
  const resolved = path.resolve(ctmDataDir);
  if (path.basename(resolved) !== DATA_HOME_DIR_KEYS.CTM_DATA_DIR) return null;
  const dir = path.dirname(resolved);
  if (path.basename(path.dirname(dir)) !== SCRATCH_DIRNAME) return null;
  const name = path.basename(dir);
  return name === '.' || name === '..' || !name ? null : dir;
}

/** The `.live-home.json` of `scratchDir`, or null when it is absent/unreadable/foreign-formatted. */
function readLiveHome(scratchDir, options = {}) {
  try {
    const raw = fsImplOf(options).readFileSync(path.join(scratchDir, LIVE_HOME_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.format !== LIVE_HOME_FORMAT || !parsed.keys || typeof parsed.keys !== 'object') return null;
    return scrubOriginals(parsed.keys, scratchRoot(options));
  } catch (error) {
    /* expected: no record from the ancestor (or an unreadable/malformed one) -- the caller reads an
       unknown original as UNSET, which makes the restart guard refuse `no_env` instead of restarting
       a CTM against a scratch data dir */
    return null;
  }
}

/** Write `<scratchDir>/.live-home.json` (mode 0600). Best-effort: the pin is the safety property. */
function writeLiveHome(scratchDir, keys, options = {}) {
  try {
    fsImplOf(options).writeFileSync(
      path.join(scratchDir, LIVE_HOME_FILE),
      JSON.stringify({ format: LIVE_HOME_FORMAT, keys }),
      { mode: 0o600 },
    );
    return true;
  } catch (error) {
    /* expected: an unwritable scratch dir -- a child that cannot read the record treats every original
       as unset, which is the safe direction (no restart) */
    return false;
  }
}

/**
 * The record a hand-off carried in LIVE_HOME_ENV, scrubbed, or null when there is none to honour: an
 * absent/malformed/foreign-format value, or one bound to a scratch dir that is not the one this env's
 * CTM_DATA_DIR still names.
 */
function carriedLiveHome(env, options = {}) {
  const raw = env ? env[LIVE_HOME_ENV] : undefined;
  if (typeof raw !== 'string' || !raw) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    /* expected: a mangled carrier is no carrier -- the file fallback (or "unknown") decides */
    return null;
  }
  if (!parsed || parsed.format !== LIVE_HOME_FORMAT || typeof parsed.scratch !== 'string' || !parsed.keys || typeof parsed.keys !== 'object') return null;
  const owner = pinnedScratchOwner(env.CTM_DATA_DIR);
  if (!owner || path.resolve(owner) !== path.resolve(parsed.scratch)) return null;
  return scrubOriginals(parsed.keys, scratchRoot(options));
}

/**
 * The values a pin of `env` must preserve, in this order: the record a hand-off CARRIED, or
 * -- when an ANCESTOR `land` already pinned this env -- the record THAT pin wrote to its scratch dir,
 * or the incoming values. A scratch path is never an original, in any direction: an unknown original
 * reads as unset.
 */
function originalsFrom(env, options = {}) {
  const source = env || {};
  const scratch = scratchRoot(options);
  const carried = carriedLiveHome(source, options);
  if (carried) return carried;
  const ancestor = pinnedScratchOwner(source.CTM_DATA_DIR);
  if (ancestor) return readLiveHome(ancestor, options) || {};
  return scrubOriginals(source, scratch);
}

/**
 * A NEW env object with the pre-pin values restored: every key the pin replaced gets its original
 * value back, and is DELETED when it had none (which is also how the shield preload leaves
 * NODE_OPTIONS). In a process that was never pinned -- the fleet walk, or this module required by a
 * test without pinProcess -- it is a copy of `baseEnv`, unchanged.
 *
 * This exists for exactly ONE consumer class: the code that has to talk about the LIVE CTM, which
 * today is only the restart scheduling (lib/landing/sync.js#scheduleRestartAfterMove ->
 * lib/fleet-update.js#scheduleLocalApply). A gate, verifier or test child must NEVER be given it --
 * that is the live-data reach that was closed.
 */
function liveEnv(baseEnv = process.env) {
  const out = { ...(baseEnv || {}) };
  if (!originals) return out;
  for (const key of LIVE_HOME_KEYS) {
    if (Object.prototype.hasOwnProperty.call(originals, key)) out[key] = originals[key];
    else delete out[key];
  }
  delete out[LIVE_HOME_ENV];
  return out;
}

/**
 * A NEW env for a successor `land` RUNNER -- `env` plus LIVE_HOME_ENV, this process's
 * originals bound to this process's scratch dir, so the successor's pin learns the live home from its
 * launcher and not from whatever a chain of scratch records says. In a process that was never pinned
 * there is nothing to carry (its env IS its live env): a copy of `env` without any stale carrier.
 *
 * Exactly ONE caller: lib/landing/runner-launch.js#launchRunner (the hand-off and every runner a
 * pinned `land` starts). The successor's pin deletes the key again, so it never reaches a gate child.
 */
function withLiveHome(env = process.env) {
  const carrying = Boolean(originals && pinnedScratch);
  // Nothing to add and nothing stale to drop: hand back the caller's own object (the launcher's
  // "the child inherits exactly the env it was given" contract, tests/landing-runner-code).
  if (!carrying && !(env && Object.prototype.hasOwnProperty.call(env, LIVE_HOME_ENV))) return env;
  const out = { ...(env || {}) };
  delete out[LIVE_HOME_ENV];
  if (!carrying) return out;
  out[LIVE_HOME_ENV] = JSON.stringify({ format: LIVE_HOME_FORMAT, scratch: pinnedScratch, keys: originals });
  return out;
}

/** Test hook: forget the originals, as a fresh `land` process (a new module instance) would start. */
function _resetForTest() {
  originals = null;
  pinnedScratch = null;
}

/** The directory every scratch dir is created under: `<os.tmpdir()>/ctm-land-data-home`. */
function scratchRoot(options = {}) {
  const tmpdir = options && typeof options.tmpdir === 'string' && options.tmpdir ? options.tmpdir : os.tmpdir();
  return path.join(tmpdir, SCRATCH_DIRNAME);
}

/**
 * True for the fleet walk, the one command whose own data-dir read is legitimate: the alias
 * `land fleet-sync`, and the real `land sync --fleet` (parsed the way bin/land.js parses it -- a
 * boolean `--fleet` flag, before a `--` terminator, after the verb at argv[2]).
 */
function isFleetSyncVerb(argv) {
  if (!Array.isArray(argv)) return false;
  const verb = argv[2];
  if (verb === FLEET_SYNC_VERB) return true;
  if (verb !== FLEET_SYNC_VERB_REAL) return false;
  for (let index = 3; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') return false;
    if (arg === FLEET_FLAG) return true;
  }
  return false;
}

/** True only when the pid is provably gone (ESRCH). EPERM and an unprobeable pid count as alive. */
function pidAlive(pid, kill) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return !(error && error.code === 'ESRCH');
  }
}

/**
 * Remove up to MAX_PRUNE_PER_CALL scratch dirs that are provably OURS to reap, and no others. A
 * directory is reaped only when all three hold:
 *   * its name parses as `<pid>-<ns>-…` with `<ns>` equal to OUR pid namespace (a legacy
 *     `<pid>-XXXXXX` name and anything unparseable is never touched: it leaks in /tmp until reboot);
 *   * the pid is provably gone (ESRCH -- EPERM and an unprobeable pid count as alive); and
 *   * its mtime is older than MIN_PRUNE_AGE_MS.
 * The age rule is what protects a detached descendant (owner-merge's durable post-merge job, a
 * fleet-apply helper) that outlives the `land` which started it; the namespace rule is what protects
 * every host `land` from a sandboxed one. PID reuse inside one namespace can only make a DEAD owner
 * look alive, so its directory is kept longer -- the failure direction is a leak, never a deletion.
 * Best-effort: a failed removal is not an error (the dir is a stale temp directory, and the next
 * start retries).
 */
function pruneDeadScratch(parent, options = {}) {
  const fsImpl = fsImplOf(options);
  let entries = [];
  try {
    entries = fsImpl.readdirSync(parent, { withFileTypes: true });
  } catch (error) {
    /* expected: the scratch root does not exist yet (ENOENT) -- nothing has leaked */
    return;
  }
  const kill = killOf(options);
  const ns = nsIdOf(options);
  const now = typeof options.now === 'number' ? options.now : Date.now();
  let removed = 0;
  for (const entry of entries) {
    if (removed >= MAX_PRUNE_PER_CALL) break;
    if (!entry.isDirectory()) continue;
    const match = SCRATCH_OWNER_RE.exec(entry.name);
    if (!match) continue;
    if (match[2] !== ns) continue;
    const dir = path.join(parent, entry.name);
    const owner = Number(match[1]);
    if (pidAlive(owner, kill)) continue;
    let ageMs = null;
    try {
      ageMs = now - fsImpl.statSync(dir).mtimeMs;
    } catch (error) {
      /* expected: the dir vanished under us (another `land` pruned or the owner removed it) -- there
         is nothing left to reap, and an unreadable age is never a reason to delete */
      ageMs = null;
    }
    if (!(typeof ageMs === 'number' && ageMs > MIN_PRUNE_AGE_MS)) continue;
    try {
      fsImpl.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      /* expected: a directory another process is removing, or a filesystem that refuses -- a failed
         prune leaves a stale temp dir behind and must never fail the `land` invocation */
    }
  }
}

/**
 * Create a fresh scratch data home (`<root>/<pid>-<ns>-XXXXXX`, named for this process and its pid
 * namespace), pruning provably-dead same-namespace owners' dirs first. The empty age window of a dir
 * created here is immaterial: only other processes' dirs are ever candidates.
 */
function newScratch(options = {}) {
  const fsImpl = fsImplOf(options);
  const parent = scratchRoot(options);
  fsImpl.mkdirSync(parent, { recursive: true });
  pruneDeadScratch(parent, options);
  return fsImpl.mkdtempSync(path.join(parent, `${ownerPid(options)}-${nsIdOf(options)}-`));
}

/** `--require=<resolved shield>` when that file exists, null otherwise (never a throw). */
function shieldFlag(options = {}) {
  const candidate = options && typeof options.shieldPath === 'string' && options.shieldPath
    ? options.shieldPath
    : DEFAULT_SHIELD_PATH;
  try {
    if (!fsImplOf(options).existsSync(candidate)) return null;
  } catch (error) {
    /* expected: an unreadable preload path counts as absent -- the shield is defence in depth */
    return null;
  }
  return `--require=${path.resolve(candidate)}`;
}

/** NODE_OPTIONS with the shield `--require` appended once (the tools/lib-test-env.js idiom). */
function addShieldRequire(nodeOptions, options = {}) {
  const flag = shieldFlag(options);
  if (!flag) return nodeOptions;
  const current = String(nodeOptions || '');
  if (current.includes(flag)) return current;
  return current ? `${current} ${flag}` : flag;
}

/**
 * A NEW env object with every data-home key pointed at `scratchDir`, the delete family removed, the
 * four scratch dirs created, and the shield preload on NODE_OPTIONS. Never mutates `env`.
 */
function pinDataHome(env, scratchDir, options = {}) {
  const out = { ...(env || {}) };
  for (const key of Object.keys(DATA_HOME_DIR_KEYS)) out[key] = path.join(scratchDir, DATA_HOME_DIR_KEYS[key]);
  for (const key of DATA_HOME_DELETE_KEYS) delete out[key];
  const nodeOptions = addShieldRequire(out.NODE_OPTIONS, options);
  // Only ever REPLACED by a value the helper actually produced: an absent shield file leaves
  // NODE_OPTIONS exactly as it was, including "not set at all".
  if (nodeOptions !== out.NODE_OPTIONS) out.NODE_OPTIONS = nodeOptions;
  const fsImpl = fsImplOf(options);
  for (const sub of SCRATCH_SUBDIRS) {
    try {
      fsImpl.mkdirSync(path.join(scratchDir, sub), { recursive: true });
    } catch (error) {
      /* expected: the scratch dir could not be created -- the keys are still pinned AWAY from live
         data, which is the property this module exists to guarantee */
    }
  }
  return out;
}

/**
 * Pin THIS `land` process's environment (and therefore every child it starts) to a fresh scratch data
 * home. Called from `bin/land.js` line 2, before the lkg re-exec, so a re-executed last-known-good CLI
 * inherits the pinned env too.
 *
 * @param {string[]} argv process.argv of the CLI
 * @param {{env?:object, tmpdir?:string, pid?:number, nsId?:string|number, now?:number, shieldPath?:string,
 *   fs?:object, kill?:Function}} [options]
 * @returns {{scratch:string}|null} the directory every key was pointed at, or null for the fleet walk
 *
 * Never throws: a failure to create the scratch dir still DELETES the four live dir values and points
 * them at a path under os.tmpdir() -- the one outcome that is never acceptable is a live value
 * surviving into a gate or verifier child.
 *
 * Before it replaces anything, the pin records what it is about to replace (see `liveEnv`) in module
 * state and in `<scratch>/.live-home.json`, so a descendant `land` -- and the one consumer allowed to
 * ask for the live values -- can still name the owner's real data home.
 */
function pinProcess(argv, options = {}) {
  const env = (options && options.env) || process.env;
  if (isFleetSyncVerb(argv)) return null;
  let scratch = null;
  try {
    scratch = newScratch(options);
  } catch (error) {
    /* expected: no scratch dir could be made (an unwritable tmpdir, a flaky filesystem) -- the
       fallback below still points every key under os.tmpdir() */
  }
  const dir = scratch || path.join(scratchRoot(options), `${ownerPid(options)}-unavailable`);
  originals = originalsFrom(env, options);
  pinnedScratch = path.resolve(dir);
  // Consumed: a carrier is for THIS pin only, and must never reach a gate or verifier child.
  delete env[LIVE_HOME_ENV];
  if (scratch) writeLiveHome(dir, originals, options);
  let pinned = null;
  try {
    pinned = pinDataHome(env, dir, options);
  } catch (error) {
    /* expected: the pin is recomputed key-by-key below, so an unexpected throw still cannot leave a
       live value behind */
  }
  for (const key of Object.keys(DATA_HOME_DIR_KEYS)) {
    env[key] = pinned && typeof pinned[key] === 'string' ? pinned[key] : path.join(dir, DATA_HOME_DIR_KEYS[key]);
  }
  for (const key of DATA_HOME_DELETE_KEYS) delete env[key];
  const nodeOptions = addShieldRequire(env.NODE_OPTIONS, options);
  if (nodeOptions !== env.NODE_OPTIONS) env.NODE_OPTIONS = nodeOptions;
  return { scratch: dir };
}

module.exports = {
  pinProcess,
  pinDataHome,
  newScratch,
  scratchRoot,
  pruneDeadScratch,
  isFleetSyncVerb,
  shieldFlag,
  addShieldRequire,
  pidAlive,
  liveEnv,
  withLiveHome,
  nsIdOf,
  _resetForTest,
  DATA_HOME_DIR_KEYS,
  DATA_HOME_DELETE_KEYS,
  LIVE_HOME_KEYS,
  LIVE_HOME_FILE,
  LIVE_HOME_FORMAT,
  LIVE_HOME_ENV,
  MIN_PRUNE_AGE_MS,
  NS_FALLBACK,
  SCRATCH_SUBDIRS,
  SCRATCH_DIRNAME,
  FLEET_SYNC_VERB,
  FLEET_SYNC_VERB_REAL,
  FLEET_FLAG,
  DEFAULT_SHIELD_PATH,
};
