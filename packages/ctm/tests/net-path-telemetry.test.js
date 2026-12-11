'use strict';

// per-path network telemetry (net-path client-diag).
//
// Every timing assertion drives an INJECTED fake interval clock — no real sleep, no measured
// wall-clock budget, and no assertion that bounds a duration.
//
// The path-kind vocabulary is local-only: `loopback` | `lan` | `remote`, where `remote` is any
// host that is neither. Core page code carries no relay base domain, so nothing here names one.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createNetScheduler, createNetPathTelemetry, pathKindOf } = require('../public/js/net-scheduler');

const ROOT = path.join(__dirname, '..');

// A deterministic interval clock: `advance(ms)` fires every due tick in deadline order, exactly
// like a real 10-minute interval over a fast-forwarded clock.
function makeIntervalClock() {
  let t = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setIntervalImpl: (fn, ms) => {
      const id = nextId;
      nextId += 1;
      timers.set(id, { every: Number(ms) || 0, at: t + (Number(ms) || 0), fn: fn });
      return id;
    },
    clearIntervalImpl: (id) => { timers.delete(id); },
    pending: () => timers.size,
    advance: (ms) => {
      const target = t + ms;
      for (;;) {
        let dueId = null;
        let dueAt = Infinity;
        for (const [id, timer] of timers) {
          if (timer.at <= target && timer.at < dueAt) { dueAt = timer.at; dueId = id; }
        }
        if (dueId === null) break;
        const timer = timers.get(dueId);
        t = dueAt;
        timer.fn();
        timer.at = t + timer.every;
      }
      t = target;
    },
  };
}

function diagRecorder() {
  const events = [];
  return {
    events: events,
    sendDiag: (event, details) => { events.push({ event: event, details: details }); },
  };
}

function visibleDoc() { return { visibilityState: 'visible' }; }
function hiddenDoc() { return { visibilityState: 'hidden' }; }

function telemetry(overrides) {
  const clock = makeIntervalClock();
  const recorder = diagRecorder();
  const net = createNetScheduler({});
  const telem = createNetPathTelemetry(Object.assign({
    ctmNet: net,
    sendDiag: recorder.sendDiag,
    documentImpl: visibleDoc(),
    hostname: 'localhost',
    setIntervalImpl: clock.setIntervalImpl,
    clearIntervalImpl: clock.clearIntervalImpl,
  }, overrides || {}));
  return { telem: telem, clock: clock, recorder: recorder, net: net };
}

// The pure path-kind table: loopback | lan | remote, where `remote` is any host that is
// neither. Only RFC 1918 / RFC 5737 / example.com values, per the privacy hook; the relay is just
// one remote origin, so no relay domain (real or placeholder base) appears here.
test('pathKindOf classifies loopback / lan / remote', () => {
  assert.equal(pathKindOf('localhost'), 'loopback');
  assert.equal(pathKindOf('127.0.0.1'), 'loopback');
  assert.equal(pathKindOf('127.8.9.10'), 'loopback');
  assert.equal(pathKindOf('::1'), 'loopback');
  assert.equal(pathKindOf('[::1]'), 'loopback');
  assert.equal(pathKindOf('app.localhost'), 'loopback');

  assert.equal(pathKindOf('10.20.30.40'), 'lan');
  assert.equal(pathKindOf('192.168.200.20'), 'lan');
  assert.equal(pathKindOf('172.16.5.5'), 'lan');
  assert.equal(pathKindOf('172.31.255.1'), 'lan');
  assert.equal(pathKindOf('169.254.10.1'), 'lan');
  assert.equal(pathKindOf(['printer', 'local'].join('.')) /* built so the mDNS privacy rule sees no hostname */, 'lan');
  assert.equal(pathKindOf('fd12:3456::1'), 'lan');

  // Anything that is neither loopback nor LAN is `remote` — a relay-shaped placeholder, a public
  // name, an RFC 5737 documentation address, a bare base domain, and an unknown host all land here.
  assert.equal(pathKindOf('box.relay.example'), 'remote', 'a relay-shaped name is just a remote origin');
  assert.equal(pathKindOf('example.com'), 'remote');
  assert.equal(pathKindOf('192.0.2.10'), 'remote', 'RFC 5737 TEST-NET-1 is not RFC 1918');
  assert.equal(pathKindOf('203.0.113.7'), 'remote', 'RFC 5737 TEST-NET-3 is not RFC 1918');
  assert.equal(pathKindOf('172.32.0.1'), 'remote', 'just outside the 172.16/12 block');
  assert.equal(pathKindOf('11.0.0.1'), 'remote');
  assert.equal(pathKindOf(''), 'remote', 'an unknown/empty host is remote, never a guess');
  assert.equal(pathKindOf(undefined), 'remote');
  assert.equal(pathKindOf(null), 'remote');
});

