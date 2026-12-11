'use strict';

//
// The problem this file pins: the heartbeat-driven `reconcile-dims-reassert` senders
// (public/index.html) re-sent a geometry claim at the SAME grid every ~2 s forever, because
// they passed force:true unconditionally and force bypasses the same-dims dedupe in
// `_sendTerminalResizeIfChanged`.
//
// The regression this file now pins: an earlier attempt ended that loop by writing the resize
// dedupe's own baseline (`_lastResizeSentCols/Rows`) from the GEOMETRY-CLAIM branch, and by
// making the reassert's `force` a function of those fields. The claim branch sends a
// `terminal-geometry-claim-v2`, stores `_terminalGeometryPendingResizeV2` and returns false;
// the claim ACK replays that coalesced resize through the same chokepoint with the caller's
// ORIGINAL opts. So for every unforced caller (`xterm-resize`, `fit-preserving-viewport`,
// `activation-grid-apply`, `snapshot-dim-mismatch`, the authority re-drives) the replay hit
// `sameAsLast && !opts.force` and no `resize` message ever reached the wire -- only the
// `resize` message resizes the PTY and records the server's viewer dims, so the PTY and the
// headless mirror stayed on the old grid while the browser rendered the new one
// (content-surface-grid NACK / width-identity garble). And the reassert that used to repair
// exactly that was inverted: force was granted precisely when the dedupe would have passed
// anyway and denied precisely when it would have blocked.
//
// This file: the claim branch records `_lastGeometryClaimSentCols/Rows/At` (its own
// fields, cleared wherever a pending claim is discarded), the resize dedupe baseline is
// written only by a real send, and the reassert senders skip the call entirely when the grid
// they want to assert is already out as a claim (`_reassertAlreadyClaimed`) and otherwise
// force, exactly as before.
//
// This drives the REAL runtime slices together (measurement ledger + geometry runtime are
// real; only DOM/WS effects are reduced), same convention as
// tests/geometry-claim-roundtrip.test.js -- including its `candidate` pre-patch idiom, used
// here to keep that shape itself executable as red-first evidence.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createMeasurementLedger, buildGeometryClaim } = require('../public/js/terminal-geometry-claim');
const { evaluateGeometryClaimAck } = require('../public/js/terminal-geometry-claim-ack');
const { createSessionGeometryRuntime } = require('../public/js/session-geometry-runtime');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const sources = {
  runtime01: fs.readFileSync(path.join(root, 'public/js/terminal/runtime-01.js'), 'utf8'),
  runtime02: fs.readFileSync(path.join(root, 'public/js/terminal/runtime-02.js'), 'utf8'),
  runtime04: fs.readFileSync(path.join(root, 'public/js/terminal/runtime-04.js'), 'utf8'),
  runtime18: fs.readFileSync(path.join(root, 'public/js/terminal/runtime-18.js'), 'utf8')
  + fs.readFileSync(path.join(root, 'public/js/terminal/runtime-18-b.js'), 'utf8'),
};

function slice(file, name) {
  return extractFunctionSource(sources[file], name, { kind: 'function' }).text;
}

const currentSource = slice('runtime01', '_currentTerminalGeometryMeasurementV2');
const claimSource = slice('runtime01', '_sendTerminalGeometryClaimV2');
const ackSource = slice('runtime02', '_onTerminalGeometryClaimAckV2');
const resizeSource = slice('runtime02', '_sendTerminalResizeIfChanged');
const runtimeForSource = slice('runtime04', '_sessionGeometryRuntimeFor');
const snapshotSource = slice('runtime04', '_sessionGeometrySnapshot');
const measurementContextSource = slice('runtime01', '_terminalGeometryMeasurementContextV2');
const recordSource = slice('runtime18', '_recordTerminalFitMeasurement');
const alreadyClaimedSource = slice('runtime02', '_reassertAlreadyClaimed');

// The exact shape: the geometry-claim branch writes the RESIZE dedupe baseline instead of
// its own claim fields. Everything else is the production source.
function prePatchResizeSource() {
  const candidate = resizeSource.replace(
    /s\._lastGeometryClaimSentCols = cols;\n\s*s\._lastGeometryClaimSentRows = rows;\n\s*s\._lastGeometryClaimSentAt = Date\.now\(\);/,
    's._lastResizeSentCols = cols;\n      s._lastResizeSentRows = rows;\n      s._lastResizeSentAt = Date.now();',
  );
  assert.notEqual(candidate, resizeSource,
    'the candidate must replace the claim branch\'s own recording -- if this fails the '
    + 'production claim branch no longer records _lastGeometryClaimSent*');
  return candidate;
}

