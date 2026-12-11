'use strict';
//
// The notice detector fires on all three verbatim title variants and on NOTHING else —
//        the footer is required, and any other dialog marker on the same screen (selection cursor,
//        >=2 numbered options, "Do you want to") vetoes it. wait-state surfaces it as kind
//        'notice' on a Claude session and on no other provider.
// A queued/remote prompt is REFUSED (reason 'notice') while the notice is the wait state.
// Exactly one '\r' write per process generation; no write when the fingerprint changed on the
//        re-read; no write when CTM_AUTO_MODE_NOTICE_CONTINUE is '0'; no write for a non-Claude
//        provider; '\x1b' is never written.
// Exactly one log line per answer.
//
// Test hygiene: no process.env writes (the flag is read through the injected `flags` handle, exactly
// as the production code reads it through lib/env-flags), no DB, no server, no ports.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const envFlags = require('../lib/env-flags');

const claude = require('../workers/state-detectors/claude-code');
const { detectAutoModeBillingNotice } = claude;
const { evaluateWaitState } = require('../lib/wait-state');

// ── Fixtures ────────────────────────────────────────────────────────────────
// Title strings plus the notice's gateway line.
const NOTICE_FOOTER = 'Enter to continue · Esc to cancel';
const VARIANT_A = [
  'Auto mode switched to its built-in safety check for this session',
  NOTICE_FOOTER,
].join('\n');
const VARIANT_B = [
  "We're changing auto mode to no longer charge for classifier requests in Claude Code.",
  "However, this session isn't eligible because your requests go through 127.0.0.1:3459, which isn't compatible with this update.",
  NOTICE_FOOTER,
].join('\n');
const VARIANT_C = [
  "We're changing auto mode to no longer charge for classifier requests in Claude Code.",
  "However, this session isn't eligible.",
  NOTICE_FOOTER,
].join('\n');

// Negative fixtures reused verbatim from the suites that already own them.
const CLAUDE_PERMISSION_PROMPT = [
  'Do you want to make this edit to server.js?',
  '❯ 1. Yes',
  '  2. No, and tell Claude what to do differently',
  'Press enter to confirm',
].join('\n');                                                     // tests/wait-state.test.js:9-14
const CLAUDE_TRUST_FOLDER_PROMPT = [
  'Do you trust the files in this folder?',
  '/Users/example/ws/project',
  '❯ 1. Yes, proceed',
  '  2. No, exit',
].join('\n');
const CLAUDE_SELECT_MODEL = [
  'Select model',
  'Switch between Claude models. Your pick becomes the default for new sessions.',
  '1. Default (recommended)  Opus 4.8 · Our smartest model for complex tasks',
  '❯ 5. Haiku                  Haiku 4.5 · Fastest for quick answers',
  '● High effort (default) ←/→ to adjust',
  'Enter to set as default · s to use this session only · Esc to cancel',
].join('\n');                                                     // tests/wait-state.test.js:108-115
const CLAUDE_EXIT_PLAN_MODE = [
  'Claude has written up a plan and is ready to proceed?',
  '❯ 1. Yes, and use auto mode',
  '  2. Yes, manually approve edits',
  '  3. No, refine with Ultraplan on Claude Code on the web',
  '  4. Tell Claude what to change',
].join('\n');                                                     // tests/wait-state.test.js:138-144
const CLAUDE_ASK_USER_QUESTION = [
  'How far should this go?',
  '❯ 1. Minimal',
  '  2. Balanced',
  '  3. Thorough',
  'Enter to select · Esc to cancel',
].join('\n');                                                     // tests/wait-state.test.js:123-129
const CODEX_UPDATE_DIALOG = [
  '✨ Update available! 0.146.0 -> 0.147.0',
  '› 1. Update now (runs `brew upgrade --cask codex`)  2. Skip  3. Skip until next version',
  'Press enter to continue',
].join('\n');                                    // tests/codex-update-dialog-skip.test.js:83-87

// ── The detector ─────────────────────────────────────────────────────
test('variant b (gateway host named) is a hit', () => {
  const hit = detectAutoModeBillingNotice(VARIANT_B);
  assert.ok(hit, 'variant b must be recognised');
  assert.equal(hit.variant, 'b');
  assert.match(hit.fingerprint, /^[a-f0-9]{40}$/);
});

test('variant c (no gateway host) is a hit', () => {
  const hit = detectAutoModeBillingNotice(VARIANT_C);
  assert.ok(hit, 'variant c must be recognised');
  assert.equal(hit.variant, 'c');
  assert.match(hit.fingerprint, /^[a-f0-9]{40}$/);
});

