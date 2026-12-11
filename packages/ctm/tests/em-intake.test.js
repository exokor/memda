'use strict';

// @test-inputs: ../lib/program/em-intake.js ../lib/program/membership.js ../lib/api/ingress.js ../lib/storage/program-store.js

// Acceptance for the INTAKE half of the lane-or-here decision: the work skills, the
// role gate, and the never-throws pin.
//
// THE CONTRACT: a prompt in a program EM session whose first token is a work skill
// (`/design-doc`, `/ctm:delegate`, `/delegate`, `/tl-commit`, `/box-gate`, and their `$` forms) gets
// ONE additional-context line restating the lane-or-here decision — at intake, before any work starts.
// Nothing is refused and no other response field changes: a non-EM session, a prompt that names no work
// skill, and any fault at all leave the hook's answer exactly what it was.
//
// Two layers, both here: the pure rule (`emIntakeLine`) and the hook wiring (`composeEmIntakeNotice`,
// whose call site is lib/api/ingress.js's `handleClaudeHook`), the second driven through its REAL entry
// point with a recorded EventEmitter response, exactly as tests/lead-work-notice.test.js does.
//
// Tier: unit. The program membership is a REAL program store over an in-memory SQLite handle (the same
// fixture tests/program-membership.test.js builds), the clock and the delivery sinks are injected, and
// no session, port, runner or CTM process is involved. Hygiene: the handle is closed in
// `test.after`, nothing is written inside the repository.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Database = require('better-sqlite3');

const emIntake = require('../lib/program/em-intake');
const ingressApi = require('../lib/api/ingress');
const { createProgramStore } = require('../lib/storage/program-store');

const OPEN_DBS = [];

test.after(() => {
  for (const db of OPEN_DBS) { try { db.close(); } catch { /* best-effort */ } }
  emIntake._resetForTests();
});

const EM_SESSION = 'sess-em-1';
const TL_SESSION = 'sess-tl-1';
const PLAIN_SESSION = 'sess-plain-1';
const SKILL_PROMPT = '/design-doc x';

/** A REAL program store on an in-memory handle: one program, one EM, one TL lane. */
function programWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const programId = store.mutate('programCreate', {
    slug: 'prog-intake', title: 'Program Intake', emCtmSessionId: EM_SESSION,
    charterJson: JSON.stringify({ goal_md: 'ship', repos: [{ root: '/repo/a' }], max_lanes: 4 }),
    createdAt: '2026-11-19T00:00:00.000Z',
  }).id;
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo/a', ctmSessionId: TL_SESSION,
    harness: 'claude-code', createdAt: '2026-11-19T00:00:00.000Z',
  }).ticket_id;
  store.mutate('programMemberUpsert', { ctmSessionId: TL_SESSION, programId, role: 'tl', ticketId, joinedAt: '2026-11-19T00:00:00.000Z' });
  store.mutate('programMemberUpsert', { ctmSessionId: EM_SESSION, programId, role: 'em', ticketId: null, joinedAt: '2026-11-19T00:00:00.000Z' });
  return { db, programId, ticketId, dbModule: { dbFor: () => db, getDomainDb: () => db } };
}

/** The injected reader every module-level case uses: "this session is a program EM". */
const emReader = () => ({ programId: 'p1', label: 'P', role: 'em', ticketId: null, laneSlug: null, charterRepos: [] });

// ── exactly the work skills, in both spellings ─────────────────────────────────────────────

test('the work skills match in the / and $ forms; a prose prompt and /design-docs do not', async () => {
  const deps = { programContextFor: emReader };
  const matching = ['/design-doc x', '$tl-commit', '/ctm:delegate foo', '/box-gate', '/delegate', '  /design-doc'];
  for (const prompt of matching) {
    assert.equal(await emIntake.emIntakeLine(EM_SESSION, prompt, deps), emIntake.EM_INTAKE_LINE, `${JSON.stringify(prompt)} matches`);
  }
  const refusals = ['please design this', '/design-docs', '/design-document x', 'design-doc x', 'see /design-doc', '', '/design', '/tl-commits x'];
  for (const prompt of refusals) {
    assert.equal(await emIntake.emIntakeLine(EM_SESSION, prompt, deps), null, `${JSON.stringify(prompt)} does not match`);
  }
  // The `\b` is what keeps `/design-docs` out: a longer WORD is not the skill — but a non-word
  // character right after it (a space, or `section:foo`'s own colon) is a boundary and does match.
  assert.equal(await emIntake.emIntakeLine(EM_SESSION, '/ctm:delegate:foo', deps), emIntake.EM_INTAKE_LINE);
});

test('the line is the decision\'s sentence, verbatim, and names both branches of the decision', () => {
  assert.equal(
    emIntake.EM_INTAKE_LINE,
    'Program EM: this is a work skill. Decide in one line before starting — "Lane: <slug>"'
      + ' (memda_program_lane_create, the request and this skill in the brief) or "Here: <reason>".',
  );
});

