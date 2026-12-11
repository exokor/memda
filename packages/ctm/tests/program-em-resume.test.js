'use strict';

// @test-inputs: ../lib/program/program-ops.js ../lib/program/lane-close.js ../lib/program/store-read.js ../lib/storage/program-store.js ../server/parts/34-api-resume.js ../server/init/14.js ../lib/api/programs/init/01.js ../lib/api/programs/parts/02-handle-post.js ../lib/api/programs/parts/05-em-resume.js ../lib/auth-rules/init/02.js ../lib/remote-machine-proxy.js

// The program-scoped "resume the EM" door — `POST /api/programs/:id/em/resume`, the
// OWNER's door from the program head (no EM tool, no bearer).
//
//   Unknown / ended / membership-less programs are refused without touching the
//                     runtime; a live (or parked, or deferred) EM is a 200 no-op
//   An ABSENT EM is relaunched under its OWN id -> 201
//   resumeEmRuntime's identity discipline: keepId, argv passed straight through (no
//                     lane argv), id-moved and not-live failures
//   Single flight: one runtime call for two concurrent clicks, the second 409
//                     em_resume_in_progress; a settled (or thrown) call releases the program
//   The route row is wrapped in machineRouted('POST /api/programs/:id/em/resume', local)
//                     and its local callback closes over the matched program id
//   The auth row is the cleanup-close twin (admin, mutation, remote step-up,
//                     peerControl, reach 'drive')
//
// Tier: unit. Real lib/storage/program-store.js over an in-memory better-sqlite3 handle (the setup
// tests/program-ops-lane-close.test.js uses) with program rows written through the real store writers;
// laneLiveness / resumeEmRuntime / resolveLaunch / createSession / isLive injected, so there is no
// PTY, no port and no child process. Fixtures use invented ids only (prg-1, sess-em, sess-lane, box-a).
//
// (The brief also suggested tests/helpers/temp-db.js; that helper is reached through a computed
// `require(path.join(...))`, which the repo's dynamic-require lint counts as an undeclared dynamic site
// in a file with no baseline — `node ../../tools/dynamic-require-lint.js` fails on exactly that. The
// sibling suites for these same ops build the same store over `new Database(':memory:')`, so this file
// copies that setup instead: same real store, same real writers, no dynamic require.)

const assert = require('node:assert/strict');
const test = require('node:test');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram, endProgram, emResume } = require('../lib/program/program-ops');
const { getProgram } = require('../lib/program/store-read');
const apiResume = require('../server/parts/34-api-resume');
const { opsRefusalStatus } = require('../lib/api/programs/parts/02-handle-post');
const { EM_RESUME_REFUSAL_STATUS } = require('../lib/api/programs/parts/05-em-resume');
const { isMachineRouted, PROXIED_ROUTES } = require('../lib/remote-machine-proxy');
const { getHttpAuthRule } = require('../lib/auth-rules');

const EM_ID = 'sess-em';
const LANE_ID = 'sess-lane';

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS.splice(0)) db.close();
});

/** An in-memory core handle plus the REAL program store — `ensureOnce` is the bare-handle form of the
 * boot migration, exactly as tests/program-ops-lane-close.test.js does it. */
function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store };
}

/**
 * A program started through the REAL store writers, plus the injected deps the door reads. `states` is
 * the session map the injected `laneLiveness` reads, so a test can assert the relaunch changed the
 * world (not just a response field).
 */
async function world() {
  const { db, store } = openStore();
  const states = new Map();
  const calls = { resume: [] };
  const deps = {
    db,
    mutate: store.mutate,
    // program_start reads the staffing defaults; none are set here, so every role/harness is "unset".
    staffingDeps: { getSetting: () => null, listModelOptions: () => [] },
    now: () => new Date('2026-11-17T12:00:00.000Z'),
    laneLiveness: (id) => ({ state: states.get(id) || 'live', parked_at: null, park_reason: null }),
    // The relaunch, faked at the seam server/init/14.js wires the real one: the SAME id comes back.
    resumeEmRuntime: async (input) => {
      calls.resume.push(input);
      states.set(input.ctmSessionId, 'live');
      return { ok: true, id: input.ctmSessionId };
    },
  };
  const started = await startProgram({ callerSessionId: EM_ID, title: 'prog-em-resume' }, deps);
  return { db, store, deps, calls, states, programId: started.program_id };
}

