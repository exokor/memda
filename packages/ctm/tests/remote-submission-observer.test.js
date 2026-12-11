'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const observer = require('../lib/remote-submission-observer');

test('remote submission write payload bracketed-pastes multi-line replies for TUI agents', () => {
  const text = 'line one\nline two\nline three';
  const payload = observer.remoteSubmissionWritePayload(text, { bracketedPasteCapable: true });
  assert.equal(payload, `\x1b[200~${text}\x1b[201~`);
  // The bracketed-paste markers keep the embedded newlines as literal text, so a
  // single trailing Enter submits the whole block instead of fragmenting it.
  assert.ok(payload.startsWith('\x1b[200~'));
  assert.ok(payload.endsWith('\x1b[201~'));
});

test('remote submission write payload leaves single-line replies untouched', () => {
  const payload = observer.remoteSubmissionWritePayload('just one line', { bracketedPasteCapable: true });
  assert.equal(payload, 'just one line');
});

test('remote submission write payload never bracketed-pastes plain shells', () => {
  const text = 'line one\nline two';
  const payload = observer.remoteSubmissionWritePayload(text, { bracketedPasteCapable: false });
  assert.equal(payload, text);
});

test('remote submission write payload strips bare ESC from bracketed paste body', () => {
  const payload = observer.remoteSubmissionWritePayload('a\nb\x1bc', { bracketedPasteCapable: true });
  assert.equal(payload, '\x1b[200~a\nbc\x1b[201~');
});

test('remote submission write payload handles empty text', () => {
  assert.equal(observer.remoteSubmissionWritePayload('', { bracketedPasteCapable: true }), '');
  assert.equal(observer.remoteSubmissionWritePayload(null, { bracketedPasteCapable: true }), '');
});

// terminalSubmittedPromptState's contract changed from an
// {submittedVisible, activePromptVisible, agentProgressAfterPrompt} detail
// object to the tri-state 'composer' | 'echoed' | 'absent' string every
// server.js caller now switches on (`state !== 'absent'` / `state ===
// 'composer'`). These are the pre-existing fixtures re-asserted against the
// new contract (values below were derived by RUNNING the new algorithm, not
// hand-guessed).
test('active prompt state flags submitted text as still in the composer', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: 'older output' },
    { text: `› ${prompt}` },
  ], prompt);

  assert.equal(state, 'composer');
});

test('active prompt followed by Codex footer is still treated as composer', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: `› ${prompt}` },
    { text: 'gpt-5.5 xhigh fast · ~/code/project' },
  ], prompt);

  assert.equal(state, 'composer');
});

test('accepted Codex prompt followed by progress is neither composer nor echoed (text sits ON the prompt row itself, above the progress)', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: `› ${prompt}` },
    { text: 'Working (12s • esc to interrupt)' },
    { text: '  □ Inspect remote submission observer' },
  ], prompt);

  assert.equal(state, 'absent');
});

test('image prompt visible in transcript with subsequent output is absent (text sits on the prompt row, not echoed below progress)', () => {
  const prompt = 'The preview flickers whenever an image is attached. Fix it.\n\n[Image #1: "/tmp/ctm-image.jpg"]';
  const state = observer.terminalSubmittedPromptState([
    { text: '› The preview flickers whenever an image is attached. Fix it.' },
    { text: '', wrapped: true },
    { text: '[Image #1: "/tmp/ctm-image.jpg"]', wrapped: true },
    { text: 'Read packages/ctm/server.js' },
    { text: 'Update packages/ctm/server.js' },
  ], prompt);

  assert.equal(state, 'absent');
});

test('wrapped active image prompt remains composer when no progress follows', () => {
  const prompt = 'The preview flickers whenever an image is attached. Fix it.\n\n[Image #1: "/tmp/ctm-image.jpg"]';
  const state = observer.terminalSubmittedPromptState([
    { text: '› The preview flickers whenever an image is attached. Fix it.' },
    { text: '', wrapped: true },
    { text: '[Image #1: "/tmp/ctm-image.jpg"]', wrapped: true },
  ], prompt);

  assert.equal(state, 'composer');
});

