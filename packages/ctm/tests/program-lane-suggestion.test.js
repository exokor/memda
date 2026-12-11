'use strict';

// @test-inputs: ../lib/program/lane-create.js ../lib/program/program-ops.js ../lib/program/board.js ../lib/program/staffing.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/api/programs.js ../lib/api/settings-write.js ../lib/settings-key-policy.js ../lib/auth-rules.js ../lib/auth-rules/ ../lib/api/programs/ ../lib/security/auth-matrix.json

// The program lane number is a SUGGESTION, not a hard cap, and every CTM
// user gets the same benefit — the point of the ruling is that this is not one install's setting.
//
//   * ONE resolver, `laneCreate.laneSuggestionOf(charter, settingValue)`: `charter.max_lanes` ->
//     `{value, source:'program'}`, else the CTM setting `program_lane_suggestion` ->
//     `{source:'setting'}`, else 16 -> `{source:'default'}`. Bounds 1..999 on both inputs, and NO
//     ceiling of 16 (a charter of 40 is 40).
//   * At or over the suggestion a create/reopen is refused `lane_cap_reached` — the code older callers
//     match — carrying `{cap, live, suggestion, source, override:'over_suggestion_said'}`.
//   * `over_suggestion_said` (the owner's own words, 3..2000 chars) goes past it, and the words are
//     recorded on the program's own row the way `staffing_set` records its `said`.
//   * `PUT /api/programs/:id/lane-suggestion` changes the per-program value after start (or clears it
//     with null), for the program's EM or the owner.
//   * The CTM-wide setting is an ordinary key whose value is typed 1..999 (0/1000/'x' are 400s).
//
// Tier: unit. The store is the real lib/storage/program-store.js over an in-memory better-sqlite3
// handle, the launch is a one-line fake, every clock read is injected — so this file opens no port,
// spawns nothing and requires no ../db. The HTTP door is driven through `_handlers()`, exactly like
// tests/program-ops-lane-close.test.js.

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { startProgram, laneResume } = require('../lib/program/program-ops');
// The per-program door lives with the rest of the suggestion rule (lane-create.js).
const { setLaneSuggestion } = require('../lib/program/lane-create');
const laneCreate = require('../lib/program/lane-create');
const { getProgram, getLane, listLanes } = require('../lib/program/store-read');
const { buildBoard } = require('../lib/program/board');
const { getHttpAuthRule } = require('../lib/auth-rules');
const { isAllowedSettingKey, classifySettingKey } = require('../lib/settings-key-policy');
const { handlePutSettings, INTEGER_SETTING_KEYS, valueRefusal } = require('../lib/api/settings-write');

const AT = '2026-11-15T00:00:00.000Z';
const REPO = '/repo/prog';
const EM = 'sess-em';
const TL = 'sess-tl';

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// --- fixtures -------------------------------------------------------------------------------------

function machine() {
  return {
    id: '',
    healthy: true,
    harnesses: { 'claude-code': { installed: true, authed: true }, 'codex-cli': { installed: true, authed: true } },
    repos: [REPO],
    sample: { load1: 1, cores: 10, memUsedBytes: 1024 ** 3, memTotalBytes: 16 * 1024 ** 3, tasks: { running: 1 } },
  };
}

function staffingRow() {
  return {
    v: 1,
    em: {},
    tl: { 'claude-code': { model: 'claude-opus-4-5', effort: 'high' }, 'codex-cli': { model: 'gpt-5-codex', effort: null } },
    placement: { prefer_not: [] },
    set_by: [],
  };
}

/**
 * One program over the REAL store, with a settings row that can hold BOTH `staffing_defaults` and the
 * new `program_lane_suggestion` (the same seam lib/program/staffing.js reads).
 */
