'use strict';

// @test-inputs: ../bin/worker-context-ab.js

// The pilot driver's PLANNING and SUMMARY surfaces, exercised entirely IN PROCESS -- this file is in the
// unit tier, so it spawns no child process and starts no dev instance. `main(argv, io)` returns
// its exit code instead of calling `process.exit`, so `--plan` and the usage failures are
// asserted directly through in-memory sinks.
//
// The `--seed-route` surface adds the row -> camelCase payload mapping, the READ-ONLY
// primary read (injected handle), the dev Memda readiness poll, and the secret-never-logged
// property -- all with injected fetch/openDb/clock, so still no socket, no timer, no real brain.
//
// The pre-registered criterion under test:
//   an arm passes iff its acceptance pass count is >= its control's - 1
//   AND its median total context tokens <= 0.85 x the control median.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const ab = require('../bin/worker-context-ab');

// Fixture briefs. Ids only -- the driver never writes brief text anywhere.
const BRIEFS = ab.validateBriefs([
  { id: 'b1', briefPath: '/tmp/b1.md', baseCommit: 'aaaaaaa1', acceptance: ['node -e "0"'] },
  { id: 'b2', briefPath: '/tmp/b2.md', baseCommit: 'aaaaaaa2', acceptance: ['node -e "0"', 'node -e "0"'] },
]);
const ARMS = ['C0', 'C1', 'X0', 'X1'];

function writeBriefsFile(dir, docs) {
  const file = path.join(dir, 'briefs.json');
  fs.writeFileSync(file, JSON.stringify(docs), 'utf8');
  return file;
}

function sink() {
  let text = '';
  return { write: (chunk) => { text += String(chunk); }, get text() { return text; } };
}

// A result row as the driver writes it (aggregates only).
function row(arm, overrides = {}) {
  return {
    brief_id: 'b1', arm, agent: arm.startsWith('X') ? 'codex' : 'claude', base_commit: 'aaaaaaa1',
    status: 'report_ready', context_total_tokens: 100, context_peak_tokens: 50, compactions: 0,
    calls: 10, wall_ms: 1000, acceptance_passed: true, acceptance_commands: 1, acceptance_failed: 0,
    ...overrides,
  };
}

test('parseArmsList defaults to all four arms and rejects unknown names', () => {
  assert.deepEqual(ab.parseArmsList(''), ['C0', 'C1', 'X0', 'X1']);
  assert.deepEqual(ab.parseArmsList('C0, c1 ,x0'), ['C0', 'C1', 'X0']);
  // De-duplicated, order preserved.
  assert.deepEqual(ab.parseArmsList('X1,C0,X1'), ['X1', 'C0']);
  assert.throws(() => ab.parseArmsList('C2'), /unknown arm/);
});

test('arm env carries the Part-A knob values and nothing else', () => {
  assert.deepEqual(ab.ARMS.C0.env, {});
  assert.deepEqual(ab.ARMS.C1.env, { CTM_WORKER_CLAUDE_AUTOCOMPACT_PCT: '67' });
  assert.deepEqual(ab.ARMS.X0.env, {});
  assert.deepEqual(ab.ARMS.X1.env, { CTM_WORKER_CODEX_AUTOCOMPACT_TOKENS: '160000' });
  assert.equal(ab.ARMS.C0.agent, 'claude');
  assert.equal(ab.ARMS.X1.agent, 'codex');
});

test('validateBriefs rejects malformed documents', () => {
  assert.throws(() => ab.validateBriefs({}), /array/);
  assert.throws(() => ab.validateBriefs([]), /empty/);
  assert.throws(() => ab.validateBriefs([{ briefPath: '/x', baseCommit: 'a' }]), /id is required/);
  assert.throws(() => ab.validateBriefs([{ id: 'a', baseCommit: 'b' }]), /briefPath is required/);
  assert.throws(() => ab.validateBriefs([{ id: 'a', briefPath: '/x' }]), /baseCommit is required/);
  assert.throws(() => ab.validateBriefs([{ id: 'a', briefPath: '/x', baseCommit: 'b', acceptance: [''] }]), /acceptance/);
  assert.throws(() => ab.validateBriefs([{ id: 'a', briefPath: '/x', baseCommit: 'b' }, { id: 'a', briefPath: '/y', baseCommit: 'c' }]), /duplicated/);
});

test('planRuns is arm-major: every brief of one arm before the next arm', () => {
  const runs = ab.planRuns(BRIEFS, ARMS);
  assert.equal(runs.length, 2 * 4);
  assert.deepEqual(runs.map((r) => `${r.arm}/${r.briefId}`), [
    'C0/b1', 'C0/b2', 'C1/b1', 'C1/b2', 'X0/b1', 'X0/b2', 'X1/b1', 'X1/b2',
  ]);
  assert.deepEqual(runs.map((r) => r.index), [1, 2, 3, 4, 5, 6, 7, 8]);
  // Each run carries its own base commit, agent, env and acceptance list.
  const x1b2 = runs[7];
  assert.equal(x1b2.baseCommit, 'aaaaaaa2');
  assert.equal(x1b2.agent, 'codex');
  assert.deepEqual(x1b2.env, { CTM_WORKER_CODEX_AUTOCOMPACT_TOKENS: '160000' });
  assert.deepEqual(x1b2.acceptance, ['node -e "0"', 'node -e "0"']);
  // The env object is a copy: mutating one run cannot leak into the next.
  x1b2.env.CTM_WORKER_CODEX_AUTOCOMPACT_TOKENS = '1';
  assert.equal(ab.planRuns(BRIEFS, ARMS)[7].env.CTM_WORKER_CODEX_AUTOCOMPACT_TOKENS, '160000');
});

test('planRuns worktree paths are per (brief, arm) and under the given root', () => {
  const runs = ab.planRuns(BRIEFS, ['C0'], { worktreeRoot: '/wt' });
  assert.equal(runs[0].worktreePath, '/wt/ab-b1-C0');
  assert.equal(runs[1].worktreePath, '/wt/ab-b2-C0');
  // A brief id with path-hostile characters is defanged, never joined raw.
  const odd = ab.planRuns(ab.validateBriefs([{ id: '../x y', briefPath: '/x', baseCommit: 'a' }]), ['X1'], { worktreeRoot: '/wt' });
  assert.equal(odd[0].worktreePath, '/wt/ab-.._x_y-X1');
});

