'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createClientDiagHandler } = require('../lib/client-diag-handler');
const { routeWakeFirstTickToMainloopDiag, sanitizeWakeFirstTick } = require('../lib/kernel');
// The producer under test for the ws-dispatch-rollup branch is the REAL UMD client
// module (see tests/client-ws-dispatch-rollup.test.js for the same loading idiom).
const WsDispatchRollup = require('../public/js/client-ws-dispatch-rollup');

function harness() {
  const session = {};
  const records = [];
  const authority = [];
  const loafBursts = [];
  const wakeFirstTicks = [];
  const wakeFirstTickOpts = [];
  let now = 1000;
  const handle = createClientDiagHandler({
    getSession: (id) => (id === 's1' ? session : null),
    isSubscribed: (client, id) => (
      client?.subscribedSessions instanceof Set && client.subscribedSessions.has(id)
    ),
    recordDiagnostic: (id, event, details) => records.push({ id, event, details }),
    recordAuthority: (...args) => authority.push(args),
    routeLoafBurst: (entries) => {
      loafBursts.push(entries);
      return Array.isArray(entries) && entries.length
        ? { entries: entries.slice(0, 10), top: entries[0] }
        : null;
    },
    routeWakeFirstTick: (details, opts) => {
      wakeFirstTicks.push(details);
      wakeFirstTickOpts.push(opts);
      return details && Number.isSafeInteger(details.tickMs) && details.tickMs > 0
        ? { ...details, sanitized: true }
        : null;
    },
    now: () => now,
  });
  return {
    handle, session, records, authority, loafBursts, wakeFirstTicks, wakeFirstTickOpts,
    advance: (ms) => { now += ms; },
  };
}

test('authority reports join against server truth instead of passing through', () => {
  const h = harness();
  const ws = { clientId: 'c1', socketGeneration: 2 };
  h.handle(ws, { id: 's1', event: 'terminal-authority', details: { inputEnabled: false } });
  assert.equal(h.authority.length, 1);
  assert.deepEqual(h.authority[0], [ws, h.session, 's1', { inputEnabled: false }]);
  assert.equal(h.records.length, 0);
});

test('apply-span and generic rows retain their strict bounded wire shapes', () => {
  const h = harness();
  h.handle({}, { id: 's1', event: 'apply-span', details: { source: 'frame', ms: 12, bytes: 34 } });
  h.advance(1001);
  h.handle({}, {
    id: 's1', event: 'ordinary-event', details: {
      number: 2, bool: true, text: 'x'.repeat(200), strings: ['a', 'b'], object: { secret: true },
    },
  });
  assert.deepEqual(h.records[0], {
    id: 's1', event: 'client-apply-span', details: { source: 'frame', ms: 12, bytes: 34 },
  });
  assert.equal(h.records[1].details.text.length, 120);
  assert.equal(h.records[1].details.strings, 'a,b');
  assert.equal('object' in h.records[1].details, false);
});

test('retired reconnect and activation diagnostics are record-only', () => {
  const h = harness();
  const ws = { clientId: 'c1', socketGeneration: 7 };
  h.handle(ws, { id: 's1', event: 'reconnect-manifest-nack', details: { reason: 'hidden' } });
  h.advance(1001);
  h.handle(ws, { id: 's1', event: 'activation-payload-rejected', details: { payloadSerial: 2 } });
  assert.deepEqual(h.records.map((row) => row.event), [
    'client-reconnect-manifest-nack', 'client-activation-payload-rejected',
  ]);
});

test('loaf bursts use the injected bounded router and preserve its structured result', () => {
  const h = harness();
  const entries = [{ fn: 'render', src: 'session.js', dur: 240, forcedLayoutMs: 30 }];
  h.handle({}, { id: 's1', event: 'loaf-burst', details: { entries } });
  assert.deepEqual(h.loafBursts, [entries]);
  // The receipt-time host snapshot is machine-dependent; pin its shape, then the rest exactly.
  const host = h.records[0].details.host;
  assert.deepEqual(Object.keys(host).sort(), ['freeMemPct', 'loadPerCore', 'receivedAt', 'serverRssMB']);
  for (const value of Object.values(host)) assert.equal(Number.isFinite(value), true);
  assert.deepEqual(h.records, [{
    id: 's1',
    event: 'client-loaf-burst',
    details: { entries, count: 1, maxDurMs: 240, host },
  }]);
});

test('retired overlay-stuck diagnostics are record-only regardless of socket state', () => {
  const h = harness();
  const ws = { clientId: 'c1', readyState: 1, subscribedSessions: new Set(['s1']) };
  h.handle(ws, { id: 's1', event: 'reconnect-overlay-stuck', details: { heldMs: 12000 } });
  assert.equal(h.records[0].event, 'client-reconnect-overlay-stuck');

  h.advance(1001);
  h.handle({ ...ws, readyState: 3 }, {
    id: 's1', event: 'reconnect-overlay-stuck', details: { heldMs: 13000 },
  });
  assert.equal(h.records.length, 2);
});

