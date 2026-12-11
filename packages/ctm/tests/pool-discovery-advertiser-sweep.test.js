'use strict';

// (dns-sd advertiser orphaned when CTM's process group is SIGKILLed): the PURE half of the
// orphan sweep in lib/pool-discovery-sweep.js — `ps` parsing, the strict ownership predicate and the
// selection — plus the async sweep driven by an INJECTED `ps` launcher and an INJECTED kill sink,
// and the BOOT-TIME call (CTM reaps its own orphan at startup even if no pairing window ever
// opens) driven by an INJECTED identity accessor and an INJECTED sweep.
// No child process is spawned here (the sweep's real launch path is exercised by
// tests-integration/pool-discovery-advertiser-orphan.test.js); this file is unit tier by signals.
//
// The load-bearing property is falsifiable here: a dev instance's or the primary CTM's live
// advertiser must NEVER be selected, and a pid whose ownership is not fully proven is never signalled.
//
// @test-inputs: ../lib/pool-discovery-sweep.js ../server/init/06.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sweep = require('../lib/pool-discovery-sweep');

const ID = '2f6d0b7e-9c1a-4a3f-8f2b-0d5c1e7a9b44';
const OTHER_ID = 'deadbeef-0000-4000-8000-000000000000';
const SPKI = 'a'.repeat(64);
const PORT = 3467;

// The exact argv lib/pool-discovery.js `_advertiseArgv` builds for each backend.
function dnsSdCommand({ id = ID, port = PORT, name = 'Workshop' } = {}) {
  return `dns-sd -R ${name} _ctm-join._tcp local ${port} id=${id} n=${name} spki=${SPKI}`;
}
function avahiCommand({ id = ID, port = PORT, name = 'Workshop' } = {}) {
  return `avahi-publish-service ${name} _ctm-join._tcp ${port} id=${id} n=${name} spki=${SPKI}`;
}
function psLine(pid, ppid, command) {
  return `  ${pid}   ${ppid} ${command}`;
}

// ------------------------------------------------------------------------------------------------
// ps parsing
// ------------------------------------------------------------------------------------------------

test('parsePsSnapshot reads every row and skips blank lines and a bare header', () => {
  const text = [
    '  PID  PPID COMMAND',
    '',
    psLine(101, 1, dnsSdCommand()),
    psLine(202, 77, '/bin/zsh -l'),
    '   ',
  ].join('\n');
  assert.deepEqual(sweep.parsePsSnapshot(text), [
    { pid: 101, ppid: 1, command: dnsSdCommand() },
    { pid: 202, ppid: 77, command: '/bin/zsh -l' },
  ]);
});

test('parsePsLine keeps a command containing runs of spaces intact and trims only the tail', () => {
  const row = sweep.parsePsLine('  42   1 dns-sd -R Two  Words _ctm-join._tcp local 9 id=x n=a spki=b   ');
  assert.deepEqual(row, { pid: 42, ppid: 1, command: 'dns-sd -R Two  Words _ctm-join._tcp local 9 id=x n=a spki=b' });
});

test('parsePsLine rejects a line that is not a full row', () => {
  assert.equal(sweep.parsePsLine(''), null);
  assert.equal(sweep.parsePsLine('   '), null);
  assert.equal(sweep.parsePsLine('dns-sd -R X _ctm-join._tcp local 1 id=x n=a spki=b'), null);
});

// ------------------------------------------------------------------------------------------------
// the ownership predicate — every clause must hold
// ------------------------------------------------------------------------------------------------

test('isOwnedAdvertiserCommand accepts both backends for this id and port', () => {
  assert.equal(sweep.isOwnedAdvertiserCommand(dnsSdCommand(), { instanceId: ID, port: PORT }), true);
  assert.equal(sweep.isOwnedAdvertiserCommand(avahiCommand(), { instanceId: ID, port: PORT }), true);
});

test('isOwnedAdvertiserCommand accepts an absolute executable path and a display name with spaces', () => {
  const absolute = `/usr/bin/dns-sd -R Front Desk _ctm-join._tcp local ${PORT} id=${ID} n=Front Desk spki=${SPKI}`;
  assert.equal(sweep.isOwnedAdvertiserCommand(absolute, { instanceId: ID, port: PORT }), true);
});

