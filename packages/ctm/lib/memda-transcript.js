'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { fileIdentity } = require('./transcript-cursor');
const transcriptSource = require('./transcript-source');
const { defaultSessionsDir } = require('@memda/shared/memda-sessions-dir');
const sessionId = require('@memda/shared/session-id.js');

const VERSION = 'memda-jsonl-v1';
const MEMDA_PROJECT_ENTRY = '__memda__';

function sessionPath(rootDir, sessionId) {
  return path.join(rootDir, `${sessionId}.jsonl`);
}

/**
 * The PROJECT directories directly under a transcript root: `<root>/<projectSlug(cwd)>`, exactly
 * the one nesting level the agent writes (`packages/agent/session-files.js:108-119 resolveSessionFile`) and
 * reports (`projectSlug = basename(dirname(filePath))`, `:302-314`). ONE `readdirSync` per root per
 * resolver call -- never recursive, never per candidate -- and sorted so two calls agree.
 *
 * BOUNDED BY CONSTRUCTION: the cost is one directory entry list, not a walk of the tree, and it is
 * paid once per root per call (`resolveMemdaTranscriptSource`/`resolveSessionTranscriptId` memoize
 * it per call). A root that does not exist (or is not readable) yields no directories, which is the
 * old flat-only behaviour.
 */
/** The project directory NAMES of a readdir result: directories only, sorted so two calls agree. */
function _projectDirNames(entries) {
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

function transcriptProjectDirsSync(rootDir) {
  let entries;
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return []; }
  return _projectDirNames(entries);
}

/** Does a token exist as a plain file or a `.jsonl.bak` twin in `dir`? One stat per spelling. */
function _transcriptTokenExists(dir, candidateId) {
  const filePath = sessionPath(dir, candidateId);
  if (transcriptSource.statTranscriptSync(filePath).exists) return true;
  return transcriptSource.statTranscriptSync(`${filePath}.bak`).exists;
}

/**
 * Does a transcript FILE exist for `candidateId` under `rootDir`? Both spellings on disk
 * (`.jsonl` and `.jsonl.bak`) count, at the root AND one project level down (the agent's own
 * layout). One stat per spelling per directory -- never a recursive walk; the caller supplies the
 * project directories it already listed (`projectDirs`) so a multi-candidate resolution pays the
 * directory read ONCE, not once per candidate.
 */
function sessionTranscriptFileExists(rootDir, candidateId, { projectDirs } = {}) {
  if (!rootDir || !candidateId) return false;
  if (_transcriptTokenExists(rootDir, candidateId)) return true;
  const dirs = Array.isArray(projectDirs) ? projectDirs : transcriptProjectDirsSync(rootDir);
  return dirs.some((dir) => _transcriptTokenExists(path.join(rootDir, dir), candidateId));
}

/**
 * The transcript FILE a transcript id NAMES under `rootDir`, nested-aware: the flat
 * `<rootDir>/<candidateId>.jsonl` when it is on disk (the common case -- ONE stat and no directory
 * read), else the single nested match `<rootDir>/<projectSlug>/<candidateId>.jsonl` (the agent's own
 * layout, packages/agent/session-files.js:108-119), else ''. The id -> file step of every reader that already
 * resolved an id with `resolveSessionTranscriptId` (`session-integrity.js`'s
 * `resolveMemdaLiveTranscriptPath`, `server/parts/31-resolve-memda.js`'s `_memdaTranscriptPathForSession`
 * fallbacks) -- a flat `sessionPath()` join there MISSED a nested transcript and read as "no file".
 *
 * BOUNDED: the nested probe lists `rootDir`'s project directories ONCE per call, never recursively and
 * never per candidate (`transcriptProjectDirsSync`), and only when the flat path misses. A caller
 * probing several ids in one root may pass the listing it already read (`projectDirs`), the same
 * contract `sessionTranscriptFileExists` follows.
 *
 * PRECEDENCE: the flat file wins. This answers "which file does this id name", not "which copy is
 * authoritative" -- the content-aware choice between two copies stays `resolveMemdaTranscriptSource`'s
 * (most user rows first, and the nested copy on an exact tie).
 */
function findSessionFile(rootDir, candidateId, { projectDirs } = {}) {
  if (!rootDir || !candidateId) return '';
  for (const candidate of sessionFileCandidates(rootDir, candidateId, _projectDirsLister(rootDir, projectDirs))) {
    if (transcriptSource.statTranscriptSync(candidate).exists) return candidate;
  }
  return '';
}

/**
 * The candidate FILE paths `candidateId` NAMES under `rootDir`, in PRECEDENCE ORDER: the flat
 * `<rootDir>/<candidateId>.jsonl` first, then one nested `<rootDir>/<projectSlug>/<candidateId>.jsonl`
 * per project directory. THE ordering `findSessionFile` and `findSessionFileAsync` both walk -- only the
 * existence probe differs -- so the two cannot drift. `listDirs` is called LAZILY (generator body, after
 * the first `yield`), so a caller that hits the flat file never pays the directory listing.
 */
function *sessionFileCandidates(rootDir, candidateId, listDirs) {
  yield sessionPath(rootDir, candidateId);
  for (const dir of listDirs()) yield sessionPath(path.join(rootDir, dir), candidateId);
}

/** The project directories of `rootDir`: the caller's listing when it already read one, else one readdir. */
function _projectDirsLister(rootDir, projectDirs) {
  return () => (Array.isArray(projectDirs) ? projectDirs : transcriptProjectDirsSync(rootDir));
}

