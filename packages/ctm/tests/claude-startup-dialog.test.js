'use strict';
// @test-inputs: ../server.js ../server/

// `detectClaudeStartupDialog` names the Claude startup screen a blocked resume stopped on, and
// that name reaches the block RECORD, the `resume-blocked-set` diagnostic and the human message —
// at both block sites, `_terminateResumeLifecycle` (server/parts/32-resume-lifecycle.js) and the
// legacy watchdog `_blockResumeAttempt` (server/parts/33-fire-resume.js) — and a non-Claude
// provider still gets null.
//
// The server parts are sliced out of the composed `server.js` and run in a vm context, the idiom the
// neighbouring resume tests use (tests/resume-lifecycle-termination.test.js,
// tests/resume-preflight-observability.test.js). The composed view strips the `S.` prefix, so a
// sliced body's dependencies arrive as the context's own identifiers; `_terminateResumeLifecycle`
// resolves the detector through `require`, which this sandbox provides as the PART FILE's require
// (same relative depth), so the test exercises the real production call.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { projectDirs } = require('../../../tools/lib-repo-layout');
const { readLogicalSource } = require('./helpers/source-slice');
const inputReadiness = require('../lib/input-readiness');
const { detectClaudeStartupDialog, claudeStartupDialogPhrase, detectCodexStartupDialog } = inputReadiness;
const { resumeBlockSetDetails } = require('../lib/resume-blocked-wire');

// The logical entry, named through the tree's own layout table rather than a literal (the tools ->
// memda-oss export moves the project directory).
const CTM_DIR = projectDirs().ctm;
const server = readLogicalSource(`${CTM_DIR}/server.js`);
// The vm context's module loader. The composed view rewrites every part-file require to be relative
// to the ENTRY, so the one id a sliced body can ask for is `./lib/input-readiness` — the production
// `require('../../../tools/lib/input-readiness')` of server/parts/32-resume-lifecycle.js. A literal map
// keeps this a static require (no dynamic site for tools/dynamic-require-lint.js to declare).
const SANDBOX_MODULES = Object.freeze({ './lib/input-readiness': inputReadiness });