function world({ charter = {}, laneSuggestion = undefined, lanes = 0, endedLanes = 0 } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const settings = { staffing_defaults: staffingRow() };
  if (laneSuggestion !== undefined) settings.program_lane_suggestion = laneSuggestion;
  const getSetting = (key, def) => (key in settings ? settings[key] : def);
  const setSetting = (key, value) => { settings[key] = value; };
  // REPO is a fixture path, not a folder; folder classification is covered by
  // tests/program-lane-workspace.test.js, so this world tells createLane the lane is a git lane.
  const deps = { db, mutate: (op, args) => store.mutate(op, args), staffingDeps: { getSetting, listModelOptions: async () => [] }, now: () => new Date(AT), classifyLaneWorkspace: async () => ({ kind: 'git', path: REPO }) };
  return { db, store, settings, getSetting, setSetting, deps, charter, lanes, endedLanes };
}

async function startWorld(options = {}) {
  const w = world(options);
  const started = await startProgram({
    callerSessionId: EM, title: 'prog-suggest', goal_md: 'go', repos: [{ root: REPO }], ...options.charter,
  }, w.deps);
  w.programId = started.program_id;
  for (let index = 0; index < (options.lanes || 0); index += 1) addLane(w, { slug: `live-${index}`, ctmSessionId: `sess-live-${index}` });
  for (let index = 0; index < (options.endedLanes || 0); index += 1) {
    const lane = addLane(w, { slug: `done-${index}`, ctmSessionId: `sess-done-${index}` });
    w.store.mutate('programLaneUpdate', { ticketId: lane.ticket_id, endedJson: JSON.stringify({ at: AT, by: 'em', outcome: 'completed' }) });
  }
  w.deps.launch = async () => ({ ok: true, ctm_session_id: 'sess-launched' });
  w.deps.machines = [machine()];
  return w;
}

function addLane(w, { slug, ctmSessionId = TL }) {
  return w.store.mutate('programLaneCreate', {
    programId: w.programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot: REPO, ctmSessionId, machineId: '', createdAt: AT,
  });
}

function createArgs(w, overrides = {}) {
  return {
    program_id: w.programId, caller_session_id: EM, slug: 'lane-new', lane_class: 'implementation',
    why_session: 'multi_wp', scope_md: 'scope', source_md: 'source', repo_root: REPO, ...overrides,
  };
}

/** The program's own `said` ledger, read back through a fresh store read. */
function saidLedger(w) {
  return (getProgram(w.db, w.programId).charter || {}).lane_suggestion_said || [];
}

// --- the resolver: order, sources, bounds, no ceiling ----------------------------------------------

test('B2 resolver: charter > CTM setting > default 16, and there is no 16 ceiling', () => {
  assert.deepEqual(laneCreate.laneSuggestionOf(undefined), { value: 16, source: 'default' });
  assert.deepEqual(laneCreate.laneSuggestionOf({}), { value: 16, source: 'default' });
  assert.deepEqual(laneCreate.laneSuggestionOf({}, {}), { value: 16, source: 'default' });
  assert.deepEqual(laneCreate.laneSuggestionOf({ max_lanes: 3 }), { value: 3, source: 'program' });
  // The old ceiling is gone: 40 is 40, and 999 is the only bound.
  assert.deepEqual(laneCreate.laneSuggestionOf({ max_lanes: 40 }), { value: 40, source: 'program' });
  assert.deepEqual(laneCreate.laneSuggestionOf({ max_lanes: 999 }), { value: 999, source: 'program' });
  assert.equal(laneCreate.MAX_LANES_CEILING, undefined, 'the ceiling constant is removed');
  assert.equal(laneCreate.DEFAULT_MAX_LANES, 16, 'the default is kept');
  // The setting answers second, in both spellings of the second argument.
  assert.deepEqual(laneCreate.laneSuggestionOf({}, { program_lane_suggestion: 25 }), { value: 25, source: 'setting' });
  assert.deepEqual(laneCreate.laneSuggestionOf({}, 25), { value: 25, source: 'setting' });
  assert.deepEqual(laneCreate.laneSuggestionOf(null, '25'), { value: 25, source: 'setting' }, 'a numeric string is a value');
  // The program wins over the setting.
  assert.deepEqual(laneCreate.laneSuggestionOf({ max_lanes: 4 }, { program_lane_suggestion: 25 }), { value: 4, source: 'program' });
  assert.equal(laneCreate.LANE_SUGGESTION_SETTING_KEY, 'program_lane_suggestion');
});

