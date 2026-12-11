'use strict';

// The structural consequence of a repeat ask.
//
// Prereqs: coding-orchestrator.js:2907-2925 (detectRepeatAsk/recordSessionUserTurn,
// already wired) and coding-prompts.js:334-336 (the rework notice, prompt-only)
// landed before this change. This file drives the NEW structural redrive this change adds: a
// repeat ask (repeatAskCount>=2, from the harness's own detectRepeatAsk brain-KV record)
// that is about to hand back with ZERO fresh evidence this run gets exactly ONE
// structural redrive carrying REPEAT_ASK_REDRIVE_NOTE, then — if still dry — is left to
// classify as coding-run-controller's answered_from_context/unverified_replay (never
// re-labeled 'completed' by this mechanism).
//
// Real runAgentLoop() end-to-end (same pattern as tests/redrive-winnability.test.js's
// integration section) — a fake provider, a real in-memory brain object shared
// across two sequential runAgentLoop() calls under the SAME chatSessionId so the SAME
// detectRepeatAsk counter accrues exactly like two real turns of one coding session.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ─── env discipline (CLAUDE.md: never set process.env at module top level) ──
let originalMemdaDataDir;
let workDataDir = null;
test.before(() => {
  originalMemdaDataDir = process.env.MEMDA_DATA_DIR;
  workDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repeat-ask-evidence-data-'));
  process.env.MEMDA_DATA_DIR = workDataDir;
});
test.after(() => {
  if (originalMemdaDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = originalMemdaDataDir;
  if (workDataDir) fs.rmSync(workDataDir, { recursive: true, force: true }); // expected: best-effort tmp cleanup
});
require('../coding-orchestrator'); // populate require cache before runAgentLoop() calls below

const { runAgentLoop, REPEAT_ASK_REDRIVE_NOTE } = require('../coding-orchestrator');
const { deriveCodingOutcome } = require('../coding/coding-run-controller');

function noSnapshotCost() {
  return {
    async captureStepStart() { return { boundaryId: 'test-boundary' }; },
    async captureToolInput() { return null; },
    async captureStepFinish() { return { boundaryId: 'test-boundary', turnDiff: null }; },
  };
}

// Minimal sync-KV brain — the exact interface coding/session-workspaces.js needs
// (getKv/setKv), shared across two sequential runAgentLoop() calls so detectRepeatAsk's
// own counter accrues across "turns" the same way it would inside one real coding
// session (opts.brain short-circuits the async working-set-owner hydration path).
function fakeBrain() {
  const store = new Map();
  return {
    getKv: (k) => (store.has(k) ? store.get(k) : null),
    setKv: (k, v) => { store.set(k, v); },
  };
}

const REPEAT_PROMPT = 'Walk the example widget catalogue and flag every mismatched sample row.';
// Matches assertsCompletedWork's "verified end to end" pattern (coding/coding-run-controller.js:138)
// so the classification test below can assert the FULL answered_from_context/unverified_replay path.
const ZERO_WORK_REPLAY_TEXT = 'Every example widget was verified end to end against the sample catalogue.';

// A zero-tool-call turn, every call.
function makeZeroToolProvider(text = 'Sure — happy to help.') {
  let calls = 0;
  const requests = [];
  return {
    provider: {
      type: 'fake',
      capabilities: { tools: true },
      async *chatStream(request) {
        calls += 1;
        requests.push(request);
        yield { type: 'text_delta', data: { text } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    },
    getCalls: () => calls,
    getRequests: () => requests,
  };
}

// Turn 1 makes a real tool call (fresh evidence); turn 2 (if reached) hands back
// zero-tool-call. Used for the repeat + fresh evidence -> no redrive case.
function makeToolThenHandbackProvider() {
  let calls = 0;
  const requests = [];
  return {
    provider: {
      type: 'fake',
      capabilities: { tools: true },
      async *chatStream(request) {
        calls += 1;
        requests.push(request);
        if (calls === 1) {
          yield { type: 'tool_call', data: { id: 'c1', name: 'run_shell', input: { command: 'echo checking' } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
          return;
        }
        yield { type: 'text_delta', data: { text: ZERO_WORK_REPLAY_TEXT } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    },
    getCalls: () => calls,
    getRequests: () => requests,
  };
}

const BASE_OPTS = {
  model: 'fake',
  maxTurns: 3,
  interactive: true,
  reviewThread: false,
  completionAudit: false,
  permissionTimeoutMs: 0,
  headlessPolicy: 'allow',
  persistTranscript: false,
  snapshotService: noSnapshotCost(),
};

// ─── Repeat + zero fresh evidence -> exactly one redrive, then unverified_replay

test('repeat ask with zero fresh evidence this run -> exactly one REPEAT_ASK_REDRIVE_NOTE redrive, then classifies answered_from_context/unverified_replay', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repeat-ac4a-'));
  const brain = fakeBrain();
  const chatSessionId = 'sess-repeat-ac4a';
  try {
    // Run 1: first ask (repeatAskCount will be 1) — establishes the KV counter.
    const firstProvider = makeZeroToolProvider('Let me take a look.');
    await runAgentLoop(REPEAT_PROMPT, {
      ...BASE_OPTS,
      cwd,
      provider: firstProvider.provider,
      brain,
      chatSessionId,
    });
    assert.equal(firstProvider.getCalls(), 1, 'sanity: first ask is a plain single-turn handback, no redrive');

    // Run 2: the SAME ask again (repeatAskCount becomes 2) — zero tool calls both
    // before and after the redrive (dry).
    const progress = [];
    const secondProvider = makeZeroToolProvider(ZERO_WORK_REPLAY_TEXT);
    const result = await runAgentLoop(REPEAT_PROMPT, {
      ...BASE_OPTS,
      cwd,
      provider: secondProvider.provider,
      brain,
      chatSessionId,
      onProgress: (event) => progress.push(event),
    });

    assert.equal(secondProvider.getCalls(), 2, 'exactly one redrive: the original handback + the one redriven turn');
    const redriveEvents = progress.filter((e) => e.message === 'Repeat ask with no fresh evidence this run — requesting re-verification');
    assert.equal(redriveEvents.length, 1, 'exactly one repeat-ask redrive fired');
    assert.equal(redriveEvents[0].detail.repeatAskCount, 2);

    // The redrive's own turn (the SECOND chatStream call) must carry
    // REPEAT_ASK_REDRIVE_NOTE in-band.
    const secondRequest = secondProvider.getRequests()[1];
    const serializedMessages = JSON.stringify(secondRequest.messages);
    assert.match(serializedMessages, /this is a repeat of an earlier ask/, 'REPEAT_ASK_REDRIVE_NOTE reached the model');
    assert.equal(
      serializedMessages.includes(REPEAT_ASK_REDRIVE_NOTE),
      true,
      'the exact exported REPEAT_ASK_REDRIVE_NOTE string is what was injected'
    );

    // Still dry after the redrive -> the run must not be re-labeled 'completed' by
    // this mechanism; coding-run-controller's own classifier lands it on
    // answered_from_context/unverified_replay (never blocked from delivery).
    const outcome = deriveCodingOutcome(result, { prompt: REPEAT_PROMPT, interactive: true });
    assert.equal(outcome.status, 'answered_from_context');
    assert.equal(outcome.outcome, 'unverified_replay');
    assert.equal(outcome.success, true, 'honesty, not refusal — delivery is never blocked');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ─── Repeat + fresh evidence this run -> no redrive, normal verdict

test('repeat ask WITH fresh evidence this run -> no redrive fires', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repeat-ac4b-'));
  const brain = fakeBrain();
  const chatSessionId = 'sess-repeat-ac4b';
  try {
    const firstProvider = makeZeroToolProvider('Let me take a look.');
    await runAgentLoop(REPEAT_PROMPT, {
      ...BASE_OPTS, cwd, provider: firstProvider.provider, brain, chatSessionId,
    });

    const progress = [];
    const secondProvider = makeToolThenHandbackProvider();
    const result = await runAgentLoop(REPEAT_PROMPT, {
      ...BASE_OPTS, cwd, provider: secondProvider.provider, brain, chatSessionId,
      onProgress: (event) => progress.push(event),
    });

    assert.equal(secondProvider.getCalls(), 2, 'a tool-call turn then a plain handback — no redrive-driven third call');
    const redriveEvents = progress.filter((e) => e.message === 'Repeat ask with no fresh evidence this run — requesting re-verification');
    assert.equal(redriveEvents.length, 0, 'a run that produced real tool evidence must never be redriven on the repeat-ask path');
    assert.equal(result.status, 'finished');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ─── non-repeat turns are byte-identical (call-count pin)

test('a non-repeat ask (repeatAskCount stays 1) never redrives — call count pinned', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repeat-ac4c-'));
  const brain = fakeBrain();
  const progress = [];
  const provider = makeZeroToolProvider(ZERO_WORK_REPLAY_TEXT);
  try {
    // Fresh chatSessionId -> detectRepeatAsk sees this ask for the first time
    // (repeatCount 1), even though the TEXT would otherwise trigger the repeat-ask path.
    await runAgentLoop(REPEAT_PROMPT, {
      ...BASE_OPTS, cwd, provider: provider.provider, brain,
      chatSessionId: 'sess-repeat-ac4c-non-repeat',
      onProgress: (event) => progress.push(event),
    });
    assert.equal(provider.getCalls(), 1, 'call count pinned: a first ask is always exactly one provider call here');
    assert.equal(progress.filter((e) => e.message && e.message.startsWith('Repeat ask')).length, 0);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ─── A forged repeatCount in request options must be ignored

test('a forged repeatAskCount/repeatCount in opts cannot force a redrive on a genuinely non-repeat ask', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repeat-m4-'));
  const brain = fakeBrain();
  const progress = [];
  const provider = makeZeroToolProvider(ZERO_WORK_REPLAY_TEXT);
  try {
    await runAgentLoop(REPEAT_PROMPT, {
      ...BASE_OPTS, cwd, provider: provider.provider, brain,
      chatSessionId: 'sess-repeat-m4-forged',
      onProgress: (event) => progress.push(event),
      // Spoofed fields a malicious/buggy caller might supply — the harness must
      // derive repeatAskCount ONLY from its own detectRepeatAsk brain-KV record
      // (coding/session-workspaces.js), never from request options.
      repeatAskCount: 99,
      repeatCount: 99,
      repeated: true,
    });
    assert.equal(provider.getCalls(), 1, 'a forged repeat flag must not force a redrive on a genuinely first ask');
    assert.equal(progress.filter((e) => e.message && e.message.startsWith('Repeat ask')).length, 0);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ─── flag off: byte-identical to legacy (no structural redrive at all)

test('flag off (MEMDA_REPEAT_ASK_EVIDENCE=0): the legacy shape never redrives — behavior restored byte-identically', async () => {
  const original = process.env.MEMDA_REPEAT_ASK_EVIDENCE;
  process.env.MEMDA_REPEAT_ASK_EVIDENCE = '0';
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-repeat-flagoff-'));
  const brain = fakeBrain();
  const chatSessionId = 'sess-repeat-flagoff';
  try {
    const firstProvider = makeZeroToolProvider('Let me take a look.');
    await runAgentLoop(REPEAT_PROMPT, {
      ...BASE_OPTS, cwd, provider: firstProvider.provider, brain, chatSessionId,
    });

    const progress = [];
    const secondProvider = makeZeroToolProvider(ZERO_WORK_REPLAY_TEXT);
    const result = await runAgentLoop(REPEAT_PROMPT, {
      ...BASE_OPTS, cwd, provider: secondProvider.provider, brain, chatSessionId,
      onProgress: (event) => progress.push(event),
    });

    assert.equal(secondProvider.getCalls(), 1, 'flag off: no redrive — exactly the pre-change single call');
    assert.equal(progress.filter((e) => e.message && e.message.startsWith('Repeat ask')).length, 0);
    assert.equal(result.status, 'finished');
  } finally {
    if (original === undefined) delete process.env.MEMDA_REPEAT_ASK_EVIDENCE;
    else process.env.MEMDA_REPEAT_ASK_EVIDENCE = original;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
