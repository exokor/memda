#!/usr/bin/env node
'use strict';

// The integrator-side transport the shard dispatcher drives.
//
// `runWithRemoteOffload` (./dispatch.js) is a pure state machine that calls an INJECTED transport:
//
//   cachedAvailable()              sync, no I/O
//   pickMember({timeoutMs})        -> member token | null   (never throws)
//   start({member, files, expected, deadlineMs}) -> { jobId }
//   status({member, jobId})        -> { state, heartbeatAt, logBytes, ... }
//   fetchReceipt({member, jobId})  -> receipt object | null
//   cancel({member, jobId})
//
// THIS module talks to this machine's own CTM over the hub-bridge lane (`POST /api/hub-bridge/call`
// and `POST /api/hub-bridge/put`, the same two routes packages/agent/memory/hub-bridge-client.js uses): CTM
// does the relaying, the trust check and the audit, exactly as it does for every other hub op. A
// member is never reached directly and this file never opens a socket of its own -- the `fetch` is
// injected (default: global fetch), so the unit test drives a fake hub on port 0.
//
// The shard's bytes travel as an INCREMENTAL git bundle (`<commit> --not <member main>`), never a
// full repo (an incremental pack is far smaller than a full checkout). A member whose `main` is unknown locally
// or is not an ancestor of the commit cannot accept the bundle, so `pickMember` skips it and the
// dispatcher runs everything locally.
//
// The member side is `member-run.js`, which arrives INSIDE the shipped bundle: the bundle carries the
// commit's tree, so the bootstrap below checks out a worktree at the shipped commit and execs that
// tree's own `tools/remote-shard/member-run.js`.
//
// Machine names are NEVER spelled here: `members` comes from the caller (the gate passes
// CTM_REMOTE_SHARD_MEMBERS), and the tests use `member-a` / `member-b`.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { binDirName, projectBinDirName } = require('../../packages/shared/repo-root.js');
const { userCommandInvocation } = require('../../packages/shared/platform/shell.js');
const { REPO_ROOT, NAME_TO_PROJECT, projectDirs } = require('../lib-repo-layout.js');

// The one line `member-run.js` prints as its last stdout line; `fetchReceipt` reads the LAST of them.
const RECEIPT_MARKER = 'REMOTE_SHARD_RECEIPT ';
// `job.read`'s own hard cap (hub-bridge-job-op.js JOB_READ_MAX_LIMIT), so one read gets the tail.
const RECEIPT_TAIL_BYTES = 262144;
// One machine.state probe per member; the dispatcher's own pick budget is 2 s.
const DEFAULT_HUB_DEADLINE_MS = 30000;
const DEFAULT_PUT_DEADLINE_MS = 600000;
// The bootstrap's OWN exit code when the bundle's prerequisite commits are still missing from the
// repo cache after refreshing it from the member's own repo. Distinct from member-run's INFRA_EXIT
// (3) and from a plain git failure, so the coordinator's outcome line names the exact cause.
const BUNDLE_PREREQ_EXIT = 4;
// The member runner path INSIDE the shipped tree, and the marker the bootstrap execs.
//
// Every directory the OSS export RENAMES comes from the tree's own resolvers, never from a spelled
// literal: the export moves `packages/ctm/` -> `packages/ctm/`, `packages/agent/` -> `packages/agent/`
// and renames the repo-root `tools/` -> `tools/` (the export routing registry), so a literal bootstrap
// path (`tools/remote-shard/member-run.js`) or runner path names a file the destination does not carry.
// The name is looked up by PROJECT ID, so this file spells neither a project directory nor the bin
// directory (tools/repo-root-join-lint.js / tools/layout-literal-lint.js).
const _projectDirectories = projectDirs(REPO_ROOT);
const CTM_DIR = _projectDirectories[NAME_TO_PROJECT.get('@memda/ctm')];
const AGENT_DIR = _projectDirectories[NAME_TO_PROJECT.get('@memda/agent')];
const MEMBER_RUNNER_REL = path.posix.join(binDirName(__dirname), 'remote-shard', 'member-run.js');

