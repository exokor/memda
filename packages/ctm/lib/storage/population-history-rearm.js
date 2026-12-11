'use strict';

// The OWNER/LOCAL transcript back-fill re-arm, extracted verbatim out of
// `lib/storage/population-history-store.js` (which is at its hard 1500-line file-size cap) so the
// store keeps only the ONE line that builds the op. Behaviour is byte-for-byte the store's old
// `rearmCandidates` + `rearmTranscriptFiles` + `requireRearmLimit` + `REARM_*` constants; the store
// injects the internals the op needs through `ctx` (see `createRearmTranscriptFiles`).
//
// RETIRED. No transcript file
// is shipped between machines any more, so there is nothing to re-arm. The op stays reachable (its
// route is a local maintenance write) but always refuses by NAME — `history_transcripts_disabled` —
// because the store's `featureEnabled('transcripts')` kind is pinned OFF (db/parts/01-sync-outbox.js).

// The OWNER/LOCAL transcript back-fill re-arm's own bounds (see `rearmTranscriptFiles`): a page of
// at most 5,000 sessions per call, defaulting to 2,000. Bounded so one call's INSERT burst stays a
// single short write transaction rather than a whole-table rewrite.
const REARM_MAX_LIMIT = 5000;
const REARM_DEFAULT_LIMIT = 2000;
// The two entity types whose `entityId` IS an `agent_sessions.agent_session_id` (lib/sync-transcript-file.js):
// a session with EITHER already journaled for this box has its manifest/bytes and needs no re-arm.
const REARM_TRANSCRIPT_ENTITY_TYPES = Object.freeze(['transcript_file', 'transcript_manifest']);

/**
 * Build the owner's `rearmTranscriptFiles` op bound to ONE store instance's internals. `ctx` carries
 * exactly the store closures the op reads and writes through — nothing else — so the op is the old
 * in-store function with its free variables named:
 *   handle, requireConfig, selfId, isPoolMember, historyError, inWriteTransaction,
 *   readSourceRow, writeSourceCursor, pendingFileCount, featureEnabled, flushWal, getTableDb, toInt.
 * Returns the `(args) => result` op.
 */
