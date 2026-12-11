// The Codex Term-tab redraw
// (lib/codex-history-terminal-renderer/parts/01-functions.js renderMessage) classifies a user row
// with public/js/core/message-origin.js BEFORE drawing the `› ` prompt band, so a CTM delivery or a
// native peer relay -- Codex stores both as plain user text -- draws as ONE dim session-message row,
// byte-for-byte the row lib/claude-transcript-terminal-renderer.js draws on the Claude tab.
//
// The owner's own prompts (including one that merely MENTIONS a delivery header mid-sentence) must
// stay byte-identical to the pre-change render: those assertions below pin the exact styled bytes.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { renderCodexHistoryAnsi, _internal } = require('../lib/codex-history-terminal-renderer');
// the predicate under test directly, and the real producer of the fragment the
// browser mirror must unwrap (so producer and classifier can never drift). The producer is
// packages/shared/conversation-provenance.js#wrapCodexContextFragment, which lib/program/events-render.js
// re-exports.
const { messageOrigin, isOwnerPrompt } = require('../public/js/core/message-origin');
const { wrapCodexContextFragment } = require('@memda/shared/conversation-provenance');
// The Conv pane's server-side parser rows (lib/session-history.js#codexMessageFromEntry)
// the writer of the stored text the Term/history renderer and the conversation page both read.
const { codexMessageFromEntry } = require('../lib/session-history');

// Layout oracle: strip SGR/OSC so assertions test glyphs/indent/wrap, not color (same helper as
// tests/codex-history-terminal-renderer.test.js).
const stripAnsi = (text) => String(text || '')
  .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

const rows = (ansi) => stripAnsi(ansi).split('\r\n').filter((l) => l !== '');
const txt = (role, text) => ({ role, text });
const codex = (msgs, cols = 100) => renderCodexHistoryAnsi(msgs, { cols, cliVersion: '0.132.0' });

// The dim SGR the session-message row carries (S.SGR.dim), and the prompt band's own styles.
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';
const PROMPT_PREFIX = '\u001b[1;36m› \u001b[0m';

// 1: a session delivery is one dim row, never the prompt band

test('a CTM program delivery renders as one dim session-message row, not a user prompt', () => {
  const text = '[program merge] 1 update - watchdog: token budget low';
  const out = codex([txt('user', text)]);
  assert.equal(out.lineCount, 1, 'exactly one row for the whole delivery');
  assert.equal(
    rows(out.ansi)[0],
    '· session message from program merge: [program merge] 1 update - watchdog: token budget low',
  );
  // The row is dim and carries NO prompt band: this delivery is not the owner speaking.
  assert.equal(out.ansi, `${DIM}· session message from program merge: ${text}${RESET}\r\n`);
  assert.ok(!stripAnsi(out.ansi).includes('›'), 'no prompt band for a session delivery');
});

test('a native <agent-message> relay renders as one dim row naming its sender', () => {
  const out = codex([txt('user', '<agent-message from="worker-a" kind="note">please review the diff</agent-message>')]);
  assert.equal(out.lineCount, 1);
  assert.equal(rows(out.ansi)[0], '· session message from worker-a: please review the diff');
  assert.equal(out.ansi, `${DIM}· session message from worker-a: please review the diff${RESET}\r\n`);
});

test('a relayed session_message envelope shows the first non-empty line INSIDE the element', () => {
  // The realistic shape: the relay prefix line, then the element whose body starts on its own line.
  const text = 'Another Claude session sent a message:\n'
    + '<cross-session-message from="uds:/tmp/x.sock" from-name="worker-a" from-mode="prompting">\n'
    + '\n'
    + 'please review the diff\n'
    + 'it is small\n'
    + '</cross-session-message>';
  const out = codex([txt('user', text)]);
  assert.equal(out.lineCount, 1, 'the whole envelope is one row');
  assert.equal(rows(out.ansi)[0], '· session message from worker-a: please review the diff');
});

test('the session-message row is bounded to the pane width (long body truncated)', () => {
  const out = codex([txt('user', `[program merge] 1 update - watchdog: ${'x'.repeat(200)}`)], 60);
  assert.equal(out.lineCount, 1);
  const row = stripAnsi(out.ansi).replace(/\r\n$/, '');
  assert.ok(_internal.strWidth(row) <= 60, `row fits the pane (${_internal.strWidth(row)} <= 60)`);
  assert.ok(row.endsWith('…'), 'the body is elided with an ellipsis');
  assert.ok(row.startsWith('· session message from program merge: '), 'the label is never truncated away');
});

