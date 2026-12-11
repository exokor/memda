'use strict';

// @test-inputs: ../lib/program/session-promotion.js ../lib/program/program-ops.js ../lib/program/program-adopt.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/env-flags.js

// The promotion decision table, the two effects (promote in place, adopt), idempotency, the flag,
// the notice and the cross-machine refusal.
//
// Tier: unit. An in-memory SQLite handle plus the real program store/ops; no port, no PTY, no child
// process. The boot-visible reader deps (session titles, worker lookups) are injected so the assertions
// never depend on the live session map.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const promotion = require('../lib/program/session-promotion');
const { startProgram, adoptSession } = require('../lib/program/program-ops');
const { createLane } = require('../lib/program/lane-create');
const { createProgramStore } = require('../lib/storage/program-store');
const { getMember, getLane } = require('../lib/program/store-read');
const { recordSessionLink, setOnLinkRecorded, getOnLinkRecorded } = require('../lib/session-links');
const { ensureSessionLinksSchema } = require('../lib/migrations/v98-session-links');
const gitUtils = require('../git-utils');
const gitTestEnv = require('../../../tools/git-test-env.js');
// The CTM workspace directory off the layout table: the scope_paths fixture names a repository-relative
// file, exactly like the lane tests.
const LANE_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const AT_ISO = '2026-11-06T00:00:00.000Z';
const CALLER = 'sess-caller';
const TARGET = 'sess-target';

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  // Production creates the program tables at boot (migration v64); a bare :memory: handle needs the
  // ensure first because the ops READ membership before they write.
  store.ensureOnce(db);
  return { db, store };
}

/** The program-ops deps bundle plus this module's own deps — the shape server/init/03.js wires. */
function harness(overrides = {}) {
  const { db, store } = openStore();
  const enqueued = [];
  const deps = {
    db,
    startProgram,
    adoptSession,
    programDeps: {
      db,
      mutate: store.mutate,
      staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
      now: () => new Date(AT_ISO),
      renameSession: async () => ({ renamed: true }),
    },
    now: () => Date.parse(AT_ISO),
    sessionTitle: (id) => (id === CALLER ? 'ux - model selection' : (id === TARGET ? 'owner-approve-anywhere' : '')),
    enqueueEvent: async (args) => {
      enqueued.push(args);
      return store.mutate('programEventEnqueue', {
        programId: args.programId,
        targetCtmSessionId: args.targetCtmSessionId,
        kind: args.kind,
        payloadJson: JSON.stringify(args.payload),
        nextRetryAtMs: args.nextRetryAtMs,
        createdAtMs: args.createdAtMs,
      });
    },
    ...overrides,
  };
  return { db, store, deps, enqueued };
}

function spawnLink(extra = {}) {
  return { callerSessionId: CALLER, targetSessionId: TARGET, kind: 'spawn', via: 'ws_create', inserted: true, ...extra };
}

function storeModule(store) {
  return { programStoreMutate: (op, args) => store.mutate(op, args) };
}


