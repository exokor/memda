'use strict';

// the PreToolUse push guard for program lanes.
//
// WHAT THIS IS. One question, asked at Claude's PreToolUse menu route (lib/api/permissions.js's
// `handleApprovalHook` → POST /api/approval/hook) for Bash and WebFetch tool calls: may THIS session
// make THIS call? Three answers, in the order the route needs them:
//
//   1. `isAgentGrantDecisionCall` — an agent driving the OWNER-ONLY grant routes
//      (`/api/programs/grants/<id>/approve|deny|card`) with curl or WebFetch. The approval is
//      the owner clicking their own card, never an agent's call — denied in EVERY session, program or
//      not, so a lane cannot mint its own go.
//   2. `isSessionInputCall` — a program session calling the raw session-input routes
//      (`/api/sessions/<id>/input`, `/submit-prompt`). This is the residual: those
//      writes carry no prompt-text ledger row, so a lane that could type into the EM's PTY could
//      manufacture the owner-words evidence. Denied for program sessions only.
//   3. `parseGitPush` + `decidePush` — a `git push` by a program TL. Allowed only when an
//      active, unexpired `git_push` grant held by THAT lane matches the push exactly (remote URL,
//      destination ref, source sha). A force/bulk push is NEVER grantable; a local path or `file://`
//      remote is not a public push and is not this guard's business.
//   4. `isCrossSessionMessageCall` — Claude Code's `SendMessage` peer chat out of a
//      program session. Refused for program sessions only; the caller gates it on CTM_SUPER_AGENT.
//   5. `isOwnerQuestionCall`
//      Claude Code's `AskUserQuestion`. A TL asks
//      its EM (`memda_program_report`), never the owner, gated on CTM_PROGRAM_TL_DECISIONS; a
//      program EM is refused too (the dialog holds its session) unless CTM_PROGRAM_EM_ASK_GUARD=0.
//
// PURITY. `parseGitPush` is pure text: the repo's one shell tokenizer (lib/command-targets.js) over the
// clause text up to the first shell control operator (`pushArgumentText` — the tokenizer alone cannot
// see operators, so `git push <url> <sha>:refs/heads/main 2>&1` read the redirect as a second refspec).
// `decidePush` is pure apart from the INJECTED `resolve` (`{remoteUrl, revParse, defaultPushRef}`),
// which the caller wires to git reads in the session cwd — so a unit test drives every branch from a
// plain object and never spawns a process. `decidePush` is `async` and awaits those three: the reads
// are process launches, and a SYNC git read here would block CTM's single event loop for every session
// (up to the caller's 3 s budget each). The guard does NOT consume a grant: the lane consumes it
// via `program_grant_consume` after a successful push. It never mints authority either — a
// missing, expired or mismatched grant is a DENIAL carrying the text that sends the agent to the EM,
// never a prompt asking the owner to confirm in this session (the anti-goal).
//
// FAIL CLOSED. An unresolvable remote or revision is `push_target_unresolved`, never an allow: an
// unresolved target cannot be compared to a grant, and "cannot compare" must not read as "matches".
// What that word means is narrow on purpose: a refspec source that carries the full object id is
// resolved by the text itself (`literalSha`) and is never sent to a read, so the refusal is reserved
// for a NAME the repository really cannot answer — never for a read that failed to run.

const os = require('node:os');
const path = require('node:path');
const { shellTokens } = require('../command-targets');
const { targetMatches, standingGrantsEnabled, isStandingTarget, normalizeRemoteUrl, toGrantRow } = require('./grants');
// The ONE canonicalizer, moved out of this file and grants.js into a leaf module
// that requires neither (this file already requires grants.js, so a shared module requiring either
// would cycle). `normalizeRef` below stays exported — it is now a delegation, not a second rule.
const { canonicalRef, canonicalRemoteUrl, mismatchField } = require('./ref-canonical');
// The switch, registered and read in the one module that owns the program guard flags
// (lib/program/tl-decisions-flag.js, beside CTM_PROGRAM_EM_ASK_GUARD), so the read is a canonical
// accessor call rather than a raw `process.env.CTM_*` read (tools/flag-lint.js). Aliased so the exported
// wrapper below keeps the doc's `env`-taking signature.
const { emAskConvertEnabled: emAskConvertFlag } = require('./tl-decisions-flag');

// The grants feature flag (lib/api/programs.js GRANTS_FLAG_NAME). The CALLER reads it through
// lib/env-flags.js (never `process.env` raw — lint/flag-read.config.json); the name lives here so the
// two modules cannot drift apart. Off = `pass` for pushes (today's behaviour); the owner-only-route
// deny is flag-independent (this is defence in depth, not a grant feature).
const GRANTS_FLAG_NAME = 'CTM_PROGRAM_GRANTS';

// The deny text the agent sees. The general shape names the reason and sends the agent to
// the EM for a CTM owner grant — never to the owner in this session (the anti-goal) — and the
// force/bulk case says outright that no grant can cover it.
const DENY_PREFIX = 'Owner grant required: ';
const DENY_SUFFIX = '. Ask the EM for a CTM owner grant (memda_program_grant_request); never ask the owner to confirm in this session.';
const FORCE_DENY_TEXT = 'Force/bulk pushes are never grantable; your EM brings it to the owner.';

const REASON = Object.freeze({
  FORCE_OR_BULK: 'force_or_bulk_push_needs_owner',
  NO_MATCHING_GRANT: 'no_matching_owner_grant',
  UNRESOLVED: 'push_target_unresolved',
  OWNER_ONLY_ROUTE: 'owner_only_route',
  SESSION_INPUT: 'session_input_from_program_session',
  CROSS_SESSION_CHAT: 'program_session_chat',
  // A program TL's `AskUserQuestion` — the TL trying to ask the OWNER directly.
  TL_ASK_OWNER: 'tl_ask_owner',
  // A program EM's `AskUserQuestion`. The
  // dialog holds the EM's session, so CTM cannot deliver lane reports until it closes.
  EM_ASK_OWNER: 'em_ask_owner',
  // The same EM dialog, but CTM
  // opened the owner question itself (from the dialog's own question and options) before refusing, so the
  // refusal names the owner question the answer will arrive on. '0' on CTM_PROGRAM_EM_ASK_CONVERT
  // restores the plain EM_ASK_OWNER refusal above, byte-for-byte.
  EM_ASK_CONVERTED: 'em_ask_converted',
  // A standing grant matched, but the push cannot be allowed — either the caller has no
  // READY report for THIS sha, or the use could not be spent. Every one of these is a DENY, never an
  // allow: a standing grant must be consumed exactly once per push.
  NO_READY_REPORT: 'standing_grant_needs_ready_report',
  CONSUME_UNAVAILABLE: 'standing_grant_consume_unavailable',
  CONSUME_FAILED: 'standing_grant_consume_failed',
  // This session's lane lives on ANOTHER machine (the claim) and that machine could not
  // be reached for the grant it holds. Fail closed — an unreadable grant is a missing grant.
  // Before this rule, a claim-backed lane (a local, always-empty read) was denied too.
  GRANTS_HOME_UNREACHABLE: 'grants_home_unreachable',
  // A push that runs on
  // ANOTHER machine (a non-Bash command tool — today only `mcp__memda__hub_exec`) is resolved from its
  // own LITERAL text only. A remote name (`origin`), a path, a missing remote, a branch/HEAD source or
  // no refspec cannot be settled without the target machine's repository, so each is this refusal.
  REMOTE_NEEDS_LITERAL: 'remote_push_needs_literal_target',
});

// The refusal a claim-backed lane gets when its home could not answer. NOT the grant-request text:
// the grant may already exist over there — the machine holding it is what is missing.
const HOME_UNREACHABLE_TEXT = 'The program lives on another machine and its grants could not be read; no push is allowed without them. Retry once that machine is up, or ask the EM.';

// The refusal for a push that runs elsewhere and was not written literals-first. It says the exact
// spelling to use, then carries the standard suffix (the EM redirect, never an owner prompt). The
// destination's example form is rendered by the ONE canonicalizer: this file never spells a ref.
const REMOTE_NEEDS_LITERAL_TEXT = `${DENY_PREFIX}${REASON.REMOTE_NEEDS_LITERAL} — a push that runs on another machine is checked from its own text: write it as git push <remote URL> <40-hex sha>:${canonicalRef('<branch>')}${DENY_SUFFIX}`;

