'use strict';
// @test-inputs: ../server.js ../server/ ../lib/root-prompt-flow.js ../lib/session-create/provider-process/parts/02-create-provider.js ../lib/input-readiness.js ../workers/state-detectors/
// The provider-ready gate:
// a TYPED submission (phone/web prompt, queue autosend, session-ask, root-prompt flow)
// must never land in an agent TUI that has not drawn its composer yet.
//
// The failure shape this guards: CTM types a submission into a provider TUI that has not drawn
// its composer yet, so the text sits unsent in the composer while the TUI's full-screen mode
// settles. The answer here is NOT "wait longer" or "retry Enter": a fresh session is refused
// the retryable `provider_not_ready`
// until `session._providerComposerReadyAt` — the first ready-composer / turn-finished
// detection on a LIVE, non-seed viewport of this process generation — and the existing
// re-drive loops pick the submission up on the ready transition.
//
// The bodies under test are read from the logical (pre-split) server source with the
// same `_deps`-style sandboxes tests/submission-blocker-truth.01.test.js uses, so the
// assertions are against the shipped text, not a copy. Every session id here is a
// synthetic low-entropy uuid: no fixture names a real session.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const inputReadiness = require('../lib/input-readiness');
const claude = require('../workers/state-detectors/claude-code');
const codex = require('../workers/state-detectors/codex');

const ROOT = path.join(__dirname, '..');
// The workspace directory from the tree's own layout resolver, never a project-name literal
// (`tools/layout-literal-lint.js`): this project's directory in this tree, its workspace
// directory in the oss export.
const CTM_DIR = projectDirs().ctm;
const server = readLogicalSource(`${CTM_DIR}/server.js`);

// Synthetic, low-entropy ids only (AGENTS.md test hygiene: never a real session id).
const SESSION_ID = 'ac3a0000-0000-4000-8000-00000000000a';
const RESTORED_SESSION_ID = 'ac3c0000-0000-4000-8000-00000000000c';

// A synthetic frame of the shape this guards: the alt screen (DECSET 1049 + the mouse modes the
// TUI sets) plus Claude Code's ready composer (`❯ ` with the idle footer).
const ALT_SCREEN = '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h';
const CLAUDE_COMPOSER_FRAME = [
  '⏺ A synthetic assistant line for this frame.',
  '✻ Worked for 6m 5s · done 2:29 PM',
  '❯ ',
  '▶▶ auto mode on (shift+tab to cycle) · ← for agents',
].join('\n');
// A codex startup dialog that ALSO satisfies the provider's own turn-finished shape: the
// update menu has a prompt row and the model footer, and no pending-tool veto, so without a
// dialog guard it would read as a ready composer.
const CODEX_UPDATE_DIALOG = [
  'Update available (1.2.3 → 1.3.0)',
  '› 1. Update now',
  '  2. Skip for later',
  'gpt-5.6-sol xhigh · ~/ws/project',
].join('\n');
const CODEX_TRUST_DIALOG = [
  'Do you trust the contents of this directory?',
  '› 1. Yes, continue',
  '  2. No, quit',
  'gpt-5.6-sol xhigh · ~/ws/project',
].join('\n');

function slice(name) {
  return extractFunctionSource(server, name, { kind: 'function' }).text;
}

// The four ready-composer helpers, in one sandbox: the ready-composer fact and its provenance /
// generation gates, plus the LAUNCH stamp the submission gate is keyed on.
// `inputReadiness` is the REAL module, so the codex startup-dialog guard and the flag
// accessor are the shipped ones.
function loadReadyComposerHelpers(overrides = {}) {
  const ctx = Object.assign({
    console, Date, Number, String, Boolean, Object,
    inputReadiness,
    recordSessionDiagnostic: () => {},
    // `_markProviderComposerReady` also publishes the client-visible `resume-input-ready` edge
    // through the shared publisher. These gate tests are about the ready-composer FACT, not the
    // edge, so the default is a no-op publisher (the edge itself is covered by the cases at the
    // bottom of this file, which wire the REAL publisher).
    _resumeLifecycleActive: () => false,
    resumeLifecycle: { _resumeLifecycleActive: () => false, _publishInputReadyEdge: () => false },
  }, overrides);
  vm.createContext(ctx);
  vm.runInContext(
    `${slice('_providerComposerReadyGeneration')}\n${slice('_providerComposerReadyAt')}\n`
    + `${slice('_providerLaunchPendingGeneration')}\n${slice('_markProviderComposerReady')}\n`
    + 'this.mark = _markProviderComposerReady; this.readyAt = _providerComposerReadyAt;'
    + ' this.readyGeneration = _providerComposerReadyGeneration;'
    + ' this.launchPending = _providerLaunchPendingGeneration;',
    ctx,
  );
  return ctx;
}

// The real `_providerTurnFinishedDetection` (the production producer of the ready-composer
// verdict), with the ready-composer helpers and a provider registry in scope.
function loadTurnFinishedDetection(helpers, providers = { claude, codex }) {
  const ctx = {
    console, String, Date, Number,
    getStateDetector: (providerId) => providers[String(providerId || '')] || null,
    _providerIdFromCmd: () => '',
    recordSessionDiagnostic: () => {},
    inputReadiness,
    _markProviderComposerReady: helpers.mark,
  };
  vm.createContext(ctx);
  vm.runInContext(`${slice('_providerTurnFinishedDetection')}\nthis.detect = _providerTurnFinishedDetection;`, ctx);
  return ctx.detect;
}

// The gate's OTHER producer of the same fact -- the live-PTY-tail read
// (`_providerComposerDrawnNow`, server/parts/29-provider-waiting.js), which lets the gate answer
// "has this TUI drawn its chrome?" at SUBMIT time instead of waiting for the idle-settle pass.
// Loaded from the shipped source with the ready-composer helpers, a provider registry and the idle-notify
// tail map in scope -- the same map `checkIdleNotify` appends live PTY bytes to.
function loadComposerDrawnNow(helpers, { providers = { claude, codex }, tail = '', sessionId = SESSION_ID } = {}) {
  const idleNotifyState = new Map();
  if (tail) idleNotifyState.set(sessionId, { buf: tail });
  const ctx = {
    console, String, Date, Number,
    idleNotifyState,
    getStateDetector: (providerId) => providers[String(providerId || '')] || null,
    _providerIdFromCmd: () => '',
    recordSessionDiagnostic: () => {},
    inputReadiness,
    _providerComposerReadyAt: helpers.readyAt,
    _markProviderComposerReady: helpers.mark,
  };
  vm.createContext(ctx);
  vm.runInContext(`${slice('_providerComposerDrawnNow')}\nthis.drawnNow = _providerComposerDrawnNow;`, ctx);
  return ctx.drawnNow;
}

