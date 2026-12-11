'use strict';

const test = require('node:test');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { cloneWorld } = require('../tests/helpers/coding-world');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');
const { checkLocalAssetReferences, checkInlineEventHandlers } = require('../coding/frontend-verification');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-finalization-integration-'));

// CLAUDE.md test-hygiene rule: never set process.env at module top level -- set
// in before(), restore in after(). brain.js captures MEMDA_DATA_DIR at
// require() time and coding-orchestrator transitively loads it, so the env
// writes (including the temp sessions dir) and the module requires below happen
// inside before() (bound to these module-scope lets).
let runAgentLoop;
let complete;
let closeRuntimeWorkerPool;
let disconnectMcpServers;
let sessionsDir;
const originalMemdaDataDir = process.env.MEMDA_DATA_DIR;

// `maxTurns` is a soft budget for interactive
// runs: at the cap edge, a run that is still making progress (recent
// successful tool call, no doom-loop) silently extends `turns` instead of
// respecting the caller's explicit cap. This file relies on `maxTurns: 2`
// being a HARD bound so the mock provider's second (tool-free) turn lands on
// finalization deterministically — with auto-extend on, the fake providers
// below (which always answer tool-free after their first call) get
// re-driven by the completion-audit nudge instead, and the run stops with
// `no_progress_redrive` once that redrive cap trips, never reaching
// verification/review. Disable the extension for this file only; it is
// read fresh from process.env on every runAgentLoop() call, and the
// production kill-switch exists for exactly this "I need a real cap" case.
const originalCodingTurnContinue = process.env.MEMDA_CODING_TURN_CONTINUE;
test.before(() => {
  process.env.MEMDA_DATA_DIR = dataDir;
  sessionsDir = useTempMemdaSessionsDir();
  ({ runAgentLoop, complete } = require('../coding-orchestrator'));
  ({ closeRuntimeWorkerPool } = require('../lib/runtime-worker-pool'));
  ({ disconnectAll: disconnectMcpServers } = require('../skills/mcp-client'));
  process.env.MEMDA_CODING_TURN_CONTINUE = '0';
});
test.after(() => {
  if (originalMemdaDataDir == null) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = originalMemdaDataDir;
  if (originalCodingTurnContinue === undefined) delete process.env.MEMDA_CODING_TURN_CONTINUE;
  else process.env.MEMDA_CODING_TURN_CONTINUE = originalCodingTurnContinue;
  sessionsDir?.cleanup();
});

function noSnapshotCost() {
  return {
    async captureStepStart() { return { boundaryId: 'test-boundary' }; },
    async captureToolInput() { return null; },
    async captureStepFinish() { return { boundaryId: 'test-boundary', turnDiff: null }; },
  };
}

test('interactive edit run with a failing verification hook stops visibly and cannot commit', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-failing-finalization-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const target = path.join(cwd, 'broken.js');
  let calls = 0;
  const progress = [];
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'write-1', name: 'write_file', input: {
          file_path: target, content: 'module.exports = false;\n',
        } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Implemented the requested change.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };

  const result = await runAgentLoop('Create broken.js and verify it.', {
    cwd,
    provider,
    model: 'fake',
    interactive: true,
    maxTurns: 2,
    reviewThread: false,
    verifyHooks: ['node -e "console.error(\'expected true but received false\'); process.exit(7)"'],
    permissionTimeoutMs: 0,
    headlessPolicy: 'allow',
    persistTranscript: false,
    snapshotService: noSnapshotCost(),
    onProgress: (event) => progress.push(event),
  });

  assert.equal(result.success, false);
  assert.equal(result.status, 'stopped_early');
  assert.equal(result.next, 'needs_user');
  assert.equal(result.stoppedEarly.reason, 'verification_failed');
  assert.equal(result.exitCode, 2);
  assert.equal(result.finalization.commit, null);
  assert.equal(result.finalization.verification.pass, false);
  assert.equal(result.finalization.verification.evidence.checks[0].exitCode, 7);
  assert.match(result.finalization.verification.evidence.checks[0].outputDigest, /^[0-9a-f]{64}$/);
  // The "Stopped early — needs you" banner used to be appended into `output`.
  // A later change split that single string into its two truthful halves: the STRUCTURED banner
  // is now carried by the needs_you progress event / run.stopped_early runtime
  // event, and `output` carries self-explaining prose that names the actual
  // blocker (coding/finalization-service.js:44) instead of a bare status label.
  // Same contract — the run must tell the user it stopped early AND why — so
  // assert it at both of its current homes rather than at the retired one.
  assert.match(result.output, /I stopped before finishing/i);
  assert.match(result.output, /verification/i);
  assert.ok(progress.some((event) => event.phase === 'needs_you' && /Stopped early — needs you/.test(event.message || '')));
  assert.ok(progress.some((event) => event.type === 'verification.completed' && event.detail.pass === false));
  assert.ok(progress.some((event) => event.type === 'run.stopped_early' && event.detail.reason === 'verification_failed'));
});

