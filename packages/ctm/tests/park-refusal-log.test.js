// @test-inputs: ../lib/park-refusal-log.js ../lib/session-park.js ../server/parts/27-state-sync.js
'use strict';

// Park refusals are logged on STATE CHANGE. The park sweep refuses the same session on every sweep,
// which buries the one row that changed. `lib/park-refusal-log.js` is the shared state the two
// writers consult: a per-session `reason|code|sorted(protections)` key, written on change, plus one
// heartbeat row per `repeatMs` carrying how many identical refusals it suppressed. Both writers keep
// today's exact bytes when the log is off.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createRefusalLog, configureRefusalLog, getSharedRefusalLog } = require('../lib/park-refusal-log');
const sessionPark = require('../lib/session-park');
const { extractFunctionSource } = require('./helpers/source-slice');

const T0 = 1_700_000_000_000;
const TEN_MINUTES = 10 * 60_000;

/** A hand-cranked clock: the log never reads Date.now() unless the caller injected it. */
function clock(start = T0) {
  let at = start;
  const now = () => at;
  now.advance = (ms) => { at += ms; return at; };
  return now;
}

function log(options = {}) {
  const at = options.now || clock();
  const instance = createRefusalLog({ now: at, ...options });
  return { instance, at };
}

const REFUSAL = { reason: 'idle', code: 'session_protected', protections: ['idle-threshold'] };

// ---------------------------------------------------------------- the key + the window

test('20 identical refusals inside the repeat window write exactly once', () => {
  const { instance, at } = log({ repeatMs: TEN_MINUTES });
  const writes = [];
  for (let i = 0; i < 20; i += 1) {
    writes.push(instance.shouldWrite('sess-a', REFUSAL));
    at.advance(29_000); // 20 sweeps at the 30 s cadence: 9.7 min, still inside the window
  }
  assert.deepEqual(writes.filter((w) => w.write), [{ write: true, repeats: 0 }], 'one row for the whole run');
  assert.equal(writes.filter((w) => w.write).length, 1, 'one journal row / one console line');
  assert.deepEqual(instance.shouldWrite('sess-b', REFUSAL), { write: true, repeats: 0 }, 'a different session has its own state');
});

test('a changed key writes immediately, whatever the window', () => {
  const { instance } = log({ repeatMs: TEN_MINUTES });
  assert.equal(instance.shouldWrite('sess-a', REFUSAL).write, true);
  assert.equal(instance.shouldWrite('sess-a', REFUSAL).write, false, 'same key, inside the window');
  const changedProtections = instance.shouldWrite('sess-a', { ...REFUSAL, protections: ['draft', 'idle-threshold'] });
  assert.deepEqual(changedProtections, { write: true, repeats: 0 });
  const changedReason = instance.shouldWrite('sess-a', { ...REFUSAL, reason: 'pressure' });
  assert.deepEqual(changedReason, { write: true, repeats: 0 });
  const changedCode = instance.shouldWrite('sess-a', { ...REFUSAL, code: 'other' });
  assert.deepEqual(changedCode, { write: true, repeats: 0 });
});

test('the key sorts protections, so a re-ordered list is the same state', () => {
  const { instance } = log({ repeatMs: TEN_MINUTES });
  assert.equal(instance.shouldWrite('sess-a', { ...REFUSAL, protections: ['draft', 'idle-threshold'] }).write, true);
  assert.equal(instance.shouldWrite('sess-a', { ...REFUSAL, protections: ['idle-threshold', 'draft'] }).write, false,
    'the sorted list is the key, not the caller order');
  assert.equal(instance.shouldWrite('sess-a', { ...REFUSAL, protections: ['draft'] }).write, true,
    'a genuinely different set is a new state');
  assert.equal(instance.shouldWrite('sess-a', { ...REFUSAL, protections: [] }).write, true, 'no protections is its own key');
  assert.equal(instance.shouldWrite('sess-a', {}).write, true, 'a missing protections field never throws');
  assert.equal(instance.shouldWrite('sess-a', { reason: null, code: undefined, protections: null }).write, false,
    'null / undefined / missing all normalise to the same key, so they never invent a state change');
});

