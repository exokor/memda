'use strict';

// Memda main-thread wedge capture.
//
// When Memda's daemon main thread stops responding, this module -- driven from the event-loop
// watchdog WORKER thread -- records what the main thread was doing: the JS stack via an inspector
// pause of the main thread, plus Linux /proc evidence. Everything is written from the worker
// so the record survives the supervisor's SIGKILL when the main thread never recovers.
//
// Why no console: a worker thread's console output is relayed THROUGH the main thread, which is
// the frozen thread here. The record must be written with fs.appendFileSync (the JSONL line) and
// fs.writeSync(2, ...) (the supervisor-routed stderr line) only. This module therefore makes no
// console calls at all.
//
// This module never throws and never rejects: every entry point is total, and a failure anywhere
// resolves to a record with `stack:null` and a descriptive `stack_status`.

const fs = require('node:fs');
const nodePath = require('node:path');
const { readMainThreadEvidence } = require('@memda/shared/platform/main-thread-evidence');

const MAX_FRAMES = 24;
const MAX_LINE_BYTES = 8192;
const DEFAULT_CAPTURE_MS = 10000;
const DEFAULT_STACK_TIMEOUT_MS = 5000;
const CAPTURE_MS_MIN = 1000;
const CAPTURE_MS_MAX = 60000;
const STACK_TIMEOUT_MS_MIN = 500;
const STACK_TIMEOUT_MS_MAX = 20000;
const HOURLY_CAP = 6;

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function errText(error) {
  return String((error && error.message) || error || 'error').slice(0, 200);
}

function isoTime(value) {
  const n = Number(value);
  const ms = Number.isFinite(n) && n > 0 ? n : Date.now();
  return new Date(ms).toISOString();
}

// Config straight from an env object. Default ON -- off only when the value is exactly
// '0'. The two numbers are clamped; unknown/garbage values fall back to the default. Reads through
// the passed `env` object (never a literal `process.env.NAME`), so it stays inside the flag-read
// seam.
function wedgeCaptureConfig(env = process.env) {
  const source = env || {};
  return {
    enabled: source.MEMDA_WEDGE_CAPTURE !== '0',
    captureMs: clampNumber(source.MEMDA_WEDGE_CAPTURE_MS, CAPTURE_MS_MIN, CAPTURE_MS_MAX, DEFAULT_CAPTURE_MS),
    stackTimeoutMs: clampNumber(
      source.MEMDA_WEDGE_STACK_TIMEOUT_MS,
      STACK_TIMEOUT_MS_MIN,
      STACK_TIMEOUT_MS_MAX,
      DEFAULT_STACK_TIMEOUT_MS,
    ),
  };
}

// A frame's `file` is repo-relative when it is inside the repo, else the basename.
function frameFile(rawUrl, repoRoot) {
  let file = String(rawUrl || '');
  if (!file) return '';
  if (file.startsWith('file://')) {
    try {
      file = require('node:url').fileURLToPath(file);
    } catch {
      /* expected: a non-file / malformed url (node internals, evalmachine) is kept as its raw string and reduced to a basename below */
    }
  }
  const root = String(repoRoot || '');
  if (root && (file === root || file.startsWith(`${root}/`) || file.startsWith(`${root}${nodePath.sep}`))) {
    const relative = file.slice(root.length).replace(/^[/\\]/, '');
    if (relative) return relative;
  }
  const slash = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  return slash >= 0 ? file.slice(slash + 1) : file;
}

