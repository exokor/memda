'use strict';

// @test-inputs: ../lib/program/peer-handlers.js ../lib/program/membership.js ../lib/program/payload-program.js ../lib/program/push-guard.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/storage/program-peer-store.js ../lib/migrations/v64-program-store.js ../lib/migrations/v66-program-peer.js ../lib/delete-ctm-session-saga.js

// The MEMBER machine's half — the `program.join` / `program.release` handlers, the claim they
// write, the two readers that claim feeds (the session's program context and the pooled-row stamp) and
// the push guard that reads the context.
//
// Tier: unit. One in-memory SQLite program store per machine; the handlers are called the way
// lib/hub-bridge.js calls them (`(args, callCtx)`), with a session map standing in for server-state.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createProgramPeerHandlers } = require('../lib/program/peer-handlers');
const { programContextFor } = require('../lib/program/membership');
const { annotateProgramRows, programFieldForRow } = require('../lib/program/payload-program');
const os = require('node:os');
const path = require('node:path');
const { parseGitPush, decidePush, denyMessage, REASON, isRemoteUrl, combineDir } = require('../lib/program/push-guard');
const { getMember } = require('../lib/program/store-read');
const { deleteCoreDomainRows, CORE_CLEANUP_TABLES } = require('../lib/delete-ctm-session-saga');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const AT_MS = Date.parse('2026-11-10T00:00:00.000Z');
const INST_A = 'inst-a';
const INST_B = 'inst-box-b';
const TL = 'sess-tl';
const DELIVERY = `${INST_A}:join:7`;

function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  db.exec('CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  return { db, store };
}

/** The member machine: its own sessions and the handlers server/init/13.js builds for it. */
function memberMachine({ sessions = { [TL]: { id: TL, _lifecycleState: 'live' } } } = {}) {
  const { db, store } = openStore();
  const handlers = createProgramPeerHandlers({
    db,
    mutate: store.mutate,
    getSession: (id) => sessions[String(id)] || null,
    now: () => AT_MS,
  });
  // The hub-attested caller: the EM session on machine A.
  const callCtx = { machineInstanceId: INST_A, callerSessionId: 'sess-em', op: 'program.join', tier: 'none' };
  return { db, store, handlers, callCtx, sessions };
}

function joinArgs(overrides = {}) {
  return {
    delivery_id: DELIVERY,
    program_id: 'prg-1',
    ticket_id: 'lane_abc123',
    target: TL,
    lane_slug: 'lane-x',
    label: 'prog-pool',
    charter_repos: ['/repo/a', '/repo/b'],
    brief_text: '# Program lane brief\n\nLane: lane-x (lane_abc123)\n',
    home_instance_id: INST_A,
    member_revision: 1,
    ...overrides,
  };
}

function claimRows(db) {
  return db.prepare('SELECT * FROM program_member_claims ORDER BY ctm_session_id').all();
}

function relayEvents(db) {
  return db.prepare("SELECT * FROM program_events WHERE kind = 'program.relay' ORDER BY id").all();
}

// --- program.join -----------------------------------------------------------------------------------

test('two deliveries with the same delivery_id apply once — one claim, one brief', async () => {
  const m = memberMachine();
  const first = await m.handlers['program.join'](joinArgs(), m.callCtx);
  assert.deepEqual(first, { joined: true, member_revision: 1 });

  const second = await m.handlers['program.join'](joinArgs(), m.callCtx);
  assert.deepEqual(second, first, 'the resend is answered from the stored result');

  assert.equal(claimRows(m.db).length, 1);
  assert.equal(relayEvents(m.db).length, 1, 'exactly one brief reaches the fresh TL');
  assert.equal(m.db.prepare('SELECT COUNT(*) AS n FROM program_inbox').get().n, 1);
});

test('program.join writes the claim, the inbox row and the verbatim brief in ONE transaction', async () => {
  const m = memberMachine();
  const result = await m.handlers['program.join'](joinArgs(), m.callCtx);
  assert.equal(result.joined, true);

  const claim = claimRows(m.db)[0];
  assert.equal(claim.ctm_session_id, TL);
  assert.equal(claim.home_instance_id, INST_A);
  assert.equal(claim.program_id, 'prg-1');
  assert.equal(claim.ticket_id, 'lane_abc123');
  assert.equal(claim.role, 'tl');
  assert.equal(claim.label, 'prog-pool');
  assert.equal(claim.lane_slug, 'lane-x');
  assert.deepEqual(JSON.parse(claim.charter_repos_json), ['/repo/a', '/repo/b']);
  assert.equal(claim.member_revision, 1);
  assert.equal(claim.state, 'active');

  const inbox = m.db.prepare('SELECT * FROM program_inbox WHERE delivery_id = ?').get(DELIVERY);
  assert.equal(inbox.kind, 'program.join');
  assert.deepEqual(JSON.parse(inbox.result_json), { joined: true, member_revision: 1 });

  // The brief is the HOME's text, delivered verbatim: the payload carries it unchanged and the
  // client message id is the delivery id, so a redelivery can never double-post it.
  const event = relayEvents(m.db)[0];
  assert.equal(event.target_ctm_session_id, TL);
  assert.equal(event.state, 'pending');
  assert.deepEqual(JSON.parse(event.payload_json), { text: joinArgs().brief_text, clientMessageId: DELIVERY });

  // The member writes a CLAIM, never a program_members row.
  assert.equal(getMember(m.db, TL), null);
});

