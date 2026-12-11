'use strict';

// Closing a lane is no longer "bookkeeping": memda_program_lane_end ends the lane AND
// CLOSES its session — it leaves Active Sessions, Recent Sessions keeps its transcript, and
// memda_program_lane_resume reopens it by relaunching the SAME session with its full history — unless
// the EM passes keep_session:true because it will message that lane again within the hour. This file
// pins the three half-contracts the SA reads and sends:
//
//   The lane_end declaration: the "session is not killed" claim is gone, the text says the
//             session is closed (leaves Active Sessions; Recent Sessions keeps it) unless
//             keep_session:true, names the session.state enum and points away from the session-cleanup
//             endpoint, and the schema carries the boolean keep_session.
//   The lane_resume declaration: it reopens a CLOSED lane by relaunching the SAME session
//             (full history), within max_lanes (lane_cap_reached otherwise).
//   memda_program_lane_end({ticket_id, outcome, keep_session:true}) reaches CTM as
//          keep_session:true on the POST /api/programs/lanes/:ticket/end body — and a caller that never
//          mentioned the field posts the earlier body with no keep_session key at all.
//
// The executor -> client translation is pinned with a stub client; the client -> HTTP body translation
// with a stubbed global.fetch (same pattern as ctm-context-client-program-adopt.test.js). CTM owns the
// route, the park and every refusal (packages/ctm/lib/program/lane-close.js), so nothing about
// parking behaviour is re-implemented here.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const PROGRAM_TOOLS = require('../lib/program-tools');
const CTM_CLIENT = require('../memory/ctm-context-client');
// The tree's own layout, never re-spelled (tools/lib-repo-layout.js#projectDirs): the oss export moves
// `packages/ctm/` -> `packages/ctm/`, so a literal directory name is stale there. Required the
// way other memda tests resolve it (`tests/` -> `../../../tools/lib-repo-layout`).
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;

const tool = (name) => PROGRAM_TOOLS.TOOLS.find((entry) => entry.name === name);