// Pause the main thread through its inspector and take the JS call frames.
// Resolves within timeoutMs (+ a small teardown grace) and NEVER rejects. The session is
// disconnected on every path -- resume first when we actually paused, so the main thread is not
// left paused. `inspector` is injectable for tests.
function captureMainStack({ inspector, timeoutMs = DEFAULT_STACK_TIMEOUT_MS, repoRoot = '', maxFrames = MAX_FRAMES } = {}) {
  return new Promise((resolve) => {
    let inspectorImpl = inspector;
    if (!inspectorImpl) {
      try {
        inspectorImpl = require('node:inspector');
      } catch (error) {
        resolve({ stack: null, stack_status: 'unavailable', error: errText(error) });
        return;
      }
    }
    let session;
    try {
      session = new inspectorImpl.Session();
      session.connectToMainThread();
    } catch (error) {
      resolve({ stack: null, stack_status: 'unavailable', error: errText(error) });
      return;
    }

    // A paused frame's own `url` is EMPTY on this Node (verified: a plain busy-loop
    // frame records `file:""`), so the script's URL is taken from the `Debugger.scriptParsed`
    // events that `Debugger.enable` emits for every already-parsed script, keyed by the frame's
    // `location.scriptId`. The capture therefore stores a path (repo-relative) for new records.
    const scriptUrls = new Map();
    session.on('Debugger.scriptParsed', (message) => {
      const params = message && message.params;
      if (params && params.scriptId !== undefined) scriptUrls.set(String(params.scriptId), params.url || '');
    });

    let settled = false;
    let disconnected = false;
    let teardownTimer = null;
    function disconnect() {
      if (disconnected) return;
      disconnected = true;
      if (teardownTimer) clearTimeout(teardownTimer);
      try {
        session.disconnect();
      } catch {
        /* expected: the session is torn down at most once across the paused / timeout / error paths */
      }
    }
    function settle(result, resume) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Resolve promptly: createWedgeCapture must never hang on a stuck inspector.
      resolve(result);
      if (!resume) {
        disconnect();
        return;
      }
      // Resume before disconnecting so the main thread is never left paused. The fallback timer
      // guarantees a disconnect even if the resume/disable replies never arrive, and the resume
      // command is already queued by then, so main still un-pauses.
      teardownTimer = setTimeout(disconnect, 300);
      teardownTimer.unref?.();
      try {
        session.post('Debugger.resume', () => {
          try {
            session.post('Debugger.disable', disconnect);
          } catch {
            /* expected: the session may be mid-teardown; the fallback timer still disconnects it */
            disconnect();
          }
        });
      } catch {
        /* expected: posting resume on a session the main thread already tore down -- the fallback timer still disconnects it */
        disconnect();
      }
    }

    const timer = setTimeout(() => settle({ stack: null, stack_status: 'no_js_interrupt' }, false), clampNumber(timeoutMs, 1, 120000, DEFAULT_STACK_TIMEOUT_MS));

    session.on('Debugger.paused', (message) => {
      if (settled) return;
      const callFrames = (message && message.params && message.params.callFrames) || [];
      const frames = callFrames.slice(0, Math.max(0, Number(maxFrames) || MAX_FRAMES)).map((frame) => {
        const location = (frame && frame.location) || {};
        const scriptId = location.scriptId !== undefined ? String(location.scriptId) : '';
        const rawUrl = (frame && frame.url) || (scriptId ? scriptUrls.get(scriptId) : '') || '';
        return {
          fn: String((frame && frame.functionName) || '(anonymous)'),
          file: frameFile(rawUrl, repoRoot),
          line: Number(location.lineNumber || 0) + 1,
          col: Number(location.columnNumber || 0) + 1,
        };
      });
      settle({ stack: frames, stack_status: frames.length ? 'captured' : 'no_js_interrupt' }, true);
    });

    try {
      session.post('Debugger.enable', () => {
        if (settled) return;
        try {
          session.post('Debugger.pause', () => {});
        } catch {
          /* expected: the session may have been disconnected by the timeout between enable's reply and this post */
        }
      });
    } catch (error) {
      settle({ stack: null, stack_status: 'error', error: errText(error) }, false);
    }
  });
}

// One JSONL record. Frames carry only { fn, file, line, col }; the serialized line is
// trimmed to at most 8192 bytes by dropping frames from the END.
function buildWedgeRecord({ pid, detectedAt, latenessMs, lastHeartbeatAt, sequence, linux, stackResult, captureMs } = {}) {
  const rawFrames = stackResult && Array.isArray(stackResult.stack) ? stackResult.stack : null;
  const record = {
    schema: 1,
    role: 'memda-daemon',
    pid: Number(pid) || 0,
    detected_at: isoTime(detectedAt),
    lateness_ms: Math.max(0, Math.round(Number(latenessMs) || 0)),
    last_heartbeat_at: isoTime(lastHeartbeatAt),
    sequence: Number(sequence) || 0,
    linux: linux || null,
    stack: rawFrames
      ? rawFrames.slice(0, MAX_FRAMES).map((frame) => ({
        fn: String((frame && frame.fn) || '(anonymous)').slice(0, 200),
        file: String((frame && frame.file) || '').slice(0, 300),
        line: Number.isFinite(Number(frame && frame.line)) ? Number(frame.line) : 0,
        col: Number.isFinite(Number(frame && frame.col)) ? Number(frame.col) : 0,
      }))
      : null,
    stack_status: String((stackResult && stackResult.stack_status) || 'unavailable'),
    capture_ms: Math.max(0, Math.round(Number(captureMs) || 0)),
  };
  if (stackResult && stackResult.error) record.stack_error = String(stackResult.error).slice(0, 200);
  while (Array.isArray(record.stack) && record.stack.length
    && Buffer.byteLength(JSON.stringify(record), 'utf8') > MAX_LINE_BYTES) {
    record.stack = record.stack.slice(0, -1);
  }
  return record;
}