// project -> how the member runs that project's files and which lockfiles bind its result. The SAME
// table is read by index.js (to compute `expected`) and member-run.js (to recompute the binding), so
// the two sides can never disagree on the runner path or the lockfile key set.
//
// A project keeps its OWN script directory (`tools/`) in BOTH layouts — the export's `tools/` -> `tools/`
// pair is a repo-root prefix rewrite and never touches `<project>/bin/` — so the CTM runner path asks
// `projectBinDirName` for that segment rather than spelling it (packages/shared/repo-root.js).
const SHARD_RUNNERS = Object.freeze({
  ctm: Object.freeze({
    runnerRel: path.posix.join(CTM_DIR, projectBinDirName(path.join(REPO_ROOT, CTM_DIR)), 'run-test-suite.js'),
    resultEnv: 'CTM_TEST_RESULT_PATH',
    projectDirRel: CTM_DIR,
    lockProjects: Object.freeze(['.', CTM_DIR]),
  }),
  'memda': Object.freeze({
    runnerRel: path.posix.join(AGENT_DIR, 'tests', 'run-hermetic.js'),
    resultEnv: 'MEMDA_TEST_RESULT_PATH',
    projectDirRel: AGENT_DIR,
    lockProjects: Object.freeze(['.', AGENT_DIR]),
  }),
});

// ── lazy member discovery + the availability cache ──────────────────────────────────────────────
//
// Sharding is ON by default now: when `CTM_REMOTE_SHARD_MEMBERS` names no member, `pickMember`
// discovers them from THIS machine's own CTM over `GET /api/hub-bridge/status` (the same body
// packages/agent/memory/hub-bridge-client.js `fetchStatus` reads and lib/api/hub-bridge.js `handleStatus`
// serves). No CTM, an error or a status with no member is simply "no members" — never a throw.
//
// A run that found nothing usable writes `~/.cache/remote-shard/availability.json` (`{at, usable}`).
// While that cache is younger than `AVAILABILITY_TTL_MS` AND `usable` is empty, `cachedAvailable()`
// answers false, so the next run is all-local with ZERO added wait and no probe at all.
//
// The cache records a COMPLETED determination ONLY. A discovery that FAILED (an abort/timeout, a
// transport error) and a `machine.state` probe that THREW are both "we do not know", never "there is
// no member": caching `usable: []` for either latches every run for the next `AVAILABILITY_TTL_MS`
// to all-local off one transient fault. A discovery that COMPLETED with zero members, and members
// that completed and were skipped (unknown here / not an ancestor), ARE real answers and are cached
// as before — only a fault suppresses the write.
const AVAILABILITY_TTL_MS = 10 * 60 * 1000;

/** `$HOME/.cache/remote-shard/availability.json` — the availability cache the brief pins. */
function defaultAvailabilityPath(env = process.env) {
  const home = String((env && (env.HOME || env.USERPROFILE)) || '').trim() || os.homedir();
  return path.join(home, '.cache', 'remote-shard', 'availability.json');
}

/** One name out of a status row (a bare string, or `{name|displayName|instanceId}`). */
function statusRowName(row) {
  if (typeof row === 'string') return row.trim();
  if (!row || typeof row !== 'object') return '';
  return String(row.name || row.displayName || row.instanceId || '').trim();
}

/**
 * The member NAMES a hub-bridge status marks as connected or reachable, self excluded, first-seen
 * order preserved. Reads the three lanes CTM publishes: `relayMembers` (reachable through a
 * connected hub), `reach.members` rows whose OWN origin is published AND PROVEN (verified, or a
 * peer-lane candidate answered — `lastOkAt > 0`), and `members` (this machine's own dial roster,
 * already self-excluded by CTM). A status that is null/non-object yields no names.
 */
function membersFromStatus(status) {
  if (!status || typeof status !== 'object') return [];
  const selfName = statusRowName(status.self);
  const out = [];
  const push = (row) => {
    const name = statusRowName(row);
    if (name && name !== selfName && !out.includes(name)) out.push(name);
  };
  for (const row of Array.isArray(status.relayMembers) ? status.relayMembers : []) push(row);
  const reachRows = status.reach && typeof status.reach === 'object' && Array.isArray(status.reach.members)
    ? status.reach.members
    : [];
  for (const row of reachRows) {
    if (!row || typeof row !== 'object') continue;
    if (!String(row.origin == null ? '' : row.origin).trim()) continue;
    if (row.verified === true || Number(row.lastOkAt) > 0) push(row);
  }
  for (const row of Array.isArray(status.members) ? status.members : []) push(row);
  return out;
}

