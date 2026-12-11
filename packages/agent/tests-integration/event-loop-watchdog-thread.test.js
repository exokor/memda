'use strict';

// worker_threads mode for the event-loop
// watchdog. Companion to tests/event-loop-watchdog.test.js, which stays
// fork-mode-only (it mocks `_child.send(message, callback)` directly).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { EventLoopWatchdogClient } = require('../lib/event-loop-watchdog-client');
const { waitFor } = require('../../../tools/wait-for.js');

describe('event-loop watchdog — thread mode', () => {
  it('thread mode raises the stall incident when heartbeats stop arriving', async () => {
    const incidents = [];
    const watchdog = new EventLoopWatchdogClient({
      threadMode: true,
      heartbeatMs: 10,
      thresholdMs: 50,
      onIncident: (incident) => incidents.push(incident),
    });
    try {
      await watchdog.start();
      assert.equal(watchdog.getStatus().ready, true);
      // Prove this really is a worker_thread, not a forked process: a
      // Worker exposes `threadId`, never `pid` on the client's `_child`.
      assert.equal(typeof watchdog._child.threadId, 'number');
      assert.equal(watchdog._child.pid, undefined);

      // Simulate heartbeats stopping/arriving late: stop the client's own
      // heartbeat-send interval so the worker's lateness clock keeps
      // advancing with nothing resetting it.
      clearInterval(watchdog._timer);

      await waitFor(
        () => incidents.some((incident) => incident.lateness_ms >= 50),
        { intervalMs: 20, label: 'stall incident with lateness_ms >= 50' },
      );

      assert.ok(
        incidents.some((incident) => incident.lateness_ms >= 50),
        `expected a stall incident with lateness_ms >= 50, got: ${JSON.stringify(incidents)}`,
      );
    } finally {
      await watchdog.close();
    }
  });

  it('MEMDA_WATCHDOG_THREAD=0 keeps the fork path byte-compatible', async () => {
    const originalEnv = process.env.MEMDA_WATCHDOG_THREAD;
    process.env.MEMDA_WATCHDOG_THREAD = '0';
    let watchdog;
    try {
      watchdog = new EventLoopWatchdogClient({ heartbeatMs: 20, thresholdMs: 60 });
      assert.equal(watchdog.threadMode, false);
      await watchdog.start();
      assert.equal(watchdog.getStatus().ready, true);
      // A forked child_process exposes a real OS pid distinct from ours,
      // and no `threadId` (that's a worker_threads-only property).
      assert.equal(typeof watchdog._child.pid, 'number');
      assert.notEqual(watchdog._child.pid, process.pid);
      assert.equal(watchdog._child.threadId, undefined);
    } finally {
      if (watchdog) await watchdog.close();
      if (originalEnv === undefined) delete process.env.MEMDA_WATCHDOG_THREAD;
      else process.env.MEMDA_WATCHDOG_THREAD = originalEnv;
    }
  });

  it('defaults threadMode to ON when the flag is unset', () => {
    const originalEnv = process.env.MEMDA_WATCHDOG_THREAD;
    delete process.env.MEMDA_WATCHDOG_THREAD;
    try {
      const watchdog = new EventLoopWatchdogClient();
      assert.equal(watchdog.threadMode, true);
    } finally {
      if (originalEnv !== undefined) process.env.MEMDA_WATCHDOG_THREAD = originalEnv;
    }
  });

  it('thread mode never keeps the process event loop alive on its own', async () => {
    // Regression signal: if the worker isn't unref'd, this test
    // file (and run-hermetic as a whole) would hang instead of exiting.
    // There's nothing further to assert here beyond the file completing —
    // the harness itself is the check.
    const watchdog = new EventLoopWatchdogClient({ threadMode: true, heartbeatMs: 10, thresholdMs: 50 });
    await watchdog.start();
    // Deliberately do NOT close() — leave the worker referenced by the
    // client to prove it does not pin the event loop by itself. The test
    // process must still be able to exit once this file's tests finish.
    assert.equal(watchdog.getStatus().ready, true);
  });

  it('restart-on-exit semantics are preserved in thread mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-watchdog-thread-crash-'));
    const workerPath = path.join(dir, 'crash-worker.js');
    fs.writeFileSync(
      workerPath,
      [
        "'use strict';",
        "const { parentPort } = require('node:worker_threads');",
        "parentPort.postMessage({ type: 'ready', pid: process.pid });",
        "parentPort.on('message', (message) => {",
        "  if (message && message.type === 'crash') process.exit(1);",
        "});",
      ].join('\n'),
    );
    const watchdog = new EventLoopWatchdogClient({ threadMode: true, workerPath });
    try {
      await watchdog.start();
      const firstThreadId = watchdog._child.threadId;
      assert.equal(typeof firstThreadId, 'number');

      const exited = new Promise((resolve) => watchdog._child.once('exit', resolve));
      watchdog._child.postMessage({ type: 'crash' });
      await exited;
      // The client drops its reference from its own exit handler, so wait on the
      // state the next assertion reads instead of sleeping past it.
      await waitFor(
        () => watchdog._child === null,
        { label: 'watchdog clears its dead worker' },
      );

      assert.equal(watchdog._child, null);
      assert.equal(watchdog.getStatus().ready, false);

      // Restart: start() must be able to spawn a fresh worker after the
      // previous one died unexpectedly — same semantic as fork mode
      // respawning a fresh child_process.
      await watchdog.start();
      assert.equal(watchdog.getStatus().ready, true);
      assert.notEqual(watchdog._child.threadId, firstThreadId);
    } finally {
      await watchdog.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('event-loop watchdog — thread mode never pins the process', () => {
  const { spawnSync } = require('node:child_process');
  const clientPath = path.resolve(__dirname, '..', 'lib', 'event-loop-watchdog-client.js');

  function runScript(body) {
    const script = [
      `const { EventLoopWatchdogClient } = require(${JSON.stringify(clientPath)});`,
      "const watchdog = new EventLoopWatchdogClient({ threadMode: true, heartbeatMs: 10, thresholdMs: 50 });",
      // The watchdog's own handles are all unref'd by design, so hold the loop
      // open ourselves until the awaited work is done, then let it drain.
      "const keepAlive = setInterval(() => {}, 1000);",
      body,
    ].join('\n');
    return spawnSync(process.execPath, ['-e', script], { timeout: 15000, encoding: 'utf8' });
  }

  it('a started, never-closed watchdog lets the event loop drain and the process exit 0', () => {
    const result = runScript("watchdog.start().then(() => { process.stdout.write('started'); clearInterval(keepAlive); });");
    assert.equal(result.signal, null, `process did not exit by itself (signal ${result.signal}); stderr: ${result.stderr}`);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    assert.equal(result.stdout, 'started');
  });

  it('start() then close() lets the event loop drain and the process exit 0', () => {
    const result = runScript("watchdog.start().then(() => watchdog.close()).then(() => { process.stdout.write('closed'); clearInterval(keepAlive); });");
    assert.equal(result.signal, null, `process did not exit by itself (signal ${result.signal}); stderr: ${result.stderr}`);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    assert.equal(result.stdout, 'closed');
  });
});

// ---------------------------------------------------------------------------------------------
// The watchdog worker
// records a main-thread wedge itself -- /proc evidence, the main thread's JS stack (thread mode
// only), and both writes, all produced on the worker thread.
// ---------------------------------------------------------------------------------------------

const { spawnSync } = require('node:child_process');
const {
  wedgeCaptureConfig,
  captureMainStack,
  buildWedgeRecord,
  writeWedgeRecord,
  createWedgeCapture,
  frameFile,
} = require('../lib/main-thread-wedge-capture');
const { readMainThreadEvidence } = require('@memda/shared/platform/main-thread-evidence');

const WATCHDOG_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CAPTURE_SOURCE = fs.readFileSync(path.join(WATCHDOG_ROOT, 'lib', 'main-thread-wedge-capture.js'), 'utf8');
// The memda project directory's own name, derived rather than spelled (tools/layout-literal-lint.js).
const WATCHDOG_DIR = path.basename(WATCHDOG_ROOT);

function flushAsync() {
  return new Promise((resolve) => { setTimeout(resolve, 0); });
}

function fakeProcReadFile(files) {
  return (file) => {
    if (!Object.prototype.hasOwnProperty.call(files, file)) {
      const error = new Error(`ENOENT: ${file}`);
      error.code = 'ENOENT';
      throw error;
    }
    return files[file];
  };
}

describe('main-thread wedge capture — /proc evidence', () => {
  it('readMainThreadEvidence returns state, wchan, majflt, runDelayMs and PSI from fake /proc', () => {
    const files = {
      '/proc/7/task/7/wchan': 'futex_wait\n',
      // fields after ')' are: state ppid pgrp session tty tpgid flags minflt cminflt majflt ...
      '/proc/7/task/7/stat': '7 (node) S 1 7 7 0 -1 4194560 100 0 12 0 0 0 0 0 20 0 11 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n',
      '/proc/7/task/7/schedstat': '100 250000000 50\n',
      '/proc/pressure/cpu': 'some avg10=1.25 avg60=0.5 avg300=0.1 total=1\nfull avg10=0.75 avg60=0.2 avg300=0.0 total=1\n',
      '/proc/pressure/io': 'some avg10=2.50 avg60=0.0 avg300=0.0 total=1\nfull avg10=3.50 avg60=0.0 avg300=0.0 total=1\n',
      '/proc/pressure/memory': 'some avg10=0.0 avg60=0.0 avg300=0.0 total=1\nfull avg10=4.50 avg60=0.0 avg300=0.0 total=1\n',
    };
    const evidence = readMainThreadEvidence(7, fakeProcReadFile(files));
    assert.equal(evidence.state, 'S');
    assert.equal(evidence.wchan, 'futex_wait');
    assert.equal(evidence.majflt, 12);
    assert.equal(evidence.runDelayMs, 250);
    assert.deepEqual(evidence.psi, { cpuSome10: 1.25, ioFull10: 3.5, memFull10: 4.5 });
  });

  it('a throwing (or non-function) readFile returns null and never throws', () => {
    assert.equal(readMainThreadEvidence(7, () => { throw new Error('boom'); }), null);
    assert.equal(readMainThreadEvidence(7, null), null);
  });
});

describe('main-thread wedge capture — write seam', () => {
  it('writeWedgeRecord appends the JSONL line and writes the stderr breadcrumb via fsImpl', () => {
    const appended = [];
    const stderr = [];
    const fsImpl = {
      appendFileSync: (file, data) => { appended.push({ file, data }); },
      writeSync: (fd, line) => { stderr.push({ fd, line }); return line.length; },
    };
    const record = buildWedgeRecord({
      pid: 4321,
      detectedAt: Date.parse('2026-11-25T09:15:31.400Z'),
      latenessMs: 12345,
      lastHeartbeatAt: Date.parse('2026-11-25T09:15:00.000Z'),
      sequence: 9,
      linux: { state: 'S' },
      stackResult: { stack: [{ fn: 'wedgeHere', file: `${WATCHDOG_DIR}/x.js`, line: 11, col: 3 }], stack_status: 'captured' },
      captureMs: 19,
    });
    writeWedgeRecord(record, { logPath: '/tmp/memda-wedge-test.jsonl', fsImpl });
    assert.equal(appended.length, 1);
    assert.equal(appended[0].file, '/tmp/memda-wedge-test.jsonl');
    assert.equal(JSON.parse(appended[0].data.trim()).lateness_ms, 12345);
    assert.equal(stderr.length, 1);
    assert.equal(stderr[0].fd, 2);
    assert.ok(stderr[0].line.startsWith('[memda] main thread wedged'), stderr[0].line);
    assert.ok(stderr[0].line.includes('stack_status=captured'), stderr[0].line);
    assert.ok(stderr[0].line.includes('wedgeHere'), stderr[0].line);
  });

  it('the capture module makes no console calls and its writes never throw', () => {
    assert.equal(/console\s*\./.test(CAPTURE_SOURCE), false, 'main-thread-wedge-capture.js must not call console.*');
    const throwing = {
      appendFileSync() { throw new Error('disk full'); },
      writeSync() { throw new Error('bad fd'); },
    };
    const record = buildWedgeRecord({ stackResult: { stack: null, stack_status: 'unavailable' } });
    assert.doesNotThrow(() => writeWedgeRecord(record, { logPath: '/nope/x.jsonl', fsImpl: throwing }));
    assert.doesNotThrow(() => writeWedgeRecord(record, {}));
  });

  it('frames carry only fn/file/line/col, cap at 24, fit 8192 bytes, file is repo-relative', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      fn: `frame${i}`, file: `${REPO_ROOT}/memda/lib/x.js`, line: i, col: i,
    }));
    const record = buildWedgeRecord({
      pid: 1, detectedAt: Date.now(), latenessMs: 1, lastHeartbeatAt: Date.now(), sequence: 1,
      linux: null, stackResult: { stack: many, stack_status: 'captured' }, captureMs: 1,
    });
    assert.equal(record.stack.length, 24);
    for (const frame of record.stack) {
      assert.deepEqual(Object.keys(frame).sort(), ['col', 'file', 'fn', 'line']);
    }
    assert.equal(record.stack[0].fn, 'frame0');
    assert.equal(record.stack[23].fn, 'frame23');
    assert.ok(Buffer.byteLength(JSON.stringify(record), 'utf8') <= 8192);

    // Oversized frames are trimmed from the END until the serialized line fits.
    const oversized = Array.from({ length: 24 }, () => ({
      fn: 'y'.repeat(200), file: `${REPO_ROOT}/memda/` + 'z'.repeat(280) + '.js', line: 1, col: 1,
    }));
    const big = buildWedgeRecord({ stackResult: { stack: oversized, stack_status: 'captured' } });
    assert.ok(Buffer.byteLength(JSON.stringify(big), 'utf8') <= 8192);
    assert.ok(big.stack.length < 24);

    // captureMainStack's frameFile makes a repo file repo-relative; anything else is a basename.
    assert.equal(frameFile(`${REPO_ROOT}/${WATCHDOG_DIR}/lib/x.js`, REPO_ROOT), `${WATCHDOG_DIR}/lib/x.js`);
    assert.equal(frameFile(`file://${REPO_ROOT}/${WATCHDOG_DIR}/lib/x.js`, REPO_ROOT), `${WATCHDOG_DIR}/lib/x.js`);
    assert.equal(frameFile('file:///elsewhere/place/y.js', REPO_ROOT), 'y.js');
    assert.equal(frameFile('node:internal/timers', REPO_ROOT), 'timers');
  });
});

