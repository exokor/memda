'use strict';

// Claude Code fullscreen-TUI-faithful terminal ANSI synthesizer.
//
// WHY THIS EXISTS
// The old `renderClaudeHistoryAnsi` (formerly lib/codex-history-terminal-
// renderer.js's CLAUDE_TABLE) painted every row bold and dumped injected
// skill bodies verbatim -- nothing like what Claude Code 2.1.x actually
// paints. This module replaces that look in place: `>` prompts with
// envelopes collapsed, `● ` markdown answers, collapsed tool calls, compact
// dividers, and an interrupt marker -- while staying pure/deterministic
// (same input => byte-identical rows) the same way the codex renderer is.
// Replaced the assistant-Markdown path with a real lexer (see
// lib/claude-markdown-ansi.js) and added the envelope table below so
// harness/provider envelope tags (pasted-content blocks, task notifications, bash tool
// tags, IDE selection echoes, system reminders) never leak onto the printed screen.
//
// TWO ENTRY SHAPES, ONE SET OF ROW RENDERERS:
//   - parseClaudeTranscript/renderClaudeTranscriptAnsi operate on RAW parsed
//     JSONL records (one JS object per `JSON.parse(line)`) and understand
//     provider-record concerns the message parser does not: parentUuid chain
//     ordering, command-envelope tags (name/args/stdout — see the exported
//     regexes in ../../shared/conversation-provenance.js), compact_boundary
//     + isCompactSummary pairing, turn_duration
//     footers, queued-prompt attachment normalization (a prompt typed
//     mid-turn arrives as attachment/queued_command, not type:"user"), and
//     tool_use/tool_result pairing with a 3-consecutive-call
//     collapse. This is the API the golden fixtures and unit tests drive.
//   - renderClaudeHistoryMessages is an ADAPTER from the parser's already-
//     structured `messages` array (role/text/metadata.kind, the shape
//     lib/jsonl-conversation-parser.js + lib/structured-capture.js produce)
//     to the same row renderers. This is what lib/codex-history-terminal-
//     renderer.js's renderClaudeHistoryAnsi delegates to (v1 route,
//     lib/rollout-history-render.js) and what lib/transcript-history-window.js
//     calls per-row for the v2 window (a transcript_events row IS one parsed
//     message, not a raw JSONL line -- see that file's per-row comment).
//     Cross-record tool-call collapsing does not apply at that per-row
//     granularity; a lone tool_call row renders uncollapsed and, absent its
//     paired tool_result row, without a preview -- both documented limits.
//
// CONTRACT: pure + deterministic, no DOM/clock/random. An unknown/unhandled
// kind degrades to zero rows (never invented decoration) and is counted in
// fallbackCount/fellBack the same way the codex renderer does.

const path = require('path');
const marked = require('marked');
const {
  _internal: {
    SGR, sgr, renderRule, prettifyToolName, stableMessageRowId,
  },
} = require('./codex-history-terminal-renderer');
const { _jsonlContentText } = require('./jsonl-conversation-parser');
const {
  COMMAND_ENVELOPE_RE, LOCAL_COMMAND_STDOUT_RE, PEER_RELAY_PREFIX_RE, UNKNOWN_TAG_RE,
  SYSTEM_REMINDER_RE, IDE_SELECTION_RE,
  TASK_NOTIFICATION_RE, TASK_NOTIFICATION_SUMMARY_RE,
  BASH_INPUT_RE, BASH_STDOUT_RE, BASH_STDERR_RE,
  // The builtin-vs-skill split for a `command` turn's `skill` bit -- the same rule the
  // conversation store uses (skill -> human/user_prompt, builtin -> local_command). Never re-derived here.
  resolveCommandEcho,
} = require('@memda/shared/conversation-provenance');
// The ONE strict paste-wrapper recogniser (line-exact opener/closer pair, 4 lowercase
// hex ids) lives in public/js/pasted-content.js. Nothing here re-derives it.
const PastedContent = require('../public/js/pasted-content');
// wrap/measure/pad through the ONE width authority that matches the xterm.js
// pane this renders into, not a hand-written East-Asian-Width table -- `wrapToCells`/
// `stringCellWidth`/`truncateToCells` no longer flow from the codex renderer into this one.
const {
  wrapToCells, stringCellWidth, truncateToCells, padToCells,
} = require('./terminal-cell-width');
// The ONE origin predicate decides whether a stored
// user prompt is the owner's or a session delivery's. Nothing here re-derives an envelope literal;
// the renderer only asks and draws (the same lib-requires-public/js/core pattern as
// lib/session-list-delta.js).
const { messageOrigin } = require('../public/js/core/message-origin');
// The assistant-Markdown path is a real lexer (marked.lexer), never the codex
// renderer's regex state machine -- see that module's header for why nesting needs specific
// SGR "off" codes instead of a blanket reset.
const { emitMarkdownRows } = require('./claude-markdown-ansi');
// The layout rules for the ONE display
// where Claude draws a Bash call UNCOLLAPSED -- a result carrying `toolUseResult.bashEditDiff`. Pure
// module; this renderer only sequences its rows and applies the SGR.
const {
  isShowableBashEditDiff, gitStepMovesTree, bashCommandLabel, splitCwdReset, previewRows, bashDiffRows,
} = require('./claude-bash-edit-diff');

// --- style table --------------------------------------------------------
// Corrected: the shipped renderer painted every wrapped tool-call
// continuation line bold (the "bold-everything" signature it criticised) and had no
// prompt/command background band. `promptBand` carries the dim-fg-on-236-bg pair so a "> /cmd"
// row reads as a full-width band once padded to `ctx.cols` (see `padToCells`); `toolBullet`
// separates the cyan "● " tool-call bullet from its now-DEFAULT-colour name/args text;
// `result`/`runLabel` move from dim(2) to bright-black(90) to match the reference screen's grey
// "⎿ preview" / "Ran N shell commands" rows -- `dim` stays 2 for the footer, command stdout, and
// the (unchanged) compact rule.
const CLAUDE_STYLE = Object.freeze({
  // promptBand's background corrected: 48;5;237, not 236.
  prompt: [SGR.dim], promptBand: [SGR.dim, 48, 5, 237],
  bullet: [], toolBullet: [36], bold: [SGR.bold], dim: [SGR.dim],
  code: [38, 5, 180], toolName: [], result: [90], runLabel: [90],
  footer: [SGR.dim], separator: [SGR.dim],
});

// The SGR the real screen paints on a re-drawn Bash diff's rows (read from painted `a`
// fields). The gutter, the sign and the text share one sequence each -- stdout/stderr preview rows
// and every `⎿` row use CLAUDE_STYLE.result instead, and a fold/note row uses CLAUDE_STYLE.dim.
const CLAUDE_BASH_DIFF_STYLE = Object.freeze({
  add: [38, 5, 77, 48, 5, 22],
  remove: [38, 5, 167, 48, 5, 52],
  context: [2, 38, 5, 231],
});

function _bashDiffSgr(style) {
  if (style === 'add' || style === 'remove' || style === 'context') return CLAUDE_BASH_DIFF_STYLE[style];
  return style === 'dim' ? CLAUDE_STYLE.dim : CLAUDE_STYLE.result;
}

// The Markdown emitter's own style table, reusing CLAUDE_STYLE's colours where they
// overlap. Inline spans nest (see lib/claude-markdown-ansi.js header), so every attribute
// carries its OWN "off" code (22/23/29/39) rather than a blanket reset.
const MARKDOWN_STYLE = Object.freeze({
  bold: CLAUDE_STYLE.bold, boldOff: [22],
  italic: [SGR.italic != null ? SGR.italic : 3], italicOff: [23],
  del: [9], delOff: [29],
  code: CLAUDE_STYLE.code, codeOff: [39],
  dim: CLAUDE_STYLE.dim,
});

// The values below started as placeholders and were corrected against a
// real screen. Fields marked "verified" were confirmed there; `toolResultExpandHint`
// was never exercised (no tool-result preview long enough to truncate) and stays an
// unverified placeholder.
const CLAUDE_FIDELITY = Object.freeze({
  // The composer's own input marker AND every prompt/command
  // row echoed into history use U+276F "❯" -- never the ASCII '>' this renderer used to hardcode.
  promptGlyph: '❯',
  // On macOS the assistant-text bullet and every uncollapsed
  // tool-call bullet (both share one glyph) are U+23FA "⏺".
  assistantBullet: '⏺',
  // Every NON-macOS platform paints
  // the same two bullets as U+25CF "●" -- Claude Code 2.1.317's own rule is P()==="macos"?"⏺":"●".
  assistantBulletOther: '●',
  // The raw tool_use name a JSONL record carries is not
  // always what the TUI displays -- "Edit" paints as "Update(<path>)". Verified for this one
  // tool only; Write/Bash/Read all displayed their own raw name unchanged.
  toolDisplayName: Object.freeze({ Edit: 'Update' }),
  toolResultExpandHint: '(ctrl+o to expand)', // NOT verified -- unverified placeholder, unchanged.
});

