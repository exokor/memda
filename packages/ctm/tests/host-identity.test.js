'use strict';

// Pure coverage
// for lib/host-identity.js's isSameOwnerLineage: the transitive, undirected closure of the
// instance_lineage graph that lets ownership checks accept a session stamped with a PRIOR
// instance id that is provably the same host (the ids ping-pong on a flapping host fingerprint)
// while still rejecting a truly unrelated instance id. No database, no server — pure graph
// logic over plain row objects. DB-backed integration coverage (db.isSameOwnerLineage,
// db.restampOwnerLineage, getOrCreateInstanceIdentity mint behavior) lives in
// tests/local-remote-state-ownership.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  computeHostFingerprint, instanceIdPorts, isSameOwnerLineage, lineageCrossHost, ownerLineageComponent,
  readOsMachineIdHash,
} = require('../lib/host-identity');

function hashOf(raw) {
  return crypto.createHash('sha256').update(`ctm-machine-id:${raw}`).digest('hex').slice(0, 24);
}

test('isSameOwnerLineage: identical ids are trivially the same lineage (no graph needed)', () => {
  assert.equal(isSameOwnerLineage('ctm-a', 'ctm-a', []), true);
});

test('isSameOwnerLineage: a direct prior<->new edge is accepted in either direction', () => {
  const rows = [{ priorInstanceId: 'ctm-a', newInstanceId: 'ctm-b' }];
  assert.equal(isSameOwnerLineage('ctm-a', 'ctm-b', rows), true, 'prior accepted when current is the new id');
  assert.equal(isSameOwnerLineage('ctm-b', 'ctm-a', rows), true, 'new accepted when current is the prior id (ping-pong)');
});

test('isSameOwnerLineage: a multi-hop chain (the ping-pong shape) is accepted transitively', () => {
  // The ping-pong lineage: the id alternates between instances as each takes over.
  const rows = [
    { priorInstanceId: 'ctm-x-3456', newInstanceId: 'ctm-x-aaaa01' },
    { priorInstanceId: 'ctm-x-aaaa01', newInstanceId: 'ctm-x-3456' },
    { priorInstanceId: 'ctm-x-3456', newInstanceId: 'ctm-x-bbbb02' },
    { priorInstanceId: 'ctm-x-bbbb02', newInstanceId: 'ctm-x-3456' },
    { priorInstanceId: 'ctm-x-3456', newInstanceId: 'ctm-x-cccc03' },
  ];
  // A session stamped with ANY id in this connected component must be accepted as the
  // current instance, regardless of which specific hop it was stamped during.
  for (const staleId of ['ctm-x-aaaa01', 'ctm-x-bbbb02', 'ctm-x-cccc03']) {
    assert.equal(isSameOwnerLineage(staleId, 'ctm-x-3456', rows), true, `${staleId} must be accepted (same lineage component)`);
  }
});

test('isSameOwnerLineage: an unrelated instance id (never in any lineage row) is still rejected', () => {
  const rows = [
    { priorInstanceId: 'ctm-x-3456', newInstanceId: 'ctm-x-aaaa01' },
    { priorInstanceId: 'ctm-x-aaaa01', newInstanceId: 'ctm-x-3456' },
  ];
  assert.equal(isSameOwnerLineage('ctm-totally-different-host-9999', 'ctm-x-3456', rows), false);
});

test('isSameOwnerLineage: a DIFFERENT connected component (a second host\'s own flap history) is rejected', () => {
  const rows = [
    // Host X's flap history.
    { priorInstanceId: 'ctm-x-3456', newInstanceId: 'ctm-x-aaaa01' },
    // Host Y's flap history — structurally identical shape, but a disjoint component.
    { priorInstanceId: 'ctm-y-3456', newInstanceId: 'ctm-y-abc123' },
  ];
  assert.equal(isSameOwnerLineage('ctm-y-abc123', 'ctm-x-3456', rows), false, 'a different host\'s lineage component must not be accepted');
});

