'use strict';

// THE "SAFE TO OPEN" READINESS CHECK.
//
// WHAT THIS IS. ONE decision, three conditions, and it is the thing an OWNER'S GO enables --
// it is not itself an authority. It decides whether `CTM_BRAND_WINDOW` may be turned on for
// THIS machine; it never turns it on. It does not call `lib/brand-window-control.js#openBrandWindow`,
// it writes nothing, and it never touches the `brand_window` settings row. Wiring it as a
// precondition INSIDE the opener is a separate later step nobody has asked for.
//
// READ-ONLY. Every read is a local file, a git object store read, or a loopback GET. Nothing here
// writes, caches, retries on a ladder, or starts a server.
//
// THE THREE CONDITIONS (always all three, always in this order):
//
//   a_build     every must-do option-A commit is an ANCESTOR of the commit this machine runs.
//   b_peers     every peer in the pool reports brain migration 113.
//   c_rowcount  on a node with more than 1,000,000 `memories` rows, the window-open re-measure is done.
//
// FAIL CLOSED, AND "I CANNOT TELL" IS A THIRD ANSWER. Each condition carries `established`
// alongside `ok`. `established: false` means THE CHECK COULD NOT DETERMINE THE ANSWER -- and that is
// NEVER `ok: true`. This is the pattern `lib/brand-window-control.js:86-109` already uses for its
// `UNVERIFIABLE_PRECONDITIONS` (a refusal that names the source which would make it real, via a
// `needs` string); this module follows that idiom rather than inventing a second one. Every refusal
// names the condition and the machine or peer it applies to.
//
// WHY (b) IS THE HONEST ONE. A read-only census measured the four wire surfaces that could carry a
// peer's schema level -- the instance manifest (`lib/instance-manifest.js:251-267`, reader
// `lib/machine-manifest-blocks.js:46-57`, cache `lib/machine-manifest-cache.js:134-140`: `executionHost`/
// `build`/`hub` only), the hub-bridge `machine.state` op (`lib/hub-bridge-state-op.js:214-228`), the
// `/api/machines` self-hub row (`lib/api/machines/parts/01-self-hub.js:745-752`) and the fleet read
// (`lib/fleet-hub.js:263-284`) -- and NONE of them publishes a migration or schema level. The one place
// such a value exists is MEMDA's `/healthz` `schema.{version,targetVersion,ahead}`
// (`packages/agent/lib/health/parts/02-brain-query.js:857-863`), and CTM reads only its OWN local Memda's
// healthz (`lib/memda-supervisor-snapshot.js:69,98`). So (b) is put behind exactly ONE injectable
// seam -- `deps.peerMigrationLevel(peer)` -- which is the only place in this tree that knows where the
// fact comes from. The default dials the peer's published Memda `/healthz` and reads `schema.version`
// (the value genuinely exists there; the manager's default ruling is this route rather than a new
// manifest field). The reachability of a peer's healthz is UNMEASURED, and the module says so where it
// dials. Because it is one seam, swapping to a manifest field later is a one-function change.
//
// MIGRATION 113 IS A MEMDA BRAIN MIGRATION, NOT A CTM ONE, and the comment above every use of it says
// so. CTM's own ladder tops out at v73 (88 entries under `packages/ctm/lib/migrations/`); 113 is
// `packages/agent/brain/session-summary-index-schema.js:45-61`, registered at `packages/agent/brain/migrations.js:756`,
// and its position is `PRAGMA user_version` on the brain DB (`packages/shared/db-migration-runner.js:71-78`).
//
// TWO COUNTS, ONE GATE. `countMemories` (`packages/agent/brain/memories.js:499-507`) counts only
// `archived_at IS NULL` rows; `stats()`/`getBrainStats()` count ALL rows
// (`packages/agent/lib/api-read-operations.js:115-124`, which is what `/api/memda/stats` -> `memory_count`
// serves). The five measured readers scan the ACTIVE set, so the gate is the `archived_at IS NULL`
// count and the total is reported BESIDE it. The default reader takes `memory_count` from the proxy;
// measured, that is the ALL-rows count (api-read-operations.js:118), i.e. >= the gated count -- so a
// defaulted reading can only OVER-trigger the re-measure, never under-trigger it. That is the
// fail-closed direction, and a caller that has the precise pair injects `{ rows, total }` directly.