test('B2 resolver: a value outside 1..999 (or not an integer) is IGNORED, never clamped', () => {
  for (const bad of [0, -1, 1000, 'x', '', null, 4.5, true, [], {}, NaN, Infinity]) {
    assert.deepEqual(laneCreate.laneSuggestionOf({ max_lanes: bad }), { value: 16, source: 'default' },
      `charter max_lanes ${JSON.stringify(bad)} falls through to the default`);
    assert.deepEqual(laneCreate.laneSuggestionOf({}, { program_lane_suggestion: bad }), { value: 16, source: 'default' },
      `setting ${JSON.stringify(bad)} falls through to the default`);
  }
  // A bad charter value with a GOOD setting value takes the setting (fall-through, not fallback to 16).
  assert.deepEqual(laneCreate.laneSuggestionOf({ max_lanes: 1000 }, { program_lane_suggestion: 30 }), { value: 30, source: 'setting' });
});

// --- the soft cap on create ------------------------------------------------------------------------

test('B2 create: at the suggestion the refusal keeps lane_cap_reached and now says it is a suggestion', async () => {
  const w = await startWorld({ laneSuggestion: 2, lanes: 2 });
  await assert.rejects(
    () => laneCreate.createLane(createArgs(w), w.deps),
    (error) => {
      assert.equal(error.code, 'lane_cap_reached');
      assert.equal(error.cap, 2);
      assert.equal(error.suggestion, 2);
      assert.equal(error.source, 'setting');
      assert.equal(error.live, 2);
      assert.equal(error.override, 'over_suggestion_said');
      assert.match(error.message, /suggested number \(CTM setting\)/);
      assert.match(error.message, /over_suggestion_said with the owner's own words, or raise the suggestion/);
      return true;
    },
  );
  assert.equal(listLanes(w.db, w.programId).length, 2, 'a refused create writes nothing');
});

test('B2 create: the program charter names its own suggestion, and 40 lanes is not a ceiling', async () => {
  const w = await startWorld({ charter: { max_lanes: 40 }, laneSuggestion: 2 });
  assert.deepEqual(laneCreate.laneSuggestionOf(getProgram(w.db, w.programId).charter, w.settings.program_lane_suggestion), { value: 40, source: 'program' });
  // Two live lanes is far below 40: the CTM setting of 2 must NOT refuse anything here.
  const first = await laneCreate.createLane(createArgs(w, { slug: 'lane-one' }), w.deps);
  assert.ok(first.ticket_id);
});

test('B2 create: over_suggestion_said proceeds and the owner\'s words are recorded on the program', async () => {
  const w = await startWorld({ laneSuggestion: 1, lanes: 1 });
  const result = await laneCreate.createLane(
    createArgs(w, { slug: 'lane-over', over_suggestion_said: '  run four of them in parallel, I want it today  ' }),
    w.deps,
  );
  assert.ok(result.ticket_id);
  assert.equal(listLanes(w.db, w.programId).filter((lane) => !lane.ended).length, 2, 'the lane really started');

  const ledger = saidLedger(w);
  assert.equal(ledger.length, 1, 'exactly one said row');
  assert.equal(ledger[0].kind, 'override');
  assert.equal(ledger[0].said, 'run four of them in parallel, I want it today', 'the words are trimmed and verbatim otherwise');
  assert.equal(ledger[0].live, 1, 'the live count at that moment');
  assert.equal(ledger[0].suggestion, 1);
  assert.equal(ledger[0].source, 'setting');
  assert.equal(ledger[0].ticket_id, result.ticket_id);
  assert.equal(ledger[0].at, AT);
});

test('B2 create: a said that is not the owner\'s words (too short, or not a string) is invalid_request', async () => {
  const w = await startWorld({ laneSuggestion: 1, lanes: 1 });
  for (const bad of ['', 'ab', 12, { said: 'x' }, 'a'.repeat(2001)]) {
    await assert.rejects(
      () => laneCreate.createLane(createArgs(w, { slug: 'lane-bad', over_suggestion_said: bad }), w.deps),
      (error) => {
        assert.equal(error.code, 'invalid_request');
        assert.equal(error.field, 'over_suggestion_said');
        return true;
      },
      `over_suggestion_said ${JSON.stringify(bad)} is refused`,
    );
  }
  assert.equal(listLanes(w.db, w.programId).length, 1, 'nothing was created');
  // The camelCase spelling works too (the route passes snake_case; a direct caller may use either).
  await assert.rejects(
    () => laneCreate.createLane(createArgs(w, { slug: 'lane-bad2', overSuggestionSaid: 'no' }), w.deps),
    (error) => error.code === 'invalid_request',
  );
  // And a said that only CLIPS at the boundary is accepted.
  const ok = await laneCreate.createLane(createArgs(w, { slug: 'lane-ok', over_suggestion_said: 'abc' }), w.deps);
  assert.ok(ok.ticket_id);
});

// --- the soft cap on reopen ------------------------------------------------------------------------

test('B2 reopen: at the suggestion the reopen refuses, and the owner\'s words reopen it and are recorded', async () => {
  const w = await startWorld({ laneSuggestion: 1, lanes: 1, endedLanes: 1 });
  const ended = listLanes(w.db, w.programId).find((lane) => lane.ended);
  w.deps.laneLiveness = () => ({ state: 'live', parked_at: null, park_reason: null });

  await assert.rejects(
    () => laneResume({ callerSessionId: EM, ticketId: ended.ticketId }, w.deps),
    (error) => {
      assert.equal(error.code, 'lane_cap_reached');
      assert.equal(error.cap, 1);
      assert.equal(error.suggestion, 1);
      assert.equal(error.source, 'setting');
      assert.equal(error.override, 'over_suggestion_said');
      return true;
    },
  );
  assert.ok(getLane(w.db, ended.ticketId).ended, 'a refused reopen changes nothing');
  assert.equal(saidLedger(w).length, 0, 'and records nothing');

  await assert.rejects(
    () => laneResume({ callerSessionId: EM, ticketId: ended.ticketId, over_suggestion_said: 'ab' }, w.deps),
    (error) => error.code === 'invalid_request' && error.field === 'over_suggestion_said',
  );

  const reopened = await laneResume({ callerSessionId: EM, ticketId: ended.ticketId, over_suggestion_said: 'we are shipping today, keep them all open' }, w.deps);
  assert.equal(reopened.reopened, true);
  assert.equal(getLane(w.db, ended.ticketId).ended, null);
  const ledger = saidLedger(w);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].kind, 'override');
  assert.equal(ledger[0].said, 'we are shipping today, keep them all open');
  assert.equal(ledger[0].live, 1);
  assert.equal(ledger[0].suggestion, 1);
  assert.equal(ledger[0].ticket_id, ended.ticketId);
});

