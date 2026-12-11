'use strict';

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const {
  MAX_DURABLE_TEXT_BYTES,
  MAX_PROGRESS_SUMMARY_BYTES,
  canonicalizeText,
} = require('@memda/shared/conversation-admission');
const { writeTrajectoryArtifact } = require('@memda/shared/trajectory-artifact-writer');
const transcriptSource = require('@memda/ctm/lib/transcript-source');
const { agentSessionsDir, agentSessionReadRoots } = require('@memda/shared/memda-sessions-dir');

const execFileAsync = promisify(execFile);

const SESSION_SCHEMA = 'memda-session-v1';
const MAX_SEGMENT_LENGTH = 180;
const LAST_EVENT_SCAN_BYTES = 4 * 1024 * 1024;

const lastUuidByFile = new Map();
const gitBranchByCwd = new Map();
const SESSION_CACHE_MAX_ENTRIES = 2048;
const sessionCacheMetrics = { hits: 0, misses: 0, evictions: 0 };

function cacheGet(map, key) {
  if (!map.has(key)) { sessionCacheMetrics.misses += 1; return undefined; }
  const value = map.get(key);
  map.delete(key);
  map.set(key, value);
  sessionCacheMetrics.hits += 1;
  return value;
}

function cacheSet(map, key, value) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > SESSION_CACHE_MAX_ENTRIES) {
    map.delete(map.keys().next().value);
    sessionCacheMetrics.evictions += 1;
  }
}

// The session-transcript root. A pin -- MEMDA_SESSION_DIR, or MEMDA_DATA_DIR (which implies
// <data>/sessions) -- resolves exactly as it always has, whatever its value; with no pin the chain
// is CTM's own resolver (packages/shared/memda-sessions-dir.js), so an unpinned install's history lives
// where CTM lists it. The test-context guard lives in that resolver and is inherited.
function getSessionRoot() {
  return agentSessionsDir();
}

function isSessionFilesEnabled() {
  const value = String(process.env.MEMDA_SESSION_FILES || '').toLowerCase();
  return value !== '0' && value !== 'false' && value !== 'off';
}

function isTrajectoryArtifactCaptureEnabled() {
  const value = String(process.env.MEMDA_TRAJECTORY_ARTIFACTS || '').toLowerCase();
  return value === '1' || value === 'true' || value === 'on';
}

function conversationText(content) {
  const values = typeof content === 'string'
    ? [content]
    : Array.isArray(content)
      ? content
        .filter((part) => part && typeof part === 'object' && ['text', 'input_text', 'output_text'].includes(String(part.type || '').toLowerCase()))
        .map((part) => part.text)
      : [];
  const text = canonicalizeText(values.filter((value) => typeof value === 'string').join('\n')).trim();
  if (!text || Buffer.byteLength(text, 'utf8') > MAX_DURABLE_TEXT_BYTES) return '';
  return text;
}

function publicProgressText(data) {
  if (!data || typeof data !== 'object') return '';
  const kind = String(data.kind || data.type || '');
  if (kind !== 'assistant_progress_summary') return '';
  const text = canonicalizeText(data.text || data.summary || '').trim();
  if (!text || Buffer.byteLength(text, 'utf8') > MAX_PROGRESS_SUMMARY_BYTES) return '';
  return text;
}