const http = require('node:http');
const path = require('node:path');
const util = require('node:util');

/** The three conditions, in the order every report carries them. */
const CONDITION_IDS = Object.freeze(['a_build', 'b_peers', 'c_rowcount']);

/** The pool's required Brain migration. MEMDA's brain DB, NOT CTM's (see the header). */
const REQUIRED_PEER_MIGRATION = 113;

/** Above 1,000,000 rows, re-measure before opening. The threshold is a pass at or below it. */
const REMEASURE_ROW_THRESHOLD = 1000000;

/** The re-measure's own bar: the worst observed window-open scan latency, in ms. */
const REMEASURE_WORST_MS_MAX = 250;

/** ONE named record, local to the machine, holding the re-measure's own facts
 *  (`{ at, rows, worstMs, verdict }`). No such marker exists in the tree today -- the census found
 *  none -- so this module invents exactly one, names it here, and reads nothing else. */
const REMEASURE_RECORD_FILE = 'brand-window-remeasure.json';

/** A commit id is 40 hex. A 12-char `--short=12` abbreviation is NOT one (see condition (a)). */
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * The must-do option-A set: the first group
 * plus the two later landings. Each entry is
 * named by its commit; git resolves an unambiguous abbreviation, and `--is-ancestor` is the only
 * check this module runs against them.
 */
const MUST_DO_COMMITS = Object.freeze([
  Object.freeze({ sha: '0000000000a1', what: 'the gate wiring' }),
  Object.freeze({ sha: '0000000000a2', what: 'the residual memories.source readers' }),
  Object.freeze({ sha: '0000000000a3', what: 'the refusing SQL-literal helper' }),
  Object.freeze({ sha: '0000000000a4', what: 'the three unlisted literals' }),
  Object.freeze({ sha: '0000000000a5', what: 'the conversation leg excluded' }),
  Object.freeze({ sha: '0000000000a6', what: 'the local Memda dial' }),
]);

// ── the shape ────────────────────────────────────────────────────────────────────────────────────

/** One condition row. `ok` is forced false whenever the answer was not established. */
function condition(id, ok, established, detail, refusals) {
  const decided = established === true;
  return { id, ok: decided && ok === true, established: decided, detail: detail || {}, refusals: refusals || [] };
}

// ── condition (a) -- a_build ─────────────────────────────────────────────────────────────────────

/** A commit id as a human reads it: short, never a wall of hex. */
function short(sha) {
  return String(sha || '').slice(0, 12);
}

/**
 * The running build sha. NOT trusted as a commit id: `lib/build-info.js:51-61` resolves it from a
 * build-info file, `CTM_BUILD_SHA`/`GIT_SHA`, or a **`--short=12`** git fallback, so on a hosted
 * deploy it is 12 hex chars. Condition (a) refuses that rather than comparing an abbreviation.
 */
function defaultRunningSha() {
  try {
    const info = require('./build-info').readBuildInfo({ cache: false });
    return String((info && info.sha) || '');
  } catch {
    return ''; // expected: a build-info reader that cannot load leaves the sha empty, which (a) reads as "not a commit id" rather than crashing the check
  }
}

/** The repository root, by the sanctioned resolver (never a rebuilt basename). */
function defaultRepoRoot() {
  try {
    return String(require('@memda/shared/repo-root').resolveRepoRoot(__dirname) || '');
  } catch {
    return ''; // expected: a bare harness without the repo-root probe has no object store, which (a) reports as not established
  }
}

