'use strict';
// @test-inputs: ../public/index.html ../public/js/terminal/runtime-16.js ../public/js/terminal/runtime-04.js ../public/js/index/

// The hub-page freeze.
//
// The keyframe telemetry this test models (synthetic values): {"gate":"request-keyframe",
// "kind":"keyframe","cols":197,"frameCols":196,"requestSent":true,"latchHaveSeq":-1} and
// {"stalledMs":1000,"receivedSeq":500,"appliedSeq":0} -- a content-v2 keyframe whose surface grid
// (196x45) is NARROWER than the pane (197x45) is skipped forever while the agent streams, so nothing
// is ever applied or ACKed.
//
// Root cause: `_adoptStateSyncContentSurfaceGrid` (public/js/terminal/runtime-16.js) resizes under
// `_suppressResize`, and the agent-TUI narrow pin in the `term.resize` wrapper (public/index.html)
// refuses any narrower cols while `_isSessionStreaming(sess)` -- so the adoption fails, `setDims`
// reports "skip" and `applyFrame` requests another keyframe, forever.
//
// The pin exists to avoid a PTY resize (SIGWINCH) mid-stream. Adopting the PTY's OWN grid sends
// none: `term.onResize` returns early while `_suppressResize`. The marker therefore carries the
// exact target grid from the one call that can reach the PTY, and the wrapper honours it only at
// those exact cols. A narrower adoption still owes this viewer's own fit.
//
// This harness runs the REAL wrapper text from public/index.html, the REAL
// `_adoptStateSyncContentSurfaceGrid` + `_undoRefusedTerminalGridAdoption` bodies and the REAL
// StateSyncClient.applyFrame, with the production composition (`_stateSyncFrameDeps`' v2 branch:
// `setDims` is the pane controller's INVERTED convention, `!_adoptStateSyncContentSurfaceGrid`),
// and it models the production `term.onResize` handler (public/index.html) as the only path that
// can put a resize on the wire -- so the assertion is real, not a tautology.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const StateSyncClient = require('../public/js/state-sync-client');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'public', 'index.html');
const RUNTIME_16_PATH = path.join(ROOT, 'public', 'js', 'terminal', 'runtime-16.js');
const RUNTIME_04_PATH = path.join(ROOT, 'public', 'js', 'terminal', 'runtime-04.js');
const indexSource = fs.readFileSync(INDEX_PATH, 'utf8');
const runtime16Source = fs.readFileSync(RUNTIME_16_PATH, 'utf8');
const runtime04Source = fs.readFileSync(RUNTIME_04_PATH, 'utf8');

const PANE = { cols: 197, rows: 45 };
const SURFACE = { cols: 196, rows: 45 };

// The wrapper is an inline statement pair inside createTerminal, not a named function, so it is
// sliced by its own start marker and the first `\n  };` terminator after it (both asserted).
function wrapperSource() {
  const start = indexSource.indexOf('const _ctmOrigTermResize = term.resize.bind(term);');
  assert.ok(start >= 0, 'the term.resize wrapper must exist in public/index.html');
  const end = indexSource.indexOf('\n  };\n', start);
  assert.ok(end > start, 'the term.resize wrapper must terminate with `\n  };`');
  const text = indexSource.slice(start, end + '\n  };\n'.length);
  assert.ok(text.includes('_ptyGridAdoption'), 'the sliced wrapper must be the adoption version');
  assert.ok(text.includes('return _ctmOrigTermResize(c, rows);'), 'the wrapper must still reach the real resize');
  return text;
}

function loadWith(context, statement) {
  // eslint-disable-next-line no-new-func
  return new Function('context', `with (context) { ${statement} }`)(context);
}

function loadFn(context, source, name) {
  return loadWith(context, `return (${extractFunctionSource(source, name).text});`);
}

