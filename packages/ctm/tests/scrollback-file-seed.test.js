'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { durableScrollbackSeedDecision } = require('../lib/codex-rollout-snapshot');
const { coalesceSyncFrames, SYNC_ON, SYNC_OFF } = require('../lib/coalesce-sync-frames');
const { extractFunctionSource } = require('./helpers/source-slice');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const CODEX_ROLLOUT_HISTORY_PATH = path.join(__dirname, '..', 'lib', 'codex-rollout-history.js');
const server = [
  require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js'),
  require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'session-create', 'provider-process.js'))),
  // _transcriptHistoryProvider / _codexRolloutHistoryActive moved to
  // lib/codex-rollout-history.js; _deps. is stripped so the vm sandbox keeps supplying
  // the same flat stubs (detectAgentType, CTM_CODEX_ROLLOUT_HISTORY_ENABLED, _codexRowHistoryBase).
  fs.readFileSync(CODEX_ROLLOUT_HISTORY_PATH, 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, ''),
  // parkSession + its five private helpers moved to lib/session-park.js;
  // _deps. is stripped so the flat stubs below (and the source pins) keep resolving.
  fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-park.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/"),
].join('\n');
// The synchronous launch-parameter resolution phase of
// handleCreate (including the msg._restoreSeedSnapshot read below) moved verbatim
// to lib/create/resolve-launch-params.js — scan both files so this test stays
// pinned to the actual source location instead of silently going green on an
// absent pattern.
const LAUNCH_PARAMS_PATH = path.join(__dirname, '..', 'lib', 'create', 'resolve-launch-params.js');
const launchParams = fs.readFileSync(LAUNCH_PARAMS_PATH, 'utf8');