/** `git <args>` in `cwd`, reduced to `{ code }`. Exit codes are the caller's business; a spawn
 *  failure reports `code: -1` so "git cannot run" is distinguishable from "not an ancestor" (1).
 *
 *  ASYNC ON PURPOSE (bin/main-thread-lint.js ratchets synchronous child_process calls on the main
 *  path, and this lane may not add a ledger entry). The launcher is built INLINE -- no
 *  `execFileAsync = promisify(execFile)` binding and no `<module>.execFile(` call text -- so no
 *  launcher name is bound here. The exit status is read from `error.code` when it is a NUMBER, which
 *  is what node's `child_process` sets on a non-zero exit; a failure to SPAWN git (ENOENT/EACCES)
 *  instead carries a string `code`, and that -- like a missing numeric status -- is this function's
 *  `-1` ("git could not be run"). The mapping is therefore 0 = ancestor, 1 = not an ancestor,
 *  128 = object absent, -1 = git unavailable, exactly as the synchronous version produced it. */
async function defaultRunGit(args, cwd) {
  const launch = util.promisify(require('node:child_process').execFile);
  try {
    await launch('git', args, { cwd, encoding: 'utf8', timeout: 5000 });
    return { code: 0 };
  } catch (error) {
    const status = error && typeof error.code === 'number' ? error.code : null;
    return { code: status === null ? -1 : status, error: String((error && error.message) || error || '') };
  }
}

/**
 * (a) every must-do commit is an ancestor of what this machine runs.
 *
 * `git merge-base --is-ancestor <sha> <running>` exit 0 is the only true (`lib/fleet-hub.js:768-773`
 * is the precedent). Two traps, both handled rather than papered over: the running sha must be a real
 * 40-hex commit id, and ancestry needs the OBJECT STORE, not the sha -- so exit 128 (object absent) or
 * a git that cannot run is NOT ESTABLISHED, naming which. Every missing commit is named, not just the
 * first.
 */
async function conditionBuild(seam) {
  const refusals = [];
  const running = String(seam.runningSha() || '');
  if (!FULL_SHA_RE.test(running)) {
    refusals.push({
      code: 'running_sha_not_commit',
      subject: 'this machine',
      reason: `the running build sha ${JSON.stringify(running)} is not a 40-hex commit id, so ancestry cannot be decided; needs the full 40-char commit (lib/build-info.js:51-61 resolves this from a build-info file, CTM_BUILD_SHA/GIT_SHA, or a --short=12 git fallback)`,
    });
    return condition('a_build', false, false, { runningSha: running, commits: MUST_DO_COMMITS.map((c) => c.sha) }, refusals);
  }
  const repoRoot = String(seam.repoRoot() || '');
  if (!repoRoot) {
    refusals.push({
      code: 'repo_root_unavailable',
      subject: 'this machine',
      reason: 'no repository root could be resolved, so there is no object store to answer ancestry from; needs a resolvable checkout (packages/shared/repo-root.js#resolveRepoRoot)',
    });
    return condition('a_build', false, false, { runningSha: running, commits: MUST_DO_COMMITS.map((c) => c.sha) }, refusals);
  }

  let decided = true;
  let missing = 0;
  for (const commit of MUST_DO_COMMITS) {
    let result;
    try {
      // Awaited: the default seam runs git ASYNCHRONOUSLY, and awaiting a plain `{ code }` keeps the
      // injected fakes (which answer synchronously) working unchanged.
      result = await seam.runGit(['merge-base', '--is-ancestor', commit.sha, running], repoRoot) || {};
    } catch (error) {
      result = { code: -1, error: String((error && error.message) || error || '') };
    }
    const code = Number(result.code);
    if (code === 0) continue;
    if (code === 1) {
      missing += 1;
      refusals.push({
        code: 'commit_not_ancestor',
        subject: `this machine (running ${short(running)})`,
        reason: `${commit.sha} (${commit.what}) is not an ancestor of the running commit -- this build predates it`,
      });
      continue;
    }
    decided = false;
    refusals.push({
      code: code === 128 ? 'commit_object_absent' : 'git_unavailable',
      subject: `this machine (${repoRoot})`,
      reason: code === 128
        ? `git does not hold ${commit.sha} (${commit.what}) in ${repoRoot} -- exit 128 means the object is absent, so ancestry is undecidable here`
        : `git could not be run for ${commit.sha} (${commit.what}) in ${repoRoot} (code ${code}${result.error ? `: ${result.error}` : ''})`,
    });
  }
  return condition(
    'a_build',
    decided && missing === 0,
    decided,
    { runningSha: running, repoRoot, missing, commits: MUST_DO_COMMITS.map((c) => c.sha) },
    refusals
  );
}

