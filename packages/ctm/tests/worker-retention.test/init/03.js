'use strict';
const S = require('../state');
const bindCold = require('../parts/01-bind-cold');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');



test('worker continuation replaces a production-shaped cold deferred restore placeholder', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    fixture.db.updateWorkerSession(fixture.id, { hidden_at: '2026-09-30T12:01:00.000Z' });
    fixture.sessions.set(fixture.id, {
      id: fixture.id, agentRole: 'worker', _workerAlias: 'route-x',
      pid: null, ptyProcess: null, _restoreDeferred: true, _restoredFromStartup: true,
    });
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue after restart', clientMessageId: 'cold-restore-client', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, true);
    assert.equal(result.generation, 2);
    assert.equal(fixture.created.length, 1);
    assert.deepEqual(fixture.destroyed[0], {
      workerId: fixture.id, reason: 'worker-continued', options: { deleteSession: true },
    });
  });
  S.admission._reset();
});

test('worker continuation starts a stopped proxy before health polling and launch', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    fixture.sessions.set(fixture.id, {
      id: fixture.id, agentRole: 'worker', _workerAlias: 'route-x',
      pid: null, ptyProcess: null, _restoreDeferred: true, _restoredFromStartup: true,
    });
    const order = [];
    let running = false;
    fixture.deps.oauthProxySupervisor.isRunning = () => running;
    fixture.deps.oauthProxySupervisor.start = () => { order.push('start'); running = true; return { ok: true }; };
    fixture.deps.oauthProxySupervisor.waitForHealth = async () => { order.push('health'); return running; };
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'recover proxy after restart', clientMessageId: 'proxy-recovery-client', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, true);
    assert.deepEqual(order.slice(0, 2), ['start', 'health']);
    assert.equal(fixture.created.length, 1);
  });
  S.admission._reset();
});

test('worker continuation reports proxy startup failure and releases admission before token mint', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    fixture.deps.oauthProxySupervisor.isRunning = () => false;
    fixture.deps.oauthProxySupervisor.start = () => ({ ok: false, error: 'bind failed' });
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'retry after proxy failure', clientMessageId: 'proxy-start-failure-client', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'proxy_unready');
    assert.equal(fixture.revoked.length, 0, 'proxy startup fails before minting a token');
    assert.equal(fixture.created.length, 0);
  });
  S.admission._reset();
});

test('worker continuation preserves the immutable rendered brief, worker profile, hashes, and progress history', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    const row = fixture.db.getWorkerSession(fixture.id);
    const recipe = JSON.parse(row.launch_json);
    const renderedBriefPath = path.join(dataDir, 'worker-reports', `${fixture.id}.brief.md`);
    fs.writeFileSync(renderedBriefPath, 'Read this immutable rendered brief.\n');
    recipe.briefPath = path.join(dataDir, 'original-no-longer-present.md');
    recipe.renderedBriefPath = renderedBriefPath;
    recipe.originalBriefSha256 = 'o'.repeat(64);
    recipe.renderedBriefSha256 = 'r'.repeat(64);
    recipe.harness = 'claude-code';
    recipe.workerProfile = 'implementation';
    recipe.capabilityRevision = '7';
    recipe.requestPolicy = { revision: 'test-policy', maxProviderRequests: 120, maxOutputTokensTotal: 64000, maxOutputTokensPerRequest: 32768, maxConsecutiveTruncationsNoAction: 3, deadlineMs: 3600000 };
    fixture.deps.listProviders = async () => [{
      id: 'route-x', enabled: true, routable: true, base_url: 'https://provider.test', upstream_apis: ['anthropic-messages'],
      worker_capabilities: [{ model_id: 'model-x', harness: 'claude-code', state: 'production', revision: 7, expires_at: '2099-01-01T00:00:00Z', generation_protocol: 'anthropic-messages', count_tokens_mode: 'unsupported', count_tokenizer: null, max_output_tokens: null, reasoning_field: null, reasoning_replay: null, effort_params: null }],
    }];
    row.launch_json = JSON.stringify(recipe);
    const runtime = JSON.parse(row.runtime_json);
    const baseline = { scope: 'workspace', atMs: 1, filesChanged: 0, linesAdded: 0, linesRemoved: 0, untrackedFiles: 0, fingerprint: 'gen1-baseline' };
    runtime.progress = { generations: [{ generation: 1, baseline, current: baseline, advisories: [] }], event_receipts: [] };
    row.runtime_json = JSON.stringify(runtime);
    fixture.db.updateWorkerSession(fixture.id, { launch_json: row.launch_json, runtime_json: row.runtime_json });
    S.delegateWorker.configure(fixture.deps);

    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'apply the same fix', clientMessageId: 'client-recipe-preserve', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, true);
    assert.equal(result.harness, 'claude-code');
    assert.equal(result.worker_profile, 'implementation');
    assert.equal(fixture.mintedOptions[0].capabilityRevision, '7');
    assert.equal(result.rendered_brief_sha256, 'r'.repeat(64));
    assert.ok(fixture.created[0].args.includes('--agents'));
    assert.ok(fixture.created[0].args.includes('--model'));
    assert.ok(fixture.created[0].args.at(-1).includes(renderedBriefPath));
    assert.equal(fixture.created[0].args.at(-1).includes(recipe.briefPath), false);
    const after = JSON.parse(fixture.db.getWorkerSession(fixture.id).runtime_json);
    assert.equal(after.requestBudget.capabilityRevision, '7');
    assert.ok(after.progress.generations.some((item) => item.generation === 1), 'earlier generation evidence is preserved');
    assert.ok(after.progress.generations.some((item) => item.generation === 2), 'continuation gets a pre-edit baseline');
  });
  S.admission._reset();
});

test('worker continuation keeps the replaced generation facts in runtime.generations[]', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    const row = fixture.db.getWorkerSession(fixture.id);
    const recipe = JSON.parse(row.launch_json);
    const runtime = JSON.parse(row.runtime_json);
    runtime.lease = { generation: 1, lease: 2, ceiling: 4, renewals: [{ at_ms: 1, lease: 2, trigger: 'requests', writes: 3 }] };
    runtime.turns = 41;
    runtime.exitCode = 1;
    runtime.requestBudget = { requestCount: 9, knownOutputTokens: 1234, terminalCode: 'worker_request_limit', limits: { maxProviderRequests: 9 } };
    fixture.db.updateWorkerSession(fixture.id, {
      launch_json: JSON.stringify(recipe), runtime_json: JSON.stringify(runtime),
      terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'failed',
      failure_json: JSON.stringify({ class: 'budget', code: 'worker_request_limit' }),
    });
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'keep going', clientMessageId: 'client-generations-copy', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, true);
    const after = fixture.db.getWorkerSession(fixture.id);
    const next = JSON.parse(after.runtime_json);
    assert.equal(next.turns, 0, 'live generation is still reset');
    assert.equal(after.terminal_status, '');
    assert.equal(next.generations.length, 1);
    const prior = next.generations[0];
    assert.equal(prior.generation, 1);
    assert.equal(prior.turns, 41);
    assert.equal(prior.exitCode, 1);
    assert.equal(prior.terminalStatus, 'failed');
    assert.equal(prior.terminalCode, 'worker_request_limit');
    assert.equal(prior.failureClass, 'budget');
    assert.equal(prior.lease, 2, 'the replaced generation keeps its final lease');
    assert.equal(prior.extension, undefined);
    assert.equal(next.lease, undefined, 'the new generation starts without a renewed lease (its lease is the task\'s current lease)');
    assert.equal(prior.requestBudget.requestCount, 9);
    assert.equal(prior.terminalAt, '2026-10-01T00:00:00.000Z');
  });
  S.admission._reset();
});

