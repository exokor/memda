'use strict';

// Recent-scan reconcile + a user rename: a USER rename must survive the scan that
// folds the standalone "orphan" ctm row (keyed by the agent session id the rename landed on) onto
// the CTM owner row that claims that agent id.
//
// The regression this file pins, from workers/db-owner-worker/parts/02-run-op.js
// `persistRecentSessionIndex`: when a scanned session is claimed by a CTM owner row
// (`ownerId !== session.sessionId`) and an orphan row keyed by the agent id exists, the op copied
// the orphan's TITLE onto the owner but never its `user_renamed` flag (nor
// title_source/title_status/title_status_reason/title_updated_at). The owner therefore ended up
// holding the user's text with `user_renamed = 0` / `title_source = 'provider_title'`, so the NEXT
// scan's upsert of the native provider title (tier 2) passed the tier-1 guard
// (`CASE WHEN ctm_sessions.user_renamed AND NOT excluded.user_renamed THEN ctm_sessions.title ...`)
// and reverted the rename — the intermittent failure this pins. db.js's own
// `retireClaimedAgentCtmStub` merge already carries the flag; the worker's copy of that merge did
// not.
//
// Why the fixture needs a live startup task: db.js's own merge only retires a stub it considers
// reclaimable (`_isReclaimableAgentStub`: ctm id == agent id AND no ACTIVE startup task). A live
// session's stub is not reclaimable, so the worker op's own fold is the ONLY path that runs — that
// is the production shape (a rename of a session that is still running). The last test pins the
// other side of that boundary.
//
// Tier: UNIT — a REAL cloned temp DB (tests/helpers/temp-db.js, H-4: one initDb per file) driven
// in-process. Production runs this op in the CORE domain worker (packages/shared/storage/contract.js
// OP_META domain 'core', whose whole body touches only ctm_sessions/agent_sessions, both core), so
// the op's S.db is bound to the core handle; every db.js call it makes is the real module.
// Synthetic ids/titles only.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDb = require('./helpers/temp-db');
const S = require('../workers/db-owner-worker/state');
const { _runOp } = require('../workers/db-owner-worker/parts/02-run-op');
const { getDbOwnerOpDeclaration } = require('../lib/db-owner-op-registry');
const { DB_OWNER_PAYLOAD_LIMITS, boundedPayloadArray } = require('../lib/db-owner-payload-limits');
// Resolved through path.join(...) — a planner-followable specifier — so this unit-tier file never
// carries a bare heavy `require('../db')` (the same shape tests/ctm-session-owner-stub.test.js
// documents for a unit-tier file that drives real db.js reads).
const db = require(path.join(__dirname, '..', 'db.js'));

const SCAN_HOME = '/tmp/oss-r24-recent-scan-orphan-home';

let dir = null;

function core() {
  return db.getDomainDb('core');
}

// owner row (the claimed CTM tab) + its agent_sessions claim + the standalone orphan row the
// rename landed on (both rows carry the agent id the rename resolved to).
function seedClaimedOrphan({
  ownerId, agentId, ownerTitle, orphanTitle,
  ownerUserRenamed = 0, orphanUserRenamed = 0, orphanStarred = 0, liveStartupTask = false,
}) {
  core().prepare(
    'INSERT INTO ctm_sessions (id, title, user_renamed, starred, provider, title_source) VALUES (?, ?, ?, 0, ?, ?)',
  ).run(ownerId, ownerTitle, ownerUserRenamed, 'codex', ownerUserRenamed ? 'user' : 'provider_title');
  core().prepare(
    'INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider) VALUES (?, ?, ?)',
  ).run(agentId, ownerId, 'codex');
  core().prepare(
    'INSERT INTO ctm_sessions (id, title, user_renamed, starred, provider) VALUES (?, ?, ?, ?, ?)',
  ).run(agentId, orphanTitle, orphanUserRenamed, orphanStarred, 'codex');
  if (liveStartupTask) {
    core().prepare("INSERT INTO startup_tasks (ctm_session_id, status) VALUES (?, 'running')").run(agentId);
  }
}

// A scanned Codex session exactly as lib/recent-session-scan.js emits one: the native provider
// title with titleSource 'provider_title' (tier 2), never 'user'.
function scannedSession(sessionId, title) {
  return {
    sessionId,
    agent: 'codex',
    title,
    titleSource: 'provider_title',
    fileSize: 4096,
    jsonlPath: `${SCAN_HOME}/${sessionId}.jsonl`,
    userMsgCount: 3,
  };
}