test('invalid, unknown-session, and duplicate events are rejected before recording', () => {
  const h = harness();
  const ws = { clientId: 'c1' }; // same client for both "valid" calls below (
  // the throttle now keys per-client, so two literal {} sockets would no longer
  // count as "the same sender sending twice" — reuse one ws to test that shape).
  h.handle({}, { id: 'missing', event: 'valid' });
  h.handle({}, { id: 's1', event: 'INVALID EVENT' });
  h.handle(ws, { id: 's1', event: 'valid', details: { value: 1 } });
  h.handle(ws, { id: 's1', event: 'valid', details: { value: 2 } });
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0].details.value, 1);
});

// The per-(session,event) throttle used to ignore *which client* sent the
// probe. Two viewers on the same session whose terminal-authority probes land
// within 1s of each other would see the second one silently dropped — if the
// dropped probe was the wedged client's, the duration ladder only ever saw
// the healthy sibling's report and a healthy report ends the remediation run
// (true-recovery rule in lib/wedge-consecutive-tracker.js). A wedged background
// viewer could be starved of remediation indefinitely by a healthy sibling.

test('RED->GREEN: two different clientIds probing the SAME session 200ms apart both reach recordAuthority', () => {
  const h = harness();
  const wsA = { clientId: 'clientA', socketGeneration: 1 };
  const wsB = { clientId: 'clientB', socketGeneration: 1 };
  h.handle(wsA, { id: 's1', event: 'terminal-authority', details: { inputEnabled: true } });
  h.advance(200);
  h.handle(wsB, { id: 's1', event: 'terminal-authority', details: { inputEnabled: false } });
  // On base (event-only throttle key) the second call is dropped because it
  // lands inside the 1000ms window of the first. Keying by client fixes this.
  assert.equal(h.authority.length, 2);
  assert.deepEqual(h.authority[0], [wsA, h.session, 's1', { inputEnabled: true }]);
  assert.deepEqual(h.authority[1], [wsB, h.session, 's1', { inputEnabled: false }]);
});

test('the same client sending twice inside 1000ms is still throttled (original protection survives)', () => {
  const h = harness();
  const ws = { clientId: 'clientA', socketGeneration: 1 };
  h.handle(ws, { id: 's1', event: 'terminal-authority', details: { inputEnabled: true } });
  h.advance(200);
  h.handle(ws, { id: 's1', event: 'terminal-authority', details: { inputEnabled: false } });
  assert.equal(h.authority.length, 1);
  h.advance(900); // total 1100ms since first call from this client
  h.handle(ws, { id: 's1', event: 'terminal-authority', details: { inputEnabled: false } });
  assert.equal(h.authority.length, 2);
});

test('wedged/healthy starvation shape — a healthy sibling never swallows the wedged client\'s probes', () => {
  const h = harness();
  const healthy = { clientId: 'healthy-viewer', socketGeneration: 1 };
  const wedged = { clientId: 'wedged-viewer', socketGeneration: 1 };
  let wedgedDelivered = 0;
  for (let cycle = 0; cycle < 6; cycle += 1) {
    h.handle(healthy, { id: 's1', event: 'terminal-authority', details: { inputEnabled: true } });
    h.advance(200);
    const before = h.authority.length;
    h.handle(wedged, { id: 's1', event: 'terminal-authority', details: { inputEnabled: false } });
    if (h.authority.length > before) wedgedDelivered += 1;
    h.advance(4800); // 5s cadence minus the 200ms offset, matches TERMINAL_AUTHORITY_REPORT_MS
  }
  assert.equal(wedgedDelivered, 6, 'every wedged probe must be delivered despite the healthy sibling');
});

test('per-client keying cannot grow the per-session throttle map unbounded', () => {
  const h = harness();
  const CLIENTS = 40;
  const EVENTS = 20;
  for (let c = 0; c < CLIENTS; c += 1) {
    for (let e = 0; e < EVENTS; e += 1) {
      h.handle({ clientId: `client-${c}` }, {
        id: 's1', event: `evt-${e}`, details: { inputEnabled: true },
      });
    }
    h.advance(1);
  }
  const size = h.session._clientDiagAtByEvent.size;
  // The map must still be bounded by a documented cap, not by CLIENTS*EVENTS
  // (which here would be 800 and unbounded as more viewers connect).
  assert.ok(size <= 512, `expected bounded map (<=512), got ${size}`);
});

