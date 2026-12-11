'use strict';

// ClassifyPtyChunk is pure and pinned by fixtures. It reuses the provider
// detectors and ptyRuntimeActivityDecision; it never re-implements them.

const assert = require('node:assert/strict');
const test = require('node:test');

const { classifyPtyChunk } = require('../lib/terminal-activity-evidence');
const { getStateDetector } = require('../workers/state-detectors');
const { EVIDENCE } = require('../lib/session-status-ledger');

const claude = getStateDetector('claude-code');
const codex = getStateDetector('codex');
const FOOTER = '  ▶▶ auto mode on (shift+tab to cycle) · ← for agents';
const CRUNCHED = '✻ Crunched for 6m 5s · done 2:29 PM';

// The final frame: summary line, empty composer, footer (cursor-addressed repaint).
const FINAL_FRAME = `\x1b[2J\x1b[H${CRUNCHED}\r\n\r\n────────────────\r\n❯ \r\n────────────────\r\n${FOOTER}\r\n`;
const CRUNCHED_ONLY = `\x1b[2J\x1b[H${CRUNCHED}\r\n`;
const LIVE_SPINNER = '\x1b[2A\x1b[J✻ Thinking… (18s · ↓ 1.2k tokens)\r\n';
const BARE_COMPOSER = `\x1b[2J\x1b[H────────────────\r\n❯ \r\n────────────────\r\n${FOOTER}\r\n`;
const IDLE_FINAL_RENDER = `${'transcript line of ordinary words here\r\n'.repeat(75)}`; // ~3000 chars

const classify = (chunk, extra = {}, detector = claude) => classifyPtyChunk({ detector, chunk, ...extra });

test('Crunched-for final frame with composer: close candidate only when not viewer-provoked', () => {
  assert.equal(classify(FINAL_FRAME, { viewerProvoked: true }).kind, EVIDENCE.VIEWER_OUTPUT);
  assert.equal(classify(FINAL_FRAME).kind, EVIDENCE.AGENT_READY_COMPOSER);
});

// The passive-summary rule is shape-based (glyph + `<word> for <N><s|m|h>`), so the completion summary alone
// is no longer agent output whatever the provenance (was: agent:output when not viewer-provoked).
test('Crunched-for summary line alone is passive: viewer output whether or not it is viewer-provoked', () => {
  assert.deepEqual(classify(CRUNCHED_ONLY, { viewerProvoked: true }), { kind: EVIDENCE.VIEWER_OUTPUT, agentOutput: false });
  assert.deepEqual(classify(CRUNCHED_ONLY), { kind: EVIDENCE.VIEWER_OUTPUT, agentOutput: false });
});

test('live spinner line is AGENT_BUSY_LINE regardless of provenance', () => {
  for (const extra of [{}, { viewerProvoked: true }, { mouseProvoked: true }, { inputEchoSuppressed: true }]) {
    assert.deepEqual(classify(LIVE_SPINNER, extra), { kind: EVIDENCE.AGENT_BUSY_LINE, agentOutput: true });
  }
});

test('bare composer + idle footer is READY_COMPOSER only when not viewer-provoked', () => {
  assert.equal(classify(BARE_COMPOSER).kind, EVIDENCE.AGENT_READY_COMPOSER);
  assert.equal(classify(BARE_COMPOSER, { viewerProvoked: true }).kind, EVIDENCE.VIEWER_OUTPUT);
});

test('3000-char idle-final-render replay is viewer output (ui-refresh suppressed)', () => {
  assert.ok(IDLE_FINAL_RENDER.length >= 2900);
  assert.equal(classify(IDLE_FINAL_RENDER, { uiRefreshSuppressed: true }).kind, EVIDENCE.VIEWER_OUTPUT);
  assert.equal(classify(IDLE_FINAL_RENDER, { viewerProvoked: true }).kind, EVIDENCE.VIEWER_OUTPUT);
});

test('a suppressed ui-refresh repaint of a spinner is not agent busy evidence', () => {
  assert.equal(classify(LIVE_SPINNER, { uiRefreshSuppressed: true }).kind, EVIDENCE.VIEWER_OUTPUT);
});

