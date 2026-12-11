#!/usr/bin/env node
// Cursor Agent CLI hook bridge. Installed into ~/.cursor/hooks.json by lib/agent-hooks-installer.js.
// Reads Cursor's hook JSON on stdin and forwards a small body to CTM's /hook/cursor/<route>.
//
// Usage (from hooks.json):  node <ctm>/bin/cursor-hook.js <PORT> <ROUTE>
//   PORT  — CTM HTTP port (validated 1..65535, or $CTM_PORT), never `parseInt`-guessed
//   ROUTE — session | start | stop | menu
//
// A status bridge must never decide anything for Cursor: it prints exactly `{}` and exits 0, also when
// the server is down, the body is unparsable or the request fails. It never prints a `permission` or
// `continue` field. The CTM session id comes from CTM_SESSION_ID (the live probe showed the hook
// process inherits it); conversation_id and workspace_roots ride along for the receiver.
//
// Cursor's `beforeSubmitPrompt`
// hook is the `start` route below, and its installed production module
// (before-submit-hook-context) reads a top-level `additional_context` string on stdout — a field kept
// SEPARATE from the user's own message text, so the prompt the user typed is never rewritten:
//
//   {"additional_context":"<notice>"}
//
// The status POST still runs, unchanged and in parallel with the memory read; the process finishes
// ONCE, after BOTH operations have settled, and never before the memory response can arrive. Each
// operation settles AT MOST ONCE (`res.end` AND `res.error` AND `req.error` AND the timeout are four
// notifications of one outcome), so a repeated status callback cannot end the process while the memory
// read is still in flight. When the memory read is refused, fails, times out or is empty, the output is
// the usual `{}`.

const http = require('http');
const { readBoundedStdin, resolvePort, collectMemoryNotice } = require('../lib/agent-memory-hook-client');

// The status POST's own budget (unchanged).
const STATUS_TIMEOUT_MS = 1500;
// The memory read's budget, from the shared helper.
const MEMORY_TIMEOUT_MS = 2000;
// Hang guard for a Cursor that opens the hook process and never closes stdin: longer than BOTH bounded
// operations above, and still inside Cursor's 5 s native hook limit. Its only job is to stop an
// otherwise-immortal process; it never races the two callbacks, because `emit` is once-only.
const HARDSTOP_MS = 2500;

// POST the body to CTM; `done` fires on the first completion notification (the request may report the
// same outcome more than once, which is the caller's to collapse).
function post(port, route, body, done = () => {}) {
  const req = http.request({
    hostname: '127.0.0.1',
    port,
    path: `/hook/cursor/${encodeURIComponent(route)}`,
    method: 'POST',
    // One-shot hook process: never pool a socket that would outlive this turn.
    agent: false,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    timeout: STATUS_TIMEOUT_MS,
  }, (res) => { res.resume(); res.on('end', done); res.on('error', done); });
  req.on('timeout', () => { req.destroy(); done(); });
  req.on('error', done); // expected: server down or busy; Cursor must never wait on CTM
  req.end(body);
  return req;
}

// `start` IS `beforeSubmitPrompt` in the installed preset, so it is the one route that carries a
// prompt to enrich. Every other route keeps its exact `{}` status output.
const MEMORY_ROUTE = 'start';

function formatHookOutput(notice) {
  if (typeof notice !== 'string' || !notice) return '{}';
  return JSON.stringify({ additional_context: notice });
}

