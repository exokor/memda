// @test-inputs: ../../../lib/machine-pairing.js ../../../lib/machine-pair-attempts.js ../../../lib/pool-discovery.js ../../../lib/api/machines.js ../../../lib/api/machine-pool.js ../../../lib/api/machine-pairing.js ../../../lib/api/machines/ ../../../lib/machine-pin-upgrade.js ../../../lib/peer-transport.js ../../../lib/lan-listener.js ../../../lib/api/machine-pool/ ../../../lib/peer-transport/
'use strict';
const S = require('../state');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const T0 = 1_700_000_000_000;



test('at most 32 attempts are held, the oldest ENDED entry goes first, and an ended entry is dropped one TTL after it ended', () => {
  let clock = T0;
  const attempts = S.createPairAttempts({ now: () => clock });
  const ids = Array.from({ length: 40 }, (_, i) => `wp1attempt-${String(i).padStart(4, '0')}`);

  // 40 ends: the cap holds, and every evicted victim is the oldest ENDED entry.
  for (const id of ids) {
    const handle = attempts.begin(id);
    assert.ok(handle, id);
    handle.end('done');
    clock += 1;
    assert.ok(attempts.size() <= S.MAX_ATTEMPTS, `size ${attempts.size()} after ${id}`);
  }
  assert.equal(attempts.size(), S.MAX_ATTEMPTS, 'the bound is a hard cap, not a hint');
  assert.equal(attempts.get(ids[0]), null, 'the oldest ended attempt was evicted');
  assert.equal(attempts.get(ids[39]).state, 'done', 'the newest is still readable');

  // 40 LIVE begins on one fixed instant: TTL can help nobody, so the oldest live entry is the victim.
  const allLive = S.createPairAttempts({ now: () => T0 });
  for (let i = 0; i < 40; i += 1) assert.ok(allLive.begin(`liveattempt-${String(i).padStart(4, '0')}`));
  assert.equal(allLive.size(), S.MAX_ATTEMPTS);
  assert.equal(allLive.get('liveattempt-0000'), null, 'the oldest live attempt was the victim');
  assert.equal(allLive.get('liveattempt-0039').state, 'running');

  // An ENDED entry is dropped once it is TTL old — and NOT one millisecond before.
  let ttlClock = T0;
  const ttl = S.createPairAttempts({ now: () => ttlClock });
  const ended = ttl.begin('wp1attempt-aaaa1111');
  ended.end('done');
  ttlClock += S.ATTEMPT_TTL_MS - 1;
  ttl.begin('wp1attempt-bbbb2222');
  assert.ok(ttl.get('wp1attempt-aaaa1111'), 'one millisecond inside the TTL it is still readable');
  ttlClock += 1;
  ttl.begin('wp1attempt-cccc3333');
  assert.equal(ttl.get('wp1attempt-aaaa1111'), null, 'exactly TTL after it ended, the entry is gone');

  // A RUNNING attempt is never dropped by age: the TTL is about the end of an attempt, not its start.
  assert.ok(ttl.begin('wp1attempt-dddd4444'));
  ttlClock += S.ATTEMPT_TTL_MS * 3;
  ttl.begin('wp1attempt-eeee5555');
  assert.equal(ttl.get('wp1attempt-dddd4444').state, 'running', 'a running attempt survives any amount of elapsed time');

  // get() is a pure read: two reads are deep-equal and neither one moves the record.
  const stable = ttl.get('wp1attempt-dddd4444');
  assert.deepEqual(ttl.get('wp1attempt-dddd4444'), stable);
});

test('Meta: 10 000 random valid ids keep the registry inside its bound', () => {
  const attempts = S.createPairAttempts({ now: () => T0 }); // one instant: the TTL never evicts here
  for (let i = 0; i < 10000; i += 1) {
    const id = crypto.randomBytes(12).toString('base64url'); // 16 chars, all inside [A-Za-z0-9_-]
    assert.equal(S.ATTEMPT_ID_RE.test(id), true, id);
    const handle = attempts.begin(id);
    if (handle && i % 3 === 0) handle.end('done');
    assert.ok(attempts.size() <= S.MAX_ATTEMPTS, `size ${attempts.size()} after ${i + 1} begins`);
  }
  assert.equal(attempts.size(), S.MAX_ATTEMPTS, 'the cap is exactly what is held after 10 000 begins');
});

test('the snapshot names the phase, the five-step ladder, the bound still ahead — and no secret', () => {
  const clock = { t: T0 };
  const attempts = S.createPairAttempts({ now: () => clock.t });
  const id = 'wp1attempt-abcd1234';
  const handle = attempts.begin(id);

  const fresh = attempts.get(id);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.attemptId, id);
  assert.equal(fresh.phase, 'read');
  assert.equal(fresh.state, 'running');
  assert.deepEqual(fresh.steps.map((step) => step.id), S.ATTEMPT_PHASES, 'the five steps, in ladder order');
  assert.deepEqual(S.attemptStatuses(fresh), { read: 'active', reach: 'pending', join: 'pending', save: 'pending', announce: 'pending' });
  assert.equal(fresh.startedAt, T0);
  assert.equal(fresh.elapsedMs, 0);
  assert.equal(fresh.outcome, null);
  assert.equal(fresh.directory, null);
  // `read` has no dial of its own, so what is ahead is reach + join + announce.
  assert.equal(fresh.remainingBoundMs, 5000 + 10000 + 15000);
  // The shape is CLOSED. A reach step that has not dialled yet names no candidate at all…
  assert.deepEqual(Object.keys(fresh.steps[1]).sort(), ['id', 'status']);
  assert.deepEqual(Object.keys(fresh).sort(), [
    'attemptId', 'directory', 'elapsedMs', 'lines', 'ok', 'outcome', 'phase', 'remainingBoundMs', 'startedAt', 'state', 'steps',
  ]);

  // A phase name outside the ladder is ignored — the ladder is not caller-extensible.
  handle.phase('download');
  assert.equal(attempts.get(id).phase, 'read');

  clock.t += 250;
  handle.phase('reach', { index: 1, total: 2, host: '192.0.2.9:3556' });
  const reaching = attempts.get(id);
  assert.equal(reaching.phase, 'reach');
  assert.deepEqual(S.attemptStatuses(reaching), { read: 'done', reach: 'active', join: 'pending', save: 'pending', announce: 'pending' });
  // `reach` is PER CANDIDATE: two candidates with one in flight means both are still ahead.
  assert.equal(reaching.remainingBoundMs, 5000 * 2 + 10000 + 15000);
  assert.deepEqual(reaching.steps[1], { id: 'reach', status: 'active', index: 1, total: 2, host: '192.0.2.9:3556' });

  clock.t += 10;
  handle.phase('reach', { index: 2, total: 2, host: 'box-fwd.localhost:3556' });
  const second = attempts.get(id);
  assert.equal(second.steps[1].index, 2, 'the step follows the candidate in flight');
  assert.equal(second.steps[1].host, 'box-fwd.localhost:3556', 'the HOST is the authority — never a path or a query');
  assert.equal(second.remainingBoundMs, 5000 + 10000 + 15000, 'one candidate left to try');

  handle.phase('join');
  const joining = attempts.get(id);
  assert.equal(joining.phase, 'join');
  assert.deepEqual(S.attemptStatuses(joining), { read: 'done', reach: 'done', join: 'active', save: 'pending', announce: 'pending' });
  // The poll's own assertion — a join in flight can never claim more than the 10 s push plus
  // the 15 s announcement.
  assert.equal(joining.remainingBoundMs, 25000);
  assert.ok(joining.remainingBoundMs <= 25000);

  handle.phase('save');
  assert.equal(attempts.get(id).remainingBoundMs, 15000);
  handle.phase('announce');
  assert.equal(attempts.get(id).remainingBoundMs, 15000);

  clock.t += 40;
  handle.end('done');
  const done = attempts.get(id);
  assert.equal(done.state, 'done');
  assert.equal(done.outcome, 'done');
  assert.equal(done.remainingBoundMs, 0, 'nothing is ahead of an attempt that has ended');
  assert.ok(done.steps.every((step) => step.status === 'done'), 'end("done") marks every step done');
  assert.equal(done.elapsedMs, 300);
  assert.deepEqual(handle.timings(), { totalMs: 300, readMs: 250, reachMs: 10, joinMs: 0, saveMs: 0, announceMs: 40 });

  // Every method is a NO-OP after end(): no re-open, no re-phase, no second outcome.
  handle.phase('read');
  handle.phase('reach', { index: 9, total: 9, host: 'evil.example.test' });
  handle.end('machine_unreachable', { directory: 'ok' });
  assert.deepEqual(attempts.get(id), done, 'a finished attempt is immutable');
});