/** A refusal is a typed ProgramError whose code maps to an HTTP status. */
async function refuses(promise, code, status) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.name, 'ProgramError');
    assert.equal(error.code, code);
    return true;
  });
  // The door's OWN map (parts/05-em-resume.js#EM_RESUME_REFUSAL_STATUS) answers its four codes;
  // every other code — program_not_found — is whatever the shared ops mapper already gives it.
  const mapped = EM_RESUME_REFUSAL_STATUS[code] || opsRefusalStatus(code);
  assert.equal(mapped, status, `${code} answers ${status}`);
}

// --- The refusals and the live no-op --------------------------------------------

test('an unknown program is refused program_not_found/404 and nothing is launched', async () => {
  const w = await world();
  await refuses(emResume({ programId: 'prg-unknown' }, w.deps), 'program_not_found', 404);
  assert.deepEqual(w.calls.resume, [], 'the runtime is not reached');
});

test('an ENDED program is refused program_ended/409 and nothing is launched', async () => {
  const w = await world();
  await endProgram({ callerSessionId: EM_ID, outcome: 'completed', reason: 'delivered' }, w.deps);
  assert.equal(getProgram(w.db, w.programId).state, 'ended', 'the program really ended');

  await refuses(emResume({ programId: w.programId }, w.deps), 'program_ended', 409);
  assert.deepEqual(w.calls.resume, [], 'a program the owner ended is never relaunched from this door');
});

test('a missing EM membership row is refused em_membership_missing/409 — never repaired', async () => {
  const w = await world();
  w.store.mutate('programMemberDelete', { ctmSessionId: EM_ID });

  await refuses(emResume({ programId: w.programId }, w.deps), 'em_membership_missing', 409);
  assert.deepEqual(w.calls.resume, [], 'the runtime is not reached');
  assert.equal(
    w.db.prepare('SELECT COUNT(*) AS n FROM program_members WHERE ctm_session_id = ?').get(EM_ID).n,
    0,
    'the door repairs nothing — the row is still missing',
  );
});

test('an unwired relauncher is refused em_resume_unwired/503', async () => {
  const w = await world();
  w.states.set(EM_ID, 'absent');
  await refuses(
    emResume({ programId: w.programId }, { ...w.deps, resumeEmRuntime: undefined }),
    'em_resume_unwired',
    503,
  );
  assert.deepEqual(w.calls.resume, []);
});

test('a live EM is a 200 no-op answered {ok, id, already:"live"}', async () => {
  const w = await world();
  w.states.set(EM_ID, 'live');

  const out = await emResume({ programId: w.programId }, w.deps);

  assert.equal(out.status, 200);
  assert.deepEqual(out.body, { ok: true, id: EM_ID, already: 'live' });
  assert.deepEqual(w.calls.resume, [], 'a live EM is not relaunched');
});

test('a PARKED or DEFERRED EM is the same no-op — only `absent` is a relaunch', async () => {
  for (const state of ['parked', 'deferred']) {
    const w = await world();
    w.states.set(EM_ID, state);
    const out = await emResume({ programId: w.programId }, w.deps);
    assert.equal(out.status, 200, `${state}: nothing to launch`);
    assert.equal(out.body.already, 'live');
    assert.deepEqual(w.calls.resume, [], `${state}: the parker's placeholder is not launched over`);
  }
});

// --- The relaunch ----------------------------------------------------------------------

test('an ABSENT EM is relaunched once with its own id and answered 201', async () => {
  const w = await world();
  // A lane beside it, so "the program" is more than the EM's own row.
  w.store.mutate('programMemberUpsert', { ctmSessionId: LANE_ID, programId: w.programId, role: 'tl', ticketId: 'tkt-1' });
  w.states.set(EM_ID, 'absent');

  const out = await emResume({ programId: w.programId }, w.deps);

  assert.equal(out.status, 201);
  assert.deepEqual(out.body, { ok: true, id: EM_ID });
  assert.deepEqual(w.calls.resume, [{ ctmSessionId: EM_ID }], 'one call, the EM id, nothing else');
  assert.equal(w.states.get(EM_ID), 'live', 'the EM is back');
  // The door writes no program rows of its own — the EM's membership is the only row it reads.
  assert.equal(
    w.db.prepare('SELECT role FROM program_members WHERE ctm_session_id = ?').get(LANE_ID).role,
    'tl',
    'the lane beside the EM is left alone',
  );
});