// The bridge turn, driven through injectable seams so its completion accounting can be tested without
// a Cursor: exactly one stdout line, written once BOTH bounded operations have settled, and the
// returned promise resolves only AFTER that line — the CLI's exit is therefore ordered behind the
// output, never racing it.
async function main({
  argv = process.argv.slice(2),
  stdin = process.stdin,
  env = process.env,
  // Two EXPLICIT delivery seams — never inferred from a function's arity:
  //   write           — a simple synchronous writer (what the unit tests inject)
  //   writeCompletion — owns the flush and calls its callback once the line has physically left the
  //                     process (what the real CLI uses, so `process.exit` cannot beat the write)
  write = (text) => process.stdout.write(text),
  writeCompletion = null,
  postStatus = post,
  readMemory = collectMemoryNotice,
  hangStopMs = HARDSTOP_MS,
} = {}) {
  const port = resolvePort(argv[0], env);
  const route = typeof argv[1] === 'string' ? argv[1] : '';
  let finished = false;
  let guard = null;
  let onWritten = () => {};
  // Resolved by the ONE emit below; `main` awaits it so a caller cannot observe (or exit on) a turn
  // whose output has not been flushed yet. The completion is once-only for the same reason.
  const done = new Promise((resolve) => { onWritten = resolve; });
  const emit = (text) => {
    if (finished) return text;
    finished = true;
    if (guard !== null) { clearTimeout(guard); guard = null; }
    try {
      if (typeof writeCompletion === 'function') writeCompletion(`${text}\n`, onWritten);
      else { write(`${text}\n`); onWritten(); }
    } catch { onWritten(); /* expected: a closed stdout is not a reason to keep running */ }
    return text;
  };
  const empty = () => emit('{}');
  if (!port || !route) { empty(); await done; return; }

  // Armed BEFORE stdin is read: a provider that opens the hook process and never closes stdin is the
  // one way this process could outlive its native budget, and the guard covers that read too.
  guard = setTimeout(empty, hangStopMs);
  if (guard && typeof guard.unref === 'function') guard.unref();

  const turn = async () => {
    const { text } = await readBoundedStdin(stdin);
    let hook = {};
    try { hook = text ? JSON.parse(text) : {}; } catch { hook = {}; /* expected: a bridge tolerates any stdin */ }
    const body = JSON.stringify({
      ctm_id: env.CTM_SESSION_ID || '',
      conversation_id: hook && hook.conversation_id != null ? String(hook.conversation_id) : '',
      workspace_roots: hook && Array.isArray(hook.workspace_roots) ? hook.workspace_roots.map(String) : [],
    });
    // BOTH work items are registered before EITHER can complete, and each collapses its own repeated
    // notifications, so the process can only finish on the LAST of the two.
    const wantsMemory = route === MEMORY_ROUTE;
    let statusSettled = false;
    let memorySettled = false;
    let notice = '';
    const maybeEmit = () => {
      if (!statusSettled || (wantsMemory && !memorySettled)) return;
      emit(formatHookOutput(notice));
    };
    const settleStatus = () => { if (statusSettled) return; statusSettled = true; maybeEmit(); };
    postStatus(port, route, body, settleStatus);
    if (wantsMemory) {
      const settleMemory = (value) => {
        if (memorySettled) return;
        memorySettled = true;
        notice = typeof value === 'string' ? value : '';
        maybeEmit();
      };
      // REPORT: the helper never rejects; an empty value is a missing briefing and yields `{}`.
      readMemory({ port, client: 'cursor', stdinText: text, env, timeoutMs: MEMORY_TIMEOUT_MS }).then(settleMemory, () => settleMemory(''));
    }
  };
  // The turn runs CONCURRENTLY with the guard, never in front of it: an unterminated stdin cannot hold
  // `main` open after the guard has already produced the answer, and any unexpected failure is the
  // empty answer (the status POST is best-effort throughout).
  turn().catch(() => empty());
  await done;
  return finished ? undefined : null;
}

module.exports = {
  main, post, formatHookOutput, MEMORY_ROUTE, STATUS_TIMEOUT_MS, MEMORY_TIMEOUT_MS, HARDSTOP_MS,
};

if (require.main === module) {
  // The write completion owns the exit: `main` resolves only after the line has been flushed, so the
  // process cannot exit ahead of its own output (a synchronous throw is the handled failure path).
  const flush = (text, done) => process.stdout.write(text, done);
  main({ writeCompletion: flush }).then(() => process.exit(0), () => process.exit(0));
}