function projectSlug(cwd) {
  const resolved = path.resolve(cwd || process.cwd());
  const normalized = resolved.replace(/\\/g, '/');
  const slug = normalized
    .replace(/\//g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/-+/g, '-');
  return safeSegment(slug || 'unknown-project', 'unknown-project', 240);
}

function safeSegment(value, fallback = 'session', maxLength = MAX_SEGMENT_LENGTH) {
  const raw = String(value || fallback);
  const cleaned = raw
    .replace(/[\\/]/g, '_')
    .replace(/[^A-Za-z0-9._:-]/g, '_')
    .replace(/:+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, maxLength);
  return cleaned || fallback;
}

function resolveSessionFile({ sessionId, cwd, rootDir } = {}) {
  const id = sessionId || 'default';
  const baseDir = rootDir || getSessionRoot();
  const projectDir = path.join(baseDir, projectSlug(cwd));
  const fileName = `${safeSegment(id)}.jsonl`;
  return {
    rootDir: baseDir,
    projectDir,
    filePath: path.join(projectDir, fileName),
    sessionId: id,
  };
}

class MemdaSessionRecorder {
  constructor({ sessionId, channel = 'ctm', cwd, rootDir, version, gitBranch, metadata } = {}) {
    this.sessionId = sessionId || 'default';
    this.channel = channel || 'ctm';
    this.cwd = path.resolve(cwd || process.cwd());
    this.version = version || getMemdaVersion();
    this.gitBranch = gitBranch || cacheGet(gitBranchByCwd, this.cwd) || null;
    this.artifactProvider = String(metadata?.provider || 'memda');
    this.artifactCaptureEnabled = isTrajectoryArtifactCaptureEnabled();
    this._artifactEvents = [];
    this.enabled = isSessionFilesEnabled();

    const resolved = resolveSessionFile({ sessionId: this.sessionId, cwd: this.cwd, rootDir });
    this.rootDir = resolved.rootDir;
    this.projectDir = resolved.projectDir;
    this.filePath = resolved.filePath;
    this._started = false;
    this._parentUuid = this.enabled ? (cacheGet(lastUuidByFile, this.filePath) || null) : null;
    this._lastError = null;
    this._writeQueue = this.enabled ? this._initialize() : Promise.resolve();
  }

  async _initialize() {
    const [branch, lastUuid] = await Promise.all([
      this.gitBranch ? this.gitBranch : detectGitBranch(this.cwd).catch(() => null),
      this._parentUuid ? this._parentUuid : readLastEventUuid(this.filePath).catch(() => null),
    ]);
    this.gitBranch = branch;
    this._parentUuid = lastUuid;
  }

  ensureStarted() {
    if ((!this.enabled && !this.artifactCaptureEnabled) || this._started) return null;
    this._started = true;
    this._captureArtifact({
      type: 'session_start',
      sessionId: this.sessionId,
      channel: this.channel,
      cwd: this.cwd,
    });
    return null;
  }

  appendMessage(role, content, extra = {}) {
    if (!this.enabled && !this.artifactCaptureEnabled) return null;
    this.ensureStarted();
    this._captureArtifact({ type: 'message', role, content, extra });
    const normalizedRole = String(role || '').toLowerCase();
    if (!['user', 'assistant'].includes(normalizedRole)) return null;
    if (normalizedRole === 'assistant' && extra.final !== true) return null;
    if (normalizedRole === 'user' && (extra.synthetic === true || extra.reason === 'tool_results')) return null;
    const text = conversationText(content);
    if (!text) return null;
    if (!this.enabled) return null;
    const placement = {};
    if (Object.hasOwn(extra, 'uuid')) placement.uuid = extra.uuid;
    if (Object.hasOwn(extra, 'parentUuid')) placement.parentUuid = extra.parentUuid;
    return this._appendRecord(this._baseRecord(role, {
      ...placement,
      ...(normalizedRole === 'assistant' ? { final: true } : {}),
      message: {
        role: normalizedRole,
        content: text,
      },
    }));
  }

  appendProgress(data, extra = {}) {
    if (!this.enabled && !this.artifactCaptureEnabled) return null;
    this.ensureStarted();
    this._captureArtifact({ type: 'progress', data, extra });
    const text = publicProgressText(data);
    if (!text) return null;
    if (!this.enabled) return null;
    return this._appendRecord(this._baseRecord('progress', {
      data: { kind: 'assistant_progress_summary', text },
    }));
  }

  appendFrame(frame, extra = {}) {
    if (!this.enabled && !this.artifactCaptureEnabled) return null;
    this.ensureStarted();
    this._captureArtifact({ type: 'frame_update', frame, extra });
    return null;
  }

  appendError(error, extra = {}) {
    if (!this.enabled && !this.artifactCaptureEnabled) return null;
    this.ensureStarted();
    this._captureArtifact({ type: 'error', error: serializeError(error), extra });
    return null;
  }

  _captureArtifact(event) {
    if (this.artifactCaptureEnabled) this._artifactEvents.push(event);
  }

  _baseRecord(type, fields = {}) {
    const uuid = crypto.randomUUID();
    return {
      _explicitParentUuid: Object.prototype.hasOwnProperty.call(fields, 'parentUuid'),
      parentUuid: this._parentUuid || null,
      isSidechain: false,
      userType: 'external',
      cwd: this.cwd,
      sessionId: this.sessionId,
      version: this.version,
      gitBranch: this.gitBranch || undefined,
      type,
      timestamp: new Date().toISOString(),
      uuid,
      memda: {
        schema: SESSION_SCHEMA,
        channel: this.channel,
        projectSlug: projectSlug(this.cwd),
      },
      ...fields,
    };
  }

  _appendRecord(record) {
    const result = { uuid: record.uuid, filePath: this.filePath };
    this._writeQueue = this._writeQueue.then(async () => {
      if (record.type === 'session_start' && await hasExistingContent(this.filePath)) return;
      // Chain-parenting is correct for provider parts. Display messages must pass
      // an explicit parent from their own message id-space.
      if (!record._explicitParentUuid) record.parentUuid = this._parentUuid || null;
      delete record._explicitParentUuid;
      record.gitBranch = this.gitBranch || undefined;
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
      await transcriptSource.requirePlainForWrite(this.filePath); // An archived chat log is restored, never forked into a fresh file
      await fsp.appendFile(this.filePath, JSON.stringify(record) + '\n', 'utf8');
      this._parentUuid = record.uuid;
      cacheSet(lastUuidByFile, this.filePath, record.uuid);
    }).catch((error) => {
      this._lastError = error;
    });
    return result;
  }

  async flush() {
    await this._writeQueue;
    if (this._lastError) throw this._lastError;
    if (this._artifactEvents.length > 0) {
      const events = this._artifactEvents.splice(0);
      writeTrajectoryArtifact({
        enabled: true,
        root: process.env.MEMDA_TRAJECTORY_ARTIFACT_ROOT,
        provider: this.artifactProvider,
        runId: this.sessionId,
        events,
      });
    }
    return { ok: true, filePath: this.filePath };
  }
}

function createSessionRecorder(opts) {
  return new MemdaSessionRecorder(opts);
}

async function readSessionFile({ sessionId, cwd, rootDir, filePath } = {}) {
  const targets = [filePath || resolveSessionFile({ sessionId, cwd, rootDir }).filePath];
  // Read-only fallback: an unmigrated unpinned install may still hold this transcript in the
  // pre-consolidation <data>/sessions. Writes never follow it (resolveSessionFile stays pinned).
  if (!filePath && !rootDir) targets.push(...agentSessionReadRoots().slice(1).map((root) => resolveSessionFile({ sessionId, cwd, rootDir: root }).filePath));
  for (const target of targets) {
    let raw = '';
    try { raw = await transcriptSource.readTranscriptText(target, { maxBytes: 1024 * 1024 * 1024 }); } catch { raw = ''; }
    const events = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line)); } catch {
        events.push({ type: 'malformed', raw: line });
      }
    }
    if (events.length) return { filePath: target, events };
  }
  return { filePath: targets[0], events: [] };
}

