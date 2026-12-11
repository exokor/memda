'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  heartbeatFilePath,
  heartbeatTag,
  isShuttingDown,
  markShuttingDown,
  pulseLivenessHeartbeat,
  readLivenessHeartbeatAgeMs,
  startLivenessHeartbeat,
  touchHeartbeat,
} = require('../lib/process-liveness');
const { waitFor } = require('../../../tools/wait-for');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-process-liveness-'));

after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

describe('process-liveness', () => {
  it('derives the heartbeat path from MEMDA_INSTANCE_TAG, matching the CTM supervisor formula', () => {
    const p1 = heartbeatFilePath({ MEMDA_INSTANCE_TAG: 'dev-4900' });
    assert.equal(p1, path.join(os.homedir(), '.memda', 'run', 'memda-heartbeat-dev-4900'));
    assert.equal(heartbeatTag({ MEMDA_INSTANCE_TAG: 'dev-4900' }), 'dev-4900');
  });

  it('falls back to MEMDA_PORT then "primary" when no instance tag is set', () => {
    assert.equal(heartbeatTag({ MEMDA_PORT: '4901' }), '4901');
    assert.equal(heartbeatTag({}), 'primary');
  });

  it('touchHeartbeat creates the run dir on first use and readLivenessHeartbeatAgeMs resolves a small age', async () => {
    const filePath = path.join(tmpDir, 'nested', 'memda-heartbeat-test');
    assert.equal(fs.existsSync(path.dirname(filePath)), false);

    const ok = touchHeartbeat(filePath);
    assert.equal(ok, true);
    assert.equal(fs.existsSync(filePath), true);

    const ageMs = await readLivenessHeartbeatAgeMs(filePath);
    assert.equal(typeof ageMs, 'number');
    assert.ok(ageMs >= 0 && ageMs < 2000, `expected a fresh age, got ${ageMs}`);
  });

  it('pulseLivenessHeartbeat touches only the heartbeat this process started, and nothing once stopped', () => {
    const filePath = path.join(tmpDir, 'memda-heartbeat-pulse-test');
    assert.equal(pulseLivenessHeartbeat(), false, 'no heartbeat started: a migration run by a test or CLI writes nothing');
    const stop = startLivenessHeartbeat({ intervalMs: 60000, filePath });
    try {
      const stale = new Date('2000-01-01T00:00:00Z');
      fs.utimesSync(filePath, stale, stale);
      assert.equal(pulseLivenessHeartbeat(), true);
      assert.notEqual(fs.statSync(filePath).mtimeMs, stale.getTime(), 'the pulse rewrote the started file');
    } finally {
      stop();
    }
    assert.equal(pulseLivenessHeartbeat(), false, 'after stop() the pulse is a no-op again');
  });

  it('readLivenessHeartbeatAgeMs resolves null for a missing file', async () => {
    const ageMs = await readLivenessHeartbeatAgeMs(path.join(tmpDir, 'does-not-exist'));
    assert.equal(ageMs, null);
  });

  it('startLivenessHeartbeat touches immediately and advances mtime on each interval tick, from the main thread', async () => {
    const filePath = path.join(tmpDir, 'memda-heartbeat-interval-test');
    const stop = startLivenessHeartbeat({ intervalMs: 250, filePath });
    try {
      assert.equal(fs.existsSync(filePath), true, 'the first touch happens synchronously at start');
      const firstMtime = fs.statSync(filePath).mtimeMs;

      // No deadline — the waitFor default is this file's hang guard (270 s), and the
      // wait ends on the state the assertion below reads (the mtime advanced).
      await waitFor(() => fs.statSync(filePath).mtimeMs > firstMtime, {
        intervalMs: 25,
        label: 'heartbeat mtime advances on interval tick',
      });
      const secondMtime = fs.statSync(filePath).mtimeMs;
      assert.ok(secondMtime > firstMtime, 'mtime must advance on subsequent interval ticks');

      const ageMs = await readLivenessHeartbeatAgeMs(filePath);
      assert.ok(ageMs < 300, `expected a recently-touched file, got age ${ageMs}ms`);
    } finally {
      stop();
    }
  });

  it('warns once per process when the heartbeat touch fails, not on every subsequent failure', () => {
    // 'blocker' is a plain file, so mkdirSync(dirname, {recursive:true}) for
    // any path underneath it must fail with ENOTDIR.
    const blockerFile = path.join(tmpDir, 'blocker-warn-once');
    fs.writeFileSync(blockerFile, 'not a directory');
    const filePath = path.join(blockerFile, 'nested', 'memda-heartbeat-warn-test');

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
    try {
      assert.equal(touchHeartbeat(filePath), false);
      assert.equal(touchHeartbeat(filePath), false);
      assert.equal(touchHeartbeat(filePath), false);
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(warnings.length, 1, 'a writer-side touch failure must warn exactly once per process, not on every failed touch');
    assert.match(warnings[0], /liveness heartbeat touch failed/);
    assert.ok(warnings[0].includes(filePath), 'the warning should name the failing path');
  });

  it('stop() clears the interval so the heartbeat file stops advancing', (t) => {
    // Absence check (no real timers rule): prove clearInterval() actually
    // dropped the callback by driving mock timers past several would-be tick
    // periods, rather than waiting on the real clock to (not) observe a change.
    t.mock.timers.enable({ apis: ['setInterval'] });
    const filePath = path.join(tmpDir, 'memda-heartbeat-stop-test');
    const stop = startLivenessHeartbeat({ intervalMs: 100, filePath });
    stop();
    const mtimeAfterStop = fs.statSync(filePath).mtimeMs;

    t.mock.timers.tick(350);
    const mtimeLater = fs.statSync(filePath).mtimeMs;
    assert.equal(mtimeLater, mtimeAfterStop, 'a stopped heartbeat must not keep touching the file');
  });

  // agent.js's teardown sequence flips this at entry, before any
  // drain stage runs, so /healthz can report "going away" immediately.
  it('isShuttingDown() reports false until markShuttingDown() is called, then stays true', () => {
    assert.equal(isShuttingDown(), false);
    markShuttingDown();
    assert.equal(isShuttingDown(), true);
    // Idempotent — calling it again must not throw or toggle anything off.
    markShuttingDown();
    assert.equal(isShuttingDown(), true);
  });
});