test('isOwnedAdvertiserCommand refuses another instance, another port and another service', () => {
  const cases = [
    ['another instance id', dnsSdCommand({ id: OTHER_ID }), { instanceId: ID, port: PORT }],
    ['another port', dnsSdCommand({ port: PORT + 1 }), { instanceId: ID, port: PORT }],
    ['a different service type', `dns-sd -R W _ctm-other._tcp local ${PORT} id=${ID} n=W spki=${SPKI}`, { instanceId: ID, port: PORT }],
    ['a non-advertiser executable', `/bin/sh -c dns-sd -R W _ctm-join._tcp local ${PORT} id=${ID} n=W spki=${SPKI}`, { instanceId: ID, port: PORT }],
    ['an id PREFIX of this instance', dnsSdCommand({ id: `${ID}ff` }), { instanceId: ID, port: PORT }],
    ['an absent command', '', { instanceId: ID, port: PORT }],
  ];
  for (const [label, command, input] of cases) {
    assert.equal(sweep.isOwnedAdvertiserCommand(command, input), false, label);
  }
});

test('isOwnedAdvertiserCommand refuses an unusable port or instance id', () => {
  assert.equal(sweep.isOwnedAdvertiserCommand(dnsSdCommand(), { instanceId: '', port: PORT }), false);
  assert.equal(sweep.isOwnedAdvertiserCommand(dnsSdCommand(), { instanceId: ID, port: 0 }), false);
  assert.equal(sweep.isOwnedAdvertiserCommand(dnsSdCommand(), { instanceId: ID, port: 70000 }), false);
  assert.equal(sweep.isOwnedAdvertiserCommand(dnsSdCommand(), { instanceId: ID, port: 'nope' }), false);
  assert.equal(sweep.isOwnedAdvertiserCommand(dnsSdCommand(), {}), false);
});

// A regex metacharacter in an id must be matched literally, never as a pattern.
test('isOwnedAdvertiserCommand treats a regex metacharacter in the id literally', () => {
  const literal = 'a.b+c';
  assert.equal(sweep.isOwnedAdvertiserCommand(dnsSdCommand({ id: literal }), { instanceId: literal, port: PORT }), true);
  assert.equal(sweep.isOwnedAdvertiserCommand(dnsSdCommand({ id: 'axbxc' }), { instanceId: literal, port: PORT }), false);
});

// ------------------------------------------------------------------------------------------------
// selection — owned AND orphaned
// ------------------------------------------------------------------------------------------------

test('selectOrphanedAdvertisers takes only this instance, this port, parented to pid 1', () => {
  const rows = sweep.parsePsSnapshot([
    psLine(11, 1, dnsSdCommand()), // ours, orphaned -> swept
    psLine(12, 1, avahiCommand()), // ours, orphaned -> swept
    psLine(13, 900, dnsSdCommand()), // ours, but a LIVE owner (a running CTM's broker) -> kept
    psLine(14, 1, dnsSdCommand({ id: OTHER_ID })), // orphaned, another instance -> kept
    psLine(15, 1, dnsSdCommand({ port: PORT + 1 })), // orphaned, another port -> kept
    psLine(16, 1, '/usr/sbin/mDNSResponder'), // unrelated -> kept
  ].join('\n'));
  assert.deepEqual(sweep.selectOrphanedAdvertisers(rows, { instanceId: ID, port: PORT }), [11, 12]);
});

test('selectOrphanedAdvertisers is empty for a non-array or an unusable identity', () => {
  assert.deepEqual(sweep.selectOrphanedAdvertisers(null, { instanceId: ID, port: PORT }), []);
  assert.deepEqual(sweep.selectOrphanedAdvertisers([], { instanceId: ID, port: PORT }), []);
  assert.deepEqual(sweep.selectOrphanedAdvertisers([{ pid: 5, ppid: 1, command: dnsSdCommand() }], {}), []);
});

// ------------------------------------------------------------------------------------------------
// the async sweep — injected launcher + injected kill
// ------------------------------------------------------------------------------------------------

function fakeLauncher({ stdout = '', error = null, throws = null, calls = [] } = {}) {
  return function launcher(cmd, args, options, callback) {
    calls.push({ cmd, args, options });
    if (throws) throw throws;
    callback(error, stdout);
    return { pid: 4242 };
  };
}

test('sweepOrphanedAdvertisers kills exactly the owned orphans and reports them', async () => {
  const calls = [];
  const killed = [];
  const stdout = [
    psLine(11, 1, dnsSdCommand()),
    psLine(13, 900, dnsSdCommand()),
    psLine(14, 1, dnsSdCommand({ id: OTHER_ID })),
  ].join('\n');
  const result = await sweep.sweepOrphanedAdvertisers({
    instanceId: ID,
    port: PORT,
    execFile: fakeLauncher({ stdout, calls }),
    kill: (pid, signal) => killed.push([pid, signal]),
    logger: { warn() {} },
  });
  assert.deepEqual(result, { swept: [11] });
  assert.deepEqual(killed, [[11, 'SIGKILL']]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'ps');
  assert.deepEqual(calls[0].args, ['-axo', 'pid=,ppid=,command=']);
});

