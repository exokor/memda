'use strict';

// The `oneoff_attempts` ledger — the durable record of every session the landing machinery
// spawned, and the single source of "is this attempt still live".
//
// THE ONE RULE THIS MODULE ENFORCES: transitions move FORWARD ONLY. The state machine is
//   spawning → running → ending → landed | superseded | dropped | escalated → reaped
// plus the one documented shortcut the door needs — a `dropping` end straight out of `spawning`
// (a spawn that never produced a session is `dropped/spawn_failed:<code>`), and the
// `spawning → dropped` resolution of a stale row. Nothing moves a row back: once a row is terminal it
// can only be reaped, and `reaped` is final.
//
// WHY THE SCHEMA IS ENSURED HERE. lib/migrations/v71-oneoff-attempts.js is an ensure-only module (no
// ladder step, the v64/v70 convention). This ledger is its one consumer, so the first write on a
// handle ensures the table — no boot hook, no ladder, nothing to keep in sync with server startup.
//
// ROW SHAPE. Readers get the raw snake_case row the SQLite table holds — `progress_at`, `branch_tip`,
// `hard_cap_at`, `state`, `work_keys` (the JSON TEXT), … — plus ONE decoded convenience member,
// `workKeys` (the parsed array). The later readers (lib/oneoff/progress.js, the reaper) spell the
// columns in snake_case, so decoding them here would only create a second spelling to keep aligned.
//
// EVERY METHOD IS ASYNC-SAFE CALLING NOTHING ASYNC: this is CTM main-thread code, and the handle is
// handed in by the caller (the door's production wiring resolves the core handle lazily). No
// `require('../db')` here, no fs, no clock of its own — `now()` is injected so a test drives time.

const crypto = require('node:crypto');

const { ensureOneOffAttempts } = require('../migrations/v71-oneoff-attempts');
const {
  ONEOFF_HARD_CAP_MS,
  ONEOFF_REASON_MAX,
  ONEOFF_LIVE_STATES,
  ONEOFF_TERMINAL_STATES,
  spawnerForFamily,
} = require('./constants');

/** Rank a state in the state-machine order. Live states are 0..2, terminal 3, `reaped` 4 (final). */
const STATE_RANK = Object.freeze({
  spawning: 0,
  running: 1,
  ending: 2,
  landed: 3,
  superseded: 3,
  dropped: 3,
  escalated: 3,
  reaped: 4,
});

function typedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

/** `oo_` + 16 lowercase hex. */
function defaultId() {
  return `oo_${crypto.randomBytes(8).toString('hex')}`;
}

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** Bounded integer: a caller's bad number must not poison the row (and must not throw on a read path). */
function intOf(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

function jsonText(value, fallback) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return fallback;
  try {
    return JSON.stringify(value);
  } catch {
    // HANDLE: a caller handed an unserialisable ladder/released payload. A ledger row must still be
    // written — the JSON columns are diagnostics, never a gate on the attempt's own record.
    return fallback;
  }
}

/**
 * Create the ledger over a db handle — `db` (an open handle) or `getDb` (a function resolving one
 * lazily, which is how CTM's production wiring reaches the core handle without opening a database at
 * boot). Exactly one of them is required.
 *
 * @param {{db?: object, getDb?: () => object, now?: () => number, idFactory?: () => string}} deps
 */
