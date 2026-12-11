'use strict';

// The rendering-test run watchdog. Guards against a hung Playwright run: a run found
// still alive long after it should have exited, spinning a core and starving the CTM primary's
// event loop into off-CPU stalls.
//
// The load-bearing claim is that a WORKER thread keeps ticking through a wedged main thread. If
// that is wrong the watchdog is decorative, so it is tested against a real process whose main
// thread is in an infinite busy loop — not against a mock.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const WATCHDOG = path.join(__dirname, '..', 'tests', 'rendering', 'helpers', 'run-watchdog.js');
const PRELOAD = path.join(__dirname, '..', 'tests', 'rendering', 'helpers', 'release-run-preload.js');

function runScript(source, {
  timeoutMs = 20000, nodeArgs = [], scriptArgs = [], env = process.env, fixtureFiles = {},
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wd-'));
  const file = path.join(root, 'wedge.js');
  fs.writeFileSync(file, source);
  for (const [name, contents] of Object.entries(fixtureFiles)) fs.writeFileSync(path.join(root, name), contents);
  return new Promise((resolve) => {
    const fixture = { root, file };
    const resolvedNodeArgs = typeof nodeArgs === 'function' ? nodeArgs(fixture) : nodeArgs;
    const resolvedScriptArgs = typeof scriptArgs === 'function' ? scriptArgs(fixture) : scriptArgs;
    const resolvedEnv = typeof env === 'function' ? env(fixture) : env;
    let child;
    let out = '';
    let spawnError = null;
    let timedOut = false;
    let settled = false;
    let kill;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(kill);
      try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
      resolve({ code, signal, out, error: spawnError, timedOut });
    };
    try {
      child = spawn(process.execPath, [...resolvedNodeArgs, file, ...resolvedScriptArgs], {
        stdio: ['ignore', 'pipe', 'pipe'], env: resolvedEnv,
      });
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      kill = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
      child.once('error', (error) => { spawnError = error; });
      child.once('close', finish);
    } catch (error) {
      spawnError = error;
      finish(null, null);
    }
  });
}