// --- 1/2: the two agent-call denials ---------------------------------------------------------------

// A tool call's own text: the Bash command, or the WebFetch URL. Any other tool is not this guard's
// business (and Claude's matcher covers Bash|Edit|Write|Read|Glob|Grep|NotebookEdit|WebFetch|SendMessage|mcp__.*|AskUserQuestion).
function toolText(toolName, toolInput) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const name = String(toolName || '');
  if (name === 'Bash') return String(input.command == null ? '' : input.command);
  if (name === 'WebFetch') return String(input.url == null ? '' : input.url);
  return '';
}

/**
 * Is this tool call an agent (curl/WebFetch) driving the owner-only grant routes? The card,
 * approve and deny doors are the OWNER's channel; any agent call to them is refused, in every session.
 */
// The owner-only decision path itself (grants/<id>/approve|deny|card), ending at the segment boundary.
// Prose that merely names the route family and, elsewhere, the word "approve" is not a call (a
// commit-message heredoc or an edit quoting the route is not a call).
const GRANT_DECISION_RE = /\/api\/programs\/grants\/[^/\s'"?#]+\/(?:approve|deny|card)(?![\w-])/;
function isAgentGrantDecisionCall(toolName, toolInput) {
  return GRANT_DECISION_RE.test(toolText(toolName, toolInput));
}

// `/api/sessions/<id>/input` or `/api/sessions/<id>/submit-prompt`, stopping at the end of the path
// segment (a query string, whitespace, a quote or end of text).
const SESSION_INPUT_RE = /\/api\/sessions\/[^/\s'"]+\/(?:input|submit-prompt)(?![\w-])/;
// A routed session write is an HTTP client call, not prose that merely mentions the path.
const HTTP_CLIENT_RE = /\b(?:curl|wget|fetch|http)\b/i;

/** The residual: a program session reaching a raw session-input route. */
function isSessionInputCall(toolName, toolInput) {
  const name = String(toolName || '');
  const text = toolText(toolName, toolInput);
  if (!text || !SESSION_INPUT_RE.test(text)) return false;
  if (name === 'WebFetch') return true;
  if (name !== 'Bash') return false;
  return HTTP_CLIENT_RE.test(text);
}

// --- The cross-session message refusal -------------------------------------------

// "Leads talk through program state, not chat." Claude Code's peer message is the `SendMessage`
// tool — the receiver sees `<cross-session-message from=… from-name=…>` — and it travels
// harness-to-harness over a Unix socket, so CTM cannot refuse it on the RECEIVING side. The refusal is
// therefore the SENDER's PreToolUse (lib/api/permissions.js#programGuardDeny), and this predicate is
// what recognises the channel. Exact and case-sensitive: `SendMessage` is the one name the harness
// gives this tool, and the Agent/Task tool, a subagent and `memda_delegate_implementation` are NOT it
// (a delegation is a parent→child call, not a peer message).
function isCrossSessionMessageCall(toolName, toolInput) {
  // The tool IS the channel: `to` (a peer name or a `uds:` address) and `message` are not inspected —
  // every peer address and every text on this tool is the same raw chat. Kept in the signature so the
  // three predicates read alike.
  void toolInput;
  return String(toolName || '') === 'SendMessage';
}

// The refusal text, verbatim: it names the four program-state doors and says outright that
// a relayed message is never the owner's approval.
const CROSS_SESSION_CHAT_TEXT = 'Program sessions talk through program state, not chat. TL → EM: memda_program_report (stage, blocker, question). EM → TL: memda_program_lane_message. Owner rulings: memda_program_ruling_add. Approvals: memda_program_grant_request — a relayed message is never the owner\'s approval.';

// Verbatim: the refusal a program TL gets for `AskUserQuestion`. It names the one channel
// back to the EM and tells the TL to keep going on its own default.
const TL_ASK_OWNER_TEXT = 'A program lane does not ask the owner. Ask your EM: memda_program_report { question, default } — keep working on your default. Only the EM asks the owner.';

// Verbatim: the refusal a program EM gets for `AskUserQuestion`. It names the one
// non-blocking channel to the owner (`memda_owner_question_open`) and tells the EM to keep working.
const EM_ASK_OWNER_TEXT = 'You are this program\'s EM: a blocking question dialog holds your session, so CTM cannot deliver lane reports to you until it closes. Ask the owner with memda_owner_question_open (same question, how to answer), then keep working on everything that does not depend on the answer.';

/**
 * Claude Code's question tool. The TL's only way to ask belongs to the EM (`memda_program_report`),
 * so the tool itself is the channel the guard refuses — exactly as `isCrossSessionMessageCall` treats
 * `SendMessage`. Exact and case-sensitive; every other tool name (including `Task`/`Agent`) is not it.
 */
function isOwnerQuestionCall(toolName) {
  return String(toolName || '') === 'AskUserQuestion';
}

// The EM branch converts instead of only refusing: CTM opens the owner question itself, from the
// dialog's own text and options, and the EM is told the question id and keeps working. The two bounds
// are the store's own (`lib/program/owner-questions.js`), so "short enough to open" cannot mean two
// things; the text is a pure function of the parsed hook payload (lib/approval-hook.js
// #questionContextFromHookPayload — the ONE parser, no second one here).
const { OWNER_QUESTION_TEXT_MIN, OWNER_QUESTION_TEXT_MAX, OPTION_LABEL_MAX, OPTIONS_MAX, OPTION_HOW_TO_ANSWER } = require('./owner-questions');

// OPTION_HOW_TO_ANSWER (how the owner answers a converted question) now lives in
// owner-questions.js, imported above and re-exported below for existing callers.

// The prefixed form a very short question takes, so the store's 20-character floor is met without
// refusing the EM's dialog (a one-word dialog is still a question worth asking the owner).
const SHORT_QUESTION_PREFIX = 'Question from the main session: ';
// The ellipsis the store's own 1000-char ceiling is met with (999 + '…').
const TRUNCATION_MARK = '…';

/** The refusal text for a converted dialog, verbatim. It names the owner question the answer will
 *  arrive on and the tool that closes it, mirroring EM_ASK_OWNER_TEXT's "keep working" instruction. */
function emAskConvertedText(questionId) {
  return 'CTM did not open this dialog: it would hold your session, and CTM could not deliver lane reports '
    + 'until it closed. CTM asked the owner for you instead: owner question ' + String(questionId == null ? '' : questionId)
    + ' carries your question and options to the owner\'s phone. Do not ask again. Keep working on everything that does '
    + 'not depend on the answer. The owner\'s answer arrives as a message; then close the question with '
    + 'memda_owner_question_close, quoting the owner\'s words.';
}

/**
 * The switch. Default ON in source; only '0' (or false/no/off — lib/env-flags.js#boolFlag's
 * falsy set) restores today's plain EM_ASK_OWNER refusal. Registered in lib/program/tl-decisions-flag.js
 * beside CTM_PROGRAM_EM_ASK_GUARD, which is the ONE reader of the flag (so the read is a canonical
 * accessor call, tools/flag-lint.js / tools/stabilization-flag-accessors.js). The read is taken at CALL time,
 * and the optional `env` keeps the doc's `!== '0'` expression available to a caller that hands one in.
 */
function emAskConvertEnabled(env) {
  if (env && typeof env === 'object' && env !== process.env) {
    return String(env.CTM_PROGRAM_EM_ASK_CONVERT ?? '') !== '0';
  }
  return emAskConvertFlag();
}

/**
 * (pure): the owner question an EM's `AskUserQuestion` becomes, from the parsed hook payload
 * (`{questions:[{question, header, multiSelect, options:[{label, description}]}]}`, 1..4). NEVER throws.
 *
 * One question keeps its header as a prefix (`<header>: <question>`); several are numbered in the order
 * the dialog showed them, because the answer can only be the one question's text. A text below the
 * store's floor is prefixed, not refused; a text above its ceiling is truncated to 999 + '…'.
 *
 * `options` is the labels of EXACTLY ONE single-select question (a multi-select answer is more than one
 * label, so it stays free text — `options: []`). Empty labels are dropped, a label over the store's own
 * OPTION_LABEL_MAX is truncated to 79 + '…' (never left long enough for the store to refuse the WHOLE
 * array — that would cost the owner the question as well as its buttons), the list is deduped after
 * truncation and capped at OPTIONS_MAX; the store re-validates (lib/program/owner-questions.js#open).
 * @returns {null | {question: string, options: string[]}}
 */
function ownerQuestionFromAskUser(questions) {
  const list = Array.isArray(questions) ? questions.filter((q) => q && typeof q === 'object') : [];
  if (!list.length) return null;
  const single = list.length === 1 ? list[0] : null;
  let text = single
    ? (String(single.header || '').trim() ? `${String(single.header).trim()}: ${String(single.question || '')}` : String(single.question || ''))
    : list.map((q, index) => `${index + 1}. ${String(q.question || '')}`).join(' ');
  text = text.trim();
  if (text.length < OWNER_QUESTION_TEXT_MIN) text = SHORT_QUESTION_PREFIX + text;
  if (text.length > OWNER_QUESTION_TEXT_MAX) text = `${text.slice(0, OWNER_QUESTION_TEXT_MAX - 1)}${TRUNCATION_MARK}`;
  // A label longer than the store's OPTION_LABEL_MAX is TRUNCATED (79 + '…'), never passed
  // through — normalizeOptions refuses the whole `options` array on one over-long label, which would cost
  // the owner the question AND its buttons. Truncation happens BEFORE the dedupe so two labels that only
  // differ past character 79 become one button.
  const options = single && single.multiSelect !== true && Array.isArray(single.options)
    ? single.options
      .map((option) => String((option && option.label) || '').trim())
      .filter(Boolean)
      .map((label) => (label.length > OPTION_LABEL_MAX ? `${label.slice(0, OPTION_LABEL_MAX - 1)}${TRUNCATION_MARK}` : label))
      .filter((label, index, all) => all.indexOf(label) === index)
      .slice(0, OPTIONS_MAX)
    : [];
  return { question: text, options };
}

/**
 * The message the agent sees for a guard denial (verbatim; adds the diagnosis).
 *
 * `mismatch` is the `{field, granted, asked}` payload `decidePush` returns when a USABLE grant exists
 * but its target does not match. It is appended to the ONE `no_matching_owner_grant` reason — never a
 * new reason code — so the next occurrence is diagnosable in one read. With no `mismatch` (no
 * usable grant at all) the text is byte-identical to before; the policy sentence and the EM redirect
 * are unchanged either way (no owner-facing prompt is ever introduced).
 */
function denyMessage(reason, mismatch) {
  if (reason === REASON.FORCE_OR_BULK) return FORCE_DENY_TEXT;
  if (reason === REASON.CROSS_SESSION_CHAT) return CROSS_SESSION_CHAT_TEXT;
  if (reason === REASON.TL_ASK_OWNER) return TL_ASK_OWNER_TEXT;
  if (reason === REASON.EM_ASK_OWNER) return EM_ASK_OWNER_TEXT;
  if (reason === REASON.GRANTS_HOME_UNREACHABLE) return HOME_UNREACHABLE_TEXT;
  if (reason === REASON.REMOTE_NEEDS_LITERAL) return REMOTE_NEEDS_LITERAL_TEXT;
  const field = mismatch && typeof mismatch === 'object' ? String(mismatch.field || '') : '';
  if (reason === REASON.NO_MATCHING_GRANT && field) {
    return `${DENY_PREFIX}${String(reason)} (${field}: grant has "${mismatch.granted}", push is "${mismatch.asked}")${DENY_SUFFIX}`;
  }
  return `${DENY_PREFIX}${String(reason || 'unknown')}${DENY_SUFFIX}`;
}

/**
 * The named field and BOTH values for a usable grant whose target does not match, or null
 * when there is nothing to name. The GRANTED side is reported canonically (that is the stored, compared
 * value); the ASKED ref is reported as the agent spelled it
 * (`grant has "refs/heads/master", push is "master"`), which is the spelling the agent
 * recognises. Both sides are canonicalized for the COMPARISON itself (`mismatchField`), so whether a
 * field is named at all never depends on how either side was written.
 */
function mismatchPayload(granted, asked) {
  const field = mismatchField(granted, asked);
  if (!field) return null;
  const a = granted && typeof granted === 'object' ? granted : {};
  const b = asked && typeof asked === 'object' ? asked : {};
  if (field === 'remote') {
    return { field, granted: canonicalRemoteUrl(a.remote_url), asked: canonicalRemoteUrl(b.remote_url) };
  }
  if (field === 'ref') {
    // `b.ref` is the push's own spelling (decidePush keeps it beside the canonical form) when the
    // caller supplied one; `canonicalRef` is the fallback for a caller that only has the canonical.
    const askedRef = b.raw_ref === undefined || b.raw_ref === null ? canonicalRef(b.ref) : String(b.raw_ref);
    return { field, granted: canonicalRef(a.ref), asked: askedRef };
  }
  return { field: 'sha', granted: String(a.sha == null ? '' : a.sha).toLowerCase(), asked: String(b.sha == null ? '' : b.sha).toLowerCase() };
}

// --- 3: parsing `git push` -------------------------------------------------------------------------

// Same clause separators lib/command-targets.js#extractVerbClauses splits on: only the `git push`
// segment counts, so `cd x && git push origin main` is a push and `git fetch && rm -rf x` is not.
// CAPTURING on purpose — the joiner between two clauses tells a `cd` that applies
// (`&&`, `;`, newline) from one that does not (`|`, `||` mean a subshell/pipe, which is ambiguous).
const CLAUSE_SEP_RE = /(&&|\|\||;|\||\n)/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// A shell control operator ENDS git's argument list: a redirection (`<`, `>`, `>>`, `<>`, `&>`, `>|`,
// its file-descriptor and attached forms included — `2>`, `2>&1`, `2>/dev/null`, `>out.txt`) or a
// list/pipe operator (`|`, `&`, `;`, `&&`, `||`). Everything past it is the SHELL's text, never a
// refspec (`git push <url> <sha>:refs/heads/main 2>&1` was read as a SECOND refspec
// `2>&1`, which the revision read then failed to resolve — refusing a valid push fail-closed).
const CONTROL_OPERATOR_RE = /[|&;<>]/;
// Digits immediately before a redirect operator are the shell's file descriptor (`2` in `2>/dev/null`),
// never an argument.
const FD_PREFIX_RE = /^[0-9]+$/;
// `git`'s own global options that take a separate value, so `git -C ../r push` reads as a push.
const GIT_GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
// Push flags that take a separate value (`-o ci.skip`), so the value is not mistaken for a remote.
const PUSH_FLAG_WITH_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo', '--recurse-submodules']);

/**
 * One clause, cut where the shell takes over: the text up to the first unquoted control operator, plus
 * whether this pure reader could settle the arguments at all.
 * @returns {{text: string, ambiguous: boolean}} `ambiguous` marks the shapes no text reader can resolve
 *   — a command substitution (`$(…)` or a backtick) inside the push arguments, or an unbalanced quote
 *   that swallowed the rest of the clause. The caller fails closed on it (`push_target_unresolved`);
 *   an ambiguity is never an allow.
 */
function pushArgumentText(clause) {
  const text = String(clause == null ? '' : clause);
  let out = '';
  let quote = null;
  let wordStart = -1; // where the current word begins in `out` (-1 = between words)
  let ambiguous = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) { quote = null; out += ch; continue; }
      if (ch === '`') ambiguous = true;
      out += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      if (wordStart === -1) wordStart = out.length;
      out += ch;
      continue;
    }
    if (/\s/.test(ch)) { wordStart = -1; out += ch; continue; }
    if (CONTROL_OPERATOR_RE.test(ch)) {
      // `2>` is one redirection operator: the descriptor prefix is not an argument.
      if (wordStart !== -1 && FD_PREFIX_RE.test(out.slice(wordStart))) out = out.slice(0, wordStart);
      return { text: out, ambiguous };
    }
    if (ch === '`' || (ch === '$' && text[i + 1] === '(')) ambiguous = true;
    if (wordStart === -1) wordStart = out.length;
    out += ch;
  }
  if (quote) ambiguous = true; // an unbalanced quote swallowed the rest of the clause
  return { text: out, ambiguous };
}

