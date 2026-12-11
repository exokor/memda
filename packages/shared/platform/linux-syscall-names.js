'use strict';

// The
// syscall-number -> name tables the wait sampler decodes /proc/<pid>/task/<pid>/syscall with, and
// the set of names whose first argument (arg0) is a file descriptor -- the only ones whose target
// can be named by readlink /proc/<pid>/fd/<arg0>.
//
// The tables are deliberately small: the names a runaway main thread actually blocks in (I/O,
// locking, polling, sleeping), not every syscall. An unlisted number is NOT an error -- the caller
// spells it `nr:<n>` -- so a kernel that grows a syscall cannot make this module throw or lie.
//
// arm64 numbers are from the asm-generic table (include/uapi/asm-generic/unistd.h) as observed on
// the coordinator box. x64 numbers are from the kernel's
// arch/x86/entry/syscalls/syscall_64.tbl; tests/platform/main-thread-evidence-waits
// pins both tables and cites the source file per arch.

// arm64 (asm-generic/unistd.h) -- the numbers observed on the Linux 6.17 arm64 box.
const ARM64 = Object.freeze({
  22: 'epoll_pwait',
  25: 'fcntl',
  29: 'ioctl',
  32: 'flock',
  34: 'mkdirat',
  35: 'unlinkat',
  46: 'ftruncate',
  47: 'fallocate',
  56: 'openat',
  57: 'close',
  61: 'getdents64',
  62: 'lseek',
  63: 'read',
  64: 'write',
  65: 'readv',
  66: 'writev',
  67: 'pread64',
  68: 'pwrite64',
  72: 'pselect6',
  73: 'ppoll',
  79: 'newfstatat',
  80: 'fstat',
  82: 'fsync',
  83: 'fdatasync',
  84: 'sync_file_range',
  98: 'futex',
  101: 'nanosleep',
  206: 'sendto',
  207: 'recvfrom',
  211: 'sendmsg',
  212: 'recvmsg',
  215: 'munmap',
  222: 'mmap',
  227: 'msync',
  260: 'wait4',
  276: 'renameat2',
  291: 'statx',
  426: 'io_uring_enter',
});

// x64 (arch/x86/entry/syscalls/syscall_64.tbl).
const X64 = Object.freeze({
  0: 'read',
  1: 'write',
  3: 'close',
  5: 'fstat',
  8: 'lseek',
  9: 'mmap',
  11: 'munmap',
  16: 'ioctl',
  17: 'pread64',
  18: 'pwrite64',
  19: 'readv',
  20: 'writev',
  26: 'msync',
  35: 'nanosleep',
  44: 'sendto',
  45: 'recvfrom',
  46: 'sendmsg',
  47: 'recvmsg',
  61: 'wait4',
  72: 'fcntl',
  73: 'flock',
  74: 'fsync',
  75: 'fdatasync',
  77: 'ftruncate',
  202: 'futex',
  217: 'getdents64',
  232: 'epoll_wait',
  257: 'openat',
  258: 'mkdirat',
  262: 'newfstatat',
  263: 'unlinkat',
  271: 'ppoll',
  277: 'sync_file_range',
  281: 'epoll_pwait',
  285: 'fallocate',
  316: 'renameat2',
  332: 'statx',
  426: 'io_uring_enter',
});

// The names whose arg0 is an fd. The `*at` calls (openat, newfstatat, ...) take a dirfd that
// is normally AT_FDCWD and a PATH USER POINTER that /proc cannot read, so they name no target here.
const FD_TAKING = new Set([
  'read', 'write', 'readv', 'writev', 'pread64', 'pwrite64', 'close', 'lseek', 'fstat',
  'fsync', 'fdatasync', 'sync_file_range', 'ftruncate', 'fallocate', 'getdents64',
  'sendto', 'sendmsg', 'recvfrom', 'recvmsg', 'flock', 'fcntl', 'ioctl',
]);

const TABLES = { arm64: ARM64, x64: X64 };

// syscallName(arch, nr) -> the syscall's name, or null when this arch/number is not in the table.
// A caller substitutes `nr:<n>` for the null, so a new kernel syscall is still reported honestly.
function syscallName(arch, nr) {
  const table = TABLES[arch];
  if (!table) return null;
  const n = Number(nr);
  if (!Number.isInteger(n)) return null;
  return table[n] || null;
}

// takesFd(name) -> true when arg0 of this syscall is a file descriptor that readlink can resolve.
function takesFd(name) {
  return typeof name === 'string' && FD_TAKING.has(name);
}

module.exports = { syscallName, takesFd };
