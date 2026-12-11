'use strict';

// The per-tick wait sampler -- linuxMainWaitSample decodes /proc/<pid>/task/<pid>/syscall (+ wchan
// stat state, readlink of the syscall's fd) and the window aggregate {addWaitSample, waitEvidence}
// folds many samples into the ≤16-key histogram the stall row carries as `linux.waits`.
//
// Like the sibling main-thread-evidence.test.js, every reader takes its `readFile`/`readlink` as an
// argument, so these cases run over an in-memory /proc this test owns and never touch the host's.
//
// None of these exports takes a `platform` parameter: the module is Linux-only by construction (its
// caller gates on platform === 'linux'), so the seam-coverage rule (tests/platform-seam-coverage.test.js)
// needs one call per export, which this file provides.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  newWaitAgg,
  linuxMainWaitSample,
  addWaitSample,
  waitEvidence,
} = require('../../packages/shared/platform/main-thread-evidence.js');
const { syscallName, takesFd } = require('../../packages/shared/platform/linux-syscall-names.js');

const PID = 4242;
const TASK = `/proc/${PID}/task/${PID}`;

// `/proc/<pid>/task/<pid>/stat` (proc(5) numbering): field 3 is the state, counted from the LAST ')'.
const STAT_ROW = `${PID} (node) D 1 ${PID} ${PID} 0 -1 0 0 0 17 0 0 0 20 0 1 0\n`;

function fakeProc(files) {
  return (file) => {
    if (Object.prototype.hasOwnProperty.call(files, file)) return files[file];
    const err = new Error(`ENOENT: ${file}`);
    err.code = 'ENOENT';
    throw err;
  };
}

// The syscall line observed on arm64: nr 63 is read, arg0 (0x15 = 21)
// is the fd. The trailing registers are irrelevant to the decode but keep the line realistic.
const ARM64_READ = '63 0x15 0x464a3bb0 0x1 0x0 0x1 0xffffffffffffffff 0xffffffffffffe4d3 0xeab38436128c\n';

// ---------------------------------------------------------------------------------------------
// A real arm64 syscall line decodes to a name and an fd target
// ---------------------------------------------------------------------------------------------

test('linuxMainWaitSample decodes the arm64 read line and names the fd target', () => {
  const readFile = fakeProc({
    [`${TASK}/syscall`]: ARM64_READ,
    [`${TASK}/wchan`]: 'anon_pipe_read\n',
    [`${TASK}/stat`]: STAT_ROW,
  });
  const readlink = (file) => {
    assert.equal(file, `/proc/${PID}/fd/21`, 'the fd comes from arg0 of the decoded syscall');
    return '/home/u/x/f';
  };
  assert.deepEqual(linuxMainWaitSample(PID, { readFile, readlink, arch: 'arm64', home: '/home/u' }), {
    syscall: 'read',
    target: '~/x/f',
    state: 'D',
    wchan: 'anon_pipe_read',
  });
});

test('a target without the home prefix is kept verbatim, and one past 160 chars is clipped', () => {
  const readlink = () => '/var/tmp/ctm/pipe';
  const sample = (syscall, readlinkFn) => linuxMainWaitSample(PID, {
    readFile: fakeProc({ [`${TASK}/syscall`]: syscall }),
    readlink: readlinkFn,
    arch: 'arm64',
    home: '/home/u',
  });
  assert.equal(sample(ARM64_READ, readlink).target, '/var/tmp/ctm/pipe', 'no home prefix, verbatim');

  const long = `/home/u/${'x'.repeat(400)}`;
  const clipped = sample(ARM64_READ, () => long).target;
  assert.equal(clipped.length, 160, 'the target is truncated to 160 chars');
  assert.ok(clipped.startsWith('~/xxxx'), 'and the home prefix is folded before the clip');

  // A socket/pipe/anon target has no home prefix and carries no user data -- kept as the kernel wrote it.
  assert.equal(sample(ARM64_READ, () => 'socket:[12345]').target, 'socket:[12345]');
});

// ---------------------------------------------------------------------------------------------
// The three-way decode, an unreadable file, and an unknown arch
// ---------------------------------------------------------------------------------------------

test('-1 decodes to not-in-syscall, running to running, and an unreadable file to null', () => {
  const noFields = fakeProc({ [`${TASK}/syscall`]: '-1 0x7ffd 0x400000\n' });
  assert.deepEqual(linuxMainWaitSample(PID, { readFile: noFields, arch: 'arm64' }), { syscall: 'not-in-syscall' });

  const onCpu = fakeProc({ [`${TASK}/syscall`]: 'running\n' });
  assert.deepEqual(linuxMainWaitSample(PID, { readFile: onCpu, arch: 'arm64' }), { syscall: 'running' });

  assert.equal(linuxMainWaitSample(PID, { readFile: fakeProc({}) }), null, 'an unreadable syscall file is no sample');
  assert.equal(linuxMainWaitSample(PID, { readFile: () => '' }), null, 'so is an empty one');
  assert.equal(linuxMainWaitSample(PID, { readFile: () => { throw new Error('EACCES'); } }), null, 'and a throwing read');
});

