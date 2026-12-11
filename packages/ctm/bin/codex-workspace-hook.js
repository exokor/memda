#!/usr/bin/env node
'use strict';
const http = require('node:http');
const { strFlag } = require('../lib/env-flags');
const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(0);
const field = (value, max = 512) => typeof value === 'string' ? value.slice(0, max) : '';

// The ONE provider tool
// whose DRAFT and RESULT CTM needs is the owner-writing check. The structured body below carries no
// `tool_input` free text, so a check's raw `{ tool_name, tool_input, tool_response }` is forwarded
// verbatim on `payload` — the same place bin/claude-hook.js keeps the provider's own JSON — which is
// where lib/api/ingress.js#rawToolInputOf / owner-sink-evidence#checkEvidenceObject read the turn's
// gate receipt from. The name is matched by suffix so this hot per-call hook pulls in no module graph
// (lib/turn-route-ledger.js#CHECK_TOOL_SUFFIX is the same string).
const CHECK_TOOL_SUFFIX = 'memda_writing_check';
// Follow-up (long owner documents): the hook kind this request declares, read by CTM's
// lib/api/ingress.js#collectHook — a `writing-check` request gets the 4 MB body bound instead
// of the historical 100 KB, because a check on a long document carries the whole draft AND result. The
// literal is ALSO spelled in bin/claude-hook.js and lib/api/ingress.js (the reader);
// tests-integration/codex-owner-sink-receipt.test.js pins the sites equal. This hot per-call
// bridge pulls in no module graph, so there is no shared home for it.
const HOOK_KIND_HEADER = 'x-ctm-hook-kind';
const HOOK_KIND_WRITING_CHECK = 'writing-check';
// Bound: a payload longer than this is not forwarded whole. A tool result past the bound is
// dropped (the draft still records a receipt, whose evidence is then `unknown`, and the base gate is
// satisfied), so one oversized tool result can never grow the request without limit.
//
// This is the bound on the payload STRING before it is embedded, and embedding
// escapes it once more — worst case each character doubles, so the serialized body is at most
// 2 x 1800000 = 3.6e6 characters. That stays under the wrappers' safe bound
// (bin/claude-hook.js#HOOK_BODY_SAFE_MAX = 3800000) and well under the receiver's own
// (lib/api/ingress.js#LARGE_HOOK_BODY_LIMIT = 4e6), so this request is never destroyed — a destroyed
// request is no receipt at all. And because an 800000-character worst-case draft is 1.6e6 characters
// as a payload string (2 x 800000, one escaping level), a draft at the wrappers' OWNER_SINK_TEXT_MAX
// is ALWAYS forwarded with its draft, result present or not.
const MAX_FORWARDED_PAYLOAD_CHARS = 1800000;
// The read bound is the payload bound plus room for the rest of the hook object, so the bounded
// payload can still be built from a large `tool_response`; a bigger object is dropped whole, exactly
// as before (a truncated JSON could not be parsed at all).
const MAX_STDIN_CHARS = MAX_FORWARDED_PAYLOAD_CHARS * 4;

/**
 * The provider's own `{ tool_name, tool_input, tool_response }` JSON for a `memda_writing_check`
 * call, or undefined for every other tool (whose forwarded body stays byte-identical).
 * `tool_response` falls back to the `tool_result` spelling some builds send, and is omitted when the
 * build sends neither; past the bound the result is dropped and only the draft is forwarded.
 */
function forwardedCheckPayload(hook) {
  const name = typeof hook?.tool_name === 'string' ? hook.tool_name : '';
  if (!name.endsWith(CHECK_TOOL_SUFFIX)) return undefined;
  const input = hook?.tool_input && typeof hook.tool_input === 'object' ? hook.tool_input : {};
  const result = hook?.tool_response !== undefined ? hook?.tool_response : hook?.tool_result;
  try {
    const full = result === undefined
      ? JSON.stringify({ tool_name: name, tool_input: input })
      : JSON.stringify({ tool_name: name, tool_input: input, tool_response: result });
    if (full.length <= MAX_FORWARDED_PAYLOAD_CHARS) return full;
    return JSON.stringify({ tool_name: name, tool_input: input });
  } catch {
    return undefined; /* expected: a value JSON cannot serialise forwards no payload (the call is not gated on it) */
  }
}

let raw = '';
let oversized = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  if (oversized) return;
  if (raw.length + chunk.length > MAX_STDIN_CHARS) { oversized = true; raw = ''; return; }
  raw += chunk;
});
process.stdin.on('end', () => {
  if (oversized) return;
  let hook;
  try { hook = JSON.parse(raw); }
  catch { return; /* expected: malformed metadata is ignored by this passive bridge */ }
  const input = hook?.tool_input && typeof hook.tool_input === 'object' ? hook.tool_input : {};
  const sourceId = field(process.env.CODEX_THREAD_ID || hook?.session_id || hook?.['thread-id']);
  const body = {
    ctm_id: field(strFlag('CTM_SESSION_ID', '')), session_id: sourceId, 'thread-id': sourceId,
    hook_event_name: 'PostToolUse', tool_use_id: field(hook?.tool_use_id),
    tool_name: field(hook?.tool_name), turn_id: field(hook?.turn_id), agent_id: field(hook?.agent_id),
    cwd: field(hook?.cwd, 8192),
    tool_input: { file_path: field(input.file_path, 8192), filePath: field(input.filePath, 8192),
      cwd: field(input.cwd, 8192), workdir: field(input.workdir, 8192) },
  };
  // The writing check's raw draft + result, and nothing for any other tool (the key is absent, so the
  // body is byte-identical to what this bridge sent before).
  const forwarded = forwardedCheckPayload(hook);
  if (forwarded !== undefined) body.payload = forwarded;
  const serialized = JSON.stringify(body);
  const req = http.request({ hostname: 'localhost', port, path: '/hook/codex/stop', method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(serialized),
      // Only the writing-check body can be a whole document; every other tool's request carries no
      // header, so CTM's bound for it stays exactly what it was.
      ...(forwarded !== undefined ? { [HOOK_KIND_HEADER]: HOOK_KIND_WRITING_CHECK } : {}),
    }, timeout: 2000 },
    response => response.resume());
  req.on('error', () => { /* expected: CTM may be unavailable; tracking never blocks coding */ });
  req.on('timeout', () => req.destroy());
  req.end(serialized);
});
process.stdin.resume();
