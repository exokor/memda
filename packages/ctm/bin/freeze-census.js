#!/usr/bin/env node
'use strict';

// The freeze-census SLO instrument.
//
// SLO this script measures, and the goal it is against: "episodes>=30s" pairs each
// `client-terminal-input-readiness-changed` false reading (the composer went unable
// to accept input) with the NEXT true reading for that session (input came back),
// and reports every such episode whose duration was >= 30s. That pairing is the
// signal: an automated count of how long input stayed unavailable after it was
// reported unreachable. As the freeze instrumentation improves, this number should
// COLLAPSE toward zero over time; a rising or flat count means a regression, not a
// tuning target to raise. Run this weekly (or after any change lands) and
// compare against the previous run's `episodes>=30s` count.
//
// Second signal (additive, does not replace the first): counts
// `terminal-authority-divergence` rows whose `lockedSinceMs` field is >= 30000 --
// the SERVER's own independent view of a long-locked input, cross-checked against the
// client's self-reported readiness episodes above. Old rows written before
// `lockedSinceMs` existed simply have no such field; `json_extract` returns NULL for
// them, which the >= 30000 comparison excludes on its own -- no explicit "does this
// row have this field" branch is needed, and no such row is miscounted.
//
// READ-ONLY, ALWAYS: opens with `{ readonly: true, fileMustExist: true }` -- never
// creates a DB, never writes, never touches journal_mode (this project's hard rule:
// never mutate journal_mode on a readonly connection against a WAL db). Refuses to run
// at all if the resolved path does not exist.
//
// Usage: node bin/freeze-census.js [dbPath] [windowDays] [--db <path>] [--days N]
//   dbPath      default: ~/.memda/data/telemetry.db (positional, or --db/--db=)
//   windowDays  default: 7 (accepts a bare number or e.g. "7d"; positional, or --days/--days=)
//
// The additive
// `--fleet` section, folded in from the portable read-only census. It prints,
// per UTC day, the keystroke tail (weighted p50/p95/p99 + max key-to-paint), the typing-minute
// main-loop block bands, the named-vs-unknown top-blocker split, the slow-interaction paint-stamp
// split, and (once a sibling change writes them) the `mainloop-stall` rows. `--json` prints the same
// numbers as one JSON object instead of the human tables. Every mode without `--fleet` is
// byte-for-byte the mode that existed before (the new flags default OFF; nothing is reordered).
//   node bin/freeze-census.js --fleet --db <telemetry.db> [--days 7] [--json]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// better-sqlite3 is loaded lazily: FREEZE_EVENT_TABLE is the read-registry the
// detector-reader lint and its unit test import, and neither should need the native driver just to
// read the table. Every path that opens a database calls openDatabase() first.
let Database = null;
function openDatabase(dbPath) {
  if (!Database) Database = require('better-sqlite3');
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}
// Enforcement (terminal-flap-regression): event names + the overlay-flap-storm
// window/threshold come from lib/reconnect-diag-log.js, the SAME module that decides what gets a
// [reconnect-diag] log line in production -- a rename there breaks this script loudly (missing
// export) instead of silently reporting zero for a signal that actually renamed underneath it.
const {
  GEOMETRY_OWNER_REVOKED_EVENT,
  STORM_EVENT,
  STORM_WINDOW_MS,
  STORM_THRESHOLD,
} = require('../lib/kernel');

// The freeze-family events this instrument owns, each with its reader.
// bin/freeze-detector-reader-lint.js treats this table as the SOLE read source (a name emitted in
// the tree is "read" iff it is here, else it must be baselined); `--events` counts every name here
// over the window, so registration is a real reader. The six "written and read by nothing"
// detectors are the rows added below; their emit sites are untouched.
const FREEZE_EVENT_TABLE = [
  // --- freeze-family events bin/freeze-census.js itself reads (the instrument's own queries) ---
  { name: 'typing-latency-rollup', reader: 'freeze-census.js runFleetCensus (keystroke tail)' },
  { name: 'typing-interaction-slow', reader: 'freeze-census.js runFleetCensus (slow-row split)' },
  { name: 'state-sync-ack-stall', reader: 'freeze-census.js runCensus' },
  { name: 'state-sync-nack-blocked', reader: 'freeze-census.js runCensus' },
  { name: 'client-state-sync-apply-pipeline-stalled', reader: 'freeze-census.js runCensus' },
  { name: 'client-terminal-bootstrap-delta-refused', reader: 'freeze-census.js runCensus' },
  { name: 'mainloop-stall', reader: 'freeze-census.js runFleetCensus (main-loop stall rows)' },
  // --- Detectors given a reader by registration (emit sites unchanged) ---
  { name: 'resume-input-latency', reader: 'freeze-census.js --events (census reader)' },
  { name: 'state-sync-inflight-recovered', reader: 'freeze-census.js --events (census reader)' },
  { name: 'frame-fanout-drop-first', reader: 'freeze-census.js --events (census reader)' },
  { name: 'ws-message-rate-limited', reader: 'freeze-census.js --events (census reader)' },
  { name: 'ws-message-rate-limited-first', reader: 'freeze-census.js --events (census reader)' },
  { name: 'client-wake-first-tick', reader: 'freeze-census.js --events (census reader)' },
  { name: 'resume-stalled', reader: 'freeze-census.js --events (resume watchdog row count)' },
];

function resolveDefaultDbPath() {
  return path.join(os.homedir(), '.memda', 'data', 'telemetry.db');
}

function parseWindowDays(raw) {
  if (raw === undefined || raw === null || raw === '') return 7;
  const n = Number(String(raw).trim().replace(/d$/i, ''));
  return Number.isFinite(n) && n > 0 ? n : 7;
}

// --db <path> / --db=<path> is accepted alongside (and takes precedence over) the original
// positional dbPath argument -- additive, for testability (a fixture path is easier to grep for
// in a test's argv than "which positional slot is the path this time"). --days N /
// --days=N is the same flag pattern for windowDays (the dispatch calls `--days 1`); the
// positional form (rest[1]) still works and the flag takes precedence when both are given.
function parseArgs(argv) {
  const rest = [];
  let dbFlagValue;
  let daysFlagValue;
  // `--fleet` selects the additive per-day fleet census; `--json` makes that one mode
  // print JSON instead of tables. Both default OFF, so every other invocation is unchanged.
  let fleet = false;
  let json = false;
  let events = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fleet') {
      fleet = true;
    } else if (arg === '--events') {
      // Count every FREEZE_EVENT_TABLE name over the window -- the reader that makes
      // registration real. Default OFF, so every other invocation is unchanged.
      events = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      // `--help` was previously swallowed as a positional db path, which printed the confusing
      // "no database file at --help" line. Treat it as the usage request it obviously is.
      help = true;
    } else if (arg === '--db') {
      dbFlagValue = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--db=')) {
      dbFlagValue = arg.slice('--db='.length);
    } else if (arg === '--days') {
      daysFlagValue = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--days=')) {
      daysFlagValue = arg.slice('--days='.length);
    } else {
      rest.push(arg);
    }
  }
  return {
    dbPath: dbFlagValue || rest[0] || resolveDefaultDbPath(),
    windowDays: parseWindowDays(daysFlagValue !== undefined ? daysFlagValue : rest[1]),
    fleet,
    events,
    json,
    help,
  };
}

function usageText() {
  return [
    'usage: node bin/freeze-census.js [dbPath] [windowDays] [--db <path>] [--days N]',
    '       node bin/freeze-census.js --fleet [--db <path>] [--days N] [--json]',
    '       node bin/freeze-census.js --events [--db <path>] [--days N] [--json]',
    '',
    '  dbPath / --db    telemetry.db to read (opened READ-ONLY; never created)',
    '  windowDays/--days  window length in days (default 7)',
    '  --fleet          additive per-UTC-day fleet census (keystroke tail, main-loop',
    '                   block bands, named-vs-unknown top blocker, slow-row paint split,',
    '                   mainloop-stall rows when present)',
    '  --events         row count per FREEZE_EVENT_TABLE name over the window',
    '  --json           with --fleet/--events, print one JSON object instead of the tables',
    '  --help           this text',
  ].join('\n');
}