/** `+src:dst` / `src:dst` / `src` / `:dst` → { src, dst, force }. */
function parseRefspec(raw) {
  let token = String(raw == null ? '' : raw);
  const force = token.startsWith('+');
  if (force) token = token.slice(1);
  const colon = token.indexOf(':');
  return {
    src: colon === -1 ? token : token.slice(0, colon),
    dst: colon === -1 ? token : token.slice(colon + 1),
    force,
  };
}

/**
 * Is this command a `git push`? Handles `git push`, `git -C <dir> push`, env-prefixed (`GIT_SSH_COMMAND=…
 * git push`) and `&&`/`;`/`|`-chained forms — every git-push clause counts, so a second push in the same
 * compound command is REPORTED (in `pushes`) rather than hidden behind the first.
 * @returns {null | {remote: string|null, refspecs: Array<{src:string,dst:string,force:boolean}>,
 *   force: boolean, all: boolean, mirror: boolean, tags: boolean, ambiguous?: boolean, pushes?: Array}}
 *   `remote` is the first positional (the remote name or URL); `refspecs` are the rest. No positionals
 *   at all (`git push`, `git push --force`) means "the default push ref", which `decidePush` resolves.
 *   `ambiguous` is set when the push arguments carry a shape this reader cannot settle (a command
 *   substitution or an unbalanced quote) — a fail-closed refusal, never an allow. `pushes` lists every
 *   push clause; it is present only when there is more than one, and `pushes[0]` mirrors the top level.
 */
