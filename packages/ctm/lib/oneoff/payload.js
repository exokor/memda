'use strict';

// The payload row:
// the ONE way a session payload row learns which spawner SERVICE it belongs to.
//
// Spawner as parent, the parent row is the queue: every session the landing machinery
// spawned belongs to a service — the merge queue (`red_fixer` attempts) or fleet sync
// (`fleet_resolver` attempts) — and the sidebar draws that service as the row's PARENT, exactly the
// way a worker nests under its lead and a lane under its program head. There is no bucket and no
// second registry: the ledger row (`lib/oneoff/ledger.js`) is the membership record, and this module
// is the only place it is read for a list.
//
// WHY IT LIVES BESIDE THE PROGRAM STAMP. `lib/program/payload-program.js#annotateProgramRows` is the
// post-processing step every sessions payload already runs (one read for N rows, per broadcast).
// This adds the service stamp to that same pass — `oneoffParentFor(rows, …)` — so the payload builders
// (which cannot grow: file-size lint) stay untouched and the client still receives ONE annotation
// pass per list.
//
// THE THREE PROPERTIES THAT MAKE IT SAFE ON A BROADCAST PATH (~5 lists/second):
//   1. ONE ledger read per TTL window (≤ 2 s), cached per core handle — never one read per row. The
//      row-set is the un-reaped attempts only (`open()` ∪ `terminalUnreaped()`); a REAPED attempt is
//      gone from the tree the moment it is reaped.
//   2. NO machine identity anywhere. `key` is `<kind>:<repo key>` and the repo key is the basename of
//      the git common dir's parent — a repository NAME, never a host name. The display label
//      is composed from module literals plus numbers and a branch/repo name.
//   3. It NEVER throws at a caller. Every failure (no core handle, no table yet, a torn row, a
//      refusing ledger) degrades to "this row has no service parent" — a sessions payload is a
//      broadcast, and no annotation step may take it down.
//
// REMOTE ROWS keep the stamp they arrived with ("each machine stamps its own row"): a row
// tagged `machine` (another box's row, fanned in by the catalog/fleet merge seams) is passed through
// untouched — the same rule lib/program/payload-program.js applies to `program`.

const fs = require('node:fs');
const path = require('node:path');
const { resolveProgramDb } = require('../program/membership');
const { createOneOffLedger } = require('./ledger');
// The ONE work-kind -> spawner map (lib/oneoff/constants.js), so an
// `adopted` row with an empty spawner is grouped exactly as the reaper files it.
const { ONEOFF_SPAWNER_BY_WORK_KIND } = require('./constants');
// The landing root's OWN state, read through the
// landing module's own state vocabulary (never a second copy of the terminal-state list, never git,
// never a child process).
const queueRead = require('../landing/queue');

/** The service kind of each ledger family. `adopted` takes its kind from `spawner`, else its
 * `work_kind` (see `serviceKindOf`). */
const SERVICE_KIND_BY_FAMILY = Object.freeze({
  red_fixer: 'merge_queue',
  fleet_resolver: 'fleet_sync',
});

/** The two service display names — module literals, so no row can inject text into a head label. */
const SERVICE_LABEL = Object.freeze({
  merge_queue: 'Merge queue',
  fleet_sync: 'Fleet sync',
});

/** The child-state vocabulary (`meta.oneoff.state`). */
const ONEOFF_STATES = Object.freeze(['working', 'waiting_approval', 'waiting_landing', 'nudged', 'stuck']);

/** The rungs (lib/oneoff/ladder.js's `Rung` typedef) that pin the state a waiter is in. A rung the
 * table does not name (provider_wait/provider_resume/question_answer) leaves the state `working`: the
 * attempt is still moving, and an unknown rung must never invent a "stuck". */
const RUNG_STATE = Object.freeze({
  approval_policy: 'waiting_approval',
  approval_ai: 'waiting_approval',
  approval_owner: 'waiting_approval',
  question_owner: 'waiting_approval',
  idle_nudge: 'nudged',
  loop_stop: 'stuck',
  end_stuck: 'stuck',
});

/** The terminal states of the machine (`state`). */
const ONEOFF_TERMINAL_STATES = Object.freeze(['landed', 'superseded', 'dropped', 'escalated']);

/** The refresh budget for the ledger read: a list at most this old is answered from memory. */
const ONEOFF_FACTS_TTL_MS = 1_000;

// One cache entry per ledger instance (a WeakMap, so a replaced/closed handle is collectable).
const _factsCache = new WeakMap();
// The same one-entry-per-ledger cache for the REAPED attempt rows — the
// Recent list's own read (`oneoffReapedParentFor`), kept separate from the live row-set above because
// the two are read on different lists and neither may evict the other.
const _reapedCache = new WeakMap();
// One ledger per core handle — the same handle is handed to every caller in a process.
const _ledgerCache = new WeakMap();
let _defaultDbModule = null;

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** The production db module, resolved lazily so requiring this file never boots the database. */
function defaultDbModule() {
  if (!_defaultDbModule) _defaultDbModule = require('../../db');
  return _defaultDbModule;
}

