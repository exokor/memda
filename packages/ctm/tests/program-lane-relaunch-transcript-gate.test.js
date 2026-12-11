'use strict';

// @test-inputs: ../lib/resume-preflight.js ../lib/program/lane-launch.js ../lib/lead-session-policy.js ../server/parts/34-api-resume.js ../server/state.js

// The transcript gate on the two CLOSED-session resume doors that had
// none. `resumeLaneRuntime` (a closed program lane's relaunch) and `resumeEmRuntime` (the program
// EM's relaunch) both used to spawn a resume with whatever id the resolver handed back, so a stale id
// reached Claude Code's conversation picker instead of a typed refusal.
//
//   * a MISSING transcript is refused `resume_no_transcript`, the provider's own `preflight_code`
//     rides along, and `createSession` is NEVER called (no PTY is ever spawned for a dead id);
//   * an EXISTING transcript lets the launch through with `argv` EXACTLY `['--resume', <id>]`;
//   * a launch with no resume id, or a provider the preflight does not gate, is untouched.
//
// The REAL `lib/resume-preflight.js` runs against a temp HOME (a synthetic `<id>.jsonl` under
// `<home>/.claude/projects/<project>/`) and a stub `claude` CLI on a temp PATH — no real CLI, no login
// and no network. `resolveLaunch` / `createSession` / `isLive` are injected, so no PTY exists either.
// Every id, path and title below is synthetic.
//
// Tier: unit. The `S` bindings the runtime reads are installed per test and restored afterwards.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const S = require('../server/state');
const apiResume = require('../server/parts/34-api-resume');

const SESSION_ID = 'sess-lane-0001';
const AGENT_ID = '11111111-2222-4333-8444-555555555555';
const TICKET = 'lane_synth0001';

