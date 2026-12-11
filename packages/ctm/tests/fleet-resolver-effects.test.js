'use strict';

// @test-inputs: ../lib/fleet-resolver-effects.js ../lib/fleet-resolver.js ../lib/fleet-resolver-tick.js ../lib/agent-capabilities.js ../server.js ../server/

// The resolver's effects — the brief rides the launch argv, and no queue lane is left.
//
//   createSession → `args = [...queue-policy --model argv, prompt]` with the brief LAST and
//           no bare `--`; an empty prompt is a typed `prompt_required` refusal; a session that
//           never appears is `session_start_failed`; an unsupported agent and a caller-supplied
//           mismatching model/argv are typed refusals BEFORE any side effect.
//   The three resolver lib files name no queue/nudge identifier (grep guard; the
//           queue engine writes text and never Enter).
//   resolvePick: an automatic queue resolver's model is the QUEUE POLICY for its agent —
//           claude → `claude-opus-5-5`, codex → `gpt-6.1-sol` (source `queue_policy`) — and NOT the
//           delegate/default pick (the owner rule). A stored Sonnet native pick, a routed
//           pick, a pick with no model and a missing pick all fold into that same answer; an agent
//           with no policy model is a typed `resolver_agent_unsupported` refusal. The preference is
//           never even read, and `createSession` launches the NORMALIZED agent.
//
// No fs writes, no child processes, no `process.env`: every server function is a stub.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createResolverEffects } = require('../lib/fleet-resolver-effects');

const BRIEF = "You are this box's fleet-sync resolver. Job job-1: local main aaaa and origin/main bbbb\n";
const LIB = path.join(__dirname, '..', 'lib');

/** Recording stubs for every server function createResolverEffects touches. */
function fakeServer(overrides = {}) {
  const created = [];
  const dispatches = [];
  const server = {
    randomUUID: () => 'sess-uuid-1',
    prepareCreatedSessionWorkspace: async () => ({ cwd: '/wt/sync-origin-bbbbbbbbbbbb', branch: 'w' }),
    resolveSubagentPick: async () => ({ kind: 'none', reason: 'vendor' }),
    handleCreatePrepared: async (ws, msg) => { created.push([ws, msg]); },
    getSession: (id) => (id === 'sess-uuid-1' ? { id } : null),
    mobileNotifications: { notifyWaitingInput: (event) => ({ event }) },
    dispatchMobileNotification: (promise) => { dispatches.push(promise); },
  };
  Object.assign(server, overrides);
  return { server, created, dispatches };
}

// --- The brief is the positional prompt operand -------------------------------------------

test('createSession launches claude on the queue policy model, brief LAST, no bare `--`', async () => {
  const { server, created } = fakeServer();
  const effects = createResolverEffects(server);

  const out = await effects.createSession({
    cwd: '/wt/sync-origin-bbbbbbbbbbbb',
    agent: 'claude',
    model: 'claude-opus-5-5',
    title: 'fleet-sync: resolve bbbbbbbbbbbb',
    argv: ['--model', 'claude-opus-5-5'],
    prompt: BRIEF,
  });

  assert.deepEqual(out, { sessionId: 'sess-uuid-1' });
  assert.equal(created.length, 1, 'exactly one prepared create');
  const [ws, msg] = created[0];
  assert.equal(ws, null, 'the same `handleCreatePrepared(null, …)` best-of uses');
  assert.deepEqual(msg, {
    id: 'sess-uuid-1',
    title: 'fleet-sync: resolve bbbbbbbbbbbb',
    label: 'fleet-sync: resolve bbbbbbbbbbbb',
    titleIntent: 'default',
    cmd: 'claude',
    args: ['--model', 'claude-opus-5-5', BRIEF],
    cwd: '/wt/sync-origin-bbbbbbbbbbbb',
    agentType: 'claude',
    model_id: 'claude-opus-5-5',
  });
  assert.equal(msg.args[msg.args.length - 1], BRIEF, 'the brief is the LAST element');
  assert.ok(!msg.args.includes('--'), 'never a bare `--` (resolve-launch-params.js:327 declines its hook otherwise)');
  assert.equal(msg.args.filter((a) => a === '--model').length, 1, 'exactly one --model flag — never a duplicate');
});

