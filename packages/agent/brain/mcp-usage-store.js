'use strict';

// MCP tool-usage store —
// brain/mcp-usage-store.js.
//
// `mcp_tool_usage` (migration 89) is the one record of how often each Memda MCP tool
// is called: one row per (day, tool, client), written by lib/mcp-usage.js's 60 s batcher
// through brain.js's `upsertMcpToolUsage`. The System surface shows it as a table, and
// that table is this read: one grouped page over a day window.
//
// The window is INCLUSIVE of today and `days` counts days, so `days: 30` on
// 2026-10-18 starts at 2026-09-19 — 30 rows of `day` at most. `days` is clamped to
// 1..90 here (the single authority for the clamp: the HTTP layer passes the query value
// straight through), and `now` is a test seam for the window edge.
//
// Adds
// `mcp_tool_outcomes` (migration 108) beside it: the same day window, grouped by
// tool/client/surface/outcome/reason. `upsertMcpToolUsage` writes BOTH aggregates in ONE
// transaction, so a rejected write can never land half a flush.
//
// Adds the THIRD
// aggregate to that one transaction: `memory_read_member_outcomes` (migration 111), the durable
// per-member memory-read ledger lib/population-readthrough.js's fan-out/read-through wrappers
// record into through lib/mcp-usage.js. Nothing here reads it yet.
//
// Adds the FOURTH aggregate to
// the same transaction: `memory_note_exposure` (migration 116), the per-(day, surface, note_id, proof)
// count of which notes recall returned and how many of those returns repeated a note this process had
// already returned to that session. Host-local by design — like the other three, it is machine
// telemetry and is not replicated or brain-synced.
//
// The `breakdown` page is deliberately bounded (BREAKDOWN_LIMIT grouped rows, ordered by
// call volume) because it is a diagnostic view, not a complete export — the legacy `rows`
// totals above are never truncated by that bound.
//
// Factory name matters: tests/brain-module-deps-closure.test.js only recognises factory
// deps when the factory matches /function create\w+Module({...})/.

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 30;
const MIN_DAYS = 1;
const MAX_DAYS = 90;
// An explicit diagnostic page bound for the semantic breakdown (bounded telemetry).
const BREAKDOWN_LIMIT = 1000;

// 'YYYY-MM-DD' UTC — the same day key lib/mcp-usage.js writes with.
function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function clampDays(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_DAYS;
  return Math.min(Math.max(Math.trunc(n), MIN_DAYS), MAX_DAYS);
}

