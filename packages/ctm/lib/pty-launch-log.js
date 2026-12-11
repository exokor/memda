'use strict';

// The pool's spawn-site launch line (the pool never logged `msg.cmd`
// and its args, so node-pty's win32 re-escaping of `"` had to be diagnosed from a repro). ONE line per
// spawn names the resolved binary, the argument vector — or, on win32, the single command-line string
// ConPTY actually receives — and the cwd, which is what a mis-quoted launch needs.
//
// The line is written through the caller's logger with the child's own short tag (`[pty-launch]`); the
// session-host manager adds `[session-host-pool]` while it forwards this child's stdout, the same way
// it forwards `[mirror-feed-debug]`/`[handoff]`, so the child never repeats that prefix.
//
// Two things never reach the line. The environment object is not printed at all — a child env carries
// minted proxy tokens, and no caller needs them here. Credential ARGUMENTS are printed as
// `<redacted>`: an `--api-key <value>` pair, a `--api-key=<value>` token, and any bearer-shaped value
// (lib/redact-secrets.js), so a launch line can be pasted into a report.
const { win32PtyCommandLine } = require('@memda/shared/platform/shell.js');
const { redactSecrets } = require('./redact-secrets');

// A pasted launch line stays readable and bounded; approval-hook.js captures a command the same way.
const MAX_LINE_CHARS = 2000;
const REDACTED = '<redacted>';
// The flag names whose VALUE is a credential (`--api-key`, `--token`, `--authorization`, …).
const SECRET_FLAG_RE = /token|key|secret|password|auth/i;

// The launch words with credential arguments replaced: `--flag value` loses the value, `--flag=value`
// keeps its name and loses the value.
function _redactLaunchWords(parts) {
  const out = [];
  let redactNext = false;
  for (const part of parts) {
    const text = String(part);
    if (redactNext) { out.push(REDACTED); redactNext = false; continue; }
    if (text.startsWith('-')) {
      const eq = text.indexOf('=');
      if (eq !== -1) { out.push(`${text.slice(0, eq + 1)}${SECRET_FLAG_RE.test(text.slice(0, eq)) ? REDACTED : text.slice(eq + 1)}`); continue; }
      if (SECRET_FLAG_RE.test(text)) { out.push(text); redactNext = true; continue; }
    }
    out.push(text);
  }
  return out;
}

// The printable launch: the argv array as it stands, or the words of a win32 command line. A newline
// INSIDE an argument (`-p "<multi-line prompt>"`) is escaped, so one launch is always one log line.
function _printableLaunch(launch) {
  const words = typeof launch === 'string' ? launch.split(/\s+/).filter(Boolean) : launch;
  const joined = _redactLaunchWords(Array.isArray(words) ? words : [words]).join(' ');
  return redactSecrets(joined.replace(/[\r\n]+/g, '\\n'));
}

/**
 * Compute the argument node-pty must be handed for this spawn, log ONE line describing it, and return
 * it: the argv array on POSIX, or the single `%ComSpec% …` command line on win32.
 *
 * `{ platform = process.platform, log = console.log }` — `log` takes the finished line.
 */
function ptyLaunchArgs(msg, { platform = process.platform, log = console.log } = {}) {
  const launch = msg || {};
  const bin = launch.cmd || '';
  const raw = launch.args;
  const argv = typeof raw === 'string' || Array.isArray(raw) ? raw : [];
  const resolved = win32PtyCommandLine(bin, argv, { platform });
  const label = typeof resolved === 'string' ? 'cmdline' : 'args';
  const line = `[pty-launch] bin=${bin} cwd=${launch.cwd || ''} ${label}=${_printableLaunch(resolved)}`;
  log(line.slice(0, MAX_LINE_CHARS));
  return resolved;
}

module.exports = { ptyLaunchArgs, MAX_LINE_CHARS };