test('unwrapped active image prompt remains composer before progress', () => {
  const prompt = '1. Fix the clipped label. 2. Why can the status page be dragged left and right?\n\n[Image #1: "/Users/example/ctm/images/ui.png"]';
  const state = observer.terminalSubmittedPromptState([
    { text: '› 1. Fix the clipped label. 2. Why can the status page be dragged left and right?' },
    { text: '[Image #1: "/Users/example/ctm/images/ui.png"]' },
    { text: 'gpt-5.5 xhigh fast · ~/code/project' },
  ], prompt);

  assert.equal(state, 'composer');
});

test('unwrapped image prompt followed by progress is absent (text sits on the prompt row, above the progress)', () => {
  const prompt = '1. Fix the clipped label. 2. Why can the status page be dragged left and right?\n\n[Image #1: "/Users/example/ctm/images/ui.png"]';
  const state = observer.terminalSubmittedPromptState([
    { text: '› 1. Fix the clipped label. 2. Why can the status page be dragged left and right?' },
    { text: '[Image #1: "/Users/example/ctm/images/ui.png"]' },
    { text: 'Working (2s • esc to interrupt)' },
  ], prompt);

  assert.equal(state, 'absent');
});

// ---------------------------------------------------------------------------
// New tri-state fixtures for the mid-turn confirmation ladder.
// ---------------------------------------------------------------------------
test('Claude frame: text grayed below the spinner with a bare composer is echoed', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: 'Working (5s · esc to interrupt)' },
    { text: prompt },
    { text: '❯' },
  ], prompt);

  assert.equal(state, 'echoed');
});

test('Claude frame: text sitting on the ❯ composer line is composer', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: `❯ ${prompt}` },
  ], prompt);

  assert.equal(state, 'composer');
});

test('Claude frame: spinner with no echo and a bare composer is absent', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: 'Working (2s · esc to interrupt)' },
    { text: '❯' },
  ], prompt);

  assert.equal(state, 'absent');
});

test('Codex queued-list frame: text on a line after a "Messages to be submitted" header is echoed', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: 'Messages to be submitted:' },
    { text: prompt },
  ], prompt);

  assert.equal(state, 'echoed');
});

// ---------------------------------------------------------------------------
// The Codex queued-steer frame renders as
// "  ↳ <text>" under a "Messages to be submitted after next tool call"
// header (codex-rs/tui/src/bottom_pane/pending_input_preview.rs:98,113) --
// the fixture above has no '↳' prefix, so it was never a real frame. Also
// covers wrapped continuation rows (indented follow-on rows) getting joined
// into the same candidate block before comparison.
// ---------------------------------------------------------------------------
test('Codex queued-steer frame ("  ↳ <text>" under the header) is echoed', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: '• Working (5s • esc to interrupt)' },
    { text: '• Messages to be submitted after next tool call' },
    { text: '  ↳ ' + prompt },
    { text: '› Ask Codex to do anything' },
  ], prompt);

  assert.equal(state, 'echoed');
});

test('Codex queued-steer frame wrapped across two rows is still echoed (wrapped continuation joined into the candidate)', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: '• Working (5s • esc to interrupt)' },
    { text: '• Messages to be submitted after next tool call' },
    { text: '  ↳ refactor the' },
    { text: 'parser module', wrapped: true },
    { text: '› Ask Codex to do anything' },
  ], prompt);

  assert.equal(state, 'echoed');
});

// ---------------------------------------------------------------------------
// Claude frame shape, matching
// tests/claude-ready-detector-frames.test.js's IDLE_FRAME/BUSY_FRAME: a
// spinner+"esc to interrupt" row, a rule row, the '❯' composer, another rule
// row, then a footer row that ALSO contains "esc to interrupt" (the busy
// variant of "auto mode on (shift+tab to cycle)"). Before the fix, the
// footer -- not the spinner -- was picked as "the last agent-progress row"
// (isAgentProgressLine matches "esc to interrupt" with no footer exclusion),
// which made the echoed-text-below-progress window empty and misclassified
// every one of these as 'absent'.
// ---------------------------------------------------------------------------
const RULE_ROW = '─'.repeat(48);
const MID_TURN_SPINNER_ROW = '✻ Cranking… (12s · ↓ 1.2k tokens · esc to interrupt)';
const MID_TURN_FOOTER_ROW = '  ▶▶ auto mode on (shift+tab to cycle) · esc to interrupt';

test('Claude mid-turn frame: text queued above a bare composer, between spinner and footer, is echoed', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: MID_TURN_SPINNER_ROW },
    { text: RULE_ROW },
    { text: prompt },
    { text: '❯ ' },
    { text: RULE_ROW },
    { text: MID_TURN_FOOTER_ROW },
  ], prompt);

  assert.equal(state, 'echoed');
});

