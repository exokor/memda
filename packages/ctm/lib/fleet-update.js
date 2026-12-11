'use strict';

// The version truth both sides of the fleet need.
//
//   * HUB side — `readHubTarget()`: the sha of the hub repo's local `refs/heads/main`, which is the
//     fleet's target (the user works on local main and never auto-pushes). Memoized for 15 s so
//     a sweep over N boxes runs `git` once, and a git failure reads `''` (never a throw into an HTTP
//     handler).
//   * BOX side — `readFleetStatus()`: what this checkout IS, so a hub can decide eligibility
//     (channel / branch / clean) and so the box's own Machines card can say "current" or "N behind".
//
// Eligibility is deliberately NOT a stored setting (a design decision):
// a box is eligible iff its checkout is the git channel, on `main`, with a clean tree. There is no
// `autoUpdate` machine-self flag anywhere in this module or the routes it feeds.
//
// Every git call goes through `execFile` (never a shell string, never a `-C` interpolated into a
// command line) with a 5 s timeout, and `runGit` is injectable so tests drive a real temp repo — or
// a counter — without a shell. The module owns no timer: the memo is a plain timestamp compare.

const { isSystemdService } = require('./systemd-scope');
// The two box guards (`no_env`/`dev_instance`) a restart OWNER re-applies, spelled ONCE in the
// shared idle-restart module so `scheduleLocalApply` and `scheduleFleetIdleRestart` refuse identically.
const { restartRefusalReason } = require('./restart-guard');
// The apply helper is named by script, not by the `bin/` literal the export renames to `tools/`.
const { binScript } = require('@memda/shared/repo-root');
const { execFile: nativeExecFile, spawn } = require('node:child_process');
// The real launchers again, under a second name: `_spawnFleetApplyDetached`'s parameters are bound to
// the literal call names (`execFile(...)`/`spawn(...)`) so bin/main-thread-lint.js keeps SEEING both
// launch sites — a call written through an `*Impl` alias would be invisible to it, and an invisible
// process launch is exactly what that ledger exists to prevent.
const defaultExecFile = nativeExecFile;
const defaultSpawn = spawn;
// Measured on a busy box: a meaningful share
// of main-thread time was libuv's `fork()` inside the ~11 sequential git reads one 15 s
// hub sweep triggers. The GIT runner launches through the boot-time spawn broker, whose `execFile` has
// node's exact signature but forks from its own ~60 MB process instead of this 2-4 GB server; in a
// process that never called `startBroker()` it is node's own `execFile` unchanged.
//
// The broker is bound under the LITERAL call name — `execFile(...)`, exactly as lib/version-info.js:4,
// lib/fleet-hub.js:41 and lib/api/landing.js:67 do — and not under an `*Impl`/`brokered*` alias:
// bin/main-thread-lint.js only sees a call whose TEXT is `execFile(`/`spawn(`/… (or whose name is
// destructured from node:child_process), and an invisible process launch is exactly what that ledger
// exists to prevent. `nativeExecFile` above is node's launcher and is what
// `_spawnFleetApplyDetached`'s `execFileImpl` parameter defaults to, so `systemd-run` and the detached
// fleet-apply `spawn` stay native — only the git runner moves.
const { execFile } = require('./process-launch');
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
// The origin half of the status read reuses the landing machine's own readers — the
// target-tree policy loader and the local tracking-ref status — so the box's card and `land status`
// can never disagree about ahead/behind or the last sync verdict.

/** Planner verdicts. Frozen so a completeness test can iterate it. */
const FLEET_REASONS = Object.freeze([
  'current',
  'not_git',
  'not_main',
  'dirty',
  'diverged',
  'unreachable',
  'another_box_updating',
  'already_attempted',
  'cooldown',
  'busy',
  'behind',
]);

/** The box state machine's states. A state file naming anything else reads as 'idle'. */
const FLEET_STATES = Object.freeze(['idle', 'applying', 'waiting_idle', 'restarting', 'rolling_back']);

/** Comfortably above the measured worst live gap — the bundle body cap. */
const FLEET_BUNDLE_MAX_BYTES = 64 * 1024 * 1024;

const GIT_TIMEOUT_MS = 5000;
/** `git bundle verify` / `git fetch <bundle>` are O(gap size), not O(1); 60 s is the budget. */
const GIT_BUNDLE_TIMEOUT_MS = 60000;
const HUB_TARGET_MEMO_MS = 15000;

/**
 * The first-seen ledger of the landing STRANDED SET, under `<git-common-dir>/landing/`. The writer is
 * lib/landing/stranded.js (`SEEN_FILE`, the `land status` producer); this module only READS it, so the
 * name is repeated rather than required — that module's sync git runner must never load here.
 */
const STRANDED_SEEN_FILE = 'stranded-seen.json';

/** The repo root holding `.git` — `lib/` is one level below it. */
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/**
 * The production `git` runner: the BROKERED `execFile` (lib/process-launch — node's signature, but on
 * Linux the fork happens in the broker's ~60 MB process instead of this 2-4 GB server; the broker makes it
 * node's own `execFile` in any process that has not started the broker) with the args as an ARRAY (no
 * shell), a 5 s timeout, and stdout trimmed. A non-zero exit rejects, which every caller below catches
 * and reads as "unknown".
 */
function _execFileGit(args, { cwd, timeout = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout }, (error, stdout) => {
      if (error) { reject(error); return; }
      resolve(String(stdout == null ? '' : stdout).trim());
    });
  });
}

/**
 * One git call reduced to `{ code, stdout, stderr }` — never a throw. `runGit` has two legitimate
 * shapes: the production runner above (rejects on a non-zero exit, with `error.stderr` attached by
 * `execFile`) and a test double that returns stdout. Both are read here, so a caller that must look
 * at an EXIT CODE (`git bundle verify`, `git merge-base --is-ancestor`) does not care which it got.
 */
async function _runGitResult(runGit, args, cwd, timeout) {
  try {
    const out = await runGit(args, { cwd, timeout });
    if (out && typeof out === 'object' && Number.isInteger(out.code)) {
      return { code: out.code, stdout: String(out.stdout == null ? '' : out.stdout), stderr: String(out.stderr == null ? '' : out.stderr) };
    }
    return { code: 0, stdout: String(out == null ? '' : out), stderr: '' };
  } catch (error) {
    const code = error && Number.isInteger(error.code) ? error.code : 1;
    const stderr = error && (error.stderr != null ? String(error.stderr) : String(error.message || ''));
    return { code, stdout: String((error && error.stdout) || ''), stderr };
  }
}

// Module state by design (same contract as the registry's caches): repoRoot -> { sha, at }. The memo
// dies with the process, and a stale sha is worthless — it is re-read every 15 s.
const _hubTarget = new Map();

/**
 * The hub's fleet target — the full sha of its LOCAL `refs/heads/main`.
 *
 * Memoized for 15 s. Any git failure returns `''` and leaves the memo UNset (a zeroed stamp), so the
 * very next call retries instead of serving a failure for the rest of the window. `now` is injectable
 * so a test can move the clock without waiting.
 */
async function readHubTarget({ repoRoot = DEFAULT_REPO_ROOT, runGit = _execFileGit, now = Date.now } = {}) {
  const at = Number(now()) || 0;
  const memo = _hubTarget.get(repoRoot);
  if (memo && at - memo.at < HUB_TARGET_MEMO_MS) return memo.sha;
  let sha = '';
  try {
    sha = String((await runGit(['rev-parse', '--verify', 'refs/heads/main'], { cwd: repoRoot })) || '').trim();
  } catch {
    // HANDLE: no git, no repo, or no local main — this hub has no target to offer. Report '' rather
    // than a half-truth, and drop the memo so the next read tries again.
    sha = '';
  }
  if (!sha) { _hubTarget.delete(repoRoot); return ''; }
  _hubTarget.set(repoRoot, { sha, at });
  return sha;
}

/**
 * One git read for the status below; a failure degrades THAT field, never the whole response.
 * `runGit` may be the production string runner or a `{ code, stdout, stderr }` one (see
 * `_runGitResult`); both spellings are unwrapped here so a caller can inject either.
 */
