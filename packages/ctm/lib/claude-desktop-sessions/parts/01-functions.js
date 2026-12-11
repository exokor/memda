'use strict';
const S = require('../state');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const DESKTOP_PROJECT_ENTRY = 'claude-desktop';
const DESKTOP_PROJECT_PATH = 'Claude Desktop';
const DESKTOP_AGENT = 'claude-desktop';
const VIRTUAL_MARKER = '#ctm-claude-desktop=';
const CACHE_TTL_MS = 10000;
const SSTABLE_MAGIC_HEX = '57fb808b247547db';

 // dirPath -> Map<filePath, { size, mtimeMs, sessions }>

function memoForDir(dirPath, visitedDirs) {
  if (visitedDirs) visitedDirs.add(dirPath);
  let memo = S._fileMemo.get(dirPath);
  if (!memo) {
    memo = new Map();
    S._fileMemo.set(dirPath, memo);
  }
  return memo;
}

function pruneMemoToSeen(memo, seen) {
  if (memo.size === seen.size) return;
  for (const filePath of memo.keys()) {
    if (!seen.has(filePath)) memo.delete(filePath);
  }
}

function pruneDirMemos(visitedDirs) {
  if (S._fileMemo.size === visitedDirs.size) return;
  for (const dirPath of S._fileMemo.keys()) {
    if (!visitedDirs.has(dirPath)) S._fileMemo.delete(dirPath);
  }
}

function isDisabled(env = process.env) {
  return env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS === '1' ||
    env.CLAUDE_DESKTOP_SESSIONS === '0';
}

function getAppSupportDirs(env = process.env) {
  if (isDisabled(env)) return [];
  const explicit = env.CLAUDE_DESKTOP_APP_SUPPORT_DIRS || env.CLAUDE_DESKTOP_APP_SUPPORT_DIR;
  if (explicit) {
    return explicit.split(path.delimiter).filter(Boolean).map(p => expandHome(p, env));
  }

  const home = env.HOME || os.homedir();
  if (!home) return [];
  if (process.platform === 'darwin') {
    return [
      path.join(home, 'Library', 'Application Support', 'Claude'),
      path.join(home, 'Library', 'Application Support', 'Claude-3p'),
    ];
  }
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return [path.join(appData, 'Claude')];
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [path.join(configHome, 'Claude')];
}

function expandHome(p, env) {
  if (!p || p[0] !== '~') return p;
  const home = env.HOME || os.homedir();
  return home ? path.join(home, p.slice(1)) : p;
}

function virtualSessionPath(sourcePath, sessionId) {
  return `${sourcePath || DESKTOP_PROJECT_PATH}${VIRTUAL_MARKER}${encodeURIComponent(sessionId)}`;
}

function parseVirtualSessionPath(filePath) {
  const idx = String(filePath || '').indexOf(VIRTUAL_MARKER);
  if (idx === -1) return null;
  let sessionId;
  try {
    sessionId = decodeURIComponent(filePath.slice(idx + VIRTUAL_MARKER.length));
  } catch {
    return null;
  }
  return {
    sourcePath: filePath.slice(0, idx),
    sessionId,
  };
}

function isVirtualSessionPath(filePath) {
  return !!parseVirtualSessionPath(filePath);
}

function sourcePathForStat(filePath) {
  const parsed = parseVirtualSessionPath(filePath);
  return parsed ? parsed.sourcePath : filePath;
}

function listSessionFileEntries(options = {}) {
  return listSessions(options).map(session => ({
    filePath: virtualSessionPath(session.sourcePath || session.appDir || DESKTOP_PROJECT_PATH, session.uuid),
    projectPath: DESKTOP_PROJECT_PATH,
    projectEntry: DESKTOP_PROJECT_ENTRY,
    sessionId: session.uuid,
    agent: DESKTOP_AGENT,
    // Virtual paths cannot be fs.stat'd. Publish the same cheap metadata the
    // shared parser would return so worker-side admission can filter Desktop
    // sessions without parsing every conversation first.
    modifiedAt: session.updatedAt || session.modifiedAt || session.fileModifiedAt || '',
    fileSize: Math.max(0, Number(session.fileSize) || 0),
  }));
}

function listSessions(options = {}) {
  void options;
  return S._published.sessions.map(clonePublishedSession);
}

function scanSessions(options = {}) {
  const scanStartedAt = Date.now();
  const metrics = options.metrics && typeof options.metrics === 'object' ? options.metrics : null;
  if (metrics) {
    metrics.files = 0;
    metrics.stats = 0;
    metrics.bytesRead = 0;
  }
  const env = options.env || process.env;
  const appDirs = (options.appSupportDirs || getAppSupportDirs(env)).filter(Boolean);
  const key = appDirs.join('\0');
  const now = Date.now();
  if (!options.force && S._cache.key === key && (now - S._cache.ts) < CACHE_TTL_MS) {
    return S._cache.sessions.map(cloneSession);
  }

  const byId = new Map();
  const visitedDirs = new Set();
  for (const appDir of appDirs) {
    try {
      if (metrics) metrics.stats++;
      if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) continue;
    } catch {
      continue;
    }

    for (const session of readReactQuerySessions(appDir, visitedDirs, metrics)) {
      mergeSession(byId, session);
    }

    for (const session of readCacheConversations(appDir, visitedDirs, metrics)) {
      mergeSession(byId, session);
    }
  }
  pruneDirMemos(visitedDirs);

  const sessions = [...byId.values()]
    .filter(s => s.uuid)
    .sort((a, b) => new Date(b.updatedAt || b.modifiedAt || 0) - new Date(a.updatedAt || a.modifiedAt || 0));
  S._cache = { key, ts: now, sessions: sessions.map(cloneSession) };
  if (metrics) metrics.durationMs = Math.max(0, Date.now() - scanStartedAt);
  return sessions.map(cloneSession);
}