// --- the per-program value, changeable after start --------------------------------------------------

test('B2 PUT op: the EM sets and clears the per-program suggestion, and the said is recorded', async () => {
  const w = await startWorld({ laneSuggestion: 5 });

  const set = await setLaneSuggestion({ program_id: w.programId, callerSessionId: EM, max_lanes: 30, said: 'thirty is fine, we have the boxes' }, w.deps);
  assert.deepEqual(set, { ok: true, program_id: w.programId, suggestion: { value: 30, source: 'program' } });
  assert.equal(getProgram(w.db, w.programId).charter.max_lanes, 30);
  let ledger = saidLedger(w);
  assert.equal(ledger.length, 1);
  assert.deepEqual({ kind: ledger[0].kind, said: ledger[0].said, max_lanes: ledger[0].max_lanes, at: ledger[0].at },
    { kind: 'set', said: 'thirty is fine, we have the boxes', max_lanes: 30, at: AT });

  // The charter version moves with the change (a reader can tell which revision it read).
  assert.equal(getProgram(w.db, w.programId).charterVersion, 2);

  // null CLEARS it, so the CTM setting answers again.
  const cleared = await setLaneSuggestion({ program_id: w.programId, callerSessionId: EM, max_lanes: null, said: 'back to the default' }, w.deps);
  assert.deepEqual(cleared.suggestion, { value: 5, source: 'setting' });
  assert.equal('max_lanes' in getProgram(w.db, w.programId).charter, false);
  ledger = saidLedger(w);
  assert.equal(ledger.length, 2);
  assert.equal(ledger[1].max_lanes, null);
});

