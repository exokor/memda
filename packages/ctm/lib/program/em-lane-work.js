'use strict';

// The soft,
// never-refusing signal that a program EM session is doing LANE-SIZED work in its own session.
//
// The rule is the whole point — an EM may be an implementer, but it is strongly discouraged —
// so nothing here refuses, changes a status code, or alters any other field of a response.
// Two call sites bump one counter per EM session id:
//
//   * the delegate 201 (lib/api/sessions/parts/01-functions.js#handleDelegateSession), kind
//     'delegation', for an EM caller whose worker profile is not 'review';
//   * a SUCCESSFUL landing submit (lib/api/landing.js#handleLandingSubmit), kind 'landing', for the
//     submitting session.
//
// Each response then gains exactly one field, `em_lane_work: { notice, delegations, landings, item,
// handover }`, and only when the resolved caller is a program EM. lib/program/board.js reads the same counter for the
// program's EM (`em_lane_work: { delegations, landings, last_at } | null`), so the owner sees the
// drift on the board while the EM sees it in its own tool result.
//
// In-memory by design, exactly like lib/lead-work-tracker.js (which the meter reads back): the
// question this answers is "is the EM drifting NOW", and a process-local bounded Map is the right
// weight for it — a durable row per bump would buy nothing the board can use, and the decision table
// records the trade (counts reset on restart). The durable half of the audit trail is the ONE
// session diagnostic written at each bump, and only when the caller injects a recorder.
//
// The role read is lib/program/membership.js#programContextFor — the same one the delegate route's
// route_reason rule already asks — so "is this session a program EM" has ONE answer on every path.
//
// The notice is
// now ITEM-AWARE. A caller that knows which item the act happened in (the delegate's worker cwd, the
// landing job's checkout) passes `item = { key, cwd }`; the full sentence then fires once per
// (EM, item.key, UTC day) and later acts on the same item get a short, item-naming form. When the
// item is a LINKED git worktree other than the EM's own cwd the field also carries a ready
// `handover` (the exact memda_program_lane_create arguments), so taking the advice is one copy.
// Nothing about the never-refusing rule changes: every read is best-effort, every failure answers
// null, and no status code or other response field is ever touched.
//
// The module also carries the HONEST EDIT METER the owner
// ruled on — `noteEmEdit`/`emEditsTodayFor` (per EM, per UTC day) fed from the PostToolUse
// classification, plus `rehydrateEmLaneWork(rows)`, which replays today's diagnostic rows into the
// counters after a restart. It is the same never-refusing shape: every read best-effort, every
// failure answers null/false, and a caller's response is never changed by it.
//
// That durability is now WIRED. `_record` writes through
// the caller's `recordSessionDiagnostic` when it has one and through the production db module's own
// `addSessionDiagnostic(sessionId, event, details)` when it has not, so every bump leaves an
// `em-lane-work` row; and the FIRST read of an EM id in a process (`emLaneWorkFor` /
// `emEditsTodayFor`) asks the db module's `listSessionDiagnostics(sessionId, limit)` for that
// session's rows, filters them to the ones a PREVIOUS process wrote today, and replays them — so a
// CTM restart no longer zeroes the board's counts. Both halves are best-effort and never throw: a
// reader or writer that is missing, throws, or rejects leaves the counts exactly as they are and
// REPORTs one bounded reason line.

const path = require('node:path');
const fsp = require('node:fs').promises;

const { programContextFor } = require('./membership');

// Async, time-bounded git. main-thread-lint forbids a SYNC spawn in lib/** and a bare `execFile(`
// call site; keeping the promisified reference in a variable, exactly as
// lib/program/batch-integrate.js#runProcess does, is the shape that passes it.
const execFileAsync = require('node:util').promisify(require('node:child_process').execFile);

/** Bounded so a long-lived CTM process cannot leak one entry per EM it has ever seen (lead-work-tracker's bound). */
const MAX_EM_SESSIONS = 512;

/** The same bound for the per-(EM, item, UTC day) act counts: one entry per item an EM touched today. */
const MAX_ITEM_KEYS = 2048;

/** Every git read on the request path is bounded ("never sync in a request path"). */
const GIT_TIMEOUT_MS = 3000;

/** The ONE diagnostic event name every bump writes and the lazy replay reads back. */
const EM_LANE_WORK_EVENT = 'em-lane-work';

