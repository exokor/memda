'use strict';

const path = require('node:path');

// Claude Code PreToolUse hook integration for CTM's auto-approver.
//
// Instead of screen-scraping the rendered approval widget and injecting keystrokes,
// CTM injects a PreToolUse hook into the Claude sessions it spawns (via
// `claude --settings '<json>'`). Claude then delivers every governed tool call to CTM's
// endpoint with STRUCTURED input ({tool_name, tool_input:{command}, session_id, cwd}),
// and CTM answers with a permissionDecision. This eliminates the parse/quoting/clip/
// TOCTOU failure class of the scrape path; the literal command is handed to us.
//
// The hook is a `type: 'command'` hook running bin/approval-hook-client.js: Claude
// Code treats ANY failure of an `type: 'http'` hook — connection refused, non-2xx, timeout — as
// NON-BLOCKING and runs the tool anyway, so a CTM restart window silently failed every check OPEN.
// The command client keeps the same wire behaviour when CTM answers, and can fail CLOSED (a
// PreToolUse deny) for the safety calls when it cannot — see that file's header for the split.
//
// Proven against claude 2.1.173:
//   - permissionDecision "allow" suppresses the interactive widget entirely;
//   - "ask" falls through to Claude's native prompt (and shows our reason);
//   - a hook ERROR or TIMEOUT degrades to the native prompt (FAIL-CLOSED / safe);
//   - `--settings` MERGES with the user's config rather than replacing it.
//
// This module holds the PURE pieces (settings builder + decision→output mapper) so
// they unit-test without a server. The route wiring lives in server.js.

