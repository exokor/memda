#!/usr/bin/env node
'use strict';

// The read-only
// PARK-COMPACTION census — the measurement that decides whether the flag ships default-ON
// ("the cost of /compact on a ~450k context vs the wakes it saves").
//
// WHAT IT ANSWERS, per program LANE (a program_lanes row with a ctm_session_id):
//   * the median `cache_read` per recorded provider call, and
//   * the $ per TERMINAL FACT (a report that closes a piece of work),
//   split BEFORE vs AFTER the lane's first compaction.
//
// THE TWO SOURCES (both already recorded; nothing is parsed from a transcript):
//   * `usage_calls` in `<dataDir>/usage.db` — CTM's per-request usage ledger (`cache_read`,
//     `cost_micros`, `ts`) — the same recorded source bin/lead-scorecard.js and bin/lead-wait-census.js
//     read. A lane's calls are the rows of the provider sessions its CTM id maps to (see
//     `laneProviderSessions`); a ledger whose rows are already keyed by the CTM id
//     is read as-is.
//   * `program_reports` in `<dataDir>/core.db` — the lane's terminal facts.
//
// THE SPLIT POINT. There is no durable compaction marker: lib/program/park.js's exactly-one-per-park
// memory is process-local on purpose (the park identity is a turn id, not a row). The census
// therefore uses the only recorded witness of the same event — the FIRST call whose `cache_read`
// crossed PARK_COMPACT_TOKENS, which is exactly the park that triggered the compaction. Calls up to and
// including it are BEFORE; every later call is AFTER. A lane that never crossed has no AFTER row.
//
// READ-ONLY. Both databases are opened `{ readOnly: true }` and never written. Output is aggregates —
// ticket ids, slugs, counts, medians, dollars — and the only file this tool may ever write is the
// optional `--json <file>`.
//
// usage:
//   node bin/park-compact-census.js [--data-dir <dir>] [--json <file>]

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { getDataDir, getDefaultDataDir } = require('../lib/data-dir');
const { PARK_COMPACT_TOKENS } = require('../lib/program/park');

const MICROS_PER_USD = 1e6;
// The "a report with state done/landed" rule needs the store's CHECK to admit 'ready' (review) and 'dropped'
// (the TL ended its lane) as its terminal members; the brief's own spelling is accepted too, so a
// widened CHECK can never silently measure zero facts.
const TERMINAL_FACT_STATES = Object.freeze(['done', 'landed', 'ready', 'dropped']);
// The ledger stores session ids as TEXT; bound as one json array so no SQL is ever built from values.
const CALL_ROWS_CAP = 200000;

class UsageError extends Error {}

function usage() {
  return [
    'usage: node bin/park-compact-census.js [--data-dir <dir>] [--json <file>]',
    '  --data-dir <dir>  directory holding usage.db and core.db (default: the CTM data dir)',
    '  --json <file>     write the same numbers as JSON (the only file this tool may write)',
  ].join('\n');
}

function parseArgs(argv) {
  const parsed = { dataDir: null, json: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--data-dir' || arg === '--json') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      i += 1;
      if (arg === '--data-dir') parsed.dataDir = value;
      else parsed.json = value;
      continue;
    }
    throw new UsageError(`unknown option ${arg}`);
  }
  return parsed;
}

/** `--data-dir`, else the CTM data dir when it is the literal default (the lead-wait-census rule). */
function resolveDataDir(dataDir) {
  const literal = path.resolve(getDefaultDataDir());
  if (dataDir) return path.resolve(dataDir);
  const resolved = path.resolve(getDataDir());
  return resolved === literal ? resolved : literal;
}

/** A read-only handle, or null when the file is absent (a machine with no ledger is not an error). */
function openReadOnlyDb(file) {
  try {
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return null; // expected: no such db yet (a fresh data dir) — the caller reports it as unmeasured
  }
}

function hasTable(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name));
  } catch {
    return false;
  }
}

function columnsOf(db, name) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((row) => String(row.name)));
  } catch {
    return new Set(); // expected: an unreadable/absent table means "no such column" to every caller
  }
}