const OPEN_TEMP_DIRS = [];
test.after(() => {
  for (const dir of OPEN_TEMP_DIRS.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-gate-'));
  OPEN_TEMP_DIRS.push(home);
  return home;
}

/** A stub `claude` on a temp PATH, so the CLI preflight passes without a real binary or a login. */
function availableClaudeCli(home) {
  const bin = path.join(home, 'test-bin');
  fs.mkdirSync(bin, { recursive: true });
  const cli = path.join(bin, 'claude');
  fs.writeFileSync(cli, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(cli, 0o755);
  return {
    cacheFile: path.join(home, 'agent-cli-cache.json'),
    env: { PATH: bin },
    extraBinDirs: [],
    now: 1000,
  };
}

function writeTranscript(home, id, { configDir } = {}) {
  const base = configDir || path.join(home, '.claude');
  const file = path.join(base, 'projects', '-repo-synth', `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"type":"user"}\n{"type":"assistant"}\n');
  return file;
}

/**
 * CLI-probe options that resolve NO provider binary: an empty PATH directory AND an empty
 * `extraBinDirs`, so CTM's standard fallback dirs (including the host's own real `claude`) are not
 * consulted. This is the shape `lib/launch-plan-worker.js` passes as `agentCliOpts`, pinned to the
 * "CLI absent" outcome.
 */
function cliAbsentOpts(home) {
  const bin = path.join(home, 'empty-bin');
  fs.mkdirSync(bin, { recursive: true });
  return {
    env: { PATH: bin },
    extraBinDirs: [],
    cacheFile: path.join(home, 'agent-cli-cache.json'),
    now: 1000,
  };
}


// Every top-level `S` binding the two runtimes read (server/parts/34-api-resume.js -> server/state.js).
const S_KEYS = ['sessions', 'serverConfig'];

async function withResumeState({ home, sessions = [] }, fn) {
  const saved = new Map(S_KEYS.map((key) => [key, S[key]]));
  S.sessions = new Map(sessions.map((id) => [id, { id }]));
  S.serverConfig = { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  try {
    return await fn();
  } finally {
    for (const key of S_KEYS) {
      if (saved.get(key) === undefined) delete S[key];
      else S[key] = saved.get(key);
    }
  }
}

/** The launch request shape `_resolveResumeLaunchRequest` returns for a resumable claude lane. */
function launchOf({ home, agentType = 'claude', resumeSessionId = AGENT_ID, cwd = '/repo/synth', args, codexRolloutPath } = {}) {
  return {
    ok: true,
    id: SESSION_ID,
    ctmSessionId: SESSION_ID,
    resumeSessionId,
    agentType,
    cmd: agentType,
    args: args || (agentType === 'codex' ? ['resume', resumeSessionId] : ['--resume', resumeSessionId]),
    cwd,
    title: 'synthetic lane',
    homeDir: home,
    claudeConfigDir: path.join(home, '.claude'),
    codexRolloutPath,
    // Production input: `_resolveResumeLaunchRequest` now carries the picked agent row, so the
    // preflight can read its stored `jsonl_path`/`project_path` exactly as lib/launch-plan-worker.js.
    agentRow: null,
    agentCliOpts: availableClaudeCli(home),
  };
}

function runtimeDeps({ launch, landed = true } = {}) {
  const calls = { create: [], spawn: [], resolve: [] };
  return {
    calls,
    deps: {
      resolveLaunch: (payload, options) => { calls.resolve.push([payload, options]); return launch; },
      createSession: async (ws, msg) => {
        calls.create.push([ws, msg]);
        if (landed) S.sessions.set(msg.id, { id: msg.id });
      },
      gitCommonDirOf: async (cwd) => `${cwd}/.git`,
      markProgramLaneSpawn: (id, opts) => { calls.spawn.push([id, opts]); },
    },
  };
}

const laneInput = (extra = {}) => ({ ctmSessionId: SESSION_ID, harness: 'claude-code', model: '', ticketId: TICKET, ...extra });

// ─── resumeLaneRuntime ───────────────────────────────────────────────────────────────────────────

test('a lane relaunch with a MISSING transcript is refused resume_no_transcript and never spawns', async () => {
  const home = tempHome();
  await withResumeState({ home, sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps({ launch: launchOf({ home }) });
    const out = await apiResume.resumeLaneRuntime(laneInput(), deps);

    assert.equal(out.ok, false);
    assert.equal(out.code, 'resume_no_transcript');
    assert.equal(out.preflight_code, 'missing_claude_transcript');
    assert.match(out.message, /local Claude transcript file is missing/);
    assert.match(out.message, new RegExp(AGENT_ID));
    assert.deepEqual(calls.create, [], 'no PTY is spawned for a dead id');
    assert.deepEqual(calls.spawn, [], 'the lane is not even marked as spawning');
  });
});

test('a lane relaunch with an EXISTING transcript spawns exactly the resume argv', async () => {
  const home = tempHome();
  writeTranscript(home, AGENT_ID);
  await withResumeState({ home, sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps({ launch: launchOf({ home }) });
    const out = await apiResume.resumeLaneRuntime(laneInput(), deps);

    assert.deepEqual(out, { ok: true, id: SESSION_ID });
    assert.equal(calls.create.length, 1, 'exactly one create');
    const [ws, msg] = calls.create[0];
    assert.equal(ws, null);
    assert.equal(msg.id, SESSION_ID, 'the CTM id never moves');
    assert.equal(msg.cmd, 'claude');
    assert.deepEqual(msg.args, ['--resume', AGENT_ID], 'argv is exactly the provider resume command');
    assert.equal(msg.cwd, '/repo/synth');
    // The lane marker is placed BEFORE the create, so the relaunched lane is a LANE, not a plain lead.
    assert.deepEqual(calls.spawn, [[SESSION_ID, { ticketId: TICKET }]]);
  });
});

test('the lane gate honours a custom CLAUDE_CONFIG_DIR', async () => {
  const home = tempHome();
  const configDir = path.join(home, 'claude-config');
  writeTranscript(home, AGENT_ID, { configDir });
  await withResumeState({ home, sessions: [] }, async () => {
    const launch = launchOf({ home });
    launch.claudeConfigDir = configDir;
    const { deps, calls } = runtimeDeps({ launch });
    const out = await apiResume.resumeLaneRuntime(laneInput(), deps);
    assert.deepEqual(out, { ok: true, id: SESSION_ID });
    assert.equal(calls.create.length, 1);
    assert.deepEqual(calls.create[0][1].args, ['--resume', AGENT_ID]);
  });
});

test('a lane launch with no resume id (a non-resumable provider argv) is not gated', async () => {
  const home = tempHome();
  await withResumeState({ home, sessions: [] }, async () => {
    const launch = launchOf({ home, agentType: 'aider', resumeSessionId: '', args: [] });
    const { deps, calls } = runtimeDeps({ launch });
    const out = await apiResume.resumeLaneRuntime(laneInput({ harness: 'aider' }), deps);
    // buildLaneArgv refuses an unsupported harness, so the refusal is resume_launch_failed — the
    // point is that the TRANSCRIPT gate did not fire first.
    assert.equal(out.ok, false);
    assert.equal(out.code, 'resume_launch_failed');
  });
});

// ─── resumeEmRuntime ─────────────────────────────────────────────────────────────────────────────

test('an EM relaunch with a MISSING transcript is refused resume_no_transcript and never spawns', async () => {
  const home = tempHome();
  await withResumeState({ home, sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps({ launch: launchOf({ home }) });
    const out = await apiResume.resumeEmRuntime({ ctmSessionId: SESSION_ID }, deps);

    assert.equal(out.ok, false);
    assert.equal(out.status, 400, 'this door keeps its own {status, code, error} shape');
    assert.equal(out.code, 'resume_no_transcript');
    assert.equal(out.preflight_code, 'missing_claude_transcript');
    assert.equal(out.error, out.message, 'the human message is the error text');
    assert.deepEqual(calls.create, [], 'nothing is created for a dead id');
  });
});

test('an EM relaunch with an EXISTING transcript spawns exactly the resume argv', async () => {
  const home = tempHome();
  writeTranscript(home, AGENT_ID);
  await withResumeState({ home, sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps({ launch: launchOf({ home }) });
    deps.isLive = () => true;
    const out = await apiResume.resumeEmRuntime({ ctmSessionId: SESSION_ID }, deps);

    assert.deepEqual(out, { ok: true, id: SESSION_ID });
    assert.equal(calls.create.length, 1);
    const [ws, msg] = calls.create[0];
    assert.equal(ws, null);
    assert.equal(msg.id, SESSION_ID);
    assert.deepEqual(msg.args, ['--resume', AGENT_ID], 'the EM resume argv is the provider command, verbatim');
  });
});

test('an EM launch that names no provider is not gated (the preflight is claude/codex only)', async () => {
  const home = tempHome();
  await withResumeState({ home, sessions: [] }, async () => {
    const launch = launchOf({ home, agentType: '', resumeSessionId: '', args: [] });
    const { deps, calls } = runtimeDeps({ launch });
    deps.isLive = () => true;
    const out = await apiResume.resumeEmRuntime({ ctmSessionId: SESSION_ID }, deps);
    assert.deepEqual(out, { ok: true, id: SESSION_ID });
    assert.deepEqual(calls.create[0][1].args, []);
  });
});

// ─── the gate itself ─────────────────────────────────────────────────────────────────────────────

test('a codex launch is gated on its rollout, and a missing rollout refuses resume_no_transcript', async () => {
  const home = tempHome();
  await withResumeState({ home, sessions: [] }, async () => {
    // A codex rollout path that does not exist: the preflight names the missing rollout rather than
    // delegating to the CLI probe (which would report `agent_cli_not_found` — a different gate).
    const launch = launchOf({
      home,
      agentType: 'codex',
      codexRolloutPath: path.join(home, 'codex-rollouts', `${AGENT_ID}.jsonl`),
    });
    const { deps, calls } = runtimeDeps({ launch });
    const out = await apiResume.resumeEmRuntime({ ctmSessionId: SESSION_ID }, deps);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'resume_no_transcript');
    assert.equal(out.preflight_code, 'missing_codex_rollout');
    assert.deepEqual(calls.create, []);
  });
});

test('a preflight that THROWS leaves the launch to proceed exactly as before', async () => {
  const home = tempHome();
  await withResumeState({ home, sessions: [] }, async () => {
    const { deps, calls } = runtimeDeps({ launch: launchOf({ home }) });
    deps.validateResumeTarget = () => { throw new Error('preflight exploded'); };
    const out = await apiResume.resumeLaneRuntime(laneInput(), deps);
    assert.deepEqual(out, { ok: true, id: SESSION_ID }, 'a throwing preflight is not a proven absence');
    assert.equal(calls.create.length, 1);
  });
});

test('an injected preflight that names a MISSING transcript refuses, and its code rides along', async () => {
  const home = tempHome();
  await withResumeState({ home, sessions: [] }, async () => {
    const seen = [];
    const { deps, calls } = runtimeDeps({ launch: launchOf({ home }) });
    deps.validateResumeTarget = (options) => {
      seen.push(options);
      return { ok: false, code: 'missing_claude_transcript', message: 'synthetic missing transcript for tests' };
    };
    const out = await apiResume.resumeLaneRuntime(laneInput(), deps);
    assert.equal(out.code, 'resume_no_transcript');
    assert.equal(out.preflight_code, 'missing_claude_transcript');
    assert.deepEqual(calls.create, []);
    assert.equal(seen.length, 1, 'exactly one preflight read');
    assert.equal(seen[0].agentType, 'claude');
    assert.equal(seen[0].resumeId, AGENT_ID, 'the provider resume id is what is proven');
  });
});

// ─── the CLI probe must never be a refusal (a false refusal is worse than the stale-id bug) ───────

test('a claude lane whose transcript EXISTS is never refused because the CLI probe cannot find a CLI', async () => {
  const home = tempHome();
  writeTranscript(home, AGENT_ID);
  await withResumeState({ home, sessions: [] }, async () => {
    const cliOpts = cliAbsentOpts(home);
    // Direct proof that the probe really fails here (the transcript is found first, so the code is
    // the CLI-probe code, never `missing_claude_transcript`).
    const probed = require('../lib/resume-preflight').validateResumeTarget({
      agentType: 'claude',
      resumeId: AGENT_ID,
      cwd: '/repo/synth',
      claudeConfigDir: path.join(home, '.claude'),
      homeDir: home,
      agentCliOpts: cliOpts,
    });
    assert.equal(probed.ok, false, 'the probe cannot resolve a CLI from the pinned-empty dirs');
    assert.equal(probed.code, 'agent_cli_not_found', 'the refusal is the CLI probe, not a missing transcript');

    const launch = launchOf({ home });
    launch.agentCliOpts = cliOpts;
    const warn = [];
    const realWarn = console.warn;
    console.warn = (...args) => warn.push(args);
    let out;
    try {
      const { deps, calls } = runtimeDeps({ launch });
      out = await apiResume.resumeLaneRuntime(laneInput(), deps);
      assert.deepEqual(out, { ok: true, id: SESSION_ID },
        'an existing transcript is never refused because the CLI probe could not find a binary');
      assert.equal(calls.create.length, 1);
      assert.deepEqual(calls.create[0][1].args, ['--resume', AGENT_ID]);
    } finally {
      console.warn = realWarn;
    }
    assert.ok(warn.some(([line]) => /agent_cli_not_found/.test(String(line))),
      'the ignored probe refusal is reported, not swallowed');
  });
});

test('any non-transcript preflight failure proceeds with a warning, and never spawns a refusal', async () => {
  const home = tempHome();
  await withResumeState({ home, sessions: [] }, async () => {
    for (const code of ['agent_cli_not_found', 'agent_cli_updating', 'agent_disabled', 'synthetic_other']) {
      const { deps, calls } = runtimeDeps({ launch: launchOf({ home }) });
      deps.isLive = () => true;
      deps.validateResumeTarget = () => ({ ok: false, code, message: `synthetic ${code}` });
      const warn = [];
      const realWarn = console.warn;
      console.warn = (...args) => warn.push(args);
      let out;
      try {
        out = await apiResume.resumeEmRuntime({ ctmSessionId: SESSION_ID }, deps);
      } finally {
        console.warn = realWarn;
      }
      assert.deepEqual(out, { ok: true, id: SESSION_ID }, `${code}: a non-transcript failure is not a refusal`);
      assert.equal(calls.create.length, 1, `${code}: the EM is still spawned`);
      assert.deepEqual(calls.create[0][1].args, ['--resume', AGENT_ID], `${code}: argv is unchanged`);
      assert.ok(warn.some(([line]) => String(line).includes(code)), `${code}: the failure is warned`);
    }
  });
});

test('the resolved agent row\'s stored transcript path is consulted (the production input)', async () => {
  const home = tempHome();
  // The transcript lives OUTSIDE `<claudeConfigDir>/projects/*`, so only the agent row's stored
  // `jsonl_path` can resolve it — the readdirSync scan would miss it.
  const stored = path.join(home, 'elsewhere', `${AGENT_ID}.jsonl`);
  fs.mkdirSync(path.dirname(stored), { recursive: true });
  fs.writeFileSync(stored, '{"type":"user"}\n{"type":"assistant"}\n');
  await withResumeState({ home, sessions: [] }, async () => {
    const launch = launchOf({ home });
    launch.agentRow = { jsonl_path: stored, project_path: '/repo/synth' };
    const { deps, calls } = runtimeDeps({ launch });
    const out = await apiResume.resumeLaneRuntime(laneInput(), deps);
    assert.deepEqual(out, { ok: true, id: SESSION_ID });
    assert.equal(calls.create.length, 1, 'the stored transcript path proves the id is resumable');
    assert.deepEqual(calls.create[0][1].args, ['--resume', AGENT_ID]);
  });
});