test('isSameOwnerLineage: empty lineage graph rejects any non-identical pair', () => {
  assert.equal(isSameOwnerLineage('ctm-a', 'ctm-b', []), false);
  assert.equal(isSameOwnerLineage('ctm-a', 'ctm-b', undefined), false);
});

test('isSameOwnerLineage: blank/missing ids are always rejected (never a wildcard match)', () => {
  assert.equal(isSameOwnerLineage('', 'ctm-a', []), false);
  assert.equal(isSameOwnerLineage('ctm-a', '', []), false);
  assert.equal(isSameOwnerLineage('', '', []), false);
});

test('isSameOwnerLineage: tolerates snake_case row shape (as read directly from sqlite)', () => {
  const rows = [{ prior_instance_id: 'ctm-a', new_instance_id: 'ctm-b' }];
  assert.equal(isSameOwnerLineage('ctm-a', 'ctm-b', rows), true);
});

// Port-move regression: the stored fingerprint hashes hostname:port:dbPath, so
// the cross-host verdict must re-ask at the port the prior instance id names.
test('instanceIdPorts: reads the trailing port of bare and suffixed default ids only', () => {
  assert.deepEqual(instanceIdPorts('ctm-wp2-port-host-4718'), ['4718']);
  assert.deepEqual(instanceIdPorts('ctm-wp2-port-host-4718-a1b2c3'), ['4718']);
  assert.deepEqual(instanceIdPorts('ctm-host-4718-123456'), ['4718'], 'an all-digit 6-char suffix is a suffix, not a port');
  assert.deepEqual(instanceIdPorts('ctm-host-no-port'), []);
  assert.deepEqual(instanceIdPorts(''), []);
});

test('lineageCrossHost: a same-host re-mint on a NEW port is not cross-host', () => {
  const at = (port) => ({ live: computeHostFingerprint({ hostname: 'h1', port, dbPath: '/d/ctm.db' }), compatible: [] });
  const prior = { instance_id: 'ctm-h1-4718', host_fingerprint: at('4718').live };
  assert.equal(lineageCrossHost(prior, at('4719')), 1, 'without the prior-port recompute the port move looks foreign');
  assert.equal(lineageCrossHost(prior, at('4719'), at), 0);
});

test('lineageCrossHost: a different machine stays cross-host at every candidate port', () => {
  const at = (port) => ({ live: computeHostFingerprint({ hostname: 'h2', port, dbPath: '/d/ctm.db' }), compatible: [] });
  const prior = {
    instance_id: 'ctm-h1-4718',
    host_fingerprint: computeHostFingerprint({ hostname: 'h1', port: '4718', dbPath: '/d/ctm.db' }),
  };
  assert.equal(lineageCrossHost(prior, at('4718'), at), 1);
});

test('lineageCrossHost: an empty stored fingerprint fails toward claimable; a throwing recompute falls through to 1', () => {
  assert.equal(lineageCrossHost({ instance_id: 'ctm-h1-4718', host_fingerprint: '' }, { live: 'x' }), 0);
  const prior = { instance_id: 'ctm-h1-4718', host_fingerprint: 'stale' };
  assert.equal(lineageCrossHost(prior, { live: 'x' }, () => { throw new Error('boom'); }), 1);
});

// ── The hashed OS machine id is the cross-host verdict's primary fact; the
// fingerprint verdict stays the fallback for rows/platforms that have no machine id. ──
const MACHINE_A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const MACHINE_B = 'bbbbbbbbbbbbbbbbbbbbbbbb';

