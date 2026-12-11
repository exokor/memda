'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { fitProjectInstructions } = require('./prompt-bundle');

const DEFAULT_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'CONTEXT.md'];
const DEFAULT_PROJECT_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'];
const DEFAULT_PROJECT_INSTRUCTION_BUDGET_BYTES = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_INSTRUCTION_SOURCE_MAX_BYTES = 256 * 1024;
const MAX_INSTRUCTION_SOURCE_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_SESSION_CACHE_TTL_MS = 60 * 60 * 1000;
const DEFAULT_SESSION_CACHE_MAX_ENTRIES = 1024;
const _loadedByScope = new Map();
const _instructionCache = new Map();
const _projectInstructionsBySession = new Map();
const _instructionSessions = new Map();
const _cacheMetrics = { metadataChecks: 0, contentReads: 0, sourceBytesRead: 0 };

class InstructionService {
  constructor({
    instructionFiles = DEFAULT_INSTRUCTION_FILES,
    configured = [],
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    logger = console,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    cacheMaxEntries = DEFAULT_CACHE_MAX_ENTRIES,
    sessionCacheTtlMs = DEFAULT_SESSION_CACHE_TTL_MS,
    sessionCacheMaxEntries = DEFAULT_SESSION_CACHE_MAX_ENTRIES,
    sourceMaxBytes = DEFAULT_INSTRUCTION_SOURCE_MAX_BYTES,
    fsImpl = fs,
  } = {}) {
    this.instructionFiles = instructionFiles;
    this.configured = configured;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.cacheTtlMs = Math.max(0, Number(cacheTtlMs) || 0);
    this.cacheMaxEntries = Math.max(1, Number(cacheMaxEntries) || DEFAULT_CACHE_MAX_ENTRIES);
    this.sessionCacheTtlMs = Math.max(0, Number(sessionCacheTtlMs) || 0);
    this.sessionCacheMaxEntries = Math.max(1, Number(sessionCacheMaxEntries) || DEFAULT_SESSION_CACHE_MAX_ENTRIES);
    this.sourceMaxBytes = normalizeSourceMaxBytes(sourceMaxBytes);
    this.fsImpl = fsImpl;
  }

  resolveProjectInstructions({
    projectRoot = process.cwd(),
    cwd = projectRoot,
    sessionId = '',
    budgetBytes = DEFAULT_PROJECT_INSTRUCTION_BUDGET_BYTES,
  } = {}) {
    const resolvedRoot = realpathDirectory(projectRoot);
    const resolvedCwd = realpathDirectory(cwd);
    if (!resolvedRoot || !resolvedCwd || !isWithin(resolvedRoot, resolvedCwd)) return [];

    const cacheKey = sessionId ? `${sessionId}\0${resolvedRoot}\0${resolvedCwd}` : '';
    const sessionLifecycle = {
      ttlMs: this.sessionCacheTtlMs,
      maxEntries: this.sessionCacheMaxEntries,
    };
    const cached = cacheKey ? getSessionInstructions(cacheKey, sessionId, sessionLifecycle) : null;
    if (cached) return cloneInstructions(cached);

    const budget = Math.max(0, Math.floor(Number(budgetBytes) || 0));
    const discovered = [];
    for (const dir of directoriesFromRoot(resolvedRoot, resolvedCwd)) {
      for (const name of DEFAULT_PROJECT_INSTRUCTION_FILES) {
        const instruction = readInstruction(path.join(dir, name), {
          allowedRoot: resolvedRoot,
          cacheTtlMs: this.cacheTtlMs,
          cacheMaxEntries: this.cacheMaxEntries,
          sourceMaxBytes: this.sourceMaxBytes,
          fsImpl: this.fsImpl,
        });
        if (!instruction) continue;
        discovered.push(instruction);
      }
    }
    const found = fitProjectInstructions(discovered, budget);
    if (sessionId) {
      const loaded = getLoadedSet(instructionScope(sessionId), {
        sessionId,
        ...sessionLifecycle,
      });
      for (const item of found) loaded.add(item.path);
    }
    const emittedBytes = found.reduce((sum, item) => sum + item.includedBytes, 0);

    this.logger?.info?.(`[coding-instructions] ${JSON.stringify({
      paths: found.map(item => item.path),
      count: found.length,
      bytes: emittedBytes,
      budget_bytes: budget,
      truncated: found.some(item => item.truncated) || found.length < discovered.length,
    })}`);
    if (cacheKey) setSessionInstructions(cacheKey, sessionId, found, sessionLifecycle);
    return cloneInstructions(found);
  }

