'use strict';
// The integrator DECISION — `.ctm.json#landing.integrator` names the one box that moves
// the landing target, and each clone learns its own id from local git config `landing.boxId`.
//
// The compatibility half gets the most attention here: with NO integrator configured
// every box is an integrator (the behaviour before this setting existed), which is what keeps the whole suite green on
// every tree that has not opted in yet.
//
// This file is the PURE half on purpose: no fixture repository, no child process, no temp directory —
// `role`/`isIntegrator` are pure functions of a config object and a box id. The tests that need a real
// repository (a configured integrator read from a committed `.ctm.json`, `selfBoxId`, the
// `not_integrator` refusal, `originTip`) live in tests-integration/landing-forward.test.js, which is
// the fixture-based home the tier rule requires for them.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const integrator = require('../lib/landing/integrator');
const integratorCli = require('../lib/landing/integrator-cli');
const { createWorldRegistry } = require('./helpers/landing-world');

const { mkTmp, runOk, landSync, cleanup, IDENTITY } = createWorldRegistry();

after(async () => {
  await cleanup();
});

describe('integratorOf (the box is configured, never elected)', () => {
  test('an absent, empty or non-string integrator means "no integrator configured"', () => {
    for (const config of [undefined, null, {}, { integrator: undefined }, { integrator: '' }, { integrator: '   ' }, { integrator: 42 }, { integrator: null }]) {
      assert.strictEqual(integrator.integratorOf(config), null, `config=${JSON.stringify(config)}`);
    }
  });

  test('a configured integrator is trimmed and kept verbatim otherwise', () => {
    assert.strictEqual(integrator.integratorOf({ integrator: '  box-a  ' }), 'box-a');
    assert.strictEqual(integrator.integratorOf({ integrator: 'box-a' }), 'box-a');
  });
});

describe('isIntegrator', () => {
  test('a configured integrator is compared exactly — no prefix, no case folding', () => {
    const config = { integrator: 'box-a' };
    assert.strictEqual(integrator.isIntegrator(config, 'box-a'), true);
    for (const other of ['box-b', 'box', 'box-a2', 'BOX-A', '', null, undefined, 42]) {
      assert.strictEqual(integrator.isIntegrator(config, other), false, `boxId=${JSON.stringify(other)}`);
    }
  });

  // The compatibility half. Nothing configured => every box behaves exactly as it did before
  // Track B, so a tree that has not opted in has no new refusals anywhere.
  test('with no integrator configured every box integrates, whatever its boxId', () => {
    for (const boxId of [null, undefined, '', 'box-a', 'anything']) {
      assert.strictEqual(integrator.isIntegrator({}, boxId), true);
      assert.strictEqual(integrator.isIntegrator({ integrator: '' }, boxId), true);
    }
  });
});

describe('role resolution', () => {
  test('an unconfigured repository is an unconfigured integrator — no boxId is even read', () => {
    assert.deepStrictEqual(integrator.role({}, '/nonexistent'), { role: 'integrator', integrator: null, boxId: null, configured: false });
    assert.deepStrictEqual(integrator.role(undefined, '/nonexistent'), { role: 'integrator', integrator: null, boxId: null, configured: false });
    assert.strictEqual(integrator.role({}, process.cwd()).configured, false);
  });
});

/* ------------------------------------------------------------------------------------------------
 * The flip-time forward PROBE on `land integrator status`. On a MIRROR that forwards over the
 * pool link the verb runs `landing.forward {stage:'probe', repo}` and prints `forward: ok (<boxId>, op
 * v<n>)` — or `forward: REFUSED <code>` when the integrator does not carry the op yet; the JSON
 * payload carries the same verdict as `forward_probe`. On the INTEGRATOR nothing is probed and no
 * forward line is printed, because there is no hop to prove.
 *
 * The transport is INJECTED (`deps.transport`), so the ok/refusal cases need no network and no pool
 * member; the repository is a real one (a temp clone with its own local git config) because the role
 * comes from git. The last case drives the REAL CLI, with its CTM address pointed at a dead port, so
 * the printed line is proven end to end without touching a live instance.
 * ---------------------------------------------------------------------------------------------- */

