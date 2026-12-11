'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const pty = require('node-pty');
const { waitFor } = require('../../../tools/wait-for');

const { bindHeadlessTerminalService } = require('../lib/headless-term-service');
const {
  SessionHostManager,
  HeadlessTerminalRouter,
} = require('../lib/session-host-manager');
// The phone's screen input
// handler, driven here against the REAL slash-command-agent fixture in a node-pty.
const screenInput = require('../lib/api/remote-screen-input');
const remoteSessionsState = require('../lib/api/remote-sessions/state');
const protocol = require('../lib/remote-relay-protocol');
// (lib/api/remote-screen-input.js): the screen-input guard is keyed on the WEAK
// VALIDATOR the phone read off its frame (`seen_validator`), NOT a whole-viewport fingerprint —
// the re-key accepts-and-ignores `seen_fingerprint` for one release. Read the value off the SAME
// wire the handler classifies with, so what this file sends and what the handler computes cannot drift.
const { buildScreenWire } = require('../lib/terminal-screen-wire');

function createServiceHarness() {
  const replies = [];
  const service = bindHeadlessTerminalService({ postMessage: (message) => replies.push(message) });
  return {
    service,
    async dispatch(message) {
      await service.handleMessage(message);
      return replies.find((reply) => reply.requestId === message.requestId);
    },
  };
}

test('composer probe contract distinguishes a live mirror from a missing mirror', async (t) => {
  const harness = createServiceHarness();
  t.after(() => harness.service.close());
  await harness.service.handleMessage({ type: 'create', sessionId: 'live', cols: 80, rows: 24 });
  await harness.service.handleMessage({ type: 'feed', sessionId: 'live', data: '\r\n\u276f ' });

  const live = await harness.dispatch({
    type: 'composer-probe', sessionId: 'live', requestId: 'live-probe', agentType: 'claude',
  });
  const missing = await harness.dispatch({
    type: 'composer-probe', sessionId: 'missing', requestId: 'missing-probe', agentType: 'claude',
  });

  assert.equal(live.missing, false);
  assert.equal(live.timedOut, false);
  assert.equal(Number.isInteger(live.mutationSeq), true);
  assert.equal(Number.isFinite(live.feedAgeMs), true);
  assert.equal(typeof live.dialog, 'object');
  assert.equal(missing.missing, true);
  assert.equal(missing.timedOut, false);
  assert.equal(Number.isInteger(missing.mutationSeq), true);
  assert.equal(missing.feedAgeMs, -1);
});

test('composer probe reports mirror seeding until live provider output arrives', async (t) => {
  const harness = createServiceHarness();
  t.after(() => harness.service.close());
  await harness.service.handleMessage({ type: 'create', sessionId: 'seeded', cols: 80, rows: 24 });
  await harness.service.handleMessage({
    type: 'feed', sessionId: 'seeded', data: 'restored history\r\n\u276f ', seed: true,
  });

  const duringSeed = await harness.dispatch({
    type: 'composer-probe', sessionId: 'seeded', requestId: 'seed-probe', agentType: 'claude',
  });
  assert.equal(duringSeed.mirrorSeeding, true);

  await harness.service.handleMessage({ type: 'feed', sessionId: 'seeded', data: '\r\n\u276f ' });
  const afterLiveOutput = await harness.dispatch({
    type: 'composer-probe', sessionId: 'seeded', requestId: 'live-after-seed', agentType: 'claude',
  });
  assert.equal(afterLiveOutput.mirrorSeeding, false);
  assert.ok(afterLiveOutput.mutationSeq > duringSeed.mutationSeq);
});

test('composer probe exposes canonical choice and trust dialog kinds', async (t) => {
  const harness = createServiceHarness();
  t.after(() => harness.service.close());
  await harness.service.handleMessage({ type: 'create', sessionId: 'dialog', cols: 100, rows: 24 });
  await harness.service.handleMessage({
    type: 'feed', sessionId: 'dialog', data: [
      'Do you want to make this edit to server.js?',
      '\u276f 1. Yes',
      '  2. No, and tell Claude what to do differently',
      'Press enter to confirm',
    ].join('\r\n'),
  });
  const trust = await harness.dispatch({
    type: 'composer-probe', sessionId: 'dialog', requestId: 'dialog-trust', agentType: 'claude-code',
  });
  assert.deepEqual(trust.dialog, { active: true, kind: 'trust' });
});

