'use strict';

// @test-inputs: ../server/parts/34-api-resume.js ../lib/program/lane-launch.js ../lib/launch-model-override.js
//   ../lib/codex-sandbox-args.js ../lib/model-id-rule.js ../lib/lead-session-policy.js

// Relaunching a CLOSED lane under its own id.
//
//   `_resolveResumeLaunchRequest(payload)` mints a FRESH uuid (the existing POST
//          /api/sessions/resume behaviour); `{keepId:true}` returns `id === identity.ctm_session_id`;
//          an unknown id is 404 and an unresumable provider 400, exactly as today
//   `resumeLaneRuntime` builds the lane's argv with the REAL `buildLaneArgv` — a Claude lane
//          carries `--model <m>` next to its resume flag, a Codex lane carries the resume subcommand,
//          `-m <m>` and the sandbox posture — calls `markProgramLaneSpawn(id, {ticketId})` before the
//          create, and answers ok/typed failure
//
// The ADOPTED-lane branch of the same door:
//   A lane with NO harness and NO model (the adopt door's row) relaunches under its own id with
//          the resume flag and no `--model`
//   The same for a Codex transcript: resume subcommand + posture, no `-m`
//   A harness that IS recorded and unknown (`foo-cli`) is still refused `resume_launch_failed`
//   The lanes WITH a model still get `--model` / `-m` (the cases above)
//   Lane CREATE is unchanged: `buildLaneArgv({model:''})` without `keepLaunchModel` still
//          refuses, and `AGENT_HARNESS` is the one inverse of `HARNESS_AGENT`
//
// Tier: unit. The real resolver and the real argv builder over fake server state (`S`) and a recording
// createSession: no PTY, no port, no child process, no service touched.

const assert = require('node:assert/strict');
const test = require('node:test');

const S = require('../server/state');
const apiResume = require('../server/parts/34-api-resume');
const { CODEX_ASK_USER_INPUT_OFF, laneResumePrompt } = require('../lib/program/lane-launch');

const SESSION_ID = 'sess-aaaa-0001';
const AGENT_ID = 'agent-bbbb-0001';
const TICKET = 'lane-cccc-0001';

const S_KEYS = [
  'dbModule', 'canResumeAgent', 'getResumeSpec', 'serverConfig', 'normalizeAgentType', 'sessions',
  'ensureOpencodeSessionPinned',
];

/** The identity row the resolver reads, in the shape lib/storage's getSessionIdentity returns. */
function identityOf({ ctmSessionId = SESSION_ID, provider = 'claude', agentSessionId = AGENT_ID, cwd = '/repo/one' } = {}) {
  const agent = { provider, agent_session_id: agentSessionId, project_path: cwd };
  return {
    ctm_session_id: ctmSessionId,
    primaryAgent: agent,
    agents: [agent],
    ctm: { id: ctmSessionId, cwd, title: 'lane one', provider },
  };
}

/**
 * Install the fake server state the resolver and the argv builder read, run `fn`, and ALWAYS put the
 * patched globals back (no module-scope env/state writes, no leaks).
 */
async function withResumeState({ identity = identityOf(), resumable = true, sessions = [SESSION_ID] } = {}, fn) {
  const saved = new Map(S_KEYS.map((key) => [key, S[key]]));
  S.dbModule = {
    getSessionIdentity: () => identity,
    getSessionTitleNew: () => ({ title: 'lane one' }),
  };
  S.normalizeAgentType = (value) => (value === 'claude' || value === 'claude-code' ? 'claude' : null);
  S.canResumeAgent = () => resumable;
  S.getResumeSpec = (agentType, resumeId) => ({
    cmd: agentType,
    args: agentType === 'codex' ? ['resume', String(resumeId)] : ['--resume', String(resumeId)],
  });
  S.serverConfig = { HOME: '/srv/fixture-home' };
  S.sessions = new Map(sessions.map((id) => [id, { id, type: 'claude' }]));
  S.ensureOpencodeSessionPinned = () => null;
  try {
    return await fn();
  } finally {
    for (const key of S_KEYS) {
      if (saved.get(key) === undefined) delete S[key];
      else S[key] = saved.get(key);
    }
  }
}