/** `JSON.parse` that answers null instead of throwing (a torn JSON column is a missing fact). */
function safeJson(text) {
  try {
    return JSON.parse(String(text == null ? '' : text));
  } catch {
    // HANDLE: a torn ladder_json is simply "no rung recorded" -- never a throw on a list path.
    return null;
  }
}

/**
 * The repo key: the BASENAME of the git common dir's parent (a repository name, never a
 * machine name, never an absolute path). Accepts any of the three shapes the ledger holds:
 *   <repo>            -> <repo>
 *   <repo>/.git       -> <repo>
 *   <repo>/.git/landing (the `landing_root` column) -> <repo>
 * A path with no usable segment answers '' (the caller then skips the row: no key, no head).
 */
function repoKeyOf(root) {
  const raw = stringOf(root).trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!raw) return '';
  const parts = raw.split('/').filter((part) => part !== '' && part !== '.' && part !== '..');
  if (!parts.length) return '';
  const last = parts[parts.length - 1];
  const parent = parts.length > 1 ? parts[parts.length - 2] : '';
  if (last === '.git') return parent;
  if (parent === '.git') return parts.length > 2 ? parts[parts.length - 3] : '';
  return last;
}

/**
 * The service kind of one attempt row: the family's kind, else the row's own `spawner` (which an
 * adopted row records when its spawner's record named it), else — for an `adopted` row written BEFORE
 * that field existed, or by a path that did not know it — the row's own `work_kind`
 * (`sync_job` → fleet sync, `fix_request` → merge queue), so a row already adopted with an empty
 * spawner is still grouped without a migration. `unknown` stays ungrouped: a row this module cannot
 * place keeps no service parent rather than guessing one.
 */
function serviceKindOf(row) {
  const family = stringOf(row && row.family);
  if (SERVICE_KIND_BY_FAMILY[family]) return SERVICE_KIND_BY_FAMILY[family];
  const spawner = stringOf(row && row.spawner);
  if (SERVICE_LABEL[spawner]) return spawner;
  if (family === 'adopted') {
    const kind = ONEOFF_SPAWNER_BY_WORK_KIND[stringOf(row && row.work_kind)];
    if (SERVICE_LABEL[kind]) return kind;
  }
  return '';
}

/** The last rung recorded in the attempt's `ladder_json`, or '' when it has none (the ladder). */
function lastRungOf(row) {
  const ladder = safeJson(row && row.ladder_json);
  const rungs = ladder && Array.isArray(ladder.rungs) ? ladder.rungs : [];
  const last = rungs.length ? rungs[rungs.length - 1] : null;
  return last && typeof last === 'object' ? stringOf(last.rung) : '';
}

/**
 * The child state, derived from the row's own state, its last ladder rung and its landing
 * job — never invented. `waiting_landing` is the landing wait (an `ending` row, or a live row that
 * already handed a job to the queue); otherwise the last rung names the waiter, and an attempt with
 * nothing recorded is `working`.
 * @returns {{state: string, rung: string}}
 */
function oneoffStateOf(row) {
  const state = stringOf(row && row.state);
  const rung = lastRungOf(row);
  const terminal = ONEOFF_TERMINAL_STATES.includes(state);
  if (state === 'ending' || (!terminal && stringOf(row && row.land_job_id))) {
    return { state: 'waiting_landing', rung };
  }
  const named = RUNG_STATE[rung];
  return { state: named && ONEOFF_STATES.includes(named) ? named : 'working', rung };
}

/**
 * The head label, composed HERE (server side) so the client renders one string it did not invent:
 *   merge_queue: `Merge queue · <target> · N running · N queued · red|green[ <first failing test>]`
 *   fleet_sync:  `Fleet sync · <repo> · N running`
 * Every part is a module literal, a count, or a branch/repository name — never a machine name and
 * never an absolute path.
 *
 * `facts.reaped === true` names the
 * service and its target ONLY (`Merge queue · main`, `Fleet sync · acme`). A reaped attempt is a
 * RECORD, not work: there is nothing running and nothing queued, and a count beside it would claim
 * live work the Recent list no longer has. This is the one spelling the client mirrors
 * (`public/js/core/service-groups.js#serviceHeadLabel`).
 */
