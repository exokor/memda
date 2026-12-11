'use strict';

// @test-inputs: ../lib/resume-summary-mode.js ../lib/terminal-choice.js ../lib/resume-viewport-classifier.js ../server.js

// WHO answers Claude Code's "Resume this session" menu.
//
// The auto-answer entry point (`_maybeAutoAnswerResumePrompt`), its snapshot re-validation and its
// keystroke planner are the REAL production functions, vm-extracted from the composed server program
// and run with the REAL viewport classifier and the REAL terminal-choice planner. PTY writes are
// RECORDED, never emitted:
//
//   A program LANE lead with the owner setting unset answers `summary` on its own — no card
//   A delegated WORKER likewise answers `summary`
//   An INTERACTIVE session with the setting unset is untouched: no keystroke is committed
//   The owner setting still wins: `full` on a lane drives the full-session option
//   The hook-consent menu is never answered, whatever the setting or the session class
//
// The provider frame is synthetic (the two-option resume menu); every fence under test is production
// code. Ids and titles are synthetic.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const vm = require('node:vm');

const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');

const { classifyResumeViewport } = require('../lib/resume-viewport-classifier');
const terminalChoice = require('../lib/terminal-choice');
const resumeSummaryMode = require('../lib/resume-summary-mode');

const SERVER_PATH = path.resolve(__dirname, '..', 'server.js');
const SERVER = readLogicalSource(SERVER_PATH);

// Claude Code's "Resume this session" menu, both highlights. Option 1 is pre-selected (the frame the
// PTY actually draws on arrival); option 2 is where an arrow lands.
const SUMMARY_FRAME = [
  'Resume this session',
  '',
  '❯ 1. Resume from summary (instant, recommended)',
  '  2. Resume full session as-is',
  '',
  'enter to confirm · esc to cancel',
].join('\n');

const FULL_FRAME = [
  'Resume this session',
  '',
  '  1. Resume from summary (instant, recommended)',
  '❯ 2. Resume full session as-is',
  '',
  'enter to confirm · esc to cancel',
].join('\n');

const SUMMARY_FINGERPRINT = classifyResumeViewport({ providerId: 'claude', viewportText: SUMMARY_FRAME }).prompt.fingerprint;

const HOOK_FRAME = [
  'Hooks need review',
  '1 hook is new or changed.',
  '',
  '  1. Review hooks',
  '❯ 2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
].join('\n');

/**
 * Load the REAL auto-answer chain into a vm. `setting` is the owner's `ui_resume_summary_default`
 * (undefined == never written == 'ask'); `laneIds`/`workerIds` decide which sessions are unattended.
 * PTY writes and diagnostics are recorded.
 */
function loadAutoAnswer(options = {}) {
  const writes = [];
  const diagnostics = [];
  let viewport = options.viewport === undefined ? SUMMARY_FRAME : options.viewport;
  const afterText = options.afterText === undefined ? viewport : options.afterText;
  const sessions = options.sessions || new Map();
  const laneIds = options.laneIds || new Set();
  const ctx = {
    sessions,
    RESUME_PHASE: { SPAWNING: 'spawning', LOADING: 'loading', STREAMING: 'streaming', AWAITING_USER: 'awaiting_user', READY: 'ready' },
    RESUME_PROMPT_FIRST_ENABLED: options.promptFirstEnabled !== false,
    CODEX_RESUME_CWD_GUARD_ENABLED: options.cwdGuardEnabled !== false,
    classifyResumeViewport,
    terminalChoice,
    resumeSummaryMode,
    dbModule: { getSetting: () => options.setting },
    isWorkerSessionObj: (session) => !!(session && session.__workerRole === true),
    isProgramLaneSessionFor: (id) => laneIds.has(String(id)),
    releaseResumeAutoAnswerAttempt() {},
    _resumeLifecycleCoordinator: { promptAnswered: () => ({ ok: true }), serialize: () => ({}) },
    console,
    _isLiveTerminalSession: (session) => !!session && !!session.ptyProcess,
    _getHeadlessViewportRead: async () => ({ ok: true, text: viewport }),
    _getHeadlessText: async () => afterText,
    _writeLifecyclePty: (session, frame, tag) => { writes.push({ id: session.id, frame, tag }); return { posted: true }; },
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    // The arrow planner spaces nav frames off `SELECT_CHOICE_FRAME_GAP_MS`; pin the gap to zero but
    // still give the sandbox the timer globals the production code calls.
    setTimeout,
    clearTimeout,
    SELECT_CHOICE_FRAME_GAP_MS: 0,
    _waitForTerminalRenderSettle: async () => {},
  };
  const context = vm.createContext(ctx);
  const names = [
    '_resumeSummaryDefaultMode', '_isUnattendedResumeSession', '_resumeSummaryModeFor',
    '_resumeAutoAnswerPromptSnapshot', '_autoAnswerResumeChoice', '_maybeAutoAnswerResumePrompt',
  ];
  const text = names
    .map((name) => extractFunctionSource(SERVER, name, { kind: 'function', sourcePath: SERVER_PATH }).text)
    .join('\n');
  vm.runInContext(`${text}\nthis._maybeAutoAnswer = _maybeAutoAnswerResumePrompt;`, context);
  return {
    writes,
    diagnostics,
    maybe: (session, resume) => context._maybeAutoAnswer(session, resume),
  };
}

