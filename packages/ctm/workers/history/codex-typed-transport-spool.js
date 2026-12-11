'use strict';

// Derived files keep typed tool transport decoding out of the main heap. This
// module deliberately reuses raw-codex-semantic-projection's bounded JSON
// tokenizer rather than introducing a second parser.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _internal } = require('../../lib/raw-codex-semantic-projection');

const CHUNK = 8192;
const MAX_DEPTH = 8;
const MAX_CACHE_ENTRIES = 8;
// These are disk budgets, not heap allocations. Each decoded stage is bounded;
// with eight nested envelopes the live workspace stays below one GiB.
const MAX_FIELD_BYTES = 64 * 1024 * 1024;
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
const sources = new Map();
let cacheBytes = 0;
let exitHookInstalled = false;
let fileSequence = 0;
function fieldBudget(bytes) {
  if (bytes <= MAX_FIELD_BYTES) return;
  const error = new Error('decoded tool field exceeds the disk workspace limit');
  error.code = 'CTM_CODEX_TYPED_TRANSPORT_DISK_LIMIT'; error.retryable = true; throw error;
}
function cancelled(shouldCancel) {
  if (!shouldCancel?.()) return;
  const error = new Error('typed transport normalization cancelled');
  error.code = 'CTM_READ_POOL_REQUEST_CANCELLED'; error.retryable = true; throw error;
}