async function _git(runGit, repoRoot, args, fallback) {
  try {
    const out = await runGit(args, { cwd: repoRoot });
    if (out && typeof out === 'object') return String(out.stdout == null ? fallback : out.stdout).trim();
    return out == null ? fallback : String(out).trim();
  } catch {
    return fallback; // HANDLE: a missing/unreadable repo reads as unknown, not as a 500
  }
}

// repoRoot -> the in-flight promise for that repo's git-derived fields. Module state by
// design (the same contract as `_hubTarget`): it dies with the process and holds nothing but a pending
// promise — the entry is deleted in `.finally()`, so there is NO time-based memo here. A read issued
// after the previous one settled reads git again, which is what keeps `head` honest right after an
// apply (`head` differs from `runningSha` "until the process restarts onto it" — a TTL would serve the
// pre-apply sha for the rest of its window). Only calls that use the DEFAULT runner join it: a test
// double is per-call state and must never be shared (see injectable `runGit`).
const _statusGitInFlight = new Map();

/**
 * The git-derived half of `readFleetStatus`, in the order it is read today: the work-tree/branch/clean
 * facts (`insideWorkTree`, `head`, `branch`, `porcelain`) plus the origin half and the stranded
 * summary. `porcelain` is `null` — never `''` — when the status read itself failed, so the caller can
 * fail CLOSED. Never rejects: every `_git` call degrades to its fallback.
 */
async function _readStatusGitFields(repoRoot, runGit, now) {
  const insideWorkTree = await _git(runGit, repoRoot, ['rev-parse', '--is-inside-work-tree'], '');
  const head = String(await _git(runGit, repoRoot, ['rev-parse', 'HEAD'], '') || '');
  const branch = String(await _git(runGit, repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], '') || '');
  const porcelain = await _git(runGit, repoRoot, ['status', '--porcelain', '--untracked-files=no'], null);
  return {
    insideWorkTree,
    head,
    branch,
    porcelain,
    originSync: await readOriginSync(repoRoot, runGit),
    stranded: await readStrandedSummary(repoRoot, runGit, now),
  };
}

/**
 * The fleet card's guard fact, reduced from the value of the
 * ONE shared restart gate (`server/parts/52-restart-guard.js#readRestartGate`) instead of a direct
 * `_restartGuardSnapshot` call. The gate is that SAME verdict behind a 30 s single-flight cache — the
 * instance `GET /api/services/status` already reads — so the hub's 15 s sweep of `GET /api/fleet/status`
 * stops re-hashing every hosted host's loaded-source closure from disk SYNCHRONOUSLY on CTM's event loop
 * (measured: a `readFileSync` storm, all of it this route). The fleet card needs exactly
 * one field, and the gate carries it as its `active_sessions` blocker (`{ code, active_sessions }`,
 * lib/restart-gate.js#sessionsBlocker); a value with no such blocker reads `0`. So `guard.blockingCount`
 * keeps its name, type and meaning — only how often it is recomputed changes.
 */
function fleetGuardFromRestartGate(gate) {
  const blockers = gate && gate.ctm && Array.isArray(gate.ctm.blockers) ? gate.ctm.blockers : [];
  const sessions = blockers.find((entry) => entry && entry.code === 'active_sessions');
  return { blockingCount: Number(sessions && sessions.active_sessions) || 0 };
}

/**
 * The guard verdict for one status read. Production wires `guardSnapshot` to the shared restart gate
 * (`() => restartGuard.readRestartGate().then(fleetGuardFromRestartGate)`), so the seam may be ASYNC —
 * the one route that serves it is already `async`. A REJECTING seam (the gate never rejects by contract:
 * lib/restart-gate.js guards every seam) degrades to the sessions summarizer the unwired path
 * uses rather than 500-ing a read-only status card.
 */
async function readGuardVerdict({ guardSnapshot, summarizeGuard, sessions }) {
  if (typeof guardSnapshot === 'function') {
    try {
      return (await guardSnapshot()) || {};
    } catch {
      /* expected: a failed gate read must not 500 a read-only status card -- report the sessions
         summarizer, the same verdict the unwired path carries */
      return summarizeGuard(sessions) || {};
    }
  }
  return summarizeGuard(sessions) || {};
}

/**
 * This checkout's fleet-facing truth.
 *
 *   channel  'git' iff `git rev-parse --is-inside-work-tree` prints `true`, else 'unknown'. This is
 *            the ONLY eligibility fact the lead's decision needs besides branch/clean.
 *   head     the full sha on disk — differs from `runningSha` until the process restarts onto it.
 *   clean    `git status --porcelain --untracked-files=no` is empty (untracked files never make a
 *            box ineligible: they are not local work the update could overwrite).
 *   guard    the restart guard's blocking count. Production passes `guardSnapshot` = the ONE shared
 *            restart gate (`server/parts/52-restart-guard.js#readRestartGate`, reduced by
 *            `fleetGuardFromRestartGate`), whose underlying snapshot is the exact verdict
 *            /api/instance/update-gate and /api/restart/ctm use (hosted sessions + revive preflight
 *            included), so the hub and the box can never disagree about idle — but read through a 30 s
 *            single-flight cache, so a 15 s hub sweep no longer re-hashes the host closure per request
 *            The bare summarizer is the unit-test / unwired fallback.
 *
 * `state`/`last` are the box state machine's; it has no apply path yet, so they read
 * the honest idle/never default.
 *
 * `originSync`: the origin
 * half of the same truth — `{ configured, follow, ahead, behind, fetchedAt, lastSync }`, read
 * LOCAL-ONLY (a status read never fetches; `land sync` is what moves the tracking ref). A repository
 * whose target tree carries no `landing.publish` block reads exactly `{ configured: false }`: the hub
 * planner turns that fact into the `origin_sync` reason, so a self-syncing box is never bundled to.
 *
 * Two status reads that OVERLAP for the
 * same repoRoot and both use the DEFAULT runner cost ONE read of the git-derived fields above between
 * them (the hub's 15 s sweep and its own frame-posting status read overlap by construction). Every
 * non-git field below — sessions/guard/state/memoryRuntime/`runningSha` — is still computed per call,
 * exactly as before, and a call with an injected `runGit` never joins the map.
 */
async function readFleetStatus({
  repoRoot = DEFAULT_REPO_ROOT,
  dataDir = '',
  runningSha = '',
  sessions = [],
  runGit = _execFileGit,
  summarizeGuard = require('./restart-guard').summarizeRestartGuard,
  guardSnapshot = null,
  memoryRuntime = null,
  now = Date.now,
} = {}) {
  let gitFields;
  if (runGit === _execFileGit) {
    let pending = _statusGitInFlight.get(repoRoot);
    if (!pending) {
      // Delete in `.finally()` — and store THAT chain, so the entry and the promise every caller
      // awaits are the same object: a rejection reaches the awaiting callers, and nothing is left
      // here to become an unhandled rejection. The identity guard keeps a late settle from deleting a
      // NEWER entry (only reachable through `_resetFleetStatusInFlightForTests`).
      pending = _readStatusGitFields(repoRoot, runGit, now).finally(() => {
        if (_statusGitInFlight.get(repoRoot) === pending) _statusGitInFlight.delete(repoRoot);
      });
      _statusGitInFlight.set(repoRoot, pending);
    }
    gitFields = await pending;
  } else {
    gitFields = await _readStatusGitFields(repoRoot, runGit, now);
  }
  const channel = gitFields.insideWorkTree === 'true' ? 'git' : 'unknown';
  const head = gitFields.head;
  const branch = gitFields.branch;
  const porcelain = gitFields.porcelain;
  // null = the status read itself failed. Fail CLOSED (not clean): a box we cannot inspect is never
  // a box we may write over.
  const clean = porcelain === null ? false : porcelain === '';
  const verdict = await readGuardVerdict({ guardSnapshot, summarizeGuard, sessions });
  const state = await readFleetState(dataDir);
  return {
    channel,
    head,
    runningSha: String(runningSha == null ? '' : runningSha).trim(),
    branch,
    clean,
    guard: { blockingCount: Number(verdict.blockingCount) || 0 },
    state: state.state,
    last: state.last,
    originSync: gitFields.originSync,
    // The box's own stranded SUMMARY — `{ count, oldestAgeMs }`, or null when there is
    // nothing to measure (see `readStrandedSummary`). Read-only over the same local refs and the same
    // first-seen ledger `land status` uses, through the same injected async runner: no fetch, no write,
    // no sync child. It rides to the hub verbatim on the box's own /api/fleet/status answer.
    stranded: gitFields.stranded,
    // The memory capability evidence for THIS box — its own boot-frozen snapshot plus, when
    // the route has one, the RUNNING Memda child's observed report (lib/api/fleet.js supplies it
    // from the supervisor's already-cached snapshot; nothing here polls or probes). An explicit
    // injection wins outright, and the fallback still reports this process's own snapshot with an
    // honest null backend — never a guessed one. `runningSha` above stays the injected boot value
    // and `head` the live on-disk sha; this field is evidence about LOADED CODE, not a verdict.
    memory_runtime: memoryRuntime && typeof memoryRuntime === 'object'
      ? memoryRuntime
      : require('./agent-memory-runtime').fleetSnapshot(null),
  };
}

