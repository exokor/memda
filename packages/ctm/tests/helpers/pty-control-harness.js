'use strict';

const fs = require('node:fs');
const path = require('node:path');
const pty = require('node-pty');
const { attachToPty } = require('../../lib/login-tripwire');

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;
const DEFAULT_SILENCE_MS = 3000;
const DEFAULT_TIMEOUT_MS = 30000;

function scrubProviderEnvironment(env = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^(CLAUDE|CTM_|CODEX_|OTEL_|ANTHROPIC_)/.test(key)) continue;
    clean[key] = value;
  }
  clean.TERM = 'xterm-256color';
  return clean;
}

function countOscMarkers(output, marker) {
  const pattern = new RegExp(`\\x1b\\]${marker};`, 'g');
  return (String(output || '').match(pattern) || []).length;
}

function commandAvailable(command) {
  if (!command) return false;
  if (command.includes(path.sep)) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  return String(process.env.PATH || '').split(path.delimiter).some((dir) => {
    try {
      fs.accessSync(path.join(dir, command), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function createPtyControlHarness({
  command,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  envOverrides = {},
  cols = DEFAULT_COLS,
  rows = DEFAULT_ROWS,
  silenceMs = DEFAULT_SILENCE_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  composerPattern = /(?:^|\n)[^\n]*[>›❯]\s*(?:\x1b\[[0-9;?]*[A-Za-z])*\s*$/m,
} = {}) {
  if (!commandAvailable(command)) {
    const reason = `CLI unavailable: ${command || '(missing)'}`;
    return {
      skipped: true,
      reason,
      close() {},
      async waitForSettle() { return { skipped: true, reason }; },
      async nudge() { return { skipped: true, reason }; },
    };
  }

  const startedAt = performance.now();
  let firstByteAt = 0;
  let lastByteAt = 0;
  let output = '';
  let closed = false;
  let settleTimer = null;
  let settleTimeout = null;
  let settleResolve = null;
  let settleReject = null;
  let activeNudge = null;
  let loginAttemptBlocked = null;
  const child = pty.spawn(command, args.map(String), {
    name: 'xterm-256color',
    cols,
    rows,
    cwd,
    env: { ...scrubProviderEnvironment(env), ...envOverrides },
  });
  // A harness-driven
  // PTY must never be able to sit on a provider login screen. On the first login pattern the
  // tripwire SIGKILLs the child's process group and drops further input; the trip is reported
  // through the SAME failure path a child exit uses (failChild), so a caller can never read a
  // "settled" result over a login screen.
  attachToPty(child, { onTrip: (record) => {
    loginAttemptBlocked = record;
    failChild(childFailureError(`PTY control blocked a login attempt (${record.id})`));
  } });

  function childFailureError(message) {
    const error = new Error(message);
    error.output = output;
    error.loginAttemptBlocked = loginAttemptBlocked;
    return error;
  }

  function failChild(error) {
    if (closed) return;
    if (settleTimer) clearTimeout(settleTimer);
    if (settleTimeout) clearTimeout(settleTimeout);
    if (settleReject) settleReject(error);
    settleResolve = null;
    settleReject = null;
    if (activeNudge) {
      activeNudge.reject(error);
      activeNudge = null;
    }
  }

  function summary() {
    return {
      skipped: false,
      loginAttemptBlocked,
      firstByteMs: firstByteAt ? firstByteAt - startedAt : -1,
      settledMs: (lastByteAt ? lastByteAt + silenceMs : performance.now()) - startedAt,
      outputBytes: Buffer.byteLength(output),
      hasComposerBox: composerPattern.test(output),
      osc133: countOscMarkers(output, 133),
      osc633: countOscMarkers(output, 633),
      output,
    };
  }

  function settleAfterSilence() {
    if (!settleResolve || !lastByteAt) return;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      const resolve = settleResolve;
      settleResolve = null;
      settleReject = null;
      resolve(summary());
    }, silenceMs);
  }

  child.onData((chunk) => {
    const at = performance.now();
    if (!firstByteAt) firstByteAt = at;
    lastByteAt = at;
    output += chunk;
    if (activeNudge && at >= activeNudge.startedAt) {
      activeNudge.bytes += Buffer.byteLength(chunk);
      activeNudge.firstResponseAt ||= at;
    }
    settleAfterSilence();
  });

  child.onExit(({ exitCode, signal }) => {
    failChild(childFailureError(`PTY control exited (code=${exitCode}, signal=${signal})`));
  });

  function close() {
    if (closed) return;
    closed = true;
    if (settleTimer) clearTimeout(settleTimer);
    if (settleTimeout) clearTimeout(settleTimeout);
    try { child.kill(); } catch {}
  }

  function waitForSettle() {
    if (settleResolve) return Promise.reject(new Error('settle wait already active'));
    return new Promise((resolve, reject) => {
      settleResolve = resolve;
      settleReject = reject;
      settleTimeout = setTimeout(() => {
        if (!settleResolve) return;
        settleResolve = null;
        settleReject = null;
        reject(new Error(`PTY control timed out after ${timeoutMs}ms without settling`));
      }, timeoutMs);
      const wrappedResolve = settleResolve;
      settleResolve = (value) => {
        clearTimeout(settleTimeout);
        settleTimeout = null;
        wrappedResolve(value);
      };
      settleAfterSilence();
    });
  }

  function nudge({
    cols: targetCols = Math.max(2, cols - 1),
    rows: targetRows = rows,
    restoreAfterMs = 50,
    responseWindowMs = 1000,
  } = {}) {
    if (activeNudge) return Promise.reject(new Error('nudge already active'));
    return new Promise((resolve, reject) => {
      const started = performance.now();
      const observation = {
        startedAt: started,
        firstResponseAt: 0,
        bytes: 0,
        reject,
      };
      activeNudge = observation;
      try { child.resize(targetCols, targetRows); }
      catch (error) {
        activeNudge = null;
        reject(error);
        return;
      }
      const restore = setTimeout(() => {
        try { child.resize(cols, rows); } catch {}
      }, Math.max(0, Number(restoreAfterMs) || 0));
      const finish = setTimeout(() => {
        clearTimeout(restore);
        if (activeNudge === observation) activeNudge = null;
        resolve({
          bytes: observation.bytes,
          firstResponseMs: observation.firstResponseAt
            ? observation.firstResponseAt - observation.startedAt
            : -1,
        });
      }, Math.max(1, Number(responseWindowMs) || 1000));
      if (typeof finish.unref === 'function') finish.unref();
    });
  }

  return { skipped: false, child, close, nudge, waitForSettle };
}

function runPtyControl({
  command,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  cols = DEFAULT_COLS,
  rows = DEFAULT_ROWS,
  silenceMs = DEFAULT_SILENCE_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  composerPattern = /(?:^|\n)[^\n]*[>›❯]\s*(?:\x1b\[[0-9;?]*[A-Za-z])*\s*$/m,
} = {}) {
  if (!commandAvailable(command)) {
    return Promise.resolve({ skipped: true, reason: `CLI unavailable: ${command || '(missing)'}` });
  }

  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    let firstByteAt = 0;
    let lastByteAt = 0;
    let output = '';
    let settledTimer = null;
    let finished = false;
    let loginAttemptBlocked = null;
    const child = pty.spawn(command, args.map(String), {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: scrubProviderEnvironment(env),
    });

    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeoutTimer);
      if (settledTimer) clearTimeout(settledTimer);
      try { child.kill(); } catch {}
      if (error) {
        error.loginAttemptBlocked = loginAttemptBlocked;
        reject(error);
        return;
      }
      const settledAt = lastByteAt + silenceMs;
      resolve({
        skipped: false,
        loginAttemptBlocked,
        firstByteMs: firstByteAt ? firstByteAt - startedAt : -1,
        settledMs: settledAt - startedAt,
        outputBytes: Buffer.byteLength(output),
        hasComposerBox: composerPattern.test(output),
        osc133: countOscMarkers(output, 133),
        osc633: countOscMarkers(output, 633),
        output,
      });
    };

    const timeoutTimer = setTimeout(() => {
      finish(new Error(`PTY control timed out after ${timeoutMs}ms without settling`));
    }, timeoutMs);

    // Same tripwire as createPtyControlHarness. A login rendering here ends
    // the run immediately through finish() -- the settle window would otherwise resolve a
    // "settled" result over the picker, and the exit path above does not finish once output
    // has been seen.
    attachToPty(child, { onTrip: (record) => {
      loginAttemptBlocked = record;
      finish(new Error(`PTY control blocked a login attempt (${record.id})`));
    } });

    child.onData((chunk) => {
      const at = performance.now();
      if (!firstByteAt) firstByteAt = at;
      lastByteAt = at;
      output += chunk;
      if (settledTimer) clearTimeout(settledTimer);
      settledTimer = setTimeout(() => finish(), silenceMs);
    });
    child.onExit(({ exitCode, signal }) => {
      if (!output) finish(new Error(`PTY control exited before output (code=${exitCode}, signal=${signal})`));
    });
  });
}

module.exports = {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  DEFAULT_SILENCE_MS,
  commandAvailable,
  countOscMarkers,
  createPtyControlHarness,
  runPtyControl,
  scrubProviderEnvironment,
};
