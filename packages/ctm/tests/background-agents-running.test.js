'use strict';
// A Claude Code session whose main turn ends with a background Task agent still running
// ("Waiting for N background agents to finish" + a ticking agents panel) must read
// Running, not Idle/Needs You. Two independent defects:
//   defect 1 — the composer's queued text ("› run the example tunnel login now") false-triggers the
//        selection-cursor 'choice' verdict in detectWaitingInput.
//   defect 2 — zero "running" evidence is captured while background agents run.
//
// vm-realm objects fail deepStrictEqual — every assertion below is field-by-field via
// assert.strictEqual, per the sliceFn+vm pattern established in
// standup-generating-over-waiting.test.js / codex-spinner-tick-running.test.js. Several cases
// below assert the ledger instead of the deleted legacy spine.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const claudeDetector = require('../workers/state-detectors/claude-code.js');
const codexDetector = require('../workers/state-detectors/codex.js');
const { evaluateWaitState } = require('../lib/wait-state');

// checkIdleNotify (the ONE _markBackgroundAgentsEvidence viewport call site) and its four private
// helpers live VERBATIM in lib/idle-notify.js, where they read server.js bindings as
// `_deps.<name>`; append the module with that seam prefix stripped (the same convention as the
// other extracted seams) so the call-site count and guard pin below still resolve. Every
// assertion is unchanged.
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'idle-notify.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '');


function load(name, sandbox) {
  const ctx = Object.assign({ console, process: { env: {} } }, sandbox || {});
  vm.runInNewContext(extractFunctionSource(server, name, { kind: 'function' }).text + `\nthis._fn = ${name};`, ctx);
  return ctx._fn;
}

// ---------------------------------------------------------------------------
// detectWaitingInput false-positive fix + no-regression
// ---------------------------------------------------------------------------

test('queued composer text ("run the example tunnel login now") + agents panel + footer ⇒ null, not choice', () => {
  const frame = [
    '⏵⏵ auto mode on (shift+tab to cycle) · ctrl+t to hide tasks · ← for agents · ↓ to manage',
    '⏺ main',
    '◯ general-purpose  Rewriting example-report.md        3m 8s · ↓ 111.6k tokens',
    '› run the example tunnel login now',
  ].join('\n');
  assert.strictEqual(claudeDetector.detectWaitingInput(frame), null);
});

test('other blocking-keyword-prefixed queued composer lines also stay null', () => {
  for (const draft of ['yes go ahead and merge', 'allow the deploy to continue', 'always run the tests first']) {
    const frame = [
      '⏺ main',
      '◯ general-purpose  Still working on it   47s · ↓ 987 tokens',
      `› ${draft}`,
    ].join('\n');
    assert.strictEqual(claudeDetector.detectWaitingInput(frame), null, draft);
  }
});

test('genuine approval (Do you want to proceed? + numbered Yes/No) is still an approval', () => {
  const frame = [
    'Do you want to proceed?',
    '❯ 1. Yes',
    '  2. No',
  ].join('\n');
  const r = claudeDetector.detectWaitingInput(frame);
  assert.ok(r);
  assert.strictEqual(r.reason, 'approval');
});

test('genuine AskUserQuestion menu (nav footer corroborates) is still a choice', () => {
  const frame = [
    'How far should this go?',
    '❯ 1. Minimal',
    '  2. Balanced',
    '  3. Thorough',
    'Enter to select · Esc to cancel',
  ].join('\n');
  const r = claudeDetector.detectWaitingInput(frame);
  assert.ok(r);
  assert.strictEqual(r.reason, 'choice');
});

test('boxed "| > Allow once |" + "enter to confirm" is still an approval', () => {
  const frame = [
    'Do you want to allow this?',
    '│ ❯ Allow once │',
    'enter to confirm',
  ].join('\n');
  const r = claudeDetector.detectWaitingInput(frame);
  assert.ok(r);
  assert.strictEqual(r.reason, 'approval');
});

