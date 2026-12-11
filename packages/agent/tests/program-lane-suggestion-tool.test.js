'use strict';

// B2: the program lane number is a SUGGESTION, and every CTM user can see and
// change it from Memda. This file pins the three half-contracts the SA reads and sends:
//
//   * the declarations: `memda_program_lane_create` / `memda_program_lane_resume` carry
//     `over_suggestion_said` ("The owner's own words allowing more lanes than the suggestion; only when
//     the owner said it"), and the new `memda_program_lane_suggestion` declares max_lanes + said;
//   * the executor -> client translation, with a stub client;
//   * the client -> HTTP body translation, with a stubbed global.fetch: `PUT
//     /api/programs/:id/lane-suggestion` with `{max_lanes, said}` (null clears), and the caller's own
//     program resolved through the board read when no program_id is given.
//
// CTM owns the route, the resolver and the `said` ledger (packages/ctm/lib/program/lane-create.js
// and program-ops.js), so nothing about the suggestion is re-implemented here.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const PROGRAM_TOOLS = require('../lib/program-tools');
const CTM_CLIENT = require('../memory/ctm-context-client');

const tool = (name) => PROGRAM_TOOLS.TOOLS.find((entry) => entry.name === name);
const OWNER_WORDS = 'raise the cap, use as many lanes as this job needs';

describe('B2: the declarations', () => {
  test('memda_program_lane_suggestion is declared with max_lanes + said, and served', () => {
    const entry = tool('memda_program_lane_suggestion');
    assert.ok(entry, 'declared in lib/program-tools.js TOOLS');
    assert.ok(PROGRAM_TOOLS.TOOL_NAMES.includes('memda_program_lane_suggestion'), 'in TOOL_NAMES');
    assert.deepEqual(entry.inputSchema.required, ['max_lanes', 'said']);
    assert.equal(entry.inputSchema.properties.said.type, 'string');
    assert.deepEqual(entry.inputSchema.properties.max_lanes.type, ['number', 'null'], 'null clears the value');
    assert.match(entry.description, /suggestion, never a hard cap/, 'says the number is a suggestion');
    assert.match(entry.description, /OWNER'S OWN WORDS/, 'demands the owner\'s own words');
    assert.match(entry.description, /memda_program_lane_create/, 'names the door it governs');
    assert.equal('parent_agent_session_id' in entry.inputSchema.properties, false,
      'the injected caller identity is never an argument');
  });

  test('the annotations stay honest: an idempotent write, never destructive, closed-world', () => {
    assert.deepEqual(PROGRAM_TOOLS.ANNOTATIONS.memda_program_lane_suggestion, {
      readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    assert.deepEqual(PROGRAM_TOOLS.OUTPUT_SCHEMAS.memda_program_lane_suggestion, { type: 'object', additionalProperties: true });
  });

  test('the create and resume declarations carry over_suggestion_said with the ruled wording', () => {
    const wanted = "The owner's own words allowing more lanes than the suggestion; only when the owner said it";
    for (const name of ['memda_program_lane_create', 'memda_program_lane_resume']) {
      const entry = tool(name);
      assert.equal(entry.inputSchema.properties.over_suggestion_said.type, 'string', `${name} declares the field`);
      assert.equal(entry.inputSchema.properties.over_suggestion_said.description, wanted, `${name} wording`);
      assert.ok(!entry.inputSchema.required.includes('over_suggestion_said'), `${name}: optional`);
    }
    // The old "hard cap" wording is gone from both.
    assert.match(tool('memda_program_lane_create').description, /SUGGESTION, not a hard cap/);
    assert.match(tool('memda_program_lane_resume').description, /SUGGESTED number of live lanes/);
    assert.match(tool('memda_program_start').inputSchema.properties.max_lanes.description, /not a hard cap/);
  });
});

describe('B2: the executors forward over_suggestion_said', () => {
  const client = () => {
    const calls = [];
    return {
      calls,
      programLaneCreate: async (args) => { calls.push(args); return { ok: true }; },
      programLaneResume: async (args) => { calls.push(args); return { ok: true }; },
      programLaneSuggestion: async (args) => { calls.push(args); return { ok: true }; },
    };
  };

  test('lane_create forwards it, and leaves it undefined when the caller never mentioned it', async () => {
    const withWords = client();
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', {
      program_id: 'p1', slug: 'lane-a', lane_class: 'implementation', why_session: 'multi_wp',
      scope_md: 's', source_md: 'src', repo_root: '/repo', over_suggestion_said: OWNER_WORDS,
      parent_agent_session_id: 'sess-em',
    }, {}, withWords);
    assert.equal(withWords.calls[0].overSuggestionSaid, OWNER_WORDS);

    const bare = client();
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', {
      program_id: 'p1', slug: 'lane-a', lane_class: 'implementation', why_session: 'multi_wp',
      scope_md: 's', source_md: 'src', repo_root: '/repo', parent_agent_session_id: 'sess-em',
    }, {}, bare);
    assert.equal(bare.calls[0].overSuggestionSaid, undefined, 'an unmentioned field is not invented');
  });

  test('lane_resume forwards it', async () => {
    const stub = client();
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_resume', {
      ticket_id: 'lane_1', over_suggestion_said: OWNER_WORDS, parent_agent_session_id: 'sess-em',
    }, {}, stub);
    assert.deepEqual(stub.calls[0], {
      callerSessionId: 'sess-em', ticketId: 'lane_1', overSuggestionSaid: OWNER_WORDS, timeoutMs: 30000,
    });
  });

  test('lane_suggestion forwards max_lanes (null passes through) and the said', async () => {
    const stub = client();
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_suggestion', {
      program_id: 'p1', max_lanes: 40, said: OWNER_WORDS, parent_agent_session_id: 'sess-em',
    }, {}, stub);
    assert.deepEqual(stub.calls[0], {
      callerSessionId: 'sess-em', programId: 'p1', maxLanes: 40, said: OWNER_WORDS, timeoutMs: 30000,
    });

    const clear = client();
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_suggestion', {
      program_id: 'p1', max_lanes: null, said: 'back to the default', parent_agent_session_id: 'sess-em',
    }, {}, clear);
    assert.equal(clear.calls[0].maxLanes, null, 'null is a value (clear), never "absent"');

    // `said` is required: a caller that omits it is refused before any HTTP call is made.
    await assert.rejects(
      () => PROGRAM_TOOLS.runProgramTool('memda_program_lane_suggestion', {
        program_id: 'p1', max_lanes: 3, parent_agent_session_id: 'sess-em',
      }, {}, client()),
      /said/,
    );
  });
});