test('every resume launches with the recipe\'s stored base budget: no x2/x4 after a budget stop or any other stop', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    const execProfile = require('../../../lib/session-create/worker-exec-profile');
    const row = fixture.db.getWorkerSession(fixture.id);
    const recipe = JSON.parse(row.launch_json);
    recipe.maxTurns = 512; // the proxied CLI cap: requests x lease ceiling
    recipe.requestPolicy = execProfile.policyFromValues(execProfile.BASELINE);
    recipe.executionProfile = { values: { ...execProfile.BASELINE }, sources: {} };
    fixture.db.updateWorkerSession(fixture.id, { launch_json: JSON.stringify(recipe) });
    S.delegateWorker.configure(fixture.deps);
    const stop = (code, klass = 'budget') => {
      S.admission._reset();
      fixture.sessions.delete(fixture.id);
      fixture.db.updateWorkerSession(fixture.id, { terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'failed', failure_json: JSON.stringify({ class: klass, code }) });
    };
    const resume = async (n) => {
      const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'keep going', clientMessageId: `client-base-${n}`, parentAgentSessionId: 'lead-ctm-id' });
      assert.equal(result.accepted, true, JSON.stringify(result));
      const args = fixture.created.at(-1).args;
      const stored = JSON.parse(fixture.db.getWorkerSession(fixture.id).launch_json);
      return { turns: args[args.indexOf('--max-turns') + 1], stored, policy: fixture.mintedOptions.at(-1).policy };
    };
    let n = 0;
    for (const [code, klass] of [['error_max_turns', 'budget'], ['provider_request_budget', 'budget'], ['worker_deadline_exceeded', 'budget'], ['worker_repeated_action', 'budget']]) {
      stop(code, klass);
      const r = await resume(++n);
      assert.equal(r.turns, '512', `${code}: the stored CLI cap`);
      assert.equal(r.policy.maxProviderRequests, 128);
      assert.equal(r.policy.deadlineMs, 1800000);
      assert.equal(r.policy.maxOutputTokensTotal, 256000);
      assert.equal(r.stored.maxTurns, 512);
      assert.equal(r.stored.executionProfile.extension, undefined);
      assert.equal(r.stored.executionProfile.base, undefined);
    }
  });
  S.admission._reset();
});

test('a pre-profile proxyless row resumes at its stored maxTurns after budget stops, with no extension and no request policy', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    const recipe = JSON.parse(fixture.db.getWorkerSession(fixture.id).launch_json);
    recipe.maxTurns = 60;
    assert.equal(recipe.executionProfile, undefined);
    assert.equal(recipe.requestPolicy, undefined);
    fixture.db.updateWorkerSession(fixture.id, { launch_json: JSON.stringify(recipe) });
    S.delegateWorker.configure(fixture.deps);
    const seen = [];
    for (let n = 1; n <= 3; n += 1) {
      S.admission._reset();
      fixture.sessions.delete(fixture.id);
      fixture.db.updateWorkerSession(fixture.id, { terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'failed', failure_json: JSON.stringify({ class: 'budget', code: 'error_max_turns' }) });
      const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'keep going', clientMessageId: `client-pre-${n}`, parentAgentSessionId: 'lead-ctm-id' });
      assert.equal(result.accepted, true, JSON.stringify(result));
      const args = fixture.created.at(-1).args;
      seen.push(args[args.indexOf('--max-turns') + 1]);
      const stored = JSON.parse(fixture.db.getWorkerSession(fixture.id).launch_json);
      assert.equal(stored.requestPolicy ?? null, null, 'a pre-profile row gains no request policy');
      assert.equal(stored.executionProfile, undefined);
      assert.equal(stored.maxTurns, 60);
    }
    assert.deepEqual(seen, ['60', '60', '60']);
  });
  S.admission._reset();
});

test('a resume whose createSession throws keeps the terminal sentinel and fires no generation wake; a successful one removes it and fires one', async () => {
  const obs = require('../../../lib/session-create/worker-observability');
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const settled = async (promise) => {
      let done = false;
      promise.then(() => { done = true; });
      await new Promise((resolve) => setImmediate(resolve));
      return done;
    };
    const failing = bindCold.makeContinuationFixture(dataDir, { createFails: true });
    S.delegateWorker.configure(failing.deps);
    const sentinel = path.join(path.dirname(failing.reportPath), `${failing.id}.terminal.json`);
    fs.writeFileSync(sentinel, JSON.stringify({ v: 1, generation: 1, status: 'exited' }));
    const waiter = obs.waitForWorkerChangeHandle(failing.id, { generation: 1, waitMs: 600000 });
    try {
      const result = await S.delegateWorker.resumeWorkerSession(failing.id, { message: 'continue', clientMessageId: 'client-f4-fail', parentAgentSessionId: 'lead-ctm-id' });
      assert.equal(result.accepted, false);
      assert.equal(fs.existsSync(sentinel), true, 'the old generation sentinel survives a failed resume');
      assert.equal(failing.db.getWorkerSession(failing.id).generation, 1);
      assert.equal(await settled(waiter.promise), false, 'no generation wake for a generation that never started');
    } finally { waiter.release(); }

    S.admission._reset();
    const ok = bindCold.makeContinuationFixture(dataDir);
    S.delegateWorker.configure(ok.deps);
    const okSentinel = path.join(path.dirname(ok.reportPath), `${ok.id}.terminal.json`);
    fs.writeFileSync(okSentinel, JSON.stringify({ v: 1, generation: 1, status: 'exited' }));
    const okWaiter = obs.waitForWorkerChangeHandle(ok.id, { generation: 1, waitMs: 600000 });
    try {
      const result = await S.delegateWorker.resumeWorkerSession(ok.id, { message: 'continue', clientMessageId: 'client-f4-ok', parentAgentSessionId: 'lead-ctm-id' });
      assert.equal(result.accepted, true, JSON.stringify(result));
      assert.equal(fs.existsSync(okSentinel), false);
      assert.equal(await okWaiter.promise, 'generation');
    } finally { okWaiter.release(); }
  });
  S.admission._reset();
});

test('worker continuation refuses a changed pinned capability before token mint', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    const row = fixture.db.getWorkerSession(fixture.id);
    const recipe = JSON.parse(row.launch_json);
    recipe.workerProfile = 'implementation';
    recipe.harness = 'claude-code';
    recipe.capabilityRevision = '7';
    fixture.db.updateWorkerSession(fixture.id, { launch_json: JSON.stringify(recipe) });
    fixture.deps.listProviders = async () => [{
      id: 'route-x', enabled: true, routable: true, base_url: 'https://provider.test', upstream_apis: ['anthropic-messages'],
      worker_capabilities: [{ model_id: 'model-x', harness: 'claude-code', state: 'production', revision: 8, expires_at: '2099-01-01T00:00:00Z' }],
    }];
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue under the pinned capability', clientMessageId: 'client-capability-changed', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'worker_capability_changed');
    assert.equal(fixture.mintedOptions.length, 0);
    assert.equal(fixture.created.length, 0);
  });
  S.admission._reset();
});

test('worker continuation is idempotent by client id and message hash, and rejects a hash conflict', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    S.delegateWorker.configure(fixture.deps);
    const request = { message: 'continue', clientMessageId: 'client-same', parentAgentSessionId: 'lead-ctm-id' };
    const first = await S.delegateWorker.resumeWorkerSession(fixture.id, request);
    const replay = await S.delegateWorker.resumeWorkerSession(fixture.id, request);
    const conflict = await S.delegateWorker.resumeWorkerSession(fixture.id, { ...request, message: 'different' });
    assert.equal(first.accepted, true);
    assert.equal(replay.accepted, true);
    assert.equal(replay.generation, first.generation);
    assert.equal(fixture.created.length, 1);
    assert.equal(conflict.accepted, false);
    assert.equal(conflict.code, 'client_message_id_conflict');
  });
  S.admission._reset();
});

test('worker continuation replay of received or process_starting receipt is indeterminate and never starts a second process', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    for (const state of ['received', 'process_starting']) {
      const fixture = bindCold.makeContinuationFixture(dataDir);
      const message = 'continue safely';
      const runtime = JSON.parse(fixture.db.getWorkerSession(fixture.id).runtime_json);
      runtime.continuations = [{
        clientMessageId: `client-${state}`,
        messageSha256: crypto.createHash('sha256').update(message, 'utf8').digest('hex'),
        generation: 2,
        state,
        agentConsumed: false,
      }];
      fixture.db.updateWorkerSession(fixture.id, { generation: 2, runtime_json: JSON.stringify(runtime) });
      S.delegateWorker.configure(fixture.deps);
      const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message, clientMessageId: `client-${state}`, parentAgentSessionId: 'lead-ctm-id' });
      assert.equal(result.accepted, false, state);
      assert.equal(result.code, 'worker_continuation_indeterminate', state);
      assert.equal(result.indeterminate, true, state);
      assert.equal(fixture.created.length, 0, `${state} receipt must not launch a duplicate process`);
    }
  });
  S.admission._reset();
});

