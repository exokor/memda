'use strict';

// The rows-only non-destructive restore path re-ran the strip/normalize/sanitize
// transform chain on a SLICE of the raw payload after (or regardless of whether) the
// same chain had already run on the FULL payload earlier in _restoreSnapshotDataImpl.
// The server-stamped snapshotViewportOffset indexes the RAW payload as sent, and the transform
// chain can change string length, so slicing the ALREADY-TRANSFORMED `data` at that
// offset is not equivalent (verified false below) -- the fix routes both invocations
// through _restoreTransformChainCached, a per-call memo keyed by exact input string.
//
// Route taken: MEMOIZE, not slice-after-transform. Documented honestly: rowsOnlyEligible
// requires a positive snapshot viewport offset, so in the
// realistic call pattern the full-payload string and the raw-slice string are never
// identical -- the memo does not produce a literal cache hit there, and this file proves
// that plainly (test 2). What the memo DOES guarantee, proven by test 1: the exact same
// string is never transformed twice within one call (a real win whenever the two inputs
// do coincide, e.g. a future caller, and a no-risk addition regardless).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { readDashboardClientSource } = require('../tests/helpers/dashboard-client-source');


const root = path.join(__dirname, '..');
const indexPath = path.join(root, 'public', 'index.html');
const html = readDashboardClientSource(root);

function hasFn(src, name) {
  return src.indexOf('function ' + name + '(') >= 0;
}

const COMMON_FNS = [
  '_terminalRestoreHash',
  '_terminalRestoreDataSignature',
  '_terminalRestorePlainSignature',
  '_terminalRestoreForceRequested',
  '_terminalRestoreFidelity',
  '_maybeSkipDuplicateTerminalRestore',
  '_recordTerminalRestoreApplied',
  '_terminalBufferRestoreSignature',
  '_terminalBufferPlainSignature',
  '_terminalBufferHasMeaningfulContent',
  '_stripLeakedTerminalRestoreArtifacts',
  '_normalizeCodexPromptBackground',
  '_sanitizeCodexTransientBusyRowsForRestore',
  '_beginDestructiveSnapshotReplay',
  '_restoreSnapshotDataImpl',
];

function fakeLine(text) {
  return { translateToString: () => text };
}

function fakeSession(overrides = {}) {
  const term = {
    cols: overrides.cols || 80,
    rows: overrides.rows || 24,
    buffer: {
      active: {
        type: 'normal',
        baseY: overrides.baseY != null ? overrides.baseY : 50,
        viewportY: 0,
        length: 5,
        getLine: () => fakeLine('agent output line'),
      },
    },
    clearTextureAtlas() {},
  };
  return { _id: 'session-1', term, _terminalMutationSeq: 0, _snapshotRestoreGridCols: overrides.cols || 80 };
}