test('groupByArm returns arm groups in first-seen order', () => {
  const groups = ab.groupByArm(ab.planRuns(BRIEFS, ['X0', 'C0']));
  assert.deepEqual(groups.map((g) => g.arm), ['X0', 'C0']);
  assert.equal(groups[0].runs.length, 2);
  assert.ok(groups[0].runs.every((r) => r.arm === 'X0'));
});

test('shouldStop fires at and above the cap, never below', () => {
  assert.equal(ab.shouldStop(0, 600000000), false);
  assert.equal(ab.shouldStop(599999999, 600000000), false);
  assert.equal(ab.shouldStop(600000000, 600000000), true);
  assert.equal(ab.shouldStop(700000000, 600000000), true);
  assert.equal(ab.shouldStop(null, 600000000), false);
});

test('median averages the two middle values for an even count', () => {
  assert.equal(ab.median([5, 1, 3]), 3);
  assert.equal(ab.median([1, 2, 3, 4]), 2.5);
  assert.equal(ab.median([]), null);
  assert.equal(ab.median(['x', Number.NaN]), null);
});

test('summarize reports per-arm medians, acceptance passes and the pre-registered verdict', () => {
  const results = [
    // Control: 4 runs, medians 100 tokens, all passing.
    ...['b1', 'b2', 'b3', 'b4'].map((id, i) => row('C0', { brief_id: id, context_total_tokens: 80 + i * 20 })),
    // Treated: 4 runs, medians 80 tokens (80 <= 0.85 x 100), all passing.
    ...['b1', 'b2', 'b3', 'b4'].map((id, i) => row('C1', { brief_id: id, context_total_tokens: 60 + i * 20 })),
    // Codex control 200, treated 120 (120 <= 170), one acceptance failure.
    ...['b1', 'b2', 'b3', 'b4'].map((id, i) => row('X0', { brief_id: id, context_total_tokens: 180 + i * 20 })),
    ...['b1', 'b2', 'b3', 'b4'].map((id, i) => row('X1', { brief_id: id, context_total_tokens: 100 + i * 20, acceptance_passed: i !== 0 })),
  ];
  const summary = ab.summarize(results);
  assert.equal(summary.arms.C0.runs, 4);
  assert.equal(summary.arms.C0.median_context_tokens, 110);
  assert.equal(summary.arms.C0.acceptance_passes, 4);
  assert.equal(summary.arms.C1.median_context_tokens, 90);
  assert.equal(summary.arms.X1.acceptance_passes, 3);
  assert.deepEqual(summary.arms.C0.statuses, { report_ready: 4 });

  const c1 = summary.verdicts.find((v) => v.arm === 'C1');
  assert.equal(c1.control, 'C0');
  assert.equal(c1.acceptance_ok, true); // 4 >= 4 - 1
  assert.equal(c1.tokens_ok, true); // 90 <= 0.85 x 110
  assert.equal(c1.passed, true);

  const x1 = summary.verdicts.find((v) => v.arm === 'X1');
  assert.equal(x1.acceptance_ok, true); // 3 >= 4 - 1
  assert.equal(x1.tokens_ok, true); // 130 <= 0.85 x 230
  assert.equal(x1.passed, true);
});

test('summarize fails an arm that loses two acceptance runs or misses the token ratio', () => {
  const base = (arm, overrides) => ['b1', 'b2', 'b3', 'b4'].map((id) => row(arm, { brief_id: id, ...overrides }));
  const control = base('C0', { context_total_tokens: 100 });

  // Two acceptance failures: 2 < 4 - 1, so the arm fails even though tokens are halved.
  const twoFailures = base('C1', { context_total_tokens: 50, acceptance_passed: false }).map((r, i) => ({ ...r, acceptance_passed: i >= 2 }));
  let summary = ab.summarize([...control, ...twoFailures]);
  let c1 = summary.verdicts.find((v) => v.arm === 'C1');
  assert.equal(c1.acceptance_ok, false);
  assert.equal(c1.tokens_ok, true);
  assert.equal(c1.passed, false);

  // Tokens only 10 % better: above the 0.85 ratio, so the arm fails on tokens alone.
  const weakTokens = base('C1', { context_total_tokens: 95 });
  summary = ab.summarize([...control, ...weakTokens]);
  c1 = summary.verdicts.find((v) => v.arm === 'C1');
  assert.equal(c1.acceptance_ok, true);
  assert.equal(c1.tokens_ok, false);
  assert.equal(c1.token_ratio, 0.95);
  assert.equal(c1.passed, false);
});

test('summarize reports an incomplete pair as neither pass nor fail', () => {
  const summary = ab.summarize([row('C0'), row('C1'), row('X0')]);
  const x1 = summary.verdicts.find((v) => v.arm === 'X1');
  assert.equal(x1.passed, null);
  assert.equal(x1.reason, 'incomplete_arm');
});

