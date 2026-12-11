'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  clientBuildAsset,
  clientBuildDiagnosticDetails,
  clientBuildHasDiagnosticIdentity,
  markClientAttachDiagnosticDue,
  pruneClientAttachDiagnosticStore,
  sanitizeClientInfo,
  terminalProtocolDecision,
} = require('../lib/client-build-info');

const root = path.join(__dirname, '..');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

test('sanitizeClientInfo keeps the minimal bounded client-info handshake fields', () => {
  const info = sanitizeClientInfo({
    loadedVersion: '0.9.33', loadedAsset: 'asset', surface: 'desktop', terminalProtocol: 2,
    terminalCapabilities: { frameContentV2: true, geometryClaimV2: true, invented: true },
    ignored: 'drop', nested: { drop: true },
  }, 1234);
  assert.deepEqual(info.terminalCapabilities, { frameContentV2: true, geometryClaimV2: true });
  assert.equal(info.loadedVersion, '0.9.33');
  assert.equal(info.loadedAsset, 'asset');
  assert.equal(info.surface, 'desktop');
  assert.equal(info.terminalProtocol, 2);
  assert.equal(info.at, 1234);
  assert.equal(Object.hasOwn(info, 'ignored'), false);
  assert.equal(Object.hasOwn(info, 'nested'), false);
});

test('client-info drops retired recovery globals and geometry authority is unconditional', () => {
  const info = sanitizeClientInfo({ safeModeBoot: true, reducedGraphics: true }, 1234);
  assert.equal(Object.hasOwn(info, 'safeModeBoot'), false);
  assert.equal(Object.hasOwn(info, 'reducedGraphics'), false);
  assert.doesNotMatch(server, /_geometryClaimV2RequiredForSession/);
  assert.match(server, /sessionGeometryAuthorityHandler\.handleSessionGeometryClaim/);
});

test('terminal protocol requires an exact positive epoch match', () => {
  assert.deepEqual(terminalProtocolDecision(2, 2), { compatible: true, reason: 'match' });
  assert.deepEqual(terminalProtocolDecision(2, 1), { compatible: false, reason: 'epoch-mismatch' });
  assert.deepEqual(terminalProtocolDecision(2, 0), { compatible: false, reason: 'server-epoch-missing' });
});

test('client build diagnostics remain bounded and rate-limited', () => {
  assert.equal(clientBuildAsset({ loadedAsset: 'abc' }), 'abc');
  assert.equal(clientBuildHasDiagnosticIdentity({ loadedAsset: 'asset' }), true);
  assert.equal(clientBuildHasDiagnosticIdentity({ loadedVersion: '0.9.33' }), false);
  assert.deepEqual(clientBuildDiagnosticDetails({ loadedAsset: 'asset', nested: {} }), { loadedAsset: 'asset' });
  const store = Object.create(null);
  assert.equal(markClientAttachDiagnosticDue(store, 'client', 1), true);
  assert.equal(markClientAttachDiagnosticDue(store, 'client', 2), false);
  for (let i = 0; i < 300; i += 1) store[`client-${i}`] = i + 1;
  assert.equal(pruneClientAttachDiagnosticStore(store, 256), 151);
});
