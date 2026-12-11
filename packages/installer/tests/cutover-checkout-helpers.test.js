'use strict';

// The detached checkout workers the switch stops at a hand-over (lib/cutover/checkout-helpers.js):
// what counts as one of a checkout's workers, and the TERM -> KILL stop. The matching runs on synthetic
// process lists and the stop on a fake signal; one case starts a real child process to prove the
// default /proc|ps listing and process.kill path end to end.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { helperProcesses, isWorkerOf, stopCheckoutHelpers, stopCheckout, ownScope, listProcesses } = require('../lib/cutover/checkout-helpers');

const ROOT = path.join(path.sep, 'sandbox', 'ws', 'checkout');

test('a worker is a script inside a workers/ directory of THAT checkout, never a dot-dir or another checkout', () => {
  assert.equal(isWorkerOf(path.join(ROOT, 'packages', 'ctm', 'workers', 'session-host-pool-process.js'), ROOT), true);
  assert.equal(isWorkerOf(path.join(ROOT, 'agent', 'workers', 'mcp-gateway-process.cjs'), ROOT), true);
  assert.equal(isWorkerOf(path.join(ROOT, 'packages', 'ctm', 'server.js'), ROOT), false, 'the service entry is the service manager\'s job');
  assert.equal(isWorkerOf(path.join(ROOT, '.worktrees', 'gate', 'ctm', 'workers', 'x.js'), ROOT), false, 'a worktree under a dot-dir is another checkout');
  assert.equal(isWorkerOf(path.join(`${ROOT}-other`, 'ctm', 'workers', 'x.js'), ROOT), false, 'a sibling path with the same prefix');
  assert.equal(isWorkerOf(path.join(ROOT, 'ctm', 'workers', 'notes.md'), ROOT), false);
  assert.equal(isWorkerOf(path.join(ROOT, 'workers.js'), ROOT), false);
});

test('helperProcesses keeps the matching processes and never this one', () => {
  const worker = path.join(ROOT, 'ctm', 'workers', 'w.js');
  const listed = [
    { pid: 11, argv: ['node', worker] },
    { pid: 12, argv: ['node', path.join(ROOT, 'ctm', 'server.js')] },
    { pid: 13, argv: ['node', '--max-old-space-size=384', worker, '--flag'] },
    { pid: process.pid, argv: ['node', worker] },
  ];
  assert.deepEqual(helperProcesses(listed, ROOT).map((entry) => entry.pid), [11, 13]);
});

function fakeSignals({ survive = [], stubborn = [] } = {}) {
  const alive = new Set([21, 22, 23]);
  const sent = [];
  const signal = (pid, sig) => {
    if (sig === 0) {
      if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      return;
    }
    sent.push([pid, sig]);
    if (sig === 'SIGTERM' && !survive.includes(pid)) alive.delete(pid);
    if (sig === 'SIGKILL' && !stubborn.includes(pid)) alive.delete(pid);
  };
  return { signal, sent };
}

const listing = () => [21, 22, 23].map((pid) => ({ pid, argv: ['node', path.join(ROOT, 'ctm', 'workers', `w${pid}.js`)] }));

test('stopCheckoutHelpers: TERM, then KILL only what is left; survivors are reported', async () => {
  const { signal, sent } = fakeSignals({ survive: [22], stubborn: [] });
  const ok = await stopCheckoutHelpers({ listProcesses: listing, signal, sleep: async () => {}, helperStopMs: 0 }, ROOT);
  assert.deepEqual(ok.found.map((entry) => entry.pid), [21, 22, 23]);
  assert.deepEqual(ok.survivors, []);
  assert.deepEqual(sent.filter(([, sig]) => sig === 'SIGKILL'), [[22, 'SIGKILL']], 'only the TERM survivor is killed');

  const stuck = fakeSignals({ survive: [23], stubborn: [23] });
  const left = await stopCheckoutHelpers({ listProcesses: listing, signal: stuck.signal, sleep: async () => {}, helperStopMs: 0 }, ROOT);
  assert.deepEqual(left.survivors, [23]);
});