test('markAgentConsumed preserves a terminal continuation receipt after the process exits', () => {
  S.admission._reset();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-terminal-receipt-'));
  try {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    const runtime = JSON.parse(fixture.db.getWorkerSession(fixture.id).runtime_json);
    runtime.continuations = [{ clientMessageId: 'client-terminal', messageSha256: 'a'.repeat(64), generation: 1, state: 'terminal', agentConsumed: false }];
    fixture.db.updateWorkerSession(fixture.id, { runtime_json: JSON.stringify(runtime) });
    fixture.sessions.set(fixture.id, { id: fixture.id, _workerTurnCounter: { count: 1 } });
    S.delegateWorker.configure(fixture.deps);
    assert.equal(S.delegateWorker.markAgentConsumed(fixture.id), false);
    const after = JSON.parse(fixture.db.getWorkerSession(fixture.id).runtime_json);
    assert.equal(after.continuations[0].state, 'terminal');
    assert.equal(after.continuations[0].agentConsumed, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('worker continuation refuses a live process and a missing provider transcript', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const busy = bindCold.makeContinuationFixture(dataDir);
    busy.sessions.set(busy.id, { id: busy.id, agentRole: 'worker', _exitCode: null, ptyProcess: {} });
    S.delegateWorker.configure(busy.deps);
    const busyResult = await S.delegateWorker.resumeWorkerSession(busy.id, { message: 'continue', clientMessageId: 'client-busy', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(busyResult.code, 'worker_busy');
    assert.equal(busy.created.length, 0);

    const missing = bindCold.makeContinuationFixture(dataDir, { transcriptExists: false });
    S.delegateWorker.configure(missing.deps);
    const missingResult = await S.delegateWorker.resumeWorkerSession(missing.id, { message: 'continue', clientMessageId: 'client-missing', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(missingResult.accepted, false);
    assert.equal(missingResult.code, 'worker_transcript_missing');
    assert.equal(missing.created.length, 0);
    assert.equal(missing.revoked.length, 0);
  });
  S.admission._reset();
});

// Derived transcript link: an unlinked Claude worker whose transcript exists at the path derivable
// (cwd, session id) resumes -- derived, verified against the file's own first line, linked, then
// launched. Every failure mode still refuses with worker_transcript_missing, now naming the path
// it checked and the state it found.
test('a resume derives, verifies and links an unlinked Claude worker transcript, then continues', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir, { linked: false, derivedFileExists: true });
    assert.equal(fixture.agentRow.jsonl_path, '', 'precondition: the row carries no link');
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'client-derived-ok', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, true, JSON.stringify(result));
    assert.equal(fixture.created.length, 1, 'the resumed generation must actually launch');
    const expected = S.deriveClaudeTranscriptPath({ cwd: '/tmp/project', agentSessionId: 'provider-session-1', claudeConfigDir: fixture.claudeConfigDir });
    assert.deepEqual(fixture.db.links, [['provider-session-1', expected]], 'exactly one link, at the derived path');
  });
  S.admission._reset();
});

test('a derived path with no file at it refuses with the path and the missing state, and writes nothing', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir, { linked: false, derivedFileExists: false });
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'client-derived-missing', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'worker_transcript_missing');
    assert.equal(result.derived_state, 'missing');
    assert.equal(result.derived_path, fixture.derivedPath, 'the refusal names the path it checked');
    assert.equal(result.derived_path, S.deriveClaudeTranscriptPath({ cwd: '/tmp/project', agentSessionId: 'provider-session-1', claudeConfigDir: fixture.claudeConfigDir }));
    assert.equal(fixture.created.length, 0);
    assert.deepEqual(fixture.db.links, []);
  });
  S.admission._reset();
});

test('a derived path whose first line names another session refuses as id-mismatch and writes nothing', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir, { linked: false, derivedFileExists: true, headSessionId: 'someone-else' });
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'client-derived-mismatch', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'worker_transcript_missing');
    assert.equal(result.derived_state, 'id-mismatch');
    assert.equal(result.derived_path, fixture.derivedPath);
    assert.equal(fixture.created.length, 0);
    assert.deepEqual(fixture.db.links, [], 'a transcript that is not this session is never linked');
  });
  S.admission._reset();
});

// The new branch is Claude-only and additive. A linked row whose file has vanished keeps
// the original answer (pinned by the test above); a Codex row with an empty link keeps the
// original answer too -- same code, and no `derived_path`/`derived_state` keys, because Codex
// resume identity is the rollout thread, not a derived projects/<entry>/<id>.jsonl path.
test('a Codex worker with an empty transcript link refuses exactly as before, with no derived keys', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir, { linked: false, derivedFileExists: true });
    const recipe = JSON.parse(fixture.db.getWorkerSession(fixture.id).launch_json);
    recipe.agent = 'codex';
    // Both carriers, because _validRecipe prefers the ROW's agent column over the recipe's.
    fixture.db.updateWorkerSession(fixture.id, { agent: 'codex', launch_json: JSON.stringify(recipe) });
    fixture.db.getAgentSessionByCtmId = () => ({ ...fixture.agentRow, provider: 'codex' });
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'client-codex-unlinked', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'worker_transcript_missing', 'the Codex refusal is unchanged by this change');
    assert.equal(Object.hasOwn(result, 'derived_path'), false);
    assert.equal(Object.hasOwn(result, 'derived_state'), false);
    assert.equal(fixture.created.length, 0);
    assert.deepEqual(fixture.db.links, []);
  });
  S.admission._reset();
});