describe('the memda_program_lane_end declaration', () => {
  test('the description says the end CLOSES the session, and how it can be reopened', () => {
    const entry = tool('memda_program_lane_end');
    assert.ok(entry, 'memda_program_lane_end is declared in lib/program-tools.js TOOLS');
    assert.ok(!entry.description.includes('not killed'),
      'the old "the session is not killed by this call" claim must be gone');
    assert.ok(!entry.description.includes('bookkeeping'),
      'the old "This is bookkeeping" framing must be gone');
    // There is no parker in the text any more — the close is a close, so "parked" would
    // name a mechanism CTM no longer has.
    assert.ok(!entry.description.includes('parked'),
      'the earlier "parked" wording is gone (the session is CLOSED, not parked)');
    assert.match(entry.description, /closes its session/, 'says the end closes the lane\'s session');
    assert.match(entry.description, /leaves Active Sessions/, 'says where the session goes');
    assert.match(entry.description, /Recent Sessions keeps its transcript/, 'says the transcript is kept');
    assert.match(entry.description, /relaunching the SAME session with its full history/,
      'says how it comes back');
    assert.match(entry.description, /memda_program_lane_resume/, 'names the door that reopens it');
    assert.match(entry.description, /keep_session:true/, 'states the keep_session:true exception');
    assert.match(entry.description, /at most one hour/, 'bounds the keep window');
    // The refusal names its blockers, and cleanup is never the way to close a lane.
    assert.match(entry.description,
      /closed \| already_closed \| deferred \| released \| kept \| remote \| no_session \| failed/,
      'the response\'s session.state enum is the one closeLaneSession returns');
    assert.match(entry.description, /deferred close lists its blockers/, 'a deferred close names its blockers');
    assert.match(entry.description, /session-cleanup endpoint/, 'points away from the cleanup endpoint');
  });

  test('the schema carries a boolean keep_session and requires only ticket_id (outcome is optional for an ended-lane unlanded_ack)', () => {
    const entry = tool('memda_program_lane_end');
    assert.equal(entry.inputSchema.properties.keep_session.type, 'boolean');
    // The gate's fourth outcome — a lane adopted only for the record.
    assert.deepEqual(entry.inputSchema.properties.outcome.enum, ['completed', 'dropped', 'stopped', 'adopted_closed']);
    assert.deepEqual(entry.inputSchema.required, ['ticket_id']);
    assert.equal('parent_agent_session_id' in entry.inputSchema.properties, false,
      'the injected caller identity is never an argument');
  });

  test('the hints stay honest: a reversible session side effect, never destructive, still idempotent', () => {
    assert.deepEqual(PROGRAM_TOOLS.ANNOTATIONS.memda_program_lane_end, {
      readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
  });
});

describe('the memda_program_lane_resume declaration', () => {
  test('the description says it reopens a CLOSED lane by relaunching the same session', () => {
    const entry = tool('memda_program_lane_resume');
    assert.ok(entry, 'memda_program_lane_resume is declared in lib/program-tools.js TOOLS');
    assert.match(entry.description, /reopens a CLOSED lane/, 'says a closed lane is reopened');
    assert.match(entry.description, /relaunching the SAME session/, 'says the SAME session is relaunched');
    assert.match(entry.description, /full history/, 'says the same session comes back with its history');
    // The number is no longer described as a cap. The refusal keeps its
    // code, and the description names the suggestion AND the field that goes past it.
    assert.match(entry.description, /SUGGESTED number of live lanes/, 'names the suggestion');
    assert.match(entry.description, /lane_cap_reached/, 'names the refusal at the suggestion');
    assert.match(entry.description, /over_suggestion_said/, 'says how to go past it');
  });
});

describe('the executor forwards keep_session only when the caller supplied a boolean', () => {
  const client = () => {
    const calls = [];
    return {
      calls,
      programLaneEnd: async (args) => { calls.push(args); return { ok: true }; },
    };
  };

  test('keep_session:true reaches the client as keepSession:true', async () => {
    const stub = client();
    await PROGRAM_TOOLS.runProgramTool(
      'memda_program_lane_end',
      { ticket_id: 'lane_1', outcome: 'completed', keep_session: true, parent_agent_session_id: 'sess-em' },
      {},
      stub,
    );
    assert.equal(stub.calls.length, 1);
    assert.deepEqual(stub.calls[0], {
      callerSessionId: 'sess-em', ticketId: 'lane_1', outcome: 'completed', reason: undefined, keepSession: true, acceptUnverifiedReason: undefined, timeoutMs: 30000,
    });
  });

  test('a caller that never mentioned keep_session leaves it undefined (the client omits the key)', async () => {
    for (const value of [undefined, 'true', 1, null]) {
      const stub = client();
      await PROGRAM_TOOLS.runProgramTool(
        'memda_program_lane_end',
        { ticket_id: 'lane_1', outcome: 'stopped', keep_session: value, parent_agent_session_id: 'sess-em' },
        {},
        stub,
      );
      assert.equal(stub.calls[0].keepSession, undefined, `value ${String(value)} is not a boolean and must not be forwarded`);
    }
  });
});

describe('the client puts keep_session on the HTTP body only when it is a boolean', () => {
  let originalFetch;
  let savedEnv;
  let requests;

  beforeEach(() => {
    originalFetch = global.fetch;
    savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    process.env.CTM_API_BASE_URL = 'http://ctm-program-tools-lane-close.test';
    delete process.env.CTM_TOKEN;
    requests = [];
    global.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init && init.method, headers: init && init.headers, body: init && init.body ? JSON.parse(init.body) : undefined });
      const text = JSON.stringify({ ok: true, session: { state: 'closed' } });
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

  test('programLaneEnd({keepSession:true}) posts keep_session:true to the lane end route', async () => {
    await CTM_CLIENT.programLaneEnd({ callerSessionId: 'em-1', ticketId: 'lane_1', outcome: 'completed', keepSession: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://ctm-program-tools-lane-close.test/api/programs/lanes/lane_1/end');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers['X-CTM-Session-Id'], 'em-1');
    assert.equal(requests[0].body.keep_session, true);
    assert.equal(requests[0].body.outcome, 'completed');
  });

  test('without a boolean keepSession the body is exactly {outcome, reason} — no keep_session key', async () => {
    for (const value of [undefined, null, 'true', 1, 0]) {
      requests = [];
      await CTM_CLIENT.programLaneEnd({ callerSessionId: 'em-1', ticketId: 'lane_1', outcome: 'dropped', reason: 'owner dropped it', keepSession: value });
      assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'keep_session'), false, `value ${String(value)}`);
      assert.deepEqual(requests[0].body, { outcome: 'dropped', reason: 'owner dropped it' });
    }
  });
});

// The client -> HTTP body translation for the gate's `accept_unverified_reason`. CTM's
// lane_end refuses a `completed` lane whose evidence record holds nothing checkable
// (`completed_unverified`) unless the EM records WHY it accepts it as-is, so the EM's own words must
// reach the POST body — and a caller that never mentioned the field posts byte-for-byte the earlier
// body with no `accept_unverified_reason` key at all.
describe('the client puts accept_unverified_reason on the HTTP body only when the EM gave one', () => {
  let originalFetch;
  let savedEnv;
  let requests;

  beforeEach(() => {
    originalFetch = global.fetch;
    savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    process.env.CTM_API_BASE_URL = 'http://ctm-program-tools-lane-close.test';
    delete process.env.CTM_TOKEN;
    requests = [];
    global.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init && init.method, headers: init && init.headers, body: init && init.body ? JSON.parse(init.body) : undefined });
      const text = JSON.stringify({ ok: true, session: { state: 'closed' } });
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

  test('programLaneEnd({acceptUnverifiedReason}) posts accept_unverified_reason to the lane end route', async () => {
    await CTM_CLIENT.programLaneEnd({
      callerSessionId: 'em-1', ticketId: 'lane_1', outcome: 'completed', acceptUnverifiedReason: 'landed by hand, no job id',
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://ctm-program-tools-lane-close.test/api/programs/lanes/lane_1/end');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers['X-CTM-Session-Id'], 'em-1');
    assert.equal(requests[0].body.accept_unverified_reason, 'landed by hand, no job id');
    assert.equal(requests[0].body.outcome, 'completed');
  });

  test('a caller that never mentioned acceptUnverifiedReason leaves the key off the body', async () => {
    await CTM_CLIENT.programLaneEnd({ callerSessionId: 'em-1', ticketId: 'lane_1', outcome: 'completed', reason: 'done' });
    assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'accept_unverified_reason'), false,
      'the earlier body carries no accept_unverified_reason key');
    assert.deepEqual(requests[0].body, { outcome: 'completed', reason: 'done' });
  });

  test('next_step / next_step_waiver reach the lane end body only when given', async () => {
    const nextStep = { kind: 'implement', text: 'start the implementation lane', needs_owner: false };
    await CTM_CLIENT.programLaneEnd({ callerSessionId: 'em-1', ticketId: 'lane_1', outcome: 'completed', nextStep });
    assert.deepEqual(requests[0].body.next_step, nextStep);
    assert.equal('next_step_waiver' in requests[0].body, false);
    await CTM_CLIENT.programLaneEnd({ callerSessionId: 'em-1', ticketId: 'lane_1', outcome: 'completed', nextStepWaiver: 'fixture: no follow-on work' });
    assert.equal(requests[1].body.next_step_waiver, 'fixture: no follow-on work');
    assert.equal('next_step' in requests[1].body, false);
  });

  test('follows_up reaches the lane create body only when given', async () => {
    const base = {
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
    };
    await CTM_CLIENT.programLaneCreate({ ...base, followsUp: 'fu_0123456789abcdef' });
    assert.equal(requests[0].body.follows_up, 'fu_0123456789abcdef');
    await CTM_CLIENT.programLaneCreate(base);
    assert.equal('follows_up' in requests[1].body, false);
  });
});

// The EM's key door is declared, annotated and dispatched.
describe('memda_program_lane_key', () => {
  test('the memda tool is declared, annotated, dispatched and executable', async () => {
    const tool = PROGRAM_TOOLS.TOOLS.find((item) => item.name === 'memda_program_lane_key');
    assert.ok(tool, 'memda_program_lane_key must be declared');
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['dialog_id', 'key', 'note', 'ticket_id', 'timeout_ms']);
    assert.deepEqual([...tool.inputSchema.required], ['ticket_id', 'dialog_id', 'key']);
    assert.deepEqual([...tool.inputSchema.properties.key.enum], ['enter', 'esc', 'up', 'down', 'tab', 'space', 'y', 'n', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
    assert.equal('parent_agent_session_id' in tool.inputSchema.properties, false, 'the injected caller identity is never an argument');
    assert.ok(PROGRAM_TOOLS.TOOL_NAMES.includes('memda_program_lane_key'), 'TOOL_NAMES');
    assert.ok(PROGRAM_TOOLS.ANNOTATIONS.memda_program_lane_key, 'ANNOTATIONS');
    assert.equal(PROGRAM_TOOLS.OUTPUT_SCHEMAS.memda_program_lane_key.type, 'object');
    assert.equal(typeof PROGRAM_TOOLS.PROGRAM_TOOL_EXECUTORS.memda_program_lane_key, 'function');
    assert.equal(typeof PROGRAM_TOOLS.executeProgramLaneKey, 'function');

    const calls = [];
    const fakeClient = { programLaneKey: (args) => { calls.push(args); return { ok: true }; } };
    const answer = await PROGRAM_TOOLS.runProgramTool('memda_program_lane_key', {
      ticket_id: 'tkt-fixture', dialog_id: '0123456789abcdef', key: 'enter', note: 'go on',
    }, { parentAgentSessionId: 'em-fixture-session' }, fakeClient);
    assert.deepEqual(answer, { ok: true });
    assert.deepEqual(calls, [{
      callerSessionId: 'em-fixture-session', ticketId: 'tkt-fixture', dialogId: '0123456789abcdef', key: 'enter', note: 'go on', timeoutMs: 30000,
    }]);
  });
});

// The memda half of the per-lane OWNER model request — `model`/`owner_said`/`needs` on the create door, each
// reaching the POST /api/programs/:id/lanes body ONLY when the caller supplied it (so a create that names
// no model posts the earlier body byte-for-byte). CTM owns every refusal (owner_said_required |
// needs_invalid | invalid_model), so nothing about the refusals is re-implemented here.
describe('memda_program_lane_create forwards model / owner_said / needs', () => {
  test('the declaration carries the three fields and the owner-said warning', () => {
    const entry = tool('memda_program_lane_create');
    assert.ok(entry, 'memda_program_lane_create is declared');
    assert.equal(entry.inputSchema.properties.model.type, 'string');
    assert.equal(entry.inputSchema.properties.owner_said.type, 'string');
    assert.deepEqual(entry.inputSchema.properties.needs.items.enum, ['web_research', 'long_context', 'multi_repo'],
      'needs is the closed set');
    assert.match(entry.inputSchema.properties.model.description, /only with the owner's own words for THIS lane; never on your own judgment/,
      'the model description carries the warning verbatim');
  });

  // The create door carries the lane's declared write SCOPE. The property is
  // optional on the wire (a non-economy lane may omit it), but the DESCRIPTION must say an economy lane
  // needs it — otherwise the EM has no way to learn why its economy claim was refused.
  test('the declaration carries scope_paths, and the description says economy needs it', () => {
    const entry = tool('memda_program_lane_create');
    const field = entry.inputSchema.properties.scope_paths;
    assert.ok(field, 'memda_program_lane_create declares scope_paths');
    assert.equal(field.type, 'array');
    assert.equal(field.items.type, 'string');
    assert.equal(field.maxItems, 64);
    assert.match(field.description, /refused economy_not_allowed\/scope_paths_required/,
      'the property description names the empty-scope refusal');
    assert.match(field.description, /refused protected_path/, 'the property description names the protected-path refusal');
    assert.ok(!entry.inputSchema.required.includes('scope_paths'), 'scope_paths is optional on the wire');
    // The TOOL DESCRIPTION (not only the property) must name scope_paths and say an
    // economy (delegate-model) lane needs it.
    assert.match(entry.description, /scope_paths/, 'the tool description mentions scope_paths');
    assert.match(entry.description, /Economy \(delegate-model\) lanes must pass scope_paths/,
      'the tool description says economy lanes must pass scope_paths');
    assert.match(entry.description, /economy is refused \(scope_paths_required\)/,
      'the tool description names the refusal the EM will see');
  });

  // The create
  // door carries the lane's declared WORK TYPE (and, for `transform`, the command that reproduces the
  // change). Optional on the wire — an Opus-led lane needs neither — but the DESCRIPTION must say an
  // economy-led lane needs one, and name the refusal, or the EM has no way to learn why it was refused.
  test('the declaration carries work_type and transform_cmd, and the description names the refusal', () => {
    const entry = tool('memda_program_lane_create');
    const field = entry.inputSchema.properties.work_type;
    assert.ok(field, 'memda_program_lane_create declares work_type');
    assert.equal(field.type, 'string');
    assert.deepEqual(field.enum, ['facts', 'design_doc', 'docs', 'ops', 'transform', 'burndown', 'test_fix', 'bugfix', 'feature', 'tooling', 'owner_text'],
      'the closed set of eleven work types, in the CTM module\'s own order');
    assert.ok(!entry.inputSchema.required.includes('work_type'), 'work_type is optional on the wire (required only on a delegate lead, by CTM)');
    const transform = entry.inputSchema.properties.transform_cmd;
    assert.ok(transform, 'memda_program_lane_create declares transform_cmd');
    assert.equal(transform.type, 'string');
    assert.match(transform.description, /required when work_type is transform/, 'the property says when it is required');
    assert.match(field.description, /invalid_request \(field work_type\)/, 'the property description names the work_type refusal');
    assert.match(entry.description, /work_type/, 'the tool description mentions work_type');
    assert.match(entry.description, /invalid_request \(field work_type \| scope_paths \| transform_cmd\)/,
      'the tool description names the refusal the EM will see');
  });

  test('the executor forwards the three fields only when the caller supplied them', async () => {
    const calls = [];
    const stub = { programLaneCreate: async (args) => { calls.push(args); return { ok: true }; } };
    const base = {
      program_id: 'prog_1', slug: 'lane-1', lane_class: 'implementation', why_session: 'multi_wp',
      scope_md: 'scope', source_md: 'src', parent_agent_session_id: 'sess-em',
    };
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', {
      ...base, model: 'opus 5.5', owner_said: 'spin up a second lane for this job', needs: ['web_research', 'web_research'],
      scope_paths: [`${CTM_DIR}/lib/program/report.js`],
    }, {}, stub);
    assert.equal(calls[0].model, 'opus 5.5');
    assert.equal(calls[0].ownerSaid, 'spin up a second lane for this job');
    assert.deepEqual(calls[0].needs, ['web_research', 'web_research'], 'the executor forwards needs verbatim (CTM owns validation)');
    assert.deepEqual(calls[0].scopePaths, [`${CTM_DIR}/lib/program/report.js`],
      'the executor forwards scope_paths as scopePaths');

    calls.length = 0;
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', base, {}, stub);
    assert.equal(calls[0].model, undefined, 'no model named ⇒ nothing forwarded');
    assert.equal(calls[0].ownerSaid, undefined);
    assert.equal(calls[0].needs, undefined);
    assert.equal(calls[0].scopePaths, undefined, 'no scope_paths named ⇒ nothing forwarded (CTM owns the refusal)');
  });

  // The executor forwards the declared work type and the transform command the same
  // way — only when the caller supplied them, so a create that names neither posts the pre-change call.
  test('the executor forwards work_type and transform_cmd only when the caller supplied them', async () => {
    const calls = [];
    const stub = { programLaneCreate: async (args) => { calls.push(args); return { ok: true }; } };
    const base = {
      program_id: 'prog_1', slug: 'lane-1', lane_class: 'implementation', why_session: 'multi_wp',
      scope_md: 'scope', source_md: 'src', parent_agent_session_id: 'sess-em',
    };
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', {
      ...base, work_type: 'transform', transform_cmd: `node tools/split-file.js ${CTM_DIR}/lib/x.js`,
    }, {}, stub);
    assert.equal(calls[0].workType, 'transform');
    assert.equal(calls[0].transformCmd, `node tools/split-file.js ${CTM_DIR}/lib/x.js`);

    calls.length = 0;
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', base, {}, stub);
    assert.equal(calls[0].workType, undefined, 'no work_type named ⇒ nothing forwarded');
    assert.equal(calls[0].transformCmd, undefined, 'no transform_cmd named ⇒ nothing forwarded');
  });

  // The two
  // declared NATURE fields ride the executor's call to the client ONLY when the caller supplied them, so a
  // create that names neither is byte-for-byte the earlier call and CTM keeps every refusal.
  test('the executor forwards judgement_kinds and recipe_ref only when the caller supplied them', async () => {
    const entry = tool('memda_program_lane_create');
    const kinds = entry.inputSchema.properties.judgement_kinds;
    assert.ok(kinds, 'memda_program_lane_create declares judgement_kinds');
    assert.equal(kinds.type, 'array');
    assert.equal(kinds.items.type, 'string');
    assert.equal(kinds.maxItems, 7, 'at most the seven declared kinds');
    assert.deepEqual(kinds.items.enum,
      ['matcher', 'ordering', 'contract', 'timing', 'external_contract', 'design_choice', 'per_site_behaviour'],
      'the closed set of seven judgement kinds');
    assert.match(kinds.description, /non-empty means judgement work/, 'the property says what a non-empty list means');
    const ref = entry.inputSchema.properties.recipe_ref;
    assert.ok(ref, 'memda_program_lane_create declares recipe_ref');
    assert.equal(ref.type, 'string');
    assert.equal(ref.maxLength, 512);
    assert.match(ref.description, /makes the lane recipe work/, 'the property says what a resolving ref means');

    const calls = [];
    const stub = { programLaneCreate: async (args) => { calls.push(args); return { ok: true }; } };
    const base = {
      program_id: 'prog_1', slug: 'lane-1', lane_class: 'implementation', why_session: 'multi_wp',
      scope_md: 'scope', source_md: 'src', parent_agent_session_id: 'sess-em',
    };
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', {
      ...base, judgement_kinds: ['matcher', 'ordering'], recipe_ref: 'docs/recipe.md',
    }, {}, stub);
    assert.deepEqual(calls[0].judgementKinds, ['matcher', 'ordering'], 'the executor forwards judgement_kinds verbatim (CTM owns validation)');
    assert.equal(calls[0].recipeRef, 'docs/recipe.md', 'the executor forwards recipe_ref as recipeRef');

    calls.length = 0;
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', base, {}, stub);
    assert.equal(calls[0].judgementKinds, undefined, 'no judgement_kinds named ⇒ nothing forwarded');
    assert.equal(calls[0].recipeRef, undefined, 'no recipe_ref named ⇒ nothing forwarded');
  });
});

