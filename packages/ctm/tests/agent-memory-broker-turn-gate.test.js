'use strict';

// The CTM turn gate at its REAL call site in
// `lib/agent-memory-broker.js#runPrepare`.
//
// Everything runs through the REAL broker and the REAL transport seam
// (`lib/agent-memory-broker.js#createMemdaRecall`) with only the HTTP call replaced — no server, no
// port, no Memda process, no sleep. The two observable facts the gate owns are asserted directly: a
// gated turn makes ZERO transport calls, and it records exactly ONE attempt settled
// `skipped`/`machine_turn`.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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
    prompt: 'what did we decide about the commit gate?',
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

// The REAL transport seam with only its HTTP call replaced: `captures[i].params` is exactly the
// JSON-RPC tool-argument object that would go on the wire.
function capturingTransport(captures, payload = { status: 'ok', prompt_context: 'ctx', included_ids: ['m1'] }) {
  return brokerModule.createMemdaRecall({
    port: 3457,
    token: 'tok',
    requestJson: async (pathname, options) => {
      captures.push({ pathname, params: JSON.parse(JSON.stringify(options.body.params)) });
      return { status: 200, json: { jsonrpc: '2.0', id: 1, result: { structuredContent: payload } } };
    },
  });
}

// One broker invocation with the transport AND the attempt lane captured.
async function runBroker({ prompt = claim().prompt, client = 'claude' } = {}) {
  const captures = [];
  const attempts = [];
  const broker = brokerModule.createAgentMemoryBroker({
    clock: fakeClock(),
    resolveSession: async () => identity({ client }),
    recall: capturingTransport(captures),
    recordAttempt: (record) => { attempts.push(record); },
  });
  const result = await broker.prepare(claim({ prompt, client }));
  return { result, captures, attempts };
}

const TASK_NOTIFICATION = '<task-notification>\n<task-id>task-1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n<summary>Worker abc report_ready -- read the report.</summary>\n</task-notification>';
const PROGRAM_DELIVERY = '<task-notification>\n<task-id>task-1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n<summary>Stop hook feedback.</summary>\n[program x] 1 update - message: EM: land the fixture change\n</task-notification>';
const LOCAL_COMMAND = '<local-command-stdout>ok</local-command-stdout>';
const COMPACTION = 'This session is being continued from a previous conversation that ran out of context.';
const INTERRUPTED = '[Request interrupted by user]';
const HARNESS_CONTEXT = '<environment_context>cwd=/repo</environment_context>';

function withFlag(value, fn) {
  return async () => {
    const original = process.env.CTM_MEMORY_TURN_GATE;
    try {
      if (value === undefined) delete process.env.CTM_MEMORY_TURN_GATE;
      else process.env.CTM_MEMORY_TURN_GATE = value;
      return await fn();
    } finally {
      if (original === undefined) delete process.env.CTM_MEMORY_TURN_GATE;
      else process.env.CTM_MEMORY_TURN_GATE = original;
    }
  };
}

describe('a machine turn makes no transport call and records one skipped attempt', () => {
  const MACHINE_TURNS = [
    ['task_notification', TASK_NOTIFICATION],
    ['local_command', LOCAL_COMMAND],
    ['compaction', COMPACTION],
    ['interrupted', INTERRUPTED],
    ['harness_context', HARNESS_CONTEXT],
  ];

  for (const [label, prompt] of MACHINE_TURNS) {
    it(`${label}: skipped, no recall request, exactly one attempt`, withFlag(undefined, async () => {
      const { result, captures, attempts } = await runBroker({ prompt });
      // The caller-facing envelope: a skip carries no context, no ids and no receipt.
      assert.equal(result.status, 'skipped', label);
      assert.equal(result.reason, 'machine_turn', label);
      assert.equal(result.context, '', label);
      assert.deepEqual(result.included_ids, [], label);
      assert.equal(result.receipt_id, null, label);
      // No transport call went out at all.
      assert.equal(captures.length, 0, `${label}: the backend was never asked`);
      // Exactly one attempt row, settled `skipped`/`machine_turn`, with no included ids.
      assert.equal(attempts.length, 1, label);
      assert.equal(attempts[0].status, 'skipped', label);
      assert.equal(attempts[0].reason, 'machine_turn', label);
      assert.equal(attempts[0].included, 0, label);
      assert.equal(attempts[0].receipt_id, null, label);
      assert.equal(attempts[0].client, 'claude', label);
      assert.equal(attempts[0].session_id, 'sess-1', label);
    }));
  }
});