// Part 2: the raw, NON-stamping tail read (`_providerComposerOnTailNow`,
// server/parts/29-provider-waiting.js). Unlike `_providerComposerDrawnNow` it never writes the
// once-per-generation fact — it is a pure "is the composer the thing on the tail right now?" answer,
// returning true / false / null (null = this provider has no composer reader: no guard). Same shipped
// source, same live-bytes map.
function loadComposerOnTailNow({ providers = { claude, codex }, tail = '', sessionId = SESSION_ID } = {}) {
  const idleNotifyState = new Map();
  if (tail) idleNotifyState.set(sessionId, { buf: tail });
  const ctx = {
    console, String, Date, Number,
    idleNotifyState,
    getStateDetector: (providerId) => providers[String(providerId || '')] || null,
    _providerIdFromCmd: () => '',
    recordSessionDiagnostic: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(`${slice('_providerComposerOnTailNow')}\nthis.onTailNow = _providerComposerOnTailNow;`, ctx);
  return ctx.onTailNow;
}

// ---------------------------------------------------------------------------------------
// The gate must tell the truth when the live screen holds a blocking prompt. The fixture below is a
// synthetic codex "Hooks need review" startup-menu shape (invented for this test, not captured from a
// session), with the U+203A (›) selection glyph on option 1.
// ---------------------------------------------------------------------------------------
const CODEX_HOOKS_MENU = [
  'Hooks need review',
  '1 hook is new or changed.',
  'Hooks can run outside the sandbox after you trust them.',
  '',
  '',
  '› 1. Review hooks',
  '  2. Trust all and continue',
  '  3. Continue without trusting (hooks won\'t run)',
  '',
  ' enter confirm · esc skip',
].join('\n');
// The composer chrome codex paints BEFORE the menu arrives (the repro shape): a prompt row and a
// model footer, no widget.
const CODEX_READY_COMPOSER = '› \ngpt-5.6-sol xhigh · ~/ws/project';
// A partial startup paint: the title is up but the options/footer are not yet.
const CODEX_PARTIAL_STARTUP = 'Hooks need review\n1 hook is new or changed.';

// The two module-scope literals + the message builder the blocking-prompt read needs. Sliced from the
// SHIPPED logical source, so the message the gate returns is the real one, never a copy that can drift.
function blockingPromptConstants() {
  const at = server.indexOf('const PROVIDER_BLOCKING_PROMPT_REASONS');
  assert.ok(at >= 0, 'PROVIDER_BLOCKING_PROMPT_REASONS must exist');
  const end = server.indexOf('function _providerBlockingPromptMessage', at);
  assert.ok(end > at, 'the blocking-prompt message table must exist');
  return server.slice(at, end);
}

// The real `_providerBlockingPromptNow` (server/parts/29-provider-waiting.js) with a provider registry
// and the idle-notify tail map in scope -- the same live-bytes channel `_providerComposerDrawnNow`
// reads. `inputReadiness` is the REAL module.
function loadBlockingPromptNow({ providers = { claude, codex }, tail = '', sessionId = SESSION_ID } = {}) {
  const idleNotifyState = new Map();
  if (tail) idleNotifyState.set(sessionId, { buf: tail });
  const ctx = {
    console, String, Date, Number, Object,
    idleNotifyState,
    getStateDetector: (providerId) => providers[String(providerId || '')] || null,
    _providerIdFromCmd: () => '',
    recordSessionDiagnostic: () => {},
    inputReadiness,
  };
  vm.createContext(ctx);
  vm.runInContext(
    `${blockingPromptConstants()}\n${slice('_providerBlockingPromptMessage')}\n`
    + `${slice('_providerBlockingPromptNow')}\nthis.blockingNow = _providerBlockingPromptNow;`,
    ctx,
  );
  return ctx.blockingNow;
}

// The blocker body, exactly as tests/submission-blocker-truth.01.test.js loads it (the
// sandbox carries the identifiers the body references), plus the ready-composer seams: the real flag
// accessor, the real per-generation ready-composer fact, and the real LAUNCH stamp accessor
// -- both loaded from the shipped source, so the gate's generation semantics are the real
// ones and not a re-implementation. `_providerComposerDrawnNow` defaults to a false stub so
// every literal below keeps the pre-fix outcome unless the test wires the real one.
function loadBlocker(helpers, overrides = {}) {
  const { _providerComposerDrawnNow: drawnNow, _providerBlockingPromptNow: blockingNow, ...rest } = overrides;
  const ctx = Object.assign({
    console, String, Date, Number,
    _isLiveTerminalSession: () => true,
    resumePolicyForAttempt: () => ({ inputChannel: 'composer' }),
    INPUT_READY_GATE_ENABLED: true,
    _remoteTerminalRequiresReadyPrompt: () => true,
    inputReadiness: { providerReadyGateEnabled: inputReadiness.providerReadyGateEnabled },
    providerWaiting: {
      _providerComposerReadyAt: helpers.readyAt,
      _providerLaunchPendingGeneration: helpers.launchPending,
      _providerComposerDrawnNow: typeof drawnNow === 'function' ? drawnNow : () => false,
      _providerBlockingPromptNow: typeof blockingNow === 'function' ? blockingNow : () => null,
    },
    _requestBlockingPromptWaitReconcile: () => {},
    _isServerWaitingForInput: () => false,
    _standupWaitingReason: () => null,
    _standupIsBlockingWaitingReason: () => false,
    _sessionRecentlyGenerating: () => false,
  }, rest);
  vm.runInNewContext(`${slice('_remoteTerminalSubmissionBlocker')}\nthis._fn = _remoteTerminalSubmissionBlocker;`, ctx);
  return ctx._fn;
}

// The real re-drive seam the queue-autosend drain and the client retry both call: it re-runs
// the EXISTING preflight against the CURRENT session state and only then delivers.
//
// Part 2 adds `_queueResendScreenRefusal` to this seam (it runs after the ownership preflight
// and before `deliver()`), so the sandbox also carries the two readers it consults (`providerWaiting`)
// and the diagnostic sink. Both readers default to "no answer" (null), which is the pre-part-2 behaviour:
// the seam delivers unless a test wires a reader that actually says "not the composer".
function loadRetrySeam(blocker, sessions, options = {}) {
  const diagnostics = [];
  const ctx = {
    console, Date, Number, String, sessions, _remoteTerminalSubmissionBlocker: blocker,
    providerWaiting: Object.assign({
      _providerBlockingPromptNow: () => null,
      _providerComposerOnTailNow: () => null,
    }, options.providerWaiting || {}),
    recordSessionDiagnostic: (sessionId, kind, payload) => {
      diagnostics.push({ sessionId, kind, payload });
      if (typeof options.onDiagnostic === 'function') options.onDiagnostic(sessionId, kind, payload);
    },
  };
  vm.runInNewContext(
    `${slice('_queueResendScreenRefusal')}\n${slice('_retryBlockedSubmissionDelivery')}\nthis.retry = _retryBlockedSubmissionDelivery;`,
    ctx,
  );
  ctx.retry.diagnostics = diagnostics;
  return ctx.retry;
}

function agentSession(overrides = {}) {
  return {
    id: SESSION_ID,
    _providerId: 'claude',
    ptyProcess: { write() {} },
    status: 'running',
    // One committed PTY instance: the generation the ready-composer fact is attributed to.
    _launchPlanGeneration: 7,
    // …launched by THIS CTM process (the committed-PTY spawn-boundary stamp), which is the
    // ONLY thing that arms the gate: a session CTM merely reattached to after a
    // CTM restart carries no stamp and is never gated.
    _providerLaunchPendingGeneration: 7,
    ...overrides,
  };
}

// The two retry vocabularies, parsed out of the SHIPPED source (they are boot-time/private
// module state, so a source read is the honest gate that they actually carry the reason).
function setMembers(relativePath, declaration) {
  const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
  const at = source.indexOf(declaration);
  assert.ok(at >= 0, `${relativePath} must declare ${declaration}`);
  const end = source.indexOf(']);', at);
  assert.ok(end > at, `${relativePath}: unterminated ${declaration}`);
  const body = source.slice(at, end);
  const names = new Set();
  for (const match of body.matchAll(/'([a-z_]+)'/g)) names.add(match[1]);
  return names;
}

// ---------------------------------------------------------------------------------------
// A fresh agent session refuses the typed submission, and the SAME submission is
// re-driven once the composer has been seen.
// ---------------------------------------------------------------------------------------
test('a submission into a session that has never shown a composer is refused, retryable', async () => {
  const helpers = loadReadyComposerHelpers();
  const blocker = loadBlocker(helpers);
  const session = agentSession();
  const sessions = new Map([[SESSION_ID, session]]);
  const writes = [];
  const retry = loadRetrySeam(blocker, sessions);

  const first = await retry(SESSION_ID, async () => { writes.push('typed'); }, 'phone reply');
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.blocker.ok, false);
  assert.strictEqual(first.blocker.error, 'provider_not_ready');
  assert.strictEqual(first.blocker.reason, 'provider_not_ready');
  assert.strictEqual(first.blocker.retryable, true);
  assert.strictEqual(first.blocker.message, 'The agent is still starting; CTM will send this when its prompt is ready.');
  assert.deepStrictEqual(writes, [], 'nothing is typed into a TUI that has not drawn its composer');

  // The ready transition: the real detector sees the composer on a LIVE viewport and the
  // ready-composer fact is recorded for this process generation.
  const detect = loadTurnFinishedDetection(helpers);
  assert.strictEqual(detect(session, CLAUDE_COMPOSER_FRAME, { seedProvenance: 'live', source: 'idle-settle' }), true);
  assert.ok(Number(session._providerComposerReadyAt) > 0, 'the ready-composer fact is stamped');
  assert.strictEqual(session._providerComposerReadyGeneration, 7);

  const second = await retry(SESSION_ID, async () => { writes.push('typed'); }, 'phone reply');
  assert.strictEqual(second.ok, true, 'the re-driven submission now passes the same preflight');
  assert.deepStrictEqual(writes, ['typed'], 'written exactly once, after the composer');
});

test('the refusal is auto-drivable by both existing re-drive vocabularies', () => {
  assert.ok(
    setMembers('server/init/06.js', 'CTM_QUEUE_AUTOSEND_ALLOWED_REASONS').has('provider_not_ready'),
    'the queue-autosend drain must auto-drive provider_not_ready',
  );
  assert.ok(
    setMembers('lib/root-prompt-flow.js', 'PREFLIGHT_RETRYABLE').has('provider_not_ready'),
    'the root-prompt flow must keep the job autoPending and re-drive it',
  );
  // The existing ownership-transient reasons are untouched (this adds one, it deletes none).
  const allowed = setMembers('server/init/06.js', 'CTM_QUEUE_AUTOSEND_ALLOWED_REASONS');
  for (const reason of ['session_input_in_flight', 'slash_command_mid_turn', 'terminal_input_pty_unavailable']) {
    assert.ok(allowed.has(reason), `${reason} must stay auto-drivable`);
  }
});

// ---------------------------------------------------------------------------------------
// A codex startup dialog keeps the session not-ready.
// ---------------------------------------------------------------------------------------
test('a codex startup dialog never earns the ready-composer fact', () => {
  const helpers = loadReadyComposerHelpers();
  const blocker = loadBlocker(helpers);
  const detect = loadTurnFinishedDetection(helpers);

  // The update menu is a blocking startup dialog AND satisfies the provider's own
  // turn-finished shape -- the guard, not the detector, is what keeps the session not-ready.
  assert.deepStrictEqual(inputReadiness.detectCodexStartupDialog(CODEX_UPDATE_DIALOG), { kind: 'update' });
  assert.strictEqual(codex.detectTurnFinished(CODEX_UPDATE_DIALOG), true);
  const session = agentSession({ _providerId: 'codex' });
  assert.strictEqual(detect(session, CODEX_UPDATE_DIALOG, { seedProvenance: 'live', source: 'idle-settle' }), true);
  assert.strictEqual(session._providerComposerReadyAt, undefined, 'a startup dialog is not a ready composer');
  assert.strictEqual(blocker(SESSION_ID, session, Date.now(), { text: 'hello' }).error, 'provider_not_ready');

  // The trust menu is vetoed by the provider detector itself; either way it never stamps.
  assert.deepStrictEqual(inputReadiness.detectCodexStartupDialog(CODEX_TRUST_DIALOG), { kind: 'trust' });
  assert.strictEqual(detect(session, CODEX_TRUST_DIALOG, { seedProvenance: 'live', source: 'idle-settle' }), false);
  assert.strictEqual(session._providerComposerReadyAt, undefined);
});

