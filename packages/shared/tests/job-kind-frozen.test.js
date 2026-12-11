'use strict';

// "No new cues lint": packages/shared/job-kind.js is FROZEN. v1 is the cold-start fallback and the `v1_family` ledger
// column; it is not a dial to turn when the learned router misses.
//
//   A CHANGE TO A RULE OR CUE REGEX REQUIRES A DESIGN REVISION.
//
// Misses are fixed by EXAMPLES (the outcome labels and the replay), never by widening a cue: a
// hand-written cue list is a trap (per-user / per-language special cases), and
// every cue edit silently moves what v1 does for every user. The digest below pins the regex SOURCES
// of JOB_RULES and of the exported voice-correction cues, so an edit fails HERE, loudly, instead of
// drifting inside a comparison nobody re-reads. Failure mode when stale: none — the digest only
// changes deliberately, together with a revision of the classifier and this test's recorded constant.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { JOB_RULES, VOICE_CORRECTION_CUES, CUE_NAMES } = require('../job-kind');

// sha256 over the JSON of {rules: [sources], cues: [sources]} — see `digestOf` for the exact
// framing. Recorded at the baseline.
const RECORDED_DIGEST = '6a433bf3324621c49b5c8200a2e98e7472ab61b387be8264d6adea7eaa2fe2d3';
// The classifier's rule count: 11 ordered rules, first match wins.
const RECORDED_RULE_COUNT = 11;

function digestOf(rules, cues) {
  const payload = JSON.stringify({
    rules: rules.map((rule) => rule.re.source),
    cues: cues.map((cue) => cue.re.source),
  });
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

test('JOB_RULES is still the frozen 11-rule table', () => {
  assert.equal(JOB_RULES.length, RECORDED_RULE_COUNT,
    'the v1 rule table is frozen — a change needs a design revision, and a miss is fixed by examples');
});

test('the exported cue regex sources hash to the recorded digest', () => {
  assert.equal(digestOf(JOB_RULES, VOICE_CORRECTION_CUES), RECORDED_DIGEST,
    'a cue/rule regex edit must come with a design revision (and this constant), never with a fix to one miss');
});

test('the digest covers every ordered rule and every exported voice-correction cue', () => {
  // Guard the guard: if the collections were ever emptied or renamed, the digest above would still
  // "match" only if the constant were re-recorded — so assert the shapes the digest is meant to pin.
  assert.equal(VOICE_CORRECTION_CUES.length, 4);
  for (const cue of VOICE_CORRECTION_CUES) assert.equal(typeof cue.name, 'string');
  for (const rule of JOB_RULES) assert.equal(typeof rule.job_type, 'string');
  // Sanity: the digest is frame-sensitive, so reordering or duplicating a rule changes it.
  assert.notEqual(digestOf([...JOB_RULES].reverse(), VOICE_CORRECTION_CUES), RECORDED_DIGEST);
  assert.notEqual(digestOf(JOB_RULES, [...VOICE_CORRECTION_CUES].reverse()), RECORDED_DIGEST);
  assert.ok(CUE_NAMES.length >= VOICE_CORRECTION_CUES.length);
});