test('--plan prints every run with its base commit, the per-arm env, and exits 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp3ab-plan-'));
  try {
    const briefsFile = writeBriefsFile(dir, [
      { id: 'b1', briefPath: '/tmp/b1.md', baseCommit: 'aaaaaaa1', acceptance: ['node -e "0"'] },
      { id: 'b2', briefPath: '/tmp/b2.md', baseCommit: 'aaaaaaa2', acceptance: ['node -e "0"'] },
    ]);
    const out = sink();
    const err = sink();
    const code = await ab.main(['--plan', '--briefs', briefsFile], { stdout: out, stderr: err });
    assert.equal(code, 0);
    assert.equal(err.text, '');
    assert.match(out.text, /plan: 8 runs \(4 arms\)/);
    assert.match(out.text, /C1 agent=claude env=\{"CTM_WORKER_CLAUDE_AUTOCOMPACT_PCT":"67"\}/);
    assert.match(out.text, /X1 agent=codex env=\{"CTM_WORKER_CODEX_AUTOCOMPACT_TOKENS":"160000"\}/);
    assert.match(out.text, /C0 b1 base=aaaaaaa1/);
    assert.match(out.text, /X1 b2 base=aaaaaaa2/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--plan honors --arms and rejects an unknown arm with exit 2', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp3ab-arms-'));
  try {
    const briefsFile = writeBriefsFile(dir, [
      { id: 'b1', briefPath: '/tmp/b1.md', baseCommit: 'aaaaaaa1', acceptance: [] },
    ]);
    const out = sink();
    const code = await ab.main(['--plan', '--briefs', briefsFile, '--arms', 'C0,C1'], { stdout: out, stderr: sink() });
    assert.equal(code, 0);
    assert.match(out.text, /plan: 2 runs \(2 arms\)/);

    const badErr = sink();
    const badCode = await ab.main(['--plan', '--briefs', briefsFile, '--arms', 'C9'], { stdout: sink(), stderr: badErr });
    assert.equal(badCode, 2);
    assert.match(badErr.text, /unknown arm "C9"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--run and --probe require their mandatory flags', async () => {
  const err = sink();
  assert.equal(await ab.main(['--run', '--briefs', '/nope.json', '--out', '/tmp/x.jsonl'], { stdout: sink(), stderr: err }), 2);
  assert.match(err.text, /--model is required/);

  const errOut = sink();
  assert.equal(await ab.main(['--run', '--briefs', '/nope.json', '--model', 'wire-x'], { stdout: sink(), stderr: errOut }), 2);
  assert.match(errOut.text, /--out <results.jsonl>/);

  const err2 = sink();
  assert.equal(await ab.main(['--probe'], { stdout: sink(), stderr: err2 }), 2);
  assert.match(err2.text, /--model is required/);

  const err3 = sink();
  assert.equal(await ab.main(['--run', '--briefs', '/nope.json', '--model', 'wire-x', '--out', '/tmp/x.jsonl', '--dev-port', '3456'], { stdout: sink(), stderr: err3 }), 2);
  assert.match(err3.text, /primary port/);

  const err4 = sink();
  assert.equal(await ab.main(['--nope'], { stdout: sink(), stderr: err4 }), 2);
  assert.match(err4.text, /unknown option/);
});

test('--probe refuses a primary port before any HTTP call', async () => {
  let fetched = 0;
  const err = sink();
  const code = await ab.main(['--probe', '--dev-port', '3457', '--model', 'wire-x'], { stdout: sink(), stderr: err }, {
    fetchImpl: async () => { fetched += 1; throw new Error('must not be called'); },
  });
  assert.equal(code, 2);
  assert.equal(fetched, 0);
  assert.match(err.text, /primary port/);
});

test('selectRoute honors servability first and reports whether the model is listed', () => {
  const routes = [
    { id: 'route-messages', routable: true, upstream_apis: ['anthropic-messages'], model_deployments: [{ wireModelId: 'wire-a' }] },
    { id: 'route-chat', routable: true, upstream_apis: ['openai-chat'], model_deployments: [{ wireModelId: 'wire-b' }] },
    // A routable route with no deployment metadata at all: production's own resolveRoute only
    // needs a servable alias, so the driver must fall back to it rather than refuse.
    { id: 'route-bare', routable: true, upstream_apis: ['openai-chat'] },
    { id: 'route-off', routable: false, upstream_apis: ['openai-chat'] },
  ];
  assert.deepEqual(ab.selectRoute(routes, { model: 'wire-a', agent: 'claude' }),
    { alias: 'route-messages', upstream_apis: ['anthropic-messages'], model_listed: true });
  assert.deepEqual(ab.selectRoute(routes, { model: 'wire-b', agent: 'codex' }),
    { alias: 'route-chat', upstream_apis: ['openai-chat'], model_listed: true });
  // No deployment lists this model: the first servable route still resolves, flagged unlisted.
  assert.deepEqual(ab.selectRoute(routes, { model: 'wire-x', agent: 'codex' }),
    { alias: 'route-chat', upstream_apis: ['openai-chat'], model_listed: false });
  // An unroutable route is never picked, and an anthropic-messages route cannot serve codex.
  assert.throws(() => ab.selectRoute([routes[3]], { model: 'wire-b', agent: 'codex' }), /no route/);
  assert.throws(() => ab.selectRoute([routes[0]], { model: 'wire-a', agent: 'codex' }), /no route/);
  // A bare routable route with no deployment metadata still resolves for either agent.
  assert.deepEqual(ab.selectRoute([routes[2]], { model: 'wire-x', agent: 'codex' }),
    { alias: 'route-bare', upstream_apis: ['openai-chat'], model_listed: false });
  // An explicit alias bypasses model matching but must exist and must be reported honestly.
  assert.deepEqual(ab.selectRoute(routes, { model: 'wire-x', route: 'route-chat' }),
    { alias: 'route-chat', upstream_apis: ['openai-chat'], model_listed: false });
  assert.throws(() => ab.selectRoute(routes, { model: 'wire-x', route: 'nope' }), /not in the dev instance's route feed/);
});

// Regression (found by a dry run): the health waiter's default sleep helper was a
// bare, undefined identifier, so every `--probe`/`--run` died with a ReferenceError before its
// first poll. The waiter is driven here with an injected clock and fetch -- no socket, no timer.
test('waitForHealth resolves its default sleep helper instead of a bare identifier', async () => {
  const seq = [0, 0, 100, 100];
  let i = 0;
  const now = () => seq[Math.min(i++, seq.length - 1)];
  let fetches = 0;
  await assert.rejects(
    () => ab.waitForHealth(4599, {
      timeoutMs: 10,
      pollMs: 1,
      now,
      fetchImpl: async () => { fetches += 1; return { status: 503, text: async () => 'down' }; },
    }),
    /never became healthy \(last: status 503\)/,
  );
  assert.equal(fetches, 1, 'one poll happened, so the sleep helper was reached and awaited');
});

test('contextFromStatus folds the display-only budget counters', () => {
  assert.deepEqual(ab.contextFromStatus({
    request_budget: { completedRequests: 12, context: { totalTokens: 1000, peakTokens: 400, lastTokens: 300, compactions: 2 } },
  }), { context_total_tokens: 1000, context_peak_tokens: 400, context_last_tokens: 300, compactions: 2, calls: 12 });
  assert.deepEqual(ab.contextFromStatus({}), {
    context_total_tokens: null, context_peak_tokens: null, context_last_tokens: null, compactions: null, calls: null,
  });
});

test('pickDevPort never returns a primary port or one whose dev pair hits the primary range', () => {
  for (let i = 0; i < 200; i += 1) {
    const port = ab.pickDevPort({ random: () => i / 200 });
    for (const primary of [3456, 3457, 3458, 3459]) {
      assert.notEqual(port, primary);
      assert.notEqual(port + 1, primary);
      assert.notEqual(port + 2, primary);
    }
  }
});

test('runAcceptance runs each command in the worktree and passes only when all exit 0', () => {
  const calls = [];
  const fakeRun = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { status: 0 }; };
  const all = ab.runAcceptance(['one', 'two'], '/wt', { run: fakeRun, env: { A: '1' } });
  assert.deepEqual(all, { commands: 2, failed: 0, passed: true });
  assert.equal(calls[0].cmd, 'bash');
  assert.deepEqual(calls[0].args, ['-lc', 'one']);
  assert.equal(calls[0].opts.cwd, '/wt');

  const oneFailed = ab.runAcceptance(['one', 'two'], '/wt', { run: (cmd, args) => ({ status: args[1] === 'two' ? 1 : 0 }) });
  assert.deepEqual(oneFailed, { commands: 2, failed: 1, passed: false });

  const none = ab.runAcceptance([], '/wt', { run: fakeRun });
  assert.deepEqual(none, { commands: 0, failed: 0, passed: false });
});