// The platform decides the assistant/tool-call bullet exactly as Claude Code does
// (2.1.317: `P()==="macos"?"⏺":"●"`). Absent or non-string platform -> the macOS glyph, i.e. this
// renderer's output byte for byte; 'darwin' -> "⏺"; every other string ('linux', 'win32')
// -> "●". Only production callers that render THIS host's transcript pass `process.platform`.
function assistantBulletFor(platform) {
  return typeof platform !== 'string' || platform === 'darwin'
    ? CLAUDE_FIDELITY.assistantBullet
    : CLAUDE_FIDELITY.assistantBulletOther;
}

// Both renderers seed `ctx.bullet` from `assistantBulletFor(opts.platform)`; a helper called with a
// ctx that lacks it (none today, but the two helpers predate the field) falls back to the macOS glyph
// so its output is unchanged.
function _bulletOf(ctx) {
  return ctx && typeof ctx.bullet === 'string' ? ctx.bullet : CLAUDE_FIDELITY.assistantBullet;
}

function stylize(text, codes) {
  const open = sgr(codes);
  return open ? `${open}${text}\x1b[0m` : text;
}

const LOCAL_STDOUT_RE = LOCAL_COMMAND_STDOUT_RE;
const AGENT_MESSAGE_RE = PEER_RELAY_PREFIX_RE;
const INTERRUPT_RE = /^\[Request interrupted by user\]/;

function _stripSystemReminder(text) {
  return String(text == null ? '' : text).replace(SYSTEM_REMINDER_RE, '').trim();
}

// The prompt-band text of a
// raw user record is its TEXT blocks only (`text`/`input_text`, joined '\n'; a plain-string content passes
// through). `_jsonlContentText` appends a per-message `[Image #n]` token for every image block, which the
// prompt band then wraps as a second row Claude never drew -- the images are drawn by `_renderPrompt`'s own
// gutter rows instead. `_jsonlContentText` itself is unchanged: the conversation view, tail-merge and the
// prompt index all still rely on its tokens.
function _contentTextBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if ((block.type === 'text' || block.type === 'input_text') && block.text) parts.push(block.text);
  }
  return parts.join('\n');
}

// Claude writes a prompt typed mid-turn as an
// attachment/queued_command record, not a type:"user" record. Claude's own screen draws it as a prompt.
/**
 * @param {object} rec  one raw JSONL record
 * @returns {object|null} a NEW synthetic user record when rec is an eligible queued prompt, else null
 */
function _queuedPromptAsUserRecord(rec) {
  if (!rec || typeof rec !== 'object' || rec.type !== 'attachment') return null;
  // A RECORD-level isMeta record is harness bookkeeping and stays hidden -- declining it here
  // leaves the raw record to the loop's own `rec.isMeta === true` skip ("unchanged"), so the
  // synthetic record never carries a meta flag into the user branch.
  if (rec.isMeta === true) return null;
  const a = rec.attachment;
  if (!a || typeof a !== 'object' || a.type !== 'queued_command') return null;
  if (a.commandMode !== 'prompt' || a.isMeta === true) return null;
  const p = a.prompt;
  const text = typeof p === 'string' ? p
    : Array.isArray(p)
      ? p.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
      : '';
  if (text.trim() === '' || text.trimStart().startsWith('<')) return null;
  return {
    uuid: rec.uuid,
    parentUuid: rec.parentUuid,
    timestamp: rec.timestamp,
    isSidechain: rec.isSidechain,
    cwd: rec.cwd,
    type: 'user',
    message: { role: 'user', content: a.prompt },
    imagePasteIds: Array.isArray(a.imagePasteIds) ? a.imagePasteIds : undefined,
  };
}

// The envelope name is returned WITHOUT its leading slash(es) -- `_renderCommand` is the
// one place that prints the single '/' back. The shared command-envelope regex is unchanged;
// only what this module does with its capture group changes (this was the "> //model" bug: the
// name used to keep its own slash and `_renderCommand` prepended a second one).
function _commandEnvelope(text) {
  const m = String(text || '').match(COMMAND_ENVELOPE_RE);
  if (!m) return null;
  return { name: (m[1] || '').trim().replace(/^\/+/, ''), args: (m[2] || '').trim() };
}

// Is this command echo the OWNER's own turn? A skill invocation (`/design-doc ...`,
// `/fix-issue 123`) is a prompt the user typed; a builtin (`/compact`, `/model`, ... per
// BUILTIN_LOCAL_COMMANDS) is a local command whose output is context, not a prompt. The split itself
// lives in packages/shared/conversation-provenance.js (`resolveCommandEcho`), the same rule the conversation
// store applies, so the Term prompt band and the Conv outline agree on what an owner prompt is.
// The `command` turn carries the answer as `skill` (branch 1 of the walk below); the file-window
// then marks it as a prompt and gives its rows kind 'prompt', which is what makes the Term
// pinned header follow a `/design-doc …` invocation instead of an older plain prompt. A builtin keeps
// `skill: false` and is never a mark. (This rationale lives here rather than inline because
// `parseClaudeTranscript` sits exactly on its frozen own-line budget in lint/function-size-baseline.json
// -- the flag itself is a line-neutral edit; do not grow that function for prose.)
function _commandEchoIsSkill(text) {
  return resolveCommandEcho(String(text == null ? '' : text).replace(/^\s+/, '')).provenance === 'human';
}

