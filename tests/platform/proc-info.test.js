'use strict';

// packages/shared/platform/proc-info.js.
//
// Every system call is injected: the parsers are fed the real tools' output shapes, and the two
// entry points are checked against the exact program and arguments each platform uses.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');

const procInfo = require('../../packages/shared/platform/proc-info.js');

function enoent() {
  return Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
}

const PS_OUTPUT = [
  '    1     0 Mon Nov 18 09:00:00 2026 /sbin/init',
  '   10     1 Mon Nov 18 09:00:01 2026 /usr/bin/node /app/server.js --port 45432',
  '   11    10 Mon Nov 18 09:00:02 2026 /usr/bin/node /app/worker.js',
  '   12    11 Mon Nov 18 09:00:03 2026 /usr/bin/node /app/grandchild.js',
  '   13     1 Mon Nov 18 09:00:04 2026 /usr/bin/node /app/unrelated.js',
  '',
].join('\n');

const CIM_OUTPUT = JSON.stringify([
  { ProcessId: 10, ParentProcessId: 1, Start: 1763456401000, ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe', CommandLine: '"C:\\Program Files\\nodejs\\node.exe" C:\\apps\\memda\\server.js' },
  { ProcessId: 11, ParentProcessId: 10, Start: null, ExecutablePath: null, CommandLine: null },
]);

test('LISTEN_SCRIPT reads the windowless port from the environment, and the CIM query names its columns', () => {
  assert.match(procInfo.LISTEN_SCRIPT, /Get-NetTCPConnection -State Listen -LocalPort \$env:MEMDA_PORT/);
  assert.match(procInfo.CIM_SCRIPT, /Get-CimInstance Win32_Process/);
  assert.match(procInfo.CIM_SCRIPT, /ExecutablePath,CommandLine \| ConvertTo-Json -Compress/);
});

test('parsePsOutput reads pid, ppid, the five lstart fields and the command line', () => {
  const rows = procInfo.parsePsOutput(PS_OUTPUT);
  assert.equal(rows.length, 5);
  assert.deepEqual(rows[1], {
    pid: 10,
    ppid: 1,
    startTimeMs: Date.parse('Mon Nov 18 09:00:01 2026'),
    exe: '/usr/bin/node',
    command: '/usr/bin/node /app/server.js --port 45432',
  });
  assert.deepEqual(procInfo.parsePsOutput(''), []);
  assert.deepEqual(procInfo.parsePsOutput('garbage\n'), []);
  const unparseable = procInfo.parsePsOutput('   7   1 Nonsense 0 0 0 0 /bin/x');
  assert.equal(unparseable[0].startTimeMs, null);
});

test('parseCimOutput reads one row per process and tolerates a single object or no output', () => {
  const rows = procInfo.parseCimOutput(CIM_OUTPUT);
  assert.deepEqual(rows[0], {
    pid: 10,
    ppid: 1,
    startTimeMs: 1763456401000,
    exe: 'C:\\Program Files\\nodejs\\node.exe',
    command: '"C:\\Program Files\\nodejs\\node.exe" C:\\apps\\memda\\server.js',
  });
  assert.deepEqual(rows[1], { pid: 11, ppid: 10, startTimeMs: null, exe: null, command: null });
  assert.equal(procInfo.parseCimOutput(JSON.stringify({ ProcessId: 5, ParentProcessId: 1 })).length, 1);
  assert.deepEqual(procInfo.parseCimOutput(''), []);
  assert.deepEqual(procInfo.parseCimOutput('not json'), []);
});

test('parseSsOutput reads the port column and every pid on the matching rows', () => {
  const text = [
    'LISTEN 0 128 127.0.0.1:45432 0.0.0.0:* users:(("node",pid=4242,fd=20))',
    'LISTEN 0 128 127.0.0.1:3456 0.0.0.0:* users:(("node",pid=7,fd=1))',
    'LISTEN 0 511 [::]:45432 [::]:* users:(("node",pid=4243,fd=21))',
  ].join('\n');
  assert.deepEqual(procInfo.parseSsOutput(text, 45432), [4242, 4243]);
  assert.deepEqual(procInfo.parseSsOutput(text, 9999), []);
  assert.deepEqual(procInfo.parseSsOutput('', 45432), []);
});

test('listProcesses runs ps on linux and the CIM query through powershell.exe on win32', async () => {
  const seen = [];
  const run = async (file, args, options) => {
    seen.push({ file, args, options });
    return { stdout: file === 'powershell.exe' ? CIM_OUTPUT : PS_OUTPUT };
  };
  const linux = await procInfo.listProcesses({ platform: 'linux', run, timeoutMs: 500 });
  assert.equal(seen[0].file, 'ps');
  assert.deepEqual(seen[0].args, ['-axo', 'pid=,ppid=,lstart=,command=']);
  assert.deepEqual(seen[0].options, { timeout: 500 });
  assert.equal(linux.length, 5);

  seen.length = 0;
  const win = await procInfo.listProcesses({ platform: 'win32', run });
  assert.equal(seen[0].file, 'powershell.exe');
  assert.deepEqual(seen[0].args, ['-NoProfile', '-NonInteractive', '-Command', procInfo.CIM_SCRIPT]);
  assert.equal(seen[0].options.windowsHide, true);
  assert.equal(seen[0].options.timeout, 10_000);
  assert.equal(win[0].exe, 'C:\\Program Files\\nodejs\\node.exe');
});

test('listeningPids uses lsof on darwin, ss on linux and Get-NetTCPConnection on win32', async () => {
  const seen = [];
  const run = async (file, args, options) => {
    seen.push({ file, args, options });
    if (file === 'lsof') return { stdout: '4242\n4242\n99\n' };
    if (file === 'ss') return { stdout: 'LISTEN 0 128 127.0.0.1:45432 0.0.0.0:* users:(("node",pid=4242,fd=20))\nLISTEN 0 128 127.0.0.1:3456 0.0.0.0:* users:(("node",pid=7,fd=1))\n' };
    return { stdout: '4242\r\n' };
  };
  assert.deepEqual(await procInfo.listeningPids(45432, { platform: 'darwin', run }), [4242, 99]);
  assert.deepEqual(seen[0].args, ['-tiTCP:45432', '-sTCP:LISTEN', '-nP']);
  assert.deepEqual(await procInfo.listeningPids(45432, { platform: 'linux', run }), [4242]);
  assert.deepEqual(seen[1].args, ['-ltnpH']);
  assert.deepEqual(await procInfo.listeningPids(45432, { platform: 'win32', run, env: { PATH: 'C:\\Windows' } }), [4242]);
  assert.equal(seen[2].file, 'powershell.exe');
  assert.equal(seen[2].options.env.MEMDA_PORT, '45432');
  assert.equal(seen[2].options.windowsHide, true);
});

test('descendantsOf walks the whole tree from one inventory read', async () => {
  let calls = 0;
  const run = async () => { calls += 1; return { stdout: PS_OUTPUT }; };
  assert.deepEqual(await procInfo.descendantsOf(10, { platform: 'linux', run }), [11, 12]);
  assert.deepEqual(await procInfo.descendantsOf(99, { platform: 'linux', run }), []);
  assert.equal(calls, 2, 'one ps read per call');
});

test('capabilitiesOfProcInfo says what each platform can answer', () => {
  assert.deepEqual(procInfo.capabilitiesOfProcInfo({ platform: 'win32' }), { cwd: false, openFiles: false, pgid: false });
  assert.deepEqual(procInfo.capabilitiesOfProcInfo({ platform: 'linux' }), { cwd: true, openFiles: true, pgid: true });
  assert.deepEqual(procInfo.capabilitiesOfProcInfo({ platform: 'darwin' }), { cwd: true, openFiles: true, pgid: true });
});

test('parseLinuxStat cuts at the last parenthesis and reads state, cpu ticks and start ticks', () => {
  // A comm with a space and a ')' of its own: the fields after the LAST ')' are what count.
  const line = '4242 (node (worker) x) S 1 4242 4242 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 11 0 9000 1000 50 18446744073709551615';
  assert.deepEqual(procInfo.parseLinuxStat(line), { stat: 'S', cpuTicks: 300, startTicks: 9000 });
  assert.equal(procInfo.parseLinuxStat('not a stat line'), null);
  assert.equal(procInfo.parseLinuxStat(''), null);
});

test('processState reads /proc on linux with no child process, asks ps once on darwin, and answers empty on win32', async () => {
  const reads = [];
  const ran = [];
  const run = async (file, args, options) => { ran.push({ file, args, options }); return { stdout: ' R+   12.5\n' }; };
  // starttime 0 ticks and 0 cpu ticks: a valid reading whose lifetime-average share is 0.
  const readFile = async (file) => { reads.push(file); return '77 (agent) R 1 77 77 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0 1000 50'; };
  assert.deepEqual(await procInfo.processState(77, { platform: 'linux', readFile, run }), { stat: 'R', cpuPct: 0 });
  assert.deepEqual(reads, ['/proc/77/stat']);
  assert.equal(ran.length, 0, 'linux reads /proc directly, never forks');

  assert.deepEqual(await procInfo.processState(77, { platform: 'darwin', readFile, run }), { stat: 'R+', cpuPct: 12.5 });
  assert.equal(ran[0].file, 'ps');
  assert.deepEqual(ran[0].args, ['-o', 'stat=,pcpu=', '-p', '77']);

  assert.deepEqual(await procInfo.processState(77, { platform: 'win32', readFile, run }), { stat: '', cpuPct: 0 });
  assert.equal(reads.length, 1, 'win32 has no /proc to read');
  assert.equal(ran.length, 1, 'win32 runs nothing');
});

test('processState never throws: a collected pid, a garbage stat line or a bad pid is an empty reading', async () => {
  const gone = async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; };
  assert.deepEqual(await procInfo.processState(77, { platform: 'linux', readFile: gone }), { stat: '', cpuPct: 0 });
  assert.deepEqual(await procInfo.processState(77, { platform: 'linux', readFile: async () => 'garbage' }), { stat: '', cpuPct: 0 });
  assert.deepEqual(await procInfo.processState(0, { platform: 'linux', readFile: gone }), { stat: '', cpuPct: 0 });
  assert.deepEqual(await procInfo.processState('x', { platform: 'win32' }), { stat: '', cpuPct: 0 });
});

