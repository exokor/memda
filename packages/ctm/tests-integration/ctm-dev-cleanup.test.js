'use strict';

const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const test = require('node:test');

const cleanup = require(path.join(__dirname, '..', '..', '..', 'tools', 'ctm-dev-cleanup.js'));

test('ctm dev cleanup parses process ages and titles hidden by process.title', () => {
  assert.equal(cleanup.parseElapsedToSeconds('06-16:53:11'), 579191);
  assert.equal(cleanup.parseElapsedToSeconds('05:35:19'), 20119);
  assert.equal(cleanup.parseElapsedToSeconds('14:51'), 891);

  assert.equal(cleanup.titleKind('ctm-dev-4689'), 'ctm-dev');
  assert.equal(cleanup.titleKind('Coding Task Manager dev-4689'), 'ctm-dev');
  assert.equal(cleanup.titleKind('memda-dev-4689'), 'memda-dev');
  assert.equal(cleanup.titleKind('Memda dev-4689'), 'memda-dev');
  assert.equal(cleanup.titleKind('ctm-badge-test'), 'ctm-test');
  assert.equal(cleanup.titleKind('Coding Task Manager badge-test'), 'ctm-test');
  assert.equal(cleanup.titleKind('ctm-primary'), null);
  assert.equal(cleanup.titleKind('Coding Task Manager'), null);
  assert.equal(cleanup.commandMatchesExactPort('memda-dev-4689', null, 4690), true);
  assert.equal(cleanup.commandMatchesExactPort('Memda dev-4689', null, 4690), true);
  assert.equal(cleanup.commandMatchesExactPort('ctm-dev-3456', 3456, 3457), false);
});

test('ctm dev cleanup targets stale or orphaned dev processes but protects primary', () => {
  const procs = [
    { pid: 1, ppid: 1, command: 'ctm-primary', cpu: 3, etime: '10-00:00:00', ageSeconds: 864000 },
    { pid: 2, ppid: 1, command: 'Memda dev-4689', cpu: 0, etime: '00:00:10', ageSeconds: 10 },
    { pid: 3, ppid: 100, command: 'Coding Task Manager dev-4700', cpu: 52, etime: '01-01:00:00', ageSeconds: 90000 },
    { pid: 4, ppid: 100, command: 'Memda dev-4710', cpu: 0, etime: '00:01:00', ageSeconds: 60 },
  ];
  const details = new Map([
    [1, { ports: [3456], paths: [] }],
    [2, { ports: [4690], paths: ['/private/tmp/memda-dev-4689/memda-brain.db'] }],
    [3, { ports: [4700], paths: ['/private/tmp/memda-dev-4700/task-manager.db'] }],
    [4, { ports: [4711], paths: ['/private/tmp/memda-dev-4710/memda-brain.db'] }],
  ]);

  const result = cleanup.collectTargets(
    procs,
    { stale: true, maxAgeMin: 1440, port: null, memdaPort: null },
    details
  );

  assert.deepEqual(result.targets.map(p => p.pid).sort((a, b) => a - b), [2, 3]);
  assert.ok(result.targets.find(p => p.pid === 2).reason.includes('orphaned'));
  assert.ok(result.targets.find(p => p.pid === 3).reason.includes('older than'));
  assert.deepEqual(result.kept.map(p => p.pid).sort((a, b) => a - b), [4]);
});

test('collectTargets treats a ppid in the injected orphan-parent set as orphaned', () => {
  const procs = [{ pid: 7, ppid: 2177, command: 'Memda dev-4689', cpu: 0, etime: '00:00:10', ageSeconds: 10 }];
  const details = new Map([[7, { ports: [4690], paths: ['/tmp/memda-dev-4689/memda-brain.db'] }]]);
  const opts = { stale: true, maxAgeMin: 1440, port: null, memdaPort: null };
  const withSet = cleanup.collectTargets(procs, opts, details, new Set([1, 2177]));
  assert.deepEqual(withSet.targets.map(p => p.pid), [7]);
  assert.ok(withSet.targets[0].reason.includes('orphaned'));
  const only1 = cleanup.collectTargets(procs, opts, details, new Set([1]));
  assert.deepEqual(only1.kept.map(p => p.pid), [7]);
});