// Regression guard: the shape guard must NOT hide a live approval when the
// cursor sits on a LONG numbered option — arrow-keying (or the auto-approver navigating)
// onto "❯ 2. Yes, allow all edits…" made the whole widget classify as null. Numbered
// cursor rows are structurally menu options and are exempt from the length cap.
const NAVIGATED_LONG_OPTION_APPROVAL = [
  'Do you want to make this edit to server.js?',
  '  1. Yes',
  '❯ 2. Yes, allow all edits during this session (shift+tab)',
  '  3. No, and tell Claude what to do differently (esc)',
].join('\n');

test('approval with the cursor on a LONG numbered option is still an approval (detector)', () => {
  const r = claudeDetector.detectWaitingInput(NAVIGATED_LONG_OPTION_APPROVAL);
  assert.ok(r);
  assert.strictEqual(r.reason, 'approval');
});

test('approval with the cursor on a LONG numbered option is still an approval (evaluateWaitState)', () => {
  const r = evaluateWaitState({ providerId: 'claude-code', viewportText: NAVIGATED_LONG_OPTION_APPROVAL });
  assert.strictEqual(r.kind, 'approval');
  assert.strictEqual(r.live, true);
});

test('the realistic full live frame (wait line + tasks + queued composer + panel) ⇒ kind none', () => {
  const frame = [
    '* Waiting for 1 background agent to finish',
    '4 tasks (2 done, 1 in progress, 1 open)',
    '✔ Draft the example outline',
    '✔ Collect the example service syntax',
    '▪ Rewrite example-report.md',
    '□ Review the example doc',
    '› run the example tunnel login now',
    '⏵⏵ auto mode on (shift+tab to cycle) · ctrl+t to hide tasks · ← for agents · ↓ to manage',
    '⏺ main',
    '◯ general-purpose  Rewriting example-report.md        3m 8s · ↓ 111.6k tokens',
  ].join('\n');
  const r = evaluateWaitState({ providerId: 'claude-code', viewportText: frame });
  assert.strictEqual(r.kind, 'none');
  assert.strictEqual(r.live, false);
});

// ---------------------------------------------------------------------------
// detectBackgroundAgentsActive + widened detectActivelyGenerating
// ---------------------------------------------------------------------------

test('positive — "Waiting for 1 background agent to finish" status line', () => {
  const r = claudeDetector.detectBackgroundAgentsActive('* Waiting for 1 background agent to finish');
  assert.ok(r);
  assert.strictEqual(r.count, 1);
});

test('positive — a ticking agent-panel row', () => {
  const r = claudeDetector.detectBackgroundAgentsActive(
    '◯ general-purpose  Rewriting example-report.md        3m 8s · ↓ 111.6k tokens'
  );
  assert.ok(r);
  assert.strictEqual(r.count, 1);
});

test('positive — multiple ticking agent-panel rows count each', () => {
  const r = claudeDetector.detectBackgroundAgentsActive([
    '◯ general-purpose  Rewriting docs        3m 8s · ↓ 111.6k tokens',
    '◯ explore          Grepping the repo     47s · ↓ 987 tokens',
  ].join('\n'));
  assert.ok(r);
  assert.strictEqual(r.count, 2);
});

test('positive — tasks header with live "in progress" work', () => {
  const r = claudeDetector.detectBackgroundAgentsActive('4 tasks (2 done, 1 in progress, 1 open)');
  assert.ok(r);
  assert.strictEqual(r.count, 1);
});

test('negative — idle composer frame', () => {
  assert.strictEqual(claudeDetector.detectBackgroundAgentsActive('❯ \n? for shortcuts'), null);
});

test('negative — "⏺ main" alone (no ticking tail)', () => {
  assert.strictEqual(claudeDetector.detectBackgroundAgentsActive('⏺ main'), null);
});

test('negative — agents footer alone, no panel row', () => {
  assert.strictEqual(claudeDetector.detectBackgroundAgentsActive('← for agents · ↓ to manage'), null);
});