function harness({ pane = PANE, streaming = true, proposal = { cols: 220, rows: 45 }, pinRows = 0 } = {}) {
  const wire = [];    // _sendTerminalResizeIfChanged -> the resize the server would see
  const layout = [];  // _markTerminalLayoutChanged
  const refused = []; // _noteAgentGridNarrowRefused -> the owed narrow
  const owed = [];    // _noteTerminalFitOwed
  const measurements = [];
  const term = {
    cols: pane.cols,
    rows: pane.rows,
    _resizeListener: null,
    // The un-pinned xterm resize: it lands the grid and fires onResize, exactly like the real one.
    resize(cols, rows) {
      term.cols = Number(cols);
      term.rows = pinRows ? Math.min(Number(rows), pinRows) : Number(rows);
      if (typeof term._resizeListener === 'function') term._resizeListener({ cols: term.cols, rows: term.rows });
      return true;
    },
    onResize(listener) { term._resizeListener = listener; },
    write(data, complete) { if (typeof complete === 'function') complete(); return true; },
  };
  const session = { _id: 'sess-1', term, _suppressResize: false, _ptyGridAdoption: null };
  const context = {
    Math, Number, String, Array, Object, JSON, Date, Set, TypeError, Error, Promise,
    term,
    id: session._id,
    state: { sessions: new Map([[session._id, session]]) },
    CTM_AGENT_MIN_FIT_COLS: 60,
    _isAgentTuiSession: () => true,
    _fitAgentPaneEnabled: () => true, // fit-the-pane (the shipped default)
    _pinAgentGridWidthEnabled: () => true,
    _isSessionStreaming: () => streaming,
    _noteAgentGridNarrowRefused: (s, id, cols) => { refused.push({ id, cols }); },
    // The real helper (runtime-18.js) is covered by tests/terminal-grid-pane-fit.test.js;
    // here it is a recorder, so the assertion is about the CALL SITE the wrapper added.
    _terminalLocalFitProposal: () => proposal,
    _noteTerminalFitOwed: (s, id, cause, want) => {
      if (!s || !s.term) return null;
      const proposalValue = want || context._terminalLocalFitProposal(s);
      owed.push({ id, cause, proposal: proposalValue });
      s._terminalFitOwed = s._terminalFitOwed || { since: Date.now(), streamingAt: 0, cause };
      return s._terminalFitOwed;
    },
    _recordTerminalFitMeasurement: (s, id, grid) => { measurements.push({ id, grid }); return { measurementId: 1 }; },
    _runFrameGateMutation: (s, scope, mutation) => mutation(),
    _markTerminalLayoutChanged: () => { layout.push('xterm-resize'); },
    _sendTerminalResizeIfChanged: (s, id, reason, opts) => { wire.push({ id, reason, opts }); return true; },
    window: { TerminalGeometryClaim: {} },
  };
  // Production wiring (public/index.html): the onResize handler is the only resize path that
  // reaches the server, and it steps aside while _suppressResize is set.
  term.onResize(({ cols, rows }) => {
    const s = context.state.sessions.get(context.id);
    if (s && s._suppressResize) return; // Skip during font metric refresh
    context._markTerminalLayoutChanged(s, 'xterm-resize');
    context._sendTerminalResizeIfChanged(s, context.id, 'xterm-resize', { cols, rows });
  });
  loadWith(context, `${wrapperSource()}\nreturn null;`);
  context._adoptStateSyncContentSurfaceGrid = loadFn(context, runtime16Source, '_adoptStateSyncContentSurfaceGrid');
  context._undoRefusedTerminalGridAdoption = loadFn(context, runtime04Source, '_undoRefusedTerminalGridAdoption');
  return { context, session, term, wire, layout, refused, owed, measurements };
}

// The production v2 composition: applyFrame's deps.setDims is the pane controller's inverted
// convention (true = skip), and the pane's adoption is the real runtime-16 body.
function frameDeps(h, frame, log) {
  return {
    setDims: () => h.context._adoptStateSyncContentSurfaceGrid(h.session, frame) !== true,
    writeFrame: (out, complete) => { log.writes.push(out); complete(); },
    sendAck: (seq) => log.acks.push(seq),
    requestKeyframe: (reason) => log.keyframes.push(reason),
    onSkipped: (gate, f, info) => log.skipped.push({ gate, seq: f.seq, info }),
    reportError: (scope, error) => log.errors.push({ scope, message: String((error && error.message) || error) }),
  };
}