  getSystemInstructions({ projectRoot = process.cwd(), includeGlobal = true } = {}) {
    const instructions = [];
    const project = this._firstExisting(projectRoot, this.instructionFiles);
    if (project) instructions.push(project);

    if (includeGlobal) {
      for (const candidate of [
        path.join(os.homedir(), '.memda', 'instructions.md'),
        path.join(os.homedir(), '.claude', 'CLAUDE.md'),
      ]) {
        const loaded = readInstruction(candidate);
        if (loaded) instructions.push(loaded);
      }
    }
    return dedupeInstructions(instructions);
  }

  discoverForRead(filePath, {
    projectRoot = process.cwd(),
    sessionId = '',
    messageId = '',
    dedupe = true,
  } = {}) {
    const scope = instructionScope(sessionId, messageId);
    return this.discoverForFile(filePath, projectRoot, {
      scope,
      sessionId,
      sessionCacheTtlMs: this.sessionCacheTtlMs,
      sessionCacheMaxEntries: this.sessionCacheMaxEntries,
      dedupe,
      skipPath: filePath,
    });
  }

  discoverForFile(filePath, projectRoot = process.cwd(), {
    scope = '',
    sessionId = '',
    sessionCacheTtlMs = this.sessionCacheTtlMs,
    sessionCacheMaxEntries = this.sessionCacheMaxEntries,
    dedupe = false,
    skipPath = '',
  } = {}) {
    const resolvedRoot = realpathBestEffort(projectRoot);
    const resolvedFile = realpathBestEffort(filePath);
    let dir = fs.existsSync(resolvedFile) && fs.statSync(resolvedFile).isDirectory()
      ? resolvedFile
      : path.dirname(resolvedFile);
    const found = [];
    const loaded = scope ? getLoadedSet(scope, {
      sessionId,
      ttlMs: sessionCacheTtlMs,
      maxEntries: sessionCacheMaxEntries,
    }) : null;

    while (isWithin(resolvedRoot, dir)) {
      for (const name of this.instructionFiles) {
        const candidate = path.join(dir, name);
        if (path.resolve(candidate) === path.resolve(skipPath || '')) continue;
        const instruction = readInstruction(candidate, {
          cacheTtlMs: this.cacheTtlMs,
          cacheMaxEntries: this.cacheMaxEntries,
          sourceMaxBytes: this.sourceMaxBytes,
          fsImpl: this.fsImpl,
        });
        if (!instruction) continue;
        if (dedupe && loaded?.has(instruction.path)) continue;
        found.push(instruction);
        if (dedupe) loaded?.add(instruction.path);
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return {
      instructions: dedupeInstructions(found),
      loadedPaths: found.map((item) => item.path),
    };
  }

  /**
   * Discover verification entries (test/lint commands) declared by instruction
   * files visible to `filePath`. Delegates discovery to the existing,
   * unmodified `discoverForFile` walk, then extracts entries from each
   * discovered file. Purely read-only: never executes anything.
   */
  discoverVerificationEntries(filePath, projectRoot = process.cwd(), options = {}) {
    const { instructions } = this.discoverForFile(filePath, projectRoot, options);
    const entries = [];
    for (const instruction of instructions) {
      entries.push(...extractVerificationEntries(instruction, { logger: this.logger }));
    }
    return entries;
  }

  async loadConfiguredInstructions() {
    const out = [];
    for (const entry of this.configured || []) {
      if (!entry) continue;
      if (/^https?:\/\//i.test(entry)) {
        const loaded = await this._fetchInstruction(entry);
        if (loaded) out.push(loaded);
      } else if (entry.includes('*')) {
        for (const filePath of expandGlob(entry)) {
          const loaded = readInstruction(filePath);
          if (loaded) out.push(loaded);
        }
      } else {
        const loaded = readInstruction(entry);
        if (loaded) out.push(loaded);
      }
    }
    return dedupeInstructions(out);
  }

  async _fetchInstruction(url) {
    if (typeof this.fetchImpl !== 'function') return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, { signal: controller.signal });
      if (!response?.ok) return null;
      const content = await response.text();
      return { path: url, content };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  _firstExisting(root, names) {
    for (const name of names) {
      const loaded = readInstruction(path.join(root, name));
      if (loaded) return loaded;
    }
    return null;
  }
}

function readInstruction(filePath, {
  allowedRoot = '',
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  cacheMaxEntries = DEFAULT_CACHE_MAX_ENTRIES,
  sourceMaxBytes = DEFAULT_INSTRUCTION_SOURCE_MAX_BYTES,
  fsImpl = fs,
} = {}) {
  let fd;
  try {
    const resolvedCandidate = path.resolve(filePath);
    const noFollow = fsImpl.constants.O_NOFOLLOW || 0;
    fd = fsImpl.openSync(resolvedCandidate, fsImpl.constants.O_RDONLY | noFollow);
    _cacheMetrics.metadataChecks += 1;
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile()) return null;
    const resolvedPath = fsImpl.realpathSync(resolvedCandidate);
    if (allowedRoot && !isWithin(allowedRoot, resolvedPath)) return null;
    const resolvedStat = fsImpl.statSync(resolvedPath);
    if (!resolvedStat.isFile()
      || String(resolvedStat.dev) !== String(stat.dev)
      || String(resolvedStat.ino) !== String(stat.ino)) return null;
    const sourceLimit = normalizeSourceMaxBytes(sourceMaxBytes);
    const cached = _instructionCache.get(resolvedPath);
    const now = Date.now();
    if (cached
      && cached.mtimeMs === stat.mtimeMs
      && cached.size === stat.size
      && cached.sourceMaxBytes === sourceLimit
      && cached.expiresAt >= now) {
      _instructionCache.delete(resolvedPath);
      _instructionCache.set(resolvedPath, { ...cached, lastAccessedAt: now });
      return {
        path: resolvedPath,
        content: cached.content,
        sourceTruncated: cached.sourceTruncated,
        sourceSize: cached.sourceSize,
      };
    }
    const bounded = readBoundedUtf8(fsImpl, fd, stat.size, sourceLimit);
    const content = bounded.content;
    _cacheMetrics.contentReads += 1;
    _cacheMetrics.sourceBytesRead = (_cacheMetrics.sourceBytesRead || 0) + bounded.bytesRead;
    _instructionCache.delete(resolvedPath);
    _instructionCache.set(resolvedPath, {
      content,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sourceMaxBytes: sourceLimit,
      sourceTruncated: bounded.truncated,
      sourceSize: stat.size,
      expiresAt: now + Math.max(0, Number(cacheTtlMs) || 0),
      lastAccessedAt: now,
    });
    trimMap(_instructionCache, Math.max(1, Number(cacheMaxEntries) || DEFAULT_CACHE_MAX_ENTRIES));
    return {
      path: resolvedPath,
      content,
      sourceTruncated: bounded.truncated,
      sourceSize: stat.size,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch {}
    }
  }
}

function readBoundedUtf8(fsImpl, fd, fileSize, maxBytes) {
  const limit = normalizeSourceMaxBytes(maxBytes);
  const numericSize = Number(fileSize);
  const requested = Math.min(Number.isFinite(numericSize) ? Math.max(0, numericSize) : limit + 4, limit + 4);
  const buffer = Buffer.allocUnsafe(Math.max(0, requested));
  let bytesRead = 0;
  while (bytesRead < buffer.length) {
    const count = fsImpl.readSync(fd, buffer, bytesRead, buffer.length - bytesRead, bytesRead);
    if (!count) break;
    bytesRead += count;
  }
  const available = buffer.subarray(0, bytesRead);
  let end = Math.min(limit, available.length);
  if (end < available.length) {
    while (end > 0 && (available[end] & 0xc0) === 0x80) end -= 1;
  }
  return {
    content: available.subarray(0, end).toString('utf8'),
    bytesRead,
    truncated: Number(fileSize) > end,
  };
}

function normalizeSourceMaxBytes(value) {
  return Math.min(
    MAX_INSTRUCTION_SOURCE_MAX_BYTES,
    Math.max(1, Number(value) || DEFAULT_INSTRUCTION_SOURCE_MAX_BYTES),
  );
}

function directoriesFromRoot(root, cwd) {
  const dirs = [root];
  const relative = path.relative(root, cwd);
  if (!relative) return dirs;
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    dirs.push(current);
  }
  return dirs;
}