function createRearmTranscriptFiles(ctx) {
  const {
    handle,
    requireConfig,
    selfId,
    isPoolMember,
    historyError,
    inWriteTransaction,
    readSourceRow,
    writeSourceCursor,
    pendingFileCount,
    featureEnabled,
    flushWal,
    getTableDb,
    toInt,
  } = ctx;

  /** The re-arm's own page bound: 1..REARM_MAX_LIMIT, defaulting to REARM_DEFAULT_LIMIT. */
  function requireRearmLimit(value) {
    if (value === undefined || value === null) return REARM_DEFAULT_LIMIT;
    const limit = toInt(value, 0);
    if (limit < 1 || limit > REARM_MAX_LIMIT) {
      throw historyError('history_invalid', `limit must be 1..${REARM_MAX_LIMIT}`, { field: 'limit', limit });
    }
    return limit;
  }

  /**
   * The eligible session IDs for the transcript back-fill re-arm, from ONE consistent read. A session
   * qualifies when ALL hold:
   *   * it has an `agent_sessions` row with a real transcript path (`jsonl_path <> ''`) that was BORN
   *     HERE or whose origin is UNKNOWN (`origin_instance_id` NULL/''/this box) — a session that
   *     belongs to another box is never re-armed here;
   *   * at least one such agent row's `agent_session_id` has NO `transcript_file`/`transcript_manifest`
   *     entry from THIS box in the journal (that session's bytes were dropped by the shrink);
   *   * it is NOT already in the raw-file work list for (pool, self) — any state, so an already-`ok`
   *     row is never reset;
   *   * it is not a RUNNING session (`startup_tasks.status = 'running'`): the live producer copies on
   *     park/exit, not mid-run.
   *
   * The already-journaled agentSessionId set is built with ONE scan of this box's OWN transcript
   * entries — never a per-row `json_extract` subquery against the whole journal.
   */
  function rearmCandidates(db, pool, self) {
    if (typeof getTableDb !== 'function') {
      throw historyError('history_file_sources_unavailable', 'rearmTranscriptFiles needs a per-table resolver to read agent_sessions and startup_tasks', { poolId: pool });
    }
    const journaled = new Set();
    const entityList = REARM_TRANSCRIPT_ENTITY_TYPES.map(() => '?').join(', ');
    for (const row of db.prepare(`
      SELECT DISTINCT json_extract(entry_json, '$.entityId') AS entity_id
      FROM population_history_entries
      WHERE pool_id = ? AND source_instance_id = ? AND entity_type IN (${entityList})
    `).all(pool, self, ...REARM_TRANSCRIPT_ENTITY_TYPES)) {
      const id = row.entity_id === null || row.entity_id === undefined ? '' : String(row.entity_id);
      if (id) journaled.add(id);
    }
    const seeded = new Set(db.prepare(
      'SELECT session_id FROM population_history_file_seed WHERE pool_id = ? AND source_instance_id = ?',
    ).all(pool, self).map((row) => String(row.session_id)));
    const running = new Set();
    for (const row of getTableDb('startup_tasks').prepare(
      "SELECT ctm_session_id FROM startup_tasks WHERE status = 'running'",
    ).all()) {
      const id = String(row.ctm_session_id || '');
      if (id) running.add(id);
    }
    // `missing` is tri-state per session: `true` once ANY qualifying agent row lacks a journaled
    // transcript, `false` once a qualifying row HAS one (and never downgraded back).
    const missing = new Map();
    for (const row of getTableDb('agent_sessions').prepare(`
      SELECT DISTINCT ctm_session_id, agent_session_id FROM agent_sessions
      WHERE ctm_session_id <> '' AND jsonl_path <> ''
        AND (origin_instance_id IS NULL OR origin_instance_id = '' OR origin_instance_id = ?)
    `).all(self)) {
      const sessionId = String(row.ctm_session_id || '');
      if (!sessionId || missing.get(sessionId) === true) continue;
      const agentSessionId = String(row.agent_session_id || '');
      if (agentSessionId && journaled.has(agentSessionId)) {
        if (missing.get(sessionId) === undefined) missing.set(sessionId, false);
      } else {
        missing.set(sessionId, true);
      }
    }
    const out = [];
    for (const [sessionId, isMissing] of missing) {
      if (!isMissing || seeded.has(sessionId) || running.has(sessionId)) continue;
      out.push(sessionId);
    }
    // Ordered by session id so a LIMITED apply is deterministic and the next call resumes after it.
    out.sort();
    return out;
  }

  /**
   * RE-ARM the raw-file work list for sessions whose transcripts are ON DISK but whose transcript rows
   * an earlier core.db shrink dropped. The bootstrap `sessions` phase builds the work list from
   * `startup_tasks` ALONE (lib/storage/population-history-seed.js), so historical sessions
   * that are no longer startup tasks can never be re-seeded by the walk. This op recomputes the
   * eligible set from `agent_sessions` (see `rearmCandidates`) and enqueues ONE
   * `population_history_file_seed` row per session; `nextFileSeed`/`finishFileSeed` then drain it and
   * `settleSeed` flips this box's own source row back to done once the last job closes.
   *
   * IDEMPOTENT BY CONSTRUCTION. Only sessions with NO work-list row are candidates, so a second apply
   * enqueues nothing and an already-`ok` row is never reset. `dryRun` is the DEFAULT: it writes
   * nothing and reports the count, the number a limited apply would take, and the first five ids.
   *
   * Respects the `transcripts` producer switch: when it is OFF this refuses with
   * `history_transcripts_disabled` and writes nothing — never a silent no-op that reads as success.
   */
  function rearmTranscriptFiles(args = {}) {
    const db = handle();
    const { config } = requireConfig(db, args.poolId);
    const self = selfId();
    if (!self || !isPoolMember(self)) {
      throw historyError('history_not_configured', `this box (${self}) is not a member of pool ${config.assignment.poolId}`);
    }
    const pool = config.assignment.poolId;
    const limit = requireRearmLimit(args.limit);
    if (!featureEnabled('transcripts')) {
      throw historyError('history_transcripts_disabled', 'transcript syncing is switched off on this box; nothing was enqueued', { poolId: pool });
    }
    const dryRun = args.dryRun !== false;
    if (dryRun) {
      const candidates = rearmCandidates(db, pool, self);
      return {
        ok: true,
        poolId: pool,
        sourceInstanceId: self,
        dryRun: true,
        candidates: candidates.length,
        wouldEnqueue: Math.min(candidates.length, limit),
        sample: candidates.slice(0, 5),
      };
    }
    const outcome = inWriteTransaction(db, () => {
      const candidates = rearmCandidates(db, pool, self);
      let enqueued = 0;
      if (candidates.length) {
        const insert = db.prepare(`
          INSERT OR IGNORE INTO population_history_file_seed
            (pool_id, source_instance_id, session_id, state, error, attempts, updated_at)
          VALUES (?, ?, ?, 'pending', '', 0, ?)
        `);
        const now = Date.now();
        for (const sessionId of candidates) {
          if (enqueued >= limit) break;
          if (toInt(insert.run(pool, self, sessionId, now).changes, 0) > 0) enqueued += 1;
        }
        // Re-arm the seed cursor so the walk serves the files phase again and `settleSeed` can flip it
        // back to done once every job is `ok`. Only an ALREADY-DONE source is rewound; a source
        // mid-seed keeps its exact position.
        const source = readSourceRow(db, pool, self);
        if (source && source.seedDone) {
          writeSourceCursor(db, pool, self, { seedDone: false, seedPhase: 'files', seedCursor: '' });
        }
      }
      return { candidates: candidates.length, enqueued, pendingFiles: pendingFileCount(db, pool, self) };
    });
    flushWal();
    return {
      ok: true,
      dryRun: false,
      poolId: pool,
      sourceInstanceId: self,
      candidates: outcome.candidates,
      enqueued: outcome.enqueued,
      remaining: outcome.candidates - outcome.enqueued,
      pendingFiles: outcome.pendingFiles,
    };
  }

  return rearmTranscriptFiles;
}

module.exports = {
  createRearmTranscriptFiles,
  REARM_DEFAULT_LIMIT,
  REARM_MAX_LIMIT,
  REARM_TRANSCRIPT_ENTITY_TYPES,
};