// Write the record from the worker. Each write sits in its own try/catch -- neither may
// throw into the watchdog interval. `fsImpl` is injectable for tests.
function writeWedgeRecord(record, { logPath, fsImpl = fs } = {}) {
  try {
    if (logPath) fsImpl.appendFileSync(logPath, `${JSON.stringify(record)}\n`);
  } catch {
    /* expected: the wedge JSONL write is best-effort -- a missing directory or a full disk must not throw into the worker */
  }
  try {
    const frames = record && Array.isArray(record.stack) ? record.stack : [];
    const top = frames.length ? `${frames[0].fn}@${frames[0].file}:${frames[0].line}` : 'none';
    const rest = frames.slice(1).map((frame) => `${frame.fn}@${frame.file}:${frame.line}`).join(' | ');
    const line = `[memda] main thread wedged ${record && record.lateness_ms}ms; `
      + `stack_status=${record && record.stack_status}; top=${top}${rest ? ` | ${rest}` : ''} `
      + `(record ${logPath || 'none'})\n`;
    fsImpl.writeSync(2, line);
  } catch {
    /* expected: the stderr line is best-effort -- fd 2 may be closed or redirected in this process */
  }
}

// The capture controller. onTick latches ONE capture per wedge episode
// (an episode ends at the next heartbeat), rate-limited to maxPerHour records; onHeartbeat clears
// the episode latch. Everything is injectable for tests, and no path throws or rejects.
function createWedgeCapture({
  config,
  pid,
  logPath = null,
  repoRoot = '',
  now = Date.now,
  capture = captureMainStack,
  evidence = readMainThreadEvidence,
  write = writeWedgeRecord,
  maxPerHour = HOURLY_CAP,
} = {}) {
  const cfg = config || { enabled: true, captureMs: DEFAULT_CAPTURE_MS, stackTimeoutMs: DEFAULT_STACK_TIMEOUT_MS };
  const cap = Math.max(1, Number(maxPerHour) || HOURLY_CAP);
  let capturedThisEpisode = false;
  let inFlight = false;
  let windowStart = 0;
  let countInWindow = 0;

  function underHourlyCap(at) {
    if (!windowStart || at - windowStart >= 3_600_000) {
      windowStart = at;
      countInWindow = 0;
    }
    return countInWindow < cap;
  }

  async function runCapture(at, latenessMs, lastHeartbeatAt, sequence) {
    try {
      let linux = null;
      try {
        linux = evidence(pid) || null;
      } catch {
        /* expected: the /proc evidence read is best-effort and must never throw into the worker */
      }
      const startedAt = now();
      let stackResult;
      try {
        stackResult = await capture({ timeoutMs: cfg.stackTimeoutMs, repoRoot });
      } catch (error) {
        /* expected: capture() is contractually never-rejecting; a broken injection point must not surface here */
        stackResult = { stack: null, stack_status: 'error', error: errText(error) };
      }
      const record = buildWedgeRecord({
        pid,
        detectedAt: at,
        latenessMs,
        lastHeartbeatAt,
        sequence,
        linux,
        stackResult,
        captureMs: Math.max(0, now() - startedAt),
      });
      write(record, { logPath });
    } catch {
      /* expected: the whole capture path is best-effort -- a failure here must not kill the watchdog interval */
    } finally {
      inFlight = false;
    }
  }

  function onTick(latenessMs, lastHeartbeatAt, sequence) {
    if (!cfg.enabled) return;
    if (capturedThisEpisode || inFlight) return;
    if (!(Number(latenessMs) >= cfg.captureMs)) return;
    const at = now();
    if (!underHourlyCap(at)) return;
    capturedThisEpisode = true;
    inFlight = true;
    countInWindow += 1;
    runCapture(at, latenessMs, lastHeartbeatAt, sequence);
  }

  function onHeartbeat() {
    capturedThisEpisode = false;
  }

  return { onTick, onHeartbeat };
}

module.exports = {
  wedgeCaptureConfig,
  captureMainStack,
  buildWedgeRecord,
  writeWedgeRecord,
  createWedgeCapture,
  frameFile,
};