function abortError(signal) {
  const reason = signal?.reason;
  const error = reason instanceof Error ? reason : new Error(String(reason || 'Desktop scan cancelled'));
  error.name = 'AbortError';
  error.code = 'PROVIDER_SCAN_CANCELLED';
  return error;
}

function createScanSliceController(options = {}) {
  const maxFiles = Math.max(1, Number(options.maxFilesPerSlice) || 32);
  const maxSliceMs = Math.max(1, Number(options.maxSliceMs) || 25);
  const signal = options.signal;
  let files = 0;
  let startedAt = Date.now();
  return async function checkpoint() {
    if (signal?.aborted) throw abortError(signal);
    files++;
    if (files < maxFiles && Date.now() - startedAt < maxSliceMs) return;
    await new Promise(resolve => setImmediate(resolve));
    if (signal?.aborted) throw abortError(signal);
    files = 0;
    startedAt = Date.now();
  };
}

function statProviderCacheFile(filePath, metrics) {
  if (metrics) metrics.stats++;
  return fs.statSync(filePath);
}

async function readReactQuerySessionsSliced(appDir, visitedDirs, metrics, checkpoint) {
  const levelDir = path.join(appDir, 'Local Storage', 'leveldb');
  let files;
  try { files = fs.readdirSync(levelDir); } catch { return []; }
  const memo = memoForDir(levelDir, visitedDirs);
  const seen = new Set();
  const out = [];
  for (const file of files) {
    await checkpoint();
    if (!file.endsWith('.ldb')) continue;
    if (metrics) metrics.files++;
    const filePath = path.join(levelDir, file);
    let stat;
    try { stat = statProviderCacheFile(filePath, metrics); } catch { continue; }
    if (!stat.isFile() || stat.size > S.MAX_CACHE_FILE_SIZE) continue;
    seen.add(filePath);
    let entry = memo.get(filePath);
    if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
      if (metrics) metrics.bytesRead += stat.size;
      entry = { size: stat.size, mtimeMs: stat.mtimeMs, sessions: parseReactQuerySessionsFromLdb(filePath, appDir) };
      memo.set(filePath, entry);
    }
    for (const session of entry.sessions) out.push(cloneSession(session));
  }
  pruneMemoToSeen(memo, seen);
  return out;
}

async function readCacheConversationsSliced(appDir, visitedDirs, metrics, checkpoint) {
  const cacheDir = path.join(appDir, 'Cache', 'Cache_Data');
  let files;
  try { files = fs.readdirSync(cacheDir); } catch { return []; }
  const memo = memoForDir(cacheDir, visitedDirs);
  const seen = new Set();
  const sessions = [];
  for (const file of files) {
    await checkpoint();
    if (metrics) metrics.files++;
    const filePath = path.join(cacheDir, file);
    let stat;
    try { stat = statProviderCacheFile(filePath, metrics); } catch { continue; }
    if (!stat.isFile() || stat.size <= 0 || stat.size > S.MAX_CACHE_FILE_SIZE) continue;
    seen.add(filePath);
    let entry = memo.get(filePath);
    if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
      if (metrics) metrics.bytesRead += stat.size;
      entry = { size: stat.size, mtimeMs: stat.mtimeMs, sessions: parseCacheConversationFile(filePath, appDir, stat) };
      memo.set(filePath, entry);
    }
    for (const session of entry.sessions) sessions.push(cloneSession(session));
  }
  pruneMemoToSeen(memo, seen);
  return sessions;
}

// Provider-index scans run outside the primary, but they still need bounded
// slices so cancellation, watcher repair, and status IPC remain responsive.
async function scanSessionsSliced(options = {}) {
  const scanStartedAt = Date.now();
  const metrics = options.metrics && typeof options.metrics === 'object' ? options.metrics : null;
  if (metrics) Object.assign(metrics, { files: 0, stats: 0, bytesRead: 0 });
  const env = options.env || process.env;
  const appDirs = (options.appSupportDirs || getAppSupportDirs(env)).filter(Boolean);
  const key = appDirs.join('\0');
  const now = Date.now();
  if (!options.force && S._cache.key === key && (now - S._cache.ts) < CACHE_TTL_MS) {
    return S._cache.sessions.map(cloneSession);
  }
  const checkpoint = createScanSliceController(options);
  const byId = new Map();
  const visitedDirs = new Set();
  for (const appDir of appDirs) {
    await checkpoint();
    try {
      if (metrics) metrics.stats++;
      if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) continue;
    } catch { continue; }
    for (const session of await readReactQuerySessionsSliced(appDir, visitedDirs, metrics, checkpoint)) {
      mergeSession(byId, session);
    }
    for (const session of await readCacheConversationsSliced(appDir, visitedDirs, metrics, checkpoint)) {
      mergeSession(byId, session);
    }
  }
  await checkpoint();
  pruneDirMemos(visitedDirs);
  const sessions = [...byId.values()]
    .filter(session => session.uuid)
    .sort((a, b) => new Date(b.updatedAt || b.modifiedAt || 0) - new Date(a.updatedAt || a.modifiedAt || 0));
  S._cache = { key, ts: now, sessions: sessions.map(cloneSession) };
  if (metrics) metrics.durationMs = Math.max(0, Date.now() - scanStartedAt);
  return sessions.map(cloneSession);
}