test('only a LIVE, non-seed viewport can earn the fact; provenance is required', () => {
  const helpers = loadReadyComposerHelpers();
  const detect = loadTurnFinishedDetection(helpers);

  // Seeded content (a restored scrollback CTM itself painted) is not proof the agent drew.
  const seededSession = agentSession();
  assert.strictEqual(detect(seededSession, CLAUDE_COMPOSER_FRAME, { seedProvenance: 'seed-only' }), true);
  assert.strictEqual(seededSession._providerComposerReadyAt, undefined);
  assert.strictEqual(detect(seededSession, CLAUDE_COMPOSER_FRAME, { seedProvenance: 'unknown' }), true);
  assert.strictEqual(seededSession._providerComposerReadyAt, undefined);
  // A caller that cannot say where the frame came from records nothing.
  assert.strictEqual(detect(seededSession, CLAUDE_COMPOSER_FRAME), true);
  assert.strictEqual(seededSession._providerComposerReadyAt, undefined);
  // The same frame on a live read does stamp, once (idempotent).
  assert.strictEqual(detect(seededSession, CLAUDE_COMPOSER_FRAME, { seedProvenance: 'live' }), true);
  const stampedAt = seededSession._providerComposerReadyAt;
  assert.ok(stampedAt > 0);
  assert.strictEqual(detect(seededSession, CLAUDE_COMPOSER_FRAME, { seedProvenance: 'live' }), true);
  assert.strictEqual(seededSession._providerComposerReadyAt, stampedAt, 'set once per process generation');
});

// ---------------------------------------------------------------------------------------
// A restored session is not blocked; a plain shell is never blocked; a respawn
// re-arms the gate.
// ---------------------------------------------------------------------------------------
test('a restored session, a plain shell, and a capped session are never blocked', () => {
  const helpers = loadReadyComposerHelpers();
  const blocker = loadBlocker(helpers);

  const restored = { id: RESTORED_SESSION_ID, _providerId: 'claude', _resumeLiveComposerSeenAt: 1_700_000_000_000 };
  assert.strictEqual(blocker(RESTORED_SESSION_ID, restored, Date.now(), { text: 'hello' }), null);

  const stamped = agentSession({ _providerComposerReadyAt: 1_700_000_000_000, _providerComposerReadyGeneration: 7 });
  assert.strictEqual(blocker(SESSION_ID, stamped, Date.now(), { text: 'hello' }), null);

  // A plain shell (and any non-ready-prompt agent) is never gated, even with no composer.
  const shell = { id: SESSION_ID, _providerId: 'shell', ptyProcess: {} };
  const shellBlocker = loadBlocker(helpers, { _remoteTerminalRequiresReadyPrompt: () => false });
  assert.strictEqual(shellBlocker(SESSION_ID, shell, Date.now(), { text: 'ls -la' }), null);
});

test('a respawn re-arms the gate and drops the previous generation\'s fact', () => {
  const helpers = loadReadyComposerHelpers();
  const blocker = loadBlocker(helpers);
  const session = agentSession();
  helpers.mark(session, { seedProvenance: 'live', text: CLAUDE_COMPOSER_FRAME });
  assert.strictEqual(blocker(SESSION_ID, session, Date.now(), { text: 'hello' }), null);

  // The resume/replacement path reserves a new launch-plan generation for the new PTY AND
  // stamps its own launch at the spawn boundary.
  session._launchPlanGeneration = 8;
  session._providerLaunchPendingGeneration = 8;
  assert.strictEqual(blocker(SESSION_ID, session, Date.now(), { text: 'hello' }).error, 'provider_not_ready');
  assert.strictEqual(session._providerComposerReadyAt, undefined, 'the stale stamp is dropped');

  // Its own composer re-opens the gate.
  helpers.mark(session, { seedProvenance: 'live', text: CLAUDE_COMPOSER_FRAME });
  assert.strictEqual(session._providerComposerReadyGeneration, 8);
  assert.strictEqual(blocker(SESSION_ID, session, Date.now(), { text: 'hello' }), null);
});

// ---------------------------------------------------------------------------------------
// The gate covers ONE window: a launch by THIS CTM process that has not
// drawn its composer yet. A session CTM never launched (a survivor PTY reattached after a
// CTM restart, or one adopted from a session host) is never gated, however long it is idle.
// ---------------------------------------------------------------------------------------
test('a session reattached after a CTM restart is NOT gated', () => {
  const helpers = loadReadyComposerHelpers();
  const blocker = loadBlocker(helpers);
  // The survivor: its PTY outlived the CTM that spawned it, so it carries the persisted
  // launch-plan generation but no launch stamp from THIS process, and its in-memory
  // ready-composer fact died with the old process. Idle: it prints nothing new, so nothing
  // can ever earn the fact again — before the fix every submission to it was refused until
  // the 30-minute autosend max age.
  const survivor = {
    id: RESTORED_SESSION_ID,
    _providerId: 'claude',
    ptyProcess: { write() {} },
    status: 'idle',
    _launchPlanGeneration: 7,
    _resumeLiveComposerSeenAt: 0,
  };
  assert.strictEqual(helpers.launchPending(survivor), 0, 'no launch stamp from this process');
  assert.strictEqual(blocker(RESTORED_SESSION_ID, survivor, Date.now(), { text: 'hello' }), null);

  // …while a session THIS process just spawned, with no composer yet, is still refused.
  const spawned = agentSession();
  assert.strictEqual(helpers.launchPending(spawned), 7);
  const refused = blocker(SESSION_ID, spawned, Date.now(), { text: 'hello' });
  assert.strictEqual(refused.error, 'provider_not_ready');
  assert.strictEqual(refused.retryable, true);
});

test('the launch stamp is written at the committed-PTY spawn boundary only', () => {
  // The real hook body, sliced from the shipped server source (server/parts/30-wait-state.js).
  // The composed logical source flattens the module names, so the sandbox carries what the
  // shipped text actually references: `_mediaStore`, `recordSessionDiagnostic`, `serverConfig`.
  const ctx = {
    console, String, Number, Object, Math,
    serverConfig: {},
    _mediaStore: undefined,
    recordSessionDiagnostic: () => {},
    _waitStateFp: { deleteSession: () => {}, set: () => {}, deleteGeneration: () => {}, get: () => null },
    _waitStateDelete: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(
    `${slice('_sessionLaunchGeneration')}\n${slice('_terminalProcessGeneration')}\n`
    + `${slice('_retireResumeGenerationLocalState')}\nthis.retire = _retireResumeGenerationLocalState;`,
    ctx,
  );

  // The per-committed-generation hook (`{ all: true }`, the spawn path's own call) stamps
  // the launch this CTM process just made…
  const spawned = agentSession();
  ctx.retire(spawned, { all: true });
  assert.strictEqual(spawned._providerLaunchPendingGeneration, 7);

  // …and the other caller (server/parts/32-resume-lifecycle.js) passes no options: it is not
  // a spawn and must not arm the gate.
  const resumed = { ...agentSession(), _providerLaunchPendingGeneration: undefined };
  ctx.retire(resumed);
  assert.strictEqual(resumed._providerLaunchPendingGeneration, undefined);

  // The hook's ONLY non-test caller is the session-create commit path. The adopt/reattach
  // path (server/parts/53-restore-task.js) never calls it — which is exactly why a survivor
  // PTY is never gated. (Physical section files, read as buffers: the a4 layer returns ''
  // for 'utf8' reads of a split section, whose code its entry already carries.)
  const provider = fs.readFileSync(path.join(ROOT, 'lib/session-create/provider-process/parts/02-create-provider.js')).toString('utf8');
  assert.match(provider, /_retireResumeGenerationLocalState\(session, \{ all: true \}\)/,
    'the spawn path is the committed-generation hook');
  const adoptPath = fs.readFileSync(path.join(ROOT, 'server/parts/53-restore-task.js')).toString('utf8');
  assert.doesNotMatch(adoptPath, /_retireResumeGenerationLocalState/,
    'the adopt/reattach path must never arm the provider-ready gate');
});

// ---------------------------------------------------------------------------------------
// CTM_PROVIDER_READY_GATE=0 restores today's behaviour; default ON in source.
// ---------------------------------------------------------------------------------------
test('the flag is read through lib/env-flags.js, defaults ON, and 0 restores today', (t) => {
  const previous = process.env.CTM_PROVIDER_READY_GATE;
  t.after(() => {
    if (previous === undefined) delete process.env.CTM_PROVIDER_READY_GATE;
    else process.env.CTM_PROVIDER_READY_GATE = previous;
  });

  // The flag is declared in the shared typed registry (tools/lib-env-flags-core.js) with the
  // source default ON, and read through the canonical accessor -- never a raw process.env read.
  const registered = require('../lib/env-flags').listFlags().find((flag) => flag.name === 'CTM_PROVIDER_READY_GATE');
  assert.ok(registered, 'CTM_PROVIDER_READY_GATE must be registered');
  assert.strictEqual(registered.kind, 'bool');
  assert.strictEqual(registered.default, true);

  const helpers = loadReadyComposerHelpers();
  const blocker = loadBlocker(helpers);
  const session = agentSession();

  delete process.env.CTM_PROVIDER_READY_GATE;
  assert.strictEqual(inputReadiness.providerReadyGateEnabled(), true, 'default ON in source');
  assert.strictEqual(blocker(SESSION_ID, session, Date.now(), { text: 'hello' }).error, 'provider_not_ready');

  process.env.CTM_PROVIDER_READY_GATE = '0';
  assert.strictEqual(inputReadiness.providerReadyGateEnabled(), false);
  assert.strictEqual(blocker(SESSION_ID, session, Date.now(), { text: 'hello' }), null, 'pre-change behavior restored');
});

// ---------------------------------------------------------------------------------------
// The reproduction, in process.
// ---------------------------------------------------------------------------------------
test('in process — a PTY silent for 400 ms, then the alt screen and a composer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const helpers = loadReadyComposerHelpers();
  const blocker = loadBlocker(helpers);
  const session = agentSession();
  const writes = [];
  const retry = loadRetrySeam(blocker, new Map([[SESSION_ID, session]]));
  const submit = () => retry(SESSION_ID, async () => { writes.push({ at: Date.now(), text: 'the phone reply' }); }, 'the phone reply');

  // t+0 — CTM types. Claude Code has not drawn: the mirror's live bytes are empty,
  // so nothing may be written into the PTY.
  const beforeComposer = await submit();
  assert.strictEqual(beforeComposer.ok, false);
  assert.strictEqual(beforeComposer.blocker.error, 'provider_not_ready');
  assert.deepStrictEqual(writes, []);

  // t+400ms — silence on the fake clock. Still nothing has been typed.
  t.mock.timers.tick(400);
  const duringSilence = await submit();
  assert.strictEqual(duringSilence.ok, false);
  assert.deepStrictEqual(writes, [], 'no text is written before the composer');

  // …then the alt screen, then the ready composer.
  const detect = loadTurnFinishedDetection(helpers);
  const frame = ALT_SCREEN + CLAUDE_COMPOSER_FRAME;
  assert.strictEqual(detect(session, frame, { seedProvenance: 'live', source: 'idle-settle' }), true);
  const stampedAt = Number(session._providerComposerReadyAt);
  assert.ok(stampedAt > 0, "stamped on the TUI's own frame");

  // The ready transition re-drives the held submission through the SAME preflight.
  const afterComposer = await submit();
  assert.strictEqual(afterComposer.ok, true);
  assert.strictEqual(writes.length, 1, 'written exactly once, after the composer');
  assert.strictEqual(writes[0].text, 'the phone reply');
  assert.ok(writes[0].at >= stampedAt, 'the write follows the composer stamp');
});

