'use strict';

// Repurposed from the retired unified visibility resolver
// (lib/client-visibility.js, deleted entirely -- the server infers nothing about a client any
// more; view is the only visibility input). That change finished the job: decideWsAdmission/wsSend
// have no `visibility` parameter left at all (not just a defused one) -- there is no
// whole-window hidden concept anywhere in the admission path for ANY channel, and the frame
// channel does not call admission in the first place.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { decideWsAdmission, ADMISSION_RESULTS, wsSend } = require('../lib/ws-send-admission');

const root = path.join(__dirname, '..');
const NOW = 1_000_000;

test('lib/client-visibility.js and lib/state-sync/effective-visibility.js are deleted, not aliased', () => {
  assert.equal(fs.existsSync(path.join(root, 'lib', 'client-visibility.js')), false);
  assert.equal(fs.existsSync(path.join(root, 'lib', 'state-sync', 'effective-visibility.js')), false);
});

test('server.js send-admission never resolves client visibility any more', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.doesNotMatch(server, /_resolveClientVisibility/);
  assert.doesNotMatch(server, /CTM_VISIBILITY_TRANSPORT_ENABLED/);
  assert.doesNotMatch(server, /CTM_VISIBILITY_EXPIRY_ENABLED/);
  assert.doesNotMatch(server, /CTM_VISIBILITY_UNIFIED_ENABLED/);
  assert.doesNotMatch(server, /CTM_VISIBILITY_CONTRADICTION_MS/);
  assert.doesNotMatch(server, /ws\.clientVisibility/);
});

// DROPPED_HIDDEN is deleted, not merely unreachable -- it is not even a key on
// ADMISSION_RESULTS, and decideWsAdmission/wsSend accept no `visibility` input to have dropped
// a send for in the first place.
test('DROPPED_HIDDEN no longer exists, and decideWsAdmission has no visibility parameter', () => {
  assert.equal('DROPPED_HIDDEN' in ADMISSION_RESULTS, false);
  const lib = fs.readFileSync(path.join(root, 'lib', 'ws-send-admission.js'), 'utf8');
  assert.doesNotMatch(lib, /visibility/i);
  assert.doesNotMatch(lib, /clientVisibility/);
});

test('decideWsAdmission never drops for "hidden" on any channel -- a visibility field on facts is simply ignored', () => {
  for (const channel of ['heartbeat', 'terminal-tail', 'memda-message', 'sessions']) {
    for (const trafficClass of ['stream', 'bulk']) {
      const decision = decideWsAdmission({
        open: true,
        visibility: 'hidden', // ignored -- no such input exists any more
        bufferedAmount: 0,
        trafficClass,
        channel,
        payload: { type: channel },
        now: NOW,
      });
      assert.equal(decision.result, ADMISSION_RESULTS.SENT, `${channel}/${trafficClass} must be sent`);
    }
  }
});

test("wsSend never drops for a caller-passed visibility option -- it is not read", () => {
  const ws = { readyState: 1, bufferedAmount: 0, sent: [], send(p) { this.sent.push(p); } };
  assert.equal(wsSend(ws, { type: 'terminal-tail', id: 's1' }, { visibility: 'hidden' }), ADMISSION_RESULTS.SENT);
  assert.equal(ws.sent.length, 1);
});

test('decideWsAdmission: backpressure (hard ceiling / high-water) is the only thing that can still drop or close a non-frame send', () => {
  const decision = decideWsAdmission({
    open: true,
    bufferedAmount: 999_999_999,
    hardCeilingBytes: 1000,
    trafficClass: 'stream',
    channel: 'terminal-tail',
    payload: { type: 'terminal-tail' },
    now: NOW,
  });
  assert.equal(decision.result, ADMISSION_RESULTS.CLOSED_BACKPRESSURE);
});