function getSession(sessionId, options = {}) {
  void options;
  if (!sessionId) return null;
  const session = S._published.byId.get(sessionId);
  return session ? clonePublishedSession(session) : null;
}

function installPublishedSnapshot(snapshot = {}) {
  const generation = Math.max(0, Math.trunc(Number(snapshot.generation) || 0));
  if (generation < S._published.generation) return false;
  const sessions = Array.isArray(snapshot.sessions)
    ? snapshot.sessions.filter(session => session && session.uuid).map(clonePublishedSession)
    : [];
  S._published = {
    generation,
    publishedAt: Math.max(0, Number(snapshot.publishedAt) || Date.now()),
    sessions,
    byId: new Map(sessions.map(session => [session.uuid, session])),
  };
  return true;
}

async function loadPublishedSnapshotFile(filePath, options = {}) {
  const snapshotPath = String(filePath || '');
  if (!snapshotPath) return false;
  const maxBytes = Math.max(1024, Math.min(
    16 * 1024 * 1024,
    Number(options.maxBytes) || 8 * 1024 * 1024,
  ));
  let handle;
  try {
    handle = await fs.promises.open(snapshotPath, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return false;
    if (stat.size > maxBytes) {
      const error = new Error(`Claude Desktop snapshot exceeds ${maxBytes} bytes`);
      error.code = 'CTM_DESKTOP_SNAPSHOT_TOO_LARGE';
      throw error;
    }
    const buffer = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < buffer.length) {
      options.assertLive?.();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset !== buffer.length) {
      const error = new Error('Claude Desktop snapshot changed during read');
      error.code = 'CTM_DESKTOP_SNAPSHOT_CHANGED';
      throw error;
    }
    options.assertLive?.();
    const snapshot = JSON.parse(buffer.toString('utf8'));
    const validRoot = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot);
    const validGeneration = typeof snapshot?.generation === 'number'
      && Number.isFinite(snapshot.generation)
      && Number.isInteger(snapshot.generation)
      && snapshot.generation >= 0;
    const validPublishedAt = typeof snapshot?.publishedAt === 'number'
      && Number.isFinite(snapshot.publishedAt)
      && snapshot.publishedAt >= 0;
    const validSessions = Array.isArray(snapshot?.sessions)
      && snapshot.sessions.every((session) => (
        session && typeof session === 'object' && !Array.isArray(session)
        && typeof session.uuid === 'string' && session.uuid.length > 0
      ));
    if (!validRoot || !validGeneration || !validPublishedAt || !validSessions) {
      const error = new Error('Claude Desktop snapshot has an invalid persisted shape');
      error.code = 'CTM_DESKTOP_SNAPSHOT_INVALID';
      throw error;
    }
    return installPublishedSnapshot(snapshot);
  } finally {
    await handle.close();
  }
}

function clearPublishedSnapshot() {
  S._published = { generation: 0, publishedAt: 0, sessions: [], byId: new Map() };
}

function getPublishedGeneration() {
  return S._published.generation;
}

function getSessionFromVirtualPath(filePath, options = {}) {
  const parsed = parseVirtualSessionPath(filePath);
  return parsed ? getSession(parsed.sessionId, options) : null;
}

function parseSessionFile(filePath, projectPath = DESKTOP_PROJECT_PATH, projectEntry = DESKTOP_PROJECT_ENTRY, options = {}) {
  const parsed = parseVirtualSessionPath(filePath);
  if (!parsed) throw new Error('not a Claude Desktop virtual session path');
  const session = getSession(parsed.sessionId, options) || {
    uuid: parsed.sessionId,
    sourcePath: parsed.sourcePath,
    title: '',
    summary: '',
    messages: [],
  };
  const stat = options.allowScan === true
    ? statSource(session.sourcePath || parsed.sourcePath)
    : { fileSize: session.fileSize || 0, modifiedAt: session.fileModifiedAt || session.modifiedAt || '' };
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const firstUser = messages.find(m => m.role === 'user');
  const firstAssistant = messages.find(m => m.role === 'assistant');
  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  const firstMessage = cleanText(firstUser?.text || session.firstUserText || session.summary || session.title || '');
  const title = makeTitle(session.title || session.name || firstMessage || session.summary || session.uuid);
  const updated = session.updatedAt || session.modifiedAt || stat.modifiedAt || '';
  const created = session.createdAt || updated;

  return {
    sessionId: session.uuid,
    project: projectPath || DESKTOP_PROJECT_PATH,
    projectEntry: projectEntry || DESKTOP_PROJECT_ENTRY,
    cwd: DESKTOP_PROJECT_PATH,
    firstMessage,
    lastUserContent: cleanText(lastUser?.text || firstMessage || ''),
    firstAssistantText: cleanText(firstAssistant?.text || ''),
    renameName: '',
    title,
    isEmpty: !firstMessage && messages.length === 0,
    userMsgCount: Number(session.userMsgCount) || messages.filter(m => m.role === 'user').length,
    modifiedAt: updated,
    fileModifiedAt: stat.modifiedAt || updated,
    timestamp: created,
    version: '',
    gitBranch: '',
    slug: '',
    fileSize: stat.fileSize,
    hostname: os.hostname(),
    modelId: session.model || '',
    modelProvider: session.model ? 'anthropic' : '',
    model: session.model || '',
    agent: DESKTOP_AGENT,
    jsonlPath: '',
    sourcePath: session.sourcePath || parsed.sourcePath,
    desktopCacheOnly: messages.length === 0,
  };
}

