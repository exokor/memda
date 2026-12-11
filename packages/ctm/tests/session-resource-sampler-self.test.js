'use strict';

// The self-resource sampler.
// Footprint sampling is now ONE batched, non-suspending `/usr/bin/footprint` read that
// covers every pid -- the main server process included -- in a single spawn per sweep. The
// per-pid rationing that only existed because measuring suspended the target is gone: the
// 4-wide pool with its `CTM_FOOTPRINT_SAMPLE_CONCURRENCY` knob, and the 5-minute
// self-pid TTL (`SELF_FOOTPRINT_SAMPLE_TTL_MS`), which
// rationed the costliest single `vmmap` target down to a 5-minute cadence. This file now
// proves the replacement invariant: ONE TTL for every pid, `selfPid` included.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  SessionResourceSampler,
  FOOTPRINT_SAMPLE_TTL_MS,
  parseProcessTable,
  rollupProcessRoots,
  splitAgentDescendantRows,
} = require('../lib/session-resource-sampler');
const { parseCpuTimeMs } = require('../lib/session-cpu-time');
const { stripComments } = require('../../../tools/lib/lint-mask');

const SELF_PID = 4242;
const OTHER_PID = 5151;

function makeExecRecorder() {
  const calls = [];
  const exec = async (command, args) => {
    if (command === '/usr/bin/footprint') {
      const pids = args.slice(3).map(Number);
      calls.push(...pids);
      fs.writeFileSync(args[2], JSON.stringify({
        unit: 'byte',
        'bytes per unit': 1,
        processes: pids.map(pid => ({ pid, footprint: Math.round(123.4 * 1048576) })),
      }));
      return { stdout: '' };
    }
    return { stdout: '' };
  };
  return { exec, calls };
}

test('one TTL for every pid, selfPid included -- no surviving self-only long TTL', async () => {
  const { exec, calls } = makeExecRecorder();
  let now = 0;
  const sampler = new SessionResourceSampler({
    exec,
    now: () => now,
    platform: 'darwin',
    selfPid: SELF_PID,
  });

  // 20 minutes of 60s sweeps, each sampling the self pid and one session pid through
  // sampleFootprintMB (the same path the sweep's sampleFootprintSnapshots -> sampleFootprints
  // fan-out uses).
  const totalSweeps = 20;
  for (let sweep = 0; sweep < totalSweeps; sweep += 1) {
    now = sweep * 60_000;
    await sampler.sampleFootprintMB(SELF_PID);
    await sampler.sampleFootprintMB(OTHER_PID);
  }

  assert.ok(FOOTPRINT_SAMPLE_TTL_MS < 60_000, 'sanity: default TTL is shorter than the sweep cadence used in this test');
  assert.equal(calls.filter(pid => pid === SELF_PID).length, totalSweeps, 'the self pid re-samples on the same 15s TTL as everyone else');
  assert.equal(calls.filter(pid => pid === OTHER_PID).length, totalSweeps, 'a session pid re-samples once per 60s sweep tick');
});

test('between samples inside the TTL, sampleFootprintMB(selfPid) serves the cached value, never null', async () => {
  const { exec, calls } = makeExecRecorder();
  let now = 0;
  const sampler = new SessionResourceSampler({
    exec,
    now: () => now,
    platform: 'darwin',
    selfPid: SELF_PID,
  });

  const first = await sampler.sampleFootprintMB(SELF_PID);
  assert.equal(first, 123.4);

  // Inside the one TTL every pid shares: the cached number comes back, with no second spawn.
  now += FOOTPRINT_SAMPLE_TTL_MS - 1_000;
  const cached = await sampler.sampleFootprintMB(SELF_PID);
  assert.equal(cached, 123.4);
  assert.notEqual(cached, null);
  assert.equal(calls.length, 1, 'the cached self sample costs no spawn at all');
});

// ---- session-status-truth: cumulative CPU time over the session process tree -------------