test('processGroupId reads field 5 of the stat line on linux, asks ps elsewhere, and is unsupported on win32', async () => {
  const stat = '77 (a (b) c) S 1 4242 4242 0 -1 0';
  assert.deepEqual(await procInfo.processGroupId(77, { platform: 'linux', readFile: async () => stat }), { ok: true, pgid: 4242, reason: null });
  const ran = [];
  const run = async (file, args) => { ran.push({ file, args }); return { stdout: ' 4243\n' }; };
  const darwin = await procInfo.processGroupId(77, { platform: 'darwin', run });
  assert.equal(darwin.ok, true);
  assert.equal(darwin.pgid, 4243);
  assert.deepEqual(ran[0], { file: 'ps', args: ['-o', 'pgid=', '-p', '77'] });
  const win = await procInfo.processGroupId(77, { platform: 'win32' });
  assert.equal(win.ok, false);
  assert.equal(win.reason, 'unsupported');
});

// ── readProcessFacts ─────────────────────────────────
// readProcessFacts — one other process's `{uid, ppid, argv, cwd, startTime}` for the ext: lead
// evidence check. `startTime` is an OPAQUE exact token (`ticks:<n>` / `lstart:<s>`),
// or null when the field cannot be read — never a fabricated value.

test('readProcessFacts parses the linux kernel entries through the injected reads and reads starttime (token 19)', async () => {
  const files = {
    '/procfs/77/status': 'Name:\tnode\nUid:\t1000\t1000\t1000\t1000\n',
    // A comm with a space and a ')' of its own: the fields after the LAST ')' are what count, so
    // token 1 is ppid (42) and token 19 is starttime (9000 ticks, never epoch ms).
    '/procfs/77/stat': '77 (node (worker)) S 42 77 77 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 11 0 9000 1000 50',
    '/procfs/77/cmdline': 'node\u0000/app/server.js\u0000',
  };
  const readFile = async (p) => {
    if (files[p] === undefined) throw enoent();
    return files[p];
  };
  const readlink = async (p) => {
    if (p !== '/procfs/77/cwd') throw enoent();
    return '/app';
  };
  const facts = await procInfo.readProcessFacts(77, { platform: 'linux', readFile, readlink, procRoot: '/procfs' });
  assert.deepEqual(facts, { uid: 1000, ppid: 42, argv: ['node', '/app/server.js'], cwd: '/app', startTime: 'ticks:9000' });
  // A stat line too short for field 22 has no starttime -> null (an unreadable field is never invented).
  const short = await procInfo.readProcessFacts(78, {
    platform: 'linux', procRoot: '/procfs',
    readFile: async (p) => (p === '/procfs/78/status' ? 'Uid:\t1000\t1000\t1000\t1000\n' : p === '/procfs/78/stat' ? '78 (node) S 42 77 77 0 -1 0 0 0 0' : p === '/procfs/78/cmdline' ? 'node\u0000' : (() => { throw enoent(); })()),
    readlink: async () => '/app',
  });
  assert.equal(short.startTime, null);
  // A vanished pid (ENOENT on `status`) is null, never a fabricated row.
  assert.equal(await procInfo.readProcessFacts(77, { platform: 'linux', readFile: async () => { throw enoent(); }, procRoot: '/procfs' }), null);
});

