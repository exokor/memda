'use strict';

// Outside archiving: digest a transcript that has been idle for 15 minutes and whose size differs from the
// size last digested, by streaming it through the same pass the archiver feeds (lib/session-action-digest.js).
// No compression, no pin, no trash: the only write is store.replaceDigest. Runs inside
// workers/transcript-archive-worker.js (op 'digest'); the store is the worker's injected manifest store.
// Every read of a transcript goes through lib/transcript-source.js.

const { createDigestPass } = require('./session-action-digest');
const { createDocWritePass } = require('./agent-doc-writes');
const { createTranscriptReadStream, statTranscript } = require('./transcript-source');
// The same 4 MiB line cap the usage-ledger scanner uses
// (lib/usage-ledger/line-scanner.js:20) -- one constant, so the two readers cannot drift.
const { MAX_LINE_BYTES: DEFAULT_MAX_LINE_BYTES } = require('./usage-ledger/line-scanner');

const DIGEST_IDLE_MS = 15 * 60 * 1000;
const DIGEST_FILES_PER_RUN = 20;
const NL = 0x0a;

// Feed `stream` to `onLine(line, byteStart)` (line without its newline; a final unterminated
// line included). A line longer than `maxLineBytes` is never buffered to completion: its carry
// is dropped, the bytes are discarded to the next newline, and the line is counted in
// `linesDropped` instead of being delivered (same cap and semantics as
// lib/usage-ledger/line-scanner.js). Returns { bytes, linesDropped }.
async function _feedLines(stream, onLine, { maxLineBytes = DEFAULT_MAX_LINE_BYTES } = {}) {
  // A non-numeric cap must not silently disable the bound: fall back to the shared default.
  const requestedCap = Number(maxLineBytes);
  const cap = Number.isFinite(requestedCap) ? Math.max(0, Math.floor(requestedCap)) : DEFAULT_MAX_LINE_BYTES;
  let carry = null;
  let carryLength = 0;
  let lineStart = 0;
  let chunkOffset = 0;
  let bytes = 0;
  let linesDropped = 0;
  let skipping = false;
  for await (const chunk of stream) {
    bytes += chunk.length;
    let i = 0;
    // An oversize line already in progress: discard to its newline.
    if (skipping) {
      const nl = chunk.indexOf(NL);
      if (nl < 0) { chunkOffset += chunk.length; continue; }
      linesDropped += 1;
      lineStart = chunkOffset + nl + 1;
      skipping = false;
      i = nl + 1;
    }
    for (;;) {
      const nl = chunk.indexOf(NL, i);
      if (nl < 0) break;
      const segLen = nl - i;
      if (carryLength + segLen > cap) {
        // Oversize line terminated in this chunk: count it, never deliver it.
        carry = null; carryLength = 0;
        linesDropped += 1;
        lineStart = chunkOffset + nl + 1;
        i = nl + 1;
        continue;
      }
      const head = chunk.subarray(i, nl);
      onLine(carry ? Buffer.concat([carry, head]) : head, lineStart);
      carry = null; carryLength = 0;
      lineStart = chunkOffset + nl + 1;
      i = nl + 1;
    }
    if (i < chunk.length) {
      const segLen = chunk.length - i;
      if (carryLength + segLen > cap) {
        // Over the cap before the line ended: drop the carry and skip to the next newline.
        carry = null; carryLength = 0; skipping = true;
      } else {
        const rest = Buffer.from(chunk.subarray(i));
        carry = carry ? Buffer.concat([carry, rest]) : rest;
        carryLength += segLen;
      }
    }
    chunkOffset += chunk.length;
  }
  if (skipping) linesDropped += 1; // the final oversize line ran to EOF without a newline
  else if (carry) onLine(carry, lineStart);
  return { bytes, linesDropped };
}

/**
 * Digest one file and replace its rows. `target` = { sourcePath, provider, sessionId }.
 * The SAME read also feeds the agent-doc-write pass (lib/agent-doc-writes.js), so a file whose
 * digest is already current but whose doc-write scan is not is still read once and both are written.
 * `target.digestStale` / `target.docWriteStale` (both default true) say which of the two the caller
 * found stale; a pass that is not stale is not run and not written.
 * The doc-write pass also reports its doc SNAPSHOTS, and they are written in the same
 * replaceDocWrites transaction (4th argument) as the payload rows of that one read.
 * @returns {Promise<{ rows: number, size: number, docRows: number, docSnapshots: number, wroteDigest: boolean, wroteDocWrites: boolean }>}
 */
async function digestFile(store, target) {
  const st = await statTranscript(target.sourcePath);
  if (!st.exists) throw Object.assign(new Error(`transcript is missing: ${target.sourcePath}`), { code: 'member_missing' });
  const size = Number(st.size);
  const wantDigest = target.digestStale !== false;
  const wantDocWrites = target.docWriteStale !== false && typeof store.replaceDocWrites === 'function';
  const pass = wantDigest
    ? createDigestPass({ provider: target.provider, sessionId: target.sessionId, sourcePath: target.sourcePath, sourceSize: size })
    : null;
  const docPass = wantDocWrites
    ? createDocWritePass({ provider: target.provider, sessionId: target.sessionId, sourcePath: target.sourcePath, sourceSize: size })
    : null;
  // A 0-byte file has no range to read (end: -1 is out of range); it still records "digested at size 0".
  const read = size === 0
    ? { bytes: 0, linesDropped: 0 }
    : await _feedLines(createTranscriptReadStream(target.sourcePath, { end: size - 1 }), (line, byteStart) => {
      if (pass) pass.onLine(line, byteStart);
      if (docPass) docPass.onLine(line, byteStart);
    });
  if (read.bytes !== size) throw Object.assign(new Error(`transcript changed while it was read: ${target.sourcePath}`), { code: 'source_changed' });
  const rows = pass ? pass.finish() : [];
  const docRows = docPass ? docPass.finish() : [];
  const docSnapshots = docPass ? docPass.snapshots() : [];
  if (pass) await store.replaceDigest(target.sourcePath, rows);
  if (docPass) await store.replaceDocWrites(target.sourcePath, size, docRows, docSnapshots);
  return {
    rows: rows.length, size, docRows: docRows.length, docSnapshots: docSnapshots.length,
    linesDropped: read.linesDropped, wroteDigest: Boolean(pass), wroteDocWrites: Boolean(docPass),
  };
}