// Fit-baseline-adopted is recorded BARE (not `client-${event}`) because
// db.js's protected retention lane already names it without the prefix -- recording it
// with the generic prefix would silently fall outside the reserve it was added to protect.
test('fit-baseline-adopted is recorded bare, with a bounded sanitized shape', () => {
  const h = harness();
  h.handle({}, {
    id: 's1', event: 'fit-baseline-adopted',
    details: { fromCols: 100, toCols: 109, widthPx: 800, reason: 'large-divergence', extra: 'ignored-by-nothing-but-shape' },
  });
  assert.equal(h.records.length, 1);
  assert.deepEqual(h.records[0], {
    id: 's1', event: 'fit-baseline-adopted',
    details: { fromCols: 100, toCols: 109, widthPx: 800, reason: 'large-divergence', viewportWidthPx: 0, split: false },
  });
});

test('fit-baseline-adopted sanitizes garbage/negative dims to 0 and drops a missing reason', () => {
  const h = harness();
  h.handle({}, { id: 's1', event: 'fit-baseline-adopted', details: { fromCols: -5, toCols: NaN } });
  assert.deepEqual(h.records[0].details, { fromCols: 0, toCols: 0, widthPx: 0, reason: '', viewportWidthPx: 0, split: false });
});

// The adoption
// beacon reported the fit container width but nothing about the LAYOUT that produced it, so a
// pane stuck at a fixed width could not be tied to a viewport width or to split
// view being on. The two layout facts ride the same whitelisted branch.
test('fit-baseline-adopted persists viewportWidthPx and split alongside the existing fields', () => {
  const h = harness();
  h.handle({}, {
    id: 's1', event: 'fit-baseline-adopted',
    details: { fromCols: 94, toCols: 196, widthPx: 721, reason: 'large-divergence', viewportWidthPx: 1490, split: true },
  });
  assert.equal(h.records.length, 1);
  assert.deepEqual(h.records[0], {
    id: 's1', event: 'fit-baseline-adopted',
    details: { fromCols: 94, toCols: 196, widthPx: 721, reason: 'large-divergence', viewportWidthPx: 1490, split: true },
  });
});

test('viewportWidthPx sanitizes to 0 for negatives/non-integers and split only accepts literal true', () => {
  const h = harness();
  h.handle({}, {
    id: 's1', event: 'fit-baseline-adopted',
    details: { fromCols: 10, toCols: 20, widthPx: 30, reason: 'large-divergence', viewportWidthPx: -3, split: 'yes' },
  });
  h.advance(1001);
  h.handle({}, {
    id: 's1', event: 'fit-baseline-adopted',
    details: { fromCols: 10, toCols: 20, widthPx: 30, reason: 'large-divergence', viewportWidthPx: 'x', split: 1 },
  });
  assert.equal(h.records.length, 2);
  assert.deepEqual(h.records[0].details, {
    fromCols: 10, toCols: 20, widthPx: 30, reason: 'large-divergence', viewportWidthPx: 0, split: false,
  });
  assert.deepEqual(h.records[1].details, {
    fromCols: 10, toCols: 20, widthPx: 30, reason: 'large-divergence', viewportWidthPx: 0, split: false,
  });
});

// The producer side. The server branch above is only reachable if the client
// actually puts the two layout facts on the wire, so execute the real (bundled) client
// function with a captured `send` rather than grepping for the identifiers.
test('_normalizeTerminalColsToFitBaseline beacons the viewport width and split flag on adoption', () => {
  const path = require('node:path');
  const { readDashboardClientSource, functionSpans } = require('../bin/dashboard-client-source');
  const spans = functionSpans(readDashboardClientSource(path.join(__dirname, '..')));
  const spanText = (name) => {
    const found = spans.find((s) => s.name === name);
    assert.ok(found, `${name} must exist in the bundled client source`);
    return found.text;
  };

  const makeHarness = ({ innerWidth, splitRoot }) => {
    const sent = [];
    const context = {
      Math, Number, Date, Map,
      window: { innerWidth },
      state: { _terminalFitBaselines: [{ width: 721, fontKey: 'k', cols: 94, at: 1 }], splitRoot },
      COL_OSCILLATION_TOLERANCE: 2,
      _terminalFitContainerWidth: () => 721,
      _terminalFitFontKey: () => 'k',
      _runTerminalMutation: (s, name, fn) => fn(),
      send: (msg) => sent.push(msg),
    };
    // eslint-disable-next-line no-new-func
    const load = (name) => new Function('context', `with (context) { return (${spanText(name)}); }`)(context);
    context._recordTerminalGridClientDiagnostic = load('_recordTerminalGridClientDiagnostic');
    context._findTerminalFitBaseline = load('_findTerminalFitBaseline');
    const normalize = load('_normalizeTerminalColsToFitBaseline');
    const term = { cols: 196, rows: 45, resize(c, r) { term.cols = c; term.rows = r; } };
    const session = { _id: 'sess-1', term };
    normalize(session, 'sess-1', null);
    return sent;
  };

  const sent = makeHarness({ innerWidth: 1490, splitRoot: true });
  assert.equal(sent.length, 1, 'a large divergence must beacon exactly once');
  assert.deepEqual(sent[0], {
    type: 'client-diag', id: 'sess-1', event: 'fit-baseline-adopted',
    details: {
      fromCols: 94, toCols: 196, widthPx: 721, reason: 'large-divergence', viewportWidthPx: 1490, split: true,
    },
  });

  // Anything other than a number `innerWidth` and a truthy `splitRoot` must degrade to 0/false.
  const degraded = makeHarness({ innerWidth: undefined, splitRoot: undefined });
  assert.deepEqual(degraded[0].details, {
    fromCols: 94, toCols: 196, widthPx: 721, reason: 'large-divergence', viewportWidthPx: 0, split: false,
  });
});