test('parseCpuTimeMs: SS.ss, MM:SS.ss, HH:MM:SS, D-HH:MM:SS; garbage is 0, never NaN', () => {
  assert.equal(parseCpuTimeMs('0.50'), 500);
  assert.equal(parseCpuTimeMs('54:22.81'), (54 * 60 + 22.81) * 1000);
  assert.equal(parseCpuTimeMs('1:02:03'), (3600 + 120 + 3) * 1000);
  assert.equal(parseCpuTimeMs('2-01:00:00'), (2 * 86400 + 3600) * 1000);
  for (const bad of ['', null, undefined, 'abc', '1:2:3:4', ':30', '1::2', '-5', '1e3']) assert.equal(parseCpuTimeMs(bad), 0, String(bad));
});

test('parseProcessTable: a row that omits pgid but carries time= does not mis-bind (the $-anchor review fix)', () => {
  const [row] = parseProcessTable('1 0 23856 0.1 54:22.81\n');
  assert.deepEqual({ pid: row.pid, ppid: row.ppid, rssKB: row.rssKB, cpuPct: row.cpuPct, cpuTimeMs: row.cpuTimeMs },
    { pid: 1, ppid: 0, rssKB: 23856, cpuPct: 0.1, cpuTimeMs: (54 * 60 + 22.81) * 1000 });
  const [full] = parseProcessTable('  10  1  10  2048  1.5  0:03.25\n');
  assert.deepEqual({ pgid: full.pgid, rssKB: full.rssKB, cpuPct: full.cpuPct, cpuTimeMs: full.cpuTimeMs }, { pgid: 10, rssKB: 2048, cpuPct: 1.5, cpuTimeMs: 3250 });
  const [legacy] = parseProcessTable('10 1 10 2048 1.5\n'); // an older ps without time=
  assert.equal(legacy.cpuTimeMs, 0);
  assert.equal(legacy.cpuPct, 1.5);
});

test('rollupProcessRoots sums cpuTimeMs over the whole tree, not just the root', () => {
  const rows = parseProcessTable(['100 1 100 1024 0.0 0:01.00', '101 100 100 1024 0.0 0:02.50', '102 101 100 1024 0.0 1:00.00', '200 1 200 1024 0.0 9:00.00'].join('\n'));
  assert.equal(rollupProcessRoots(rows, [100]).cpuTimeMs, 63_500);
  assert.equal(rollupProcessRoots(rows, [100]).procCount, 3);
});

function psSampler(tables, extra = {}) {
  const calls = [];
  let i = 0;
  let now = 1_000_000;
  const sampler = new SessionResourceSampler({
    platform: 'linux', env: { CTM_DEV_INSTANCE: '0' }, now: () => now, resourceUsage: () => ({}),
    exec: async (cmd, args) => { calls.push({ cmd, args }); if (cmd === 'ps') return { stdout: tables[Math.min(i++, tables.length - 1)] }; throw new Error('no probe'); },
    ...extra,
  });
  return { sampler, calls, tick: (ms) => { now += ms; } };
}

test('both ps invocations request time=, sample() reports cpuTimeMs + per-sample cpuTimeDeltaMs', async () => {
  const t = (secs) => `100 1 100 1024 0.0 0:${String(secs).padStart(2, '0')}.00\n101 100 100 1024 0.0 0:01.00\n`;
  const { sampler, calls, tick } = psSampler([t(10), t(12), t(12)]);
  const roots = [{ id: 'a', pid: 100, pids: [100] }];
  const s1 = await sampler.sample(roots);
  assert.equal(s1.sessions[0].cpuTimeMs, 11_000);
  assert.equal(s1.sessions[0].cpuTimeDeltaMs, 0, 'first sighting baselines');
  tick(10_000);
  const s2 = await sampler.sample(roots);
  assert.equal(s2.sessions[0].cpuTimeDeltaMs, 2_000);
  assert.equal(s2.sessions[0].intervalMs, 10_000);
  assert.equal(s1.sessions[0].intervalMs, 0, 'first sighting has no comparable interval');
  tick(10_000);
  assert.equal((await sampler.sample(roots)).sessions[0].cpuTimeDeltaMs, 0);
  await sampler.sampleProcessGroup(100);
  const psCalls = calls.filter(c => c.cmd === 'ps');
  assert.ok(psCalls.length >= 4);
  for (const c of psCalls) assert.equal(c.args[1], 'pid=,ppid=,pgid=,rss=,pcpu=,time=');
});