test('B2 PUT op: a non-EM caller is refused not_em, the owner passes, and bad arguments are invalid_request', async () => {
  const w = await startWorld({});
  await assert.rejects(
    () => setLaneSuggestion({ program_id: w.programId, callerSessionId: TL, max_lanes: 30, said: 'let me decide' }, w.deps),
    (error) => error.code === 'not_em',
  );
  await assert.rejects(
    () => setLaneSuggestion({ program_id: w.programId, callerSessionId: 'sess-stranger', max_lanes: 30, said: 'let me decide' }, w.deps),
    (error) => error.code === 'not_em',
  );
  // The owner (ownerAuthOf) may set it, and the value is what the resolver then answers.
  const byOwner = await setLaneSuggestion(
    { program_id: w.programId, callerSessionId: '', max_lanes: 12, said: 'a spoken number', ownerAuth: { ok: true, client: 'browser:cors' } },
    w.deps,
  );
  assert.deepEqual(byOwner.suggestion, { value: 12, source: 'program' });

  for (const args of [
    { max_lanes: 0, said: 'zero is meaningless' },
    { max_lanes: 1000, said: 'past the sanity bound' },
    { max_lanes: 'x', said: 'not a number' },
    { max_lanes: 4.5, said: 'not an integer' },
    { said: 'no max_lanes at all' },
    { max_lanes: 8, said: 'ab' },
    { max_lanes: 8, said: '' },
    { max_lanes: 8 },
  ]) {
    await assert.rejects(
      () => setLaneSuggestion({ program_id: w.programId, callerSessionId: EM, ...args }, w.deps),
      (error) => error.code === 'invalid_request',
      `${JSON.stringify(args)} is refused`,
    );
  }
  await assert.rejects(
    () => setLaneSuggestion({ program_id: 'prog-nope', callerSessionId: EM, max_lanes: 8, said: 'a real sentence' }, w.deps),
    (error) => error.code === 'program_unknown',
  );
});

// --- the HTTP door ---------------------------------------------------------------------------------

function fakeRes() {
  return {
    status: null,
    body: null,
    writeHead(status) { this.status = status; },
    end(text) { this.body = text ? JSON.parse(String(text)) : null; },
  };
}

function jsonResponse(res, status, data) { res.writeHead(status); res.end(JSON.stringify(data)); }

function jsonReq(payload, { bearer, sessionId, headers = {} } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'PUT';
  req.headers = { 'content-type': 'application/json', ...headers };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

function withRuntimeToken(token, fn) {
  const previous = process.env.CTM_TOKEN;
  process.env.CTM_TOKEN = token;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = previous;
  }
}

// The PUT handler moved to lib/api/programs/init/01.js (parts/02-handle-post.js was at its
// file-size cap), and it is exported through the programs entry module. `_handlers()` in
// parts/03-register.js does not carry it yet — the one-line seam row is lead-owned — so the door is
// driven through the entry module, over the SAME configured state `programsApi.configure` sets.
const programsEntry = require('../lib/api/programs');
const handlePost = { handlePutLaneSuggestion: programsEntry.handlePutLaneSuggestion };