test('readProcessFacts reads this process\'s own facts on linux and null for a vanished pid', { skip: process.platform !== 'linux' }, async () => {
  const facts = await procInfo.readProcessFacts(process.pid, { platform: 'linux' });
  assert.equal(facts.uid, process.getuid());
  assert.equal(facts.ppid, process.ppid);
  assert.ok(Array.isArray(facts.argv) && facts.argv.length >= 1);
  assert.equal(facts.cwd, fs.realpathSync(process.cwd()));
  assert.match(facts.startTime, /^ticks:\d+$/, 'a live linux pid reads its own starttime token');
  const pidMax = Number(fs.readFileSync('/proc/sys/kernel/pid_max', 'utf8').trim());
  assert.equal(await procInfo.readProcessFacts(pidMax + 1, { platform: 'linux' }), null);
});

test('readProcessFacts asks ps once (uid, ppid, lstart, args) and lsof once on darwin, and is null when ps prints no row', async () => {
  const seen = [];
  const run = async (file, args, options) => {
    seen.push({ file, args, options });
    if (file === 'ps') return { stdout: '   501     1 Mon Nov 18 09:00:01 2026 /usr/bin/node /app/server.js --port 1\n' };
    return { stdout: 'p4242\nfcwd\nn/srv/fixture-app\n' };
  };
  const facts = await procInfo.readProcessFacts(4242, { platform: 'darwin', run });
  assert.deepEqual(facts, {
    uid: 501,
    ppid: 1,
    argv: ['/usr/bin/node', '/app/server.js', '--port', '1'],
    cwd: '/srv/fixture-app',
    startTime: `lstart:${Math.floor(Date.parse('Mon Nov 18 09:00:01 2026') / 1000)}`,
  });
  assert.equal(seen[0].file, 'ps');
  assert.deepEqual(seen[0].args, ['-o', 'uid=,ppid=,lstart=,args=', '-p', '4242']);
  // LC_ALL=C pins ps's own month/day spellings so `Date.parse` reads the same start time on every host.
  assert.equal(seen[0].options.env.LC_ALL, 'C');
  assert.equal(seen[1].file, 'lsof');
  assert.deepEqual(seen[1].args, ['-a', '-p', '4242', '-d', 'cwd', '-Fn']);
  // No ps row -> no facts at all (a vanished pid, never a row with invented fields).
  assert.equal(await procInfo.readProcessFacts(999, { platform: 'darwin', run: async () => ({ stdout: '' }) }), null);
  // An unparseable lstart column still yields facts, but startTime is null.
  const bad = await procInfo.readProcessFacts(999, {
    platform: 'darwin',
    run: async (file) => (file === 'ps'
      ? { stdout: '   501     1 Nonsense 0 0 0 0 /bin/x\n' }
      : { stdout: 'p999\nfcwd\nn/tmp\n' }),
  });
  assert.equal(bad.startTime, null);
});

