'use strict';

// Unit tests for the Claude launch-seed half of session-rename-mirror
// resolveCreateLaunchParams (lib/create/resolve-launch-params.js) must append the coding
// agent's own `-n <title>` launch flag when the CTM tab already carries a REAL user rename
// (userRenamed) and the agent's titleSpec exposes launchArgs.
//
// dbModule (`db-owner-client`) is required directly inside resolve-launch-params.js, not
// injected via ctx — so this test monkeypatches the SAME cached module singleton's
// getSessionTitleNew rather than opening a real DB (that keeps this a pure-logic unit test;
// db-owner-client's Proxy forwards an own-property assignment straight onto its target, so
// the patched function is what every `dbModule.getSessionTitleNew(...)` call sees).

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

const dbModule = require('../db-owner-client');
const { resolveCreateLaunchParams } = require('../lib/create/resolve-launch-params');

const UUID = '5e55efc0-5e55-4359-83af-25bacb2127fb';

let savedApprovalHookEnv;
let savedGetSessionTitleNew;

before(() => {
  savedApprovalHookEnv = process.env.CTM_APPROVAL_HOOK;
  process.env.CTM_APPROVAL_HOOK = '0'; // keep the approval-hook --settings injection out of `args`
});
after(() => {
  if (savedApprovalHookEnv === undefined) delete process.env.CTM_APPROVAL_HOOK;
  else process.env.CTM_APPROVAL_HOOK = savedApprovalHookEnv;
});

beforeEach(() => {
  savedGetSessionTitleNew = dbModule.getSessionTitleNew;
});
afterEach(() => {
  dbModule.getSessionTitleNew = savedGetSessionTitleNew;
});

function baseCtx(overrides = {}) {
  return {
    msg: { title: '', label: '', cmd: 'claude', args: [], cwd: '/tmp/proj' },
    ws: null,
    id: UUID,
    preparedLaunchPlan: {},
    serverConfig: { SHELL: '/bin/zsh', HOME: '/Users/example-x' },
    cwd: '/tmp/proj',
    PORT: 3456,
    codexResumeCwdGuardEnabled: false,
    nativeAgentModelArgsEnabled: false,
    nativeModelArgsTraceEnabled: false,
    codexSandboxFlagEnabled: false,
    approvalHookSandboxFlagEnabled: false,
    wsSend: () => {},
    detachOwnerMutation: () => {},
    recordCodexResumeCwdMismatch: () => {},
    withCodexResumeCd: (args) => args,
    isResumeLaunchFn: () => false,
    prependMemdaBinToSessionPath: () => {},
    executionLocalityEnv: () => ({}),
    recordSessionDiagnostic: () => {},
    ...overrides,
  };
}

