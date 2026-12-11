'use strict';

// @test-inputs: ../lib/program/hold-propagate.js

// The bridge `machine` a hold forward names must be the POOL MEMBER the
// hub can resolve — local git config `landing.integratorMachine` (this clone's id→member mapping), read
// through the module's ASYNC git runner exactly like `landing.integratorRepo`. The committed box id
// (`role.integrator`, a neutral `.ctm.json` value) is only the fallback: the hub answers
// `machine_unknown` ("no connected hub has pool member 'bx-…'") for a box id, so a hold forward that
// named one would be refused.
//
// Tier: unit. No git, no child process, no database — the async git runner and the bridge are injected.

const assert = require('node:assert/strict');
const { test, describe } = require('node:test');

const holdPropagate = require('../lib/program/hold-propagate');

const PROGRAM = 'prg_0123456789abcdef';
const MIRROR_ROLE = { role: 'mirror', integrator: 'bx-home-1', boxId: 'bx-mirror-1', configured: true };

/** An async git runner answering `landing.integratorMachine` with `value`, `landing.integratorRepo`
 *  with `repo` and `landing.transport` with `transport`, recording every call so the exact key and the
 *  fallback path are assertable. `transport` defaults to `''` (unset) — the hub-bridge carrier — so the
 *  pre-transport cases keep their meaning. */
function gitRunner({ machine = '', repo = '/mnt/tools', transport = '' } = {}) {
  const calls = [];
  const git = async (cwd, args) => {
    calls.push({ cwd, args: [...args] });
    if (args.some((arg) => String(arg).includes('landing.transport'))) {
      if (transport === null) throw new Error('exit 1');
      return transport;
    }
    if (args.some((arg) => String(arg).includes('integratorMachine'))) {
      if (machine === null) throw new Error('exit 1');
      return machine;
    }
    return repo;
  };
  return { calls, git };
}

/** An execFile spy for the LOCAL hold stage: records the argv and answers the fixed payload the
 *  integrator's `land hold-ledger record` child prints. No real child is started. */
function holdChild(script) {
  const calls = [];
  const execFile = (file, argv, options, callback) => {
    calls.push({ file, argv: [...argv], options });
    if (typeof script === 'function') { script(argv, callback); return; }
    callback(null, `${JSON.stringify(script)}\n`, '');
  };
  return { calls, execFile };
}

describe('F1 propagateHold names the pool member the hub can resolve', () => {
  test('an injected `integratorMachine` is the bridge machine, not the committed box id', async () => {
    const sent = [];
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { via: 'pool', integratorRepo: '/mnt/tools', integratorMachine: 'ctm-integrator-1', callBridge: async (request) => { sent.push(request); return { ok: true, result: { ok: true, rev: 1 } }; } },
    );
    assert.equal(out.state, 'acknowledged');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].machine, 'ctm-integrator-1', 'the pool member, never role.integrator (bx-home-1)');
  });

  test('with no injection the machine comes from local git config `landing.integratorMachine`', async () => {
    const sent = [];
    const { calls, git } = gitRunner({ machine: 'ctm-integrator-1\n' });
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { git, integratorRepo: '/mnt/tools', callBridge: async (request) => { sent.push(request); return { ok: true, result: { ok: true, rev: 1 } }; } },
    );
    assert.equal(out.state, 'acknowledged');
    assert.equal(sent[0].machine, 'ctm-integrator-1');
    const machineRead = calls.find((call) => call.args.some((arg) => String(arg).includes('integratorMachine')));
    assert.ok(machineRead, 'the machine is read from git config');
    assert.deepEqual(machineRead.args, ['config', '--get', 'landing.integratorMachine']);
    assert.equal(machineRead.cwd, '/repo', 'read in the repo that owns the hold');
  });

  test('an UNSET key falls back to the role\'s committed box id', async () => {
    const sent = [];
    const { git } = gitRunner({ machine: '' });
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { git, integratorRepo: '/mnt/tools', callBridge: async (request) => { sent.push(request); return { ok: true, result: { ok: true, rev: 1 } }; } },
    );
    assert.equal(out.state, 'acknowledged');
    assert.equal(sent[0].machine, 'bx-home-1', 'the committed box id is the pre-F1 fallback, not a refusal');
  });

  test('neither the key nor the role is set: `integrator_unset` names the git key, never a send', async () => {
    let called = false;
    const { git } = gitRunner({ machine: '' });
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: { role: 'mirror', integrator: null, boxId: 'bx-mirror-1', configured: true } },
      { git, integratorRepo: '/mnt/tools', callBridge: async () => { called = true; return { ok: true, result: {} }; } },
    );
    assert.equal(out.skipped, 'integrator_unset');
    assert.equal(out.state, 'failed');
    assert.equal(called, false);
    assert.match(out.failures[0].message, /landing\.integratorMachine/);
  });

  test('integratorMachineOf prefers the injected value, reads git otherwise, and is null on failure', async () => {
    assert.equal(await holdPropagate.integratorMachineOf('/repo', { integratorMachine: 'ctm-integrator-1' }), 'ctm-integrator-1');
    const seen = [];
    const git = async (cwd, args) => { seen.push({ cwd, args }); return 'ctm-integrator-2\n'; };
    assert.equal(await holdPropagate.integratorMachineOf('/repo', { git }), 'ctm-integrator-2');
    assert.deepEqual(seen[0].args, ['config', '--get', 'landing.integratorMachine']);
    // An unset key (git exit 1) or no git at all is null, never a throw.
    assert.equal(await holdPropagate.integratorMachineOf('/repo', { git: async () => { throw new Error('exit 1'); } }), null);
    assert.equal(await holdPropagate.integratorMachineOf('/repo', { git: async () => '' }), null);
  });
});