/**
 * The landing policy this checkout carries at HEAD — `{ target, remote, branch, follow }` — or `null`
 * when there is none to read (no `.ctm.json`, an unparsable one, or no `landing.publish` block). ONE
 * parse, shared by `readOriginSync` and `readStrandedSummary`, so the two halves of the card can never
 * disagree about which remote/target branch this box syncs with. Every failure is "not configured",
 * never a 500 on the status route; async git only (it runs on CTM's main thread).
 */
async function readPublishPolicy(repoRoot, runGit = _execFileGit) {
  const raw = await _git(runGit, repoRoot, ['show', 'HEAD:.ctm.json'], '');
  if (!raw) return null;
  let landing = null;
  try {
    const parsed = JSON.parse(raw);
    landing = parsed && typeof parsed === 'object' ? parsed.landing : null;
  } catch {
    return null; // HANDLE: an unparsable .ctm.json is "not configured", never a 500
  }
  const publish = landing && typeof landing === 'object' ? landing.publish : null;
  if (!publish || typeof publish !== 'object') return null;
  return {
    target: typeof landing.target === 'string' && landing.target ? landing.target : 'main',
    remote: typeof publish.remote === 'string' && publish.remote ? publish.remote : 'origin',
    branch: typeof publish.branch === 'string' && publish.branch ? publish.branch : 'main',
    follow: publish.follow !== false,
  };
}

/**
 * The origin half of `readFleetStatus`. The policy is the `.ctm.json` committed at the
 * checkout's HEAD (a box that reports here is on main); ahead/behind come from the LOCAL tracking ref —
 * this function performs no fetch and writes nothing, and uses only async git/fs (it runs on the request
 * path of GET /api/fleet/status).
 *
 * Every failure collapses to `{ configured: false }`: a directory that is not a repository, a missing
 * target branch, an unreadable/invalid `.ctm.json`, or no `landing.publish` block all mean "this box
 * has no origin contract", which is the honest answer and never a 500 on the status route.
 */
async function readOriginSync(repoRoot, runGit = _execFileGit) {
  // Async git + fsp only: this runs inside GET /api/fleet/status on CTM's main thread, so it must never
  // block the event loop (the landing CLI's synchronous runner is fine in `land`, not here). Local refs
  // only — never a fetch inside a status read.
  const NOT = { configured: false };
  const policy = await readPublishPolicy(repoRoot, runGit);
  if (!policy) return NOT;
  const { target, remote, branch, follow } = policy;
  const common = await _git(runGit, repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], '');
  let state = {};
  if (common) {
    try {
      const parsed = JSON.parse(await fsp.readFile(path.join(common, 'landing', 'sync-state.json'), 'utf8'));
      if (parsed && typeof parsed === 'object') state = parsed;
    } catch {
      state = {}; // HANDLE: no sync has run yet (or the file is mid-rename) — no fetchedAt/lastSync
    }
  }
  const counts = await _git(runGit, repoRoot,
    ['rev-list', '--left-right', '--count', `refs/heads/${target}...refs/remotes/${remote}/${branch}`], '');
  const [ahead, behind] = String(counts || '').split(/\s+/).map((value) => (value === '' ? NaN : Number(value)));
  return {
    configured: true,
    follow,
    ahead: Number.isFinite(ahead) ? ahead : null,
    behind: Number.isFinite(behind) ? behind : null,
    fetchedAt: state.fetchedAt || null,
    lastSync: state.lastSync || null,
  };
}

/**
 * This box's STRANDED SUMMARY — how many
 * commits its target branch carries that its own remote-tracking ref does not, and how long the OLDEST
 * of them has been sitting there. This is the fact the incident lacked: a gated, tested fix
 * sat on ONE box's main for hours and nothing on that box's card said so.
 *
 * Deliberately NOT `strandedSet()` from lib/landing/stranded.js (the `land status` producer): that one
 * is SYNCHRONOUS, WRITES the first-seen ledger and computes a per-commit verdict — none of which may
 * happen on a request path. Here we only READ: a `rev-list --count` over the same range `land status`
 * measures (`refs/remotes/<remote>/<target>..refs/heads/<target>`, PLAIN rev-list, never
 * `--first-parent`, so a commit that arrived through a side merge still counts), plus the ledger the
 * `land status` run already stamped. Both go through the injected async `runGit`, because this runs
 * inside the CTM server and the main-thread lint forbids a sync child process.
 *
 * `null` means "nothing to measure" — no remote-tracking ref, no local target, or git itself failed —
 * and is never a throw into the status route. A missing/unreadable/torn ledger leaves `oldestAgeMs`
 * null and still reports the count. The ledger is NEVER written here: `firstSeen` is `land status`'s.
 *
 * @param {string} repoRoot  any directory inside the checkout (cwd for the git children)
 * @param {Function} [runGit] the async git runner (injectable; a test never spawns)
 * @param {Function} [now]    clock, injectable for tests (default `Date.now`)
 * @returns {Promise<{count:number, oldestAgeMs:number|null}|null>}
 */
async function readStrandedSummary(repoRoot, runGit = _execFileGit, now = Date.now) {
  const policy = await readPublishPolicy(repoRoot, runGit);
  const remote = policy ? policy.remote : 'origin';
  const target = policy ? policy.target : 'main';
  const range = `refs/remotes/${remote}/${target}..refs/heads/${target}`;
  // `--count` never walks the history it counts, and anything but a number — a missing ref, a
  // directory that is not a repository, no git at all — is the whole "nothing to measure" verdict,
  // the same shape the landing producer returns for the same reason.
  const counted = await _git(runGit, repoRoot, ['rev-list', '--count', range], null);
  const count = counted === null ? NaN : Number.parseInt(String(counted).trim(), 10);
  if (!Number.isInteger(count) || count < 0) return null;
  // Nothing stranded ⇒ no age to report, and no reason to read the ledger at all.
  if (count <= 0) return { count: 0, oldestAgeMs: null };
  // `rev-list` (no `--count`) is the SET, so only a ledger entry still in the range can age the card: a
  // sha that reached origin since the ledger was written is pruned by the next `land status`, and until
  // then it must not be the one this line reports.
  const listed = await _git(runGit, repoRoot, ['rev-list', range], '');
  const strandedShas = new Set(String(listed || '').split('\n').map((line) => line.trim()).filter(Boolean));
  const oldest = await readStrandedSeen(repoRoot, runGit, strandedShas);
  return { count, oldestAgeMs: oldest === null ? null : now() - oldest };
}

/**
 * The earliest `firstSeenMs` among the shas still stranded, from the ledger lib/landing/stranded.js
 * writes at `<git-common-dir>/landing/stranded-seen.json` (`{ <oid>: firstSeenMs }`), or `null` when
 * nothing known is still stranded. READ-ONLY by contract: a status read never re-stamps a first-seen
 * time, and anything unreadable (no ledger yet, a torn/mid-rename file, unparsable JSON, a `contract`
 * stamp the writer adds) is simply "nothing has aged".
 */