test('createSession rebuilds argv from the queue policy (codex → gpt-6.1-sol)', async () => {
  const { server, created } = fakeServer();
  const effects = createResolverEffects(server);

  await effects.createSession({ cwd: '/wt', agent: 'codex', model: '', title: 't', prompt: BRIEF });
  assert.deepEqual(created[0][1].args, ['--model', 'gpt-6.1-sol', BRIEF], 'the queue policy model, not the CLI default');
  assert.equal(created[0][1].model_id, 'gpt-6.1-sol', 'metadata and argv agree');
  assert.ok(!created[0][1].args.includes('--'));

  // A caller that hands in NOTHING (no model, no argv) still gets the policy model on argv — the
  // session is never launched on the CLI's own default by omission.
  const bare = fakeServer();
  await createResolverEffects(bare.server).createSession({ cwd: '/wt', agent: 'claude', title: 't', prompt: BRIEF });
  assert.deepEqual(bare.created[0][1].args, ['--model', 'claude-opus-5-5', BRIEF]);
  assert.equal(bare.created[0][1].model_id, 'claude-opus-5-5');

  // A caller that names the RIGHT model in codex's short spelling is accepted, and the canonical
  // long-form argv is what is launched (the argv is rebuilt, never passed through).
  const short = fakeServer();
  await createResolverEffects(short.server).createSession({ cwd: '/wt', agent: 'codex', model: 'gpt-6.1-sol', title: 't', argv: ['-m', 'gpt-6.1-sol'], prompt: BRIEF });
  assert.deepEqual(short.created[0][1].args, ['--model', 'gpt-6.1-sol', BRIEF], 'one canonical --model flag, prompt last');
  assert.equal(short.created[0][1].model_id, 'gpt-6.1-sol');
});

test('createSession refuses a supplied model/argv that is not the queue policy model', async () => {
  const cases = [
    ['a Sonnet model id', { model: 'claude-sonnet-4-5' }],
    ['a Sonnet argv', { model: '', argv: ['--model', 'claude-sonnet-4-5'] }],
    ['a routed argv', { model: '', argv: ['--model', 'gpt-5'] }],
    ['an = form argv', { model: '', argv: ['--model=claude-sonnet-4-5'] }],
    ['a short flag argv', { model: '', argv: ['-m', 'claude-sonnet-4-5'] }],
    ['a short = form argv', { model: '', argv: ['-m=gpt-5'] }],
  ];
  for (const [label, extra] of cases) {
    const { server, created } = fakeServer();
    const effects = createResolverEffects(server);
    await assert.rejects(
      () => effects.createSession({ cwd: '/wt', agent: 'claude', title: 't', prompt: BRIEF, ...extra }),
      (error) => error.code === 'resolver_model_not_allowed',
      `${label} must be refused rather than launched`,
    );
    assert.equal(created.length, 0, `${label}: refused before the side effect`);
  }
});

test('createSession refuses an agent with no queue policy model (before any side effect)', async () => {
  for (const agent of ['gemini', 'opencode', 'dsh', 'nonsense', '']) {
    const { server, created } = fakeServer();
    const effects = createResolverEffects(server);
    await assert.rejects(
      () => effects.createSession({ cwd: '/wt', agent, model: '', title: 't', argv: [], prompt: BRIEF }),
      (error) => error.code === 'resolver_agent_unsupported',
      `agent ${JSON.stringify(agent)} has no approved queue model`,
    );
    assert.equal(created.length, 0, `agent ${JSON.stringify(agent)}: refused before the side effect`);
  }
});

test('an empty prompt is a typed `prompt_required` refusal (no session is created)', async () => {
  const { server, created } = fakeServer();
  const effects = createResolverEffects(server);

  for (const prompt of ['', null, undefined]) {
    await assert.rejects(
      () => effects.createSession({ cwd: '/wt', agent: 'claude', model: '', title: 't', argv: ['--model', 'claude-opus-5-5'], prompt }),
      (error) => error.code === 'prompt_required',
      `prompt ${JSON.stringify(prompt)} must be refused`,
    );
  }
  assert.equal(created.length, 0, 'a refused create never reaches handleCreatePrepared');
});

// One shared argv shape — the brief goes through lib/agent-capabilities.js's
// `launchPromptArgv`, so its safety rule applies to the resolver too. (A resolver brief
// starts with "You are", so the real one always passes.)
test('an argv-unsafe brief is refused by the shared launch-prompt helper', async () => {
  const { server, created } = fakeServer();
  const effects = createResolverEffects(server);
  for (const prompt of ['update', '--model opus', '']) {
    await assert.rejects(
      () => effects.createSession({ cwd: '/wt', agent: 'claude', model: '', title: 't', argv: [], prompt }),
      (error) => error.code === (prompt === '' ? 'prompt_required' : 'prompt_not_argv_safe'),
      `prompt ${JSON.stringify(prompt)} must be refused`,
    );
  }
  assert.equal(created.length, 0, 'a refused brief never reaches handleCreatePrepared');
});