/** Every program lane that has a CTM session (a lane with no session has no usage to measure). */
function readProgramLanes(coreDb) {
  if (!coreDb || !hasTable(coreDb, 'program_lanes')) return [];
  const cols = columnsOf(coreDb, 'program_lanes');
  if (!['ticket_id', 'slug', 'ctm_session_id'].every((name) => cols.has(name))) return [];
  const rows = coreDb.prepare(`SELECT ticket_id, program_id, slug, ctm_session_id FROM program_lanes
                                WHERE ctm_session_id IS NOT NULL AND ctm_session_id <> '' ORDER BY ticket_id ASC`).all();
  return rows.map((row) => ({
    ticketId: String(row.ticket_id),
    programId: row.program_id == null ? '' : String(row.program_id),
    slug: String(row.slug),
    ctmSessionId: String(row.ctm_session_id),
  }));
}

/** Every terminal fact of one lane, oldest first. */
function readTerminalFacts(coreDb, ticketId) {
  if (!coreDb || !hasTable(coreDb, 'program_reports')) return [];
  const cols = columnsOf(coreDb, 'program_reports');
  if (!['ticket_id', 'state', 'at'].every((name) => cols.has(name))) return [];
  const placeholders = TERMINAL_FACT_STATES.map(() => '?').join(',');
  return coreDb.prepare(`SELECT at FROM program_reports WHERE ticket_id = ? AND state IN (${placeholders}) ORDER BY at ASC, id ASC`)
    .all(String(ticketId), ...TERMINAL_FACT_STATES)
    .map((row) => ({ at: row.at == null ? null : String(row.at) }));
}

/**
 * The provider session ids a CTM session's ledger rows carry. The self rows of `agent_sessions` when
 * that mapping table exists; otherwise the CTM id itself (where the usage file —
 * and so the ledger row — is NAMED by the CTM session id). Bounded and never interpolated.
 */
function laneProviderSessions(coreDb, ctmSessionId) {
  const id = String(ctmSessionId);
  if (!coreDb || !hasTable(coreDb, 'agent_sessions')) return [id];
  const cols = columnsOf(coreDb, 'agent_sessions');
  if (!['agent_session_id', 'ctm_session_id'].every((name) => cols.has(name))) return [id];
  try {
    const rows = coreDb.prepare(`SELECT DISTINCT agent_session_id FROM agent_sessions
                                  WHERE ctm_session_id = ? AND agent_session_id IS NOT NULL AND agent_session_id <> ''`)
      .all(id);
    const ids = rows.map((row) => String(row.agent_session_id)).filter(Boolean);
    return ids.length ? ids : [id];
  } catch {
    return [id]; // expected: an unreadable mapping table falls back to the ledger's CTM-id convention
  }
}

/** The recorded calls of one lane, oldest first: { ts, cacheRead, costUsd }. */
function readLaneCalls(usageDb, sessionIds) {
  if (!usageDb || !sessionIds.length || !hasTable(usageDb, 'usage_calls')) return [];
  const cols = columnsOf(usageDb, 'usage_calls');
  if (!['session_id', 'ts', 'cache_read'].every((name) => cols.has(name))) return [];
  const costExpr = cols.has('cost_micros') ? 'cost_micros' : 'NULL';
  const keyOrder = cols.has('call_key') ? ', call_key ASC' : '';
  const ids = JSON.stringify(sessionIds.map(String));
  const rows = usageDb.prepare(`SELECT ts, cache_read AS cache_read, ${costExpr} AS cost_micros FROM usage_calls
                                 WHERE session_id IN (SELECT value FROM json_each(?))
                                 ORDER BY ts ASC${keyOrder} LIMIT ?`).all(ids, CALL_ROWS_CAP);
  return rows.map((row) => ({
    ts: Number(row.ts),
    cacheRead: Number(row.cache_read) || 0,
    costUsd: row.cost_micros == null ? null : Number(row.cost_micros) / MICROS_PER_USD,
  }));
}

