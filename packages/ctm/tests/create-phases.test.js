'use strict';

// The phase
// clock and the `[create]` line are pure — an injected `now()` makes every delta exactly checkable,
// the key set is fixed, and a NEVER-marked phase reads -1 rather than a fabricated 0.
//
// Why this file exists at all: the eleven phases are the only record of where a box create spends its
// wall-clock (an orphaned success could not be attributed), so the contract
// "all eleven keys, in order, always printable" is the thing that must never regress silently.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  CREATE_PHASE_KEYS,
  createPhaseClock,
  formatCreateLine,
} = require('../lib/session-create/create-phases');

const ELEVEN = [
  'admitMs', 'reserveMs', 'mkdirMs', 'metaMs', 'warmMs', 'planMs',
  'rungMs', 'restoreMs', 'codexMcpMs', 'estimateMs', 'providerMs',
];

/** A clock over a mutable variable, so a test advances time by hand and nothing else moves it. */
function clockAt(start = 1000) {
  const state = { t: start };
  const clock = createPhaseClock({ now: () => state.t });
  return { state, clock };
}

test('the phase key set is the frozen eleven, in the documented order', () => {
  assert.deepEqual([...CREATE_PHASE_KEYS], ELEVEN);
  assert.equal(Object.isFrozen(CREATE_PHASE_KEYS), true);
});

test('fields() carries every key; a phase that was never marked reads -1', () => {
  const { clock } = clockAt();
  const fields = clock.fields();
  assert.deepEqual(Object.keys(fields).sort(), [...ELEVEN].sort());
  assert.deepEqual(fields, Object.fromEntries(ELEVEN.map((key) => [key, -1])));
  for (const key of ELEVEN) assert.equal(typeof fields[key], 'number', `${key} is a number`);
});

test('mark() stores the delta from the PREVIOUS mark; the first mark measures from creation', () => {
  const { state, clock } = clockAt(1000);
  assert.equal(clock.totalMs(), 0);

  clock.mark('admitMs');            // creation -> first mark
  state.t = 1007;
  clock.mark('reserveMs');          // +7
  state.t = 1007.6;
  clock.mark('mkdirMs');            // +0.6 -> rounds to 1
  state.t = 1041;
  clock.mark('planMs');             // +33.4 -> rounds to 33

  assert.deepEqual(clock.fields(), {
    admitMs: 0, reserveMs: 7, mkdirMs: 1, metaMs: -1, warmMs: -1, planMs: 33,
    rungMs: -1, restoreMs: -1, codexMcpMs: -1, estimateMs: -1, providerMs: -1,
  });
  assert.equal(clock.totalMs(), 41);
});

test('mark() throws a TypeError for a key outside the phase set, and marks nothing', () => {
  const { state, clock } = clockAt();
  state.t = 1050;
  assert.throws(() => clock.mark('nopeMs'), TypeError);
  assert.throws(() => clock.mark(''), TypeError);
  assert.throws(() => clock.mark(), TypeError);
  assert.deepEqual(clock.fields(), Object.fromEntries(ELEVEN.map((key) => [key, -1])),
    'a rejected key never advances the chain and never lands in fields()');
});

test('the default clock is monotonic (performance.now), not a wall-clock timestamp', () => {
  const clock = createPhaseClock();
  clock.mark('admitMs');
  const fields = clock.fields();
  assert.equal(typeof fields.admitMs, 'number');
  assert.ok(fields.admitMs >= 0, `admitMs=${fields.admitMs} is a duration`);
  assert.ok(clock.totalMs() >= 0);
});