// The wake-first-tick beacon uses the same injected-router shape as loaf-burst
// -- the router sanitizes/drops, this handler only records what came back.
test('wake-first-tick is recorded through the injected router, preserving its structured result', () => {
  const h = harness();
  const details = {
    hiddenForMs: 26_552_045,
    tickMs: 27_871,
    observers: [{ name: 'visible-session-readiness', ms: 27_871 }],
    loaf: null,
    memBefore: { used: 1, total: 2 },
    memAfter: { used: 3, total: 4 },
    liveTerminals: 60,
    demotedTerminals: 0,
  };
  h.handle({}, { id: 's1', event: 'wake-first-tick', details });
  assert.deepEqual(h.wakeFirstTicks, [details]);
  assert.deepEqual(h.records, [{
    id: 's1',
    event: 'client-wake-first-tick',
    details: { ...details, sanitized: true },
  }]);
});

test('wake-first-tick payloads the router rejects are dropped entirely', () => {
  const h = harness();
  h.handle({}, { id: 's1', event: 'wake-first-tick', details: { tickMs: 0, observers: [] } });
  assert.equal(h.wakeFirstTicks.length, 1);
  assert.equal(h.records.length, 0);
});

// The handler
// stamps the server's own arrival clock and threads it to the router as the second argument, so
// the recorded row can carry a `timeline.receivedAt` the client cannot forge.
test('wake-first-tick is routed with the server receive stamp as its second argument', () => {
  const h = harness();
  h.handle({}, {
    id: 's1',
    event: 'wake-first-tick',
    details: { tickMs: 27_871, observers: [{ name: 'visible-session-readiness', ms: 27_871 }] },
  });
  assert.equal(h.wakeFirstTickOpts.length, 1);
  assert.ok(
    Number.isSafeInteger(h.wakeFirstTickOpts[0].receivedAt) && h.wakeFirstTickOpts[0].receivedAt > 0,
    `expected a positive integer receivedAt, got ${h.wakeFirstTickOpts[0].receivedAt}`,
  );
});

// The generic detail loop used to stop at 24 keys. The history-seam-crossing
// beacon grew to 27 non-null keys (joinDup/joinBlk added), so on an unproven-landing
// exit beacon the trailing keys distPx/exitBy/provider were silently dropped --
// exactly the fields a seam investigation needs. The cap is now a named constant.
function genericHarness() {
  const records = [];
  const handler = createClientDiagHandler({
    recordDiagnostic: (id, event, details) => records.push({ id, event, details }),
    getSession: () => ({}),
    isSubscribed: () => true,
  });
  return { handler, records };
}

test('a 27-key history-seam-crossing beacon keeps every field', () => {
  const { handler, records } = genericHarness();
  const details = {
    from: 'rule-a',
    to: 'rule-b',
    gestureMs: 120,
    firstPaintMs: 340,
    prefetched: true,
    skeletonMs: 90,
    travelPx: 480,
    joinKind: 'splice',
    joinOverlap: 3,
    joinReason: 'overlap',
    paintedTimeFrom: 't0',
    paintedSkipped: false,
    paintedFence: true,
    joinRepeat: false,
    joinExtra: 1,
    joinDup: false,
    joinBlk: 0,
    paintedRows: 42,
    paintedHoles: 0,
    paintedEpoch: 7,
    paintedRevision: 12,
    paintedBreaks: 0,
    seamRefreshes: 2,
    distPx: 18,
    exitBy: 'none',
    provider: 'claude',
    joinRun: 3,
  };
  assert.equal(Object.keys(details).length, 27);
  handler({ clientId: 'c1' }, { id: 's', type: 'client-diag', event: 'history-seam-crossing', details });
  assert.equal(records.length, 1);
  assert.equal(records[0].event, 'client-history-seam-crossing');
  assert.deepEqual(records[0].details, details);
  assert.equal('provider' in records[0].details, true);
  assert.equal(records[0].details.exitBy, 'none');
});