describe('the client puts model / owner_said / needs on the create body only when defined', () => {
  let originalFetch;
  let savedEnv;
  let requests;

  beforeEach(() => {
    originalFetch = global.fetch;
    savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    process.env.CTM_API_BASE_URL = 'http://ctm-program-tools-lane-close.test';
    delete process.env.CTM_TOKEN;
    requests = [];
    global.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init && init.method, headers: init && init.headers, body: init && init.body ? JSON.parse(init.body) : undefined });
      const text = JSON.stringify({ ok: true, ticket_id: 'lane_1' });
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

  test('programLaneCreate({model, ownerSaid, needs}) posts model/owner_said/needs to the lanes route', async () => {
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
      model: 'opus 5.5', ownerSaid: 'spin up a second lane for this job', needs: ['web_research'],
      scopePaths: [`${CTM_DIR}/lib/program/report.js`],
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://ctm-program-tools-lane-close.test/api/programs/prog_1/lanes');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers['X-CTM-Session-Id'], 'em-1');
    assert.equal(requests[0].body.model, 'opus 5.5');
    assert.equal(requests[0].body.owner_said, 'spin up a second lane for this job');
    assert.deepEqual(requests[0].body.needs, ['web_research']);
    assert.deepEqual(requests[0].body.scope_paths, [`${CTM_DIR}/lib/program/report.js`],
      'a non-empty scope_paths rides the create body');
  });

  test('judgement_kinds / recipe_ref ride the create body only when supplied', async () => {
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
      judgementKinds: ['matcher', 'timing'], recipeRef: 'docs/recipe.md#steps',
    });
    assert.deepEqual(requests[0].body.judgement_kinds, ['matcher', 'timing']);
    assert.equal(requests[0].body.recipe_ref, 'docs/recipe.md#steps');
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
    });
    assert.equal('judgement_kinds' in requests[1].body, false, 'no judgementKinds ⇒ no judgement_kinds key');
    assert.equal('recipe_ref' in requests[1].body, false, 'no recipeRef ⇒ no recipe_ref key');
  });

  test('a caller that declares no scope posts no scope_paths key — empty array included', async () => {
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
    });
    assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'scope_paths'), false,
      'no scopePaths ⇒ no scope_paths key (the earlier body byte-for-byte)');

    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src', scopePaths: [],
    });
    assert.equal(Object.prototype.hasOwnProperty.call(requests[1].body, 'scope_paths'), false,
      'an EMPTY scopePaths array posts no scope_paths key (CTM owns the scope_paths_required refusal)');
  });

  // The END-TO-END MCP input path — tool INPUT args → executor →
  // programLaneCreate client → the exact POST body. This is the literal body the CTM test
  // (packages/ctm/tests/program-lane-create.test.js) feeds into the real
  // HTTP door; the two must stay byte-identical, so this test PINS the body as a JSON literal.
  test('a tool-input scope_paths reaches the POST body through the real client (frozen literal)', async () => {
    // No stub client is passed, so runProgramTool falls through to the REAL ctm-context-client, whose
    // fetch this describe block has stubbed. The tool INPUT args are the only thing this test names.
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', {
      program_id: 'prog_1', slug: 'lane-1', lane_class: 'implementation', why_session: 'multi_wp',
      scope_md: 'scope', source_md: 'src', parent_agent_session_id: 'em-1',
      scope_paths: [`${CTM_DIR}/lib/program/report.js`],
    }, {});
    assert.equal(requests.length, 1, 'the tool input produced exactly one POST');
    assert.equal(requests[0].url, 'http://ctm-program-tools-lane-close.test/api/programs/prog_1/lanes');
    assert.equal(requests[0].method, 'POST');
    // The frozen body literal — byte-identical to the JSON the CTM door test
    // (packages/ctm/tests/program-lane-create.test.js) replays. `title` is
    // absent because the caller named none (JSON.stringify drops `undefined`); `repo_root:''` IS present
    // because the executor forwards an empty string for an un-named root.
    assert.deepEqual(requests[0].body, {
      slug: 'lane-1',
      lane_class: 'implementation',
      why_session: 'multi_wp',
      scope_md: 'scope',
      source_md: 'src',
      repo_root: '',
      scope_paths: [`${CTM_DIR}/lib/program/report.js`],
    });
  });

  test('a caller that names no model posts the earlier body — no model/owner_said/needs key', async () => {
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
    });
    for (const key of ['model', 'owner_said', 'needs']) {
      assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, key), false, `the earlier body carries no ${key} key`);
    }
  });

  // work_type / transform_cmd ride the create body ONLY when defined — a create that
  // names neither posts exactly the pre-change body, and CTM owns the level decision and the refusals.
  test('programLaneCreate({workType, transformCmd}) posts work_type/transform_cmd only when defined', async () => {
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
      workType: 'transform', transformCmd: `node tools/split-file.js ${CTM_DIR}/lib/x.js`,
    });
    assert.equal(requests[0].body.work_type, 'transform');
    assert.equal(requests[0].body.transform_cmd, `node tools/split-file.js ${CTM_DIR}/lib/x.js`);

    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-2', title: 'lane-2',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
    });
    for (const key of ['work_type', 'transform_cmd']) {
      assert.equal(Object.prototype.hasOwnProperty.call(requests[1].body, key), false, `no ${key} named ⇒ no ${key} key on the body`);
    }
  });
});