test('AC-Ba: a known machine id on both sides decides alone — equal ⇒ 0 even when the fingerprints differ', () => {
  // The three churn shapes that made the fingerprint verdict lie: a hostname rename, a data-dir
  // move and a port move are all the SAME machine and must claim.
  const fingerprints = { live: computeHostFingerprint({ hostname: 'h1-renamed', port: '4719', dbPath: '/moved/ctm' }), compatible: [] };
  for (const prior of [
    { machine_id: MACHINE_A, instance_id: 'ctm-h1-4718', host_fingerprint: computeHostFingerprint({ hostname: 'h1', port: '4718', dbPath: '/d/ctm' }) },
    { machine_id: MACHINE_A, instance_id: 'ctm-h1-4718', host_fingerprint: 'stale-fingerprint-of-this-machine-days-ago' },
    { machine_id: MACHINE_A, instance_id: 'ctm-h1-4718', host_fingerprint: '' },
  ]) {
    assert.equal(
      lineageCrossHost(prior, fingerprints, () => ({ live: 'other-port', compatible: [] }), MACHINE_A),
      0,
      `same machine id ${prior.host_fingerprint === '' ? '(empty fingerprint)' : '(fingerprint churn)'} ⇒ same host`,
    );
  }
});

test('AC-Ba: a known, DIFFERENT machine id ⇒ 1 even when the fingerprints match exactly', () => {
  const fingerprints = { live: computeHostFingerprint({ hostname: 'h1', port: '4718', dbPath: '/d/ctm' }), compatible: [] };
  const prior = {
    machine_id: MACHINE_B,
    instance_id: 'ctm-h1-4718',
    host_fingerprint: fingerprints.live, // a copied DB can carry a matching fingerprint and still be another machine
  };
  assert.equal(lineageCrossHost(prior, fingerprints, () => ({ live: fingerprints.live, compatible: [] }), MACHINE_A), 1);
});

test('AC-Ba: either machine id unknown ⇒ exactly the fingerprint verdict (byte-identical to the 3-arg call)', () => {
  const fingerprints = { live: computeHostFingerprint({ hostname: 'h1', port: '4718', dbPath: '/d/ctm' }), compatible: [] };
  const atPort = (port) => ({ live: computeHostFingerprint({ hostname: 'h1', port, dbPath: '/d/ctm' }), compatible: [] });
  const cases = [
    { machine_id: '', instance_id: 'ctm-h1-4718', host_fingerprint: fingerprints.live },          // prior written before the column existed
    { machine_id: '', instance_id: 'ctm-h1-4717', host_fingerprint: atPort('4717').live },        // legacy prior + a port move
    { machine_id: '', instance_id: 'ctm-h1-4718', host_fingerprint: 'some-other-machine' },
    { machine_id: '', instance_id: 'ctm-h1-4718', host_fingerprint: '' },
    { machine_id: MACHINE_A, instance_id: 'ctm-h1-4718', host_fingerprint: 'some-other-machine' }, // live unknown this boot
  ];
  for (const prior of cases) {
    assert.equal(
      lineageCrossHost(prior, fingerprints, atPort, ''),
      lineageCrossHost(prior, fingerprints, atPort),
      `prior machine_id=${JSON.stringify(prior.machine_id)} fingerprint=${JSON.stringify(prior.host_fingerprint)}`,
    );
  }
  // …and the fallback is still the verdict, not a constant: the same-host port move claims,
  // the foreign fingerprint parks.
  assert.equal(lineageCrossHost(cases[1], fingerprints, atPort, ''), 0, 'same host at the prior port ⇒ 0');
  assert.equal(lineageCrossHost(cases[2], fingerprints, atPort, ''), 1, 'nothing matches ⇒ 1');
  // Whitespace-only / non-string machine ids are "unknown", never a match.
  assert.equal(lineageCrossHost({ machine_id: '   ', host_fingerprint: 'other' }, fingerprints, null, MACHINE_A), 1);
  assert.equal(lineageCrossHost({ machine_id: MACHINE_A, host_fingerprint: 'other' }, fingerprints, null, '  '), 1);
});