test('cpu delta re-baselines (delta 0) on a changed agent pid or a shrunk tree total; departed sessions are pruned', async () => {
  const table = (rows) => rows.map(([pid, ppid, secs]) => `${pid} ${ppid} ${pid} 1024 0.0 0:${String(secs).padStart(2, '0')}.00`).join('\n');
  const { sampler, tick } = psSampler([
    table([[100, 1, 10], [101, 100, 10]]),
    table([[100, 1, 10]]),            // child exited: total shrank
    table([[100, 1, 15]]),
    table([[300, 1, 40]]),            // pid reuse: a different agent pid under the same session id
  ]);
  const at = (pid) => [{ id: 'a', pid, pids: [pid] }];
  await sampler.sample(at(100));
  tick(10_000);
  assert.equal((await sampler.sample(at(100))).sessions[0].cpuTimeDeltaMs, 0, 'shrunk total');
  tick(10_000);
  assert.equal((await sampler.sample(at(100))).sessions[0].cpuTimeDeltaMs, 5_000);
  tick(10_000);
  assert.equal((await sampler.sample(at(300))).sessions[0].cpuTimeDeltaMs, 0, 'pid changed');
  await sampler.sample([]);
  assert.equal(sampler._cpuPrev.size, 0);
});

test('sampleCpu: exactly one ps, no footprint/vm_stat/pressure probes; shares the delta baseline with sample(); skips while a full sample is in flight', async () => {
  const t = (secs) => `100 1 100 1024 0.0 0:${String(secs).padStart(2, '0')}.00`;
  const { sampler, calls, tick } = psSampler([t(10), t(11), t(20)]);
  const roots = [{ id: 'a', pid: 100, pids: [100] }];
  await sampler.sample(roots);
  const before = calls.length;
  tick(10_000);
  const out = await sampler.sampleCpu(roots);
  assert.equal(calls.length - before, 1);
  assert.equal(calls[calls.length - 1].cmd, 'ps');
  assert.deepEqual({ id: out[0].id, cpuTimeMs: out[0].cpuTimeMs, cpuTimeDeltaMs: out[0].cpuTimeDeltaMs }, { id: 'a', cpuTimeMs: 11_000, cpuTimeDeltaMs: 1_000 });
  assert.equal(sampler.cpuDue(10_000), false);
  tick(10_000);
  assert.equal(sampler.cpuDue(10_000), true);
  assert.equal((await sampler.sampleCpu(roots))[0].cpuTimeDeltaMs, 9_000);
  sampler.inFlight = Promise.resolve();
  assert.equal(await sampler.sampleCpu(roots), null);
  sampler.inFlight = null;
});

test('a PTY host pid that is a resource root counts for rss/proc but not for the cpu roll-up when cpuPids names the agent tree only', async () => {
  // agent 100 (with child 101) idle; PTY host 900 burns CPU repainting for a viewer.
  const t = (agent, host) => `100 1 100 1024 0.0 0:${String(agent).padStart(2, '0')}.00\n101 100 100 1024 0.0 0:00.00\n900 1 900 2048 0.0 0:${String(host).padStart(2, '0')}.00\n`;
  const { sampler, tick } = psSampler([t(10, 10), t(10, 20), t(10, 30), t(10, 40)]);
  const roots = [{ id: 'a', pid: 100, pids: [100, 900], cpuPids: [100] }];
  const first = await sampler.sample(roots);
  assert.equal(first.sessions[0].procCount, 3, 'memory roll-up still includes the host');
  tick(10_000);
  const full = await sampler.sample(roots);
  assert.equal(full.sessions[0].cpuTimeDeltaMs, 0, 'host CPU is not agent CPU (full sweep)');
  tick(10_000);
  const fast = await sampler.sampleCpu(roots);
  assert.equal(fast[0].cpuTimeDeltaMs, 0, 'host CPU is not agent CPU (fast lane)');
  const old = psSampler([t(10, 10), t(10, 20)]);
  const legacy = [{ id: 'b', pid: 100, pids: [100, 900] }];
  await old.sampler.sample(legacy);
  old.tick(10_000);
  assert.equal((await old.sampler.sample(legacy)).sessions[0].cpuTimeDeltaMs, 10_000, 'roots without cpuPids keep the old behaviour');
});