// verifyClaudeTranscriptAt is the whole verification contract, so its five states are
// pinned directly against injected stubs (no files touched).
test('verifyClaudeTranscriptAt covers plain, missing, archived, unreadable and id-mismatch', async () => {
  const plainSource = { state: 'plain', plainPath: '/derived.jsonl', size: 10 };
  const head = (obj) => async () => Buffer.from(JSON.stringify(obj) + '\n');
  const id = 'provider-session-1';

  const ok = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, {
    resolveTranscriptSource: async () => plainSource,
    readTranscriptHead: head({ sessionId: id, type: 'user' }),
  });
  assert.deepEqual(ok, { ok: true, state: 'plain', headSessionId: id });

  const missingNone = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, { resolveTranscriptSource: async () => ({ state: 'missing' }) });
  assert.deepEqual(missingNone, { ok: false, state: 'missing', headSessionId: null });
  const missingThrow = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, {
    resolveTranscriptSource: async () => { throw new Error('EACCES'); },
  });
  assert.deepEqual(missingThrow, { ok: false, state: 'missing', headSessionId: null }, 'a resolver that throws is the same answer as no file');

  const archived = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, { resolveTranscriptSource: async () => ({ state: 'archived' }) });
  assert.deepEqual(archived, { ok: false, state: 'archived', headSessionId: null });

  const unreadable = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, {
    resolveTranscriptSource: async () => plainSource,
    readTranscriptHead: async () => Buffer.from('not json\n'),
  });
  assert.deepEqual(unreadable, { ok: false, state: 'unreadable', headSessionId: null });
  const unreadableEmpty = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, {
    resolveTranscriptSource: async () => plainSource,
    readTranscriptHead: async () => Buffer.from(''),
  });
  assert.deepEqual(unreadableEmpty, { ok: false, state: 'unreadable', headSessionId: null }, 'an empty file names no session');
  const unreadableNoKey = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, {
    resolveTranscriptSource: async () => plainSource,
    readTranscriptHead: head({ type: 'user', content: 'well-formed JSON, but no sessionId key' }),
  });
  assert.deepEqual(unreadableNoKey, { ok: false, state: 'unreadable', headSessionId: null }, 'a well-formed record with no sessionId key is unverifiable');
  const unreadableThrow = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, {
    resolveTranscriptSource: async () => plainSource,
    readTranscriptHead: async () => { throw new Error('EIO'); },
  });
  assert.deepEqual(unreadableThrow, { ok: false, state: 'unreadable', headSessionId: null });

  const mismatch = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, {
    resolveTranscriptSource: async () => plainSource,
    readTranscriptHead: head({ sessionId: 'someone-else', type: 'user' }),
  });
  assert.deepEqual(mismatch, { ok: false, state: 'id-mismatch', headSessionId: 'someone-else' });

  // The first line is NOT bounded by HEAD_BYTES. A transcript can
  // start with a single `queue-operation` record far larger than the head, so a JSON.parse of
  // the first line reported it `unreadable` and refused a resume that should have linked. The
  // verifier now scans for the key instead, so a truncated head must still verify.
  const bigRecord = (sessionId) =>
    '{"parentUuid":null,"isSidechain":false,"userType":"external","cwd":"/tmp/transcript-x",'
    + `"sessionId":"${sessionId}","version":"2.1.0","type":"queue-operation","content":"${'x'.repeat(70000)}"}`;
  const oversized = bigRecord(id);
  assert.equal(oversized.indexOf('"sessionId"'), 87, 'the key sits at byte offset 87 in this record');
  assert.ok(oversized.length > 65536 && !oversized.includes('\n'), 'one unterminated line longer than the head');
  const oversizedOk = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, {
    resolveTranscriptSource: async () => plainSource,
    // readTranscriptHead returns the first N bytes, so this head ends mid-record with no newline
    readTranscriptHead: async (_p, n = 65536) => Buffer.from(oversized).subarray(0, n),
  });
  assert.deepEqual(oversizedOk, { ok: true, state: 'plain', headSessionId: id }, 'a first line over HEAD_BYTES still verifies');
  const oversizedMismatch = await S.verifyClaudeTranscriptAt('/derived.jsonl', id, {
    resolveTranscriptSource: async () => plainSource,
    readTranscriptHead: async (_p, n = 65536) => Buffer.from(bigRecord('someone-else')).subarray(0, n),
  });
  assert.deepEqual(oversizedMismatch, { ok: false, state: 'id-mismatch', headSessionId: 'someone-else' });

  // The head read is bounded: a transcript is never pulled into memory whole.
  let headBytes = 0;
  await S.verifyClaudeTranscriptAt('/derived.jsonl', id, {
    resolveTranscriptSource: async () => plainSource,
    readTranscriptHead: async (_p, n) => { headBytes = n; return Buffer.from(JSON.stringify({ sessionId: id }) + '\n'); },
  });
  assert.equal(headBytes, 65536);
});

test('worker continuation validates bounded corrections and kernel-compatible client ids', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    S.delegateWorker.configure(fixture.deps);
    const badId = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'contains spaces', parentAgentSessionId: 'lead-ctm-id' });
    const tooLarge = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'x'.repeat(64 * 1024 + 1), clientMessageId: 'client-large', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(badId.code, 'client_message_id_required');
    assert.equal(tooLarge.code, 'message_too_large');
    assert.equal(fixture.created.length, 0);
    assert.equal(fixture.revoked.length, 0);
  });
  S.admission._reset();
});

test('worker continuation structures transcript-row DB failures', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    fixture.db.getAgentSessionByCtmId = () => { throw new Error('db closing during transcript lookup'); };
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'client-db-read', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'worker_transcript_unavailable');
    assert.equal(result.retryable, true);
    assert.equal(fixture.created.length, 0);
    assert.equal(fixture.revoked.length, 0);
  });
  S.admission._reset();
});

test('worker continuation launch failure revokes the fresh token and restores the old report', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir, { createFails: true });
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'client-fail', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'session_setup_failed');
    assert.deepEqual(fixture.revoked, ['fresh-token-1']);
    assert.equal(fs.readFileSync(fixture.reportPath, 'utf8'), '# generation 1 report');
  });
  S.admission._reset();
});

test('generation probe releases a quota hold only after generation_succeeded true and never admits a worker', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    fixture.deps.oauthProxySupervisor.probeRouteGeneration = async () => ({ generation_succeeded: false, failure: { class: 'quota', code: 'quota_exceeded' } });
    S.delegateWorker.configure(fixture.deps);
    S.admission.restoreQuotaHold('route-x', { class: 'quota', retry_after_ms: null }, { observedAtMs: Date.now() });
    const failed = await S.delegateWorker.probeWorkerRoute({ route: 'route-x', model: 'model-x' });
    assert.equal(failed.generation_succeeded, false);
    assert.equal(S.admission.snapshot()['route-x'].quota_held, true);
    fixture.deps.oauthProxySupervisor.probeRouteGeneration = async () => ({ generation_succeeded: true, http_status: 200 });
    const succeeded = await S.delegateWorker.probeWorkerRoute({ route: 'route-x', model: 'model-x' });
    assert.equal(succeeded.generation_succeeded, true);
    assert.equal(S.admission.snapshot()['route-x'].quota_held, false);
  });
  S.admission._reset();
});

test('quota boot restore keeps only latest route outcomes, ages known holds, and preserves unknown holds', () => {
  S.admission._reset();
  const nowMs = Date.parse('2026-09-30T12:00:00.000Z');
  const db = bindCold.makeFakeDb();
  db.listLatestTerminalWorkerSessionsByRoute = () => [
    { route_alias: 'route-recovered', terminal_at: '2026-09-30T10:00:00.000Z', failure_json: JSON.stringify({ class: 'quota', retry_after_ms: 86_400_000 }) },
    { route_alias: 'route-recovered', terminal_at: '2026-09-30T11:00:00.000Z', failure_json: '' },
    { route_alias: 'route-unknown', terminal_at: '2026-09-30T11:30:00.000Z', failure_json: JSON.stringify({ class: 'quota', retry_after_ms: null }) },
  ];
  S.delegateWorker.configure({ ...bindCold.makeDeps({ dataDir: os.tmpdir(), db, sessions: new Map(), destroyCalls: [] }) });
  assert.equal(S.delegateWorker.restoreQuotaHoldsAtBoot(), 1);
  const snapshot = S.admission.snapshot({ now: () => nowMs });
  assert.equal(snapshot['route-recovered'], undefined, 'newer successful generation suppresses an older quota hold');
  assert.equal(snapshot['route-unknown'].quota_held, true);
  assert.equal(snapshot['route-unknown'].throttled_until, null);
  S.admission._reset();
});

// The boot count must report holds this process actually APPLIED. A
// route it already touched since listen (here: a probe released it) is skipped by the guard, so it
// is neither re-held nor counted -- the misleading "[restore] restored N ..." line is gone.
test('restoreQuotaHoldsAtBoot counts only the routes it actually restored', () => {
  S.admission._reset();
  const db = bindCold.makeFakeDb();
  db.listLatestTerminalWorkerSessionsByRoute = () => [
    { route_alias: 'route-touched', terminal_at: '2026-09-30T11:30:00.000Z', failure_json: JSON.stringify({ class: 'quota', retry_after_ms: 600_000 }) },
    { route_alias: 'route-fresh', terminal_at: '2026-09-30T11:30:00.000Z', failure_json: JSON.stringify({ class: 'quota', retry_after_ms: 600_000 }) },
  ];
  S.delegateWorker.configure({ ...bindCold.makeDeps({ dataDir: os.tmpdir(), db, sessions: new Map(), destroyCalls: [] }) });
  S.admission.onUpstreamReady('route-touched'); // this process already has first-hand state here
  const nowMs = Date.parse('2026-09-30T12:00:00.000Z');
  assert.equal(S.delegateWorker.restoreQuotaHoldsAtBoot(), 1, 'only the untouched route is counted as restored');
  const snapshot = S.admission.snapshot({ now: () => nowMs });
  assert.equal(snapshot['route-touched'].quota_held, false, 'the released route is not re-held');
  assert.equal(snapshot['route-fresh'].quota_held, true, 'the untouched route is restored');
  S.admission._reset();
});