async function readStrandedSeen(repoRoot, runGit, strandedShas) {
  const common = await _git(runGit, repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], '');
  if (!common) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(await fsp.readFile(path.join(common, 'landing', STRANDED_SEEN_FILE), 'utf8'));
  } catch {
    return null; // HANDLE: no ledger yet (or a torn one) ⇒ no first-seen to age from, never a throw
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  let oldest = null;
  for (const [sha, firstSeenMs] of Object.entries(parsed)) {
    if (!strandedShas.has(sha)) continue;
    if (typeof firstSeenMs !== 'number' || !Number.isFinite(firstSeenMs)) continue;
    if (oldest === null || firstSeenMs < oldest) oldest = firstSeenMs;
  }
  return oldest;
}

// ── The box state machine + the apply lock ─────────────────────────
//
// Two files under <dataDir>/fleet carry the box's apply truth, and both are read by readFleetStatus:
//   state.json  the state machine the Machines card renders (idle/applying/waiting_idle/restarting/
//               rolling_back) plus the last terminal verdict. Missing or corrupt ⇒ the honest
//               idle/never default — never a throw into an HTTP handler.
//   apply.lock a plain pid lock file (a design decision, replacing the old
//               acquireUpdateLease, which is bound to the npm release layout). Linking a complete
//               PID file is the atomic claim; a lock whose pid is dead is stale and is reclaimed.
//
// The ROUTE holds the lock across the transfer and releases it just before it spawns the detached
// helper, which takes the same lock for the apply itself — so "transferring" and "applying" are the
// same serialization point, and one-box-at-a-time is enforced by the kernel, not by a
// flag.

/** `<dataDir>/fleet` — the apply state's one directory. */
function fleetDir(dataDir) { return path.join(String(dataDir || ''), 'fleet'); }

/** `<dataDir>/fleet/state.json` (mode 0600, written atomically). */
function fleetStatePath(dataDir) { return path.join(fleetDir(dataDir), 'state.json'); }

/** `<dataDir>/fleet/apply.lock` — the pid lock file. */
function fleetApplyLockPath(dataDir) { return path.join(fleetDir(dataDir), 'apply.lock'); }

/**
 * The box state machine as persisted. No `dataDir` (a unit test, or a box that never applied) reads
 * the honest idle/never default; so does a file that is missing, unreadable, not JSON, or names a
 * state this module does not know.
 */
async function readFleetState(dataDir) {
  if (!dataDir) return { state: 'idle', last: null };
  let parsed = null;
  try {
    parsed = JSON.parse(await fsp.readFile(fleetStatePath(dataDir), 'utf8'));
  } catch {
    // HANDLE: no state file yet, or a torn/unreadable one. "Never applied" is the truthful answer and
    // is what the box reports before its first bundle; a 500 here would break a read-only card.
    return { state: 'idle', last: null };
  }
  if (!parsed || typeof parsed !== 'object') return { state: 'idle', last: null };
  return {
    state: FLEET_STATES.includes(parsed.state) ? parsed.state : 'idle',
    last: parsed.last && typeof parsed.last === 'object' ? parsed.last : null,
  };
}

/** Atomic 0600 write: temp file in the same directory, then `rename`. */
async function writeFleetState(dataDir, value) {
  const dir = fleetDir(dataDir);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const target = fleetStatePath(dataDir);
  const tmp = path.join(dir, `.state.${process.pid}.${Date.now()}.tmp`);
  await fsp.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await fsp.rename(tmp, target);
}

/** The pid a lock file names, or 0 when it is absent/unreadable/garbage. */
async function _readLockPid(lockPath) {
  try {
    const pid = Number.parseInt(String(await fsp.readFile(lockPath, 'utf8')).trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0; // HANDLE: unreadable lock ⇒ unknown holder; the caller treats pid 0 as dead and reclaims
  }
}

/** Signal 0 probe: EPERM means the pid exists but is not ours — that is still a LIVE holder. */
function isPidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return !!error && error.code === 'EPERM'; }
}

/**
 * Claim `<dataDir>/fleet/apply.lock` by exclusively linking a complete PID file, so contenders never
 * see an empty file during publication. A live holder refuses with `live: true`; a lock whose holder
 * is DEAD is stale and is reclaimed once.
 */
