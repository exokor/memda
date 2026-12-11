'use strict';
// The installed legacy guard is a COPY, refreshed only by an installer. A box whose copy
// predates a rule the source of truth carries (observed live: rule (c)) enforces a refusal
// nothing else wants, so a lease-free pull refreshes its OWN stale copy in place — and touches nothing
// else. `guard-install.js#ensureLegacyGuardCurrent` is the one entry point; this file pins every state
// it must distinguish (missing / foreign / current / stale-ours / enrolled v2).
//
// That refresh renders from the LANDED tree, never from whichever checkout ran `land`.
// `renderLandedGuardScript` reads the guard script's committed bytes on `refs/heads/<target>` of the
// repository being installed into, so `node <feature-worktree>/packages/ctm/bin/land.js sync`
// (UNLANDED code) can never copy its own guard into the shared `<common>/hooks`. A repository with
// nothing landed — no target ref, or no guard script in that tree — is `unlanded`: nothing is written.
//
// The installer itself is filesystem work over `<common>/hooks` and `<common>/landing/publication-control`.
// The cases that pin the LANDED render need a real repository (that is where a target tree lives), so
// this file builds scratch repos under os.tmpdir() with their own identity and the host's global/system
// git config switched off. The integration half (a real guard, a live lease, a real `land sync
// --pull-only`) lives in tests-integration/landing-sync.test/init/02.js.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { binDirName } = require('@memda/shared/repo-root.js');
const guardInstall = require('../lib/landing/guard-install');

const tmpDirs = [];

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      /* expected: a fixture directory already removed — the OS tmp dir is swept regardless */
    }
  }
});

// A bare "common git dir" — all the installer needs. No repository, no git child.
function mkCommon() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-guard-refresh-'));
  tmpDirs.push(dir);
  return dir;
}

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Guard Test',
  GIT_AUTHOR_EMAIL: 'landing-guard-test@example.com',
  GIT_COMMITTER_NAME: 'Landing Guard Test',
  GIT_COMMITTER_EMAIL: 'landing-guard-test@example.com',
};

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function hookPath(common) {
  return guardInstall.guardHookPath(common, guardInstall.GUARD_HOOK_NAME);
}

function writeHook(common, content) {
  const hook = hookPath(common);
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, content, { mode: 0o755 });
  return hook;
}

// The guard script's path INSIDE a repository — `<bin dir>/landing-ref-guard.sh`, the same name
// `guard-install.js#guardScriptRelativePath` resolves out of its own tree, so the fixture commits the
// copy where the landed read looks for it in both the tools checkout and the OSS export.
const GUARD_REL = path.join(binDirName(__dirname), 'landing-ref-guard.sh');

// A line only the TARGET TREE's copy carries. With it, "the refresh installed the landed bytes, not
// the running checkout's" is a property of the content rather than of a path — the landed render is
// the running render plus exactly this line.
const LANDED_ONLY_LINE = '# fixture: this line exists only in the target tree';

function landedSource() {
  const source = fs.readFileSync(guardInstall.GUARD_SCRIPT, 'utf8');
  const eol = source.indexOf('\n');
  return `${source.slice(0, eol + 1)}${LANDED_ONLY_LINE}\n${source.slice(eol + 1)}`;
}