test('variant a is a hit', () => {
  const hit = detectAutoModeBillingNotice(VARIANT_A);
  assert.ok(hit, 'variant a must be recognised');
  assert.equal(hit.variant, 'a');
});

test('the same notice without its footer is NOT a hit (the footer is required)', () => {
  for (const text of [VARIANT_A, VARIANT_B, VARIANT_C]) {
    const withoutFooter = text.split('\n').slice(0, -1).join('\n');
    assert.equal(detectAutoModeBillingNotice(withoutFooter), null, withoutFooter);
  }
});

test('the footer tolerates a `|` separator, extra spacing and casing', () => {
  const base = "We're changing auto mode to no longer charge for classifier requests in Claude Code.\nHowever, this session isn't eligible.";
  for (const footer of [
    'Enter to continue · Esc to cancel',
    'Enter to continue | Esc to cancel',
    'Enter To Continue  ·   Esc To Cancel',
    'Enter to continue|Esc to cancel',
  ]) {
    assert.ok(detectAutoModeBillingNotice(`${base}\n${footer}`), footer);
  }
});

test('the fingerprint is stable across the Ink rewrap of the same notice', () => {
  const wrapped = VARIANT_B.replace(
    "However, this session isn't eligible because your requests go through 127.0.0.1:3459, which isn't compatible with this update.",
    "However, this session isn't eligible because your requests go\nthrough 127.0.0.1:3459, which isn't compatible with this\nupdate.",
  );
  const a = detectAutoModeBillingNotice(VARIANT_B);
  const b = detectAutoModeBillingNotice(wrapped);
  assert.equal(a.fingerprint, b.fingerprint);
});

test('every other dialog fixture is NOT a hit', () => {
  const negatives = {
    'claude permission prompt': CLAUDE_PERMISSION_PROMPT,
    'trust folder prompt': CLAUDE_TRUST_FOLDER_PROMPT,
    'Select model selector': CLAUDE_SELECT_MODEL,
    'ExitPlanMode plan card': CLAUDE_EXIT_PLAN_MODE,
    'AskUserQuestion menu': CLAUDE_ASK_USER_QUESTION,
    'codex update dialog': CODEX_UPDATE_DIALOG,
    'idle composer': '› \nauto mode on (shift+tab to cycle) · esc to interrupt',
    'empty': '',
    'whitespace': '   \n  ',
  };
  for (const [label, text] of Object.entries(negatives)) {
    assert.equal(detectAutoModeBillingNotice(text), null, label);
  }
});

test('a notice screen that ALSO carries another dialog marker is NOT a hit', () => {
  // A selection cursor anywhere on the screen.
  assert.equal(detectAutoModeBillingNotice(`${VARIANT_B}\n❯ 1. Yes`), null);
  // A numbered-options menu (>=2 numbered rows).
  assert.equal(detectAutoModeBillingNotice(`${VARIANT_B}\n❯ 1. Yes\n  2. No`), null);
  // The approval question.
  assert.equal(detectAutoModeBillingNotice(`Do you want to proceed?\n${VARIANT_B}`), null);
});

test("a notice on a Codex screen is NOT a hit (the detector is Claude-only)", () => {
  assert.equal(claude.detectAutoModeBillingNotice(VARIANT_B).variant, 'b');
  const codex = require('../workers/state-detectors/codex');
  assert.equal(typeof codex.detectAutoModeBillingNotice, 'undefined');
  const ws = evaluateWaitState({ providerId: 'codex', viewportText: VARIANT_B });
  assert.notEqual(ws.kind, 'notice');
});

// ── wait-state surface ───────────────────────────────────────────────
test("evaluateWaitState reports the notice as { kind:'notice', live:true }", () => {
  const ws = evaluateWaitState({ providerId: 'claude-code', viewportText: VARIANT_B });
  assert.equal(ws.kind, 'notice');
  assert.equal(ws.live, true);
  assert.equal(ws.label, 'Auto-mode notice');
  assert.match(ws.fingerprint, /^notice:[a-f0-9]{40}$/);
});

test('the notice wait state is stable and never replaces a real approval/choice', () => {
  const first = evaluateWaitState({ providerId: 'claude-code', viewportText: VARIANT_C });
  const second = evaluateWaitState({ providerId: 'claude-code', viewportText: VARIANT_C });
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.kind, 'notice');
  const approval = evaluateWaitState({ providerId: 'claude-code', viewportText: CLAUDE_PERMISSION_PROMPT });
  assert.equal(approval.kind, 'approval');
});

