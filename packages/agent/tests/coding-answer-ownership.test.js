'use strict';

// Answer ownership guard tests.
//
// The principle: the harness may REPORT absence (the model did not deliver
// an answer); it may never AUTHOR presence (write prose and then flag it as
// a delivered final answer). Before this change, the buildHarnessFallbackReport
// fallback (coding-orchestrator.js) set `finalAnswerDelivered = true`
// on its own synthesized text, and the controller's hasDeliveredFinalAnswer
// (coding/coding-run-controller.js) trusted that flag — a run that did
// nothing but read a file, and never said anything, was silently reported
// as a successful, answered turn.
//
// This file exercises the real `runAgentLoop` code path (no mocking of
// coding-orchestrator internals) with fake providers, the same pattern used
// by tests/coding-finalization-provenance.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-answer-ownership-data-'));
process.env.MEMDA_DATA_DIR = dataDir;
const { runAgentLoop } = require('../coding-orchestrator');
const { hasDeliveredFinalAnswer } = require('../coding/coding-run-controller');

function tmpCwd(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv(name, value, fn) {
  const prior = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    });
}

// A tool-only provider: every turn makes a read-only tool call, no turn ever
// produces text, and no files change — the buildHarnessFallbackReport
// fallback is the only thing that can put text in `output`. Loop ends
// naturally (not on the maxTurns cap) so any gating that only engages
// "after solicitation had its chance" is exercised honestly.
function toolOnlyNoTextProvider(cwd) {
  let calls = 0;
  return {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'read-1', name: 'read_file', input: { file_path: path.join(cwd, 'README.md') } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      // Second turn: no text, no tool calls — the loop stops on its own
      // ('turn_complete'), well short of maxTurns.
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };
}

