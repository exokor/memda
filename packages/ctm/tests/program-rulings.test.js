'use strict';

// @test-inputs: ../lib/program/rulings.js ../lib/program/events.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js ../lib/api/programs.js ../lib/auth-rules.js ../lib/program/park.js ../lib/api/programs/ ../lib/auth-rules/ ../lib/program/events/

// The owner's rulings — captured verbatim, versioned per scope, delivered as a delta, and reachable
// through the two HTTP doors.
//
// Tier: unit. The store is the real lib/storage/program-store.js over an in-memory better-sqlite3
// handle, the event fan-out is a recording fake, and every clock read is injected — so this file
// never opens a port, never spawns a process, never requires ../db or lib/api-router, and never
// touches the wall clock for a decision. A forced compaction on a dev lane is out of scope
// for this file and is NOT measured here.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const rulingsModule = require('../lib/program/rulings');
const { buildBoard } = require('../lib/program/board');
const programsApi = require('../lib/api/programs');
const ingressApi = require('../lib/api/ingress');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = 1_700_000_000_000;

// --- fixtures -------------------------------------------------------------------------------------

// One program with two lanes (one live TL, one ended) and the EM, all written through the real store
// so the tests exercise the rows production writes.
function world({ programs = 1 } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const built = [];
  for (let index = 0; index < programs; index += 1) {
    const suffix = index === 0 ? '' : `-${index + 1}`;
    const programId = mutate('programCreate', {
      slug: `prog${suffix}`, title: `Program${suffix}`, emCtmSessionId: `${EM}${suffix}`, charterJson: '{"goal_md":"go"}',
      createdAt: '2026-11-05T00:00:00.000Z',
    }).id;
    const live = `${EM}${suffix}`;
    const laneSessionId = `sess-tl${suffix}`;
    const ticketId = mutate('programLaneCreate', {
      programId, slug: `lane${suffix}`, title: `Lane${suffix}`, laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: laneSessionId,
      createdAt: '2026-11-05T00:00:00.000Z',
    }).ticket_id;
    mutate('programMemberUpsert', {
      ctmSessionId: laneSessionId, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
    });
    mutate('programMemberUpsert', {
      ctmSessionId: live, programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
    });
    built.push({ programId, ticketId, laneSessionId, emSessionId: live });
  }
  return { db, store, mutate, programs: built, programId: built[0].programId, ticketId: built[0].ticketId, laneSessionId: built[0].laneSessionId };
}

// Every fan-out call recorded, so "exactly one event per program" is assertable without the event
// router's own queue.
function fakeRouter() {
  const calls = [];
  return {
    calls,
    onRulingChanged: (args) => { calls.push(args); return [calls.length]; },
    targets: () => calls.map((call) => call.programId),
  };
}

function makeRulings({ db, mutate, router = null, now = () => T0 }) {
  return rulingsModule.createRulings({ store: mutate, db, router, now });
}

function rulingRows(db) {
  return db.prepare('SELECT * FROM program_rulings ORDER BY scope ASC, version ASC').all();
}

function memberRow(db, ctmSessionId) {
  return db.prepare('SELECT * FROM program_members WHERE ctm_session_id = ?').get(String(ctmSessionId));
}

// The two rendered ruling sentences, spelled out here so a delta block pins the
// WHOLE line (filer identity, context, withdrawer, reason) rather than a fragment of it.
function activeRulingText({ id, scopeName = 'global', version = 1, text, filedByLine = null, context = null, saidAt = null }) {
  let line = `owner ruling ${id} (${scopeName}, v${version}): "${text}" — said to `
    + `${filedByLine || 'not recorded (filed before provenance)'}`;
  if (saidAt) line += ` at ${saidAt}`;
  if (context) line += `; context from that session: "${context}"`;
  return line;
}

function revokedRulingText({ id, scopeName = 'global', text, revokedByLine = null, reason = null, revokedAt = null }) {
  let line = `owner ruling ${id} (${scopeName}) WITHDRAWN by ${revokedByLine || 'a session not recorded'}`;
  if (revokedAt) line += ` at ${revokedAt}`;
  if (reason) line += ` — reason: "${reason}"`;
  return `${line}. The words were: "${text}"`;
}

// --- capture: addRuling ---------------------------------------------------------------------------

test('adding a program ruling bumps its version 1, 2, … and fans out ONE event per program', async () => {
  const w = world();
  const router = fakeRouter();
  const rulings = makeRulings({ db: w.db, mutate: w.mutate, router });

  const first = await rulings.addRuling({ programId: w.programId, scope: 'program', textVerbatim: 'example ruling one' });
  assert.equal(first.scope, w.programId, 'program scope stores the program id');
  assert.equal(first.version, 1);
  assert.ok(first.id.startsWith('rul_'));
  assert.deepEqual(router.targets(), [w.programId], 'the program, once');

  const second = await rulings.addRuling({ programId: w.programId, scope: 'program', textVerbatim: 'example ruling two' });
  assert.equal(second.version, 2, 'the version is per scope and monotonic');
  assert.notEqual(second.id, first.id);

  const rows = rulingRows(w.db);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.version), [1, 2]);
  assert.deepEqual(rows.map((row) => row.text_verbatim), ['example ruling one', 'example ruling two']);
  assert.ok(rows.every((row) => row.revoked_at === null));

  // A second scope versions independently.
  const global = await rulings.addRuling({ programId: w.programId, scope: 'global', textVerbatim: 'questions: go with your recommendation' });
  assert.equal(global.scope, 'global');
  assert.equal(global.version, 1);
});

test('a GLOBAL ruling fans out once per program that has members; unknown scope is refused', async () => {
  const w = world({ programs: 2 });
  const router = fakeRouter();
  const rulings = makeRulings({ db: w.db, mutate: w.mutate, router });
  await rulings.addRuling({ scope: 'global', textVerbatim: 'no fleet-wide holds' });
  assert.deepEqual(router.targets().sort(), w.programs.map((entry) => entry.programId).sort());
  assert.equal(router.calls[0].scope, 'global');
  assert.equal(router.calls[0].text, 'no fleet-wide holds', 'a global ruling travels in full (the one integer cannot watermark it)');

  await assert.rejects(() => rulings.addRuling({ programId: w.programId, scope: 'nonsense', textVerbatim: 'x' }), (error) => error.code === 'invalid_scope');
  await assert.rejects(() => rulings.addRuling({ scope: 'program', textVerbatim: 'x' }), (error) => error.code === 'program_required');
});