// A create that
// omits `program_id` must post the literal `mine` — never an empty path segment (`/api/programs//lanes`),
// which CTM's route regex `/api/programs/([^/]+)/lanes` refuses as a 404. `mine` is the sanctioned door:
// CTM resolves it to the caller's own EM program when it has one, and otherwise promotes the caller in
// place. This pins the client -> URL translation only; CTM owns the resolution.
describe('programLaneCreate posts the literal "mine" when no program_id is given', () => {
  let originalFetch;
  let savedEnv;
  let requests;

  beforeEach(() => {
    originalFetch = global.fetch;
    savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    process.env.CTM_API_BASE_URL = 'http://ctm-program-tools-lane-close.test';
    delete process.env.CTM_TOKEN;
    requests = [];
    global.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init && init.method, headers: init && init.headers, body: init && init.body ? JSON.parse(init.body) : undefined });
      const text = JSON.stringify({ ok: true, ticket_id: 'lane_1' });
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

  test('no programId ⇒ /api/programs/mine/lanes (never /api/programs//lanes)', async () => {
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://ctm-program-tools-lane-close.test/api/programs/mine/lanes');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers['X-CTM-Session-Id'], 'em-1');
  });

  test('an empty-string programId is treated as omitted and still posts "mine"', async () => {
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: '', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
    });
    assert.equal(requests[0].url, 'http://ctm-program-tools-lane-close.test/api/programs/mine/lanes');
  });

  test('a named programId is encoded verbatim, not replaced by "mine"', async () => {
    await CTM_CLIENT.programLaneCreate({
      callerSessionId: 'em-1', programId: 'prog_1', slug: 'lane-1', title: 'lane-1',
      laneClass: 'implementation', whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'src',
    });
    assert.equal(requests[0].url, 'http://ctm-program-tools-lane-close.test/api/programs/prog_1/lanes');
  });
});