// ── The synchronous start-time token, for the stdio proxy's sync caller hook ─────
// Same token shape as `readProcessFacts().startTime`; the syscalls live HERE (the seam), never in a
// caller. Every read is injected, so nothing touches the real process table.

test('readProcessStartTimeSync reads /proc/<pid>/stat field 22 on linux, through the injected read', () => {
  const stat = '77 (node (worker)) S 42 77 77 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 11 0 9000 1000 50';
  const readFileSync = (p) => { assert.equal(p, '/proc/77/stat'); return stat; };
  assert.equal(procInfo.readProcessStartTimeSync(77, { platform: 'linux', readFileSync }), 'ticks:9000');
  // A stat line too short for field 22 -> null.
  assert.equal(procInfo.readProcessStartTimeSync(77, { platform: 'linux', readFileSync: () => '77 (node) S 42 77 77 0 -1 0 0 0 0' }), null);
  // A throwing read (a collected pid / unreadable entry) -> null, never a throw.
  assert.equal(procInfo.readProcessStartTimeSync(77, { platform: 'linux', readFileSync: () => { throw enoent(); } }), null);
});

test('readProcessStartTimeSync asks ps -o lstart= once on darwin, and answers null elsewhere / for a bad pid', () => {
  const seen = [];
  const execFileSync = (file, args, options) => { seen.push({ file, args, options }); return 'Mon Nov 18 09:00:01 2026\n'; };
  assert.equal(
    procInfo.readProcessStartTimeSync(4242, { platform: 'darwin', execFileSync }),
    `lstart:${Math.floor(Date.parse('Mon Nov 18 09:00:01 2026') / 1000)}`,
  );
  assert.deepEqual(seen[0].file, 'ps');
  assert.deepEqual(seen[0].args, ['-o', 'lstart=', '-p', '4242']);
  assert.equal(seen[0].options.env.LC_ALL, 'C');
  // An unparseable ps line -> null.
  assert.equal(procInfo.readProcessStartTimeSync(4242, { platform: 'darwin', execFileSync: () => 'nonsense\n' }), null);
  // win32 has no token; a non-pid has none either (and neither ever forks).
  let ran = 0;
  const never = () => { ran += 1; return ''; };
  assert.equal(procInfo.readProcessStartTimeSync(77, { platform: 'win32', execFileSync: never, readFileSync: never }), null);
  assert.equal(procInfo.readProcessStartTimeSync(0, { platform: 'linux', readFileSync: never }), null);
  assert.equal(procInfo.readProcessStartTimeSync('x', { platform: 'linux', readFileSync: never }), null);
  assert.equal(ran, 0, 'a non-pid or an unsupported platform performs no read');
});

