'use strict';

// @test-inputs: ../lib/program/publication-hold.js ../lib/program/push-guard.js ../lib/program/ref-canonical.js ../lib/program/grants.js ../lib/migrations/v64-program-store.js ../lib/storage/program-store.js

// This file covers two halves:
//
//   * the store: the ensure-only `programs.publication_hold_json` column, its read/write, and the
//     board field (the board's own cases live in program-board.test.js, so this file stays off the
//     board's import graph);
//   * the pure landing-publish decision (`decideLandingPublish`) over the decision matrix, plus a
//     pass verdict never reads grants or calls consume. The matcher itself is the push guard's OWN
//     `matchPushGrant`, extracted verbatim; tests/program-push-guard.test.js is the proof the
//     extraction is behaviour-neutral.
//
// Tier: unit. An in-memory SQLite handle (the shape tests/program-store.test.js uses) — no port, no
// child process, no `require('../db')`. process.env is set only inside a test and restored in a
// `finally`, never at module top level; every handle is closed in the `after` hook.

const assert = require('node:assert/strict');
const { test, describe, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { ensureProgramStoreSchema, ENSURE_ONLY_COLUMNS } = require('../lib/migrations/v64-program-store');
const {
  PUBLICATION_HOLD_FLAG, publicationHoldEnabled, readPublicationHold,
  decideLandingPublish: decideLandingPublishRaw, REASON,
} = require('../lib/program/publication-hold');

// The pure decision now takes its program-side values by injection (lib/program/publication-hold.js
// no longer requires push-guard / ref-canonical / grants — see its require-block note). The production
// caller is lib/program/landing-publication-guard.js; this unit test binds the SAME real modules here, so
// every `decideLandingPublish(...)` call below keeps its one-argument shape and the matrix is unchanged.
const { matchPushGrant, REASON: PUSH_REASON } = require('../lib/program/push-guard');
const { canonicalRef } = require('../lib/program/ref-canonical');
const { standingGrantsEnabled } = require('../lib/program/grants');
const DECISION_DEPS = Object.freeze({
  matchPushGrant, pushNoMatchingGrant: PUSH_REASON.NO_MATCHING_GRANT, canonicalRef, standingGrantsEnabled,
});
const decideLandingPublish = (i) => decideLandingPublishRaw(i, DECISION_DEPS);

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const REMOTE = 'git@github.com:o/r.git';
const LOCAL_REMOTE = '/var/tmp/bare/origin.git';
const T0 = Date.parse('2026-11-24T10:00:00.000Z');
const FUTURE = Date.parse('2099-01-01T00:00:00.000Z');

function tracked(db) {
  OPEN_DBS.push(db);
  return db;
}

/** A program-store DB with one program (the store ensures the schema on first use). */
function world() {
  const db = tracked(new Database(':memory:'));
  const store = createProgramStore({ getCoreDb: () => db });
  const program = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}',
  });
  return { db, program, store };
}

/** A program lane as `decideLandingPublish`/`matchPushGrant` see it. */
function lane(overrides = {}) {
  return { isProgram: true, role: 'tl', sessionId: 'sess-tl', programId: 'prg_test', ...overrides };
}

const HELD = { held: true, at: '2026-11-24T00:00:00.000Z', by_session: 'sess-em', reason: 'freeze' };
const PUBLISH = { remote: 'origin', branch: 'main', auto: true };

/** A usable EXACT git_push grant for the publish target. */
function exactGrant(overrides = {}) {
  return {
    id: 'g-exact',
    state: 'active',
    action: 'git_push',
    granteeSessionId: 'sess-tl',
    programId: 'prg_test',
    target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA },
    expiresAtMs: FUTURE,
    ...overrides,
  };
}

/** A usable PROGRAM-WIDE STANDING grant for the publish remote+ref. */
function standingGrant(overrides = {}) {
  return {
    id: 'g-standing',
    state: 'active',
    action: 'git_push',
    programId: 'prg_test',
    target: { remote_url: REMOTE, ref: 'refs/heads/main', standing: true },
    expiresAtMs: FUTURE,
    maxUses: 2,
    consumedUses: 0,
    ...overrides,
  };
}

function readyReport(overrides = {}) {
  return { lane_session_id: 'sess-tl', remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA, report_id: 7, ...overrides };
}

// --- the store ----------------------------------------------------------------