// Whether to inject the PreToolUse hook into the Claude sessions CTM spawns.
// DEFAULT ON (structured-first): the structured request channel
// is strictly more robust than widget-scrape + keystroke injection (the literal
// command is handed to us; no parse/quoting/clip/TOCTOU failure class) and it
// degrades FAIL-CLOSED to Claude's native prompt if CTM is unreachable or errors.
// Opt OUT with CTM_APPROVAL_HOOK=0 (also accepts false/off/no); any other value
// (including unset) keeps it on. Takes effect on the NEXT Claude spawn.
function hookEnabled(env = {}) {
  const v = String(env && env.CTM_APPROVAL_HOOK != null ? env.CTM_APPROVAL_HOOK : '').trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

function permissionRequestEnabled(env = {}) {
  const value = String(env?.CTM_APPROVAL_HOOK || '').trim().toLowerCase();
  return value === 'permission-request';
}

// Whether the
// `--settings` JSON carries a `PermissionRequest` entry with matcher `AskUserQuestion` — the
// structured ANSWER channel for Claude's question dialogs. DEFAULT ON in source: the entry only
// ever ADDS a structured answer path; an unanswered or expired park falls back to Claude's own
// native dialog, which stays visible and answerable the whole time, so a
// degraded hook costs nothing. Opt OUT with CTM_QUESTION_HOOK=0 (also registered in
// lib/env-flags.js, the one file allowed a raw `process.env.CTM_*` read — tools/flag-lint.js).
// Polarity is the literal `!== '0'`.
function questionHookEnabled(env = {}) {
  return String(env && env.CTM_QUESTION_HOOK != null ? env.CTM_QUESTION_HOOK : '').trim() !== '0';
}

// The most questions one AskUserQuestion call may carry. Anything outside 1..MAX is not a
// question payload CTM recognises (`questions is a 1..4 array`).
const MAX_QUESTION_COUNT = 4;

// Which Claude tools the hook governs (Claude matches tool_name against this regex).
// Bash is where the auto-approval pain is; Edit/Write/Read/Glob/Grep are low-risk and
// our classifier auto-allows them; `mcp__.*` brings MCP tool calls under the same
// cascade (read-only → allow, mutating → human), so their widgets are suppressed too.
// SendMessage: program sessions must not chat cross-session; the hook
// refuses it for program members and answers every other session with the unmapped pass-through ({}).
// AskUserQuestion: a program TL must not ask the
// OWNER — the program guard answers it with a redirect to `memda_program_report`. Like SendMessage it
// is not in CLAUDE_TOOL_TO_CONTEXT, so every non-TL session still gets the unmapped pass-through ({})
// and Claude's native question widget.
const DEFAULT_MATCHER = 'Bash|Edit|Write|Read|Glob|Grep|NotebookEdit|WebFetch|SendMessage|mcp__.*|AskUserQuestion';

// Previously,
// `permissionRequest: true` silently narrowed the PreToolUse hook's matcher to the
// bare string 'Bash' — a hard-safety-floor scope decided implicitly by the
// 'permission-request' mode string, undocumented anywhere. That narrowing is now an
// EXPLICIT, independently-set flag: CTM_APPROVAL_PRETOOLUSE_MATCHER. Unset (or blank)
// resolves to the full DEFAULT_MATCHER — permission-request mode no longer narrows the
// PreToolUse scope on its own; an operator who wants the old narrow-floor behavior sets
// CTM_APPROVAL_PRETOOLUSE_MATCHER=Bash explicitly.
function pretoolUseMatcher(env = {}) {
  const value = String((env && env.CTM_APPROVAL_PRETOOLUSE_MATCHER) || '').trim();
  return value !== '' ? value : DEFAULT_MATCHER;
}

// The hard ceiling on how long a parked (awaiting-human) hook request may
// wait before it gives up and falls through to Claude's native prompt. Exported so
// `createHookApprovalPark`'s default and `buildClaudeHookSettings`'s validation share
// one number instead of two independently-maintained literals drifting apart.
const PARK_DEADLINE_MS = 590000;

// The `type: 'command'` hook's client (bin/approval-hook-client.js). Resolved once at load time from
// THIS file's location, so a checkout whose path contains spaces is still quoted correctly below, and
// the one place that knows the client's name is here (`isSourceApprovalHookSettings` matches on it too).
const APPROVAL_HOOK_CLIENT = path.join(__dirname, '..', 'bin', 'approval-hook-client.js');

/** POSIX single-quote a value for a shell command string (a `'` becomes `'\''`). */
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Does this settings JSON carry CTM's own approval hook? Recognises BOTH shapes: the
 *  `type: 'command'` client (current) and the legacy `type: 'http'` entry (a session already running
 *  from before the change). Used by `freshAgentArgs` to drop CTM's injected `--settings` from a
 *  best-of attempt's argv. A falsy token can match nothing (the token only identifies THIS session). */
function isSourceApprovalHookSettings(value, approvalHookToken) {
  if (!approvalHookToken) return false;
  try {
    const settings = JSON.parse(String(value || ''));
    const entries = Array.isArray(settings?.hooks?.PreToolUse) ? settings.hooks.PreToolUse : [];
    return entries.some((entry) => (Array.isArray(entry?.hooks) ? entry.hooks : []).some((hook) => {
      const command = String(hook?.command || '');
      if (command.includes(APPROVAL_HOOK_CLIENT) || command.includes('approval-hook-client.js')) {
        return command.includes(String(approvalHookToken));
      }
      return String(hook?.url || '').endsWith('/api/approval/hook')
        && String(hook?.headers?.Authorization || '') === `Bearer ${approvalHookToken}`;
    }));
  } catch {
    return false;
  }
}

// Build the `--settings` JSON (string) that wires a PreToolUse command hook back to CTM.
// `port` is CTM's own HTTP port; the hook posts to /api/approval/hook on it.
// timeoutSec is the per-hook budget — kept generous so a parked (awaiting-human)
// request resolves on the structured channel before Claude falls back to its widget.
function buildClaudeHookSettings(port, {
  matcher = DEFAULT_MATCHER, timeoutSec = 600, path = '/api/approval/hook',
  token = '', sandbox = false, permissionRequest = false, questionHook = true,
} = {}) {
  const p = Number(port);
  if (!Number.isFinite(p) || p <= 0) throw new Error('buildClaudeHookSettings: invalid port');
  // The hook's own timeout budget must OUTLIVE the park deadline, or Claude gives up
  // on the hook call and falls back to its native prompt WHILE a request is still parked
  // waiting for a human — a silent race the park's `deadlineMs` alone cannot prevent.
  if (Math.floor(timeoutSec) * 1000 <= PARK_DEADLINE_MS) {
    throw new Error('buildClaudeHookSettings: hook timeout must exceed the park deadline');
  }
  const timeoutMs = Math.max(1000, Math.floor(timeoutSec) * 1000 - 5000);
  const argv = [
    shQuote(process.execPath), shQuote(APPROVAL_HOOK_CLIENT),
    '--port', String(p), '--path', shQuote(path),
    '--timeout-ms', String(timeoutMs),
  ];
  // A per-session bearer token so only THIS CTM-spawned session can drive a
  // decision through the (localhost, otherwise-unauthenticated) endpoint. Validated
  // server-side against the session's stored token; a mismatch fails closed. It rides the
  // command line (already inside the `--settings` argv), never stdout/stderr.
  if (token) argv.push('--token', shQuote(token));
  const hook = { type: 'command', command: argv.join(' '), timeout: Math.max(1, Math.floor(timeoutSec)) };
  const settings = permissionRequest
    ? {
        hooks: {
          // PreToolUse scope is `matcher` (CTM_APPROVAL_PRETOOLUSE_MATCHER,
          // default the full list) — no longer hardcoded to 'Bash' by permission-request
          // mode alone.
          PreToolUse: [{ matcher, hooks: [{ ...hook }] }],
          // The full-matcher PreToolUse/PermissionRequest pair already covers
          // AskUserQuestion, so the question entry is NOT duplicated here.
          PermissionRequest: [{ matcher, hooks: [{ ...hook }] }],
        },
      }
    : { hooks: { PreToolUse: [{ matcher, hooks: [hook] }] } };
  // Every CTM-spawned Claude gets a `PermissionRequest` entry scoped to JUST
  // AskUserQuestion while the approval hook is not already driving a full-matcher
  // PermissionRequest (permission-request mode above). It is a SEPARATE entry so the question
  // channel never widens what the approval path governs.
  if (!permissionRequest && questionHook) {
    settings.hooks.PermissionRequest = [{ matcher: 'AskUserQuestion', hooks: [{ ...hook }] }];
  }
  // The SELF-CONTAINED
  // terminal-first release. The global ~/.claude hooks that carry `PostToolUse` / `PostToolUseFailure`
  // are pinned to ONE port, so a session spawned by a DIFFERENT CTM (a dev instance, another install)
  // never delivers them to the CTM that actually holds the park — the release then never fires and the
  // phone keeps a dead, fillable form for the whole park deadline. Scoping these two entries to the
  // ask's OWN call makes every CTM-spawned session post the AskUserQuestion return to ITS OWN
  // `/api/approval/hook` (handleApprovalHook releases the park and answers `{}`), independent of the
  // global config. Added only with the question hook on — absent under `CTM_QUESTION_HOOK=0`, and in
  // permission-request mode too (the PreToolUse/PermissionRequest pair there never carries PostToolUse).
  if (questionHook) {
    settings.hooks.PostToolUse = [{ matcher: 'AskUserQuestion', hooks: [{ ...hook }] }];
    settings.hooks.PostToolUseFailure = [{ matcher: 'AskUserQuestion', hooks: [{ ...hook }] }];
  }
  // EVERY CTM-spawned
  // Claude — in both hook modes above — carries Claude Code's `PermissionDenied` event on the SAME
  // command hook. It fires on every auto-mode denial, INCLUDING one with no classifier verdict (which
  // draws no dialog and so is invisible to the shadow approver), and its payload carries the exact
  // `tool_name` / `tool_input` / `tool_use_id` / `reason`. matcher `*` is the catch-all spelling: the
  // event is not a tool-name match — a denial can be about any tool CTM does not pre-approve.
  settings.hooks.PermissionDenied = [{ matcher: '*', hooks: [{ ...hook }] }];
  // Enable Claude Code's built-in OS-level Bash sandbox (macOS
  // Seatbelt / Linux bubblewrap) so an auto-approved command is CONTAINED — writes
  // limited to the cwd + temp, network gated. CTM cannot sandbox execution it does not
  // own; this turns on Claude's native sandbox via the settings we already inject.
  // `sandbox === true` → safe default (enabled; keeps the unsandboxed-fallback escape
  // hatch and warns-not-fails if unavailable). Or pass a full sandbox config object.
  if (sandbox) settings.sandbox = (sandbox === true) ? { enabled: true } : sandbox;
  return JSON.stringify(settings);
}

// Check that a request's Authorization header matches the session's expected hook
// token. A plain string compare (not constant-time) — the token only gates a
// same-machine, per-session approval decision over localhost, so a timing side channel
// is not in scope. Returns true when no token is required (backward-compatible:
// sessions launched before tokens, or non-hook sessions, are not rejected).
function hookTokenOk(expectedToken, authorizationHeader) {
  if (!expectedToken) return true; // nothing to enforce
  return String(authorizationHeader || '') === `Bearer ${expectedToken}`;
}

// Map our shared decideApproval() result to a Claude PreToolUse hook output object.
// decideApproval returns { decision: 'allow' | 'ask', decidedBy, riskLevel, reason, ... }.
//   - 'allow'                       -> permissionDecision 'allow'  (widget suppressed)
//   - 'ask' from the blocklist      -> permissionDecision 'deny'   (hard refuse + tell the model why)
//   - 'deny' (any decidedBy)        -> permissionDecision 'deny'   (lead-work policy; never parked)
//   - 'ask' otherwise (escalation)  -> permissionDecision 'ask'    (the native widget answers;
//                                       with the widget off CTM parks instead and returns allow/deny)
// Returns the object Claude expects under hookSpecificOutput, plus our internal
// `_route` tag ('allow'|'deny'|'ask') so the caller can decide whether to park.
function mapDecisionToHookOutput(d) {
  const decision = d && d.decision;
  const reason = (d && d.reason) || '';
  if (decision === 'allow') {
    return { _route: 'allow', permissionDecision: 'allow', permissionDecisionReason: reason || 'Auto-approved by CTM' };
  }
  // Everything else is "not auto-approved". A blocklist hit is an objective refusal.
  if (d && d.decidedBy === 'blocklist') {
    return { _route: 'deny', permissionDecision: 'deny', permissionDecisionReason: reason || 'Blocked by CTM dangerous-command blocklist' };
  }
  // An explicit `decision:'deny'` is a terminal refusal too — the lead-work
  // policy (decidedBy:'policy') returns one for the long-command and self-edit-budget rules.
  // `isObjectiveEscalation` already treats it as objective, so it must NOT fall through to the
  // park branch below (an autonomous lead never answers a park). The reason rides through
  // verbatim so the model sees the policy's instruction text.
  if (decision === 'deny') {
    return { _route: 'deny', permissionDecision: 'deny', permissionDecisionReason: reason || 'Denied by CTM policy' };
  }
  return { _route: 'ask', permissionDecision: 'ask', permissionDecisionReason: reason || 'CTM routed this to manual review' };
}

// A controller correction: the ONE exported predicate for "this ask is an OBJECTIVE
// refusal that must never be deferred to the session's permission_mode or bypass-allowed,
// in ANY mode" — the blocklist/user-deny/permission-rules/policy decidedBy values, an
// explicit decision:'deny', and the protected-path-write heuristic (decidedBy:
// 'heuristic', reasonCode: 'protected_path_write', which decidePause can also return on a
// verifier ask). Both the route (lib/claude-approval-hook-route.js) and the tests key off
// this single list so it is never duplicated/drifted between the two.
function isObjectiveEscalation(decision) {
  const d = decision || {};
  if (d.decision === 'deny') return true;
  if (d.reasonCode === 'protected_path_write') return true;
  return d.decidedBy === 'blocklist' || d.decidedBy === 'user-deny'
    || d.decidedBy === 'permission-rules' || d.decidedBy === 'policy';
}

// Given Claude's own `permission_mode` (payload.permission_mode, copied
// to context.permissionMode) and a non-objective 'ask' escalation, decide how CTM's
// PreToolUse hook honours the session's mode instead of always parking for a human:
//   - 'bypassPermissions' -> 'allow'  (the session itself already bypasses all permission
//                                      checks; CTM parking here would be MORE restrictive
//                                      than the mode the human chose)
//   - 'auto' | 'acceptEdits' | 'dontAsk' -> 'pass' (empty hook body -> Claude's own native
//                                      permission flow decides; CTM defers rather than
//                                      double-gating)
//   - 'default' | 'plan' | '' | anything else -> 'park' (unchanged: CTM parks for a human)
// Defensive: an objective escalation (see isObjectiveEscalation) always parks here too, even
// though every caller is expected to guard on isObjectiveEscalation BEFORE calling this —
// belt-and-suspenders so a future caller that forgets the guard fails safe, not open.
function escalationRouteForMode(permissionMode, decision) {
  if (isObjectiveEscalation(decision)) return 'park';
  switch (permissionMode) {
    case 'bypassPermissions': return 'allow';
    case 'auto':
    case 'acceptEdits':
    case 'dontAsk': return 'pass';
    default: return 'park';
  }
}

// Wrap a hookSpecificOutput payload into the full hook response body.
function hookResponseBody(output) {
  const { _route, ...rest } = output || {};
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', ...rest } };
}

function _permissionSuggestions(value) {
  if (!Array.isArray(value)) return [];
  const types = new Set(['addRules', 'replaceRules', 'removeRules', 'setMode']);
  const destinations = new Set(['session', 'localSettings', 'projectSettings', 'userSettings']);
  const behaviors = new Set(['allow', 'deny', 'ask']);
  const result = [];
  for (const candidate of value.slice(0, 8)) {
    if (!candidate || typeof candidate !== 'object' || !types.has(candidate.type)) continue;
    if (!destinations.has(candidate.destination)) continue;
    if (candidate.type === 'setMode') {
      const mode = String(candidate.mode || '').slice(0, 80);
      if (mode) result.push({ type: 'setMode', mode, destination: candidate.destination });
      continue;
    }
    if (!behaviors.has(candidate.behavior) || !Array.isArray(candidate.rules)) continue;
    const rules = candidate.rules.slice(0, 32).map(rule => ({
      toolName: String(rule?.toolName || '').slice(0, 128),
      ...(rule?.ruleContent ? { ruleContent: String(rule.ruleContent).slice(0, 500) } : {}),
    })).filter(rule => rule.toolName);
    if (rules.length) {
      result.push({
        type: candidate.type,
        behavior: candidate.behavior,
        destination: candidate.destination,
        rules,
      });
    }
  }
  return result;
}

function mapDecisionToPermissionRequestOutput(decision, options = {}) {
  const reason = String(decision?.reason || '');
  if (decision?.decision === 'allow') {
    const output = { _route: 'allow', decision: { behavior: 'allow' } };
    if (options.updatedInput && typeof options.updatedInput === 'object') {
      output.decision.updatedInput = { ...options.updatedInput };
    }
    const suggestions = _permissionSuggestions(options.permissionSuggestions);
    const index = Number(options.selectedSuggestionIndex);
    if (Number.isInteger(index) && index >= 0 && suggestions[index]) {
      output.decision.updatedPermissions = [suggestions[index]];
    }
    return output;
  }
  if (decision?.decision === 'deny' || decision?.decidedBy === 'blocklist') {
    return {
      _route: 'deny',
      decision: {
        behavior: 'deny',
        message: reason || 'Blocked by CTM hard safety floor',
        interrupt: decision?.decidedBy === 'blocklist',
      },
    };
  }
  return { _route: 'ask' };
}

function permissionRequestHookResponseBody(output) {
  if (!output || output._route === 'ask') return {};
  const { _route, ...rest } = output;
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', ...rest } };
}

// ---- The structured AskUserQuestion channel --------------------------------------------------------

// The questions from a PermissionRequest hook payload, verbatim fields only. Returns null
// for everything that is not an AskUserQuestion call carrying a 1..MAX_QUESTION_COUNT question
// array, so every other tool keeps its existing path untouched.
function questionContextFromHookPayload(payload) {
  if (!payload || payload.tool_name !== 'AskUserQuestion') return null;
  const raw = payload.tool_input && payload.tool_input.questions;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_QUESTION_COUNT) return null;
  return {
    questions: raw.map((q) => ({
      question: String((q && q.question) || ''),
      header: String((q && q.header) || ''),
      multiSelect: !!(q && q.multiSelect),
      options: Array.isArray(q && q.options) ? q.options.map((o) => ({
        label: String((o && o.label) || ''),
        description: String((o && o.description) || ''),
      })) : [],
    })),
  };
}

