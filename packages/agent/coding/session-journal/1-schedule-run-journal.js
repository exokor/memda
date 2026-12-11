// @a4-section session-journal/1-schedule-run-journal -- moved verbatim from ../session-journal.js (V lines 1230-1549) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let MAX_RECOVERY_TRANSCRIPT_BYTES, RECOVERY_HEAD_BYTES, asStrings, buildJournalEntry, canonicalRepoKey,
  createJournalWriteDispatcher, defaultBrainDbPath, defaultSessionsDir, dispatchOffThread, fs,
  handleDurableFailure, journalInputForRun, path, recoveryJournalDispatcher, redactJournalString,
  sanitizeJournalInput, scheduleJournalRetryReplay, selectJournalDispatcher, transcriptSource;
srv.$mirrors({
  MAX_RECOVERY_TRANSCRIPT_BYTES: (v) => { MAX_RECOVERY_TRANSCRIPT_BYTES = v; },
  RECOVERY_HEAD_BYTES: (v) => { RECOVERY_HEAD_BYTES = v; }, asStrings: (v) => { asStrings = v; },
  buildJournalEntry: (v) => { buildJournalEntry = v; }, canonicalRepoKey: (v) => { canonicalRepoKey = v; },
  createJournalWriteDispatcher: (v) => { createJournalWriteDispatcher = v; },
  defaultBrainDbPath: (v) => { defaultBrainDbPath = v; },
  defaultSessionsDir: (v) => { defaultSessionsDir = v; }, dispatchOffThread: (v) => { dispatchOffThread = v; },
  fs: (v) => { fs = v; }, handleDurableFailure: (v) => { handleDurableFailure = v; },
  journalInputForRun: (v) => { journalInputForRun = v; }, path: (v) => { path = v; },
  recoveryJournalDispatcher: (v) => { recoveryJournalDispatcher = v; },
  redactJournalString: (v) => { redactJournalString = v; },
  sanitizeJournalInput: (v) => { sanitizeJournalInput = v; },
  scheduleJournalRetryReplay: (v) => { scheduleJournalRetryReplay = v; },
  selectJournalDispatcher: (v) => { selectJournalDispatcher = v; },
  transcriptSource: (v) => { transcriptSource = v; },
});
// @a4-prelude-end

function startRunJournal(input = {}, options = {}) {
  const timestamp = String(input.timestamp || new Date().toISOString());
  const selection = selectJournalDispatcher(options, {
    createJournalWriteDispatcher, defaultBrainDbPath,
  });
  return Object.freeze({
    completion: dispatchOffThread(
      'entry',
      selection.dispatcher,
      () => buildJournalEntry({ ...journalInputForRun(input), timestamp }),
      options,
    ),
    defaultAwaitTerminalJournal: selection.defaultAwaitTerminalJournal,
  });
}

function scheduleRunJournal(input = {}, options = {}) {
  return startRunJournal(input, options).completion;
}

function transcriptText(record = {}) {
  if (typeof record.content === 'string') return record.content;
  const blocks = record.message?.content;
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  return blocks.map((block) => typeof block === 'string' ? block : block?.text || '').join('\n').trim();
}

function sanitizeRecoveryText(value, maxChars) {
  return redactJournalString(value, maxChars);
}

function terminalStatusFromTranscript(rows = []) {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index] || {};
    if (row.partType === 'runtime_event' && row.data?.type === 'run.stopped_early') return 'stopped_early';
    if (row.partType === 'error' || row.partType === 'runtime_error') return 'error';
  }
  let lastAssistant = -1;
  let lastToolActivity = -1;
  rows.forEach((row, index) => {
    if ((row?.type === 'assistant' || row?.role === 'assistant') && transcriptText(row)) lastAssistant = index;
    if (row?.partType === 'tool_call' || row?.partType === 'tool_result') lastToolActivity = index;
  });
  return lastAssistant > lastToolActivity ? 'done' : 'abort';
}