test('the text is VERBATIM: outer whitespace trimmed, everything else byte-for-byte (quotes, newlines, unicode)', async () => {
  const w = world();
  const rulings = makeRulings({ db: w.db, mutate: w.mutate });
  const verbatim = '  "example ruling one" — a ruling:\n\t«café ☕️ → 日本»\n  ';
  const added = await rulings.addRuling({ programId: w.programId, textVerbatim: verbatim });
  const stored = rulingRows(w.db)[0];
  assert.equal(stored.text_verbatim, verbatim.trim(), 'only the OUTER whitespace goes');
  assert.equal(Buffer.from(stored.text_verbatim, 'utf8').equals(Buffer.from(verbatim.trim(), 'utf8')), true, 'byte-for-byte');

  // …and the same bytes come back through the board read.
  const board = buildBoard(w.db, w.programId);
  assert.equal(board.rulings[0].text_verbatim, verbatim.trim());
  assert.equal(board.rulings[0].id, added.id);

  // …and through the delta.
  const delta = rulings.rulingsDelta(w.laneSessionId);
  assert.equal(delta.added[0].text_verbatim, verbatim.trim());
});

test('an empty ruling is refused ruling_text_required and a 4,001-char one ruling_text_too_long — never truncated', async () => {
  const w = world();
  const rulings = makeRulings({ db: w.db, mutate: w.mutate });
  for (const empty of ['', '   ', '\n\t ', null, undefined]) {
    await assert.rejects(() => rulings.addRuling({ programId: w.programId, textVerbatim: empty }),
      (error) => error.code === 'ruling_text_required', `refused for ${JSON.stringify(empty)}`);
  }
  const tooLong = await rulings.addRuling({ programId: w.programId, textVerbatim: 'x'.repeat(rulingsModule.MAX_RULING_CHARS) });
  assert.equal(tooLong.version, 1);
  await assert.rejects(() => rulings.addRuling({ programId: w.programId, textVerbatim: 'y'.repeat(rulingsModule.MAX_RULING_CHARS + 1) }),
    (error) => error.code === 'ruling_text_too_long');
  assert.equal(rulingRows(w.db).length, 1, 'the refused ruling wrote nothing');
  assert.equal(rulingRows(w.db)[0].text_verbatim.length, rulingsModule.MAX_RULING_CHARS);
});

// --- the delta ------------------------------------------------------------------------------------

test('rulingsDelta: null for a stranger, the program scope only, and null again once the watermark moves', async () => {
  const w = world();
  const rulings = makeRulings({ db: w.db, mutate: w.mutate });
  assert.equal(rulings.rulingsDelta('sess-stranger'), null, 'a non-member has no delta');
  assert.equal(rulings.rulingsDelta(w.laneSessionId), null, 'nothing behind yet');

  await rulings.addRuling({ programId: w.programId, textVerbatim: 'example ruling one' });
  await rulings.addRuling({ programId: w.programId, textVerbatim: 'example ruling two' });
  await rulings.addRuling({ programId: w.programId, scope: 'global', textVerbatim: 'no fleet-wide holds' });

  const delta = rulings.rulingsDelta(w.laneSessionId);
  assert.equal(delta.programId, w.programId);
  assert.equal(delta.fromVersion, 0);
  assert.equal(delta.toVersion, 2, 'the watermark is the PROGRAM scope version');
  assert.deepEqual(delta.added.map((entry) => entry.text_verbatim), ['example ruling one', 'example ruling two']);
  assert.deepEqual(delta.added.map((entry) => entry.version), [1, 2]);
  assert.equal(delta.added[0].scope, w.programId);
  assert.deepEqual(delta.revoked, []);
  assert.equal(/fleet-wide/.test(JSON.stringify(delta)), false, 'global rulings never ride the version delta');

  // The EM is a member too, and sees the same delta.
  assert.equal(rulings.rulingsDelta(w.programs[0].emSessionId).toVersion, 2);

  assert.equal((await rulings.markRulingsSeen(w.laneSessionId, delta.toVersion)).changes, 1);
  assert.equal(memberRow(w.db, w.laneSessionId).rulings_seen_version, 2);
  assert.equal(rulings.rulingsDelta(w.laneSessionId), null, 'a seen delta is not re-sent');

  // A later ruling is delivered as a one-entry delta from the new watermark.
  await rulings.addRuling({ programId: w.programId, textVerbatim: 'third' });
  const next = rulings.rulingsDelta(w.laneSessionId);
  assert.equal(next.fromVersion, 2);
  assert.equal(next.toVersion, 3);
  assert.deepEqual(next.added.map((entry) => entry.text_verbatim), ['third']);
});

test('markRulingsSeen preserves program/role/ticket/joined_at and never moves the watermark backwards', async () => {
  const w = world();
  const rulings = makeRulings({ db: w.db, mutate: w.mutate });
  const before = memberRow(w.db, w.laneSessionId);
  await rulings.markRulingsSeen(w.laneSessionId, 5);
  assert.equal(memberRow(w.db, w.laneSessionId).rulings_seen_version, 5);
  await rulings.markRulingsSeen(w.laneSessionId, 3);
  const after = memberRow(w.db, w.laneSessionId);
  assert.equal(after.rulings_seen_version, 5, 'a lower version is ignored');
  assert.deepEqual(
    { program_id: after.program_id, role: after.role, ticket_id: after.ticket_id, joined_at: after.joined_at },
    { program_id: before.program_id, role: before.role, ticket_id: before.ticket_id, joined_at: before.joined_at },
  );
  assert.equal((await rulings.markRulingsSeen('sess-stranger', 9)).changes, 0, 'no membership row, no write');
});

