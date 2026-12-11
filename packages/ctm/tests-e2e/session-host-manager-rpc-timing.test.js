'use strict';

// Split out of session-host-manager.test.js to host the ONE RPC-latency objective
// in the session-host-manager surface (mirrors-report best-of-three <=50ms over a real 10-session pooled
// fixture). Sharing a test file/process with ~50 functional PTY-spawn tests meant
// host scheduler contention from those tests' own PTY spawns could push the
// wall-clock sample over budget independent of the RPC path itself
// (ORDER_DEPENDENT/TIMING_ASSERT).
//
// That <=50ms bound is a latency objective, not a correctness
// gate, so it no longer gates here -- the measurement moved to
// tests-slow/slo-bench.test.js (the one shared bench file; the lead owns it). What
// stays is the structural proof of the round trip this file exists for: ten real
// pooled sessions, and a mirrors report that names every one of them with its
// Attribution fields.

const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');

const { waitFor } = require('../../../tools/wait-for');
const { createSessionHostManager } = require('../lib/session-host-manager');

test('requestPoolMirrorsReport round-trips 10 real pooled sessions carrying attribution fields', async () => {
  const manager = createSessionHostManager({
    usePool: true,
    poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
    logger: { log() {}, warn() {} },
  });
  const sessionCount = 10;
  const hosts = [];
  try {
    for (let i = 0; i < sessionCount; i += 1) {
      const sessionId = `pool-mirrors-${Date.now()}-${i}`;
      const host = manager.createPty({
        sessionId,
        cmd: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        cwd: '/tmp',
        env: process.env,
        cols: 80,
        rows: 24,
      });
      hosts.push({ sessionId, host });
    }
    await Promise.all(hosts.map(({ host }) => once(host._events, 'started')));

    // A PTY's started event precedes the pool consuming every queued create
    // message. Prove the ten-session fixture is resident before the RPC, or the
    // round trip below would race startup backlog rather than the mirrors report.
    await waitFor(async () => {
      const ready = await manager.requestPoolMirrorsReport();
      return hosts.every(({ sessionId }) => ready.some((row) => row.sessionId === sessionId));
    }, { intervalMs: 25, label: 'pooled mirror fixture readiness' })
      .catch(() => { throw new Error('pooled mirror fixture did not become ready before the RPC round trip'); });

    const mirrors = await manager.requestPoolMirrorsReport();
    for (const { sessionId } of hosts) {
      const row = mirrors.find((m) => m.sessionId === sessionId);
      assert.ok(row, `mirrors report missing session ${sessionId}`);
      assert.equal(typeof row.revisionStoreBytes, 'number');
      assert.equal(typeof row.recentFramesBytes, 'number');
      assert.equal(typeof row.liveEvidenceBytes, 'number');
      assert.equal(typeof row.estBytesNote, 'string');
    }
  } finally {
    for (const { host } of hosts) host.kill();
    manager.terminateAll();
  }
});