test('promotionDecision covers all ten reasons, in precedence order', () => {
  const caller = { sessionId: CALLER };
  const target = { sessionId: TARGET };
  const rows = [
    [{ caller: null, target, link: { via: 'ws_create' }, enabled: true }, 'none', 'unattributed'],
    [{ caller, target, link: { via: 'ws_create' }, enabled: false }, 'none', 'disabled'],
    [{ caller, target, link: { via: 'session_ask' }, enabled: true }, 'none', 'ask'],
    [{ caller, target: { sessionId: CALLER }, link: { via: 'ws_create' }, enabled: true }, 'none', 'self'],
    [{ caller, target: { sessionId: TARGET, parentSessionId: CALLER }, link: { via: 'ws_create' }, enabled: true }, 'none', 'own_worker'],
    [{ caller, target: { sessionId: TARGET, isMember: true }, link: { via: 'ws_create' }, enabled: true }, 'none', 'target_member'],
    [{ caller: { ...caller, isWorker: true }, target, link: { via: 'ws_create' }, enabled: true }, 'notice', 'worker'],
    [{ caller: { ...caller, memberRole: 'tl' }, target, link: { via: 'ws_create' }, enabled: true }, 'notice', 'tl'],
    [{ caller: { ...caller, memberRole: 'em', programId: 'prg-1' }, target, link: { via: 'ws_create' }, enabled: true }, 'adopt', 'em'],
    [{ caller, target, link: { via: 'ws_input' }, enabled: true }, 'promote', 'non_member'],
  ];
  const reasons = new Set();
  for (const [args, action, reason] of rows) {
    assert.deepEqual(promotion.promotionDecision(args), { action, reason });
    reasons.add(reason);
  }
  assert.equal(reasons.size, 10, 'all ten reasons are covered');
  // With no `enabled` override the flag decides, and it defaults ON — so a plain non-member promotes.
  assert.deepEqual(
    promotion.promotionDecision({ caller, target, link: { via: 'ws_create' } }),
    { action: 'promote', reason: 'non_member' },
  );
});

test('the ten reasons are exactly the vocabulary', () => {
  assert.deepEqual([...promotion.PROMOTION_KINDS], ['program.promoted', 'program.auto_adopted']);
  assert.equal(promotion.RULING.id, 'promotion_default');
  assert.equal(promotion.RULING.text, 'A session that creates or drives another becomes its program EM');
});


test('a non-member caller with a spawn link becomes EM in place; the target is its tl', async () => {
  const { db, deps, enqueued } = harness();
  const result = await promotion.onSessionLink(spawnLink(), deps);

  assert.equal(result.action, 'promote');
  assert.equal(result.reason, 'non_member');
  assert.ok(result.program_id, 'a program id comes back');
  assert.equal(getMember(db, CALLER).role, 'em');
  assert.equal(getMember(db, CALLER).programId, result.program_id);
  assert.equal(getMember(db, TARGET).role, 'tl');
  assert.equal(getMember(db, TARGET).programId, result.program_id);

  // The derived adopt args: lane_slug from the target title, the class, and the one scope line.
  const lane = getLane(db, getMember(db, TARGET).ticketId);
  assert.equal(lane.slug, 'owner-approve-anywhere');
  assert.equal(lane.laneClass, 'implementation');
  assert.equal(lane.ctmSessionId, TARGET);
  assert.equal(lane.scopeMd, 'Adopted automatically: ux - model selection created/drove this session (owner ruling promotion_default).');

  // ONE event, to the EM, with the payload and the quoted ruling.
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].kind, 'program.promoted');
  assert.equal(enqueued[0].programId, result.program_id);
  assert.equal(enqueued[0].targetCtmSessionId, CALLER);
  assert.equal(enqueued[0].payload.signal, 'ws_create');
  assert.equal(enqueued[0].payload.em_ctm_session_id, CALLER);
  assert.equal(enqueued[0].payload.target_ctm_session_id, TARGET);
  assert.deepEqual(enqueued[0].payload.ruling, {
    id: 'promotion_default', text: 'A session that creates or drives another becomes its program EM',
  });
  assert.deepEqual(enqueued[0].payload.adopted_lanes, ['owner-approve-anywhere']);
  // The row is held 24 h out exactly like a ride row, so the ordinary drain never wakes the EM for it.
  assert.equal(enqueued[0].nextRetryAtMs, Date.parse(AT_ISO) + promotion.PROMOTION_HOLD_MS);

  // Nobody is relaunched, retitled or re-modelled — startProgram's own em_model REPORT is the
  // only model surface, and this module never calls a park/switch/relaunch door (none is even wired).
  assert.equal(typeof deps.parkSession, 'undefined');
  assert.equal(typeof deps.wakeSession, 'undefined');
});


