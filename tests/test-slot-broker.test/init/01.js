'use strict';
const S = require('../state');
const makeTmp = require('../parts/01-make-tmp');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



// Hermetic unit
// tests for tools/test-slot-broker.js -- injected cpus/kill/now, real fs against
// a temp dir under os.tmpdir() (the directory operations themselves are
// exercised for real; only OS-level idle-core/pid-liveness/clock inputs are
// faked).







{ const __split_t = require('../../../tools/test-slot-broker'); S.HostSlotBroker = __split_t.HostSlotBroker; S.UNREADABLE = __split_t.UNREADABLE; S.isAdmissionError = __split_t.isAdmissionError; S.ADMISSION_EXIT_CODE = __split_t.ADMISSION_EXIT_CODE; S.PORT_BASE = __split_t.PORT_BASE; S.PORT_RANGE_END = __split_t.PORT_RANGE_END; }
{ const __split_t = require('../../../tools/test-admission-policy'); S.selectRequest = __split_t.selectRequest; }
{ const __split_t = require('../../../tools/test-admission-queue'); S.readQueue = __split_t.readQueue; S.readQueueWithJson = __split_t.readQueueWithJson; S.writeQueue = __split_t.writeQueue; }
{ const __split_t = require('../../../tools/test-process-registry'); S.descendantState = __split_t.descendantState; S.recordedGroupReused = __split_t.recordedGroupReused; }

// Syntactically valid JSON is not necessarily usable process evidence.
S.malformedRegistryChildren = [
  ['null child', null],
  ['array child', []],
  ['unknown state', { state: 'future-closed', pid: 7711 }],
  ['missing state', { pid: 7711 }],
  ['numeric state', { state: 7, pid: 7711 }],
  ['string pid', { state: 'finished', pid: '7711', pgid: 7711, detached: true }],
  ['zero pid', { state: 'finished', pid: 0 }],
  ['negative pid', { state: 'finished', pid: -7711 }],
  ['fractional pid', { state: 'finished', pid: 7711.5 }],
  ['unsafe pid', { state: 'finished', pid: 9007199254740992 }],
  ['string group', { state: 'finished', pid: 7711, pgid: '7711', detached: true }],
  ['zero group', { state: 'finished', pid: 7711, pgid: 0, detached: true }],
  ['negative group', { state: 'finished', pid: 7711, pgid: -7711, detached: true }],
  ['fractional group', { state: 'finished', pid: 7711, pgid: 7711.5, detached: true }],
  ['numeric detached flag', { state: 'finished', pid: 7711, pgid: 7711, detached: 0 }],
  ['null detached flag', { state: 'finished', pid: 7711, pgid: 7711, detached: null }],
  ['string detached flag', { state: 'finished', pid: 7711, pgid: 7711, detached: 'false' }],
  ['string exit flag', { state: 'running', pid: 7711, leaderExited: 'false' }],
  ['null exit flag', { state: 'running', pid: 7711, leaderExited: null }],
];

for (const [name, child] of S.malformedRegistryChildren) {
  test(`registry proof rejects ${name} before any process observation`, (t) => {
    const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const registry = path.join(dir, 'registry.json');
    const descriptor = { path: registry, generation: 'shape-check', ownerPid: 7101 };
    fs.writeFileSync(registry, JSON.stringify({ ...descriptor, children: [child] }));
    const probes = [];
    const kill = (pid) => { probes.push(pid); throw makeTmp.esrch(); };
    let result;
    assert.doesNotThrow(() => { result = S.descendantState(descriptor, { kill }); });
    assert.equal(result, 'UNKNOWN');
    assert.deepEqual(probes, [], 'malformed evidence cannot select native identities to probe');
  });
}

test('registry proof validates all rows before observing the first well-formed child', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'registry.json');
  const descriptor = { path: registry, generation: 'complete-shape-check', ownerPid: 7101 };
  fs.writeFileSync(registry, JSON.stringify({ ...descriptor, children: [
    { state: 'running', pid: 7711 },
    { state: 'finished', pid: 7712, pgid: '7712', detached: true },
  ] }));
  const probes = [];
  assert.equal(S.descendantState(descriptor, { kill: (pid) => { probes.push(pid); } }), 'UNKNOWN');
  assert.deepEqual(probes, []);
});

for (const [name, entries] of [
  ['null enumeration', null], ['empty string enumeration', ''], ['object enumeration', {}],
  ['numeric filename', [17]], ['null filename', [null]], ['empty filename', ['']],
]) {
  test(`registry proof rejects ${name} as unknown directory evidence`, (t) => {
    const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const registry = path.join(dir, 'registry.json');
    const descriptor = { path: registry, generation: 'directory-shape', ownerPid: 7101 };
    fs.writeFileSync(registry, JSON.stringify({ ...descriptor, children: [] }));
    const wrapped = Object.create(fs);
    wrapped.readdirSync = (target, ...args) => target === `${registry}.delegates` ? entries : fs.readdirSync(target, ...args);
    let result;
    assert.doesNotThrow(() => { result = S.descendantState(descriptor, { fsImpl: wrapped }); });
    assert.equal(result, 'UNKNOWN');
  });
}

test('registry proof preserves valid legacy and current child observation semantics', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'registry.json');
  const descriptor = { path: registry, generation: 'legacy-shape-control', ownerPid: 7101 };
  const observe = (child, kill) => {
    fs.writeFileSync(registry, JSON.stringify({ ...descriptor, children: [child] }));
    return S.descendantState(descriptor, { kill });
  };
  const gone = () => { throw makeTmp.esrch(); };
  assert.equal(observe({ state: 'finished', pid: 7711 }, gone), 'DEAD', 'omitted optional legacy group fields remain supported');
  assert.equal(observe({ state: 'registered', pid: null }, gone), 'UNKNOWN');
  assert.equal(observe({ state: 'unproven', pid: 7711 }, gone), 'UNKNOWN');
  assert.equal(observe({ state: 'running', pid: 7711, pgid: null, detached: false, leaderExited: false }, () => {}), 'LIVE');
  const group = { state: 'finished', pid: 7711, pgid: 7711, detached: true, leaderExited: true };
  assert.equal(observe(group, gone), 'DEAD');
  assert.equal(observe(group, pid => { if (pid === 7711) throw makeTmp.esrch(); }), 'LIVE');
  assert.equal(observe(group, () => {}), 'DEAD', 'recorded exited leader PID reuse retains its existing semantics');
});

