'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  MCP_SERVER_PATTERNS,
  SESSION_ROOT_COMMANDS,
  attributeMcpChildren,
  classifyMcpCommand,
  isSessionRootCommand,
  parsePsOutput,
  summarizeGatewayServers,
  printGatewayReport,
  parseArgs,
  DEFAULT_GATEWAY_URL,
} = require('../bin/mcp-census');

// Synthetic `ps ax -o pid=,ppid=,rss=,command=` fixture text, in the shape of the
// census: MCP servers (memda-mcp-stdio, a private helper
// server), npx pairs (context7/playwright), plus non-MCP noise (a shell, a
// bash tool child, an unrelated launchd daemon) that must NOT be attributed.
const PS_FIXTURE = `
    1     0    1200 /sbin/launchd
 2100     1   88000 /usr/local/bin/codex
 2117     1   92000 /Applications/Claude.app/Contents/MacOS/claude
 2200  2100    3200 /bin/zsh -c npm test
 2300  2100    2700 /Users/example-x/.local/bin/codebase-memory-mcp
 2400  2117   43000 npm exec @upstash/context7-mcp
 2401  2400   41500 node /opt/homebrew/lib/node_modules/.bin/context7-mcp
 2500  2117   42800 npm exec @playwright/mcp@latest --isolated
 2501  2500   41200 node /opt/homebrew/lib/node_modules/.bin/playwright-mcp
 2600  2117   23400 node /Users/example-x/ws/project/memda/bin/memda-mcp-stdio.js
 2700  2100   46000 node /Users/example-x/ws/example-helpers/mcp-server.mjs
 2800     1    1800 /usr/sbin/cfprefsd
`;

describe('mcp-census: classification', () => {
  it('exposes the matcher list and session-root set as visible consts', () => {
    assert.ok(Array.isArray(MCP_SERVER_PATTERNS) && MCP_SERVER_PATTERNS.length > 0);
    assert.ok(SESSION_ROOT_COMMANDS.has('claude'));
    assert.ok(SESSION_ROOT_COMMANDS.has('codex'));
    assert.ok(SESSION_ROOT_COMMANDS.has('opencode'));
  });

  it('classifies each known MCP-ish command', () => {
    assert.equal(classifyMcpCommand('/Users/example-x/.local/bin/codebase-memory-mcp'), 'codebase-memory-mcp');
    assert.equal(classifyMcpCommand('node /opt/homebrew/lib/node_modules/.bin/context7-mcp'), 'context7');
    assert.equal(classifyMcpCommand('node /opt/homebrew/lib/node_modules/.bin/playwright-mcp'), 'playwright');
    assert.equal(classifyMcpCommand('node /Users/example-x/ws/project/memda/bin/memda-mcp-stdio.js'), 'memda-mcp-stdio');
    // No plugin registers example-helpers here, so it lands in the generic catch-all.
    assert.equal(classifyMcpCommand('node /Users/example-x/ws/example-helpers/mcp-server.mjs'), 'mcp (other)');
    assert.equal(classifyMcpCommand('some-server --mcp-mode'), 'mcp (other)');
  });

  it('does not classify unrelated processes', () => {
    assert.equal(classifyMcpCommand('/bin/zsh -c npm test'), null);
    assert.equal(classifyMcpCommand('/sbin/launchd'), null);
    assert.equal(classifyMcpCommand(''), null);
  });

  it('recognizes session-root commands by argv[0] basename only', () => {
    assert.equal(isSessionRootCommand('/usr/local/bin/codex --resume'), true);
    assert.equal(isSessionRootCommand('/Applications/Claude.app/Contents/MacOS/claude'), true);
    assert.equal(isSessionRootCommand('opencode'), true);
    assert.equal(isSessionRootCommand('/bin/zsh -c npm test'), false);
    assert.equal(isSessionRootCommand(''), false);
  });
});

describe('mcp-census: ps parsing', () => {
  it('parses pid/ppid/rss/command rows, skipping blank lines', () => {
    const rows = parsePsOutput(PS_FIXTURE);
    assert.equal(rows.length, 12);
    const codex = rows.find(r => r.pid === 2100);
    assert.deepEqual(codex, { pid: 2100, ppid: 1, rssKB: 88000, command: '/usr/local/bin/codex' });
  });

  it('tolerates malformed lines without throwing', () => {
    const rows = parsePsOutput('garbage line\n  \n1 2 3 ok-command\n');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].command, 'ok-command');
  });

  it('returns an empty array for empty input', () => {
    assert.deepEqual(parsePsOutput(''), []);
    assert.deepEqual(parsePsOutput(null), []);
  });
});