test('a session that never appears is `session_start_failed`', async () => {
  const { server } = fakeServer({ getSession: () => null });
  const effects = createResolverEffects(server);
  await assert.rejects(
    () => effects.createSession({ cwd: '/wt', agent: 'claude', model: '', title: 't', argv: [], prompt: BRIEF }),
    (error) => error.code === 'session_start_failed',
  );
});

// --- resolvePick → argv -------------------------------------------------------------------

test('claude always resolves to the queue policy model — no preference can change it', async () => {
  const reads = [];
  const cases = [
    ['a Sonnet native pick', async () => ({ kind: 'native', model: 'claude-sonnet-4-5', source: 'session' })],
    ['an Opus native pick', async () => ({ kind: 'native', model: 'claude-opus-4-5', source: 'session' })],
    ['kind none', async () => ({ kind: 'none', reason: 'vendor' })],
    ['a routed pick', async () => ({ kind: 'routed', model: 'gpt-5', routeId: 'r', alias: 'a', source: 'session' })],
    ['a native pick with no model', async () => ({ kind: 'native', model: '', source: 'session' })],
    ['a preference read that would throw', async () => { throw new Error('Memda read failed'); }],
  ];
  for (const [label, preference] of cases) {
    const { server } = fakeServer({
      resolveSubagentPick: async (...args) => { reads.push([label, ...args]); return preference(); },
    });
    const effects = createResolverEffects(server);
    assert.deepEqual(
      await effects.resolvePick({ agent: 'claude' }),
      { model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'] },
      `${label}: the queue policy wins — a Sonnet resolver can never be started`,
    );
  }
  assert.deepEqual(reads, [], 'the delegate preference is never read: no Memda read can delay or change a queue launch');
});

test('codex always resolves to gpt-6.1-sol, and an unknown agent is a typed refusal', async () => {
  const reads = [];
  const codexCases = [
    ['no pick', async () => ({ kind: 'none', reason: 'vendor' })],
    ['a native pick', async () => ({ kind: 'native', model: 'gpt-5.6-terra', source: 'session' })],
    ['a routed pick', async () => ({ kind: 'routed', model: 'gpt-5', routeId: 'r', alias: 'a', source: 'session' })],
    ['a preference read that would throw', async () => { throw new Error('Memda read failed'); }],
  ];
  for (const [label, preference] of codexCases) {
    const { server } = fakeServer({
      resolveSubagentPick: async (...args) => { reads.push([label, ...args]); return preference(); },
    });
    const effects = createResolverEffects(server);
    assert.deepEqual(
      await effects.resolvePick({ agent: 'codex' }),
      { model: 'gpt-6.1-sol', source: 'queue_policy', argv: ['--model', 'gpt-6.1-sol'] },
      `${label}: codex launches sol`,
    );
  }
  assert.deepEqual(reads, [], 'codex never reads the delegate preference either');
  const { server } = fakeServer();
  const effects = createResolverEffects(server);
  for (const agent of ['gemini', 'opencode', 'nonsense', '', undefined]) {
    await assert.rejects(
      () => effects.resolvePick({ agent }),
      (error) => error.code === 'resolver_agent_unsupported',
      `agent ${JSON.stringify(agent)} has no approved queue model — no silent default`,
    );
  }
  await assert.rejects(
    () => effects.resolvePick(),
    (error) => error.code === 'resolver_agent_unsupported',
    'a missing agent is refused too',
  );
});

test('the agent is normalized before the policy lookup (aliases and case fold)', async () => {
  const effects = createResolverEffects(fakeServer().server);
  assert.equal((await effects.resolvePick({ agent: 'claude-code' })).model, 'claude-opus-5-5');
  assert.equal((await effects.resolvePick({ agent: 'Codex' })).model, 'gpt-6.1-sol');
});

test('resolvePick needs no server at all — no preference read is on the launch path', async () => {
  const bare = createResolverEffects({});   // no resolveSubagentPick, no Memda, nothing
  assert.deepEqual(await bare.resolvePick({ agent: 'claude' }), {
    model: 'claude-opus-5-5', source: 'queue_policy', argv: ['--model', 'claude-opus-5-5'],
  });
  assert.deepEqual(await bare.resolvePick({ agent: 'codex' }), {
    model: 'gpt-6.1-sol', source: 'queue_policy', argv: ['--model', 'gpt-6.1-sol'],
  });
});

test('a stored Sonnet preference is never read, and never reaches the launch', async () => {
  let calls = 0;
  const { server } = fakeServer({
    resolveSubagentPick: async () => { calls += 1; return { kind: 'native', model: 'claude-sonnet-4-5', source: 'session' }; },
  });
  const effects = createResolverEffects(server);
  const pick = await effects.resolvePick({ agent: 'claude' });
  assert.equal(calls, 0, 'the resolver does not read the delegate pick at all (no Memda latency, no outage dependence)');
  assert.equal(pick.model, 'claude-opus-5-5', 'the stored Sonnet preference is launched nowhere');
  assert.ok(!JSON.stringify(pick).includes('sonnet'), 'no trace of the delegate pick survives into the launch');
});

test('createSession launches the NORMALIZED agent, never the alias it was handed', async () => {
  const cases = [
    ['claude-code', 'claude', 'claude-opus-5-5'],
    ['Claude', 'claude', 'claude-opus-5-5'],
    ['Codex', 'codex', 'gpt-6.1-sol'],
    ['codex-cli', 'codex', 'gpt-6.1-sol'],
  ];
  for (const [alias, agent, model] of cases) {
    const { server, created } = fakeServer();
    const effects = createResolverEffects(server);
    await effects.createSession({ cwd: '/wt', agent: alias, title: 't', prompt: BRIEF });
    const msg = created[0][1];
    assert.equal(msg.cmd, agent, `${alias}: cmd is the executable CTM runs, not the alias`);
    assert.equal(msg.agentType, agent, `${alias}: agentType matches cmd`);
    assert.deepEqual(msg.args, ['--model', model, BRIEF], `${alias}: the policy argv plus the brief`);
    assert.equal(msg.model_id, model);
  }
});

// --- No queue/nudge identifier is left in the resolver lib files ---------------------------

test('the resolver lib files name no queue/node-nudge identifier', () => {
  const files = ['fleet-resolver-effects.js', 'fleet-resolver.js', 'fleet-resolver-tick.js'];
  const forbidden = ['queueEngine', 'queuePrompt', 'createQueue', 'nudge_resync'];
  for (const file of files) {
    const source = fs.readFileSync(path.join(LIB, file), 'utf8');
    for (const token of forbidden) {
      assert.ok(!source.includes(token), `${file} must not reference \`${token}\``);
    }
  }
});

// The queue lane is gone, so server.js must stop handing the resolver a
// queue engine it never reads (fleet-resolver-effects.js:47 reads only the names it calls).
test('server.js no longer passes queueEngine to createResolverEffects', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('createResolverEffects({');
  assert.ok(start >= 0, 'server.js must still build the resolver effects');
  const end = source.indexOf('fleetApi.register();', start);
  assert.ok(end > start, 'the effects call must be a single statement before fleetApi.register()');
  const call = source.slice(start, end);
  assert.ok(!call.includes('queueEngine'), 'the resolver effects take no queue engine');
  // The effects still receive the dependencies needed to prepare and launch a resolver.
  // The three red-fixer deps are passed on the SAME call, so no second wiring exists.
  for (const name of ['prepareCreatedSessionWorkspace', 'handleCreatePrepared', 'getSession', 'mobileNotifications', 'dispatchMobileNotification', 'randomUUID', 'statusLedgerVerdict', 'readSessionSpend', 'closeSessionByOwner']) {
    assert.ok(call.includes(`${name}:`) || call.includes(`${name},`), `${name} must still be passed`);
  }
});