test('continuation consumption appears only after an assistant turn and exit snapshot retains its receipt', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    S.delegateWorker.configure(fixture.deps);
    const started = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'client-consumed', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(started.agent_consumed, false);
    const session = fixture.sessions.get(fixture.id);
    session._workerTurnCounter = new S.WorkerStreamObserver({ agent: 'claude' });
    const statusBefore = S.delegateWorker.getWorkerStatus(fixture.id);
    assert.equal(statusBefore.agent_consumed, false);
    session._workerTurnCounter.feed(JSON.stringify({ type: 'assistant', message: { id: 'generation-2-turn' } }) + '\n');
    const statusAfter = S.delegateWorker.getWorkerStatus(fixture.id);
    assert.equal(statusAfter.agent_consumed, true);
    session._exitCode = 0;
    S.delegateWorker.retireWorkerOnExit(session);
    const runtime = JSON.parse(fixture.db.getWorkerSession(fixture.id).runtime_json);
    assert.equal(runtime.generation, 2);
    assert.equal(runtime.turns, 1);
    assert.equal(runtime.continuations[0].state, 'terminal');
    assert.ok(runtime.continuations[0].agentConsumedAt);
  });
  S.admission._reset();
});

test('Codex continuation uses an observed provider thread id and refuses the CTM id as a guessed thread', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    const row = fixture.db.rows.get(fixture.id);
    const recipe = JSON.parse(row.launch_json);
    row.agent = 'codex';
    row.launch_json = JSON.stringify({ ...recipe, agent: 'codex' });
    row.runtime_json = JSON.stringify({ generation: 1, providerThreadId: 'thread-observed' });
    const agentRow = fixture.db.getAgentSessionByCtmId(fixture.id);
    agentRow.provider = 'codex';
    agentRow.agent_session_id = fixture.id;
    fixture.deps.listProviders = async () => [{ id: 'route-x', enabled: true, routable: true, base_url: 'https://provider.test', upstream_apis: ['openai-responses'] }];
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue codex', clientMessageId: 'codex-client', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, true);
    const args = fixture.created[0].args;
    const resumeAt = args.indexOf('resume');
    assert.deepEqual(args.slice(resumeAt, resumeAt + 2), ['resume', 'thread-observed']);
    assert.equal(args.length, resumeAt + 3, 'the full resume prompt remains one argv element');
    const resumePrompt = args[resumeAt + 2];
    assert.ok(resumePrompt.startsWith('Continue the task from the immutable brief at /tmp/brief.md.\n\nYou are an implementation worker.'));
    assert.ok(resumePrompt.includes(`Write your report to ${path.join(dataDir, 'worker-reports', `${fixture.id}.md`)} with:`));
    assert.ok(resumePrompt.endsWith('\n\nApply this correction: continue codex'));

    const missing = bindCold.makeContinuationFixture(dataDir);
    const missingRow = missing.db.rows.get(missing.id);
    missingRow.agent = 'codex';
    missingRow.launch_json = JSON.stringify({ ...JSON.parse(missingRow.launch_json), agent: 'codex' });
    missingRow.runtime_json = JSON.stringify({ generation: 1 });
    const missingAgentRow = missing.db.getAgentSessionByCtmId(missing.id);
    missingAgentRow.provider = 'codex';
    missingAgentRow.agent_session_id = missing.id;
    missing.deps.listProviders = fixture.deps.listProviders;
    S.delegateWorker.configure(missing.deps);
    const refused = await S.delegateWorker.resumeWorkerSession(missing.id, { message: 'continue', clientMessageId: 'codex-missing', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(refused.code, 'worker_provider_identity_missing');
    assert.equal(missing.created.length, 0);
  });
  S.admission._reset();
});

test('quota hold blocks continuation with its structured reason before minting a token', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    S.delegateWorker.configure(fixture.deps);
    S.admission.restoreQuotaHold('route-x', { class: 'quota', retry_after_ms: null }, { observedAtMs: Date.now() });
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'quota-client', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'route_throttled');
    assert.equal(result.reason, 'quota_held');
    assert.equal(result.until, null, 'quota with no trusted reset has no horizon');
    assert.equal(result.retry_after_ms, null);
    assert.equal(result.route, 'route-x');
    assert.equal(fixture.created.length, 0);
    assert.equal(fixture.revoked.length, 0);
  });
  S.admission._reset();
});

test('resume onto a route held by two recent 429s returns a structured route_throttled receipt and logs one refusal line', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    S.delegateWorker.configure(fixture.deps);
    S.admission.onWorkerEnd('route-x', { class: 'transient', http_status: 429 });
    S.admission.onWorkerEnd('route-x', { class: 'transient', http_status: 429 });
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => { warns.push(args.join(' ')); };
    let result;
    try {
      result = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'continue', clientMessageId: 'held-429-client', parentAgentSessionId: 'lead-ctm-id' });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'route_throttled');
    assert.equal(result.retryable, true);
    assert.equal(result.reason, 'recent_429s');
    assert.equal(typeof result.retry_after_ms, 'number');
    assert.equal(typeof result.until, 'string');
    assert.equal(result.recent_throttles, 2);
    assert.equal(result.route, 'route-x');
    assert.equal(fixture.created.length, 0);
    assert.equal(warns.filter((line) => line.startsWith('[worker-admission] refused resume on route-x')).length, 1);
  });
  S.admission._reset();
});

test('concurrent corrections for one worker cannot create two processes; identical in-flight receipt shares the result', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    let releaseCreate;
    let startedCreate;
    const started = new Promise((resolve) => { startedCreate = resolve; });
    const createGate = new Promise((resolve) => { releaseCreate = resolve; });
    fixture.deps.createSession = async (msg) => {
      fixture.created.push(msg);
      startedCreate();
      await createGate;
      const session = { id: msg.id, _exitCode: null, ptyProcess: {} };
      fixture.sessions.set(msg.id, session);
      return session;
    };
    S.delegateWorker.configure(fixture.deps);
    const request = { message: 'continue once', clientMessageId: 'concurrent-client', parentAgentSessionId: 'lead-ctm-id' };
    const first = S.delegateWorker.resumeWorkerSession(fixture.id, request);
    await started;
    const duplicate = S.delegateWorker.resumeWorkerSession(fixture.id, request);
    const competing = await S.delegateWorker.resumeWorkerSession(fixture.id, { message: 'another correction', clientMessageId: 'second-client', parentAgentSessionId: 'lead-ctm-id' });
    assert.equal(competing.code, 'worker_busy');
    releaseCreate();
    const [firstResult, duplicateResult] = await Promise.all([first, duplicate]);
    assert.equal(firstResult.accepted, true);
    assert.deepEqual(duplicateResult, firstResult);
    assert.equal(fixture.created.length, 1);
  });
  S.admission._reset();
});

test('exit runtime persistence leaves a previously stamped deliberate failure intact', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    const row = fixture.db.rows.get(fixture.id);
    row.terminal_status = 'failed';
    row.failure_json = JSON.stringify({ source: 'exit', class: 'terminal', code: 'ctm_restarted' });
    const observer = new S.WorkerStreamObserver({ agent: 'claude' });
    const session = { id: fixture.id, agentRole: 'worker', _workerAlias: 'route-x', _exitCode: 0, _workerTurnCounter: observer };
    fixture.sessions.set(fixture.id, session);
    S.delegateWorker.configure(fixture.deps);
    S.delegateWorker.retireWorkerOnExit(session);
    const updated = fixture.db.getWorkerSession(fixture.id);
    assert.equal(updated.terminal_status, 'failed');
    assert.equal(JSON.parse(updated.failure_json).code, 'ctm_restarted');
    assert.equal(JSON.parse(updated.runtime_json).generation, 1);
  });
});

// A hidden worker is never restored -- its startup_tasks row is
// retired after destroySession and BEFORE hidden_at is stamped.
test('hide awaits retireStartupTask(id) before stamping hidden_at; rows and report untouched', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth' });
      const sessions = new Map([[id, Object.assign(bindCold.makeWorkerSession(), { id })]]);
      const deps = bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] });
      const seen = [];
      deps.retireStartupTask = async (sid, label) => {
        seen.push({ sid, label, hiddenAtAtCall: db.getWorkerSession(sid).hidden_at });
        return { retired: true };
      };
      S.delegateWorker.configure(deps);
      const fakeNow = 1_700_000_000_000;
      const now = () => fakeNow;
      S.delegateWorker.retireWorkerLater(id, { hideAtMs: fakeNow + 1000, now });
      t.mock.timers.tick(1000);
      await bindCold.flushMicrotasks();
      assert.deepEqual(seen.map((c) => [c.sid, c.label, c.hiddenAtAtCall]), [[id, 'worker-retired', '']]);
      assert.notEqual(db.getWorkerSession(id).hidden_at, '');
    });
  } finally {
    S.delegateWorker._resetRetentionForTests && S.delegateWorker._resetRetentionForTests();
  }
});

