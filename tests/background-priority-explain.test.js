'use strict';
// `node tools/background-priority.js --explain [--pid N]` prints
// the CPU record -- { pid, nice, cgroup, scopeCpuWeight, cpuControllerEnabled, landingRole, note }.
//
// The record answers WHERE a pid is ranked, not just its nice: nice only orders threads inside one
// cgroup, while two scopes are ranked by their cgroup v2 `cpu.weight`. The proc/sys roots are
// injectable, so every case here reads a SYNTHETIC fixture tree under a private temp dir and never
// the host: no process is spawned, nothing is reniced, and no real cgroup is consulted.
//
// The fixtures are synthetic (design-guardrail placeholders): a made-up scope path under a made-up
// slice, the cgroup v2 default weight 100, and a made-up pid.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { explainPriority, main, resolveTarget, DEFAULT_PROC_ROOT, DEFAULT_SYS_ROOT, DEFAULT_BACKGROUND_NICE, DEFAULT_BACKGROUND_NICE_YIELD } = require('../tools/background-priority');

const PID = 4242;
const SCOPE = '/user.slice/example.scope';

// A `node:os` stand-in: `platform()`/`getPriority` are read through the injected object, so the
// darwin branch and a failed niceness read are reachable without a real host. No setPriority is
// offered: `explainPriority` never renicess anything.
function fakeOs({ platform = 'linux', nice = 10, getPriorityError = null } = {}) {
  return {
    platform: () => platform,
    getPriority() {
      if (getPriorityError) throw getPriorityError;
      return nice;
    },
  };
}

// A synthetic proc/sys fixture: `<root>/proc/<pid>/cgroup` names SCOPE, `<root>/sys/<scope>/cpu.weight`
// holds `weight`, and the scope's PARENT holds `subtree` in `cgroup.subtree_control`. `omit*` drops a
// file to exercise the unreadable paths.
function makeFixture({ weight = '100', subtree = 'cpu memory', omitCgroup = false, omitWeight = false, omitSubtree = false, cgroupLine = `0::${SCOPE}` } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-priority-explain-'));
  const procRoot = path.join(root, 'proc');
  const sysRoot = path.join(root, 'sys');
  if (!omitCgroup) {
    fs.mkdirSync(path.join(procRoot, String(PID)), { recursive: true });
    fs.writeFileSync(path.join(procRoot, String(PID), 'cgroup'), `${cgroupLine}\n`);
  }
  fs.mkdirSync(path.join(sysRoot, SCOPE), { recursive: true });
  if (!omitWeight) fs.writeFileSync(path.join(sysRoot, SCOPE, 'cpu.weight'), `${weight}\n`);
  if (!omitSubtree) fs.writeFileSync(path.join(sysRoot, path.dirname(SCOPE), 'cgroup.subtree_control'), `${subtree}\n`);
  return { root, procRoot, sysRoot, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

// ── The linux record ─────────────────────────────────────────────────────────────────────

test('a linux pid is reported with its scope, cpu.weight 100 and cpu delegated', (t) => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);
  const record = explainPriority({ pid: PID, os: fakeOs(), procRoot: fixture.procRoot, sysRoot: fixture.sysRoot, env: { LAND_JOB_KIND: 'verifier' } });
  assert.equal(record.pid, PID);
  assert.equal(record.nice, 10);
  assert.equal(record.cgroup, SCOPE);
  assert.equal(record.scopeCpuWeight, 100);
  assert.equal(record.cpuControllerEnabled, true);
  assert.equal(record.landingRole, 'verifier');
  assert.equal(typeof record.note, 'string');
  assert.ok(record.note.length > 0, 'the record explains the ranking rule');
  // Exactly the seven declared keys.
  assert.deepEqual(Object.keys(record).sort(),
    ['cgroup', 'cpuControllerEnabled', 'landingRole', 'nice', 'note', 'pid', 'scopeCpuWeight']);
});

test('a simulated darwin platform reports nulls for the cgroup facts', (t) => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);
  const record = explainPriority({ pid: PID, os: fakeOs({ platform: 'darwin', nice: 0 }), procRoot: fixture.procRoot, sysRoot: fixture.sysRoot, env: {} });
  assert.equal(record.cgroup, null);
  assert.equal(record.scopeCpuWeight, null);
  assert.equal(record.cpuControllerEnabled, null);
  assert.equal(record.nice, 0, 'nice is still read where the platform offers it');
  assert.equal(record.pid, PID);
});

// ── unlisted shapes ─────────────────────────────────────────────────────────────────────────────

test('explain: an unreadable cgroup file reports nulls (never a guess)', (t) => {
  const fixture = makeFixture({ omitCgroup: true });
  t.after(fixture.cleanup);
  const record = explainPriority({ pid: PID, os: fakeOs(), procRoot: fixture.procRoot, sysRoot: fixture.sysRoot, env: {} });
  assert.equal(record.cgroup, null);
  assert.equal(record.scopeCpuWeight, null);
  assert.equal(record.cpuControllerEnabled, null);
});

