#!/usr/bin/env node
'use strict';

// Live backlog: the READ-ONLY one-off census and first-tick plan.
//
// WHAT IT ANSWERS, on any machine, without changing anything:
//   (a) every queue-spawned session — a `session_queue_origin` row with `source_kind='automatic'`
//       whose `root_ctm_session_id` is its own (`lib/queue-session-policy.js` writes that marker and
//       nothing else does) — with what it serves: its branch, its worktree, its work
//       item, and whether that work item is still open;
//   (b) every leftover spawn-family worktree and branch this census names (`fix/<16hex>`, `fix/red-<id>-a<n>`,
//       `sync/origin-<tip12>`, and the worktree-directory twins `fix-<16hex>`, `fix-red-<id>-a<n>`,
//       `sync-origin-<tip12>`) together with the paths a LIVE session holds — those rows include
//       agent-renamed branches (`fix/example-renamed-branch`) that only the session's own cwd
//       identifies. A path that is neither is counted in `counts.worktrees.total` / `counts.branches.total`
//       and never listed, named or inspected: the anti-goal keeps the bulk of a busy checkout (the
//       many human and lane worktrees) out of scope, and a census that enumerated them
//       would be useless over `hub_exec`;
//   (c) with `--plan`, what the reaper's FIRST tick would do with each row — the reaper's tick order plus the
//       Orphan pass — computed and labelled, executed never.
//
// READ-ONLY, PROVEN NOT PROMISED. The store is opened through a `file:…?mode=ro` URI, and every
// git call is a read (`cherry`, `rev-list`, `status`, `worktree list`, `for-each-ref`, `rev-parse`).
// This file writes no database row, no ref, no worktree and no file; the test spawns it against a
// fixture repo and asserts the refs, the worktree list, the fix requests and the database bytes are
// identical afterwards.
//
// GENERIC. No machine name, user name or absolute home path appears in the FIXED text this tool
// prints: every path is reduced to its basename in the tables. The full values ride only the `--json`
// document, which is data about this machine, for this machine (`machineLocal: true`).
//
// IT REUSES, IT DOES NOT RE-IMPLEMENT: lib/data-dir.js (the data dir), lib/oneoff/disposition.js
// (the ONE reader of "what does this branch still hold"), lib/landing/fix-request.js and
// lib/fleet-resolver.js (the two work items, read through the spawners' own readers), and
// lib/fleet-resolver-tick.js `runGitAsync`/`resolveCommonDir` (the registered async git runner — this
// tool spawns no child process of its own, so it needs no new git module).
//
// usage:
//   node bin/oneoff-census.js [--json] [--plan] [--repo <path>] [--db <path>]
//
//   --json   print the document (`{machineLocal, sessions, worktrees, branches, …}`) instead of tables
//   --plan   add `plan[]`: the disposition the reaper's first tick would reach for each row
//   --repo   the repository to read (default: the repo this process's cwd is in)
//   --db     the core.db to read (default: `<data dir>/core.db`, lib/data-dir.js `getDataDir()`)
//
// exit 0: the census ran (an unreadable store or an absent git repo is a `note`, never a crash).
// exit 1: an unexpected throw (reported on stderr). exit 2: usage error.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { getDataDir } = require('../lib/data-dir');
const { dispositionOf } = require('../lib/oneoff/disposition');
// The family matcher and the work-item resolver are NOT spelled here — they are
// lib/oneoff/families.js, the same file lib/oneoff/reaper.js adopts from, so this tool's `--plan` and
// the reaper's first tick can never disagree about what a branch or a worktree directory names.
const { classifyName, workItemFor } = require('../lib/oneoff/families');
const { ONEOFF_TERMINAL_STATES, ONEOFF_ORPHAN_MIN_AGE_MS } = require('../lib/oneoff/constants');
// The ref an unlanded attempt's commits are kept under — read from the reaper itself so the plan
// names the same prefix the release writes.
const { ARCHIVE_REF_PREFIX } = require('../lib/oneoff/reaper');
const { resolveCommonDir, runGitAsync } = require('../lib/fleet-resolver-tick');
const { readFixRequests } = require('../lib/landing/fix-request');
const { readState: readResolverState } = require('../lib/fleet-resolver');

const CONTRACT = 1;
const BASE_REF = 'main';
// The resolver record states that own the host's resolver slot (lib/fleet-resolver.js `LIVE_STATES`,
// not exported there — repeated with the citation, exactly as lib/fleet-resolver-tick.js repeats it,
// rather than widening another module's API for a read-only census).
const RESOLVER_LIVE_STATES = Object.freeze(['starting', 'resolving']);

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

function usage() {
  return [
    'usage: node bin/oneoff-census.js [--json] [--plan] [--repo <path>] [--db <path>]',
    '  --json   print one JSON object instead of the text tables',
    '  --plan   add `plan[]`: what the one-off reaper\'s first tick would do with each row, read-only',
    '  --repo   the repository to read (default: the repo the current directory is in)',
    '  --db     the core.db to read (default: <data dir>/core.db)',
    '',
    'plan dispositions: adopt | supersede | archive+supersede | skip-dirty(escalate) |',
    '  keep-main-checkout | keep-recent | orphan-archive+delete | orphan-delete | dropped | leave',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = { json: false, plan: false, repo: '', db: '', help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--plan') { opts.plan = true; continue; }
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--repo' || arg === '--db') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${arg} requires a path` };
      if (arg === '--repo') opts.repo = value;
      else opts.db = value;
      index += 1;
      continue;
    }
    return { error: `unknown argument ${JSON.stringify(arg)}` };
  }
  return { opts };
}