/** The launch request shape `_resolveResumeLaunchRequest` returns for a resumable lane. */
function launchOf({ harness = 'claude', cwd = '/repo/one', sessionId = SESSION_ID, agentSessionId = AGENT_ID } = {}) {
  return {
    ok: true,
    id: sessionId,
    ctmSessionId: sessionId,
    resumeSessionId: agentSessionId,
    agentType: harness,
    cmd: harness,
    args: harness === 'codex' ? ['resume', agentSessionId] : ['--resume', agentSessionId],
    cwd,
    title: 'lane one',
  };
}

/** Everything `resumeLaneRuntime` touches, recorded. */
function runtimeDeps({ launch = launchOf(), failCreate = false, landed = true } = {}) {
  const calls = { create: [], spawn: [], git: [] };
  return {
    calls,
    deps: {
      resolveLaunch: () => launch,
      createSession: async (ws, msg) => {
        calls.create.push([ws, msg]);
        if (failCreate) throw new Error('pty spawn refused');
        if (landed) S.sessions.set(msg.id, { id: msg.id, type: 'claude' });
      },
      gitCommonDirOf: async (cwd) => { calls.git.push(cwd); return `${cwd}/.git`; },
      markProgramLaneSpawn: (id, opts) => { calls.spawn.push([id, opts]); },
      // The relaunch doors now run a transcript preflight before the create. These tests are
      // about the launch SHAPE, not the transcript, so the preflight is stubbed to "resumable".
      validateResumeTarget: () => ({ ok: true }),
    },
  };
}

const input = (extra = {}) => ({
  ctmSessionId: SESSION_ID, harness: 'claude-code', model: 'claude-opus-4-5', effort: 'high', ticketId: TICKET, ...extra,
});

// --- The resolver's keepId option ------------------------------------------------------------

test('without options the resolver mints a FRESH id (POST /api/sessions/resume is unchanged)', async () => {
  await withResumeState({}, async () => {
    const first = apiResume._resolveResumeLaunchRequest({ session_id: SESSION_ID });
    const second = apiResume._resolveResumeLaunchRequest({ session_id: SESSION_ID });

    assert.equal(first.ok, true);
    assert.equal(first.ctmSessionId, SESSION_ID, 'the SOURCE session is still reported');
    assert.match(first.id, /^[0-9a-f-]{36}$/, 'a uuid, not the source id');
    assert.notEqual(first.id, SESSION_ID);
    assert.notEqual(first.id, second.id, 'every call mints its own id');
    assert.deepEqual(first.args, ['--resume', AGENT_ID], 'the resume command is resolved for the transcript');
    assert.equal(first.cwd, '/repo/one');
  });
});

test('{keepId:true} returns id === identity.ctm_session_id and nothing else moves', async () => {
  await withResumeState({}, async () => {
    const plain = apiResume._resolveResumeLaunchRequest({ session_id: SESSION_ID });
    const kept = apiResume._resolveResumeLaunchRequest({ session_id: SESSION_ID }, { keepId: true });

    assert.equal(kept.ok, true);
    assert.equal(kept.id, SESSION_ID, 'the CTM session id never moves');
    assert.equal(kept.ctmSessionId, SESSION_ID);
    assert.equal(kept.resumeSessionId, plain.resumeSessionId);
    assert.equal(kept.agentType, plain.agentType);
    assert.equal(kept.cmd, plain.cmd);
    assert.deepEqual(kept.args, plain.args);
    assert.equal(kept.cwd, plain.cwd);
    assert.equal(kept.title, plain.title);
    // `{keepId:false}` and no options are the same thing (a strict flag, never truthiness).
    assert.notEqual(apiResume._resolveResumeLaunchRequest({ session_id: SESSION_ID }, { keepId: false }).id, SESSION_ID);
  });
});

test('an unknown id is 404 and an unresumable provider is 400, keepId or not', async () => {
  await withResumeState({ identity: null }, async () => {
    const missing = apiResume._resolveResumeLaunchRequest({ session_id: 'sess-nope-0001' }, { keepId: true });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);
  });
  await withResumeState({ resumable: false }, async () => {
    const refused = apiResume._resolveResumeLaunchRequest({ session_id: SESSION_ID }, { keepId: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 400);
  });
});