describe('mcp-census: attribution + aggregation', () => {
  it('attributes MCP-ish descendants (including grandchildren) to their session root, ignoring noise', () => {
    const rows = parsePsOutput(PS_FIXTURE);
    const { sessions, serverRows, grandTotalKB } = attributeMcpChildren(rows);

    const codexSession = sessions.find(s => s.pid === 2100);
    const claudeSession = sessions.find(s => s.pid === 2117);
    assert.ok(codexSession && claudeSession);

    // codex (2100): codebase-memory-mcp (direct child) + example-helpers (direct child, 'mcp (other)').
    // The zsh child (2200) is walked but not MCP-ish, so it contributes nothing.
    assert.equal(codexSession.mcpChildren.length, 2);
    assert.ok(codexSession.mcpChildren.some(c => c.server === 'codebase-memory-mcp' && c.pid === 2300));
    assert.ok(codexSession.mcpChildren.some(c => c.server === 'mcp (other)' && c.pid === 2700));
    assert.equal(codexSession.subtotalKB, 2700 + 46000);

    // claude (2117): context7 + playwright are npx pairs (npm exec wrapper +
    // node child), BOTH legs classify (the wrapper's argv carries the package
    // name too, matching the doc's own "npx pair: npm exec + node child, 2
    // procs" accounting), plus memda-mcp-stdio as a direct child = 5 total.
    assert.equal(claudeSession.mcpChildren.length, 5);
    assert.ok(claudeSession.mcpChildren.some(c => c.server === 'context7' && c.pid === 2400));
    assert.ok(claudeSession.mcpChildren.some(c => c.server === 'context7' && c.pid === 2401));
    assert.ok(claudeSession.mcpChildren.some(c => c.server === 'playwright' && c.pid === 2500));
    assert.ok(claudeSession.mcpChildren.some(c => c.server === 'playwright' && c.pid === 2501));
    assert.ok(claudeSession.mcpChildren.some(c => c.server === 'memda-mcp-stdio' && c.pid === 2600));
    assert.equal(claudeSession.subtotalKB, 43000 + 41500 + 42800 + 41200 + 23400);

    // Per-server rollup, sorted by total RSS descending.
    const byName = Object.fromEntries(serverRows.map(r => [r.name, r]));
    assert.equal(byName['codebase-memory-mcp'].instances, 1);
    assert.equal(byName['codebase-memory-mcp'].totalKB, 2700);
    assert.equal(byName.context7.instances, 2);
    assert.equal(byName.context7.totalKB, 43000 + 41500);
    assert.equal(byName.playwright.instances, 2);
    assert.equal(byName.playwright.totalKB, 42800 + 41200);
    assert.equal(byName['memda-mcp-stdio'].totalKB, 23400);
    assert.equal(byName['mcp (other)'].totalKB, 46000);
    assert.ok(serverRows.every((r, i) => i === 0 || serverRows[i - 1].totalKB >= r.totalKB));

    // Grand total is exactly the sum of every classified process, no noise included.
    const expectedTotal = 2700 + 43000 + 41500 + 42800 + 41200 + 23400 + 46000;
    assert.equal(grandTotalKB, expectedTotal);
  });

  it('reports empty sessions/serverRows/zero total when nothing MCP-ish is running', () => {
    const rows = parsePsOutput(`
    1     0    1200 /sbin/launchd
 2100     1   88000 /usr/local/bin/codex
 2200  2100    3200 /bin/zsh -c npm test
`);
    const { sessions, serverRows, grandTotalKB } = attributeMcpChildren(rows);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].mcpChildren.length, 0);
    assert.deepEqual(serverRows, []);
    assert.equal(grandTotalKB, 0);
  });

  it('handles a host with no session-root processes at all', () => {
    const rows = parsePsOutput('    1     0    1200 /sbin/launchd\n 2800     1    1800 /usr/sbin/cfprefsd\n');
    const { sessions, serverRows, grandTotalKB } = attributeMcpChildren(rows);
    assert.deepEqual(sessions, []);
    assert.deepEqual(serverRows, []);
    assert.equal(grandTotalKB, 0);
  });
});