test('harness fallback report is never flagged as a delivered model answer', async () => {
  const cwd = tmpCwd('memda-ownership-fallback-');
  fs.writeFileSync(path.join(cwd, 'README.md'), 'context\n');
  try {
    const result = await runAgentLoop('Summarize README.md.', {
      cwd,
      provider: toolOnlyNoTextProvider(cwd),
      model: 'fake',
      maxTurns: 5,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
      codingIntent: { kind: 'read_only', readOnly: true, expectsChange: false, reason: 'test' },
    });

    assert.equal(result.changedFiles.length, 0);
    assert.notEqual(result.finalAnswerDelivered, true, 'harness prose must never be flagged as a delivered model answer');
    assert.equal(result.finalAnswerAuthor, 'harness');
    // The user still sees the explanatory text — the fallback keeps writing it; the guard
    // only stops it from being MIS-flagged as a delivered model answer.
    assert.match(result.output, /Memda summary/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('hasDeliveredFinalAnswer gates on finalAnswerAuthor before the legacy flag/output checks', () => {
  // Harness-authored text: false, even though finalAnswerDelivered is
  // (wrongly, in a stale/legacy result shape) true and output is non-empty.
  assert.equal(hasDeliveredFinalAnswer({ finalAnswerAuthor: 'harness', finalAnswerDelivered: true, output: 'text' }), false);
  // Model-authored text: true.
  assert.equal(hasDeliveredFinalAnswer({ finalAnswerAuthor: 'model', output: 'text' }), true);
  // Legacy result shape (no finalAnswerAuthor field at all — older callers/
  // fixtures) is completely unaffected: falls through to the pre-existing
  // finalAnswerDelivered/output checks exactly as before.
  assert.equal(hasDeliveredFinalAnswer({ output: 'text' }), true);
  assert.equal(hasDeliveredFinalAnswer({ output: '' }), false);
  assert.equal(hasDeliveredFinalAnswer({ finalAnswerDelivered: false, output: 'text' }), false);
});

test('a no-model-text run fails deterministically before the completion audit decides the verdict', async () => {
  const cwd = tmpCwd('memda-ownership-d3-');
  fs.writeFileSync(path.join(cwd, 'README.md'), 'context\n');
  try {
    const result = await runAgentLoop('Summarize README.md.', {
      cwd,
      provider: toolOnlyNoTextProvider(cwd),
      model: 'fake',
      maxTurns: 5,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
      codingIntent: { kind: 'read_only', readOnly: true, expectsChange: false, reason: 'test' },
    });

    assert.equal(result.success, false);
    assert.equal(result.status, 'stopped_early');
    assert.ok(result.stoppedEarly, 'expected a stoppedEarly verdict');
    assert.equal(result.stoppedEarly.reason, 'no_final_answer');
    assert.notEqual(result.stoppedEarly.reason, 'completion_audit', 'the completion audit must not decide this verdict');
    assert.notEqual(result.stopReason, 'completion_audit');
    // The harness fallback text still ran and still explains what happened —
    // the fail is about the VERDICT, not about suppressing the explanatory text.
    assert.match(result.output, /Memda summary/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('model text obtained via the post-loop wrap-up solicitation is marked solicited', async () => {
  const cwd = tmpCwd('memda-ownership-solicited-');
  fs.writeFileSync(path.join(cwd, 'README.md'), 'context\n');
  let calls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'read-1', name: 'read_file', input: { file_path: path.join(cwd, 'README.md') } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      if (calls === 2) {
        // No text, no tool calls — the loop stops on its own, with turn
        // budget to spare (maxTurns 5, only 2 turns spent), so the post-loop
        // wrap-up solicitation gets its chance.
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
        return;
      }
      // 3rd call is the solicited wrap-up turn.
      yield { type: 'text_delta', data: { text: 'The README describes project context.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };
  try {
    const result = await runAgentLoop('Summarize README.md.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 5,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
      codingIntent: { kind: 'read_only', readOnly: true, expectsChange: false, reason: 'test' },
    });

    assert.equal(calls, 3, 'expected the solicited wrap-up turn to run');
    assert.equal(result.finalAnswerAuthor, 'model');
    assert.equal(result.finalAnswerSolicited, true);
    assert.match(result.output, /README describes project context/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('an unprompted normal answer is not marked solicited', async () => {
  const cwd = tmpCwd('memda-ownership-unsolicited-');
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      yield { type: 'text_delta', data: { text: 'The refined answer is ready.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };
  try {
    const result = await runAgentLoop('why did this happen?', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 1,
      headless: true,
      persistTranscript: false,
    });
    assert.equal(result.success, true);
    assert.equal(result.finalAnswerAuthor, 'model');
    assert.ok(!result.finalAnswerSolicited, 'unprompted model text must not read as solicited');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('appended-notice case: model text with a stopped-early notice appended stays model-authored', async () => {
  const cwd = tmpCwd('memda-ownership-appended-');
  const MONOLOGUE_TEXT = 'Let me apply the changes now.';
  const provider = {
    type: 'fake-provider',
    // Every turn is the same no-tool "about to do it" promise — trips the
    // no-progress-redrive doom-loop breaker, which stops the run early and
    // appends the "I stopped before finishing —" notice onto the
    // model's own last honest text.
    async chat() {
      return {
        content: MONOLOGUE_TEXT,
        toolCalls: [],
        stopReason: 'end_turn',
        provider: 'fake-provider',
        model: 'fake-model',
      };
    },
  };
  try {
    const result = await runAgentLoop('implement everything and test it well', {
      cwd,
      provider,
      model: 'fake-model',
      maxTurns: 50,
    });

    assert.equal(result.success, false);
    assert.equal(result.stoppedEarly?.reason, 'no_progress_redrive');
    assert.equal(result.finalAnswerAuthor, 'model');
    assert.equal(result.finalAnswerHarnessAppended, true);
    assert.ok(result.output.startsWith(MONOLOGUE_TEXT));
    assert.match(result.output, /I stopped before finishing —/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('flag off (MEMDA_ANSWER_OWNERSHIP=0): restores the exact legacy behavior', async () => {
  const cwd = tmpCwd('memda-ownership-flagoff-');
  fs.writeFileSync(path.join(cwd, 'README.md'), 'context\n');
  await withEnv('MEMDA_ANSWER_OWNERSHIP', '0', async () => {
    const result = await runAgentLoop('Summarize README.md.', {
      cwd,
      provider: toolOnlyNoTextProvider(cwd),
      model: 'fake',
      maxTurns: 5,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
      codingIntent: { kind: 'read_only', readOnly: true, expectsChange: false, reason: 'test' },
    });

    // flag-flip off: the fallback stamps finalAnswerDelivered=true again.
    assert.equal(result.finalAnswerDelivered, true);
    assert.equal(result.finalAnswerAuthor, 'harness');
    // Flag off: no pre-audit deterministic fail — the run is not forced into
    // stopped_early purely because finalOutput was empty at finalization
    // time.
    assert.equal(result.success, true);
    assert.notEqual(result.stoppedEarly?.reason, 'no_final_answer');
  });
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('flag off (MEMDA_ANSWER_OWNERSHIP=0): controller trusts a harness-authored delivered flag again', () => {
  const prior = process.env.MEMDA_ANSWER_OWNERSHIP;
  process.env.MEMDA_ANSWER_OWNERSHIP = '0';
  try {
    assert.equal(hasDeliveredFinalAnswer({ finalAnswerAuthor: 'harness', finalAnswerDelivered: true, output: 'text' }), true);
  } finally {
    if (prior === undefined) delete process.env.MEMDA_ANSWER_OWNERSHIP;
    else process.env.MEMDA_ANSWER_OWNERSHIP = prior;
  }
});

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