/** A refusal as this module speaks it: the hub code rides the error, never the message alone. */
function namedError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/**
 * The caller session a hub call travels under: an explicit option wins, else this process's
 * `CTM_SESSION_ID` (read from the INJECTED `env`, never `process.env` directly — the same read the
 * landing pool transport makes in packages/ctm/lib/landing/forward-pool-transport.js). An
 * empty/whitespace value is '' — "no caller session". The hub (lib/hub-bridge.js) refuses
 * any caller session it does not mirror from the target machine, so there is no synthetic default to
 * fall back to: with no session the caller (index.js#runShardWithRemote) never builds a transport at
 * all. Never throws.
 */
function resolveCallerSessionId(explicit, env) {
  const given = explicit == null ? '' : String(explicit).trim();
  if (given) return given;
  const fromEnv = env ? env.CTM_SESSION_ID : undefined;
  return fromEnv == null ? '' : String(fromEnv).trim();
}

/** The runner spec for a shard's project, or `unknown_project`. */
function shardRunner(project) {
  const spec = SHARD_RUNNERS[project];
  if (!spec) throw namedError('unknown_project', `no remote-shard runner for project ${JSON.stringify(project)}`);
  return spec;
}

/**
 * The ONE base-URL resolution (a copy of packages/agent/memory/ctm-context-client.js `resolveApiBaseUrl`, kept
 * local so this tools/ module has no require edge into memda). An explicit base wins; else this
 * machine's CTM port. A test always passes `baseUrl` (a port-0 server), so 3456 is never touched.
 */
function resolveBaseUrl(env = process.env) {
  const explicit = env.CTM_SESSION_MEMORY_API_BASE_URL || env.CTM_API_BASE_URL || env.CTM_BASE_URL;
  if (explicit) return String(explicit).replace(/\/+$/, '');
  if (env.MEMDA_CTM_API === '0') return '';
  return `http://127.0.0.1:${env.CTM_PORT || env.DEV_CTM_PORT || '3456'}`;
}

function tokenFor(env = process.env) {
  return env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN || '';
}