function newLog() {
  return { writes: [], acks: [], keyframes: [], skipped: [], errors: [] };
}

const DIGEST = '0'.repeat(64);

// A wire-shaped content-v2 keyframe: `validateFrameEnvelope` (parts/01-verify-frame.js) requires
// a complete ascending changedRows cover and a sha256-cell-v1 digest per changed row.
function keyframe({ seq = 1, surface: surfaceOverrides = {} } = {}) {
  const surface = { id: 'live', epoch: 1, top: 1, cols: SURFACE.cols, rows: SURFACE.rows, mouse: null, ...surfaceOverrides };
  const changedRows = Array.from({ length: surface.rows }, (_, index) => index + 1);
  return {
    type: 'frame-v2', kind: 'keyframe', seq, baseSeq: 0, gridRevision: seq, baseGridRevision: 0,
    id: 'sess-1', socketGeneration: 7,
    cols: surface.cols, rows: surface.rows,
    ansiPatch: 'KEYFRAME', surface, changedRows,
    rowDigests: { algorithm: 'sha256-cell-v1', values: changedRows.map(() => DIGEST) },
    cursor: { row: 1, col: 1, visible: true },
  };
}

test('a streaming agent session adopts a narrower keyframe surface grid (apply, write, ack)', () => {
  const h = harness();
  const log = newLog();
  const frame = keyframe();
  assert.ok(!h.session._stateSyncBaseline, 'the client starts with no baseline');

  const action = StateSyncClient.applyFrame(h.session, h.term, frame, frameDeps(h, frame, log));

  assert.equal(action, 'apply', 'the narrower keyframe is applied, not skipped');
  assert.deepEqual({ cols: h.term.cols, rows: h.term.rows }, { cols: 196, rows: 45 }, 'the term is on the PTY grid');
  assert.equal(log.writes.length, 1, 'the frame is written');
  assert.ok(log.writes[0].startsWith('KEYFRAME'), 'the patch is the frame payload plus its cursor tail');
  assert.deepEqual(log.acks, [1], 'and ACKed');
  assert.deepEqual(log.skipped, [], 'onSkipped is not called');
  assert.deepEqual(log.keyframes, [], 'and no keyframe is requested');
  assert.deepEqual(log.errors, []);
  assert.equal(h.session._ptyGridAdoption, null, 'the adoption marker is cleared in `finally`');
  assert.equal(h.session._suppressResize, false, 'the suppression flag is restored');
  assert.equal(h.session._lastResizeSentCols, 196, 'the adopted grid seeds the resize baseline');
  assert.equal(h.session._lastResizeSentRows, 45);
  assert.deepEqual(h.measurements.map((m) => m.grid), [{ cols: 196, rows: 45 }], 'the adopted grid mints its measurement');
  assert.deepEqual(h.refused, [], 'the pin recorded no refusal for the PTY grid');
});

test('the adoption puts no resize message on the wire (the pin is bypassed, not defeated)', () => {
  const h = harness();
  const log = newLog();
  const frame = keyframe();
  assert.equal(StateSyncClient.applyFrame(h.session, h.term, frame, frameDeps(h, frame, log)), 'apply');
  assert.deepEqual(h.wire, [], 'no resize reached the server');
  assert.deepEqual(h.layout, [], 'and no pseudo-resize layout change was recorded');

  // Non-vacuous: the same handler DOES report the grid it really holds when the wrapper refuses.
  const pinned = harness();
  pinned.term.resize(150, 45);
  assert.equal(pinned.wire.length, 1, 'the refusal path still reports the held grid');
  assert.deepEqual({ cols: pinned.wire[0].opts.cols, rows: pinned.wire[0].opts.rows }, { cols: 197, rows: 45 });
});