function tableExists(db, name) {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function percentile(sortedAsc, p) {
  const n = sortedAsc.length;
  if (n === 0) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
  return sortedAsc[idx];
}

// sqlite `datetime('now')` writes "YYYY-MM-DD HH:MM:SS" in UTC with no zone suffix --
// Date.parse() on that literal string is interpreted as LOCAL time by the JS engine,
// which would silently skew every duration by the host's UTC offset. Force UTC by
// swapping the space for 'T' and appending 'Z' before parsing.
function toEpochMs(sqliteDatetime) {
  return Date.parse(String(sqliteDatetime).replace(' ', 'T') + 'Z');
}

// Pure: given one session's `client-terminal-input-readiness-changed` rows in
// chronological order, pair each newReady:false (lock start) with the NEXT
// newReady:true (unlock) for that same session and return the closed episodes. A
// false immediately following another false (no intervening true) does NOT restart
// the clock -- only the first lock timestamp of a run counts, because the question
// this answers is "how long was the composer actually stuck", not "how many
// individual false readings arrived while it was stuck".
function pairReadinessEpisodes(rows) {
  const episodes = [];
  let pending = null;
  for (const row of rows) {
    const ready = row.newReady === 1 || row.newReady === true || row.newReady === 'true';
    if (!ready) {
      if (!pending) pending = { startedAt: row.createdAt, evidence: String(row.evidence || '') };
      continue;
    }
    if (pending) {
      const durationSec = (toEpochMs(row.createdAt) - toEpochMs(pending.startedAt)) / 1000;
      episodes.push({
        startedAt: pending.startedAt,
        evidence: pending.evidence,
        durationSec,
      });
      pending = null;
    }
  }
  return episodes;
}

// UTC calendar day ('YYYY-MM-DD') a sqlite `datetime('now')`-shaped string falls on -- the same
// substr(created_at,1,10) grouping the census methodology uses, just computed in JS so the storm
// detector below (which needs epoch math for its sliding window) can derive the same day label
// from the same field it's already reading.
function dayOf(sqliteDatetime) {
  return String(sqliteDatetime).slice(0, 10);
}

// Pure: replicate lib/reconnect-diag-log.js's maybeLogFlapStorm sliding-window/threshold/
// rate-limit exactly (STORM_WINDOW_MS, STORM_THRESHOLD, "only the hit that first crosses the
// threshold counts, once per window per session") against rows already filtered to STORM_EVENT
// for one session, in chronological order. Returns the day label of each triggering row -- the
// SAME definition of "one overlay-flap-storm" the production log line uses, so this count can
// never drift from what actually alarms in ctm.log.
function countOverlayFlapStorms(rowsBySession) {
  const days = [];
  for (const rows of rowsBySession.values()) {
    let windowStart = null;
    let count = 0;
    let logged = false;
    for (const row of rows) {
      const ts = toEpochMs(row.createdAt);
      if (windowStart === null || ts - windowStart >= STORM_WINDOW_MS) {
        windowStart = ts;
        count = 0;
        logged = false;
      }
      count += 1;
      if (count >= STORM_THRESHOLD && !logged) {
        logged = true;
        days.push(dayOf(row.createdAt));
      }
    }
  }
  return days;
}

function countByDay(days) {
  const counts = new Map();
  for (const day of days) counts.set(day, (counts.get(day) || 0) + 1);
  return Array.from(counts.entries()).sort(([a], [b]) => a.localeCompare(b))
    .map(([day, count]) => ({ day, count }));
}

function groupBySession(rows) {
  const bySession = new Map();
  for (const row of rows) {
    const id = String(row.sessionId || '');
    if (!bySession.has(id)) bySession.set(id, []);
    bySession.get(id).push(row);
  }
  return bySession;
}

// Rendering helper for the `--fleet` tables: a null/undefined number prints as "not recorded"
// rather than the literal "null"/"undefined" (an absent field and a measured zero differ).
function nz(value) {
  return value == null ? 'not recorded' : value;
}

function printTable(rows, columns) {
  if (rows.length === 0) {
    console.log('  (none)');
    return;
  }
  const widths = columns.map((col) => Math.max(
    col.header.length,
    ...rows.map((row) => String(row[col.key] ?? '').length),
  ));
  console.log(columns.map((c, i) => c.header.padEnd(widths[i])).join('  '));
  console.log(columns.map((_c, i) => '-'.repeat(widths[i])).join('  '));
  for (const row of rows) {
    console.log(columns.map((c, i) => String(row[c.key] ?? '').padEnd(widths[i])).join('  '));
  }
}

function runCensus({ dbPath, windowDays }) {
  if (!fs.existsSync(dbPath)) {
    console.log(`[freeze-census] no database file at ${dbPath} -- nothing to report `
      + '(this script is read-only and never creates a DB). Pass a path as the first argument.');
    return { ok: true, empty: true };
  }

  const db = openDatabase(dbPath);
  try {
    if (!tableExists(db, 'session_diagnostics')) {
      console.log('[freeze-census] no data -- session_diagnostics table does not exist yet');
      return { ok: true, empty: true };
    }

    const sinceParam = `-${Math.floor(windowDays)} days`;

    // --- The keystroke-to-paint SLO, read from the typing-latency-rollup rows the recorder persists. A "freeze
    // minute" is one rollup row where at least one keystroke never painted (unpainted > 0) or the
    // slowest one took >= 2s (maxMs >= 2000) -- the same two symptoms the Incidents section
    // describes by hand.
    const rollupRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             json_extract(details_json, '$.provider') AS provider,
             CAST(json_extract(details_json, '$.maxMs') AS INTEGER) AS maxMs,
             CAST(json_extract(details_json, '$.unpainted') AS INTEGER) AS unpainted,
             CAST(json_extract(details_json, '$.ackP95Ms') AS INTEGER) AS ackP95Ms,
             CAST(json_extract(details_json, '$.eventLoopMaxMs') AS INTEGER) AS eventLoopMaxMs,
             CAST(json_extract(details_json, '$.p99Ms') AS INTEGER) AS p99Ms
      FROM session_diagnostics
      WHERE event = 'typing-latency-rollup'
        AND created_at >= datetime('now', ?)
    `).all(sinceParam);
    const freezeMinutes = rollupRows.filter((r) => Number(r.unpainted) > 0 || Number(r.maxMs) >= 2000);
    const freezeMinutesSorted = freezeMinutes.slice().sort((a, b) => Number(b.maxMs) - Number(a.maxMs));
    const freezeSessions = new Set(freezeMinutes.map((r) => r.sessionId)).size;
    const worstMaxMs = freezeMinutes.length ? Math.max(...freezeMinutes.map((r) => Number(r.maxMs) || 0)) : 0;
    const worstUnpainted = freezeMinutes.length ? Math.max(...freezeMinutes.map((r) => Number(r.unpainted) || 0)) : 0;
    const p99OfP99Ms = percentile(
      rollupRows.map((r) => Number(r.p99Ms) || 0).sort((a, b) => a - b), 99,
    );
    console.log(`=== §0 keystroke-to-paint SLO (typing-latency-rollup, last ${windowDays}d) ===`);
    console.log(`freeze-minutes: ${freezeMinutes.length}  sessions: ${freezeSessions}  `
      + `worst-maxMs: ${freezeMinutes.length ? worstMaxMs : '-'}  `
      + `worst-unpainted: ${freezeMinutes.length ? worstUnpainted : '-'}  `
      + `p99-of-p99Ms: ${p99OfP99Ms == null ? '-' : p99OfP99Ms}`);
    printTable(freezeMinutesSorted.slice(0, 5).map((r) => ({
      session: r.sessionId.slice(0, 8), minute: r.createdAt, provider: r.provider || 'unknown',
      maxMs: r.maxMs, unpainted: r.unpainted, ackP95Ms: r.ackP95Ms, eventLoopMaxMs: r.eventLoopMaxMs,
    })), [
      { key: 'session', header: 'session' },
      { key: 'minute', header: 'minute' },
      { key: 'provider', header: 'provider' },
      { key: 'maxMs', header: 'maxMs' },
      { key: 'unpainted', header: 'unpainted' },
      { key: 'ackP95Ms', header: 'ackP95Ms' },
      { key: 'eventLoopMaxMs', header: 'eventLoopMaxMs' },
    ]);
    console.log('');

    // --- The report-only apply-pipeline stall probe's
    // rows, grouped by `gate` -- the most likely reason nothing was progressing when it fired.
    const stallRows = db.prepare(`
      SELECT session_id AS sessionId,
             json_extract(details_json, '$.gate') AS gate,
             CAST(json_extract(details_json, '$.stalledMs') AS INTEGER) AS stalledMs
      FROM session_diagnostics
      WHERE event = 'client-state-sync-apply-pipeline-stalled'
        AND created_at >= datetime('now', ?)
    `).all(sinceParam);
    const stallsByGate = new Map();
    for (const row of stallRows) {
      const gate = String(row.gate || 'unknown');
      if (!stallsByGate.has(gate)) stallsByGate.set(gate, { gate, n: 0, sessions: new Set(), maxStalledMs: 0 });
      const bucket = stallsByGate.get(gate);
      bucket.n += 1;
      bucket.sessions.add(row.sessionId);
      bucket.maxStalledMs = Math.max(bucket.maxStalledMs, Number(row.stalledMs) || 0);
    }
    const stallGateRows = Array.from(stallsByGate.values())
      .map((b) => ({ gate: b.gate, n: b.n, sessions: b.sessions.size, maxStalledMs: b.maxStalledMs }))
      .sort((a, b) => b.n - a.n);
    console.log(`=== §0b apply-pipeline stalls by gate (client-state-sync-apply-pipeline-stalled, last ${windowDays}d) ===`);
    printTable(stallGateRows, [
      { key: 'gate', header: 'gate' },
      { key: 'n', header: 'n' },
      { key: 'sessions', header: 'sessions' },
      { key: 'maxStalledMs', header: 'maxStalledMs' },
    ]);
    console.log('');

    // --- Baseline authority (Gate 1/Gate 3): two counts that should each be 0 once the state-sync
    // ack-stall path is actually live, over a FIXED trailing 72h window (independent of
    // --windowDays: this is a gate check, not a trend report). Uses the file's existing
    // `datetime('now', ?)` window helper with a literal '-72 hours' parameter.
    const since72h = '-72 hours';

    // 2. state-sync-nack-blocked rows grouped by (sessionId, socketGeneration): a baseSeq that
    // never moves while clientLastSeq keeps climbing across >= 2 rows of the SAME group is the
    // regression shape (the server kept replaying the same stale base at an advancing
    // client) -- must be 0 once fixed. Grouped/walked in JS (not SQL) because the "does baseSeq
    // stay constant while clientLastSeq strictly increases" comparison is sequential, not a
    // simple aggregate.
    const nackBlockedRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             CAST(json_extract(details_json, '$.socketGeneration') AS INTEGER) AS socketGeneration,
             CAST(json_extract(details_json, '$.baseSeq') AS INTEGER) AS baseSeq,
             CAST(json_extract(details_json, '$.clientLastSeq') AS INTEGER) AS clientLastSeq
      FROM session_diagnostics
      WHERE event = 'state-sync-nack-blocked'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.baseSeq') IS NOT NULL
        AND json_extract(details_json, '$.clientLastSeq') IS NOT NULL
      ORDER BY session_id, socketGeneration, created_at, id
    `).all(since72h);
    const nackBlockedGroups = new Map();
    for (const row of nackBlockedRows) {
      const key = `${row.sessionId}::${row.socketGeneration}`;
      if (!nackBlockedGroups.has(key)) nackBlockedGroups.set(key, []);
      nackBlockedGroups.get(key).push(row);
    }
    const stuckBaseWhileClimbingGroups = [];
    for (const [key, rows] of nackBlockedGroups) {
      if (rows.length < 2) continue;
      const baseSeqConstant = rows.every((r) => r.baseSeq === rows[0].baseSeq);
      const clientLastSeqClimbs = rows.every((r, i) => i === 0 || r.clientLastSeq > rows[i - 1].clientLastSeq);
      if (baseSeqConstant && clientLastSeqClimbs) {
        stuckBaseWhileClimbingGroups.push({
          key, sessionId: rows[0].sessionId, socketGeneration: rows[0].socketGeneration,
          baseSeq: rows[0].baseSeq, rows: rows.length,
          clientLastSeqFrom: rows[0].clientLastSeq, clientLastSeqTo: rows[rows.length - 1].clientLastSeq,
        });
      }
    }

    // 3. state-sync-ack-stall rows with ackedSeq===0 && inFlightSeq>0 && lastAckAgeMs>60000 for
    // a session that had a live client at the time (proxied here by a non-empty `clientId` on
    // the row itself -- a stall diagnostic with no attributed client is not "a live client
    // stuck waiting", it's a synthetic/orphan row) -- target 0.
    const ackStallRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             json_extract(details_json, '$.clientId') AS clientId,
             CAST(json_extract(details_json, '$.ackedSeq') AS INTEGER) AS ackedSeq,
             CAST(json_extract(details_json, '$.inFlightSeq') AS INTEGER) AS inFlightSeq,
             CAST(json_extract(details_json, '$.lastAckAgeMs') AS INTEGER) AS lastAckAgeMs
      FROM session_diagnostics
      WHERE event = 'state-sync-ack-stall'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.ackedSeq') IS NOT NULL
        AND CAST(json_extract(details_json, '$.ackedSeq') AS INTEGER) = 0
        AND json_extract(details_json, '$.inFlightSeq') IS NOT NULL
        AND CAST(json_extract(details_json, '$.inFlightSeq') AS INTEGER) > 0
        AND json_extract(details_json, '$.lastAckAgeMs') IS NOT NULL
        AND CAST(json_extract(details_json, '$.lastAckAgeMs') AS INTEGER) > 60000
        AND json_extract(details_json, '$.clientId') IS NOT NULL
        AND json_extract(details_json, '$.clientId') != ''
      ORDER BY created_at
    `).all(since72h);

    console.log('=== baseline authority (trailing 72h) ===');
    console.log(`nack-blocked-stuck-base-while-climbing ((sessionId,socketGeneration) groups, must be 0): ${stuckBaseWhileClimbingGroups.length}`);
    if (stuckBaseWhileClimbingGroups.length) {
      printTable(stuckBaseWhileClimbingGroups.map((g) => ({
        session: g.sessionId.slice(0, 12), socketGeneration: g.socketGeneration, baseSeq: g.baseSeq,
        rows: g.rows, clientLastSeqFrom: g.clientLastSeqFrom, clientLastSeqTo: g.clientLastSeqTo,
      })), [
        { key: 'session', header: 'session' },
        { key: 'socketGeneration', header: 'socketGeneration' },
        { key: 'baseSeq', header: 'baseSeq' },
        { key: 'rows', header: 'rows' },
        { key: 'clientLastSeqFrom', header: 'clientLastSeqFrom' },
        { key: 'clientLastSeqTo', header: 'clientLastSeqTo' },
      ]);
    }
    console.log(`ack-stall-zero-acked-live-client (ackedSeq=0 && inFlightSeq>0 && lastAckAgeMs>60000, target 0): ${ackStallRows.length}`);
    console.log('');

    // --- Four keystroke-stall gate counts, over the SAME FIXED trailing 72h window as
    // the gate blocks above (a gate check, not a trend report) -- each computed from rows the
    // runtime already writes (typing-latency-rollup, state-sync-ack-stall, client-state-sync-apply-pipeline-stalled,
    // typing-interaction-slow). Target 0 for every count.

    // (a) server-side send itself is the slow stage: a rollup with enough samples (count>=20),
    // a slow keystroke-to-paint p95 (>300ms), where frameSentP95Ms already accounts for >=90%
    // of that p95 -- the send-to-server leg, not paint/apply, is where the time went.
    const stallServerSendRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             CAST(json_extract(details_json, '$.count') AS INTEGER) AS count,
             CAST(json_extract(details_json, '$.p95Ms') AS INTEGER) AS p95Ms,
             CAST(json_extract(details_json, '$.frameSentP95Ms') AS INTEGER) AS frameSentP95Ms
      FROM session_diagnostics
      WHERE event = 'typing-latency-rollup'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.count') IS NOT NULL
        AND CAST(json_extract(details_json, '$.count') AS INTEGER) >= 20
        AND json_extract(details_json, '$.p95Ms') IS NOT NULL
        AND CAST(json_extract(details_json, '$.p95Ms') AS INTEGER) > 300
        AND json_extract(details_json, '$.frameSentP95Ms') IS NOT NULL
        AND CAST(json_extract(details_json, '$.frameSentP95Ms') AS INTEGER)
              >= 0.9 * CAST(json_extract(details_json, '$.p95Ms') AS INTEGER)
      ORDER BY created_at
    `).all(since72h);

    // (b) an ack-stall the server itself marked `suppressed` while there is proxy evidence the
    // client was actually active around the same time: a `visibility-contradiction-expired` row
    // with evidence='client-message' for the SAME session within the preceding 15s, OR a
    // `typing-latency-rollup` row for the SAME session with count>0 in the SAME calendar minute
    // as the stall. Walked in JS (not a single SQL join) because "preceding 15s" and "same
    // minute" are two independent proxy definitions against two different sibling tables.
    const suppressedAckStallRows = db.prepare(`
      SELECT id, session_id AS sessionId, created_at AS createdAt
      FROM session_diagnostics
      WHERE event = 'state-sync-ack-stall'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.suppressed') = 1
      ORDER BY created_at
    `).all(since72h);
    const clientMessageEvidenceRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt
      FROM session_diagnostics
      WHERE event = 'visibility-contradiction-expired'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.evidence') = 'client-message'
      ORDER BY created_at
    `).all(since72h);
    const activeRollupMinuteRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt
      FROM session_diagnostics
      WHERE event = 'typing-latency-rollup'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.count') IS NOT NULL
        AND CAST(json_extract(details_json, '$.count') AS INTEGER) > 0
      ORDER BY created_at
    `).all(since72h);
    const clientMessageEvidenceBySession = groupBySession(clientMessageEvidenceRows);
    const activeRollupMinutesBySession = new Map();
    for (const row of activeRollupMinuteRows) {
      const key = String(row.sessionId || '');
      if (!activeRollupMinutesBySession.has(key)) activeRollupMinutesBySession.set(key, new Set());
      activeRollupMinutesBySession.get(key).add(String(row.createdAt).slice(0, 16)); // 'YYYY-MM-DD HH:MM'
    }
    const suppressedWhileActiveRows = suppressedAckStallRows.filter((row) => {
      const sessionId = String(row.sessionId || '');
      const stallMs = toEpochMs(row.createdAt);
      const evidenceRows = clientMessageEvidenceBySession.get(sessionId) || [];
      const hasClientMessageEvidence = evidenceRows.some((evidence) => {
        const evidenceMs = toEpochMs(evidence.createdAt);
        return evidenceMs <= stallMs && stallMs - evidenceMs <= 15000;
      });
      if (hasClientMessageEvidence) return true;
      const minutes = activeRollupMinutesBySession.get(sessionId);
      return !!minutes && minutes.has(String(row.createdAt).slice(0, 16));
    });

    // (c) an apply-pipeline stall report that names 'authoritative-recovery-pending' as its gate
    // AND has already waited more than 60s on that recovery -- a recovery token this old is not
    // "in flight", it is stuck.
    const staleRecoveryPendingRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             json_extract(details_json, '$.gate') AS gate,
             CAST(json_extract(details_json, '$.recoveryAgeMs') AS INTEGER) AS recoveryAgeMs
      FROM session_diagnostics
      WHERE event = 'client-state-sync-apply-pipeline-stalled'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.gate') = 'authoritative-recovery-pending'
        AND json_extract(details_json, '$.recoveryAgeMs') IS NOT NULL
        AND CAST(json_extract(details_json, '$.recoveryAgeMs') AS INTEGER) > 60000
      ORDER BY created_at
    `).all(since72h);

    // (d) a keystroke's own interaction-slow report that names 'client-hidden' as WHY the echo
    // was dropped -- the exact silent-drop shape these counters target.
    const echoDroppedHiddenRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             json_extract(details_json, '$.dropReason') AS dropReason
      FROM session_diagnostics
      WHERE event = 'typing-interaction-slow'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.dropReason') = 'client-hidden'
      ORDER BY created_at
    `).all(since72h);

    console.log('=== §0d keystroke stall (trailing 72h) ===');
    console.log(`keystrokeStallServerSendMinutes (typing-latency-rollup count>=20 && p95Ms>300 && frameSentP95Ms>=0.9*p95Ms, target 0): ${stallServerSendRows.length}`);
    console.log(`keystrokeStallSuppressedWhileActive (state-sync-ack-stall suppressed=true with proxy evidence=client-message<=15s OR same-minute active rollup, target 0): ${suppressedWhileActiveRows.length}`);
    console.log(`keystrokeStallStaleRecoveryPending (client-state-sync-apply-pipeline-stalled gate=authoritative-recovery-pending && recoveryAgeMs>60000, target 0): ${staleRecoveryPendingRows.length}`);
    console.log(`keystrokeStallEchoDroppedHidden (typing-interaction-slow dropReason=client-hidden, target 0): ${echoDroppedHiddenRows.length}`);

    // --- Two more report-only gate counts over the SAME fixed trailing 72h window as the
    // blocks above, each target 0. Real field names, verified against the recorders
    // (lib/geometry-diagnostic-rows.js and server.js's geometry-provenance call sites).

    // (c) unsettledPtyResizes: a pty-resize-applied row that landed within 5s AFTER a
    // geometry-forced-convergence row for the SAME session, whose cols disagree with the fence
    // (geometry-forced-convergence's own `cols`) -- the PTY was forced to converge, then something
    // else moved it again before it had a chance to settle.
    const forcedConvergenceFenceRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             CAST(json_extract(details_json, '$.cols') AS INTEGER) AS cols
      FROM session_diagnostics
      WHERE event = 'geometry-forced-convergence'
        AND created_at >= datetime('now', ?)
      ORDER BY created_at
    `).all(since72h);
    const ptyResizeAppliedRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             CAST(json_extract(details_json, '$.cols') AS INTEGER) AS cols,
             json_extract(details_json, '$.site') AS site
      FROM session_diagnostics
      WHERE event = 'pty-resize-applied'
        AND created_at >= datetime('now', ?)
      ORDER BY created_at
    `).all(since72h);
    const ptyResizeAppliedBySession = groupBySession(ptyResizeAppliedRows);
    const unsettledPtyResizeRows = [];
    for (const fence of forcedConvergenceFenceRows) {
      const sessionId = String(fence.sessionId || '');
      const fenceMs = toEpochMs(fence.createdAt);
      const resizes = ptyResizeAppliedBySession.get(sessionId) || [];
      for (const resize of resizes) {
        const resizeMs = toEpochMs(resize.createdAt);
        if (resizeMs < fenceMs || resizeMs - fenceMs > 5000) continue;
        if (Number(resize.cols) === Number(fence.cols)) continue;
        unsettledPtyResizeRows.push({
          sessionId, fenceCreatedAt: fence.createdAt, fenceCols: fence.cols,
          resizeCreatedAt: resize.createdAt, resizeCols: resize.cols, site: resize.site || '',
        });
      }
    }

    // (d) forcedReassertRepeats: a geometry-provenance row from the 'reconcile' reassert sender
    // (public/js/terminal/runtime-02.js's _terminalResizeEmitSite/_sendTerminalResizeIfChanged)
    // whose requested grid already MATCHES the pty's own grid -- a reassert that had nothing left
    // to converge, repeating anyway.
    const forcedReassertRepeatRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             CAST(json_extract(details_json, '$.requestedCols') AS INTEGER) AS requestedCols,
             CAST(json_extract(details_json, '$.requestedRows') AS INTEGER) AS requestedRows
      FROM session_diagnostics
      WHERE event = 'geometry-provenance'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.emitSite') = 'reconcile'
        AND json_extract(details_json, '$.requestedCols') IS NOT NULL
        AND json_extract(details_json, '$.requestedRows') IS NOT NULL
        AND CAST(json_extract(details_json, '$.requestedCols') AS INTEGER)
              = CAST(json_extract(details_json, '$.ptyCols') AS INTEGER)
        AND CAST(json_extract(details_json, '$.requestedRows') AS INTEGER)
              = CAST(json_extract(details_json, '$.ptyRows') AS INTEGER)
      ORDER BY created_at
    `).all(since72h);

    console.log('');
    console.log('=== §0e composer-freeze gate (trailing 72h) ===');
    console.log(`unsettledPtyResizes (pty-resize-applied cols != geometry-forced-convergence fence cols within 5s after the fence, same session, target 0): ${unsettledPtyResizeRows.length}`);
    console.log(`forcedReassertRepeats (geometry-provenance emitSite=reconcile with requestedCols/Rows already == ptyCols/Rows, target 0): ${forcedReassertRepeatRows.length}`);
    if (unsettledPtyResizeRows.length) {
      printTable(unsettledPtyResizeRows.map((r) => ({
        session: r.sessionId.slice(0, 12), fenceAt: r.fenceCreatedAt, fenceCols: r.fenceCols,
        resizeAt: r.resizeCreatedAt, resizeCols: r.resizeCols, site: r.site,
      })), [
        { key: 'session', header: 'session' },
        { key: 'fenceAt', header: 'fenceAt' },
        { key: 'fenceCols', header: 'fenceCols' },
        { key: 'resizeAt', header: 'resizeAt' },
        { key: 'resizeCols', header: 'resizeCols' },
        { key: 'site', header: 'site' },
      ]);
    }
    console.log('');

    // --- dead-ack clients: sessions whose in-flight frame keeps getting swept and
    // re-emitted without ever landing an ack, plus counts of the client-side exits that can
    // cause it (a throwing write callback/parser handler, a skipped frame, a refused bootstrap
    // delta).
    const deadAckStallRows = db.prepare(`
      SELECT session_id AS sessionId,
             json_extract(details_json, '$.clientId') AS clientId,
             MAX(CAST(json_extract(details_json, '$.lastAckAgeMs') AS INTEGER)) AS lastAckAgeMs,
             MAX(CAST(json_extract(details_json, '$.sweepResends') AS INTEGER)) AS sweepResends
      FROM session_diagnostics
      WHERE event = 'state-sync-ack-stall'
        AND created_at >= datetime('now', ?)
        AND CAST(json_extract(details_json, '$.sweepResends') AS INTEGER) >= 3
      GROUP BY session_id, json_extract(details_json, '$.clientId')
      ORDER BY sweepResends DESC
    `).all(since72h);
    const writeCallbackThrewCount = db.prepare(`
      SELECT COUNT(*) AS n FROM session_diagnostics
      WHERE event = 'client-terminal-write-callback-threw' AND created_at >= datetime('now', ?)
    `).get(since72h).n;
    const parserHandlerThrewCount = db.prepare(`
      SELECT COUNT(*) AS n FROM session_diagnostics
      WHERE event = 'client-terminal-parser-handler-threw' AND created_at >= datetime('now', ?)
    `).get(since72h).n;
    const frameSkippedByGateRows = db.prepare(`
      SELECT json_extract(details_json, '$.gate') AS gate, COUNT(*) AS n
      FROM session_diagnostics
      WHERE event = 'client-state-sync-frame-skipped' AND created_at >= datetime('now', ?)
      GROUP BY gate
      ORDER BY n DESC
    `).all(since72h);
    const bootstrapDeltaRefusedCount = db.prepare(`
      SELECT COUNT(*) AS n FROM session_diagnostics
      WHERE event = 'client-terminal-bootstrap-delta-refused' AND created_at >= datetime('now', ?)
    `).get(since72h).n;

    console.log('=== §0f dead-ack clients (dead-ack gate instrumentation, trailing 72h) ===');
    console.log(`deadAckStallDeliveries (state-sync-ack-stall rows with sweepResends>=3, grouped by session+client): ${deadAckStallRows.length}`);
    console.log(`clientTerminalWriteCallbackThrew: ${writeCallbackThrewCount}`);
    console.log(`clientTerminalParserHandlerThrew: ${parserHandlerThrewCount}`);
    console.log(`clientTerminalBootstrapDeltaRefused: ${bootstrapDeltaRefusedCount}`);
    console.log(`clientStateSyncFrameSkipped by gate: ${frameSkippedByGateRows.map((r) => `${r.gate || '(none)'}=${r.n}`).join(', ') || '(none)'}`);
    if (deadAckStallRows.length) {
      printTable(deadAckStallRows.map((r) => ({
        session: String(r.sessionId || '').slice(0, 12), clientId: String(r.clientId || '').slice(0, 12),
        lastAckAgeMs: r.lastAckAgeMs, sweepResends: r.sweepResends,
      })), [
        { key: 'session', header: 'session' },
        { key: 'clientId', header: 'clientId' },
        { key: 'lastAckAgeMs', header: 'lastAckAgeMs' },
        { key: 'sweepResends', header: 'sweepResends' },
      ]);
    }
    console.log('');

    if (stallServerSendRows.length) {
      printTable(stallServerSendRows.map((r) => ({
        session: r.sessionId.slice(0, 12), minute: r.createdAt, count: r.count, p95Ms: r.p95Ms, frameSentP95Ms: r.frameSentP95Ms,
      })), [
        { key: 'session', header: 'session' },
        { key: 'minute', header: 'minute' },
        { key: 'count', header: 'count' },
        { key: 'p95Ms', header: 'p95Ms' },
        { key: 'frameSentP95Ms', header: 'frameSentP95Ms' },
      ]);
    }
    if (staleRecoveryPendingRows.length) {
      printTable(staleRecoveryPendingRows.map((r) => ({
        session: r.sessionId.slice(0, 12), createdAt: r.createdAt, recoveryAgeMs: r.recoveryAgeMs,
      })), [
        { key: 'session', header: 'session' },
        { key: 'createdAt', header: 'createdAt' },
        { key: 'recoveryAgeMs', header: 'recoveryAgeMs' },
      ]);
    }
    console.log('');

    // the three census counters the 7-day proof (run after the user's restart+reload) reads.
    // Over the CLI window (--days / windowDays, default 7),
    // NOT the fixed 72h gate window above; the verdict line prints the window it used.

    // 1. undeclared-viewer: 'view-implied' diagnostics -- the server inferred a view from a
    // keyframe-req/input/terminal-bootstrap on a session nobody had declared visible. Written by
    // the ONE `_impliedView(ws, id, type)` helper in server.js and by lib/ws/state-sync.js's
    // keyframe-req branch (both call `recordSessionDiagnostic(id, 'view-implied', { type })`) --
    // zero by construction today; non-zero the moment any client path forgets to declare.
    // Target 0.
    const viewImpliedRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             json_extract(details_json, '$.type') AS type
      FROM session_diagnostics
      WHERE event = 'view-implied'
        AND created_at >= datetime('now', ?)
      ORDER BY created_at
    `).all(sinceParam);
    const undeclaredViewerByDay = countByDay(viewImpliedRows.map((r) => dayOf(r.createdAt)));

    // 2. unpainted-minutes: typing-latency-rollup rows with unpainted>0 -- the SAME `unpainted`
    // field the freeze-minutes count already reads (the rollup is one row per minute; a row
    // with unpainted>0 means >=1 keystroke was written to the PTY in that minute and never
    // painted). This is the unpainted-only half of the OR'd freeze-minute definition, not a new
    // one -- the maxMs>=2000 half is a separate symptom (slow, not silently dropped) and is
    // deliberately excluded here. Target <=1/day.
    const unpaintedMinuteRowsInWindow = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             CAST(json_extract(details_json, '$.unpainted') AS INTEGER) AS unpainted
      FROM session_diagnostics
      WHERE event = 'typing-latency-rollup'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.unpainted') IS NOT NULL
        AND CAST(json_extract(details_json, '$.unpainted') AS INTEGER) > 0
      ORDER BY session_id, created_at
    `).all(sinceParam);
    const unpaintedMinutesByDay = countByDay(unpaintedMinuteRowsInWindow.map((r) => dayOf(r.createdAt)));
    const unpaintedMinutesBySession = groupBySession(unpaintedMinuteRowsInWindow);
    const worstUnpaintedMinutesPerDay = unpaintedMinutesByDay.length
      ? Math.max(...unpaintedMinutesByDay.map((r) => r.count)) : 0;

    // 3. reloads: 'ws-close-attributed' rows with initiator='build-skew' -- the one
    // server-attributed, DB-persisted "the client is about to reload" mechanism the runtime
    // writes today (lib/stale-client-build-close.js's CLOSE_REASON='stale-client-reload', armed
    // and closed through lib/ws-close-attribution.js's createWsCloseBeacon, initiator:
    // 'build-skew' at the one call site in server.js). A plain browser Cmd+R/refresh with no
    // server-side attribution leaves no row here at all, so this counter can only ever
    // UNDER-count total page reloads -- it exists to catch the subset the server itself caused
    // and can therefore also attribute to (or clear of) a preceding typing freeze.
    // "Attributable to a typing freeze": the SAME session has an unpainted-minute row (above) in
    // the two minutes preceding the reload's own timestamp.
    const reloadRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt
      FROM session_diagnostics
      WHERE event = 'ws-close-attributed'
        AND json_extract(details_json, '$.initiator') = 'build-skew'
        AND created_at >= datetime('now', ?)
      ORDER BY created_at
    `).all(sinceParam);
    const RELOAD_ATTRIBUTION_WINDOW_MS = 2 * 60 * 1000;
    const reloadsAttributableRows = reloadRows.filter((row) => {
      const sessionId = String(row.sessionId || '');
      const reloadMs = toEpochMs(row.createdAt);
      const unpaintedRows = unpaintedMinutesBySession.get(sessionId) || [];
      return unpaintedRows.some((u) => {
        const uMs = toEpochMs(u.createdAt);
        return uMs <= reloadMs && reloadMs - uMs <= RELOAD_ATTRIBUTION_WINDOW_MS;
      });
    });

    const undeclaredViewerOk = viewImpliedRows.length === 0;
    const unpaintedMinutesOk = worstUnpaintedMinutesPerDay <= 1;
    const reloadsOk = reloadsAttributableRows.length === 0;
    console.log(`=== §0g census counters (last ${windowDays}d) ===`);
    console.log(`undeclared-viewer (view-implied diagnostics, target 0): ${viewImpliedRows.length}`);
    printTable(undeclaredViewerByDay, [{ key: 'day', header: 'day' }, { key: 'count', header: 'count' }]);
    console.log(`unpainted-minutes (typing-latency-rollup unpainted>0, target <=1/day, worst day: ${worstUnpaintedMinutesPerDay}): ${unpaintedMinuteRowsInWindow.length}`);
    printTable(unpaintedMinutesByDay, [{ key: 'day', header: 'day' }, { key: 'count', header: 'count' }]);
    console.log(`reloads (ws-close-attributed initiator=build-skew): ${reloadRows.length}  `
      + `attributable-to-typing-freeze: ${reloadsAttributableRows.length}  `
      + `not-attributable: ${reloadRows.length - reloadsAttributableRows.length}`);
    console.log(`AC-5a: ${undeclaredViewerOk && unpaintedMinutesOk && reloadsOk ? 'PASS' : 'FAIL'} `
      + `(window: last ${windowDays}d; undeclared-viewer=0: ${undeclaredViewerOk}, unpainted-minutes<=1/day: ${unpaintedMinutesOk}, `
      + `reloads-attributable=0: ${reloadsOk})`);
    console.log('');

    // --- signal 1: client-terminal-input-readiness-changed false->true episodes ---
    const readinessRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             json_extract(details_json, '$.newReady') AS newReady,
             json_extract(details_json, '$.evidence') AS evidence
      FROM session_diagnostics
      WHERE event = 'client-terminal-input-readiness-changed'
        AND created_at >= datetime('now', ?)
      ORDER BY session_id, created_at, id
    `).all(sinceParam);

    const episodes = [];
    for (const [sessionId, rows] of groupBySession(readinessRows)) {
      for (const episode of pairReadinessEpisodes(rows)) {
        episodes.push({ sessionId, ...episode });
      }
    }
    const longEpisodes = episodes
      .filter((e) => Number.isFinite(e.durationSec) && e.durationSec >= 30)
      .sort((a, b) => b.durationSec - a.durationSec);

    console.log(`=== freeze-census: episodes>=30s (client-terminal-input-readiness-changed, last ${windowDays}d) ===`);
    printTable(longEpisodes.map((e) => ({
      session: e.sessionId.slice(0, 12),
      start: e.startedAt,
      durationSec: Math.round(e.durationSec),
      evidenceAtLock: e.evidence || '(none)',
    })), [
      { key: 'session', header: 'session' },
      { key: 'start', header: 'start' },
      { key: 'durationSec', header: 'durationSec' },
      { key: 'evidenceAtLock', header: 'evidenceAtLock' },
    ]);
    console.log('');

    const durationsAsc = longEpisodes.map((e) => e.durationSec).sort((a, b) => a - b);
    const p95Sec = percentile(durationsAsc, 95);
    const sessionsWithEpisode = new Set(longEpisodes.map((e) => e.sessionId)).size;
    console.log(`episodes>=30s: ${longEpisodes.length} sessions: ${sessionsWithEpisode} `
      + `p95Sec: ${p95Sec == null ? '-' : Math.round(p95Sec)}`);
    // Addendum: a session whose LAST readiness row in the window is newReady:false (no later
    // true) still has its composer stuck as of "now" -- an OPEN episode, distinct from every
    // closed episode>=30s pairing above (which requires a later true reading to exist at all).
    let openEpisodes = 0;
    for (const rows of groupBySession(readinessRows).values()) {
      const last = rows[rows.length - 1];
      if (!last) continue;
      const ready = last.newReady === 1 || last.newReady === true || last.newReady === 'true';
      if (!ready) openEpisodes += 1;
    }
    console.log(`open-episodes: ${openEpisodes}`);
    console.log('');

    // --- signal 2 (additive): terminal-authority-divergence with lockedSinceMs>=30000 ---
    // Old rows written before `lockedSinceMs` existed have no such field; json_extract
    // returns NULL for them and NULL >= 30000 is not true, so they are excluded by the
    // WHERE clause itself -- no separate "field present?" branch needed.
    const divergenceRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             CAST(json_extract(details_json, '$.lockedSinceMs') AS INTEGER) AS lockedSinceMs
      FROM session_diagnostics
      WHERE event = 'terminal-authority-divergence'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.lockedSinceMs') IS NOT NULL
        AND CAST(json_extract(details_json, '$.lockedSinceMs') AS INTEGER) >= 30000
      ORDER BY session_id, created_at
    `).all(sinceParam);
    const divergenceSessions = new Set(divergenceRows.map((r) => r.sessionId)).size;
    console.log(`=== terminal-authority-divergence lockedSinceMs>=30000 (second signal, last ${windowDays}d) ===`);
    console.log(`divergence>=30s: ${divergenceRows.length} rows sessions: ${divergenceSessions}`);
    console.log('');

    // --- attachment-input-held signal (additive): client-attachment-input-held with heldMs >= 2000 ---
    // Rows of
    // the composer's own input-held beacon (public/index.html
    // _terminalFlushAttachmentDeferredInput), emitted whenever a keystroke was
    // deferred/dropped while an attachment submission held the input lock. This is the
    // SLO instrument for that lock -- a rising count here is the same class of
    // regression the readiness/divergence signals above catch, for the
    // attachment-specific lock path.
    const heldRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             CAST(json_extract(details_json, '$.heldMs') AS INTEGER) AS heldMs,
             CAST(json_extract(details_json, '$.heldBytes') AS INTEGER) AS heldBytes,
             CAST(json_extract(details_json, '$.droppedBytes') AS INTEGER) AS droppedBytes,
             json_extract(details_json, '$.outcome') AS outcome
      FROM session_diagnostics
      WHERE event = 'client-attachment-input-held'
        AND created_at >= datetime('now', ?)
        AND CAST(json_extract(details_json, '$.heldMs') AS INTEGER) >= 2000
      ORDER BY heldMs DESC
    `).all(sinceParam);
    console.log(`=== attachment input held >= 2s (attachment-lock signal, last ${windowDays}d) ===`);
    printTable(heldRows.map((r) => ({
      session: r.sessionId.slice(0, 12), start: r.createdAt, heldMs: r.heldMs,
      heldBytes: r.heldBytes, droppedBytes: r.droppedBytes, outcome: r.outcome || '-',
    })), [
      { key: 'session', header: 'session' },
      { key: 'start', header: 'start' },
      { key: 'heldMs', header: 'heldMs' },
      { key: 'heldBytes', header: 'heldBytes' },
      { key: 'droppedBytes', header: 'droppedBytes' },
      { key: 'outcome', header: 'outcome' },
    ]);
    console.log(`held>=2s: ${heldRows.length} sessions: ${new Set(heldRows.map((r) => r.sessionId)).size}`);
    console.log('');

    // --- attachment-defer-* columns (additive):
    // the delivery-phase deferral now carries `phase` on the SAME
    // client-attachment-input-held beacon the block above already reads; these three columns
    // are the instrument for it -- later work is expected to shrink
    // attachment-defer-p95-ms and drive attachment-defer-late to 0, not the other way round.
    const deferRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             CAST(json_extract(details_json, '$.heldMs') AS INTEGER) AS heldMs,
             json_extract(details_json, '$.late') AS late,
             CAST(COALESCE(json_extract(details_json, '$.preEnterBytes'), 0) AS INTEGER) AS preEnterBytes
      FROM session_diagnostics
      WHERE event = 'client-attachment-input-held'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.phase') IN ('delivery', 'mixed')
      ORDER BY session_id, created_at
    `).all(sinceParam);
    const deferHeldMsAsc = deferRows.map((r) => r.heldMs).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    const deferP95Ms = percentile(deferHeldMsAsc, 95);
    const deferLateRows = deferRows.filter((r) => r.late === 1 || r.late === true);
    // 'mixed' is a delivery-phase episode that ALSO saw lock-phase
    // bytes -- the old single "lock wins" phase field hid exactly those rows, which is the
    // population the tripwire exists for. attachment-defer-pre-enter counts episodes where
    // bytes typed before Enter were still parked when the submission accepted it.
    const deferPreEnterRows = deferRows.filter((r) => Number(r.preEnterBytes || 0) > 0);
    console.log(`=== attachment-defer (phase:'delivery'|'mixed' signal, last ${windowDays}d) ===`);
    console.log(`attachment-defer-episodes: ${deferRows.length}`);
    console.log(`attachment-defer-p95-ms: ${deferP95Ms == null ? '-' : deferP95Ms}`);
    console.log(`attachment-defer-pre-enter: ${deferPreEnterRows.length}`);
    console.log(`attachment-defer-late: ${deferLateRows.length}`);
    console.log('');

    // --- image-write-in-hold-window / input-refused-near-image-write (additive):
    // rawInputGapMs on the image-delivery-write diagnostic is the
    // discriminator between (i) CTM refusing/dropping the byte and (ii) Codex discarding a
    // char it is holding for flicker-suppression when a bracketed paste lands inside its
    // hold window. image-write-in-hold-window counts writes that landed (or, pre-fix, would
    // have landed) within the RAW_INPUT_PASTE_SETTLE_MS=100 window; input-refused-near-
    // image-write counts refusal/drop diagnostics within +/-2s of one of those writes for the
    // same session -- a non-zero count there is a CTM-side finding (candidate (i)) and
    // reopens the original incident.
    const imageWriteRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt,
             CAST(json_extract(details_json, '$.rawInputGapMs') AS INTEGER) AS rawInputGapMs
      FROM session_diagnostics
      WHERE event = 'image-delivery-write'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.rawInputGapMs') IS NOT NULL
        AND CAST(json_extract(details_json, '$.rawInputGapMs') AS INTEGER) < 100
      ORDER BY session_id, created_at
    `).all(sinceParam);
    console.log(`=== image-write-in-hold-window (rawInputGapMs<100, last ${windowDays}d) ===`);
    console.log(`image-write-in-hold-window: ${imageWriteRows.length} sessions: ${new Set(imageWriteRows.map((r) => r.sessionId)).size}`);
    console.log('');

    const imageWriteAllRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt
      FROM session_diagnostics
      WHERE event = 'image-delivery-write'
        AND created_at >= datetime('now', ?)
    `).all(sinceParam);
    const refusalRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt
      FROM session_diagnostics
      WHERE event IN ('terminal-input-refused', 'client-input-refused', 'input-dropped', 'client-resume-input-refused')
        AND created_at >= datetime('now', ?)
    `).all(sinceParam);
    const refusalsNearImageWrite = imageWriteAllRows.filter((writeRow) => refusalRows.some((refusalRow) => {
      if (refusalRow.sessionId !== writeRow.sessionId) return false;
      const deltaMs = Math.abs(new Date(`${refusalRow.createdAt}Z`).getTime() - new Date(`${writeRow.createdAt}Z`).getTime());
      return Number.isFinite(deltaMs) && deltaMs <= 2000;
    }));
    console.log(`=== input-refused-near-image-write (+/-2s of an image-delivery-write, last ${windowDays}d) ===`);
    console.log(`input-refused-near-image-write: ${refusalsNearImageWrite.length} sessions: ${new Set(refusalsNearImageWrite.map((r) => r.sessionId)).size}`);
    console.log('');

    // --- signal 4: overlay-flap-storm per day (same window/threshold as lib/reconnect-diag-log.js) ---
    const stormEventRows = db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt
      FROM session_diagnostics
      WHERE event = ?
        AND created_at >= datetime('now', ?)
      ORDER BY session_id, created_at, id
    `).all(STORM_EVENT, sinceParam);
    const stormDays = countByDay(countOverlayFlapStorms(groupBySession(stormEventRows)));
    console.log(`=== overlay-flap-storm by day (last ${windowDays}d, window=${STORM_WINDOW_MS}ms threshold=${STORM_THRESHOLD}) ===`);
    printTable(stormDays, [{ key: 'day', header: 'day' }, { key: 'count', header: 'count' }]);
    console.log(`overlay-flap-storm: ${stormDays.reduce((sum, r) => sum + r.count, 0)}`);
    console.log('');

    // --- signal 5: terminal-geometry-owner-revoked reason=disconnect, per day ---
    const revokedRows = db.prepare(`
      SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n
      FROM session_diagnostics
      WHERE event = ?
        AND json_extract(details_json, '$.reason') = 'disconnect'
        AND created_at >= datetime('now', ?)
      GROUP BY day
      ORDER BY day
    `).all(GEOMETRY_OWNER_REVOKED_EVENT, sinceParam);
    console.log(`=== ${GEOMETRY_OWNER_REVOKED_EVENT} reason=disconnect by day (last ${windowDays}d) ===`);
    printTable(revokedRows, [{ key: 'day', header: 'day' }, { key: 'n', header: 'n' }]);
    console.log(`geometry-owner-revoked-disconnect: ${revokedRows.reduce((sum, r) => sum + r.n, 0)}`);
    console.log('');

    return {
      ok: true,
      empty: false,
      freezeMinutes: freezeMinutes.length,
      freezeSessions,
      worstMaxMs,
      worstUnpainted,
      p99OfP99Ms,
      stallGateRows,
      episodesOver30s: longEpisodes.length,
      sessionsWithEpisode,
      openEpisodes,
      p95Sec,
      divergenceRowsOver30s: divergenceRows.length,
      divergenceSessionsOver30s: divergenceSessions,
      overlayFlapStorm: stormDays.reduce((sum, r) => sum + r.count, 0),
      geometryOwnerRevokedDisconnect: revokedRows.reduce((sum, r) => sum + r.n, 0),
      baselineAuthorityNackBlockedStuckBaseWhileClimbing: stuckBaseWhileClimbingGroups.length,
      baselineAuthorityAckStallZeroAckedLiveClient: ackStallRows.length,
      keystrokeStallServerSendMinutes: stallServerSendRows.length,
      keystrokeStallSuppressedWhileActive: suppressedWhileActiveRows.length,
      keystrokeStallStaleRecoveryPending: staleRecoveryPendingRows.length,
      keystrokeStallEchoDroppedHidden: echoDroppedHiddenRows.length,
      unsettledPtyResizes: unsettledPtyResizeRows.length,
      forcedReassertRepeats: forcedReassertRepeatRows.length,
      deadAckStallDeliveries: deadAckStallRows.length,
      clientTerminalWriteCallbackThrew: writeCallbackThrewCount,
      clientTerminalParserHandlerThrew: parserHandlerThrewCount,
      clientTerminalBootstrapDeltaRefused: bootstrapDeltaRefusedCount,
      undeclaredViewer: viewImpliedRows.length,
      unpaintedMinutes: unpaintedMinuteRowsInWindow.length,
      unpaintedMinutesWorstDay: worstUnpaintedMinutesPerDay,
      reloads: reloadRows.length,
      reloadsAttributable: reloadsAttributableRows.length,
      ac5aPass: undeclaredViewerOk && unpaintedMinutesOk && reloadsOk,
    };
  } finally {
    db.close();
  }
}