test('descendantGroupLeaderCount counts descendants that lead their own process group (measured tree)', () => {
  const P = 4053;
  const row = (pid, ppid, pgid) => ({ pid, ppid, pgid, rssKB: 1024, cpuPct: 0, cpuTimeMs: 0 });
  const withShell = [row(P, 1, P), row(5001, P, P) /* caffeinate */, row(5002, P, 5002) /* zsh wrapper */, row(5003, 5002, 5002) /* sleep */, row(9, 1, 9) /* unrelated leader */];
  const a = splitAgentDescendantRows(withShell, P);
  assert.equal(a.descendantProcCount, 3);
  assert.equal(a.descendantGroupLeaderCount, 1, 'only the zsh wrapper leads its group; the agent itself and unrelated rows do not count');
  const noShell = splitAgentDescendantRows([row(P, 1, P), row(5001, P, P)], P);
  assert.equal(noShell.descendantGroupLeaderCount, 0);
});

// ---- The pre-signal descendant
// census and the post-kill survivor census. The audit that
// used to ask only "which rows share the agent's pgid?" is structurally blind to a Claude Code
// background shell: it is a /bin/zsh child of the agent that leads its OWN process group, and the
// gate/git-commit trees under it inherit that other pgid.

function psTableSampler(table) {
  const calls = [];
  const sampler = new SessionResourceSampler({
    platform: 'darwin',
    exec: async (cmd, args) => { calls.push({ cmd, args }); return { stdout: table }; },
  });
  return { sampler, calls };
}

// agent 100; 101 is the background shell leading its own group (pgid 101); 102 shares the
// agent's group; 103 is a grandchild under 101 (still pgid 101); 200 is unrelated.
const PARK_TREE_TABLE = [
  '100 1 100 1024 0.0 0:00.10',
  '101 100 101 2048 0.0 0:00.10',
  '102 100 100 3072 0.5 0:00.20',
  '103 101 101 4096 0.0 0:00.30',
  '200 1 200 512 0.0 0:00.05',
].join('\n');

test('splitAgentDescendantRows names the pids the walk visited, agent excluded', () => {
  const split = splitAgentDescendantRows(parseProcessTable(PARK_TREE_TABLE), 100);
  assert.deepEqual([...split.descendantPids].sort((a, b) => a - b), [101, 102, 103]);
  assert.equal(split.descendantProcCount, 3);
  assert.equal(split.descendantGroupLeaderCount, 1, 'only the background shell leads its own group');
});

test('sampleProcessGroup names pre-signal descendants that outlived the pgid rollup', async () => {
  // post-kill: every pgid-100 row is gone (the agent and its same-group child both died); the
  // background shell 101 and its child 103 were reparented to 1 and kept pgid 101.
  const table = [
    '101 1 101 2048 0.0 0:00.10',
    '103 1 101 4096 0.0 0:00.30',
    '200 1 200 512 0.0 0:00.05',
  ].join('\n');
  const { sampler, calls } = psTableSampler(table);
  const group = await sampler.sampleProcessGroup(100, [101, 102, 103]);
  assert.equal(group.procCount, 2);
  assert.deepEqual(group.pids, [101, 103]);
  assert.deepEqual(group.survivorPids, [101, 103]);
  assert.equal(group.rssMB, 6, '(2048 + 4096) KiB');
  assert.equal(calls.length, 1, 'exactly one ps read');
});

test('no survivors => the no-argument result, unchanged', async () => {
  const { sampler } = psTableSampler('200 1 200 512 0.0 0:00.05');
  const withBefore = await sampler.sampleProcessGroup(100, [101, 102, 103]);
  const without = await sampler.sampleProcessGroup(100);
  assert.deepEqual(withBefore, without);
  assert.equal('survivorPids' in withBefore, false, 'no survivors => no survivorPids key at all');
});

