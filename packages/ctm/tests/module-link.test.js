'use strict';

// A4 link namespace runtime (lib/module-link.js, docs/contributing/split-files.md): mirrors, providers,
// the entry TDZ cursor, $set broadcasting, ordered section steps and $assertLinked.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { create } = require('../lib/module-link');

const ENTRY = path.join(__dirname, 'fake-entry.js');

test('create requires an absolute entry filename and exposes entry-relative require/__dirname', () => {
  assert.throws(() => create('relative.js'), /absolute/);
  const srv = create(ENTRY);
  assert.equal(srv.$dirname, __dirname);
  assert.equal(srv.$filename, ENTRY);
  assert.equal(srv.$require.resolve('../lib/module-link'), require.resolve('../lib/module-link'));
});

test('functions link at define time, TDZ bindings link in declaration order as they initialize', () => {
  const srv = create(ENTRY);
  let initialized = 0; // how many entry consts left the TDZ
  const tdzGet = (n, v) => () => { if (initialized < n) throw new ReferenceError('tdz'); return v; };
  let seenFn; let seenA; let seenB;
  srv.$define('s', (ns) => {
    ns.$mirrors({ fnE: (v) => { seenFn = v; }, a: (v) => { seenA = v; }, b: (v) => { seenB = v; } });
    ns.$provide({ get sec() { return 'sec'; } }, 'c');
  });
  const fnE = () => 'entry-fn';
  srv.$provide(Object.defineProperties({}, {
    fnE: { get: () => fnE, enumerable: true },
    a: { get: tdzGet(1, 'A'), enumerable: true },
    b: { get: tdzGet(2, 'B'), enumerable: true },
  }), 'fcc', '.');
  let entrySec;
  srv.$mirrors({ sec: (v) => { entrySec = v; } }, '.');
  srv.$link();
  assert.equal(seenFn, fnE);
  assert.equal(seenA, undefined);
  assert.equal(entrySec, 'sec');
  initialized = 1;
  srv.$link();
  assert.equal(seenA, 'A');
  assert.equal(seenB, undefined);
  initialized = 2;
  srv.$run('s');
  assert.equal(seenB, 'B');
  assert.equal(srv.$assertLinked(), true);
});

test('$set assigns the owner and every mirror, returns the value; $inc keeps ++/-- semantics', () => {
  const srv = create(ENTRY);
  let owned = 1;
  let m1; let m2;
  srv.$provide({ get owned() { return owned; }, set owned(v) { owned = v; } }, 'l', '.');
  srv.$define('x', (ns) => { ns.$mirrors({ owned: (v) => { m1 = v; } }); });
  srv.$define('y', (ns) => { ns.$mirrors({ owned: (v) => { m2 = v; } }); });
  srv.$link();
  assert.deepEqual([m1, m2], [1, 1]);
  assert.equal(srv.$set('owned', 5), 5);
  assert.deepEqual([owned, m1, m2], [5, 5, 5]);
  assert.equal(srv.$inc('5', 1), 6);
  assert.equal(srv.$inc(10n, -1), 9n);
  assert.throws(() => srv.$set('nobody', 1), /no module provides/);
});

test('section steps run in order at $run, refreshing deferred values for mirrors after each step', () => {
  const srv = create(ENTRY);
  const order = [];
  let entryView;
  srv.$mirrors({ deferred: (v) => { entryView = v; } }, '.');
  srv.$define('sec', (ns) => {
    let deferred; ns.$step(() => { (deferred = 'computed'); order.push('decl'); });
    ns.$step(() => { order.push(`after:${entryView}`); });
    ns.$provide({ get deferred() { return deferred; } }, 'c');
  });
  srv.$link();
  assert.equal(entryView, undefined);
  srv.$run('sec');
  assert.deepEqual(order, ['decl', 'after:computed']);
  assert.throws(() => srv.$run('sec'), /ran twice/);
  assert.throws(() => srv.$step(() => {}), /outside a section factory/);
});

test('$assertLinked names sections that never ran and mirrors nobody initialized', () => {
  const srv = create(ENTRY);
  srv.$define('never', (ns) => { ns.$mirrors({ ghost: () => {} }); });
  srv.$provide({ get late() { throw new ReferenceError('tdz'); } }, 'c', '.');
  srv.$mirrors({ late: () => {} }, '.');
  assert.throws(() => srv.$assertLinked(), (error) => {
    assert.match(error.message, /section never never ran/);
    assert.match(error.message, /ghost: mirrored by never but no module provides it/);
    assert.match(error.message, /late: owner \. never initialized it/);
    return true;
  });
});

test('a name provided twice and a $provide kinds mismatch are rejected', () => {
  const srv = create(ENTRY);
  srv.$provide({ get dup() { return 1; } }, 'c', '.');
  assert.throws(() => srv.$define('s', (ns) => ns.$provide({ get dup() { return 2; } }, 'c')), /provided by both/);
  assert.throws(() => srv.$provide({ get z() { return 1; } }, 'cc', '.'), /kinds/);
});
