'use strict';

// The PURE half of the READ-ONLY running-facts baseline.
//
// WHAT THIS MEASURES, AND WHAT IT CANNOT. The baseline was scoped to hub_* calls that ended
// unreachable, per day and per machine, with elapsed ms, and to distinct sessions per day that hit
// such a refusal for the same machine. A read-only survey of the store found that neither is measurable: the
// tool-call ledger records no target machine and no caller session, and a hub_unreachable refusal is
// THROWN, so its named code never reaches the row (see UNMEASURED below).
// The lead therefore re-scoped the baseline to the two PROXIES
// that already exist, with NO recording or schema change:
//
//   1. memory_read_member_outcomes — the memory-read fan-out ledger (DDL
//      packages/agent/brain/mcp-usage-schema.js:59). Rows whose `code` is one of MEMBER_UNREACHABLE_CODES are
//      the per-machine unreachable history that DOES exist: one machine id, a named code, a day and a
//      latency. It is a PROXY because it is the memory-read fan-out leg, not a hub_* tool call.
//   2. mcp_tool_outcomes — the tool-call outcome ledger (DDL packages/agent/brain/mcp-usage-schema.js:28).
//      `tool LIKE 'hub_%' AND outcome = 'error'` is the hub_* failure count that DOES exist, per tool
//      per day with a latency. It is a PROXY because it is "hub tool errors, ANY cause" — the specific
//      code and the machine are not recorded.
//
// READ-ONLY, ALWAYS. Nothing here opens, writes or migrates a database: every function takes an
// already-open handle and runs SELECTs. The CLI (bin/running-facts-baseline.js) owns the read-only
// open (bin/memory-usage-report.js's openReadonly), so this module imports nothing and touches no
// process state — the same split every other memda report uses.
//
// Nothing here reads memory content: only day, machine id, tool name, outcome code and integers that
// are already in those two tables.

// The four named codes that mean "this machine did not answer" in the memory-read fan-out ledger.
// Exactly the codes the WRITER's own closed vocabulary carries (packages/agent/lib/mcp-usage.js's
// MEMBER_CODE_VALUES): two of them (hub_unreachable, machine_unreachable) and the two deadline codes
// are the behavioural ones. `population_read_timeout` is the fan-out leg's own timeout
// code; `member_deadline` is its own. Any other code (loopback_required, other, ...) is a refusal or a
// mapping artefact, not an unreachable machine, and is deliberately excluded.
const MEMBER_UNREACHABLE_CODES = Object.freeze([
  'hub_unreachable',
  'machine_unreachable',
  'member_deadline',
  'population_read_timeout',
]);

const MEMBER_FANOUT_LABEL = 'memory-read fan-out leg (proxy)';
const HUB_TOOL_ERROR_LABEL = 'hub tool errors, any cause (proxy; machine and session not recorded)';

// The three dimensions the baseline was defined on that the current store cannot answer, each with the
// FIELD-LEVEL reason (one line) so the report says why, not just that it is missing. These are the
// exact findings of the survey; the file:line references are the site that would have to change.
const UNMEASURED = Object.freeze([
  {
    dimension: 'per-machine hub_* failures',
    reason: 'the tool-call ledger records no target machine: recordToolCall (packages/agent/lib/mcp-usage.js:204) persists only (day,tool,client,surface,outcome,reason) into mcp_tool_outcomes (DDL packages/agent/brain/mcp-usage-schema.js:28) — there is no machine column, and the hub machine argument (packages/agent/memory/hub-bridge-client.js:638) is never handed to the completion owner (packages/agent/mcp-server/parts/05-format-source.js:801).',
  },
  {
    dimension: 'the specific unreachable code on hub_* errors',
    reason: "a hub_unreachable refusal is THROWN by runHubTool (packages/agent/memory/hub-bridge-client.js:621), so the dispatcher's catch records outcome='error', reason='exception' (packages/agent/mcp-server/parts/05-format-source.js:813-819 via observeToolResult, packages/agent/lib/mcp-usage-observation.js:236) — the named code never reaches the row.",
  },
  {
    dimension: 'sessions per day',
    reason: 'neither mcp_tool_outcomes nor memory_read_member_outcomes records a caller session id; the caller session is known at dispatch as context.sessionId (packages/agent/mcp-server/parts/05-format-source.js:862) but is not persisted.',
  },
]);

