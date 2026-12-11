'use strict';

// Merged coding-finalization-provenance.test.js
// (Provenance primitive) + coding-verified-finalization.test.js
// (verification-classification regression) into one finalization file with
// one shared dataDir/tmpCwd fixture. Every assertion below is unchanged from
// the two source files.

// ── Provenance primitive ──
//
// The defect: coding-orchestrator.js used to return `completionAudit:
// lastCompletionAudit` — the IN-LOOP audit, which is only ever refreshed by
// `auditFinalEditedAnswer`'s tool-free-turn seam (coding-orchestrator.js
// ~5280) and therefore stays stale/null on any run whose LAST turn made tool
// calls, even though finalization computes a fresh, real audit
// (`freshCompletionAudit`, ~5615) and grades the run on THAT. The offending
// requirement was unrecoverable from the returned artifact.
//
// Separately, when the harness itself synthesizes the final answer (the
// buildHarnessFallbackReport fallback, ~5802, firing when no model text
// exists at finalization time), the result carried no field distinguishing
// harness prose from model prose — coding/coding-run-controller.js:151 could
// not tell them apart.
//
// This file exercises the real `runAgentLoop`/`runAgentLoopInternal` code
// path (no mocking of coding-orchestrator internals) with fake providers, the
// same pattern used by tests/coding-completion-audit.test.js and
// tests/coding-finalization-integration.test.js.
//
// ── Verified-finalization regression ──
//
// Coding turns repeatedly "finished without an answer" (reply ends
// mid-thought: "...Let me check package.json for the lint/build command.").
// Two compounding root causes:
//
// 1. VERIFICATION_COMMAND_RE matched the bare word "test", so the
//    shell-builtin existence probe `test -d node_modules && echo ...`
//    classified as a SUCCESSFUL verification command (exit 0) — even though
//    its output was "no deps", i.e. verification was impossible.
// 2. The stream loop's early exit `if (turn.verified && streamHadEdit)
//    break;` ended the run IMMEDIATELY after that tool result — the model
//    never saw the output and never produced a final answer; the persisted
//    reply was the accumulated narration ending on a promise.
//
// Fix 1: the regex only matches real runner invocations (npm test, npx jest,
// vue-cli-service lint, node --check, pytest, tsc, ...), not incidental
// "test/build/lint" words in probe commands or file paths.
// Fix 2: instead of breaking silently, the loop runs ONE no-tools round
// asking for the final completion report, then stops.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-finalization-data-'));
const previousMemdaDataDir = process.env.MEMDA_DATA_DIR;
// CLAUDE.md test-hygiene rule: never set process.env at module top level -- set
// in before(), restore in after(). brain.js captures MEMDA_DATA_DIR at
// require() time and coding-orchestrator transitively loads it, so the env write
// and the module requires happen inside before() (bound to these lets).
let orchestrator;
let isVerificationToolCall;
let hasVerificationEvidence;
test.before(() => {
  process.env.MEMDA_DATA_DIR = dataDir;
  orchestrator = require('../coding-orchestrator');
  ({ isVerificationToolCall, hasVerificationEvidence } = require('../coding/acceptance-contract'));
});
// The real one-shot journal writer (lib/coding-journal-writer-child-client.js
// forks workers/coding-journal-writer-child.js over IPC) keeps this test
// process alive after its last TAP record, through one active, referenced
// ChildProcess handle. The orchestrator's journalDispatcher seam replaces the fork; every
// runAgentLoop call in this file goes through this wrapper (same stub as
// tests-integration/coding-step-retry-resilience.test.js).
function noJournalFork() {
  return { dispatchEntry: async () => null, dispatchSegment: async () => null };
}
const runAgentLoop = (prompt, opts = {}) => orchestrator.runAgentLoop(prompt, { journalDispatcher: noJournalFork(), ...opts });