/** POST/GET JSON with an AbortController deadline; resolves the parsed body (never a Status object). */
async function requestJson(fetchImpl, url, { method = 'GET', body, token, timeoutMs, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, Number(timeoutMs) || DEFAULT_HUB_DEADLINE_MS));
  if (signal && typeof signal.addEventListener === 'function') {
    // An outer deadline aborts this request too; the inner one is the request's own cap.
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  try {
    const headers = { Accept: 'application/json' };
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetchImpl(url, { method, headers, body: payload, signal: controller.signal });
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The bootstrap the member runs to materialize the shipped tree and exec the member runner. POSIX sh
 * only. `$1`/`$2` are the put-landed bundle and manifest paths on the member; `$3` is the member's
 * own tools checkout (from `machine.state`'s `repo.root`). `HUB_JOB_REPO_ROOT`/`HUB_JOB_DIR` are
 * honoured when the hub job op exports them and otherwise derived here:
 *   * the repo cache is `$HOME/.cache/remote-shard/repo`, cloned once, objects hardlinked locally;
 *   * the per-job worktree is `$HOME/.cache/remote-shard/jobs/<sh pid>/wt` (unique per run).
 * The fetch refspec names the exact temporary ref this run created and lands it on the fixed
 * `refs/remote-shard/run`, so concurrent shards never race on one ref name.
 */
function bootstrapScript(id) {
  return [
    'set -eu',
    'bundle="$1"',
    'manifest="$2"',
    'srcrepo="$3"',
    ': "${HUB_JOB_REPO_ROOT:=$srcrepo}"',
    ': "${HUB_JOB_DIR:=$HOME/.cache/remote-shard/jobs/$$}"',
    'cache="$HOME/.cache/remote-shard/repo"',
    'mkdir -p "$HOME/.cache/remote-shard" "$HUB_JOB_DIR"',
    'if [ ! -e "$cache/.git" ] && [ ! -e "$cache/HEAD" ]; then',
    '  rm -rf "$cache"',
    '  git clone --no-checkout --quiet "$HUB_JOB_REPO_ROOT" "$cache"',
    'fi',
    // Refresh the cache from the MEMBER's OWN repo BEFORE the bundle. The bundle is cut
    // `<commit> --not <member main>`, so its prerequisite IS the member's main; a cache cloned
    // before main advanced lacks exactly that commit and the fetch dies with "Repository lacks
    // these prerequisite commits". A local fetch of the member's refs is cheap, so do it always.
    "git -C \"$cache\" fetch --quiet --force \"$HUB_JOB_REPO_ROOT\" '+refs/heads/*:refs/remotes/remote-shard-upstream/*' >/dev/null 2>&1 || true",
    // Only now fetch the bundle. When its prerequisites are STILL missing (the member no longer
    // carries the base the bundle was cut against), name the missing commit(s) on one line and exit
    // with the distinct code, so the coordinator's outcome line is never a bare `receipt-missing`.
    `if ! git -C "$cache" fetch --quiet --force "$bundle" "+refs/remote-shard/${id}:refs/remote-shard/run" 2>"$HUB_JOB_DIR/fetch.err"; then`,
    "  missing=$(sed -n 's/^error: \\([0-9a-f]\\{7,\\}\\) *$/\\1/p' \"$HUB_JOB_DIR/fetch.err\" | tr '\\n' ' ')",
    '  if [ -n "$missing" ]; then',
    `    echo "remote-shard-bootstrap: bundle ${id} prerequisites missing from the cache even after refreshing from the member repo: $missing" >&2`,
    `  else`,
    `    echo "remote-shard-bootstrap: bundle ${id} fetch failed:" >&2`,
    '    cat "$HUB_JOB_DIR/fetch.err" >&2',
    '  fi',
    `  exit ${BUNDLE_PREREQ_EXIT}`,
    'fi',
    // Prune metadata for job worktrees whose directory is already gone, so a reaped job dir never
    // leaves a stale entry behind for the next `worktree add` to trip over.
    'git -C "$cache" worktree prune',
    'rm -rf "$HUB_JOB_DIR/wt"',
    'git -C "$cache" worktree add --detach --force "$HUB_JOB_DIR/wt" refs/remote-shard/run',
    `exec node "$HUB_JOB_DIR/wt/${MEMBER_RUNNER_REL}" --manifest "$manifest" --worktree "$HUB_JOB_DIR/wt"`,
  ].join('\n');
}

/**
 * Build the transport the dispatcher drives, or `null` when `members` is empty (so the caller can
 * treat "no members" as "no transport" with zero added wait).
 *
 * `{ members, repoRoot, commit, project, family?, baseUrl?, fetch?, callerSessionId?, tmpDir?, log?,
 *    env?, token?, execFileSync?, now? }` — every dependency is injectable.
 */
function createHubTransport({
  members,
  repoRoot,
  commit,
  project,
  family = null,
  baseUrl,
  fetch: fetchImpl,
  callerSessionId,
  tmpDir = os.tmpdir(),
  log = () => {},
  env = process.env,
  token,
  execFileSync: exec = execFileSync,
  now = Date.now,
  // Sharding switch + lazy discovery + the availability cache. `enabled: false` (CTM_REMOTE_SHARD=0)
  // makes `cachedAvailable()` false, so a caller that builds the transport anyway still runs local.
  enabled = true,
  discover = false,
  availabilityCachePath,
} = {}) {
  const memberList = (Array.isArray(members) ? members : [])
    .map((name) => String(name == null ? '' : name).trim())
    .filter(Boolean);
  // No configured member is only "no transport" when lazy discovery is off; with discovery on the
  // member list is filled in by `pickMember` from this machine's CTM status.
  if (memberList.length === 0 && !discover) return null;
  if (typeof repoRoot !== 'string' || !repoRoot) throw namedError('bad_transport_options', 'repoRoot is required');
  if (typeof commit !== 'string' || !commit) throw namedError('bad_transport_options', 'commit is required');
  shardRunner(project); // fail fast on an unknown project

  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) throw namedError('bad_transport_options', 'no fetch implementation available');
  const resolvedBase = baseUrl === undefined ? resolveBaseUrl(env) : String(baseUrl).replace(/\/+$/, '');
  const authToken = token === undefined ? tokenFor(env) : token;
  // The caller session every op on this transport travels under. An explicit option wins; else the
  // injected env's CTM_SESSION_ID; else '' (no caller). `runShardWithRemote` never builds a transport
  // without one, so in the gate's own path this is always a real, hub-mirrored session.
  const session = resolveCallerSessionId(callerSessionId, env);
  // `pickMember` returns the member NAME (dispatch logs it as a string); the base it resolved, and
  // the member's repo root, ride here so `start` finds them without a second probe.
  const bases = new Map();
  const repoRoots = new Map();
  const cachePath = availabilityCachePath === undefined ? defaultAvailabilityPath(env) : availabilityCachePath;
  // The last `{jobId, rc, lastLine}` `fetchReceipt` saw, so `describeJob` can name WHY an exited job
  // produced no receipt without a second status+read round trip.
  let lastRead = null;

  /** The cache document `{at, usable}` last written, or null when absent/unreadable. Never throws. */
  function readAvailability() {
    if (!cachePath) return null;
    try {
      const doc = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (!doc || typeof doc !== 'object') return null;
      const at = Number(doc.at);
      const usable = Array.isArray(doc.usable) ? doc.usable.map((name) => String(name)).filter(Boolean) : [];
      return { at: Number.isFinite(at) ? at : 0, usable };
    } catch {
      // HANDLE via null: an absent/unreadable cache simply means "probe this run".
      return null;
    }
  }

  /** Record the members this pick found usable (`[]` when none). A cache we cannot write is not a
   *  shard failure — the next run just probes again. Never throws. */
  function writeAvailability(usable) {
    if (!cachePath) return;
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify({ at: now(), usable: usable.slice() }));
    } catch (error) {
      // REPORT: the cache is an optimisation; failing to persist it must never fail the run.
      log(`could not write availability cache ${cachePath}: ${(error && error.message) || error}`);
    }
  }

  /**
   * Lazily discover member names from this machine's CTM status; never throws. Resolves
   * `{ names, ok }`: `ok` is true ONLY when the status body was received AND parsed (a COMPLETED
   * determination — zero names is then a real answer), false when the request threw or aborted
   * (no CTM, a timeout, an older CTM), where `names` is empty and the failure is logged.
   */
  async function discoverMembers(timeoutMs) {
    try {
      const body = await requestJson(doFetch, `${resolvedBase}/api/hub-bridge/status`, {
        method: 'GET',
        timeoutMs,
        token: authToken,
      });
      return { names: membersFromStatus(body), ok: true };
    } catch (error) {
      // REPORT: no CTM, a timeout abort or an older CTM is "we could not ask", NOT "there are no
      // members" — `ok: false` carries that distinction so `pickMember` never caches the empty list.
      log(`hub-bridge status discovery failed: ${(error && error.message) || error}`);
      return { names: [], ok: false };
    }
  }

  /** One hub-bridge op against `machine`, resolving its `result` or throwing the hub code. */
  async function hubCall(op, args, machine, deadlineMs = DEFAULT_HUB_DEADLINE_MS) {
    const url = `${resolvedBase}/api/hub-bridge/call`;
    let body;
    try {
      body = await requestJson(doFetch, url, {
        method: 'POST',
        body: { callerSessionId: session, op, args: args === undefined ? {} : args, machine, deadlineMs, source: 'remote-shard' },
        timeoutMs: deadlineMs,
        token: authToken,
      });
    } catch (error) {
      throw namedError('hub_unreachable', `hub-bridge call failed for ${op} on ${machine}: ${(error && error.message) || error}`);
    }
    if (!body || typeof body !== 'object' || typeof body.ok !== 'boolean') {
      throw namedError('hub_unreachable', `hub-bridge returned an unexpected body for ${op} on ${machine}`);
    }
    if (body.ok !== true) {
      const err = body.error && typeof body.error === 'object' ? body.error : {};
      throw namedError(String(err.code || 'hub_refused'), String(err.message || 'hub refused the call'));
    }
    return body.result;
  }

  /** `POST /api/hub-bridge/put` — CTM reads the local source and lands it on the member. */
  async function putFile(sourcePath, name, machine) {
    const url = `${resolvedBase}/api/hub-bridge/put`;
    let body;
    try {
      body = await requestJson(doFetch, url, {
        method: 'POST',
        body: { callerSessionId: session, sourcePath, name, machine, overwrite: true },
        timeoutMs: DEFAULT_PUT_DEADLINE_MS + 2000,
        token: authToken,
      });
    } catch (error) {
      throw namedError('hub_unreachable', `hub-bridge put failed for ${name} on ${machine}: ${(error && error.message) || error}`);
    }
    if (!body || typeof body !== 'object' || typeof body.ok !== 'boolean') {
      throw namedError('hub_unreachable', `hub-bridge put returned an unexpected body for ${name} on ${machine}`);
    }
    if (body.ok !== true) {
      const err = body.error && typeof body.error === 'object' ? body.error : {};
      throw namedError(String(err.code || 'hub_refused'), String(err.message || 'hub refused the put'));
    }
    const result = body.result && typeof body.result === 'object' ? body.result : {};
    if (typeof result.path !== 'string' || !result.path) {
      throw namedError('put_no_path', `hub-bridge put for ${name} on ${machine} returned no landed path`);
    }
    return result.path;
  }

  function git(args, options = {}) {
    return String(exec('git', args, { cwd: repoRoot, encoding: 'utf8', ...options })).trim();
  }

  /** True when `sha` resolves to a commit in THIS repo (a member sha we do not have is unusable). */
  function resolvesLocally(sha) {
    try {
      git(['rev-parse', '--verify', `${sha}^{commit}`]);
      return true;
    } catch {
      // HANDLE: a sha this machine does not have simply makes the member unusable (never a throw).
      return false;
    }
  }

  /** True when `sha` resolves to a commit that has a first parent (a root commit has none). */
  function hasParent(sha) {
    try {
      git(['rev-parse', '--verify', `${sha}^`]);
      return true;
    } catch {
      // HANDLE: a root commit has no `^`, so `start` cuts the bundle with no `--not` at all.
      return false;
    }
  }

  function isAncestor(sha, descendant) {
    try {
      exec('git', ['merge-base', '--is-ancestor', sha, descendant], { cwd: repoRoot, encoding: 'utf8' });
      return true;
    } catch {
      // HANDLE: a non-ancestor (or an error) is "not usable", never a throw.
      return false;
    }
  }

  return {
    /**
     * Sync, no I/O — the dispatcher's zero-added-wait gate. False when sharding is disabled, and
     * false while a cache younger than `AVAILABILITY_TTL_MS` says no member was usable. Otherwise
     * true (probe): no cache at all, a stale cache, or a cache that names at least one usable member.
     */
    cachedAvailable() {
      if (!enabled) return false;
      const cache = readAvailability();
      if (cache && (now() - cache.at) < AVAILABILITY_TTL_MS && cache.usable.length === 0) return false;
      return true;
    },

    /**
     * Probe `machine.state` on every member in parallel, each bounded by `timeoutMs`, and pick the
     * first (in members order) whose `main` resolves HERE and is an ancestor of `commit`. Returns the
     * member name, or null. Never throws. With no configured member and discovery on, the member list
     * is read from this machine's CTM status first. Every pick writes the availability cache.
     */
    async pickMember({ timeoutMs = 2000 } = {}) {
      let names = memberList;
      // Discovery ran only when nothing was configured. A discovery that FAILED is not a completed
      // determination, so the empty result it reports must never reach the availability cache (see
      // the module rule above): `discoveryFailed` suppresses the write below.
      let discoveryFailed = false;
      if (names.length === 0 && discover) {
        const discovered = await discoverMembers(timeoutMs);
        names = discovered.names;
        discoveryFailed = !discovered.ok;
      }
      if (names.length === 0) {
        // REPORT: the pool was empty, so name that path too (the outcome line only says "no usable
        // member"); this is the discovery half that otherwise logged nothing at all.
        log('no members discovered (hub-bridge status returned none)');
        // Only a COMPLETED empty answer is cacheable; a failed discovery leaves the cache untouched
        // so the next run probes again instead of latching to all-local for `AVAILABILITY_TTL_MS`.
        if (!discoveryFailed) writeAvailability([]);
        return null;
      }
      // A probe that THREW did not complete, so its member's usability is UNKNOWN, not "no". When
      // every probe is empty/unusable the result is cacheable ONLY if none of them faulted.
      let probeFailed = false;
      const probes = await Promise.all(names.map(async (name) => {
        try {
          const state = await hubCall('machine.state', {}, name, timeoutMs);
          const repo = state && typeof state === 'object' && state.repo && typeof state.repo === 'object' ? state.repo : {};
          return { name, main: typeof repo.main === 'string' ? repo.main : '', root: typeof repo.root === 'string' ? repo.root : '' };
        } catch (error) {
          // REPORT: the probe faulted — record it so an all-empty result is not mistaken for a
          // completed "no usable member" and is therefore not cached.
          probeFailed = true;
          log(`machine.state failed on ${name}: ${(error && error.message) || error}`);
          return { name, main: '', root: '' };
        }
      }));
      const usable = [];
      for (const probe of probes) {
        if (!probe || !probe.main) continue;
        if (!resolvesLocally(probe.main)) {
          log(`member ${probe.name} main ${probe.main} is unknown here; skipping`);
          continue;
        }
        if (!isAncestor(probe.main, commit)) {
          log(`member ${probe.name} main ${probe.main} is not an ancestor of ${commit}; skipping`);
          continue;
        }
        bases.set(probe.name, probe.main);
        repoRoots.set(probe.name, probe.root);
        usable.push(probe.name);
      }
      if (usable.length === 0 && probeFailed) {
        // We do not know the pool is unusable (a probe faulted), so leave the cache alone: the next
        // run probes again rather than latching to all-local off one transient fault.
        return null;
      }
      writeAvailability(usable);
      // Name every usable member (and which one was picked) on one line: the outcome line only ever
      // says "no usable member" or the picked name, so a pool with several candidates was invisible.
      if (usable.length) log(`usable members: ${usable.join(', ')} (picked ${usable[0]})`);
      return usable.length ? usable[0] : null;
    },

    /**
     * Ship an incremental bundle `<commit> --not <member main>` plus the manifest, then start the
     * member job. Returns `{ jobId }`. Local temp files are removed before returning.
     */
    async start({ member, files, expected, deadlineMs = DEFAULT_HUB_DEADLINE_MS } = {}) {
      const name = typeof member === 'string' ? member : member && member.name;
      const base = bases.get(name);
      if (!base) throw namedError('member_unknown', `start: member ${JSON.stringify(name)} was not picked (no base commit)`);
      const id = crypto.randomBytes(8).toString('hex');
      const ref = `refs/remote-shard/${id}`;
      const bundlePath = path.join(tmpDir, `remote-shard-${id}.bundle`);
      const manifestPath = path.join(tmpDir, `remote-shard-${id}.json`);
      const manifest = { v: 1, project, family, files: Array.isArray(files) ? files : [], expected };
      let refCreated = false;
      try {
        // The bundle needs a NAMED tip, so a temporary ref is created, used, then deleted. It is
        // what makes the member-side fetch refspec exact (and so race-free across shards).
        git(['update-ref', ref, commit]);
        refCreated = true;
        // The member's base rides in as `machine.state`'s (possibly abbreviated) `repo.main`, so
        // resolve it to a FULL sha for `--not`. When the member is ALREADY at the commit under test,
        // `<commit> --not <commit>` is an EMPTY bundle and `git bundle create` refuses it (exit 128,
        // "Refusing to create empty bundle"), which surfaced as a bare `start-failed` with no stderr.
        // Exclude the commit's PARENT instead: the member's main IS the commit, so the parent is
        // already present there and the fetch still succeeds. A root commit has no parent, so fall
        // back to no `--not` at all (the bundle then carries the whole history).
        const baseSha = git(['rev-parse', '--verify', `${base}^{commit}`]);
        const commitSha = git(['rev-parse', '--verify', `${commit}^{commit}`]);
        const notArgs = baseSha !== commitSha
          ? ['--not', baseSha]
          : (hasParent(commitSha) ? ['--not', `${commitSha}^`] : []);
        exec('git', ['bundle', 'create', bundlePath, ref, ...notArgs], { cwd: repoRoot, encoding: 'utf8' });
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));
        const bundleLanded = await putFile(bundlePath, path.basename(bundlePath), name);
        const manifestLanded = await putFile(manifestPath, path.basename(manifestPath), name);
        const memberRepoRoot = repoRoots.get(name) || '';
        // The bootstrap is a POSIX sh script and its shell comes from the one seam that picks a shell
        // (packages/shared/platform/shell.js `userCommandInvocation`): `/bin/sh -c <script>` on POSIX, the
        // seam's PowerShell form on win32. The trailing argv entries are the script's `$0`/`$1`/`$2`/`$3`.
        const shell = userCommandInvocation(bootstrapScript(id));
        const argv = [shell.file, ...shell.args, 'remote-shard-bootstrap', bundleLanded, manifestLanded, memberRepoRoot];
        const started = await hubCall('job.start', { argv, deadlineMs, name: `remote-shard-${id}` }, name, deadlineMs);
        if (!started || started.jobId === undefined || started.jobId === null) {
          throw namedError('job_start_failed', `job.start on ${name} returned no jobId`);
        }
        return { jobId: started.jobId };
      } finally {
        if (refCreated) {
          try {
            git(['update-ref', '-d', ref]);
          } catch (error) {
            // REPORT: a leftover temp ref is harmless (bundle refs are already resolved); the run is
            // not failed on it, but it is worth a line.
            log(`could not delete temp ref ${ref}: ${(error && error.message) || error}`);
          }
        }
        for (const file of [bundlePath, manifestPath]) {
          try {
            fs.rmSync(file, { force: true });
          } catch (error) {
            // REPORT: a temp file we could not remove is not a shard failure.
            log(`could not remove ${file}: ${(error && error.message) || error}`);
          }
        }
      }
    },

    /** `job.status`. */
    async status({ member, jobId } = {}) {
      return hubCall('job.status', { jobId }, member, DEFAULT_HUB_DEADLINE_MS);
    },

    /** `job.cancel`. */
    async cancel({ member, jobId } = {}) {
      return hubCall('job.cancel', { jobId }, member, DEFAULT_HUB_DEADLINE_MS);
    },

    /**
     * Read the job's log tail and parse the LAST `REMOTE_SHARD_RECEIPT <json>` line. Returns the
     * receipt, or null when there is none. A malformed line is null (the dispatcher re-runs locally).
     */
    async fetchReceipt({ member, jobId } = {}) {
      const status = await hubCall('job.status', { jobId }, member, DEFAULT_HUB_DEADLINE_MS);
      const logBytes = status && Number.isFinite(Number(status.logBytes)) ? Number(status.logBytes) : 0;
      const offset = Math.max(0, logBytes - RECEIPT_TAIL_BYTES);
      const read = await hubCall('job.read', { jobId, offset, limit: RECEIPT_TAIL_BYTES }, member, DEFAULT_HUB_DEADLINE_MS);
      const data = read && typeof read.data === 'string' ? read.data : '';
      lastRead = { jobId, rc: jobExitCode(status), lastLine: lastNonEmptyLine(data) };
      return parseReceiptTail(data);
    },

    /**
     * Name WHY an exited job produced no receipt: its exit code and the last non-empty line of its
     * log. Reuses the status/log `fetchReceipt` just read for the same job; otherwise re-reads.
     */
    async describeJob({ member, jobId } = {}) {
      if (lastRead && lastRead.jobId === jobId) return { rc: lastRead.rc, lastLine: lastRead.lastLine };
      const status = await hubCall('job.status', { jobId }, member, DEFAULT_HUB_DEADLINE_MS);
      const logBytes = status && Number.isFinite(Number(status.logBytes)) ? Number(status.logBytes) : 0;
      const offset = Math.max(0, logBytes - RECEIPT_TAIL_BYTES);
      const read = await hubCall('job.read', { jobId, offset, limit: RECEIPT_TAIL_BYTES }, member, DEFAULT_HUB_DEADLINE_MS);
      const data = read && typeof read.data === 'string' ? read.data : '';
      return { rc: jobExitCode(status), lastLine: lastNonEmptyLine(data) };
    },

    // Exposed for the caller/tests; not part of the dispatcher's interface.
    _tmpDir: tmpDir,
    _now: now,
  };
}