test('the runtime\'s own refusal passes through with its status and body', async () => {
  const w = await world();
  w.states.set(EM_ID, 'absent');
  const deps = {
    ...w.deps,
    resumeEmRuntime: async () => ({ ok: false, status: 422, code: 'resume_launch_failed', error: 'no transcript' }),
  };

  const out = await emResume({ programId: w.programId }, deps);

  assert.equal(out.status, 422);
  assert.deepEqual(out.body, { ok: false, code: 'resume_launch_failed', error: 'no transcript' });
});

// --- The runtime's identity discipline -------------------------------------------------

/** Everything `resumeEmRuntime` touches, recorded. */
function runtimeDeps({ launch, landed = true, isLive } = {}) {
  const calls = { create: [] };
  const defaults = {
    id: EM_ID, cmd: 'claude', args: ['--resume', 'agent-1'], cwd: '/repo/one', title: 'example-program',
  };
  return {
    calls,
    deps: {
      resolveLaunch: (payload, options) => {
        calls.resolve = { payload, options };
        return launch === undefined ? { ok: true, ...defaults } : launch;
      },
      createSession: async (ws, msg) => { calls.create.push([ws, msg]); },
      isLive: typeof isLive === 'function' ? isLive : () => landed,
    },
  };
}

test('keepId is requested, and the create carries the resolver\'s argv verbatim', async () => {
  const { deps, calls } = runtimeDeps({});
  const out = await apiResume.resumeEmRuntime({ ctmSessionId: EM_ID }, deps);

  assert.deepEqual(out, { ok: true, id: EM_ID });
  assert.deepEqual(calls.resolve.payload, { session_id: EM_ID }, 'the session id is the only input');
  assert.deepEqual(calls.resolve.options, { keepId: true }, 'the CTM id never moves');
  assert.equal(calls.create.length, 1, 'exactly one launch');
  const [ws, msg] = calls.create[0];
  assert.equal(ws, null, 'the owner door has no websocket');
  assert.deepEqual(msg, {
    id: EM_ID,
    cmd: 'claude',
    // The resolver's own args, one for one — no buildLaneArgv placement, no lane marker.
    args: ['--resume', 'agent-1'],
    cwd: '/repo/one',
    title: 'example-program',
    label: 'example-program',
    _skipProjectConfig: true,
  });
});

test('a launch that cannot be resolved is refused with the resolver\'s own status', async () => {
  const { deps, calls } = runtimeDeps({ launch: { ok: false, status: 404, error: 'Session not found' } });
  const out = await apiResume.resumeEmRuntime({ ctmSessionId: EM_ID }, deps);

  assert.deepEqual(out, { ok: false, status: 404, code: 'resume_launch_failed', error: 'Session not found' });
  assert.deepEqual(calls.create, [], 'nothing is created when the transcript is not resolvable');
});

test('an id that MOVED is refused resume_id_moved/500 rather than launched', async () => {
  const { deps, calls } = runtimeDeps({
    launch: { ok: true, id: 'sess-other', cmd: 'claude', args: [], cwd: '/repo', title: 't' },
  });
  const out = await apiResume.resumeEmRuntime({ ctmSessionId: EM_ID }, deps);

  assert.equal(out.status, 500);
  assert.equal(out.code, 'resume_id_moved');
  assert.deepEqual(calls.create, [], 'a moved id would leave the head EM-less — it is never created');
});

test('a create that does not leave the session live is resume_launch_failed/500', async () => {
  const { deps } = runtimeDeps({ landed: false });
  const out = await apiResume.resumeEmRuntime({ ctmSessionId: EM_ID }, deps);

  assert.equal(out.status, 500);
  assert.equal(out.code, 'resume_launch_failed');
  assert.match(out.error, /did not start/);
});

test('no session id at all is a 400, never a launch', async () => {
  const { deps, calls } = runtimeDeps({});
  const out = await apiResume.resumeEmRuntime({}, deps);
  assert.equal(out.status, 400);
  assert.equal(out.code, 'resume_launch_failed');
  assert.deepEqual(calls.create, []);
});

// --- Single flight --------------------------------------------------------------------

/** A promise the test settles by hand. */
function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

test('two concurrent clicks spend ONE launch; the second is 409 em_resume_in_progress', async () => {
  const w = await world();
  w.states.set(EM_ID, 'absent');
  const gate = deferred();
  let launches = 0;
  const deps = {
    ...w.deps,
    resumeEmRuntime: async (input) => {
      launches += 1;
      await gate.promise;
      w.states.set(input.ctmSessionId, 'live');
      return { ok: true, id: input.ctmSessionId };
    },
  };

  const first = emResume({ programId: w.programId }, deps);
  const second = emResume({ programId: w.programId }, deps);
  await refuses(second, 'em_resume_in_progress', 409);

  gate.resolve();
  const out = await first;
  assert.equal(out.status, 201);
  assert.equal(launches, 1, 'exactly one runtime call for the program');
});