/** The row cap the lazy replay asks the diagnostics read for — `listSessionDiagnostics`'s own max. */
const REHYDRATE_READ_LIMIT = 500;

// The "no double counting" rule: `session_diagnostics.created_at` is sqlite `datetime('now')`,
// so its resolution is ONE SECOND. A row whose second is not strictly BEFORE this module's load
// second was written by THIS process — its bump was already counted live — so the lazy replay skips
// it and only a previous process's rows come back. (`Math.floor` is the resolution, not slack.)
const PRE_RESTART_CUTOFF_MS = Math.floor(Date.now() / 1000) * 1000;

/** The one sentence, verbatim. Never prefixed, suffixed or re-wrapped by a caller. */
const EM_LANE_WORK_NOTICE = 'This session is a program EM. Lane-sized work (several work packages, commits, landings) belongs in a lane: memda_program_lane_create, with the owner\'s words in the brief. Doing it here is allowed but discouraged; say so to the owner in one line.';

/** The FULL sentence is the notice above with exactly one sentence appended. */
const EM_LANE_WORK_HANDOVER_SENTENCE = ' To hand over what you started, call memda_program_lane_create with the handover args.';

/** The lane slug rule lib/program/lane-create.js#SLUG_RE enforces; a handover slug must satisfy it. */
const LANE_SLUG_RE = /^[a-z][a-z0-9-]{1,23}$/;

/** emSessionId -> { delegations, landings, lastAtMs } */
const counters = new Map();

/** `<emSessionId>\0<utcDay>\0<item.key>` -> acts today (LRU-bounded exactly like `counters`). */
const itemCounts = new Map();

// The honest edit
// meter. `<emSessionId>\0<utcDay>` -> edits today, LRU-bounded like the two maps above. Keying on the
// UTC day is the whole rollover rule: a new day is a new key, so yesterday's count is never read
// again and never needs clearing.
const editCounts = new Map();

// The two once-per-id guards the replay path needs, both LRU-bounded exactly like
// `counters`. `rehydratedIds` is `rehydrateEmLaneWork`'s — an id whose rows have been replayed is
// never replayed again in this process, so a lazy caller that runs on every board read cannot double
// count. `rehydrateAttempted` is the LAZY read's — an id the diagnostics store has been asked about,
// marked BEFORE the read so a reader that throws (or a slow async one) is still asked exactly once.
// They are separate maps because the lazy read must not make the public replay a no-op for the id it
// is about to replay.
const rehydratedIds = new Map();
const rehydrateAttempted = new Map();

// The failure reasons already REPORTed, so one dead handle cannot turn a per-bump fallback write into
// a log storm. The keys are built from a fixed operation list and a fixed-shape reason code.
const reportedFailures = new Set();

const _key = (sessionId) => (typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId));

/** Insert/re-insert so Map iteration order is least-recently-used first, then evict the oldest. */
function _touch(id, entry) {
  counters.delete(id);
  counters.set(id, entry);
  while (counters.size > MAX_EM_SESSIONS) {
    const oldest = counters.keys().next().value;
    if (oldest === undefined) break;
    counters.delete(oldest);
  }
  return entry;
}

/** The read shape both the response field and the board use: counts plus the last bump as an ISO string. */
function _view(entry) {
  return {
    delegations: entry.delegations,
    landings: entry.landings,
    last_at: new Date(entry.lastAtMs).toISOString(),
  };
}

/** The UTC day `at` falls in — the rollover unit (a new day fires the FULL sentence again). */
function _utcDay(at) {
  return new Date(at).toISOString().slice(0, 10);
}

/** The injectable clock: `deps.nowMs` as a number or a function, else Date.now(). */
function _nowMs(deps) {
  try {
    const raw = deps && deps.nowMs;
    const value = typeof raw === 'function' ? raw() : raw;
    return Number.isFinite(value) ? Number(value) : Date.now();
  } catch {
    /* expected: a clock that throws is no clock -- the real one answers */
    return Date.now();
  }
}

/** LRU-insert into a bounded Map and evict the oldest — the same discipline `counters` uses. */
function _boundedSet(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  return value;
}

/**
 * The REPORT half — a diagnostic read or write that failed is reported ONCE per
 * (operation, reason) with a bounded reason CODE. Never the error message: it can quote a session id,
 * a path or a db name, and this module exists to stay quiet about everything but its own counts.
 */
