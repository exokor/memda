'use strict';

// Split out of tools/lib-test-env.js (file-size cap); lib-test-env re-exports it unchanged.
const fs = require('node:fs');
const path = require('node:path');

// The machine named by a binary's own header — 'x64' | 'arm64' | 'ia32' |
// 'arm' — or null when the file is neither ELF nor a thin Mach-O (or is unreadable).
// Used to keep a managed Chrome built for ANOTHER CPU architecture out of
// MEMDA_CHROME_PATH: such a binary exists and is +x, but exec dies immediately on the
// wrong host (an x86-64 build on an aarch64 box: "qemu-x86_64: Could not open
// '/lib64/ld-linux-x86-64.so.2'"). Reading the header is the only way to tell.
function binaryArch(filePath) {
  let fd;
  try { fd = fs.openSync(filePath, 'r'); } catch { /* expected: missing/unreadable file is simply "unknown arch" */ return null; }
  try {
    const head = Buffer.alloc(20);
    if (fs.readSync(fd, head, 0, 20, 0) < 20) return null;
    // ELF: 0x7f 'E' 'L' 'F'; e_ident[5] picks the endianness of the u16 e_machine at offset 18.
    if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
      const machine = head[5] === 1 ? head.readUInt16LE(18) : head.readUInt16BE(18);
      return { 0x03: 'ia32', 0x3e: 'x64', 0x28: 'arm', 0xb7: 'arm64' }[machine] || null;
    }
    // Thin Mach-O: cputype is a u32 at offset 4; 0xfeedfacf = 64-bit, 0xfeedface = 32-bit.
    const magicLE = head.readUInt32LE(0);
    const magicBE = head.readUInt32BE(0);
    let cpu = null;
    if (magicLE === 0xfeedfacf || magicLE === 0xfeedface) cpu = head.readUInt32LE(4);
    else if (magicBE === 0xfeedfacf || magicBE === 0xfeedface) cpu = head.readUInt32BE(4);
    if (cpu == null) return null;
    return { 0x07: 'ia32', 0x01000007: 'x64', 0x0c: 'arm', 0x0100000c: 'arm64' }[cpu] || null;
  } catch { /* expected: short/odd file -> unknown arch, never a throw */ return null; } finally {
    try { fs.closeSync(fd); } catch { /* expected: fd already closed on the error path */ }
  }
}

// Split out of tools/lib-test-env.js (file-size cap) exactly like binaryArch above; lib-test-env
// re-exports it unchanged.
// <cache>/chrome/<platform>-<version>/chrome-<platform>/chrome, newest version first; null when the
// cache holds no Linux Chrome for THIS host arch. Versions sort numerically (155.0.8059.79 > 99.x).
// A build whose header names a different CPU architecture than the host is skipped (see
// binaryArch) — the release runner must never hand MEMDA_CHROME_PATH a binary this host cannot exec.
function newestManagedChrome(cacheDir, arch = process.arch) {
  let entries;
  try { entries = fs.readdirSync(path.join(cacheDir, 'chrome')); } catch { /* expected: no managed Chrome downloaded */ return null; }
  const version = (name) => (name.split('-').pop() || '').split('.').map(Number);
  const newerFirst = (a, b) => {
    const [x, y] = [version(a), version(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i += 1) if ((y[i] || 0) !== (x[i] || 0)) return (y[i] || 0) - (x[i] || 0);
    return 0;
  };
  for (const dir of entries.filter((name) => name.startsWith('linux')).sort(newerFirst)) {
    let inner;
    try { inner = fs.readdirSync(path.join(cacheDir, 'chrome', dir)).filter((name) => name.startsWith('chrome-linux')); } catch { /* expected: raced with a cache cleanup */ continue; }
    for (const sub of inner) {
      const candidate = path.join(cacheDir, 'chrome', dir, sub, 'chrome');
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        // Skip a build for another CPU architecture (exists + x, cannot exec here).
        // A null arch means "unknown" (empty/odd file): keep today's behaviour and let the
        // capability probe reject it rather than silently dropping a possibly-usable browser.
        const found = binaryArch(candidate);
        if (found && found !== arch) continue;
        return candidate;
      } catch { /* expected: incomplete download */ }
    }
  }
  return null;
}

// Split out of tools/lib-test-env.js (file-size cap) alongside the Chrome-arch helpers above;
// lib-test-env re-exports them unchanged. Small, dependency-free child-env helpers.
function addNodeOptionsRequire(nodeOptions, requiredPath) {
  const flag = `--require=${requiredPath}`;
  const current = String(nodeOptions || '');
  if (current.includes(flag)) return current;
  return current ? `${current} ${flag}` : flag;
}

function makeRunId(now = new Date(), pid = process.pid) {
  return `${now.toISOString().replace(/[:.]/g, '-')}-${pid}`;
}

function uidOf() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

module.exports = { binaryArch, newestManagedChrome, addNodeOptionsRequire, makeRunId, uidOf };