// Validate the phone's answers before CTM ever emits `allow`. `allow` without a usable
// `answers` object leaves Claude waiting (the DEV article's caveat), so this is the gate.
//   - keys must equal the question texts exactly;
//   - every question is answered;
//   - a value is a non-empty string after trim;
//   - single-select is one option label or free text;
//   - multi-select is option labels plus at most one free-text part, joined by ", ".
// Returns { ok: true, answers: <normalised> } | { ok: false, error: 'answers_*' }.
function validateQuestionAnswers(questions, answers) {
  if (!Array.isArray(questions) || questions.length < 1) return { ok: false, error: 'answers_invalid' };
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return { ok: false, error: 'answers_invalid' };
  const known = new Set(questions.map((q) => String((q && q.question) || '')));
  for (const key of Object.keys(answers)) {
    if (!known.has(key)) return { ok: false, error: 'answers_unknown_question' };
  }
  if (Object.keys(answers).length !== questions.length) {
    return { ok: false, error: 'answers_incomplete' };
  }
  const clean = {};
  for (const q of questions) {
    const text = String((q && q.question) || '');
    const raw = answers[text];
    if (raw == null) return { ok: false, error: 'answers_incomplete' };
    const value = String(raw).trim();
    if (!value) return { ok: false, error: 'answers_invalid' };
    const labels = new Set((q.options || []).map((o) => String((o && o.label) || '')));
    if (q.multiSelect) {
      const parts = value.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
      if (!parts.length) return { ok: false, error: 'answers_invalid' };
      let freeText = 0;
      for (const part of parts) if (!labels.has(part)) freeText += 1;
      // Option labels plus AT MOST ONE free-text part; a value with two unknown parts is a shape
      // the TUI cannot have produced.
      if (freeText > 1) return { ok: false, error: 'answers_invalid' };
      clean[text] = parts.join(', ');
    } else {
      clean[text] = value;
    }
  }
  return { ok: true, answers: clean };
}