test('broker preserves a slot and token on malformed registry evidence, then reconciles after positive closure', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'registry.json');
  const descriptor = { path: registry, generation: 'consumer-shape-check', ownerPid: 7101 };
  let ownerGone = false, groupGone = false;
  const kill = (pid) => {
    if ((pid === 7101 && ownerGone) || pid === 7711 || (pid === -7711 && groupGone)) throw makeTmp.esrch();
  };
  fs.writeFileSync(registry, JSON.stringify({ ...descriptor, children: [] }));
  const owner = new S.HostSlotBroker({ dir, capacity: 1, fairAdmission: false, kill,
    owner: { pid: 7101, ppid: 1, processRegistry: descriptor } });
  const lease = await owner.acquire({ exclusive: 'platform-service' });
  const peer = new S.HostSlotBroker({ dir, capacity: 1, fairAdmission: false, kill, owner: { pid: 7102, ppid: 1 } });
  const claims = [path.join(dir, String(lease.slot)), path.join(dir, 'tokens', 'platform-service')];
  const stamps = claims.map(claim => fs.readFileSync(path.join(claim, 'owner.json')));
  ownerGone = true;
  fs.writeFileSync(registry, JSON.stringify({ ...descriptor, children: [
    { state: 'finished', pid: 7711, pgid: '7711', detached: true },
  ] }));
  for (const [index, claim] of claims.entries()) {
    assert.equal(peer._reapIfDead(claim), false, 'valid JSON with invalid group metadata must not authorize reclamation');
    assert.deepEqual(fs.readFileSync(path.join(claim, 'owner.json')), stamps[index]);
  }
  fs.writeFileSync(registry, JSON.stringify({ ...descriptor, children: [
    { state: 'finished', pid: 7711, pgid: 7711, detached: true },
  ] }));
  for (const claim of claims) assert.equal(peer._reapIfDead(claim), false, 'valid metadata still retains the live group');
  groupGone = true;
  for (const claim of claims) {
    assert.equal(peer._reapIfDead(claim), true);
    assert.equal(fs.existsSync(claim), false);
  }
  assert.equal(lease.release(), true, 'the original lease reconciles the positively absent claims');
  assert.equal(owner.held(), 0);
});
{ const __split_t = require('../../../tools/test-process-launcher'); S.ChildProcessRegistry = __split_t.ChildProcessRegistry; }
{ const __split_t = require('../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }

test('registered nested registry links are validated recursively and fail closed', () => {
  const root = makeTmp.makeTmpDir();
  try {
    const parent = new S.ChildProcessRegistry({ registryPath: path.join(root, 'parent.json') });
    const child = new S.ChildProcessRegistry({ registryPath: path.join(root, 'child.json'), parentRegistries: [parent.ownershipDescriptor(), parent.ownershipDescriptor()] });
    child.register({ id: 'grandchild' });
    child.markSpawned('grandchild', 4242, { pgid: 4242, detached: true });
    const delegates = path.join(root, 'parent.json.delegates');
    assert.deepEqual(fs.readdirSync(delegates), [`${child.generation}.json`], 'duplicate validated parents publish one immutable link');
    let alive = true;
    const kill = (pid) => { if (alive && (pid === 4242 || pid === -4242)) return true; const error = new Error('gone'); error.code = 'ESRCH'; throw error; };
    assert.equal(S.descendantState(parent.ownershipDescriptor(), { kill }), 'LIVE');
    child.finish('grandchild');
    alive = false;
    assert.equal(S.descendantState(parent.ownershipDescriptor(), { kill }), 'DEAD');
    fs.writeFileSync(path.join(delegates, 'bad.json'), '{');
    assert.equal(S.descendantState(parent.ownershipDescriptor(), { kill }), 'UNKNOWN');
    fs.rmSync(path.join(delegates, 'bad.json'));
    fs.writeFileSync(path.join(delegates, `${parent.generation}.json`), JSON.stringify(parent.ownershipDescriptor()));
    assert.equal(S.descendantState(parent.ownershipDescriptor(), { kill }), 'UNKNOWN');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('claim/release -- one slot at a time, freed on release', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), owner: { pid: 111, ppid: 1, worktree: '/x', phase: 'p' } });
  const lease = await broker.acquire({ phase: 'unit' });
  assert.equal(broker.held(), 1);
  assert.ok(lease.slot === 0 || lease.slot === 1);
  assert.equal(fs.existsSync(path.join(dir, String(lease.slot), 'owner.json')), true);
  lease.release();
  assert.equal(broker.held(), 0);
  assert.equal(fs.existsSync(path.join(dir, String(lease.slot))), false);
 // idempotent release
  lease.release();
  assert.equal(broker.held(), 0);
});

test('a claimed slot is atomically stamped -- owner.json is never absent once the dir exists', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), owner: { pid: 42, ppid: 1, worktree: '/x', phase: 'p' } });
  const lease = await broker.acquire({ phase: 'p' });
 // The slot dir is created by renaming a fully
 // staged temp dir into place -- there is no observable window where the
 // numbered slot dir exists without owner.json already inside it.
  const entries = fs.readdirSync(path.join(dir, String(lease.slot)));
  assert.deepEqual(entries, ['owner.json']);
  const owner = makeTmp.readOwner(path.join(dir, String(lease.slot), 'owner.json'));
  assert.equal(owner.pid, 42);
  lease.release();
});

test('random-start walk fills every slot up to capacity, blocking beyond it', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker = new S.HostSlotBroker({ dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), pollMs: 5, cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1 });
  const a = await broker.acquire({ phase: 'a' });
  const b = await broker.acquire({ phase: 'b' });
  const c = await broker.acquire({ phase: 'c' });
  const slots = new Set([a.slot, b.slot, c.slot]);
  assert.equal(slots.size, 3);
  let dGranted = false;
  const dPromise = broker.acquire({ phase: 'd' }).then((lease) => { dGranted = true; return lease; });
  await makeTmp.waitForRefusedAttempt(dir, '4th acquire attempted and refused');
  assert.equal(dGranted, false, 'a 4th acquire must wait while all 3 slots are live-held');
  a.release();
  const d = await dPromise;
  assert.equal(dGranted, true);
  assert.equal(d.slot, a.slot);
  b.release();
  c.release();
  d.release();
});

test('dead-pid owner is reaped by the next claimant', async () => {
  const dir = makeTmp.makeTmpDir();
  const deadSet = new Set([999]);
  const dead = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.killWithDead(deadSet), owner: { pid: 999, ppid: 1, worktree: '/x', phase: 'dead' } });
  const lease = await dead.acquire({ phase: 'dead' });
 // Simulate the dead broker instance never releasing (process died): the
 // slot dir + owner.json (pid 999) are left behind on disk.
  assert.equal(fs.existsSync(path.join(dir, String(lease.slot), 'owner.json')), true);

  const claimant = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.killWithDead(deadSet), pollMs: 5, owner: { pid: 222, ppid: 1, worktree: '/x', phase: 'claimant' } });
  const claimed = await claimant.acquire({ phase: 'claimant' });
  assert.equal(claimed.slot, lease.slot);
  const owner = makeTmp.readOwner(path.join(dir, String(claimed.slot), 'owner.json'));
  assert.equal(owner.pid, 222);
  claimed.release();
});

// A corrupt owner.json is
// now UNREADABLE, not "absent". A transient readFileSync failure (EMFILE under
// a loaded host) is indistinguishable from corruption, and reaping on it
// deletes a LIVE sibling's claim -- so neither is reapable by LIVENESS any
// more. A slot dir with no owner.json at all is still claimable, because
// _claimDir's renameSync lands on an EMPTY directory without any reaping.
test('a corrupt owner.json is NOT reaped by liveness (a slot dir with no owner.json is still claimable)', async () => {
  const dir = makeTmp.makeTmpDir();
  fs.mkdirSync(path.join(dir, '0'));
  fs.writeFileSync(path.join(dir, '0', 'owner.json'), '{not json');
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), pollMs: 5, owner: { pid: 321, ppid: 1, worktree: '/x', phase: 'p' } });
  assert.equal(broker._readOwner(path.join(dir, '0', 'owner.json')), S.UNREADABLE);
  assert.equal(broker._reapIfDead(path.join(dir, '0')), false, 'an unreadable/corrupt stamp must never be reaped on liveness');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 60).unref?.();
  await assert.rejects(
    broker.acquire({ phase: 'p', signal: controller.signal }),
    (error) => error.name === 'AbortError',
    'the only slot is unreadable, so this acquire waits until it is aborted -- it never reaps and claims it',
  );
  assert.equal(fs.readFileSync(path.join(dir, '0', 'owner.json'), 'utf8'), '{not json', 'the corrupt stamp must survive untouched');

  const dir2 = makeTmp.makeTmpDir();
  fs.mkdirSync(path.join(dir2, '0')); // no owner.json at all
  const broker2 = new S.HostSlotBroker({ dir: dir2, capacity: 1, kill: makeTmp.alwaysAliveKill(), pollMs: 5, owner: { pid: 5, ppid: 1, worktree: '/x', phase: 'p' } });
  const lease2 = await broker2.acquire({ phase: 'p' });
  assert.equal(lease2.slot, 0);
  lease2.release();
});