test('collectStaleDirs removes dead-port dev dirs but keeps live/protected/kept/too-new', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-purge-test-'));
  const now = Date.UTC(2026, 5, 15, 12, 0, 0); // fixed clock for deterministic ages
  const HOUR = 3600 * 1000;
  const mk = (name, ageMs) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    const t = (now - ageMs) / 1000;
    fs.utimesSync(dir, t, t);
    return dir;
  };
  try {
    mk('memda-dev-5001', 2 * HOUR);          // dead port  -> remove
    mk('memda-dev-5002', 2 * HOUR);          // live port  -> keep
    mk('memda-dev-3456', 2 * HOUR);          // protected  -> keep
    mk('ctm-render-test-5003', 2 * HOUR);    // dead port  -> remove
    mk('memda-dev-5004', 2 * HOUR);          // --keep-port -> keep
    mk('memda-dev-5005', 5);                 // too new (<30s) -> keep
    mk('memda-e2e-20260101120000', 48 * HOUR); // timestamped, old -> remove (age)
    mk('memda-e2e-20260601120000', 1 * HOUR);  // timestamped, fresh -> keep (age)
    fs.writeFileSync(path.join(root, 'memda-dev-5099'), 'x'); // a FILE, not a dir -> ignored

    const livePorts = new Set([5002]);
    const { remove, kept } = cleanup.collectStaleDirs(
      { keepPort: 5004, maxAgeMin: 24 * 60 },
      { root, now, isPortLive: (p) => livePorts.has(p) }
    );
    const base = (arr) => arr.map((x) => path.basename(x.dir)).sort();

    assert.deepEqual(base(remove), ['ctm-render-test-5003', 'memda-dev-5001', 'memda-e2e-20260101120000']);
    assert.ok(base(kept).includes('memda-dev-5002'), 'live port kept');
    assert.ok(base(kept).includes('memda-dev-3456'), 'protected port kept');
    assert.ok(base(kept).includes('memda-dev-5004'), '--keep-port kept');
    assert.ok(base(kept).includes('memda-dev-5005'), 'too-new kept');
    assert.ok(base(kept).includes('memda-e2e-20260601120000'), 'fresh timestamped kept');

    // removeDirs actually deletes only the flagged ones (inside-process fs.rmSync).
    const removed = cleanup.removeDirs(remove);
    assert.equal(removed.length, 3);
    assert.equal(fs.existsSync(path.join(root, 'memda-dev-5001')), false);
    assert.equal(fs.existsSync(path.join(root, 'memda-dev-5002')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('collectStaleDirs keeps dev dirs with active launcher markers before port bind', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-purge-marker-test-'));
  const now = Date.UTC(2026, 5, 15, 12, 0, 0);
  const HOUR = 3600 * 1000;
  const mk = (name, ageMs, marker = '') => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    if (marker) fs.writeFileSync(path.join(dir, '.ctm-dev-active'), marker);
    const t = (now - ageMs) / 1000;
    fs.utimesSync(dir, t, t);
    if (marker) fs.utimesSync(path.join(dir, '.ctm-dev-active'), t, t);
    return dir;
  };
  try {
    mk('memda-dev-5010', 2 * HOUR, 'pid=9001\nport=5010\nmode=refresh\n');
    mk('memda-dev-5011', 2 * HOUR, 'pid=9002\nport=5011\nmode=refresh\n');
    mk('memda-dev-5012', 8 * HOUR, 'pid=9003\nport=5012\nmode=refresh\n');

    const { remove, kept } = cleanup.collectStaleDirs(
      { maxAgeMin: 24 * 60 },
      {
        root,
        now,
        isPortLive: () => false,
        isPidLive: (pid) => pid === 9001,
      }
    );
    const base = (arr) => arr.map((x) => path.basename(x.dir)).sort();

    assert.deepEqual(base(remove), ['memda-dev-5012']);
    assert.deepEqual(base(kept), ['memda-dev-5010', 'memda-dev-5011']);
    assert.ok(kept.find((x) => path.basename(x.dir) === 'memda-dev-5010').reason.includes('active launcher marker'));
    assert.ok(kept.find((x) => path.basename(x.dir) === 'memda-dev-5011').reason.includes('recent launcher marker'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ctm dev cleanup reports fast SIGTERM exits without duplicate kills', () => {
  const originalKill = process.kill;
  const alive = new Set([101, 102]);
  const signals = [];
  process.kill = (pid, signal) => {
    if (signal === 0 || signal === undefined) {
      if (!alive.has(pid)) throw new Error('ESRCH');
      return true;
    }
    signals.push([pid, signal]);
    alive.delete(pid);
    return true;
  };

  try {
    const killed = cleanup.killTargets([
      { pid: 101, command: 'ctm-dev-4700', cpu: 0, etime: '01:00', reason: 'test' },
      { pid: 102, command: 'memda-dev-4700', cpu: 0, etime: '01:00', reason: 'test' },
    ]);

    assert.deepEqual(killed.map(p => p.pid).sort((a, b) => a - b), [101, 102]);
    assert.deepEqual(killed.map(p => p.signal), ['SIGTERM', 'SIGTERM']);
    assert.deepEqual(signals, [[101, 'SIGTERM'], [102, 'SIGTERM']]);
  } finally {
    process.kill = originalKill;
  }
});

// a dev CTM's detached session-host
// children outlive the dev process itself and are invisible to the process-
// title/port detectors above -- only the on-disk registry finds them.
function writeHostRecord(dir, record) {
  const registryDir = path.join(dir, 'session-hosts');
  fs.mkdirSync(registryDir, { recursive: true });
  fs.writeFileSync(path.join(registryDir, `${record.hostId}.json`), JSON.stringify(record));
}

test('collectLingeringHosts finds registry records across dirs and reports liveness', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-cleanup-hosts-'));
  try {
    writeHostRecord(dir, { hostId: 'pool-alive', kind: 'pool', pid: 111, socketPath: path.join(dir, 'a.sock') });
    writeHostRecord(dir, { hostId: 'pool-dead', kind: 'pool', pid: 222, socketPath: path.join(dir, 'b.sock') });

    const hosts = cleanup.collectLingeringHosts([dir], { isPidLive: (pid) => pid === 111 });
    const byId = new Map(hosts.map((h) => [h.hostId, h]));
    assert.equal(byId.get('pool-alive').alive, true);
    assert.equal(byId.get('pool-dead').alive, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collectLingeringHosts skips unparseable registry files without throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-cleanup-hosts-'));
  try {
    fs.mkdirSync(path.join(dir, 'session-hosts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'session-hosts', 'garbage.json'), 'not json');
    const hosts = cleanup.collectLingeringHosts([dir]);
    assert.deepEqual(hosts, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collectLingeringHosts returns [] for a dir with no session-hosts subdir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-cleanup-hosts-'));
  try {
    assert.deepEqual(cleanup.collectLingeringHosts([dir]), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('killLingeringHosts SIGTERMs only alive hosts and removes the record + socket file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-cleanup-hosts-'));
  const originalKill = process.kill;
  const signals = [];
  process.kill = (pid, signal) => {
    if (signal === 0 || signal === undefined) {
      if (pid !== 111) throw new Error('ESRCH');
      return true;
    }
    signals.push([pid, signal]);
    if (pid === 111) return true;
    throw new Error('ESRCH');
  };
  try {
    // Real records place socketPath under the same session-hosts/ registry
    // dir as the record itself (`<dataDir>/session-hosts/<hostId>.sock`).
    const registryDir = path.join(dir, 'session-hosts');
    fs.mkdirSync(registryDir, { recursive: true });
    const socketPath = path.join(registryDir, 'a.sock');
    fs.writeFileSync(socketPath, '');
    writeHostRecord(dir, { hostId: 'pool-alive', kind: 'pool', pid: 111, socketPath });
    writeHostRecord(dir, { hostId: 'pool-dead', kind: 'pool', pid: 999, socketPath: path.join(registryDir, 'b.sock') });

    const hosts = cleanup.collectLingeringHosts([dir], { isPidLive: (pid) => pid === 111 });
    const killed = cleanup.killLingeringHosts(hosts, {
      isPidLive: (pid) => pid === 111,
      commandLooksLikeSessionHost: () => true,
    });

    assert.deepEqual(killed.map((h) => h.hostId), ['pool-alive']);
    assert.deepEqual(signals[0], [111, 'SIGTERM']);
    assert.equal(fs.existsSync(path.join(dir, 'session-hosts', 'pool-alive.json')), false);
    assert.equal(fs.existsSync(socketPath), false);
    // Never-alive record is left alone -- no kill attempted, record untouched.
    assert.equal(fs.existsSync(path.join(dir, 'session-hosts', 'pool-dead.json')), true);
  } finally {
    process.kill = originalKill;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// (security): a record's pid is
// UNTRUSTED (corrupt file, stale record whose pid got reused, or a hostile
// record) -- process.kill must never fire unless the pid's own command line
// verifies as a session-host process first.
test('killLingeringHosts never signals a pid whose command does not verify as a session host', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-cleanup-hosts-'));
  const originalKill = process.kill;
  const signals = [];
  process.kill = (pid, signal) => {
    if (signal === 0 || signal === undefined) return true; // "alive" for every pid in this test
    signals.push([pid, signal]);
    return true;
  };
  try {
    writeHostRecord(dir, { hostId: 'mismatched-command', kind: 'pool', pid: 4242, socketPath: path.join(dir, 'a.sock') });

    const hosts = cleanup.collectLingeringHosts([dir], { isPidLive: () => true });
    const killed = cleanup.killLingeringHosts(hosts, {
      isPidLive: () => true,
      // Simulates `ps -o command= -p 4242` returning some UNRELATED process
      // (e.g. the pid was reused after the original session-host exited).
      commandLooksLikeSessionHost: () => false,
    });

    assert.deepEqual(killed, [], 'a pid that fails the command check must never be killed');
    assert.deepEqual(signals, [], 'process.kill must never be called for an unverified pid');
    // The stale/untrustworthy record is still cleaned up even though nothing was killed.
    assert.equal(fs.existsSync(path.join(dir, 'session-hosts', 'mismatched-command.json')), false);
  } finally {
    process.kill = originalKill;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commandLooksLikeSessionHost matches only real session-host-process(-pool) commands', () => {
  assert.equal(
    cleanup.commandLooksLikeSessionHost(1, { execFileSync: () => '/usr/bin/node /path/to/workers/session-host-pool-process.js\n' }),
    true,
  );
  assert.equal(
    cleanup.commandLooksLikeSessionHost(1, { execFileSync: () => '/usr/bin/node /path/to/workers/session-host-process.js\n' }),
    true,
  );
  assert.equal(
    cleanup.commandLooksLikeSessionHost(1, { execFileSync: () => '/bin/zsh -c some-unrelated-command\n' }),
    false,
  );
  assert.equal(
    cleanup.commandLooksLikeSessionHost(1, { execFileSync: () => { throw new Error('ESRCH'); } }),
    false,
  );
});

// socketPath is equally untrusted -- only ever unlink it when it resolves
// INSIDE the record's own `<dir>/session-hosts/` registry dir.
test('unlinkSocketIfWithinRegistry refuses to unlink a socketPath outside the registry dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-cleanup-hosts-'));
  try {
    fs.mkdirSync(path.join(dir, 'session-hosts'), { recursive: true });
    const outsidePath = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-cleanup-outside-'));
    const decoyFile = path.join(outsidePath, 'do-not-delete.sock');
    fs.writeFileSync(decoyFile, '');
    try {
      cleanup.unlinkSocketIfWithinRegistry({ dir, socketPath: decoyFile });
      assert.equal(fs.existsSync(decoyFile), true, 'a socketPath outside the registry dir must survive');

      const insidePath = path.join(dir, 'session-hosts', 'inside.sock');
      fs.writeFileSync(insidePath, '');
      cleanup.unlinkSocketIfWithinRegistry({ dir, socketPath: insidePath });
      assert.equal(fs.existsSync(insidePath), false, 'a socketPath inside the registry dir is removed normally');

      // Path-traversal attempt: a socketPath string that walks OUT of the
      // registry dir back to the exact decoy file via `..` segments must
      // resolve the same as the plain outside path above and be refused.
      const registryDir = path.join(dir, 'session-hosts');
      const traversal = path.join(registryDir, path.relative(registryDir, decoyFile));
      assert.equal(path.resolve(traversal), path.resolve(decoyFile));
      cleanup.unlinkSocketIfWithinRegistry({ dir, socketPath: traversal });
      assert.equal(fs.existsSync(decoyFile), true, 'a traversal-crafted socketPath must not escape the registry dir');
    } finally {
      fs.rmSync(outsidePath, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('candidateHostScanDirs unions stale-dir scan results with dirname(lsof paths)', () => {
  const staleDirs = [{ dir: '/tmp/ctm-dev-4700' }];
  const procs = [{ details: { paths: ['/tmp/memda-dev-4689/memda-brain.db'] } }, { details: {} }, {}];
  const dirs = cleanup.candidateHostScanDirs(procs, staleDirs);
  assert.deepEqual(new Set(dirs), new Set(['/tmp/ctm-dev-4700', '/tmp/memda-dev-4689']));
});

test('formatReport exposes only safe process and host diagnostics in text and JSON', () => {
  const secret = 'SYNTH_CRED';
  const target = {
    pid: 7001, ppid: 7, command: `Coding Task Manager dev-4700 --token ${secret}`,
    cpu: 12, etime: '01:02:03', ageSeconds: 3723, reason: 'stale dev process',
    details: { ports: [4700], paths: ['/tmp/ctm-dev-4700/task-manager.db'], nested: { secret } },
    env: { TOKEN: secret }, unknown: secret,
  };
  const legacyKilled = {
    pid: 7002, ppid: 7, command: `memda-dev-4701 --api-key ${secret}`,
    cpu: 2, etime: '00:03:00', ageSeconds: 180, reason: 'orphaned dev process', signal: 'SIGTERM',
  };
  const kept = {
    pid: 7003, ppid: 7, command: `/usr/bin/node server.js --auth ${secret}`,
    cpu: 0, etime: '00:00:10', ageSeconds: 10, reason: 'explicit port mismatch',
    details: { ports: [4800], paths: ['/tmp/memda-dev-4800/memda-brain.db'], extra: secret },
    env: { TOKEN: secret }, arbitrary: secret,
  };
  const legacyCtm = { pid: 7004, command: `ctm-dev-4702 --token ${secret}`, cpu: 3, etime: '00:04:00', ageSeconds: 240, reason: 'legacy CTM title' };
  const currentMemda = { pid: 7005, command: `Memda dev-4703 --token ${secret}`, cpu: 4, etime: '00:05:00', ageSeconds: 300, reason: 'current Memda title' };
  const host = {
    pid: 8001, hostId: 'session-host-1', kind: 'pool', dir: '/tmp/ctm-dev-4700', alive: true,
    socketPath: '/tmp/ctm-dev-4700/session-hosts/session-host-1.sock', _file: '/tmp/ctm-dev-4700/session-hosts/session-host-1.json',
    command: secret, argv: [secret], env: { TOKEN: secret }, extra: secret,
  };
  const result = {
    targets: [target], killed: [legacyKilled], kept: [kept, legacyCtm, currentMemda],
    dirs: { remove: [{ dir: '/tmp/ctm-dev-4700', reason: 'dead port', note: secret }], removed: [], kept: [{ dir: '/tmp/ctm-dev-4800', reason: 'live port' }] },
    hosts: { found: [host], killed: [host] },
  };
  const freeze = (value) => {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  };
  freeze(result);

  const textDryRun = cleanup.formatReport(result, { json: false, kill: false });
  const textKill = cleanup.formatReport(result, { json: false, kill: true });
  const jsonReport = cleanup.formatReport(result, { json: true, kill: false });
  for (const output of [textDryRun, textKill, jsonReport]) {
    assert.equal(output.includes(secret), false);
    assert.equal(output.includes('command'), false);
    assert.equal(output.includes('argv'), false);
    assert.equal(output.includes('env'), false);
  }
  assert.match(textDryRun, /PID 7001 ctm-dev \(12% CPU, age 01:02:03\) - stale dev process ports=4700/);
  assert.match(textDryRun, /PID 7003 unknown/);
  assert.match(textKill, /PID 7002 memda-dev/);
  assert.match(textKill, /PID 7004 ctm-dev/);
  assert.match(textKill, /PID 7005 memda-dev/);
  assert.match(textKill, /hostId=session-host-1 kind=pool/);
  assert.match(textDryRun, /\/tmp\/ctm-dev-4700 - dead port/);
  assert.match(textDryRun, /hostId=session-host-1/);
  const parsed = JSON.parse(jsonReport);
  assert.deepEqual(Object.keys(parsed).sort(), ['dirs', 'hosts', 'kept', 'killed', 'targets']);
  assert.deepEqual(parsed.targets[0], {
    pid: 7001, ppid: 7, cpu: 12, etime: '01:02:03', ageSeconds: 3723,
    reason: 'stale dev process', kind: 'ctm-dev',
    details: { ports: [4700], paths: ['/tmp/ctm-dev-4700/task-manager.db'] },
  });
  assert.deepEqual(parsed.killed[0].signal, 'SIGTERM');
  assert.equal(Object.hasOwn(parsed.killed[0], 'details'), false);
  assert.deepEqual(parsed.kept[0].details.ports, [4800]);
  assert.deepEqual(parsed.kept.slice(1).map((row) => row.kind), ['ctm-dev', 'memda-dev']);
  assert.deepEqual(parsed.dirs.remove, [{ dir: '/tmp/ctm-dev-4700', reason: 'dead port' }]);
  assert.equal(parsed.hosts.found[0].hostId, 'session-host-1');
  assert.equal(parsed.hosts.found[0].socketPath, '/tmp/ctm-dev-4700/session-hosts/session-host-1.sock');
  assert.equal(parsed.hosts.found[0]._file, '/tmp/ctm-dev-4700/session-hosts/session-host-1.json');
  assert.equal(target.command, `Coding Task Manager dev-4700 --token ${secret}`);
  assert.equal(legacyKilled.command, `memda-dev-4701 --api-key ${secret}`);
  assert.equal(kept.command, `/usr/bin/node server.js --auth ${secret}`);
  assert.equal(host.command, secret);
  assert.deepEqual(JSON.parse(cleanup.formatReport({ targets: [], killed: [], kept: [], dirs: null, hosts: { found: [], killed: [] } }, { json: true })), {
    targets: [], killed: [], kept: [], dirs: null, hosts: { found: [], killed: [] },
  });
});

test('formatReport rejects nested values in typed host, process, details, and directory fields', () => {
  const marker = 'SYNTHETIC_NESTED_ARGV_MARKER_20261011';
  const nested = { command: marker, argv: [marker], env: { TOKEN: marker }, extra: marker };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dev-cleanup-report-types-'));
  try {
    writeHostRecord(dir, {
      pid: 8081, hostId: nested, kind: nested, dir: nested, alive: true,
      socketPath: nested, _file: nested,
    });
    const hosts = cleanup.collectLingeringHosts([dir], { isPidLive: () => true });
    const processRecord = {
      pid: nested, ppid: 7, cpu: nested, etime: nested, ageSeconds: nested,
      reason: nested, command: 'ctm-dev-4700', signal: nested,
      details: { ports: [4700, nested], paths: ['/tmp/ctm-dev-4700/db', nested], extra: nested },
    };
    const result = {
      targets: [processRecord], killed: [], kept: [],
      dirs: { remove: [{ dir: nested, reason: nested }], removed: [], kept: [] },
      hosts: { found: hosts, killed: [] },
    };

    const text = cleanup.formatReport(result, { json: false, kill: false });
    const json = cleanup.formatReport(result, { json: true, kill: false });
    assert.equal(text.includes(marker), false);
    assert.equal(json.includes(marker), false);
    const parsed = JSON.parse(json);
    assert.equal(Object.hasOwn(parsed.targets[0], 'pid'), false);
    assert.equal(Object.hasOwn(parsed.targets[0], 'cpu'), false);
    assert.equal(Object.hasOwn(parsed.targets[0], 'etime'), false);
    assert.equal(Object.hasOwn(parsed.targets[0], 'ageSeconds'), false);
    assert.equal(Object.hasOwn(parsed.targets[0], 'reason'), false);
    assert.deepEqual(parsed.targets[0].details, { ports: [4700], paths: ['/tmp/ctm-dev-4700/db'] });
    assert.deepEqual(parsed.dirs.remove, [{}]);
    assert.deepEqual(parsed.hosts.found[0], {
      pid: 8081, dir, alive: true,
      _file: path.join(dir, 'session-hosts', '[object Object].json'),
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