test('after the window the same key writes one heartbeat carrying the suppressed count', () => {
  const { instance, at } = log({ repeatMs: TEN_MINUTES });
  assert.deepEqual(instance.shouldWrite('sess-a', REFUSAL), { write: true, repeats: 0 });
  for (let i = 0; i < 19; i += 1) {
    assert.equal(instance.shouldWrite('sess-a', REFUSAL).write, false, `sweep ${i + 2} is suppressed`);
  }
  at.advance(TEN_MINUTES);
  assert.deepEqual(instance.shouldWrite('sess-a', REFUSAL), { write: true, repeats: 19 },
    'one heartbeat row with repeats = suppressed since the last write');
  assert.equal(instance.shouldWrite('sess-a', REFUSAL).write, false, 'and the heartbeat restarts the window');
  at.advance(TEN_MINUTES);
  assert.deepEqual(instance.shouldWrite('sess-a', REFUSAL), { write: true, repeats: 1 });
  at.advance(TEN_MINUTES - 1);
  assert.equal(instance.shouldWrite('sess-a', REFUSAL).write, false, 'one ms short of the window is still suppressed');
});

test('the count is per key — a new key resets it and a stale heartbeat reports 0', () => {
  const { instance, at } = log({ repeatMs: TEN_MINUTES });
  instance.shouldWrite('sess-a', REFUSAL);
  at.advance(1_000);
  instance.shouldWrite('sess-a', { ...REFUSAL, protections: ['draft'] }); // change resets the count
  at.advance(TEN_MINUTES);
  assert.deepEqual(instance.shouldWrite('sess-a', { ...REFUSAL, protections: ['draft'] }), { write: true, repeats: 0 },
    'nothing was suppressed under the new key');
});

test('a repeatMs of 0 disables the window (write every time) without disabling the key change', () => {
  const { instance } = log({ repeatMs: 0 });
  assert.deepEqual(instance.shouldWrite('sess-a', REFUSAL), { write: true, repeats: 0 });
  assert.deepEqual(instance.shouldWrite('sess-a', REFUSAL), { write: true, repeats: 0 }, '0 = no suppression window');
});

test('a missing or unparseable repeatMs falls back to the 10 min default', () => {
  for (const repeatMs of [undefined, null, NaN, 'nonsense']) {
    const { instance, at } = log({ repeatMs });
    instance.shouldWrite('sess-a', REFUSAL);
    at.advance(TEN_MINUTES - 1);
    assert.equal(instance.shouldWrite('sess-a', REFUSAL).write, false, `repeatMs=${String(repeatMs)} keeps the default window`);
  }
});

// ---------------------------------------------------------------- forget / session end

test('forget(id) drops the state, so the next refusal for that id is written', () => {
  const { instance } = log({ repeatMs: TEN_MINUTES });
  assert.equal(instance.shouldWrite('sess-a', REFUSAL).write, true);
  assert.equal(instance.shouldWrite('sess-a', REFUSAL).write, false, 'suppressed while the state is held');
  assert.equal(instance.forget('sess-a'), undefined, 'forget returns nothing');
  assert.deepEqual(instance.shouldWrite('sess-a', REFUSAL), { write: true, repeats: 0 }, 'a parked session logs its next refusal');
  assert.equal(instance.forget('never-seen'), undefined, 'forgetting an unknown id is a no-op');
  assert.deepEqual(instance.shouldWrite('sess-b', REFUSAL), { write: true, repeats: 0 });
  instance.forget('sess-b');
  assert.equal(instance.shouldWrite('sess-b', REFUSAL).write, true);
});

test('a session that ends is pruned, and a live one keeps its state', () => {
  const { instance } = log({ repeatMs: TEN_MINUTES });
  instance.shouldWrite('live', REFUSAL);
  instance.shouldWrite('dead', REFUSAL);
  assert.equal(instance.shouldWrite('dead', REFUSAL).write, false);
  assert.equal(instance.prune(new Set(['live'])), 1, 'one tracked session is gone');
  assert.equal(instance.shouldWrite('live', REFUSAL).write, false, 'the live session keeps its state');
  assert.equal(instance.shouldWrite('dead', REFUSAL).write, true, 'the ended session starts clean');
  assert.equal(instance.prune(['live', 'dead']), 0, 'an array works too and prunes nothing');
});