// `drop_cause` is WHY
// a lane was dropped. It rides program_lane_end, forwarded verbatim (CTM validates the closed set in
// program-ops.js and refuses drop_cause_required), and only when the caller supplied it.
describe('memda_program_lane_end forwards drop_cause', () => {
  test('the executor forwards dropCause only when the caller supplied drop_cause', async () => {
    const calls = [];
    const stub = { programLaneEnd: async (args) => { calls.push(args); return { ok: true }; } };
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_end', {
      ticket_id: 'lane_1', outcome: 'dropped', reason: 'superseded', drop_cause: 'superseded_by_other_lane', parent_agent_session_id: 'sess-em',
    }, {}, stub);
    assert.equal(calls[0].dropCause, 'superseded_by_other_lane');

    calls.length = 0;
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_end', {
      ticket_id: 'lane_1', outcome: 'completed', parent_agent_session_id: 'sess-em',
    }, {}, stub);
    assert.equal('dropCause' in calls[0], false, 'no drop_cause named ⇒ the key is absent (byte-identical earlier call)');
  });
});

describe('the client puts drop_cause on the lane end body only when defined', () => {
  let originalFetch;
  let savedEnv;
  let requests;

  beforeEach(() => {
    originalFetch = global.fetch;
    savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    process.env.CTM_API_BASE_URL = 'http://ctm-program-tools-lane-close.test';
    delete process.env.CTM_TOKEN;
    requests = [];
    global.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init && init.method, headers: init && init.headers, body: init && init.body ? JSON.parse(init.body) : undefined });
      const text = JSON.stringify({ ok: true, session: { state: 'closed' } });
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

  test('programLaneEnd({dropCause}) posts drop_cause to the lane end route', async () => {
    await CTM_CLIENT.programLaneEnd({ callerSessionId: 'em-1', ticketId: 'lane_1', outcome: 'dropped', reason: 'superseded', dropCause: 'superseded_by_other_lane' });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://ctm-program-tools-lane-close.test/api/programs/lanes/lane_1/end');
    assert.equal(requests[0].body.drop_cause, 'superseded_by_other_lane');
    assert.equal(requests[0].body.outcome, 'dropped');
  });

  test('a caller that never mentioned dropCause leaves the key off the body', async () => {
    await CTM_CLIENT.programLaneEnd({ callerSessionId: 'em-1', ticketId: 'lane_1', outcome: 'completed', reason: 'done' });
    assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'drop_cause'), false,
      'the earlier body carries no drop_cause key');
    assert.deepEqual(requests[0].body, { outcome: 'completed', reason: 'done' });
  });
});