// ===========================================================================
// `--fleet`: the per-UTC-day fleet census.
//
// Folded in from the portable read-only census. Same
// guarantees as runCensus: opened `{ readonly: true, fileMustExist: true }`,
// SELECT-only, no journal_mode change, no write, no DB creation.
// ===========================================================================

// The status surface's alarm threshold for golden_signals.event_loop_p99_ms
// (lib/golden-signals.js): the census reports that single 5 s stall never crossed it.
const FLEET_STATUS_ALARM_MS = 1000;

// Weighted nearest-rank percentile: each sample carries an integer weight (a rollup row's own
// keystroke count). Sort by value, walk the cumulative weight until it reaches `p * totalWeight`,
// return that value -- the weighted analogue of percentile() above, which assumes weight 1 each.
function weightedPercentile(pairs, p) {
  const items = pairs
    .filter((x) => Number.isFinite(x.value) && Number.isFinite(x.weight) && x.weight > 0)
    .map((x) => ({ value: Number(x.value), weight: Number(x.weight) }))
    .sort((a, b) => a.value - b.value);
  if (!items.length) return null;
  const total = items.reduce((sum, x) => sum + x.weight, 0);
  if (!(total > 0)) return null;
  const target = p * total;
  let cumulative = 0;
  for (const item of items) {
    cumulative += item.weight;
    if (cumulative >= target) return item.value;
  }
  return items[items.length - 1].value;
}

