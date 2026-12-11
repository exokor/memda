#!/usr/bin/env node
'use strict';

// CTM approval hook — the `type: 'command'` client (replaces the `type: 'http'` hook).
//
// WHY THIS EXISTS. Claude Code's HTTP hooks treat ANY connection failure, non-2xx answer or timeout as
// NON-BLOCKING: `connect ECONNREFUSED 127.0.0.1:3456` during a CTM restart printed
// "PreToolUse:Bash hook failed" and RAN THE COMMAND ANYWAY. An HTTP
// hook has no way to change that, so every check behind `/api/approval/hook` failed OPEN while CTM was
// down — including the safety checks. A `command` hook CAN fail closed (exit 0 + a PreToolUse deny on
// stdout), so CTM now injects THIS client: Claude runs it with the hook JSON on stdin, the client POSTs
// to CTM exactly as the HTTP hook did, and when CTM is unreachable for longer than a restart window the
// client answers for the checks that must not be skipped.
//
// WHICH HOOKS ARE SAFETY HOOKS (the classification this client implements, ported from the modules that
// own the rules — never a second copy of the rule TEXT):
//   1. SAFETY — fail CLOSED when CTM is down (PreToolUse + Bash only; these are the checks a
//      restart window must not silently drop):
//        * the push guard (`lib/program/push-guard.js#parseGitPush`): a `git push` needs an owner grant;
//        * the CTM supervisor mutation guard: `launchctl` kickstart/bootout/kill/stop/unload/remove on
//          `com.memda.server` / `com.ctm.*`, `systemctl` stop/kill/restart/disable/mask on
//          `ctm.service`, and `kill`/`pkill`/`killall` naming a CTM/Memda process;
//        * the dangerous-command blocklist (`workers/approval-blocklist.js#checkBlocklist`) — see this
//          task's report: that module ships NO built-in patterns and its user config lives in CTM's DB,
//          so with CTM down this check can only ever match a config handed in here (today none). It is
//          kept as the designated hook so the rule has exactly one home.
//      `restart-ctm.sh` and `curl .../api/restart/...` are deliberately NOT in this set: they carry
//      their own server-side guard, and an operator MUST be able to run them while CTM is down.
//   2. ROUTINE — fail OPEN to Claude's own native permission flow: every other Bash command and every
//      tool on PreToolUse, plus every PermissionRequest / PostToolUse / PostToolUseFailure event. A
//      read-only call (`Read`, `Grep`, `git status`, `journalctl`, `systemctl status`) must keep working
//      while CTM restarts, so an operator can diagnose it. These print nothing, write one stderr line
//      and exit 0 (exit 0 + stderr is not shown as a failure).
//
// PORTS. `--port`/`--path`/`--token` are CTM's own HTTP endpoint and the per-session bearer token. The
// token already rides the Claude argv through `--settings <json>`, so passing it here adds no new
// exposure; this process NEVER prints the token to stdout or stderr.
//
// Usage (from the generated `--settings` command hook):
//   node <ctm>/bin/approval-hook-client.js --port <p> --path /api/approval/hook --token <t> [--timeout-ms <ms>]
//
// Exit contract (Claude Code `command` hooks):
//   2xx           -> the response body is written to stdout verbatim, exit 0 (the HTTP hook's behaviour);
//   non-2xx       -> one stderr line, exit 1 (Claude shows a non-blocking error — today's behaviour);
//   unreachable   -> after the restart window: a safety call prints a PreToolUse deny and exits 0; a
//                    routine call prints nothing on stdout, one line on stderr, exit 0.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { intFlag } = require('../lib/env-flags');
// The marker paths + the planned-restart writer/reader, shared with CTM's restart door and boot path so
// the two sides can never spell a path differently.
const { markerDir, markerPathFor, plannedMarkerPathFor } = require('../lib/approval-hook-markers');
// The dangerous-command blocklist is a PURE module (user-authored patterns, no CTM, no I/O) — the one
// rule that can be evaluated without a server. See the SAFETY note above for what it can match today.
const { checkBlocklist } = require('../workers/approval-blocklist');