// ── the role gate ──────────────────────────────────────────────────────────────────────────

test('the line is for a program EM only — a TL, a plain session and an empty id get null', async () => {
  assert.equal(await emIntake.emIntakeLine(EM_SESSION, SKILL_PROMPT, { programContextFor: emReader }), emIntake.EM_INTAKE_LINE);
  const tlReader = () => ({ programId: 'p1', label: 'P', role: 'tl', ticketId: 't1', laneSlug: 'lane-one', charterRepos: [] });
  assert.equal(await emIntake.emIntakeLine(TL_SESSION, SKILL_PROMPT, { programContextFor: tlReader }), null, 'a lane TL is not the intake reader');
  assert.equal(await emIntake.emIntakeLine(PLAIN_SESSION, SKILL_PROMPT, { programContextFor: () => null }), null, 'a non-program session is untouched');
  assert.equal(await emIntake.emIntakeLine('', SKILL_PROMPT, { programContextFor: emReader }), null);
  // No membership anywhere (a CTM with no program tables, or no db at all): "not a program EM".
  assert.equal(await emIntake.emIntakeLine(EM_SESSION, SKILL_PROMPT, {}), null);
  assert.equal(await emIntake.emIntakeLine(EM_SESSION, SKILL_PROMPT, { db: null }), null);
});

test('the role read goes through the REAL membership reader when the caller injects none', async () => {
  const world = programWorld();
  assert.equal(await emIntake.emIntakeLine(EM_SESSION, SKILL_PROMPT, { dbModule: world.dbModule }), emIntake.EM_INTAKE_LINE);
  assert.equal(await emIntake.emIntakeLine(TL_SESSION, SKILL_PROMPT, { dbModule: world.dbModule }), null);
  assert.equal(await emIntake.emIntakeLine(PLAIN_SESSION, SKILL_PROMPT, { dbModule: world.dbModule }), null);
});

// ── never throws ───────────────────────────────────────────────────────────────────────────

test('a THROWING membership read resolves null — the promise never rejects', async () => {
  const throwing = { programContextFor: () => { throw new Error('program read failed'); } };
  await assert.doesNotReject(() => emIntake.emIntakeLine(EM_SESSION, SKILL_PROMPT, throwing));
  assert.equal(await emIntake.emIntakeLine(EM_SESSION, SKILL_PROMPT, throwing), null);
  // ... and a db module whose routing read throws is "not a program session" too (membership.js).
  const badModule = { dbModule: { dbFor: () => { throw new Error('no such domain'); }, getDomainDb: () => { throw new Error('nope'); } } };
  assert.equal(await emIntake.emIntakeLine(EM_SESSION, SKILL_PROMPT, badModule), null);
  // A malformed prompt is not a throw either.
  for (const prompt of [null, undefined, 7, {}, []]) {
    assert.equal(await emIntake.emIntakeLine(EM_SESSION, prompt, { programContextFor: emReader }), null);
  }
});

// ── the hook wiring (composeEmIntakeNotice) ───────────────────────────────────────────────────────

function userPromptSubmitPayload(sessionId, { promptHead = SKILL_PROMPT, extra = {} } = {}) {
  return { ctm_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt_id: 'p-intake-1', prompt_head: promptHead, ...extra };
}

function noticesOf(body) {
  return body && Array.isArray(body.notices) ? body.notices.map((n) => n.text) : [];
}

test('the wiring appends the line once, as the LAST notice, for an EM prompt that opens with a work skill', async () => {
  const payload = userPromptSubmitPayload(EM_SESSION);
  const body = { notices: [{ receipt_id: 'r1', text: 'an earlier notice' }] };
  const composed = await emIntake.composeEmIntakeNotice(payload, body, { programContextFor: emReader });
  assert.deepEqual(noticesOf(composed), ['an earlier notice', emIntake.EM_INTAKE_LINE]);
  assert.equal(composed.notices.length, 2, 'exactly one line is added');
  assert.equal(composed.notices[1].receipt_id, null, 'nothing is acknowledged by delivering the line');
  assert.deepEqual(body.notices, [{ receipt_id: 'r1', text: 'an earlier notice' }], 'the input body is never mutated');
});

test('the wiring is SYNCHRONOUS and byte-identical for every case that adds nothing', () => {
  for (const session of [TL_SESSION, PLAIN_SESSION]) {
    const payload = userPromptSubmitPayload(session);
    const body = { notices: [{ receipt_id: 'r1', text: 'x' }] };
    // The role read says "not an EM" for this session: the body is returned by IDENTITY, synchronously.
    const reader = (id) => (id === EM_SESSION ? emReader() : null);
    assert.equal(emIntake.composeEmIntakeNotice(payload, body, { programContextFor: reader }), body, session);
  }
  // A prompt that names no work skill, and every other event, are untouched — including when the
  // payload carries no `prompt_head` at all (an older wrapper, or any non-prompt route).
  assert.equal(emIntake.composeEmIntakeNotice(userPromptSubmitPayload(EM_SESSION, { promptHead: 'please design this' }), {}, { programContextFor: emReader }).notices, undefined);
  assert.equal(emIntake.composeEmIntakeNotice({ ctm_id: EM_SESSION, hook_event_name: 'PostToolUse', prompt_head: SKILL_PROMPT }, {}, { programContextFor: emReader }).notices, undefined);
  assert.equal(emIntake.composeEmIntakeNotice({ ctm_id: EM_SESSION, hook_event_name: 'UserPromptSubmit' }, {}, { programContextFor: emReader }).notices, undefined);
  assert.equal(emIntake.composeEmIntakeNotice(null, {}, { programContextFor: emReader }).notices, undefined);
});