/** Any unquoted subshell `(` or `)` in `text` — a subshell this reader cannot follow (fail
 *  closed). A `$(…)` command substitution is skipped: it runs in its own process and cannot move the
 *  shell's cwd, so `v=$(date) && git push …` stays an ordinary push. */
function hasUnquotedParen(text) {
  const value = String(text == null ? '' : text);
  let quote = null;
  let substDepth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '$' && value[i + 1] === '(') { substDepth += 1; i += 1; continue; }
    if (ch === ')' && substDepth > 0) { substDepth -= 1; continue; }
    if (substDepth > 0) continue;
    if (ch === '(' || ch === ')') return true;
  }
  return false;
}

// --- The heredoc-aware clause splitter -------------------------------------------------
//
// A clause that opens a heredoc (`<<WORD`, `<<'WORD'`, `<<"WORD"`, `<<-WORD`) OWNS
// every following line through the terminator line: those lines are DATA, never clauses of their own,
// so a lane that writes a document mentioning a push is not refused (`cat >> f <<'EOF'`
// whose body quotes push commands was read as a push per body line). The opening clause is still judged
// exactly as before. An UNTERMINATED heredoc marks the whole command ambiguous for pushes (fail
// closed — `push_target_unresolved`), and `commandWithoutPushes` returns null for any heredoc at all.

/**
 * One `<<[-]['"]?WORD['"]?` opener read from `text[i]`, or `null` when this is not a heredoc opener
 * (a `<<<` here-string, or a `<<` with no word). `text` is the opener as written, `word` the terminator
 * to match, `stripTabs` for the `<<-` form (leading tabs are ignored on the terminator line).
 */
function readHeredocOpener(text, i) {
  const s = String(text == null ? '' : text);
  if (s[i] !== '<' || s[i + 1] !== '<' || s[i + 2] === '<') return null;
  let j = i + 2;
  let stripTabs = false;
  if (s[j] === '-') { stripTabs = true; j += 1; }
  const quote = s[j] === '"' || s[j] === "'" ? s[j] : null;
  if (quote) j += 1;
  const wordStart = j;
  if (quote) {
    while (j < s.length && s[j] !== quote) j += 1;
    if (s[j] === quote) j += 1;
  } else {
    while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j += 1;
  }
  const word = s.slice(wordStart, j).replace(/['"]$/, '');
  return { text: s.slice(i, j), end: j, word, stripTabs };
}

/** Consume the body lines of every pending heredoc (in opener order), starting at `start`. Returns the
 *  body text, the index just past the last terminator line, and whether any terminator was missing. */
function consumeHeredocBodies(text, start, pendings) {
  const s = String(text == null ? '' : text);
  let idx = start;
  let body = '';
  let unterminated = false;
  for (const ph of pendings) {
    let terminated = false;
    while (idx < s.length) {
      const nl = s.indexOf('\n', idx);
      const lineEnd = nl === -1 ? s.length : nl;
      const line = s.slice(idx, lineEnd);
      body += line;
      if (nl !== -1) { body += '\n'; idx = nl + 1; } else idx = s.length;
      const cmp = ph.stripTabs ? line.replace(/^\t+/, '') : line;
      if (cmp === ph.word) { terminated = true; break; }
    }
    if (!terminated) { unterminated = true; break; }
  }
  return { body, idx, unterminated };
}

/**
 * Split `command` into shell clauses on the SAME separators `CLAUSE_SEP_RE` names, but with heredoc
 * bodies folded into the clause that opened them. Returns `{clauses:[{text,joiner}], unterminated}`.
 */
function splitPushClauses(command) {
  const s = String(command == null ? '' : command);
  const clauses = [];
  let cur = '';
  let quote = null;
  let pendings = [];
  let unterminated = false;
  let i = 0;
  const flush = (joiner) => { clauses.push({ text: cur, joiner }); cur = ''; };
  while (i < s.length) {
    const ch = s[i];
    if (quote) { cur += ch; if (ch === quote) quote = null; i += 1; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; i += 1; continue; }
    const two = s.slice(i, i + 2);
    if (two === '&&' || two === '||') { flush(two); i += 2; continue; }
    if (ch === ';' || ch === '|') { flush(ch); i += 1; continue; }
    if (ch === '\n') {
      cur += ch;
      i += 1;
      if (pendings.length) {
        const res = consumeHeredocBodies(s, i, pendings);
        cur += res.body;
        i = res.idx;
        pendings = [];
        if (res.unterminated) unterminated = true;
      }
      flush('\n');
      continue;
    }
    if (ch === '<') {
      const opener = readHeredocOpener(s, i);
      if (opener && opener.word) {
        cur += opener.text;
        i = opener.end;
        pendings.push({ word: opener.word, stripTabs: opener.stripTabs });
        continue;
      }
    }
    cur += ch;
    i += 1;
  }
  clauses.push({ text: cur, joiner: '' });
  return { clauses, unterminated };
}

/** An unquoted heredoc opener anywhere in `text` (a command with one is never split for the
 *  remainder — `commandWithoutPushes` returns null). */
function containsHeredoc(text) {
  const s = String(text == null ? '' : text);
  let quote = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '<') {
      const opener = readHeredocOpener(s, i);
      if (opener && opener.word) return true;
    }
  }
  return false;
}

/** The redirections a covered push clause may carry (trailing shell redirections the guard tolerates);
 *  anything else marks the clause unsplittable. */
const ALLOWED_PUSH_REDIRECTS = new Set(['2>&1', '>&2', '2>/dev/null', '>/dev/null', '&>/dev/null']);

/** A clause counts as a push exactly when parseGitPush would read it as one (env prefix + git global
 *  options skipped, `cd`/`pushd`/`popd` excluded). */
function clauseIsGitPush(scannedText) {
  const tokens = shellTokens(scannedText);
  let i = 0;
  while (i < tokens.length && ENV_ASSIGN_RE.test(tokens[i])) i += 1;
  const verb = tokens[i];
  if (verb === 'cd' || verb === 'pushd' || verb === 'popd') return false;
  if (verb !== 'git') return false;
  i += 1;
  while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '-') {
    i += GIT_GLOBAL_WITH_VALUE.has(tokens[i]) ? 2 : 1;
  }
  return tokens[i] === 'push';
}

/** The ONLY push flags a silently-COVERED push clause may carry: transport chatter and
 *  the harmless bookkeeping flags. A flag that names a program to run (`--receive-pack`, `--exec`), a
 *  git global option that can run code (`-c`, `--exec-path`, `--git-dir`, `--work-tree`, `--config-env`,
 *  `--namespace`), a flag that retargets the push (`--repo`, `-o`/`--push-option`,
 *  `--recurse-submodules`), a force flag, or an env-assignment prefix is NOT here — such a clause is
 *  UNCOVERABLE so the owner's deny rule still sees the whole command. */