function sliceFunction(name) {
  const start = server.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `could not find ${name} in the composed server source`);
  const open = server.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < server.length; index += 1) {
    if (server[index] === '{') depth += 1;
    if (server[index] === '}') {
      depth -= 1;
      if (depth === 0) return server.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

// ---------------------------------------------------------------------------------------------
// Screens. Every sample is the shape the CLI actually paints — the add_dir_trust text is
// the label the CLI draws on its folder-trust screen.
// ---------------------------------------------------------------------------------------------

const ADD_DIR_TRUST_SCREEN = [
  '   Adding a new directory: /Users/example-user/.memda/data/agent-bundles/trees/2feed57c/claude',
  '',
  "   This session hasn't worked here before. Is this a directory you created or one you trust?",
  '',
  '   ❯ 1. Yes, proceed',
  '     2. No, exit',
].join('\n');

const FOLDER_TRUST_SCREEN = [
  '   Accessing workspace:',
  '   /Users/example-user/ws/demo-repo',
  '',
  '   Do you trust the files in this folder?',
  '',
  '   ❯ 1. Yes, proceed',
].join('\n');

const AUTO_MODE_NOTICE_SCREEN = [
  "   We're changing auto mode to no longer charge for classifier requests.",
  '',
  "   This session isn't eligible because your requests go through 127.0.0.1:3460.",
].join('\n');

const AUTO_MODE_FALLBACK_SCREEN = [
  '   [WARN] auto mode fell back to billed classifier requests; no dialog surface to warn on',
].join('\n');

const LOGIN_PICKER_SCREEN = [
  '   Welcome to Claude Code',
  '',
  '   Select login method:',
  '   ❯ 1. Claude account with subscription',
  '     2. Anthropic Console API key',
].join('\n');

const NOT_LOGGED_IN_SCREEN = [
  '   Not logged in · Please run /login',
].join('\n');

// A healthy composer: the footer is the one line that must NEVER be read as a dialog, and a
// healthy composer's words ("auto mode", "trust") must not either.
const READY_COMPOSER_SCREEN = [
  '   ⏺ the add-dir trust fix is in; let me re-run the suite',
  '',
  '   ────────────────────────────────────────────────',
  '   ❯ ',
  '   ────────────────────────────────────────────────',
  '     ▶▶ auto mode on (shift+tab to cycle) · ← for agents',
].join('\n');

// ---------------------------------------------------------------------------------------------
// the detector table
// ---------------------------------------------------------------------------------------------

test('each startup screen is named, with the measured add-dir text', () => {
  assert.equal(detectClaudeStartupDialog(ADD_DIR_TRUST_SCREEN).kind, 'add_dir_trust');
  assert.equal(detectClaudeStartupDialog(FOLDER_TRUST_SCREEN).kind, 'folder_trust');
  assert.equal(detectClaudeStartupDialog(AUTO_MODE_NOTICE_SCREEN).kind, 'auto_mode_notice');
  assert.equal(detectClaudeStartupDialog(AUTO_MODE_FALLBACK_SCREEN).kind, 'auto_mode_notice');
  assert.equal(detectClaudeStartupDialog(LOGIN_PICKER_SCREEN).kind, 'login');
  assert.equal(detectClaudeStartupDialog(NOT_LOGGED_IN_SCREEN).kind, 'login');
});

test('a comma-level variant of the add-dir question still names the add-dir door', () => {
  // The 2.1.326 body wraps; the detector must not depend on where the wrap landed.
  const wrapped = 'Adding a new directory: /tmp/x\nThis session hasn\'t worked here before.\nIs this a directory you created or one\nyou trust?';
  assert.equal(detectClaudeStartupDialog(wrapped).kind, 'add_dir_trust');
});

test('a composer-only screen is null — the auto-mode footer is not a dialog', () => {
  assert.equal(detectClaudeStartupDialog(READY_COMPOSER_SCREEN).kind, null);
});

test('empty and non-string input is null, never a throw', () => {
  for (const value of ['', null, undefined, 0, {}]) {
    assert.equal(detectClaudeStartupDialog(value).kind, null, `input ${String(value)}`);
  }
});

test('every kind has a human phrase, and an unknown kind has none', () => {
  for (const kind of ['add_dir_trust', 'folder_trust', 'auto_mode_notice', 'login']) {
    assert.equal(typeof claudeStartupDialogPhrase(kind), 'string');
    assert.ok(claudeStartupDialogPhrase(kind).length > 0, kind);
  }
  assert.equal(claudeStartupDialogPhrase(''), '');
  assert.equal(claudeStartupDialogPhrase(null), '');
  assert.equal(claudeStartupDialogPhrase('not_a_kind'), '');
});

test('the Codex detector is unchanged and stays Codex-only', () => {
  // Its own contract, re-asserted here so a shared refactor can never quietly merge the two tables.
  assert.equal(detectCodexStartupDialog('Do you trust the contents of this directory?').kind, 'trust');
  assert.equal(detectCodexStartupDialog('Update now? (skip / later)').kind, 'update');
  assert.equal(detectCodexStartupDialog(READY_COMPOSER_SCREEN).kind, null);
});

// ---------------------------------------------------------------------------------------------
// resumeBlockSetDetails carries the dialog, and only when there is one
// ---------------------------------------------------------------------------------------------

test('resumeBlockSetDetails carries the dialog when the record has one', () => {
  const details = resumeBlockSetDetails('lifecycle-terminate', {
    code: 'resume_no_frame',
    deterministic: false,
    storeTurns: { human: 2 },
    resumeRung: 'restore',
    dialog: 'add_dir_trust',
  });
  assert.equal(details.dialog, 'add_dir_trust');
  assert.equal(details.code, 'resume_no_frame');
  assert.equal(details.site, 'lifecycle-terminate');
});

test('the dialog key is ABSENT (not null) when there is none — today\'s payload is unchanged', () => {
  // The exact-shape assertions in tests/resume-preflight-observability.test.js depend on this:
  // a row written before this field existed must stay byte-identical, and the census tells "no
  // dialog" (classified) from "old row" (re-classified from the screen) by its absence.
  const details = resumeBlockSetDetails('preflight', { code: 'missing_codex_rollout', deterministic: true });
  assert.deepEqual(details, {
    site: 'preflight', code: 'missing_codex_rollout', deterministic: true, storeHuman: 0, rung: '',
  });
  assert.equal('dialog' in details, false);
  assert.equal('dialog' in resumeBlockSetDetails(undefined, undefined), false);
  assert.equal('dialog' in resumeBlockSetDetails('x', { dialog: '' }), false);
  assert.equal('dialog' in resumeBlockSetDetails('x', { dialog: null }), false);
});

// ---------------------------------------------------------------------------------------------
// the lifecycle terminate (server/parts/32-resume-lifecycle.js)
// ---------------------------------------------------------------------------------------------

function loadTerminate(overrides = {}) {
  const context = {
    module: { exports: null },
    require: (id) => SANDBOX_MODULES[id],
    // the runtime binds these at module scope in server/parts/32-resume-lifecycle.js
    detectClaudeStartupDialog,
    claudeStartupDialogPhrase,
    Date,
    _resumeAttemptTracker: {
      get: () => ({ active: false, failures: 1, attempt: 1 }),
      fail: () => ({ active: false, failures: 1, attempt: 1 }),
    },
    getAgentCapabilities: () => ({ label: 'Claude Code' }),
    detectAgentType: () => 'claude',
    RESUME_VIEWPORT_READ_GUARD_ENABLED: false,
    markSessionResumeBlocked() {},
    recordSessionDiagnostic() {},
    broadcastToSession() {},
    errorSink: { report() {} },
    _killSessionProcess: () => {},
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(
    `${sliceFunction('_resumeLifecycleFailureCopy')}\n`
      + `${sliceFunction('_resumeLifecycleFailureWireCode')}\n`
      + `${sliceFunction('_terminateResumeLifecycle')}\n`
      + 'module.exports = _terminateResumeLifecycle;',
    context,
  );
  return context.module.exports;
}

function claudeSession(overrides = {}) {
  return {
    id: 'resume-add-dir',
    _launchPlanGeneration: 3,
    _resumeAgentType: 'claude',
    _resumeAttemptFailed: false,
    ptyProcess: { kill() {} },
    ...overrides,
  };
}

test('a viewport holding the add-dir dialog lands on the record, the diagnostic and the message', () => {
  const blocked = [];
  const diagnostics = [];
  const terminate = loadTerminate({
    markSessionResumeBlocked: (id, info) => { blocked.push({ id, info, record: resumeBlockSetDetails('lifecycle-terminate', info) }); return info; },
    recordSessionDiagnostic: (id, event, details) => { diagnostics.push({ id, event, details }); },
  });
  terminate(claudeSession(), {
    reason: 'quiet_before_composer',
    at: 500,
    evidence: { viewport: ADD_DIR_TRUST_SCREEN },
  });

  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].info.dialog, 'add_dir_trust', 'the block record carries the named dialog');
  // The wire code is UNCHANGED by this field.
  assert.equal(blocked[0].info.code, 'resume_no_frame');
  assert.equal(blocked[0].record.dialog, 'add_dir_trust', 'resume-blocked-set details carry it');
  assert.equal(blocked[0].info.message, 'Claude Code is waiting at its add-dir trust prompt.');
  assert.match(blocked[0].info.message, /add-dir trust prompt/);
  // The `resume-blocked` row (and the broadcast built from the same object) keeps the screen too.
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].event, 'resume-blocked');
  assert.equal(diagnostics[0].details.dialog, 'add_dir_trust');
  assert.equal(diagnostics[0].details.detail, ADD_DIR_TRUST_SCREEN);
});