const USAGE = 'usage: node packages/agent/bin/running-facts-baseline.js [--days N] [--json] [--brain <path>]';
const EXIT = Object.freeze({ ok: 0, usage: 2 });
const DEFAULT_DAYS = 14;

/** True when `db` has a table named `name`; false (never a throw) for an unreadable/missing schema. */
function tableExists(db, name) {
  if (!db || typeof db.prepare !== 'function') return false;
  try {
    const row = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    return Boolean(row);
  } catch {
    // expected: an unreadable schema has no such table — the caller reports it absent, never throws
    return false;
  }
}

/** total_ms / calls, rounded; 0 for a zero-call row (never a division by zero, never NaN). */
function meanMs(calls, totalMs) {
  const n = Number(calls) || 0;
  return n > 0 ? Math.round((Number(totalMs) || 0) / n) : 0;
}

/** The UTC day `days` before `now`, as YYYY-MM-DD. */
function utcDayBefore(now, days) {
  const base = new Date(now);
  const day = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - days);
  return day.toISOString().slice(0, 10);
}

/**
 * Proxy 1 — the per-machine unreachable history that exists: the memory-read fan-out ledger's rows
 * whose code is one of MEMBER_UNREACHABLE_CODES, grouped per (day, member). `calls` is the summed
 * count and `mean_ms` is total_ms / calls. A missing table or a failed query degrades to
 * `{unavailable: <reason>}` — never a throw.
 */
function memberFanoutProxy(db, sinceDay) {
  const section = {
    label: MEMBER_FANOUT_LABEL,
    codes: [...MEMBER_UNREACHABLE_CODES],
    rows: [],
    total: { calls: 0, mean_ms: 0 },
  };
  if (!db) return { ...section, unavailable: 'missing' };
  if (!tableExists(db, 'memory_read_member_outcomes')) return { ...section, unavailable: 'table_missing' };
  let raw;
  try {
    const placeholders = MEMBER_UNREACHABLE_CODES.map(() => '?').join(',');
    raw = db.prepare(`
      SELECT day, member, SUM(calls) AS calls, SUM(total_ms) AS total_ms
      FROM memory_read_member_outcomes
      WHERE day >= ? AND code IN (${placeholders})
      GROUP BY day, member
      ORDER BY day ASC, member ASC
    `).all(sinceDay, ...MEMBER_UNREACHABLE_CODES);
  } catch {
    // REPORT: a query failure degrades this ONE section; the caller prints the rest and exits 0
    return { ...section, unavailable: 'query_failed' };
  }
  const rows = raw.map((row) => ({
    day: String(row.day),
    member: String(row.member),
    calls: Number(row.calls) || 0,
    mean_ms: meanMs(row.calls, row.total_ms),
  }));
  const calls = rows.reduce((sum, row) => sum + row.calls, 0);
  const totalMs = raw.reduce((sum, row) => sum + (Number(row.total_ms) || 0), 0);
  return { ...section, rows, total: { calls, mean_ms: meanMs(calls, totalMs) } };
}

/**
 * Proxy 2 — the hub_* failure count that exists: mcp_tool_outcomes rows for a `hub_%` tool with
 * `outcome = 'error'`, grouped per (day, tool). `calls` is the summed count and `mean_ms` is
 * total_ms / calls. A missing table or a failed query degrades to `{unavailable: <reason>}` — never a
 * throw.
 */
function hubToolErrorsProxy(db, sinceDay) {
  const section = {
    label: HUB_TOOL_ERROR_LABEL,
    rows: [],
    total: { calls: 0, mean_ms: 0 },
  };
  if (!db) return { ...section, unavailable: 'missing' };
  if (!tableExists(db, 'mcp_tool_outcomes')) return { ...section, unavailable: 'table_missing' };
  let raw;
  try {
    raw = db.prepare(`
      SELECT day, tool, SUM(calls) AS calls, SUM(total_ms) AS total_ms
      FROM mcp_tool_outcomes
      WHERE day >= ? AND tool LIKE 'hub_%' AND outcome = 'error'
      GROUP BY day, tool
      ORDER BY day ASC, tool ASC
    `).all(sinceDay);
  } catch {
    // REPORT: a query failure degrades this ONE section; the caller prints the rest and exits 0
    return { ...section, unavailable: 'query_failed' };
  }
  const rows = raw.map((row) => ({
    day: String(row.day),
    tool: String(row.tool),
    calls: Number(row.calls) || 0,
    mean_ms: meanMs(row.calls, row.total_ms),
  }));
  const calls = rows.reduce((sum, row) => sum + row.calls, 0);
  const totalMs = raw.reduce((sum, row) => sum + (Number(row.total_ms) || 0), 0);
  return { ...section, rows, total: { calls, mean_ms: meanMs(calls, totalMs) } };
}

