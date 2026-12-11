'use strict';

// Tests for packages/shared/platform/procfs.js.
//
// The tool-free half of the process inventory, and the WHOLE of the Linux listener/liveness answer.
// None of its readers may ever read the HOST's procfs: every one takes its root as an argument, so the
// cases below run over a hand-written tree this test owns (the real procfs is not writable, and its
// rows are whatever this machine happens to be running).
//
// Column order and units are the kernel's: column 1 of a `tcp{,6}` row is `address:port` with the port
// zero-padded in hex, column 3 is the state (`0A` == TCP_LISTEN), column 9 is the socket inode; a
// process's `stat` row is `pid (comm) state ...`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const procfs = require('../../packages/shared/platform/procfs.js');

// 45678 is 0xB26E and 3456 is 0x0D80 in the kernel's own hex.
const FIXTURE_PORT = 45678;
const FIXTURE_OTHER_PORT = 3456;
const FIXTURE_INODE = 4242;

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** One `tcp{,6}` row, in the kernel's column order: the state is column 3, the inode column 9. */
function tableRow(port, { inode, state = '0A', address = '0100007F' } = {}) {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  return `   0: ${address}:${hexPort} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 `
    + `1000 0 ${inode} 1 0000000000000000 100 0 0 10 0`;
}

/** A pid directory: its `stat` row, and one fd per entry of `fds`. */
function writeProcEntry(root, pid, { state = 'S', comm = 'node', fds = {} } = {}) {
  fs.mkdirSync(path.join(root, String(pid), 'fd'), { recursive: true });
  // `pid (comm) state ...` -- the state is read after the LAST ')', so `comm` may hold either bracket.
  fs.writeFileSync(path.join(root, String(pid), 'stat'),
    `${pid} (${comm}) ${state} 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 20 0 1 0 0 0 0 0\n`);
  for (const [fd, target] of Object.entries(fds)) fs.symlinkSync(target, path.join(root, String(pid), 'fd', fd));
}

/** A fixture procfs: both tables name FIXTURE_PORT, one owner each, plus a non-socket fd and a short row. */
function makeProcRoot() {
  const root = tempDir('memda-procfs-root-');
  fs.mkdirSync(path.join(root, 'net'), { recursive: true });
  fs.writeFileSync(path.join(root, 'net', 'tcp'), [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    tableRow(FIXTURE_PORT, { inode: FIXTURE_INODE }),
    tableRow(FIXTURE_PORT, { inode: 999, state: '01' }), // ESTABLISHED, never a LISTEN owner
    tableRow(FIXTURE_OTHER_PORT, { inode: 5555 }),
    '  0: 0100007F:1F90 00000000:0000 0A short',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'net', 'tcp6'), [
    '  sl  local_address                         rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    tableRow(FIXTURE_PORT, { inode: 77, address: '00000000000000000000000001000000' }),
    '',
  ].join('\n'));
  writeProcEntry(root, 2001, { fds: { 7: `socket:[${FIXTURE_INODE}]` } });
  writeProcEntry(root, 2002, { state: 'R', comm: 'odd (name) here', fds: { 3: 'socket:[77]', 4: '/dev/null' } });
  writeProcEntry(root, 3001, { fds: { 9: 'socket:[5555]' } });
  return root;
}