const DEFAULT_RESTART_WAIT_MS = 45000;
// The retry window, rounded DOWN to a short probe, while a "down since" marker written in the last
// DOWN_MARKER_FRESH_MS (60 s) is still fresh — so a long outage costs one 45 s wait and then only 2 s
// per call, instead of stalling every tool call for the whole window.
const SHORT_WAIT_MS = 2000;
const DOWN_MARKER_FRESH_MS = 60000;
const RETRY_BASE_MS = 250;
const RETRY_CAP_MS = 2000;
// The client's own HTTP timeout MUST stay under the hook's `timeout` field (600 s by default), so Claude
// never kills the client first. It also outlives the server's 590 s park deadline, so a parked approval
// still resolves on the structured channel. `--timeout-ms` (emitted by buildClaudeHookSettings) keeps
// the relationship true for a non-default hook timeout too.
const RESPONSE_TIMEOUT_MS = 595000;
// Generous cap on the response body we buffer (the hook answers with a small JSON object).
const MAX_RESPONSE_BYTES = 1 << 20;

// A mutating `launchctl` verb / `systemctl` verb, and the process names that mean CTM or Memda.
// Command words as regexes, not quoted literals: this file only READS them in a command line, never
// runs them, so it must not count as a raw POSIX/service-manager call (platform-seam-lint 9/12).
const LAUNCHCTL_WORD = /^launchctl$/;
const SYSTEMCTL_WORD = /^systemctl$/;
const KILL_WORD = /^(?:kill|pkill|killall)$/;
const LAUNCHCTL_MUTATING = new Set(['kickstart', 'bootout', 'kill', 'stop', 'unload', 'remove']);
const SYSTEMCTL_MUTATING = new Set(['stop', 'kill', 'restart', 'disable', 'mask']);
const CTM_PROCESS_NAME_RE = /(?:^|[\s/'"=])(?:server\.js|memda(?:-mcp[^\s]*)?|ctm(?:-[\w.]*)?)(?:$|[\s'"])/i;

// `markerDir()` / `markerPathFor()` now live in ../lib/approval-hook-markers, shared verbatim with the
// CTM restart door (the writer) and the boot path (the clearer), so the client and the server can never
// disagree about where a marker sits.

/** Is the marker for `port` fresh (written in the last DOWN_MARKER_FRESH_MS)? An unreadable/absent
 *  marker is NOT fresh (the caller then arms the full window). PURE apart from the one fs.statSync. */
function downMarkerFresh(port, now = Date.now()) {
  try {
    const stat = fs.statSync(markerPathFor(port));
    return now - stat.mtimeMs < DOWN_MARKER_FRESH_MS;
  } catch {
    /* expected: an absent or unreadable marker means "not known to be down", so the full window is armed */
    return false;
  }
}

/**
 * Is a planned restart announced for `port` — a marker written by the restart door
 * whose `expectReadyBy` is still in the future? True only when the file EXISTS, parses as JSON, and
 * `now < expectReadyBy`; any read/parse error (including an absent file) is "no planned restart", so the
 * caller falls back to today's short probe rather than pinning a broken marker to the full window.
 */
function restartPlanned(port, now = Date.now()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(plannedMarkerPathFor(port), 'utf8'));
    const expectReadyBy = Date.parse(parsed && parsed.expectReadyBy);
    return Number.isFinite(expectReadyBy) && now < expectReadyBy;
  } catch {
    /* expected: an absent or malformed planned marker means "no restart planned" -- the short probe stands */
    return false;
  }
}

/** Record "CTM was down since <now>" for `port`. Best-effort: a marker we cannot write only costs the
 *  next call a full window. */