// The three facts the
// queue-owned fixer reads — is the session idle, what has it spent, close it — and the ONE typed refusal
// (`resolver_effect_unwired`) a half-wired box gets instead of a silent `false`/`0`.
test('sessionIdle is the drain\'s own status-ledger idle predicate', () => {
  const verdicts = [];
  const effects = createResolverEffects({
    getSession: (id) => (id === 'sess-live' ? { id } : null),
    statusLedgerVerdict: (session, now) => { verdicts.push([session, now]); return { status: 'idle' }; },
  });
  assert.equal(effects.sessionIdle('sess-live'), true);
  assert.equal(verdicts.length, 1);
  assert.deepEqual(verdicts[0][0], { id: 'sess-live' }, 'the session object the map holds, not the id');
  assert.ok(Number.isFinite(verdicts[0][1]), `the verdict is read at a millisecond instant: ${verdicts[0][1]}`);

  for (const status of ['busy', 'stalled', 'waiting', '']) {
    assert.equal(
      createResolverEffects({ getSession: () => ({ id: 'x' }), statusLedgerVerdict: () => ({ status }) }).sessionIdle('x'),
      false,
      `status ${JSON.stringify(status)} is not idle`,
    );
  }
  // An unknown session is false, never a throw: `sessionAlive` is what ends a gone fixer.
  assert.equal(createResolverEffects({ getSession: () => null, statusLedgerVerdict: () => ({ status: 'idle' }) }).sessionIdle('gone'), false);
  assert.equal(createResolverEffects({ getSession: () => ({ id: 'x' }), statusLedgerVerdict: () => null }).sessionIdle('x'), false);
});