test('Claude mid-turn frame: text still sitting in the composer, with rule rows around it, is composer', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: MID_TURN_SPINNER_ROW },
    { text: RULE_ROW },
    { text: `❯ ${prompt}` },
    { text: RULE_ROW },
    { text: MID_TURN_FOOTER_ROW },
  ], prompt);

  assert.equal(state, 'composer');
});

test('a short prompt never substring-matches inside the idle-footer chrome text', () => {
  const state = observer.terminalSubmittedPromptState([
    { text: '✻ Working… (3s · esc to interrupt)' },
    { text: RULE_ROW },
    { text: '❯' },
    { text: RULE_ROW },
    { text: '  ⏵⏵ auto mode on (shift+tab to cycle)' },
  ], 'auto');

  assert.equal(state, 'absent');
});

test('a bare composer plus the agent quoting the prompt in prose (no recognized progress row) is absent, not a whole-screen echo', () => {
  const prompt = 'refactor the parser module';
  const state = observer.terminalSubmittedPromptState([
    { text: `⏺ You asked me to ${prompt}, looking now` },
    { text: '❯' },
  ], prompt);

  assert.equal(state, 'absent');
});

// ---------------------------------------------------------------------------
// The idle-ladder helper (terminalSubmittedPromptAgentProgressAfter) must stay
// byte-identical to its previous shape and never recognize '❯' as a prompt
// glyph. Direct positive + negative assertions (the legacy object-shape tests above lost their
// explicit positive assertion for this signal when the contract changed to a
// string).
// ---------------------------------------------------------------------------
test('terminalSubmittedPromptAgentProgressAfter is true for the base (›-style) accepted-then-progress fixture', () => {
  const prompt = 'refactor the parser module';
  const result = observer.terminalSubmittedPromptAgentProgressAfter([
    { text: `› ${prompt}` },
    { text: 'Working (12s • esc to interrupt)' },
    { text: '  □ Inspect remote submission observer' },
  ], prompt);

  assert.equal(result, true);
});

test('terminalSubmittedPromptAgentProgressAfter is false on a Claude idle frame (❯ composer + rule + footer) — the ❯ glyph is invisible to the idle ladder', () => {
  const prompt = 'refactor the parser module';
  const result = observer.terminalSubmittedPromptAgentProgressAfter([
    { text: '/model' },
    { text: '  ⎿  Set model to Fable 5 and saved as your default for new sessions' },
    { text: prompt },
    { text: '❯ ' },
    { text: RULE_ROW },
    { text: '  ▶▶ auto mode on (shift+tab to cycle) · ← for agents' },
  ], prompt);

  assert.equal(result, false);
});

test('terminalSubmittedPromptAgentProgressAfter is false when the submitted text never appears at all', () => {
  const result = observer.terminalSubmittedPromptAgentProgressAfter([
    { text: '› something else entirely' },
    { text: 'Working (2s • esc to interrupt)' },
  ], 'refactor the parser module');

  assert.equal(result, false);
});

test('legacyPromptDetail.activePromptVisible is true for a still-visible ›-style composer, matching the legacy detail shape', () => {
  const prompt = 'refactor the parser module';
  const detail = observer.legacyPromptDetail([
    { text: 'older output' },
    { text: `› ${prompt}` },
  ], prompt);

  assert.deepEqual(detail, { activePromptVisible: true, agentProgressAfterPrompt: false });
});

test('post-enter terminal advancement accepts a Codex prompt even if the prompt text remains visible', () => {
  const signal = observer.terminalSubmissionAcceptedByMarker({
    beforeMarker: '10:0',
    beforeEnterMarker: '18:0',
    markerNow: '42:0',
    promptStillVisible: true,
  });

  assert.equal(signal.accepted, true);
  assert.equal(signal.reason, 'terminal_output_advanced_after_enter');
});

test('pre-enter typing echo does not accept a still-visible prompt', () => {
  const signal = observer.terminalSubmissionAcceptedByMarker({
    beforeMarker: '10:0',
    beforeEnterMarker: '',
    markerNow: '18:0',
    promptStillVisible: true,
  });

  assert.equal(signal.accepted, false);
});