// A local-command stdout body carries its own inline code-span markdown (the
// result line is backtick-quoted in the JSONL but paints with the backticks
// stripped -- the code span gets its own colour, not a literal backtick
// character). This renderer has no per-line inline styling for this path; stripping the
// backticks keeps the TEXT byte-faithful even though the colour is not reproduced.
function _localCommandStdout(text) {
  const m = String(text || '').match(LOCAL_STDOUT_RE);
  return m ? m[1].split('\n').map((line) => line.replace(/`([^`]*)`/g, '$1')) : null;
}

// Branch 5: whole message is a task-notification envelope. Summary = its dedicated
// summary tag's text when present, else the first non-empty inner line.
function _taskNotificationSummary(text) {
  const trimmed = String(text || '').replace(/^\s+/, '');
  const m = TASK_NOTIFICATION_RE.exec(trimmed);
  if (!m) return null;
  const inner = m[1];
  const summaryMatch = TASK_NOTIFICATION_SUMMARY_RE.exec(inner);
  if (summaryMatch) return summaryMatch[1].trim();
  const firstLine = inner.split('\n').map((l) => l.trim()).find((l) => l);
  return firstLine || '';
}

// The paste-wrapper / IDE-selection / system-reminder strip the prompt fallback has always
// applied (branches 6/7/9/10/11), lifted into one helper so the session-message classifier reads
// exactly the text the prompt band would have drawn.
function _strippedPromptText(text) {
  let working = _replacePastedContent(text);
  working = working.replace(IDE_SELECTION_RE, '');
  return working.replace(SYSTEM_REMINDER_RE, '').trim();
}

// A session delivery -- CTM's own program/ask batch, or a native peer relay -- is NEVER the
// owner's prompt. Returns the one display line for a `session_message` turn, or null when the origin
// predicate rates the row the owner's (or the harness's). `working` is already stripped
// (`_strippedPromptText`) -- the same text the prompt band would draw.
//
// The display line is the header line itself for a CTM delivery ("[program notice] 1 update - ..." reads
// whole); a peer ENVELOPE shows its first body line instead, never the tag line.
function _sessionMessageLine(working) {
  const origin = messageOrigin({ kind: 'user_prompt', text: working });
  if (origin.origin !== 'session') return null;
  const element = /<(cross-session-message|agent-message)\b[^>]*>([\s\S]*)/i.exec(working);
  // The element's own closing tag is not content: dropped when it trails the body (nothing else is).
  const body = element
    ? element[2].replace(new RegExp(`</${element[1]}>\\s*$`, 'i'), '')
    : working;
  const line = body.split('\n').map((l) => l.trim()).find((l) => l) || '';
  return { sender: origin.sender, line };
}

// The `session_message` turn a user record's text classifies as -- else null, and the caller
// draws its ordinary prompt turn. Exactly one turn either way, so no later turn ordinal moves. `text` may
// already be stripped: `_strippedPromptText` is idempotent.
function _sessionMessageTurn(rec, text) {
  const session = _sessionMessageLine(_strippedPromptText(text));
  if (!session) return null;
  return {
    kind: 'session_message', uuid: rec.uuid, ts: rec.timestamp, sender: session.sender, line: session.line,
  };
}

// Branch 8: `<bash-input>cmd</bash-input>` optionally followed by its `<bash-stdout>` /
// `<bash-stderr>` in the same message.
function _bashEnvelope(text) {
  const trimmed = String(text || '').replace(/^\s+/, '');
  const m = BASH_INPUT_RE.exec(trimmed);
  if (!m) return null;
  const rest = trimmed.slice(m[0].length);
  const out = BASH_STDOUT_RE.exec(rest) || BASH_STDERR_RE.exec(rest);
  return { cmd: m[1].trim(), stdout: out ? out[1].split('\n') : [] };
}

// Branch 8 (standalone half): a bare `<bash-stdout>`/`<bash-stderr>` with no `<bash-input>`
// in the same message -- same dim-line treatment as a standalone local command's output row.
function _bashStdoutOnly(text) {
  const trimmed = String(text || '').replace(/^\s+/, '');
  const stdout = BASH_STDOUT_RE.exec(trimmed);
  if (stdout && stdout.index === 0) return stdout[1].split('\n');
  const stderr = BASH_STDERR_RE.exec(trimmed);
  if (stderr && stderr.index === 0) return stderr[1].split('\n');
  return null;
}

// A pasted block renders VERBATIM, inline with the rest of the message -- never the
// "[Pasted text #n +N lines]" placeholder this used to invent. A bracketed paste
// shows as ordinary wrapped prompt lines (a "❯ <first line>" marker, then the
// indented continuation lines), with no collapse marker anywhere. Branch 6:
// strip the wrapper, keep the inner text.
//
// Recognition is NOT re-derived here any more -- the strict rule (a line that is
// exactly the opener with a 4-lowercase-hex id, matched by the same-id closer line) lives in
// public/js/pasted-content.js; `PastedContent.unwrap` drops the wrapper and keeps the body
// verbatim, so the escaped/unknown-tag handling below sees body text only.
function _replacePastedContent(text) {
  return PastedContent.unwrap(text);
}

// A raw tool_use name is not always what the TUI displays -- see
// CLAUDE_FIDELITY.toolDisplayName's header comment.
function _toolDisplayName(name) {
  return CLAUDE_FIDELITY.toolDisplayName[name] || prettifyToolName(name);
}

// A Write/Edit tool-call header shows the
// path relative to the record's own `cwd` when that comes out clean (no leading ".."), e.g.
// "Write(notes.txt)" for a file directly in cwd. Falls
// back to the RAW absolute path unchanged when the relative computation would need to walk
// upward at all: a `file_path` that lacks the `cwd` field's realpath prefix would
// produce a long `../../..`-laden relative path, so the original absolute path is
// kept instead of a clean-looking-but-wrong
// relative one).
function _displayPath(filePath, cwd) {
  if (!filePath || !cwd) return filePath;
  const rel = path.relative(String(cwd), String(filePath));
  return rel.startsWith('..') ? filePath : rel;
}

function _toolLabel(name, input, cwd) {
  const pretty = _toolDisplayName(name);
  if (!input || typeof input !== 'object') return pretty;
  const pathValue = input.file_path ?? input.filePath;
  const salient = input.command ?? pathValue ?? input.pattern
    ?? input.path ?? input.url ?? input.query ?? input.description
    // A Skill call paints "Skill(<skill name>)".
    ?? input.skill;
  if (salient == null) return pretty;
  const value = Array.isArray(salient) ? salient.join(' ')
    : (salient === pathValue ? _displayPath(salient, cwd) : String(salient));
  return `${pretty}(${value})`;
}

function _toolLabelFromMeta(meta) {
  const pretty = _toolDisplayName(meta.tool);
  let args = String(meta.argsPreview || '');
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed === 'object') {
      const salient = parsed.cmd || parsed.command || parsed.file_path || parsed.filePath
        || parsed.pattern || parsed.path || parsed.url || parsed.query;
      if (salient != null) args = Array.isArray(salient) ? salient.join(' ') : String(salient);
    }
  } catch { /* expected: a non-JSON argsPreview keeps its raw text as the label */ }
  return args ? `${pretty}(${args})` : pretty;
}

// Rule 10 (extended): a tool_result preview can carry a `<system-reminder>` block the same
// way user text can -- strip it here too so it never survives into a `⎿` preview row.
function _resultPreview(block) {
  const text = typeof block.content === 'string' ? block.content : _jsonlContentText(block.content);
  const stripped = String(text || '').replace(SYSTEM_REMINDER_RE, '').trim();
  const lines = stripped ? stripped.split('\n') : [];
  return { first: lines[0] || '', lines };
}

// Edit/Write/MultiEdit's `toolUseResult.structuredPatch` is an array of jsdiff-style hunks
// whose `lines` are raw `+`/`-`/` `-prefixed strings (see lib/structured-capture.js
// `summarizeStructuredPatch`, the same shape lib/codex-history-terminal-renderer.js's
// `normalizeStructuredPatch` reads) -- count the +/- lines directly rather than trusting a
// pre-computed total that isn't actually on the record.
function _structuredPatchCounts(structuredPatch) {
  if (!Array.isArray(structuredPatch) || !structuredPatch.length) return null;
  let additions = 0;
  let removals = 0;
  for (const hunk of structuredPatch) {
    for (const line of (hunk && Array.isArray(hunk.lines) ? hunk.lines : [])) {
      const s = String(line);
      if (s[0] === '+') additions += 1;
      else if (s[0] === '-') removals += 1;
    }
  }
  return { additions, removals };
}

// The Edit result body is the actual
// diff -- "      1 -alpha" / "      1 +alpha beta" -- not a summary sentence. Walks each hunk's
// `lines` tracking the OLD-side and NEW-side running line numbers (both start at the hunk's own
// oldStart/newStart); a '-' line is numbered from the old side, a '+' line from the new side (a
// removed+added pair at the same position reports the SAME number on both, matching the
// reference). Context lines (leading space) are not verified and are dropped, not
// invented.
function _diffPreviewLines(structuredPatch) {
  const out = [];
  for (const hunk of (Array.isArray(structuredPatch) ? structuredPatch : [])) {
    let oldNum = Number(hunk && hunk.oldStart) || 1;
    let newNum = Number(hunk && hunk.newStart) || 1;
    for (const line of (hunk && Array.isArray(hunk.lines) ? hunk.lines : [])) {
      const s = String(line);
      if (s[0] === '-') { out.push({ num: oldNum, sign: '-', text: s.slice(1) }); oldNum += 1; }
      else if (s[0] === '+') { out.push({ num: newNum, sign: '+', text: s.slice(1) }); newNum += 1; }
      else { oldNum += 1; newNum += 1; }
    }
  }
  return out;
}

// A first-time Write's `toolUseResult` has an EMPTY `structuredPatch` (nothing to diff against)
// but carries the whole written `content` -- the real screen numbers every line of it from 1,
// same shape as a diff's line-numbered rows but with no +/- sign. Drops exactly one trailing
// blank entry from a final newline (`content.split('\n')` on "alpha\n" -- verified --
// yields `['alpha', '']`; the real file has one line, not two).
function _writeContentLines(content) {
  const lines = String(content == null ? '' : content).split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// --- parentUuid chain ordering ------------------------------------------
// The uuid/parentUuid chain edges CONSTRAIN the order; file position DECIDES it: the next record
// is whichever not-yet-emitted record already has its parent emitted (or has no parent in this
// batch) and sits earliest in the file, so an input that already lists each parent before its
// children comes back unchanged. compact_boundary resets the chain (logicalParentUuid, not
// parentUuid, ties it to what came before). Records without a uuid, or whose parent isn't in this
// batch, are chain roots. A depth-first walk is WRONG here: Claude Code 2.1.x gives a tool_use
// assistant record two children -- the next call of the same parallel message AND its own
// tool_result -- so DFS emits the second child only after the rest of the conversation, moving
// every parallel tool result past the final answer.
//
// A binary min-heap over file indexes (sift-up/sift-down, no recursion, no re-sort per pop) -- a
// chain of ~10k records is one 4 MiB chunk of a real transcript, and a recursive walk overflows
// the stack there.
function heapPush(heap, n) {
  heap.push(n);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (heap[parent] <= heap[i]) break;
    const tmp = heap[parent]; heap[parent] = heap[i]; heap[i] = tmp;
    i = parent;
  }
}

function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let smallest = i;
      if (left < heap.length && heap[left] < heap[smallest]) smallest = left;
      if (right < heap.length && heap[right] < heap[smallest]) smallest = right;
      if (smallest === i) break;
      const tmp = heap[smallest]; heap[smallest] = heap[i]; heap[i] = tmp;
      i = smallest;
    }
  }
  return top;
}

function _orderByChain(records) {
  const entries = records.map((r, i) => ({
    r, i, id: r && r.uuid != null ? String(r.uuid) : `__idx${i}`,
  }));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const childrenOf = new Map(); // parent id -> child file indexes, ascending (pushed in file order)
  const ready = [];             // file indexes whose parent is emitted or absent: a min-heap
  for (const entry of entries) {
    const r = entry.r;
    const isCompactBoundary = r && r.type === 'system' && r.subtype === 'compact_boundary';
    const parentKey = (!isCompactBoundary && r && r.parentUuid != null) ? String(r.parentUuid) : null;
    if (parentKey == null || !byId.has(parentKey) || parentKey === entry.id) { ready.push(entry.i); continue; }
    if (!childrenOf.has(parentKey)) childrenOf.set(parentKey, []);
    childrenOf.get(parentKey).push(entry.i);
  }
  const ordered = [];
  const visited = new Set();
  while (ready.length) {
    const i = heapPop(ready);
    const entry = entries[i];
    if (visited.has(entry.id)) continue;            // two records sharing a uuid: first wins, as today
    visited.add(entry.id);
    ordered.push(entry.r);
    const kids = childrenOf.get(entry.id);
    if (kids) for (const k of kids) heapPush(ready, k);
  }
  for (const entry of entries) if (!visited.has(entry.id)) { visited.add(entry.id); ordered.push(entry.r); } // cycles
  return ordered;
}

// --- parseClaudeTranscript ------------------------------------------------

function parseClaudeTranscript(records, opts = {}) {
  const includeSidechains = !!opts.includeSidechains;
  const list = Array.isArray(records) ? records : [];
  const ordered = _orderByChain(list).map((raw) => _queuedPromptAsUserRecord(raw) || raw); // Queued prompt -> user record
  const turns = [];
  let pendingCommand = null;
  let pendingTools = null;
  let thinkingHidden = 0; // Counted, never shown -- see stats.thinkingHidden
  const hiddenToolCallIds = new Set(); // Ids of HIDDEN_TOOLS calls whose tool_result paints nothing
  const callsById = new Map(); // tool_use id -> the call object pushed into pendingTools (pair by id)

  const flushTools = () => {
    if (pendingTools && pendingTools.calls.length) {
      turns.push({ kind: 'tools', uuid: pendingTools.uuid, ts: pendingTools.ts, calls: pendingTools.calls });
    }
    pendingTools = null;
  };

  for (const rec of ordered) {
    if (!rec || typeof rec !== 'object') continue;
    if (!includeSidechains && rec.isSidechain === true) continue;
    if (rec.isMeta === true) continue;

    if (rec.type === 'system') {
      if (rec.subtype === 'compact_boundary') {
        flushTools();
        const trigger = rec.compactMetadata && rec.compactMetadata.trigger;
        turns.push({ kind: 'compact', uuid: rec.uuid, ts: rec.timestamp, summary: '', trigger });
        continue;
      }
      if (rec.subtype === 'turn_duration') {
        flushTools();
        const durationMs = Number(rec.durationMs ?? rec.duration_ms ?? (rec.metadata && rec.metadata.durationMs));
        turns.push({
          kind: 'turn_end', uuid: rec.uuid, ts: rec.timestamp,
          durationMs: Number.isFinite(durationMs) ? durationMs : null,
          doneAt: rec.timestamp || null,
        });
        continue;
      }
      // NOT always hidden. A built-in slash
      // command Claude Code itself intercepts (verified: /model) never round-trips through a
      // `type: "user"` record at all -- its command-name/command-args envelope AND its
      // local-command stdout body are two separate `type: "system", subtype: "local_command"`
      // records instead (a custom command like /compact still uses the `user`-record envelope
      // path above). Same envelope/stdout pairing as that path, just sourced from `rec.content`
      // (a plain string here, not `message.content`).
      if (rec.subtype === 'local_command') {
        const content = String(rec.content || '');
        const envelope = _commandEnvelope(content);
        if (envelope) {
          flushTools();
          pendingCommand = { kind: 'command', uuid: rec.uuid, ts: rec.timestamp, name: envelope.name, args: envelope.args, stdout: [] };
          turns.push(pendingCommand);
          continue;
        }
        const stdout = _localCommandStdout(content);
        if (stdout) {
          if (pendingCommand) { pendingCommand.stdout = stdout; pendingCommand = null; continue; }
          flushTools();
          turns.push({ kind: 'local_stdout', uuid: rec.uuid, ts: rec.timestamp, lines: stdout });
          continue;
        }
        continue; // unrecognized local_command shape -- hidden, not invented
      }
      continue; // other system subtypes hidden
    }

    if (rec.type === 'user' && rec.message && rec.message.role === 'user') {
      const content = rec.message.content;
      const isToolResult = Array.isArray(content) && content.some((b) => b && b.type === 'tool_result');
      if (isToolResult) {
        const tur = rec.toolUseResult && typeof rec.toolUseResult === 'object' ? rec.toolUseResult : null;
        for (const block of content.filter((b) => b && b.type === 'tool_result')) {
          const preview = _resultPreview(block);
          // A ToolSearch call and its result paint NO row at all -- skipped here
          // exactly like the tool_use above (recorded in `hiddenToolCallIds`).
          if (hiddenToolCallIds.has(block.tool_use_id)) continue;
          let call = pendingTools && pendingTools.calls.find((c) => c.callId === block.tool_use_id && !c.resultLines.length);
          if (!call) {
            const known = callsById.get(block.tool_use_id);
            if (known && !known.resultLines.length) call = known; // its run was already flushed into a turn
          }
          if (call) {
            call.resultPreview = preview.first;
            call.resultLines = preview.lines;
            // The transcript's "Launching skill: <name>" result paints as
            // "Successfully loaded skill" (a " · N tool(s) allowed" suffix is added by the
            // command_permissions attachment that follows -- see below).
            if (call.tool === 'Skill') { call.resultPreview = 'Successfully loaded skill'; call.resultLines = [call.resultPreview]; }
            // The result body is the
            // full diff (Edit/MultiEdit, from `structuredPatch`) or the whole written content
            // (a first-time Write, `structuredPatch` empty but `content` present) -- not a
            // one-line summary. `relPath` matches `path.relative(cwd,
            // filePath)` (the record this tool_result rides on always carries `cwd`).
            if (tur) {
              const filePath = tur.filePath || tur.file_path || '';
              const relPath = (filePath && rec.cwd) ? path.relative(String(rec.cwd), filePath) : filePath;
              const structuredPatch = Array.isArray(tur.structuredPatch) ? tur.structuredPatch : [];
              if (structuredPatch.length) {
                const counts = _structuredPatchCounts(structuredPatch);
                call.editInfo = {
                  kind: 'diff', filePath, relPath, ...counts, diffLines: _diffPreviewLines(structuredPatch),
                };
              } else if (typeof tur.content === 'string' && (tur.type === 'create' || call.tool === 'Write')) {
                const writeLines = _writeContentLines(tur.content);
                call.editInfo = {
                  kind: 'write', filePath, relPath, additions: writeLines.length, removals: 0, writeLines,
                };
              }
            }
            // Claude Code >= 2.1.269 pops a Bash call whose result
            // carries a showable `bashEditDiff` out of its collapsed "Ran N shell commands" group
            // and draws it in full. `_renderTools` then refuses to collapse it.
            if (call.tool === 'Bash' && tur && isShowableBashEditDiff(tur)) {
              const run = pendingTools;
              const inRun = !!(run && run.calls.includes(call));
              // pop-out, exactly Claude's own condition: Claude's grouper pops a call only when
              // the result belongs to the CURRENT group AND its call is that group's last message
              // (`PLe(Ee, G.toolUseIds)` + `dt=G.messages.at(-1)`). A result for a run
              // that was already flushed is in no current group, so NOTHING pops and that earlier
              // turn keeps whatever shape it already had -- one collapsed
              // `  Ran N shell command(s)` row, no diff. `!inRun` is therefore the "nothing
              // changes" case: it draws nothing and must not be marked.
              const lastOfRun = inRun && run.calls[run.calls.length - 1] === call;
              // A diff call that is NOT the last of a still-pending run is not
              // popped either, and the run it belongs to stays collapsed ("Ran 2 shell commands") --
              // what the screen shows. So the marker is set in exactly one place: on the call that
              // is actually popped and drawn in full.
              if (lastOfRun) {
                call.bashDiff = {
                  command: call.command || '',
                  stdout: String(tur.stdout || ''),
                  stderr: String(tur.stderr || ''),
                  diff: tur.bashEditDiff,
                  cwd: rec.cwd || '',
                };
                // The rest of the run collapses as before, with its reduced count; the popped call
                // becomes its own `tools` turn.
                run.calls.pop();
                const aloneInRun = run.calls.length === 0;
                const runUuid = run.uuid;
                if (aloneInRun) pendingTools = null; else flushTools();
                // The turn's uuid keys `anchors`, so it must be unique: the run's own uuid when the
                // popped call was the whole run (nothing else can use it), else this tool_result
                // record's uuid, which no other turn carries.
                turns.push({
                  kind: 'tools',
                  uuid: aloneInRun ? runUuid : rec.uuid,
                  ts: rec.timestamp,
                  calls: [call],
                });
              }
            }
          } else {
            // A tool_result whose tool_use_id matches no call in this batch (its call never
            // made it into this parse) gets its own row instead of vanishing. A call whose run was
            // already flushed is found by id via `callsById` above, so it never lands here.
            flushTools();
            turns.push({ kind: 'detached_result', uuid: rec.uuid, ts: rec.timestamp, line: preview.first });
          }
        }
        continue;
      }

      // Text blocks only (see `_contentTextBlocks`); the image COUNT is kept for the prompt header, and
      // the paste ids ride along as `imageIds` for the gutter rows `_renderPrompt` draws.
      const text = _contentTextBlocks(content);
      const blocks = Array.isArray(content) ? content : [];
      // The image-block set matches `_jsonlContentText`'s own token set (`image_ref` included), so every image
      // block that used to print a `[Image #n]` token now draws exactly one gutter row instead.
      const images = blocks.filter((b) => b && (b.type === 'image' || b.type === 'input_image' || b.type === 'image_ref')).length;
      const imageIds = Array.isArray(rec.imagePasteIds) ? rec.imagePasteIds : [];
      const hasImageBlocks = images > 0;

      if (rec.isCompactSummary || rec.isVisibleInTranscriptOnly) {
        flushTools();
        const last = turns[turns.length - 1];
        if (last && last.kind === 'compact' && !last.summary) last.summary = text;
        else turns.push({ kind: 'compact', uuid: rec.uuid, ts: rec.timestamp, summary: text });
        continue;
      }

      // In order -- each an explicit branch; first match wins.
      // 1: command envelope. The `skill` bit rides the turn -- see _commandEchoIsSkill.
      const envelope = _commandEnvelope(text);
      if (envelope) {
        flushTools();
        pendingCommand = { kind: 'command', uuid: rec.uuid, ts: rec.timestamp, name: envelope.name, args: envelope.args, skill: _commandEchoIsSkill(text), stdout: [] };
        turns.push(pendingCommand);
        continue;
      }
      // 2: a standalone local-command output block (no pending command to attach to).
      const stdout = _localCommandStdout(text);
      if (stdout) {
        if (pendingCommand) { pendingCommand.stdout = stdout; pendingCommand = null; continue; }
        flushTools();
        turns.push({ kind: 'local_stdout', uuid: rec.uuid, ts: rec.timestamp, lines: stdout });
        continue;
      }
      // 3: [Request interrupted by user].
      if (INTERRUPT_RE.test(text)) { flushTools(); turns.push({ kind: 'interrupt', uuid: rec.uuid, ts: rec.timestamp }); continue; }
      // 4: <agent-message from=…> -- Claude's own screen prints it raw; a session message
      // draws as ONE dim row instead (a relay shape the classifier does not rate `session` keeps its row).
      if (AGENT_MESSAGE_RE.test(text)) {
        flushTools();
        turns.push(_sessionMessageTurn(rec, text) || { kind: 'prompt', uuid: rec.uuid, ts: rec.timestamp, text, images, imageIds });
        continue;
      }
      // 5: a task-notification envelope.
      const taskSummary = _taskNotificationSummary(text);
      if (taskSummary != null) {
        flushTools();
        turns.push({ kind: 'task_notification', uuid: rec.uuid, ts: rec.timestamp, summary: taskSummary });
        continue;
      }
      // 8: <bash-input>/<bash-stdout>/<bash-stderr>.
      const bash = _bashEnvelope(text);
      if (bash) { flushTools(); turns.push({ kind: 'bash', uuid: rec.uuid, ts: rec.timestamp, cmd: bash.cmd, stdout: bash.stdout }); continue; }
      const bashStdoutOnly = _bashStdoutOnly(text);
      if (bashStdoutOnly) { flushTools(); turns.push({ kind: 'local_stdout', uuid: rec.uuid, ts: rec.timestamp, lines: bashStdoutOnly }); continue; }

      // 6/7/9/10/11: strip the paste wrapper, drop <ide_selection>/<system-reminder>; a session delivery
      // is a session_message turn, not the owner's prompt band; an unmatched leading tag on
      // what's left is still recorded (never hidden) via stats.unknownEnvelopes.
      let working = _strippedPromptText(text);
      // A prompt whose whole text was envelope/paste wrapper shows nothing -- EXCEPT when it
      // carries image blocks. Those still draw their own gutter rows, and dropping the turn would take the
      // image rows with it and shift every later turn's ordinal (the client groups rows by ordinal).
      // Before this change an image-only prompt was never empty here: `_jsonlContentText` put `[Image #n]` tokens in it.
      if (!working && !hasImageBlocks) continue; // 7/10: nothing left to show
      flushTools();
      // Unchanged: an unmatched leading tag on what's left is recorded (never hidden) -- on a
      // session_message turn too, exactly as it was on the prompt turn that text used to draw.
      const tagMatch = UNKNOWN_TAG_RE.exec(working);
      const turn = _sessionMessageTurn(rec, working) || { kind: 'prompt', uuid: rec.uuid, ts: rec.timestamp, text: working, images, imageIds };
      if (tagMatch) turn.unknownTag = tagMatch[1].toLowerCase();
      turns.push(turn);
      continue;
    }

    if (rec.type === 'assistant' && rec.message && rec.message.role === 'assistant') {
      const content = Array.isArray(rec.message.content) ? rec.message.content : [];
      const textParts = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && block.text) textParts.push(block.text);
        else if (block.type === 'tool_use') {
          // A run only collapses when every call in it is the SAME tool ("Ran N shell
          // commands" / "Read N files") -- a tool change starts a new run instead of silently
          // widening the collapse group to a mixed "Bash × 4, Read × 1" count.
          if (HIDDEN_TOOLS.has(block.name)) { hiddenToolCallIds.add(block.id); continue; }
          if (pendingTools && pendingTools.calls.length && pendingTools.calls[0].tool !== block.name) flushTools();
          if (!pendingTools) pendingTools = { uuid: rec.uuid, ts: rec.timestamp, calls: [] };
          // `command` rides along so a Bash result carrying a `bashEditDiff` can draw the
          // header (`Bash(<label>)`) and run the git-step test on the command that produced it.
          const call = {
            tool: block.name,
            label: _toolLabel(block.name, block.input, rec.cwd),
            callId: block.id,
            command: block.input && typeof block.input.command === 'string' ? block.input.command : '',
            resultPreview: '',
            resultLines: [],
          };
          pendingTools.calls.push(call);
          callsById.set(block.id, call);
        } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
          thinkingHidden += 1; // Hidden entirely, counted only
        }
      }
      if (textParts.length) {
        flushTools();
        turns.push({ kind: 'assistant', uuid: rec.uuid, ts: rec.timestamp, text: textParts.join('\n') });
      }
      continue;
    }
    // A `type: "attachment"` record was
    // unconditionally hidden -- but `attachment.type === 'file'` (verified: SessionStart:compact
    // re-attaches every file touched during the session) paints exactly like
    // a detached Read result: "  ⎿  Read <relpath> (N lines)". The record's own `rendered` field
    // even self-describes it as "Called the Read tool..."/"Result of calling the Read tool" --
    // this is Claude's own equivalent of a Read tool_result, just never wrapped in a tool_use/
    // tool_result block. Every OTHER attachment subtype (prompt_snapshot, deferred_tools_delta,
    // hook_success, environment, model, ...) stays hidden -- not verified, not invented.
    // The `command_permissions` attachment a Skill call writes right after its
    // tool_result carries the skill's allowed-tool list; the screen's result row is
    // "Successfully loaded skill · <N> tool(s) allowed" (verified with N = 1 only; N > 1 pluralizes
    // by the same ordinary rule and N = 0 shows no suffix -- both unverified).
    if (rec.type === 'attachment' && rec.attachment && rec.attachment.type === 'command_permissions') {
      const allowed = Array.isArray(rec.attachment.allowedTools) ? rec.attachment.allowedTools.length : 0;
      const skillCall = pendingTools && [...pendingTools.calls].reverse().find((c) => c.tool === 'Skill' && c.resultPreview);
      if (skillCall && allowed > 0) skillCall.resultPreview = `Successfully loaded skill · ${allowed} tool${allowed === 1 ? '' : 's'} allowed`;
      continue;
    }
    if (rec.type === 'attachment' && rec.attachment && rec.attachment.type === 'file') {
      const file = rec.attachment.content && rec.attachment.content.file;
      if (file) {
        const relPath = rec.attachment.displayPath
          || ((file.filePath && rec.cwd) ? path.relative(String(rec.cwd), file.filePath) : file.filePath) || '';
        const numLines = Number.isFinite(file.numLines) ? file.numLines : (file.totalLines || 0);
        flushTools();
        turns.push({ kind: 'detached_result', uuid: rec.uuid, ts: rec.timestamp, line: `Read ${relPath} (${numLines} lines)` });
      }
      continue;
    }
    // CTM sibling record types (queue-operation, bridge-session, mode,
    // permission-mode, atis-latch, ai-title, custom-title, cost-state,
    // last-prompt, history-suppression, file-history-*, and every other
    // attachment subtype) fall through here: hidden entirely (no branch
    // matched, no turn pushed; an eligible queued_command prompt never gets here).
  }
  flushTools();
  // A thinking-only assistant record produces no turn to carry the count on, so it rides on the
  // returned array itself -- renderClaudeTranscriptAnsi folds it into `stats.thinkingHidden`.
  turns.thinkingHiddenCount = thinkingHidden;
  return turns;
}

