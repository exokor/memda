'use strict';
// The single per-repository runner lease — one writer, no daemon.
//
// Ported (copied with attribution, never imported — bin/ files are pinned by
// tools/test-broker-protocol.manifest.json) from tools/test-slot-broker.js:
//   _claimDir       (:600-620)  mkdtemp stage + renameSync into place
//   _verifiedRemove (:388-440)  re-read the stamp, require record equality, rename to a private
//                               tombstone, then remove the tombstone (never rm -rf a live claim)
//   _reapIfDead     (:530-547)  kill(pid, 0) -> ESRCH, plus a lease-age + registry check; an
//                               unreadable stamp is never reaped
//
// Layout: `landing/runner/lease/owner.json` (the DIRECTORY is what gets renamed). Use
// leaseDir()/leasePath() — nothing else should hardcode these paths.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { landingError } = require('./git');
const { readJsonSafe, writeJsonAtomic } = require('./state');

// Heartbeat freshness window. A constant on purpose — the queue has no flags.
const LAND_HEARTBEAT_MS = 10000;
// The heartbeat-age CEILING past which a live `land` pid stops being
// trusted. The pid-reuse clause deliberately lets a live `land` process hold the lease however quiet
// it is, because a QUIET runner (a 1–3 h gate) is normal. A runner whose heartbeat loop has DIED —
// stopped on a debugger, deprioritised starved, or a leaked/suspended scope — is not, and before this
// ceiling it was un-reapable: every later runner saw "a live land pid" and waited forever (the
// "two runners alive" interval). 30 min is ~180 heartbeats.
const LAND_LEASE_DEAD_MS_DEFAULT = 1800000;
// pid-reuse clause: a stale lease whose pid is alive is only dead when that pid is not a
// live `land` process. Matches `land`, `land.js`, `node .../bin/land.js` — and nothing else.
const LAND_PROCESS_RE = /\bland(?:\.js)?\b/;

// The SYNC WAIT's bounded liveness window, deliberately much tighter than the 30 min
// takeover ceiling above and never used for takeover. `LAND_HEARTBEAT_MS` is the runner's own interval
// (`startHeartbeat` in bin/land.js sets a 10 s timer), and that loop keeps ticking through a long gate
// — the gate itself runs in an async child, so a runner that is genuinely alive shows a heartbeat at
// most a few intervals old even mid-gate. 6 intervals (60 s) leaves room for a couple of missed ticks
// on a loaded filesystem while staying far below the ceiling, so a runner QUIET for a minute stops
// being waited on. A heartbeat at or past the window is NOT alive (the boundary is inclusive so the
// 60 s row — which the 30 min rule read as alive — is the first quiet one). The takeover
// decision (`isDead`) keeps its own, much longer ceiling: "never let two runners own a lease" is a
// different question from "should this waiter keep polling".
const LAND_RESPONSIVE_MS = 6 * LAND_HEARTBEAT_MS;

const RUNNER_DIRNAME = 'runner';
const LEASE_DIRNAME = 'lease';
const OWNER_FILENAME = 'owner.json';

function runnerDir(root) {
  return path.join(root, RUNNER_DIRNAME);
}

function leaseDir(root) {
  return path.join(runnerDir(root), LEASE_DIRNAME);
}

function leasePath(root) {
  return path.join(leaseDir(root), OWNER_FILENAME);
}

function isLeaseRecord(record) {
  return Boolean(record) && typeof record === 'object' && typeof record.pid === 'number' && typeof record.token === 'string';
}

// The runner advertises what it can do. A runner spawned from an older `land.js` has no
// `caps`, which is how `land cancel --force` (and `urgent`) tells "this runner will
// honour a stop request" from "this runner will overwrite the state I am about to write".
function hasCap(record, cap) {
  return Boolean(record) && Array.isArray(record.caps) && record.caps.includes(cap);
}

function isProcessAlive(pid, kill) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH = gone; EPERM = exists but not ours, i.e. alive.
    return !(error && error.code === 'ESRCH');
  }
}

// `opts.now` is a number or a function, so a caller can freeze or advance the clock.
function nowValue(opts = {}) {
  const now = opts.now;
  if (typeof now === 'function') return now();
  if (typeof now === 'number') return now;
  return Date.now();
}

function isStale(record, opts = {}) {
  if (!isLeaseRecord(record)) return false;
  const heartbeat = Date.parse(record.heartbeatAt);
  if (!Number.isFinite(heartbeat)) return false;
  return nowValue(opts) - heartbeat > 3 * LAND_HEARTBEAT_MS;
}

// pid-reuse probe: the command line of a live pid, or null when it cannot be read (the
// process exited between the liveness check and this call, ps is missing, ...). null is
// "unknown", which is never treated as dead.
function processCommand(pid) {
  const res = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  if (!res || res.error || res.status !== 0) return null;
  const command = String(res.stdout || '').trim();
  return command === '' ? null : command;
}