test('input echo and mouse-provoked words never become agent output', () => {
  assert.equal(classify('hello world typed by user\r\n', { inputEchoSuppressed: true }).kind, EVIDENCE.VIEWER_OUTPUT);
  assert.equal(classify('some words after wheel report\r\n', { mouseProvoked: true }).kind, EVIDENCE.VIEWER_OUTPUT);
});

test('plain agent words are agent:output (renews a lease, never opens)', () => {
  assert.deepEqual(classify('I will now edit server.js to fix the bug\r\n'), { kind: 'agent:output', agentOutput: true });
});

test('empty and whitespace-only chunks are ignored', () => {
  assert.equal(classify('').kind, null);
  assert.equal(classify('\x1b[?25l\x1b[0m  \r\n').kind, null);
});

test('codex resume repaint containing a historical Working line is NOT busy evidence', () => {
  const repaint = '\x1b[2J\x1b[H• Working (12s • esc to interrupt)\r\n› earlier prompt\r\n  gpt-5 · 100% left\r\n';
  assert.notEqual(classify(repaint, {}, codex).kind, EVIDENCE.AGENT_BUSY_LINE);
  assert.equal(classify(repaint, { viewerProvoked: true }, codex).kind, EVIDENCE.VIEWER_OUTPUT);
});

test('shell / missing detector: no detector-based kinds, only words or viewer', () => {
  assert.equal(classifyPtyChunk({ detector: null, chunk: LIVE_SPINNER }).kind, 'agent:output');
  assert.equal(classifyPtyChunk({ detector: null, chunk: LIVE_SPINNER, viewerProvoked: true }).kind, EVIDENCE.VIEWER_OUTPUT);
  assert.equal(classifyPtyChunk({ detector: {}, chunk: 'ls -la output\r\n' }).kind, 'agent:output');
});

test('counter-examples that must not read as busy or ready evidence', () => {
  const notBusy = [
    '⏺ Bash(npm test …)\r\n',
    '\x1b[2J\x1b[H⏺ Bash(npm test …)\r\n',
    '✻ Worked for 3m 2s\r\n',
    '> quoted line in a markdown reply\r\n',
    'The build is running slowly today\r\n',
  ];
  for (const chunk of notBusy) {
    assert.notEqual(classify(chunk).kind, EVIDENCE.AGENT_BUSY_LINE, JSON.stringify(chunk));
  }
});

test('classifier is pure: same input, same output, no mutation of inputs', () => {
  const args = { detector: claude, chunk: FINAL_FRAME, viewerProvoked: false };
  const snap = JSON.stringify({ chunk: args.chunk, v: args.viewerProvoked });
  const a = classifyPtyChunk(args);
  const b = classifyPtyChunk(args);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify({ chunk: args.chunk, v: args.viewerProvoked }), snap);
});

test('fuzz: 50 000 random ANSI chunks never throw and only busy shapes yield AGENT_BUSY_LINE', () => {
  let seed = 0x2f6e2b1;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const pieces = ['\x1b[2J', '\x1b[H', '\x1b[3A', '\x1b[K', '\x1b[?2026h', '\r\n', 'abc', 'Working', '❯ ', '✻ ',
    '⏺ ', ' · ', 'tokens', '1.2k', '(3s', '…', '▶▶ auto mode on (shift+tab to cycle)', 'hello world', '\x07', '\x1b[38;2;1;2;3m'];
  for (let i = 0; i < 50000; i += 1) {
    let chunk = '';
    const n = 1 + Math.floor(rnd() * 8);
    for (let j = 0; j < n; j += 1) chunk += pieces[Math.floor(rnd() * pieces.length)];
    const detector = rnd() < 0.5 ? claude : codex;
    const flags = { viewerProvoked: rnd() < 0.3, uiRefreshSuppressed: rnd() < 0.2, mouseProvoked: rnd() < 0.1 };
    const out = classifyPtyChunk({ detector, chunk, ...flags });
    if (out.kind === EVIDENCE.AGENT_BUSY_LINE) {
      assert.equal(detector.isBusyStatusChunk(chunk), true, JSON.stringify(chunk));
    }
  }
});

