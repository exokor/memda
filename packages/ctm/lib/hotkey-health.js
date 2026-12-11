'use strict';

// The truthful hotkey
// health verdict, plus the readers that gather its facts.
//
// Why: `handleHotkeyStatus` used to answer `running` and `registered` with substring tests over
// `launchctl list` output and the tail of the daemon log. Both stay true after the daemon dies
// (`registered` never goes false once the line was written), and nothing ever read the daemon's own
// `Request error:` line — so every broken state looked healthy from the page.
//
// `deriveHotkeyHealth` is PURE: it takes the facts and applies the precedence. The readers below
// it are the only I/O — all async (main-thread-lint: no sync fs in new server code), all read-only.

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
// The platform seam owns the per-user id read (native-windows-support seam column):
// `currentUserKey` is the uid on POSIX and the SID on win32, so reading the raw process id here would
// be a new unledgered platform-seam site. `launchctl`'s `gui/<id>` only ever runs on darwin.
const { currentUserKey } = require('@memda/shared/platform/secure-fs.js');
// The brokered launcher (bin/main-thread-lint.js's sanctioned path): a raw node:child_process execFile
// here is a new unledgered process-launch site, and the single read-only probe below has no business
// owning a native spawn.
const { execFile } = require('./process-launch');

// The exact page text, one sentence per broken state. Placeholders are filled from `detail`.
const HOTKEY_HEALTH_MESSAGES = {
  ok: 'The screenshot hotkey is ready. Press Cmd+Shift+S anywhere to take a screenshot.',
  unsupported: 'The screenshot hotkey is only available on macOS.',
  not_installed: "The screenshot hotkey isn't installed. Install it from Settings → Integrations.",
  not_running: "The screenshot hotkey helper isn't running, so Cmd+Shift+S does nothing. Restart it from Settings → Integrations.",
  not_registered: "The screenshot hotkey helper is running but macOS didn't give it Cmd+Shift+S. Another app may own that shortcut.",
  wrong_port: 'The screenshot hotkey sends to port {daemonPort}, but this CTM is on {serverPort}. Reinstall it from Settings → Integrations.',
  permission_denied: "CTM can't take screenshots: Screen Recording is off for {responsibleName}. Turn it on in System Settings → Privacy & Security → Screen Recording.",
  unreachable: "The screenshot hotkey couldn't reach CTM at {lastErrorAt} ({lastError}). Press Cmd+Shift+S to try again.",
  capture_failed: 'The screenshot hotkey reached CTM at {lastErrorAt}, but CTM answered HTTP {httpStatus}.',
};

// Precedence, first match wins. `capture_failed` sits right after `unreachable`: if the
// daemon's LAST request neither reached nor was accepted by CTM, the reach failure is the more
// specific truth; otherwise the HTTP refusal is.
const HOTKEY_HEALTH_PRECEDENCE = [
  'unsupported',
  'not_installed',
  'not_running',
  'not_registered',
  'wrong_port',
  'permission_denied',
  'unreachable',
  'capture_failed',
  'ok',
];

// The log lines the daemon (bin/ctm-hotkey.swift) writes. Kept here so the reader and the derivation
// can never disagree about the spelling. `serverError` is the non-2xx answer the daemon logs at
// ctm-hotkey.swift:45 ("[ctm-hotkey] Server returned HTTP <n>"); before it matched no token and
// a CTM that refused every capture read `ok`.
const HOTKEY_LOG = {
  start: 'Starting global hotkey daemon',
  registered: 'Global hotkey registered',
  triggered: 'Screenshot triggered',
  requestError: 'Request error:',
  serverError: 'Server returned HTTP',
};
const HOTKEY_LOG_TAIL_BYTES = 64 * 1024; // At most the last 64 KB

function formatHotkeyHealthMessage(state, detail = {}) {
  const template = HOTKEY_HEALTH_MESSAGES[state] || HOTKEY_HEALTH_MESSAGES.ok;
  return template.replace(/\{(\w+)\}/g, (match, key) => {
    const value = detail[key];
    return value == null || value === '' ? match : String(value);
  });
}

// The daemon's log lines carry no timestamp, so `lastErrorAt` is only knowable from the log file's
// mtime (passed as `logMtimeMs`). Absent both, the message keeps the placeholder rather than invent a time.
function _formatLastErrorAt(logMtimeMs) {
  if (!Number.isFinite(logMtimeMs)) return null;
  return new Date(logMtimeMs).toLocaleString();
}

// Is this daemon "registered"? True once, and only after, the LAST start line — a rotation or a
// restart re-writes the line, so the answer tracks the current process, not the log's history.
function _logSinceLastStart(logSinceStart) {
  const text = String(logSinceStart || '');
  const at = text.lastIndexOf(HOTKEY_LOG.start);
  return at >= 0 ? text.slice(at) : text;
}

// The LAST request line in the since-start window decides the failure state: a `Request error:` or a
// `Server returned HTTP <n>` with no later `Screenshot triggered` means the daemon's most recent fire
// did not succeed.
function _lastRequestLine(segment) {
  const lines = String(segment || '').split('\n');
  let lastRequestLine = null;
  for (const line of lines) {
    if (line.includes(HOTKEY_LOG.requestError) || line.includes(HOTKEY_LOG.triggered) || line.includes(HOTKEY_LOG.serverError)) {
      lastRequestLine = line;
    }
  }
  return lastRequestLine;
}

