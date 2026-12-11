'use strict';

// The `memda_program_end` MCP tool — the declaration an agent reads, the argument
// mapping its executor hands the CTM relay, and the identity rule every program door obeys.
//
// WHY A STUB CLIENT. The executor is one thin translation: MCP arguments -> the CTM call the client
// makes (memory/ctm-context-client.js#programEnd -> POST /api/programs/mine/end). The stub pins the
// translation and CTM's answer/refusal pass-through; the real route and the real HTTP shape are the
// integration test's job (tests-integration/mcp-contract.test/init/02.js), and CTM's own refusals are
// CTM's (lib/api/programs/**), never re-implemented here.
//
// The three properties this file pins:
//   The declaration — description and the four annotation hints verbatim, outcome enum,
//          required fields, an object output schema.
//   The executor posts {outcome, reason} + the proxy caller identity, and surfaces CTM's
//          refusal body as DATA (identity, never a throw).
//   The tool rides PROGRAM_CALLER_TOOLS (the proxy injects the caller id) and is listed as a
//          non-reader in lib/linked-coverage.js.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PROGRAM_TOOLS = require('../lib/program-tools');
const CTM_CLIENT = require('../memory/ctm-context-client');
const { CALLER_IDENTITY_TOOLS } = require('../llm/worker-mcp-routing');
const { NON_READER_TOOLS } = require('../lib/linked-coverage');

// Verbatim (wrapped over two lines in the source; the served description is one line).
const DESCRIPTION = 'End YOUR program (EM only) once every lane is ended (memda_program_lane_end) and the goal is met or the owner dropped it. Refused lanes_open while a lane is live. Idempotent. After this the program sends you no more updates and your session is a plain session again; history stays on the board.';
// Annotations, verbatim.
const ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// The sentence the memda_program_start descriptor gains.
const START_DESCRIPTOR_SENTENCE = 'For one task or one sub-session use memda_delegate_implementation, not a program.';
// The sentence both sa templates gain in their "Daily loop".
const SKILL_SENTENCE = 'When every lane is ended and the goal is met (or the owner drops it), call\n  memda_program_end with outcome and reason; the program then stops waking you.';
const SKILL_TEMPLATES = path.join(__dirname, '..', 'skills', '_templates', 'super-agent', 'templates');

const tool = () => PROGRAM_TOOLS.TOOLS.find((entry) => entry.name === 'memda_program_end');

/** A recorder standing in for memory/ctm-context-client.js; every method answers `result`. */
function stubClient(result = { ok: true, ended: 'prg_1' }) {
  const calls = [];
  const record = (name) => async (args) => {
    calls.push({ name, args });
    return result;
  };
  return {
    calls,
    programEnd: record('programEnd'),
  };
}

describe('the memda_program_end declaration', () => {
  test('the tool is served with the description, schema and hints', () => {
    const entry = tool();
    assert.ok(entry, 'memda_program_end is declared in lib/program-tools.js TOOLS');
    assert.equal(entry.description, DESCRIPTION, 'the description is verbatim');
    assert.deepEqual(entry.inputSchema.properties.outcome.enum, ['completed', 'dropped']);
    assert.deepEqual(entry.inputSchema.properties.reason.type, 'string');
    assert.deepEqual(entry.inputSchema.required, ['outcome', 'reason'], 'an outcome and a non-empty reason are the call');
    assert.equal('program_id' in entry.inputSchema.properties, false, 'the program is the caller\'s own, never an argument');
    assert.equal('parent_agent_session_id' in entry.inputSchema.properties, false, 'the injected caller identity is never an argument');
    assert.equal(entry.inputSchema.properties.timeout_ms.type, 'number', 'the CTM call timeout rides with every program door');
  });

  test('the five declaration tables carry the name', () => {
    const name = 'memda_program_end';
    assert.ok(PROGRAM_TOOLS.TOOL_NAMES.includes(name), 'TOOL_NAMES');
    assert.deepEqual(PROGRAM_TOOLS.ANNOTATIONS[name], ANNOTATIONS, 'ANNOTATIONS (gate 7.5: boolean hints only)');
    assert.equal(PROGRAM_TOOLS.OUTPUT_SCHEMAS[name].type, 'object', 'OUTPUT_SCHEMAS');
    assert.equal(typeof PROGRAM_TOOLS.PROGRAM_TOOL_EXECUTORS[name], 'function', 'the executor map');
    assert.equal(typeof PROGRAM_TOOLS.executeProgramEnd, 'function', 'the exported executor');
    assert.equal(typeof CTM_CLIENT.programEnd, 'function', 'the CTM client door is exported');
  });

  test('the memda_program_start descriptor carries its sentence', () => {
    const start = PROGRAM_TOOLS.TOOLS.find((entry) => entry.name === 'memda_program_start');
    assert.ok(start.description.includes(START_DESCRIPTOR_SENTENCE),
      'the start descriptor tells an EM that one task or one sub-session is a delegate, not a program');
  });
});