describe('rendering run watchdog', () => {
  it('SIGKILLs a runner whose main thread is spinning (the timer it would need is dead)', async () => {
    const { code, signal, out } = await runScript(`
      const { Worker } = require('worker_threads');
      const w = new Worker(${JSON.stringify(WATCHDOG)}, {
        workerData: { __ctmRunWatchdog: true, deadlineMs: 1500, pid: process.pid },
      });
      w.unref();
      // A main-thread timer is what globalTimeout relies on. Prove it can never fire here.
      setTimeout(() => console.log('MAIN-TIMER-FIRED'), 300);
      console.log('SPINNING');
      for (;;) { Math.sqrt(Math.random()); }
    `);

    assert.equal(signal, 'SIGKILL', `expected SIGKILL, got code=${code} signal=${signal}\n${out}`);
    assert.match(out, /SPINNING/);
    // The crux: the graceful path was structurally unavailable, which is why this layer exists.
    assert.doesNotMatch(out, /MAIN-TIMER-FIRED/, 'main-thread timer fired — the wedge was not real');
    assert.match(out, /\[run-watchdog\]/, 'watchdog should say why it killed the run');
  });

  it('does not hold a healthy run open — a clean exit takes the watchdog with it', async () => {
    const started = Date.now();
    const { code, signal, out } = await runScript(`
      const { armRunWatchdog } = require(${JSON.stringify(WATCHDOG)});
      // A 20-minute ceiling: if the watchdog kept the process alive, this would hang far past it.
      armRunWatchdog(20 * 60000);
      console.log('CLEAN');
    `);
    const elapsed = Date.now() - started;

    assert.equal(code, 0, `expected clean exit, got code=${code} signal=${signal}\n${out}`);
    assert.equal(signal, null);
    assert.match(out, /CLEAN/);
    assert.ok(elapsed < 10000, `exited in ${elapsed}ms — the unref'd watchdog must not pin the run open`);
  });

  it('arming never throws, so a broken watchdog cannot fail the run it guards', () => {
    const { armRunWatchdog } = require('../tests/rendering/helpers/run-watchdog');
    for (const bad of [undefined, null, 0, -1, NaN, 'nonsense', {}]) {
      const w = armRunWatchdog(bad);
      assert.ok(w, `armRunWatchdog(${String(bad)}) must return a live Worker (bad ceilings clamp to the 60s floor, never null)`);
      assert.equal(typeof w.terminate, 'function', 'returned watchdog must be a real Worker exposing terminate()');
      assert.doesNotThrow(() => w.terminate(), 'disarming (terminate) must not throw');
    }
  });

  it('reuses one healthy watchdog worker without pinning a clean process', async () => {
    const { code, signal, out, error, timedOut } = await runScript(`
      const { ensureRunWatchdog } = require(${JSON.stringify(WATCHDOG)});
      const first = ensureRunWatchdog(20 * 60000);
      const second = ensureRunWatchdog(20 * 60000);
      if (!first || first !== second) process.exitCode = 2;
      console.log('SINGLETON');
    `);
    assert.equal(error, null, out);
    assert.equal(timedOut, false, out);
    assert.equal(code, 0, `expected clean singleton exit, got code=${code} signal=${signal}\n${out}`);
    assert.equal(signal, null);
    assert.match(out, /SINGLETON/);
  });

  it('preload arms before a matching CLI loads a spinning target config', async () => {
    const result = await runScript(`console.log('CLI-START'); require(process.argv[2]);`, {
      fixtureFiles: {
        'bootstrap.js': `
      const wt = require('worker_threads');
      const OriginalWorker = wt.Worker;
      wt.Worker = class ShortWatchdogWorker extends OriginalWorker {
        constructor(filename, options = {}) {
          super(filename, { ...options, workerData: { ...options.workerData, deadlineMs: 1500 } });
        }
      };
    `,
        'spinner.js': `
      console.log('CONFIG-SPINNING');
      setTimeout(() => console.log('CONFIG-MAIN-TIMER-FIRED'), 300);
      for (;;) { Math.sqrt(Math.random()); }
    `,
      },
      nodeArgs: ({ root }) => ['--require', path.join(root, 'bootstrap.js'), '--require', PRELOAD],
      scriptArgs: ({ root }) => [path.join(root, 'spinner.js')],
      env: ({ file }) => ({ ...process.env, CTM_BROWSER_RELEASE_CLI: file }),
    });
    assert.equal(result.timedOut, false, result.out);
    assert.equal(result.error, null, result.out);
    assert.equal(result.signal, 'SIGKILL', `preload must self-kill before config can wedge indefinitely: ${result.out}`);
    assert.match(result.out, /CLI-START/);
    assert.match(result.out, /CONFIG-SPINNING/);
    assert.doesNotMatch(result.out, /CONFIG-MAIN-TIMER-FIRED/);
    assert.match(result.out, /\[run-watchdog\]/);
  });

  it('preload refuses to arm a matching worker-thread role', async () => {
    const result = await runScript(`
      const { Worker } = require('worker_threads');
      new Worker(process.argv[2]).once('exit', (code) => {
        if (code !== 0) process.exitCode = code;
        console.log('MAIN-CLEAN');
      });
    `, {
      fixtureFiles: {
        'worker.js': `
          const watchdog = require(${JSON.stringify(WATCHDOG)});
          watchdog.ensureRunWatchdog = () => { throw new Error('WORKER-MUST-NOT-ARM'); };
          process.argv[1] = process.env.CTM_BROWSER_RELEASE_CLI;
          require(${JSON.stringify(PRELOAD)});
          process.stdout.write('WORKER-CLEAN\\n');
        `,
      },
      scriptArgs: ({ root }) => [path.join(root, 'worker.js')],
      env: ({ file }) => ({ ...process.env, CTM_BROWSER_RELEASE_CLI: file }),
    });
    assert.equal(result.timedOut, false, result.out);
    assert.equal(result.error, null, result.out);
    assert.equal(result.code, 0, result.out);
    assert.equal(result.signal, null);
    assert.match(result.out, /WORKER-CLEAN/);
    assert.match(result.out, /MAIN-CLEAN/);
    assert.doesNotMatch(result.out, /WORKER-MUST-NOT-ARM|\[run-watchdog\]/);
  });
});