// ---------------------------------------------------------------------------------------------------
// `memda_program_usage_limit` — a READ-ONLY report. It joins CTM's open episodes
// (GET /api/usage-limit/episodes) with the caller's program board (GET /api/programs[/:id]/board) and
// returns each episode with ONLY this program's lanes in it. It makes no mutating CTM call; the two
// reads are the whole tool.
//
// The three properties this block pins:
//   (i)   the declaration: read-only + the four hints, in TOOL_NAMES, no identity argument.
//   (ii)  the executor: two reads, no write, and lanes grouped by episode (matched on
//              session.ctmSessionId === lane.ctm_session_id).
//   (iii) the client verb: GET /api/usage-limit/episodes on the authenticated transport.
describe('memda_program_usage_limit is a read-only report', () => {
  const usageLimitTool = PROGRAM_TOOLS.TOOLS.find((entry) => entry.name === 'memda_program_usage_limit');

  test('the declaration is read-only, in TOOL_NAMES, and never exposes the caller identity', () => {
    assert.ok(usageLimitTool, 'declared in lib/program-tools.js TOOLS');
    assert.ok(PROGRAM_TOOLS.TOOL_NAMES.includes('memda_program_usage_limit'), 'in TOOL_NAMES');
    assert.deepEqual(PROGRAM_TOOLS.ANNOTATIONS.memda_program_usage_limit,
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.deepEqual(PROGRAM_TOOLS.OUTPUT_SCHEMAS.memda_program_usage_limit, { type: 'object', additionalProperties: true });
    assert.equal('parent_agent_session_id' in usageLimitTool.inputSchema.properties, false,
      'the injected caller identity is never an argument');
    // The watch doors remain TOOL_NAMES' tail (a contract test pins it) — this tool was inserted before them.
    assert.deepEqual([...PROGRAM_TOOLS.TOOL_NAMES].slice(-2), ['memda_program_watch', 'memda_program_unwatch']);
  });

  test('the executor reads episodes + the board and groups lanes by episode, with no write', async () => {
    const calls = [];
    const stub = {
      async usageLimitEpisodes(opts) { calls.push(['usageLimitEpisodes', opts]); return { episodes: EPISODES }; },
      async programBoard(opts) { calls.push(['programBoard', opts]); return BOARD; },
    };
    const result = await PROGRAM_TOOLS.runProgramTool('memda_program_usage_limit', {}, { parentAgentSessionId: 'em-1' }, stub);
    assert.deepEqual(calls.map(([name]) => name), ['usageLimitEpisodes', 'programBoard'], 'two reads, nothing else');
    assert.equal(calls[1][1].callerSessionId, 'em-1', 'the board read carries the proxy caller identity');
    assert.equal(result.ok, true);
    assert.equal(result.program_id, 'prg_1');
    // One episode holds a lane of THIS program plus a session of another program: only the lane is kept.
    assert.equal(result.episodes.length, 2);
    assert.deepEqual(result.episodes[0].lanes.map((lane) => lane.ticket_id), ['lane_1']);
    assert.equal(result.episodes[0].provider_id, 'claude-code');
    assert.equal(result.episodes[0].limit_kind, 'weekly');
    assert.equal(result.episodes[0].account_label, 'Account 1');
    assert.equal(result.episodes[0].resets_at, 1800000000000);
    // The empty episode (no lane of this program) is dropped whole; the other program's session never rides.
    assert.deepEqual(result.episodes[1].lanes.map((lane) => lane.ticket_id), ['lane_2']);
  });

  test('the client verb reaches GET /api/usage-limit/episodes on the authenticated transport', async () => {
    const originalFetch = global.fetch;
    const savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL };
    process.env.CTM_API_BASE_URL = 'http://ctm-usage-limit-tool.test';
    const seen = [];
    global.fetch = async (url, init) => {
      seen.push({ url: String(url), method: (init && init.method) || 'GET' });
      const text = JSON.stringify({ episodes: [] });
      return { ok: true, status: 200, statusText: '200', async text() { return text; } };
    };
    CTM_CLIENT.resetApiState();
    try {
      const read = await CTM_CLIENT.usageLimitEpisodes({});
      assert.deepEqual(read, { episodes: [] });
      assert.deepEqual(seen.map((one) => [one.method, one.url]),
        [['GET', 'http://ctm-usage-limit-tool.test/api/usage-limit/episodes']]);
    } finally {
      global.fetch = originalFetch;
      if (savedEnv.CTM_API_BASE_URL === undefined) delete process.env.CTM_API_BASE_URL;
      else process.env.CTM_API_BASE_URL = savedEnv.CTM_API_BASE_URL;
      CTM_CLIENT.resetApiState();
    }
  });
});