/** A session carrying the resume-summary prompt CTM classified, in the shape the lifecycle uses. */
function summarySession({ id = 'sess-synth-0001', kind = 'choice', fingerprint = SUMMARY_FINGERPRINT, extra = {} } = {}) {
  return Object.assign({
    id,
    cwd: '/repo/synth',
    _providerId: 'claude',
    _launchPlanGeneration: 7,
    ptyProcess: { write() {} },
    _resumeAttemptState: {
      phase: 'awaiting_user',
      generation: 7,
      prompt: { kind, fingerprint, safeAutoAnswer: '' },
    },
  }, extra);
}

test('a program lane lead with the owner setting unset answers summary on its own', async () => {
  const session = summarySession();
  const harness = loadAutoAnswer({
    setting: undefined,
    laneIds: new Set([session.id]),
    sessions: new Map([[session.id, session]]),
  });

  assert.equal(await harness.maybe(session, session._resumeAttemptState), true);
  assert.deepEqual(harness.writes, [{ id: session.id, frame: '\r', tag: 'resume-auto-answer-commit' }],
    'exactly one commit keystroke, on the pre-highlighted summary row');
  const start = harness.diagnostics.find(([, name]) => name === 'resume-summary-auto-answer-start');
  assert.equal(start?.[2]?.mode, 'summary');
});

test('a delegated worker with the owner setting unset answers summary on its own', async () => {
  const session = summarySession({ id: 'sess-worker-0001', extra: { __workerRole: true } });
  const harness = loadAutoAnswer({ setting: undefined, sessions: new Map([[session.id, session]]) });

  assert.equal(await harness.maybe(session, session._resumeAttemptState), true);
  assert.deepEqual(harness.writes, [{ id: session.id, frame: '\r', tag: 'resume-auto-answer-commit' }]);
  assert.equal(harness.diagnostics.find(([, name]) => name === 'resume-summary-auto-answer-start')?.[2]?.mode, 'summary');
});

test('an interactive session with the setting unset is never auto-answered', async () => {
  const session = summarySession({ id: 'sess-plain-0001' });
  const harness = loadAutoAnswer({ setting: undefined, sessions: new Map([[session.id, session]]) });

  assert.equal(await harness.maybe(session, session._resumeAttemptState), null,
    'the reconcile/auto-answer entry point declines, so the normal choice card is raised for the human');
  assert.deepEqual(harness.writes, [], 'no keystroke reaches the PTY for an interactive session');
  assert.equal(harness.diagnostics.some(([, name]) => name === 'resume-summary-auto-answer-start'), false);
});

test('the owner setting still wins — full on a lane drives the full-session option', async () => {
  const session = summarySession({ id: 'sess-lane-full-0001' });
  const harness = loadAutoAnswer({
    setting: 'full',
    laneIds: new Set([session.id]),
    viewport: SUMMARY_FRAME,
    afterText: FULL_FRAME,
    sessions: new Map([[session.id, session]]),
  });

  assert.equal(await harness.maybe(session, session._resumeAttemptState), true);
  assert.deepEqual(harness.writes.map((w) => w.frame), ['\u001b[B', '\r'],
    'one arrow down to the full-session row, then Enter');
  const start = harness.diagnostics.find(([, name]) => name === 'resume-summary-auto-answer-start');
  assert.equal(start?.[2]?.mode, 'full');
  assert.equal(start?.[2]?.value, '2');
});

test('the owner setting wins for an interactive session too (summary is answered)', async () => {
  const session = summarySession({ id: 'sess-plain-summary-0001' });
  const harness = loadAutoAnswer({ setting: 'summary', sessions: new Map([[session.id, session]]) });
  assert.equal(await harness.maybe(session, session._resumeAttemptState), true);
  assert.deepEqual(harness.writes, [{ id: session.id, frame: '\r', tag: 'resume-auto-answer-commit' }]);
});

test('a hook-consent menu on a lane is never answered, whatever the setting', async () => {
  for (const setting of ['summary', 'full', undefined]) {
    const session = summarySession({ id: 'sess-lane-hook-0001', kind: 'hook-trust' });
    const harness = loadAutoAnswer({
      setting,
      laneIds: new Set([session.id]),
      viewport: HOOK_FRAME,
      sessions: new Map([[session.id, session]]),
    });
    for (let observation = 0; observation < 3; observation += 1) {
      assert.equal(await harness.maybe(session, session._resumeAttemptState), null,
        `setting=${setting}: a hook-trust prompt is refused by KIND before any read`);
    }
    assert.deepEqual(harness.writes, [], `setting=${setting}: zero PTY bytes for a consent menu`);
    assert.equal(harness.diagnostics.length, 0, `setting=${setting}: no auto-answer diagnostic is recorded`);
  }
});

test('the mode is re-validated against the LIVE frame: a lane whose prompt was replaced is not answered', async () => {
  const session = summarySession({ id: 'sess-lane-stale-0001' });
  const harness = loadAutoAnswer({
    setting: undefined,
    laneIds: new Set([session.id]),
    sessions: new Map([[session.id, session]]),
  });
  // The session's recorded fingerprint no longer matches the classified frame (the menu was replaced
  // between the lifecycle event and this read), so the snapshot refuses before any keystroke.
  session._resumeAttemptState.prompt.fingerprint = 'replaced-fingerprint';
  assert.equal(await harness.maybe(session, session._resumeAttemptState), false);
  assert.deepEqual(harness.writes, []);
});

test('a repeated observation of one answered prompt never writes twice', async () => {
  const session = summarySession({ id: 'sess-lane-once-0001' });
  const harness = loadAutoAnswer({
    setting: undefined,
    laneIds: new Set([session.id]),
    sessions: new Map([[session.id, session]]),
  });
  assert.equal(await harness.maybe(session, session._resumeAttemptState), true);
  await harness.maybe(session, session._resumeAttemptState);
  assert.equal(harness.writes.length, 1, 'one prompt, one keystroke');
});
