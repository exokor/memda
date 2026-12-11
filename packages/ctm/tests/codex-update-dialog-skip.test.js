'use strict';
// Codex's startup update modal
// defaults its highlight to "Update now" (runs `brew upgrade --cask codex`), which on this class
// of machine can never resolve (a root-owned /usr/local/bin/codex shadows the brew-installed
// binary on PATH). CTM detects the modal (detectCodexStartupDialog) but must never leave it
// unanswered, and must never answer it with a bare Enter (which commits "Update now").
//
// Per codex's own key handling (/Users/example/src/codex/codex-rs/tui/src/update_prompt.rs:130-140),
// `KeyCode::Char('2')` alone both selects AND commits "Skip" (UpdateSelection::NotNow) — select()
// sets `self.selection` immediately and the prompt loop exits once is_done() is true. So the
// production fix (_maybeAutoAnswerCodexUpdateDialog in server.js) writes exactly the byte "2" to
// the pty, nothing else.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const { detectCodexStartupDialog } = require('../lib/input-readiness');

const ROOT = path.join(__dirname, '..');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

const RESUME_PHASE = Object.freeze({
  PREPARING: 'preparing',
  SPAWNING: 'spawning',
  LOADING: 'loading',
  STREAMING: 'streaming',
  AWAITING_USER: 'awaiting_user',
  READY: 'ready',
  BLOCKED: 'blocked',
  EXITED: 'exited',
  CANCELLED: 'cancelled',
});