test('a settled call releases the program — the next click is accepted', async () => {
  const w = await world();
  w.states.set(EM_ID, 'absent');

  assert.equal((await emResume({ programId: w.programId }, w.deps)).status, 201);
  w.states.set(EM_ID, 'absent'); // put the world back, so the second call really relaunches
  assert.equal((await emResume({ programId: w.programId }, w.deps)).status, 201);
  assert.equal(w.calls.resume.length, 2, 'the second click is not refused');
});

test('a THROWING runtime releases the program (the finally, not the happy path)', async () => {
  const w = await world();
  w.states.set(EM_ID, 'absent');
  let attempts = 0;
  const deps = {
    ...w.deps,
    resumeEmRuntime: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('provider CLI blew up');
      return { ok: true, id: EM_ID };
    },
  };

  await assert.rejects(emResume({ programId: w.programId }, deps), /provider CLI blew up/);

  // The Set must be clean again: a second call reaches the runtime instead of 409-ing.
  const out = await emResume({ programId: w.programId }, deps);
  assert.equal(out.status, 201);
  assert.equal(attempts, 2, 'the in-flight entry was deleted by the finally');
});

// --- The route row and its auth row -------------------------------------------------

/** A response recorder, as tests/program-ops-lane-close.test.js uses for the HTTP doors. */
function responseRecorder() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; },
    end(body) { this.body = String(body || ''); },
  };
}

test('the EM-resume row wraps its handler in machineRouted(route, local) with the matched id', () => {
  // `lib/api/programs/init/01.js` destructures `machineRouted` at load, so the stub must be in place
  // BEFORE the route table is loaded. The unit tier bundles files into one process, and a file earlier
  // in the bundle may already have loaded the table with the REAL machineRouted -- then the stub is never
  // called and the recorded local callback stays null. In that case only, the table's split-owned modules are taken out
  // of the require cache for the stubbed load and the exact previous entries are put back in `finally`,
  // so the rest of this file and every later file in the bundle keep the table (and the one
  // programs/state instance parts/05-em-resume.js is bound to) they had. In a fresh process nothing is
  // cached and the load is unchanged. Every require/resolve is a literal (the dynamic-require lint counts
  // a computed specifier).
  const proxy = require('../lib/remote-machine-proxy');
  const emResumePart = require('../lib/api/programs/parts/05-em-resume');
  const realMachineRouted = proxy.machineRouted;
  const realHandler = emResumePart.handlePostEmResume;
  const tableModules = [
    require.resolve('../lib/api/programs'), require.resolve('../lib/api/programs/state'),
    require.resolve('../lib/api/programs/parts/01-super-agent'), require.resolve('../lib/api/programs/parts/02-handle-post'),
    require.resolve('../lib/api/programs/parts/03-register'), require.resolve('../lib/api/programs/init/01'),
  ];
  const cachedBefore = require.cache[tableModules[0]] ? tableModules.map((file) => [file, require.cache[file]]) : null;
  const seen = { routes: [], wrapped: 0, local: null, handled: [] };
  let row = null;
  try {
    proxy.machineRouted = (route, local) => {
      seen.routes.push(route);
      seen.local = local;
      return () => { seen.wrapped += 1; };
    };
    emResumePart.handlePostEmResume = async (req, res, programId) => { seen.handled.push(programId); };

    if (cachedBefore) for (const file of tableModules) delete require.cache[file];
    const table = require('../lib/api/programs').OPS_ROUTES;
    row = table.find((entry) => entry.method === 'POST' && entry.regex
      && entry.regex.test('/api/programs/prg-1/em/resume'));
    assert.ok(row, 'the row is registered in OPS_ROUTES');
    // The router calls the row handler with the regex's capture groups as `params`.
    row.handler(
      { method: 'POST', url: '/api/programs/prg-1/em/resume?machine=box-a', headers: {} },
      responseRecorder(),
      new URL('http://localhost/api/programs/prg-1/em/resume?machine=box-a'),
      { 1: 'prg-1' },
    );
    // ...and the local callback it wrapped closes over the matched program id.
    seen.local({}, responseRecorder());
  } finally {
    proxy.machineRouted = realMachineRouted;
    emResumePart.handlePostEmResume = realHandler;
    if (cachedBefore) {
      for (const [file, entry] of cachedBefore) {
        if (entry) require.cache[file] = entry; else delete require.cache[file];
      }
    }
  }

  assert.deepEqual(seen.routes, ['POST /api/programs/:id/em/resume'],
    'the route key is what a forwarder resolves and what PROXIED_ROUTES must spell');
  assert.equal(seen.wrapped, 1, 'the wrapper machineRouted returned is what the router dispatches');
  assert.deepEqual(seen.handled, ['prg-1'], 'params[1] reaches the handler as the program id');

  // The wrapper's own trigger: `?machine=` is what makes the proxy leg run at all (a local call is the
  // bare handler).
  assert.equal(isMachineRouted({ method: 'POST', url: '/api/programs/prg-1/em/resume?machine=box-a', headers: {} }), true);
  assert.equal(isMachineRouted({ method: 'POST', url: '/api/programs/prg-1/em/resume', headers: {} }), false);

  // The hub must never resolve a box program itself — is this wrapper PLUS the route key being
  // listed in lib/remote-machine-proxy.js#PROXIED_ROUTES, which `machineRouted` consults before it
  // forwards: `maybeProxyMachineRequest` opens with `if (!PROXIED_ROUTES.includes(route)) return false`,
  // and `machineRouted` turns that `false` into a call to the LOCAL handler — so without the entry the
  // hub would answer a box program itself, silently, with no error to notice.
  assert.ok(PROXIED_ROUTES.includes('POST /api/programs/:id/em/resume'),
    'the EM-resume key is in the proxied allow-list, so the forward leg runs instead of the hub local handler');
  assert.ok(PROXIED_ROUTES.includes('POST /api/sessions/cleanup/close'),
    'the owner-driven box write this row is modelled on is proxied — the two keys stand together');
});

