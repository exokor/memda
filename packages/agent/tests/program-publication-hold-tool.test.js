'use strict';

// The `memda_program_publication_hold` tool at the seam its callers use.
//
// The tool shapes the call and carries the caller identity; CTM owns the hold row and the EM-only
// rule, and the ctm-context-client relays every CTM answer (including a typed refusal) verbatim. So
// this file pins, with a FAKE CTM client (no brain, no port, no timer):
//   * the read path (no `held` -> the GET door) and the set path (a boolean `held` -> the POST door);
//   * the caller id comes from the MCP proxy's injected context (`parentAgentSessionId`), never from a
//     caller-supplied argument — an anonymous caller is refused before CTM is reached;
//   * `program_id` omitted resolves the caller's own program through the board read;
//   * a CTM refusal body is relayed unchanged (the tool neither swallows nor rewrites it).

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const {
  TOOLS,
  TOOL_NAMES,
  ANNOTATIONS,
  executeProgramPublicationHold,
} = require('../lib/program-grant-tools');

const TOOL_NAME = 'memda_program_publication_hold';

function fakeClient(overrides = {}) {
  const calls = { get: [], set: [], board: [] };
  const client = {
    calls,
    programPublicationHoldGet: async (opts) => {
      calls.get.push(opts);
      return { ok: true, hold: { held: true, at: '2026-11-24T00:00:00.000Z', by_session: opts.callerSessionId, reason: 'freeze' } };
    },
    programPublicationHoldSet: async (opts) => {
      calls.set.push(opts);
      return {
        ok: true,
        hold: { held: opts.held, at: '2026-11-24T00:00:00.000Z', by_session: opts.callerSessionId, reason: opts.reason },
        mirrored: ['/w/lane'],
        mirror_failures: [],
      };
    },
    programBoard: async (opts) => {
      calls.board.push(opts);
      return { ok: true, program: { id: 'prg_own' } };
    },
    ...overrides,
  };
  return client;
}

describe('memda_program_publication_hold: the tool declaration', () => {
  test('is declared, annotated and never exposes the injected caller identity as an argument', () => {
    const tool = TOOLS.find((item) => item.name === TOOL_NAME);
    assert.ok(tool, 'the tool is declared');
    assert.ok(TOOL_NAMES.includes(TOOL_NAME));
    assert.ok(ANNOTATIONS[TOOL_NAME], 'an annotation entry exists');
    assert.equal('parent_agent_session_id' in tool.inputSchema.properties, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['held', 'program_id', 'reason', 'timeout_ms']);
    assert.equal('required' in tool.inputSchema, false, 'every field is optional (omit held to read)');
  });
});

describe('memda_program_publication_hold: read vs set', () => {
  test('omitting `held` reads through the GET door', async () => {
    const client = fakeClient();
    const result = await executeProgramPublicationHold(client, { program_id: 'prg_1' }, { parentAgentSessionId: 'sess-em' });
    assert.deepEqual(client.calls.get, [{ callerSessionId: 'sess-em', programId: 'prg_1', timeoutMs: 30000 }]);
    assert.deepEqual(client.calls.set, []);
    assert.equal(result.hold.held, true);
  });

  test('a boolean `held` writes through the POST door, carrying `reason`', async () => {
    const client = fakeClient();
    const result = await executeProgramPublicationHold(
      client,
      { program_id: 'prg_1', held: true, reason: 'owner freeze' },
      { parentAgentSessionId: 'sess-em' },
    );
    assert.deepEqual(client.calls.set, [{ callerSessionId: 'sess-em', programId: 'prg_1', held: true, reason: 'owner freeze', timeoutMs: 30000 }]);
    assert.deepEqual(client.calls.get, []);
    assert.equal(result.hold.held, true);
  });

  test('`held:false` releases; a non-boolean `held` is refused before CTM is reached', async () => {
    const client = fakeClient();
    await executeProgramPublicationHold(client, { program_id: 'prg_1', held: false }, { parentAgentSessionId: 'sess-em' });
    assert.equal(client.calls.set[0].held, false);
    assert.equal(client.calls.set[0].reason, undefined, 'a release that names no reason sends none');

    const refused = fakeClient();
    await assert.rejects(
      () => executeProgramPublicationHold(refused, { program_id: 'prg_1', held: 'yes' }, { parentAgentSessionId: 'sess-em' }),
      (error) => error.code === 'held_invalid',
    );
    assert.equal(refused.calls.set.length + refused.calls.get.length, 0, 'CTM was never called');
  });
});