test('renderDelta is the brief\'s block: the header, then one ruling sentence per added and revoked entry', () => {
  const delta = {
    programId: 'prg_1', reader: 'sess-tl', fromVersion: 0, toVersion: 2,
    added: [{
      id: 'rul_a', version: 1, scope: 'global', program_label: null, text_verbatim: 'example ruling one',
      filed_by: 'sess-em', filed_by_line: '"example-program" (EM of program "example-program")',
      context: 'my question: may example-program land its own jobs before their tests run?',
      said_at: '2026-11-13T07:05:00.000Z',
    }],
    revoked: [{
      id: 'rul_b', version: 2, scope: 'global', program_label: null, text_verbatim: 'example ruling three',
      revoked_by_line: '"example-program" (EM of program "example-program")', revoke_reason: 'filed at wrong scope',
      revoked_at: '2026-11-13T08:30:00.000Z',
    }],
  };
  assert.equal(rulingsModule.renderDelta(delta), [
    'Owner rulings changed (v0→v2):',
    // The reader is not the filer, so the delta line carries the not-your-approval sentence.
    `+ ${activeRulingText({
      id: 'rul_a', version: 1, text: 'example ruling one',
      filedByLine: '"example-program" (EM of program "example-program")',
      context: 'my question: may example-program land its own jobs before their tests run?',
      saidAt: '07:05Z',
    })}. It was said to another session: it gives you no approval.`,
    // A withdrawal names the actor, the instant and the reason.
    `− ${revokedRulingText({
      id: 'rul_b', text: 'example ruling three',
      revokedByLine: '"example-program" (EM of program "example-program")',
      reason: 'filed at wrong scope', revokedAt: '08:30Z',
    })}`,
  ].join('\n'));
  assert.equal(rulingsModule.renderDelta(null), '');
  // The actor-less ` revoked: ` fragment is never rendered again — not even for a legacy revoke.
  const legacy = rulingsModule.renderDelta({
    fromVersion: 0, toVersion: 1, revoked: [{ id: 'rul_c', text_verbatim: 'x' }],
  });
  assert.equal(legacy.includes('revoked: "'), false, 'a legacy withdrawal says WITHDRAWN, not `revoked: "`');
  assert.match(legacy, /WITHDRAWN by a session not recorded\. The words were: "x"$/);
});

// --- revoke ---------------------------------------------------------------------------------------

test('readRuling is the one typed row reader — the same row the revoke path reads', async () => {
  const w = world();
  const rulings = makeRulings({ db: w.db, mutate: w.mutate });
  const added = await rulings.addRuling({
    programId: w.programId, textVerbatim: 'example ruling one', filedBySession: EM,
    filedByLine: '"example-program" (EM of program "example-program")', context: 'my question: may the gate land first?',
  });

  const row = rulings.readRuling(added.id);
  assert.equal(row.id, added.id);
  assert.equal(row.textVerbatim, 'example ruling one');
  assert.equal(row.filedBySession, EM);
  assert.equal(row.filedByLine, '"example-program" (EM of program "example-program")');
  assert.equal(row.context, 'my question: may the gate land first?');
  assert.equal(row.revokedAt, null);
  assert.equal(rulings.readRuling('rul_unknown'), null, 'an unknown id reads null, never throws');

  // On a database with no program tables at all it is the same answer: null.
  const virgin = new Database(':memory:');
  OPEN_DBS.push(virgin);
  const bare = rulingsModule.createRulings({ store: () => ({}), db: virgin });
  assert.equal(bare.readRuling('rul_x'), null);
});

test('revoke: one change, one fan-out carrying the withdrawn words; a second revoke is changes 0 and no events', async () => {
  const w = world();
  const router = fakeRouter();
  const rulings = makeRulings({ db: w.db, mutate: w.mutate, router });
  const added = await rulings.addRuling({ programId: w.programId, textVerbatim: 'example ruling one' });
  router.calls.length = 0;

  const first = await rulings.revokeRuling({ id: added.id });
  assert.deepEqual(first, { changes: 1, found: true });
  assert.equal(router.calls.length, 1, 'a revoke is a change');
  assert.equal(router.calls[0].revoked, true);
  assert.equal(router.calls[0].text, 'example ruling one', 'the lane learns WHICH ruling no longer applies');
  assert.equal(router.calls[0].version, 2, 'the revoke takes the scope\'s NEXT version, so the watermark sees it');
  assert.equal(rulingRows(w.db)[0].version, 2, 'the row really carries that version');
  assert.ok(rulingRows(w.db)[0].revoked_at, 'revoked_at is stamped');

  router.calls.length = 0;
  assert.deepEqual(await rulings.revokeRuling({ id: added.id }), { changes: 0, found: true });
  assert.deepEqual(router.calls, [], 'no new events');
  assert.deepEqual(await rulings.revokeRuling({ id: 'rul_unknown' }), { changes: 0, found: false });
});

test('revoke: a ruling withdrawn BEFORE it was ever delivered arrives as − revoked, not as a live rule', async () => {
  const w = world();
  const rulings = makeRulings({ db: w.db, mutate: w.mutate });
  const added = await rulings.addRuling({ programId: w.programId, textVerbatim: 'example ruling three everywhere' });
  await rulings.revokeRuling({ id: added.id });

  const delta = rulings.rulingsDelta(w.laneSessionId);
  assert.deepEqual(delta.added, []);
  assert.equal(delta.revoked.length, 1);
  assert.equal(delta.revoked[0].id, added.id);
  assert.equal(delta.revoked[0].text_verbatim, 'example ruling three everywhere');
  // The delta names the session it is going TO, so the "another session" sentence can
  // be decided by a pure renderer.
  assert.equal(delta.reader, w.laneSessionId);
  // The revoke is versioned (v1 = the ruling, v2 = its withdrawal), so the watermark moves past both
  // in the single write below and the withdrawal is delivered exactly once.
  assert.equal(rulings.renderDelta(delta), 'Owner rulings changed (v0→v2):\n− ' + revokedRulingText({
    id: added.id, scopeName: 'program "Program"', text: 'example ruling three everywhere', revokedAt: '22:13Z',
  }));

  await rulings.markRulingsSeen(w.laneSessionId, delta.toVersion);
  assert.equal(rulings.rulingsDelta(w.laneSessionId), null);
});

