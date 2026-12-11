'use strict';

// The launch contract for ONE private TMPDIR per delegated worker.
//
// The failure this guards: a delegated CTM worker inherited the SERVER's host TMPDIR, so a worker
// cleanup could delete shared temp content. The cure is that a worker's TMPDIR no longer NAMES
// anything shared.
//
// The first describe block is the contract test: every branch resolveWorkerLaunchParams can return an env for
// (agent claude/codex/dsh × profile implementation/review × create/resume) carries
// TMPDIR === TMP === TEMP === CTM_WORKER_TMPDIR under the worker parent, plus the host pointer.
// NOTHING here creates a directory — resolveWorkerLaunchParams is pure string work, and the
// one create-path case uses an injected `ensure` stub (no /tmp/ctmworkers* ever appears).

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const {
  resolveWorkerLaunchParams,
  resolveCreateLaunchParams,
  applyWorkerTmpRoot,
} = require('../lib/create/resolve-launch-params');
const { workerTmpParent } = require('../lib/worker-tmp-root');

// A fixed UUID keeps the expected root name exact (never random): `W` + the first 12 hex digits.
const WORKER_ID = '5e558b8b-5e55-44a6-83d6-9857b9162de3';
const EXPECTED_ROOT_NAME = `W${WORKER_ID.replace(/-/g, '').slice(0, 12).toLowerCase()}`;
const REPORT_PATH = `/data/worker-reports/${WORKER_ID}.md`;
const TMP_KEYS = ['TMPDIR', 'TMP', 'TEMP', 'CTM_WORKER_TMPDIR'];
const FAKE_TOKEN = `ctmw_${'7'.repeat(32)}`;

// The env is mutated in before()/after(), never at module top level.
let envBackup = null;

before(() => {
  envBackup = {};
  for (const key of ['CTM_WORKER_PRIVATE_TMPDIR', 'CTM_TEST_HOST_TMPDIR']) envBackup[key] = process.env[key];
  // The kill switch is default-ON; the ON cases below assert the overlay against a known host
  // pointer, and the OFF case flips it inside its own test with a scoped restore.
  delete process.env.CTM_WORKER_PRIVATE_TMPDIR;
  process.env.CTM_TEST_HOST_TMPDIR = '/host/tmp';
});

after(() => {
  if (!envBackup) return;
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  envBackup = null;
});

// The minimal valid opts for a worker launch (read off the existing resolveWorkerLaunchParams
// tests in tests/worker-launch-env.test.js): no ownedPaths, so the Claude CLI-version assertion is
// skipped; `claudeVersion` stays absent.
function workerOpts({ agent, workerProfile, resumeSessionId }) {
  return {
    agent,
    workerProfile,
    alias: agent === 'claude' ? 'anthropic-oauth' : 'test-route',
    model: agent === 'claude' ? 'claude-sonnet-5' : 'gpt-5',
    token: FAKE_TOKEN,
    proxyPort: 3459,
    briefPath: '/data/worker-briefs/brief.md',
    cwd: '/tmp/proj',
    reportPath: REPORT_PATH,
    ...(resumeSessionId ? { resumeSessionId } : {}),
  };
}

function assertWorkerTmpEnv(env, label) {
  for (const key of TMP_KEYS) {
    assert.equal(env[key], env.TMPDIR, `${label}: ${key} must equal TMPDIR`);
  }
  assert.ok(path.isAbsolute(env.TMPDIR), `${label}: TMPDIR must be absolute`);
  assert.equal(path.basename(env.TMPDIR), EXPECTED_ROOT_NAME, `${label}: root name is W<first 12 hex>`);
  assert.equal(path.dirname(env.TMPDIR), workerTmpParent(), `${label}: root sits under the worker parent`);
  assert.equal(env.CTM_TEST_HOST_TMPDIR, '/host/tmp', `${label}: the host temp pointer is carried as data`);
}