// --- per-kind row renderers (shared by both entry points) -----------------

// The image label is Claude's own `or({imageId})` expression -- the SESSION paste number, never a
// per-message ordinal (`id ? "[Image #" + id + "]" : "[Image]"`). A missing/0/unsafe id falls back to `[Image]`.
function _imageLabel(id) {
  return Number.isSafeInteger(id) && id > 0 ? `[Image #${id}]` : '[Image]';
}

// The prompt band draws the text rows, then exactly ONE `  ⎿  [Image #N]` gutter row per image
// block, with no blank row between them (they are rows of the SAME block -- the one-blank-between-blocks rule
// lives in `renderClaudeTranscriptAnsi`). Returns { lines, chrome }; the image rows are chrome: Claude's
// screen draws them as presentation, not prompt content, so they are never join evidence.
function _renderPrompt(turn, ctx) {
  const prefix = `${CLAUDE_FIDELITY.promptGlyph} `;
  const prefixW = stringCellWidth(prefix);
  const wrapped = wrapToCells(turn.text || '', ctx.cols, { indent: prefixW, hangingIndent: ctx.wrapIndent });
  const lines = wrapped.map((line, i) => {
    const raw = i === 0 ? prefix + line.slice(prefixW) : line;
    return stylize(padToCells(raw, ctx.cols), CLAUDE_STYLE.promptBand);
  });
  const chrome = lines.map(() => false);
  const ids = Array.isArray(turn.imageIds) ? turn.imageIds : [];
  const count = Number.isFinite(turn.images) ? Math.max(0, Math.floor(turn.images)) : 0;
  for (let i = 0; i < count; i++) {
    lines.push(stylize(`  ⎿  ${_imageLabel(ids[i])}`, CLAUDE_STYLE.dim));
    chrome.push(true);
  }
  return { lines, chrome };
}

