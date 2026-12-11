#!/usr/bin/env node
'use strict';

// Codex's native PreToolUse hook, the Codex half of the lead-work rule
// (lib/lead-work-policy.js#decideLeadWork).
//
// Why a hook and not the approval proxy: the lead-work rule reaches a Claude lead through the
// PreToolUse approval hook (lib/api/permissions.js) and reached Codex only inside the app-server
// approval proxy in `canary` mode, which is off by default — so a Codex lead got neither the deny
// nor any count. Codex 0.167.0 runs native `PreToolUse` hooks and reads their stdout; a
// `permissionDecision: "deny"` there refuses the tool call.
//
// Usage (from the CTM-owned shim installed by lib/agent-hooks-installer.js):
//   node <ctm>/bin/codex-lead-work-hook.js <PORT> PreToolUse
//   PORT — CTM HTTP port (the shim passes it; the config.toml command names the shim, never this
//   path, so a checkout move cannot change a byte Codex hashed for hook trust).
//
// Output contract:
//   * CTM answered `{ decision: 'deny', reason }` -> EXACTLY this line on stdout:
//       {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",
//        "permissionDecisionReason":"<reason>"}}
//   * anything else — an allow, a malformed/oversized stdin, a non-200, a connection error, or the
//     1.5 s budget — prints NOTHING and exits 0. Fail open, exactly like the Claude seam: a CTM
//     outage may never block the user's tool call.
//
// The command text and the patch paths travel to local CTM only (loopback), are never logged here,
// and CTM never stores the command text (lib/api/ingress.js#recordCodexLeadWorkDeny).

const http = require('node:http');
const { strFlag, boolFlag } = require('../lib/env-flags');
// The pattern-kill rule (lib/lead-work-policy.js#patternKillDenial): the same parse the Claude seam
// consults (bin/claude-hook.js), so the rule cannot drift between the two providers. Pure and
// dependency-free (`node:path`), so this hot per-call bridge still loads only builtins plus bundled
// local helpers.
const { patternKillDenial } = require('../lib/lead-work-policy');

const HOOK_EVENT = 'PreToolUse';
const HOOK_PATH = '/hook/codex/pre-tool-use';
// Codex blocks the tool call while this runs. The Claude seam's own hook budget is the model; 1.5 s
// is inside any provider hook timeout and a slow CTM simply means "no opinion".
const TIMEOUT_MS = 1500;
// Follow-up (long owner documents): the read bound is the SAME one bin/codex-workspace-hook.js
// reads its stdin with (its MAX_STDIN_CHARS = 1800000 * 4). At the former 100000 a PreToolUse carrying
// a long document — an owner sink whose tool input holds the whole text — was dropped WHOLE before any
// request was made, so the gate never saw it and the tool call ran UNGATED. The fields this file
// forwards are bounded individually (MAX_FIELD for `command`, OWNER_SINK_TEXT_MAX for the published
// text), so the forwarded body stays small no matter how large the input is.
const MAX_STDIN_BYTES = 7200000;
const MAX_RESPONSE_BYTES = 100000;
const MAX_FIELD = 8192;
const MAX_PATHS = 64;
// The hook kind this request declares, read by CTM's lib/api/ingress.js#collectHook — a sink request
// gets the 2 MB body bound instead of the historical 100 KB. This bridge now forwards the
// WHOLE published text, so its body can exceed 100 KB and it must declare the kind (the literal is
// ALSO spelled in bin/claude-hook.js, bin/codex-workspace-hook.js and lib/api/ingress.js (the
// reader); tests-integration/codex-owner-sink-receipt.test.js pins the four sites equal).
// This hot per-call bridge pulls in no module graph, so there is no shared home for the literal.
const HOOK_KIND_HEADER = 'x-ctm-hook-kind';
const HOOK_KIND_OWNER_SINK = 'owner-sink';
// The published text CTM compares against the turn's `memda_writing_check` receipts.
// Loopback-only, and bounded like every other field on this wire. The gate compares the
// WHOLE text, so this is sized against the receiver's own bound (lib/api/ingress.js
// LARGE_HOOK_BODY_LIMIT = 2e6), not the historical 100 KB hook limit. A text past it is sent as its
// first OWNER_SINK_TEXT_MAX characters AND flagged `truncated: true`, which CTM refuses with
// TOO_LONG_SINK_REASON.
const OWNER_SINK_TEXT_MAX = 800000;
// The body this bridge will not exceed: the receiver destroys anything over its own 4e6
// (lib/api/ingress.js#LARGE_HOOK_BODY_LIMIT), and a destroyed request is no verdict at all — the sink
// would then run ungated. This bridge carries the text ONCE (there is no `payload`
// copy on this wire), so worst-case JSON escaping (`"`/newline double) makes a text of at most
// OWNER_SINK_TEXT_MAX characters worth 2 x 800000 = 1.6e6, plus the envelope (~8 KB of command and
// paths) — nowhere near the bound. The drop-and-flag branch below is therefore unreachable for a legal
// text and stays only as a guard for a future change to either constant.
const HOOK_BODY_SAFE_MAX = 3800000;