test('sampleDescendants is one ps read and returns the agent pid + its descendant pid set', async () => {
  const { sampler, calls } = psTableSampler(PARK_TREE_TABLE);
  const out = await sampler.sampleDescendants(100);
  assert.equal(out.agentPid, 100);
  assert.deepEqual([...out.descendantPids].sort((a, b) => a - b), [101, 102, 103]);
  assert.equal(out.descendantGroupLeaderCount, 1);
  assert.equal(calls.length, 1, 'exactly one ps read');
  assert.equal(calls[0].cmd, '/bin/ps');
});

// Contract: no product code may name a tool that SUSPENDS the process it inspects.
// `vmmap --summary <pid>` froze live agent CLIs, the PTY host and the server 0.6-8.1 s per
// sweep; `leaks`, `heap` and `malloc_history` are the same class.
// Comments are stripped first (prose explaining the ban must not trip it), then a QUOTED bare
// name or path is a hit -- `spawn('/usr/bin/vmmap', …)` matches, "polls ps for vmmap" does not.

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SCAN_ROOTS = [
  'packages/ctm/lib',
  'packages/ctm/workers',
  'packages/ctm/bin',
  'packages/ctm/server.js',
  'packages/agent/lib',
  'packages/agent/bin',
  'bin',
];
const SUSPENDING_INSPECTOR = /['"`](?:\/usr\/bin\/)?(?:vmmap|leaks|heap|malloc_history)['"`]/;

// An entry is `{ file, reason }` with a REAL reason string: a file that names a tool without
// running it against a live pid. Never loosen SUSPENDING_INSPECTOR, and never widen an entry
// to a directory: the whole point is that a live-pid call cannot come back in unremarked.
const ALLOWED = [
  { file: 'packages/ctm/bin/measure-sweep-stall.js', reason: 'observer: matches `vmmap` as a ps process NAME to prove a dev instance spawns none (design); never runs it' },
  { file: 'tools/export.js', reason: "report: `'leaks'` is the name of its own OSS-leak report section (`export report leaks`); it never spawns any process inspector" },
];

function walk(absDir, relDir, files) {
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    // `/tests` covers tests/ and tests-integration/ (-integration starts with /tests);
    // symlinked dirs are neither isDirectory() nor isFile() here, so they are skipped.
    if (entry.name === 'node_modules' || rel.includes('/tests')) continue;
    if (entry.isDirectory()) walk(path.join(absDir, entry.name), rel, files);
    else if (entry.isFile() && entry.name.endsWith('.js')) files.push(rel);
  }
  return files;
}

function collectFiles() {
  const files = [];
  for (const rel of SCAN_ROOTS) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    if (fs.statSync(abs).isFile()) files.push(rel);
    else walk(abs, rel, files);
  }
  return files;
}

test('no product code names a process-suspending inspection tool', () => {
  const scanned = collectFiles();
  // Sanity: a walk that silently found nothing would make this contract vacuous.
  assert.ok(scanned.length > 100, `sanity: the scan reached ${scanned.length} files`);
  assert.ok(scanned.includes('packages/ctm/server.js'), 'sanity: server.js is in scope');
  assert.ok(
    scanned.some((rel) => rel.startsWith('packages/ctm/lib/')),
    'sanity: lib/ is in scope'
  );
  assert.equal(scanned.some((rel) => rel.includes('/tests')), false, 'sanity: test files are out of scope');

  const offenders = [];
  for (const rel of scanned) {
    if (ALLOWED.some((entry) => rel === entry.file)) continue;
    const lines = stripComments(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      if (SUSPENDING_INSPECTOR.test(line)) offenders.push(`${rel}:${index + 1}  ${line.trim()}`);
    });
  }

  assert.equal(
    offenders.length,
    0,
    [
      `${offenders.length} file(s) name a process-suspending inspection tool`,
      '(suspends the target process;',
      'use /usr/bin/footprint, which reports phys_footprint without suspending the target):',
      ...offenders,
    ].join('\n')
  );
});