test('listenInodes takes a LISTENing port\'s inodes from both kernel tables, in the kernel\'s own hex', () => {
  const root = makeProcRoot();
  try {
    assert.deepEqual(procfs.listenInodes(FIXTURE_PORT, { procRoot: root }).sort((a, b) => a - b),
      [77, FIXTURE_INODE], 'the IPv4 row and the IPv6 row of the same port, and no ESTABLISHED row');
    assert.deepEqual(procfs.listenInodes(FIXTURE_OTHER_PORT, { procRoot: root }), [5555], 'each port keeps its own row');
    assert.deepEqual(procfs.listenInodes(19, { procRoot: root }), [], 'a port with no row is an empty inventory');
    assert.deepEqual(procfs.listenInodes(FIXTURE_PORT, { procRoot: path.join(root, 'absent') }), [],
      'an absent procfs is an empty inventory, never a throw');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a port that cannot be one, on either side of the range, is an empty inventory and never a throw', () => {
  const root = makeProcRoot();
  try {
    for (const port of ['not-a-port', 0, -1, 65536, '', null, undefined, NaN, 1.5]) {
      assert.deepEqual(procfs.listenInodes(port, { procRoot: root }), [], `port ${String(port)} must not throw or match`);
    }
    assert.deepEqual(procfs.listenInodes(String(FIXTURE_PORT), { procRoot: root }).sort((a, b) => a - b),
      [77, FIXTURE_INODE], 'a numeric string names the same port, it is not rejected as text');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pidsForInodes walks the per-process fd tables and reports each owner once', () => {
  const root = makeProcRoot();
  try {
    assert.deepEqual(procfs.pidsForInodes([FIXTURE_INODE], { procRoot: root }), [2001]);
    assert.deepEqual(procfs.pidsForInodes([77], { procRoot: root }), [2002], 'a non-socket fd beside it changes nothing');
    assert.deepEqual(procfs.pidsForInodes([FIXTURE_INODE, 77], { procRoot: root }).sort((a, b) => a - b), [2001, 2002]);
    assert.deepEqual(procfs.pidsForInodes([], { procRoot: root }), [], 'no inode is an empty inventory');
    assert.deepEqual(procfs.pidsForInodes([123456], { procRoot: root }), [], 'an inode nothing holds is an empty inventory');
    assert.deepEqual(procfs.pidsForInodes([FIXTURE_INODE], { procRoot: path.join(root, 'absent') }), [],
      'an unreadable procfs root is an empty inventory -- a stop must not die on it');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listenerPids is the two steps in one call, over the same injected reader set', () => {
  const root = makeProcRoot();
  try {
    assert.deepEqual(procfs.listenerPids(FIXTURE_PORT, { procRoot: root }).sort((a, b) => a - b), [2001, 2002],
      'the IPv4 owner and the IPv6 owner of the same port, and nothing else');
    assert.deepEqual(procfs.listenerPids(FIXTURE_OTHER_PORT, { procRoot: root }), [3001], 'another port keeps its own owner');
    assert.deepEqual(procfs.listenerPids(19, { procRoot: root }), [], 'a port with no row is an empty inventory');
    assert.deepEqual(procfs.listenerPids('not-a-port', { procRoot: root }), [], 'an invalid port is an empty inventory');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('processState reads the stat column after the LAST \')\', and answers \'\' for a process that is gone', () => {
  const root = makeProcRoot();
  try {
    assert.equal(procfs.processState(2001, { procRoot: root }), 'S');
    assert.equal(procfs.processState(2002, { procRoot: root }), 'R', 'a comm carrying spaces and brackets is not the state');
    assert.equal(procfs.processState(65535, { procRoot: root }), '', 'a pid with no stat row is "cannot tell", never a throw');
    assert.equal(procfs.processState('2001', { procRoot: root }), 'S', 'a pid given as text is read the same way');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hasOpenFiles is fail-closed: an unreadable fd table is "cannot tell", never proof the process is gone', () => {
  const root = makeProcRoot();
  try {
    assert.equal(procfs.hasOpenFiles(2001, { procRoot: root }), true);
    assert.equal(procfs.hasOpenFiles(2002, { procRoot: root }), true, 'a non-socket fd counts too');
    assert.equal(procfs.hasOpenFiles(65535, { procRoot: root }), true, 'no such process, unreadable table: still true');
    writeProcEntry(root, 4002, { fds: {} });
    assert.equal(procfs.hasOpenFiles(4002, { procRoot: root }), false, 'an fd table that IS readable and empty is the one "false"');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cgroupLine returns the unified 0:: line, or null when the row is missing', () => {
  const root = tempDir('memda-procfs-cgroup-');
  try {
    fs.mkdirSync(path.join(root, '2001'), { recursive: true });
    fs.writeFileSync(path.join(root, '2001', 'cgroup'), '1:name=x:/old\n0::/a/b.scope\n');
    assert.equal(procfs.cgroupLine(2001, { procRoot: root }), '0::/a/b.scope');
    assert.equal(procfs.cgroupLine(65535, { procRoot: root }), null, 'no such process');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the seam names the kernel interface in exactly one place, and exports it for its callers', () => {
  assert.equal(procfs.PROC_ROOT, '/proc');
  assert.deepEqual(procfs.NET_TABLES, [path.join('net', 'tcp'), path.join('net', 'tcp6')]);
  assert.equal(procfs.TCP_STATE_LISTEN, '0A');
});

test('pidNamespace reads the ns/pid link, and is null when the entry is missing', () => {
  const root = tempDir('memda-procfs-pidns-');
  try {
    fs.mkdirSync(path.join(root, '2002', 'ns'), { recursive: true });
    fs.symlinkSync('pid:[4026531836]', path.join(root, '2002', 'ns', 'pid'));
    assert.equal(procfs.pidNamespace(2002, { procRoot: root }), 'pid:[4026531836]');
    assert.equal(procfs.pidNamespace(65535, { procRoot: root }), null, 'no such process');
    const seen = [];
    const readlinkSync = (p) => { seen.push(p); return 'pid:[1]\n'; };
    assert.equal(procfs.pidNamespace(undefined, { procRoot: root, readlinkSync }), 'pid:[1]', 'the default pid is self');
    assert.deepEqual(seen, [path.join(root, 'self', 'ns', 'pid')]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('processStartTime is field 22 of the stat row even when comm holds spaces and parentheses', () => {
  const root = tempDir('memda-procfs-starttime-');
  try {
    fs.mkdirSync(path.join(root, '2003'), { recursive: true });
    // Fields 3..21 are filler; field 22 (starttime) is 987654.
    const tail = ['S', ...Array.from({ length: 18 }, (_, i) => String(i + 4)), '987654', '100'].join(' ');
    fs.writeFileSync(path.join(root, '2003', 'stat'), `2003 (we ird) (name) ${tail}\n`);
    assert.equal(procfs.processStartTime(2003, { procRoot: root }), '987654');
    fs.mkdirSync(path.join(root, '2004'), { recursive: true });
    fs.writeFileSync(path.join(root, '2004', 'stat'), 'garbage with no close paren');
    assert.equal(procfs.processStartTime(2004, { procRoot: root }), null, 'a row with no ) cannot be read');
    assert.equal(procfs.processStartTime(65535, { procRoot: root }), null, 'no such process');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('processParentPid is field 4 of the stat row, even when comm holds spaces and parentheses', () => {
  const root = tempDir('memda-procfs-ppid-');
  try {
    fs.mkdirSync(path.join(root, '2005'), { recursive: true });
    // `pid (comm) state ppid ...`: comm holds both a space and a bracket, so the ppid is the token
    // after the LAST ')' -- field 4, not the pid and not the state.
    fs.writeFileSync(path.join(root, '2005', 'stat'), '2005 (we ird) (name) S 777 2005 2005 0 -1 0\n');
    assert.equal(procfs.processParentPid(2005, { procRoot: root }), 777, 'comm is skipped by its LAST )');
    fs.mkdirSync(path.join(root, '2006'), { recursive: true });
    fs.writeFileSync(path.join(root, '2006', 'stat'), '2006 (node) S 1 2006 2006 0 -1 0\n');
    assert.equal(procfs.processParentPid(2006, { procRoot: root }), 1, 'an ordinary row');
    fs.mkdirSync(path.join(root, '2007'), { recursive: true });
    fs.writeFileSync(path.join(root, '2007', 'stat'), '2007 (node) S 1 2007 2007 0 -1 0\n');
    assert.equal(procfs.processParentPid('2007', { procRoot: root }), 1, 'a pid given as text reads the same row');
    assert.equal(procfs.processParentPid(65535, { procRoot: root }), null, 'no stat row is null, never a throw');
    fs.mkdirSync(path.join(root, '2008'), { recursive: true });
    fs.writeFileSync(path.join(root, '2008', 'stat'), 'garbage with no close paren');
    assert.equal(procfs.processParentPid(2008, { procRoot: root }), null, 'a row with no ) cannot be read');
    fs.mkdirSync(path.join(root, '2009'), { recursive: true });
    fs.writeFileSync(path.join(root, '2009', 'stat'), '2009 (node) S not-a-pid 2009\n');
    assert.equal(procfs.processParentPid(2009, { procRoot: root }), null, 'an unparseable field is null, never a guess');
    fs.mkdirSync(path.join(root, '2010'), { recursive: true });
    fs.writeFileSync(path.join(root, '2010', 'stat'), '2010 (node) S -5 2010\n');
    assert.equal(procfs.processParentPid(2010, { procRoot: root }), null, 'a negative ppid is not a parent');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('selfFdDir / selfFdLink name this process fd paths per platform and open nothing', () => {
  const root = path.join(os.tmpdir(), 'memda-procfs-never-created');
  assert.equal(procfs.selfFdDir('linux', { procRoot: root }), path.join(root, 'self', 'fd'));
  assert.equal(procfs.selfFdDir('darwin', { procRoot: root }), path.join('/dev', 'fd'), 'darwin reads fdescfs');
  assert.equal(procfs.selfFdDir('win32', { procRoot: root }), null, 'win32 has no fd directory');
  assert.equal(procfs.selfFdLink(7, 'linux', { procRoot: root }), path.join(root, 'self', 'fd', '7'));
  assert.equal(procfs.selfFdLink(7, 'darwin', { procRoot: root }), null, 'only procfs carries fd links');
  assert.equal(procfs.selfFdLink(7, 'win32', { procRoot: root }), null);
  assert.equal(fs.existsSync(root), false, 'naming a path creates nothing');
});