test('an EM caller adopts the target it drove, with no second program', async () => {
  const { db, deps, enqueued } = harness();
  await startProgram({ callerSessionId: CALLER, title: 'ux - model selection' }, deps.programDeps);
  enqueued.length = 0;

  const result = await promotion.onSessionLink(spawnLink({ via: 'ws_input' }), deps);
  assert.equal(result.action, 'adopt');
  assert.equal(result.reason, 'em');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1, 'no second program');
  assert.equal(getMember(db, TARGET).role, 'tl');
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].kind, 'program.auto_adopted');
  assert.equal(enqueued[0].payload.signal, 'ws_input');
});


test('idempotent per (caller, target) — a second link writes no new event', async () => {
  const { db, deps, enqueued } = harness();
  await promotion.onSessionLink(spawnLink(), deps);
  assert.equal(enqueued.length, 1);

  // (1) The very same key bumped: the recorder answers inserted:false, so the listener is a no-op.
  const bumped = await promotion.onSessionLink(spawnLink({ inserted: false }), deps);
  assert.deepEqual(bumped, { action: 'none', reason: 'duplicate' });
  assert.equal(enqueued.length, 1);

  // (2) A different kind for the same pair: the target is already a member of the caller's program.
  const driven = await promotion.onSessionLink(spawnLink({ kind: 'drive', via: 'ws_input' }), deps);
  assert.deepEqual(driven, { action: 'none', reason: 'target_member', program_id: null, event_id: null });
  assert.equal(enqueued.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1);
});


test('CTM_SA_AUTO_PROMOTE=0 is link-only', async () => {
  const saved = process.env.CTM_SA_AUTO_PROMOTE;
  process.env.CTM_SA_AUTO_PROMOTE = '0';
  try {
    assert.equal(promotion.AUTO_PROMOTE_ENABLED(), false);
    const { deps, enqueued } = harness();
    const result = await promotion.onSessionLink(spawnLink(), deps);
    assert.deepEqual(result, { action: 'none', reason: 'disabled', program_id: null, event_id: null });
    assert.equal(enqueued.length, 0);
  } finally {
    if (saved === undefined) delete process.env.CTM_SA_AUTO_PROMOTE;
    else process.env.CTM_SA_AUTO_PROMOTE = saved;
  }
});


test('the notice is delivered once per event id and names the doors and the ruling', async () => {
  const { store, deps } = harness();
  const result = await promotion.onSessionLink(spawnLink(), deps);
  const dbModule = storeModule(store);

  const first = await promotion.promotionNoticesFor(dbModule, CALLER, { now: () => Date.parse(AT_ISO) });
  assert.equal(first.count, 1);
  assert.equal(first.notices.length, 1);
  const text = first.notices[0].text;
  assert.equal(first.notices[0].receipt_id, null);
  assert.match(text, /memda_program_lane_message/);
  assert.match(text, /memda_program_lane_key/);
  assert.match(text, /memda_program_lane_approval/);
  assert.match(text, /promotion_default/);
  assert.match(text, /"A session that creates or drives another becomes its program EM"/);
  assert.match(text, /owner-approve-anywhere/);
  assert.ok(text.endsWith('Raw WebSocket input to a lane is refused.'), 'ends on the intended sentence');

  // Second hook response: the row was settled delivered, so nothing is handed over twice.
  const second = await promotion.promotionNoticesFor(dbModule, CALLER, { now: () => Date.parse(AT_ISO) });
  assert.deepEqual(second, { count: 0, notices: [] });
  // And the row really is the event we wrote.
  const row = store.mutate('programEventClaimForTarget', { targetCtmSessionId: CALLER, leaseOwner: 'x', leaseMs: 1000, nowMs: 0, kinds: [...promotion.PROMOTION_KINDS] });
  assert.deepEqual(row, []);
  assert.ok(result.event_id, 'the promotion reported the event id it wrote');
});

test('a module with no program store answers an empty notice set', async () => {
  assert.deepEqual(await promotion.promotionNoticesFor(null, CALLER), { count: 0, notices: [] });
  assert.deepEqual(await promotion.promotionNoticesFor({}, ''), { count: 0, notices: [] });
});


