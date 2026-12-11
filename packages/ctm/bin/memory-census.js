#!/usr/bin/env node
'use strict';

// The measurement instrument. Prints one table combining
// /api/diagnostics/perf-summary's memory ledger (process totals + memory mirrors +
// physFootprintBytes) and /api/diagnostics/session-resources (per-session
// MCP split + physFootprintMB + host swap/pressure signals).
//
// HARD SAFETY RULE: ports 3456 and 3457 are the user's live primary CTM instance.
// This script refuses to probe them, full stop — see refusePrimaryPort() below.
//
// Usage: node bin/memory-census.js --port <devPort> [--json] [--label <name>]
//        node bin/memory-census.js --port <devPort> --history [--hours 48]
//
// --history joins the server-memory time series
// (GET /api/diagnostics/session-diagnostics?session=__host__&event=server-memory, the
// route) with the local park-journal file (the appendParkRecord sink, the warn-tier
// parks, the new `reclaim` records) into one 48h-by-default summary. Same refusal of
// ports 3456/3457 as the live report above -- this still never touches primary.

const http = require('node:http');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { orphanParentPids } = require('@memda/shared/orphan-parents');
const { isNodeAbiMismatchError, pinnedNodeHintMessage } = require('../lib/pinned-node-hint');
const { parkJournalPath } = require('../lib/park-journal');

const FORBIDDEN_PORTS = new Set(['3456', '3457']);

// The session-resources payload's
// agent/descendant split (agentProcCount/descendantProcCount, see
// lib/session-resource-sampler.js) never exposes the underlying pids — only
// counts and rss — so this script cannot attribute managed-server stdio
// children to a specific session over HTTP alone. Instead it walks the local
// `ps` table itself: resolve the dev CTM server's own pid (the thing
// listening on --port, via `lsof`), then treat the WHOLE process tree rooted
// there as "the CTM tree" and count matching commands as one tree-wide
// total — never a per-session breakdown that would be fabricated from data
// the payload doesn't have.
const MANAGED_STDIO_RE = /context7-mcp|playwright-mcp|@upstash\/context7|@playwright\/mcp|codebase-memory-mcp/;
const DEVTUNNEL_HOST_RE = /devtunnel host /;

