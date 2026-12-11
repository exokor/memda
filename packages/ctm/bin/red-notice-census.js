#!/usr/bin/env node
'use strict';

//
// The read-only cost census for the red-notice fan-out and the queue-owned fixer. It re-derives
// the rows from the two live stores and nothing else:
//
//   section 1  landing attentions  `core.db`.`program_events`, rows with kind='attention' whose
//                                  payload.source is 'landing', grouped by payload.reason — rows,
//                                  distinct target sessions, delivered and target_gone.
//   section 2  induced turns       the DELIVERED notices of the reasons that reach a session
//                                  (default landing:code_red and outcome:reverted, plus --reason),
//                                  joined to `usage.db`.`usage_calls` in the 5 minutes after
//                                  delivery. Labelled an UPPER BOUND: the window may hold unrelated
//                                  work, but the drain only delivers to an idle target, so the turn
//                                  is caused by the notice.
//   section 3  fixer attempts      `<landingRoot>/fix-requests/*.json` — requests by kind and by
//                                  createdAt UTC day, the calls/cost of every session a record
//                                  names (legacy `session`, new `attempts[]`/`fixer`), the
//                                  max/median calls per fixer session, and the spawns per UTC day.
//                                  These are the observations behind the LAND_RED_FIXER_MAX_CALLS
//                                  and LAND_RED_FIXER_PER_DAY constants.
//
// READ-ONLY. Both stores are opened `{ readonly: true, fileMustExist: true }` (SQLite "mode=ro"),
// the second ATTACHed onto the first connection — SQLite opens an attached database read-only while
// the main connection is read-only, so neither file is written even when it is mode 0444. The
// script writes nothing at all: not to a database, not to the landing root.
//
// Usage:
//   node bin/red-notice-census.js [--since YYYY-MM-DD] [--until YYYY-MM-DD] \
//     [--data-dir DIR] [--landing-root DIR] [--reason r1,r2] [--json]
//
// `--since`/`--until` are UTC day starts and the window is `[since, until)` over `created_at_ms`.
// Exit 0 on success, 2 when a database file is missing or unreadable, 1 on a usage error.

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { getDataDir } = require('../lib/data-dir');
const { commonDir } = require('../lib/landing/git');

// The two reasons a DELIVERED notice is counted as an induced turn. --reason adds more.
const DEFAULT_INDUCED_REASONS = Object.freeze(['landing:code_red', 'outcome:reverted']);
// "a turn within 5 min of delivery".
const INDUCED_WINDOW_MS = 300000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

class UsageError extends Error {}
class UnreadableError extends Error {}

// -------------------------------------------------------------------------------------------------
// arguments
// -------------------------------------------------------------------------------------------------

/** A `YYYY-MM-DD` UTC day start in ms. The window is inclusive at `since`, exclusive at `until`. */
function parseDay(value, flag) {
  if (!DAY_RE.test(String(value))) throw new UsageError(`${flag} must be YYYY-MM-DD`);
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) throw new UsageError(`${flag} is not a real date: ${value}`);
  return ms;
}

function parseArgs(argv) {
  const options = {
    since: null, until: null, dataDir: null, landingRoot: null, json: false, reasons: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name !== '--since' && name !== '--until' && name !== '--data-dir'
      && name !== '--landing-root' && name !== '--reason') {
      throw new UsageError(`unknown argument ${arg}`);
    }
    const value = eq === -1 ? argv[index += 1] : arg.slice(eq + 1);
    if (value === undefined || value === '') throw new UsageError(`${name} requires a value`);
    if (name === '--since') options.since = parseDay(value, '--since');
    else if (name === '--until') options.until = parseDay(value, '--until');
    else if (name === '--data-dir') options.dataDir = value;
    else if (name === '--landing-root') options.landingRoot = value;
    else options.reasons = String(value).split(',').map((part) => part.trim()).filter(Boolean);
  }
  return options;
}