describe('memda_program_publication_hold: the caller identity is the proxy\'s', () => {
  test('the injected context identity is used, and a caller-supplied `session` is not an identity', async () => {
    const client = fakeClient();
    const fromContext = await executeProgramPublicationHold(
      client,
      { program_id: 'prg_1', held: true, session: 'forged-session' },
      { parentAgentSessionId: 'ctx-session' },
    );
    assert.equal(client.calls.set[0].callerSessionId, 'ctx-session', 'the context identity wins over a supplied session');
    assert.equal(fromContext.hold.by_session, 'ctx-session');

    const injected = fakeClient();
    await executeProgramPublicationHold(
      injected,
      { program_id: 'prg_1', held: true, parent_agent_session_id: 'proxy-injected' },
      { parentAgentSessionId: 'ctx-session' },
    );
    assert.equal(injected.calls.set[0].callerSessionId, 'proxy-injected', 'the proxy-injected value wins (the proxy overwrites, this only mirrors)');

    const anonymous = fakeClient();
    await assert.rejects(
      () => executeProgramPublicationHold(anonymous, { program_id: 'prg_1', held: true, session: 'forged' }),
      (error) => error.code === 'caller_unresolved',
    );
    assert.equal(anonymous.calls.set.length + anonymous.calls.get.length, 0, 'no identity: CTM was never called');
  });
});

describe('memda_program_publication_hold: program resolution and refusal relay', () => {
  test('`program_id` omitted resolves the caller\'s own program through the board read', async () => {
    const client = fakeClient();
    await executeProgramPublicationHold(client, { held: true }, { parentAgentSessionId: 'sess-em' });
    assert.deepEqual(client.calls.board, [{ callerSessionId: 'sess-em', timeoutMs: 30000 }]);
    assert.equal(client.calls.set[0].programId, 'prg_own');
  });

  test('a CTM refusal body is relayed unchanged', async () => {
    const refusal = { ok: false, error: 'not_em' };
    const client = fakeClient({ programPublicationHoldSet: async () => refusal });
    const result = await executeProgramPublicationHold(client, { program_id: 'prg_1', held: true }, { parentAgentSessionId: 'sess-tl' });
    assert.equal(result, refusal, 'the refusal object is returned as-is, never swallowed or rewritten');
  });

  test('a board that names no program refuses locally with program_not_found', async () => {
    const client = fakeClient({ programBoard: async () => ({ ok: true, program: null }) });
    await assert.rejects(
      () => executeProgramPublicationHold(client, { held: true }, { parentAgentSessionId: 'sess-em' }),
      (error) => error.code === 'program_not_found',
    );
  });
});

// The dispatch row (mcp-server/parts/02-build-degraded.js#dispatchFamilyTool) routes this name to
// lib/program-grant-tools.js, and the ctm-context-client part reaches /api/programs/:id/publication-hold
// with the caller's session as `X-CTM-Session-Id` (the read) and as both that header and the body's
// `session` (the write). Stub the transport (no live CTM) and drive the composed client; the served
// tool list itself is pinned by tests-integration/mcp-server.test (100 tools).
describe('memda_program_publication_hold: through the composed CTM transport', () => {
  function captureFetch() {
    const calls = [];
    const realFetch = global.fetch;
    const realBase = process.env.CTM_API_BASE_URL;
    process.env.CTM_API_BASE_URL = 'http://ctm.test';
    global.fetch = async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, hold: { held: false } }) };
    };
    return {
      calls,
      restore() {
        global.fetch = realFetch;
        if (realBase === undefined) delete process.env.CTM_API_BASE_URL;
        else process.env.CTM_API_BASE_URL = realBase;
      },
    };
  }

  test('an omitted `held` GETs the route; a boolean `held` POSTs the route with the caller session', async () => {
    // The COMPOSED client (memory/ctm-context-client, the object the server hands every program tool) —
    // not ../mcp-server, whose import graph would tip a 25%-reach hub (test-reach-lint).
    const client = require('../memory/ctm-context-client');
    const ctx = { parentAgentSessionId: 'sess-em' };
    const capture = captureFetch();
    try {
      await executeProgramPublicationHold(client, { program_id: 'prg_1' }, ctx);
      assert.equal(capture.calls[0].url, 'http://ctm.test/api/programs/prg_1/publication-hold');
      assert.equal(capture.calls[0].options.method, 'GET');
      assert.equal(capture.calls[0].options.headers['X-CTM-Session-Id'], 'sess-em');

      await executeProgramPublicationHold(client, { program_id: 'prg_1', held: true, reason: 'freeze' }, ctx);
      assert.equal(capture.calls[1].url, 'http://ctm.test/api/programs/prg_1/publication-hold');
      assert.equal(capture.calls[1].options.method, 'POST');
      assert.equal(capture.calls[1].options.headers['X-CTM-Session-Id'], 'sess-em');
      assert.deepEqual(JSON.parse(capture.calls[1].options.body), { session: 'sess-em', held: true, reason: 'freeze' });
    } finally {
      capture.restore();
    }
  });
});
