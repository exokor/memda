'use strict';

// Split out of tests/test-slot-broker.test.js (a frozen file: lint/file-size-freeze.json).
// The broker's leased port band (tools/test-slot-broker.js PORT_BASE) must sit below every OS ephemeral
// range, or an outbound connection that already holds a leased port makes a test server's listen()
// fail EADDRINUSE.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { HostSlotBroker, PORT_BASE, PORT_RANGE_END, PORT_BLOCK_SIZE, MAX_PORT_SLOTS } = require('../tools/test-slot-broker');

// The leased band must never overlap an OS ephemeral (auto-assigned local) port range: an outbound
// connection that already holds a leased port makes the test server's listen() fail EADDRINUSE.
// Static floors: Linux default 32768 (ip_local_port_range), macOS/Windows 49152. On Linux the LIVE
// range is read too, so a box with a customized range fails here instead of flaking in a gate.
test('the leased port band sits below every ephemeral range (static floors + the live linux range)', () => {
  const bandEnd = PORT_BASE + PORT_BLOCK_SIZE * MAX_PORT_SLOTS - 1;
  assert.equal(PORT_BASE, 30000);
  assert.ok(bandEnd <= PORT_RANGE_END, `band end ${bandEnd} must fit under PORT_RANGE_END ${PORT_RANGE_END}`);
  assert.ok(PORT_RANGE_END < 32768, 'below the linux default ephemeral floor (32768)');
  assert.ok(PORT_RANGE_END < 49152, 'below the macOS/Windows ephemeral floor (49152)');
  if (process.platform === 'linux') {
    let text = '';
    try { text = fs.readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8'); } catch { /* expected: no /proc (container) -- the static floors above still hold */ }
    const [lo, hi] = text.trim().split(/\s+/).map(Number);
    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      assert.ok(PORT_RANGE_END < lo || PORT_BASE > hi,
        `leased band ${PORT_BASE}-${PORT_RANGE_END} overlaps this host's ephemeral range ${lo}-${hi}`);
    }
  }
});

// ─── The PORT-SLOT ceiling is not the CPU ceiling ─────────────────────
//
// `HostSlotBroker` has two capacities: `this.capacity` (clamped to MAX_PORT_SLOTS = 15) is the
// ceiling for leases that bear a 64-port block, while `capacityFor({ ports: false })` lets a
// port-LESS lease (pure/filesystem/sqlite lint work) grow to the host's core count (20 here).
// Port-less grants may therefore legitimately fill the box past 15 cpu slots.
//
// The fair-queue selection in `_fairAttempt` used to judge EVERY queued row against the PORT
// capacity alone (`cpuSlots <= this.capacity - usedCpu`). With 18 port-less slots held, that
// difference went negative, so `fits()` was false for every row -- including the port-less rows
// `capacityFor()` would admit -- and because the anti-starvation `expired()` escape and the
// `selectedAt` stamp are both gated on the same `fits()`, the escape never engaged and every
// waiter read `selected for 0s` until its admission deadline.
//
// A row must be judged against the capacity of ITS OWN resource class, with port blocks
// accounted separately from cpu slots.