function serviceHeadLabel(kind, facts = {}) {
  const name = SERVICE_LABEL[kind];
  if (!name) return '';
  const target = stringOf(facts.target);
  const running = Math.max(0, Math.floor(Number(facts.running) || 0));
  if (facts.reaped === true) return [name, target].filter((part) => part !== '').join(' · ');
  if (kind === 'fleet_sync') {
    return [name, target, `${running} running`].filter((part) => part !== '').join(' · ');
  }
  // No landing-probe facts (no reader wired, or a mirror with no landing root): say only what is known —
  // never a made-up `0 queued · green`.
  if (facts.known === false) return [name, target, `${running} running`].filter((part) => part !== '').join(' · ');
  const queued = Math.max(0, Math.floor(Number(facts.queued) || 0));
  const red = facts.red === true;
  const parts = [name, target, `${running} running`, `${queued} queued`, red ? 'red' : 'green'];
  const text = parts.filter((part) => part !== '').join(' · ');
  const test = red ? stringOf(facts.redTest).trim() : '';
  return test ? `${text} ${test}` : text;
}

/**
 * The core handle the ledger lives on, from either caller shape (`{db}` ready handle, or `{dbModule}`
 * — the production module by default). `getDomainDb('core')` comes first, because that is the very
 * handle lib/api/fleet.js's reaper/door and lib/oneoff/ledger-instance.js build their ledger over:
 * one database, one answer ("is this attempt still live"). The program domain's resolver is the
 * fallback for a handle that routes programs but not domains (`oneoff_attempts` is a core table).
 */
function coreHandle(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.db && typeof opts.db.prepare === 'function') return opts.db;
  const dbModule = opts.dbModule && typeof opts.dbModule === 'object' ? opts.dbModule : defaultDbModule();
  if (dbModule && typeof dbModule.getDomainDb === 'function') {
    try {
      const handle = dbModule.getDomainDb('core');
      if (handle && typeof handle.prepare === 'function') return handle;
    } catch {
      // HANDLE: a db module that cannot answer for the core domain falls through to the program
      // resolver below, exactly as the program payload stamp already degrades.
      return resolveProgramDb({ dbModule });
    }
  }
  return resolveProgramDb({ dbModule });
}

/** The ledger for `options`'s handle, built once per handle (the fleet wiring's own pattern). */
function ledgerFor(options) {
  const handle = coreHandle(options);
  if (!handle) return null;
  const cached = _ledgerCache.get(handle);
  if (cached) return cached;
  const ledger = createOneOffLedger({ db: handle });
  _ledgerCache.set(handle, ledger);
  return ledger;
}

/**
 * Every attempt that is still "live" for the tree — the open rows (spawning/running/ending)
 * plus the terminal rows the reaper has NOT reaped yet. A `reaped` row is deliberately absent: that
 * is what makes a reaped attempt leave the tree on the next list.
 */