// An already-running older broker reaps a slot/token/mutex
// whose stamp it can read as an OWNER -- it parses the file, requires a valid positive `pid`,
// and decides liveness from it. The producer therefore persists the versioned ENVELOPE, whose
// top level has no pid/ppid/since at all: the old reader's own validity check fails and it
// reports UNREADABLE, so it can neither reap nor reclaim a claim this tree is still holding.
// The same bytes decode, through the one codec, to exactly the logical record this tree wrote,
// so ownership, nonce, verified-removal and release semantics are unchanged.
test('a producer stamp is an opaque envelope -- unreadable to a legacy reader, the logical record to this one', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1, pollMs: 1,
    owner: { pid: 5100, ppid: 1, worktree: '/envelope', phase: 'envelope' },
  });
 // The representative older reader: parse, then require a valid owner pid (that tree's
 // `projectObserved.isValidPid(data.pid)` check), UNREADABLE for anything else.
  const legacyReadOwner = (file) => {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return data && Number.isInteger(data.pid) && data.pid > 0 ? data : S.UNREADABLE;
    } catch { return S.UNREADABLE; }
  };
  const lease = await broker.acquire({ phase: 'envelope' });
  const slotDir = path.join(dir, String(lease.slot));
  const ownerFile = path.join(slotDir, 'owner.json');
  const raw = fs.readFileSync(ownerFile, 'utf8');
  const wire = JSON.parse(raw);
  assert.equal(wire.brokerRecordVersion, 1);
  assert.equal(wire.kind, 'owner');
  assert.equal(wire.pid, undefined, 'no top-level pid: an old reader cannot validate the stamp');
  assert.equal(wire.ppid, undefined);
  assert.equal(wire.since, undefined);
  assert.equal(legacyReadOwner(ownerFile), S.UNREADABLE, 'an older reader must fail closed on the envelope');
  const logical = makeTmp.readOwner(ownerFile);
  assert.equal(logical.pid, 5100);
  assert.equal(logical.requestId, lease.records[0].record.requestId, 'the payload is exactly the logical claim');
  assert.equal(broker._readOwner(ownerFile).pid, 5100, 'and this tree reads the record it wrote');
  assert.equal(broker._reapIfDead(slotDir), false, 'a live own claim is never reaped through the envelope');

 // An unsupported FUTURE envelope stays unreadable to THIS reader too, keeps its bytes, and
 // is never adopted (no metadata guessing, no partial unwrap).
  const future = JSON.stringify({ brokerRecordVersion: 2, kind: 'owner', record: makeTmp.scoped({ pid: 5200, ppid: 1, since: new Date().toISOString() }) });
  fs.writeFileSync(ownerFile, future);
  assert.equal(broker._readOwner(ownerFile), S.UNREADABLE, 'an unknown version is never adopted');
  assert.equal(broker._verifiedRemove(slotDir, logical), false, 'an unreadable stamp never satisfies a removal guard');
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), future, 'bytes preserved on an unreadable stamp');
  fs.writeFileSync(ownerFile, raw);

 // The SAME envelope is what a token and the .admission mutex carry on disk.
  const request = broker._resourceRequest();
  for (const [label, dirPath] of [['token', broker._tokenPath('platform-service')], ['mutex', path.join(dir, '.admission')]]) {
    const record = broker._claimDir(dirPath, broker._ownerSnapshot('envelope', request));
    assert.ok(record, `${label}: the claim is staged and published`);
    const file = path.join(dirPath, 'owner.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, undefined, `${label}: no top-level pid on the wire`);
    assert.equal(legacyReadOwner(file), S.UNREADABLE, `${label}: a legacy reader sees UNREADABLE`);
    assert.equal(broker._readOwner(file).pid, 5100, `${label}: this tree reads the record it wrote`);
    assert.equal(broker._verifiedRemove(dirPath, record), true, `${label}: own release still works through the codec`);
  }

 // The read-only surfaces decode the SAME wire: inspect() reports the logical holder and
 // status() reports a decodable token owner -- never OWNER_STATE_UNKNOWN for a record this
 // tree wrote itself.
  const tokenDir = broker._tokenPath('platform-service');
  const tokenRecord = broker._claimDir(tokenDir, broker._ownerSnapshot('view', request));
  assert.equal(S.HostSlotBroker.inspect(dir).find((row) => row.slot === lease.slot).pid, 5100, 'inspect() decodes the producer envelope');
  const status = S.HostSlotBroker.status(dir, { capacity: 1, memoryBudgetBytes: 1024 });
  assert.deepEqual(
    { name: status.tokenHolders[0]?.name, state: status.tokenHolders[0]?.state, pid: status.tokenHolders[0]?.owner?.pid },
    { name: 'platform-service', state: 'HELD', pid: 5100 },
    'status() decodes the token envelope',
  );
  assert.equal(broker._verifiedRemove(tokenDir, tokenRecord), true, 'the token view claim is released normally');

 // Normal own release of the slot is unchanged: the envelope is rewritten/removed by the
 // same verified path, byte-for-byte through the codec.
  assert.equal(lease.release(), true);
  assert.equal(fs.existsSync(slotDir), false);
});

test('an exclusive token serialises two acquirers', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker1 = new S.HostSlotBroker({ dir, capacity: 4, kill: makeTmp.alwaysAliveKill(), pollMs: 5, owner: { pid: 1, ppid: 1, worktree: '/x', phase: 'a' } });
  const broker2 = new S.HostSlotBroker({ dir, capacity: 4, kill: makeTmp.alwaysAliveKill(), pollMs: 5, owner: { pid: 2, ppid: 1, worktree: '/x', phase: 'b' } });
  const first = await broker1.acquire({ phase: 'a', exclusive: 'browser' });
  let secondGranted = false;
  const secondPromise = broker2.acquire({ phase: 'b', exclusive: 'browser' }).then((lease) => { secondGranted = true; return lease; });
  await makeTmp.waitForRefusedAttempt(dir, 'second exclusive acquire attempted and refused');
  assert.equal(secondGranted, false);
  first.release();
  const second = await secondPromise;
  assert.equal(secondGranted, true);
  second.release();
});

test('acquire() rejects an unknown exclusive token name', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill() });
  await assert.rejects(broker.acquire({ phase: 'x', exclusive: 'gpu' }), /invalid exclusive token/);
 // The host-load token is a first-class named resource -- the token
 // tools/host-load.js takes for a whole `deflake.sh --load` campaign.
  const lease = await broker.acquire({ phase: 'deflake-load', exclusive: 'host-load' });
  assert.equal(lease.exclusive.name, 'host-load');
  assert.ok(fs.existsSync(path.join(dir, 'tokens', 'host-load', 'owner.json')));
  lease.release();
});

// A per-worktree browser token
// (`browser@<8 hex>`, computed by with-test-slots.js) is accepted by prefix match;
// a malformed one is rejected the same as any other unknown token.
test('acquire() accepts a per-worktree browser@<8 hex> token', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), pollMs: 5, owner: { pid: 1, ppid: 1, worktree: '/x', phase: 'a' } });
  const lease = await broker.acquire({ phase: 'a', exclusive: 'browser@abcd1234' });
  assert.ok(fs.existsSync(path.join(dir, 'tokens', 'browser@abcd1234')));
  lease.release();
});

test('acquire() rejects "browser@" (no hash) and "foo@x" (wrong prefix)', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill() });
  await assert.rejects(broker.acquire({ phase: 'x', exclusive: 'browser@' }), /invalid exclusive token/);
  await assert.rejects(broker.acquire({ phase: 'x', exclusive: 'foo@x' }), /invalid exclusive token/);
});

test('invalid capacity/dir throw synchronously from the constructor', () => {
  assert.throws(() => new S.HostSlotBroker({ dir: '/tmp/x', capacity: 0 }), /capacity/);
  assert.throws(() => new S.HostSlotBroker({ dir: '', capacity: 2 }), /dir/);
});

test('acquire() rejects with AbortError when the signal is already aborted', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill() });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(broker.acquire({ phase: 'x', signal: controller.signal }), (error) => error.name === 'AbortError');
});

test('acquire() rejects with AbortError when aborted while waiting for a full directory', async () => {
  const dir = makeTmp.makeTmpDir();
  const holder = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), owner: { pid: 1, ppid: 1, worktree: '/x', phase: 'hold' } });
  const held = await holder.acquire({ phase: 'hold' });
  const waiter = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), pollMs: 10 });
  const controller = new AbortController();
  const waitPromise = waiter.acquire({ phase: 'wait', signal: controller.signal });
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(waitPromise, (error) => error.name === 'AbortError');
  held.release();
});