function realpathDirectory(filePath) {
  try {
    const resolved = fs.realpathSync(filePath);
    return fs.statSync(resolved).isDirectory() ? resolved : '';
  } catch {
    return '';
  }
}

function cloneInstructions(instructions) {
  return (instructions || []).map(item => ({ ...item }));
}

function getSessionInstructions(key, sessionId, lifecycle) {
  ensureInstructionSession(sessionId, lifecycle);
  const cached = _projectInstructionsBySession.get(key);
  if (!cached) return null;
  _projectInstructionsBySession.delete(key);
  _projectInstructionsBySession.set(key, cached);
  return cached;
}

function setSessionInstructions(key, sessionId, instructions, lifecycle) {
  const session = ensureInstructionSession(sessionId, lifecycle);
  _projectInstructionsBySession.delete(key);
  _projectInstructionsBySession.set(key, cloneInstructions(instructions));
  session.projectKeys.add(key);
}

function trimMap(map, maxEntries) {
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}

function dedupeInstructions(instructions) {
  const seen = new Set();
  const out = [];
  for (const item of instructions || []) {
    if (!item?.path || seen.has(item.path)) continue;
    seen.add(item.path);
    out.push(item);
  }
  return out;
}

function getLoadedSet(scope, {
  sessionId = '',
  ttlMs = DEFAULT_SESSION_CACHE_TTL_MS,
  maxEntries = DEFAULT_SESSION_CACHE_MAX_ENTRIES,
} = {}) {
  const session = sessionId ? ensureInstructionSession(sessionId, { ttlMs, maxEntries }) : null;
  if (!_loadedByScope.has(scope)) {
    _loadedByScope.set(scope, new Set());
    session?.loadedScopes.add(scope);
  }
  return _loadedByScope.get(scope);
}