// ---- detector regex burn-down fixtures (anchor or delete), one per action ----
const fs = require('node:fs');
const path = require('node:path');
// Shard moved checkIdleNotify + its four private helpers VERBATIM out of server.js into
// lib/idle-notify.js, where they read server.js bindings as `_deps.<name>`; readServer appends
// the module with that seam prefix stripped so the two source
// anchors below still resolve against the moved body. Every assertion is unchanged.
const readServer = () => require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'idle-notify.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '');
const cursorDetector = getStateDetector('cursor');
const opencodeDetector = getStateDetector('opencode');

test('D: `✻ Crunched for 6m 5s · done 2:29 PM` is passive whatever the verb (glyph + <word> for <N><s|m|h>)', () => {
  for (const line of [CRUNCHED, '✻ Worked for 12s', '✻ Sautéed for 2m', '* Baked for 1h 3m', '• Cooked for 45s']) {
    const chunk = `\x1b[?2026h\x1b[3;1H\x1b[K${line}\x1b[5;1H\x1b[K❯ \x1b[7;1H\x1b[K${FOOTER}`;
    assert.equal(claude.isActiveChunk(chunk), false, line);
    assert.equal(claude.isStatusOnlyChunk(chunk), true, line);
    assert.equal(claude.detectActivelyGenerating(chunk), false, line);
    assert.equal(classify(chunk, { viewerProvoked: true }).kind, EVIDENCE.VIEWER_OUTPUT, line);
    assert.notEqual(classify(chunk).kind, 'agent:output', `${line}: a completion summary never renews a lease`);
  }
  // Shape, not a verb list: a real activity line that merely mentions "for" is still activity.
  assert.equal(claude.isActiveChunk('\x1b[3;1H\x1b[KAnalyzing the results for 6 files now'), true);
});

test('D: `⏺ Bash(npm test …)` is a tool-call bullet, never a generating spinner (ellipsis alone is not evidence)', () => {
  for (const line of ['⏺ Bash(npm test …)', '⏺ Read(src/server.js …)', '● Update(lib/x.js…)']) {
    assert.equal(claude.detectActivelyGenerating(`${line}\n❯ \n? for shortcuts`), false, line);
    assert.equal(claude.detectActivelyGenerating(line), false, line);
  }
  // Positive controls keep their evidence: elapsed-time / token group with a glyph.
  assert.equal(claude.detectActivelyGenerating('✻ Cerebrating… (37s · ↓ 2.2k tokens)'), true);
  assert.equal(claude.detectActivelyGenerating('✳ Pondering… (3s)'), true);
  // Line 19: the glyph is required — a glyph-less "Thinking… (3s)" line is prose/scrollback, not the status line.
  assert.equal(claude.detectActivelyGenerating('Thinking… (3s)'), false);
  assert.equal(claude.detectActivelyGenerating('✻ Thinking… (3s)'), true);
});

test('D: the codex numbered-list veto is line-anchored: prose "1. Yes" does not veto finished, a real menu row does', () => {
  const composer = '\n› Find and fix a bug\n  gpt-5.5 xhigh · ~/ws/project\n';
  assert.equal(codex.detectTurnFinished(`The options are 1. Yes or 2. No, whichever you prefer.${composer}`), true,
    'inline prose numbering must not veto a finished composer');
  assert.equal(codex.detectTurnFinished(`Would you say 1. Yes, proceed?${composer}`), true);
  assert.equal(codex.detectTurnFinished(`› 1. Yes, proceed (y)\n  2. Yes, and don't ask again (p)\n  3. No (esc)${composer}`), false,
    'a numbered Yes row at a line start is a live widget');
  assert.equal(codex.detectTurnFinished(`  1. Yes, proceed${composer}`), false);
  assert.equal(codex.detectTurnFinished(`Press enter to confirm or esc to cancel${composer}`), false, 'the confirm footer still vetoes');
});

test('D: codex idle-redraw shape is judged per line (a prompt glyph in one row + a model word in prose is not a composer)', () => {
  const prose = '\x1b[?2026h\x1b[1;1H\x1b[K› Run the tests\x1b[2;1H\x1b[Kgpt-5.5 is the model we picked\x1b[3;1H\x1b[Ksee ~/notes for the rest';
  assert.equal(codex.isCodexIdlePromptRedraw(prose), false);
  const real = '\x1b[?2026h\x1b[43;1H\x1b[1m›\x1b[43;3H\x1b[22m\x1b[2mRun /review\x1b[45;1H  gpt-5.5 xhigh · ~/ws/project';
  assert.equal(codex.isCodexIdlePromptRedraw(real), true);
});