test('port block arithmetic -- slot n -> PORT_BASE+64n, 64 wide, capacity 14 fits <= PORT_RANGE_END', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker = new S.HostSlotBroker({ dir, capacity: 14, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1 });
  const leases = [];
  for (let i = 0; i < 14; i += 1) leases.push(await broker.acquire({ phase: `s${i}` }));
  for (const lease of leases) {
    assert.equal(lease.ports.start, S.PORT_BASE + 64 * lease.slot);
    assert.equal(lease.ports.end, lease.ports.start + 63);
    assert.ok(lease.ports.end <= S.PORT_RANGE_END, `slot ${lease.slot} end ${lease.ports.end} must be <= ${S.PORT_RANGE_END}`);
  }
  for (const lease of leases) lease.release();
});

// Replaces an earlier revision's
// port-arithmetic-only clamp): clamping only the PORT math let two DIFFERENT
// directory slots (e.g. 14 and 19) collide on the same port block, since both
// got clamped to port-slot 14. The DIRECTORY CAPACITY itself is now clamped
// to MAX_PORT_SLOTS (15) in the constructor, so a requested capacity of 20
// becomes 15 -- every held slot (0..14) has a unique, in-range port block by
// construction; there is no clamping left to do in _portsFor. One broker
// instance PER acquire (each its own floor -- see the idle-admission tests below for why
// sharing one instance across concurrent acquires would idle-gate slots 2+).
test('capacity > 15 clamps to 15, and every held slot has a unique in-range port block', async () => {
  const dir = makeTmp.makeTmpDir();
  const probe = new S.HostSlotBroker({ dir, capacity: 20, kill: makeTmp.alwaysAliveKill() });
  assert.equal(probe.capacity, 15, 'requesting capacity 20 must clamp the DIRECTORY capacity itself to 15');

  const leases = [];
  for (let i = 0; i < 15; i += 1) {
    const broker = new S.HostSlotBroker({ dir, capacity: 20, kill: makeTmp.alwaysAliveKill(), owner: { pid: 1000 + i, ppid: 1, worktree: '/x', phase: `s${i}` } });
    leases.push(await broker.acquire({ phase: `s${i}` }));
  }
  const slots = new Set(leases.map((l) => l.slot));
  assert.equal(slots.size, 15, 'all 15 (clamped) directory slots should have been claimed by 15 single-shot instances');
  const portBlocks = new Set();
  for (const lease of leases) {
    assert.ok(lease.ports.end <= S.PORT_RANGE_END, `slot ${lease.slot} ports ${JSON.stringify(lease.ports)} must fit <= ${S.PORT_RANGE_END}`);
    assert.ok(lease.ports.start >= S.PORT_BASE);
    const key = `${lease.ports.start}-${lease.ports.end}`;
    assert.equal(portBlocks.has(key), false, `port block ${key} (slot ${lease.slot}) must be unique across all held slots`);
    portBlocks.add(key);
  }
  assert.equal(portBlocks.size, 15);
  for (const lease of leases) lease.release();
});

test('hysteresis -- successive sampleIdleCores() calls report the injected sequence', async () => {
  const dir = makeTmp.makeTmpDir();
  const cpusFn = makeTmp.makeIdleCpusSequence([0.2, 1.0, 1.0]);
  const broker = new S.HostSlotBroker({
    dir, capacity: 4, kill: makeTmp.alwaysAliveKill(), cpus: cpusFn, sampleMs: 1, admitIdleCores: 1.0, holdIdleCores: 0.5, floor: 1,
  });
  const first = await broker.sampleIdleCores();
  assert.ok(first < 1.0, `expected first sample below admitIdleCores, got ${first}`);
  const second = await broker.sampleIdleCores();
  assert.ok(second >= 1.0 - 1e-9, `expected second sample >= admitIdleCores, got ${second}`);
});

// The FIRST slot this
// instance holds is unconditional regardless of idle.
test('floor grant at 0 idle -- the first acquire() never consults idle', async () => {
  const dir = makeTmp.makeTmpDir();
  const zeroCpus = () => [{ times: { user: 1000, nice: 0, sys: 0, idle: 0, irq: 0 } }];
  const broker = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), cpus: zeroCpus, sampleMs: 1, admitIdleCores: 1.0 });
  const lease = await broker.acquire({ phase: 'floor' });
  assert.equal(broker.held(), 1);
  lease.release();
});

// held() must be re-checked on EVERY iteration of the
// idle-gate wait loop, not just on entry -- otherwise a runner that released
// its only slot while mid-wait for a SECOND slot would keep demanding idle
// forever even though it now only needs its (unconditional) floor back.
test('a concurrent release while mid-wait lets the idle gate loop notice and fall back to the floor, even with 0 idle forever', async () => {
  const dir = makeTmp.makeTmpDir();
  let cpuReads = 0;
  const zeroCpus = () => { cpuReads += 1; return [{ times: { user: 1000, nice: 0, sys: 0, idle: 0, irq: 0 } }]; };
  const broker = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), cpus: zeroCpus, sampleMs: 1, admitIdleCores: 1.0, pollMs: 20 });
  const first = await broker.acquire({ phase: 'first' }); // floor -- unconditional, held() -> 1
  assert.equal(broker.held(), 1);
 // This second acquire() sees held()===1 (>= floor) on entry, so it enters
 // the idle-gate wait loop -- with 0 idle forever, the ONLY way it can ever
 // resolve is by noticing (on a LATER iteration) that held() has dropped
 // back under the floor after `first` releases, mid-wait. Before the fix,
 // the loop checked held() once on entry and never again, so it would spin
 // demanding idle >= admitIdleCores forever even after the release --
 // exactly the bug. Bounded by the file's hang guard, so a
 // regression fails as a named hang instead of hanging the suite.
  const secondPromise = broker.acquire({ phase: 'second' });
 // One idle sample is two cpus() reads: once the first is read, the second acquire is inside the
 // idle-gate wait loop (refused at 0 idle), which is the state the release below must be noticed from.
  await S.waitFor(() => cpuReads >= 2, { intervalMs: 5, label: 'second acquire sampled idle inside the wait loop' });
  first.release();
  const second = await secondPromise;
  assert.equal(broker.held(), 1);
  second.release();
});

// Every acquire() BEYOND the floor is idle-gated -- it must not
// resolve until a sample clears admitIdleCores, and must resolve once one does.
test('a second acquire() on the same instance waits until a sample >= admitIdleCores', async () => {
  const dir = makeTmp.makeTmpDir();
  const now = makeTmp.makeAdvancingNow();
  const sequence = makeTmp.makeIdleCpusSequence([0.1, 0.1, 1.0]);
  let cpuReads = 0;
  const cpusFn = () => { cpuReads += 1; return sequence(); };
 // One idle sample is two cpus() reads, and only the third sample clears admitIdleCores, so once the
 // first sample has been read the second acquire has been refused and is at least two polls from a grant.
  const broker = new S.HostSlotBroker({
    dir, capacity: 4, kill: makeTmp.alwaysAliveKill(), cpus: cpusFn, sampleMs: 1, admitIdleCores: 1.0, pollMs: 200, now,
  });
  const first = await broker.acquire({ phase: 'floor' }); // floor -- unconditional, no sample consumed
  let secondGranted = false;
  const secondPromise = broker.acquire({ phase: 'second' }).then((lease) => { secondGranted = true; return lease; });
  await S.waitFor(() => cpuReads >= 2, { intervalMs: 5, label: 'first idle sample read' });
  assert.equal(secondGranted, false, 'idle is 0.1 (below admitIdleCores) for the first two samples');
  const second = await secondPromise;
  assert.equal(secondGranted, true, 'the third sample (1.0) clears admitIdleCores');
  first.release();
  second.release();
});