// A REAL repository whose committed guard script DIFFERS from the running checkout's — the shape a
// feature worktree installs into the shared hooks. `common` is its git directory; `refs` are the
// branches its committed tree carries.
function mkRepo({ guard = true, refs = ['main', 'release'] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-guard-repo-'));
  tmpDirs.push(dir);
  git(dir, ['init', '-q', '-b', 'main', '.']);
  git(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  git(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  fs.writeFileSync(path.join(dir, 'count.txt'), 'base\n');
  if (guard) {
    const target = path.join(dir, GUARD_REL);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, landedSource());
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'seed']);
  for (const ref of refs) {
    if (ref !== 'main') git(dir, ['branch', ref]);
  }
  return { dir, common: path.join(dir, '.git') };
}

// The same file a box that last ran `land guard install` before the rule existed carries: the fresh render with
// rule (c)'s block cut out.
function staleOurs() {
  const lines = guardInstall.renderGuardScript('main').split('\n');
  const start = lines.findIndex((line) => line.includes('# (c)'));
  assert.ok(start >= 0, 'the fresh guard carries the rule (c) block');
  const end = lines.findIndex((line, index) => index > start && line === '  fi');
  assert.ok(end > start, 'the rule (c) block closes with its own `fi`');
  const stale = [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n');
  assert.ok(!stale.includes('LAND_PULL_FF:-'), 'the stale copy really predates rule (c)');
  assert.ok(stale.includes(guardInstall.GUARD_MARKER), 'and it is still OURS (it carries the marker)');
  return stale;
}

const V2_CONTROL = {
  contract: 1, controlVersion: 2, revision: 1, installationId: 'pool-4242', publisherId: 'pool-4242',
  target: 'main', remote: 'origin', remoteUrl: '/tmp/origin.git', remoteBranch: 'main',
  activeEpochId: null, publication: 'open', owner: null, reason: null, promotion: null,
  integration: {
    mode: 'optimistic-main',
    ref: 'refs/heads/main',
    validatedRef: 'refs/heads/validated/main',
    generation: 1,
    intentId: null,
    expectedFrom: null,
    expectedTo: null,
  },
};

function enrollV2(common) {
  const dir = path.join(common, 'landing', 'publication-control');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'control.json'), `${JSON.stringify(V2_CONTROL, null, 2)}\n`);
}

