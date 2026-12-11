#!/usr/bin/env node
'use strict';

// before/after MCP
// duplication instrument. Attributes MCP-ish child processes to the CTM
// session (claude/codex/opencode CLI) that spawned them, via a read-only
// `ps ax -o pid,ppid,rss,command` parent/child walk. Pure ps — no network,
// no DB, no port probing, nothing to refuse.
//
// Usage: node bin/mcp-census.js [--json]

const { execFileSync } = require('node:child_process');
const http = require('node:http');

// Session-root CLI processes CTM launches per session. Matched against the
// basename of argv[0] only, so `/usr/local/bin/claude --resume` still hits.
const SESSION_ROOT_COMMANDS = new Set(['claude', 'codex', 'opencode']);

// MCP-ish child classifier — kept visible, in sync with the
// census methodology. Order matters: first match wins, so specific
// names stay ahead of the generic `mcp` catch-all.
// Plugin-registered managed servers (packages/shared/plugin-host
// api.mcp.registerManagedServer({ censusPattern })) slot in before the catch-all.
const BUILTIN_MCP_SERVER_PATTERNS = Object.freeze([
  { name: 'memda-mcp-stdio', pattern: /memda-mcp-stdio/i },
  { name: 'codebase-memory-mcp', pattern: /codebase-memory/i },
  { name: 'context7', pattern: /context7/i },
  { name: 'playwright', pattern: /playwright/i },
]);
const CATCH_ALL_MCP_PATTERN = Object.freeze({ name: 'mcp (other)', pattern: /\bmcp\b/i });

function mcpServerPatterns() {
  const plugin = require('@memda/shared/plugin-host').listManagedMcpServers()
    .filter((server) => server.censusPattern)
    .map((server) => ({ name: server.name, pattern: server.censusPattern }));
  return [...BUILTIN_MCP_SERVER_PATTERNS, ...plugin, CATCH_ALL_MCP_PATTERN];
}

function classifyMcpCommand(command) {
  const text = String(command || '');
  for (const { name, pattern } of mcpServerPatterns()) {
    if (pattern.test(text)) return name;
  }
  return null;
}

function isSessionRootCommand(command) {
  const first = String(command || '').trim().split(/\s+/)[0] || '';
  return SESSION_ROOT_COMMANDS.has(first.split('/').pop());
}

// Parses `ps ax -o pid=,ppid=,rss=,command=` output (rss in KB). The command
// column is whatever remains unsplit — it may itself contain whitespace.
function parsePsOutput(text) {
  const rows = [];
  for (const rawLine of String(text || '').split('\n')) {
    const match = rawLine.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), rssKB: Number(match[3]), command: match[4] });
  }
  return rows;
}

// Walks every descendant (not just direct children) of each session-root
// process, classifying MCP-ish ones — defensive against intermediate
// shell/npx wrappers that aren't themselves MCP-ish.
function attributeMcpChildren(processes) {
  const byPpid = new Map();
  for (const proc of processes) {
    if (!byPpid.has(proc.ppid)) byPpid.set(proc.ppid, []);
    byPpid.get(proc.ppid).push(proc);
  }

  const sessions = processes.filter(p => isSessionRootCommand(p.command)).map((root) => {
    const mcpChildren = [];
    const stack = [...(byPpid.get(root.pid) || [])];
    const visited = new Set();
    while (stack.length) {
      const proc = stack.pop();
      if (visited.has(proc.pid)) continue;
      visited.add(proc.pid);
      const server = classifyMcpCommand(proc.command);
      if (server) mcpChildren.push({ pid: proc.pid, ppid: proc.ppid, rssKB: proc.rssKB, server, command: proc.command });
      for (const child of (byPpid.get(proc.pid) || [])) stack.push(child);
    }
    const subtotalKB = mcpChildren.reduce((sum, c) => sum + c.rssKB, 0);
    return { pid: root.pid, command: root.command, mcpChildren, subtotalKB };
  });

  const perServer = new Map();
  for (const session of sessions) {
    for (const child of session.mcpChildren) {
      if (!perServer.has(child.server)) perServer.set(child.server, []);
      perServer.get(child.server).push(child.rssKB);
    }
  }
  const serverRows = [...perServer.entries()]
    .map(([name, rssList]) => ({ name, instances: rssList.length, rssEachKB: rssList, totalKB: rssList.reduce((a, b) => a + b, 0) }))
    .sort((a, b) => b.totalKB - a.totalKB);

  const grandTotalKB = serverRows.reduce((sum, row) => sum + row.totalKB, 0);
  return { sessions, serverRows, grandTotalKB };
}