describe('peer deliveries and human turns still recall through the broker', () => {
  for (const [label, prompt, expectedProvenance] of [
    ['program delivery', PROGRAM_DELIVERY, 'task_notification'],
    ['human', 'what did we decide about the commit gate?', 'human'],
    ['peer relay', 'Another Claude session sent a message: review the diff', 'peer'],
    ['skill load', 'Base directory for this skill: /repo/skills/example-skill', 'skill_load'],
  ]) {
    it(`${label}: recalls (one request, status ok)`, withFlag(undefined, async () => {
      const { result, captures, attempts } = await runBroker({ prompt });
      assert.equal(result.status, 'ok', label);
      assert.equal(captures.length, 1, `${label}: exactly one recall request`);
      assert.equal(captures[0].params.arguments.query, prompt, `${label}: the prompt crosses unmodified`);
      assert.equal(attempts.length, 1, label);
      assert.equal(attempts[0].status, 'ok', label);
      assert.ok(expectedProvenance, label);
    }));
  }
});

describe('CTM_MEMORY_TURN_GATE=0 restores today\'s behaviour', () => {
  it('a machine turn recalls exactly as it did before the change when the flag is off', withFlag('0', async () => {
    const { result, captures, attempts } = await runBroker({ prompt: TASK_NOTIFICATION });
    assert.equal(result.status, 'ok', 'the gate is off, so the turn recalls');
    assert.equal(captures.length, 1, 'the request goes out again');
    assert.equal(captures[0].params.arguments.query, TASK_NOTIFICATION);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, 'ok');
    assert.notEqual(attempts[0].reason, 'machine_turn');
  }));

  it('an explicit =1 keeps the gate on', withFlag('1', async () => {
    const { result, captures } = await runBroker({ prompt: TASK_NOTIFICATION });
    assert.equal(result.status, 'skipped');
    assert.equal(captures.length, 0);
  }));
});

describe('the gate runs BEFORE the control-only substitution', () => {
  it('a machine turn following a substantive prompt does not recall with the earlier prompt', withFlag(undefined, async () => {
    // One broker, one identity: a substantive prompt claims the topic slot, then a machine turn
    // arrives. If the gate ran AFTER the substitution (which only rewrites a CONTROL-ONLY prompt),
    // the machine turn would still be evaluated — but the point this pins is the observable one: the
    // machine turn recalls NOTHING, and certainly not the earlier substantive prompt.
    const captures = [];
    const attempts = [];
    const broker = brokerModule.createAgentMemoryBroker({
      clock: fakeClock(),
      resolveSession: async () => identity(),
      recall: capturingTransport(captures),
      recordAttempt: (record) => { attempts.push(record); },
    });

    const first = await broker.prepare(claim({ prompt: 'what did we decide about the commit gate?' }));
    assert.equal(first.status, 'ok');
    assert.equal(captures.length, 1);
    assert.equal(captures[0].params.arguments.query, 'what did we decide about the commit gate?');

    const second = await broker.prepare(claim({ prompt: TASK_NOTIFICATION }));
    assert.equal(second.status, 'skipped');
    assert.equal(captures.length, 1, 'the machine turn started no second recall');
    assert.equal(attempts.length, 2, 'each verified invocation still owes exactly one attempt');
    assert.equal(attempts[1].status, 'skipped');
    assert.equal(attempts[1].reason, 'machine_turn');
    // The earlier substantive prompt is NOT re-sent for the machine turn.
    assert.equal(captures.length, 1);
  }));

  it('a genuine control-only turn still inherits the last substantive prompt (the substitution is intact)', withFlag(undefined, async () => {
    const captures = [];
    const broker = brokerModule.createAgentMemoryBroker({
      clock: fakeClock(),
      resolveSession: async () => identity(),
      recall: capturingTransport(captures),
      recordAttempt: () => {},
    });
    await broker.prepare(claim({ prompt: 'what did we decide about the commit gate?' }));
    await broker.prepare(claim({ prompt: 'continue' }));
    assert.equal(captures.length, 2, 'the control-only turn is NOT gated');
    assert.equal(captures[1].params.arguments.query, 'what did we decide about the commit gate?',
      'the control-only turn still recalls the earlier substantive prompt');
  }));

  it('structural: the gate call site precedes the control-only substitution in runPrepare', () => {
    // The behavioural tests above cannot easily build a machine turn that is ALSO control-only (no
    // real harness envelope is token-for-token control-only), so the ORDER is asserted directly on the
    // source: the `memoryTurnGateEnabled()` guard must appear before `controlOnlyMemoryPrompt(prompt)`.
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent-memory-broker.js'), 'utf8');
    const gateAt = source.indexOf('memoryTurnGateEnabled()');
    const substitutionAt = source.indexOf('controlOnlyMemoryPrompt(prompt)');
    assert.ok(gateAt >= 0, 'the gate call site exists');
    assert.ok(substitutionAt >= 0, 'the control-only substitution exists');
    assert.ok(gateAt < substitutionAt,
      'the turn gate must run before the control-only substitution so a gated turn never inherits the last prompt');
  });
});