/**
 * ASYNC twin of `findSessionFile` -- the same candidate list (`sessionFileCandidates`), the same
 * precedence, every probe awaited (`statTranscript`). For the callers this repo's main-thread-lint keeps
 * async-only and that may not add a synchronous fs call of their own (`lib/memda-import-source-authority.js`).
 * The nested listing is the one above (`transcriptProjectDirsSync`): a single bounded readdir, and only
 * after the flat candidate missed -- the property the sync finder has always had.
 */
async function findSessionFileAsync(rootDir, candidateId, { projectDirs } = {}) {
  if (!rootDir || !candidateId) return '';
  for (const candidate of sessionFileCandidates(rootDir, candidateId, _projectDirsLister(rootDir, projectDirs))) {
    if ((await transcriptSource.statTranscript(candidate)).exists) return candidate;
  }
  return '';
}

/**
 * The transcript file-name id to USE for a session: the id as stored (`chatSessionId`, carried or
 * fresh, returned verbatim) or -- when only the CTM id is known -- the carried LEGACY id if its
 * transcript file already exists, else the freshly minted CURRENT id. A carried session therefore
 * keeps its identity and the export never opens (or creates) a SECOND transcript file for it
 * (packages/shared/session-id.js: resolveSessionAgentId; today, in tools, the pair is the identity and this
 * is exactly the old `memda-<id>` mint).
 *
 * `rowExists(candidateId)` (optional) lets a caller that already holds a synchronous row lookup add
 * the `agent_sessions`/`ctm_sessions` row to the existence test, so a carried id with no file yet
 * still resolves.
 */
function resolveSessionTranscriptId(ctmSessionId, chatSessionId, { roots, rowExists, helpers } = {}) {
  const chat = String(chatSessionId || '').trim();
  if (chat) return chat;
  const ctm = String(ctmSessionId || '').trim();
  if (!ctm) return '';
  const probeRoots = (Array.isArray(roots) && roots.length ? roots : [defaultSessionsDir()])
    .map((root) => (root ? path.resolve(root) : ''))
    .filter(Boolean);
  // The project directories of each root, read ONCE per call (the candidate probe below asks for
  // several spellings; a per-candidate listing would multiply the directory read by the spelling
  // count). Empty for a root with nothing nested, i.e. exactly the old flat-only probe.
  const projectDirsByRoot = new Map();
  const projectDirsFor = (root) => {
    if (!projectDirsByRoot.has(root)) projectDirsByRoot.set(root, transcriptProjectDirsSync(root));
    return projectDirsByRoot.get(root);
  };
  const sessionIdApi = helpers || sessionId;
  return sessionIdApi.resolveSessionAgentId(ctm, {
    exists: (candidateId) => {
      if (probeRoots.some((root) => sessionTranscriptFileExists(root, candidateId, { projectDirs: projectDirsFor(root) }))) return true;
      return typeof rowExists === 'function' ? rowExists(candidateId) === true : false;
    },
  });
}

function ensureDirForFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function newUuid() {
  return crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function textBlocks(text) {
  return [{ type: 'text', text: String(text || '') }];
}

function attachmentMetadata(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  return attachments
    .filter((attachment) => attachment && typeof attachment === 'object')
    .map((attachment, index) => {
      const out = {
        type: attachment.type || 'image',
        label: attachment.label || `[Image #${index + 1}]`,
      };
      const copy = [
        'name',
        'filename',
        'mediaType',
        'mimeType',
        'url',
        'path',
        'file_path',
        'id',
        'imageWidth',
        'imageHeight',
        'originalWidth',
        'originalHeight',
        'resizedForProvider',
        'byteSize',
      ];
      for (const key of copy) {
        if (attachment[key] !== undefined && attachment[key] !== null && attachment[key] !== '') {
          out[key] = attachment[key];
        }
      }
      return out;
    });
}

// Per-file serialized async appender. Replaces the previous
// existsSync + statSync + appendFileSync sequence that ran synchronously on the main
// thread for every stream part (server.js's _appendMemdaPart, ~41666, called per
// memda-progress event). Contract: appendRecord/appendPart/appendUserMessage/
// appendAssistantMessage all keep returning a plain object SYNCHRONOUSLY (never a
// Promise) -- server.js consumes appendResult.offset/bytes/uuid/filePath in the
// SAME tick (e.g. _recordMemdaTranscriptAppend's broadcastToAll payload,
// session._memdaLastTranscriptUuid). That contract is preserved by reserving the
// byte range from `cachedSize` at enqueue time, before the write itself is
// scheduled onto a per-file FIFO promise chain.
//
// cachedSize is seeded with exactly ONE fs.statSync per file, the first time this
// process touches that path -- not per record (that one-time stat is what replaces
// the old PER-RECORD statSync). A resumed session's transcript can already be
// non-empty when this process starts, so a real stat is required at least once;
// every append after that updates cachedSize arithmetically
// (+= Buffer.byteLength(line)), never re-statting. This seed stays synchronous
// (rather than the async stat) because the very first
// caller needs a correct offset back in the same tick to preserve the external
// contract above -- an async seed would either block that caller anyway (defeating
// the point) or force every caller to await a Promise, which is the breaking API
// change this WP is explicitly told to avoid.
const _appendState = new Map(); // filePath -> { queue: Promise, cachedSize: number, lastErrorLoggedAt: number }

// A Memda log the archiver moved aside (`<id>.jsonl.zst` beside it, or a
// manifest row with the original trashed) must come back as the SAME bytes before anything appends to it; a bare
// append would create a fresh file at offset 0 next to the archive and fork the history. `restore` is the primary
// instance's restore (server.js sets it); without one an archived log refuses with code `restore_first`.
let _restoreHook = null;
function setRestoreHook(fn) {
  _restoreHook = typeof fn === 'function' ? fn : null;
}

function _restoreError(code, filePath, state, extra = {}) {
  return Object.assign(new Error(`Memda transcript ${filePath} is ${state}; restore it before writing to it`), { code, filePath, state, ...extra });
}

// Sync guard for the sync writers (createSession, the sync append): never write through a non-plain log.
function assertLogNotArchivedSync(filePath) {
  const st = transcriptSource.statTranscriptSync(filePath);
  if (st.exists && st.state !== 'plain') throw _restoreError('restore_first', filePath, st.state);
  return st;
}

// Logical size of a log that exists only as an archive (0 otherwise): seeds the append offset without a restore.
function _archivedLogicalSize(filePath) {
  const st = transcriptSource.statTranscriptSync(filePath);
  return st.exists && st.state !== 'plain' ? st.size : 0;
}

// ------------------------------------------------------------------------------------------------
// A `.jsonl.bak` twin with content is a session's history, not a file to write a fresh stub beside.
//
// WHY THE SPELLING LIST. The id whose transcript is on disk and the id CTM opens the session under need
// not be the same string: the migrator never rewrites a carried session id (`packages/shared/session-id.js`), so a
// hub home holds `<bare uuid>.jsonl.bak` while the boot opens `<carried prefix><uuid>.jsonl`. A restore
// that probed only the exact name therefore MISSED the twin and (`createSession`) wrote a one-line
// `session_meta` stub beside it. The candidates below are the resolver's own spelling list
// (`sessionIdCandidates`) -- never a second one invented here -- so what a boot probes and what the
// resolver accepts can no longer disagree.
//
// NEVER REPAIR. A plain log that exists with content is left exactly as it is, however much shorter than
// its twin it is (a plain-shorter-than-bak pair is data about the past, not something to fix silently).
// The twin is copied, never moved, so the operation stays reversible (the same posture as
// `restoreClaudeLiveTranscriptFromBak`, resume-preflight.js).

const TRANSCRIPT_BAK_SUFFIX = '.jsonl.bak';

/** The `.jsonl.bak` twins of `filePath`: one candidate per spelling the session-id resolver accepts. */
function sessionTranscriptBakCandidates(filePath, { helpers = sessionId } = {}) {
  const dir = path.dirname(String(filePath || ''));
  const base = path.basename(String(filePath || '')).replace(/\.jsonl$/, '');
  if (!base) return [];
  return helpers.sessionIdCandidates(base).map((spelling) => path.join(dir, `${spelling}${TRANSCRIPT_BAK_SUFFIX}`));
}

/** The existing twins that hold content (a plain file with size > 0), in resolver order. A stat only. */
function contentBakTwinsForSession(filePath, { helpers = sessionId } = {}) {
  const twins = [];
  for (const candidatePath of sessionTranscriptBakCandidates(filePath, { helpers })) {
    const st = transcriptSource.statTranscriptSync(candidatePath);
    if (st.exists && st.state === 'plain' && st.size > 0) twins.push({ path: candidatePath, bytes: st.size });
  }
  return twins;
}

function _bakTwinError(code, filePath, extra = {}) {
  const what = code === 'memda_transcript_bak_ambiguous'
    ? 'more than one `.jsonl.bak` twin with content'
    : 'only a `.jsonl.bak` twin with content';
  return Object.assign(
    new Error(`Memda transcript ${filePath} has ${what}; refusing to create a fresh transcript beside it`),
    { code, filePath, ...extra },
  );
}

// REPORT (counts only, never bytes): the operator has to be able to see WHY a session did not open.
function reportBakTwinRefusal(filePath, twins) {
  console.error(`[memda-transcript] refusing to create ${filePath}: ${twins} .jsonl.bak twin(s) with content and no plain transcript; `
    + 'restore it (or remove the twin) before this session is opened');
}

// The COPY itself lives in lib/transcript-source.js (`copyBakTwinToSession`) -- that module owns every
// transcript file operation, and its `copyBakToMissingLive` cannot express an explicit destination (the
// twin's own name is not the name this session will use when the spellings differ).

/**
 * Restore this session's transcript from its `.jsonl.bak` twin when the twin holds content and the plain
 * log is absent: a COPY (the twin is kept, so the operation is reversible). Resolves { restored, twins, from?, reason? }.
 *
 * Refuses -- `memda_transcript_bak_ambiguous` for more than one content twin, `memda_transcript_bak_restore_failed`
 * when the copy cannot be made -- so no caller ever writes a fresh transcript beside a twin that carries
 * the session's history. A twin whose state is not plain (an archived member) is not a twin here: the
 * archive ladder owns that file.
 */
async function restoreBakTwinForSession(filePath, { helpers = sessionId, report = reportBakTwinRefusal } = {}) {
  const twins = contentBakTwinsForSession(filePath, { helpers });
  if (twins.length === 0) return { restored: false, twins: 0, reason: 'no_twin' };
  if (twins.length > 1) {
    report(filePath, twins.length);
    throw _bakTwinError('memda_transcript_bak_ambiguous', filePath, { twins: twins.length });
  }
  let result;
  try {
    result = await transcriptSource.copyBakTwinToSession(filePath, twins[0].path);
  } catch (error) {
    report(filePath, twins.length);
    throw _bakTwinError('memda_transcript_bak_restore_failed', filePath, { twins: twins.length, cause: error });
  }
  if (!result.copied) {
    // 'live_exists': the plain log appeared between the probe and the copy -- nothing to restore here, and
    // the sync guard below still refuses to write through it. 'manifest_owned': the archive ladder owns the
    // plain path, so this writer must not create one either.
    if (result.reason === 'live_exists') return { restored: false, twins: 1, reason: 'plain_exists' };
    report(filePath, twins.length);
    throw _bakTwinError('memda_transcript_bak_restore_failed', filePath, { twins: twins.length, reason: result.reason });
  }
  _internal.clearAppendState(filePath);
  return { restored: true, twins: 1, from: twins[0].path };
}

/**
 * The SYNC writer's half of the twin rule (`createSession` is synchronous by contract, so it cannot
 * await the copy above): when a content twin exists and the plain log has none, it REFUSES instead of
 * writing a fresh transcript beside it. The boot opener restores first (`ensureMemdaTranscriptPlain`
 * with `bakTwin`), so this is the backstop for every other caller. `plain` is the stat view
 * `assertLogNotArchivedSync` already took -- a plain log WITH content is never touched.
 */
function assertNoUnrestoredBakTwin(filePath, plain) {
  if (plain && plain.exists && plain.size > 0) return;
  const twins = contentBakTwinsForSession(filePath);
  if (twins.length === 0) return;
  reportBakTwinRefusal(filePath, twins.length);
  throw _bakTwinError(twins.length > 1 ? 'memda_transcript_bak_ambiguous' : 'memda_transcript_bak_unrestored', filePath, { twins: twins.length });
}

/**
 * Brings an archived / trashed / surviving Memda log back as a plain file before it is opened or appended to.
 * A plain or absent log passes untouched. If the state is non-plain and the restore fails the call rejects, so the
 * caller creates nothing. Resolves { restored, state }.
 *
 * `bakTwin` (the boot opener only): an ABSENT log whose only surviving bytes sit in a `<id>.jsonl.bak` twin is
 * brought back the same way -- from the twin, under any spelling the session-id resolver accepts for this session --
 * BEFORE anything reads the log's meta or the fresh-file writer runs. Nothing is written when a plain log is already
 * there (a plain shorter than its twin is reported, never repaired). It is off by default because the append path
 * (`_appendPlain`, once per stream part) must not probe for twins on every write.
 */
async function ensureMemdaTranscriptPlain(filePath, { restore = _restoreHook, bakTwin = false } = {}) {
  const before = await transcriptSource.statTranscript(filePath);
  if (bakTwin && !before.exists) {
    const twin = await restoreBakTwinForSession(filePath);
    if (twin.restored) return { restored: true, state: 'plain', from: 'bak' };
  }
  if (!before.exists || before.state === 'plain') return { restored: false, state: before.state };
  if (typeof restore !== 'function') throw _restoreError('restore_first', filePath, before.state);
  let result;
  try {
    result = await restore({ sourcePath: filePath, provider: 'memda' });
  } catch (error) {
    throw _restoreError('memda_transcript_restore_failed', filePath, before.state, { cause: error });
  }
  const after = await transcriptSource.statTranscript(filePath);
  if (after.state !== 'plain') {
    throw _restoreError('memda_transcript_restore_failed', filePath, after.exists ? after.state : 'missing', { failed: (result && result.failed) || [] });
  }
  return { restored: true, state: 'plain' };
}

async function _appendPlain(filePath, line) {
  await ensureMemdaTranscriptPlain(filePath);
  return fs.promises.appendFile(filePath, line, 'utf8');
}

function _getAppendState(filePath) {
  let state = _appendState.get(filePath);
  if (state) return state;
  ensureDirForFile(filePath);
  let size = _archivedLogicalSize(filePath);
  try {
    // One-time per-file seed only -- see the block comment above _appendState.
    size = fs.statSync(filePath).size;
  } catch { /* expected: file doesn't exist yet -- a fresh file starts at offset 0 */ }
  state = { queue: Promise.resolve(), cachedSize: size, lastErrorLoggedAt: 0 };
  _appendState.set(filePath, state);
  return state;
}

function _reportAppendError(filePath, error) {
  const now = Date.now();
  const state = _appendState.get(filePath);
  // Cap at once per file per minute so a persistently failing mount doesn't flood
  // the log for every stream part.
  if (state && now - state.lastErrorLoggedAt < 60000) return;
  if (state) state.lastErrorLoggedAt = now;
  console.error(`[memda-transcript] append failed for ${filePath}:`, error && error.message);
}

function _appendRecordAsync(filePath, record) {
  const state = _getAppendState(filePath);
  const line = JSON.stringify(record) + '\n';
  const bytes = Buffer.byteLength(line);
  const offset = state.cachedSize;
  state.cachedSize += bytes;
  state.queue = state.queue
    .then(() => _appendPlain(filePath, line))
    .catch((error) => {
      // Disposition: REPORT. The .catch keeps `state.queue` resolved so subsequent
      // appends still run. cachedSize advanced at enqueue time assuming this write
      // would land; since it did NOT, reseed from disk so FUTURE enqueues report
      // offsets that match reality again (offsets already handed out for records
      // enqueued between this failure and now are unavoidably drifted — bounded to
      // in-flight records at failure time). The statSync here is a rare failure
      // path, not per-append.
      _reportAppendError(filePath, error);
      try { state.cachedSize = fs.statSync(filePath).size; } catch { /* expected: file may be gone entirely; keep the arithmetic size as best effort */ }
    });
  return {
    filePath,
    offset,
    bytes,
    record,
    uuid: record.uuid || '',
  };
}

function _appendRecordSync(filePath, record) {
  ensureDirForFile(filePath);
  assertLogNotArchivedSync(filePath);
  const offset = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
  const line = JSON.stringify(record) + '\n';
  fs.appendFileSync(filePath, line, 'utf8');
  return {
    filePath,
    offset,
    bytes: Buffer.byteLength(line),
    record,
    uuid: record.uuid || '',
  };
}

function appendRecord(filePath, record) {
  if (process.env.CTM_TRANSCRIPT_ASYNC_APPEND === '0') return _appendRecordSync(filePath, record);
  return _appendRecordAsync(filePath, record);
}

// Awaited from the server shutdown path (server.js's shutdown()) so an append
// enqueued just before process exit isn't lost.
function flushAll() {
  return Promise.all([..._appendState.values()].map((state) => state.queue.catch(() => {
    /* expected: a per-file failure is already reported by _reportAppendError above;
       flushAll only needs to know every queue has settled, not that every write
       succeeded. */
  })));
}

const _internal = {
  clearAppendState(filePath) {
    if (filePath) _appendState.delete(filePath);
    else _appendState.clear();
  },
  getCachedSize(filePath) {
    return _appendState.get(filePath)?.cachedSize ?? null;
  },
};

function createSession(filePath, opts = {}) {
  ensureDirForFile(filePath);
  const plain = assertLogNotArchivedSync(filePath); // An archived log is restored by the opener first; never recreate it empty
  assertNoUnrestoredBakTwin(filePath, plain); // -1: never write a fresh transcript beside a `.jsonl.bak` twin that has content
  if (opts.reset !== false || !fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, '', 'utf8');
    // The file was just truncated to 0 on disk -- drop any stale cachedSize this
    // process was tracking for the same path (a reused session id/file across a
    // reset), or the next appendRecord's offset would be wrong.
    _internal.clearAppendState(filePath);
  }
  if (opts.reset === false && fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
    return null;
  }

  const record = {
    type: 'session_meta',
    provider: 'memda',
    version: VERSION,
    sessionId: opts.sessionId || '',
    chatSessionId: opts.chatSessionId || '',
    cwd: opts.cwd || '',
    label: opts.label || '',
    modelId: opts.modelId || '',
    modelProvider: opts.modelProvider || '',
    agentMode: opts.agentMode || '',
    agentKind: opts.agentKind || '',
    taskType: opts.taskType || '',
    gitBranch: opts.gitBranch || '',
    hostname: os.hostname(),
    uuid: newUuid(),
    timestamp: opts.timestamp || nowIso(),
  };
  return appendRecord(filePath, record);
}