test('negative — tasks header with zero "in progress"', () => {
  assert.strictEqual(claudeDetector.detectBackgroundAgentsActive('4 tasks (4 done, 0 in progress, 0 open)'), null);
});

test('detectActivelyGenerating is true when the background-wait line sits 13-19 lines above the bottom', () => {
  // The OLD slice(-12) window would have dropped the wait line here (it sits well
  // past 12 lines from the bottom); the widened slice(-20) still sees it.
  for (const totalLines of [14, 16, 20]) {
    const lines = ['Waiting for 1 background agent to finish'];
    while (lines.length < totalLines - 2) lines.push('output line ' + lines.length);
    lines.push('❯ ');
    lines.push('? for shortcuts');
    assert.strictEqual(lines.length, totalLines);
    assert.strictEqual(claudeDetector.detectActivelyGenerating(lines.join('\n')), true, `totalLines=${totalLines}`);
  }
});

test('still false when the background-wait line is more than 20 lines above the bottom', () => {
  const lines = ['Waiting for 1 background agent to finish'];
  for (let i = 0; i < 25; i++) lines.push('output line ' + i);
  lines.push('❯ ');
  lines.push('? for shortcuts');
  assert.strictEqual(claudeDetector.detectActivelyGenerating(lines.join('\n')), false);
});

// ---------------------------------------------------------------------------
// _markBackgroundAgentsEvidence + _backgroundAgentsActive
// ---------------------------------------------------------------------------

function loadMark(sandboxOverrides) {
  return load('_markBackgroundAgentsEvidence', Object.assign({
    CTM_BACKGROUND_AGENTS_RUNNING: true,
    _recordStatusEvidence: () => null, // ledger recording is covered by session-status tests
    STATUS_EVIDENCE: { AGENT_BACKGROUND_WORK: 'agent:background' },
    // Real signature is (session, data); the session arg is only used for provider
    // resolution, which this mock skips — keep the arity, underscore the unused slot.
    _detectBackgroundAgentsCount: (_session, data) => {
      const result = claudeDetector.detectBackgroundAgentsActive(data);
      return Number(result && result.count) || 0;
    },
  }, sandboxOverrides));
}

test('_markBackgroundAgentsEvidence stamps _backgroundAgentsAt/_backgroundAgentsCount on a positive chunk', () => {
  const mark = loadMark();
  const s = { _providerId: 'claude-code' };
  mark(s, '* Waiting for 2 background agents to finish', 5000);
  assert.strictEqual(s._backgroundAgentsAt, 5000);
  assert.strictEqual(s._backgroundAgentsCount, 2);
});

test('_markBackgroundAgentsEvidence does not stamp on a negative chunk', () => {
  const mark = loadMark();
  const s = { _providerId: 'claude-code' };
  mark(s, '❯ \n? for shortcuts', 5000);
  assert.ok(!s._backgroundAgentsAt);
});

test('the mark runs on the VIEWPORT read only, gated on restore replay AND the UI-refresh window (source pin)', () => {
  // The mark function is a pure primitive; its ONE call site is the idle-settle viewport read
  // (a raw PTY chunk can carry replayed scrollback, so the feed sites no longer call it). Pin that call site's guard so
  // deleting either suppression (a restore-replay frame or a tab-activation repaint seeding stale panel evidence)
  // fails this test instead of silently reintroducing the false-running leak.
  assert.match(
    server,
    /if \(!_suppressCtmUiRefreshActivity\(session\) && !restoreRuntime\.restoreActivitySuppressed\(session, Date\.now\(\)\)\) \{\s*_markBackgroundAgentsEvidence\(session, waitingSource, Date\.now\(\)\);/,
  );
  const calls = server.match(/_markBackgroundAgentsEvidence\(/g) || [];
  assert.equal(calls.length, 2, 'definition + the single viewport call site');
  const response = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'response.js'), 'utf8');
  assert.doesNotMatch(response, /_markBackgroundAgentsEvidence/, 'no PTY-chunk feed site records background agents');
});