// --- --seed-route (pure mapping + the secret never reaches a log line) -------------------

test('primaryBrainPath prefers live-data when it exists and falls back to data', () => {
  assert.equal(ab.primaryBrainPath({ home: '/h', exists: () => true }), '/h/.memda/live-data/memda-brain.db');
  assert.equal(ab.primaryBrainPath({ home: '/h', exists: (file) => file.endsWith('/data/memda-brain.db') }), '/h/.memda/data/memda-brain.db');
  // Neither present: the documented fallback, never a random path.
  assert.equal(ab.primaryBrainPath({ home: '/h', exists: () => false }), '/h/.memda/data/memda-brain.db');
});

test('providerRowToPayload renames snake_case to the route camelCase and drops audit columns', () => {
  const payload = ab.providerRowToPayload({
    id: 'p1', name: 'modal', type: 'modal', base_url: 'https://gw.invalid/v1',
    api_key_encrypted: 'k-secret', custom_headers: '{"x-portkey-provider":"@modal"}',
    enabled: 1, created_at: 'x', updated_at: 'y', auth_method: 'api_key',
    ca_cert_pem: null, max_output_tokens: 4096, reasoning_field: null, reasoning_effort_default: 'low',
  });
  assert.deepEqual(payload, {
    id: 'p1', name: 'modal', type: 'modal', baseUrl: 'https://gw.invalid/v1',
    apiKeyEncrypted: 'k-secret', customHeaders: '{"x-portkey-provider":"@modal"}',
    enabled: 1, caCertPem: null, maxOutputTokens: 4096, reasoningField: null, reasoningEffortDefault: 'low',
  });
  // No snake_case key survives (the route's `...body` spread would silently drop it).
  assert.equal(Object.keys(payload).some((key) => key.includes('_')), false);
  // A disabled row maps to 0; a blank number maps to null, never NaN.
  assert.equal(ab.providerRowToPayload({ id: 'p', name: 'n', type: 't', enabled: 0, max_output_tokens: '' }).enabled, 0);
  assert.equal(ab.providerRowToPayload({ id: 'p', name: 'n', type: 't', max_output_tokens: '' }).maxOutputTokens, null);
});

test('registryRowToPayload carries only the registry route allowlist keys', () => {
  const payload = ab.registryRowToPayload({
    id: 'p1:m1', provider_id: 'p1', model_id: 'm1', display_name: 'M1', capabilities: '["chat"]',
    enabled: 1, max_context_tokens: 200000, max_output_tokens: 8192, speed_tier: 3,
    source: 'portkey', verification_status: 'live', last_seen_at: 'x', gateway_type: 'portkey', is_fine_tuned: 1,
  });
  assert.deepEqual(payload, {
    id: 'p1:m1', providerId: 'p1', modelId: 'm1', displayName: 'M1', capabilities: ['chat'],
    enabled: 1, maxContextTokens: 200000, maxOutputTokens: 8192, speedTier: 3,
    source: 'portkey', verificationStatus: 'live',
  });
  assert.equal(payload.lastSeenAt, undefined);
  assert.equal(payload.gatewayType, undefined);
  // A malformed capabilities blob seeds as [] rather than a bogus string.
  assert.deepEqual(ab.registryRowToPayload({ id: 'a', provider_id: 'p', model_id: 'm', display_name: 'd', capabilities: 'not json' }).capabilities, []);
});

test('readSeedRows returns no rows for an unknown provider and always closes the handle', () => {
  let closed = 0;
  const openDb = () => ({ prepare: () => ({ get: () => undefined, all: () => [] }), close: () => { closed += 1; } });
  assert.deepEqual(ab.readSeedRows({ providerId: 'nope', brainPath: '/x', openDb }), { provider: null, registry: [] });
  assert.equal(closed, 1);
});

