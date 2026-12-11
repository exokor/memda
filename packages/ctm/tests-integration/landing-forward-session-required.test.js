'use strict';
// A MIRROR `land submit` needs a non-empty caller session id: the refusal is SYNCHRONOUS, before
// anything is queued, so a mirror with no session id never reaches the
// pool transport with `callerSessionId: ''`. The refusal is `session_required` and names the fix
// (`run land submit inside a CTM session`, or set `CTM_SESSION_ID`). On the integrator — and on a box
// with no integrator configured — a session stays optional, exactly as before.
//
// These are CHILD-PROCESS cases on SCRATCH repositories under os.tmpdir() with the host's global/system
// git config switched off; nothing here touches this repository or its worktrees.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createWorldRegistry } = require('../tests/helpers/landing-world');

const registry = createWorldRegistry();
const { mkWorld, makeBranch, landSync, jobs, runOk, holdLease, killChildren, cleanup } = registry;

afterEach(async () => {
  await killChildren();
});
after(async () => {
  await cleanup();
});

// Configure the world's committed landing policy with an integrator, and give THIS clone a landing.boxId
// so `integrator.role` resolves a role. `boxId === integrator` → integrator; anything else → mirror.
function configureRole(world, { integrator, boxId }) {
  const file = path.join(world.repo, '.ctm.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.landing = { ...config.landing, integrator };
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  runOk(world.repo, ['add', '-A']);
  runOk(world.repo, ['commit', '-qm', 'landing: name the integrator']);
  runOk(world.repo, ['config', '--local', 'landing.boxId', boxId]);
  return world;
}

function lastPayload(result) {
  const line = String(result.stdout || '').split('\n').map((value) => value.trim()).filter(Boolean).pop();
  assert.ok(line, `expected a JSON payload; stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}`);
  return JSON.parse(line);
}

describe('Fix-1 a mirror refuses a session-less submit before anything is queued', () => {
  test('mirror + no CTM_SESSION_ID: nonzero exit, `session_required`, and NO job is created', () => {
    const world = mkWorld();
    configureRole(world, { integrator: 'box-integrator', boxId: 'box-mirror' }); // boxId !== integrator → MIRROR
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');

    const result = landSync(world, world.repo, ['submit', '--branch', 'b1', '--json']); // CTM_SESSION_ID is scrubbed by the fixture

    assert.notStrictEqual(result.status, 0, `a mirror with no session must be refused: ${result.stdout}${result.stderr}`);
    const payload = lastPayload(result);
    assert.strictEqual(payload.ok, false);
    assert.strictEqual(payload.error.code, 'session_required');
    // The message names the fix, not just the refusal.
    assert.match(payload.error.message, /CTM_SESSION_ID/);
    assert.match(payload.error.message, /CTM session/);
    // NOTHING was queued: no job record, no queue order, no forward outbox.
    assert.deepEqual(jobs(world), [], 'the refusal must happen before any job file is written');
    assert.ok(!fs.existsSync(path.join(world.repo, '.git', 'landing', 'forward-outbox')), 'no packet was ever built');
  });

  test('mirror + CTM_SESSION_ID set: NOT refused with `session_required` (it proceeds past the check)', () => {
    const world = mkWorld();
    configureRole(world, { integrator: 'box-integrator', boxId: 'box-mirror' });
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');

    // With a session the mirror proceeds to forward; the fixture has no transport, so the forward then
    // fails — the assertion is ONLY that it was not the session_required refusal, and that a job exists.
    const result = landSync(world, world.repo, ['submit', '--branch', 'b1', '--json'], { CTM_SESSION_ID: 'sess-live' });
    const payload = lastPayload(result);
    assert.notStrictEqual(payload.error && payload.error.code, 'session_required', `must not be the session refusal: ${result.stdout}${result.stderr}`);
    assert.doesNotMatch(String((payload.error && payload.error.message) || ''), /session_required/);
    assert.strictEqual(jobs(world).length, 1, 'the job was queued before the forward attempt');
  });

  test('integrator + no CTM_SESSION_ID: NOT refused (a session is optional on the integrator)', () => {
    const world = mkWorld();
    configureRole(world, { integrator: 'box-integrator', boxId: 'box-integrator' }); // boxId === integrator → INTEGRATOR
    makeBranch(world.repo, 'b1', { 'a.txt': 'one\n' }, 'b1: add a');
    // Hold the lease with this (live) test process so `land submit` sees a live runner and never spawns
    // a detached one — the job it writes stays queued, and nothing outlives the test.
    holdLease(world);

    const result = landSync(world, world.repo, ['submit', '--branch', 'b1', '--json']);

    assert.strictEqual(result.status, 0, `the integrator must still accept a session-less submit: ${result.stdout}${result.stderr}`);
    const payload = lastPayload(result);
    assert.strictEqual(payload.ok, undefined, 'no refusal payload — the integrator path is unchanged');
    assert.ok(payload.jobId, `expected a queued job: ${JSON.stringify(payload)}`);
    assert.strictEqual(jobs(world).length, 1);
  });
});

// The role predicate itself, driven directly (the CLI wrapper above is the end-to-end half). No process,
// no repository: the role is injected, exactly as `forward.assertCallerSession` reads it.
describe('Fix-1 the refusal predicate is the production one', () => {
  const forward = require('../lib/landing/forward');

  test('a mirror with no session throws `session_required`; every other role/session is a no-op', () => {
    // The refusal is reachable only when the caller passes a role-bearing config; here we drive the real
    // helper against a scratch repo whose `landing.boxId`/`landing.integrator` we control.
    const world = mkWorld();
    const config = { integrator: 'box-integrator' };

    // MIRROR (boxId !== integrator) + no session → throws.
    runOk(world.repo, ['config', '--local', 'landing.boxId', 'box-mirror']);
    assert.throws(
      () => forward.assertCallerSession({ config, cwd: world.repo, session: null }),
      (error) => error.code === 'session_required',
    );
    // MIRROR + a session → no-op.
    assert.doesNotThrow(() => forward.assertCallerSession({ config, cwd: world.repo, session: 'sess-1' }));
    // INTEGRATOR (boxId === integrator) + no session → no-op (session optional).
    runOk(world.repo, ['config', '--local', 'landing.boxId', 'box-integrator']);
    assert.doesNotThrow(() => forward.assertCallerSession({ config, cwd: world.repo, session: null }));
    // No integrator configured → role is integrator → no-op (pre-Track-B behaviour).
    assert.doesNotThrow(() => forward.assertCallerSession({ config: { integrator: null }, cwd: world.repo, session: null }));
  });
});
