'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { defaultSessionsDir } = require('@memda/shared/memda-sessions-dir');
const { isPartRecordType } = require('@memda/shared/transcript-record-type');
// Every read and stat of a session log goes through CTM's one transcript resolver, so a log
// the archiver moved aside is still read (from its `.jsonl.zst`) and is never mistaken for an absent file.
const transcriptSource = require('@memda/ctm/lib/transcript-source');
// The ONE id -> transcript-file resolver: a log the agent nested (`<root>/<slug>/<id>.jsonl`,
// session-files.js:108-119 resolveSessionFile) is found as well as the flat `<root>/<id>.jsonl`.
const { findSessionFile } = require('@memda/ctm/lib/memda-transcript');
// The id -> file primitives (flat path, id validation, and the nested-aware `existingSessionPath`),
// extracted to keep this file inside its ratchet.
const { sessionPath, safeSessionId, existingSessionPath, pathExists } = require('./session-transcript-paths');

const DEFAULT_LIMIT_BYTES = 1024 * 1024;
const MAX_RANGE_BYTES = 4 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
const MAX_JSONL_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_STATE_ITEMS = 20_000;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

class WorkspaceReplay {
  constructor({
    sessionsDir = defaultSessionsDir(),
    now = () => new Date().toISOString(),
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    restoreTranscript = (input) => require('./ctm-transcript-restore-client').restoreTranscriptViaCtm(input),
  } = {}) {
    this.restoreTranscript = restoreTranscript;
    this.sessionsDir = sessionsDir;
    this.now = now;
    this._appendQueues = new Map();
    this._cursors = new Map();
    this.lastAppendError = null;
    this.lockTimeoutMs = Math.max(10, Number(lockTimeoutMs) || DEFAULT_LOCK_TIMEOUT_MS);
  }

  async resolveSessionPath(sessionId, { transcriptPath = '' } = {}) {
    return findSessionPath(sessionId, { transcriptPath, sessionsDir: this.sessionsDir });
  }

  appendRecord(sessionId, record = {}, opts = {}) {
    // CREATE/append site: `sessionPath` names the flat file a NEW log is created at (unchanged).
    const transcriptPath = opts.transcriptPath || sessionPath(this.sessionsDir, sessionId);
    const previous = this._appendQueues.get(transcriptPath) || Promise.resolve();
    const operation = this._settleQueuedAppend(previous).then(() => this._withTranscriptLock(
      transcriptPath,
      () => this._appendRecord(sessionId, transcriptPath, record),
    ));
    this._appendQueues.set(transcriptPath, operation);
    operation.finally(() => {
      if (this._appendQueues.get(transcriptPath) === operation) this._appendQueues.delete(transcriptPath);
    }).catch((error) => { this.lastAppendError = error; });
    return operation;
  }

  async _settleQueuedAppend(operation) {
    try {
      await operation;
    } catch (error) {
      // A failed append must not poison the per-session queue forever, but it
      // must remain observable to health/status callers.
      this.lastAppendError = error;
    }
  }

  async _appendRecord(sessionId, transcriptPath, record) {
    await fsp.mkdir(path.dirname(transcriptPath), { recursive: true });
    await ensureAppendable(transcriptPath, this.restoreTranscript);
    const cursor = await this._loadCursorFast(transcriptPath);
    const offset = cursor.size;
    const seq = isSafeSeq(record.seq) ? record.seq : cursor.sequence;
    const normalized = {
      provider: 'memda',
      version: 'memda-jsonl-v1',
      ...record,
      sessionId,
      ...(isSafeSeq(seq) ? { seq } : {}),
      uuid: record.uuid || crypto.randomUUID(),
      timestamp: record.timestamp || this.now(),
    };
    const line = JSON.stringify(normalized) + '\n';
    await fsp.appendFile(transcriptPath, line, 'utf8');
    const bytes = Buffer.byteLength(line);
    const stat = await fsp.stat(transcriptPath);
    if (isSafeSeq(seq)) {
      const nextCursor = { inode: stat.ino, size: stat.size, sequence: seq + 1 };
      this._cursors.set(transcriptPath, nextCursor);
      await persistCursor(transcriptPath, nextCursor).catch((error) => { this.lastAppendError = error; });
    } else {
      this._cursors.delete(transcriptPath);
    }
    return {
      sessionId,
      transcriptPath,
      offset,
      bytes,
      nextOffset: offset + bytes,
      record: normalized,
    };
  }