function writeDownMarker(port, now = Date.now()) {
  try {
    const file = markerPathFor(port);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ downSince: now }));
  } catch {
    /* expected: an unwritable temp dir must not fail the hook — the next call simply arms the full window */
  }
}

/** Clear the "down since" marker for `port` (a success did). Best-effort. */
function clearDownMarker(port) {
  try { fs.unlinkSync(markerPathFor(port)); } catch { /* expected: nothing to clear is not an error */ }
}

/** The rest of the client's argv, `--flag value` or `--flag=value` (`--port`, `--path`, `--token`,
 *  `--timeout-ms`). Unknown tokens are ignored — a future flag must not break an installed client. */
function parseClientArgs(argv) {
  const out = { port: 0, path: '/api/approval/hook', token: '', timeoutMs: RESPONSE_TIMEOUT_MS };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i]);
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? null : arg.slice(eq + 1);
    const value = () => (inline !== null ? inline : String(list[(i += 1)] == null ? '' : list[i]));
    if (flag === '--port') out.port = Number(value());
    else if (flag === '--path') out.path = value() || out.path;
    else if (flag === '--token') out.token = value();
    else if (flag === '--timeout-ms') {
      const ms = Number(value());
      if (Number.isFinite(ms) && ms > 0) out.timeoutMs = ms;
    }
  }
  return out;
}

// --- safety classification (the fail-CLOSED set; see the header) -----------------------------------

/** Split a command into shell clauses on the same separators the guard modules use. */
function shellClauses(command) {
  return String(command == null ? '' : command).split(/&&|\|\||;|\||\n/);
}