describe('resolveWorkerLaunchParams: one private TMPDIR per worker', () => {
  for (const agent of ['claude', 'codex', 'dsh']) {
    for (const workerProfile of ['implementation', 'review']) {
      for (const resume of [false, true]) {
        const label = `agent=${agent} profile=${workerProfile} ${resume ? 'resume' : 'create'}`;
        test(`${label}: TMPDIR/TMP/TEMP/CTM_WORKER_TMPDIR point at the worker's private root`, () => {
          const launch = resolveWorkerLaunchParams(
            workerOpts({ agent, workerProfile, resumeSessionId: resume ? 'provider-thread-1' : undefined }),
          );
          assertWorkerTmpEnv(launch.env, label);
        });
      }
    }
  }

  test('the on-case is non-vacuous: the keys are ABSENT with CTM_WORKER_PRIVATE_TMPDIR=0', () => {
    const prior = process.env.CTM_WORKER_PRIVATE_TMPDIR;
    process.env.CTM_WORKER_PRIVATE_TMPDIR = '0';
    try {
      const launch = resolveWorkerLaunchParams(workerOpts({ agent: 'claude', workerProfile: 'implementation' }));
      for (const key of TMP_KEYS) assert.equal(launch.env[key], undefined, `kill switch off: ${key} must be absent`);
      assert.equal(launch.env.CTM_TEST_HOST_TMPDIR, undefined, 'kill switch off: no host pointer either');
    } finally {
      if (prior === undefined) delete process.env.CTM_WORKER_PRIVATE_TMPDIR;
      else process.env.CTM_WORKER_PRIVATE_TMPDIR = prior;
    }
  });

  test('a reportPath whose basename is not a UUID adds nothing and never throws', () => {
    // (an empty reportPath is excluded: buildWorkerRoleArgs rejects a non-absolute path for its own
    // reasons, unrelated to this contract — every entry here is a legal report path with a non-UUID basename.)
    for (const reportPath of ['/tmp/report.md', '/tmp/brief', '/tmp/not-a-uuid.md', '/tmp/5e55948f.md']) {
      for (const agent of ['claude', 'codex', 'dsh']) {
        let launch;
        assert.doesNotThrow(() => {
          launch = resolveWorkerLaunchParams({ ...workerOpts({ agent, workerProfile: 'implementation' }), reportPath });
        });
        for (const key of TMP_KEYS) {
          assert.equal(launch.env[key], undefined, `agent=${agent} reportPath=${reportPath}: ${key} must be absent`);
        }
      }
    }
  });
});

describe('applyWorkerTmpRoot: the create-site step', () => {
  test('a set marker -> ensure called once and all four keys set to its return', () => {
    const calls = [];
    const env = { CTM_WORKER_TMPDIR: `/tmp/ctmworkers501/${EXPECTED_ROOT_NAME}`, PATH: '/usr/bin' };
    const returned = applyWorkerTmpRoot(env, {
      ensure: (rootPath) => {
        calls.push(rootPath);
        return `/private/tmp/ctmworkers501/${EXPECTED_ROOT_NAME}`;
      },
    });
    assert.equal(returned, env, 'the step mutates and returns the same env object');
    assert.deepEqual(calls, [`/tmp/ctmworkers501/${EXPECTED_ROOT_NAME}`], 'ensure is called with the marker value');
    for (const key of TMP_KEYS) assert.equal(env[key], `/private/tmp/ctmworkers501/${EXPECTED_ROOT_NAME}`, `${key} is the ensured realpath`);
    assert.equal(env.PATH, '/usr/bin', 'nothing else is touched');
  });

  test('an ensure that throws makes the throw PROPAGATE (fail closed, never a host fallback)', () => {
    const env = { CTM_WORKER_TMPDIR: `/tmp/ctmworkers501/${EXPECTED_ROOT_NAME}`, TMPDIR: '/host/tmp' };
    const boom = Object.assign(new Error('WORKER_TMP_UNSAFE: nope'), { code: 'WORKER_TMP_UNSAFE' });
    assert.throws(
      () => applyWorkerTmpRoot(env, { ensure: () => { throw boom; } }),
      (error) => error === boom,
    );
    assert.equal(env.TMPDIR, '/host/tmp', 'the host TMPDIR is NOT adopted when creation fails');
  });

  test('no marker (absent, empty, or non-string) -> env is byte-identical', () => {
    for (const marker of [undefined, '', 0, null, {}]) {
      const env = { TMPDIR: '/host/tmp', PATH: '/usr/bin', CTM_WORKER_TMPDIR: marker };
      let ensured = 0;
      applyWorkerTmpRoot(env, { ensure: () => { ensured += 1; return '/should/not/appear'; } });
      assert.equal(ensured, 0, `marker=${JSON.stringify(marker)}: ensure must not be called`);
      assert.deepEqual(env, { TMPDIR: '/host/tmp', PATH: '/usr/bin', CTM_WORKER_TMPDIR: marker });
    }
    // ... and with the key absent entirely.
    const bare = { TMPDIR: '/host/tmp' };
    applyWorkerTmpRoot(bare, { ensure: () => { throw new Error('must not run'); } });
    assert.deepEqual(bare, { TMPDIR: '/host/tmp' });
  });
});