function configureApi(w) {
  const programsApi = require('../lib/api/programs');
  programsApi.configure({
    dbModule: {
      dbFor: () => w.db,
      getDomainDb: () => w.db,
      programStoreMutate: (op, args) => w.store.mutate(op, args),
      getSetting: w.getSetting,
      setSetting: w.setSetting,
      flushWal: () => {},
    },
    getSession: () => null,
    now: () => new Date(AT),
  });
  return programsApi;
}

test('B2 HTTP: PUT /api/programs/:id/lane-suggestion sets the value for the EM and refuses a non-EM with 403', async () => {
  const w = await startWorld({ laneSuggestion: 5 });
  configureApi(w);

  const res = fakeRes();
  await withRuntimeToken('the-token', () => handlePost.handlePutLaneSuggestion(
    jsonReq({ max_lanes: 22, said: 'twenty-two, we have the boxes for it' }, { bearer: 'the-token', sessionId: EM }), res, w.programId,
  ));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, program_id: w.programId, suggestion: { value: 22, source: 'program' } });
  assert.equal(getProgram(w.db, w.programId).charter.max_lanes, 22);

  const notEm = fakeRes();
  await withRuntimeToken('the-token', () => handlePost.handlePutLaneSuggestion(
    jsonReq({ max_lanes: 3, said: 'a non-EM tries to shrink it' }, { bearer: 'the-token', sessionId: TL }), notEm, w.programId,
  ));
  assert.equal(notEm.status, 403);
  assert.equal(notEm.body.code, 'not_em');
  assert.equal(getProgram(w.db, w.programId).charter.max_lanes, 22, 'the refusal wrote nothing');

  const bad = fakeRes();
  await withRuntimeToken('the-token', () => handlePost.handlePutLaneSuggestion(
    jsonReq({ max_lanes: 0, said: 'zero' }, { bearer: 'the-token', sessionId: EM }), bad, w.programId,
  ));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'invalid_request');
  assert.equal(getProgram(w.db, w.programId).charter.max_lanes, 22);

  // No runtime bearer at all is refused before the op is reached.
  const unauthed = fakeRes();
  await handlePost.handlePutLaneSuggestion(jsonReq({ max_lanes: 9, said: 'no bearer here' }, {}), unauthed, w.programId);
  assert.equal(unauthed.status, 401);
});

test('B2 auth: the new route carries the programs/lane row verbatim (scope respond, mutation, remote step-up)', () => {
  const rule = getHttpAuthRule('PUT', `/api/programs/${'p1'}/lane-suggestion`);
  assert.ok(rule, 'the route has an explicit auth rule');
  assert.equal(rule.scope, 'respond');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'remote');
  assert.equal(rule.peerControl, undefined, 'not a peer-control row');
  // It is registered in the census the same way, so the matrix regeneration is a no-op difference.
  const matrix = require('../lib/security/auth-matrix.json');
  const rows = matrix.entries.filter((entry) => entry.method === 'PUT' && String(entry.path).includes('lane-suggestion'));
  assert.equal(rows.length, 1, 'exactly one matrix row');
  assert.equal(rows[0].auth, 'session');
  assert.equal(rows[0].csrf, 'origin-check');
});

// --- the board --------------------------------------------------------------------------------------

test('B2 board: program.lane_suggestion and program.live_lanes tell the EM "12 of 16 suggested"', async () => {
  const w = await startWorld({ lanes: 2, endedLanes: 1 });
  const board = buildBoard(w.db, w.programId, { getSetting: w.getSetting });
  assert.deepEqual(board.program.lane_suggestion, { value: 16, source: 'default' });
  assert.equal(board.program.live_lanes, 2, 'the ended lane is not counted');
  assert.equal(board.lanes.length, 3, '...but it is still listed');

  // Change the suggestion and the next board read says so, in the source it came from.
  await setLaneSuggestion({ program_id: w.programId, callerSessionId: EM, max_lanes: 7, said: 'seven is plenty for now' }, w.deps);
  const after = buildBoard(w.db, w.programId, { getSetting: w.getSetting });
  assert.deepEqual(after.program.lane_suggestion, { value: 7, source: 'program' });
  // The CTM setting answers when the program has none of its own.
  const w2 = await startWorld({ laneSuggestion: 21 });
  const board2 = buildBoard(w2.db, w2.programId, { getSetting: w2.getSetting });
  assert.deepEqual(board2.program.lane_suggestion, { value: 21, source: 'setting' });
});