// ---------------------------------------------------------------------------------------------------
// `memda_program_followup` —
// the EM's single follow-up door. ONE tool, three actions (`add`/`settle`/`list`), posting to
// POST /api/programs/mine/followups. The durable state machine (kinds, states, the length rules) lives
// in packages/ctm/lib/program/followups.js and is CTM's alone; the memda half is exactly three
// translations, pinned here:
//
//   (i)   the declaration — action is required (add|settle|list), the fields are present, the
//         caller identity is injected (never an argument), and watch/unwatch stay TOOL_NAMES' tail.
//   (ii)  the executor — each field reaches the client's programFollowup call, and only the ones
//         the caller supplied (a bare list forwards nothing but the action).
//   (iii) the client — one POST to /api/programs/mine/followups carrying the caller's identity header
//         and only the keys the caller named.
describe('memda_program_followup is the EM\'s follow-up door', () => {
  test('the declaration is the schema, dispatched, watch/unwatch still last', () => {
    const entry = tool('memda_program_followup');
    assert.ok(entry, 'memda_program_followup is declared in lib/program-tools.js TOOLS');
    assert.deepEqual(entry.inputSchema.required, ['action']);
    assert.deepEqual([...entry.inputSchema.properties.action.enum], ['add', 'settle', 'list']);
    assert.deepEqual([...entry.inputSchema.properties.kind.enum],
      ['implement', 'push', 'publish', 'restart', 'go', 'other']);
    assert.deepEqual([...entry.inputSchema.properties.state.enum], ['started', 'done', 'waived', 'dismissed']);
    for (const field of ['kind', 'text', 'needs_owner', 'ticket_id', 'followup_id', 'state',
      'successor_ticket_id', 'note', 'owner_words', 'timeout_ms']) {
      assert.ok(entry.inputSchema.properties[field], `declares ${field}`);
    }
    assert.equal(entry.inputSchema.properties.needs_owner.type, 'boolean');
    assert.equal(entry.inputSchema.properties.text.minLength, 12);
    assert.equal(entry.inputSchema.properties.text.maxLength, 500);
    assert.equal('parent_agent_session_id' in entry.inputSchema.properties, false,
      'the injected caller identity is never an argument');

    assert.ok(PROGRAM_TOOLS.TOOL_NAMES.includes('memda_program_followup'), 'TOOL_NAMES');
    assert.deepEqual(PROGRAM_TOOLS.ANNOTATIONS.memda_program_followup,
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    assert.equal(PROGRAM_TOOLS.OUTPUT_SCHEMAS.memda_program_followup.type, 'object');
    assert.equal(typeof PROGRAM_TOOLS.PROGRAM_TOOL_EXECUTORS.memda_program_followup, 'function');
    assert.equal(typeof PROGRAM_TOOLS.executeProgramFollowup, 'function');
    // The watch doors remain TOOL_NAMES' tail (a contract test pins it) — this tool was inserted before them.
    assert.deepEqual([...PROGRAM_TOOLS.TOOL_NAMES].slice(-2),
      ['memda_program_watch', 'memda_program_unwatch']);
  });

  test('the executor forwards the fields to programFollowup, only the ones supplied', async () => {
    const calls = [];
    const stub = { programFollowup: async (args) => { calls.push(args); return { ok: true }; } };

    const answer = await PROGRAM_TOOLS.runProgramTool('memda_program_followup', {
      action: 'add', kind: 'push', text: 'push the branch to main', needs_owner: true,
      ticket_id: 'lane_1', parent_agent_session_id: 'em-1',
    }, {}, stub);
    assert.deepEqual(answer, { ok: true });
    assert.deepEqual(calls[0], {
      callerSessionId: 'em-1', action: 'add', kind: 'push', text: 'push the branch to main',
      needsOwner: true, ticketId: 'lane_1', followupId: undefined, state: undefined,
      successorTicketId: undefined, note: undefined, ownerWords: undefined, timeoutMs: 30000,
    });

    calls.length = 0;
    await PROGRAM_TOOLS.runProgramTool('memda_program_followup',
      { action: 'list', parent_agent_session_id: 'em-1' }, {}, stub);
    assert.deepEqual(calls[0], {
      callerSessionId: 'em-1', action: 'list', kind: undefined, text: undefined, needsOwner: undefined,
      ticketId: undefined, followupId: undefined, state: undefined, successorTicketId: undefined,
      note: undefined, ownerWords: undefined, timeoutMs: 30000,
    }, 'a bare list forwards nothing but the action');

    calls.length = 0;
    await PROGRAM_TOOLS.runProgramTool('memda_program_followup', {
      action: 'settle', followup_id: 'fu_1', state: 'started', successor_ticket_id: 'lane_2',
      parent_agent_session_id: 'em-1',
    }, {}, stub);
    assert.equal(calls[0].followupId, 'fu_1');
    assert.equal(calls[0].state, 'started');
    assert.equal(calls[0].successorTicketId, 'lane_2');
  });

  test('a non-boolean needs_owner is never forwarded (CTM owns the default)', async () => {
    const calls = [];
    const stub = { programFollowup: async (args) => { calls.push(args); return { ok: true }; } };
    for (const value of [undefined, 'true', 1, null]) {
      calls.length = 0;
      await PROGRAM_TOOLS.runProgramTool('memda_program_followup',
        { action: 'add', kind: 'go', text: 'go ahead with the release', needs_owner: value, parent_agent_session_id: 'em-1' },
        {}, stub);
      assert.equal(calls[0].needsOwner, undefined, `value ${String(value)} is not a boolean and must not be forwarded`);
    }
  });
});

describe('the client posts only the fields the caller named', () => {
  let originalFetch;
  let savedEnv;
  let requests;

  beforeEach(() => {
    originalFetch = global.fetch;
    savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    process.env.CTM_API_BASE_URL = 'http://ctm-program-tools-lane-close.test';
    delete process.env.CTM_TOKEN;
    requests = [];
    global.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init && init.method, headers: init && init.headers, body: init && init.body ? JSON.parse(init.body) : undefined });
      const text = JSON.stringify({ ok: true, followup_id: 'fu_1' });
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

  test('programFollowup({action:"add",...}) posts to /api/programs/mine/followups with the caller header', async () => {
    await CTM_CLIENT.programFollowup({
      callerSessionId: 'em-1', action: 'add', kind: 'push', text: 'push it to main', needsOwner: true, ticketId: 'lane_1',
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://ctm-program-tools-lane-close.test/api/programs/mine/followups');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers['X-CTM-Session-Id'], 'em-1');
    assert.deepEqual(requests[0].body,
      { action: 'add', kind: 'push', text: 'push it to main', needs_owner: true, ticket_id: 'lane_1' });
  });

  test('a bare list posts exactly {action:"list"} — no other key', async () => {
    await CTM_CLIENT.programFollowup({ callerSessionId: 'em-1', action: 'list' });
    assert.deepEqual(requests[0].body, { action: 'list' });
  });
});

// ---------------------------------------------------------------------------------------------------
// The memda half of the design-lane NEXT-STEP gate and the
// lane_create `follows_up` link. Two translations, each pinned here:
//
//   (i)  the declaration — `memda_program_lane_end` carries `next_step` (kind/text/needs_owner) and
//        `next_step_waiver`, and its description names the `next_step_required` refusal;
//        `memda_program_lane_create` carries `follows_up`, and its description names the link.
//   (ii) the executor — each field reaches the client ONLY when the caller supplied it, so an end (or a
//        create) that names neither calls the client exactly as it did before. CTM owns the gate
//        and every refusal (packages/ctm/lib/program/followups.js), so nothing is re-implemented here.
describe('memda_program_lane_end carries next_step / next_step_waiver', () => {
  test('the declaration names both fields, the closed kind set and the gate they satisfy', () => {
    const entry = tool('memda_program_lane_end');
    const nextStep = entry.inputSchema.properties.next_step;
    assert.ok(nextStep, 'memda_program_lane_end declares next_step');
    assert.equal(nextStep.type, 'object');
    assert.deepEqual([...nextStep.properties.kind.enum],
      ['implement', 'push', 'publish', 'restart', 'go', 'other'], 'the closed kind set');
    assert.equal(nextStep.properties.text.minLength, 12);
    assert.equal(nextStep.properties.text.maxLength, 500);
    assert.equal(nextStep.properties.needs_owner.type, 'boolean');
    assert.deepEqual([...nextStep.required], ['kind', 'text'], 'kind and text are required');
    const waiver = entry.inputSchema.properties.next_step_waiver;
    assert.ok(waiver, 'memda_program_lane_end declares next_step_waiver');
    assert.equal(waiver.type, 'string');
    assert.equal(waiver.minLength, 10);
    assert.equal(waiver.maxLength, 300);
    assert.match(entry.description, /DESIGN lane closed completed or adopted_closed/,
      'the description says which lane/outcome the rule binds');
    assert.match(entry.description, /next_step_required/, 'the description names the refusal the EM will see');
  });

  test('the executor forwards nextStep / nextStepWaiver only when the caller supplied them', async () => {
    const calls = [];
    const stub = { programLaneEnd: async (args) => { calls.push(args); return { ok: true }; } };
    const NEXT = { kind: 'push', text: 'push the design branch and open the pull request' };

    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_end', {
      ticket_id: 'lane_1', outcome: 'completed', next_step: NEXT, parent_agent_session_id: 'sess-em',
    }, {}, stub);
    assert.deepEqual(calls[0].nextStep, NEXT, 'next_step is forwarded verbatim (CTM owns validation)');
    assert.equal('nextStepWaiver' in calls[0], false, 'no waiver named ⇒ the key is absent');

    calls.length = 0;
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_end', {
      ticket_id: 'lane_1', outcome: 'completed', next_step_waiver: 'no successor is owed for this design',
      parent_agent_session_id: 'sess-em',
    }, {}, stub);
    assert.equal(calls[0].nextStepWaiver, 'no successor is owed for this design');
    assert.equal('nextStep' in calls[0], false, 'no next_step named ⇒ the key is absent');

    calls.length = 0;
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_end', {
      ticket_id: 'lane_1', outcome: 'stopped', parent_agent_session_id: 'sess-em',
    }, {}, stub);
    assert.equal('nextStep' in calls[0], false, 'neither field named ⇒ the earlier call, byte for byte');
    assert.equal('nextStepWaiver' in calls[0], false);
  });

  test('memda_program_lane_create declares follows_up and forwards it only when supplied', async () => {
    const entry = tool('memda_program_lane_create');
    const field = entry.inputSchema.properties.follows_up;
    assert.ok(field, 'memda_program_lane_create declares follows_up');
    assert.equal(field.type, 'string');
    assert.match(field.description, /followup_unknown/, 'the property description names the refusals');
    assert.match(entry.description, /follows_up/, 'the tool description names the link');

    const calls = [];
    const stub = { programLaneCreate: async (args) => { calls.push(args); return { ok: true }; } };
    const base = {
      program_id: 'prog_1', slug: 'lane-1', lane_class: 'implementation', why_session: 'multi_wp',
      scope_md: 'scope', source_md: 'src', parent_agent_session_id: 'sess-em',
    };
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', { ...base, follows_up: 'fu_0123456789abcdef' }, {}, stub);
    assert.equal(calls[0].followsUp, 'fu_0123456789abcdef');

    calls.length = 0;
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_create', base, {}, stub);
    assert.equal(calls[0].followsUp, undefined, 'no follows_up named ⇒ nothing forwarded');
  });
});