function fmtMB(kb) {
  return `${(Number(kb || 0) / 1024).toFixed(1)}MB`;
}

function padRight(text, width) {
  const str = String(text);
  return str.length >= width ? str : str + ' '.repeat(width - str.length);
}

function printTable(rows, columns) {
  if (!rows.length) return;
  const widths = columns.map(col => Math.max(col.header.length, ...rows.map(row => String(row[col.key] ?? '').length)));
  console.log(columns.map((col, i) => padRight(col.header, widths[i])).join('  '));
  console.log(columns.map((_c, i) => '-'.repeat(widths[i])).join('  '));
  for (const row of rows) console.log(columns.map((col, i) => padRight(row[col.key] ?? '', widths[i])).join('  '));
}

function printReport({ sessions, serverRows, grandTotalKB }) {
  console.log(`\n=== mcp-census — ${new Date().toISOString()} ===\n`);

  console.log('-- Per-server totals --');
  if (!serverRows.length) {
    console.log('(no MCP-ish child processes found under any claude/codex/opencode session)');
  } else {
    printTable(
      serverRows.map(r => ({ name: r.name, instances: r.instances, rssEach: r.rssEachKB.map(fmtMB).join(', '), total: fmtMB(r.totalKB) })),
      [{ key: 'name', header: 'server' }, { key: 'instances', header: 'instances' }, { key: 'rssEach', header: 'rss each' }, { key: 'total', header: 'total' }],
    );
  }

  console.log('\n-- Per-session MCP attribution --');
  const withChildren = sessions.filter(s => s.mcpChildren.length);
  if (!withChildren.length) {
    console.log('(no session currently owns any MCP-ish child process)');
  } else {
    for (const session of withChildren) {
      console.log(`\nsession pid=${session.pid}  ${session.command.slice(0, 80)}`);
      printTable(
        session.mcpChildren.map(c => ({ pid: c.pid, server: c.server, rss: fmtMB(c.rssKB) })),
        [{ key: 'pid', header: 'pid' }, { key: 'server', header: 'server' }, { key: 'rss', header: 'rss' }],
      );
      console.log(`subtotal: ${fmtMB(session.subtotalKB)}`);
    }
  }

  console.log(`\nGRAND TOTAL (MCP-ish children across all sessions): ${fmtMB(grandTotalKB)}\n`);
}

function readPsOutput() {
  return execFileSync('ps', ['ax', '-o', 'pid=,ppid=,rss=,command='], { maxBuffer: 32 * 1024 * 1024 }).toString('utf8');
}

// Gateway census
// integration. Read-only GET against the gateway's own /_status (
// shape, mergeServerStatus() in packages/agent/workers/mcp-gateway-process.js) --
// same "loud-but-safe, zeroed-not-thrown" posture as CTM's
// fetchMcpGatewayLedgerStatus(): a dead/unreachable gateway, a non-200, or a
// malformed body all resolve to {reachable:false, error} rather than
// rejecting, so a dead gateway never crashes the census -- the ps-based
// tables below still print.
const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:3458/_status';

function fetchGatewayStatus(url = DEFAULT_GATEWAY_URL, { timeoutMs = 1000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      finish({ reachable: false, error: `invalid --gateway URL: ${error.message}` });
      return;
    }
    const req = http.get(
      { host: parsed.hostname, port: parsed.port, path: parsed.pathname + parsed.search, timeout: timeoutMs },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish({ reachable: false, error: `HTTP ${res.statusCode}` });
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish({ reachable: true, servers: (body && body.servers) || {} });
          } catch (error) {
            finish({ reachable: false, error: `malformed /_status body: ${error.message}` });
          }
        });
      },
    );
    req.on('timeout', () => { req.destroy(); finish({ reachable: false, error: 'timed out' }); });
    req.on('error', (error) => finish({ reachable: false, error: error.message }));
  });
}