// --- the CTM-wide setting ---------------------------------------------------------------------------

test('B2 setting: program_lane_suggestion is an ordinary key whose value must be an integer 1..999', async () => {
  assert.equal(classifySettingKey('program_lane_suggestion'), 'allowed');
  assert.equal(isAllowedSettingKey('program_lane_suggestion'), true);
  assert.deepEqual(Object.keys(INTEGER_SETTING_KEYS), ['program_lane_suggestion']);
  assert.equal(valueRefusal('program_lane_suggestion', 1), null);
  assert.equal(valueRefusal('program_lane_suggestion', 16), null);
  assert.equal(valueRefusal('program_lane_suggestion', 999), null);
  // null is the "clear it" value the Settings card saves for an empty field.
  assert.equal(valueRefusal('program_lane_suggestion', null), null, 'null clears the value');
  for (const bad of [0, -1, 1000, 'x', '16', 16.5, true, undefined]) {
    const refusal = valueRefusal('program_lane_suggestion', bad);
    assert.ok(refusal, `${JSON.stringify(bad)} is refused`);
    assert.equal(refusal.code, 'setting_value_invalid');
  }
  assert.equal(valueRefusal('editor_theme', 'x'), null, 'every other key keeps its free-form value');

  // Through the real route: a good value is written, a bad one is a 400 that writes NOTHING.
  const writes = [];
  const db = { setSetting: (key, value) => { writes.push([key, value]); }, setBackupDir: () => {} };
  const deps = {
    db,
    readBody: async () => ({ program_lane_suggestion: 16 }),
    withSqliteBusyRetry: async (fn) => fn(),
    jsonResponse,
    broadcastUiPrefs: null,
    reportRouteError: () => {},
    classifySqliteError: () => 'other',
    routeError: (res, route, error) => { throw error; },
  };
  let res = fakeRes();
  await handlePutSettings({ headers: {} }, res, deps);
  assert.equal(res.status, 200);
  assert.deepEqual(writes, [['program_lane_suggestion', 16]]);

  for (const bad of [0, 1000, 'x']) {
    writes.length = 0;
    res = fakeRes();
    await handlePutSettings({ headers: {} }, res, { ...deps, readBody: async () => ({ program_lane_suggestion: bad }) });
    assert.equal(res.status, 400, `${JSON.stringify(bad)} is a 400`);
    assert.equal(res.body.code, 'setting_value_invalid');
    assert.deepEqual(writes, [], '...and nothing is stored');
  }
  // A body that mixes a good key with a bad one writes nothing at all.
  writes.length = 0;
  res = fakeRes();
  await handlePutSettings({ headers: {} }, res, { ...deps, readBody: async () => ({ editor_theme: 'dusk', program_lane_suggestion: 1000 }) });
  assert.equal(res.status, 400);
  assert.deepEqual(writes, []);

  // The CLEAR path the Settings card uses for an empty field: null is accepted and stored as null, and
  // the resolver then answers the next source (16 by default).
  writes.length = 0;
  res = fakeRes();
  await handlePutSettings({ headers: {} }, res, { ...deps, readBody: async () => ({ program_lane_suggestion: null }) });
  assert.equal(res.status, 200, 'null is a write, not a refusal');
  assert.deepEqual(writes, [['program_lane_suggestion', null]]);
  assert.deepEqual(
    laneCreate.laneSuggestionOf({}, { program_lane_suggestion: null }),
    { value: 16, source: 'default' },
    'a cleared value falls through to the default',
  );
});