/**
 * The whole baseline report over an OPEN read-only handle. The window is the last `days` UTC days
 * INCLUDING today, so `--days 14` reads today and the 13 days before it (`since = today - 13`).
 * Pure apart from the SELECTs: same db + same `now` → the same report.
 */
function readBaseline(db, { days = DEFAULT_DAYS, now = new Date() } = {}) {
  const windowDays = Number.isFinite(days) && days > 0 ? Math.floor(days) : DEFAULT_DAYS;
  const since = utcDayBefore(now, windowDays - 1);
  return {
    generated_at: new Date(now).toISOString(),
    days: windowDays,
    since,
    member_fanout_proxy: memberFanoutProxy(db, since),
    hub_tool_errors_proxy: hubToolErrorsProxy(db, since),
    unmeasured: UNMEASURED.map((entry) => ({ ...entry })),
  };
}

/** `--days N`, `--json`, `--brain <path>`, `--help`. Pure; throws UsageError on a malformed flag. */
function parseArgv(argv) {
  const opts = { days: DEFAULT_DAYS, json: false, brain: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--days' || arg === '--brain') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      index += 1;
      if (arg === '--days') {
        if (!/^\d+$/.test(value) || Number(value) < 1) throw new UsageError(`--days must be a positive integer (got ${value})`);
        opts.days = Number(value);
      } else {
        opts.brain = value;
      }
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

/** A usage error (a malformed flag), never a partial run. */
class UsageError extends Error {}

function renderBaseline(report) {
  const lines = [];
  lines.push('Running-facts baseline (read-only)');
  lines.push(`window: last ${report.days} UTC days (since ${report.since})`);
  lines.push(`generated: ${report.generated_at}`);

  const member = report.member_fanout_proxy;
  lines.push('');
  lines.push(`== ${member.label} ==`);
  if (member.unavailable) {
    lines.push(`  unavailable: ${member.unavailable}`);
  } else {
    lines.push(`  codes: ${member.codes.join(', ')}`);
    lines.push(`  total: ${member.total.calls} calls, mean ${member.total.mean_ms} ms`);
    if (member.rows.length === 0) lines.push('  (no unreachable rows in this window)');
    for (const row of member.rows) {
      lines.push(`  ${row.day}  ${row.member.padEnd(20)} ${row.calls} calls  mean ${row.mean_ms} ms`);
    }
  }

  const hub = report.hub_tool_errors_proxy;
  lines.push('');
  lines.push(`== ${hub.label} ==`);
  if (hub.unavailable) {
    lines.push(`  unavailable: ${hub.unavailable}`);
  } else {
    lines.push(`  total: ${hub.total.calls} calls, mean ${hub.total.mean_ms} ms`);
    if (hub.rows.length === 0) lines.push('  (no hub tool errors in this window)');
    for (const row of hub.rows) {
      lines.push(`  ${row.day}  ${row.tool.padEnd(20)} ${row.calls} calls  mean ${row.mean_ms} ms`);
    }
  }

  lines.push('');
  lines.push('== unmeasured dimensions ==');
  for (const entry of report.unmeasured) {
    lines.push(`  - ${entry.dimension}: ${entry.reason}`);
  }
  return lines.join('\n');
}

module.exports = {
  EXIT,
  USAGE,
  DEFAULT_DAYS,
  MEMBER_UNREACHABLE_CODES,
  MEMBER_FANOUT_LABEL,
  HUB_TOOL_ERROR_LABEL,
  UNMEASURED,
  UsageError,
  tableExists,
  meanMs,
  utcDayBefore,
  memberFanoutProxy,
  hubToolErrorsProxy,
  readBaseline,
  parseArgv,
  renderBaseline,
};