/* ------------------------------------------------------------------ *
 * small helpers
 * ------------------------------------------------------------------ */

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function messageOf(error) {
  return (error && (error.message || error.code)) || String(error);
}

function base(target) {
  const raw = stringOf(target);
  return raw ? path.basename(raw) : '';
}

function yesNo(value) {
  return value ? 'yes' : 'no';
}

/**
 * The read-only URI. `mode=ro` is SQLite's own read-only flag and is carried in the URI rather
 * than in a driver option, so the operator can copy the same string into `sqlite3 -readonly` and the
 * test can assert on it. `fileMustExist` comes for free: a `mode=ro` open never creates a database.
 */
function readOnlyUri(dbPath) {
  const absolute = path.resolve(dbPath);
  const encoded = absolute.split(path.sep).map((segment) => encodeURIComponent(segment)).join('/');
  return `file:${encoded}?mode=ro`;
}

/** Tables are probed by parameter, never by string interpolation (`sqlite_master` name = ?). */
function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  } catch (error) {
    /* REPORT: a store this process cannot read at all answers "no table" so the census reports an
       unreadable store instead of throwing a driver stack at the operator. */
    void error;
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * the spawn families
 * ------------------------------------------------------------------ */

/**
 * The spawn families live in lib/oneoff/families.js — ONE copy, imported above, used by
 * the reaper's adoption step as well. The shape is
 * `{spawnFamily, flavor, workKind, workKey}`; `classifyName` is re-exported below for this tool's own
 * tests.
 */

/* ------------------------------------------------------------------ *
 * reads: the store
 * ------------------------------------------------------------------ */

/**
 * The queue-spawned sessions: `session_queue_origin` root rows with `source_kind='automatic'`, LEFT
 * JOINed to the two tables that say what the session is and whether it is still live.
 *
 * `open` is the `startup_tasks` row's presence, which is exactly what the owner close retires
 * (`db/parts/20-update-startup.js` `DELETE FROM startup_tasks`): a session whose tab was closed has no
 * row, and the reaper adopts LIVE sessions only.
 */
function readSessionRows(db) {
  if (!tableExists(db, 'session_queue_origin')) {
    return { rows: [], note: 'session_queue_origin is absent: no queue-spawned session has ever been recorded here' };
  }
  const hasTasks = tableExists(db, 'startup_tasks');
  const hasSessions = tableExists(db, 'ctm_sessions');
  const sql = `SELECT o.ctm_session_id AS session_id,
                      o.root_ctm_session_id AS root_id,
                      o.owner_instance_id AS owner_instance_id,
                      o.created_at AS origin_created_at,
                      ${hasTasks ? 't.ctm_session_id AS task_id, t.label AS task_label, t.cwd AS task_cwd' : "'' AS task_id, '' AS task_label, '' AS task_cwd"},
                      ${hasSessions ? 's.title AS session_title, s.cwd AS session_cwd' : "'' AS session_title, '' AS session_cwd"}
                 FROM session_queue_origin o
                 ${hasTasks ? 'LEFT JOIN startup_tasks t ON t.ctm_session_id = o.ctm_session_id' : ''}
                 ${hasSessions ? 'LEFT JOIN ctm_sessions s ON s.id = o.ctm_session_id' : ''}
                WHERE o.source_kind = 'automatic' AND o.root_ctm_session_id = o.ctm_session_id
                ORDER BY o.created_at ASC, o.ctm_session_id ASC`;
  let raw;
  try {
    raw = db.prepare(sql).all();
  } catch (error) {
    /* REPORT: a store whose schema this build does not understand is reported, not fatal — the git
       half of the census is still worth printing. */
    return { rows: [], note: `session_queue_origin could not be read: ${messageOf(error)}` };
  }
  const notes = [];
  if (!hasTasks) notes.push('startup_tasks is absent: every session reads as closed');
  const rows = raw.map((row) => ({
    sessionId: stringOf(row.session_id),
    rootId: stringOf(row.root_id),
    ownerInstanceId: stringOf(row.owner_instance_id),
    originCreatedAt: stringOf(row.origin_created_at),
    open: Boolean(row.task_id),
    label: stringOf(row.task_label) || stringOf(row.session_title),
    cwd: stringOf(row.task_cwd) || stringOf(row.session_cwd),
  }));
  return { rows, note: notes.join('; ') };
}

/** The `oneoff_attempts` rows by session id — "has the reaper's ledger already adopted this one?" */
function readAttempts(db) {
  if (!tableExists(db, 'oneoff_attempts')) return new Map();
  let rows;
  try {
    rows = db.prepare(`SELECT id, ctm_session_id, family, work_kind, work_keys, state, terminal_state,
                              reason, branch, worktree_path, archive_ref
                         FROM oneoff_attempts`).all();
  } catch (error) {
    /* REPORT: an unreadable ledger reads as "no attempt row", which only makes the plan conservative
       (the row then shows as adoptable) — never as a wrong release. */
    process.stderr.write(`[oneoff-census] oneoff_attempts unreadable: ${messageOf(error)}\n`);
    return new Map();
  }
  const bySession = new Map();
  for (const row of rows) {
    const sessionId = stringOf(row.ctm_session_id);
    if (sessionId) bySession.set(sessionId, row);
  }
  return bySession;
}

/**
 * The age floor: "keep anything touched in the last day". EITHER timestamp is a touch — the
 * branch tip (always read) and, for a worktree, the directory's own mtime — so a candidate is only
 * stale when BOTH are older than the floor. An unreadable/absent value counts as a touch, so a
 * candidate this process cannot date is KEPT. Same rule, same direction as lib/oneoff/reaper.js.
 *
 * @returns {Promise<boolean>} true when the candidate looks touched within the last day
 */
async function looksRecent({ git, repoRoot, branch = '', worktreePath = '' }, now = Date.now()) {
  const cutoff = now - ONEOFF_ORPHAN_MIN_AGE_MS;
  let tip = 0;
  if (branch) {
    try {
      const seconds = Number(stringOf(await git(['log', '-1', '--format=%ct', branch], { cwd: repoRoot })).trim());
      tip = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
    } catch (error) {
      /* expected: a ref that vanished under the census is undatable — "touched" keeps it, never a
         removal a human then has to explain. */
      void error;
      tip = 0;
    }
  }
  if (!tip || tip > cutoff) return true;
  if (!worktreePath) return false;
  try {
    const stat = fs.statSync(worktreePath);
    return Number.isFinite(stat.mtimeMs) ? stat.mtimeMs > cutoff : true;
  } catch (error) {
    /* expected: a directory that is already gone has nothing left to protect — the branch decides */
    void error;
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * reads: git
 * ------------------------------------------------------------------ */

/** `git worktree list --porcelain`, parsed into one entry per worktree. */
async function readWorktreeList(git, repoRoot) {
  const output = await git(['worktree', 'list', '--porcelain'], { cwd: repoRoot });
  const entries = [];
  let current = null;
  for (const line of stringOf(output).split('\n')) {
    if (!line.trim()) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    const space = line.indexOf(' ');
    const key = space === -1 ? line : line.slice(0, space);
    const value = space === -1 ? '' : line.slice(space + 1).trim();
    if (key === 'worktree') {
      if (current) entries.push(current);
      current = { path: value, branch: '', head: '', detached: false, bare: false, locked: false };
      continue;
    }
    if (!current) continue;
    if (key === 'HEAD') current.head = value;
    else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
    else if (key === 'detached') current.detached = true;
    else if (key === 'bare') current.bare = true;
    else if (key === 'locked') current.locked = true;
  }
  if (current) entries.push(current);
  return entries;
}

/** Every local branch, short-named. */
async function readBranches(git, repoRoot) {
  const output = await git(['for-each-ref', '--format=%(refname)', 'refs/heads'], { cwd: repoRoot });
  return stringOf(output)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((ref) => ref.replace(/^refs\/heads\//, ''));
}

/** The branch a session's cwd is on; '' when the directory is gone or is not this repository. */
async function branchOf(git, cwd) {
  if (!cwd) return '';
  try {
    const name = stringOf(await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).trim();
    return name === 'HEAD' ? '' : name;
  } catch (error) {
    /* expected: a released worktree is a directory that no longer exists, and a cwd outside this
       repository has no branch here — "unknown" is the honest answer, and `worktreeExists` below
       reports the same absence. */
    void error;
    return '';
  }
}

/**
 * The four facts a release decision needs for one attempt, through the reaper's own reader. Cached on
 * `(worktreePath, branch)`: the same branch appears once in the worktree list and once in the branch
 * list, and `git cherry` is the expensive read.
 */
function dispositionReader(git, repoRoot) {
  const cache = new Map();
  return async function dispositionFor({ worktreePath = '', branch = '' } = {}) {
    const key = `${worktreePath}\u0000${branch}`;
    if (cache.has(key)) return cache.get(key);
    let value;
    try {
      value = await dispositionOf({ repoRoot, worktreePath, branch, baseRef: BASE_REF }, { git });
    } catch (error) {
      /* REPORT: one unreadable row must not hide the rest of the census. The empty answer is the
         conservative one: no unique commits, no dirty files, no removal target. */
      process.stderr.write(`[oneoff-census] disposition of ${base(worktreePath) || branch || '(none)'} failed: ${messageOf(error)}\n`);
      value = {
        uniqueCommits: [], dirtyFiles: 0, mergedIntoBase: false, worktreeExists: false,
        isMainCheckout: false,
      };
    }
    cache.set(key, value);
    return value;
  };
}

/* ------------------------------------------------------------------ *
 * reads: the two work items
 * ------------------------------------------------------------------ */

/** The fix requests by id, through the fixer's own reader. A missing directory is an empty list. */
async function readFixRequestIndex(landingRoot) {
  if (!landingRoot) return new Map();
  const records = await readFixRequests(landingRoot);
  const byId = new Map();
  for (const record of records) {
    if (record && record.id) byId.set(stringOf(record.id), record);
  }
  return byId;
}

/** The fix request a `fix_request` work key names. ABSENT counts as closed (see `workStateFor`). */
function fixRequestState(record) {
  if (!record) return { state: 'missing', reason: '' };
  if (record.closed) return { state: 'closed', reason: stringOf(record.closed.reason) };
  return { state: 'open', reason: '' };
}

/** The resolver's `current`/`history`, through the resolver's own reader. */
function resolverSnapshot(state) {
  const current = state && state.current && typeof state.current === 'object' ? state.current : null;
  const history = state && Array.isArray(state.history) ? state.history : [];
  return { current, history };
}

/** Is `<tip12>` still the live resolver record? A record that is gone counts as closed. */
function syncJobState(tip, snapshot) {
  const matches = (record) => {
    if (!record || typeof record !== 'object') return false;
    if (stringOf(record.branch) === `sync/origin-${tip}`) return true;
    return stringOf(record.tip) && stringOf(record.tip).startsWith(tip);
  };
  const { current, history } = snapshot;
  if (matches(current)) {
    const state = stringOf(current.state);
    if (RESOLVER_LIVE_STATES.includes(state)) return { state: 'open', reason: state };
    return { state: 'closed', reason: state || 'settled' };
  }
  if (history.some(matches)) return { state: 'closed', reason: 'history' };
  return { state: 'missing', reason: '' };
}

/**
 * The question the reaper's own `workItems.isClosed` asks: is this attempt's work item finished?
 * `missing` is a POSITIVE answer — `missing`/absent counts as closed in the production reader, because
 * an attempt whose work item no longer exists must not hold a worktree for ever.
 */
function workStateFor(classification, { fixRequests, resolver }) {
  if (classification.workKind === 'fix_request') return fixRequestState(fixRequests.get(classification.workKey));
  if (classification.workKind === 'sync_job') return syncJobState(classification.workKey, resolver);
  return { state: 'unknown', reason: '' };
}

/* ------------------------------------------------------------------ *
 * the plan
 * ------------------------------------------------------------------ */

/**
 * As a label: what the tick would do with a row it has already decided to end. The order is
 * the reaper's own (`terminalDecisionFor` then `releaseOne`): a dirty tree is the loudest outcome and
 * its worktree is KEPT (the owner is told once), the main checkout is never a removal target, work that
 * reached base releases as `landed`, work whose item closed is `superseded`.
 */
function releaseDisposition(facts) {
  if (facts.dirtyFiles > 0) {
    return { disposition: 'skip-dirty(escalate)', terminalState: 'escalated', reason: `uncommitted_changes:${facts.dirtyFiles}` };
  }
  if (facts.isMainCheckout) {
    return { disposition: 'keep-main-checkout', terminalState: 'superseded', reason: 'main_checkout' };
  }
  if (facts.uniqueCommits.length) {
    return { disposition: 'archive+supersede', terminalState: 'superseded', reason: `archive:${facts.uniqueCommits.length}` };
  }
  return { disposition: 'supersede', terminalState: facts.mergedIntoBase ? 'landed' : 'superseded', reason: 'work_on_base_or_closed' };
}

/**
 * What the reaper's first tick would do with one queue-spawned session. PURE over the row the census
 * already read; nothing here writes, closes or removes anything.
 *
 * The cases, in the tick's own order:
 *   * already `reaped`                    → nothing is left to do
 *   * no live session (no `startup_tasks` row) and no ledger row → the reaper adopts LIVE sessions only, so
 *     the tick does not touch it; its leftover worktree/branch is the orphan pass's business
 *   * no live session, ledger row terminal → the tick still releases the attempt (the release is keyed on the
 *     ROW, not on the session)
 *   * live, no ledger row                 → adopted this tick; then the work item decides
 *   * work item open                      → the tick leaves it running (`adopt` the first time only)
 *   * work item closed or gone            → the tick ends it through the release decision
 *   * no work item readable at all        → ends `dropped` (`workClosed` is false)
 */
function planForSession(row) {
  const attempt = row.attempt;
  const facts = row.facts;
  const workState = row.workItem.state;
  const base = {
    kind: 'session', name: row.sessionId, workKind: row.workItem.workKind, workState,
    unique: facts.uniqueCommits.length, dirty: facts.dirtyFiles, adopt: false, terminalState: '',
  };

  if (attempt && stringOf(attempt.state) === 'reaped') {
    return { ...base, disposition: 'leave', reason: 'reaped' };
  }
  if (!row.open) {
    if (attempt && ONEOFF_TERMINAL_STATES.includes(stringOf(attempt.state))) {
      return { ...base, ...releaseDisposition(facts), reason: `terminal:${stringOf(attempt.state)}` };
    }
    if (attempt) return { ...base, disposition: 'leave', reason: `session_gone:${stringOf(attempt.state)}` };
    return { ...base, disposition: 'leave', reason: 'not_live' };
  }

  const adopt = !attempt;
  if (attempt && ONEOFF_TERMINAL_STATES.includes(stringOf(attempt.state))) {
    return { ...base, adopt, ...releaseDisposition(facts), reason: `terminal:${stringOf(attempt.state)}` };
  }
  if (workState === 'open') {
    return { ...base, adopt, disposition: adopt ? 'adopt' : 'leave', reason: 'work_item_open' };
  }
  if (workState === 'unknown') {
    // Ends an ADOPTED attempt with no readable work item straight away; an attempt that already
    // has a ledger row is left alone, because the reaper's `workClosed` answers `false` for a row with
    // no work keys and nothing else moves a `running` row.
    if (!adopt) return { ...base, disposition: 'leave', reason: 'work_item_unreadable' };
    if (facts.dirtyFiles > 0) {
      return { ...base, adopt, disposition: 'skip-dirty(escalate)', terminalState: 'escalated', reason: `uncommitted_changes:${facts.dirtyFiles}` };
    }
    if (facts.isMainCheckout) {
      return { ...base, adopt, disposition: 'keep-main-checkout', terminalState: 'dropped', reason: 'main_checkout' };
    }
    return { ...base, adopt, disposition: 'dropped', terminalState: 'dropped', reason: 'work_item_unreadable' };
  }
  return { ...base, adopt, ...releaseDisposition(facts), reason: `work_item_${workState}` };
}

/**
 * What the orphan pass would do with one leftover worktree or branch. A spawn-family
 * name with no live session is the pass's; anything else is left alone.
 *
 * `not_spawn_family` is the brief's own wording for the second `leave` shape: the row IS listed (a live
 * session holds it) but its name is not a spawn family — an agent-renamed branch such as
 * `fix/example-renamed-branch` — so the orphan pass never looks at it.
 */
function planForEntry(entry) {
  const base = {
    kind: entry.kind, name: entry.name, workKind: entry.workKind, workState: '',
    unique: entry.uniqueCommits.length, dirty: entry.dirtyFiles, adopt: false, terminalState: '',
  };
  if (entry.ownerSession) {
    return { ...base, disposition: 'leave', reason: entry.spawnFamily ? 'session_owned' : 'not_spawn_family' };
  }
  if (entry.isMainCheckout) return { ...base, disposition: 'keep-main-checkout', reason: 'main_checkout' };
  // Owner rule: "keep anything touched in the last day" — checked BEFORE the dirty-tree rule, in the
  // reaper's own order, so a fresh dirty orphan reads as `keep-recent` rather than as a would-be
  // escalation the tick would never send.
  if (entry.recent) return { ...base, disposition: 'keep-recent', reason: 'touched_within_24h' };
  if (entry.dirtyFiles > 0) {
    return { ...base, disposition: 'skip-dirty(escalate)', reason: `uncommitted_changes:${entry.dirtyFiles}` };
  }
  if (entry.uniqueCommits.length) {
    return { ...base, disposition: 'orphan-archive+delete', reason: `orphan:${entry.uniqueCommits.length}` };
  }
  return { ...base, disposition: 'orphan-delete', reason: 'orphan' };
}

/* ------------------------------------------------------------------ *
 * the collection
 * ------------------------------------------------------------------ */

function emptyCounts() {
  return {
    sessions: { total: 0, open: 0, closed: 0, adoptable: 0, withAttempt: 0 },
    worktrees: { total: 0, listed: 0, spawnFamily: 0, orphan: 0, dirty: 0 },
    branches: { total: 0, listed: 0, spawnFamily: 0, orphan: 0, unique: 0 },
    fixRequests: { total: 0, open: 0 },
  };
}

/** The store half: the session rows, the ledger rows, and what could not be read. */
function readStoreHalf(dbPath) {
  const store = openStore(dbPath);
  if (!store.db) return { db: null, sessions: [], attempts: new Map(), notes: [store.note].filter(Boolean) };
  const sessions = readSessionRows(store.db);
  return {
    db: store.db,
    sessions: sessions.rows,
    attempts: readAttempts(store.db),
    notes: [store.note, sessions.note].filter(Boolean),
  };
}

/** The git half: the worktree list, the branch list and the git common dir, or one note. */
async function readGitHalf(git, repoRoot) {
  try {
    const commonDir = await resolveCommonDir(repoRoot, git);
    const [worktrees, branchNames] = await Promise.all([readWorktreeList(git, repoRoot), readBranches(git, repoRoot)]);
    return { commonDir, worktrees, branchNames, notes: [] };
  } catch (error) {
    /* REPORT: the repository may be missing or unreadable; the session half is still printed. */
    return {
      commonDir: '',
      worktrees: [],
      branchNames: [],
      notes: [`git reads failed for ${base(repoRoot) || '(cwd)'}: ${messageOf(error)}`],
    };
  }
}

/** The two work items, read through the spawners' own readers; an unreadable one is a note. */
async function readWorkItemHalf({ commonDir, landingRoot }) {
  const notes = [];
  let fixRequests = new Map();
  try {
    fixRequests = await readFixRequestIndex(landingRoot);
  } catch (error) {
    /* REPORT: a torn fix-request directory must not stop the census; the git half is unaffected. */
    notes.push(`fix requests unreadable under ${base(landingRoot)}: ${messageOf(error)}`);
  }
  let resolver = resolverSnapshot(null);
  try {
    resolver = resolverSnapshot(commonDir ? await readResolverState(commonDir) : null);
  } catch (error) {
    /* REPORT: same reasoning as above — an unreadable resolver.json is "no record", never a crash. */
    notes.push(`resolver state unreadable: ${messageOf(error)}`);
  }
  return { fixRequests, resolver, notes };
}

/**
 * The work-item lookup for one session: `workItemFor` reads the branch name, and when that names
 * nothing readable (an agent renamed the branch) the worktree DIRECTORY name — the twin the spawner
 * gave it (lib/oneoff/families.js, so the reaper adopts on exactly the same reading). This function
 * only adds the second half the census needs: whether that work item is still OPEN, through the
 * spawners' own readers.
 */
function resolveWorkItem({ branch, cwd, fixRequests, resolver }) {
  const classification = workItemFor({ branch, cwd });
  const state = workStateFor(classification, { fixRequests, resolver });
  return {
    workKind: classification.workKind,
    workKey: classification.workKey,
    flavor: classification.flavor,
    spawnFamily: classification.spawnFamily,
    source: classification.source,
    state: state.state,
    reason: state.reason,
  };
}

/** One session row's census entry. */
async function sessionEntry(row, ctx) {
  const branch = await branchOf(ctx.git, row.cwd);
  const workItem = resolveWorkItem({ branch, cwd: row.cwd, fixRequests: ctx.fixRequests, resolver: ctx.resolver });
  const facts = await ctx.dispositionFor({ worktreePath: row.cwd, branch });
  const attempt = ctx.attempts.get(row.sessionId) || null;
  return {
    sessionId: row.sessionId,
    ownerInstanceId: row.ownerInstanceId,
    createdAt: row.originCreatedAt,
    open: row.open,
    label: row.label,
    cwd: row.cwd,
    worktreeName: base(row.cwd),
    branch,
    family: workItem.flavor,
    spawnFamily: workItem.spawnFamily,
    workItem: {
      workKind: workItem.workKind,
      workKey: workItem.workKey,
      source: workItem.source,
      state: workItem.state,
      reason: workItem.reason,
    },
    uniqueCommits: facts.uniqueCommits,
    uniqueCount: facts.uniqueCommits.length,
    dirtyFiles: facts.dirtyFiles,
    mergedIntoBase: facts.mergedIntoBase,
    worktreeExists: facts.worktreeExists,
    isMainCheckout: facts.isMainCheckout,
    attempt: attempt
      ? {
        id: stringOf(attempt.id),
        family: stringOf(attempt.family),
        state: stringOf(attempt.state),
        terminalState: stringOf(attempt.terminal_state),
        reason: stringOf(attempt.reason),
        archiveRef: stringOf(attempt.archive_ref),
      }
      : null,
  };
}

async function fillSessions(doc, ctx) {
  for (const row of ctx.sessionRows) doc.sessions.push(await sessionEntry(row, ctx));
}

/**
 * Who holds what. Only a LIVE session owns its leftovers (the orphan pass takes everything else,
 * which is exactly how a closed session's branch is still released).
 */
function ownershipIndex(sessions, worktrees) {
  const byPath = new Map();
  const byBranch = new Map();
  for (const session of sessions) {
    if (!session.open) continue;
    if (session.cwd) byPath.set(path.resolve(session.cwd), session.sessionId);
    if (session.branch) byBranch.set(session.branch, session.sessionId);
  }
  const worktreeByPath = new Map();
  for (const entry of worktrees) worktreeByPath.set(path.resolve(entry.path), entry);
  return { byPath, byBranch, worktreeByPath };
}

async function fillWorktrees(doc, ctx) {
  for (const entry of ctx.worktrees) {
    const name = base(entry.path);
    const classification = classifyName(name);
    const ownerSession = ctx.owner.byPath.get(path.resolve(entry.path)) || '';
    if (!classification.spawnFamily && !ownerSession) continue;
    const held = ownerSession ? doc.sessions.find((session) => session.sessionId === ownerSession) : null;
    const branch = entry.branch || (held ? held.branch : '');
    const facts = await ctx.dispositionFor({ worktreePath: entry.path, branch });
    doc.worktrees.push({
      kind: 'worktree',
      name,
      path: entry.path,
      branch,
      detached: entry.detached,
      locked: entry.locked,
      spawnFamily: classification.spawnFamily,
      family: classification.flavor,
      workKind: classification.workKind,
      workKey: classification.workKey,
      ownerSession,
      uniqueCommits: facts.uniqueCommits,
      uniqueCount: facts.uniqueCommits.length,
      dirtyFiles: facts.dirtyFiles,
      isMainCheckout: facts.isMainCheckout,
      recent: await ctx.recentFor({ branch, worktreePath: entry.path }),
    });
  }
}

async function fillBranches(doc, ctx) {
  for (const name of ctx.branchNames) {
    const classification = classifyName(name);
    const ownerSession = ctx.owner.byBranch.get(name) || '';
    if (!classification.spawnFamily && !ownerSession) continue;
    const checkedOut = [...ctx.owner.worktreeByPath.values()].find((entry) => entry.branch === name) || null;
    const facts = await ctx.dispositionFor({ worktreePath: checkedOut ? checkedOut.path : '', branch: name });
    doc.branches.push({
      kind: 'branch',
      name,
      spawnFamily: classification.spawnFamily,
      family: classification.flavor,
      workKind: classification.workKind,
      workKey: classification.workKey,
      ownerSession,
      uniqueCommits: facts.uniqueCommits,
      uniqueCount: facts.uniqueCommits.length,
      dirtyFiles: facts.dirtyFiles,
      // A branch the repository has checked out somewhere is released WITH that worktree (the reaper
      // creates no separate branch candidate for it), so it is dated the same way: the tip AND the
      // directory holding it.
      recent: await ctx.recentFor({ branch: name, worktreePath: checkedOut ? checkedOut.path : '' }),
    });
  }
}

/** The census columns: what is open, what is unique, what is dirty, what is unowned. */
function fillCounts(doc, { worktreeTotal, branchTotal }) {
  doc.counts.sessions = {
    total: doc.sessions.length,
    open: doc.sessions.filter((session) => session.open).length,
    closed: doc.sessions.filter((session) => !session.open).length,
    adoptable: doc.sessions.filter((session) => session.open && !session.attempt).length,
    withAttempt: doc.sessions.filter((session) => Boolean(session.attempt)).length,
  };
  doc.counts.worktrees = {
    total: worktreeTotal,
    listed: doc.worktrees.length,
    spawnFamily: doc.worktrees.filter((entry) => entry.spawnFamily).length,
    orphan: doc.worktrees.filter((entry) => entry.spawnFamily && !entry.ownerSession).length,
    dirty: doc.worktrees.filter((entry) => entry.dirtyFiles > 0).length,
  };
  doc.counts.branches = {
    total: branchTotal,
    listed: doc.branches.length,
    spawnFamily: doc.branches.filter((entry) => entry.spawnFamily).length,
    orphan: doc.branches.filter((entry) => entry.spawnFamily && !entry.ownerSession).length,
    unique: doc.branches.filter((entry) => entry.uniqueCommits.length > 0).length,
  };
}

/** The first tick, row by row — predicted, never executed. */
function fillPlan(doc) {
  for (const session of doc.sessions) {
    doc.plan.push(planForSession({
      sessionId: session.sessionId,
      open: session.open,
      attempt: session.attempt,
      workItem: session.workItem,
      facts: {
        uniqueCommits: session.uniqueCommits,
        dirtyFiles: session.dirtyFiles,
        mergedIntoBase: session.mergedIntoBase,
        isMainCheckout: session.isMainCheckout,
      },
    }));
  }
  for (const entry of doc.worktrees) doc.plan.push(planForEntry(entry));
  for (const entry of doc.branches) doc.plan.push(planForEntry(entry));
  for (const row of doc.plan) {
    row.archive = row.disposition.includes('archive');
    if (row.archive) row.archiveRefPrefix = ARCHIVE_REF_PREFIX;
  }
}

/**
 * Build the whole census document. `git` is injected (production: the registered `runGitAsync`) so a
 * test can drive it, and so this tool owns no child process of its own.
 */
async function collect({ repoRoot, dbPath, git = runGitAsync, withPlan = false, now = Date.now, log = () => {} } = {}) {
  const doc = {
    contract: CONTRACT,
    machineLocal: true,
    generatedAt: new Date().toISOString(),
    repo: repoRoot,
    db: dbPath,
    base: BASE_REF,
    counts: emptyCounts(),
    notes: [],
    sessions: [],
    worktrees: [],
    branches: [],
    workItems: { fixRequests: [], resolver: null },
    plan: [],
  };
  const store = readStoreHalf(dbPath);
  const repo = await readGitHalf(git, repoRoot);
  const landingRoot = repo.commonDir ? path.join(repo.commonDir, 'landing') : '';
  const items = await readWorkItemHalf({ commonDir: repo.commonDir, landingRoot });
  doc.notes.push(...store.notes, ...repo.notes, ...items.notes);
  doc.workItems.fixRequests = [...items.fixRequests.values()].map((record) => ({
    id: stringOf(record.id),
    kind: stringOf(record.kind),
    open: !record.closed,
    reason: record.closed ? stringOf(record.closed.reason) : '',
  }));
  doc.workItems.resolver = items.resolver.current
    ? {
      branch: stringOf(items.resolver.current.branch),
      state: stringOf(items.resolver.current.state),
      tip: stringOf(items.resolver.current.tip),
    }
    : null;

  const ctx = {
    git,
    sessionRows: store.sessions,
    attempts: store.attempts,
    fixRequests: items.fixRequests,
    resolver: items.resolver,
    worktrees: repo.worktrees,
    branchNames: repo.branchNames,
    dispositionFor: dispositionReader(git, repoRoot),
    // The age floor, read once per candidate (the same two timestamps lib/oneoff/reaper.js reads
    // before it removes an orphan).
    recentFor: (target) => looksRecent({ git, repoRoot, ...target }, Number(now())),
  };
  await fillSessions(doc, ctx);
  ctx.owner = ownershipIndex(doc.sessions, repo.worktrees);
  await fillWorktrees(doc, ctx);
  await fillBranches(doc, ctx);
  fillCounts(doc, { worktreeTotal: repo.worktrees.length, branchTotal: repo.branchNames.length });
  if (withPlan) fillPlan(doc);
  doc.counts.fixRequests = {
    total: doc.workItems.fixRequests.length,
    open: doc.workItems.fixRequests.filter((request) => request.open).length,
  };

  log(`[oneoff-census] sessions=${doc.counts.sessions.total} open=${doc.counts.sessions.open} `
    + `worktrees=${doc.counts.worktrees.listed}/${doc.counts.worktrees.total} `
    + `branches=${doc.counts.branches.listed}/${doc.counts.branches.total}`);
  if (store.db) store.db.close();
  return doc;
}

/** Open the store read-only; a missing or unreadable file is a `note`, never a throw. */
function openStore(dbPath) {
  if (!fs.existsSync(dbPath)) {
    return { db: null, note: `no database at ${base(dbPath)} — the session half is empty (pass --db to point elsewhere)` };
  }
  try {
    return { db: new DatabaseSync(readOnlyUri(dbPath)), note: '' };
  } catch (error) {
    /* REPORT: `mode=ro` on a path that is not a database (or is not readable) fails here; the git half
       of the census is still worth printing, so it is a note rather than a fatal. */
    return { db: null, note: `${base(dbPath)} could not be opened read-only: ${messageOf(error)}` };
  }
}

/* ------------------------------------------------------------------ *
 * output
 * ------------------------------------------------------------------ */

/** The text tables. Basenames only — no machine name and no absolute path is ever printed. */
function renderText(doc) {
  const counts = doc.counts;
  const lines = [
    `oneoff-census (read-only) — repo=${base(doc.repo)} db=${base(doc.db)} base=${doc.base}`,
    `counts: sessions=${counts.sessions.total} open=${counts.sessions.open} closed=${counts.sessions.closed} `
      + `adoptable=${counts.sessions.adoptable} with_attempt=${counts.sessions.withAttempt}`,
    `counts: worktrees=${counts.worktrees.total} listed=${counts.worktrees.listed} spawn_family=${counts.worktrees.spawnFamily} `
      + `orphan=${counts.worktrees.orphan} dirty=${counts.worktrees.dirty}`,
    `counts: branches=${counts.branches.total} listed=${counts.branches.listed} spawn_family=${counts.branches.spawnFamily} `
      + `orphan=${counts.branches.orphan} unique=${counts.branches.unique}`,
    `counts: fix_requests=${counts.fixRequests.total} open=${counts.fixRequests.open}`,
  ];
  for (const text of doc.notes) lines.push(`note: ${text}`);
  lines.push('', 'sessions (queue-spawned, automatic root):');
  for (const session of doc.sessions) {
    lines.push(`  ${session.sessionId} open=${yesNo(session.open)} branch=${session.branch || '(none)'} `
      + `work=${session.workItem.workKind}:${session.workItem.workKey || '-'} work_state=${session.workItem.state} `
      + `worktree=${session.worktreeName || '(none)'} unique=${session.uniqueCount} dirty=${session.dirtyFiles} `
      + `attempt=${session.attempt ? session.attempt.state : '-'}`);
  }
  if (!doc.sessions.length) lines.push('  (none)');
  lines.push('', 'worktrees (spawn families and session-owned):');
  for (const entry of doc.worktrees) {
    lines.push(`  ${entry.name} branch=${entry.branch || '(none)'} spawn_family=${yesNo(entry.spawnFamily)} `
      + `owner=${entry.ownerSession || '-'} unique=${entry.uniqueCount} dirty=${entry.dirtyFiles}`);
  }
  if (!doc.worktrees.length) lines.push('  (none)');
  lines.push('', 'branches (spawn families and session-owned):');
  for (const entry of doc.branches) {
    lines.push(`  ${entry.name} spawn_family=${yesNo(entry.spawnFamily)} owner=${entry.ownerSession || '-'} `
      + `unique=${entry.uniqueCount} dirty=${entry.dirtyFiles}`);
  }
  if (!doc.branches.length) lines.push('  (none)');
  if (doc.plan.length) {
    lines.push('', "plan (what the reaper's first tick would do — nothing here is executed):");
    for (const row of doc.plan) {
      lines.push(`  ${row.kind} ${row.name} -> ${row.disposition} (${row.reason})`);
    }
    const tally = new Map();
    for (const row of doc.plan) tally.set(row.disposition, (tally.get(row.disposition) || 0) + 1);
    lines.push(`  plan counts: ${[...tally.entries()].sort().map(([key, value]) => `${key}=${value}`).join(' ')}`);
  }
  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

/** The repo the current directory is in, or the cwd itself when it is not a checkout. */
async function defaultRepo(git) {
  try {
    return stringOf(await git(['rev-parse', '--show-toplevel'], { cwd: process.cwd() })).trim() || process.cwd();
  } catch (error) {
    /* expected: the census may be run outside a repository; the git half then reports its own note and
       the database half still answers. */
    void error;
    return process.cwd();
  }
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n${usage()}\n`);
    return 2;
  }
  const opts = parsed.opts;
  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const repoRoot = path.resolve(opts.repo || await defaultRepo(runGitAsync));
  const dbPath = path.resolve(opts.db || path.join(getDataDir(), 'core.db'));
  const doc = await collect({
    repoRoot,
    dbPath,
    withPlan: opts.plan,
    log: (line) => { if (opts.json) process.stderr.write(`${line}\n`); },
  });
  if (opts.json) process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
  else process.stdout.write(renderText(doc));
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    /* REPORT: an unexpected throw is printed once, with the exit code the operator can act on. */
    process.stderr.write(`[oneoff-census] failed: ${messageOf(error)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, classifyName, planForSession, planForEntry, renderText, collect, readOnlyUri };