test('a narrower DELTA (baseSeq != 0) still requests a keyframe and never adopts', () => {
  const h = harness();
  const log = newLog();
  h.session._stateSyncBaseline = { seq: 1, gridRevision: 1, surfaceEpoch: 1, socketGeneration: 7 };
  const delta = {
    type: 'frame-v2', kind: 'delta', seq: 2, baseSeq: 1, gridRevision: 2, baseGridRevision: 1,
    id: 'sess-1', socketGeneration: 7, cols: SURFACE.cols, rows: SURFACE.rows,
    ansiPatch: 'DELTA', surface: { id: 'live', epoch: 1, top: 1, cols: SURFACE.cols, rows: SURFACE.rows, mouse: null },
    changedRows: [1], rowDigests: { algorithm: 'sha256-cell-v1', values: [DIGEST] },
    cursor: { row: 1, col: 1, visible: true },
  };

  const action = StateSyncClient.applyFrame(h.session, h.term, delta, frameDeps(h, delta, log));

  assert.equal(action, 'request-keyframe');
  assert.deepEqual({ cols: h.term.cols, rows: h.term.rows }, { cols: 197, rows: 45 }, 'the pane grid is untouched');
  assert.deepEqual(log.writes, [], 'the delta is not written');
  assert.deepEqual(log.acks, [], 'and not ACKed');
  assert.deepEqual(log.keyframes, ['dims-skip:seq=2'], 'the dims-skip gate asks for a keyframe');
  assert.deepEqual(log.skipped.map((s) => s.gate), ['request-keyframe']);
  assert.deepEqual(h.wire, [], 'a delta never resizes the PTY');
});

test('a narrow resize with no adoption marker is still refused while streaming (pin intact)', () => {
  const h = harness();
  assert.equal(h.session._ptyGridAdoption, null, 'no adoption is in flight');

  h.term.resize(150, 45);

  assert.deepEqual({ cols: h.term.cols, rows: h.term.rows }, { cols: 197, rows: 45 }, 'the narrow is refused');
  assert.deepEqual(h.refused, [{ id: 'sess-1', cols: 150 }], 'the owed narrow is recorded by the pin');
  assert.deepEqual(h.owed, [], 'the wrapper records no owed fit itself -- the pin path owns that');

  // The legacy pin branch (fit-the-pane off) is untouched too.
  const legacy = harness({ streaming: true });
  legacy.context._fitAgentPaneEnabled = () => false;
  legacy.term.resize(150, 45);
  assert.deepEqual({ cols: legacy.term.cols, rows: legacy.term.rows }, { cols: 197, rows: 45 });

  // ...and a marker for a DIFFERENT grid does not exempt anything (exact cols only).
  const other = harness();
  other.session._ptyGridAdoption = { cols: 120, rows: 45 };
  other.term.resize(150, 45);
  assert.deepEqual({ cols: other.term.cols, rows: other.term.rows }, { cols: 197, rows: 45 });
  assert.deepEqual(other.refused, [{ id: 'sess-1', cols: 150 }]);
});

test('a narrower adoption records the viewer fit as owed, cause surface-adopted-narrow', () => {
  const h = harness({ proposal: { cols: 220, rows: 45 } });
  const log = newLog();
  const frame = keyframe();
  assert.equal(StateSyncClient.applyFrame(h.session, h.term, frame, frameDeps(h, frame, log)), 'apply');

  assert.equal(h.owed.length, 1, 'exactly one owed fit');
  assert.equal(h.owed[0].cause, 'surface-adopted-narrow');
  assert.equal(h.owed[0].id, 'sess-1');
  assert.deepEqual(h.owed[0].proposal, { cols: 220, rows: 45 }, 'the pane proposal rides along');
  assert.equal(h.session._terminalFitOwed.cause, 'surface-adopted-narrow');

  // A WIDER adoption owes nothing: `priorCols > cols` is the only case that records one.
  const wider = harness({ pane: { cols: 150, rows: 40 }, proposal: { cols: 220, rows: 45 } });
  const widerFrame = keyframe({ cols: 200, rows: 44, surface: { cols: 200, rows: 44 } });
  assert.equal(StateSyncClient.applyFrame(wider.session, wider.term, widerFrame, frameDeps(wider, widerFrame, newLog())), 'apply');
  assert.deepEqual({ cols: wider.term.cols, rows: wider.term.rows }, { cols: 200, rows: 44 });
  assert.deepEqual(wider.owed, [], 'a wider PTY grid leaves nothing owed');
});