function loadActive(flagOn = true) {
  return load('_backgroundAgentsActive', {
    CTM_BACKGROUND_AGENTS_RUNNING: flagOn,
    BACKGROUND_AGENTS_HOLD_MS: 15000,
  });
}

test('_backgroundAgentsActive is fresh within the 15s hold, stale after', () => {
  const active = loadActive();
  const s = { _backgroundAgentsAt: 1000 };
  assert.strictEqual(active(s, 1000), true);
  assert.strictEqual(active(s, 1000 + 14999), true);
  assert.strictEqual(active(s, 1000 + 15000), false);
});

test('_backgroundAgentsActive with no evidence at all ⇒ false', () => {
  const active = loadActive();
  assert.strictEqual(active({}, 1000), false);
});

test('_backgroundAgentsActive flag OFF ⇒ always false', () => {
  const active = loadActive(false);
  const s = { _backgroundAgentsAt: 1000 };
  assert.strictEqual(active(s, 1000), false);
});

// ---------------------------------------------------------------------------
// The spine is the ledger verdict, so background-agents
// evidence is AGENT_BACKGROUND_WORK. It keeps a would-be-idle session running for the probable lease,
// never outranks a blocking wait, and outranks a non-blocking one.
// ---------------------------------------------------------------------------

const { SessionStatusLedger, EVIDENCE } = require('../lib/session-status-ledger');

const NOW = 1_000_000;
const LEASE = 15000; // claude-code probableLeaseMs

function closedLedger() {
  const l = new SessionStatusLedger({ sessionId: 'sid', providerId: 'claude-code', now: NOW - 60000 });
  l.record(EVIDENCE.AGENT_TURN_END, { at: NOW - 50000, source: 'hook-stop' });
  return l;
}

test('turn closed, no wait, fresh background-agents evidence ⇒ running/probable:background-agents', () => {
  const l = closedLedger();
  l.record(EVIDENCE.AGENT_BACKGROUND_WORK, { at: NOW, source: 'background-agents' });
  const v = l.verdict(NOW + 1000);
  assert.strictEqual(v.status, 'running');
  assert.strictEqual(v.reason, 'probable:background-agents');
  assert.strictEqual(v.leaseUntil, NOW + LEASE);
});

test('stale background-agents evidence ⇒ idle (the lease lapses; no hold outlives it)', () => {
  const l = closedLedger();
  l.record(EVIDENCE.AGENT_BACKGROUND_WORK, { at: NOW, source: 'background-agents' });
  const v = l.verdict(NOW + LEASE + 1);
  assert.strictEqual(v.status, 'idle');
  assert.strictEqual(v.reason, 'idle:lease-expired');
});

test('a ticking panel keeps renewing the lease, so the session stays running while agents run', () => {
  const l = closedLedger();
  for (let t = NOW; t <= NOW + 60000; t += 5000) l.record(EVIDENCE.AGENT_BACKGROUND_WORK, { at: t, source: 'background-agents' });
  assert.strictEqual(l.verdict(NOW + 62000).status, 'running');
  assert.strictEqual(l.verdict(NOW + 60000 + LEASE + 1).status, 'idle');
});

test('a BLOCKING wait (approval) still wins even with fresh background-agents evidence', () => {
  const l = closedLedger();
  l.record(EVIDENCE.AGENT_BACKGROUND_WORK, { at: NOW, source: 'background-agents' });
  l.record(EVIDENCE.AGENT_WAITING, { at: NOW + 500, source: 'approval-hook', meta: { kind: 'approval', blocking: true } });
  const v = l.verdict(NOW + 1000);
  assert.strictEqual(v.status, 'needs_you');
  assert.strictEqual(v.reason, 'waiting:approval');
});

test('a non-blocking "input" wait + fresh background-agents evidence ⇒ running (the probable turn outranks it)', () => {
  const l = closedLedger();
  l.record(EVIDENCE.AGENT_WAITING, { at: NOW - 1000, source: 'idle-prompt', meta: { kind: 'input', blocking: false } });
  l.record(EVIDENCE.AGENT_BACKGROUND_WORK, { at: NOW, source: 'background-agents' });
  const v = l.verdict(NOW + 1000);
  assert.strictEqual(v.status, 'running');
  assert.strictEqual(v.reason, 'probable:background-agents');
});