// ── The server wiring ──────────────────────────────────────────
// The server code lives in the SPLIT files `server/parts/13-remote-terminal.js` (the notice
// helper), `server/parts/19-mark-server.js` (the blocking wait reason) and
// `server/parts/30-wait-state.js` (the reconcile call site); the project's server entry
// (`packages/ctm/server.js`) is a generated loader with no statements of its own, so it
// cannot carry the code. `readLogicalSource` reassembles the entry's pre-split text, in which the
// split parts' `S.<name>` / `<alias>.<fn>` spellings are normalized back to the bare names the
// sandboxes below bind -- the same harness shape tests/submission-blocker-truth.01.test.js uses for
// these server functions.
const server = readLogicalSource(path.resolve(__dirname, '..', 'server.js'));

// The reader spells the flag as a LITERAL at its read site (so tools/stabilization-flag-accessors.js
// inventories it); the sandbox below injects lib/env-flags, so this suite still writes no
// process.env.
const NOTICE_FLAG = 'CTM_AUTO_MODE_NOTICE_CONTINUE';

function noticeHelperSource() {
  return [
    extractFunctionSource(server, '_autoModeNoticeLane', { kind: 'function' }).text,
    extractFunctionSource(server, '_autoModeNoticeHit', { kind: 'function' }).text,
    extractFunctionSource(server, '_maybeAutoContinueAutoModeNotice', { kind: 'function' }).text,
  ].join('\n');
}

function loadNoticeHelper() {
  const ctx = {
    console: { log() {} },
    // The production reader is lib/env-flags; the sandbox injects it so no test writes process.env.
    flags: { boolFlag: () => true },
    sessions: new Map(),
    getStateDetector: () => claude,
    _isLiveTerminalSession: (s) => !!(s && s.ptyProcess && s.status !== 'exited'),
    _remoteTerminalAgentType: (s) => s?.agentType || '',
    _terminalProcessGeneration: (s) => Number(s?._launchPlanGeneration || 0),
    _getHeadlessViewportRead: async () => ({ ok: true, text: VARIANT_B }),
    _writeLifecyclePty: () => ({ posted: true, inputSeq: 1 }),
  };
  vm.runInNewContext(`${noticeHelperSource()}\nthis._fn = _maybeAutoContinueAutoModeNotice;`, ctx);
  return { fn: ctx._fn, ctx };
}

// The sandbox's write seam: the byte goes through the session's own ptyProcess (which records it in
// `writes`), and `posted` is what the real _writeLifecyclePty reports for a byte it handed to the PTY.
function recordWrites(ctx) {
  ctx._writeLifecyclePty = (session, data) => {
    session.ptyProcess.write(data);
    return { posted: true, inputSeq: 1 };
  };
}

function makeSession(writes) {
  return {
    id: 's1',
    status: 'running',
    agentType: 'claude',
    _providerId: 'claude-code',
    _launchPlanGeneration: 7,
    ptyProcess: { write(data) { writes.push(data); return true; } },
  };
}

test('exactly one "\\r" per process generation, never "\\x1b"', async () => {
  const { fn, ctx } = loadNoticeHelper();
  const writes = [];
  const session = makeSession(writes);
  ctx.sessions.set(session.id, session);
  recordWrites(ctx);
  const first = await fn(session, VARIANT_B);
  const second = await fn(session, VARIANT_B);
  assert.equal(first, true);
  assert.equal(second, null, 'the same generation is answered at most once');
  assert.deepEqual(writes, ['\r']);
  assert.equal(writes.some((w) => w.includes('\x1b')), false, 'Esc must never be sent');
});

test('a replacement process generation is answered again (one "\\r" each)', async () => {
  const { fn, ctx } = loadNoticeHelper();
  const writes = [];
  const session = makeSession(writes);
  ctx.sessions.set(session.id, session);
  recordWrites(ctx);
  assert.equal(await fn(session, VARIANT_B), true);
  session._launchPlanGeneration = 8; // the PTY was replaced; the per-generation guard is per process
  assert.equal(await fn(session, VARIANT_B), true);
  assert.deepEqual(writes, ['\r', '\r']);
});

test('no write when the live re-read shows a different fingerprint', async () => {
  const { fn, ctx } = loadNoticeHelper();
  const writes = [];
  const session = makeSession(writes);
  ctx.sessions.set(session.id, session);
  recordWrites(ctx);
  // The screen moved on between the detection and the write (e.g. the user answered it).
  ctx._getHeadlessViewportRead = async () => ({ ok: true, text: VARIANT_C });
  const applied = await fn(session, VARIANT_B);
  assert.equal(applied, null);
  assert.deepEqual(writes, []);
  assert.equal(session._autoModeNoticeAnsweredGen, undefined, 'a refused write spends no attempt');
});