test('an arch with no table yields nr:<n>, never a throw', () => {
  const readFile = fakeProc({ [`${TASK}/syscall`]: '3 0x1 0x2 0x3\n' });
  assert.deepEqual(linuxMainWaitSample(PID, { readFile, arch: 'ppc64' }), { syscall: 'nr:3' });

  // A number the table does not carry is `nr:<n>` too, so a kernel that grows a syscall stays honest.
  const readFileArm = fakeProc({ [`${TASK}/syscall`]: '999 0x1 0x2 0x3\n' });
  assert.deepEqual(linuxMainWaitSample(PID, { readFile: readFileArm, arch: 'arm64' }), { syscall: 'nr:999' });
});

// ---------------------------------------------------------------------------------------------
// readlink is called only for an fd-taking syscall, once per fd per window
// ---------------------------------------------------------------------------------------------

test('*at and non-fd syscalls never call readlink', () => {
  const cases = [
    { line: '56 0xffffffffffffff9c 0x7ffd 0x0 0x0 0x0 0x0 0x0 0x0\n', name: 'openat' }, // arg0 is AT_FDCWD
    { line: '98 0x7ffd 0x80 0x0 0x0 0x0 0x0 0x0 0x0\n', name: 'futex' },
    { line: '101 0x7ffd 0x0 0x0 0x0 0x0 0x0 0x0 0x0\n', name: 'nanosleep' },
  ];
  for (const { line, name } of cases) {
    let readlinkCalls = 0;
    const sample = linuxMainWaitSample(PID, {
      readFile: fakeProc({ [`${TASK}/syscall`]: line }),
      readlink: () => { readlinkCalls += 1; return '/x'; },
      arch: 'arm64',
      home: '/home/u',
    });
    assert.equal(sample.syscall, name);
    assert.equal(readlinkCalls, 0, `readlink is never called for ${name}`);
    assert.ok(!('target' in sample), `${name} carries no target`);
  }
});

test('the same fd within one window is readlink\'ed once', () => {
  const readFile = fakeProc({ [`${TASK}/syscall`]: ARM64_READ });
  let readlinkCalls = 0;
  const readlink = () => { readlinkCalls += 1; return '/home/u/db'; };
  const fdCache = new Map();
  const io = { readFile, readlink, arch: 'arm64', home: '/home/u', fdCache };

  assert.equal(linuxMainWaitSample(PID, io).target, '~/db');
  assert.equal(linuxMainWaitSample(PID, io).target, '~/db');
  assert.equal(linuxMainWaitSample(PID, io).target, '~/db');
  assert.equal(readlinkCalls, 1, 'the per-window fd cache resolves each fd once');

  // A DIFFERENT fd is resolved separately.
  const readFile2 = fakeProc({ [`${TASK}/syscall`]: '63 0x1f 0x0 0x0 0x0 0x0 0x0 0x0 0x0\n' });
  assert.equal(linuxMainWaitSample(PID, { ...io, readFile: readFile2 }).target, '~/db');
  assert.equal(readlinkCalls, 2, 'fd 31 is a new key in the cache');

  // A failed readlink is cached as a miss, so a closed fd is not retried every tick.
  let failCalls = 0;
  const failing = () => { failCalls += 1; throw new Error('ENOENT'); };
  const missCache = new Map();
  const missIo = { readFile, readlink: failing, arch: 'arm64', home: '/home/u', fdCache: missCache };
  assert.ok(!('target' in linuxMainWaitSample(PID, missIo)));
  assert.ok(!('target' in linuxMainWaitSample(PID, missIo)));
  assert.equal(failCalls, 1, 'the miss is cached too');
});

// ---------------------------------------------------------------------------------------------
// The ≤16-key cap, otherSamples, and the top-5 ordering
// ---------------------------------------------------------------------------------------------