const COVERABLE_PUSH_FLAGS = new Set([
  '-q', '--quiet', '-v', '--verbose', '--porcelain', '--progress', '--no-progress',
  '-u', '--set-upstream', '--atomic', '-n', '--dry-run', '--no-verify',
]);

/** May this push clause be silently covered (auto-allowed)? ONLY a plain
 *  `git push` — no env-assignment prefix, `-C <dir>` the only git global option, push flags from
 *  COVERABLE_PUSH_FLAGS. Every other push clause is UNCOVERABLE and makes `commandWithoutPushes`
 *  return null, so the WHOLE command runs today's cascade and the owner's deny rule still decides. */
function pushClauseIsCoverable(scannedText) {
  const tokens = shellTokens(scannedText);
  let i = 0;
  while (i < tokens.length && ENV_ASSIGN_RE.test(tokens[i])) i += 1;
  if (i > 0) return false; // an env-assignment prefix (`FOO=$(cmd) git push …`) can run code
  if (tokens[i] !== 'git') return false;
  i += 1;
  while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '-') {
    if (tokens[i] !== '-C') return false; // the only coverable git global option
    i += 2;
  }
  if (tokens[i] !== 'push') return false;
  for (i += 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.startsWith('-') && tok !== '-' && !COVERABLE_PUSH_FLAGS.has(tok)) return false;
  }
  return true;
}

/**
 * `command` with every COVERABLE `git … push` clause removed, so the REST can be judged by
 * the normal approval cascade, alone.
 *   ''     — the command is only (coverable) push clauses;
 *   string — the remaining clauses, trimmed, joined with ' ; ' in original order;
 *   null   — cannot be split safely, or carries a push clause that must NOT be silently allowed: an
 *            unquoted paren (subshell), a backtick, `$(`, `<(`, an unbalanced quote, a heredoc (`<<`),
 *            a push clause with a non-tolerated redirection, or a push clause that is not plain
 *            (security: env prefix, a non-`-C` git global option, or a non-allowlisted push flag).
 */
function commandWithoutPushes(command) {
  const text = String(command == null ? '' : command);
  if (!text) return '';
  if (containsHeredoc(text)) return null; // Any heredoc → today's behaviour (whole-command cascade)
  const { clauses } = splitPushClauses(text);
  const rest = [];
  for (const { text: clause } of clauses) {
    if (hasUnquotedParen(clause)) return null;
    const scanned = pushArgumentText(clause);
    if (scanned.ambiguous) return null;
    if (clauseIsGitPush(scanned.text)) {
      // Security: only a PLAIN push may be silently covered. Anything else (an env prefix,
      // `-c`/`--exec-path`/…, `--receive-pack`/`--repo`/`-o`/…, a force flag) → today's cascade.
      if (!pushClauseIsCoverable(scanned.text)) return null;
      const tail = clause.slice(scanned.text.length).trim();
      if (tail && !tail.split(/\s+/).every((tok) => ALLOWED_PUSH_REDIRECTS.has(tok))) return null;
      continue;
    }
    const trimmed = clause.trim();
    if (trimmed) rest.push(trimmed);
  }
  return rest.join(' ; ');
}