// The ceiling `isDead` applies to a live `land` pid's heartbeat, in milliseconds. Read
// PER CALL (never at module load) so `LAND_LEASE_DEAD_MS` is honoured by the next decision this process
// makes, and overridable from `opts.deadMs` so a test can drive the boundary without waiting. A value
// that is not a positive, finite number reads as the source default — never as "dead at once" (`0`) or
// as "never" (NaN) — the same reading `queue.js`/`drain-settle.js` give their own flags.
function leaseDeadMs(opts = {}) {
  if (typeof opts.deadMs === 'number' && Number.isFinite(opts.deadMs)) return opts.deadMs;
  const value = Number(process.env.LAND_LEASE_DEAD_MS);
  return value > 0 ? value : LAND_LEASE_DEAD_MS_DEFAULT;
}

// liveness. Dead iff `kill(pid, 0)` -> ESRCH, OR the heartbeat is older than
// 3 x LAND_HEARTBEAT_MS AND the pid is not a live `land` process (a pid the OS reused after the
// runner died, which is exactly what the ESRCH test alone cannot see), OR that pid IS a
// live `land` process whose heartbeat is older than `leaseDeadMs`: a live process that has not
// heartbeated for that long is WEDGED, not busy (its heartbeat interval is 10 s), and treating it as
// alive is what let one such runner hold every successor off the repository for good. A
// missing/unreadable stamp is never dead: we cannot tell a dead owner from one we merely failed to read.
function isDead(record, opts = {}) {
  if (!isLeaseRecord(record)) return false;
  const kill = opts.kill || process.kill;
  if (!isProcessAlive(record.pid, kill)) return true;
  if (!isStale(record, opts)) return false;
  const probe = opts.processCommand || processCommand;
  const command = probe(record.pid);
  if (typeof command !== 'string') return false;
  if (!LAND_PROCESS_RE.test(command)) return true;
  const heartbeat = Date.parse(record.heartbeatAt);
  if (!Number.isFinite(heartbeat)) return false; // unreachable via isStale; kept so this stays total
  return nowValue(opts) - heartbeat > leaseDeadMs(opts);
}

// The bounded liveness verdict the SYNC WAIT uses in place of `!isDead`. `isDead` is a
// TAKEOVER rule (may this process reap the holder and become the runner?) and must stay conservative;
// this is a WAITING rule (is there still a runner working this queue right now?) and must be bounded.
// THREE states, never two: `alive` (a fresh heartbeat, and not dead), `dead` (isDead: no pid, a pid
// the OS reused for something that is not a `land` process, or a wedged live pid past the ceiling),
// and `quiet`/`unknown` (a heartbeat at/older than `LAND_RESPONSIVE_MS`, an unparsable heartbeat, or
// no record at all) — and quiet/unknown is NOT alive, which is what bounds the waiter.
//
// Cost is why this is not a fresh-`ps`-probe predicate: `waitForSyncJob` polls every POLL_MS (200 ms)
// for the WHOLE train (a gate can be 40 min), and one synchronous `ps` probe measured 46.8 ms on the
// loaded host this fix is for — a per-poll probe would block seconds of CPU per minute and help cause
// the very EAGAIN it is meant to survive. isDead is cheap on the healthy path (its `ps` probe runs
// only in the 30 s..ceiling stale band) and its answer is exactly the DEAD state; the heartbeat window
// below supplies the bounded ALIVE state. `kill`/`processCommand`/`now` seams pass through to isDead
// unchanged, including its "unreadable ps is never dead" reading — which cannot turn a QUIET runner
// into an alive one, because the window check below rejects it first.
function isResponsive(record, opts = {}) {
  if (!isLeaseRecord(record)) return false;
  if (isDead(record, opts)) return false;
  const heartbeat = Date.parse(record.heartbeatAt);
  if (!Number.isFinite(heartbeat)) return false; // unparsable stamp is not a live waiter
  return nowValue(opts) - heartbeat < LAND_RESPONSIVE_MS;
}

function read(root) {
  const record = readJsonSafe(leasePath(root));
  return isLeaseRecord(record) ? record : null;
}

