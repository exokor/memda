'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { runManualCodingCompaction } = require('../coding-orchestrator');
const { CodingRunController } = require('../coding/coding-run-controller');

function makeArgs(overrides = {}) {
  const appended = [];
  const compactCalls = [];
  const fakeCompaction = {
    compact: async (history, opts) => {
      compactCalls.push({ history, opts });
      return {
        compacted: true,
        messages: [
          { role: 'user', content: '[Compaction] earlier context summarized.' },
          { role: 'assistant', content: 'Compaction summary:\ncondensed.' },
        ],
        summary: 'condensed.',
        tokensBeforeCompaction: 1000,
        tokensAfterCompaction: 200,
      };
    },
  };
  const durableToken = { version: 1, exists: false, device: null, inode: null, size: 0 };
  const transcript = {
    async getCompactionSourceToken() { return durableToken; },
    async captureCompactionSource({ snapshotLive }) { return { durableSourceToken: durableToken, snapshot: snapshotLive() }; },
    async commitCompactionCheckpoint(checkpoint) {
      assert.deepEqual(checkpoint.expectedDurableSourceToken, durableToken);
      if (!checkpoint.validateLive()) return { committed: false, code: 'COMPACTION_SOURCE_CHANGED' };
      appended.push(checkpoint.row);
      checkpoint.applyLive();
      return { committed: true };
    },
  };
  return {
    appended,
    compactCalls,
    args: {
      messages: [
        { role: 'user', content: 'turn one' },
        { role: 'assistant', content: 'answer one' },
        { role: 'user', content: 'turn two' },
        { role: 'assistant', content: 'answer two' },
        { role: 'user', content: '/compact' },
      ],
      compactionService: fakeCompaction,
      llm: { type: 'claude' },
      modelId: 'claude-opus-4-8',
      opts: {},
      sid: 'sess-1',
      cwd: '/tmp/proj',
      transcript,
      emitProgress: () => {},
      runtimeMode: { id: 'build' },
      grounding: '<system-reminder>grounded</system-reminder>',
      ...overrides,
    },
  };
}