function runScan(sessions) {
  return _runOp('persistRecentSessionIndex', {
    hostname: 'synthetic-host',
    homeDir: SCAN_HOME,
    recentSessions: sessions,
    childSessions: [],
  }, null);
}

function row(id) {
  return core().prepare(
    'SELECT id, title, user_renamed, title_source, title_status FROM ctm_sessions WHERE id = ?',
  ).get(id);
}

function starred(id) {
  return core().prepare('SELECT starred FROM ctm_sessions WHERE id = ?').get(id)?.starred;
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recent-scan-orphan-'));
  tempDb.cloneDb(dir, { dbModule: db });
  // The op's own db surface: getDb() is the core.db handle the production CORE worker would hold
  // (its op writes ctm_sessions AND agent_sessions, both core); everything else stays db.js.
  const workerDb = Object.create(db);
  workerDb.getDb = () => core();
  S.db = workerDb;
  S.ready = true;
  S.getDbOwnerOpDeclaration = getDbOwnerOpDeclaration;
  S.DB_OWNER_PAYLOAD_LIMITS = DB_OWNER_PAYLOAD_LIMITS;
  S.boundedPayloadArray = boundedPayloadArray;
});

after(() => {
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: scratch-dir cleanup */ }
});

test('a user-renamed orphan hands its title AND its tier-1 flag to the claiming owner', async () => {
  seedClaimedOrphan({
    ownerId: 'r24-owner-1',
    agentId: 'r24-agent-1',
    ownerTitle: 'Codex native title (old)',
    orphanTitle: 'My Rename',
    orphanUserRenamed: 1,
    liveStartupTask: true,
  });

  const result = await runScan([scannedSession('r24-agent-1', 'Codex native title')]);

  assert.deepEqual(result.removedCursorIds, ['r24-agent-1'],
    'the worker fold — not db.js own retire — is the path this fixture exercises');
  assert.equal(row('r24-agent-1'), undefined, 'the folded orphan row is deleted');
  const owner = row('r24-owner-1');
  assert.equal(owner.title, 'My Rename');
  assert.equal(owner.user_renamed, 1, 'the rename must be carried as tier 1, not just as title text');
  assert.equal(owner.title_source, 'user');
  assert.equal(owner.title_status, 'user_renamed');
});

test('the next scan of the native provider title cannot revert the carried rename', async () => {
  seedClaimedOrphan({
    ownerId: 'r24-owner-2',
    agentId: 'r24-agent-2',
    ownerTitle: 'Codex native title (old)',
    orphanTitle: 'My Rename',
    orphanUserRenamed: 1,
    liveStartupTask: true,
  });

  await runScan([scannedSession('r24-agent-2', 'Codex native title')]);
  const second = await runScan([scannedSession('r24-agent-2', 'Codex native title')]);

  assert.deepEqual(second.removedCursorIds, [], 'the orphan is already gone on the second scan');
  const owner = row('r24-owner-2');
  assert.equal(owner.title, 'My Rename', 'a tier-2 native title must not pass the tier-1 guard');
  assert.equal(owner.user_renamed, 1);
});

test('a renamed owner keeps its own title when the orphan is renamed too', async () => {
  seedClaimedOrphan({
    ownerId: 'r24-owner-3',
    agentId: 'r24-agent-3',
    ownerTitle: 'Owner Rename',
    ownerUserRenamed: 1,
    orphanTitle: 'Orphan Rename',
    orphanUserRenamed: 1,
    liveStartupTask: true,
  });

  await runScan([scannedSession('r24-agent-3', 'Codex native title')]);

  const owner = row('r24-owner-3');
  assert.equal(owner.title, 'Owner Rename');
  assert.equal(owner.user_renamed, 1);
});

test('a non-renamed orphan does not mark the owner user-renamed', async () => {
  seedClaimedOrphan({
    ownerId: 'r24-owner-4',
    agentId: 'r24-agent-4',
    ownerTitle: 'Codex native title (old)',
    orphanTitle: 'Scanned alias',
    liveStartupTask: true,
  });

  const result = await runScan([scannedSession('r24-agent-4', 'Codex native title')]);

  assert.deepEqual(result.removedCursorIds, ['r24-agent-4']);
  assert.equal(row('r24-agent-4'), undefined);
  const owner = row('r24-owner-4');
  assert.equal(owner.title, 'Codex native title', 'a non-renamed orphan never overwrites the owner title');
  assert.equal(owner.user_renamed, 0);
});

