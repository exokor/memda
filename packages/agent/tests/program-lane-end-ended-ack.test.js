'use strict';

// The memda_program_lane_end AMEND contract on the Memda side. A lane ended BEFORE the unlanded-work
// gate existed is settled by calling the tool AGAIN with only `ticket_id` and `unlanded_ack` (discard or
// followup) and NO outcome; CTM amends the ended record. So:
//   · the tool SCHEMA stops requiring `outcome` (still requires `ticket_id`), and the description names
//     the already-ended amend;
//   · the executor forwards `outcome` only when it is relevant — required when no `unlanded_ack` is
//     supplied (the same `outcome_required` error as before), optional when one is;
//   · the client omits `outcome` from the POST body when it is undefined (JSON.stringify drops it).
// CTM owns the amend itself (packages/ctm/lib/program/lane-ended-ack.js); nothing about it is
// re-implemented here. Synthetic ids only.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const PROGRAM_TOOLS = require('../lib/program-tools');
const CTM_CLIENT = require('../memory/ctm-context-client');

const tool = (name) => PROGRAM_TOOLS.TOOLS.find((entry) => entry.name === name);

describe('memda_program_lane_end: the already-ended amend declaration', () => {
  test('the schema requires only ticket_id (outcome is optional for the ended-lane amend)', () => {
    const entry = tool('memda_program_lane_end');
    assert.ok(entry, 'memda_program_lane_end is declared in lib/program-tools.js TOOLS');
    assert.deepEqual(entry.inputSchema.required, ['ticket_id']);
    assert.deepEqual(entry.inputSchema.properties.outcome.enum, ['completed', 'dropped', 'stopped', 'adopted_closed']);
    assert.ok(entry.inputSchema.properties.unlanded_ack, 'the ack field is still declared');
  });

  test('the description names the already-ended amend with unlanded_ack and no outcome', () => {
    const entry = tool('memda_program_lane_end');
    assert.match(entry.description, /ALREADY ENDED/);
    assert.match(entry.description, /unlanded_ack/);
    assert.match(entry.description, /no outcome/);
  });
});

describe('executeProgramLaneEnd: outcome stays required unless unlanded_ack is supplied', () => {
  test('no outcome and no unlanded_ack still errors with outcome_required', async () => {
    const calls = [];
    const stub = { programLaneEnd: async (args) => { calls.push(args); return { ok: true }; } };
    await assert.rejects(
      () => PROGRAM_TOOLS.runProgramTool('memda_program_lane_end', { ticket_id: 'lane_1', parent_agent_session_id: 'sess-em' }, {}, stub),
      (error) => error && error.code === 'outcome_required',
    );
    assert.equal(calls.length, 0, 'nothing was sent');
  });

  test('unlanded_ack with no outcome reaches the client with outcome undefined', async () => {
    const calls = [];
    const stub = { programLaneEnd: async (args) => { calls.push(args); return { ok: true }; } };
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_end', {
      ticket_id: 'lane_1', unlanded_ack: { discard: 'synthetic: work landed elsewhere' }, parent_agent_session_id: 'sess-em',
    }, {}, stub);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].ticketId, 'lane_1');
    assert.equal(calls[0].outcome, undefined, 'no outcome is forwarded');
    assert.deepEqual(calls[0].unlandedAck, { discard: 'synthetic: work landed elsewhere' });
  });

  test('an outcome beside unlanded_ack is still forwarded (the ordinary re-end path)', async () => {
    const calls = [];
    const stub = { programLaneEnd: async (args) => { calls.push(args); return { ok: true }; } };
    await PROGRAM_TOOLS.runProgramTool('memda_program_lane_end', {
      ticket_id: 'lane_1', outcome: 'stopped', unlanded_ack: { discard: 'synthetic: x' }, parent_agent_session_id: 'sess-em',
    }, {}, stub);
    assert.equal(calls[0].outcome, 'stopped');
  });
});

describe('programLaneEnd client: the body omits outcome when undefined', () => {
  let originalFetch;
  let savedEnv;
  let requests;

  beforeEach(() => {
    originalFetch = global.fetch;
    savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    process.env.CTM_API_BASE_URL = 'http://ctm-program-lane-end-ended-ack.test';
    delete process.env.CTM_TOKEN;
    requests = [];
    global.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init && init.method, body: init && init.body ? JSON.parse(init.body) : undefined });
      const text = JSON.stringify({ ok: true, ended: true, amended: true, unlanded_ack: 'discard' });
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

  test('an amend call posts ticket_id + unlanded_ack with no outcome key', async () => {
    await CTM_CLIENT.programLaneEnd({ callerSessionId: 'em-1', ticketId: 'lane_1', unlandedAck: { discard: 'synthetic: work landed elsewhere' } });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://ctm-program-lane-end-ended-ack.test/api/programs/lanes/lane_1/end');
    assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'outcome'), false, 'no outcome key is posted');
    assert.deepEqual(requests[0].body.unlanded_ack, { discard: 'synthetic: work landed elsewhere' });
  });

  test('an ordinary end still posts the outcome and reason', async () => {
    await CTM_CLIENT.programLaneEnd({ callerSessionId: 'em-1', ticketId: 'lane_1', outcome: 'stopped', reason: 'synthetic: done' });
    assert.deepEqual(requests[0].body, { outcome: 'stopped', reason: 'synthetic: done' });
  });
});