test('revoke: a ruling the lane ALREADY consumed is withdrawn to it by the next delta', async () => {
  const w = world();
  const rulings = makeRulings({ db: w.db, mutate: w.mutate });
  const added = await rulings.addRuling({ programId: w.programId, textVerbatim: 'example ruling three everywhere' });

  // Delivered and consumed: the lane is now level with v1, so a naive delta would say nothing.
  const first = rulings.rulingsDelta(w.laneSessionId);
  assert.deepEqual(first.added.map((entry) => entry.text_verbatim), ['example ruling three everywhere']);
  assert.equal(first.toVersion, 1);
  await rulings.markRulingsSeen(w.laneSessionId, first.toVersion);
  assert.equal(rulings.rulingsDelta(w.laneSessionId), null, 'level with v1');
  assert.equal(memberRow(w.db, w.laneSessionId).rulings_seen_version, 1);

  // The owner changes their mind. The withdrawal is a versioned change (v2), so it does NOT need the
  // one-off event to have been seen: the next delivery carries it.
  assert.deepEqual(await rulings.revokeRuling({ id: added.id }), { changes: 1, found: true });
  const delta = rulings.rulingsDelta(w.laneSessionId);
  assert.equal(delta.fromVersion, 1);
  assert.equal(delta.toVersion, 2);
  assert.deepEqual(delta.added, [], 'the ruling is not re-offered as a live rule');
  assert.equal(delta.revoked.length, 1);
  assert.equal(delta.revoked[0].id, added.id);
  assert.equal(delta.revoked[0].text_verbatim, 'example ruling three everywhere');
  assert.equal(rulings.renderDelta(delta),
    'Owner rulings changed (v1→v2):\n− ' + revokedRulingText({
      id: added.id, scopeName: 'program "Program"', text: 'example ruling three everywhere', revokedAt: '22:13Z',
    }));

  await rulings.markRulingsSeen(w.laneSessionId, delta.toVersion);
  assert.equal(rulings.rulingsDelta(w.laneSessionId), null, 'delivered exactly once');
});

// --- robustness -----------------------------------------------------------------------------------

test('a database that never ran a program is a no-op: rulingsDelta null, markRulingsSeen writes nothing, revoke not found', async () => {
  const virgin = new Database(':memory:');
  OPEN_DBS.push(virgin);
  const store = createProgramStore({ getCoreDb: () => virgin });
  const rulings = rulingsModule.createRulings({ store: (op, args) => store.mutate(op, args), db: virgin });

  assert.equal(rulings.rulingsDelta('sess-anyone'), null);
  assert.deepEqual(await rulings.markRulingsSeen('sess-anyone', 3), { changes: 0 });
  assert.deepEqual(await rulings.revokeRuling({ id: 'rul_x' }), { changes: 0, found: false });
  // There is no `programs` table at all here, so the program-existence read throws SQLITE_ERROR —
  // which is the same answer the check is deciding: this program does not exist. A typed refusal, not
  // a raw SQLite error escaping the door.
  await assert.rejects(
    () => rulings.addRuling({ programId: 'prg_x', textVerbatim: 'hello' }),
    (error) => error instanceof Error && error.name === 'ProgramError' && error.code === 'program_not_found',
  );
  assert.equal(virgin.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'program_rulings'").get().n, 0,
    'the refusal wrote nothing, not even the tables');
  assert.equal(rulings.rulingsDelta('sess-anyone'), null, 'no member row, still nothing');

  // A GLOBAL ruling needs no program at all, so it still goes through and creates the tables.
  assert.equal((await rulings.addRuling({ scope: 'global', textVerbatim: 'no fleet-wide holds' })).version, 1);
  assert.equal(rulings.rulingsDelta('sess-anyone'), null, 'still no member to be behind');
});

test('createRulings requires a store and a handle', () => {
  assert.throws(() => rulingsModule.createRulings({ db: {} }), /deps\.store/);
  assert.throws(() => rulingsModule.createRulings({ store: () => ({}) }), /deps\.db/);
  assert.equal(rulingsModule.createRulingsForDbModule(null), null);
});

// --- the HTTP doors -------------------------------------------------------------------------------

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function jsonReq(payload, { bearer = null, session = null } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  // The bearer-proven caller session — the ONLY source of `filed_by_session`.
  if (session) req.headers['x-ctm-session-id'] = session;
  return req;
}

// The filer's own context, comfortably inside the 20..400 window.
const CTX = 'my question: may example-program land its own jobs before their tests run?';

