'use strict';

// The two lib/ modules the
// owner-verification fix touches, tested at the seam their callers use.
//
//   A refused `answered` close is CTM's 422 `owner_words_unverified` PLUS a `reason` naming WHY
//       (`quote_not_found | not_human | programmatic_match | evidence_unavailable | reader_missing`).
//       `_wrapCtmDelegateError` derives the error code from `body.error || body.reason || body.code`,
//       so without help the reason would replace the code; `executeOwnerQuestionClose` re-shapes it
//       to `<code> (<reason>)` while keeping `.code === 'owner_words_unverified'`.
//   `memda_program_grant_request`'s `grantee_session_id` description carries the one sentence
//       that the EM never holds a grant.
//
// Pure units: the CTM client is a stub, no brain, no port, no timer.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const { _wrapCtmDelegateError } = require('../memory/ctm-request-json');
const {
  TOOLS: OWNER_QUESTION_TOOLS,
  executeOwnerQuestionClose,
  executeOwnerQuestionOpen,
  laneStartPermissionAdvisory,
  ownerQuestionCallerSessionId,
} = require('../lib/owner-question-tools');
const { TOOLS: GRANT_TOOLS } = require('../lib/program-grant-tools');
const ctmContextClient = require('../memory/ctm-context-client');

// The exact error `ctm-context-client` raises from a CTM refusal: the parsed body on `.body`, the
// HTTP status on `.status`, then `_wrapCtmDelegateError`'s derived `<code>: <detail>` message.
function ctmRefusal(status, body) {
  return _wrapCtmDelegateError(Object.assign(new Error('ctm delegate'), { status, body }));
}

const CTX = { parentAgentSessionId: 'ctm-em-session' };
const CLOSE_ARGS = { question_id: 'oq_0123456789abcdef', state: 'answered', owner_words: 'keep going' };

describe('executeOwnerQuestionClose surfaces the refusal reason', () => {
  test('every reason rides beside the one code, e.g. owner_words_unverified (programmatic_match)', async () => {
    for (const reason of ['quote_not_found', 'not_human', 'programmatic_match', 'evidence_unavailable', 'reader_missing']) {
      const client = {
        ownerQuestionClose: async () => {
          throw ctmRefusal(422, { ok: false, code: 'owner_words_unverified', reason, message: 'no owner-typed row carries those words' });
        },
      };
      await assert.rejects(
        () => executeOwnerQuestionClose(client, CLOSE_ARGS, CTX),
        (err) => {
          assert.equal(err.code, 'owner_words_unverified', reason);
          assert.equal(err.reason, reason);
          assert.equal(err.message, `owner_words_unverified (${reason})`);
          assert.equal(err.status, 422);
          assert.equal(err.body.code, 'owner_words_unverified', 'the parsed CTM body is preserved');
          return true;
        },
      );
    }
  });

  test('a refusal that carries no reason is left exactly as _wrapCtmDelegateError shaped it', async () => {
    const client = {
      ownerQuestionClose: async () => {
        throw ctmRefusal(422, { ok: false, code: 'owner_words_unverified', detail: 'nope' });
      },
    };
    await assert.rejects(
      () => executeOwnerQuestionClose(client, CLOSE_ARGS, CTX),
      (err) => {
        assert.equal(err.code, 'owner_words_unverified');
        assert.equal(err.message, 'owner_words_unverified: nope');
        return true;
      },
    );
  });

  test('a different CTM refusal (409 not_open) is untouched — no re-shaping', async () => {
    const client = {
      ownerQuestionClose: async () => {
        throw ctmRefusal(409, { ok: false, code: 'not_open', message: 'already closed' });
      },
    };
    await assert.rejects(
      () => executeOwnerQuestionClose(client, CLOSE_ARGS, CTX),
      (err) => {
        assert.equal(err.code, 'not_open');
        assert.equal(err.message, 'not_open: already closed');
        return true;
      },
    );
  });

  test('owner-answer-short: a refusal carrying field and rule names both in the message, never a bare code', async () => {
    const rule = "required for state 'answered': the owner's own words, non-empty";
    const client = {
      ownerQuestionClose: async () => {
        throw ctmRefusal(400, { ok: false, code: 'invalid_request', field: 'owner_words', rule });
      },
    };
    await assert.rejects(
      () => executeOwnerQuestionClose(client, CLOSE_ARGS, CTX),
      (err) => {
        assert.equal(err.code, 'invalid_request');
        assert.equal(err.status, 400);
        assert.equal(err.field, 'owner_words');
        assert.equal(err.rule, rule);
        assert.equal(err.message, `invalid_request (field owner_words: ${rule})`);
        return true;
      },
    );
  });

  test('a non-CTM throw (no parsed body) passes through unchanged', async () => {
    const boom = new Error('socket hang up');
    const client = { ownerQuestionClose: async () => { throw boom; } };
    await assert.rejects(() => executeOwnerQuestionClose(client, CLOSE_ARGS, CTX), (err) => err === boom);
  });

  test('a successful close returns the client payload untouched', async () => {
    const payload = { ok: true, question: { id: 'oq_0123456789abcdef', state: 'answered' } };
    const client = { ownerQuestionClose: async () => payload };
    assert.equal(await executeOwnerQuestionClose(client, CLOSE_ARGS, CTX), payload);
  });

  test('an unresolved caller is refused before any CTM call', async () => {
    let called = false;
    const client = { ownerQuestionClose: async () => { called = true; } };
    await assert.rejects(
      () => executeOwnerQuestionClose(client, CLOSE_ARGS, {}),
      (err) => {
        assert.equal(err.code, 'caller_unresolved');
        return true;
      },
    );
    assert.equal(called, false);
  });
});