describe('B2: the client -> HTTP body translation', () => {
  let originalFetch;
  let savedEnv;
  let requests;
  let boardBody;

  beforeEach(() => {
    originalFetch = global.fetch;
    savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    process.env.CTM_API_BASE_URL = 'http://ctm-program-lane-suggestion.test';
    delete process.env.CTM_TOKEN;
    requests = [];
    boardBody = { ok: true, program: { id: 'prog_1' } };
    global.fetch = async (url, init) => {
      requests.push({
        url: String(url),
        method: (init && init.method) || 'GET',
        headers: (init && init.headers) || {},
        body: init && init.body ? JSON.parse(init.body) : undefined,
      });
      const isBoard = String(url).includes('/board');
      const text = JSON.stringify(isBoard ? boardBody : { ok: true, program_id: 'prog_1', suggestion: { value: 40, source: 'program' } });
      return { ok: true, status: 200, statusText: '200', async text() { return text; } };
    };
    CTM_CLIENT.resetApiState();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('programLaneSuggestion PUTs {max_lanes, said} to the lane-suggestion route with the caller header', async () => {
    const result = await CTM_CLIENT.programLaneSuggestion({ callerSessionId: 'em-1', programId: 'prog_1', maxLanes: 40, said: OWNER_WORDS });
    assert.deepEqual(result, { ok: true, program_id: 'prog_1', suggestion: { value: 40, source: 'program' } });
    assert.equal(requests.length, 1, 'no extra read when the program is named');
    assert.equal(requests[0].url, 'http://ctm-program-lane-suggestion.test/api/programs/prog_1/lane-suggestion');
    assert.equal(requests[0].method, 'PUT');
    assert.equal(requests[0].headers['X-CTM-Session-Id'], 'em-1');
    assert.deepEqual(requests[0].body, { max_lanes: 40, said: OWNER_WORDS });
  });

  test('a null max_lanes rides the body as null (clear), and an omitted one is sent as null', async () => {
    await CTM_CLIENT.programLaneSuggestion({ callerSessionId: 'em-1', programId: 'prog_1', maxLanes: null, said: OWNER_WORDS });
    assert.deepEqual(requests[0].body, { max_lanes: null, said: OWNER_WORDS });
    requests = [];
    await CTM_CLIENT.programLaneSuggestion({ callerSessionId: 'em-1', programId: 'prog_1', said: OWNER_WORDS });
    assert.deepEqual(requests[0].body, { max_lanes: null, said: OWNER_WORDS });
  });

  test('with no program id the client resolves the caller\'s OWN program through the board read', async () => {
    await CTM_CLIENT.programLaneSuggestion({ callerSessionId: 'em-1', maxLanes: 12, said: OWNER_WORDS });
    assert.equal(requests.length, 2, 'one board read, then the write');
    assert.equal(requests[0].url, 'http://ctm-program-lane-suggestion.test/api/programs/mine/board');
    assert.equal(requests[1].url, 'http://ctm-program-lane-suggestion.test/api/programs/prog_1/lane-suggestion');
    assert.equal(requests[1].method, 'PUT');
    assert.deepEqual(requests[1].body, { max_lanes: 12, said: OWNER_WORDS });

    // A caller with no program at all is refused without inventing an id.
    requests = [];
    boardBody = { ok: true, program: null };
    await assert.rejects(
      () => CTM_CLIENT.programLaneSuggestion({ callerSessionId: 'em-1', maxLanes: 12, said: OWNER_WORDS }),
      /not in a program/,
    );
    assert.equal(requests.length, 1, 'only the board read happened');
  });

  test('lane create and lane resume put over_suggestion_said on the body only when supplied', async () => {
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-a', laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', overSuggestionSaid: OWNER_WORDS,
    });
    assert.equal(requests[0].body.over_suggestion_said, OWNER_WORDS);
    requests = [];
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-a', laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 's', sourceMd: 'src', repoRoot: '/repo',
    });
    assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'over_suggestion_said'), false,
      'a caller that never mentioned the field posts the pre-B2 body');
    requests = [];
    await CTM_CLIENT.programLaneResume({ callerSessionId: 'em-1', ticketId: 'lane_1', overSuggestionSaid: OWNER_WORDS });
    assert.deepEqual(requests[0].body, { over_suggestion_said: OWNER_WORDS });
    requests = [];
    await CTM_CLIENT.programLaneResume({ callerSessionId: 'em-1', ticketId: 'lane_1' });
    assert.deepEqual(requests[0].body, {}, 'no owner words -> an empty body, exactly as before');
  });
});