// ---------------------------------------------------------------- the off switch = today

test('enabled:false is today — every attempt writes, never a repeats field', () => {
  const { instance } = log({ enabled: false, repeatMs: TEN_MINUTES });
  const writes = [];
  for (let i = 0; i < 20; i += 1) writes.push(instance.shouldWrite('sess-a', REFUSAL));
  assert.deepEqual([...new Set(writes.map((w) => JSON.stringify(w)))], [JSON.stringify({ write: true, repeats: 0 })],
    'CTM_PARK_REFUSAL_DEDUP=0 reproduces the per-attempt output exactly');
});

// The console writer (lib/session-park.js) — the real line, run through the module's own seam.
// session-park.js is a configure(deps) module: the log is injected as _deps._parkRefusalLog.
function consoleWriter(deps) {
  sessionPark.configure(deps);
  return (session, reason, composer, protections) => {
    const lines = [];
    const original = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try { sessionPark._logParkRefusal(session, reason, composer, protections); } finally { console.log = original; }
    return lines;
  };
}

const REFUSED_SESSION = { id: 'sess1234abcd' };
const COMPOSER = 'composer=empty/none';
/** Today's exact bytes (before the dedup), which the off switch must reproduce. */
const TODAYS_LINE = '[lifecycle] park-refused id=sess1234 reason=idle composer=empty/none protections=idle-threshold';

test('the console line is written once per state change, and is today\'s bytes with dedup off', () => {
  const { instance, at } = log({ repeatMs: TEN_MINUTES });
  const write = consoleWriter({ _parkRefusalLog: instance });
  const lines = [];
  for (let i = 0; i < 20; i += 1) { lines.push(...write(REFUSED_SESSION, 'idle', COMPOSER, ['idle-threshold'])); at.advance(29_000); }
  assert.deepEqual(lines, [TODAYS_LINE], '20 sweeps, one console line: the first one');
  at.advance(TEN_MINUTES);
  assert.deepEqual(write(REFUSED_SESSION, 'idle', COMPOSER, ['idle-threshold']), [`${TODAYS_LINE} repeats=19`],
    'the heartbeat line names the suppressed count');
  assert.deepEqual(write(REFUSED_SESSION, 'idle', COMPOSER, ['draft', 'idle-threshold']), [TODAYS_LINE.replace('protections=idle-threshold', 'protections=draft,idle-threshold')],
    'a changed key is a new line immediately');

  const off = consoleWriter({ _parkRefusalLog: createRefusalLog({ enabled: false, now: at }) });
  const offLines = [];
  for (let i = 0; i < 20; i += 1) offLines.push(...off(REFUSED_SESSION, 'idle', COMPOSER, ['idle-threshold']));
  assert.deepEqual([...new Set(offLines)], [TODAYS_LINE], 'CTM_PARK_REFUSAL_DEDUP=0: every attempt, byte-identical to today');
  assert.equal(offLines.length, 20);

  const unwired = consoleWriter({});
  assert.deepEqual(unwired(REFUSED_SESSION, 'idle', COMPOSER, ['idle-threshold']), [TODAYS_LINE],
    'no log wired (a harness, or a boot before init/02.js) still logs today\'s line');
  sessionPark.configure({});
});

// The journal writer (server/parts/27-state-sync.js) — extracted, so no server boots here.
const PART_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '27-state-sync.js'), 'utf8');
function journalRowWriter() {
  const context = { console, Set, Map, Number, String, Boolean, Object, JSON, Math, Array, Promise };
  vm.createContext(context);
  vm.runInContext([extractFunctionSource(PART_SOURCE, '_refusalJournalRow', { sourcePath: '27-state-sync.js' }).text,
    'this.row=_refusalJournalRow;'].join('\n'), context, { filename: '27-state-sync.js#_refusalJournalRow' });
  // The row is built in the vm realm, whose Object.prototype is not this realm's — a strict deep
  // comparison needs the plain JSON shape, not the other realm's prototype chain.
  return (refusalLog, view, refusal, extras) => {
    const row = context.row(refusalLog, view, refusal, extras);
    return row == null ? row : JSON.parse(JSON.stringify(row));
  };
}