test('explain: a scope with no cpu.weight reports scopeCpuWeight null but still reads the delegation', (t) => {
  const fixture = makeFixture({ omitWeight: true });
  t.after(fixture.cleanup);
  const record = explainPriority({ pid: PID, os: fakeOs(), procRoot: fixture.procRoot, sysRoot: fixture.sysRoot, env: {} });
  assert.equal(record.cgroup, SCOPE);
  assert.equal(record.scopeCpuWeight, null);
  assert.equal(record.cpuControllerEnabled, true);
});

test('explain: a parent subtree_control without cpu reports cpuControllerEnabled false', (t) => {
  const fixture = makeFixture({ subtree: 'memory pids' });
  t.after(fixture.cleanup);
  const record = explainPriority({ pid: PID, os: fakeOs(), procRoot: fixture.procRoot, sysRoot: fixture.sysRoot, env: {} });
  assert.equal(record.cpuControllerEnabled, false);
});

test('explain: a missing parent subtree_control reports cpuControllerEnabled null (unknown, not false)', (t) => {
  const fixture = makeFixture({ omitSubtree: true });
  t.after(fixture.cleanup);
  const record = explainPriority({ pid: PID, os: fakeOs(), procRoot: fixture.procRoot, sysRoot: fixture.sysRoot, env: {} });
  assert.equal(record.cpuControllerEnabled, null);
});

test('explain: a getPriority failure (an exited pid) reports nice null, never throws', (t) => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);
  const gone = Object.assign(new Error('no such process'), { code: 'ESRCH' });
  const record = explainPriority({ pid: PID, os: fakeOs({ getPriorityError: gone }), procRoot: fixture.procRoot, sysRoot: fixture.sysRoot, env: {} });
  assert.equal(record.nice, null);
  assert.equal(record.cgroup, SCOPE, 'the cgroup facts are still read');
});

test('explain: only the 0:: (unified) line is the scope, and the root scope reads as "/"', (t) => {
  const mixed = makeFixture({ cgroupLine: '2::/legacy/ignored\n0::/user.slice/example.scope' });
  t.after(mixed.cleanup);
  assert.equal(explainPriority({ pid: PID, os: fakeOs(), procRoot: mixed.procRoot, sysRoot: mixed.sysRoot, env: {} }).cgroup, SCOPE);

  const root = makeFixture({ cgroupLine: '0::' });
  t.after(root.cleanup);
  assert.equal(explainPriority({ pid: PID, os: fakeOs(), procRoot: root.procRoot, sysRoot: root.sysRoot, env: {} }).cgroup, '/');
});

// ── the CLI ─────────────────────────────────────────────────────────────────────────────────────

// Capture process.stdout.write for the duration of `run`, so the real stream is never touched.
function captureStdout(run) {
  const original = process.stdout.write;
  let out = '';
  process.stdout.write = (chunk) => { out += chunk; return true; };
  try {
    const code = run();
    return { code, out };
  } finally {
    process.stdout.write = original;
  }
}

test('CLI: --explain prints the JSON record and exits 0 without changing anything', (t) => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);
  const { code, out } = captureStdout(() => main(['--explain', '--pid', String(PID)], { os: fakeOs(), procRoot: fixture.procRoot, sysRoot: fixture.sysRoot, env: {} }));
  assert.equal(code, 0);
  const record = JSON.parse(out);
  assert.equal(record.cgroup, SCOPE);
  assert.equal(record.scopeCpuWeight, 100);
  assert.equal(record.cpuControllerEnabled, true);
});

test('CLI: --explain with no --pid explains THIS process (its own pid)', (t) => {
  const fixture = makeFixture();
  t.after(fixture.cleanup);
  const { code, out } = captureStdout(() => main(['--explain'], { os: fakeOs(), procRoot: fixture.procRoot, sysRoot: fixture.sysRoot, env: {} }));
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).pid, process.pid);
});

test('CLI: without --explain the lowering path is unchanged (still no stdout, still exits 0)', () => {
  const calls = [];
  const os = { platform: () => 'linux', getPriority: () => 0, setPriority: (pid, to) => calls.push([pid, to]) };
  const { code, out } = captureStdout(() => main(['--pid', '4242'], { os, env: {} }));
  assert.equal(code, 0);
  assert.equal(out, '', 'the lowering path prints nothing');
  assert.deepEqual(calls, [[4242, DEFAULT_BACKGROUND_NICE_YIELD]]);
});

// ── The nice targets are untouched ───────────────────────────────────────────────────────

// The DEFAULT roots are part of the contract: a pid's process map names the scope RELATIVE TO THE
// CGROUP MOUNT, so the weight lives under `/sys/fs/cgroup`, never under bare `/sys`. Reading the
// wrong default silently reports nulls on a host that does delegate cpu -- this pins it.
test('the default roots are /proc and the cgroup v2 mount /sys/fs/cgroup', () => {
  assert.equal(DEFAULT_PROC_ROOT, '/proc');
  assert.equal(DEFAULT_SYS_ROOT, '/sys/fs/cgroup');
});

test('the nice targets and defaults are unchanged by --explain', () => {
  assert.equal(DEFAULT_BACKGROUND_NICE, 10);
  assert.equal(DEFAULT_BACKGROUND_NICE_YIELD, 15);
  assert.equal(resolveTarget({ LAND_JOB_KIND: 'verifier' }), 10);
  assert.equal(resolveTarget({}), 15);
});