describe('the refresh renders from the LANDED tree, never from the running checkout', () => {
  test('the refresh installs the TARGET TREE’s bytes, not the running file’s', () => {
    const { common } = mkRepo();
    // Precondition: the two sources really differ — the fixture's committed copy carries a line the
    // running checkout's file does not.
    assert.notStrictEqual(guardInstall.renderLandedGuardScript(common, 'main'), guardInstall.renderGuardScript('main'));

    const stale = staleOurs();
    const hook = writeHook(common, stale);
    const result = guardInstall.ensureLegacyGuardCurrent(common, 'main');

    assert.strictEqual(result.refreshed, true);
    assert.strictEqual(result.state, 'refreshed');
    assert.strictEqual(result.hook, hook);
    const refreshed = fs.readFileSync(hook, 'utf8');
    assert.notStrictEqual(refreshed, stale);
    assert.notStrictEqual(refreshed, guardInstall.renderGuardScript('main'), 'the running checkout’s bytes are NOT what got installed');
    assert.ok(refreshed.includes(LANDED_ONLY_LINE), 'the target tree’s own line is on the box');
    assert.strictEqual(
      refreshed.replace(`${LANDED_ONLY_LINE}\n`, ''),
      guardInstall.renderGuardScript('main'),
      'exactly the target tree’s bytes, baked for the target and nothing else',
    );
    assert.strictEqual(fs.statSync(hook).mode & 0o777, 0o755, 'still executable');
    // Idempotent: a second call finds the landed copy current and writes nothing.
    assert.deepStrictEqual(guardInstall.ensureLegacyGuardCurrent(common, 'main'), { refreshed: false, state: 'current' });
  });

  test('a landed copy already on the box is left byte-identical and rewrites nothing', () => {
    const { common } = mkRepo();
    const landed = guardInstall.renderLandedGuardScript(common, 'main');
    const hook = writeHook(common, landed);
    assert.deepStrictEqual(guardInstall.ensureLegacyGuardCurrent(common, 'main'), { refreshed: false, state: 'current' });
    assert.strictEqual(fs.readFileSync(hook, 'utf8'), landed);
  });

  test('our own stale copy is refreshed in place, to the LANDED render', () => {
    const { common } = mkRepo();
    const stale = staleOurs();
    const hook = writeHook(common, stale);
    const result = guardInstall.ensureLegacyGuardCurrent(common, 'main');
    assert.strictEqual(result.refreshed, true);
    assert.strictEqual(result.state, 'refreshed');
    assert.strictEqual(result.hook, hook);
    const refreshed = fs.readFileSync(hook, 'utf8');
    assert.notStrictEqual(refreshed, stale);
    assert.strictEqual(refreshed, guardInstall.renderLandedGuardScript(common, 'main'), 'exactly the landed render');
    assert.ok(refreshed.includes('LAND_PULL_FF'), 'and it now carries rule (c)');
    assert.strictEqual(fs.statSync(hook).mode & 0o777, 0o755, 'still executable');
    // Idempotent: a second call finds it current and writes nothing.
    assert.deepStrictEqual(guardInstall.ensureLegacyGuardCurrent(common, 'main'), { refreshed: false, state: 'current' });
  });

  test('a hook baked for another target is re-rendered from the landed tree for the one being moved', () => {
    const { common } = mkRepo();
    writeHook(common, guardInstall.renderLandedGuardScript(common, 'release'));
    const result = guardInstall.ensureLegacyGuardCurrent(common, 'main');
    assert.strictEqual(result.refreshed, true);
    assert.strictEqual(fs.readFileSync(hookPath(common), 'utf8'), guardInstall.renderLandedGuardScript(common, 'main'));
  });

  test('a missing target ref is unlanded: nothing is read and nothing is written', () => {
    const { common } = mkRepo({ refs: ['main'] });
    const stale = staleOurs();
    const hook = writeHook(common, stale);
    assert.strictEqual(guardInstall.renderLandedGuardScript(common, 'release'), null, 'no landed render to read');
    assert.deepStrictEqual(guardInstall.ensureLegacyGuardCurrent(common, 'release'), { refreshed: false, state: 'unlanded' });
    assert.strictEqual(fs.readFileSync(hook, 'utf8'), stale, 'the installed copy is untouched');
  });

  test('a target tree without the guard script is unlanded too', () => {
    const { common } = mkRepo({ guard: false });
    const stale = staleOurs();
    const hook = writeHook(common, stale);
    assert.strictEqual(guardInstall.renderLandedGuardScript(common, 'main'), null, 'the target tree carries no guard script');
    assert.deepStrictEqual(guardInstall.ensureLegacyGuardCurrent(common, 'main'), { refreshed: false, state: 'unlanded' });
    assert.strictEqual(fs.readFileSync(hook, 'utf8'), stale, 'the installed copy is untouched');
  });

  test('a common dir that is not a repository is unlanded: nothing is read and nothing is written', () => {
    const common = mkCommon();
    const stale = staleOurs();
    const hook = writeHook(common, stale);
    assert.deepStrictEqual(guardInstall.ensureLegacyGuardCurrent(common, 'main'), { refreshed: false, state: 'unlanded' });
    assert.strictEqual(fs.readFileSync(hook, 'utf8'), stale);
  });
});

describe('a stale landing guard is refreshed, and nothing else is', () => {
  test('a missing hook is reported and nothing is created', () => {
    const common = mkCommon();
    const result = guardInstall.ensureLegacyGuardCurrent(common, 'main');
    assert.deepStrictEqual(result, { refreshed: false, state: 'missing' });
    assert.strictEqual(fs.existsSync(hookPath(common)), false, 'the refresh never installs a guard where there was none');
  });

  test('a foreign hook is never touched', () => {
    const common = mkCommon();
    const foreign = '#!/bin/sh\n# not ours\nexit 0\n';
    const hook = writeHook(common, foreign);
    const result = guardInstall.ensureLegacyGuardCurrent(common, 'main');
    assert.deepStrictEqual(result, { refreshed: false, state: 'foreign' });
    assert.strictEqual(fs.readFileSync(hook, 'utf8'), foreign, 'someone else’s fence is left byte-identical');
  });

  test('an enrolled v2 repository is left alone, however stale the legacy copy looks', () => {
    const common = mkCommon();
    enrollV2(common);
    const stale = staleOurs();
    const hook = writeHook(common, stale);
    const result = guardInstall.ensureLegacyGuardCurrent(common, 'main');
    assert.deepStrictEqual(result, { refreshed: false, state: 'enrolled' });
    assert.strictEqual(fs.readFileSync(hook, 'utf8'), stale, 'a v2 repo’s hooks come from the pin, never from here');
  });
});