test('a failure marks the ACTIVE step failed, leaves later steps pending — and an announce failure is NOT a failure', () => {
  let clock = T0;
  const attempts = S.createPairAttempts({ now: () => clock });

  // `reach`: the phase that dials candidates.
  const reach = attempts.begin('wp1attempt-reach111');
  reach.phase('reach', { index: 1, total: 3, host: '192.0.2.9:3556' });
  reach.end('machine_unreachable');
  const failedReach = attempts.get('wp1attempt-reach111');
  assert.equal(failedReach.state, 'failed');
  assert.equal(failedReach.outcome, 'machine_unreachable');
  assert.equal(failedReach.remainingBoundMs, 0);
  assert.deepEqual(S.attemptStatuses(failedReach), { read: 'done', reach: 'failed', join: 'pending', save: 'pending', announce: 'pending' });

  // `join`: the phase that pushes the pool secret.
  const join = attempts.begin('wp1attempt-join2222');
  join.phase('reach', { index: 1, total: 1, host: '192.0.2.9:3556' });
  join.phase('join');
  join.end('pairing_code_invalid');
  const failedJoin = attempts.get('wp1attempt-join2222');
  assert.equal(failedJoin.state, 'failed');
  assert.equal(failedJoin.outcome, 'pairing_code_invalid');
  assert.deepEqual(S.attemptStatuses(failedJoin), { read: 'done', reach: 'done', join: 'failed', save: 'pending', announce: 'pending' });

  // `save`: the local write. (The handler only ever advances one step at a time, so `save` is reached
  // after read/reach/join; what the ladder promises is positional — every step BEFORE the active one
  // reads done, the active one reads failed, and every step after it is still pending.)
  const save = attempts.begin('wp1attempt-save3333');
  save.phase('save');
  save.end('machine_pair_failed', { directory: 'pending' });
  const failedSave = attempts.get('wp1attempt-save3333');
  assert.deepEqual(S.attemptStatuses(failedSave), { read: 'done', reach: 'done', join: 'done', save: 'failed', announce: 'pending' });
  assert.equal(failedSave.phase, 'save');
  assert.equal(failedSave.directory, 'pending', 'extra.directory rides through as the closed value');

  // An ANNOUNCE failure is not a pairing failure — the caller ends 'done' with a pending
  // directory, and every step is done.
  const announce = attempts.begin('wp1attempt-ann4444');
  announce.phase('announce');
  announce.end('done', { directory: 'pending' });
  const announced = attempts.get('wp1attempt-ann4444');
  assert.equal(announced.state, 'done');
  assert.equal(announced.outcome, 'done');
  assert.equal(announced.directory, 'pending');
  assert.ok(announced.steps.every((step) => step.status === 'done'));
});

test('the outcome code is CLOSED — an id, url or token that reaches it is narrowed, never echoed', () => {
  const attempts = S.createPairAttempts({ now: () => T0 });

  // No outcome at all is still a real code (the line never prints an empty field).
  const bare = attempts.begin('wp1attempt-empty111');
  bare.end();
  assert.equal(bare.outcome, 'machine_pair_failed');
  const nulled = attempts.begin('wp1attempt-empty222');
  nulled.end(null);
  assert.equal(nulled.outcome, 'machine_pair_failed');

  // A hostile outcome — a dial URL carrying a path, a query, a pin and a pool token — cannot carry any
  // of them out: what a reader (or a log collector) sees is a bounded, closed alphabet.
  const evil = attempts.begin('wp1attempt-evil1111');
  evil.end('machine_unreachable://http://192.0.2.9:3556/?pin=ctmpool1_deadbeef#frag');
  const code = evil.outcome;
  assert.equal(/^[A-Za-z0-9_-]+$/.test(code), true, `the code is a closed alphabet (${code})`);
  assert.ok(code.length <= 48, `bounded (${code.length})`);
  assert.equal(code.includes('://'), false);
  assert.equal(code.includes('ctmpool1_deadbeef'), false);
  assert.equal(code.includes('/'), false);
  assert.equal(attempts.get('wp1attempt-evil1111').outcome, code, 'the snapshot carries the same narrowed code');

  // The two closed values `directory` may take, and nothing else.
  const dir = (name, value) => {
    const handle = attempts.begin(name);
    handle.phase('announce');
    handle.end('done', value === undefined ? undefined : { directory: value });
    return attempts.get(name).directory;
  };
  assert.equal(dir('wp1attempt-dirok111', 'ok'), 'ok');
  assert.equal(dir('wp1attempt-dirpend1', 'pending'), 'pending');
  for (const [name, value] of [['wp1attempt-dirbad11', 'partial'], ['wp1attempt-dirbad22', 'setup_required'], ['wp1attempt-dirbad33', ''], ['wp1attempt-dirbad44', 7]]) {
    assert.equal(dir(name, value), null, `directory ${JSON.stringify(value)}`);
  }
});

// ── LAN discovery, unit tier ──────
// lib/pool-discovery.js is a LEAF module (node built-ins + lib/process-launch) whose every launcher is
// injectable, so these cases drive FAKE processes — no daemon, no socket, no PATH/platform
// dependency. The two pair-path cases at the end inject a fake `discovery` into
// lib/api/machine-directory-pairing.js's own configure seam.

S.discovery = require('../../../lib/pool-discovery');
S.SPKI = 'ab'.repeat(32); // a portable 64-hex spki
S.fakeChild = () => ({ state: { kills: 0 }, pid: 4321, kill() { this.state.kills += 1; } });

test('detectBackend names the system daemon per platform, and "none" is the honest default', () => {
  assert.equal(S.discovery.detectBackend({ platform: 'darwin', exists: (p) => p === '/usr/bin/dns-sd' }), 'dns-sd');
  assert.equal(S.discovery.detectBackend({ platform: 'darwin', exists: () => false }), 'none', 'darwin without /usr/bin/dns-sd is none');
  assert.equal(S.discovery.detectBackend({ platform: 'linux', which: (cmd) => `/usr/bin/${cmd}` }), 'avahi');
  assert.equal(S.discovery.detectBackend({ platform: 'linux', which: (cmd) => (cmd === 'avahi-browse' ? '/usr/bin/avahi-browse' : '') }), 'none', 'linux needs BOTH avahi tools');
  assert.equal(S.discovery.detectBackend({ platform: 'win32', which: () => '/usr/bin/avahi-browse' }), 'none', 'no avahi backend off linux');
});

