'use strict';

// @test-inputs: ../lib/program/continue-locally.js ../lib/program/program-ops.js ../lib/program/lane-create.js ../lib/program/events.js ../lib/program/events-remote.js ../lib/program/events-wiring.js ../lib/program/peer-handlers.js ../lib/program/peer-transport.js ../lib/storage/program-store.js ../lib/storage/program-peer-store.js ../lib/api/programs.js ../lib/api/programs/ ../lib/migrations/v64-program-store.js ../lib/migrations/v66-program-peer.js ../lib/program/events/

// "Start the same session here".
//
// Tier: unit. Machine A (the EM's home) is driven through the REAL `adoptSession` and, for the two
// refusal statuses, through the REAL HTTP door; machine B is either absent (the unreachable case this
// file is about) or a REAL op registry driven in-process by the REAL `sendToMachine` (the delivery
// half). The cached conversation, the local path and the fork writer are injected readers/spies, so
// nothing here needs a read pool, a transcript on disk, a port or a child process.

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');

const programsApi = require('../lib/api/programs');
const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram, adoptSession, sessionExistsIn } = require('../lib/program/program-ops');
const { canContinueLocally, notHereBlock } = require('../lib/program/continue-locally');
const { createProgramPeerHandlers } = require('../lib/program/peer-handlers');
const { registerProgramOps, sendToMachine } = require('../lib/program/peer-transport');
const { createEventRouter } = require('../lib/program/events');
const { createPoolWiring } = require('../lib/program/events-wiring');
const { programPoolEnabled } = require('../lib/program/pool-flag');
const { getMember } = require('../lib/program/store-read');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const AT = '2026-11-10T00:00:00.000Z';
const AT_MS = Date.parse(AT);
const INST_A = 'inst-a';
const INST_B = 'inst-box-b';
const MACHINE_B = 'box-b';
const TL = 'sess-tl';
const EM = 'sess-em';
// The one cached exchange this machine holds for the source session, and the time of its last message.
const CACHED_AT = '2026-11-09T23:59:00.000Z';
const LOCAL_CWD = '/repo/a';
const NEW_ID = 'sess-fork-1';

// --- harness ---------------------------------------------------------------------------------------

/** One machine's program store: v64's DDL + v66's ensure, plus the ctm_sessions columns this WP names
 *  (the real table carries all of them; the fake mirror only needs the ones a reader touches). */