async function acquireFleetApplyLock(dataDir) {
  const dir = fleetDir(dataDir);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = fleetApplyLockPath(dataDir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // The lock file is never visible without its pid. `open(…,'wx')` + `write` left it EMPTY for a
    // moment; a concurrent loser read pid 0 as a dead holder, unlinked the LIVE lock and won too (two
    // 202s: tests-integration/fleet-apply.test.js, previously flaky). The pid is
    // written to a private temp file and `link()`ed into place: link is atomic and fails with EEXIST,
    // so a reader sees either no lock or a complete one.
    const tmp = `${lockPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, String(process.pid), { mode: 0o600, flag: 'wx' });
    try {
      await fsp.link(tmp, lockPath);
      return { ok: true, path: lockPath, pid: process.pid };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      const pid = await _readLockPid(lockPath);
      if (isPidAlive(pid)) return { ok: false, live: true, pid, path: lockPath };
      // The holder is gone (crash, kill -9, or an unreadable file): reclaim and retry ONCE.
      try { await fsp.unlink(lockPath); } catch { /* expected: another reclaimer won the race; the retry below reports the truth */ }
    } finally {
      await fsp.unlink(tmp).catch(() => { /* expected: the temp name is private to this attempt; a missing file needs nothing */ });
    }
  }
  const pid = await _readLockPid(lockPath);
  return { ok: false, live: isPidAlive(pid), pid, path: lockPath };
}

/** Release a claim made by `acquireFleetApplyLock`. Missing is success (idempotent). */
async function releaseFleetApplyLock(lock) {
  if (!lock || !lock.path) return;
  try { await fsp.unlink(lock.path); }
  catch { /* expected: already released — the stale-reclaim path, or a double release */ }
}

/** An identity-preserving regex test for the `?to=` parameter (a full 40-hex sha). */
function isFullSha(value) { return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value); }

/**
 * Stream a binary request body to `filePath` with a hard byte cap (deliberately NOT
 * `_readRawBody` from lib/remote-machine-proxy.js, which decodes the body into a string and is for
 * proxied JSON). Resolves `{ ok: true, bytes }` or `{ ok: false, tooLarge | error }` after stream close;
 * the caller can then unlink a partial file without racing its asynchronous open.
 */
function _streamBodyToFile(req, filePath, maxBytes) {
  return new Promise((resolve) => {
    const out = fs.createWriteStream(filePath, { mode: 0o600 });
    let bytes = 0;
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (out.closed) resolve(result);
      else out.once('close', () => resolve(result));
      if (!result.ok) {
        try { out.destroy(); } catch { /* expected: the write already failed and closed the stream */ }
        if (typeof req.destroy === 'function') { try { req.destroy(); } catch { /* expected: the request already ended */ } }
      }
    };
    out.on('error', (error) => settle({ ok: false, error, bytes }));
    if (typeof req.on === 'function') {
      req.on('error', (error) => settle({ ok: false, error, bytes }));
      req.on('data', (chunk) => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > maxBytes) { settle({ ok: false, tooLarge: true, bytes }); return; }
        if (!out.write(chunk)) req.pause();
      });
      out.on('drain', () => { if (!settled && typeof req.resume === 'function') req.resume(); });
      req.on('end', () => { if (!settled) out.end(() => settle({ ok: true, bytes })); });
    }
  });
}

/**
 * The label a launch names its transient unit and its log file after. The positional tail is normally
 * a sha (whose first 12 chars this used to be), but it also carries the fleet run's `--idle-restart`
 * MODE flag (see `scheduleFleetIdleRestart`), which has no sha to slice — a flag is spelled out.
 */
function fleetLaunchLabel(to) {
  const value = String(to);
  return value.startsWith('-') ? value.replace(/^-+/, '') : value.slice(0, 12);
}

/** The detached helper's log file: one per target, so a failed apply is diagnosable after the fact. */
function fleetApplyLogPath(dataDir, to) { return path.join(fleetDir(dataDir), `apply-${fleetLaunchLabel(to)}.log`); }

/** The transient systemd unit one launch runs under — the same label as its log file. */
function fleetLaunchUnit(to) { return `ctm-fleet-apply-${fleetLaunchLabel(to)}`; }

/** `systemd-run` is a launcher, not the work: if it does not answer quickly, fall back (below). */
const SYSTEMD_RUN_TIMEOUT_MS = 10000;

/**
 * The transient user unit the helper runs under on a systemd host (`ctm-fleet-apply-<label>`), built
 * as one argv array so the whole command is auditable and nothing goes through a shell. The
 * label is the sha's first 12 chars, or the mode flag itself (`--idle-restart` -> `idle-restart`).
 *
 * `local: true` (`land sync` moved THIS box's own main): the flag goes BEFORE the sha, in
 * the helper's own positional contract (`fleet-apply.js [--local] [--now] <to-sha>`).
 *
 * `now: true` is an urgent override (`land sync --restart-now`): the helper's `--now` is passed in
 * the same position, just before the sha, and only ever for a LOCAL launch — a bundle apply has no
 * coalescing wait to skip.
 */
/**
 * The restart-coalescing overrides (`lib/fleet-restart-coalesce.js` POLICY_ENV — every name
 * carries this prefix, which its unit test pins) as `--setenv=NAME=value` for a transient unit: a
 * `systemd-run` unit does not inherit this process's environment, so an override set on the box's CTM
 * would otherwise reach the detached helper (which inherits `env`) but silently not the systemd one.
 * Matched by PREFIX rather than by requiring the policy module, so this launcher's require graph does
 * not grow; only whole-number values are forwarded (the policy ignores anything else anyway).
 */
const FLEET_RESTART_ENV_PREFIX = 'CTM_FLEET_RESTART_';
function fleetRestartSetenvArgs(env = process.env) {
  return Object.keys(env || {})
    .filter((name) => name.startsWith(FLEET_RESTART_ENV_PREFIX) && /^[A-Z0-9_]+$/.test(name))
    .filter((name) => /^\d+$/.test(String(env[name] == null ? '' : env[name]).trim()))
    .sort()
    .map((name) => `--setenv=${name}=${String(env[name]).trim()}`);
}

function systemdRunArgv(to, { repoRoot, dataDir, port, logPath, local = false, now = false }) {
  return [
    '--user',
    '--collect',
    '--quiet',
    `--unit=${fleetLaunchUnit(to)}`,
    `--working-directory=${repoRoot}`,
    `--setenv=CTM_PORT=${port == null ? '' : port}`,
    `--setenv=CTM_DATA_DIR=${dataDir}`,
    ...fleetRestartSetenvArgs(),
    '-p', `StandardOutput=append:${logPath}`,
    '-p', `StandardError=append:${logPath}`,
    process.execPath,
    binScript('fleet-apply.js', __dirname, { root: repoRoot }),
    ...(local ? ['--local'] : []),
    ...(local && now ? ['--now'] : []),
    to,
  ];
}

/**
 * Default `spawnHelper`: start `tools/fleet-apply.js <to>` so it outlives the CTM restart it triggers
 * with stdout/stderr on the per-target log file (the pattern lib/api/worktrees.js:193-215 uses
 * for the npx updater). `CTM_PORT`/`CTM_DATA_DIR` are handed to the child so it polls the box it was
 * spawned by.
 *
 * `to` is the helper's POSITIONAL TAIL, which is a target sha for the two apply shapes and the
 * `--idle-restart` MODE flag for the fleet run's one restart (`scheduleFleetIdleRestart` below): a
 * mode flag carries no sha of its own (the helper re-reads the core checkout's tip, and re-reads it
 * while it waits), so the helper parses it before `parseFleetApplyArgs` ever runs. The unit and log
 * file are named after it through `fleetLaunchLabel`, so a mode flag never has to masquerade as a sha.
 *
 * Resolves to `{ unit, pid }` naming what it launched — `{ unit: null, pid }` for the detached child,
 * `{ unit, pid: null }` for the transient systemd unit — so a caller can report either shape.
 *
 * TWO LAUNCH SHAPES, because "detached" means different things to the two supervisors:
 *   * systemd (Linux service — measured on a Linux box): `ctm.service` is
 *     `KillMode=control-group` / `Restart=on-failure` and EVERY descendant — session hosts, Memda,
 *     agents — lives in that unit's cgroup. CTM's restart is exit 42, so systemd stops the unit and
 *     reaps the WHOLE cgroup: a `detached: true` child is killed mid-apply, before step 7 can confirm
 *     or roll back, and the box is left saying `restarting` forever. A transient `systemd-run --user`
 *     unit is not in `ctm.service`'s cgroup, so it survives the restart and `--collect` cleans it up.
 *   * launchd / anything else: `detached: true` already puts the child in its own process group, which
 *     nothing here reaps. Unchanged.
 *
 * A `systemd-run` that cannot start (non-zero exit, ENOENT) is not fatal: we say so in the log and
 * fall back to the detached child, which is still strictly better than not applying at all.
 * `platform`/`env`/`execFileImpl`/`spawnImpl` are injectable so tests pin the exact argv.
 */
async function _spawnFleetApplyDetached(to, {
  repoRoot,
  dataDir,
  port,
  platform = process.platform,
  env = process.env,
  execFileImpl: execFile = defaultExecFile,
  spawnImpl: spawn = defaultSpawn,
  local = false,
  now = false,
} = {}) {
  await fsp.mkdir(fleetDir(dataDir), { recursive: true, mode: 0o700 });
  const logPath = fleetApplyLogPath(dataDir, to);

  // The LOCAL variant (`land sync` moved this box's own main; `--local` before the sha).
  // A SEPARATE BRANCH, deliberately: the two launch shapes below keep their exact text, because
  // bin/main-thread-lint.js keys its process-launch exemptions on the whole source line. Both shapes
  // exist here for the same reason they exist below (see the block comment on this function): on a
  // systemd host a `detached: true` child dies with `ctm.service`'s cgroup mid-apply.
  //
  // `now` (`--restart-now`) rides in the same positional slot as `--local`, immediately before
  // the sha, and only in THIS branch — the two bundle shapes below are untouched, since a bundle apply
  // has no coalescing wait to skip.
  const launched = { unit: null, pid: null };

  if (local) {
    if (platform === 'linux' && env && env.INVOCATION_ID) {
      const outcome = await new Promise((resolve) => {
        execFile('systemd-run', systemdRunArgv(to, { repoRoot, dataDir, port, logPath, local: true, now }),
          { timeout: SYSTEMD_RUN_TIMEOUT_MS },
          (error) => resolve(error || null));
      });
      if (!outcome) return { unit: fleetLaunchUnit(to), pid: null };
      const why = Number.isInteger(outcome.code) ? `exit ${outcome.code}` : String(outcome.message || outcome);
      await fsp.appendFile(logPath,
        `[fleet-update] systemd-run could not start the local apply unit (${why}); falling back to a detached child\n`,
        { mode: 0o600 }).catch(() => { /* expected: an unwritable log must not swallow the apply */ });
    }
    const localHandle = await fsp.open(logPath, 'a', 0o600);
    // The argv is built on its own line so the launch itself stays one readable call (and the
    // main-thread-lint exemption for it names THIS line).
    const localArgv = [binScript('fleet-apply.js', __dirname, { root: repoRoot }), '--local', ...(now ? ['--now'] : []), to];
    try {
      const child = spawn(process.execPath, localArgv, {
        cwd: repoRoot,
        detached: true,
        stdio: ['ignore', localHandle.fd, localHandle.fd],
        env: { ...env, CTM_PORT: String(port == null ? '' : port), CTM_DATA_DIR: String(dataDir) },
      });
      launched.pid = child.pid;
      child.unref();
    } finally {
      await localHandle.close();
    }
    return launched;
  }

  // INVOCATION_ID is set by systemd for the unit's own processes: its presence is what proves we are
  // a service rather than a human's shell on a Linux box.
  if (isSystemdService({ platform, env })) {
    const outcome = await new Promise((resolve) => {
      execFile('systemd-run', systemdRunArgv(to, { repoRoot, dataDir, port, logPath }),
        { timeout: SYSTEMD_RUN_TIMEOUT_MS },
        (error) => resolve(error || null));
    });
    if (!outcome) return { unit: fleetLaunchUnit(to), pid: null };
    const why = Number.isInteger(outcome.code) ? `exit ${outcome.code}` : String(outcome.message || outcome);
    await fsp.appendFile(logPath,
      `[fleet-update] systemd-run could not start the apply unit (${why}); falling back to a detached child\n`,
      { mode: 0o600 }).catch(() => { /* expected: an unwritable log must not swallow the apply */ });
  }

  const handle = await fsp.open(logPath, 'a', 0o600);
  try {
    const child = spawn(process.execPath, [binScript('fleet-apply.js', __dirname, { root: repoRoot }), to], {
      cwd: repoRoot,
      detached: true,
      stdio: ['ignore', handle.fd, handle.fd],
      env: { ...env, CTM_PORT: String(port == null ? '' : port), CTM_DATA_DIR: String(dataDir) },
    });
    launched.pid = child.pid;
    child.unref();
  } finally {
    await handle.close();
  }
}

/**
 * The outcomes `scheduleLocalApply` can report, frozen so a test can iterate the
 * whole set and a reader can tell "refused on purpose" from "silently did nothing".
 */
const FLEET_LOCAL_RESTART_REASONS = Object.freeze([
  'no_move',        // the sync did not move main (pushed, in_sync, …) — nothing to converge onto
  'no_env',         // CTM_DATA_DIR / CTM_PORT unset: not a CTM-managed box (a human's shell, a test)
  'dev_instance',   // CTM_INSTANCE_TAG starts with `dev-`: a dev instance never restarts itself
  'foreign_repo',   // the synced repository is not the one this launcher ships in (see below)
  'already_current',// /readyz already reports a build that is this sha
  'self_restart_off',// this clone's `git config ctm.fleetSelfRestart false`: the box restarts by hand only
  'spawned',        // the helper was launched; it owns the idle verdict, the restart and readyz
  'spawn_failed',   // the launch itself threw — reported, never retried here
]);

// Design rule: fleet apply never restarts the HUB's own CTM; other boxes' CTM may be
// restarted. Which box is the hub is a per-machine fact, not repository policy (`.ctm.json` is the same
// on every box), so it lives in the clone's own git config — the same place the ledger merge drivers
// live: `git config ctm.fleetSelfRestart false` in the hub's main checkout. Unset (every other box)
// or any value git does not read as false keeps today's behaviour: the box restarts itself when idle.
const SELF_RESTART_CONFIG_KEY = 'ctm.fleetSelfRestart';

/** True unless `repoRoot`'s git config sets `ctm.fleetSelfRestart` to a false boolean. */
async function selfRestartAllowed(repoRoot, { runGit = _execFileGit } = {}) {
  const out = await _runGitResult(runGit, ['config', '--type=bool', '--get', SELF_RESTART_CONFIG_KEY], repoRoot);
  // exit 1 = unset; any other failure (a value git cannot parse as a bool) also keeps the default.
  if (out.code !== 0) return true;
  return out.stdout.trim() !== 'false';
}

/** `/readyz` is a local HTTP call inside a sync: 5 s is generous, and a miss means "spawn". */
const READYZ_TIMEOUT_MS = 5000;

/**
 * `GET 127.0.0.1:<port>/readyz` — the identity of the build this box is RUNNING (`build.sha`).
 * Anything unreadable (refused, timed out, not JSON, non-200) resolves `{ ok: false }`, which the
 * caller reads as "spawn": the helper re-reads the box's own state and is the only place that can
 * decide to give up, so a failed probe must never be the reason a box stays stale.
 */
function defaultReadyzProbe(port) {
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port: Number(port), path: '/readyz', timeout: READYZ_TIMEOUT_MS }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ ok: response.statusCode === 200, body }));
    });
    request.on('timeout', () => { request.destroy(); resolve({ ok: false, body: '' }); });
    request.on('error', () => resolve({ ok: false, body: '' }));
  });
}

/** The running build's sha, or `''` for a readyz this code cannot read. */
function runningShaFrom(response) {
  if (!response || !response.ok || !response.body) return '';
  try {
    const parsed = JSON.parse(response.body);
    const sha = parsed && parsed.build && parsed.build.sha;
    return typeof sha === 'string' ? sha.trim() : '';
  } catch (error) {
    /* expected: a non-JSON /readyz body proves nothing about the running build — the caller then
       spawns, and the helper's own readyz check is the authority */
    return '';
  }
}

/**
 * `realpath` or `null`: a path that does not exist cannot be the repository that ships
 * fleet-apply.js. Async on purpose — `land sync` must not block its own event loop on the filesystem.
 */
async function realRepoPath(value) {
  if (!value) return null;
  try {
    return await fsp.realpath(value);
  } catch (error) {
    /* expected: a missing/unreadable path is "not my repository", never a throw into a sync */
    return null;
  }
}

/**
 * The MAIN worktree of the repository `dir` belongs to (realpath), or null. A linked worktree's `.git` is
 * a file `gitdir: <common>/worktrees/<name>`, so its main worktree is three levels above that path; a main
 * checkout's `.git` is a directory. `land sync` usually runs from an agent's linked worktree, so guard (c)
 * must compare main worktree to main worktree, never a worktree path to the main checkout.
 */
async function mainWorktreeOf(dir) {
  const real = await realRepoPath(dir);
  if (!real) return null;
  let stat;
  try {
    stat = await fsp.stat(path.join(real, '.git'));
  } catch (error) {
    /* expected: no .git here means "not a repository root", which guard (c) reports as foreign_repo */
    return null;
  }
  if (stat.isDirectory()) return real;
  let text;
  try {
    text = await fsp.readFile(path.join(real, '.git'), 'utf8');
  } catch (error) {
    /* expected: an unreadable .git file is "not my repository" */
    return null;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match) return null;
  const gitdir = path.resolve(real, match[1].trim());
  return realRepoPath(path.resolve(gitdir, '..', '..', '..'));
}

/**
 * After `land sync` moved THIS box's own main (pulled or published), schedule ONE
 * idle restart onto the new sha — `tools/fleet-apply.js --local <to>` detached through the launcher
 * above, so the box converges onto its own build without waiting for a hub bundle.
 *
 * SPAWN ONLY when all four guards hold, else `{ spawned: false, reason }` (the reasons above):
 *   (a) `CTM_DATA_DIR` and `CTM_PORT` are set — a CTM-managed box, not a human's shell or a test;
 *   (b) `CTM_INSTANCE_TAG` does not start with `dev-` — a dev instance never restarts itself;
 *   (c) the synced repo's MAIN worktree (the git common dir's parent, resolved) IS the repository
 *       this launcher ships in. This is the safety rule that keeps a scratch repo in a test — or
 *       another checkout of the same code — from ever restarting a real CTM;
 *   (d) `/readyz` does not already report a build that is `to` (an unreadable readyz ⇒ spawn: the
 *       helper handles a box that is mid-restart, and refusing there would strand it).
 *
 * `env` is the whole source of the launch: the two guards read it, and it is what the helper is started
 * with (a `land` process passes `data-home-pin#liveEnv` here, because its own env is
 * pinned to a scratch data home while the helper must keep its lock/state/log under the LIVE one).
 *
 * `probe` and `spawner` are injectable so the guards are testable without a server or a process: a
 * test's `spawner` is called as `(to, launch)` with the exact options object the real launcher gets.
 *
 * `urgent` (`land sync --restart-now`) rides into the helper as `--now`; it skips the
 * coalescing policy's Q/M/W waits in `tools/fleet-apply.js`, never a guard here (the guards are about
 * WHETHER this box may restart itself at all, which an urgent move does not change).
 */