for (const mode of ['returns-false', 'throws']) {
  test(`retireStartupTask ${mode} leaves hidden_at empty and re-arms +60s`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(console, 'warn', () => {});
    try {
      await bindCold.withTempDataDir(async (dataDir) => {
        const id = crypto.randomUUID();
        const db = bindCold.makeFakeDb();
        db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth' });
        const sessions = new Map([[id, Object.assign(bindCold.makeWorkerSession(), { id })]]);
        const deps = bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] });
        let calls = 0;
        deps.retireStartupTask = async () => {
          calls += 1;
          if (mode === 'throws') throw new Error('db-owner-down');
          return { retired: false };
        };
        S.delegateWorker.configure(deps);
        const fakeNow = 1_700_000_000_000;
        const now = () => fakeNow;
        S.delegateWorker.retireWorkerLater(id, { hideAtMs: fakeNow + 1000, now });
        t.mock.timers.tick(1000);
        await bindCold.flushMicrotasks();
        assert.equal(calls, 1);
        assert.equal(db.getWorkerSession(id).hidden_at, '');
        assert.equal(Date.parse(db.getWorkerSession(id).hide_at), fakeNow + 60_000);
      });
    } finally {
      S.delegateWorker._resetRetentionForTests && S.delegateWorker._resetRetentionForTests();
    }
  });
}

test('boot reconcile retires exactly the hidden workers\' tasks and filters them out', async () => {
  const { retireHiddenWorkerTasks } = require('../../../lib/session-create/hidden-worker-reconcile');
  const tasks = ['h1', 'h2', 'h3', 'plain', 'unhidden'].map((session_id) => ({ session_id }));
  const retired = [];
  const logs = [];
  let inFlight = 0, maxInFlight = 0;
  const out = await retireHiddenWorkerTasks({
    tasks,
    listHiddenIds: () => ['h1', 'h2', 'h3'],
    retire: async (id, label) => { retired.push([id, label]); inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise((r) => setImmediate(r)); inFlight -= 1; return { retired: true }; },
    log: (m) => logs.push(m),
  });
  assert.equal(maxInFlight, 3, 'retires run concurrently, not one after another');
  assert.deepEqual(retired, [['h1', 'hidden-worker-boot'], ['h2', 'hidden-worker-boot'], ['h3', 'hidden-worker-boot']]);
  assert.deepEqual(out.map((t) => t.session_id), ['plain', 'unhidden']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /retired 3 hidden worker startup task\(s\)/);
});

test('a retire that never resolves is bounded by ONE shared timeout', async () => {
  const { retireHiddenWorkerTasks } = require('../../../lib/session-create/hidden-worker-reconcile');
  const logs = [];
  const out = await retireHiddenWorkerTasks({
    tasks: [{ session_id: 'h1' }, { session_id: 'h2' }, { session_id: 'keep' }],
    listHiddenIds: () => ['h1', 'h2'],
    retire: () => new Promise(() => {}),
    log: (m) => logs.push(m),
    timeoutMs: 30,
  });
  // Returning at all proves the never-resolving retires were cut off by the shared timeout.
  assert.deepEqual(out.map((t) => t.session_id), ['keep']);
  assert.equal(logs.length, 0);
});

test('retireUnadoptedWorkerTasks retires only the un-adopted worker tasks and keeps adopted workers and non-workers', async () => {
  const { retireUnadoptedWorkerTasks } = require('../../../lib/session-create/hidden-worker-reconcile');
  const tasks = ['w1', 'w2', 'h1'].map((session_id) => ({ session_id }));
  const retired = [];
  const logs = [];
  const out = await retireUnadoptedWorkerTasks({
    tasks, adoptedIds: new Set(['w1']), listWorkerIds: () => ['w1', 'w2'],
    retire: async (id, label) => { retired.push([id, label]); return { retired: true }; },
    log: (m) => logs.push(m),
  });
  assert.deepEqual(out.map((t) => t.session_id), ['w1', 'h1']);
  assert.deepEqual(retired, [['w2', 'worker-not-relaunched']]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /retired 1 unadopted worker startup task\(s\)/);
});

test('an unreadable worker list returns the tasks unchanged; a rejecting retire still excludes the task', async () => {
  const { retireUnadoptedWorkerTasks } = require('../../../lib/session-create/hidden-worker-reconcile');
  const tasks = ['w2', 'h1'].map((session_id) => ({ session_id }));
  const warn = console.warn; console.warn = () => {};
  try {
    const same = await retireUnadoptedWorkerTasks({ tasks, adoptedIds: new Set(), listWorkerIds: () => { throw new Error('db down'); }, retire: async () => { throw new Error('unreached'); }, log: () => {} });
    assert.equal(same, tasks);
    const out = await retireUnadoptedWorkerTasks({ tasks, adoptedIds: new Set(), listWorkerIds: () => ['w2'], retire: async () => { throw new Error('boom'); }, log: () => {} });
    assert.deepEqual(out.map((t) => t.session_id), ['h1']);
  } finally { console.warn = warn; }
});

test('retireLostWorker stamps a non-terminal row failed/ctm_restarted and is a no-op once terminal', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const db = bindCold.makeFakeDb();
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map(), destroyCalls: [] }));
    const id = crypto.randomUUID();
    db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'route-lost' });
    assert.equal(S.delegateWorker.retireLostWorker(db.getWorkerSession(id)), true);
    const row = db.getWorkerSession(id);
    assert.equal(row.terminal_status, 'failed');
    assert.ok(row.terminal_at);
    assert.equal(JSON.parse(row.failure_json).code, 'ctm_restarted');
    const stamped = row.terminal_at;
    assert.equal(S.delegateWorker.retireLostWorker(db.getWorkerSession(id)), false, 'already terminal: no-op');
    assert.equal(db.getWorkerSession(id).terminal_at, stamped);
    assert.equal(S.delegateWorker.retireLostWorker(null), false);
  });
  S.delegateWorker._resetRetentionTimersForTest();
  S.admission._reset();
});

// Markers follow the session id.
test('stampWorkerMarkersForId re-arms a woken worker from its row so its exit takes the worker branch', async () => {
  const obs = require('../../../lib/session-create/worker-observability');
  await bindCold.withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = bindCold.makeFakeDb();
    db.insertWorkerSession({ ctm_session_id: id, parent_ctm_session_id: 'lead-1', agent: 'claude', route_alias: 'glm', model: 'glm-5' });
    const sessions = new Map();
    // A freshly built (woken) session object carries no markers.
    const woken = { id, _exitCode: 0, _workerTurnCounter: bindCold.makeWorkerSession()._workerTurnCounter };
    sessions.set(id, woken);
    assert.notEqual(woken.agentRole, 'worker');
    assert.equal(obs.stampWorkerMarkersForId(woken, { getWorkerSession: (x) => db.getWorkerSession(x) }), true);
    assert.equal(woken.agentRole, 'worker');
    assert.equal(woken._parentAgentSessionId, 'lead-1');
    assert.equal(woken._workerAlias, 'glm');
    assert.equal(woken.model_selected, 'glm-5');
    // The exit branch is gated on agentRole === 'worker' (server.js / response.js): now it retires.
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }));
    S.delegateWorker.retireWorkerOnExit(woken);
    assert.ok(db.getWorkerSession(id).terminal_at, 'terminal_at stamped on the woken worker exit');
    // A report_ready row nobody has
    // read is NOT schedulable -- only terminal_at is stamped here, so no deadline is armed. The read
    // that arms it is what the tests below (and tests/worker-delivered-by-read.test.js) pin.
    assert.equal(db.getWorkerSession(id).hide_at, '', 'report_ready + unread -> nothing scheduled yet');
  });
});

