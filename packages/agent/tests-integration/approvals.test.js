'use strict';

// actions/dispatch.js + actions/approvals.js + the
// approvals/policies HTTP routes,
// plus the process split.
//
// Two harnesses, deliberately (the jobs-api.test.js pattern):
//   * api.routeMemdaApi(req, res, url) through api._setReadDb/_setBrain — the real
//     route mount, reading and writing a REAL brain migrated by the real ladder,
//     through the in-process owner seam.
//   * actions/dispatch.js + actions/approvals.js called directly with a spy
//     sender — the durability contract, which must not depend on any real send.
//
// The owner seam is load-bearing: NOTHING here passes a raw
// `db`. `writeBrain`/`readBrain` resolve to lib/brain-service.js's embedded test
// brain (NODE_TEST_CONTEXT + an open temp brain), which is the same object graph
// production uses — the owner call, the send in the caller, the result written
// back — only without a second process. One test asserts the IPC arguments are
// structured-clonable, because the embedded path does NOT clone and the real one
// does.
//
// The spy is what makes "nothing was sent" observable. A test that only counted
// approval rows would pass even if the sender had fired; every "no send" claim
// below is asserted against the spy, not inferred.
//
// Everything is a fixture: channel `C0FIXTURE`, address `user@example.com`. No
// test here can reach a live provider — the only senders that ever run are spies.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { spawnSync } = require('node:child_process');

const brain = require('../brain.js');
const api = require('../api-memda.js');
const { handleApprovalsApi } = require('../http/approvals-api.js');
const { buildExternalActionEnvelope } = require('../external-action-controller.js');
const { decideApproval, approveEnvelope, APPROVAL_TTL_MS, DECISION_VALUES } = require('../actions/approvals.js');
const { dispatchExternalAction } = require('../actions/dispatch.js');
const { localToolPrimitives } = require('../actions/policy.js');
const { writeBrain } = require('../lib/brain-service.js');

const NOW = Date.parse('2026-10-17T09:00:00Z');
const MEMDA_ROOT = path.resolve(__dirname, '..');

let testDir;
let readDb;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-approvals-'));
  const testDbPath = path.join(testDir, 'test-brain.db');
  try { brain.closeDb(); } catch { /* expected: nothing open yet */ }
  brain.initDb(testDbPath);

  const Database = require('better-sqlite3');
  readDb = new Database(testDbPath, { readonly: true });
  api._setReadDb(readDb);
  api._setBrain(brain);
}

function teardownTestDb() {
  if (readDb) { try { readDb.close(); } catch { /* expected: already closed */ } }
  try { brain.closeDb(); } catch { /* expected: already closed */ }
  if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
}

function fakeReq(method, body) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

function callApi(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const req = fakeReq(method, body);
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status, headers) {
        this.statusCode = status;
        Object.assign(this.headers, headers || {});
      },
      write(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null });
        } catch (error) {
          reject(error);
        }
      },
    };
    try {
      api.routeMemdaApi(req, res, new URL(apiPath, 'http://localhost'), {});
    } catch (error) {
      reject(error);
    }
  });
}

/** A spy sender that records the input it was handed and, optionally, the
 * approval row's state at the moment it ran (the state change commits first). */
function spySender(onCall = null) {
  const calls = [];
  const fn = async (input) => {
    calls.push(input);
    if (onCall) onCall(calls.length);
    return { ok: true };
  };
  fn.calls = calls;
  return fn;
}

function slackEnvelope(input = {}) {
  return buildExternalActionEnvelope({
    toolName: 'slack_send_message',
    input: { channel: 'C0FIXTURE', message: 'fixture message body', ...input },
    userMessage: 'please send it now',
  });
}

function slackSenders(spy) {
  return { 'slack.post': spy };
}

function dispatch(envelope, senders, options = {}) {
  return dispatchExternalAction(envelope, { origin: 'chat:fixture', senders, ...options });
}

/** The owner op the CALLER uses to create a durable row (no `db` anywhere). */
function requestApproval(args) {
  return writeBrain('requestApproval', [args]);
}

/**
 * evidence: run `fn` with every owner op the embedded brain exposes wrapped
 * so the exact IPC argument arrays are captured. The embedded path calls
 * `embedded[method](...args)` directly, so wrapping the brain object captures
 * precisely what would cross the owner IPC channel in production.
 */
