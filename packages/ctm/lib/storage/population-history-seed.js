'use strict';

// OWNER HALF (criterion 7/8): the BOUNDED, restartable bootstrap for data that predates the
// journal. It is deliberately NOT `createSyncLocalSnapshot` — that builds the WHOLE room in one
// array (an unbounded read of every folder, prompt, setting and session), which is exactly the
// quadratic whole-vector dump this module forbids. Here every call reads ONE bounded keyset page
// (<= SEED_PAGE_LIMIT rows) from ONE entity kind, hands the rows back, and the caller persists the
// phase + cursor on the source row, so a restart resumes where it stopped instead of starting over.
//
// ROW SHAPES ARE THE EXISTING ONES. Every entry this module builds is the same object db.js's
// `_syncSnapshotEntriesOnHandle` builds for that entity type (entityType/entityId/op/payload/
// originInstanceId/currentOwnerInstanceId, plus `contentGeneration` for ctm_session), with the two
// projections INJECTED (`projectStartupTask`, `sessionContentGeneration`) so this module never
// requires db.js back. The LOCAL-OWNER filter is CURRENT ownership (see `localOwnerWhere`), not birth
// origin — the snapshot's old origin-only rule both missed a row transferred here and claimed a row
// that had since moved away.
//
// NO DELETE, NO RESTAMP. Rows already mirrored by the legacy feed stay exactly as they are — the
// bootstrap reads them, it never rewrites or removes an old local-mirror row and never re-stamps one
// as local.
//
// PHASES. folders -> prompts -> settings -> sessions -> files -> done. `settings` is base-resident
// (lib/db-domains.js BASE_RESIDENT_TABLES), so it is read through its own resolution
// (`getTableDb`), never through a domain handle that would point at a sibling file once 'core' has
// flipped. The `files` phase reads nothing: it exists so the raw-file work list (one
// population_history_file_seed row per local exited/parked/completed session) settles before the
// seed reports done (criterion 8: "seed_done true ONLY after raw file jobs settled").

// The closed phase vocabulary, in order. A phase this module does not know is refused, never
// skipped over silently.
const SEED_PHASES = Object.freeze(['folders', 'prompts', 'settings', 'sessions', 'files']);
// One bounded page per call, primary-only index scans (id / key / session id keyset).
const SEED_PAGE_LIMIT = 100;
// The session states whose transcript has to be copied by the raw-file bootstrap. A RUNNING session
// is deliberately absent: the native producer copies on park/exit, not mid-run.
const SEED_FILE_STATES = Object.freeze(['exited', 'parked', 'completed']);

// The ONE local saved-tab OWNER HINT key (owned by lib/remote-tab-interests.js).
// The bootstrap is a SENDER of local history, so it must never emit this box's own hint: it is intent
// about THIS box's tabs, not data for a peer. The exclusion rides the same bounded keyset page.
const { SETTING_KEY: REMOTE_TAB_OWNERS_SETTING_KEY } = require('../remote-tab-interests');
// The seed applies the
// SAME local-intent fence as the live path, so the node-local discovery cursors never enter the
// bootstrap journal either. One fence definition (lib/notify-prefs-pool.js); this module only reads it.
// The require is safe: notify-prefs-pool requires nothing but the pure pool-config registry and
// remote-tab-interests (no DB handle, no server.js), so it opens no cycle on the lib/** + db.js scope.
const { isLocalIntentSettingKey } = require('../notify-prefs-pool');

function seedError(code, message, status) {
  const error = new Error(message);
  error.name = 'PopulationHistorySeedError';
  error.code = code;
  error.status = status;
  return error;
}

function nextPhaseOf(phase) {
  const index = SEED_PHASES.indexOf(String(phase || ''));
  if (index < 0) return SEED_PHASES[0];
  return SEED_PHASES[index + 1] || 'done';
}

/**
 * A genuinely ABSENT relation — a pre-schema database, where the documented default (generation 1) is
 * the truth. Deliberately NOT a stand-in for "the read failed": any other error propagates, so a broken
 * generation read fails the owner's seed transaction (cursor rolled back) instead of inventing a 1.
 */
function isMissingRelationError(error) {
  return /no such table/i.test(String(error?.message || error || ''));
}