test('a cross-machine target is refused machine_unreachable — reported, never thrown', async () => {
  const { db, store, deps, enqueued } = harness();
  // The real adoptSession branches to adoptOnMemberMachine for a session this machine does not hold
  // (`sessionExists` false); the injected resolver answers the hub's own failure, whose code is
  // `machine_unreachable` (lib/program/program-adopt.js#adoptOnMemberMachine).
  deps.programDeps = {
    db,
    mutate: store.mutate,
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date(AT_ISO),
    renameSession: async () => ({ renamed: true }),
    sessionExists: () => false,
    resolveSessionOwner: async () => ({ owner: 'unreachable', reason: 'hub_timeout' }),
    getMirrorSessionMachine: () => null,
  };
  await startProgram({ callerSessionId: CALLER, title: 'ux - model selection' }, deps.programDeps);
  enqueued.length = 0;

  // A queue-send link from the hub: the EM drove a session this machine only mirrors.
  const result = await promotion.onSessionLink(spawnLink({ kind: 'drive', via: 'queue_send' }), deps);

  assert.equal(result.action, 'adopt');
  assert.equal(result.reason, 'em');
  assert.equal(result.refused && result.refused.code, 'machine_unreachable');
  assert.equal(enqueued.length, 1, 'the event is still written, with the refusal recorded');
  assert.equal(enqueued[0].payload.refused.code, 'machine_unreachable');
  const notice = promotion.programPromotionNoticeText({ kind: enqueued[0].kind, payload: enqueued[0].payload });
  assert.match(notice, /machine_unreachable/);
  assert.ok(notice.endsWith('Raw WebSocket input to a lane is refused.'));
});

// --- The sanctioned lane_create door ------------------
//
// The four criteria also live in tests/program-lane-create.test.js. That file is a split loader
// whose bodies live in tests/program-lane-create.test/init/01.js; the four criteria run here instead,
// over the SAME real `createLane`, the same real program store and a real temp git checkout, driving
// the promotion seams server/init/03.js wires. The move is reported; nothing in the split plan is
// hand-edited.

const NEW_EM = 'sess-new-em';
const DRIVEN_REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sa-promotion-repo-'));
const TEMP_DIRS = [DRIVEN_REPO];
test.after(() => {
  for (const dir of TEMP_DIRS) {
    // best-effort: a leftover tmp dir is not a test result
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: tmp cleanup is best-effort */ }
  }
});
test.before(async () => {
  const env = gitTestEnv.sanitizedGitEnv();
  const run = (args) => gitUtils.git(DRIVEN_REPO, args, undefined, { env });
  await run(['init', '-q', '--initial-branch=main']);
  fs.writeFileSync(path.join(DRIVEN_REPO, 'README.md'), '# base\n');
  await run(['add', '.']);
  await run(['-c', 'user.email=ctm@test', '-c', 'user.name=CTM Test', 'commit', '-q', '-m', 'init']);
});

/**
 * The lane door's own world: the real program store over an in-memory handle, the `worker_sessions`
 * table lib/program/session-promotion.js#defaultSessionIsWorker reads directly, and a staffing row.
 */
function laneWorld() {
  const { db, store } = openStore();
  db.exec('CREATE TABLE IF NOT EXISTS worker_sessions ('
    + 'ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, terminal_status TEXT, terminal_at TEXT)');
  const staffing = {
    v: 1,
    em: {},
    tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' }, 'codex-cli': { model: 'gpt-5-codex', effort: null } },
    placement: { prefer_not: [] },
    set_by: [],
  };
  return { db, store, mutate: (op, args) => store.mutate(op, args), staffing };
}

/** One machine row shaped exactly as lib/program/placement.js reads it. */
function laneMachine() {
  return {
    id: '',
    healthy: true,
    harnesses: { 'claude-code': { installed: true, authed: true }, 'codex-cli': { installed: true, authed: true } },
    repos: [DRIVEN_REPO],
    sample: { load1: 1, cores: 10, memUsedBytes: 4 * 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 2 } },
  };
}