// acquireUpTo uses the SAME gate as acquire() beyond the floor,
// but never blocks -- growth is opportunistic and simply stops.
test('acquireUpTo grows past the floor only while idle stays >= admitIdleCores', async () => {
  const dir = makeTmp.makeTmpDir();
  const now = makeTmp.makeAdvancingNow();
 // sample 1 (deciding slot 2): fully idle -> grow. sample 2 (slot 3): fully
 // idle -> grow. sample 3 (slot 4): below admitIdleCores -> stop, cap at 3.
  const cpusFn = makeTmp.makeIdleCpusSequence([1.0, 1.0, 0.2]);
  const broker = new S.HostSlotBroker({ dir, capacity: 4, kill: makeTmp.alwaysAliveKill(), cpus: cpusFn, sampleMs: 1, admitIdleCores: 1.0, floor: 1, now });
  const granted = await broker.acquireUpTo(4, { phase: 'grow' });
  assert.equal(granted.granted, 3);
  granted.release();
});

test('(unit-level): acquireUpTo grants at least the floor even with a fake 0-idle sampler, held() reflects it', async () => {
  const dir = makeTmp.makeTmpDir();
  const zeroCpus = () => [{ times: { user: 1000, nice: 0, sys: 0, idle: 0, irq: 0 } }];
  const broker = new S.HostSlotBroker({ dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), cpus: zeroCpus, sampleMs: 1 });
  const granted = await broker.acquireUpTo(3, { phase: 'floor' });
  assert.equal(granted.granted, 1);
  assert.equal(broker.held(), 1);
  granted.release();
  assert.equal(broker.held(), 0);
});

// shouldRelease() is now a hold-off flag, armed by release()
// when the last two idle samples were both < holdIdleCores, and cleared once
// `now()` passes holdOffUntil (one pollMs after the release that armed it).
test('shouldRelease() (hold-off) arms after two low samples and a release, then expires after one pollMs', async () => {
  const dir = makeTmp.makeTmpDir();
  const now = makeTmp.makeAdvancingNow(50); // small, controllable steps
  const cpusFn = makeTmp.makeIdleCpusSequence([0.1, 0.1, 1.0]);
  const broker = new S.HostSlotBroker({ dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), cpus: cpusFn, sampleMs: 1, holdIdleCores: 0.5, admitIdleCores: 1.0, pollMs: 100, floor: 1, now });
  const first = await broker.acquire({ phase: 'floor' });
  await broker.sampleIdleCores(); // 0.1 -- low
  await broker.sampleIdleCores(); // 0.1 -- low again: two consecutive low samples
  assert.equal(broker.shouldRelease(), false, 'not armed until a release happens');
  first.release(); // held() drops to 0 -- _onSlotReleased arms the hold-off (last two samples were low)
  assert.equal(broker.shouldRelease(), true, 'armed immediately after a release under low idle');
});

test('reads pid-only liveness -- pid 0 and negative pids never read as alive (never a process group)', () => {
  const dir = makeTmp.makeTmpDir();
  fs.mkdirSync(path.join(dir, '0'));
  fs.writeFileSync(path.join(dir, '0', 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: 0, ppid: 1, worktree: '/x', phase: 'p', since: new Date().toISOString() })));
  fs.mkdirSync(path.join(dir, '1'));
  fs.writeFileSync(path.join(dir, '1', 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: -5, ppid: 1, worktree: '/x', phase: 'p', since: new Date().toISOString() })));
  const rows = S.HostSlotBroker.inspect(dir);
  for (const row of rows) {
    assert.equal(row.alive, false, `pid ${row.pid} must never read as alive`);
  }
});

test('a stamp older than maxLeaseAgeMs is stale (reaped) even though its pid is alive', async () => {
  const dir = makeTmp.makeTmpDir();
  let t = 0;
  const now = () => t;
 // Staleness is judged by the CLAIMANT's own maxLeaseAgeMs at reap time (the
 // party making the reap decision), not the original holder's -- the holder
 // here uses the (irrelevant to this test) default.
  const holder = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), now, owner: { pid: 7, ppid: 1, worktree: '/x', phase: 'old' } });
  const held = await holder.acquire({ phase: 'old' });
  t += 1000; // advance the fake clock well past the claimant's maxLeaseAgeMs=100 below
  const claimant = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), maxLeaseAgeMs: 100, pollMs: 5, now, owner: { pid: 8, ppid: 1, worktree: '/x', phase: 'new' } });
  const claimed = await claimant.acquire({ phase: 'new' });
  assert.equal(claimed.slot, held.slot);
  const owner = makeTmp.readOwner(path.join(dir, String(claimed.slot), 'owner.json'));
  assert.equal(owner.pid, 8, 'the stale-but-alive holder must have been reaped');
  claimed.release();
});

test('release() never removes a slot dir whose owner.json no longer matches this instance\'s own claim', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), owner: { pid: 50, ppid: 1, worktree: '/x', phase: 'mine' } });
  const lease = await broker.acquire({ phase: 'mine' });
  const slotDir = path.join(dir, String(lease.slot));
 // Simulate a foreign process having reaped-and-reclaimed this exact slot
 // between our acquire() and our release() (a real, if narrow, race): stamp
 // a DIFFERENT owner record in the same directory.
  const foreignRecord = makeTmp.scoped({ pid: 999999, ppid: 1, worktree: '/y', phase: 'foreign', since: new Date().toISOString() });
  fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(foreignRecord));
  lease.release();
  assert.equal(fs.existsSync(slotDir), true, 'release() must not delete a dir that is no longer this instance\'s own claim');
  const stillThere = makeTmp.readOwner(path.join(slotDir, 'owner.json'));
  assert.equal(stillThere.pid, 999999);
});

test('a reap decision is re-verified immediately before rmSync -- a dir reclaimed in between survives', async () => {
  const dir = makeTmp.makeTmpDir();
  const deadSet = new Set([1234]);
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.killWithDead(deadSet), pollMs: 5, owner: { pid: 1234, ppid: 1, worktree: '/x', phase: 'dead' } });
  const staleLease = await broker.acquire({ phase: 'dead' });
  const slotDir = path.join(dir, String(staleLease.slot));
 // decide "dead" by reading now (pid 1234 is dead)...
  const decisionData = broker._readOwner(path.join(slotDir, 'owner.json'));
  assert.equal(decisionData.pid, 1234);
 // ...but before the removal actually runs, someone else reclaims it (a live pid):
  const reclaimRecord = makeTmp.scoped({ pid: 4321, ppid: 1, worktree: '/z', phase: 'reclaimed', since: new Date().toISOString() });
  fs.writeFileSync(path.join(slotDir, 'owner.json'), JSON.stringify(reclaimRecord));
  const removed = broker._verifiedRemove(slotDir, decisionData);
  assert.equal(removed, false, '_verifiedRemove must refuse to remove a dir that changed since the decision snapshot');
  assert.equal(fs.existsSync(slotDir), true);
  const stillThere = makeTmp.readOwner(path.join(slotDir, 'owner.json'));
  assert.equal(stillThere.pid, 4321);
});

test('removal is via an atomic rename-to-tombstone, never a bare rmSync(dirPath)', async () => {
  const dir = makeTmp.makeTmpDir();
  const { wrapped, calls } = makeTmp.makeRecordingFs(fs);
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), fs: wrapped, owner: { pid: 60, ppid: 1, worktree: '/x', phase: 'p' } });
  const lease = await broker.acquire({ phase: 'p' });
  const slotDir = path.join(dir, String(lease.slot));
  lease.release();
  assert.equal(fs.existsSync(slotDir), false);
  for (const target of calls.rmSync) {
    assert.notEqual(target, slotDir, `rmSync must never target the slot dir directly: ${target}`);
  }
  assert.ok(
    calls.rmSync.some((target) => path.dirname(target) === dir && path.basename(target).startsWith('.dead-')),
    'expected an rmSync call on the owned .dead-* container',
  );
  const renamedAway = calls.renameSync.some(([from, to]) => from === slotDir && path.basename(to) === 'lease' && path.basename(path.dirname(to)).startsWith('.dead-'));
  assert.ok(renamedAway, 'expected release() to renameSync the slot dir to a tombstone before removing it');
});