// --- `landing.transport = local`: the hold is recorded ON THIS HOST, not over the hub bridge ----------
//
// A mirror whose integrator runs on the SAME machine sets `landing.transport = local`, but
// hold-propagate would still ship through the hub bridge — and a box that is not a connected hub member
// has no pool link, so the shipment is refused `machine_unknown` ("no connected hub has pool member
// 'bx-…'") and the integrator's forwarded jobs stay `publication_hold_unverified`.
//
// Tier: unit. The local stage is forward-op's async child; the execFile seam is injected, so no real
// child, no git and no hub are started.

describe('propagateHold honours `landing.transport` (local carrier)', () => {
  test('local: the hold stage runs against integratorRepo with the fixed argv, and the bridge is NOT called', async () => {
    const child = holdChild({ ok: true, rev: 7 });
    const sent = [];
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { via: 'local', integratorRepo: '/mnt/tools', execFile: child.execFile, callBridge: async (request) => { sent.push(request); return { ok: true, result: {} }; } },
    );
    assert.equal(out.state, 'acknowledged');
    assert.equal(out.sent, true);
    assert.equal(out.acked, true);
    assert.equal(out.rev, 7);
    assert.equal(sent.length, 0, 'the hub bridge is never built for a same-host hold');
    assert.equal(child.calls.length, 1, 'exactly one local child');
    const call = child.calls[0];
    assert.equal(call.file, process.execPath);
    assert.equal(call.options.cwd, '/mnt/tools', 'the child runs in the integrator checkout');
    assert.equal(call.options.timeout, 30_000);
    assert.match(call.argv[0], /bin\/land\.js$/, 'the argv[0] is a land CLI');
    assert.deepEqual(call.argv.slice(1), ['hold-ledger', 'record', '--repo', '/mnt/tools', '--program', PROGRAM, '--held', 'true', '--from', 'bx-mirror-1', '--json']);
  });

  test('local: `--held false`, `--at` and `--reason` ride the same fixed argv', async () => {
    const child = holdChild({ ok: true, rev: 1 });
    await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: false, at: '2026-12-05T00:00:00.000Z', reason: 'freeze', role: MIRROR_ROLE },
      { via: 'local', integratorRepo: '/mnt/tools', execFile: child.execFile, callBridge: async () => { throw new Error('the bridge must not be called'); } },
    );
    assert.deepEqual(child.calls[0].argv.slice(1), [
      'hold-ledger', 'record', '--repo', '/mnt/tools', '--program', PROGRAM, '--held', 'false',
      '--at', '2026-12-05T00:00:00.000Z', '--reason', 'freeze', '--from', 'bx-mirror-1', '--json',
    ]);
  });

  test('local is read from local git config `landing.transport` when not injected', async () => {
    const child = holdChild({ ok: true, rev: 3 });
    const { calls, git } = gitRunner({ machine: '', repo: '/mnt/tools', transport: 'local\n' });
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { git, integratorRepo: '/mnt/tools', execFile: child.execFile, callBridge: async () => { throw new Error('the bridge must not be called'); } },
    );
    assert.equal(out.state, 'acknowledged');
    const transportRead = calls.find((call) => call.args.some((arg) => String(arg).includes('landing.transport')));
    assert.ok(transportRead, 'the carrier is read from git config');
    assert.deepEqual(transportRead.args, ['config', '--get', 'landing.transport']);
    assert.equal(transportRead.cwd, '/repo', 'read in the repo that owns the hold');
    assert.equal(child.calls.length, 1, 'the local stage ran');
  });

  test('pool: the bridge is used exactly as before and the local stage is not run', async () => {
    const child = holdChild({ ok: true, rev: 9 });
    const sent = [];
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { via: 'pool', integratorRepo: '/mnt/tools', integratorMachine: 'ctm-integrator-1', execFile: child.execFile, callBridge: async (request) => { sent.push(request); return { ok: true, result: { ok: true, rev: 9 } }; } },
    );
    assert.equal(out.state, 'acknowledged');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].machine, 'ctm-integrator-1');
    assert.equal(child.calls.length, 0, 'no local child for the pool carrier');
  });

  test('unset transport (git exit 1) keeps the hub bridge', async () => {
    const child = holdChild({ ok: true, rev: 2 });
    const sent = [];
    const { git } = gitRunner({ machine: 'ctm-integrator-1', repo: '/mnt/tools', transport: null });
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { git, integratorRepo: '/mnt/tools', execFile: child.execFile, callBridge: async (request) => { sent.push(request); return { ok: true, result: { ok: true, rev: 2 } }; } },
    );
    assert.equal(out.state, 'acknowledged');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].machine, 'ctm-integrator-1', 'the pool member');
    assert.equal(child.calls.length, 0, 'unset transport is the bridge, never local');
  });

  test('an UNKNOWN transport is a named refusal — never a silent fallback to local or the bridge', async () => {
    const child = holdChild({ ok: true, rev: 1 });
    let bridged = false;
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { via: 'smoke-signal', integratorRepo: '/mnt/tools', execFile: child.execFile, callBridge: async () => { bridged = true; return { ok: true, result: {} }; } },
    );
    assert.equal(out.state, 'failed');
    assert.equal(out.skipped, 'integrator_unreachable');
    assert.equal(out.failures[0].code, 'integrator_unreachable');
    assert.match(out.failures[0].message, /smoke-signal/);
    assert.equal(bridged, false, 'no bridge call');
    assert.equal(child.calls.length, 0, 'no local child');
    // The same refusal when the bad value comes from git config rather than an injection.
    const { git } = gitRunner({ machine: 'ctm-integrator-1', repo: '/mnt/tools', transport: 'carrier-smtp' });
    const fromGit = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { git, integratorRepo: '/mnt/tools', callBridge: async () => { throw new Error('no bridge'); } },
    );
    assert.equal(fromGit.skipped, 'integrator_unreachable');
  });

  test('local with no `landing.integratorRepo` is `integrator_repo_unset`, never a bridge fallback', async () => {
    let bridged = false;
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { via: 'local', git: async () => { throw new Error('exit 1'); }, callBridge: async () => { bridged = true; return { ok: true, result: {} }; } },
    );
    assert.equal(out.skipped, 'integrator_repo_unset');
    assert.equal(out.state, 'failed');
    assert.match(out.failures[0].message, /landing\.integratorRepo/);
    assert.equal(bridged, false);
  });

  test('local: a non-zero child (`hold_home_mismatch`) is a FAILURE that keeps `sent`, never an ack', async () => {
    const child = holdChild((argv, callback) => callback({ code: 1 }, `${JSON.stringify({ ok: false, error: 'hold_home_mismatch' })}\n`, ''));
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { via: 'local', integratorRepo: '/mnt/tools', execFile: child.execFile },
    );
    assert.equal(out.state, 'failed');
    assert.equal(out.sent, true, 'the local child ran');
    assert.equal(out.acked, false, 'its ledger write did not finish');
    assert.equal(out.failures[0].code, 'hold_home_mismatch');
  });

  test('local: a launcher fault is `hold_failed`, reported and never thrown', async () => {
    const child = holdChild((argv, callback) => callback({ code: 'ENOENT' }, '', ''));
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { via: 'local', integratorRepo: '/mnt/tools', execFile: child.execFile },
    );
    assert.equal(out.sent, false);
    assert.equal(out.acked, false);
    assert.equal(out.state, 'failed');
    assert.equal(out.failures[0].code, 'hold_failed');
  });

  test('local: the bounded deadline answers `pending` when the child never settles', async () => {
    const out = await holdPropagate.propagateHold(
      { repo: '/repo', programId: PROGRAM, held: true, role: MIRROR_ROLE },
      { via: 'local', integratorRepo: '/mnt/tools', deadlineMs: 5, execFile: () => { /* never settles */ }, callBridge: async () => { throw new Error('no bridge'); } },
    );
    assert.equal(out.state, 'pending');
    assert.equal(out.skipped, 'pending');
    assert.equal(out.acked, false);
  });

  test('transportNameOf prefers the injected value, reads git, and is null on failure', async () => {
    assert.equal(await holdPropagate.transportNameOf('/repo', { via: 'local' }), 'local');
    assert.equal(await holdPropagate.transportNameOf('/repo', { transport: 'pool' }), 'pool');
    const seen = [];
    const git = async (cwd, args) => { seen.push({ cwd, args }); return 'local\n'; };
    assert.equal(await holdPropagate.transportNameOf('/repo', { git }), 'local');
    assert.deepEqual(seen[0].args, ['config', '--get', 'landing.transport']);
    assert.equal(await holdPropagate.transportNameOf('/repo', { git: async () => { throw new Error('exit 1'); } }), null);
    assert.equal(await holdPropagate.transportNameOf('/repo', { git: async () => '' }), null);
  });
});