// Idle files whose size has no digest yet, found on disk: Claude main files by project directory, Codex rollouts by
// path. A cursor stays where it was while stale files are left over, so the next run continues with them.
//
// A file is a candidate when its DIGEST size differs OR its DOC-WRITE scan differs (a source that
// was digested before this pass existed, or that a bumped DOC_WRITE_PASS_VERSION invalidated). One
// combined list under the same limit: the two watermarks are independent, so a doc-write-only candidate
// is read once and only its doc-write rows are rewritten. A store that does not implement the doc-write
// methods (an older worker, a test stub) is treated as doc-write-tracking-off and behaves exactly as it
// did before this pass existed.
async function _candidates(opts, limit, result) {
  const store = opts.store;
  const docWriteTracked = typeof store.docWriteScanSizes === 'function';
  const idleBeforeMs = (typeof opts.now === 'function' ? opts.now() : Number(opts.now) || Date.now()) - DIGEST_IDLE_MS;
  const out = [];
  const lanes = [
    ['claude', opts.discoverClaudeUnits, opts.claudeDigestAfter, 'nextClaudeDigestAfter'],
    ['codex', opts.discoverFlatUnits && opts.codexSessionsDir ? opts.discoverFlatUnits : null, opts.codexDigestAfter, 'nextCodexDigestAfter'],
  ];
  for (const [provider, discover, after, key] of lanes) {
    if (typeof discover !== 'function' || out.length >= limit) continue;
    const found = await discover(provider === 'claude'
      ? { store, projectsRoot: opts.projectsRoot, dataDir: opts.dataDir, afterPath: after || '', limit: opts.scanLimit }
      : { store, provider, root: opts.codexSessionsDir, afterPath: after || '', limit: opts.scanLimit });
    const files = [];
    for (const unit of found.units) {
      for (const member of unit.members) {
        if (provider === 'claude' && member.memberKind !== 'main') continue;
        const mtimeMs = provider === 'claude' ? member.mtimeMs : unit.mtimeMs;
        if (mtimeMs >= idleBeforeMs) continue;
        files.push({ sourcePath: member.sourcePath, provider, size: provider === 'claude' ? member.size : unit.size, sessionId: String(unit.ctmSessionId || unit.unitId) });
      }
    }
    const paths = files.map((f) => f.sourcePath);
    const sizes = files.length ? await store.digestSizes(paths) : {};
    const docSizes = files.length && docWriteTracked ? await store.docWriteScanSizes(paths) : {};
    const stale = files
      .map((f) => ({ ...f, digestStale: sizes[f.sourcePath] !== f.size, docWriteStale: docWriteTracked && docSizes[f.sourcePath] !== f.size }))
      .filter((f) => f.digestStale || f.docWriteStale);
    const room = limit - out.length;
    for (const f of stale.slice(0, room)) {
      out.push({ sourcePath: f.sourcePath, provider, sessionId: f.sessionId, digestStale: f.digestStale, docWriteStale: f.docWriteStale });
    }
    result[key] = stale.length > room ? (after || '') : found.nextAfter;
  }
  return out;
}

/**
 * One digest run (scheduler job transcript-archive, digest step): up to `digestLimit` (20) idle files whose size
 * differs from the last digested size, or whose agent-doc-write scan is missing/stale. Non-primary instances
 * write nothing.
 * opts: { store, isPrimary, now?, digestLimit?, codexSessionsDir?, claudeDigestAfter?, codexDigestAfter?, scanLimit?, discoverFlatUnits?, discoverClaudeUnits? }
 */
async function runDigestCycle(opts = {}) {
  const result = { digested: 0, rows: 0, doc_write_files: 0, doc_write_rows: 0, doc_snapshots: 0, skipped: '', errors: [], nextClaudeDigestAfter: '', nextCodexDigestAfter: '' };
  if (opts.isPrimary !== true) { result.skipped = 'not_primary'; return result; }
  const limit = Math.max(1, Number(opts.digestLimit) || DIGEST_FILES_PER_RUN);
  for (const target of await _candidates(opts, limit, result)) {
    try {
      const done = await digestFile(opts.store, target);
      result.digested += 1;
      result.rows += done.rows;
      if (done.wroteDocWrites) {
        result.doc_write_files += 1;
        result.doc_write_rows += done.docRows;
        result.doc_snapshots += done.docSnapshots;
      }
    } catch (err) {
      result.errors.push({ path: target.sourcePath, code: (err && err.code) || String((err && err.message) || err) });
    }
  }
  return result;
}

module.exports = { digestFile, runDigestCycle, _feedLines, DIGEST_IDLE_MS, DIGEST_FILES_PER_RUN };