describe('resolveCreateLaunchParams: Claude launch-seed', () => {
  it('appends exactly [\'-n\', title] for a user-titled Claude session', () => {
    dbModule.getSessionTitleNew = () => ({ title: 'Fix Login Bug', userRenamed: true });
    const result = resolveCreateLaunchParams(baseCtx());
    const nIndex = result.args.indexOf('-n');
    assert.ok(nIndex >= 0, `expected -n in args, got ${JSON.stringify(result.args)}`);
    assert.strictEqual(result.args[nIndex + 1], 'Fix Login Bug');
    assert.strictEqual(result.args.filter((a) => a === '-n').length, 1);
  });

  it('does not append -n when the user args already contain -n', () => {
    dbModule.getSessionTitleNew = () => ({ title: 'Fix Login Bug', userRenamed: true });
    const ctx = baseCtx({ msg: { title: '', label: '', cmd: 'claude', args: ['-n', 'My Own Name'], cwd: '/tmp/proj' } });
    const result = resolveCreateLaunchParams(ctx);
    assert.strictEqual(result.args.filter((a) => a === '-n').length, 1);
    assert.strictEqual(result.args[result.args.indexOf('-n') + 1], 'My Own Name');
  });

  it('does not append -n when the user args already contain --name', () => {
    dbModule.getSessionTitleNew = () => ({ title: 'Fix Login Bug', userRenamed: true });
    const ctx = baseCtx({ msg: { title: '', label: '', cmd: 'claude', args: ['--name', 'My Own Name'], cwd: '/tmp/proj' } });
    const result = resolveCreateLaunchParams(ctx);
    assert.strictEqual(result.args.includes('-n'), false);
  });

  it('a throwing getSessionTitleNew degrades to "skip the -n seed" — launch args unchanged, no throw', () => {
    dbModule.getSessionTitleNew = () => { throw new Error('SQLITE_BUSY: database is locked'); };
    const result = resolveCreateLaunchParams(baseCtx());
    assert.strictEqual(result.args.includes('-n'), false);
    // --session-id injection (unrelated to the -n seed) must still have happened.
    assert.ok(result.args.includes('--session-id'), 'the unrelated --session-id injection must be unaffected');
  });

  it('never appends -n for an untitled session', () => {
    dbModule.getSessionTitleNew = () => null;
    const result = resolveCreateLaunchParams(baseCtx());
    assert.strictEqual(result.args.includes('-n'), false);
  });

  it('never appends -n for a non-user-titled (agent/CTM-default) title', () => {
    dbModule.getSessionTitleNew = () => ({ title: 'AI-generated title', userRenamed: false });
    const result = resolveCreateLaunchParams(baseCtx());
    assert.strictEqual(result.args.includes('-n'), false);
  });

  it('never appends -n for Codex (no launchArgs on its titleSpec)', () => {
    dbModule.getSessionTitleNew = () => ({ title: 'Fix Login Bug', userRenamed: true });
    const ctx = baseCtx({ msg: { title: '', label: '', cmd: 'codex', args: [], cwd: '/tmp/proj' } });
    const result = resolveCreateLaunchParams(ctx);
    assert.strictEqual(result.args.includes('-n'), false);
  });
});

describe('resolveCreateLaunchParams: spec bug — -n/--name must not suppress --session-id', () => {
  it('user args containing "-n x" still get --session-id injected, and no second -n is appended', () => {
    dbModule.getSessionTitleNew = () => ({ title: 'Fix Login Bug', userRenamed: true });
    const ctx = baseCtx({ msg: { title: '', label: '', cmd: 'claude', args: ['-n', 'x'], cwd: '/tmp/proj' } });
    const result = resolveCreateLaunchParams(ctx);
    assert.ok(result.args.includes('--session-id'), `expected --session-id in args, got ${JSON.stringify(result.args)}`);
    assert.strictEqual(result.args[result.args.indexOf('--session-id') + 1], UUID);
    assert.strictEqual(result.args.filter((a) => a === '-n').length, 1, 'must not append a second -n seed');
  });

  it('user args containing "--name x" still get --session-id injected, and no -n seed is appended', () => {
    dbModule.getSessionTitleNew = () => ({ title: 'Fix Login Bug', userRenamed: true });
    const ctx = baseCtx({ msg: { title: '', label: '', cmd: 'claude', args: ['--name', 'x'], cwd: '/tmp/proj' } });
    const result = resolveCreateLaunchParams(ctx);
    assert.ok(result.args.includes('--session-id'), `expected --session-id in args, got ${JSON.stringify(result.args)}`);
    assert.strictEqual(result.args.includes('-n'), false);
  });

  it('a genuine --session-id conflict still suppresses injection (unchanged behavior)', () => {
    dbModule.getSessionTitleNew = () => ({ title: 'Fix Login Bug', userRenamed: true });
    const ctx = baseCtx({ msg: { title: '', label: '', cmd: 'claude', args: ['--session-id', 'other-id'], cwd: '/tmp/proj' } });
    const result = resolveCreateLaunchParams(ctx);
    assert.strictEqual(result.args.filter((a) => a === '--session-id').length, 1);
    assert.strictEqual(result.args[result.args.indexOf('--session-id') + 1], 'other-id');
  });
});