test('sweepOrphanedAdvertisers never signals the sweep process itself', async () => {
  const killed = [];
  const stdout = psLine(process.pid, 1, dnsSdCommand());
  const result = await sweep.sweepOrphanedAdvertisers({
    instanceId: ID,
    port: PORT,
    execFile: fakeLauncher({ stdout }),
    kill: (pid) => killed.push(pid),
    logger: { warn() {} },
  });
  assert.deepEqual(result, { swept: [] });
  assert.deepEqual(killed, []);
});

test('sweepOrphanedAdvertisers does not run ps when the identity is unusable', async () => {
  const calls = [];
  const launcher = fakeLauncher({ stdout: psLine(11, 1, dnsSdCommand()), calls });
  const killed = [];
  for (const input of [{ instanceId: '', port: PORT }, { instanceId: ID, port: 0 }, {}]) {
    const result = await sweep.sweepOrphanedAdvertisers({ ...input, execFile: launcher, kill: (pid) => killed.push(pid) });
    assert.deepEqual(result, { swept: [] });
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(killed, []);
});

test('sweepOrphanedAdvertisers survives a launcher that throws synchronously', async () => {
  const result = await sweep.sweepOrphanedAdvertisers({
    instanceId: ID,
    port: PORT,
    execFile: fakeLauncher({ throws: new Error('no ps here') }),
    kill: () => { throw new Error('must not be called'); },
    logger: { warn() {} },
  });
  assert.deepEqual(result, { swept: [] });
});

test('sweepOrphanedAdvertisers treats a ps failure with no stdout as "nothing found"', async () => {
  const result = await sweep.sweepOrphanedAdvertisers({
    instanceId: ID,
    port: PORT,
    execFile: fakeLauncher({ error: Object.assign(new Error('ps failed'), { code: 'ENOENT' }) }),
    kill: () => { throw new Error('must not be called'); },
    logger: { warn() {} },
  });
  assert.deepEqual(result, { swept: [] });
});

test('sweepOrphanedAdvertisers ignores an ESRCH kill and reports an EPERM one without throwing', async () => {
  const warns = [];
  const stdout = [psLine(21, 1, dnsSdCommand()), psLine(22, 1, avahiCommand())].join('\n');
  const result = await sweep.sweepOrphanedAdvertisers({
    instanceId: ID,
    port: PORT,
    execFile: fakeLauncher({ stdout }),
    kill: (pid) => {
      if (pid === 21) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    },
    logger: { warn: (...args) => warns.push(args.join(' ')) },
  });
  assert.deepEqual(result, { swept: [] });
  assert.equal(warns.length, 1);
  assert.match(warns[0], /could not reap orphaned advertiser 22/);
});

test('sweepOrphanedAdvertisers survives a logger that throws', async () => {
  const result = await sweep.sweepOrphanedAdvertisers({
    instanceId: ID,
    port: PORT,
    execFile: fakeLauncher({ stdout: psLine(31, 1, dnsSdCommand()) }),
    kill: () => {},
    logger: { warn: () => { throw new Error('bad sink'); } },
  });
  assert.deepEqual(result, { swept: [31] });
});

// ------------------------------------------------------------------------------------------------
// the BOOT sweep — CTM reaps its own orphan once at startup, with an injected sweep
// ------------------------------------------------------------------------------------------------

test('createBootSweep reads the primed id and sweeps once with this id, port and logger', async () => {
  const calls = [];
  const logger = { warn() {} };
  const bootSweep = sweep.createBootSweep({
    identityAccess: { getCachedInstanceId: () => ID },
    port: PORT,
    sweep: (input) => { calls.push(input); return { swept: [11] }; },
    logger,
  });
  const result = await bootSweep();
  assert.deepEqual(result, { swept: [11] });
  assert.deepEqual(calls, [{ instanceId: ID, port: PORT, logger }]);
});

test('createBootSweep sweeps nothing when the identity is not primed yet', async () => {
  const calls = [];
  const sweepFn = (input) => { calls.push(input); return { swept: [1] }; };
  for (const getCachedInstanceId of [() => null, () => '', () => undefined]) {
    const result = await sweep.createBootSweep({ identityAccess: { getCachedInstanceId }, port: PORT, sweep: sweepFn })();
    assert.deepEqual(result, { swept: [] });
  }
  // An absent accessor, or one whose read throws, is "not primed" too — never a guess at an identity.
  await sweep.createBootSweep({ port: PORT, sweep: sweepFn })();
  await sweep.createBootSweep({ identityAccess: { getCachedInstanceId: () => { throw new Error('db not open'); } }, port: PORT, sweep: sweepFn })();
  assert.deepEqual(calls, []);
});

test('createBootSweep trims the id it reads', async () => {
  const calls = [];
  const bootSweep = sweep.createBootSweep({
    identityAccess: { getCachedInstanceId: () => `  ${ID}  ` },
    port: PORT,
    sweep: (input) => { calls.push(input); return { swept: [] }; },
  });
  await bootSweep();
  assert.equal(calls[0].instanceId, ID);
});

test('createBootSweep swallows a sweep that throws or rejects — boot is never failed by the backstop', async () => {
  const warns = [];
  const logger = { warn: (...args) => warns.push(args.join(' ')) };
  const thrown = sweep.createBootSweep({
    identityAccess: { getCachedInstanceId: () => ID },
    port: PORT,
    sweep: () => { throw new Error('ps exploded'); },
    logger,
  });
  const rejected = sweep.createBootSweep({
    identityAccess: { getCachedInstanceId: () => ID },
    port: PORT,
    sweep: async () => { throw new Error('ps rejected'); },
    logger,
  });
  assert.deepEqual(await thrown(), { swept: [] });
  assert.deepEqual(await rejected(), { swept: [] });
  assert.equal(warns.length, 2);
  assert.match(warns[0], /boot orphan sweep failed: ps exploded/);
  assert.match(warns[1], /boot orphan sweep failed: ps rejected/);
});

// The boot call and the per-window call must agree on ownership: a boot sweep driven by the real
// predicate selects the same orphan the per-window sweep would.
test('createBootSweep drives the REAL predicate — the same orphan the per-window sweep picks', async () => {
  const killed = [];
  const bootSweep = sweep.createBootSweep({
    identityAccess: { getCachedInstanceId: () => ID },
    port: PORT,
    sweep: (input) => sweep.sweepOrphanedAdvertisers({
      ...input,
      execFile: fakeLauncher({
        stdout: [psLine(41, 1, dnsSdCommand()), psLine(42, 900, dnsSdCommand())].join('\n'),
      }),
      kill: (pid) => killed.push(pid),
    }),
    logger: { warn() {} },
  });
  assert.deepEqual(await bootSweep(), { swept: [41] });
  assert.deepEqual(killed, [41]);
});

// ------------------------------------------------------------------------------------------------
// the BOOT call SITE — server/init/06.js is where boot runs it, exactly once
// ------------------------------------------------------------------------------------------------
// The same "pin the one call site" idiom tests/lifecycle-live-session-cap-notice.test.js uses for
// server/init/10.js: the module is a boot script that mutates the process-wide `S`, so the wiring is
// pinned by reading it rather than by loading it.

const INIT_06 = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '06.js'), 'utf8');