function createMcpUsageStoreModule({ getDb }) {
  /**
   * Tool-usage rows over the last `days` days (today inclusive), one row per tool,
   * ordered by call volume desc then tool name for a stable order.
   *
   * @param {{ days?: number, now?: number }} [options]
   * @returns {{ rows: Array<{tool: string, calls: number, errors: number, total_ms: number, avg_ms: number}>, since_day: string, breakdown: Array<{tool: string, client: string, surface: string, outcome: string, reason: string, calls: number, total_ms: number}> }}
   */
  function getMcpToolUsage({ days, now } = {}) {
    const windowDays = clampDays(days);
    const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const sinceDay = utcDay(nowMs - (windowDays - 1) * DAY_MS);
    const rows = getDb()
      .prepare(`
        SELECT tool,
               SUM(calls) AS calls,
               SUM(errors) AS errors,
               SUM(total_ms) AS total_ms
          FROM mcp_tool_usage
         WHERE day >= ?
         GROUP BY tool
         ORDER BY calls DESC, tool ASC
      `)
      .all(sinceDay)
      .map((row) => {
        const calls = Number(row.calls) || 0;
        return {
          tool: row.tool,
          calls,
          errors: Number(row.errors) || 0,
          total_ms: Number(row.total_ms) || 0,
          avg_ms: calls > 0 ? Math.round((Number(row.total_ms) || 0) / calls) : 0,
        };
      });
    // Diagnostic page over the semantic buckets — same inclusive window, bounded, and
    // ordered so a reader sees the busiest combinations first (ties broken deterministically).
    const breakdown = getDb()
      .prepare(`
        SELECT tool, client, surface, outcome, reason,
               SUM(calls) AS calls,
               SUM(total_ms) AS total_ms
          FROM mcp_tool_outcomes
         WHERE day >= ?
         GROUP BY tool, client, surface, outcome, reason
         ORDER BY calls DESC, tool ASC, client ASC, surface ASC, outcome ASC, reason ASC
         LIMIT ?
      `)
      .all(sinceDay, BREAKDOWN_LIMIT)
      .map((row) => ({
        tool: row.tool,
        client: row.client,
        surface: row.surface,
        outcome: row.outcome,
        reason: row.reason,
        calls: Number(row.calls) || 0,
        total_ms: Number(row.total_ms) || 0,
      }));
    return { rows, since_day: sinceDay, breakdown };
  }

  /**
   * The ONE writer of every usage aggregate (migration 89's legacy totals, migration 108's
   * semantic buckets, migration 111's per-member memory-read ledger and migration 116's per-note
   * exposure counters), inside ONE transaction.
   *
   * Additive upsert on every side, so concurrent flushers cannot lose counts. The later arguments
   * are optional — an existing single-array or two-array caller keeps working, and the aggregates it
   * does not pass simply stay untouched. Each aggregate PREPARES its statement lazily, so a caller
   * that passes only the aggregates it owns never needs the others' tables to exist.
   *
   * @param {Array<{day: string, tool: string, client?: string, calls?: number, errors?: number, total_ms?: number}>} rows
   * @param {Array<{day: string, tool: string, client?: string, surface?: string, outcome?: string, reason?: string|null, calls?: number, total_ms?: number}>} [outcomeRows]
   * @param {Array<{day: string, operation: string, member: string, role: string, outcome: string, code?: string, calls?: number, total_ms?: number}>} [memberRows]
   * @param {Array<{day: string, surface: string, note_id: string, proof: string, returned?: number, repeat_returned?: number, last_returned_at?: string}>} [exposureRows]
   * @returns {number} aggregate rows written (legacy + semantic + member + exposure)
   */
  function upsertMcpToolUsage(rows, outcomeRows = [], memberRows = [], exposureRows = []) {
    const legacyRows = Array.isArray(rows) ? rows : [];
    const bucketRows = Array.isArray(outcomeRows) ? outcomeRows : [];
    const ledgers = Array.isArray(memberRows) ? memberRows : [];
    const exposures = Array.isArray(exposureRows) ? exposureRows : [];
    if (legacyRows.length === 0 && bucketRows.length === 0 && ledgers.length === 0 && exposures.length === 0) return 0;
    const db = getDb();
    let written = 0;
    db.transaction(() => {
      if (legacyRows.length > 0) {
        const insertLegacy = db.prepare(`
          INSERT INTO mcp_tool_usage(day,tool,client,calls,errors,total_ms) VALUES (?,?,?,?,?,?)
          ON CONFLICT(day,tool,client) DO UPDATE SET calls=calls+excluded.calls, errors=errors+excluded.errors, total_ms=total_ms+excluded.total_ms
        `);
        for (const row of legacyRows) {
          if (!row || !row.day || !row.tool) continue;
          insertLegacy.run(String(row.day), String(row.tool), String(row.client || ''),
            Number(row.calls) || 0, Number(row.errors) || 0, Number(row.total_ms) || 0);
          written += 1;
        }
      }
      if (bucketRows.length > 0) {
        const insertOutcome = db.prepare(`
          INSERT INTO mcp_tool_outcomes(day,tool,client,surface,outcome,reason,calls,total_ms) VALUES (?,?,?,?,?,?,?,?)
          ON CONFLICT(day,tool,client,surface,outcome,reason) DO UPDATE SET calls=calls+excluded.calls, total_ms=total_ms+excluded.total_ms
        `);
        for (const row of bucketRows) {
          if (!row || !row.day || !row.tool) continue;
          const reason = row.reason === null || row.reason === undefined ? '' : String(row.reason);
          insertOutcome.run(String(row.day), String(row.tool), String(row.client || ''), String(row.surface || ''),
            String(row.outcome || ''), reason, Number(row.calls) || 0, Number(row.total_ms) || 0);
          written += 1;
        }
      }
      if (ledgers.length > 0) {
        const insertMember = db.prepare(`
          INSERT INTO memory_read_member_outcomes(day,operation,member,role,outcome,code,calls,total_ms) VALUES (?,?,?,?,?,?,?,?)
          ON CONFLICT(day,operation,member,role,outcome,code) DO UPDATE SET calls=calls+excluded.calls, total_ms=total_ms+excluded.total_ms
        `);
        for (const row of ledgers) {
          if (!row || !row.day || !row.operation || !row.member) continue;
          insertMember.run(String(row.day), String(row.operation), String(row.member), String(row.role || ''),
            String(row.outcome || ''), row.code === null || row.code === undefined ? '' : String(row.code),
            Number(row.calls) || 0, Number(row.total_ms) || 0);
          written += 1;
        }
      }
      // The per-note exposure counters. `returned`/`repeat_returned` add (so a
      // rejected flush merged back and retried cannot lose a return, and two flushers cannot double
      // it), while `last_returned_at` is REPLACED — it is the instant of the newest return, not a sum.
      if (exposures.length > 0) {
        const insertExposure = db.prepare(`
          INSERT INTO memory_note_exposure(day,surface,note_id,proof,returned,repeat_returned,last_returned_at) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(day,surface,note_id,proof) DO UPDATE SET returned=returned+excluded.returned, repeat_returned=repeat_returned+excluded.repeat_returned, last_returned_at=excluded.last_returned_at
        `);
        for (const row of exposures) {
          if (!row || !row.day || !row.surface || !row.note_id || !row.proof) continue;
          const at = row.last_returned_at ? String(row.last_returned_at) : new Date().toISOString();
          insertExposure.run(String(row.day), String(row.surface), String(row.note_id), String(row.proof),
            Number(row.returned) || 0, Number(row.repeat_returned) || 0, at);
          written += 1;
        }
      }
    })();
    return written;
  }

  return { getMcpToolUsage, upsertMcpToolUsage };
}

module.exports = createMcpUsageStoreModule;