test('stopCheckoutHelpers: a dry run and an empty root signal nothing', async () => {
  const { signal, sent } = fakeSignals();
  const dry = await stopCheckoutHelpers({ dryRun: true, listProcesses: listing, signal, sleep: async () => {} }, ROOT);
  assert.equal(dry.found.length, 3);
  assert.deepEqual(sent, []);
  assert.deepEqual((await stopCheckoutHelpers({ listProcesses: listing, signal, sleep: async () => {} }, undefined)).found, []);
});

test('the default listing and signal stop a real worker of a temp checkout', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-helpers-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'ctm', 'workers', 'idle.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const child = spawn(process.execPath, [script], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch (error) { /* expected: already stopped */ } });
  const deadline = Date.now() + 5000;
  while (!helperProcesses(listProcesses({}), root).length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  const exited = new Promise((resolve) => child.once('exit', resolve));
  // The spawned child inherits THIS process's cgroup, so a real cgroup exclusion would spare it; pin the
  // caller's cgroup to a value nothing here is in, so the test exercises the real listing and kill path.
  const record = await stopCheckoutHelpers({ sleep: (ms) => new Promise((r) => setTimeout(r, ms)), helperStopMs: 3000, selfCgroup: '/user.slice/no-such-switch.scope' }, root);
  assert.deepEqual(record.found.map((entry) => entry.pid), [child.pid]);
  assert.deepEqual(record.survivors, []);
  await exited;
});

// ---- stopCheckout: the one definition of "stopped" the switch and the migrator's quiesce share ----

const SELF = 900;
const cg = (group) => `0::${group}\n`;
// A synthetic machine: the caller (900) under a shell (899), both in the caller's OWN cgroup and running
// the switch from the NEW checkout (never the legacy one); a pool worker 31 in its OWN scope with an
// agent child 32 and a scope co-member 33; a gateway worker 41 in a shared terminal cgroup (its neighbour
// 42 is not the checkout's); a resident shell 51 with its cwd in the checkout; a gate under a dot-dir
// (61) and an unrelated process (71).
function machine() {
  const alive = new Set([899, SELF, 31, 32, 33, 41, 42, 51, 61, 71]);
  const procs = () => [
    { pid: 899, ppid: 1, argv: ['bash'], cwd: ROOT, cgroup: cg('/user.slice/switch.scope') },
    { pid: SELF, ppid: 899, argv: ['node', path.join(path.sep, 'sandbox', 'ws', 'new-checkout', 'installer', 'cli', 'switch.js')], cwd: ROOT, cgroup: cg('/user.slice/switch.scope') },
    { pid: 31, ppid: 1, argv: ['node', path.join(ROOT, 'ctm', 'workers', 'session-host-pool-process.js')], cwd: ROOT, cgroup: cg('/user.slice/app.slice/ctm-host-pool-31.scope') },
    { pid: 32, ppid: 31, argv: ['agent-cli', '--resume'], cwd: '/elsewhere', cgroup: null }, // macOS shape: found by parentage alone
    { pid: 33, ppid: 1, argv: ['helper'], cwd: '/', cgroup: cg('/user.slice/app.slice/ctm-host-pool-31.scope') },
    { pid: 41, ppid: 1, argv: ['node', path.join(ROOT, 'agent', 'workers', 'mcp-gateway-process.js')], cwd: '/', cgroup: cg('/user.slice/term.scope') },
    { pid: 42, ppid: 1, argv: ['vim'], cwd: '/tmp', cgroup: cg('/user.slice/term.scope') },
    { pid: 51, ppid: 1, argv: ['zsh'], cwd: path.join(ROOT, 'docs'), cgroup: cg('/user.slice/other.scope') },
    { pid: 61, ppid: 1, argv: ['node', 'gate.js'], cwd: path.join(ROOT, '.worktrees', 'gate'), cgroup: cg('/user.slice/other.scope') },
    { pid: 71, ppid: 1, argv: ['sleep'], cwd: '/', cgroup: cg('/user.slice/other.scope') },
  ].filter(({ pid }) => alive.has(pid));
  const sent = [];
  const signal = (pid, sig) => {
    if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    if (sig === 0) return;
    sent.push(`${pid} ${sig}`);
    alive.delete(pid);
  };
  return { procs, signal, sent, alive };
}

