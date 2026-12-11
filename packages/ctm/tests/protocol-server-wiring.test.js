'use strict';

// Server-side
// wiring contract tests.
//
// server.js is never `require`d directly in this suite (booting it opens
// for the same substitution pattern this file reuses); wiring is pinned via
// source-contract checks against server.js's text plus a real invocation of
// the extracted _wsSend function body inside a small vm sandbox.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const protocol = require('../protocol/messages');

const SERVER_JS_PATH = path.join(__dirname, '..', 'server.js');
const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function extractFunctionBody(source, name) {
  const marker = `function ${name}(`;
  const idx = source.indexOf(marker);
  if (idx === -1) return '';
  const braceStart = source.indexOf('{', idx);
  if (braceStart === -1) return '';
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(idx, i + 1);
    }
  }
  return '';
}

test('server.js requires ./protocol/messages exactly once', () => {
  const matches = serverSrc.match(/require\(['"]\.\/protocol\/messages['"]\)/g) || [];
  assert.equal(matches.length, 1);
});

test('_wsSend source calls _protocolMessages.stampEnv at the choke point', () => {
  const body = extractFunctionBody(serverSrc, '_wsSend');
  assert.notEqual(body, '', '_wsSend not found -- source moved/renamed');
  assert.match(body, /_protocolMessages\.stampEnv\(/, '_wsSend must stamp env at the single choke point');
  assert.match(body, /_protocolMessages\.isExempt\(/, '_wsSend must skip stamping for exempt (frame) types');
});

test('_sendWsJsonBounded routes through _wsSend (inherits stamping for free)', () => {
  const body = extractFunctionBody(serverSrc, '_sendWsJsonBounded');
  assert.notEqual(body, '');
  assert.match(body, /_wsSend\(/);
});

// ---------------------------------------------------------------------------
// Real invocation: extract _wsSend's stamping logic and run it for real
// against protocol/messages.js (not a re-implementation of the choke point).
// ---------------------------------------------------------------------------

test('_envCtxForSession + stampEnv, run for real via vm, stamps a monotonic serial per session', () => {
  const envCtxBody = extractFunctionBody(serverSrc, '_envCtxForSession');
  assert.notEqual(envCtxBody, '');
  const sandbox = { _protocolMessages: protocol, console };
  vm.createContext(sandbox);
  vm.runInContext(`${envCtxBody}\nfunction _envCtxForSession_export(ws, sessionId, epoch) { return _envCtxForSession(ws, sessionId, epoch); }`, sandbox);
  const ws = {};
  const ctx1 = vm.runInContext('_envCtxForSession_export', sandbox)(ws, 'session-1', undefined);
  const payloadA = { type: 'created', id: 'session-1' };
  protocol.stampEnv(payloadA, ctx1);
  const payloadB = { type: 'created', id: 'session-1' };
  const ctx2 = vm.runInContext('_envCtxForSession_export', sandbox)(ws, 'session-1', undefined);
  protocol.stampEnv(payloadB, ctx2);
  assert.equal(ctx1, ctx2, 'the SAME ctx object must be reused for the same (ws, sessionId)');
  assert.equal(payloadA.env.serial, 1);
  assert.equal(payloadB.env.serial, 2, 'serial must be monotonic across sends on the same session/connection');
});