async function scheduleLocalApply({
  to,
  syncedRepoRoot = null,
  env = process.env,
  probe = defaultReadyzProbe,
  spawner = null,
  repoRoot = DEFAULT_REPO_ROOT,
  local = true,
  urgent = false,
  readSelfRestart = selfRestartAllowed,
} = {}) {
  const refuse = (reason) => ({ spawned: false, reason });
  const dataDir = env ? env.CTM_DATA_DIR : null;
  const port = env ? env.CTM_PORT : null;
  if (!dataDir || !port) return refuse('no_env');
  if (String(env.CTM_INSTANCE_TAG || '').startsWith('dev-')) return refuse('dev_instance');
  const mine = await mainWorktreeOf(repoRoot);
  const synced = await realRepoPath(syncedRepoRoot);
  if (!mine || synced !== mine) return refuse('foreign_repo');
  if (!(await readSelfRestart(mine))) return refuse('self_restart_off');

  let ready = null;
  try {
    ready = await probe(String(port));
  } catch (error) {
    /* expected: a throwing probe is an unreadable readyz — spawn, and let the helper be the judge */
    ready = null;
  }
  const running = runningShaFrom(ready);
  if (running && String(to).startsWith(running)) return refuse('already_current');

  try {
    // `env` is threaded all the way into the helper, so a caller that was handed the LIVE
    // data home (lib/landing/sync.js#scheduleRestartAfterMove, through data-home-pin#liveEnv) starts a
    // helper that polls the CTM this `env` names -- not the pinned scratch of the `land` that asked.
    // `launch` is also handed to an INJECTED spawner, which is how a test can prove the threading
    // without starting a process.
    const launch = { repoRoot: mine, dataDir, port, local, now: urgent === true, env };
    const spawnFn = typeof spawner === 'function'
      ? spawner
      // The helper must be the MAIN checkout's copy: it restarts the CTM that checkout runs, and its own
      // HEAD-is-main check is against the checkout it lives in (a worktree copy would refuse not_main).
      : (sha) => _spawnFleetApplyDetached(sha, launch);
    await spawnFn(to, launch);
    return { spawned: true, reason: 'spawned' };
  } catch (error) {
    return { spawned: false, reason: `spawn_failed: ${error.message}` };
  }
}