test('each named dialog reaches the lifecycle message with its own wording', () => {
  for (const [screen, phrase] of [
    [FOLDER_TRUST_SCREEN, 'its folder-trust prompt'],
    [AUTO_MODE_NOTICE_SCREEN, 'its auto-mode notice'],
    [LOGIN_PICKER_SCREEN, 'its login prompt'],
  ]) {
    const blocked = [];
    const terminate = loadTerminate({ markSessionResumeBlocked: (id, info) => { blocked.push(info); } });
    terminate(claudeSession(), { reason: 'quiet_before_composer', evidence: { viewport: screen } });
    assert.equal(blocked[0].message, `Claude Code is waiting at ${phrase}.`);
  }
});

test('a non-Claude provider on the same screen gets dialog null and the plain copy', () => {
  const blocked = [];
  const terminate = loadTerminate({ markSessionResumeBlocked: (id, info) => { blocked.push(info); } });
  terminate(claudeSession({ _resumeAgentType: 'codex' }), {
    reason: 'quiet_before_composer',
    evidence: { viewport: ADD_DIR_TRUST_SCREEN },
  });
  assert.equal(blocked[0].dialog, null);
  assert.equal(blocked[0].message, 'Claude Code stopped before reaching an interactive composer.');
  assert.equal(blocked[0].agentType, 'codex');
});

