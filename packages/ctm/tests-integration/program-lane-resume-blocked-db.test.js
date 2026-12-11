'use strict';

// The stuck-screen notice, the DB-backed half. A program lane that sat on a screen CTM did not
// answer (a numbered menu, a generic dialog, or a screen the resume hard ceiling gave up on) long enough
// writes exactly ONE `lane.resume_blocked` row to its program's EM. The durable dedup IS the row, so
// every case here runs against a cloned core database; the pure helpers, the ledger rank and the
// producer-side vm slices live in tests/program-lane-resume-blocked.test.js.
//
// ALL FIXTURES HERE ARE SYNTHETIC: the lane, program, session ids and screen text are invented
// placeholders (Example-style), never a captured session, person, screen or business scenario.

const test = require('node:test');
const assert = require('node:assert/strict');

const { withClonedDb } = require('../tests/helpers/temp-db');
const { createProgramStore } = require('../lib/storage/program-store');
const { enqueueProgramEvent } = require('../lib/program/watchdog');
const {
  RESUME_BLOCKED_NOTICE_MS, RESUME_BLOCKED_KIND,
  resumeBlockedSentFor, createResumeBlockedStep,
} = require('../lib/program/lane-resume-blocked');
const { excerptOf } = require('../lib/blocking-dialog');
const eventsRender = require('../lib/program/events-render');

const T0 = Date.parse('2026-01-02T03:04:05.000Z');
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

// Synthetic identities — never a real session, program or person.
const EM = 'sess-em-example-blocked';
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

/**
 * The step's deps over a real program store on the clone's core domain. `store` is the one function the
 * real lib/program/watchdog.js#enqueueProgramEvent calls; `db` is the reader its durable dedup uses.
 */
function makeDeps(core, sessions, store) {
  return {
    getSession: (id) => sessions.get(String(id)) || null,
    programInfoFor: () => ({ label: 'Example program', emCtmSessionId: EM }),
    enqueueProgramEvent,
    store: (op, args) => store.mutate(op, args),
    db: () => core,
  };
}

function coreOf() {
  const dbModule = require('../db');
  const core = dbModule.getDomainDb('core');
  // The program tables are created lazily by the program store (v64's schema), not by the base template.
  createProgramStore({ getCoreDb: () => core }).ensureOnce(core);
  return core;
}

function rowsFor(core) {
  return core.prepare('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC').all(RESUME_BLOCKED_KIND)
    .map((row) => ({ ...row, payload: JSON.parse(row.payload_json) }));
}

/** A step built from a FRESHLY required module — proving the dedup lives in the DB, not in memory. */
function freshModuleStep() {
  delete require.cache[require.resolve('../lib/program/lane-resume-blocked')];
  return require('../lib/program/lane-resume-blocked').createResumeBlockedStep;
}

test('a lane held 120 s on a choice screen sends ONE lane.resume_blocked row to the EM', async () => {
  await withClonedDb(async () => {
    const core = coreOf();
    const store = createProgramStore({ getCoreDb: () => core });
    const sessions = new Map([[LANE_SESSION, laneSession({ _blockedScreenSince: stamp() })]]);
    const step = createResumeBlockedStep(makeDeps(core, sessions, store));

    const at = T0 + RESUME_BLOCKED_NOTICE_MS; // exactly 120 s — the notice window
    assert.equal(await step(lane(), null, [], at), 'sent');

    const rows = rowsFor(core);
    assert.equal(rows.length, 1, 'exactly one row');
    assert.equal(rows[0].target_ctm_session_id, EM, 'addressed to the program EM');
    assert.equal(rows[0].state, 'pending');
    assert.ok(rows[0].next_retry_at_ms <= at, 'due now, so it is delivered before 300 s');
    assert.equal(rows[0].payload.screen_kind, 'dialog');
    assert.equal(rows[0].payload.generation, 1);
    assert.equal(rows[0].payload.ticket_id, TICKET);
    assert.equal(rows[0].payload.ctm_session_id, LANE_SESSION);
    assert.equal(rows[0].payload.detected_at, iso(T0));
    assert.equal(rows[0].payload.age_ms, RESUME_BLOCKED_NOTICE_MS);
    assert.ok(rows[0].payload.excerpt.length <= 1200, 'excerpt clamped to <= 1200 chars');
    assert.ok(rows[0].payload.excerpt.includes('What should the agent do next?'));
    assert.ok(typeof rows[0].payload.keys_hint === 'string' && rows[0].payload.keys_hint.length > 0);
    assert.ok(rows[0].payload.keys_hint.includes('1-9'), 'the key hint comes from the key door');

    // The rendered line names the slug and the keys, and fits the renderer's budget.
    const line = eventsRender.eventLineBody({ kind: RESUME_BLOCKED_KIND, payload: rows[0].payload });
    assert.match(line, /lane-example-blocked/);
    assert.match(line, /memda_program_lane_key/);
    assert.match(line, /keys:/);
    assert.ok(line.length <= eventsRender.LINE_BODY_MAX, `line ${line.length} <= ${eventsRender.LINE_BODY_MAX}`);
  });
});