test('post-typing marker advance alone does not accept when Enter marker is unchanged', () => {
  const signal = observer.terminalSubmissionAcceptedByMarker({
    beforeMarker: '10:0',
    beforeEnterMarker: '18:0',
    markerNow: '18:0',
    promptStillVisible: false,
  });

  assert.equal(signal.accepted, false);
});

test('legacy terminal marker accepts only when the prompt is no longer active', () => {
  const signal = observer.terminalSubmissionAcceptedByMarker({
    beforeMarker: '10:0',
    beforeEnterMarker: '',
    markerNow: '42:0',
    promptStillVisible: false,
  });

  assert.equal(signal.accepted, true);
  assert.equal(signal.reason, 'terminal_output_advanced');
});

test('durable prompt match resolves short phone replies only after submission time', () => {
  const submittedAt = Date.parse('2026-05-21T10:00:00.000Z');
  const prompt = 'Review the latest diff. What did you change?';
  const oldOnly = observer.durablePromptMatch([
    { role: 'user', text: prompt, timestamp: '2026-05-21T09:55:00.000Z' },
  ], prompt, {
    minTimestampMs: submittedAt,
    timestampToleranceMs: 30000,
  });
  assert.equal(oldOnly.matched, false);

  const fresh = observer.durablePromptMatch([
    { role: 'user', text: prompt, timestamp: '2026-05-21T09:55:00.000Z' },
    { role: 'user', text: prompt, timestamp: '2026-05-21T10:00:10.000Z' },
  ], prompt, {
    minTimestampMs: submittedAt,
    timestampToleranceMs: 30000,
  });
  assert.equal(fresh.matched, true);
  assert.equal(fresh.timestampMs, Date.parse('2026-05-21T10:00:10.000Z'));
});

test('durable prompt evidence falls back to the live transcript tail when the prompt index is stale', () => {
  assert.equal(typeof observer.durablePromptEvidence, 'function');
  const submittedAt = Date.parse('2026-08-27T18:24:09.000Z');
  const prompt = 'inspect the current module structure';
  const evidence = observer.durablePromptEvidence({
    indexedMessages: [
      { role: 'user', text: 'an older prompt', timestamp: '2026-08-27T18:20:00.000Z' },
    ],
    sourceTailMessages: [
      { role: 'user', text: prompt, timestamp: '2026-08-27T18:24:09.859Z' },
    ],
    submitted: prompt,
    minTimestampMs: submittedAt,
    timestampToleranceMs: 120000,
  });

  assert.equal(evidence.matched, true);
  assert.equal(evidence.evidenceSource, 'transcript-tail');
  assert.equal(evidence.timestampMs, Date.parse('2026-08-27T18:24:09.859Z'));
});

// ---------------------------------------------------------------------------
// Claude Code queued-message frame: the
// queued prompt paints ABOVE the spinner, not below it. Rows top to
// bottom: transcript output, the queued `> <text>` row, the
// "  ctrl+enter to send now" hint, the spinner, a tip line, the
// "❯ Press up to edit queued messages" composer, a rule row, and the footer.
// The echoed-search window (below the last progress row) never includes the
// queued block, so the frame used to classify 'absent'. When either
// queued-message marker is on screen, the search must widen to the whole
// screen.
// ---------------------------------------------------------------------------
const QUEUED_FRAME_SPINNER = '+ Compacting conversation… (42s · ↓ 2.9k tokens)';
const QUEUED_FRAME_SPINNER_NORMAL = '✻ Cranking… (12s · ↓ 1.2k tokens · esc to interrupt)';
const QUEUED_FRAME_FOOTER = '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← for agents';

function claudeQueuedFrameRows(spinnerRow, submittedText) {
  return [
    { text: '● Background shell command didn\'t finish before the previous session ended' },
    { text: '> /compact' },
    { text: `> ${submittedText}` },
    { text: '  ctrl+enter to send now' },
    { text: spinnerRow },
    { text: '  └ Tip: Try setting environment variable COLORTERM=truecolor for richer colors' },
    { text: '❯ Press up to edit queued messages' },
    { text: '─'.repeat(80) },
    { text: QUEUED_FRAME_FOOTER },
  ];
}

test('Claude queued frame (compaction spinner): queued text above the spinner is echoed', () => {
  const prompt = 'run the test suite and fix any failures';
  const state = observer.terminalSubmittedPromptState(
    claudeQueuedFrameRows(QUEUED_FRAME_SPINNER, prompt),
    prompt,
  );

  assert.equal(state, 'echoed');
});