test('a session delivery is one row even between two owner prompts (no prompt band, no extra row)', () => {
  const out = codex([
    txt('user', 'fix the bug'),
    txt('user', '[program merge] 1 update - watchdog: go'),
    txt('user', 'carry on'),
  ], 80);
  const flat = stripAnsi(out.ansi).split('\r\n').filter((l) => l !== '');
  assert.deepEqual(flat, [
    '› fix the bug',
    '· session message from program merge: [program merge] 1 update - watchdog: go',
    '› carry on',
  ]);
});

// 1: the owner's own prompts are byte-identical to the pre-change render

test('an owner prompt renders exactly as before (byte-identical `› ` prompt band)', () => {
  const out = codex([txt('user', 'fix the bug')]);
  assert.equal(out.ansi, `${PROMPT_PREFIX}\u001b[1mfix the bug${RESET}\r\n`);
});

test('an owner prompt that MENTIONS a delivery header mid-text stays the owner prompt', () => {
  // message-origin's text rule is anchored at the start (public/js/core/message-origin.js), so a
  // mid-sentence mention never classifies as a session message.
  const text = 'please read [program x] 1 update and tell me what it means';
  const out = codex([txt('user', text)]);
  assert.equal(out.ansi, `${PROMPT_PREFIX}\u001b[1m${text}${RESET}\r\n`);
  assert.ok(!stripAnsi(out.ansi).includes('session message'), 'no session-message row for a mid-text mention');
});

test('an unknown/plain user row shape (role user, no metadata) is untouched', () => {
  // The classification must not fire for an ordinary prompt, including a multi-line one.
  const out = codex([txt('user', 'line one\nline two')]);
  const flat = stripAnsi(out.ansi).split('\r\n').filter((l) => l !== '');
  assert.equal(flat[0], '› line one');
  assert.ok(!flat.some((l) => l.includes('session message')));
  assert.equal(out.lineCount, 2, 'both prompt lines still draw');
});

// --- the two tabs agree ------------------------------------------------------------------------

test('the Claude and Codex tabs draw the same session-message text', () => {
  const { renderClaudeHistoryMessages } = require('../lib/claude-transcript-terminal-renderer');
  const cases = [
    '[program merge] 1 update - watchdog: token budget low',
    '<agent-message from="worker-a" kind="note">please review the diff</agent-message>',
  ];
  for (const text of cases) {
    const codexRow = rows(codex([txt('user', text)]).ansi)[0];
    const claudeRow = stripAnsi(renderClaudeHistoryMessages([{ role: 'user', text }], { cols: 100 }).ansi)
      .split('\r\n').filter((l) => l !== '')[0];
    assert.equal(codexRow, claudeRow, `both tabs draw the same row for ${JSON.stringify(text.slice(0, 40))}`);
  }
});

// --- The browser mirror unwraps the CTM Codex fragment ---------------------------
//
// A CTM notice typed into a CODEX
// lead's PTY is wrapped WHOLE as `<codex_internal_context source="ctm_program">\n…\n
// </codex_internal_context>` (lib/program/events-render.js#wrapCodexContextFragment) and Codex stores
// the wrapper verbatim as a role=user row. public/js/core/message-origin.js mirrors the store
// classifier's unwrap (packages/shared/conversation-provenance.js#codexNoticeBody — the same two literals, the
// exact source only), so the wrapped row projects exactly like its unwrapped control: when the browser
// classification still disagreed, the un-stamped row read `owner/prompt` (isOwnerPrompt true — the
// owner's own prompt band) and the stored `peer` note read kind `peer` / sender "another session".

const NOTICE = '[program example-review] 1 update - lane 3 needs a ruling';
const WRAPPED = wrapCodexContextFragment(NOTICE);

test('a wrapped CTM fragment classifies exactly as its unwrapped form — both row shapes', () => {
  const shapes = [
    ['un-stamped prompt row', { kind: 'user_prompt' }],
    ['un-stamped contract-2 row', { role: 'user' }],
    ['stamped peer note', { kind: 'context_note', provenance: 'peer' }],
  ];
  for (const [label, extra] of shapes) {
    const unwrapped = messageOrigin(Object.assign({ text: NOTICE }, extra));
    const wrapped = messageOrigin(Object.assign({ text: WRAPPED }, extra));
    assert.deepEqual(wrapped, unwrapped, `${label}: wrapped === unwrapped`);
    assert.equal(wrapped.origin, 'session', label);
    assert.equal(wrapped.kind, 'ctm_update', label);
    assert.equal(wrapped.sender, 'program example-review', label);
  }
  // The predicate every "the owner said this" surface asks: false for the un-stamped shapes (before
  // the mirror it was true) — the stored note is not a prompt row at all.
  assert.equal(isOwnerPrompt({ kind: 'user_prompt', text: WRAPPED }), false);
  assert.equal(isOwnerPrompt({ role: 'user', text: WRAPPED }), false);
  assert.equal(isOwnerPrompt({ kind: 'context_note', provenance: 'peer', text: WRAPPED }), false);
});