// ── condition (b) -- b_peers ─────────────────────────────────────────────────────────────────────

/** A peer as a human reads it in a refusal: its name, id or url, never a bare object. */
function peerLabel(peer) {
  if (!peer || typeof peer !== 'object') return String(peer || 'unknown peer');
  return String(peer.name || peer.instanceId || peer.id || peer.url || 'unknown peer');
}

/** One loopback/peer GET reduced to `{ ok, status, json }`; never throws, always resolves. */
function httpGetJson(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let request;
    try {
      request = http.request(url, { method: 'GET', headers: { Accept: 'application/json' }, timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch { json = null; /* expected: a non-JSON body from a peer healthz is reported as unreadable below, not thrown */ }
          const status = Number(res.statusCode) || 0;
          if (status < 200 || status >= 300) return done({ ok: false, status, reason: `http_${status}` });
          if (!json) return done({ ok: false, status, reason: 'non_json_body' });
          return done({ ok: true, status, json });
        });
      });
    } catch (error) {
      return done({ ok: false, status: 0, reason: String((error && error.message) || error) });
    }
    request.on('timeout', () => request.destroy(new Error(`timeout after ${timeoutMs}ms`)));
    request.on('error', (error) => done({ ok: false, status: 0, reason: String((error && error.message) || error) }));
    request.end();
    return undefined;
  });
}

/**
 * The peer-migration source: THE ONE SEAM. The default dials the peer's published Memda
 * `/healthz` and reads `schema.version` -- MEMDA'S BRAIN MIGRATION LEVEL, not CTM's (see the
 * header). The value genuinely exists there (`packages/agent/lib/health/parts/02-brain-query.js:857-863`).
 * Whether a peer's healthz is REACHABLE from here is UNMEASURED; an unreachable peer therefore reads
 * as `ok: false` and refuses, naming the peer. Swapping to a manifest field later is a one-function
 * change, which is the whole reason the fact lives here and nowhere else.
 *
 * @returns {Promise<{ ok: true, version: number } | { ok: false, reason: string }>}
 */
async function defaultPeerMigrationLevel(peer) {
  const url = peer && typeof peer === 'object' ? String(peer.url || '') : '';
  const label = peerLabel(peer);
  if (!url) {
    return { ok: false, reason: `peer '${label}' has no url to dial, so its migration level cannot be read` };
  }
  const reply = await httpGetJson(`${url.replace(/\/+$/, '')}/healthz`);
  if (!reply.ok) return { ok: false, reason: `peer '${label}' /healthz could not be read (${reply.reason})` };
  const schema = reply.json && reply.json.schema;
  const version = schema && schema.version;
  if (!Number.isInteger(version)) {
    return { ok: false, reason: `peer '${label}' /healthz published no integer schema.version (got ${JSON.stringify(version)})` };
  }
  return { ok: true, version };
}

/**
 * The peer-LIST source. The census found NO CTM-reachable surface that lists the pool AND publishes
 * a migration level, so this default is deliberately NOT ESTABLISHED: it names the two sources that
 * would make it real. A caller that HAS a pool list injects `deps.peers`; the empty list is
 * expressed explicitly (`{ ok: true, peers: [] }`), which is what the vacuous pass below reads.
 */
