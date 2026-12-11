'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  McpLifecycleRegistry,
  McpPhase,
  McpStatus,
} = require('../coding/mcp-lifecycle');

test('McpLifecycleRegistry reports ready, degraded, and failed servers separately', () => {
  const registry = new McpLifecycleRegistry({ clock: fixedClock() });
  const good = registry.registerConfig('memory', { name: 'memory', type: 'http', url: 'http://localhost:3457/mcp' });
  good.enter(McpPhase.SPAWN_CONNECT);
  good.ready();
  good.setTools([{ name: 'lookup' }]);

  const degraded = registry.registerConfig('slack', { name: 'slack', command: 'slack-mcp' });
  degraded.fail(McpPhase.TOOL_DISCOVERY, new Error('not logged in'), { recoverable: true });

  const failed = registry.registerConfig('bad', { name: 'bad' });
  failed.fail(McpPhase.SERVER_REGISTRATION, new Error('unsupported'), { recoverable: false });

  const report = registry.report();
  assert.equal(report.ok, false);
  assert.equal(report.working[0].serverName, 'memory');
  assert.equal(report.degradedServers[0].serverName, 'slack');
  assert.equal(report.failed[0].serverName, 'bad');
  assert.match(report.summary, /1\/3 MCP servers ready/);
});

test('McpLifecycleTracker redacts sensitive config and error context', () => {
  const registry = new McpLifecycleRegistry();
  const tracker = registry.registerConfig('secure', {
    name: 'secure',
    type: 'http',
    url: 'https://user:pass@example.com/mcp',
    headers: { Authorization: 'Bearer secret' },
  });
  tracker.fail(McpPhase.INVOCATION, new Error('boom'), { token: 'abc', toolName: 'lookup' });

  const snapshot = tracker.snapshot();
  assert.equal(snapshot.config.url, 'https://example.com/mcp');
  assert.equal(snapshot.config.hasHeaders, true);
  assert.equal(snapshot.errors[0].context.token, '[redacted]');
  assert.equal(snapshot.status, McpStatus.DEGRADED);
});

function fixedClock() {
  let n = 0;
  return () => `2026-05-08T10:00:${String(n++).padStart(2, '0')}.000Z`;
}