test('avahi -rpt parses to candidates — non-private dropped, duplicate instanceId deduped, garbage ignored', () => {
  const sample = [
    '+;eth0;IPv4;live-box;_ctm-join._tcp;local', // lifecycle row: not resolved
    `=;eth0;IPv4;join-box;_ctm-join._tcp;local;box.local;192.168.1.42;3466;"id=inst-1" "n=Workshop" "spki=${S.SPKI}"`,
    `=;eth1;IPv4;join-box;_ctm-join._tcp;local;box.local;192.168.1.42;3466;"id=inst-1" "n=Workshop" "spki=${S.SPKI}"`, // dup instanceId
    '=;eth0;IPv4;public;_ctm-join._tcp;local;pub.example;203.0.113.9;3466;"id=inst-pub"', // public dropped
    'garbage line with no structure at all',
    '=;eth0;IPv4;badport;_ctm-join._tcp;local;x.local;192.168.1.9;0;"id=inst-badport"', // port 0 dropped
    '=;eth0;IPv6;v6-box;_ctm-join._tcp;local;x.local;fe80::1;3467;"id=inst-v6"', // parsed, then dropped
    `=;eth0;IPv6;join-box;_ctm-join._tcp;local;box.local;fe80::2;3466;"id=inst-1"`, // the same instance on IPv6
  ].join('\n');
  const raw = S.discovery.parseAvahiBrowse(sample); // the PARSER keeps every resolved row; the DTO filters
  assert.equal(raw.length, 5, 'the lifecycle/garbage/port-0 rows are dropped, the duplicates are not');
  assert.deepEqual(raw[1], { instanceId: 'inst-1', displayName: 'Workshop', address: '192.168.1.42', port: 3466, spki: S.SPKI });
  assert.deepEqual(raw[3], { instanceId: 'inst-v6', displayName: 'v6-box', address: 'fe80::1', port: 3467, spki: '' });
  // …and the DTO keeps private-LAN IPv4 only: deduped by instanceId, every IPv6 row dropped (the dial
  // side is IPv4-only), so inst-1's IPv6 row neither adds a candidate nor overwrites its IPv4 url.
  assert.deepEqual(S.discovery.nearbyFromRecords(S.discovery.parseAvahiBrowse(sample)), [
    { instanceId: 'inst-1', displayName: 'Workshop', url: S.discovery.urlFor('192.168.1.42', 3466), spki: S.SPKI },
  ]);
  assert.deepEqual(S.discovery.nearbyFromRecords([{ instanceId: 'x', address: '198.51.100.7', port: 3466 }]), [], 'a public address is never a candidate');
  assert.deepEqual(S.discovery.nearbyFromRecords([{ instanceId: '', address: '10.0.0.5', port: 3466 }]), [], 'no instanceId is not a machine');
});

test('IPv6: one instance published on IPv4 AND link-local IPv6 yields the one IPv4 url, in either order', () => {
  const v6 = { instanceId: 'inst-both', displayName: 'both', address: 'fe80::abcd', port: 3466, spki: '' };
  const v4 = { instanceId: 'inst-both', displayName: 'both', address: '192.168.7.7', port: 3466, spki: S.SPKI };
  const expected = [{ instanceId: 'inst-both', displayName: 'both', url: S.discovery.urlFor('192.168.7.7', 3466), spki: S.SPKI }];
  assert.deepEqual(S.discovery.nearbyFromRecords([v6, v4]), expected, 'IPv6 first: the IPv4 row is still the one candidate');
  assert.deepEqual(S.discovery.nearbyFromRecords([v4, v6]), expected, 'IPv4 first: the IPv6 row adds nothing');
  assert.deepEqual(S.discovery.nearbyFromRecords([v6]), [], 'IPv6-only is never a candidate');
  assert.deepEqual(S.discovery.nearbyFromRecords([{ ...v6, address: 'fd00::9' }]), [], 'a ULA-only instance is never a candidate either');
});

test('dns-sd -B/-L/-G parses to one candidate, with the exact argv the backend uses', async () => {
  const calls = [];
  const execFile = (cmd, args, options, cb) => {
    calls.push([cmd, ...args]);
    const out = {
      '-B': '15:04:05.200  Add        2  15 local.               _ctm-join._tcp.      Workshop\n',
      '-L': `15:04:05.300  Workshop._ctm-join._tcp.local. can be reached at box.local.:3466 (interface 15)\n id=inst-1 n=Workshop spki=${S.SPKI}\n`,
      '-G': '15:04:05.400  Add    40000003      15  box.local.     192.168.1.42         120\n',
    }[args[0]] || '';
    setImmediate(() => cb(null, out, ''));
    return S.fakeChild();
  };
  assert.deepEqual(await S.discovery.browse({ backend: 'dns-sd', execFile, timeoutMs: 500 }), [{ instanceId: 'inst-1', displayName: 'Workshop', url: S.discovery.urlFor('192.168.1.42', 3466), spki: S.SPKI }]);
  assert.deepEqual(calls, [['dns-sd', '-B', '_ctm-join._tcp', 'local'], ['dns-sd', '-L', 'Workshop', '_ctm-join._tcp', 'local'], ['dns-sd', '-G', 'v4', 'box.local.']]);
});

test('avahi-browse is one `-rpt` exec, and a spawn failure is [] with ONE report line', async () => {
  const calls = [];
  const okExec = (cmd, args, options, cb) => {
    calls.push([cmd, ...args]);
    setImmediate(() => cb(null, '=;eth0;IPv4;box;_ctm-join._tcp;local;h;10.1.2.3;3466;"id=i9"\n', ''));
    return S.fakeChild();
  };
  assert.deepEqual(await S.discovery.browse({ backend: 'avahi', execFile: okExec }), [{ instanceId: 'i9', displayName: 'box', url: S.discovery.urlFor('10.1.2.3', 3466), spki: '' }]);
  assert.deepEqual(calls, [['avahi-browse', '-rpt', '_ctm-join._tcp']]);

  const warns = [];
  assert.deepEqual(await S.discovery.browse({ backend: 'avahi', execFile: () => { throw new Error('spawn avahi-browse ENOENT'); }, logger: { warn: (...args) => warns.push(args.join(' ')) } }), []);
  assert.equal(warns.length, 1, 'exactly one REPORT line');
  assert.equal(warns[0].includes('browse failed'), true);
});