test('a generic event with 40 detail keys records exactly 32 (insertion order)', () => {
  const { handler, records } = genericHarness();
  const details = {};
  for (let i = 0; i < 40; i += 1) details[`k${i}`] = i;
  handler({ clientId: 'c1' }, { id: 's', type: 'client-diag', event: 'bulk-event', details });
  assert.equal(records.length, 1);
  const keys = Object.keys(records[0].details);
  assert.equal(keys.length, 32);
  assert.deepEqual(keys, Array.from({ length: 32 }, (_, i) => `k${i}`));
});

// Same contract, but through the REAL router the server wires in (server.js binds
// routeWakeFirstTickToMainloopDiag): the recorded row must carry a positive-integer
// `timeline.receivedAt` produced by the handler's own clock, never a client-supplied one.
test('wake-first-tick through the real router records timeline.receivedAt as a positive integer', () => {
  const records = [];
  const handle = createClientDiagHandler({
    getSession: () => ({}),
    recordDiagnostic: (id, event, details) => records.push({ id, event, details }),
    routeWakeFirstTick: (details, opts) => routeWakeFirstTickToMainloopDiag({ maybeLog() {} }, details, opts),
  });
  handle({}, {
    id: 's1',
    event: 'wake-first-tick',
    details: {
      tickMs: 1_234,
      observers: [{ name: 'visible-session-readiness', ms: 1_234 }],
      timeline: { hiddenAt: 1_000, sentAt: 2_000, receivedAt: 4_242 },
    },
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].event, 'client-wake-first-tick');
  const timeline = records[0].details.timeline;
  assert.ok(
    Number.isSafeInteger(timeline.receivedAt) && timeline.receivedAt > 0,
    `expected a positive integer receivedAt, got ${timeline.receivedAt}`,
  );
  assert.notEqual(timeline.receivedAt, 4_242, 'the client-supplied receivedAt must not be echoed');
  assert.equal(timeline.hiddenAt, 1_000);
  assert.equal(timeline.sentAt, 2_000);
});

// The wake row gains two ADDITIVE hidden-episode backlog sections. The sanitizer is an allow-list:
// unknown keys are dropped, every known scalar is clamped to a non-negative safe int, at most 24 call
// sites survive, and a malformed site entry is dropped rather than replaced with a placeholder.

test('tabNav is allow-listed — unknown keys dropped, every known scalar clamped', () => {
  const routed = sanitizeWakeFirstTick({
    tickMs: 5,
    observers: [{ name: 'a', ms: 5 }],
    tabNav: {
      requests: 500, requestsHidden: 500, runs: 1, runMsMax: 31_400.7, runMsSum: Number.MAX_SAFE_INTEGER + 2,
      secret: 'nope', extra: -1,
    },
  });
  assert.deepEqual(routed.tabNav, {
    requests: 500, requestsHidden: 500, runs: 1, runMsMax: 0, runMsSum: 0,
  });
});

test('tabNav garbage becomes 0, never NaN/negative/float, and a non-object is ignored', () => {
  const routed = sanitizeWakeFirstTick({
    tickMs: 5, observers: [{ name: 'a', ms: 5 }],
    tabNav: { requests: 'x', requestsHidden: -5, runs: 1.5, runMsMax: NaN, runMsSum: Infinity },
  });
  assert.deepEqual(routed.tabNav, { requests: 0, requestsHidden: 0, runs: 0, runMsMax: 0, runMsSum: 0 });
  assert.equal('tabNav' in sanitizeWakeFirstTick({ tickMs: 5, tabNav: 'nope' }), false);
  assert.equal('tabNav' in sanitizeWakeFirstTick({ tickMs: 5, tabNav: [1, 2] }), false);
  assert.deepEqual(
    sanitizeWakeFirstTick({ tickMs: 5, tabNav: {} }).tabNav,
    { requests: 0, requestsHidden: 0, runs: 0, runMsMax: 0, runMsSum: 0 },
  );
});