describe('store', () => {
  test('the column is registered ensure-only and a database that predates it reads {held:false}', () => {
    assert.ok(ENSURE_ONLY_COLUMNS.some((row) => row[0] === 'programs' && row[1] === 'publication_hold_json' && row[2] === 'TEXT'),
      'publication_hold_json is an ensure-only programs column');

    // A `programs` table with NO hold column (what an install that ran a program before this column existed has).
    const db = tracked(new Database(':memory:'));
    db.exec('CREATE TABLE programs (id TEXT PRIMARY KEY, slug TEXT NOT NULL)');
    db.prepare('INSERT INTO programs (id, slug) VALUES (?, ?)').run('prg_old', 'old');
    assert.deepEqual(readPublicationHold(db, 'prg_old'), { held: false, at: null, by_session: null, reason: '' },
      'a missing column is "not held", never a throw');

    // The ensure adds it (idempotently) and the read then works.
    ensureProgramStoreSchema({ getDb: () => db });
    ensureProgramStoreSchema({ getDb: () => db });
    const cols = db.prepare('PRAGMA table_info(programs)').all().map((r) => r.name);
    assert.ok(cols.includes('publication_hold_json'), 'the ensure adds the column');
    assert.deepEqual(readPublicationHold(db, 'prg_old'), { held: false, at: null, by_session: null, reason: '' });
  });

  test('write → read round-trips, garbage JSON and NULL read {held:false}, unknown program throws program_not_found', () => {
    const { db, program, store } = world();
    const written = store.mutate('programPublicationHoldSet', {
      programId: program.id, held: true, bySession: 'sess-em', reason: '  owner freeze for the audit  ', now: () => T0,
    });
    assert.deepEqual(written, {
      held: true, at: new Date(T0).toISOString(), by_session: 'sess-em', reason: 'owner freeze for the audit',
    }, 'reason is trimmed and `at` is the injected clock ISO');
    assert.deepEqual(readPublicationHold(db, program.id), written, 'read returns exactly what was written');

    // Release: `held:false` is stored and read back as not held (the audit trail stays).
    const released = store.mutate('programPublicationHoldSet', { programId: program.id, held: false, bySession: 'sess-em', reason: '' });
    assert.equal(released.held, false);
    assert.deepEqual(readPublicationHold(db, program.id), released);

    // Garbage JSON and a NULL value are "not held".
    db.prepare('UPDATE programs SET publication_hold_json = ? WHERE id = ?').run('{not json', program.id);
    assert.deepEqual(readPublicationHold(db, program.id), { held: false, at: null, by_session: null, reason: '' });
    db.prepare('UPDATE programs SET publication_hold_json = NULL WHERE id = ?').run(program.id);
    assert.deepEqual(readPublicationHold(db, program.id), { held: false, at: null, by_session: null, reason: '' });
    // A JSON object that is not `{held:true}` is "not held" too.
    db.prepare('UPDATE programs SET publication_hold_json = ? WHERE id = ?').run('{"held":false,"reason":"x"}', program.id);
    assert.equal(readPublicationHold(db, program.id).held, false);

    // The reason is capped at 500 chars.
    const capped = store.mutate('programPublicationHoldSet', { programId: program.id, held: true, bySession: 's', reason: 'z'.repeat(900) });
    assert.equal(capped.reason.length, 500);

    // An unknown program id throws the typed error.
    assert.throws(() => store.mutate('programPublicationHoldSet', { programId: 'prg_nope', held: true }), (error) => error.code === 'program_not_found');
  });
});

// --- the decision matrix -------------------------------------------------

