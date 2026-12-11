'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ack = require('../lib/submission-ack');
const relay = require('../lib/remote-relay-store');

test('concurrent duplicate submission storm executes each identity once', async () => {
  const envelopes = new Map();
  const terminal = new Map();
  const inFlight = ack.createInFlightSubmissionRegistry();
  let executions = 0;

  async function submit(index) {
    const id = `storm-${index % 100}`;
    const text = `prompt-${index % 100}`;
    const hash = relay.submissionTextHash(text);
    const stored = ack.classifyDuplicateSubmission(envelopes.get(id) || null, hash);
    if (stored.action === 'replay') return stored.replayStatus;
    const claim = inFlight.begin(id, hash);
    if (!claim.owner) {
      assert.equal(claim.conflict, false);
      await claim.ready;
      const replay = ack.classifyDuplicateSubmission(envelopes.get(id) || null, hash);
      assert.equal(replay.action, 'replay');
      return replay.replayStatus;
    }
    try {
      executions += 1;
      // Yield with all 100 owner claims installed so the duplicate half of the
      // storm reaches the in-flight gate before durable acceptance.
      await new Promise(resolve => setImmediate(resolve));
      envelopes.set(id, { result: 'delivered', metadata: { text_hash: hash } });
      terminal.set(id, 'sent');
      inFlight.markReady(id, claim.token);
      return 'sent';
    } finally {
      inFlight.finish(id, claim.token);
    }
  }

  const results = await Promise.all(Array.from({ length: 200 }, (_, index) => submit(index)));
  assert.equal(executions, 100);
  assert.equal(terminal.size, 100);
  assert.ok(Array.from(terminal.values()).every(status => status === 'sent'));
  assert.ok(results.every(status => status === 'sent'));
  assert.equal(inFlight.size(), 0);
});

// The caller already looked this
// envelope up BY its fixed input_id — a delivered envelope found under that id is definitionally
// the duplicate to replay, regardless of what text hash comes along with the retry. The old
// text-hash mismatch => 'idempotency_conflict' path only survives when CTM_CONV_TAIL_TRUTH='0'.
test('a delivered identity always replays, independent of payload hash', () => {
  const firstHash = relay.submissionTextHash('first');
  const decision = ack.classifyDuplicateSubmission({
    result: 'delivered', metadata: { text_hash: firstHash },
  }, relay.submissionTextHash('changed'));
  assert.deepEqual(decision, { action: 'replay', replayStatus: 'sent', reason: 'duplicate_replay' });
});

test('CTM_CONV_TAIL_TRUTH=0: duplicate identities with changed payload never execute (legacy)', () => {
  const originalFlag = process.env.CTM_CONV_TAIL_TRUTH;
  process.env.CTM_CONV_TAIL_TRUTH = '0';
  delete require.cache[require.resolve('../lib/submission-ack')];
  const legacy = require('../lib/submission-ack');
  try {
    const firstHash = relay.submissionTextHash('first');
    const decision = legacy.classifyDuplicateSubmission({
      result: 'delivered', metadata: { text_hash: firstHash },
    }, relay.submissionTextHash('changed'));
    assert.deepEqual(decision, { action: 'conflict', reason: 'idempotency_conflict' });
  } finally {
    if (originalFlag === undefined) delete process.env.CTM_CONV_TAIL_TRUTH;
    else process.env.CTM_CONV_TAIL_TRUTH = originalFlag;
    delete require.cache[require.resolve('../lib/submission-ack')];
  }
});

test('changed payload conflicts while the first submission is still in flight', () => {
  const inFlight = ack.createInFlightSubmissionRegistry();
  const owner = inFlight.begin('same-id', relay.submissionTextHash('first'));
  const conflict = inFlight.begin('same-id', relay.submissionTextHash('changed'));
  assert.equal(owner.owner, true);
  assert.deepEqual({ owner: conflict.owner, conflict: conflict.conflict }, {
    owner: false, conflict: true,
  });
  assert.equal(inFlight.finish('same-id', owner.token), true);
});