test('rafHidden clamps its scalars and keeps at most 24 well-formed site pairs', () => {
  const sites = Array.from({ length: 40 }, (_, i) => [`site-${i}.js:${i}`, 1_000 - i]);
  const routed = sanitizeWakeFirstTick({
    tickMs: 5, observers: [{ name: 'a', ms: 5 }],
    rafHidden: { calls: 5_000, hiddenCalls: 5_000, sampled: 2_000, sitesOverflow: 12, sites },
  });
  assert.deepEqual(
    { calls: routed.rafHidden.calls, hiddenCalls: routed.rafHidden.hiddenCalls, sampled: routed.rafHidden.sampled, sitesOverflow: routed.rafHidden.sitesOverflow },
    { calls: 5_000, hiddenCalls: 5_000, sampled: 2_000, sitesOverflow: 12 },
  );
  assert.equal(routed.rafHidden.sites.length, 24, 'the 24-site ceiling is re-applied server-side');
  assert.deepEqual(routed.rafHidden.sites[0], ['site-0.js:0', 1_000]);
});

test('malformed rafHidden site entries are dropped, and a long site name is truncated to 80', () => {
  const long = 'x'.repeat(200);
  const routed = sanitizeWakeFirstTick({
    tickMs: 5, observers: [{ name: 'a', ms: 5 }],
    rafHidden: {
      calls: 4, hiddenCalls: 4, sampled: 4, sitesOverflow: 0,
      sites: [
        ['ok.js:1', 2],
        'not-an-entry',
        ['missing-count.js:2'],
        ['bad-count.js:3', -1],
        ['float-count.js:4', 1.5],
        ['string-count.js:5', '7'],
        [42, 1],
        [long, 1],
      ],
    },
  });
  assert.deepEqual(routed.rafHidden.sites, [['ok.js:1', 2], [long.slice(0, 80), 1]]);
  assert.equal(routed.rafHidden.sites[1][0].length, 80);
  assert.equal(routed.rafHidden.calls, 4);
});

test('a non-array sites field yields an empty list (never a throw), and garbage scalars clamp to 0', () => {
  const routed = sanitizeWakeFirstTick({
    tickMs: 5, observers: [{ name: 'a', ms: 5 }],
    rafHidden: { calls: -1, hiddenCalls: Number.NaN, sampled: 1.5, sitesOverflow: -3, sites: 'nope' },
  });
  assert.deepEqual(routed.rafHidden, { calls: 0, hiddenCalls: 0, sampled: 0, sitesOverflow: 0, sites: [] });
  assert.equal('rafHidden' in sanitizeWakeFirstTick({ tickMs: 5, rafHidden: null }), false);
  assert.equal('rafHidden' in sanitizeWakeFirstTick({ tickMs: 5, rafHidden: [] }), false);
});

test('a legacy row (no tabNav/rafHidden) keeps its exact prior shape', () => {
  const routed = sanitizeWakeFirstTick({
    hiddenForMs: 100, tickMs: 200, observers: [{ name: 'a', ms: 200 }], loaf: null,
    memBefore: { used: 1, total: 2 }, memAfter: null, liveTerminals: 3, demotedTerminals: 0,
  });
  assert.equal('tabNav' in routed, false);
  assert.equal('rafHidden' in routed, false);
});

// A box-owned "mirror" session has NO entry in the hub's local `sessions` Map, so
// `getSession(id)` is null for it and the frame was dropped at the top of the handler — even
// though the hub is the observer that owns the browser and `telemetry.db`. A mirror id now gets
// a bounded per-id holder object (throttle state only) so every non-authority branch records
// exactly as for a local session; `terminal-authority` is skipped because recordAuthority reads
// LOCAL session fields and drives local wedge remediation.
function mirrorHarness({ mirrorIds = [] } = {}) {
  const records = [];
  const authority = [];
  const mirrors = new Set(mirrorIds);
  let now = 1000;
  const handler = createClientDiagHandler({
    getSession: () => null,
    getMirrorSession: (id) => (mirrors.has(id) ? { machineInstanceId: 'box-1' } : null),
    recordDiagnostic: (id, event, details) => records.push({ id, event, details }),
    recordAuthority: (...args) => authority.push(args),
    now: () => now,
  });
  return { handler, records, authority, mirrors, advance: (ms) => { now += ms; } };
}

test('a client-diag beacon for a mirror id is recorded exactly once', () => {
  const h = mirrorHarness({ mirrorIds: ['m1'] });
  h.handler({ clientId: 'c1' }, { id: 'm1', event: 'wheel-gesture-summary', details: { events: 3 } });
  assert.deepEqual(h.records, [{
    id: 'm1', event: 'client-wheel-gesture-summary', details: { events: 3 },
  }]);
});

test('the same beacon for an id that is neither local nor a mirror records nothing', () => {
  const h = mirrorHarness({ mirrorIds: ['m1'] });
  h.handler({ clientId: 'c1' }, { id: 'unknown', event: 'wheel-gesture-summary', details: { events: 3 } });
  assert.equal(h.records.length, 0);
});