// ---------------------------------------------------------------------------------------
// Reconciliation:
// the stamp answers "has the TUI drawn its input chrome this generation?", NOT "did the turn
// end?". Real Codex paints its composer WITH the live "… • esc to interrupt" status line, so
// gating the submission on `detectTurnFinished` alone made a busy Codex un-typeable — the exact
// refusal this rule forbids, and the red the render lane caught in
// tests/rendering/scenarios/mobile-devtunnel-origin.spec.js:581/:644.
// ---------------------------------------------------------------------------------------

// The frame shape the render lane paints at :581 (cols 100 / rows 30): a cursor-addressed
// repaint of Codex's live status line, no prompt row and no model footer anywhere on screen.
const CODEX_BUSY_STATUS_FRAME = '\x1b[23;2H\x1b[0m\x1b[49m\x1b[K• Working (12s • esc to interrupt)';
// …and the same turn's screen WITH the composer under it, which is what real Codex draws.
const CODEX_COMPOSER_UNDER_BUSY = `› \ngpt-5.6-sol xhigh · ~/ws/project\n${CODEX_BUSY_STATUS_FRAME}`;

test('a live Codex busy status line earns the fact without ending the turn', () => {
  const helpers = loadReadyComposerHelpers();
  const blocker = loadBlocker(helpers);
  const detect = loadTurnFinishedDetection(helpers);
  const session = agentSession({ _providerId: 'codex' });

  // The busy veto is NOT removed — it is why the turn-end verdict is false here.
  assert.strictEqual(codex.detectTurnFinished(CODEX_BUSY_STATUS_FRAME), false);
  assert.strictEqual(codex.detectComposerDrawn(CODEX_BUSY_STATUS_FRAME, { seedProvenance: 'live' }), true);

  // The detector seam still REPORTS the turn-end verdict (idle-notify must not close the turn),
  // and earns the ready-composer fact in the same call.
  assert.strictEqual(detect(session, CODEX_BUSY_STATUS_FRAME, { seedProvenance: 'live', source: 'idle-settle' }), false);
  assert.ok(Number(session._providerComposerReadyAt) > 0, 'the TUI drew its chrome: the fact is stamped');
  assert.strictEqual(session._providerComposerReadyGeneration, 7);
  assert.strictEqual(blocker(SESSION_ID, session, Date.now(), { text: 'hello' }), null,
    'a busy Codex is not a refusal');

  // The composer + busy-line frame (the real mid-turn screen) behaves the same way.
  const withComposer = agentSession({ _providerId: 'codex' });
  assert.strictEqual(detect(withComposer, CODEX_COMPOSER_UNDER_BUSY, { seedProvenance: 'live', source: 'idle-settle' }), false);
  assert.ok(Number(withComposer._providerComposerReadyAt) > 0);
  assert.strictEqual(blocker(SESSION_ID, withComposer, Date.now(), { text: 'hello' }), null);

  // An idle composer is unchanged: finished AND drawn, so the turn closes and the fact is stamped.
  const idle = agentSession({ _providerId: 'codex' });
  assert.strictEqual(detect(idle, '› \ngpt-5.6-sol xhigh · ~/ws/project', { seedProvenance: 'live', source: 'idle-settle' }), true);
  assert.ok(Number(idle._providerComposerReadyAt) > 0);
});

test('a seeded or chrome-less Codex frame never earns the fact', () => {
  const helpers = loadReadyComposerHelpers();
  const blocker = loadBlocker(helpers);
  const detect = loadTurnFinishedDetection(helpers);

  // Seeded content is CTM's own restore paint, not the agent drawing: no stamp, still refused.
  const seeded = agentSession({ _providerId: 'codex' });
  assert.strictEqual(detect(seeded, CODEX_BUSY_STATUS_FRAME, { seedProvenance: 'seed-only', source: 'idle-settle' }), false);
  assert.strictEqual(seeded._providerComposerReadyAt, undefined);
  assert.strictEqual(
    blocker(SESSION_ID, seeded, Date.now(), { text: 'hello' }).error,
    'provider_not_ready',
    'a seed-only viewport is not proof the agent drew',
  );

  // Nothing but prose on screen: neither predicate fires, nothing is stamped, still refused.
  const bare = agentSession({ _providerId: 'codex' });
  assert.strictEqual(detect(bare, 'Running the tests now, one moment please.', { seedProvenance: 'live', source: 'idle-settle' }), false);
  assert.strictEqual(bare._providerComposerReadyAt, undefined);
  assert.strictEqual(blocker(SESSION_ID, bare, Date.now(), { text: 'hello' }).error, 'provider_not_ready');

  // A frame with ONLY the model footer is not a composer either.
  const footerOnly = agentSession({ _providerId: 'codex' });
  assert.strictEqual(detect(footerOnly, 'gpt-5.6-sol xhigh · ~/ws/project', { seedProvenance: 'live', source: 'idle-settle' }), false);
  assert.strictEqual(footerOnly._providerComposerReadyAt, undefined);
  assert.strictEqual(blocker(SESSION_ID, footerOnly, Date.now(), { text: 'hello' }).error, 'provider_not_ready');
});

// ---------------------------------------------------------------------------------------
// The gate decides "composer drawn" at SUBMIT time, from the session's CURRENT
// live PTY tail, instead of only ever reading the idle-settle pass's viewport.
//
// Why (measured): the fact's only producer ran on the idle-settle timer (IDLE_NOTIFY_DELAY_MS
// = 5 s, not reset by status-only paints), while both render tests in
// tests/rendering/scenarios/mobile-devtunnel-origin.spec.js submit as soon as the CLIENT reads
// the session busy (:581) / settled (:644) — 2–5 s in. Every observed failure was a fast
// attempt with the composer (or its busy status line) already on screen. This is an existence
// fact about what this PTY has written, so it needs no timer, no recency window and no
// `_ptySpawnedAt`; the stamp is still written by `_markProviderComposerReady`.
// ---------------------------------------------------------------------------------------
test('a live Codex tail that has drawn its chrome is admitted at submit time', async () => {
  const helpers = loadReadyComposerHelpers();

  // The session's live PTY tail, exactly as the idle-notify chokepoint accumulated the bytes the
  // :581 runner writes: a cursor-addressed busy status paint, no prompt row, no model footer.
  const drawnNow = loadComposerDrawnNow(helpers, { tail: CODEX_BUSY_STATUS_FRAME });
  const blocker = loadBlocker(helpers, { _providerComposerDrawnNow: drawnNow });
  const session = agentSession({ _providerId: 'codex' });
  const writes = [];
  const retry = loadRetrySeam(blocker, new Map([[SESSION_ID, session]]));

  // NO idle-settle pass has run: nothing has stamped the fact yet.
  assert.strictEqual(session._providerComposerReadyAt, undefined);

  const first = await retry(SESSION_ID, async () => { writes.push('typed'); }, 'phone reply');
  assert.strictEqual(first.ok, true, 'the TUI has drawn its chrome: the submission is admitted');
  assert.deepStrictEqual(writes, ['typed'], 'written once, on the frame that proves the chrome is up');
  assert.ok(Number(session._providerComposerReadyAt) > 0, 'the gate stamped the fact itself');
  assert.strictEqual(session._providerComposerReadyGeneration, 7, 'stamped for the launched generation');

  // …and the composer row + model footer (the idle shape) is admitted the same way.
  const composerHelpers = loadReadyComposerHelpers();
  const composerDrawnNow = loadComposerDrawnNow(composerHelpers, { tail: '› \ngpt-5.6-sol xhigh · ~/ws/project' });
  const composerSession = agentSession({ _providerId: 'codex' });
  const composerBlocker = loadBlocker(composerHelpers, { _providerComposerDrawnNow: composerDrawnNow });
  assert.strictEqual(composerBlocker(SESSION_ID, composerSession, Date.now(), { text: 'hello' }), null);
  assert.ok(Number(composerSession._providerComposerReadyAt) > 0);

  // Counterfactual — the gate as shipped before the fix: `_providerComposerDrawnNow` does not
  // exist there, so this is `loadBlocker` with the seam left at its default `() => false`, i.e. the
  // pre-change refusal, reached with the very same tail that the two assertions above just admitted
  // on. That refusal is the 400 `provider_not_ready` the render spec hit on its fast attempts.
  const preFixHelpers = loadReadyComposerHelpers();
  const preFixBlocker = loadBlocker(preFixHelpers);
  const preFixDrawnNow = loadComposerDrawnNow(preFixHelpers, { tail: CODEX_BUSY_STATUS_FRAME });
  // (On a throwaway session: the producer stamps the fact as its side effect, and this
  // counterfactual is about the gate NOT consulting it at all.)
  assert.strictEqual(preFixDrawnNow(agentSession({ _providerId: 'codex' })), true,
    'the same tail really does read as drawn');
  const preFixSession = agentSession({ _providerId: 'codex' });

  assert.strictEqual(preFixSession._providerComposerReadyAt, undefined);
  assert.strictEqual(
    preFixBlocker(SESSION_ID, preFixSession, Date.now(), { text: 'hello' }).error,
    'provider_not_ready',
  );
  assert.strictEqual(preFixSession._providerComposerReadyAt, undefined, 'and nothing is stamped');
});