// ---------------------------------------------------------------------------
// The subagent-transcript flag is deleted; growth is AGENT_TRANSCRIPT_GROWTH{subagent}
// (the dead _observeClaudeSubagentGrowth observer was deleted)
// ---------------------------------------------------------------------------

test('the growth is ledger-typed: it can open a probable turn on a closed claude session', () => {
  const l = closedLedger();
  l.record(EVIDENCE.AGENT_TRANSCRIPT_GROWTH, { at: NOW, source: 'subagent' });
  const v = l.verdict(NOW + 1000);
  assert.strictEqual(v.status, 'running');
  assert.strictEqual(v.reason, 'probable:subagent');
});

test('the CTM_CLAUDE_SUBAGENT_ACTIVE_RUNNING flag and its polling function are gone', () => {
  assert.doesNotMatch(server, /CTM_CLAUDE_SUBAGENT_ACTIVE_RUNNING/);
  assert.doesNotMatch(server, /_claudeSubagentTranscriptActive/);
});

// ---------------------------------------------------------------------------
// codex no-regression: busy detection survives subagent activity; codex
// queued-composer text never classifies as a selection.
// ---------------------------------------------------------------------------

test('codex "Working (…)" busy status stays busy/generating regardless of subagent panel content', () => {
  const working = 'Working (10m 28s • esc to interrupt)';
  assert.strictEqual(codexDetector.detectActivelyGenerating(working), true);
  assert.strictEqual(codexDetector.textHasCodexBusyStatus(working), true);
  assert.strictEqual(codexDetector.detectWaitingInput(working), null); // busy ⇒ never "waiting"
});

test('codex queued-composer text is never classified as a live selection/prompt', () => {
  const frame = '› run the example tunnel login now\ngpt-5.5 xhigh · ~/ws/project';
  assert.strictEqual(codexDetector.detectWaitingInput(frame), null);
});


// ---------------------------------------------------------------------------
// The screen detectors step back.
// ---------------------------------------------------------------------------

const PANEL = '* Waiting for 2 background agents to finish\n';

function loadDeclaredMark(ledger, rows, calls) {
  return load('_markBackgroundAgentsEvidence', {
    CTM_BACKGROUND_AGENTS_RUNNING: true,
    BACKGROUND_PARITY_INTERVAL_MS: 10 * 60 * 1000,
    STATUS_EVIDENCE: EVIDENCE,
    _recordStatusEvidence: (session, kind, at, source) => { calls.push({ kind, source }); ledger.record(kind, { at, source }); },
    recordSessionDiagnostic: (id, kind, detail) => rows.push({ id, kind, detail }),
    _detectBackgroundAgentsCount: (_session, data) => Number(claudeDetector.detectBackgroundAgentsActive(data)?.count) || 0,
  });
}

test('a declared session with the agents panel on screen and an empty snapshot stays idle, one parity row, no screen lease', () => {
  const ledger = closedLedger();
  ledger.record(EVIDENCE.AGENT_BACKGROUND_SNAPSHOT, { at: NOW - 40000, source: 'hook', meta: { tasks: [] } });
  assert.strictEqual(ledger.backgroundDeclared, true);
  const rows = []; const calls = [];
  const mark = loadDeclaredMark(ledger, rows, calls);
  const session = { id: 'sid', _providerId: 'claude-code', _statusLedger: ledger };
  assert.strictEqual(mark(session, PANEL, NOW), false);
  assert.strictEqual(mark(session, PANEL, NOW + 5000), false, 'a second sighting inside 10 min writes no second row');
  assert.strictEqual(calls.length, 0, 'AGENT_BACKGROUND_WORK is not recorded for a declared session');
  assert.strictEqual(session._backgroundAgentsAt, undefined);
  const parity = rows.filter(r => r.kind === 'status-background-parity');
  assert.strictEqual(parity.length, 1);
  assert.strictEqual(parity[0].detail.screenCount, 2);
  assert.strictEqual(parity[0].detail.declaredTypes.length, 0);
  const v = ledger.verdict(NOW + 6000);
  assert.strictEqual(v.status, 'idle');
  assert.notStrictEqual(v.reason, 'probable:background-agents');
  // the row repeats once 10 min have passed
  mark(session, PANEL, NOW + 10 * 60 * 1000 + 1);
  assert.strictEqual(rows.filter(r => r.kind === 'status-background-parity').length, 2);
});

