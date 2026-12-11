'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  PerformanceIncidentStore,
  classifyIncident,
} = require('../lib/performance-incidents');

describe('performance incident evidence', () => {
  it('does not treat an active worker as causal without resource evidence', () => {
    const result = classifyIncident({
      delayMs: 420,
      context: { worker_pool: { busy: 1, queuedOrRunning: 1 } },
      cpu: { processRatio: 0.08, workerRatio: null, mainRatio: null },
    });
    assert.equal(result.classification, 'unknown');
    assert.equal(result.overlap.worker_active, true);
  });

  it('classifies measured foreground, GC, worker-pressure, and host-deschedule evidence', () => {
    assert.equal(classifyIncident({
      delayMs: 250,
      foreground: { kind: 'sync_db', name: 'status.counts', durationMs: 251 },
    }).classification, 'main_sync_db');

    assert.equal(classifyIncident({
      delayMs: 250,
      gc: { durationMs: 220, kind: 'major' },
    }).classification, 'main_gc');

    assert.equal(classifyIncident({
      delayMs: 250,
      context: { worker_pool: { busy: 2 } },
      cpu: { processRatio: 1.8, workerRatio: 1.5, mainRatio: 0.1 },
    }).classification, 'worker_pressure');

    assert.equal(classifyIncident({
      delayMs: 250,
      cpu: { processRatio: 0.03, workerRatio: 0, mainRatio: 0.01 },
      elu: { utilization: 0.02 },
    }).classification, 'host_descheduled');
  });

  it('keeps a bounded generation-scoped ring and reports unknown share', () => {
    const store = new PerformanceIncidentStore({ limit: 3, generation: 'boot-test' });
    store.record({ delayMs: 100, classification: 'unknown', atMs: 1 });
    store.record({ delayMs: 200, classification: 'main_gc', atMs: 2 });
    store.record({ delayMs: 300, classification: 'unknown', atMs: 3 });
    store.record({ delayMs: 600, classification: 'worker_pressure', atMs: 4 });

    const snapshot = store.snapshot({ nowMs: 1000, severeLookbackMs: 2000 });
    assert.equal(snapshot.generation, 'boot-test');
    assert.equal(snapshot.incidents.length, 3);
    assert.equal(snapshot.total, 3);
    assert.equal(snapshot.recorded, 4);
    assert.deepEqual(snapshot.incidents.map((event) => event.delay_ms), [200, 300, 600]);
    assert.equal(snapshot.unknown_share_pct, 33.3);
    assert.equal(snapshot.severe_recent, 1);
  });

  it('keeps full accounting and the last severe event in compact snapshots', () => {
    const store = new PerformanceIncidentStore({ limit: 32, generation: 'boot-compact' });
    store.record({ delayMs: 900, classification: 'main_cpu', atMs: 1000 });
    for (let i = 0; i < 12; i += 1) {
      store.record({ delayMs: 110 + i, classification: 'unknown', atMs: 2000 + i });
    }

    const snapshot = store.snapshot({ compact: true, nowMs: 3000 });
    assert.equal(snapshot.total, 13);
    assert.equal(snapshot.recorded, 13);
    assert.equal(snapshot.incidents.length, 8);
    assert.equal(snapshot.incidents[0].delay_ms, 900);
    assert.equal(snapshot.severe_recent, 1);
  });
});