test('more ticks and a fresh module over the same db enqueue no second row', async () => {
  await withClonedDb(async () => {
    const core = coreOf();
    const store = createProgramStore({ getCoreDb: () => core });
    const sessions = new Map([[LANE_SESSION, laneSession({ _blockedScreenSince: stamp() })]]);
    const step = createResumeBlockedStep(makeDeps(core, sessions, store));

    assert.equal(await step(lane(), null, [], T0 + RESUME_BLOCKED_NOTICE_MS), 'sent');
    for (let i = 1; i <= 20; i += 1) {
      assert.equal(await step(lane(), null, [], T0 + RESUME_BLOCKED_NOTICE_MS + i * 1000), 'none');
    }
    assert.equal(rowsFor(core).length, 1);

    // A RESTART: a brand-new module instance (no in-memory state) over the same db.
    const restarted = freshModuleStep()(makeDeps(core, sessions, store));
    assert.equal(await restarted(lane(), null, [], T0 + 10 * MIN), 'none');
    assert.equal(rowsFor(core).length, 1, 'the row IS the episode, across restarts');
    assert.equal(await resumeBlockedSentFor(core, {
      programId: PROGRAM, ctmSessionId: LANE_SESSION, generation: 1, fingerprint: 'dialog:abc123example',
    }), true);
  });
});

test('a screen cleared before 120 s, and a resume menu auto-answered, send nothing', async () => {
  await withClonedDb(async () => {
    const core = coreOf();
    const store = createProgramStore({ getCoreDb: () => core });

    // (a) cleared before the window — the stamp is gone by the tick (what _clearWaitCard leaves behind).
    const cleared = new Map([[LANE_SESSION, laneSession()]]);
    const stepCleared = createResumeBlockedStep(makeDeps(core, cleared, store));
    assert.equal(await stepCleared(lane(), null, [], T0 + 60_000), 'none');
    assert.equal(rowsFor(core).length, 0);

    // (b) a resume menu auto-answered — the session was never stamped at all.
    const autoAnswered = new Map([[LANE_SESSION, laneSession({ _waitingForInput: false })]]);
    const stepAuto = createResumeBlockedStep(makeDeps(core, autoAnswered, store));
    assert.equal(await stepAuto(lane(), null, [], T0 + 10 * MIN), 'none');
    assert.equal(rowsFor(core).length, 0);
  });
});

test('a ceiling admission with readiness_unverified sends one row with screen_kind ceiling_unverified', async () => {
  await withClonedDb(async () => {
    const core = coreOf();
    const store = createProgramStore({ getCoreDb: () => core });
    // What server/parts/32-resume-lifecycle.js#_fireResumeHardCeiling writes on an unverified screen.
    const sessions = new Map([[LANE_SESSION, laneSession({
      _blockedScreenSince: { generation: 2, fingerprint: 'ceiling:2', at: T0, screen_kind: 'ceiling_unverified', excerpt: '', title: null },
    })]]);
    const step = createResumeBlockedStep(makeDeps(core, sessions, store));
    assert.equal(await step(lane(), null, [], T0 + RESUME_BLOCKED_NOTICE_MS), 'sent');
    const rows = rowsFor(core);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.screen_kind, 'ceiling_unverified');
    assert.equal(rows[0].payload.excerpt, '');
    assert.equal(rows[0].payload.title, null);
    // The rendered line still names the lane and the call to action even with no excerpt.
    const line = eventsRender.eventLineBody({ kind: RESUME_BLOCKED_KIND, payload: rows[0].payload });
    assert.match(line, /lane-example-blocked/);
  });
});