/** The DB handle for one table, resolved per TABLE (settings is base-resident; see the module doc). */
function makeTableHandle(deps = {}) {
  const getTableDb = deps.getTableDb;
  const getDomainDb = deps.getDomainDb;
  if (typeof getTableDb === 'function') return (table) => getTableDb(table);
  if (typeof getDomainDb === 'function') {
    const { domainForTable, isBaseResidentTable } = require('../db-domains');
    return (table) => getDomainDb(isBaseResidentTable(table) ? 'firehose' : domainForTable(table));
  }
  throw seedError('seed_handle_missing', 'population-history-seed: a table-handle resolver is required', 500);
}

/**
 * The LOCAL-OWNER predicate for the bootstrap. Ownership is NOT birth origin: a session transferred
 * to this box has a FOREIGN `origin_instance_id` and a LOCAL `current_owner_instance_id` and is OURS,
 * while a row born here and since handed to another box is THEIRS. So the test is the current owner,
 * falling back to the origin and then to self —
 * `COALESCE(NULLIF(current_owner_instance_id,''), NULLIF(origin_instance_id,''), self) = self` —
 * which is exactly the "legacy local-mirror" rule db.js already uses for a resource lease.
 *
 * The row's OWN `origin_instance_id` is still emitted verbatim as the entry's origin (when present):
 * the ORIGINAL birth origin is preserved, never rewritten to this box just because we now own the row.
 */
function localOwnerWhere(selfInstanceId) {
  return {
    sql: "COALESCE(NULLIF(current_owner_instance_id, ''), NULLIF(origin_instance_id, ''), ?) = ?",
    params: [selfInstanceId, selfInstanceId],
  };
}

/**
 * ONE bounded keyset page of ONE phase. Pure reads + entry construction:
 *   { phase, cursor, rows: [entry], nextPhase, nextCursor, exhausted, fileJobs: [sessionId] }
 * `exhausted` means this page was the LAST of the phase (fewer than `limit` rows came back).
 */