// Contract (the SIGSTOP-attribution design):
// No product file may send a process-SUSPENDING signal. `_freezeLifecycleSession`
// used to `process.kill(-pgid, 'SIGSTOP')` and the giant-rollout park diversion was its last live
// caller; that whole state was deleted, and a giant park now walks the one ordinary
// SIGTERM -> parkTermGraceMs -> SIGKILL ladder. SIGTERM/SIGKILL are deliberately NOT matched:
// ending a process is the supported teardown, suspending one was the freeze this retires.
//
// Same walk, same roots and same comment-stripping as above: prose that NAMES the signal is
// not a hit, a QUOTED literal is. Never loosen SIGSTOP_LITERAL, and never widen ALLOWED to a
// directory — the whole point is that a suspension cannot come back unremarked.
const SIGSTOP_LITERAL = /['"`]SIG(?:STOP|TSTP)['"`]/;

test('no product code sends SIGSTOP/SIGTSTP to a process', () => {
  const scanned = collectFiles();
  // Sanity: a walk that silently found nothing would make this contract vacuous.
  assert.ok(scanned.length > 100, `sanity: the scan reached ${scanned.length} files`);
  assert.ok(scanned.includes('packages/ctm/server.js'), 'sanity: server.js is in scope');
  assert.ok(
    scanned.some((rel) => rel.startsWith('packages/ctm/lib/')),
    'sanity: lib/ is in scope'
  );

  const offenders = [];
  for (const rel of scanned) {
    if (ALLOWED.some((entry) => rel === entry.file)) continue;
    const lines = stripComments(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      if (SIGSTOP_LITERAL.test(line)) offenders.push(`${rel}:${index + 1}  ${line.trim()}`);
    });
  }

  assert.equal(
    offenders.length,
    0,
    [
      `${offenders.length} file(s) send a process-suspending signal`,
      '(SIGSTOP/SIGTSTP freezes a live agent CLI, its PTY host and the server itself —',
      'park through the one SIGTERM -> SIGKILL ladder in parkSession instead):',
      ...offenders,
    ].join('\n')
  );
});

test('descendantCpuTimeMs sums every descendant, excluding agent and unrelated rows', () => {
  const r = (pid, ppid, cpuTimeMs) => ({ pid, ppid, pgid: pid, rssKB: 1024, cpuPct: 0, cpuTimeMs });
  const split = splitAgentDescendantRows([r(10, 1, 5000), r(11, 10, 1000), r(12, 11, 250), r(99, 1, 9999)], 10);
  assert.equal(split.descendantCpuTimeMs, 1250);
});

test('missing/NaN cpuTimeMs sums to 0 and every prior field is unchanged', () => {
  const r = (pid, ppid, cpuTimeMs) => ({ pid, ppid, pgid: pid, rssKB: 1024, cpuPct: 0, cpuTimeMs });
  const split = splitAgentDescendantRows([r(10, 1, 0), r(11, 10, undefined), r(12, 11, NaN)], 10);
  assert.equal(split.descendantCpuTimeMs, 0);
  delete split.descendantCpuTimeMs;
  assert.deepEqual(split, {
    agentProcCount: 1, agentRssMB: 1, descendantProcCount: 2,
    descendantPids: split.descendantPids, descendantGroupLeaderCount: 2, descendantRssMB: 2,
  });
  assert.deepEqual([...split.descendantPids].sort(), [11, 12]);
});

test('sample() session row carries numeric descendantCpuTimeMs', async () => {
  const table = '100 1 100 1024 0.0 0:05.00\n101 100 100 1024 0.0 0:02.50\n102 101 100 1024 0.0 0:01.00\n';
  const { sampler } = psSampler([table]);
  const out = await sampler.sample([{ id: 'a', pid: 100, pids: [100] }]);
  assert.ok(out.sessions[0].agentProcCount > 0);
  assert.equal(out.sessions[0].descendantCpuTimeMs, 3500);
});
