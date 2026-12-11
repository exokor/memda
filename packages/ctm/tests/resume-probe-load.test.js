'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_PROBE_MAX_ATTEMPTS,
  DEFAULT_PROBE_T2_MAX_ATTEMPTS,
  evidenceProbeDecision,
} = require('../lib/resume-evidence-probe');

test('two hundred mute resumes terminate at the bounded probe cap', () => {
  const sessions = Array.from({ length: 200 }, () => ({ probes: 0, now: 2_000, lastProbeAt: 0 }));
  const cap = DEFAULT_PROBE_MAX_ATTEMPTS + DEFAULT_PROBE_T2_MAX_ATTEMPTS;
  for (const session of sessions) {
    for (;;) {
      const decision = evidenceProbeDecision({
        phase: 'streaming',
        paintedAt: 1,
        now: session.now,
        probesSoFar: session.probes,
        lastProbeAt: session.lastProbeAt,
      });
      if (decision.probe) {
        session.probes += 1;
        session.lastProbeAt = session.now;
      }
      // Reaching the cap is the terminal state, NOT nextCheckMs:null. Tier 2 keeps
      // returning its poll interval on purpose (see lib/resume-evidence-probe.js:
      // a null there would be a permanent dead end for a still-live attempt), so waiting
      // for null here spins forever on a blocked event loop.
      if (decision.reason === 'probe-cap-reached') break;
      if (decision.nextCheckMs == null) break;
      session.now += decision.nextCheckMs;
    }
  }
  assert.equal(sessions.reduce((sum, session) => sum + session.probes, 0), cap * sessions.length);
  assert.equal(sessions.every((session) => session.probes === cap), true);
});