test('scratch-only analysis artifacts do not require verification', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-scratch-only-finalization-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let calls = 0;
  const progress = [];
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'create-scratch-summary', name: 'run_shell', input: {
          command: 'mkdir -p .memda-tmp && touch .memda-tmp/r_summary.txt',
        } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Analysis complete; no document changes were requested.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };

  const result = await runAgentLoop('Analyze the workspace; no document changes were requested.', {
    cwd,
    provider,
    model: 'fake',
    interactive: true,
    maxTurns: 2,
    reviewThread: false,
    permissionTimeoutMs: 0,
    headlessPolicy: 'allow',
    persistTranscript: false,
    snapshotService: noSnapshotCost(),
    onProgress: (event) => progress.push(event),
  });

  assert.equal(result.success, true, JSON.stringify({
    status: result.status,
    stoppedEarly: result.stoppedEarly,
    changedFiles: result.changedFiles,
    verification: result.finalization?.verification,
  }));
  assert.notEqual(result.status, 'stopped_early');
  assert.equal(result.output, 'Analysis complete; no document changes were requested.');
  assert.equal(result.finalization.verification.notApplicable, true);
  assert.deepEqual(result.artifacts.deliverableFiles, []);
  assert.deepEqual(result.artifacts.scratchFiles, ['.memda-tmp/r_summary.txt']);
  assert.equal(progress.some((event) => event.type === 'verification.completed'), false);
  const classificationEvents = progress.filter((event) => event.type === 'artifact.classification.completed');
  assert.equal(classificationEvents.length, 1);
  const { runtimeEventId, ...classificationDetail } = classificationEvents[0].detail;
  assert.ok(runtimeEventId);
  assert.deepEqual(classificationDetail, {
    version: 1,
    observed: 1,
    deliverable: 0,
    scratch: 1,
    unknown: 0,
    unresolved: 0,
    conflicts: 0,
    shadow: false,
  });
  assert.doesNotMatch(JSON.stringify(classificationEvents[0]), /r_summary\.txt|memda-scratch-only-finalization/);
});

test('legacy runAgentLoop delivers a host-checked plan without pre-attested checks', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-legacy-checked-plan-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const target = path.join(cwd, 'rollout-plan.md');
  let calls = 0;
  const provider = {
    type: 'fake', capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'write-plan', name: 'write_file', input: {
          file_path: target, content: '# Rollout plan\n\n## Rollback\nRevert.\n\n## Owner\nPlatform.\n',
        } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Created rollout-plan.md with Rollback and Owner sections.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };
  const result = await runAgentLoop('Create rollout-plan.md with Rollback and Owner sections.', {
    cwd, provider, model: 'fake', interactive: true, maxTurns: 2, reviewThread: false,
    permissionTimeoutMs: 0, headlessPolicy: 'allow', persistTranscript: false, snapshotService: noSnapshotCost(),
  });
  assert.equal(result.success, true, JSON.stringify(result.stoppedEarly || result.finalization?.verification));
  assert.equal(result.finalization.verification.outcome, 'delivered_unverified');
  assert.equal(result.finalization.verification.reason, 'not_required');
  assert.equal(result.finalization.verification.evidence.reason, 'not_required');
});