function _reportFailure(operation, error) {
  const detail = error && typeof error.code === 'string' ? error.code : '';
  const reason = /^[A-Za-z0-9_-]{1,40}$/.test(detail) ? detail : 'failed';
  const key = `${operation}:${reason}`;
  if (reportedFailures.has(key)) return;
  reportedFailures.add(key);
  console.error(`[em-lane-work] diagnostic ${operation} failed (reason=${reason})`);
}

/** ONE act on (EM, item.key) today: the count AFTER this bump (1 = the FULL sentence's turn). */
function _bumpItem(id, day, itemKey) {
  const key = `${id}\u0000${day}\u0000${itemKey}`;
  return _boundedSet(itemCounts, key, (itemCounts.get(key) || 0) + 1, MAX_ITEM_KEYS);
}

/** The slug: basename(cwd) lowercased, non-[a-z0-9-] collapsed to '-', letter-first, ≤24 chars. */
function laneSlugFromPath(cwd) {
  const base = typeof cwd === 'string' ? path.basename(cwd) : '';
  let slug = base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(slug)) slug = `w-${slug}`;
  slug = slug.slice(0, 24).replace(/-+$/, '');
  // The lane rule needs at least two characters: a one-character basename is padded, never invalid.
  if (!LANE_SLUG_RE.test(slug)) slug = /^[a-z]/.test(slug) ? `${slug}-1`.slice(0, 24) : 'w-lane';
  return slug;
}

