'use strict';
// runAgentLoop half of coding-orchestrator.test.js: split
// at the describe boundary so each file stays well inside the 300 s tier budget.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');
const { cloneWorld } = require('../tests/helpers/coding-world');

useTempMemdaSessionsDir();

// The orchestrator reads the embedded-brain opt-in when it loads, so set it
// before requiring and restore it afterwards.
let runAgentLoop;
let previousEmbeddedBrain;
before(() => {
  previousEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  ({ runAgentLoop } = require('../coding-orchestrator'));
});
after(() => {
  if (previousEmbeddedBrain === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrain;
});

// The `coding` role's stored row, as llm/model-roles.js resolveRoleModel would answer it (no row
// is `source: 'unset'` with a null model). The orchestrator requires the resolver at call time.
function pinCodingRole({ model, providerType }) {
  const roles = require('../llm/model-roles');
  const real = roles.resolveRoleModel;
  roles.resolveRoleModel = (brain, opts = {}) => (opts.role === 'coding'
    ? { model, registryId: null, providerId: null, providerType, role: 'coding', source: 'role', stale: false }
    : real(brain, opts));
  return () => { roles.resolveRoleModel = real; };
}

describe('runAgentLoop', () => {
  it('does not call the provider when threshold compaction returns a typed transaction failure', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-compaction-fail-'));
    let providerCalls = 0;
    const provider = {
      type: 'fake-provider',
      async chat() { providerCalls += 1; throw new Error('provider must not receive oversized history'); },
    };
    const compactionService = {
      observeUsage() {},
      shouldPrune() { return false; },
      shouldCompact() { return true; },
      async prepare() {
        return { compacted: true, messages: [], summary: 'invalid candidate' };
      },
    };
    try {
      const result = await runAgentLoop('continue', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 1,
        compactionService,
        contextMessages: [
          { role: 'user', content: 'old request' },
          { role: 'assistant', content: 'old response' },
        ],
        persistTranscript: false,
        compactionDurability: 'ephemeral',
      });
      assert.equal(providerCalls, 0);
      assert.equal(result.stopReason, 'COMPACTION_CANDIDATE_INVALID');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('uses mode-scoped default tools when caller does not pass tools', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-tools-mode-'));
    const seenToolSets = [];
    const provider = {
      type: 'fake-provider',
      async chat(params) {
        seenToolSets.push((params.tools || []).map((tool) => tool.name));
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      await runAgentLoop('plan the change', {
        cwd,
        provider,
        model: 'fake-model',
        mode: 'plan',
        maxTurns: 2,
      });
      const planTools = seenToolSets.pop();
      assert.ok(planTools.includes('read_file'));
      assert.ok(planTools.includes('grep_files'));
      assert.ok(!planTools.includes('run_shell'));
      assert.ok(!planTools.includes('edit_file'));
      assert.ok(!planTools.includes('write_file'));

      await runAgentLoop('build the change', {
        cwd,
        provider,
        model: 'fake-model',
        mode: 'build',
        maxTurns: 2,
      });
      const buildTools = seenToolSets.find((toolSet) => toolSet.includes('run_shell'));
      assert.ok(buildTools.includes('run_shell'));
      assert.ok(buildTools.includes('edit_file'));
      assert.ok(buildTools.includes('write_file'));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('passes the resolved cwd to provider chat calls', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-cwd-'));
    let seenCwd = null;
    const provider = {
      type: 'fake-provider',
      async chat(params) {
        seenCwd = params.cwd;
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      const result = await runAgentLoop('do the task', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 1,
      });
      assert.equal(result.success, true);
      assert.equal(seenCwd, fs.realpathSync(cwd));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('reports when the stream runtime delivered a final answer', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-final-answer-'));
    const provider = {
      type: 'fake-provider',
      async chat() {
        return {
          content: 'The refined answer is ready.',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      const result = await runAgentLoop('why did this happen?', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 1,
      });

      assert.equal(result.success, true);
      assert.equal(result.finalAnswerDelivered, true);
      assert.match(result.output, /refined answer/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('reports no final answer when a read-only stream run only used tools', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-no-final-answer-'));
    fs.writeFileSync(path.join(cwd, 'README.md'), 'context\n');
    let calls = 0;
    const provider = {
      type: 'fake-provider',
      async chat() {
        calls += 1;
        if (calls === 1) {
          return {
            content: 'I will inspect the relevant context.',
            toolCalls: [{
              id: 'read-1',
              name: 'read_file',
              input: { file_path: path.join(cwd, 'README.md') },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        return {
          content: '',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      const result = await runAgentLoop('JE is Jordan Example, refine your search and update your summary above', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 2,
        codingIntent: {
          kind: 'read_only',
          readOnly: true,
          expectsChange: false,
          reason: 'conversational_update_language',
        },
      });

      // Stale encoding: this test used to assert a truly empty output/no
      // delivered answer for a tool-only run. A later change deliberately
      // removed the empty
      // case entirely — MEMDA_FINAL_ANSWER_TRUTH now guarantees a substantive
      // final response for every run, synthesizing a harness fallback report
      // (coding/finalization-service.js:47 buildHarnessFallbackReport) instead
      // of handing back nothing. The harness's report is itself the delivered
      // answer, and it honestly says the model gave none.
      //
      // That harness-synthesized report is no
      // longer treated as a successful, "delivered" MODEL answer. A run that
      // reaches finalization with no model text (even a tool-only read-only
      // investigation like this one) now fails deterministically
      // (stoppedEarly.reason 'no_final_answer') BEFORE any completion-audit
      // verdict, instead of being silently stamped success:true — the
      // harness may still explain what happened (assert.match below is
      // unchanged) but it may not author a "delivered" answer on the
      // model's behalf.
      assert.equal(result.success, false);
      assert.equal(result.stoppedEarly?.reason, 'no_final_answer');
      assert.notEqual(result.finalAnswerDelivered, true);
      assert.equal(result.finalAnswerAuthor, 'harness');
      assert.match(result.output, /the model did not deliver a final answer this turn/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('omits tool-turn narration from the final stream output', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-final-summary-'));
    fs.writeFileSync(path.join(cwd, 'README.md'), 'context\n');
    let calls = 0;
    const provider = {
      type: 'fake-provider',
      async chat() {
        calls += 1;
        if (calls === 1) {
          return {
            content: 'I will inspect the relevant context before answering.',
            toolCalls: [{
              id: 'read-1',
              name: 'read_file',
              input: { file_path: path.join(cwd, 'README.md') },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        return {
          content: 'Fixed / Done\n- The final summary is concise.\n\nValidation\n- Read README.md.',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      const result = await runAgentLoop('inspect and summarize', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 2,
      });

      assert.equal(result.success, true);
      assert.equal(result.finalAnswerDelivered, true);
      assert.match(result.output, /Fixed \/ Done/);
      assert.match(result.output, /final summary is concise/);
      assert.doesNotMatch(result.output, /I will inspect/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('drops superseded no-tool narration from a re-driven doom loop instead of accumulating it (regression for 21x-duplicated final answer bug)', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-doomloop-'));
    const REPEATED_TEXT = 'Let me apply the changes now.';
    const FINAL_TEXT = 'All requested changes are complete. ## Status: RESOLVED';
    let calls = 0;
    const provider = {
      type: 'fake-provider',
      async chat() {
        calls += 1;
        // First 2 turns: a text-only "I'm about to do it" response with no tool
        // calls. isIncompleteToolFreeActionPromise() matches this pattern and
        // the orchestrator re-drives the model with a "[System: ...]" nudge,
        // discarding this turn's text since it never became the final answer.
        // Only 2 repeats (not the original bug's 5) — the doom-loop breaker now
        // caps consecutive no-progress re-drives at maxNoProgressRedrives (default
        // 3), so a 3rd repeat here would trip the breaker instead of exercising the
        // redrive-and-discard path this test targets. See the dedicated breaker
        // tests below for the trip/cap behavior itself.
        if (calls <= 2) {
          return {
            content: REPEATED_TEXT,
            toolCalls: [],
            stopReason: 'end_turn',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        // 3rd turn: a distinct, genuinely final answer — lands before the cap trips.
        return {
          content: FINAL_TEXT,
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
        maxTurns: 6,
      });

      assert.equal(result.success, true);
      assert.equal(calls, 3, 'expected the doom loop to re-drive twice, then land the genuine final answer on the 3rd call');

      // The repeated re-driven narration must NOT survive into the persisted
      // final answer — only the last, accepted turn's text should.
      const repeatedOccurrences = result.output.split(REPEATED_TEXT).length - 1;
      assert.equal(repeatedOccurrences, 0, `expected 0 occurrences of superseded narration, got ${repeatedOccurrences}. output: ${result.output}`);

      const finalOccurrences = result.output.split(FINAL_TEXT).length - 1;
      assert.equal(finalOccurrences, 1, `expected the terminal answer exactly once, got ${finalOccurrences}`);

      assert.equal(result.output.trim(), FINAL_TEXT);
      assert.ok(result.output.length < REPEATED_TEXT.length * 3, 'final output should not be inflated by re-driven turns');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('doom-loop breaker stops a no-tool monologue fast instead of looping to the turn ceiling', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-breaker-'));
    const MONOLOGUE_TEXT = 'Let me apply the changes now.';
    let calls = 0;
    const provider = {
      type: 'fake-provider',
      async chat() {
        calls += 1;
        // EVERY turn is the same no-tool "about to do it" promise — the exact
        // shape that produced the real bug (170 turns / 40 tool calls). Without
        // the breaker this would run all the way to maxTurns.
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

      // Default maxNoProgressRedrives is 3: turns re-drive at streak 1 and 2,
      // then trip on the 3rd — so 3 provider calls total, never dozens and
      // never the 50-turn ceiling.
      assert.ok(calls <= 5, `expected the breaker to stop the monologue in a handful of turns, got ${calls} provider calls`);
      assert.ok(calls < 50, `expected the run to stop well short of the maxTurns ceiling, got ${calls} calls`);
      assert.equal(result.success, false);
      assert.equal(result.status, 'stopped_early');
      assert.equal(result.next, 'needs_user');
      assert.equal(result.stoppedEarly.reason, 'no_progress_redrive');
      assert.equal(result.finalAnswerDelivered, true, 'expected the model\'s last honest answer to be returned, not a thrown error');
      // Stale encoding: this used to assert the raw monologue text verbatim.
      // A later change deliberately splits the truthful banner into two halves —
      // the structured `needs_you`/`run.stopped_early` event still carries
      // reason/unfinishedTodos for UI consumers, while `output` now also
      // carries prose naming the real blocker via
      // coding/finalization-service.js:44 buildStoppedEarlyNotice, appended
      // after the model's last honest text. Assert the same contract here:
      // the model's own words are preserved, plus the truthful stop notice.
      assert.ok(result.output.startsWith(MONOLOGUE_TEXT), 'expected the model\'s last honest answer to lead the output');
      assert.match(result.output, /I stopped before finishing —/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not false-trip the doom-loop breaker on a genuinely progressing run', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-breaker-noprogress-'));
    const FINAL_TEXT = 'All done — verified the change works as expected.';
    let calls = 0;
    // 5 turns of successful tool calls (more than maxNoProgressRedrives=3), each
    // interleaved with narration text, THEN a final no-tool answer. Every tool
    // call resets noProgressRedriveStreak to 0, so the breaker must never trip
    // here even though the run is long — punishing legitimate long runs would be
    // its own regression. Each turn reads a DIFFERENT file (not the existing
    // repeated-identical-call no-progress guard's target) so this test isolates
    // the new breaker's streak-reset behavior from that unrelated guard.
    const TOOL_TURNS = 5;
    for (let i = 1; i <= TOOL_TURNS; i += 1) {
      fs.writeFileSync(path.join(cwd, `notes${i}.txt`), `hello ${i}\n`);
    }
    const provider = {
      type: 'fake-provider',
      async chat() {
        calls += 1;
        if (calls <= TOOL_TURNS) {
          return {
            content: `Reading file, turn ${calls}.`,
            toolCalls: [{ id: `call-${calls}`, name: 'read_file', input: { path: `notes${calls}.txt` } }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        return {
          content: FINAL_TEXT,
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      const result = await runAgentLoop('read the file and report what it says', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: TOOL_TURNS + 3,
      });

      assert.equal(calls, TOOL_TURNS + 1, 'expected all 5 tool turns plus the final no-tool answer, not an early breaker trip');
      assert.equal(result.success, true);
      assert.equal(result.finalAnswerDelivered, true);
      assert.equal(result.output.trim(), FINAL_TEXT);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  // Renamed from "raises maxTokens for large prompts with many file hints".
  // A later change deleted the taskFileHints-based 8192/4096 split, so a many-hints
  // prompt no longer gets a DIFFERENT budget — it gets the centralized default.
  // Keeping the old name would have left a test whose title claims to guard a
  // differential that no longer exists. The invariant worth guarding now is the
  // inverse: many file hints must NOT special-case the budget away from
  // codingMaxTokens()'s default.
  it('uses the centralized coding maxTokens default even for prompts with many file hints', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-large-task-'));
    let seenMaxTokens = null;
    const provider = {
      type: 'fake-provider',
      async chat(params) {
        seenMaxTokens = params.maxTokens;
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      const prompt = 'Inspect src/alpha.js src/beta.js lib/gamma.js docs/delta.md';
      const result = await runAgentLoop(prompt, {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 1,
      });
      assert.equal(result.success, true);
      // Stale encoding: this test used to pin the per-call `taskFileHints.length
      // >= 4 ? 8192 : 4096` heuristic that lived inline in the turn loop.
      // A later change deleted that scattered heuristic in favor of one centralized default —
      // codingMaxTokens() / DEFAULT_CODING_MAX_TOKENS in
      // coding/output-cap-policy.js:3, currently 16384 — with truncation now
      // handled explicitly via MEMDA_OUTPUT_CAP_RECOVERY retry+nudge instead of
      // guessing a bigger budget up front. Large-file-hint prompts still get a
      // generous budget; they just no longer get a DIFFERENT one from small
      // prompts.
      assert.equal(seenMaxTokens, 16384);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('passes fast local Gemma defaults through the legacy chat path', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-legacy-fast-gemma-'));
    const target = path.join(cwd, 'feature.txt');
    // Note: the tool round below reads `target` instead of writing it
    // (this used to call write_file). This test is about the fast-Gemma
    // PARAMS the provider sees on the reserved wrap-up round — it has never
    // been about verification/completion-audit behaviour. A write_file call
    // makes finalization treat this cwd (a bare mkdtemp dir with no
    // configured verify hook and no git repo) as an owned, unverifiable
    // source change, which the completion gates now correctly refuse to
    // rubber-stamp as success (see coding-finalization-service.test.js's
    // "records an honest unverified gate when no hook exists" — the SAME
    // shape, asserting failure, by design: an unverifiable file change must
    // never read as success). A read-only tool call keeps the loop's
    // round/turn-budget shape (tool round, then the reserved tool-less
    // wrap-up round this test actually inspects) identical while producing
    // no changed files, which legitimately routes finalization to its
    // no-adjudication-capability pass — see finalization-service.js's
    // `noAdjudicationCapability` door.
    fs.writeFileSync(target, 'v1\n');
    // Update: the fast-Gemma defaults (tools/builtin-middleware.js
    // ~100-107) only apply when NO tools were offered this turn
    // (ctx.toolsAvailable === false) — thinking is enabled specifically for
    // the tool-less round. Before the wrap-up reserve, maxTurns: 1 made the
    // ONLY round tool-less (the exact off-by-one this change fixes), so a
    // single-shot end_turn response landed on that round and picked up the
    // fast defaults for free. Now maxTurns: 1 correctly gives 1 full TOOL
    // round first — tools ARE available there, so the fast defaults do not
    // (and must not) apply to it. The reserved wrap-up round after it is
    // still tool-less, so the provider now makes a tool call on round 0 (to
    // stay in the loop) and gives its final answer on the reserved round 1 —
    // `captured` (last-write-wins) ends up holding that reserved round's
    // params, which is the scenario this test is actually about.
    let calls = 0;
    const provider = {
      type: 'ollama',
      async chat(params) {
        calls += 1;
        if (calls === 1) {
          return {
            content: 'working on it',
            toolCalls: [{ id: 'read-1', name: 'read_file', input: { file_path: target } }],
            stopReason: 'tool_use',
            provider: 'ollama',
            model: 'gemma4:e4b',
          };
        }
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'ollama',
          model: 'gemma4:e4b',
        };
      },
    };
    let captured = null;
    const originalChat = provider.chat.bind(provider);
    provider.chat = async (params) => {
      const response = await originalChat(params);
      captured = params;
      return response;
    };

    try {
      const result = await runAgentLoop('do the task', {
        cwd,
        provider,
        model: 'gemma4:e4b',
        maxTurns: 1,
        headless: true,
        useStreamProcessor: false,
      });
      assert.equal(result.success, true);
      assert.equal(calls, 2, 'expected the tool round plus the reserved tool-less wrap-up round');
      assert.equal(captured.thinking, true);
      assert.equal(captured.reasoningEffort, 'max');
      assert.equal(captured.options.num_ctx, 16384);
      // Stale encoding: see the comment on the "raises maxTokens for large
      // prompts" test above — a later change replaced the scattered
      // taskFileHints-based 8192/4096 split with the single centralized
      // codingMaxTokens() default (16384), so fast-Gemma runs get the same
      // budget as everything else now.
      assert.equal(captured.maxTokens, 16384);
      assert.equal(captured.keepAlive, '5m');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('recovers text-form tool calls in the legacy chat path', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-legacy-dsml-'));
    fs.writeFileSync(path.join(cwd, 'README.md'), 'hello from readme\n');
    let calls = 0;
    const provider = {
      type: 'fake-provider',
      async chat(params) {
        calls += 1;
        if (calls === 1) {
          assert.ok((params.tools || []).some((tool) => tool.name === 'read_file'));
          return {
            content: `I need the README.

<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="read_file">
<｜｜DSML｜｜parameter name="file_path" string="true">README.md</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
            toolCalls: [],
            stopReason: 'end_turn',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        assert.ok(JSON.stringify(params.messages).includes('hello from readme'));
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      const result = await runAgentLoop('read the README', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 2,
        useStreamProcessor: false,
      });
      assert.equal(result.success, true);
      assert.equal(calls, 2);
      assert.equal(result.log[0].toolCalls[0].name, 'read_file');
      assert.equal(result.log[0].content, 'I need the README.');
      assert.doesNotMatch(result.output, /I need the README/);
      assert.match(result.output, /done/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('fails fast when the selected provider cannot return tool calls', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-no-tools-'));
    let chatCalled = false;
    const provider = {
      type: 'no-tools-provider',
      capabilities: { tools: false },
      async chat() {
        chatCalled = true;
        return { content: 'text only', toolCalls: [], stopReason: 'end_turn' };
      },
    };

    try {
      const result = await runAgentLoop('edit the project', {
        cwd,
        provider,
        model: 'text-only-model',
        maxTurns: 1,
      });
      assert.equal(result.success, false);
      assert.equal(chatCalled, false);
      assert.match(result.stderr, /does not support tool calls/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not prewarm live Google Workspace credentials inside node --test', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-test-prewarm-'));
    const gwsSetup = require('../skills/_bundled/gws-workspace/setup');
    const originalPrewarm = gwsSetup.prewarmGwsTokenCache;
    let prewarmCalls = 0;
    gwsSetup.prewarmGwsTokenCache = async () => {
      prewarmCalls++;
      return { warmed: [], failed: [] };
    };
    try {
      await runAgentLoop('inspect the project', {
        cwd,
        provider: { type: 'no-tools-provider', capabilities: { tools: false } },
        model: 'text-only-model',
        maxTurns: 1,
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(prewarmCalls, 0, 'tests must not read or refresh live GWS credentials');
    } finally {
      gwsSetup.prewarmGwsTokenCache = originalPrewarm;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('falls back to claude-code runner when the default provider auth fails', async () => {
    const world = cloneWorld({ files: { 'server.js': 'module.exports = {};\n' } });
    const cwd = world.dir;
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-cli-bin-'));
    // The CLI resolver prefers the install recorded in
    // <CTM_DATA_DIR|MEMDA_DATA_DIR|~/.memda/data>/agent-cli-cache.json over PATH
    // (llm/cli-binary.js#_cachedCliPath). An EMPTY data dir is the resolver's documented
    // seam for "no cache": resolution then falls back to the PATH search, which is the
    // behaviour under test here. Without it, a focused run on a developer box resolves the
    // REAL claude from ~/.memda/data/agent-cli-cache.json and spends real tokens.
    const cliCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-cli-cache-'));
    const ranMarker = path.join(binDir, 'mock-claude-ran');
    const transcriptRecords = [];
    const transcript = {
      ensureSession() {}, appendUserMessage() {}, appendRuntimeEvent() {}, appendLaneEvent() {},
      appendPart(record) { transcriptRecords.push(record); },
    };
    const llmClient = require('../llm/client');
    const { resolveCliBinary } = require('../llm/cli-binary');
    const originalGetDefaultClient = llmClient.getDefaultClient;
    const originalPath = process.env.PATH;
    const originalCtmDataDir = process.env.CTM_DATA_DIR;
    const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY;
    const originalAnthropicAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
    try {
      process.env.CTM_DATA_DIR = cliCacheDir;
      llmClient.getDefaultClient = () => ({
        type: 'anthropic',
        async chat() {
          throw new Error('oauth_proxy_error: OAuth token not found');
        },
      });
      const mockClaude = `#!/bin/sh
if [ -n "$ANTHROPIC_API_KEY" ] || [ -n "$ANTHROPIC_AUTH_TOKEN" ]; then
  echo "leaked Anthropic env" >&2
  exit 42
fi
echo ran > "${ranMarker}"
echo "// fixed by fallback" >> "$PWD/server.js"
echo '{"result":"fallback fixed","is_error":false}'
`;
      fs.writeFileSync(path.join(binDir, 'claude'), mockClaude);
      fs.chmodSync(path.join(binDir, 'claude'), 0o755);
      process.env.PATH = `${binDir}:${originalPath}`;
      process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-stale';
      process.env.ANTHROPIC_AUTH_TOKEN = 'sk-ant-api03-unused';

      // Fail LOUDLY, before anything is spawned, when the binary resolution would reach a
      // real installed claude instead of this mock (see cliCacheDir above).
      assert.equal(
        resolveCliBinary('claude'),
        path.join(binDir, 'claude'),
        'the claude-code fallback must resolve the PATH mock, never a developer-installed claude',
      );

      const result = await runAgentLoop('Fix server.js', {
        cwd,
        maxTurns: 1,
        // No shrunk run deadline. Dropping `timeoutMs` falls back to
        // `resolveRunTimeoutMs` (coding-orchestrator.js:1368-1372): this case is
        // not headless, so the run deadline is 0 = "no deadline" (the headless
        // branch is 300000) — never shorter than the 10 s the literal carried.
        transcript,
        // CLI auto-fallback only fires for a LISTED CLI route.
        brain: {
          getDb: () => ({}),
          getModelRoutingPolicy: () => ({
            policy: { seeded_at: '2026-09-24T00:00:00.000Z' },
            routes: { effective: [{ provider_id: null, provider_type: 'claude-cli', runtime_type: 'claude-cli', enabled: true }] },
          }),
        },
      });

      assert.equal(result.success, true, result.stderr);
      assert.equal(result.fallback.runnerId, 'claude-code');
      assert.match(result.fallback.reason, /OAuth token not found/);
      assert.match(result.output, /fallback fixed/);
      assert.match(fs.readFileSync(path.join(cwd, 'server.js'), 'utf8'), /fixed by fallback/);
      // Proof of WHICH binary ran: the mock leaves this marker, a real claude does not.
      assert.ok(fs.existsSync(ranMarker), 'the PATH mock claude must be the binary that ran');
      const latestAttemptRows = new Map();
      for (const record of transcriptRecords) {
        if (!['runtime_turn', 'runtime_item', 'step_finish'].includes(record.partType)) continue;
        const id = record.partType === 'runtime_turn'
          ? record.data?.turnId
          : (record.partType === 'runtime_item' ? record.data?.itemId : record.data?.messageId);
        latestAttemptRows.set(`${record.partType}:${id}`, record);
      }
      assert.equal(
        [...latestAttemptRows.values()].some((record) => ['retrying', 'in_progress'].includes(record.data?.status)),
        false,
      );
      assert.ok([...latestAttemptRows.values()].some((record) => record.data?.outcome === 'fallback'
        || record.data?.data?.outcome === 'fallback'));
    } finally {
      llmClient.getDefaultClient = originalGetDefaultClient;
      process.env.PATH = originalPath;
      if (originalCtmDataDir == null) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = originalCtmDataDir;
      if (originalAnthropicApiKey == null) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey;
      if (originalAnthropicAuthToken == null) delete process.env.ANTHROPIC_AUTH_TOKEN;
      else process.env.ANTHROPIC_AUTH_TOKEN = originalAnthropicAuthToken;
      world.cleanup();
      fs.rmSync(binDir, { recursive: true, force: true });
      fs.rmSync(cliCacheDir, { recursive: true, force: true });
    }
  });

  it('keeps caller-owned event listeners after successful runs', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-events-'));
    const { CodingEvents } = require('../tools/coding-events');
    const events = new CodingEvents();
    let externalProgressEvents = 0;
    events.on('progress', () => { externalProgressEvents++; });

    const provider = {
      type: 'fake-provider',
      async chat() {
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      const result = await runAgentLoop('do the task', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 1,
        events,
      });
      assert.equal(result.success, true);

      const beforeManualEmit = externalProgressEvents;
      events.emit('progress', { phase: 'manual-check' });
      assert.equal(externalProgressEvents, beforeManualEmit + 1);
    } finally {
      events.clear();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('uses the coding role model when no model is given, ignoring MEMDA_MODEL', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-model-'));
    const originalModel = process.env.MEMDA_MODEL;
    const originalComplex = process.env.MEMDA_MODEL_COMPLEX;
    let seenModel = null;
    const provider = {
      type: 'anthropic',
      async chat(params) {
        seenModel = params.model;
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'anthropic',
          model: params.model,
        };
      },
    };

    // The coding model comes from the stored `coding` role row, never a silent
    // provider default -- this file runs no brain, so the role resolver is pinned to that row's answer.
    const restoreRole = pinCodingRole({ model: 'role-coding-model', providerType: 'anthropic' });
    try {
      process.env.MEMDA_MODEL = 'env-model-should-lose';
      delete process.env.MEMDA_MODEL_COMPLEX;
      const result = await runAgentLoop('do the task', {
        cwd,
        provider,
        maxTurns: 1,
      });
      assert.equal(result.success, true);
      assert.equal(seenModel, 'role-coding-model');
    } finally {
      restoreRole();
      if (originalModel == null) delete process.env.MEMDA_MODEL;
      else process.env.MEMDA_MODEL = originalModel;
      if (originalComplex == null) delete process.env.MEMDA_MODEL_COMPLEX;
      else process.env.MEMDA_MODEL_COMPLEX = originalComplex;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('uses the openai provider default model when the coding role is anthropic and no model is given', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-model-'));
    const originalModel = process.env.MEMDA_MODEL;
    const originalComplex = process.env.MEMDA_MODEL_COMPLEX;
    let seenModel = null;
    const provider = {
      type: 'openai',
      async chat(params) {
        seenModel = params.model;
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'openai',
          model: params.model,
        };
      },
    };

    const restoreRole = pinCodingRole({ model: 'role-coding-model', providerType: 'anthropic' });
    try {
      process.env.MEMDA_MODEL = 'env-model-should-lose';
      delete process.env.MEMDA_MODEL_COMPLEX;
      const result = await runAgentLoop('do the task', {
        cwd,
        provider,
        maxTurns: 1,
      });
      assert.equal(result.success, true);
      assert.equal(seenModel, require('../llm/client').getDefaultModelForProvider('openai'));
    } finally {
      restoreRole();
      if (originalModel == null) delete process.env.MEMDA_MODEL;
      else process.env.MEMDA_MODEL = originalModel;
      if (originalComplex == null) delete process.env.MEMDA_MODEL_COMPLEX;
      else process.env.MEMDA_MODEL_COMPLEX = originalComplex;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not force an edit when an investigated symbol is absent', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-noedit-'));
    let calls = 0;
    let sawNoEditNudge = false;
    const provider = {
      type: 'fake-provider',
      async chat({ messages }) {
        const last = messages[messages.length - 1];
        if (typeof last?.content === 'string' && last.content.includes('You have not made any code changes yet')) {
          sawNoEditNudge = true;
        }
        calls++;
        if (calls === 1) {
          return {
            content: 'I will search for the requested symbol.',
            toolCalls: [{
              id: 'grep-1',
              name: 'grep_files',
              input: { pattern: 'getData', directory: cwd },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        if (calls === 2) {
          return {
            content: 'No matches; I will inspect the file directly.',
            toolCalls: [{
              id: 'read-1',
              name: 'read_file',
              input: { file_path: path.join(cwd, 'app.js') },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        if (calls === 3) {
          return {
            content: 'I will confirm the tree is otherwise healthy.',
            toolCalls: [{
              id: 'shell-1',
              name: 'run_shell',
              input: { command: 'node app.js', cwd },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        return {
          content: 'No getData function exists in this project, so there is nothing to rename and no code changes are needed.',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      fs.writeFileSync(path.join(cwd, 'app.js'), "console.log('ok');\n");
      const result = await runAgentLoop('Rename getData to fetchRecords', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 6,
      });

      assert.equal(result.success, true);
      assert.equal(sawNoEditNudge, false);
      assert.match(result.output, /nothing to rename/i);
      assert.equal(fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'), "console.log('ok');\n");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('applies relative apply_patch hunks inside the coding cwd', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-patch-'));
    let calls = 0;
    const provider = {
      type: 'fake-provider',
      async chat() {
        calls++;
        if (calls === 1) {
          return {
            content: 'I will patch the file.',
            toolCalls: [{
              id: 'patch-1',
              name: 'apply_patch',
              input: {
                patch_text: [
                  '*** Begin Patch',
                  '*** Update File: app.js',
                  '@@',
                  '-module.exports = "old";',
                  '+module.exports = "new";',
                  '*** End Patch',
                ].join('\n'),
              },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        if (calls === 2) {
          return {
            content: 'I will verify the file.',
            toolCalls: [{
              id: 'verify-1',
              name: 'run_shell',
              input: {
                command: 'node --test app.js',
              },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      fs.writeFileSync(path.join(cwd, 'app.js'), 'module.exports = "old";\n');
      const result = await runAgentLoop('Patch app.js', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 3,
        verifyHooks: ['node --test app.js'],
      });

      assert.equal(result.success, true, result.stderr);
      assert.equal(fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'), 'module.exports = "new";\n');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('refreshes stale-edit tracking after post-edit formatting', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-format-refresh-'));
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-loop-format-bin-'));
    const oldPath = process.env.PATH;
    let calls = 0;
    const provider = {
      type: 'fake-provider',
      async chat() {
        calls++;
        if (calls === 1) {
          return {
            content: 'I will inspect the file.',
            toolCalls: [{
              id: 'read-1',
              name: 'read_file',
              input: { file_path: 'app.js' },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        if (calls === 2) {
          return {
            content: 'I will edit the assignment.',
            toolCalls: [{
              id: 'edit-1',
              name: 'edit_file',
              input: {
                file_path: 'app.js',
                old_string: 'const value = "old";',
                new_string: 'const value="new";',
              },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        if (calls === 3) {
          return {
            content: 'I will edit the export.',
            toolCalls: [{
              id: 'edit-2',
              name: 'edit_file',
              input: {
                file_path: 'app.js',
                old_string: 'module.exports = value;',
                new_string: 'module.exports = value + "!";',
              },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        if (calls === 4) {
          return {
            content: 'I will verify the formatted file.',
            toolCalls: [{
              id: 'verify-1',
              name: 'run_shell',
              input: { command: 'node --check app.js', cwd },
            }],
            stopReason: 'tool_use',
            provider: 'fake-provider',
            model: 'fake-model',
          };
        }
        return {
          content: 'done',
          toolCalls: [],
          stopReason: 'end_turn',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      },
    };

    try {
      fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
        name: 'format-refresh-fixture',
        devDependencies: { prettier: '3.0.0' },
      }) + '\n');
      fs.writeFileSync(path.join(cwd, 'app.js'), 'const value = "old";\nmodule.exports = value;\n');
      const prettierBin = path.join(binDir, 'prettier');
      fs.writeFileSync(prettierBin, [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const file = process.argv[process.argv.length - 1];',
        'const text = fs.readFileSync(file, "utf8");',
        'fs.writeFileSync(file, text.replace(\'const value="new";\', \'const value = "new";\'));',
      ].join('\n'));
      fs.chmodSync(prettierBin, 0o755);
      process.env.PATH = `${binDir}${path.delimiter}${oldPath}`;

      const result = await runAgentLoop('Edit app.js twice', {
        cwd,
        provider,
        model: 'fake-model',
        maxTurns: 5,
        useStreamProcessor: false,
        verifyHooks: ['node --check app.js'],
      });

      assert.equal(result.success, true, result.stderr);
      assert.equal(
        fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'),
        'const value = "new";\nmodule.exports = value + "!";\n',
      );
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });
});
