'use strict';

// @test-inputs: ../lib/program/park.js ../lib/runtime-context-truth.js ../lib/program/store-read.js ../lib/program/stage.js ../lib/migrations/v64-program-store.js

// Exactly one /compact per park (thresholds, program lanes only,
// idle-only), and a recorded compaction that leaves the lead above the log threshold is
// LOGGED once and does nothing else — the re-seat is retired.
//
// Tier: unit. lib/program/park.js holds no db and no clock of its own, so the decision tests use fake
// deps and an in-memory sqlite handle for the ONE production reader (createLaneReader) — no port, no
// PTY, no process.env write, no child process. The park memory is process-local, so every test resets
// it via the module's own test seam.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');
const park = require('../lib/program/park');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

test.beforeEach(() => park._resetForTests());

// ── fake deps ───────────────────────────────────────────────────────────────────────────────────

/** A lane program state, in the shape createLaneReader produces. */
function laneState(overrides = {}) {
  return {
    programId: 'prog-1',
    // The reader names the program by its LABEL; the brief shows that.
    programLabel: 'demo-prog',
    ticketId: 'T-7',
    lane: {
      ticketId: 'T-7', slug: 'smart-parser', title: 'Parse the smart parser',
      laneClass: 'implementation', scopeMd: 'Parse the CLI argv into a plan.', sourceMd: '',
      ctmSessionId: 'sess-tl', waitingOn: null, ...(overrides.lane || {}),
    },
    reports: [],
    stage: { stage: 'working', ...(overrides.stage || {}) },
    rulings: overrides.rulings || [],
    openWaits: [],
    ...overrides,
  };
}

function fakeDeps({ state = laneState(), idle = true, enabled = true, compaction = null } = {}) {
  const calls = { submit: [], read: [], idle: [], compaction: [] };
  const record = { value: compaction };
  return {
    calls,
    record,
    deps: {
      enabled,
      now: () => 1700000000000,
      readLane: (sessionId) => { calls.read.push(sessionId); return state; },
      isIdle: (sessionId) => { calls.idle.push(sessionId); return idle; },
      // The RECORDED marker (ctm_runtime_events context_compacted/compact_boundary). Tests move
      // `record.value` the way CTM records the boundary: asynchronously, after our submit.
      lastCompaction: (sessionId) => { calls.compaction.push(sessionId); return record.value; },
      submitPrompt: (args) => { calls.submit.push(args); return Promise.resolve({ ok: true }); },
    },
  };
}

/** Capture console.warn for one test body (the park path's only observable side effect now). */
function captureWarn() {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  return { warnings, restore: () => { console.warn = original; } };
}

// ── The `/compact` ──────────────────────────────────────────────────────────────

test('a parked lane above PARK_COMPACT_TOKENS gets exactly one /compact focus line', async () => {
  const { deps, calls } = fakeDeps();
  const result = await park.onLeadParked(
    { sessionId: 'sess-tl', lastCacheRead: park.PARK_COMPACT_TOKENS + 1, openWaits: ['worker:w-1'], parkId: 'turn-1' },
    deps,
  );
  assert.equal(result, 'compact');
  assert.equal(calls.submit.length, 1, 'exactly one submit');
  assert.equal(calls.submit[0].sessionId, 'sess-tl');
  assert.match(calls.submit[0].text, /^\/compact Focus: lane smart-parser \(T-7\); open waits: worker:w-1; next: /);
  assert.ok(calls.submit[0].text.length <= park.FOCUS_MAX_CHARS, 'the focus line stays within 400 chars');
});

test('cacheRead 300,000 with nothing pending is `compact`, and one submit whose id starts park-compact-', async () => {
  const { deps, calls } = fakeDeps();
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-1' }, deps), 'compact');
  assert.equal(calls.submit.length, 1, 'exactly one submitPrompt');
  assert.match(calls.submit[0].clientMessageId, /^park-compact-/);
  assert.equal(calls.submit[0].clientMessageId, park.compactClientMessageId('turn-1'));
});

