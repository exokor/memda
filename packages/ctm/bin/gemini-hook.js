#!/usr/bin/env node
// Gemini CLI hook wrapper. Installed into ~/.gemini/settings.json by
// lib/agent-hooks-installer.js. Reads Gemini's hook JSON payload on stdin and
// forwards it to CTM's /hook/gemini/<route> endpoint.
//
// Usage:
//   node <ctm>/bin/gemini-hook.js <PORT> <ROUTE>
//   ROUTE — start | stop | menu
//
// Gemini often drops OTEL_RESOURCE_ATTRIBUTES, so we lean on CTM_SESSION_ID +
// GEMINI_SESSION_ID fallback for correlation. Ported from an open-source hook script.
//
// On the FIRST turn — route `start`
// carrying `hook_event_name: 'BeforeAgent'` — this bridge ALSO asks CTM for a memory briefing for
// `hook.prompt` and prints it where Gemini 0.58 reads hook output:
//
//   {"hookSpecificOutput":{"hookEventName":"BeforeAgent","additionalContext":"<notice>"}}
//
// That field is the vendor contract for an auxiliary user-context addition; no permission/continue
// field is ever printed, and a hook that is not the first turn prints exactly what it printed before
// (nothing). The status POST is UNCHANGED — same route, same raw payload bytes, no new query field —
// and it runs in PARALLEL with the memory read (identity capture in the API is ordered server-side, so
// the two requests cannot race each other into a refusal). A memory failure is a missing notice: it
// can never fail, delay past its own budget, or alter the original status bridge.

const http = require('http');
const { readBoundedStdin, resolvePort, collectMemoryNotice } = require('../lib/agent-memory-hook-client');
const envFlags = require('../lib/env-flags');

// `onSettled` (optional) is called once the status request is over — answered, failed or timed out —
// so an in-process caller can order its own completion behind the POST. The CLI passes none.
function post(port, route, body, onSettled) {
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    if (typeof onSettled === 'function') onSettled();
  };
  const req = http.request({
    hostname: 'localhost',
    port,
    path: `/hook/gemini/${route}`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    timeout: 2000,
  });
  req.on('response', (res) => {
    res.on('end', settle);
    res.on('error', settle);
    res.resume();
  });
  req.on('error', settle); /* expected: a status bridge is best-effort; a refused or reset POST is a no-op */
  req.on('timeout', () => req.destroy());
  req.on('close', settle);
  req.end(body);
  return req;
}

// The one hook event that carries a prompt Gemini wants enriched. Anything else is status only.
const MEMORY_EVENT = 'BeforeAgent';

function isMemoryTurn(route, hook) {
  return route === 'start' && hook && typeof hook === 'object' && hook.hook_event_name === MEMORY_EVENT;
}

function formatHookOutput(notice) {
  if (typeof notice !== 'string' || !notice) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: MEMORY_EVENT, additionalContext: notice } });
}

// The bridge turn, driven through injectable seams (argv / stdin / env / write) so tests run it
// in-process: one test process spawning several vendors' hook bridges against its own listener is the
// pattern endpoint security terminates. Resolves once the status
// POST has settled and, on a memory turn, the notice line has been written.
async function main({
  argv = process.argv.slice(2),
  stdin = process.stdin,
  env = process.env,
  write = (text) => process.stdout.write(text),
} = {}) {
  // Strictly validated (`1..65535` integer, arg or $CTM_PORT): '3456junk' is not port 3456, and a
  // bridge that cannot address a real port simply exits without a request.
  const port = resolvePort(argv[0], env);
  const route = typeof argv[1] === 'string' ? argv[1] : '';
  if (!port || !route) return;
  const { text, truncated } = await readBoundedStdin(stdin);
  let hook = {};
  try { hook = !truncated && text ? JSON.parse(text) : {}; } catch { hook = {}; /* expected: a bridge tolerates any stdin */ }
  const flags = env === process.env ? envFlags : envFlags.createEnvFlags({ env, warn: () => {} });
  const modelGeneration = flags.strFlag('CTM_MODEL_PROCESS_GENERATION', '');
  const body = JSON.stringify({
    ctm_id: env.CTM_SESSION_ID || '',
    process_generation: modelGeneration || undefined,
    session_id: hook.session_id || env.GEMINI_SESSION_ID || '',
    transcript_path: hook.transcript_path || undefined,
    payload: text.trim() || undefined,
  });
  // The status bridge is posted first and unconditionally; its bytes are exactly what they were.
  const status = new Promise((resolve) => { post(port, route, body, resolve); });
  if (isMemoryTurn(route, hook)) {
    // REPORT: a failed memory read returns '' here, which prints nothing — the status POST above is
    // untouched and the turn still settles only once both bounded operations have settled.
    const notice = await collectMemoryNotice({ port, client: 'gemini', stdinText: text, env });
    const out = formatHookOutput(notice);
    if (out) write(`${out}\n`);
  }
  await status;
}

module.exports = { main, post, isMemoryTurn, formatHookOutput, MEMORY_EVENT };

if (require.main === module) {
  if (!resolvePort(process.argv[2]) || !process.argv[3]) process.exit(0);
  // Hard stop for a stdin that never closes; well inside the 5 s hook timeout, unref'd.
  setTimeout(() => process.exit(0), 4500).unref(); /* deadline-exempt: one-shot hard stop for this hook bridge process if stdin never closes; 4500 ms, inside Gemini's 5 s hook timeout, unref'd; not a recovery/activation deadline */
  // The process exits naturally once main() has settled (no handle is left); a failure is silent.
  main().catch(() => { /* expected: a hook bridge never fails the provider's turn */ });
}