async function captureOwnerCalls(run) {
  const names = ['evaluateActionPolicy', 'requestApproval', 'markApprovalDecided', 'setApprovalResult'];
  const saved = new Map(names.map((name) => [name, brain[name]]));
  const seen = [];
  for (const name of names) {
    brain[name] = (...args) => {
      seen.push({ method: name, args });
      return saved.get(name)(...args);
    };
  }
  try {
    return { result: await run(), seen };
  } finally {
    for (const [name, fn] of saved) brain[name] = fn;
  }
}

function approvalRows() {
  return brain.getDb().prepare('SELECT * FROM approvals ORDER BY created_at_ms, id').all();
}

function approvalRow(id) {
  return brain.getDb().prepare('SELECT * FROM approvals WHERE id = ?').get(id);
}

function policyRows() {
  return brain.getDb().prepare('SELECT * FROM action_policies').all();
}

before(() => { setupTestDb(); });
after(() => { teardownTestDb(); });

beforeEach(() => {
  const db = brain.getDb();
  db.exec('DELETE FROM approvals');
  db.exec('DELETE FROM action_policies');
  db.exec('DELETE FROM inbox_items');
});

describe("dispatch with no rule records a durable approval and sends nothing", () => {
  it('is pending_approval with one row, one inbox item and zero sends', async () => {
    const spy = spySender();
    const envelope = slackEnvelope();
    const result = await dispatch(envelope, slackSenders(spy));

    assert.equal(result.outcome, 'pending_approval');
    assert.match(result.approval_id, /^apr_[0-9a-f]{16}$/);
    assert.equal(result.capability, 'slack.post');
    assert.equal(result.target, 'C0FIXTURE');
    assert.equal(spy.calls.length, 0, 'an ask decision must not reach a sender');

    const rows = approvalRows();
    assert.equal(rows.length, 1, 'exactly one durable row');
    assert.equal(rows[0].id, result.approval_id);
    assert.equal(rows[0].state, 'pending');
    assert.equal(rows[0].capability, 'slack.post');
    assert.equal(rows[0].target, 'C0FIXTURE');
    assert.equal(rows[0].origin, 'chat:fixture');
    assert.equal(rows[0].idempotency_key, envelope.idempotencyKey);
    assert.equal(rows[0].decided_at_ms, null);
    assert.equal(rows[0].result_json, null);
    assert.deepEqual(JSON.parse(rows[0].envelope_json), envelope, 'the whole envelope is stored verbatim');

    const { items } = brain.listInboxItems({ kind: 'approval' });
    assert.equal(items.length, 1, 'exactly one inbox item');
    assert.equal(items[0].dedupe_key, `approval:${result.approval_id}`);
    assert.equal(items[0].payload.approval_id, result.approval_id);
    assert.equal(items[0].state, 'unread');
    // Capability + target only — the message body never becomes a title.
    assert.equal(items[0].title, 'slack.post → C0FIXTURE');
    assert.equal(items[0].title.includes('fixture message body'), false);
  });

  it('dedupes the same envelope: two dispatches are one row and one inbox item', async () => {
    const spy = spySender();
    // Two SEPARATE builds of the same action — the key is payload-derived, so
    // the second request must find the first row rather than mint a second.
    const first = await dispatch(slackEnvelope(), slackSenders(spy));
    const second = await dispatch(slackEnvelope(), slackSenders(spy));

    assert.equal(first.approval_id, second.approval_id);
    assert.equal(approvalRows().length, 1);
    assert.equal(brain.listInboxItems({ kind: 'approval' }).items.length, 1);
    assert.equal(spy.calls.length, 0);
  });

  it('approving sends exactly once; a second approve is a no-op', async () => {
    const dispatchSpy = spySender();
    const { approval_id: id } = await dispatch(slackEnvelope(), slackSenders(dispatchSpy));

    let stateAtSend = null;
    const spy = spySender(() => { stateAtSend = approvalRow(id).state; });
    const senders = slackSenders(spy);

    const approved = await decideApproval(id, { decision: 'approve', now: NOW, senders });
    assert.equal(approved.state, 'sent');
    assert.equal(approved.decided_at_ms, NOW);
    assert.deepEqual(approved.result, { ok: true });
    assert.equal(dispatchSpy.calls.length, 0);
    assert.equal(spy.calls.length, 1, 'exactly one send');
    assert.equal(stateAtSend, 'approved', 'the state change commits before the sender runs');
    assert.equal(spy.calls[0].channel, 'C0FIXTURE', 'the sender receives inputForExternalActionEnvelope(envelope)');

    // The double click: the state CAS loses, nothing is sent, the row is unchanged.
    const again = await decideApproval(id, { decision: 'approve', now: NOW + 1000, senders });
    assert.equal(again.id, id);
    assert.equal(again.state, 'sent');
    assert.equal(again.decided_at_ms, NOW, 'the first decision is not overwritten');
    assert.equal(spy.calls.length, 1, 'a second approve sends nothing');
  });

  it('rejecting is terminal and sends nothing', async () => {
    const sender = spySender();
    const { approval_id: id } = await dispatch(slackEnvelope(), slackSenders(sender));
    const rejected = await decideApproval(id, { decision: 'reject', now: NOW, senders: slackSenders(sender) });
    assert.equal(rejected.state, 'rejected');
    assert.equal(sender.calls.length, 0);
    const again = await decideApproval(id, { decision: 'approve', now: NOW, senders: slackSenders(sender) });
    assert.equal(again.state, 'rejected', 'a terminal row is not moved by a later approve');
    assert.equal(sender.calls.length, 0);
  });

  it('an invalid decision is refused before anything is read or sent', async () => {
    const sender = spySender();
    const { approval_id: id } = await dispatch(slackEnvelope(), slackSenders(sender));
    assert.deepEqual(await decideApproval(id, { decision: 'maybe' }), { error: 'invalid_decision' });
    assert.deepEqual(await decideApproval('apr_0000000000000000', { decision: 'approve' }), { error: 'not_found' });
    assert.equal(approvalRow(id).state, 'pending');
  });

  it('a sender that throws is recorded as failed, never rethrown', async () => {
    const { approval_id: id } = await dispatch(slackEnvelope(), slackSenders(spySender()));
    const throwing = { 'slack.post': async () => { throw new Error('slack is unreachable'); } };

    const failed = await decideApproval(id, { decision: 'approve', now: NOW, senders: throwing });
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.result, { error: 'slack is unreachable' });
    assert.equal(approvalRow(id).state, 'failed');
  });

  it('a capability with no sender is a recorded failure, not a crash', async () => {
    const { approval_id: id } = await dispatch(slackEnvelope(), slackSenders(spySender()));
    const failed = await decideApproval(id, { decision: 'approve', now: NOW, senders: {} });
    assert.equal(failed.state, 'failed');
    assert.match(failed.result.error, /no sender for capability slack\.post/);
  });
});