test('seedRouteIntoInstance puts the key in the POST body and in NO log line', async () => {
  const SECRET = 'super-secret-provider-key-0123456789';
  const providerRow = {
    id: 'portkey-x', name: 'modal', type: 'modal', base_url: 'https://gw.invalid/v1',
    api_key_encrypted: SECRET, custom_headers: '{"x-portkey-provider":"@modal"}', enabled: 1,
  };
  const registryRow = {
    id: 'portkey-x:m1', provider_id: 'portkey-x', model_id: 'm1', display_name: 'm1', capabilities: '["chat"]', enabled: 1,
  };
  const openDb = () => ({
    prepare: (sql) => (sql.includes('model_registry') ? { all: () => [registryRow] } : { get: () => providerRow }),
    close: () => {},
  });
  const posts = [];
  const fetchImpl = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body) });
    return { status: 200, text: async () => '{"ok":true}' };
  };
  const logLines = [];
  const result = await ab.seedRouteIntoInstance({
    providerId: 'portkey-x', memdaPort: 4311, brainPath: '/primary.db', openDb, fetchImpl, log: (line) => logLines.push(line),
  });

  // The key IS sent, only in the provider POST body, and only under camelCase.
  assert.deepEqual(result, { provider_id: 'portkey-x', registry_rows: 1 });
  assert.equal(posts.length, 2);
  assert.match(posts[0].url, /:4311\/api\/models\/providers$/);
  assert.equal(posts[0].body.apiKeyEncrypted, SECRET);
  assert.match(posts[1].url, /:4311\/api\/models\/registry$/);
  assert.equal(JSON.stringify(posts[1].body).includes(SECRET), false);

  // The secret appears in NO log line the driver emitted.
  assert.ok(logLines.length >= 1);
  assert.equal(logLines.join('\n').includes(SECRET), false);
  assert.match(logLines.join('\n'), /seeded route "portkey-x"/);
});

test('seedRouteIntoInstance refuses an unknown provider and never echoes the key on failure', async () => {
  const SECRET = 'another-secret-abcdef';
  const openDb = () => ({ prepare: () => ({ get: () => ({ id: 'p', name: 'n', type: 'modal', api_key_encrypted: SECRET }), all: () => [] }), close: () => {} });
  const fetchImpl = async () => ({ status: 400, text: async () => '{"error":"bad"}' });
  await assert.rejects(
    () => ab.seedRouteIntoInstance({ providerId: 'p', memdaPort: 4311, brainPath: '/x', openDb, fetchImpl, log: () => {} }),
    (error) => error.message.includes('refused (400)') && !error.message.includes(SECRET),
  );
  await assert.rejects(
    () => ab.seedRouteIntoInstance({ providerId: 'missing', memdaPort: 4311, brainPath: '/x', openDb: () => ({ prepare: () => ({ get: () => undefined, all: () => [] }), close: () => {} }), fetchImpl, log: () => {} }),
    /not found in \/x/,
  );
});

test('waitForDevAdmin polls until the dev Memda admin answers, then stops', async () => {
  let calls = 0;
  const clock = { t: 0 };
  const ok = await ab.waitForDevAdmin(4311, {
    timeoutMs: 60_000, pollMs: 1,
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; },
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) throw new Error('ECONNREFUSED');
      return { status: 200, text: async () => '{"providers":[]}' };
    },
  });
  assert.equal(ok, true);
  assert.equal(calls, 3, 'two refused polls, then the answering one');

  await assert.rejects(
    () => ab.waitForDevAdmin(4311, {
      timeoutMs: 5, pollMs: 1, now: () => clock.t, sleep: async (ms) => { clock.t += ms; },
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    }),
    /never became reachable \(last: ECONNREFUSED\)/,
  );
});

test('--seed-route is parsed and reported for --run/--probe', async () => {
  const opts = ab.parseArgs(['--probe', '--dev-port', '4310', '--model', 'm', '--seed-route', 'portkey-x']);
  assert.equal(opts.seedRoute, 'portkey-x');
  // The flag is accepted by --run too (it is a no-op for --plan).
  const runOpts = ab.parseArgs(['--run', '--briefs', '/b.json', '--out', '/o.jsonl', '--model', 'm', '--seed-route', 'portkey-x']);
  assert.equal(runOpts.seedRoute, 'portkey-x');
  assert.equal(ab.parseArgs(['--plan', '--briefs', '/b.json']).seedRoute, '');
});

// ---------------------------------------------------------------------------------------
// The caller (a dev shell session), brief placement, and the delegate body.
// Still the unit tier: every socket, clock and process is injected/faked, so nothing here
// starts a dev instance or opens a real WebSocket.
// ---------------------------------------------------------------------------------------

// A pilot brief in the shape the 8 pilot briefs actually have: a literal ABSOLUTE report
// path under `## Report path`, plus prose that mentions the same path inline.
const PILOT_BRIEF = [
  '# WP-x: a pilot brief',
  '',
  'Nothing here may be rewritten: /home/example/.memda/data/worker-reports/abc.md mentioned inline.',
  '',
  '## Files owned',
  '',
  '- `src/x.js` (new)',
  '',
  '## Report path',
  '',
  '/home/example/.memda/data/worker-reports/abc.md',
  '',
  'The report contains: files changed.',
  '',
  '## Budget',
  '',
  'Budget: 128 provider requests per lease.',
  '',
].join('\n');

test('renderPilotBrief rewrites the Report path value and nothing else', () => {
  const out = ab.renderPilotBrief(PILOT_BRIEF);
  assert.ok(out.includes('## Report path\n\n{{report_path}}\n'));
  // Exactly one placeholder: the inline prose mention is not a declaration.
  assert.equal(out.split('{{report_path}}').length - 1, 1);
  assert.ok(out.includes('/home/example/.memda/data/worker-reports/abc.md mentioned inline.'));
  assert.ok(out.includes('- `src/x.js` (new)'));
  assert.ok(out.includes('## Budget'));
  // Line-for-line: only the declared path line changed.
  const before = PILOT_BRIEF.split('\n');
  const after = out.split('\n');
  assert.equal(before.length, after.length);
  const changed = before.map((line, i) => (line === after[i] ? null : i)).filter((i) => i !== null);
  assert.deepEqual(changed, [before.indexOf('/home/example/.memda/data/worker-reports/abc.md')]);
});