// --- The argv, the lane-spawn mark, and the outcome map --------------------------------------

test('a Claude lane relaunches with its resume flag and --model <m>, under its own id', async () => {
  await withResumeState({ sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps();
    const result = await apiResume.resumeLaneRuntime(input(), deps);

    assert.deepEqual(result, { ok: true, id: SESSION_ID });
    assert.equal(calls.create.length, 1, 'the create happened exactly once');
    const [ws, msg] = calls.create[0];
    assert.equal(ws, null, 'the same (null ws) create POST /api/sessions/resume makes');
    assert.equal(msg.id, SESSION_ID, 'the SAME ctm session id');
    assert.equal(msg.cmd, 'claude');
    assert.equal(msg.cwd, '/repo/one');
    assert.equal(msg.title, 'lane one');
    assert.equal(msg.label, 'lane one');
    assert.equal(msg._skipProjectConfig, true);
    assert.deepEqual(msg.args, ['--resume', AGENT_ID, '--model', 'claude-opus-4-5', '--effort', 'high']);
    assert.deepEqual(calls.spawn, [[SESSION_ID, { ticketId: TICKET }]], 'the lane arm is marked BEFORE the create');
    assert.deepEqual(calls.git, [], 'a Claude lane never pays for the git read');
  });
});

test('a Codex lane relaunches with the resume subcommand, -m <m> and the sandbox posture', async () => {
  await withResumeState({ identity: identityOf({ provider: 'codex' }), sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps({ launch: launchOf({ harness: 'codex' }) });
    const result = await apiResume.resumeLaneRuntime(input({ harness: 'codex-cli', model: 'gpt-5-codex', effort: null }), deps);

    assert.deepEqual(result, { ok: true, id: SESSION_ID });
    const args = calls.create[0][1].args;
    assert.ok(args.includes('resume') && args.includes(AGENT_ID), `the resume subcommand rides: ${args.join(' ')}`);
    assert.ok(args.includes('-m') && args.includes('gpt-5-codex'), `the model flag rides: ${args.join(' ')}`);
    assert.ok(args.indexOf('-m') < args.indexOf('resume'), '-m is a Codex GLOBAL: it must precede `resume`');
    // The request_user_input pin rides verbatim (the posture injector lands ahead of it).
    assert.ok(
      args.join('\u0000').includes(CODEX_ASK_USER_INPUT_OFF.join('\u0000')),
      `the feature pin rides: ${args.join(' ')}`,
    );
    assert.ok(args.includes('--sandbox') && args.includes('workspace-write'), `the lane posture rides: ${args.join(' ')}`);
    assert.ok(args.includes('--ask-for-approval'));
    assert.ok(args.indexOf('--sandbox') < args.indexOf('resume'), 'the posture is a global option block');
    assert.deepEqual(args.slice(-2), ['--add-dir', '/repo/one/.git'], 'a worktree lane can still commit');
    assert.deepEqual(calls.git, ['/repo/one'], 'the git common dir is read for a Codex lane');
    assert.deepEqual(calls.spawn, [[SESSION_ID, { ticketId: TICKET }]]);
  });
});

