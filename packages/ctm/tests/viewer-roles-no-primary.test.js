'use strict';

// Task 1 (rebootstrap-authority-plan 1C):
//
// A live incident: with no electable
// primary (no viewer with MEASURED dims, or all viewers stale), `_broadcastViewerRoles`
// used to tell every remaining viewer 'secondary'. The client maps 'secondary' to a
// read-only input lock (runtime-12 _terminalInputOwnershipForSession) -- with nobody
// primary, that demotes every tab to read-only with no way to reclaim input. The fix:
// leave roles untouched when there is no primary, and record a `viewer-roles-no-primary`
// diagnostic (only when there is at least one viewer) instead.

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

function buildHarness(arbitrationResult) {
  const calls = { viewerRoles: [], diagnostics: [] };
  const context = {
    module: { exports: null },
    _viewerArbitration: () => arbitrationResult,
    _wsSend(ws, payload) {
      const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
      if (parsed && parsed.type === 'viewer-role') calls.viewerRoles.push({ ws, role: parsed.role, id: parsed.id });
      return true;
    },
    recordSessionDiagnostic(sessionId, event, details) {
      calls.diagnostics.push({ sessionId, event, details });
    },
  };
  vm.createContext(context);
  vm.runInContext(
    `${sliceFunction(server, '_notifyViewerRole')}\n${sliceFunction(server, '_broadcastViewerRoles')}\nmodule.exports = { _broadcastViewerRoles, _notifyViewerRole };`,
    context,
  );
  return { ...context.module.exports, calls };
}

function ws(label) {
  return { readyState: 1, label };
}

test('(a) no electable primary: no viewer-role sent, one viewer-roles-no-primary diagnostic', () => {
  const A = ws('A');
  // The adapter-level change that made
  // `arbitrate` return `secondaries: []` with no elected primary was reverted -- the guard now
  // lives in server.js's `_secondaryPushRecipients` fan-out helper instead. This fixture reflects
  // the adapter's real shape again: with no primary, `secondaries` still holds every remaining
  // viewer. `_broadcastViewerRoles` itself never reads `secondaries` on the no-primary branch, so
  // behaviour here is unchanged either way -- this only keeps the stub honest.
  const { _broadcastViewerRoles, calls } = buildHarness({
    primaryWs: null, secondaries: [{ ws: A }], viewers: [{ ws: A }], viewerCount: 1,
  });
  const session = {};
  _broadcastViewerRoles(session, 'sess-1');

  assert.equal(calls.viewerRoles.length, 0, 'no viewer-role message sent to anyone');
  // Cross-realm objects (built inside the vm context) fail a strict deepEqual against
  // outer-realm literals even when structurally identical, so compare fields directly.
  assert.equal(calls.diagnostics.length, 1);
  assert.equal(calls.diagnostics[0].sessionId, 'sess-1');
  assert.equal(calls.diagnostics[0].event, 'viewer-roles-no-primary');
  assert.equal(calls.diagnostics[0].details.viewerCount, 1);
});

test('(b) an electable primary is unchanged: primary gets primary, others get secondary', () => {
  const A = ws('A');
  const B = ws('B');
  const { _broadcastViewerRoles, calls } = buildHarness({
    primaryWs: B, secondaries: [{ ws: A }], viewers: [{ ws: A }, { ws: B }], viewerCount: 2,
  });
  const session = {};
  _broadcastViewerRoles(session, 'sess-2');

  assert.deepEqual(calls.viewerRoles, [
    { ws: B, role: 'primary', id: 'sess-2' },
    { ws: A, role: 'secondary', id: 'sess-2' },
  ]);
  assert.equal(calls.diagnostics.length, 0);
});

test('(c) no viewers at all: nothing sent, no diagnostic', () => {
  const { _broadcastViewerRoles, calls } = buildHarness({
    primaryWs: null, secondaries: [], viewers: [], viewerCount: 0,
  });
  const session = {};
  _broadcastViewerRoles(session, 'sess-3');

  assert.equal(calls.viewerRoles.length, 0);
  assert.equal(calls.diagnostics.length, 0);
});