test('the auth row is the cleanup-close twin (admin, mutation, remote step-up, peerControl, drive)', () => {
  const rule = getHttpAuthRule('POST', '/api/programs/prg-1/em/resume');

  assert.ok(rule, 'the route has an auth rule');
  assert.equal(rule.kind, 'http');
  assert.equal(rule.exact, false, 'a templated path, so a regex row');
  assert.equal(String(rule.path), String(/^\/api\/programs\/[^/]+\/em\/resume$/));
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, true, 'a mutation');
  assert.equal(rule.stepUp, 'remote');
  assert.equal(rule.peerControl, true, 'the paired-machine bearer may reach it');
  assert.equal(rule.reach, 'drive', 'the reach class the rule declares');
});

// --- The HTTP door itself, not just the op behind it ------------------------------------------------
//
// The op tests above prove the state machine; these prove the DOOR: that the route row's local callback
// reaches it, that a refusal comes back as that status + a machine-readable code, and that the
// body reader is drained on the way in. The setup is the model tests/program-ops-lane-close.test.js
// uses for the sibling lane doors — the REAL programs API configured over this file's store handle.
//
// Two differences from those doors, both the point of the fix: the EM door takes NO runtime bearer and NO
// `X-CTM-Session-Id` (there is no EM tool here — the auth rule's admin/remote tier is the whole
// authorisation), and its liveness comes from `getSession` through parts/04-board-deps.js, so the
// states map below is what decides "already live" vs "relaunch".

/** The programs API configured over this file's store handle. `getSession` is the ONE liveness input
 * `boardLaneLiveness` classifies: an id that is unset, or set to 'absent', reads null → "absent", which
 * is exactly what makes the door relaunch. */
function configureApi(w, overrides = {}) {
  const programsApi = require('../lib/api/programs');
  programsApi.configure({
    dbModule: {
      dbFor: () => w.db,
      getDomainDb: () => w.db,
      programStoreMutate: (op, args) => w.store.mutate(op, args),
      getSetting: (_key, def) => def,
      setSetting: () => {},
      flushWal: () => {},
    },
    getSession: (id) => (w.states.has(id) && w.states.get(id) !== 'absent' ? { id } : null),
    now: w.deps.now,
    resumeEmRuntime: w.deps.resumeEmRuntime,
    ...overrides,
  });
  return programsApi;
}

/** A POST the door's bounded body reader can drain; the program id is the whole request. */
function jsonReq(payload) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload || {}))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  return req;
}

/** The door as the route row's local callback calls it: parts/05-em-resume.js exports it directly
 * (the `_handlers()` seam maps the older doors only), and the row closes over `params['1']` itself. */