// A db double with one REAL program row: a program-scope ruling must name a program that exists
// (lib/program/rulings.js#addRuling), so the 200 shapes below need a door a real program is behind.
function makeDbModule({ programId = 'prog-one' } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.mutate('programCreate', {
    id: programId, slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  });
  return {
    db,
    store,
    dbFor: () => db,
    getDomainDb: () => db,
    programStoreMutate: (op, args) => store.mutate(op, args),
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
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

test('the two ruling routes are registered in their own array, leaving the pinned surfaces alone', () => {
  programsApi.configure({ dbModule: makeDbModule() });
  assert.deepEqual(
    programsApi.RULING_ROUTES.map((route) => `${route.method} ${route.regex.source}`),
    ['POST ^\\/api\\/programs\\/rulings\\/([^/]+)\\/revoke$', 'POST ^\\/api\\/programs\\/([^/]+)\\/rulings$'],
  );
  assert.deepEqual(
    programsApi.PROGRAM_ROUTES.map((route) => `${route.method} ${route.path || route.regex.source}`),
    ['GET ^\\/api\\/programs\\/([^/]+)\\/board$', 'POST /api/programs/lanes/report'],
    'the pinned program surface is unchanged by the ruling routes',
  );
  const returned = programsApi.register();
  assert.deepEqual(returned.map((route) => `${route.method} ${route.path}`),
    ['GET /api/programs/staffing', 'PUT /api/programs/staffing']);
});

test('POST /api/programs/:id/rulings: 200 { ok, id, scope, version }; a context outside 20..400 chars is 400 ruling_context_required', async () => {
  const dbModule = makeDbModule();
  programsApi.configure({ dbModule });
  const { handlePostRuling } = programsApi._handlers();

  const ok = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(
    jsonReq({ text_verbatim: 'example ruling one', context: CTX }, { bearer: 'the-token' }), ok, 'prog-one',
  ));
  assert.equal(ok.status, 200);
  const body = JSON.parse(ok.body);
  assert.deepEqual(Object.keys(body).sort(), ['id', 'ok', 'scope', 'version']);
  assert.equal(body.ok, true);
  assert.equal(body.scope, 'prog-one', 'a program-scoped ruling stores the program id');
  assert.equal(body.version, 1);

  const glob = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(
    jsonReq({ text_verbatim: 'no holds', scope: 'global', context: CTX }, { bearer: 'the-token' }), glob, 'prog-one',
  ));
  assert.equal(JSON.parse(glob.body).scope, 'global');
  assert.equal(JSON.parse(glob.body).version, 1);

  // Missing, 19 chars and 401 chars are all refused with the ONE new code; the store is untouched.
  const beforeRefusals = dbModule.db.prepare('SELECT COUNT(*) AS n FROM program_rulings').get().n;
  for (const [label, context] of [['missing', undefined], ['19 chars', 'x'.repeat(19)], ['401 chars', 'y'.repeat(401)]]) {
    const refused = responseRecorder();
    await withRuntimeToken('the-token', async () => handlePostRuling(
      jsonReq(context === undefined ? { text_verbatim: 'x' } : { text_verbatim: 'x', context }, { bearer: 'the-token' }),
      refused, 'prog-one',
    ));
    assert.equal(refused.status, 400, `context ${label}`);
    assert.equal(JSON.parse(refused.body).code, 'ruling_context_required', `context ${label}`);
    assert.equal(JSON.parse(refused.body).ok, false, `context ${label}`);
    assert.match(JSON.parse(refused.body).message, /20-400 chars, your own words/);
  }
  // ...and exactly 20 chars is accepted (the boundary is inside the window).
  const boundary = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(
    jsonReq({ text_verbatim: 'boundary', context: 'z'.repeat(20) }, { bearer: 'the-token' }), boundary, 'prog-one',
  ));
  assert.equal(boundary.status, 200, '20 chars is inside the window');
  assert.equal(dbModule.db.prepare('SELECT COUNT(*) AS n FROM program_rulings').get().n, beforeRefusals + 1,
    'the four refusals wrote nothing; only the 20-char filing landed');

  // The older text refusals still hold, now that a valid context is present.
  const missingText = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(
    jsonReq({ context: CTX }, { bearer: 'the-token' }), missingText, 'prog-one',
  ));
  assert.equal(missingText.status, 400);
  assert.equal(JSON.parse(missingText.body).code, 'ruling_text_required');

  const tooLong = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(
    jsonReq({ text_verbatim: 'x'.repeat(4001), context: CTX }, { bearer: 'the-token' }), tooLong, 'prog-one',
  ));
  assert.equal(tooLong.status, 400);
  assert.equal(JSON.parse(tooLong.body).code, 'ruling_text_too_long');

  // A program-scope ruling for a program that does not exist is a 404, never a ruling stored under a
  // scope nobody reads.
  const unknown = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(
    jsonReq({ text_verbatim: 'a ruling for nobody', context: CTX }, { bearer: 'the-token' }), unknown, 'prog-nope',
  ));
  assert.equal(unknown.status, 404);
  assert.equal(JSON.parse(unknown.body).code, 'program_not_found');
  assert.equal(JSON.parse(unknown.body).ok, false);
});

test('filed_by_session is the bearer-proven x-ctm-session-id header, even when the body claims another session', async () => {
  const dbModule = makeDbModule();
  programsApi.configure({ dbModule });
  const { handlePostRuling } = programsApi._handlers();

  const added = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(
    jsonReq(
      { text_verbatim: 'example ruling four', context: CTX, said_in_session: 'sess-somebody-else' },
      { bearer: 'the-token', session: 'sess-em' },
    ),
    added, 'prog-one',
  ));
  assert.equal(added.status, 200);
  const row = dbModule.db.prepare('SELECT * FROM program_rulings WHERE id = ?').get(JSON.parse(added.body).id);
  assert.equal(row.filed_by_session, 'sess-em', 'the header decides, never the body');
  assert.equal(row.said_in_session, 'sess-em', 'the legacy column keeps its name and carries the same value');
  assert.notEqual(row.said_in_session, 'sess-somebody-else', 'a body field may not claim another session');
  assert.equal(row.context, CTX, 'the filer\'s own words are stored');
  // The filer's rendered identity came from the session-identity resolver at FILE time (this fixture has no
  // ctm_sessions row, so the resolver's own `session <id8>` form is what a bare session reads).
  assert.match(row.filed_by_line, /^"session sess-em" \(session\)$/);
});

test('the ruling doors need the runtime bearer, exactly like the report door', async () => {
  const dbModule = makeDbModule();
  programsApi.configure({ dbModule });
  const { handlePostRuling, handlePostRulingRevoke } = programsApi._handlers();

  const unauthed = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(jsonReq({ text_verbatim: 'x' }), unauthed, 'prog-one'));
  assert.equal(unauthed.status, 401);
  assert.equal(JSON.parse(unauthed.body).error, 'caller_unauthenticated');

  const unauthedRevoke = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRulingRevoke(jsonReq({}), unauthedRevoke, 'rul_1'));
  assert.equal(unauthedRevoke.status, 401);
  // The fixture's program seeded the schema, so "nothing was written" is read off the ruling rows —
  // a refused request never reaches the store.
  assert.equal(dbModule.db.prepare('SELECT COUNT(*) AS n FROM program_rulings').get().n, 0,
    'a refused request never reached the store');
  assert.equal(dbModule.db.prepare('SELECT COUNT(*) AS n FROM programs').get().n, 1, 'and nothing else changed');
});