test('an undrawn live tail is still refused provider_not_ready', () => {
  // Nothing on screen but prose: the PTY has written, but nothing that is input chrome.
  const proseHelpers = loadReadyComposerHelpers();
  const proseSession = agentSession({ _providerId: 'codex' });
  const proseBlocker = loadBlocker(proseHelpers, {
    _providerComposerDrawnNow: loadComposerDrawnNow(proseHelpers, { tail: 'Running the tests now, one moment please.' }),
  });
  assert.strictEqual(proseBlocker(SESSION_ID, proseSession, Date.now(), { text: 'hello' }).error, 'provider_not_ready');
  assert.strictEqual(proseSession._providerComposerReadyAt, undefined);

  // The model footer ALONE is not a composer (same shape rule as the detector).
  const footerHelpers = loadReadyComposerHelpers();
  const footerSession = agentSession({ _providerId: 'codex' });
  const footerBlocker = loadBlocker(footerHelpers, {
    _providerComposerDrawnNow: loadComposerDrawnNow(footerHelpers, { tail: 'gpt-5.6-sol xhigh · ~/ws/project' }),
  });
  assert.strictEqual(footerBlocker(SESSION_ID, footerSession, Date.now(), { text: 'hello' }).error, 'provider_not_ready');
  assert.strictEqual(footerSession._providerComposerReadyAt, undefined);

  // NO live bytes at all — which is what a seed-only screen looks like from this channel: CTM's
  // restored scrollback is painted into the headless MIRROR as a seed (`{ seed: true }`,
  // lib/headless-term-service) and never travels through the PTY, so the live tail stays empty
  // and the gate has nothing to admit on. (The detector's own `seed-only` veto is what keeps the
  // mirror path honest — pinned above and again here.)
  assert.strictEqual(codex.detectComposerDrawn(CODEX_COMPOSER_UNDER_BUSY, { seedProvenance: 'seed-only' }), false);
  const seededHelpers = loadReadyComposerHelpers();
  const seededSession = agentSession({ _providerId: 'codex' });
  const seededBlocker = loadBlocker(seededHelpers, {
    _providerComposerDrawnNow: loadComposerDrawnNow(seededHelpers, { tail: '' }),
  });
  assert.strictEqual(seededBlocker(SESSION_ID, seededSession, Date.now(), { text: 'hello' }).error, 'provider_not_ready');
  assert.strictEqual(seededSession._providerComposerReadyAt, undefined);

  // A provider with no `detectComposerDrawn` keeps today's behaviour: the gate never admits early
  // on its live tail (only the composer predicate's existence changes anything).
  const claudeHelpers = loadReadyComposerHelpers();
  const claudeSession = agentSession();
  const claudeBlocker = loadBlocker(claudeHelpers, {
    _providerComposerDrawnNow: loadComposerDrawnNow(claudeHelpers, { tail: CODEX_BUSY_STATUS_FRAME }),
  });
  assert.strictEqual(claudeBlocker(SESSION_ID, claudeSession, Date.now(), { text: 'hello' }).error, 'provider_not_ready');
});

// ---------------------------------------------------------------------------------------
//
// A codex session can resume and be declared ready optimistically, then paint its "Hooks need review"
// startup menu. The gate's provider-launch clause answered `provider_not_ready` ("The agent is still
// starting…") forever, because a composer can never be drawn while the menu is up, and the truthful
// `session_waiting_for_approval` below it was unreachable. The gate now reads the live screen before
// refusing.
// ---------------------------------------------------------------------------------------

test('launch pending + a codex hooks menu on the live screen refuses as session_waiting_for_approval', () => {
  const helpers = loadReadyComposerHelpers();
  const blockingNow = loadBlockingPromptNow({ tail: CODEX_HOOKS_MENU });
  const blocker = loadBlocker(helpers, {
    _providerComposerDrawnNow: loadComposerDrawnNow(helpers, { tail: CODEX_HOOKS_MENU }),
    _providerBlockingPromptNow: blockingNow,
  });
  const session = agentSession({ _providerId: 'codex' });

  // The composer read agrees the menu is NOT a composer (the launch stamp never clears), so the
  // provider clause is armed -- and that is exactly why the screen must be consulted.
  assert.strictEqual(session._providerLaunchPendingGeneration, 7);
  assert.strictEqual(session._providerComposerReadyAt, undefined);

  const refusal = blocker(SESSION_ID, session, Date.now(), { text: 'hello' });
  // Before the fix this read `provider_not_ready`: the launch clause returned before the waiting
  // check was ever reached.
  assert.strictEqual(refusal.error, 'session_waiting_for_approval');
  assert.strictEqual(refusal.reason, 'choice');
  assert.strictEqual(refusal.retryable, false, 'a blocking prompt is not auto-resendable');
  assert.strictEqual(
    refusal.message,
    'Codex is asking you to review its hooks. Open the session and choose an option, then send again.',
  );
  // The gate recognized the menu; it did NOT answer/trust/skip it and did NOT stamp the
  // ready-composer fact for it.
  assert.strictEqual(session._providerComposerReadyAt, undefined);
  assert.strictEqual(session._waitingForInput, undefined, 'the gate never writes _waitingForInput');
});

test('launch pending + a drawn codex composer is admitted (unchanged)', () => {
  const helpers = loadReadyComposerHelpers();
  const blockingNow = loadBlockingPromptNow({ tail: CODEX_READY_COMPOSER });
  // The real read returns null on a composer screen.
  assert.strictEqual(blockingNow(agentSession({ _providerId: 'codex' })), null);
  const blocker = loadBlocker(helpers, {
    _providerComposerDrawnNow: loadComposerDrawnNow(helpers, { tail: CODEX_READY_COMPOSER }),
    _providerBlockingPromptNow: blockingNow,
  });
  const session = agentSession({ _providerId: 'codex' });
  assert.strictEqual(blocker(SESSION_ID, session, Date.now(), { text: 'hello' }), null);
  assert.ok(Number(session._providerComposerReadyAt) > 0, 'the drawn composer still earns the fact');
});

test('launch pending + a blank or partial startup paint is still provider_not_ready (unchanged)', () => {
  const helpers = loadReadyComposerHelpers();
  // A blank live tail: the real read fails closed to null.
  assert.strictEqual(loadBlockingPromptNow({ tail: '' })(agentSession({ _providerId: 'codex' })), null);
  // A partial paint (title only, no options/footer): not a complete menu -> null.
  assert.strictEqual(
    loadBlockingPromptNow({ tail: CODEX_PARTIAL_STARTUP })(agentSession({ _providerId: 'codex' })),
    null,
  );
  // Prose that is not a widget at all -> null.
  assert.strictEqual(
    loadBlockingPromptNow({ tail: 'Running the tests now, one moment please.' })(agentSession({ _providerId: 'codex' })),
    null,
  );

  const blocker = loadBlocker(helpers, {
    _providerBlockingPromptNow: loadBlockingPromptNow({ tail: CODEX_PARTIAL_STARTUP }),
  });
  const refusal = blocker(SESSION_ID, agentSession({ _providerId: 'codex' }), Date.now(), { text: 'hello' });
  assert.strictEqual(refusal.error, 'provider_not_ready');
  assert.strictEqual(refusal.retryable, true);
});