// ── Worker process exit truth: the incident's second
// half. For an hour CTM logged `[worker-retention] refusing to hide ab12cd34…: worker process is
// still alive; re-arming +60s` for a session whose adopted, handed-off PTY had reported its exit as
// `{exitCode:null, exitSource:'eof'}` -- the old read treated `_exitCode == null` as "running". With the exit
// EVENT recorded (the session carries `_processExited`), the hide proceeds and the read repair
// retires the row. The counterpart -- the same null code with NO exit event -- stays live and
// is asserted green by the existing 'a live process is never repaired' pin in init/05.js.
function exitedNullCodeSession(id) {
  const session = bindCold.makeWorkerSession(); // exitCode 0 by default; overridden to the incident shape
  session.id = id;
  session._exitCode = null;          // the handed-off PTY reported no code...
  session._exitSource = 'eof';       // ... and the exit event that recorded it
  session._processExited = true;
  return session;
}

test('a null-code exited worker is hidden, never refused as "still alive"', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args.map((a) => String(a)).join(' ')); });
  S.admission._reset();
  try {
    await bindCold.withTempDataDir(async (dataDir) => {
      const id = crypto.randomUUID();
      const reportPath = bindCold.writeReport(dataDir, id);
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', route_alias: 'anthropic-oauth', report_path: reportPath });
      const session = exitedNullCodeSession(id);
      const sessions = new Map([[id, session]]);
      const destroyCalls = [];
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls }));

      let fakeNow = 1_700_000_000_000;
      const now = () => fakeNow;
      // The exit branch stamps terminal_at. The deadline itself is a
      // READ signal, so the exit alone stamps nothing -- the lead's own read is what arms the hide.
      S.delegateWorker.retireWorkerOnExit(session, { now });
      assert.equal(db.getWorkerSession(id).terminal_status, 'report_ready');
      assert.equal(db.getWorkerSession(id).hide_at, '', 'an unread report_ready exit arms nothing');
      bindCold.markLeadSeen(db, id, { atMs: fakeNow });
      S.delegateWorker.rearmRetention(id, { now });
      fakeNow = Date.parse(db.getWorkerSession(id).hide_at);
      assert.ok(Number.isFinite(fakeNow), 'the read arms terminal_at + 1h');

      t.mock.timers.tick(fakeNow - 1_700_000_000_000);
      await bindCold.flushMicrotasks();
      assert.equal(destroyCalls.length, 1, 'the hide path ran for a null-code exit');
      assert.equal(destroyCalls[0].reason, 'worker-retired');
      assert.equal(sessions.has(id), false, 'the session left the live map');
      assert.deepEqual(
        warns.filter((w) => /worker process is still alive/.test(w)),
        [],
        'a null-code exit must never be called "still alive"',
      );
      assert.ok(db.getWorkerSession(id).hidden_at, 'the row is hidden');
    });
  } finally {
    S.delegateWorker._resetRetentionTimersForTest();
  }
});

test('repairExitedWorkerRow retires a null-code exited worker, and still refuses a live one', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const db = bindCold.makeFakeDb();
    const exitedId = crypto.randomUUID();
    const liveId = crypto.randomUUID();
    for (const id of [exitedId, liveId]) {
      db.insertWorkerSession({ ctm_session_id: id, generation: 1 });
      bindCold.writeReport(dataDir, id);
    }
    const exited = exitedNullCodeSession(exitedId);
    // The SAME null code without the exit event is a live worker -- exactly the shape every
    // earlier pin uses.
    const live = bindCold.makeWorkerSession({ exitCode: null });
    live.id = liveId;
    const sessions = new Map([[exitedId, exited], [liveId, live]]);
    S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions, destroyCalls: [] }));

    assert.equal(S.delegateWorker.repairExitedWorkerRow(exitedId), 'retired');
    assert.equal(S.delegateWorker.repairExitedWorkerRow(liveId), null, 'a live process is still never repaired');
    await S.delegateWorker._terminalJournalSettled();
    assert.equal(db.getWorkerSession(exitedId).terminal_status, 'report_ready');
    assert.ok(db.getWorkerSession(exitedId).terminal_at);
    assert.equal(db.getWorkerSession(liveId).terminal_at, '', 'the live row stays unstamped');
  });
});
// ── Final-review policy ──────────────────────────
// A `continuation:'re_review'` resume is the WARM reviewer's next round: it replaces ONLY the
// `Apply this correction: <message>` element of the resume prompt with the re-review text.
// Every other element of the prompt — and every other caller's prompt — stays byte-identical.

/** A review-profile recipe on the continuation fixture (the route-default-v1 basis a review
 *  recipe needs), with an optional pre-existing finalReviewId from an earlier round. */
function reviewRecipeFixture(dataDir, { finalReviewId = 'frv_round_1' } = {}) {
  const fixture = bindCold.makeContinuationFixture(dataDir);
  const row = fixture.db.rows.get(fixture.id);
  row.launch_json = JSON.stringify({
    ...JSON.parse(row.launch_json),
    workerProfile: 'review',
    capabilityBasis: 'route-default-v1',
    ...(finalReviewId ? { finalReviewId } : {}),
  });
  return fixture;
}

/** The continuation payload the final-review door hands the resume. */
const RE_REVIEW = {
  round: 2,
  diffPath: '/tmp/project/.ctm-checkpoint/final-abcdef123456.diff',
  mergeBase: 'a'.repeat(40),
  head: 'b'.repeat(40),
  deltaPath: '/tmp/project/.ctm-checkpoint/final-abcdef123456.delta.diff',
};

test('a re_review resume carries the reviewed prompt and NO "Apply this correction"', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = reviewRecipeFixture(dataDir);
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, {
      message: 'Re-review round 2 for head bbbbbbbb.',
      clientMessageId: 're-review:frv_round_2',
      workerProfile: 'review',
      parentAgentSessionId: 'lead-ctm-id',
      continuation: 're_review',
      reviewContinuation: RE_REVIEW,
      finalReviewId: 'frv_round_2',
    });

    assert.equal(result.accepted, true);
    assert.equal(result.generation, 2);
    const prompt = fixture.created[0].args.at(-1);

    // The two elements around it are untouched.
    assert.ok(prompt.startsWith('Continue the task from the immutable brief at /tmp/brief.md.'), 'the immutable-brief line is unchanged');
    assert.ok(prompt.includes(fixture.reportPath), 'the report path is still named');
    // The re-review element: the round, the NEW diff, merge-base..head and the delta — and no correction.
    assert.equal(prompt.includes('Apply this correction'), false, 'a reviewer is never told to apply a correction');
    assert.ok(prompt.includes('Round 2 of the same review.'), 'the round is named');
    assert.ok(prompt.includes(RE_REVIEW.diffPath), 'the NEW diff path is named');
    assert.ok(prompt.includes(RE_REVIEW.deltaPath), 'the round delta path is named');
    assert.ok(prompt.includes(RE_REVIEW.mergeBase) && prompt.includes(RE_REVIEW.head), 'merge-base..head are named');
    assert.ok(prompt.includes('For every finding id you raised before, give status fixed or persisting.'));
    assert.ok(prompt.includes(`End with the final-review-verdict block for head ${RE_REVIEW.head}.`));

    // The resume REWRITES the worker's launch record with the NEW review id, so the terminal
    // settle (_settleFinalReviewForWorker) settles THIS round's row, not round 1's.
    const recipe = JSON.parse(fixture.db.rows.get(fixture.id).launch_json);
    assert.equal(recipe.finalReviewId, 'frv_round_2', 'the launch record names the NEW review');
    assert.equal(recipe.workerProfile, 'review');
  });
  S.admission._reset();
});

test('an ORDINARY resume still ends with "Apply this correction" (the re-review text is not leaked)', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = bindCold.makeContinuationFixture(dataDir);
    S.delegateWorker.configure(fixture.deps);
    const result = await S.delegateWorker.resumeWorkerSession(fixture.id, {
      message: 'keep going', clientMessageId: 'ordinary-resume-1', parentAgentSessionId: 'lead-ctm-id',
    });
    assert.equal(result.accepted, true);
    const prompt = fixture.created[0].args.at(-1);
    assert.ok(prompt.includes('Apply this correction: keep going'), 'the ordinary correction element survives');
    assert.equal(prompt.includes('Round 2 of the same review.'), false, 'no re-review text on an ordinary resume');
    assert.equal(prompt.includes('For every finding id you raised before'), false);
  });
  S.admission._reset();
});