describe('the executor posts the fields with the caller identity', () => {
  test('the call is {callerSessionId, outcome, reason, timeoutMs} and CTM\'s body is relayed by identity', async () => {
    const body = { ok: true, ended: 'prg_1', released: { events: 2, watches: 1, grants: 0, members: 1 } };
    const client = stubClient(body);
    const result = await PROGRAM_TOOLS.runProgramTool(
      'memda_program_end',
      { outcome: 'completed', reason: 'every lane landed', parent_agent_session_id: 'sess-em' },
      {},
      client,
    );
    assert.equal(result, body, 'the CTM body is relayed by identity, never rebuilt');
    assert.equal(client.calls.length, 1);
    assert.deepEqual(client.calls[0], {
      name: 'programEnd',
      args: { callerSessionId: 'sess-em', outcome: 'completed', reason: 'every lane landed', timeoutMs: 30000 },
    });
  });

  test('a typed refusal is DATA, not an exception (409 lanes_open / 403 not_em / 404 not_member)', async () => {
    const cases = [
      { ok: false, code: 'lanes_open', message: 'Two lanes are still live.', lanes: [{ ticket_id: 't1', slug: 'lane-a' }] },
      { ok: false, code: 'not_em', message: 'Only the program\'s EM may end it.' },
      { ok: false, code: 'not_member', message: 'This session is in no program.' },
      { ok: false, code: 'invalid_request', message: 'reason must be 1..500 characters.' },
    ];
    for (const refused of cases) {
      const answer = await PROGRAM_TOOLS.runProgramTool(
        'memda_program_end', { outcome: 'dropped', reason: 'owner dropped it', parent_agent_session_id: 'sess-tl' }, {},
        stubClient(refused),
      );
      assert.equal(answer, refused, `${refused.code} is relayed verbatim`);
      assert.deepEqual(answer.lanes, refused.lanes, `${refused.code}: the extra fields survive`);
    }
  });

  test('a call with no resolved caller throws caller_unresolved and never reaches CTM', async () => {
    for (const context of [{}, { ctmSessionId: '' }]) {
      const client = stubClient();
      await assert.rejects(
        () => PROGRAM_TOOLS.runProgramTool('memda_program_end', { outcome: 'completed', reason: 'done' }, context, client),
        (error) => error.code === 'caller_unresolved',
      );
      assert.equal(client.calls.length, 0, 'nothing is sent without an identity');
    }
    // …and an explicit `session` argument is NOT an identity (it would be a way to end someone else's program).
    const forged = stubClient();
    await assert.rejects(
      () => PROGRAM_TOOLS.runProgramTool(
        'memda_program_end', { outcome: 'completed', reason: 'done', session: 'sess-someone-else' }, {}, forged,
      ),
      (error) => error.code === 'caller_unresolved',
    );
    assert.equal(forged.calls.length, 0);
  });

  test('missing required arguments are refused locally, before any CTM call', async () => {
    const cases = [
      [{ reason: 'done' }, 'outcome_required'],
      [{ outcome: 'completed' }, 'reason_required'],
    ];
    for (const [args, code] of cases) {
      const client = stubClient();
      await assert.rejects(
        () => PROGRAM_TOOLS.runProgramTool('memda_program_end', args, { parentAgentSessionId: 'sess-em' }, client),
        (error) => error.code === code,
        `memda_program_end refuses ${code}`,
      );
      assert.equal(client.calls.length, 0, `${code}: CTM was never called`);
    }
  });

  test('an explicit timeout_ms rides the call', async () => {
    const client = stubClient();
    await PROGRAM_TOOLS.runProgramTool(
      'memda_program_end', { outcome: 'dropped', reason: 'scope cut', timeout_ms: 5000 }, { parentAgentSessionId: 'sess-em' }, client,
    );
    assert.equal(client.calls[0].args.timeoutMs, 5000);
  });
});