test('a mirror id still throttles a repeat from the same client inside 1000 ms', () => {
  const h = mirrorHarness({ mirrorIds: ['m1'] });
  const ws = { clientId: 'c1' };
  h.handler(ws, { id: 'm1', event: 'wheel-gesture-summary', details: { events: 3 } });
  h.handler(ws, { id: 'm1', event: 'wheel-gesture-summary', details: { events: 4 } });
  assert.equal(h.records.length, 1, 'the second beacon inside the window is throttled');
  h.advance(1001);
  h.handler(ws, { id: 'm1', event: 'wheel-gesture-summary', details: { events: 5 } });
  assert.equal(h.records.length, 2, 'past the window the beacon is recorded again');
  assert.equal(h.records[1].details.events, 5);
});

test('terminal-authority for a mirror id never reaches recordAuthority', () => {
  const h = mirrorHarness({ mirrorIds: ['m1'] });
  h.handler({ clientId: 'c1' }, { id: 'm1', event: 'terminal-authority', details: { inputEnabled: false } });
  assert.equal(h.authority.length, 0);
  assert.equal(h.records.length, 0);
});

test('the mirror holder map is bounded at 256 with FIFO eviction', () => {
  const ids = Array.from({ length: 257 }, (_, i) => `m${i}`);
  const h = mirrorHarness({ mirrorIds: ids });
  const ws = { clientId: 'c1' };
  for (const id of ids) h.handler(ws, { id, event: 'wheel-gesture-summary', details: { events: 1 } });
  assert.equal(h.records.length, 257);
  assert.equal(h.handler._mirrorHolderCount(), 256);
  // The oldest id's holder was evicted, so its throttle memory is gone.
  h.handler(ws, { id: 'm0', event: 'wheel-gesture-summary', details: { events: 2 } });
  assert.equal(h.records.length, 258);
  // ...while a still-held id keeps its 1000ms window.
  h.handler(ws, { id: 'm256', event: 'wheel-gesture-summary', details: { events: 2 } });
  assert.equal(h.records.length, 258);
});

// -------------------------------------------------------------------------------------------
// the per-wire-type rollup (public/js/client-ws-dispatch-rollup.js) existed to say WHICH
// message type spent the onmessage frames, but the generic detail sanitizer above keeps
// scalars and <= 4-element scalar arrays ONLY -- `top` (array of objects) and `perFrame` were dropped
// at the hub (only windowMs/msgs/totalMs/maxPerFrame survived).
// The dedicated branch keeps both, bounded, exactly like the loaf-burst branch.
// -------------------------------------------------------------------------------------------

/** Run the REAL client module far enough to flush one real beacon (captured `window.send`). */
function realRollupBeacon() {
  const sent = [];
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousSetInterval = globalThis.setInterval;
  // The beacon names the session the page is on via window._ctmState.activeTab, so the harness's
  // session id ('s1') must be what the page reports.
  globalThis.window = {
    _ctmState: { activeTab: 's1' },
    send: (message) => { sent.push({ ...message }); return true; },
  };
  globalThis.document = { visibilityState: 'visible' };
  // The rollup arms its own 60 s interval on the first message; capture it instead of holding one.
  globalThis.setInterval = () => ({ unref() {} });
  WsDispatchRollup._resetWsDispatchRollup();
  try {
    WsDispatchRollup.recordWsDispatch('frame', 2, 100);
    WsDispatchRollup.recordWsDispatch('frame', 2, 100);
    WsDispatchRollup.recordWsDispatch('frame', 2, 100);
    WsDispatchRollup.recordWsDispatch('session-activity', 20, 40);
    WsDispatchRollup.recordWsDispatch('session-activity', 20, 40);
    WsDispatchRollup._flushWsDispatchRollup();
  } finally {
    WsDispatchRollup._resetWsDispatchRollup();
    if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
    globalThis.setInterval = previousSetInterval;
  }
  assert.equal(sent.length, 1, 'the real module flushed exactly one beacon');
  return sent[0];
}

test('a beacon built by the real client module persists top (>=1 row) and perFrame', () => {
  const h = harness();
  const beacon = realRollupBeacon();
  assert.equal(beacon.type, 'client-diag');
  assert.equal(beacon.event, 'ws-dispatch-rollup');
  assert.equal(beacon.id, 's1');

  h.handle({ clientId: 'c1' }, beacon);

  assert.equal(h.records.length, 1);
  const row = h.records[0];
  assert.equal(row.id, 's1');
  assert.equal(row.event, 'client-ws-dispatch-rollup');
  assert.equal(row.details.windowMs, 60000);
  assert.equal(row.details.msgs, 5);
  assert.equal(row.details.totalMs, 46);
  assert.equal(row.details.maxPerFrame, 5, 'five messages inside one frame');
  assert.equal(row.details.top.length, 2, 'one row per distinct wire type');
  assert.deepEqual(row.details.top[0], { type: 'session-activity', n: 2, ms: 40, max: 20, over16: 2, bytes: 80 });
  assert.deepEqual(row.details.top[1], { type: 'frame', n: 3, ms: 6, max: 2, over16: 0, bytes: 300 });
  assert.deepEqual(row.details.perFrame, { '1': 0, '2-3': 0, '4-7': 1, '8+': 0 });
});