function readAttemptRows(ledger) {
  const rows = [];
  const seen = new Set();
  for (const row of [...ledger.open(), ...ledger.terminalUnreaped({ olderThanMs: 0 })]) {
    if (!row || typeof row !== 'object') continue;
    const id = stringOf(row.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push(row);
  }
  return rows;
}

/** The queue numbers for one repository, from the injected landing-probe reader (or null). */
function readQueueFacts(queueFacts, repoRoot) {
  if (typeof queueFacts !== 'function') return null;
  try {
    const read = queueFacts(repoRoot);
    return read && typeof read === 'object' ? read : null;
  } catch {
    // HANDLE: a probe read that refuses is "no queue numbers", never a lost sessions payload. The
    // children (and the running count) are still drawn -- "a machine with no landing root of
    // its own shows children only".
    return null;
  }
}

// --- the landing root's own queue numbers ---------
//
// "queue numbers come from the machine that owns the landing root ... with no new fork". The
// numbers behind the head label (`Merge queue · <target> · N running · N queued · red|green <test>`)
// are the landing root's OWN state, so they are read from the root's own files and NOTHING else: no
// git, no `land status --json` child, no second JSON reader.
//
// WHY HERE, NOT IN lib/landing/. The carrier of the numbers is the injected `queueFacts(repoRoot)`
// reader (see `readQueueFacts` above), and this module is what owns that contract. lib/landing/
// queue-read-models.js is inside the queue module's own require graph (`queue/init/01.js` builds it
// from `createReadModels`), so a production reader that calls `queue.listJobs` cannot live there
// without a require cycle.
//
// STALE-WHILE-REVALIDATE, ASYNC I/O ONLY. The sessions list is an ANNOUNCED path: this stamp
// runs on every `{type:'sessions'}` frame (~5 lists/second), and the `readdirSync` + `readFileSync`
// per job file was flagged by `bin/main-thread-lint.js` -- a ledger exemption is not the answer,
// because nothing here needs the numbers to be current to the second. So `queueFactsFor` answers from
// the cache and never touches the disk, and the read behind it (`refreshQueueFacts`) uses
// `fs.promises` on the same contract `listJobs` reads synchronously for the CLI.
//
// THE THREE PROPERTIES THAT MAKE IT SAFE ON THAT PATH:
//   1. One cache entry per root for QUEUE_FACTS_TTL_MS (5 s) in a bounded map (64 roots): one
//      directory listing per root per window, never one per row, never an unbounded cache.
//   2. ONE refresh in flight per root, so a 5-lists-per-second path cannot stampede the disk; a
//      refresh that fails is REPORTed once per root per minute and the value it had is kept.
//   3. A path that is not a landing root HERE answers `null` -- "we have not read this queue" -- which
//      is "a machine with no landing root of its own (a mirror) shows children only". A caller
//      must never turn that into a made-up `0 queued · green`.

/** The refresh budget for a service head's queue numbers: a read at most this old is answered from memory. */
const QUEUE_FACTS_TTL_MS = 5000;
/** The bounded per-process memo; keyed by landing root, oldest entry evicted first. */
const QUEUE_FACTS_CACHE_CAP = 64;
/** A failing refresh is REPORTed at most this often per root; the value it had is kept. */
const QUEUE_FACTS_REPORT_MS = 60000;
const MAIN_RED_DIRNAME = 'main-red';

const _queueFactsCache = new Map();
// root -> the one refresh Promise in flight for it (the per-root stampede guard).
const _queueFactsInflight = new Map();
// root -> ms of the last REPORT for a failed refresh.
const _queueFactsReportedAt = new Map();

/**
 * Bounded-map write: the oldest key is evicted first, and a key already present keeps its place.
 *
 * `cap` defaults to the queue-facts cache size; a caller that owns a different bound passes its own,
 * so no cache here can grow without a bound.
 */
function rememberBounded(map, key, value, cap = QUEUE_FACTS_CACHE_CAP) {
  if (!map.has(key) && map.size >= cap) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}

/**
 * The `.json` names in `dir`, sorted — `null` when `dir` is simply not here on this machine.
 *
 * A directory that does not exist (or is not a directory) is "this root has nothing to say" and
 * answers `null`, which is what a mirror and a repository that never landed anything both look like.
 * Every other failure — a permission this process does not have, a symlink loop — is rethrown, so the
 * refresh REPORTS it instead of drawing an empty queue as `0 queued · green`.
 */
async function jsonNamesOrNull(dir) {
  try {
    const names = await fs.promises.readdir(dir);
    return names.filter((name) => typeof name === 'string' && name.endsWith('.json')).sort();
  } catch (error) {
    // HANDLE: not-there is the answer a mirror wants; anything else is RETHROWn to the
    // refresh's REPORT below, so a real read failure is never silently drawn as an empty queue.
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

/**
 * One JSON record, or `null`. A torn, half-written or unreadable record is a missing fact, not a
 * throw: the numbers behind a head label are advisory, and one bad file must not blank the others.
 */
async function readJsonOrNull(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    /* expected: a job or main-red record this build cannot read contributes nothing, exactly as an
       absent one does -- the head keeps what the records it COULD read prove */
    return null;
  }
}

/** `refs/heads/main` -> `main`; anything that is not a full ref is returned as it stands. */
function branchOf(policySource) {
  const raw = stringOf(policySource).trim();
  return raw.startsWith('refs/heads/') ? raw.slice('refs/heads/'.length) : raw;
}

/**
 * Every job record in `<root>/jobs`, in name order — the order `listJobs` yields them in.
 *
 * This
 * is now the shared job snapshot (`lib/landing/job-snapshot.js#listJobsSnapshot`), not a private
 * watermark cache. The old per-file map (capped at 512 entries) thrashed against a large landing
 * store — a poor hit rate, so every 5 s refresh stat'd, read and `JSON.parse`d every file. The
 * snapshot holds ONE cache keyed by `(ino, mtimeMs, size)`, and its directory-mtime gate turns an
 * unchanged `jobs/` directory into a single `stat` (see `job-snapshot.js` for the racy guard).
 *
 * REQUIRED LAZILY so this module does not pull the landing graph into every `lib/oneoff` loader.
 *
 * MUTATION CONTRACT: the snapshot returns DEEP-FROZEN records inside a frozen array, and both are the
 * SAME object on every call. This reader's only caller in this module is `readQueueFactsFromRoot`
 * (below), which reads `job.policySource` and `job.state` and writes nothing, and `queueFactsFor`/
 * `refreshQueueFacts` hand out the aggregate it builds, never a job record. No caller mutates a job or
 * the array, so the freeze is safe (and turns any future in-place mutation into a loud failure).
 */
async function readQueueJobs(root) {
  return require('../landing/job-snapshot').listJobsSnapshot(root);
}

/** The oldest recorded red: the first `main-red/*.json` (name order) that names a test file. */
async function readQueueMainRed(root) {
  const names = await jsonNamesOrNull(path.join(root, MAIN_RED_DIRNAME));
  if (names === null) return null;
  for (const name of names) {
    const record = await readJsonOrNull(path.join(root, MAIN_RED_DIRNAME, name));
    const test = record && typeof record.file === 'string' ? record.file.trim() : '';
    if (test) return { test: test };
  }
  return null;
}

/**
 * The queue state of ONE landing root, from the root's own files. Never throws at a caller.
 *
 * @returns {{targetBranch: string, running: number, queued: number, red: {test: string}|null}|null}
 *   `null` when this machine has no landing root at that path — "we have not read this queue", which
 *   draws as children only, never a made-up zero.
 */
async function readQueueFactsFromRoot(root) {
  if (await jsonNamesOrNull(root) === null) return null;
  let running = 0;
  let queued = 0;
  let targetBranch = '';
  for (const job of await readQueueJobs(root)) {
    // The job record carries the target it was admitted under (`policySource`, `refs/heads/<branch>`);
    // the newest record wins, so a repository that moved its target names the new one.
    const branch = branchOf(job.policySource);
    if (branch) targetBranch = branch;
    if (queueRead.TERMINAL_STATES.includes(stringOf(job.state))) continue;
    if (job.state === 'in_progress') running += 1;
    else queued += 1;
  }
  return { targetBranch: targetBranch, running: running, queued: queued, red: await readQueueMainRed(root) };
}

/** REPORT a failed refresh at most once per root per minute: the head has kept its old value. */
function reportQueueFactsError(root, error, now) {
  const last = _queueFactsReportedAt.get(root);
  if (Number.isFinite(last) && now - last < QUEUE_FACTS_REPORT_MS) return;
  rememberBounded(_queueFactsReportedAt, root, now);
  // REPORT: the numbers are advisory and the caller has already been answered, so a warn line is the
  // whole signal. Deliberately no path here — the message must not name this machine's layout.
  console.warn(`[oneoff] queue-facts refresh failed: ${(error && error.message) || error}`);
}

/** The clock for the cache window and the REPORT rate limit (an injected clock wins; tests use it). */
function queueFactsNow(options) {
  const injected = Number(typeof options.now === 'function' ? options.now() : options.now);
  return Number.isFinite(injected) ? injected : Date.now();
}

/** The cache window for one read; an injected `ttlMs` never becomes a negative window. */
function queueFactsTtl(options) {
  return Number.isFinite(Number(options.ttlMs)) ? Math.max(0, Number(options.ttlMs)) : QUEUE_FACTS_TTL_MS;
}

/**
 * Start (or join) the one refresh in flight for `root`, and resolve to what it read: the fresh facts,
 * `null` for a path that is not a landing root here, or the value already cached when the read fails.
 */
function refreshQueueFactsNow(root, now) {
  const inflight = _queueFactsInflight.get(root);
  if (inflight) return inflight;
  const pending = readQueueFactsFromRoot(root).then((facts) => {
    // The window starts when the read STARTS, so a slow read cannot buy a longer window than the TTL.
    rememberBounded(_queueFactsCache, root, { at: now, facts: facts });
    return facts;
  }, (error) => {
    // REPORT: the read is unattended (nobody awaits it on the list path) and the previous value stays
    // in the cache, so a failing refresh leaves the head showing exactly what it last knew.
    reportQueueFactsError(root, error, now);
    const cached = _queueFactsCache.get(root);
    return cached ? cached.facts : null;
  }).finally(() => {
    // A settled refresh must leave the in-flight map, or this root would never refresh again.
    _queueFactsInflight.delete(root);
  });
  _queueFactsInflight.set(root, pending);
  return pending;
}

/**
 * The production `queueFacts` reader for the head label: SYNCHRONOUS, never touches the disk,
 * answers the value cached for `root` (or `null` when nothing has been read for it yet — the head then
 * shows children only, which `stampRow` already renders through `known: false`), and starts ONE
 * background refresh when that value is older than the TTL. It never forks: the refresh reads the
 * root's own `jobs/` and `main-red/` files with `fs.promises`.
 *
 * @param {string} repoRoot the landing root (`<git common dir>/landing`), as the ledger records it
 * @param {{now?:Function|number, ttlMs?:number, force?:boolean}} [options] an injected clock/window,
 *   or `force` to treat the cached value as stale for this read (the tests' hooks; production passes
 *   neither). Even `force` answers from the cache — this call never blocks on the disk.
 * @returns {{targetBranch: string, running: number, queued: number, red: {test: string}|null}|null}
 *   `null` when nothing has been read for that root yet, or when it is not a landing root here
 */
function queueFactsFor(repoRoot, options = {}) {
  const root = stringOf(repoRoot).trim();
  if (!root) return null;
  const opts = options && typeof options === 'object' ? options : {};
  const now = queueFactsNow(opts);
  const cached = _queueFactsCache.get(root);
  if (!cached || opts.force === true || now - cached.at >= queueFactsTtl(opts)) refreshQueueFactsNow(root, now);
  return cached ? cached.facts : null;
}

/**
 * Read `repoRoot` NOW and resolve to the result — the tests' handle on the refresh, and the one way a
 * caller that genuinely needs current numbers can wait for them. `null` for a path with no landing
 * root here (the mirror); the value it had if the read fails.
 *
 * @param {string} repoRoot the landing root
 * @param {{now?:Function|number, ttlMs?:number}} [options] an injected clock/window, as above
 * @returns {Promise<{targetBranch: string, running: number, queued: number, red: {test: string}|null}|null>}
 */
function refreshQueueFacts(repoRoot, options = {}) {
  const root = stringOf(repoRoot).trim();
  if (!root) return Promise.resolve(null);
  const opts = options && typeof options === 'object' ? options : {};
  return refreshQueueFactsNow(root, queueFactsNow(opts));
}

/**
 * The one stamp for ONE local row, given its attempt row and the queue numbers for its repository.
 * Both keys are always written together, so the client can render a child from `oneoff` alone.
 *
 * `reaped: true` is the same stamp over an attempt the reaper has already
 * closed — the head names the service and its target, the counts are all zero, and NO `oneoff` facts
 * are written (the child label describes live work; a closed attempt has none, so `state`/`progressAt`
 * would be a lie on the row). Used by `oneoffReapedParentFor` alone; the live path passes no flag.
 */
function stampRow(row, { kind, key, attempt, repoRoot }, { queue = null, running = 0, reaped = false } = {}) {
  const red = queue ? queue.red : null;
  // The two spellings: the merge queue names its TARGET BRANCH, fleet sync names its REPOSITORY.
  const repoKey = repoKeyOf(repoRoot);
  const target = kind === 'fleet_sync'
    ? repoKey
    : ((queue && queue.targetBranch) || stringOf(attempt.base_ref) || repoKey);
  const numbers = {
    known: Boolean(queue),
    reaped: reaped === true,
    target: target,
    running: queue && Number.isFinite(Number(queue.running)) ? Number(queue.running) : running,
    queued: queue && Number.isFinite(Number(queue.queued)) ? Number(queue.queued) : 0,
    red: Boolean(red),
    redTest: red && typeof red === 'object' ? red.test : '',
  };
  const state = oneoffStateOf(attempt);
  row.parentService = {
    kind: kind,
    key: key,
    label: serviceHeadLabel(kind, numbers),
    machineLocal: true,
    target: stringOf(numbers.target),
    counts: {
      running: numbers.running,
      queued: numbers.queued,
      red: numbers.red === true,
      redTest: stringOf(numbers.redTest),
    },
  };
  if (reaped === true) return row;
  row.oneoff = {
    workLabel: stringOf(attempt.work_label),
    state: state.state,
    rung: state.rung,
    progressAt: Number(attempt.progress_at) || 0,
  };
  return row;
}

/**
 * The stamp for a whole list. ONE cached ledger read per TTL window (never one per row); remote
 * rows are left exactly as they arrived. MUST NOT THROW: a failure here is reported (through the
 * caller's `options.onError`, else nowhere) and skipped, so the sessions payload is never lost.
 *
 * @param {object[]} rows session payload rows (mutated in place)
 * @param {{ledger?:object, queueFacts?:Function, db?:object, dbModule?:object, ttlMs?:number,
 *          force?:boolean, now?:() => number, onError?:Function}} [options]
 * @returns {object[]} the same array
 */
function oneoffParentFor(rows, options = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const opts = options && typeof options === 'object' ? options : {};
  try {
    const facts = oneoffFacts(opts);
    if (!facts.rows.length) return rows;
    const queueFacts = typeof opts.queueFacts === 'function' ? opts.queueFacts : null;
    // Pass 1: which local row belongs to which service, and how many rows share each key (the child
    // count a head with no landing probe still reports as "N running").
    const pending = new Map();
    const countsByKey = new Map();
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const machine = row.machine == null ? '' : stringOf(row.machine).trim();
      if (machine) continue; // A remote row keeps the stamp it arrived with
      const sessionId = rowSessionId(row);
      const attempt = sessionId ? facts.bySession.get(sessionId) : null;
      if (!attempt) continue;
      const kind = serviceKindOf(attempt);
      const repoRoot = stringOf(attempt.landing_root) || stringOf(attempt.repo_root);
      const repoKey = repoKeyOf(repoRoot);
      if (!kind || !repoKey) continue;
      const key = `${kind}:${repoKey}`;
      pending.set(row, { kind: kind, key: key, attempt: attempt, repoRoot: repoRoot });
      const bucket = countsByKey.get(key) || { running: 0 };
      bucket.running += 1;
      countsByKey.set(key, bucket);
    }
    // Pass 2: stamp — one queue read per distinct repository, not per row.
    const queueByRepo = new Map();
    for (const [row, stamp] of pending) {
      if (!queueByRepo.has(stamp.repoRoot)) queueByRepo.set(stamp.repoRoot, readQueueFacts(queueFacts, stamp.repoRoot));
      const bucket = countsByKey.get(stamp.key) || { running: 0 };
      stampRow(row, stamp, { queue: queueByRepo.get(stamp.repoRoot), running: bucket.running });
    }
  } catch (error) {
    // REPORT: the caller may watch (`onError`); a thrown annotation step would take the whole
    // sessions payload with it, which this catch explicitly guards against.
    if (typeof opts.onError === 'function') {
      try { opts.onError(error); } catch { /* expected: an error sink that itself throws is not our problem */ }
    }
  }
  return rows;
}

// ── The REAPED attempt's Recent stamp ──
//
// WHY THIS IS A SECOND PASS AND NOT PART OF `oneoffParentFor`. Non-reaping is the property the live
// stamp exists to keep: a reaped attempt LEAVES the Active tree on the next list, so `oneoffParentFor`
// reads the un-reaped rows only and must keep doing so. The Recent list wants the opposite reading of
// the same ledger — a closed attempt is exactly what belongs there — so the Recent call site
// (server/parts/17-schedule-recent.js `_mapRecentSessionRows`) runs this pass beside it.
//
// HOW A RECENT ROW IS RECOGNISED AS A REAPED ONE-OFF ATTEMPT (answered here):
//   * the Recent row's session id (`row.sessionId`, lib/recent-catalog-query.js:298 `sessionId: row.id`)
//   * is looked up in the ONE ledger record keyed by it — `oneoff_attempts.ctm_session_id`, UNIQUE
//     (lib/migrations/v71-oneoff-attempts.js), read here as one indexed `ledger.open({states:['reaped']})`
//     for the whole list (`oneoff_attempts_state`, same migration), never a `bySession()` per row —
//   * and the state must be `reaped`: `ledger.markReaped` (lib/oneoff/ledger.js:348) is the only writer
//     of it, i.e. the reaper has closed the session and released its resources. A terminal-but-unreaped
//     attempt is deliberately NOT stamped here either: it is still on the live list.
// Nothing is written to session_group_members: membership stays derived from the ledger, as in Active.
//
// The same three properties as the live pass hold: ONE ledger read per TTL window per handle, no
// machine identity in the label, and it NEVER throws at the caller.

/** The terminal-of-the-ledger state: the reaper has closed the session and released its resources. */
const ONEOFF_REAPED_STATE = 'reaped';

/** The reaped rows of one ledger: one indexed read, whatever the list length. */
function readReapedRows(ledger) {
  const rows = ledger.open({ states: [ONEOFF_REAPED_STATE] });
  return Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : [];
}

/**
 * The cached reaped rows for one list: `{at, rows, bySession}` — `bySession` is ctm_session_id -> row.
 * `options.force` re-reads; `options.ttlMs` overrides the window; `options.now` drives the clock.
 */
function reapedAttemptFacts(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const ledger = opts.ledger || ledgerFor(opts);
  if (!ledger) return { at: 0, rows: [], bySession: new Map() };
  const now = typeof opts.now === 'function' ? Number(opts.now()) || Date.now() : Date.now();
  const cached = _reapedCache.get(ledger);
  const ttl = Number.isFinite(Number(opts.ttlMs)) ? Math.max(0, Number(opts.ttlMs)) : ONEOFF_FACTS_TTL_MS;
  if (opts.force !== true && cached && now - cached.at < ttl) return cached;
  const rows = readReapedRows(ledger);
  const bySession = new Map();
  for (const row of rows) {
    const sessionId = stringOf(row.ctm_session_id).trim();
    if (sessionId) bySession.set(sessionId, row);
  }
  const entry = { at: now, rows: rows, bySession: bySession };
  _reapedCache.set(ledger, entry);
  return entry;
}

/**
 * The service stamp for a list that includes REAPED attempts — the
 * Recent list. Every local row whose session is a reaped one-off attempt gets the SAME `parentService`
 * shape the live pass writes (`{kind, key, label, machineLocal, target, counts}`), with the head label
 * spelling the service and its target alone ("Merge queue · main" / "Fleet sync · acme"), so the client
 * groups it under a `kind:'system'` head instead of drawing it as a loose row.
 *
 * A row that already carries a `parentService` (the live stamp, or a row another machine stamped) is
 * left exactly as it arrived — the hub never re-stamps another box's row, and a live row's own
 * head numbers are newer than a closed attempt's zeroes.
 *
 * MUST NOT THROW: a failure is REPORTed through `options.onError` (else nowhere) and skipped, so a
 * sessions payload is never lost to this annotation step.
 *
 * @param {object[]} rows session payload rows (mutated in place)
 * @param {{ledger?:object, db?:object, dbModule?:object, ttlMs?:number, force?:boolean,
 *          now?:() => number, onError?:Function}} [options]
 * @returns {object[]} the same array
 */
function oneoffReapedParentFor(rows, options = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const opts = options && typeof options === 'object' ? options : {};
  try {
    const facts = reapedAttemptFacts(opts);
    if (!facts.rows.length) return rows;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (row.parentService) continue; // already stamped (live, or another machine's row): never overwritten
      const machine = row.machine == null ? '' : stringOf(row.machine).trim();
      if (machine) continue; // A remote row keeps the stamp it arrived with
      const sessionId = rowSessionId(row);
      const attempt = sessionId ? facts.bySession.get(sessionId) : null;
      if (!attempt) continue;
      const kind = serviceKindOf(attempt);
      const repoRoot = stringOf(attempt.landing_root) || stringOf(attempt.repo_root);
      const repoKey = repoKeyOf(repoRoot);
      if (!kind || !repoKey) continue; // nothing this module can place: no key, no head
      stampRow(row, { kind: kind, key: `${kind}:${repoKey}`, attempt: attempt, repoRoot: repoRoot },
        { queue: null, running: 0, reaped: true });
    }
  } catch (error) {
    // REPORT: as in `oneoffParentFor` — a thrown annotation step would take the whole Recent payload
    // with it, and a missing head is a cosmetic loss beside that.
    if (typeof opts.onError === 'function') {
      try { opts.onError(error); } catch { /* expected: an error sink that itself throws is not our problem */ }
    }
  }
  return rows;
}