describe('runManualCodingCompaction (/compact)', () => {
  it('ephemeral manual compaction derives preparation history without the /compact command', async () => {
    const { args, compactCalls } = makeArgs({
      transcript: null,
      opts: { compactionDurability: 'ephemeral' },
    });

    const result = await runManualCodingCompaction(args);

    assert.equal(result.success, true);
    assert.equal(compactCalls.length, 1);
    assert.equal(compactCalls[0].history.length, 4);
    assert.ok(!compactCalls[0].history.some((message) => message.content === '/compact'));
  });

  it('derives preparation history from the lock-captured source instead of a precomputed array', async () => {
    const { args, appended, compactCalls } = makeArgs();
    const token = { version: 1, exists: true, device: 1, inode: 1, size: 10 };
    args.transcript = {
      async captureCompactionSource({ snapshotLive }) {
        args.messages.push({ role: 'user', content: 'arrived while capture lock was held' });
        return { durableSourceToken: token, snapshot: snapshotLive() };
      },
      async commitCompactionCheckpoint(checkpoint) {
        assert.deepEqual(checkpoint.expectedDurableSourceToken, token);
        if (!checkpoint.validateLive()) return { committed: false, code: 'COMPACTION_SOURCE_CHANGED' };
        appended.push(checkpoint.row);
        checkpoint.applyLive();
        return { committed: true };
      },
    };

    const result = await runManualCodingCompaction(args);

    assert.equal(result.success, true);
    assert.equal(compactCalls.length, 1);
    assert.equal(compactCalls[0].history.at(-1).content, 'arrived while capture lock was held');
    assert.ok(!compactCalls[0].history.some((message) => message.content === '/compact'));
    assert.equal(appended.length, 1);
  });

  it('compacts history (sans the /compact turn) and writes a durable compaction part', async () => {
    const { args, appended, compactCalls } = makeArgs();
    const res = await runManualCodingCompaction(args);

    assert.equal(res.success, true);
    assert.equal(res.finalAnswerDelivered, true);
    assert.match(res.output, /Compacted/);
    assert.match(res.output, /80% smaller/); // 1000 -> 200

    // The trailing "/compact" prompt is NOT part of what we compact.
    assert.equal(compactCalls.length, 1);
    assert.equal(compactCalls[0].history.length, 4);
    assert.ok(!compactCalls[0].history.some((m) => m.content === '/compact'));
    assert.equal(compactCalls[0].opts.reason, 'manual');
    assert.equal(compactCalls[0].opts.grounding, '<system-reminder>grounded</system-reminder>');
    assert.equal(compactCalls[0].opts.state, args.messages);

    // A compaction part carrying the compacted messages is written durably.
    assert.equal(appended.length, 1);
    assert.equal(appended[0].partType, 'compaction');
    assert.ok(Array.isArray(appended[0].data.messages));
    assert.equal(appended[0].data.messages.length, 2);
    assert.equal(appended[0].data.reason, 'manual');
    assert.equal(appended[0].data.tokens_after, 200);
  });

  it('is a graceful no-op when there is not enough history', async () => {
    const { args, appended } = makeArgs({
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'user', content: '/compact' },
      ],
    });
    const res = await runManualCodingCompaction(args);
    assert.equal(res.success, true);
    assert.match(res.output, /Nothing to compact/);
    assert.equal(appended.length, 0, 'no compaction part written for a no-op');
  });

  it('replies gracefully when the compaction service finds nothing to compact', async () => {
    const { args, appended } = makeArgs({
      compactionService: { compact: async () => ({ compacted: false, reason: 'no_compactable_head' }) },
    });
    const res = await runManualCodingCompaction(args);
    assert.equal(res.success, true);
    assert.match(res.output, /Nothing to compact/);
    assert.equal(appended.length, 0);
  });

  it('does not throw when the compaction service errors, and reports the turn as failed (not a stamped success)', async () => {
    const { args } = makeArgs({
      compactionService: { compact: async () => { throw new Error('summarizer down'); } },
    });
    const res = await runManualCodingCompaction(args);
    // Truth-telling: an outright-failed compaction must not be stamped a
    // successful turn. See coding-orchestrator.js runManualCodingCompaction's
    // `replyFailed` and coding/coding-run-controller.js deriveCodingOutcome,
    // which reads success:false + non-zero exitCode as agent_runtime_failed.
    assert.equal(res.success, false);
    assert.equal(res.finalAnswerDelivered, false);
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr, /Compaction failed: summarizer down/);
  });

  it('does not swallow a durable completed-row failure or swap live history', async () => {
    const { args } = makeArgs({
      transcript: {
        async getCompactionSourceToken() { return { version: 1, exists: false, device: null, inode: null, size: 0 }; },
        async captureCompactionSource({ snapshotLive }) { return { durableSourceToken: await this.getCompactionSourceToken(), snapshot: snapshotLive() }; },
        async commitCompactionCheckpoint() { throw new Error('durable store unavailable'); },
      },
    });
    const before = structuredClone(args.messages);

    const res = await runManualCodingCompaction(args);

    assert.equal(res.success, false);
    assert.match(res.stderr, /durable store unavailable/);
    assert.deepEqual(args.messages, before);
  });

  it('surfaces model-summary degradation in the confirmation text and the durable compaction part', async () => {
    const { args, appended } = makeArgs({
      compactionService: {
        compact: async () => ({
          compacted: true,
          messages: [
            { role: 'user', content: '[Compaction] earlier context summarized.' },
            { role: 'assistant', content: 'Compaction summary:\ncondensed.' },
          ],
          summary: 'condensed.',
          summaryDegraded: true,
          summaryDegradedReason: 'Portkey route_forbidden HTTP 403: model blocked',
          tokensBeforeCompaction: 1000,
          tokensAfterCompaction: 200,
        }),
      },
    });
    const res = await runManualCodingCompaction(args);

    // Still a successful turn — degrading to a mechanical summary is the
    // correct behavior, not a failure — but the confirmation must say the
    // model was never consulted and name why.
    assert.equal(res.success, true);
    assert.match(res.output, /model was NOT consulted/i);
    assert.match(res.output, /route_forbidden/);

    assert.equal(appended.length, 1);
    assert.equal(appended[0].data.summary_degraded, true);
    assert.match(appended[0].data.summary_degraded_reason, /route_forbidden/);
  });

  it('does not mention degradation when the model summary succeeded normally', async () => {
    const { args } = makeArgs();
    const res = await runManualCodingCompaction(args);
    assert.equal(res.success, true);
    assert.doesNotMatch(res.output, /NOT consulted/i);
  });

  it('preserves the caller turn id on a /compact command result', async () => {
    const controller = new CodingRunController();
    const result = await controller.runTurn({
      message: '/compact',
      codingRunId: 'umsg-compact-durable-id',
      session_id: 'session-compact-durable-id',
      contextMessages: [{ role: 'user', content: '/compact' }],
    });

    assert.equal(result.codingRunId, 'umsg-compact-durable-id');
  });

  it('allocates a safe turn id for a /compact command without a caller id', async () => {
    const controller = new CodingRunController({ idFactory: () => 'generated-compact-id' });
    const result = await controller.runTurn({
      message: '/compact',
      session_id: 'session-compact-generated-id',
      contextMessages: [{ role: 'user', content: '/compact' }],
    });

    assert.equal(result.codingRunId, 'coding-generated-compact-id');
  });
});

