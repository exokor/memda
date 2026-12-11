'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { assertTargetUrl, parseDuration, runPerformanceSoak } = require('../lib/performance-soak');

test('performance soak refuses primary ports unless the read-only override is explicit', () => {
  assert.throws(() => assertTargetUrl('http://localhost:3457'), { code: 'MEMDA_PERF_PRIMARY_REFUSED' });
  assert.equal(assertTargetUrl('http://localhost:3457', { allowPrimaryReadOnly: true }), 'http://localhost:3457');
  assert.equal(parseDuration('8h', 0), 8 * 60 * 60 * 1000);
});

test('mixed-load harness collects bounded series and evaluates acceptance gates', async (t) => {
  const server = http.createServer((req, res) => {
    const eventLoop = {
      p99_ms: 3,
      samples: [{ p99_ms: 3, memory: { rss_bytes: 128 * 1024 * 1024 } }],
      incidents: { generation: 'test', recorded: 0, incidents: [] },
    };
    const body = req.url.startsWith('/api/memda/health')
      ? { status: 'ok', event_loop: eventLoop, foreground_contract: { violations: [] } }
      : { data: { ok: true, event_loop: eventLoop } };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const report = await runPerformanceSoak({
    baseUrl: `http://127.0.0.1:${port}`,
    durationMs: 350,
    endpoints: {
      health: { path: '/api/memda/health', intervalMs: 25 },
      status: { path: '/api/memda/status', intervalMs: 50 },
      memories: { path: '/api/memda/memories?limit=1', intervalMs: 75 },
      chat_search: { path: '/api/memda/chat/search?q=test', intervalMs: 100 },
    },
  });

  assert.ok(report.endpoints.health.requests >= 5);
  assert.equal(report.endpoints.health.errors, 0);
  assert.equal(report.event_loop.p99_ms, 3);
  assert.ok(report.memory.rss_samples >= 5);
  assert.equal(report.foreground_contract_violations, 0);
  assert.equal(report.gates.find((gate) => gate.name === 'zero_endpoint_errors').passed, true);
  assert.equal(report.gates.find((gate) => gate.name === 'zero_incidents_over_200ms').passed, true);
  assert.ok(report.series.queue_depth.length <= report.endpoints.health.requests);
});