/** The LAST line beginning with the marker, JSON-parsed, or null. Never throws. */
function parseReceiptTail(text) {
  const lines = String(text == null ? '' : text).split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith(RECEIPT_MARKER)) continue;
    const json = line.slice(RECEIPT_MARKER.length).trim();
    try {
      return JSON.parse(json);
    } catch {
      // HANDLE via null: a truncated/half-written marker line means "no usable receipt".
      return null;
    }
  }
  return null;
}

/** The job's exit code as a number, or null when the status carries none. Never throws. */
function jobExitCode(status) {
  const rc = status && status.rc;
  if (rc === undefined || rc === null || !Number.isFinite(Number(rc))) return null;
  return Number(rc);
}

/** The last non-blank line of a job log, collapsed to one line and bounded. '' when there is none. */
function lastNonEmptyLine(text) {
  const lines = String(text == null ? '' : text).split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].replace(/\s+/g, ' ').trim();
    if (line) return line.length > 200 ? `${line.slice(0, 200)}…` : line;
  }
  return '';
}

module.exports = {
  RECEIPT_MARKER,
  RECEIPT_TAIL_BYTES,
  AVAILABILITY_TTL_MS,
  BUNDLE_PREREQ_EXIT,
  MEMBER_RUNNER_REL,
  SHARD_RUNNERS,
  shardRunner,
  resolveCallerSessionId,
  membersFromStatus,
  defaultAvailabilityPath,
  bootstrapScript,
  resolveBaseUrl,
  tokenFor,
  parseReceiptTail,
  jobExitCode,
  lastNonEmptyLine,
  createHubTransport,
};