test('17 distinct keys keep 16 and count the 17th into otherSamples', () => {
  const agg = newWaitAgg();
  for (let i = 0; i < 17; i += 1) addWaitSample(agg, { syscall: `k${String(i).padStart(2, '0')}` });

  assert.equal(agg.keys.size, 16, 'at most 16 keys are kept');
  assert.equal(agg.total, 17, 'total counts every sample folded in');
  assert.equal(agg.other, 1, 'the 17th distinct key increments otherSamples');

  const evidence = waitEvidence(agg);
  assert.equal(evidence.waitSamples, 17);
  assert.equal(evidence.otherSamples, 1);
  assert.equal(evidence.waits.length, 5, 'the row carries the top 5');
  // All counts are 1, so the order is by key string (ascending) -- deterministic.
  assert.deepEqual(evidence.waits.map((w) => w.syscall), ['k00', 'k01', 'k02', 'k03', 'k04']);
});

test('waitEvidence orders by sample count desc, ties by key, and folds identical samples', () => {
  const agg = newWaitAgg();
  const sample = { syscall: 'read', target: '~/db', wchan: 'anon_pipe_read', state: 'D' };
  for (let i = 0; i < 3; i += 1) addWaitSample(agg, sample);
  addWaitSample(agg, { syscall: 'fdatasync', target: '~/db-wal', wchan: 'jbd2_log_wait_commit', state: 'D' });

  const evidence = waitEvidence(agg);
  assert.equal(evidence.waitSamples, 4);
  assert.equal(evidence.otherSamples, 0);
  assert.deepEqual(evidence.waits, [
    { syscall: 'read', target: '~/db', wchan: 'anon_pipe_read', state: 'D', samples: 3 },
    { syscall: 'fdatasync', target: '~/db-wal', wchan: 'jbd2_log_wait_commit', state: 'D', samples: 1 },
  ]);

  // A sample with no target/wchan/state keys on the empty strings and stores only the fields it has.
  const sparse = newWaitAgg();
  addWaitSample(sparse, { syscall: 'running' });
  assert.deepEqual(waitEvidence(sparse).waits, [{ syscall: 'running', samples: 1 }]);
});

test('an empty or absent aggregate yields no evidence, and a bad sample is ignored', () => {
  assert.equal(waitEvidence(newWaitAgg()), null, 'no samples -> no field');
  assert.equal(waitEvidence(null), null);
  const agg = newWaitAgg();
  addWaitSample(agg, null);
  addWaitSample(agg, {});
  assert.equal(agg.total, 0, 'a sample without a syscall name is not counted');
});

// ---------------------------------------------------------------------------------------------
// The syscall-number tables, citing the kernel source file per arch
// ---------------------------------------------------------------------------------------------

test('the arm64 table matches include/uapi/asm-generic/unistd.h', () => {
  // Reviewed against asm-generic/unistd.h: __NR_read 63, write 64, openat 56, close 57, futex 98 …
  assert.equal(syscallName('arm64', 63), 'read');
  assert.equal(syscallName('arm64', 64), 'write');
  assert.equal(syscallName('arm64', 56), 'openat');
  assert.equal(syscallName('arm64', 57), 'close');
  assert.equal(syscallName('arm64', 83), 'fdatasync');
  assert.equal(syscallName('arm64', 98), 'futex');
  assert.equal(syscallName('arm64', 426), 'io_uring_enter');
  assert.equal(syscallName('arm64', 999), null, 'an unlisted number has no name');
});

test('the x64 table matches arch/x86/entry/syscalls/syscall_64.tbl', () => {
  // Reviewed against syscall_64.tbl: 0 read, 1 write, 3 close, 5 fstat, 74 fsync, 75 fdatasync,
  // 202 futex, 217 getdents64, 257 openat, 281 epoll_pwait, 332 statx, 426 io_uring_enter.
  assert.equal(syscallName('x64', 0), 'read');
  assert.equal(syscallName('x64', 1), 'write');
  assert.equal(syscallName('x64', 3), 'close');
  assert.equal(syscallName('x64', 74), 'fsync');
  assert.equal(syscallName('x64', 75), 'fdatasync');
  assert.equal(syscallName('x64', 202), 'futex');
  assert.equal(syscallName('x64', 257), 'openat');
  assert.equal(syscallName('x64', 332), 'statx');
  assert.equal(syscallName('x64', 426), 'io_uring_enter');
  assert.equal(syscallName('x64', 999), null);
});

test('takesFd is true exactly for the fd-argument syscalls', () => {
  for (const name of ['read', 'write', 'pread64', 'fsync', 'fdatasync', 'ftruncate', 'sendto', 'ioctl']) {
    assert.equal(takesFd(name), true, `${name} takes an fd`);
  }
  // The *at calls take a dirfd and a user-pointer path that /proc cannot read, so they name no target.
  for (const name of ['openat', 'newfstatat', 'statx', 'futex', 'nanosleep', 'mmap', 'running', 'nr:999', '']) {
    assert.equal(takesFd(name), false, `${name} names no fd target`);
  }
});