test('ownScope is the worker\'s own `-<pid>.scope` only, never a shared cgroup', () => {
  assert.equal(ownScope({ pid: 31, cgroup: cg('/a/ctm-host-pool-31.scope') }), '/a/ctm-host-pool-31.scope');
  assert.equal(ownScope({ pid: 41, cgroup: cg('/a/term.scope') }), null);
  assert.equal(ownScope({ pid: 41, cgroup: cg('/a/ctm-host-pool-31.scope') }), null, 'another worker\'s scope is not this one\'s');
  assert.equal(ownScope({ pid: 41, cgroup: null }), null, 'macOS has no cgroup');
});

test('stopCheckout stops workers, their own scopes and descendants; reports residents; spares the caller chain', async () => {
  const m = machine();
  const ctx = { listProcesses: m.procs, signal: m.signal, sleep: async () => {}, helperStopMs: 0, selfPid: SELF, isPortFree: async () => true, portWaitMs: 0 };
  const res = await stopCheckout(ctx, ROOT, { port: 45678 });
  assert.deepEqual(res.found.map(({ pid, why }) => `${pid}:${why}`).sort(), ['31:worker', '32:descendant', '33:scope', '41:worker'].sort());
  assert.deepEqual(m.sent.sort(), ['31 SIGTERM', '32 SIGTERM', '33 SIGTERM', '41 SIGTERM'].sort(), 'the shared-cgroup neighbour, the caller and its shell are never signalled');
  assert.deepEqual(res.survivors, []);
  assert.deepEqual(res.port, { port: 45678, free: true });
  assert.deepEqual(res.residents.map(({ pid }) => pid), [51], 'the shell in the checkout is a resident; the caller chain and the dot-dir gate are not');
  assert.equal(res.stopped, false);
  assert.ok(res.reasons.some((line) => line.includes('still working inside') && line.includes('51')), res.reasons.join('; '));
});

test('stopCheckout: stopped only when no survivor, the port is free and no resident is left', async () => {
  const m = machine();
  m.alive.delete(51);
  const base = { listProcesses: m.procs, signal: m.signal, sleep: async () => {}, helperStopMs: 0, selfPid: SELF, portWaitMs: 0 };
  const ok = await stopCheckout({ ...base, isPortFree: async () => true }, ROOT, { port: 45678 });
  assert.equal(ok.stopped, true, ok.reasons.join('; '));
  assert.deepEqual(ok.reasons, []);

  const busy = await stopCheckout({ ...base, isPortFree: async () => false }, ROOT, { port: 45678 });
  assert.equal(busy.stopped, false);
  assert.deepEqual(busy.port, { port: 45678, free: false });
  assert.ok(busy.reasons.includes('port 45678 is still in use'), busy.reasons.join('; '));

  const stuck = machine();
  stuck.alive.delete(51);
  const keep = (pid, sig) => { if (!stuck.alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); if (sig !== 0 && pid !== 41) stuck.alive.delete(pid); };
  const survivor = await stopCheckout({ ...base, listProcesses: stuck.procs, signal: keep, isPortFree: async () => true }, ROOT, {});
  assert.deepEqual(survivor.survivors, [41]);
  assert.equal(survivor.stopped, false);
  assert.equal(survivor.port, null, 'no port given, none checked');
  assert.deepEqual(survivor.residents, [], 'a survivor whose cwd is outside the checkout is a survivor, not a resident');
});