/** The git runner: the injected one (tests) or a promisified, 3 s-bounded execFile. */
function _gitRunner(deps) {
  if (deps && typeof deps.git === 'function') return deps.git;
  return async (args, cwd) => {
    const result = await execFileAsync('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 1 << 20 });
    // lib/hermetic-agent-child-process-preload.js drops `util.promisify.custom`, so the promise
    // resolves with a bare stdout STRING in the suite and `{stdout}` in production — normalize both
    // (the hazard lib/program/batch-integrate.js#runProcess documents).
    if (result && typeof result === 'object') return String(result.stdout == null ? '' : result.stdout);
    return String(result == null ? '' : result);
  };
}

/** The injected realpath (tests) or fs.promises.realpath, both answering the raw path on any error. */
function _realpathFn(deps) {
  if (deps && typeof deps.realpath === 'function') return deps.realpath;
  return (p) => fsp.realpath(p);
}

async function _realpathOr(realpath, p) {
  try {
    const resolved = await realpath(p);
    return typeof resolved === 'string' && resolved ? resolved : String(p);
  } catch {
    /* expected: a path that does not resolve (a test fixture, a removed checkout) keeps its raw form */
    return String(p);
  }
}

/** ONE bounded git read's stdout, trimmed; null when the command failed or printed nothing. */
async function _gitOut(git, args, cwd) {
  const out = await git(args, cwd);
  const text = typeof out === 'string' ? out : String((out && out.stdout) || '');
  const trimmed = text.trim();
  return trimmed || null;
}

/** The EM session's OWN cwd, read through whatever reader the caller's deps carry; null if unknowable. */
async function _emSessionCwd(id, deps) {
  try {
    const read = deps && (typeof deps.getSession === 'function' ? deps.getSession
      : (typeof deps.sessionById === 'function' ? deps.sessionById : null));
    if (!read) return null;
    const session = await read(id);
    if (!session || typeof session !== 'object') return null;
    const dir = deps && typeof deps.worktreePathForSession === 'function' ? deps.worktreePathForSession(session) : null;
    const raw = typeof dir === 'string' && dir ? dir
      : (typeof session.cwd === 'string' && session.cwd ? session.cwd : session.worktree_path);
    return typeof raw === 'string' && raw ? raw : null;
  } catch {
    /* expected: an unreadable session is "the EM's cwd is unknown", which only skips ONE comparison */
    return null;
  }
}

/** Is a merge in progress in `cwd`? MERGE_HEAD's path is asked of git (never guessed at). */
async function _mergeInProgress(git, cwd) {
  try {
    const rel = await _gitOut(git, ['rev-parse', '--git-path', 'MERGE_HEAD'], cwd);
    if (!rel) return false;
    await fsp.access(path.resolve(cwd, rel));
    return true;
  } catch {
    /* expected: "no MERGE_HEAD" and "git could not be asked" are both simply 'not merging' */
    return false;
  }
}

/**
 * The `handover`: the ready memda_program_lane_create arguments, or null when there is nothing to
 * hand over. Non-null ONLY for an item.cwd that is a LINKED git worktree (its --git-dir differs from
 * --git-common-dir) that is not the EM's own checkout. Every read is best-effort and bounded; any
 * failure — a missing repo, a git that is absent, a slow command — answers null. Never throws.
 */
async function _handoverFor(item, id, deps) {
  try {
    const cwd = item && typeof item.cwd === 'string' && item.cwd ? item.cwd : null;
    if (!cwd) return null;
    const git = _gitRunner(deps);
    const realpath = _realpathFn(deps);
    const gitDirRaw = await _gitOut(git, ['rev-parse', '--git-dir'], cwd);
    const commonDirRaw = await _gitOut(git, ['rev-parse', '--git-common-dir'], cwd);
    if (!gitDirRaw || !commonDirRaw) return null;
    // A linked worktree's private git dir lives UNDER the common dir; equal means the main checkout
    // (or a plain repository), which is exactly the case no handover is offered for.
    if (path.resolve(cwd, gitDirRaw) === path.resolve(cwd, commonDirRaw)) return null;
    const realCwd = await _realpathOr(realpath, cwd);
    const emCwd = await _emSessionCwd(id, deps);
    if (emCwd && (await _realpathOr(realpath, emCwd)) === realCwd) return null;
    const branch = await _gitOut(git, ['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
    return {
      tool: 'memda_program_lane_create',
      args: {
        // The main worktree: --git-common-dir is `<main>/.git`, so its dirname is the repo root.
        repo_root: path.dirname(path.resolve(cwd, commonDirRaw)),
        adopt: { worktree: realCwd },
        slug: laneSlugFromPath(realCwd),
      },
      merge_in_progress: await _mergeInProgress(git, cwd),
      branch: branch || null,
    };
  } catch {
    /* expected: a handover is a convenience -- anything unreadable about it costs the EM nothing */
    return null;
  }
}

/**
 * Record ONE lane-sized act by an EM session.
 * @param {string} emSessionId the EM's CTM session id
 * @param {'delegation'|'landing'} kind which act this was (an unknown kind still moves `last_at`)
 * @param {number} [nowMs] injectable clock (defaults to Date.now())
 * @returns {{delegations:number, landings:number, last_at:string}} the EM's counts AFTER this bump
 */
function noteEmLaneWork(emSessionId, kind, nowMs = Date.now()) {
  const id = _key(emSessionId);
  const at = Number.isFinite(nowMs) ? nowMs : Date.now();
  // No session id, nothing to key: answer the read shape without inventing an entry (the callers
  // only reach this with a resolved id, so this is a defensive floor, not a path).
  if (!id) return { delegations: 0, landings: 0, last_at: new Date(at).toISOString() };
  let entry = counters.get(id);
  if (!entry) entry = { delegations: 0, landings: 0, lastAtMs: at };
  if (kind === 'delegation') entry.delegations += 1;
  else if (kind === 'landing') entry.landings += 1;
  entry.lastAtMs = at;
  return _view(_touch(id, entry));
}

/**
 * The counter for ONE EM session, or null when that session has done no lane work here.
 *
 * The FIRST read of an id in this process also lazily replays that id's pre-restart rows
 * (see `_rehydrateForId`), which is what makes the board's counts survive a CTM restart.
 *
 * @param {string} emSessionId
 * @param {{dbModule?:object, nowMs?:number|Function}} [deps] the diagnostics db module to replay
 *   through (tests); a caller that names none reads the process's own module
 * @returns {null | {delegations:number, landings:number, last_at:string}}
 */
function emLaneWorkFor(emSessionId, deps = {}) {
  const id = _key(emSessionId);
  if (!id) return null;
  _rehydrateForId(id, _nowMs(deps), deps);
  const entry = counters.get(id);
  return entry ? _view(entry) : null;
}

/** One bounded Map key for (EM, UTC day) — the edit meter's unit is "edits TODAY by this EM". */
function _editKey(id, at) {
  return `${id}\u0000${_utcDay(at)}`;
}

/**
 * Record ONE edit-class act by an EM session, counted per (EM, UTC day). A new UTC
 * day is a new key, which IS the reset; no clock polling, no sweep.
 *
 * The durable half is the SAME audit row every other bump writes (`_record`, kind 'em-lane-work'),
 * now with payload `{ kind: 'edit' }` — and only when the caller injected a recorder. The row is
 * what `rehydrateEmLaneWork` replays after a restart.
 *
 * @param {string} emSessionId the EM's CTM session id
 * @param {number} [nowMs] injectable clock (defaults to Date.now())
 * @param {{recordSessionDiagnostic?:Function}} [deps] the row writer, if the caller has one
 * @returns {number} the EM's edit count TODAY after this bump (0 when there is no session id)
 */
function noteEmEdit(emSessionId, nowMs = Date.now(), deps = {}) {
  const id = _key(emSessionId);
  const at = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (!id) return 0;
  const count = _boundedSet(editCounts, _editKey(id, at), (editCounts.get(_editKey(id, at)) || 0) + 1, MAX_ITEM_KEYS);
  _record(deps, id, 'edit');
  return count;
}

/**
 * The EM's edit-class count for the UTC day `nowMs` falls in, or null when it has none.
 * `null` (never 0) is the same "nothing happened" floor `em_lane_work` uses — the board can tell
 * "no edits recorded" from "unknown".
 *
 * @param {string} emSessionId
 * @param {number} [nowMs]
 * @param {{dbModule?:object}} [deps] the diagnostics db module to replay through
 * @returns {number|null}
 */
function emEditsTodayFor(emSessionId, nowMs = Date.now(), deps = {}) {
  const id = _key(emSessionId);
  if (!id) return null;
  const at = Number.isFinite(nowMs) ? nowMs : Date.now();
  _rehydrateForId(id, at, deps);
  const count = editCounts.get(_editKey(id, at));
  return typeof count === 'number' && count > 0 ? count : null;
}

/**
 * The PostToolUse meter. An `edit`-class tool call by a PROGRAM EM session counts
 * one edit. Cheap by construction — the class is checked FIRST, so the program read (the same
 * `programContextFor` `emLaneWorkField` uses) happens only for an edit-class call. A TL, a plain
 * lead, a non-program session and an unreadable program table all move no count.
 *
 * NEVER throws and never refuses: every failure answers false and changes nothing else.
 *
 * @param {string} ctmSessionId the session whose PostToolUse fired
 * @param {string} workClass the classifier's class for that call
 * @param {object} [deps] `programContextFor`, `recordSessionDiagnostic`, `db`/`dbModule`, `nowMs`
 * @returns {boolean} true when a count was recorded
 */
function noteEmEditForToolCall(ctmSessionId, workClass, deps = {}) {
  try {
    if (String(workClass === undefined || workClass === null ? '' : workClass) !== 'edit') return false;
    const id = _key(ctmSessionId);
    if (!id) return false;
    const context = _contextFor(id, deps);
    if (!context || context.role !== 'em') return false;
    noteEmEdit(id, _nowMs(deps), deps);
    return true;
  } catch {
    /* expected: the meter is advisory -- a program read that throws counts nothing and blocks nothing */
    return false;
  }
}

/**
 * sqlite's `datetime('now')` text — `YYYY-MM-DD HH:MM:SS` (or with `.mmm`), UTC, NO zone designator.
 * `session_diagnostics.created_at` holds exactly this form (db/parts/07-apply-sync.js's DDL).
 */
const SQLITE_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;

/**
 * The epoch-ms `at` of a diagnostic row: `at` (number or ISO string), else `created_at`.
 *
 * The stored form is sqlite's bare UTC text, and `Date.parse` reads `YYYY-MM-DD HH:MM:SS` as
 * LOCAL time — which would shift a row's UTC day (and so whether it is replayed at all) by the
 * host's offset. The sqlite form is therefore read as UTC; anything carrying a zone (`Z` or an
 * offset) and every number keeps the reading it had.
 */
function _rowAtMs(row) {
  const raw = row && row.at !== undefined ? row.at : row && row.created_at;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  const sqlite = SQLITE_UTC_RE.exec(text);
  if (sqlite) {
    const ms = Date.UTC(
      +sqlite[1], +sqlite[2] - 1, +sqlite[3], +sqlite[4], +sqlite[5], +sqlite[6], +(sqlite[7] || 0),
    );
    return Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Replay TODAY's (UTC) `em-lane-work` diagnostic rows into the in-memory counters
 * after a restart, so a delegate/landing/edit count the process had before a CTM restart comes back.
 *
 * A row is `{ session_id, payload: { kind, item_key? }, at }`. Only today's rows are replayed (a
 * yesterday row is ignored — the counters are today's, exactly like a live bump). IDEMPOTENT: an id
 * whose rows this process has already replayed is skipped wholesale on a later call, so a lazy caller
 * that runs on every board read cannot double count — but every row of a FRESH id in one call is
 * replayed, one bump per row, because that is how the live path counted them. (The guard is
 * per id, not per process, which is what lets the lazy read replay one id at a time.)
 *
 * @param {Array<{session_id:string, payload:{kind:string, item_key?:string}, at:number|string}>} rows
 * @param {number} [nowMs]
 * @returns {number} the number of rows replayed (0 for an id already replayed, or no today rows)
 */
function rehydrateEmLaneWork(rows, nowMs = Date.now()) {
  const at = Number.isFinite(nowMs) ? nowMs : Date.now();
  const today = _utcDay(at);
  const list = Array.isArray(rows) ? rows : [];
  // The ids this call owns. Marking happens AFTER the loop so every row of a fresh id is replayed;
  // `rehydratedIds.has(id)` therefore only ever answers "an EARLIER call replayed this one".
  const fresh = new Set();
  let replayed = 0;
  for (const row of list) {
    try {
      const id = _key(row && row.session_id);
      if (!id || rehydratedIds.has(id)) continue;
      fresh.add(id);
      const rowMs = _rowAtMs(row);
      if (rowMs === null || _utcDay(rowMs) !== today) continue;
      const kind = String((row && row.payload && row.payload.kind) || '');
      if (kind === 'delegation' || kind === 'landing') {
        const entry = counters.get(id) || { delegations: 0, landings: 0, lastAtMs: rowMs };
        if (kind === 'delegation') entry.delegations += 1;
        else entry.landings += 1;
        if (Number.isFinite(entry.lastAtMs)) entry.lastAtMs = Math.max(entry.lastAtMs, rowMs);
        else entry.lastAtMs = rowMs;
        _touch(id, entry);
      } else if (kind === 'edit') {
        _boundedSet(editCounts, _editKey(id, rowMs), (editCounts.get(_editKey(id, rowMs)) || 0) + 1, MAX_ITEM_KEYS);
      } else {
        continue;
      }
      replayed += 1;
    } catch {
      /* expected: one unreadable row must not cost the replay of the rows beside it */
    }
  }
  // An id is marked as replayed even when none of its today rows were usable: "this process has
  // rehydrated this id" is the once-per-id rule, and the day filter already handles rollover.
  for (const id of fresh) _boundedSet(rehydratedIds, id, true, MAX_EM_SESSIONS);
  return replayed;
}

/** The production db module, resolved lazily so requiring this file never boots the database. */
let _defaultDbModule = null;
function _defaultDeps() {
  if (!_defaultDbModule) _defaultDbModule = require('../../db');
  return { dbModule: _defaultDbModule };
}

// The same rule lib/program/payload-program.js#effectiveDeps applies: a caller that NAMED a handle
// owns it — including an explicit `{ dbModule: null }`, which means "no program db here" — and a
// caller that named none (lib/api/landing.js holds no db dep at all) reads through the process's own
// module, exactly as lib/api/reach.js does. A process whose db is not initialized (every test that
// does not inject one) simply gets no handle: resolveProgramDb swallows the read and the answer is
// "not a program", which is the fail-open branch below.
function _effectiveDeps(deps) {
  if (deps && typeof deps === 'object' && ('db' in deps || 'dbModule' in deps)) return deps;
  return _defaultDeps();
}

/** The program context of the caller: the injected reader wins (tests), the real membership read otherwise. */
function _contextFor(id, deps) {
  if (deps && typeof deps.programContextFor === 'function') return deps.programContextFor(id, deps);
  return programContextFor(id, _effectiveDeps(deps));
}

/**
 * The DIAGNOSTIC store of a caller's deps, under the same naming rule `_effectiveDeps` uses —
 * a caller that named `dbModule` (or `db`) owns it, including `{ dbModule: null }`, which means "no
 * diagnostics store here"; a caller that named none gets the process's own module. Only the MODULE
 * carries the store (`listSessionDiagnostics` / `addSessionDiagnostic`) — a `db` HANDLE
 * (lib/program/membership.js#resolveProgramDb's other shape) does not — so a caller holding only a
 * handle simply has no store and nothing is read or written on its behalf.
 */
function _diagnosticsModule(deps) {
  const resolved = _effectiveDeps(deps);
  const dbModule = resolved && resolved.dbModule;
  return dbModule && typeof dbModule === 'object' ? dbModule : null;
}

/** The db module's `listSessionDiagnostics(sessionId, limit)` reader, or null when it has none. */
function _diagnosticsReader(deps) {
  const module = _diagnosticsModule(deps);
  return module && typeof module.listSessionDiagnostics === 'function' ? module.listSessionDiagnostics : null;
}

/** The db module's `addSessionDiagnostic(sessionId, event, details)` writer, or null when it has none. */
function _diagnosticsWriter(deps) {
  const module = _diagnosticsModule(deps);
  return module && typeof module.addSessionDiagnostic === 'function' ? module.addSessionDiagnostic : null;
}

/**
 * ONE audit row per bump: the caller's own `recordSessionDiagnostic` when it injected one (both
 * routes do), else the production db module's `addSessionDiagnostic` (without this fallback
 * nothing ever wrote the row the board's counts are rebuilt from, because the board path injects no
 * recorder at all). Best-effort and never throwing: a writer that throws, or rejects, is REPORTed and
 * costs the EM neither its notice nor its 201/board read.
 */
function _record(deps, id, kind) {
  const recorder = deps && typeof deps.recordSessionDiagnostic === 'function'
    ? deps.recordSessionDiagnostic
    : _diagnosticsWriter(deps);
  if (typeof recorder !== 'function') return;
  try {
    const result = recorder(id, EM_LANE_WORK_EVENT, { kind });
    // A promise-returning writer is the async shape a future db client could hand us; its rejection
    // is REPORTed here rather than left as an unhandled rejection on a request path.
    if (result && typeof result.then === 'function') result.then(undefined, (error) => _reportFailure('write', error));
  } catch (error) {
    /* expected: the audit row is best-effort -- a recorder that throws (or a diagnostics writer
       that is down) must never cost the EM its notice, still less its 201 */
    _reportFailure('write', error);
  }
}

/**
 * The rows ONE id wrote BEFORE this process started, in the shape
 * `rehydrateEmLaneWork` takes. The reader's rows are `session_diagnostics` rows —
 * `{ id, session_id, event, created_at, ...details }`, with the writer's `{ kind }` payload spread
 * at the top level (db/parts/08-migrate-to-2.js#listSessionDiagnostics) — so `event` names the
 * family, `kind` the act, and `created_at` (sqlite UTC text) the moment. Only rows that are the
 * event, today (UTC) and EARLIER than this module's load are returned: a row this process wrote was
 * already counted as it happened, and replaying it would double count.
 */
function _preRestartRows(id, rows, nowMs) {
  const today = _utcDay(Number.isFinite(nowMs) ? nowMs : Date.now());
  const list = Array.isArray(rows) ? rows : [];
  const replay = [];
  for (const row of list) {
    try {
      if (!row || typeof row !== 'object') continue;
      if (_key(row.session_id) !== id) continue;
      if (String(row.event || '') !== EM_LANE_WORK_EVENT) continue;
      const rowMs = _rowAtMs(row);
      if (rowMs === null || rowMs >= PRE_RESTART_CUTOFF_MS) continue;
      if (_utcDay(rowMs) !== today) continue;
      const kind = String((row.payload && row.payload.kind) || row.kind || '');
      if (kind !== 'edit' && kind !== 'delegation' && kind !== 'landing') continue;
      replay.push({ session_id: id, payload: { kind }, at: rowMs });
    } catch (error) {
      _reportFailure('read', error);
    }
  }
  return replay;
}

/**
 * The lazy self-rehydrate — the FIRST read of an EM id in this process asks the
 * diagnostics store for that id's rows and replays the ones a PREVIOUS process wrote, so a CTM
 * restart no longer zeroes the board's counts. Once per id per process, attempted BEFORE the read so
 * a store that throws is still asked exactly once.
 *
 * The read may be sync (better-sqlite3's `all()`) or async; an async one lands its rows for the NEXT
 * read, because `emLaneWorkFor`/`emEditsTodayFor` are sync reads the board calls. Every failure is
 * REPORTed and leaves the counts exactly as they are — nothing here ever throws at a caller.
 */
function _rehydrateForId(id, nowMs, deps) {
  if (rehydrateAttempted.has(id)) return;
  _boundedSet(rehydrateAttempted, id, true, MAX_EM_SESSIONS);
  try {
    const read = _diagnosticsReader(deps);
    if (typeof read !== 'function') return;
    const rows = read(id, REHYDRATE_READ_LIMIT);
    if (rows && typeof rows.then === 'function') {
      rows.then(
        (resolved) => {
          try {
            rehydrateEmLaneWork(_preRestartRows(id, resolved, nowMs), nowMs);
          } catch (error) {
            _reportFailure('read', error);
          }
        },
        (error) => _reportFailure('read', error),
      );
      return;
    }
    rehydrateEmLaneWork(_preRestartRows(id, rows, nowMs), nowMs);
  } catch (error) {
    _reportFailure('read', error);
  }
}

/**
 * The response field: `{ notice, delegations, landings, item, handover }` for a PROGRAM EM caller,
 * else null. ALWAYS a Promise: the item-aware notice reads git asynchronously, so both call
 * sites `await` it.
 *
 * Never throws and never refuses: an unreadable membership read, a missing program table,
 * a recorder that throws or a git that is absent all answer null, so the caller's response is what
 * it was before this module existed.
 *
 * @param {string} ctmSessionId the caller the response belongs to (the delegate's resolved PARENT,
 *   or the landing route's `body.session`)
 * @param {'delegation'|'landing'} kind
 * @param {{db?:object, dbModule?:object, programContextFor?:Function, recordSessionDiagnostic?:Function,
 *   git?:Function, realpath?:Function, getSession?:Function, sessionById?:Function,
 *   worktreePathForSession?:Function, nowMs?:number|Function}} [deps]
 * @param {{key:string, cwd?:string}|null} [item] the work item the act happened in — `key` is the
 *   realpath of the worktree (the act-count key), `cwd` the directory the git facts are read from.
 *   null keeps the earlier sentence and the per-EM counts (with `item`/`handover` null).
 * @returns {Promise<null | {notice:string, delegations:number, landings:number,
 *   item:{key:string, acts_today:number}|null, handover:object|null}>}
 */
async function emLaneWorkField(ctmSessionId, kind, deps = {}, item = null) {
  try {
    const id = _key(ctmSessionId);
    if (!id) return null;
    const context = _contextFor(id, deps);
    if (!context || context.role !== 'em') return null;
    const counts = noteEmLaneWork(id, kind, _nowMs(deps));
    _record(deps, id, kind);
    const key = item && typeof item === 'object' && typeof item.key === 'string' && item.key ? item.key : null;
    if (!key) {
      return { notice: EM_LANE_WORK_NOTICE, delegations: counts.delegations, landings: counts.landings, item: null, handover: null };
    }
    // The handover is computed BEFORE the sentence is worded: the SHORT form points at it by name.
    const handover = await _handoverFor(item, id, deps);
    const actsToday = _bumpItem(id, _utcDay(_nowMs(deps)), key);
    const notice = actsToday === 1
      ? EM_LANE_WORK_NOTICE + EM_LANE_WORK_HANDOVER_SENTENCE
      : `Still doing ${key} here (${actsToday} acts today).${handover ? ' A lane can take it: see handover.' : ''}`;
    return {
      notice,
      delegations: counts.delegations,
      landings: counts.landings,
      item: { key, acts_today: actsToday },
      handover,
    };
  } catch {
    // expected: a membership read that throws is "not a program EM" -- the response keeps its exact
    // previous shape, and nothing about the caller's work is blocked by this notice
    return null;
  }
}

/** Test-only: the bounded maps' sizes, so a meta test can assert the bounds really hold. */
function _sizesForTests() {
  return { sessions: counters.size, items: itemCounts.size, edits: editCounts.size };
}

/** Test-only: drop every entry, guard and the cached production db module so no test leaks into the next. */
function _resetForTests() {
  counters.clear();
  itemCounts.clear();
  editCounts.clear();
  rehydratedIds.clear();
  rehydrateAttempted.clear();
  reportedFailures.clear();
  _defaultDbModule = null;
}

module.exports = {
  MAX_EM_SESSIONS,
  MAX_ITEM_KEYS,
  EM_LANE_WORK_NOTICE,
  EM_LANE_WORK_HANDOVER_SENTENCE,
  laneSlugFromPath,
  noteEmLaneWork,
  emLaneWorkFor,
  emLaneWorkField,
  noteEmEdit,
  emEditsTodayFor,
  noteEmEditForToolCall,
  rehydrateEmLaneWork,
  _sizesForTests,
  _resetForTests,
};