function baseMessage(opts, type, role) {
  return {
    type,
    provider: 'memda',
    version: VERSION,
    sessionId: opts.sessionId || '',
    chatSessionId: opts.chatSessionId || '',
    uuid: opts.uuid || newUuid(),
    parentUuid: opts.parentUuid || null,
    cwd: opts.cwd || '',
    timestamp: opts.timestamp || nowIso(),
    message: {
      role,
      content: textBlocks(opts.text),
    },
  };
}

function appendUserMessage(filePath, opts = {}) {
  const record = baseMessage(opts, 'user', 'user');
  if (opts.modelId) record.modelId = opts.modelId;
  if (opts.modelProvider) record.modelProvider = opts.modelProvider;
  if (opts.branchEdit === true) record.branchEdit = true;
  if (opts.forkedFromMessageId) record.forkedFromMessageId = String(opts.forkedFromMessageId);
  if (opts.branchId) record.branchId = String(opts.branchId);
  const attachments = attachmentMetadata(opts.attachments);
  if (attachments.length) record.attachments = attachments;
  return appendRecord(filePath, record);
}

function appendAssistantMessage(filePath, opts = {}) {
  const record = baseMessage(opts, 'assistant', 'assistant');
  record.message.model = opts.model || opts.modelId || '';
  record.modelId = opts.model || opts.modelId || '';
  record.modelProvider = opts.modelProvider || opts.provider || '';
  record.latencyMs = Number.isFinite(opts.latencyMs) ? opts.latencyMs : null;
  record.tokens = opts.tokens || {};
  record.cost = Number.isFinite(opts.cost) ? opts.cost : null;
  if (Array.isArray(opts.toolCalls)) {
    record.toolCalls = JSON.parse(JSON.stringify(opts.toolCalls));
  }
  return appendRecord(filePath, record);
}