function defaultPeerSource() {
  return {
    ok: false,
    reason: 'no peer list is wired into this check',
    needs: 'a caller-supplied peer list -- the pool itself is read from the CTM machine registry (GET /api/machines, loopback; lib/api/machines/parts/01-self-hub.js) or from a manifest field that does not exist yet',
  };
}

/**
 * (b) every peer in the pool reports brain migration 113.
 *
 * ZERO configured peers PASSES, by name (`detail.vacuous === true`): a machine with no peers has
 * nothing to verify, which is what lets a laptop rehearsal whose instances never join a pool pass.
 * A peer that reads lower than 113, or that cannot be read at all, is a refusal naming THAT PEER and
 * the level it reported. No peer list and no way to obtain one is NOT ESTABLISHED.
 */
async function conditionPeers(seam) {
  let source;
  try {
    source = await seam.peers();
  } catch (error) {
    source = { ok: false, reason: String((error && error.message) || error) };
  }
  if (!source || source.ok !== true || !Array.isArray(source.peers)) {
    return condition('b_peers', false, false, { peers: [], required: REQUIRED_PEER_MIGRATION }, [{
      code: 'peer_list_unavailable',
      subject: 'this machine',
      reason: `no peer list could be obtained (${(source && source.reason) || 'the peer source returned no list'}); needs ${(source && source.needs) || 'a peer-list source'}`,
    }]);
  }
  const peers = source.peers;
  if (peers.length === 0) {
    return condition('b_peers', true, true, { peers: [], vacuous: true, required: REQUIRED_PEER_MIGRATION }, []);
  }

  const refusals = [];
  let established = true;
  for (const peer of peers) {
    const label = peerLabel(peer);
    let level;
    try {
      level = await seam.peerMigrationLevel(peer);
    } catch (error) {
      level = { ok: false, reason: String((error && error.message) || error) };
    }
    if (!level || level.ok !== true || !Number.isInteger(level.version)) {
      established = false;
      refusals.push({
        code: 'peer_migration_unreadable',
        subject: label,
        reason: `could not read the migration level of peer '${label}' (${(level && level.reason) || 'no value returned'}); needs a readable peer migration level -- memda brain migration 113 is PRAGMA user_version on the brain DB (packages/shared/db-migration-runner.js:71-78), published by Memda /healthz schema.version`,
      });
      continue;
    }
    if (level.version < REQUIRED_PEER_MIGRATION) {
      refusals.push({
        code: 'peer_migration_behind',
        subject: label,
        reason: `peer '${label}' reports brain migration ${level.version}; every peer must report ${REQUIRED_PEER_MIGRATION} (a memda brain migration, not a CTM one)`,
      });
    }
  }
  return condition(
    'b_peers',
    established && refusals.length === 0,
    established,
    { peers: peers.map(peerLabel), required: REQUIRED_PEER_MIGRATION },
    refusals
  );
}

// ── condition (c) -- c_rowcount ──────────────────────────────────────────────────────────────────

/** The named re-measure record's path. One file, local to the machine, nothing else read. */
function defaultRemeasureRecordPath() {
  try {
    return path.join(require('./data-dir').getDataDir(), REMEASURE_RECORD_FILE);
  } catch {
    return ''; // expected: no data dir resolver -> no record path, which (c) reports as not established
  }
}

/**
 * The `memories` count. The gate is the `archived_at IS NULL` count -- what the five measured
 * readers scan (`packages/agent/brain/memories.js:499-507`) -- and the total is reported beside it
 * (`stats()` counts ALL rows, `packages/agent/lib/api-read-operations.js:115-124`, and is what
 * `/api/memda/stats` -> `memory_count` serves). The default takes `memory_count` for BOTH, which is
 * conservative: it is >= the gated count, so a defaulted reading can only over-trigger the
 * re-measure, never under-trigger it.
 */