test('the line prints id/agent/forwardedBy/outcome/code/totalMs, then the eleven keys IN ORDER, then load1/cores', () => {
  const { state, clock } = clockAt(1000);
  clock.mark('admitMs');
  state.t = 1041;
  clock.mark('reserveMs');
  state.t = 16912;
  const line = formatCreateLine({
    id: 'c0de0034-1a2c9c-4b7e-90aa-000000000001',
    agent: 'claude',
    forwardedBy: 'ctm-hubhost-3456-1a2c9c',
    outcome: 'created',
    code: '-',
    clock,
    load1: 76.9,
    cores: 16,
  });
  assert.equal(line, '[create] id=c0de0034 agent=claude forwardedBy=ctm-hubhost-3456-1a2c9c'
    + ' outcome=created code=- totalMs=15912'
    + ' admitMs=0 reserveMs=41 mkdirMs=-1 metaMs=-1 warmMs=-1 planMs=-1 rungMs=-1 restoreMs=-1'
    + ' codexMcpMs=-1 estimateMs=-1 providerMs=-1 load1=76.9 cores=16');

  const tokens = line.split(' ');
  assert.equal(tokens[0], '[create]');
  assert.deepEqual(tokens.slice(1, 7),
    ['id=c0de0034', 'agent=claude', 'forwardedBy=ctm-hubhost-3456-1a2c9c', 'outcome=created', 'code=-', 'totalMs=15912']);
  assert.deepEqual(tokens.slice(7, 18), ELEVEN.map((key) => `${key}=${clock.fields()[key]}`));
  assert.deepEqual(tokens.slice(18), ['load1=76.9', 'cores=16']);

  // And the order check that survives a value change: every key's index is strictly increasing.
  const positions = ELEVEN.map((key) => line.indexOf(`${key}=`));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b), 'keys appear in CREATE_PHASE_KEYS order');
  assert.equal(new Set(positions).size, ELEVEN.length, 'each key appears exactly once');
});

test('the line reads 0 for a phase that really took no measurable time, and -1 only for an unmarked one', () => {
  const { clock } = clockAt(500);
  clock.mark('admitMs');
  const line = formatCreateLine({ id: 'abc', clock, outcome: 'created', load1: 0, cores: 4 });
  assert.match(line, / admitMs=0 /);
  assert.match(line, / reserveMs=-1 /);
  assert.match(line, / load1=0 cores=4$/);
  assert.match(line, / agent=- /, 'a missing agent word degrades to -');
});

test('formatCreateLine never throws: every bad input still yields exactly one line with all eleven keys', () => {
  const hostile = [
    undefined, null, 0, 42, 'created', [], [1, 2], () => {}, Symbol('create'),
    {}, // no clock
    { clock: {} },                // clock without fields()
    { clock: { fields: null } },
    { clock: { fields: () => null, totalMs: () => NaN } },
    { clock: { fields: () => 'nope', totalMs: () => 'x' } },
    { clock: createPhaseClock(), id: 12345, agent: {}, forwardedBy: [], outcome: '', code: 0, load1: 'x', cores: null },
    { clock: createPhaseClock(), id: { toString: () => 'nested' }, load1: Number.NaN, cores: Number.POSITIVE_INFINITY },
  ];
  for (const input of hostile) {
    const line = formatCreateLine(input);
    assert.equal(typeof line, 'string');
    assert.ok(line.startsWith('[create] id='), `one line for ${String(input)}: ${line}`);
    for (const key of ELEVEN) assert.equal(line.split(` ${key}=`).length - 1, 1, `${key} once in: ${line}`);
    assert.match(line, / load1=-?\d+(\.\d+)? cores=-?\d+$/);
  }
});

test('a non-finite or non-numeric field degrades to -1 rather than printing NaN/Infinity', () => {
  const line = formatCreateLine({
    clock: { fields: () => ({ admitMs: Number.NaN, reserveMs: Number.POSITIVE_INFINITY }), totalMs: () => Number.NaN },
    id: 'x',
    load1: Number.NaN,
    cores: Number.POSITIVE_INFINITY,
  });
  assert.match(line, /totalMs=-1/);
  assert.match(line, /admitMs=-1/);
  assert.match(line, /reserveMs=-1/);
  assert.match(line, /load1=-1/);
  assert.match(line, /cores=-1/);
  assert.equal(line.includes('NaN'), false);
  assert.equal(line.includes('Infinity'), false);
  assert.equal(line.includes('undefined'), false);
});