function getMessages(sessionId, options = {}) {
  const session = getSession(sessionId, options);
  if (!session) return null;
  const messages = Array.isArray(session.messages) ? session.messages : [];
  if (messages.length > 0) return messages.map(m => ({ ...m }));
  if (!options.includeMetadataNote) return [];
  return [{
    role: 'system',
    text: 'Claude Desktop has cached this conversation in the recent list, but the full message transcript is not present in the local Desktop HTTP cache yet. Open the conversation in Claude Desktop once, then rescan to populate the transcript.',
    timestamp: session.updatedAt || session.modifiedAt || session.createdAt || new Date().toISOString(),
  }];
}

function toClaudeCodeEntries(sessionOrId, options = {}) {
  const session = typeof sessionOrId === 'string' ? getSession(sessionOrId, options) : sessionOrId;
  if (!session || !Array.isArray(session.messages)) return [];
  return session.messages.map((msg, index) => ({
    type: msg.role === 'assistant' ? 'assistant' : 'user',
    provider: DESKTOP_AGENT,
    timestamp: msg.timestamp,
    uuid: msg.uuid || `${session.uuid}:${index}`,
    message: {
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      content: msg.text || '',
      model: msg.role === 'assistant' ? (session.model || '') : undefined,
    },
    _source: DESKTOP_AGENT,
    _sessionId: session.uuid,
  }));
}

// Snapshot-and-fork: turn a read-only Claude Desktop conversation (cached text only) into a
// valid, resumable Claude Code `.jsonl` so it can be continued in a terminal. Only text
// carries over — Desktop never recorded tool calls, thinking, working dir, or usage. The
// file is written into claudeProjectDirForCwd(cwd) so `path.dirname` matches the launch cwd
// (Claude Code's resume contract; see lib/resume-preflight.js), with an unbroken parentUuid
// chain and a first-line sentinel that records the originating Desktop uuid for dedup/recovery.
async function materializeForkTranscript(session, opts = {}) {
  const forkSessionId = opts.forkSessionId;
  if (!forkSessionId) throw new Error('claude-desktop: forkSessionId is required');
  if (!opts.cwd) throw new Error('claude-desktop: cwd is required');

  const usable = (Array.isArray(session && session.messages) ? session.messages : [])
    .filter(m => (m.role === 'user' || m.role === 'assistant') && String(m.text || '').trim());
  if (usable.length === 0) {
    throw new Error('claude-desktop: no usable cached messages to materialize');
  }

  // The one transcript writer (link() refuses an existing target, so nothing is ever overwritten).
  const written = await S.writeClaudeTranscript({ messages: usable }, {
    sessionId: forkSessionId,
    cwd: opts.cwd,
    version: opts.version,
    gitBranch: '',
    desktopUuid: opts.desktopUuid,
    uuidFn: opts.uuidFn,
    now: opts.now,
    homeDir: opts.homeDir,
    claudeConfigDir: opts.claudeConfigDir,
    maxSeedBytes: S.FORK_TRANSCRIPT_MAX_BYTES,
  });
  return { jsonlPath: written.jsonlPath, sessionId: forkSessionId, lineCount: written.lineCount };
}

function readReactQuerySessions(appDir, visitedDirs, metrics) {
  const levelDir = path.join(appDir, 'Local Storage', 'leveldb');
  let files;
  try { files = fs.readdirSync(levelDir); } catch { return []; }
  const memo = memoForDir(levelDir, visitedDirs);
  const seen = new Set();
  const out = [];
  for (const file of files) {
    if (!file.endsWith('.ldb')) continue;
    if (metrics) metrics.files++;
    const filePath = path.join(levelDir, file);
    let stat;
    try { stat = statProviderCacheFile(filePath, metrics); } catch { continue; }
    if (!stat.isFile() || stat.size > S.MAX_CACHE_FILE_SIZE) continue;
    seen.add(filePath);

    // Memo hit: the .ldb is byte-identical to the last pass, so skip the full read + snappy
    // decompress + sstable walk entirely and reuse the parsed sessions.
    let entry = memo.get(filePath);
    if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
      if (metrics) metrics.bytesRead += stat.size;
      entry = { size: stat.size, mtimeMs: stat.mtimeMs, sessions: parseReactQuerySessionsFromLdb(filePath, appDir) };
      memo.set(filePath, entry);
    }
    // Clone on the way out: memoized sessions outlive this pass and must never be aliased by
    // (or mutated through) the merge map the caller builds.
    for (const session of entry.sessions) out.push(cloneSession(session));
  }
  pruneMemoToSeen(memo, seen);
  return out;
}

function parseReactQuerySessionsFromLdb(filePath, appDir) {
  const out = [];
  for (const { key, value } of readSstableEntries(filePath)) {
    const keyText = key.toString('utf8');
    if (!keyText.includes('react-query-cache-ls')) continue;
    const text = decodeDomStorageValue(value);
    if (!text || !text.includes('chat_conversation_list')) continue;
    for (const session of parseConversationListsFromReactQueryText(text)) {
      out.push({ ...session, appDir, sourcePath: filePath });
    }
  }
  return out;
}