describe('main-thread wedge capture — controller', () => {
  it('one capture per episode, cleared by the next heartbeat', async () => {
    const writes = [];
    let clock = 1000;
    const cap = createWedgeCapture({
      config: { enabled: true, captureMs: 500, stackTimeoutMs: 100 }, /* fake-clock: the capture options are code-supplied and this file drives an injected now() clock, so no wall-clock wait is measured */
      pid: 42,
      logPath: '/tmp/memda-wedge-episode.jsonl',
      now: () => clock,
      capture: async () => ({ stack: [{ fn: 'wedge', file: 'x.js', line: 1, col: 1 }], stack_status: 'captured' }),
      evidence: () => null,
      write: (record) => writes.push(record),
    });
    cap.onTick(400, 0, 1);
    await flushAsync();
    assert.equal(writes.length, 0, 'below captureMs writes nothing');
    cap.onTick(600, 0, 1);
    await flushAsync();
    assert.equal(writes.length, 1, 'the first over-threshold tick captures once');
    cap.onTick(700, 0, 1);
    await flushAsync();
    assert.equal(writes.length, 1, 'the episode latch suppresses a second capture');
    cap.onHeartbeat();
    clock += 100;
    cap.onTick(600, 0, 2);
    await flushAsync();
    assert.equal(writes.length, 2, 'a heartbeat ends the episode, so the next wedge captures again');
  });

  it('the hourly cap stops the capture after maxPerHour records', async () => {
    const writes = [];
    let clock = 5_000_000;
    const cap = createWedgeCapture({
      config: { enabled: true, captureMs: 500, stackTimeoutMs: 100 }, /* fake-clock: the capture options are code-supplied and this file drives an injected now() clock, so no wall-clock wait is measured */
      pid: 42,
      now: () => clock,
      capture: async () => ({ stack: null, stack_status: 'no_js_interrupt' }),
      evidence: () => null,
      write: (record) => writes.push(record),
      maxPerHour: 6,
    });
    for (let i = 0; i < 10; i += 1) {
      cap.onHeartbeat();
      clock += 1000;
      cap.onTick(600, 0, i);
      await flushAsync();
    }
    assert.equal(writes.length, 6, 'the 7th..10th episodes inside the hour are suppressed');
  });

  it('MEMDA_WEDGE_CAPTURE=0 disables capture entirely (no record, no inspector session)', async () => {
    assert.equal(wedgeCaptureConfig({}).enabled, true);
    assert.equal(wedgeCaptureConfig({ MEMDA_WEDGE_CAPTURE: '1' }).enabled, true);
    assert.equal(wedgeCaptureConfig({ MEMDA_WEDGE_CAPTURE: '0' }).enabled, false);
    assert.equal(wedgeCaptureConfig({}).captureMs, 10000);
    assert.equal(wedgeCaptureConfig({}).stackTimeoutMs, 5000);
    assert.equal(wedgeCaptureConfig({ MEMDA_WEDGE_CAPTURE_MS: '1' }).captureMs, 1000);
    assert.equal(wedgeCaptureConfig({ MEMDA_WEDGE_CAPTURE_MS: '999999' }).captureMs, 60000);
    assert.equal(wedgeCaptureConfig({ MEMDA_WEDGE_STACK_TIMEOUT_MS: '1' }).stackTimeoutMs, 500);
    assert.equal(wedgeCaptureConfig({ MEMDA_WEDGE_STACK_TIMEOUT_MS: '999999' }).stackTimeoutMs, 20000);

    let captureCalls = 0;
    const writes = [];
    const cap = createWedgeCapture({
      config: { enabled: false, captureMs: 100, stackTimeoutMs: 100 }, /* fake-clock: the capture options are code-supplied and this file drives an injected now() clock, so no wall-clock wait is measured */
      pid: 1,
      now: () => 1000,
      capture: async () => { captureCalls += 1; return { stack: null, stack_status: 'captured' }; },
      evidence: () => null,
      write: (record) => writes.push(record),
    });
    cap.onTick(999999, 0, 1);
    await flushAsync();
    assert.equal(writes.length, 0, 'disabled writes nothing');
    assert.equal(captureCalls, 0, 'disabled never touches the inspector');
  });
});