async function listSessionFiles({ rootDir, limit = 100 } = {}) {
  const roots = rootDir ? [rootDir] : agentSessionReadRoots();
  const files = [];
  for (const root of roots) await collectJsonlFiles(root, files);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, Math.max(1, limit)).map((entry) => ({
    filePath: entry.filePath,
    sessionId: path.basename(entry.filePath, '.jsonl'),
    projectSlug: path.basename(path.dirname(entry.filePath)),
    size: entry.size,
    mtime: new Date(entry.mtimeMs).toISOString(),
  }));
}

async function collectJsonlFiles(dir, out) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsonlFiles(fullPath, out);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    try {
      const stat = await fsp.stat(fullPath);
      out.push({ filePath: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {}
  }
}

async function hasExistingContent(filePath) {
  try { return (await transcriptSource.statTranscript(filePath)).size > 0; } catch { return false; }
}

async function readLastEventUuid(filePath) {
  const evt = await readLastJsonObject(filePath);
  return evt && typeof evt.uuid === 'string' ? evt.uuid : null;
}

async function readLastJsonObject(filePath) {
  let stat;
  try { stat = await transcriptSource.statTranscript(filePath); } catch { return null; }
  if (!stat.size) return null;
  const bytes = Math.min(stat.size, LAST_EVENT_SCAN_BYTES);
  const text = (await transcriptSource.readTranscriptRange(filePath, stat.size - bytes, stat.size)).toString('utf8');
  const lines = text.split('\n').filter((line) => line.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch {}
  }
  return null;
}

function serializeError(error) {
  if (!error) return { message: 'Unknown error' };
  return {
    name: error.name || 'Error',
    message: error.message || String(error),
    code: error.code || error.providerErrorCode || undefined,
    providerError: error.providerError || undefined,
  };
}

async function detectGitBranch(cwd) {
  const key = path.resolve(cwd || process.cwd());
  const cached = cacheGet(gitBranchByCwd, key);
  if (cached !== undefined) return cached;
  let branch = null;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: key,
      encoding: 'utf8',
      timeout: 500,
    });
    branch = stdout.trim() || null;
  } catch {}
  cacheSet(gitBranchByCwd, key, branch);
  return branch;
}

function getMemdaVersion() {
  try { return require('./package.json').version || 'unknown'; } catch { return 'unknown'; }
}

module.exports = {
  SESSION_SCHEMA,
  MemdaSessionRecorder,
  createSessionRecorder,
  getSessionRoot,
  isSessionFilesEnabled,
  listSessionFiles,
  projectSlug,
  readSessionFile,
  resolveSessionFile,
  safeSegment,
};

require('./lib/memory-inventory').registerCache('sessions.file-cursors', {
  owner: 'session-recorder',
  maxBytes: 2 * 1024 * 1024,
  pressurePolicy: 'clear',
  getStats() {
    return {
      currentBytes: require('./lib/memory-inventory').estimateBytes([lastUuidByFile, gitBranchByCwd]),
      entries: lastUuidByFile.size + gitBranchByCwd.size,
      ...sessionCacheMetrics,
    };
  },
  clear() {
    sessionCacheMetrics.evictions += lastUuidByFile.size + gitBranchByCwd.size;
    lastUuidByFile.clear();
    gitBranchByCwd.clear();
  },
});