test('D: the codex 3-letter fragment matcher is deleted; the busy line is the channel', () => {
  assert.equal(codex.hasCodexBusyStatusFragment, undefined);
  assert.equal(codex.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[Kking'), false);
  assert.equal(codex.isActiveChunk('\x1b[23;2H\x1b[0m\x1b[49m\x1b[KWorking (6m16s • esc to interrupt)'), true);
});

test('D: claude background-agent patterns are anchored to a line start (prose mentioning the phrase is not evidence)', () => {
  assert.equal(claude.detectBackgroundAgentsActive('I will be waiting for 2 background agents to finish before I continue.'), null);
  assert.equal(claude.detectBackgroundAgentsActive('The plan has 4 tasks (2 done, 1 in progress, 1 open) which we track.'), null);
  assert.deepEqual({ ...claude.detectBackgroundAgentsActive('* Waiting for 2 background agents to finish') }, { count: 2 });
  assert.deepEqual({ ...claude.detectBackgroundAgentsActive('  ✻ Waiting for 1 background agent to finish') }, { count: 1 });
  assert.deepEqual({ ...claude.detectBackgroundAgentsActive('4 tasks (2 done, 1 in progress, 1 open)') }, { count: 1 });
});

test('D: cursor/opencode `input` needs the provider footer within the last 3 lines (a `>` quote line is not a prompt)', () => {
  const quote = ['some agent prose', '> quoted line from the transcript', 'more prose after the quote', 'and more'].join('\n');
  assert.equal(cursorDetector.detectWaitingInput(quote), null);
  assert.equal(opencodeDetector.detectWaitingInput(quote), null);
  assert.deepEqual({ ...cursorDetector.detectWaitingInput('> \ncomposer-2.5 · ~/ws/project') }, { reason: 'input' });
  assert.deepEqual({ ...opencodeDetector.detectWaitingInput('> \ngpt-5.5 xhigh · ~/ws/project') }, { reason: 'input' });
});

test('D: when the viewport read fails the idle-settle records nothing and diagnoses viewport-read-failed (no historical fallback)', () => {
  const server = readServer();
  assert.doesNotMatch(server, /viewportText \|\| st\.buf\.slice\(-3000\)/);
  const from = server.indexOf('const viewportRead = await _getHeadlessViewportRead(sessionId);');
  assert.ok(from > 0, 'the idle-settle reads the viewport with the ok/reason variant');
  const window = server.slice(from, from + 1100);
  // Follow-ups: one re-arm 1 s later, then the same record-nothing-and-diagnose outcome.
  assert.match(window, /if \(!viewportRead\.ok\) \{\s*(?:\/\/[^\n]*\n\s*)?if \(!st\.readRetried\) \{ st\.readRetried = true; armIdlePromptTimer\(1000\); return; \}\s*st\.readRetried = false;\s*recordSessionDiagnostic\(sessionId, 'viewport-read-failed'/);
  assert.match(window, /return;\s*\}\s*st\.readRetried = false;\s*const waitingSource = viewportRead\.text;/);
});

test('D: the three "esc to interrupt is decisive" comments state the V2 rule', () => {
  const server = readServer();
  const detector = fs.readFileSync(path.join(__dirname, '..', 'workers', 'state-detectors', 'claude-code.js'), 'utf8');
  assert.doesNotMatch(detector, /is decisive evidence the\s*\n\/\/ agent is actively working/);
  assert.match(detector, /The V2 rule \(default; CTM_CLAUDE_READY_DETECTOR_V2 !== '0'\): "esc to interrupt" is NOT consulted/);
  assert.doesNotMatch(server, /Decisive "agent is actively generating" gate/);
  assert.doesNotMatch(server, /decisive generation evidence even when the PTY goes/);
  assert.equal((server.match(/Claude V2 rule/g) || []).length >= 2, true);
});