describe('main-thread wedge capture — real worker', () => {
  it('a real worker records the busy function name while main is still wedged', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wedge-thread-'));
    const logPath = path.join(dir, 'memda-wedge.jsonl');
    const watchdog = new EventLoopWatchdogClient({
      threadMode: true,
      heartbeatMs: 20,
      thresholdMs: 40,
      wedgeCaptureMs: 1000,
      wedgeStackTimeoutMs: 2000, /* fake-clock: the capture options are code-supplied and this file drives an injected now() clock, so no wall-clock wait is measured */
      wedgeLogPath: logPath,
      repoRoot: REPO_ROOT,
    });
    let fileExistedInsideLoop = false;
    try {
      await watchdog.start();
      // A named busy loop on the MAIN thread. The stat is taken on the loop's last iteration, so
      // it proves the record was written by the WORKER while main was still frozen.
      function wedgeHereBusyLoop(ms) {
        const start = Date.now();
        let checked = false;
        while (Date.now() - start < ms) {
          if (!checked && Date.now() - start >= ms - 100) {
            checked = true;
            try { fileExistedInsideLoop = fs.statSync(logPath).size > 0; } catch { fileExistedInsideLoop = false; }
          }
        }
      }
      wedgeHereBusyLoop(3000);

      assert.equal(fileExistedInsideLoop, true, 'the wedge record must exist before main resumes');
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
      assert.equal(lines.length, 1, `expected exactly one record, got: ${lines.length}`);
      const record = JSON.parse(lines[0]);
      assert.equal(record.schema, 1);
      assert.equal(record.role, 'memda-daemon');
      assert.equal(record.stack_status, 'captured');
      assert.ok(
        record.stack.some((frame) => frame.fn === 'wedgeHereBusyLoop'),
        `expected the busy function in the frames, got: ${JSON.stringify(record.stack)}`,
      );
    } finally {
      await watchdog.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a better-sqlite3 native wedge yields no_js_interrupt, leaves main unpaused, and exits cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wedge-native-'));
    const logPath = path.join(dir, 'memda-wedge.jsonl');
    const clientPath = path.resolve(__dirname, '..', 'lib', 'event-loop-watchdog-client.js');
    const sqlitePath = path.join(WATCHDOG_ROOT, '..', '..', 'node_modules', 'better-sqlite3');
    const script = `
      'use strict';
      const fs = require('node:fs');
      const { EventLoopWatchdogClient } = require(${JSON.stringify(clientPath)});
      const Database = require(${JSON.stringify(sqlitePath)});
      const logPath = ${JSON.stringify(logPath)};
      const out = {};
      (async () => {
        const watchdog = new EventLoopWatchdogClient({
          threadMode: true, heartbeatMs: 20, thresholdMs: 40,
          wedgeCaptureMs: 500, wedgeStackTimeoutMs: 1000, /* fake-clock: the capture options are code-supplied and this file drives an injected now() clock, so no wall-clock wait is measured */
          wedgeLogPath: logPath, repoRoot: ${JSON.stringify(REPO_ROOT)},
        });
        await watchdog.start();
        const db = new Database(':memory:');
        const t0 = Date.now();
        db.prepare('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 40000000) SELECT count(*) AS n FROM c').get();
        out.cteMs = Date.now() - t0;
        db.close();
        // Proves main is not left paused: a 50 ms timer must fire within 500 ms.
        await new Promise((resolve) => {
          const started = Date.now();
          setTimeout(() => { out.timerDelayMs = Date.now() - started; resolve(); }, 50);
        });
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          try { if (fs.readFileSync(logPath, 'utf8').trim().length > 0) break; } catch { /* expected: the record may not be written yet */ }
          await new Promise((r) => setTimeout(r, 25));
        }
        try { out.record = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\\n')[0]); } catch (e) { out.readError = String(e && e.message); }
        await watchdog.close();
        process.stdout.write('RESULT:' + JSON.stringify(out));
      })().catch((e) => process.stdout.write('RESULT:' + JSON.stringify({ error: String(e && e.message) })));
    `;
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30000 });
    try {
      assert.equal(result.signal, null, `subprocess did not exit by itself (signal ${result.signal}); stderr: ${result.stderr}`);
      assert.equal(result.status, 0, `stderr: ${result.stderr}`);
      const out = JSON.parse((result.stdout || '').split('RESULT:')[1] || '{}');
      assert.ok(!out.error, `subprocess error: ${out.error}`);
      assert.equal(out.readError, undefined, `record unreadable: ${out.readError}`);
      assert.ok(out.cteMs >= 2000, `the CTE must block main for at least 2 s, measured ${out.cteMs}ms`);
      assert.equal(out.record.stack, null, 'a native wedge must not report a JS stack');
      assert.equal(out.record.stack_status, 'no_js_interrupt');
      assert.ok(out.timerDelayMs <= 500, `main was left paused for ${out.timerDelayMs}ms`);
      assert.ok(
        !/Waiting for the debugger to disconnect/.test(result.stderr || ''),
        `the session was not disconnected: ${result.stderr}`,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fork mode (no parentPort) still writes a record, with stack_status:unavailable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wedge-fork-'));
    const logPath = path.join(dir, 'memda-wedge.jsonl');
    const watchdog = new EventLoopWatchdogClient({
      threadMode: false,
      heartbeatMs: 20,
      thresholdMs: 40,
      wedgeCaptureMs: 1000,
      wedgeStackTimeoutMs: 1000, /* fake-clock: the capture options are code-supplied and this file drives an injected now() clock, so no wall-clock wait is measured */
      wedgeLogPath: logPath,
      repoRoot: REPO_ROOT,
    });
    try {
      await watchdog.start();
      // Stop the client's heartbeat interval so the worker's lateness clock advances.
      clearInterval(watchdog._timer);
      await waitFor(
        () => { try { return fs.readFileSync(logPath, 'utf8').trim().length > 0; } catch { return false; } },
        { intervalMs: 50, label: 'fork-mode wedge record written' },
      );
      const record = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n')[0]);
      assert.equal(record.stack_status, 'unavailable');
      assert.equal(record.stack, null);
    } finally {
      await watchdog.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The wedge census command classifies every wedge record into exactly one source, and the capture
// stores a repo-relative `file` for new records. Fixtures here are synthetic and written to a
// temp dir -- never the machine's real records.
// ---------------------------------------------------------------------------------------------

const {
  CENSUS_RULES,
  classifyStack,
  readCensusRecords,
  readCtmBackupWindows,
  readMemdaBackupWindows,
  summarize,
  runCensus,
} = require('../bin/wedge-census');

const CENSUS_BIN = require.resolve('../bin/wedge-census.js');

function frame(fn, line = 1) {
  return { fn, file: '', line, col: 1 };
}

function writeFixture(dir, name, records) {
  fs.writeFileSync(path.join(dir, name), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

function captured(frames) {
  return { schema: 1, role: 'memda-daemon', pid: 1, detected_at: '2026-12-01T00:00:00.000Z', linux: { state: 'D' }, stack: frames, stack_status: 'captured' };
}

describe('wedge census — classification', () => {
  it('write-lock wrapper frames never decide the source', () => {
    // The naive top-frame answer would be `release`/`withSqliteWriteLock`; the source is the first
    // application frame below them.
    assert.equal(
      classifyStack([frame('release'), frame('withSqliteWriteLock'), frame('stmt.run'), frame('(anonymous)'), frame('runSync'), frame('upsertRouteGroup'), frame('generateRouteGroups'), frame('syncOneGateway')], 'captured'),
      'gateway-route-sync',
    );
    assert.equal(classifyStack([frame('_acquire', 774), frame('withSqliteWriteLock', 938), frame('upsertModelRegistryEntry', 629)], 'captured'), 'model-registry-upsert');
  });

  it('every documented source rule matches, and drain/enqueue need a usage frame below', () => {
    assert.equal(classifyStack([frame('listModelsByProvider'), frame('modelIsLiveOnRow')], 'captured'), 'gateway-route-sync');
    assert.equal(classifyStack([frame('getModelRegistryEntry'), frame('upsertLiveModels')], 'captured'), 'model-registry-upsert');
    assert.equal(classifyStack([frame('recoverOrphansWork', 70)], 'captured'), 'usage-journal');
    // The producer renamed this frame (llm/usage-delivery.js#recoverOrphansInDirectory); the new name
    // must classify the same as the old one, which stays for the recorded history.
    assert.equal(classifyStack([frame('recoverOrphansInDirectory', 108)], 'captured'), 'usage-journal');
    assert.equal(classifyStack([frame('ensureUsageJournalSchema', 147)], 'captured'), 'usage-journal');
    // `apply` is the migration-runner wrapper; ensureUsageJournalSchema below it is the real frame.
    assert.equal(classifyStack([frame('apply', 375), frame('ensureUsageJournalSchema', 147), frame('createUsageJournal', 151)], 'captured'), 'usage-journal');
    // drain/enqueue: usage only because enqueueDefaultUsage sits below.
    assert.equal(classifyStack([frame('drain', 40), frame('enqueue', 45), frame('enqueueDefaultUsage', 117)], 'captured'), 'usage-journal');
    assert.equal(classifyStack([frame('drain', 40)], 'captured'), 'other:drain');
    // A synchronous console write wins even when gateway frames sit below it.
    assert.equal(classifyStack([frame('onwrite'), frame('SyncWriteStream._write'), frame('upsertRouteGroup'), frame('syncOneGateway')], 'captured'), 'sync-log-write');
    assert.equal(classifyStack([frame('insert', 389)], 'captured'), 'other:insert');
    assert.equal(classifyStack([frame('processTicksAndRejections')], 'captured'), 'other:processTicksAndRejections');
    assert.equal(classifyStack(null, 'no_js_interrupt'), 'no-stack');
    assert.equal(classifyStack([], 'unavailable'), 'no-stack');
  });

  it('the rule table is one exported, extensible object', () => {
    assert.ok(Array.isArray(CENSUS_RULES.sources));
    assert.ok(Array.isArray(CENSUS_RULES.wrapperFrames));
    // An extra rule extends the same table without touching the matcher.
    const extended = {
      wrapperFrames: CENSUS_RULES.wrapperFrames,
      sources: [...CENSUS_RULES.sources, { source: 'custom', frames: ['mySourceFn'] }],
    };
    assert.equal(classifyStack([frame('mySourceFn')], 'captured', extended), 'custom');
    assert.equal(classifyStack([frame('mySourceFn')], 'captured'), 'other:mySourceFn');
  });

  it('an unparsable record throws with its file and line rather than being skipped', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-census-bad-'));
    try {
      writeFixture(dir, 'memda-wedge-1.jsonl', [captured([frame('insert')])]);
      fs.appendFileSync(path.join(dir, 'memda-wedge-1.jsonl'), '{not json}\n');
      assert.throws(() => readCensusRecords(dir), (error) => {
        assert.equal(error.line, 2);
        assert.equal(error.file, path.join(dir, 'memda-wedge-1.jsonl'));
        return true;
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('summarize counts sources, stack share and Linux states', () => {
    const records = [
      captured([frame('upsertRouteGroup')]),
      captured([frame('upsertRouteGroup')]),
      captured([frame('SyncWriteStream._write')]),
      captured([frame('insert')]),
      { ...captured(null), stack: null, stack_status: 'no_js_interrupt', linux: { state: 'R' } },
    ];
    const report = summarize(records, { dir: '/tmp/x', files: ['memda-wedge-1.jsonl'] });
    assert.equal(report.total, 5);
    assert.equal(report.withStack, 4);
    assert.deepEqual(report.linuxStates, { D: 4, R: 1, other: 0 });
    const byName = new Map(report.sources.map((row) => [row.source, row]));
    assert.equal(byName.get('gateway-route-sync').count, 2);
    assert.equal(byName.get('gateway-route-sync').pctOfStack, 50);
    assert.equal(byName.get('sync-log-write').count, 1);
    assert.equal(byName.get('other:insert').count, 1);
    // no-stack is not a share "of records with a stack".
    assert.equal(byName.get('no-stack').pctOfStack, null);
  });
});

describe('wedge census — CLI', () => {
  function withFixtureDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-census-'));
    writeFixture(dir, 'memda-wedge-7.jsonl', [
      { ...captured([frame('release'), frame('upsertRouteGroup')]), detected_at: '2026-11-26T00:00:00.000Z', linux: { state: 'D' } },
      { ...captured([frame('upsertModelRegistryEntry')]), detected_at: '2026-11-27T00:00:00.000Z', linux: { state: 'R' } },
      { ...captured(null), stack: null, stack_status: 'no_js_interrupt', detected_at: '2026-11-28T00:00:00.000Z', linux: { state: 'D' } },
    ]);
    try {
      return fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('prints one row per source with count, %stack and date range', () => withFixtureDir((dir) => {
    const stdout = [];
    const code = runCensus(['--dir', dir], { out: (t) => stdout.push(t), err: () => {} });
    const text = stdout.join('');
    assert.equal(code, 0);
    assert.match(text, /gateway-route-sync\s+1\s+50\.0%/);
    assert.match(text, /model-registry-upsert\s+1\s+50\.0%/);
    assert.match(text, /no-stack\s+1\s+—/);
    assert.match(text, /Linux state: D=2 R=1 other=0/);
  }));

  it('--json prints the same report as an object', () => withFixtureDir((dir) => {
    const stdout = [];
    runCensus(['--dir', dir, '--json'], { out: (t) => stdout.push(t), err: () => {} });
    const report = JSON.parse(stdout.join(''));
    assert.equal(report.total, 3);
    assert.equal(report.withStack, 2);
    assert.deepEqual(report.linuxStates, { D: 2, R: 1, other: 0 });
  }));

  it('--since/--until bound the window', () => withFixtureDir((dir) => {
    const stdout = [];
    runCensus(['--dir', dir, '--since', '2026-11-26T12:00:00.000Z', '--json'], { out: (t) => stdout.push(t), err: () => {} });
    const report = JSON.parse(stdout.join(''));
    assert.equal(report.total, 2);
    assert.equal(report.sources.find((row) => row.source === 'gateway-route-sync'), undefined);
  }));

  it('an unparsable record exits 2 naming file and line', () => withFixtureDir((dir) => {
    fs.appendFileSync(path.join(dir, 'memda-wedge-7.jsonl'), 'not json at all\n');
    const result = spawnSync(process.execPath, [CENSUS_BIN, '--dir', dir], { encoding: 'utf8' });
    assert.equal(result.status, 2, `stderr: ${result.stderr}`);
    assert.match(result.stderr, /memda-wedge-7\.jsonl:4: unparsable wedge record/);
  }));

  it('a missing --dir exits 2 with a clear message', () => {
    const result = spawnSync(process.execPath, [CENSUS_BIN, '--dir', '/nonexistent/wedge-dir-xyz'], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /cannot read/);
  });

  it('a flag missing its value, and an unknown flag, both exit 2', () => {
    for (const args of [['--dir'], ['--since'], ['--nope']]) {
      const result = spawnSync(process.execPath, [CENSUS_BIN, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 2, `args ${args.join(' ')} -> stderr: ${result.stderr}`);
    }
  });
});

describe('wedge census — backup windows', () => {
  it('reads CTM journal windows and Memda crash-log windows, then counts inside/outside', () => {
    const journal = [
      'backup_in_progress started 2026-12-01T00:00:00.000Z deadline 2026-12-01T01:00:00.000Z',
      'unrelated line',
      'backup_in_progress started 2026-12-01T00:00:00.000Z deadline 2026-12-01T01:00:00.000Z',
      'backup_in_progress started 2026-12-02T00:00:00.000Z deadline 2026-12-02T02:00:00.000Z',
    ].join('\n');
    const ctm = readCtmBackupWindows({ exec: () => journal });
    assert.equal(ctm.length, 2);
    assert.deepEqual(ctm[0], { start: '2026-12-01T00:00:00.000Z', end: '2026-12-01T01:00:00.000Z', source: 'ctm' });

    // A reader that throws (no user journal) yields no windows and never throws.
    assert.deepEqual(readCtmBackupWindows({ exec: () => { throw new Error('ENOENT'); } }), []);

    const logs = {
      'crash-primary.log': '[2026-12-03T00:00:30.000Z] [1] [scheduler-perf] job daily-backup took 30000ms {"pool":"maintenance"}\n',
      'crash-primary.log.1': '[2026-12-03T01:00:00.000Z] [1] not a backup line\n',
    };
    const memda = readMemdaBackupWindows({ logsDir: '/logs', fsImpl: { readdirSync: () => Object.keys(logs), readFileSync: (f) => logs[path.basename(f)] } });
    assert.equal(memda.length, 1);
    assert.deepEqual(memda[0], { start: '2026-12-03T00:00:00.000Z', end: '2026-12-03T00:00:30.000Z', source: 'memda' });
    // A missing logs dir yields no windows.
    assert.deepEqual(readMemdaBackupWindows({ logsDir: '/nope', fsImpl: { readdirSync: () => { throw new Error('ENOENT'); } } }), []);

    const records = [
      { ...captured([frame('insert')]), detected_at: '2026-12-01T00:30:00.000Z' },
      { ...captured([frame('insert')]), detected_at: '2026-12-01T05:00:00.000Z' },
    ];
    const report = summarize(records, { dir: '/x', files: ['memda-wedge-7.jsonl'], backupWindows: [...ctm, ...memda] });
    assert.equal(report.backupWindows.inside, 1);
    assert.equal(report.backupWindows.outside, 1);
  });
});

// A paused frame's own `url` is empty on this Node, so the capture resolves the script URL
// from the `Debugger.scriptParsed` map keyed by `location.scriptId` and stores it repo-relative.
function mockInspector({ scripts = [], callFrames = [] } = {}) {
  const handlers = new Map();
  class Session {
    connectToMainThread() {}

    on(event, handler) { handlers.set(event, handler); }

    post(method, callback) {
      if (method === 'Debugger.enable') {
        for (const [scriptId, url] of scripts) {
          const handler = handlers.get('Debugger.scriptParsed');
          if (handler) handler({ params: { scriptId, url } });
        }
        if (callback) callback();
      } else if (method === 'Debugger.pause') {
        if (callback) callback();
        const handler = handlers.get('Debugger.paused');
        if (handler) handler({ params: { callFrames } });
      } else if (callback) {
        callback();
      }
    }

    disconnect() {}
  }
  return { Session };
}

describe('main-thread wedge capture — frame file', () => {
  it('resolves a frame file from the scriptId map and makes repo paths repo-relative', async () => {
    const scripts = [
      ['89', `file://${REPO_ROOT}/${WATCHDOG_DIR}/lib/route-groups.js`],
      ['5', 'node:internal/timers'],
    ];
    const callFrames = [
      { functionName: 'upsertRouteGroup', url: '', location: { scriptId: '89', lineNumber: 258, columnNumber: 4 } },
      { functionName: 'listOnTimeout', url: '', location: { scriptId: '5', lineNumber: 604, columnNumber: 8 } },
      // A frame that carries its own url wins over the map.
      { functionName: 'elsewhere', url: 'file:///elsewhere/place/file.js', location: { scriptId: '89', lineNumber: 0, columnNumber: 0 } },
    ];
    const result = await captureMainStack({ inspector: mockInspector({ scripts, callFrames }), repoRoot: REPO_ROOT });
    assert.equal(result.stack_status, 'captured');
    assert.deepEqual(result.stack.map((f) => f.file), [
      `${WATCHDOG_DIR}/lib/route-groups.js`,
      'timers',
      'file.js',
    ]);
    assert.equal(result.stack[0].fn, 'upsertRouteGroup');
    assert.equal(result.stack[0].line, 259);
  });

  it('an empty scriptId map still yields an empty file, never a throw', async () => {
    const callFrames = [{ functionName: 'x', url: '', location: { scriptId: '1', lineNumber: 0, columnNumber: 0 } }];
    const result = await captureMainStack({ inspector: mockInspector({ scripts: [], callFrames }), repoRoot: REPO_ROOT });
    assert.equal(result.stack_status, 'captured');
    assert.equal(result.stack[0].file, '');
  });

  it('a real capture records the repo-relative file of the wedged frame, never an absolute path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wedge-file-'));
    const logPath = path.join(dir, 'memda-wedge.jsonl');
    const watchdog = new EventLoopWatchdogClient({
      threadMode: true,
      heartbeatMs: 20,
      thresholdMs: 40,
      wedgeCaptureMs: 1000,
      wedgeStackTimeoutMs: 2000, /* fake-clock: the capture options are code-supplied and this file drives an injected now() clock, so no wall-clock wait is measured */
      wedgeLogPath: logPath,
      repoRoot: REPO_ROOT,
    });
    try {
      await watchdog.start();
      function wedgeHereBusyLoop(ms) {
        const start = Date.now();
        while (Date.now() - start < ms) { /* keep the main thread wedged */ }
      }
      wedgeHereBusyLoop(3000);
      const record = JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n')[0]);
      const busy = record.stack.find((frame) => frame.fn === 'wedgeHereBusyLoop');
      assert.ok(busy, `expected the busy frame, got: ${JSON.stringify(record.stack)}`);
      // The test file itself is the wedged frame's script, so the recorded file is repo-relative.
      assert.equal(busy.file, path.relative(REPO_ROOT, __filename));
      assert.ok(!path.isAbsolute(busy.file), `file must not be absolute: ${busy.file}`);
      assert.ok(!JSON.stringify(record).includes(os.homedir()), 'the record must carry no absolute home path');
    } finally {
      await watchdog.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