// The exact PermissionRequest response body that ANSWERS the question —
// `decision.updatedInput` with the questions CTM was handed and the validated answers.
function questionAnswerOutput(questions, answers) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow', updatedInput: { questions, answers } },
    },
  };
}

// The process-wide structured-question park handle. Its Map/promise/timeout mechanics are the
// SAME `createHookApprovalPark` above; the server installs the live instance at boot
// (server/init/09.js) beside `S._hookApprovalPark`, and the boot's `onTimeout` clears the wait
// state. It is a module-level holder — rather than a per-call injected dep — because THREE call
// sites hold different objects and no single one can see the others: the hook handler
// (lib/api/permissions.js, which has `_deps.approvalHook`), the resolver
// (lib/claude-approval-hook-route.js) and the phone's `select_choice` handler
// (lib/api/remote-sessions/parts/02-functions.js, which has only the session record). A process
// that never installed one (a pure unit test) simply resolves no park — never a throw.
let _questionPark = null;
let _onQuestionPark = null;
let _onQuestionRelease = null;
const _questionForms = new Map(); // sessionId -> { requestId, expiresAt, questions }

/** Install the live question park (server/init/09.js). `onPark(sessionId)` runs right after a park
 *  OPENS — the server uses it to force one terminal-tail frame so the phone learns the form even
 *  though the park itself writes nothing to the PTY. `onRelease(sessionId)` runs on every RESOLVE
 *  (phone answer, terminal-first, ingress release) for the same reason: the frame the phone last
 *  saw advertised the form, so one more frame must tell it the question is settled. Returns the park
 *  so the caller can keep `S._hookQuestionPark`. */