test('a latched choice wait wins over the launch clause', () => {
  const helpers = loadReadyComposerHelpers();
  // Both would fire: the launch is pending with no composer, AND a blocking wait is latched. The
  // latched wait must be the answer -- on base the launch clause returned first.
  // The latch now has to be corroborated by the SAME live read the launch clause
  // uses, so this test hands it the screen it latched on -- codex's still-live "Hooks need review"
  // menu. With the prompt really on the tail the latch is the answer, exactly as before.
  const blocker = loadBlocker(helpers, {
    _isServerWaitingForInput: () => true,
    _standupWaitingReason: () => 'choice',
    _standupIsBlockingWaitingReason: () => true,
    _providerBlockingPromptNow: loadBlockingPromptNow({ tail: CODEX_HOOKS_MENU }),
  });
  const session = agentSession({ _providerId: 'codex' });
  const refusal = blocker(SESSION_ID, session, Date.now(), { text: 'hello' });
  assert.strictEqual(refusal.error, 'session_waiting_for_approval');
  assert.strictEqual(refusal.reason, 'choice');
  assert.match(refusal.message, /waiting for an approval or choice/);
  assert.strictEqual(refusal.retryable, false, 'a latched blocking wait is not auto-resendable');

  // A non-blocking latched wait (e.g. 'input') does NOT pre-empt the provider clause.
  const nonBlocking = loadBlocker(helpers, {
    _isServerWaitingForInput: () => true,
    _standupWaitingReason: () => 'input',
    _standupIsBlockingWaitingReason: () => false,
  });
  assert.strictEqual(
    nonBlocking(SESSION_ID, agentSession({ _providerId: 'codex' }), Date.now(), { text: 'hello' }).error,
    'provider_not_ready',
  );
});

test('a latched wait whose prompt has left the screen falls through to the retryable launch refusal', () => {
  const helpers = loadReadyComposerHelpers();
  // The incident's own shape one screen later: `_waitingForInputReason` is latched `choice` from an
  // earlier frame, the launch is still pending, and codex has moved on -- the tail holds no blocking
  // prompt at all (`_providerBlockingPromptNow` -> null). Refusing non-retryably here would tell the
  // owner to answer a prompt that is not there, with no re-drive path.
  const blocker = loadBlocker(helpers, {
    _isServerWaitingForInput: () => true,
    _standupWaitingReason: () => 'choice',
    _standupIsBlockingWaitingReason: () => true,
    // A tail with neither a dialog nor a widget: codex repainted its chrome.
    _providerBlockingPromptNow: loadBlockingPromptNow({ tail: CODEX_READY_COMPOSER }),
  });
  const session = agentSession({ _providerId: 'codex' });
  assert.strictEqual(session._providerLaunchPendingGeneration, 7, 'the launch is still pending');
  const refusal = blocker(SESSION_ID, session, Date.now(), { text: 'hello' });
  assert.strictEqual(refusal.error, 'provider_not_ready', 'the stale latch does not outrank the launch clause');
  assert.strictEqual(refusal.reason, 'provider_not_ready');
  assert.strictEqual(refusal.retryable, true, 'the refusal keeps base retryability — it is re-driven on ready');
});

test('outside a pending launch the latch keeps base behaviour', () => {
  const helpers = loadReadyComposerHelpers();
  // No pending launch (the session was reattached or the generation settled): nothing here changes --
  // the latch is the only evidence CTM has, so it is the answer, retryable or not, even though
  // this read finds no prompt on the tail.
  const blocker = loadBlocker(helpers, {
    _isServerWaitingForInput: () => true,
    _standupWaitingReason: () => 'choice',
    _standupIsBlockingWaitingReason: () => true,
    _providerBlockingPromptNow: () => null,
  });
  const session = agentSession({ _providerId: 'codex', _providerLaunchPendingGeneration: 0 });
  const refusal = blocker(SESSION_ID, session, Date.now(), { text: 'hello' });
  assert.strictEqual(refusal.error, 'session_waiting_for_approval');
  assert.strictEqual(refusal.reason, 'choice');
  assert.strictEqual(refusal.retryable, false, 'the latched approval body is never auto-resendable');
});

test('the latched auto-mode notice refusal is not auto-resendable either', () => {
  const helpers = loadReadyComposerHelpers();
  const blocker = loadBlocker(helpers, {
    _isServerWaitingForInput: () => true,
    _standupWaitingReason: () => 'notice',
    _standupIsBlockingWaitingReason: () => true,
    _providerBlockingPromptNow: () => null,
  });
  const refusal = blocker(SESSION_ID, agentSession({ _providerId: 'codex', _providerLaunchPendingGeneration: 0 }),
    Date.now(), { text: 'hello' });
  assert.strictEqual(refusal.error, 'session_waiting_on_notice');
  assert.match(refusal.message, /auto-mode notice/);
  assert.strictEqual(refusal.retryable, false, 'symmetry with the approval body — the owner must act');
});

test('the gate requests the wait-state reconcile once per refusal and never writes _waitingForInput', () => {
  const helpers = loadReadyComposerHelpers();
  const blockingNow = loadBlockingPromptNow({ tail: CODEX_HOOKS_MENU });
  const reconciles = [];
  const blocker = loadBlocker(helpers, {
    _providerComposerDrawnNow: loadComposerDrawnNow(helpers, { tail: CODEX_HOOKS_MENU }),
    _providerBlockingPromptNow: blockingNow,
    _requestBlockingPromptWaitReconcile: (sessionId) => { reconciles.push(sessionId); },
  });
  const session = agentSession({ _providerId: 'codex' });

  const first = blocker(SESSION_ID, session, Date.now(), { text: 'hello' });
  assert.strictEqual(first.error, 'session_waiting_for_approval');
  assert.deepStrictEqual(reconciles, [SESSION_ID], 'exactly one reconcile request per refusal');
  assert.strictEqual(session._waitingForInput, undefined, 'the gate is never a writer of the field');

  // The phone re-mints: each refusal asks again (the reconcile itself is single-flight/idempotent).
  blocker(SESSION_ID, session, Date.now(), { text: 'hello' });
  assert.strictEqual(reconciles.length, 2);
  assert.strictEqual(session._waitingForInput, undefined);
});

// ---------------------------------------------------------------------------------------
// Trust/update STALENESS.
//
// The tail is a rolling ~4 KB window: prose the owner answered survives in it long after codex
// repainted its composer, and `detectCodexStartupDialog` keeps naming it. Believing that match
// answers the gate with a NON-retryable `session_waiting_for_approval` for a prompt that is not on
// screen — the same shape, one screen later. These frames are synthetic fixtures of the shapes
// involved: the trust prose with the dialog's own option rows + codex's idle composer painted below
// it (stale), the trust prose alone (live), and an update offer followed by a full-screen erase
// (repainted away).
// ---------------------------------------------------------------------------------------
const CODEX_TRUST_PROSE_LIVE = [
  'Do you trust the contents of this directory?',
  '',
  '› 1. Yes, continue',
  '  2. No, exit',
].join('\n');

const CODEX_TRUST_PROSE_STALE = [
  'Do you trust the contents of this directory?',
  '',
  '› ',
  'gpt-5.6-sol xhigh · ~/ws/project',
].join('\n');

const CODEX_UPDATE_PROSE_REPAINTED = [
  'Update now with brew upgrade codex',
  'Skip until next version',
  '\x1b[2J',
  'Starting codex…',
].join('\n');

test('a live trust dialog is still a blocking prompt', () => {
  const blockingNow = loadBlockingPromptNow({ tail: CODEX_TRUST_PROSE_LIVE });
  const now = blockingNow({ id: SESSION_ID, _providerId: 'codex' });
  assert.ok(now, 'the prose is on the last painted frame — nothing repainted it away');
  assert.strictEqual(now.kind, 'trust');
  assert.strictEqual(now.message,
    'Codex is asking whether to trust this folder. Open the session and answer it, then send again.');
});

test('stale trust prose above codex\'s own composer is refused as provider_not_ready', () => {
  const helpers = loadReadyComposerHelpers();
  const blockingNow = loadBlockingPromptNow({ tail: CODEX_TRUST_PROSE_STALE });
  // The read itself: the composer painted BELOW the prose means the dialog was answered.
  assert.strictEqual(blockingNow({ id: SESSION_ID, _providerId: 'codex' }), null);
  const blocker = loadBlocker(helpers, { _providerBlockingPromptNow: blockingNow });
  const refusal = blocker(SESSION_ID, agentSession({ _providerId: 'codex' }), Date.now(), { text: 'hello' });
  assert.strictEqual(refusal.error, 'provider_not_ready', 'NOT session_waiting_for_approval — nothing is on screen');
  assert.strictEqual(refusal.retryable, true, 'and it is re-driven once the composer is real');
});

test('trust prose the terminal has since repainted away is scrollback, not a prompt', () => {
  const blockingNow = loadBlockingPromptNow({ tail: CODEX_UPDATE_PROSE_REPAINTED });
  assert.strictEqual(blockingNow({ id: SESSION_ID, _providerId: 'codex' }), null,
    'a later full-screen erase (ESC[2J) means the offer is gone; the frame names no dialog');
});

// ---------------------------------------------------------------------------------------
// Part 2: a QUEUED/RETRIED re-drive runs
// LATER than the send that created it, so the screen it was refused against may be gone. Before
// typing, `_retryBlockedSubmissionDelivery` now asks the session's live tail two questions — is a
// blocking prompt up, and is the provider's OWN composer the thing on the tail — and parks the row
// (no bytes, still blocked, re-arms on the next autosend tick) when either says no.
//
// The observed defect: the first phone `/config` opened a settings panel; the re-drive typed the
// second copy into the panel's search box. The fixtures below are synthetic frames of the shapes
// involved: a panel with no composer (the defect), codex's own composer row + model footer, the busy
// status line it paints mid-turn (busy is never a refusal), and its blocking hooks menu — read
// through the SHIPPED readers (`_providerComposerOnTailNow` / `_providerBlockingPromptNow`) so nothing
// here is a copy.
// ---------------------------------------------------------------------------------------
const CODEX_PANEL_FRAME = ['Settings', '', 'Search: /config', '  Providers', '  Models'].join('\n');
const CODEX_IDLE_COMPOSER = '› \ngpt-5.6-sol xhigh · ~/ws/project';
const CODEX_COMPOSER_BUSY = '⏺ A synthetic assistant line for this frame.\n› \ngpt-5.6-sol xhigh · ~/ws/project\n• Working (12s • esc to interrupt)';