function seedConversation(filePath, opts = {}) {
  const records = [];
  let parentUuid = opts.parentUuid || null;
  for (const message of Array.isArray(opts.messages) ? opts.messages : []) {
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
    const common = {
      sessionId: opts.sessionId || '',
      chatSessionId: opts.chatSessionId || '',
      uuid: message.uuid || undefined,
      parentUuid,
      cwd: opts.cwd || '',
      timestamp: message.timestamp || undefined,
      text: typeof message.content === 'string' ? message.content : String(message.text || ''),
    };
    const record = message.role === 'user'
      ? appendUserMessage(filePath, {
        ...common,
        attachments: message.attachments || [],
        modelId: message.model_id || message.model || '',
        modelProvider: message.model_provider || '',
      })
      : appendAssistantMessage(filePath, {
        ...common,
        model: message.model_id || message.model || '',
        modelProvider: message.model_provider || '',
        latencyMs: Number(message.latency_ms ?? message.latencyMs),
        tokens: message.tokens || {},
        cost: Number(message.cost),
        toolCalls: message.toolCalls || [],
      });
    records.push(record);
    parentUuid = record.uuid;
  }
  return { records, lastUuid: parentUuid };
}

function appendPart(filePath, opts = {}) {
  const record = {
    type: 'memda_part',
    provider: 'memda',
    version: VERSION,
    sessionId: opts.sessionId || '',
    chatSessionId: opts.chatSessionId || '',
    uuid: opts.uuid || newUuid(),
    parentUuid: opts.parentUuid || null,
    cwd: opts.cwd || '',
    timestamp: opts.timestamp || nowIso(),
    partType: opts.partType || 'event',
    data: opts.data && typeof opts.data === 'object' ? opts.data : {},
  };
  return appendRecord(filePath, record);
}