function reconstructJournalInputFromTranscript(records = [], overrides = {}) {
  const rows = Array.isArray(records) ? records.filter((row) => row && typeof row === 'object') : [];
  const meta = [...rows].reverse().find((row) => row.type === 'session_meta') || {};
  let markerIndex = -1;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index]?.partType === 'coding_journal_run' && rows[index]?.data?.runId) {
      markerIndex = index;
      break;
    }
  }
  const marker = markerIndex >= 0 ? rows[markerIndex] : null;
  // A stable session transcript can contain many turns. Only evidence at or
  // after the latest durable run marker belongs in the recovered terminal row.
  // Legacy transcripts without a marker retain their former whole-file behavior.
  const activeRows = markerIndex >= 0 ? rows.slice(markerIndex) : rows;
  const users = activeRows.filter((row) => row.type === 'user' || row.role === 'user');
  const request = sanitizeRecoveryText(
    overrides.request || marker?.data?.request || transcriptText(users.at(-1) || {}),
    4000,
  );
  const commands = [];
  const changedFiles = [];
  const testEvidence = [];
  for (const row of activeRows) {
    const data = row.data || {};
    if (row.partType === 'tool_call' && String(data.name || data.tool || '') === 'run_shell') {
      const command = data.input?.command || data.input?.cmd;
      const safeCommand = sanitizeRecoveryText(command, 1000);
      if (safeCommand && !commands.includes(safeCommand) && commands.length < 50) commands.push(safeCommand);
    }
    if (row.partType !== 'tool_result') continue;
    const toolName = String(data.name || data.tool || '');
    const candidate = data.input?.path || data.path || data.file || data.filePath;
    const safeCandidate = sanitizeRecoveryText(candidate, 500);
    if (/^(?:write_file|edit_file|apply_patch)$/i.test(toolName) && safeCandidate && !changedFiles.includes(safeCandidate) && changedFiles.length < 200) {
      changedFiles.push(safeCandidate);
    }
    if (toolName === 'run_shell' && testEvidence.length < 50) {
      const exitCode = Number(data.exitCode ?? data.exit_code ?? 0);
      testEvidence.push({
        command: sanitizeRecoveryText(data.input?.command || data.input?.cmd || '', 1000),
        pass: !data.error && exitCode === 0,
        detail: sanitizeRecoveryText(data.error || (exitCode === 0 ? '' : `Command exited with code ${exitCode}`), 300),
      });
    }
  }
  const timestamps = activeRows.map((row) => Date.parse(row.timestamp)).filter(Number.isFinite);
  const durationMs = timestamps.length > 1 ? Math.max(...timestamps) - Math.min(...timestamps) : 0;
  return sanitizeJournalInput({
    runId: String(overrides.runId || marker?.data?.runId || meta.sessionId || overrides.internalSessionId || overrides.sessionId || ''),
    sessionId: String(marker?.data?.sessionId || meta.chatSessionId || overrides.sessionId || meta.sessionId || ''),
    repoKey: String(overrides.repoKey || meta.cwd || overrides.cwd || ''),
    request: String(request || 'Recover interrupted coding run'),
    terminalStatus: String(overrides.terminalStatus || terminalStatusFromTranscript(activeRows)),
    changedFiles,
    commands,
    testEvidence,
    todos: [],
    commits: [],
    blockers: asStrings(overrides.blockers || ['Run ended before the terminal journal write completed']),
    nextSteps: asStrings(overrides.nextSteps),
    durationMs,
    tokenUsage: {},
    timestamp: String(overrides.timestamp || activeRows.at(-1)?.timestamp || new Date().toISOString()),
  });
}

function parseTranscriptJsonl(text) {
  const records = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { /* expected: JSON.parse of one transcript line — a torn tail line from an in-progress append is skipped; the well-formed records are returned */ }
  }
  return records;
}

function defaultRecoveryTranscriptRoots(env = process.env) {
  const configured = env.MEMDA_SESSIONS_DIR
    || env.MEMDA_SESSION_DIR;
  return [configured || defaultSessionsDir(env)];
}

function canonicalAllowedRoots(options = {}) {
  const requested = Array.isArray(options.allowedTranscriptRoots) && options.allowedTranscriptRoots.length
    ? options.allowedTranscriptRoots
    : defaultRecoveryTranscriptRoots(options.env);
  const roots = [];
  for (const root of requested) {
    if (!root) continue;
    let canonical;
    try { canonical = fs.realpathSync(path.resolve(String(root))); }
    catch { canonical = path.resolve(String(root)); }
    if (!roots.includes(canonical)) roots.push(canonical);
  }
  return roots;
}

