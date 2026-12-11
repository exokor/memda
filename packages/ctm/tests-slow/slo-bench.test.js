'use strict';

// The CTM latency benches: the one
// shared file where a latency objective that used to be a gate assertion is MEASURED and
// PRINTED, never asserted. Each describe() names the gate file it came from; that gate
// file keeps the structural proof of the property.

const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { describe, test } = require('node:test');

const { waitFor } = require('../../../tools/wait-for');
const { createSessionHostManager } = require('../lib/session-host-manager');

// From tests-e2e/session-host-manager-rpc-timing.test.js (batch 44). The gate keeps the
// round trip over ten real pooled sessions and every row's attribution fields; this
// prints the best-of-three latency the old `<= 50 ms` bound compared.
describe('session-host-manager mirrors report', () => {
  test('bench: requestPoolMirrorsReport over 10 pooled sessions, best of 3 (prior bound 50 ms)', async () => {
    const manager = createSessionHostManager({
      usePool: true,
      poolPath: path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'),
      logger: { log() {}, warn() {} },
    });
    try {
      const hosts = [];
      for (let i = 0; i < 10; i += 1) {
        const sessionId = `pool-slo-bench-${Date.now()}-${i}`;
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
      // Measure the warm RPC, not the pool's startup backlog.
      await waitFor(async () => {
        const ready = await manager.requestPoolMirrorsReport();
        return hosts.every(({ sessionId }) => ready.some((row) => row.sessionId === sessionId));
      }, { intervalMs: 25, label: 'pooled mirror fixture readiness' });
      const samples = [];
      for (let sample = 0; sample < 3; sample += 1) {
        const started = performance.now();
        const mirrors = await manager.requestPoolMirrorsReport();
        samples.push(performance.now() - started);
        assert.equal(mirrors.length >= hosts.length, true);
      }
      console.log(`[bench] session-host-manager mirrors report ${JSON.stringify({
        samplesMs: samples.map((value) => Number(value.toFixed(3))),
        bestMs: Number(Math.min(...samples).toFixed(3)),
        priorBoundMs: 50,
      })}`);
    } finally {
      await manager.terminateAll();
    }
  });
});