test('sessionSpend reads the usage ledger for the one session, and a stale read is marked', async () => {
  const reads = [];
  const effects = createResolverEffects({
    readSessionSpend: async (args) => {
      reads.push(args);
      return {
        as_of: '2026-11-15T00:00:00.000Z',
        total_usd: 1.5,
        calls: 93,
        newest_ts: null,
        stale: false,
        by_session: { 'sess-fixer': { usd: 1.25, calls: 93, mean_ctx_k: 1, peak_ctx_k: 2, newest_ts: null } },
      };
    },
  });
  assert.deepEqual(await effects.sessionSpend('sess-fixer'), { calls: 93, costMicros: 1250000 });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].sinceMs, 0, 'the whole ledger window: an attempt is minutes old');
  assert.deepEqual(reads[0].sessionIds, ['sess-fixer']);
  assert.ok(Number.isFinite(reads[0].nowMs));

  // A failed read is a stale reading, never a silent zero the cap would act on.
  const stale = createResolverEffects({ readSessionSpend: async () => ({ total_usd: null, calls: 0, stale: true, by_session: {} }) });
  assert.deepEqual(await stale.sessionSpend('sess-fixer'), { calls: 0, costMicros: 0, stale: true });
  // An answer with no row for the session is 0 calls, not NaN.
  const empty = createResolverEffects({ readSessionSpend: async () => ({ total_usd: 0, calls: 0, stale: false, by_session: {} }) });
  assert.deepEqual(await empty.sessionSpend('sess-fixer'), { calls: 0, costMicros: 0 });
});

test('closeSession goes through the server\'s one owner close path', async () => {
  const calls = [];
  const effects = createResolverEffects({
    closeSessionByOwner: async (id, opts) => { calls.push([id, opts]); return { ok: true }; },
  });
  assert.deepEqual(await effects.closeSession('sess-fixer'), { ok: true });
  assert.deepEqual(calls, [['sess-fixer', { reason: 'red_fixer_done', source: 'fleet-resolver' }]],
    'the default reason is unchanged (the red fixer path keeps its label); the static source is added');
  // Changed signature: the REAPER names its own reason (`oneoff_<state>`), and an empty one
  // falls back rather than writing a blank label into the transcript.
  await effects.closeSession('sess-oneoff', { reason: 'oneoff_landed' });
  await effects.closeSession('sess-oneoff', { reason: '   ' });
  await effects.closeSession('sess-oneoff', {});
  assert.deepEqual(calls.slice(1), [
    ['sess-oneoff', { reason: 'oneoff_landed', source: 'fleet-resolver' }],
    ['sess-oneoff', { reason: 'red_fixer_done', source: 'fleet-resolver' }],
    ['sess-oneoff', { reason: 'red_fixer_done', source: 'fleet-resolver' }],
  ]);
  // The CALLER may name itself in the same opt-through signature — the one-off reaper
  // passes `oneoff-reaper`, and the adapter forwards it (the reason is never overwritten).
  await effects.closeSession('sess-oneoff', { reason: 'oneoff_landed', source: 'oneoff-reaper' });
  assert.deepEqual(calls.at(-1), ['sess-oneoff', { reason: 'oneoff_landed', source: 'oneoff-reaper' }],
    'a caller-supplied source is forwarded, so one close path still names its own pass');
  // The source is a LABEL, so only a real string is one — a malformed value must fall
  // back to this adapter's default rather than being stringified into `'[object Object]'`.
  await effects.closeSession('sess-malformed', { source: { not: 'a label' } });
  assert.deepEqual(calls.at(-1), ['sess-malformed', { reason: 'red_fixer_done', source: 'fleet-resolver' }],
    'a non-string source falls back instead of writing a bogus label');
  await effects.closeSession('sess-blank', { source: '   ' });
  assert.deepEqual(calls.at(-1), ['sess-blank', { reason: 'red_fixer_done', source: 'fleet-resolver' }],
    'a blank source is "unknown", not an empty label');
});