test('an orphan star still moves onto the owner (starred behaviour unchanged)', async () => {
  seedClaimedOrphan({
    ownerId: 'r24-owner-5',
    agentId: 'r24-agent-5',
    ownerTitle: 'Codex native title (old)',
    orphanTitle: 'Starred alias',
    orphanStarred: 1,
    liveStartupTask: true,
  });

  await runScan([scannedSession('r24-agent-5', 'Codex native title')]);

  const owner = row('r24-owner-5');
  assert.equal(starred('r24-owner-5'), 1);
  assert.equal(owner.title, 'Codex native title');
  assert.equal(owner.user_renamed, 0);
});

test('with no live startup task db.js own retire folds the stub first (the worker fold is the fallback)', async () => {
  seedClaimedOrphan({
    ownerId: 'r24-owner-6',
    agentId: 'r24-agent-6',
    ownerTitle: 'Codex native title (old)',
    orphanTitle: 'My Rename',
    orphanUserRenamed: 1,
    liveStartupTask: false,
  });

  const result = await runScan([scannedSession('r24-agent-6', 'Codex native title')]);

  assert.deepEqual(result.removedCursorIds, [],
    'db.js upsertSession retired the reclaimable stub itself, so the worker found no orphan');
  assert.equal(row('r24-agent-6'), undefined);
  const owner = row('r24-owner-6');
  assert.equal(owner.title, 'My Rename');
  assert.equal(owner.user_renamed, 1);
});

// ---------------------------------------------------------------------------------------------
// The DURABLE writer's rank gate. A write applies iff rank(incoming source) >= rank(stored),
// decided INSIDE the UPDATE/UPSERT — never by a JS read-then-write. Moved here from
// tests/session-rename-live-title-authority.test.js because this file already binds
// the heavy modules these tests drive — db.js#setSessionTitleNew, `upsertSession`,
// `applyAgentTitleSignals`, the db-owner `renameSession` op (`_runOp`) — against this file's own
// cloned database (H-4: one initDb per file; the tests below use it directly, no per-test clone).

const { titleRank } = require('../lib/session-title/policy');
const { applyAgentTitleSignals } = require('../lib/agent-title-apply');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

// This file's existing bindings, under the names the tests below use.
const DB_MODULE = db;
const dbOwnerState = S;
const runDbOwnerOp = _runOp;
const coreHandle = core;
const readTitleRow = row;