function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ctm_sessions (
    id TEXT PRIMARY KEY, title TEXT, cwd TEXT, project_path TEXT, provider TEXT,
    origin_instance_id TEXT, continued_from_session_id TEXT DEFAULT '')`);
  return { db, store };
}

/** A machine: its store, its own sessions (the liveness verdict a member handler reads) and its ops. */
function machine(instanceId, sessions = {}) {
  const { db, store } = openStore();
  const registry = new Map();
  const hubBridge = { registerOp: (op, spec) => { registry.set(op, spec); } };
  registerProgramOps(hubBridge, {
    handlers: createProgramPeerHandlers({
      db,
      mutate: store.mutate,
      getSession: (id) => sessions[String(id)] || null,
      now: () => AT_MS,
    }),
  });
  return { instanceId, db, store, registry, sessions };
}

/** The `hubBridgeBox.call` seam: an op addressed to `machine` runs in-process. A machine with no entry
 *  is one with no link — `hub_unreachable`, which lib/program/peer-transport.js maps to
 *  `machine_unreachable`. */
function boxLane(targets, { error = null } = {}) {
  const frames = [];
  const box = {
    call: async ({ machine: target, callerSessionId, op, args }) => {
      frames.push({ machine: target, callerSessionId, op, args });
      if (error) return { ok: false, error };
      const peer = targets.get(String(target || ''));
      if (!peer) return { ok: false, error: { code: 'hub_unreachable', message: 'no link to that machine' } };
      const spec = peer.registry.get(op);
      if (!spec) return { ok: false, error: { code: 'op_unknown', message: `unknown op ${op}` } };
      try {
        return { ok: true, result: await spec.run(args, { machineInstanceId: INST_A, callerSessionId, op, tier: spec.tier }) };
      } catch (thrown) {
        return { ok: false, error: { code: (thrown && thrown.code) || 'op_failed', message: String((thrown && thrown.message) || thrown) } };
      }
    },
  };
  return { frames, box };
}

/**
 * Machine A (the EM's home) with the readers injected: `plan` is the cached conversation this
 * machine holds (null = the store has nothing), `paths` the local directories that exist, and
 * `onFork` records what the fork writer was asked for.
 */
function machineA({ transport, plan = { messages: [{ role: 'user', text: 'do the thing' }, { role: 'assistant', text: 'ok' }], coverage: { lastIncludedAt: CACHED_AT } }, paths = [LOCAL_CWD], mapped = LOCAL_CWD, forkId = NEW_ID } = {}) {
  const a = machine(INST_A, {});
  const deps = {
    db: a.db,
    mutate: a.store.mutate,
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date(AT),
    sessionExists: (id) => sessionExistsIn(a.db, id),
    selfInstanceId: INST_A,
    getMirrorSessionMachine: (id) => (String(id) === TL ? { machineInstanceId: INST_B, machineName: MACHINE_B, source: 'hello' } : null),
    mirrorRowFor: (machineId, id) => (String(machineId) === INST_B && String(id) === TL ? { status: 'live' } : null),
    directLinkFor: () => false,
    machineInPool: () => true,
    sendToMachine: transport,
    // The readers: the cache read, the local path, and the fork writer.
    buildResumeContext: async () => plan,
    pathExists: (candidate) => paths.includes(String(candidate)),
    localPathForCwd: () => mapped,
    forkSession: async (input) => {
      a.forks.push(input);
      a.db.prepare('INSERT OR REPLACE INTO ctm_sessions (id, cwd, continued_from_session_id) VALUES (?, ?, ?)')
        .run(forkId, input.cwd, '');
      return { ctmSessionId: forkId, agentSessionId: 'agent-fork-1', provider: 'claude', cwd: input.cwd };
    },
  };
  a.deps = deps;
  a.forks = [];
  return a;
}

async function startProgramOnA(a, title = 'prog-pool') {
  const started = await startProgram({ callerSessionId: EM, title }, a.deps);
  return started.program_id;
}

function adoptOnA(a, programId, extra = {}) {
  return adoptSession({
    callerSessionId: EM,
    program_id: programId,
    ctm_session_id: TL,
    lane_slug: 'lane-x',
    lane_class: 'implementation',
    scope_md: 'the scope',
    ...extra,
  }, a.deps);
}

/** A machine whose link to B is down (B asleep) — the case this WP exists for. */
function adoptWithBAsleep(extra = {}, opts = {}) {
  const { box } = boxLane(new Map());
  const a = machineA({ transport: (req) => sendToMachine(req, { hubBridgeBox: box }), ...opts });
  return { a, box, scenario: startProgramOnA(a).then((programId) => ({ programId })) };
}

function laneRows(db) {
  return db.prepare('SELECT * FROM program_lanes ORDER BY rowid ASC').all();
}

function eventsOf(db, kind) {
  return db.prepare('SELECT * FROM program_events WHERE kind = ? ORDER BY id ASC').all(kind);
}

// --- The refusal carries the offer ------------------------------------------------------------

test('B is asleep and the source has a cached conversation here — the refusal carries continue_locally_available:{ok:true}', async () => {
  const { box } = boxLane(new Map());
  const a = machineA({ transport: (req) => sendToMachine(req, { hubBridgeBox: box }) });
  const programId = await startProgramOnA(a);

  await assert.rejects(
    () => adoptOnA(a, programId),
    (error) => {
      assert.equal(error.code, 'machine_unreachable');
      assert.equal(error.machine, INST_B);
      const offer = error.continue_locally_available;
      assert.equal(offer.ok, true);
      assert.equal(offer.cwd, LOCAL_CWD);
      // The last cached message TIME rides the offer — it is printed, never read as freshness.
      assert.equal(offer.lastMessageAt, CACHED_AT);
      assert.match(String(offer.reason), /cached conversation/i);
      return true;
    },
  );

  // The offer is an OFFER: the source session is untouched — no membership, no live lane of its own.
  assert.equal(getMember(a.db, TL), null);
  assert.equal(laneRows(a.db).filter((row) => row.ctm_session_id === TL && row.join_state !== 'join_failed').length, 0);
  assert.equal(a.forks.length, 0, 'nothing is forked without the owner\'s choice');
});

test('the EM\'s HTTP door answers 503 with the same offer flat on the body', async () => {
  const { box } = boxLane(new Map());
  const a = machineA({ transport: (req) => sendToMachine(req, { hubBridgeBox: box }) });
  const programId = await startProgramOnA(a);

  const res = responseRecorder();
  await withRuntimeToken('tok-7a', () => programsApi
    .configure({ dbModule: dbModuleFor(a), peerDeps: a.deps })
    ._handlers()
    .handlePostAdopt(jsonReq({ ctm_session_id: TL, lane_slug: 'lane-x', lane_class: 'implementation' }, { bearer: 'tok-7a', sessionId: EM }), res, programId));

  assert.equal(res.status, 503);
  const body = JSON.parse(res.body);
  assert.equal(body.code, 'machine_unreachable');
  assert.equal(body.continue_locally_available.ok, true);
  assert.equal(body.continue_locally_available.cwd, LOCAL_CWD);
});

// --- continue_locally:true forks and adopts locally --------------------------------------------

test('continue_locally:true — a NEW local session from the cache, continued_from = source, adopted locally, brief carries the "NOT here" block', async () => {
  const { box } = boxLane(new Map());
  const a = machineA({ transport: (req) => sendToMachine(req, { hubBridgeBox: box }) });
  const programId = await startProgramOnA(a);

  const continued = await adoptOnA(a, programId, { continue_locally: true });

  // The fork was asked for the SOURCE's cached conversation, into the local path.
  assert.equal(a.forks.length, 1);
  assert.equal(a.forks[0].sourceCtmSessionId, TL);
  assert.equal(a.forks[0].cwd, LOCAL_CWD);
  assert.equal(a.forks[0].lastMessageAt, CACHED_AT);

  // The new session is a different session, and the link back to the source is recorded on ITS row.
  assert.notEqual(continued.ctm_session_id, TL);
  assert.equal(continued.ctm_session_id, NEW_ID);
  assert.equal(continued.continued_from, TL);
  const row = a.db.prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(NEW_ID);
  assert.equal(row.continued_from_session_id, TL);

  // Adopted LOCALLY: one lane naming the new session, one membership, and the source gains neither.
  const lanes = laneRows(a.db);
  assert.equal(lanes.length, 2, 'the compensated remote lane plus the new local one');
  const localLane = lanes.find((lane) => lane.ctm_session_id === NEW_ID);
  assert.ok(localLane, 'the forked session has its own lane');
  assert.equal(localLane.join_state, 'active');
  // The source lane's name is still on the board (its row keeps the slug), so the continuation says
  // which lane it continues rather than silently reusing the name.
  assert.equal(localLane.slug, 'lane-x-here');
  const member = getMember(a.db, NEW_ID);
  assert.equal(member.role, 'tl');
  assert.equal(member.ticketId, localLane.ticket_id);
  assert.equal(getMember(a.db, TL), null, 'the source is never a member');

  // Its first prompt is the ordinary lane brief PLUS the block that says what did not come across.
  const briefs = eventsOf(a.db, 'lane.message').filter((event) => event.target_ctm_session_id === NEW_ID);
  assert.equal(briefs.length, 1);
  const text = JSON.parse(briefs[0].payload_json).text;
  assert.ok(text.includes(`Lane: lane-x-here (${localLane.ticket_id})`), 'the brief is the one renderer');
  assert.ok(text.includes('## Not here'));
  assert.ok(text.includes(TL), 'the source session is named');
  assert.ok(text.includes(MACHINE_B), 'the machine it lives on is named');
  assert.ok(text.includes(CACHED_AT), 'the last cached message time is printed');
  assert.ok(text.includes('uncommitted changes and worktree are NOT'));

  // The block itself never claims the cache is current — it says where the conversation came from.
  const block = notHereBlock({ sourceId: TL, machineName: MACHINE_B, lastMessageAt: CACHED_AT });
  assert.ok(block.includes('(offline)'));
  assert.ok(!/up to date|current|fresh/i.test(block));
});

test('an unrecorded cache time is said plainly, never guessed', () => {
  const block = notHereBlock({ sourceId: TL, machineName: MACHINE_B, lastMessageAt: '' });
  assert.ok(block.includes('an unrecorded time'));
});

// --- Exactly one notice, no claim on the lane --------------------------------------------------

test('exactly one notice is queued for the source, and it holds no claim on the lane', async () => {
  const { box } = boxLane(new Map());
  const a = machineA({ transport: (req) => sendToMachine(req, { hubBridgeBox: box }) });
  const programId = await startProgramOnA(a);

  const continued = await adoptOnA(a, programId, { continue_locally: true });
  const notices = eventsOf(a.db, 'program.notice');
  assert.equal(notices.length, 1, 'exactly one notice');
  assert.equal(notices[0].target_ctm_session_id, TL);
  assert.equal(notices[0].state, 'pending', 'it waits for B to answer');
  const payload = JSON.parse(notices[0].payload_json);
  assert.equal(payload.machineInstanceId, INST_B, 'the row names its own destination');
  assert.ok(payload.text.includes(NEW_ID), 'the notice names the session it was continued as');
  assert.ok(payload.text.includes('not a lane here'));

  // A second continuation of the SAME source does not queue a second notice.
  const again = await adoptSession({
    callerSessionId: EM, program_id: programId, ctm_session_id: TL, lane_slug: 'lane-y',
    lane_class: 'implementation', scope_md: 'the scope', continue_locally: true,
  }, { ...a.deps, forkSession: async (input) => {
    a.forks.push(input);
    a.db.prepare('INSERT OR REPLACE INTO ctm_sessions (id, cwd, continued_from_session_id) VALUES (?, ?, ?)')
      .run('sess-fork-2', input.cwd, '');
    return { ctmSessionId: 'sess-fork-2', agentSessionId: 'agent-fork-2', provider: 'claude', cwd: input.cwd };
  } });
  assert.equal(again.ctm_session_id, 'sess-fork-2');
  assert.equal(eventsOf(a.db, 'program.notice').length, 1, 'still exactly one notice for that source');

  // No claim on the lane: the source is not a member here, and the only lane naming it is the
  // compensated remote one — never an active lane it could be woken for.
  assert.equal(getMember(a.db, TL), null);
  assert.equal(getMember(a.db, continued.ctm_session_id).role, 'tl');
  assert.equal(
    laneRows(a.db).filter((lane) => lane.ctm_session_id === TL && lane.join_state !== 'join_failed').length,
    0,
    'no live lane names the source session',
  );
});

test('B returns — the source session receives the notice ONCE and a duplicate delivery is not applied twice', async () => {
  // Two machines and the real transport: the home's drain sends `program.notice`, B queues it for its
  // own session as a `program.relay`, and B's drain types it in. The inbox is what makes it once.
  const home = machine(INST_A, {});
  const boxB = machine(INST_B, { [TL]: { id: TL, status: 'active' } });
  const { box, frames } = boxLane(new Map([[INST_B, boxB]]));
  const transport = (req) => sendToMachine(req, { hubBridgeBox: box });

  home.store.mutate('programCreate', { id: 'prg-1', title: 'prog-pool', emCtmSessionId: EM, createdAt: AT });
  const enqueued = home.store.mutate('programEventEnqueue', {
    programId: 'prg-1',
    targetCtmSessionId: TL,
    kind: 'program.notice',
    payloadJson: JSON.stringify({ text: `continued as ${NEW_ID}`, machineInstanceId: INST_B }),
    nextRetryAtMs: AT_MS,
    createdAtMs: AT_MS,
  });

  const homeRouter = createEventRouter({
    store: home.store.mutate,
    db: () => home.db,
    ...createPoolWiring({
      db: () => home.db,
      poolEnabled: () => programPoolEnabled(),
      isLocalAlive: () => false,
      isLocalIdle: () => false,
      localSubmit: () => ({ ok: false, error: 'no_submit' }),
      sendToMachine: transport,
      selfInstanceId: () => INST_A,
    }),
    now: () => AT_MS,
  });

  const drained = await homeRouter.drainOnce({ owner: 'test-home' });
  assert.equal(drained.delivered, 1, 'the notice was delivered, not settled gone');
  assert.equal(drained.gone, 0, 'a session this machine never had is not "gone"');
  const notices = frames.filter((frame) => frame.op === 'program.notice');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].machine, INST_B);
  assert.equal(notices[0].args.target, TL);
  assert.equal(notices[0].args.text, `continued as ${NEW_ID}`);
  assert.equal(notices[0].args.delivery_id, `${INST_A}:notice:${enqueued.id}`);
  assert.equal(home.db.prepare('SELECT state FROM program_events WHERE id = ?').get(enqueued.id).state, 'delivered');

  // B has it queued for the source session — and exactly one row, whatever the home resends.
  const relayed = boxB.db.prepare("SELECT * FROM program_events WHERE kind = 'program.relay'").all();
  assert.equal(relayed.length, 1);
  assert.equal(relayed[0].target_ctm_session_id, TL);
  assert.equal(JSON.parse(relayed[0].payload_json).text, `continued as ${NEW_ID}`);
  // The same delivery id is answered from its STORED result — the receiver does not apply it twice,
  // and the home sees the same `queued:true` either way.
  const again = await boxB.registry.get('program.notice').run(
    notices[0].args,
    { machineInstanceId: INST_A, callerSessionId: EM, op: 'program.notice', tier: 'none' },
  );
  assert.deepEqual(again, { queued: true });
  assert.equal(boxB.db.prepare("SELECT COUNT(*) AS n FROM program_events WHERE kind = 'program.relay'").get().n, 1);

  // …and the source session is handed the line once, through B's own drain.
  const submits = [];
  const memberRouter = createEventRouter({
    store: boxB.store.mutate,
    db: () => boxB.db,
    ...createPoolWiring({
      db: () => boxB.db,
      poolEnabled: () => programPoolEnabled(),
      isLocalAlive: () => true,
      isLocalIdle: () => true,
      localSubmit: (req) => { submits.push(req); return { ok: true }; },
      sendToMachine: transport,
      selfInstanceId: () => INST_B,
    }),
    now: () => AT_MS,
  });
  const memberDrain = await memberRouter.drainOnce({ owner: 'test-member' });
  assert.equal(memberDrain.delivered, 1);
  assert.equal(submits.length, 1);
  assert.equal(submits[0].sessionId, TL);
  assert.equal(submits[0].text, `continued as ${NEW_ID}`);
});

// --- The two typed refusals ------------------------------------------------------------------

test('no cached conversation — 409 continue_source_empty, and nothing is created', async () => {
  const { box } = boxLane(new Map());
  const a = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    plan: { messages: [{ role: 'assistant', text: 'nothing the user ever said' }] },
  });
  const programId = await startProgramOnA(a);

  // The refusal itself carries the typed code…
  await assert.rejects(
    () => adoptOnA(a, programId),
    (error) => {
      assert.equal(error.continue_locally_available.ok, false);
      assert.equal(error.continue_locally_available.code, 'continue_source_empty');
      assert.equal(typeof error.continue_locally_available.reason, 'string');
      return true;
    },
  );
  // …and asking anyway is refused with it, before any row exists.
  await assert.rejects(
    () => adoptOnA(a, programId, { continue_locally: true, lane_slug: 'lane-x2' }),
    (error) => {
      assert.equal(error.code, 'continue_source_empty');
      return true;
    },
  );
  assert.equal(a.forks.length, 0);
  assert.equal(eventsOf(a.db, 'program.notice').length, 0);
  assert.equal(getMember(a.db, NEW_ID), null);

  const res = responseRecorder();
  await withRuntimeToken('tok-7d', () => programsApi
    .configure({ dbModule: dbModuleFor(a), peerDeps: a.deps })
    ._handlers()
    .handlePostAdopt(jsonReq({ ctm_session_id: TL, lane_slug: 'lane-x3', lane_class: 'implementation', continue_locally: true }, { bearer: 'tok-7d', sessionId: EM }), res, programId));
  assert.equal(res.status, 409);
  assert.equal(JSON.parse(res.body).code, 'continue_source_empty');
});

test('no local path — 409 continue_cwd_unavailable, and nothing is created', async () => {
  const { box } = boxLane(new Map());
  const a = machineA({
    transport: (req) => sendToMachine(req, { hubBridgeBox: box }),
    mapped: '/repo/only-on-b',
    paths: [],
  });
  const programId = await startProgramOnA(a);

  await assert.rejects(
    () => adoptOnA(a, programId),
    (error) => {
      assert.equal(error.continue_locally_available.ok, false);
      assert.equal(error.continue_locally_available.code, 'continue_cwd_unavailable');
      return true;
    },
  );
  await assert.rejects(
    () => adoptOnA(a, programId, { continue_locally: true, lane_slug: 'lane-x2' }),
    (error) => {
      assert.equal(error.code, 'continue_cwd_unavailable');
      return true;
    },
  );
  assert.equal(a.forks.length, 0);

  const res = responseRecorder();
  await withRuntimeToken('tok-7d-cwd', () => programsApi
    .configure({ dbModule: dbModuleFor(a), peerDeps: a.deps })
    ._handlers()
    .handlePostAdopt(jsonReq({ ctm_session_id: TL, lane_slug: 'lane-x3', lane_class: 'implementation', continue_locally: true }, { bearer: 'tok-7d-cwd', sessionId: EM }), res, programId));
  assert.equal(res.status, 409);
  assert.equal(JSON.parse(res.body).code, 'continue_cwd_unavailable');
});

test('a machine with no cache reader reports nothing measured — never a fabricated offer', async () => {
  const { box } = boxLane(new Map());
  const a = machineA({ transport: (req) => sendToMachine(req, { hubBridgeBox: box }) });
  const deps = { ...a.deps };
  delete deps.buildResumeContext;
  assert.equal(await canContinueLocally(TL, deps), false);
});

// The production bundle this subtlety hides in. Every reader
// `lib/api/programs/parts/02-handle-post.js#programOpsDeps()` hands the ops dispatcher is reached
// LAZILY, inside an arrow — so a wrong require path there is invisible to every test above (they inject
// their own deps) and the only symptom in production is "nothing was measured": `canContinueLocally`
// swallows the failure and answers `false`, so the owner is never even offered the choice.
// The first thing a wrong path does is throw MODULE_NOT_FOUND, so call each reader with the least input
// it accepts and insist the failure is something else.
test('wiring: the production program-ops deps resolve the readers they name', async () => {
  const { programOpsDeps } = require('../lib/api/programs/parts/02-handle-post');
  const deps = programOpsDeps();
  assert.equal(typeof deps.buildResumeContext, 'function', 'the refusal has no other cache reader');
  assert.equal(typeof deps.forkSession, 'function', 'the fork has no other writer');
  assert.equal(typeof deps.localPathForCwd, 'function', 'the fork cwd has no other resolver');
  // getDbPath comes from the configured db module: a process without one has no store to read, which is
  // the documented "unmeasured" answer — present-or-undefined, never a broken link.
  assert.ok(['function', 'undefined'].includes(typeof deps.getDbPath));
  const failed = async (fn) => { try { await fn(); return ''; } catch (error) { return String((error && error.message) || error); } };
  const messages = await Promise.all([
    failed(() => deps.buildResumeContext({})),
    failed(() => deps.forkSession({})),
    failed(() => deps.localPathForCwd({ cwd: '/tmp', originInstanceId: '' })),
  ]);
  for (const message of messages) {
    assert.ok(!/Cannot find module/.test(message), `the reader must resolve — got: ${message}`);
  }
  // The calls above can be satisfied by a peer bundle another test configured; the source is the ground
  // truth. Every relative require literal inside programOpsDeps() must resolve from the part's own
  // directory (the create-memda closure guard refuses the payload otherwise).
  const fs = require('node:fs');
  const path = require('node:path');
  const partFile = require.resolve('../lib/api/programs/parts/02-handle-post');
  const source = fs.readFileSync(partFile, 'utf8');
  const start = source.indexOf('function programOpsDeps(');
  assert.ok(start >= 0, 'programOpsDeps() is defined in the part');
  const body = source.slice(start, source.indexOf('\n}\n', start));
  const literals = [...body.matchAll(/require\('(\.{1,2}\/[^']+)'\)/g)].map((match) => match[1]);
  assert.ok(literals.length >= 3, `programOpsDeps() names its lazy readers (found ${literals.length})`);
  for (const literal of literals) {
    const target = path.join(path.dirname(partFile), literal);
    const found = [target, `${target}.js`, path.join(target, 'index.js')].some((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
    assert.ok(found, `require('${literal}') must resolve from lib/api/programs/parts/`);
  }
});

// --- the two shared shapes the doors above need -------------------------------------------------------

/** The program tables behind a db-module double, exactly as db.js binds them (one owner mutation). */
function dbModuleFor(a) {
  return {
    dbFor: () => a.db,
    getDomainDb: () => a.db,
    programStoreMutate: (op, args) => a.store.mutate(op, args),
    getSetting: (_key, def) => def,
    flushWal: () => {},
  };
}

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, sessionId = null } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}