test('stopCheckout: a dry run lists and signals nothing; residents can be skipped', async () => {
  const m = machine();
  const ctx = { listProcesses: m.procs, signal: m.signal, sleep: async () => {}, helperStopMs: 0, selfPid: SELF, dryRun: true, isPortFree: async () => false };
  const res = await stopCheckout(ctx, ROOT, { port: 45678 });
  assert.equal(res.stopped, null);
  assert.deepEqual(m.sent, []);
  assert.equal(res.found.length, 4);
  assert.deepEqual(res.port, { port: 45678, free: null });
  const skip = await stopCheckout({ ...ctx, dryRun: false, isPortFree: async () => true, portWaitMs: 0 }, ROOT, { residents: false });
  assert.deepEqual(skip.residents, []);
  assert.equal(skip.stopped, true, skip.reasons.join('; '));
  await assert.rejects(stopCheckout(ctx, ''), /checkout root/);
});

// Identity, never substring or name. A process whose argv holds an ABSOLUTE path inside the legacy
// checkout (outside workers/) or inside the legacy home is stopped, so is a member of its own `-<pid>.scope`
// cgroup; a path that only shares a string prefix (`<root>-other`), a dot-directory path, and a relative
// path are never matched. The caller's cgroup is pinned so the fixture table alone decides.
test('a legacy-tree process is stopped by resolved identity, never by substring or dot-dir', async () => {
  const home = path.join(path.sep, 'srv', 'fixture-home');
  const root = path.join(home, 'co');
  const homeRoot = path.join(home, 'legacy-home');
  const procs = () => [
    { pid: 101, ppid: 1, argv: ['node', path.join(root, 'scripts', 'daemon.js')], cwd: '/elsewhere', cgroup: cg('/user.slice/a.scope') },
    { pid: 102, ppid: 1, argv: ['node', path.join(homeRoot, 'data', 'writer.js')], cwd: '/', cgroup: cg('/user.slice/b.scope') },
    { pid: 103, ppid: 1, argv: ['node', path.join(root, 'scripts', 'x.js'), '--flag'], cwd: '/', cgroup: cg('/user.slice/ctm-host-103.scope') },
    { pid: 104, ppid: 1, argv: ['helper'], cwd: '/', cgroup: cg('/user.slice/ctm-host-103.scope') },
    { pid: 105, ppid: 1, argv: ['node', path.join(`${root}-other`, 'x.js')], cwd: '/', cgroup: cg('/user.slice/d.scope') },
    { pid: 106, ppid: 1, argv: ['node', path.join(root, '.worktrees', 'gate', 'x.js')], cwd: '/', cgroup: cg('/user.slice/e.scope') },
    { pid: 107, ppid: 1, argv: ['node', 'scripts/relative.js'], cwd: '/', cgroup: cg('/user.slice/f.scope') },
  ];
  const alive = new Set([101, 102, 103, 104, 105, 106, 107]);
  const sent = [];
  const signal = (pid, sig) => {
    if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    if (sig === 0) return;
    sent.push(`${pid} ${sig}`);
    alive.delete(pid);
  };
  const ctx = { listProcesses: procs, signal, sleep: async () => {}, helperStopMs: 0, selfPid: SELF, selfCgroup: '/user.slice/switch.scope', isPortFree: async () => true, portWaitMs: 0 };
  const res = await stopCheckout(ctx, root, { home: homeRoot });

  assert.deepEqual(res.found.map(({ pid, why }) => `${pid}:${why}`).sort(), ['101:tree', '102:tree', '103:tree', '104:scope'].sort());
  assert.deepEqual(sent.sort(), ['101 SIGTERM', '102 SIGTERM', '103 SIGTERM', '104 SIGTERM'].sort(), 'the prefix sibling, the dot-dir gate and the relative path are never signalled');
});