test('writeArchiveRef writes a CREATE-ONLY ref through the injected git runner', async () => {
  const gitCalls = [];
  const runGit = async (args, opts) => { gitCalls.push([args, opts && opts.cwd]); return ''; };
  const effects = createResolverEffects({}, { runGit });
  const written = await effects.writeArchiveRef({
    repoRoot: '/repo', ref: 'refs/ctm-archive/oneoff/oo_0000000000000001', sha: 'c'.repeat(40),
  });
  assert.deepEqual(gitCalls, [[
    ['update-ref', 'refs/ctm-archive/oneoff/oo_0000000000000001', 'c'.repeat(40), ''],
    '/repo',
  ]], 'an EMPTY old-value: a second release can never move an existing archive ref');
  assert.deepEqual(written, { ref: 'refs/ctm-archive/oneoff/oo_0000000000000001', sha: 'c'.repeat(40) });
});

test('removeWorktree prefers the worktree worker op and never forces by default', async () => {
  const ops = [];
  const withWorker = createResolverEffects({
    runWorktreeWorkerOp: async (op, payload, options) => { ops.push([op, payload, options]); return { removed: true }; },
  });
  assert.deepEqual(await withWorker.removeWorktree({ repoRoot: '/repo', worktreePath: '/wt/fix-1' }), { removed: true });
  assert.deepEqual(ops, [['removeWorktree', { cwd: '/repo', worktreePath: '/wt/fix-1', deleteBranch: false, force: false }, { timeoutMs: 120000 }]],
    'force defaults to false: a dirty tree is refused, not destroyed');
  await withWorker.removeWorktree({ repoRoot: '/repo', worktreePath: '/wt/fix-2', force: true });
  assert.equal(ops[1][1].force, true, 'and an explicit force is passed through');
});

test('deleteBranch is the registered git runner\'s branch -D', async () => {
  const gitCalls = [];
  const runGit = async (args, opts) => { gitCalls.push([args, opts && opts.cwd]); return ''; };
  const effects = createResolverEffects({}, { runGit });
  assert.deepEqual(await effects.deleteBranch({ repoRoot: '/repo', branch: 'fix/red-1-a1' }), { branch: 'fix/red-1-a1' });
  assert.deepEqual(gitCalls, [[['branch', '-D', 'fix/red-1-a1'], '/repo']]);
});

test('an unwired fixer effect is a typed resolver_effect_unwired refusal', async () => {
  const bare = createResolverEffects({});
  assert.throws(() => bare.sessionIdle('x'), (error) => error.code === 'resolver_effect_unwired');
  assert.throws(
    () => createResolverEffects({ getSession: () => ({ id: 'x' }) }).sessionIdle('x'),
    (error) => error.code === 'resolver_effect_unwired',
    'a box with the session map but no ledger reader refuses too',
  );
  await assert.rejects(() => bare.sessionSpend('x'), (error) => error.code === 'resolver_effect_unwired');
  await assert.rejects(() => bare.closeSession('x'), (error) => error.code === 'resolver_effect_unwired');
});

test('the effects module exports createResolverEffects and no queue constant', () => {
  const exported = Object.keys(require('../lib/fleet-resolver-effects'));
  assert.deepEqual(exported, ['createResolverEffects']);
  const effects = createResolverEffects(fakeServer().server);
  assert.deepEqual(
    Object.keys(effects).sort(),
    // Adds the three red-fixer facts (idle, spend, close) and the one-off reaper's
    // three resource mutations (removeWorktree, writeArchiveRef, deleteBranch) — the full contract, no
    // more, and still no prompt-queue helper. A later change adds `nudgeSession`, the guarded
    // re-prompt the red-fixer's idle-nudge rung travels on (the same `programParkDeps()` submit the
    // one-off unblock ladder uses) — a session re-prompt, not a prompt-queue helper. A later change adds
    // `sessionLiveness`, the tri-state liveness fact beside `sessionAlive` (unseen is not dead).
    ['closeSession', 'createSession', 'deleteBranch', 'notify', 'notifyCodeRed', 'nudgeSession', 'prepareWorkspace', 'removeWorktree', 'resolvePick', 'sessionAlive', 'sessionIdle', 'sessionLiveness', 'sessionSpend', 'writeArchiveRef'],
    'exactly the resolver effects plus sessionAlive, the red-fixer effects and the reaper\'s mutations — no prompt-queue helper',
  );
});

// --- the surviving effects still behave ------------------------------------------------------------