function installQuestionPark(park, { onPark = null, onRelease = null } = {}) {
  _questionPark = park;
  _onQuestionPark = typeof onPark === 'function' ? onPark : null;
  _onQuestionRelease = typeof onRelease === 'function' ? onRelease : null;
  return park;
}

/** One best-effort tail frame after a release. Same contract as the park-time flush: a tail that
 *  cannot flush must never fail the release. */
function _flushQuestionRelease(key) {
  if (!_onQuestionRelease) return;
  try { _onQuestionRelease(key); } catch (error) { void error; /* expected: the tail flush is best-effort; a throw here must not fail the release */ }
}

/** The live question FORM for a session, or null. Read by the tail builder and the answer path. */
function questionFormFor(sessionId) {
  return _questionForms.get(String(sessionId || '')) || null;
}

/** Drop the live question form for a session (resolve, terminal-first, or deadline). */
function clearQuestionForm(sessionId) { _questionForms.delete(String(sessionId || '')); }

/** Park an AskUserQuestion PermissionRequest. Records the live form the tail ships, then holds the
 *  request in the installed park. Resolves to `{ answers }` (phone answered) or a non-answer
 *  ('pass'/'ask' — terminal answered first, or the deadline elapsed). */
function parkQuestion(sessionId, questions, { now = Date.now, deadlineMs = PARK_DEADLINE_MS } = {}) {
  if (!_questionPark) return Promise.resolve('pass');
  const key = String(sessionId || '');
  const requestId = 'hookquestion-' + now() + '-' + Math.random().toString(36).slice(2, 8);
  _questionForms.set(key, { requestId, expiresAt: now() + deadlineMs, questions });
  // A parked question writes NOTHING to the PTY, so no output-driven tail flush would carry the
  // new form to the phone. Ask the server for one frame (best-effort — a tail that cannot flush
  // must never fail the park).
  if (_onQuestionPark) {
    try { _onQuestionPark(key); } catch (error) { void error; /* expected: the tail flush is best-effort; a throw here must not fail the park */ }
  }
  return _questionPark.park(key, requestId);
}