function instructionScope(sessionId, messageId = '') {
  return `${sessionId || 'global'}\0${messageId || 'session'}`;
}

function ensureInstructionSession(sessionId, {
  ttlMs = DEFAULT_SESSION_CACHE_TTL_MS,
  maxEntries = DEFAULT_SESSION_CACHE_MAX_ENTRIES,
} = {}) {
  const id = String(sessionId || 'global');
  const now = Date.now();
  for (const [existingId, existing] of _instructionSessions) {
    if (existing.expiresAt <= now) evictInstructionSession(existingId);
  }
  let session = _instructionSessions.get(id);
  if (!session) {
    session = { projectKeys: new Set(), loadedScopes: new Set(), expiresAt: 0 };
  } else {
    _instructionSessions.delete(id);
  }
  session.expiresAt = now + Math.max(0, Number(ttlMs) || 0);
  _instructionSessions.set(id, session);
  const limit = Math.max(1, Number(maxEntries) || DEFAULT_SESSION_CACHE_MAX_ENTRIES);
  while (_instructionSessions.size > limit) {
    evictInstructionSession(_instructionSessions.keys().next().value);
  }
  return session;
}

function evictInstructionSession(sessionId) {
  const session = _instructionSessions.get(sessionId);
  if (!session) return;
  for (const key of session.projectKeys) _projectInstructionsBySession.delete(key);
  for (const scope of session.loadedScopes) _loadedByScope.delete(scope);
  _instructionSessions.delete(sessionId);
}