// A re-drive whose ownership preflight PASSES: launched, not latched, no resume gate — the only
// refusal left is the part-2 screen guard, so these tests isolate exactly what part 2 added.
function resendSession(overrides = {}) {
  return agentSession({ _providerId: 'codex', _providerLaunchPendingGeneration: 0, ...overrides });
}

test('a queued resend with a panel on screen writes 0 bytes and stays blocked', async () => {
  const helpers = loadReadyComposerHelpers();
  const panelBlocking = loadBlockingPromptNow({ tail: CODEX_PANEL_FRAME });
  const panelOnTail = loadComposerOnTailNow({ tail: CODEX_PANEL_FRAME });
  // The panel is genuinely not the composer, and genuinely not a blocking prompt: the guard's only
  // reason to refuse is the missing composer.
  assert.strictEqual(codex.detectComposerDrawn(CODEX_PANEL_FRAME, { seedProvenance: 'live' }), false);
  assert.strictEqual(panelBlocking({ id: SESSION_ID, _providerId: 'codex' }), null);

  const blocker = loadBlocker(helpers, { _providerBlockingPromptNow: panelBlocking });
  const session = resendSession();
  assert.strictEqual(blocker(SESSION_ID, session, Date.now(), { text: '/config' }), null,
    'the ownership preflight passes — part 2 is the only refusal in play');

  const writes = [];
  const retry = loadRetrySeam(blocker, new Map([[SESSION_ID, session]]), {
    providerWaiting: { _providerBlockingPromptNow: panelBlocking, _providerComposerOnTailNow: panelOnTail },
  });
  const res = await retry(SESSION_ID, async () => { writes.push('/config'); }, '/config');
  assert.strictEqual(res.ok, false, 'a panel is not the agent composer');
  assert.strictEqual(res.blocker.error, 'provider_not_ready');
  assert.strictEqual(res.blocker.reason, 'provider_not_ready');
  assert.strictEqual(res.blocker.retryable, true, 'retryable: the row re-arms on the next autosend tick');
  assert.deepStrictEqual(writes, [], '0 bytes into the panel’s search box');
  assert.deepStrictEqual(
    retry.diagnostics.map((d) => d.kind),
    ['remote-terminal-resend-parked'],
    'the hold is reported, not silent',
  );
});

test('a queued resend with a blocking prompt up is refused non-retryably, 0 bytes', async () => {
  const helpers = loadReadyComposerHelpers();
  const hooksBlocking = loadBlockingPromptNow({ tail: CODEX_HOOKS_MENU });
  assert.ok(hooksBlocking({ id: SESSION_ID, _providerId: 'codex' }), 'the hooks menu is a blocking prompt');

  const blocker = loadBlocker(helpers, { _providerBlockingPromptNow: hooksBlocking });
  const session = resendSession();
  const writes = [];
  const retry = loadRetrySeam(blocker, new Map([[SESSION_ID, session]]), {
    providerWaiting: { _providerBlockingPromptNow: hooksBlocking, _providerComposerOnTailNow: loadComposerOnTailNow({ tail: CODEX_HOOKS_MENU }) },
  });
  const res = await retry(SESSION_ID, async () => { writes.push('/config'); }, '/config');
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.blocker.error, 'session_waiting_for_approval', 'the owner must answer the prompt');
  assert.strictEqual(res.blocker.retryable, false, 'none of this is a reload’s job');
  assert.deepStrictEqual(writes, [], 'no bytes while a menu owns the screen');
});

test('the same resend with the composer drawn types exactly once', async () => {
  for (const [label, frame] of [['idle composer', CODEX_IDLE_COMPOSER], ['busy composer', CODEX_COMPOSER_BUSY]]) {
    const helpers = loadReadyComposerHelpers();
    const session = resendSession();
    const writes = [];
    const retry = loadRetrySeam(loadBlocker(helpers), new Map([[SESSION_ID, session]]), {
      providerWaiting: {
        _providerBlockingPromptNow: loadBlockingPromptNow({ tail: frame }),
        _providerComposerOnTailNow: loadComposerOnTailNow({ tail: frame }),
      },
    });
    assert.strictEqual(loadComposerOnTailNow({ tail: frame })({ id: SESSION_ID, _providerId: 'codex' }), true, label);
    const res = await retry(SESSION_ID, async () => { writes.push('/config'); }, '/config');
    assert.strictEqual(res.ok, true, `${label}: the composer is on screen, so the resend is admitted`);
    assert.deepStrictEqual(writes, ['/config'], `${label}: typed exactly once`);
  }
});

test('a provider with no composer reader keeps today’s behaviour (never blocked forever)', async () => {
  const helpers = loadReadyComposerHelpers();
  // claude-code publishes no `detectComposerDrawn`, so the raw tail read answers null: no opinion,
  // no guard — the pre-part-2 delivery stands rather than the row being parked forever.
  assert.strictEqual(loadComposerOnTailNow({ providers: { claude }, tail: CLAUDE_COMPOSER_FRAME })({ id: SESSION_ID, _providerId: 'claude' }), null);

  const writes = [];
  const retry = loadRetrySeam(loadBlocker(helpers), new Map([[SESSION_ID, resendSession({ _providerId: 'claude' })]]), {
    providerWaiting: { _providerComposerOnTailNow: loadComposerOnTailNow({ providers: { claude }, tail: CLAUDE_COMPOSER_FRAME }) },
  });
  const res = await retry(SESSION_ID, async () => { writes.push('typed'); }, 'phone reply');
  assert.strictEqual(res.ok, true, 'no reader → no guard → today’s behaviour');
  assert.deepStrictEqual(writes, ['typed']);

  // A reader that THROWS is reported and also degrades to "no opinion" — a detector fault must never
  // park a session’s mail forever.
  const writes2 = [];
  const retry2 = loadRetrySeam(loadBlocker(helpers), new Map([[SESSION_ID, resendSession()]]), {
    providerWaiting: { _providerComposerOnTailNow: () => { throw new Error('detector exploded'); } },
  });
  const res2 = await retry2(SESSION_ID, async () => { writes2.push('typed'); }, 'phone reply');
  assert.strictEqual(res2.ok, true);
  assert.deepStrictEqual(writes2, ['typed']);
});

test('the guard lives ONLY on the queued re-drive, never on the owner’s first direct send', () => {
  const retryBody = slice('_retryBlockedSubmissionDelivery');
  assert.match(retryBody, /_queueResendScreenRefusal\(session\)/, 'the re-drive consults the screen guard');
  assert.match(retryBody, /await deliver\(\)/, '…and still delivers when the screen is the composer');

  // The owner’s first, direct HTTP/WS send ("busy is never a refusal", 14-record-runtime.js:461) does
  // not name the guard: a direct send is admitted by the ownership preflight alone.
  const directSource = fs.readFileSync(path.join(ROOT, 'lib/api/remote-sessions/parts/01-functions.js'), 'utf8');
  assert.ok(directSource.includes('_sendRemoteTerminalSubmission'), 'reading the right file');
  assert.ok(!directSource.includes('_queueResendScreenRefusal'), 'the direct send path never consults the part-2 guard');
  assert.ok(!directSource.includes('_providerComposerOnTailNow'), 'and never names the raw tail reader');
  // …nor does the ownership preflight itself: the guard is the re-drive seam’s own step.
  assert.ok(!slice('_remoteTerminalSubmissionBlocker').includes('_queueResendScreenRefusal'));
});

// ---------------------------------------------------------------------------------------
// The client-visible
// `resume-input-ready` readiness edge is published from the READY-COMPOSER fact --
// `_markProviderComposerReady` (server/parts/29-provider-waiting.js), "the CLI drew its own composer
// and accepts input" -- NOT from a bare first-PTY-output phase: a single frame must not release the
// gate; only a genuine ready-composer detection may. The earlier call site in 14-record-runtime.js was
// reverted for exactly this.
//
// The publisher under test is the REAL `_publishInputReadyEdge`, and the resume producer is the REAL
// `_publishResumeLifecycle` driven to its READY phase -- so both producers really share the
// once-per-generation guard. `terminalTail.broadcastToSession` is stubbed to a spy (`broadcastToSession`
// in the composed logical source); every other dependency is an inert stub. `_resumeLifecycleActive`
// is the REAL predicate, under the production default `RESUME_LIFECYCLE_V2_ENABLED === true`.
// ---------------------------------------------------------------------------------------
const RESUME_PHASE = require('../lib/resume-attempt-state').RESUME_PHASE;
const RESUME_TERMINAL_PHASES = [RESUME_PHASE.READY, RESUME_PHASE.BLOCKED, RESUME_PHASE.EXITED, RESUME_PHASE.CANCELLED];