test('renderPilotBrief is idempotent, handles the labeled form, and skips briefs with no section', () => {
  const once = ab.renderPilotBrief(PILOT_BRIEF);
  assert.equal(ab.renderPilotBrief(once), once);

  const labeled = '# T\n\n## Report path\n\nReport path: /tmp/elsewhere.md\n\nDone.\n';
  assert.equal(ab.renderPilotBrief(labeled), '# T\n\n## Report path\n\nReport path: {{report_path}}\n\nDone.\n');

  const noSection = '# T\n\n## Files owned\n\n- `a.js`\n';
  assert.equal(ab.renderPilotBrief(noSection), noSection);

  // An absolute path in prose, outside the report section, is not a declaration.
  const prose = '# T\n\nSee /tmp/other.md for details.\n\n## Report path\n\n/tmp/r.md\n';
  assert.equal(ab.renderPilotBrief(prose), '# T\n\nSee /tmp/other.md for details.\n\n## Report path\n\n{{report_path}}\n');

  // A section value that is already the placeholder stays put (never doubled).
  const already = '# T\n\n## Report path\n\n{{report_path}}\n';
  assert.equal(ab.renderPilotBrief(already), already);
});

test('placeBriefInWorktree writes the rendered brief into the run worktree', () => {
  assert.equal(ab.briefPlacementPath('/w/ab-b1-C0'), path.join('/w/ab-b1-C0', ab.IN_WORKTREE_BRIEF_NAME));
  const writes = [];
  const dest = ab.placeBriefInWorktree({
    sourcePath: '/src/brief.md',
    worktreePath: '/w/ab-b1-C0',
    readFileSync: () => PILOT_BRIEF,
    writeFileSync: (file, text, opts) => { writes.push({ file, text, opts }); },
  });
  assert.equal(dest, path.join('/w/ab-b1-C0', '.ab-brief.md'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].file, dest);
  assert.equal(writes[0].opts.mode, 0o600);
  assert.ok(writes[0].text.includes('{{report_path}}'));
  assert.ok(!writes[0].text.includes('\n/home/example/.memda/data/worker-reports/abc.md\n'));
});

test('buildDelegateBody carries the caller id and can never carry a secret', () => {
  const body = ab.buildDelegateBody({
    briefPath: '/w/.ab-brief.md', cwd: '/w', agent: 'claude', model: 'wire-x', route: 'r1', parentAgentSessionId: 'sh-1',
  });
  assert.deepEqual(body, {
    brief_path: '/w/.ab-brief.md', cwd: '/w', agent: 'claude', model: 'wire-x',
    worker_profile: 'implementation', route: 'r1', parent_agent_session_id: 'sh-1',
  });
  // Omitted when absent -- `--caller none` sends no parent at all.
  const bare = ab.buildDelegateBody({ briefPath: '/w/.ab-brief.md', cwd: '/w', agent: 'claude', model: 'wire-x' });
  assert.equal('parent_agent_session_id' in bare, false);
  assert.equal('route' in bare, false);
  // Credentials are never copied in, even when a caller passes them.
  const json = JSON.stringify(ab.buildDelegateBody({
    briefPath: 'b', cwd: 'c', agent: 'a', model: 'm', parentAgentSessionId: 'p',
    token: 'leak', apiKey: 'leak', api_key: 'leak', authorization: 'Bearer leak', apiKeyEncrypted: 'leak',
  }));
  assert.doesNotMatch(json, /token|secret|api[_-]?key|authorization|bearer/i);
});

test('delegateRun sends the caller id in the JSON body and the bearer only in the header', async () => {
  let seen = null;
  const fetchImpl = async (url, init) => { seen = { url, init }; return { status: 201, text: async () => JSON.stringify({ ctm_session_id: 'w-1' }) }; };
  const out = await ab.delegateRun({
    ctmPort: 4321, token: 'tok', agent: 'claude', model: 'wire-x', route: 'r1',
    briefPath: '/w/.ab-brief.md', cwd: '/w', parentAgentSessionId: 'sh-1', fetchImpl,
  });
  assert.equal(out.ctm_session_id, 'w-1');
  assert.equal(seen.url, 'http://127.0.0.1:4321/api/sessions/delegate');
  assert.equal(seen.init.headers.authorization, 'Bearer tok');
  const body = JSON.parse(seen.init.body);
  assert.equal(body.parent_agent_session_id, 'sh-1');
  assert.equal(body.brief_path, '/w/.ab-brief.md');
  assert.doesNotMatch(seen.init.body, /tok/);
});

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.handlers = {};
    FakeSocket.last = this;
  }

  on(event, fn) { this.handlers[event] = fn; }

  send(raw) { this.sent.push(JSON.parse(raw)); }

  terminate() { this.terminated = true; }

  emit(msg) { if (this.handlers.message) this.handlers.message(Buffer.from(JSON.stringify(msg))); }

  emitError(error) { if (this.handlers.error) this.handlers.error(error); }
}

test('openShellSession does the CTM handshake and resolves the created shell session', async () => {
  const promise = ab.openShellSession({ ctmPort: 4321, cwd: '/w', WebSocketImpl: FakeSocket, id: 'sh-1' });
  const sock = FakeSocket.last;
  assert.equal(sock.url, 'ws://127.0.0.1:4321/');
  sock.emit({ type: 'hello', terminalProtocol: 3, appVersion: { assetEpoch: 'e1' } });
  assert.equal(sock.sent.length, 2);
  assert.equal(sock.sent[0].type, 'client-info');
  assert.equal(sock.sent[0].terminalProtocol, 3);
  assert.equal(sock.sent[0].assetEpoch, 'e1');
  // No `cmd`: the owner default shell is what makes this a non-worker caller.
  assert.deepEqual(sock.sent[1], { type: 'create', id: 'sh-1', cwd: '/w', label: 'wp3-ab-caller', cols: 120, rows: 40 });
  // A frame for another session must not settle this one.
  sock.emit({ type: 'created', id: 'someone-else' });
  sock.emit({ type: 'created', id: 'sh-1', cmd: '/bin/bash', agentType: 'shell' });
  const shell = await promise;
  assert.equal(shell.id, 'sh-1');
  assert.equal(shell.frame.agentType, 'shell');
  shell.close();
  assert.equal(sock.terminated, true);
});