test('dedicated session-host IPC preserves the additive probe contract', async (t) => {
  const manager = new SessionHostManager({ usePool: false, logger: { log() {}, warn() {} } });
  t.after(() => manager.terminateAll());
  const sessionId = 'dedicated-contract';
  const host = manager.createPty({
    sessionId,
    cmd: process.execPath,
    args: [path.join(__dirname, '..', 'bin', 'image-delivery-canary-provider.js')],
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, TERM: 'xterm-256color' },
    cols: 100,
    rows: 24,
  });
  let providerReady = false;
  const readyDisposable = host.onData((data) => {
    if (String(data).includes('CTM_IMAGE_CANARY_READY')) providerReady = true;
  });
  try {
    // Startup is not the contract under test: this wait covers a cold fork of the dedicated
    // session-host child plus a node provider spawn. The tier hang guard bounds it.
    await waitFor(() => providerReady, { intervalMs: 20, label: 'dedicated provider did not start' });
  } finally {
    readyDisposable.dispose();
  }

  let dedicatedReply = null;
  manager.on('headless-message', (message) => {
    if (message.requestId === 'dedicated-probe') dedicatedReply = message;
  });
  assert.equal(manager.postHeadlessMessage({
    type: 'composer-probe', sessionId, requestId: 'dedicated-probe', agentType: 'claude',
  }), true);
  await waitFor(() => dedicatedReply, { intervalMs: 20, label: 'dedicated probe did not reply' });
  const reply = dedicatedReply;
  assert.equal(reply.missing, false);
  assert.equal(reply.timedOut, false);
  assert.ok(reply.mutationSeq > 0);
  assert.ok(reply.feedAgeMs >= 0);
  assert.deepEqual(reply.dialog, { active: false, kind: '' });
});

test('session host manager propagates a dead adapter send failure', () => {
  const manager = new SessionHostManager({ usePool: false });
  manager.hosts.set('dead', { postHeadlessMessage: () => false });
  assert.equal(manager.postHeadlessMessage({ type: 'composer-probe', sessionId: 'dead' }), false);
});

test('pool child replies missing immediately for an unknown session', async (t) => {
  const manager = new SessionHostManager({ usePool: true, logger: { log() {}, warn() {} } });
  t.after(() => manager.terminateAll());
  let poolReply = null;
  manager.on('headless-message', (message) => {
    if (message.requestId === 'pool-missing') poolReply = message;
  });
  // "Immediately" means the reply is `missing` from a RUNNING pool child (asserted on its
  // fields below), not a wall-clock budget: wait for the child's `ready` first.
  let poolReady = false;
  const poolChild = manager._ensurePool();
  assert.ok(poolChild, 'pool child must fork');
  poolChild.on('message', (message) => { if (message && message.type === 'ready') poolReady = true; });
  await waitFor(() => poolReady, { intervalMs: 20, label: 'pool child did not report ready' });
  assert.equal(manager._postToPool({
    type: 'headless', sessionId: 'not-registered',
    message: { type: 'composer-probe', sessionId: 'not-registered', requestId: 'pool-missing', agentType: 'claude' },
  }), true);
  await waitFor(() => poolReply, { intervalMs: 20, label: 'pool child silently dropped the probe' });
  const reply = poolReply;
  assert.equal(reply.missing, true);
  assert.equal(reply.timedOut, false);
});