// A scratch clone whose committed `.ctm.json` names `box-a` the integrator and whose LOCAL config
// gives this clone its own id — plus the pool transport's two keys, so `landing.transport = pool`
// selects the op-carrying carrier.
function mkRepo({ boxId, transport = 'pool' }) {
  const dir = mkTmp('ctm-integrator-status-');
  runOk(dir, ['init', '-q', '-b', 'main', '.']);
  runOk(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  runOk(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  if (boxId) runOk(dir, ['config', 'landing.boxId', boxId]);
  if (transport) runOk(dir, ['config', 'landing.transport', transport]);
  runOk(dir, ['config', 'landing.integratorRepo', '/tmp/integrator/tools']);
  fs.writeFileSync(path.join(dir, '.ctm.json'), `${JSON.stringify({ landing: { target: 'main', integrator: 'box-a', gates: [] } }, null, 2)}\n`);
  runOk(dir, ['add', '-A']);
  runOk(dir, ['commit', '-qm', 'base']);
  return dir;
}

const STATUS_OPTS = { flags: new Set(['json']), values: {}, positionals: ['status'] };

describe('`land integrator status` proves the forward at flip time', () => {
  test('a mirror over the pool link probes once and reports `forward: ok (<boxId>, op v1)`', async () => {
    const repo = mkRepo({ boxId: 'box-b' });
    const calls = [];
    const result = await integratorCli.status(repo, STATUS_OPTS, {
      transport: {
        probe: async (request) => {
          calls.push(request);
          return { ok: true, opVersion: 1, boxId: 'box-a', integrator: 'box-a', role: 'integrator' };
        },
      },
    });
    assert.strictEqual(result.exitCode, 0, 'a status verb never fails on a forward that is refused');
    // The JSON half: the same verdict, machine-readable, under its own key.
    assert.deepStrictEqual(result.payload.forward_probe, { ok: true, boxId: 'box-a', integrator: 'box-a', opVersion: 1, role: 'integrator' });
    // The probe names the integrator's own checkout — the one value only local git config knows.
    assert.deepStrictEqual(calls, [{ repo: '/tmp/integrator/tools' }]);
    // The human half: the ONE line the operator is told to look for.
    assert.strictEqual(integratorCli.forwardLine(result.payload.forward_probe), 'forward: ok (box-a, op v1)');
  });

  test('an integrator without the op answers `forward: REFUSED op_unknown`, and status still exits 0', async () => {
    const repo = mkRepo({ boxId: 'box-b' });
    const refusal = Object.assign(new Error('op_unknown: unknown bridge op: landing.forward'), {
      code: 'forward_transport_refused',
      detail: { code: 'op_unknown', message: 'unknown bridge op: landing.forward' },
    });
    const result = await integratorCli.status(repo, STATUS_OPTS, {
      transport: { probe: async () => { throw refusal; } },
    });
    assert.strictEqual(result.exitCode, 0);
    assert.deepStrictEqual(result.payload.forward_probe, { ok: false, code: 'op_unknown', message: refusal.message });
    assert.strictEqual(integratorCli.forwardLine(result.payload.forward_probe), 'forward: REFUSED op_unknown');
    // The refusal is REPORTED, never thrown: a read verb run from the runbook must still answer.
    assert.match(result.payload.forward_probe.message, /op_unknown/);
  });

  test('on the INTEGRATOR itself nothing is probed and no forward line is added', async () => {
    const repo = mkRepo({ boxId: 'box-a' }); // this box IS the integrator in the committed config
    let probed = false;
    const result = await integratorCli.status(repo, STATUS_OPTS, {
      transport: { probe: async () => { probed = true; return { ok: true, opVersion: 1, boxId: 'box-a' }; } },
    });
    assert.strictEqual(probed, false, 'the integrator runs the op; there is no hop to prove');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(result.payload, 'forward_probe'), false);
    assert.strictEqual(result.payload.role, 'integrator');
  });

  test('a mirror that forwards over scp/ssh prints no forward line either', async () => {
    const repo = mkRepo({ boxId: 'box-b', transport: null });
    // No `landing.transport`, no injected carrier: the ssh transport has no probe, so the verb keeps
    // exactly the output it had before (and makes no call anywhere).
    const result = await integratorCli.status(repo, STATUS_OPTS);
    assert.strictEqual(result.payload.role, 'mirror');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(result.payload, 'forward_probe'), false);
  });

  test('the REAL CLI prints the refusal line, and never reaches a live CTM', () => {
    const repo = mkRepo({ boxId: 'box-b' });
    // The pool carrier is configured, so the probe is attempted — against a dead loopback port (an
    // unroutable address, never the live instance), which is the `hub_unreachable` refusal.
    const result = landSync(null, repo, ['integrator', 'status'], {
      CTM_SESSION_MEMORY_API_BASE_URL: 'http://127.0.0.1:1',
      CTM_API_BASE_URL: '',
      CTM_BASE_URL: '',
      CTM_PORT: '',
      DEV_CTM_PORT: '',
    });
    assert.strictEqual(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /forward: REFUSED hub_unreachable/, result.stdout);
    assert.ok(result.stdout.includes('integrator: mirror'), result.stdout);
  });
});
