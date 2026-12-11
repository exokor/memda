'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ClientHealth = require('../public/js/client-health-main');
const { MAX_ENTRIES, normalizeClientErrorRollup } = require('../lib/client-error-rollup');

function harness({ open = true } = {}) {
  let now = 0;
  const timers = [];
  const sent = [];
  const ws = {
    readyState: open ? 1 : 0,
    send(payload) { sent.push(JSON.parse(payload)); },
  };
  const rollup = ClientHealth.createClientErrorRollup({
    now: () => now,
    getWebSocket: () => ws,
    setTimeout(fn, delay) {
      const timer = { fn, delay };
      timers.push(timer);
      return timer;
    },
  });
  return {
    rollup,
    sent,
    timers,
    ws,
    advance(ms) { now += ms; },
    fireNext() {
      const timer = timers.shift();
      assert.ok(timer, 'expected a scheduled rollup flush');
      timer.fn();
      return timer;
    },
  };
}

test('1000 identical client errors coalesce into one bounded websocket packet', () => {
  const h = harness();
  for (let i = 0; i < 1000; i += 1) {
    h.rollup.record({
      kind: 'runtime-rejection',
      name: 'TypeError',
      message: 'failed to render',
      stackHead: 'TypeError: failed to render',
    });
  }

  assert.equal(h.rollup.snapshot().length, 1);
  assert.equal(h.rollup.snapshot()[0].count, 1000);
  assert.equal(h.timers.length, 1);
  h.advance(5000);
  h.fireNext();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].type, 'client-error-rollup');
  assert.equal(h.sent[0].errors[0].count, 1000);
  assert.equal(h.rollup.snapshot().length, 0);
});

test('rollup retains at most twenty fingerprints and aggregates overflow', () => {
  const h = harness();
  for (let i = 0; i < 100; i += 1) {
    h.rollup.record({ kind: 'runtime-error', name: 'Error', message: `failure ${i}` });
  }
  const rows = h.rollup.snapshot();
  assert.equal(rows.length, MAX_ENTRIES);
  assert.ok(rows.some((row) => row.kind === 'overflow'));
});

test('closed websocket retains pending errors until a later bounded flush', () => {
  const h = harness({ open: false });
  h.rollup.record({ kind: 'runtime-error', name: 'Error', message: 'offline' });
  h.advance(5000);
  h.fireNext();
  assert.equal(h.sent.length, 0);
  assert.equal(h.rollup.snapshot().length, 1);
  assert.equal(h.timers.length, 1);

  h.ws.readyState = 1;
  h.advance(5000);
  h.fireNext();
  assert.equal(h.sent.length, 1);
  assert.equal(h.rollup.snapshot().length, 0);
});

test('server normalization caps and sanitizes hostile rollup structure', () => {
  const rows = normalizeClientErrorRollup({
    errors: Array.from({ length: 25 }, (_, index) => ({
      kind: index === 0 ? '../../bad kind' : 'runtime-error',
      name: 'N'.repeat(200),
      message: 'M'.repeat(400),
      stackHead: 'S'.repeat(400),
      count: Number.MAX_SAFE_INTEGER,
    })),
  });
  assert.equal(rows.length, MAX_ENTRIES);
  assert.equal(rows[0].kind, 'runtime-error');
  assert.equal(rows[0].name.length, 80);
  assert.equal(rows[0].message.length, 200);
  assert.equal(rows[0].stackHead.length, 200);
  assert.equal(rows[0].count, 1_000_000);
});

test('server and auth registry wire the validated rollup message', () => {
  const root = path.resolve(__dirname, '..');
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const auth = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'auth-rules.js')));
  // 'client-error-rollup' dispatch moved from server.js's switch case
  // into lib/ws/misc.js (registered via registerWsHandlers('misc', ...)).
  const wsMisc = fs.readFileSync(path.join(root, 'lib', 'ws', 'misc.js'), 'utf8');
  assert.match(wsMisc, /'client-error-rollup': async \(ctx, msg\) => _deps\.handleClientErrorRollup\(ctx\.ws, msg\)/);
  assert.match(server, /wsMiscApi\.register\(\)/, 'server.js must still register lib/ws/misc.js at boot');
  assert.match(server, /normalizeClientErrorRollup\(msg\)/);
  assert.match(server, /now - lastAt < 5000/);
  assert.match(auth, /'client-error-rollup': rule\('read', false, 'never'\)/);
});