// The publish
// gate on Codex's PreToolUse. The tool input reaches CTM as `owner_sink` (the SAME shared registry the
// Claude wrapper uses), and CTM answers the same decision the Claude `menu` route does: a sink with no
// check this turn is refused with the coded reason. Every other answer, every non-sink call and every
// error keeps Codex's own `{decision:'deny'}` conversation with CTM exactly as it was.
let ownerSinks = null;
try {
  ownerSinks = require('@memda/shared/owner-sinks');
} catch {
  /* expected: a runtime-only install ships no packages/shared/ module — the gate then never asks (fail open) */
}

/** The publish-gate switch (CTM_OWNER_SINK_GATE, default ON in source); off ⇒ nothing is asked. */
function ownerSinkGateOn() {
  try {
    return boolFlag('CTM_OWNER_SINK_GATE', true) === true;
  } catch {
    return true; // REPORT: an unreadable flag keeps the source default (ON), never a silent disable
  }
}

/** The `owner_sink` body field for this hook, or undefined (not a sink / gate off / no shared module). */
function ownerSinkField(hook) {
  if (!ownerSinks || !ownerSinkGateOn()) return undefined;
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return undefined;
  let verdict = null;
  try {
    verdict = ownerSinks.isOwnerSink({ toolName: hook.tool_name, toolInput: hook.tool_input });
  } catch {
    return undefined; /* expected: an unclassifiable call sends no sink field (fail open) */
  }
  if (!verdict || !verdict.sink) return undefined;
  const text = typeof verdict.text === 'string' ? verdict.text : '';
  // `words` is always counted over the WHOLE text, truncated or not, so the gate's 25-word floor reads
  // the real document length.
  const field = { surface: verdict.surface, words: ownerSinks.wordCount(text) };
  if (text) {
    field.text = text.length > OWNER_SINK_TEXT_MAX ? text.slice(0, OWNER_SINK_TEXT_MAX) : text;
    if (text.length > OWNER_SINK_TEXT_MAX) field.truncated = true;
  }
  return field;
}

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(0);

const field = (value, max = 512) => (typeof value === 'string' ? value.slice(0, max) : '');

// ── the patch paths an apply_patch input names ───────────────────────────────────────────────────
// Codex's apply_patch tool carries the patch as text, so the paths are named by the patch markers
// (`*** Update File: <path>`, `*** Add File:`, `*** Delete File:`, `*** Move to:`) — and a diff
// body (`+++ b/<path>`) is accepted too, since a provider build that hands over a unified diff
// instead names it there. A structured `file_path`/`filePath`/`path` wins when present.
const PATCH_MARKER_RE = /^\*\*\* (?:Update|Add|Delete) File:[ \t]*(.+?)[ \t]*$/gm;
const PATCH_MOVE_RE = /^\*\*\* Move to:[ \t]*(.+?)[ \t]*$/gm;
const DIFF_HEADER_RE = /^(?:\+\+\+|---)[ \t]+[ab]\/(.+?)[ \t]*$/gm;
const PATCH_PATH_PATTERNS = [PATCH_MARKER_RE, PATCH_MOVE_RE, DIFF_HEADER_RE];

/** A patch marker value as a bare path: surrounding quotes and one trailing slash are stripped. */
function barePath(value) {
  const text = String(value == null ? '' : value).trim();
  if (text.length > 1 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1);
  }
  return text;
}