test("no write when CTM_AUTO_MODE_NOTICE_CONTINUE is '0'", async () => {
  const { fn, ctx } = loadNoticeHelper();
  const writes = [];
  const session = makeSession(writes);
  ctx.sessions.set(session.id, session);
  recordWrites(ctx);
  ctx.flags.boolFlag = () => false;
  assert.equal(await fn(session, VARIANT_B), null);
  assert.deepEqual(writes, []);
});

test("the flag the reader consults is registered default-on, so only '0'/false/no/off disables it", () => {
  assert.equal(NOTICE_FLAG, 'CTM_AUTO_MODE_NOTICE_CONTINUE');
  const spec = envFlags.listFlags().find((row) => row.name === NOTICE_FLAG);
  assert.ok(spec, `${NOTICE_FLAG} must be registered on lib/env-flags`);
  assert.equal(spec.kind, 'bool');
  assert.equal(spec.default, true, 'the helper reads the same default through boolFlag');
});

test("the shared parser turns '0'/false/no/off into OFF and leaves every other value ON", () => {
  // The real parser (the module lib/env-flags re-exports), driven with an INJECTED env, so this
  // suite still writes no process.env.
  const { createEnvFlags } = require('../../../tools/lib-env-flags-core');
  const name = NOTICE_FLAG;
  const read = (value) => createEnvFlags({ env: { [name]: value }, warn() {} }).boolFlag(name, true);
  for (const off of ['0', 'false', 'no', 'off', 'FALSE', ' 0 ']) assert.equal(read(off), false, off);
  for (const on of ['1', 'true', 'yes', 'on']) assert.equal(read(on), true, on);
  assert.equal(createEnvFlags({ env: {}, warn() {} }).boolFlag(name, true), true, 'unset keeps the default');
});

test('no write for a non-Claude provider', async () => {
  const { fn, ctx } = loadNoticeHelper();
  const writes = [];
  const session = makeSession(writes);
  session.agentType = 'codex';
  ctx.sessions.set(session.id, session);
  recordWrites(ctx);
  assert.equal(await fn(session, VARIANT_B), null);
  assert.deepEqual(writes, []);
});

test('no write when the screen is any other dialog or the session is not live', async () => {
  const { fn, ctx } = loadNoticeHelper();
  const writes = [];
  const session = makeSession(writes);
  ctx.sessions.set(session.id, session);
  recordWrites(ctx);
  assert.equal(await fn(session, CLAUDE_PERMISSION_PROMPT), null, 'a permission prompt is not the notice');
  assert.equal(await fn(session, CLAUDE_EXIT_PLAN_MODE), null, 'a plan card is not the notice');
  assert.equal(await fn(session, CODEX_UPDATE_DIALOG), null, 'the codex update dialog is not the notice');
  session.status = 'exited';
  assert.equal(await fn(session, VARIANT_B), null, 'an exited session is never typed into');
  assert.deepEqual(writes, []);
});

test('exactly one log line per answer', async () => {
  const { fn, ctx } = loadNoticeHelper();
  const lines = [];
  ctx.console.log = (line) => lines.push(String(line));
  const writes = [];
  const session = makeSession(writes);
  session.lead_route = { route_id: 'route-1' };
  ctx.sessions.set(session.id, session);
  recordWrites(ctx);
  await fn(session, VARIANT_B);
  await fn(session, VARIANT_B);
  assert.deepEqual(lines, ['[ctm] auto_mode_notice_continued session=s1 gen=7 variant=b lane=routed']);
});

test('the lane is classified from the session\'s own route ownership', () => {
  const ctx = {};
  vm.runInNewContext(`${extractFunctionSource(server, '_autoModeNoticeLane', { kind: 'function' }).text}\nthis._fn = _autoModeNoticeLane;`, ctx);
  const lane = ctx._fn;
  assert.equal(lane({}), 'plain');
  assert.equal(lane({ lead_route: { route_id: 'r' } }), 'routed');
  assert.equal(lane({ _leadRouteTokenOwnership: { routeId: 'r' } }), 'routed');
  assert.equal(lane({ _leadRouteTokenOwnership: { purpose: 'native-claude-passthrough', routeId: 'r' } }), 'native');
});

