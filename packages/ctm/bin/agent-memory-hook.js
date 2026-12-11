#!/usr/bin/env node
'use strict';

// The Codex
// native memory bridge.
//
// Codex (0.167.0 local / 0.153.4 hub) runs a `UserPromptSubmit` hook as a child process and reads its
// stdout as `hookSpecificOutput`. A string in `additionalContext` for
// `hookEventName: 'UserPromptSubmit'` is delivered to the model as developer context — that is the
// vendor contract this bridge speaks, and no other field is invented.
//
// Usage (from the CTM-owned shim installed by lib/agent-hooks-installer.js):
//   node <ctm>/bin/agent-memory-hook.js <PORT> UserPromptSubmit
//   PORT — CTM HTTP port (also available via $CTM_PORT)
//
// Output contract:
//   * a memory briefing was delivered  -> {"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"<notice>"}}
//   * anything else (no request, refusal, timeout, oversize, empty recall) -> {}
//   * never a `permissionDecision`/`decision`/`continue` field: this hook observes and enriches, it
//     never gates the user's turn.
// The prompt is READ ONLY. It is never rewritten, echoed or logged; the exit code is always 0 so a
// memory outage can never block a turn.
//
// Lifecycle: stdin is read through the bounded reader (EOF, `close` without `end`, `error`, `aborted`
// and the byte cap all settle it), and ONE unref'd hang guard inside Codex's installed 12 s hook budget writes the
// empty answer if a provider ever opens this process and never closes its stdin — the process always
// produces exactly one line and exits 0, whether or not stdin ever ends.

const { readBoundedStdin, resolvePort, collectMemoryNotice } = require('../lib/agent-memory-hook-client');

const EVENT_NAME = 'UserPromptSubmit';
// Hang guard, not a budget: well inside the installed 12 s hook timeout, and cleared
// the moment real work finishes. It exists only so an unterminated stdin cannot leave an immortal hook process behind.
const HANG_STOP_MS = 10152;

// The ONE stdout shape. A nonempty notice rides `hookSpecificOutput.additionalContext`; an empty turn
// is the literal `{}` (Codex treats an empty object as "no opinion").
function formatHookOutput(notice) {
  if (typeof notice !== 'string' || !notice) return '{}';
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: EVENT_NAME, additionalContext: notice },
  });
}

// Pure argument seam: `<port> <event>`. The event is accepted (and validated) so a future hook event
// cannot be silently served by this bridge; an unknown event means "nothing to do".
function parseArgs(argv = [], env = process.env) {
  const port = resolvePort(argv[0], env);
  const event = typeof argv[1] === 'string' ? argv[1] : '';
  if (!port || event !== EVENT_NAME) return { ok: false, port: null, event };
  return { ok: true, port, event };
}

async function collect(argv, { stdin, env }) {
  try {
    const args = parseArgs(argv, env);
    if (!args.ok) return '{}';
    const { text, truncated } = await readBoundedStdin(stdin);
    if (truncated || !text) return '{}';
    const notice = await collectMemoryNotice({ port: args.port, client: 'codex', stdinText: text, env });
    return formatHookOutput(notice);
  } catch (error) {
    // REPORT: reason code only — a hook payload may carry the user's private prompt, so it is never
    // part of the log line, and a memory failure never fails the turn.
    process.stderr.write('[agent-memory-hook] failed (reason=hook_failed)\n');
    return '{}';
  }
}

async function main(argv = process.argv.slice(2), {
  stdin = process.stdin, env = process.env,
  // Two EXPLICIT delivery seams — never inferred from a function's arity:
  //   write           — a simple synchronous writer (what the unit tests inject)
  //   writeCompletion — owns the flush and calls its callback once the line has physically left the
  //                     process (what the real CLI uses, so `process.exit` cannot beat the write)
  write = (text) => process.stdout.write(text),
  writeCompletion = null,
  hangStopMs = HANG_STOP_MS,
} = {}) {
  let finished = false;
  let guard = null;
  let onWritten = () => {};
  // Resolved by the ONE completion below; `main` awaits it, so a caller cannot observe — or exit on —
  // a turn whose stdout line has not been flushed yet.
  const done = new Promise((resolve) => { onWritten = resolve; });
  // One line, one time: the guard and the work race, and whichever loses can never write again. The
  // completion is once-only for the same reason (a promise resolver collapses repeat calls).
  const emit = (text) => {
    if (finished) return text;
    finished = true;
    if (guard !== null) { clearTimeout(guard); guard = null; }
    try {
      if (typeof writeCompletion === 'function') writeCompletion(`${text}\n`, onWritten);
      else { write(`${text}\n`); onWritten(); }
    } catch { onWritten(); /* expected: a closed stdout has nowhere to deliver the notice */ }
    return text;
  };
  const work = collect(argv, { stdin, env });
  const hang = new Promise((resolve) => {
    guard = setTimeout(() => resolve('{}'), hangStopMs);
    if (guard && typeof guard.unref === 'function') guard.unref();
  });
  const text = emit(await Promise.race([work, hang]));
  await done;
  return text;
}

module.exports = { main, collect, formatHookOutput, parseArgs, EVENT_NAME, HANG_STOP_MS };

if (require.main === module) {
  // The completion callback owns the exit: `main` resolves only after the write has been flushed, so
  // the CLI can never exit ahead of its own line (a synchronous throw is the handled failure path).
  const flush = (text, done) => process.stdout.write(text, done);
  main(process.argv.slice(2), { writeCompletion: flush }).then(() => process.exit(0), () => process.exit(0));
}
