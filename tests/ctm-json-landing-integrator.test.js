'use strict';

// Regression guard: the committed `.ctm.json#landing.integrator` must not change silently.
//
// The runner and the forward op compare this value byte-for-byte with the integrator checkout's own
// `git config landing.boxId` (packages/ctm/lib/landing/integrator.js#isIntegrator). A privacy scrub
// once rewrote it without touching the integrator's config; the integrator then read itself as a
// mirror and every landing submit failed at once with `not_integrator`.
//
// Changing this value is a two-part rollout: commit the new name here AND run
// `land integrator identify --box-id <new>` on the integrator checkout in the same rollout, then
// update EXPECTED_INTEGRATOR below.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const EXPECTED_INTEGRATOR = 'integrator-box';

test('.ctm.json landing.integrator is the expected integrator name', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.ctm.json'), 'utf8'));
  const integrator = config && config.landing && config.landing.integrator;
  assert.equal(typeof integrator, 'string', '.ctm.json landing.integrator must be a string');
  assert.ok(integrator.trim().length > 0, '.ctm.json landing.integrator must be non-empty');
  assert.equal(integrator, EXPECTED_INTEGRATOR,
    `.ctm.json landing.integrator changed to ${JSON.stringify(integrator)}; changing it also needs \`land integrator identify --box-id <new>\` on the integrator checkout in the same rollout, then an update of EXPECTED_INTEGRATOR in this test`);
});