  async _loadCursor(transcriptPath) {
    const stat = await statOrNull(transcriptPath);
    if (!stat) return { inode: null, size: 0, sequence: 0 };
    const cached = this._cursors.get(transcriptPath);
    if (cursorMatches(cached, stat)) return cached;
    const durable = await readCursor(transcriptPath);
    if (cursorMatches(durable, stat)) {
      this._cursors.set(transcriptPath, durable);
      return durable;
    }
    const rebuilt = { inode: stat.ino, size: stat.size, sequence: await countJsonlRecords(transcriptPath) };
    this._cursors.set(transcriptPath, rebuilt);
    await persistCursor(transcriptPath, rebuilt).catch((error) => { this.lastAppendError = error; });
    return rebuilt;
  }

  async _loadCursorFast(transcriptPath) {
    const stat = await statOrNull(transcriptPath);
    if (!stat) return { inode: null, size: 0, sequence: 0 };
    const cached = this._cursors.get(transcriptPath);
    if (cursorMatches(cached, stat)) return cached;
    const durable = await readCursor(transcriptPath);
    if (cursorMatches(durable, stat)) {
      this._cursors.set(transcriptPath, durable);
      return durable;
    }
    return { inode: stat.ino, size: stat.size, sequence: null };
  }

  async getCompactionSourceToken(sessionId, { transcriptPath = '' } = {}) {
    // READ site: the durable token of the log this session HAS (flat or the agent's nested one).
    const target = transcriptPath || existingSessionPath(this.sessionsDir, sessionId);
    const previous = this._appendQueues.get(target);
    if (previous) await this._settleQueuedAppend(previous);
    return this._withTranscriptLock(target, async () => durableSourceToken(target));
  }

  async captureCompactionSource(sessionId, { transcriptPath = '', snapshotLive } = {}) {
    if (typeof snapshotLive !== 'function') throw new TypeError('snapshotLive callback is required');
    // READ site: capture the durable source of the log this session HAS (flat or the agent's nested one)
    // instead of reading a nested log as "no log". The real pipeline reaches here through
    // transcript-writer's `getCompactionSourceToken`, which runs `ensureSessionRecord` first — so the
    // flat record already exists and flat-first precedence keeps capture and commit on the same file.
    const target = transcriptPath || existingSessionPath(this.sessionsDir, sessionId);
    // Writes queued through this WorkspaceReplay instance are ordered with the
    // same canonical session owner, so finish them before taking the correlated
    // durable/live snapshot. A writer from another instance or process still
    // appears as lock contention below and fails closed.
    const previous = this._appendQueues.get(target);
    if (previous) await this._settleQueuedAppend(previous);
    // The writer gate is the correlation proof between the durable version and
    // the caller's synchronous live snapshot. A separate process can no longer
    // slip an append between independent "is locked?" and stat probes. After
    // draining this instance's ordered writes above, any remaining contention
    // belongs to an uncorrelated writer and must fail closed.
    return this._withTranscriptLock(target, async (lock) => {
      const sourceToken = await durableSourceToken(target);
      const snapshot = snapshotLive();
      if (snapshot && typeof snapshot.then === 'function') {
        throw new TypeError('snapshotLive must be synchronous');
      }
      return {
        durableSourceToken: sourceToken,
        currentDurableSourceToken: sourceToken,
        activeLockAtCaptureStart: lock.contended,
        sourceChanged: lock.contended,
        snapshot,
      };
    });
  }