describe('the grant tool says the EM never holds a grant', () => {
  test('the open tool still carries its own caller identity path', async () => {
    // The sibling handler is untouched by this change; a smoke assertion keeps the module honest.
    const client = { ownerQuestionOpen: async () => ({ ok: true }) };
    assert.deepEqual(await executeOwnerQuestionOpen(client, { ask: 'Is it ok now?', question: 'x'.repeat(20) }, CTX), { ok: true });
    assert.equal(ownerQuestionCallerSessionId({}, CTX), 'ctm-em-session');
    // Added the fourth family tool (`memda_owner_ask_status`) to the same tables.
    assert.equal(OWNER_QUESTION_TOOLS.length, 4);
  });

  test('grantee_session_id description states the EM never holds a grant', () => {
    const requestTool = GRANT_TOOLS.find((tool) => tool.name === 'memda_program_grant_request');
    assert.ok(requestTool, 'memda_program_grant_request is part of the catalog');
    const description = requestTool.inputSchema.properties.grantee_session_id.description;
    assert.match(description, /The EM never holds a grant: the owner's words in the EM's own session are its authority, and a grant names the lane TL that will act\./);
  });
});

// An owner question that reads as a request for PERMISSION to start, staff or resume
// a lane is still opened (nothing refused) — the open body just carries an `advisory` naming the rule.
// Owner-tier asks (push/publish) and non-lane questions carry no advisory key at all.
describe('the open carries a lane-start permission advisory', () => {
  test('a lane-start permission question is still opened, and carries the rule', async () => {
    const client = { ownerQuestionOpen: async () => ({ ok: true, reused: false }) };
    const result = await executeOwnerQuestionOpen(
      client,
      { ask: 'Should I start lanes now?', question: 'Machine pool backlog: should I start lanes now for the two top items?' },
      CTX,
    );
    assert.equal(result.ok, true, 'the question is still opened, never refused');
    assert.equal(result.reused, false);
    assert.equal(result.advisory.code, 'em_decides_lane_start');
    assert.match(result.advisory.note, /your decision, not the owner's/);
  });

  test('an owner-tier or non-lane question carries no advisory key', async () => {
    const client = { ownerQuestionOpen: async () => ({ ok: true, reused: false }) };
    for (const question of ['should I push the lane branch?', 'Should I publish lane X?', 'Should I restart the primary CTM?']) {
      const result = await executeOwnerQuestionOpen(client, { ask: 'Do you want me to act?', question }, CTX);
      assert.equal(result.ok, true, `still opened: ${question}`);
      assert.equal(Object.prototype.hasOwnProperty.call(result, 'advisory'), false, `no advisory key for: ${question}`);
    }
  });

  test('the pure predicate fires only on a lane-start permission ask', () => {
    assert.equal(laneStartPermissionAdvisory('Shall I create the lanes for the backlog now?').code, 'em_decides_lane_start');
    assert.equal(laneStartPermissionAdvisory('Do you want me to launch a lane for the migration?').code, 'em_decides_lane_start');
    for (const value of ['The lane started on time.', '', null, 42]) {
      assert.equal(laneStartPermissionAdvisory(value), null, `must not fire for ${JSON.stringify(value)}`);
    }
  });
});

// The read-only ask-status tool. It rides the owner-question family's tables, resolves
// through the same dispatcher, and turns CTM's `GET /api/owner-asks/status` answer into the output
// object — with ONE `next` sentence an agent can say or act on. The CTM client is a stub.
describe('memda_owner_ask_status reads an ask and tells the agent what to do next', () => {
  const statusTool = require('../lib/owner-ask-status-tool');
  const { TOOL_NAMES, TOOLS, ANNOTATIONS, OUTPUT_SCHEMAS, runOwnerQuestionTool } = require('../lib/owner-question-tools');

  // A fake CTM context client: records the one call and answers `body` (or throws `err`).
  function fakeClient({ body = null, err = null } = {}) {
    const calls = [];
    return {
      calls,
      ownerAskStatus: async (args) => {
        calls.push(args);
        if (err) throw err;
        return body;
      },
    };
  }

  // One `/api/owner-asks/status` 200 body.
  function statusBody(entry, extra = {}) {
    return { ok: true, ask: { shortRef: 'a1b2c3d4', kind: 'access', title: 'Fix login test wants to run commands on box-a', machine: 'inst-B', machineName: 'box-a', raisedAt: 1_700_000_000_000, state: 'pending', seen: [], outcome: null, ...entry }, hubsConnected: 2, ...extra };
  }

  test('the tool is declared, annotated, and dispatched by the family table', () => {
    assert.ok(TOOL_NAMES.includes('memda_owner_ask_status'));
    const tool = TOOLS.find((t) => t.name === 'memda_owner_ask_status');
    assert.ok(tool, 'the tool def rides the family tables');
    assert.deepEqual(tool.inputSchema.required, ['ref']);
    assert.equal(tool.inputSchema.properties.wait_s.minimum, 0);
    assert.equal(tool.inputSchema.properties.wait_s.maximum, 600);
    assert.deepEqual(ANNOTATIONS.memda_owner_ask_status, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.deepEqual(OUTPUT_SCHEMAS.memda_owner_ask_status.required, ['state', 'shortRef', 'title', 'machineName', 'next']);
    for (const name of ['ref_ambiguous', 'ask_not_found', 'owner_asks_unavailable']) {
      assert.ok(OUTPUT_SCHEMAS.memda_owner_ask_status.properties.state, `state is declared (${name} codes pass through)`);
    }
  });

  test('it refuses without a client or a ref before CTM is ever called', async () => {
    assert.throws(() => runOwnerQuestionTool('memda_owner_ask_status', { ref: 'a1b2c3d4' }, {}, null), (e) => e.code === 'ctm_client_unavailable');
    await assert.rejects(() => statusTool.executeOwnerAskStatus(fakeClient({ body: statusBody({}) }), {}), (e) => e.code === 'ref_required');
  });

  test('an unseen pending ask names the card and tells the agent to tell the owner', async () => {
    const client = fakeClient({ body: statusBody({ state: 'pending', seen: [] }, { push: { subscriptions: 1 } }) });
    const out = await statusTool.executeOwnerAskStatus(client, { ref: 'a1b2c3d4' }, { now: () => 1_700_000_000_000 });
    assert.equal(out.state, 'pending');
    assert.equal(out.shortRef, 'a1b2c3d4');
    assert.equal(out.machineName, 'box-a');
    assert.deepEqual(out.seen, []);
    assert.equal(out.unseenAlarm, false);
    assert.equal(out.phoneAlerts, 'on', 'a wired push subscriber counts as phone alerts on');
    assert.equal(out.hubsConnected, 2);
    assert.equal(out.next, 'Open and not yet seen on any surface — tell the owner: "Fix login test wants to run commands on box-a" (#a1b2c3d4) on box-a.');
  });

  test('a seen pending ask names where and how long ago, and says to wait with wait_s', async () => {
    const client = fakeClient({
      body: statusBody({ seen: [{ hub: 'hub-1', hubName: 'Laptop A', surface: 'pill', firstAt: 1_699_999_000_000, lastAt: 1_699_999_400_000 }] }),
    });
    const out = await statusTool.executeOwnerAskStatus(client, { ref: 'a1b2c3d4' }, { now: () => 1_699_999_400_000 });
    assert.equal(out.seen.length, 1);
    assert.equal(out.seen[0].hubName, 'Laptop A');
    assert.equal(out.seen[0].surface, 'pill');
    assert.equal(out.seen[0].lastAtIso, new Date(1_699_999_400_000).toISOString());
    assert.equal(out.next, 'Open; the owner saw it on Laptop A (pill) 0 s ago — wait with wait_s; do not re-ask.');
  });

  test('a decided ask says retry (allow) or stop (deny), and carries the outcome', async () => {
    const allow = await statusTool.executeOwnerAskStatus(
      fakeClient({ body: statusBody({ state: 'decided', outcome: { decision: 'allow', by: 'owner', hub: 'hub-1', at: 1_700_000_100_000 } }) }),
      { ref: 'a1b2c3d4' }, { now: () => 0 },
    );
    assert.equal(allow.state, 'decided');
    assert.equal(allow.outcome.decision, 'allow');
    assert.equal(allow.outcome.hubName, 'hub-1');
    assert.equal(allow.outcome.atIso, new Date(1_700_000_100_000).toISOString());
    assert.equal(allow.next, `Decided allow on box-a at ${new Date(1_700_000_100_000).toISOString()} — retry your call; do not ask the owner again.`);

    const deny = await statusTool.executeOwnerAskStatus(
      fakeClient({ body: statusBody({ state: 'decided', outcome: { decision: 'deny', by: 'owner', hub: 'hub-1', at: 1_700_000_100_000 } }) }),
      { ref: 'a1b2c3d4' }, { now: () => 0 },
    );
    assert.equal(deny.next, `Denied on box-a at ${new Date(1_700_000_100_000).toISOString()} — do not retry; tell your lead.`);
  });

  test('an ended ask says to raise a new one, and names the reason', async () => {
    const out = await statusTool.executeOwnerAskStatus(
      fakeClient({ body: statusBody({ state: 'ended', outcome: { ended: 'left_set', at: 1_700_000_200_000 } }) }),
      { ref: 'a1b2c3d4' }, { now: () => 0 },
    );
    assert.equal(out.state, 'ended');
    assert.equal(out.next, 'Ended without a decision (left_set) — retry your call to raise a new ask.');
  });

  test('wait_s becomes waitMs, and the HTTP timeout exceeds the wait so a late decision still lands', async () => {
    const client = fakeClient({ body: statusBody({}) });
    await statusTool.executeOwnerAskStatus(client, { ref: 'a1b2c3d4', machine: 'inst-B', wait_s: 90 }, { now: () => 0 });
    assert.deepEqual(client.calls[0], { ref: 'a1b2c3d4', machine: 'inst-B', waitMs: 90000, timeoutMs: 95000 });
    assert.ok(client.calls[0].timeoutMs > client.calls[0].waitMs, 'the HTTP timeout must exceed the wait');

    // A plain read (no wait_s) still gets a real HTTP timeout, and default 0.
    const read = fakeClient({ body: statusBody({}) });
    await statusTool.executeOwnerAskStatus(read, { ref: 'a1b2c3d4' }, { now: () => 0 });
    assert.equal(read.calls[0].waitMs, 0);
    assert.ok(read.calls[0].timeoutMs > 0);

    // wait_s is clamped into 0..600.
    const clamped = fakeClient({ body: statusBody({}) });
    await statusTool.executeOwnerAskStatus(clamped, { ref: 'a1b2c3d4', wait_s: 9999 }, { now: () => 0 });
    assert.equal(clamped.calls[0].waitMs, 600000);
    const negative = fakeClient({ body: statusBody({}) });
    await statusTool.executeOwnerAskStatus(negative, { ref: 'a1b2c3d4', wait_s: -5 }, { now: () => 0 });
    assert.equal(negative.calls[0].waitMs, 0);
  });

  test('phoneAlerts is off when no push subscriber is wired', async () => {
    const client = fakeClient({ body: statusBody({}, { push: { subscriptions: 0 } }) });
    const out = await statusTool.executeOwnerAskStatus(client, { ref: 'a1b2c3d4' }, { now: () => 0 });
    assert.equal(out.phoneAlerts, 'off');
    const missing = await statusTool.executeOwnerAskStatus(fakeClient({ body: statusBody({}) }), { ref: 'a1b2c3d4' }, { now: () => 0 });
    assert.equal(missing.phoneAlerts, 'off', 'an absent push counter is never read as on');
  });

  test('machine_unreachable is an ANSWER (its own next sentence), never a thrown fault', async () => {
    const err = Object.assign(new Error('machine_unreachable'), {
      code: 'machine_unreachable',
      body: { ok: false, error: 'machine_unreachable', lastKnown: { stale: true, ask: { shortRef: 'a1b2c3d4', title: 'the ask', machine: 'inst-B', machineName: 'box-a', state: 'pending' } } },
    });
    const out = await statusTool.executeOwnerAskStatus(fakeClient({ err }), { ref: 'a1b2c3d4', machine: 'inst-B' }, { now: () => 0 });
    assert.equal(out.state, 'unreachable');
    assert.equal(out.stale, true);
    assert.equal(out.machineName, 'box-a');
    assert.match(out.next, /box-a unreachable; last known: pending — say it is unreachable; do not quote a card\./);
  });

  test('ref_ambiguous / ask_not_found / owner_asks_unavailable pass through VERBATIM', async () => {
    const cases = [
      ['ref_ambiguous', { ok: false, error: 'ref_ambiguous', candidates: [{ id: 'ask-1', kind: 'access', title: 't1' }, { id: 'ask-2', kind: 'grant', title: 't2' }] }],
      ['ask_not_found', { ok: false, error: 'ask_not_found', ref: 'a1b2c3d4' }],
      ['owner_asks_unavailable', { ok: false, error: 'owner_asks_unavailable' }],
    ];
    for (const [code, body] of cases) {
      const err = Object.assign(new Error(code), { code, status: code === 'ref_ambiguous' ? 409 : code === 'ask_not_found' ? 404 : 503, body });
      await assert.rejects(
        () => statusTool.executeOwnerAskStatus(fakeClient({ err }), { ref: 'a1b2c3d4' }, { now: () => 0 }),
        (thrown) => {
          assert.equal(thrown.code, code, `${code} rides through untouched`);
          assert.deepEqual(thrown.body, body, `${code}'s body is preserved`);
          if (code === 'ref_ambiguous') assert.equal(thrown.body.candidates.length, 2, 'the candidates ride with the ambiguity');
          return true;
        },
      );
    }
  });
});

// The ask-first card: `memda_owner_question_open` now
// carries the ONE ask the owner answers (`ask`, the card headline, never cut), the situation and
// trade-offs behind it (`question`, shown behind "Details") and a REQUIRED `how_to_answer`, plus the
// optional `options` labels that become one button each. The executor forwards all four to CTM, and the
// description says what each field is for and tells an EM not to open a question that only points
// at a pending grant card.
describe('memda_owner_question_open asks first', () => {
  const openTool = () => OWNER_QUESTION_TOOLS.find((tool) => tool.name === 'memda_owner_question_open');

  test('the four fields are declared with bounds, and ask / question / how_to_answer are required', () => {
    const { properties, required } = openTool().inputSchema;
    assert.deepEqual(required, ['ask', 'question', 'how_to_answer']);
    assert.deepEqual([properties.ask.minLength, properties.ask.maxLength], [12, 200]);
    assert.deepEqual([properties.question.minLength, properties.question.maxLength], [20, 1000]);
    assert.deepEqual([properties.how_to_answer.minLength, properties.how_to_answer.maxLength], [1, 300]);
    assert.equal(properties.options.maxItems, 4);
    assert.deepEqual([properties.options.items.minLength, properties.options.items.maxLength], [1, 80]);
    assert.deepEqual(Object.keys(properties).sort(), ['ask', 'deadline_ms', 'facts', 'how_to_answer', 'options', 'question', 'timeout_ms']);
  });

  test('the description names where each field goes, and carries the grant sentence', () => {
    const description = openTool().description;
    assert.match(description, /put the ask itself in `ask`/);
    assert.match(description, /situation and trade-offs in `question`/);
    assert.match(description, /shown behind "Details"/);
    assert.match(description, /A pending grant already shows to the owner as its own card; do not open a question to point at it\./);
  });

  test('the executor forwards ask and options, and never invents either', async () => {
    const calls = [];
    const client = { ownerQuestionOpen: async (args) => { calls.push(args); return { ok: true }; } };
    await executeOwnerQuestionOpen(client, {
      ask: '  Should I run it?  ', question: 'The read-only check takes 20 minutes.',
      how_to_answer: 'say "go"', options: ['go', 'wait'],
    }, CTX);
    assert.deepEqual(calls[0], {
      callerSessionId: 'ctm-em-session', ask: 'Should I run it?', question: 'The read-only check takes 20 minutes.',
      howToAnswer: 'say "go"', options: ['go', 'wait'], timeoutMs: 30000,
    });

    await executeOwnerQuestionOpen(client, { ask: 'Is it ok now?', question: 'a context long enough to pass' }, CTX);
    assert.equal(calls[1].options, undefined, 'no options named: none are sent');
    assert.equal(calls[1].howToAnswer, undefined, 'no answer form named: none is invented');

    await assert.rejects(
      () => executeOwnerQuestionOpen(client, { question: 'a context long enough to pass' }, CTX),
      // The refusal names the rule, not just a code — a status report goes in the asker's transcript.
      (err) => err.code === 'ask_required' && /report it in your own transcript instead/.test(err.message),
      'an open with no ask never reaches CTM',
    );
  });
});

// The close tool
// carries `no_owner_action` — the "nobody needs to act" exit — and forwards it verbatim under the wire
// name the HTTP route reads. CTM owns the rule (withdrawn only); the tool declares it and passes it.
describe('memda_owner_question_close carries no_owner_action', () => {
  const closeTool = () => OWNER_QUESTION_TOOLS.find((tool) => tool.name === 'memda_owner_question_close');

  test('the field is declared as a boolean with the description, and is never required', () => {
    const { properties, required } = closeTool().inputSchema;
    assert.equal(properties.no_owner_action.type, 'boolean');
    assert.equal(
      properties.no_owner_action.description,
      "true = nobody needs to act: an existing grant or ruling already covers it, or the work is done. Only with state 'withdrawn'; closes the question even while its follow-up is open (the follow-up stays open as your own item) — do not mention it to the owner.",
    );
    assert.deepEqual(required, ['question_id', 'state'], 'question_id + state stay the only required fields');
    assert.deepEqual(
      Object.keys(properties).sort(),
      ['no_owner_action', 'owner_words', 'question_id', 'reason', 'state', 'timeout_ms'],
    );
  });

  test('the description names the flag as the way past the followup_open refusal', () => {
    assert.match(closeTool().description, /refused 409 followup_open while the linked follow-up is still open — unless you pass no_owner_action true, which is the right call when nobody needs to act/);
    assert.match(closeTool().description, /as 'withdrawn'/);
  });

  test('the executor forwards true, and keeps the key off the call for an absent or non-boolean flag', async () => {
    const calls = [];
    const client = { ownerQuestionClose: async (args) => { calls.push(args); return { ok: true }; } };

    await executeOwnerQuestionClose(client, {
      question_id: 'oq_0123456789abcdef', state: 'withdrawn',
      reason: 'the standing grant g_0123456789abcdef already covers this push',
      no_owner_action: true,
    }, CTX);
    assert.deepEqual(calls[0], {
      callerSessionId: 'ctm-em-session',
      questionId: 'oq_0123456789abcdef',
      state: 'withdrawn',
      ownerWords: undefined,
      reason: 'the standing grant g_0123456789abcdef already covers this push',
      noOwnerAction: true,
      timeoutMs: 30000,
    });

    // Absent, and any non-boolean spelling, sends NO flag at all — never a truthy coercion the owner
    // would pay for, and never a `false` the caller did not write (the module's off-the-wire rule).
    for (const value of [undefined, 'yes', 1, {}]) {
      await executeOwnerQuestionClose(client, { question_id: 'oq_x', state: 'answered', owner_words: 'go', no_owner_action: value }, CTX);
      assert.equal(calls.at(-1).noOwnerAction, undefined, `no_owner_action ${JSON.stringify(value)} is not on the call`);
      assert.equal(Object.hasOwn(calls.at(-1), 'noOwnerAction'), false, `no_owner_action ${JSON.stringify(value)} adds no key`);
    }
  });

  // The MCP tool forwards the flag to the client; the CLIENT is what actually puts it on the wire. The
  // transport is stubbed here (no port, no network), so this is the test that proves the flag reaches
  // the CTM HTTP body — the stub-client test above cannot.
  test('the flag reaches the CTM HTTP body as no_owner_action:true (and only when true)', async () => {
    const savedFetch = global.fetch;
    const savedEnv = { CTM_API_BASE_URL: process.env.CTM_API_BASE_URL, CTM_TOKEN: process.env.CTM_TOKEN };
    const requests = [];
    process.env.CTM_API_BASE_URL = 'http://owner-question-tools.test';
    delete process.env.CTM_TOKEN;
    global.fetch = async (url, init) => {
      const raw = init && init.body;
      requests.push({ url: String(url), method: init && init.method, body: typeof raw === 'string' && raw ? JSON.parse(raw) : undefined });
      return { ok: true, status: 200, statusText: '200', async text() { return JSON.stringify({ question: { id: 'oq_0123456789abcdef', state: 'withdrawn' } }); } };
    };
    try {
      ctmContextClient.resetApiState();
      await ctmContextClient.ownerQuestionClose({
        callerSessionId: CTX.parentAgentSessionId,
        questionId: 'oq_0123456789abcdef',
        state: 'withdrawn',
        reason: 'the standing grant g_0123456789abcdef already covers this push',
        noOwnerAction: true,
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, 'POST');
      assert.equal(requests[0].url, 'http://owner-question-tools.test/api/owner-questions/oq_0123456789abcdef/close');
      assert.deepEqual(requests[0].body, {
        state: 'withdrawn',
        reason: 'the standing grant g_0123456789abcdef already covers this push',
        no_owner_action: true,
      });

      for (const value of [undefined, false, 'true', 1, {}]) {
        requests.length = 0;
        await ctmContextClient.ownerQuestionClose({ callerSessionId: CTX.parentAgentSessionId, questionId: 'oq_x', state: 'withdrawn', reason: 'no longer needed', noOwnerAction: value });
        assert.equal(Object.hasOwn(requests[0].body, 'no_owner_action'), false, `value ${JSON.stringify(value)} stays off the wire`);
        assert.deepEqual(requests[0].body, { state: 'withdrawn', reason: 'no longer needed' });
      }
    } finally {
      global.fetch = savedFetch;
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      ctmContextClient.resetApiState();
    }
  });
});
