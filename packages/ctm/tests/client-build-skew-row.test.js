'use strict';
//
//
// RED-PROOF: `lib/client-build-skew-details.js` is a net-new module (it did not exist
// at the pre-fix base — `git show <base>:<ctm-dir>/lib/client-build-skew-details.js`
// -> fatal: path does not exist). Before this change, the `client-build-skew`
// diagnostic row built inline at server.js's handleClientInfo
// had only `clientAssetEpoch`/`requiredAssetEpoch`/`reason` — no `clientId`, no
// `nudged` — so this test's shape assertions (clientId present, nudged boolean) are
// the red state: they would fail against the pre-fix inline object literal because
// those keys are simply absent (`undefined !== '<clientId>'` / `undefined !== true`).
// The helper's unit tests below are exercised directly since the diagnostic-row
// write path itself is not extractable without booting the WS stack;
// the second test source-pins that server.js's handleClientInfo region actually
// calls this helper rather than reimplementing the shape inline (a regression could
// silently reintroduce the old inline literal while leaving this file's unit tests
// green).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { buildClientBuildSkewDetails } = require('../lib/client-build-skew-details');

test('buildClientBuildSkewDetails: includes clientId (truncated) and nudged boolean alongside the existing epoch/reason fields', () => {
  const details = buildClientBuildSkewDetails({
    clientAssetEpoch: 'aaaaaaaaaaaaaaaaaaaa',
    requiredAssetEpoch: 'bbbbbbbbbbbbbbbbbbbb',
    reason: 'asset-epoch-mismatch',
    clientId: 'client-uuid-0123456789-extra-long-suffix',
    nudged: true,
  });
  assert.equal(details.clientAssetEpoch, 'aaaaaaaaaaaaaaaa');
  assert.equal(details.requiredAssetEpoch, 'bbbbbbbbbbbbbbbb');
  assert.equal(details.reason, 'asset-epoch-mismatch');
  assert.equal(details.clientId, 'client-uuid-'); // slice(0, 12)
  assert.equal(details.nudged, true);
});

test('buildClientBuildSkewDetails: nudged coerces falsy values to strict boolean false; missing clientId/reason default to empty string', () => {
  const details = buildClientBuildSkewDetails({
    clientAssetEpoch: '',
    requiredAssetEpoch: '',
    reason: undefined,
    clientId: undefined,
    nudged: false,
  });
  assert.equal(details.clientId, '');
  assert.equal(details.reason, '');
  assert.equal(details.nudged, false);
  assert.equal(Object.prototype.hasOwnProperty.call(details, 'nudged'), true);
});

test('server.js handleClientInfo sources the client-build-skew row from buildClientBuildSkewDetails, not an inline literal', () => {
  const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(
    serverSrc,
    /require\(['"]\.\/lib\/client-build-skew-details['"]\)/,
    'server.js must require lib/client-build-skew-details',
  );
  const skewCallIndex = serverSrc.indexOf("'client-build-skew', buildClientBuildSkewDetails(");
  assert.ok(skewCallIndex !== -1, 'expected recordSessionDiagnostic(..., \'client-build-skew\', buildClientBuildSkewDetails(...)) call site');
  // `nudged` is no
  // longer a hard-coded `false` literal -- it reflects whether this hello actually armed
  // the reload-then-close grace timer (lib/stale-client-build-close.js), threaded through
  // as a captured boolean rather than reimplemented inline.
  const call = serverSrc.slice(skewCallIndex, skewCallIndex + 900);
  assert.match(call, /nudged:\s*_armStaleReload/,
    'the row must reflect the real arm outcome, not a hard-coded literal');
  assert.doesNotMatch(serverSrc, /_staleClientReloadNudge\.nudge\(/,
    'the deleted stale-client-reload-nudge module (server-restarting + unconditional 2s close) must never come back');
  // The reload mechanism IS wired -- distinct from the retired nudge module above.
  assert.match(serverSrc, /require\(['"]\.\/lib\/stale-client-build-close['"]\)/,
    'server.js must require the grace-close module');
  assert.match(serverSrc, /armStaleClientReloadClose\(/,
    'the grace-close timer must actually be armed');
});