test('a second park signal with the SAME parkId is a no-op', async () => {
  const { deps, calls } = fakeDeps();
  const input = { sessionId: 'sess-tl', lastCacheRead: 400000, openWaits: [], parkId: 'turn-1' };
  assert.equal(await park.onLeadParked(input, deps), 'compact');
  assert.equal(await park.onLeadParked(input, deps), 'none');
  assert.equal(await park.onLeadParked(input, deps), 'none');
  assert.equal(calls.submit.length, 1, 'one /compact per park, never two');
});

test('below PARK_COMPACT_TOKENS is `none` — and exactly at it too (strict >)', async () => {
  const low = fakeDeps();
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 100000, parkId: 'p1' }, low.deps), 'none');
  assert.equal(low.calls.submit.length, 0);

  const at = fakeDeps();
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: park.PARK_COMPACT_TOKENS, parkId: 'p2' }, at.deps), 'none');
  assert.equal(at.calls.submit.length, 0, 'the threshold is exclusive');
});

test('the EM and a non-program session are `none` (readLane answers null / no ticket)', async () => {
  const nonMember = fakeDeps({ state: null });
  assert.equal(await park.onLeadParked({ sessionId: 'sess-x', lastCacheRead: 900000, parkId: 'p1' }, nonMember.deps), 'none');
  assert.equal(nonMember.calls.submit.length, 0);
  assert.equal(nonMember.calls.read.length, 1, 'the program-lane question is asked of the reader');

  // The EM is a program member with NO ticket: the shape a lane state never has.
  const em = fakeDeps({ state: { programId: 'prog-1', ticketId: null, role: 'em', lane: null } });
  assert.equal(await park.onLeadParked({ sessionId: 'sess-em', lastCacheRead: 900000, parkId: 'p1' }, em.deps), 'none');
  assert.equal(em.calls.submit.length, 0);
});

test('a lane that is NOT idle is never submitted to (the idle-submit path refuses)', async () => {
  const busy = fakeDeps({ idle: false });
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 900000, parkId: 'p1' }, busy.deps), 'none');
  assert.equal(busy.calls.submit.length, 0, 'a busy target is never interrupted');
  assert.equal(busy.calls.idle.length, 1);
});

test('the flag CTM_PROGRAM_PARK_COMPACT can turn the whole rule off', async () => {
  const off = fakeDeps({ enabled: false });
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 900000, parkId: 'p1' }, off.deps), 'none');
  assert.equal(off.calls.submit.length, 0);
  assert.equal(off.calls.read.length, 0, 'nothing is even read when the rule is off');
});

test('an unreadable lane read degrades to `none`, never to a hook failure', async () => {
  const { deps } = fakeDeps();
  deps.readLane = () => { throw new Error('db closed'); };
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 900000, parkId: 'p1' }, deps), 'none');
});

test('a refused submit forgets the park so a later signal can retry it honestly', async () => {
  const { deps, calls } = fakeDeps();
  deps.submitPrompt = () => Promise.reject(new Error('not idle'));
  await assert.rejects(() => park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 900000, parkId: 'p1' }, deps));
  deps.submitPrompt = (args) => { calls.submit.push(args); return Promise.resolve({ ok: true }); };
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 900000, parkId: 'p1' }, deps), 'compact');
  assert.equal(calls.submit.length, 1);
});

test('the focus line names the waits the lane row/report carry when the caller passes none', async () => {
  const state = laneState({ stage: { stage: 'waiting' } });
  state.lane.waitingOn = { kind: 'landing_job', id: 'job-9' };
  state.reports = [{ state: 'waiting', waitingOn: { kind: 'worker', ctm_session_id: 'w-7' } }];
  const { deps, calls } = fakeDeps({ state });
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 900000, parkId: 'p1' }, deps), 'compact');
  assert.match(calls.submit[0].text, /open waits: landing:job-9,worker:w-7; next: await 2 wait\(s\)$/);
});

// ── A recorded compaction — logged once, never a re-seat ────────────────────────