function median(values) {
  const list = (Array.isArray(values) ? values : []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

function isoMs(value) {
  const ms = Date.parse(String(value == null ? '' : value));
  return Number.isFinite(ms) ? ms : null;
}

/** The first call whose cache_read crossed PARK_COMPACT_TOKENS — the park that asked for the compaction. */
function firstCompactionTs(calls) {
  for (const call of calls) if (call.cacheRead > PARK_COMPACT_TOKENS) return call.ts;
  return null;
}

/** $ per terminal fact, or null when nothing priced contributed (never a fake 0). */
function usdPerFact(calls, facts) {
  if (!facts) return null;
  let total = 0;
  let priced = false;
  for (const call of calls) {
    if (call.costUsd == null) continue;
    total += call.costUsd;
    priced = true;
  }
  return priced ? total / facts : null;
}

/**
 * One lane's before/after rows. PURE over its arguments (no db, no clock).
 * @param {{ticketId:string, slug:string, ctmSessionId:string}} lane
 * @param {Array<{ts:number, cacheRead:number, costUsd:number|null}>} calls oldest first
 * @param {Array<{at:string|null}>} facts
 */
function laneRows(lane, calls, facts) {
  const splitTs = firstCompactionTs(calls);
  const before = splitTs == null ? calls : calls.filter((call) => call.ts <= splitTs);
  const after = splitTs == null ? [] : calls.filter((call) => call.ts > splitTs);
  const factMs = facts.map((fact) => isoMs(fact.at));
  const factsBefore = splitTs == null ? facts.length : factMs.filter((ms) => ms != null && ms <= splitTs).length;
  const factsAfter = splitTs == null ? 0 : factMs.filter((ms) => ms != null && ms > splitTs).length;
  const base = {
    ticketId: lane.ticketId, slug: lane.slug, ctmSessionId: lane.ctmSessionId, compacted: splitTs != null,
  };
  return [
    {
      ...base, window: 'before', calls: before.length,
      medianCacheRead: median(before.map((call) => call.cacheRead)),
      facts: factsBefore, usdPerFact: usdPerFact(before, factsBefore),
    },
    {
      ...base, window: splitTs == null ? 'after (none)' : 'after', calls: after.length,
      medianCacheRead: median(after.map((call) => call.cacheRead)),
      facts: factsAfter, usdPerFact: usdPerFact(after, factsAfter),
    },
  ];
}

function formatTokens(value) {
  if (value == null || !Number.isFinite(value)) return 'n/a';
  return String(Math.round(value));
}

function formatUsd(value) {
  if (value == null || !Number.isFinite(value)) return 'n/a';
  return `$${value.toFixed(4)}`;
}

/** The printed table: one row per (lane, window). */
function formatTable(rows) {
  const header = ['lane', 'window', 'calls', 'median cache_read', '$ per terminal fact', 'facts'];
  const body = rows.map((row) => [
    `${row.slug} (${row.ticketId})`, row.window, String(row.calls), formatTokens(row.medianCacheRead),
    formatUsd(row.usdPerFact), String(row.facts),
  ]);
  const widths = header.map((cell, index) => Math.max(cell.length, ...body.map((line) => line[index].length)));
  const render = (line) => line.map((cell, index) => cell.padEnd(widths[index])).join('  ').replace(/\s+$/, '');
  const lines = [render(header), widths.map((width) => '-'.repeat(width)).join('  ')];
  for (const line of body) lines.push(render(line));
  if (!rows.length) lines.push('(no program lanes with a CTM session were found)');
  return lines.join('\n');
}

/**
 * The whole read: program lanes + their recorded calls + their terminal facts -> census rows.
 * @param {{coreDb:object|null, usageDb:object|null}} deps already-open READ-ONLY handles
 */
function runCensus({ coreDb = null, usageDb = null } = {}) {
  const lanes = readProgramLanes(coreDb);
  const rows = [];
  for (const lane of lanes) {
    const calls = readLaneCalls(usageDb, laneProviderSessions(coreDb, lane.ctmSessionId));
    rows.push(...laneRows(lane, calls, readTerminalFacts(coreDb, lane.ticketId)));
  }
  return { lanes: lanes.length, rows };
}

function main(argv = process.argv.slice(2), { out = process.stdout } = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    out.write(`${usage()}\n`);
    return 0;
  }
  const dataDir = resolveDataDir(args.dataDir);
  const coreDb = openReadOnlyDb(path.join(dataDir, 'core.db'));
  const usageDb = openReadOnlyDb(path.join(dataDir, 'usage.db'));
  const census = runCensus({ coreDb, usageDb });
  out.write(`[park-compact-census] data-dir ${dataDir}\n`);
  out.write(`${formatTable(census.rows)}\n`);
  if (args.json) fs.writeFileSync(args.json, `${JSON.stringify({ data_dir: dataDir, ...census }, null, 2)}\n`);
  if (coreDb) coreDb.close();
  if (usageDb) usageDb.close();
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`[park-compact-census] ${(error && error.message) || error}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  main, runCensus, formatTable, laneRows, readProgramLanes, readTerminalFacts, readLaneCalls,
  laneProviderSessions, firstCompactionTs, median, usdPerFact, parseArgs, resolveDataDir,
  TERMINAL_FACT_STATES, CALL_ROWS_CAP, UsageError,
};
