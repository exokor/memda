// Unit coverage for _postResizeReflowPlan (public/index.html) — the single source
// of truth for the post-resize reflow redraw decision shared by both reflow-request
// sites (the deferred-stream apply path ~11693 and the snapshot-apply path ~33113).
//
// The contract that prevents the duplicate/triplicate-scrollback bug:
//   - claude: redraw ONLY when the live viewport shows stale-width stranded-fragment
//     garble (a plain headless re-serialize can't fix that). A benign column drift on
//     a clean frame → redraw:false, so the server does NOT SIGWINCH the PTY and Claude
//     does NOT regenerate + re-emit the just-finished message into scrollback.
//   - codex / shell / others: ALWAYS redraw:false here. Codex has its own cooldown-
//     gated redraw recovery (_maybeRecoverCodexIdleTerminalRender); an ungated SIGWINCH
//     from this path would bypass that gate.
//
// The function lives inside the index.html IIFE; we extract its source (plus the
// detector it calls) by slice and evaluate it in isolation, stubbing the agent-type
// resolver, so the decision logic is regression-tested without a browser.

'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));

const staleConstantNames = [
  'CLAUDE_STALE_WIDTH_BLANK_GAP',
  'CLAUDE_STALE_WIDTH_RECOVERY_COOLDOWN_MS',
  'CLAUDE_GARBLE_CONFIRM_MS',
];
const staleConstants = staleConstantNames.map((name) => {
  const match = html.match(new RegExp(`const ${name}[^\\n]*`));
  assert.ok(match, `${name} must remain discoverable`);
  return match[0];
}).join('\n');

// Stub the agent-type resolver to read a test-only field, then load the real
// detector + the real _postResizeReflowPlan slices on top of it.
const src =
  'function _clientAgentTypeForSession(s){ return (s && s.__agentType) || "shell"; }\n' +
  staleConstants + '\n' +
  ['_lineHasStrandedRightFragment', '_claudeViewportHasStrandedRightFragment', '_confirmClaudePersistentViewportGarble', '_postResizeReflowPlan']
    .map(name => extractFunctionSource(html, name, { kind: 'function' }).text).join('\n') + '\n' +
  '; return _postResizeReflowPlan;';
// eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice (no interpolation)
const plan = new Function(src)();

function sess(agentType, lines, cols = 120) {
  return {
    __agentType: agentType,
    term: { cols, rows: lines.length, buffer: { active: {
      baseY: 0, length: lines.length,
      getLine: (i) => lines[i] == null ? null : { translateToString: (trim) => trim ? lines[i].replace(/\s+$/, '') : lines[i] },
    } } },
  };
}

test('claude + clean frame → redraw:false (no PTY SIGWINCH, no re-emit)', () => {
  // Synthetic prompt text: one clean agent-prompt line with no stranded right fragment.
  assert.deepEqual(plan(sess('claude', ['> summarize the notes and list the open questions'])), { redraw: false });
});

test('claude + stranded right-fragment garble → redraw only after persistence confirm', () => {
  // Orphaned box-drawing rule remnant on the right — the only case a re-serialize can't fix.
  // The destructive redraw still waits for two sightings so a transient mid-paint frame
  // cannot make Claude regenerate and re-emit the last message into scrollback.
  const s = sess('claude', ['content text here          ─', '  auto mode on']);
  assert.deepEqual(plan(s), { redraw: false }, 'first sight arms only');
  s._claudeViewportGarbleSince = Date.now() - 2000;
  assert.deepEqual(plan(s), { redraw: true }, 'persistent garble redraws');
});

test('codex + garble-looking frame → redraw:false (never SIGWINCH from this path)', () => {
  // Same byte pattern that would trip the Claude detector, but codex must NOT redraw here —
  // codex recovery is owned by its own cooldown-gated path.
  assert.deepEqual(plan(sess('codex', ['content text here          ─', '  working'])), { redraw: false });
});

test('shell → redraw:false', () => {
  assert.deepEqual(plan(sess('shell', ['$ ls -la', 'total 0'])), { redraw: false });
});

test('claude + clean full-width rule (legit separator) → redraw:false', () => {
  assert.deepEqual(plan(sess('claude', ['─'.repeat(80)])), { redraw: false });
});