test('deferred restore preloads the scrollback snapshot asynchronously before handleCreate', () => {
  assert.match(server, /await _readScrollbackSnapshotForRestoreAsync\(/);
  assert.match(server, /_restoreSeedSnapshot: restoreSeedSnapshot/);
  assert.match(server, /await _prepareRestoredScrollbackSeed\(id, restoreSeedData/);
  assert.doesNotMatch(server, /_enqueueRestoredScrollbackHydration\(id, restoreSeedData/);
  assert.match(launchParams, /Object\.prototype\.hasOwnProperty\.call\(msg, '_restoreSeedSnapshot'\)/);
});


function load(stubs = {}) {
  const ctx = Object.assign({
    console,
    JSON,
    Number,
    String,
    stripAnsi: (s) => String(s == null ? '' : s).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ''),
    normalizeSnapshotScrollbackRows: (v) => (v == null ? null : Number(v)),
    coalesceSyncFrames,
    _coalesceSyncFrames: coalesceSyncFrames,
    _coalesceSnapshotSynchronizedFramesImpl: coalesceSyncFrames,
    detectAgentType: (cmd) => (String(cmd || '').includes('codex') ? 'codex' : ''),
    normalizeAgentType: (v) => String(v || ''),
    _isCodexTranscriptPagerSnapshot: () => false,
    // Rollout history is off by default in these fixtures (raw data is fine to seed);
    // the withheld-raw-alt-file path is covered by codex-rollout-snapshot.test.js's
    // durableScrollbackSeedDecision unit tests directly.
    // the caller (server.js's _sendRestoredScrollbackSnapshotFile) now reaches the
    // moved gate through the module object.
    codexRolloutHistory: { _codexRolloutHistoryActive: () => false },
    _durableScrollbackSeedDecision: durableScrollbackSeedDecision,
    // These fixtures cover the seed path, not versioned-snapshot expiry: treat every
    // durable record as fresh and servable (the disabled-flag branch's own verdict).
    _durableSnapshotFreshness: () => ({
      serve: true,
      stale: false,
      recompose: false,
      label: '',
      ageMs: 0,
      reason: 'disabled',
      requestClass: 'service',
    }),
    _wsSend: (ws, payload) => ws.send(payload),
  }, stubs);
  const code = [
    '_serializedSnapshotIsBlank',
    '_coalesceSnapshotSynchronizedFrames',
    '_readScrollbackSnapshotForRestore',
    '_expectedRestoredScrollbackAgentSessionId',
    '_sendRestoredScrollbackSnapshotFile',
  ].map((name) => extractFunctionSource(server, name, { kind: 'function' , sourcePath: SERVER_PATH }).text).join('\n');
  vm.runInNewContext(code + '\nthis._fn = _sendRestoredScrollbackSnapshotFile;', ctx);
  return ctx._fn;
}

function syncFrame(label, fullClear = false) {
  const clear = fullClear ? '\x1b[2J\x1b[3J\x1b[H' : '';
  return `${SYNC_ON}${clear}\x1b[1;1H\x1b[K${label}${SYNC_OFF}`;
}

test('_sendRestoredScrollbackSnapshotFile sends matching durable snapshot seed', () => {
  const diagnostics = [];
  const sent = [];
  const fn = load({
    _getScrollbackStore: () => ({
      read: (id) => {
        assert.equal(id, 'sid-1');
        return { agentSessionId: 'sid-1', data: '\x1b[32mhello\x1b[0m', cols: 188, rows: 45, fp: 'fp-1' };
      },
      remove: () => { throw new Error('should not remove'); },
    }),
    recordSessionDiagnostic: (id, name, payload) => diagnostics.push({ id, name, payload }),
  });

  const ok = fn({ readyState: 1, send: (m) => sent.push(JSON.parse(m)) }, {
    id: 'sid-1',
    cmd: 'codex',
    _snapshotScrollbackRows: 1000,
  }, 'sid-1', 188, 45, 'snapshot', {
    clientRestoreSeq: 12,
    requireDimsMatch: true,
    restoreReason: 'scrollback-file-seed',
  });

  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'snapshot');
  assert.equal(sent[0].id, 'sid-1');
  assert.equal(sent[0].ptyCols, 188);
  assert.equal(sent[0].ptyRows, 45);
  assert.equal(sent[0].restoreSource, 'snapshot');
  assert.equal(sent[0].restoreReason, 'scrollback-file-seed');
  assert.equal(sent[0].scrollbackFileSeed, true);
  assert.equal(sent[0].clientRestoreSeq, 12);
  assert.match(sent[0].data, /hello/);
  assert.equal(diagnostics.at(-1).name, 'scrollback-file-seed-send');
});

test('_sendRestoredScrollbackSnapshotFile coalesces obsolete synchronized frames before send', () => {
  const sent = [];
  const staleSeed = [
    'BOOT\r\n',
    syncFrame('CLAUDE_STALE_FRAME_0'),
    syncFrame('CLAUDE_STALE_FRAME_1'),
    syncFrame('CLAUDE_LATEST_PROMPT_READY', true),
  ].join('');
  const fn = load({
    _getScrollbackStore: () => ({
      read: () => ({ agentSessionId: 'sid-1', data: staleSeed, cols: 188, rows: 45, fp: 'fp-1' }),
      remove: () => { throw new Error('should not remove'); },
    }),
    recordSessionDiagnostic: () => {},
  });

  const ok = fn({ readyState: 1, send: (m) => sent.push(JSON.parse(m)) }, {
    id: 'sid-1',
    cmd: 'codex',
  }, 'sid-1', 188, 45, 'snapshot', { requireDimsMatch: true });

  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].data, /CLAUDE_LATEST_PROMPT_READY/);
  assert.doesNotMatch(sent[0].data, /CLAUDE_STALE_FRAME_/);
});