// Classify that line: a reach failure (`Request error: <text>`) or an HTTP refusal
// (`Server returned HTTP <n>`). A `Screenshot triggered` line (or no line at all) is success.
function _requestFailure(line) {
  const text = String(line || '');
  if (text.includes(HOTKEY_LOG.requestError)) {
    const at = text.indexOf(HOTKEY_LOG.requestError);
    return { error: text.slice(at + HOTKEY_LOG.requestError.length).trim() || 'unknown error', httpStatus: null };
  }
  if (text.includes(HOTKEY_LOG.serverError)) {
    const match = /(\d{3})\s*$/.exec(text.trim());
    return { error: null, httpStatus: match ? match[1] : 'unknown' };
  }
  return { error: null, httpStatus: null };
}

/**
 * The pure verdict. Every input is a fact gathered by the readers below (or by a test).
 * `platform` defaults to the host so a caller that only has the facts can still ask.
 */
function deriveHotkeyHealth({
  platform = process.platform,
  binaryExists = false,
  plistExists = false,
  pid = null,
  logSinceStart = '',
  daemonPort = null,
  serverPort = null,
  permissionVerdict = null,
  responsibleName = null,
  logMtimeMs = null,
  serverStartedAtMs = null,
} = {}) {
  const segment = _logSinceLastStart(logSinceStart);
  const failure = _requestFailure(_lastRequestLine(segment));
  // The daemon outlives a CTM restart, so a request error whose log line predates THIS CTM's
  // start is a restart artifact, not a live fault — ignore it (both its reach failure and its HTTP
  // status). The daemon's log carries no per-line time, so the log file's mtime is the probe.
  const stale = Number.isFinite(serverStartedAtMs) && Number.isFinite(logMtimeMs) && logMtimeMs < serverStartedAtMs;
  const lastError = stale ? null : failure.error;
  const httpStatus = stale ? null : failure.httpStatus;
  const failed = lastError != null || httpStatus != null;
  const detail = {
    pid: Number.isFinite(pid) ? pid : null,
    daemonPort: daemonPort == null ? null : String(daemonPort),
    serverPort: serverPort == null ? null : String(serverPort),
    lastError,
    lastErrorAt: failed ? _formatLastErrorAt(logMtimeMs) : null,
    httpStatus,
  };
  const facts = {
    unsupported: platform !== 'darwin',
    // A loaded launchd job keeps running when its plist file is removed, so a missing plist is NOT
    // by itself "not installed". Gate the file half on the job actually running: only call it
    // not_installed when neither the plist exists nor a pid is alive. This keeps the
    // warning honest — the job still works today, and the boot self-heal restores the file.
    not_installed: !binaryExists || (!plistExists && !(Number(pid) > 0)),
    not_running: !Number.isFinite(pid),
    not_registered: !segment.includes(HOTKEY_LOG.registered),
    wrong_port: detail.daemonPort != null && detail.serverPort != null && detail.daemonPort !== detail.serverPort,
    permission_denied: permissionVerdict === 'denied',
    unreachable: lastError != null,
    capture_failed: httpStatus != null,
    ok: true,
  };
  const state = HOTKEY_HEALTH_PRECEDENCE.find((candidate) => facts[candidate]) || 'ok';
  if (state === 'permission_denied') detail.responsibleName = responsibleName || 'CTM';
  return { state, reason: formatHotkeyHealthMessage(state, detail), detail };
}

function _execFileText(cmd, args, options) {
  return new Promise((resolve) => {
    execFile(cmd, args, options, (err, stdout) => {
      if (err) resolve('');
      else resolve(String(stdout || ''));
    });
  });
}

/**
 * `launchctl print gui/$UID/com.ctm.hotkey` → the `pid = N` line, or null when the job is not
 * running. READ-ONLY verb: `launchctl print` never mutates the job (the mutating verbs are the ones
 * the repo's service-management rules forbid outright).
 */
async function readHotkeyDaemonPid({ uid, label = 'com.ctm.hotkey' } = {}) {
  if (process.platform !== 'darwin') return null;
  const ownerId = uid === undefined ? await currentUserKey() : uid;
  const out = await _execFileText('launchctl', ['print', `gui/${ownerId}/${label}`], { encoding: 'utf8' });
  const match = /^\s*pid\s*=\s*(\d+)\s*$/m.exec(out);
  return match ? Number(match[1]) : null;
}

/** The plist's `CTM_PORT` value (the port the daemon was installed to post to), or null. */
async function readHotkeyPlistPort(plistPath) {
  try {
    const text = await fsp.readFile(plistPath, 'utf8');
    const match = /<key>\s*CTM_PORT\s*<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
    return match ? match[1].trim() : null;
  } catch { /* expected: no plist yet (not installed) — the caller reports null, not an error */ return null; }
}

/**
 * `~/.local/log/ctm-hotkey.log` (or `logPath`), tailed to at most 64 KB. Returns the tail text plus
 * the file's mtime (the only trace of WHEN the last request line was written).
 */
async function readHotkeyLogTail({ logPath = path.join(os.homedir(), '.local', 'log', 'ctm-hotkey.log') } = {}) {
  let handle;
  try {
    handle = await fsp.open(logPath, 'r');
    const stat = await handle.stat();
    const length = Math.min(HOTKEY_LOG_TAIL_BYTES, Number(stat.size || 0));
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = length ? await handle.read(buffer, 0, length, stat.size - length) : { bytesRead: 0 };
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), mtimeMs: stat.mtimeMs, exists: true };
  } catch {
    // expected: the daemon has never run on this host — an absent log is a fact, not a failure
    return { text: '', mtimeMs: null, exists: false };
  } finally {
    if (handle) await handle.close();
  }
}

module.exports = {
  HOTKEY_HEALTH_MESSAGES,
  HOTKEY_HEALTH_PRECEDENCE,
  HOTKEY_LOG,
  HOTKEY_LOG_TAIL_BYTES,
  formatHotkeyHealthMessage,
  deriveHotkeyHealth,
  readHotkeyDaemonPid,
  readHotkeyPlistPort,
  readHotkeyLogTail,
};