// A RELAUNCH is woken with its prompt: the restarted process must not sit at an empty composer, or the
// lane never files the report that clears its launch failure. The prompt is the CLI's POSITIONAL, so it
// lands LAST — after the resume argv and after every flag the builder places.
test('a relaunch prompt rides as the LAST operand of both harnesses, and its absence changes nothing', async () => {
  const prompt = laneResumePrompt({ ticketId: TICKET, relaunchedAt: '2026-01-01T16:50:00.000Z' });
  assert.ok(prompt.includes(TICKET) && prompt.includes('\n'), 'the prompt names the ticket and is multi-line');

  await withResumeState({ sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps();
    const result = await apiResume.resumeLaneRuntime(input({ launchPrompt: prompt }), deps);
    assert.deepEqual(result, { ok: true, id: SESSION_ID });
    assert.deepEqual(calls.create[0][1].args.slice(-1), [prompt], 'a Claude lane takes it as the positional');
  });

  await withResumeState({ identity: identityOf({ provider: 'codex' }), sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps({ launch: launchOf({ harness: 'codex' }) });
    const result = await apiResume.resumeLaneRuntime(input({ harness: 'codex-cli', model: 'gpt-5-codex', effort: null, launchPrompt: prompt }), deps);
    assert.deepEqual(result, { ok: true, id: SESSION_ID });
    const args = calls.create[0][1].args;
    assert.deepEqual(args.slice(-1), [prompt], 'a Codex lane takes it as the PROMPT after its flags');
    assert.ok(args.includes('--add-dir'), 'every flag still precedes it');
    assert.ok(args.indexOf('--add-dir') < args.length - 1, 'nothing is placed after the prompt');
  });

  await withResumeState({ sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps();
    await apiResume.resumeLaneRuntime(input(), deps);
    assert.deepEqual(calls.create[0][1].args, ['--resume', AGENT_ID, '--model', 'claude-opus-4-5', '--effort', 'high'],
      'no prompt: exactly the argv an ordinary resume builds');
  });
});

test('a relaunch prompt a CLI could misread refuses the whole relaunch, typed', async () => {
  await withResumeState({ sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps();
    const result = await apiResume.resumeLaneRuntime(input({ launchPrompt: '--not-a-prompt' }), deps);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'resume_launch_failed');
    assert.match(result.message, /prompt_not_argv_safe/);
    assert.deepEqual(calls.create, [], 'no session is created for an argv that was never built');
  });
});

test('no id, a refused resolver, a throwing create and a create that does not land all answer typed', async () => {
  await withResumeState({ sessions: [] }, async () => {
    const noId = await apiResume.resumeLaneRuntime(input({ ctmSessionId: '' }), runtimeDeps().deps);
    assert.equal(noId.ok, false);
    assert.equal(noId.code, 'resume_no_transcript');

    const refused = await apiResume.resumeLaneRuntime(input(), {
      ...runtimeDeps().deps,
      resolveLaunch: () => ({ ok: false, status: 404, error: 'Session not found' }),
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'resume_no_transcript');
    assert.equal(refused.message, 'Session not found');

    const threw = await apiResume.resumeLaneRuntime(input(), runtimeDeps({ failCreate: true }).deps);
    assert.equal(threw.ok, false);
    assert.equal(threw.code, 'resume_launch_failed');
    assert.match(threw.message, /pty spawn refused/);

    const neverLanded = await apiResume.resumeLaneRuntime(input(), runtimeDeps({ landed: false }).deps);
    assert.equal(neverLanded.ok, false);
    assert.equal(neverLanded.code, 'resume_launch_failed');
    assert.match(neverLanded.message, /did not start/);
  });
});

test('an unsupported harness is a refused relaunch, not a silent unprefixed spawn', async () => {
  await withResumeState({ sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps();
    const result = await apiResume.resumeLaneRuntime(input({ harness: 'aider' }), deps);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'resume_launch_failed');
    assert.deepEqual(calls.create, [], 'nothing was spawned without the lane argv');
    assert.deepEqual(calls.spawn, [], 'and no arm was marked for a launch that never happened');
  });
});

// --- The lane's recorded ROUTE rides the relaunch ----------------------------------------------
// `relaunchClosedLane` (lib/program/lane-close.js) decides which of the three shapes a lane's stored
// `model_choice` implies, and the runtime must consume it: a routed choice rides `_launchLeadRoute` as
// an OBJECT, an explicitly native choice as `null` (drop the stored row's proxy env), and a lane that
// recorded no model must not carry the key AT ALL (its transcript's own launch stands). Before this fix the
// runtime dropped `input.route` on the floor, so a lane switched native relaunched still routed.