function makeHarness(options = {}) {
  const outbound = [];
  const skips = {};
  const context = {
    Number, String, Math, Date, queueMicrotask, console,
    state: { _socketGeneration: 11, activeTab: 'reassert', sessions: new Map() },
    document: { visibilityState: 'visible' },
    window: {
      SessionGeometryRuntime: { createSessionGeometryRuntime },
      TerminalGeometryClaim: { createMeasurementLedger, buildGeometryClaim },
      TerminalGeometryClaimAck: { evaluateGeometryClaimAck },
    },
    send(message) { outbound.push(message); return true; },
    _sessionViewState: (s, id) => (skips[id] = skips[id] || { layoutEpoch: 1, visibilityEpoch: 1 }),
    _sessionVisibility: () => 'visible',
    _isAgentTuiSession: () => false,
    _isSessionStreaming: () => false,
    _deferResizeDuringStream: () => {},
    _isAgentMicroRowsFlapDims: () => false,
    _recordRowsFlapDiagnostic: () => {},
    _markClientUiRefreshOutputSuppression: () => {},
    _terminalResizeEmitSite: reason => reason,
    _terminalRestoreDimsAreMeasured: () => true,
    terminalGridProvenance: () => 'measured',
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => null,
    _applyTerminalActivationGrid: () => {},
    isSessionVisibleInSplit: () => false,
    _onTerminalGeometryClaimAckResetV2: () => false,
    _scheduleTerminalActivationSettleFit: () => {},
  };
  const session = {
    _id: 'reassert', term: {
      cols: 203, rows: 47,
      element: { getBoundingClientRect: () => ({ width: 960, height: 640 }) },
    },
    // No accepted proof yet, so the first call at any grid coalesces into the
    // geometry-claim branch -- the shape every real resize starts from.
    _geometryClaimDispositionV2: 'accepted',
  };
  context.state.sessions.set(session._id, session);
  vm.createContext(context);
  vm.runInContext([
    measurementContextSource, runtimeForSource, snapshotSource, currentSource, claimSource,
    recordSource, options.resize || resizeSource, ackSource, alreadyClaimedSource,
  ].join('\n'), context);

  function acknowledge(message, disposition = 'accepted', reason = 'claim-accepted') {
    context._onTerminalGeometryClaimAckV2({
      type: 'terminal-geometry-claim-ack-v2', id: session._id,
      socketGeneration: message.socketGeneration,
      measurementId: message.measurement.measurementId,
      expectedOwnerGeneration: message.expectedOwnerGeneration,
      ownerGeneration: 7,
      committedGrid: { cols: message.measurement.cols, rows: message.measurement.rows },
      disposition, reason,
    });
  }

  return {
    context, session, outbound, skips, acknowledge,
    resize: (reason, opts) => context._sendTerminalResizeIfChanged(session, session._id, reason, opts),
    // Mirrors the production reconcile-dims-reassert senders (index.html): skip the call
    // entirely when this grid is already out as a claim, otherwise force.
    reassert: (cols, rows) => (context._reassertAlreadyClaimed(session, cols, rows)
      ? 'skipped'
      : context._sendTerminalResizeIfChanged(session, session._id, 'heartbeat-reassert', {
        force: true, cols, rows,
      })),
    claims: () => outbound.filter(m => m.type === 'terminal-geometry-claim-v2'),
    resizes: () => outbound.filter(m => m.type === 'resize'),
  };
}

test('an UNFORCED resize at a new grid still reaches the wire when its claim is ACK-replayed', () => {
  const h = makeHarness();
  h.session.term.cols = 200; h.session.term.rows = 50;

  // A real unforced caller reaches this chokepoint from the fit path, which has already
  // recorded the measurement for the grid xterm was just resized to.
  h.context._recordTerminalFitMeasurement(h.session, h.session._id, { cols: 200, rows: 50 });
  // The xterm onResize hook (index.html:14297) passes no force: the grid is new, so this
  // coalesces into the geometry claim and returns false without sending a resize.
  assert.equal(h.resize('xterm-resize', { cols: 200, rows: 50 }), false);
  assert.equal(h.claims().length, 1, 'the new grid must be claimed');
  assert.equal(h.resizes().length, 0, 'the claim branch never sends a resize itself');
  assert.equal(h.session._terminalGeometryPendingResizeV2?.opts?.force, false);

  // The accepted ACK replays the coalesced resize through the same chokepoint with those
  // same (unforced) opts. Only this `resize` message resizes the PTY and records the
  // server's viewer dims, so it MUST survive the same-dims dedupe.
  h.acknowledge(h.claims()[0]);
  assert.equal(h.resizes().length, 1,
    'the ACK replay of an unforced resize must not be swallowed by the same-dims dedupe');
  assert.deepEqual(
    { cols: h.resizes()[0].cols, rows: h.resizes()[0].rows },
    { cols: 200, rows: 50 },
  );
  assert.equal(h.session._lastResizeSentCols, 200, 'the dedupe baseline is set by the real send');
  assert.equal(h.session._terminalGeometryPendingResizeV2, null);
});