// The REAL create path (its wiring). The marker is pointed at a mkdtemp'd parent
// (exempt from the no-in-tree-writes hygiene rule) that is NOT /tmp/ctmworkers*, so the directory this proves is created is torn down here
// and nothing ever lands under the shared worker parent.
describe('resolveCreateLaunchParams: the create site ensures the root', () => {
  const fs = require('node:fs');

  function launchCtx(envOverrides) {
    return {
      msg: { title: '', label: '', cmd: 'sh', args: [], cwd: '/tmp/proj', env: { ...envOverrides } },
      ws: null, id: WORKER_ID, preparedLaunchPlan: {},
      serverConfig: { SHELL: '/bin/sh', HOME: '/tmp' }, cwd: '/tmp/proj', PORT: 3456,
      codexResumeCwdGuardEnabled: false, nativeAgentModelArgsEnabled: false,
      nativeModelArgsTraceEnabled: false, codexSandboxFlagEnabled: false,
      approvalHookSandboxFlagEnabled: false, wsSend: () => {}, detachOwnerMutation: () => {},
      recordCodexResumeCwdMismatch: () => {}, withCodexResumeCd: (args) => args,
      isResumeLaunchFn: () => false, prependMemdaBinToSessionPath: () => {},
      executionLocalityEnv: () => ({}), recordSessionDiagnostic: () => {},
      isPrimaryInstance: true, instanceRole: 'primary',
    };
  }

  test('a set marker creates/validates the root and points TMPDIR/TMP/TEMP at its realpath', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-tmp-launch-'));
    const marker = path.join(parent, EXPECTED_ROOT_NAME);
    try {
      const env = resolveCreateLaunchParams(launchCtx({ CTM_WORKER_TMPDIR: marker })).env;
      const real = fs.realpathSync(marker);
      for (const key of TMP_KEYS) assert.equal(env[key], real, `${key} is the ensured realpath`);
      assert.ok(fs.statSync(marker).isDirectory(), 'the root really exists');
      assert.equal(fs.statSync(marker).mode & 0o777, 0o700, 'the root is mode 0700');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('an unusable root name throws out of the builder (fail closed -> session_setup_failed)', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-tmp-launch-'));
    try {
      assert.throws(
        () => resolveCreateLaunchParams(launchCtx({ CTM_WORKER_TMPDIR: path.join(parent, 'not-a-worker-name') })),
        (error) => error.code === 'WORKER_TMP_UNSAFE',
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('no marker -> the launch env keeps today\'s TMPDIR and gains no CTM_WORKER_TMPDIR', () => {
    const env = resolveCreateLaunchParams(launchCtx({})).env;
    assert.equal(env.CTM_WORKER_TMPDIR, undefined, 'no marker means no worker tmp marker');
    assert.equal(env.TMPDIR, process.env.TMPDIR, 'an ordinary launch keeps the inherited TMPDIR');
  });
});