function _renderCommand(turn, ctx) {
  const head = `${CLAUDE_FIDELITY.promptGlyph} /${turn.name}${turn.args ? ' ' + turn.args : ''}`;
  const out = wrapToCells(head, ctx.cols, { indent: 0, hangingIndent: ctx.wrapIndent })
    .map((l) => stylize(padToCells(l, ctx.cols), CLAUDE_STYLE.promptBand));
  for (const line of (Array.isArray(turn.stdout) ? turn.stdout : [])) {
    out.push(...wrapToCells('  ⎿  ' + line, ctx.cols, { indent: 0, hangingIndent: 5 }).map((l) => stylize(l, CLAUDE_STYLE.dim)));
  }
  return out;
}

// Branch 2/8 (standalone half): dim `⎿` lines with no owning command/bash-input row.
function _renderLocalStdout(turn, ctx) {
  const out = [];
  for (const line of (Array.isArray(turn.lines) ? turn.lines : [])) {
    out.push(...wrapToCells('  ⎿  ' + line, ctx.cols, { indent: 0, hangingIndent: 5 }).map((l) => stylize(l, CLAUDE_STYLE.dim)));
  }
  return out;
}

// Branch 8: `<bash-input>` renders like a command envelope but with a `!` prefix (Claude's
// own bash-mode marker) instead of `> /name`.
function _renderBash(turn, ctx) {
  const head = `! ${turn.cmd || ''}`;
  const out = wrapToCells(head, ctx.cols, { indent: 0, hangingIndent: ctx.wrapIndent })
    .map((l) => stylize(padToCells(l, ctx.cols), CLAUDE_STYLE.promptBand));
  for (const line of (Array.isArray(turn.stdout) ? turn.stdout : [])) {
    out.push(...wrapToCells('  ⎿  ' + line, ctx.cols, { indent: 0, hangingIndent: 5 }).map((l) => stylize(l, CLAUDE_STYLE.dim)));
  }
  return out;
}