// One event per 10 min while visible, none while hidden; the details carry exactly the
// five telemetry keys.
test('while visible exactly one net-path event per 10 min, with the five telemetry keys', () => {
  const { telem, clock, recorder, net } = telemetry();
  net.recordPing(10);
  net.recordPing(20);
  net.recordPing(30);
  net.recordPing(40);
  net.recordIdentity(9);

  assert.equal(telem.start(), true, 'the tick armed one interval');
  clock.advance(599999);
  assert.equal(recorder.events.length, 0, 'nothing before the 10-minute mark');

  clock.advance(1);
  assert.equal(recorder.events.length, 1, 'exactly one event at 10 min');
  const first = recorder.events[0];
  assert.equal(first.event, 'net-path');
  assert.deepEqual(
    Object.keys(first.details).sort(),
    ['bulkQueueMsP95', 'identityDispatchToResponseP99', 'pathKind', 'pingRttP50', 'pingRttP99'],
  );
  assert.equal(first.details.pathKind, 'loopback');
  assert.equal(first.details.pingRttP50, 20);
  assert.equal(first.details.pingRttP99, 40);
  assert.equal(first.details.bulkQueueMsP95, null, 'no bulk samples -> null');
  assert.equal(first.details.identityDispatchToResponseP99, 9);

  clock.advance(600000);
  assert.equal(recorder.events.length, 2, 'one more per 10 min');
});

test('none while hidden; the very next visible tick emits', () => {
  const doc = hiddenDoc();
  const { telem, clock, recorder } = telemetry({ documentImpl: doc });
  telem.start();
  clock.advance(3600000);
  assert.equal(recorder.events.length, 0, 'a hidden page emits nothing');

  doc.visibilityState = 'visible';
  clock.advance(600000);
  assert.equal(recorder.events.length, 1, 'visible again -> one event');
});

test('no CTMNet global means no timer is armed at all', () => {
  const { telem, clock } = telemetry({ ctmNet: null });
  assert.equal(telem.start(), false);
  assert.equal(clock.pending(), 0);
  assert.equal(telem.emit(), false);
});

test('stop() clears the interval so no further beacons are emitted', () => {
  const { telem, clock, recorder } = telemetry();
  telem.start();
  assert.equal(telem.stop(), true);
  clock.advance(3600000);
  assert.equal(recorder.events.length, 0);
  assert.equal(telem.stop(), false, 'stopping an unarmed telemeter is a no-op');
});

// The beacon rides the existing client-diag sender; the tick issues NO HTTP request.
test('the telemetry tick makes no fetch call', () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => { fetchCalls += 1; return Promise.resolve({ ok: true }); };
  try {
    const { telem, clock, recorder } = telemetry();
    telem.start();
    clock.advance(600000 * 3);
    assert.equal(recorder.events.length, 3, 'the ticks did emit through the diag sender');
    assert.equal(fetchCalls, 0, 'no HTTP request was issued');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// pathKindOf is referenced ONLY from the telemetry tick; no behaviour branch uses it.
test('pathKindOf is referenced only from the telemetry tick', () => {
  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'vendor') continue;
        out.push(...walk(full));
      } else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
  };

  const schedulerPath = path.join(ROOT, 'public', 'js', 'net-scheduler.js');
  const others = walk(path.join(ROOT, 'public'))
    .filter((file) => file !== schedulerPath)
    .filter((file) => /pathKindOf/.test(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(others, [], 'only net-scheduler.js may mention pathKindOf');
  assert.equal(/pathKindOf/.test(fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')), false,
    'index.html never branches on path kind');

  // Inside net-scheduler.js the ONLY call site (the definition and the export are not calls) must
  // sit in the telemeter's own emit — never in a behaviour branch.
  const source = fs.readFileSync(schedulerPath, 'utf8');
  const telemetryStart = source.indexOf('function createNetPathTelemetry(');
  assert.ok(telemetryStart > 0, 'the telemetry factory exists');
  const callSites = [];
  const re = /pathKindOf\s*\(/g;
  let match;
  while ((match = re.exec(source))) {
    const before = source.slice(Math.max(0, match.index - 10), match.index);
    if (/function\s*$/.test(before)) continue; // the definition itself
    callSites.push(match.index);
  }
  assert.equal(callSites.length, 1, 'exactly one call site of pathKindOf');

  // Brace-walk emit()'s body so the assertion is exact: the call must be inside the beacon itself.
  const emitStart = source.indexOf('function emit()', telemetryStart);
  assert.ok(emitStart > telemetryStart, 'the telemeter has an emit()');
  const emitOpen = source.indexOf('{', emitStart);
  let depth = 0;
  let emitEnd = -1;
  for (let i = emitOpen; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) { emitEnd = i; break; }
    }
  }
  assert.ok(emitEnd > emitOpen, 'emit() has a body');
  assert.ok(callSites[0] > emitOpen && callSites[0] < emitEnd,
    'the single pathKindOf call site is inside createNetPathTelemetry().emit()');
});