// The owner.json compare in _verifiedRemove
// happens BEFORE the rename-aside, so another process can reap-and-reclaim
// the dir in between -- and the rename would then move that LIVE claim into
// our tombstone. Fixed by re-reading the stamp from INSIDE the tombstone
// after the rename: a mismatch means we displaced a live claim, so it is
// renamed straight back and _verifiedRemove reports false. Simulated here by
// an injected fs whose renameSync swaps the stamp under the reaper at exactly
// that instant.
test('_verifiedRemove restores a live claim it displaced when the stamp changed between the compare and the rename', async () => {
  const dir = makeTmp.makeTmpDir();
  const liveRecord = makeTmp.scoped({ pid: 4321, ppid: 1, worktree: '/z', phase: 'reclaimed', since: new Date().toISOString() });
  let swapped = false;
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    if (!swapped && /^\d+$/.test(path.basename(from)) && path.basename(to) === 'lease' && path.basename(path.dirname(to)).startsWith('.dead-')) {
      swapped = true; // the interleaving: a foreign process reclaims `from` just before our rename lands
      fs.writeFileSync(path.join(from, 'owner.json'), JSON.stringify(liveRecord));
    }
    return fs.renameSync(from, to);
  };
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), fs: wrapped, owner: { pid: 70, ppid: 1, worktree: '/x', phase: 'p' } });
  const lease = await broker.acquire({ phase: 'p' });
  const slotDir = path.join(dir, String(lease.slot));
  const decisionRecord = broker._readOwner(path.join(slotDir, 'owner.json'));
  assert.equal(decisionRecord.pid, 70);

  const removed = broker._verifiedRemove(slotDir, decisionRecord);
  assert.equal(swapped, true, 'the injected fs must have simulated the interleaving');
  assert.equal(removed, false, '_verifiedRemove must report failure when it displaced a live claim');
  assert.equal(fs.existsSync(slotDir), true, 'the displaced live claim must be renamed back into place');
  const restored = makeTmp.readOwner(path.join(slotDir, 'owner.json'));
  assert.equal(restored.pid, 4321, 'the restored dir must carry the LIVE stamp, not ours');
  assert.ok(
    !fs.readdirSync(dir).some((entry) => entry.startsWith('.dead-')),
    'no tombstone may be left behind once the displaced claim is restored',
  );
});

test('cleanup tombstone container survives an old-slot sweeper interleaving until the renamed lease is verified', async () => {
  const dir = makeTmp.makeTmpDir();
  const oldTime = new Date(Date.now() - 120_000);
  let swept = false;
  const wrapped = Object.create(fs);
  let broker;
  wrapped.renameSync = (from, to) => {
    const result = fs.renameSync(from, to);
    if (!swept && /^\d+$/.test(path.basename(from)) && path.basename(to) === 'lease') {
      swept = true;
      broker._sweepStaleStaging(dir);
    }
    return result;
  };
  broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), fs: wrapped, owner: { pid: 71, ppid: 1, worktree: '/x', phase: 'p' } });
  const lease = await broker.acquire({ phase: 'p' });
  const slotDir = path.join(dir, String(lease.slot));
  fs.utimesSync(slotDir, oldTime, oldTime);
  const expected = broker._readOwner(path.join(slotDir, 'owner.json'));
  let warnings = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk, ...args) => { warnings += String(chunk); return true; };
  let removed;
  try {
    removed = broker._verifiedRemove(slotDir, expected);
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(swept, true, 'the deterministic sweeper must run after rename and before verification');
  assert.equal(removed, true, 'the fresh tombstone container protects the matching owner until deletion');
  assert.equal(fs.existsSync(slotDir), false);
  assert.equal(warnings, '', 'a protected lease must not be reported as displaced');
});

test('leftover .claim-*/.dead-* staging entries older than 60s are swept on the next claim attempt', async () => {
  const dir = makeTmp.makeTmpDir();
  fs.mkdirSync(dir, { recursive: true });
  const staleClaim = path.join(dir, '.claim-stale123');
  const staleDead = path.join(dir, '.dead-9999-abc');
  const freshClaim = path.join(dir, '.claim-fresh456');
  fs.mkdirSync(staleClaim);
  fs.mkdirSync(staleDead);
  fs.mkdirSync(freshClaim);
  const oldTime = new Date(Date.now() - 120_000);
  fs.utimesSync(staleClaim, oldTime, oldTime);
  fs.utimesSync(staleDead, oldTime, oldTime);
 // freshClaim keeps its just-created mtime -- must survive the sweep.
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill() });
  const lease = await broker.acquire({ phase: 'p' }); // triggers _sweepStaleStaging via _claimDir
  assert.equal(fs.existsSync(staleClaim), false, 'a 60s+ old .claim-* must be swept');
  assert.equal(fs.existsSync(staleDead), false, 'a 60s+ old .dead-* must be swept');
  assert.equal(fs.existsSync(freshClaim), true, 'a fresh .claim-* must NOT be swept');
  lease.release();
});

// A transient readFileSync error (the
// review's scenario: EMFILE while ~60 node processes are open) used to read as
// `null` == "no owner" == reapable -- so a runner would reap a LIVE sibling's
// slot out from under it and re-claim it, handing the same port block to two
// processes. `_readOwner` now returns the UNREADABLE sentinel for anything but
// ENOENT, and neither _reapIfDead nor a claim attempt may act on it.
test('a transient read error on a slot stamp is UNREADABLE -- never reaped, never claimed', async () => {
  const dir = makeTmp.makeTmpDir();
  const deadSet = new Set([31_000, 31_001, 31_002, 31_003]);
  const since = new Date().toISOString();
  for (let n = 0; n < 4; n += 1) {
    fs.mkdirSync(path.join(dir, String(n)), { recursive: true });
    fs.writeFileSync(path.join(dir, String(n), 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: 31_000 + n, ppid: 1, worktree: '/x', phase: `dead${n}`, since })));
  }
  const slot3Owner = path.join(dir, '3', 'owner.json');
 // Every read of slot 3's stamp fails with EMFILE for the whole of this test
 // (rather than exactly once) so the assertions below are order-independent --
 // the defect is about what a broker does with a read it could not complete,
 // not about how many reads fail.
  let emfiles = 0;
  const wrapped = Object.create(fs);
  wrapped.readFileSync = (target, ...rest) => {
    if (target === slot3Owner) {
      emfiles += 1;
      const error = new Error('too many open files');
      error.code = 'EMFILE';
      throw error;
    }
    return fs.readFileSync(target, ...rest);
  };
  const broker = new S.HostSlotBroker({
    dir, capacity: 4, kill: makeTmp.killWithDead(deadSet), fs: wrapped, pollMs: 5, cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    owner: { pid: 31_999, ppid: 1, worktree: '/x', phase: 'claimant' },
  });
 // The decision-level proof: the stamp reads as UNREADABLE, and the reaper refuses it.
  assert.equal(broker._readOwner(slot3Owner), S.UNREADABLE);
  assert.equal(emfiles, 1, 'that read must have hit the injected EMFILE');
  assert.equal(broker._reapIfDead(path.join(dir, '3')), false, 'an unreadable stamp is never reapable');
  assert.equal(fs.existsSync(slot3Owner), true, 'the live sibling\'s slot dir must survive');
  const stillThere = makeTmp.readOwner(slot3Owner);
  assert.equal(stillThere.pid, 31_003, 'and must still carry the sibling\'s own stamp, not this broker\'s');

 // And the grant-level proof: whatever this broker claims, it is one of the
 // three dead-but-READABLE slots, never the unreadable one.
  const lease = await broker.acquire({ phase: 'claimant' });
  assert.notEqual(lease.slot, 3, 'slot 3 was never readable, so it must never have been reaped and claimed');
  lease.release();
});