function tmpCwd(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ─────────────────────────── Provenance tests ──────────────────────────

// EVERY turn makes a tool call (never a tool-free hand-back), so the in-loop
// `auditFinalEditedAnswer` seam (only reachable on a zero-tool-call turn)
// never runs and `lastCompletionAudit` stays null for the whole run —
// finalization still computes and grades on a fresh audit. This is the exact
// "last turn made tool calls" defect shape. The edit touches a file
// unrelated to the stated requirement, so the requirement is never proven
// (audit.ok === false).
function toolOnlyBlockingRunProvider(target) {
  let calls = 0;
  return {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'edit-1', name: 'write_file', input: { file_path: target, content: 'partial\n' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      // Still a tool call, still no text — no narration hand-back ever
      // happens, so the in-loop audit seam is never reached.
      yield { type: 'tool_call', data: { id: `noop-${calls}`, name: 'run_shell', input: { command: `node -e "1" -- ${target}` } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
    },
  };
}

test('completionAudit is the deciding finalization audit, not the stale in-loop one', async () => {
  const cwd = tmpCwd('memda-provenance-audit-');
  const target = path.join(cwd, 'feature.txt');
  try {
    const result = await runAgentLoop('Implement feature X and confirm it works.', {
      cwd,
      provider: toolOnlyBlockingRunProvider(target),
      model: 'fake',
      maxTurns: 2,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
    });

    // The former (stale) value is preserved verbatim under its own
    // field. Every turn made tool calls, so the in-loop seam never ran.
    assert.equal(result.completionAuditInLoop, null, 'the in-loop audit never ran in this scenario');

    // `completionAudit` is now the audit finalization actually graded
    // on — non-null, and it must be the FAILING verdict (the requirement was
    // never proven), matching what blocked the run.
    assert.ok(result.completionAudit, 'completionAudit must be recoverable from the result even though the last turn made tool calls');
    assert.equal(result.completionAudit.ok, false);
    assert.ok(Array.isArray(result.completionAudit.unproven) && result.completionAudit.unproven.length > 0);

    // Cross-check: the gate's evidence carries the same failing verdict
    // `result.completionAudit` reports (this non-git, no-verify-hook cwd has
    // no adjudication capability, so finalization-service marks the gate
    // itself notApplicable rather than a hard blocker — that policy is
    // finalization-service's, not this file's concern; what this test must prove is
    // that `result.completionAudit` reflects the SAME audit finalization saw,
    // not a stale/null in-loop one).
    const gate = result.finalization?.gates?.find((g) => g.name === 'completion_audit');
    assert.ok(gate, 'completion_audit gate must be present');
    assert.equal(gate.evidence?.ok, result.completionAudit.ok);
    assert.equal(gate.evidence?.unproven?.length, result.completionAudit.unproven.length);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('harness-authored fallback answer is marked with author + reason', async () => {
  const cwd = tmpCwd('memda-provenance-harness-');
  fs.writeFileSync(path.join(cwd, 'README.md'), 'context\n');
  try {
    let calls = 0;
    const provider = {
      type: 'fake',
      capabilities: { tools: true },
      // Read-only tool calls on every turn — no edits at all (so the
      // finalization verification gate has zero reviewable files and never
      // appends its own "_Not verified_" notice ahead of the empty-output
      // check) and no turn ever produces text, so `buildHarnessFallbackReport`
      // (~5802) is the only thing that can put text in `output`.
      async *chatStream() {
        calls += 1;
        yield { type: 'tool_call', data: { id: `read-${calls}`, name: 'read_file', input: { file_path: path.join(cwd, 'README.md') } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
      },
    };
    const result = await runAgentLoop('Summarize README.md.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 2,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
      codingIntent: { kind: 'read_only', readOnly: true, expectsChange: false, reason: 'test' },
    });

    // No turn ever produced text (tool calls only, every turn), and no files
    // changed — the ~5802 buildHarnessFallbackReport fallback must have
    // synthesized the answer.
    assert.equal(result.changedFiles.length, 0);
    // The harness fallback report no longer flags itself
    // as a "delivered" final answer — `finalAnswerAuthor === 'harness'`
    // below is now the sole, correct signal that the text was
    // harness-synthesized, not model-authored. The user still sees the
    // report (assert.match below is unchanged).
    assert.notEqual(result.finalAnswerDelivered, true);
    assert.match(result.output, /Memda summary/);
    assert.equal(result.finalAnswerAuthor, 'harness');
    assert.equal(typeof result.finalAnswerHarnessReason, 'string');
    assert.ok(result.finalAnswerHarnessReason.length > 0);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('finalAnswerAuthor is a valid provenance value on the normal model-answer path', async () => {
  const cwd = tmpCwd('memda-provenance-model-');
  try {
    const provider = {
      type: 'fake',
      capabilities: { tools: true },
      async *chatStream() {
        yield { type: 'text_delta', data: { text: 'The refined answer is ready.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    };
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
    assert.equal(result.finalAnswerHarnessReason, null);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('finalAnswerAuthor stays a valid provenance value on the error path', async () => {
  const cwd = tmpCwd('memda-provenance-error-');
  const target = path.join(cwd, 'partial.js');
  try {
    let calls = 0;
    const provider = {
      type: 'fake-error',
      capabilities: { tools: true },
      async *chatStream() {
        calls += 1;
        if (calls === 1) {
          yield { type: 'tool_call', data: { id: 'write-before-error', name: 'write_file', input: { file_path: target, content: 'module.exports = false;\n' } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
          return;
        }
        throw new Error('provider exploded after the edit');
      },
    };
    const result = await runAgentLoop('Edit partial.js, then verify it.', {
      cwd,
      provider,
      model: 'fake-error',
      maxTurns: 2,
      headless: true,
      headlessPolicy: 'allow',
      permissionTimeoutMs: 0,
      persistTranscript: false,
    });
    assert.equal(result.status, 'error');
    assert.ok(['model', 'harness', 'none'].includes(result.finalAnswerAuthor), `unexpected finalAnswerAuthor: ${result.finalAnswerAuthor}`);
    // completionAudit/completionAuditInLoop must at least be present as keys
    // (possibly null) — never dropped from the result shape.
    assert.ok('completionAudit' in result);
    assert.ok('completionAuditInLoop' in result);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('pre-existing result fields are unchanged in shape alongside the new provenance fields', async () => {
  const cwd = tmpCwd('memda-provenance-shape-');
  try {
    const provider = {
      type: 'fake',
      capabilities: { tools: true },
      async *chatStream() {
        yield { type: 'text_delta', data: { text: 'Done.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    };
    const result = await runAgentLoop('Answer directly.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 1,
      headless: true,
      persistTranscript: false,
    });
    assert.equal(typeof result.success, 'boolean');
    assert.equal(typeof result.finalAnswerDelivered, 'boolean');
    assert.equal(typeof result.output, 'string');
    assert.ok(result.stoppedEarly === null || typeof result.stoppedEarly === 'object');
    assert.equal(typeof result.sessionId, 'string');
    assert.equal(typeof result.exitCode, 'number');
    assert.ok(Array.isArray(result.log));
    assert.ok(Array.isArray(result.changedFiles));
    // New fields present alongside the old ones.
    assert.ok('completionAudit' in result);
    assert.ok('completionAuditInLoop' in result);
    assert.ok(['model', 'harness', 'none'].includes(result.finalAnswerAuthor));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ───────────────────── verified-finalization regression tests ──────────────

test('shell-builtin `test -d` probe is NOT a verification command (the shell-probe killer)', () => {
  assert.equal(isVerificationToolCall({
    name: 'run_shell',
    input: { command: 'test -d node_modules && echo "deps present" || echo "no deps"' },
  }), false);
});

test('incidental test/build words in paths are NOT verification commands', () => {
  assert.equal(isVerificationToolCall({ name: 'run_shell', input: { command: 'cat src/test-utils.js' } }), false);
  assert.equal(isVerificationToolCall({ name: 'run_shell', input: { command: 'ls build' } }), false);
});

test('real runner invocations still count as verification', () => {
  for (const command of [
    'npm test',
    'npm run build',
    'pnpm run lint',
    'yarn test',
    'npx vue-cli-service lint src/App.vue',
    'node --check src/app.js',
    'node --test',
    'pytest -q',
    'tsc --noEmit',
    'cargo test',
    'go test ./...',
    'make test',
    'git diff --check',
    'curl -sf http://localhost:3000/health',
  ]) {
    assert.equal(isVerificationToolCall({ name: 'run_shell', input: { command } }), true, command);
  }
});

test('verification tools by name still count', () => {
  assert.equal(isVerificationToolCall({ name: 'browser_smoke_test' }), true);
  assert.equal(isVerificationToolCall({ name: 'check_url' }), true);
  assert.equal(isVerificationToolCall({ name: 'browser_screenshot' }), true);
});

test('a successful `test -d` probe is NOT verification evidence after edits', () => {
  assert.equal(hasVerificationEvidence([
    { name: 'edit_file', inputHash: '{"file_path":"a.vue"}', result: { edited: true } },
    { name: 'run_shell', inputHash: '{"command":"test -d node_modules && echo ok || echo no"}', result: { stdout: 'no\n' } },
  ]), false);
});

test('same-target and same-content external read-back counts as verification evidence', () => {
  const action = {
    id: 'slack-1', payloadHash: 'slack-hash', toolName: 'slack_send_message',
    domain: 'slack', operation: 'send_message', target: { channel: '#ops' },
    payload: { message: 'deploy complete' },
  };
  assert.equal(hasVerificationEvidence([
    {
      name: 'external_action_gateway',
      result: { external_action_gateway: true, blocked: true, staged_action: action },
    },
    {
      name: 'slack_read_channel',
      input: { channel_name: '#ops' },
      result: { messages: [{ text: 'deploy complete' }] },
    },
  ]), true);
});

test('external read-back from the wrong channel is not verification evidence', () => {
  const action = {
    id: 'slack-1', payloadHash: 'slack-hash', toolName: 'slack_send_message',
    domain: 'slack', operation: 'send_message', target: { channel: '#ops' },
    payload: { message: 'deploy complete' },
  };
  assert.equal(hasVerificationEvidence([
    {
      name: 'external_action_gateway',
      result: { external_action_gateway: true, blocked: true, staged_action: action },
    },
    {
      name: 'slack_read_channel',
      input: { channel_name: '#general' },
      result: { messages: [{ text: 'deploy complete' }] },
    },
  ]), false);
});

test('stream loop asks for a completion report after verified edits instead of ending silently', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-verified-final-'));
  const oldDataDir = process.env.MEMDA_DATA_DIR;
  process.env.MEMDA_DATA_DIR = path.join(cwd, '.memda-data');
  const targetFile = path.join(cwd, 'a.js');
  const calls = [];
  const scripts = [
    // Round 1: the edit.
    [
      { type: 'text_delta', data: { text: 'Applying the fix now. ' } },
      { type: 'tool_call', data: { id: 't1', name: 'write_file', input: { file_path: targetFile, content: 'console.log(1)\n' } } },
      { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
    ],
    // Round 2: genuine, successful verification (node --check exits 0).
    [
      { type: 'text_delta', data: { text: 'Now verifying the change. ' } },
      { type: 'tool_call', data: { id: 't2', name: 'run_shell', input: { command: `node --check ${targetFile}` } } },
      { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
    ],
    // Round 3: the completion report — before the fix the loop broke after
    // round 2 (verified && hadEdit) and this round never happened.
    [
      { type: 'text_delta', data: { text: 'Done: a.js updated and node --check passes.' } },
      { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } },
    ],
  ];
  const provider = {
    type: 'fake',
    chatStream(opts) {
      calls.push((opts.messages || []).map((m) => ({
        role: m.role,
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      })));
      const script = scripts[Math.min(calls.length - 1, scripts.length - 1)];
      return (async function* () { for (const evt of script) yield evt; })();
    },
  };
  try {
    // interactive: true = a human reads the reply — that is
    // the mode that must get the report round. permissionTimeoutMs 0 +
    // headlessPolicy 'allow' keep tool permissions non-blocking in the test.
    const result = await runAgentLoop('Fix a.js and verify it.', {
      cwd,
      provider,
      model: 'fake-1',
      mode: 'build',
      maxTurns: 6,
      interactive: true,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
    });
    assert.equal(calls.length, 3, `loop must run a completion-report round after verification (got ${calls.length} provider calls)`);
    const lastMessages = calls[2];
    const reportRequest = lastMessages[lastMessages.length - 1];
    assert.equal(reportRequest.role, 'user');
    assert.match(reportRequest.content, /completion report/i);
    assert.match(result.output, /Done: a\.js updated and node --check passes\./);
    // This fixture's ad-hoc `node --check` tool call is not the
    // project's configured verifier, so finalizeRun's own gate lands on
    // "no safe verifier found" — before the fix that was misclassified as a
    // failure (pass:false), which is what previously forced success:false
    // here. That was piggybacking on the defect, not evidence of a
    // real GoalController-authority distinction: post-fix, "no verifier
    // located" is delivered_unverified/pass:true, so success is true.
    assert.equal(result.success, true);
  } finally {
    process.env.MEMDA_DATA_DIR = oldDataDir;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test.after(() => {
  if (previousMemdaDataDir == null) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = previousMemdaDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});