test('startAdvertising launches the exact argv per backend through the brokered launcher, and stop() kills once', () => {
  const avahi = []; const warns = [];
  const avahiChild = S.fakeChild();
  const avahiHandle = S.discovery.startAdvertising({
    instanceId: 'inst-1', displayName: 'My Box; rm -rf /', spki: S.SPKI.toUpperCase(), port: 3466, backend: 'avahi',
    logger: { warn: (...p) => warns.push(p.join(' ')) },
    execFile: (cmd, args, options, cb) => { avahi.push({ cmd, args, options, cb }); return avahiChild; },
  });
  // No stdio/detached/shell — each is in lib/process-launch.js's UNSUPPORTED_OPTIONS and would force the native fallback — and no timeout: the advertiser runs until stop().
  assert.deepEqual(avahi.map(({ cmd, args, options }) => ({ cmd, args, options })), [{ cmd: 'avahi-publish-service', args: ['My Box; rm -rf /', '_ctm-join._tcp', '3466', 'id=inst-1', 'n=My Box; rm -rf /', `spki=${S.SPKI}`], options: { env: process.env, cwd: process.cwd(), maxBuffer: 64 * 1024 } }]);
  S.discovery.startAdvertising({ instanceId: 'inst-3', spki: S.SPKI, port: 3468, backend: 'avahi', logger: { warn: (...p) => warns.push(p.join(' ')) }, execFile: (cmd, args, options, cb) => { cb(new Error('command not found')); return S.fakeChild(); } });
  assert.equal(avahiHandle.pid, 4321, 'the pid comes from the handle');
  avahiHandle.stop();
  avahiHandle.stop();
  assert.equal(avahiChild.state.kills, 1, 'stop() is idempotent');
  avahi[0].cb(new Error('avahi-publish-service: command not found')); // the exit stop() itself asked for: silent
  assert.deepEqual(warns, ['[pool-discovery] advertise exited early: command not found'], 'silent after stop(); ONE report for a daemon that exits on its own');
  const dnsSd = [];
  S.discovery.startAdvertising({ instanceId: 'inst-2', displayName: 'Workshop', spki: S.SPKI, port: 3467, backend: 'dns-sd', execFile: (cmd, args, options, cb) => { dnsSd.push({ cmd, args, cb }); return S.fakeChild(); } }).stop();
  assert.deepEqual(dnsSd[0].args, ['-R', 'Workshop', '_ctm-join._tcp', 'local', '3467', 'id=inst-2', 'n=Workshop', `spki=${S.SPKI}`]);
  // An incomplete identity, or backend 'none', is a NO-OP handle: no process at all.
  let launched = 0;
  const spy = () => { launched += 1; return S.fakeChild(); };
  for (const input of [{ instanceId: 'i', spki: '', port: 3466 }, { instanceId: 'i', spki: S.SPKI, port: 0 }, { instanceId: '', spki: S.SPKI, port: 3466 }]) {
    assert.equal(S.discovery.startAdvertising({ ...input, backend: 'avahi', execFile: spy }).pid, null);
  }
  assert.equal(S.discovery.startAdvertising({ instanceId: 'i', spki: S.SPKI, port: 3466, backend: 'none', execFile: spy }).pid, null);
  assert.equal(launched, 0, 'a no-op handle never launches');
  const long = S.discovery.sanitizeName(`  é${'x'.repeat(80)}\t  `); // printable ASCII, ≤63 bytes, never a shell word
  assert.ok(Buffer.byteLength(long, 'utf8') <= 63, `bounded (${Buffer.byteLength(long, 'utf8')})`);
  assert.equal(/^[\x20-\x7e]+$/.test(long), true);
});

test('CTM_POOL_MDNS=0 means discovery "off" and NO launch at all', async () => {
  const before = process.env.CTM_POOL_MDNS;
  try {
    process.env.CTM_POOL_MDNS = '0';
    assert.equal(S.discovery.mdnsEnabled(), false);
    assert.equal(S.discovery.discoveryState({ platform: 'linux', which: () => '/usr/bin/avahi-browse' }), 'off');
    let launched = 0;
    assert.equal(S.discovery.startAdvertising({ instanceId: 'i', displayName: 'B', spki: S.SPKI, port: 3466, backend: 'avahi', execFile: () => { launched += 1; } }).pid, null);
    assert.deepEqual(await S.discovery.browse({ backend: 'avahi', execFile: () => { launched += 1; } }), []);
    assert.equal(launched, 0, 'the flag is read before any launch');
  } finally {
    if (before === undefined) delete process.env.CTM_POOL_MDNS; else process.env.CTM_POOL_MDNS = before;
  }
  // Flag on but no daemon is "unavailable", never "off" — two different answers for the UI.
  assert.equal(S.discovery.discoveryState({ platform: 'linux', which: () => '' }), 'unavailable');
});

test('sweepCandidates covers one private /24, excluding self and .0/.255', () => {
  const urls = S.discovery.sweepCandidates({ ownAddresses: [{ address: '192.168.1.50' }], ports: [3466] });
  assert.equal(urls.length, 253, '254 hosts minus the hub\'s own');
  assert.equal(urls[0], S.discovery.urlFor('192.168.1.1', 3466));
  assert.equal(urls[urls.length - 1], S.discovery.urlFor('192.168.1.254', 3466));
  assert.equal(urls.includes(S.discovery.urlFor('192.168.1.50', 3466)), false, 'the hub\'s own address is not a candidate');
  assert.equal(urls.some((url) => /\.(0|255):/.test(url)), false, 'network and broadcast are not candidates');
  assert.equal(S.discovery.sweepCandidates({ ownAddresses: [{ address: '192.168.1.50' }], ports: [3466, 3467] }).length, 506, 'one pass per port');
  assert.deepEqual(S.discovery.sweepCandidates({ ownAddresses: [{ address: '203.0.113.9' }], ports: [3466] }), [], 'a public address is never swept');
  assert.deepEqual(S.discovery.sweepCandidates({ ownAddresses: [], ports: [3466] }), []);
  // The port seam: CTM_POOL_SWEEP_PORTS overrides; the default is primary + LAN_PORT_OFFSET.
  const before = process.env.CTM_POOL_SWEEP_PORTS;
  try {
    delete process.env.CTM_POOL_SWEEP_PORTS;
    assert.deepEqual(S.discovery.sweepPorts(), [S.discovery.defaultLanPort()]);
    assert.equal(S.discovery.defaultLanPort(), 3456 + require('../../../lib/lan-direct-flag').LAN_PORT_OFFSET);
    process.env.CTM_POOL_SWEEP_PORTS = '3467, 3468 ,not-a-port,99999';
    assert.deepEqual(S.discovery.sweepPorts(), [3467, 3468]);
  } finally {
    if (before === undefined) delete process.env.CTM_POOL_SWEEP_PORTS; else process.env.CTM_POOL_SWEEP_PORTS = before;
  }
});

test('GET /api/machines/nearby answers the browse list plus the discovery/backend state', async () => {
  const dirPairing = require('../../../lib/api/machine-directory-pairing');
  dirPairing._resetForTests();
  try {
    const sent = [];
    const record = { instanceId: 'i1', displayName: 'Box', url: S.discovery.urlFor('192.168.1.42', 3466), spki: S.SPKI };
    dirPairing.configure({
      sendJsonResponse: (res, status, payload) => sent.push({ status, payload }),
      discovery: { mdnsEnabled: () => true, browse: async () => [record], discoveryState: () => 'on', detectBackend: () => 'avahi' },
    });
    await dirPairing.handleMachinesNearby({}, {});
    assert.deepEqual(sent, [{ status: 200, payload: { ok: true, nearby: [record], discovery: 'on', backend: 'avahi' } }]);
  } finally {
    dirPairing._resetForTests();
  }
});

test('a join code with NO typed address and nothing nearby is refused 404 machine_join_none_nearby', async () => {
  const dirPairing = require('../../../lib/api/machine-directory-pairing');
  dirPairing._resetForTests();
  try {
    const sent = [];
    let browsed = 0;
    let swept = 0;
    dirPairing.configure({
      readJsonRequestBody: async () => ({ joinCode: S.formatJoinCode('BBBBBBBB', 'CCCC') }),
      sendJsonResponse: (res, status, payload) => sent.push({ status, payload }),
      discovery: { mdnsEnabled: () => true, browse: async () => { browsed += 1; return []; }, sweepCandidates: () => { swept += 1; return []; } },
    });
    await dirPairing.handleMachinesPair({}, {});
    assert.equal(browsed, 1, 'the code with no url browses first');
    assert.equal(swept, 1, 'and falls through to the sweep');
    assert.deepEqual(sent, [{ status: 404, payload: { ok: false, error: 'machine_join_none_nearby' } }]);

    // A typed url is NOT discovery's business: neither browse nor sweep is consulted (unchanged).
    sent.length = 0;
    dirPairing.configure({
      readJsonRequestBody: async () => ({ code: 'BBBB-BBBB', url: 'http://127.0.0.1:7777' }),
      fetchImpl: async () => ({ ok: false, status: 0, json: async () => ({}) }),
      discovery: { mdnsEnabled: () => true, browse: async () => { throw new Error('browse must not run for a typed url'); }, sweepCandidates: () => { throw new Error('sweep must not run'); } },
    });
    await dirPairing.handleMachinesPair({}, {});
    assert.equal(sent.length, 1);
    assert.notEqual(sent[0].payload.error, 'machine_join_none_nearby');
  } finally {
    dirPairing._resetForTests();
  }
});

