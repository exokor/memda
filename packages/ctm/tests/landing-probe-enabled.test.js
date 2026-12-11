'use strict';

// OSS batch 6: only the landing host (the primary) runs the per-session landing radar probe, which writes
// the radar cache under the session repo's .git/landing. A dev or sandbox instance stays off unless
// CTM_LANDING_PROBE opts it in (radar-chip UI work on /ctm-dev).

const test = require('node:test');
const assert = require('node:assert/strict');
const { landingProbeEnabled } = require('../lib/api/landing');

const flagReader = (value) => (name, def) => {
  assert.equal(name, 'CTM_LANDING_PROBE');
  assert.equal(def, false);
  return value === undefined ? def : value;
};

test('the primary instance always runs the landing probe', () => {
  assert.equal(landingProbeEnabled({ isPrimary: true, boolFlag: flagReader(undefined) }), true);
  assert.equal(landingProbeEnabled({ isPrimary: true, boolFlag: flagReader(false) }), true);
});

test('a non-primary instance is off by default', () => {
  assert.equal(landingProbeEnabled({ isPrimary: false, boolFlag: flagReader(undefined) }), false);
  assert.equal(landingProbeEnabled({ isPrimary: undefined, boolFlag: flagReader(undefined) }), false);
});

test('CTM_LANDING_PROBE opts a non-primary instance back in', () => {
  assert.equal(landingProbeEnabled({ isPrimary: false, boolFlag: flagReader(true) }), true);
});

test('the real env-flags reader honours CTM_LANDING_PROBE', (t) => {
  const prior = process.env.CTM_LANDING_PROBE;
  t.after(() => {
    if (prior === undefined) delete process.env.CTM_LANDING_PROBE;
    else process.env.CTM_LANDING_PROBE = prior;
  });
  delete process.env.CTM_LANDING_PROBE;
  assert.equal(landingProbeEnabled({ isPrimary: false }), false);
  process.env.CTM_LANDING_PROBE = '1';
  assert.equal(landingProbeEnabled({ isPrimary: false }), true);
});