test('a wrapped session-ask and a wrapped [CTM] notice also match their unwrapped forms', () => {
  const cases = [
    ['[session asks] 2 messages\n\n── 1/2 · ask from "abcdef01" ──', 'abcdef01'],
    ['[CTM] Delegated worker "abc" stopped: build failed', 'ctm'],
  ];
  for (const [text, sender] of cases) {
    const wrapped = messageOrigin({ kind: 'user_prompt', text: wrapCodexContextFragment(text) });
    assert.deepEqual(wrapped, messageOrigin({ kind: 'user_prompt', text }), `wrapped === unwrapped for ${JSON.stringify(text.slice(0, 24))}`);
    assert.equal(wrapped.kind, 'ctm_update');
    assert.equal(wrapped.sender, sender);
    assert.equal(isOwnerPrompt({ kind: 'user_prompt', text: wrapCodexContextFragment(text) }), false);
  }
});

test('only the exact source ctm_program unwraps — every other fragment is unchanged', () => {
  const cases = [
    // [label, text, expected origin] — the pre-mirror behaviour for everything but the first row.
    ['source=user_goal', `<codex_internal_context source="user_goal">\n${NOTICE}\n</codex_internal_context>`, 'owner'],
    ['a non-CTM body', wrapCodexContextFragment('fix the bug'), 'owner'],
    ['owner words appended', `${WRAPPED}\nthanks`, 'owner'],
    ['owner words before', `hi ${WRAPPED}`, 'owner'],
    ['a bare open marker (no close)', `<codex_internal_context source="ctm_program">\n${NOTICE}`, 'owner'],
    ['a bare close marker', `${NOTICE}\n</codex_internal_context>`, 'session'], // the notice body itself still matches
    ['non-string input', 42, 'owner'],
  ];
  for (const [label, text, origin] of cases) {
    const rec = { role: 'user', text };
    assert.equal(messageOrigin(rec).origin, origin, label);
    assert.equal(isOwnerPrompt(rec), origin === 'owner', label);
  }
});

test('the unwrap never throws — junk input, and the Codex Term redraw stays a session row', () => {
  assert.doesNotThrow(() => messageOrigin(null));
  assert.doesNotThrow(() => messageOrigin({ role: 'user', text: null }));
  assert.doesNotThrow(() => isOwnerPrompt({ role: 'user', text: WRAPPED }));
  // The renderer (lib/codex-history-terminal-renderer/parts/01-functions.js#sessionMessageRow) asks
  // the predicate with the un-stamped shape, so the wrapped fragment draws the SAME session-message
  // LABEL as its unwrapped control and never the `› ` prompt band. (The row BODY is the notice, not
  // the wrapper's first line — the renderer reads the same shared unwrap; that byte-identity is
  // pinned in tests/codex-history-terminal-renderer.test.js, "a wrapped CTM notice renders byte-identically to its unwrapped control".)
  const controlRow = rows(codex([txt('user', NOTICE)]).ansi)[0];
  const wrappedOut = codex([txt('user', WRAPPED)]);
  const wrappedRow = rows(wrappedOut.ansi)[0];
  const label = (row) => row.slice(0, row.indexOf(': ') + 2);
  assert.equal(label(wrappedRow), label(controlRow));
  assert.equal(label(wrappedRow), '· session message from program example-review: ');
  assert.equal(wrappedOut.lineCount, 1, 'the whole fragment is one row');
  assert.ok(!stripAnsi(wrappedOut.ansi).includes('›'), 'no prompt band for a wrapped session delivery');
  assert.ok(wrappedOut.ansi.startsWith(DIM), 'the row is the dim session-message row');
});