test('meta: 50 ticks + 3 restarts with the screen held is ONE row; two fingerprint changes are two more', async () => {
  await withClonedDb(async () => {
    const core = coreOf();
    const store = createProgramStore({ getCoreDb: () => core });
    const sessions = new Map();
    const session = laneSession({ _blockedScreenSince: stamp() });
    sessions.set(LANE_SESSION, session);
    const deps = makeDeps(core, sessions, store);

    let sent = 0;
    for (let i = 0; i < 50; i += 1) {
      const step = i % 17 === 0 ? freshModuleStep()(deps) : createResumeBlockedStep(deps);
      if (await step(lane(), null, [], T0 + RESUME_BLOCKED_NOTICE_MS + i * 1000) === 'sent') sent += 1;
    }
    assert.equal(sent, 1, 'one send over 50 ticks and 3 in-flight restarts');
    assert.equal(rowsFor(core).length, 1);

    // The screen CHANGES (a new fingerprint — the raise replaces the stamp AND the episode start):
    // a new episode, one row. Each episode must itself age past the 120 s window.
    session._blockedScreenSince = stamp({ fingerprint: 'dialog:second0000000', at: T0 + 5 * MIN });
    assert.equal(await createResumeBlockedStep(deps)(lane(), null, [], T0 + 5 * MIN + RESUME_BLOCKED_NOTICE_MS), 'sent');
    // And once more.
    session._blockedScreenSince = stamp({ fingerprint: 'dialog:third00000000', at: T0 + 9 * MIN });
    assert.equal(await createResumeBlockedStep(deps)(lane(), null, [], T0 + 9 * MIN + RESUME_BLOCKED_NOTICE_MS), 'sent');

    const rows = rowsFor(core);
    assert.equal(rows.length, 3, 'three distinct fingerprints, three rows');
    const keys = new Set(rows.map((r) => `${r.payload.ctm_session_id}|${r.payload.generation}|${r.payload.fingerprint}`));
    assert.equal(keys.size, 3, 'each (session, generation, fingerprint) has exactly one row');
  });
});

test('shape guards: ended lanes, absent sessions, unknown kinds and no EM address all stay silent', async () => {
  await withClonedDb(async () => {
    const core = coreOf();
    const store = createProgramStore({ getCoreDb: () => core });
    const sessions = new Map([[LANE_SESSION, laneSession({ _blockedScreenSince: stamp() })]]);
    const deps = makeDeps(core, sessions, store);
    const step = createResumeBlockedStep(deps);
    const at = T0 + 10 * MIN;

    assert.equal(await step(lane({ ended: true }), null, [], at), 'none', 'an ended lane is silent');
    assert.equal(await step({ ...lane(), ctmSessionId: 'sess-not-here' }, null, [], at), 'none', 'no live session');
    sessions.set('sess-mismatch', laneSession({ id: 'sess-other', _blockedScreenSince: stamp() }));
    assert.equal(await step({ ...lane(), ctmSessionId: 'sess-mismatch' }, null, [], at), 'none', 'the session is not the lane’s');
    sessions.set('sess-unknown-kind', laneSession({ id: 'sess-unknown-kind', _blockedScreenSince: stamp({ screen_kind: 'mystery' }) }));
    assert.equal(await step({ ...lane(), ctmSessionId: 'sess-unknown-kind' }, null, [], at), 'none', 'an unknown screen kind is not a fact');
    const noEm = createResumeBlockedStep({ ...deps, programInfoFor: () => null });
    assert.equal(await noEm(lane(), null, [], at), 'none', 'no EM to address');
    assert.equal(rowsFor(core).length, 0);
  });
});

test('failure path: a store that throws reports and writes nothing; the next tick retries', async () => {
  await withClonedDb(async () => {
    const core = coreOf();
    const store = createProgramStore({ getCoreDb: () => core });
    const sessions = new Map([[LANE_SESSION, laneSession({ _blockedScreenSince: stamp() })]]);
    let calls = 0;
    const errors = [];
    const log = { info() {}, error: (...a) => errors.push(a.join(' ')) };
    const failing = createResumeBlockedStep({
      ...makeDeps(core, sessions, store),
      store: () => { calls += 1; throw new Error('example store down'); },
      log,
    });
    const at = T0 + 10 * MIN;
    assert.equal(await failing(lane(), null, [], at), 'none');
    assert.equal(calls, 1);
    assert.equal(rowsFor(core).length, 0);
    assert.ok(errors.some((line) => line.includes('resume-blocked notice failed')), 'the failure is REPORTED, not swallowed');

    // A store that is simply not wired at all is also reported, never a crash.
    const unwired = createResumeBlockedStep({ ...makeDeps(core, sessions, store), enqueueProgramEvent: null });
    assert.equal(await unwired(lane(), null, [], at), 'none');
    assert.ok(rowsFor(core).length === 0);
  });
});
