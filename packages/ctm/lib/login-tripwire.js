'use strict';

// The login tripwire. A sandboxed PTY is watched output-first; the moment a login
// screen or OAuth URL renders, the PTY's process group is killed and further input
// is dropped -- before anyone (or any harness) can type into the picker.
//
// Provenance for every pattern, from a probe that PTY-drove the real CLI:
//   claude-login-picker     the CLI renders "Select login method:" and a scripted Enter picks
//                           option 1, starting a real claude.ai OAuth.
//   claude-oauth-url        the same screen prints the sign-in URL.
//   claude-not-logged-in    the not-logged-in banner text.
//   github-device-login     a managed-host plugin wrapper's `_run_cli.py`
//                           url_patterns -- the wrapper's `gh auth login --web` URL shape.
//   codex-login-picker      strings /opt/homebrew/Caskroom/codex/0.163.0/bin/codex
//                           holds the literal "Sign in with Device Code" -- the
//                           picker's second label.
//   codex-browser-login     the same binary holds "Finish signing in via your browser", the banner
//                           the default (browser) flow prints while it waits.
//   codex-device-login      the same binary holds "Enter this one-time code" and the path fragment
//                           "/codex/device" (the full URL is composed at runtime); the device
//                           URL https://auth.openai.com/codex/device is cited in
//                           https://developers.openai.com/codex/cli/reference.
//
// NOT matched on purpose: the bare literal "Sign in with ChatGPT". The same 0.163.0 binary prints
// it in status lines such as "Sign in with ChatGPT to use /usage." and "Sign in with ChatGPT and
// retry", which are not a login screen -- matching them would kill an authenticated session. Only
// the picker's device-code label, the browser-flow banner and the device URL/code are matched.
//
// The window is a rolling tail of ANSI-stripped output so a pattern split across two
// chunks (or wrapped in colour codes) still matches. Correctness only needs
// >= longest pattern (~40 chars) after stripping; 4096 bounds memory per session.

const fs = require('node:fs');

// The guard truth (CTM_SANDBOX_CLI_GUARD) lives with the env builder both projects share.
const { sandboxGuardEnabled } = require('@memda/shared/sandbox-cli-env');
const { killTree } = require('@memda/shared/platform/process-tree.js');

const LOGIN_PATTERNS = Object.freeze([
  { id: 'claude-login-picker', re: /Select login method/ },
  { id: 'claude-oauth-url', re: /claude\.(?:com\/cai|ai)\/oauth/ },
  { id: 'claude-not-logged-in', re: /Not logged in\s*·\s*Please run \/login/ },
  { id: 'github-device-login', re: /github\.com\/login(?:\/device|\/oauth)/ },
  { id: 'codex-login-picker', re: /Sign in with Device Code/ },
  { id: 'codex-browser-login', re: /Finish signing in via your browser/ },
  { id: 'codex-device-login', re: /auth\.openai\.com\/codex\/device|Enter this one-time code/ },
]);

const WINDOW_CHARS = 4096;

// CSI (colour, cursor), OSC (title/hyperlink, BEL- or ST-terminated), any other
// 2-char ESC sequence, and carriage returns. Terminals wrap plain text in these,
// so they must not be able to break a pattern in half.
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const OTHER_ESC_RE = /\x1b[\s\S]/g;
const CARRIAGE_RETURN_RE = /\r/g;

const EXCERPT_PAD = 40;
const EXCERPT_MAX = 160;

function stripAnsi(chunk) {
  return String(chunk)
    .replace(OSC_RE, '')
    .replace(CSI_RE, '')
    .replace(OTHER_ESC_RE, '')
    .replace(CARRIAGE_RETURN_RE, '');
}

function excerptAround(text, index, length) {
  const start = Math.max(0, index - EXCERPT_PAD);
  const end = Math.min(text.length, index + length + EXCERPT_PAD);
  return text.slice(start, end).slice(0, EXCERPT_MAX);
}

/**
 * createLoginTripwire({ onTrip }) -> { feed(chunk): boolean, tripped: boolean, match: object|null }
 * feed() strips ANSI, appends to the rolling window, tests LOGIN_PATTERNS in order; on the
 * first match it sets tripped, calls onTrip({ id, excerpt }) once and returns true. After
 * tripping, feed() is a no-op that keeps returning true.
 */