test('Claude queued frame (normal busy spinner): queued text above the spinner is echoed', () => {
  const prompt = 'run the test suite and fix any failures';
  const state = observer.terminalSubmittedPromptState(
    claudeQueuedFrameRows(QUEUED_FRAME_SPINNER_NORMAL, prompt),
    prompt,
  );

  assert.equal(state, 'echoed');
});

test('Claude queued frame with a different submitted text stays absent', () => {
  const state = observer.terminalSubmittedPromptState(
    claudeQueuedFrameRows(QUEUED_FRAME_SPINNER, 'run the test suite and fix any failures'),
    'rewrite the README',
  );

  assert.equal(state, 'absent');
});

test('queued frame with the text sitting on the ❯ composer row and no queued markers is still composer', () => {
  const prompt = 'run the test suite and fix any failures';
  const state = observer.terminalSubmittedPromptState([
    { text: '✻ Cranking… (12s · ↓ 1.2k tokens · esc to interrupt)' },
    { text: `❯ ${prompt}` },
    { text: '─'.repeat(80) },
    { text: QUEUED_FRAME_FOOTER },
  ], prompt);

  assert.equal(state, 'composer');
});

test('queued frame with the queued block wrapped across two rows above the spinner is echoed', () => {
  const prompt = 'run the test suite and fix any failures';
  const state = observer.terminalSubmittedPromptState([
    { text: '● Background shell command didn\'t finish before the previous session ended' },
    { text: '> run the test suite and fix any' },
    { text: 'failures', wrapped: true },
    { text: '  ctrl+enter to send now' },
    { text: QUEUED_FRAME_SPINNER },
    { text: '❯ Press up to edit queued messages' },
  ], prompt);

  assert.equal(state, 'echoed');
});

test('unconfirmed submission copy names the originating web prompt instead of a phone reply', () => {
  assert.equal(typeof observer.unconfirmedSubmissionResult, 'function');
  assert.deepEqual(observer.unconfirmedSubmissionResult({
    promptStillVisible: false,
    submissionLabel: 'prompt',
  }), {
    reason: 'no_acceptance_signal',
    message: 'CTM could not confirm that the agent accepted this prompt.',
  });
});

// The phone appends
// attachments as `[Image #N: "<path>"]` while a desktop transcript renders the compact label
// `[Image #N]`. normalizeSubmissionText rewrites the COMPLETE token on BOTH sides, so the durable
// matcher sees one form; a dangling fragment (a preview cut mid-token) is deliberately left alone.
// The rewrite drops the NUMBER too: CTM pastes an image in place as a provider path, and the agent's
// own transcript labels that user turn with its own SESSION-accumulated index, so `[Image #1]` and
// `[Image #8]` name the same picture and must compare equal. The TYPE stays, so an image never
// equals a file.
test('a complete attachment token matches its compact transcript label, at any index (both sides)', () => {
  assert.equal(observer.submissionTextMatches('… x [Image #1]', '… x [Image #1: "/p/a.png"]'), true);
  assert.equal(observer.submissionTextMatches('… x [Image #1: "/p/a.png"]', '… x [Image #1]'), true);
  assert.equal(observer.submissionTextMatches('… x [Image #8]', '… x [Image #1: "/p/a.png"]'), true);
  assert.equal(observer.submissionTextMatches('… x [Image]', '… x [Image #1: "/p/a.png"]'), true);
  assert.equal(observer.submissionTextMatches('… x [File #2]', "… x [File #2: '/p/a.txt']"), true);
  // An image token never compares equal to a file token: only the number is dropped.
  assert.equal(observer.submissionTextMatches('… x [File #1]', '… x [Image #1: "/p/a.png"]'), false);
  assert.equal(observer.normalizeSubmissionText('look [Image #1: "/p/a.png"] done'), 'look [Image] done');
  assert.equal(observer.normalizeSubmissionText('look [Image #8] done'), 'look [Image] done');
  assert.equal(observer.normalizeSubmissionText("look [File #3: '/p/b.png'] done"), 'look [File] done');
  // A dangling token (no closing bracket) is not a token: it stays verbatim.
  assert.equal(observer.normalizeSubmissionText('look [Image #1: "/tmp/a'), 'look [Image #1: "/tmp/a');
});