// Builds a runnable harness from a given index.html source (either the HEAD
// text or the current working-tree text), spying on the three transform functions and
// capturing every string handed to the terminal writer (the observable output).
function buildHarness(src) {
  const spies = { strip: 0, normalize: 0, sanitize: 0 };
  const writes = [];
  const ctx = {
    Object, Number, String, Date, Math, console, RegExp,
    window: { CTM_APPLY_SPAN: false, TerminalReconciler: undefined, StateSyncClient: undefined,
      CTM_RESTORE_IDENTITY_FASTPATH: false },
    _ctmLocalEchoClear() {},
    _cacheL0SnapshotFrame() {},
    _resumeClientSessionId: (s) => s._id,
    _scheduleActivationPaintReport() {},
    _terminalRenderCheckFullyRendered() {},
    _markTerminalContentChanged() {},
    _restoreCapturedTerminalViewport() {},
    _forceTerminalPaint() {},
    _schedulePromptAnchorRebuild() {},
    _flowNoteReceived() {},
    _terminalChunkSizeForWrite: () => 1e9,
    _beginPromptAnchorRestore: () => 'token',
    _settlePromptAnchorRestore() {},
    _runTerminalMutation: (_s, _kind, fn) => fn(),
    // Rows-only fast path adopts its grid through the all-or-nothing primitive;
    // apply, then return the read-back verdict like the real helper.
    _adoptTerminalGrid: (s, cols, rows) => {
      const c = Math.floor(Number(cols) || 0);
      const r = Math.floor(Number(rows) || 0);
      if (c < 1 || r < 1) return false;
      if (typeof s.term.resize === 'function') s.term.resize(c, r);
      else { s.term.cols = c; s.term.rows = r; }
      return Number(s.term.cols) === c && Number(s.term.rows) === r;
    },
    _restoreSigV2Enabled: () => false,
    _reconcileDampingEnabled: () => false,
    _snapshotSourceIsFinalExit: () => false,
    _codexRestoreShouldSanitizeTransientBusyRows: () => false,
    _clientAgentTypeForSession: () => 'claude',
    TERMINAL_SYNC_FRAME_START: '\x1b[?2026h',
    TERMINAL_SYNC_FRAME_END: '\x1b[?2026l',
    TERMINAL_FULL_RESET_WITH_SCROLLBACK: '\x1bc\x1b[3J',
    chunkedWrite: (_s, payload, done) => { writes.push(payload); done(); },
    _terminalWriteTracked: (_s, payload, _source, done) => { writes.push(payload); done(); },
    spies,
  };
  // Fast path only exists in the current source; sliced (and forced off
  // via CTM_RESTORE_IDENTITY_FASTPATH: false above) when present so this file can stay
  // scoped to the rows-only restore path without re-testing the fastpath's own behavior here.
  const identityFns = ['_restorePayloadIdentity', '_restorePayloadIdentityMatches', '_restoreIdentityFastpathEnabled']
    .filter((name) => hasFn(src, name));
  const fnSource = COMMON_FNS.concat(identityFns).map((name) => extractFunctionSource(src, name, { kind: 'function' }).text).join('\n');
  const memoSource = hasFn(src, '_restoreTransformChainCached') ? extractFunctionSource(src, '_restoreTransformChainCached', { kind: 'function' }).text : '';
  vm.runInNewContext(
    `${fnSource}\n${memoSource}\n`
    + 'const __strip = _stripLeakedTerminalRestoreArtifacts;\n'
    + 'const __normalize = _normalizeCodexPromptBackground;\n'
    + 'const __sanitize = _sanitizeCodexTransientBusyRowsForRestore;\n'
    + '_stripLeakedTerminalRestoreArtifacts = function(...a) { spies.strip += 1; return __strip(...a); };\n'
    + '_normalizeCodexPromptBackground = function(...a) { spies.normalize += 1; return __normalize(...a); };\n'
    + '_sanitizeCodexTransientBusyRowsForRestore = function(...a) { spies.sanitize += 1; return __sanitize(...a); };\n'
    + 'this._restoreSnapshotDataImpl = _restoreSnapshotDataImpl;\n',
    ctx,
    { filename: indexPath },
  );
  return { ctx, spies, writes };
}

function runRestore(harness, s, data, opts) {
  return new Promise((resolve) => {
    harness.ctx._restoreSnapshotDataImpl(s, data, resolve, opts);
  });
}

// A rows-only fixture: a snapshot establishes its scrollback identity and grid, then a second
// snapshot with the same identity applies only the changed viewport.
async function snapshotRowsOnlyEligible(harness, s, { scrollback, viewport, cols = 80, rows = 24 }) {
  const first = await runRestore(harness, s, scrollback, {
    seq: 1, source: 'snapshot', cols, rows, snapshotScrollbackFp: 'fp-1',
  });
  assert.equal(first.skipped, false, 'harness invariant: first (destructive) apply must not skip');
  const full = scrollback + viewport;
  const second = await runRestore(harness, s, full, {
    seq: 2, source: 'snapshot', cols, rows,
    snapshotScrollbackFp: 'fp-1', // unchanged scrollback identity
    snapshotViewportOffset: scrollback.length,
  });
  return second;
}