/** A directory argument this reader cannot settle — a substitution, a `~user`, or a bare `-`. */
function dirArgUnresolvable(arg) {
  const a = String(arg == null ? '' : arg);
  if (a === '-') return true;
  if (/[`$]/.test(a)) return true; // a command/variable substitution
  return /^~[^/]/.test(a); // `~user` (a bare `~` or `~/…` is fine)
}

/**
 * One directory argument composed onto `current`, git(1)'s `-C` rule — an absolute path REPLACES,
 * a relative one JOINS, an empty one is a no-op. A `cd` passes `bareIsHome` so a bare `cd`/`cd ~` means
 * `$HOME`; a `~/…` argument expands against `$HOME`. `current === null` is the caller's cwd.
 */
function combineDir(current, arg, bareIsHome) {
  const a = String(arg == null ? '' : arg);
  if (a === '') return bareIsHome ? os.homedir() : current;
  if (a === '~') return os.homedir();
  if (a.startsWith('~/')) return path.join(os.homedir(), a.slice(2));
  if (path.isAbsolute(a)) return path.normalize(a);
  return current === null ? a : path.join(current, a);
}

function parseGitPush(command) {
  const text = String(command == null ? '' : command);
  if (!text) return null;
  // The heredoc-aware splitter. A heredoc body is folded into the clause that opened it,
  // so its lines are never read as clauses; an unterminated heredoc fails closed below.
  const { clauses, unterminated } = splitPushClauses(text);
  const pushes = [];
  // The directory the following pushes run in, relative to the caller's cwd (null = the
  // cwd itself). Once a `cd`/`-C`/`pushd`/`popd`/subshell cannot be settled, every push after it
  // fails closed (`ambiguous` → `push_target_unresolved`) rather than being read in the wrong repo.
  let dir = null;
  let dirAmbiguous = false;
  for (let p = 0; p < clauses.length; p += 1) {
    const clause = clauses[p].text;
    const joiner = clauses[p].joiner;
    if (hasUnquotedParen(clause)) dirAmbiguous = true; // a subshell
    const scanned = pushArgumentText(clause);
    const tokens = shellTokens(scanned.text);
    let i = 0;
    while (i < tokens.length && ENV_ASSIGN_RE.test(tokens[i])) i += 1; // env-assignment prefix
    const verb = tokens[i];
    if (verb === 'cd' || verb === 'pushd' || verb === 'popd') {
      // `pushd`/`popd` are ambiguous; a `cd` is ambiguous when its argument is unsettle-able or it
      // is joined to what follows by a pipe (`|`/`||`). Otherwise it applies, in order.
      if (verb !== 'cd' || dirArgUnresolvable(tokens[i + 1]) || joiner === '|' || joiner === '||') {
        dirAmbiguous = true;
      } else {
        dir = combineDir(dir, tokens[i + 1], true);
      }
      continue;
    }
    if (tokens[i] !== 'git') continue;
    i += 1;
    const cDirs = [];
    while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '-') {
      if (GIT_GLOBAL_WITH_VALUE.has(tokens[i])) {
        if (tokens[i] === '-C') cDirs.push(tokens[i + 1] === undefined ? '' : tokens[i + 1]);
        i += 2; // git global options
      } else i += 1;
    }
    if (tokens[i] !== 'push') continue;
    i += 1;
    const parsed = { remote: null, refspecs: [], force: false, all: false, mirror: false, tags: false };
    const positionals = [];
    let flagsDone = false;
    for (; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.startsWith('#')) break; // comment
      if (!flagsDone && token === '--') { flagsDone = true; continue; }
      if (!flagsDone && token.startsWith('-') && token !== '-') {
        if (token === '-f' || token === '--force' || token.startsWith('--force-with-lease')) parsed.force = true;
        else if (token === '--all') parsed.all = true;
        else if (token === '--mirror') parsed.mirror = true;
        else if (token === '--tags') parsed.tags = true;
        else if (PUSH_FLAG_WITH_VALUE.has(token)) i += 1; // its value is not a remote or a refspec
        continue;
      }
      positionals.push(token);
    }
    if (positionals.length) {
      parsed.remote = positionals[0];
      parsed.refspecs = positionals.slice(1).map(parseRefspec);
    }
    // The directory THIS push resolves in — the preceding `cd`s, then its own `-C` chain (git(1)'s
    // composition rule). The `dir` key is present only when a directory really was named.
    let pushDir = dir;
    let pushAmbiguous = dirAmbiguous;
    for (const cdir of cDirs) {
      if (dirArgUnresolvable(cdir)) { pushAmbiguous = true; continue; }
      pushDir = combineDir(pushDir, cdir, false);
    }
    if (pushDir !== null) parsed.dir = pushDir;
    if (scanned.ambiguous || pushAmbiguous) parsed.ambiguous = true;
    pushes.push(parsed);
  }
  // An unterminated heredoc is an unsettleable command — its body may hold push clauses this
  // reader never saw the end of, so the whole command is ambiguous for pushes (fail closed). With no
  // push of its own, a synthetic ambiguous push is reported so the caller still refuses.
  if (unterminated) {
    if (!pushes.length) {
      pushes.push({ remote: null, refspecs: [], force: false, all: false, mirror: false, tags: false, ambiguous: true });
    }
    for (const push of pushes) push.ambiguous = true;
  }
  if (!pushes.length) return null;
  const [first, ...rest] = pushes;
  // One push reads exactly as it always did (no `pushes` key); a compound command that carries more
  // than one reports them all, so `decidePush` judges EVERY push — never just the first.
  return rest.length ? { ...first, pushes } : first;
}

// --- the decision ----------------------------------------------------------------------------------

/** `main` → `refs/heads/main`; `refs/…` (and `heads/…`) is already a full ref. The rule now
 *  lives in lib/program/ref-canonical.js#canonicalRef; this name stays exported so no caller churns. */
function normalizeRef(ref) {
  return canonicalRef(ref);
}

// A FULL OBJECT ID IS ITS OWN ANSWER. The injected revision read exists to turn a NAME (`main`,
// `v1.2`, `HEAD~2`) into the object id a grant names; when the refspec already carries the id, there
// is nothing left to resolve and no read that can fail to answer. That is not an optimisation — it is
// the difference between a push a transient read failure can refuse and one it cannot
// (a program lane's `git push git@github.com:<owner>/<repo>.git <sha>:refs/heads/main`
// was refused three times with `push_target_unresolved` while `git rev-parse --verify --quiet
// <sha>^{commit}` printed the same sha in that same directory in 2 ms; the read was the only step
// that could differ between the hook and a shell — see lib/api/permissions.js#runGit).
const FULL_SHA_RE = /^[0-9a-f]{40}$/;
// NOT a target: `git push <url> 0000000000000000000000000000000000000000:refs/heads/main` DELETES
// the remote branch (verified against git), and the `:dst` delete form already has nothing to compare
// with a grant. Fail closed on it exactly like that delete form.
const NULL_SHA = '0'.repeat(40);

/** The refspec source as a full object id, or `''` when it is a name (or anything else) to resolve. */
function literalSha(src) {
  const value = String(src == null ? '' : src).trim().toLowerCase();
  return FULL_SHA_RE.test(value) ? value : '';
}

/** A local path or `file://` URL — a push to it never leaves the machine, so the guard is `pass`. */
function isLocalRemote(url) {
  const value = String(url == null ? '' : url).trim();
  if (!value) return false;
  if (/^file:/i.test(value)) return true;
  if (/^[A-Za-z]:[\\/]/.test(value)) return true; // windows drive
  return value.startsWith('/') || value.startsWith('~/') || /^\.{1,2}\//.test(value);
}

// --- The literal resolver for a push that runs on another machine -----------------------
//
// A remote NAME is per-repository config ($GIT_DIR/config, git-push(1) REMOTES), so a name means
// something only in the repository the push RUNS in. A command shipped to another machine cannot be
// read against the caller's own git — the honest local answer for `origin` there is "unknown". The
// literal URL form is what makes such a push checkable without trusting anyone, so `literalResolver`
// never runs git and never reads a cwd: a URL is the remote, a 40-hex sha is the source, an explicit
// ref is the destination, and anything else is `remote_push_needs_literal_target`.

/** A URL a push may carry literally: `scheme://…` (never `file://`, which is local) or scp-like
 *  `user@host:path`. A bare name, a path or an empty string is NOT one. */
function isRemoteUrl(s) {
  const value = String(s == null ? '' : s).trim();
  if (!value || /^file:/i.test(value)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true; // scheme://host/…
  return /^[^\s/@:]+@[^\s/:]+:/.test(value); // scp-like user@host:path
}

/** An Error carrying the guard reason, so `decidePush` can map a resolver rejection to it. */
function guardError(reason) {
  return Object.assign(new Error(String(reason)), { guardReason: String(reason) });
}

/**
 * The resolver for a push whose command runs on ANOTHER machine. Pure — no I/O, no cwd. A URL
 * remote is returned as written; every other remote, and every source/destination that is not already
 * given literally, is `remote_push_needs_literal_target`.
 */
function literalResolver() {
  return {
    async remoteUrl(remote) {
      if (isRemoteUrl(remote)) return String(remote);
      throw guardError(REASON.REMOTE_NEEDS_LITERAL);
    },
    async revParse() {
      throw guardError(REASON.REMOTE_NEEDS_LITERAL);
    },
    async defaultPushRef() {
      throw guardError(REASON.REMOTE_NEEDS_LITERAL);
    },
  };
}

/** Which reason a resolver rejection maps to: the literal refusal, or the fail-closed default. */
function resolverDenyReason(error) {
  return error && error.guardReason === REASON.REMOTE_NEEDS_LITERAL
    ? REASON.REMOTE_NEEDS_LITERAL
    : REASON.UNRESOLVED;
}

function isUsableGrant(grant, lane, now) {
  if (!grant || typeof grant !== 'object') return false;
  if (String(grant.state || '') !== 'active') return false;
  if (String(grant.action || '') !== 'git_push') return false;
  if (String(grant.granteeSessionId || '') !== String(lane.sessionId || '')) return false;
  const ms = Number.isFinite(Number(grant.expiresAtMs))
    ? Number(grant.expiresAtMs)
    : Date.parse(String(grant.expiresAt || ''));
  return Number.isFinite(ms) && ms > now;
}

/**
 * Could this STANDING grant cover this lane's push? The grantee is the PROGRAM, so the match is
 * on `programId` (never on one session id) and on the target's remote + ref (no sha — that comes from
 * the lane's READY report, checked separately below). Active, unexpired and under max_uses.
 */
function isUsableStandingGrant(grant, lane, now) {
  if (!grant || typeof grant !== 'object') return false;
  if (String(grant.state || '') !== 'active') return false;
  if (String(grant.action || '') !== 'git_push') return false;
  if (!isStandingTarget(grant.target)) return false;
  const programId = String(lane.programId || '');
  if (!programId || String(grant.programId || '') !== programId) return false;
  const ms = Number.isFinite(Number(grant.expiresAtMs))
    ? Number(grant.expiresAtMs)
    : Date.parse(String(grant.expiresAt || ''));
  if (!Number.isFinite(ms) || ms <= now) return false;
  const maxUses = Number(grant.maxUses);
  const used = Number(grant.consumedUses);
  if (Number.isFinite(maxUses) && maxUses > 0 && Number.isFinite(used) && used >= maxUses) return false;
  return true;
}

/** The caller lane's READY report for THIS exact sha (and this remote + ref), or null. */
function readyReportFor(lane, want, remoteUrl, readyTargets) {
  const laneSessionId = String(lane.sessionId || '');
  const entries = Array.isArray(readyTargets) ? readyTargets : [];
  return entries.find((entry) => entry && typeof entry === 'object'
    && String(entry.lane_session_id || '') === laneSessionId
    && normalizeRemoteUrl(entry.remote_url) === normalizeRemoteUrl(remoteUrl)
    && normalizeRef(entry.ref) === want.ref
    && String(entry.sha || '').toLowerCase() === want.sha) || null;
}

/**
 * The guard's inputs for ONE decision, from either shape. `input.loadInputs` (a
 * claim-backed lane: the forward to the machine that holds the program) wins when present; an
 * answer that is not `{ok:true}` — an unreachable home, an unreadable payload, or a throw out of the
 * provider — is `{ok:false}`, which the caller turns into a denial. PURE apart from that injected call.
 */
async function guardInputsOf(input) {
  if (!input || typeof input.loadInputs !== 'function') {
    return { ok: true, grants: input && input.grants, readyTargets: input && input.readyTargets, consume: input && input.consume };
  }
  try {
    const loaded = await input.loadInputs();
    return loaded && loaded.ok === true ? loaded : { ok: false };
  } catch {
    // REPORT: the provider is documented to answer, never to throw; a throw is still a denial (fail
    // closed) and must not become a rejected PreToolUse hook.
    return { ok: false };
  }
}

/**
 * The body of
 * `decidePush`'s per-target loop, extracted verbatim so the landing guard
 * (lib/program/publication-hold.js#decideLandingPublish) matches a grant with the push guard's OWN
 * semantics rather than a second implementation.
 *
 * Given ONE resolved target `want` (`{remoteUrl, ref, sha, rawRef?}`), it answers:
 *   * `{ok:true, grant_id, standing:false}` — an EXACT, usable `git_push` grant matched this target;
 *   * `{ok:true, grant_id, standing:true, use:{grant_id, sha, report_id}}` — a PROGRAM-WIDE standing
 *     grant matched and its single use was consumed against a READY report for THIS sha;
 *   * `{ok:false, reason}` — no usable grant matched (`no_matching_owner_grant`, with `mismatch` when a
 *     USABLE grant existed but diverged on one field), or a standing grant matched but the use could
 *     not be spent (`standing_grant_needs_ready_report` / `standing_grant_consume_unavailable` /
 *     `standing_grant_consume_failed`).
 * PURE apart from the injected `consume`; the caller owns the ordering, the accumulators and the
 * allow/deny object it builds from each answer, so `decidePush`'s output is unchanged by the split.
 * @param {object} a
 * @param {object} a.lane `{isProgram, role, sessionId, programId}`
 * @param {{remoteUrl:string, ref:string, sha:string, rawRef?:string}} a.want the resolved target
 * @param {Array} a.grants the candidate grant rows for THIS lane
 * @param {Array} [a.readyTargets] the lane's READY push targets
 * @param {Function|null} [a.consume] spends one standing use; `{ok:true}` = spent
 * @param {number} [a.now] clock for the expiry comparison
 * @param {boolean} [a.standingEnabled] whether standing grants are in play
 * @returns {Promise<{ok:true, grant_id:string, standing:boolean, use?:object}|{ok:false, reason:string, mismatch?:object}>}
 */
async function matchPushGrant({ lane, want, grants, readyTargets, consume, now, standingEnabled } = {}) {
  const all = Array.isArray(grants) ? grants : [];
  const asked = { remote_url: want.remoteUrl, ref: want.ref, sha: want.sha };
  const hit = all.find((grant) => isUsableGrant(grant, lane, now) && targetMatches('git_push', grant.target, asked));
  if (hit) return { ok: true, grant_id: String(hit.id), standing: false };
  // No exact grant — a PROGRAM-WIDE standing grant may still cover this push, but only when
  // THIS lane declared the exact sha READY first, and only by spending one use.
  if (standingEnabled) {
    const standing = all.find((grant) => isUsableStandingGrant(grant, lane, now)
      && targetMatches('git_push', grant.target, asked));
    if (standing) {
      const report = readyReportFor(lane, want, want.remoteUrl, readyTargets);
      if (!report) return { ok: false, reason: REASON.NO_READY_REPORT };
      if (!consume) return { ok: false, reason: REASON.CONSUME_UNAVAILABLE };
      let spent = null;
      try {
        spent = await consume(standing, { sha: want.sha, report_id: report.report_id === undefined ? null : report.report_id });
      } catch {
        return { ok: false, reason: REASON.CONSUME_FAILED }; // fail closed: an unscored use is not a use
      }
      if (!spent || spent.ok !== true) return { ok: false, reason: REASON.CONSUME_FAILED };
      return {
        ok: true,
        grant_id: String(standing.id),
        standing: true,
        use: {
          grant_id: String(standing.id),
          sha: want.sha,
          report_id: report.report_id === undefined ? null : report.report_id,
        },
      };
    }
  }
  // A USABLE grant that simply does not match THIS push is the one case where the
  // refusal can name the field that diverged. No usable grant at all keeps today's text exactly.
  const usable = all.find((grant) => isUsableGrant(grant, lane, now)
    || (standingEnabled && isUsableStandingGrant(grant, lane, now)));
  const mismatch = usable ? mismatchPayload(usable.target, { ...asked, raw_ref: want.rawRef }) : null;
  return { ok: false, reason: REASON.NO_MATCHING_GRANT, ...(mismatch ? { mismatch } : {}) };
}

/**
 * Does THIS program already hold a
 * grant that covers this exact push? READ-ONLY and NON-CONSUMING — the "covers" question, never the
 * "may I push" one, so a caller can ask it (before filing a follow-up, or on every watchdog tick)
 * without spending a use. It is the ONE definition of "covered": the same `targetMatches` rule
 * `matchPushGrant` decides with, plus the same usability rules, so the two can never disagree.
 *
 *   * an EXACT usable `git_push` grant of this program whose target matches (remote_url, ref, sha), or
 *   * a USABLE standing grant of the program (`program:<id>` grantee, `isStandingTarget`) whose target
 *     matches remote_url + ref — the program-wide grant, gated on the standing switch exactly as
 *     `matchPushGrant` gates it.
 *
 * A grant that is revoked, expired or out of uses covers nothing. The session term of the exact rule is
 * vacuous BY CONSTRUCTION (coverage is asked program-wide, with no single lane in hand): the lane is
 * synthesized from the row's own grantee, so `isUsableGrant` keeps owning the state/action/expiry test.
 * An unreadable grant table is "not covered" — the caller keeps its previous behaviour — and is REPORTED.
 *
 * @param {{db:object, programId:string, remoteUrl:string, ref:string, sha:string, now?:number}} input
 * @returns {{covered:boolean, grant_id?:string, standing?:boolean}}
 */
function pushCoveredByGrant({ db, programId, remoteUrl, ref, sha, now } = {}) {
  const pid = String(programId === undefined || programId === null ? '' : programId).trim();
  if (!db || typeof db.prepare !== 'function' || !pid) return { covered: false };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const asked = { remote_url: remoteUrl, ref, sha };
  let rows = [];
  try {
    // `SELECT *` (never a column list) so a database whose program_grants predates a column answers
    // "nothing covers this" instead of throwing.
    rows = db.prepare("SELECT * FROM program_grants WHERE program_id = ? AND action = 'git_push' AND state = 'active'")
      .all(pid).map(toGrantRow);
  } catch (error) {
    // REPORT and FAIL CLOSED: an unreadable grant table is not a licence to stop asking the owner.
    console.error('[push-guard] grant coverage read failed:', (error && error.message) || error);
    return { covered: false };
  }
  for (const grant of rows) {
    if (!grant || !targetMatches('git_push', grant.target, asked)) continue;
    if (isStandingTarget(grant.target)) {
      // The program-wide grant: only in play when the standing switch is on (matchPushGrant's rule)
      // and only while it is usable — active, unexpired and under its use ceiling.
      if (standingGrantsEnabled() && isUsableStandingGrant(grant, { programId: pid }, at)) {
        return { covered: true, grant_id: String(grant.id), standing: true };
      }
      continue;
    }
    if (isUsableGrant(grant, { sessionId: grant.granteeSessionId }, at)) {
      return { covered: true, grant_id: String(grant.id), standing: false };
    }
  }
  return { covered: false };
}

/**
 * The lane's push decision. A `parsed` carrying more than one push (`parsed.pushes` — a
 * compound command) is judged push by push: EVERY push must resolve and every resolved target must be
 * covered by a grant, so a second push can never hide behind the first.
 * @param {object} input
 * @param {object|null} input.parsed `parseGitPush`'s answer (null = not a push → `pass`)
 * @param {object|null} input.lane `{isProgram, role, sessionId, programId, home}` — `pass` unless this
 *   is a program TL
 * @param {Array} [input.grants] grant rows (`lib/program/grants.js#toGrantRow` shape) for THIS grantee
 * @param {Function} [input.loadInputs] read `{ok, grants, readyTargets, consume}` from the
 *   program's HOME through the forward — used instead of the three fields above for a claim-backed
 *   lane, and only for a push that got this far
 * @param {object} input.resolve `{remoteUrl(remote), revParse(src), defaultPushRef()}`, injected; each
 *   may be async and each rejection is a fail-closed denial. `revParse` is asked only for a source
 *   that is NOT already a full object id (`literalSha`) — a literal sha is never re-read.
 * @param {number} [input.now] clock, for the expiry comparison (defaults to Date.now())
 * @returns {Promise<{decision:'allow'|'deny'|'pass', reason:string, grant_id?:string, grant_ids?:string[]}>}
 */
async function decidePush(input = {}) {
  const parsed = input.parsed;
  if (!parsed || typeof parsed !== 'object') return { decision: 'pass', reason: 'not_a_push' };
  const lane = input.lane && typeof input.lane === 'object' ? input.lane : null;
  if (!lane || lane.isProgram !== true || String(lane.role || '') !== 'tl') {
    return { decision: 'pass', reason: 'not_program_tl' };
  }
  const pushes = Array.isArray(parsed.pushes) && parsed.pushes.length ? parsed.pushes : [parsed];
  // FAIL CLOSED on a shape this reader could not settle (a command substitution or an unbalanced quote
  // in the push arguments): an unresolved parse can never be compared to a grant, so it is a denial.
  if (pushes.some((push) => push && push.ambiguous)) return { decision: 'deny', reason: REASON.UNRESOLVED };
  // Never grantable, in any session, with any quote — the owner's own words cannot make a force
  // push a fast-forward. ANY push in the compound command being force/bulk refuses the whole command.
  const forceOrBulk = (push) => Boolean(push) && (push.force || push.all || push.mirror || push.tags
    || (Array.isArray(push.refspecs) && push.refspecs.some((r) => r && r.force)));
  if (pushes.some(forceOrBulk)) return { decision: 'deny', reason: REASON.FORCE_OR_BULK };
  const resolve = input.resolve;
  if (!resolve || typeof resolve !== 'object') return { decision: 'deny', reason: REASON.UNRESOLVED };
  // Every refspec (or, with none named, git's own default push ref) of every push must resolve to
  // {remote, ref, sha}. A local path / `file://` push is not this guard's business; a compound command
  // with nothing but local pushes is `pass`.
  const wanted = [];
  for (const push of pushes) {
    let remoteUrl;
    try {
      // The push object rides along, so a resolver can read the directory it runs in and a
      // literal resolver can refuse a name. A rejection carrying the literal reason maps to it;
      // every other rejection stays the fail-closed `push_target_unresolved`.
      remoteUrl = String((await resolve.remoteUrl(push.remote || 'origin', push)) || '');
    } catch (error) {
      return { decision: 'deny', reason: resolverDenyReason(error) };
    }
    if (isLocalRemote(remoteUrl)) continue;
    const refspecs = push && Array.isArray(push.refspecs) ? push.refspecs : [];
    const list = refspecs.length ? refspecs : [{ src: null, dst: null, force: false }];
    for (const spec of list) {
      try {
        let dst = spec && spec.dst ? String(spec.dst) : '';
        const explicitSrc = spec && spec.src !== undefined && spec.src !== null ? String(spec.src) : null;
        if (!dst) dst = String((await resolve.defaultPushRef(push)) || '');
        const src = explicitSrc === null ? dst : explicitSrc;
        // `:dst` deletes (an empty source has nothing to compare against a grant, and an uncompared
        // target must never read as a match). Every other source — a branch, a tag, or `HEAD` — flows
        // through the resolution below; a source is refused only when it does not resolve to a 40-hex
        // commit id (the check right after the read).
        if (!src) return { decision: 'deny', reason: REASON.UNRESOLVED };
        const ref = normalizeRef(dst);
        if (!ref || ref === 'HEAD') return { decision: 'deny', reason: REASON.UNRESOLVED };
        // A literal object id is the target already (see literalSha); every other source — a branch, a
        // tag, a path — is resolved here, and a read that throws (killed, timed out, unreadable
        // repository) stays the fail-closed refusal below.
        const literal = literalSha(src);
        if (literal === NULL_SHA) return { decision: 'deny', reason: REASON.UNRESOLVED };
        const sha = literal || String((await resolve.revParse(src, push)) || '').trim().toLowerCase();
        if (!/^[0-9a-f]{40}$/.test(sha)) return { decision: 'deny', reason: REASON.UNRESOLVED };
        // `rawRef` keeps the push's OWN spelling beside the canonical `ref` (the refusal
        // names what the agent typed, not what the guard normalized it to).
        wanted.push({ remoteUrl, ref, sha, rawRef: String(dst) });
      } catch (error) {
        return { decision: 'deny', reason: resolverDenyReason(error) };
      }
    }
  }
  if (!wanted.length) return { decision: 'pass', reason: 'local_remote' };
  // Where the guard's inputs come from. A LOCAL lane passes `grants`/`readyTargets`/
  // `consume` read on this machine (today's path, unchanged). A CLAIM-BACKED lane instead passes
  // `loadInputs` — the forward to the home that holds them — and it is read HERE, after every
  // cheap refusal above: a non-push, a force/bulk push, an unresolvable target or a local-path remote
  // are all decided without a peer call. An unreadable answer is a DENY (fail closed): a grant
  // whose machine cannot be reached is not a grant.
  const inputs = await guardInputsOf(input);
  if (inputs.ok !== true) return { decision: 'deny', reason: REASON.GRANTS_HOME_UNREACHABLE };
  const all = Array.isArray(inputs.grants) ? inputs.grants : [];
  const now = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
  const standingEnabled = input.standingEnabled === undefined ? standingGrantsEnabled() : input.standingEnabled === true;
  const readyTargets = Array.isArray(inputs.readyTargets) ? inputs.readyTargets : [];
  const consume = typeof inputs.consume === 'function' ? inputs.consume : null;
  const ids = [];
  const standingUses = [];
  for (const want of wanted) {
    // The per-target match is
    // ONE function, shared verbatim with the landing guard (lib/program/publication-hold.js). The loop
    // keeps the two accumulators so its output object is byte-identical to the pre-extraction one.
    const result = await matchPushGrant({ lane, want, grants: all, readyTargets, consume, now, standingEnabled });
    if (!result.ok) {
      return { decision: 'deny', reason: result.reason, ...(result.mismatch ? { mismatch: result.mismatch } : {}) };
    }
    if (result.standing) { standingUses.push(result.use); continue; }
    ids.push(result.grant_id);
  }
  return {
    decision: 'allow',
    reason: 'ok',
    grant_id: ids[0] === undefined ? (standingUses[0] ? standingUses[0].grant_id : undefined) : ids[0],
    grant_ids: ids,
    ...(standingUses.length ? { standing: true, standing_uses: standingUses } : {}),
  };
}

module.exports = {
  parseGitPush,
  decidePush,
  // The extracted per-target grant match, shared with the landing guard.
  matchPushGrant,
  // The command with every push clause removed, for judging the REST through the
  // normal cascade. Null for any heredoc.
  commandWithoutPushes,
  isAgentGrantDecisionCall,
  isSessionInputCall,
  isCrossSessionMessageCall,
  isOwnerQuestionCall,
  denyMessage,
  guardInputsOf,
  normalizeRef,
  // The pure "which field diverged" helper, shared with lib/program/ref-canonical.js.
  mismatchField,
  isLocalRemote,
  literalSha,
  parseRefspec,
  // The literal resolver for a push that runs on another machine, its URL test, and
  // the exact refusal text.
  literalResolver,
  isRemoteUrl,
  REMOTE_NEEDS_LITERAL_TEXT,
  // The one directory-composition rule, exported so a test can pin git(1)'s `-C` semantics.
  combineDir,
  // The clause separators the heredoc-aware splitter honours (parity with the old split).
  CLAUSE_SEP_RE,
  isUsableStandingGrant,
  // The non-consuming "is this push already
  // covered" read, shared with lib/program/report.js and lib/program/followup-sweep.js.
  pushCoveredByGrant,
  readyReportFor,
  GRANTS_FLAG_NAME,
  DENY_PREFIX,
  DENY_SUFFIX,
  FORCE_DENY_TEXT,
  CROSS_SESSION_CHAT_TEXT,
  TL_ASK_OWNER_TEXT,
  EM_ASK_OWNER_TEXT,
  // The converted-dialog refusal, its flag reader and the pure builder of the
  // owner question an EM's AskUserQuestion becomes.
  emAskConvertedText,
  emAskConvertEnabled,
  ownerQuestionFromAskUser,
  OPTION_HOW_TO_ANSWER,
  HOME_UNREACHABLE_TEXT,
  REASON,
};