test('program.join refusals: absent/closed session, an existing member, and a malformed delivery', async () => {
  const gone = memberMachine({ sessions: {} });
  assert.deepEqual(await gone.handlers['program.join'](joinArgs(), gone.callCtx), { joined: false, code: 'session_not_live', session_id: TL });

  const closed = memberMachine({ sessions: { [TL]: { id: TL, _lifecycleState: 'exited' } } });
  assert.equal((await closed.handlers['program.join'](joinArgs(), closed.callCtx)).code, 'session_not_live');

  // A session that is already a program member HERE refuses: one program per session. The row
  // must name a lane that is still LIVE for that to be true (adopt-ended-lane: a row with no lane, an
  // ended lane, or an ended program is a leftover — see the takeover cases below).
  const joined = memberMachine();
  const localId = joined.store.mutate('programCreate', { slug: 'p-local', title: 'P', emCtmSessionId: 'sess-em', createdAt: '2026-11-10T00:00:00.000Z' }).id;
  const localLane = joined.store.mutate('programLaneCreate', {
    programId: localId, slug: 'lane-local', title: 'P/lane-local', laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: '', sourceMd: '', repoRoot: '', ctmSessionId: TL,
    createdAt: '2026-11-10T00:00:00.000Z',
  });
  joined.store.mutate('programMemberUpsert', { ctmSessionId: TL, programId: localId, role: 'tl', ticketId: localLane.ticket_id, joinedAt: '2026-11-10T00:00:00.000Z' });
  assert.equal((await joined.handlers['program.join'](joinArgs(), joined.callCtx)).code, 'already_member');
  assert.equal(claimRows(joined.db).length, 0, 'a refusal writes no claim');

  // …and so does a session that already HOLDS an active claim, even without a members row.
  const claimed = memberMachine();
  await claimed.handlers['program.join'](joinArgs(), claimed.callCtx);
  assert.equal((await claimed.handlers['program.join'](joinArgs({ delivery_id: 'other' }), claimed.callCtx)).code, 'already_member');

  const malformed = memberMachine();
  assert.equal((await malformed.handlers['program.join']({ ...joinArgs(), delivery_id: '' }, malformed.callCtx)).code, 'invalid_request');
  assert.equal((await malformed.handlers['program.join']({ ...joinArgs(), target: '' }, malformed.callCtx)).code, 'session_not_found');
  assert.equal(claimRows(malformed.db).length, 0, 'a refused delivery writes nothing at all');
});

/** A LOCAL program here holding TL: its membership row's lane is shaped by `lane`. */
function localProgramHoldingTl(m, lane) {
  const programId = m.store.mutate('programCreate', {
    slug: 'p-local', title: 'P', emCtmSessionId: 'sess-local-em', createdAt: '2026-11-10T00:00:00.000Z',
  }).id;
  let ticketId = null;
  if (lane !== 'none') {
    ticketId = m.store.mutate('programLaneCreate', {
      programId, slug: 'lane-local', title: 'P/lane-local', laneClass: 'implementation',
      whySession: 'multi_wp', scopeMd: '', sourceMd: '', repoRoot: '', ctmSessionId: TL,
      createdAt: '2026-11-10T00:00:00.000Z',
    }).ticket_id;
    if (lane === 'ended') {
      m.store.mutate('programLaneUpdate', {
        ticketId, endedJson: JSON.stringify({ at: '2026-11-10T00:00:00.000Z', by: 'em', outcome: 'dropped' }),
        updatedAt: '2026-11-10T00:00:00.000Z',
      });
    }
  }
  m.store.mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-10T00:00:00.000Z' });
  if (lane === 'program-ended') {
    m.store.mutate('programUpdate', {
      id: programId, state: 'ended', endedAt: '2026-11-10T00:00:00.000Z',
      endedJson: JSON.stringify({ at: '2026-11-10T00:00:00.000Z', by: 'em', outcome: 'dropped', reason: 'done' }),
      updatedAt: '2026-11-10T00:00:00.000Z', fromStates: ['active'],
    });
  }
  return { programId, ticketId };
}