/** Resolve the live question park for a session: `{ answers }` from the phone, or the string
 *  `'pass'` (terminal-first / ingress release / deadline). Returns the resolved entry, or null when
 *  nothing was parked, or the `requestId` is not the live one (already answered in the terminal, or
 *  expired). Always clears the live form AND asks the server for one tail frame on success, so the
 *  phone stops showing a form for a question that is already settled. */
function resolveQuestionPark(sessionId, value, expectedRequestId = '') {
  if (!_questionPark) return null;
  const key = String(sessionId || '');
  const resolved = _questionPark.resolve(key, value, expectedRequestId);
  if (resolved) { _questionForms.delete(key); _flushQuestionRelease(key); }
  return resolved;
}

/** The live question park's requestId for a session ('' when none), for the answer path's match. */
function pendingQuestionRequestId(sessionId) {
  if (!_questionPark || typeof _questionPark.pendingRequestId !== 'function') return '';
  return _questionPark.pendingRequestId(String(sessionId || '')) || '';
}

// The INGRESS-side terminal-first release
// — the PRIMARY one. `/api/approval/hook` (lib/api/permissions.js#handleApprovalHook) only ever sees
// `PreToolUse` + `PermissionRequest`. The ask the phone is answering IS a `PermissionRequest`,
// but the call it belongs to then RETURNS with no further event on that endpoint — and a Claude that
// answers the native dialog, replies in plain text and ends its turn sends no further `PreToolUse`
// either. Every other event arrives on `/hook/claude/<event>` (lib/api/ingress.js#handleClaudeHook),
// which calls `releaseQuestionParkForHookPayload` for each payload; without it such a park stayed live
// for the whole deadline (590 s), the phone showing a form for a settled question. The classification
// is pure and lives here rather than in the route file, which sits exactly AT its 1500-line
// `maxFileLines` cap (tools/file-size-lint.js).
const QUESTION_RELEASE_EVENTS = Object.freeze(['Stop', 'UserPromptSubmit']);

/** Does this hook payload prove that a parked AskUserQuestion is already settled? `PostToolUse` /
 *  `PostToolUseFailure` count only for the ask's OWN call — Claude Code emits them as that call
 *  returns, which is exactly when the terminal answer (or the program-guard denial) has landed —
 *  and `Stop` / `UserPromptSubmit` are the two session-level events that end a turn the dialog was
 *  answered in without a further tool call. A `PostToolUse` of any other tool settles nothing. Matched
 *  on `hook_event_name` (the wrapper's own field, as in `contextFromHookPayload`), tool name EXACT. */
function isQuestionReleaseEvent(payload) {
  const event = String((payload && payload.hook_event_name) || '');
  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    return String((payload && payload.tool_name) || '') === 'AskUserQuestion';
  }
  return QUESTION_RELEASE_EVENTS.includes(event);
}

/** Release a session's live question park to `'pass'` — the hook's reply is `{}`, exactly like
 *  the deadline, and `resolveQuestionPark` clears the form and asks for one tail frame. `true` when a
 *  park was actually resolved; a NO-OP (false, and no second frame) when nothing is parked, which is
 *  the phone-answer and the deadline case, so the release can never disturb a phone answer.
 *  Best-effort by contract: the route wraps the call. */
function releaseQuestionParkForHookPayload(payload) {
  const sessionId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
  if (!sessionId || !isQuestionReleaseEvent(payload)) return false;
  return Boolean(resolveQuestionPark(sessionId, 'pass'));
}

function mapDecisionToPreToolFloorOutput(decision) {
  if (decision?.decision !== 'deny' && decision?.decidedBy !== 'blocklist') return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: decision.reason || 'Blocked by CTM hard safety floor',
    },
  };
}

