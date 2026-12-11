'use strict';

// The door's
// ONE local-browser seam, and the only place the server reaches a browser at all.
//
// LEAD DECISION: the door must NOT require lib/local-browser/*. Those modules are CLI-only (they do
// synchronous filesystem probes and parse multi-megabyte CDP frames), and on the CTM main thread that
// is the typing-freeze class the main-thread lint exists to prevent — they are registered in
// lib/main-thread-lint-exemptions.json's `cliOnlyModules.modules` for exactly that reason. So this
// module drives packages/ctm/bin/ctm-screenshot.js as an ASYNC child process instead:
//
//   capture: node bin/ctm-screenshot.js <url> --json --viewport <preset|WxH@dpr[,mobile]> [--full-page]
//             [--wait-for <s>] [--steps-json '<json>'] [--color-scheme light|dark]
//             [--session <id>] --deadline-ms 25000
//   status: node bin/ctm-screenshot.js --status --json
//
// The door NEVER passes `--out`: a caller-chosen absolute write path (through the MCP `out_path` arg)
// would let any session holding the door token overwrite any file the CTM user can write with PNG
// bytes. With no `--out` the CLI writes its default path under the CTM data dir
// (`<dataDir>/screenshots/<session>/…`), and the child's `CTM_DATA_DIR`/`MEMDA_DATA_DIR` is the
// runner's `env` escape hatch (tests point it at a temp dir so nothing lands under the real
// `~/.memda`). The CLI keeps `--out` for a shell user.
//
// The CLI prints exactly one JSON line on stdout (success exit 0, `ok:false` exit 3, usage error exit 2
// with plain stderr), so the contract here is: parse that line, read the PNG with fs.promises.readFile,
// and answer the same outcome shape the door already renders. `CTM_SCREENSHOT_NO_REPORT=1` is set
// because the DOOR reports needs itself — two reporters would double-notify.
//
// Everything is async (never a *Sync call, never a sync spawn): `lib/process-launch.js#execFile` is the
// repository's async execFile (brokered when the process called `startBroker()`, node's own otherwise),
// so this adds no main-thread launch site. Concurrency is capped at MAX_CONCURRENT children per process
// with a strict FIFO queue, so a looping agent cannot fork-bomb the machine.

const path = require('node:path');
const fs = require('node:fs');
const processLaunch = require('../process-launch');

/** The CLI, addressed absolutely: the child's cwd is not this process's cwd. */
const CLI_PATH = path.join(__dirname, '..', '..', 'bin', 'ctm-screenshot.js');
/** The CLI's own internal budget — it answers `capture_timeout` itself when hit. */
const CAPTURE_DEADLINE_MS = 25_000;
/** The door's outer kill: a CLI that ignores its own deadline dies here (SIGKILL) -> `capture_timeout`. */
const CAPTURE_KILL_MS = 30_000;
/** `--status` is a filesystem probe, not a capture; it never needs the capture budget. */
const STATUS_KILL_MS = 15_000;
/** At most this many captures in flight per process; the rest queue (FIFO). */
const MAX_CONCURRENT = 2;
/** One JSON line (or one usage block) is all this child ever prints; anything larger is a fault. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

let active = 0;
const waiting = [];

/**
 * Take one of the MAX_CONCURRENT slots. A released slot is HANDED to the next waiter (the counter does
 * not dip first), so the true in-flight count never exceeds the cap even for a moment.
 */
function acquireSlot() {
  if (active < MAX_CONCURRENT) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => { waiting.push(resolve); });
}

function releaseSlot() {
  const next = waiting.shift();
  if (next) {
    // The slot moves straight to the waiter: no decrement, no over-admission window.
    next();
    return;
  }
  active = Math.max(0, active - 1);
}

/** Tests only: forget the queue state so one test file cannot starve the next. */
function _resetForTests() {
  waiting.length = 0;
  active = 0;
}

/** The child environment: exactly this process's, plus the one flag the door must own. */
function childEnv(extra) {
  return { ...process.env, CTM_SCREENSHOT_NO_REPORT: '1', ...(extra || {}) };
}

/**
 * Run the CLI once, async, and never reject: resolves `{ error, stdout, stderr }` where `error` is the
 * execFile error (non-zero exit, signal, ENOENT) or null on a clean exit 0.
 */