describe('resolveCreateLaunchParams: ctx.seedTitle read-through cache', () => {
  it('with ctx.seedTitle provided, getSessionTitleNew is never called and the -n seed still appears', () => {
    let calls = 0;
    dbModule.getSessionTitleNew = () => { calls += 1; return null; };
    const ctx = baseCtx({ seedTitle: { title: 'Cached Title', userRenamed: true } });
    const result = resolveCreateLaunchParams(ctx);
    assert.strictEqual(calls, 0, 'getSessionTitleNew must not be called on a cache hit');
    const nIndex = result.args.indexOf('-n');
    assert.ok(nIndex >= 0, `expected -n in args, got ${JSON.stringify(result.args)}`);
    assert.strictEqual(result.args[nIndex + 1], 'Cached Title');
  });

  it('with ctx.seedTitle explicitly null (cache hit, no user title), getSessionTitleNew is never called and no -n is appended', () => {
    let calls = 0;
    dbModule.getSessionTitleNew = () => { calls += 1; return { title: 'should never be read', userRenamed: true }; };
    const ctx = baseCtx({ seedTitle: null });
    const result = resolveCreateLaunchParams(ctx);
    assert.strictEqual(calls, 0, 'getSessionTitleNew must not be called on a cache hit, even a null one');
    assert.strictEqual(result.args.includes('-n'), false);
  });

  it('with no ctx.seedTitle (cache miss / undefined), the fallback live read runs exactly once', () => {
    let calls = 0;
    dbModule.getSessionTitleNew = () => { calls += 1; return { title: 'Live Read Title', userRenamed: true }; };
    const ctx = baseCtx(); // no seedTitle key -> undefined
    const result = resolveCreateLaunchParams(ctx);
    assert.strictEqual(calls, 1, 'getSessionTitleNew must run exactly once on a cache miss');
    const nIndex = result.args.indexOf('-n');
    assert.ok(nIndex >= 0);
    assert.strictEqual(result.args[nIndex + 1], 'Live Read Title');
  });
});