// The switch was started from inside the tree it must stop. Nothing is signalled, and the refusal
// names the offending pid and the matched ROLE, never the full argv.
test('a caller whose own chain is a legacy-tree process refuses before signalling, naming pid and role', async () => {
  const home = path.join(path.sep, 'srv', 'fixture-home');
  const root = path.join(home, 'co');
  const homeRoot = path.join(home, 'legacy-home');
  const sent = [];
  const signal = (pid, sig) => { sent.push(`${pid} ${sig}`); };

  const checkoutChain = () => [
    { pid: 700, ppid: 1, argv: ['node', path.join(root, 'installer', 'cli', 'switch.js')], cwd: root, cgroup: cg('/user.slice/switch.scope') },
    { pid: 701, ppid: 700, argv: ['bash'], cwd: root, cgroup: cg('/user.slice/switch.scope') },
  ];
  const ctx = { listProcesses: checkoutChain, signal, sleep: async () => {}, helperStopMs: 0, selfPid: 701, selfCgroup: '/user.slice/switch.scope', isPortFree: async () => true, portWaitMs: 0 };
  const res = await stopCheckout(ctx, root, { home: homeRoot });
  assert.equal(res.stopped, false);
  assert.deepEqual(res.treeRefusal, { pid: 700, role: 'checkout' });
  assert.deepEqual(res.found, [], 'nothing is a target');
  assert.deepEqual(sent, [], 'nothing is signalled');
  assert.match(res.reasons[0], /pid 700 \(checkout\)/, 'the refusal names the pid and the role');
  assert.ok(!res.reasons[0].includes('switch.js'), 'the refusal never prints the argv');

  const homeChain = () => [
    { pid: 800, ppid: 1, argv: ['bash'], cwd: '/', cgroup: cg('/user.slice/switch.scope') },
    { pid: 801, ppid: 800, argv: ['node', path.join(homeRoot, 'data', 'supervisor.js')], cwd: '/', cgroup: cg('/user.slice/switch.scope') },
  ];
  const homeRes = await stopCheckout({ ...ctx, listProcesses: homeChain, selfPid: 801 }, root, { home: homeRoot });
  assert.deepEqual(homeRes.treeRefusal, { pid: 801, role: 'home' });
});

// On Linux every process in the caller's OWN cgroup is spared, even a worker, so a shell
// that shares the switch's cgroup never has its processes stopped as if they were the checkout's.
test('the caller\'s own cgroup is spared by exact path, never by prefix', async () => {
  const procs = () => [
    { pid: 900, ppid: 1, argv: ['node', '/opt/switch.js'], cwd: '/', cgroup: cg('/user.slice/session.scope') },
    { pid: 901, ppid: 1, argv: ['node', path.join(ROOT, 'ctm', 'workers', 'w.js')], cwd: '/', cgroup: cg('/user.slice/session.scope') },
    { pid: 902, ppid: 1, argv: ['node', path.join(ROOT, 'ctm', 'workers', 'w.js')], cwd: '/', cgroup: cg('/user.slice/session.scope-extra') },
  ];
  const alive = new Set([900, 901, 902]);
  const sent = [];
  const signal = (pid, sig) => {
    if (!alive.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    if (sig === 0) return;
    sent.push(`${pid} ${sig}`);
    alive.delete(pid);
  };
  // No selfCgroup seam: the caller's cgroup is read from its own listed entry.
  const res = await stopCheckout({ listProcesses: procs, signal, sleep: async () => {}, helperStopMs: 0, selfPid: 900, isPortFree: async () => true, portWaitMs: 0 }, ROOT);
  assert.deepEqual(res.found.map(({ pid }) => pid), [902], 'the cgroup co-member is spared; a prefix-similar cgroup is not');
  assert.deepEqual(sent, ['902 SIGTERM']);
});

test('listProcesses (linux): this process is listed with its ppid, cwd and cgroup', { skip: !fs.existsSync('/proc/self/cmdline') }, () => {
  const me = listProcesses({ cwd: true }).find(({ pid }) => pid === process.pid);
  assert.ok(me, 'this process is listed');
  assert.equal(me.ppid, process.ppid);
  assert.equal(me.cwd, process.cwd());
  assert.equal(typeof me.cgroup, 'string');
});
