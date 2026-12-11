'use strict';

// ONE attention vocabulary for the program head and its lane rows. The owner's bug: a
// collapsed group hid a member that needs you, a READY lane looked like any idle row, and an ended lane
// looked like any other row. These are the two PURE rules (the state order and the lane pill) the
// phone head (public/js/core/program-group-render.js) and the phone row (public/m/session-row.js) share.
//
// Split out of tests/program-groups.test.js, which sits exactly on its 1500-line cap: the grouping
// rule's own suite keeps its file, the new vocabulary gets this one. Pure module tests -- no server, no
// browser, no DOM.

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  PROGRAM_ATTENTION_RANK, PROGRAM_ATTENTION_TEXT, memberAttention, programAttentionRollup, lanePill,
} = require('../public/js/core/program-groups.js');

const emCard = (extra = {}) => Object.assign({ id: 'em', program: { id: 'p1', label: 'oss', role: 'em' } }, extra);
const laneCard = (id, program, extra = {}) => Object.assign(
  { id, program: Object.assign({ id: 'p1', label: 'oss', role: 'tl' }, program) }, extra,
);

describe('one attention vocabulary', () => {
  test('vocabulary pin: the rank order and the frozen words', () => {
    assert.deepStrictEqual({ ...PROGRAM_ATTENTION_RANK },
      { needs_you: 5, blocked: 4, ready: 3, running: 2, idle: 1, ended: 0 });
    assert.strictEqual(PROGRAM_ATTENTION_TEXT.needs_you, 'needs you');
    assert.strictEqual(PROGRAM_ATTENTION_TEXT.blocked, 'blocked');
    assert.strictEqual(PROGRAM_ATTENTION_TEXT.ready, 'ready');
    assert.strictEqual(PROGRAM_ATTENTION_TEXT.running, 'running');
    assert.deepStrictEqual({ ...PROGRAM_ATTENTION_TEXT.pill }, { ready: 'Ready', blocked: 'Blocked', ended: 'Ended' });
    // The whole surface is exported on module.exports (the browser global carries the same object).
    const mod = require('../public/js/core/program-groups.js');
    for (const name of ['PROGRAM_ATTENTION_RANK', 'PROGRAM_ATTENTION_TEXT', 'memberAttention', 'programAttentionRollup', 'lanePill']) {
      assert.ok(name in mod, `${name} is exported`);
    }
    // ... and named in the file's @provides header, so the classic-script loader can see it.
    const src = require('node:fs').readFileSync(
      require('node:path').join(__dirname, '..', 'public', 'js', 'core', 'program-groups.js'), 'utf8');
    assert.match(src, /^\/\/@provides: .*\bmemberAttention\b.*\bprogramAttentionRollup\b.*\blanePill\b.*$/m);
  });

  test('memberAttention: worst-of precedence per member', () => {
    // an ended program member is ended, whatever else is true of it
    assert.strictEqual(memberAttention(emCard({ program: { id: 'p1', role: 'em', ended: true } }), 'needs_you'), 'ended');
    // the needs_you bucket wins over a running lane and over a report
    assert.strictEqual(memberAttention(emCard(), 'needs_you'), 'needs_you');
    assert.strictEqual(memberAttention(laneCard('l1', { report: 'ready' }), 'needs_you'), 'needs_you');
    // a lane whose latest report is blocked/failed is blocked
    assert.strictEqual(memberAttention(laneCard('l1', { report: 'blocked' }), 'recent'), 'blocked');
    assert.strictEqual(memberAttention(laneCard('l1', { report: 'failed' }), 'recent'), 'blocked');
    // blocked beats running for the same lane
    assert.strictEqual(memberAttention(laneCard('l1', { report: 'blocked' }), 'running'), 'blocked');
    // a running session is running, unless its own report says blocked
    assert.strictEqual(memberAttention(laneCard('l1', { report: 'ready' }), 'running'), 'running');
    assert.strictEqual(memberAttention(emCard(), 'running'), 'running');
    // a ready lane that is otherwise idle is READY (the unseen lane of the incident)
    assert.strictEqual(memberAttention(laneCard('l1', { report: 'ready' }), 'recent'), 'ready');
    // everything else is idle -- and a report on an EM row is never read (only a TL has lane state)
    assert.strictEqual(memberAttention(emCard(), 'recent'), 'idle');
    assert.strictEqual(memberAttention(emCard({ program: { id: 'p1', role: 'em', report: 'ready' } }), 'recent'), 'idle');
    assert.strictEqual(memberAttention(null, 'recent'), 'idle');
  });

  test('programAttentionRollup: worst-of state, counts in rank order, idle/ended never counted', () => {
    const rollup = programAttentionRollup(['idle', 'running', 'ready', 'blocked', 'needs_you', 'ended', 'running', 'bogus']);
    assert.strictEqual(rollup.state, 'needs_you', 'worst-of wins');
    assert.strictEqual(rollup.cls, 'waiting', 'needs_you draws the waiting class');
    assert.deepStrictEqual(rollup.counts, { needs_you: 1, blocked: 1, ready: 1, running: 2 });
    assert.strictEqual(rollup.text, '1 needs you · 1 blocked · 1 ready · 2 running', 'rank order, ` · ` joined');
    assert.strictEqual(rollup.title, 'Program: 1 needs you · 1 blocked · 1 ready · 2 running');
    // a READY program draws the ready class (the second case), a running one the running class
    assert.strictEqual(programAttentionRollup(['ready', 'idle']).cls, 'ready');
    assert.strictEqual(programAttentionRollup(['ready', 'idle']).text, '1 ready');
    assert.strictEqual(programAttentionRollup(['running', 'idle']).cls, 'running');
    assert.strictEqual(programAttentionRollup(['blocked']).cls, 'waiting');
    // an all-idle (or empty, or ended-only) program draws NO chip at all -- today's bytes
    assert.strictEqual(programAttentionRollup(['idle', 'idle', 'ended']), null);
    assert.strictEqual(programAttentionRollup([]), null);
    assert.strictEqual(programAttentionRollup(null), null);
  });

  test('lanePill: Ready/Blocked only for an otherwise-Idle lane, Ended for a closed one', () => {
    const idle = { cls: 'idle', text: 'Idle' };
    assert.deepStrictEqual(lanePill(laneCard('l1', { report: 'ready' }), idle), { cls: 'ready', text: 'Ready' });
    assert.deepStrictEqual(lanePill(laneCard('l1', { report: 'blocked' }), idle), { cls: 'waiting', text: 'Blocked' });
    assert.deepStrictEqual(lanePill(laneCard('l1', { report: 'failed' }), idle), { cls: 'waiting', text: 'Blocked' });
    // an ENDED lane says Ended whatever its own verdict is
    assert.deepStrictEqual(lanePill(laneCard('l1', { ended: true }), { cls: 'running', text: 'Running' }),
      { cls: 'exited', text: 'Ended' });
    // a lane with any other own state keeps its own chip
    assert.strictEqual(lanePill(laneCard('l1', { report: 'ready' }), { cls: 'running', text: 'Running' }), null);
    assert.strictEqual(lanePill(laneCard('l1', { report: 'ready' }), null), null);
    // no report, no pill; no TL role, no pill
    assert.strictEqual(lanePill(laneCard('l1', {}), idle), null);
    assert.strictEqual(lanePill(emCard(), idle), null);
    assert.strictEqual(lanePill({ id: 'x' }, idle), null);
    assert.strictEqual(lanePill(null, idle), null);
  });
});