function seedTitleRow(id, title, { source = '', userRenamed = 0 } = {}) {
  core().prepare(
    'INSERT INTO ctm_sessions (id, provider, title, title_source, title_status, title_status_reason, user_renamed) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, 'claude', title, source, '', '', userRenamed);
}

const STORED_SOURCES = [
  { label: 'user (legacy flag)', source: 'user', userRenamed: 1 },
  { label: 'program', source: 'program', userRenamed: 0 },
  { label: 'provider_title', source: 'provider_title', userRenamed: 0 },
  { label: 'ai_title', source: 'ai_title', userRenamed: 0 },
  { label: 'default', source: 'default', userRenamed: 0 },
  { label: "'' (rank 0)", source: '', userRenamed: 0 },
];

const INCOMING_SOURCES = [
  { label: 'user', source: 'user', userRenamed: true },
  { label: 'program', source: 'program', userRenamed: false },
  { label: 'provider_title', source: 'provider_title', userRenamed: false },
  { label: 'ai_title', source: 'ai_title', userRenamed: false },
  { label: 'default', source: 'default', userRenamed: false },
  { label: 'repair', source: 'repair', userRenamed: false },
];

const rowShape = (source, userRenamed) => ({ title_source: source, user_renamed: userRenamed ? 1 : 0 });

test('the writer matrix — 6 stored sources × 6 incoming sources through setSessionTitleNew', async () => {
  let cells = 0;
  for (const stored of STORED_SOURCES) {
    for (const incoming of INCOMING_SOURCES) {
      cells += 1;
      const id = `mtx-${cells}`;
      const storedTitle = `stored ${stored.label}`;
      const incomingTitle = `incoming ${incoming.label}`;
      seedTitleRow(id, storedTitle, stored);

      const result = DB_MODULE.setSessionTitleNew(
        id, incomingTitle, incoming.userRenamed,
        incoming.userRenamed ? {} : { source: incoming.source },
      );

      const shouldApply = titleRank(rowShape(incoming.source, incoming.userRenamed))
        >= titleRank(rowShape(stored.source, stored.userRenamed));
      const where = `${incoming.label} over ${stored.label}`;
      assert.equal(result.applied, shouldApply, `${where}: applied`);
      const storedRow = readTitleRow(id);
      if (shouldApply) {
        assert.equal(storedRow.title, incomingTitle, `${where}: the incoming title wins`);
        assert.equal(storedRow.title_source, incoming.source, `${where}: the source word travels with it`);
        assert.equal(storedRow.user_renamed, incoming.source === 'user' ? 1 : 0, `${where}: the flag follows the source`);
        assert.equal(storedRow.title_status, incoming.source === 'user' ? 'user_renamed' : '', `${where}: status`);
      } else {
        assert.equal(storedRow.title, storedTitle, `${where}: the stored title survives`);
        assert.equal(storedRow.title_source, stored.source, `${where}: the stored source survives`);
        assert.equal(storedRow.user_renamed, stored.userRenamed, `${where}: the stored flag survives`);
      }
    }
  }
  assert.equal(cells, 36, '6 stored × 6 incoming');
});

test('a user title survives program / provider / ai / default / repair writes, an upsertSession, and an agent title', async () => {
  const id = 'pin-user';
  seedTitleRow(id, 'parser refactor notes', { source: 'user', userRenamed: 1 });

  const writers = [
    ['program', () => DB_MODULE.setSessionTitleNew(id, 'program name', false, { source: 'program' })],
    ['provider_title', () => DB_MODULE.setSessionTitleNew(id, 'provider title', false, { source: 'provider_title' })],
    ['ai_title', () => DB_MODULE.setSessionTitleNew(id, 'ai title', false, { source: 'ai_title' })],
    ['default', () => DB_MODULE.setSessionTitleNew(id, 'default title', false, { source: 'default' })],
    ['repair', () => DB_MODULE.setSessionTitleNew(id, 'repaired', false, { source: 'repair' })],
    ['upsertSession(provider_title)', () => DB_MODULE.upsertSession(
      id, { title: 'upsert title', titleSource: 'provider_title', provider: 'claude' },
    )],
    ['applyAgentTitleSignals(custom-title)', () => applyAgentTitleSignals(
      coreHandle(), { ctmSessionId: id, customTitle: 'agent name', aiTitle: 'ai name' },
    )],
  ];

  for (const [label, write] of writers) {
    write();
    const storedRow = readTitleRow(id);
    assert.equal(storedRow.title, 'parser refactor notes', `the user title survives the ${label} write`);
    assert.equal(storedRow.title_source, 'user', `the user source survives the ${label} write`);
    assert.equal(storedRow.user_renamed, 1, `the user flag survives the ${label} write`);
  }

  // The agent applier reports the refusal rather than silently rewriting.
  const verdict = applyAgentTitleSignals(coreHandle(), { ctmSessionId: id, customTitle: 'agent name' });
  assert.equal(verdict.applied, 'none');
  assert.match(verdict.reason, /^tier1/);
  assert.equal(readTitleRow(id).title, 'parser refactor notes');

  // …and the owner's own rename still lands afterwards (rank 50 >= 50).
  assert.equal(DB_MODULE.setSessionTitleNew(id, 'renamed again', true).applied, true);
  assert.equal(readTitleRow(id).title, 'renamed again');
});

// Deterministic PRNG (mulberry32) — the race property must be reproducible.
function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('race property: 200 seeded interleavings converge on the max-rank writer, and a user write always wins', async () => {
  const next = mulberry32(0xC73A11);
  const STEPS = 8;
  let totalRefusals = 0;
  let trialsWithUser = 0;

  for (let trial = 0; trial < 200; trial += 1) {
    const id = `race-${trial}`;
    seedTitleRow(id, 'seed', { source: '', userRenamed: 0 });
    // The oracle: the writer's own rule applied in JS. `storedRank` is the rank the row holds.
    let storedRank = 0;
    let expectedTitle = 'seed';
    let expectedSource = '';
    let lastUserTitle = '';
    let sawUser = false;

    for (let step = 0; step < STEPS; step += 1) {
      const incoming = INCOMING_SOURCES[Math.floor(next() * INCOMING_SOURCES.length)];
      const rank = titleRank(rowShape(incoming.source, incoming.userRenamed));
      const title = `${incoming.label}-t${trial}-s${step}`;
      DB_MODULE.setSessionTitleNew(
        id, title, incoming.userRenamed,
        incoming.userRenamed ? {} : { source: incoming.source },
      );

      if (rank >= storedRank) {
        storedRank = rank;
        expectedTitle = title;
        expectedSource = incoming.source;
      } else {
        totalRefusals += 1;
      }
      if (incoming.source === 'user') { sawUser = true; lastUserTitle = title; }
    }

    const storedRow = readTitleRow(id);
    assert.equal(storedRow.title, expectedTitle, `trial ${trial}: the last max-rank write wins`);
    assert.equal(storedRow.title_source, expectedSource, `trial ${trial}: source`);
    assert.equal(storedRow.user_renamed, expectedSource === 'user' ? 1 : 0, `trial ${trial}: flag`);
    if (sawUser) {
      trialsWithUser += 1;
      assert.equal(storedRow.title, lastUserTitle, `trial ${trial}: the LAST user title wins once a user write happened`);
      assert.equal(storedRow.title_source, 'user', `trial ${trial}: and the row is the owner's`);
    }
  }

  assert.ok(totalRefusals > 0, 'the generator must exercise refused writes');
  assert.ok(trialsWithUser > 0, 'the generator must exercise user writes');
});

test('the db-owner renameSession op writes a program name at rank 40 and a user rename at rank 50', async () => {
  const calls = [];
  const saved = { db: dbOwnerState.db, ready: dbOwnerState.ready, decl: dbOwnerState.getDbOwnerOpDeclaration };
  dbOwnerState.ready = true;
  dbOwnerState.getDbOwnerOpDeclaration = getDbOwnerOpDeclaration;
  dbOwnerState.db = {
    setSessionTitleNew: (...args) => { calls.push(args); },
    updateStartupTaskLabel: () => {},
  };
  try {
    await runDbOwnerOp('renameSession', { sessionId: 'sess-prog', title: '  program name  ', source: 'program' }, null);
    await runDbOwnerOp('renameSession', { sessionId: 'sess-user', title: '  mine  ' }, null);
  } finally {
    dbOwnerState.db = saved.db;
    dbOwnerState.ready = saved.ready;
    dbOwnerState.getDbOwnerOpDeclaration = saved.decl;
  }

  assert.deepEqual(
    calls[0],
    ['sess-prog', 'program name', false, { source: 'program', status: 'program_named' }],
    'a program rename writes rank 40 with user_renamed 0',
  );
  assert.deepEqual(calls[1], ['sess-user', 'mine', true], 'a plain rename is the owner rename (rank 50)');
});

// Every write derives the tier-1 flag from the SOURCE. The recent-session
// index (the read-pool projection) forwards `titleSource` and no `userRenamed`, so upsertSession must
// be able to derive it — otherwise a rank-50 owner name would land with the flag cleared and the next
// tier-2/3 write would overwrite it.
test('upsertSession given titleSource:"user" and no userRenamed stores user_renamed=1', async () => {
  // INSERT path.
  DB_MODULE.upsertSession('ups-insert', { provider: 'claude', title: 'owner name', titleSource: 'user' });
  const inserted = readTitleRow('ups-insert');
  assert.equal(inserted.title_source, 'user', 'the source word is stored as given');
  assert.equal(inserted.user_renamed, 1, 'titleSource:"user" without userRenamed must still set the tier-1 flag');

  // UPDATE path over a row that carries no title.
  seedTitleRow('ups-update', 'stub', { source: '', userRenamed: 0 });
  DB_MODULE.upsertSession('ups-update', { provider: 'claude', title: 'owner name', titleSource: 'user' });
  const updated = readTitleRow('ups-update');
  assert.equal(updated.title, 'owner name');
  assert.equal(updated.title_source, 'user');
  assert.equal(updated.user_renamed, 1, 'the derived flag is what the ON CONFLICT arm stores');

  // …and the derived flag is what makes the name durable: every lower-rank writer is refused.
  for (const source of ['provider_title', 'ai_title', 'default']) {
    assert.equal(
      DB_MODULE.setSessionTitleNew('ups-update', `${source} name`, false, { source }).applied,
      false,
      `${source} must not overwrite a name that arrived as titleSource:"user"`,
    );
  }
  assert.equal(readTitleRow('ups-update').title, 'owner name');
});

// The PROVENANCE must survive the whole door → op path. The door is the REAL
// `_persistSessionRenameOnDbOwner` text, sliced out of its own part file (the literal production
// source — `server.js` is only a loader; the logical reconstruction of it flattens the state-member
// calls to bare names, so slicing the part keeps the real `runCtm.`/`scheduleRecent.`/`S.` wiring),
// and the op is the REAL db-owner `_runOp` against this file's cloned database — so the assertion is
// on the row the rename actually stores.
const RENAME_DOOR_PART = path.join(__dirname, '..', 'server', 'parts', '08-get-headless.js');

test('door→op: deps.renameSession({source:"program"}) stores title_source="program", user_renamed=0', async () => {
  const doorSource = extractFunctionSource(
    fs.readFileSync(RENAME_DOOR_PART, 'utf8'),
    '_persistSessionRenameOnDbOwner',
    { kind: 'function', sourcePath: RENAME_DOOR_PART },
  ).text;
  assert.ok(doorSource.includes('runCtm._runCtmDbWorkerOp'), 'the sliced door must be the 4-arg (provenance-carrying) form');
  assert.ok(/payload\s*=\s*\{[^}]*source: source \|\| ''/.test(doorSource), 'the door must forward the rename provenance into the op payload');

  const opCalls = [];
  const context = {
    console: { error() {} }, String, Promise, Date,
    runCtm: {
      _runCtmDbWorkerOp: async (op, payload) => {
        opCalls.push([op, payload]);
        return runDbOwnerOp(op, payload, null);
      },
    },
    scheduleRecent: {
      _patchRecentSessionTitleCaches() {},
      _invalidateRecentSessionsCache() {},
      _advanceRecentCatalogGeneration() {},
    },
    S: { mirrorSessionTitle: async () => {}, dbModule: DB_MODULE },
    _emitTitleMirrorUpdate() {},
    wsOutbound: { recordSessionDiagnostic() {} },
  };
  vm.runInNewContext(`${doorSource}\nthis.persist = _persistSessionRenameOnDbOwner;`, context, { filename: RENAME_DOOR_PART });
  // The exact deps wiring server.js passes to the programs API.
  const deps = {
    renameSession: ({ sessionId, title, source }) => context.persist(sessionId, sessionId, title, source),
  };

  const saved = { db: dbOwnerState.db, ready: dbOwnerState.ready, decl: dbOwnerState.getDbOwnerOpDeclaration };
  dbOwnerState.ready = true;
  dbOwnerState.getDbOwnerOpDeclaration = getDbOwnerOpDeclaration;
  dbOwnerState.db = DB_MODULE;
  seedTitleRow('sess-em-door', 'lane stub', { source: '', userRenamed: 0 });
  let result = null;
  try {
    result = await deps.renameSession({ sessionId: 'sess-em-door', title: '  prog-one  ', source: 'program' });
  } finally {
    dbOwnerState.db = saved.db;
    dbOwnerState.ready = saved.ready;
    dbOwnerState.getDbOwnerOpDeclaration = saved.decl;
  }

  assert.deepEqual(result, { renamed: true }, 'the door reports the durable write');
  assert.equal(opCalls.length, 1, 'exactly one db-owner op');
  assert.equal(opCalls[0][0], 'renameSession');
  assert.equal(opCalls[0][1].source, 'program', 'the door forwards the provenance to the op');
  const doorRow = readTitleRow('sess-em-door');
  assert.equal(doorRow.title, 'prog-one', 'the door trims the title');
  assert.equal(doorRow.title_source, 'program', 'a CTM-composed program name is stored as such, never as the owner rename');
  assert.equal(doorRow.title_status, 'program_named');
  assert.equal(doorRow.user_renamed, 0, 'user_renamed stays 0 — the owner rename must still win later');
});