/** `--reason` entries, then the defaults that were not already named. */
function inducedReasons(extra) {
  const ordered = [];
  for (const reason of [...extra, ...DEFAULT_INDUCED_REASONS]) {
    if (!ordered.includes(reason)) ordered.push(reason);
  }
  return ordered;
}

// The landing root default is `$(git rev-parse --git-common-dir)/landing` — the same resolution
// lib/landing/state.js's `landingDir` uses, so the census reads exactly the directory the queue
// writes. Outside a repository the resolution fails; that is one line on stderr and exit 2, not a
// stack trace, so a run from the wrong directory is obvious.
function resolveLandingRoot(options) {
  if (options.landingRoot) return path.resolve(options.landingRoot);
  try {
    return path.join(commonDir(process.cwd()), 'landing');
  } catch (error) {
    throw new UnreadableError(`cannot resolve the landing root from ${process.cwd()}: ${(error && error.message) || error}`);
  }
}

// -------------------------------------------------------------------------------------------------
// storage
// -------------------------------------------------------------------------------------------------

/**
 * Open a database READ-ONLY. On failure the thrown error NAMES the unreadable file, so the exit-2
 * diagnostic points at core.db or usage.db rather than at the directory.
 */
function openReadonly(file) {
  try {
    return new Database(file, { readonly: true, fileMustExist: true });
  } catch (error) {
    throw new UnreadableError(`cannot open ${file}: ${(error && error.message) || error}`);
  }
}

/** The `[since, until)` conditions over `created_at_ms`, plus their bound values. */
function windowConditions(options) {
  const conditions = [];
  const values = [];
  if (options.since !== null) {
    conditions.push('created_at_ms >= ?');
    values.push(options.since);
  }
  if (options.until !== null) {
    conditions.push('created_at_ms < ?');
    values.push(options.until);
  }
  return { conditions, values };
}

const LANDING_ATTENTION_WHERE = "kind = 'attention' and json_extract(payload_json, '$.source') = 'landing'";

/** Section 1: landing attentions by reason. */
function landingAttentions(core, options) {
  const { conditions, values } = windowConditions(options);
  const where = [LANDING_ATTENTION_WHERE, ...conditions].join(' and ');
  const rows = core.prepare(
    `select json_extract(payload_json, '$.reason') as reason,
            count(*) as rows,
            count(distinct target_ctm_session_id) as sessions,
            sum(case when state = 'delivered' then 1 else 0 end) as delivered,
            sum(case when state = 'target_gone' then 1 else 0 end) as target_gone
       from program_events
      where ${where}
      group by reason
      order by rows desc, reason`,
  ).all(...values);
  const reasons = rows.map((row) => ({
    reason: row.reason === null || row.reason === undefined ? null : String(row.reason),
    rows: Number(row.rows) || 0,
    sessions: Number(row.sessions) || 0,
    delivered: Number(row.delivered) || 0,
    target_gone: Number(row.target_gone) || 0,
  }));
  const totals = reasons.reduce((acc, row) => ({
    rows: acc.rows + row.rows,
    delivered: acc.delivered + row.delivered,
    target_gone: acc.target_gone + row.target_gone,
  }), { rows: 0, delivered: 0, target_gone: 0 });
  // Distinct targets is a distinct-count over the whole row set, not a sum of per-reason counts:
  // one session can be the target of several reasons.
  const distinct = core.prepare(
    `select count(distinct target_ctm_session_id) as n from program_events where ${where}`,
  ).get(...values);
  totals.sessions = Number(distinct && distinct.n) || 0;
  return { reasons, totals };
}

