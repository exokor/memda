'use strict';

// The stuck-screen notice. A program lane that sat on a screen CTM did not answer (a numbered
// menu, a generic dialog, or a screen the resume hard ceiling gave up on) long enough writes exactly ONE
// `lane.resume_blocked` row to its program's EM, and the progress ledger names the blocking screen above
// `unlanded_work`.
//
// This file keeps the PURE half — the fact/payload/line helpers, the ledger rank and the producer-side vm
// slices (all no-I/O, so a unit-tier file); the DB-backed enqueue/dedup cases live in
// tests-integration/program-lane-resume-blocked-db.test.js, because a unit-tier file may not require the
// core db.
//
// ALL FIXTURES HERE ARE SYNTHETIC: the lane, program, session ids and screen text are invented
// placeholders (Example-style), never a captured session, person, screen or business scenario.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');

const { readLogicalSource, extractFunctionSource } = require('./helpers/source-slice');
const {
  RESUME_BLOCKED_NOTICE_MS, RESUME_BLOCKED_KIND,
  resumeBlockedFacts, resumeBlockedSentFor, resumeBlockedPayload,
} = require('../lib/program/lane-resume-blocked');
const { laneResumeBlockedLine } = require('../lib/program/lane-resume-blocked-line');
const { excerptOf } = require('../lib/blocking-dialog');
const { ledgerRowFor, USAGE_LIMIT_DIALOG_KIND } = require('../lib/program/progress-ledger');

const T0 = Date.parse('2026-01-02T03:04:05.000Z');
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

// The composed logical server entry, spelled through __dirname (never a layout literal).
const SERVER_PATH = path.resolve(__dirname, '..', 'server.js');

// Synthetic identities — never a real session, program or person.
const LANE_SESSION = 'sess-lane-example-blocked';
const PROGRAM = 'prg_example_blocked';
const TICKET = 'tk_example_blocked';
const MENU_TEXT = [
  'Examplecorp workspace',
  'What should the agent do next?',
  '1) Continue with the example task',
  '2) Stop and report',
  'Enter to confirm · Esc to cancel',
].join('\n');

function lane(over = {}) {
  return {
    ticketId: TICKET, slug: 'lane-example-blocked', programId: PROGRAM,
    ctmSessionId: LANE_SESSION, stallCount: 0, ...over,
  };
}

function laneSession(over = {}) {
  return { id: LANE_SESSION, ...over };
}

/** A `_blockedScreenSince` stamp as the raise path writes it. */
function stamp(over = {}) {
  return {
    generation: 1, fingerprint: 'dialog:abc123example', at: T0,
    screen_kind: 'dialog', excerpt: excerptOf(MENU_TEXT), title: 'What should the agent do next?', ...over,
  };
}

test('a ledger row for a lane with BOTH unlanded work and a dialog reports lane_blocked_dialog', () => {
  const facts = {
    unlanded_work: { branch: 'task/lane-example', tip: 'abc1234', target: 'main', ahead: 2, since: iso(T0 - MIN) },
    dialog: { dialog_id: 'dlg_example_1', excerpt: MENU_TEXT, sinceMs: T0 - 60_000 },
  };
  const row = ledgerRowFor(lane(), [], facts, T0);
  assert.equal(row.reason, 'lane_blocked_dialog', 'the blocking screen outranks unlanded work');

  // Controls: each fact alone still names itself.
  assert.equal(ledgerRowFor(lane(), [], { unlanded_work: facts.unlanded_work }, T0).reason, 'unlanded_work');
  assert.equal(ledgerRowFor(lane(), [], { dialog: facts.dialog }, T0).reason, 'lane_blocked_dialog');
  // A provider usage limit is its own reason in the same rank slot, and RIDES (needs_em false).
  const limit = ledgerRowFor(lane(), [], { dialog: { ...facts.dialog, dialog_kind: USAGE_LIMIT_DIALOG_KIND } }, T0);
  assert.equal(limit.reason, 'lane_usage_limit');
  assert.equal(limit.needs_em, false);
});

test('pure helpers: resumeBlockedFacts and resumeBlockedSentFor refuse without ever throwing', () => {
  const base = { lane: lane(), session: laneSession({ _blockedScreenSince: stamp() }), now: T0 + RESUME_BLOCKED_NOTICE_MS };
  const facts = resumeBlockedFacts(base);
  assert.equal(facts.screen_kind, 'dialog');
  assert.equal(facts.fingerprint, 'dialog:abc123example');
  assert.equal(facts.age_ms, RESUME_BLOCKED_NOTICE_MS);
  // One millisecond short is not yet a fact.
  assert.equal(resumeBlockedFacts({ ...base, now: T0 + RESUME_BLOCKED_NOTICE_MS - 1 }), null);
  assert.equal(resumeBlockedFacts({}), null);
  assert.equal(resumeBlockedFacts({ lane: lane(), session: {}, now: T0 }), null);
  // The payload carries the dedup key and the key-door hint.
  const payload = resumeBlockedPayload(lane(), facts);
  assert.equal(payload.kind, RESUME_BLOCKED_KIND);
  assert.equal(payload.generation, 1);
  assert.ok(payload.keys_hint.includes('1-9'));
  // A missing db (or no table) reads as "never sent" — never a throw.
  assert.equal(resumeBlockedSentFor(null, { programId: PROGRAM, ctmSessionId: LANE_SESSION, generation: 1, fingerprint: 'x' }), false);
  assert.equal(resumeBlockedSentFor({ prepare() { throw new Error('no such table'); } }, { programId: PROGRAM, ctmSessionId: LANE_SESSION, generation: 1, fingerprint: 'x' }), false);
  // The line budgeter always keeps the slug and the keys.
  const long = laneResumeBlockedLine({ slug: 'lane-example', keys_hint: 'enter / esc / 1-9', excerpt: 'z'.repeat(5000) }, 398);
  assert.ok(long.length <= 398);
  assert.match(long, /lane-example/);
  assert.match(long, /1-9/);
  assert.equal(laneResumeBlockedLine({}, 398).includes('Excerpt:'), false, 'no excerpt clause when there is none');
});