test('router answers missing for a retired pool-lineage session instead of falling through to legacy', async (t) => {
  const legacyWorker = new EventEmitter();
  const legacyPosts = [];
  legacyWorker.postMessage = (message) => legacyPosts.push(message);
  legacyWorker.terminate = () => {};
  const manager = new SessionHostManager({ usePool: true });
  manager.hosts.set('pooled', { postHeadlessMessage: () => true });
  manager._poolLineage.add('pooled');
  manager.hosts.delete('pooled');
  const router = new HeadlessTerminalRouter({ legacyWorker, sessionHostManager: manager });
  t.after(() => router.terminate());
  const replies = [];
  router.on('message', (message) => replies.push(message));

  const sent = router.postMessage({
    type: 'composer-probe', sessionId: 'pooled', requestId: 'retired-probe', agentType: 'claude',
  });

  assert.equal(sent, false);
  assert.equal(legacyPosts.length, 0);
  assert.deepEqual(replies[0], {
    type: 'composer-probe-result', sessionId: 'pooled', requestId: 'retired-probe',
    known: false, composerActive: false, composerTokens: [], bufferTokens: [],
    missing: true, timedOut: false, mutationSeq: 0, feedAgeMs: -1,
    dialog: { active: false, kind: '' },
  });
});

// =============================================================================================
// The real fixture
//
// The phone's screen input path end to end against tests/fixtures/slash-command-agent/claude in a
// node-pty: the handler is driven exactly as the composed server drives it — a
// `writeRemoteTerminalInput` that writes `message.data` into the pty, and a screen read sourced from
// the SAME byte stream — so what is asserted is the fixture's own answer to the bytes the phone
// sends. No CTM server is involved (none is needed: the handler's three seams are the deps table).
//
// Two facts about this fixture the legs below depend on, both read off its wire rather than assumed:
//   * `/model` opens its picker on the CURRENT model (`claude-fake-sonnet-4`), so ONE `down` moves
//     the highlight to `claude-fake-haiku-4` (the first draft of this criterion said `['down','down']`).
//   * `/model` never enables application-cursor mode (`\x1b[?1h`), while the `/login` code prompt DOES
//     enable bracketed paste (`\x1b[?2004h`) — which is why the same handler wraps one and not the other.
// =============================================================================================
const SLASH_AGENT_FIXTURE = path.join(__dirname, '..', 'tests', 'fixtures', 'slash-command-agent', 'claude');
const SCREEN_WEAK_SESSION_ID = 'screen-weak-fixture-session';
const SCREEN_WEAK_CODE = 'FAKE-CODE-1234';
const BRACKETED_PASTE_RE = /\x1b\[\?2004h/;
const APP_CURSOR_RE = /\x1b\[\?1h/;

test('the phone\'s keys and pasted code drive the real fixture in a node-pty', async (t) => {
  // Bounded: the pty child is killed in `t.after` even when an assertion above throws, and every wait
  // runs on `waitFor`'s DEFAULT deadline — the integration tier's own hang guard, which is also
  // what TM-5 requires (a shorter `timeoutMs` is a per-site deadline the lint forbids). No sleeps.
  const proc = pty.spawn(process.execPath, [SLASH_AGENT_FIXTURE], {
    name: 'xterm-256color',
    cols: 120,
    rows: 30,
    cwd: os.tmpdir(),
    env: { ...process.env, TERM: 'xterm-256color' },
  });
  let stream = '';
  const data = proc.onData((chunk) => { stream += String(chunk); });
  t.after(() => {
    try { data.dispose(); } catch { /* expected: a pty that already exited has nothing to dispose */ }
    try { proc.kill(); } catch { /* expected: already dead */ }
  });

  // The viewport the phone answers, derived from the fixture's own wire: the two modes CTM acts on
  // come out of the byte stream the fixture wrote, so the encode under test is the encode it asked for.
  const screen = () => ({
    cols: 120, rows: 30, buffer: 'normal', cursor: { x: 0, y: 0, visible: true },
    modes: { bracketedPaste: BRACKETED_PASTE_RE.test(stream), appCursor: APP_CURSOR_RE.test(stream) },
    lines: [], wrapped: [], oscLinks: [],
    fingerprint: crypto.createHash('sha256').update(stream).digest('hex'),
  });

  const writes = [];
  remoteSessionsState._deps = {
    remoteRelayProtocol: protocol,
    getSession: (id) => (id === SCREEN_WEAK_SESSION_ID ? { id: SCREEN_WEAK_SESSION_ID } : undefined),
    // Pin the provider state detector to the base detector (no composer predicate → the live
    // screen classifies as `unknown`), the same detector this file's `seenValidator()` computes over.
    getStateDetector: () => null,
    _getHeadlessScreen: async () => screen(),
    _scheduleTerminalTailFlush: () => undefined,
    _remoteTerminalSubmissionBlocker: () => null,
    recordSessionDiagnostic: () => undefined,
    remoteTerminalTarget: {
      captureRemoteTerminalTarget: () => ({ isCurrent: () => true }),
      writeRemoteTerminalInput: async ({ message }) => {
        writes.push(String(message.data));
        proc.write(String(message.data));
        return { ok: true };
      },
    },
  };
  t.after(() => { remoteSessionsState._deps = null; });

  // The phone proves the screen it acted on with the WEAK VALIDATOR it read off
  // its frame, not a whole-viewport fingerprint. Compute it over the SAME snapshot (and the same base
  // detector the handler is pinned to above), so each call re-reads the validator in the same tick the
  // handler reads the viewport — a call can then only be refused by a validator the TEST chose (the
  // stale leg below).
  const seenValidator = () => buildScreenWire(screen(), { detector: null, agentRequiresReadyPrompt: true }).validator;
  const keys = (list) => screenInput.screenKeys({}, SCREEN_WEAK_SESSION_ID,
    { keys: list, seen_validator: seenValidator() }, { type: 'session.screen_keys' });
  const paste = (body) => screenInput.screenText({}, SCREEN_WEAK_SESSION_ID,
    { ...body, seen_validator: seenValidator() }, { type: 'session.screen_text' });

  await waitFor(() => /for shortcuts/.test(stream), { label: 'the fixture never drew its ready composer' });

  // ── the stale-screen refusal: no byte reaches the pty at all ─────────────────────────────────
  const stale = await screenInput.screenKeys({}, SCREEN_WEAK_SESSION_ID,
    { keys: ['down'], seen_validator: 'a-validator-the-phone-never-saw' }, { type: 'session.screen_keys' });
  assert.equal(stale.ok, false);
  assert.equal(stale.error, 'screen_changed');
  assert.equal(stale.effect, 'none');
  assert.deepEqual(writes, [], 'a key for a screen the phone did not see never reaches the process');

  // ── /model: one `down` + `enter` commits the next model ─────────────────────────────────────
  // `/model\r` is setup, not the phone's business: the dialog has to be on screen for a screen input
  // to answer it, and the fixture reads it off the same composer a human uses.
  proc.write('/model\r');
  await waitFor(() => /Select model:/.test(stream), { label: 'the fixture never drew its /model picker' });
  const preArrow = screen().fingerprint;
  const down = await keys(['down']);
  assert.equal(down.ok, true, 'the picker accepted the arrow key');
  assert.deepEqual(writes, ['\x1b[B'], 'NORMAL cursor mode: the arrow is the CSI form, not the SS3 one');
  // An ACCEPTED input arms the per-session last-written fingerprint,
  // so the next input must answer the frame the fixture drew for it. The phone gets that frame from
  // the tail flush; here the test waits for the fixture's own repaint to reach the stream (the arrow
  // repaints the picker), which is the same ordering in bare-test form.
  await waitFor(() => screen().fingerprint !== preArrow, { label: 'the fixture never repainted after the arrow key' });
  const enter = await keys(['enter']);
  assert.equal(enter.ok, true);
  assert.deepEqual(writes, ['\x1b[B', '\r']);
  await waitFor(() => /Set model to claude-fake-haiku-4/.test(stream), { label: 'the fixture never committed the next model' });

  // ── /login: the code prompt enables bracketed paste, so the paste is wrapped and Enter rides ──
  proc.write('/login\r');
  await waitFor(() => /Select login method:/.test(stream), { label: 'the fixture never drew its /login menu' });
  const accept = await keys(['enter']);
  assert.equal(accept.ok, true);
  await waitFor(() => /Paste code here if prompted/.test(stream), { label: 'the fixture never drew its code prompt' });
  assert.equal(screen().modes.bracketedPaste, true, 'the code prompt asked for bracketed paste');

  const before = writes.length;
  const pasted = await paste({ text: SCREEN_WEAK_CODE, enter: true });
  assert.equal(pasted.ok, true);
  assert.equal(pasted.text_length, SCREEN_WEAK_CODE.length);
  assert.equal(pasted.text_sha256, crypto.createHash('sha256').update(SCREEN_WEAK_CODE, 'utf8').digest('hex'));
  assert.equal(JSON.stringify(pasted).includes(SCREEN_WEAK_CODE), false, 'the receipt proves the text by hash, never by value');
  assert.deepEqual(writes.slice(before), ['\x1b[200~' + SCREEN_WEAK_CODE + '\x1b[201~', '\r'],
    'the bracketed paste the prompt asked for, then Enter as its own write');
  await waitFor(() => /Login successful/.test(stream), { label: 'the fixture never accepted the pasted code' });
});

// =============================================================================================
// The click and the interrupt against the real fixture
//
// Same shape as the weak-validator case above (the handler's seams are the deps table; the fixture IS the terminal),
// for the two inputs added here. Two facts about this fixture are read off its own wire, never
// assumed:
//   * its byte parser (`handleChunk`) skips a longer CSI to its final byte, so the SGR mouse pair the
//     click encodes (`ESC[<0;C;RM` + `ESC[<0;C;Rm`) is DISCARDED — the tap moves nothing the fixture
//     acts on, and the `/model` highlight stays exactly where `/model` opened it;
//   * `interrupt` is one control chord = one `\x03` byte on stdin — proven from the fixture's
//     OWN input trace (`CTM_FAKE_SLASH_TRACE`), so "exactly one Ctrl-C" is a fact about bytes that
//     arrived, not a race the test hopes it won.
// =============================================================================================
const SCREEN_TAP_SESSION_ID = 'screen-tap-fixture-session';
const SCREEN_TAP_ROW = 3;
const SCREEN_TAP_COL = 7;

test('a click moves nothing on the fixture, and one interrupt is exactly one Ctrl-C byte', async (t) => {
  // The fixture's own input trace: every raw stdin chunk, JSON-encoded one per line (fixture line 68).
  const tracePath = path.join(os.tmpdir(), `ctm-screen-tap-trace-${process.pid}-${crypto.randomBytes(6).toString('hex')}.jsonl`);
  t.after(() => { try { fs.rmSync(tracePath, { force: true }); } catch { /* expected: best-effort cleanup */ } });

  const proc = pty.spawn(process.execPath, [SLASH_AGENT_FIXTURE], {
    name: 'xterm-256color',
    cols: 120,
    rows: 30,
    cwd: os.tmpdir(),
    env: { ...process.env, TERM: 'xterm-256color', CTM_FAKE_SLASH_TRACE: tracePath },
  });
  let stream = '';
  const data = proc.onData((chunk) => { stream += String(chunk); });
  t.after(() => {
    try { data.dispose(); } catch { /* expected: a pty that already exited has nothing to dispose */ }
    try { proc.kill(); } catch { /* expected: already dead */ }
  });

  // The module's per-session guards are a process singleton; the weak-validator case above ran on its own id, but this
  // test starts from a known-clean map regardless.
  screenInput._internal._reset();

  // The viewport the phone answers, derived from the fixture's own wire. The mouse modes this reads
  // are declared here exactly as a mirror that reports SGR mouse tracking always would report them —
  // the click is refused `mouse_unavailable` without them.
  const screen = () => ({
    cols: 120, rows: 30, buffer: 'normal', cursor: { x: 0, y: 0, visible: true },
    modes: {
      bracketedPaste: BRACKETED_PASTE_RE.test(stream),
      appCursor: APP_CURSOR_RE.test(stream),
      mouse: { tracking: 'vt200', encoding: 'sgr' },
    },
    lines: [], wrapped: [], oscLinks: [],
    fingerprint: crypto.createHash('sha256').update(stream).digest('hex'),
  });

  const writes = [];
  remoteSessionsState._deps = {
    remoteRelayProtocol: protocol,
    getSession: (id) => (id === SCREEN_TAP_SESSION_ID ? { id: SCREEN_TAP_SESSION_ID } : undefined),
    // Pin the base detector so the live screen classifies `unknown`, matching `seenValidator()`.
    getStateDetector: () => null,
    _getHeadlessScreen: async () => screen(),
    _scheduleTerminalTailFlush: () => undefined,
    _remoteTerminalSubmissionBlocker: () => null,
    recordSessionDiagnostic: () => undefined,
    remoteTerminalTarget: {
      captureRemoteTerminalTarget: () => ({ isCurrent: () => true }),
      writeRemoteTerminalInput: async ({ message }) => {
        writes.push(String(message.data));
        proc.write(String(message.data));
        return { ok: true };
      },
    },
  };
  t.after(() => { remoteSessionsState._deps = null; });

  // Each call re-reads the validator it just computed, so a refusal can only come from a validator the
  // TEST chose (the stale leg of the weak-validator case already covers that path).
  const seenValidator = () => buildScreenWire(screen(), { detector: null, agentRequiresReadyPrompt: true }).validator;
  const click = (body) => screenInput.screenClick({}, SCREEN_TAP_SESSION_ID,
    { ...body, seen_validator: seenValidator() }, { type: 'session.screen_click' });
  const keys = (list) => screenInput.screenKeys({}, SCREEN_TAP_SESSION_ID,
    { keys: list, seen_validator: seenValidator() }, { type: 'session.screen_keys' });

  // Every raw stdin chunk the fixture saw, concatenated back into the byte stream it parsed.
  const stdinSeen = () => {
    try {
      return fs.readFileSync(tracePath, 'utf8').split('\n').filter(Boolean).map((line) => {
        try { return JSON.parse(line); } catch { return ''; }
      }).join('');
    } catch { return ''; }
  };

  await waitFor(() => /for shortcuts/.test(stream), { label: 'the fixture never drew its ready composer' });
  proc.write('/model\r');
  await waitFor(() => /Select model:/.test(stream), { label: 'the fixture never drew its /model picker' });

  // ── the click: one SGR press+release pair, which the fixture's parser discards ────────────────
  const tap = await click({ row: SCREEN_TAP_ROW, col: SCREEN_TAP_COL });
  assert.equal(tap.ok, true, 'a tap on a screen reporting SGR mouse is accepted');
  const sgr = `\x1b[<0;${SCREEN_TAP_COL + 1};${SCREEN_TAP_ROW + 1}M\x1b[<0;${SCREEN_TAP_COL + 1};${SCREEN_TAP_ROW + 1}m`;
  assert.deepEqual(writes, [sgr], 'the click is exactly one SGR press+release pair (1-based columns/rows)');
  assert.deepEqual(Object.keys(tap).sort(),
    ['col', 'delivered', 'input_effect', 'input_seq', 'ok', 'outcome', 'row'],
    'the receipt records the tapped cell, and nothing read off the screen');
  assert.equal(tap.row, SCREEN_TAP_ROW);
  assert.equal(tap.col, SCREEN_TAP_COL);

  // The bytes really are on the fixture's stdin, so "it acted on nothing" is the parser's answer,
  // not a write that never arrived.
  await waitFor(() => stdinSeen().includes(sgr),
    { label: 'the fixture never received the click bytes' });

  // ...and it acted on nothing: a direct Enter commits the CURRENT model (`/model` opens on MODELS[1] =
  // claude-fake-sonnet-4), so the highlight the tap would have moved is exactly where /model left it.
  proc.write('\r');
  await waitFor(() => /Set model to claude-fake-sonnet-4/.test(stream),
    { label: 'the click moved the picker instead of being discarded' });

  // ── one interrupt is exactly one Ctrl-C byte ──────────────────────────────────────────
  const interrupted = await keys(['interrupt']);
  assert.equal(interrupted.ok, true, 'a lone interrupt is accepted');
  assert.equal(interrupted.outcome, 'delivered');
  // The byte is written to the pty synchronously, but the fixture appends to its trace only when the
  // byte reaches its own stdin — wait for the fixture to have seen it, never a timer.
  await waitFor(() => stdinSeen().includes('\u0003'),
    { label: 'the interrupt never reached the fixture' });
  const seen = stdinSeen();
  assert.equal((seen.match(/\u0003/g) || []).length, 1,
    `one interrupt is exactly one \\x03 byte on the fixture's stdin (trace: ${JSON.stringify(seen)})`);
  assert.deepEqual(writes, [sgr, '\u0003'], 'the interrupt is one write of one byte, after the click');
});