/** Section 2: the calls (and their cost, and their max context) in the 5 min after each delivery. */
function inducedTurns(core, options) {
  const { conditions, values } = windowConditions(options);
  const deliveredStmt = core.prepare(
    `select target_ctm_session_id as session_id, delivered_at_ms as delivered_at_ms
       from program_events
      where ${[LANDING_ATTENTION_WHERE, "json_extract(payload_json, '$.reason') = ?",
        "state = 'delivered'", 'delivered_at_ms is not null', ...conditions].join(' and ')}
      order by delivered_at_ms, id`,
  );
  const window = core.prepare(
    `select count(*) as calls,
            coalesce(sum(cost_micros), 0) as cost_micros,
            coalesce(max(input + cache_read + cache_write_5m + cache_write_1h), 0) as max_context
       from usage.usage_calls
      where session_id = ? and ts between ? and ?`,
  );
  const reasons = inducedReasons(options.reasons).map((reason) => {
    const delivered = deliveredStmt.all(reason, ...values);
    let withTurn = 0;
    let calls = 0;
    let costMicros = 0;
    let contextSum = 0;
    for (const row of delivered) {
      const at = Number(row.delivered_at_ms);
      const turn = window.get(String(row.session_id), at, at + INDUCED_WINDOW_MS);
      const turnCalls = Number(turn.calls) || 0;
      if (turnCalls === 0) continue;
      withTurn += 1;
      calls += turnCalls;
      costMicros += Number(turn.cost_micros) || 0;
      contextSum += Number(turn.max_context) || 0;
    }
    return {
      reason,
      delivered: delivered.length,
      with_turn: withTurn,
      calls,
      usd: Math.round(costMicros / 10000) / 100,
      avg_max_context: withTurn === 0 ? 0 : Math.round(contextSum / withTurn),
    };
  });
  return { window_ms: INDUCED_WINDOW_MS, upper_bound: true, reasons };
}

// -------------------------------------------------------------------------------------------------
// section 3 — the queue-owned fixer
// -------------------------------------------------------------------------------------------------

/** A record's UTC day, from an ISO stamp; `null` for an unparseable/absent one. */
function utcDay(stamp) {
  if (typeof stamp !== 'string' || stamp.length < 10) return null;
  const ms = Date.parse(stamp);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

/**
 * Every session a fix request names, with whether the request SPAWNED it (`spawn`) or
 * WOKE an existing lane (`wake`). Legacy records carry `session: {id, op, at}`; newer records carry
 * `fixer: {sessionId, attempt, at}` and an `attempts[]` array (each entry a finished attempt with
 * its own `sessionId`). Both spellings of the legacy id are read.
 *
 * The distinction is load-bearing for section 3: a woken culprit is a pre-existing lane whose
 * `usage_calls` history is its WHOLE session (thousands of calls), so it must never be read as the
 * fixer's per-attempt spend — the maximum over spawned fix sessions only.
 */
function recordSessions(record) {
  const sessions = [];
  const legacy = record && record.session;
  if (legacy && typeof legacy === 'object') {
    const id = legacy.sessionId || legacy.id;
    if (id) sessions.push({ session_id: String(id), at: legacy.at, spawn: legacy.op === 'spawn' });
  }
  const attempts = record && record.attempts;
  if (Array.isArray(attempts)) {
    // Every array entry is one attempt of a spawned fixer, whatever its outcome.
    for (const attempt of attempts) {
      if (!attempt || typeof attempt !== 'object') continue;
      const id = attempt.sessionId || attempt.session_id;
      if (!id) continue;
      sessions.push({ session_id: String(id), at: attempt.at, spawn: true });
    }
  }
  const fixer = record && record.fixer;
  // A live stamp whose session is not also an attempt entry (the attempt is appended when it ends).
  if (fixer && typeof fixer === 'object' && fixer.sessionId
    && !sessions.some((entry) => entry.session_id === String(fixer.sessionId))) {
    sessions.push({ session_id: String(fixer.sessionId), at: fixer.at, spawn: true });
  }
  return sessions;
}

/** Read every `<root>/fix-requests/*.json`. A missing directory is an empty list; a torn file is named. */
function readFixRequestRecords(root) {
  const dir = path.join(root, 'fix-requests');
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    /* expected: no decision has ever written a fix request in this repository — an empty list */
    void error;
    return { dir, records: [], skipped: [] };
  }
  const records = [];
  const skipped = [];
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') records.push(parsed);
      else skipped.push(file);
    } catch (error) {
      /* REPORT: one torn request must not hide the requests beside it, so it is skipped and named */
      void error;
      skipped.push(file);
    }
  }
  return { dir, records, skipped };
}