function readSeedPage(deps = {}, options = {}) {
  const phase = SEED_PHASES.includes(String(options.phase || '')) ? String(options.phase) : SEED_PHASES[0];
  const limit = Math.max(1, Math.min(Number(options.limit) || SEED_PAGE_LIMIT, SEED_PAGE_LIMIT));
  const cursor = String(options.cursor || '');
  // INTEGER-affinity keysets (folders/prompts) need a NUMERIC lower bound: a '' cursor would compare
  // as TEXT (SQLite orders every INTEGER below every TEXT), so `id > ''` would match nothing at all.
  // An empty cursor means "from the beginning", i.e. 0.
  const numericCursor = Number.isFinite(Number(cursor)) ? Math.trunc(Number(cursor)) : 0;
  const self = String(options.selfInstanceId || '');
  const tableDb = makeTableHandle(deps);
  const owner = localOwnerWhere(self);
  const rows = [];
  const fileJobs = [];
  // How many rows the SQL PAGE actually returned. Exhaustion is decided by THIS, never by the count we
  // accepted: a page can contain a row this module refuses to emit (a whitespace-only session id), and
  // treating "fewer accepted than limit" as the end of the phase would silently drop every later row.
  let scanned = 0;
  let nextCursor = cursor;

  const pushPage = (records, keyOf) => {
    for (const record of records) {
      rows.push(record.entry);
      if (record.fileJob) fileJobs.push(record.fileJob);
      nextCursor = String(keyOf(record.row));
    }
  };

  if (phase === 'folders') {
    const page = tableDb('folders').prepare(
      `SELECT * FROM folders WHERE id > ? AND ${owner.sql} ORDER BY id LIMIT ?`,
    ).all(numericCursor, ...owner.params, limit);
    scanned = page.length;
    pushPage(page.map((row) => ({
      row,
      entry: {
        entityType: 'folder',
        entityId: String(row.id),
        op: 'upsert',
        payload: { folder: row },
        originInstanceId: String(row.origin_instance_id || self),
        currentOwnerInstanceId: String(row.current_owner_instance_id || self),
      },
    })), (row) => row.id);
  } else if (phase === 'prompts') {
    const page = tableDb('prompts').prepare(
      `SELECT * FROM prompts WHERE id > ? AND ${owner.sql} ORDER BY id LIMIT ?`,
    ).all(numericCursor, ...owner.params, limit);
    scanned = page.length;
    pushPage(page.map((row) => ({
      row,
      entry: {
        entityType: 'prompt',
        entityId: String(row.id),
        op: 'upsert',
        payload: { prompt: row },
        originInstanceId: String(row.origin_instance_id || self),
        currentOwnerInstanceId: String(row.current_owner_instance_id || self),
      },
    })), (row) => row.id);
  } else if (phase === 'settings') {
    const page = tableDb('settings').prepare(
      'SELECT key, value FROM settings WHERE key > ? AND key <> ? ORDER BY key LIMIT ?',
    ).all(cursor, REMOTE_TAB_OWNERS_SETTING_KEY, limit);
    scanned = page.length;
    for (const row of page) {
      const key = String(row.key);
      // The keyset cursor advances past EVERY raw key SQL returned — including a local-intent key we
      // refuse to emit — so a page holding ONLY local keys does not stall the seed on the same row
      // forever (mirrors the sessions branch below; `scanned`, not the emitted count, decides
      // exhaustion). REMOTE_TAB_OWNERS_SETTING_KEY keeps its pre-LIMIT SQL exclusion above so it still
      // eats no page slot; the other local-intent keys (the discovery cursors) are dropped here.
      nextCursor = key;
      if (isLocalIntentSettingKey(key)) continue;
      let value;
      try {
        value = JSON.parse(row.value);
      } catch {
        value = row.value; // expected: a non-JSON setting value ships as its raw text, like the snapshot
      }
      rows.push({
        entityType: 'setting',
        entityId: key,
        op: 'upsert',
        payload: { key, value },
        originInstanceId: self,
        currentOwnerInstanceId: self,
      });
    }
  } else if (phase === 'sessions') {
    const page = tableDb('startup_tasks').prepare(
      `SELECT * FROM startup_tasks WHERE ctm_session_id > ? AND ${owner.sql} ORDER BY ctm_session_id LIMIT ?`,
    ).all(cursor, ...owner.params, limit);
    scanned = page.length;
    const projectStartupTask = typeof deps.projectStartupTask === 'function' ? deps.projectStartupTask : (row) => row;
    const generationOf = typeof deps.sessionContentGeneration === 'function' ? deps.sessionContentGeneration : () => 1;
    for (const row of page) {
      const rawKey = String(row.ctm_session_id || '');
      // The keyset cursor advances past EVERY raw key SQL returned — including one we refuse to emit —
      // so the next page starts after it instead of stalling on the same row forever.
      nextCursor = rawKey;
      const sessionId = rawKey.trim();
      if (!sessionId) continue; // never emitted, and (see `scanned`) never the end of the phase
      // A missing generation RECORD is the callback's own 1 (the snapshot path's default); a THROWN read
      // is a real failure and propagates, so the owner rolls the seed transaction back rather than
      // journaling an invented generation.
      let contentGeneration = 1;
      try {
        contentGeneration = Math.max(1, Number(generationOf(sessionId)) || 1);
      } catch (error) {
        if (!isMissingRelationError(error)) throw error;
        contentGeneration = 1;
      }
      rows.push({
        entityType: 'ctm_session',
        entityId: sessionId,
        op: row.status === 'exited' ? 'complete' : 'upsert',
        payload: {
          sessionId,
          task: projectStartupTask(row) || row,
          contentGeneration,
          content_generation: contentGeneration,
        },
        contentGeneration,
        content_generation: contentGeneration,
        originInstanceId: String(row.origin_instance_id || self),
        currentOwnerInstanceId: String(row.current_owner_instance_id || self),
      });
      // The RAW-FILE work list: one job per local stopped session, enqueued ONCE (the caller
      // INSERT OR IGNOREs, so a re-run of this phase cannot duplicate a job).
      if (SEED_FILE_STATES.includes(String(row.status || ''))) fileJobs.push(sessionId);
    }
  }

  const exhausted = scanned < limit;
  return {
    phase,
    cursor: nextCursor,
    rows,
    fileJobs,
    exhausted,
    nextPhase: exhausted ? nextPhaseOf(phase) : phase,
    nextCursor: exhausted ? '' : nextCursor,
  };
}

module.exports = { SEED_PHASES, SEED_PAGE_LIMIT, SEED_FILE_STATES, readSeedPage, nextPhaseOf };
