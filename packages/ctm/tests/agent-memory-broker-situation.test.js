'use strict';

// CTM's recall request
// now carries the SESSION FOCUS the broker already holds — `branch`, `program_ids` and `model_route` —
// so Memda can brief a session with its OWN running facts without the prompt naming them. The three
// fields are OPTIONAL, strictly bounded, and absent from the wire unless the trusted identity supplies
// them, so EVERY request from an older CTM stays byte-identical and an older Memda simply ignores them.
//
// Everything runs through the REAL broker and the REAL transport seam
// (lib/agent-memory-broker.js#createMemdaRecall) with only the HTTP call replaced.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const brokerModule = require('../lib/agent-memory-broker');

function fakeClock(start = 1_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { seq += 1; timers.set(seq, { fn, at: now + ms }); return seq; },
    clearTimeout(id) { timers.delete(id); },
    pending: () => timers.size,
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(id); timer.fn(); }
      }
    },
  };
}

function claim(overrides = {}) {
  return {
    ctm_session_id: 'sess-1',
    provider_session_id: 'prov-1',
    process_generation: 7,
    client: 'claude',
    prompt: 'what should I do next?',
    ...overrides,
  };
}

function identity(overrides = {}) {
  return {
    session_id: 'sess-1',
    provider_session_id: 'prov-1',
    repository_id: '/repo/ctm',
    memory_repository_id: null,
    process_generation: 7,
    client: 'claude',
    ...overrides,
  };
}

// The REAL transport seam with only its HTTP call replaced: `captures[i].params.arguments` is exactly
// the JSON-RPC tool-argument object that would go on the wire.
function capturingTransport(captures, payload = { status: 'ok', prompt_context: 'ctx', included_ids: ['m1'] }) {
  return brokerModule.createMemdaRecall({
    port: 3457,
    token: 'tok',
    requestJson: async (pathname, options) => {
      captures.push({ pathname, params: JSON.parse(JSON.stringify(options.body.params)), headers: { ...options.headers } });
      return { status: 200, json: { jsonrpc: '2.0', id: 1, result: { structuredContent: payload } } };
    },
  });
}

async function runAutomatic({ identityOverrides = {}, captures } = {}) {
  const clock = fakeClock();
  const broker = brokerModule.createAgentMemoryBroker({
    clock,
    resolveSession: async () => identity(identityOverrides),
    recall: capturingTransport(captures),
  });
  const result = await broker.prepare(claim());
  return { result, clock };
}

const argsOf = (capture) => capture.params.arguments;
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

describe('the recall request carries the session focus from the trusted identity', () => {
  it('forwards branch, program_ids and model_route exactly as the identity supplies them', async () => {
    const captures = [];
    const { result } = await runAutomatic({
      captures,
      identityOverrides: { branch: 'feat-1', program_ids: ['prog-a', 'prog-b'], model_route: 'route-r' },
    });
    assert.equal(result.status, 'ok');
    assert.equal(captures.length, 1);
    const args = argsOf(captures[0]);
    assert.equal(args.branch, 'feat-1');
    assert.deepEqual(args.program_ids, ['prog-a', 'prog-b']);
    assert.equal(args.model_route, 'route-r');
    // The request is otherwise the recall it has always been.
    assert.equal(captures[0].params.name, 'memda_memory_recall');
    assert.equal(args.query, claim().prompt);
    assert.equal(args.parent_agent_session_id, 'prov-1');
  });

  it('an identity with NO focus fields sends none of the three (byte-identical request)', async () => {
    const captures = [];
    const { result } = await runAutomatic({ captures });
    assert.equal(result.status, 'ok');
    const args = argsOf(captures[0]);
    assert.equal(has(args, 'branch'), false);
    assert.equal(has(args, 'program_ids'), false);
    assert.equal(has(args, 'model_route'), false);
  });

  it('one field present does not drag the others onto the wire', async () => {
    const captures = [];
    await runAutomatic({ captures, identityOverrides: { branch: 'feat-2' } });
    const args = argsOf(captures[0]);
    assert.equal(args.branch, 'feat-2');
    assert.equal(has(args, 'program_ids'), false);
    assert.equal(has(args, 'model_route'), false);
  });

  it('a malformed focus field is DROPPED, never sent raw — and never fails the recall', async () => {
    const long = 'x'.repeat(400);
    const control = `feat${String.fromCharCode(7)}-bad`;
    const cases = [
      { over: { branch: long }, checks: (args) => assert.equal(has(args, 'branch'), false) },
      { over: { branch: control }, checks: (args) => assert.equal(has(args, 'branch'), false) },
      { over: { branch: 42 }, checks: (args) => assert.equal(has(args, 'branch'), false) },
      { over: { branch: '' }, checks: (args) => assert.equal(has(args, 'branch'), false) },
      { over: { model_route: long }, checks: (args) => assert.equal(has(args, 'model_route'), false) },
      { over: { model_route: control }, checks: (args) => assert.equal(has(args, 'model_route'), false) },
      { over: { program_ids: 'prog-a' }, checks: (args) => assert.equal(has(args, 'program_ids'), false) },
      { over: { program_ids: [] }, checks: (args) => assert.equal(has(args, 'program_ids'), false) },
    ];
    for (const testCase of cases) {
      const captures = [];
      const { result } = await runAutomatic({ captures, identityOverrides: testCase.over });
      assert.equal(result.status, 'ok', JSON.stringify(testCase.over));
      testCase.checks(argsOf(captures[0]));
    }
  });

  it('program_ids drops every non-string / empty / over-long element and stays bounded in count', async () => {
    const many = [];
    for (let i = 0; i < 50; i += 1) many.push(`prog-${i}`);
    many.push('x'.repeat(200)); // over the per-id cap
    many.push(''); // empty
    many.push(7); // not a string
    const captures = [];
    await runAutomatic({ captures, identityOverrides: { program_ids: many } });
    const args = argsOf(captures[0]);
    assert.ok(Array.isArray(args.program_ids));
    assert.ok(args.program_ids.length <= 32, `count ${args.program_ids.length} must stay bounded`);
    assert.equal(args.program_ids.every((id) => typeof id === 'string' && id && id.length <= 128), true);
    assert.equal(args.program_ids.includes('x'.repeat(200)), false);
    assert.equal(args.program_ids.includes(''), false);
  });

  it('the identity-match check is unaffected — a focus field never makes a claim mismatch', async () => {
    // The resolver supplies focus fields the claim never names; the recall still proceeds.
    const captures = [];
    const { result } = await runAutomatic({
      captures,
      identityOverrides: { branch: 'feat-9', program_ids: ['p'], model_route: 'r' },
    });
    assert.equal(result.status, 'ok');
    assert.equal(captures.length, 1);
  });
});