// ── shadow_ids ride the attempt record ───
// A turn that injected NOTHING (empty / declined / no-candidate) never reaches the delivery path, so
// the notes its planner/verifier WITHHELD would be unjudged. The broker now carries the recall result's
// own bounded `shadow_ids` — plus the provider turn key — on the ATTEMPT record, and only there: the
// caller-facing envelope keeps exactly the keys it has always had.
describe('the attempt record carries an empty turn\'s withheld shadow_ids + turn key', () => {
  // One empty-turn invocation through the REAL broker/transport, with the payload under test.
  async function runEmpty(payload, claimInput) {
    const captures = [];
    const attempts = [];
    const broker = brokerModule.createAgentMemoryBroker({
      clock: fakeClock(),
      resolveSession: async () => identity(),
      recall: capturingTransport(captures, payload),
      recordAttempt: (record) => { attempts.push(record); },
    });
    const result = await broker.prepare(claimInput);
    return { result, captures, attempts };
  }

  it('an empty result with shadow_ids + observation yields shadow_ids and prompt_id on the record', async () => {
    const { result, attempts } = await runEmpty(
      { status: 'empty', reason: 'no_candidates', shadow_ids: ['r-1', 'r-2'], observation: { plan_outcome: 'planned', planner_ms: 12 } },
      claim({ prompt: 'why is the gate red', prompt_id: 'turn-9' }),
    );
    assert.equal(result.status, 'empty');
    assert.equal(attempts.length, 1, 'one verified invocation owes exactly one attempt');
    assert.deepEqual(attempts[0].shadow_ids, ['r-1', 'r-2'], 'the withheld ids ride the record');
    assert.equal(attempts[0].prompt_id, 'turn-9', 'and the provider turn key does too');
    // The caller-facing envelope is UNCHANGED: the shadow ids never cross to the caller.
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'shadow_ids'), false, 'no shadow_ids on the envelope');
    assert.deepEqual(Object.keys(result).sort(), ['context', 'included_ids', 'reason', 'receipt_id', 'status']);
  });

  it('a result without shadow_ids keeps the record free of that key (byte-compatible otherwise)', async () => {
    const { attempts } = await runEmpty(
      { status: 'empty', reason: 'no_candidates' },
      claim({ prompt: 'why is the gate red', prompt_id: 'turn-9' }),
    );
    assert.equal(Object.prototype.hasOwnProperty.call(attempts[0], 'shadow_ids'), false, 'no ids, no key');
    assert.equal(attempts[0].prompt_id, 'turn-9', 'the turn key is still recorded');
  });

  it('an over-long prompt_id is refused by the bound — the record names no turn', async () => {
    const { attempts } = await runEmpty(
      { status: 'empty', shadow_ids: ['r-1'] },
      claim({ prompt: 'why is the gate red', prompt_id: 'x'.repeat(129) }),
    );
    assert.equal(Object.prototype.hasOwnProperty.call(attempts[0], 'prompt_id'), false, 'a >128-char turn key is not carried');
    assert.deepEqual(attempts[0].shadow_ids, ['r-1']);
  });
});