test('_sendRestoredScrollbackSnapshotFile skips mismatched dimensions for guarded seeds', () => {
  const diagnostics = [];
  const sent = [];
  const fn = load({
    _getScrollbackStore: () => ({
      read: () => ({ agentSessionId: 'sid-1', data: 'history', cols: 120, rows: 30, fp: 'fp-1' }),
      remove: () => { throw new Error('should not remove'); },
    }),
    recordSessionDiagnostic: (id, name, payload) => diagnostics.push({ id, name, payload }),
  });

  const ok = fn({ readyState: 1, send: (m) => sent.push(JSON.parse(m)) }, {
    id: 'sid-1',
    cmd: 'codex',
  }, 'sid-1', 188, 45, 'snapshot', { requireDimsMatch: true });

  assert.equal(ok, false);
  assert.equal(sent.length, 0);
  assert.equal(diagnostics.at(-1).name, 'scrollback-file-seed-dims-skip');
  assert.equal(diagnostics.at(-1).payload.recCols, 120);
  assert.equal(diagnostics.at(-1).payload.reqCols, 188);
});

test('_sendRestoredScrollbackSnapshotFile keeps existing identity mismatch guard', () => {
  const diagnostics = [];
  let removed = false;
  const sent = [];
  const fn = load({
    _getScrollbackStore: () => ({
      read: () => ({ agentSessionId: 'other-agent', data: 'history', cols: 188, rows: 45, fp: 'fp-1' }),
      remove: (id) => { assert.equal(id, 'sid-1'); removed = true; },
    }),
    recordSessionDiagnostic: (id, name, payload) => diagnostics.push({ id, name, payload }),
  });

  const ok = fn({ readyState: 1, send: (m) => sent.push(JSON.parse(m)) }, {
    id: 'sid-1',
    cmd: 'codex',
    _providerResumeId: 'sid-1',
  }, 'sid-1', 188, 45, 'snapshot', { requireDimsMatch: true });

  assert.equal(ok, false);
  assert.equal(sent.length, 0);
  assert.equal(removed, true);
  assert.equal(diagnostics.at(-1).name, 'scrollback-snapshot-identity-mismatch');
});

test('_sendRestoredScrollbackSnapshotFile does NOT destroy a valid codex seed before its thread id links', () => {
  // Regression: a codex seed carries the codex THREAD id
  // (e.g. c0de0003…, what the write path persists via _claudeSessionId || _providerResumeId),
  // which never equals the CTM session id. During early restore (restore-spawn-seed)
  // _providerResumeId is not yet populated, so the OLD codex fallback returned the CTM
  // session id — an id the write path never stores — and the guard false-mismatched and
  // DELETED the valid seed, stranding the session into an endless recompose loop.
  // Expected: an unknown expected id => allow (cosmetic), serve the seed, never remove().
  const diagnostics = [];
  let removed = false;
  const sent = [];
  const fn = load({
    _getScrollbackStore: () => ({
      read: () => ({
        agentSessionId: '00000000-0000-4000-8000-000000000001',
        data: 'history', cols: 188, rows: 45, fp: 'fp-1',
      }),
      remove: () => { removed = true; },
    }),
    recordSessionDiagnostic: (id, name, payload) => diagnostics.push({ id, name, payload }),
  });

  const ok = fn({ readyState: 1, send: (m) => sent.push(JSON.parse(m)) }, {
    id: '00000000-0000-4000-8000-000000000002',
    cmd: 'codex',
    // _providerResumeId intentionally absent — the codex thread has not linked yet.
  }, '00000000-0000-4000-8000-000000000002', 188, 45, 'snapshot', { requireDimsMatch: true });

  assert.equal(removed, false, 'a valid codex seed must not be deleted on a transient-unknown id');
  assert.equal(ok, true, 'the seed should still be served');
  assert.equal(sent.length, 1);
  assert.notEqual(
    diagnostics.at(-1)?.name, 'scrollback-snapshot-identity-mismatch',
    'must not record a false identity mismatch',
  );
});