function bump(map, key) {
  if (key === null) return;
  map[key] = (map[key] || 0) + 1;
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** max/median/total calls and usd over the MEASURED sessions (those with at least one usage row). */
function sessionStats(sessions) {
  const measured = sessions.filter((entry) => entry.calls > 0);
  const micros = measured.reduce((sum, entry) => sum + entry.cost_micros, 0);
  return {
    distinct: sessions.length,
    with_usage: measured.length,
    max_calls: measured.length === 0 ? 0 : Math.max(...measured.map((entry) => entry.calls)),
    median_calls: median(measured.map((entry) => entry.calls)),
    total_calls: measured.reduce((sum, entry) => sum + entry.calls, 0),
    total_usd: Math.round(micros / 10000) / 100,
  };
}

function fixerAttempts(core, landingRoot) {
  const { dir, records, skipped } = readFixRequestRecords(landingRoot);
  const byKind = {};
  const byDay = {};
  const spawnsByDay = {};
  const allIds = new Set();
  const spawnIds = new Set();
  let spawnsTotal = 0;
  for (const record of records) {
    bump(byKind, record.kind === undefined || record.kind === null ? null : String(record.kind));
    bump(byDay, utcDay(record.createdAt));
    for (const entry of recordSessions(record)) {
      allIds.add(entry.session_id);
      if (!entry.spawn) continue;
      spawnIds.add(entry.session_id);
      spawnsTotal += 1;
      bump(spawnsByDay, utcDay(entry.at) || utcDay(record.createdAt));
    }
  }

  const callStmt = core.prepare(
    'select count(*) as calls, coalesce(sum(cost_micros), 0) as cost_micros from usage.usage_calls where session_id = ?',
  );
  const stats = (ids) => sessionStats([...ids].sort().map((id) => {
    const row = callStmt.get(id);
    return { session_id: id, calls: Number(row.calls) || 0, cost_micros: Number(row.cost_micros) || 0 };
  }));
  return {
    dir,
    requests: { total: records.length, by_kind: byKind, by_day: byDay },
    // Every session any record names — spawned fixers AND woken culprits, per the brief.
    sessions: stats(allIds),
    // The spawned fixers only: this is the population LAND_RED_FIXER_MAX_CALLS is derived from.
    fixer_sessions: stats(spawnIds),
    spawns_by_day: spawnsByDay,
    spawns_total: spawnsTotal,
    skipped,
  };
}

// -------------------------------------------------------------------------------------------------
// rendering
// -------------------------------------------------------------------------------------------------

const DAY_LABEL = (ms) => (ms === null ? '(open)' : new Date(ms).toISOString().slice(0, 10));

function windowLabel(options) {
  return `[${DAY_LABEL(options.since)}, ${DAY_LABEL(options.until)})`;
}

/** Aligned columns: `rows` is a list of arrays of already-formatted cells. */
function table(headers, rows) {
  const widths = headers.map((header, index) => Math.max(
    String(header).length,
    ...rows.map((row) => String(row[index] === undefined || row[index] === null ? '' : row[index]).length),
  ));
  const line = (cells) => cells.map((cell, index) => {
    const text = String(cell === undefined || cell === null ? '' : cell);
    return index === 0 ? text.padEnd(widths[index]) : text.padStart(widths[index]);
  }).join('  ');
  return [line(headers), ...rows.map(line)].map((text) => `  ${text}\n`).join('');
}

function renderText(doc) {
  let out = '';
  out += `red-notice census — window ${windowLabel(doc.window)} (UTC, created_at_ms)\n`;
  out += `data dir ${doc.data_dir}\n`;
  out += `landing root ${doc.landing_root}\n\n`;

  out += 'section 1 — landing attentions (core.db program_events, kind=attention, payload.source=landing)\n';
  out += table(
    ['reason', 'rows', 'sessions', 'delivered', 'target_gone'],
    [...doc.landing_attentions.reasons.map((row) => [
      row.reason === null ? '(none)' : row.reason, row.rows, row.sessions, row.delivered, row.target_gone,
    ]), ['TOTAL', doc.landing_attentions.totals.rows, doc.landing_attentions.totals.sessions,
      doc.landing_attentions.totals.delivered, doc.landing_attentions.totals.target_gone]],
  );
  out += '\n';

  out += `section 2 — induced turns, upper bound (${doc.induced_turns.window_ms / 60000}-min window after delivery)\n`;
  out += table(
    ['reason', 'delivered', 'with_turn', 'calls', 'usd', 'avg_max_context'],
    doc.induced_turns.reasons.map((row) => [
      row.reason, row.delivered, row.with_turn, row.calls, row.usd.toFixed(2), row.avg_max_context,
    ]),
  );
  out += '\n';

  const fixer = doc.fixer_attempts;
  const kinds = Object.entries(fixer.requests.by_kind)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([kind, count]) => `${kind} ${count}`).join(', ') || '(none)';
  const days = Object.keys(fixer.requests.by_day).sort()
    .map((day) => `${day} ${fixer.requests.by_day[day]}`).join('  ') || '(none)';
  const spawns = Object.keys(fixer.spawns_by_day).sort()
    .map((day) => `${day} ${fixer.spawns_by_day[day]}`).join('  ') || '(none)';
  const line = (label, stats) => `  ${label}: ${stats.distinct} distinct, ${stats.with_usage} with usage rows; `
    + `calls max ${stats.max_calls} median ${stats.median_calls} total ${stats.total_calls}; `
    + `usd total ${stats.total_usd.toFixed(2)}\n`;
  out += `section 3 — fixer attempts (${fixer.dir})\n`;
  out += `  requests by kind: ${fixer.requests.total} total — ${kinds}\n`;
  out += `  requests by createdAt day: ${days}\n`;
  out += line('spawned fixer sessions', fixer.fixer_sessions);
  out += line('all named sessions (spawn + wake)', fixer.sessions);
  out += `  spawns per UTC day: ${spawns}  (total ${fixer.spawns_total})\n`;
  if (fixer.skipped.length) out += `  unreadable records skipped: ${fixer.skipped.length}\n`;
  return out;
}