// Map a Claude PreToolUse payload's tool_name + tool_input to the context object the
// approver cascade expects. Claude tools: Bash -> command; Edit/Write/Read -> file path.
const CLAUDE_TOOL_TO_CONTEXT = {
  Bash: (ti) => ({ toolName: 'Bash command', command: String((ti && ti.command) || '') }),
  Edit: (ti) => ({ toolName: 'Edit', command: String((ti && ti.file_path) || '') }),
  Write: (ti) => ({ toolName: 'Write', command: String((ti && ti.file_path) || '') }),
  MultiEdit: (ti) => ({ toolName: 'MultiEdit', command: String((ti && ti.file_path) || '') }),
  NotebookEdit: (ti) => ({ toolName: 'NotebookEdit', command: String((ti && ti.notebook_path) || '') }),
  Read: (ti) => ({ toolName: 'Read', command: String((ti && ti.file_path) || '') }),
  Glob: (ti) => ({ toolName: 'Glob', command: String((ti && ti.pattern) || '') }),
  Grep: (ti) => ({ toolName: 'Grep', command: String((ti && ti.pattern) || '') }),
  WebFetch: (ti) => ({ toolName: 'WebFetch', command: String((ti && ti.url) || '') }),
};

// MCP tool calls (tool_name `mcp__<server>__<tool>`) carry their args in tool_input.
// Serialize a compact descriptor so reviewWithHeuristics (which keys on the tool name
// for read-only-vs-mutating) and the verifier both have the full call to judge.
function _mcpContext(toolName, toolInput) {
  let args = '';
  try { args = JSON.stringify(toolInput || {}); } catch { args = ''; }
  if (args === '{}') args = '';
  const command = args ? `${toolName} ${args}`.slice(0, 2000) : toolName;
  return { toolName, command };
}

// The reason code logged
// (once per tool name) when contextFromHookPayload cannot map a Claude tool_name to a
// context. Reused by the caller (server.js's /api/approval/hook route) so the value
// isn't duplicated by hand.
const UNMAPPED_TOOL_REASON_CODE = 'provider_not_approved';

function contextFromHookPayload(payload) {
  const toolName = payload && payload.tool_name;
  const toolInput = (payload && payload.tool_input) || {};
  const cwd = String((payload && payload.cwd) || '');
  const mapper = CLAUDE_TOOL_TO_CONTEXT[toolName];
  let base;
  let unmapped = false;
  if (toolName === 'Artifact') {
    // Artifact publishes a local file to a claude.ai web page — network egress of
    // local content plus a shareable page, so it is never blanket-approved. The
    // rendered file is an ephemeral per-session scratchpad path, so trust is
    // scoped to the PROJECT dir (cwd): command = cwd so the suggested
    // Artifact(<cwd>) rule and a future matchPermission both key on the same
    // stable value (parity with Claude's own "don't ask again for Artifact
    // commands in <dir>"). The actual file rides along in `files`/`fullContext`
    // so the human still sees what is being published on the first prompt.
    const file = String((toolInput && toolInput.file_path) || '');
    base = { toolName: 'Artifact', command: cwd || file, files: file ? [file] : [], fullContext: file || cwd };
  } else if (mapper) base = mapper(toolInput);
  else if (/^(?:mcp__|plugin:)/i.test(String(toolName || ''))) base = _mcpContext(toolName, toolInput);
  else {
    // An unrecognized tool_name has no literal command to evaluate — previously
    // this fell through to command:'' and was still handed to decideApproval(),
    // i.e. the kernel ran a real approval decision against an empty command string.
    // `unmapped: true` lets the caller (resolveClaudeApprovalHookResponse /
    // server.js's hook route) short-circuit to a pass-through BEFORE the kernel runs —
    // so the kernel never runs on an empty command string.
    base = { toolName: toolName || 'Unknown', command: '' };
    unmapped = true;
  }
  return {
    cwd,
    ...base,
    warning: '',
    fullContext: base.fullContext || base.command,
    hookEventName: String(payload?.hook_event_name || 'PreToolUse').slice(0, 80),
    permissionSuggestions: _permissionSuggestions(payload?.permission_suggestions),
    unmapped,
    permissionMode: String(payload?.permission_mode || '').slice(0, 40),
    description: String(payload?.tool_input?.description || '').slice(0, 200),
    // Claude Code sends agent_type only for sub-agent tool calls; main-thread
    // calls yield ''. The hook-park record forwards it as the "requester" fact.
    agentType: String(payload?.agent_type || '').slice(0, 80),
  };
}