// Fixtures: obviously synthetic ids only. Two episodes; the first holds one lane of this
// program AND one session of another program (which must never surface).
const BOARD = {
  program: { id: 'prg_1' },
  lanes: [
    { ticket_id: 'lane_1', slug: 'lane-one', title: 'Lane one', ctm_session_id: '11111111-2222-3333-4444-555555555555' },
    { ticket_id: 'lane_2', slug: 'lane-two', title: 'Lane two', ctm_session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
    { ticket_id: 'lane_quiet', slug: 'lane-quiet', title: 'Quiet', ctm_session_id: null },
  ],
};
const EPISODES = [
  {
    key: 'ep-1', providerId: 'claude-code', accountLabel: 'Account 1', limitKind: 'weekly', resetsAtMs: 1800000000000,
    sessions: [
      { ctmSessionId: '11111111-2222-3333-4444-555555555555', kind: 'lane', state: 'waiting' },
      { ctmSessionId: '99999999-8888-7777-6666-555555555555', kind: 'worker', state: 'waiting' },
    ],
  },
  {
    key: 'ep-2', providerId: 'codex', accountLabel: null, limitKind: 'session', resetsAtMs: null,
    sessions: [{ ctmSessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', kind: 'lane', state: 'waiting' }],
  },
  { key: 'ep-3', providerId: 'codex', accountLabel: null, limitKind: null, resetsAtMs: null, sessions: [] },
];

// ---------------------------------------------------------------------------------------------------
// `memda_program_lane_resume({ ticket_id, message })` answered `{state:'relaunched'}` and the message
// never reached the lane. The cause was at this layer: the tool declared no `message` property and its
// executor forwarded none, so the caller's words were dropped before any HTTP request was made
// (packages/agent/lib/program-tools.js:442-453 and :1213-1222).
//
// Moved here from a file of its own (test-file-count ratchet: both packages are at their test-file
// ceiling), as its own describe blocks. Requires merged with the ones above; no helper collides.
//
// The three half-contracts the fix must keep:
//
//   * the DECLARATION: `memda_program_lane_resume` carries an optional `message` string with the ruled
//     wording, and the injected caller identity is still never an argument;
//   * the EXECUTOR -> CLIENT translation: `message` is forwarded when supplied and the KEY IS ABSENT when
//     the caller never mentioned it (so a bare resume posts exactly the previous call);
//   * the CLIENT -> HTTP body translation: `message` rides the resume body only when supplied.
//
// CTM owns the delivery itself (packages/ctm/lib/program/program-ops.js#laneResume enqueues the same
// `lane.message` row the message door writes), so nothing about the enqueue is re-implemented here.
const RESUME_MESSAGE = 'The relaunch is done; pick up the sweep from the landed tip and report.';

describe('the resume declaration carries `message`', () => {
  test('memda_program_lane_resume declares an optional `message` string, worded like the message door', () => {
    const entry = tool('memda_program_lane_resume');
    assert.ok(entry, 'declared in lib/program-tools.js TOOLS');
    assert.equal(entry.inputSchema.properties.message.type, 'string', 'message is a string');
    assert.equal(entry.inputSchema.properties.message.description,
      'delivered to the lane once it is live, exactly like memda_program_lane_message');
    assert.ok(!entry.inputSchema.required.includes('message'), 'message stays optional');
    assert.deepEqual(entry.inputSchema.required, ['ticket_id'], 'ticket_id is still the only required field');
  });
});

describe('the executor forwards `message`', () => {
  const client = () => {
    const calls = [];
    return {
      calls,
      programLaneResume: async (args) => { calls.push(args); return { ok: true, state: 'relaunched' }; },
    };
  };

  test('a supplied message rides the client call; an unmentioned one is not invented', async () => {
    const withMessage = client();
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_resume', {
      ticket_id: 'lane_1', message: RESUME_MESSAGE, parent_agent_session_id: 'sess-em',
    }, {}, withMessage);
    assert.equal(withMessage.calls[0].message, RESUME_MESSAGE, 'the caller\'s words reach the client');

    const bare = client();
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_resume', {
      ticket_id: 'lane_1', parent_agent_session_id: 'sess-em',
    }, {}, bare);
    assert.equal(Object.prototype.hasOwnProperty.call(bare.calls[0], 'message'), false,
      'a bare resume carries no message key at all (the exact unchanged call)');
  });
});

describe('the client -> HTTP body translation', () => {
  let originalFetch;
  let savedEnv;
  let requests;

  beforeEach(() => {
    originalFetch = global.fetch;
    savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    process.env.CTM_API_BASE_URL = 'http://ctm-program-lane-resume.test';
    delete process.env.CTM_TOKEN;
    requests = [];
    global.fetch = async (url, init) => {
      requests.push({
        url: String(url),
        method: (init && init.method) || 'GET',
        headers: (init && init.headers) || {},
        body: init && init.body ? JSON.parse(init.body) : undefined,
      });
      const text = JSON.stringify({ ok: true, ticket_id: 'lane_1', state: 'relaunched', reopened: true });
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

  test('a message rides the resume body; no message posts the unchanged empty body', async () => {
    await CTM_CLIENT.programLaneResume({ callerSessionId: 'em-1', ticketId: 'lane_1', message: RESUME_MESSAGE });
    assert.equal(requests[0].url, 'http://ctm-program-lane-resume.test/api/programs/lanes/lane_1/resume');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers['X-CTM-Session-Id'], 'em-1');
    assert.deepEqual(requests[0].body, { message: RESUME_MESSAGE });

    requests = [];
    await CTM_CLIENT.programLaneResume({ callerSessionId: 'em-1', ticketId: 'lane_1' });
    assert.deepEqual(requests[0].body, {}, 'a bare resume posts exactly the unchanged empty body');
  });
});