// Verified removal: re-read IMMEDIATELY before removing and require the stamp to still be the one
// the decision was made on. The removal itself renames the whole directory to a private
// tombstone FIRST (a single syscall, so the path is never briefly empty — rename onto an EMPTY
// directory would otherwise succeed and a concurrent claimant could slip in) and only then
// removes the tombstone.
function verifiedRemove(dir, expected) {
  const current = readJsonSafe(path.join(dir, OWNER_FILENAME));
  if (!isLeaseRecord(current) || !expected || current.token !== expected.token) return false;
  const tombstone = `${dir}.dead-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(dir, tombstone);
  } catch (error) {
    /* expected: someone else already reaped or reclaimed this lease; there is nothing of ours to
       remove, so report "not removed" rather than deleting a live claim */
    return false;
  }
  try {
    fs.rmSync(tombstone, { recursive: true, force: true });
  } catch (error) {
    /* expected: the tombstone is private to this call, so a failed cleanup leaves only a stray
       .dead-* directory; the live lease path is already free */
  }
  return true;
}

function reapIfDead(root, opts = {}) {
  const record = read(root);
  if (!record) return false;
  if (!isDead(record, opts)) return false;
  return verifiedRemove(leaseDir(root), record);
}

// Atomic claim (broker `_claimDir`): stage owner.json inside a private mkdtemp'd directory, then
// renameSync it into place. rename onto a non-empty directory fails atomically, so the lease path
// is either fully-formed-and-stamped or it was never claimed by this call.
// Returns the record on success, null when a live holder owns it.
function claim(root, opts = {}) {
  const host = opts.host || os.hostname();
  const jobId = opts.jobId === undefined ? null : opts.jobId;
  const dir = leaseDir(root);
  const staging = runnerDir(root);
  fs.mkdirSync(staging, { recursive: true });
  // Bounded retry: a reap that really removed a dead holder frees the path for THIS call, so the
  // next submitter becomes the runner without an outer wait loop ("a dead runner's job
  // returns to the head of the queue"). A live holder still yields null after the first attempt.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const token = crypto.randomBytes(16).toString('hex');
    const stamp = new Date(nowValue(opts)).toISOString();
    // `caps` rides along with the record. `heartbeat` spreads `{...current}`, so it survives
    // every refresh without being re-stated there.
    const record = { contract: 1, pid: process.pid, startedAt: stamp, heartbeatAt: stamp, token, jobId, host, caps: ['stop'] };
    let tmp;
    try {
      tmp = fs.mkdtempSync(path.join(staging, '.claim-'));
    } catch (error) {
      throw landingError('lease_stage_failed', `cannot stage a claim under ${staging}: ${error.message}`, { root, cause: error });
    }
    try {
      fs.writeFileSync(path.join(tmp, OWNER_FILENAME), `${JSON.stringify(record)}\n`);
    } catch (error) {
      rmrf(tmp);
      throw landingError('lease_stage_failed', `cannot write the staged owner stamp in ${tmp}: ${error.message}`, { root, cause: error });
    }
    try {
      fs.renameSync(tmp, dir);
      return record;
    } catch (error) {
      rmrf(tmp);
      // Lost the race (or the path is a non-empty directory). Reap only a genuinely dead holder.
      if (!reapIfDead(root, opts)) return null;
    }
  }
  return null;
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    /* expected: best-effort cleanup of our own staging directory under landing/runner/ */
  }
}

// Refresh heartbeatAt (and jobId, when given) only while the on-disk token is still ours.
function heartbeat(root, token, opts = {}) {
  const file = leasePath(root);
  const current = readJsonSafe(file);
  if (!isLeaseRecord(current) || current.token !== token) {
    throw landingError('lease_lost', `lease token ${token} is no longer held in ${root}`, { root, token });
  }
  const next = { ...current, heartbeatAt: new Date(nowValue(opts)).toISOString() };
  if (opts.jobId !== undefined) next.jobId = opts.jobId;
  // The train in flight, so `land cancel` can tell a batch member from a singleton
  // without reading a second file. Additive — an older reader ignores it, and a lease written by
  // an older runner has no `jobIds` at all, which `stop.isBatchMemberInFlight` reads as "not a member".
  if (opts.jobIds !== undefined) next.jobIds = opts.jobIds;
  writeJsonAtomic(file, next);
  // The write is a rename into the same path; re-read to make sure we did not overwrite a holder
  // that replaced the lease in between (the same "verified" discipline as removal).
  const after = readJsonSafe(file);
  if (!isLeaseRecord(after) || after.token !== token) {
    throw landingError('lease_lost', `lease token ${token} was replaced while heartbeating ${root}`, { root, token });
  }
  return after;
}

// Verified release: true only when this call removed OUR lease.
function release(root, token) {
  const current = read(root);
  if (!current || current.token !== token) return false;
  return verifiedRemove(leaseDir(root), current);
}

module.exports = {
  LAND_HEARTBEAT_MS,
  // The live-`land`-pid heartbeat ceiling (source default) and its reader.
  LAND_LEASE_DEAD_MS_DEFAULT,
  leaseDeadMs,
  // The sync wait's bounded liveness window and its verdict (isDead keeps its own,
  // much longer takeover ceiling — the two questions are different; see LAND_RESPONSIVE_MS).
  LAND_RESPONSIVE_MS,
  isResponsive,
  LAND_PROCESS_RE,
  RUNNER_DIRNAME,
  LEASE_DIRNAME,
  OWNER_FILENAME,
  runnerDir,
  leaseDir,
  leasePath,
  hasCap,
  claim,
  heartbeat,
  release,
  read,
  isDead,
  isStale,
  isProcessAlive,
  processCommand,
  nowValue,
  reapIfDead,
  verifiedRemove,
};