  async ensureSessionRecord(sessionId, record = {}, { transcriptPath = '' } = {}) {
    // CREATE site: `sessionPath` names the flat file a NEW log is created at (unchanged).
    const target = transcriptPath || sessionPath(this.sessionsDir, sessionId);
    const previous = this._appendQueues.get(target) || Promise.resolve();
    const operation = this._settleQueuedAppend(previous).then(() => this._withTranscriptLock(target, async () => {
      const token = await durableSourceToken(target);
      if (token.exists && token.size > 0) return null;
      return this._appendRecord(sessionId, target, record);
    }));
    this._appendQueues.set(target, operation);
    operation.finally(() => {
      if (this._appendQueues.get(target) === operation) this._appendQueues.delete(target);
    }).catch((error) => { this.lastAppendError = error; });
    return operation;
  }

  appendPart(sessionId, partType, data = {}, opts = {}) {
    return this.appendRecord(sessionId, {
      type: 'memda_part',
      cwd: opts.cwd || '',
      chatSessionId: opts.chatSessionId || '',
      parentUuid: opts.parentUuid || null,
      partType: partType || 'event',
      data: data && typeof data === 'object' ? data : {},
    }, opts);
  }

  /**
   * Serialize the durable generation CAS across WorkspaceReplay instances.
   * The last validation, append+fsync, and live installation are deliberately
   * synchronous while the filesystem lock is held: JavaScript cannot run a
   * queued append or AbortSignal listener between those three operations.
   */
  async commitCompactionCheckpoint(sessionId, {
    row,
    expectedDurableSourceToken = null,
    validateLive,
    applyLive,
    transcriptPath = '',
  } = {}) {
    // WRITE site: `sessionPath` names the flat file a checkpoint is WRITTEN to (unchanged).
    const target = transcriptPath || sessionPath(this.sessionsDir, sessionId);
    const previous = this._appendQueues.get(target);
    if (previous) await this._settleQueuedAppend(previous);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    return this._withTranscriptLock(target, async () => {
      await ensureAppendable(target, this.restoreTranscript);
      const currentSourceToken = await durableSourceToken(target);
      if (!durableSourceTokensEqual(currentSourceToken, expectedDurableSourceToken)) {
        return { committed: false, code: 'COMPACTION_SOURCE_CHANGED', durableSourceToken: currentSourceToken };
      }

      const cursor = await this._loadCursorFast(target);
      if (typeof validateLive !== 'function' || !validateLive()) {
        return { committed: false, code: 'COMPACTION_SOURCE_CHANGED' };
      }
      const record = {
        provider: 'memda',
        version: 'memda-jsonl-v1',
        ...(row || {}),
        sessionId,
        ...(isSafeSeq(row?.seq)
          ? { seq: row.seq }
          : isSafeSeq(cursor.sequence) ? { seq: cursor.sequence } : {}),
        uuid: row?.uuid || crypto.randomUUID(),
        timestamp: row?.timestamp || this.now(),
      };
      const line = `${JSON.stringify(record)}\n`;
      const handle = fs.openSync(target, 'a', 0o600);
      const offset = fs.fstatSync(handle).size;
      try {
        if (!validateLive()) return { committed: false, code: 'COMPACTION_SOURCE_CHANGED' };
        fs.writeSync(handle, line, null, 'utf8');
        fs.fsyncSync(handle);
        try {
          if (typeof applyLive !== 'function' || applyLive() !== true) {
            fs.ftruncateSync(handle, offset);
            fs.fsyncSync(handle);
            return { committed: false, code: 'COMPACTION_SOURCE_CHANGED' };
          }
        } catch (error) {
          fs.ftruncateSync(handle, offset);
          fs.fsyncSync(handle);
          error.code = error.code || 'COMPACTION_TARGET_IMMUTABLE';
          throw error;
        }
      } finally {
        fs.closeSync(handle);
      }
      const stat = await fsp.stat(target);
      if (isSafeSeq(record.seq)) {
        const nextCursor = { inode: stat.ino, size: stat.size, sequence: record.seq + 1 };
        this._cursors.set(target, nextCursor);
        await persistCursor(target, nextCursor).catch((error) => { this.lastAppendError = error; });
      } else {
        this._cursors.delete(target);
      }
      return { committed: true, record, transcriptPath: target, offset };
    });
  }