/** The args, exactly: NO program_id, and a caller nothing in this world knows yet. */
function laneArgs(overrides = {}) {
  return {
    program_id: '',
    caller_session_id: NEW_EM,
    slug: 'lane-driven',
    lane_class: 'implementation',
    why_session: 'multi_wp',
    scope_md: 'Land the driven piece.',
    source_md: 'source bytes',
    repo_root: DRIVEN_REPO,
    scope_paths: [`${LANE_DIR}/lib/program/report.js`],
    ...overrides,
  };
}

function laneSpies() {
  const calls = { create: [], submit: [], records: [] };
  return {
    calls,
    links: [],
    events: [],
    createSession: async (msg) => { calls.create.push(msg); return { id: msg.id }; },
    // The lane must never be typed into. If this spy is ever called the test fails on purpose.
    submitPrompt: async (args) => { calls.submit.push(args); throw new Error('nothing may be typed into a lane'); },
    recordBriefSubmission: async (args) => { calls.records.push(args); return { message_id: args.messageId }; },
  };
}

/** The real program-ops deps bundle startProgram needs (the same shape server/init/03.js builds). */
function laneProgramDeps(w) {
  return {
    db: w.db,
    mutate: w.mutate,
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date(AT_ISO),
    renameSession: async () => ({ renamed: true }),
  };
}

function laneDeps(w, spies, overrides = {}) {
  return {
    db: w.db,
    mutate: w.mutate,
    staffingDeps: {
      getSetting: (key) => (key === 'staffing_defaults' ? w.staffing : null),
      listModelOptions: async () => ([{ model: 'claude-opus-4-5', health: 'healthy' }]),
    },
    machines: [laneMachine()],
    launchDeps: { createSession: spies.createSession, submitPrompt: spies.submitPrompt, recordBriefSubmission: spies.recordBriefSubmission },
    now: () => Date.parse(AT_ISO),
    startProgram,
    programDeps: laneProgramDeps(w),
    recordLink: async (row) => { spies.links.push(row); },
    enqueueEvent: async (args) => {
      spies.events.push(args);
      return w.store.mutate('programEventEnqueue', {
        programId: args.programId, targetCtmSessionId: args.targetCtmSessionId, kind: args.kind,
        payloadJson: JSON.stringify(args.payload), nextRetryAtMs: args.nextRetryAtMs, createdAtMs: args.createdAtMs,
      });
    },
    ...overrides,
  };
}

const memberRow = (db, id) => db.prepare('SELECT * FROM program_members WHERE ctm_session_id = ?').get(id);

test('a non-member caller with no program_id gets a program AND a lane in one call', async () => {
  const w = laneWorld();
  const spies = laneSpies();
  const result = await createLane(laneArgs(), laneDeps(w, spies));

  // The response carries the two additions — program_id and promoted:true.
  assert.equal(result.promoted, true);
  assert.ok(result.program_id, 'the response names the program it minted');
  assert.equal(result.ticket_id.startsWith('lane_'), true);
  assert.equal(result.harness, 'claude-code');
  assert.deepEqual(
    Object.keys(result).filter((key) => ['promoted', 'program_id'].includes(key)).sort(),
    ['program_id', 'promoted'],
  );

  // ONE program; the caller is its EM; the lane it just created is live under it.
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1, 'exactly one program');
  assert.equal(memberRow(w.db, NEW_EM).role, 'em');
  assert.equal(memberRow(w.db, NEW_EM).program_id, result.program_id);
  const lane = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(result.ticket_id);
  assert.equal(lane.program_id, result.program_id);
  assert.equal(lane.ctm_session_id, result.ctm_session_id);
  assert.equal(memberRow(w.db, result.ctm_session_id).role, 'tl');

  // The door's own ledger row, written through the ordinary writer.
  assert.deepEqual(spies.links, [{
    callerSessionId: NEW_EM, targetSessionId: result.ctm_session_id, kind: 'spawn', via: 'lane_create',
    machineId: '', attribution: 'door',
  }]);

  // The new EM is owed exactly one `program.promoted` row, held 24 h out like every ride row.
  assert.equal(spies.events.length, 1);
  assert.equal(spies.events[0].kind, 'program.promoted');
  assert.equal(spies.events[0].programId, result.program_id);
  assert.equal(spies.events[0].targetCtmSessionId, NEW_EM);
  assert.equal(spies.events[0].payload.signal, 'lane_create');
  assert.equal(spies.events[0].payload.ruling.id, 'promotion_default');
  assert.equal(spies.events[0].nextRetryAtMs, Date.parse(AT_ISO) + promotion.PROMOTION_HOLD_MS);
});