test('effects: notify pings mobile once (and never throws without a notifier)', async () => {
  const { server, dispatches } = fakeServer();
  const effects = createResolverEffects(server);
  await effects.notify({ title: 'fleet sync needs you', body: 'conflict in x', sessionId: 'sess-live' });
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].event.source, 'fleet-resolver');
  assert.equal(dispatches[0].event.sessionId, 'sess-live');
  assert.equal(dispatches[0].event.stateKey, 'fleet-resolver:sess-live');

  await createResolverEffects({ getSession: () => null }).notify({ title: 't', body: 'b', sessionId: null });
});

test('effects: notifyCodeRed pings the code-red category once and never throws without a dispatcher', async () => {
  const events = [];
  const dispatched = [];
  const withPush = createResolverEffects({
    mobileNotifications: { notifyLandingCodeRed: (event) => { events.push(event); return Promise.resolve({ ok: true }); } },
    dispatchMobileNotification: (promise) => { dispatched.push(promise); return promise; },
  });
  assert.strictEqual(withPush.notifyCodeRed({ id: 'req-1', privatePreview: 'CODE RED: 3 failing on main (per_verify)' }), true);
  assert.deepStrictEqual(events, [{
    id: 'req-1', stateKey: 'landing-code-red:req-1', privatePreview: 'CODE RED: 3 failing on main (per_verify)',
  }]);
  assert.strictEqual(dispatched.length, 1, 'the push promise goes through the dispatching bridge');
  // A process with no dispatcher answers false and throws nothing.
  assert.strictEqual(createResolverEffects({}).notifyCodeRed({ id: 'req-1' }), false);
});

test('effects: sessionAlive is false for an empty id and true for a live session', () => {
  const effects = createResolverEffects({ getSession: (id) => (id === 'sess-live' ? { id } : null) });
  assert.equal(effects.sessionAlive('sess-live'), true);
  assert.equal(effects.sessionAlive('sess-gone'), false);
  assert.equal(effects.sessionAlive(''), false);
  assert.equal(effects.sessionAlive(null), false);
});

test('effects: prepareWorkspace renames a mismatched branch to exactly sync/origin-<tip12>', async () => {
  const gitCalls = [];
  const prepared = [];
  const branch = `sync/origin-${'b'.repeat(12)}`;
  const effects = createResolverEffects({
    randomUUID: () => 'sess-uuid-2',
    prepareCreatedSessionWorkspace: async (session, payload) => {
      prepared.push([session, payload]);
      return { cwd: '/wt/sync-origin-bbbbbbbbbbbb', branch: 'worktree-name' };
    },
  }, {
    runGit: async (args, opts) => { gitCalls.push([args, opts]); return args[0] === 'rev-parse' ? 'worktree-name\n' : ''; },
  });

  const out = await effects.prepareWorkspace({ repoRoot: '/repos/tools', baseRef: 'a'.repeat(40), worktreeName: 'sync-origin-bbbbbbbbbbbb', branchName: branch });
  assert.deepEqual(out, { cwd: '/wt/sync-origin-bbbbbbbbbbbb', branch });
  assert.deepEqual(prepared[0][0], { id: 'sess-uuid-2', cwd: '/repos/tools', title: 'sync-origin-bbbbbbbbbbbb' });
  assert.deepEqual(gitCalls.map((c) => c[0]), [['rev-parse', '--abbrev-ref', 'HEAD'], ['branch', '-m', branch]]);

  // Already on the right branch: no rename.
  const okCalls = [];
  const ok = createResolverEffects({
    randomUUID: () => 's',
    prepareCreatedSessionWorkspace: async () => ({ cwd: '/wt/x', branch }),
  }, { runGit: async (args) => { okCalls.push(args); return branch; } });
  await ok.prepareWorkspace({ repoRoot: '/r', baseRef: 'a'.repeat(40), worktreeName: 'w', branchName: branch });
  assert.deepEqual(okCalls, [['rev-parse', '--abbrev-ref', 'HEAD']], 'an exact match is left alone');
});