function psSnapshotWithEtime() {
  let raw;
  try {
    raw = execFileSync('ps', ['-axo', 'pid,ppid,etime,command'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return [];
  }
  return raw
    .split('\n')
    .slice(1)
    .map((line) => {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (!m) return null;
      return { pid: Number(m[1]), ppid: Number(m[2]), etime: m[3], command: m[4] };
    })
    .filter(Boolean);
}

function findListeningPid(port) {
  try {
    const out = execFileSync('lsof', ['-iTCP:' + String(port), '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
    const pid = Number(String(out).trim().split('\n')[0]);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function descendantsOf(rootPid, rows) {
  const byPpid = new Map();
  for (const row of rows) {
    if (!byPpid.has(row.ppid)) byPpid.set(row.ppid, []);
    byPpid.get(row.ppid).push(row);
  }
  const out = [];
  const stack = [rootPid];
  const seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const child of byPpid.get(pid) || []) {
      out.push(child);
      stack.push(child.pid);
    }
  }
  return out;
}

// Read-only, tree-wide (see comment above): no killing, ever.
function computeManagedStdioChildren(port, rows) {
  const rootPid = findListeningPid(port);
  if (!rootPid) {
    return { rootPidFound: false, rootPid: null, managedStdioChildrenTotal: null, matched: [] };
  }
  const matched = descendantsOf(rootPid, rows)
    .filter((row) => MANAGED_STDIO_RE.test(row.command))
    .map((row) => ({ pid: row.pid, ppid: row.ppid, command: row.command.slice(0, 160) }));
  return { rootPidFound: true, rootPid, managedStdioChildrenTotal: matched.length, matched };
}

// Read-only (census column 2): every `devtunnel host`
// process on the host, plus a floor-0 orphan estimate. One devtunnel host
// process reparented to pid 1 (launchd/init) is the expected steady state
// for a backgrounded tunnel; MORE than one is the residual-orphan signal
// this column exists to surface, so devtunnelOrphans = max(0, ppid1Count-1).
function computeDevtunnelHosts(rows, orphanParents = orphanParentPids()) {
  const matches = rows.filter((row) => DEVTUNNEL_HOST_RE.test(row.command));
  const ppid1Count = matches.filter((row) => orphanParents.has(row.ppid)).length;
  return {
    devtunnelHostsCount: matches.length,
    devtunnelHosts: matches.map((row) => ({ pid: row.pid, ppid: row.ppid, etime: row.etime })),
    devtunnelOrphans: Math.max(0, ppid1Count - 1),
  };
}

function parseArgs(argv) {
  const args = { port: '', json: false, label: '', history: false, hours: 48 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') args.port = String(argv[++i] || '');
    else if (arg === '--json') args.json = true;
    else if (arg === '--label') args.label = String(argv[++i] || '');
    else if (arg === '--history') args.history = true;
    else if (arg === '--hours') args.hours = Math.max(1, Math.min(168, Number(argv[++i]) || 48));
  }
  return args;
}

function refusePrimaryPort(port) {
  if (!FORBIDDEN_PORTS.has(String(port))) return false;
  console.error(
    `[memory-census] REFUSED: port ${port} is the primary CTM instance (the user's live\n` +
    `workbench). This tool never probes 3456 or 3457. Start a dev instance with\n` +
    `\`bash tools/dev.sh --fresh\` and pass its printed "Dev CTM:" port instead.`,
  );
  return true;
}

function getJson(port, pathname, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`${pathname} -> HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(new Error(`${pathname} -> invalid JSON: ${error.message}`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${pathname} timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
  });
}

function fmtMB(bytes) {
  return bytes == null ? 'null' : `${((Number(bytes) || 0) / (1024 * 1024)).toFixed(1)}MB`;
}

function padRight(text, width) {
  const str = String(text);
  return str.length >= width ? str : str + ' '.repeat(width - str.length);
}

function printTable(rows, columns) {
  const widths = columns.map(col => Math.max(
    col.header.length,
    ...rows.map(row => String(row[col.key] ?? '').length),
  ));
  const headerLine = columns.map((col, i) => padRight(col.header, widths[i])).join('  ');
  console.log(headerLine);
  console.log(columns.map((_col, i) => '-'.repeat(widths[i])).join('  '));
  for (const row of rows) {
    console.log(columns.map((col, i) => padRight(row[col.key] ?? '', widths[i])).join('  '));
  }
}

function printReport(perfSummary, sessionResources, label, localCensus) {
  const memory = perfSummary.memory || {};
  console.log(`\n=== memory-census${label ? ` (${label})` : ''} — ${new Date().toISOString()} ===\n`);

  console.log('-- Process totals --');
  console.log(`primaryRss:        ${fmtMB(memory.primaryRssBytes)}`);
  console.log(`processTreeRss:    ${fmtMB(memory.processTreeRssBytes)}`);
  console.log(`physFootprint:     ${memory.physFootprintBytes == null ? 'null (footprint unavailable/failed)' : fmtMB(memory.physFootprintBytes)}`);
  console.log(`namedRetained:     ${fmtMB(memory.namedRetainedBytes)}`);
  console.log(`residualNative:    ${fmtMB(memory.residualNativeBytes)}`);
  console.log(`reconciliation:    ${memory.reconciliationStatus} (delta ${fmtMB(memory.reconciliationDeltaBytes)})`);
  console.log(`openSqliteConns:   ${memory.openSqliteConnections}`);

  console.log('\n-- Mirrors (headless terminal, pooled host process) --');
  const mirrors = Array.isArray(memory.mirrors) ? memory.mirrors : [];
  if (!mirrors.length) {
    console.log('(none reported — no live sessions, or the pooled host is unavailable)');
  } else {
    printTable(
      mirrors.map(m => ({
        sessionId: String(m.sessionId || '').slice(0, 8),
        dims: `${m.cols}x${m.rows}`,
        scrollbackRows: m.scrollbackRows,
        bufferLength: m.bufferLength,
        estMB: fmtMB(m.estBytes),
        visibility: m.visibility,
      })),
      [
        { key: 'sessionId', header: 'session' },
        { key: 'dims', header: 'dims' },
        { key: 'scrollbackRows', header: 'scrollback' },
        { key: 'bufferLength', header: 'bufLen' },
        { key: 'estMB', header: 'estBytes' },
        { key: 'visibility', header: 'visibility' },
      ],
    );
    console.log(`mirrorEstBytesTotal: ${fmtMB(memory.mirrorEstBytesTotal)}`);
  }

  console.log('\n-- Host swap + pressure --');
  console.log(`pressure:          ${sessionResources.pressure} (effective: ${sessionResources.pressureEffective})`);
  const host = sessionResources.host || {};
  console.log(`swap:              ${fmtMB(host.swapUsedBytes)} / ${fmtMB(host.swapTotalBytes)} (${((host.swapUsedFrac || 0) * 100).toFixed(1)}%)`);
  console.log(`loadPerCore:       ${(host.loadPerCore || []).map(v => v.toFixed(2)).join(', ')}`);

  // "descendant" = everything spawned beneath the agent (MCP servers, tool shells,
  // caffeinate, ...). Not an MCP-only count — no name-matching is done to isolate MCP
  // servers specifically.
  console.log('\n-- Per-session agent/descendant split + physical footprint --');
  const sessions = Array.isArray(sessionResources.sessions) ? sessionResources.sessions : [];
  if (!sessions.length) {
    console.log('(no live sessions)');
  } else {
    printTable(
      sessions.map(s => ({
        id: String(s.id || '').slice(0, 8),
        state: s.state,
        rssMB: fmtMB((s.rssMB || 0) * 1024 * 1024),
        physFootprintMB: fmtMB((s.physFootprintMB == null ? null : s.physFootprintMB * 1024 * 1024)),
        agent: `${s.agentProcCount}p/${fmtMB((s.agentRssMB || 0) * 1024 * 1024)}`,
        descendant: `${s.descendantProcCount}p/${fmtMB((s.descendantRssMB || 0) * 1024 * 1024)}`,
      })),
      [
        { key: 'id', header: 'session' },
        { key: 'state', header: 'state' },
        { key: 'rssMB', header: 'rss' },
        { key: 'physFootprintMB', header: 'physFootprint' },
        { key: 'agent', header: 'agent(proc/rss)' },
        { key: 'descendant', header: 'descendant(proc/rss)' },
      ],
    );
  }

  // Local-`ps` columns the HTTP payload can't provide.
  console.log('\n-- Managed MCP stdio census (local ps, read-only, tree-wide) --');
  const managed = localCensus && localCensus.managedStdio ? localCensus.managedStdio : { rootPidFound: false, managedStdioChildrenTotal: null, matched: [] };
  if (!managed.rootPidFound) {
    console.log('(could not resolve the dev CTM server pid via lsof — skipping)');
  } else {
    console.log(`managedStdioChildrenTotal: ${managed.managedStdioChildrenTotal} (rootPid ${managed.rootPid})`);
    if (managed.matched.length) {
      printTable(
        managed.matched.map((m) => ({ pid: m.pid, ppid: m.ppid, command: m.command })),
        [
          { key: 'pid', header: 'pid' },
          { key: 'ppid', header: 'ppid' },
          { key: 'command', header: 'command' },
        ],
      );
    }
  }

  console.log('\n-- devtunnel host processes (local ps, read-only, no killing) --');
  const devtunnel = localCensus && localCensus.devtunnel ? localCensus.devtunnel : { devtunnelHostsCount: 0, devtunnelHosts: [], devtunnelOrphans: 0 };
  console.log(`devtunnelHosts:    ${devtunnel.devtunnelHostsCount} (orphans: ${devtunnel.devtunnelOrphans})`);
  if (devtunnel.devtunnelHosts.length) {
    printTable(devtunnel.devtunnelHosts, [
      { key: 'pid', header: 'pid' },
      { key: 'ppid', header: 'ppid' },
      { key: 'etime', header: 'etime' },
    ]);
  }

  console.log('');
}

// ---- --history: pure summary functions (unit-tested directly against fixtures) ----

function median(numbers) {
  const values = numbers.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!values.length) return null;
  const mid = Math.floor(values.length / 2);
  return values.length % 2 === 0 ? (values[mid - 1] + values[mid]) / 2 : values[mid];
}

function minMax(numbers) {
  const values = numbers.filter((n) => Number.isFinite(n));
  if (!values.length) return { min: null, max: null };
  return { min: Math.min(...values), max: Math.max(...values) };
}

// `rows` is the GET /api/diagnostics/session-diagnostics response's `rows` array for
// session=__host__&event=server-memory -- each row is { at, session_id, event, payload }
// where `payload` is the sample lib/server-memory-sampler.js records (main.footprintMB,
// poolHost.footprintMB per sample).
function summarizeFootprints(rows) {
  const mainMB = [];
  const poolMB = [];
  for (const row of rows || []) {
    const payload = row?.payload || {};
    if (payload.main?.footprintMB != null) mainMB.push(Number(payload.main.footprintMB));
    if (payload.poolHost?.footprintMB != null) poolMB.push(Number(payload.poolHost.footprintMB));
  }
  const mainStats = minMax(mainMB);
  const poolStats = minMax(poolMB);
  return {
    main: { min: mainStats.min, median: median(mainMB), max: mainStats.max, samples: mainMB.length },
    poolHost: { min: poolStats.min, median: median(poolMB), max: poolStats.max, samples: poolMB.length },
  };
}

// `journalLines` is an array of parsed park-journal JSON records (any event) already
// filtered to the requested --hours window. live-count comes from the `host.liveCount`
// field every journal record carries (lib/park-journal.js hostMemorySnapshot) -- not from
// the server-memory sample, which does not track live session count.
function summarizeLiveCount(journalLines) {
  const counts = (journalLines || [])
    .map((line) => Number(line?.host?.liveCount))
    .filter((n) => Number.isFinite(n));
  return minMax(counts);
}

// No lifecycle-warn-episode start/end event is journaled today (only the
// in-memory _lifecycleWarnEpisodeStartedAt clock, server.js), and the server-memory sample
// carries no `pressure` field -- so this reads the ONE thing warn-tier presence actually
// leaves in the journal: a 'pressure-trim' record is appended on every lifecycle sweep tick
// where pressure === 'warn' (server.js shouldTrim gate), and a park/would-park record with
// reason:'warn' on a warn-tier park. Consecutive such records within maxGapMinutes of each
// other are grouped into one episode; a lone record still counts as >=1 minute. This is the
// journal-grounded fallback the brief calls out explicitly -- stated here, not silently
// assumed, because there is no truer duration signal to fall back to yet.
function summarizeWarnEpisodes(journalLines, { maxGapMinutes = 10 } = {}) {
  const warnAtMs = (journalLines || [])
    .filter((line) => line?.event === 'pressure-trim' || ((line?.event === 'park' || line?.event === 'would-park') && line?.reason === 'warn'))
    .map((line) => Date.parse(line?.at))
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => a - b);
  if (!warnAtMs.length) {
    return { episodeCount: 0, totalWarnMinutes: 0, source: 'park-journal: pressure-trim + reason=warn park/would-park records' };
  }
  const episodes = [[warnAtMs[0]]];
  for (let i = 1; i < warnAtMs.length; i += 1) {
    const current = episodes[episodes.length - 1];
    if (warnAtMs[i] - current[current.length - 1] <= maxGapMinutes * 60_000) {
      current.push(warnAtMs[i]);
    } else {
      episodes.push([warnAtMs[i]]);
    }
  }
  const totalWarnMinutes = episodes.reduce((sum, episode) => {
    const spanMinutes = (episode[episode.length - 1] - episode[0]) / 60_000;
    return sum + Math.max(1, spanMinutes);
  }, 0);
  return {
    episodeCount: episodes.length,
    totalWarnMinutes: Math.round(totalWarnMinutes * 10) / 10,
    source: 'park-journal: pressure-trim + reason=warn park/would-park records',
  };
}

// Summarizes the new `event: 'reclaim'` journal records -- count and
// median footprint delta (before − after), grouped by action ('retire' | 'trim').
function summarizeReclaims(journalLines) {
  const byAction = { retire: [], trim: [] };
  for (const line of journalLines || []) {
    if (line?.event !== 'reclaim') continue;
    const action = line.action === 'retire' ? 'retire' : (line.action === 'trim' ? 'trim' : null);
    if (!action) continue;
    const beforeMB = Number(line.before?.footprintMB);
    const afterMB = Number(line.after?.footprintMB);
    if (Number.isFinite(beforeMB) && Number.isFinite(afterMB)) byAction[action].push(beforeMB - afterMB);
  }
  return {
    retire: { count: byAction.retire.length, medianDeltaMB: median(byAction.retire) },
    trim: { count: byAction.trim.length, medianDeltaMB: median(byAction.trim) },
  };
}

// Combines the four summaries above into one report object -- the single function the
// tests drive with fixture rows/journal lines (tests/memory-census-history.test.js).
function buildHistorySummary({ rows, journalLines, hours }) {
  return {
    hours,
    footprints: summarizeFootprints(rows),
    liveCount: summarizeLiveCount(journalLines),
    warnEpisodes: summarizeWarnEpisodes(journalLines),
    reclaims: summarizeReclaims(journalLines),
  };
}

function fmtStat(stat, unit = 'MB') {
  if (!stat || stat.min == null) return '(no samples)';
  const fmtNum = (n) => (n == null ? 'null' : n.toFixed(1));
  return `min ${fmtNum(stat.min)}${unit} / median ${fmtNum(stat.median)}${unit} / max ${fmtNum(stat.max)}${unit} (n=${stat.samples ?? ''})`;
}

function printHistoryReport(summary, label) {
  console.log(`\n=== memory-census --history${label ? ` (${label})` : ''} — last ${summary.hours}h — ${new Date().toISOString()} ===\n`);
  console.log('-- Footprint (server-memory samples) --');
  console.log(`main footprint:     ${fmtStat(summary.footprints.main)}`);
  console.log(`poolHost footprint: ${fmtStat(summary.footprints.poolHost)}`);
  console.log('\n-- Live session count (park-journal host.liveCount) --');
  console.log(`liveCount:          min ${summary.liveCount.min ?? 'null'} / max ${summary.liveCount.max ?? 'null'}`);
  console.log('\n-- Warn-tier episodes (source: ' + summary.warnEpisodes.source + ') --');
  console.log(`episodes:           ${summary.warnEpisodes.episodeCount}`);
  console.log(`totalWarnMinutes:   ${summary.warnEpisodes.totalWarnMinutes}`);
  console.log('\n-- Reclaim evidence (reclaim journal records) --');
  console.log(`retire:             count ${summary.reclaims.retire.count}, median Δfootprint ${summary.reclaims.retire.medianDeltaMB == null ? 'null' : summary.reclaims.retire.medianDeltaMB.toFixed(1)}MB`);
  console.log(`trim:               count ${summary.reclaims.trim.count}, median Δfootprint ${summary.reclaims.trim.medianDeltaMB == null ? 'null' : summary.reclaims.trim.medianDeltaMB.toFixed(1)}MB`);
  console.log('');
}

function readJournalLinesWithinWindow(filePath, hours) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const sinceMs = Date.now() - hours * 3_600_000;
  const lines = [];
  for (const rawLine of raw.split('\n')) {
    if (!rawLine.trim()) continue;
    let record;
    try {
      record = JSON.parse(rawLine);
    } catch {
      continue;
    }
    const atMs = Date.parse(record?.at);
    if (Number.isFinite(atMs) && atMs < sinceMs) continue;
    lines.push(record);
  }
  return lines;
}

async function runHistory(args) {
  let result;
  try {
    result = await getJson(
      args.port,
      `/api/diagnostics/session-diagnostics?session=__host__&event=server-memory&hours=${args.hours}`,
    );
  } catch (error) {
    console.error(`[memory-census] failed to fetch session-diagnostics history from port ${args.port}: ${error.message}`);
    process.exit(1);
  }
  const journalLines = readJournalLinesWithinWindow(parkJournalPath(process.env), args.hours);
  const summary = buildHistorySummary({ rows: result.rows || [], journalLines, hours: args.hours });
  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printHistoryReport(summary, args.label);
  }
  process.exit(0);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.port) {
    console.error('Usage: node bin/memory-census.js --port <devPort> [--json] [--label <name>]\n'
      + '       node bin/memory-census.js --port <devPort> --history [--hours 48]');
    process.exit(2);
  }
  if (refusePrimaryPort(args.port)) {
    process.exit(1);
  }
  if (args.history) {
    await runHistory(args);
    return;
  }

  let perfSummary;
  let sessionResources;
  try {
    [perfSummary, sessionResources] = await Promise.all([
      getJson(args.port, '/api/diagnostics/perf-summary'),
      getJson(args.port, '/api/diagnostics/session-resources'),
    ]);
  } catch (error) {
    console.error(`[memory-census] failed to fetch diagnostics from port ${args.port}: ${error.message}`);
    process.exit(1);
  }

  const psRows = psSnapshotWithEtime();
  const localCensus = {
    managedStdio: computeManagedStdioChildren(args.port, psRows),
    devtunnel: computeDevtunnelHosts(psRows),
  };

  if (args.json) {
    console.log(JSON.stringify({ perfSummary, sessionResources, localCensus }, null, 2));
  } else {
    printReport(perfSummary, sessionResources, args.label, localCensus);
  }
  process.exit(0);
}

// Guarded so tests/memory-census-history.test.js can require this file for its pure
// summary functions (buildHistorySummary et al.) without executing main()'s network/exit
// side effects -- same convention as bin/mcp-census.js.
if (require.main === module) {
  main().catch((error) => {
    // This script itself is HTTP-only (no better-sqlite3 require),
    // but keep the same pinned-node hint here as activation-payload-report.js so any future
    // native-module dependency added under this CLI fails the same actionable way instead of
    // a raw stack trace.
    if (isNodeAbiMismatchError(error)) {
      console.error(pinnedNodeHintMessage('memory-census'));
      process.exit(2);
    }
    console.error(`[memory-census] fatal: ${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  computeDevtunnelHosts,
  parseArgs,
  refusePrimaryPort,
  median,
  minMax,
  summarizeFootprints,
  summarizeLiveCount,
  summarizeWarnEpisodes,
  summarizeReclaims,
  buildHistorySummary,
  readJournalLinesWithinWindow,
};
