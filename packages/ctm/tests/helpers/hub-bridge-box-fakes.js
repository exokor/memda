'use strict';

// File-size split of tests-integration/hub-bridge-box.test.js: the shared fakes for the
// BOX side of the box -> hub request lane, extracted verbatim from the top of that file so the
// appended `machine`-routing tests can live in their own file.
//
// No server, no port: a fake hub socket records what the box sends and lets the test drive replies.
// `clock` and `boxTmp` are the injected clock and the per-file temp data dir `makeDeps` closes over;
// the test files drive them through the get/set accessors on this module (a CommonJS snapshot of a
// `let` would not stay live across files).
//
// Note: the bodies below are byte-identical to the originals in
// tests-integration/hub-bridge-box.test.js.

// A minimal hub socket: records the frames the box sends and can emit 'close'.
class FakeHubSocket extends require('node:events').EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.readyState = 1;
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; this.emit('close'); }
}

function timerHarness() {
  let seq = 0;
  const timeouts = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timeouts.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timeouts.delete(id); },
    delays: () => [...timeouts.values()].map((t) => t.ms),
    fireNext: () => {
      const entry = [...timeouts.entries()][0];
      if (!entry) return false;
      timeouts.delete(entry[0]);
      entry[1].fn();
      return true;
    },
    count: () => timeouts.size,
  };
}

let uuidSeq = 0;
// The injected clock behind the link-events `at` values (a test moves it explicitly, so
// every "downMs" assertion is exact rather than host-timing dependent).
let clock = 1_000_000;
// One temp data dir per file — set as CTM_DATA_DIR in before() and removed in after()
// (No in-tree writes), so a hub hello's link-events line never lands in the real data dir.
let boxTmp = '';

function makeDeps(overrides = {}) {
  uuidSeq = 0;
  return { ...timerHarness(), randomUUID: () => `rid-${++uuidSeq}`, dataDir: boxTmp, now: () => clock, ...overrides };
}

/** Let the async creator-hub lookup settle (a microtask, not a timer). */
function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

module.exports = {
  FakeHubSocket,
  timerHarness,
  makeDeps,
  tick,
  // The injected clock and the per-file temp data dir `makeDeps` reads; live accessors, so a
  // `fakes.clock = 5_000_000` in one test file is seen by the shared `makeDeps`.
  get clock() { return clock; },
  set clock(value) { clock = value; },
  get boxTmp() { return boxTmp; },
  set boxTmp(value) { boxTmp = value; },
};