test('a recorded compaction with the lane still above the log threshold returns `none`, logs compact_ineffective ONCE, and launches nothing', async () => {
  const { deps, calls, record } = fakeDeps();
  const warn = captureWarn();
  try {
    assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-1' }, deps), 'compact');
    // CTM records the boundary (ctm_runtime_events context_compacted) after our submit, and the
    // lead's OWN newest call (lastCallAtMs) is ordered after it.
    record.value = { at: 1700000001000, postTokens: 240000 };
    assert.equal(
      await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 900000, lastCallAtMs: 1700000002000, parkId: 'turn-2' }, deps),
      'none',
    );
    assert.equal(calls.submit.length, 1, 'no second /compact for the same context lineage');
    assert.equal(warn.warnings.length, 1);
    assert.equal(warn.warnings[0], '[program-park] compact_ineffective lane=sess-tl post_tokens=240000 cache_read=900000');
    // The SAME recorded boundary is reported ONCE, however many parks land inside its window: the lane
    // compacts again on real growth (turn-3), and the next park over the same boundary must not re-log.
    assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 900000, lastCallAtMs: 1700000002000, parkId: 'turn-3' }, deps), 'compact');
    assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 900000, lastCallAtMs: 1700000002000, parkId: 'turn-4' }, deps), 'none');
    assert.equal(warn.warnings.filter((line) => line.includes('compact_ineffective')).length, 1, 'one log line per recorded boundary');
  } finally {
    warn.restore();
  }
});

test('a reading NOT ordered after the compaction is never compact_ineffective (lastCallAtMs <= compaction.at, or absent)', async () => {
  const warn = captureWarn();
  try {
    // Equal to the boundary, older than it, and absent: none of the three is "the reading is NEWER than
    // the compaction", so none may be reported as a failed compaction.
    for (const [index, lastCallAtMs] of [[1, 1700000001000], [2, 1700000000000], [3, undefined]]) {
      park._resetForTests();
      const { deps } = fakeDeps({ compaction: { at: 1700000001000, postTokens: 240000 } });
      // Arm the pending submit the recorded boundary is compared against (our own /compact).
      assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: `arm-${index}` }, deps), 'compact');
      assert.equal(
        await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 900000, lastCallAtMs, parkId: `p${index}` }, deps),
        'none',
      );
    }
    assert.equal(warn.warnings.filter((line) => line.includes('compact_ineffective')).length, 0);
  } finally {
    warn.restore();
  }
});

test('a submitted-but-unrecorded compaction WAITS — never a second /compact', async () => {
  const { deps, calls } = fakeDeps(); // lastCompaction answers null: the boundary has not landed
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-1' }, deps), 'compact');
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 400000, parkId: 'turn-2' }, deps), 'none');
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 400000, parkId: 'turn-3' }, deps), 'none');
  assert.equal(calls.submit.length, 1, 'one submit while the boundary is pending');
});

test('a compaction older than our submit is not "since our submit" — it neither acts nor blocks', async () => {
  // A boundary recorded BEFORE we asked (a manual /compact, an earlier lineage): the pending submit is
  // still pending, so the park waits.
  const { deps } = fakeDeps({ compaction: { at: 1699999999000, postTokens: 1000 } });
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-1' }, deps), 'compact');
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-2' }, deps), 'none');
});

test('at or below COMPACT_INEFFECTIVE_TOKENS after a recorded compaction is `none` — and a later growth compacts again', async () => {
  const { deps, calls, record } = fakeDeps();
  const warn = captureWarn();
  try {
    await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-1' }, deps);
    record.value = { at: 1700000001000, postTokens: 150000 };
    assert.equal(
      await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: park.COMPACT_INEFFECTIVE_TOKENS, parkId: 'turn-2' }, deps),
      'none',
    );
    assert.match(warn.warnings[warn.warnings.length - 1], /compacted \(post_tokens=150000\); context back under 200000/);
    // The same recorded boundary is already accounted for: real growth above the compact threshold is a
    // NEW lineage, and asking again is honest.
    assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-3' }, deps), 'compact');
    assert.equal(calls.submit.length, 2);
  } finally {
    warn.restore();
  }
});