function extractText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && block.text)
      .map((block) => block.text)
      .join('\n');
  }
  if (typeof content.text === 'string') return content.text;
  return '';
}

// Bounded read windows. Both readers previously did readFileSync of the WHOLE
// transcript (called from the restore path, on main, for every memda session) — a multi-MB
// transcript stalls the loop on cold pages. session_meta is the FIRST line (createSession writes
// it before anything else), so a prefix window always finds it; the last uuid lives in the tail.
// Full-read fallback is only allowed for small files (< FULL_READ_FALLBACK_MAX) when the bounded
// window yields nothing (e.g. a pathological single giant line), else return the empty result.
const META_PREFIX_BYTES = 64 * 1024;
const LAST_UUID_TAIL_BYTES = 256 * 1024;
const FULL_READ_FALLBACK_MAX = 1024 * 1024;

function _readWindow(filePath, start, len) {
  return transcriptSource.readTranscriptRangeSync(filePath, start, start + len).toString('utf8');
}

function _lastEventInfoFromText(raw) {
  const lines = raw.trim().split('\n').filter(Boolean);
  let lastRecord = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const row = JSON.parse(lines[i]);
      if (!row || (!row.uuid && !row.timestamp)) continue;
      const timestamp = String(row.timestamp || '');
      const parsed = Date.parse(timestamp);
      const timestampMs = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      if (!lastRecord) lastRecord = {
        uuid: String(row.uuid || ''),
        timestamp,
        timestampMs,
        activityTimestampMs: 0,
      };
      // session_meta is a lifecycle header. A cold restore can create it at
      // processing time, which must never become user-facing activity time.
      if (row.type !== 'session_meta' && timestampMs > 0) {
        lastRecord.activityTimestampMs = timestampMs;
        return lastRecord;
      }
    } catch { /* skip malformed tail rows */ }
  }
  return lastRecord || {
    uuid: '', timestamp: '', timestampMs: 0, activityTimestampMs: 0,
  };
}

function readLastEventInfo(filePath) {
  const st = transcriptSource.statTranscriptSync(filePath);
  if (!st.exists || st.size <= 0) {
    return { uuid: '', timestamp: '', timestampMs: 0, activityTimestampMs: 0 };
  }
  try {
    const start = Math.max(0, st.size - LAST_UUID_TAIL_BYTES);
    let raw = _readWindow(filePath, start, st.size - start);
    if (start > 0) {
      // Drop the (possibly torn) first line so every parsed line is complete.
      const nl = raw.indexOf('\n');
      raw = nl >= 0 ? raw.slice(nl + 1) : '';
    }
    const info = _lastEventInfoFromText(raw);
    if (info.uuid || info.timestampMs) return info;
    if (start === 0 || st.size >= FULL_READ_FALLBACK_MAX) return info;
    return _lastEventInfoFromText(transcriptSource.readTranscriptBufferSync(filePath).toString('utf8'));
  } catch {
    return { uuid: '', timestamp: '', timestampMs: 0, activityTimestampMs: 0 };
  }
}

function readLastUuid(filePath) {
  return readLastEventInfo(filePath).uuid;
}

function _sessionMetaFromText(raw, isBounded) {
  const lines = raw.split('\n');
  // A bounded window's last line may be torn mid-record — never JSON.parse it.
  const end = isBounded ? lines.length - 1 : lines.length;
  for (let i = 0; i < end; i++) {
    if (!lines[i]) continue;
    try {
      const row = JSON.parse(lines[i]);
      if (row && row.type === 'session_meta') return row;
    } catch {
      // Ignore malformed rows; the transcript writer is append-only.
    }
  }
  return null;
}

function readSessionMeta(filePath) {
  const st = transcriptSource.statTranscriptSync(filePath);
  if (!st.exists || st.size <= 0) return null;
  try {
    const bounded = st.size > META_PREFIX_BYTES;
    const raw = _readWindow(filePath, 0, Math.min(st.size, META_PREFIX_BYTES));
    const meta = _sessionMetaFromText(raw, bounded);
    if (meta) return meta;
    if (!bounded || st.size >= FULL_READ_FALLBACK_MAX) return null;
    return _sessionMetaFromText(transcriptSource.readTranscriptBufferSync(filePath).toString('utf8'), false);
  } catch { return null; }
}

// Source
// authority resolution. A cutover ledger can point at
// a session_meta-only stub under one root while the real
// transcript keeps growing under another -- resolveMemdaTranscriptSource
// picks the candidate with the MOST user rows (the projection's actual completeness signal),
// not the first root in path-precedence order.
const TRANSCRIPT_SOURCE_SCAN_CAP_BYTES = 64 * 1024 * 1024;
// identityKey -> { userRows, truncatedCount }. Bounded to avoid unbounded growth across a long
// process lifetime; a live-data file that keeps growing gets a new identity (size changes) and
// simply re-scans -- this cache only saves repeat scans of the SAME bytes (e.g. legacy stubs
// that never change again).
const _transcriptSourceCache = new Map();
const _TRANSCRIPT_SOURCE_CACHE_MAX = 512;

function _identityKey(identity) {
  if (!identity) return '';
  return `${identity.dev}:${identity.ino}:${identity.size}:${identity.prefixHash}${identity.content ? `:${identity.content}` : ''}`;
}