function fleetParse(raw) {
  try {
    return JSON.parse(raw);
  } catch (e) {
    /* expected: one diagnostic row's details_json is malformed or absent -- skip that row
       and keep counting the rest; a single bad row must never abort the census. */
    return null;
  }
}

// UTC day label for a stall/rollup row: prefer the table's own created_at (the same
// substr(created_at,1,10) grouping every other section uses), else the watchdog epoch stamp.
function fleetDayOf(createdAt, fallbackMs) {
  if (createdAt && /^\d{4}-\d{2}-\d{2}/.test(String(createdAt))) return String(createdAt).slice(0, 10);
  const ms = Number(fallbackMs);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

// A `typing-interaction-slow` row "has a paint stamp" only when buildSlowInteractionRow emitted a
// numeric `paintedMs` (the row reached the `painted` stage). `null`/absent means the trace ended
// without a paint -- its ktpMs is then key-to-expiry, not key-to-paint, and must not be read as one.
function slowRowHasPaintStamp(json) {
  return !!json && typeof json.paintedMs === 'number' && Number.isFinite(json.paintedMs);
}

function slowRowIsPaintedStage(json) {
  return !!json && json.lastStage === 'painted';
}

function topBlockerName(topOp) {
  if (topOp == null) return null; // the row carries no top blocker at all
  if (typeof topOp === 'string') return topOp;
  if (typeof topOp === 'object') return typeof topOp.name === 'string' ? topOp.name : '';
  return '';
}

function isUnknownBlockerName(name) {
  return name === '' || name === '(unknown)';
}

function tallyByKey(rows, keyFn) {
  const counts = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .map(([key, count]) => ({ key, count }));
}

function runFleetCensus({ dbPath, windowDays, json }) {
  if (!fs.existsSync(dbPath)) {
    const empty = { ok: true, empty: true, message: `[freeze-census --fleet] no database file at ${dbPath}` };
    if (json) console.log(JSON.stringify(empty, null, 2));
    else console.log(empty.message + ' -- nothing to report (read-only; never creates a DB).');
    return empty;
  }

  const db = openDatabase(dbPath);
  try {
    const sqliteVersion = db.prepare('SELECT sqlite_version() AS v').get().v;
    if (!tableExists(db, 'session_diagnostics')) {
      const empty = { ok: true, empty: true, message: '[freeze-census --fleet] no data -- session_diagnostics table does not exist yet' };
      if (json) console.log(JSON.stringify(empty, null, 2));
      else console.log(empty.message);
      return empty;
    }

    const sinceParam = `-${Math.floor(windowDays)} days`;
    const readRows = (event) => db.prepare(`
      SELECT session_id AS sessionId, created_at AS createdAt, details_json AS raw
      FROM session_diagnostics
      WHERE event = ? AND created_at >= datetime('now', ?)
      ORDER BY created_at, id
    `).all(event, sinceParam).map((r) => ({ sessionId: r.sessionId, createdAt: r.createdAt, raw: r.raw, json: fleetParse(r.raw) }));

    const rollupRows = readRows('typing-latency-rollup');
    const slowRows = readRows('typing-interaction-slow');
    const stallRows = readRows('mainloop-stall');

    const days = new Set();
    for (const r of [...rollupRows, ...slowRows]) days.add(fleetDayOf(r.createdAt, null));
    for (const r of stallRows) days.add(fleetDayOf(r.createdAt, r.json && (r.json.startedAt || r.json.endedAt)));
    const dayList = [...days].filter(Boolean).sort();

    const perDay = dayList.map((day) => {
      const dayRollups = rollupRows.filter((r) => fleetDayOf(r.createdAt, null) === day);
      const daySlows = slowRows.filter((r) => fleetDayOf(r.createdAt, null) === day);
      const dayStalls = stallRows.filter((r) => fleetDayOf(r.createdAt, r.json && (r.json.startedAt || r.json.endedAt)) === day);

      // --- keystroke tail (typing-latency-rollup; rows with 0 samples excluded from percentiles)
      const sampleRows = dayRollups.filter((r) => r.json && Number(r.json.ktpSamples) > 0);
      const covered = dayRollups.reduce((sum, r) => sum + (Number(r.json && r.json.ktpSamples) || 0), 0);
      const weightOf = (r, key) => ({ value: Number(r.json[key]), weight: Number(r.json.ktpSamples) });
      const maxKtpMs = sampleRows.length
        ? Math.max(...sampleRows.map((r) => Number(r.json.maxMs) || 0))
        : null;

      // --- typing minutes with main-loop blocking (mainLoopBlockedMs rides the rollup row)
      const blockRows = dayRollups.filter((r) => r.json && Number.isFinite(Number(r.json.mainLoopBlockedMs)));
      const blockedValues = blockRows.map((r) => Number(r.json.mainLoopBlockedMs) || 0);
      const topRows = dayRollups.filter((r) => r.json && r.json.mainLoopTopOp != null);
      const topNamed = topRows.filter((r) => !isUnknownBlockerName(topBlockerName(r.json.mainLoopTopOp)));
      const topRowsGe100 = topRows.filter((r) => (Number(r.json.mainLoopBlockedMs) || 0) >= 100);
      const topNamedGe100 = topRowsGe100.filter((r) => !isUnknownBlockerName(topBlockerName(r.json.mainLoopTopOp)));

      // --- slow interactions: paint stamp vs none (lastStage distribution per group)
      const painted = daySlows.filter((r) => slowRowHasPaintStamp(r.json) || slowRowIsPaintedStage(r.json));
      const unpainted = daySlows.filter((r) => !(slowRowHasPaintStamp(r.json) || slowRowIsPaintedStage(r.json)));
      const lastStageOf = (json) => (json && typeof json.lastStage === 'string' && json.lastStage) || '(none)';
      const over300Rows = painted.filter((r) => Number(r.json.ktpMs) > 300);
      const over1000Rows = painted.filter((r) => Number(r.json.ktpMs) > 1000);

      // --- mainloop-stall rows (added later; absent until then)
      const stallParsed = dayStalls.map((r) => r.json || {});
      const namedClassRows = stallParsed.filter((j) => {
        const cls = typeof j.class === 'string' ? j.class : '';
        return cls !== '' && cls !== 'unknown';
      });
      const classOpTotals = new Map();
      for (const j of stallParsed) {
        const cls = typeof j.class === 'string' && j.class ? j.class : '(none)';
        const op = typeof j.op === 'string' && j.op ? j.op : '(none)';
        const key = `${cls}\u0000${op}`;
        const cur = classOpTotals.get(key) || { class: cls, op, blockedMs: 0, rows: 0 };
        cur.blockedMs += Number(j.blockedMs) || 0;
        cur.rows += 1;
        classOpTotals.set(key, cur);
      }
      const topClassOp = [...classOpTotals.values()]
        .sort((a, b) => b.blockedMs - a.blockedMs || b.rows - a.rows)
        .slice(0, 10);

      return {
        day,
        keystrokes: {
          covered,
          rollupRows: dayRollups.length,
          rowsWithSamples: sampleRows.length,
          rowsWithoutSamples: dayRollups.length - sampleRows.length,
          weightedP50Ms: weightedPercentile(sampleRows.map((r) => weightOf(r, 'p50Ms')), 0.5),
          weightedP95Ms: weightedPercentile(sampleRows.map((r) => weightOf(r, 'p95Ms')), 0.95),
          weightedP99Ms: weightedPercentile(sampleRows.map((r) => weightOf(r, 'p99Ms')), 0.99),
          maxKtpMs,
        },
        keystrokeThresholds: {
          over100Ms: {
            available: false,
            count: null,
            reason: 'typing-latency-rollup rows carry p50/p95/p99/max only; no row persists keystrokes '
              + 'below the 300 ms typing-interaction-slow emit threshold, so no >100 ms count exists.',
          },
          over300Ms: painted.length
            ? { available: true, count: over300Rows.length, source: 'typing-interaction-slow rows with a paint stamp (lower bound: 1/s-per-session throttle)' }
            : { available: false, count: null, reason: 'no typing-interaction-slow row with a paint stamp on this day' },
          over1000Ms: painted.length
            ? { available: true, count: over1000Rows.length, source: 'typing-interaction-slow rows with a paint stamp and ktpMs > 1000 (lower bound: throttle)' }
            : { available: false, count: null, reason: 'no typing-interaction-slow row with a paint stamp on this day' },
        },
        mainLoop: {
          rollupRowsWithBlockData: blockRows.length,
          minutesBlockedGe200: blockedValues.filter((v) => v >= 200).length,
          minutesBlockedGe1000: blockedValues.filter((v) => v >= 1000).length,
          worstMinuteBlockedMs: blockedValues.length ? Math.max(...blockedValues) : 0,
          topBlockerMinutes: topRows.length,
          topBlockerNamed: topNamed.length,
          topBlockerUnknown: topRows.length - topNamed.length,
          topBlockerMinutesGe100: topRowsGe100.length,
          topBlockerNamedGe100: topNamedGe100.length,
          topBlockerUnknownGe100: topRowsGe100.length - topNamedGe100.length,
        },
        slowInteractions: {
          rows: daySlows.length,
          hasPaintStamp: painted.length,
          noPaintStamp: unpainted.length,
          lastStageHasPaint: tallyByKey(painted, (r) => lastStageOf(r.json)).map((t) => ({ lastStage: t.key, rows: t.count })),
          lastStageNoPaint: tallyByKey(unpainted, (r) => lastStageOf(r.json)).map((t) => ({ lastStage: t.key, rows: t.count })),
        },
        mainloopStall: {
          rows: stallParsed.length,
          namedClassShare: stallParsed.length ? Number((namedClassRows.length / stallParsed.length).toFixed(4)) : null,
          topClassOp,
        },
      };
    });

    // Census fields, trailing 24 h (the flat block the nightly report reads). Only the
    // subset this instrument can honestly produce from a read-only telemetry.db is filled; the
    // rest are null with a note, never a fabricated 0.
    const since24h = '-24 hours';
    const countRows = (event, extraSql = '') => db.prepare(`
      SELECT COUNT(*) AS n FROM session_diagnostics
      WHERE event = ? AND created_at >= datetime('now', ?) ${extraSql}
    `).get(event, since24h).n;
    const stall24 = db.prepare(`
      SELECT details_json AS raw FROM session_diagnostics
      WHERE event = 'mainloop-stall' AND created_at >= datetime('now', ?)
    `).all(since24h).map((r) => fleetParse(r.raw) || {});
    const stall24Named = stall24.filter((j) => {
      const cls = typeof j.class === 'string' ? j.class : '';
      return cls !== '' && cls !== 'unknown';
    }).length;
    const freeze24 = countRows('typing-freeze', "AND json_extract(details_json, '$.severity') = 'freeze'");
    const slow24 = countRows('typing-interaction-slow');
    const slow24Painted = db.prepare(`
      SELECT details_json AS raw FROM session_diagnostics
      WHERE event = 'typing-interaction-slow'
        AND created_at >= datetime('now', ?)
        AND json_extract(details_json, '$.paintedMs') IS NOT NULL
    `).all(since24h).map((r) => fleetParse(r.raw) || {});
    const censusFields24h = {
      typing_freezes_24h: freeze24,
      typing_slow_24h: slow24,
      stall_named_share_24h: stall24.length >= 5 ? Number((stall24Named / stall24.length).toFixed(4)) : null,
      server_boots_24h: countRows('server-boot-gap'),
      typing_noticeable_24h: slow24Painted.filter((j) => Number(j.ktpMs) > 100).length,
      // Lists no tripwire evaluation here (that runs nightly); reported as an empty list
      // so the shape is stable rather than absent.
      tripwires_tripped: [],
      server_silent_ms_24h: null,
    };
    const censusFields24hNotes = {
      stall_named_share_24h: 'null below 5 mainloop-stall rows in the window',
      server_silent_ms_24h: 'null until server-boot-gap rows carry silentMs',
      typing_noticeable_24h: 'lower bound: only keystrokes that produced a typing-interaction-slow row are visible (>300 ms emit threshold)',
    };

    const result = {
      meta: {
        generatedAtUtc: new Date().toISOString(),
        dbPath,
        days: Math.floor(windowDays),
        window: sinceParam,
        readOnly: true,
        sqliteVersion,
        fleet: true,
        rowsScanned: { rollups: rollupRows.length, slowInteractions: slowRows.length, mainloopStall: stallRows.length },
      },
      days: perDay,
      censusFields24h,
      censusFields24hNotes,
      // The freeze-event read-registry, counted over the same window (`--events` prints it
      // alone). Included in both the JSON and the human report so the registry is a live reader.
      freezeEventTable: freezeEventCounts(db, sinceParam),
    };

    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return result;
    }

    printFleetReport(result, FLEET_STATUS_ALARM_MS);
    return result;
  } finally {
    try { db.close(); } catch (e) { /* expected: closing an already-closed/readonly handle is best-effort on the way out */ }
  }
}

