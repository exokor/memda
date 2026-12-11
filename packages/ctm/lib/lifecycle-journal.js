'use strict';

// Shared, dependency-free JSONL line-appender for the restart
// breadcrumb journals (memda-lifecycle-<tag>.jsonl written by
// memda-supervisor.js, ctm-lifecycle.jsonl written by server.js's boot
// sequence). Deliberately tiny and self-contained — this is diagnostics
// plumbing, not a log framework, and it must never be able to take down a
// caller that's mid-crash-handling or mid-boot.

const fs = require('fs');
const path = require('path');

// 8 MiB single-rotation cap: once the journal
// crosses this size the whole file is renamed to `.1` (clobbering any prior
// `.1`) and a fresh file starts — one rotation is enough for a breadcrumb
// trail nobody is expected to page back through indefinitely.
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

const _warnedPaths = new Set();

// Appends one JSON line to filePath, creating its directory and rotating the
// file first if it's already at/over maxBytes. Returns true on success,
// false on any failure — NEVER throws. A write failure (missing/read-only
// home dir, full disk, ...) warns once per distinct path so it isn't silent
// forever, then gives up quietly; lifecycle breadcrumbs are best-effort and
// must never be allowed to affect supervision or boot.
function appendLifecycleLine(filePath, record, { fsModule = fs, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  try {
    fsModule.mkdirSync(path.dirname(filePath), { recursive: true });
    let size = 0;
    try {
      size = fsModule.statSync(filePath).size;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    const cap = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_BYTES);
    if (size >= cap) {
      const rotated = `${filePath}.1`;
      try { fsModule.unlinkSync(rotated); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
      try { fsModule.renameSync(filePath, rotated); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    }
    fsModule.appendFileSync(filePath, `${JSON.stringify(record)}\n`);
    return true;
  } catch (err) {
    if (!_warnedPaths.has(filePath)) {
      _warnedPaths.add(filePath);
      try { console.warn(`[lifecycle-journal] append failed for ${filePath}: ${err?.message || err}`); } catch {}
    }
    return false;
  }
}

// Cheap "read the last line" for boot-time breadcrumb reads — reads only a
// bounded tail of the file (never the whole thing, journals can grow to the
// 8 MiB cap) and returns the parsed last complete JSON line, or null if the
// file is missing/empty/unparseable.
function readLastLifecycleLine(filePath, { fsModule = fs, tailBytes = 8192 } = {}) {
  let fd;
  try {
    fd = fsModule.openSync(filePath, 'r');
    const stat = fsModule.fstatSync(fd);
    const size = stat.size;
    if (size === 0) return null;
    const readSize = Math.min(size, Math.max(256, Number(tailBytes) || 8192));
    const buffer = Buffer.alloc(readSize);
    fsModule.readSync(fd, buffer, 0, readSize, size - readSize);
    const text = buffer.toString('utf8');
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) return null;
    const lastLine = lines[lines.length - 1];
    try {
      return JSON.parse(lastLine);
    } catch {
      return null;
    }
  } catch {
    return null;
  } finally {
    if (fd != null) {
      try { fsModule.closeSync(fd); } catch {}
    }
  }
}

module.exports = {
  DEFAULT_MAX_BYTES,
  appendLifecycleLine,
  readLastLifecycleLine,
};