test('AC-Be: the darwin reader parses IOPlatformUUID out of ioreg and hashes it', () => {
  const ioregOutput = [
    '+-o IOPlatformExpertDevice  <class IOPlatformExpertDevice, id 0x100000100, registered, matched, active, busy 0, retain 7>',
    '  {',
    '    "IOPlatformUUID" = "5E5532CE-5E55-4756-87C5-ECDFBA1BA816"',
    '  }',
  ].join('\n');
  const calls = [];
  const hash = readOsMachineIdHash({
    platform: 'darwin',
    execFile: (file, args, options) => { calls.push({ file, args, options }); return ioregOutput; },
  });
  assert.equal(hash, hashOf('5E5532CE-5E55-4756-87C5-ECDFBA1BA816'));
  assert.match(hash, /^[0-9a-f]{24}$/, '24 lowercase hex, nothing else');
  assert.ok(!hash.includes('8A2B4C6D'), 'the raw id never leaves the reader');
  assert.deepEqual(calls, [{
    file: '/usr/sbin/ioreg',
    args: ['-rd1', '-c', 'IOPlatformExpertDevice'],
    options: { encoding: 'utf8', timeout: 2000 },
  }]);
});

test('AC-Be: the linux reader uses /etc/machine-id, falls back to the dbus path, and rejects blanks', () => {
  const readPaths = [];
  const primary = readOsMachineIdHash({
    platform: 'linux',
    readFile: (file) => { readPaths.push(file); return '  1a2b3c4d5e6f77889900aabbccddeeff\n'; },
  });
  assert.equal(primary, hashOf('1a2b3c4d5e6f77889900aabbccddeeff'));
  assert.deepEqual(readPaths, ['/etc/machine-id'], 'the dbus path is not read when /etc/machine-id answers');

  const fallbackPaths = [];
  const fallback = readOsMachineIdHash({
    platform: 'linux',
    readFile: (file) => {
      fallbackPaths.push(file);
      if (file === '/etc/machine-id') return '  \n  \n'; // present but blank ⇒ keep looking
      return 'cafebabe\n';
    },
  });
  assert.equal(fallback, hashOf('cafebabe'));
  assert.deepEqual(fallbackPaths, ['/etc/machine-id', '/var/lib/dbus/machine-id']);
});

test('AC-Be: every failure mode yields \'\' — missing file, throwing reader, empty output, other platforms', () => {
  assert.equal(readOsMachineIdHash({ platform: 'linux', readFile: () => { throw new Error('ENOENT'); } }), '');
  assert.equal(readOsMachineIdHash({ platform: 'linux', readFile: () => '' }), '');
  assert.equal(readOsMachineIdHash({ platform: 'darwin', execFile: () => { throw new Error('ETIMEDOUT'); } }), '');
  assert.equal(readOsMachineIdHash({ platform: 'darwin', execFile: () => 'no uuid in here' }), '');
  assert.equal(readOsMachineIdHash({ platform: 'darwin', execFile: () => null }), '');
  for (const platform of ['win32', 'freebsd', '']) {
    let touched = false;
    const hash = readOsMachineIdHash({
      platform,
      readFile: () => { touched = true; return 'x'; },
      execFile: () => { touched = true; return 'x'; },
    });
    assert.equal(hash, '', `${platform || '(empty)'} is unsupported ⇒ no machine id`);
    assert.equal(touched, false, `${platform || '(empty)'} never shells out`);
  }
  // The live host's own id (whatever platform this test runs on) is hashed, never raw.
  const live = readOsMachineIdHash();
  assert.ok(live === '' || /^[0-9a-f]{24}$/.test(live), 'the real reader returns \'\' or 24 lowercase hex');
});