describe('the CTM client door itself (memory/ctm-context-client.js)', () => {
  /** Patch fetch + the CTM base URL for one call; every mutation is restored in the caller's finally. */
  async function withCtmFetch(reply, run) {
    const realFetch = global.fetch;
    const realBase = process.env.CTM_API_BASE_URL;
    const calls = [];
    process.env.CTM_API_BASE_URL = 'http://ctm.test';
    global.fetch = async (url, options) => {
      calls.push({ url, options });
      return {
        ok: reply.status >= 200 && reply.status < 300,
        status: reply.status,
        statusText: 'status',
        text: async () => JSON.stringify(reply.body),
      };
    };
    try {
      return { result: await run(), calls };
    } finally {
      global.fetch = realFetch;
      if (realBase === undefined) delete process.env.CTM_API_BASE_URL;
      else process.env.CTM_API_BASE_URL = realBase;
    }
  }

  test('programEnd POSTs {outcome, reason} to /api/programs/mine/end with X-CTM-Session-Id', async () => {
    const { result, calls } = await withCtmFetch({ status: 200, body: { ok: true, ended: 'prg_1' } }, () => (
      CTM_CLIENT.programEnd({ callerSessionId: 'sess-em', outcome: 'completed', reason: 'done', timeoutMs: 1234 })
    ));
    assert.deepEqual(result, { ok: true, ended: 'prg_1' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://ctm.test/api/programs/mine/end');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.headers['X-CTM-Session-Id'], 'sess-em');
    assert.deepEqual(JSON.parse(calls[0].options.body), { outcome: 'completed', reason: 'done' });
  });

  test('a CTM refusal body comes back as DATA (lanes_open carries its lane list)', async () => {
    const refusal = { ok: false, code: 'lanes_open', message: 'One lane is live.', lanes: [{ ticket_id: 't1', slug: 'a' }] };
    const { result } = await withCtmFetch({ status: 409, body: refusal }, () => (
      CTM_CLIENT.programEnd({ callerSessionId: 'sess-em', outcome: 'completed', reason: 'done' })
    ));
    assert.deepEqual(result, refusal, 'the 409 body is relayed verbatim, never thrown');
  });
});

describe('the caller identity and the linked-coverage partition', () => {
  test('the tool is in PROGRAM_CALLER_TOOLS (so the proxy injects the caller identity)', () => {
    // PROGRAM_CALLER_TOOLS is the program family's own set; the injection gate is their union.
    const source = fs.readFileSync(path.join(__dirname, '..', 'llm', 'worker-mcp-routing.js'), 'utf8');
    const family = source.match(/const PROGRAM_CALLER_TOOLS = new Set\(\[([\s\S]*?)\]\);/);
    assert.ok(family, 'PROGRAM_CALLER_TOOLS is declared in llm/worker-mcp-routing.js');
    assert.ok(family[1].includes("'memda_program_end'"), 'PROGRAM_CALLER_TOOLS names memda_program_end');
    assert.ok(CALLER_IDENTITY_TOOLS.has('memda_program_end'), 'CALLER_IDENTITY_TOOLS (the injection gate) names it');
  });

  test('ending a program writes CTM\'s own store, so it is a non-reader in lib/linked-coverage.js', () => {
    assert.ok(NON_READER_TOOLS.includes('memda_program_end'), 'NON_READER_TOOLS (the "no linked source" list) names it');
  });
});

describe('the sa templates carry the shared sentence', () => {
  for (const agent of ['claude', 'codex']) {
    test(`${agent}: the "Daily loop" bullet beside memda_program_lane_end`, () => {
      const text = fs.readFileSync(path.join(SKILL_TEMPLATES, agent, 'SKILL.md'), 'utf8');
      assert.ok(text.includes('memda_program_lane_end'), `${agent}: the lane-end bullet is still there`);
      assert.ok(text.includes(SKILL_SENTENCE), `${agent}: the shared sentence is verbatim and next to the lane-end bullet`);
      // "next to memda_program_lane_end": the shared bullet is the one that follows it in the
      // same "Daily loop" list.
      const laneEnd = text.indexOf('- **Answer lanes** with `memda_program_lane_message`');
      const endBullet = text.indexOf('- **End the program**');
      assert.ok(laneEnd >= 0 && endBullet > laneEnd, `${agent}: the end bullet follows the lane-end bullet`);
      assert.ok(text.indexOf('## Owner grants', laneEnd) > endBullet, `${agent}: the end bullet stays inside "Daily loop"`);
    });
  }
});