test('an EM create stays byte-identical — no promoted key, no door row', async () => {
  const w = laneWorld();
  const spies = laneSpies();
  const program = w.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: NEW_EM,
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT_ISO,
  });
  w.mutate('programMemberUpsert', { ctmSessionId: NEW_EM, programId: program.id, role: 'em', ticketId: null, joinedAt: AT_ISO });

  const result = await createLane(laneArgs({ program_id: program.id }), laneDeps(w, spies));
  assert.equal(result.ticket_id.startsWith('lane_'), true);
  assert.equal(result.promoted, undefined, 'an ordinary create gains no promoted key');
  assert.equal(result.program_id, undefined, 'and no program_id');
  assert.deepEqual(spies.links, [], 'no door link on the ordinary path');
  assert.deepEqual(spies.events, [], 'and no promotion event');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1, 'no second program');
});

test('a TL caller with no program_id is still refused not_em, and nothing is written', async () => {
  const w = laneWorld();
  const spies = laneSpies();
  const program = w.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em',
    charterJson: JSON.stringify({ goal_md: 'go' }), createdAt: AT_ISO,
  });
  w.mutate('programMemberUpsert', { ctmSessionId: 'sess-tl', programId: program.id, role: 'tl', ticketId: null, joinedAt: AT_ISO });

  await assert.rejects(
    createLane(laneArgs({ caller_session_id: 'sess-tl' }), laneDeps(w, spies)),
    (error) => error.code === 'not_em',
  );
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1, 'the TL mints no program');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, 0, 'and no lane');
  assert.equal(spies.calls.create.length, 0);
  assert.deepEqual(spies.events, []);
});

test('a worker caller with no program_id is still refused not_em', async () => {
  const w = laneWorld();
  const spies = laneSpies();
  // A worker_sessions row is what defaultSessionIsWorker reads: a delegated worker is NOT promoted.
  w.db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id) VALUES (?, ?)').run('sess-worker', 'sess-lead');

  await assert.rejects(
    createLane(laneArgs({ caller_session_id: 'sess-worker' }), laneDeps(w, spies)),
    (error) => error.code === 'not_em',
  );
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 0, 'a worker mints no program');
  assert.equal(spies.calls.create.length, 0);
});

test('harness codex-cli works on the non-member path', async () => {
  const w = laneWorld();
  const spies = laneSpies();
  const result = await createLane(laneArgs({ harness: 'codex-cli' }), laneDeps(w, spies));

  assert.equal(result.promoted, true);
  assert.equal(result.harness, 'codex-cli');
  const lane = w.db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(result.ticket_id);
  assert.equal(lane.harness, 'codex-cli');
  assert.equal(spies.calls.create.length, 1);
  assert.equal(spies.calls.create[0].id, result.ctm_session_id);
  assert.equal(spies.calls.create[0].model_id, 'gpt-5-codex');
});

