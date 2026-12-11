'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const STYLE_TABLE_VERSION = 2;



// Codex rollout -> native-styled terminal ANSI synthesizer.
//
// WHY THIS EXISTS
// Codex is a ratatui full-screen *synchronized-repaint* TUI: it redraws whole
// screens rather than emitting an append-only transcript. CTM's Term view used
// to reconstruct scrolled-past history by serializing a headless xterm reflowed
// to the client width — a lossy step that corrupts/drops history (`s6ssion`,
// `Working 3 12`, missing summaries) and then caches+replays the corruption.
//
// Codex ALSO writes a complete structured rollout JSONL, which CTM already
// parses into structured messages (lib/session-history.js + lib/structured-
// capture.js) for the Conversation view and trusts for final-answer recovery.
// This module turns that SAME structured message array into terminal ANSI that
// matches Codex's native look, so the settled history above the live region can
// be rebuilt faithfully and width-cleanly instead of from the lossy frame stream.
//
// CONTRACT
// - Pure + deterministic: output depends ONLY on (messages, cols, cliVersion,
//   styleTableVersion). No DOM, no clock, no Date.now / Math.random. Same input
//   => byte-identical output (so a snapshot fingerprint over the bytes is stable
//   and a resize can simply re-render at the new cols instead of reflowing).
// - Input is the structured array the importer already builds (role/text/
//   metadata). We READ metadata.kind exactly the way public/js/message-
//   renderer.js does — never a second JSONL parser.
// - Graceful: an unknown kind or unknown Codex version degrades to clean,
//   correct text (never invented decoration), and flips `fellBack` so callers
//   can choose to fall back to the old serialize blob for that session.
// - Never throws into the restore path: callers treat a throw as "keep the old
//   blob"; we still guard internally so one bad row can't sink the whole render.

{ const __split_t = require('../../codex-markdown-table'); S.takeMarkdownTable = __split_t.takeMarkdownTable; S.isTableRowLine = __split_t.isTableRowLine; }
{ const __split_t = require('../../codex-markdown-lists'); S.createListTracker = __split_t.createListTracker; }
{ const __split_t = require('../../codex-local-links'); S.isLocalPathLikeLink = __split_t.isLocalPathLikeLink; S.renderLocalLinkTarget = __split_t.renderLocalLinkTarget; }



// --- SGR (ANSI styling) -----------------------------------------------------
// Codex's ratatui palette, distilled. Kept as named codes so the per-version
// style table is data, not control flow.
S.SGR = {
  reset: 0,
  bold: 1,
  dim: 2,
  italic: 3,
  fgDefault: 39,
  fgGray: '38;5;244',
  fgCyan: 36,
  fgGreen: 32,
  fgYellow: 33,
  fgRed: 31,
  fgMagenta: 35,
  fgBlue: 34,
};


// --- Version-tagged style table ---------------------------------------------
// Per-kind decoration. ratatui styling is version-dependent, so isolate the
// fragile part here. Phase 4 refines these against captured golden frames.
S.STYLE_TABLES = {
  default: {
    // Live Codex 0.159.2 paints the prompt as `› text` with two blank rows on each side (measured on
    // tests/rendering/fixtures/real-alt/codex-default.bin, 120x40, around chunk 310). The history reader
    // joins the transcript to the painted rows by runs of identical rows, so the prompt block matches.
    user: { prefix: '› ', prefixSgr: [S.SGR.bold, S.SGR.fgCyan], bodySgr: [S.SGR.bold], hang: 2, blankBefore: 2, blankAfter: 2 },
    assistant: { prefix: '• ', prefixSgr: [S.SGR.fgGreen], bodySgr: [], hang: 2, blankAfter: true },
    reasoning: { header: 'thinking', headerSgr: [S.SGR.dim, S.SGR.italic], bodySgr: [S.SGR.dim], indent: 2, hang: 2, blankAfter: true },
    shell: { prefix: '$ ', prefixSgr: [S.SGR.fgYellow], bodySgr: [], hang: 2 },
    tool_call: { prefix: '⚙ ', prefixSgr: [S.SGR.fgMagenta], labelSgr: [S.SGR.fgMagenta, S.SGR.bold], bodySgr: [S.SGR.dim], indent: 0, hang: 2 },
    tool_result: {
      prefix: '  ⎿ ',
      prefixSgr: [S.SGR.dim],
      bodySgr: [S.SGR.dim],
      hang: 4,
      statusSgr: [S.SGR.dim],
      bodyMaxLines: 5,
      conversationElision: true,
    },
    patch: { labelSgr: [S.SGR.fgBlue, S.SGR.bold], addSgr: [S.SGR.fgGreen], delSgr: [S.SGR.fgRed], ctxSgr: [S.SGR.dim], headerSgr: [S.SGR.dim], blankAfter: true },
    web_search: { prefix: '🔎 ', prefixSgr: [S.SGR.fgBlue], bodySgr: [], hang: 2 },
    compact_boundary: { rule: '─', labelSgr: [S.SGR.dim], blankAfter: true },
    compact_summary: { header: 'Compacted context', headerSgr: [S.SGR.dim, S.SGR.italic], bodySgr: [S.SGR.dim], indent: 2, hang: 2, blankAfter: true },
    token_chip: { sgr: [S.SGR.dim], blankAfter: false },
    task_marker: { rule: '·', sgr: [S.SGR.dim] },
    unknown: { prefix: '· ', prefixSgr: [S.SGR.dim], bodySgr: [S.SGR.dim], hang: 2 },
  },
};

S.owned = require('../../codex-owned-cells')({ SGR: S.SGR, stylize: functions1.stylize, strWidth: functions1.strWidth, charWidth: functions1.charWidth, truncateToWidth: functions1.truncateToWidth, wrapToWidth: functions1.wrapToWidth, base: S.STYLE_TABLES.default });
S.STYLE_TABLES.owned = S.owned.table;

// renderClaudeHistoryAnsi was retired (dependency-cycle fix: this module's
// claude-transcript-terminal-renderer.js requires THIS file for wrapToWidth/
// strWidth/etc via _internal, so a require in the other direction is a
// cycle). Callers now require renderClaudeHistoryMessages directly from
// lib/claude-transcript-terminal-renderer.js — see lib/rollout-history-render.js.
S.__module.exports = {
  STYLE_TABLE_VERSION,
  renderCodexHistoryAnsi: functions1.renderCodexHistoryAnsi,
  // exported for tests + reuse.
  _internal: {
    SGR: S.SGR,
    sgr: functions1.sgr,
    charWidth: functions1.charWidth,
    strWidth: functions1.strWidth,
    wrapToWidth: functions1.wrapToWidth,
    truncateToWidth: functions1.truncateToWidth,
    fmtTokens: functions1.fmtTokens,
    textAfterMarkerLine: functions1.textAfterMarkerLine,
    stripMarkdownInline: functions1.stripMarkdownInline,
    renderMarkdownTextBlock: functions1.renderMarkdownTextBlock,
    prettifyToolName: functions1.prettifyToolName,
    toolResultStatusLabel: functions1.toolResultStatusLabel,
    parseApplyPatchText: functions1.parseApplyPatchText,
    normalizeStructuredPatch: functions1.normalizeStructuredPatch,
    jsonToolResultPreview: functions1.jsonToolResultPreview,
    pickStyleTable: functions1.pickStyleTable,
    blankRows: functions1.blankRows,
    renderMessage: functions1.renderMessage,
    renderRule: functions1.renderRule,
    renderDiff: functions1.renderDiff,
    stableMessageRowId: functions1.stableMessageRowId,
    ...S.owned.internal,
  },
};