function emResumeDoor() {
  return require('../lib/api/programs/parts/05-em-resume').handlePostEmResume;
}

/** The refusal body, decoded. */
function refusalBody(res) {
  const body = JSON.parse(res.body);
  assert.equal(body.ok, false, 'a refusal is never an ok:true');
  return body;
}

test('HTTP: an unknown program answers 404 program_not_found and nothing is launched', async () => {
  const w = await world();
  configureApi(w);
  const res = responseRecorder();

  await emResumeDoor()(jsonReq({}), res, 'prg-unknown');

  assert.equal(res.status, 404);
  assert.equal(refusalBody(res).code, 'program_not_found');
  assert.deepEqual(w.calls.resume, [], 'the runtime is not reached');
});

test('HTTP: an ABSENT EM is relaunched through the wired runtime and answers 201 {ok,id}', async () => {
  const w = await world();
  configureApi(w);
  w.states.set(EM_ID, 'absent');
  const res = responseRecorder();

  await emResumeDoor()(jsonReq({}), res, w.programId);

  assert.equal(res.status, 201);
  assert.deepEqual(JSON.parse(res.body), { ok: true, id: EM_ID });
  assert.deepEqual(w.calls.resume, [{ ctmSessionId: EM_ID }], 'the configured runtime is the one called');
  assert.equal(w.states.get(EM_ID), 'live', 'the EM is back');
});

test('HTTP: a LIVE EM is the same 200 no-op the op answers — the door adds no work of its own', async () => {
  const w = await world();
  configureApi(w);
  w.states.set(EM_ID, 'live');
  const res = responseRecorder();

  await emResumeDoor()(jsonReq({}), res, w.programId);

  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, id: EM_ID, already: 'live' });
  assert.deepEqual(w.calls.resume, []);
});

test('HTTP: each refusal keeps its own status and code at the door', async () => {
  // 409 program_ended — the owner ended it, and the door does not undo that.
  const ended = await world();
  configureApi(ended);
  await endProgram({ callerSessionId: EM_ID, outcome: 'completed', reason: 'delivered' }, ended.deps);
  const endedRes = responseRecorder();
  await emResumeDoor()(jsonReq({}), endedRes, ended.programId);
  assert.equal(endedRes.status, 409);
  assert.equal(refusalBody(endedRes).code, 'program_ended');
  assert.deepEqual(ended.calls.resume, []);

  // 409 em_membership_missing — the EM's row is gone and the door repairs nothing.
  const orphan = await world();
  configureApi(orphan);
  orphan.store.mutate('programMemberDelete', { ctmSessionId: EM_ID });
  const orphanRes = responseRecorder();
  await emResumeDoor()(jsonReq({}), orphanRes, orphan.programId);
  assert.equal(orphanRes.status, 409);
  assert.equal(refusalBody(orphanRes).code, 'em_membership_missing');
  assert.deepEqual(orphan.calls.resume, []);

  // 503 em_resume_unwired — a server with no EM relauncher wired reports the gap.
  const unwired = await world();
  configureApi(unwired, { resumeEmRuntime: null });
  unwired.states.set(EM_ID, 'absent');
  const unwiredRes = responseRecorder();
  await emResumeDoor()(jsonReq({}), unwiredRes, unwired.programId);
  assert.equal(unwiredRes.status, 503);
  assert.equal(refusalBody(unwiredRes).code, 'em_resume_unwired');
});

test('HTTP: two clicks through the door spend ONE launch; the loser is 409 em_resume_in_progress', async () => {
  const w = await world();
  const gate = deferred();
  let launches = 0;
  configureApi(w, {
    resumeEmRuntime: async (input) => {
      launches += 1;
      await gate.promise;
      w.states.set(input.ctmSessionId, 'live');
      return { ok: true, id: input.ctmSessionId };
    },
  });
  w.states.set(EM_ID, 'absent');

  const first = responseRecorder();
  const second = responseRecorder();
  const calls = [
    emResumeDoor()(jsonReq({}), first, w.programId),
    emResumeDoor()(jsonReq({}), second, w.programId),
  ];
  gate.resolve();
  await Promise.all(calls);

  assert.deepEqual([first.status, second.status].sort(), [201, 409],
    'one click relaunches (201) and the other is refused (409) — never two launches');
  const refused = first.status === 409 ? first : second;
  assert.equal(refusalBody(refused).code, 'em_resume_in_progress');
  assert.equal(launches, 1, 'one runtime call for the program');
  assert.equal(w.states.get(EM_ID), 'live');
});