test('_sendRestoredScrollbackSnapshotFile guards a linked codex thread whose id differs from the CTM session id', () => {
  // Once linked, _providerResumeId holds the real codex thread id. A seed carrying a
  // DIFFERENT thread id is genuinely foreign (repurposed tab) and must still be withheld —
  // the guard must remain functional now that the expected id mirrors the write path.
  const diagnostics = [];
  let removed = false;
  const sent = [];
  const fn = load({
    _getScrollbackStore: () => ({
      read: () => ({ agentSessionId: 'thread-OLD', data: 'history', cols: 188, rows: 45, fp: 'fp-1' }),
      remove: (id) => { assert.equal(id, 'ctm-session-9'); removed = true; },
    }),
    recordSessionDiagnostic: (id, name, payload) => diagnostics.push({ id, name, payload }),
  });

  const ok = fn({ readyState: 1, send: (m) => sent.push(JSON.parse(m)) }, {
    id: 'ctm-session-9',
    cmd: 'codex',
    _providerResumeId: 'thread-NEW',
  }, 'ctm-session-9', 188, 45, 'snapshot', { requireDimsMatch: true });

  assert.equal(ok, false);
  assert.equal(sent.length, 0);
  assert.equal(removed, true);
  assert.equal(diagnostics.at(-1).name, 'scrollback-snapshot-identity-mismatch');
});

// Retiring the
// composed terminal seed for claude split into two consumers that used to share one gate
// (_rolloutHistoryAgentType, renamed _transcriptHistoryProvider in place, same 6 call sites):
//   - the paged older-transcript-history API (apiSessionHistoryWindow / serveTranscriptHistoryV2)
//     keeps its CURRENT behavior for claude -- _transcriptHistoryProvider still resolves 'claude'.
//   - the composed-seed gate (_codexRolloutHistoryActive) now requires 'codex' explicitly, so
//     every one of its 10 snapshot/attach/activation call sites stops composing for claude.
function loadRolloutGate(stubs = {}) {
  const ctx = Object.assign({
    detectAgentType: (cmd) => {
      const c = String(cmd || '');
      if (c.includes('codex')) return 'codex';
      if (c.includes('claude')) return 'claude';
      return '';
    },
    CTM_CODEX_ROLLOUT_HISTORY_ENABLED: true,
    _codexRowHistoryBase: () => ({ id: 'row-1', count: 3, renderFresh: true, version: 1 }),
  }, stubs);
  const code = ['_transcriptHistoryProvider', '_codexRolloutHistoryActive']
    .map((name) => extractFunctionSource(server, name, { kind: 'function', sourcePath: SERVER_PATH }).text)
    .join('\n');
  vm.runInNewContext(`${code}\nthis._provider = _transcriptHistoryProvider; this._active = _codexRolloutHistoryActive;`, ctx);
  return { provider: ctx._provider, active: ctx._active };
}

test('pager-unchanged: _transcriptHistoryProvider still resolves "claude" for a claude session', () => {
  const { provider } = loadRolloutGate();
  assert.equal(provider({ cmd: 'claude --resume xyz' }), 'claude');
});

test('_transcriptHistoryProvider: a codex session resolves to "codex" when its own kill switch is on (unchanged)', () => {
  const { provider } = loadRolloutGate();
  assert.equal(provider({ cmd: 'codex --resume xyz' }), 'codex');
});

test('_transcriptHistoryProvider: a codex session resolves to null when CTM_CODEX_ROLLOUT_HISTORY is off (unchanged)', () => {
  const { provider } = loadRolloutGate({ CTM_CODEX_ROLLOUT_HISTORY_ENABLED: false });
  assert.equal(provider({ cmd: 'codex --resume xyz' }), null);
});

test('_codexRolloutHistoryActive is false for claude even with a usable row source (composed seed retired)', () => {
  const { active } = loadRolloutGate();
  assert.equal(active({ cmd: 'claude --resume xyz' }, 'sid-1'), false);
});

test('_codexRolloutHistoryActive is unchanged for codex with a usable row source', () => {
  const { active } = loadRolloutGate();
  assert.equal(active({ cmd: 'codex --resume xyz' }, 'sid-1'), true);
});