// The launch-arg policy ("no observational
// authority"): an `agent_sessions` row is EVIDENCE — `model_selected` is the alias last selected
// through CTM and `model` is the concrete model the provider last served. Neither is approval.
// Only a CURRENT private CTM create action or committed session intent may turn a selection into a
// `--model`; with neither, the launch keeps the native/default/resume recipe it already had.
//
// These cases drive the REAL resolver, so they are RED while `lib/create/resolve-launch-params.js`
// still converts `agentRow.model_selected || agentRow.model` into a `--model` prefix on resume
// (:187–212) and GREEN once that observational pin is removed. Deliberately no import of a new
// launch-policy/action-receipt module: the assertion must reach actual behavior, not fail on a
// module that does not exist yet.
//
// The defective branch is skipped entirely whenever an `ANTHROPIC_MODEL` is visible (request env or
// process env), so a value inherited from the host would silently turn every observation case below
// into a false green. The describe-level hooks therefore remove it for the duration of each case and
// restore its exact own-property state afterwards. No environment value is ever printed, and no real
// user settings/auth is read.
describe('resolveCreateLaunchParams: Claude resume model', () => {
  const RESUME_ID = '11111111-2222-4333-8444-555555555555';

  function resumeCtx(agentRow, overrides = {}) {
    const row = agentRow && { agent_session_id: RESUME_ID, provider: 'claude', ...agentRow };
    return baseCtx({
      msg: { title: '', label: '', cmd: 'claude', args: ['--resume', RESUME_ID], cwd: '/tmp/proj' },
      preparedLaunchPlan: {
        args: ['--resume', RESUME_ID],
        resume: { sessionId: RESUME_ID, agentRow: row },
      },
      ...overrides,
    });
  }

  // Every argv spelling that would let an observation become an executable Claude selection. `-m`
  // is not a Claude short form this resolver injects today; it is included so a future "equivalent
  // selection" spelling cannot slip past this negative.
  function selectionFlags(args) {
    return args.filter((arg) => arg === '--model' || arg === '-m'
      || arg.startsWith('--model=') || arg.startsWith('-m='));
  }

  // The resolver's only model-selection surface for Claude is argv, so an evidence-only row must
  // produce neither an injected flag nor an environment model.
  function assertNoObservedSelection(result) {
    assert.deepEqual(selectionFlags(result.args), [],
      `an observed row must not add a model selection, got ${JSON.stringify(result.args)}`);
    assert.strictEqual(result.env.ANTHROPIC_MODEL, undefined,
      'an observed row must not become an environment model either');
  }

  let ambientModelOwn;
  let ambientModelValue;
  beforeEach(() => {
    ambientModelOwn = Object.prototype.hasOwnProperty.call(process.env, 'ANTHROPIC_MODEL');
    ambientModelValue = process.env.ANTHROPIC_MODEL;
    delete process.env.ANTHROPIC_MODEL;
  });
  afterEach(() => {
    if (ambientModelOwn) process.env.ANTHROPIC_MODEL = ambientModelValue;
    else delete process.env.ANTHROPIC_MODEL;
  });

  // Set a synthetic ambient model for one case, restoring the exact own-property state the case
  // found. Never reads or prints the host's real value.
  function withSyntheticAmbientModel(value, fn) {
    const hadOwn = Object.prototype.hasOwnProperty.call(process.env, 'ANTHROPIC_MODEL');
    const prior = process.env.ANTHROPIC_MODEL;
    process.env.ANTHROPIC_MODEL = value;
    try {
      return fn();
    } finally {
      if (hadOwn) process.env.ANTHROPIC_MODEL = prior;
      else delete process.env.ANTHROPIC_MODEL;
    }
  }

  // --- Observed rows are evidence, never launch authority --------------------------------------

  it('does not turn the last-selected Fable observation into a launch model', () => {
    // The reported shape: a matching provider row (last selected alias + last served concrete id)
    // with no current CTM action and no committed intent. This must NOT add a model selection.
    const result = resolveCreateLaunchParams(resumeCtx({
      model_selected: 'fable', model: 'claude-fable-5-1',
    }));
    assertNoObservedSelection(result);
    assert.deepEqual(result.args, ['--resume', RESUME_ID],
      'the original --resume target stays exact and nothing else is added');
  });

  it('does not expand an alias or policy observation into an executable selection', () => {
    for (const observed of ['opus', 'opusplan', 'default', 'fable[1m]']) {
      const result = resolveCreateLaunchParams(resumeCtx({ model_selected: observed, model: 'claude-fable-5-1' }));
      assertNoObservedSelection(result);
      assert.deepEqual(result.args, ['--resume', RESUME_ID], `observed model_selected=${observed}`);
    }
  });

  it('does not pin a previously selected concrete model id', () => {
    const result = resolveCreateLaunchParams(resumeCtx({
      model_selected: 'claude-opus-5-5', model: 'claude-opus-5-5',
    }));
    assertNoObservedSelection(result);
    assert.deepEqual(result.args, ['--resume', RESUME_ID]);
  });

  it('does not use the last served model when no selection was saved', () => {
    const result = resolveCreateLaunchParams(resumeCtx({
      model_selected: '', model: 'claude-opus-5-5',
    }));
    assertNoObservedSelection(result);
    assert.deepEqual(result.args, ['--resume', RESUME_ID],
      'the exact resume target and unrelated arguments are retained');
  });

  it('links a CTM tab ID to its provider row without letting any resolved row pin a model', () => {
    const ctx = resumeCtx(null);
    ctx.preparedLaunchPlan.resume.resolved = {
      agent_sessions: [
        { agent_session_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', provider: 'claude', model: 'claude-sonnet-5-5' },
        { agent_session_id: RESUME_ID, provider: 'claude', model_selected: 'fable', model: 'claude-fable-5-1' },
      ],
    };
    const result = resolveCreateLaunchParams(ctx);
    assert.strictEqual(result.claudeResumeId, RESUME_ID,
      'CTM-ID → provider-ID linkage still decides WHICH conversation resumes');
    assertNoObservedSelection(result);
    assert.deepEqual(result.args, ['--resume', RESUME_ID],
      'neither the matching row nor the other resolved row authorizes a model');
  });

  it('treats a malformed observation as no choice at all', () => {
    const result = resolveCreateLaunchParams(resumeCtx({
      model_selected: { alias: 'fable' }, model: 'claude-fable-5-1',
    }));
    assertNoObservedSelection(result);
    assert.deepEqual(result.args, ['--resume', RESUME_ID]);
  });

  it('is not approval when an old row rides along with msg.model_id display metadata', () => {
    const result = resolveCreateLaunchParams(resumeCtx(
      { model_selected: 'fable', model: 'claude-fable-5-1' },
      {
        msg: {
          title: '', label: '', cmd: 'claude', args: ['--resume', RESUME_ID], cwd: '/tmp/proj',
          model_id: 'claude-fable-5-1',
        },
      },
    ));
    assertNoObservedSelection(result);
    assert.deepEqual(result.args, ['--resume', RESUME_ID]);
  });

  it('preserves existing native resume flags and caller --settings/--setting-sources exactly', () => {
    // An evidence-only removal must not eat settings operands or reorder the caller's argv. The
    // file fixture disables CTM_APPROVAL_HOOK, so no extra hook --settings pair can appear here.
    const callerArgs = [
      '--resume', RESUME_ID,
      '--setting-sources', 'user',
      '--settings', '{"model":"caller-opus"}',
      '--chrome',
    ];
    const result = resolveCreateLaunchParams(resumeCtx(
      { model_selected: 'fable', model: 'claude-fable-5-1' },
      {
        msg: { title: '', label: '', cmd: 'claude', args: callerArgs.slice(), cwd: '/tmp/proj' },
        preparedLaunchPlan: {
          args: callerArgs.slice(),
          resume: {
            sessionId: RESUME_ID,
            agentRow: {
              agent_session_id: RESUME_ID, provider: 'claude', model_selected: 'fable', model: 'claude-fable-5-1',
            },
          },
        },
      },
    ));
    assertNoObservedSelection(result);
    assert.deepEqual(result.args, callerArgs, 'the caller argv survives byte-for-byte');
  });

  // --- Positive controls: real authority and unrelated behavior stay intact --------------------

  it('keeps an explicit launch --model exactly once, unchanged by the observed row', () => {
    const result = resolveCreateLaunchParams(resumeCtx(
      { model_selected: 'opus', model: 'claude-opus-5-5' },
      {
        msg: { cmd: 'claude', args: ['--model', 'sonnet', '--resume', RESUME_ID], cwd: '/tmp/proj' },
        preparedLaunchPlan: {
          args: ['--model', 'sonnet', '--resume', RESUME_ID],
          resume: {
            sessionId: RESUME_ID,
            agentRow: {
              agent_session_id: RESUME_ID, provider: 'claude', model_selected: 'opus', model: 'claude-opus-5-5',
            },
          },
        },
      },
    ));
    assert.equal(result.args.filter((arg) => arg === '--model').length, 1);
    assert.equal(result.args[result.args.indexOf('--model') + 1], 'sonnet');
  });

  it('leaves a delegated Claude worker to its own route/proxy model', () => {
    const ctx = resumeCtx({ model_selected: 'opus', model: 'claude-opus-5-5' });
    ctx.msg.env = { CTM_WORKER_AGENT: 'claude' };
    const result = resolveCreateLaunchParams(ctx);
    assert.equal(result.args.includes('--model'), false);
  });

  it('does not use a model row linked to another provider session', () => {
    const result = resolveCreateLaunchParams(resumeCtx({
      agent_session_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      model_selected: 'opus', model: 'claude-opus-5-5',
    }));
    assert.equal(result.args.includes('--model'), false);
  });

  it('keeps a request-owned ANTHROPIC_MODEL as environment input, not argv', () => {
    const ctx = resumeCtx({ model_selected: 'opus', model: 'claude-opus-5-5' });
    ctx.msg.env = { ANTHROPIC_MODEL: 'sonnet' };
    const result = resolveCreateLaunchParams(ctx);
    assert.strictEqual(result.env.ANTHROPIC_MODEL, 'sonnet', 'the caller env input reaches the spawn env');
    assert.deepEqual(result.args, ['--resume', RESUME_ID], 'and is not rewritten into a model flag');
  });

  it('treats an inherited process ANTHROPIC_MODEL as environment input, never a launch selection', () => {
    withSyntheticAmbientModel('sonnet-ambient-synthetic', () => {
      const result = resolveCreateLaunchParams(resumeCtx({ model_selected: 'fable', model: 'claude-fable-5-1' }));
      assert.strictEqual(result.env.ANTHROPIC_MODEL, 'sonnet-ambient-synthetic');
      assert.deepEqual(result.args, ['--resume', RESUME_ID]);
    });
    assert.strictEqual(process.env.ANTHROPIC_MODEL, undefined, 'the synthetic value is restored away');
  });

  it('does not invent a model for fresh sessions or unrecognized saved values', () => {
    const fresh = resolveCreateLaunchParams(baseCtx());
    const unknown = resolveCreateLaunchParams(resumeCtx({ model_selected: 'glm-5.2', model: 'glm-5.2' }));
    assertNoObservedSelection(fresh);
    assertNoObservedSelection(unknown);
  });
});

// The approval-hook injection used to prove the
// caller had no `--settings` with `args.some(a => a === '--settings')`, which cannot see the
// `--settings=<value>` spelling. Because the vendor CLI is last-wins for a repeated flag, the
// hook's own payload then SHADOWED the caller's settings — their hooks, env, model and unknown
// fields were silently dropped at spawn. These cases drive the REAL resolver (never a source-text
// assertion) and enable CTM_APPROVAL_HOOK for the duration, restoring it in `finally`.
describe('resolveCreateLaunchParams: caller --settings survives the approval hook', () => {
  const SETTINGS_PAYLOAD = JSON.stringify({
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'http', url: 'http://127.0.0.1:9/x' }] }] },
    env: { CALLER_ENV: '1' },
    model: 'caller-opus',
    unknownFutureField: { keep: true },
  });

  function withHookEnabled(fn) {
    const saved = process.env.CTM_APPROVAL_HOOK;
    process.env.CTM_APPROVAL_HOOK = '1';
    try {
      return fn();
    } finally {
      if (saved === undefined) delete process.env.CTM_APPROVAL_HOOK;
      else process.env.CTM_APPROVAL_HOOK = saved;
    }
  }

  const settingsTokens = (args) => args.filter((a) => a === '--settings' || a.startsWith('--settings='));

  function claudeCtx(args) {
    // `seedTitle: null` keeps the title seed off the DB (no getSessionTitleNew read).
    return baseCtx({ seedTitle: null, msg: { title: '', label: '', cmd: 'claude', args, cwd: '/tmp/proj' } });
  }

  it('an equals-form caller --settings is untouched: no second pair, hook disabled', () => {
    withHookEnabled(() => {
      const result = resolveCreateLaunchParams(claudeCtx([`--settings=${SETTINGS_PAYLOAD}`, '--chrome']));
      assert.equal(result._approvalHookEnabled, false);
      assert.equal(result._approvalHookToken, null);
      assert.equal(result.args.filter((a) => a.startsWith('--settings=')).length, 1);
      assert.equal(result.args.includes('--settings'), false, 'the two-token form must not be appended');
      assert.equal(result.args[result.args.indexOf('--chrome')], '--chrome');
      assert.ok(result.args.includes(`--settings=${SETTINGS_PAYLOAD}`),
        'the caller payload — hooks, env, model and unknown fields — is byte-identical');
    });
  });

  it('a two-token caller --settings is untouched', () => {
    withHookEnabled(() => {
      const result = resolveCreateLaunchParams(claudeCtx(['--settings', SETTINGS_PAYLOAD]));
      assert.equal(result._approvalHookEnabled, false);
      assert.equal(result.args.filter((a) => a === '--settings').length, 1);
      assert.equal(result.args[result.args.indexOf('--settings') + 1], SETTINGS_PAYLOAD);
      assert.equal(settingsTokens(result.args).length, 1);
    });
  });

  it('the no-settings control still injects exactly one hook pair', () => {
    withHookEnabled(() => {
      const result = resolveCreateLaunchParams(claudeCtx(['--chrome']));
      assert.equal(result._approvalHookEnabled, true);
      assert.equal(settingsTokens(result.args).length, 1);
      assert.equal(result.args[result.args.length - 2], '--settings');
      assert.match(result.args[result.args.length - 1], /\/api\/approval\/hook/);
      assert.equal(result.args[0], '--chrome');
    });
  });

  it('an inert lookalike operand is NOT caller settings: the scanner proves absence and injects', () => {
    withHookEnabled(() => {
      // `--append-system-prompt` is a required-operand flag, so this `--settings` is consumed as its
      // operand — both installed parsers agree it is not an effective option. The caller's bytes are
      // preserved in place and the hook's own pair is the only effective settings occurrence.
      const result = resolveCreateLaunchParams(claudeCtx(['--append-system-prompt', '--settings']));
      assert.equal(result._approvalHookEnabled, true);
      assert.equal(result.args[0], '--append-system-prompt');
      assert.equal(result.args[1], '--settings');
      assert.equal(result.args[result.args.length - 2], '--settings');
      assert.match(result.args[result.args.length - 1], /\/api\/approval\/hook/);
    });
  });

  it('a real option terminator declines the extra hook instead of appending past it', () => {
    withHookEnabled(() => {
      const result = resolveCreateLaunchParams(claudeCtx(['--chrome', '--', 'prompt text']));
      assert.equal(result._approvalHookEnabled, false);
      assert.deepEqual(result.args.slice(0, 3), ['--chrome', '--', 'prompt text']);
      assert.equal(result.args.includes('--settings'), false,
        'an end-append would be positional after the terminator, so argv is left exactly as the caller wrote it');
    });
  });

  it('parser disagreement (-cn --settings) declines the extra hook rather than guessing', () => {
    withHookEnabled(() => {
      // Commander reads `-c` as a boolean and lets the required `-n` swallow the literal
      // `--settings`, while the eager scanner sees a settings option: the two disagree, which is
      // exactly the unknown case. No injection, argv byte-identical.
      const result = resolveCreateLaunchParams(claudeCtx(['-cn', '--settings', '{}']));
      assert.equal(result._approvalHookEnabled, false);
      assert.deepEqual(result.args.slice(0, 3), ['-cn', '--settings', '{}']);
      assert.equal(settingsTokens(result.args).length, 1);
    });
  });

  it('leaves a Codex launch alone and restores CTM_APPROVAL_HOOK', () => {
    const saved = process.env.CTM_APPROVAL_HOOK;
    withHookEnabled(() => {
      const result = resolveCreateLaunchParams(baseCtx({
        seedTitle: null,
        msg: { title: '', label: '', cmd: 'codex', args: ['resume'], cwd: '/tmp/proj' },
      }));
      assert.equal(result._approvalHookEnabled, false);
      assert.equal(result.args.includes('--settings'), false);
    });
    assert.equal(process.env.CTM_APPROVAL_HOOK, saved, 'the fixture restores the real env value');
  });
});