const VIEW = { id: 'sess1234abcd', rssMB: 812.5 };
const GATE = { reason: 'idle-threshold', background: null, cpuPct: 1.2 };
const HOST = { liveRssMB: 9_400, swapPct: 12 };
/** Today's exact row (before the dedup), which the off switch must reproduce. */
const TODAYS_ROW = {
  event: 'park-refused', id: 'sess1234abcd', reason: 'pressure', code: 'session_protected',
  gate: GATE, host: HOST, victimRssMB: 812.5,
};

test('the journal row is written once per state change, and is today\'s row with dedup off', () => {
  const row = journalRowWriter();
  const refusal = { eligible: false, protections: ['idle-threshold'] };
  const call = (instance) => row(instance, VIEW, refusal, { reason: 'pressure', gate: GATE, host: HOST, victimRssMB: 812.5 });

  const at = clock();
  const instance = createRefusalLog({ repeatMs: TEN_MINUTES, now: at });
  const rows = [];
  for (let i = 0; i < 20; i += 1) { const written = call(instance); if (written) rows.push(written); at.advance(29_000); }
  assert.deepEqual(rows, [TODAYS_ROW], '20 sweeps, one journal row — and it is today\'s row, field for field');
  at.advance(TEN_MINUTES);
  assert.deepEqual(call(instance), { ...TODAYS_ROW, repeats: 19 }, 'the heartbeat row carries repeats');
  assert.deepEqual(row(instance, VIEW, { eligible: false, protections: ['draft'] }, { reason: 'pressure', gate: GATE, host: HOST, victimRssMB: 812.5 }),
    TODAYS_ROW, 'a changed key is a new row immediately');

  const offRows = [];
  for (let i = 0; i < 20; i += 1) offRows.push(call(createRefusalLog({ enabled: false, now: at })));
  assert.equal(offRows.length, 20, 'CTM_PARK_REFUSAL_DEDUP=0 writes every attempt');
  assert.deepEqual([...new Set(offRows.map((r) => JSON.stringify(r)))], [JSON.stringify(TODAYS_ROW)],
    'and every row is byte-identical to today\'s');
  assert.deepEqual(call(undefined), TODAYS_ROW, 'an unwired log still writes today\'s row');
});

// ---------------------------------------------------------------- the shared instance (init/02.js)

test('one instance serves both writers: the module accessor is what S._parkRefusalLog points at', () => {
  // server/init/02.js builds the process's log beside S._lifecycleConfig and installs it here. The
  // session-park writer reads `_deps._parkRefusalLog || getSharedRefusalLog()` — the module accessor is
  // the production path, because server/init/14.js's configure() seam for lib/session-park.js does not
  // carry this field.
  const at = clock();
  const installed = configureRefusalLog({ repeatMs: TEN_MINUTES, now: at });
  assert.equal(getSharedRefusalLog(), installed, 'the accessor returns the instance that was installed');
  const write = consoleWriter({});
  assert.deepEqual(write(REFUSED_SESSION, 'idle', COMPOSER, ['idle-threshold']), [TODAYS_LINE]);
  assert.deepEqual(write(REFUSED_SESSION, 'idle', COMPOSER, ['idle-threshold']), [], 'the shared instance de-duplicated it');
  at.advance(TEN_MINUTES);
  assert.deepEqual(write(REFUSED_SESSION, 'idle', COMPOSER, ['idle-threshold']), [`${TODAYS_LINE} repeats=1`]);
  // And `forget` on the same instance releases the state a successful park ended.
  installed.forget(REFUSED_SESSION.id);
  assert.deepEqual(write(REFUSED_SESSION, 'idle', COMPOSER, ['idle-threshold']), [TODAYS_LINE]);
  sessionPark.configure({});
  // The knobs init/02.js passes are the flag's own defaults: dedup ON unless explicitly '0'.
  const off = configureRefusalLog({ enabled: false, repeatMs: TEN_MINUTES, now: at });
  assert.deepEqual([off.shouldWrite('s', REFUSAL), off.shouldWrite('s', REFUSAL)], [{ write: true, repeats: 0 }, { write: true, repeats: 0 }]);
});