// The ASYNC twin (usage-journal orphan recovery checks other pids inside an async loop) and the Linux
// boot id that disambiguates a `ticks:` token across boots. Same injection discipline as the sync reader.
test('readProcessStartTime answers the same token shape asynchronously, null for a gone pid', async () => {
  const stat = '77 (node (worker)) S 42 77 77 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 11 0 9000 1000 50';
  const readFile = async (p) => { assert.equal(p, '/proc/77/stat'); return stat; };
  assert.equal(await procInfo.readProcessStartTime(77, { platform: 'linux', readFile }), 'ticks:9000');
  assert.equal(await procInfo.readProcessStartTime(77, { platform: 'linux', readFile: async () => { throw enoent(); } }), null);
  const seen = [];
  const run = async (file, args, options) => { seen.push({ file, args, options }); return { stdout: 'Mon Nov 18 09:00:01 2026\n' }; };
  assert.equal(
    await procInfo.readProcessStartTime(4242, { platform: 'darwin', run }),
    `lstart:${Math.floor(Date.parse('Mon Nov 18 09:00:01 2026') / 1000)}`,
  );
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].file, seen[0].args], ['ps', ['-o', 'lstart=', '-p', '4242']]);
  assert.equal(seen[0].options.env.LC_ALL, 'C');
  // ps exits 1 for a vanished pid: no token, never a throw.
  assert.equal(await procInfo.readProcessStartTime(4242, { platform: 'darwin', run: async () => { throw Object.assign(new Error('exit 1'), { code: 1 }); } }), null);
  let ran = 0;
  const never = async () => { ran += 1; return { stdout: '' }; };
  assert.equal(await procInfo.readProcessStartTime(77, { platform: 'win32', run: never, readFile: never }), null);
  assert.equal(await procInfo.readProcessStartTime(0, { platform: 'linux', readFile: never }), null);
  assert.equal(ran, 0);
});