// The member machine's check frees the SAME leftovers the home does
// (lib/program/program-ops.js#staleMembershipReason is the one spelling of the rule) — otherwise this
// machine would still show the session as a member of a program it just left.
test('adopt-ended-lane: a stale LOCAL membership is dropped, and the join proceeds', async () => {
  for (const lane of ['none', 'ended', 'program-ended']) {
    const m = memberMachine();
    localProgramHoldingTl(m, lane);
    assert.ok(getMember(m.db, TL), `${lane}: the fixture wrote a local membership row`);

    const result = await m.handlers['program.join'](joinArgs(), m.callCtx);

    assert.deepEqual(result, { joined: true, member_revision: 1 }, `${lane}: the join is allowed through`);
    assert.equal(getMember(m.db, TL), null, `${lane}: the leftover row is gone (programMemberDelete)`);
    assert.equal(claimRows(m.db).length, 1, `${lane}: the claim is written`);
    assert.equal(claimRows(m.db)[0].program_id, 'prg-1');
  }
});

test('program.release: the claim goes released and the notice is delivered once', async () => {
  const m = memberMachine();
  await m.handlers['program.join'](joinArgs(), m.callCtx);

  const released = await m.handlers['program.release']({
    delivery_id: `${INST_A}:release:lane_abc123`, target: TL, program_id: 'prg-1', text: 'released from program "prog-pool"',
  }, m.callCtx);
  assert.equal(released.released, true);
  assert.equal(claimRows(m.db)[0].state, 'released');
  assert.equal(relayEvents(m.db).length, 2, 'the join brief plus the release notice');

  const again = await m.handlers['program.release']({
    delivery_id: `${INST_A}:release:lane_abc123`, target: TL, program_id: 'prg-1', text: 'released from program "prog-pool"',
  }, m.callCtx);
  assert.equal(again.deduped, true);
  assert.equal(relayEvents(m.db).length, 2, 'a resend adds no second notice');
});

// --- The member's own readers see the program ------------------------------------------------

test('on B, programContextFor(tl) returns the program and the push guard refuses it as a TL', async () => {
  const m = memberMachine();
  await m.handlers['program.join'](joinArgs(), m.callCtx);

  // The membership fallback: no program_members row here, but the ACTIVE claim answers.
  const context = programContextFor(TL, { db: m.db });
  assert.equal(context.programId, 'prg-1');
  assert.equal(context.role, 'tl');
  assert.equal(context.label, 'prog-pool');
  assert.equal(context.ticketId, 'lane_abc123');
  assert.equal(context.laneSlug, 'lane-x');
  assert.deepEqual(context.charterRepos, ['/repo/a', '/repo/b']);
  // A LOCAL membership carries no `home` — the claim's is what says where the EM is.
  assert.equal(context.home, INST_A);
  assert.equal(programContextFor('sess-other', { db: m.db }), null);

  // The guard path: exactly what lib/api/permissions.js#programLane shapes from the context above.
  const lane = { isProgram: true, role: context.role, sessionId: TL, programId: context.programId };
  const verdict = await decidePush({
    parsed: parseGitPush('git push origin main'),
    lane,
    grants: [],
    resolve: {
      remoteUrl: async () => 'https://github.com/acme/repo.git',
      revParse: async () => 'a'.repeat(40),
      defaultPushRef: async () => 'refs/heads/main',
    },
  });
  assert.equal(verdict.decision, 'deny');
  assert.equal(verdict.reason, REASON.NO_MATCHING_GRANT);
  // The refusal TEXT is the same one a local TL gets — the guard has no second vocabulary for a peer.
  assert.equal(denyMessage(verdict.reason), denyMessage(REASON.NO_MATCHING_GRANT));
  assert.match(denyMessage(verdict.reason), /^Owner grant required: no_matching_owner_grant/);

  // A session with neither membership nor claim is not a lane at all (today's behaviour, unchanged).
  assert.equal(programContextFor('sess-idsle', { db: m.db }), null);
});

// --- The stamp the claim makes ----------------------------------------------------------------

test('a claim on B stamps B\'s TL row with program {…, home}', async () => {
  const m = memberMachine();
  await m.handlers['program.join'](joinArgs({ member_revision: 3 }), m.callCtx);

  // The stamp seam the standup/recent builders call: on B this session has NO local program_members
  // row, so before this change every one of its rows reached the phone unstamped.
  const rows = annotateProgramRows([{ sessionId: TL, machine: '' }], { db: m.db, force: true });
  assert.deepEqual(rows[0].program, {
    id: 'prg-1',
    label: 'prog-pool',
    role: 'tl',
    ticketId: 'lane_abc123',
    lane: 'lane-x',
    home: INST_A,
    emSessionId: null, // A claim carries no EM id (the program is homed on another machine)
  });

  // A LOCAL program_members row on the same handle WINS over a claim for the same session.
  const localId = m.store.mutate('programCreate', { slug: 'p-local', title: 'Local Program', emCtmSessionId: 'sess-em', createdAt: '2026-11-10T00:00:00.000Z' }).id;
  m.store.mutate('programMemberUpsert', { ctmSessionId: TL, programId: localId, role: 'em', ticketId: null, joinedAt: '2026-11-10T00:00:00.000Z' });
  const local = programFieldForRow({ sessionId: TL, machine: '' }, { db: m.db, force: true });
  assert.equal(local.role, 'em', 'the local row is the session\'s own truth');
  assert.equal(local.home, undefined, 'a local membership carries no home');
});

