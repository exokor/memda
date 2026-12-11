'use strict';

// Ruling from a follow-up review:
// the adapter-level "no primary means no secondaries" change was reverted (arbitrate's `secondaries`
// is back to `rows.slice()` regardless of whether a primary is electable -- see
// lib/session-runtime/geometry-authority-adapter.js). The guard instead lives in the fan-out helper
// `_secondaryPushRecipients` (server.js, just above `_pushSecondarySnapshots`): with no elected
// primary, secondary pushes go ONLY to viewers this server has already told they are secondary
// (ws._sessionRole, set by _notifyViewerRole), never to a viewer still holding client role 'primary'.
// This keeps the 30 s owner-departure grace window (_handoffGeometryFocusAfterDeparture,
// 'owner-departed-grace', which deliberately has no primary) still reflowing the remaining,
// already-told secondaries -- the second-order regression the adapter-level fix introduced.
//
// The fenced-primary
// `_invalidBaseline` fallback that used to smuggle a still-primary viewer into the recipient
// list (so a fenced primary got a stale-grid secondary push instead of a keyframe grant) is
// GONE. The primary, fenced or not, is NEVER a secondary-push recipient; a fenced
// primary is repaired by a keyframe grant instead (see `_pushSecondarySnapshots`).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function sliceFunction(source, name) {
  let start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  const paramsOpen = source.indexOf('(', start);
  let paramsDepth = 0;
  let paramsClose = -1;
  for (let index = paramsOpen; index < source.length; index += 1) {
    if (source[index] === '(') paramsDepth += 1;
    if (source[index] === ')') {
      paramsDepth -= 1;
      if (paramsDepth === 0) {
        paramsClose = index;
        break;
      }
    }
  }
  assert.notEqual(paramsClose, -1, `unterminated parameters for ${name}`);
  const brace = source.indexOf('{', paramsClose);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function buildHarness() {
  const context = { module: { exports: null } };
  vm.createContext(context);
  vm.runInContext(
    `${sliceFunction(server, '_secondaryPushRecipients')}\nmodule.exports = { _secondaryPushRecipients, Set };`,
    context,
  );
  // `_secondaryPushRecipients` runs `instanceof Set` against `._invalidBaseline`; a vm sandbox is
  // its own realm, so a `Set` built in the outer realm (the test file) would never match the
  // sandbox's `Set` constructor. Expose the sandbox's own `Set` so fixtures build a matching one.
  return { fn: context.module.exports._secondaryPushRecipients, Set: context.module.exports.Set };
}

function ws(label, extra = {}) {
  return { readyState: 1, label, ...extra };
}

test('(a) no primary: only the viewer already told secondary is a recipient', () => {
  const { fn } = buildHarness();
  const A = ws('A', { _sessionRole: new Map([['s1', 'secondary']]) });
  const B = ws('B'); // never told a role
  const arb = {
    primaryWs: null,
    secondaries: [{ ws: A }, { ws: B }],
    viewers: [{ ws: A }, { ws: B }],
  };
  const recipients = fn(arb, 's1');
  assert.deepEqual(recipients.map((r) => r.ws.label), ['A']);
});

test('(b) primary present: recipients are every secondary, told role irrelevant', () => {
  const { fn } = buildHarness();
  const P = ws('P');
  const A = ws('A'); // no _sessionRole at all
  const B = ws('B', { _sessionRole: new Map([['s1', 'primary']]) }); // stale/wrong told role
  const arb = {
    primaryWs: P,
    secondaries: [{ ws: A }, { ws: B }],
    viewers: [{ ws: A }, { ws: B }, { ws: P }],
  };
  const recipients = fn(arb, 's1');
  assert.deepEqual(recipients.map((r) => r.ws.label).sort(), ['A', 'B']);
});

test('(c) no primary: a fenced viewer never told secondary is NOT a recipient', () => {
  const { fn, Set: SandboxSet } = buildHarness();
  const C = ws('C', { _invalidBaseline: new SandboxSet(['s1']) });
  const arb = {
    primaryWs: null,
    secondaries: [{ ws: C }],
    viewers: [{ ws: C }],
  };
  const recipients = fn(arb, 's1');
  assert.deepEqual(recipients, []);
});

test('(e) primary present and fenced: the primary is not a recipient; a fenced told-secondary is', () => {
  const { fn, Set: SandboxSet } = buildHarness();
  const P = ws('P', { _invalidBaseline: new SandboxSet(['s1']) });
  const S = ws('S', { _sessionRole: new Map([['s1', 'secondary']]), _invalidBaseline: new SandboxSet(['s1']) });
  const arb = {
    primaryWs: P,
    secondaries: [{ ws: S }],
    viewers: [{ ws: P }, { ws: S }],
  };
  const recipients = fn(arb, 's1');
  assert.deepEqual(recipients.map((r) => r.ws.label), ['S']);
});

test('(d) no primary, nobody told secondary: no recipients', () => {
  const { fn } = buildHarness();
  const A = ws('A');
  const B = ws('B');
  const arb = {
    primaryWs: null,
    secondaries: [{ ws: A }, { ws: B }],
    viewers: [{ ws: A }, { ws: B }],
  };
  const recipients = fn(arb, 's1');
  assert.deepEqual(recipients, []);
});