function _cacheGet(key) {
  if (!key) return null;
  const hit = _transcriptSourceCache.get(key);
  if (!hit) return null;
  _transcriptSourceCache.delete(key);
  _transcriptSourceCache.set(key, hit); // recency bump
  return hit;
}

function _cacheSet(key, value) {
  if (!key) return;
  if (_transcriptSourceCache.size >= _TRANSCRIPT_SOURCE_CACHE_MAX) {
    const oldestKey = _transcriptSourceCache.keys().next().value;
    if (oldestKey !== undefined) _transcriptSourceCache.delete(oldestKey);
  }
  _transcriptSourceCache.set(key, value);
}

function _countUserRowsSync(filePath, capBytes) {
  let userRows = 0;
  let scanned = 0;
  let truncatedCount = false;
  let leftover = '';
  const chunkSize = 1024 * 1024;
  for (const chunk of transcriptSource.readTranscriptChunksSync(filePath, chunkSize)) {
    const sliced = chunk.length > capBytes - scanned;
    const piece = sliced ? chunk.subarray(0, capBytes - scanned) : chunk;
    scanned += piece.length;
    const text = leftover + piece.toString('utf8');
    const lines = text.split('\n');
    leftover = lines.pop() || '';
    for (const line of lines) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row && row.type === 'user') userRows += 1;
      } catch { /* expected: a malformed line -- the transcript writer is append-only, never re-parsed for identity -- is never a signal, not an error to surface */ }
    }
    if (sliced || scanned >= capBytes) { truncatedCount = true; break; }
  }
  if (!truncatedCount && leftover) {
    try {
      const row = JSON.parse(leftover);
      if (row && row.type === 'user') userRows += 1;
    } catch { /* expected: a trailing partial/malformed line at EOF is a normal torn-write artifact, not an error */ }
  }
  return { userRows, truncatedCount };
}

// The full-count scan below is fine for
// migrator/repair/CLI call sites (off the request path, or explicitly bounded/rare), but a
// request-path caller (detectMemdaProjectionEmptyMiss) only ever needs a yes/no answer -- "does
// this transcript have at least one user row" -- and a live-data file that grows every turn never
// hits the fileIdentity cache below, so a full-count scan there is a per-request main-thread
// stall that scales with transcript size. `probe: 'first-user-row'` streams 64 KiB chunks and
// returns the moment a `"type":"user"` line is seen, never reading past
// TRANSCRIPT_PROBE_CAP_BYTES (4 MiB) -- session_meta is always line 1 and the first user message
// typically follows within the first few KB, so the common case is a single 64 KiB read.
const TRANSCRIPT_PROBE_CAP_BYTES = 4 * 1024 * 1024;
const TRANSCRIPT_PROBE_CHUNK_BYTES = 64 * 1024;

function _probeFirstUserRowSync(filePath, capBytes, chunkBytes) {
  let scanned = 0;
  let leftover = '';
  for (const chunk of transcriptSource.readTranscriptChunksSync(filePath, chunkBytes)) {
    if (scanned >= capBytes) return { userRows: 0, truncatedCount: true };
    const sliced = chunk.length > capBytes - scanned;
    const piece = sliced ? chunk.subarray(0, capBytes - scanned) : chunk;
    scanned += piece.length;
    const text = leftover + piece.toString('utf8');
    const lines = text.split('\n');
    leftover = lines.pop() || '';
    for (const line of lines) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row && row.type === 'user') return { userRows: 1, truncatedCount: false };
      } catch { /* expected: a malformed line is never a signal on its own -- keep scanning */ }
    }
    if (sliced) return { userRows: 0, truncatedCount: true };
  }
  return { userRows: 0, truncatedCount: false };
}

// Returns { path, bytes, userRows, identity, truncatedCount } or null when filePath does not
// exist / is not a regular file. Full count (no `probe` option) is cached by fileIdentity
// (dev+ino+size+prefixHash) so a file whose bytes have not changed since the last inspect is
// never re-scanned. `probe: 'first-user-row'` (see above) bypasses the cache entirely -- it is
// already bounded and cheap, and a `userRows: 1` probe result must never be mistaken for a full
// count by a later full-count caller sharing the same cache key.
function inspectMemdaTranscriptFile(filePath, { probe } = {}) {
  const st = transcriptSource.statTranscriptSync(filePath);
  if (!st.exists) return null;
  const identity = fileIdentity(filePath, st);
  if (probe === 'first-user-row') {
    const probed = _probeFirstUserRowSync(filePath, TRANSCRIPT_PROBE_CAP_BYTES, TRANSCRIPT_PROBE_CHUNK_BYTES);
    return {
      path: filePath, bytes: st.size, userRows: probed.userRows, identity, truncatedCount: probed.truncatedCount, probed: true,
    };
  }
  const key = _identityKey(identity);
  const cached = _cacheGet(key);
  if (cached) {
    return {
      path: filePath, bytes: st.size, userRows: cached.userRows, identity, truncatedCount: cached.truncatedCount,
    };
  }
  const { userRows, truncatedCount } = _countUserRowsSync(filePath, TRANSCRIPT_SOURCE_SCAN_CAP_BYTES);
  _cacheSet(key, { userRows, truncatedCount });
  return {
    path: filePath, bytes: st.size, userRows, identity, truncatedCount,
  };
}