// ── ONE closure, and a cross_host = 1 edge is not traversed unless the caller
// asks for it. That bit means "minted across MACHINES", so the id on its far side is
// another machine's history: a clone that traversed it would treat the source machine's sessions
// and drafts as its own. Rows with cross_host 0, NULL or no key at all keep
// today's traversal, which is what leaves legacy installs and same-host re-mints untouched. ──
test('AC-Ca: ownerLineageComponent stops at a cross_host = 1 edge unless traverseCrossHost is asked', () => {
  const rows = [
    // The clone edge: another machine's id on the far side.
    { prior_instance_id: 'ctm-src-3456', new_instance_id: 'ctm-clone-3456', cross_host: 1 },
    // …and the clone's OWN flap history, which is this host's.
    { prior_instance_id: 'ctm-clone-3456', new_instance_id: 'ctm-clone-3456-1a2c9c', cross_host: 0 },
    { prior_instance_id: 'ctm-clone-3456-1a2c9c', new_instance_id: 'ctm-clone-3456', cross_host: null },
  ];
  assert.deepEqual(
    [...ownerLineageComponent('ctm-clone-3456', rows)].sort(),
    ['ctm-clone-3456', 'ctm-clone-3456-1a2c9c'],
    'the default closure never crosses the cross-host edge, but keeps this host\'s own history',
  );
  // …and the edge does not hide THIS side when entered from a later hop either.
  assert.deepEqual(
    [...ownerLineageComponent('ctm-clone-3456-1a2c9c', rows)].sort(),
    ['ctm-clone-3456', 'ctm-clone-3456-1a2c9c'],
  );
  // The write side's discovery pass opts back in and sees the whole graph.
  assert.deepEqual(
    [...ownerLineageComponent('ctm-clone-3456', rows, { traverseCrossHost: true })].sort(),
    ['ctm-clone-3456', 'ctm-clone-3456-1a2c9c', 'ctm-src-3456'],
  );
});

test('AC-Ca: isSameOwnerLineage is false across a cross_host = 1 edge, in both directions', () => {
  const crossHost = [{ prior_instance_id: 'ctm-src-3456', new_instance_id: 'ctm-clone-3456', cross_host: 1 }];
  assert.equal(isSameOwnerLineage('ctm-src-3456', 'ctm-clone-3456', crossHost), false,
    'the clone must not read the machine it was copied from as its own');
  assert.equal(isSameOwnerLineage('ctm-clone-3456', 'ctm-src-3456', crossHost), false,
    '…and the traversal is undirected, so the reverse direction is fenced too');
  // The same two ids over a same-host edge are still one lineage (the same-host flap class).
  assert.equal(isSameOwnerLineage('ctm-src-3456', 'ctm-clone-3456', [{ ...crossHost[0], cross_host: 0 }]), true);
  // A genuinely unrelated id is still rejected exactly as before.
  assert.equal(isSameOwnerLineage('ctm-totally-different-host-9999', 'ctm-clone-3456', crossHost), false);
});

test('AC-Cb: cross_host 0 / NULL / absent (and camelCase) rows traverse exactly as today', () => {
  const legacy = [{ prior_instance_id: 'ctm-a', new_instance_id: 'ctm-b' }];
  assert.deepEqual([...ownerLineageComponent('ctm-a', legacy)], ['ctm-a', 'ctm-b']);
  assert.equal(isSameOwnerLineage('ctm-b', 'ctm-a', legacy), true, 'a legacy row has no key at all');
  for (const value of [0, null, undefined, '', '0', false]) {
    const rows = [{ prior_instance_id: 'ctm-a', new_instance_id: 'ctm-b', cross_host: value }];
    assert.equal(isSameOwnerLineage('ctm-b', 'ctm-a', rows), true,
      `cross_host=${JSON.stringify(value)} is traversable`);
  }
  // The camelCase spelling the pure rows carry in memory is honoured the same way.
  assert.equal(isSameOwnerLineage('ctm-b', 'ctm-a', [{ prior_instance_id: 'ctm-a', new_instance_id: 'ctm-b', crossHost: 1 }]), false);
  assert.equal(isSameOwnerLineage('ctm-b', 'ctm-a', [{ priorInstanceId: 'ctm-a', newInstanceId: 'ctm-b', crossHost: 0 }]), true);
  // No row is a passthrough for the option object: a non-object third argument is harmless.
  assert.deepEqual([...ownerLineageComponent('ctm-a', legacy, undefined)], ['ctm-a', 'ctm-b']);
});
