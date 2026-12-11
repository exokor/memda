'use strict';

// Provenance primitive. Pure — every downstream consumer (store migration, page
// builder, renderer, scroller) imports this module directly, so it must not pull
// in any tools/lib/ dependency or perform I/O.
//
// Classifies a single user-role transcript row into a provenance bucket: is the
// text a real, human-typed prompt, or one of the harness/provider injections
// that also persist as role="user" (teammate relays, subagent completions,
// compaction summaries, local-command echoes, skill-load bodies, interrupted
// markers, or generic harness context blocks)? `lib/provider-user-context.js`'s
// 15-regex classifier stays byte-unchanged; this module is additive.

// The ONE paste recogniser, packages/ctm/public/js/pasted-content.js — Claude Code's strict
// wrapper rule, moved out of this file on purpose. This is the
// module's only require, and it is a pure UMD leaf (no requires, no I/O), so the "no tools/lib/ dependency"
// rule above still holds. The literal-relative edge is admitted by the public runtime closure guard:
// both files ship in the same payload (packages/installer/lib/build-surface.js RELEASE_SURFACE —
// sharedDirectories ['shared'] and ctmDirectories including 'public'), so
// tools/split-file/loader-contract.js#literalSiteAdmission resolves it to a contained payload file
// (verified with tools/check-public-runtime-closure.js on a built candidate).
// The edge is OPTIONAL at load (packages/agent/tests-integration/no-ctm-require.test.js): packages/agent/brain.js
// reaches this module via packages/shared/conversation-admission.js and must load with no CTM checkout on
// disk. Without the recogniser, deliveryScanText() below finds no sole paste body (the earlier
// behaviour); any other load error still throws.
let soleBody = null;
try {
  ({ soleBody } = require('@memda/ctm/public/js/pasted-content.js'));
} catch (err) {
  if (!(err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes('public/js/pasted-content.js'))) throw err;
  /* expected: a standalone Memda checkout without a CTM checkout has no paste recogniser */
}

const PROVENANCE = Object.freeze(['human', 'peer', 'task_notification', 'local_command', 'skill_load',
  'compaction', 'interrupted', 'harness_context', 'subagent']);

// Above this many characters, envelope regexes are run on the first
// SCAN_SLICE_CHARS characters only — every anchored envelope pattern below
// matches well within that window, so this is a no-op for realistic text and
// only protects the pathological giant-message case.
const SCAN_BOUND_CHARS = 65536;
const SCAN_SLICE_CHARS = 4096;

const UNKNOWN_TAG_RE = /^<([a-z][a-z0-9_-]*)[\s>]/i;

// The reasons CTM's OWN deliveries own (ctm_notice added
// later): CTM types a program update batch,
// a session ask, or one of its own `[CTM] …` machine notices into the agent's terminal, so every
// provider transcript records the text as one the human typed. The producer formats are fixed in
// packages/ctm/lib/program/events.js#buildPrompt (the `[program <label>] N updates` header) and
// #eventLine (`<session-ask …>` / `<session-reply …>`), and in
// packages/ctm/lib/session-create/worker-terminal-backstop.js:244 (`'[CTM] ' + notices…`).
// matchCtmDeliveryEnvelope (below) reads the rows out of ENVELOPES by reason, so the table stays the
// one truth — and every consumer of it treats a hit as machine text, never the owner's own prompt.
const CTM_DELIVERY_REASONS = Object.freeze(['ctm_program_delivery', 'ctm_session_ask', 'ctm_notice']);