test('red-first: a claim branch that writes the resize dedupe baseline swallows the ACK replay', () => {
  const h = makeHarness({ resize: prePatchResizeSource() });
  h.session.term.cols = 200; h.session.term.rows = 50;

  h.context._recordTerminalFitMeasurement(h.session, h.session._id, { cols: 200, rows: 50 });
  assert.equal(h.resize('xterm-resize', { cols: 200, rows: 50 }), false);
  assert.equal(h.claims().length, 1);
  // The regression: the never-sent grid is already recorded as "sent to the server".
  assert.equal(h.session._lastResizeSentCols, 200);

  h.acknowledge(h.claims()[0]);
  assert.equal(h.resizes().length, 0,
    'this is the defect the production source must not have: the replay is deduped and the '
    + 'PTY never learns the new grid');
  assert.equal(h.skips.reassert.lastResizeSkipped?.reason, 'xterm-resize');
});

test('a same-grid reassert while that claim is already out is skipped by _reassertAlreadyClaimed', () => {
  const h = makeHarness();
  h.session.term.cols = 194; h.session.term.rows = 47;

  assert.equal(h.context._reassertAlreadyClaimed(h.session, 194, 47), false);
  assert.equal(h.reassert(194, 47), false, 'the first reassert forces and claims');
  assert.equal(h.claims().length, 1);

  // The loop ends here: the grid is out as a claim, so the sender does not call the
  // chokepoint at all -- no second claim, and the resize dedupe is untouched.
  assert.equal(h.context._reassertAlreadyClaimed(h.session, 194, 47), true);
  assert.equal(h.reassert(194, 47), 'skipped');
  assert.equal(h.claims().length, 1, 'a same-dims repeat must not re-claim');
  assert.equal(h.session._lastResizeSentCols || 0, 0,
    'no resize was sent, so the resize dedupe baseline must still be unset');
});

test('a reassert at a genuinely new grid still forces and reaches the wire', () => {
  const h = makeHarness();
  h.session.term.cols = 194; h.session.term.rows = 47;
  assert.equal(h.reassert(194, 47), false);
  assert.equal(h.claims().length, 1);

  h.session.term.cols = 203; h.session.term.rows = 47;
  assert.equal(h.context._reassertAlreadyClaimed(h.session, 203, 47), false,
    'a genuinely different grid is not already claimed');
  assert.equal(h.reassert(203, 47), false);
  assert.equal(h.claims().length, 2, 'a real dims change must still reach the wire immediately');
});

test('after a pending claim is discarded the same grid can be re-claimed', () => {
  const h = makeHarness();
  h.session.term.cols = 194; h.session.term.rows = 47;
  assert.equal(h.reassert(194, 47), false);
  assert.equal(h.claims().length, 1);

  // A rejected claim has no resize authority: the coalesced resize is discarded, so the grid
  // it asserted must stop counting as claimed or the retry is suppressed forever.
  h.acknowledge(h.claims()[0], 'rejected', 'stale-measurement');
  assert.equal(h.session._terminalGeometryPendingResizeV2, null);
  assert.equal(h.context._reassertAlreadyClaimed(h.session, 194, 47), false,
    'a discarded claim must not keep suppressing its own retry');
  assert.equal(h.reassert(194, 47), false);
  assert.equal(h.claims().length, 2, 'the rejected grid must be re-claimable');
});

test('after a claim is ACCEPTED the same grid is re-assertable (a later server-side divergence must be repairable)', () => {
  const h = makeHarness();
  h.session.term.cols = 194; h.session.term.rows = 47;
  assert.equal(h.reassert(194, 47), false);
  assert.equal(h.claims().length, 1);
  assert.equal(h.context._reassertAlreadyClaimed(h.session, 194, 47), true, 'claim is out');
  h.acknowledge(h.claims()[0], 'accepted');
  assert.equal(h.session._terminalGeometryPendingResizeV2, null);
  assert.equal(h.context._reassertAlreadyClaimed(h.session, 194, 47), false,
    'an accepted claim is no longer out: a heartbeat divergence at this grid must be re-assertable');
});

test('structural pin: both real reconcile-dims-reassert senders guard on _reassertAlreadyClaimed and force', () => {
  const indexHtmlSrc = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const senderPattern = /(.{0,120}?)'reconcile-dims-reassert',\s*\{\s*force:\s*([^,]+),/g;
  const senders = [];
  let match;
  while ((match = senderPattern.exec(indexHtmlSrc))) senders.push({ prefix: match[1], force: match[2].trim() });
  assert.equal(senders.length, 2, 'expected exactly the two known reconcile-dims-reassert senders');
  for (const sender of senders) {
    assert.match(sender.force, /^true$/,
      `a reassert that is sent at all must reach the wire. Found: force: ${sender.force}`);
    assert.match(sender.prefix, /if\s*\(!_reassertAlreadyClaimed\(/,
      'the reassert must be deduped by the sender on the CLAIM it already has out, never by '
      + 'the resize dedupe baseline. Found: ' + sender.prefix);
  }
});