describe('approveEnvelope — the in-turn yes on the durable door', () => {
  it('sends exactly once; a second call for the same envelope is alreadyExecuted', async () => {
    const spy = spySender();
    const envelope = slackEnvelope();
    const senders = slackSenders(spy);

    const first = await approveEnvelope(envelope, { origin: 'chat:fixture', now: NOW, senders });
    assert.equal(first.outcome, 'sent');
    assert.equal(first.alreadyExecuted, undefined);
    assert.equal(spy.calls.length, 1);
    assert.equal(spy.calls[0].channel, 'C0FIXTURE', 'the sender receives inputForExternalActionEnvelope(envelope)');

    const rows = approvalRows();
    assert.equal(rows.length, 1, 'exactly one durable row');
    assert.equal(rows[0].state, 'sent');
    assert.equal(rows[0].origin, 'chat:fixture');
    assert.equal(rows[0].idempotency_key, envelope.idempotencyKey);
    assert.equal(first.approval.id, rows[0].id);

    // The replay: a SEPARATE build of the same payload (the key is
    // payload-derived) must find the sent row and NOT send again.
    const second = await approveEnvelope(slackEnvelope(), { origin: 'chat:fixture', now: NOW + 1000, senders });
    assert.equal(second.outcome, 'sent');
    assert.equal(second.alreadyExecuted, true);
    assert.equal(spy.calls.length, 1, 'the second yes must not send again');
    assert.equal(approvalRows().length, 1, 'and must not mint a second row');
  });

  it('a deny rule beats the explicit yes: denied, zero sends, zero rows', async () => {
    brain.createPolicy({ capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'deny' });
    const spy = spySender();
    const result = await approveEnvelope(slackEnvelope(), { origin: 'chat:fixture', now: NOW, senders: slackSenders(spy) });

    assert.equal(result.outcome, 'denied');
    assert.equal(spy.calls.length, 0, 'the deny floor holds even against an explicit yes');
    assert.equal(approvalRows().length, 0);
    assert.equal(brain.listInboxItems({ kind: 'approval' }).items.length, 0);
  });

  it('a missing sender is a failed row, and a later yes can still send once', async () => {
    const failed = await approveEnvelope(slackEnvelope(), { origin: 'chat:fixture', now: NOW, senders: {} });
    assert.equal(failed.outcome, 'failed');
    assert.match((failed.result && failed.result.error) || '', /no sender for capability slack\.post/);
    const rows = approvalRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'failed');

    // A failed predecessor frees the key, so the retry is a real send — the
    // old "null executor then successful retry" behaviour, on the durable door.
    const spy = spySender();
    const retry = await approveEnvelope(slackEnvelope(), { origin: 'chat:fixture', now: NOW + 1, senders: slackSenders(spy) });
    assert.equal(retry.outcome, 'sent');
    assert.equal(spy.calls.length, 1);
    assert.equal(approvalRows().length, 2, 'the failure and the success are two rows');
  });
});