function loadInputReadyEdgeProducer({ broadcast, onReport } = {}) {
  const sent = [];
  const ctx = {
    console, Date, Number, String, Boolean, Object, Math, JSON, Array,
    inputReadiness,
    recordSessionDiagnostic: () => {},
    idleNotifyState: new Map(),
    getStateDetector: () => null,
    _providerIdFromCmd: () => '',
    broadcastToSession: broadcast || ((sessionId, session, message) => { sent.push({ sessionId, message }); }),
    errorSink: { report: (label, error, detail) => { if (typeof onReport === 'function') onReport(label, error, detail); } },
    broadcastSessionList: () => {},
    _serverStartedAt: 1_700_000_000_000,
    RESUME_PHASE,
    RESUME_TERMINAL_PHASES,
    RESUME_LIFECYCLE_V2_ENABLED: true,
    RESUME_PROMPT_FIRST_ENABLED: false,
    normalizeAgentType: (value) => String(value || ''),
    detectAgentType: () => '',
    _resumeWireProgressFields: () => ({}),
    _recordLifecycleWakePromptReady: () => {},
    _releaseResumeStormBudgetIfHeld: () => {},
    _clearLegacyResumeTimers: () => {},
    _retireResumeGenerationLocalState: () => {},
    _persistResumeWakePhases: () => {},
    _logResumeOutcome: () => {},
    _maybeAutoAnswerCodexUpdateDialog: () => null,
    _maybeAutoAnswerResumePrompt: () => null,
    _resumeLifecycleCoordinator: { dispose: () => {} },
    _resumeAttemptTracker: { noteFrame: () => {}, ready: () => {} },
    // The module object `_markProviderComposerReady` reaches through, wired to the REAL functions
    // after the sandbox runs (the shipped wiring, not a copy).
    resumeLifecycle: { _resumeLifecycleActive: null, _publishInputReadyEdge: null },
  };
  vm.createContext(ctx);
  vm.runInContext(
    `${slice('_providerComposerReadyGeneration')}\n${slice('_providerComposerReadyAt')}\n`
    + `${slice('_providerLaunchPendingGeneration')}\n${slice('_markProviderComposerReady')}\n`
    + `${slice('_resumeLifecycleActive')}\n${slice('_publishInputReadyEdge')}\n`
    + `${slice('_publishResumeLifecycle')}\n`
    + 'this.mark = _markProviderComposerReady;'
    + ' this.publishResumeLifecycle = _publishResumeLifecycle;'
    + ' this.publishInputReadyEdge = _publishInputReadyEdge;'
    + ' this.resumeLifecycleActive = _resumeLifecycleActive;',
    ctx,
  );
  ctx.resumeLifecycle._resumeLifecycleActive = ctx.resumeLifecycleActive;
  ctx.resumeLifecycle._publishInputReadyEdge = ctx.publishInputReadyEdge;
  return {
    mark: ctx.mark,
    publishResumeLifecycle: ctx.publishResumeLifecycle,
    publishInputReadyEdge: ctx.publishInputReadyEdge,
    edges: () => sent.filter((entry) => entry.message.type === 'resume-input-ready').map((entry) => entry.message),
  };
}

test('a FRESH launch publishes exactly one readiness edge, from the composer fact', () => {
  const producer = loadInputReadyEdgeProducer();
  const session = agentSession({ _providerId: 'claude' });

  assert.deepStrictEqual(producer.edges(), [], 'no edge before the CLI has drawn its composer');

  assert.strictEqual(
    producer.mark(session, { seedProvenance: 'live', text: CLAUDE_COMPOSER_FRAME, source: 'idle-settle' }),
    true,
  );
  const edges = producer.edges();
  assert.strictEqual(edges.length, 1, 'exactly one edge once the composer is drawn');
  assert.strictEqual(edges[0].type, 'resume-input-ready');
  assert.strictEqual(edges[0].id, SESSION_ID);
  assert.strictEqual(edges[0].generation, 7, 'names the launched generation');
  assert.strictEqual(edges[0].reason, 'idle-settle', 'carries the source that earned the fact');

  // The fact is set once per process generation, so a second mark publishes nothing more.
  assert.strictEqual(
    producer.mark(session, { seedProvenance: 'live', text: CLAUDE_COMPOSER_FRAME, source: 'idle-settle' }),
    false,
  );
  assert.strictEqual(producer.edges().length, 1, 'a second mark is a no-op');
});

test('a resume-active session emits nothing from the composer fact', () => {
  const producer = loadInputReadyEdgeProducer();
  const session = agentSession({
    _providerId: 'claude',
    _resumeAttemptState: { phase: RESUME_PHASE.STREAMING }, // a resume attempt is live
  });

  assert.strictEqual(
    producer.mark(session, { seedProvenance: 'live', text: CLAUDE_COMPOSER_FRAME, source: 'idle-settle' }),
    true,
    'the ready-composer fact is still recorded',
  );
  assert.deepStrictEqual(producer.edges(), [], 'a live resume owns its own emission and timing');

  // The resume READY transition publishes exactly one edge through the SAME shared publisher.
  session._resumeAttemptState.phase = RESUME_PHASE.READY;
  producer.publishResumeLifecycle(
    session,
    { generation: 9, phase: RESUME_PHASE.READY },
    { reason: 'INPUT_READY', at: 4_242 },
  );
  const edges = producer.edges();
  assert.strictEqual(edges.length, 1, 'the resume producer emits exactly one');
  assert.strictEqual(edges[0].generation, 9);
  assert.strictEqual(edges[0].id, SESSION_ID);
  assert.strictEqual(edges[0].inputReadyAt, 4_242);
  assert.strictEqual(edges[0].reason, 'INPUT_READY');
});

test('a respawned generation publishes one new edge for the new generation', () => {
  const producer = loadInputReadyEdgeProducer();
  const session = agentSession({ _providerId: 'claude' });

  producer.mark(session, { seedProvenance: 'live', text: CLAUDE_COMPOSER_FRAME, source: 'idle-settle' });
  assert.deepStrictEqual(producer.edges().map((edge) => edge.generation), [7]);

  // The resume/replacement path reserves a new launch-plan generation for the new PTY.
  session._launchPlanGeneration = 8;
  assert.strictEqual(
    producer.mark(session, { seedProvenance: 'live', text: CLAUDE_COMPOSER_FRAME, source: 'idle-settle' }),
    true,
    'the new process generation re-earns the fact',
  );
  assert.deepStrictEqual(producer.edges().map((edge) => edge.generation), [7, 8], 'one edge per generation');
});

test('a throwing broadcast is reported and never breaks the ready-composer fact', () => {
  const reports = [];
  const producer = loadInputReadyEdgeProducer({
    broadcast: () => { throw new Error('socket gone'); },
    onReport: (label, error, detail) => reports.push({ label, message: error.message, detail }),
  });
  const session = agentSession({ _providerId: 'claude' });

  // The publisher fails closed on the wire, but `_markProviderComposerReady` still records the fact
  // and reports true -- a broadcast fault must never cost the session its readiness.
  assert.strictEqual(
    producer.mark(session, { seedProvenance: 'live', text: CLAUDE_COMPOSER_FRAME, source: 'idle-settle' }),
    true,
  );
  assert.ok(Number(session._providerComposerReadyAt) > 0, 'the fact is stamped');
  assert.deepStrictEqual(reports.map((entry) => entry.label), ['resume-input-ready:broadcast']);
  assert.strictEqual(reports[0].message, 'socket gone');
  // The detail object is created inside the sandbox realm, so compare its fields (a cross-realm
  // `deepStrictEqual` on the object itself would fail on the prototype).
  assert.strictEqual(reports[0].detail.sessionId, SESSION_ID);
});

test('unlisted shapes: the shared publisher guards before it broadcasts', () => {
  const producer = loadInputReadyEdgeProducer();
  const session = agentSession({ _providerId: 'claude' });

  // No usable generation (a session that never reserved one): refused, nothing on the wire.
  assert.strictEqual(producer.publishInputReadyEdge(session, 0, 'provider-ready-composer', 1), false);
  assert.strictEqual(producer.publishInputReadyEdge(session, undefined, 'provider-ready-composer', 1), false);
  // A session object with no id: refused, nothing on the wire.
  assert.strictEqual(producer.publishInputReadyEdge({}, 7, 'provider-ready-composer', 1), false);
  assert.strictEqual(producer.publishInputReadyEdge(null, 7, 'provider-ready-composer', 1), false);
  assert.deepStrictEqual(producer.edges(), [], 'no edge for any refused shape');

  // A valid call broadcasts once, and a repeat for the SAME generation is a no-op (whichever
  // producer calls it).
  assert.strictEqual(producer.publishInputReadyEdge(session, 7, 'INPUT_READY', 1), true);
  assert.strictEqual(producer.publishInputReadyEdge(session, 7, 'INPUT_READY', 2), false);
  assert.strictEqual(producer.edges().length, 1);
  assert.strictEqual(producer.edges()[0].generation, 7);
});

test('the fresh-launch producer is 29-provider-waiting and 14-record-runtime is no longer one', () => {
  // The composer fact is the ONLY fresh-launch producer, and it reaches the shared publisher.
  const waiting = fs.readFileSync(path.join(ROOT, 'server/parts/29-provider-waiting.js'), 'utf8');
  assert.match(waiting, /resumeLifecycle\._publishInputReadyEdge\(/, '29 publishes through the shared publisher');
  assert.match(waiting, /resumeLifecycle\._resumeLifecycleActive\(session\)/, '…skipping a live resume');
  // The reverted premature producer (a bare `phase === 'ready'` on the first PTY frame) must not
  // come back: a frame alone must not release.
  const runtime = fs.readFileSync(path.join(ROOT, 'server/parts/14-record-runtime.js'), 'utf8');
  assert.ok(!runtime.includes('_publishInputReadyEdge'), '14-record-runtime must not publish the edge');
  assert.ok(!runtime.includes("require('./32-resume-lifecycle')"), '…nor require the resume module');
});