test('a routed choice rides _launchLeadRoute as an object, native as null, and no choice carries no key', async () => {
  await withResumeState({ sessions: [] }, async () => {
    // Routed: the one-shot target object the spawn path reads BEFORE the stored row.
    const routed = runtimeDeps();
    const routedResult = await apiResume.resumeLaneRuntime(input({ route: 'portkey-int-route' }), routed.deps);
    assert.deepEqual(routedResult, { ok: true, id: SESSION_ID });
    assert.deepEqual(routed.calls.create[0][1]._launchLeadRoute, {
      routeId: 'portkey-int-route', model: 'claude-opus-4-5', display: 'claude-opus-4-5',
    }, 'the routed choice rides the create message — object, with the lane\'s model as the wire model');
  });

  // Explicitly native: the key is present and null, which beats a stored `session_lead_route` row.
  await withResumeState({ sessions: [] }, async () => {
    const native = runtimeDeps();
    await apiResume.resumeLaneRuntime(input({ route: null }), native.deps);
    const msg = native.calls.create[0][1];
    assert.equal(Object.hasOwn(msg, '_launchLeadRoute'), true, 'the key is set, not omitted');
    assert.equal(msg._launchLeadRoute, null, 'null = explicitly native (the proxy env is dropped)');
    // '' is the same statement as null (a stored choice whose route column is empty).
    const empty = runtimeDeps();
    await apiResume.resumeLaneRuntime(input({ route: '' }), empty.deps);
    assert.equal(empty.calls.create[0][1]._launchLeadRoute, null, "'' reads as the same explicit native choice");
  });

  // No route key at all: the launch resolves the session's own stored row (the earlier behaviour,
  // and the only shape an ADOPTED lane — which recorded no model — may produce).
  await withResumeState({ sessions: [] }, async () => {
    const absent = runtimeDeps();
    await apiResume.resumeLaneRuntime(input(), absent.deps);
    assert.equal(Object.hasOwn(absent.calls.create[0][1], '_launchLeadRoute'), false,
      'no route key on the input means no key on the create — the stored row still decides');
  });
});

// --- An ADOPTED lane (no harness, no model recorded) relaunches ---------------------------------
// The adopt door (lib/program/program-ops.js#adoptLocalSession) writes its lane row WITHOUT a `harness`
// and with an EMPTY `model_choice`, so `relaunchClosedLane` (lib/program/lane-close.js:289) hands
// `resumeLaneRuntime` `harness: null, model: null`. Before this change the relaunch 500'd
// `resume_launch_failed: "Could not place the model flag: unsupported_harness"`. The harness is now
// derived from the resolved transcript's agent and the model step is skipped when nothing was recorded,
// while a NON-EMPTY unknown harness is still refused and lane CREATE is untouched.

const ADOPTED_SESSION_ID = 'abcdef01-0000-4000-8000-000000000001';
const ADOPTED_AGENT_ID = 'abcdef01-0000-4000-8000-000000000002';
const ADOPTED_TICKET = 'lane_deadbeefcafe0001';

const adoptedLaunch = (harness) => launchOf({
  harness, sessionId: ADOPTED_SESSION_ID, agentSessionId: ADOPTED_AGENT_ID,
});

const adoptedInput = (extra = {}) => ({
  ctmSessionId: ADOPTED_SESSION_ID, ticketId: ADOPTED_TICKET, harness: null, model: null, ...extra,
});

test('an ADOPTED Claude lane (no harness, no model) resumes under its own id and carries no --model', async () => {
  await withResumeState({ sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps({ launch: adoptedLaunch('claude') });
    const result = await apiResume.resumeLaneRuntime(adoptedInput(), deps);

    assert.deepEqual(result, { ok: true, id: ADOPTED_SESSION_ID });
    assert.equal(calls.create.length, 1, 'the create happened exactly once');
    const [ws, msg] = calls.create[0];
    assert.equal(ws, null);
    assert.equal(msg.id, ADOPTED_SESSION_ID, 'the lane keeps its own ctm session id');
    assert.equal(msg.cmd, 'claude');
    assert.equal(msg.cwd, '/repo/one');
    assert.equal(msg.title, 'lane one');
    assert.deepEqual(msg.args, ['--resume', ADOPTED_AGENT_ID], 'the resume flag rides; the model step is SKIPPED');
    assert.ok(!msg.args.includes('--model') && !msg.args.includes('-m'), `no model flag for a lane that never chose one: ${msg.args.join(' ')}`);
    assert.deepEqual(calls.spawn, [[ADOPTED_SESSION_ID, { ticketId: ADOPTED_TICKET }]], 'the lane arm is marked BEFORE the create');
    assert.deepEqual(calls.git, [], 'a Claude lane never pays for the git read');
  });
});