function createLoginTripwire({ onTrip = () => {} } = {}) {
  let window = '';
  let tripped = false;
  let match = null;

  return {
    feed(chunk) {
      if (tripped) return true;
      window = `${window}${stripAnsi(chunk)}`.slice(-WINDOW_CHARS);
      for (const pattern of LOGIN_PATTERNS) {
        const found = pattern.re.exec(window);
        if (!found) continue;
        tripped = true;
        match = { id: pattern.id, excerpt: excerptAround(window, found.index, found[0].length) };
        onTrip(match);
        return true;
      }
      return false;
    },
    get tripped() {
      return tripped;
    },
    get match() {
      return match;
    },
  };
}

// The stop is the platform seam's tree kill -- POSIX signals the pty's whole process
// group (`-pid`) and falls back to the pid; win32 has no group signal at all and runs
// `taskkill /T /F`. The seam never throws, so a failure is reported from its result.
function killProcessGroup(proc, platform = process.platform) {
  const pid = Number(proc && proc.pid);
  if (!Number.isInteger(pid) || pid <= 0) return;
  killTree(pid, { signal: 'SIGKILL', platform }).then((result) => {
    // REPORT: ESRCH just means the group was already gone -- the tripwire's job is done either way.
    if (!result.ok && result.code !== 'ESRCH') {
      process.stderr.write(`[login-tripwire] tree kill failed (${result.code || 'unknown'})\n`);
    }
  }, () => { /* expected: the seam never rejects; nothing left to report if it ever does */ });
}

/**
 * attachToPty(proc, { onTrip }) -- wires proc.onData -> tripwire.feed. On the first trip the
 * pty's process group is SIGKILLed (fallback: proc.kill), proc.write is replaced with a no-op
 * so no later keystroke can reach a login screen, then onTrip({ id, excerpt, pid }) is called.
 * Returns the tripwire.
 */
function attachToPty(proc, { onTrip, platform = process.platform } = {}) {
  const tripwire = createLoginTripwire({
    onTrip: (record) => {
      killProcessGroup(proc, platform);
      proc.write = () => {};
      if (typeof onTrip === 'function') onTrip({ id: record.id, excerpt: record.excerpt, pid: proc.pid });
    },
  });
  proc.onData((data) => {
    tripwire.feed(data);
  });
  return tripwire;
}

/**
 * armSessionLoginTripwire({ proc, env, onBlocked }): arm the tripwire on a REAL
 * session-host PTY.
 *
 * Returns null (arms nothing on `proc`) unless `env` carries a non-empty
 * CTM_SANDBOX_TRIPWIRE_LOG *and* the sandbox guard is on (packages/shared/sandbox-cli-env.js). Only
 * buildSandboxCliEnv sets that variable, so a primary instance's sessions -- never sandboxed --
 * are never armed, and CTM_SANDBOX_CLI_GUARD=0 disarms this the same way it disarms the
 * shims.
 *
 * Otherwise attaches to the PTY (kill + write-no-op, see attachToPty) and, on the trip, appends
 * ONE JSON line { at, kind:'login-attempt-blocked', id, excerpt, pid } to that log before calling
 * onBlocked(record). The append is async on purpose: the pool multiplexes every session's PTY, so
 * a sync fs site here would stall every other hosted session; a failed append is REPORTED to
 * stderr, never thrown into the PTY data path. Returns the tripwire.
 */
function armSessionLoginTripwire({ proc, env, onBlocked } = {}) {
  const envObject = env && typeof env === 'object' ? env : {};
  const logPath = String(envObject.CTM_SANDBOX_TRIPWIRE_LOG || '');
  if (!logPath || !sandboxGuardEnabled(envObject)) return null;
  return attachToPty(proc, {
    onTrip: (record) => {
      const line = `${JSON.stringify({
        at: new Date().toISOString(),
        kind: 'login-attempt-blocked',
        id: record.id,
        excerpt: record.excerpt,
        pid: record.pid,
      })}\n`;
      fs.promises.appendFile(logPath, line, 'utf8').catch((error) => {
        // REPORT: the record is evidence, not control flow -- a missing/unwritable log must never
        // throw into the PTY data path (the PTY is already dead and the caller is being notified).
        process.stderr.write(`[login-tripwire] tripwire log append failed (${error?.code || error})\n`);
      });
      if (typeof onBlocked === 'function') onBlocked(record);
    },
  });
}

module.exports = {
  LOGIN_PATTERNS,
  WINDOW_CHARS,
  stripAnsi,
  createLoginTripwire,
  attachToPty,
  armSessionLoginTripwire,
};