function printFleetReport(result, statusAlarmMs) {
  console.log(`=== freeze-census --fleet (per UTC day, last ${result.meta.days}d; read-only) ===`);
  console.log(`database: ${result.meta.dbPath}  sqlite ${result.meta.sqliteVersion}  `
    + `rows: rollups=${result.meta.rowsScanned.rollups} slow=${result.meta.rowsScanned.slowInteractions} mainloop-stall=${result.meta.rowsScanned.mainloopStall}`);
  console.log('');
  if (!result.days.length) console.log('(no freeze-family rows in the window)');
  for (const d of result.days) {
    const k = d.keystrokes;
    console.log(`${d.day}  keystrokes covered=${k.covered} rollupRows=${k.rollupRows} (withSamples=${k.rowsWithSamples}, withoutSamples=${k.rowsWithoutSamples})`);
    console.log(`  key-to-paint weighted p50/p95/p99 = ${nz(k.weightedP50Ms)}/${nz(k.weightedP95Ms)}/${nz(k.weightedP99Ms)} ms  max=${nz(k.maxKtpMs)}`);
    console.log(`  keystrokes over 100ms=${thresholdText(d.keystrokeThresholds.over100Ms)} over 300ms=${thresholdText(d.keystrokeThresholds.over300Ms)} over 1000ms=${thresholdText(d.keystrokeThresholds.over1000Ms)}`);
    const m = d.mainLoop;
    console.log(`  typing minutes with main-loop blocking >=200ms=${m.minutesBlockedGe200} >=1000ms=${m.minutesBlockedGe1000} worst=${m.worstMinuteBlockedMs}ms `
      + `(rollup rows carrying block data=${m.rollupRowsWithBlockData})`);
    console.log(`  top-blocker minutes named=${m.topBlockerNamed} unknown=${m.topBlockerUnknown} (of ${m.topBlockerMinutes}); `
      + `blocks>=100ms: named=${m.topBlockerNamedGe100} unknown=${m.topBlockerUnknownGe100} (of ${m.topBlockerMinutesGe100})`);
    const s = d.slowInteractions;
    console.log(`  typing-interaction-slow rows=${s.rows}: has-paint-stamp=${s.hasPaintStamp} no-paint-stamp=${s.noPaintStamp}`);
    if (s.lastStageHasPaint.length) console.log(`    has-paint lastStage: ${s.lastStageHasPaint.map((x) => `${x.lastStage}=${x.rows}`).join(', ')}`);
    if (s.lastStageNoPaint.length) console.log(`    no-paint lastStage: ${s.lastStageNoPaint.map((x) => `${x.lastStage}=${x.rows}`).join(', ')}`);
    const st = d.mainloopStall;
    if (st.rows) {
      console.log(`  mainloop-stall rows=${st.rows} named-class share=${nz(st.namedClassShare)}`);
      for (const p of st.topClassOp) console.log(`    ${p.class} / ${p.op}: blockedMs=${p.blockedMs} rows=${p.rows}`);
    } else {
      console.log('  mainloop-stall rows: none in this window (event not emitted yet)');
    }
    console.log('');
  }
  console.log(`status surface golden_signals.event_loop_p99_ms is reported as a VALUE; it counts as a detection only above its ${statusAlarmMs} ms alarm threshold.`);
  console.log('');
  console.log('=== census fields (trailing 24h) ===');
  for (const [key, value] of Object.entries(result.censusFields24h)) {
    const note = result.censusFields24hNotes[key] ? `  (${result.censusFields24hNotes[key]})` : '';
    console.log(`  ${key}: ${Array.isArray(value) ? `[${value.join(', ')}]` : nz(value)}${note}`);
  }
  console.log('');
  if (Array.isArray(result.freezeEventTable)) {
    console.log('=== freeze-event table (rows in window; `--events` for the same list alone) ===');
    for (const row of result.freezeEventTable) console.log(`  ${row.name}: ${row.count}`);
    console.log('');
  }
}

