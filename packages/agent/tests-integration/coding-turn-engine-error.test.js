'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const previousSessionsDir = process.env.MEMDA_SESSIONS_DIR;
const previousEmbeddedBrainOverride = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-coding-turn-timeout-sessions-'));
process.env.MEMDA_SESSIONS_DIR = sessionDir;
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';

const { runAgentLoop } = require('../coding-orchestrator');

test('runAgentLoop converts repeated engine step timeouts into a recoverable needs-user result', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-coding-turn-timeout-cwd-'));
  fs.writeFileSync(path.join(cwd, 'README.md'), 'timeout test\n');
  // The first two calls are the engine steps this test exercises (each must
  // hang until the engine's own per-step timeout aborts it, producing the two
  // consecutive MEMDA_TURN_TIMEOUTs that trip the step ceiling). Any call
  // beyond that is the post-loop wrap-up turn finalizeLegacyExchangePhase
  // fires when the loop stopped with time left on the (now generous) overall
  // deadline and no final answer yet — that path isn't what this test is
  // about, so answer it immediately instead of hanging it out to its own
  // (real) AbortSignal.timeout, which would make the test take as long as
  // that budget for no reason.
  let callCount = 0;
  const provider = {
    type: 'timeout-provider',
    async chat({ signal }) {
      callCount += 1;
      if (callCount <= 2) {
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
        });
      }
      return { content: 'wrap-up done', toolCalls: [], stopReason: 'end_turn', provider: 'timeout-provider', model: 'timeout-model' };
    },
  };

  try {
    const result = await runAgentLoop('wait for a provider response', {
      cwd,
      provider,
      model: 'timeout-model',
      maxTurns: 1,
      headless: true,
      // The overall run deadline (timeoutMs) and the per-step timeout
      // (perTurnTimeoutMs) are two independent product timers racing each
      // other; this test exists to exercise the step-ceiling path
      // specifically (two step timeouts in a row), not the overall-deadline
      // path. perTurnTimeoutMs=10 makes the step ceiling trip almost
      // instantly once the loop starts, so timeoutMs is set generously large
      // here (an existing option of runAgentLoop, not a product default) so
      // host-load variance in pre-loop setup can never make the overall
      // deadline win that race instead.
      timeoutMs: 300_000,
      // One-sided: the stub provider above never resolves on its own —
      // calls 1 and 2 settle only on their own abort signal — so the per-step
      // timer is the only event that can end a step. The literal is required:
      // omitting it passes `perTurnTimeoutMs: 0` (coding/loop/execute-run-loop.js:384),
      // i.e. no per-turn limit at all, and the step-ceiling path would never run.
      /* timing-keep: one-sided — the stub provider never settles except from its own abort, so only the 10 ms per-step production timer can end a step */
      perTurnTimeoutMs: 10,
      // Without a stub, runAgentLoop uses the real git-based SnapshotService,
      // which spawns real `git` processes per step boundary — the same
      // "no-cost snapshot stub" fix already applied to
      // coding-turn-continue.test.js for the identical reason (real side-git
      // calls made this test slow AND, under host load, themselves
      // load-dependent). This test only cares about the step-ceiling/deadline
      // race, not snapshot capture, so stub it out.
      snapshotService: {
        async captureStepStart() { return null; },
        async captureStepFinish() { return null; },
      },
      codingIntent: { kind: 'read_only', readOnly: true, expectsChange: false, reason: 'test' },
    });

    assert.equal(result.success, false);
    assert.equal(result.exitCode, 2);
    assert.equal(result.status, 'stopped_early');
    assert.equal(result.next, 'needs_user');
    assert.equal(result.stoppedEarly?.reason, 'step_ceiling');
  } finally {
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch {}
    if (previousSessionsDir === undefined) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = previousSessionsDir;
    if (previousEmbeddedBrainOverride === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousEmbeddedBrainOverride;
  }
});