// Sanity: confirm the exact codex source line this test (and the production fix) relies on has
// not silently changed underneath us. Skipped if the codex checkout isn't present on this
// machine (e.g. CI) rather than failing the whole suite on an environment difference.
const CODEX_UPDATE_PROMPT_RS = path.join(
  process.env.CTM_CODEX_SRC_DIR || path.join(os.userInfo().homedir, 'src', 'codex'),
  'codex-rs', 'tui', 'src', 'update_prompt.rs'
);
test('codex source: Char(2) selects+commits Skip (NotNow) without Enter', {
  skip: !fs.existsSync(CODEX_UPDATE_PROMPT_RS) && "needs a local codex source checkout (CTM_CODEX_SRC_DIR or ~/src/codex), absent from hermetic hosts",
}, () => {
  const src = fs.readFileSync(CODEX_UPDATE_PROMPT_RS, 'utf8');
  assert.match(src, /KeyCode::Char\('2'\)\s*=>\s*self\.select\(UpdateSelection::NotNow\)/);
  assert.match(src, /fn select\(&mut self, selection: UpdateSelection\) \{\s*\n\s*self\.highlighted = selection;\s*\n\s*self\.selection = Some\(selection\);/);
});

function load(name, sandbox) {
  const ctx = Object.assign({
    console,
    process: { env: {} },
    RESUME_PHASE,
    CTM_CODEX_UPDATE_DIALOG_SKIP_ENABLED: true,
    detectCodexStartupDialog,
    recordSessionDiagnostic() {},
  }, sandbox || {});
  vm.runInNewContext(extractFunctionSource(server, name, { kind: 'function' }).text + `\nthis._fn = ${name};`, ctx);
  return ctx._fn;
}

function makeSession(id, writes) {
  return {
    id,
    status: 'running',
    _launchPlanGeneration: 5,
    _resumeAttemptState: {
      phase: RESUME_PHASE.AWAITING_USER,
      prompt: { kind: 'startup-update', fingerprint: 'fp-1' },
    },
    ptyProcess: {
      write(data) { writes.push(data); return true; },
    },
  };
}

const UPDATE_MODAL_TEXT = [
  '✨ Update available! 0.146.0 -> 0.147.0',
  '› 1. Update now (runs `brew upgrade --cask codex`)  2. Skip  3. Skip until next version',
  'Press enter to continue',
].join('\n');

test('the update modal is answered Skip via a single "2" byte, never Update now, never a bare Enter', async () => {
  const writes = [];
  const session = makeSession('s1', writes);
  const sessions = new Map([[session.id, session]]);
  let promptAnsweredCall = null;

  const fn = load('_maybeAutoAnswerCodexUpdateDialog', {
    sessions,
    _isLiveTerminalSession: (s) => !!(s && s.ptyProcess && s.status !== 'exited' && s.status !== 'closed'),
    _getHeadlessViewportRead: async () => ({ ok: true, text: UPDATE_MODAL_TEXT }),
    _writeLifecyclePty: (s, data) => { s.ptyProcess.write(data); return { posted: true, inputSeq: 1 }; },
    _resumeLifecycleCoordinator: {
      promptAnswered(s, info) { promptAnsweredCall = info; },
    },
  });

  const resume = { phase: RESUME_PHASE.AWAITING_USER, generation: 5, prompt: { kind: 'startup-update', fingerprint: 'fp-1' } };
  const applied = await fn(session, resume);

  assert.equal(applied, true);
  // Exactly one PTY write, and it is the single byte "2" — never "1" (Update now), never "\r"
  // (bare Enter, which commits whatever is highlighted — and the highlight defaults to Update now).
  assert.deepEqual(writes, ['2']);
  assert.equal(writes.some((frame) => frame.includes('\r') || frame.includes('\n')), false);
  assert.equal(writes.some((frame) => frame === '1'), false);
  assert.ok(promptAnsweredCall, 'promptAnswered must be signalled so the resume lifecycle unlatches');
  assert.equal(promptAnsweredCall.fingerprint, 'fp-1');
});

test('does not fire for the trust dialog (only the update dialog)', async () => {
  const writes = [];
  const session = makeSession('s1', writes);
  session._resumeAttemptState.prompt = { kind: 'startup-trust', fingerprint: 'fp-2' };
  const sessions = new Map([[session.id, session]]);

  const fn = load('_maybeAutoAnswerCodexUpdateDialog', {
    sessions,
    _isLiveTerminalSession: () => true,
    _getHeadlessViewportRead: async () => ({ ok: true, text: 'do you trust this directory?' }),
    _writeLifecyclePty: (s, data) => { s.ptyProcess.write(data); return { posted: true, inputSeq: 1 }; },
    _resumeLifecycleCoordinator: { promptAnswered() { throw new Error('must not answer trust dialog'); } },
  });

  const resume = { phase: RESUME_PHASE.AWAITING_USER, generation: 5, prompt: { kind: 'startup-trust', fingerprint: 'fp-2' } };
  const result = await fn(session, resume);
  assert.equal(result, null);
  assert.deepEqual(writes, []);
});

test('is a no-op when the flag is disabled (default-on kill switch, CTM_CODEX_UPDATE_DIALOG_SKIP=0)', async () => {
  const writes = [];
  const session = makeSession('s1', writes);
  const sessions = new Map([[session.id, session]]);

  const fn = load('_maybeAutoAnswerCodexUpdateDialog', {
    CTM_CODEX_UPDATE_DIALOG_SKIP_ENABLED: false,
    sessions,
    _isLiveTerminalSession: () => true,
    _getHeadlessViewportRead: async () => ({ ok: true, text: UPDATE_MODAL_TEXT }),
    _writeLifecyclePty: (s, data) => { s.ptyProcess.write(data); return { posted: true, inputSeq: 1 }; },
    _resumeLifecycleCoordinator: { promptAnswered() { throw new Error('must not answer when disabled'); } },
  });

  const resume = { phase: RESUME_PHASE.AWAITING_USER, generation: 5, prompt: { kind: 'startup-update', fingerprint: 'fp-1' } };
  const result = await fn(session, resume);
  assert.equal(result, null);
  assert.deepEqual(writes, []);
});

test('re-detects the live viewport before writing (does not blindly trust the stale wire prompt)', async () => {
  const writes = [];
  const session = makeSession('s1', writes);
  const sessions = new Map([[session.id, session]]);

  const fn = load('_maybeAutoAnswerCodexUpdateDialog', {
    sessions,
    _isLiveTerminalSession: () => true,
    // The live screen has already moved on (e.g. the user answered from the phone) — the
    // detector no longer sees the update dialog, so no keystroke must be sent.
    _getHeadlessViewportRead: async () => ({ ok: true, text: 'some other codex output' }),
    _writeLifecyclePty: (s, data) => { s.ptyProcess.write(data); return { posted: true, inputSeq: 1 }; },
    _resumeLifecycleCoordinator: { promptAnswered() { throw new Error('must not answer a stale prompt'); } },
  });

  const resume = { phase: RESUME_PHASE.AWAITING_USER, generation: 5, prompt: { kind: 'startup-update', fingerprint: 'fp-1' } };
  const result = await fn(session, resume);
  assert.equal(result, false);
  assert.deepEqual(writes, []);
});

test('is idempotent: a second call for the same generation+fingerprint reuses the same pending answer', async () => {
  const writes = [];
  const session = makeSession('s1', writes);
  const sessions = new Map([[session.id, session]]);
  let snapshotCalls = 0;

  const fn = load('_maybeAutoAnswerCodexUpdateDialog', {
    sessions,
    _isLiveTerminalSession: () => true,
    _getHeadlessViewportRead: async () => { snapshotCalls += 1; return { ok: true, text: UPDATE_MODAL_TEXT }; },
    _writeLifecyclePty: (s, data) => { s.ptyProcess.write(data); return { posted: true, inputSeq: 1 }; },
    _resumeLifecycleCoordinator: { promptAnswered() {} },
  });

  const resume = { phase: RESUME_PHASE.AWAITING_USER, generation: 5, prompt: { kind: 'startup-update', fingerprint: 'fp-1' } };
  const [a, b] = [fn(session, resume), fn(session, resume)];
  await Promise.all([a, b]);
  assert.equal(writes.length, 1, 'the modal must be answered exactly once, not once per render tick');
});