// Census integration -- gateway /_status merge + formatting. No network: every
// test hands summarizeGatewayServers()/printGatewayReport() a fixture
// /_status body shaped exactly like packages/agent/workers/mcp-gateway-process.js's
// mergeServerStatus() output (hub fields at the top level, downstream
// fields nested under `downstream`).
describe('mcp-census: --gateway status merge + formatting', () => {
  const FIXTURE_SERVERS = {
    'codebase-memory-mcp': {
      sessions: 3, adopted: 1, toolCalls: 12,
      downstream: { class: 'shared', state: 'warm', pid: 4242, rssBytes: 33 * 1024 * 1024, toolCalls: 12 },
    },
    context7: {
      sessions: 0, adopted: 0, toolCalls: 0,
      downstream: { class: 'shared', state: 'cold', pid: null, rssBytes: 0, toolCalls: 0 },
    },
    playwright: {
      sessions: 2, adopted: 0, toolCalls: 5,
      downstream: { class: 'per-session', state: 'warm', pid: 5300, rssBytes: 41 * 1024 * 1024, toolCalls: 5 },
    },
  };

  it('summarizes the gateway servers map: rows sorted by rss desc, warmChildren counted', () => {
    const { rows, warmChildren } = summarizeGatewayServers(FIXTURE_SERVERS);
    assert.equal(rows.length, 3);
    assert.equal(warmChildren, 2); // codebase-memory-mcp + playwright are 'warm'; context7 is 'cold'
    // sorted descending by rssKB: playwright (41MB) > codebase-memory-mcp (33MB) > context7 (0)
    assert.deepEqual(rows.map(r => r.name), ['playwright', 'codebase-memory-mcp', 'context7']);
    const codebaseRow = rows.find(r => r.name === 'codebase-memory-mcp');
    assert.equal(codebaseRow.class, 'shared');
    assert.equal(codebaseRow.state, 'warm');
    assert.equal(codebaseRow.pid, 4242);
    assert.equal(codebaseRow.rssKB, 33 * 1024);
    assert.equal(codebaseRow.toolCalls, 12);
  });

  it('handles an empty servers map without throwing', () => {
    const { rows, warmChildren } = summarizeGatewayServers({});
    assert.deepEqual(rows, []);
    assert.equal(warmChildren, 0);
  });

  it('handles missing/malformed downstream fields defensively (unknown class/state, null pid, zero rss)', () => {
    const { rows } = summarizeGatewayServers({ weird: { sessions: 0, adopted: 0, toolCalls: 0 } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].class, 'unknown');
    assert.equal(rows[0].state, 'unknown');
    assert.equal(rows[0].pid, null);
    assert.equal(rows[0].rssKB, 0);
  });

  function captureLog(fn) {
    const lines = [];
    const original = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try { fn(); } finally { console.log = original; }
    return lines.join('\n');
  }

  it('prints "gateway unreachable" (with the error) when reachable is false, and still runs when serverRows is empty', () => {
    const output = captureLog(() => printGatewayReport({ reachable: false, error: 'timed out' }, { serverRows: [] }));
    assert.match(output, /gateway unreachable \(timed out\)/);
  });

  it('prints the stdio-outside-gateway delta line derived from the ps census, independent of the gateway table', () => {
    const censusResult = { serverRows: [{ name: 'context7', instances: 2, totalKB: 1000 }, { name: 'playwright', instances: 2, totalKB: 900 }] };
    const output = captureLog(() => printGatewayReport({ reachable: true, servers: FIXTURE_SERVERS }, censusResult));
    assert.match(output, /stdio children outside gateway: 4 {2}\(warm gateway-managed children: 2\)/);
    // The formatted table must be present too (server names appear as table cells).
    assert.match(output, /codebase-memory-mcp/);
    assert.match(output, /playwright/);
  });

  it('reports zero outside-gateway children and zero warm children on an all-empty day', () => {
    const output = captureLog(() => printGatewayReport({ reachable: true, servers: {} }, { serverRows: [] }));
    assert.match(output, /reports zero configured servers/);
    assert.match(output, /stdio children outside gateway: 0 {2}\(warm gateway-managed children: 0\)/);
  });
});

describe('mcp-census: --gateway arg parsing', () => {
  it('defaults gatewayUrl to null when --gateway is absent (no network attempted)', () => {
    assert.deepEqual(parseArgs(['--json']), { json: true, gatewayUrl: null });
    assert.deepEqual(parseArgs([]), { json: false, gatewayUrl: null });
  });

  it('bare --gateway uses the default URL', () => {
    assert.deepEqual(parseArgs(['--gateway']), { json: false, gatewayUrl: DEFAULT_GATEWAY_URL });
  });

  it('--gateway <url> uses the explicit URL', () => {
    assert.deepEqual(
      parseArgs(['--gateway', 'http://127.0.0.1:9999/_status']),
      { json: false, gatewayUrl: 'http://127.0.0.1:9999/_status' },
    );
  });

  it('--gateway followed by another flag (no positional value) falls back to the default URL', () => {
    assert.deepEqual(parseArgs(['--gateway', '--json']), { json: true, gatewayUrl: DEFAULT_GATEWAY_URL });
  });
});