// =============================================================================================
// Hub-side LAN pin:
// when the hub OFFERS and the box JOINS, the hub must store the box's PROVEN LAN leaf pin, so its
// later private-LAN https dials are pinned instead of refused `machine_tls_pin_missing`.
//
// The block shares this file's runner and assertions; its TLS leaf is a real self-signed one minted by
// lib/lan-listener.js (the lib owns the bind, the leaf and the port — no `.listen(` appears here), and
// the module's `isLanHost` TEST SEAM (the lib/peer-transport.js precedent, exactly as
// tests/pair-dial.test.js does it) makes loopback stand in for a private IPv4. Every byte stays on
// this host.
//
//   - the join stores `lanTls {fingerprint, spki, urls:[boxUrl]}`, but ONLY when the hub's own
//     handshake PROVES a leaf equal to the pin the box DECLARED in its self entry of the
//     code-authenticated join body (no trust-on-first-use): a mismatch, or no
//     declaration at all, writes NOTHING and the join still answers 201.
//   - the stored pin is ENFORCED — a different leaf at that origin is refused
//     `machine_tls_pin_mismatch` by lib/peer-transport.js.
//   - an existing unpinned row keeps working and is UPGRADED with a pin by its next pairing.
//   - a FAILED proof writes nothing and leaves the row unpinned and usable.
//   - an off-LAN / plain-http url stores NO pin (the same rule `_lanHttpsDial` applies).
// =============================================================================================

