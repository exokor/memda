'use strict';

// The client carries the owner's
// "start the same session here" choice to CTM. `continue_locally` is sent only when the
// caller passed `continueLocally: true`; every other value leaves the body exactly as it was
// before.
//
// The sa-open-owner-questions design
// appends the three owner-question calls here too. Pure unit test: stubs global.fetch (the
// one stub CTM every call in this file runs against — no network, no ports, so the file stays in the
// unit tier) and records the wire request the client builds.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ctmContextClient = require('../memory/ctm-context-client');

let originalFetch;
let savedEnv;
let requests;
let fetchReply;

const OK_REPLY = { ok: true, status: 200, text: JSON.stringify({ ok: true, ticket_id: 'tkt-1' }) };

beforeEach(() => {
  originalFetch = global.fetch;
  savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
  process.env.CTM_API_BASE_URL = 'http://ctm-context-client-program-adopt.test';
  delete process.env.CTM_TOKEN;
  requests = [];
  fetchReply = OK_REPLY;
  global.fetch = async (url, init) => {
    const raw = init && init.body;
    requests.push({
      url: String(url),
      method: init && init.method,
      // The header object the client handed the transport, verbatim (its own casing): this is what
      // CTM's lib/api/programs.js#callerSessionIdOf reads as `X-CTM-Session-Id`.
      headers: { ...((init && init.headers) || {}) },
      body: typeof raw === 'string' && raw ? JSON.parse(raw) : undefined,
    });
    return {
      ok: fetchReply.ok,
      status: fetchReply.status,
      statusText: String(fetchReply.status),
      async text() { return fetchReply.text; },
    };
  };
  ctmContextClient.resetApiState();
});

afterEach(() => {
  global.fetch = originalFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const BASE = { callerSessionId: 'em-1', programId: 'prg_1', ctmSessionId: 'sess-b', laneSlug: 'lane-b', laneClass: 'impl', scopeMd: 'scope' };

test('continueLocally:true reaches CTM as continue_locally:true on the adopt body', async () => {
  await ctmContextClient.programAdopt({ ...BASE, continueLocally: true });
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/api\/programs\/prg_1\/adopt$/);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].body.continue_locally, true);
  assert.equal(requests[0].body.ctm_session_id, 'sess-b');
});

test('without the owner choice the body carries no continue_locally key at all', async () => {
  for (const value of [undefined, false, 'true', 1]) {
    requests = [];
    await ctmContextClient.programAdopt({ ...BASE, continueLocally: value });
    assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'continue_locally'), false, `value ${String(value)}`);
    assert.deepEqual(requests[0].body, { ctm_session_id: 'sess-b', lane_slug: 'lane-b', lane_class: 'impl', scope_md: 'scope' });
  }
});

// ---------------------------------------------------------------------------------------------------
// The lane-duplicate-session-reseat design
// defines the REBIND mode. `ticket_id`, `reason` and `expected_ctm_session_id` ride the adopt body
// only when the caller set them — a rebind names an EXISTING lane, so no `lane_slug`/`lane_class`
// are sent — and an ordinary adopt stays byte-identical (the same conditional-forwarding contract
// pinned for continue_locally).

test('the rebind fields reach CTM as snake_case on the adopt body', async () => {
  await ctmContextClient.programAdopt({
    callerSessionId: 'em-1', programId: 'prg_1', ctmSessionId: 'sess-a',
    ticketId: 'lane_1', reason: 'keep the original', expectedCtmSessionId: 'sess-b',
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.match(requests[0].url, /\/api\/programs\/prg_1\/adopt$/);
  assert.deepEqual(requests[0].body, {
    ctm_session_id: 'sess-a', ticket_id: 'lane_1', reason: 'keep the original', expected_ctm_session_id: 'sess-b',
  });
});

test('an unset rebind field adds no key at all (and an ordinary adopt keeps its old body)', async () => {
  await ctmContextClient.programAdopt({ callerSessionId: 'em-1', programId: 'prg_1', ctmSessionId: 'sess-a', ticketId: 'lane_1', reason: 'keep it' });
  assert.deepEqual(requests[0].body, { ctm_session_id: 'sess-a', ticket_id: 'lane_1', reason: 'keep it' });
  for (const key of ['expected_ctm_session_id', 'lane_slug', 'lane_class', 'scope_md']) {
    assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, key), false, key);
  }

  requests = [];
  await ctmContextClient.programAdopt({ ...BASE, ticketId: undefined, reason: undefined, expectedCtmSessionId: undefined });
  assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'ticket_id'), false);
  assert.deepEqual(requests[0].body, { ctm_session_id: 'sess-b', lane_slug: 'lane-b', lane_class: 'impl', scope_md: 'scope' });
});

