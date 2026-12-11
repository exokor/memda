'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { EventLoopWatchdogClient } = require('../lib/event-loop-watchdog-client');
const errorSink = require('../lib/error-sink');
const { waitFor } = require('../../../tools/wait-for');

// The deliberate loop stall the watchdog exists to observe: the child reports
// lateness from its own thread, so blocking longer can only grow lateness_ms —
// the "incident at >= thresholdMs" verdict cannot flip the other way under load.
function blockFor(ms) {
  const end = Date.now() + ms;
  /* timing-keep: the stall is the stimulus - a longer block only grows lateness_ms, so the incident verdict cannot flip under load */
  while (Date.now() < end) {}
}

describe('external event-loop watchdog', () => {
  it('observes a missed heartbeat from outside the daemon event loop', async () => {
    const incidents = [];
    const watchdog = new EventLoopWatchdogClient({
      heartbeatMs: 20,
      thresholdMs: 60,
      onIncident: (incident) => incidents.push(incident),
    });
    try {
      await watchdog.start();
      blockFor(160);
      // EVENT: wait on the incident the next assertion reads (bounded by the
      // integration hang guard) instead of sleeping for a fixed 100 ms.
      await waitFor(() => incidents.some((incident) => incident.lateness_ms >= 60),
        { label: 'watchdog lateness incident' });

      assert.ok(incidents.some((incident) => incident.lateness_ms >= 60));
      assert.equal(watchdog.getStatus().ready, true);
    } finally {
      await watchdog.close();
    }
  });

  it('bounds startup and reaps a watchdog that never reports ready', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-watchdog-never-ready-'));
    const workerPath = path.join(dir, 'worker.js');
    fs.writeFileSync(workerPath, 'setInterval(() => {}, 1000);\n');
    /* timing-keep: one-sided race - the fixture child only spins an interval and never reports ready, so the startup budget is the only way start() can end */
    const watchdog = new EventLoopWatchdogClient({ workerPath, startupTimeoutMs: 100 });
    try {
      await assert.rejects(watchdog.start(), (error) => error.code === 'MEMDA_WATCHDOG_START_TIMEOUT');
      assert.equal(watchdog.getStatus().pid, null);
      assert.equal(watchdog.getStatus().ready, false);
    } finally {
      await watchdog.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a throwing heartbeat send as a probe error', () => {
    // Forces fork mode: this test mocks `_child` with the fork-style
    // `.send(message, callback)` API directly (in thread mode the watchdog uses
    // `.postMessage()` instead and is covered by event-loop-watchdog-thread.test.js).
    const watchdog = new EventLoopWatchdogClient({ threadMode: false });
    watchdog._child = {
      connected: true,
      send() {
        const error = new Error('watchdog IPC closed');
        error.code = 'ERR_IPC_CHANNEL_CLOSED';
        throw error;
      },
    };

    watchdog._sendHeartbeat();

    assert.deepEqual(watchdog.getStatus().probe_errors.heartbeat_send, {
      code: 'ERR_IPC_CHANNEL_CLOSED',
      message: 'watchdog IPC closed',
    });
  });

  it('records asynchronous send failures, clears them on recovery, and ignores stale callbacks', () => {
    const callbacks = [];
    const reports = [];
    const originalReport = errorSink.report;
    errorSink.report = (...args) => reports.push(args);
    // Forces fork mode — see the comment on the previous test.
    const watchdog = new EventLoopWatchdogClient({ threadMode: false });
    watchdog._child = {
      connected: true,
      send(_message, callback) {
        callbacks.push(callback);
      },
    };

    try {
      watchdog._sendHeartbeat();
      const firstError = Object.assign(new Error('async IPC failure'), {
        code: 'ERR_IPC_CHANNEL_CLOSED',
      });
      callbacks[0](firstError);

      assert.deepEqual(watchdog.getStatus().probe_errors.heartbeat_send, {
        code: 'ERR_IPC_CHANNEL_CLOSED',
        message: 'async IPC failure',
      });
      assert.equal(reports.length, 1);

      watchdog._sendHeartbeat();
      watchdog._sendHeartbeat();
      callbacks[2](null);
      callbacks[1](Object.assign(new Error('stale failure'), { code: 'STALE' }));

      assert.equal(watchdog.getStatus().probe_errors.heartbeat_send, undefined);
      assert.equal(reports.length, 1, 'an older callback must not re-degrade a recovered heartbeat');
    } finally {
      errorSink.report = originalReport;
    }
  });
});