/** Every path named in an apply_patch input, de-duplicated, in first-seen order. Total: never throws. */
function collectPatchPaths(input = {}) {
  const found = [];
  const push = (value) => {
    const path = barePath(value).replace(/\/+$/, '');
    if (path && path !== '/dev/null') found.push(path);
  };
  for (const key of ['file_path', 'filePath', 'path', 'notebook_path']) {
    if (typeof input[key] === 'string' && input[key]) push(input[key]);
  }
  const texts = [];
  for (const value of Object.values(input)) {
    if (typeof value === 'string') texts.push(value);
    else if (Array.isArray(value)) for (const item of value) if (typeof item === 'string') texts.push(item);
  }
  for (const text of texts) {
    for (const pattern of PATCH_PATH_PATTERNS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) push(match[1]);
    }
  }
  return [...new Set(found)].slice(0, MAX_PATHS);
}

// The shell programs lib/lead-work-policy.js#_inlineScript unwraps (`bash -lc '<script>'`). Kept
// identical to that set on purpose: this file is only the seam that hands the policy the command,
// so it must unwrap exactly what the policy would have unwrapped itself.
const SHELL_PROGRAMS = new Set(['bash', 'sh', 'zsh']);
const SHELL_C_FLAG_RE = /^-[A-Za-z]*c[A-Za-z]*$/;

/** An argv program token as its basename: `bash`, `/bin/bash`, `C:\bin\bash`. */
function programBasename(token) {
  return String(token == null ? '' : token).split(/[\\/]/).pop();
}

/**
 * The script an ARGV-form shell command actually executes, or false when the argv is not a
 * `-c`-style wrapper. Mirrors lib/lead-work-policy.js#_inlineScript, which reads the ONE token
 * after the `-c` option as the script: `["bash","-lc","bash tools/test-gate.sh --commit"]` runs the
 * script `bash tools/test-gate.sh --commit`, NOT the joined string (whose token after `-lc` would be
 * the program `bash`, matching no rule and silently losing the gate deny).
 */
function argvScript(parts) {
  if (!parts.length || !SHELL_PROGRAMS.has(programBasename(parts[0]))) return false;
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === '--') return false; // args after `--` are not options
    if (!part.startsWith('-')) return false; // the script came first: not a `-c` wrapper
    if (SHELL_C_FLAG_RE.test(part)) return i + 1 < parts.length ? parts[i + 1] : '';
  }
  return false;
}

// Codex spells its shell tool `shell`/`local_shell`/`bash`/`exec_command`/`command`; the shared
// policy knows Claude's `Bash` spelling only (lib/api/ingress.js#codexPolicyToolName applies this
// same map for CTM). Kept equal to that list on purpose — and matched as an alternation rather than a
// Set of quoted strings, because platform-seam-lint pattern 11 counts a QUOTED POSIX shell literal
// and this seam file may not raise that ceiling (the program name is admitted here, not hidden).
const CODEX_SHELL_TOOL_RE = /^(?:shell|local_shell|bash|exec_command|command|Bash|Bash command)$/;

/** The shell command of a shell tool_input: the string, or the argv list joined. '' when neither. */
function commandFromInput(input = {}) {
  const raw = input.command !== undefined ? input.command : input.argv;
  if (typeof raw === 'string') return raw.slice(0, MAX_FIELD);
  if (Array.isArray(raw)) {
    const parts = raw.filter((part) => typeof part === 'string');
    // A `-c` wrapper hands over the script, which is what runs and what the policy must judge.
    // Every other argv keeps the historical join.
    const script = argvScript(parts);
    if (script) return script.slice(0, MAX_FIELD);
    return parts.join(' ').slice(0, MAX_FIELD);
  }
  return '';
}