test('readBootIdSync reads the Linux boot id and is null elsewhere or when unreadable', () => {
  const id = '11111111-1111-1111-1111-111111111111';
  const readFileSync = (p) => { assert.equal(p, '/proc/sys/kernel/random/boot_id'); return `${id}\n`; };
  assert.equal(procInfo.readBootIdSync({ platform: 'linux', readFileSync }), id);
  assert.equal(procInfo.readBootIdSync({ platform: 'linux', readFileSync: () => { throw enoent(); } }), null);
  assert.equal(procInfo.readBootIdSync({ platform: 'linux', readFileSync: () => 'not a boot id!' }), null);
  assert.equal(procInfo.readBootIdSync({ platform: 'darwin', readFileSync: () => { throw new Error('never read'); } }), null);
  // win32 has no /proc/sys/kernel/random/boot_id: null, and the injected read is never reached.
  let wsReads = 0;
  const neverRead = () => { wsReads += 1; throw new Error('win32 has no boot id'); };
  assert.equal(procInfo.readBootIdSync({ platform: 'win32', readFileSync: neverRead }), null);
  assert.equal(wsReads, 0, 'win32 performs no /proc read');
});

test('readProcessFacts refuses an unsupported platform and a non-pid', async () => {
  await assert.rejects(
    procInfo.readProcessFacts(77, { platform: 'win32' }),
    (error) => error.code === 'platform_unsupported',
  );
  assert.equal(await procInfo.readProcessFacts('x', { platform: 'linux' }), null);
  assert.equal(await procInfo.readProcessFacts(-1, { platform: 'linux' }), null);
});

// The darwin peer readers and the bring-your-own-launcher entries. Each is fed a fake runner or
// launcher, so no real ps or lsof starts.
test('parseLsofFieldPids keeps only p<pid> field lines, once each', () => {
  assert.deepEqual(procInfo.parseLsofFieldPids('p4101\nf12\np4102\nnoise\np4101\n'), [4101, 4102]);
  assert.deepEqual(procInfo.parseLsofFieldPids(''), []);
});

test('tcpPeerPid asks lsof for the established loopback port and skips the excluded pid', async () => {
  const calls = [];
  const run = async (program, args) => {
    calls.push([program, args]);
    return { stdout: 'p4100\np4101\n' };
  };
  assert.equal(await procInfo.tcpPeerPid(49152, { run, excludePid: 4100 }), 4101);
  assert.deepEqual(calls, [['lsof', ['-nP', '-iTCP@127.0.0.1:49152', '-sTCP:ESTABLISHED', '-Fp']]]);
  assert.equal(await procInfo.tcpPeerPid(49152, { run: async () => ({ stdout: 'p4100\n' }), excludePid: 4100 }), null);
});

test('processParentPidDarwin reads ps ppid= and refuses anything but a positive integer', async () => {
  const calls = [];
  const run = async (program, args) => {
    calls.push([program, args]);
    return { stdout: '  4100\n' };
  };
  assert.equal(await procInfo.processParentPidDarwin(4101, { run }), 4100);
  assert.deepEqual(calls, [['ps', ['-o', 'ppid=', '-p', '4101']]]);
  assert.equal(await procInfo.processParentPidDarwin(4101, { run: async () => ({ stdout: '0\n' }) }), null);
  assert.equal(await procInfo.processParentPidDarwin(4101, { run: async () => ({ stdout: '' }) }), null);
  await assert.rejects(procInfo.processParentPidDarwin(4101, {
    run: async () => { throw new Error('launch failed'); },
  }), /launch failed/);
});

test('launchPs and launchLsof pass args, options and an optional callback to the caller launcher', () => {
  const seen = [];
  const launch = (...args) => { seen.push(args); return 'child-a'; };
  const callback = () => {};
  assert.equal(procInfo.launchPs(launch, ['-o', 'pid='], { timeout: 5 }), 'child-a');
  assert.equal(procInfo.launchLsof(launch, ['-Fp'], { timeout: 5 }, callback), 'child-a');
  assert.deepEqual(seen, [
    ['ps', ['-o', 'pid='], { timeout: 5 }],
    ['lsof', ['-Fp'], { timeout: 5 }, callback],
  ]);
});