// Park manager: the Map + promise + timeout mechanics for holding a
// hook request open while a human decides. Pure of CTM internals — the server
// injects the card raise/clear as side effects (onTimeout) and decides the requestId.
// park() resolves to 'allow' | 'deny' (resolve() called) or 'ask' (deadline elapsed).
// One parked request per session; a second park() hands the prior one to 'ask' (the
// native-widget fallback) so a request is never silently dropped.
function createHookApprovalPark({ deadlineMs = PARK_DEADLINE_MS, onTimeout, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const map = new Map(); // sessionId -> { resolve, requestId, timer, createdAt }
  function park(sessionId, requestId) {
    const existing = map.get(sessionId);
    if (existing) {
      map.delete(sessionId);
      if (existing.timer) clearTimer(existing.timer);
      try { existing.resolve('ask'); } catch { /* prior awaiter gone */ }
    }
    return new Promise((resolve) => {
      // Register the entry BEFORE arming the timer so the timeout callback always sees
      // it — a synchronous timer (tests) would otherwise fire before the map.set and
      // find nothing, never resolving. (Real setTimeout is async, but this is the
      // correct invariant regardless.)
      const entry = { resolve, requestId, timer: null, createdAt: now() };
      map.set(sessionId, entry);
      entry.timer = setTimer(() => {
        const cur = map.get(sessionId);
        if (!cur || cur.requestId !== requestId) return;
        map.delete(sessionId);
        try { if (typeof onTimeout === 'function') onTimeout(sessionId, requestId); } catch { /* never break the resolve */ }
        resolve('ask');
      }, deadlineMs);
      if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
    });
  }
  function resolve(sessionId, decision, expectedRequestId = '') {
    const p = map.get(sessionId);
    if (!p) return null;
    if (expectedRequestId && String(p.requestId || '') !== String(expectedRequestId)) return null;
    map.delete(sessionId);
    if (p.timer) clearTimer(p.timer);
    try { p.resolve(decision); } catch { /* awaiter gone */ }
    return p;
  }
  return {
    park,
    resolve,
    has: (sessionId) => map.has(sessionId),
    size: () => map.size,
    // The requestId of the currently-live park for `sessionId`, or '' when none is
    // parked. Lets a caller outside this module (the Pending-tab resolve path) match
    // a specific approval_decisions row against the live park WITHOUT reaching into
    // the Map itself — the accessor is the only surface this module exposes.
    pendingRequestId: (sessionId) => {
      const entry = map.get(sessionId);
      return entry ? String(entry.requestId || '') : '';
    },
  };
}

// Pure decision for the Pending-tab resolve path: does resolving approval_decisions
// row `rowId` for a session mean answering that session's LIVE hook park, and if so,
// with what runtime-approval-executor input? Returns null when it does NOT — either
// there is no live park, the row isn't the park's own row (a stale/different row), or
// the requested decision isn't one the hook path understands (e.g. 'dismissed', which
// the caller already short-circuits before reaching here). The caller supplies
// `parkRowId`/`parkRequestId` (its own live-park bookkeeping); this function never
// touches server/session state itself, so it unit-tests without a park instance.
// SAFETY: returning null here must fall through to the ordinary expire path — never
// guess an approval_id when the row isn't verifiably the live park's own row.
function resolveLiveHookParkAction({ rowId, decision, parkRowId, parkRequestId }) {
  if (!parkRequestId) return null;
  if (parkRowId == null || Number(parkRowId) !== Number(rowId)) return null;
  const hookDecision = decision === 'denied' ? 'deny' : decision === 'approved' ? 'allow' : null;
  if (!hookDecision) return null;
  return { approvalId: `hook:${parkRequestId}`, decision: hookDecision };
}

// Shape the approval_decisions row for a parked hook escalation — parity with
// the scrape path's escalation records so the Permission "Pending" tab stays
// populated as sessions migrate to the hook. `parts` is the operative-command
// parse (approval-agent escalationCommandParts) so the row titles with the
// COMMAND, not a reason label. Pure: the caller owns the DB write.
function escalationRecordFromPark(sessionId, context, decision, label, parts) {
  const p = parts || {};
  return {
    sessionId,
    toolName: (context && context.toolName) || '',
    commandSummary: p.title || String(label || '').slice(0, 160) || 'command',
    fullContext: String((context && (context.fullContext || context.command)) || '').slice(0, 2000),
    warning: (context && context.warning) || '',
    decision: 'escalated',
    reasoning: (decision && decision.reason) || 'Escalated by the approval hook',
    decidedBy: (decision && decision.decidedBy) || 'hook',
    riskLevel: (decision && decision.riskLevel) || 'medium',
    commandSignature: p.signature || '',
    reasonCode: String((decision && decision.reasonCode) || ''),
    resultReason: String((decision && decision.reason) || '').slice(0, 300),
  };
}

module.exports = {
  DEFAULT_MATCHER,
  PARK_DEADLINE_MS,
  APPROVAL_HOOK_CLIENT,
  shQuote,
  isSourceApprovalHookSettings,
  hookEnabled,
  buildClaudeHookSettings,
  permissionRequestEnabled,
  questionHookEnabled,
  MAX_QUESTION_COUNT,
  pretoolUseMatcher,
  hookTokenOk,
  mapDecisionToHookOutput,
  isObjectiveEscalation,
  escalationRouteForMode,
  hookResponseBody,
  contextFromHookPayload,
  createHookApprovalPark,
  resolveLiveHookParkAction,
  mapDecisionToPermissionRequestOutput,
  permissionRequestHookResponseBody,
  questionContextFromHookPayload,
  validateQuestionAnswers,
  questionAnswerOutput,
  installQuestionPark,
  questionFormFor,
  clearQuestionForm,
  parkQuestion,
  resolveQuestionPark,
  pendingQuestionRequestId,
  QUESTION_RELEASE_EVENTS,
  isQuestionReleaseEvent,
  releaseQuestionParkForHookPayload,
  mapDecisionToPreToolFloorOutput,
  escalationRecordFromPark,
  UNMAPPED_TOOL_REASON_CODE,
};