// The queue/remote submission admission. `_remoteTerminalSubmissionBlocker` is the single
// gate every queued/remote prompt goes through (lib/api/remote-sessions, the queue autosend ladder,
// server/parts/28-terminal-tail.js). It refuses on `_standupIsBlockingWaitingReason(reason)`, so the
// 'notice' wait reason must make it refuse -- that is what stops a queued prompt's trailing "\r"
// from answering the dialog blind.
function loadStandupBlockingReason() {
  const ctx = {
    // The client's own copy (public/js/session-phase.js) -- deliberately unchanged, so it does NOT
    // know 'notice'. The server arm is what must answer true.
    SessionPhase: { isBlockingWaitingReason: (r) => ['approval', 'choice', 'plan'].includes(String(r || '').toLowerCase()) },
  };
  vm.runInNewContext(
    `${extractFunctionSource(server, '_standupIsBlockingWaitingReason', { kind: 'function' }).text}\nthis._fn = _standupIsBlockingWaitingReason;`,
    ctx,
  );
  return ctx._fn;
}

function loadSubmissionBlocker(overrides) {
  const ctx = Object.assign({
    _isLiveTerminalSession: () => true,
    resumePolicyForAttempt: () => ({ inputChannel: 'composer' }),
    INPUT_READY_GATE_ENABLED: true,
    _remoteTerminalRequiresReadyPrompt: () => true,
    _isServerWaitingForInput: () => true,
    _sessionRecentlyGenerating: () => false,
    inputReadiness: { providerReadyGateEnabled: () => true },
    providerWaiting: { _providerLaunchPendingGeneration: () => 0 },
    String,
  }, overrides || {});
  vm.runInNewContext(
    `${extractFunctionSource(server, '_remoteTerminalSubmissionBlocker', { kind: 'function' }).text}\nthis._fn = _remoteTerminalSubmissionBlocker;`,
    ctx,
  );
  return ctx._fn;
}

test("_standupIsBlockingWaitingReason treats the notice as blocking", () => {
  const fn = loadStandupBlockingReason();
  assert.equal(fn('notice'), true);
  assert.equal(fn('NOTICE'), true);
  assert.equal(fn('choice'), true, 'the pre-existing reasons keep working');
  assert.equal(fn('input'), false, 'and non-blocking reasons stay non-blocking');
});

test("a queued prompt is refused with reason 'notice' while the notice is the wait state", () => {
  const blocker = loadSubmissionBlocker({
    _standupIsBlockingWaitingReason: loadStandupBlockingReason(),
    _standupWaitingReason: (sessionId, session) => String(session?._waitingForInputReason || '').toLowerCase(),
  });
  const session = { _waitingForInputReason: 'notice', ptyProcess: {} };
  const verdict = blocker('s1', session, Date.now(), { text: 'queued prompt' });
  assert.ok(verdict, 'the submission must be refused, not typed into the dialog');
  assert.equal(verdict.ok, false);
  // A distinct refusal, not the approval wording: the notice is answered by CTM, not by the user.
  assert.equal(verdict.error, 'session_waiting_on_notice');
  assert.equal(verdict.reason, 'notice');
  assert.equal(
    verdict.message,
    "The session is showing Claude Code's auto-mode notice; CTM continues it automatically — retry in a moment.",
  );
  // A non-blocking wait reason still admits the prompt (the server arm only ADDS 'notice').
  assert.equal(
    blocker('s1', { _waitingForInputReason: 'input' }, Date.now(), { text: 'queued prompt' }),
    null,
  );
});

test('the approval/choice refusal is unchanged (byte-identical wording, its own error code)', () => {
  const blocker = loadSubmissionBlocker({
    _standupIsBlockingWaitingReason: loadStandupBlockingReason(),
    _standupWaitingReason: (sessionId, session) => String(session?._waitingForInputReason || '').toLowerCase(),
  });
  for (const reason of ['approval', 'choice']) {
    const verdict = blocker('s1', { _waitingForInputReason: reason, ptyProcess: {} }, Date.now(), { text: 'queued prompt' });
    // The sandbox is a vm realm, so compare fields (deepStrictEqual would fail on the cross-realm
    // Object prototype): the exact pre-existing error code + wording, unchanged.
    assert.equal(verdict.ok, false, reason);
    assert.equal(verdict.error, 'session_waiting_for_approval', reason);
    assert.equal(verdict.reason, reason, reason);
    assert.equal(
      verdict.message,
      'This session is waiting for an approval or choice. Respond to that prompt before sending a new message.',
      reason,
    );
  }
});