// The red fixer silently unstarted: the rename is the step that FAILED, and the freshly
// created worktree was left behind — one leak per pass. A failed rename must now remove the worktree it
// just made and delete the temp branch the prepared-create gave it, then rethrow. This effect is shared
// with the origin resolver (`sync/origin-*`), whose behaviour is otherwise unchanged.
test('rename: a failed rename removes the worktree and its temp branch, then rethrows', async () => {
  const BASE = 'a'.repeat(40);                       // baseRef the worktree was created from
  const branch = `fix/red-${'b'.repeat(16)}-a1`;     // the name the rename asked for (already taken)
  const gitCalls = [];
  const runGit = async (args, opts) => {
    gitCalls.push([args, opts]);
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'fix-red-bbbbbbbbbbbbbbbb-a1\n';
    if (args[0] === 'branch' && args[1] === '-m') {
      throw new Error(`fatal: a branch named '${branch}' already exists`);
    }
    return '';                                        // `merge-base --is-ancestor` exits 0: no commits past base
  };
  const effects = createResolverEffects({
    randomUUID: () => 'sess-uuid-2',
    prepareCreatedSessionWorkspace: async () => ({ cwd: '/wt/fix-red-bbbbbbbbbbbbbbbb-a1', branch: 'worktree-name' }),
  }, { runGit });

  await assert.rejects(
    () => effects.prepareWorkspace({ repoRoot: '/repos/tools', baseRef: BASE, worktreeName: 'fix-red-bbbbbbbbbbbbbbbb-a1', branchName: branch }),
    /already exists/,
    'the rename failure is rethrown, never swallowed',
  );
  assert.deepEqual(gitCalls.map((c) => c[0]), [
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    ['branch', '-m', branch],
    ['worktree', 'remove', '--force', '/wt/fix-red-bbbbbbbbbbbbbbbb-a1'],
    ['merge-base', '--is-ancestor', 'fix-red-bbbbbbbbbbbbbbbb-a1', BASE],
    ['branch', '-D', 'fix-red-bbbbbbbbbbbbbbbb-a1'],
  ]);
  assert.equal(gitCalls[2][1].cwd, '/repos/tools', 'the worktree is removed FROM THE REPO ROOT');
  assert.equal(gitCalls[4][1].cwd, '/repos/tools');
});

test('rename: a temp branch carrying its own commits is kept (never throw work away on cleanup)', async () => {
  const BASE = 'a'.repeat(40);
  const branch = `fix/red-${'b'.repeat(16)}-a1`;
  const gitCalls = [];
  const runGit = async (args, opts) => {
    gitCalls.push([args, opts]);
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return 'fix-red-bbbbbbbbbbbbbbbb-a1\n';
    if (args[0] === 'branch' && args[1] === '-m') throw new Error(`fatal: a branch named '${branch}' already exists`);
    if (args[0] === 'merge-base') throw new Error('exit 1');   // NOT an ancestor: the branch has work of its own
    return '';
  };
  const effects = createResolverEffects({
    randomUUID: () => 'sess-uuid-3',
    prepareCreatedSessionWorkspace: async () => ({ cwd: '/wt/fix-red-bbbbbbbbbbbbbbbb-a1', branch: 'worktree-name' }),
  }, { runGit });

  await assert.rejects(
    () => effects.prepareWorkspace({ repoRoot: '/repos/tools', baseRef: BASE, worktreeName: 'w', branchName: branch }),
    /already exists/,
  );
  assert.deepEqual(gitCalls.map((c) => c[0]), [
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    ['branch', '-m', branch],
    ['worktree', 'remove', '--force', '/wt/fix-red-bbbbbbbbbbbbbbbb-a1'],
    ['merge-base', '--is-ancestor', 'fix-red-bbbbbbbbbbbbbbbb-a1', BASE],
  ], 'the worktree goes, the branch with commits stays');
});

// Queue-origin authority is a server-private creation scope, never a create-message flag.
test('queue origin: root creation enters its private automatic-origin scope', async () => {
  const scopes = [];
  const { server, created } = fakeServer({ queuePolicy: {
    runAutomaticRoot: async (origin, create) => { scopes.push(origin); return create(); },
  } });
  await createResolverEffects(server).createSession({ cwd: '/wt', agent: 'claude', prompt: BRIEF });
  assert.equal(scopes.length, 1, 'the root is attested before its common prepared create');
  assert.equal(scopes[0].sessionId, 'sess-uuid-1');
  assert.equal(scopes[0].agent, 'claude');
  assert.equal(created.length, 1);
  assert.equal(Object.hasOwn(created[0][1], 'queueOrigin'), false, 'no public origin flag');
});

test('queue origin: failed startup persistence is not a successful resolver creation', async () => {
  const { server } = fakeServer({
    getSession: () => ({ id: 'sess-uuid-1', _startupPersistence: Promise.resolve(false) }),
  });
  await assert.rejects(
    createResolverEffects(server).createSession({ cwd: '/wt', agent: 'claude', prompt: BRIEF }),
    (error) => error.code === 'queue_origin_persistence_failed',
  );
});