test('server/init/06.js runs exactly one boot sweep, built from the primed identity and the bound LAN port', () => {
  const calls = INIT_06.match(/_lanJoinBootSweep\(\)/g) || [];
  assert.equal(calls.length, 1, 'exactly one boot call site');
  assert.match(INIT_06, /require\('\.\.\/\.\.\/lib\/pool-discovery-sweep'\)\.createBootSweep\(\{/,
    'the boot sweep is the sweep module, not a second implementation');
  assert.match(INIT_06, /createBootSweep\(\{\s*identityAccess: S\._instanceIdentityAccess,/,
    'the identity is read through the accessor server/init/04.js primed at boot');
  assert.match(INIT_06, /resolveLanPort\(\{\s*override: require\('\.\.\/\.\.\/lib\/lan-direct-flag'\)\.lanPortOverride\(\),\s*primaryPort: S\.PORT,/,
    'the port is the very value lib/lan-listener.js binds with, not a remembered one');
  assert.match(INIT_06, /\n\}\);\n_lanJoinBootSweep\(\);/,
    'called at module scope (boot time), not from inside a function that may never run');
});

test('server/init/06.js keeps the per-window sweep too', () => {
  assert.match(INIT_06,
    /require\('\.\.\/\.\.\/lib\/pool-discovery-sweep'\)\.sweepOrphanedAdvertisers\(\{ instanceId, port: row\.port, logger: console \}\)/,
    'the advertiser start still reaps first');
});