// _verifiedRemove returns false for any
// non-ENOENT renameSync failure (EBUSY/EACCES, a read-only TMPDIR), but the
// held-slot entry used to be dropped anyway -- leaving a slot dir on disk
// stamped with this still-alive pid, unreclaimable by _reapIfDead for up to
// maxLeaseAgeMs and no longer tracked by anyone who could retry.
test('a failed removal keeps the slot in held() -- a later release retries and succeeds', async () => {
  const dir = makeTmp.makeTmpDir();
  let failuresLeft = 1;
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    if (failuresLeft > 0 && /^\d+$/.test(path.basename(from)) && path.basename(to) === 'lease' && path.basename(path.dirname(to)).startsWith('.dead-')) {
      failuresLeft -= 1;
      const error = new Error('resource busy');
      error.code = 'EBUSY';
      throw error;
    }
    return fs.renameSync(from, to);
  };
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), fs: wrapped, owner: { pid: 80, ppid: 1, worktree: '/x', phase: 'p' } });
  const lease = await broker.acquire({ phase: 'p' });
  const slotDir = path.join(dir, String(lease.slot));
  lease.release();
  assert.equal(failuresLeft, 0, 'the injected EBUSY must have been consumed by the first release');
  assert.equal(broker.held(), 1, 'a removal that failed must keep the slot tracked so a later release retries it');
  assert.equal(fs.existsSync(slotDir), true, 'the slot dir is still on disk, still stamped with this live pid');
  lease.release();
  assert.equal(broker.held(), 0, 'the retry succeeded');
  assert.equal(fs.existsSync(slotDir), false);
});

test('inspect() lists holders with alive', async () => {
  const dir = makeTmp.makeTmpDir();
  const broker = new S.HostSlotBroker({ dir, capacity: 2, kill: makeTmp.alwaysAliveKill(), owner: { pid: process.pid, ppid: process.ppid, worktree: '/x', phase: 'inspect-me' } });
  const lease = await broker.acquire({ phase: 'inspect-me' });
  const rows = S.HostSlotBroker.inspect(dir);
  const row = rows.find((r) => r.slot === lease.slot);
  assert.ok(row, 'expected the held slot in inspect() output');
  assert.equal(row.pid, process.pid);
  assert.equal(row.phase, 'inspect-me');
  assert.equal(row.alive, true);
  lease.release();
  const rowsAfter = S.HostSlotBroker.inspect(dir);
  assert.equal(rowsAfter.find((r) => r.slot === lease.slot), undefined);
});

test('inspect() ignores tokens/ and stray non-numeric entries', async () => {
  const dir = makeTmp.makeTmpDir();
  fs.mkdirSync(path.join(dir, 'tokens', 'browser'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tokens', 'browser', 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: process.pid, ppid: 1, since: new Date().toISOString() })));
  fs.mkdirSync(path.join(dir, '.claim-stray'));
  const rows = S.HostSlotBroker.inspect(dir);
  assert.equal(rows.length, 0);
});

test('static foreignTestProcesses delegates to test-host-sample (shape check, no real ps dependency)', () => {
  const result = S.HostSlotBroker.foreignTestProcesses({
    execSync: () => 'PID PPID COMMAND\n1 0 /sbin/launchd\n',
    exclude: new Set(),
  });
  assert.equal(typeof result.count, 'number');
});


test('default memory budget is min(16 GiB, totalmem/4); a 3 GiB browser vector fits, an over-budget request is refused', async () => {
  const expected = Math.min(16 * 1024 ** 3, Math.floor(os.totalmem() / 4));
  const broker = new S.HostSlotBroker({ dir: makeTmp.makeTmpDir(), capacity: 8, kill: makeTmp.alwaysAliveKill() });
  assert.equal(broker.memoryBudgetBytes, expected);
  const threeGiB = 3 * 1024 ** 3;
  if (expected >= threeGiB) {
    const lease = await broker.acquire({ resource: { cpuSlots: 3, memoryBytes: threeGiB } });
    assert.equal(lease.slots.length, 3);
    lease.release();
  }
  await assert.rejects(broker.acquire({ resource: { cpuSlots: 1, memoryBytes: expected + 1 } }), /exceeds budget/);
});

test('memory budget rejects oversize resource requests', async () => {
  const broker = new S.HostSlotBroker({ dir: makeTmp.makeTmpDir(), capacity: 2, memoryBudgetBytes: 100, defaultMemoryBytes: 50, kill: makeTmp.alwaysAliveKill() });
  await assert.rejects(broker.acquire({ resource: { cpuSlots: 1, memoryBytes: 101 } }), /exceeds budget/);
  const lease = await broker.acquire({ resource: { cpuSlots: 1, memoryBytes: 100 } });
  assert.equal(lease.slot >= 0, true);
  lease.release();
});


test('vector CPU reservation is atomic and releases every physical slot', async () => {
  const dir = makeTmp.makeTmpDir();
  const a = new S.HostSlotBroker({ dir, capacity: 2, memoryBudgetBytes: 100, defaultMemoryBytes: 50, kill: makeTmp.alwaysAliveKill(), owner: { pid: 9001, ppid: 1, worktree: '/a' } });
  const lease = await a.acquire({ resource: { cpuSlots: 2, memoryBytes: 100 } });
  assert.equal(lease.slots.length, 2);
  assert.equal(a.held(), 2);
  lease.release();
  assert.equal(a.held(), 0);
});


test('a memory-blocked second broker holds no CPU slot and abort leaves the first vector intact', async () => {
  const dir = makeTmp.makeTmpDir();
  const common = { dir, capacity: 2, memoryBudgetBytes: 100, defaultMemoryBytes: 50, kill: makeTmp.alwaysAliveKill() };
  const first = new S.HostSlotBroker({ ...common, owner: { pid: 9101, ppid: 1, worktree: '/first' } });
  const second = new S.HostSlotBroker({ ...common, owner: { pid: 9102, ppid: 1, worktree: '/second' } });
  const lease = await first.acquire({ resource: { cpuSlots: 1, memoryBytes: 100 } });
  const controller = new AbortController();
  const queued = second.acquire({ resource: { cpuSlots: 1, memoryBytes: 100 }, signal: controller.signal });
  await Promise.resolve();
  assert.equal(second.held(), 0, 'memory wait must not retain a partial CPU lease');
  controller.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  assert.equal(second.held(), 0);
  assert.equal(first.held(), 1);
  lease.release();
  assert.equal(first.held(), 0);
});

test('an exclusive-token wait aborts without retaining CPU slots', async () => {
  const dir = makeTmp.makeTmpDir();
  const common = { dir, capacity: 2, memoryBudgetBytes: 200, defaultMemoryBytes: 50, kill: makeTmp.alwaysAliveKill() };
  const first = new S.HostSlotBroker({ ...common, owner: { pid: 9201, ppid: 1, worktree: '/first' } });
  const second = new S.HostSlotBroker({ ...common, owner: { pid: 9202, ppid: 1, worktree: '/second' } });
  const held = await first.acquire({ exclusive: 'platform-service', resource: { cpuSlots: 1, memoryBytes: 50 } });
  const controller = new AbortController();
  const queued = second.acquire({ exclusive: 'platform-service', resource: { cpuSlots: 1, memoryBytes: 50 }, signal: controller.signal });
  await Promise.resolve();
  controller.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  assert.equal(second.held(), 0, 'exclusive wait must roll back its CPU vector');
  held.release();
});


test('resource admission charges a CPU vector once and acquireUpTo cannot bypass RAM', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({ dir, capacity: 3, memoryBudgetBytes: 100, defaultMemoryBytes: 60, kill: makeTmp.alwaysAliveKill(), cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1 });
  const vector = await broker.acquire({ resource: { cpuSlots: 2, memoryBytes: 100 } });
  assert.equal(broker._memoryUsed(), 100);
  assert.equal(broker._tryClaimOne('cannot-grow'), null);
  assert.equal(broker.held(), 2);
  vector.release();
  const grant = await broker.acquireUpTo(3);
  assert.equal(grant.granted, 1, 'the same memory gate applies to opportunistic width');
  assert.equal(broker._memoryUsed(), 60);
  grant.release();
});

test('exclusive contention owns no physical CPU or memory while waiting', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const common = { dir, capacity: 3, memoryBudgetBytes: 100, defaultMemoryBytes: 30, kill: makeTmp.alwaysAliveKill() };
  const first = new S.HostSlotBroker({ ...common, owner: { pid: 9301 } });
  const second = new S.HostSlotBroker({ ...common, owner: { pid: 9302 } });
  const held = await first.acquire({ exclusive: 'platform-service' });
  let reachedWait;
  const waiting = new Promise((resolve) => { reachedWait = resolve; });
  const originalSleep = second._sleep.bind(second);
  second._sleep = (ms, signal) => { reachedWait(); return originalSleep(ms, signal); };
  const controller = new AbortController();
  const queued = second.acquire({ exclusive: 'platform-service', signal: controller.signal });
  await waiting;
  assert.equal(fs.readdirSync(dir).filter((name) => /^\d+$/.test(name)).length, 1);
  assert.equal(second._memoryUsed(), 30);
  controller.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  assert.equal(first.held(), 1);
  held.release();
});