test('POST /api/programs/rulings/:id/revoke: 200 { ok, changes }, an unknown id is 404 ruling_not_found', async () => {
  const dbModule = makeDbModule();
  programsApi.configure({ dbModule });
  const { handlePostRuling, handlePostRulingRevoke } = programsApi._handlers();

  const added = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(
    jsonReq({ text_verbatim: 'example ruling one', context: CTX }, { bearer: 'the-token', session: 'sess-em' }), added, 'prog-one',
  ));
  const rulingId = JSON.parse(added.body).id;

  const revoked = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRulingRevoke(
    jsonReq({ reason: 'filed at wrong scope' }, { bearer: 'the-token', session: 'sess-em-puller' }), revoked, rulingId,
  ));
  assert.equal(revoked.status, 200);
  assert.deepEqual(JSON.parse(revoked.body), { ok: true, changes: 1 });
  const row = dbModule.db.prepare('SELECT * FROM program_rulings WHERE id = ?').get(rulingId);
  assert.equal(row.version, 2, 'the withdrawal took the scope\'s next version');
  // The withdrawal records the bearer-proven actor and the reason.
  assert.equal(row.revoked_by_session, 'sess-em-puller', 'the withdrawer is the header, never a body field');
  assert.equal(row.revoke_reason, 'filed at wrong scope');
  assert.ok(row.revoked_at, 'revoked_at is stamped');

  // A reason longer than 400 chars is CLIPPED, never refused (a reason is a sentence, not a transcript).
  const addedTwo = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(
    jsonReq({ text_verbatim: 'second', context: CTX }, { bearer: 'the-token' }), addedTwo, 'prog-one',
  ));
  const clipped = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRulingRevoke(
    jsonReq({ reason: 'r'.repeat(500) }, { bearer: 'the-token' }), clipped, JSON.parse(addedTwo.body).id,
  ));
  assert.equal(clipped.status, 200);
  assert.equal(dbModule.db.prepare('SELECT revoke_reason AS r FROM program_rulings WHERE id = ?')
    .get(JSON.parse(addedTwo.body).id).r.length, 400, 'clipped to 400');

  const again = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRulingRevoke(jsonReq({}, { bearer: 'the-token' }), again, rulingId));
  assert.equal(again.status, 200);
  assert.deepEqual(JSON.parse(again.body), { ok: true, changes: 0 }, 'a second revoke is not an error, just a no-op');

  const unknown = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRulingRevoke(jsonReq({}, { bearer: 'the-token' }), unknown, 'rul_nope'));
  assert.equal(unknown.status, 404);
  assert.equal(JSON.parse(unknown.body).code, 'ruling_not_found');

  const unknownProgram = responseRecorder();
  await withRuntimeToken('the-token', async () => handlePostRuling(
    jsonReq({ text_verbatim: 'a ruling for nobody', context: CTX }, { bearer: 'the-token' }), unknownProgram, 'prog-nope',
  ));
  assert.equal(unknownProgram.status, 404);
  assert.equal(JSON.parse(unknownProgram.body).code, 'program_not_found');
});

test('CTM_SUPER_AGENT=0 answers 404 on both ruling doors before the bearer check', async () => {
  programsApi.configure({ dbModule: makeDbModule() });
  const { handlePostRuling, handlePostRulingRevoke } = programsApi._handlers();
  const previous = process.env.CTM_SUPER_AGENT;
  process.env.CTM_SUPER_AGENT = '0';
  try {
    const add = responseRecorder();
    await handlePostRuling(jsonReq({ text_verbatim: 'x' }), add, 'prog-one');
    assert.equal(add.status, 404);
    assert.equal(JSON.parse(add.body).code, 'not_found');

    const revoke = responseRecorder();
    await handlePostRulingRevoke(jsonReq({}), revoke, 'rul_1');
    assert.equal(revoke.status, 404);
  } finally {
    if (previous === undefined) delete process.env.CTM_SUPER_AGENT;
    else process.env.CTM_SUPER_AGENT = previous;
  }
});

// --- the Claude hook notice path --------------------------------------------
//
// lib/api/ingress.js#workerNoticeBody appends ONE notice for a program member that is behind, and the
// seen version moves on the response's `finish` only. The hook is driven through its real entry point
// (handleClaudeHook); the response is a recorded EventEmitter so `finish`/`close` are explicit.

function hookDbModule() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  store.mutate('programMemberUpsert', {
    ctmSessionId: 'lead-9', programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  store.mutate('programRulingAdd', { scope: programId, textVerbatim: 'example ruling one', saidAt: '2026-11-05T01:00:00.000Z' });
  store.mutate('programRulingAdd', { scope: programId, textVerbatim: 'example ruling two', saidAt: '2026-11-05T01:00:01.000Z' });
  return {
    db, programId,
    dbModule: {
      dbFor: () => db,
      getDomainDb: () => db,
      programStoreMutate: (op, args) => store.mutate(op, args),
      listTerminalWorkerSessionsSince: () => [],
      getWorkerSession: () => null,
      updateWorkerSession: () => true,
      getSetting: (_key, def) => def,
      setSetting: () => {},
      flushWal: () => {},
    },
  };
}

function hookResponse({ emitFinish = true } = {}) {
  const res = new EventEmitter();
  res.status = 0;
  res.body = '';
  res.writeHead = function writeHead(status) { this.status = status; return this; };
  res.end = function end(body) {
    this.body = String(body || '');
    if (emitFinish) this.emit('finish');
    return this;
  };
  return res;
}

// A hook request as the real server hands one in (EventEmitter + data/end, localhost).
function sendHook(route, payload, res) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
  req.emit('data', Buffer.from(JSON.stringify(payload)));
  req.emit('end');
  return res;
}

function configureIngress(dbModule, extra = {}) {
  ingressApi.configure({
    isLocalhost: () => true,
    dbModule,
    telemetryReceiver: {
      hookClaude: extra.hookClaude || (() => undefined),
      hookCodexStop: () => {}, hookGemini: () => {},
      hookOpencode: () => {}, hookCursor: () => {}, handleLogs: () => {},
    },
    observeHookCwd: () => {},
    ...(extra.programPark ? { programPark: extra.programPark } : {}),
  });
}