// Contract this pins: CTM drives coding turns over HTTP, so
// request.transcript can never be a live transcript object. The /compact
// command path must build its own durable CodingTranscript for the session
// identity (as the plain turn path already does via coding-orchestrator.js
// createCodingTranscript), rather than refusing with
// COMPACTION_DURABILITY_REQUIRED.
describe('/compact dispatched without a caller transcript (the CTM HTTP path)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { before, after } = require('node:test');
  const { dispatchCodingCommand } = require('../coding/command-registry');

  const fakeCompaction = {
    compact: async () => ({
      compacted: true,
      messages: [
        { role: 'user', content: '[Compaction] earlier context summarized.' },
        { role: 'assistant', content: 'Compaction summary:\ncondensed.' },
      ],
      summary: 'condensed.',
      tokensBeforeCompaction: 1000,
      tokensAfterCompaction: 200,
    }),
  };
  const history = [
    { role: 'user', content: 'turn one' },
    { role: 'assistant', content: 'answer one' },
    { role: 'user', content: 'turn two' },
    { role: 'assistant', content: 'answer two' },
    { role: 'user', content: '/compact' },
  ];

  let tmpDir;
  let prevSessionsDir;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-compact-http-'));
    prevSessionsDir = process.env.MEMDA_SESSIONS_DIR;
    process.env.MEMDA_SESSIONS_DIR = tmpDir;
  });
  after(() => {
    if (prevSessionsDir === undefined) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = prevSessionsDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('builds its own durable transcript instead of failing COMPACTION_DURABILITY_REQUIRED', async () => {
    const { result } = await dispatchCodingCommand({
      prompt: '/compact',
      request: {
        session_id: 'sess-http-compact',
        cwd: '/tmp/proj',
        contextMessages: history,
        compactionService: fakeCompaction,
        model: 'claude-opus-4-8',
      },
    });

    assert.equal(result.success, true, `expected success, got stderr: ${result.stderr}`);
    assert.match(result.output, /Compacted/);

    const file = path.join(tmpDir, 'sess-http-compact.jsonl');
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const part = rows.find((row) => row.type === 'memda_part' && row.partType === 'compaction');
    assert.ok(part, 'durable compaction part written to the session transcript');
    assert.equal(part.data.reason, 'manual');
    assert.equal(part.data.messages.length, 2);
  });

  it('still honors an explicit ephemeral request without touching disk', async () => {
    const { result } = await dispatchCodingCommand({
      prompt: '/compact',
      request: {
        session_id: 'sess-http-ephemeral',
        cwd: '/tmp/proj',
        contextMessages: history,
        compactionService: fakeCompaction,
        compactionDurability: 'ephemeral',
      },
    });

    assert.equal(result.success, true, `expected success, got stderr: ${result.stderr}`);
    assert.ok(!fs.existsSync(path.join(tmpDir, 'sess-http-ephemeral.jsonl')), 'ephemeral compaction must not create a transcript');
  });
});