// Branch 5: one dim row, truncated so `<summary>` bodies (or, absent one, a giant first
// line) can't blow past the pane width.
function _renderTaskNotification(turn, ctx) {
  const prefix = '· task notification: ';
  const budget = Math.max(1, ctx.cols - prefix.length);
  return [stylize(prefix + truncateToCells(turn.summary || '', budget), CLAUDE_STYLE.dim)];
}

// A session delivery (CTM's program/ask batch, a native peer relay) draws exactly like a
// task notification -- ONE dim row, truncated so a long body can't blow past the pane width -- never the
// owner's prompt band.
function _renderSessionMessage(turn, ctx) {
  const prefix = `· session message from ${turn.sender || 'another session'}: `;
  const budget = Math.max(1, ctx.cols - prefix.length);
  return [stylize(prefix + truncateToCells(turn.line || '', budget), CLAUDE_STYLE.dim)];
}

// A tool_result with no pending call gets its own row instead of vanishing.
function _renderDetachedResult(turn, ctx) {
  return wrapToCells('  ⎿  ' + (turn.line || ''), ctx.cols, { indent: 0, hangingIndent: 5 }).map((l) => stylize(l, CLAUDE_STYLE.result));
}

// Assistant text renders through the marked-lexer emitter; the "● " bullet belongs on the
// very first row of the WHOLE message (every text block joined by '\n' upstream is one Markdown
// document), every other row -- continuation or a later block's first row -- stays at the
// emitter's own indent-2 baseline.
function _renderAssistantText(text, ctx) {
  if (!String(text || '').trim()) return [];
  const rows = emitMarkdownRows(text, ctx.cols, { markdown: ctx.markdown, style: MARKDOWN_STYLE });
  if (!rows.length) return rows;
  const bulletPrefix = `${_bulletOf(ctx)} `;
  rows[0] = rows[0].startsWith('  ') ? bulletPrefix + rows[0].slice(2) : bulletPrefix + rows[0];
  return rows;
}

// Shared with lib/transcript-history-window.js's page-assembly tool-run collapse:
// that module operates on separately-indexed transcript_events ROWS (cross-row, after
// a page of physical rows is collected), so it cannot call _renderTools directly (there is no
// single `turn` with a `calls` array spanning multiple rows) -- it reuses this exact label
// formatting instead, via the `_internal` export below, so the two collapse sites never drift.
// Singular for count===1 ("Ran 1 shell
// command", "Read 1 file") -- a SINGLE Bash call still collapses (see
// ALWAYS_COLLAPSE_TOOLS below), which the old "always plural" wording never had to handle.
function _toolRunLabel(tool, count) {
  // Two consecutive calls of one MCP tool
  // collapse to "  Called <server> 2 times" (server = the segment between `mcp__` and the next
  // `__`). Only the plural is documented, so an MCP run collapses from 2 calls up (never at 1).
  const server = _mcpServer(tool);
  if (server) return `Called ${server} ${count} time${count === 1 ? '' : 's'}`;
  return tool === 'Read' ? `Read ${count} file${count === 1 ? '' : 's'}`
    : tool === 'Bash' ? `Ran ${count} shell command${count === 1 ? '' : 's'}`
      : `${prettifyToolName(tool)} × ${count}`;
}

// Bash and Read calls collapse to the
// "Ran N shell command(s)" / "Read N file(s)" label EVEN AT COUNT 1 --
// "Ran 1 shell command" for a lone Bash call, never an uncollapsed "⏺ Bash(cmd)" row. Every other
// tool (Write, Edit, ...) keeps the old count->=toolCollapseAfter threshold and is never
// collapsed below it.
const ALWAYS_COLLAPSE_TOOLS = new Set(['Bash', 'Read']);

// Tools whose call and result paint NO row on Claude's screen (ToolSearch).
const HIDDEN_TOOLS = new Set(['ToolSearch']);

// `mcp__<server>__<tool>` -> `<server>`; '' for any non-MCP tool name.
function _mcpServer(tool) {
  const m = /^mcp__(.+?)__/.exec(String(tool || ''));
  return m ? m[1] : '';
}

// The shipped wording ("Updated
// <file> with N additions and M removals") does not match either real result line. A first-time
// Write (`editInfo.kind === 'write'`) reports "Wrote N line(s) to <relPath>"; an Edit/MultiEdit
// diff (`kind === 'diff'`) reports "Added N line(s), removed M line(s)" -- with NO filename
// repeated (the tool-call row right above it already names the path). `relPath` is
// `path.relative(record.cwd, filePath)`, matching it exactly.
function _editResultLine(editInfo) {
  const add = editInfo.additions;
  const del = editInfo.removals;
  if (editInfo.kind === 'write') {
    return `Wrote ${add} line${add === 1 ? '' : 's'} to ${editInfo.relPath || editInfo.filePath || ''}`;
  }
  return `Added ${add} line${add === 1 ? '' : 's'}, removed ${del} line${del === 1 ? '' : 's'}`;
}

// A Bash call whose result carried a file diff draws in full -- the header
// (`● Bash(<label>)`, wrapped with a 6-cell hanging indent), the command's stdout then stderr
// preview, its cwd-reset row, then the numbered diff. Same bullet/name styling as the uncollapsed
// tool-call header below.
function _renderBashDiffCall(call, ctx) {
  const info = call.bashDiff;
  const command = String(info.command || '');
  const bulletPrefix = `${_bulletOf(ctx)} `;
  const out = [];
  // Label line 1 carries the bullet; every later label line is indented 6.
  const headRows = `Bash(${bashCommandLabel(command)})`.split('\n')
    .map((line, i) => (i === 0 ? bulletPrefix + line : `      ${line}`));
  let firstRow = true;
  for (const head of headRows) {
    for (const line of wrapToCells(head, ctx.cols, { indent: 0, hangingIndent: 6 })) {
      out.push(firstRow
        ? stylize(bulletPrefix, CLAUDE_STYLE.toolBullet) + stylize(line.slice(bulletPrefix.length), CLAUDE_STYLE.toolName)
        : stylize(line, CLAUDE_STYLE.toolName));
      firstRow = false;
    }
  }
  // Order: stdout preview, stderr preview (the reset line removed), the cwd-reset row, diff.
  for (const row of previewRows(info.stdout, ctx.cols)) out.push(stylize(row, CLAUDE_STYLE.result));
  const { stderr, cwdReset } = splitCwdReset(info.stderr);
  for (const row of previewRows(stderr, ctx.cols)) out.push(stylize(row, CLAUDE_STYLE.result));
  if (cwdReset) out.push(stylize(`  ⎿  ${cwdReset}`, CLAUDE_STYLE.result));
  for (const row of bashDiffRows(info.diff, {
    cols: ctx.cols, cwd: info.cwd, home: ctx.home, moved: gitStepMovesTree(command),
  })) out.push(stylize(row.text, _bashDiffSgr(row.style)));
  return out;
}