// --- Retiring the session sweeps the claim ------------------------------------------------------

test('deleting the session removes its claim row (CORE_CLEANUP_TABLES)', async () => {
  const m = memberMachine();
  await m.handlers['program.join'](joinArgs(), m.callCtx);
  assert.equal(claimRows(m.db).length, 1);
  m.db.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run(TL, 'Member TL');

  // A claim is keyed by the SESSION itself (PRIMARY KEY ctm_session_id, no FK) — the same shape as
  // program_members, which the saga already sweeps. Missing from the list, a retired id keeps
  // answering programContextFor (and the payload stamp) as a live member.
  assert.equal(CORE_CLEANUP_TABLES.some(([table]) => table === 'program_member_claims'), true);
  deleteCoreDomainRows(m.db, TL, [TL]);

  assert.equal(claimRows(m.db).length, 0);
  assert.equal(programContextFor(TL, { db: m.db }), null, 'a retired session no longer answers as a member');
});

// --- the local push guard: directories and URL shapes ---------------
//
// A LOCAL push is resolved in the directory it runs in: `parseGitPush` records `dir` from a preceding
// `cd`/`git -C` (git(1)'s composition), and an unsettle-able shape fails closed.

test('parseGitPush records the directory a push runs in (git(1) cd/-C composition)', () => {
  assert.equal(parseGitPush('cd /a && git push o x').dir, '/a');
  assert.equal(parseGitPush('cd a; cd b && git -C c push').dir, 'a/b/c');
  assert.equal(parseGitPush('git -C /x -C y push').dir, '/x/y');
  // a bare `cd` and a `~/…` argument resolve against $HOME
  assert.equal(parseGitPush('cd && git push o x').dir, os.homedir());
  assert.equal(parseGitPush('cd ~/ws/project && git push o x').dir, path.join(os.homedir(), 'ws/project'));
  // git(1)'s composition rule as a pure unit: absolute replaces, relative joins, empty is a no-op
  assert.equal(combineDir('a/b', '/x', false), path.normalize('/x'));
  assert.equal(combineDir('a/b', 'c', false), 'a/b/c');
  assert.equal(combineDir('a/b', '', false), 'a/b');
  assert.equal(combineDir(null, '', true), os.homedir());
  assert.equal(combineDir(null, '~/ws', true), path.join(os.homedir(), 'ws'));
  // a plain push carries no dir at all
  assert.equal(parseGitPush('git push origin main').dir, undefined);
});

test('an unsettle-able cd/-C/subshell is ambiguous and fails closed', () => {
  for (const command of [
    'cd $D && git push o x',
    'cd `pwd` && git push o x',
    'cd a | git push o x',
    'cd a || git push o x',
    '(cd a && git push o x)',
    'cd - && git push o x',
    'cd ~user && git push o x',
    'pushd a && git push o x',
    'popd && git push o x',
    'git -C $D push o x',
    'git -C ~user push o x',
  ]) {
    // `ambiguous` is what decidePush refuses as push_target_unresolved (program-push-test.js).
    assert.equal(parseGitPush(command).ambiguous, true, command);
  }
  // a command substitution cannot move the shell's cwd, so it is NOT a subshell here.
  assert.equal(parseGitPush('v=$(date) && git push o x').ambiguous, undefined);
  assert.equal(parseGitPush('[ "$(git rev-parse o/main)" = abc ] && git push o x').ambiguous, undefined);
  assert.equal(parseGitPush('v=$(date) && git push o x').dir, undefined);
});

test('isRemoteUrl recognises exactly the URL shapes a literal push may carry', () => {
  for (const url of ['git@github.com:o/r.git', 'https://github.com/o/r', 'ssh://git@host/o/r', 'git://host/r', 'user@host:path']) {
    assert.equal(isRemoteUrl(url), true, url);
  }
  for (const not of ['origin', 'main', '/tmp/x.git', './x.git', '~/x.git', 'file:///tmp/x.git', '', null, undefined, 'C:/x']) {
    assert.equal(isRemoteUrl(not), false, String(not));
  }
});