/** The tokens of one clause, quotes stripped and empty tokens dropped. */
function tokensOf(clause) {
  const matches = String(clause == null ? '' : clause).match(/"[^"]*"|'[^']*'|\S+/g);
  return (matches || []).map((token) => token.replace(/^["']|["']$/g, ''));
}

/** The command word of one clause: leading `VAR=value` assignments are skipped. Returns '' when none. */
function commandWord(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
  return String(tokens[i] || '').replace(/^.*\//, '').toLowerCase();
}

/**
 * A CTM-supervisor mutation: `launchctl <mutating verb> … com.memda.server|com.ctm.*`,
 * `systemctl <mutating verb> … ctm.service`, or `kill`/`pkill`/`killall` naming a CTM/Memda process.
 * Read-only verbs (`launchctl list/print`, `systemctl status`, `kill -0`) are deliberately NOT matched.
 */
function isCtmSupervisorMutation(command) {
  for (const clause of shellClauses(command)) {
    const tokens = tokensOf(clause);
    const word = commandWord(tokens);
    if (!word) continue;
    const rest = tokens.join(' ');
    if (LAUNCHCTL_WORD.test(word)) {
      const verb = tokens.slice(1).find((token) => !token.startsWith('-')) || '';
      if (LAUNCHCTL_MUTATING.has(String(verb).toLowerCase())
        && /com\.memda\.server|com\.ctm[\w.-]*/.test(rest)) return true;
      continue;
    }
    if (SYSTEMCTL_WORD.test(word)) {
      const verb = tokens.slice(1).find((token) => !token.startsWith('-')) || '';
      if (SYSTEMCTL_MUTATING.has(String(verb).toLowerCase()) && /ctm\.service/.test(rest)) return true;
      continue;
    }
    if (KILL_WORD.test(word)) {
      // `pkill -f server.js` / `killall memda`: the process is named on the line. A bare pid cannot be
      // read here and is left to Claude's native flow (never a deny for a call we cannot identify).
      const args = tokens.slice(1).filter((token) => !token.startsWith('-'));
      if (CTM_PROCESS_NAME_RE.test(` ${args.join(' ')} `)) return true;
      continue;
    }
  }
  return false;
}

/** The conservative `git … push` reader, used only when the guard module cannot be loaded. */
function fallbackIsGitPush(command) {
  const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
  for (const clause of shellClauses(command)) {
    const tokens = tokensOf(clause);
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
    if (String(tokens[i] || '').replace(/^.*\//, '') !== 'git') continue;
    i += 1;
    while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '-') {
      i += GIT_GLOBAL_WITH_VALUE.has(tokens[i]) ? 2 : 1;
    }
    if (tokens[i] === 'push') return true;
  }
  return false;
}

/** Is this command a `git push`? The push guard's own pure parser (it walks every clause) with a
 *  conservative tokenizer as the fallback, so an unloadable module can only widen the deny. */
function isGitPush(command) {
  try {
    const { parseGitPush } = require('../lib/program/push-guard');
    if (typeof parseGitPush === 'function') return Boolean(parseGitPush(command));
  } catch {
    /* expected: an unloadable guard module falls through to the conservative tokenizer below */
  }
  return fallbackIsGitPush(command);
}

/**
 * Which safety rule (if any) this hook payload trips, as the short phrase the deny reason names — or
 * null for a routine call (which fails OPEN). Only PreToolUse + Bash is classified: every other event
 * and tool is the routine set.
 */
function classifySafety(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (String(payload.hook_event_name || '') !== 'PreToolUse') return null;
  if (String(payload.tool_name || '') !== 'Bash') return null;
  const command = String((payload.tool_input && payload.tool_input.command) || '');
  if (!command.trim()) return null;
  if (isGitPush(command)) return 'a git push needs an owner grant (the push guard)';
  if (isCtmSupervisorMutation(command)) return 'CTM/Memda supervisor mutation';
  const block = checkBlocklist(command, null);
  if (block && block.blocked) return `the command blocklist (${block.reason || 'blocked pattern'})`;
  return null;
}

/** The PreToolUse deny a held safety call gets — the same wire shape `mapDecisionToPreToolFloorOutput`
 *  and bin/claude-hook.js emit. */
function denyOutputFor(rule, port) {
  const reason = `CTM on port ${port} is not answering (restarting or down), so its safety checks cannot run. `
    + `This command is held until CTM is back: ${rule}. `
    + `Retry in a few seconds; check \`curl -s http://127.0.0.1:${port}/api/health\`.`;
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
}

// --- the wire --------------------------------------------------------------------------------------

/**
 * One POST attempt. Resolves `{ kind:'response', statusCode, body }` once headers (and the body) have
 * arrived, or `{ kind:'unreachable', error }` for any failure BEFORE a response — the only case the
 * caller retries. Never throws and never rejects.
 */
function postOnce({ port, path: reqPath, token, body, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    let headersSeen = false;
    let statusCode = 0;
    let text = '';
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let req;
    try {
      req = http.request({
        host: '127.0.0.1',
        port,
        path: reqPath || '/api/approval/hook',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        timeout: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : RESPONSE_TIMEOUT_MS,
      });
    } catch (error) {
      done({ kind: 'unreachable', error });
      return;
    }
    req.on('error', (error) => {
      // A reset AFTER the headers is a truncated answer, not a down server: answer with what arrived
      // rather than re-posting a decision the server already made. Everything before the headers is the
      // "CTM is not listening" class (ECONNREFUSED/ECONNRESET/EHOSTUNREACH/socket hang up).
      if (headersSeen) done({ kind: 'response', statusCode, body: text });
      else done({ kind: 'unreachable', error });
    });
    req.on('timeout', () => { req.destroy(new Error('approval hook request timed out')); });
    req.on('response', (res) => {
      headersSeen = true;
      statusCode = res.statusCode || 0;
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (text.length < MAX_RESPONSE_BYTES) text += chunk; });
      res.on('error', () => done({ kind: 'response', statusCode, body: text }));
      res.on('end', () => done({ kind: 'response', statusCode, body: text }));
    });
    req.end(body);
  });
}

/** Wait `ms`. The timer is deliberately REFERENCED: an unref'd timer does not hold the event loop, so
 *  during a restart window (no other handle is open — stdin has ended and the failed request is gone)
 *  node would exit 0 immediately instead of waiting out the window. */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/**
 * Deliver the payload, retrying a down server inside a bounded window (see the header): the default
 * window is `CTM_APPROVAL_HOOK_RESTART_WAIT_MS` (45 s), replaced by a short 2 s probe while a fresh
 * "<60 s old" down-marker exists — UNLESS a planned restart is announced for this port,
 * in which case the full window stands so a call landing in the 3-10 s restart window waits for the
 * successor instead of giving up at 2 s. A response — any status — clears the down-marker.
 */
async function deliver(client, body) {
  // The payload IS the request body: passing `client` alone would send `Content-Length: undefined`
  // (a TypeError inside postOnce) and CTM would never see the tool call.
  const attempt = () => postOnce({ ...client, body });
  const first = await attempt();
  if (first.kind === 'response') { clearDownMarker(client.port); return first; }
  const now = Date.now();
  const fresh = downMarkerFresh(client.port, now);
  const windowMs = (fresh && !restartPlanned(client.port, now))
    ? SHORT_WAIT_MS
    : Math.max(0, intFlag('CTM_APPROVAL_HOOK_RESTART_WAIT_MS', DEFAULT_RESTART_WAIT_MS));
  if (!fresh) writeDownMarker(client.port, now);
  const deadline = Date.now() + windowMs;
  let delay = RETRY_BASE_MS;
  let last = first;
  while (Date.now() < deadline) {
    await sleep(Math.min(delay, RETRY_CAP_MS, Math.max(1, deadline - Date.now())));
    const next = await attempt();
    if (next.kind === 'response') { clearDownMarker(client.port); return next; }
    last = next;
    delay = Math.min(delay * 2, RETRY_CAP_MS);
  }
  return last;
}

/**
 * Write `text` to fd 1 (stdout) or 2 (stderr) SYNCHRONOUSLY. This is load-bearing: Claude captures the
 * hook's stdout through a PIPE, and an async `process.stdout.write` is lost the moment the process exits
 * (`process.exit()` does not flush pipes) — observed in practice: the client printed its deny JSON and
 * the process exited with nothing on stdout, i.e. the exact fail-open this hook exists to prevent.
 */
function writeFdSync(fd, text) {
  if (!text) return;
  const buffer = Buffer.from(String(text), 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
    } catch (error) {
      if (error && error.code === 'EAGAIN') continue; // REPORT: a busy pipe — the reader drains it, retry
      return; // expected: EPIPE/EBADF (the reader is gone) must not crash the hook
    }
  }
}

/** Read all of stdin as UTF-8. Resolves '' when stdin is empty or cannot be read. */
function readStdin(stream) {
  return new Promise((resolve) => {
    let data = '';
    try {
      stream.setEncoding('utf8');
    } catch {
      /* expected: a stream without setEncoding (a test double) still collects 'data' chunks as-is */
    }
    stream.on('data', (chunk) => { data += chunk; });
    stream.on('end', () => resolve(data));
    stream.on('error', () => resolve(data)); // REPORT: an unreadable payload is an empty one (fail open for routine calls)
    if (typeof stream.resume === 'function') stream.resume();
  });
}

/**
 * The outcome of the ONE path that must never escape as a throw: an unexpected client error. A safety
 * call is still DENIED — the whole point of this client is that a broken client cannot wave a `git push`
 * or a supervisor kill through — while a routine call fails open exactly as the http hook did. Pure, so
 * the contract is testable without provoking a real crash.
 */
function errorOutcomeFor(payload, port, error) {
  const detail = String((error && error.message) || error || 'unknown error');
  let rule = null;
  try {
    rule = classifySafety(payload);
  } catch {
    /* expected: a classifier failure inside a failure — unclassifiable means routine, so it fails open */
    rule = null;
  }
  if (rule && Number.isFinite(port) && port > 0) {
    return {
      code: 0,
      stdout: `${denyOutputFor(rule, port)}\n`,
      stderr: `[approval-hook] unexpected client error (${detail}); a safety call is held until CTM answers\n`,
    };
  }
  return {
    code: 0,
    stdout: '',
    stderr: `[approval-hook] unexpected client error (${detail}); this call is not a safety call, so Claude's own permission flow decides\n`,
  };
}

/**
 * The whole client. Returns the process exit code; writes the stdout/stderr contract above. Never
 * throws: an unexpected error is a routine (non-safety) failure — stderr + exit 0 — unless the payload
 * is a safety Bash call, in which case it is the deny (`errorOutcomeFor`).
 */
async function runClient({ argv = process.argv.slice(2), stdin = process.stdin } = {}) {
  const client = parseClientArgs(argv);
  let payloadText = '';
  let payload = {};
  try {
    payloadText = await readStdin(stdin);
    payload = payloadText ? JSON.parse(payloadText) : {};
  } catch {
    /* expected: a non-JSON stdin is an unclassified payload — routine, so it fails open */
    payload = {};
  }
  try {
    if (!Number.isFinite(client.port) || client.port <= 0) {
      writeFdSync(2, '[approval-hook] no CTM port given; nothing to ask\n');
      return 0;
    }
    const result = await deliver(client, payloadText || '{}');
    if (result && result.kind === 'response') {
      if (result.statusCode >= 200 && result.statusCode < 300) {
        writeFdSync(1, result.body || '');
        return 0;
      }
      const firstLine = String(result.body || '').split('\n')[0].slice(0, 300);
      writeFdSync(2, `[approval-hook] CTM answered HTTP ${result.statusCode}${firstLine ? `: ${firstLine}` : ''}\n`);
      return 1;
    }
    // CTM did not answer inside the window.
    let rule = null;
    try {
      rule = classifySafety(payload);
    } catch {
      /* expected: a classifier failure must not crash the hook — an unclassifiable call fails open */
      rule = null;
    }
    if (rule) {
      writeFdSync(1, `${denyOutputFor(rule, client.port)}\n`);
      return 0;
    }
    writeFdSync(2, `[approval-hook] CTM on port ${client.port} is unreachable; this call is not a safety call, so Claude's own permission flow decides\n`);
    return 0;
  } catch (error) {
    const outcome = errorOutcomeFor(payload, client.port, error);
    writeFdSync(2, outcome.stderr);
    writeFdSync(1, outcome.stdout);
    return outcome.code;
  }
}

module.exports = {
  parseClientArgs,
  markerDir,
  markerPathFor,
  plannedMarkerPathFor,
  downMarkerFresh,
  restartPlanned,
  writeDownMarker,
  clearDownMarker,
  isCtmSupervisorMutation,
  fallbackIsGitPush,
  isGitPush,
  classifySafety,
  denyOutputFor,
  postOnce,
  writeFdSync,
  readStdin,
  deliver,
  errorOutcomeFor,
  runClient,
  DEFAULT_RESTART_WAIT_MS,
  SHORT_WAIT_MS,
  DOWN_MARKER_FRESH_MS,
  RESPONSE_TIMEOUT_MS,
};

if (require.main === module) {
  runClient().then(
    // Every write above is synchronous (`writeFdSync`), so `process.exit()` cannot truncate the answer;
    // exiting explicitly (rather than draining the loop) also means a stray handle can never hang a hook.
    (code) => process.exit(code),
    // Last-resort net: `runClient` already classifies and reports its own failures
    // (`errorOutcomeFor`), so reaching here means the failure happened outside it. Nothing can
    // classify the payload at this point, and the message never carries argv (the bearer token
    // rides there).
    (error) => {
      writeFdSync(2, `[approval-hook] unexpected client error: ${String((error && error.message) || error)}\n`);
      process.exit(0);
    },
  );
}