function isWithin(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

function realpathBestEffort(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function expandGlob(pattern) {
  const absolutePattern = path.resolve(pattern);
  const firstGlob = absolutePattern.search(/[*?]/);
  const base = firstGlob === -1
    ? path.dirname(absolutePattern)
    : nearestExistingParent(absolutePattern.slice(0, firstGlob));
  const regex = globToRegExp(absolutePattern);
  const matches = [];
  walkFiles(base, (filePath) => {
    if (regex.test(path.resolve(filePath))) matches.push(filePath);
  });
  return matches;
}

function nearestExistingParent(prefix) {
  let dir = prefix.endsWith(path.sep) ? prefix.slice(0, -1) : path.dirname(prefix);
  while (dir && dir !== path.dirname(dir)) {
    if (fs.existsSync(dir)) return dir;
    dir = path.dirname(dir);
  }
  return fs.existsSync(dir) ? dir : process.cwd();
}

function walkFiles(dir, visit) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walkFiles(full, visit);
    } else if (entry.isFile()) {
      visit(full);
    }
  }
}

function globToRegExp(pattern) {
  const escaped = path.resolve(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<GLOBSTAR>>')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/<<GLOBSTAR>>/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function resetInstructionDedupe() {
  _loadedByScope.clear();
  for (const session of _instructionSessions.values()) session.loadedScopes.clear();
}

function resetInstructionCaches() {
  _instructionCache.clear();
  _projectInstructionsBySession.clear();
  _instructionSessions.clear();
  _cacheMetrics.metadataChecks = 0;
  _cacheMetrics.contentReads = 0;
  _cacheMetrics.sourceBytesRead = 0;
}

function getInstructionCacheMetrics() {
  return {
    ..._cacheMetrics,
    sessionEntries: _instructionSessions.size,
    projectSessionEntries: _projectInstructionsBySession.size,
    loadedScopeEntries: _loadedByScope.size,
  };
}

// --- Verification-entry extraction (read-only, executes nothing) ---

const VERIFICATION_BLOCK_OPEN = /<!--\s*memda:verification\s+v1\s*-->/i;
const VERIFICATION_BLOCK_CLOSE = /<!--\s*\/memda:verification\s*-->/i;
const VERIFICATION_MAX_ENTRIES = 20;
const VERIFICATION_MAX_SCAN_BYTES = 8 * 1024;
const VERIFICATION_HEADING_RE = /^(#{1,6})\s+(.*)$/;
const VERIFICATION_SECTION_KEYWORD_RE = /\b(testing|verification)\b/i;
const VERIFICATION_FENCE_RE = /^```/;
const VERIFICATION_INLINE_CODE_RE = /`([^`\n]+)`/g;

/**
 * Extract verification entries (test/lint commands) from a single discovered
 * instruction file, as returned by `readInstruction`/`discoverForFile`
 * (`{ path, content, ... }`). Read-only and pure: no file I/O, no execution
 * of any kind. Never throws — malformed, empty, or binary content yields [].
 *
 * Precedence:
 *   1. A delimited `<!-- memda:verification v1 --> ... <!-- /memda:verification -->`
 *      block, if present.
 *   2. Otherwise, a bounded heuristic scan for fenced/backticked commands
 *      under a "Testing" or "Verification" heading.
 *
 * Bounded to <= VERIFICATION_MAX_ENTRIES entries and
 * <= VERIFICATION_MAX_SCAN_BYTES scanned bytes per file; hitting either cap
 * is logged (never silent).
 */
function extractVerificationEntries(instruction, { logger = console } = {}) {
  if (!instruction || typeof instruction.content !== 'string') return [];
  const basename = path.basename(instruction.path || 'instructions.md') || 'instructions.md';
  const rawContent = instruction.content;

  let openMatch;
  try {
    openMatch = VERIFICATION_BLOCK_OPEN.exec(rawContent);
  } catch {
    return [];
  }

  if (openMatch) {
    const openEnd = openMatch.index + openMatch[0].length;
    const rest = rawContent.slice(openEnd);
    const closeMatch = VERIFICATION_BLOCK_CLOSE.exec(rest);
    if (!closeMatch) {
      // An opened-but-unterminated block is a BROKEN instruction file, not an
      // empty one. Returning [] silently made it indistinguishable from a repo
      // that declares nothing, so the declaration would never be repaired —
      // the same absence-as-assertion this whole contract forbids. Report it
      // and fall through to the heuristic scan rather than losing the file.
      logger?.warn?.(`[coding-instructions] ${basename} opens a memda:verification block that is never closed; ignoring the block and scanning the file heuristically`);
      return parseHeuristicVerificationEntries(
        capVerificationScan(rawContent, VERIFICATION_MAX_SCAN_BYTES).text,
        basename,
        logger,
      );
    }
    const blockStart = openEnd;
    const innerFull = rest.slice(0, closeMatch.index);
    const { text: inner, truncated } = capVerificationScan(innerFull, VERIFICATION_MAX_SCAN_BYTES);
    if (truncated) {
      logger?.warn?.(`[coding-instructions] ${basename} verification block exceeds ${VERIFICATION_MAX_SCAN_BYTES} bytes; scan truncated`);
    }
    return parseDelimitedVerificationEntries(inner, rawContent, blockStart, basename, logger);
  }

  const { text: scanned, truncated } = capVerificationScan(rawContent, VERIFICATION_MAX_SCAN_BYTES);
  if (truncated) {
    logger?.warn?.(`[coding-instructions] ${basename} exceeds ${VERIFICATION_MAX_SCAN_BYTES} bytes; verification scan truncated`);
  }
  return parseHeuristicVerificationEntries(scanned, basename, logger);
}

function capVerificationScan(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  const buffer = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  let end = buffer.length;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true };
}

function verificationLineNumberAt(content, index) {
  let line = 1;
  const bound = Math.min(Math.max(0, index), content.length);
  for (let i = 0; i < bound; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function parseVerificationFields(text) {
  const fields = {};
  const markerRe = /\*\*([A-Za-z][A-Za-z ]*)\*\*/g;
  const matches = [];
  let match;
  while ((match = markerRe.exec(text))) matches.push(match);
  for (let i = 0; i < matches.length; i += 1) {
    const key = matches[i][1].trim().toLowerCase();
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    let value = text.slice(start, end).trim();
    value = value.replace(/^[:\-–]\s*/, '');
    value = value.replace(/[·\s]+$/, '');
    if (value) fields[key] = value;
  }
  return fields;
}

function extractBacktickCommand(text) {
  if (!text) return null;
  const match = /`([^`]+)`/.exec(text);
  const command = match ? match[1].trim() : null;
  return command || null;
}

function deriveVerificationCwd(command) {
  if (!command) return null;
  const match = /^cd\s+(\S+)\s*&&/.exec(command.trim());
  return match ? match[1] : null;
}

function buildDelimitedVerificationEntry(fields, fullContent, absoluteOffset, basename) {
  const command = extractBacktickCommand(fields.run);
  if (!command) return null;

  let source = null;
  if (fields.source) {
    const cleaned = fields.source.replace(/[.\s]+$/, '');
    if (/^\S+:\d+$/.test(cleaned)) source = cleaned;
  }
  if (!source) source = `${basename}:${verificationLineNumberAt(fullContent, absoluteOffset)}`;

  let provenExit = null;
  let provenAt = null;
  let rev = null;
  if (fields.proven) {
    const parts = fields.proven.split('·').map(part => part.trim()).filter(Boolean);
    for (const part of parts) {
      if (/^rev\s+/i.test(part)) rev = part.replace(/^rev\s+/i, '').trim() || null;
      else if (/^\d{4}-\d{2}-\d{2}T/.test(part)) provenAt = part;
      else if (provenExit === null) provenExit = part;
    }
  }

  return {
    command,
    cwd: deriveVerificationCwd(command),
    source,
    tier: 'delimited',
    when: fields.when || null,
    proves: fields.proves || null,
    takes: fields.takes || null,
    knownFailures: fields['known failures'] || null,
    provenExit,
    provenAt,
    rev,
  };
}

function parseDelimitedVerificationEntries(inner, fullContent, offset, basename, logger) {
  const markerRe = /- \*\*when\*\*/g;
  const starts = [];
  let match;
  while ((match = markerRe.exec(inner))) starts.push(match.index);

  const entries = [];
  let capHit = false;
  for (let i = 0; i < starts.length; i += 1) {
    if (entries.length >= VERIFICATION_MAX_ENTRIES) { capHit = true; break; }
    const entryText = inner.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : inner.length);
    const fields = parseVerificationFields(entryText);
    const entry = buildDelimitedVerificationEntry(fields, fullContent, offset + starts[i], basename);
    if (entry) entries.push(entry);
  }
  if (capHit) {
    logger?.warn?.(`[coding-instructions] ${basename} verification block has more than ${VERIFICATION_MAX_ENTRIES} entries; extraction capped`);
  }
  return entries;
}

// Allowlist of leading runner tokens, not a denylist of junk: a denylist
// enumerates this repo's prose ("catch", "journal_mode", ...) and will not
// generalise to the next repo's prose. The allowlist instead recognises the
// shapes real verification commands actually take.
// Leading-token allowlist, deliberately broad ACROSS ECOSYSTEMS rather than
// tuned to whichever repo this happens to be running in. An allowlist beats a
// junk denylist (prose like `catch` or `journal_mode` must never become a
// command), but a JS-only allowlist is its own bug: it silently drops
// `bundle exec rspec`, `poetry run pytest`, `./gradlew test` and friends, so a
// polyglot or non-JS repo looks like it declares no verification at all.
// A rejected candidate is dropped-but-counted (see the caller's log), never
// silently — so a missing runner shows up instead of vanishing.
const VERIFICATION_RUNNER_TOKENS = new Set([
  // JS/TS
  'npm', 'npx', 'yarn', 'pnpm', 'node', 'deno', 'bun', 'jest', 'vitest',
  // shells / task runners
  'bash', 'sh', 'zsh', 'make', 'just', 'task', 'mage', 'earthly',
  // Python
  'pytest', 'python', 'python3', 'poetry', 'uv', 'tox', 'nox', 'hatch', 'pipenv',
  // Ruby
  'ruby', 'rake', 'bundle', 'rspec',
  // JVM
  'mvn', 'gradle', 'gradlew', './gradlew', './mvnw', 'mvnw', 'sbt', 'mill',
  // Go / Rust / native
  'go', 'gotestsum', 'cargo', 'zig', 'cmake', 'ctest', 'ninja', 'bazel', 'buck2',
  // .NET / Swift / mobile
  'dotnet', 'swift', 'xcodebuild', 'flutter', 'gradle-wrapper',
  // PHP / Elixir / Haskell / Erlang
  'composer', 'phpunit', 'mix', 'stack', 'cabal', 'rebar3',
  // containers / CI
  'docker', 'docker-compose', 'podman', 'act', 'nix',
]);
const VERIFICATION_LEADING_TOKEN_RE = /^([A-Za-z][A-Za-z0-9_-]*)/;
const VERIFICATION_CD_PREFIX_RE = /^cd\s+\S+\s*&&\s*\S/;

// Plausibility filter for the heuristic path only. The delimited-block path
// is left untouched: that content is machine-written by later code under a
// fixed structure and does not need this filter.
function isPlausibleVerificationCommand(candidate) {
  const trimmed = String(candidate || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('-')) return false; // bare flag/fragment, e.g. "--test-force-exit"
  if (trimmed.startsWith('/*') || trimmed.startsWith('//')) return false; // comment syntax
  if (VERIFICATION_CD_PREFIX_RE.test(trimmed)) return true; // "cd <path> && ..."
  // A repo-local executable is a normal verification form in many ecosystems
  // (`./gradlew test`, `./mvnw verify`, `./scripts/ci.sh --fast`) and is not
  // expressible as a leading runner token. Accept it ONLY when arguments
  // follow: that separates an invocation from a bare path reference, since
  // prose cites paths in backticks constantly (`./src/foo.js`) and those must
  // never become commands.
  if (/^\.{1,2}\/\S+\s+\S/.test(trimmed)) return true;
  const tokenMatch = VERIFICATION_LEADING_TOKEN_RE.exec(trimmed);
  return Boolean(tokenMatch && VERIFICATION_RUNNER_TOKENS.has(tokenMatch[1]));
}

function parseHeuristicVerificationEntries(content, basename, logger) {
  const lines = content.split('\n');
  const entries = [];
  let inSection = false;
  let sectionLevel = 0;
  let inFence = false;
  let fenceStartLine = 0;
  let fenceLines = [];
  let capHit = false;
  let rejectedCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    if (entries.length >= VERIFICATION_MAX_ENTRIES) { capHit = true; break; }
    const line = lines[i];
    const lineNumber = i + 1;

    if (VERIFICATION_FENCE_RE.test(line.trim())) {
      if (!inFence) {
        inFence = true;
        fenceStartLine = lineNumber;
        fenceLines = [];
      } else {
        inFence = false;
        if (inSection && fenceLines.length) {
          const command = fenceLines.join('\n').trim();
          if (command) {
            if (isPlausibleVerificationCommand(command)) {
              entries.push({
                command,
                cwd: deriveVerificationCwd(command),
                source: `${basename}:${fenceStartLine}`,
                tier: 'heuristic',
              });
            } else {
              rejectedCount += 1;
            }
          }
        }
        fenceLines = [];
      }
      continue;
    }
    if (inFence) {
      if (inSection) fenceLines.push(line);
      continue;
    }

    const heading = VERIFICATION_HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2];
      if (inSection && level <= sectionLevel) inSection = false;
      if (VERIFICATION_SECTION_KEYWORD_RE.test(text)) {
        inSection = true;
        sectionLevel = level;
      }
      continue;
    }

    if (!inSection) continue;

    VERIFICATION_INLINE_CODE_RE.lastIndex = 0;
    let inline;
    while ((inline = VERIFICATION_INLINE_CODE_RE.exec(line))) {
      if (entries.length >= VERIFICATION_MAX_ENTRIES) { capHit = true; break; }
      const command = inline[1].trim();
      if (!command) continue;
      if (!isPlausibleVerificationCommand(command)) { rejectedCount += 1; continue; }
      entries.push({
        command,
        cwd: deriveVerificationCwd(command),
        source: `${basename}:${lineNumber}`,
        tier: 'heuristic',
      });
    }
    if (capHit) break;
  }
  if (capHit) {
    logger?.warn?.(`[coding-instructions] ${basename} heuristic verification scan found more than ${VERIFICATION_MAX_ENTRIES} entries; extraction capped`);
  }
  if (rejectedCount > 0) {
    logger?.info?.(`[coding-instructions] ${basename} heuristic verification scan discarded ${rejectedCount} implausible candidate(s)`);
  }
  return entries;
}

require('../lib/memory-inventory').registerCache('coding.instructions', {
  owner: 'coding/instruction-service',
  maxBytes: (DEFAULT_CACHE_MAX_ENTRIES * DEFAULT_INSTRUCTION_SOURCE_MAX_BYTES)
    + (DEFAULT_SESSION_CACHE_MAX_ENTRIES * DEFAULT_PROJECT_INSTRUCTION_BUDGET_BYTES),
  pressurePolicy: 'clear',
  getStats: () => ({
    entries: _instructionCache.size + _projectInstructionsBySession.size + _instructionSessions.size + _loadedByScope.size,
    currentBytes: require('../lib/memory-inventory').estimateBytes([
      _instructionCache, _projectInstructionsBySession, _instructionSessions, _loadedByScope,
    ]),
    hits: Math.max(0, _cacheMetrics.metadataChecks - _cacheMetrics.contentReads),
    misses: _cacheMetrics.contentReads,
    evictions: 0,
  }),
  clear: resetInstructionCaches,
});

module.exports = {
  InstructionService,
  DEFAULT_INSTRUCTION_FILES,
  DEFAULT_PROJECT_INSTRUCTION_FILES,
  DEFAULT_PROJECT_INSTRUCTION_BUDGET_BYTES,
  DEFAULT_INSTRUCTION_SOURCE_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  getInstructionCacheMetrics,
  resetInstructionCaches,
  resetInstructionDedupe,
  expandGlob,
  extractVerificationEntries,
  VERIFICATION_MAX_ENTRIES,
  VERIFICATION_MAX_SCAN_BYTES,
};
