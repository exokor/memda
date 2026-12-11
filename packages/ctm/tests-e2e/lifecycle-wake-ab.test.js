'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { collect, phaseElapsed } = require('../bin/lifecycle-wake-ab');

test('phaseElapsed rejects absent timestamps instead of inventing zero latency', () => {
  assert.equal(phaseElapsed({ admitted: null, promptReady: null }, 'promptReady'), null);
  assert.equal(phaseElapsed({ admitted: 100, promptReady: 130 }, 'promptReady'), 30);
});

test('wake A/B collector drives a complete park/wake cycle and persists phase evidence', async () => {
  let state = 'live';
  const events = [];
  const seenRequests = [];
  const server = http.createServer((req, res) => {
    seenRequests.push({ url: req.url, authorization: req.headers.authorization });
    if (req.url.startsWith('/api/diagnostics/lifecycle')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        ok: true,
        wakeExperimentArm: 'normal',
        sessions: [{ id: 'session-a', state }],
        events,
      }));
      return;
    }
    if (req.url.startsWith('/api/sessions/session-a/park')) {
      state = 'parked';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url.startsWith('/api/sessions/session-a/wake')) {
      state = 'live';
      const admitted = Date.now();
      events.push({
        at: admitted,
        type: 'wake-outcome',
        id: 'session-a',
        provider: 'claude',
        outcome: 'prompt-ready',
        phases: { admitted, spawned: admitted + 10, firstOutput: admitted + 20, tuiPainted: admitted + 25, promptReady: admitted + 30 },
      });
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, status: 'pending' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wake-ab-')), 'samples.json');
  try {
    const result = await collect({
      'base-url': `http://127.0.0.1:${server.address().port}`,
      session: 'session-a',
      provider: 'claude',
      arm: 'normal',
      cycles: '1',
      out,
      'allow-short': true,
      token: 'test-token',
    });
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].firstOutputMs, 20);
    assert.equal(result.rows[0].promptReadyMs, 30);
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).rows[0].outcome, 'prompt-ready');
    assert.ok(seenRequests.length >= 4);
    assert.ok(seenRequests.every(request => request.authorization === 'Bearer test-token'));
    assert.ok(seenRequests.every(request => !request.url.includes('token=')));
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(path.dirname(out), { recursive: true, force: true });
  }
});