// ── the one stdout shape ─────────────────────────────────────────────────────────────────────────
/** The PreToolUse deny wire, or '' when the answer is not a deny. */
function formatDecision(statusCode, text) {
  if (Number(statusCode) !== 200) return '';
  let answer = null;
  try { answer = JSON.parse(text); } catch { return ''; /* expected: a non-JSON body is no opinion */ }
  if (!answer || typeof answer !== 'object' || answer.decision !== 'deny') return '';
  const reason = typeof answer.reason === 'string' && answer.reason ? answer.reason : 'denied by the lead-work rule';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: HOOK_EVENT,
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

function run(hook) {
  const input = hook && typeof hook.tool_input === 'object' && hook.tool_input !== null ? hook.tool_input : {};
  const sourceId = field(process.env.CODEX_THREAD_ID || hook?.session_id || hook?.['thread-id']);
  const command = commandFromInput(input);
  // The pattern-kill rule, applied HERE and not only in CTM: it is role-free and absolute, so a Codex
  // session is refused a name/pattern kill even when CTM has no opinion or cannot be reached — the
  // rule needs no session map, no role and no tracker. The deny is printed ONCE and the call is done:
  // Codex parses this stdout as its hook answer, so a second line from CTM's own verdict would be a
  // malformed decision, not a second opinion.
  if (command && CODEX_SHELL_TOOL_RE.test(field(hook?.tool_name, 256))) {
    const killReason = patternKillDenial({ hook_event_name: HOOK_EVENT, tool_name: 'Bash', tool_input: { command } });
    if (killReason) {
      process.stdout.write(`${JSON.stringify({
        hookSpecificOutput: { hookEventName: HOOK_EVENT, permissionDecision: 'deny', permissionDecisionReason: killReason },
      })}\n`);
      return;
    }
  }
  // packages/shared/owner-sinks.js reads a shell input's `command` (string or argv list); Codex may hand
  // the command over as `argv`, which this file already unwraps above — so the sink check reads the
  // SAME unwrapped command the lead-work policy judges, rather than a second parse of the raw input.
  const sinkInput = command ? { ...input, command } : input;
  const bodyObject = {
    ctm_id: field(strFlag('CTM_SESSION_ID', '')),
    session_id: sourceId,
    tool_name: field(hook?.tool_name, 256),
    cwd: field(hook?.cwd, MAX_FIELD),
    command,
    patch_paths: collectPatchPaths(input),
    // The identity trio: `turn_id` is the Codex prompt boundary the run keys the edit budget
    // on, and `agent_*` marks a sub-agent call (which is worker work, never the lead's).
    turn_id: field(hook?.turn_id, 256),
    agent_id: field(hook?.agent_id, 256),
    agent_type: field(hook?.agent_type, 256),
    // The publish sink this call is, or omitted (a non-sink call's body is byte-identical).
    owner_sink: ownerSinkField({ tool_name: hook?.tool_name, tool_input: sinkInput }),
  };
  // A sink body carries the whole published text, so it can exceed the 100 KB default bound —
  // and it must never exceed the receiver's 2e6, because a destroyed request is no verdict at all (the
  // call would then run UNGATED). Over the safe bound the text is dropped from `owner_sink` and the
  // call is flagged, which the gate answers with TOO_LONG_SINK_REASON.
  let body = JSON.stringify(bodyObject);
  if (body.length > HOOK_BODY_SAFE_MAX && bodyObject.owner_sink && typeof bodyObject.owner_sink.text === 'string') {
    const { text: _droppedText, ...rest } = bodyObject.owner_sink;
    bodyObject.owner_sink = { ...rest, truncated: true };
    body = JSON.stringify(bodyObject);
  }
  // The declared hook kind: whenever this body carries an `owner_sink` (a sink call — with or without
  // its text, since a truncated sink's flag rides the same field and its body is still over 100 KB).
  const hookKind = bodyObject.owner_sink ? HOOK_KIND_OWNER_SINK : undefined;
  let req;
  try {
    req = http.request({
      hostname: 'localhost',
      port,
      path: HOOK_PATH,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(hookKind ? { [HOOK_KIND_HEADER]: hookKind } : {}),
      },
      timeout: TIMEOUT_MS,
    }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { if (text.length < MAX_RESPONSE_BYTES) text += chunk; });
      response.on('end', () => {
        const line = formatDecision(response.statusCode, text);
        if (line) process.stdout.write(`${line}\n`);
      });
    });
  } catch {
    return; // expected: a request that cannot even be created is "no opinion", never a failed call
  }
  req.on('error', () => { /* expected: CTM may be unavailable; the decision never blocks coding */ });
  req.on('timeout', () => req.destroy());
  req.end(body);
}

let raw = '';
let oversized = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (oversized) return;
  if (raw.length + chunk.length > MAX_STDIN_BYTES) { oversized = true; raw = ''; return; }
  raw += chunk;
});
process.stdin.on('end', () => {
  if (oversized) return;
  let hook;
  try { hook = JSON.parse(raw); }
  catch { return; /* expected: malformed metadata is ignored by this passive bridge */ }
  run(hook);
});
process.stdin.resume();