function isWithinRoot(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function journalTranscriptError(code, message, cause = null) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function openRecoveryTranscript(transcriptPath, options = {}) {
  const resolvedPath = path.resolve(String(transcriptPath || ''));
  const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(resolvedPath, flags);
  } catch (error) {
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') throw journalTranscriptError('MEMDA_JOURNAL_TRANSCRIPT_UNSAFE', 'Coding journal transcript must not be a symbolic link', error);
    // A log the archiver moved aside is not readable through this verified plain open; say so, never ENOENT.
    if (error?.code === 'ENOENT' && transcriptSource.statTranscriptSync(resolvedPath).exists) throw journalTranscriptError('MEMDA_JOURNAL_TRANSCRIPT_ARCHIVED', 'Coding journal transcript is archived; restore it before recovery', error);
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw journalTranscriptError('MEMDA_JOURNAL_TRANSCRIPT_NOT_REGULAR', 'Coding journal transcript must be a regular file');
    }
    let canonicalPath;
    try { canonicalPath = fs.realpathSync(resolvedPath); } catch (error) {
      throw journalTranscriptError('MEMDA_JOURNAL_TRANSCRIPT_UNSAFE', 'Coding journal transcript canonical path is unavailable', error);
    }
    const pathStat = fs.statSync(canonicalPath);
    if (pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) {
      throw journalTranscriptError('MEMDA_JOURNAL_TRANSCRIPT_UNSAFE', 'Coding journal transcript changed while it was being opened');
    }
    const roots = canonicalAllowedRoots(options);
    if (!roots.some((root) => isWithinRoot(canonicalPath, root))) {
      throw journalTranscriptError(
        'MEMDA_JOURNAL_TRANSCRIPT_OUTSIDE_ROOT',
        'Coding journal transcript is outside the permitted transcript roots',
      );
    }
    return { fd, stat, canonicalPath };
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* expected: closeSync of the transcript fd on the validation-failure path — EBADF if already closed; the validation error is rethrown below */ }
    throw error;
  }
}

function readRecoveryTranscriptRecords(transcriptPath, options = {}) {
  const opened = options.openedTranscript || openRecoveryTranscript(transcriptPath, options);
  const ownsDescriptor = !options.openedTranscript;
  const { fd, stat } = opened;
  try {
    if (stat.size <= MAX_RECOVERY_TRANSCRIPT_BYTES) {
      const buffer = Buffer.allocUnsafe(stat.size);
      const bytesRead = stat.size ? fs.readSync(fd, buffer, 0, stat.size, 0) : 0;
      return {
        records: parseTranscriptJsonl(buffer.subarray(0, bytesRead).toString('utf8')),
        bytesRead,
        truncated: false,
      };
    }
    const headBytes = Math.min(RECOVERY_HEAD_BYTES, stat.size);
    const tailBytes = MAX_RECOVERY_TRANSCRIPT_BYTES - headBytes;
    const head = Buffer.allocUnsafe(headBytes);
    const tail = Buffer.allocUnsafe(tailBytes);
    const headRead = fs.readSync(fd, head, 0, headBytes, 0);
    const tailRead = fs.readSync(fd, tail, 0, tailBytes, stat.size - tailBytes);
    let headText = head.subarray(0, headRead).toString('utf8');
    let tailText = tail.subarray(0, tailRead).toString('utf8');
    const headEnd = headText.lastIndexOf('\n');
    if (headEnd >= 0) headText = headText.slice(0, headEnd + 1);
    const tailStart = tailText.indexOf('\n');
    if (tailStart >= 0) tailText = tailText.slice(tailStart + 1);
    return {
      records: parseTranscriptJsonl(`${headText}${tailText}`),
      bytesRead: headRead + tailRead,
      truncated: true,
    };
  } finally {
    if (ownsDescriptor) fs.closeSync(fd);
  }
}