test('the unwrap obeys the store scan bound — an oversize fragment is not unwrapped', () => {
  // The store classifier resolves a whole fragment only inside its scan window
  // (packages/shared/conversation-provenance.js#ctmDeliverySubject -> deliveryScanText -> SCAN_BOUND_CHARS
  // 65536, with a 4096-char slice: above the bound the close marker is never in the slice, so the
  // fragment is NOT resolved and the row reads as the runtime-owned fragment it looks like). The
  // browser mirror applies the same bound, so the two agree on oversize input instead of the browser
  // unwrapping a body the store would leave wrapped.
  const { matchCtmDeliveryEnvelope } = require('@memda/shared/conversation-provenance');
  const base = wrapCodexContextFragment(NOTICE);
  const pad = (total) => wrapCodexContextFragment(`${NOTICE}\n${'x'.repeat(total - base.length - 1)}`);
  const atBound = pad(65536);
  const overBound = pad(65537);
  assert.equal(atBound.length, 65536, 'the fixture sits exactly on the bound');
  assert.equal(overBound.length, 65537, 'the fixture sits one byte over it');
  // At the bound BOTH classifiers still resolve the fragment, so the browser keeps its session row...
  const atBoundOrigin = messageOrigin({ role: 'user', text: atBound });
  assert.equal(atBoundOrigin.origin, 'session');
  assert.equal(atBoundOrigin.kind, 'ctm_update');
  assert.equal(atBoundOrigin.sender, 'program example-review');
  assert.equal(isOwnerPrompt({ role: 'user', text: atBound }), false);
  // ...and the store's own predicate, which the mirror mirrors, resolves it too.
  assert.ok(matchCtmDeliveryEnvelope(atBound), 'the store resolves at the bound');
  // Above it NEITHER resolves it: the open marker is all the header rules see, so the row is the
  // runtime-owned fragment — the pre-change reading — and never a delivery.
  assert.equal(messageOrigin({ role: 'user', text: overBound }).origin, 'owner');
  assert.equal(isOwnerPrompt({ role: 'user', text: overBound }), true);
  assert.equal(matchCtmDeliveryEnvelope(overBound), null, 'the store declines above the bound too');
  // The unwrapped control is unaffected by the bound (there is no fragment to decline).
  assert.equal(messageOrigin({ role: 'user', text: NOTICE }).origin, 'session');
});

// --- the Conv pane's server-side parser rows show the notice body, never the marker ----
//
// lib/session-history.js#codexMessageFromEntry is the ONE door every Codex user row passes through
// the Term/history lane (lib/raw-history-block.js -> lib/rollout-history-render.js), the live lane
// (lib/session-stream.js:1124) and the stored conversation (lib/transcript-store/parts/02-apply-codex.js).
// A wrapped notice therefore has to be unwrapped HERE (not only in the renderer) or the Conv pane draws
// the raw `<codex_internal_context source="ctm_program">` line as the row body. Both of its branches
// carry a wrapped CTM notice; the human/owner branch (and any non-ctm_program fragment) is untouched.

const FIXTURE_TS = '2026-12-02T12:00:00.000Z';
const responseItemFixture = (text) => ({
  type: 'response_item', timestamp: FIXTURE_TS, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
});
const eventMsgFixture = (text) => ({ type: 'event_msg', timestamp: FIXTURE_TS, payload: { type: 'user_message', message: text } });

test('both parser branches return the notice body for a wrapped notice, exactly like the unwrapped control', () => {
  for (const [label, entry] of [['response_item/message', responseItemFixture(WRAPPED)], ['event_msg/user_message', eventMsgFixture(WRAPPED)]]) {
    const row = codexMessageFromEntry(entry);
    assert.ok(row, `${label}: the row is kept`);
    assert.equal(row.text, NOTICE, `${label}: the row text is the notice body`);
    assert.ok(!row.text.includes('<codex_internal_context'), `${label}: never the raw open marker`);
    assert.ok(!row.text.includes('</codex_internal_context>'), `${label}: never the raw close marker`);
    assert.equal(row.provenance, 'peer', `${label}: still CTM's own delivery, not the owner's prompt`);
    const control = codexMessageFromEntry(label === 'response_item/message' ? responseItemFixture(NOTICE) : eventMsgFixture(NOTICE));
    assert.equal(row.text, control.text, `${label}: byte-identical to its unwrapped control`);
    assert.equal(row.provenance, control.provenance, `${label}: same provenance as the unwrapped control`);
  }
});

test('a wrapped [CTM] notice and a wrapped session-ask unwrap too; the bound and the other sources do not', () => {
  for (const [text, sender] of [['[CTM] Delegated worker "abc" stopped: build failed', 'ctm'], ['[session asks] 2 messages', 'session asks']]) {
    const row = codexMessageFromEntry(responseItemFixture(wrapCodexContextFragment(text)));
    assert.equal(row.text, text, `the wrapped ${JSON.stringify(text.slice(0, 12))} row shows its body`);
    assert.equal(row.provenance, 'peer');
  }
  // Leading whitespace is trimmed before the unwrap — the same subject the classifiers read.
  const indented = codexMessageFromEntry(responseItemFixture(`  \n${WRAPPED}`));
  assert.equal(indented.text, NOTICE, 'a leading-indented wrapper still shows the notice body');
  // A runtime-owned fragment with another source, and an owner prompt, are byte-unchanged.
  const userGoal = `<codex_internal_context source="user_goal">\nfix the bug\n</codex_internal_context>`;
  assert.equal(codexMessageFromEntry(responseItemFixture(userGoal)).text, userGoal, 'source=user_goal is not CTM text');
  assert.equal(codexMessageFromEntry(responseItemFixture('fix the bug')).text, 'fix the bug', 'a plain prompt is untouched');
  assert.equal(codexMessageFromEntry(eventMsgFixture('look at [program merge] 1 update later')).text, 'look at [program merge] 1 update later', 'an inline mention stays human');
});
