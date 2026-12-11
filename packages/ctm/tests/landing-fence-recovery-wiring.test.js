'use strict';
// The production tick is WIRED.
// `lib/landing/fence-alarm-tick.js` never invents a launcher — a tick with
// none reports `no_launcher` once and the recovery starts nothing, which is what shipped — so the
// production construction site in `lib/api/fleet.js` is the whole wiring. These cases build the real
// seams, hand them to the REAL `createFenceAlarmTick`, and assert the tick took the launch path.

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const fleet = require('../lib/api/fleet');
const runnerCode = require('../lib/landing/runner-code');
const fenceStatus = require('../lib/landing/fence-status');
const { createFenceAlarmTick } = require('../lib/landing/fence-alarm-tick');
// `packages/ctm/bin/land.js` here, `packages/ctm/bin/land.js` in the OSS export. It is the CTM
// project's OWN bin dir, which the export does not rename — only the repo-root `bin/` becomes `tools/`,
// so `binDirName()` (the repo-root resolver) names the wrong directory there. A relative module
// specifier resolves the same file in both trees and spells no layout literal (tools/layout-literal-lint.js).
const { mkWorld, advanceTarget, cleanup, killChildren, landingDir } = require('./helpers/landing-world').createWorldRegistry();

afterEach(async () => { await killChildren(); });
after(async () => { await cleanup(); });

// This checkout's own `bin/land.js` — the CTM entry script the recovery must name. `require.resolve`
// names the same file in BOTH layouts (the native tree and the OSS export, where the ctm package keeps
// its own `bin/`), and spells no layout literal. It is deliberately NOT the product's own constant
// (`lib/api/landing.js#CLI_PATH`): an equality between two copies of one expression would be a
// restatement, not a check.
const CLI_SCRIPT = require.resolve('../bin/land.js');

// A world whose `main` has moved past V, with one observation of V three hours old — the exact input
// the tick's predicate is handed in production.
function staleWorld() {
  const world = mkWorld();
  const root = landingDir(world);
  const tip = advanceTarget(world, 'landed.txt', 'landed\n', 'main: one landing past V');
  fenceStatus.noteFenceObservation(root, {
    validated: world.base, tip, verdict: 'FAIL', identities: ['t1\u0000phase\u0000tests/a.test.js'],
    now: Date.now() - 3 * 3600000,
  });
  return { world, root };
}

describe('the production tick is handed a launcher', () => {
  test('fenceRecoveryLaunch builds the launcher arguments launchRunner needs', () => {
    const { world } = staleWorld();
    const seams = fleet.fenceRecoveryLaunch(world.repo, { mainOf: async () => world.repo, launch: () => ({}) });
    assert.strictEqual(typeof seams.launcher, 'function', 'the tick is handed a launcher');
    const o = seams.launchOptions;
    assert.ok(o && typeof o === 'object');
    assert.strictEqual(o.cwd, world.repo);
    assert.strictEqual(o.script, CLI_SCRIPT, "the script is THIS checkout's bin/land.js");
    // …and it is a REAL file, not a restatement of the constant: the recovery may only name a script
    // that exists on disk. (This is the half that catches a resolver that names a path no tree has —
    // the exact shape `packages/ctm/tools/land.js` was in the export before this.)
    assert.ok(fs.existsSync(CLI_SCRIPT), `the named CTM CLI script exists: ${CLI_SCRIPT}`);
    assert.ok(fs.existsSync(o.script), `and so does the one the recovery named: ${o.script}`);
    assert.strictEqual(o.nodePath, process.execPath);
    assert.ok(path.isAbsolute(o.logPath));
    assert.match(path.basename(o.logPath), /^runner-fence-recovery-.*-\d+\.log$/,
      'named apart from the runner-<stamp>-<pid>.log a `land submit` writes');
    assert.ok(o.env && typeof o.env === 'object' && !('GIT_DIR' in o.env), 'the CLI child env, GIT_* scrubbed');
    assert.strictEqual(typeof o.progress, 'function');
  });

  test('the launcher re-roots cwd/script at main, and names its reason', async () => {
    const { world } = staleWorld();
    const calls = [];
    const seams = fleet.fenceRecoveryLaunch(world.repo, {
      mainOf: async () => world.repo,
      launch: (options) => { calls.push(options); return { mode: 'runner', failed: false }; },
    });
    await seams.launcher({ ...seams.launchOptions, reason: 'fence_stale' });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].cwd, world.repo, 'main’s worktree, not the caller’s checkout');
    assert.strictEqual(calls[0].script, runnerCode.runnerScriptFor(world.repo, CLI_SCRIPT));
    assert.strictEqual(calls[0].reason, 'fence_stale');
  });

  test('the tick built with those seams LAUNCHES — it never takes the no_launcher branch', async () => {
    const { world, root } = staleWorld();
    const calls = [];
    const warns = [];
    const tick = createFenceAlarmTick({
      root, workdir: world.repo, target: 'main', notify: () => {},
      logger: { warn: (message) => warns.push(String(message)) },
      tickMs: 60000,
      ...fleet.fenceRecoveryLaunch(world.repo, {
        mainOf: async () => world.repo,
        launch: (options) => { calls.push(options); return { mode: 'runner', failed: false }; },
      }),
    });
    assert.ok(tick.tickOnce(), 'the stale fence is raised');
    const results = await tick.settle();
    tick.stop();
    assert.deepStrictEqual(results.map((r) => r.reason), ['launched'], warns.join(' | '));
    assert.strictEqual(calls.length, 1, 'a launch, exactly once');
    assert.ok(calls[0].cwd && calls[0].script && calls[0].logPath);
    assert.ok(!warns.some((line) => /no[ _]launcher/.test(line)), 'the no_launcher branch was never taken');
  });

  test('lib/api/fleet.js spreads those seams into the ONE construction site, inside the integrator gate', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'fleet.js'), 'utf8');
    // Source-order evidence, not a parse: the gate's own `if (!…)` line, then the single construction
    // site textually after it — `configure()`'s writer/mirror/dev role check (2026-11-29 adds the
    // instance-role half) is what keeps a non-writer from ever reaching the recovery
    // (`if (!fixTickArmable(undefined, { role: boxRole, instanceRole: resolvedInstanceRole }))`).
    const gate = source.indexOf('fixTickArmable(undefined, { role: boxRole, instanceRole: resolvedInstanceRole })');
    const site = source.indexOf('createFenceAlarmTick({');
    assert.ok(gate >= 0, 'the integrator gate is spelled in configure()');
    assert.ok(site > gate, 'the construction site is inside the integrator gate, not beside it');
    const literal = source.slice(site, source.indexOf('});', site));
    assert.ok(literal.includes('...fenceRecoveryLaunch(repoRoot)'),
      'the tick is constructed WITH the recovery seams — without them every tick takes its own `no_launcher` branch');
    assert.strictEqual((source.match(/createFenceAlarmTick\(\{/g) || []).length, 1, 'one construction site, one wiring');
  });
});