test('the continuation contract is validated BEFORE any state read or row write', async () => {
  S.admission._reset();
  await bindCold.withTempDataDir(async (dataDir) => {
    const fixture = reviewRecipeFixture(dataDir);
    S.delegateWorker.configure(fixture.deps);

    // An unknown continuation value.
    const unknown = await S.delegateWorker.resumeWorkerSession(fixture.id, {
      message: 'x', clientMessageId: 'bad-continuation-1', workerProfile: 'review',
      parentAgentSessionId: 'lead-ctm-id', continuation: 're_review_v2', reviewContinuation: RE_REVIEW,
    });
    assert.equal(unknown.accepted, false);
    assert.equal(unknown.code, 'continuation_invalid');

    // `re_review` on a non-review profile.
    const wrongProfile = await S.delegateWorker.resumeWorkerSession(fixture.id, {
      message: 'x', clientMessageId: 'bad-continuation-2', workerProfile: 'implementation',
      parentAgentSessionId: 'lead-ctm-id', continuation: 're_review', reviewContinuation: RE_REVIEW,
    });
    assert.equal(wrongProfile.accepted, false);
    assert.equal(wrongProfile.code, 'worker_profile_invalid');

    // `re_review` with no reviewContinuation payload.
    const missingPayload = await S.delegateWorker.resumeWorkerSession(fixture.id, {
      message: 'x', clientMessageId: 'bad-continuation-3', workerProfile: 'review',
      parentAgentSessionId: 'lead-ctm-id', continuation: 're_review',
    });
    assert.equal(missingPayload.accepted, false);
    assert.equal(missingPayload.code, 'review_continuation_required');

    // A malformed finalReviewId.
    const badReviewId = await S.delegateWorker.resumeWorkerSession(fixture.id, {
      message: 'x', clientMessageId: 'bad-continuation-4', workerProfile: 'review',
      parentAgentSessionId: 'lead-ctm-id', continuation: 're_review', reviewContinuation: RE_REVIEW,
      finalReviewId: '   ',
    });
    assert.equal(badReviewId.accepted, false);
    assert.equal(badReviewId.code, 'final_review_id_required');

    // `re_review` on a NON-review recipe (the launch record is the authority, not the caller's word):
    // the caller declares no profile, so the profile-change rule does not fire first and the
    // re-review-without-a-review-worker guard is the one that answers.
    const legacy = bindCold.makeContinuationFixture(dataDir);
    S.delegateWorker.configure(legacy.deps);
    const notReview = await S.delegateWorker.resumeWorkerSession(legacy.id, {
      message: 'x', clientMessageId: 'bad-continuation-5',
      parentAgentSessionId: 'lead-ctm-id', continuation: 're_review', reviewContinuation: RE_REVIEW,
    });
    assert.equal(notReview.accepted, false);
    assert.equal(notReview.code, 'worker_profile_invalid');

    // ...and a caller that DOES declare the review profile on a legacy recipe hits the pre-existing
    // profile-change refusal first — a re_review can never upgrade a worker's profile either.
    const notReviewDeclared = await S.delegateWorker.resumeWorkerSession(legacy.id, {
      message: 'x', clientMessageId: 'bad-continuation-6', workerProfile: 'review',
      parentAgentSessionId: 'lead-ctm-id', continuation: 're_review', reviewContinuation: RE_REVIEW,
    });
    assert.equal(notReviewDeclared.accepted, false);
    assert.equal(notReviewDeclared.code, 'worker_profile_downgrade');

    // Nothing was launched or written by any refused call.
    assert.equal(fixture.created.length, 0);
    assert.equal(legacy.created.length, 0);
    assert.equal(JSON.parse(fixture.db.rows.get(fixture.id).launch_json).finalReviewId, 'frv_round_1', 'the round-1 id is untouched');
  });
  S.admission._reset();
});

// ---------------------------------------------------------------------------------------------
// The sidebar's
// failed verdict must be reliable on EVERY frame that carries `workerTerminal`. The payload's
// `worker_failure` is a COLD-ONLY read (server/parts/44-session-payload.js
// `allowColdRead = !lightweight && !stormSafe`), and the session-list broadcast is always a
// lightweight pass — so on the sidebar's own frame `worker_failure` is null even for a worker the
// server settled `terminal_status === 'failed'`, which is how a failed worker came to be folded
// behind the lead's "N done" sub-toggle and chipped "Exited".
//
// The fix keeps the failure verdict in memory, stamped from the SAME durable row as the terminal
// marker (`_workerFailed`, beside `_workerTerminalAt`), and emits it as `meta.workerFailed`. The
// emission line itself is pinned in tests/worker-attention.test.js (this family's product reads are
// counted by init/05.js' input-ownership audit) and the client grouping in
// tests-integration/sidebar-worker-nesting.test.js.

test('markWorkerTerminal leaves the failed verdict in memory, beside the terminal marker', async () => {
  await bindCold.withTempDataDir(async (dataDir) => {
    const run = (terminalStatus, failure) => {
      const id = crypto.randomUUID();
      const db = bindCold.makeFakeDb();
      db.insertWorkerSession({ ctm_session_id: id, agent: 'claude' });
      const session = { agentRole: 'worker', id };
      S.delegateWorker.configure(bindCold.makeDeps({ dataDir, db, sessions: new Map([[id, session]]), destroyCalls: [] }));
      S.delegateWorker.markWorkerTerminal(id, { terminalStatus, ...(failure ? { failure } : {}), now: () => 1_700_000_000_000 });
      return { session, row: db.getWorkerSession(id) };
    };

    const failed = run('failed', {
      source: 'exit', class: 'stopped', code: 'worker_lead_stop', message: 'the lead stopped this worker',
      exit: { code: 143, signal: 'SIGTERM', kill_reason: 'worker_lead_stop' },
    });
    assert.equal(failed.row.terminal_status, 'failed');
    assert.equal(failed.session._workerTerminalAt, new Date(1_700_000_000_000).toISOString());
    // The sidebar's own frame is a lightweight pass that never reads the row, so the failed verdict
    // must already be in memory beside the terminal marker.
    assert.equal(failed.session._workerFailed, true, 'the terminal stamp leaves the failed verdict in memory');

    // A clean finish is terminal but NOT failed.
    assert.equal(run('report_ready').session._workerFailed, false, 'a report-ready worker is done, not failed');
    assert.equal(run('exited').session._workerFailed, false, 'a clean exit is done, not failed');
    // A `failed` status with no failure object at all is still failed (the row predicate's first arm).
    assert.equal(run('failed').session._workerFailed, true);
  });
});

test('a cold-restored worker derives workerFailed from its durable row (never from a cold payload read)', () => {
  const obs = require('../../../lib/session-create/worker-observability');
  const restored = (row) => obs.stampRestoredWorkerMarkers({}, { agent: 'claude', terminal_at: '', terminal_status: '', failure_json: '', ...row });

  const failed = restored({ terminal_at: '2026-11-29T00:00:00.000Z', terminal_status: 'failed', failure_json: JSON.stringify({ code: 'worker_lead_stop' }) });
  assert.equal(failed._workerTerminalAt, '2026-11-29T00:00:00.000Z');
  assert.equal(failed._workerFailed, true);
  // Each arm of the shared row predicate on its own.
  assert.equal(restored({ terminal_at: 'x', terminal_status: 'failed', failure_json: '' })._workerFailed, true);
  assert.equal(restored({ terminal_at: 'x', terminal_status: 'exited', failure_json: '{"class":"terminal"}' })._workerFailed, true);
  // '{}' is not a failure, and a live (never-terminal) restored worker is not failed.
  assert.equal(restored({ terminal_at: 'x', terminal_status: 'exited', failure_json: '{}' })._workerFailed, false);
  assert.equal(restored({ terminal_at: '', terminal_status: '', failure_json: '' })._workerFailed, false);

  // ONE predicate: the retention hide rule and the sidebar marker cannot disagree.
  assert.equal(S.delegateWorker.isFailedRow, obs.isFailedWorkerRow, 'the hide rule and the payload marker share one row predicate');
});