test('a partially applied adoption is undone whole and reports false', () => {
  // The partial-adoption shape: cols land, rows are refused -> the grid must not become a hybrid.
  const h = harness({ pinRows: 45 });
  const log = newLog();
  const frame = keyframe({ cols: 196, rows: 60, surface: { cols: 196, rows: 60 } });

  const action = StateSyncClient.applyFrame(h.session, h.term, frame, frameDeps(h, frame, log));

  assert.equal(action, 'request-keyframe', 'a grid the term cannot hold is not adopted');
  assert.deepEqual({ cols: h.term.cols, rows: h.term.rows }, { cols: 197, rows: 45 }, 'the prior grid is restored whole');
  assert.deepEqual(log.writes, [], 'no grid-relative bytes are written');
  assert.deepEqual(log.acks, [], 'and nothing is ACKed');
  assert.deepEqual(h.measurements, [], 'a grid the term never reached mints no measurement');
  assert.deepEqual(h.owed, [], 'and owes no fit -- the pane still fits');
  assert.deepEqual(h.wire, [], 'the undo is suppressed, so nothing reaches the server');
  assert.equal(h.session._ptyGridAdoption, null, 'the marker never survives a refused adoption');
});

test('the PTY-grid adoption marker is assigned a non-null value in exactly one place (runtime-16.js)', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'vendor') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(path.join(ROOT, 'public', 'js'));
  files.push(INDEX_PATH);

  const assignments = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/_ptyGridAdoption\s*=\s*([^;\n]+)/g)) {
      assignments.push({ file: path.relative(ROOT, file), rhs: match[1].trim() });
    }
  }
  const nonNull = assignments.filter((entry) => entry.rhs !== 'null');
  assert.deepEqual(nonNull.map((entry) => entry.file), ['public/js/terminal/runtime-16.js'],
    'only the content-v2 adoption may mark a PTY grid');
  assert.deepEqual(nonNull.map((entry) => entry.rhs), ['{ cols, rows }'], 'the marker carries the exact target');
  assert.equal(assignments.filter((entry) => entry.rhs === 'null').length, 1, 'it is cleared in exactly one `finally`');
});

test('the marker is set around the adoption resize and cleared even when the frame gate refuses it', () => {
  const h = harness();
  const seen = [];
  h.context._runFrameGateMutation = (s, scope, mutation) => {
    seen.push({ scope, marker: s._ptyGridAdoption && { ...s._ptyGridAdoption } });
    mutation();
    return false; // the frame gate queues/refuses the mutation
  };
  const frame = keyframe();
  assert.equal(h.context._adoptStateSyncContentSurfaceGrid(h.session, frame), false, 'a refused gate is not an adoption');
  assert.deepEqual(seen, [{ scope: 'content-v2-surface-grid', marker: { cols: 196, rows: 45 } }],
    'the wrapper sees the exact target during the mutation');
  assert.equal(h.session._ptyGridAdoption, null, 'and never after it');
});

test('the pin is only exempted for the marked cols, and the exemption is what lands the grid', () => {
  const h = harness();
  // A resize the adoption did not mark stays pinned...
  h.session._ptyGridAdoption = { cols: 196, rows: 45 };
  h.term.resize(180, 45);
  assert.deepEqual({ cols: h.term.cols, rows: h.term.rows }, { cols: 197, rows: 45 }, 'cols outside the marker stay pinned');
  assert.deepEqual(h.refused, [{ id: 'sess-1', cols: 180 }]);
  // ...and the marked cols go through, with the rows the caller asked for.
  h.term.resize(196, 45);
  assert.deepEqual({ cols: h.term.cols, rows: h.term.rows }, { cols: 196, rows: 45 });
  const frame = keyframe();
  assert.equal(StateSyncClient.applyFrame(h.session, h.term, frame, frameDeps(h, frame, newLog())), 'apply');
});