test('artifact provenance rollback restores legacy scratch ownership routing', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-scratch-rollback-finalization-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const originalArtifactProvenance = process.env.MEMDA_ARTIFACT_PROVENANCE_V1;
  process.env.MEMDA_ARTIFACT_PROVENANCE_V1 = '0';
  t.after(() => {
    if (originalArtifactProvenance === undefined) delete process.env.MEMDA_ARTIFACT_PROVENANCE_V1;
    else process.env.MEMDA_ARTIFACT_PROVENANCE_V1 = originalArtifactProvenance;
  });
  let calls = 0;
  const progress = [];
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'create-shadow-scratch', name: 'run_shell', input: {
          command: 'mkdir -p .memda-tmp && touch .memda-tmp/r_summary.txt',
        } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Analysis complete.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };

  const result = await runAgentLoop('Analyze the workspace; no document changes were requested.', {
    cwd,
    provider,
    model: 'fake',
    interactive: true,
    maxTurns: 2,
    reviewThread: false,
    verifyHooks: ['node -e "process.exit(7)"'],
    permissionTimeoutMs: 0,
    headlessPolicy: 'allow',
    persistTranscript: false,
    snapshotService: noSnapshotCost(),
    onProgress: (event) => progress.push(event),
  });

  assert.equal(result.status, 'stopped_early');
  assert.equal(result.stoppedEarly.reason, 'verification_failed');
  assert.deepEqual(result.artifacts.scratchFiles, ['.memda-tmp/r_summary.txt']);
  const classificationEvents = progress.filter((event) => event.type === 'artifact.classification.completed');
  assert.equal(classificationEvents.length, 1);
  assert.equal(classificationEvents[0].detail.shadow, true);
  assert.doesNotMatch(JSON.stringify(classificationEvents[0]), /r_summary\.txt|memda-scratch-rollback-finalization/);
});

test('requested scratch-root artifact in Git remains deliverable and verification-strict', async (t) => {
  const world = cloneWorld({ files: { 'README.md': '# fixture\n' } });
  const cwd = world.dir;
  t.after(world.cleanup);
  let calls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'create-requested-scratch', name: 'run_shell', input: {
          command: 'mkdir -p .memda-tmp && touch .memda-tmp/final.html',
        } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Created the requested file.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };

  const result = await runAgentLoop('Create `.memda-tmp/final.html` and verify it.', {
    cwd,
    provider,
    model: 'fake',
    interactive: true,
    maxTurns: 2,
    reviewThread: false,
    verifyHooks: ['node -e "process.exit(7)"'],
    permissionTimeoutMs: 0,
    headlessPolicy: 'allow',
    persistTranscript: false,
    snapshotService: noSnapshotCost(),
  });

  assert.deepEqual(result.artifacts.deliverableFiles, ['.memda-tmp/final.html']);
  assert.equal(result.status, 'stopped_early');
  assert.equal(result.stoppedEarly.reason, 'verification_failed');
  assert.equal(result.finalization.verification.evidence.checks[0].exitCode, 7);
});