test('dead memory stamps are reaped before admission and wait has a fake-clock bound', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 0;
  const common = { dir, capacity: 2, memoryBudgetBytes: 100, defaultMemoryBytes: 100, now: () => now };
  fs.mkdirSync(path.join(dir, '0'));
  fs.writeFileSync(path.join(dir, '0', 'owner.json'), JSON.stringify(makeTmp.scoped({ pid: 9401, since: new Date(0).toISOString() })));
  const first = new S.HostSlotBroker({ ...common, owner: { pid: 9402 }, kill: makeTmp.killWithDead(new Set([9401])) });
  const held = await first.acquire();
  assert.equal(first._memoryUsed(), 100);
  const blocked = new S.HostSlotBroker({ ...common, owner: { pid: 9403 }, kill: makeTmp.alwaysAliveKill(), admissionTimeoutMs: 10 });
  blocked._sleep = async () => { now += 3; };
  await assert.rejects(blocked.acquire(), { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT' });
  assert.equal(blocked.held(), 0);
  assert.equal(first.held(), 1);
  held.release();
});

test('a failed vector release releases other slots and retries only the remaining slot', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let failPath;
  const wrapped = Object.create(fs);
  wrapped.renameSync = (from, to) => {
    if (from === failPath && path.basename(to) === 'lease' && path.basename(path.dirname(to)).startsWith('.dead-')) {
      failPath = null; const error = new Error('busy'); error.code = 'EBUSY'; throw error;
    }
    return fs.renameSync(from, to);
  };
  const broker = new S.HostSlotBroker({ dir, capacity: 3, fs: wrapped, kill: makeTmp.alwaysAliveKill() });
  const lease = await broker.acquire({ resource: { cpuSlots: 3, memoryBytes: 300 } });
  failPath = path.join(dir, String(lease.slots[0]));
  assert.equal(lease.release(), false);
  assert.equal(broker.held(), 1);
  assert.equal(fs.readdirSync(dir).filter((name) => /^\d+$/.test(name)).length, 1);
  assert.equal(lease.release(), true);
  assert.equal(broker.held(), 0);
});
// ─── PID-namespace ownership of physical reservations ───
// Every case below injects its own scope reader, so the verdict is the same on a macOS
// host (platform:<platform> domain) and inside a Linux PID namespace.
const FOREIGN_PID_SCOPE = 'linux:foreign-boot:pid:[9999]';
const pidScopeOf = (value) => () => value;

test('owner-record identity includes the PID domain', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({ dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), pidScope: pidScopeOf(makeTmp.SCOPE) });
  const base = { pid: 4242, ppid: 1, since: 'claim-instant', delegationNonce: 'n', requestId: 'r' };
  assert.equal(broker._ownerRecordsEqual({ ...base, pidScope: makeTmp.SCOPE }, { ...base, pidScope: makeTmp.SCOPE }), true);
  assert.equal(broker._ownerRecordsEqual({ ...base, pidScope: makeTmp.SCOPE }, { ...base, pidScope: FOREIGN_PID_SCOPE }),
    false, 'the same numeric PID in another namespace is never the same claim');
  assert.equal(broker._ownerRecordsEqual({ ...base, pidScope: null }, { ...base, pidScope: null }), true,
    'two unscoped legacy rows compare exactly as before (the non-Linux legacy path)');
  assert.equal(broker._ownerRecordsEqual({ ...base, pidScope: null }, { ...base, pidScope: makeTmp.SCOPE }), false,
    'an unscoped row is not this observer\'s own record');
  assert.equal(broker._ownerRecordsEqual({ ...base, pidScope: makeTmp.SCOPE }, { ...base }), false);
});

test('an unobservable own scope refuses claim and admission before any filesystem mutation', async (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = new S.HostSlotBroker({
    dir, capacity: 1, kill: makeTmp.alwaysAliveKill(), pollMs: 1, cpus: makeTmp.alwaysIdleCpus(), sampleMs: 1,
    pidScope: pidScopeOf(null),
  });
  assert.equal(broker.currentPidScope, null, 'an unreadable/malformed read is UNKNOWN, never a guess');
  const snapshot = () => fs.readdirSync(dir, { recursive: true }).sort();
  const before = snapshot();
  const isPidScopeUnknown = (error) => error.code === 'TEST_RESOURCE_ADMISSION_PID_SCOPE_UNKNOWN';
  assert.throws(() => broker._claimDir(path.join(dir, '0'), broker._ownerSnapshot('p', { cpuSlots: 1, memoryBytes: 1 })), isPidScopeUnknown);
  assert.throws(() => broker._withAdmissionLock('p', broker._resourceRequest({}), () => { throw new Error('fn must never run'); }), isPidScopeUnknown);
  await assert.rejects(broker.acquire({ phase: 'p' }), isPidScopeUnknown, 'a fresh admission refuses rather than stamping an uncleanable record');
  assert.deepEqual(snapshot(), before, 'no slot, stamp, staging or queue file was written');
  assert.equal(S.isAdmissionError({ code: 'TEST_RESOURCE_ADMISSION_PID_SCOPE_UNKNOWN' }), true, 'runners already classify it as an admission failure');
 // The refusal is about THIS process's own scope: a broker that can observe its domain
 // (even a fake one) is unaffected.
  const observing = new S.HostSlotBroker({ dir: makeTmp.makeTmpDir(), capacity: 1, kill: makeTmp.alwaysAliveKill(), pidScope: pidScopeOf(makeTmp.SCOPE) });
  const lease = await observing.acquire({ phase: 'p' });
  assert.equal(observing.held(), 1);
  lease.release();
});

test('inspect reports the recorded pidScope and keeps alive null for an uncomparable row', (t) => {
  const dir = makeTmp.makeTmpDir(); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 // An INJECTED Linux observer domain, so "no scope" and "null scope" are uncomparable on
 // this project's macOS host exactly as they are inside a Linux PID namespace.
  const observer = 'linux:observer-boot:pid:[4026533000]';
  makeTmp.writeStampedSlot(dir, 0, { pid: 8601, ppid: 1, worktree: '/own', phase: 'p', since: new Date().toISOString(), pidScope: observer });
  makeTmp.writeStampedSlot(dir, 1, { pid: 8602, ppid: 1, worktree: '/foreign', phase: 'p', since: new Date().toISOString(), pidScope: FOREIGN_PID_SCOPE });
  makeTmp.writeStampedSlot(dir, 2, { pid: 8603, ppid: 1, worktree: '/legacy', phase: 'p', since: new Date().toISOString(), pidScope: null });
  const rows = S.HostSlotBroker.inspect(dir, { pidScope: pidScopeOf(observer) });
  assert.deepEqual(rows.map((row) => row.slot), [0, 1, 2]);
  assert.equal(rows[0].pidScope, observer);
  assert.equal(typeof rows[0].alive, 'boolean', 'a comparable row still reports a real liveness verdict');
  assert.equal(rows[1].pidScope, FOREIGN_PID_SCOPE);
  assert.equal(rows[1].alive, null, 'a foreign row is UNKNOWN, never "dead"');
  assert.equal(rows[2].alive, null, 'an explicitly null scope is UNKNOWN too');
  const holders = new S.HostSlotBroker({ dir, capacity: 3, kill: makeTmp.alwaysAliveKill(), pidScope: pidScopeOf(observer) })._listHoldersDetailed();
  assert.equal(holders.dead, 0, 'the wait line never reports an uncomparable holder as dead');
  assert.ok(holders.holders.includes('(unknown)'), `holder text names the uncertainty: ${holders.holders}`);
});