  async _withTranscriptLock(transcriptPath, callback) {
    const lock = await this._acquireTranscriptLock(transcriptPath);
    try {
      return await callback(lock);
    } finally {
      await lock.release();
    }
  }

  async _acquireTranscriptLock(transcriptPath) {
    await fsp.mkdir(path.dirname(transcriptPath), { recursive: true });
    const lockPath = `${transcriptPath}.append-lock.sqlite`;
    const deadline = Date.now() + this.lockTimeoutMs;
    let contended = false;
    for (;;) {
      const token = crypto.randomUUID();
      let connection = null;
      try {
        connection = new Database(lockPath, { timeout: 0 });
        connection.pragma('busy_timeout = 0');
        connection.exec('BEGIN EXCLUSIVE');
        let released = false;
        return {
          lockPath,
          token,
          contended,
          // Kept non-public by convention; tests use it only to model a
          // process losing its OS lock while a delayed release closure remains.
          _connection: connection,
          release: async () => {
            if (released) return false;
            released = true;
            if (!connection.open) return false;
            try {
              connection.exec('COMMIT');
              return true;
            } finally {
              connection.close();
            }
          },
        };
      } catch (error) {
        try { connection?.close(); }
        catch (closeError) { this.lastAppendError = closeError; }
        if (error?.code !== 'SQLITE_BUSY') throw error;
        contended = true;
      }
      if (Date.now() >= deadline) {
        const timeout = new Error('Timed out acquiring the transcript append lock.');
        timeout.code = 'COMPACTION_PERSISTENCE_FAILED';
        throw timeout;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  async replayRange(sessionId, opts = {}) {
    const transcriptPath = await this.resolveSessionPath(sessionId, opts);
    if (!transcriptPath) return emptyReplay(sessionId, opts);

    const stat = await transcriptSource.statTranscriptOrThrow(transcriptPath);
    const startOffset = clampNumber(opts.offset, 0, stat.size);
    const requestedSequence = clampNumber(opts.sequence, 0, Number.MAX_SAFE_INTEGER);
    const limitBytes = Math.min(MAX_RANGE_BYTES, Math.max(1, Number(opts.limitBytes || opts.limit || DEFAULT_LIMIT_BYTES)));
    const raw = await readRange(transcriptPath, startOffset, limitBytes);
    const parsed = parseJsonlBuffer(raw.buffer, startOffset, startOffset > 0 ? requestedSequence : 0);
    const nextOffset = parsed.nextOffset;
    const records = parsed.records.filter((entry) => startOffset > 0 || entry.sequence >= requestedSequence);

    return {
      sessionId,
      transcriptPath,
      offset: startOffset,
      sequence: requestedSequence,
      records,
      nextOffset,
      nextSequence: records.length ? records[records.length - 1].sequence + 1 : parsed.nextSequence,
      fileSize: stat.size,
      eof: nextOffset >= stat.size,
    };
  }

  async rebuildState(sessionId, opts = {}) {
    const transcriptPath = await this.resolveSessionPath(sessionId, opts);
    if (!transcriptPath) return { ...emptyState(sessionId), workspace: await workspaceStatus(opts.cwd || '') };

    const stat = await transcriptSource.statTranscriptOrThrow(transcriptPath);
    const state = emptyState(sessionId);
    state.transcriptPath = transcriptPath;
    state.fileSize = stat.size;
    const maxItems = Math.max(100, Math.min(100_000, Number(opts.maxStateItems) || DEFAULT_STATE_ITEMS));
    Object.defineProperty(state, '_maxItems', { value: maxItems, enumerable: false });

    for await (const entry of iterateJsonlRecords(transcriptPath)) {
      state.nextOffset = entry.nextOffset;
      state.nextSequence = entry.sequence + 1;
      const record = entry.record;
      if (record.type === 'session_meta') {
        state.meta = {
          ...state.meta,
          ...pick(record, ['sessionId', 'chatSessionId', 'cwd', 'label', 'modelId', 'modelProvider', 'runtimeMode', 'gitBranch', 'agent', 'mode', 'timestamp']),
        };
        if (record.cwd) state.cwd = record.cwd;
        continue;
      }
      if (record.cwd && !state.cwd) state.cwd = record.cwd;
      if (record.type === 'user' || record.type === 'assistant') {
        pushBounded(state.messages, {
          sequence: entry.sequence,
          offset: entry.offset,
          uuid: record.uuid || '',
          parentUuid: record.parentUuid || null,
          role: record.message?.role || record.type,
          text: extractText(record.message?.content ?? record.message ?? record.content),
          timestamp: record.timestamp || '',
        }, maxItems, state);
        continue;
      }
      if (isPartRecordType(record.type)) {
        const part = {
          sequence: entry.sequence,
          seq: entry.seq,
          offset: entry.offset,
          uuid: record.uuid || '',
          parentUuid: record.parentUuid || null,
          partType: record.partType || 'event',
          data: record.data || {},
          timestamp: record.timestamp || '',
        };
        pushBounded(state.parts, part, maxItems, state);
        if (isToolPart(part)) {
          pushBounded(state.tools, part, maxItems, state);
        }
        if (isPermissionPart(part)) {
          pushBounded(state.permissions, part, maxItems, state);
        }
        if (isUsagePart(part)) {
          pushBounded(state.usage, part.data.usage || part.data.tokens || part.data, maxItems, state);
        }
        if (isErrorPart(part)) {
          pushBounded(state.errors, part, maxItems, state);
        }
        if (isArtifactPart(part)) {
          pushBounded(state.artifacts, part, maxItems, state);
        }
        if (isDiagnosticPart(part)) {
          pushBounded(state.diagnostics, part, maxItems, state);
        }
        if (isRuntimePart(part)) {
          collectRuntimePart(state, part);
        }
      }
    }

    state.workspace = await workspaceStatus(opts.cwd || state.cwd || state.meta.cwd || '');
    return state;
  }
}

async function durableSourceToken(transcriptPath) {
  const stat = await statOrNull(transcriptPath);
  return stat
    ? { version: 1, exists: true, device: stat.state === 'plain' ? Number(stat.dev) : null, inode: stat.state === 'plain' ? Number(stat.ino) : null, size: Number(stat.size) }
    : { version: 1, exists: false, device: null, inode: null, size: 0 };
}

function durableSourceTokensEqual(left, right) {
  return Boolean(left && right)
    && left.version === right.version
    && left.exists === right.exists
    && left.device === right.device
    && left.inode === right.inode
    && left.size === right.size;
}

async function findSessionPath(sessionId, { transcriptPath = '', sessionsDir = defaultSessionsDir() } = {}) {
  if (transcriptPath && await pathExists(transcriptPath)) return transcriptPath;
  if (!sessionId) return '';
  const roots = [
    sessionsDir,
    process.env.MEMDA_SESSIONS_DIR,
    process.env.MEMDA_DEV_DIR ? path.join(process.env.MEMDA_DEV_DIR, 'sessions') : '',
    process.env.MEMDA_DATA_DIR ? path.join(process.env.MEMDA_DATA_DIR, 'sessions') : '',
    path.join(os.homedir(), '.memda', 'sessions'),
  ].filter(Boolean);
  // The one id validation, before any join: exactly the ids `sessionPath()` used to reject here.
  const id = safeSessionId(sessionId);
  for (const root of [...new Set(roots)]) {
    try {
      // Nested-aware: the flat `<root>/<id>.jsonl` first, else the agent's own
      // `<root>/<slug>/<id>.jsonl` (session-files.js:108-119 resolveSessionFile).
      const candidate = findSessionFile(root, id);
      if (candidate) return candidate;
    } catch {
      /* expected: a probe that fails on a sessions root this process cannot read (EACCES/ELOOP —
         another user's ~/.memda, a broken symlink) simply does not contribute a candidate, and the
         loop keeps probing the remaining roots — the caller sees '' only when every root failed to
         yield the session. */
    }
  }
  return '';
}

async function readRange(filePath, offset, limitBytes) {
  const stat = await transcriptSource.statTranscriptOrThrow(filePath);
  const length = Math.min(limitBytes, Math.max(0, stat.size - offset));
  const buffer = await transcriptSource.readTranscriptRange(filePath, offset, offset + length);
  return { buffer, nextOffset: offset + buffer.length };
}

function parseJsonlBuffer(buffer, baseOffset, baseSequence) {
  const lastNewline = buffer.lastIndexOf(0x0a);
  if (lastNewline < 0) return { records: [], nextOffset: baseOffset, nextSequence: baseSequence };
  const complete = buffer.subarray(0, lastNewline + 1);
  const parsed = parseJsonlRange(complete.toString('utf8'), baseOffset, baseSequence);
  return { ...parsed, nextOffset: baseOffset + complete.length };
}

function parseJsonlRange(text, baseOffset, baseSequence) {
  const records = [];
  const lines = text.split('\n');
  const completeLineCount = text.endsWith('\n') ? lines.length - 1 : lines.length - 1;
  let cursor = baseOffset;
  let sequence = clampNumber(baseSequence, 0, Number.MAX_SAFE_INTEGER);
  for (let i = 0; i < completeLineCount; i++) {
    const line = lines[i];
    const bytes = Buffer.byteLength(line + '\n');
    if (line.trim()) {
      try {
        const record = JSON.parse(line);
        records.push({
          sequence,
          seq: isSafeSeq(record.seq) ? record.seq : sequence,
          offset: cursor,
          nextOffset: cursor + bytes,
          record,
          raw: line,
        });
        sequence++;
      } catch {
        sequence++;
      }
    }
    cursor += bytes;
  }
  return {
    records,
    tail: text.endsWith('\n') ? '' : lines[lines.length - 1],
    nextSequence: sequence,
  };
}

function emptyReplay(sessionId, opts = {}) {
  return {
    sessionId,
    transcriptPath: '',
    offset: clampNumber(opts.offset, 0, Number.MAX_SAFE_INTEGER),
    sequence: clampNumber(opts.sequence, 0, Number.MAX_SAFE_INTEGER),
    records: [],
    nextOffset: 0,
    nextSequence: clampNumber(opts.sequence, 0, Number.MAX_SAFE_INTEGER),
    fileSize: 0,
    eof: true,
  };
}

function emptyState(sessionId) {
  return {
    sessionId,
    transcriptPath: '',
    cwd: '',
    meta: {},
    messages: [],
    parts: [],
    tools: [],
    permissions: [],
    usage: [],
    errors: [],
    artifacts: [],
    diagnostics: [],
    runtime: {
      threads: [],
      turns: [],
      items: [],
      events: [],
      latestSeq: -1,
    },
    workspace: { cwd: '', available: false, reason: 'missing_cwd' },
    nextOffset: 0,
    nextSequence: 0,
    fileSize: 0,
  };
}

async function countJsonlRecords(filePath) {
  try {
    let count = 0;
    if (!filePath || !await pathExists(filePath)) return count;
    for await (const _entry of iterateJsonlRecords(filePath)) count++;
    return count;
  } catch {
    return 0;
  }
}

async function workspaceStatus(cwd) {
  if (!cwd) return { cwd: '', available: false, reason: 'missing_cwd' };
  try {
    const stat = await fsp.stat(cwd);
    return { cwd, available: stat.isDirectory(), reason: stat.isDirectory() ? '' : 'not_directory' };
  } catch {
    return { cwd, available: false, reason: 'missing' };
  }
}

async function *iterateJsonlRecords(filePath) {
  const stream = transcriptSource.createTranscriptReadStream(filePath, { highWaterMark: READ_CHUNK_BYTES });
  let position = 0;
  let sequence = 0;
  let pending = Buffer.alloc(0);
  try {
    for await (const read of stream) {
      const chunkStart = position - pending.length;
      position += read.length;
      pending = pending.length ? Buffer.concat([pending, read]) : read;
      let cursor = 0;
      for (;;) {
        const newline = pending.indexOf(0x0a, cursor);
        if (newline < 0) break;
        const line = pending.subarray(cursor, newline);
        const offset = chunkStart + cursor;
        const nextOffset = chunkStart + newline + 1;
        if (line.length > MAX_JSONL_LINE_BYTES) {
          const error = new Error(`Workspace replay record exceeds ${MAX_JSONL_LINE_BYTES} bytes`);
          error.code = 'MEMDA_REPLAY_RECORD_TOO_LARGE';
          throw error;
        }
        if (line.toString('utf8').trim()) {
          try {
            const raw = line.toString('utf8');
            const record = JSON.parse(raw);
            yield { sequence, seq: isSafeSeq(record.seq) ? record.seq : sequence, offset, nextOffset, record, raw };
          } catch {
            /* expected: JSON.parse throws on a torn last line of a JSONL journal that is
               still being appended to, or on a line corrupted by a crash mid-write; that
               one record is skipped, `sequence` still advances so offsets stay aligned,
               and the caller keeps replaying the surrounding valid records. */
          }
          sequence += 1;
        }
        cursor = newline + 1;
      }
      pending = pending.subarray(cursor);
      if (pending.length > MAX_JSONL_LINE_BYTES) {
        const error = new Error(`Workspace replay record exceeds ${MAX_JSONL_LINE_BYTES} bytes`);
        error.code = 'MEMDA_REPLAY_RECORD_TOO_LARGE';
        throw error;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    stream.destroy();
  }
}

function cursorPath(transcriptPath) {
  return `${transcriptPath}.cursor.json`;
}

function cursorMatches(cursor, stat) {
  return !!cursor && Number(cursor.inode) === Number(stat.ino) && Number(cursor.size) === Number(stat.size)
    && isSafeSeq(Number(cursor.sequence));
}

async function readCursor(transcriptPath) {
  try { return JSON.parse(await fsp.readFile(cursorPath(transcriptPath), 'utf8')); }
  catch { return null; }
}

async function persistCursor(transcriptPath, cursor) {
  const target = cursorPath(transcriptPath);
  const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fsp.writeFile(temp, `${JSON.stringify(cursor)}\n`, { mode: 0o600 });
  await fsp.rename(temp, target);
}

async function statOrNull(filePath) {
  try { return await transcriptSource.statTranscriptOrThrow(filePath); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// An append goes to a plain log. An archived one is restored first: by default Memda asks CTM to restore it by
// path (ctm-transcript-restore-client), and a caller may inject its own `restore`. A missing restore function
// (`restore_first`) or a restore that leaves the log non-plain (`restore_failed`) refuses the append, never redirecting it
// to a fresh file next to the archive.
async function ensureAppendable(transcriptPath, restore) {
  const before = await statOrNull(transcriptPath);
  if (!before || before.state === 'plain') return;
  const fail = (code, state) => Object.assign(new Error(`Memda transcript ${transcriptPath} is ${state}; restore it before appending`), { code, transcriptPath });
  if (typeof restore !== 'function') throw fail('restore_first', before.state);
  await restore({ sourcePath: transcriptPath, provider: 'memda' });
  const after = await statOrNull(transcriptPath);
  if (!after || after.state !== 'plain') throw fail('restore_failed', after ? after.state : 'missing');
}

function pushBounded(list, value, maxItems, state) {
  list.push(value);
  if (list.length <= maxItems) return;
  list.shift();
  state.truncated = true;
  state.truncatedItems = (state.truncatedItems || 0) + 1;
}

function extractText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part) return '';
        if (typeof part === 'string') return part;
        return part.text || part.content || '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return content.text || content.content || '';
}

function pick(record, keys) {
  const out = {};
  for (const key of keys) {
    if (record[key] !== undefined) out[key] = record[key];
  }
  return out;
}

function isToolPart(part) {
  return part.partType === 'tool'
    || part.partType === 'tool_call'
    || part.partType === 'tool_result'
    || part.partType === 'tool_done';
}

function isPermissionPart(part) {
  return part.partType === 'permission'
    || part.partType === 'approval_request'
    || part.partType === 'approval_response'
    || part.data.state === 'permission_check';
}

function isUsagePart(part) {
  return part.partType === 'usage'
    || (part.partType === 'turn_complete' && (part.data.usage || part.data.tokens));
}

function isErrorPart(part) {
  return part.partType === 'runtime_error' || part.partType === 'error';
}

function isArtifactPart(part) {
  return part.partType === 'artifact'
    || part.partType === 'tool_artifact'
    || part.data?.type === 'tool_output'
    || Boolean(part.data?.artifact?.artifactId);
}

function isDiagnosticPart(part) {
  return part.partType === 'diagnostic'
    || part.partType === 'diagnostics'
    || part.data?.type === 'diagnostic'
    || Array.isArray(part.data?.diagnostics);
}

function isRuntimePart(part) {
  return part.partType === 'runtime_thread'
    || part.partType === 'runtime_turn'
    || part.partType === 'runtime_item'
    || part.partType === 'runtime_event'
    || String(part.data?.type || '').startsWith('runtime.');
}

function collectRuntimePart(state, part) {
  const data = part.data || {};
  const row = {
    sequence: part.sequence,
    seq: part.seq,
    offset: part.offset,
    uuid: part.uuid,
    timestamp: part.timestamp,
    type: data.type || `runtime.${String(part.partType || '').replace(/^runtime_/, '')}`,
    kind: data.kind || String(part.partType || '').replace(/^runtime_/, ''),
    status: data.status || data.state || '',
    threadId: data.threadId || '',
    turnId: data.turnId || '',
    itemId: data.itemId || '',
    eventId: data.eventId || '',
    name: data.name || '',
    data: data.data || data.details || {},
  };
  state.runtime.latestSeq = Math.max(state.runtime.latestSeq, isSafeSeq(row.seq) ? row.seq : row.sequence);
  if (part.partType === 'runtime_thread' || row.kind === 'thread') {
    pushBounded(state.runtime.threads, row, state._maxItems || DEFAULT_STATE_ITEMS, state);
  } else if (part.partType === 'runtime_turn' || row.kind === 'turn') {
    pushBounded(state.runtime.turns, row, state._maxItems || DEFAULT_STATE_ITEMS, state);
  } else if (part.partType === 'runtime_item' || row.kind === 'item') {
    pushBounded(state.runtime.items, row, state._maxItems || DEFAULT_STATE_ITEMS, state);
  } else {
    pushBounded(state.runtime.events, row, state._maxItems || DEFAULT_STATE_ITEMS, state);
  }
}

function isSafeSeq(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function clampNumber(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

module.exports = {
  WorkspaceReplay,
  defaultSessionsDir,
  sessionPath,
  safeSessionId,
  findSessionPath,
  parseJsonlRange,
  workspaceStatus,
  extractText,
  isToolPart,
  isPermissionPart,
  isArtifactPart,
  isDiagnosticPart,
  isRuntimePart,
};