describe("an allow rule sends immediately with no durable record", () => {
  it('sends once and stores nothing', async () => {
    brain.createPolicy({ capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow' });
    const spy = spySender();
    const result = await dispatch(slackEnvelope(), slackSenders(spy));

    assert.equal(result.outcome, 'sent');
    assert.deepEqual(result.result, { ok: true });
    assert.equal(result.approval_id, undefined);
    assert.equal(spy.calls.length, 1);
    assert.equal(spy.calls[0].channel, 'C0FIXTURE');
    assert.equal(spy.calls[0].message, 'fixture message body');
    assert.equal(approvalRows().length, 0, 'an allowed send leaves no approval row');
    assert.equal(brain.listInboxItems({ kind: 'approval' }).items.length, 0);
  });

  it('a sender failure on an allowed action is failed, with no row', async () => {
    brain.createPolicy({ capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow' });
    const result = await dispatchExternalAction(slackEnvelope(), {
      senders: { 'slack.post': async () => { throw new Error('nope'); } },
    });
    assert.equal(result.outcome, 'failed');
    assert.equal(result.error, 'nope');
    assert.equal(approvalRows().length, 0);
  });

  // `requestApproval` reuses the row that is still `pending` for a key,
  // but the partial unique index only covers `pending`. So a key whose newest row
  // already left the building (`sent`) would mint a SECOND pending approval for an
  // action that has already been performed — and a later yes on it would send a
  // second time. This is the regression: before the fix, the second dispatch
  // returned `pending_approval` with a brand-new row id.
  //
  // (The ALLOW path cannot be given the same treatment: an allowed send writes no
  // approval row at all — pinned by the allow case above — so there is nothing to read.
  // The at-most-once guarantee therefore lives in slack/inbound/draft.js's ledger claim.)
  it('a re-dispatch after the key was already sent reports sent, and mints no second row', async () => {
    const first = spySender();
    const envelope = slackEnvelope();
    const { approval_id: id } = await dispatch(envelope, slackSenders(first));
    const approved = await decideApproval(id, { decision: 'approve', now: NOW, senders: slackSenders(first) });
    assert.equal(approved.state, 'sent');
    assert.equal(first.calls.length, 1);
    assert.equal(approvalRow(id).idempotency_key, envelope.idempotencyKey);

    // The same action is dispatched again (a re-run, a retry, a second drain of the
    // same inbound event) while the decision is still ask: the key is already sent.
    const second = spySender();
    const replay = await dispatch(slackEnvelope(), slackSenders(second));

    assert.equal(replay.outcome, 'sent');
    assert.equal(replay.alreadyExecuted, true);
    assert.deepEqual(replay.result, { ok: true }, 'the recorded result is returned');
    assert.equal(second.calls.length, 0, 'the replay must not reach a sender');
    assert.equal(approvalRows().length, 1, 'and must not mint a second row (or a second card)');
    assert.equal(brain.listInboxItems({ kind: 'approval' }).items.length, 1);
  });

  it('a key whose newest row is not `sent` is unaffected', async () => {
    // A `failed` predecessor frees the key on the approval path and must
    // free it here too — otherwise a transient sender failure would poison the key
    // and the action could never be dispatched again.
    const broken = { 'slack.post': async () => { throw new Error('nope'); } };
    const { approval_id: id } = await dispatch(slackEnvelope(), slackSenders(spySender()));
    const failed = await decideApproval(id, { decision: 'approve', now: NOW, senders: broken });
    assert.equal(failed.state, 'failed');

    const spy = spySender();
    const result = await dispatch(slackEnvelope(), slackSenders(spy));

    assert.equal(result.outcome, 'pending_approval', 'a failed row does not suppress the decision');
    assert.equal(result.alreadyExecuted, undefined);
    assert.equal(spy.calls.length, 0);
    assert.equal(approvalRows().length, 2, 'the retry is a fresh pending row');
  });
});

describe("deny wins over allow and stores nothing", () => {
  it('is denied with zero sends and zero rows', async () => {
    brain.createPolicy({ capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow' });
    brain.createPolicy({ capability: 'slack.post', target_pattern: '*', decision: 'deny' });
    const spy = spySender();
    const result = await dispatch(slackEnvelope(), slackSenders(spy));

    assert.equal(result.outcome, 'denied');
    assert.equal(spy.calls.length, 0);
    assert.equal(approvalRows().length, 0);
    assert.equal(brain.listInboxItems({ kind: 'approval' }).items.length, 0);
  });

  it('an unknown tool is a caller error, not a policy decision', async () => {
    const spy = spySender();
    const result = await dispatch({ toolName: 'not_a_tool', target: {} }, slackSenders(spy));
    assert.equal(result.outcome, 'failed');
    assert.match(result.error, /unknown external action tool/);
    assert.equal(spy.calls.length, 0);
  });
});

describe('the seven-day TTL is enforced on both paths', () => {
  it('expireApprovals marks a lapsed row expired, and the decision then refuses', async () => {
    const older = NOW - (APPROVAL_TTL_MS + 1);
    const envelope = slackEnvelope();
    const pending = await requestApproval({
      envelope, capability: 'slack.post', target: 'C0FIXTURE', origin: 'chat:fixture', now: older,
    });
    assert.equal(pending.state, 'pending');

    assert.equal(brain.expireApprovals({ now: NOW }), 1, 'the sweep reports the one row it lapsed');
    assert.equal(approvalRow(pending.id).state, 'expired');

    const spy = spySender();
    const refused = await decideApproval(pending.id, { decision: 'approve', now: NOW, senders: slackSenders(spy) });
    assert.equal(refused.error, 'approval_expired');
    assert.equal(spy.calls.length, 0, 'a lapsed approval is never a licence to send');
  });

  it('a decision on an overdue row first marks it expired, then refuses', async () => {
    const older = NOW - (APPROVAL_TTL_MS + 1);
    const pending = await requestApproval({
      envelope: slackEnvelope(), capability: 'slack.post', target: 'C0FIXTURE', origin: 'chat:fixture', now: older,
    });
    const spy = spySender();
    const result = await decideApproval(pending.id, { decision: 'approve', now: NOW, senders: slackSenders(spy) });
    assert.equal(result.error, 'approval_expired');
    assert.equal(result.approval.state, 'expired');
    assert.equal(approvalRow(pending.id).state, 'expired');
    assert.equal(spy.calls.length, 0);
  });

  it('a fresh pending row is untouched by the sweep', async () => {
    await dispatch(slackEnvelope(), slackSenders(spySender()));
    assert.equal(brain.expireApprovals({ now: NOW }), 0);
    assert.equal(approvalRows()[0].state, 'pending');
  });
});

describe('approve_always leaves a standing exact-target allow rule', () => {
  it('sends this one and sends the next one without a new approval row', async () => {
    const first = spySender();
    const dispatched = await dispatch(slackEnvelope(), slackSenders(first));
    const approved = await decideApproval(dispatched.approval_id, {
      decision: 'approve_always', now: NOW, senders: slackSenders(first),
    });
    assert.equal(approved.state, 'sent');
    assert.equal(first.calls.length, 1);

    const rules = policyRows();
    assert.equal(rules.length, 1);
    assert.equal(rules[0].capability, 'slack.post');
    assert.equal(rules[0].target_pattern, 'C0FIXTURE', 'the rule is the EXACT target, never a glob');
    assert.equal(rules[0].decision, 'allow');
    assert.equal(rules[0].note, 'approve always');
    assert.equal(rules[0].expires_at_ms, null, 'a standing rule does not expire');

    const second = spySender();
    const next = await dispatch(slackEnvelope(), slackSenders(second));
    assert.equal(next.outcome, 'sent');
    assert.equal(second.calls.length, 1);
    assert.equal(approvalRows().length, 1, 'the standing rule means no second approval row');
    assert.equal(policyRows().length, 1, 'restating the same rule is not a second row');
  });

  it('does not widen to a different target', async () => {
    const sender = spySender();
    const dispatched = await dispatch(slackEnvelope(), slackSenders(sender));
    await decideApproval(dispatched.approval_id, { decision: 'approve_always', now: NOW, senders: slackSenders(sender) });

    const other = spySender();
    const result = await dispatch(slackEnvelope({ channel: 'C0OTHERFIXTURE' }), slackSenders(other));
    assert.equal(result.outcome, 'pending_approval', 'another channel still asks');
    assert.equal(other.calls.length, 0);
  });
});

describe('the process split', () => {
  it('a dispatch + decision reaches exactly the four owner ops, all pure DB', async () => {
    const spy = spySender();
    const { seen } = await captureOwnerCalls(async () => {
      const dispatched = await dispatch(slackEnvelope(), slackSenders(spy));
      return decideApproval(dispatched.approval_id, { decision: 'approve', now: NOW, senders: slackSenders(spy) });
    });
    assert.deepEqual(
      [...new Set(seen.map((entry) => entry.method))].sort(),
      ['evaluateActionPolicy', 'markApprovalDecided', 'requestApproval', 'setApprovalResult'],
      'the caller touches the owner through these four ops only — and never a raw db'
    );
    // The sender ran in THIS process (the caller), between the two owner ops.
    const order = seen.map((entry) => entry.method);
    assert.deepEqual(order, ['evaluateActionPolicy', 'requestApproval', 'markApprovalDecided', 'setApprovalResult']);
  });

  it('every owner-IPC argument is structured-clonable — numbers, never functions', async () => {
    const spy = spySender();
    const { seen } = await captureOwnerCalls(async () => {
      const dispatched = await dispatch(slackEnvelope(), slackSenders(spy));
      return decideApproval(dispatched.approval_id, { decision: 'approve', now: NOW, senders: slackSenders(spy) });
    });
    assert.ok(seen.length >= 4);
    for (const entry of seen) {
      assert.doesNotThrow(
        () => structuredClone(entry.args),
        `${entry.method} arguments must survive the owner IPC (a function would throw DataCloneError)`
      );
    }
    // The clock is the argument that actually used to be able to be a function.
    assert.equal(typeof seen.find((e) => e.method === 'evaluateActionPolicy').args[0].now, 'number');
    assert.equal(typeof seen.find((e) => e.method === 'requestApproval').args[0].now, 'number');
    assert.equal(typeof seen.find((e) => e.method === 'markApprovalDecided').args[1].now, 'number');
    // ...and no owner op is ever handed a database handle.
    for (const entry of seen) {
      const serialized = JSON.stringify(entry.args);
      assert.equal(serialized.includes('Database'), false, `${entry.method} must not receive a db handle`);
    }
  });

  it('markApprovalDecided refuses an invalid decision and a missing row in band', () => {
    assert.deepEqual(brain.markApprovalDecided('apr_0000000000000000', { decision: 'approve', now: NOW }), { error: 'not_found' });
    assert.deepEqual(brain.markApprovalDecided('apr_0000000000000000', { decision: 'maybe', now: NOW }), { error: 'invalid_decision' });
    assert.deepEqual(DECISION_VALUES, ['approve', 'approve_always', 'reject']);
  });

  it("a sender that RESOLVES with {error} is 'failed' on both doors", async () => {
    const complaining = { 'slack.post': async () => ({ error: 'provider said no' }) };

    // The approval path: the row is durable evidence of the failure.
    const { approval_id: id } = await dispatch(slackEnvelope(), slackSenders(spySender()));
    const failed = await decideApproval(id, { decision: 'approve', now: NOW, senders: complaining });
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.result, { error: 'provider said no' });
    assert.equal(approvalRow(id).state, 'failed');

    // The dispatch path: same result, same verdict — no send.
    brain.createPolicy({ capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow' });
    const result = await dispatch(slackEnvelope(), complaining);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.error, 'provider said no');
    assert.equal(approvalRows().length, 1, 'the allowed path writes no second row');
  });

  it('{ok:false} and {success:false} are failures; an empty result is a success', async () => {
    brain.createPolicy({ capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow' });
    assert.equal((await dispatch(slackEnvelope(), { 'slack.post': async () => ({ ok: false }) })).outcome, 'failed');
    assert.equal((await dispatch(slackEnvelope(), { 'slack.post': async () => ({ success: false }) })).outcome, 'failed');
    assert.equal((await dispatch(slackEnvelope(), { 'slack.post': async () => undefined })).outcome, 'sent');
  });

  it('the serving process has the send primitives registered', () => {
    // Requiring http/approvals-api.js (above) is what registers these — the route
    // runs the SEND, so the serving process must be able to reach the primitives.
    const primitives = localToolPrimitives();
    for (const name of ['sendMail', 'sendMailReply', 'createCalendarEvent', 'createReminder', 'sendNotification']) {
      assert.equal(typeof primitives[name], 'function', `tools/local-tools.js must export ${name}`);
    }
    // `sms_send` has NO local-tools function at all (actions/senders/sms.js refuses
    // with `sender_unimplemented` precisely because of this) — asserted so the
    // absence stays deliberate rather than becoming an accidental hole. There is no
    // sixth primitive to name: the honest answer is that `sms_send` has none.
    assert.equal(typeof primitives.sendSms, 'undefined');
  });

  it('it is the MODULE-TOP require of approvals-api that registers them (fresh process)', () => {
    // The in-process assertion above can be satisfied by any earlier require. This
    // one cannot: a bare child that loads ONLY http/approvals-api.js and then reads
    // the registry proves the edge is what does the registering — and the negative
    // case (policy.js alone) proves the registry is otherwise empty rather than
    // populated by side effect of some other import.
    const probe = (module) => {
      const run = spawnSync(process.execPath, ['-e', `
        require(${JSON.stringify(module)});
        const p = require('./actions/policy').localToolPrimitives();
        process.stdout.write(JSON.stringify(Object.keys(p)
          .filter((k) => ['sendMail','sendMailReply','createCalendarEvent','createReminder','sendNotification','sendSms'].includes(k))
          .sort()));
      `], { cwd: MEMDA_ROOT, encoding: 'utf8' });
      return { status: run.status, stdout: run.stdout, stderr: run.stderr };
    };

    const viaApi = probe('./http/approvals-api.js');
    assert.equal(viaApi.status, 0, `child failed: ${viaApi.stderr}`);
    assert.deepEqual(JSON.parse(viaApi.stdout), [
      'createCalendarEvent', 'createReminder', 'sendMail', 'sendMailReply', 'sendNotification',
    ]);

    const viaPolicyAlone = probe('./actions/policy.js');
    assert.notEqual(viaPolicyAlone.status, 0, 'reading the registry before local-tools registers must throw');
    assert.match(viaPolicyAlone.stderr, /read before tools\/local-tools\.js registered itself/);
  });
});

describe('the approvals + policies HTTP routes', () => {
  it('GET /api/memda/approvals lists pending rows and 400s an unknown state', async () => {
    const { approval_id: id } = await dispatch(slackEnvelope(), slackSenders(spySender()));
    const listed = await callApi('GET', '/api/memda/approvals?state=pending');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.approvals.length, 1);
    assert.equal(listed.body.approvals[0].id, id);
    assert.equal(listed.body.approvals[0].state, 'pending');

    const filtered = await callApi('GET', '/api/memda/approvals?state=sent');
    assert.equal(filtered.body.approvals.length, 0);

    const bad = await callApi('GET', '/api/memda/approvals?state=banana');
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'invalid_approval');
  });

  it('GET /api/memda/approvals/:id returns the row (envelope parsed) or 404', async () => {
    const envelope = slackEnvelope();
    const { approval_id: id } = await dispatch(envelope, slackSenders(spySender()));

    const found = await callApi('GET', `/api/memda/approvals/${id}`);
    assert.equal(found.status, 200);
    assert.equal(found.body.id, id);
    assert.equal(found.body.state, 'pending');
    assert.equal(found.body.capability, 'slack.post');
    assert.deepEqual(found.body.envelope, envelope, 'the envelope comes back parsed, byte-for-byte what was stored');

    const missing = await callApi('GET', '/api/memda/approvals/apr_0000000000000000');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, 'not_found');
  });

  it('POST /api/memda/approvals/:id decides, and maps 400/404/409', async () => {
    const { approval_id: id } = await dispatch(slackEnvelope(), slackSenders(spySender()));
    // `reject` is the safe 200: it is a real decision that provably runs no sender.
    const rejected = await callApi('POST', `/api/memda/approvals/${id}`, { decision: 'reject' });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.state, 'rejected');
    assert.equal(approvalRow(id).state, 'rejected');

    const bad = await callApi('POST', `/api/memda/approvals/${id}`, { decision: 'banana' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'invalid_decision');

    const missing = await callApi('POST', '/api/memda/approvals/apr_0000000000000000', { decision: 'approve' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, 'not_found');

    const lapsed = await requestApproval({
      envelope: slackEnvelope(), capability: 'slack.post', target: 'C0FIXTURE', origin: 'chat:fixture', now: NOW - (APPROVAL_TTL_MS + 1),
    });
    const expired = await callApi('POST', `/api/memda/approvals/${lapsed.id}`, { decision: 'approve' });
    assert.equal(expired.status, 409);
    assert.equal(expired.body.error, 'approval_expired');
    assert.equal(approvalRow(lapsed.id).state, 'expired');
  });

  it('the route takes an injectable decideApproval, exactly like jobs-api takes runtimeWorker', async () => {
    const { approval_id: id } = await dispatch(slackEnvelope(), slackSenders(spySender()));
    const spy = spySender();
    const calls = [];
    // The injection point is how a test proves WHICH process sent, without a real
    // provider: the route body must come from the injected function.
    const injected = (approvalId, options) => {
      calls.push({ approvalId, options });
      return decideApproval(approvalId, { ...options, senders: slackSenders(spy) });
    };
    const response = await new Promise((resolve, reject) => {
      const req = fakeReq('POST', { decision: 'approve' });
      const chunks = [];
      const res = {
        statusCode: 200,
        headers: {},
        setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
        writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); },
        write(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
        end(chunk) {
          if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          resolve({ status: this.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        },
      };
      try {
        const handled = handleApprovalsApi(req, res, new URL(`http://x/api/memda/approvals/${id}`), {
          decideApproval: injected,
        });
        assert.equal(handled, true);
      } catch (error) {
        reject(error);
      }
    });
    assert.equal(calls.length, 1, 'the injected decision function served the route');
    assert.deepEqual(calls[0], { approvalId: id, options: { decision: 'approve' } });
    assert.equal(response.status, 200);
    assert.equal(response.body.state, 'sent');
    assert.equal(spy.calls.length, 1, 'the injected sender ran — proving the send is in the serving process');
    assert.equal(approvalRow(id).state, 'sent');
  });

  it('policy routes create, list, read and delete, and validate the body', async () => {
    const created = await callApi('POST', '/api/memda/policies', {
      capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow', note: 'from the api',
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.policy.capability, 'slack.post');
    assert.equal(created.body.policy.target_pattern, 'C0FIXTURE');
    const policyId = created.body.policy.id;

    const listed = await callApi('GET', '/api/memda/policies');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.policies.map((row) => row.id), [policyId]);

    const single = await callApi('GET', `/api/memda/policies/${policyId}`);
    assert.equal(single.status, 200);
    assert.equal(single.body.id, policyId);

    const badCapability = await callApi('POST', '/api/memda/policies', { capability: 'telepathy', target_pattern: 'x', decision: 'allow' });
    assert.equal(badCapability.status, 400);
    assert.equal(badCapability.body.error, 'invalid_policy');

    const badDecision = await callApi('POST', '/api/memda/policies', { capability: 'slack.post', target_pattern: 'x', decision: 'maybe' });
    assert.equal(badDecision.status, 400);
    assert.equal(badDecision.body.error, 'invalid_policy');

    const badPattern = await callApi('POST', '/api/memda/policies', { capability: 'slack.post', target_pattern: '   ', decision: 'allow' });
    assert.equal(badPattern.status, 400);
    assert.equal(badPattern.body.error, 'invalid_policy');

    const gone = await callApi('DELETE', `/api/memda/policies/${policyId}`);
    assert.equal(gone.status, 200);
    assert.equal(gone.body.deleted, true);
    assert.equal(policyRows().length, 0);

    const missing = await callApi('GET', `/api/memda/policies/${policyId}`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, 'not_found');
  });

  it('a policy change takes effect on the next dispatch', async () => {
    const spy = spySender();
    assert.equal((await dispatch(slackEnvelope(), slackSenders(spy))).outcome, 'pending_approval');
    await callApi('POST', '/api/memda/policies', { capability: 'slack.post', target_pattern: 'C0FIXTURE', decision: 'allow' });
    const after = await dispatch(slackEnvelope(), slackSenders(spy));
    assert.equal(after.outcome, 'sent');
    assert.equal(spy.calls.length, 1);
  });

  it('handleApprovalsApi disowns a path that is not its own', () => {
    const res = { writeHead() {}, end() {} };
    assert.equal(handleApprovalsApi(fakeReq('GET'), res, new URL('http://x/api/memda/approvalss'), {}), false);
    assert.equal(handleApprovalsApi(fakeReq('GET'), res, new URL('http://x/api/memda/jobs'), {}), false);
    assert.equal(handleApprovalsApi(fakeReq('GET'), res, new URL('http://x/api/memda/approvals'), { readBrain: () => [] }), true);
    assert.equal(handleApprovalsApi(fakeReq('GET'), res, new URL('http://x/api/memda/policies'), { readBrain: () => [] }), true);
  });
});