test('a lane that never compacted is never acted on, however big its context', async () => {
  const { deps, calls } = fakeDeps();
  // 240k is above the log threshold but below the compact threshold: nothing to act on yet.
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 240000, parkId: 'turn-1' }, deps), 'none');
  assert.equal(calls.submit.length, 0);
});

test('a submit presumed lost (older than PENDING_COMPACT_MAX_MS) may be asked again', async () => {
  let clock = 1700000000000;
  const { deps, calls } = fakeDeps();
  deps.now = () => clock;
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-1' }, deps), 'compact');
  clock += park.PENDING_COMPACT_MAX_MS + 1;
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-2' }, deps), 'compact');
  assert.equal(calls.submit.length, 2);
});

test('an unreadable compaction marker is "nothing recorded" — the park waits, never throws', async () => {
  const { deps } = fakeDeps();
  await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-1' }, deps);
  deps.lastCompaction = () => { throw new Error('telemetry unavailable'); };
  assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-2' }, deps), 'none');
});

test('every input combination answers only `none`|`compact`, and deps.reseatLane is NEVER read', async () => {
  // Enforcement / the module must not even look at a re-seat dep. A getter that throws on any
  // read makes a single stray `deps.reseatLane` a loud failure instead of a silent regression.
  const combos = [];
  for (const pending of ['none', 'pending', 'recorded']) {
    for (const cacheRead of [50000, 220000, 900000]) {
      for (const idle of [true, false]) {
        for (const held of [true, false]) combos.push({ pending, cacheRead, idle, held });
      }
    }
  }
  assert.equal(combos.length, 36);
  for (const { pending, cacheRead, idle, held } of combos) {
    park._resetForTests();
    const { deps } = fakeDeps({ idle, compaction: pending === 'recorded' ? { at: 1700000001000, postTokens: 240000 } : null });
    // The dep the re-seat needed: enumerable, so a `{...deps}` copy would still carry it, and a getter
    // that throws on ANY read — so one stray `deps.reseatLane` turns this test red instead of silently
    // reviving the retired action.
    Object.defineProperty(deps, 'reseatLane', {
      enumerable: true,
      get() { throw new Error('deps.reseatLane was read — the re-seat is retired'); },
    });
    if (held) deps.ownerHoldOf = () => ({ at: 1700000000000, client: 'browser', kind: 'interrupt' });
    if (pending === 'pending') {
      // One real park first, so the submit mark is set and the boundary is still unrecorded.
      await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'warm-up' }, deps);
    }
    const result = await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: cacheRead, lastCallAtMs: 1700000002000, parkId: `c-${pending}-${cacheRead}-${idle}-${held}` }, deps);
    assert.ok(result === 'none' || result === 'compact', `${pending}/${cacheRead}/${idle}/${held} -> ${result}`);
  }
});

test('parkIdFor is the turn id when the harness sends one, and a monotonic per-session id when it does not', () => {
  assert.equal(park.parkIdFor({ sessionId: 's1', promptId: 'turn-9', transcriptPath: '/t.jsonl' }), 's1:turn-9');
  const a = park.parkIdFor({ sessionId: 's2', transcriptPath: '/t.jsonl' });
  const b = park.parkIdFor({ sessionId: 's2', transcriptPath: '/t.jsonl' });
  assert.equal(a, 's2:/t.jsonl:1');
  assert.equal(b, 's2:/t.jsonl:2');
  assert.notEqual(a, b, 'never a constant: a constant id would suppress every later park of the session');
});

test('the re-seat module and its brief builder are gone — the module exports no buildReseatBrief', () => {
  assert.equal(park.buildReseatBrief, undefined);
  assert.equal(park.RESEAT_AFTER_COMPACT_TOKENS, undefined);
  assert.equal(require('node:fs').existsSync(require('node:path').join(__dirname, '..', 'lib', 'program', 'reseat.js')), false);
});