test('an ADOPTED Codex lane (no harness, no model) resumes with the posture and no -m', async () => {
  await withResumeState({ identity: identityOf({ provider: 'codex' }), sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps({ launch: adoptedLaunch('codex') });
    const result = await apiResume.resumeLaneRuntime(adoptedInput(), deps);

    assert.deepEqual(result, { ok: true, id: ADOPTED_SESSION_ID });
    const args = calls.create[0][1].args;
    assert.ok(args.includes('resume') && args.includes(ADOPTED_AGENT_ID), `the resume subcommand rides: ${args.join(' ')}`);
    assert.ok(!args.includes('-m') && !args.includes('--model'), `no model flag: ${args.join(' ')}`);
    // The codex posture is unaffected by the skipped model step.
    assert.ok(args.join('\u0000').includes(CODEX_ASK_USER_INPUT_OFF.join('\u0000')), `the feature pin rides: ${args.join(' ')}`);
    assert.ok(args.includes('--sandbox') && args.includes('workspace-write'), `the lane posture rides: ${args.join(' ')}`);
    assert.ok(args.includes('--ask-for-approval'));
    assert.deepEqual(args.slice(-2), ['--add-dir', '/repo/one/.git'], 'a worktree lane can still commit');
    assert.deepEqual(calls.git, ['/repo/one'], 'the git common dir is read for a Codex lane');
    assert.deepEqual(calls.spawn, [[ADOPTED_SESSION_ID, { ticketId: ADOPTED_TICKET }]]);
  });
});

test('a recorded harness that is NON-EMPTY and unknown is still refused', async () => {
  await withResumeState({ sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps();
    const result = await apiResume.resumeLaneRuntime(adoptedInput({ harness: 'foo-cli' }), deps);

    assert.equal(result.ok, false);
    assert.equal(result.code, 'resume_launch_failed');
    assert.match(result.message, /unsupported_harness/);
    assert.deepEqual(calls.create, [], 'nothing was spawned without the lane argv');
    assert.deepEqual(calls.spawn, [], 'and no arm was marked for a launch that never happened');
  });
});

test('lane CREATE still requires an explicit model; AGENT_HARNESS is the one inverse table', () => {
  const { buildLaneArgv, AGENT_HARNESS, HARNESS_AGENT } = require('../lib/program/lane-launch');

  const refused = buildLaneArgv({ harness: 'claude-code', model: '' });
  assert.equal(refused.applied, false, 'launchLaneSession still refuses a model-less create');
  assert.equal(refused.reason, 'none');

  const kept = buildLaneArgv({
    harness: 'claude-code', model: '', args: ['--resume', ADOPTED_AGENT_ID], keepLaunchModel: true,
  });
  assert.equal(kept.applied, true);
  assert.deepEqual(kept.args, ['--resume', ADOPTED_AGENT_ID], 'the resolved argv is left exactly as it came');

  // One table, both directions: the harness is never a second literal.
  for (const [harness, agent] of Object.entries(HARNESS_AGENT)) {
    assert.equal(AGENT_HARNESS[agent], harness);
  }
  assert.equal(AGENT_HARNESS.gemini, undefined, 'an unknown agent derives no harness');
});

test('production wiring is the real resolver and the real create (the injected seams are optional)', async () => {
  // No deps at all: the module must fall back to its own production seams without throwing at the
  // resolution step — and with a resolver that says no, the lane is refused before anything launches.
  await withResumeState({ identity: null }, async () => {
    const result = await apiResume.resumeLaneRuntime(input());
    assert.equal(result.ok, false);
    assert.equal(result.code, 'resume_no_transcript');
  });
});