describe('decideLandingPublish', () => {
  const base = { lane: lane(), hold: HELD, publish: PUBLISH, remoteUrl: REMOTE, tip: SHA };

  test('a non-program lane passes not_program_member', async () => {
    assert.deepEqual(await decideLandingPublish({ ...base, lane: null }),
      { decision: 'pass', reason: REASON.PASS_NOT_PROGRAM_MEMBER });
  });

  test('a program lane whose program is not held passes not_held', async () => {
    assert.deepEqual(await decideLandingPublish({ ...base, hold: { held: false } }),
      { decision: 'pass', reason: REASON.PASS_NOT_HELD });
    assert.deepEqual(await decideLandingPublish({ ...base, hold: null }),
      { decision: 'pass', reason: REASON.PASS_NOT_HELD });
  });

  test('a held lane on a queue that does not auto-publish passes queue_does_not_publish', async () => {
    assert.deepEqual(await decideLandingPublish({ ...base, publish: null }),
      { decision: 'pass', reason: REASON.PASS_QUEUE_DOES_NOT_PUBLISH });
    assert.deepEqual(await decideLandingPublish({ ...base, publish: { remote: 'origin', branch: 'main', auto: false } }),
      { decision: 'pass', reason: REASON.PASS_QUEUE_DOES_NOT_PUBLISH });
  });

  test('a held TL with no grant is denied program_publication_held', async () => {
    const out = await decideLandingPublish({ ...base, grants: [] });
    assert.equal(out.decision, 'deny');
    assert.equal(out.reason, REASON.DENY_HELD);
    assert.match(out.message, /prg_test/);
    assert.match(out.message, /origin\/main/);
    assert.match(out.message, /report ready with push \{remote_url, ref, sha\} and wait for the owner's grant, or ask the EM to release the hold/);
  });

  test('a held TL with an exact matching grant is allowed owner_grant', async () => {
    const out = await decideLandingPublish({ ...base, grants: [exactGrant()], now: T0 });
    assert.deepEqual(out, { decision: 'allow', reason: REASON.ALLOW_OWNER_GRANT, grant_id: 'g-exact', standing: false });
  });

  test('an exact grant for another sha is denied with a mismatch payload', async () => {
    const out = await decideLandingPublish({ ...base, grants: [exactGrant({ target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: OTHER_SHA } })], now: T0 });
    assert.equal(out.decision, 'deny');
    assert.equal(out.reason, REASON.DENY_HELD);
    assert.deepEqual(out.mismatch, { field: 'sha', granted: OTHER_SHA, asked: SHA });
  });

  test('a standing grant with a READY report is allowed and consumes exactly one use', async () => {
    const calls = [];
    const out = await decideLandingPublish({
      ...base, grants: [standingGrant()], readyTargets: [readyReport()], now: T0,
      consume: async (grant, use) => { calls.push({ grant, use }); return { ok: true }; },
    });
    assert.deepEqual(out, { decision: 'allow', reason: REASON.ALLOW_OWNER_GRANT, grant_id: 'g-standing', standing: true });
    assert.equal(calls.length, 1, 'exactly one use is spent');
    assert.deepEqual(calls[0].use, { sha: SHA, report_id: 7 });
    assert.equal(calls[0].grant.id, 'g-standing');
  });

  test('a standing grant with no READY report is denied standing_grant_needs_ready_report', async () => {
    const out = await decideLandingPublish({ ...base, grants: [standingGrant()], readyTargets: [], now: T0, consume: async () => ({ ok: true }) });
    assert.equal(out.decision, 'deny');
    assert.equal(out.reason, 'standing_grant_needs_ready_report');
  });

  test('a held EM is denied program_publication_held (no grant path)', async () => {
    const out = await decideLandingPublish({ ...base, lane: lane({ role: 'em', sessionId: 'sess-em' }), grants: [exactGrant({ granteeSessionId: 'sess-em' })] });
    assert.equal(out.decision, 'deny');
    assert.equal(out.reason, REASON.DENY_HELD);
  });

  test('a held lane whose tip is unresolved is denied program_publication_hold_unverified', async () => {
    const out = await decideLandingPublish({ ...base, tip: null, grants: [] });
    assert.equal(out.decision, 'deny');
    assert.equal(out.reason, REASON.DENY_UNVERIFIED);
    // A missing remote URL refuses the same way — fail closed.
    const noUrl = await decideLandingPublish({ ...base, remoteUrl: null, grants: [] });
    assert.equal(noUrl.reason, REASON.DENY_UNVERIFIED);
  });

  test('a local-path publish remote is NOT exempt — a held TL with no grant is denied', async () => {
    const out = await decideLandingPublish({ ...base, remoteUrl: LOCAL_REMOTE, grants: [] });
    assert.equal(out.decision, 'deny');
    assert.equal(out.reason, REASON.DENY_HELD);
    // …and a matching grant for that exact local URL is honoured (no isLocalRemote skip).
    const allowed = await decideLandingPublish({
      ...base, remoteUrl: LOCAL_REMOTE, now: T0,
      grants: [exactGrant({ target: { remote_url: LOCAL_REMOTE, ref: 'refs/heads/main', sha: SHA } })],
    });
    assert.equal(allowed.decision, 'allow');
  });

  test('flag CTM_PROGRAM_PUBLICATION_HOLD=0 passes flag_off for every held lane', async () => {
    const saved = process.env[PUBLICATION_HOLD_FLAG];
    try {
      process.env[PUBLICATION_HOLD_FLAG] = '0';
      assert.equal(publicationHoldEnabled(), false);
      assert.deepEqual(await decideLandingPublish({ ...base, grants: [] }),
        { decision: 'pass', reason: REASON.PASS_FLAG_OFF });
    } finally {
      if (saved === undefined) delete process.env[PUBLICATION_HOLD_FLAG];
      else process.env[PUBLICATION_HOLD_FLAG] = saved;
    }
    assert.equal(publicationHoldEnabled(), true, 'restored to the source default (ON)');
  });

  test('a pass verdict never reads grants and never calls consume', async () => {
    let grantReads = 0;
    const consume = async () => { throw new Error('consume must not run on a pass'); };
    const withGetter = (args) => {
      const input = { ...args };
      Object.defineProperty(input, 'grants', { get() { grantReads += 1; return [exactGrant()]; }, configurable: true });
      Object.defineProperty(input, 'consume', { get() { throw new Error('consume must not be read on a pass'); }, configurable: true });
      return input;
    };
    for (const args of [
      { ...base, lane: null, consume },
      { ...base, hold: { held: false }, consume },
      { ...base, publish: { remote: 'origin', branch: 'main', auto: false }, consume },
    ]) {
      const out = await decideLandingPublish(withGetter(args));
      assert.equal(out.decision, 'pass');
    }
    assert.equal(grantReads, 0, 'grants were never read for a pass verdict');
  });
});