// ── the production reader (program tables) ──────────────────────────────────────────────────────

function fixtureDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(PROGRAM_STORE_DDL);
  const at = '2026-11-06T00:00:00.000Z';
  db.prepare('INSERT INTO programs VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('prog-1', 'demo-prog', 'Demo Program', 'sess-em', '{"goal_md":"go"}', 1, 'active', at, at, null);
  db.prepare(`INSERT INTO program_lanes
    (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root,
     ctm_session_id, machine_id, harness, model_choice_json, placement_json, waiting_on_json,
     stall_count, delivery_error, ended_json, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('T-7', 'prog-1', 'smart-parser', 'Parse the smart parser', 'implementation', 'multi_wp',
      'Parse the CLI argv into a plan.', 'design scope', '/repo', 'sess-tl', 'm-1', 'claude-code',
      '{"model":"m"}', null, '{"kind":"landing_job","id":"job-9"}', 0, null, null, at, at);
  db.prepare('INSERT INTO program_members VALUES (?,?,?,?,?,?)').run('sess-tl', 'prog-1', 'tl', 'T-7', 0, at);
  db.prepare('INSERT INTO program_members VALUES (?,?,?,?,?,?)').run('sess-em', 'prog-1', 'em', null, 0, at);
  db.prepare('INSERT INTO program_rulings VALUES (?,?,?,?,?,?,?)')
    .run('r1', 'global', 3, 'Example ruling one.', at, 'sess-em', null);
  db.prepare('INSERT INTO program_rulings VALUES (?,?,?,?,?,?,?)')
    .run('r2', 'prog-1', 1, 'Example ruling two.', at, 'sess-em', null);
  db.prepare('INSERT INTO program_rulings VALUES (?,?,?,?,?,?,?)')
    .run('r3', 'prog-1', 2, 'Revoked, must not appear.', at, 'sess-em', at);
  db.prepare('INSERT INTO program_reports (ticket_id, ctm_session_id, state, summary, question, waiting_on_json, landing_job_id, at) VALUES (?,?,?,?,?,?,?,?)')
    .run('T-7', 'sess-tl', 'waiting', 'waiting on the landing job', null, '{"kind":"landing_job","id":"job-9"}', 'job-9', at);
  return db;
}

test('the production reader answers a TL lane and refuses the EM / a non-member', () => {
  const db = fixtureDb();
  const readLane = park.createLaneReader({ db });
  const state = readLane('sess-tl');
  assert.equal(state.ticketId, 'T-7');
  // The label is `programs.title` here — this fixture DB has no ctm_sessions row for
  // the EM session, so the EM's title cannot win. The retired `programs.slug` is never read.
  assert.equal(state.programLabel, 'Demo Program');
  assert.equal(state.lane.scopeMd, 'Parse the CLI argv into a plan.');
  assert.deepEqual(state.stage, { stage: 'waiting', waiting_on: { kind: 'landing_job', id: 'job-9' } });
  assert.deepEqual(state.rulings.map((r) => r.id), ['r1', 'r2'], 'revoked rulings are not in the brief');
  assert.deepEqual(state.openWaits, [{ kind: 'landing_job', id: 'job-9' }]);
  assert.equal(readLane('sess-em'), null, 'the EM is not a lane');
  assert.equal(readLane('nobody'), null);
  assert.equal(readLane(''), null);
});

test('the production reader takes either caller shape — a ready db, or a dbModule', () => {
  const db = fixtureDb();
  // The park point holds the ingress dbModule (not a raw handle); the reader routes it the programs way.
  const viaModule = park.createLaneReader({ dbModule: { dbFor: () => db } });
  assert.equal(viaModule('sess-tl').ticketId, 'T-7');
  assert.equal(viaModule('sess-em'), null);
  const viaDomain = park.createLaneReader({ dbModule: { getDomainDb: () => db } });
  assert.equal(viaDomain('sess-tl').ticketId, 'T-7');
  // No usable handle at all is "not a program lane", never a throw.
  assert.equal(park.createLaneReader({})('sess-tl'), null);
  assert.equal(park.createLaneReader({ dbModule: { dbFor: () => { throw new Error('closed'); } } })('sess-tl'), null);
});

test('end-to-end: a recorded compaction off the REAL program tables logs compact_ineffective and launches nothing', async () => {
  const db = fixtureDb();
  const readLane = park.createLaneReader({ db });
  const submits = [];
  const record = { value: null };
  const deps = {
    enabled: true, readLane, isIdle: () => true,
    submitPrompt: (args) => { submits.push(args); return Promise.resolve({ ok: true }); },
    now: () => 1700000000000,
    lastCompaction: () => record.value,
  };
  const warn = captureWarn();
  try {
    assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 300000, parkId: 'turn-1' }, deps), 'compact');
    record.value = { at: 1700000001000, postTokens: 140000 };
    assert.equal(await park.onLeadParked({ sessionId: 'sess-tl', lastCacheRead: 210000, lastCallAtMs: 1700000002000, parkId: 'turn-2' }, deps), 'none');
    assert.equal(submits.length, 1, 'the lane still above the threshold is logged, never re-asked and never re-seated');
    assert.equal(warn.warnings.filter((line) => line.includes('compact_ineffective')).length, 1);
    assert.match(warn.warnings.filter((line) => line.includes('compact_ineffective'))[0], /lane=sess-tl post_tokens=140000 cache_read=210000/);
  } finally {
    warn.restore();
  }
});

test('the exported thresholds are exact', () => {
  assert.equal(park.PARK_COMPACT_TOKENS, 250000);
  assert.equal(park.COMPACT_INEFFECTIVE_TOKENS, 200000);
  assert.equal(park.FOCUS_MAX_CHARS, 400);
});


// ── The recorded compaction marker, observed in-process ─────────────────────────────────

test('noteCompaction keeps the NEWEST recorded compaction per session and ignores older replays', () => {
  assert.equal(park.lastNotedCompaction('s-1'), null);
  assert.equal(park.noteCompaction({ ctmSessionId: 's-1', at: 2000, postTokens: 140000, preTokens: 480000, trigger: 'manual' }), true);
  assert.equal(park.noteCompaction({ ctmSessionId: 's-1', at: 1000, postTokens: 1 }), false, 'an older row never replaces a newer one');
  assert.deepEqual(park.lastNotedCompaction('s-1'), { at: 2000, postTokens: 140000, preTokens: 480000, trigger: 'manual' });
  assert.equal(park.noteCompaction({ ctmSessionId: '', at: 5 }), false);
  assert.equal(park.noteCompaction({ ctmSessionId: 's-2', at: 0 }), false);
  assert.equal(park.lastNotedCompaction('s-2'), null);
});

test('recordRuntimeCompactBoundary notifies its listeners, and a throwing listener never fails the write', () => {
  const truth = require('../lib/runtime-context-truth');
  const appended = [];
  const db = { appendRuntimeEvent: (row) => { appended.push(row); return { ok: true }; } };
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  const offBad = truth.onCompactBoundary(() => { throw new Error('observer bug'); });
  const offPark = truth.onCompactBoundary(park.noteCompaction);
  try {
    const result = truth.recordRuntimeCompactBoundary(db, {
      ctmSessionId: 'lane-1', preTokens: 470000, postTokens: 150000, trigger: 'manual', createdAtMs: 1700000005000,
    });
    assert.ok(result && result.payload, 'the compaction is still recorded');
    assert.equal(appended.length, 1);
    assert.equal(appended[0].type, 'context_compacted');
    assert.deepEqual(park.lastNotedCompaction('lane-1'), { at: 1700000005000, postTokens: 150000, preTokens: 470000, trigger: 'manual' });
    assert.equal(errors.filter((line) => line.includes('compact-boundary listener failed')).length, 1);
  } finally {
    offBad();
    offPark();
    console.error = originalError;
  }
});