test('the top table keeps at most 24 rows and perFrame at most 16 buckets', () => {
  const h = harness();
  h.handle({}, {
    id: 's1',
    event: 'ws-dispatch-rollup',
    details: {
      windowMs: 60000,
      msgs: 100,
      totalMs: 1000,
      maxPerFrame: 3,
      top: Array.from({ length: 100 }, (_, i) => ({
        type: `type-${i}`, n: i, ms: i, max: i, over16: i, bytes: i,
      })),
      perFrame: Array.from({ length: 40 }, (_, i) => i),
    },
  });
  const details = h.records[0].details;
  assert.equal(details.top.length, 24, 'the 24-row ceiling is re-applied server-side');
  assert.equal(details.top[0].type, 'type-0');
  assert.equal(details.top[23].type, 'type-23');
  assert.equal(Array.isArray(details.perFrame), true, 'an array perFrame keeps its shape');
  assert.equal(details.perFrame.length, 16);
  assert.equal(details.perFrame[15], 15);

  h.advance(1001);
  h.handle({}, {
    id: 's1',
    event: 'ws-dispatch-rollup',
    details: {
      top: [{ type: 'x'.repeat(200), n: 1, ms: 1, max: 1, over16: 0, bytes: 1 }],
      perFrame: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i])),
    },
  });
  const second = h.records[1].details;
  assert.equal(second.top[0].type.length, 40, 'a long wire type is cut to 40 chars');
  assert.equal(Object.keys(second.perFrame).length, 16, 'an object perFrame keeps at most 16 numeric keys');
});

test('malformed rollup input is bounded and never throws', () => {
  const h = harness();
  assert.doesNotThrow(() => h.handle({}, {
    id: 's1',
    event: 'ws-dispatch-rollup',
    details: {
      windowMs: 'x',
      msgs: -5,
      totalMs: 'soon', // a string is not a finite number: dropped to 0
      maxPerFrame: null,
      top: [
        null,
        'nope',
        { type: 42 },
        { type: 'ok', n: 'nope', ms: -1, max: NaN, over16: Infinity, bytes: 7 },
      ],
      perFrame: { a: 1, b: 'nope', c: -2 },
    },
  }));
  assert.equal(h.records.length, 1);
  const details = h.records[0].details;
  assert.equal(details.windowMs, 0);
  assert.equal(details.msgs, 0);
  assert.equal(details.totalMs, 0);
  assert.equal(details.maxPerFrame, 0);
  assert.deepEqual(details.top, [{ type: 'ok', n: 0, ms: 0, max: 0, over16: 0, bytes: 7 }],
    'every malformed top row is dropped, never replaced with a placeholder');
  assert.deepEqual(details.perFrame, { a: 1, b: 0, c: 0 });

  // A non-array/non-object perFrame, an array details, and no details at all each record cleanly.
  h.advance(1001);
  assert.doesNotThrow(() => h.handle({}, { id: 's1', event: 'ws-dispatch-rollup', details: { perFrame: 'nope' } }));
  assert.deepEqual(h.records[1].details.perFrame, {});
  h.advance(1001);
  assert.doesNotThrow(() => h.handle({}, { id: 's1', event: 'ws-dispatch-rollup', details: [1, 2, 3] }));
  assert.deepEqual(h.records[2].details, { windowMs: 0, msgs: 0, totalMs: 0, maxPerFrame: 0, perFrame: {}, top: [] });
  h.advance(1001);
  assert.doesNotThrow(() => h.handle({}, { id: 's1', event: 'ws-dispatch-rollup' }));
  assert.deepEqual(h.records[3].details, { windowMs: 0, msgs: 0, totalMs: 0, maxPerFrame: 0, perFrame: {}, top: [] });
});

test('net-path telemetry under the global id is recorded; other events under global are still dropped', () => {
  const h = harness();
  h.handle({ clientId: 'c1' }, { id: 'global', event: 'net-path', details: { pathKind: 'loopback', pingP50: 1 } });
  assert.equal(h.records.length, 1);
  assert.equal(h.records[0].id, 'global');
  assert.equal(h.records[0].event, 'client-net-path');
  h.handle({ clientId: 'c1' }, { id: 'global', event: 'apply-span', details: { source: 'frame', ms: 1, bytes: 1 } });
  assert.equal(h.records.length, 1);
});