// ---------------------------------------------------------------------------------------------------
// The sa-open-owner-questions design
// covers the three owner-question calls — open, close, list — driven against the stub CTM. Three
// properties are pinned on the wire: the method + path + JSON body the route specifies, the caller header
// sent EXACTLY as the program doors send it (CTM reads `X-CTM-Session-Id`, so a different spelling —
// or the identity in the body instead — would be a different identity), and the error shape: a CTM
// body becomes an Error whose message starts with the CTM code.

/** The CTM answer every call in the next block runs against (status + parsed body). */
function useStub({ status = 200, json = { ok: true } } = {}) {
  requests = [];
  fetchReply = { ok: status >= 200 && status < 300, status, text: JSON.stringify(json) };
}

/** The `X-CTM-Session-Id` [name, value] pairs the client sent, with the casing it used. */
function callerRawPairs(captured) {
  return Object.entries(captured.headers).filter(([name]) => name.toLowerCase() === 'x-ctm-session-id');
}

function callerHeaderValues(captured) {
  return callerRawPairs(captured).map(([, value]) => value);
}

test('open POSTs /api/owner-questions with { question, how_to_answer }', async () => {
  useStub({ status: 201, json: { question: { id: 'oq_1a2b3c4d5e6f7a8b', state: 'open' }, reused: false } });

  const answer = await ctmContextClient.ownerQuestionOpen({
    callerSessionId: 'sess-em',
    question: 'Should I run the read-only check before the refactor?',
    howToAnswer: 'say "go"',
  });

  assert.equal(answer.reused, false);
  assert.equal(answer.question.id, 'oq_1a2b3c4d5e6f7a8b');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'http://ctm-context-client-program-adopt.test/api/owner-questions');
  assert.deepEqual(requests[0].body, {
    question: 'Should I run the read-only check before the refactor?',
    how_to_answer: 'say "go"',
  });
  assert.deepEqual(callerRawPairs(requests[0]), [['X-CTM-Session-Id', 'sess-em']]);
});

test('an unmentioned answer form is left off the body (exactly { question })', async () => {
  useStub({ status: 201, json: { question: { id: 'oq_1' }, reused: true } });

  const answer = await ctmContextClient.ownerQuestionOpen({ callerSessionId: 'sess-em', question: 'A question long enough to be valid' });

  assert.equal(answer.reused, true);
  assert.deepEqual(requests[0].body, { question: 'A question long enough to be valid' });
  assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'how_to_answer'), false);
});

test('close POSTs /api/owner-questions/:id/close with { state, owner_words, reason }', async () => {
  useStub({ status: 200, json: { question: { id: 'oq_1a2b3c4d5e6f7a8b', state: 'answered' } } });

  await ctmContextClient.ownerQuestionClose({
    callerSessionId: 'sess-em',
    questionId: 'oq_1a2b3c4d5e6f7a8b',
    state: 'answered',
    ownerWords: 'yes, do all of them',
  });

  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'http://ctm-context-client-program-adopt.test/api/owner-questions/oq_1a2b3c4d5e6f7a8b/close');
  assert.deepEqual(requests[0].body, { state: 'answered', owner_words: 'yes, do all of them' });
  assert.deepEqual(callerHeaderValues(requests[0]), ['sess-em']);

  // A withdrawal carries its reason on the same route; the id is URL-encoded.
  useStub({ status: 200, json: { question: { id: 'oq_/x y', state: 'withdrawn' } } });
  await ctmContextClient.ownerQuestionClose({ callerSessionId: 'sess-em', questionId: 'oq_/x y', state: 'withdrawn', reason: 'no longer needed' });
  assert.equal(requests[0].url, 'http://ctm-context-client-program-adopt.test/api/owner-questions/oq_%2Fx%20y/close');
  assert.deepEqual(requests[0].body, { state: 'withdrawn', reason: 'no longer needed' });
});