test('openShellSession rejects a refusal frame and never leaves a timer behind', async () => {
  const promise = ab.openShellSession({ ctmPort: 1, cwd: '/w', WebSocketImpl: FakeSocket, id: 'sh-2' });
  FakeSocket.last.emit({ type: 'error', message: 'nope' });
  await assert.rejects(promise, /shell session refused/);
  assert.equal(FakeSocket.last.terminated, true);

  const socketError = ab.openShellSession({ ctmPort: 1, cwd: '/w', WebSocketImpl: FakeSocket, id: 'sh-3' });
  FakeSocket.last.emitError(new Error('ECONNREFUSED'));
  await assert.rejects(socketError, /ECONNREFUSED/);
});

test('closeShellSession DELETEs the dev session and never throws when the instance is gone', async () => {
  const calls = [];
  const ok = await ab.closeShellSession({
    ctmPort: 4399, sessionId: 's 1', token: 'tok',
    fetchImpl: async (url, init) => { calls.push({ url, init }); return { status: 204 }; },
  });
  assert.equal(ok, true);
  assert.equal(calls[0].url, 'http://127.0.0.1:4399/api/session?id=s%201');
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok');

  const dead = await ab.closeShellSession({ ctmPort: 4399, sessionId: 'x', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(dead, false);
  assert.equal(await ab.closeShellSession({ sessionId: '' }), false);
});

test('openRunCaller/closeRunCaller are no-ops for --caller none and injectable for shell', async () => {
  assert.equal(await ab.openRunCaller({ caller: 'none', ctmPort: 1, cwd: '/w' }), null);

  const seen = [];
  const shell = await ab.openRunCaller({
    caller: 'shell', ctmPort: 4321, cwd: '/w',
    deps: { openShellSession: async (args) => { seen.push(args); return { id: 'sh-1', close: () => { seen.push('closed'); } }; } },
  });
  assert.equal(shell.id, 'sh-1');
  assert.equal(seen[0].ctmPort, 4321);
  assert.equal(seen[0].cwd, '/w');
  assert.equal(seen[0].label, 'wp3-ab-caller');

  await ab.closeRunCaller({ shell, ctmPort: 4321, token: 't', deps: { closeShellSession: async (args) => { seen.push(args); return true; } } });
  assert.equal(seen[1].sessionId, 'sh-1');
  assert.equal(seen[2], 'closed');
  // A null caller tears down to nothing.
  await ab.closeRunCaller({ shell: null, ctmPort: 4321 });
});

test('addWorktree reclaims a leftover worktree at the same path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp3d-wt-'));
  const calls = [];
  const run = (cmd, args) => { calls.push([cmd, ...args].join(' ')); return { status: 0, stdout: '', stderr: '' }; };
  const materialized = [];
  const materializeDeps = (opts) => { materialized.push(opts); };
  try {
    const dirty = path.join(dir, 'ab-b1-C0');
    fs.mkdirSync(dirty, { recursive: true });
    fs.writeFileSync(path.join(dirty, 'leftover.txt'), 'x', 'utf8');
    ab.addWorktree({ repoRoot: dir, worktreePath: dirty, baseCommit: 'abc123', run, materializeDeps });
    assert.deepEqual(calls, [
      `git -C ${dir} worktree remove --force ${dirty}`,
      `git -C ${dir} worktree prune`,
      `git -C ${dir} worktree add --detach ${dirty} abc123`,
    ]);
    assert.equal(fs.existsSync(dirty), false);

    // A fresh path goes straight to `worktree add`.
    calls.length = 0;
    ab.addWorktree({ repoRoot: dir, worktreePath: path.join(dir, 'ab-b2-C0'), baseCommit: 'abc123', run, materializeDeps });
    assert.equal(calls.length, 1);
    assert.match(calls[0], /worktree add --detach/);
    // Every run worktree borrows node_modules from the live checkout (the pilot's
    // acceptance commands all died on "Cannot find module 'acorn'" without it).
    assert.deepEqual(materialized, [
      { source: dir, target: dirty },
      { source: dir, target: path.join(dir, 'ab-b2-C0') },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probeBriefText is a valid implementation brief with no absolute report path', () => {
  const text = ab.probeBriefText();
  assert.match(text, /## Files owned/);
  assert.match(text, /- `\.ab-probe-noop\.txt`/);
  assert.match(text, /## Report path\n\n\{\{report_path\}\}/);
  assert.equal(ab.renderPilotBrief(text), text);
});

test('--caller defaults to shell for --run and validates its values', () => {
  const run = ab.parseArgs(['--run', '--briefs', '/b.json', '--out', '/o.jsonl', '--model', 'm']);
  assert.equal(run.caller, 'shell');
  assert.equal(ab.parseArgs(['--run', '--briefs', '/b.json', '--out', '/o.jsonl', '--model', 'm', '--caller', 'none']).caller, 'none');
  assert.equal(ab.parseArgs(['--run', '--briefs', '/b.json', '--out', '/o.jsonl', '--model', 'm', '--caller', 'SHELL']).caller, 'shell');
  assert.throws(
    () => ab.parseArgs(['--probe', '--dev-port', '4310', '--model', 'm', '--caller', 'codex']),
    /--caller must be one of/,
  );
  // The probe reports the post-door refusal classification it used.
  assert.ok(ab.PROBE_CALLER_DOOR_CODES.has('caller_unresolved'));
  assert.equal(ab.PROBE_CALLER_DOOR_CODES.has('model_unknown'), false);
});

test('--dev-network defaults to live for --run and local-only for --probe', () => {
  // A --run exists to make real provider requests: dev.sh's BOUNDED allowlist, never
  // unrestricted egress. --probe keeps local-only so it spends nothing.
  assert.equal(ab.parseArgs(['--run', '--briefs', '/b.json', '--out', '/o.jsonl', '--model', 'm']).devNetwork, 'live');
  assert.equal(ab.parseArgs(['--probe', '--dev-port', '4310', '--model', 'm']).devNetwork, 'local-only');
  assert.equal(ab.parseArgs(['--run', '--briefs', '/b.json', '--out', '/o.jsonl', '--model', 'm', '--dev-network', 'local-only']).devNetwork, 'local-only');
  assert.throws(
    () => ab.parseArgs(['--run', '--briefs', '/b.json', '--out', '/o.jsonl', '--model', 'm', '--dev-network', 'open']),
    /--dev-network must be one of/,
  );
});

test('startDevInstance passes --live-network only in live mode, and keeps the bearer in env', () => {
  const calls = [];
  // The real repo root: dev.sh is resolved through the layout resolver (`BIN_DIR_NOT_FOUND` otherwise).
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const spawnImpl = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { stdout: null, stderr: null }; };
  ab.startDevInstance({ repoRoot, ctmPort: 4400, armEnv: {}, token: 'tok', network: 'live', spawnImpl });
  assert.deepEqual(calls[0].args.slice(1), ['--fresh', '--live-network']);
  assert.equal(calls[0].opts.env.CTM_TOKEN, 'tok');
  assert.equal(calls[0].opts.env.DEV_CTM_PORT, '4400');
  // dev.sh finds the plugin's gateway hosts through a BARE `node`, so the child's PATH must
  // start with this driver's own node directory (systemd's user manager has none).
  assert.equal(calls[0].opts.env.PATH.split(path.delimiter)[0], path.dirname(process.execPath));

  ab.startDevInstance({ repoRoot, ctmPort: 4401, armEnv: {}, token: 'tok', network: 'local-only', spawnImpl });
  assert.deepEqual(calls[1].args.slice(1), ['--fresh']);
  // Default is local-only: the flag is opt-in at this layer.
  ab.startDevInstance({ repoRoot, ctmPort: 4402, armEnv: {}, token: 'tok', spawnImpl });
  assert.deepEqual(calls[2].args.slice(1), ['--fresh']);
  // No logStream => no pipe at all. An undrained pipe hung the dev CTM in the
  // pilot (main thread blocked writing a full stdout socket).
  for (const call of calls) assert.deepEqual(call.opts.stdio, ['ignore', 'ignore', 'ignore']);
  // With a logStream the pipes exist AND are drained into it.
  const drained = [];
  const listeners = {};
  const stream = (name) => ({ on: (ev, fn) => { listeners[name] = fn; } });
  const spawnPiped = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { stdout: stream('out'), stderr: stream('err') }; };
  ab.startDevInstance({ repoRoot, ctmPort: 4403, armEnv: {}, token: 'tok', spawnImpl: spawnPiped, logStream: { write: (c) => drained.push(String(c)) } });
  assert.deepEqual(calls[3].opts.stdio, ['ignore', 'pipe', 'pipe']);
  listeners.out('a'); listeners.err('b');
  assert.deepEqual(drained, ['a', 'b']);
});

test('readTokenFile accepts a bare token or an export line and never returns an empty value', () => {
  assert.equal(ab.readTokenFile('/f', { readFileSync: () => 'export CTM_TOKEN=abc123\n' }), 'abc123');
  assert.equal(ab.readTokenFile('/f', { readFileSync: () => 'abc123\n' }), 'abc123');
  assert.equal(ab.readTokenFile('/f', { readFileSync: () => '# comment\n\n"quoted-tok"\n' }), 'quoted-tok');
  assert.throws(() => ab.readTokenFile('/f', { readFileSync: () => '\n# nothing\n' }), /holds no token/);
});

test('pollWorkerStatus retries a timed-out status read instead of failing the run', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n === 1) throw new Error('The operation was aborted due to timeout');
    if (n === 2) return { status: 503, text: async () => '{}' };
    return { status: 200, text: async () => JSON.stringify({ status: n >= 4 ? 'report_ready' : 'working' }) };
  };
  const out = await ab.pollWorkerStatus({ ctmPort: 4321, sessionId: 's1', fetchImpl, sleep: async () => {}, timeoutMs: 60_000 });
  assert.equal(out.status, 'report_ready');
  assert.equal(n, 4);
});