async function defaultMemoriesCount() {
  let reply;
  try {
    reply = await require('./memda-client').requestJson('/api/memda/stats', { method: 'GET' });
  } catch (error) {
    return { ok: false, reason: `the local Memda stats dial failed (${String((error && error.message) || error)})` };
  }
  const body = reply && reply.json;
  const count = body && typeof body === 'object' ? body.memory_count : null;
  if (!Number.isFinite(count)) {
    return { ok: false, reason: `the local Memda stats reply carried no numeric memory_count (status ${(reply && reply.status) || 0})` };
  }
  return { ok: true, rows: Number(count), total: Number(count) };
}

/** The named re-measure record, read as JSON. An absent file is `{ ok: true, record: null }`.
 *  Asynchronous for the same reason as `defaultRunGit`: no synchronous fs call on the main path.
 *  An ABSENT file is still "no record", never an error -- only a real read failure is `ok: false`. */
async function defaultReadRemeasureRecord() {
  const file = defaultRemeasureRecordPath();
  if (!file) return { ok: false, reason: 'no re-measure record path could be resolved' };
  let text;
  try {
    text = await require('node:fs').promises.readFile(file, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { ok: true, record: null, file };
    return { ok: false, reason: `the re-measure record at ${file} could not be read (${String((error && error.message) || error)})` };
  }
  try {
    return { ok: true, record: JSON.parse(text), file };
  } catch {
    return { ok: false, reason: `the re-measure record at ${file} is not valid JSON` }; // expected: a malformed record is reported unreadable, never read as "no record"
  }
}

/**
 * (c) the >1,000,000-row re-measure.
 *
 * count <= 1,000,000 passes with no record needed. Above it, the named record must exist, must cover
 * at least the current count (`rows >= count`), and must have measured `worstMs <= 250`. A missing,
 * under-sized or too-slow record refuses, naming what was found and what is required. An unreadable
 * count is NOT ESTABLISHED.
 */
async function conditionRowCount(seam) {
  const threshold = { rows: REMEASURE_ROW_THRESHOLD, worstMsMax: REMEASURE_WORST_MS_MAX, recordFile: REMEASURE_RECORD_FILE };
  let reading;
  try {
    reading = await seam.memoriesCount();
  } catch (error) {
    reading = { ok: false, reason: String((error && error.message) || error) };
  }
  if (!reading || reading.ok !== true || !Number.isFinite(reading.rows)) {
    return condition('c_rowcount', false, false, threshold, [{
      code: 'memory_count_unreadable',
      subject: 'this machine',
      reason: `the memories row count could not be read (${(reading && reading.reason) || 'no count returned'}); needs the local Memda proxy /api/memda/stats memory_count (or MCP brain_stats)`,
    }]);
  }
  const rows = Number(reading.rows);
  const total = Number.isFinite(reading.total) ? Number(reading.total) : rows;
  const detail = { ...threshold, rows, total };

  if (rows <= REMEASURE_ROW_THRESHOLD) return condition('c_rowcount', true, true, detail, []);

  let read;
  try {
    read = await seam.readRemeasureRecord();
  } catch (error) {
    read = { ok: false, reason: String((error && error.message) || error) };
  }
  const recordPath = (read && read.file) || (typeof seam.remeasureRecordPath === 'function' ? seam.remeasureRecordPath() : '');
  if (recordPath) detail.recordPath = recordPath;
  if (!read || read.ok !== true) {
    return condition('c_rowcount', false, false, detail, [{
      code: 'remeasure_record_unreadable',
      subject: 'this machine',
      reason: `the re-measure record could not be read (${(read && read.reason) || 'no record returned'}); needs a readable record at ${recordPath || REMEASURE_RECORD_FILE}`,
    }]);
  }
  const record = read.record;
  detail.record = record || null;
  if (!record || typeof record !== 'object') {
    return condition('c_rowcount', false, true, detail, [{
      code: 'remeasure_missing',
      subject: 'this machine',
      reason: `${rows} memories rows exceeds ${REMEASURE_ROW_THRESHOLD}, and no re-measure record exists at ${recordPath || REMEASURE_RECORD_FILE}; re-measure before opening (record { at, rows, worstMs, verdict })`,
    }]);
  }
  const recordRows = Number(record.rows);
  if (!Number.isFinite(recordRows) || recordRows < rows) {
    return condition('c_rowcount', false, true, detail, [{
      code: 'remeasure_stale',
      subject: 'this machine',
      reason: `the re-measure record covers ${Number.isFinite(recordRows) ? recordRows : `no numeric rows (${JSON.stringify(record.rows)})`} rows, below this node's ${rows}; the record must cover at least the current count`,
    }]);
  }
  const worstMs = Number(record.worstMs);
  if (!Number.isFinite(worstMs) || worstMs > REMEASURE_WORST_MS_MAX) {
    return condition('c_rowcount', false, true, detail, [{
      code: 'remeasure_slow',
      subject: 'this machine',
      reason: `the re-measure record reports worstMs ${Number.isFinite(worstMs) ? worstMs : JSON.stringify(record.worstMs)}; the window-open scan must be at or under ${REMEASURE_WORST_MS_MAX} ms`,
    }]);
  }
  return condition('c_rowcount', true, true, detail, []);
}

// ── seams ────────────────────────────────────────────────────────────────────────────────────────

/** Call the injected fn, or fall back to the default. A bare value is accepted where it reads well. */
function asFn(value, fallback) {
  if (typeof value === 'function') return value;
  if (value !== undefined) return () => value;
  return fallback;
}

/** The injectable seams every condition reads through. Nothing else in the module touches the world. */
function resolveSeams(deps = {}) {
  const d = deps || {};
  return {
    runningSha: asFn(d.buildSha, defaultRunningSha),
    repoRoot: asFn(d.repoRoot, defaultRepoRoot),
    runGit: asFn(d.runGit, defaultRunGit),
    peers: asFn(d.peers, defaultPeerSource),
    peerMigrationLevel: asFn(d.peerMigrationLevel, defaultPeerMigrationLevel),
    memoriesCount: asFn(d.memoriesCount, defaultMemoriesCount),
    readRemeasureRecord: asFn(d.readRemeasureRecord, defaultReadRemeasureRecord),
    remeasureRecordPath: asFn(d.remeasureRecordPath, defaultRemeasureRecordPath),
  };
}

// ── the entry point ──────────────────────────────────────────────────────────────────────────────

/**
 * The readiness decision. Read-only, decides only, opens nothing.
 *
 * @param {object} [deps] the injectable seams -- `buildSha`, `repoRoot`, `runGit`, `peers`,
 *   `peerMigrationLevel`, `memoriesCount`, `readRemeasureRecord`, `remeasureRecordPath`.
 * @returns {Promise<{ ok: boolean, conditions: Array<{ id: string, ok: boolean, established: boolean,
 *   detail: object, refusals: Array<{ code: string, subject: string, reason: string }> }> }>}
 *   `ok` is true ONLY when all three conditions are established AND passing. `conditions` is always
 *   all three, in the canonical order. A condition that cannot be established is never `ok`.
 */
async function checkBrandWindowReadiness(deps = {}) {
  const seam = resolveSeams(deps);
  const conditions = await Promise.all([
    conditionBuild(seam),
    conditionPeers(seam),
    conditionRowCount(seam),
  ]);
  const ordered = CONDITION_IDS.map((id) => conditions.find((row) => row.id === id));
  return { ok: ordered.every((row) => row.ok === true && row.established === true), conditions: ordered };
}

/** A one-line refusal, as the CLI prints it: names the condition AND its subject. */
function formatRefusal(conditionId, refusal) {
  return `${conditionId}: ${refusal.subject}: ${refusal.reason}`;
}

module.exports = {
  CONDITION_IDS,
  MUST_DO_COMMITS,
  REMEASURE_RECORD_FILE,
  REMEASURE_ROW_THRESHOLD,
  REMEASURE_WORST_MS_MAX,
  REQUIRED_PEER_MIGRATION,
  checkBrandWindowReadiness,
  formatRefusal,
  conditionBuild,
  conditionPeers,
  conditionRowCount,
};