/** The row's session id, across the payload shapes (the same readers the program stamp uses). */
function rowSessionId(row) {
  const raw = row.sessionId != null ? row.sessionId
    : row.id != null ? row.id
      : row.ctmSessionId != null ? row.ctmSessionId
        : row.ctm_session_id;
  return stringOf(raw).trim();
}

/**
 * The cached facts for one list: `{at, rows, bySession}`. `bySession` is ctm_session_id -> attempt row.
 * `options.force` re-reads; `options.ttlMs` overrides the window; `options.now` drives the clock.
 */
function oneoffFacts(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const ledger = opts.ledger || ledgerFor(opts);
  if (!ledger) return { at: 0, rows: [], bySession: new Map() };
  const now = typeof opts.now === 'function' ? Number(opts.now()) || Date.now() : Date.now();
  const cached = _factsCache.get(ledger);
  const ttl = Number.isFinite(Number(opts.ttlMs)) ? Math.max(0, Number(opts.ttlMs)) : ONEOFF_FACTS_TTL_MS;
  if (opts.force !== true && cached && now - cached.at < ttl) return cached;
  const rows = readAttemptRows(ledger);
  const bySession = new Map();
  for (const row of rows) {
    const sessionId = stringOf(row.ctm_session_id).trim();
    if (sessionId) bySession.set(sessionId, row);
  }
  const entry = { at: now, rows: rows, bySession: bySession };
  _factsCache.set(ledger, entry);
  return entry;
}

/** Drop the cached row-sets for `options`'s ledger (the write path calls this after a ledger write). */
function invalidateOneoffFacts(options = {}) {
  try {
    const ledger = options.ledger || ledgerFor(options);
    if (ledger) {
      _factsCache.delete(ledger);
      _reapedCache.delete(ledger); // The reaped row-set goes stale on the same write
    }
  } catch {
    // expected: nothing cached for an unanswerable handle; the next read rebuilds
  }
}

module.exports = {
  ONEOFF_FACTS_TTL_MS,
  QUEUE_FACTS_TTL_MS,
  ONEOFF_STATES,
  ONEOFF_REAPED_STATE,
  SERVICE_KIND_BY_FAMILY,
  SERVICE_LABEL,
  repoKeyOf,
  serviceKindOf,
  oneoffStateOf,
  serviceHeadLabel,
  queueFactsFor,
  refreshQueueFacts,
  readQueueJobs,
  oneoffParentFor,
  oneoffReapedParentFor,
  oneoffFacts,
  reapedAttemptFacts,
  invalidateOneoffFacts,
  rowSessionId,
};