// Normalizes the gateway's /_status `servers` map (per-server {sessions,
// adopted, toolCalls, downstream:{class, state, pid, rssBytes, ...}}, see
// packages/agent/workers/mcp-gateway-process.js mergeServerStatus()) into printable
// rows, and separately counts warm gateway-managed children -- pure data
// shaping, no network, so it's independently unit-testable against a fixture
// /_status body.
function summarizeGatewayServers(servers) {
  const rows = [];
  let warmChildren = 0;
  for (const [name, entry] of Object.entries(servers || {})) {
    const downstream = (entry && entry.downstream) || {};
    if (downstream.state === 'warm') warmChildren += 1;
    rows.push({
      name,
      class: downstream.class || 'unknown',
      state: downstream.state || 'unknown',
      pid: Number.isFinite(downstream.pid) ? downstream.pid : null,
      rssKB: Number.isFinite(downstream.rssBytes) ? Math.round(downstream.rssBytes / 1024) : 0,
      toolCalls: Number(entry && entry.toolCalls) || 0,
    });
  }
  rows.sort((a, b) => b.rssKB - a.rssKB);
  return { rows, warmChildren };
}

function printGatewayReport(gatewayStatus, censusResult) {
  console.log('\n-- Gateway /_status --');
  if (!gatewayStatus || !gatewayStatus.reachable) {
    console.log(`gateway unreachable${gatewayStatus && gatewayStatus.error ? ` (${gatewayStatus.error})` : ''}`);
    return;
  }
  const { rows, warmChildren } = summarizeGatewayServers(gatewayStatus.servers);
  if (!rows.length) {
    console.log('(gateway reachable, but reports zero configured servers)');
  } else {
    printTable(
      rows.map(r => ({ name: r.name, class: r.class, state: r.state, pid: r.pid ?? '-', rss: fmtMB(r.rssKB), toolCalls: r.toolCalls })),
      [
        { key: 'name', header: 'server' }, { key: 'class', header: 'class' }, { key: 'state', header: 'state' },
        { key: 'pid', header: 'pid' }, { key: 'rss', header: 'rss' }, { key: 'toolCalls', header: 'toolCalls' },
      ],
    );
  }
  // Read-only delta, not a claim of causality: every MCP-ish stdio child the
  // ps walk attributed to a session process (attributeMcpChildren above) is,
  // by construction, NOT a child of the gateway process (the gateway's own
  // children never show up under a claude/codex/opencode session root) --
  // so this is exactly the duplicated-stdio count this census exists to shrink.
  const outsideGateway = (censusResult.serverRows || []).reduce((sum, row) => sum + row.instances, 0);
  console.log(`\nstdio children outside gateway: ${outsideGateway}  (warm gateway-managed children: ${warmChildren})`);
}

function parseArgs(argv) {
  const json = argv.includes('--json');
  const gwIndex = argv.indexOf('--gateway');
  let gatewayUrl = null;
  if (gwIndex !== -1) {
    const next = argv[gwIndex + 1];
    gatewayUrl = next && !next.startsWith('--') ? next : DEFAULT_GATEWAY_URL;
  }
  return { json, gatewayUrl };
}

async function main() {
  const { json, gatewayUrl } = parseArgs(process.argv.slice(2));
  const result = attributeMcpChildren(parsePsOutput(readPsOutput()));
  const gatewayStatus = gatewayUrl ? await fetchGatewayStatus(gatewayUrl) : null;

  if (json) {
    console.log(JSON.stringify(gatewayUrl ? { ...result, gateway: gatewayStatus } : result, null, 2));
    return;
  }
  printReport(result);
  if (gatewayUrl) printGatewayReport(gatewayStatus, result);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[mcp-census] fatal: ${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  get MCP_SERVER_PATTERNS() { return mcpServerPatterns(); },
  mcpServerPatterns,
  SESSION_ROOT_COMMANDS,
  attributeMcpChildren,
  classifyMcpCommand,
  isSessionRootCommand,
  parsePsOutput,
  fetchGatewayStatus,
  summarizeGatewayServers,
  printGatewayReport,
  parseArgs,
  DEFAULT_GATEWAY_URL,
};