test('a throwing membership read through the wiring leaves the body EXACTLY as it was', async () => {
  const payload = userPromptSubmitPayload(EM_SESSION);
  const body = { notices: [{ receipt_id: 'r1', text: 'x' }] };
  const composed = await emIntake.composeEmIntakeNotice(payload, body, { programContextFor: () => { throw new Error('boom'); } });
  assert.deepEqual(composed, body);
  // A body that is itself an in-flight promise (the memory notice's own composition) is awaited.
  const pending = Promise.resolve({ notices: [] });
  const fromPromise = await emIntake.composeEmIntakeNotice(payload, pending, { programContextFor: emReader });
  assert.deepEqual(noticesOf(fromPromise), [emIntake.EM_INTAKE_LINE]);
});

// ── the role gate at the hook's REAL entry point ──────────────────────────────────────────────────────────

function hookDbModule(program) {
  return {
    ...program.dbModule,
    getWorkerSession: () => null,
    getSetting: (_key, def) => def,
    flushWal: () => {},
  };
}

function hookResponse() {
  const res = new EventEmitter();
  res.writeHead = function writeHead(status) { this.status = status; return this; };
  res.end = function end(body) { this.body = String(body || ''); this.emit('finish'); return this; };
  return res;
}

function configureHookIngress(program) {
  ingressApi.configure({
    isLocalhost: () => true,
    dbModule: program ? hookDbModule(program) : { getWorkerSession: () => null },
    telemetryReceiver: {
      hookClaude: () => undefined,
      hookCodexStop: () => {}, hookGemini: () => {}, hookOpencode: () => {}, hookCursor: () => {}, handleLogs: () => {},
    },
    observeHookCwd: () => {},
    recordSessionDiagnostic: () => {},
  });
}

/** Drive the REAL Claude hook route and resolve once the response was written. */
function sendHook(payload) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  const res = hookResponse();
  const done = new Promise((resolve) => res.once('finish', resolve));
  ingressApi.handleClaudeHook(req, res, new URL('http://localhost/hook/claude/start'));
  req.emit('data', Buffer.from(JSON.stringify(payload)));
  req.emit('end');
  return done.then(() => res);
}

test('a UserPromptSubmit work skill from an EM session answers with the intake line once', async () => {
  const world = programWorld();
  configureHookIngress(world);
  const res = await sendHook(userPromptSubmitPayload(EM_SESSION));
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(noticesOf(body), [emIntake.EM_INTAKE_LINE], 'exactly the one intake line');
  assert.equal(noticesOf(body).filter((text) => text === emIntake.EM_INTAKE_LINE).length, 1, 'and it appears exactly once');
});

test('the same prompt from a TL session or a non-program session carries no notice', async () => {
  const world = programWorld();
  for (const session of [TL_SESSION, PLAIN_SESSION]) {
    configureHookIngress(world);
    const body = JSON.parse((await sendHook(userPromptSubmitPayload(session))).body);
    assert.equal(body.notices, undefined, `${session} carries nothing`);
  }
});

test('a non-work-skill prompt in an EM session is byte-identical to today', async () => {
  const world = programWorld();
  configureHookIngress(world);
  const withSkill = JSON.parse((await sendHook(userPromptSubmitPayload(EM_SESSION))).body);
  configureHookIngress(world);
  const withoutSkill = JSON.parse((await sendHook(userPromptSubmitPayload(EM_SESSION, { promptHead: 'please design this' }))).body);
  // The EM's own session is the reader on every other field: only the notice half differs.
  assert.equal(withoutSkill.notices, undefined, 'no work skill, no notice');
  assert.deepEqual(Object.keys(withoutSkill), Object.keys(withSkill).filter((key) => key !== 'notices'));
  assert.equal(withSkill.notices.length, 1);
});

test('an unreadable program read through the real hook route changes nothing', async () => {
  // No program tables and no db at all: the read answers "not a program EM" and the response is the
  // one an ordinary session gets (an empty body — nothing was added by this module).
  configureHookIngress(null);
  const body = JSON.parse((await sendHook(userPromptSubmitPayload(EM_SESSION))).body);
  assert.deepEqual(body, {});
  // And the same prompt does not depend on the private recall query being present: it is absent here.
  assert.equal('memory_query' in userPromptSubmitPayload(EM_SESSION), false);
});