test('a program member\'s Stop carries ONE ruling notice; the watermark advances on `finish` and the next Stop is empty', () => {
  const w = hookDbModule();
  configureIngress(w.dbModule);

  const first = sendHook('stop', { ctm_id: 'lead-9' }, hookResponse());
  // The hook notice carries the same `owner ruling …` sentences the drain renders. These
  // two rows are direct store writes (no filer), so each reads `said to not recorded`.
  const ids = w.db.prepare('SELECT id FROM program_rulings ORDER BY version ASC').all().map((row) => String(row.id));
  assert.deepEqual(JSON.parse(first.body), {
    notices: [{
      receipt_id: null,
      text: ['Owner rulings changed (v0→v2):',
        `+ ${activeRulingText({ id: ids[0], scopeName: 'program "Program One"', version: 1, text: 'example ruling one', saidAt: '01:00Z' })}`,
        `+ ${activeRulingText({ id: ids[1], scopeName: 'program "Program One"', version: 2, text: 'example ruling two', saidAt: '01:00Z' })}`,
      ].join('\n'),
    }],
  });
  assert.equal(memberRow(w.db, 'lead-9').rulings_seen_version, 2, 'the watermark moved with the finished response');

  const second = sendHook('stop', { ctm_id: 'lead-9' }, hookResponse());
  assert.equal(second.body, '{}', 'nothing behind: the body is the plain empty object');
});

test('a response that CLOSES before `finish` leaves the watermark unchanged, and the delta comes back', () => {
  const w = hookDbModule();
  configureIngress(w.dbModule);

  const closed = sendHook('stop', { ctm_id: 'lead-9' }, hookResponse({ emitFinish: false }));
  assert.equal(JSON.parse(closed.body).notices.length, 1, 'the notice was rendered');
  closed.emit('close');
  assert.equal(memberRow(w.db, 'lead-9').rulings_seen_version, 0, 'a closed response did not deliver anything');

  const retry = sendHook('stop', { ctm_id: 'lead-9' }, hookResponse());
  assert.match(JSON.parse(retry.body).notices[0].text, /^Owner rulings changed \(v0→v2\):/);
  assert.equal(memberRow(w.db, 'lead-9').rulings_seen_version, 2);
});

test('a NON-member\'s Stop body is byte-identical to the no-rulings answer, with zero writes', () => {
  const w = hookDbModule();
  configureIngress(w.dbModule);
  const before = w.db.prepare('SELECT COUNT(*) AS n FROM program_members').get().n;

  for (const route of ['stop', 'PostToolUse']) {
    const res = sendHook(route, { ctm_id: 'lead-nobody' }, hookResponse());
    assert.equal(res.body, '{}', `${route} for a stranger`);
  }
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_members').get().n, before, 'no membership row was invented');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_rulings').get().n, 2);
});

test('the hook path is a silent no-op on a CTM whose program tables do not exist', () => {
  const raw = new Database(':memory:');
  OPEN_DBS.push(raw);
  configureIngress({
    dbFor: () => raw, getDomainDb: () => raw,
    programStoreMutate: () => { throw new Error('no program store'); },
    listTerminalWorkerSessionsSince: () => [], getWorkerSession: () => null, updateWorkerSession: () => true,
  });
  const res = sendHook('stop', { ctm_id: 'lead-9' }, hookResponse());
  assert.equal(res.body, '{}');
  const tables = raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'program_%'").get().n;
  assert.equal(tables, 0, 'no program table was created by a hook read');
});

// --- the park / re-seat path on the Stop hook ------------------
//
// lib/api/ingress.js#maybeCompactParkedLane fires the park decision from the SAME Stop the notice body
// already answers: DETACHED, so the response is decided before the promise chain runs and every
// failure is REPORTed (console.error) rather than raised. The park module's marks are process-local,
// so every test here resets them first.

const parkModule = require('../lib/program/park');