// -------------------------------------------------------------------------------------------------
// entry point
// -------------------------------------------------------------------------------------------------

async function buildDocument(options) {
  const dataDir = path.resolve(options.dataDir || getDataDir());
  const coreFile = path.join(dataDir, 'core.db');
  const usageFile = path.join(dataDir, 'usage.db');
  for (const file of [coreFile, usageFile]) {
    if (!fs.existsSync(file)) throw new UnreadableError(`missing database file ${file}`);
  }
  const landingRoot = resolveLandingRoot(options);
  const core = openReadonly(coreFile);
  try {
    core.prepare('ATTACH DATABASE ? AS usage').run(usageFile);
    return {
      window: { since: options.since, until: options.until },
      data_dir: dataDir,
      landing_root: landingRoot,
      landing_attentions: landingAttentions(core, options),
      induced_turns: inducedTurns(core, options),
      fixer_attempts: fixerAttempts(core, landingRoot),
    };
  } finally {
    core.close();
  }
}

async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr.write(`${error.message}\n`);
    return 1;
  }
  let doc;
  try {
    doc = await buildDocument(options);
  } catch (error) {
    if (error instanceof UnreadableError) {
      stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }
  stdout.write(options.json ? `${JSON.stringify(doc, null, 2)}\n` : renderText(doc));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    process.stderr.write(`${(error && error.stack) || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  parseArgs,
  inducedReasons,
  landingAttentions,
  inducedTurns,
  fixerAttempts,
  recordSessions,
  utcDay,
  median,
  renderText,
  INDUCED_WINDOW_MS,
  DEFAULT_INDUCED_REASONS,
};