function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-typed-transport-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}
function createFile(dir, name) {
  return fs.openSync(path.join(dir, name), 'w', 0o600);
}
function copyFile(source, target, shouldCancel) {
  const input = fs.openSync(source, 'r');
  const buffer = Buffer.alloc(CHUNK);
  let bytes = fs.fstatSync(target).size;
  try { for (;;) { cancelled(shouldCancel); const n = fs.readSync(input, buffer, 0, buffer.length, null); if (!n) break; bytes += n; fieldBudget(bytes); fs.writeSync(target, buffer, 0, n); } }
  finally { fs.closeSync(input); }
}
function decodeFieldToFile(reader, field, dir, name, shouldCancel) {
  const out = createFile(dir, name);
  let bytes = 0;
  try {
    for (let start = field.start; start < field.end;) {
      cancelled(shouldCancel);
      const { text, nextSourceOffset } = _internal.decodeStringChunk(reader, field, start, CHUNK);
      if (nextSourceOffset <= start) throw new Error('JSON string decoder made no progress');
      bytes += Buffer.byteLength(text, 'utf8'); fieldBudget(bytes);
      if (text) fs.writeSync(out, text, null, 'utf8');
      start = nextSourceOffset;
    }
  } finally { fs.closeSync(out); }
  return path.join(dir, name);
}
function copyFieldToFile(reader, field, dir, name, shouldCancel) {
  fieldBudget(field.end - field.start);
  const out = createFile(dir, name);
  try {
    for (let at = field.start; at < field.end; at += CHUNK) {
      cancelled(shouldCancel);
      fs.writeSync(out, reader.slice(at, Math.min(CHUNK, field.end - at)));
    }
  } finally { fs.closeSync(out); }
  return path.join(dir, name);
}
function indexedFile(file, shouldCancel) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const reader = new _internal.Reader(fd, 0, size, fs, shouldCancel);
    let first = 0; while (first < size && /\s/.test(String.fromCharCode(reader.byte(first)))) { cancelled(shouldCancel); first += 1; }
    const root = reader.byte(first);
    if (![91, 123].includes(root)) return { fd, size, reader, unknown: true };
    let index;
    try { index = _internal.scanRecord(fd, 0, size, fs, shouldCancel); }
    catch (error) {
      // This is decoded user output, not the enclosing transcript record.
      // A JSON-looking fragment is ordinary text unless its schema validates.
      if (error.code === 'CTM_CODEX_JSON_INVALID') return { fd, size, reader, unknown: true };
      throw error;
    }
    return { fd, size, index, reader, root };
  } catch (error) { fs.closeSync(fd); throw error; }
}
function scalar(index, reader, fieldPath) {
  const field = index.fields.find(candidate => candidate.path === fieldPath);
  if (!field) return undefined;
  if (!field.scalar) return _internal.one(index, reader, fieldPath);
  try { return JSON.parse(reader.slice(field.start, field.end - field.start).toString('utf8')); } catch { return undefined; }
}
function integer(value) { return Number.isFinite(value) && Number.isInteger(value); }
function bridge(index, reader, root) {
  if (index.fields.some(field => field.container && ['wall_time_seconds', 'exit_code', 'original_token_count', 'session_id'].includes(field.path))) return false;
  const chunk = scalar(index, reader, 'chunk_id');
  const wall = scalar(index, reader, 'wall_time_seconds');
  const exit = scalar(index, reader, 'exit_code');
  const originalTokenCount = scalar(index, reader, 'original_token_count');
  const sessionId = scalar(index, reader, 'session_id');
  const output = index.fields.find(field => field.path === 'output' && !field.scalar && !field.container);
  const keys = new Set(index.fields.map(field => field.path.split('.')[0]).filter(Boolean));
  const running = integer(sessionId) && sessionId > 0;
  const exitValid = integer(exit) || (running && (exit === null || !keys.has('exit_code')));
  return root === 123 && typeof chunk === 'string' && Number.isFinite(wall) && output && exitValid
    && (!keys.has('original_token_count') || (integer(originalTokenCount) && originalTokenCount >= 0))
    && (!keys.has('session_id') || running)
    && [...keys].every(key => ['chunk_id', 'wall_time_seconds', 'exit_code', 'output', 'original_token_count', 'session_id'].includes(key));
}
function arrayTexts(index, reader, root) {
  if (root !== 91) return null;
  if (index.fields.some(field => field.path && !/^\d+(?:\.(?:type|text))?$/.test(field.path))) return null;
  const types = index.fields.filter(field => /^\d+\.type$/.test(field.path));
  if (!types.length || !types.every(field => scalar(index, reader, field.path) === 'input_text')) return null;
  const text = index.fields.filter(field => /^\d+\.text$/.test(field.path) && !field.scalar && !field.container)
    .sort((a, b) => Number(a.path.split('.')[0]) - Number(b.path.split('.')[0]));
  const members = new Set(index.fields.map(field => field.path.match(/^(\d+)(?:\.|$)/)?.[1]).filter(Boolean));
  return text.length === types.length && members.size === types.length ? text : null;
}
function normalizeFile(file, dir, depth, shouldCancel) {
  if (depth > MAX_DEPTH) { const error = new Error('typed tool transport nesting exceeds limit'); error.code = 'CTM_CODEX_TYPED_TRANSPORT_DEPTH_LIMIT'; error.retryable = true; throw error; }
  cancelled(shouldCancel); const source = indexedFile(file, shouldCancel);
  try {
    if (source.unknown) return { recognized: false };
    let fields;
    const isBridge = bridge(source.index, source.reader, source.root);
    if (isBridge) fields = [source.index.fields.find(field => field.path === 'output')];
    else fields = arrayTexts(source.index, source.reader, source.root);
    if (!fields) return { recognized: false };
    const leaves = fields.map((field, index) => decodeFieldToFile(source.reader, field, dir, `leaf-${depth}-${index}.json`, shouldCancel));
    // A validated bridge's output is user content, even if it resembles another
    // envelope. Only the transport block layer may introduce a bridge.
    const nested = isBridge ? leaves.map(() => ({ recognized: false }))
      : leaves.map(leaf => normalizeFile(leaf, dir, depth + 1, shouldCancel));
    // A typed array may contain a transport envelope beside ordinary text. Keep
    // every sibling in original order; only substitute the recognized leaf.
    const chosen = nested.map((result, index) => result.recognized ? result.file : leaves[index]);
    const fileOut = path.join(dir, `normalized-${depth}-${++fileSequence}`);
    const out = createFile(dir, path.basename(fileOut));
    try { chosen.forEach((leaf, index) => { cancelled(shouldCancel); if (index) fs.writeSync(out, '\n'); copyFile(leaf, out, shouldCancel); }); }
    finally { fs.closeSync(out); }
    for (const [index, leaf] of leaves.entries()) if (chosen[index] !== leaf && leaf !== fileOut) fs.rmSync(leaf, { force: true });
    for (const result of nested) if (result.recognized && result.file !== fileOut) fs.rmSync(result.file, { force: true });
    return { recognized: true, file: fileOut, bytes: fs.statSync(fileOut).size };
  } finally { fs.closeSync(source.fd); }
}
function normalizeTypedTransportFile({ reader, field, shouldCancel, retainLiteral = false } = {}) {
  const dir = makeDir();
  try {
    const initial = decodeFieldToFile(reader, field, dir, 'outer.json', shouldCancel);
    const result = normalizeFile(initial, dir, 0, shouldCancel);
    if (!result.recognized) {
      if (retainLiteral) return { recognized: false, file: initial, bytes: fs.statSync(initial).size, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
      fs.rmSync(dir, { recursive: true, force: true }); return result;
    }
    if (result.file !== initial) fs.rmSync(initial, { force: true });
    return { ...result, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  } catch (error) { fs.rmSync(dir, { recursive: true, force: true }); throw error; }
}
function evict(incoming = 0) {
  while (sources.size >= MAX_CACHE_ENTRIES || cacheBytes + incoming > MAX_CACHE_BYTES) {
    const candidate = [...sources.entries()].find(([, entry]) => !entry.leases);
    if (!candidate) return false;
    const [key, entry] = candidate;
    sources.delete(key); cacheBytes -= entry.bytes; entry.cleanup();
  }
  return true;
}
function getNormalizedToolSource({ reader, field, sourceId = '', shouldCancel, retainLiteral = true, mode = 'tool_output' } = {}) {
  if (!exitHookInstalled) { exitHookInstalled = true; process.once('exit', () => disposeNormalizedToolSources()); }
  const stat = reader.fileOps?.fstatSync?.(reader.fd);
  const fence = stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : `${reader.fd}:${reader.start}:${reader.end}`;
  const key = `${mode}:${retainLiteral ? 'literal' : 'typed'}:${sourceId}:${fence}:${field.start}:${field.end}`;
  let entry = sources.get(key);
  if (!entry) {
    const normalized = mode === 'tool_output' ? normalizeTypedTransportFile({ reader, field, shouldCancel, retainLiteral }) : (() => {
      const dir = makeDir();
      try {
        const file = mode === 'raw'
          ? copyFieldToFile(reader, field, dir, 'literal.txt', shouldCancel)
          : decodeFieldToFile(reader, field, dir, 'literal.txt', shouldCancel);
        return { recognized: false, file, bytes: fs.statSync(file).size, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
      } catch (error) { fs.rmSync(dir, { recursive: true, force: true }); throw error; }
    })();
    if (!normalized.recognized && !retainLiteral) { normalized.cleanup?.(); return null; }
    entry = { ...normalized, leases: 0, sourceFieldStart: field.start, sourceFieldEnd: field.end, ordinal: field.start };
    if (stat && entry.bytes <= MAX_FIELD_BYTES && evict(entry.bytes)) { sources.set(key, entry); cacheBytes += entry.bytes; }
    else entry.ephemeral = true;
  } else { sources.delete(key); sources.set(key, entry); }
  entry.leases += 1;
  return {
    file: entry.file, bytes: entry.bytes, sourceFieldStart: entry.sourceFieldStart, sourceFieldEnd: entry.sourceFieldEnd, ordinal: entry.ordinal,
    read(fromNormalizedByte, maxBytes) {
      cancelled(shouldCancel);
      const start = Math.max(0, Math.min(entry.bytes, Number(fromNormalizedByte) || 0));
      const size = Math.max(0, Math.min(64 * 1024, Number(maxBytes) || 0, entry.bytes - start));
      const fd = fs.openSync(entry.file, 'r'); const buffer = Buffer.alloc(size);
      try { fs.readSync(fd, buffer, 0, size, start); cancelled(shouldCancel); } finally { fs.closeSync(fd); }
      return { buffer, start, end: start + size };
    },
    release() {
      if (this.released) return;
      this.released = true; entry.leases = Math.max(0, entry.leases - 1);
      if (entry.ephemeral) entry.cleanup(); else evict();
    },
  };
}
function disposeNormalizedToolSources() {
  for (const entry of sources.values()) { try { entry.cleanup(); } catch { /* expected: process teardown may already have removed an owned temp dir */ } }
  sources.clear(); cacheBytes = 0;
}
module.exports = { normalizeTypedTransportFile, getNormalizedToolSource, disposeNormalizedToolSources, _internal: { cacheStats: () => ({ entries: sources.size, bytes: cacheBytes, entryCap: MAX_CACHE_ENTRIES, byteCap: MAX_CACHE_BYTES }) } };