test('pollWorkerStatus throws only when no status was ever read by the deadline', async () => {
  let t = 0;
  const fetchImpl = async () => { throw new Error('down'); };
  await assert.rejects(
    ab.pollWorkerStatus({ ctmPort: 4321, sessionId: 's1', fetchImpl, sleep: async () => { t += 1000; }, now: () => t, timeoutMs: 3000 }),
    /down/,
  );
});

test('stopRunWorker posts worker-stop mode now with the caller and the bearer', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, init }); return { status: 200 }; };
  const ok = await ab.stopRunWorker({ ctmPort: 4321, token: 't0k', sessionId: 'w 1', parentAgentSessionId: 'sh1', fetchImpl });
  assert.equal(ok, true);
  assert.equal(seen[0].url, 'http://127.0.0.1:4321/api/sessions/w%201/worker-stop');
  assert.equal(seen[0].init.headers.authorization, 'Bearer t0k');
  assert.deepEqual(JSON.parse(seen[0].init.body).mode, 'now');
  assert.equal(JSON.parse(seen[0].init.body).parent_agent_session_id, 'sh1');
  assert.equal(await ab.stopRunWorker({ ctmPort: 4321, token: 't', sessionId: 'w', fetchImpl: async () => { throw new Error('gone'); } }), false);
});

test('removeDevDataDir deletes only the dev instance data dir and refuses primary ports', () => {
  const removed = [];
  assert.equal(ab.removeDevDataDir(6241, { rmSync: (dir, opts) => removed.push([dir, opts.recursive]) }), true);
  assert.deepEqual(removed, [['/tmp/memda-dev-6241', true]]);
  for (const port of [3456, 3457, 3458, 3459]) assert.throws(() => ab.devDataDirFor(port), /primary port/);
});