/**
 * The PRODUCER side: server/parts/30-wait-state.js#_stampBlockedScreen, run out of the composed logical
 * server source in a vm with the kind table bound. The raise that calls it also carries a guard (the
 * stamp is an annotation and must never suppress the wait card), so this is where the keep/replace/drop
 * rule itself is pinned. `Date` is the only other free identifier.
 */
function stampOf() {
  const src = readLogicalSource(SERVER_PATH);
  const sandbox = vm.createContext({ BLOCKED_SCREEN_KINDS: Object.freeze(['choice', 'dialog', 'ceiling_unverified']), Date });
  vm.runInContext(`${extractFunctionSource(src, '_stampBlockedScreen', { kind: 'function' }).text}\nthis.stamp = _stampBlockedScreen;`, sandbox);
  return sandbox.stamp;
}

test('producer: the raise keeps ONE episode per (generation, fingerprint) and drops the stamp on a clear', () => {
  const stampScreen = stampOf();
  const session = {};
  stampScreen(session, { generation: 1, fingerprint: 'dialog:one', at: 100, screen_kind: 'dialog', excerpt: 'first', title: 'First?' });
  // Field-by-field: the stamp object is built inside the vm realm, so its prototype is not this realm's.
  assert.equal(session._blockedScreenSince.generation, 1);
  assert.equal(session._blockedScreenSince.fingerprint, 'dialog:one');
  assert.equal(session._blockedScreenSince.at, 100);
  assert.equal(session._blockedScreenSince.screen_kind, 'dialog');
  assert.equal(session._blockedScreenSince.excerpt, 'first');
  assert.equal(session._blockedScreenSince.title, 'First?');

  // The SAME screen repainting keeps its own start instant — the notice ages from first sight, not last paint.
  stampScreen(session, { generation: 1, fingerprint: 'dialog:one', at: 9_999, screen_kind: 'dialog', excerpt: 'repaint', title: 'First?' });
  assert.equal(session._blockedScreenSince.at, 100, 'same episode keeps its start');
  assert.equal(session._blockedScreenSince.excerpt, 'first');

  // Either half changing is a NEW episode.
  stampScreen(session, { generation: 1, fingerprint: 'dialog:two', at: 500, screen_kind: 'choice', excerpt: 'second', title: null });
  assert.equal(session._blockedScreenSince.fingerprint, 'dialog:two');
  assert.equal(session._blockedScreenSince.at, 500);
  assert.equal(session._blockedScreenSince.screen_kind, 'choice');
  assert.equal(session._blockedScreenSince.title, null, 'an empty title normalises to null');
  stampScreen(session, { generation: 2, fingerprint: 'dialog:two', at: 700, screen_kind: 'dialog', excerpt: '', title: '  ' });
  assert.equal(session._blockedScreenSince.generation, 2, 'a new launch generation is a new episode');
  assert.equal(session._blockedScreenSince.at, 700);

  // An approval/notice wait (no resume-blocked kind) clears it outright.
  stampScreen(session, { generation: 2, fingerprint: 'dialog:two', at: 800, screen_kind: '', excerpt: '', title: null });
  assert.equal('_blockedScreenSince' in session, false, 'an unblocked-screen reason drops the stamp');
  // ...and so does a missing session, without throwing.
  assert.doesNotThrow(() => stampScreen(null, { screen_kind: 'dialog' }));
});

test('producer: the hard-ceiling anchor prefers the activation request, then the attempt start, then loading', () => {
  const src = readLogicalSource(SERVER_PATH);
  const sandbox = vm.createContext({ Date });
  vm.runInContext(`${extractFunctionSource(src, '_resumeCeilingAnchor', { kind: 'function' }).text}\nthis.anchor = _resumeCeilingAnchor;`, sandbox);
  const anchor = sandbox.anchor;
  assert.equal(anchor({ _wakePhases: { activationRequestedAt: 7 }, _resumeAttemptState: { startedAt: 8 }, _resumeLoadingStartedAt: 9 }), 7);
  assert.equal(anchor({ _resumeAttemptState: { startedAt: 8 }, _resumeLoadingStartedAt: 9 }), 8);
  assert.equal(anchor({ _resumeLoadingStartedAt: 9 }), 9);
  assert.ok(Number.isFinite(anchor({})) && anchor({}) > 0, 'the impossible case still yields a real instant');
});