for (const requestedArtifact of ['.memda-tmp/final', '.memda-tmp/my report.html']) {
  test(`requested concrete scratch artifact ${JSON.stringify(requestedArtifact)} remains verification-strict`, async (t) => {
    const world = cloneWorld({ files: { 'README.md': '# fixture\n' } });
    const cwd = world.dir;
    t.after(world.cleanup);
    let calls = 0;
    const provider = {
      type: 'fake',
      capabilities: { tools: true },
      async *chatStream() {
        calls += 1;
        if (calls === 1) {
          yield { type: 'tool_call', data: { id: 'create-concrete-scratch', name: 'run_shell', input: {
            command: `mkdir -p .memda-tmp && touch ${JSON.stringify(requestedArtifact)}`,
          } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
          return;
        }
        yield { type: 'text_delta', data: { text: 'Created the requested file.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    };

    const result = await runAgentLoop(`Create \`${requestedArtifact}\` and verify it.`, {
      cwd,
      provider,
      model: 'fake',
      interactive: true,
      maxTurns: 2,
      reviewThread: false,
      verifyHooks: ['node -e "process.exit(7)"'],
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
      snapshotService: noSnapshotCost(),
    });

    assert.deepEqual(result.artifacts.deliverableFiles, [requestedArtifact]);
    assert.equal(result.status, 'stopped_early');
    assert.equal(result.stoppedEarly.reason, 'verification_failed');
  });
}

test('POSIX backslash artifact at repo root is unknown and verification-strict', {
  skip: process.platform === 'win32',
}, async (t) => {
  const world = cloneWorld({ files: { 'README.md': '# fixture\n' } });
  const cwd = world.dir;
  t.after(world.cleanup);
  let calls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'create-posix-backslash', name: 'run_shell', input: {
          command: "touch '.memda-tmp\\report.js'",
        } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Created a temporary report artifact.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
  };

  const result = await runAgentLoop('Create a temporary report artifact and verify it.', {
    cwd,
    provider,
    model: 'fake',
    interactive: true,
    maxTurns: 2,
    reviewThread: false,
    verifyHooks: ['node -e "process.exit(7)"'],
    permissionTimeoutMs: 0,
    headlessPolicy: 'allow',
    persistTranscript: false,
    snapshotService: noSnapshotCost(),
  });

  assert.deepEqual(result.artifacts.scratchFiles, []);
  assert.deepEqual(result.artifacts.unknownFiles, ['.memda-tmp\\report.js']);
  assert.equal(result.status, 'stopped_early', JSON.stringify({
    artifacts: result.artifacts,
    manifest: result.finalization?.verification?.evidence,
    finalization: result.finalization,
  }));
  assert.equal(result.stoppedEarly.reason, 'verification_failed');
});

test('provider failure remains an error even when final verification also fails', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-error-before-finalization-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const target = path.join(cwd, 'partial.js');
  let calls = 0;
  const provider = {
    type: 'fake-error',
    capabilities: { tools: true },
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'write-before-error', name: 'write_file', input: {
          file_path: target, content: 'module.exports = false;\n',
        } } };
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
    interactive: true,
    maxTurns: 2,
    reviewThread: false,
    verifyHooks: ['node -e "process.exit(9)"'],
    stepRetryMax: 0,
    runRetryMax: 0,
    permissionTimeoutMs: 0,
    headlessPolicy: 'allow',
    persistTranscript: false,
    snapshotService: noSnapshotCost(),
  });

  assert.equal(result.success, false);
  assert.equal(result.status, 'error', 'the stronger provider/engine failure classification wins');
  assert.equal(result.exitCode, -1);
  assert.equal(result.next, 'stop');
  assert.equal(result.stoppedEarly, null);
  assert.match(result.stderr, /could not get a response from the configured provider/i);
  assert.equal(result.finalization.verification.pass, false, 'finalization evidence is still retained');
});

test('read-only interactive Q&A skips verification and review work', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-read-only-finalization-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let streamCalls = 0;
  let reviewCalls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      streamCalls += 1;
      yield { type: 'text_delta', data: { text: 'Four.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
    async chat() {
      reviewCalls += 1;
      throw new Error('read-only runs must not spawn a review thread');
    },
  };

  const result = await runAgentLoop('What is two plus two?', {
    cwd,
    provider,
    model: 'fake',
    interactive: true,
    maxTurns: 1,
    persistTranscript: false,
    snapshotService: noSnapshotCost(),
  });

  assert.equal(result.success, true);
  assert.equal(result.output, 'Four.');
  assert.equal(streamCalls, 1);
  assert.equal(reviewCalls, 0);
  assert.equal(result.finalization.verification.notApplicable, true);
  assert.equal(result.finalization.gates.find((gate) => gate.name === 'review').notApplicable, true);
});

test('edit runs review by default and emits strict P-tagged findings', async (t) => {
  const world = cloneWorld({ files: { 'tracked.js': 'module.exports = true;\n' } });
  const cwd = world.dir;
  t.after(world.cleanup);
  const target = path.join(cwd, 'tracked.js');
  let streamCalls = 0;
  let reviewCalls = 0;
  const progress = [];
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      streamCalls += 1;
      if (streamCalls === 1) {
        yield { type: 'tool_call', data: { id: 'write-review', name: 'write_file', input: {
          file_path: target, content: 'module.exports = null;\n',
        } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Change complete.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
    async chat(request) {
      reviewCalls += 1;
      assert.deepEqual(request.tools, []);
      assert.match(request.messages[0].content, /Prefer no findings over weak/);
      return { content: JSON.stringify({
        pass: false,
        summary: 'Null export breaks callers',
        findings: [{
          title: 'Null export', body: 'Existing callers expect a boolean.', priority: 'P1', confidence: 0.92,
          file: 'tracked.js', line_range: { start: 1, end: 1 },
        }],
      }) };
    },
  };

  const result = await runAgentLoop('Change tracked.js and test it.', {
    cwd,
    provider,
    model: 'fake',
    interactive: true,
    maxTurns: 2,
    verifyHooks: ['node --check tracked.js'],
    permissionTimeoutMs: 0,
    headlessPolicy: 'allow',
    persistTranscript: false,
    snapshotService: noSnapshotCost(),
    onProgress: (event) => progress.push(event),
  });

  assert.equal(reviewCalls, 1);
  const review = result.finalization.gates.find((gate) => gate.name === 'review');
  assert.equal(review.pass, false);
  assert.deepEqual(review.evidence.findings[0], {
    title: 'Null export', body: 'Existing callers expect a boolean.', priority: 'P1', confidence: 0.92,
    file: 'tracked.js', line_range: { start: 1, end: 1 },
  });
  assert.equal(result.status, 'stopped_early');
  assert.equal(result.stoppedEarly.reason, 'review');
  assert.deepEqual(result.finalization.blockers.map((blocker) => blocker.name), ['review']);
  const completionAudit = result.finalization.gates.find((gate) => gate.name === 'completion_audit');
  assert.equal(completionAudit.pass, true);
  assert.equal(completionAudit.notApplicable, true);
  assert.ok(progress.some((event) => event.type === 'review.finding' && event.detail.priority === 'P1'));
});




describe('complete scoped commit', () => {
  it('journals an execution failure before the early completion return', async () => {
    const entries = [];
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-complete-early-journal-'));
    try {
      const report = await complete('finish the plan', {
        plan: { branch_name: 'feat/failing-plan', subtasks: [{ title: 'Fail' }] },
        config: {
          require_changes: true,
          journalDispatcher: {
            dispatchEntry(entry) { entries.push(entry); return Promise.resolve({ id: 'early-journal' }); },
          },
        },
      }, {
        success: false,
        error: 'subtask failed',
        files_changed: [],
        session_ids: ['failed-child-run'],
        state_path: path.join(cwd, '.coding-orchestrator-state-fixture.json'),
      }, { cwd });
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(report.success, false);
      assert.equal(entries.length, 1);
      const metadata = JSON.parse(entries[0].metadata);
      assert.equal(metadata.terminalStatus, 'error');
      assert.match(metadata.blockers[0], /subtask failed/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('fails frontend completion when changed files reference missing local assets', async () => {
    const world = cloneWorld({
      files: { 'index.html': '<main>before</main>\n' },
      dirty: { 'index.html': '<img src="images/missing.png">\n' },
    });
    const cwd = world.dir;
    try {
      const report = await complete('improve website', {
        plan: { branch_name: 'feat/site', subtasks: [{ title: 'Improve site' }] },
        config: { review: false, require_changes: true, verify_hooks: ['node -e "process.exit(0)"'] },
      }, {
        success: true,
        files_changed: ['index.html'],
        session_ids: [],
        screenshots: [{ path: '/tmp/shot.png', viewport: 'desktop', url: 'file:///x' }],
      }, { cwd });

      assert.equal(report.success, false);
      assert.match(report.error, /static contract failed/i);
      assert.match(report.concerns.join('\n'), /images\/missing\.png/);
    } finally {
      world.cleanup();
    }
  });

  it('never claims screenshot validation passed when no successful screenshot evidence exists', async () => {
    const world = cloneWorld({
      files: { 'images/ok.png': 'png', 'index.html': '<main>before</main>\n' },
      dirty: { 'index.html': '<img src="images/ok.png">\n' },
    });
    const cwd = world.dir;
    try {
      const report = await complete('improve website', {
        plan: { branch_name: 'feat/site', subtasks: [{ title: 'Improve site' }] },
        config: { review: false, require_changes: true, verify_hooks: ['node -e "process.exit(0)"'] },
      }, {
        success: true,
        files_changed: ['index.html'],
        session_ids: [],
      }, { cwd });

      const browserUnavailable = (report.concerns || [])
        .some((concern) => /Skipped screenshot\/browser-runtime validation/i.test(concern));
      if (browserUnavailable) {
        assert.equal(report.success, true, 'a structurally unavailable browser must skip, not fail, frontend validation');
        assert.match(report.concerns.join('\n'), /Skipped screenshot\/browser-runtime validation/i);
      } else {
        assert.equal(report.success, false);
        assert.match(report.error, /browser_screenshot evidence/i);
      }
    } finally {
      world.cleanup();
    }
  });

  it('detects local asset references in frontend files', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-assets-check-'));
    try {
      fs.writeFileSync(path.join(cwd, 'index.html'), '<link href="style.css"><img src="/images/missing.png"><img src="data:image/png;base64,x">\n');
      fs.writeFileSync(path.join(cwd, 'style.css'), 'body { background: url("./hero.jpg"); }\n');
      const verdict = checkLocalAssetReferences(cwd, ['index.html', 'style.css']);
      assert.equal(verdict.ok, false);
      assert.deepEqual(verdict.missing.map((item) => item.reference).sort(), ['./hero.jpg', '/images/missing.png']);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('detects missing inline HTML event handler functions', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-inline-handlers-'));
    try {
      fs.writeFileSync(path.join(cwd, 'index.html'), '<button onclick="toggleAudio()">Play</button><script src="app.js"></script>\n');
      fs.writeFileSync(path.join(cwd, 'app.js'), 'function otherThing() {}\n');
      const verdict = checkInlineEventHandlers(cwd, ['index.html']);
      assert.equal(verdict.ok, false);
      assert.deepEqual(verdict.missing.map((item) => item.name), ['toggleAudio']);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('fails frontend completion when HTML calls a missing JS handler even with screenshot evidence', async () => {
    const world = cloneWorld({
      files: {
        'index.html': '<main>before</main>\n<script src="app.js"></script>\n',
        'app.js': 'function existingHandler() {}\n',
      },
      dirty: { 'index.html': '<button onclick="toggleAudio()">Play</button><script src="app.js"></script>\n' },
    });
    const cwd = world.dir;
    try {
      const report = await complete('improve website', {
        plan: { branch_name: 'feat/site', subtasks: [{ title: 'Improve site' }] },
        config: {
          review: false,
          require_changes: true,
          browser_smoke: false,
          verify_hooks: ['node --check app.js'],
        },
      }, {
        success: true,
        files_changed: ['index.html'],
        session_ids: [],
        screenshots: [{ path: '/tmp/shot.png', viewport: 'desktop', url: 'file:///x' }],
      }, { cwd });

      assert.equal(report.success, false);
      assert.match(report.error, /static contract failed/i);
      assert.match(report.concerns.join('\n'), /toggleAudio/);
    } finally {
      world.cleanup();
    }
  });

  // Red-first guard: with the review thread default-ON, complete() used to
  // force reviewPolicy 'always' even when the caller said `review: false`, and with
  // no review-thread provider on this path finalizeRun fell through to a REAL
  // claude-code agent review (slow, with "Failed to parse review verdict"
  // blockers). An explicit opt-out must mean no review runner is invoked at all.
  it('honours an explicit review:false — no review thread runner is invoked on the commit path', async () => {
    const world = cloneWorld({
      files: { 'agent.js': "module.exports = 'before';\n" },
      dirty: { 'agent.js': "module.exports = 'after';\n" },
    });
    const cwd = world.dir;
    let reviewRunnerCalls = 0;
    try {
      const report = await complete('change agent file', {
        plan: { branch_name: 'feat/review-off', subtasks: [{ title: 'Change agent' }] },
        config: {
          review: false,
          delivery: 'commit',
          require_changes: true,
          verify_hooks: ['node --check agent.js'],
          reviewThreadRunner: () => { reviewRunnerCalls += 1; return '{"pass":true}'; },
        },
      }, {
        success: true,
        files_changed: ['agent.js'],
        session_ids: [],
      }, { cwd });

      assert.equal(reviewRunnerCalls, 0, 'review: false must not invoke any review runner');
      assert.equal(report.success, true, report.error);
      assert.equal(report.gates.find((gate) => gate.name === 'review')?.notApplicable, true);
      assert.ok(report.commit);
    } finally {
      world.cleanup();
    }
  });

  it('commits only agent-owned files and leaves unrelated dirty files unstaged', async () => {
    const world = cloneWorld({
      files: {
        'agent.js': "module.exports = 'before';\n",
        'user.js': "module.exports = 'user-before';\n",
      },
      dirty: {
        'user.js': "module.exports = 'user-dirty';\n",
        'agent.js': "module.exports = 'after';\n",
      },
    });
    const cwd = world.dir;
    try {
      const report = await complete('change agent file', {
        plan: { branch_name: 'feat/scoped', subtasks: [{ title: 'Change agent' }] },
        config: {
          review: false,
          delivery: 'commit',
          require_changes: true,
          verify_hooks: ['node --check agent.js'],
        },
      }, {
        success: true,
        files_changed: ['agent.js'],
        session_ids: [],
      }, { cwd });

      assert.equal(report.success, true, report.error);
      assert.ok(report.commit);
      const committedFiles = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { env: sanitizedGitEnv(), cwd, encoding: 'utf8' })
        .trim().split('\n').filter(Boolean);
      assert.deepEqual(committedFiles, ['agent.js']);
      const status = execFileSync('git', ['status', '--short'], { env: sanitizedGitEnv(), cwd, encoding: 'utf8' });
      assert.match(status, / M user\.js/);
      const commitBody = execFileSync('git', ['log', '-1', '--format=%B'], { env: sanitizedGitEnv(), cwd, encoding: 'utf8' });
      assert.match(commitBody, /Co-authored-by: Codex <noreply@openai\.com>/);
    } finally {
      world.cleanup();
    }
  });
});

test.after(async () => {
  // Finalization can start an owned runtime-worker process. Its IPC channel
  // survives all test assertions unless the fixture closes the pool explicitly.
  const receipt = await closeRuntimeWorkerPool();
  assert.equal(receipt.ok, true);
  // The coding runtime bridges whatever MCP servers the HOST config declares
  // (coding/capability-broker.js -> skills/mcp-client.js) into the agent's tool
  // registry, and mcp-client caches that transport for the life of the process.
  // Under the hermetic runner ($HOME is faked, so no host config is read) nothing
  // is spawned; under a bare `node --test` on a developer box the real
  // ~/.claude.json DOES declare stdio servers, so the spawned child's piped stdio
  // keeps this process's event loop alive forever — the file then "never exits"
  // and node:test reports the pending-promise error. Same pattern as
  // tests-integration/mcp-client.test.js, which disconnects in its own after().
  disconnectMcpServers();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