test('the brief reaches the lane only through brief delivery — nothing is typed', async () => {
  const w = laneWorld();
  const spies = laneSpies();
  const result = await createLane(laneArgs(), laneDeps(w, spies));

  // The brief rides the CREATE argv (the last positional); no PTY write, no `source:'input'` frame.
  assert.equal(spies.calls.submit.length, 0, 'nothing is typed into the PTY');
  assert.equal(spies.calls.records.length, 1, 'the lane-brief row is still recorded');
  assert.equal(spies.calls.records[0].messageId, `lane-brief-${result.ticket_id}`);
  const brief = spies.calls.create[0].args.at(-1);
  assert.equal(brief.includes('source bytes'), true, 'the source reaches the lane through the brief');
  assert.equal(brief.includes('## Scope\nLand the driven piece.'), true);
  assert.equal(spies.calls.create[0]._isRestore, false);
});

// The REAL store → listener → promotion path, and the per-caller race ------------------------

/**
 * A harness whose db also carries the v98 `session_links` table, with the module's own listener seam
 * wired to the REAL `lib/session-links.js` store. Tests call `recordSessionLink` (the production
 * writer, snake_case columns) and await the captured listener promises — no hand-built link object, so a
 * shape mismatch between store and reader fails here, so a store/reader drift is caught.
 */
function realLinkRig() {
  const { db, store, deps, enqueued } = harness();
  ensureSessionLinksSchema({ getDb: () => db });
  const pending = [];
  const original = getOnLinkRecorded();
  setOnLinkRecorded((link) => {
    const run = promotion.onSessionLink(link, deps);
    pending.push(run);
    return run;
  });
  return { db, store, deps, enqueued, pending, restore: () => setOnLinkRecorded(original) };
}

test('the REAL recordSessionLink → listener → promotion path promotes a store-shaped row', async () => {
  const r = realLinkRig();
  try {
    const result = recordSessionLink(r.db, {
      callerSessionId: CALLER, targetSessionId: TARGET, kind: 'spawn', via: 'ws_create', attribution: 'proc',
    });
    assert.equal(result.inserted, true);
    assert.equal(r.pending.length, 1, 'the store notified the listener exactly once');
    const outcome = await r.pending[0];
    assert.equal(outcome.action, 'promote', 'the store row is attributed — the camelCase seam matches the reader');
    assert.equal(outcome.reason, 'non_member');
    assert.ok(outcome.program_id, 'a program id comes back');
    assert.equal(getMember(r.db, CALLER).role, 'em', 'the caller became the EM in place');
    assert.equal(getMember(r.db, TARGET).role, 'tl', 'the created session is its tl');
    assert.equal(r.db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1, 'exactly one program');
  } finally {
    r.restore();
  }
});

test('two links for the SAME caller back to back mint exactly ONE program (promotion race)', async () => {
  const r = realLinkRig();
  try {
    // One turn records the spawn link and then a drive link, both `inserted:true`, both for CALLER.
    // Before the per-caller serialization each took the `promote` branch and minted a second program.
    recordSessionLink(r.db, { callerSessionId: CALLER, targetSessionId: 't-1', kind: 'spawn', via: 'ws_create' });
    recordSessionLink(r.db, { callerSessionId: CALLER, targetSessionId: 't-2', kind: 'drive', via: 'ws_input' });
    assert.equal(r.pending.length, 2, 'both links reached the listener');
    const outcomes = await Promise.all(r.pending);
    assert.equal(r.db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1, 'one caller gets one program');
    assert.equal(outcomes[0].action, 'promote', 'the first link promotes the caller');
    assert.equal(outcomes[1].action, 'adopt', 'the second waits, re-reads membership, and adopts');
    assert.equal(outcomes[1].reason, 'em');
    assert.equal(getMember(r.db, CALLER).role, 'em');
    assert.equal(getMember(r.db, 't-1').role, 'tl');
    assert.equal(getMember(r.db, 't-2').role, 'tl');
    assert.equal(getMember(r.db, 't-1').programId, getMember(r.db, 't-2').programId, 'both targets land in the one program');
  } finally {
    r.restore();
  }
});