// ---------------------------------------------------------------------------------------------------
// Folded from tests-integration/landing-publication-guard.test.js (the publication-hold landing guard; test-file-count-lint fold).
// The block scopes the folded top-level declarations so they cannot collide with this file's;
// test()/describe()/after() calls inside the block still register against this file's root suite.
// ---------------------------------------------------------------------------------------------------
{

'use strict';

// @test-inputs: ../lib/program/landing-publication-guard.js ../lib/program/publication-hold.js ../lib/program/push-grant-inputs.js ../lib/api/landing.js ../lib/api/program-publication-hold.js ../lib/program/lane-marker.js ../lib/migrations/v64-program-store.js

// Acceptance cases for the landing-publication guard and the submit wiring
// that drives it. Three halves:
//
//   * the SERVER guard (`createLandingPublicationGuard`) with every reader injected — cheap facts first,
//     the fail-closed refusals, and the admission the allow path hands on;
//   * `handleLandingSubmit`'s wiring — a deny is 409 and `runLandSubmit` is NEVER called, an
//     allow passes the admission through;
//   * the hold ROUTES (`lib/api/program-publication-hold.js`) — EM-only write over a real
//     in-memory program store, mirroring into a local lane worktree's marker.
//
// Tier: integration (tools/classify-test-tier.js: requires-heavy-module + requires-sqlite-module). No port, one child never spawned, and `enabled`/readers are injected so `require('../db')`
// is never reached. process.env is set only inside a test and restored in the same test.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, describe, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { createLandingPublicationGuard } = require('../lib/program/landing-publication-guard');
const { REASON, NEXT_STEP } = require('../lib/program/publication-hold');
const { MARKER_FILENAME } = require('../lib/program/lane-marker');
const landingApi = require('../lib/api/landing');
const holdApi = require('../lib/api/program-publication-hold');

const SHA = 'a'.repeat(40);
const REMOTE = 'git@github.com:o/r.git';
const T0 = Date.parse('2026-11-24T10:00:00.000Z');
const FUTURE = Date.parse('2099-01-01T00:00:00.000Z');
const PROGRAM = 'prg_test';

const OPEN_DBS = [];
const TEMP_DIRS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

function tracked(db) {
  OPEN_DBS.push(db);
  return db;
}

function tempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

/** A program lane as the guard's `programLane` reader hands it over. */
function lane(overrides = {}) {
  return { isProgram: true, role: 'tl', sessionId: 'sess-tl', programId: PROGRAM, ...overrides };
}
const HELD = { held: true, at: '2026-11-24T00:00:00.000Z', by_session: 'sess-em', reason: 'freeze' };
const PUBLISH = { remote: 'origin', branch: 'main', auto: true };

function exactGrant(overrides = {}) {
  return {
    id: 'g-exact', state: 'active', action: 'git_push', granteeSessionId: 'sess-tl', programId: PROGRAM,
    target: { remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA }, expiresAtMs: FUTURE, ...overrides,
  };
}

/** The `git` the guard's remote-URL/tip resolvers call — answers only what they ask for. */
function fakeGit() {
  return async (cwd, args) => {
    void cwd;
    if (args[0] === 'remote') return `${REMOTE}\n`;
    if (args[0] === 'rev-parse') return `${SHA}\n`;
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
}

// --- The server guard -------------------------------------------------------------------------

describe('server guard', () => {
  /** A guard over fully injected readers; `calls` counts every reader that ran. */
  function guard(overrides = {}) {
    const calls = { lane: 0, hold: 0, policy: 0, inputs: 0 };
    const deps = {
      enabled: true,
      now: T0,
      programLane: async () => { calls.lane += 1; return lane(); },
      readPublicationHold: async () => { calls.hold += 1; return HELD; },
      readPublishPolicy: async () => { calls.policy += 1; return { ok: true, target: 'main', publish: PUBLISH }; },
      pushGuardInputs: async () => { calls.inputs += 1; return { grants: [], readyTargets: [], consume: null }; },
      git: fakeGit(),
      ...overrides,
    };
    return { run: createLandingPublicationGuard(deps), calls };
  }

  test('flag off passes as flag_off and reads NOTHING', async () => {
    const { run, calls } = guard({ enabled: false });
    const out = await run({ sessionId: 'sess-tl', cwd: '/wt' });
    assert.deepEqual(out, { decision: 'pass', reason: REASON.PASS_FLAG_OFF });
    assert.deepEqual(calls, { lane: 0, hold: 0, policy: 0, inputs: 0 });
  });

  test('a non-member passes as not_program_member with no hold/policy/git read', async () => {
    const { run, calls } = guard({ programLane: async () => null });
    const out = await run({ sessionId: 'nobody', cwd: '/wt' });
    assert.equal(out.decision, 'pass');
    assert.equal(out.reason, REASON.PASS_NOT_PROGRAM_MEMBER);
    assert.equal(out.programId, null);
    assert.deepEqual({ hold: calls.hold, policy: calls.policy, inputs: calls.inputs }, { hold: 0, policy: 0, inputs: 0 });
  });

  test('a not-held program passes as not_held without reading the publish policy', async () => {
    const { run, calls } = guard({ readPublicationHold: async () => ({ held: false }) });
    const out = await run({ sessionId: 'sess-tl', cwd: '/wt' });
    assert.equal(out.reason, REASON.PASS_NOT_HELD);
    assert.equal(out.programId, PROGRAM);
    assert.equal(calls.policy, 0);
  });

  test('a held program whose queue does not auto-publish passes as queue_does_not_publish', async () => {
    const { run } = guard({ readPublishPolicy: async () => ({ ok: true, target: 'main', publish: { remote: 'origin', branch: 'main', auto: false } }) });
    const out = await run({ sessionId: 'sess-tl', cwd: '/wt' });
    assert.equal(out.reason, REASON.PASS_QUEUE_DOES_NOT_PUBLISH);
  });

  test('an UNREADABLE publish policy, inside scope, refuses unverified', async () => {
    const { run } = guard({ readPublishPolicy: async () => ({ ok: false, code: 'config_invalid' }) });
    const out = await run({ sessionId: 'sess-tl', cwd: '/wt' });
    assert.equal(out.decision, 'deny');
    assert.equal(out.reason, REASON.DENY_UNVERIFIED);
    assert.equal(out.programId, PROGRAM);
    assert.equal(out.next_step, NEXT_STEP);
  });

  test('an unresolvable publish remote refuses unverified', async () => {
    const git = async (cwd, args) => {
      void cwd;
      if (args[0] === 'remote') throw new Error('no such remote');
      return `${SHA}\n`;
    };
    const { run } = guard({ git });
    const out = await run({ sessionId: 'sess-tl', cwd: '/wt' });
    assert.equal(out.reason, REASON.DENY_UNVERIFIED);
    assert.match(out.message, /publish remote/);
  });

  test('an unresolvable branch tip refuses unverified', async () => {
    const git = async (cwd, args) => {
      void cwd;
      if (args[0] === 'remote') return `${REMOTE}\n`;
      throw new Error('unknown revision');
    };
    const { run } = guard({ git });
    const out = await run({ sessionId: 'sess-tl', cwd: '/wt' });
    assert.equal(out.reason, REASON.DENY_UNVERIFIED);
    assert.match(out.message, /branch tip/);
  });

  test('a held TL with no usable grant is refused program_publication_held', async () => {
    const { run } = guard();
    const out = await run({ sessionId: 'sess-tl', cwd: '/wt' });
    assert.equal(out.decision, 'deny');
    assert.equal(out.reason, REASON.DENY_HELD);
    assert.equal(out.programId, PROGRAM);
    assert.equal(out.next_step, NEXT_STEP);
    assert.match(out.message, /report ready with push \{remote_url, ref, sha\} and wait for the owner's grant/);
  });

  test('a held TL with a matching exact grant is allowed and carries an admission', async () => {
    const { run } = guard({ pushGuardInputs: async () => ({ grants: [exactGrant()], readyTargets: [], consume: null }) });
    const out = await run({ sessionId: 'sess-tl', cwd: '/wt' });
    assert.equal(out.decision, 'allow');
    assert.equal(out.reason, REASON.ALLOW_OWNER_GRANT);
    assert.equal(out.grant_id, 'g-exact');
    assert.deepEqual(out.admission, { kind: 'grant', grantId: 'g-exact', standing: false, programId: PROGRAM });
  });

  test('a standing grant with a READY report is allowed, standing:true in the admission', async () => {
    const standing = {
      id: 'g-standing', state: 'active', action: 'git_push', programId: PROGRAM,
      target: { remote_url: REMOTE, ref: 'refs/heads/main', standing: true }, expiresAtMs: FUTURE, maxUses: 2, consumedUses: 0,
    };
    const readyTargets = [{ lane_session_id: 'sess-tl', remote_url: REMOTE, ref: 'refs/heads/main', sha: SHA, report_id: 7 }];
    const { run } = guard({ pushGuardInputs: async () => ({ grants: [standing], readyTargets, consume: async () => ({ ok: true }) }) });
    const out = await run({ sessionId: 'sess-tl', cwd: '/wt' });
    assert.equal(out.decision, 'allow');
    assert.equal(out.standing, true);
    assert.equal(out.admission.standing, true);
  });
});

// --- The /api/landing/submit wiring -----------------------------------------------------------

describe('handleLandingSubmit wiring', () => {
  const sessions = { sessionById: (id) => (id === 'sa' ? { id: 'sa', worktree_path: '/wt-a' } : null) };

  function res() {
    return {
      statusCode: null,
      payload: null,
      writeHead() {},
      end() {},
    };
  }

  function configureRun(guardFn, runCalls) {
    landingApi.configure({
      ...sessions,
      readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
      sendJsonResponse: (r, status, payload) => { r.statusCode = status; r.payload = payload; },
      publicationHoldGuard: guardFn,
      runLandSubmit: async (args) => { runCalls.push(args); return { ok: true, jobId: 'sub-1' }; },
    });
  }

  test('a deny is 409 and runLandSubmit is NEVER called', async () => {
    const runCalls = [];
    configureRun(async () => ({ decision: 'deny', reason: REASON.DENY_HELD, message: 'held!', next_step: NEXT_STEP }), runCalls);
    const r = res();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa' }) }, r);
    assert.equal(r.statusCode, 409);
    assert.deepEqual(r.payload, { ok: false, error: { code: 'program_publication_held', message: 'held!', next_step: NEXT_STEP } });
    assert.deepEqual(runCalls, []);
  });

  test('an allow passes the admission through to the child', async () => {
    const runCalls = [];
    const admission = { kind: 'grant', grantId: 'g-exact', standing: false, programId: PROGRAM };
    configureRun(async () => ({ decision: 'allow', reason: REASON.ALLOW_OWNER_GRANT, admission }), runCalls);
    const r = res();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa' }) }, r);
    assert.equal(r.statusCode, 200);
    assert.equal(runCalls.length, 1);
    assert.deepEqual(runCalls[0].admission, admission);
  });

  test('a pass runs exactly as before, with NO admission', async () => {
    const runCalls = [];
    configureRun(async () => ({ decision: 'pass', reason: REASON.PASS_NOT_PROGRAM_MEMBER, programId: null }), runCalls);
    const r = res();
    await landingApi.handleLandingSubmit({ rawBody: JSON.stringify({ session: 'sa' }) }, r);
    assert.equal(r.statusCode, 200);
    assert.equal(runCalls.length, 1);
    assert.equal('admission' in runCalls[0], false);
  });
});

// --- The hold routes --------------------------------------------------------------------------

describe('publication-hold routes', () => {
  /** A world: an in-memory program store with one program whose EM is `sess-em`. */
  function world() {
    const db = tracked(new Database(':memory:'));
    const store = createProgramStore({ getCoreDb: () => db });
    const program = store.mutate('programCreate', {
      slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{"goal_md":"go"}',
    });
    // `programCreate` does not mint the EM's membership row itself — the hold route's EM check reads it.
    store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId: program.id, role: 'em' });
    return { db, program, store };
  }

  function wire(db) {
    // The hold route writes through the closed store op (programStoreMutate), never a raw handle —
    // the exact seam db.js binds, so the test injects a real store over the same core db.
    const store = createProgramStore({ getCoreDb: () => db });
    holdApi.configure({
      dbModule: { dbFor: () => db, programStoreMutate: (op, args) => store.mutate(op, args) },
      readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
      sendJsonResponse: (r, status, payload) => { r.statusCode = status; r.payload = payload; },
    });
  }

  function fakeRes() {
    return { statusCode: null, payload: null, writeHead() {}, end() {} };
  }

  const params = (programId) => ({ '1': programId });

  test('GET on an unknown program is 404 program_not_found', async () => {
    const { db } = world();
    wire(db);
    const r = fakeRes();
    await holdApi.handleGet({ headers: {} }, r, new URL('http://x/'), params('nope'));
    assert.equal(r.statusCode, 404);
    assert.equal(r.payload.error.code, 'program_not_found');
  });

  test('POST by a non-EM caller is 403 not_em and nothing is written', async () => {
    const { db, program } = world();
    wire(db);
    const r = fakeRes();
    await holdApi.handlePost({ headers: { 'x-ctm-session-id': 'sess-tl' }, rawBody: JSON.stringify({ held: true }) }, r, new URL('http://x/'), params(program.id));
    assert.equal(r.statusCode, 403);
    assert.equal(r.payload.error.code, 'not_em');
    const read = fakeRes();
    await holdApi.handleGet({ headers: {} }, read, new URL('http://x/'), params(program.id));
    assert.equal(read.payload.hold.held, false, 'a refused write leaves the hold not-held');
  });

  test('the EM writes the hold; GET reflects it; with no local lanes the mirror is empty', async () => {
    const { db, program } = world();
    wire(db);
    const r = fakeRes();
    await holdApi.handlePost({ headers: { 'x-ctm-session-id': 'sess-em' }, rawBody: JSON.stringify({ held: true, reason: 'freeze' }) }, r, new URL('http://x/'), params(program.id));
    assert.equal(r.statusCode, 200);
    assert.equal(r.payload.ok, true);
    assert.equal(r.payload.hold.held, true);
    assert.equal(r.payload.hold.reason, 'freeze');
    assert.deepEqual(r.payload.mirrored, []);
    assert.deepEqual(r.payload.mirror_failures, []);
    // With no local lane there is no landing root to seed, so the ledger half is empty too —
    // and never a silent failure (the EM's call reports exactly which repos' runner-side freeze it seeded).
    assert.deepEqual(r.payload.ledger_written, []);
    assert.deepEqual(r.payload.ledger_failures, []);
    const read = fakeRes();
    await holdApi.handleGet({ headers: {} }, read, new URL('http://x/'), params(program.id));
    assert.equal(read.payload.hold.held, true);
  });

  test('a write mirrors the hold into a LOCAL lane worktree marker, key omitted on release', async () => {
    const { db, program } = world();
    const markerDir = tempDir('ctm-hold-mirror-');
    fs.mkdirSync(path.join(markerDir, '.git'));
    const branch = 'lane-one-abc123';
    db.prepare(
      'INSERT INTO program_lanes (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root, model_choice_json, placement_json, created_at, updated_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      'lane_1', program.id, 'lane-one', 'Lane One', 'implementation', 'multi_wp', '', '', markerDir, '{}',
      JSON.stringify({ workspace: { kind: 'git', path: markerDir, branch } }), '2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z',
    );
    wire(db);
    const markerPath = path.join(markerDir, '.git', MARKER_FILENAME);

    const held = fakeRes();
    await holdApi.handlePost({ headers: { 'x-ctm-session-id': 'sess-em' }, rawBody: JSON.stringify({ held: true, reason: 'freeze' }) }, held, new URL('http://x/'), params(program.id));
    assert.equal(held.statusCode, 200);
    assert.deepEqual(held.payload.mirrored, [markerDir]);
    const heldMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal(heldMarker.publicationHold.held, true);
    assert.equal(heldMarker.publicationHold.reason, 'freeze');
    assert.equal(heldMarker.version, 1);

    // The same write seeds the RUNNER's copy — the landing-root ledger of the repo the lane's
    // worktree belongs to (`<markerDir>/.git/landing` for a main checkout, whose git dir is `.git`). A
    // program-stamped job with no lane marker (a batch, a forwarded hand-in) reads THIS, and the response
    // names the root it reached so the EM can see the freeze landed where the runner will look.
    const landedRoot = path.join(markerDir, '.git', 'landing');
    assert.deepEqual(held.payload.ledger_written, [landedRoot]);
    assert.deepEqual(held.payload.ledger_failures, []);
    const heldLedger = JSON.parse(fs.readFileSync(path.join(landedRoot, 'program-publication-holds.json'), 'utf8'));
    assert.equal(heldLedger.version, 1);
    assert.deepEqual(
      { held: heldLedger.programs[program.id].held, reason: heldLedger.programs[program.id].reason },
      { held: true, reason: 'freeze' },
      'the ledger entry mirrors the hold',
    );

    const released = fakeRes();
    await holdApi.handlePost({ headers: { 'x-ctm-session-id': 'sess-em' }, rawBody: JSON.stringify({ held: false }) }, released, new URL('http://x/'), params(program.id));
    assert.equal(released.statusCode, 200);
    const releasedMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal('publicationHold' in releasedMarker, false, 'a released hold removes the key');
    // Via the ledger: the release is an EXPLICIT `held:false` entry, never a deletion (a deleted
    // entry would read as `publication_hold_unverified` and hold a job nobody meant to hold).
    assert.deepEqual(released.payload.ledger_written, [landedRoot]);
    const releasedLedger = JSON.parse(fs.readFileSync(path.join(landedRoot, 'program-publication-holds.json'), 'utf8'));
    assert.equal(releasedLedger.programs[program.id].held, false, 'the release is written, not deleted');
  });

  test('register() is idempotent: landing.js delegates here AND the route scanner calls it (no duplicate entry point)', () => {
    const { listRegisteredRoutes } = require('../lib/api-router');
    const mine = () => listRegisteredRoutes().filter((route) => route.spec === '^\\/api\\/programs\\/([^/]+)\\/publication-hold$');
    holdApi.register();
    holdApi.register();
    const rows = mine();
    assert.equal(rows.length, 2, 'exactly one GET + one POST, however many times register() runs');
    assert.deepEqual(rows.map((route) => route.method).sort(), ['GET', 'POST']);
  });
});
}