// Ordered; case-insensitive; anchored at start after trimming leading
// whitespace. First match wins. `special: 'system_reminder_only'` rows are
// handled outside the plain regex-test loop (see isSystemReminderOnly below).
// The first two rows are CTM's own program/ask deliveries, checked FIRST by
// classifyUserProvenance (below) — CTM types them into the terminal, so the
// provider stamps origin.kind === 'human' on them.
const ENVELOPES = Object.freeze([
  { provenance: 'peer', reason: 'ctm_program_delivery', pattern: /^\[program [^\]\n]{1,80}\] \d+ updates?\b/ },
  // An asks-only batch leads with `[session ask(s)] N message(s)` (events.js#buildPrompt, ask-header);
  // a bare `<session-ask|reply id=…>` block is the pre-header format. A mixed batch is a program row above.
  { provenance: 'peer', reason: 'ctm_session_ask', pattern: /^(?:<session-(?:ask|reply) id="|\[session asks?\] \d+ messages?\b)/ },
  // CTM's own machine
  // notices — the worker-stop batch the terminal backstop types into a lead (`[CTM] Delegated worker …
  // stopped: …`), a resumed session's preface (`[CTM] This session continues …`, lib/resume-from-store.js)
  // and the lead-unread digest (`[CTM] These delegated workers finished …`). They are CTM machine text,
  // never the owner's words, so they carry the same `peer` bucket the program/ask rows do; the browser
  // view classifier (public/js/core/message-origin.js SESSION_HEADER_PATTERNS) reads the same literal and
  // rates them `ctm_update`. This is what keeps a stored row out of the Owner view: a `user_prompt` row
  // whose provenance stops being `human` is not a turn prompt (public/js/message-renderer/parts/02-functions.js
  // _isTurnStartRecord) and page-v4 hands it to the fold as a context note.
  { provenance: 'peer', reason: 'ctm_notice', pattern: /^\[CTM\] / },
  { provenance: 'peer', reason: 'peer_relay', pattern: /^Another Claude session sent a message/i },
  { provenance: 'peer', reason: 'agent_message', pattern: /^<agent-message\b/i },
  { provenance: 'task_notification', reason: 'task_notification', pattern: /^<task-notification>/i },
  { provenance: 'local_command', reason: 'local_command_output', pattern: /^<local-command-(?:caveat|stdout|stderr)>/i },
  { provenance: 'local_command', reason: 'command_echo', pattern: /^<command-(?:name|message)>/i },
  { provenance: 'skill_load', reason: 'skill_body', pattern: /^Base directory for this skill:\s+/i },
  { provenance: 'skill_load', reason: 'skill_reinvocation', pattern: /^\(Re-invocation of \// },
  { provenance: 'skill_load', reason: 'skill_body', pattern: /^<skill>\s*<name>/i },
  { provenance: 'compaction', reason: 'continuation_summary', pattern: /^This session is being continued from a previous conversation\b/i },
  { provenance: 'compaction', reason: 'compacted', pattern: /^Compacted\b/i },
  { provenance: 'interrupted', reason: 'interrupted', pattern: /^\[Request interrupted by user(?: for tool use)?\]$/i },
  { provenance: 'interrupted', reason: 'turn_aborted', pattern: /^<turn_aborted>[\s\S]{0,400}<\/turn_aborted>$/i },
  { provenance: 'harness_context', reason: 'usage_limit_notice', pattern: /^Your claude\.ai usage limit has reset/i },
  { provenance: 'harness_context', reason: 'continue_nudge', pattern: /^Continue from where you left off\b/i },
  { provenance: 'harness_context', reason: 'environment_context', pattern: /^<environment_context>/i },
  // The
  // <recommended_plugins> harness block persists as a role="user" row with no other marker, so it
  // fell through to { provenance:'human', reason:'unknown_envelope' } and became a session title
  // — the mis-classification this row prevents. Both the
  // underscored and un-run-together spellings are seen in the wild, so both are listed.
  { provenance: 'harness_context', reason: 'recommended_plugins', pattern: /^<recommended_plugins>/i },
  { provenance: 'harness_context', reason: 'recommended_plugins', pattern: /^<recommendedplugins>/i },
  { provenance: 'harness_context', reason: 'user_instructions', pattern: /^<user_instructions>/i },
  { provenance: 'harness_context', reason: 'permissions_instructions', pattern: /^<permissions instructions>/i },
  { provenance: 'harness_context', reason: 'collaboration_mode', pattern: /^<collaboration_mode>/i },
  { provenance: 'harness_context', reason: 'skills_instructions', pattern: /^<skills_instructions>/i },
  { provenance: 'harness_context', reason: 'plugins_instructions', pattern: /^<plugins_instructions>/i },
  { provenance: 'harness_context', reason: 'agents_md', pattern: /^# AGENTS\.md instructions for\b/i },
  { provenance: 'harness_context', reason: 'image_echo', pattern: /^\[Image:\s*source:\s*(?:"[^"]+"|'[^']+'|[^\]]+)\]$/i },
  { provenance: 'harness_context', reason: 'image_echo', pattern: /^\[Image:\s*original\s+\d+(?:\.\d+)?x\d+(?:\.\d+)?,\s*displayed at\s+\d+(?:\.\d+)?x\d+(?:\.\d+)?\.\s*Multiply coordinates by\s+[0-9.]+\s+to map to original image\.?\]$/i },
  { provenance: 'harness_context', reason: 'system_reminder_only', special: 'system_reminder_only' },
  { provenance: 'harness_context', reason: 'resume_id_echo', pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, providerOnly: 'openai' },
]);

// Exports below this point are additive (bin/conversation-provenance-lint.js
// follow-up): presentation code that needs to DETECT the same envelope
// shapes ENVELOPES classifies on -- e.g. extracting the `<command-name>`/
// `<command-args>` text for display, or the `<local-command-stdout>` body --
// is not deciding provenance, so it doesn't call classifyUserProvenance, but
// it must not re-derive the literal marker strings either (that's exactly
// the ad-hoc-detection drift this module exists to prevent). These are the
// same shapes as the `command_echo`/`local_command_output`/`peer_relay`/
// `agent_message` ENVELOPES rows above, exported with capture groups where a
// caller needs the enclosed text; no behavior change to ENVELOPES itself.
// A real envelope inserts
// `<command-message>...</command-message>` BETWEEN `</command-name>` and `<command-args>`
// (verified: "/model opus"'s own JSONL record) -- the old pattern required them adjacent, so
// `<command-args>` never matched and a real argument silently came back empty every time.
const COMMAND_ENVELOPE_RE = /<command-name>([^<]*)<\/command-name>(?:\s*<command-message>[^<]*<\/command-message>)?(?:\s*<command-args>([^<]*)<\/command-args>)?/;
const LOCAL_COMMAND_STDOUT_RE = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/;
const PEER_RELAY_PREFIX_RE = /^(Another Claude session sent a message:|<agent-message|\[SYSTEM NOTIFICATION)/;

// Additions: the same
// "detect the shape, don't re-derive the marker strings" rule as the block
// above, for the envelope tags the Claude fidelity renderer must fold out of
// the printed transcript (pasted-text blocks, IDE selection echoes, shell
// tool tags, task-notification summaries, system-reminder blocks wherever
// they appear -- user text AND tool_result previews).
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
// Paste-wrapper recognition moved to packages/ctm/public/js/pasted-content.js, Claude
// Code's strict rule.
const IDE_SELECTION_RE = /<ide_selection>[\s\S]*?<\/ide_selection>/g;
const TASK_NOTIFICATION_RE = /^<task-notification>([\s\S]*?)<\/task-notification>/i;
const TASK_NOTIFICATION_SUMMARY_RE = /<summary>([\s\S]*?)<\/summary>/i;
const BASH_INPUT_RE = /^<bash-input>([\s\S]*?)<\/bash-input>/i;
const BASH_STDOUT_RE = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/i;
const BASH_STDERR_RE = /<bash-stderr>([\s\S]*?)<\/bash-stderr>/i;

function leadingTrim(text) {
  return text.replace(/^\s+/, '');
}

// The whole text (after leading-trim) is one or more <system-reminder>…
// </system-reminder> blocks and nothing else: strip every such block; if the
// remainder is empty (and at least one block was present), it's a match.
// Never run on oversize text (the bound skips this row entirely).
function isSystemReminderOnly(trimmed) {
  if (!/<system-reminder>/i.test(trimmed)) return false;
  const stripped = trimmed.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
  return stripped.trim() === '';
}

function scannableSlice(text) {
  return text.length > SCAN_BOUND_CHARS ? text.slice(0, SCAN_SLICE_CHARS) : text;
}

// The peer rows of ENVELOPES: the two native cross-session envelopes whose text Claude Code
// can also wrap in a paste block.
const PEER_ENVELOPE_REASONS = Object.freeze(['peer_relay', 'agent_message']);

// The text an envelope test reads — the row's SOLE paste body when the whole prompt is one paste
// block (Claude Code stores a multi-line PTY delivery as
// `\n\n<pasted_content id="hhhh">\n<body>\n</pasted_content id="hhhh">\n`, so the wrapped text never
// matches the anchored headers and the delivery reads as the owner's prompt), else the text itself.
// A missing/odd helper degrades to "no sole body", never to a throw: this runs at ingest.
// Above SCAN_BOUND_CHARS the body is not resolved — the unwrap is a whole-string regex pass, and
// every envelope path here already declines to classify oversize text by length alone (V8 flattens a
// string before ANY regex op, so the bound is what keeps a giant row from forcing that allocation).
function deliveryScanText(text) {
  const raw = typeof text === 'string' ? text : '';
  let subject = raw;
  if (raw.length <= SCAN_BOUND_CHARS && typeof soleBody === 'function') {
    const body = soleBody(raw);
    if (typeof body === 'string') subject = body;
  }
  return leadingTrim(scannableSlice(subject));
}

// Claude Code built-in local slash commands: their `<command-name>` echo is a harness
// transcript artifact, not a prompt. Any other command name is a skill / custom command
// invocation (`/design-doc do a deep dive...`), which IS a prompt the user typed.
const BUILTIN_LOCAL_COMMANDS = Object.freeze([
  'compact', 'clear', 'model', 'status', 'cost', 'config', 'help', 'doctor', 'login', 'logout',
  'mcp', 'memory', 'permissions', 'resume', 'exit', 'quit', 'bug', 'release-notes', 'terminal-setup',
  'vim', 'export', 'rename', 'context', 'init', 'review', 'add-dir', 'agents', 'hooks', 'ide',
  'install-github-app', 'pr-comments', 'privacy-settings', 'upgrade',
]);

// {name (no leading slash), args} of a command echo, or null. Claude writes the echo in two
// orders: command-name first (builtins) or command-message first (skills, e.g. the real
// /design-doc row), so COMMAND_ENVELOPE_RE alone only covers one. The args tag may be
// unterminated when the caller holds a truncated copy of the text.
function parseCommandEcho(text) {
  const raw = String(text || '');
  if (!/^\s*<command-(?:name|message)>/i.test(raw)) return null;
  const match = COMMAND_ENVELOPE_RE.exec(raw)
    || /<command-name>([^<]*)<\/command-name>/.exec(raw)
    || /<command-message>([^<]*)<\/command-message>/.exec(raw);
  if (!match) return null;
  const argsMatch = /<command-args>([\s\S]*?)(?:<\/command-args>|$)/.exec(raw);
  return { name: String(match[1] || '').trim().replace(/^\//, ''), args: argsMatch ? argsMatch[1] : '' };
}

// The one place the builtin-vs-skill split lives: `trimmed` is a leading-trimmed text that
// starts with `<command-name>`. Used by the pre-origin check and by matchEnvelope's
// command_echo hit so both agree. It is exported for the Term renderer's `skill` bit on
// a `command` turn -- the file-window's prompt marks then read the SAME rule the store does.
function resolveCommandEcho(trimmed) {
  const echo = parseCommandEcho(trimmed);
  const name = echo ? echo.name.toLowerCase() : '';
  if (name && !BUILTIN_LOCAL_COMMANDS.includes(name)) {
    return { provenance: 'human', reason: 'skill_invocation' };
  }
  return { provenance: 'local_command', reason: 'command_echo' };
}

// The two command envelopes, checked BEFORE origin.kind === 'human' (Claude >= 2.1.28x
// stamps origin.kind=human on /compact echoes and local-command caveat/stdout rows).
function matchCommandEnvelope(text) {
  const trimmed = leadingTrim(scannableSlice(text));
  if (/^<local-command-(?:caveat|stdout|stderr)>/i.test(trimmed)) {
    return { provenance: 'local_command', reason: 'local_command_output' };
  }
  if (/^<command-(?:name|message)>/i.test(trimmed)) return resolveCommandEcho(trimmed);
  return null;
}

function matchEnvelope(text, provider, envelopesTable) {
  const oversize = text.length > SCAN_BOUND_CHARS;
  const trimmed = leadingTrim(scannableSlice(text));
  // A peer envelope can also arrive paste-wrapped, so its rows test the sole body. Computed
  // once, and only when the table actually has a peer row to test (the pure paths never pay for it).
  let peerSubject = null;
  for (const row of envelopesTable) {
    if (row.providerOnly && row.providerOnly !== provider) continue;
    if (row.special === 'system_reminder_only') {
      if (oversize) continue; // skipped for oversize text
      if (isSystemReminderOnly(trimmed)) return row;
      continue;
    }
    let subject = trimmed;
    if (PEER_ENVELOPE_REASONS.includes(row.reason)) {
      if (peerSubject === null) peerSubject = deliveryScanText(text);
      subject = peerSubject;
    }
    if (row.pattern.test(subject)) {
      if (row.reason === 'command_echo') return Object.assign({}, row, resolveCommandEcho(subject));
      return row;
    }
  }
  return null;
}

// A CTM
// program / lane / session-ask notice typed into a CODEX lead's PTY is wrapped WHOLE as a Codex
// contextual fragment with the exact source `ctm_program`, and this file owns BOTH ends of that
// format — the producer `wrapCodexContextFragment` (re-exported by
// packages/ctm/lib/program/events-render.js, its historical home) and the reader
// `codexNoticeBody` below — so the producer and the classifier can never drift on the two literals.
// The producer lives HERE, not in a separate shared leaf: a new shared module imported by this file
// would inherit this file's own test-reach closure (every test that classifies provenance) and become
// a NEW `hubFilesOver25Pct` hub, so ONE file owning both ends is what holds the reach budget
// (tools/test-reach-lint.js) while keeping the two literals single-sourced.
//
// Codex stores the wrapped row back verbatim as a role=user response_item and hides the turn
// (event_mapping.rs:114-117), so the anchored delivery headers below never see the notice body and the
// row would classify as the owner's own prompt (human/unknown_envelope) and enter the human prompt
// index. Unwrap this ONE wrapper — and only this source — so a wrapped notice reads exactly as its
// unwrapped form does. Codex's own matcher requires the trimmed text to start at the open marker and
// end at the close marker with nothing outside them
// (`codex-rs/core/src/context/internal_model_context.rs` `matches_text`), so the two literals
// below ARE that exact shape. Any OTHER source (`user_goal`, `environment_context`, …) is a different
// runtime-owned fragment, not CTM's own text, and is left exactly as today.

// The source label Codex's `InternalContextSource` permits (`[a-z][a-z0-9_]*`,
// internal_model_context.rs#is_valid_source).
const CODEX_NOTICE_SOURCE = 'ctm_program';

// The two literals Codex's `matches_text` classifies on. `wrapCodexContextFragment` emits them and
// `codexNoticeBody` reads them, so they are defined ONCE here.
const CODEX_NOTICE_OPEN = `<codex_internal_context source="${CODEX_NOTICE_SOURCE}">\n`;
const CODEX_NOTICE_CLOSE = '\n</codex_internal_context>';

/**
 * Wrap a CTM notice whole as a Codex contextual fragment.
 *
 * Codex remote compaction keeps role=user messages verbatim up to a 64,000-token budget
 * (compact_remote_v2.rs:93,648-660) but DROPS a user message whose trimmed text starts with
 * `<codex_internal_context` + ` source="…">` and ends with `</codex_internal_context>`
 * (context/contextual_user_message.rs:24-41, context-fragments/src/fragment.rs:163-177); the
 * message still starts a turn and reaches the model (session/turn_input.rs:241-330,397-400). The
 * installed codex-cli 0.172.0 binary carries the markers. The marker spelling is Codex's
 * own render: `format!(" source=\"{source}\">\n{body}\n")` under the
 * `<codex_internal_context` start marker (context/internal_model_context.rs:10-14,118-121).
 *
 * `text.trim()` is the body, so the wrapped result trims back to exactly the open marker, the body
 * and the close marker with nothing outside them — the shape `matches_text` classifies. Pure.
 */
function wrapCodexContextFragment(text) {
  return `${CODEX_NOTICE_OPEN}${String(text).trim()}${CODEX_NOTICE_CLOSE}`;
}

// The notice body of a whole CTM Codex fragment, else null. Whole-string and pure: the text must
// start at the open marker and end at the close marker, with the body strictly between them.
function codexNoticeBody(text) {
  if (typeof text !== 'string') return null;
  if (!text.startsWith(CODEX_NOTICE_OPEN) || !text.endsWith(CODEX_NOTICE_CLOSE)) return null;
  return text.slice(CODEX_NOTICE_OPEN.length, text.length - CODEX_NOTICE_CLOSE.length);
}

// The text the CTM-delivery rules read: the Claude paste body when the prompt is exactly one paste
// block (`deliveryScanText`), else the raw text — and, when that result is a whole CTM
// Codex fragment, the fragment's notice body. Bounded by the same scan window as
// `deliveryScanText`, so a row over SCAN_BOUND_CHARS keeps the pre-existing "too big to unwrap"
// degradation (the open marker is in the 4096-char slice, the close marker is not, so no unwrap).
function ctmDeliverySubject(text) {
  const scanned = deliveryScanText(text);
  const body = codexNoticeBody(scanned);
  return body === null ? scanned : leadingTrim(scannableSlice(body));
}

// CTM's own program/ask deliveries only, or null. Same
// bounded scan as matchEnvelope: leading-trim the scannable slice (whitespace
// after an oversize slice is not trimmed, matching matchEnvelope's own bound).
// Called FIRST by classifyUserProvenance — CTM types these into the terminal, so
// they carry origin.kind === 'human' on the provider row and must win over that.
// The test runs on the row's sole paste body when the prompt is exactly one
// paste block, so a NEW wrapped delivery is stamped `peer` at ingest and the 878
// already-stored wrapped rows are covered at read time with no backfill.
// A whole CTM Codex fragment is read through `ctmDeliverySubject` (its notice body).
function matchCtmDeliveryEnvelope(text) {
  const trimmed = ctmDeliverySubject(text);
  for (const row of ENVELOPES) {
    if (!CTM_DELIVERY_REASONS.includes(row.reason)) continue;
    if (row.pattern.test(trimmed)) return row;
  }
  return null;
}

// The two CTM PEER-delivery
// markers — the program-update header (`ctm_program_delivery`) and the session-ask header
// (`ctm_session_ask`). A Stop-hook `task_notification` that CONTAINS one of them is carrying new
// work CTM typed into the terminal, so the CTM turn gate recalls it instead of skipping it as a
// machine turn. The markers are the SAME ENVELOPES rows classifyUserProvenance already reads
// (declared once, above); this list only names the two reasons, so the gate can never drift from
// the classifier — export it, never copy the literals.
const PEER_DELIVERY_MARKER_REASONS = Object.freeze(['ctm_program_delivery', 'ctm_session_ask']);

// The two peer-delivery markers are start-anchored (`^…`), so "the text CONTAINS the marker" means
// "the marker begins a line" — the same pattern SOURCE tested with the multiline flag. The scan
// subject is `ctmDeliverySubject`, exactly the text `matchCtmDeliveryEnvelope` reads (the sole paste
// body when the whole prompt is one paste block, else the raw leading-trimmed slice; a whole CTM
// Codex fragment reads as its notice body), so a delivery wrapped either way is found here
// too. Pure: no I/O, no state.
function hasPeerDeliveryMarker(text) {
  const subject = ctmDeliverySubject(text);
  for (const row of ENVELOPES) {
    if (!PEER_DELIVERY_MARKER_REASONS.includes(row.reason)) continue;
    const pattern = row.pattern.multiline === true
      ? row.pattern
      : new RegExp(row.pattern.source, `${row.pattern.flags}m`);
    if (pattern.test(subject)) return true;
  }
  return false;
}

// `from`: for peer rows, the `from="…"` attribute of a leading
// `<agent-message from="…">` element when present, else null. For
// task_notification rows, the `<task-id>` text when present, else null.
// The sender is read off the SAME text the ENVELOPES
// test read — `deliveryScanText`, the sole paste body when the whole prompt is one paste block, else
// the raw text. The two regexes below are unanchored, so today the raw scan happens to find a wrapped
// `<agent-message from="X">` too; reading the classifier's own text keeps the pair in step if either
// is ever anchored, and there is one rule for "which text is this row classified by" rather than two.
function extractFrom(text, provenance) {
  if (provenance !== 'peer' && provenance !== 'task_notification') return null;
  const scan = deliveryScanText(text);
  if (provenance === 'peer') {
    const match = /<agent-message\s+[^>]*\bfrom="([^"]*)"/i.exec(scan);
    return match ? match[1] : null;
  }
  const match = /<task-id>([^<]*)<\/task-id>/i.exec(scan);
  return match ? match[1] : null;
}

/**
 * @param {object} input
 * @param {'claude'|'openai'} input.provider
 * @param {object} [input.entry]     // raw JSONL entry (claude) or rollout item (openai); may be absent (backfill)
 * @param {string} input.text        // normalized visible text of the row (may be '')
 * @param {object} [input.metadata]  // parser metadata when available ({ sourceKind, originalRole, ... })
 * @param {object} [options]
 * @param {Array}  [options.envelopes] // override the ENVELOPES table (used by tests only)
 * @returns {{ provenance: string, tier: 1|2|3|4|5|6, reason: string, from: string|null, unknownTag: string|null }}
 */
function classifyUserProvenance(input, options) {
  const provider = input && input.provider;
  const entry = (input && input.entry) || {};
  const text = typeof (input && input.text) === 'string' ? input.text : '';
  const metadata = (input && input.metadata) || {};
  const envelopesTable = (options && options.envelopes) || ENVELOPES;

  let provenance;
  let tier;
  let reason;
  let unknownTag = null;

  const originKind = entry.origin && typeof entry.origin.kind === 'string' ? entry.origin.kind : null;

  // CTM's own program/ask deliveries are typed into the terminal by CTM, so the
  // provider stamps origin.kind === 'human' on them. They are peer rows, never
  // the owner's prompt — checked before commandHit and before the human branch.
  const ctmHit = matchCtmDeliveryEnvelope(text);
  const commandHit = (ctmHit || originKind !== 'human') ? null : matchCommandEnvelope(text);
  if (ctmHit) {
    provenance = ctmHit.provenance; tier = 1; reason = ctmHit.reason;
  } else if (commandHit) {
    provenance = commandHit.provenance; tier = 1; reason = commandHit.reason;
  } else if (originKind === 'human') {
    provenance = 'human'; tier = 1; reason = 'origin_human';
  } else if (originKind === 'peer') {
    provenance = 'peer'; tier = 1; reason = 'origin_peer';
  } else if (originKind === 'task-notification') {
    provenance = 'task_notification'; tier = 1; reason = 'origin_task_notification';
  } else if (originKind === 'auto-continuation') {
    // Seen live on isMeta rows: the harness re-prompts itself to continue a
    // turn it had to break up. Field-authoritative, so it never reaches the
    // text-envelope tiers. Every OTHER unknown origin.kind still falls
    // through to the tiers below.
    provenance = 'harness_context'; tier = 1; reason = 'auto_continuation';
  } else if (entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true) {
    provenance = 'compaction'; tier = 2; reason = 'compact_summary_flag';
  } else if (metadata.sourceKind === 'subagent' || entry.isSidechain === true) {
    provenance = 'subagent'; tier = 3; reason = 'sidechain_or_subagent_metadata';
  } else if (entry.isMeta === true) {
    const hit = matchEnvelope(text, provider, envelopesTable);
    if (hit) {
      provenance = hit.provenance; tier = 4; reason = hit.reason;
    } else {
      provenance = 'harness_context'; tier = 4; reason = 'is_meta_unmatched';
    }
  } else {
    const hit = matchEnvelope(text, provider, envelopesTable);
    if (hit) {
      provenance = hit.provenance; tier = 5; reason = hit.reason;
    } else {
      provenance = 'human'; tier = 6; reason = 'default';
      const trimmed = leadingTrim(scannableSlice(text));
      const tagMatch = UNKNOWN_TAG_RE.exec(trimmed);
      if (tagMatch) {
        unknownTag = tagMatch[1];
        reason = 'unknown_envelope';
      }
    }
  }

  return { provenance, tier, reason, from: extractFrom(text, provenance), unknownTag };
}

// The stored kind of a user-role row, decided by its provenance alone.
// '' or unknown provenance fails closed to 'context_note'.
function userRowKind(provenance) {
  return provenance === 'human' ? 'user_prompt' : 'context_note';
}

// A Claude Code prompt the user sent while a turn was running is written as an
// attachment, not a `type:"user"` record. Return the user entry it stands for.
function claudeQueuedPromptEntry(entry) {
  if (!entry || typeof entry !== 'object' || entry.type !== 'attachment') return null;
  const att = entry.attachment;
  if (!att || typeof att !== 'object' || att.type !== 'queued_command' || att.commandMode !== 'prompt') return null;
  const prompt = att.prompt;
  const ok = typeof prompt === 'string' ? prompt.trim().length > 0 : (Array.isArray(prompt) && prompt.length > 0);
  if (!ok) return null;
  return {
    type: 'user',
    uuid: entry.uuid,
    parentUuid: entry.parentUuid,
    sessionId: entry.sessionId,
    timestamp: att.timestamp || entry.timestamp,
    isSidechain: entry.isSidechain === true,
    origin: att.origin,
    promptId: att.source_uuid,
    message: { role: 'user', content: prompt },
  };
}

module.exports = {
  claudeQueuedPromptEntry, userRowKind,
  PROVENANCE, classifyUserProvenance, matchCtmDeliveryEnvelope, CTM_DELIVERY_REASONS,
  hasPeerDeliveryMarker, PEER_DELIVERY_MARKER_REASONS,
  ENVELOPES, BUILTIN_LOCAL_COMMANDS, parseCommandEcho, resolveCommandEcho, UNKNOWN_TAG_RE,
  COMMAND_ENVELOPE_RE, LOCAL_COMMAND_STDOUT_RE, PEER_RELAY_PREFIX_RE,
  SYSTEM_REMINDER_RE, IDE_SELECTION_RE,
  TASK_NOTIFICATION_RE, TASK_NOTIFICATION_SUMMARY_RE,
  BASH_INPUT_RE, BASH_STDOUT_RE, BASH_STDERR_RE,
  // The fragment format's own two ends — the producer `wrapCodexContextFragment` /
  // `CODEX_NOTICE_SOURCE` (re-exported by packages/ctm/lib/program/events-render.js) and the
  // reader `codexNoticeBody` — so the DISPLAY paths (the Codex Term/history renderer, the conversation
  // parser) read the ONE predicate the classifier above reads instead of copying the two literals a
  // third time, and a test that only needs the fragment shape imports it here.
  codexNoticeBody, CODEX_NOTICE_SOURCE, wrapCodexContextFragment,
};