// One program with one live TL lane (so the session IS a program lane, never the EM).
function laneWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const programId = store.mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-old', title: 'Lane Old', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'do the work', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: 'sess-tl',
    harness: 'claude-code', createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  store.mutate('programMemberUpsert', {
    ctmSessionId: 'sess-tl', programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  return {
    db, programId, ticketId,
    dbModule: {
      dbFor: () => db,
      getDomainDb: () => db,
      programStoreMutate: (op, args) => store.mutate(op, args),
      listTerminalWorkerSessionsSince: () => [],
      getWorkerSession: () => null,
      updateWorkerSession: () => true,
    },
  };
}

// The caller's read pool + idle gate, each call recorded. lastParkedCacheRead answers
// the LEAD's own newest call as `{cacheRead, ts}` (or null), and the wiring passes the owner hold.
function parkDeps({ cacheRead = 300000, ts = null, submitPrompt = () => Promise.resolve({ ok: true }), lastCompaction = null, isIdle = () => true, ownerHoldOf = null } = {}) {
  const calls = { cacheRead: [], compaction: [] };
  return {
    calls,
    deps: {
      lastParkedCacheRead: (sessionId) => { calls.cacheRead.push(sessionId); return cacheRead === null ? null : { cacheRead, ts }; },
      lastCompaction: (sessionId) => { calls.compaction.push(sessionId); return typeof lastCompaction === 'function' ? lastCompaction(sessionId) : lastCompaction; },
      openWaits: () => [],
      isIdle,
      submitPrompt,
      ...(ownerHoldOf ? { ownerHoldOf } : {}),
    },
  };
}

// The park action is detached: its promise chain is all-microtask here (sync fake deps), so a few macrotask turns
// drain it without ever reading the wall clock for a decision.
async function settle(times = 6) {
  for (let index = 0; index < times; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('a program lane Stop submits exactly ONE /compact and the notice body is unchanged', async () => {
  parkModule._resetForTests();
  const w = laneWorld();
  const submits = [];
  const programPark = parkDeps({ submitPrompt: (args) => { submits.push(args); return Promise.resolve({ ok: true }); } });
  configureIngress(w.dbModule, { programPark: programPark.deps });

  const res = sendHook('stop', { ctm_id: 'sess-tl', prompt_id: 'turn-1' }, hookResponse());
  assert.equal(res.body, '{}', 'the notice body is the plain empty object');
  await settle();

  assert.equal(programPark.calls.cacheRead.length, 1, 'the caller\'s read pool was consulted for this session');
  assert.deepEqual(programPark.calls.cacheRead, ['sess-tl']);
  assert.equal(submits.length, 1, 'one /compact per park');
  assert.equal(submits[0].sessionId, 'sess-tl');
  assert.match(submits[0].text, /^\/compact Focus: lane lane-old \(lane_/, 'the focus line names the lane, not the EM');
  assert.equal(submits[0].clientMessageId, 'park-compact-sess-tl:turn-1');

  // The SAME park signalled again is a no-op (one action per park).
  const again = sendHook('stop', { ctm_id: 'sess-tl', prompt_id: 'turn-1' }, hookResponse());
  await settle();
  assert.equal(again.body, '{}');
  assert.equal(submits.length, 1, 'a repeated park signal never submits twice');
});

test('a STALE Stop is not a park — no read, no submit', async () => {
  parkModule._resetForTests();
  const w = laneWorld();
  const submits = [];
  const programPark = parkDeps({ submitPrompt: (args) => { submits.push(args); return Promise.resolve({ ok: true }); } });
  configureIngress(w.dbModule, { programPark: programPark.deps, hookClaude: () => ({ stale: true }) });

  const res = sendHook('stop', { ctm_id: 'sess-tl', prompt_id: 'turn-1' }, hookResponse());
  await settle();

  assert.equal(res.body, '{}');
  assert.equal(programPark.calls.cacheRead.length, 0, 'a stale Stop never reaches the read pool');
  assert.equal(submits.length, 0);
});

test('with no programPark deps the Stop hook is byte-identical to the answer without park wiring', async () => {
  parkModule._resetForTests();
  const w = laneWorld();
  configureIngress(w.dbModule); // no programPark

  const stop = sendHook('stop', { ctm_id: 'sess-tl', prompt_id: 'turn-1' }, hookResponse());
  await settle();
  assert.equal(stop.body, '{}');

  // A non-stop route is untouched as well.
  const tool = sendHook('PostToolUse', { ctm_id: 'sess-tl' }, hookResponse());
  assert.equal(tool.body, '{}');
});

test('a rejecting park dep is REPORTed and the hook still answers', async () => {
  parkModule._resetForTests();
  const w = laneWorld();
  const programPark = parkDeps({ submitPrompt: () => Promise.reject(new Error('submit refused')) });
  configureIngress(w.dbModule, { programPark: programPark.deps });

  const errors = [];
  const originalError = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  try {
    const res = sendHook('stop', { ctm_id: 'sess-tl', prompt_id: 'turn-1' }, hookResponse());
    assert.equal(res.body, '{}', 'the hook answered before the detached chain ran');
    await settle();
  } finally {
    console.error = originalError;
  }

  assert.equal(errors.length, 1, 'exactly one REPORT line');
  assert.match(errors[0], /\[program-park\] parked-lane compaction failed: submit refused/);
});

test('once a recorded compaction lands and the lane is still above the log threshold, the Stop hook logs compact_ineffective and re-seats nothing', async () => {
  parkModule._resetForTests();
  const w = laneWorld();
  const submits = [];
  const now = Date.now();
  let marker = null;
  const programPark = parkDeps({
    submitPrompt: (args) => { submits.push(args); return Promise.resolve({ ok: true }); },
    ts: now + 20000, // the lead's own newest call is ordered AFTER the boundary
    lastCompaction: () => marker,
  });
  configureIngress(w.dbModule, { programPark: programPark.deps });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  try {
    sendHook('stop', { ctm_id: 'sess-tl', prompt_id: 'turn-1' }, hookResponse());
    await settle();
    assert.equal(submits.length, 1, 'first park: one /compact');

    // CTM recorded the compaction after our submit; the lane is still above the log threshold.
    marker = { at: now + 10000, postTokens: 90000 };
    sendHook('stop', { ctm_id: 'sess-tl', prompt_id: 'turn-2' }, hookResponse());
    await settle();
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(warnings.filter((line) => line.includes('compact_ineffective')).length, 1, 'one log line for the failed compaction');
  assert.match(warnings.find((line) => line.includes('compact_ineffective')), /^\[program-park\] compact_ineffective lane=sess-tl post_tokens=90000 cache_read=300000$/);
  assert.equal(submits.length, 1, 'a compact_ineffective park does not also /compact');
});

test('the Stop-hook park path reads the owner hold — a held lane is never compacted', async () => {
  parkModule._resetForTests();
  const w = laneWorld();
  const submits = [];
  const programPark = parkDeps({
    submitPrompt: (args) => { submits.push(args); return Promise.resolve({ ok: true }); },
    ownerHoldOf: () => ({ at: Date.now(), client: 'browser', kind: 'interrupt', heldCount: 1 }),
  });
  configureIngress(w.dbModule, { programPark: programPark.deps });

  const res = sendHook('stop', { ctm_id: 'sess-tl', prompt_id: 'turn-held' }, hookResponse());
  await settle();

  assert.equal(res.body, '{}');
  assert.equal(programPark.calls.cacheRead.length, 1, 'the reading was taken; the hold then refused');
  assert.equal(submits.length, 0, 'a held lane is never compacted (ingress passes ownerHoldOf)');
});

test('a Stop with no prompt_id still gets its own park identity (never a constant)', async () => {
  parkModule._resetForTests();
  const w = laneWorld();
  const ids = [];
  let attempt = 0;
  const programPark = parkDeps({
    submitPrompt: (args) => {
      ids.push(args.clientMessageId);
      attempt += 1;
      return attempt === 1 ? Promise.reject(new Error('refused')) : Promise.resolve({ ok: true });
    },
  });
  configureIngress(w.dbModule, { programPark: programPark.deps });

  const originalError = console.error;
  console.error = () => {};
  try {
    sendHook('stop', { ctm_id: 'sess-tl', transcript_path: '/t.jsonl' }, hookResponse());
    await settle();
    sendHook('stop', { ctm_id: 'sess-tl', transcript_path: '/t.jsonl' }, hookResponse());
    await settle();
  } finally {
    console.error = originalError;
  }

  assert.equal(ids.length, 2, 'the retry acted (the refused park performed nothing)');
  assert.equal(ids[0], 'park-compact-sess-tl:_t.jsonl:1');
  assert.equal(ids[1], 'park-compact-sess-tl:_t.jsonl:2');
  assert.notEqual(ids[0], ids[1], 'the identity is monotonic, not a constant a retry could replay');
});