function _renderTools(turn, ctx) {
  const calls = Array.isArray(turn.calls) ? turn.calls : [];
  if (!calls.length) return [];
  const sameTool = calls.every((c) => c.tool === calls[0].tool);
  // A run holding a Bash call with a file diff never collapses; the rest of the
  // ALWAYS_COLLAPSE_TOOLS rule is unchanged.
  const collapsible = sameTool && !calls.some((c) => c.bashDiff)
    && (ALWAYS_COLLAPSE_TOOLS.has(calls[0].tool) || calls.length >= ctx.toolCollapseAfter
      || (_mcpServer(calls[0].tool) && calls.length >= 2));
  if (collapsible) {
    // The collapsed run label is indented
    // 2 spaces ("  Ran 3 shell commands"), not column 0.
    return [stylize('  ' + _toolRunLabel(calls[0].tool, calls.length), CLAUDE_STYLE.runLabel)];
  }
  const out = [];
  const bulletPrefix = `${_bulletOf(ctx)} `;
  for (const call of calls) {
    if (call.bashDiff) { out.push(..._renderBashDiffCall(call, ctx)); continue; }
    const head = `${bulletPrefix}${call.label}`;
    // Corrected: only the bullet is coloured (cyan); the
    // name/args text and every wrapped continuation line stay DEFAULT colour -- no more
    // bold-everything.
    out.push(...wrapToCells(head, ctx.cols, { indent: 0, hangingIndent: ctx.wrapIndent }).map((l, i) => (i === 0
      ? stylize(bulletPrefix, CLAUDE_STYLE.toolBullet) + stylize(l.slice(bulletPrefix.length), CLAUDE_STYLE.toolName)
      : stylize(l, CLAUDE_STYLE.toolName))));
    if (call.editInfo) {
      // Edit/Write/MultiEdit report their diff shape instead of a raw content preview.
      out.push(...wrapToCells('  ⎿  ' + _editResultLine(call.editInfo), ctx.cols, { indent: 0, hangingIndent: 5 }).map((l) => stylize(l, CLAUDE_STYLE.result)));
      // The body is the full numbered content (a
      // first-time Write) or the full numbered diff (Edit/MultiEdit) at indent 6 -- "      1
      // alpha" / "      1 -alpha" / "      1 +alpha beta" -- not just the one-line summary above.
      if (call.editInfo.kind === 'write') {
        call.editInfo.writeLines.forEach((line, i) => {
          out.push(...wrapToCells(`      ${i + 1} ${line}`, ctx.cols, { indent: 0, hangingIndent: 6 }).map((l) => stylize(l, CLAUDE_STYLE.result)));
        });
      } else if (call.editInfo.kind === 'diff') {
        for (const d of call.editInfo.diffLines) {
          out.push(...wrapToCells(`      ${d.num} ${d.sign}${d.text}`, ctx.cols, { indent: 0, hangingIndent: 6 }).map((l) => stylize(l, CLAUDE_STYLE.result)));
        }
      }
    } else if (call.resultPreview) {
      const extra = Math.max(0, (call.resultLines ? call.resultLines.length : 0) - 1);
      const preview = truncateToCells(call.resultPreview, ctx.resultPreviewCols);
      // Exact suffix text replaces the old ` … (+N lines)` -- matches the real Claude
      // Code screen's "ctrl+o to expand" hint.
      const suffix = extra > 0 ? ` … +${extra} lines ${CLAUDE_FIDELITY.toolResultExpandHint}` : '';
      out.push(...wrapToCells('  ⎿  ' + preview + suffix, ctx.cols, { indent: 0, hangingIndent: 5 }).map((l) => stylize(l, CLAUDE_STYLE.result)));
    }
  }
  return out;
}

function _fmtDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '0s';
  const s = Math.round(n / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m}m ${rem}s` : `${m}m`;
}

// The "done at" clock renders in `tzOffsetMinutes` (minutes east of UTC), not the host's
// UTC -- shifting the epoch by the offset and reading UTC components off the shifted instant is
// the deterministic way to get "local time in an arbitrary zone" without touching Intl/host TZ
// (goldens must not depend on the machine running the test).
// The shipped format prepended a weekday
// ("done Thu 12:02 AM"); every footer says only the clock ("done 4:12 PM") -- no
// weekday, ever.
// Corrected: the hour is UNPADDED, exactly as Claude
// draws it ("done 4:35 PM", not "done 04:35 PM"); minutes stay two digits. The padded hour made
// the transcript's turn-end row differ from the live row, so the reader could not join the two.
function _fmtDoneAt(ts, tzOffsetMinutes) {
  const d = ts ? new Date(ts) : null;
  if (!d || Number.isNaN(d.getTime())) return '';
  const offset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : 0;
  const shifted = new Date(d.getTime() + offset * 60000);
  let h = shifted.getUTCHours();
  const m = shifted.getUTCMinutes();
  const ampm = h >= 12 ? 'PM' : 'AM';
  h %= 12; if (h === 0) h = 12;
  return `${String(h)}:${String(m).padStart(2, '0')} ${ampm}`;
}

function _renderTurnEnd(turn, ctx) {
  const doneLabel = _fmtDoneAt(turn.doneAt, ctx.tzOffsetMinutes);
  const text = `✻ Worked for ${_fmtDuration(turn.durationMs)}${doneLabel ? ' · done ' + doneLabel : ''}`;
  return [stylize(text, CLAUDE_STYLE.footer)];
}

// A MANUAL compact (`trigger === 'manual'`
// -- the user typed `/compact`) shows NO rule and NO notice at the compact_boundary's own
// position at all -- the only visible trace of it is the paired `/compact`
// COMMAND turn's own echo + stdout (`❯ /compact` / `⎿ Compacted (ctrl+o to see full summary)`
// / the PreCompact/PostCompact hook lines), which `_renderCommand` already renders in full.
// The compact_boundary record sits at a DIFFERENT position in the transcript
// than the paired command record, and nothing shows at the boundary
// position -- drawing a second "compacted" rule there would be inventing content, not matching
// reality. An AUTOMATIC compact (`trigger === 'auto'`, or no trigger at all -- a mid-session
// compaction with no `/compact` command turn to carry the notice) is UNVERIFIED
// (only a manual `/compact` was exercised) and keeps the prior rule+hidden-summary
// notice rendering rather than guessing it also renders nothing.
function _renderCompact(turn, ctx) {
  if (turn.trigger === 'manual') return [];
  const rule = renderRule('compacted', ctx.cols, '─', CLAUDE_STYLE.separator);
  const summary = String(turn.summary || '').trim();
  if (!summary) return rule; // nothing to hide -- no notice line
  const lineCount = emitMarkdownRows(summary, ctx.cols, { markdown: ctx.markdown, style: MARKDOWN_STYLE }).length;
  const notice = `  ⎿  Compacted (summary hidden · ${lineCount} line${lineCount === 1 ? '' : 's'})`;
  return [...rule, stylize(notice, CLAUDE_STYLE.dim)];
}

// Every branch normalises to `{ lines, chrome }`, 1:1 with each other. Only `_renderPrompt` marks
// rows chrome today (its image gutter rows); every other renderer's rows are content.
function _renderTurn(turn, ctx) {
  const plain = (lines) => ({ lines, chrome: lines.map(() => false) });
  switch (turn.kind) {
    case 'prompt': return _renderPrompt(turn, ctx);
    case 'command': return plain(_renderCommand(turn, ctx));
    case 'local_stdout': return plain(_renderLocalStdout(turn, ctx));
    case 'bash': return plain(_renderBash(turn, ctx));
    case 'task_notification': return plain(_renderTaskNotification(turn, ctx));
    case 'session_message': return plain(_renderSessionMessage(turn, ctx));
    case 'detached_result': return plain(_renderDetachedResult(turn, ctx));
    case 'assistant': return plain(_renderAssistantText(turn.text, ctx));
    case 'tools': return plain(_renderTools(turn, ctx));
    case 'turn_end': return plain(_renderTurnEnd(turn, ctx));
    case 'compact': return plain(_renderCompact(turn, ctx));
    case 'interrupt': return plain([stylize('[Request interrupted by user]', CLAUDE_STYLE.dim)]);
    default: return plain([]);
  }
}

function renderClaudeTranscriptAnsi(turns, opts = {}) {
  const ctx = {
    cols: Math.max(8, Math.floor(Number(opts.cols) || 80)),
    wrapIndent: opts.wrapIndent != null ? opts.wrapIndent : 2,
    toolCollapseAfter: opts.toolCollapseAfter != null ? opts.toolCollapseAfter : 3,
    resultPreviewCols: opts.resultPreviewCols != null ? opts.resultPreviewCols : 80,
    tzOffsetMinutes: Number.isFinite(opts.tzOffsetMinutes) ? opts.tzOffsetMinutes : -new Date().getTimezoneOffset(),
    markdown: opts.markdown || marked,
    // The platform's assistant/tool-call bullet; absent opts.platform -> the macOS
    // glyph, i.e. this renderer's output byte for byte.
    bullet: assistantBulletFor(opts.platform),
    // The home directory an absolute diff path is shown as `~/…` under. Production callers
    // rendering THIS host's transcript pass os.homedir() (lib/claude-transcript-file-window.js);
    // absent -> no substitution, exactly as before.
    home: typeof opts.home === 'string' ? opts.home : '',
  };
  const rows = [];
  const anchors = new Map();
  const stats = { unknownEnvelopes: {}, thinkingHidden: (Array.isArray(turns) && Number(turns.thinkingHiddenCount)) || 0 };
  let turnIndex = -1;
  // Corrected: exactly ONE blank row between consecutive rendered
  // blocks (turns) -- none before the first, none after the last. The blank is pushed BEFORE
  // this turn's own rows, only once a prior block has actually rendered something, so anchors
  // (set from `startRow` below) keep pointing at the block's first CONTENT row, never the blank.
  let anyBlockRendered = false;
  // rowTurns[r] = index (same numbering as the `__turnIndex${i}` anchors) of the turn whose block
  // row r belongs to. A separator blank belongs to the block ABOVE it (its trailing blank), so a
  // turn's first row is always its first content row.
  const rowTurnsList = [];
  // rowChromeList[r] = 1 when renderer-drawn CHROME inside an evidence turn (today only a prompt's
  // `  ⎿  [Image #N]` gutter rows). 1:1 with `rows`/`rowTurnsList`; the separator blank row is 0.
  const rowChromeList = [];
  let lastRenderedTurn = -1;
  for (const turn of (Array.isArray(turns) ? turns : [])) {
    turnIndex += 1;
    if (!turn || typeof turn !== 'object') continue;
    if (turn.unknownTag) stats.unknownEnvelopes[turn.unknownTag] = (stats.unknownEnvelopes[turn.unknownTag] || 0) + 1;
    let rendered;
    try { rendered = _renderTurn(turn, ctx); } catch { rendered = { lines: [], chrome: [] }; }
    const lines = Array.isArray(rendered.lines) ? rendered.lines : [];
    if (!lines.length) continue;
    if (anyBlockRendered) { rows.push(''); rowTurnsList.push(lastRenderedTurn); rowChromeList.push(0); }
    const startRow = rows.length;
    for (let li = 0; li < lines.length; li++) {
      rows.push(lines[li]);
      rowTurnsList.push(turnIndex);
      rowChromeList.push(rendered.chrome[li] ? 1 : 0);
    }
    anyBlockRendered = true;
    lastRenderedTurn = turnIndex;
    if (turn.uuid != null) anchors.set(String(turn.uuid), startRow);
    // A raw record with no `uuid` field (real transcripts always have
    // one; some hand-built fixtures don't) must still be addressable by a claude-transcript-
    // file-window.js caller that only has the turn's ARRAY INDEX, not its uuid -- see
    // `_compactAnchor` there. Keyed separately so it never collides with a real uuid string.
    anchors.set(`__turnIndex${turnIndex}`, startRow);
    // `_renderCompact` paints the "compacted" RULE row followed by the
    // compact SUMMARY body -- the app-view hand-off boundary is the rule alone (the summary
    // is Claude's own content, same side of the seam as everything above it), so record where
    // the rule portion ends separately from where the whole turn's rows end.
    if (turn.kind === 'compact') {
      anchors.set(`__turnIndexRuleEnd${turnIndex}`, startRow + renderRule('compacted', ctx.cols, '─', CLAUDE_STYLE.separator).length);
    }
  }
  return {
    rows,
    anchors,
    rowTurns: Int32Array.from(rowTurnsList),
    // 1:1 with `rows`; a caller maps a 1 to its own non-evidence row kind ('chrome').
    rowChrome: Uint8Array.from(rowChromeList),
    style: 'claude-tui',
    stats,
  };
}