test('a healthy composer viewport blocks with dialog null (no false dialog)', () => {
  const blocked = [];
  const terminate = loadTerminate({ markSessionResumeBlocked: (id, info) => { blocked.push(info); } });
  terminate(claudeSession(), { reason: 'quiet_before_composer', evidence: { viewport: READY_COMPOSER_SCREEN } });
  assert.equal(blocked[0].dialog, null);
  assert.equal(blocked[0].message, 'Claude Code stopped before reaching an interactive composer.');
});

test('a missing/anonymous viewport still blocks, with dialog null', () => {
  const blocked = [];
  const terminate = loadTerminate({ markSessionResumeBlocked: (id, info) => { blocked.push(info); } });
  terminate(claudeSession(), { reason: 'no_provider_output', evidence: {} });
  assert.equal(blocked[0].dialog, null);
  assert.equal(blocked[0].code, 'resume_no_output');
});

// ---------------------------------------------------------------------------------------------
// the legacy watchdog block (_blockResumeAttempt, server/parts/33-fire-resume.js)
// ---------------------------------------------------------------------------------------------

function loadBlockAttempt() {
  const context = {
    module: { exports: null },
    require: (id) => SANDBOX_MODULES[id],
    Date,
    _resumeAttemptTracker: { get: () => ({ active: false, failures: 2, attempt: 2 }) },
    getAgentCapabilities: (agentType) => ({ label: agentType === 'claude' ? 'Claude Code' : 'Codex' }),
    detectAgentType: () => 'claude',
    normalizeAgentType: require('../lib/agent-capabilities').normalizeAgentType,
    detectClaudeStartupDialog,
    claudeStartupDialogPhrase,
    markSessionResumeBlocked: (id, info) => { context.__blocked = info; return info; },
    markResumeFailureExit() {},
    _clearResumeLoading() {},
    recordSessionDiagnostic() {},
    broadcastToSession() {},
    errorSink: { report() {} },
  };
  vm.createContext(context);
  vm.runInContext(
    `${sliceFunction('_claudeStartupDialogOf')}\n`
      + `${sliceFunction('_claudeStartupDialogMessage')}\n`
      + `${sliceFunction('_blockResumeAttempt')}\n`
      + 'module.exports = _blockResumeAttempt;',
    context,
  );
  return context;
}

function watchdogSession(overrides = {}) {
  return {
    id: 'watchdog-add-dir',
    cmd: 'claude --resume abc',
    _resumeAgentType: 'claude',
    _resumeAttemptOutput: ADD_DIR_TRUST_SCREEN,
    ptyProcess: { kill() {} },
    ...overrides,
  };
}

test('the watchdog names the dialog from the session attempt tail and says it in the message', () => {
  const context = loadBlockAttempt();
  context.module.exports(watchdogSession(), 'resume_no_frame', 'Claude Code is producing output but never painted its screen.', '');
  assert.equal(context.__blocked.dialog, 'add_dir_trust');
  assert.equal(context.__blocked.message, 'Claude Code is waiting at its add-dir trust prompt.');
  assert.equal(context.__blocked.code, 'resume_no_frame');
});

test('the watchdog keeps its own copy when the tail holds no dialog', () => {
  const context = loadBlockAttempt();
  context.module.exports(
    watchdogSession({ _resumeAttemptOutput: READY_COMPOSER_SCREEN }),
    'resume_no_frame',
    'Claude Code is producing output but never painted its screen.',
    '',
  );
  assert.equal(context.__blocked.dialog, null);
  assert.equal(context.__blocked.message, 'Claude Code is producing output but never painted its screen.');
});

test('the watchdog never names a Claude dialog on a non-Claude session', () => {
  const context = loadBlockAttempt();
  context.module.exports(
    watchdogSession({ _resumeAgentType: 'codex', cmd: 'codex exec' }),
    'resume_no_frame',
    'Codex is producing output but never painted its screen.',
    '',
  );
  assert.equal(context.__blocked.dialog, null);
  assert.equal(context.__blocked.message, 'Codex is producing output but never painted its screen.');
});