const tmpDirs = [];
function tmpDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `port-band-${label}-`));
  tmpDirs.push(dir);
  return dir;
}
test.after(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

// Every pid is alive: the held leases below must never be reaped, so the ONLY thing under test is
// the admission arithmetic (a dead holder would be reclaimed and the deadlock would not exist).
function liveKill() { return () => true; }

function brokerOn(dir, { pid, capacity = MAX_PORT_SLOTS, hostCores = 20 } = {}) {
  return new HostSlotBroker({
    dir,
    capacity,
    availableParallelism: () => hostCores,
    memoryBudgetBytes: 1 << 20,
    defaultMemoryBytes: 1024,
    pollMs: 1,
    sampleMs: 1,
    kill: liveKill(),
    owner: { pid, ppid: 1, worktree: `/worktree-${pid}` },
  });
}

test('a port-LESS row is admitted while port-less leases fill the host past the port-slot capacity', (t) => {
  const dir = tmpDir('deadlock'); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holder = brokerOn(dir, { pid: 5150 });
 // 18 > this.capacity (15) but < the host core ceiling (20): exactly the state the nightly saw.
  const held = holder._tryAcquireVector('hold', holder._resourceRequest({ cpuSlots: 18, ports: false }));
  assert.ok(held, 'the holder takes 18 port-less slots');
  assert.equal(holder.held(), 18);
  assert.ok(holder.held() > holder.capacity, `premise: usedCpu ${holder.held()} must exceed the port-slot capacity ${holder.capacity}`);

  const waiter = brokerOn(dir, { pid: 5151 });
  const request = waiter._resourceRequest({ cpuSlots: 1, ports: false });
  const lease = waiter._fairAttempt('portless-row', 'portless', request, null);
 // FAILS BEFORE THE FIX: fits() is `1 <= 15 - 18`, so no candidate is selected and this is null.
  assert.ok(lease, 'a port-less row is admitted against the host core ceiling (usedCpu 18 < 20), not the port-slot capacity 15');
  assert.equal(lease.resource.ports, false, 'the admitted lease keeps its port-less class');
  lease.release();
  held.release();
});

test('a port-BEARING row waits while every port block is held and is admitted once one is free', (t) => {
  const dir = tmpDir('ports'); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holder = brokerOn(dir, { pid: 5250 });
  const held = [];
  for (let i = 0; i < MAX_PORT_SLOTS; i += 1) held.push(holder._tryAcquireVector(`hold-${i}`, holder._resourceRequest({ cpuSlots: 1 })));
  assert.ok(held.every(Boolean), `the holder takes all ${MAX_PORT_SLOTS} port blocks`);
  assert.equal(holder.held(), MAX_PORT_SLOTS);

  const waiter = brokerOn(dir, { pid: 5251 });
  const request = waiter._resourceRequest({ cpuSlots: 1 }); // unclassified => port-bearing
  assert.equal(request.ports, true);
  assert.equal(waiter._fairAttempt('bear-row', 'bear', request, null), null,
    'no port block is free (15 of 15 held), so a port-bearing row waits');

  assert.equal(held[0].release(), true, 'one port block is given back');
  const lease = waiter._fairAttempt('bear-row', 'bear', request, null);
  assert.ok(lease, 'with one port block free the port-bearing row is admitted');
  assert.equal(lease.resource.ports, true);
  lease.release();
  for (const one of held) one.release();
});

// The PORT budget counts dirs BELOW this.capacity held by ANY class, not just port-bearing
// holders. A port block is pinned to the slot DIR -- a port-bearing claim can only use dirs
// 0..capacity-1 (parts/01-project-observed.js#scanForPortSlot scans exactly that range) -- so a
// port-LESS lease that sits in a low dir still occupies a port block for the class that needs one.
// An earlier count included only port-bearing holders (`current.ports += owner.resource?.ports === false ? 0: 1`),
// so port-less leases in the low range contributed 0 and a port-bearing row FIT and was selected while
// no block was free (RED evidence in the report: the fits() diagnostic below).
test('a port-BEARING row waits while port-LESS leases hold every low dir, and is admitted once one is released', (t) => {
  const dir = tmpDir('lowdirs'); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const holder = brokerOn(dir, { pid: 5350 });
 // Occupy exactly dirs 0..14 by ACQUIRING port-less slots (never by writing slot dirs): a port-less
 // acquisition scans the whole 0..capacityFor-1 range (starting above the port range), so 20
 // port-less acquisitions fill exactly dirs 0..19 -- five of them above the port range. Release those
 // five, leaving port-less leases on exactly 0..14 (usedCpu 15, usedPorts 15).
  const fill = holder.capacityFor({ ports: false });
  const all = [];
  for (let i = 0; i < fill; i += 1) all.push(holder._tryAcquireVector(`fill-${i}`, holder._resourceRequest({ cpuSlots: 1, ports: false })));
  assert.ok(all.every(Boolean), `all ${fill} port-less slots were acquired`);
  assert.equal(holder.held(), fill);
  const high = all.filter((one) => one.slot >= holder.capacity);
  assert.equal(high.length, fill - holder.capacity, 'the port-less fill wrapped into the low range exactly capacityFor-capacity times');
  for (const one of high) assert.equal(one.release(), true);
  assert.equal(holder.held(), holder.capacity, 'port-less leases now occupy exactly dirs 0..14');

  const waiter = brokerOn(dir, { pid: 5351 });
  const request = waiter._resourceRequest({ cpuSlots: 1 }); // unclassified => port-bearing
  assert.equal(request.ports, true);
  assert.equal(waiter._fairAttempt('bear-lowdirs', 'bear', request, null), null,
    'every low dir (0..14) is held, so no port block is free for a port-bearing row');
 // RED BEFORE THIS REVISION: a port-bearing row could use only dirs 0..capacity-1, so a port-less
 // holder sitting there DOES consume a port block. The earlier count included only port-bearing holders
 // (`current.ports += owner.resource?.ports === false ? 0: 1`), so usedPorts read 0, the row FIT and
 // was selected (`_lastSelection.mine` true) even though no block was free. The physical claim fails
 // either way, so the grant alone cannot tell the two rules apart -- the fits() diagnostic is the
 // observable difference, and it is what makes this assertion red against the earlier copy.
  assert.equal(waiter._lastSelection.mine, false,
    'the port-bearing row did NOT fit: every dir 0..14 it could use is held (an earlier count included only port-bearing holders)');
  assert.equal(waiter._lastSelection.selected, null, 'and no row was selected');

  const low = all.find((one) => one.slot < holder.capacity);
  assert.equal(low.release(), true, 'one low dir is given back');
  const lease = waiter._fairAttempt('bear-lowdirs', 'bear', request, null);
  assert.ok(lease, 'with one low dir free the port-bearing row is admitted');
  assert.equal(lease.resource.ports, true);
  lease.release();
  for (const one of all) if (one.slot < holder.capacity) one.release();
});

// A port-LESS acquisition scans from `capacity`, so it fills EVERY dir above the port range
// (capacity..capacityFor-1) before it wraps into 0..capacity-1 -- port blocks stay free for the
// class that needs them. Five concurrent port-less leases on one 15/20 broker take exactly 15..19;
// only the sixth spills into the port range.
test('concurrent port-less leases fill the dirs above the port range before any port dir', (t) => {
  const dir = tmpDir('highfirst'); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broker = brokerOn(dir, { pid: 5450 });
  const count = broker.capacityFor({ ports: false }) - broker.capacity; // 20 - 15 = 5 dirs above the port range
  assert.equal(count, 5, 'fixture: five dirs live above the port range (capacityFor 20, capacity 15)');
  const leases = [];
  t.after(() => { for (const lease of leases) lease.release(); });
  for (let i = 0; i < count; i += 1) {
    const lease = broker._tryAcquireVector(`high-${i}`, broker._resourceRequest({ cpuSlots: 1, ports: false }));
    assert.ok(lease, `port-less acquisition ${i} succeeded`);
    leases.push(lease);
  }
  assert.deepEqual(leases.map((lease) => lease.slot).sort((a, b) => a - b), [15, 16, 17, 18, 19], 'the five leases hold exactly the dirs above the port range');
  const spill = broker._tryAcquireVector('spill', broker._resourceRequest({ cpuSlots: 1, ports: false }));
  assert.ok(spill, 'a sixth port-less lease is still admitted');
  leases.push(spill);
  assert.ok(spill.slot < broker.capacity, `only once the high range is full does a port-less lease take a port dir (got ${spill.slot})`);
});