function readCacheConversations(appDir, visitedDirs, metrics) {
  const cacheDir = path.join(appDir, 'Cache', 'Cache_Data');
  let files;
  try { files = fs.readdirSync(cacheDir); } catch { return []; }
  const memo = memoForDir(cacheDir, visitedDirs);
  const seen = new Set();
  const sessions = [];
  for (const file of files) {
    if (metrics) metrics.files++;
    const filePath = path.join(cacheDir, file);
    let stat;
    try { stat = statProviderCacheFile(filePath, metrics); } catch { continue; }
    if (!stat.isFile() || stat.size <= 0 || stat.size > S.MAX_CACHE_FILE_SIZE) continue;
    seen.add(filePath);

    // Memo hit: same (size, mtimeMs) as last pass => same bytes => same parse. Skip open/read
    // (and, for the rare match, the full read + decompress + JSON parse) altogether. This is
    // what turns the steady-state rescan of ~1.5k cache files from seconds into one stat each.
    let entry = memo.get(filePath);
    if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
      if (metrics) metrics.bytesRead += stat.size;
      entry = { size: stat.size, mtimeMs: stat.mtimeMs, sessions: parseCacheConversationFile(filePath, appDir, stat) };
      memo.set(filePath, entry);
    }
    for (const session of entry.sessions) sessions.push(cloneSession(session));
  }
  pruneMemoToSeen(memo, seen);
  return sessions;
}

function parseCacheConversationFile(filePath, appDir, stat) {
  // Probe only the 4096-byte HEAD first: the Electron HTTP cache holds hundreds of files
  // and almost none are chat conversations. Reading every file IN FULL just to test the
  // head was ~15s of synchronous readFileSync at boot (named by the fs-census:
  // readFileSync@claude-desktop-sessions.js — 408 full reads). Read the head via one
  // bounded readSync, and only fall back to a full read when the marker actually matches.
  let buf;
  let fd = -1;
  try {
    fd = fs.openSync(filePath, 'r');
    const headLen = Math.min(stat.size, 4096);
    const headBuf = Buffer.allocUnsafe(headLen);
    const n = fs.readSync(fd, headBuf, 0, headLen, 0); // only inspect the bytes actually read
    if (!/chat_conversations/i.test(headBuf.subarray(0, n).toString('latin1'))) { fs.closeSync(fd); return []; }
    buf = fs.readFileSync(filePath); // marker present → now read the whole file
  } catch { if (fd >= 0) { try { fs.closeSync(fd); } catch {} } return []; }
  try { fs.closeSync(fd); } catch {}

  const json = extractJsonFromCacheBuffer(buf);
  if (!json) return [];
  return normalizeCacheJson(json, filePath, appDir, stat);
}