function createOneOffLedger({ db = null, getDb = null, now = Date.now, idFactory = defaultId } = {}) {
  if (!db && typeof getDb !== 'function') {
    throw new TypeError('createOneOffLedger: pass a db handle or a getDb function');
  }
  let resolved = db || null;
  if (typeof now !== 'function') throw new TypeError('createOneOffLedger: now must be a function');
  if (typeof idFactory !== 'function') throw new TypeError('createOneOffLedger: idFactory must be a function');

  /** The handle, resolved at most once per ledger, with the v71 schema ensured before first use. */
  function handle() {
    if (!resolved) {
      resolved = getDb();
      if (!resolved) throw typedError('oneoff_ledger_unavailable', 'no database handle is available for the one-off ledger');
    }
    // The ensure runs DDL, which a read-only handle refuses
    // (CTM_READONLY_HANDLE). The writable owner created the table already, so a read-only reader
    // skips the ensure and reads the existing table (a genuinely absent table answers "no such
    // table", the reader's own "no live/reaped rows" contract). Mirrors session-group-store's
    // `!handle.readonly` guard.
    if (resolved.readonly) return resolved;
    return ensureOneOffAttempts(resolved);
  }

  function nowMs() {
    return intOf(now(), Date.now());
  }

  /** The row for `id`, or null. */
  function rowOf(id) {
    return handle().prepare('SELECT * FROM oneoff_attempts WHERE id = ?').get(stringOf(id)) || null;
  }

  /** Require the row to exist; every mutator is a no-op on an unknown id ONLY when nothing is written. */
  function requireRow(id, operation) {
    const row = rowOf(id);
    if (!row) throw typedError('oneoff_not_found', `one-off attempt ${stringOf(id)} does not exist (${operation})`);
    return row;
  }

  function decode(row) {
    if (!row) return null;
    let workKeys = [];
    try {
      const parsed = JSON.parse(row.work_keys || '[]');
      if (Array.isArray(parsed)) workKeys = parsed;
    } catch {
      // HANDLE: a torn work_keys TEXT is an empty list for the reader, never a throw on a list path.
      workKeys = [];
    }
    return { ...row, workKeys };
  }

  function listOf(rows) {
    return rows.map((row) => decode(row));
  }

  /**
   * The INTENT row, written BEFORE any workspace or session exists. `hard_cap_at` is the
   * backstop, `progress_at`/`progress_kind='spawn'` seed the progress clock, and `spawner`
   * is derived from the family unless the caller names one.
   * @returns {{id: string}}
   */
  function intent({
    family,
    workKind,
    workKeys = [],
    landingRoot = '',
    repoRoot = '',
    ownerInstanceId = '',
    baseRef = 'main',
    hardCapMs = ONEOFF_HARD_CAP_MS,
    spawner = undefined,
    workLabel = '',
  } = {}) {
    const id = stringOf(idFactory());
    const at = nowMs();
    const cap = intOf(hardCapMs, ONEOFF_HARD_CAP_MS);
    handle().prepare(`INSERT INTO oneoff_attempts
      (id, family, work_kind, work_keys, landing_root, repo_root, owner_instance_id, ctm_session_id,
       worktree_path, branch, base_ref, state, terminal_state, reason, land_job_id, archive_ref,
       created_at, hard_cap_at, progress_at, progress_kind, branch_tip, ladder_json, spawner, work_label,
       ended_at, reaped_at, released_json)
      VALUES
      (@id, @family, @work_kind, @work_keys, @landing_root, @repo_root, @owner_instance_id, NULL,
       '', '', @base_ref, 'spawning', '', '', '', '',
       @created_at, @hard_cap_at, @progress_at, 'spawn', '', '{}', @spawner, @work_label,
       NULL, NULL, '{}')`)
      .run({
        id,
        family: stringOf(family),
        work_kind: stringOf(workKind),
        work_keys: jsonText(Array.isArray(workKeys) ? workKeys.map(stringOf) : [], '[]'),
        landing_root: stringOf(landingRoot),
        repo_root: stringOf(repoRoot),
        owner_instance_id: stringOf(ownerInstanceId),
        base_ref: stringOf(baseRef) || 'main',
        created_at: at,
        hard_cap_at: at + cap,
        progress_at: at,
        spawner: spawner === undefined ? spawnerForFamily(family) : stringOf(spawner),
        work_label: stringOf(workLabel),
      });
    return { id };
  }

  /**
   * The ADOPTION row — a session the queue spawned that has no ledger row (a spawn from
   * a build older than this ledger, or one whose intent row was lost) is recorded `family='adopted'` ONCE.
   *
   * WHY IT WRITES A `running` ROW DIRECTLY (not intent+bind): there is nothing left to wait for. The
   * session already exists and its workspace already exists — this is the record of the past, not the
   * intent for the future — so the row is born `running` and the reaper's ordinary steps take it from
   * there. The default `spawner` for the `adopted` family is still `''`
   * (`spawnerForFamily`, constants.js) — nobody in this feature spawned it — but a caller that KNOWS
   * which service it served passes one (the reaper derives `merge_queue`/`fleet_sync` from the work
   * kind), so the tree can group the row.
   *
   * IDEMPOTENT ON `ctm_session_id` (the column is UNIQUE): a second tick — or a second reaper in the
   * same process — inserts nothing and reads the existing row back, which is what the test asserts. The
   * `ON CONFLICT … DO NOTHING` makes that true under a race too, not only under a sequential re-read.
   *
   * An ORPHAN row (the orphan pass: a spawn-family branch/worktree with no session at all) has
   * `ctmSessionId = null`; SQLite treats NULLs as distinct, so those rows are never deduplicated by
   * this constraint — the orphan pass carries its own "no ledger row yet" rule instead.
   *
   * @param {{ctmSessionId?: string|null, family?: string, workKind?: string, workKeys?: string[],
   *          repoRoot?: string, landingRoot?: string, worktreePath?: string, branch?: string,
   *          workLabel?: string, baseRef?: string, ownerInstanceId?: string, hardCapMs?: number,
   *          spawner?: string}} adoption
   * @returns {object|null} the decoded row as stored
   */
  function adopt({
    ctmSessionId = null,
    family = 'adopted',
    workKind = 'unknown',
    workKeys = [],
    repoRoot = '',
    landingRoot = '',
    worktreePath = '',
    branch = '',
    workLabel = '',
    baseRef = 'main',
    ownerInstanceId = '',
    hardCapMs = ONEOFF_HARD_CAP_MS,
    spawner = undefined,
  } = {}) {
    const sessionId = stringOf(ctmSessionId).trim();
    const id = stringOf(idFactory());
    const at = nowMs();
    const cap = intOf(hardCapMs, ONEOFF_HARD_CAP_MS);
    handle().prepare(`INSERT INTO oneoff_attempts
      (id, family, work_kind, work_keys, landing_root, repo_root, owner_instance_id, ctm_session_id,
       worktree_path, branch, base_ref, state, terminal_state, reason, land_job_id, archive_ref,
       created_at, hard_cap_at, progress_at, progress_kind, branch_tip, ladder_json, spawner, work_label,
       ended_at, reaped_at, released_json)
      VALUES
      (@id, @family, @work_kind, @work_keys, @landing_root, @repo_root, @owner_instance_id, @ctm_session_id,
       @worktree_path, @branch, @base_ref, 'running', '', '', '', '',
       @created_at, @hard_cap_at, @progress_at, 'spawn', '', '{}', @spawner, @work_label,
       NULL, NULL, '{}')
      ON CONFLICT(ctm_session_id) DO NOTHING`)
      .run({
        id,
        family: stringOf(family) || 'adopted',
        work_kind: stringOf(workKind) || 'unknown',
        work_keys: jsonText(Array.isArray(workKeys) ? workKeys.map(stringOf) : [], '[]'),
        landing_root: stringOf(landingRoot),
        repo_root: stringOf(repoRoot),
        owner_instance_id: stringOf(ownerInstanceId),
        ctm_session_id: sessionId || null,
        worktree_path: stringOf(worktreePath),
        branch: stringOf(branch),
        base_ref: stringOf(baseRef) || 'main',
        created_at: at,
        hard_cap_at: at + cap,
        progress_at: at,
        spawner: spawner === undefined ? spawnerForFamily(family) : stringOf(spawner),
        work_label: stringOf(workLabel),
      });
    // Read back rather than trusting `id`: on a conflict the row that exists is the one the caller
    // must use (`beginEnd` by id), and its id is the earlier adoption's.
    return sessionId ? bySession(sessionId) : rowOf(id);
  }

  /** The row for one attempt id, or null (the orphan pass reads back what it just adopted). */
  function byId(id) {
    return decode(rowOf(stringOf(id)));
  }

  /**
   * The session exists — stamp its identity and move `spawning → running`. A row that is not
   * `spawning` is a caller bug (a second bind, or a bind after the resolution), never a silent
   * overwrite.
   */  function bind(id, { ctmSessionId, worktreePath = '', branch = '' } = {}) {
    const row = requireRow(id, 'bind');
    if (row.state !== 'spawning') {
      throw typedError('oneoff_not_spawning', `one-off attempt ${stringOf(id)} is ${row.state}, not spawning`);
    }
    handle().prepare(`UPDATE oneoff_attempts
      SET ctm_session_id = @ctm_session_id, worktree_path = @worktree_path, branch = @branch,
          state = 'running', progress_at = MAX(progress_at, @at), progress_kind = 'spawn'
      WHERE id = @id AND state = 'spawning'`)
      .run({
        id: stringOf(id),
        ctm_session_id: stringOf(ctmSessionId) || null,
        worktree_path: stringOf(worktreePath),
        branch: stringOf(branch),
        at: nowMs(),
      });
  }

  /**
   * The work item closed — `running → ending`. IDEMPOTENT: an `ending` row is left alone. A
   * terminal/reaped row is never moved backwards.
   */
  function beginEnd(id, { why = '' } = {}) {
    const row = requireRow(id, 'beginEnd');
    if (row.state === 'ending') return;
    if (!ONEOFF_LIVE_STATES.includes(row.state)) {
      throw typedError('oneoff_transition_invalid', `one-off attempt ${stringOf(id)} is terminal (${row.state}); it cannot end again`);
    }
    handle().prepare(`UPDATE oneoff_attempts
      SET state = 'ending', reason = CASE WHEN @why = '' THEN reason ELSE @why END,
          progress_at = MAX(progress_at, @at)
      WHERE id = @id`)
      .run({ id: stringOf(id), why: stringOf(why).slice(0, ONEOFF_REASON_MAX), at: nowMs() });
  }

  /**
   * The ONE terminal transition. `state` must be a terminal state and `reason` non-empty
   * (≤ ONEOFF_REASON_MAX) — an ending without a reason is the outbox anti-pattern this module exists
   * to remove. Ending an already-terminal row with the SAME state is a no-op (a retried tick); any
   * other move is refused.
   */
  function end(id, { state, reason, landJobId = '' } = {}) {
    const next = stringOf(state);
    if (!ONEOFF_TERMINAL_STATES.includes(next)) {
      throw typedError('oneoff_state_invalid', `one-off attempt ${stringOf(id)}: ${next || '(none)'} is not a terminal state`);
    }
    const text = stringOf(reason).trim();
    if (!text) throw typedError('oneoff_reason_required', `one-off attempt ${stringOf(id)} must end with a reason`);
    const row = requireRow(id, 'end');
    if (row.state === next) return;
    if (!ONEOFF_LIVE_STATES.includes(row.state)) {
      throw typedError('oneoff_transition_invalid', `one-off attempt ${stringOf(id)} is ${row.state}; it cannot end ${next}`);
    }
    handle().prepare(`UPDATE oneoff_attempts
      SET state = @state, terminal_state = @state, reason = @reason, land_job_id = @land_job_id,
          ended_at = @ended_at, progress_at = MAX(progress_at, @ended_at)
      WHERE id = @id AND state IN ('spawning','running','ending')`)
      .run({
        id: stringOf(id),
        state: next,
        reason: text.slice(0, ONEOFF_REASON_MAX),
        land_job_id: stringOf(landJobId),
        ended_at: nowMs(),
      });
  }

  /**
   * Step 5: the resources are gone — `terminal → reaped`, keeping `terminal_state` and recording
   * what was actually released (`{session, worktree, branch, archiveRef}`). A row that is not terminal
   * is never reaped ("we should not close them half way").
   */
  function markReaped(id, released = {}) {
    const row = requireRow(id, 'markReaped');
    if (!ONEOFF_TERMINAL_STATES.includes(row.state)) {
      throw typedError('oneoff_transition_invalid', `one-off attempt ${stringOf(id)} is ${row.state}; only a terminal attempt is reaped`);
    }
    handle().prepare(`UPDATE oneoff_attempts
      SET state = 'reaped', terminal_state = @terminal_state, released_json = @released_json,
          reaped_at = @reaped_at
      WHERE id = @id AND state = @terminal_state`)
      .run({
        id: stringOf(id),
        terminal_state: row.state,
        released_json: jsonText(released || {}, '{}'),
        reaped_at: nowMs(),
      });
  }

  /** Newer progress evidence for this attempt. MONOTONIC — `progress_at` never moves backwards. */
  function noteProgress(id, { at = undefined, kind = '', branchTip = undefined } = {}) {
    const row = requireRow(id, 'noteProgress');
    const seen = intOf(at, nowMs());
    const stamp = Math.max(seen, intOf(row.progress_at, 0));
    // @seen (not @stamp) is what decides the label: evidence that is OLDER than the row's stamp may not
    // relabel the newest evidence, even though it can still surface a branch tip the tick has not seen.
    handle().prepare(`UPDATE oneoff_attempts
      SET progress_at = @stamp,
          progress_kind = CASE WHEN @seen >= progress_at THEN @kind ELSE progress_kind END,
          branch_tip = CASE WHEN @branch_tip = '' THEN branch_tip ELSE @branch_tip END
      WHERE id = @id`)
      .run({
        id: stringOf(id),
        stamp,
        seen,
        kind: stringOf(kind),
        branch_tip: branchTip === undefined || branchTip === null ? '' : stringOf(branchTip),
      });
  }

  /** The ladder episode record (`{episodeStartedAt, rungs:[…], lastHookFailure:{…}}`). */
  function setLadder(id, ladderJson) {
    requireRow(id, 'setLadder');
    handle().prepare('UPDATE oneoff_attempts SET ladder_json = @ladder_json WHERE id = @id')
      .run({ id: stringOf(id), ladder_json: jsonText(ladderJson, '{}') });
  }

  /**
   * The archive ref holding this
   * attempt's unlanded commits, recorded the moment the ref is written and BEFORE the branch is
   * deleted. The reaper reads it back to stay idempotent — `git update-ref <ref> <sha> ''` is
   * create-only, so a retried release must never try to write the same ref twice.
   *
   * Monotonic like every other write here: an empty/whitespace ref is ignored (a release that has
   * not archived anything yet) and an already-recorded ref is never moved to a different one.
   */
  function setArchiveRef(id, ref) {
    const value = stringOf(ref).trim();
    if (!value) return;
    requireRow(id, 'setArchiveRef');
    handle().prepare(`UPDATE oneoff_attempts SET archive_ref = @ref
      WHERE id = @id AND archive_ref = ''`)
      .run({ id: stringOf(id), ref: value });
  }

  /**
   * The newest ENDED attempt that served `workKey` — the read the
   * spawners use to put "Prior attempt's commits: <archive ref or none>. It got stuck on: <reason>."
   * into the NEXT attempt's brief. Terminal AND reaped rows answer (a released attempt is still the
   * last attempt), newest first by `ended_at`; a work item that never had an attempt answers null.
   *
   * `work_keys` is a JSON array TEXT, so the match is the QUOTED key inside it (`%"<key>"%`) with an
   * ESCAPE clause: a work key may carry LIKE's own wildcards (a branch name with `_`, a `%`), and an
   * unescaped wildcard would widen the match to a different work item's row.
   *
   * @param {string} workKey a fix-request id or a `<base>..<tip>` sync key
   * @returns {object|null} the decoded row
   */
  function lastEndedFor(workKey) {
    const key = stringOf(workKey).trim();
    if (!key) return null;
    const pattern = `%"${key.replace(/[\\%_]/g, (char) => `\\${char}`)}"%`;
    const ended = [...ONEOFF_TERMINAL_STATES, 'reaped'];
    const placeholders = ended.map(() => '?').join(',');
    const row = handle().prepare(`SELECT * FROM oneoff_attempts
      WHERE state IN (${placeholders}) AND work_keys LIKE ? ESCAPE '\\'
      ORDER BY COALESCE(ended_at, 0) DESC, created_at DESC LIMIT 1`)
      .get(...ended, pattern);
    return decode(row || null);
  }

  /** The attempt a session belongs to, or null (the adoption check reads this). */
  function bySession(ctmSessionId) {
    const id = stringOf(ctmSessionId);
    if (!id) return null;
    return decode(handle().prepare('SELECT * FROM oneoff_attempts WHERE ctm_session_id = ?').get(id) || null);
  }

  /** The live rows (the tree, the reaper's work list). */
  function open({ states = ONEOFF_LIVE_STATES } = {}) {
    const wanted = (Array.isArray(states) ? states : ONEOFF_LIVE_STATES).map(stringOf);
    if (!wanted.length) return [];
    const placeholders = wanted.map(() => '?').join(',');
    const rows = handle()
      .prepare(`SELECT * FROM oneoff_attempts WHERE state IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...wanted);
    return listOf(rows);
  }

  /** Terminal rows whose grace has expired and that are not reaped yet (the retry set). */
  function terminalUnreaped({ olderThanMs = 0 } = {}) {
    const cutoff = nowMs() - Math.max(0, intOf(olderThanMs, 0));
    const placeholders = ONEOFF_TERMINAL_STATES.map(() => '?').join(',');
    const rows = handle()
      .prepare(`SELECT * FROM oneoff_attempts
        WHERE state IN (${placeholders}) AND COALESCE(ended_at, 0) <= ?
        ORDER BY COALESCE(ended_at, 0) ASC`)
      .all(...ONEOFF_TERMINAL_STATES, cutoff);
    return listOf(rows);
  }

  return {
    intent, bind, beginEnd, end, markReaped, noteProgress, setLadder, bySession, open, terminalUnreaped,
    // The adoption row for a queue-spawned session the ledger never recorded
    // (and, with a null session, the orphan pass's own row). Its own comment above says why it is born
    // `running` and why it is idempotent.
    adopt,
    // Read one row back by id — what the orphan pass needs after `adopt` (the row it must
    // release), and the reader `bySession` already gives for the session-keyed case.
    byId,
    // The archive ref, written before the branch is deleted. The ONLY method this
    // package adds to the API — see its own comment.
    setArchiveRef,
    // The last ended attempt for a work item — what the next
    // attempt's brief needs to know.
    lastEndedFor,
  };
}

/**
 * The ONE sentence an attempt's next brief carries when the previous attempt on the same
 * work item got STUCK — the archive ref holding its unlanded commits (or `none`) and the reason it
 * ended. `''` for any other ending (a landed/superseded attempt has nothing to warn about).
 *
 * The shape is fixed, verbatim: "Prior attempt's commits: <archive ref or none>. It got stuck
 * on: <reason>."  Nothing here names a machine, a user or a path.
 * @param {object|null} row a row from lastEndedFor()
 * @returns {string}
 */
function priorAttemptLine(row) {
  if (!row) return '';
  const reason = stringOf(row.reason);
  const stuck = reason.startsWith('stuck:') || reason.startsWith('loop:') || reason === 'hard_cap';
  if (!stuck) return '';
  return `Prior attempt's commits: ${stringOf(row.archive_ref) || 'none'}. It got stuck on: ${reason}.`;
}

/**
 * The line for the NEWEST stuck attempt among `workKeys`, or `''`. The spawners' one call: a brief is
 * built from the work item alone, so this is the only cross-attempt fact it carries.
 * @param {object|null} ledger
 * @param {string[]} workKeys
 * @returns {string}
 */
function priorAttemptNoteOf(ledger, workKeys) {
  if (!ledger || typeof ledger.lastEndedFor !== 'function') return '';
  for (const key of Array.isArray(workKeys) ? workKeys : []) {
    const value = stringOf(key).trim();
    if (!value) continue;
    let row = null;
    try {
      row = ledger.lastEndedFor(value);
    } catch {
      // expected: an unreadable ledger read must never fail a spawn — the brief simply omits the line
      row = null;
    }
    const line = priorAttemptLine(row);
    if (line) return line;
  }
  return '';
}

module.exports = { createOneOffLedger, defaultId, STATE_RANK, priorAttemptLine, priorAttemptNoteOf };