test('list GETs /api/owner-questions/mine with the caller header and no body', async () => {
  useStub({ status: 200, json: { questions: [{ id: 'oq_1' }], pending_grants: [{ id: 'g_1', action: 'git_push' }] } });

  const answer = await ctmContextClient.ownerQuestionsMine({ callerSessionId: 'sess-em' });

  assert.equal(answer.questions.length, 1);
  assert.equal(answer.pending_grants[0].action, 'git_push');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, 'http://ctm-context-client-program-adopt.test/api/owner-questions/mine');
  assert.equal(requests[0].body, undefined, 'a read carries no body');
  assert.deepEqual(callerHeaderValues(requests[0]), ['sess-em']);
});

test('the caller header is sent exactly as the program doors send it', async () => {
  useStub();

  await ctmContextClient.programRulingAdd({ callerSessionId: 'sess-em', programId: 'prg_1', scope: 'global', textVerbatim: 'do it' });
  const programDoor = callerRawPairs(requests[0]);

  requests = [];
  await ctmContextClient.ownerQuestionsMine({ callerSessionId: 'sess-em' });

  // The same header name (exact casing) and the same single value as the program doors send.
  assert.deepEqual(callerRawPairs(requests[0]), programDoor, 'the same header as program_ruling_add, name and value');
  assert.deepEqual(callerRawPairs(requests[0]), [['X-CTM-Session-Id', 'sess-em']]);
  // …and the identity is never smuggled into the request body instead.
  assert.deepEqual(Object.keys(requests[0].body || {}), []);
});

test('a CTM error body surfaces as an Error whose message starts with the CTM code', async () => {
  useStub({ status: 422, json: { code: 'owner_words_unverified', detail: 'x' } });

  await assert.rejects(
    () => ctmContextClient.ownerQuestionClose({ callerSessionId: 'sess-em', questionId: 'oq_1', state: 'answered', ownerWords: 'not the owner' }),
    (error) => {
      assert.match(error.message, /^owner_words_unverified/);
      assert.equal(error.message, 'owner_words_unverified: x');
      assert.equal(error.code, 'owner_words_unverified');
      assert.equal(error.status, 422);
      return true;
    },
  );
  assert.equal(requests[0].url, 'http://ctm-context-client-program-adopt.test/api/owner-questions/oq_1/close');
  assert.deepEqual(requests[0].body, { state: 'answered', owner_words: 'not the owner' });

  // The `{ error, detail }` spelling of the same contract.
  useStub({ status: 409, json: { error: 'not_open', detail: 'already closed' } });
  await assert.rejects(
    () => ctmContextClient.ownerQuestionOpen({ callerSessionId: 'sess-em', question: 'Should I run the read-only check?' }),
    (error) => {
      assert.match(error.message, /^not_open/);
      assert.equal(error.message, 'not_open: already closed');
      return true;
    },
  );
});