async function recoverTerminalJournalFromTranscript({ transcriptPath, sessionId = '', cwd = '', runId = '' } = {}, options = {}) {
  if (!transcriptPath) return { recovered: false, reason: 'missing_transcript' };
  const { records, truncated } = readRecoveryTranscriptRecords(transcriptPath, options);
  if (!records.length) return { recovered: false, reason: 'empty_transcript' };
  const input = reconstructJournalInputFromTranscript(records, {
    sessionId,
    cwd,
    repoKey: cwd,
    runId,
  });
  if (!input.runId || !input.sessionId) return { recovered: false, reason: 'missing_identity' };

  const dispatcher = recoveryJournalDispatcher(options);
  const entry = buildJournalEntry(input);
  const durableStartedAt = Date.now();
  let result;
  try {
    result = await dispatcher.dispatchEntry(entry);
  } catch (error) {
    await handleDurableFailure('entry', entry, error, options, durableStartedAt);
    throw error;
  }
  const journalReplay = scheduleJournalRetryReplay({ ...options, dispatcher });
  return {
    recovered: true,
    inserted: Boolean(result),
    sourceId: entry.source_id,
    transcriptTruncated: truncated,
    journalReplay,
    result: result || null,
  };
}

// Before this change, coding-journal rows were
// keyed by whatever the caller happened to pass — usually a worktree's own
// cwd/gitRoot, not the canonical --git-common-dir repo root. Now that new
// writes canonicalize, those pre-existing rows would be orphaned by any
// reader that does an exact `source_channel === repoKey` match (e.g.
// coding/project-memory.js's normalizeRows) — a linked-worktree turn would
// resolve a canonical key that no longer matches the row's literal old path.
//
// MIGRATION over alias: an alias would require the read side (out of this
// change's file scope) to re-resolve every row through repo-identity.js on every
// query. Instead this rewrites `source_channel` (and the mirrored
// `metadata.repoKey`) on the existing rows in place, once, so every reader —
// including ones this change does not touch — sees the canonical key with no
// further changes required.
//
// Best-effort and non-destructive: canonicalRepoKey() never throws, and for
// a row whose worktree no longer exists on disk it falls back to returning
// the input unchanged (coding/repo-identity.js's catch chain) — such rows
// are left exactly as they were (reported via `skipped`), never corrupted.
// Never call this against the live brain from a test; pass an isolated
// brain/db (see tests-integration/repo-key-identity.test.js).
function migrateJournalRepoKeys(brain, { dryRun = false, limit = 5000 } = {}) {
  const summary = { scanned: 0, updated: 0, skipped: 0, errors: 0 };
  if (!brain || typeof brain.getDb !== 'function') return summary;
  const db = brain.getDb();
  if (!db || typeof db.prepare !== 'function') return summary;
  const rows = db.prepare(
    `SELECT id, source_channel, metadata FROM memories
     WHERE source = 'memda-coding' AND source_channel IS NOT NULL AND source_channel != ''
     LIMIT ?`,
  ).all(Math.max(1, Math.min(50000, Number(limit) || 5000)));
  summary.scanned = rows.length;
  const update = dryRun ? null : db.prepare('UPDATE memories SET source_channel = ?, metadata = ? WHERE id = ?');
  for (const row of rows) {
    try {
      const canonical = canonicalRepoKey(row.source_channel);
      if (!canonical || canonical === row.source_channel) {
        summary.skipped += 1;
        continue;
      }
      if (dryRun) {
        summary.updated += 1;
        continue;
      }
      let metadata;
      try { metadata = JSON.parse(row.metadata || '{}'); } catch { metadata = {}; }
      if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) metadata.repoKey = canonical;
      update.run(canonical, JSON.stringify(metadata || {}), row.id);
      summary.updated += 1;
    } catch {
      summary.errors += 1;
    }
  }
  return summary;
}
// @a4-epilogue-begin
srv.$provide({
  get startRunJournal() { return startRunJournal; }, get scheduleRunJournal() { return scheduleRunJournal; },
  get reconstructJournalInputFromTranscript() { return reconstructJournalInputFromTranscript; },
  get parseTranscriptJsonl() { return parseTranscriptJsonl; },
  get openRecoveryTranscript() { return openRecoveryTranscript; },
  get readRecoveryTranscriptRecords() { return readRecoveryTranscriptRecords; },
  get recoverTerminalJournalFromTranscript() { return recoverTerminalJournalFromTranscript; },
  get migrateJournalRepoKeys() { return migrateJournalRepoKeys; },
}, 'ffffffff');
}; // @a4-epilogue-end