function extractJsonFromCacheBuffer(buf) {
  const candidates = [];
  const zstdIdx = buf.indexOf(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
  if (zstdIdx >= 0 && typeof zlib.zstdDecompressSync === 'function') {
    candidates.push(() => zlib.zstdDecompressSync(buf.subarray(zstdIdx)).toString('utf8'));
  }
  const gzipIdx = buf.indexOf(Buffer.from([0x1f, 0x8b, 0x08]));
  if (gzipIdx >= 0) {
    candidates.push(() => zlib.gunzipSync(buf.subarray(gzipIdx)).toString('utf8'));
  }
  const brMarker = Buffer.from('content-encoding:brotli', 'latin1');
  if (buf.indexOf(brMarker) >= 0 && typeof zlib.brotliDecompressSync === 'function') {
    const start = findFirstJsonishByte(buf);
    if (start >= 0) candidates.push(() => zlib.brotliDecompressSync(buf.subarray(start)).toString('utf8'));
  }
  candidates.push(() => {
    const text = buf.toString('utf8');
    const idx = text.search(/[\[{]/);
    return idx >= 0 ? text.slice(idx) : '';
  });

  for (const makeText of candidates) {
    let text = '';
    try { text = makeText(); } catch { continue; }
    const parsed = parseFirstJsonValue(text);
    if (parsed) return parsed;
  }
  return null;
}

function findFirstJsonishByte(buf) {
  const brace = buf.indexOf(0x7b);
  const bracket = buf.indexOf(0x5b);
  if (brace === -1) return bracket;
  if (bracket === -1) return brace;
  return Math.min(brace, bracket);
}

function parseFirstJsonValue(text) {
  const start = text.search(/[\[{]/);
  if (start < 0) return null;
  const end = findJsonValueEnd(text, start);
  const raw = (end > start ? text.slice(start, end) : text.slice(start)).replace(/[\u0000-\u001f]/g, ' ');
  try { return JSON.parse(raw); } catch { return null; }
}

function normalizeCacheJson(json, sourcePath, appDir, stat) {
  const out = [];
  if (Array.isArray(json)) {
    for (const item of json) {
      const session = normalizeConversationObject(item, sourcePath, appDir, stat);
      if (session) out.push(session);
    }
    return out;
  }
  if (Array.isArray(json.data)) {
    for (const item of json.data) {
      const session = normalizeConversationObject(item, sourcePath, appDir, stat);
      if (session) out.push(session);
    }
  }
  const direct = normalizeConversationObject(json, sourcePath, appDir, stat);
  if (direct) out.push(direct);
  return out;
}

function parseConversationListsFromReactQueryText(text) {
  const sessions = [];
  let pos = 0;
  while ((pos = text.indexOf('"queryKey":["chat_conversation_list"', pos + 1)) !== -1) {
    const start = text.lastIndexOf('{"state":', pos);
    if (start < 0) continue;
    const end = findJsonValueEnd(text, start);
    if (end <= start) continue;
    const raw = text.slice(start, end).replace(/[\u0000-\u001f]/g, ' ');
    let query;
    try { query = JSON.parse(raw); } catch { continue; }
    const data = query.state && query.state.data;
    const items = Array.isArray(data) ? data
      : Array.isArray(data && data.data) ? data.data
        : Array.isArray(data && data.conversations) ? data.conversations
          : [];
    for (const item of items) {
      const session = normalizeConversationObject(item);
      if (session) sessions.push({ ...session, sourceKind: 'recent-list', metadataOnly: session.messages.length === 0 });
    }
  }
  return sessions;
}

function normalizeConversationObject(obj, sourcePath = '', appDir = '', stat = null) {
  if (!obj || typeof obj !== 'object') return null;
  const uuid = cleanText(obj.uuid || obj.conversation_uuid || obj.id || '');
  if (!isUuid(uuid)) return null;
  const messages = normalizeMessages(obj.chat_messages || obj.messages || []);
  const firstUser = messages.find(m => m.role === 'user');
  const firstAssistant = messages.find(m => m.role === 'assistant');
  const modifiedAt = stat && stat.mtime ? stat.mtime.toISOString() : '';
  return {
    uuid,
    name: cleanText(obj.name || obj.title || ''),
    title: cleanText(obj.name || obj.title || ''),
    summary: cleanText(obj.summary || ''),
    model: cleanText(obj.model || obj.settings?.model || ''),
    createdAt: cleanText(obj.created_at || obj.createdAt || ''),
    updatedAt: cleanText(obj.updated_at || obj.updatedAt || modifiedAt),
    modifiedAt,
    sourcePath,
    appDir,
    isStarred: !!obj.is_starred,
    platform: cleanText(obj.platform || ''),
    desktopSessionId: cleanText(obj.session_id || ''),
    messages,
    firstUserText: cleanText(firstUser?.text || ''),
    firstAssistantText: cleanText(firstAssistant?.text || ''),
    userMsgCount: messages.filter(m => m.role === 'user').length,
    assistantMsgCount: messages.filter(m => m.role === 'assistant').length,
    sourceKind: sourcePath ? 'http-cache' : '',
    metadataOnly: messages.length === 0,
  };
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map((msg, index) => {
    const role = normalizeRole(msg.sender || msg.role || msg.author);
    const text = cleanText(extractMessageText(msg));
    if (!role || !text) return null;
    return {
      role,
      text,
      timestamp: cleanText(msg.created_at || msg.updated_at || msg.timestamp || ''),
      uuid: cleanText(msg.uuid || msg.id || ''),
      index: Number.isFinite(msg.index) ? msg.index : index,
    };
  }).filter(Boolean).sort((a, b) => {
    if (a.index !== b.index) return a.index - b.index;
    return (a.timestamp || '').localeCompare(b.timestamp || '');
  });
}

function normalizeRole(role) {
  const v = String(role || '').toLowerCase();
  if (v === 'human' || v === 'user') return 'user';
  if (v === 'assistant' || v === 'claude') return 'assistant';
  if (v === 'system') return 'system';
  return '';
}

function extractMessageText(msg) {
  if (!msg) return '';
  if (typeof msg.text === 'string' && msg.text) return msg.text;
  return extractContentText(msg.content);
}

function extractContentText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(extractContentText).filter(Boolean).join('\n');
  }
  if (typeof value !== 'object') return '';
  if (typeof value.text === 'string') return value.text;
  if (typeof value.content === 'string') return value.content;
  if (Array.isArray(value.content)) return extractContentText(value.content);
  if (value.type === 'tool_use') return `[Tool: ${cleanText(value.name || 'tool')}]`;
  return '';
}

function mergeSession(map, incoming) {
  if (!incoming || !incoming.uuid) return;
  const existing = map.get(incoming.uuid);
  if (!existing) {
    map.set(incoming.uuid, incoming);
    return;
  }
  const existingMsgCount = Array.isArray(existing.messages) ? existing.messages.length : 0;
  const incomingMsgCount = Array.isArray(incoming.messages) ? incoming.messages.length : 0;
  const preferMessages = incomingMsgCount >= existingMsgCount;
  const newerIncoming = new Date(incoming.updatedAt || incoming.modifiedAt || 0) >= new Date(existing.updatedAt || existing.modifiedAt || 0);
  const messages = preferMessages ? (incoming.messages || []) : (existing.messages || []);
  map.set(incoming.uuid, {
    ...existing,
    ...(newerIncoming ? incoming : {}),
    title: incoming.title || existing.title || incoming.summary || existing.summary || '',
    name: incoming.name || existing.name || '',
    summary: incoming.summary || existing.summary || '',
    model: incoming.model || existing.model || '',
    createdAt: existing.createdAt || incoming.createdAt || '',
    updatedAt: newerIncoming ? (incoming.updatedAt || existing.updatedAt || '') : (existing.updatedAt || incoming.updatedAt || ''),
    modifiedAt: newerIncoming ? (incoming.modifiedAt || existing.modifiedAt || '') : (existing.modifiedAt || incoming.modifiedAt || ''),
    sourcePath: preferMessages ? (incoming.sourcePath || existing.sourcePath || '') : (existing.sourcePath || incoming.sourcePath || ''),
    appDir: incoming.appDir || existing.appDir || '',
    messages,
    firstUserText: incoming.firstUserText || existing.firstUserText || '',
    firstAssistantText: incoming.firstAssistantText || existing.firstAssistantText || '',
    userMsgCount: preferMessages ? (incoming.userMsgCount || 0) : (existing.userMsgCount || 0),
    assistantMsgCount: preferMessages ? (incoming.assistantMsgCount || 0) : (existing.assistantMsgCount || 0),
    sourceKind: preferMessages ? (incoming.sourceKind || existing.sourceKind || '') : (existing.sourceKind || incoming.sourceKind || ''),
    metadataOnly: messages.length === 0,
  });
}

function readSstableEntries(filePath) {
  let db;
  try { db = fs.readFileSync(filePath); } catch { return []; }
  if (db.length < 53 || db.subarray(db.length - 8).toString('hex') !== SSTABLE_MAGIC_HEX) return [];
  const footer = db.subarray(db.length - 48);
  const meta = decodeBlockHandle(footer, 0);
  if (!meta) return [];
  const index = decodeBlockHandle(footer, meta.bytes);
  if (!index) return [];

  let indexEntries;
  try { indexEntries = parseBlockEntries(readBlock(db, index.offset, index.size)); } catch { return []; }
  const out = [];
  for (const entry of indexEntries) {
    const handle = decodeBlockHandle(entry.value, 0);
    if (!handle) continue;
    let block;
    try { block = readBlock(db, handle.offset, handle.size); } catch { continue; }
    out.push(...parseBlockEntries(block));
  }
  return out;
}

function decodeBlockHandle(buf, off) {
  const a = readVarint(buf, off);
  if (!a) return null;
  const b = readVarint(buf, off + a.bytes);
  if (!b) return null;
  return { offset: a.value, size: b.value, bytes: a.bytes + b.bytes };
}

function readBlock(db, offset, size) {
  if (offset < 0 || size < 0 || offset + size + 5 > db.length) throw new Error('bad block');
  const raw = db.subarray(offset, offset + size);
  const compression = db[offset + size];
  if (compression === 0) return raw;
  if (compression === 1) return snappyDecompress(raw);
  throw new Error(`unsupported leveldb compression ${compression}`);
}

function parseBlockEntries(block) {
  if (!block || block.length < 4) return [];
  const restartCount = block.readUInt32LE(block.length - 4);
  const restartsStart = block.length - 4 - restartCount * 4;
  if (restartCount < 0 || restartsStart < 0 || restartsStart > block.length) return [];
  let off = 0;
  let prev = Buffer.alloc(0);
  const entries = [];
  while (off < restartsStart) {
    const shared = readVarint(block, off); if (!shared) break; off += shared.bytes;
    const nonShared = readVarint(block, off); if (!nonShared) break; off += nonShared.bytes;
    const valueLen = readVarint(block, off); if (!valueLen) break; off += valueLen.bytes;
    if (shared.value > prev.length || off + nonShared.value + valueLen.value > restartsStart) break;
    const key = Buffer.concat([prev.subarray(0, shared.value), block.subarray(off, off + nonShared.value)]);
    off += nonShared.value;
    const value = block.subarray(off, off + valueLen.value);
    off += valueLen.value;
    prev = key;
    entries.push({ key, value });
  }
  return entries;
}

function readVarint(buf, off) {
  let result = 0;
  let shift = 0;
  for (let i = 0; i < 10 && off + i < buf.length; i++) {
    const byte = buf[off + i];
    result += (byte & 0x7f) * Math.pow(2, shift);
    if ((byte & 0x80) === 0) return { value: result, bytes: i + 1 };
    shift += 7;
  }
  return null;
}

function snappyDecompress(buf) {
  const lenInfo = readVarint(buf, 0);
  if (!lenInfo) throw new Error('bad snappy length');
  const out = Buffer.alloc(lenInfo.value);
  let ip = lenInfo.bytes;
  let op = 0;
  while (ip < buf.length && op < out.length) {
    const tag = buf[ip++];
    const type = tag & 3;
    if (type === 0) {
      let len = tag >>> 2;
      if (len < 60) {
        len += 1;
      } else {
        const n = len - 59;
        len = 0;
        for (let i = 0; i < n; i++) len |= buf[ip++] << (8 * i);
        len += 1;
      }
      if (ip + len > buf.length || op + len > out.length) throw new Error('bad snappy literal');
      buf.copy(out, op, ip, ip + len);
      ip += len;
      op += len;
    } else {
      let len;
      let offset;
      if (type === 1) {
        len = ((tag >>> 2) & 7) + 4;
        offset = ((tag & 0xe0) << 3) | buf[ip++];
      } else if (type === 2) {
        len = (tag >>> 2) + 1;
        offset = buf[ip] | (buf[ip + 1] << 8);
        ip += 2;
      } else {
        len = (tag >>> 2) + 1;
        offset = (buf[ip] | (buf[ip + 1] << 8) | (buf[ip + 2] << 16) | (buf[ip + 3] << 24)) >>> 0;
        ip += 4;
      }
      if (offset <= 0 || offset > op || op + len > out.length) throw new Error('bad snappy copy');
      for (let i = 0; i < len; i++) out[op + i] = out[op - offset + i];
      op += len;
    }
  }
  if (op !== out.length) throw new Error('truncated snappy block');
  return out;
}

function decodeDomStorageValue(buf) {
  if (!buf || buf.length === 0) return '';
  if (buf.length > 2 && buf[0] === 0 && buf[1] !== 0) return decodeUtf16be(buf);
  if (buf.length > 2 && buf[1] === 0) return buf.toString('utf16le');
  return buf.toString('utf8');
}

function decodeUtf16be(buf) {
  const chunks = [];
  const maxBytes = 16384;
  for (let i = 0; i + 1 < buf.length; i += maxBytes) {
    let s = '';
    const end = Math.min(buf.length - 1, i + maxBytes);
    for (let j = i; j < end; j += 2) s += String.fromCharCode((buf[j] << 8) | buf[j + 1]);
    chunks.push(s);
  }
  return chunks.join('');
}

function findJsonValueEnd(text, start) {
  const first = text[start];
  if (first !== '{' && first !== '[') return -1;
  const stack = [first === '{' ? '}' : ']'];
  let inString = false;
  let escaped = false;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

function cleanText(value) {
  if (value == null) return '';
  return String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim();
}

function makeTitle(value) {
  let title = cleanText(value).split('\n')[0].replace(/^#+\s*/, '').replace(/[*_`]/g, '').trim();
  if (title.length > 80) title = title.slice(0, 77) + '...';
  return title;
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value || '');
}

function statSource(filePath) {
  try {
    const st = S.transcriptSource.statTranscriptOrThrowSync(sourcePathForStat(filePath));
    return {
      fileSize: st.size || 0,
      modifiedAt: st.mtime ? st.mtime.toISOString() : '',
    };
  } catch {
    return { fileSize: 0, modifiedAt: '' };
  }
}

function cloneSession(session) {
  return {
    ...session,
    messages: Array.isArray(session.messages) ? session.messages.map(m => ({ ...m })) : [],
  };
}

function clonePublishedSession(session) {
  const clone = { ...session };
  delete clone.messages;
  return clone;
}
exports.memoForDir = memoForDir;
exports.pruneMemoToSeen = pruneMemoToSeen;
exports.pruneDirMemos = pruneDirMemos;
exports.isDisabled = isDisabled;
exports.getAppSupportDirs = getAppSupportDirs;
exports.expandHome = expandHome;
exports.virtualSessionPath = virtualSessionPath;
exports.parseVirtualSessionPath = parseVirtualSessionPath;
exports.isVirtualSessionPath = isVirtualSessionPath;
exports.sourcePathForStat = sourcePathForStat;
exports.listSessionFileEntries = listSessionFileEntries;
exports.listSessions = listSessions;
exports.scanSessions = scanSessions;
exports.abortError = abortError;
exports.createScanSliceController = createScanSliceController;
exports.statProviderCacheFile = statProviderCacheFile;
exports.readReactQuerySessionsSliced = readReactQuerySessionsSliced;
exports.readCacheConversationsSliced = readCacheConversationsSliced;
exports.scanSessionsSliced = scanSessionsSliced;
exports.getSession = getSession;
exports.installPublishedSnapshot = installPublishedSnapshot;
exports.loadPublishedSnapshotFile = loadPublishedSnapshotFile;
exports.clearPublishedSnapshot = clearPublishedSnapshot;
exports.getPublishedGeneration = getPublishedGeneration;
exports.getSessionFromVirtualPath = getSessionFromVirtualPath;
exports.parseSessionFile = parseSessionFile;
exports.getMessages = getMessages;
exports.toClaudeCodeEntries = toClaudeCodeEntries;
exports.materializeForkTranscript = materializeForkTranscript;
exports.readReactQuerySessions = readReactQuerySessions;
exports.parseReactQuerySessionsFromLdb = parseReactQuerySessionsFromLdb;
exports.readCacheConversations = readCacheConversations;
exports.parseCacheConversationFile = parseCacheConversationFile;
exports.extractJsonFromCacheBuffer = extractJsonFromCacheBuffer;
exports.findFirstJsonishByte = findFirstJsonishByte;
exports.parseFirstJsonValue = parseFirstJsonValue;
exports.normalizeCacheJson = normalizeCacheJson;
exports.parseConversationListsFromReactQueryText = parseConversationListsFromReactQueryText;
exports.normalizeConversationObject = normalizeConversationObject;
exports.normalizeMessages = normalizeMessages;
exports.normalizeRole = normalizeRole;
exports.extractMessageText = extractMessageText;
exports.extractContentText = extractContentText;
exports.mergeSession = mergeSession;
exports.readSstableEntries = readSstableEntries;
exports.decodeBlockHandle = decodeBlockHandle;
exports.readBlock = readBlock;
exports.parseBlockEntries = parseBlockEntries;
exports.readVarint = readVarint;
exports.snappyDecompress = snappyDecompress;
exports.decodeDomStorageValue = decodeDomStorageValue;
exports.decodeUtf16be = decodeUtf16be;
exports.findJsonValueEnd = findJsonValueEnd;
exports.cleanText = cleanText;
exports.makeTitle = makeTitle;
exports.isUuid = isUuid;
exports.statSource = statSource;
exports.cloneSession = cloneSession;
exports.clonePublishedSession = clonePublishedSession;