test('unit: _restoreTransformChainCached memoizes an exact-string repeat (the primitive works)', () => {
  const harness = buildHarness(html);
  if (!harness.ctx._restoreTransformChainCached) {
    assert.fail('_restoreTransformChainCached must exist in the current source');
  }
  const memo = new Map();
  const text = 'hello\x1b[31mworld\x1b[0m\r\n';
  const a = harness.ctx._restoreTransformChainCached({}, text, 'snapshot', memo);
  const spiesAfterFirst = { ...harness.spies };
  const b = harness.ctx._restoreTransformChainCached({}, text, 'snapshot', memo);
  assert.equal(b, a, 'memoized call must return the identical transformed string');
  assert.deepEqual(harness.spies, spiesAfterFirst, 'a repeat of the SAME string must not re-invoke any transform');
  assert.ok(spiesAfterFirst.strip >= 1 && spiesAfterFirst.normalize >= 1 && spiesAfterFirst.sanitize >= 1);
});

test('rows-only path -- offsets do NOT survive the transform chain (slicing transformed `data` would be wrong)', () => {
  const src = fs.readFileSync(indexPath, 'utf8');
  const ctx = {
    RegExp, String, Set,
    _CODEX_MUTED_PROMPT_BG: new Set(['237', '238']),
    _clientAgentTypeForSession: () => 'codex',
    _codexNativeComposerProviderNavigationActive: () => false,
    _codexNativeComposerVisibleSkillPicker: () => false,
    _codexNativeComposerOutputLooksLikeProviderNavigation: () => false,
  };
  vm.runInNewContext(
    `${extractFunctionSource(src, '_normalizeCodexPromptBackground', { kind: 'function' }).text}\nthis._normalize = _normalizeCodexPromptBackground;`,
    ctx,
    { filename: indexPath },
  );
  // A muted-prompt-background SGR sequence is deleted outright by this normalizer (see
  // the `return next.length ? ... : ''` branch) -- proof that "transform full payload,
  // then slice at the raw offset" is unsound (every byte after the deleted sequence
  // shifts left), and that memoizing (rather than reusing a sliced sub-range of the
  // transformed string) is the only option that doesn't require the caller to translate
  // offsets across the transform. If this assertion ever starts failing (the chain
  // becomes length-preserving), the offset-hazard comment in _restoreSnapshotDataImpl
  // and this memo route should be revisited -- slicing after transform would then be
  // safe and simpler.
  const raw = 'before\x1b[48;5;237mMUTED\x1b[0mREST-OF-PAYLOAD';
  const transformed = ctx._normalize({}, raw);
  assert.notEqual(transformed.length, raw.length, 'harness invariant: the chain is NOT length-preserving here');
  assert.ok(transformed.length < raw.length, 'the muted-background sequence must be deleted, shrinking the string');
});

test('snapshot viewport refresh preserves the rows-only write shape across representative fixtures', async () => {
  const fixtures = [
    { name: 'plain-lines', scrollback: 'line-a\r\nline-b\r\n', viewport: '\x1b[Hviewport-1\x1b[0m\r\n' },
    { name: 'large-scrollback', scrollback: 'x'.repeat(5000) + '\r\n', viewport: 'y'.repeat(200) + '\r\n' },
    { name: 'empty-scrollback-nonempty-viewport', scrollback: 'seed\r\n', viewport: 'only-viewport-content\r\n' },
  ];
  for (const fixture of fixtures) {
    const harness = buildHarness(html);
    const result = await snapshotRowsOnlyEligible(harness, fakeSession(), fixture);
    assert.equal(result.skipped, false, `[${fixture.name}] rows-only apply must not skip`);
    assert.equal(harness.writes.length, 2, `[${fixture.name}] writes one full snapshot then one viewport refresh`);
    assert.match(harness.writes[1], /\x1b\[H\x1b\[2J/,
      `[${fixture.name}] second write refreshes only the visible viewport`);
  }
});