// ── The ONE idle restart a `land sync --fleet` run schedules ───────────────────────────
//
// `lib/landing/fleet-sync.js` converges this machine's checkouts (the public core and the companion one)
// in ORDER and must restart CTM ONCE, after the whole walk. It cannot use `scheduleLocalApply` above:
// that helper (correctly) refuses a move of a repository other than the one IT ships in
// (`foreign_repo`), and its `already_current` skip is wrong for a companion-only move — a plugin is
// `require`d once per process, so a `/readyz` that already reports the core build is no evidence this
// box picked the plugin change up. So the fleet run owns its restart through THIS entry point, which
// reaches `tools/fleet-apply.js --idle-restart` through the SAME detached launcher
// (`_spawnFleetApplyDetached`, with the mode flag as its positional tail) the two apply shapes use —
// no second process-launch site, and the helper re-applies the box guards through the shared sequence
// (`lib/fleet-idle-restart.js`) and writes its verdict under CTM's data dir.

/** The fleet restart's own directory under CTM's data dir (`<dataDir>/fleet-sync`). */
const FLEET_RESTART_DIR = 'fleet-sync';
/** The ONE file a caller reads to learn how the detached restart ended. */
const FLEET_RESTART_VERDICT_FILE = 'last-restart.json';
/** `tools/fleet-apply.js`'s internal fleet-restart MODE flag — see `parseFleetApplyArgs`. */
const IDLE_RESTART_FLAG = '--idle-restart';

/** `<dataDir>/fleet-sync` — the detached fleet restart's own directory (the apply state stays in `fleet/`). */
function fleetRestartDir(dataDir) { return path.join(String(dataDir || ''), FLEET_RESTART_DIR); }

/** `<dataDir>/fleet-sync/last-restart.json` — the verdict the detached helper writes. */
function fleetRestartVerdictPath(dataDir) { return path.join(fleetRestartDir(dataDir), FLEET_RESTART_VERDICT_FILE); }

/** Is `target` a file (not a directory, not missing)? Async: this decides before a process exists. */
async function _isFile(target) {
  try {
    return (await fsp.stat(target)).isFile();
  } catch {
    // HANDLE: a missing/unreadable helper is simply "not here" — the published payload does not ship
    // tools/fleet-apply.js, and this is how a `land sync --fleet` run there refuses instead of failing.
    return false;
  }
}

/**
 * The repository THIS launcher ships in is one of the repositories the walk synced — the
 * scratch-repository guard, stated the way `scheduleLocalApply`'s `foreign_repo` guard is (compare
 * MAIN worktrees, so an agent's linked worktree is not mistaken for a foreign checkout). A walk over
 * other checkouts entirely — a test's scratch world — has nothing to restart and must be refused
 * before a process exists.
 */
async function isOwnRepositoryAmong(repoPaths, repoRoot) {
  const mine = await mainWorktreeOf(repoRoot);
  if (!mine) return false;
  for (const candidate of repoPaths || []) {
    // eslint-disable-next-line no-await-in-loop -- a handful of paths, one realpath each
    if (await mainWorktreeOf(candidate) === mine) return true;
  }
  return false;
}

/**
 * Schedule the ONE idle restart a `land sync --fleet` walk owns, after the whole walk.
 *
 * SPAWN ONLY when every guard holds; each refusal is answered BEFORE a process exists, so a test — or
 * a shell with no CTM environment — never launches a helper:
 *   no_env        — `CTM_DATA_DIR`/`CTM_PORT` unset: not a CTM-managed box (a human's shell, a test);
 *   dev_instance  — `CTM_INSTANCE_TAG` starts with `dev-`: a dev instance never restarts itself;
 *   foreign_repo  — the repository this launcher ships in is not one of the walked ones (see above);
 *   no_helper     — this checkout has no readable `tools/fleet-apply.js` (the published payload ships no
 *                   `bin/` script at all — its entry scripts are the renamed `tools/`), or no
 *                   entry-script directory to look in;
 *   no_core_build — the core checkout has no readable HEAD (`git rev-parse HEAD` failed), so there is
 *                   no build to converge onto.
 * Only `no_env`/`dev_instance` are answered from `env` alone (the shared `restartRefusalReason`); the
 * other three are filesystem/git facts, still resolved before the launch.
 *
 * @param {{repoPaths?: string[], env?: object, dataDir?: string, port?: string|number, repoRoot?: string,
 *          platform?: string, runGit?: Function, spawner?: Function|null}} [options]
 *   `repoPaths` are the repositories the walk synced; `spawner` is the launch seam a unit test injects
 *   (it receives the mode flag), so no test ever starts a process.
 * @returns {Promise<{status: 'scheduled'|'refused', reason: string|null, unit?: string|null,
 *          pid?: number|null, verdictFile?: string}>}
 */