test('a declared subagent entry covers the screen panel: no parity row', () => {
  const ledger = closedLedger();
  ledger.record(EVIDENCE.AGENT_BACKGROUND_SNAPSHOT, { at: NOW - 40000, source: 'hook', meta: { tasks: [{ id: 'a1', type: 'subagent', status: 'running' }] } });
  const rows = []; const calls = [];
  const mark = loadDeclaredMark(ledger, rows, calls);
  mark({ id: 'sid', _providerId: 'claude-code', _statusLedger: ledger }, PANEL, NOW);
  assert.strictEqual(rows.length, 0);
  assert.strictEqual(calls.length, 0);
});

test('an undeclared session still records the screen lease', () => {
  const ledger = closedLedger();
  const rows = []; const calls = [];
  const mark = loadDeclaredMark(ledger, rows, calls);
  const session = { id: 'sid', _providerId: 'claude-code', _statusLedger: ledger };
  assert.strictEqual(mark(session, PANEL, NOW), true);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].source, 'background-agents');
  assert.strictEqual(ledger.verdict(NOW + 1000).reason, 'probable:background-agents');
  assert.strictEqual(rows.length, 0);
});

test('a Codex background-terminal sighting is a leased ledger entry; 10 s after the last sighting the verdict is idle, silently', () => {
  const ledger = new SessionStatusLedger({ sessionId: 'sid', providerId: 'codex', now: NOW - 60000 });
  ledger.record(EVIDENCE.AGENT_TURN_END, { at: NOW - 50000, source: 'hook-stop' });
  const mark = load('_markCodexBackgroundTerminalEvidence', {
    CODEX_BACKGROUND_TERMINAL_HOLD_MS: 10000,
    STATUS_EVIDENCE: EVIDENCE,
    _detectCodexBackgroundTerminalCount: (_session, data) => codexDetector.codexBackgroundTerminalCount(data) || 0,
    _recordStatusEvidence: (_session, kind, at, source, meta) => ledger.record(kind, { at, source, meta }),
  });
  const session = { id: 'sid', _providerId: 'codex' };
  mark(session, '· 2 background terminals running · /ps to view', NOW);
  let v = ledger.verdict(NOW + 1000);
  assert.strictEqual(v.status, 'running');
  assert.strictEqual(v.reason, 'background:terminal');
  assert.strictEqual(v.background.count, 2);
  mark(session, '· 3 background terminals running · /ps to view', NOW + 4000);
  v = ledger.verdict(NOW + 5000);
  assert.strictEqual(v.background.count, 3, 'a renewal updates the count');
  v = ledger.verdict(NOW + 13999);
  assert.strictEqual(v.reason, 'background:terminal');
  v = ledger.verdict(NOW + 4000 + 10000);
  assert.strictEqual(v.status, 'idle');
  assert.strictEqual(v.background, null);
  assert.strictEqual(ledger.drainDiagnostics().filter(r => r.kind === 'status-background-expired').length, 0);
  assert.strictEqual(session._backgroundTerminalAt, undefined, 'no session-side hold remains');
});

test('the Codex hold and the Codex-only wire fields are gone from server.js', () => {
  assert.doesNotMatch(server, /_codexBackgroundTerminalActive|_backgroundTerminalAt|backgroundTerminalRunning|backgroundTerminalCount/);
  assert.doesNotMatch(server, /_observeClaudeSubagentGrowth/);
});