// Default candidate root order: an env override, Memda's own data dir, the
// live-data authority, then the retired legacy dir last. `extraRoots` (server.js's dev-dir /
// serverConfig roots) are given PRIORITY -- server.js keeps its own precedence for those, this
// function only supplies the common tail and dedupes.
function transcriptRootCandidates(env = process.env, extraRoots = []) {
  const home = env.HOME || os.homedir();
  const roots = [
    ...(Array.isArray(extraRoots) ? extraRoots : []),
    env.MEMDA_SESSIONS_DIR,
    env.MEMDA_SESSION_DIR,
    env.MEMDA_DATA_DIR ? path.join(env.MEMDA_DATA_DIR, 'sessions') : '',
    path.join(home, '.memda', 'live-data', 'sessions'),
    path.join(home, '.memda', 'sessions'),
  ].filter(Boolean);
  return [...new Set(roots.map((root) => {
    try { return path.resolve(root); } catch { return ''; }
  }).filter(Boolean))];
}

// The authority resolver itself: walks `candidates` roots IN ORDER, considering both the
// provider-qualified filename (chatSessionId, or the carried/minted prefix form resolved by
// resolveSessionTranscriptId when no chatSessionId is known) and the legacy bare-ctmSessionId
// filename per root -- at the root itself AND one project level down, the nesting the agent's own
// writer uses (`<root>/<projectSlug(cwd)>/<id>.jsonl`, packages/agent/session-files.js:108-119; its reader
// reports `projectSlug = basename(dirname(filePath))`, `:302-314`). Picks the file with the most
// user rows; ties break on larger byte size, then on the probe order below (i.e. it never replaces
// an already-selected candidate on a tie).
//
// PROBE ORDER, and the flat/nested winner. Within a root, a NESTED copy is probed before a flat
// copy, so an exact tie (identical rows and bytes) resolves to the nested file -- the one the
// agent's own reader opens (`readSessionFile` reads `resolveSessionFile`'s nested path first,
// packages/agent/session-files.js:282-299). Content still decides first, so a flat copy that carries the
// session's history is never abandoned for a shorter nested stub.
//
// BOUNDED: each root's project directories are listed ONCE per call (never recursively, never per
// candidate). A root with nothing nested costs exactly the old one-stat-per-candidate.
//
// `countRows:false`: for hot-path callers (server.js's
// `_memdaTranscriptPathForSession`) that only need A path, not a completeness proof. Every
// candidate's `info` is synthesized with `userRows: 0` WITHOUT calling `inspectMemdaTranscriptFile`
// -- only `fs.statSync` runs (existence + size), never `fs.openSync`/`fs.readSync`, so this mode
// never opens or scans file CONTENT. Because every candidate ties at `userRows: 0`, the same
// generic tie-break logic below degrades automatically (no special-casing needed) to: largest
// byte size wins, then this probe order on a further tie.
function resolveMemdaTranscriptSource(session, { candidates, countRows = true } = {}) {
  const ctmSessionId = String(session?.id || session?.ctmSessionId || '').trim();
  const chatSessionId = String(session?.chatSessionId || '').trim();
  const roots = Array.isArray(candidates) && candidates.length ? candidates : transcriptRootCandidates();
  const ids = [];
  if (chatSessionId) ids.push(chatSessionId);
  else if (ctmSessionId) {
    // The carried legacy id wins when its file exists; a fresh session mints the current prefix.
    ids.push(resolveSessionTranscriptId(ctmSessionId, '', { roots }));
  }
  if (ctmSessionId) ids.push(ctmSessionId);
  const seenPaths = new Set();
  let best = null;
  for (const root of roots) {
    const projectDirs = transcriptProjectDirsSync(root);
    for (const id of ids) {
      if (!id) continue;
      // Nested first, then flat (see PROBE ORDER above): one stat per candidate per directory.
      const candidatesForId = [...projectDirs.map((dir) => sessionPath(path.join(root, dir), id)), sessionPath(root, id)];
      for (const candidatePath of candidatesForId) {
        if (seenPaths.has(candidatePath)) continue;
        seenPaths.add(candidatePath);
        const st = transcriptSource.statTranscriptSync(candidatePath);
        if (!st.exists) continue;
        // fileIdentity's prefixHash opens the file and reads 4 KiB
        // (fs.openSync/fs.readSync) -- this branch's whole point is to run ONLY fs.statSync per
        // candidate, so identity stays null here instead of paying for a read nothing consumes.
        const info = countRows
          ? inspectMemdaTranscriptFile(candidatePath)
          : {
            path: candidatePath, bytes: st.size, userRows: 0, identity: null, truncatedCount: false,
          };
        if (!info) continue;
        const candidate = { ...info, root };
        if (!best || candidate.userRows > best.userRows
            || (candidate.userRows === best.userRows && candidate.bytes > best.bytes)) {
          best = candidate;
        }
      }
    }
  }
  return best;
}

module.exports = {
  VERSION,
  MEMDA_PROJECT_ENTRY,
  defaultSessionsDir,
  sessionPath,
  sessionTranscriptFileExists,
  findSessionFile,
  findSessionFileAsync,
  resolveSessionTranscriptId,
  sessionTranscriptBakCandidates,
  contentBakTwinsForSession,
  restoreBakTwinForSession,
  assertNoUnrestoredBakTwin,
  TRANSCRIPT_BAK_SUFFIX,
  createSession,
  appendRecord,
  appendUserMessage,
  appendAssistantMessage,
  seedConversation,
  appendPart,
  extractText,
  readLastEventInfo,
  readLastUuid,
  readSessionMeta,
  flushAll,
  setRestoreHook,
  ensureMemdaTranscriptPlain,
  inspectMemdaTranscriptFile,
  transcriptRootCandidates,
  resolveMemdaTranscriptSource,
  _internal,
};