async function scheduleFleetIdleRestart({
  repoPaths = [],
  env = process.env,
  dataDir = env ? env.CTM_DATA_DIR : null,
  port = env ? env.CTM_PORT : null,
  repoRoot = DEFAULT_REPO_ROOT,
  platform = process.platform,
  runGit = _execFileGit,
  spawner = null,
} = {}) {
  const refusal = restartRefusalReason(env);
  if (refusal) return { status: 'refused', reason: refusal };
  if (!(await isOwnRepositoryAmong(repoPaths, repoRoot))) return { status: 'refused', reason: 'foreign_repo' };
  // `land sync --fleet` schedules this box's ONE idle restart; a clone whose git
  // config says `ctm.fleetSelfRestart false` restarts by hand only, so refuse at this same door.
  if (!(await selfRestartAllowed(repoRoot, { runGit }))) return { status: 'refused', reason: 'self_restart_off' };
  let script;
  try {
    script = binScript('fleet-apply.js', __dirname, { root: repoRoot });
  } catch (error) {
    // HANDLE: a root with no entry-script directory at all (`BIN_DIR_NOT_FOUND`) has no helper to
    // launch either, which is the same refusal as a root whose helper is absent.
    return { status: 'refused', reason: 'no_helper' };
  }
  if (!(await _isFile(script))) return { status: 'refused', reason: 'no_helper' };
  if (!(await _git(runGit, repoRoot, ['rev-parse', 'HEAD'], ''))) return { status: 'refused', reason: 'no_core_build' };

  await fsp.mkdir(fleetRestartDir(dataDir), { recursive: true, mode: 0o700 });
  const verdictFile = fleetRestartVerdictPath(dataDir);
  // A previous run's verdict must never be read as this one's: the file's ABSENCE is also what makes
  // "the parent returned before the restart finished" observable.
  await fsp.unlink(verdictFile).catch(() => { /* expected: no verdict from an earlier run */ });

  const spawnFn = typeof spawner === 'function'
    ? spawner
    : (mode) => _spawnFleetApplyDetached(mode, { repoRoot, dataDir, port, platform, env });
  try {
    const launched = (await spawnFn(IDLE_RESTART_FLAG)) || {};
    return { status: 'scheduled', reason: null, unit: launched.unit || null, pid: launched.pid || null, verdictFile };
  } catch (error) {
    // REPORT: a launcher that cannot start is a refused restart, never a failed sync — the walk
    // already did the work that matters, and its own report is the contract.
    return { status: 'refused', reason: 'spawn_failed' };
  }
}

/**
 * POST /api/fleet/bundle: accept ONE fast-forward bundle, verify it, park it in
 * `refs/fleet/incoming`, and hand the apply to the detached helper. Never merges anything itself —
 * "the box applies" is the helper's job, so this route's worst case is a refused ref.
 *
 * Returns `{ status, body }`; the caller writes it. Every refusal unlinks the received file, so a
 * rejected bundle leaves no trace beyond the ref it never moved.
 */
async function acceptFleetBundle(req, {
  to,
  repoRoot = DEFAULT_REPO_ROOT,
  dataDir = '',
  port = null,
  runGit = _execFileGit,
  spawnHelper = null,
  maxBytes = FLEET_BUNDLE_MAX_BYTES,
} = {}) {
  if (!isFullSha(to)) return { status: 400, body: { error: 'fleet_bad_target' } };
  if (!dataDir) return { status: 500, body: { error: 'fleet_no_data_dir' } };

  // The transfer holds the SAME lock the helper takes, so a second bundle cannot start while one is
  // in flight — and a lock whose holder is dead is reclaimed here, not by a human.
  const lock = await acquireFleetApplyLock(dataDir);
  if (!lock.ok) return { status: 409, body: { error: 'fleet_refused', reason: 'in_progress' } };

  const bundlePath = path.join(fleetDir(dataDir), 'incoming', `${to}.bundle`);
  let handedOff = false;
  try {
    const status = await readFleetStatus({ repoRoot, runGit });
    if (status.channel !== 'git') return { status: 409, body: { error: 'fleet_refused', reason: 'not_git' } };
    if (status.branch !== 'main') return { status: 409, body: { error: 'fleet_refused', reason: 'not_main' } };
    if (!status.clean) return { status: 409, body: { error: 'fleet_refused', reason: 'dirty' } };

    await fsp.mkdir(path.dirname(bundlePath), { recursive: true, mode: 0o700 });
    const streamed = await _streamBodyToFile(req, bundlePath, maxBytes);
    if (!streamed.ok) {
      if (streamed.tooLarge) return { status: 413, body: { error: 'fleet_bundle_too_large' } };
      return { status: 400, body: { error: 'fleet_bundle_invalid' } };
    }

    // A bundle that needs a prerequisite this box does not hold is the DIVERGED case the hub must
    // show as such; anything else is simply not a bundle we can use.
    const verify = await _runGitResult(runGit, ['bundle', 'verify', bundlePath], repoRoot, GIT_BUNDLE_TIMEOUT_MS);
    if (verify.code !== 0) {
      if (/prerequisite/i.test(verify.stderr || '')) return { status: 409, body: { error: 'fleet_refused', reason: 'diverged' } };
      return { status: 400, body: { error: 'fleet_bundle_invalid' } };
    }

    const fetched = await _runGitResult(runGit, ['fetch', bundlePath, '+refs/heads/main:refs/fleet/incoming'], repoRoot, GIT_BUNDLE_TIMEOUT_MS);
    if (fetched.code !== 0) return { status: 400, body: { error: 'fleet_bundle_invalid' } };
    const incoming = String(await _git(runGit, repoRoot, ['rev-parse', 'refs/fleet/incoming'], '') || '').trim();
    if (incoming !== to) return { status: 400, body: { error: 'fleet_bundle_target_mismatch' } };

    // Fast-forward only. A `to` this box's HEAD is not an ancestor of is never applied.
    const ancestor = await _runGitResult(runGit, ['merge-base', '--is-ancestor', 'HEAD', to], repoRoot, GIT_TIMEOUT_MS);
    if (ancestor.code !== 0) return { status: 409, body: { error: 'fleet_refused', reason: 'diverged' } };

    // A bundle is an AUTOMATIC door, so the freeze is read HERE too — a box whose
    // clone sets `ctm.fleetSelfRestart false` (the hub) never restarts itself,
    // whatever door the move arrived through. The check is AFTER the bundle is parked (so the hub reads
    // this refusal body) and BEFORE the hand-off, so no helper is ever spawned; the parked
    // `refs/fleet/incoming` is left where it is.
    if (!(await selfRestartAllowed(repoRoot, { runGit }))) {
      return { status: 409, body: { error: 'fleet_refused', reason: 'self_restart_off' } };
    }

    // Hand the lock to the helper (it re-claims it as its own pid) before the detached spawn, so the
    // child never races the route for its own lock file.
    await releaseFleetApplyLock(lock);
    handedOff = true;
    const spawnFn = typeof spawnHelper === 'function'
      ? spawnHelper
      : (sha) => _spawnFleetApplyDetached(sha, { repoRoot, dataDir, port });
    await spawnFn(to);
    return { status: 202, body: { accepted: true, to } };
  } finally {
    if (!handedOff) {
      await fsp.unlink(bundlePath).catch(() => { /* expected: a 400/409 refused before the body was written */ });
      await releaseFleetApplyLock(lock);
    }
  }
}

function _resetFleetUpdateStateForTests() { _hubTarget.clear(); }

/** Test hook: drop any in-flight single-flight entry (the hub-target memo lives in `_hubTarget`). */
function _resetFleetStatusInFlightForTests() { _statusGitInFlight.clear(); }

module.exports = {
  _resetFleetUpdateStateForTests,
  _resetFleetStatusInFlightForTests,
  _spawnFleetApplyDetached,
  defaultReadyzProbe,
  FLEET_RESTART_DIR,
  FLEET_RESTART_VERDICT_FILE,
  IDLE_RESTART_FLAG,
  fleetRestartDir,
  fleetRestartVerdictPath,
  isOwnRepositoryAmong,
  scheduleFleetIdleRestart,
  runningShaFrom,
  scheduleLocalApply,
  mainWorktreeOf,
  systemdRunArgv,
  fleetRestartSetenvArgs,
  FLEET_RESTART_ENV_PREFIX,
  FLEET_BUNDLE_MAX_BYTES,
  FLEET_LOCAL_RESTART_REASONS,
  SELF_RESTART_CONFIG_KEY,
  selfRestartAllowed,
  FLEET_REASONS,
  FLEET_STATES,
  acceptFleetBundle,
  acquireFleetApplyLock,
  fleetApplyLockPath,
  fleetDir,
  fleetStatePath,
  // The shared restart gate's value -> the fleet card's `guard` fact. Exported so the boot wiring
  // (server/init/13.js) and the regression test share ONE reduction, never two.
  fleetGuardFromRestartGate,
  isFullSha,
  isPidAlive,
  readFleetState,
  readFleetStatus,
  readHubTarget,
  readStrandedSummary,
  releaseFleetApplyLock,
  writeFleetState,
};