function thresholdText(entry) {
  if (entry && entry.available) return String(entry.count);
  return `unavailable (${entry && entry.reason ? entry.reason : 'no rows'})`;
}

// One read-only GROUP BY over session_diagnostics counts every name the freeze instrument
// owns -- the reader registration buys (a table name is genuinely consumed, not merely declared).
function freezeEventCounts(db, sinceParam) {
  const names = FREEZE_EVENT_TABLE.map((row) => row.name);
  if (!names.length) return [];
  const placeholders = names.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT event, COUNT(*) AS n FROM session_diagnostics
    WHERE event IN (${placeholders}) AND created_at >= datetime('now', ?)
    GROUP BY event
  `).all(...names, sinceParam);
  const counts = new Map(rows.map((r) => [r.event, r.n]));
  return FREEZE_EVENT_TABLE.map((row) => ({ name: row.name, count: counts.get(row.name) || 0 }));
}

// `--events`: print the per-name row count. Read-only; mirrors runFleetCensus's DB guards.
function runEventsMode({ dbPath, windowDays, json }) {
  if (!fs.existsSync(dbPath)) {
    const empty = { ok: true, empty: true, message: `[freeze-census --events] no database file at ${dbPath}` };
    if (json) console.log(JSON.stringify(empty, null, 2));
    else console.log(`${empty.message} -- nothing to report (read-only; never creates a DB).`);
    return empty;
  }
  const db = openDatabase(dbPath);
  try {
    const sinceParam = `-${Math.floor(windowDays)} days`;
    if (!tableExists(db, 'session_diagnostics')) {
      const empty = { ok: true, empty: true, message: '[freeze-census --events] no data -- session_diagnostics table does not exist yet' };
      if (json) console.log(JSON.stringify(empty, null, 2));
      else console.log(empty.message);
      return empty;
    }
    const events = freezeEventCounts(db, sinceParam);
    const result = { ok: true, window: sinceParam, tableSize: events.length, events };
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return result;
    }
    console.log(`=== freeze-census --events (last ${Math.floor(windowDays)}d; read-only) ===`);
    for (const row of events) console.log(`  ${row.name}: ${row.count}`);
    return result;
  } finally {
    try { db.close(); } catch (e) { /* expected: closing an already-closed/readonly handle is best-effort on the way out */ }
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usageText());
    return;
  }
  if (args.events) runEventsMode(args);
  else if (args.fleet) runFleetCensus(args);
  else runCensus(args);
}

if (require.main === module) main();

module.exports = {
  runCensus, runFleetCensus, runEventsMode, resolveDefaultDbPath, parseArgs, parseWindowDays,
  pairReadinessEpisodes, toEpochMs, dayOf, countOverlayFlapStorms, countByDay, weightedPercentile,
  usageText, FREEZE_EVENT_TABLE, freezeEventCounts,
};
