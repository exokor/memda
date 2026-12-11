'use strict';
//
// truthful labels for Claude Code's own <task-notification> rows, and a collapsed
// default for every context note (peer included).
//
// The rule (see the census note in public/js/message-renderer/init/02.js): a
// <task-notification> is one of three different things, and only the third is a
// subagent —
//   · Stop-hook feedback:  <summary>Stop hook feedback</summary>, no other tag.
//   · a background task:   <task-id> + <status> (+ <summary>), ids "b…"/"k…".
//   · a subagent (Task tool) completion: the same two tags, id family "a" + hex.
// The samples below are synthetic, written to the shape the classifier keys on (the
// tag structure, the id families and the status values the renderer branches over).

const { test } = require('node:test');
const assert = require('node:assert/strict');

if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const { installDocument } = require('./helpers/mr-dom-shim');
installDocument();

// The production renderer, loaded exactly as the page loads it (the entry file
// requires its init/02.js member, which owns contextNoteLabel).
delete require.cache[require.resolve('../public/js/message-renderer.js')];
const MR = require('../public/js/message-renderer.js');

function note(text) {
  return { kind: 'context_note', provenance: 'task_notification', role: 'user', text };
}

// A Claude Code background task (bg Bash): <task-id> + <status> + <summary>.
const BG_COMMAND_COMPLETED = '<task-notification>\n'
  + '<task-id>b0000test1</task-id>\n'
  + '<tool-use-id>toolu_x</tool-use-id>\n'
  + '<output-file>/tmp/x.output</output-file>\n'
  + '<status>completed</status>\n'
  + '<summary>Background command "Run tests" completed (exit code 0)</summary>\n'
  + '</task-notification>';

// Stop-hook feedback — the phrase IS the whole notification today.
const STOP_HOOK_FEEDBACK = '<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>';

// A subagent (Task tool) completion carries the same two tags as a
// background task; only its <task-id> family tells them apart.
const SUBAGENT_FINISHED = '<task-notification>\n'
  + '<task-id>a0123456789abcdef</task-id>\n'
  + '<status>completed</status>\n'
  + '<summary>Agent "Fix the parser" finished</summary>\n'
  + '</task-notification>';

test('a background command completion reads "Background task completed: <summary>"', () => {
  assert.equal(
    MR.contextNoteLabel(note(BG_COMMAND_COMPLETED)),
    'Background task completed: Background command "Run tests" completed (exit code 0)',
  );
});

test('the <status> text is the word after "Background task" (failed / killed)', () => {
  const failed = BG_COMMAND_COMPLETED.replace('<status>completed</status>', '<status>failed</status>');
  assert.equal(MR.contextNoteLabel(note(failed)), 'Background task failed: Background command "Run tests" completed (exit code 0)');
  const killed = BG_COMMAND_COMPLETED.replace('<status>completed</status>', '<status>killed</status>');
  assert.equal(MR.contextNoteLabel(note(killed)), 'Background task killed: Background command "Run tests" completed (exit code 0)');
});

test('a background task with no <summary> falls back to its first line', () => {
  const noSummary = '<task-notification>\n<task-id>b0000test1</task-id>\n<status>completed</status>\n</task-notification>';
  assert.equal(MR.contextNoteLabel(note(noSummary)), 'Background task completed: <task-notification>');
});

test('Stop-hook feedback reads exactly "Stop hook"', () => {
  assert.equal(MR.contextNoteLabel(note(STOP_HOOK_FEEDBACK)), 'Stop hook');
});

test('Stop-hook feedback that carries extra body text appends its first line', () => {
  const withBody = '<task-notification>\n<summary>Stop hook feedback</summary>\nDelegated worker stopped: report_ready\n</task-notification>';
  assert.equal(MR.contextNoteLabel(note(withBody)), 'Stop hook: Delegated worker stopped: report_ready');
  // The phrase is not repeated when it opens the extra line.
  const echoed = '<task-notification>\n<summary>Stop hook feedback</summary>\nStop hook feedback: report_ready\n</task-notification>';
  assert.equal(MR.contextNoteLabel(note(echoed)), 'Stop hook: report_ready');
});

test('a subagent completion keeps "Subagent finished: <summary>"', () => {
  assert.equal(MR.contextNoteLabel(note(SUBAGENT_FINISHED)), 'Subagent finished: Agent "Fix the parser" finished');
});

test('a task notification without <task-id>/<status> keeps "Subagent finished" (unchanged)', () => {
  assert.equal(
    MR.contextNoteLabel(note('<task-notification>\n<summary>Subtask A done</summary>\n</task-notification>')),
    'Subagent finished: Subtask A done',
  );
  assert.equal(
    MR.contextNoteLabel(note('<task-notification>\n<task-id>b1</task-id>\n<summary>no status yet</summary>\n</task-notification>')),
    'Subagent finished: no status yet',
  );
});

test('a non-agent id family is a background task even when it is an MCP/Monitor task', () => {
  const mcpTask = '<task-notification>\n<task-id>k0000test2</task-id>\n<status>completed</status>\n<summary>MCP task k0000test2 completed</summary>\n</task-notification>';
  assert.equal(MR.contextNoteLabel(note(mcpTask)), 'Background task completed: MCP task k0000test2 completed');
});

test('a Monitor event shows its own summary, never "Subagent finished"', () => {
  const monitor = '<task-notification>\n<task-id>b0000test3</task-id>\n<summary>Monitor event: "deflake campaigns"</summary>\n<event>run 1/10: PASS</event>\n</task-notification>';
  assert.equal(MR.contextNoteLabel(note(monitor)), 'Monitor event: "deflake campaigns"');
});

// No provenance gets the `expanded` class any more; the click
// handler still toggles it.
test('every context note renders collapsed with the same outer class', () => {
  for (const provenance of ['peer', 'task_notification', 'local_command', 'skill_load', 'compaction', 'interrupted', 'subagent', 'harness_context']) {
    const html = MR.renderContextNoteHtml({ kind: 'context_note', provenance, role: 'user', text: 'x' }, 0);
    assert.match(html, /^<div class="review-msg subagent-prompt context-note" data-msg-idx="0"/, provenance + ' outer class');
    assert.doesNotMatch(html, /context-note expanded/, provenance + ' must not render expanded');
    assert.match(html, /this\.classList\.toggle\('expanded'\)/, provenance + ' still toggles on click');
  }
});

test('a peer note keeps its sender label while collapsed', () => {
  const html = MR.renderContextNoteHtml({ provenance: 'peer', role: 'user', text: '<agent-message from="Bob">status</agent-message>', metadata: { provenanceFrom: 'Bob' } }, 3);
  assert.match(html, /context-note-label">Message from teammate Bob</);
  assert.doesNotMatch(html, / expanded/);
});