// This client is the only wire between
// packages/agent/lib/program-tools.js#executeProgramReport — which already reads defaultChoice, blocking,
// blockingReason, decision and withdrawQuestionIds off the tool args — and CTM's report route,
// whose parser (lib/api/programs/parts/02-handle-post.js, lib/program/report.js) reads `default`,
// `blocking`, `blocking_reason`, `decision` and `withdraw_question_ids`. Each field rides the body
// only when the caller supplied it, so a report carrying none of them is byte-for-byte the
// pre-existing request — the same conditional-forwarding contract already pinned for continue_locally.
test('programReport forwards the question/decision fields as snake_case on the report body', async () => {
  await ctmContextClient.programReport({
    callerSessionId: 'tl-1',
    state: 'waiting',
    summary: 'waiting on the owner',
    defaultChoice: 'keep working on the default',
    blocking: true,
    blockingReason: 'owner_tier',
    decision: { choice: 'kept the lane count at 4', why: 'charter' },
    withdrawQuestionIds: ['q_1', 'q_2'],
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.match(requests[0].url, /\/api\/programs\/lanes\/report$/);
  assert.equal(requests[0].headers['X-CTM-Session-Id'], 'tl-1');
  assert.deepEqual(requests[0].body, {
    state: 'waiting',
    summary: 'waiting on the owner',
    default: 'keep working on the default',
    blocking: true,
    blocking_reason: 'owner_tier',
    decision: { choice: 'kept the lane count at 4', why: 'charter' },
    withdraw_question_ids: ['q_1', 'q_2'],
  });
});

test('programReport control: a report carrying none of the 5 fields keeps its exact old body', async () => {
  await ctmContextClient.programReport({ callerSessionId: 'tl-1', state: 'progress', summary: 'still building' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers['X-CTM-Session-Id'], 'tl-1');
  assert.deepEqual(requests[0].body, { state: 'progress', summary: 'still building' });
});

// ---------------------------------------------------------------------------
// memda_checkpoint_review dead-door regression. parts/02-program-lane.js DEFINED
// `async function checkpointReview(...)` but its export block never re-exported it, so
// init/01.js's `checkpointReview: programLane.checkpointReview` wired `undefined` onto the
// assembled module and packages/agent/lib/program-tools.js#executeCheckpointReview threw on every
// arm-B trial commit. Pin the whole wiring, not just the one key: every `key: <part>.<prop>`
// entry init/01.js assembles must resolve to a function on both the part and the assembled
// module that program-tools.js requires, so a sibling cannot regress the same way.

test('checkpointReview is exported as a function on the assembled ctm-context-client module', () => {
  assert.equal(
    typeof ctmContextClient.checkpointReview,
    'function',
    'checkpointReview is undefined: parts/02-program-lane.js must re-export it (init/01.js wires it)',
  );
});

test('every programLane.*/getConversation.* key init/01.js wires resolves to a function', () => {
  const initPath = path.join(__dirname, '..', 'memory', 'ctm-context-client', 'init', '01.js');
  const src = fs.readFileSync(initPath, 'utf8');
  const parts = {
    programLane: require('../memory/ctm-context-client/parts/02-program-lane'),
    getConversation: require('../memory/ctm-context-client/parts/01-get-conversation'),
  };
  // `key: <part>.<prop>,` — the shape of every wired entry in the exports object.
  const wired = [];
  for (const line of src.split('\n')) {
    const m = /^\s*([A-Za-z_$][\w$]*)\s*:\s*(programLane|getConversation)\.([A-Za-z_$][\w$]*)\s*,?\s*$/.exec(line);
    if (m) wired.push({ key: m[1], part: m[2], prop: m[3] });
  }
  assert.ok(wired.length > 0, 'parsed at least one part-wired key out of init/01.js');
  for (const { key, part, prop } of wired) {
    assert.equal(
      typeof parts[part][prop],
      'function',
      `parts/${part}.${prop} is not a function (init/01.js wires it as ${key})`,
    );
    assert.equal(typeof ctmContextClient[key], 'function', `assembled module.${key} is not a function`);
  }
  // The door this regression is about must be among the wired keys, not silently dropped.
  assert.ok(wired.some((w) => w.key === 'checkpointReview'), 'init/01.js still wires checkpointReview');
});

// End-to-end proof the door works, not merely that the reference is a function: the same
// call packages/agent/lib/program-tools.js#executeCheckpointReview makes reaches the checkpoint route.
test('checkpointReview POSTs the checkpoint body and forwards only supplied fields', async () => {
  await ctmContextClient.checkpointReview({
    callerSessionId: 'sess-b',
    kind: 'plan',
    planMd: '# plan',
    note: 'checked the default',
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'http://ctm-context-client-program-adopt.test/api/lane-trials/checkpoint');
  assert.equal(requests[0].headers['X-CTM-Session-Id'], 'sess-b');
  assert.deepEqual(requests[0].body, { kind: 'plan', plan_md: '# plan', note: 'checked the default' });

  // Control: plan_md/note ride only when the caller supplied them.
  requests.length = 0;
  await ctmContextClient.checkpointReview({ callerSessionId: 'sess-b', kind: 'done' });
  assert.deepEqual(requests[0].body, { kind: 'done' });
});