S.describe('hub-side LAN pin', () => {
  const ip = (...octets) => octets.join('.');
  const LOOPBACK = ip(127, 0, 0, 1);
  const LAN_TEN = ip(10, 4, 0, 5);
  const WILDCARD_MASK = ip(255, 255, 255, 0);

  const BOX_ID = 'box-1';
  const CODE = 'WDJB-MJHT';
  const TOKEN = 'ctmpool1_test.token';
  const WRONG_PIN = '0'.repeat(64);

  // The TEST SEAM: the fixture listeners answer on loopback, so the module is told loopback IS the
  // private-LAN address under test. Production passes no predicate at all.
  const LAN_SEAM = (hostname) => hostname === LOOPBACK;

  let dataDir = '';
  const running = [];

  // The OTHER `applyPoolJoin` caller: the adopter dials the target with the env peer token. It
  // is reached the same way the join receiver is — the real handler with injected fakes — so both join
  // receivers are proven to run the ONE proof in lib/machine-pin-upgrade.js.
  const poolApi = require('../../../lib/api/machine-pool');

  S.before(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pin-upgrade-'));
    fs.chmodSync(dataDir, 0o700);
  });

  S.after(async () => {
    S.hubJoinApi.configure({});
    poolApi.configure({});
    for (const entry of running) {
      try { await entry.handle.stop(); } catch { /* expected: a listener that was already stopped */ }
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  /** One non-internal private address for the LAN listener to mint its leaf for (`bindHost` is loopback). */
  function interfacesWith(address) {
    return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
  }

  /** A REAL TLS listener (lib/lan-listener.js) with its own self-signed leaf — the BOX under test. */
  async function startBoxListener() {
    const entry = { handle: null };
    running.push(entry);
    entry.handle = await S.lanListener.startLanListeners({
      dataDir,
      primaryPort: 0,
      port: 0,
      bindHost: LOOPBACK,
      networkInterfaces: interfacesWith(LAN_TEN),
      handler: (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, instanceId: BOX_ID, displayName: 'Box One' }));
      },
      hasPool: () => true,
      logger: { info() {}, warn() {} },
    });
    const row = entry.handle.listeners[0];
    assert.ok(row && row.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
    return { port: row.port, fingerprint: row.fingerprint, spki: row.spki, origin: `https://${LOOPBACK}:${row.port}` };
  }

  /** A fake machine registry: `replaceRosterMachines` writes the rows, `upsertMachineRow` merges a pin. */
  function fakeDb(rows) {
    const find = (id) => rows.find((row) => row.instanceId === id);
    return {
      listMachineRows: () => rows,
      async replaceRosterMachines({ members = [], selfInstanceId = '' } = {}) {
        for (const member of members) {
          const instanceId = String(member.instanceId || '');
          if (!instanceId || instanceId === selfInstanceId) continue;
          const urls = (member.urls || []).map((url) => String(url || '')).filter(Boolean);
          if (!urls.length) continue;
          const existing = find(instanceId);
          if (existing) { existing.urls = urls; existing.url = urls[0]; continue; }
          rows.push({ instanceId, url: urls[0], urls, displayName: String(member.displayName || ''), enabled: 1 });
        }
        return rows.length;
      },
      async upsertMachineRow(row) {
        const existing = find(row.instanceId);
        if (existing) { Object.assign(existing, row); return 1; }
        rows.push({ ...row });
        return 1;
      },
    };
  }

  /** Configure the REAL join receiver (lib/api/machine-pairing.js) with the seams it reads. */
  function configureJoin({ body, rows, pool = null } = {}) {
    const sent = [];
    S.hubJoinApi.configure({
      db: fakeDb(rows),
      pool: pool || {
        hasPool: () => false,
        members: () => [],
        adopt: async () => {},
      },
      pairing: {
        redeem: async () => ({ ok: true, offer: { id: 'offer-1' } }),
        burnAll: async () => 0,
      },
      machineSelf: { current: () => ({ displayName: 'Hub One' }) },
      registry: { noteRegistryChanged() {} },
      selfUrls: () => [`https://${LAN_TEN}:3456`],
      readJsonRequestBody: async () => body,
      sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
      rateLimit: () => ({ ok: true }),
      remoteIp: () => LOOPBACK,
      logError: () => {},
      ready: () => Promise.resolve(),
      isLanHost: LAN_SEAM,
    });
    return { sent };
  }

  /** A bounded join body naming the box as the source (`primary.instanceId` = the joining box's id). */
  function joinBody({ boxUrls, instanceId = BOX_ID, boxLanTls = null } = {}) {
    return {
      code: CODE,
      token: TOKEN,
      version: 7,
      populationProtocol: 1,
      primary: { instanceId },
      members: [{ instanceId, urls: boxUrls, displayName: 'Box One', ...(boxLanTls ? { lanTls: boxLanTls } : {}) }],
    };
  }

  /** The declaration a box publishes for its own listener — the value the hub must PROVE. */
  function declarationFor(box) {
    return { fingerprint: box.fingerprint, spki: box.spki, urls: [box.origin] };
  }

  // -------------------------------------------------------------------------------------------
  // (4a) — hub-offers/box-joins stores the PROVEN lanTls pin on the box's row
  // -------------------------------------------------------------------------------------------

  test('the join receiver stores lanTls {fingerprint, spki, urls:[boxUrl]} proven by its OWN handshake', async () => {
    const box = await startBoxListener();
    const rows = [];
    const h = configureJoin({ body: joinBody({ boxUrls: [box.origin], boxLanTls: declarationFor(box) }), rows });

    await S.hubJoinApi.handleJoin({ headers: {} }, {});

    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].status, 201, JSON.stringify(h.sent[0].payload));
    const row = rows.find((entry) => entry.instanceId === BOX_ID);
    assert.ok(row, 'the join wrote the box\'s row');
    assert.ok(row.lanTls, 'the hub stored a LAN pin for the box it just joined');
    assert.equal(row.lanTls.fingerprint, box.fingerprint, 'the pin is the PROVEN leaf\'s fingerprint');
    assert.equal(row.lanTls.spki, box.spki, 'the pin carries the PROVEN leaf\'s SPKI hash');
    assert.deepEqual(row.lanTls.urls, [box.origin], 'the pin names exactly the proven origin');
    // …and the stored pin is exactly what `pinFor` accepts for that origin.
    assert.equal(S.peerTransport.pinFor(box.origin, row), box.fingerprint);
  });

  test('a box that DECLARES a different pin than the leaf it serves is never pinned (no TOFU)', async () => {
    const box = await startBoxListener();
    const rows = [];
    // The code-holder declared a pin that its real leaf does NOT match — an ARP-spoofed address would
    // look exactly like this. The hub must write NOTHING and keep the row usable.
    const h = configureJoin({ body: joinBody({ boxUrls: [box.origin], boxLanTls: { fingerprint: WRONG_PIN, urls: [box.origin] } }), rows });

    await S.hubJoinApi.handleJoin({ headers: {} }, {});

    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].status, 201, 'a mismatch never fails the join');
    const row = rows.find((entry) => entry.instanceId === BOX_ID);
    assert.ok(row, 'the row is still written and usable');
    assert.equal(row.lanTls, undefined, 'a leaf that does not match the declaration is never pinned');
    assert.equal(row.url, box.origin, 'the row keeps its dial address');
  });

  test('a box that declares NO pin gets no pin (machine_lan_pin_undeclared, no fallback)', async () => {
    const box = await startBoxListener();
    const rows = [];
    // No `lanTls` on the box's self entry (an older box, or one with no LAN https).
    const h = configureJoin({ body: joinBody({ boxUrls: [box.origin] }), rows });

    await S.hubJoinApi.handleJoin({ headers: {} }, {});

    assert.equal(h.sent[0].status, 201, 'the join still succeeds');
    const row = rows.find((entry) => entry.instanceId === BOX_ID);
    assert.equal(row.lanTls, undefined, 'an undeclared pin is never trust-on-first-use pinned');
    assert.equal(S.peerTransport.pinFor(box.origin, row), '', 'nothing is pinned for that origin');
  });

  // -------------------------------------------------------------------------------------------
  // (4b) — the stored pin is ENFORCED: a different leaf is refused
  // -------------------------------------------------------------------------------------------

  test('a dial to the proven origin with a DIFFERENT leaf is refused machine_tls_pin_mismatch', async () => {
    const box = await startBoxListener();
    const rows = [];
    configureJoin({ body: joinBody({ boxUrls: [box.origin], boxLanTls: declarationFor(box) }), rows });
    await S.hubJoinApi.handleJoin({ headers: {} }, {});
    const pinnedRow = rows.find((entry) => entry.instanceId === BOX_ID);

    // The pin the hub stored lets the transport complete the handshake against the real leaf…
    const ok = await S.peerTransport.peerFetch(`${box.origin}/api/machine-pairing/identity`, { method: 'GET' }, {
      row: pinnedRow, isLanHost: LAN_SEAM,
    });
    assert.equal(ok.status, 200, 'the proven pin dials the box');

    // …while a pin for a DIFFERENT leaf at the same origin is refused during the handshake.
    const wrongRow = { ...pinnedRow, lanTls: { fingerprint: WRONG_PIN, urls: [box.origin] } };
    await assert.rejects(
      () => S.peerTransport.peerFetch(`${box.origin}/api/machine-pairing/identity`, { method: 'GET' }, { row: wrongRow, isLanHost: LAN_SEAM }),
      (error) => error && error.code === S.peerTransport.PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH,
    );
  });

  // -------------------------------------------------------------------------------------------
  // (4c) — an existing unpinned row keeps working, then is upgraded by its next successful pairing
  // -------------------------------------------------------------------------------------------

  test('an existing unpinned row keeps working and is upgraded with a pin by the next pairing', async () => {
    const box = await startBoxListener();
    // The row a pre-fix join left behind: a real row with NO lanTls (the upgrade-never-cut-off case).
    const rows = [{ instanceId: BOX_ID, url: box.origin, urls: [box.origin], displayName: 'Box One', enabled: 1 }];
    const h = configureJoin({ body: joinBody({ boxUrls: [box.origin], boxLanTls: declarationFor(box) }), rows });

    await S.hubJoinApi.handleJoin({ headers: {} }, {});

    assert.equal(h.sent[0].status, 201, 'the join still answers 201 — the row is never cut off');
    const row = rows.find((entry) => entry.instanceId === BOX_ID);
    assert.equal(row.lanTls.fingerprint, box.fingerprint, 'the next successful pairing filled the pin in');
    assert.equal(row.lanTls.spki, box.spki);
  });

  test('an ALREADY pinned row is never replaced by the join proof', async () => {
    const box = await startBoxListener();
    const pinned = { fingerprint: WRONG_PIN, urls: [box.origin] };
    const rows = [{ instanceId: BOX_ID, url: box.origin, urls: [box.origin], displayName: 'Box One', enabled: 1, lanTls: pinned }];
    configureJoin({ body: joinBody({ boxUrls: [box.origin] }), rows });

    await S.hubJoinApi.handleJoin({ headers: {} }, {});

    const row = rows.find((entry) => entry.instanceId === BOX_ID);
    assert.deepEqual(row.lanTls, pinned, 'a row that already holds a pin is left exactly as it is');
  });

  // -------------------------------------------------------------------------------------------
  // (4d) — a FAILED proof writes nothing and leaves the row unpinned and usable
  // -------------------------------------------------------------------------------------------

  test('a failed proof during the upgrade leaves the row unpinned and usable', async () => {
    // A dead port on the same private-LAN (loopback-seam) host: the proof dial is refused.
    const deadPort = 1;
    const deadOrigin = `https://${LOOPBACK}:${deadPort}`;
    const rows = [{ instanceId: BOX_ID, url: deadOrigin, urls: [deadOrigin], displayName: 'Box One', enabled: 1 }];
    const h = configureJoin({
      body: joinBody({ boxUrls: [deadOrigin], boxLanTls: { fingerprint: WRONG_PIN, urls: [deadOrigin] } }),
      rows,
    });

    await S.hubJoinApi.handleJoin({ headers: {} }, {});

    assert.equal(h.sent[0].status, 201, 'a failed proof never fails the join');
    const row = rows.find((entry) => entry.instanceId === BOX_ID);
    assert.equal(row.lanTls, undefined, 'no pin is written when the leaf could not be proven');
    assert.equal(row.url, deadOrigin, 'the row itself is untouched and stays usable');
  });

  test('proveAndPinLanTls writes nothing and reports a reason when the proof fails', async () => {
    const rows = [{ instanceId: BOX_ID, url: `https://${LOOPBACK}:1`, urls: [`https://${LOOPBACK}:1`], enabled: 1 }];
    const result = await S.pinUpgrade.proveAndPinLanTls({
      instanceId: BOX_ID,
      declared: { fingerprint: WRONG_PIN, urls: [`https://${LOOPBACK}:1`] },
      urls: [], db: fakeDb(rows), isLanHost: LAN_SEAM, timeoutMs: 500,
    });
    assert.equal(result.pinned, false);
    assert.equal(result.code, 'machine_unreachable');
    assert.equal(rows[0].lanTls, undefined, 'nothing is written on a failed proof');
  });

  // -------------------------------------------------------------------------------------------
  // An off-LAN or plain-http url stores NO pin (the same rule `_lanHttpsDial` applies)
  // -------------------------------------------------------------------------------------------

  test('a plain-http or off-LAN url stores no pin', async () => {
    const httpRows = [{ instanceId: BOX_ID, url: `http://${LAN_TEN}:3456`, urls: [`http://${LAN_TEN}:3456`], enabled: 1 }];
    const http = await S.pinUpgrade.proveAndPinLanTls({
      instanceId: BOX_ID, declared: { fingerprint: WRONG_PIN, urls: [`http://${LAN_TEN}:3456`] },
      db: fakeDb(httpRows), isLanHost: LAN_SEAM,
    });
    assert.equal(http.pinned, false);
    assert.equal(http.code, 'machine_lan_pin_not_lan');
    assert.equal(httpRows[0].lanTls, undefined);

    const publicRows = [{ instanceId: BOX_ID, url: 'https://box.example.test', urls: ['https://box.example.test'], enabled: 1 }];
    const off = await S.pinUpgrade.proveAndPinLanTls({
      instanceId: BOX_ID, declared: { fingerprint: WRONG_PIN, urls: ['https://box.example.test'] },
      db: fakeDb(publicRows), isLanHost: LAN_SEAM,
    });
    assert.equal(off.pinned, false);
    assert.equal(off.code, 'machine_lan_pin_not_lan');
    assert.equal(publicRows[0].lanTls, undefined);
  });

  test('a declaration with no spki still binds by fingerprint, and an undeclared block is refused', async () => {
    const box = await startBoxListener();
    // Fingerprint-only declaration (an older box): the SPKI-first rule falls back to the fingerprint.
    const rows = [{ instanceId: BOX_ID, url: box.origin, urls: [box.origin], enabled: 1 }];
    const pinned = await S.pinUpgrade.proveAndPinLanTls({
      instanceId: BOX_ID, declared: { fingerprint: box.fingerprint, urls: [box.origin] },
      db: fakeDb(rows), isLanHost: LAN_SEAM, timeoutMs: 2000,
    });
    assert.equal(pinned.pinned, true, 'the fingerprint branch proves the same leaf');
    assert.equal(rows[0].lanTls.fingerprint, box.fingerprint);

    // No declaration → no pin, by name (there is no trust-on-first-use fallback).
    const rows2 = [{ instanceId: BOX_ID, url: box.origin, urls: [box.origin], enabled: 1 }];
    const undeclared = await S.pinUpgrade.proveAndPinLanTls({
      instanceId: BOX_ID, declared: null, db: fakeDb(rows2), isLanHost: LAN_SEAM, timeoutMs: 2000,
    });
    assert.equal(undeclared.pinned, false);
    assert.equal(undeclared.code, 'machine_lan_pin_undeclared');
    assert.equal(rows2[0].lanTls, undefined);

    // …and a declared block with a blank fingerprint is the same "undeclared" answer.
    assert.equal(S.pinUpgrade.declaredPin({ fingerprint: '   ', urls: [box.origin] }), null);
    assert.deepEqual(S.pinUpgrade.declaredPin({ fingerprint: box.fingerprint.toUpperCase(), spki: box.spki, urls: [`${box.origin}/`] }), {
      fingerprint: box.fingerprint, spki: box.spki, urls: [box.origin],
    });
  });

  test('firstLanDial picks the first private-LAN https url and skips every other', () => {
    assert.equal(S.pinUpgrade.firstLanDial([], LAN_SEAM), '');
    assert.equal(S.pinUpgrade.firstLanDial([`http://${LAN_TEN}:1`, `https://${LOOPBACK}:2`], LAN_SEAM), `https://${LOOPBACK}:2`);
    assert.equal(S.pinUpgrade.firstLanDial(['https://box.example.test'], LAN_SEAM), '');
    assert.equal(S.pinUpgrade.firstLanDial([`https://${LOOPBACK}:2/`], LAN_SEAM), `https://${LOOPBACK}:2`, 'a trailing slash is stripped');
  });

  test('proveLanLeaf reads a real leaf and reports a typed failure for a dead address', async () => {
    const box = await startBoxListener();
    const proof = await S.pinUpgrade.proveLanLeaf(box.origin, { timeoutMs: 2000 });
    assert.deepEqual(proof, { ok: true, fingerprint: box.fingerprint, spki: box.spki });
    const dead = await S.pinUpgrade.proveLanLeaf(`https://${LOOPBACK}:1`, { timeoutMs: 500 });
    assert.equal(dead.ok, false);
    assert.equal(dead.code, 'machine_unreachable');
    const bad = await S.pinUpgrade.proveLanLeaf('not a url');
    assert.equal(bad.ok, false);
  });

  // -------------------------------------------------------------------------------------------
  // adopt-invite — the SAME proof on the OTHER `applyPoolJoin` caller. The adopter
  // dials the TARGET with the env peer token, so the target is the node that proves the adopter's
  // LAN leaf. The 200 answers FIRST (the adopter waits ~10 s, ADOPT_TIMEOUT_MS), then the proof
  // runs; a slow or failed proof never turns the adoption into a failure.
  // -------------------------------------------------------------------------------------------

  const ADOPTER_ID = 'adopter-1';
  const THIRD_ID = 'third-party-1';

  /** The env-token-authenticated principal `handleAdoptInvite` admits. */
  function envPeerRequest() {
    return { headers: {}, ctmAuth: { authenticated: true, source: 'sync-peer-token' } };
  }

  /** The pool api module, configured with the same fakes the join receiver's own configure reads. */
  function configurePool({ body, db, pool = null, onSend = null } = {}) {
    const sent = [];
    poolApi.configure({
      db,
      pool: pool || { hasPool: () => false, members: () => [], adopt: async () => {} },
      machineSelf: { current: () => ({ displayName: 'Target One' }) },
      registry: { noteRegistryChanged() {} },
      readJsonRequestBody: async () => body,
      sendJsonResponse: (res, status, payload) => {
        sent.push({ status, payload });
        if (typeof onSend === 'function') onSend(status, payload);
      },
      ready: () => Promise.resolve(),
      isLanHost: LAN_SEAM,
    });
    return { sent };
  }

  /** The adopt-invite body: the adopter's OWN entry first, its `primary.instanceId` naming the source. */
  function adoptBody({ members, primaryId = ADOPTER_ID } = {}) {
    return { token: TOKEN, version: 11, members, primary: { instanceId: primaryId } };
  }

  /** One roster entry for the adopter: its LAN url and (unless null) its declared `lanTls` pin. */
  function adopterEntry(box, { lanTls } = {}) {
    return {
      instanceId: ADOPTER_ID,
      urls: [box.origin],
      displayName: 'Adopter One',
      ...(lanTls === null ? {} : { lanTls: lanTls || declarationFor(box) }),
    };
  }

  /**
   * `fakeDb` with a proof-attempt counter. A negative case ("no pin") must distinguish a proof that
   * RAN and refused from a handler that never proved at all — the proof's first act is a row read.
   */
  function dbWithProofCount(rows) {
    const base = fakeDb(rows);
    const state = { reads: 0 };
    return {
      db: { ...base, listMachineRows: () => { state.reads += 1; return base.listMachineRows(); } },
      state,
    };
  }

  test('adopt-invite stores the adopter\'s PROVEN lanTls from its own declaration', async () => {
    const box = await startBoxListener(); // stands in for the adopter's LAN listener
    const rows = [];
    const h = configurePool({
      body: adoptBody({
        members: [adopterEntry(box), { instanceId: THIRD_ID, urls: [`https://${LAN_TEN}:3999`], displayName: 'Third' }],
      }),
      db: fakeDb(rows),
    });

    await poolApi.handleAdoptInvite(envPeerRequest(), {});

    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].status, 200, JSON.stringify(h.sent[0].payload));
    assert.equal(h.sent[0].payload.ok, true);
    assert.equal(h.sent[0].payload.adopted, true);
    const row = rows.find((entry) => entry.instanceId === ADOPTER_ID);
    assert.ok(row, 'the adoption wrote the adopter\'s row');
    assert.ok(row.lanTls, 'the target pinned the adopter\'s row');
    assert.equal(row.lanTls.fingerprint, box.fingerprint, 'the pin is the PROVEN leaf\'s fingerprint');
    assert.equal(row.lanTls.spki, box.spki, 'the pin carries the PROVEN leaf\'s SPKI hash');
    assert.deepEqual(row.lanTls.urls, [box.origin], 'the pin names exactly the proven origin');
    assert.equal(S.peerTransport.pinFor(box.origin, row), box.fingerprint, 'the target\'s later dial is pinned');
    // Only the adopter is pinned: a third-party member in the same body is never pinned from it.
    const thirdRow = rows.find((entry) => entry.instanceId === THIRD_ID);
    assert.ok(thirdRow, 'the third-party member row is written');
    assert.equal(thirdRow.lanTls, undefined, 'a third-party member is never pinned from the adopter\'s body');
  });

  test('a declaration that does not match the proven leaf is never pinned, and 200 still lands', async () => {
    const box = await startBoxListener();
    const rows = [];
    const { db, state } = dbWithProofCount(rows);
    const h = configurePool({
      body: adoptBody({ members: [adopterEntry(box, { lanTls: { fingerprint: WRONG_PIN, urls: [box.origin] } })] }),
      db,
    });
    state.reads = 0;

    await poolApi.handleAdoptInvite(envPeerRequest(), {});

    assert.equal(h.sent[0].status, 200, 'a mismatch never fails the adoption');
    assert.equal(h.sent[0].payload.adopted, true);
    assert.ok(state.reads >= 1, 'the proof ran (the refusal to pin is the proof\'s, not an absent step)');
    const row = rows.find((entry) => entry.instanceId === ADOPTER_ID);
    assert.ok(row, 'the row is still written and usable');
    assert.equal(row.lanTls, undefined, 'a leaf that does not match the declaration is never pinned');
    assert.equal(row.url, box.origin, 'the row keeps its dial address');
  });

  test('an adopter that declares NO pin gets no pin (no trust-on-first-use)', async () => {
    const box = await startBoxListener();
    const rows = [];
    const { db, state } = dbWithProofCount(rows);
    const h = configurePool({ body: adoptBody({ members: [adopterEntry(box, { lanTls: null })] }), db });
    state.reads = 0;

    await poolApi.handleAdoptInvite(envPeerRequest(), {});

    assert.equal(h.sent[0].status, 200, 'the adoption still succeeds');
    assert.ok(state.reads >= 1, 'the proof ran and found no declaration to pin');
    const row = rows.find((entry) => entry.instanceId === ADOPTER_ID);
    assert.equal(row.lanTls, undefined, 'an undeclared pin is never trust-on-first-use pinned');
    assert.equal(S.peerTransport.pinFor(box.origin, row), '', 'nothing is pinned for that origin');
  });

  test('a row that already holds a pin is left exactly as it is', async () => {
    const box = await startBoxListener();
    const pinned = { fingerprint: WRONG_PIN, urls: [box.origin] };
    const rows = [{ instanceId: ADOPTER_ID, url: box.origin, urls: [box.origin], displayName: 'Adopter One', enabled: 1, lanTls: pinned }];
    const { db, state } = dbWithProofCount(rows);
    const h = configurePool({ body: adoptBody({ members: [adopterEntry(box)] }), db });
    state.reads = 0;

    await poolApi.handleAdoptInvite(envPeerRequest(), {});

    assert.equal(h.sent[0].status, 200);
    assert.ok(state.reads >= 1, 'the proof ran and left the existing pin alone');
    assert.deepEqual(rows.find((entry) => entry.instanceId === ADOPTER_ID).lanTls, pinned, 'an existing pin is never replaced');
  });

  test('a failed proof writes no pin, the 200 still lands, and it lands BEFORE the proof', async () => {
    // A closed port on the private-LAN (loopback-seam) host: the proof dial is refused.
    const deadOrigin = `https://${LOOPBACK}:1`;
    const events = [];
    const rows = [{ instanceId: ADOPTER_ID, url: deadOrigin, urls: [deadOrigin], displayName: 'Adopter One', enabled: 1 }];
    // The proof's first act is a row read (lib/machine-pin-upgrade.js `_rowFor`); recording it lets
    // this case prove the answer was written BEFORE the proof ran, not merely that both happened.
    const db = {
      listMachineRows: () => { events.push('proof:rows'); return rows; },
      async replaceRosterMachines({ members = [], selfInstanceId = '' } = {}) {
        events.push('apply:rows');
        for (const member of members) {
          const instanceId = String(member.instanceId || '');
          if (!instanceId || instanceId === selfInstanceId) continue;
          const urls = (member.urls || []).map((url) => String(url || '')).filter(Boolean);
          if (!urls.length) continue;
          const existing = rows.find((row) => row.instanceId === instanceId);
          if (existing) { existing.urls = urls; existing.url = urls[0]; continue; }
          rows.push({ instanceId, url: urls[0], urls, displayName: String(member.displayName || ''), enabled: 1 });
        }
        return rows.length;
      },
      async upsertMachineRow(row) {
        events.push('proof:write');
        const existing = rows.find((entry) => entry.instanceId === row.instanceId);
        if (existing) { Object.assign(existing, row); return 1; }
        rows.push({ ...row });
        return 1;
      },
    };
    const h = configurePool({
      body: adoptBody({ members: [adopterEntry({ origin: deadOrigin }, { lanTls: { fingerprint: WRONG_PIN, urls: [deadOrigin] } })] }),
      db,
      onSend: (status) => events.push(`send:${status}`),
    });
    events.length = 0; // keep only what the handler did (drop any configure-time reads)

    await poolApi.handleAdoptInvite(envPeerRequest(), {});

    assert.equal(h.sent[0].status, 200, 'a failed proof never fails the adoption');
    assert.equal(h.sent[0].payload.adopted, true);
    assert.equal(rows[0].lanTls, undefined, 'no pin is written when the leaf could not be proven');
    assert.ok(events.includes('send:200'), `the 200 was written even though the proof failed: ${events.join(',')}`);
    assert.ok(
      events.indexOf('send:200') < events.indexOf('proof:rows'),
      `the 200 is written before the proof runs: ${events.join(',')}`,
    );
  });

  test('applyPoolJoin never writes a declared lanTls — the pin can only come from the proof', () => {
    // The adopt-invite and join rows start unpinned BECAUSE normalizeJoinMembers drops `lanTls`; if
    // it ever kept it, an unproven declaration would be written before any proof runs.
    const { normalizeJoinMembers } = require('../../../lib/pool-adopt');
    const entries = normalizeJoinMembers([
      { instanceId: 'hub-a', urls: [`https://${LAN_TEN}:4480`], lanTls: { fingerprint: 'a'.repeat(64), urls: [`https://${LAN_TEN}:4480`] } },
    ], 'box-b');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].lanTls, undefined, 'the join effect carries no declared pin');
  });
});