// --- adapter: parser `messages` array -> the same row renderers -----------

function _seamKind(kind) {
  if (kind === 'assistant') return 'assistant';
  if (/tool|command/.test(String(kind || ''))) return 'tool';
  return 'meta';
}

function _renderLegacyMessage(msg, ctx) {
  const meta = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : null;
  const kind = meta && meta.kind ? meta.kind : null;
  const role = msg.role;

  if (!kind) {
    if (role === 'user') {
      const text = String(msg.text || '');
      const envelope = _commandEnvelope(text);
      if (envelope) return { kind: 'command', known: true, lines: _renderCommand({ name: envelope.name, args: envelope.args, stdout: [] }, ctx) };
      // A session delivery is ONE dim row on this path too (same classifier as the
      // raw-record path), never the owner's prompt band.
      const session = _sessionMessageLine(_strippedPromptText(text));
      if (session) return { kind: 'session_message', known: true, lines: _renderSessionMessage(session, ctx) };
      // Branch 4 (adapter path): a relay shape the classifier did not rate `session` renders
      // verbatim as a plain prompt, same as the raw-record path -- no more "hidden" placeholder.
      // This adapter path passes `images: 0` and never had image rows, so only the return SHAPE of
      // `_renderPrompt` changed (`{ lines, chrome }`) -- `.lines` is the same array as before.
      if (AGENT_MESSAGE_RE.test(text)) return { kind: 'prompt', known: true, lines: _renderPrompt({ text, images: 0 }, ctx).lines };
      if (INTERRUPT_RE.test(text)) return { kind: 'interrupt', known: true, lines: [stylize('[Request interrupted by user]', CLAUDE_STYLE.dim)] };
      return { kind: 'prompt', known: true, lines: _renderPrompt({ text: _stripSystemReminder(text), images: 0 }, ctx).lines };
    }
    if (role === 'assistant') return { kind: 'assistant', known: true, lines: _renderAssistantText(String(msg.text || ''), ctx) };
    return { kind: 'text', known: false, lines: [] };
  }

  switch (kind) {
    case 'reasoning': return { kind, known: true, lines: [] }; // hidden entirely (fidelity, not the old ✻ Thinking… header)
    case 'tool_call': {
      const label = _toolLabelFromMeta(meta);
      return { kind, known: true, lines: _renderTools({ calls: [{ tool: meta.tool, label, resultPreview: '', resultLines: [] }] }, ctx) };
    }
    case 'tool_result': return { kind, known: true, lines: [] }; // preview folds into the paired tool_call row; standalone, it is hidden
    case 'shell': case 'patch': case 'web_search': case 'token_chip': case 'task_marker':
      // Claude sessions never emit these kinds (codex-only); degrade cleanly.
      return { kind, known: true, lines: [] };
    case 'compact_boundary': return { kind, known: true, lines: renderRule('compacted', ctx.cols, '─', CLAUDE_STYLE.separator) };
    // Corrected: the summary BODY is never rendered here either --
    // same hidden-body notice as `_renderCompact`'s raw-record path, sized against this
    // per-row adapter's own text (there is no paired compact_boundary rule at this granularity).
    case 'compact_summary': {
      const summary = String(msg.text || '').trim();
      if (!summary) return { kind, known: true, lines: [] };
      const lineCount = emitMarkdownRows(summary, ctx.cols, { markdown: ctx.markdown, style: MARKDOWN_STYLE }).length;
      const notice = `  ⎿  Compacted (summary hidden · ${lineCount} line${lineCount === 1 ? '' : 's'})`;
      return { kind, known: true, lines: [stylize(notice, CLAUDE_STYLE.dim)] };
    }
    default: return { kind, known: false, lines: [] };
  }
}

function renderClaudeHistoryMessages(messages, opts = {}) {
  const ctx = {
    cols: Math.max(8, Math.floor(Number(opts.cols) || 80)),
    wrapIndent: 2, toolCollapseAfter: 3, resultPreviewCols: 80,
    tzOffsetMinutes: Number.isFinite(opts.tzOffsetMinutes) ? opts.tzOffsetMinutes : -new Date().getTimezoneOffset(),
    markdown: opts.markdown || marked,
    bullet: assistantBulletFor(opts.platform),
  };
  const list = Array.isArray(messages) ? messages : [];
  const outLines = [];
  const messageSpans = [];
  const kindsSeen = new Set();
  let fallbackCount = 0;
  // Corrected: the same "one blank row between blocks, none
  // leading/trailing" rule as `renderClaudeTranscriptAnsi`, applied at this adapter's per-
  // message granularity.
  let anyBlockRendered = false;

  for (let ordinal = 0; ordinal < list.length; ordinal++) {
    const msg = list[ordinal];
    if (!msg || typeof msg !== 'object') continue;
    let kind = 'text';
    let lines = [];
    try {
      const result = _renderLegacyMessage(msg, ctx);
      kind = result.kind;
      lines = Array.isArray(result.lines) ? result.lines : [];
      if (!result.known) fallbackCount++;
    } catch { fallbackCount++; }
    kindsSeen.add(kind);
    if (!lines.length) continue;
    if (anyBlockRendered) outLines.push('');
    const startLine = outLines.length;
    for (const line of lines) outLines.push(line);
    anyBlockRendered = true;
    messageSpans.push({ rowId: stableMessageRowId(msg, ordinal), startLine, endLine: outLines.length, kind: _seamKind(kind) });
  }

  const ansi = outLines.length ? outLines.join('\r\n') + '\r\n' : '';
  return {
    ansi, lineCount: outLines.length, messageSpans,
    kindsSeen: Array.from(kindsSeen), fallbackCount, fellBack: fallbackCount > 0,
    versionKnown: true, displayMode: 'terminal-markdown',
  };
}

module.exports = {
  parseClaudeTranscript,
  renderClaudeTranscriptAnsi,
  renderClaudeHistoryMessages,
  assistantBulletFor,
  CLAUDE_STYLE,
  _internal: {
    _commandEnvelope, _localCommandStdout, _orderByChain, _toolLabel, _toolLabelFromMeta, stylize,
    _fmtDuration, _fmtDoneAt, _toolRunLabel,
  },
};