function runChild(args, { env, killMs } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    try {
      processLaunch.execFile(
        process.execPath,
        args,
        {
          cwd: path.join(__dirname, '..', '..'),
          env: childEnv(env),
          maxBuffer: MAX_OUTPUT_BYTES,
          timeout: killMs,
          killSignal: 'SIGKILL',
          windowsHide: true,
        },
        (error, stdout, stderr) => done({
          error: error || null,
          stdout: String(stdout === undefined || stdout === null ? '' : stdout),
          stderr: String(stderr === undefined || stderr === null ? '' : stderr),
        }),
      );
    } catch (error) {
      // REPORT: a launcher that throws synchronously (a bad path, a closed broker) is answered as the
      // child's own failure — the door still answers the caller with a named code.
      done({ error, stdout: '', stderr: '' });
    }
  });
}

/** The CLI's contract is one JSON line; take the last non-empty line and parse it, or null. */
function parseJsonLine(stdout) {
  const lines = String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  try {
    const parsed = JSON.parse(lines[lines.length - 1]);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // expected: not a JSON line (a usage block, or an interpreter-level fault) — the caller maps it
    return null;
  }
}

function firstLine(text, limit = 400) {
  const line = String(text || '').split('\n').map((value) => value.trim()).filter(Boolean)[0] || '';
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

/** `viewport`: a named preset or `WxH[@dpr][,mobile]`; null when the caller's object is unusable. */
function viewportSpec(viewport) {
  if (viewport === undefined || viewport === null || viewport === '') return 'desktop';
  if (typeof viewport === 'string') return viewport;
  if (typeof viewport !== 'object') return null;
  const width = Number(viewport.width);
  const height = Number(viewport.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  let spec = `${width}x${height}`;
  if (viewport.deviceScaleFactor !== undefined && viewport.deviceScaleFactor !== null) {
    const dpr = Number(viewport.deviceScaleFactor);
    if (!Number.isFinite(dpr) || dpr <= 0) return null;
    spec += `@${dpr}`;
  }
  if (viewport.mobile === true) spec += ',mobile';
  return spec;
}

/** The CLI's argv for one capture (the camelCase seam -> CLI flags). */
function captureArgv(options) {
  const argv = [CLI_PATH, String(options.url)];
  const spec = viewportSpec(options.viewport);
  if (spec !== null) argv.push('--viewport', spec);
  if (options.fullPage) argv.push('--full-page');
  if (options.waitFor !== undefined && options.waitFor !== null && options.waitFor !== '') {
    argv.push('--wait-for', String(options.waitFor));
  }
  if (options.steps !== undefined && options.steps !== null) argv.push('--steps-json', JSON.stringify(options.steps));
  if (options.colorScheme) argv.push('--color-scheme', String(options.colorScheme));
  // No `--out`: the door never lets a caller choose the write path (see the header). The CLI writes
  // its default under the CTM data dir, which the child's CTM_DATA_DIR/MEMDA_DATA_DIR can redirect.
  if (options.sessionId) argv.push('--session', String(options.sessionId));
  argv.push('--deadline-ms', String(Number.isInteger(options.deadlineMs) && options.deadlineMs > 0 ? options.deadlineMs : CAPTURE_DEADLINE_MS));
  argv.push('--json');
  return argv;
}

function refutation(payload, fallbackCode, fallbackMessage) {
  const out = {
    ok: false,
    code: String((payload && payload.code) || fallbackCode),
    message: String((payload && payload.message) || fallbackMessage),
  };
  if (payload && payload.fix) out.fix = String(payload.fix);
  return out;
}

/**
 * Capture one page in a DISPOSABLE headless browser, through the CLI child. Always resolves — the
 * door renders either the inline image or the refusal.
 *
 * @param {object} options `{ url, viewport, fullPage, waitFor, steps, colorScheme, sessionId,
 *   deadlineMs, env }`; `env` is the test/override escape hatch merged over this process's env (a test
 *   points `CTM_DATA_DIR`/`MEMDA_DATA_DIR` at a temp dir). There is no `outPath`: the door never
 *   chooses the write path, so the CLI writes its default under the CTM data dir.
 * @returns {Promise<{ok:true, path, width, height, deviceScaleFactor, bytes, png:Buffer, browser:{path,source},
 *   sandbox} | {ok:false, code, message, fix?}>}
 */
async function runLocalCapture(options = {}) {
  const url = String(options.url === undefined || options.url === null ? '' : options.url).trim();
  if (!url) return { ok: false, code: 'capture_args_invalid', message: 'capture_page needs a url' };
  const spec = viewportSpec(options.viewport);
  if (spec === null) {
    return {
      ok: false,
      code: 'capture_args_invalid',
      message: 'viewport must be a preset (phone|tablet|desktop), a "WxH[@dpr][,mobile]" string, or { width, height, deviceScaleFactor?, mobile? }',
    };
  }

  const argv = captureArgv({ ...options, url });
  await acquireSlot();
  let outcome;
  try {
    outcome = await runChild(argv, { env: options.env, killMs: CAPTURE_KILL_MS });
  } finally {
    releaseSlot();
  }

  const { error, stdout, stderr } = outcome;
  const payload = parseJsonLine(stdout);
  if (!error) {
    if (!payload || payload.ok !== true) {
      return refutation(payload, 'capture_failed', `the screenshot CLI printed no success line${firstLine(stdout) ? `: ${firstLine(stdout)}` : ''}`);
    }
    let png;
    try {
      png = await fs.promises.readFile(payload.path);
    } catch (readError) {
      // REPORT via capture_failed: a success line whose file is unreadable is still answerable.
      return {
        ok: false,
        code: 'capture_failed',
        message: `the capture reported ${payload.path} but it could not be read: ${readError && readError.message ? readError.message : readError}`,
      };
    }
    const browser = payload.browser && typeof payload.browser === 'object' ? payload.browser : {};
    return {
      ok: true,
      path: String(payload.path),
      width: Number(payload.width),
      height: Number(payload.height),
      deviceScaleFactor: Number(payload.deviceScaleFactor),
      bytes: Number.isFinite(Number(payload.bytes)) ? Number(payload.bytes) : png.length,
      png,
      browser: { path: String(browser.path || ''), source: String(browser.source || '') },
      sandbox: payload.sandbox !== false,
    };
  }

  // A kill is the door's own outer deadline: the CLI did not answer in CAPTURE_KILL_MS.
  if (error.killed === true || error.signal === 'SIGKILL' || error.code === 'ETIMEDOUT') {
    return {
      ok: false,
      code: 'capture_timeout',
      message: `the capture did not finish within ${CAPTURE_KILL_MS / 1000} s and was killed`,
    };
  }
  // A refused capture always carries the CLI's JSON line, whatever its exit code.
  if (payload && payload.ok === false) return refutation(payload, 'capture_failed', 'the capture was refused');
  // Exit 2 is the usage error: plain text on stderr is the whole answer.
  if (error.code === 2) {
    return {
      ok: false,
      code: 'capture_args_invalid',
      message: firstLine(stderr) || 'the screenshot CLI rejected the arguments',
    };
  }
  return {
    ok: false,
    code: 'capture_failed',
    message: firstLine(stderr) || firstLine(stdout) || `the screenshot CLI exited ${error.code === null || error.code === undefined ? 'on a signal' : error.code}`,
  };
}

/**
 * Resolve this machine's local browser through the CLI's `--status`. Never throws; a child
 * that cannot run is reported with its own code so `browser_status` still prints one honest line.
 *
 * @returns {Promise<{ok:true, path, source, sandbox?} | {ok:false, code, message, fix?}>}
 */
async function runLocalStatus(options = {}) {
  const { error, stdout, stderr } = await runChild([CLI_PATH, '--status', '--json'], {
    env: options.env,
    killMs: STATUS_KILL_MS,
  });
  const payload = parseJsonLine(stdout);
  if (payload && payload.ok === true) {
    return { ok: true, path: String(payload.path), source: String(payload.source), sandbox: payload.sandbox !== false };
  }
  if (payload && payload.ok === false) return refutation(payload, 'local_browser_missing', 'no Chromium-family browser found');
  const detail = firstLine(stderr) || firstLine(stdout) || (error && error.message) || '';
  return {
    ok: false,
    code: 'local_browser_status_failed',
    message: `the screenshot CLI could not resolve a browser${detail ? `: ${detail}` : ''}`,
  };
}

module.exports = {
  runLocalCapture,
  runLocalStatus,
  viewportSpec,
  captureArgv,
  CLI_PATH,
  CAPTURE_DEADLINE_MS,
  CAPTURE_KILL_MS,
  STATUS_KILL_MS,
  MAX_CONCURRENT,
  _resetForTests,
};