// The recall request carries
// the session's ROLE, resolved from CTM's OWN session metadata through the injected reader. It is
// closed to SESSION_ROLES ∪ {'other'} (a reader that is absent, throws or answers an unknown value is
// `other`), and it is NEVER read from the hook payload or the tool arguments — so a caller cannot
// promote itself into (or out of) the owner profile.
async function runWithRole(role, captures, claimOverrides = {}) {
  const clock = fakeClock();
  const broker = brokerModule.createAgentMemoryBroker({
    clock,
    resolveSession: async () => identity(),
    recall: capturingTransport(captures),
    // `undefined` means "no reader wired at all" — the deployment before this change.
    ...(role === undefined ? {} : { sessionRole: () => role }),
  });
  return broker.prepare(claim(claimOverrides));
}

describe('the recall request carries the TRUSTED session role', () => {
  it('forwards the role the session reader names — owner, worker and lane', async () => {
    for (const role of ['owner', 'worker', 'lane']) {
      const captures = [];
      const result = await runWithRole(role, captures);
      assert.equal(result.status, 'ok');
      const args = argsOf(captures[0]);
      assert.equal(args.session_role, role);
      assert.equal(captures[0].params.name, 'memda_memory_recall');
    }
  });

  it('a role outside the closed vocabulary, a throwing reader or no reader at all is `other`', async () => {
    const cases = [
      ['not-a-role', () => 'not-a-role'],
      ['throwing reader', () => { throw new Error('reader down'); }],
      ['no reader', undefined],
    ];
    for (const [label, reader] of cases) {
      const captures = [];
      const clock = fakeClock();
      const broker = brokerModule.createAgentMemoryBroker({
        clock,
        resolveSession: async () => identity(),
        recall: capturingTransport(captures),
        ...(reader === undefined ? {} : { sessionRole: reader }),
      });
      const result = await broker.prepare(claim());
      assert.equal(result.status, 'ok', label);
      assert.equal(argsOf(captures[0]).session_role, 'other', label);
    }
  });

  it('the role comes from the session metadata, never from the claim or the tool arguments', async () => {
    const captures = [];
    // The claim lies about its role; the trusted reader says `worker`. The reader wins.
    const result = await runWithRole('worker', captures, { session_role: 'owner', role: 'owner' });
    assert.equal(result.status, 'ok');
    assert.equal(argsOf(captures[0]).session_role, 'worker');
  });

  it('an explicit caller that supplies no role sends no session_role field at all', async () => {
    const captures = [];
    const recall = capturingTransport(captures);
    const result = await recall({
      query: 'q', budget: 1800, limit: 5, parent_agent_session_id: 'prov-1', client: 'claude',
      signal: new AbortController().signal,
    });
    assert.equal(result.status, 'ok');
    assert.equal(has(argsOf(captures[0]), 'session_role'), false,
      'a caller-named role is not a thing; the field is absent rather than caller-controlled');
  });
});
